/**
 * 智能路由（pace/ceiling + 意图路由）+ 每日配额窗口预热 + 可选 OTLP 追踪导出 全面单元测试。
 *
 * 覆盖：
 * 1. 进阶调度策略（pace / ceiling）纯函数、DO pick 持久化重启与双分片同步；
 * 2. 意图路由：零延迟启发式分类、可选小模型（正常 + 超时/异常安全回落 default）、
 *    AES-GCM 密钥加密且绝不回显明文、内存决策环、子密钥白名单防越权、/v1/models 宣告；
 * 3. 每日配额窗口预热：UTC+8 时间匹配与按日幂等去重、max_tokens:1 探针与 X-FLR-Account 锁定、
 *    单号失败不中断、Cron 定时触发与手动立即触发接口；
 * 4. 可选 OTLP/HTTP JSON 导出：标准 v1/traces 结构、Header Token AES-GCM 加密且绝不回显、
 *    严格元数据白名单（uid 仅前 8 位，严禁外泄敏感对话原文）、一键测通与 ctx.waitUntil 异步上报；
 * 5. 共享层纯 Web Standard 静态守卫（无 node:* / Buffer / process.env）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  computeAccountPace,
  computeAccountUsedPct,
  rankAccountsByCeiling,
  rankAccountsByPace,
} from '../src/pool/schedule.js'
import {
  classifyIntentHeuristic,
  clearIntentDecisions,
  listIntentDecisions,
  resetIntentRoutingConfigCache,
  resolveIntentRoute,
} from '../src/gateway/intent-routing.js'
import {
  defaultWindowWarmupConfig,
  defaultWindowWarmupState,
  executeWindowWarmup,
  shouldRunScheduledWarmup,
} from '../src/gateway/window-warmup.js'
import {
  buildOtlpTracePayload,
  resetOtelConfigCache,
  uidPrefixOf,
} from '../src/gateway/otel.js'
import { resetMaxRotateCache } from '../src/gateway/server.js'
import worker, { resetCorsConfigCache, resetProviderCatalogCacheForTest } from '../src/index.js'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(process.cwd(), '.build', `test-smart-routing-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`)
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
  rt.env.API_KEY = 'test-smart-routing-master-key-0123456789'
  rt.env.CREDENTIAL_KEY = 'test-smart-routing-cred-key-abcdefghijklmnopqrstuvwxyz'
  rt.env.UPSTREAM_CHAT_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_BILLING_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_WEB_BASE = 'https://mock-upstream.example'
  resetMaxRotateCache()
  resetCorsConfigCache()
  resetIntentRoutingConfigCache()
  resetOtelConfigCache()
  resetProviderCatalogCacheForTest()
  clearIntentDecisions()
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
      resetIntentRoutingConfigCache()
      resetOtelConfigCache()
      resetProviderCatalogCacheForTest()
      clearIntentDecisions()
      rt.db.close()
      wipe(dbPath)
    },
  }
}

function sseReply(text: string, usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }): Response {
  const body =
    `data: ${JSON.stringify({
      id: 'chatcmpl-test-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'chatcmpl-test-1',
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
// 1. 进阶配额调度策略：pace 与 ceiling
// ═══════════════════════════════════════════════════════════════

test('pace 纯函数：按「剩余额度 ÷ 距过期剩余小时」速率平滑优先消化', () => {
  const now = 1_700_000_000_000
  const hour = 3_600_000

  // acc-soon：10 小时后过期，剩余 100 积分 → 10/h
  const soon = createAccountState({ uid: 'acc-soon', nickname: 'soon', realm: 'cn', provider: 'buddy' })
  soon.credits = 100
  soon.creditsExpiring = 100
  soon.creditsEarliestExpiry = now + 10 * hour

  // acc-urgent-pace：20 小时后过期，剩余 600 积分 → 30/h（速率更紧迫！）
  const urgent = createAccountState({ uid: 'acc-urgent-pace', nickname: 'urgent', realm: 'cn', provider: 'buddy' })
  urgent.credits = 600
  urgent.creditsExpiring = 600
  urgent.creditsEarliestExpiry = now + 20 * hour

  // acc-perm：无临期，仅永久 1000 积分（默认 24h 窗口 → tier=1）
  const perm = createAccountState({ uid: 'acc-perm', nickname: 'perm', realm: 'cn', provider: 'buddy' })
  perm.credits = 1000

  assert.equal(computeAccountPace(urgent, now).pace, 30)
  assert.equal(computeAccountPace(soon, now).pace, 10)
  assert.equal(computeAccountPace(perm, now).tier, 1)

  const ranked = rankAccountsByPace([soon, perm, urgent], now, () => 0, 24)
  assert.deepEqual(
    ranked.map((a) => a.uid),
    ['acc-urgent-pace', 'acc-soon', 'acc-perm'],
  )
})

test('ceiling 纯函数：消耗达上限占比自动降级排后；全池触顶时按余量最多兜底', () => {
  const now = 1_700_000_000_000

  // acc-high：峰值 1000，当前剩 150 → 已消耗 85%（>= 80% 触发降级）
  const high = createAccountState({ uid: 'acc-high', nickname: 'high', realm: 'cn', provider: 'buddy' })
  high.credits = 150
  high.samples = [
    { at: now - 7200_000, credits: 1000 },
    { at: now - 3600_000, credits: 500 },
    { at: now, credits: 150 },
  ]

  // acc-mid：峰值 1000，当前剩 600 → 已消耗 40%（未触顶）
  const mid = createAccountState({ uid: 'acc-mid', nickname: 'mid', realm: 'cn', provider: 'buddy' })
  mid.credits = 600
  mid.samples = [
    { at: now - 3600_000, credits: 1000 },
    { at: now, credits: 600 },
  ]

  // acc-low：峰值 1000，当前剩 900 → 已消耗 10%（未触顶，最低水位）
  const low = createAccountState({ uid: 'acc-low', nickname: 'low', realm: 'cn', provider: 'buddy' })
  low.credits = 900
  low.samples = [
    { at: now - 3600_000, credits: 1000 },
    { at: now, credits: 900 },
  ]

  assert.equal(Math.round(computeAccountUsedPct(high).usedPct), 85)
  assert.equal(Math.round(computeAccountUsedPct(low).usedPct), 10)

  const ranked = rankAccountsByCeiling([high, mid, low], () => 0, 80)
  assert.deepEqual(
    ranked.map((a) => a.uid),
    ['acc-low', 'acc-mid', 'acc-high'],
  )

  // 全池均触顶（85% vs 92%）：仍正常返回候选，且余量更多的 85% 排前面
  const veryHigh = createAccountState({ uid: 'acc-92', nickname: '92', realm: 'cn', provider: 'buddy' })
  veryHigh.credits = 80
  veryHigh.samples = [{ at: now - 3600_000, credits: 1000 }, { at: now, credits: 80 }]
  const fallbackRanked = rankAccountsByCeiling([veryHigh, high], () => 0, 80)
  assert.deepEqual(
    fallbackRanked.map((a) => a.uid),
    ['acc-high', 'acc-92'],
  )
})

test('AccountPoolDO.pick 与 /admin/config/routing：支持 pace/ceiling 持久化与双分片同步，兼容 expiring/ 前缀', async () => {
  const rt = makeFreshRuntime('pace-ceiling-do')
  const { ctx } = makeCtx()
  try {
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const global = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    const now = Date.now()
    const hour = 3_600_000

    const a1 = createAccountState({ uid: 'u-soon-low', nickname: 'soon', realm: 'cn', provider: 'buddy' })
    a1.credits = 100
    a1.creditsExpiring = 100
    a1.creditsEarliestExpiry = now + 5 * hour // pace = 20/h
    a1.samples = [{ at: now - hour, credits: 1000 }, { at: now, credits: 100 }] // used = 90%

    const a2 = createAccountState({ uid: 'u-later-high', nickname: 'later', realm: 'cn', provider: 'buddy' })
    a2.credits = 800
    a2.creditsExpiring = 800
    a2.creditsEarliestExpiry = now + 10 * hour // pace = 80/h
    a2.samples = [{ at: now - hour, credits: 1000 }, { at: now, credits: 800 }] // used = 20%

    await cn.upsertAccount(a1, now)
    await cn.upsertAccount(a2, now)

    // 1. 默认 expiry 策略仍优先选最早过期的 u-soon-low（100% 兼容）
    const pExpiry = await cn.pick({ realm: 'cn', model: 'deepseek-v4.1-flash', exclude: [], now })
    assert.equal(pExpiry?.uid, 'u-soon-low')

    // 2. 通过管理接口切到 pace 并同步到 global 分片
    const resPace = await worker.fetch(
      new Request('http://localhost/admin/config/routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ strategy: 'pace', paceWindowHours: 48 }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(resPace.status, 200)
    const gCfg1 = await global.getRoutingConfig()
    assert.equal(gCfg1.strategy, 'pace')
    assert.equal(gCfg1.paceWindowHours, 48)

    // pace 下 u-later-high (80/h) > u-soon-low (20/h)
    const pPace = await cn.pick({ realm: 'cn', model: 'deepseek-v4.1-flash', exclude: [], now: now + 10_000 })
    assert.equal(pPace?.uid, 'u-later-high')

    // 显式 expiringOnly（expiring/ 前缀）仍优先按到期时刻选 u-soon-low
    const pExpPrefix = await cn.pick({
      realm: 'cn',
      model: 'deepseek-v4.1-flash',
      exclude: [],
      now: now + 20_000,
      expiringOnly: true,
    })
    assert.equal(pExpPrefix?.uid, 'u-soon-low')

    // 3. 切到 ceiling（上限 80%）：u-soon-low 已耗 90% 被降级，选未触顶的 u-later-high
    const resCeil = await worker.fetch(
      new Request('http://localhost/admin/config/routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ strategy: 'ceiling', ceilingPct: 80 }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(resCeil.status, 200)
    assert.equal((await global.getRoutingConfig()).strategy, 'ceiling')
    assert.equal((await global.getRoutingConfig()).ceilingPct, 80)

    const pCeil = await cn.pick({ realm: 'cn', model: 'deepseek-v4.1-flash', exclude: [], now: now + 30_000 })
    assert.equal(pCeil?.uid, 'u-later-high')
  } finally {
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 2. 意图路由（Intent Routing）
// ═══════════════════════════════════════════════════════════════

test('意图路由启发式规则分类器：精准识别 simple / coding / reasoning / default', () => {
  assert.equal(
    classifyIntentHeuristic({ messages: [{ role: 'user', content: '你好' }] }).intent,
    'simple',
  )
  assert.equal(
    classifyIntentHeuristic({ messages: [{ role: 'user', content: '翻译成英文：今天天气很好' }] }).intent,
    'simple',
  )
  assert.equal(
    classifyIntentHeuristic({
      messages: [{ role: 'user', content: '请修复这个 TypeScript 函数报错：\n```ts\nfunction add(a: number) { return a }\n```' }],
    }).intent,
    'coding',
  )
  assert.equal(
    classifyIntentHeuristic({
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      messages: [{ role: 'user', content: '请检查仓库目录并分析配置' }],
    }).intent,
    'coding',
  )
  assert.equal(
    classifyIntentHeuristic({
      messages: [{ role: 'user', content: '请用数学证明逐步推导该动态规划算法的时间复杂度与空间复杂度权衡' }],
    }).intent,
    'reasoning',
  )
  assert.equal(
    classifyIntentHeuristic({ messages: [] }).intent,
    'default',
  )
})

test('意图路由：AES-GCM 加密分类小模型 API Key（绝不回显明文）+ 小模型分类正常与超时安全回落 default', async () => {
  const rt = makeFreshRuntime('intent-llm')
  const { ctx } = makeCtx()
  const origFetch = globalThis.fetch

  try {
    // 1. 未配 CREDENTIAL_KEY 时提交明文 API Key 必须 fail-closed 拒绝
    const savedKey = rt.env.CREDENTIAL_KEY
    rt.env.CREDENTIAL_KEY = ''
    const denyRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          virtualModel: 'intent/auto',
          routes: {
            simple: 'buddy/glm-5.3-flash',
            coding: 'buddy/deepseek-v4.1-flash',
            reasoning: 'buddy/deepseek-r1',
            default: 'buddy/deepseek-v4.1-flash',
          },
          classifier: {
            enabled: true,
            endpoint: 'https://classifier.example/v1',
            model: 'mini-cls',
            timeoutMs: 600,
            apiKey: 'sk-super-secret-classifier-token-9999',
          },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(denyRes.status, 500)
    rt.env.CREDENTIAL_KEY = savedKey

    // 2. 配置好 CREDENTIAL_KEY 后保存：响应与落库绝不含明文，且同步双分片
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          virtualModel: 'intent/auto',
          routes: {
            simple: 'buddy/glm-5.3-flash',
            coding: 'buddy/deepseek-v4.1-flash',
            reasoning: 'buddy/deepseek-r1',
            default: 'buddy/fallback-default-model',
          },
          classifier: {
            enabled: true,
            endpoint: 'https://classifier.example/v1',
            model: 'mini-cls',
            timeoutMs: 400,
            apiKey: 'sk-super-secret-classifier-token-9999',
          },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)
    const saveText = await saveRes.text()
    assert.equal(saveText.includes('sk-super-secret-classifier-token-9999'), false, '响应绝不能回显明文 API Key')
    assert.equal(saveText.includes('apiKeyEncrypted'), false, '响应绝不能泄露密文字段')
    const saveJson = JSON.parse(saveText) as { config: { classifier: { hasApiKey: boolean } } }
    assert.equal(saveJson.config.classifier.hasApiKey, true)

    // 确认落库为 AES-GCM 密文且双分片同步
    const cnStored = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getIntentRoutingConfig()
    const glStored = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).getIntentRoutingConfig()
    assert.ok(cnStored.classifier.apiKeyEncrypted && cnStored.classifier.apiKeyEncrypted.includes('"v":1'))
    assert.equal(cnStored.classifier.apiKeyEncrypted.includes('sk-super-secret'), false)
    assert.equal(glStored.classifier.apiKeyEncrypted, cnStored.classifier.apiKeyEncrypted)

    // 3. 分类小模型正常返回 `reasoning`，并验证携带了解密后的 Authorization Bearer 头
    let seenAuth = ''
    let seenUrl = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const hdrs = new Headers(init?.headers)
      seenAuth = hdrs.get('authorization') ?? ''
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'reasoning' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const okRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '分析这个系统架构权衡' }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(okRoute && !('error' in okRoute))
    assert.equal(seenUrl, 'https://classifier.example/v1/chat/completions')
    assert.equal(seenAuth, 'Bearer sk-super-secret-classifier-token-9999')
    assert.equal(okRoute.intent, 'reasoning')
    assert.equal(okRoute.classifier, 'llm')
    assert.equal(okRoute.targetModel, 'buddy/deepseek-r1')

    // 4. 分类小模型超时/异常 ⇒ 安全回落 default（不抛错、不阻断）
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('The operation was aborted')
          e.name = 'TimeoutError'
          reject(e)
        })
      })
    }) as typeof fetch

    const fallbackRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '写一段 Go 代码' }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(fallbackRoute && !('error' in fallbackRoute))
    assert.equal(fallbackRoute.intent, 'default')
    assert.equal(fallbackRoute.classifier, 'fallback')
    assert.equal(fallbackRoute.targetModel, 'buddy/fallback-default-model')
    assert.match(fallbackRoute.reason, /classifier_timeout->default/)

    // 5. 决策追踪接口不包含对话原文，且支持清空
    const decRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing/decisions', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(decRes.status, 200)
    const decText = await decRes.text()
    assert.equal(decText.includes('系统架构权衡'), false, '决策日志绝不得包含对话原文')
    assert.equal(decText.includes('Go 代码'), false)
    const decJson = JSON.parse(decText) as { decisions: Array<{ intent: string }> }
    assert.equal(decJson.decisions.length, 2)

    const clearRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing/decisions/clear', {
        method: 'POST',
        headers: rt.authHeaders,
        body: '{}',
      }),
      rt.env,
      ctx,
    )
    assert.equal(clearRes.status, 200)
    assert.equal(listIntentDecisions().length, 0)
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

test('意图路由端到端：/v1/chat/completions 分流 + 响应头 + 受限子密钥防越权 + /v1/models 暴露', async () => {
  const rt = makeFreshRuntime('intent-e2e')
  const { ctx, flush } = makeCtx()
  const origFetch = globalThis.fetch

  try {
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    const acc = createAccountState({ uid: 'buddy-acct-123456', nickname: 'b1', realm: 'cn', provider: 'buddy' })
    acc.credits = 500
    await cn.upsertAccount(acc, now)
    await cn.putCredential(
      acc.uid,
      {
        uid: acc.uid,
        provider: 'buddy',
        nickname: 'b1',
        accessToken: 'mock-access-token',
        refreshToken: 'mock-refresh-token',
        expiresAt: now + 3_600_000,
        extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
      },
      now,
    )

    // 保存启用的意图路由配置（启发式零延迟模式）
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          virtualModel: 'intent/auto',
          routes: {
            simple: 'buddy/glm-5.3-flash',
            coding: 'buddy/deepseek-v4.1-flash',
            reasoning: 'buddy/pro-secret-model',
            default: 'buddy/glm-5.3-flash',
          },
          classifier: { enabled: false, endpoint: '', model: '', timeoutMs: 2500 },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)

    const upstreamModels: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v2/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
              { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/v2/chat/completions')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
        upstreamModels.push(parsed.model ?? '')
        return sseReply('意图分流成功')
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    // 1. /v1/models 应暴露 intent/auto
    const modelsRes = await worker.fetch(
      new Request('http://localhost/v1/models', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(modelsRes.status, 200)
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> }
    assert.ok(modelsJson.data.some((m) => m.id === 'intent/auto'), '/v1/models 应列出已启用的意图虚拟模型')

    // 2. 编码请求打 intent/auto → 自动路由到 buddy/deepseek-v4.1-flash
    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '请修复这段 TypeScript 代码报错：```ts\nconst x: number = "a"\n```' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(chatRes.status, 200)
    assert.equal(chatRes.headers.get('x-flr-intent'), 'coding')
    assert.equal(chatRes.headers.get('x-flr-intent-model'), 'buddy/deepseek-v4.1-flash')
    assert.deepEqual(upstreamModels, ['deepseek-v4.1-flash'])
    await flush()

    // 3. 创建仅授权 buddy/glm-5.3-flash 的受限子密钥，验证无法借 intent/auto 越权调用 buddy/pro-secret-model
    const keyCreateRes = await worker.fetch(
      new Request('http://localhost/admin/apikeys', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          name: 'restricted-key',
          limits: { models: ['buddy/glm-5.3-flash'] },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(keyCreateRes.status, 200)
    const { key: subkey } = (await keyCreateRes.json()) as { key: string }

    const deniedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${subkey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '请用数学证明逐步推导时间复杂度与架构设计权衡' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(deniedRes.status, 403, '受限子密钥借意图路由命中未授权模型必须被 403 拦截')
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 3. 每日配额窗口预热（window-warmup）
// ═══════════════════════════════════════════════════════════════

test('window-warmup：UTC+8 时间匹配与按日幂等去重纯函数判据', () => {
  const cfg = { ...defaultWindowWarmupConfig(), enabled: true, scheduleTime: '08:00' }
  const empty = defaultWindowWarmupState()

  // 2026-10-20 08:05 UTC+8 = 2026-10-20T00:05:00Z
  const t0800 = Date.parse('2026-10-20T00:05:00Z')
  // 2026-10-20 09:05 UTC+8 = 2026-10-20T01:05:00Z
  const t0900 = Date.parse('2026-10-20T01:05:00Z')
  // 次日 2026-10-21 08:05 UTC+8
  const nextDay0800 = Date.parse('2026-10-21T00:05:00Z')

  assert.equal(shouldRunScheduledWarmup({ ...cfg, enabled: false }, empty, t0800), false, '默认关闭不触发')
  assert.equal(shouldRunScheduledWarmup(cfg, empty, t0900), false, '非目标小时不触发')
  assert.equal(shouldRunScheduledWarmup(cfg, empty, t0800), true, '命中目标小时且当日未跑应触发')

  const ranToday = { ...empty, lastRunDay: '2026-10-20', lastRunAt: t0800 }
  assert.equal(shouldRunScheduledWarmup(cfg, ranToday, t0800 + 60_000), false, '同日已跑必须幂等去重跳过')
  assert.equal(shouldRunScheduledWarmup(cfg, ranToday, nextDay0800), true, '次日同一时点应再次触发')
})

test('window-warmup：max_tokens:1 探针、X-FLR-Account 精确锁定、单号失败容错、双分片配置与手动触发接口', async () => {
  const rt = makeFreshRuntime('warmup-e2e')
  const { ctx } = makeCtx()

  try {
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const global = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    const now = Date.parse('2026-10-20T00:10:00Z') // 北京时间 08:10

    const u1 = createAccountState({ uid: 'warm-u1-aaaa', nickname: 'u1', realm: 'cn', provider: 'buddy' })
    const u2 = createAccountState({ uid: 'warm-u2-bbbb', nickname: 'u2', realm: 'cn', provider: 'buddy' })
    const uDisabled = createAccountState({ uid: 'warm-u3-cccc', nickname: 'u3', realm: 'cn', provider: 'buddy' })
    uDisabled.disabled = true
    await cn.upsertAccount(u1, now)
    await cn.upsertAccount(u2, now)
    await cn.upsertAccount(uDisabled, now)

    // 保存配置并校验双分片同步
    const cfgRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          scheduleTime: '08:00',
          providers: ['buddy'],
          model: 'deepseek-v4.1-flash',
          maxAccounts: 10,
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(cfgRes.status, 200)
    assert.equal((await global.getWindowWarmupConfig()).scheduleTime, '08:00')
    assert.equal((await global.getWindowWarmupConfig()).enabled, true)

    // 注入 mock invokeChat：验证探针携带 max_tokens:1 与 X-FLR-Account，且 u2 失败不阻断 u1
    const seen: Array<{ uid: string; maxTokens: number; model: string }> = []
    const cfg = await cn.getWindowWarmupConfig()
    const st0 = await cn.getWindowWarmupState()

    const firstRun = await executeWindowWarmup({
      env: rt.env,
      config: cfg,
      state: st0,
      now,
      trigger: 'cron',
      force: false,
      invokeChat: async (req) => {
        const uid = req.headers.get('x-flr-account') ?? ''
        const body = (await req.json()) as { max_tokens?: number; model?: string }
        seen.push({ uid, maxTokens: body.max_tokens ?? 0, model: body.model ?? '' })
        if (uid === 'warm-u2-bbbb') {
          return { response: new Response('upstream 429', { status: 429 }) }
        }
        return { response: new Response(JSON.stringify({ id: 'ok' }), { status: 200 }) }
      },
    })

    assert.equal(firstRun.summary.total, 2, '停用账号不参与预热')
    assert.equal(firstRun.summary.succeeded, 1)
    assert.equal(firstRun.summary.failed, 1)
    assert.ok(seen.every((s) => s.maxTokens === 1), '预热探针必须严格使用 max_tokens: 1')
    assert.ok(seen.every((s) => s.model === 'buddy/deepseek-v4.1-flash'))

    // 同日非 force 重跑：u1 已预热应被幂等跳过，仅补跑失败的 u2
    seen.length = 0
    const secondRun = await executeWindowWarmup({
      env: rt.env,
      config: cfg,
      state: firstRun.state,
      now: now + 30_000,
      trigger: 'cron',
      force: false,
      invokeChat: async (req) => {
        const uid = req.headers.get('x-flr-account') ?? ''
        const body = (await req.json()) as { max_tokens?: number; model?: string }
        seen.push({ uid, maxTokens: body.max_tokens ?? 0, model: body.model ?? '' })
        return { response: new Response(JSON.stringify({ id: 'ok' }), { status: 200 }) }
      },
    })
    assert.equal(secondRun.summary.skipped, 1)
    assert.deepEqual(seen.map((s) => s.uid), ['warm-u2-bbbb'])

    // 手动触发接口（force=true）即使今日已跑也可立刻执行
    const origFetch = globalThis.fetch
    await cn.putCredential(
      u1.uid,
      {
        uid: u1.uid,
        provider: 'buddy',
        nickname: 'u1',
        accessToken: 'tok-u1',
        refreshToken: 'ref-u1',
        expiresAt: now + 3_600_000,
        extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
      },
      now,
    )
    await cn.putCredential(
      u2.uid,
      {
        uid: u2.uid,
        provider: 'buddy',
        nickname: 'u2',
        accessToken: 'tok-u2',
        refreshToken: 'ref-u2',
        expiresAt: now + 3_600_000,
        extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
      },
      now,
    )
    let manualHits = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v2/chat/completions')) {
        manualHits += 1
        const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }
        assert.equal(body.max_tokens, 1)
        return sseReply('ok')
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch
    try {
      const manualRes = await worker.fetch(
        new Request('http://localhost/admin/window-warmup/run', {
          method: 'POST',
          headers: rt.authHeaders,
          body: JSON.stringify({ force: true }),
        }),
        rt.env,
        ctx,
      )
      assert.equal(manualRes.status, 200)
      const manualJson = (await manualRes.json()) as { summary: { succeeded: number; trigger: string } }
      assert.equal(manualJson.summary.trigger, 'manual')
      assert.equal(manualJson.summary.succeeded, 2)
      assert.equal(manualHits, 2)
    } finally {
      globalThis.fetch = origFetch
    }
  } finally {
    rt.cleanup()
  }
})

test('window-warmup：整点 worker.scheduled 在目标 UTC+8 时点自动触发，同日重入幂等去重', async () => {
  const rt = makeFreshRuntime('warmup-cron')
  const { ctx } = makeCtx()
  const origFetch = globalThis.fetch
  const origDateNow = Date.now

  try {
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    // 固定当前时间为 2026-10-20 08:02 UTC+8（非 01/09/21 签到时点，专门验证预热能独立准点触发）
    const fakeNow = Date.parse('2026-10-20T00:02:00Z')
    Date.now = () => fakeNow

    const u1 = createAccountState({ uid: 'cron-warm-u1', nickname: 'cw1', realm: 'cn', provider: 'buddy' })
    await cn.upsertAccount(u1, fakeNow)
    await cn.putCredential(
      u1.uid,
      {
        uid: u1.uid,
        provider: 'buddy',
        nickname: 'cw1',
        accessToken: 'tok-cw1',
        refreshToken: 'ref-cw1',
        expiresAt: fakeNow + 10 * 3_600_000, // 远未过期，不触发续期
        extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
      },
      fakeNow,
    )

    // 关闭 autoRefreshCredential 和 autoTaskCron，只验证 window-warmup 独立运行
    await cn.setRoutingConfig({ autoRefreshCredential: false, autoTaskCron: false })

    let chatProbeCount = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v2/chat/completions')) {
        chatProbeCount += 1
        const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }
        assert.equal(body.max_tokens, 1)
        return sseReply('ok')
      }
      // 余额刷新静默返回 404 不影响预热
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    // 1. 默认关闭时 Cron 不发任何预热探针
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, rt.env)
    assert.equal(chatProbeCount, 0, 'window-warmup 默认关闭时 Cron 不得发起探针')

    // 2. 开启每日 08:00 预热
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          scheduleTime: '08:00',
          providers: ['buddy'],
          model: 'deepseek-v4.1-flash',
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)

    // 首次到点触发 1 次
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, rt.env)
    assert.equal(chatProbeCount, 1)
    const state1 = await cn.getWindowWarmupState()
    assert.equal(state1.lastRunDay, '2026-10-20')
    assert.equal(state1.lastTrigger, 'cron')
    assert.equal(state1.lastSummary?.succeeded, 1)

    // 同日同一小时再次触发 Cron ⇒ 严格按日幂等去重，不再发探针
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow + 60_000 } as ScheduledController, rt.env)
    assert.equal(chatProbeCount, 1, '同日重复 Cron 必须幂等跳过')
  } finally {
    Date.now = origDateNow
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 4. 可选 OTLP/HTTP JSON 追踪导出（otel）
// ═══════════════════════════════════════════════════════════════

test('OTLP 纯函数：标准 v1/traces JSON 结构 + uid 仅前 8 位前缀 + 严格元数据白名单', () => {
  assert.equal(uidPrefixOf('abcdef1234567890'), 'abcdef12')
  assert.equal(uidPrefixOf(''), '')

  const payload = buildOtlpTracePayload(
    {
      model: 'buddy/deepseek-v4.1-flash',
      provider: 'buddy',
      uid: 'uid-secret-full-identifier-99999',
      inputTokens: 120,
      outputTokens: 45,
      latencyMs: 321,
      status: 200,
      toolCount: 3,
      stream: true,
      intent: 'coding',
      startTimeMs: 1_700_000_000_000,
      endTimeMs: 1_700_000_000_321,
    },
    { serviceName: 'flr-prod' },
    { traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef' },
  )

  const jsonText = JSON.stringify(payload)
  assert.equal(jsonText.includes('uid-secret-full-identifier-99999'), false, '绝不能把完整 uid 外泄到 OTLP')
  assert.ok(jsonText.includes('"uid-secr"'), '只应上报 uid 前 8 位前缀')
  assert.ok(jsonText.includes('"startTimeUnixNano":"1700000000000000000"'))
  assert.ok(jsonText.includes('"endTimeUnixNano":"1700000000321000000"'))

  const rs = (payload.resourceSpans as Array<Record<string, unknown>>)[0]!
  const ss = (rs.scopeSpans as Array<Record<string, unknown>>)[0]!
  const span = (ss.spans as Array<Record<string, unknown>>)[0]!
  const attrs = span.attributes as Array<{ key: string; value: Record<string, unknown> }>
  const byKey = new Map(attrs.map((a) => [a.key, a.value]))

  assert.deepEqual(byKey.get('flr.model'), { stringValue: 'buddy/deepseek-v4.1-flash' })
  assert.deepEqual(byKey.get('flr.provider'), { stringValue: 'buddy' })
  assert.deepEqual(byKey.get('flr.account.uid_prefix'), { stringValue: 'uid-secr' })
  assert.deepEqual(byKey.get('gen_ai.usage.input_tokens'), { intValue: '120' })
  assert.deepEqual(byKey.get('gen_ai.usage.output_tokens'), { intValue: '45' })
  assert.deepEqual(byKey.get('flr.latency_ms'), { intValue: '321' })
  assert.deepEqual(byKey.get('http.response.status_code'), { intValue: '200' })
  assert.deepEqual(byKey.get('flr.tool_count'), { intValue: '3' })
  assert.deepEqual(byKey.get('flr.intent'), { stringValue: 'coding' })
})

test('OTLP 端到端：AES-GCM 加密 Header Token、一键测通、ctx.waitUntil 异步上报且严禁外泄敏感对话原文', async () => {
  const rt = makeFreshRuntime('otel-e2e')
  const { ctx, flush } = makeCtx()
  const origFetch = globalThis.fetch

  try {
    // 1. 未配 CREDENTIAL_KEY 时提交明文 Token 拒绝落库
    const savedCredKey = rt.env.CREDENTIAL_KEY
    rt.env.CREDENTIAL_KEY = ''
    const denyRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          endpoint: 'https://otel-collector.example/v1/traces',
          token: 'otel-top-secret-token-7777',
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(denyRes.status, 500)
    rt.env.CREDENTIAL_KEY = savedCredKey

    // 2. 正常保存：Token 加密落库、绝不回显明文、双分片同步
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/otel', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          endpoint: 'https://otel-collector.example/v1/traces',
          serviceName: 'flr-otel-test',
          headerName: 'Authorization',
          headerPrefix: 'Bearer ',
          token: 'otel-top-secret-token-7777',
          sampleRate: 1,
          timeoutMs: 3000,
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)
    const saveText = await saveRes.text()
    assert.equal(saveText.includes('otel-top-secret-token-7777'), false, '绝不回显明文 OTLP Token')
    assert.equal(saveText.includes('tokenEncrypted'), false)
    assert.equal((JSON.parse(saveText) as { config: { hasToken: boolean } }).config.hasToken, true)

    const cnOtel = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getOtelConfig()
    const glOtel = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).getOtelConfig()
    assert.ok(cnOtel.tokenEncrypted && cnOtel.tokenEncrypted.includes('"v":1'))
    assert.equal(cnOtel.tokenEncrypted.includes('otel-top-secret'), false)
    assert.equal(glOtel.tokenEncrypted, cnOtel.tokenEncrypted)

    // 3. 拦截 fetch：验证一键测通 + 真实对话后异步上报
    const otelRequests: Array<{ url: string; auth: string; body: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === 'https://otel-collector.example/v1/traces') {
        const hdrs = new Headers(init?.headers)
        otelRequests.push({
          url,
          auth: hdrs.get('authorization') ?? '',
          body: String(init?.body ?? ''),
        })
        return new Response(JSON.stringify({ partialSuccess: {} }), { status: 200 })
      }
      if (url.includes('/v2/chat/completions')) {
        return sseReply('安全回复内容-SECRET_ANSWER_XYZ')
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
    assert.equal(otelRequests.length, 1)
    assert.equal(otelRequests[0]?.auth, 'Bearer otel-top-secret-token-7777')
    assert.ok(otelRequests[0]?.body.includes('flr.otel.connectivity_test'))

    // 4. 发起真实对话并校验 ctx.waitUntil 异步导出元数据（不含敏感原文与完整 uid）
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    const acc = createAccountState({ uid: 'acct-full-sensitive-id-001', nickname: 'a1', realm: 'cn', provider: 'buddy' })
    acc.credits = 200
    await cn.upsertAccount(acc, now)
    await cn.putCredential(
      acc.uid,
      {
        uid: acc.uid,
        provider: 'buddy',
        nickname: 'a1',
        accessToken: 'mock-tok',
        refreshToken: 'mock-ref',
        expiresAt: now + 3_600_000,
        extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
      },
      now,
    )

    otelRequests.length = 0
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

    assert.equal(otelRequests.length, 1, '对话完成后应经 ctx.waitUntil 异步导出 1 条 OTLP span')
    const exported = otelRequests[0]!.body
    assert.equal(exported.includes('SECRET_PROMPT_987654'), false, '严禁把敏感用户对话原文外泄到 OTLP')
    assert.equal(exported.includes('SECRET_ANSWER_XYZ'), false, '严禁把助手回复原文外泄到 OTLP')
    assert.equal(exported.includes('acct-full-sensitive-id-001'), false, '严禁外泄完整 uid')
    assert.ok(exported.includes('"acct-ful"'), '应仅携带 8 位 uid 前缀')
    assert.ok(exported.includes('"flr.tool_count"'))
    assert.ok(exported.includes('"intValue":"2"'), '应准确统计请求 tools 数量 = 2')
    assert.ok(exported.includes('"gen_ai.usage.input_tokens"'))
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 5. 共享层纯 Web Standard 静态红线检查
// ═══════════════════════════════════════════════════════════════

test('共享层新模块严格纯 Web Standard：禁止 node:* / Buffer / process.env', () => {
  const sharedFiles = [
    'src/pool/schedule.ts',
    'src/gateway/intent-routing.ts',
    'src/gateway/window-warmup.ts',
    'src/gateway/otel.ts',
  ]
  for (const rel of sharedFiles) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.equal(/from\s+['"]node:/.test(src), false, `${rel} 不得依赖 node:*`)
    assert.equal(/\bBuffer\b/.test(src), false, `${rel} 不得使用 Buffer`)
    assert.equal(/\bprocess\.env\b/.test(src), false, `${rel} 不得使用 process.env`)
  }
})
