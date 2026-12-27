/**
 * 每日配额窗口预热（`window-warmup`）独立单测。
 *
 * 覆盖核心契约：
 * 1. 严格默认 `off`（Fail-Safe）：默认关闭与未配置目标时零外发请求；
 * 2. 北京时间（UTC+8）整点触发与自然日幂等去重（含手动与定时协作、跨午夜）；
 * 3. 全面适配 #7 账号健康与风控状态机（跳过停用、待重登、吊销、冷却、熔断、降权、11140 受限、
 *    续期退避 `refreshBackoffUntil`、签到风控锁定 `checkinBlockedUntil`、目标模型冷却及分片级 WAF/波次暂停门禁）；
 * 4. 串行锁定 `X-FLR-Account` 发送 `max_tokens: 1` 探针，带明确单次超时与失败静默隔离，不阻断后续账号或 Cron；
 * 5. 手动触发 `POST /admin/window-warmup/run` 与配置保存同步写入 `cn` + `global` 双分片；
 * 6. 纯 Web Standard 零 `node:*` / `Buffer` / `process.env`。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  DEFAULT_WARMUP_MAX_ACCOUNTS,
  DEFAULT_WARMUP_TIME,
  DEFAULT_WARMUP_TIMEOUT_MS,
  defaultWindowWarmupConfig,
  defaultWindowWarmupState,
  executeWindowWarmup,
  hasWarmupTarget,
  isAccountEligibleForWarmup,
  normalizeWarmupTime,
  pickWarmupModelForProvider,
  resolveWarmupProviderFilter,
  sanitizeWindowWarmupConfig,
  shouldRunScheduledWarmup,
  type WarmupChatInvoker,
} from '../src/gateway/window-warmup.js'
import { resetMaxRotateCache } from '../src/gateway/server.js'
import worker, { resetCorsConfigCache, resetProviderCatalogCacheForTest } from '../src/index.js'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(
    process.cwd(),
    '.build',
    `test-window-warmup-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`,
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
  rt.env.API_KEY = 'test-window-warmup-master-key-0123456789'
  rt.env.CREDENTIAL_KEY = 'test-window-warmup-cred-key-abcdefghijklmnopqrstuvwxyz'
  rt.env.UPSTREAM_CHAT_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_BILLING_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_WEB_BASE = 'https://mock-upstream.example'
  resetMaxRotateCache()
  resetCorsConfigCache()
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
      resetProviderCatalogCacheForTest()
      rt.db.close()
      wipe(dbPath)
    },
  }
}

function sseReply(text: string): Response {
  const body =
    `data: ${JSON.stringify({
      id: 'chatcmpl-warmup-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'chatcmpl-warmup-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    })}\n\n` +
    `data: [DONE]\n\n`
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

async function seedBuddyAccount(
  rt: ReturnType<typeof makeFreshRuntime>,
  realm: 'cn' | 'global',
  uid: string,
  now: number,
  provider: string,
  mutate?: (acc: ReturnType<typeof createAccountState>) => void,
) {
  const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName(realm))
  const acc = createAccountState({ uid, nickname: uid, realm, provider })
  if (mutate) mutate(acc)
  await pool.upsertAccount(acc, now)
  await pool.putCredential(
    uid,
    {
      uid,
      provider,
      nickname: uid,
      accessToken: `tok-${uid}`,
      refreshToken: `ref-${uid}`,
      expiresAt: now + 10 * 3_600_000,
      extras: {
        realm,
        domain: realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn',
      },
    },
    now,
  )
  // putCredential 会清掉 needsRelogin/refreshBackoffUntil 等字段，若单测需要特定异常状态则重新写入
  if (mutate) {
    await pool.upsertAccount(acc, now)
  }
  return acc
}

// ═══════════════════════════════════════════════════════════════
// 1. 纯函数：默认值、配置清洗、目标解析与防双前缀模型选择
// ═══════════════════════════════════════════════════════════════

test('window-warmup 纯函数：默认严格关闭，清洗边界正确且选模型不产生双前缀', () => {
  const def = defaultWindowWarmupConfig()
  assert.equal(def.enabled, false)
  assert.equal(def.scheduleTime, DEFAULT_WARMUP_TIME)
  assert.deepEqual(def.providers, [])
  assert.equal(def.model, '')
  assert.equal(def.maxAccounts, DEFAULT_WARMUP_MAX_ACCOUNTS)
  assert.equal(def.timeoutMs, DEFAULT_WARMUP_TIMEOUT_MS)
  assert.equal(hasWarmupTarget(def), false)

  assert.equal(normalizeWarmupTime('8'), '08:00')
  assert.equal(normalizeWarmupTime('9:05'), '09:05')
  assert.equal(normalizeWarmupTime('25:00'), '08:00')

  const cleaned = sanitizeWindowWarmupConfig({
    enabled: true,
    scheduleTime: '7:30',
    providers: 'buddy, unknown_prov, BUDDY, workbuddy',
    model: 'deepseek-v4.1-flash',
    maxAccounts: 999,
    timeoutMs: 500,
  })
  assert.equal(cleaned.enabled, true)
  assert.equal(cleaned.scheduleTime, '07:30')
  assert.deepEqual(cleaned.providers, ['buddy', 'workbuddy'])
  assert.equal(cleaned.maxAccounts, 50)
  assert.equal(cleaned.timeoutMs, 3_000)

  const clampedHigh = sanitizeWindowWarmupConfig({ timeoutMs: 999_999, maxAccounts: 0 })
  assert.equal(clampedHigh.timeoutMs, 60_000)
  assert.equal(clampedHigh.maxAccounts, 1)

  // 未配置供应商时，仅带已知供应商前缀的模型能推导目标，裸模型名不得盲扫全池
  assert.equal(resolveWarmupProviderFilter([], '').size, 0)
  assert.equal(resolveWarmupProviderFilter([], 'deepseek-v4.1-flash').size, 0)
  assert.deepEqual([...resolveWarmupProviderFilter([], 'buddy/deepseek-v4.1-flash')], ['buddy'])

  // 选模型绝不能拼出 `buddy/buddy/...` 或 `cline/cline/...`
  assert.equal(pickWarmupModelForProvider('buddy', ''), 'buddy/deepseek-v4.1-flash')
  assert.equal(pickWarmupModelForProvider('workbuddy', ''), 'workbuddy/deepseek-v4.1-flash')
  assert.equal(pickWarmupModelForProvider('cline', ''), 'cline/cline-free/minimax-m3.1-flash')
  assert.equal(pickWarmupModelForProvider('buddy', 'deepseek-v4.1-flash'), 'buddy/deepseek-v4.1-flash')
  assert.equal(pickWarmupModelForProvider('buddy', 'workbuddy/fast-model'), 'buddy/fast-model')
  assert.equal(
    pickWarmupModelForProvider('cline', 'cline-free/minimax-m3.1-flash'),
    'cline/cline-free/minimax-m3.1-flash',
  )
})

// ═══════════════════════════════════════════════════════════════
// 2. Fail-Safe：严格默认关闭与无目标零外发
// ═══════════════════════════════════════════════════════════════

test('window-warmup Fail-Safe：默认关闭与未配置目标时拒绝开启/拒绝手动触发且零外发', async () => {
  const rt = makeFreshRuntime('failsafe')
  const { ctx } = makeCtx()
  const origFetch = globalThis.fetch
  const origDateNow = Date.now

  try {
    const fakeNow = Date.parse('2026-10-20T00:05:00Z') // 08:05 UTC+8
    Date.now = () => fakeNow
    await seedBuddyAccount(rt, 'cn', 'fs-u1', fakeNow, 'buddy')

    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await cn.setRoutingConfig({ autoRefreshCredential: false, autoTaskCron: false })

    let chatProbeCount = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/chat/completions')) {
        chatProbeCount += 1
        return sseReply('ok')
      }
      // 余额刷新请求静默返回 404，不影响预热零外发断言
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    // 1. 默认配置下 GET 明确返回 enabled=false，整点 Cron 零外发预热探针
    const getRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(getRes.status, 200)
    const getData = (await getRes.json()) as { config: { enabled: boolean; providers: string[] } }
    assert.equal(getData.config.enabled, false)
    assert.deepEqual(getData.config.providers, [])

    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, rt.env)
    assert.equal(chatProbeCount, 0, '默认关闭时 Cron 必须零外发预热探针')

    // 2. 未配置任何目标却尝试开启 ⇒ 返回 400
    const badEnableRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ enabled: true, providers: [], model: '' }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(badEnableRes.status, 400)

    // 仅给裸模型名（不带供应商前缀）也算未明确目标 ⇒ 400
    const badBareModelRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ enabled: true, providers: [], model: 'deepseek-v4.1-flash' }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(badBareModelRes.status, 400)

    // 3. 未配置目标直接手动触发 ⇒ 返回 400 且零外发
    const badRunRes = await worker.fetch(
      new Request('http://localhost/admin/window-warmup/run', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ force: true }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(badRunRes.status, 400)
    assert.equal(chatProbeCount, 0)

    // 4. 纵深防御：即使直接写入 enabled=true 但 providers=[]，纯函数与执行器也绝不触发
    const noTargetCfg = { ...defaultWindowWarmupConfig(), enabled: true, providers: [], model: '' }
    assert.equal(shouldRunScheduledWarmup(noTargetCfg, defaultWindowWarmupState(), fakeNow), false)
    let invokeCalls = 0
    const res = await executeWindowWarmup({
      env: rt.env,
      config: noTargetCfg,
      state: defaultWindowWarmupState(),
      now: fakeNow,
      trigger: 'cron',
      invokeChat: async () => {
        invokeCalls += 1
        return { response: new Response('{}', { status: 200 }) }
      },
    })
    assert.equal(invokeCalls, 0)
    assert.equal(res.summary.total, 0)
    assert.equal(res.state.lastRunDay, '')
  } finally {
    Date.now = origDateNow
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 3. 适配 #7 状态机：跳过停用/待重登/吊销/冷却/退避/风控锁定/模型冷却/分片门禁
// ═══════════════════════════════════════════════════════════════

test('window-warmup 账号过滤：全面跳过停用、待重登、冷却、#7 退避/风控锁定、模型冷却与分片门禁', async () => {
  const now = Date.parse('2026-10-20T00:05:00Z')
  const future = now + 60 * 60_000

  // 逐条验证纯函数 isAccountEligibleForWarmup
  const mk = (mut?: (a: ReturnType<typeof createAccountState>) => void) => {
    const a = createAccountState({ uid: 'u-check', nickname: 'u', realm: 'cn', provider: 'buddy' })
    if (mut) mut(a)
    return a
  }

  assert.equal(isAccountEligibleForWarmup(mk(), now, 'buddy/deepseek-v4.1-flash').eligible, true)
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.disabled = true }), now).reason, 'disabled')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.needsRelogin = true }), now).reason, 'needs_relogin')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.refreshRevoked = true }), now).reason, 'refresh_revoked')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.until = future; a.coolKind = 'soft' }), now).reason, 'unhealthy_or_cooling')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.until = future; a.coolKind = 'hard' }), now).reason, 'unhealthy_or_cooling')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.breakerUntil = future }), now).reason, 'unhealthy_or_cooling')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.degradeUntil = future }), now).reason, 'unhealthy_or_cooling')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.restrictedUntil = future }), now).reason, 'unhealthy_or_cooling')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.refreshBackoffUntil = future }), now).reason, 'refresh_backoff')
  assert.equal(isAccountEligibleForWarmup(mk((a) => { a.checkinBlockedUntil = future }), now).reason, 'checkin_blocked')

  // 目标模型冷却跳过；其他模型冷却或 auditOnly 不误杀
  const mcBlocked = mk((a) => {
    a.modelCooldowns['deepseek-v4.1-flash'] = {
      until: future,
      resetAt: future,
      reason: '6004',
      hits: 1,
      auditOnly: false,
    }
  })
  assert.equal(isAccountEligibleForWarmup(mcBlocked, now, 'buddy/deepseek-v4.1-flash').reason, 'model_cooldown')
  assert.equal(isAccountEligibleForWarmup(mcBlocked, now, 'buddy/glm-5.3-flash').eligible, true)

  const mcAuditOnly = mk((a) => {
    a.modelCooldowns['deepseek-v4.1-flash'] = {
      until: future,
      resetAt: future,
      reason: 'audit',
      hits: 1,
      auditOnly: true,
    }
  })
  assert.equal(isAccountEligibleForWarmup(mcAuditOnly, now, 'buddy/deepseek-v4.1-flash').eligible, true)

  // 集成验证：池内混合健康号与各类不可用/#7退避/风控锁定号，只探测健康号
  const rt = makeFreshRuntime('filter-accounts')
  try {
    await seedBuddyAccount(rt, 'cn', 'acc-healthy', now, 'buddy')
    await seedBuddyAccount(rt, 'cn', 'acc-disabled', now, 'buddy', (a) => { a.disabled = true })
    await seedBuddyAccount(rt, 'cn', 'acc-relogin', now, 'buddy', (a) => { a.needsRelogin = true })
    await seedBuddyAccount(rt, 'cn', 'acc-softcool', now, 'buddy', (a) => { a.until = future; a.coolKind = 'soft' })
    await seedBuddyAccount(rt, 'cn', 'acc-restricted', now, 'buddy', (a) => { a.restrictedUntil = future })
    await seedBuddyAccount(rt, 'cn', 'acc-backoff', now, 'buddy', (a) => { a.refreshBackoffUntil = future })
    await seedBuddyAccount(rt, 'cn', 'acc-checkin-blk', now, 'buddy', (a) => { a.checkinBlockedUntil = future })
    await seedBuddyAccount(rt, 'cn', 'acc-model-cool', now, 'buddy', (a) => {
      a.modelCooldowns['deepseek-v4.1-flash'] = {
        until: future,
        resetAt: future,
        reason: '6004',
        hits: 1,
        auditOnly: false,
      }
    })
    await seedBuddyAccount(rt, 'global', 'acc-global-ok', now, 'workbuddy')

    const probedUids: string[] = []
    const stubInvoker: WarmupChatInvoker = async (req) => {
      probedUids.push(req.headers.get('x-flr-account') ?? '')
      const body = (await req.json()) as { max_tokens?: number; stream?: boolean }
      assert.equal(body.max_tokens, 1)
      assert.equal(body.stream, false)
      return { response: new Response(JSON.stringify({ ok: true }), { status: 200 }) }
    }

    const cfg = sanitizeWindowWarmupConfig({
      enabled: true,
      providers: ['buddy', 'workbuddy'],
      model: 'deepseek-v4.1-flash',
    })
    const ran = await executeWindowWarmup({
      env: rt.env,
      config: cfg,
      state: defaultWindowWarmupState(),
      now,
      trigger: 'manual',
      force: true,
      invokeChat: stubInvoker,
    })

    assert.deepEqual(probedUids, ['acc-healthy', 'acc-global-ok'])
    assert.equal(ran.summary.total, 2)
    assert.equal(ran.summary.succeeded, 2)
    assert.equal(ran.summary.skipped, 7, '7 个不可用/冷却/退避/风控锁定账号必须计入 skipped')

    // 验证分片级 WAF 门禁激活时整片跳过，不影响另一健康分片
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await cnPool.noteWaf('waf-u1', now)
    await cnPool.noteWaf('waf-u2', now)
    assert.equal(await cnPool.wafGateActive(now), true)

    const probedUnderWaf: string[] = []
    const ranWaf = await executeWindowWarmup({
      env: rt.env,
      config: cfg,
      state: defaultWindowWarmupState(),
      now,
      trigger: 'manual',
      force: true,
      invokeChat: async (req) => {
        probedUnderWaf.push(req.headers.get('x-flr-account') ?? '')
        return { response: new Response('{}', { status: 200 }) }
      },
    })
    assert.deepEqual(probedUnderWaf, ['acc-global-ok'], 'cn 分片触发 WAF 门禁期间必须整片跳过，仅探测 global')
    assert.equal(ranWaf.summary.succeeded, 1)
    assert.equal(ranWaf.summary.skipped, 8)

    // 解除 WAF 后触发 11140 波次暂停（restrictionGateActive），同样整片跳过
    await cnPool.clearWafGate()
    await cnPool.noteRestriction('r-u1', now, 10)
    await cnPool.noteRestriction('r-u2', now, 10)
    assert.equal(await cnPool.restrictionGateActive(now), true)

    const probedUnderRestriction: string[] = []
    const ranRestriction = await executeWindowWarmup({
      env: rt.env,
      config: cfg,
      state: defaultWindowWarmupState(),
      now,
      trigger: 'manual',
      force: true,
      invokeChat: async (req) => {
        probedUnderRestriction.push(req.headers.get('x-flr-account') ?? '')
        return { response: new Response('{}', { status: 200 }) }
      },
    })
    assert.deepEqual(probedUnderRestriction, ['acc-global-ok'], 'cn 分片处于 11140 波次暂停期间必须整片跳过')
    assert.equal(ranRestriction.summary.succeeded, 1)
    assert.equal(ranRestriction.summary.skipped, 8)
  } finally {
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 4. 单次超时、失败静默隔离与严格串行执行
// ═══════════════════════════════════════════════════════════════

test('window-warmup 超时与失败静默隔离：串行探测，单号超时/报错绝不阻断其余账号与后续 Cron', async () => {
  const rt = makeFreshRuntime('timeout-isolation')
  const now = Date.parse('2026-10-20T00:05:00Z')

  try {
    await seedBuddyAccount(rt, 'cn', 'seq-1-timeout', now, 'buddy')
    await seedBuddyAccount(rt, 'cn', 'seq-2-error', now, 'buddy')
    await seedBuddyAccount(rt, 'cn', 'seq-3-ok', now, 'buddy')

    let inflight = 0
    let maxInflight = 0
    let firstSignalAborted = false
    const callOrder: string[] = []

    const invoker: WarmupChatInvoker = async (req) => {
      inflight += 1
      maxInflight = Math.max(maxInflight, inflight)
      const uid = req.headers.get('x-flr-account') ?? ''
      callOrder.push(uid)
      try {
        if (uid === 'seq-1-timeout') {
          return await new Promise((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              firstSignalAborted = true
              reject(new Error('aborted by warmup timeout'))
            })
          })
        }
        if (uid === 'seq-2-error') {
          return { response: new Response('upstream 502 bad gateway', { status: 502 }) }
        }
        return { response: new Response(JSON.stringify({ ok: true }), { status: 200 }) }
      } finally {
        inflight -= 1
      }
    }

    const cfg = sanitizeWindowWarmupConfig({
      enabled: true,
      providers: ['buddy'],
      model: 'deepseek-v4.1-flash',
    })
    const ran = await executeWindowWarmup({
      env: rt.env,
      config: cfg,
      state: defaultWindowWarmupState(),
      now,
      trigger: 'cron',
      timeoutMs: 40,
      invokeChat: invoker,
    })

    assert.equal(maxInflight, 1, '必须严格串行执行，不得并发打爆出站连接')
    assert.equal(callOrder.length, 3)
    assert.equal(firstSignalAborted, true, '超时必须触发 AbortSignal 真正中止上游请求')
    assert.equal(ran.summary.total, 3)
    assert.equal(ran.summary.succeeded, 1)
    assert.equal(ran.summary.failed, 2)

    const r1 = ran.summary.results.find((r) => r.uid === 'seq-1-timeout')
    const r2 = ran.summary.results.find((r) => r.uid === 'seq-2-error')
    const r3 = ran.summary.results.find((r) => r.uid === 'seq-3-ok')
    assert.equal(r1?.ok, false)
    assert.equal(r1?.timedOut, true)
    assert.equal(r2?.ok, false)
    assert.equal(r2?.status, 502)
    assert.equal(r3?.ok, true)
    assert.equal(r3?.status, 200)

    // 只有成功的账号记入 lastWarmupDayByUid，失败号不误记
    assert.equal(ran.state.lastWarmupDayByUid['seq-3-ok'], '2026-10-20')
    assert.equal(ran.state.lastWarmupDayByUid['seq-1-timeout'], undefined)
    assert.equal(ran.state.lastWarmupDayByUid['seq-2-error'], undefined)
  } finally {
    rt.cleanup()
  }
})

test('window-warmup Cron 隔离：预热环节内部抛错绝不阻断其他定时任务（每日任务照常入队）', async () => {
  const rt = makeFreshRuntime('cron-isolation')
  const origFetch = globalThis.fetch
  const origDateNow = Date.now

  try {
    // 2026-10-20 09:00 UTC+8（国内每日任务时点）
    const fakeNow = Date.parse('2026-10-20T01:00:00Z')
    Date.now = () => fakeNow

    await seedBuddyAccount(rt, 'cn', 'iso-u1', fakeNow, 'buddy')
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await cn.setRoutingConfig({ autoRefreshCredential: false, autoTaskCron: true })

    // 注入故障：让 getWindowWarmupConfig 在 Cron 中直接抛错，验证 scheduled 静默隔离并继续派发每日任务
    let warmupChecked = false
    let taskRunnerStarted = false
    const origGet = rt.env.ACCOUNT_POOL.get.bind(rt.env.ACCOUNT_POOL)
    const wrappedEnv = {
      ...rt.env,
      ACCOUNT_POOL: {
        idFromName: rt.env.ACCOUNT_POOL.idFromName.bind(rt.env.ACCOUNT_POOL),
        get(id: DurableObjectId) {
          const stub = origGet(id)
          return new Proxy(stub, {
            get(target, prop, receiver) {
              if (prop === 'getWindowWarmupConfig') {
                return async () => {
                  warmupChecked = true
                  throw new Error('simulated warmup storage failure')
                }
              }
              return Reflect.get(target, prop, receiver)
            },
          })
        },
      },
      TASK_RUNNER: {
        idFromName: rt.env.TASK_RUNNER.idFromName.bind(rt.env.TASK_RUNNER),
        get(id: DurableObjectId) {
          const stub = rt.env.TASK_RUNNER.get(id)
          return new Proxy(stub, {
            get(target, prop, receiver) {
              if (prop === 'start') {
                return async () => {
                  taskRunnerStarted = true
                  return { ok: true, status: 'queued' }
                }
              }
              return Reflect.get(target, prop, receiver)
            },
          })
        },
      },
    } as typeof rt.env

    globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch

    await assert.doesNotReject(async () => {
      await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, wrappedEnv)
    })
    assert.equal(warmupChecked, true, 'Cron 应尝试读取窗口预热配置')
    assert.equal(taskRunnerStarted, true, '窗口预热抛错后，09:00 每日任务仍必须照常入队')
  } finally {
    Date.now = origDateNow
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 5. 自然日（UTC+8）幂等去重 + Cron 调度 + 手动触发与双分片同步
// ═══════════════════════════════════════════════════════════════

test('window-warmup：北京时间自然日幂等去重、手动触发与 cn/global 双分片同步', async () => {
  const rt = makeFreshRuntime('cron-and-dual-shard')
  const { ctx } = makeCtx()
  const origFetch = globalThis.fetch
  const origDateNow = Date.now

  try {
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const globalPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    await cn.setRoutingConfig({ autoRefreshCredential: false, autoTaskCron: false })
    await globalPool.setRoutingConfig({ autoRefreshCredential: false, autoTaskCron: false })

    // 固定在 2026-10-20 07:30 UTC+8（尚未到 08:00）
    let fakeNow = Date.parse('2026-10-19T23:30:00Z')
    Date.now = () => fakeNow

    await seedBuddyAccount(rt, 'cn', 'dual-cn-1', fakeNow, 'buddy')
    await seedBuddyAccount(rt, 'global', 'dual-gl-1', fakeNow, 'workbuddy')

    // 1. 保存配置：校验 cn + global 双分片完全同步
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          scheduleTime: '08:00',
          providers: ['buddy', 'workbuddy'],
          model: 'deepseek-v4.1-flash',
          maxAccounts: 10,
          timeoutMs: 15_000,
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)
    const cnCfg = await cn.getWindowWarmupConfig()
    const glCfg = await globalPool.getWindowWarmupConfig()
    assert.deepEqual(glCfg, cnCfg, '窗口预热配置必须同步写入 cn 与 global 双分片')
    assert.equal(cnCfg.enabled, true)
    assert.equal(cnCfg.timeoutMs, 15_000)

    const upstreamHits: Array<{ url: string; maxTokens?: number }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v2/chat/completions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number }
        upstreamHits.push({ url, maxTokens: body.max_tokens })
        return sseReply('ok')
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    // 2. 07:30 UTC+8 手动仅预热 cn(buddy) ⇒ 同步写双分片 state，且不篡改定时 lastRunDay
    const manualRes = await worker.fetch(
      new Request('http://localhost/admin/window-warmup/run', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ force: true, providers: ['buddy'] }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(manualRes.status, 200)
    const manualJson = (await manualRes.json()) as {
      ok: boolean
      summary: { trigger: string; succeeded: number; total: number }
      state: { lastRunDay: string; lastWarmupDayByUid: Record<string, string> }
    }
    assert.equal(manualJson.ok, true)
    assert.equal(manualJson.summary.trigger, 'manual')
    assert.equal(manualJson.summary.succeeded, 1)
    assert.equal(manualJson.state.lastRunDay, '', '手动触发不应误吞当日定时任务')
    assert.equal(manualJson.state.lastWarmupDayByUid['dual-cn-1'], '2026-10-20')

    const cnStateAfterManual = await cn.getWindowWarmupState()
    const glStateAfterManual = await globalPool.getWindowWarmupState()
    assert.deepEqual(glStateAfterManual, cnStateAfterManual, '手动预热状态必须双分片同步')
    assert.equal(upstreamHits.length, 1)
    assert.equal(upstreamHits[0]?.maxTokens, 1)

    // 3. 时间推进至 08:02 UTC+8，执行整点 Cron：
    //    dual-cn-1 同日已手动预热成功 ⇒ 自动幂等跳过；dual-gl-1 尚未预热 ⇒ 发出探针并双分片落盘
    fakeNow = Date.parse('2026-10-20T00:02:00Z')
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, rt.env)
    assert.equal(upstreamHits.length, 2, 'Cron 应仅补预热当日未成功的 dual-gl-1')

    const cnStateAfterCron = await cn.getWindowWarmupState()
    const glStateAfterCron = await globalPool.getWindowWarmupState()
    assert.equal(cnStateAfterCron.lastRunDay, '2026-10-20')
    assert.equal(cnStateAfterCron.lastTrigger, 'cron')
    assert.equal(cnStateAfterCron.lastSummary?.succeeded, 1)
    assert.equal(cnStateAfterCron.lastSummary?.skipped, 1)
    assert.deepEqual(glStateAfterCron, cnStateAfterCron, 'Cron 预热状态必须双分片同步')

    // 4. 同日同一小时 08:15 UTC+8 重入 Cron ⇒ 严格幂等零新增外发
    fakeNow = Date.parse('2026-10-20T00:15:00Z')
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, rt.env)
    assert.equal(upstreamHits.length, 2, '同日重复 Cron 必须幂等跳过')

    // 5. 跨自然日次日 2026-10-21 08:01 UTC+8 ⇒ cn 与 global 两个号均再次预热
    fakeNow = Date.parse('2026-10-21T00:01:00Z')
    await worker.scheduled({ cron: '0 * * * *', scheduledTime: fakeNow } as ScheduledController, rt.env)
    assert.equal(upstreamHits.length, 4, '次日应再次为两个健康账号预热')
    const cnStateDay2 = await cn.getWindowWarmupState()
    assert.equal(cnStateDay2.lastRunDay, '2026-10-21')
    assert.equal(cnStateDay2.lastSummary?.succeeded, 2)

    // 6. 重置配置（{ reset: true }）同步双分片恢复默认关闭
    const resetRes = await worker.fetch(
      new Request('http://localhost/admin/config/window-warmup', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ reset: true }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(resetRes.status, 200)
    assert.equal((await cn.getWindowWarmupConfig()).enabled, false)
    assert.equal((await globalPool.getWindowWarmupConfig()).enabled, false)
  } finally {
    Date.now = origDateNow
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════
// 6. 纯 Web Standard 守卫（Workers + Node 双运行态兼容）
// ═══════════════════════════════════════════════════════════════

test('window-warmup：100% 纯 Web Standard（零 node:* / Buffer / process.env）', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/gateway/window-warmup.ts'), 'utf8')
  assert.equal(/from\s+['"]node:/.test(src), false, '不得依赖 node:*')
  assert.equal(/\bBuffer\b/.test(src), false, '不得使用 Buffer')
  assert.equal(/\bprocess\.env\b/.test(src), false, '不得使用 process.env')
})
