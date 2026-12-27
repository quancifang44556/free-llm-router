/**
 * 可选 OTLP/HTTP JSON 追踪导出独立单元测试（PR 6D）。
 *
 * 覆盖：
 * 1. 默认关闭（Fail-Safe）零外发：未开启或未配端点时不产生任何 OTLP 网络请求；
 * 2. 严格脱敏与元数据白名单：账号 UID 强制不可逆 SHA-256 前 8 位哈希，严禁外发完整 UID、
 *    凭据、API Key、用户对话与响应正文，非白名单错误原文强制归一化；
 * 3. Header Token AES-GCM 加密落库与永不回显：未配 CREDENTIAL_KEY 时 fail-closed 拒绝，
 *    GET/POST 响应绝不回显明文或密文，支持保留更新与 clearToken 清除；
 * 4. 双分片（cn + global）同步持久化、主密钥鉴权防护与一键测通 `POST /admin/config/otel/test`；
 * 5. 超时与异常静默隔离：OTLP 端点挂起超时、返回 500、断网或解密失败均不拖慢/不影响主对话响应；
 * 6. 共享层纯 Web Standard 静态红线守卫（零 node:* / Buffer / process.env，且无跨轨道夹带）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  buildOtlpTracePayload,
  defaultOtelConfig,
  hashAccountUid,
  resetOtelConfigCache,
  sanitizeOtelEndpoint,
  type OtelSpanInput,
} from '../src/gateway/otel.js'
import { resetMaxRotateCache } from '../src/gateway/server.js'
import worker, { resetCorsConfigCache, resetProviderCatalogCacheForTest } from '../src/index.js'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(
    process.cwd(),
    '.build',
    `test-otel-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`,
  )
}

function wipe(dbPath: string): void {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
}

function makeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(Promise.resolve(p).catch(() => undefined))
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext
  return {
    ctx,
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length)
        await Promise.all(batch)
      }
    },
  }
}

function makeFreshRuntime(name: string) {
  const dbPath = dbFile(name)
  wipe(dbPath)
  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = 'test-otel-master-key-0123456789'
  rt.env.CREDENTIAL_KEY = 'test-otel-cred-key-abcdefghijklmnopqrstuvwxyz'
  rt.env.UPSTREAM_CHAT_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_BILLING_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_WEB_BASE = 'https://mock-upstream.example'
  resetMaxRotateCache()
  resetCorsConfigCache()
  resetOtelConfigCache()
  resetProviderCatalogCacheForTest()
  return {
    ...rt,
    dbPath,
    authHeaders: {
      authorization: `Bearer ${rt.env.API_KEY}`,
      'content-type': 'application/json',
    },
    cleanup() {
      resetMaxRotateCache()
      resetCorsConfigCache()
      resetOtelConfigCache()
      resetProviderCatalogCacheForTest()
      rt.db.close()
      wipe(dbPath)
    },
  }
}

async function seedBuddyAccount(
  rt: ReturnType<typeof makeFreshRuntime>,
  uid = 'acct-full-sensitive-uid-999999',
  accessToken = 'mock-upstream-bearer-secret-token-xyz',
) {
  const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  const acc = createAccountState({ uid, nickname: 'otel-tester', realm: 'cn', provider: 'buddy' })
  acc.credits = 200
  await cn.upsertAccount(acc, now)
  await cn.putCredential(
    acc.uid,
    {
      uid: acc.uid,
      provider: 'buddy',
      nickname: 'otel-tester',
      accessToken,
      refreshToken: 'mock-refresh-secret-token-xyz',
      expiresAt: now + 3_600_000,
      extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
    },
    now,
  )
}

function sseReply(
  text: string,
  usage = { prompt_tokens: 15, completion_tokens: 9, total_tokens: 24 },
): Response {
  const body =
    `data: ${JSON.stringify({
      id: 'chatcmpl-otel-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'chatcmpl-otel-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage,
    })}\n\n` +
    `data: [DONE]\n\n`
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

// ═══════════════════════════════════════════════════════════════
// 1. 纯函数脱敏与白名单测试
// ═══════════════════════════════════════════════════════════════

test('OTLP 默认配置严格关闭，端点校验拒绝非法协议与内嵌账密', () => {
  const def = defaultOtelConfig()
  assert.equal(def.enabled, false)
  assert.equal(def.endpoint, '')
  assert.equal(def.tokenEncrypted, undefined)

  assert.equal(sanitizeOtelEndpoint('https://otel.example.com/v1/traces'), 'https://otel.example.com/v1/traces')
  assert.equal(sanitizeOtelEndpoint('http://127.0.0.1:4318/v1/traces'), 'http://127.0.0.1:4318/v1/traces')
  assert.equal(sanitizeOtelEndpoint('ftp://otel.example.com/v1/traces'), '')
  assert.equal(sanitizeOtelEndpoint('javascript:alert(1)'), '')
  assert.equal(sanitizeOtelEndpoint('https://user:pass@otel.example.com/v1/traces'), '')
  assert.equal(sanitizeOtelEndpoint('https://otel.example.com/v1/traces\r\nX-Injected: 1'), '')
})

test('hashAccountUid 与 buildOtlpTracePayload：不可逆 SHA-256 哈希 + 严格白名单零敏感泄漏', async () => {
  // 即使是短 UID 或邮箱，也必须转为不可逆 8 位 SHA-256 hex，不泄露原文任何子串
  const shortHash = await hashAccountUid('alice123')
  assert.match(shortHash, /^[0-9a-f]{8}$/)
  assert.equal(shortHash, await hashAccountUid('alice123'), '同 UID 哈希稳定一致')
  assert.notEqual(shortHash, await hashAccountUid('alice124'), '不同 UID 哈希不同')
  assert.equal(shortHash.includes('alice'), false)
  assert.equal(await hashAccountUid(''), '')
  assert.equal(await hashAccountUid(undefined), '')

  // 即使通过类型绕过注入敏感字段和非白名单错误原文，也不得进入 OTLP 载荷
  const taintedInput = {
    model: 'buddy/deepseek-v4.1-flash',
    provider: 'buddy',
    uid: 'secret-account-full-uid-8888',
    inputTokens: 120,
    outputTokens: 45,
    latencyMs: 321,
    status: 502,
    toolCount: 3,
    stream: true,
    errorType: 'upstream failed with Bearer sk-secret-key and prompt=SECRET_PROMPT',
    // 以下为恶意夹带的非白名单字段
    messages: [{ role: 'user', content: 'TOP_SECRET_MESSAGE_BODY' }],
    apiKey: 'sk-should-never-appear',
    accessToken: 'tok-should-never-appear',
    intent: 'should-not-exist',
  } as unknown as OtelSpanInput

  const payload = await buildOtlpTracePayload(
    taintedInput,
    { serviceName: 'my-flr' },
    { traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef' },
  )
  const serialized = JSON.stringify(payload)

  assert.equal(serialized.includes('secret-account-full-uid-8888'), false, '绝不外发完整 UID')
  assert.equal(serialized.includes('secret-a'), false, '绝不以明文前缀方式泄露 UID')
  assert.equal(serialized.includes('TOP_SECRET_MESSAGE_BODY'), false, '绝不外发对话正文')
  assert.equal(serialized.includes('sk-should-never-appear'), false, '绝不外发 API Key')
  assert.equal(serialized.includes('tok-should-never-appear'), false, '绝不外发凭据')
  assert.equal(serialized.includes('SECRET_PROMPT'), false, '非白名单错误原文不得外发')
  assert.equal(serialized.includes('should-not-exist'), false, '不应包含未授权字段')

  const expectedHash = await hashAccountUid('secret-account-full-uid-8888')
  assert.ok(serialized.includes(`"flr.account.hash"`))
  assert.ok(serialized.includes(`"${expectedHash}"`))
  assert.ok(serialized.includes(`"flr.error.type"`))
  assert.ok(serialized.includes(`"upstream_error"`), '非法自由文本错误码应安全归一化为 upstream_error')
  assert.ok(serialized.includes(`"flr.tool_count"`))
  assert.ok(serialized.includes(`"intValue":"3"`))
  assert.ok(serialized.includes(`"boolValue":true`))
})

// ═══════════════════════════════════════════════════════════════
// 2. 默认关闭（Fail-Safe）零外发
// ═══════════════════════════════════════════════════════════════

test('默认关闭状态（以及 enabled=true 但端点为空）零 OTLP 网络请求', async () => {
  const rt = makeFreshRuntime('default-off')
  const { ctx, flush } = makeCtx()
  const origFetch = globalThis.fetch

  try {
    await seedBuddyAccount(rt)

    const getRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(getRes.status, 200)
    const getJson = (await getRes.json()) as { config: { enabled: boolean; endpoint: string; hasToken: boolean } }
    assert.equal(getJson.config.enabled, false)
    assert.equal(getJson.config.endpoint, '')
    assert.equal(getJson.config.hasToken, false)

    const seenUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      seenUrls.push(url)
      if (url.includes('/v2/chat/completions')) {
        return sseReply('ok-default-off')
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(chatRes.status, 200)
    await flush()
    assert.equal(
      seenUrls.filter((u) => !u.includes('/v2/chat/completions')).length,
      0,
      '默认关闭时绝不能产生任何 OTLP 外发请求',
    )

    // 即使启用开关但端点为空，仍严格零外发
    const saveEmptyRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ enabled: true, endpoint: '' }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveEmptyRes.status, 200)

    seenUrls.length = 0
    const chatRes2 = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hello again' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(chatRes2.status, 200)
    await flush()
    assert.equal(
      seenUrls.filter((u) => !u.includes('/v2/chat/completions')).length,
      0,
      '端点为空时绝不能产生任何 OTLP 外发请求',
    )
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 3. Token AES-GCM 加密不回显 + 双分片同步 + 一键测通 + 端到端脱敏上报
// ═══════════════════════════════════════════════════════════════

test('Token AES-GCM 加密不回显、双分片持久化、测通接口与端到端脱敏导出', async () => {
  const rt = makeFreshRuntime('e2e-otel')
  const { ctx, flush } = makeCtx()
  const origFetch = globalThis.fetch

  try {
    // 1. 缺少 CREDENTIAL_KEY 时提交明文 Token 必须 fail-closed 拒绝（HTTP 500）
    const origCredKey = rt.env.CREDENTIAL_KEY
    rt.env.CREDENTIAL_KEY = ''
    const denyRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          endpoint: 'https://otel-collector.example/v1/traces',
          token: 'otel-super-secret-token-7777',
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(denyRes.status, 500)
    rt.env.CREDENTIAL_KEY = origCredKey

    // 2. 非法端点与非法请求头名必须被 400 拒绝
    const badEpRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ enabled: true, endpoint: 'https://user:pass@otel.example/v1/traces' }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(badEpRes.status, 400)

    const badHdrRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          endpoint: 'https://otel-collector.example/v1/traces',
          headerName: 'Content-Length',
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(badHdrRes.status, 400)

    // 2.5 管理接口严禁直写 tokenEncrypted 绕过加密：无密钥时不可伪造 hasToken=true，已有密文不可被覆写
    const forgeEmptyRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: false,
          endpoint: 'https://otel-collector.example/v1/traces',
          tokenEncrypted: '{"v":1,"iv":"forged","ct":"forged"}',
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(forgeEmptyRes.status, 200)
    const forgeEmptyJson = (await forgeEmptyRes.json()) as { config: { hasToken: boolean } }
    assert.equal(forgeEmptyJson.config.hasToken, false, '外部伪造 tokenEncrypted 不得使无密钥状态变成 hasToken=true')
    const cnAfterForgeEmpty = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getOtelConfig()
    assert.equal(cnAfterForgeEmpty.tokenEncrypted, undefined, '外部伪造 tokenEncrypted 必须被忽略')

    // 3. 正常保存配置：响应绝不回显明文或密文，且同步落库至 cn + global 双分片
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          endpoint: 'https://otel-collector.example/v1/traces',
          serviceName: 'flr-prod-trace',
          headerName: 'X-Otel-Auth',
          headerPrefix: 'Token ',
          token: 'otel-super-secret-token-7777',
          sampleRate: 1,
          timeoutMs: 2500,
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)
    const saveText = await saveRes.text()
    assert.equal(saveText.includes('otel-super-secret-token-7777'), false, 'POST 响应绝不回显明文 Token')
    assert.equal(saveText.includes('tokenEncrypted'), false, 'POST 响应绝不泄露密文字段')
    const saveJson = JSON.parse(saveText) as { config: { hasToken: boolean; enabled: boolean } }
    assert.equal(saveJson.config.hasToken, true)
    assert.equal(saveJson.config.enabled, true)

    const getRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    const getText = await getRes.text()
    assert.equal(getText.includes('otel-super-secret-token-7777'), false, 'GET 响应绝不回显明文 Token')
    assert.equal(getText.includes('tokenEncrypted'), false, 'GET 响应绝不泄露密文字段')

    const cnStored = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getOtelConfig()
    const glStored = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).getOtelConfig()
    assert.ok(cnStored.tokenEncrypted && cnStored.tokenEncrypted.includes('"v":1'), '落库必须为 AES-GCM v1 密文')
    assert.equal(cnStored.tokenEncrypted.includes('otel-super-secret'), false, '落库密文不得包含明文')
    assert.deepEqual(glStored, cnStored, 'cn 与 global 双分片配置必须完全同步')

    // 已有密文时提交伪造 tokenEncrypted 不得覆写原密文
    const forgeOverwriteRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          serviceName: 'flr-prod-trace',
          tokenEncrypted: '{"v":1,"iv":"tampered","ct":"tampered"}',
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(forgeOverwriteRes.status, 200)
    const cnAfterOverwrite = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getOtelConfig()
    assert.equal(cnAfterOverwrite.tokenEncrypted, cnStored.tokenEncrypted, '伪造 tokenEncrypted 不得覆写既有密文')

    // 4. 拦截 fetch：校验一键测通（复用加密 token + 临时覆盖 + clearToken）
    const otelReqs: Array<{ url: string; auth: string | null; body: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('https://otel-collector.example/')) {
        const hdrs = new Headers(init?.headers)
        otelReqs.push({
          url,
          auth: hdrs.get('x-otel-auth'),
          body: String(init?.body ?? ''),
        })
        return new Response(JSON.stringify({ partialSuccess: {} }), { status: 200 })
      }
      if (url.includes('/v2/chat/completions')) {
        return sseReply('绝对机密助手回复-SECRET_REPLY_4567')
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const testRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel/test', {
        method: 'POST',
        headers: rt.authHeaders,
        body: '{}',
      }),
      rt.env,
      ctx,
    )
    assert.equal(testRes.status, 200)
    const testText = await testRes.text()
    assert.equal(testText.includes('otel-super-secret-token-7777'), false, '测通响应绝不回显 Token')
    assert.equal(otelReqs.length, 1)
    assert.equal(otelReqs[0]?.auth, 'Token otel-super-secret-token-7777')
    assert.ok(otelReqs[0]?.body.includes('flr.otel.connectivity_test'))

    // 测通传入 clearToken: true 时不应附带已存旧令牌
    otelReqs.length = 0
    const testNoTok = await worker.fetch(
      new Request('http://localhost/admin/config/otel/test', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ clearToken: true }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(testNoTok.status, 200)
    assert.equal(otelReqs[0]?.auth, null, 'clearToken: true 测通不应携带旧令牌')

    // 5. 端到端对话：经 ctx.waitUntil 异步导出，严格验证白名单字段且零敏感泄露
    const fullUid = 'acct-full-sensitive-id-001'
    const upstreamTok = 'upstream-secret-bearer-token-999'
    await seedBuddyAccount(rt, fullUid, upstreamTok)
    otelReqs.length = 0

    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          tools: [
            { type: 'function', function: { name: 'tool_a', parameters: { type: 'object', properties: {} } } },
            { type: 'function', function: { name: 'tool_b', parameters: { type: 'object', properties: {} } } },
          ],
          messages: [{ role: 'user', content: '这是绝对机密的银行卡号 SECRET_PROMPT_987654' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(chatRes.status, 200)
    await flush()

    assert.equal(otelReqs.length, 1, '对话完成后应经 ctx.waitUntil 异步导出 1 条 OTLP span')
    const exported = otelReqs[0]!.body
    const expectedUidHash = await hashAccountUid(fullUid)

    assert.equal(exported.includes('SECRET_PROMPT_987654'), false, '严禁外发用户对话正文')
    assert.equal(exported.includes('SECRET_REPLY_4567'), false, '严禁外发助手回复正文')
    assert.equal(exported.includes(fullUid), false, '严禁外发完整账号 UID')
    assert.equal(exported.includes('acct-ful'), false, '账号标识必须是不可逆哈希而非明文截断')
    assert.equal(exported.includes(upstreamTok), false, '严禁外发上游凭据')
    assert.equal(exported.includes(rt.env.API_KEY!), false, '严禁外发网关 API Key')

    assert.ok(exported.includes(`"flr.account.hash"`))
    assert.ok(exported.includes(`"${expectedUidHash}"`), '应携带 8 位 SHA-256 匿名哈希')
    assert.ok(exported.includes('"flr.model"'))
    assert.ok(exported.includes('"buddy/deepseek-v4.1-flash"'))
    assert.ok(exported.includes('"flr.provider"'))
    assert.ok(exported.includes('"buddy"'))
    assert.ok(exported.includes('"flr.tool_count"'))
    assert.ok(exported.includes('"intValue":"2"'))
    assert.ok(exported.includes('"gen_ai.usage.input_tokens"'))
    assert.ok(exported.includes('"intValue":"15"'))
    assert.ok(exported.includes('"gen_ai.usage.output_tokens"'))
    assert.ok(exported.includes('"intValue":"9"'))
    assert.ok(exported.includes('"flr.latency_ms"'))
    assert.ok(exported.includes('"http.response.status_code"'))
    assert.ok(exported.includes('"flr.stream"'))

    // 6. 流式对话（stream: true）上报校验 + sampleRate=0 零外发 + 子密钥禁止读写/测通
    otelReqs.length = 0
    const streamRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: true,
          messages: [{ role: 'user', content: 'STREAM_SECRET_PROMPT_XYZ' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(streamRes.status, 200)
    // 消费完 SSE 流，触发 onFinish 记账与 OTLP 异步上报
    const sseText = await streamRes.text()
    assert.ok(sseText.includes('[DONE]'))
    await flush()
    assert.equal(otelReqs.length, 1, '流式对话完成后应导出 1 条 OTLP span')
    assert.equal(otelReqs[0]!.body.includes('STREAM_SECRET_PROMPT_XYZ'), false)
    assert.ok(otelReqs[0]!.body.includes('"flr.stream"'))
    assert.ok(otelReqs[0]!.body.includes('"boolValue":true'))

    // sampleRate: 0 时即便启用也零外发
    const zeroRateRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ sampleRate: 0 }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(zeroRateRes.status, 200)
    otelReqs.length = 0
    const sampledOutRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'sampled out' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(sampledOutRes.status, 200)
    await flush()
    assert.equal(otelReqs.length, 0, 'sampleRate=0 时必须零外发')

    // 子密钥严禁读写或测通 OTLP 配置（仅主密钥可用）
    const createSubRes = await worker.fetch(
      new Request('http://localhost/admin/apikeys', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ name: 'otel-subkey-test' }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(createSubRes.status, 200)
    const createdSub = (await createSubRes.json()) as { key?: string }
    const subKey = createdSub.key ?? ''
    assert.ok(subKey.length > 0, '应创建出子密钥')
    const subHeaders = { authorization: `Bearer ${subKey}`, 'content-type': 'application/json' }
    const subGet = await worker.fetch(
      new Request('http://localhost/admin/config/otel', { headers: subHeaders }),
      rt.env,
      ctx,
    )
    assert.ok(subGet.status === 401 || subGet.status === 403, `子密钥读取 OTLP 配置应被拒（实测 ${subGet.status}）`)
    const subPost = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: subHeaders,
        body: JSON.stringify({ enabled: true, endpoint: 'https://evil.example/v1/traces' }),
      }),
      rt.env,
      ctx,
    )
    assert.ok(subPost.status === 401 || subPost.status === 403, `子密钥修改 OTLP 配置应被拒（实测 ${subPost.status}）`)
    const subTest = await worker.fetch(
      new Request('http://localhost/admin/config/otel/test', {
        method: 'POST',
        headers: subHeaders,
        body: JSON.stringify({ endpoint: 'https://evil.example/v1/traces' }),
      }),
      rt.env,
      ctx,
    )
    assert.ok(subTest.status === 401 || subTest.status === 403, `子密钥测通 OTLP 应被拒（实测 ${subTest.status}）`)

    // 7. clearToken 持久化清除同步双分片
    const clearRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ clearToken: true }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(clearRes.status, 200)
    const clearJson = (await clearRes.json()) as { config: { hasToken: boolean } }
    assert.equal(clearJson.config.hasToken, false)
    const cnAfterClear = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getOtelConfig()
    const glAfterClear = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).getOtelConfig()
    assert.equal(cnAfterClear.tokenEncrypted, undefined)
    assert.equal(glAfterClear.tokenEncrypted, undefined)
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 4. 超时与错误静默隔离，绝不拖慢或破坏主对话链路
// ═══════════════════════════════════════════════════════════════

test('OTLP 超时、500 错误、网络异常均静默隔离且绝不拖慢主请求响应', async () => {
  const rt = makeFreshRuntime('timeout-isolation')
  const { ctx, flush } = makeCtx()
  const origFetch = globalThis.fetch

  try {
    await seedBuddyAccount(rt)
    // 配置最短合法超时 500ms
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          endpoint: 'https://slow-otel.example/v1/traces',
          timeoutMs: 500,
          sampleRate: 1,
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)

    // 场景 A：OTLP 端点永远挂起，必须通过 AbortController 在 500ms 附近中止，且主请求 < 300ms 立即返回
    let otelAborted = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://slow-otel.example/v1/traces') {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            otelAborted = true
            reject(new Error('aborted by timeout'))
          })
        })
      }
      if (url.includes('/v2/chat/completions')) {
        return sseReply('fast-main-reply')
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const t0 = Date.now()
    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      }),
      rt.env,
      ctx,
    )
    const mainElapsed = Date.now() - t0
    assert.equal(chatRes.status, 200)
    const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> }
    assert.equal(chatJson.choices[0]?.message.content, 'fast-main-reply')
    assert.ok(mainElapsed < 400, `主请求不应等待 OTLP 超时（实测 ${mainElapsed}ms）`)

    await flush()
    assert.equal(otelAborted, true, '后台 OTLP 请求应被严格短超时中断')

    // 场景 B：OTLP 端点直接抛网络异常，主请求仍 200 且 flush 静默完成不抛错
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://slow-otel.example/v1/traces') {
        throw new TypeError('network unreachable')
      }
      if (url.includes('/v2/chat/completions')) {
        return sseReply('ok-despite-otel-crash')
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const chatRes2 = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'ping2' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(chatRes2.status, 200)
    await flush()

    // 场景 C：一键测通遇到 500 时返回 502 与结构化失败信息
    globalThis.fetch = (async () => new Response('collector overloaded', { status: 503 })) as typeof fetch
    const failTestRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel/test', {
        method: 'POST',
        headers: rt.authHeaders,
        body: '{}',
      }),
      rt.env,
      ctx,
    )
    assert.equal(failTestRes.status, 502)
    const failJson = (await failTestRes.json()) as { ok: boolean; result: { status: number; error?: string } }
    assert.equal(failJson.ok, false)
    assert.equal(failJson.result.status, 503)
    assert.ok(failJson.result.error?.includes('collector overloaded'))
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 5. 共享层纯 Web Standard 静态守卫（零 node:* / Buffer / process.env / 跨轨道夹带）
// ═══════════════════════════════════════════════════════════════

test('src/gateway/otel.ts 严格纯 Web Standard 且无其他轨道夹带', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/gateway/otel.ts'), 'utf8')
  assert.equal(/from\s+['"]node:/.test(src), false, '不得依赖 node:*')
  assert.equal(/\bBuffer\b/.test(src), false, '不得使用 Buffer')
  assert.equal(/\bprocess\.env\b/.test(src), false, '不得使用 process.env')
  assert.equal(/intent-routing|window-warmup|schedule\.js/.test(src), false, '不得夹带其他拆分轨道模块')
})
