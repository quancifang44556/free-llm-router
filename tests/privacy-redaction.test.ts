/**
 * 双向隐私脱敏（Privacy Redaction）与可选语义推理模型增强的完整单测与端到端集成测试。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import worker from '../src/index.js'
import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  MAX_PENDING_SUFFIX_LEN,
  MAX_PLACEHOLDER_LEN,
  PRIVACY_FALLBACK_KEY_EPOCH,
  PRIVACY_FALLBACK_PLACEHOLDER_SEED,
  PrivacyRedactBlockedError,
  PrivacyRedactConfigError,
  PrivacyRedactFailClosedError,
  StreamingPlaceholderRestorer,
  clearPrivacyRedactStats,
  defaultStoredPrivacyRedactConfig,
  derivePlaceholderSalt,
  getPrivacyRedactStats,
  isPlaceholderPrefix,
  isPublicIpv4,
  isValidBankCard,
  isValidChineseIdCard,
  makeDeterministicPlaceholder,
  mergeAndValidatePrivacyRedactConfig,
  redactOutboundChatRequest,
  redactSingleText,
  resetPrivacyRedactConfigCache,
  resetPrivacyRedactRuntimeForTest,
  testPrivacyModelDetector,
  toPublicPrivacyRedactConfig,
  wrapPrivacyRestoreSseStream,
  type RuntimePrivacyRedactConfig,
} from '../src/gateway/privacy-redact.js'
import { streamResponse } from '../src/gateway/server.js'

const ADMIN_KEY = 'privacy-test-admin-key-2026'
const CRED_KEY = 'privacy-test-cred-key-32bytes-seed!!'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(process.cwd(), '.build', `test-privacy-${name}.db`)
}

function wipe(dbPath: string): void {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
}

function withEnv(dbPath: string, vars: Record<string, string>) {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  try {
    return createNodeRuntime(dbPath)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function makeRuntimeConfig(
  overrides: Partial<RuntimePrivacyRedactConfig> = {},
): RuntimePrivacyRedactConfig {
  const base = toPublicPrivacyRedactConfig(defaultStoredPrivacyRedactConfig())
  return {
    ...base,
    enabled: true,
    ...overrides,
    categories: {
      ...base.categories,
      ...(overrides.categories ?? {}),
    },
    modelDetector: {
      ...base.modelDetector,
      ...(overrides.modelDetector ?? {}),
    },
  }
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  out += decoder.decode()
  return out
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
}

// ───────────────────── 1. 确定性高置信规则与反误报 ─────────────────────

test('高置信密钥：PEM / API Key / JWT / Bearer / URL 密码 / .env 赋值精准脱敏且往返无损', async () => {
  resetPrivacyRedactRuntimeForTest()
  const cfg = makeRuntimeConfig()
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAtestPrivateKeyMaterialLine0123456789abcdef',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n')
  const openaiKey = 'sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE'
  const ghToken = 'ghp_1234567890abcdefghijklmnopQRSTUV'
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV'
  const bearerTok = 'tok_live_real_bearer_value_99887766'
  // 刻意构造密码与主机名重名场景，验证 RegExp `d` 标志精确定位密码段
  const dbUrl = 'postgres://admin:prodpass99@prodpass99.internal:5432/app'
  const envLine = 'DB_PASSWORD="SuperStrongPass#2026"\nAPI_KEY="your_api_key"\nSECRET="${ENV_SECRET}"'

  const sample = [
    pem,
    `key1=${openaiKey}`,
    `key2=${ghToken}`,
    `jwt=${jwt}`,
    `Authorization: Bearer ${bearerTok}`,
    `url=${dbUrl}`,
    envLine,
  ].join('\n')

  const res = await redactSingleText(sample, cfg, { salt: 'unit-salt' })

  assert.equal(res.restoredText, sample, '往返还原必须 100% 字节一致')
  assert.ok(!res.redactedText.includes('MIIEowIBAAKCAQEA'), 'PEM 私钥不得外泄')
  assert.ok(!res.redactedText.includes(openaiKey), 'OpenAI Key 不得外泄')
  assert.ok(!res.redactedText.includes(ghToken), 'GitHub Token 不得外泄')
  assert.ok(!res.redactedText.includes(jwt), 'JWT 不得外泄')
  assert.ok(!res.redactedText.includes(bearerTok), 'Bearer Token 不得外泄')
  assert.ok(res.redactedText.includes('Authorization: Bearer {{BEARER_TOKEN_'), 'Bearer 前缀应保留')
  assert.ok(
    res.redactedText.includes('@prodpass99.internal:5432/app'),
    'URL 主机名必须保留，不能被同名密码替换错位',
  )
  assert.ok(!res.redactedText.includes('admin:prodpass99@'), 'URL 密码段必须被替换')
  assert.ok(!res.redactedText.includes('SuperStrongPass#2026'), '.env 真实密码必须被替换')
  assert.ok(res.redactedText.includes('DB_PASSWORD="{{SECRET_'), '.env 键名与引号结构应保留')
  // 反误报校验
  assert.ok(res.redactedText.includes('API_KEY="your_api_key"'), '示例占位值 your_api_key 不得误报')
  assert.ok(res.redactedText.includes('SECRET="${ENV_SECRET}"'), '环境变量引用 ${ENV_SECRET} 不得误报')
})

test('PII 规则：邮箱排除测试域与资源名、身份证 GB 校验、银行卡 Luhn、公网 IP 开关', async () => {
  resetPrivacyRedactRuntimeForTest()
  // 合法 18 位中国大陆身份证号（11010519491231002X 是 GB 11643 标准校验测试号）
  assert.equal(isValidChineseIdCard('11010519491231002X'), true)
  assert.equal(isValidChineseIdCard('110105194912310021'), false, '校验位错误应拒')
  assert.equal(isValidChineseIdCard('11010520240231002X'), false, '非法日期 2月31日 应拒')

  // Luhn 银行卡校验
  assert.equal(isValidBankCard('6222 0202 0011 2233 444'), false)
  assert.equal(isValidBankCard('4532 0151 1283 0366'), true)
  assert.equal(isValidBankCard('4444 4444 4444 4444'), false, '全同数字应拒')

  // 公网 IP 校验
  assert.equal(isPublicIpv4('8.8.8.8'), true)
  assert.equal(isPublicIpv4('192.168.1.10'), false)
  assert.equal(isPublicIpv4('10.0.0.1'), false)
  assert.equal(isPublicIpv4('127.0.0.1'), false)
  assert.equal(isPublicIpv4('172.16.5.1'), false)

  const cfg = makeRuntimeConfig({
    categories: {
      secrets: true,
      email: true,
      phone: true,
      idCard: true,
      bankCard: true,
      publicIp: true,
    },
  })
  const text = [
    '真邮箱 alice@acme-corp.io，假邮箱 bob@example.com，测试 dev@foo.test，图标 icon@2x.png',
    '手机号 13912345678，身份证 11010519491231002X，卡号 4532 0151 1283 0366',
    '公网 8.8.4.4，私网 192.168.1.8，版本号 v1.2.3.4',
  ].join('\n')

  const res = await redactSingleText(text, cfg, { salt: 'pii-salt' })
  assert.equal(res.restoredText, text)
  assert.ok(!res.redactedText.includes('alice@acme-corp.io'))
  assert.ok(res.redactedText.includes('bob@example.com'), 'example.com 应排除')
  assert.ok(res.redactedText.includes('dev@foo.test'), '.test 应排除')
  assert.ok(res.redactedText.includes('icon@2x.png'), '@2x.png 资源名应排除')
  assert.ok(!res.redactedText.includes('13912345678'))
  assert.ok(!res.redactedText.includes('11010519491231002X'))
  assert.ok(!res.redactedText.includes('4532 0151 1283 0366'))
  assert.ok(!res.redactedText.includes('8.8.4.4'))
  assert.ok(res.redactedText.includes('192.168.1.8'), '私网 IP 不应脱敏')
  assert.ok(res.redactedText.includes('v1.2.3.4'), '版本号不应脱敏')
})

test('自定义敏感词、自定义正则（防 ReDoS）与「从不脱敏」通配白名单', async () => {
  resetPrivacyRedactRuntimeForTest()
  // 验证 ReDoS 嵌套量词被拒绝
  await assert.rejects(
    () =>
      mergeAndValidatePrivacyRedactConfig(
        defaultStoredPrivacyRedactConfig(),
        { customRegexes: [{ label: 'BAD', pattern: '(a+)+' }] },
        async (p) => p,
      ),
    PrivacyRedactConfigError,
  )

  const cfg = makeRuntimeConfig({
    customTerms: ['星河计划', '绝密代号Alpha'],
    customRegexes: [{ label: 'EMP_ID', pattern: 'EMP-[0-9]{6}' }],
    allowlist: ['*@trusted-demo.cn', 'EMP-000*'],
  })

  const sample =
    '项目：星河计划，员工 EMP-123456 和测试号 EMP-000111，邮箱 vip@trusted-demo.cn 与 real@client.cn。'
  const res = await redactSingleText(sample, cfg, { salt: 'custom-salt' })

  assert.equal(res.restoredText, sample)
  assert.ok(!res.redactedText.includes('星河计划'))
  assert.ok(!res.redactedText.includes('EMP-123456'))
  assert.ok(res.redactedText.includes('EMP-000111'), '白名单通配 EMP-000* 应放行')
  assert.ok(res.redactedText.includes('vip@trusted-demo.cn'), '白名单通配 *@trusted-demo.cn 应放行')
  assert.ok(!res.redactedText.includes('real@client.cn'))
})

test('确定性占位符：同原值多次出现与多轮请求映射一致，且已有占位符不二次打码', async () => {
  resetPrivacyRedactRuntimeForTest()
  const cfg = makeRuntimeConfig()
  const key = 'sk-proj-deterministic1234567890abcdef'
  const r1 = await redactSingleText(`A=${key} B=${key}`, cfg, { salt: 'same-salt' })
  const r2 = await redactSingleText(`C=${key}`, cfg, { salt: 'same-salt' })
  const expectedPh = makeDeterministicPlaceholder('API_KEY', key, 'same-salt')

  assert.equal(r1.redactedText, `A=${expectedPh} B=${expectedPh}`)
  assert.equal(r2.redactedText, `C=${expectedPh}`)

  // 对已经含占位符的文本再次扫描，绝不二次打码
  const r3 = await redactSingleText(r1.redactedText, cfg, { salt: 'same-salt' })
  assert.equal(r3.redactedText, r1.redactedText)
  assert.equal(r3.hits.length, 0)
})

// ───────────────────── 2. 流式跨 chunk 还原 & Tool Call JSON 转义 ─────────────────────

test('StreamingPlaceholderRestorer：单字符拆分 chunk 还原、孤立大括号 flush 与未知模板保留', () => {
  const ph = makeDeterministicPlaceholder('SECRET', 'val"with\\slash\nnewline', 's')
  const map = new Map([[ph, 'val"with\\slash\nnewline']])
  const restorer = new StreamingPlaceholderRestorer((k) => map.get(k))

  const input = `前缀 ${ph} 未知 {{NOT_IN_MAP}} 尾部孤立{`
  let output = ''
  for (const ch of input) {
    output += restorer.push(ch)
  }
  output += restorer.flush()

  assert.equal(output, `前缀 val"with\\slash\nnewline 未知 {{NOT_IN_MAP}} 尾部孤立{`)
})

test('wrapPrivacyRestoreSseStream：跨 chunk 切分文本、Tool Call JSON 转义还原与 finish_reason 同帧保序', async () => {
  resetPrivacyRedactRuntimeForTest()
  const rawSecret = 'pass"quote\\slash\nline2'
  const ph = makeDeterministicPlaceholder('SECRET', rawSecret, 'sse-salt')

  const session = {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    action: 'mask' as const,
    keyEpoch: 'test-epoch',
    placeholderToRaw: new Map([[ph, rawSecret]]),
    hits: [],
    hitCount: 1,
    modelUsed: false,
    modelDegraded: false,
  }

  // 构造把占位符故意从中间撕裂成 4 个 SSE chunk 的流，并测试 tool_calls.arguments 中的 JSON 转义安全
  const p1 = ph.slice(0, 4)
  const p2 = ph.slice(4, 11)
  const p3 = ph.slice(11)

  const frames = [
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: `结果:${p1}` }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: p2 }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: `${p3} 结尾{` }, finish_reason: 'stop' }] })}\n\n`,
    // 工具参数被切碎并含特殊字符原值
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'save', arguments: `{"pwd":"${p1}` } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: `${p2}${p3}"}` } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]

  const restoredSse = await readStreamText(wrapPrivacyRestoreSseStream(streamFromChunks(frames), session))

  let fullContent = ''
  let fullArgs = ''
  for (const line of restoredSse.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:') || t === 'data: [DONE]') continue
    const obj = JSON.parse(t.slice(5).trim()) as {
      choices?: Array<{
        delta?: {
          content?: string
          tool_calls?: Array<{ function?: { arguments?: string } }>
        }
      }>
    }
    const delta = obj.choices?.[0]?.delta
    if (typeof delta?.content === 'string') fullContent += delta.content
    const arg = delta?.tool_calls?.[0]?.function?.arguments
    if (typeof arg === 'string') fullArgs += arg
  }

  assert.equal(fullContent, `结果:${rawSecret} 结尾{`, '同帧 finish_reason 与跨 chunk 内容顺序必须严格一致')
  const parsedArgs = JSON.parse(fullArgs) as { pwd: string }
  assert.equal(parsedArgs.pwd, rawSecret, 'Tool Call 参数中含引号/反斜杠/换行的原值还原后必须仍是合法 JSON')
})

// ───────────────────── 3. 动作模式、供应商范围与 thinking 签名保护 ─────────────────────

test('三种动作模式（mask / warn / block）、供应商豁免与 thinking 签名块保护', async () => {
  resetPrivacyRedactRuntimeForTest()
  const rawBody = {
    model: 'test-model',
    messages: [
      {
        role: 'assistant',
        content: '记录邮箱 ops@real-company.com',
        reasoning_content: '内部思维链含 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE 不得改写',
        thinking: 'thinking 签名内容 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE',
        signature: 'sig_opaque_hmac_token',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '联系 13812345678' },
          { type: 'thinking', thinking: '不应动 13812345678' },
        ],
      },
    ],
  }

  // ① 供应商豁免（exclude）
  const excludeCfg = makeRuntimeConfig({ providerScope: 'exclude', providers: ['trusted'] })
  const skipped = await redactOutboundChatRequest({
    rawBody,
    providerId: 'trusted',
    model: 'm1',
    config: excludeCfg,
  })
  assert.equal(skipped.body, rawBody, '豁免供应商必须原样放行')
  assert.equal(skipped.session, undefined)

  // ② warn 模式：不改写请求体但记观测
  const warnCfg = makeRuntimeConfig({ action: 'warn' })
  const warned = await redactOutboundChatRequest({
    rawBody,
    providerId: 'buddy',
    model: 'm1',
    config: warnCfg,
  })
  assert.equal(warned.body, rawBody, 'warn 模式不改写请求体')
  assert.equal(getPrivacyRedactStats().totalWarned, 1)

  // ③ block 模式：抛出 422 阻止外发，且报错信息不含敏感明文
  const blockCfg = makeRuntimeConfig({ action: 'block' })
  await assert.rejects(
    () =>
      redactOutboundChatRequest({
        rawBody,
        providerId: 'buddy',
        model: 'm1',
        config: blockCfg,
      }),
    (err: unknown) => {
      assert.ok(err instanceof PrivacyRedactBlockedError)
      assert.equal(err.status, 422)
      assert.ok(!err.message.includes('13812345678'), '拦截报错绝不能泄露原值')
      assert.ok(!err.message.includes('ops@real-company.com'))
      return true
    },
  )

  // ④ mask 模式：改写可见正文，严格保留 reasoning_content / thinking / signature 不动
  const maskCfg = makeRuntimeConfig({ action: 'mask' })
  const masked = await redactOutboundChatRequest({
    rawBody,
    providerId: 'buddy',
    model: 'm1',
    config: maskCfg,
  })
  const msgs = (masked.body as { messages: Array<Record<string, unknown>> }).messages
  assert.ok(!String(msgs[0]!.content).includes('ops@real-company.com'))
  assert.equal(
    msgs[0]!.reasoning_content,
    rawBody.messages[0]!.reasoning_content,
    'reasoning_content 不得被改写',
  )
  assert.equal(msgs[0]!.thinking, rawBody.messages[0]!.thinking, 'thinking 不得被改写')
  assert.equal(msgs[0]!.signature, 'sig_opaque_hmac_token', 'signature 不得被改写')
  const parts = msgs[1]!.content as Array<Record<string, unknown>>
  assert.ok(!String(parts[0]!.text).includes('13812345678'))
  assert.equal(parts[1]!.thinking, '不应动 13812345678', 'content 数组中 thinking 块不得改写')
})

// ───────────────────── 4. 可选语义推理模型（OpenAI 兼容 & Sidecar）+ 缓存 + Fail-Closed ─────────────────────

test('可选推理模型模式 A（OpenAI 兼容）：抽取自然语言人名/地址并命中增量哈希缓存', async () => {
  resetPrivacyRedactRuntimeForTest()
  let calls = 0
  const mockFetch: typeof fetch = async (_url, init) => {
    calls += 1
    assert.equal(init?.method, 'POST')
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              entities: [
                { text: '林知夏', type: 'PERSON', score: 0.94 },
                { text: '杭州市西湖区文三路100号', type: 'ADDRESS', score: 0.91 },
                { text: '低置信词', type: 'PERSON', score: 0.42 },
              ],
            }),
          },
        },
      ],
    })
  }

  const cfg = makeRuntimeConfig({
    modelDetector: {
      enabled: true,
      kind: 'openai',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:3b',
      minScore: 0.75,
      timeoutMs: 3000,
      onError: 'fail_closed',
      hasApiKey: false,
    },
  })

  const body = {
    model: 'm1',
    messages: [{ role: 'user', content: '客户林知夏住在杭州市西湖区文三路100号，不要动低置信词。' }],
  }

  const r1 = await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: cfg,
    fetchImpl: mockFetch,
  })
  assert.equal(calls, 1)
  const text1 = String((r1.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!text1.includes('林知夏'))
  assert.ok(!text1.includes('杭州市西湖区文三路100号'))
  assert.ok(text1.includes('低置信词'), '低于 minScore 阈值的实体不得脱敏')
  assert.ok(text1.includes('{{PERSON_') && text1.includes('{{ADDRESS_'))

  // 相同历史消息第二轮进来应直接命中增量哈希缓存，不再重复推理
  const r2 = await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: cfg,
    fetchImpl: mockFetch,
  })
  assert.equal(calls, 1, '历史未变段落应命中增量缓存，不再请求推理模型')
  assert.ok(getPrivacyRedactStats().totalModelCacheHits >= 1)
  assert.equal(
    String((r2.body as { messages: Array<{ content: string }> }).messages[0]!.content),
    text1,
  )
})

test('可选推理模型模式 B（PII Sidecar）+ Fail-Closed 503 与 rules_only 降级策略', async () => {
  resetPrivacyRedactRuntimeForTest()
  const sidecarFetch: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:8788/detect')
    const parsed = JSON.parse(String(init?.body)) as { texts: string[] }
    const results = parsed.texts.map((t) => {
      const idx = t.indexOf('陈明远')
      return idx >= 0 ? [{ start: idx, end: idx + 3, label: 'PERSON', score: 0.96 }] : []
    })
    return Response.json({ results })
  }

  const sidecarCfg = makeRuntimeConfig({
    modelDetector: {
      enabled: true,
      kind: 'sidecar',
      baseUrl: 'http://127.0.0.1:8788',
      model: '',
      minScore: 0.75,
      timeoutMs: 3000,
      onError: 'fail_closed',
      hasApiKey: false,
    },
  })

  const okRes = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: '负责人陈明远已确认。' }] },
    providerId: 'buddy',
    model: 'm',
    config: sidecarCfg,
    fetchImpl: sidecarFetch,
  })
  const maskedText = String((okRes.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!maskedText.includes('陈明远'))
  assert.ok(maskedText.includes('{{PERSON_'))

  // 故障 + fail_closed ⇒ 必须抛 503，绝不裸奔发送原文
  const brokenFetch: typeof fetch = async () => {
    throw new Error('ECONNREFUSED')
  }
  await assert.rejects(
    () =>
      redactOutboundChatRequest({
        rawBody: { model: 'm', messages: [{ role: 'user', content: '新文本含密码 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE' }] },
        providerId: 'buddy',
        model: 'm',
        config: sidecarCfg,
        fetchImpl: brokenFetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof PrivacyRedactFailClosedError)
      assert.equal(err.status, 503)
      return true
    },
  )

  // 故障 + rules_only ⇒ 降级仅用确定性规则继续保护高置信密钥
  const fallbackCfg = makeRuntimeConfig({
    modelDetector: {
      ...sidecarCfg.modelDetector,
      onError: 'rules_only',
    },
  })
  const degradedRes = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: '降级测试 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE' }] },
    providerId: 'buddy',
    model: 'm',
    config: fallbackCfg,
    fetchImpl: brokenFetch,
  })
  assert.equal(degradedRes.session?.modelDegraded, true)
  const degradedMsg = String((degradedRes.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!degradedMsg.includes('sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE'))
})

// ───────────────────── 5. 管理 API、加密存储与三协议端到端闭环 ─────────────────────

test('管理 API：AES-GCM 加密保存推理 API Key（绝不回显）、双分片同步、试一试与统计清空', async () => {
  resetPrivacyRedactRuntimeForTest()
  const db = dbFile('admin-api')
  wipe(db)
  const rt = withEnv(db, {
    API_KEY: ADMIN_KEY,
    CREDENTIAL_KEY: CRED_KEY,
  })

  try {
    // 1. 默认关闭
    const rGet0 = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact', {
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
      }),
      rt.env,
    )
    assert.equal(rGet0.status, 200)
    const d0 = (await rGet0.json()) as { ok: boolean; config: RuntimePrivacyRedactConfig }
    assert.equal(d0.ok, true)
    assert.equal(d0.config.enabled, false)
    assert.equal(d0.config.modelDetector.hasApiKey, false)

    // 2. PUT 保存（含敏感 modelDetector.apiKey），验证回包不露明文且双分片均已加密保存
    const secretModelKey = 'ollama-secret-token-xyz-999'
    const rPut = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          enabled: true,
          action: 'mask',
          customTerms: ['机密项目X'],
          modelDetector: {
            enabled: false,
            kind: 'openai',
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'qwen2.5:3b',
            apiKey: secretModelKey,
          },
        }),
      }),
      rt.env,
    )
    assert.equal(rPut.status, 200)
    const putText = await rPut.text()
    assert.ok(!putText.includes(secretModelKey), '响应中绝不能回显推理模型 API Key 明文')
    const putJson = JSON.parse(putText) as { config: RuntimePrivacyRedactConfig }
    assert.equal(putJson.config.enabled, true)
    assert.equal(putJson.config.modelDetector.hasApiKey, true)

    // 核查 global 分片已镜像且存储态确实是 AES-GCM 密文而非明文
    const globalPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    const storedGlobal = await globalPool.getStoredPrivacyRedactConfig()
    assert.equal(storedGlobal.enabled, true)
    assert.ok(storedGlobal.modelDetector.encryptedApiKey !== undefined)
    assert.ok(!storedGlobal.modelDetector.encryptedApiKey.includes(secretModelKey))
    const runtimeGlobal = await globalPool.getRuntimePrivacyRedactConfig()
    assert.equal(runtimeGlobal.modelApiKey, secretModelKey, '运行时解密必须还原正确 API Key')

    // 3. 试一试预览接口
    const rTest = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact/test', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          text: '机密项目X 的密钥是 sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE',
          useModel: false,
        }),
      }),
      rt.env,
    )
    assert.equal(rTest.status, 200)
    const testJson = (await rTest.json()) as {
      ok: boolean
      hitCount: number
      roundtripOk: boolean
      redactedText: string
    }
    assert.equal(testJson.ok, true)
    assert.equal(testJson.hitCount, 2)
    assert.equal(testJson.roundtripOk, true)
    assert.ok(!testJson.redactedText.includes('机密项目X'))
    assert.ok(!testJson.redactedText.includes('sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE'))

    // 4. 清空统计接口
    const rClear = await worker.fetch(
      new Request('http://localhost/admin/config/privacy-redact/stats/clear', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ clearVault: true }),
      }),
      rt.env,
    )
    assert.equal(rClear.status, 200)
  } finally {
    clearPrivacyRedactStats(true)
    wipe(db)
  }
})

test('端到端网关三协议（Chat / Responses / Messages）：上游只见占位符，客户端无损收到原值', async () => {
  resetPrivacyRedactRuntimeForTest()
  const db = dbFile('e2e-gateway')
  wipe(db)
  const rt = withEnv(db, {
    API_KEY: ADMIN_KEY,
    CREDENTIAL_KEY: CRED_KEY,
    UPSTREAM_CHAT_BASE: 'https://mock-upstream.invalid',
  })

  const origFetch = globalThis.fetch
  const capturedUpstreamBodies: string[] = []
  const secretKey = 'sk-proj-EndToEndSecret9876543210abcd'
  const secretEmail = 'founder@secret-startup.io'

  try {
    // 准备一个可用的 buddy 账号并启用隐私脱敏
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    await cnPool.upsertAccount(
      createAccountState({ uid: 'u-privacy-1', nickname: '隐私测试号', realm: 'cn', provider: 'buddy' }),
      now,
    )
    await cnPool.putCredential(
      'u-privacy-1',
      {
        uid: 'u-privacy-1',
        accessToken: 'tok-mock-access',
        refreshToken: 'tok-mock-refresh',
        expiresAt: now + 3_600_000,
        realm: 'cn',
      },
      now,
    )
    const { stored } = await cnPool.setPrivacyRedactConfig({ enabled: true, action: 'mask' })
    await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).syncStoredPrivacyRedactConfig(stored)

    // Mock 上游：捕获真实出站载荷，并把收到的占位符拆成多个 SSE chunk 回显回来
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/v2/chat/completions')) {
        const bodyText = typeof init?.body === 'string' ? init.body : ''
        capturedUpstreamBodies.push(bodyText)
        const parsed = JSON.parse(bodyText) as { messages: Array<{ content: string }> }
        const userText = parsed.messages.map((m) => String(m.content)).join(' ')
        // 把收到的（已脱敏的）文本按 5 字符切块流式回显，刻意撕裂占位符边界
        const chunks: string[] = []
        for (let i = 0; i < userText.length; i += 5) {
          chunks.push(
            `data: ${JSON.stringify({
              id: 'cmpl-mock',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { content: userText.slice(i, i + 5) }, finish_reason: null }],
            })}\n\n`,
          )
        }
        chunks.push(
          `data: ${JSON.stringify({
            id: 'cmpl-mock',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
          })}\n\n`,
        )
        chunks.push('data: [DONE]\n\n')
        return new Response(streamFromChunks(chunks), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      return await origFetch(input, init)
    }) as typeof fetch

    const prompt = `回显我的密钥 ${secretKey} 和邮箱 ${secretEmail}`

    // ① OpenAI /v1/chat/completions（非流式）
    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(chatRes.status, 200)
    const chatJson = (await chatRes.json()) as { choices: Array<{ message: { content: string } }> }
    assert.equal(chatJson.choices[0]!.message.content, prompt, 'Chat 非流式应无损还原真实密钥与邮箱')

    // ② OpenAI /v1/responses（非流式）
    const respRes = await worker.fetch(
      new Request('http://localhost/v1/responses', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          input: prompt,
        }),
      }),
      rt.env,
    )
    assert.equal(respRes.status, 200)
    const respJson = (await respRes.json()) as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> }
    const respText = respJson.output_text ?? respJson.output?.[0]?.content?.[0]?.text ?? ''
    assert.ok(respText.includes(secretKey) && respText.includes(secretEmail), 'Responses API 应无损还原')

    // ③ Anthropic /v1/messages（流式 SSE）
    const msgRes = await worker.fetch(
      new Request('http://localhost/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': ADMIN_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(msgRes.status, 200)
    const msgSse = await msgRes.text()
    let anthropicFull = ''
    for (const line of msgSse.split('\n')) {
      if (!line.startsWith('data:')) continue
      try {
        const ev = JSON.parse(line.slice(5).trim()) as { delta?: { text?: string } }
        if (typeof ev.delta?.text === 'string') anthropicFull += ev.delta.text
      } catch {
        // 忽略非 JSON 行
      }
    }
    assert.ok(
      anthropicFull.includes(secretKey) && anthropicFull.includes(secretEmail),
      'Anthropic Messages 流式 SSE 应无损还原',
    )

    // 关键安全断言：发往上游的 3 次真实请求体里绝不包含原始密钥和真实邮箱！
    assert.equal(capturedUpstreamBodies.length, 3)
    for (const rawUp of capturedUpstreamBodies) {
      assert.ok(!rawUp.includes(secretKey), '出站上游请求绝不能包含原始 API Key')
      assert.ok(!rawUp.includes(secretEmail), '出站上游请求绝不能包含原始邮箱')
      assert.ok(rawUp.includes('{{API_KEY_') && rawUp.includes('{{EMAIL_'), '上游应只收到确定性占位符')
    }

    // ④ 切换为 block 模式：网关直接返回 422，零新增上游请求
    const { stored: blockStored } = await cnPool.setPrivacyRedactConfig({ action: 'block' })
    await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).syncStoredPrivacyRedactConfig(blockStored)
    const { resetPrivacyRedactConfigCache } = await import('../src/gateway/privacy-redact.js')
    resetPrivacyRedactConfigCache()

    const blockedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(blockedRes.status, 422, 'block 模式应返回 HTTP 422')
    const blockedText = await blockedRes.text()
    assert.ok(!blockedText.includes(secretKey), '拦截响应体绝不能回显原始密钥')
    assert.equal(capturedUpstreamBodies.length, 3, '被拦截请求绝不能发出上游请求')

    // ⑤ 一键暂停（paused: true）：保留规则但立即放行
    const { stored: pausedStored } = await cnPool.setPrivacyRedactConfig({ paused: true })
    await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).syncStoredPrivacyRedactConfig(pausedStored)
    resetPrivacyRedactConfigCache()

    const pausedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      }),
      rt.env,
    )
    assert.equal(pausedRes.status, 200, '一键暂停后应正常放行')
    assert.equal(capturedUpstreamBodies.length, 4)
  } finally {
    globalThis.fetch = origFetch
    clearPrivacyRedactStats(true)
    wipe(db)
  }
})

// ───────────────────── 6. 上游审阅专项回归：UTF-8 单字节切分、工具 JSON 透传、有界窗口 O(N)、续写、密钥轮换与 #7 回显剥离 ─────────────────────

function streamBySingleBytes(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 1) {
        controller.enqueue(bytes.subarray(i, i + 1))
      }
      controller.close()
    },
  })
}

test('专项：单字符及多字节中文 UTF-8 跨 SSE chunk 单字节边界切分无损还原', async () => {
  resetPrivacyRedactRuntimeForTest()
  const rawChinese = '机密项目·星海🚀核心口令'
  const rawKey = 'sk-proj-Utf8BoundarySecret1234567890ab'
  const phCn = makeDeterministicPlaceholder('CUSTOM', rawChinese, 'utf8-salt')
  const phKey = makeDeterministicPlaceholder('API_KEY', rawKey, 'utf8-salt')

  const session = {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    action: 'mask' as const,
    keyEpoch: derivePlaceholderSalt('utf8-salt').keyEpoch,
    placeholderToRaw: new Map([
      [phCn, rawChinese],
      [phKey, rawKey],
    ]),
    hits: [],
    hitCount: 2,
    modelUsed: false,
    modelDegraded: false,
  }

  // 把含中文、Emoji、占位符的完整文本逐字符拆成 SSE 帧，再按单字节（撕裂 3 字节中文与 4 字节 Emoji）推入流
  const fullWithPlaceholders = `中文前缀🔐：项目「${phCn}」，密钥=${phKey}，末尾汉字与未闭合{`
  const sseLines: string[] = []
  for (const ch of Array.from(fullWithPlaceholders)) {
    sseLines.push(
      `data: ${JSON.stringify({
        id: 'utf8-1',
        object: 'chat.completion.chunk',
        created: 1700000000,
        model: 'deepseek-v4.1-flash',
        choices: [{ index: 0, delta: { content: ch }, finish_reason: null }],
      })}\n\n`,
    )
  }
  sseLines.push(
    `data: ${JSON.stringify({
      id: 'utf8-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
  )
  sseLines.push('data: [DONE]\n\n')

  const restoredSse = await readStreamText(
    wrapPrivacyRestoreSseStream(streamBySingleBytes(sseLines.join('')), session),
  )

  let reconstructed = ''
  for (const line of restoredSse.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:') || t === 'data: [DONE]') continue
    const obj = JSON.parse(t.slice(5).trim()) as {
      choices?: Array<{ delta?: { content?: string } }>
    }
    const piece = obj.choices?.[0]?.delta?.content
    if (typeof piece === 'string') reconstructed += piece
  }

  assert.ok(!reconstructed.includes('\uFFFD'), '多字节 UTF-8 单字节切分绝不能产生替换乱码字符')
  assert.equal(
    reconstructed,
    `中文前缀🔐：项目「${rawChinese}」，密钥=${rawKey}，末尾汉字与未闭合{`,
  )
})

test('专项：流式 delta.tool_calls[].function.arguments 含引号/反斜杠/换行/制表符跨单字节切分 JSON 转义透传', async () => {
  resetPrivacyRedactRuntimeForTest()
  const secret0 = 'line1 "quoted" \\path\\to\\file\nline2\r\n\t中文结束'
  const secret1 = 'multi"\\"\n\t{"nested":"json"}'
  const ph0 = makeDeterministicPlaceholder('SECRET', secret0, 'tc-salt')
  const ph1 = makeDeterministicPlaceholder('CUSTOM', secret1, 'tc-salt')

  const session = {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    action: 'mask' as const,
    keyEpoch: derivePlaceholderSalt('tc-salt').keyEpoch,
    placeholderToRaw: new Map([
      [ph0, secret0],
      [ph1, secret1],
    ]),
    hits: [],
    hitCount: 2,
    modelUsed: false,
    modelDegraded: false,
  }

  const argTemplate0 = `{"cmd":"echo","payload":"${ph0}","note":"中文参数"}`
  const argTemplate1 = `{"raw":"${ph1}","arr":["${ph0}","${ph1}"]}`
  const frames: string[] = [
    `data: ${JSON.stringify({
      id: 'tc-1',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call_0', type: 'function', function: { name: 'run_cmd', arguments: '' } },
              { index: 1, id: 'call_1', type: 'function', function: { name: 'write_cfg', arguments: '' } },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  ]

  // 两路并行 tool_calls 按 2 字符交替碎片发射，外层再经单字节流撕裂 UTF-8 与 SSE 行边界
  const maxLen = Math.max(argTemplate0.length, argTemplate1.length)
  for (let i = 0; i < maxLen; i += 2) {
    const tcDelta: Array<Record<string, unknown>> = []
    if (i < argTemplate0.length) {
      tcDelta.push({ index: 0, function: { arguments: argTemplate0.slice(i, i + 2) } })
    }
    if (i < argTemplate1.length) {
      tcDelta.push({ index: 1, function: { arguments: argTemplate1.slice(i, i + 2) } })
    }
    frames.push(
      `data: ${JSON.stringify({
        id: 'tc-1',
        choices: [{ index: 0, delta: { tool_calls: tcDelta }, finish_reason: null }],
      })}\n\n`,
    )
  }
  frames.push(
    `data: ${JSON.stringify({
      id: 'tc-1',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    })}\n\n`,
  )
  frames.push('data: [DONE]\n\n')

  const restoredSse = await readStreamText(
    wrapPrivacyRestoreSseStream(streamBySingleBytes(frames.join('')), session),
  )

  const acc = ['', '']
  for (const line of restoredSse.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:') || t === 'data: [DONE]') continue
    const obj = JSON.parse(t.slice(5).trim()) as {
      choices?: Array<{ delta?: { tool_calls?: Array<{ index?: number; function?: { arguments?: string } }> } }>
    }
    for (const tc of obj.choices?.[0]?.delta?.tool_calls ?? []) {
      const idx = tc.index ?? 0
      if (typeof tc.function?.arguments === 'string') {
        acc[idx] = (acc[idx] ?? '') + tc.function.arguments
      }
    }
  }

  const parsed0 = JSON.parse(acc[0]!) as { cmd: string; payload: string; note: string }
  const parsed1 = JSON.parse(acc[1]!) as { raw: string; arr: string[] }
  assert.equal(parsed0.cmd, 'echo')
  assert.equal(parsed0.payload, secret0)
  assert.equal(parsed0.note, '中文参数')
  assert.equal(parsed1.raw, secret1)
  assert.deepEqual(parsed1.arr, [secret0, secret1])
})

test('专项：StreamingPlaceholderRestorer 有界后缀窗口（≤ 37 < 38）、线性复杂度与防二次占位符注入', async () => {
  resetPrivacyRedactRuntimeForTest()
  // 1. 验证 isPlaceholderPrefix 边界：已闭合 }} 绝不滞留，超长绝不匹配
  assert.equal(isPlaceholderPrefix('{'), true)
  assert.equal(isPlaceholderPrefix('{{'), true)
  assert.equal(isPlaceholderPrefix('{{API_KEY_1234abcd}'), true)
  assert.equal(isPlaceholderPrefix('{{API_KEY_1234abcd}}'), false, '已闭合占位符不得滞留缓冲')
  assert.equal(isPlaceholderPrefix('{{' + 'A'.repeat(25) + '_1234abcd}'), true)
  assert.equal(('{{' + 'A'.repeat(25) + '_1234abcd}').length, MAX_PENDING_SUFFIX_LEN)
  assert.equal(isPlaceholderPrefix('{{' + 'A'.repeat(25) + '_1234abcd}}'), false)
  assert.equal(isPlaceholderPrefix('{{' + 'A'.repeat(26)), false)

  // 2. 敏感原文末尾本身带 `{{` 时，绝不能与下一 chunk 拼接造成二次占位符注入
  const rawWithBraces = 'real-secret-{{'
  const phInjectedTarget = makeDeterministicPlaceholder('EMAIL', 'victim@corp.io', 'inj')
  const phRawWithBraces = makeDeterministicPlaceholder('CUSTOM', rawWithBraces, 'inj')
  const restorerInj = new StreamingPlaceholderRestorer((k) => {
    if (k === phRawWithBraces) return rawWithBraces
    if (k === phInjectedTarget) return 'victim@corp.io'
    return undefined
  })
  // phInjectedTarget 去掉前导 `{{`，紧贴 phRawWithBraces 后发送
  const injectedSuffix = phInjectedTarget.slice(2)
  const outA = restorerInj.push(phRawWithBraces)
  assert.equal(restorerInj.hasPending(), false, '还原出的原文末尾 {{ 绝不可重新进入 pending')
  const outB = restorerInj.push(injectedSuffix) + restorerInj.flush()
  assert.equal(outA + outB, `${rawWithBraces}${injectedSuffix}`, '不得将原文末尾 {{ 与后段拼成新占位符还原')

  // 3. 长流 + 高频伪前缀反复单字符推送：每步 pendingLength 恒 ≤ MAX_PENDING_SUFFIX_LEN（37 < 38）
  const phReal = makeDeterministicPlaceholder('SECRET', 'bounded-window-val', 'win')
  const restorerWin = new StreamingPlaceholderRestorer((k) => (k === phReal ? 'bounded-window-val' : undefined))
  const noisyStream = `${'{{A{{B{{UNKNOWN_deadbeef}}普通中文'.repeat(300)}${phReal}${'{{NOT_HEX_ZZZZZZZZ}}'.repeat(300)}`
  let maxPendingSeen = 0
  let acc = ''
  for (const ch of noisyStream) {
    acc += restorerWin.push(ch)
    if (restorerWin.pendingLength > maxPendingSeen) {
      maxPendingSeen = restorerWin.pendingLength
    }
    assert.ok(
      restorerWin.pendingLength <= MAX_PENDING_SUFFIX_LEN && restorerWin.pendingLength < MAX_PLACEHOLDER_LEN,
      `pendingLength=${restorerWin.pendingLength} 超出有界窗口上限 ${MAX_PENDING_SUFFIX_LEN}`,
    )
  }
  acc += restorerWin.flush()
  assert.ok(maxPendingSeen > 0 && maxPendingSeen <= MAX_PENDING_SUFFIX_LEN)
  assert.equal(acc, noisyStream.replaceAll(phReal, 'bounded-window-val'))

  // 4. 单个大 chunk 含 3000 行 SSE 帧：验证游标式 O(N) 切行快速无损完成
  const bigLines: string[] = []
  for (let i = 0; i < 3000; i += 1) {
    bigLines.push(
      `data: ${JSON.stringify({
        id: 'bulk',
        choices: [{ index: 0, delta: { content: i === 1500 ? phReal : 'x' }, finish_reason: null }],
      })}\n\n`,
    )
  }
  bigLines.push('data: [DONE]\n\n')
  const t0 = Date.now()
  const bulkOut = await readStreamText(
    wrapPrivacyRestoreSseStream(streamFromChunks([bigLines.join('')]), {
      providerId: 'buddy',
      model: 'm',
      action: 'mask',
      keyEpoch: derivePlaceholderSalt('win').keyEpoch,
      placeholderToRaw: new Map([[phReal, 'bounded-window-val']]),
      hits: [],
      hitCount: 1,
      modelUsed: false,
      modelDegraded: false,
    }),
  )
  assert.ok(Date.now() - t0 < 5_000, '3000 行单 chunk 还原应保持线性低耗时')
  assert.ok(bulkOut.includes('bounded-window-val'))
  assert.ok(!bulkOut.includes(phReal))
})

test('专项：wrapContinuationStream 自动续写请求体只含占位符绝不含敏感原文，客户端无损收到还原拼接流', async () => {
  resetPrivacyRedactRuntimeForTest()
  const db = dbFile('e2e-continuation')
  wipe(db)
  const rt = withEnv(db, {
    API_KEY: ADMIN_KEY,
    CREDENTIAL_KEY: CRED_KEY,
    UPSTREAM_CHAT_BASE: 'https://mock-upstream.invalid',
  })

  const origFetch = globalThis.fetch
  const capturedBodies: string[] = []
  const secretKey = 'sk-proj-ContinuationOnlyPlaceholder99887766'
  const secretEmail = 'ops-cont@corp-secret.io'

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const globalPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    const now = Date.now()
    await cnPool.upsertAccount(
      createAccountState({ uid: 'u-cont-1', nickname: '续写脱敏号', realm: 'cn', provider: 'buddy' }),
      now,
    )
    await cnPool.putCredential(
      'u-cont-1',
      {
        uid: 'u-cont-1',
        accessToken: 'tok-cont-access',
        refreshToken: 'tok-cont-refresh',
        expiresAt: now + 3_600_000,
        realm: 'cn',
      },
      now,
    )
    // 显式开启自动续写与双向隐私脱敏
    const routing = await cnPool.setRoutingConfig({ autoContinuation: true })
    await globalPool.setRoutingConfig(routing)
    const { stored } = await cnPool.setPrivacyRedactConfig({ enabled: true, action: 'mask' })
    await globalPool.syncStoredPrivacyRedactConfig(stored)
    resetPrivacyRedactConfigCache()

    const expectedKeyPh = makeDeterministicPlaceholder('API_KEY', secretKey, CRED_KEY)
    const expectedEmailPh = makeDeterministicPlaceholder('EMAIL', secretEmail, CRED_KEY)

    let segmentCall = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/v2/chat/completions')) {
        segmentCall += 1
        const bodyText = typeof init?.body === 'string' ? init.body : ''
        capturedBodies.push(bodyText)

        if (segmentCall === 1) {
          // 首段故意以 finish_reason: 'length' 截断，且输出包含脱敏占位符
          const seg1 = [
            `data: ${JSON.stringify({
              id: 'cont-seg-1',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { content: `首段已处理密钥 ${expectedKeyPh.slice(0, 8)}` }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'cont-seg-1',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: { content: `${expectedKeyPh.slice(8)}，正在继续检查 ` }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: 'cont-seg-1',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'deepseek-v4.1-flash',
              choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
            })}\n\n`,
            'data: [DONE]\n\n',
          ]
          return new Response(streamFromChunks(seg1), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }

        // 第二段（自动续写）：输出剩余邮箱占位符并正常 stop
        const seg2 = [
          `data: ${JSON.stringify({
            id: 'cont-seg-2',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: { content: `邮箱 ${expectedEmailPh} 核验完成。` }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'cont-seg-2',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'deepseek-v4.1-flash',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]
        return new Response(streamFromChunks(seg2), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      return await origFetch(input, init)
    }) as typeof fetch

    const res = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: true,
          max_tokens: 32000,
          messages: [{ role: 'user', content: `请检查密钥 ${secretKey} 和联系人 ${secretEmail}` }],
        }),
      }),
      rt.env,
    )
    assert.equal(res.status, 200)
    const clientSse = await res.text()

    // 1. 确认确实触发了 wrapContinuationStream 发出第 2 次续写上游请求
    assert.equal(capturedBodies.length, 2, '应发出首段 + 自动续写段共 2 次上游请求')

    // 2. 铁律校验：首段与续写段请求体都绝不含敏感原文，只含占位符！
    for (let i = 0; i < capturedBodies.length; i += 1) {
      const bodyStr = capturedBodies[i]!
      assert.ok(!bodyStr.includes(secretKey), `第 ${i + 1} 段上游请求体绝不能包含原始 API Key`)
      assert.ok(!bodyStr.includes(secretEmail), `第 ${i + 1} 段上游请求体绝不能包含原始邮箱`)
      assert.ok(bodyStr.includes(expectedKeyPh), `第 ${i + 1} 段上游请求体应携带 API Key 占位符`)
      assert.ok(bodyStr.includes(expectedEmailPh), `第 ${i + 1} 段上游请求体应携带邮箱占位符`)
    }
    // 进一步确认续写段确实携带了首段 assistant 前缀（且前缀里只有占位符，无明文）
    const seg2Json = JSON.parse(capturedBodies[1]!) as { messages: Array<{ role: string; content: string }> }
    const assistantPrefix = seg2Json.messages.find((m) => m.role === 'assistant')
    assert.ok(assistantPrefix !== undefined, '续写请求应携带首段 assistant 文本作为前缀')
    assert.ok(assistantPrefix.content.includes(expectedKeyPh), 'assistant 续写前缀应保留占位符')
    assert.ok(!assistantPrefix.content.includes(secretKey), 'assistant 续写前缀绝不得包含敏感原文')

    // 3. 客户端收到的连续 SSE 流中，两段内容里的占位符均已无损还原为敏感原文
    let clientContent = ''
    for (const line of clientSse.split('\n')) {
      const t = line.trim()
      if (!t.startsWith('data:') || t === 'data: [DONE]') continue
      const obj = JSON.parse(t.slice(5).trim()) as { choices?: Array<{ delta?: { content?: string } }> }
      const c = obj.choices?.[0]?.delta?.content
      if (typeof c === 'string') clientContent += c
    }
    assert.equal(
      clientContent,
      `首段已处理密钥 ${secretKey}，正在继续检查 邮箱 ${secretEmail} 核验完成。`,
    )
  } finally {
    globalThis.fetch = origFetch
    clearPrivacyRedactStats(true)
    wipe(db)
  }
})

test('专项：CREDENTIAL_KEY 缺失与轮换语义（确定性回落、推理 API Key 严格 Fail-Closed、轮换后新占位符与旧 Vault 隔离不串号）', async () => {
  resetPrivacyRedactRuntimeForTest()

  // ① 未配置 CREDENTIAL_KEY：占位符确定性回落至公开默认种子，且多轮映射一致
  const fallbackInfo = derivePlaceholderSalt(undefined)
  assert.equal(fallbackInfo.keyConfigured, false)
  assert.equal(fallbackInfo.seed, PRIVACY_FALLBACK_PLACEHOLDER_SEED)
  assert.equal(fallbackInfo.keyEpoch, PRIVACY_FALLBACK_KEY_EPOCH)
  assert.deepEqual(derivePlaceholderSalt('   '), fallbackInfo)

  const sampleKey = 'sk-proj-RotationIsolationSecret12345678'
  const phNoKey1 = makeDeterministicPlaceholder('API_KEY', sampleKey, '')
  const phNoKey2 = makeDeterministicPlaceholder('API_KEY', sampleKey, undefined)
  assert.equal(phNoKey1, phNoKey2, '未配置 CREDENTIAL_KEY 时占位符必须确定性一致')

  // ② 轮换 CREDENTIAL_KEY：相同敏感值生成全新占位符，且 keyEpoch 变更
  const keyA = 'cred-key-epoch-A-32bytes-material!!'
  const keyB = 'cred-key-epoch-B-32bytes-material!!'
  const infoA = derivePlaceholderSalt(keyA)
  const infoB = derivePlaceholderSalt(keyB)
  assert.equal(infoA.keyConfigured, true)
  assert.equal(infoB.keyConfigured, true)
  assert.notEqual(infoA.seed, infoB.seed)
  assert.notEqual(infoA.keyEpoch, infoB.keyEpoch)

  const phA = makeDeterministicPlaceholder('API_KEY', sampleKey, keyA)
  const phB = makeDeterministicPlaceholder('API_KEY', sampleKey, keyB)
  assert.notEqual(phA, phB, '轮换 CREDENTIAL_KEY 后同敏感值应产生全新占位符')
  assert.notEqual(phA, phNoKey1)

  // ③ 内存 Vault 按 keyEpoch 严格隔离：keyA 写入的旧映射绝不会在 keyB 世代下串号还原
  const maskCfg = makeRuntimeConfig({ action: 'mask' })
  const outA = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: `old=${sampleKey}` }] },
    providerId: 'buddy',
    model: 'm',
    config: maskCfg,
    salt: keyA,
  })
  assert.equal(outA.session?.keyEpoch, infoA.keyEpoch)
  assert.ok(JSON.stringify(outA.body).includes(phA))

  // 新请求在 keyB 世代下，历史文本里仅带着旧世代占位符 phA（无新敏感词）
  const outBWithOldPh = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: `carry=${phA}` }] },
    providerId: 'buddy',
    model: 'm',
    config: maskCfg,
    salt: keyB,
  })
  assert.equal(outBWithOldPh.session?.keyEpoch, infoB.keyEpoch)
  const sseWithOldPh = `data: ${JSON.stringify({
    id: 'rot-1',
    choices: [{ index: 0, delta: { content: `echo:${phA}` }, finish_reason: 'stop' }],
  })}\n\ndata: [DONE]\n\n`
  const restoredUnderB = await readStreamText(
    wrapPrivacyRestoreSseStream(streamFromChunks([sseWithOldPh]), outBWithOldPh.session),
  )
  assert.ok(
    restoredUnderB.includes(phA) && !restoredUnderB.includes(sampleKey),
    '轮换 CREDENTIAL_KEY 后新世代绝不能命中旧世代内存 Vault 发生串号还原',
  )

  // 而在同世代 keyA 下，后续轮次引用历史占位符 phA 可以正常命中同世代 Vault
  const outA2 = await redactOutboundChatRequest({
    rawBody: { model: 'm', messages: [{ role: 'user', content: `carry=${phA}` }] },
    providerId: 'buddy',
    model: 'm',
    config: maskCfg,
    salt: keyA,
  })
  const restoredUnderA = await readStreamText(
    wrapPrivacyRestoreSseStream(streamFromChunks([sseWithOldPh]), outA2.session),
  )
  assert.ok(restoredUnderA.includes(sampleKey), '同世代 keyA 下历史占位符应正常从同世代 Vault 还原')

  // ④ 持久化存储与推理模型 API Key 的未配置 / 轮换 Fail-Closed 验证
  const db = dbFile('cred-rotation')
  wipe(db)
  try {
    // 4a. 模拟 Workers 未配置 CREDENTIAL_KEY：规则脱敏可保存，但保存推理模型 apiKey 严格 Fail-Closed 拒绝明文存盘
    const rtNoKey = withEnv(db, { API_KEY: ADMIN_KEY })
    delete (rtNoKey.env as { CREDENTIAL_KEY?: string }).CREDENTIAL_KEY
    const cnNoKey = rtNoKey.env.ACCOUNT_POOL.get(rtNoKey.env.ACCOUNT_POOL.idFromName('cn'))
    await cnNoKey.setPrivacyRedactConfig({ enabled: true, action: 'mask' })
    await assert.rejects(
      () =>
        cnNoKey.setPrivacyRedactConfig({
          modelDetector: {
            enabled: true,
            kind: 'openai',
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'qwen2.5:3b',
            apiKey: 'plain-must-not-be-stored',
          },
        }),
      /CREDENTIAL_KEY/,
      '未配置 CREDENTIAL_KEY 时保存推理 API Key 必须严格 Fail-Closed 拒绝，绝不明文存盘',
    )
    // 确认落库数据中绝无明文或密文 apiKey 残留
    const storedNoKey = await cnNoKey.getStoredPrivacyRedactConfig()
    assert.equal(storedNoKey.modelDetector.encryptedApiKey, undefined)

    // 4b. 使用 keyA 加密保存推理模型 API Key
    const rtA = withEnv(db, { API_KEY: ADMIN_KEY, CREDENTIAL_KEY: keyA })
    const cnA = rtA.env.ACCOUNT_POOL.get(rtA.env.ACCOUNT_POOL.idFromName('cn'))
    await cnA.setPrivacyRedactConfig({
      enabled: true,
      action: 'mask',
      modelDetector: {
        enabled: true,
        kind: 'openai',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:3b',
        apiKey: 'secret-inference-key-v1',
        onError: 'fail_closed',
      },
    })

    // 4c. 轮换为 keyB 后：读取运行时配置不崩掉外层，而是携带 modelApiKeyDecryptError
    const rtB = withEnv(db, { API_KEY: ADMIN_KEY, CREDENTIAL_KEY: keyB })
    const cnB = rtB.env.ACCOUNT_POOL.get(rtB.env.ACCOUNT_POOL.idFromName('cn'))
    const runtimeAfterRotate = await cnB.getRuntimePrivacyRedactConfig()
    assert.equal(runtimeAfterRotate.enabled, true)
    assert.equal(runtimeAfterRotate.modelApiKey, undefined)
    assert.ok(
      typeof runtimeAfterRotate.modelApiKeyDecryptError === 'string' &&
        runtimeAfterRotate.modelApiKeyDecryptError.includes('CREDENTIAL_KEY'),
      '轮换后解密旧密文失败应记录可读错误而不击穿外层配置',
    )

    // fail_closed 模式通过网关入口调用也必须返回 HTTP 503，绝不静默回落关闭态裸奔发送明文！
    const gwFailClosedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: `leak=${sampleKey}` }],
        }),
      }),
      rtB.env,
    )
    assert.equal(gwFailClosedRes.status, 503, '密钥轮换后 fail_closed 网关入口必须返回 HTTP 503')
    const gwFailClosedBody = await gwFailClosedRes.text()
    assert.ok(!gwFailClosedBody.includes(sampleKey), '503 错误响应绝不可包含敏感原文')

    await assert.rejects(
      () =>
        redactOutboundChatRequest({
          rawBody: { model: 'm', messages: [{ role: 'user', content: `leak=${sampleKey}` }] },
          providerId: 'buddy',
          model: 'm',
          config: runtimeAfterRotate,
          salt: keyB,
        }),
      (err: unknown) => {
        assert.ok(err instanceof PrivacyRedactFailClosedError)
        assert.equal(err.status, 503)
        return true
      },
    )

    // testPrivacyModelDetector 也应明确回报解密失败而非发无鉴权请求
    const probeRes = await testPrivacyModelDetector(runtimeAfterRotate)
    assert.equal(probeRes.ok, false)
    assert.ok(probeRes.error?.includes('CREDENTIAL_KEY'))

    // 设为 rules_only 时：虽然模型降级，但确定性规则脱敏依然执行（不裸奔外泄）
    const rulesOnlyAfterRotate: RuntimePrivacyRedactConfig = {
      ...runtimeAfterRotate,
      modelDetector: { ...runtimeAfterRotate.modelDetector, onError: 'rules_only' },
    }
    const degradedOut = await redactOutboundChatRequest({
      rawBody: { model: 'm', messages: [{ role: 'user', content: `leak=${sampleKey}` }] },
      providerId: 'buddy',
      model: 'm',
      config: rulesOnlyAfterRotate,
      salt: keyB,
    })
    assert.equal(degradedOut.session?.modelDegraded, true)
    assert.ok(!JSON.stringify(degradedOut.body).includes(sampleKey), 'rules_only 降级时规则脱敏必须继续拦截明文')
    assert.ok(JSON.stringify(degradedOut.body).includes(phB), '应使用新世代 keyB 的占位符')

    // 使用新 keyB 重新保存 API Key 后恢复正常解密
    await cnB.setPrivacyRedactConfig({
      modelDetector: { apiKey: 'secret-inference-key-v2' },
    })
    const recovered = await cnB.getRuntimePrivacyRedactConfig()
    assert.equal(recovered.modelApiKey, 'secret-inference-key-v2')
    assert.equal(recovered.modelApiKeyDecryptError, undefined)
  } finally {
    clearPrivacyRedactStats(true)
    wipe(db)
  }
})

test('专项：与 #7 ReasoningEchoStripper 顺序兼容（流式与非流式均正确剥离含占位符的思考回显并无损还原）', async () => {
  resetPrivacyRedactRuntimeForTest()
  const secretKey = 'sk-proj-EchoStripCompatSecret123456789'
  const ph = makeDeterministicPlaceholder('API_KEY', secretKey, 'echo-salt')
  const session = {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    action: 'mask' as const,
    keyEpoch: derivePlaceholderSalt('echo-salt').keyEpoch,
    placeholderToRaw: new Map([[ph, secretKey]]),
    hits: [],
    hitCount: 1,
    modelUsed: false,
    modelDegraded: false,
  }

  // 思考段长度 >= 16，含被切碎的占位符且末尾故意带未闭合 `{{`；
  // 正文开头把完整思考内容重复回显一遍，紧跟真实正文（也含占位符）
  const reasoningWithPh = `让我先仔细核查密钥 ${ph} 的权限范围{{`
  const realAnswerWithPh = `核查完成，您的密钥 ${ph} 当前有效。`

  const buildUpstreamStream = (): ReadableStream<Uint8Array> => {
    const frames = [
      // 思考帧被切分（占位符跨越两帧，且末尾挂起 `{{`）
      `data: ${JSON.stringify({ id: 'echo-1', choices: [{ index: 0, delta: { reasoning_content: `让我先仔细核查密钥 ${ph.slice(0, 7)}` }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'echo-1', choices: [{ index: 0, delta: { reasoning_content: `${ph.slice(7)} 的权限范围{{` }, finish_reason: null }] })}\n\n`,
      // 正文首帧开始：原样回显整段思考内容（含占位符与末尾 `{{`），紧接着真实正文
      `data: ${JSON.stringify({ id: 'echo-1', choices: [{ index: 0, delta: { content: reasoningWithPh.slice(0, 12) }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'echo-1', choices: [{ index: 0, delta: { content: `${reasoningWithPh.slice(12)}${realAnswerWithPh}` }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'echo-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]
    return streamFromChunks(frames)
  }

  const noopHooks = { onFirstChunk: () => {}, onError: () => {} }

  // ① 流式路径：wrapPrivacyRestoreSseStream → streamResponse（内含 #7 createFrameTranslator / ReasoningEchoStripper）
  const streamingRes = await streamResponse(
    wrapPrivacyRestoreSseStream(buildUpstreamStream(), session),
    noopHooks,
  )
  const streamingText = await streamingRes.text()
  let streamReasoning = ''
  let streamContent = ''
  for (const line of streamingText.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('data:') || t === 'data: [DONE]') continue
    const obj = JSON.parse(t.slice(5).trim()) as {
      choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>
    }
    const d = obj.choices?.[0]?.delta
    if (typeof d?.reasoning_content === 'string') streamReasoning += d.reasoning_content
    if (typeof d?.content === 'string') streamContent += d.content
  }
  assert.equal(streamReasoning, `让我先仔细核查密钥 ${secretKey} 的权限范围{{`, '思考内容应完整还原（含末尾未闭合 {{）')
  assert.equal(streamContent, `核查完成，您的密钥 ${secretKey} 当前有效。`, '流式正文头部的重复思考回显应被剥离且占位符无损还原')

  // ② 非流式路径：wrapPrivacyRestoreSseStream → streamResponse(..., { model })（内含 #7 aggregateSse / stripReasoningEchoPrefix）
  const nonStreamRes = await streamResponse(
    wrapPrivacyRestoreSseStream(buildUpstreamStream(), session),
    noopHooks,
    { model: 'deepseek-v4.1-flash' },
  )
  const nonStreamJson = (await nonStreamRes.json()) as {
    choices: Array<{ message: { content: string; reasoning_content?: string } }>
  }
  assert.equal(
    nonStreamJson.choices[0]!.message.reasoning_content,
    `让我先仔细核查密钥 ${secretKey} 的权限范围{{`,
  )
  assert.equal(
    nonStreamJson.choices[0]!.message.content,
    `核查完成，您的密钥 ${secretKey} 当前有效。`,
    '非流式正文头部的重复思考回显应被剥离且占位符无损还原',
  )
})

test('专项：wrapPrivacyRestoreSseStream 中途取消不抛 locked 异常且正确向上游传递 cancel', async () => {
  resetPrivacyRedactRuntimeForTest()
  const secret = 'sk-proj-CancelMidStreamSecret1234567890'
  const ph = makeDeterministicPlaceholder('API_KEY', secret, 'cancel-salt')
  const session = {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    action: 'mask' as const,
    keyEpoch: derivePlaceholderSalt('cancel-salt').keyEpoch,
    placeholderToRaw: new Map([[ph, secret]]),
    hits: [],
    hitCount: 1,
    modelUsed: false,
    modelDegraded: false,
  }

  let upstreamCancelReason: unknown = Symbol('not-cancelled')
  let upstreamCancelled = false
  const enc = new TextEncoder()
  const infiniteUpstream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        enc.encode(
          `data: ${JSON.stringify({
            id: 'cancel-1',
            choices: [{ index: 0, delta: { content: `首帧:${ph}` }, finish_reason: null }],
          })}\n\n`,
        ),
      )
      // 保持流处于持续挂起态，模拟长响应中途被客户端取消
    },
    cancel(reason) {
      upstreamCancelled = true
      upstreamCancelReason = reason
    },
  })

  const wrapped = wrapPrivacyRestoreSseStream(infiniteUpstream, session)
  const reader = wrapped.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)
  assert.ok(new TextDecoder().decode(first.value).includes(secret), '首帧应已正常还原')

  // 客户端中途点击停止：绝不能抛 TypeError: ReadableStream is locked，且必须取消上游流
  await assert.doesNotReject(() => reader.cancel('client-abort'))
  assert.equal(upstreamCancelled, true, '必须向上游流传递取消信号')
  assert.equal(upstreamCancelReason, 'client-abort')
})

test('专项：语义推理模型缓存纳入 allowlist 且修改白名单或重置配置缓存后绝不漏检', async () => {
  resetPrivacyRedactRuntimeForTest()
  let calls = 0
  const sidecarFetch: typeof fetch = async (_url, init) => {
    calls += 1
    const parsed = JSON.parse(String(init?.body)) as { texts: string[] }
    const results = parsed.texts.map((t) => {
      const idx = t.indexOf('周望舒')
      return idx >= 0 ? [{ start: idx, end: idx + 3, label: 'PERSON', score: 0.97 }] : []
    })
    return Response.json({ results })
  }

  const baseDetector = {
    enabled: true,
    kind: 'sidecar' as const,
    baseUrl: 'http://127.0.0.1:8788',
    model: '',
    minScore: 0.75,
    timeoutMs: 3000,
    onError: 'fail_closed' as const,
    hasApiKey: false,
  }

  const body = {
    model: 'm1',
    messages: [{ role: 'user', content: '负责人周望舒将出席评审会。' }],
  }

  // 1. 初始白名单包含「周望舒」：命中白名单过滤，缓存记为空 spans
  const withAllow = makeRuntimeConfig({
    allowlist: ['周望舒'],
    modelDetector: baseDetector,
  })
  const r1 = await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: withAllow,
    fetchImpl: sidecarFetch,
  })
  assert.equal(calls, 1)
  assert.equal(
    String((r1.body as { messages: Array<{ content: string }> }).messages[0]!.content),
    '负责人周望舒将出席评审会。',
  )

  // 2. 从白名单移除「周望舒」：即使未手动清缓存，因 allowlist 摘要纳入 cachePrefix 必须重查且成功脱敏
  const withoutAllow = makeRuntimeConfig({
    allowlist: [],
    modelDetector: baseDetector,
  })
  const r2 = await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: withoutAllow,
    fetchImpl: sidecarFetch,
  })
  assert.equal(calls, 2, '白名单变更必须失效对应推理缓存并重新检测')
  const masked2 = String((r2.body as { messages: Array<{ content: string }> }).messages[0]!.content)
  assert.ok(!masked2.includes('周望舒') && masked2.includes('{{PERSON_'), '移出白名单后必须立即脱敏')

  // 3. 调用 resetPrivacyRedactConfigCache() 必须同步清空模型检测缓存
  resetPrivacyRedactConfigCache()
  await redactOutboundChatRequest({
    rawBody: body,
    providerId: 'buddy',
    model: 'm1',
    config: withoutAllow,
    fetchImpl: sidecarFetch,
  })
  assert.equal(calls, 3, '保存配置触发 resetPrivacyRedactConfigCache 后模型检测缓存应同步失效')
})
