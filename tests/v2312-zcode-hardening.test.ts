/**
 * v2.3.12 ZCode 4.2.1 协议加固单测（全部走 mock fetch，零真实网络请求）。
 *
 * 覆盖：
 * 1. 4.2.1 字节级身份块（35 字符前缀 / 1229 字符 stable / 严格 2 块 / clampSystemBlocks）
 * 2. 4.2.1 官方 GUI 请求头（稳定 X-Session-Id、每次请求独立 Request-Id / Trace-Id）
 * 3. CDN r52 目录解析 + draftModelMigration + 远端 reasoningLevels 缓存
 * 4. temperature / top_p 互斥
 * 5. 结构化业务码提取与错误分类（kind / retryable / shouldRotate）
 * 6. 静默 ack、HTTP 200 JSON 错误、正常 SSE 透传与下游取消
 * 7. balance（app_version + total=remaining）与 checkin（preview 失败绝不假报 alreadyDone）
 * 8. `/admin/providers/login/start` 对 zcode 透传 authProvider / channel
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  MAX_SYSTEM_BLOCKS,
  OFFICIAL_CLI_PREFIX,
  OFFICIAL_STABLE_SECTIONS,
  ZCODE_AUTH_PROVIDERS,
  ZCODE_FALLBACK_MODELS,
  buildZcodeHeaders,
  buildZcodeInferPayload,
  buildZcodeSystemBlocks,
  clampSystemBlocks,
  classifyZcodeError,
  extractZcodeBusinessCode,
  isZcodeConcurrencyLimited,
  isZcodeQuotaExhausted,
  isZcodeSilentAck,
  isZcodeSuspended,
  normalizeZcodeAuthProvider,
  parseCredential,
  parseZcodeBuiltinProviderConfig,
  zcodeProvider,
  type ZcodeTextBlock,
} from '../src/providers/zcode.ts'
import { ProviderError, type ProviderCredential } from '../src/providers/types.ts'

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const toB64Url = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return `${toB64Url({ alg: 'HS256', typ: 'JWT' })}.${toB64Url(payload)}.test-sig`
}

function makeCredential(deviceMid = 'mid-test', userId = 'u-test'): ProviderCredential {
  const jwt = makeUnsignedJwt({ user_id: userId })
  return parseCredential({ zcode_jwt: jwt, user_id: userId, device_mid: deviceMid })
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function withMockFetch<T>(
  mock: typeof fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = mock
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

// ─────────────────── 1. 4.2.1 身份块 ───────────────────

test('4.2.1 身份块：35 字符前缀、1229 字符 stable、严格 2 块与 clampSystemBlocks', () => {
  assert.equal(OFFICIAL_CLI_PREFIX.length, 35)
  assert.equal(OFFICIAL_CLI_PREFIX, 'You are ZCode, an interactive agent')
  assert.equal(OFFICIAL_STABLE_SECTIONS.length, 1)
  const stable = OFFICIAL_STABLE_SECTIONS[0]!
  assert.equal(stable.length, 1229)
  assert.ok(stable.startsWith('\n'))
  assert.ok(stable.includes('\n - Text you output outside of tool use'))

  const blocks = buildZcodeSystemBlocks(undefined, { cwd: '/workspace' })
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0]!.text, OFFICIAL_CLI_PREFIX)
  assert.deepEqual(blocks[1]!.cache_control, { type: 'ephemeral' })
  assert.ok(blocks[1]!.text.includes('GLM-5.4'), '默认模型应为 GLM-5.4')
  assert.ok(blocks[1]!.text.includes(' - Platform: win32'), '默认平台应为 win32')
  assert.ok(blocks[1]!.text.includes(' - Shell: powershell'))
  assert.ok(blocks[1]!.text.includes(' - OS Version: win32 x64'))
  assert.ok(!blocks[1]!.text.includes('win32-x64 x64'), '不得拼出 win32-x64 x64')

  const withArch = buildZcodeSystemBlocks('caller prompt', {
    cwd: '/workspace',
    platform: 'win32-x64',
  })
  assert.equal(withArch.length, 2)
  assert.ok(withArch[1]!.text.includes(' - Platform: win32'))
  assert.ok(withArch[1]!.text.includes(' - OS Version: win32 x64'))
  assert.ok(!withArch[1]!.text.includes('win32-x64 x64'))
  assert.ok(withArch[1]!.text.endsWith('caller prompt'))
  assert.ok(withArch[1]!.text.includes(stable))

  // clampSystemBlocks：超过 3 块时折叠到 3 块，保留最后一个 cache_control 断点
  const many: ZcodeTextBlock[] = [
    { type: 'text', text: 'a' },
    { type: 'text', text: 'b', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'c' },
    { type: 'text', text: '' },
    { type: 'text', text: 'd', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'e' },
  ]
  const clamped = clampSystemBlocks(many)
  assert.equal(MAX_SYSTEM_BLOCKS, 3)
  assert.equal(clamped.length, 3)
  assert.equal(clamped[0]!.text, 'a')
  assert.equal(clamped[1]!.text, 'b')
  assert.equal(clamped[2]!.text, 'c\n\nd\n\ne')
  assert.deepEqual(clamped[2]!.cache_control, { type: 'ephemeral' })
  assert.equal(clamped[0]!.cache_control, undefined)
  // 浅拷贝：不改动输入
  assert.deepEqual(many[1]!.cache_control, { type: 'ephemeral' })
})

// ─────────────────── 2. 4.2.1 官方 GUI 请求头 ───────────────────

test('4.2.1 请求头：新头齐全、同 deviceMid 复用 X-Session-Id、异 deviceMid 隔离、Request/Trace 每次不同', () => {
  const credA = makeCredential('mid-session-a', 'u-a')
  const credB = makeCredential('mid-session-b', 'u-b')
  const h1 = buildZcodeHeaders(credA)
  const h2 = buildZcodeHeaders(credA)
  const hB = buildZcodeHeaders(credB)

  assert.equal(h1['X-Release-Channel'], 'production')
  assert.equal(h1['X-Title'], 'Z Code@electron')
  assert.equal(h1['X-Os-Version'], '10.0.22631')
  assert.equal(h1['X-ZCode-Agent'], 'glm')
  assert.equal(h1['X-ZCode-Session-Type'], 'other')
  assert.equal(h1['X-Device-Mid'], 'mid-session-a')
  assert.match(h1['X-Session-Id'] ?? '', /^[0-9a-f-]{36}$/i)
  assert.match(h1['X-Request-Id'] ?? '', /^[0-9a-f-]{36}$/i)
  assert.match(h1['X-ZCode-Trace-Id'] ?? '', /^[0-9a-f-]{36}$/i)

  assert.equal(h1['X-Session-Id'], h2['X-Session-Id'], '同 deviceMid 必须复用稳定会话 ID')
  assert.notEqual(h1['X-Session-Id'], hB['X-Session-Id'], '不同 deviceMid 必须严格隔离')
  assert.notEqual(h1['X-Request-Id'], h2['X-Request-Id'], 'X-Request-Id 每次请求独立生成')
  assert.notEqual(h1['X-ZCode-Trace-Id'], h2['X-ZCode-Trace-Id'], 'X-ZCode-Trace-Id 每次请求独立生成')
})

// ─────────────────── 3. CDN r52 / draftModelMigration / reasoningLevels ───────────────────

test('parseZcodeBuiltinProviderConfig：解析 CDN r52（对象与数组两种形态）', () => {
  const r52Object = {
    config: {
      providerConfigRules: {
        providerRules: {
          'account:zai-start-plan': {
            builtinModelIds: ['GLM-5.4', 'GLM-5.3-Flash', 'GLM-5.4'],
          },
        },
      },
      modelConfigRules: {
        modelRules: {
          'GLM-5.4': {
            contextWindow: 512000,
            maxOutputTokens: { max: 128000 },
            supportsImage: true,
            reasoningLevel: { values: ['low', 'max', 'high'], defaultValue: 'max' },
          },
          'GLM-5.3-Flash': {
            contextWindow: 1000000,
            maxOutputTokens: 65536,
            capabilities: { vision: true },
            reasoning: { levels: ['high', 'low'], defaultLevel: 'high' },
          },
        },
      },
    },
  }
  const parsed = parseZcodeBuiltinProviderConfig(r52Object)
  assert.deepEqual(parsed.map((m) => m.id), ['GLM-5.4', 'GLM-5.3-Flash'])
  const glm54 = parsed[0]!
  assert.equal(glm54.contextWindow, 512_000)
  assert.equal(glm54.maxTokens, 128_000)
  assert.equal(glm54.supportsImage, true)
  assert.deepEqual(glm54.reasoningLevels, ['low', 'high', 'max'])
  assert.equal(glm54.defaultReasoningLevel, 'max')
  const flash = parsed[1]!
  assert.equal(flash.contextWindow, 1_000_000)
  assert.equal(flash.maxTokens, 65_536)
  assert.equal(flash.supportsImage, true)
  assert.deepEqual(flash.reasoningLevels, ['low', 'high'])
  assert.equal(flash.defaultReasoningLevel, 'high')

  const r52Array = {
    config: {
      providerConfigRules: {
        providerRules: [
          { id: 'account:bigmodel-start-plan', builtinModelIds: ['GLM-5.4', 'GLM-5.6-New'] },
        ],
      },
      modelConfigRules: {
        modelRules: [
          { id: 'GLM-5.4', maxOutputTokens: { max: 64000 } },
        ],
      },
    },
  }
  const parsedArray = parseZcodeBuiltinProviderConfig(r52Array)
  assert.deepEqual(parsedArray.map((m) => m.id), ['GLM-5.4', 'GLM-5.6-New'])
  assert.equal(parsedArray[0]!.maxTokens, 64_000)
  assert.equal(parsedArray[0]!.contextWindow, 512_000, '缺字段应回落兜底表')
  // 兜底表没有的新模型走保守值
  assert.equal(parsedArray[1]!.contextWindow, 200_000)
  assert.equal(parsedArray[1]!.maxTokens, 32_768)
  assert.equal(parsedArray[1]!.supportsImage, false)
})

test('listModels：platform=win32-x64、合入 draftModelMigration.targetModelId、缓存远端 reasoningLevels', async () => {
  const cred = makeCredential('mid-list', 'u-list')
  const requestedUrls: string[] = []
  const cdnConfig = {
    config: {
      providerConfigRules: {
        providerRules: {
          'account:zai-start-plan': { builtinModelIds: ['GLM-5.5-Remote'] },
        },
      },
      modelConfigRules: {
        modelRules: {
          'GLM-5.5-Remote': {
            contextWindow: 256000,
            maxOutputTokens: { max: 64000 },
            reasoningLevel: { values: ['low', 'high'], defaultValue: 'low' },
          },
        },
      },
    },
  }
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    requestedUrls.push(url)
    return jsonResponse({
      data: {
        configs: { builtin_provider_config_json: cdnConfig },
        draftModelMigration: { targetModelId: 'GLM-5.6-Draft' },
      },
    })
  }) as unknown as typeof fetch, async () => {
    const models = await zcodeProvider.listModels!(cred, new AbortController().signal)
    assert.ok(requestedUrls[0]?.includes('platform=win32-x64'), '目录请求必须带 platform=win32-x64')
    assert.ok(!requestedUrls[0]?.includes('platform=unknown'))
    const ids = models.map((m) => m.id)
    assert.ok(ids.includes('GLM-5.5-Remote'))
    assert.ok(ids.includes('GLM-5.6-Draft'))
    const draft = models.find((m) => m.id === 'GLM-5.6-Draft')!
    assert.equal(draft.contextWindow, 200_000)
    assert.equal(draft.maxOutput, 32_768)
    assert.equal(draft.supportsImage, false)
    const remote = models.find((m) => m.id === 'GLM-5.5-Remote')!
    assert.deepEqual(remote.reasoningEfforts, ['low', 'high'])
    assert.equal(remote.defaultEffort, 'low')

    // 非兜底模型也能依据远端缓存下发 output_config.effort
    const payload = buildZcodeInferPayload(cred, 'GLM-5.5-Remote', {
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'high',
    })
    assert.deepEqual(payload.body.output_config, { effort: 'high' })
    const unsupported = buildZcodeInferPayload(cred, 'GLM-5.5-Remote', {
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'max',
    })
    assert.equal(unsupported.body.output_config, undefined)
  })
})

// ─────────────────── 4. temperature / top_p 互斥 ───────────────────

test('buildZcodeInferPayload：temperature 与 top_p 互斥', () => {
  const cred = makeCredential('mid-params', 'u-params')
  const both = buildZcodeInferPayload(cred, 'GLM-5.4', {
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.3,
    top_p: 0.8,
  })
  assert.equal(both.body.temperature, 0.3)
  assert.equal(both.body.top_p, undefined, '传了 temperature 时必须省略 top_p')

  const onlyTopP = buildZcodeInferPayload(cred, 'GLM-5.4', {
    messages: [{ role: 'user', content: 'hi' }],
    top_p: 0.8,
  })
  assert.equal(onlyTopP.body.top_p, 0.8)
  assert.equal(onlyTopP.body.temperature, undefined)
})

// ─────────────────── 5. 结构化业务码与错误分类 ───────────────────

test('extractZcodeBusinessCode：精确提取且不误伤 11134 / HTML Request ID', () => {
  assert.equal(extractZcodeBusinessCode('{"code":3009,"msg":"x"}'), '3009')
  assert.equal(extractZcodeBusinessCode('{"code":"3012"}'), '3012')
  assert.equal(extractZcodeBusinessCode('{"error":{"code":1005}}'), '1005')
  assert.equal(extractZcodeBusinessCode('"code":1113'), '1113')
  assert.equal(extractZcodeBusinessCode('code:3007'), '3007')

  // 防误伤：11134 不含 1113 精确码
  assert.equal(extractZcodeBusinessCode('{"msg":"upstream error 11134"}'), undefined)
  assert.equal(isZcodeQuotaExhausted(429, '{"msg":"trace 11134 happened"}'), false)
  assert.equal(isZcodeConcurrencyLimited(429, '{"msg":"ref 13009"}'), false)
  assert.equal(isZcodeSuspended('{"requestId":"req-3012-abcd"}'), false)

  // HTML 错误页里的 Request ID 不得被当成业务码
  const html = '<html><body>Request ID: 1113-3012-1005-3009</body></html>'
  assert.equal(extractZcodeBusinessCode(html), undefined)
  assert.equal(isZcodeQuotaExhausted(500, html), false)
  assert.equal(isZcodeSuspended(html), false)
})

test('classifyZcodeError：全错误码 kind / retryable / shouldRotate 断言', () => {
  const cases: Array<{
    name: string
    status: number
    body: string
    category: string
    kind: string
    retryable: boolean
    shouldRotate: boolean
  }> = [
    { name: '3012', status: 405, body: '{"code":3012,"msg":"unusual activity"}', category: 'suspended', kind: 'request_illegal', retryable: false, shouldRotate: false },
    { name: '1005', status: 429, body: '{"code":1005,"msg":"exceed quota limit"}', category: 'quota_exhausted', kind: 'credit_exhausted', retryable: false, shouldRotate: true },
    { name: '1113', status: 429, body: '{"code":1113,"msg":"余额不足"}', category: 'quota_exhausted', kind: 'credit_exhausted', retryable: false, shouldRotate: true },
    { name: '3009', status: 429, body: '{"code":3009,"msg":"model concurrency limit exceeded"}', category: 'concurrency_limited', kind: 'rate_limited', retryable: true, shouldRotate: true },
    { name: '3007', status: 400, body: '{"code":3007,"msg":"captcha required"}', category: 'upstream_error', kind: 'bad_request', retryable: false, shouldRotate: false },
    { name: '401', status: 401, body: 'unauthorized', category: 'auth_error', kind: 'auth_error', retryable: false, shouldRotate: true },
    { name: '1002', status: 400, body: '{"code":1002,"msg":"invalid token"}', category: 'auth_error', kind: 'auth_error', retryable: false, shouldRotate: true },
    { name: '403', status: 403, body: 'forbidden', category: 'auth_error', kind: 'auth_error', retryable: false, shouldRotate: false },
    { name: '429', status: 429, body: 'too many requests', category: 'upstream_error', kind: 'rate_limited', retryable: true, shouldRotate: true },
    { name: '402', status: 402, body: 'payment required', category: 'upstream_error', kind: 'credit_exhausted', retryable: false, shouldRotate: true },
    { name: '500', status: 500, body: 'internal error', category: 'upstream_error', kind: 'server', retryable: true, shouldRotate: false },
    { name: '400-unknown', status: 400, body: 'bad', category: 'upstream_error', kind: 'unknown', retryable: false, shouldRotate: false },
  ]
  for (const c of cases) {
    const out = classifyZcodeError(c.status, c.body)
    assert.deepEqual(out, {
      category: c.category,
      kind: c.kind,
      retryable: c.retryable,
      shouldRotate: c.shouldRotate,
    }, `错误分类不符：${c.name}`)
  }
})

test('isZcodeSilentAck：识别 64 字节空确认包并排除有正文/长响应', () => {
  const base = '{"code":0,"msg":"","data":{},"pad":""}'
  const ack = `{"code":0,"msg":"","data":{},"pad":"${'x'.repeat(64 - base.length)}"}`
  assert.equal(ack.length, 64)
  assert.equal(isZcodeSilentAck(ack), true)
  assert.equal(isZcodeSilentAck('{"code":"0"}'), true)

  assert.equal(isZcodeSilentAck('{"code":0,"msg":"OK"}'), false, '非空 msg 不算静默 ack')
  assert.equal(isZcodeSilentAck('{"code":0,"choices":[{"delta":{"content":"hi"}}]}'), false)
  assert.equal(isZcodeSilentAck('{"code":0,"data":{"content":"hello"}}'), false)
  assert.equal(isZcodeSilentAck('{"code":1,"msg":""}'), false)
  assert.equal(isZcodeSilentAck('<html></html>'), false)
  assert.equal(isZcodeSilentAck(`{"code":0,"msg":"","data":{},"pad":"${'x'.repeat(300)}"}`), false)
})

// ─────────────────── 6. chat() 行为 ───────────────────

test('chat：HTTP 200 JSON 错误抛带正确 kind 的 ProviderError', async () => {
  const cred = makeCredential('mid-chat-json', 'u-chat-json')
  const signal = new AbortController().signal
  await withMockFetch((async () => new Response(
    JSON.stringify({ code: 3012, msg: 'unusual activity' }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )) as unknown as typeof fetch, async () => {
    await assert.rejects(
      () => zcodeProvider.chat(cred, { model: 'GLM-5.4', body: { messages: [{ role: 'user', content: 'hi' }] }, signal }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.provider, 'zcode')
        assert.equal(err.httpStatus, 200)
        assert.equal(err.kind, 'request_illegal')
        assert.equal(err.retryable, false)
        return true
      },
    )
  })
})

test('chat：HTTP 200 SSE-less 静默 ack 抛 kind=server 的 ProviderError', async () => {
  const cred = makeCredential('mid-chat-ack', 'u-chat-ack')
  const signal = new AbortController().signal
  const ack = '{"code":0,"msg":"","data":{}}'
  await withMockFetch((async () => new Response(ack, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })) as unknown as typeof fetch, async () => {
    await assert.rejects(
      () => zcodeProvider.chat(cred, { model: 'GLM-5.4', body: { messages: [{ role: 'user', content: 'hi' }] }, signal }),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.provider, 'zcode')
        assert.equal(err.httpStatus, 200)
        assert.equal(err.kind, 'server')
        assert.equal(err.retryable, true)
        assert.match(err.message, /空确认包/)
        return true
      },
    )
  })
})

const ANTHROPIC_SSE_PART1 = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"GLM-5.4","content":[],"stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}',
  '',
  '',
].join('\n')
const ANTHROPIC_SSE_PART2 = [
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n')

test('chat：正常 SSE 流透传（首块不丢失）', async () => {
  const cred = makeCredential('mid-chat-sse', 'u-chat-sse')
  const encoder = new TextEncoder()
  const signal = new AbortController().signal
  await withMockFetch((async () => new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ANTHROPIC_SSE_PART1))
        controller.enqueue(encoder.encode(ANTHROPIC_SSE_PART2))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )) as unknown as typeof fetch, async () => {
    const res = await zcodeProvider.chat(cred, {
      model: 'GLM-5.4',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      signal,
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.ok(text.includes('你好'), '首块与后续帧都必须完整透传')
    assert.ok(text.includes('[DONE]'), '流结束应带 [DONE]')
  })
})

test('chat：下游 cancel 能取消上游流且不泄漏/不报错', async () => {
  const cred = makeCredential('mid-chat-cancel', 'u-chat-cancel')
  const encoder = new TextEncoder()
  const signal = new AbortController().signal
  let upstreamCancelled = false
  const cancelChunk = [
    ANTHROPIC_SSE_PART1,
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}',
    '',
    '',
  ].join('\n')
  await withMockFetch((async () => new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(cancelChunk))
      },
      cancel() {
        upstreamCancelled = true
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )) as unknown as typeof fetch, async () => {
    const res = await zcodeProvider.chat(cred, {
      model: 'GLM-5.4',
      body: { messages: [{ role: 'user', content: 'hi' }] },
      signal,
    })
    const reader = res.body!.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(upstreamCancelled, true, '下游取消必须传播到上游 reader')
  })
})

// ─────────────────── 7. balance() / checkin() ───────────────────

test('balance：带 ?app_version= 且返回 total=remaining（不是 total_units）', async () => {
  const cred = makeCredential('mid-bal', 'u-bal')
  const urls: string[] = []
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    return jsonResponse({
      balances: [
        {
          show_name: '赠送额度',
          unit_type: 'token',
          total_units: 1000,
          remaining_units: 400,
          expires_at: 1893456000,
        },
      ],
      plans: [],
    })
  }) as unknown as typeof fetch, async () => {
    const bal = await zcodeProvider.balance!(cred, new AbortController().signal)
    assert.ok(urls[0]?.includes('?app_version=4.2.1'), '余额请求必须带 app_version 查询参数')
    assert.equal(bal.total, 400, '应上报真实可用余额 remaining，而不是 total_units')
    assert.equal(bal.packages.length, 1)
    assert.equal(bal.packages[0]!.amount, 400)
    assert.equal(bal.packages[0]!.expiry, 1893456000 * 1000)
  })

  // 非 2xx 带显式 kind
  await withMockFetch((async () => jsonResponse({ code: 3012, msg: 'unusual activity' }, 405)) as unknown as typeof fetch, async () => {
    await assert.rejects(
      () => zcodeProvider.balance!(cred, new AbortController().signal),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.kind, 'request_illegal')
        assert.equal(err.httpStatus, 405)
        return true
      },
    )
  })
})

test('checkin：preview 返回 500 时抛 ProviderError，绝不假报 alreadyDone', async () => {
  const cred = makeCredential('mid-checkin-500', 'u-checkin-500')
  const urls: string[] = []
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    if (url.includes('/api/v1/event/report')) return jsonResponse({ code: 0 })
    if (url.includes('/api/v1/zcode-plan/billing/preview')) {
      return new Response('preview boom', { status: 500, headers: { 'content-type': 'text/plain' } })
    }
    return jsonResponse({ code: 0 })
  }) as unknown as typeof fetch, async () => {
    await assert.rejects(
      () => zcodeProvider.checkin!(cred, new AbortController().signal),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.provider, 'zcode')
        assert.equal(err.retryable, true)
        assert.equal(err.kind, 'server')
        assert.match(err.message, /预览查询失败/)
        assert.match(err.message, /HTTP 500/)
        return true
      },
    )
  })
  assert.ok(urls.some((u) => u.includes('/api/v1/zcode-plan/billing/preview')))
  assert.ok(!urls.some((u) => u.includes('/billing/claim')), '预览失败时不得继续 claim')
})

test('checkin：preview fetch 抛错时同样抛 ProviderError，不返回 alreadyDone', async () => {
  const cred = makeCredential('mid-checkin-throw', 'u-checkin-throw')
  await withMockFetch((async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/v1/event/report')) return jsonResponse({ code: 0 })
    if (url.includes('/api/v1/zcode-plan/billing/preview')) throw new Error('preview network down')
    return jsonResponse({ code: 0 })
  }) as unknown as typeof fetch, async () => {
    await assert.rejects(
      () => zcodeProvider.checkin!(cred, new AbortController().signal),
      (err: unknown) => {
        assert.ok(err instanceof ProviderError)
        assert.equal(err.kind, 'server')
        assert.equal(err.retryable, true)
        assert.match(err.message, /预览查询失败/)
        assert.match(err.message, /preview network down/)
        return true
      },
    )
  })
})

// ─────────────────── 8. index.ts 登录分支透传 authProvider ───────────────────

test('src/index.ts：/admin/providers/login/start 对 zcode 透传 authProvider / channel', () => {
  const src = readFileSync('src/index.ts', 'utf8')
  const start = src.indexOf("if (providerId === 'zcode')")
  assert.ok(start > 0)
  const block = src.slice(start, start + 1200)
  assert.ok(/normalizeZcodeAuthProvider\(body\.authProvider \?\? body\.channel \?\? body\.mode\)/.test(block))
  assert.ok(/startZcodeLogin\(AbortSignal\.timeout\(20_000\), \{ authProvider \}\)/.test(block))
  assert.ok(/authProvider:\s*flow\.authProvider \?\? authProvider/.test(block))
  // body 类型声明
  const bodyTypeStart = src.indexOf("path === '/admin/providers/login/start'")
  const bodyTypeBlock = src.slice(bodyTypeStart, bodyTypeStart + 800)
  assert.ok(/authProvider\?:\s*string/.test(bodyTypeBlock))
  assert.ok(/channel\?:\s*string/.test(bodyTypeBlock))
  // 渠道归一化白名单与常量
  assert.deepEqual([...ZCODE_AUTH_PROVIDERS], ['bigmodel', 'zai', 'zai_cn'])
  assert.equal(normalizeZcodeAuthProvider('zai'), 'zai')
})

test('buildZcodeInferPayload：未传 max_tokens 默认 16384，显式传入 32768 原样透传', () => {
  const cred = makeCredential('mid-max-tokens', 'u-max-tokens')
  const defaultPayload = buildZcodeInferPayload(cred, 'GLM-5.4', {
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(defaultPayload.body.max_tokens, 16_384)

  const explicitPayload = buildZcodeInferPayload(cred, 'GLM-5.4', {
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 32_768,
  })
  assert.equal(explicitPayload.body.max_tokens, 32_768)
})
