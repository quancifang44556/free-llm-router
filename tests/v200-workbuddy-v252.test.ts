/**
 * WorkBuddy v2.5.2 核心升级回归单测（W1）：
 * 1. 国际版 5.11.7 / CLI 2.176.0 与全链路 X-Client-* 三头；
 * 2. 计费到期时间 UTC+8 解析修复与国内签到单次瞬时重试；
 * 3. 国际版网页端每日活跃打卡候选免费模型自动回退；
 * 4. 消除流式尾部 usage 帧 choices: []（含 stream.ts 透传规范化）；
 * 5. 非对话/媒体模型过滤（保留 -sg、丢 -x、移除 hy3）与国际版 deepseek-v4.1-flash ↔ -sg 实时自适应。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Env } from '../src/env.ts'
import {
  billingHeaders,
  billingUserAgent,
  CLI_VERSION,
  CLIENT_IDENTITY_PLATFORM,
  CLIENT_IDENTITY_PRODUCT,
  CLIENT_IDENTITY_PRODUCT_INTL,
  CLIENT_VERSION,
  CLIENT_VERSION_INTL,
  cliChatHeaders,
  cliCommonHeaders,
  clientIdentityHeaders,
  cliUserAgent,
  cliUserAgentIntl,
  DESKTOP_VERSION_GL,
  desktopHeaders,
  desktopUserAgent,
  desktopVersionTriple,
  INTL_CLI_VERSION,
  INTL_DESKTOP_UA,
  INTL_DESKTOP_VERSION,
  mpHeaders,
  referenceChatHeaders,
  webHeaders,
} from '../src/upstream/headers.ts'
import {
  dailyCheckin,
  isTransientCheckinError,
  parseBalance,
  parseTimeToMs,
} from '../src/upstream/checkin.ts'
import {
  buildDailyChatModelCandidates,
  DEFAULT_DAILY_CHAT_FALLBACK_MODELS,
  DEFAULT_DAILY_CHAT_MODEL,
  runWebDailyChat,
  shouldFallbackDailyChatModel,
  WEB_CONVERSATIONS_URL,
} from '../src/upstream/webagent.ts'
import { wrapContinuationStream } from '../src/gateway/continuation.ts'
import { createAnthropicStreamState, finishAnthropicStream } from '../src/providers/anthropic.ts'
import { createGeminiStreamState, finishGeminiStream } from '../src/providers/gemini.ts'
import {
  aggregateSse,
  createFrameTranslator,
  normalizeEmptyChoicesUsageFrame,
  normalizeFrame,
  translateFrame,
} from '../src/gateway/stream.ts'
import {
  extractModels,
  isNonChatModel,
  MEDIA_TAGS,
  resolveReasoning,
} from '../src/gateway/models.ts'
import {
  buddyProvider,
  getCachedCatalogModels,
  getConfirmedCatalogFreeModels,
  resetCatalogSnapshot,
  resolveIntlAdaptiveModel,
  updateCatalogSnapshot,
  workbuddyProvider,
} from '../src/providers/buddy.ts'
import type { ProviderCredential } from '../src/providers/types.ts'

// ─────────────────────────── 1. headers.ts ───────────────────────────

test('headers：国际版升级为 5.13.4 / CLI 2.185.0，国内版升级为 5.13.2 / CLI 2.185.0 且全链路携带 X-Client-* 三头', () => {
  assert.equal(INTL_DESKTOP_VERSION, '5.13.4')
  assert.equal(CLIENT_VERSION_INTL, '5.13.4')
  assert.equal(DESKTOP_VERSION_GL, '5.13.4')
  assert.equal(INTL_CLI_VERSION, '2.185.0')
  assert.equal(CLIENT_IDENTITY_PRODUCT_INTL, 'workbuddy-ai')
  assert.equal(INTL_DESKTOP_UA, 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
  assert.equal(cliUserAgentIntl(), 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
  assert.equal(desktopUserAgent('global'), 'workbuddy-ai/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
  assert.equal(billingUserAgent('global'), 'axios/1.16.1')

  assert.equal(CLIENT_VERSION, '5.13.2')
  assert.equal(CLI_VERSION, '2.185.0')
  assert.equal(cliUserAgent(), 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')

  assert.deepEqual(clientIdentityHeaders('cn'), {
    'X-Client-Version': '5.13.2',
    'X-Client-Platform': CLIENT_IDENTITY_PLATFORM,
    'X-Client-Product': CLIENT_IDENTITY_PRODUCT,
  })
  assert.deepEqual(clientIdentityHeaders('global'), {
    'X-Client-Version': '5.13.4',
    'X-Client-Platform': 'windows',
    'X-Client-Product': 'workbuddy-ai',
  })

  const glTriple = desktopVersionTriple('global')
  assert.equal(glTriple.version, '5.13.4')
  assert.equal(glTriple.cliVersion, '2.185.0')

  const intlBuilders: Array<[string, Record<string, string>]> = [
    ['referenceChatHeaders(workbuddy)', referenceChatHeaders({ uid: 'workbuddy:u1', accessToken: 'tok', variant: 'workbuddy' })],
    ['billingHeaders(global)', billingHeaders({ uid: 'u1', accessToken: 'tok', realm: 'global' })],
    ['billingHeaders(workbuddy prefix)', billingHeaders({ uid: 'workbuddy:u1', accessToken: 'tok' })],
    ['cliCommonHeaders(workbuddy)', cliCommonHeaders({ uid: 'u1', machineId: 'm1', sessionId: 's1', variant: 'workbuddy' })],
    [
      'cliChatHeaders(workbuddy)',
      cliChatHeaders({
        uid: 'u1',
        machineId: 'm1',
        sessionId: 's1',
        accessToken: 'tok',
        conversationRequestId: 'a'.repeat(32),
        variant: 'workbuddy',
      }),
    ],
    ['desktopHeaders(global)', desktopHeaders({ uid: 'workbuddy:u1', accessToken: 'tok', realm: 'global' })],
  ]

  for (const [label, h] of intlBuilders) {
    assert.equal(h['X-Client-Version'], '5.13.4', `${label} 缺少或错误的 X-Client-Version`)
    assert.equal(h['X-Client-Platform'], 'windows', `${label} 缺少或错误的 X-Client-Platform`)
    assert.equal(h['X-Client-Product'], 'workbuddy-ai', `${label} 缺少或错误的 X-Client-Product`)
  }

  // 国内 referenceChatHeaders 升级为 WorkBuddy CN 5.13.2 桌面口径；web/mp 维持各自平台头
  const cnRef = referenceChatHeaders({ uid: 'u-cn', accessToken: 'tok', variant: 'buddy' })
  assert.equal(cnRef['X-IDE-Name'], 'WorkBuddy')
  assert.equal(cnRef['X-Client-Version'], '5.13.2')
  assert.equal(cnRef['X-Client-Product'], 'WorkBuddy')
  assert.equal(webHeaders({ uid: 'u-cn', accessToken: 'tok' })['x-client-platform'], 'web')
  assert.equal(mpHeaders({ uid: 'u-cn', accessToken: 'tok' })['X-Client-Platform'], 'mp-weixin')
})

// ─────────────────────────── 2. checkin.ts ───────────────────────────

test('checkin.parseTimeToMs：无时区后缀按 UTC+8 解析，有时区后缀保持原语义', () => {
  const expectedUtc8 = Date.parse('2026-12-31T23:59:59+08:00')
  assert.equal(parseTimeToMs('2026-12-31 23:59:59'), expectedUtc8)
  assert.equal(parseTimeToMs('2026-12-31T23:59:59'), expectedUtc8)
  assert.equal(parseTimeToMs(' 2026-12-31 23:59:59 '), expectedUtc8)
  assert.equal(parseTimeToMs('2026-12-31 23:59:59.500'), Date.parse('2026-12-31T23:59:59.500+08:00'))

  // 比把无时区串按 UTC 解释早整整 8 小时
  assert.equal(Date.parse('2026-12-31T23:59:59Z') - parseTimeToMs('2026-12-31 23:59:59'), 8 * 3600 * 1000)

  // 带显式时区后缀的保持原时区，不叠加 +08:00
  assert.equal(parseTimeToMs('2026-12-31T23:59:59Z'), Date.parse('2026-12-31T23:59:59Z'))
  assert.equal(parseTimeToMs('2026-12-31T23:59:59-05:00'), Date.parse('2026-12-31T23:59:59-05:00'))
  assert.equal(parseTimeToMs('2026-12-31T23:59:59+09:00'), Date.parse('2026-12-31T23:59:59+09:00'))

  // parseBalance 端到端：2026-12-31 23:59:59（北京时间）在 UTC 16:00:00（北京时间次日 00:00:00）必须判为已过期
  const atBeijingNextDay = Date.parse('2026-12-31T16:00:00Z')
  const pkgs = parseBalance(
    {
      Response: {
        Data: {
          Accounts: [
            { CycleCapacityRemain: 100, CapacityRemain: 100, DeductionEndTime: '2026-12-31 23:59:59', Status: 1 },
          ],
        },
      },
    },
    atBeijingNextDay,
  )
  assert.ok(pkgs !== null && pkgs.length === 1)
  assert.equal(pkgs[0]!.expiresAt, expectedUtc8)
  assert.equal(pkgs[0]!.expired, true)
})

test('checkin.dailyCheckin：瞬时错误自动单次重试，11140 封禁严禁重试', async () => {
  assert.equal(isTransientCheckinError({ text: '请求处理中，请稍后重试' }), true)
  assert.equal(isTransientCheckinError({ text: 'Temporary failure in name resolution' }), true)
  assert.equal(isTransientCheckinError({ httpStatus: 429, text: 'rate limited' }), true)
  assert.equal(isTransientCheckinError({ text: 'HTTP 429 Too Many Requests' }), true)
  assert.equal(isTransientCheckinError({ text: 'AbortError: timeout' }), true)
  assert.equal(isTransientCheckinError({ text: '请求超时' }), true)
  assert.equal(isTransientCheckinError({ code: 11140, text: '请求处理中，稍后重试' }), false)
  assert.equal(isTransientCheckinError({ kind: 'request_illegal', httpStatus: 429, text: 'HTTP 429' }), false)

  const origFetch = globalThis.fetch
  const fakeEnv = {} as Env

  try {
    // 1) 首次返回业务文案「请求处理中」→ 等待后单次重试成功
    {
      let calls = 0
      const delays: number[] = []
      globalThis.fetch = (async () => {
        calls += 1
        if (calls === 1) {
          return new Response(JSON.stringify({ code: 5001, msg: '请求处理中，请稍后重试' }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { credit: 30 } }), { status: 200 })
      }) as typeof fetch

      const res = await dailyCheckin({ uid: 'u1', accessToken: 'tok' }, fakeEnv, {
        retryDelayMs: 0,
        sleep: async (ms) => {
          delays.push(ms)
        },
      })
      assert.equal(calls, 2)
      assert.deepEqual(delays, [0])
      assert.deepEqual(res, { claimed: true, alreadyDone: false, credit: 30 })
    }

    // 2) 未传 retryDelayMs 时验证随机等待区间落入 [5000, 9999] ms
    {
      let calls = 0
      const delays: number[] = []
      globalThis.fetch = (async () => {
        calls += 1
        if (calls === 1) return new Response('HTTP 429 Too Many Requests', { status: 429 })
        return new Response(JSON.stringify({ code: 10001, msg: '已签到' }), { status: 200 })
      }) as typeof fetch

      const res = await dailyCheckin({ uid: 'u1', accessToken: 'tok' }, fakeEnv, {
        sleep: async (ms) => {
          delays.push(ms)
        },
      })
      assert.equal(calls, 2)
      assert.equal(delays.length, 1)
      assert.ok(delays[0]! >= 5000 && delays[0]! < 10_000, `退避应在 5000-9999ms 之间，实际=${delays[0]}`)
      assert.deepEqual(res, { claimed: false, alreadyDone: true, credit: 0 })
    }

    // 3) 网络层 timeout 抛错 → 单次重试成功；若连续 2 次均失败则只重试 1 次后抛错
    {
      let calls = 0
      globalThis.fetch = (async () => {
        calls += 1
        throw new Error('request timeout')
      }) as typeof fetch

      await assert.rejects(
        () => dailyCheckin({ uid: 'u1', accessToken: 'tok' }, fakeEnv, { retryDelayMs: 0 }),
        /timeout/i,
      )
      assert.equal(calls, 2, '瞬时错误最多只允许重试一次')
    }

    // 4) 11140 封禁（即便文案包含「稍后重试」）绝对禁止重试
    {
      let calls = 0
      globalThis.fetch = (async () => {
        calls += 1
        return new Response(
          JSON.stringify({ code: 11140, msg: '账号存在异常行为，稍后重试' }),
          { status: 403 },
        )
      }) as typeof fetch

      await assert.rejects(
        () => dailyCheckin({ uid: 'u1', accessToken: 'tok' }, fakeEnv, { retryDelayMs: 0 }),
        /request_illegal/,
      )
      assert.equal(calls, 1, '11140 账号风控限制严禁重试')
    }
  } finally {
    globalThis.fetch = origFetch
  }
})

// ─────────────────────────── 3. webagent.ts ───────────────────────────

function fakeClock() {
  let t = 0
  return {
    now: () => t,
    sleep: (ms: number) => {
      t += ms
      return new Promise<void>((r) => setTimeout(r, 1))
    },
  }
}

test('webagent：候选免费模型构造去重与错误回退判定（严格排除 11140 和 401）', () => {
  assert.deepEqual(buildDailyChatModelCandidates(), [...DEFAULT_DAILY_CHAT_FALLBACK_MODELS])
  assert.deepEqual(
    buildDailyChatModelCandidates('hy4-preview', ['deepseek-v4.1-flash', 'hy4-preview', 'hy4flash-free']),
    ['hy4-preview', 'deepseek-v4.1-flash', 'hy4flash-free'],
  )
  assert.equal(DEFAULT_DAILY_CHAT_MODEL, 'deepseek-v4.1-flash')

  for (const code of [11102, 14018, 6004, 6005]) {
    assert.equal(shouldFallbackDailyChatModel({ code }), true, `code=${code} 应触发回退`)
  }
  assert.equal(shouldFallbackDailyChatModel({ text: 'service info not found' }), true)
  assert.equal(shouldFallbackDailyChatModel({ text: 'Model Not Found on backend' }), true)
  assert.equal(shouldFallbackDailyChatModel({ text: 'Credits exhausted, please upgrade' }), true)

  // 排除 11140 和 401
  assert.equal(shouldFallbackDailyChatModel({ code: 11140, text: 'model not found' }), false)
  assert.equal(shouldFallbackDailyChatModel({ text: '{"code":11140,"msg":"credits exhausted"}' }), false)
  assert.equal(shouldFallbackDailyChatModel({ httpStatus: 401, code: 11102, text: 'service info not found' }), false)
  assert.equal(shouldFallbackDailyChatModel({ code: 14001, text: 'other error' }), false)
})

test('webagent：建会话与 session/set_model 遇到模型级故障自动回退，遇 11140/401 立刻停止', async () => {
  const INPUT = { uid: 'workbuddy:u-99', accessToken: 'tok' }
  const LINK = 'https://sandbox.example/acp/fb'

  const makeFetch = (handlers: {
    onCreate: (model: string) => Response
    onSetModel?: (model: string) => Response
  }) => {
    const createModels: string[] = []
    const setModelIds: string[] = []
    let stopped = false
    let deleted = false

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? init.body : ''

      if (url === WEB_CONVERSATIONS_URL && method === 'POST') {
        const parsed = JSON.parse(body) as { model: string }
        createModels.push(parsed.model)
        return handlers.onCreate(parsed.model)
      }
      if (url === `${WEB_CONVERSATIONS_URL}conv-ok/session`) {
        return new Response(
          JSON.stringify({ code: 0, data: { link: LINK, token: 'st', sessionId: 's-ok', cwd: '/w' } }),
          { status: 200 },
        )
      }
      if (url === `${WEB_CONVERSATIONS_URL}conv-ok` && method === 'GET') {
        return new Response(JSON.stringify({ code: 0, data: { status: 'completed' } }), { status: 200 })
      }
      if (url === `${WEB_CONVERSATIONS_URL}conv-ok` && method === 'DELETE') {
        deleted = true
        return new Response('', { status: 200 })
      }
      if (url === LINK && method === 'GET') {
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              enc.encode(
                'data: {"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk"}}}\n' +
                  'data: {"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}\n',
              ),
            )
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream', 'Acp-Connection-Id': 'cid-1' },
        })
      }
      if (url === LINK && method === 'POST') {
        const rpc = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> }
        if (rpc.method === 'session/set_model') {
          const mid = String(rpc.params.modelId ?? '')
          setModelIds.push(mid)
          if (handlers.onSetModel !== undefined) return handlers.onSetModel(mid)
        }
        if (rpc.method === 'session/stop') stopped = true
        return new Response('', { status: 202 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    return { fetchImpl, createModels, setModelIds, isReleased: () => stopped || deleted }
  }

  // 场景 A：建会话阶段 11102 → 6004 → 第 3 个候选成功
  {
    const m = makeFetch({
      onCreate: (model) => {
        if (model === 'deepseek-v4.1-flash') {
          return new Response(JSON.stringify({ code: 11102, msg: 'service info not found' }), { status: 200 })
        }
        if (model === 'hy4-preview-f') {
          return new Response(JSON.stringify({ code: 6004, msg: 'model busy' }), { status: 429 })
        }
        return new Response(JSON.stringify({ code: 0, data: { id: 'conv-ok' } }), { status: 200 })
      },
    })
    const res = await runWebDailyChat(INPUT, { fetchImpl: m.fetchImpl, ...fakeClock() })
    assert.equal(res.ok, true, res.detail)
    assert.equal(res.model, 'hy4-preview')
    assert.equal(res.modelPinned, true)
    assert.deepEqual(m.createModels, ['deepseek-v4.1-flash', 'hy4-preview-f', 'hy4-preview'])
    assert.deepEqual(res.triedModels, ['deepseek-v4.1-flash', 'hy4-preview-f', 'hy4-preview'])
    assert.deepEqual(m.setModelIds, ['hy4-preview'])
  }

  // 场景 B：建会话成功，但 session/set_model 返回 14018 credits exhausted → 同一沙箱切下一个候选成功
  {
    const m = makeFetch({
      onCreate: () => new Response(JSON.stringify({ code: 0, data: { id: 'conv-ok' } }), { status: 200 }),
      onSetModel: (model) => {
        if (model === 'deepseek-v4.1-flash') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: 14018, message: 'credits exhausted' } }),
            { status: 200 },
          )
        }
        return new Response('', { status: 202 })
      },
    })
    const res = await runWebDailyChat(INPUT, { fetchImpl: m.fetchImpl, ...fakeClock() })
    assert.equal(res.ok, true, res.detail)
    assert.equal(res.model, 'hy4-preview-f')
    assert.equal(res.modelPinned, true)
    assert.deepEqual(m.createModels, ['deepseek-v4.1-flash'])
    assert.deepEqual(m.setModelIds, ['deepseek-v4.1-flash', 'hy4-preview-f'])
    assert.deepEqual(res.triedModels, ['deepseek-v4.1-flash', 'hy4-preview-f'])
  }

  // 场景 C：建会话遇 11140 或 HTTP 401 → 绝不回退
  for (const resp of [
    () => new Response(JSON.stringify({ code: 11140, msg: 'model not found' }), { status: 403 }),
    () => new Response(JSON.stringify({ code: 11102, msg: 'unauthorized' }), { status: 401 }),
  ]) {
    const m = makeFetch({ onCreate: resp })
    const res = await runWebDailyChat(INPUT, { fetchImpl: m.fetchImpl, ...fakeClock() })
    assert.equal(res.ok, false)
    assert.deepEqual(m.createModels, ['deepseek-v4.1-flash'], '11140/401 绝不回退到下一个模型')
  }

  // 场景 D：set_model 遇 11140 → 立刻终止并释放会话，不切换候选
  {
    const m = makeFetch({
      onCreate: () => new Response(JSON.stringify({ code: 0, data: { id: 'conv-ok' } }), { status: 200 }),
      onSetModel: () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: 11140, message: 'restricted' } }), {
          status: 200,
        }),
    })
    const res = await runWebDailyChat(INPUT, { fetchImpl: m.fetchImpl, ...fakeClock() })
    assert.equal(res.ok, false)
    assert.deepEqual(m.setModelIds, ['deepseek-v4.1-flash'])
    assert.equal(m.isReleased(), true, '中止后仍须释放已建会话')
  }

  // 场景 E：所有候选均返回 6005 → 全部尝试完毕后返回失败
  {
    const m = makeFetch({
      onCreate: () => new Response(JSON.stringify({ code: 6005, msg: 'rate limited' }), { status: 429 }),
    })
    const res = await runWebDailyChat(INPUT, {
      fetchImpl: m.fetchImpl,
      ...fakeClock(),
      model: 'm1',
      fallbackModels: ['m2'],
    })
    assert.equal(res.ok, false)
    assert.deepEqual(m.createModels, ['m1', 'm2'])
    assert.deepEqual(res.triedModels, ['m1', 'm2'])
  }
})

// ─────────────────────────── 4. 尾部 usage 帧消除 choices: [] ───────────────────────────

test('尾部 usage 帧消除 choices: []：continuation / anthropic / gemini / stream 统一产出占位 choice', async () => {
  const expectedChoice = [{ index: 0, delta: {}, finish_reason: null }]

  // 4.1 anthropic.ts
  {
    const st = createAnthropicStreamState('claude-sonnet')
    st.sawContent = true
    st.announcedRole = true
    st.inputTokens = 12
    st.outputTokens = 8
    const frames = finishAnthropicStream(st)
    const usageSse = frames.find((f) => f.includes('"usage"'))
    assert.ok(usageSse !== undefined)
    const usageObj = JSON.parse(usageSse.slice(6).trim()) as { choices: unknown[]; usage: Record<string, number> }
    assert.deepEqual(usageObj.choices, expectedChoice)
    assert.equal(usageObj.usage.total_tokens, 20)
  }

  // 4.2 gemini.ts
  {
    const st = createGeminiStreamState('gemini-3.8-flash-high')
    st.sawContent = true
    st.announcedRole = true
    st.usage = { input: 20, output: 10, total: 30, cached: 0 }
    const frames = finishGeminiStream(st)
    const usageSse = frames.find((f) => f.includes('"usage"'))
    assert.ok(usageSse !== undefined)
    const usageObj = JSON.parse(usageSse.slice(6).trim()) as { choices: unknown[]; usage: Record<string, number> }
    assert.deepEqual(usageObj.choices, expectedChoice)
    assert.equal(usageObj.usage.total_tokens, 30)
  }

  // 4.3 continuation.ts
  {
    const enc = new TextEncoder()
    const initial = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          enc.encode(
            'data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hello"},"finish_reason":null}]}\n\n' +
              'data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
              'data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}\n\n' +
              'data: [DONE]\n\n',
          ),
        )
        c.close()
      },
    })
    const wrapped = wrapContinuationStream(initial, {
      requestBody: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] },
      openNextSegment: async () => null,
    })
    const outText = await new Response(wrapped).text()
    const dataLines = outText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('data:') && l !== 'data: [DONE]')
      .map((l) => JSON.parse(l.slice(5).trim()) as { choices?: unknown[]; usage?: Record<string, number> })
    const usageFrame = dataLines.find((f) => f.usage !== undefined)
    assert.ok(usageFrame !== undefined)
    assert.deepEqual(usageFrame.choices, expectedChoice)
    assert.equal(usageFrame.usage?.total_tokens, 14)
  }

  // 4.4 stream.ts：纯 usage 壳帧经 translateFrame / createFrameTranslator / normalizeFrame 均补齐占位 choice，错误帧绝不误吞
  {
    const rawUsageShell = JSON.stringify({
      id: 'chatcmpl-u1',
      object: 'chat.completion.chunk',
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
    })

    // 单帧 translateFrame
    const translated = translateFrame(rawUsageShell)
    const parsedSingle = JSON.parse(translated.slice(6).trim()) as { choices: unknown[]; usage: Record<string, number> }
    assert.deepEqual(parsedSingle.choices, expectedChoice)
    assert.equal(parsedSingle.usage.total_tokens, 125)

    // 有状态转换器（干净首帧之后跟尾部纯 usage 壳帧）
    const translator = createFrameTranslator()
    const firstClean = '{"id":"chatcmpl-u1","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}],"usage":null}'
    assert.equal(translator.translate(firstClean), `data: ${firstClean}\n\n`)
    const tailOut = translator.translate(rawUsageShell)
    const parsedTail = JSON.parse(tailOut.slice(6).trim()) as { choices: unknown[]; usage: Record<string, number> }
    assert.deepEqual(parsedTail.choices, expectedChoice)
    assert.equal(parsedTail.usage.prompt_tokens, 100)

    // 规范化后喂给 aggregateSse：正文与 finish_reason 与 usage 全正确
    const agg = aggregateSse(
      `data: ${firstClean}\n\ndata: {"id":"chatcmpl-u1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n${tailOut}data: [DONE]\n\n`,
      { model: 'm', now: 1700000000000 },
    )
    assert.equal(agg.choices[0]?.message.content, 'hi')
    assert.equal(agg.choices[0]?.finish_reason, 'stop')
    assert.deepEqual(agg.usage, { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 })

    // 反例 1：带 error 的帧（即使同时有 choices: [] 和 usage）绝不改写或吞掉
    const errWithUsage = JSON.stringify({
      error: { message: 'rate limit', type: 'upstream_error' },
      choices: [],
      usage: { prompt_tokens: 1 },
    })
    assert.equal(normalizeEmptyChoicesUsageFrame(errWithUsage), errWithUsage)
    assert.equal(translateFrame(errWithUsage), `data: ${errWithUsage}\n\n`)

    // 反例 2：带业务错误码的帧绝不改写
    const bizErr = JSON.stringify({ code: 6004, msg: 'busy', choices: [], usage: { prompt_tokens: 0 } })
    assert.equal(normalizeEmptyChoicesUsageFrame(bizErr), bizErr)

    // 反例 3：usage 为 null 或无 usage 的 choices: [] 不改写
    const nullUsage = JSON.stringify({ id: 'x', choices: [], usage: null })
    assert.equal(normalizeEmptyChoicesUsageFrame(nullUsage), nullUsage)

    // 对象级 normalizeFrame 同步一致
    const objFrame: Record<string, unknown> = { choices: [], usage: { prompt_tokens: 3 } }
    normalizeFrame(objFrame)
    assert.deepEqual(objFrame.choices, expectedChoice)
  }
})

// ─────────────────────────── 5. models.ts & buddy.ts ───────────────────────────

test('models：移除 hy3 静态元数据，过滤媒体与非对话模型，丢弃 -x 但保留 -sg', () => {
  // hy3 / hy3-x 静态推理档位已彻底移除
  assert.deepEqual(resolveReasoning('hy3', undefined), {})
  assert.deepEqual(resolveReasoning('hy3-x', undefined), {})

  // MEDIA_TAGS 完整覆盖 6 类媒体/语音标签
  for (const tag of [
    'text-to-image',
    'image-to-image',
    'text-to-video',
    'image-to-video',
    'text-to-speech',
    'speech-to-text',
  ]) {
    assert.equal(MEDIA_TAGS.has(tag), true, `MEDIA_TAGS 缺少 ${tag}`)
  }

  const catalog = extractModels({
    data: {
      models: [
        // 应保留的对话模型（含 -sg 变体）
        { id: 'deepseek-v4.1-flash', name: 'DS Flash', credits: 'x0.00' },
        { id: 'deepseek-v4.1-flash-sg', name: 'DS Flash SG', credits: 'x0.00' },
        { id: 'glm-5.3', name: 'GLM 5.3', credits: 'x0.21' },
        // 应丢弃的 -x 变体
        { id: 'hy4-preview-x', name: 'HY4 X' },
        { id: 'glm-5.3-x', name: 'GLM X' },
        // 精确黑名单
        { id: 'wb-lite', name: 'WB Lite' },
        { id: 'hy-image-3.5', name: 'HY Image' },
        { id: 'kling-video-v3', name: 'Kling Video' },
        // 前缀黑名单
        { id: 'codewise-v2', name: 'Codewise' },
        { id: 'completion-fast', name: 'Completion' },
        { id: 'default-model', name: 'Default' },
        // 后缀黑名单
        { id: 'hunyuan-image-alpha', name: 'Img Alpha' },
        { id: 'hunyuan-image-alpha-edit', name: 'Img Edit' },
        { id: 'qwen-taco-completion', name: 'Taco' },
        // 媒体标签过滤
        { id: 'custom-img', tags: ['text-to-image'] },
        { id: 'custom-i2i', tags: ['image-to-image'] },
        { id: 'custom-t2v', capabilities: ['text-to-video'] },
        { id: 'custom-i2v', modalities: ['image-to-video'] },
        { id: 'custom-tts', type: 'text-to-speech' },
        { id: 'custom-stt', category: 'speech-to-text' },
      ],
    },
  })

  assert.deepEqual(
    catalog.map((m) => m.id),
    ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg', 'glm-5.3'],
  )
  // -sg 变体自动继承基础模型快照档位（含 medium 与 xhigh，不含 max）
  assert.deepEqual(catalog[1]?.reasoningEfforts, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(isNonChatModel('deepseek-v4.1-flash-sg'), false)
  assert.equal(isNonChatModel('deepseek-v4.1-flash-x'), true)
})

test('buddy：国际版 /v3/config 缓存免费集合并实现 deepseek-v4.1-flash ↔ -sg 实时自适应', async () => {
  const origFetch = globalThis.fetch
  const intlCred: ProviderCredential = {
    provider: 'workbuddy',
    uid: 'workbuddy:u-intl',
    accessToken: 'tok-intl',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3600_000,
    nickname: 'intl',
    extras: { realm: 'global', domain: 'www.workbuddy.ai', enterpriseId: '' },
  }
  const cnCred: ProviderCredential = {
    provider: 'buddy',
    uid: 'u-cn',
    accessToken: 'tok-cn',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3600_000,
    nickname: 'cn',
    extras: { realm: 'cn', domain: 'www.codebuddy.cn', enterpriseId: '' },
  }

  try {
    resetCatalogSnapshot()

    // 尚未拉取目录时原样返回
    assert.equal(resolveIntlAdaptiveModel('deepseek-v4.1-flash'), 'deepseek-v4.1-flash')
    assert.equal(getConfirmedCatalogFreeModels('workbuddy').size, 0)
    assert.equal(getConfirmedCatalogFreeModels('other-provider').size, 0)

    // 1) 模拟国际版实时目录只含 deepseek-v4.1-flash-sg（无原版）与一个付费模型
    let capturedChatModel = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/v3/config')) {
        return new Response(
          JSON.stringify({
            data: {
              models: [
                { id: 'deepseek-v4.1-flash-sg', name: 'DS Flash SG', credits: 'x0.00' },
                { id: 'hy4-preview-f', name: 'HY4 F', credits: 'x0.00' },
                { id: 'glm-5.3', name: 'GLM 5.3', credits: 'x0.21' },
                { id: 'wb-lite', name: 'Filtered', credits: 'x0.00' },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url.endsWith('/v2/chat/completions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
        capturedChatModel = body.model ?? ''
        return new Response('data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const listed = await workbuddyProvider.listModels(intlCred)
    assert.deepEqual(
      listed.map((m) => m.id),
      ['deepseek-v4.1-flash-sg', 'hy4-preview-f', 'glm-5.3'],
    )

    // 校验实时目录与 x0.00 免费集合缓存（只读副本隔离）
    const freeSet = getConfirmedCatalogFreeModels('workbuddy')
    assert.deepEqual([...freeSet].sort(), ['deepseek-v4.1-flash-sg', 'hy4-preview-f'])
    ;(freeSet as Set<string>).add('hacked-model')
    assert.equal(getConfirmedCatalogFreeModels('workbuddy').has('hacked-model'), false)
    assert.equal(getCachedCatalogModels('workbuddy').has('glm-5.3'), true)

    // 自适应映射：请求原版自动映射为 -sg
    assert.equal(resolveIntlAdaptiveModel('deepseek-v4.1-flash'), 'deepseek-v4.1-flash-sg')
    assert.equal(resolveIntlAdaptiveModel('workbuddy/deepseek-v4.1-flash'), 'workbuddy/deepseek-v4.1-flash-sg')
    assert.equal(resolveIntlAdaptiveModel('glm-5.3'), 'glm-5.3')

    // 国际版 chat 出站自动改写为 -sg，且不修改原请求对象
    const reqBody = { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }
    await workbuddyProvider.chat(intlCred, {
      model: 'deepseek-v4.1-flash',
      body: reqBody,
      signal: new AbortController().signal,
    })
    assert.equal(capturedChatModel, 'deepseek-v4.1-flash-sg')
    assert.equal(reqBody.model, 'deepseek-v4.1-flash', '不得就地修改入参 body')

    // 国内版 chat 不受国际版自适应缓存影响
    await buddyProvider.chat(cnCred, {
      model: 'deepseek-v4.1-flash',
      body: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] },
      signal: new AbortController().signal,
    })
    assert.equal(capturedChatModel, 'deepseek-v4.1-flash')

    // 2) 当国际版实时目录包含原版 deepseek-v4.1-flash（不含 -sg）时：原版直发原版，-sg 反向回落原版
    updateCatalogSnapshot('workbuddy', [
      { id: 'deepseek-v4.1-flash', isFree: true, credits: 'x0.00' },
      { id: 'glm-5.3', isFree: false, credits: 'x0.21' },
    ])
    assert.equal(resolveIntlAdaptiveModel('deepseek-v4.1-flash'), 'deepseek-v4.1-flash')
    assert.equal(resolveIntlAdaptiveModel('deepseek-v4.1-flash-sg'), 'deepseek-v4.1-flash')

    await workbuddyProvider.chat(intlCred, {
      model: 'deepseek-v4.1-flash',
      body: { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] },
      signal: new AbortController().signal,
    })
    assert.equal(capturedChatModel, 'deepseek-v4.1-flash')
  } finally {
    resetCatalogSnapshot()
    globalThis.fetch = origFetch
  }
})
