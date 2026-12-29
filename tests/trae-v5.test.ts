/**
 * Trae CN 4011 修复（Issue #2998）与 `v5/generate` 通道升级（Magpie 0.2.95 ~ 0.2.101）专项单测。
 *
 * 覆盖清单：
 * 1. HTTP 403 `code: 4011 access_rejected [U002]`：补齐 `X-Helios` + `X-Medusa` 双头、
 *    不再误判为可无限轮换的高频限流、不误触发 refresh / WAF IP 封禁；
 * 2. WebCrypto AES-256-GCM 密封 `sealV5` / `unsealV5` 与纯 JS `crc32Hex`（与 Node crypto/zlib 逐字节互通）；
 * 3. v5 内联图片上传（三步协议 + 去重缓存 + 失败降级 `[an image, which this model can't see]`）；
 * 4. 长对话 O(N) 预算裁剪（6000 轮线性耗时、完整保留 system prompt、单条超大消息尾截断、`4026` → HTTP 400）；
 * 5. `ToolSearch` 自动应答 + `DeferExecuteTool` 嵌套分片参数深合并 + 任意字节切片 JSON 拼接；
 * 6. 中文工具名前缀误匹配防护（`写入` 不误触 `读取`、`写入2` 不误触 `读取2`、未声明 `Bash` 不误触 `kill_bash`）；
 * 7. 纯推理续问、被拒裸名工具调用续问（string/object history）与 `V5_STALL` 停滞检测；
 * 8. Settled record（`get_session_usage`，按 `user_message_id`）的 `cached_tokens` 与 `credit`/`credits` 读取；
 * 9. 企业内置模型（`config_source: 2`）控制台路由、双胞胎消歧、`5900000` 通道降级与 `404` 回退 v3；
 * 10. 共享源码纯 Web Standard 静态合规检查（零 `node:` / `Buffer` / `process.env`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv } from 'node:crypto'
import { crc32 as nodeCrc32 } from 'node:zlib'

import {
  TRAE_AGENT_HOST,
  TRAE_APP_ID,
  TRAE_BILLING_HOST,
  TRAE_BILLING_USAGE_PATH,
  TRAE_CHAT_PATH,
  TRAE_ENTERPRISE_CONSOLE_HOST,
  TRAE_UPLOAD_COMMIT_PATH,
  TRAE_UPLOAD_URL_PATH,
  TRAE_V5_CLIENT_CODE,
  TRAE_V5_CLIENT_VERSION,
  TRAE_V5_PATH,
  buildTraeV5Request,
  crc32Hex,
  createSoloToOpenAiTransform,
  fetchTraeTurnBilling,
  fitTraeV5Messages,
  flattenTraeMessages,
  isTraeAccessRejected,
  isTraeNonRotatableV5Error,
  mergeTraeBillingIntoUsage,
  mergeV5Args,
  parseBatchModelList,
  parseTraeSSELine,
  readTraeV5Events,
  resetTraeRuntimeCachesForTest,
  resolveTraeToolName,
  sealV5,
  setTraeV5RuntimeOverridesForTest,
  traeProvider,
  traeSOLOHeaders,
  traeStreamErrorMessage,
  traeV5Status,
  unsealV5,
  uploadTraeV5Images,
  v5Headers,
} from '../src/providers/trae.ts'
import type { ProviderCredential } from '../src/providers/types.ts'
import { classify, isWafBlocked, parseEnvelope, shouldPunish, shouldRotate } from '../src/upstream/client.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import { createAccountState } from '../src/pool/state.ts'
import { handleProviderChat } from '../src/gateway/server.ts'

const BASE_KEY = Buffer.from('6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955', 'hex')

function makeCredential(extra: Record<string, string> = {}): ProviderCredential {
  return {
    provider: 'trae',
    uid: 'u-trae-1',
    accessToken: 'jwt-trae-token-1',
    refreshToken: 'rt-trae-1',
    expiresAt: Date.now() + 3600_000,
    nickname: '138******01',
    extras: {
      machine_id: 'a1'.repeat(16),
      device_id: 'b2'.repeat(16),
      ...extra,
    },
  }
}

function nodeOpenV5(body: string, pin: string, at: string): Record<string, unknown> {
  const key = Buffer.from(BASE_KEY)
  const salt = Buffer.from(pin, 'hex')
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]!
  const raw = Buffer.from(body, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAAD(Buffer.from(String(at), 'ascii'))
  decipher.setAuthTag(raw.subarray(raw.length - 16))
  const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8')
  return JSON.parse(plain) as Record<string, unknown>
}

function encodeV5Sse(pairs: Array<[string, Record<string, unknown>]>): string {
  return pairs.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ event, ...data })}\n\n`).join('')
}

function v5SseResponse(pairs: Array<[string, Record<string, unknown>]>): Response {
  return new Response(encodeV5Sse(pairs), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function withMockFetch<T>(mock: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch
  globalThis.fetch = mock
  try {
    return await fn()
  } finally {
    globalThis.fetch = orig
  }
}

function parseOpenAiSseChunks(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6).trim()
    if (payload === '' || payload === '[DONE]') continue
    out.push(JSON.parse(payload) as Record<string, unknown>)
  }
  return out
}

// ─────────────────── 1. 4011 access_rejected [U002] 修复 ───────────────────

test('🔴 4011 修复：traeSOLOHeaders 补齐 X-Helios + X-Medusa 双头，并支持 extras 透传覆写', () => {
  const cred = makeCredential()
  const headers = traeSOLOHeaders(cred, true)
  assert.match(headers['X-Helios'] ?? '', /^1:[0-9a-f]{16}:[0-9a-f]{16}$/, '应自动生成符合格式的 X-Helios')
  assert.match(headers['X-Medusa'] ?? '', /^m[0-9a-f]{16}$/, '应自动生成符合格式的 X-Medusa')

  const customCred = makeCredential({ x_helios: '1:abc:def', x_medusa: 'mxyz123' })
  const customHeaders = traeSOLOHeaders(customCred, false)
  assert.equal(customHeaders['X-Helios'], '1:abc:def')
  assert.equal(customHeaders['X-Medusa'], 'mxyz123')
})

test('🔴 4011 修复：access_rejected [U002] 不再被误判为可无限轮换的高频限流或 WAF', () => {
  const body4011 = JSON.stringify({ code: 4011, message: 'access_rejected [U002]' })

  // ① isTraeAccessRejected + shouldRotate
  assert.equal(isTraeAccessRejected(403, body4011), true)
  assert.equal(isTraeAccessRejected(200, body4011), true)
  assert.equal(isTraeAccessRejected(403, JSON.stringify({ code: 4011, message: 'other' })), true)
  assert.equal(traeProvider.shouldRotate?.(403, body4011), false, 'HTTP 403 4011 access_rejected 绝不轮换')
  assert.equal(traeProvider.shouldRotate?.(200, body4011), false, '流内 4011 access_rejected 绝不轮换')
  assert.equal(traeProvider.shouldRotate?.(429, body4011), false, '429 4011 access_rejected 绝不轮换')
  assert.equal(traeProvider.shouldRotate?.(403, JSON.stringify({ code: 4011, message: 'denied' })), false)
  // 兼容非 access_rejected 的普通 200 流内瞬时 4011
  assert.equal(traeProvider.shouldRotate?.(200, '{"code":4011,"message":"too fast"}'), true)

  // ② parseEnvelope + classify + isWafBlocked
  const env = parseEnvelope(body4011)
  assert.equal(env?.code, 4011)
  assert.equal(env?.msg, 'access_rejected [U002]', 'parseEnvelope 必须兼容 message 字段')
  assert.equal(isWafBlocked(403, body4011), false, '带 4011 业务信封绝不能误判成 WAF')

  const c403 = classify(403, body4011)
  assert.equal(c403.kind, 'channel_blocked', '403 4011 应归类为 channel_blocked（非 auth_error / rate_limited）')
  assert.equal(shouldRotate(c403.kind), false)
  assert.equal(shouldPunish(c403.kind), false)

  const c200 = classify(200, body4011)
  assert.equal(c200.kind, 'channel_blocked', '流内 4011 access_rejected 同样归类为 channel_blocked')

  // ③ 错误文案明确说明并非高频限流
  const msg = traeStreamErrorMessage(4011, 'access_rejected [U002]', 'glm-5.2')
  assert.ok(msg.includes('4011'))
  assert.ok(msg.includes('并非高频限流') || msg.includes('不是高频限流'))
  assert.ok(msg.includes('v5/generate'))
})

test('🔴 4011 端到端网关集成：两号池遇 403 4011 access_rejected 绝不换号、绝不刷新、绝不罚号', async () => {
  resetTraeRuntimeCachesForTest()
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  const dbPath = path.join(process.cwd(), '.build', 'test-trae-4011-gateway.db')
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f)
  const rt = createNodeRuntime(dbPath)

  let v3Calls = 0
  let refreshCalls = 0
  let sawHelios = ''
  let sawMedusa = ''

  const origWarn = console.warn
  const origErr = console.error
  console.warn = () => {}
  console.error = () => {}

  try {
    const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    for (const uid of ['t-acc-1', 't-acc-2']) {
      const st = createAccountState({ uid, nickname: uid, realm: 'cn', provider: 'trae' })
      st.credits = 100
      await pool.upsertAccount(st, Date.now())
      await pool.putCredential(
        uid,
        {
          uid,
          nickname: uid,
          accessToken: `tok-${uid}`,
          refreshToken: `rt-${uid}`,
          expiresAt: Date.now() + 3600_000,
          extras: { machine_id: 'a1'.repeat(16), device_id: 'b2'.repeat(16) },
        },
        Date.now(),
      )
    }

    await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      if (url.includes('/batch_get_detail_param')) {
        return jsonResponse({
          function_configs: [{ function: 'solo_work_lite', config_info_list: [{ config_name: 'glm-5.2', usage: 'chat_completion' }] }],
        })
      }
      if (url.includes(TRAE_V5_PATH)) {
        return new Response('no route', { status: 404 })
      }
      if (url.includes('/oauth/ExchangeToken')) {
        refreshCalls++
        return jsonResponse({ Result: { Token: 'should-not-happen', RefreshToken: 'rotated' } })
      }
      if (url.includes(TRAE_CHAT_PATH)) {
        v3Calls++
        sawHelios = h.get('x-helios') ?? ''
        sawMedusa = h.get('x-medusa') ?? ''
        return jsonResponse({ code: 4011, message: 'access_rejected [U002]' }, 403)
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch, async () => {
      const result = await handleProviderChat({
        providerId: 'trae',
        model: 'glm-5.2',
        wantsStream: false,
        rawBody: { model: 'trae/glm-5.2', messages: [{ role: 'user', content: 'hi' }] },
        request: new Request('https://example.test/v1/chat/completions', { method: 'POST' }),
        env: rt.env,
        realm: 'cn',
        tried: [],
        sessionKey: '',
        failoverDepth: 1,
      })
      const text = await result.response.text()
      assert.equal(v3Calls, 1, '命中 403 4011 access_rejected 后必须立即停手，绝不换第 2 个号')
      assert.equal(refreshCalls, 0, '绝不能把 403 4011 误判为令牌过期而触发 ExchangeToken 销毁 refresh_token')
      assert.ok(sawHelios.length > 0 && sawMedusa.length > 0, 'v3 请求必须带齐 X-Helios + X-Medusa 双头')
      assert.match(text, /4011|渠道校验失败/, `错误文案应保留真实原因：${text}`)

      // 账号池中两个账号均不得被冷却或触发 WAF 封禁
      const accounts = await pool.listAccounts()
      for (const acc of accounts) {
        assert.equal(acc.disabled, false)
        assert.equal(acc.softCooldownUntil, 0)
        assert.equal(acc.breakerUntil, 0)
      }
    })
  } finally {
    console.warn = origWarn
    console.error = origErr
    rt.db.close()
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(f)) fs.unlinkSync(f)
    resetTraeRuntimeCachesForTest()
  }
})

// ─────────────────── 2. AES-256-GCM 密封与 CRC32 字节级互通 ───────────────────

test('v5 AES-256-GCM sealV5 / unsealV5 与 Node crypto 逐字节互通，crc32Hex 与 node:zlib 一致', async () => {
  const payload = JSON.stringify({ hello: '你好 Trae v5', nested: { n: 42 } })
  const salt = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  const nonce = new Uint8Array([11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22])
  const at = 1_798_340_000

  const sealed = await sealV5(payload, { salt, nonce, at })
  assert.equal(sealed.pin, '0102030405060708')
  assert.equal(sealed.at, String(at))

  // ① Node createDecipheriv 解封 WebCrypto sealV5 密文
  const openedByNode = nodeOpenV5(sealed.body, sealed.pin, sealed.at)
  assert.deepEqual(openedByNode, JSON.parse(payload))

  // ② WebCrypto unsealV5 解封 Node createCipheriv 密文
  const key = Buffer.from(BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]!
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(String(at), 'ascii'))
  const ct = Buffer.concat([cipher.update(Buffer.from(payload, 'utf8')), cipher.final()])
  const nodeBody = Buffer.concat([Buffer.from(nonce), ct, cipher.getAuthTag()]).toString('base64')
  assert.equal(await unsealV5(nodeBody, sealed.pin, sealed.at), payload)

  // ③ CRC32 与 node:zlib 完全一致
  const sample = new TextEncoder().encode('trae-v5-image-crc32-check-你好世界')
  const expectedCrc = nodeCrc32(sample).toString(16).padStart(8, '0')
  assert.equal(crc32Hex(sample), expectedCrc)

  // ④ v5Headers 版本头与密封头完整
  const headers = v5Headers(makeCredential(), sealed, TRAE_APP_ID)
  assert.equal(headers['app-version'], TRAE_V5_CLIENT_VERSION)
  assert.equal(headers['x-app-version'], TRAE_V5_CLIENT_VERSION)
  assert.equal(headers['x-app-version-code'], TRAE_V5_CLIENT_CODE)
  assert.equal(headers['x-ide-version'], TRAE_V5_CLIENT_VERSION)
  assert.equal(headers['x-ide-version-code'], TRAE_V5_CLIENT_CODE)
  assert.equal(headers['x-request-pin'], sealed.pin)
  assert.equal(headers['x-requested-at'], sealed.at)
})

// ─────────────────── 3. 图片上传与降级提示（Issue #3031） ───────────────────

test('v5 图片：三步上传、顺序映射 image_id、同图去重缓存与上传失败显式告知不可见', async () => {
  resetTraeRuntimeCachesForTest()
  const cred = makeCredential()
  const imgA = 'data:image/png;base64,iVBORw0KGgpA'
  const imgB = 'data:image/png;base64,iVBORw0KGgpB'
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'earlier pic' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgpOLD' } },
      ],
    },
    { role: 'assistant', content: 'saw it' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what colour?' },
        { type: 'image_url', image_url: { url: imgA } },
        { type: 'image_url', image_url: { url: imgB } },
      ],
    },
  ]

  // 验证历史图占位与本轮两张图抽取
  const flat = flattenTraeMessages(messages, { sees: true })
  assert.ok(flat !== null)
  assert.equal(flat.images.length, 2)
  assert.ok(flat.prompt.includes('[历史图片（早前轮次已发过，本轮未重新附上）]'))
  assert.ok(flat.prompt.includes('[Image #1]') && flat.prompt.includes('[Image #2]'))

  // 三步上传 mock + CRC32 校验 + override_resource_id
  let uploadUrlCalls = 0
  const putCrcs: string[] = []
  const putPayloads: string[] = []
  const mockUploader = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const h = new Headers(init?.headers)
    if (url.endsWith(TRAE_UPLOAD_URL_PATH)) {
      uploadUrlCalls++
      const idx = uploadUrlCalls
      return jsonResponse({
        session_key: `sk-${idx}`,
        store_infos: [{ auth: `auth-${idx}`, store_uri: `store/${idx}` }],
        upload_hosts: ['https://p3-sign.byteimg.com'],
      })
    }
    if (url.startsWith('https://p3-sign.byteimg.com/store/')) {
      putCrcs.push(h.get('content-crc32') ?? '')
      const bytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array(0)
      putPayloads.push(Buffer.from(bytes).toString('base64'))
      return jsonResponse({ code: 2000 })
    }
    if (url.endsWith(TRAE_UPLOAD_COMMIT_PATH)) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { oids: string[] }
      const oid = parsed.oids[0] ?? ''
      return jsonResponse({
        Result: {
          override_resource_id: oid === 'store/1' ? 'res/renamed-1' : '',
        },
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const ids = await uploadTraeV5Images(cred, messages, { appId: TRAE_APP_ID, fetcher: mockUploader })
  assert.equal(uploadUrlCalls, 2)
  assert.equal(putCrcs.length, 2)
  assert.ok(putCrcs.every((c) => /^[0-9a-f]{8}$/.test(c)))
  assert.deepEqual([...putPayloads].sort(), ['iVBORw0KGgpA', 'iVBORw0KGgpB'])

  // 再次上传相同图片命中缓存（0 次新请求）
  await uploadTraeV5Images(cred, messages, { appId: TRAE_APP_ID, fetcher: mockUploader })
  assert.equal(uploadUrlCalls, 2, '同账号同图应命中 1h 去重缓存')

  // 构建 v5 请求体：两张图片按顺序落入 um.messages
  const built = await buildTraeV5Request({ model: 'doubao-seed-1.8', messages }, cred, 'doubao-seed-1.8', {
    appId: TRAE_APP_ID,
    imageIds: ids,
  })
  assert.ok(built !== null)
  const opened = nodeOpenV5(built.body, built.headers['x-request-pin']!, built.headers['x-requested-at']!)
  const umMsgs = ((opened.input as Record<string, unknown>).user_message as Record<string, unknown>).messages as Array<
    Record<string, unknown>
  >
  assert.equal(umMsgs.length, 3)
  assert.equal(umMsgs[1]?.type, 'image')
  assert.equal(umMsgs[2]?.type, 'image')
  assert.ok(['res/renamed-1', 'store/2'].includes(String(umMsgs[1]?.image_id)))
  assert.ok(['res/renamed-1', 'store/2'].includes(String(umMsgs[2]?.image_id)))

  // 上传失败（无 id）时：绝不静默丢图，改为告知模型看不到图片
  const builtNoIds = await buildTraeV5Request({ model: 'doubao-seed-1.8', messages }, cred, 'doubao-seed-1.8', {
    appId: TRAE_APP_ID,
    imageIds: new Map(),
  })
  assert.ok(builtNoIds !== null)
  const openedNoIds = nodeOpenV5(builtNoIds.body, builtNoIds.headers['x-request-pin']!, builtNoIds.headers['x-requested-at']!)
  const umNoIds = ((openedNoIds.input as Record<string, unknown>).user_message as Record<string, unknown>).messages as Array<
    Record<string, unknown>
  >
  assert.equal(umNoIds.length, 1, '缺失 image_id 时不得发送空 image 项')
  assert.match(String(umNoIds[0]?.text_content), /image.*can't see/i)
  resetTraeRuntimeCachesForTest()
})

// ─────────────────── 4. 长对话预算裁剪与完整 System Prompt 保留 ───────────────────

test('v5 长对话：6000 轮 O(N) 裁剪、保留完整 system prompt、单条超长保留尾部与 4026 返回 400', async () => {
  const cred = makeCredential()

  // ① 超长 system prompt 直接进主 prompt（不走会被截断的 raw_rules）
  const longSystem = 'SYSTEM-RULE-START ' + '规则细节'.repeat(20_000) + ' SYSTEM-RULE-END'
  const builtSys = await buildTraeV5Request(
    {
      model: 'glm-5.3-flash',
      messages: [
        { role: 'system', content: longSystem },
        { role: 'user', content: '请执行' },
      ],
    },
    cred,
    'glm-5.3-flash',
    { appId: TRAE_APP_ID },
  )
  assert.ok(builtSys !== null)
  const openedSys = nodeOpenV5(builtSys.body, builtSys.headers['x-request-pin']!, builtSys.headers['x-requested-at']!)
  const sysText = String(
    (((openedSys.input as Record<string, unknown>).user_message as Record<string, unknown>).messages as Array<
      Record<string, unknown>
    >)[0]?.text_content,
  )
  assert.ok(sysText.includes('SYSTEM-RULE-START') && sysText.includes('SYSTEM-RULE-END'), '超长 system prompt 必须完整送达')

  // ② 6000 条对话线性裁剪性能与保头保尾
  const many: Array<{ role: string; content: string }> = [
    { role: 'system', content: 'keep-this-system-rule' },
    { role: 'user', content: 'the original task' },
  ]
  for (let i = 0; i < 6000; i++) {
    many.push({ role: i % 2 === 0 ? 'assistant' : 'user', content: `turn ${i} ` + '看一下这段代码逻辑再改 ok'.repeat(4) })
  }
  many.push({ role: 'user', content: 'final question' })

  const t0 = performance.now()
  const fitted = await fitTraeV5Messages(many, true, null, new Map())
  const tookMs = performance.now() - t0
  const whole = `${fitted.system}\n\n${fitted.prompt}`
  assert.ok(whole.includes('keep-this-system-rule'), 'system prompt 必须保留')
  assert.ok(whole.includes('the original task'), '首条任务消息应保留')
  assert.ok(whole.includes('final question'), '最新提问必须保留')
  assert.ok(whole.includes('turn 5999 '), '最近轮次必须保留')
  assert.ok(!whole.includes('turn 0 '), '最旧中间轮次应被裁剪')
  assert.ok(whole.includes('[Earlier messages were omitted.]'))
  // 省略提示不得含 token/limit/budget/数字
  const omittedNote = whole.match(/\[[^\]]*omitted[^\]]*\]/i)?.[0] ?? ''
  assert.ok(!/flatten|budget|limit|token|\d/i.test(omittedNote))
  assert.ok(tookMs < 3000, `6000 轮单遍裁剪应 < 3000ms，实际 ${Math.round(tookMs)}ms`)

  // ③ 单条超大消息超过预算：system 完整保留 + prompt 仅保留尾部
  const singleOver = await fitTraeV5Messages(
    [
      { role: 'system', content: 'answer in French' },
      { role: 'user', content: 'head-marker ' + '文'.repeat(400_000) + ' tail-marker' },
    ],
    true,
    null,
    new Map(),
  )
  assert.equal(singleOver.system, 'answer in French')
  assert.ok(singleOver.prompt.startsWith('[The start of this message was omitted.]\n'))
  assert.ok(singleOver.prompt.includes('tail-marker'))
  assert.ok(!singleOver.prompt.includes('head-marker'))

  // ④ 4026 语义判定与 HTTP 400 映射
  const err4026 = JSON.stringify({ code: 4026, message: 'no consumed history prefix available for compaction' })
  assert.equal(traeV5Status(4026, 502), 400)
  assert.equal(isTraeNonRotatableV5Error(err4026), true)
  assert.equal(traeProvider.shouldRotate?.(400, err4026), false)
  assert.equal(classify(400, err4026).kind, 'context_exceeded')
})

// ─────────────────── 5. DeferExecuteTool 分片参数拼接 & ToolSearch 环 ───────────────────

test('v5 DeferExecuteTool：深层嵌套参数分片与任意字节切片 JSON 均完整拼接，ToolSearch 自动应答', async () => {
  const cred = makeCredential()
  const tools = [
    {
      type: 'function',
      function: {
        name: 'bash',
        description: 'run shell command',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    },
  ]

  // ① 四片嵌套对象增量分片
  const nestedMerged = mergeV5Args([
    JSON.stringify({ toolName: 'bash', params: { command: 'python3 - <<EOF\n' } }),
    JSON.stringify({ params: { command: 'for i in range(6):\n' } }),
    JSON.stringify({ params: { command: '    print(i)\n' } }),
    JSON.stringify({ params: { command: 'EOF' } }),
  ])
  assert.deepEqual(nestedMerged, {
    toolName: 'bash',
    params: { command: 'python3 - <<EOF\nfor i in range(6):\n    print(i)\nEOF' },
  })

  // ② 累积形态 + 增量形态混合
  const cumMerged = mergeV5Args([
    JSON.stringify({ params: { command: 'echo ' } }),
    JSON.stringify({ params: { command: 'echo hello' } }),
    JSON.stringify({ params: { command: ' world' } }),
  ])
  assert.deepEqual(cumMerged, { params: { command: 'echo hello world' } })

  // ③ JSON 文本按任意 7 字节切分
  const rawJson = JSON.stringify({ toolName: 'bash', params: { command: 'echo "a\nb"' } })
  const sliced = rawJson.match(/[\s\S]{1,7}/g) ?? []
  assert.deepEqual(mergeV5Args(sliced), { toolName: 'bash', params: { command: 'echo "a\nb"' } })

  // ④ 完整 ToolSearch → DeferExecuteTool 两轮代理环
  const req = { model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'run ls' }], tools }
  const v5 = await buildTraeV5Request(req, cred, 'glm-5.3-flash', { appId: TRAE_APP_ID })
  assert.ok(v5 !== null)

  let continuationPayloads: Array<Record<string, unknown>> = []
  const round1Stream = v5SseResponse([
    ['context_config', { context_id: 'ctx-tool-1' }],
    ['history', { history: { history_id: 'h-1' } }],
    ['tool_call_delta', { tool_call_id: 'ts-1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["bash"]}' }],
    ['token_usage', { prompt_tokens: 100, completion_tokens: 10 }],
    ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
  ]).body!

  const round2Fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    continuationPayloads.push(nodeOpenV5(String(init?.body ?? ''), h.get('x-request-pin')!, h.get('x-requested-at')!))
    return v5SseResponse([
      ['tool_call_delta', { tool_call_id: 'tc-1', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"bash","params":{"command":"ls ' }],
      ['tool_call_delta', { tool_call_id: 'tc-1', tool_name: 'DeferExecuteTool', arguments_delta: '-la /tmp"}}' }],
      ['token_usage', { prompt_tokens: 140, completion_tokens: 18 }],
      ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
    ])
  }) as typeof fetch

  const events = []
  for await (const ev of readTraeV5Events(round1Stream, {
    credential: cred,
    appId: TRAE_APP_ID,
    v5,
    req,
    fetcher: round2Fetcher,
  })) {
    events.push(ev)
  }

  assert.equal(continuationPayloads.length, 1)
  assert.equal(continuationPayloads[0]?.context_id, 'ctx-tool-1')
  assert.deepEqual(continuationPayloads[0]?.history_id_list, ['h-1'])
  const toolEv = events.find((e) => e.event === 'output' && e.data.tool_calls !== undefined)
  assert.ok(toolEv !== undefined && toolEv.event === 'output')
  assert.equal(toolEv.data.tool_calls?.[0]?.function.name, 'bash')
  assert.deepEqual(JSON.parse(toolEv.data.tool_calls?.[0]?.function.arguments ?? '{}'), { command: 'ls -la /tmp' })
  // usage 保留首轮 prompt_tokens 并累加两轮 completion_tokens
  const usageEv = events.find((e) => e.event === 'token_usage')
  assert.ok(usageEv !== undefined && usageEv.event === 'token_usage')
  assert.equal(usageEv.data.prompt_tokens, 100)
  assert.equal(usageEv.data.completion_tokens, 28)
})

// ─────────────────── 6. 中文工具名前缀误匹配防护（0.2.95 + 0.2.98） ───────────────────

test('🔴 中文工具名前缀误匹配防护：写入绝不运行读取，未声明 Bash 绝不运行 kill_bash', async () => {
  // ① 纯中文工具名互斥
  assert.equal(resolveTraeToolName('写入', ['读取', 'read']), undefined)
  assert.equal(resolveTraeToolName('write', ['读取', 'read']), undefined)
  assert.equal(resolveTraeToolName('写入', ['读取', '写入']), '写入')
  // ② 中文+数字互斥（保留 Unicode 字母，防剥离后只剩 "2" 而撞车）
  assert.equal(resolveTraeToolName('写入2', ['读取2']), undefined)
  // ③ 含非拉丁字符且出现多候选歧义时不猜
  assert.equal(resolveTraeToolName('读取2', ['读取_2', '读取2_']), undefined)
  // ④ 分隔符与大小写差异的唯一匹配保留
  assert.equal(resolveTraeToolName('读取-2', ['写入_2', '读取_2']), '读取_2')
  assert.equal(resolveTraeToolName('Read-File', ['读取', 'read_file']), 'read_file')
  // ⑤ loose: false 绝不子串匹配；loose: true 仅允许纯 ASCII 且不误配中文
  assert.equal(resolveTraeToolName('Bash', ['kill_bash'], { loose: false }), undefined)
  assert.equal(resolveTraeToolName('Read', ['read_file'], { loose: true }), 'read_file')
  assert.equal(resolveTraeToolName('读取', ['读取文件'], { loose: true }), undefined)

  // ⑥ v5 DeferExecuteTool 实际执行路径验证：写入保持写入，Bash 不变 kill_bash
  const cred = makeCredential()
  const tools = [
    { type: 'function', function: { name: '读取', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'kill_bash', parameters: { type: 'object', properties: {} } } },
  ]
  const req = { model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }], tools }
  const v5 = await buildTraeV5Request(req, cred, 'glm-5.3-flash', { appId: TRAE_APP_ID })
  assert.ok(v5 !== null)

  const stream = v5SseResponse([
    [
      'tool_call_delta',
      {
        tool_call_id: 'c1',
        tool_name: 'DeferExecuteTool',
        arguments_delta: JSON.stringify({ toolName: '写入', params: { path: 'a.txt' } }),
      },
    ],
    [
      'tool_call_delta',
      {
        tool_call_id: 'c2',
        tool_name: 'DeferExecuteTool',
        arguments_delta: JSON.stringify({ toolName: 'Bash', params: { command: 'ls' } }),
      },
    ],
    ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }],
  ]).body!

  const evs = []
  for await (const ev of readTraeV5Events(stream, { credential: cred, appId: TRAE_APP_ID, v5, req })) {
    evs.push(ev)
  }
  const outCalls = evs.find((e) => e.event === 'output' && e.data.tool_calls !== undefined)
  assert.ok(outCalls !== undefined && outCalls.event === 'output')
  assert.deepEqual(
    outCalls.data.tool_calls?.map((c) => c.function.name),
    ['写入', 'Bash'],
  )

  // ⑦ v3 SOLO SSE 解析路径验证
  const soloEv = parseTraeSSELine(
    'output',
    JSON.stringify({
      tool_calls: [
        { id: 's1', function_call: { name: '写入', arguments: '{}' } },
        { id: 's2', function_call: { name: 'Read-File', arguments: '{}' } },
      ],
    }),
    ['读取', 'read_file'],
  )
  const soloNames = (soloEv?.toolCalls as Array<{ function: { name: string } }>).map((c) => c.function.name)
  assert.deepEqual(soloNames, ['写入', 'read_file'])

  // TransformStream 透传验证
  const soloStream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(
        new TextEncoder().encode(
          'event:output\ndata:{"tool_calls":[{"id":"s1","function_call":{"name":"写入","arguments":"{}"}}]}\n\nevent:done\ndata:{"finish_reason":"tool_calls"}\n\n',
        ),
      )
      c.close()
    },
  })
  const soloText = await new Response(soloStream.pipeThrough(createSoloToOpenAiTransform('glm-5.2', ['读取']))).text()
  assert.ok(soloText.includes('"name":"写入"'))
  assert.ok(!soloText.includes('"name":"读取"'))
})

// ─────────────────── 7. 纯推理续问、被拒工具调用续问与 V5_STALL ───────────────────

test('v5 续问与停滞检测：纯推理续问、history 对象被拒续问、空回复不续问与 V5_STALL', async () => {
  const cred = makeCredential()
  const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: {} } } }]

  // ① 纯推理无正文 → 续问一次并拼回最终回答
  const req1 = { model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'hi' }] }
  const v5_1 = (await buildTraeV5Request(req1, cred, 'glm-5.3-flash', { appId: TRAE_APP_ID }))!
  let followUps = 0
  const evs1 = []
  for await (const ev of readTraeV5Events(
    v5SseResponse([
      ['context_config', { context_id: 'ctx-r1' }],
      ['history', { history: { history_id: 'h-r1' } }],
      ['reasoning_delta', { delta: 'thinking...' }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ]).body!,
    {
      credential: cred,
      appId: TRAE_APP_ID,
      v5: v5_1,
      req: req1,
      fetcher: (async () => {
        followUps++
        return v5SseResponse([
          ['output_text_delta', { delta: 'final answer' }],
          ['request_completion', { status: 'completed', finish_reason: 'stop' }],
        ])
      }) as typeof fetch,
    },
  )) {
    evs1.push(ev)
  }
  assert.equal(followUps, 1)
  assert.ok(evs1.some((e) => e.event === 'output' && e.data.response === 'final answer'))

  // ② 既无推理也无正文（纯空回复）→ 不续问（留给网关容灾）
  let emptyFollowUps = 0
  for await (const _ev of readTraeV5Events(
    v5SseResponse([
      ['context_config', { context_id: 'ctx-empty' }],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ]).body!,
    {
      credential: cred,
      appId: TRAE_APP_ID,
      v5: v5_1,
      req: req1,
      fetcher: (async () => {
        emptyFollowUps++
        return v5SseResponse([['request_completion', { status: 'completed', finish_reason: 'stop' }]])
      }) as typeof fetch,
    },
  )) {
    // consume
  }
  assert.equal(emptyFollowUps, 0, '纯空回复不得触发 THINK_ON 续问')

  // ③ history.messages 为对象形态的被拒裸名工具调用（无正文）→ 提醒改走 ToolSearch -> DeferExecuteTool
  const req3 = { model: 'glm-5.3-flash', messages: [{ role: 'user', content: 'run bash' }], tools }
  const v5_3 = (await buildTraeV5Request(req3, cred, 'glm-5.3-flash', { appId: TRAE_APP_ID }))!
  let rejectFollowPrompt = ''
  const evs3 = []
  for await (const ev of readTraeV5Events(
    v5SseResponse([
      ['context_config', { context_id: 'ctx-rej' }],
      [
        'history',
        {
          history: {
            history_id: 'h-rej',
            source: 'bash',
            messages: { content: "Tool's name bash is not available in given tool list" },
          },
        },
      ],
      ['request_completion', { status: 'completed', finish_reason: 'stop' }],
    ]).body!,
    {
      credential: cred,
      appId: TRAE_APP_ID,
      v5: v5_3,
      req: req3,
      fetcher: (async (_u: RequestInfo | URL, init?: RequestInit) => {
        const h = new Headers(init?.headers)
        const opened = nodeOpenV5(String(init?.body ?? ''), h.get('x-request-pin')!, h.get('x-requested-at')!)
        rejectFollowPrompt = String(
          (((opened.input as Record<string, unknown>).user_message as Record<string, unknown>).messages as Array<
            Record<string, unknown>
          >)[0]?.text_content,
        )
        return v5SseResponse([
          ['output_text_delta', { delta: 'recovered' }],
          ['request_completion', { status: 'completed', finish_reason: 'stop' }],
        ])
      }) as typeof fetch,
    },
  )) {
    evs3.push(ev)
  }
  assert.ok(rejectFollowPrompt.includes('bash') && rejectFollowPrompt.includes('ToolSearch'))
  assert.ok(evs3.some((e) => e.event === 'output' && e.data.response === 'recovered'))

  // ④ V5_STALL：静默超 stallMs 立刻报 V5_STALL（且映射到 HTTP 400、不换号）
  const stalledStream = new ReadableStream<Uint8Array>({
    start() {
      // 永不推送数据，测试停滞超时
    },
  })
  const evsStall = []
  for await (const ev of readTraeV5Events(stalledStream, {
    credential: cred,
    appId: TRAE_APP_ID,
    v5: v5_1,
    req: req1,
    stallMs: 40,
  })) {
    evsStall.push(ev)
  }
  assert.equal(evsStall[0]?.event, 'error')
  if (evsStall[0]?.event === 'error') {
    assert.equal(evsStall[0].data.code, 'V5_STALL')
    assert.equal(traeV5Status(evsStall[0].data.code, 502), 400)
    assert.equal(traeProvider.shouldRotate?.(400, 'V5_STALL'), false)
  }
})

// ─────────────────── 8. Settled Record 缓存与积分读取（Issue #3038） ───────────────────

test('v5 settled record：按 user_message_id 查 get_session_usage 合并 cached_tokens 与 credit/credits', async () => {
  resetTraeRuntimeCachesForTest()
  setTraeV5RuntimeOverridesForTest({ billingWaitMs: 300, billingSettleDelaysMs: [10, 10] })
  const cred = makeCredential()

  let capturedUmid = ''
  let billingHits = 0
  let seenSessionIds: string[] = []

  try {
    await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      if (url.includes('/batch_get_detail_param')) {
        return jsonResponse({
          function_configs: [{ function: 'solo_agent', config_info_list: [{ config_name: 'deepseek-v4.1-flash', usage: 'chat_completion' }] }],
        })
      }
      if (url.endsWith(TRAE_V5_PATH)) {
        const opened = nodeOpenV5(String(init?.body ?? ''), h.get('x-request-pin')!, h.get('x-requested-at')!)
        capturedUmid = String((opened.turn as Record<string, unknown>).user_message_id)
        return v5SseResponse([
          [
            'token_usage',
            {
              prompt_tokens: 2906,
              completion_tokens: 2,
              total_tokens: 2908,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          ],
          ['output_text_delta', { delta: 'OK' }],
          ['request_completion', { status: 'completed', finish_reason: 'stop' }],
        ])
      }
      if (url.endsWith(TRAE_BILLING_USAGE_PATH)) {
        billingHits++
        const reqJson = JSON.parse(String(init?.body ?? '{}')) as { session_id: string }
        seenSessionIds.push(reqJson.session_id)
        // 第 1 次模拟尚未完全落账（仅 input_token，cacheRead=0, credits=0），第 2 次落账
        const settled = billingHits >= 2 && reqJson.session_id === capturedUmid
        return jsonResponse({
          code: 0,
          user_usage_group_by_session: {
            credits_float: settled ? 0.01 : 0,
            extra_info: settled
              ? { cache_read_token: 2816, cache_write_token: 0, input_token: 2906, output_token: 2 }
              : { cache_read_token: 0, cache_write_token: 0, input_token: 2906, output_token: 0 },
          },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch, async () => {
      const res = await traeProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(res.status, 200)
      const raw = await res.text()
      const chunks = parseOpenAiSseChunks(raw)
      const usageChunk = chunks.find((c) => c.usage !== undefined)
      assert.ok(usageChunk !== undefined, '终态 chunk 必须携带 usage')
      const usage = usageChunk.usage as Record<string, unknown>
      assert.deepEqual(usage.prompt_tokens_details, { cached_tokens: 2816 })
      assert.equal(usage.credit, 0.01, 'usage.credit（单数）供网关扣减本地积分快照')
      assert.equal(usage.credits, 0.01, 'usage.credits（复数）兼容客户端')
      assert.equal(billingHits, 2, '第 1 次仅 input_token 落库应继续等待，第 2 次 settled 才结束')
      assert.ok(seenSessionIds.every((id) => id === capturedUmid && id.length > 0))
    })

    // 单元测试：credits_by_source 高精度聚合 + 多模型调用按比例折算 cache_read
    const scaled = await fetchTraeTurnBilling(cred, 'umid-multi', {
      usage: { prompt_tokens: 1000, completion_tokens: 50 },
      waitMs: 100,
      fetcher: (async () =>
        jsonResponse({
          code: 0,
          user_usage_group_by_session: {
            credits_by_source: { a: '0.0125', b: '0.0075' },
            extra_info: { cache_read_token: 1600, input_token: 2000, output_token: 100 },
          },
        })) as typeof fetch,
    })
    assert.ok(scaled !== null)
    assert.ok(Math.abs((scaled.credits ?? 0) - 0.02) < 1e-9)
    assert.equal(scaled.cacheRead, 800, '多次调用 input=2000 > asked=1000 时应按比例折算为 800')
    const merged = mergeTraeBillingIntoUsage({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 }, scaled)
    assert.deepEqual(merged.prompt_tokens_details, { cached_tokens: 800 })
  } finally {
    resetTraeRuntimeCachesForTest()
  }
})

// ─────────────────── 9. 企业内置模型路由、双胞胎与 5900000 / 404 回退（Issue #3042） ───────────────────

test('v5 企业内置模型（config_source: 2）：控制台路由、双胞胎消歧、5900000 通道切换与 404 回退 v3', async () => {
  resetTraeRuntimeCachesForTest()
  setTraeV5RuntimeOverridesForTest({ billingWaitMs: 50 })

  const TENANT_MODEL = 'deepseek-v4-1-flash-261214'
  const batchPayload = {
    function_configs: [
      {
        function: 'chat_v3',
        config_info_list: [
          {
            config_name: TENANT_MODEL,
            usage: 'chat_completion',
            config_source: 2,
            is_custom_model: true,
            status: true,
            display_config: { display_name: '12月火山deepseek' },
            model_detail_list: [{ model_name: TENANT_MODEL, provider: 'volcengine', max_tokens: 384_000 }],
          },
          {
            config_name: 'kimi-k3.1-pro',
            usage: 'chat_completion',
            config_source: 1,
            status: true,
            display_config: { display_name: 'Kimi-K3.1-Pro' },
            model_detail_list: [{ model_name: 'kimi-k3.1-pro__dev', max_tokens: 8192 }],
          },
          {
            config_name: 'kimi-k3.1-pro',
            usage: 'chat_completion',
            config_source: 2,
            is_custom_model: true,
            status: true,
            display_config: { display_name: 'Kimi-K3.1-Pro (Tenant)' },
            model_detail_list: [{ model_name: 'kimi-k3.1-pro', provider: 'aliyuncs', max_tokens: 8192 }],
          },
          {
            config_name: 'personal-byok-model',
            usage: 'chat_completion',
            config_source: 1,
            is_custom_model: true,
            status: true,
          },
        ],
      },
      {
        function: 'solo_agent',
        config_info_list: [
          {
            config_name: 'multi-ch-model',
            usage: 'chat_completion',
            config_source: 1,
            status: true,
          },
        ],
      },
      {
        function: 'solo_work_lite',
        config_info_list: [
          {
            config_name: 'multi-ch-model',
            usage: 'chat_completion',
            config_source: 1,
            status: true,
          },
        ],
      },
    ],
  }

  // ① parseBatchModelList：保留企业内置模型、双胞胎按 provider//name 消歧、个人 custom 仍过滤
  const parsed = parseBatchModelList(batchPayload)
  const ids = parsed.map((m) => m.id)
  assert.ok(ids.includes(TENANT_MODEL), '无重名企业内置模型保持裸名')
  assert.ok(ids.includes('kimi-k3.1-pro'), '预设模型保持裸名')
  assert.ok(ids.includes('aliyuncs//kimi-k3.1-pro'), '与预设重名的企业内置模型使用 provider//name 消歧')
  assert.ok(!ids.includes('personal-byok-model'), '非企业的个人 custom 模型仍被过滤')
  assert.deepEqual(parsed.find((m) => m.id === 'multi-ch-model')?.channels, ['solo_agent', 'solo_work_lite'])

  // ② 企业席位凭据：企业模型走 console.enterprise.trae.cn，预设走 api5-normal.mchost.guru
  const entCred = traeProvider.parseCredential({
    access_token: 'jwt-ent',
    uid: 'ent-u1',
    machine_id: 'a1'.repeat(16),
    device_id: 'b2'.repeat(16),
    enterprise_id: 'tenant-001',
    api_host: TRAE_ENTERPRISE_CONSOLE_HOST,
  })
  assert.equal(entCred.extras.enterprise_id, 'tenant-001')
  assert.equal(entCred.extras.api_host, TRAE_ENTERPRISE_CONSOLE_HOST)

  const seenRequests: Array<{ url: string; agent?: Record<string, unknown> }> = []
  try {
    await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      if (url.endsWith('/api/ide/v1/batch_get_detail_param')) {
        seenRequests.push({ url })
        return jsonResponse(batchPayload)
      }
      if (url.endsWith(TRAE_V5_PATH)) {
        const opened = nodeOpenV5(String(init?.body ?? ''), h.get('x-request-pin')!, h.get('x-requested-at')!)
        const agent = (opened.run_context as Record<string, unknown>).agent as Record<string, unknown>
        seenRequests.push({ url, agent })

        // 模拟 multi-ch-model 在 solo_agent 报 500 code 5900000，切 solo_work_lite 成功
        if (agent.config_name === 'multi-ch-model' && agent.function === 'solo_agent') {
          return jsonResponse({ code: 5900000, message: 'V5 request failed' }, 500)
        }
        return v5SseResponse([
          ['output_text_delta', { delta: `ok:${String(agent.config_name)}:${String(agent.function)}` }],
          ['request_completion', { status: 'completed', finish_reason: 'stop' }],
        ])
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch, async () => {
      // 先拉目录写入企业模型元数据
      const models = await traeProvider.listModels(entCred, new AbortController().signal)
      assert.ok(models.some((m) => m.id === TENANT_MODEL))
      assert.equal(seenRequests[0]?.url, `${TRAE_ENTERPRISE_CONSOLE_HOST}/api/ide/v1/batch_get_detail_param`)

      // (a) 独名企业模型 → console host + config_source=2 + is_custom_model=true + provider=volcengine
      const r1 = await traeProvider.chat(entCred, {
        model: TENANT_MODEL,
        body: { model: TENANT_MODEL, messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(r1.status, 200)
      assert.ok((await r1.text()).includes(`ok:${TENANT_MODEL}:chat_v3`))
      const req1 = seenRequests.at(-1)!
      assert.equal(req1.url, `${TRAE_ENTERPRISE_CONSOLE_HOST}${TRAE_V5_PATH}`)
      assert.equal(req1.agent?.config_name, TENANT_MODEL)
      assert.equal(req1.agent?.config_source, 2)
      assert.equal(req1.agent?.is_custom_model, true)
      assert.equal(req1.agent?.provider, 'volcengine')

      // (b) 双胞胎企业模型 aliyuncs//kimi-k3.1-pro → console host + 裸名 kimi-k3.1-pro + provider=aliyuncs
      const r2 = await traeProvider.chat(entCred, {
        model: 'aliyuncs//kimi-k3.1-pro',
        body: { model: 'aliyuncs//kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(r2.status, 200)
      const req2 = seenRequests.at(-1)!
      assert.equal(req2.url, `${TRAE_ENTERPRISE_CONSOLE_HOST}${TRAE_V5_PATH}`)
      assert.equal(req2.agent?.config_name, 'kimi-k3.1-pro', '必须发裸 config_name，不带 provider// 前缀')
      assert.equal(req2.agent?.config_source, 2)
      assert.equal(req2.agent?.provider, 'aliyuncs')

      // (c) 同名预设模型 kimi-k3.1-pro → api5-normal.mchost.guru + config_source=1 + is_custom_model=false
      const r3 = await traeProvider.chat(entCred, {
        model: 'kimi-k3.1-pro',
        body: { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(r3.status, 200)
      const req3 = seenRequests.at(-1)!
      assert.equal(req3.url, `${TRAE_BILLING_HOST}${TRAE_V5_PATH}`)
      assert.equal(req3.agent?.config_source, 1)
      assert.equal(req3.agent?.is_custom_model, false)
      assert.equal(req3.agent?.provider, '')

      // (d) 500 code 5900000 通道自动切换（solo_agent → solo_work_lite）
      const r4 = await traeProvider.chat(entCred, {
        model: 'multi-ch-model',
        body: { model: 'multi-ch-model', messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(r4.status, 200)
      assert.ok((await r4.text()).includes('ok:multi-ch-model:solo_work_lite'))
    })

    // (e) 企业模型不应用隐藏预设别名（Doubao_1_6 对企业模型原样发送，对预设转 Doubao-Seed-Code）
    const presetAlias = await buildTraeV5Request(
      { model: 'Doubao_1_6', messages: [{ role: 'user', content: 'hi' }] },
      entCred,
      'Doubao_1_6',
      { appId: TRAE_APP_ID },
    )
    assert.equal(presetAlias?.cfg, 'Doubao-Seed-Code')
    const entNoAlias = await buildTraeV5Request(
      { model: 'Doubao_1_6', messages: [{ role: 'user', content: 'hi' }] },
      entCred,
      'Doubao_1_6',
      { appId: TRAE_APP_ID, enterprise: { provider: 'volcengine', host: TRAE_ENTERPRISE_CONSOLE_HOST } },
    )
    assert.equal(entNoAlias?.cfg, 'Doubao_1_6')

    // (f) v5 全部通道拒绝时，报错准确携带实际 host 与 enterprise built-in model 字样
    await withMockFetch((async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith(TRAE_V5_PATH)) return jsonResponse({ code: 5900000, message: 'V5 request failed' }, 500)
      return new Response('not found', { status: 404 })
    }) as typeof fetch, async () => {
      const failRes = await traeProvider.chat(entCred, {
        model: TENANT_MODEL,
        body: { model: TENANT_MODEL, messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(failRes.status, 500)
      const errText = await failRes.text()
      assert.ok(errText.includes('enterprise built-in model'))
      assert.ok(errText.includes('console.enterprise.trae.cn'))
    })

    // (g) v5 返回 404 → 本轮仅探测一次 v5 即回退 v3 llm_utils_chat（带 X-Helios + X-Medusa）
    let v5ProbeCount = 0
    let v3HitHeaders: Headers | undefined
    await withMockFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(TRAE_V5_PATH)) {
        v5ProbeCount++
        return new Response('no route', { status: 404 })
      }
      if (url === `${TRAE_AGENT_HOST}${TRAE_CHAT_PATH}`) {
        v3HitHeaders = new Headers(init?.headers)
        return new Response(
          'event:output\ndata:{"response":"from-v3"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch, async () => {
      const fallbackRes = await traeProvider.chat(entCred, {
        model: 'multi-ch-model',
        body: { model: 'multi-ch-model', messages: [{ role: 'user', content: 'hi' }] },
        signal: new AbortController().signal,
      })
      assert.equal(fallbackRes.status, 200)
      assert.equal(v5ProbeCount, 1, 'v5 404 在一轮内只能探测一次')
      assert.ok((await fallbackRes.text()).includes('from-v3'))
      assert.ok((v3HitHeaders?.get('x-helios') ?? '').length > 0)
      assert.ok((v3HitHeaders?.get('x-medusa') ?? '').length > 0)
    })
  } finally {
    resetTraeRuntimeCachesForTest()
  }
})

// ─────────────────── 10. 纯 Web Standard 合规静态守卫 ───────────────────

test('🔴 纯 Web Standard 守卫：trae.ts 与 trae-v5.ts 零 node: / Buffer / process.env', () => {
  for (const rel of ['src/providers/trae.ts', 'src/providers/trae-v5.ts']) {
    const src = fs.readFileSync(rel, 'utf8')
    const imports = src.split('\n').filter((line) => /^\s*import\b/.test(line))
    for (const line of imports) {
      assert.ok(!line.includes('node:'), `${rel} 严禁导入 node:* 模块：${line}`)
    }
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n')
    assert.ok(!/\bBuffer\b/.test(code), `${rel} 代码中严禁使用 Node Buffer`)
    assert.ok(!/\bprocess\.env\b/.test(code), `${rel} 代码中严禁访问 process.env`)
  }
})
