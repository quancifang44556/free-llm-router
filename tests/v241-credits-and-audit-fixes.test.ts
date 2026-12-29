import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  extractExpiryBuckets,
  normalizeBalanceUnit,
  PERMANENT_PACKAGE_HORIZON_MS,
  resolveEffectiveCredits,
} from '../src/pool/expiry.ts'
import {
  accumulateCreditDaily,
  computeSnapshotStepDelta,
  ensureCreditLedgersBackfilled,
  insertRequestLog,
  migrate,
  queryCreditsPeriodSummary,
  recordCreditSnapshot,
  utc8DayString,
} from '../src/store/db.ts'
import { createAccountState, candidateBlock } from '../src/pool/state.ts'
import { adjustSamplesForExpiredDrop, detectBurnRate } from '../src/pool/burn-rate.ts'
import { refreshWithSingleflight, resetRefreshSingleflightForTest } from '../src/upstream/auth.ts'
import {
  authBlocked,
  noteAuthFailure,
  noteAuthSuccess,
  resetAuthLimiter,
} from '../src/gateway/inbound-limit.ts'
import { reorderEarlyToolResults, cleanupToolPairing } from '../src/gateway/payload.ts'
import { toAnthropicSse } from '../src/gateway/messages.ts'
import { wrapInboundStreamHooks } from '../src/gateway/hook-pipeline.ts'
import { defaultGatewayMiddlewareConfig } from '../src/gateway/middleware.ts'
import worker from '../src/index.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import {
  effectiveAvailableCredits,
  effectiveExpiringCredits,
  isStandardCreditAccount,
} from '../web/src/lib/status.ts'
import type { SqlStorage } from '../src/store/db.ts'

function createMemSql(): { db: DatabaseSync; sql: SqlStorage } {
  const db = new DatabaseSync(':memory:')
  const sql = {
    __rawDb: db,
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query)
      const trimmed = query.trimStart().toUpperCase()
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')) {
        const rows = stmt.all(...(bindings as never[])) as Array<Record<string, unknown>>
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length === 0) throw new Error('no rows')
            return rows[0]!
          },
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          rowsRead: rows.length,
          rowsWritten: 0,
        }
      }
      const res = stmt.run(...(bindings as never[]))
      return {
        toArray: () => [],
        one: () => { throw new Error('no rows') },
        [Symbol.iterator]: () => [][Symbol.iterator](),
        rowsRead: 0,
        rowsWritten: Number(res.changes ?? 0),
      }
    },
  } as unknown as SqlStorage
  migrate(sql)
  return { db, sql }
}

test('expiry: 多批次到期桶、已过期临时额度实时剔除与单位归一化', () => {
  const now = 1_760_000_000_000
  const HOUR = 3_600_000
  assert.equal(normalizeBalanceUnit(undefined, 'zcode'), 'token')
  assert.equal(normalizeBalanceUnit(undefined, 'gemini'), 'percent')
  assert.equal(normalizeBalanceUnit(undefined, 'cline'), 'usd')
  assert.equal(normalizeBalanceUnit(undefined, 'buddy'), 'credit')

  const buckets = extractExpiryBuckets(
    [
      { amount: 99, expiry: now - 1000 },
      { amount: 100, expiry: now + HOUR },
      { amount: 50, expiry: now + HOUR },
      { amount: 200, expiry: now + 5 * HOUR },
    ],
    0,
    0,
    now,
  )
  assert.deepEqual(buckets, [
    { expiry: now + HOUR, amount: 150 },
    { expiry: now + 5 * HOUR, amount: 200 },
  ])

  const view = resolveEffectiveCredits(
    { credits: 850, creditsExpiring: 350, creditsEarliestExpiry: now + HOUR, expiryBuckets: buckets },
    now + 2 * HOUR,
  )
  assert.equal(view.expiredUnrefreshed, 150)
  assert.equal(view.credits, 700)
  assert.equal(view.expiring, 200)
  assert.equal(view.earliestExpiry, now + 5 * HOUR)

  // 无到期桶且 expiring=0, earliestExpiry<=now 时，绝不误扣 credits
  const resetOnly = resolveEffectiveCredits(
    { credits: 500, creditsExpiring: 0, creditsEarliestExpiry: now - 1000 },
    now,
  )
  assert.equal(resetOnly.credits, 500)
  assert.equal(resetOnly.expiredUnrefreshed, 0)
  assert.equal(resetOnly.earliestExpiry, 0)

  // 超 8 桶时合并到最晚到期时刻（保守策略：不提前误扣未过期桶）
  const tenPkgs = Array.from({ length: 10 }, (_, idx) => ({
    amount: 10,
    expiry: now + (idx + 1) * HOUR,
  }))
  const capped = extractExpiryBuckets(tenPkgs, 0, 0, now)
  assert.equal(capped.length, 8)
  assert.equal(capped[7]!.expiry, now + 10 * HOUR)
  assert.equal(capped[7]!.amount, 30)
})

test('db: computeSnapshotStepDelta 不误吞同窗真实消耗且多批到期互不污染', () => {
  const t0 = 1_760_000_000_000
  const HOUR = 3_600_000

  // 场景 A-1: 11:30 有 100 临时(12:00到期)+500 永久; 11:40 实测消耗 30; 12:00 剩余 70 自然过期; 12:30 余额 500
  const resA1 = computeSnapshotStepDelta(
    {
      credits: 600,
      expiring: 100,
      earliestExpiry: t0 + 30 * 60_000,
      expiryBuckets: [{ expiry: t0 + 30 * 60_000, amount: 100 }],
      at: t0,
    },
    { credits: 500, expiring: 0, earliestExpiry: 0, expiryBuckets: [], at: t0 + HOUR },
    'buddy',
    30,
  )
  assert.deepEqual(resA1, { burned: 30, gained: 0, expired: 70 })

  // 场景 A-2: 包A(100, 12:00到期) + 包B(200, 下周到期) + 永久500 = 800; 期间消耗 180 且包C 250 滑入窗口 => 余额 620, expiring=370
  const resA2 = computeSnapshotStepDelta(
    {
      credits: 800,
      expiring: 300,
      earliestExpiry: t0 + 30 * 60_000,
      expiryBuckets: [
        { expiry: t0 + 30 * 60_000, amount: 100 },
        { expiry: t0 + 7 * 24 * HOUR, amount: 200 },
      ],
      at: t0,
    },
    {
      credits: 620,
      expiring: 370,
      earliestExpiry: t0 + 6 * 24 * HOUR,
      expiryBuckets: [{ expiry: t0 + 6 * 24 * HOUR, amount: 370 }],
      at: t0 + HOUR,
    },
    'buddy',
    180,
  )
  assert.deepEqual(resA2, { burned: 180, gained: 0, expired: 0 })

  // 场景 B: expiring=0 且 earliestExpiry<=curr.at 时，绝不吞真实消耗
  const resB = computeSnapshotStepDelta(
    { credits: 500, expiring: 0, earliestExpiry: t0 + 1000, expiryBuckets: [], at: t0 },
    { credits: 420, expiring: 0, earliestExpiry: 0, expiryBuckets: [], at: t0 + HOUR },
    'qoder',
    0,
  )
  assert.deepEqual(resB, { burned: 80, gained: 0, expired: 0 })
})

test('db: credit_usage_daily 全量记录 0 积分免费请求并支持跨 60 天查询与单位隔离', () => {
  const { db, sql } = createMemSql()
  try {
    const now = Date.UTC(2026, 11, 29, 4, 0, 0) // 2026-12-29 12:00 UTC+8
    const day60Ago = now - 60 * 86_400_000
    const today = utc8DayString(now)
    const oldDay = utc8DayString(day60Ago)

    // 今日付费与免费模型（同账号 + 跨账号）
    accumulateCreditDaily(sql, {
      realm: 'cn', atMs: now, model: 'claude-sonnet', uid: 'buddy:a', provider: 'buddy',
      credits: 12.5, inputTokens: 1000, outputTokens: 500,
    })
    accumulateCreditDaily(sql, {
      realm: 'cn', atMs: now, model: 'free-model', uid: 'qodercn:b', provider: 'qodercn',
      credits: 0, inputTokens: 4000, outputTokens: 1200,
    })
    // 60 天前记录不得被 30 天清理删除
    accumulateCreditDaily(sql, {
      realm: 'cn', atMs: day60Ago, model: 'claude-sonnet', uid: 'buddy:a', provider: 'buddy',
      credits: 3.25, inputTokens: 500, outputTokens: 200,
    })

    // 写入标准积分快照 + ZCode 大额 Token 快照 + Gemini 百分比快照
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'buddy:a', provider: 'buddy', unit: 'credit', credits: 200, at: now - 3_600_000 })
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'buddy:a', provider: 'buddy', unit: 'credit', credits: 187.5, at: now })
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z', provider: 'zcode', unit: 'token', credits: 50_000_000, at: now - 3_600_000 })
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z', provider: 'zcode', unit: 'token', credits: 49_500_000, at: now })
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'gemini:g', provider: 'gemini', unit: 'percent', credits: 100, at: now - 3_600_000 })
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'gemini:g', provider: 'gemini', unit: 'percent', credits: 80, at: now })

    // 补一条今日日志验证小时趋势
    insertRequestLog(sql, 'cn', {
      id: 'l-1', time: now, type: 'api', model: 'claude-sonnet', provider: 'buddy', uid: 'buddy:a',
      status: 200, tokens: { input: 1000, output: 500 }, credit: 12.5,
    })

    ensureCreditLedgersBackfilled(sql, 'cn')

    // 全部视图包含 60 天前记录、0 分免费模型，且 totalBurned 严格排除 token / percent 单位
    const all = queryCreditsPeriodSummary(sql, 'cn', { untilDay: today, trendGranularity: 'day' })
    assert.equal(all.earliestDay, oldDay)
    assert.equal(all.activeDays, 2)
    assert.equal(all.rows.length, 2)
    assert.ok(all.byModel.some((m) => m.model === 'free-model' && m.inputTokens === 4000 && m.credits === 0))
    assert.equal(all.deltas.totalBurned, 12.5)
    assert.equal(all.deltas.accounts.find((a) => a.uid === 'zcode:z')?.unit, 'token')
    assert.equal(all.deltas.accounts.find((a) => a.uid === 'gemini:g')?.unit, 'percent')

    // 单日视图返回小时趋势
    const dayView = queryCreditsPeriodSummary(sql, 'cn', {
      sinceDay: today, untilDay: today, trendGranularity: 'hour',
      dayStartMs: Date.parse(`${today}T00:00:00+08:00`),
      dayEndMs: Date.parse(`${today}T00:00:00+08:00`) + 86_400_000 - 1,
    })
    assert.equal(dayView.trendGranularity, 'hour')
    assert.ok(dayView.trend.some((p) => p.bucket === '12:00' && p.credits === 12.5))
  } finally {
    db.close()
  }
})

test('pool: 临时积分过期未刷新时 permanentLocks 严防偷烧永久积分，burn-rate 不误熔断', () => {
  const now = 1_760_000_000_000
  const state = createAccountState({ uid: 'u1', nickname: 'u1', realm: 'cn', provider: 'buddy' })
  state.credits = 600
  state.creditsExpiring = 100
  state.creditsEarliestExpiry = now - 1000
  state.expiryBuckets = [{ expiry: now - 1000, amount: 100 }]

  // 临时 100 已过期，剩余 500 全是永久积分 ⇒ 必须被永久积分锁拦下
  assert.equal(
    candidateBlock(
      state,
      { now, model: 'claude-sonnet', free: false, permanentLocks: { buddy: true } },
      true,
    ),
    'locked',
  )

  // burn-rate 采样调整：20000 -> 15000 若有 5000 是自然过期，调整后不触发异常软冷却
  const adjusted = adjustSamplesForExpiredDrop(
    [{ at: now - 10 * 60_000, credits: 20_000 }, { at: now, credits: 15_000 }],
    5_000,
    now,
  )
  assert.equal(detectBurnRate(adjusted, now, { windowMs: 3_600_000, thresholdPct: 20 }), undefined)
})

test('auth: refreshWithSingleflight 并发合并且复用轮换后的新令牌', async () => {
  resetRefreshSingleflightForTest()
  let calls = 0
  const provider = {
    id: 'qoder',
    async refresh(cred: { refreshToken?: string; accessToken?: string }) {
      calls += 1
      await new Promise((r) => setTimeout(r, 30))
      return { accessToken: `new-at-${calls}`, refreshToken: `new-rt-${calls}` }
    },
  }
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const old = { accessToken: 'old-at', refreshToken: 'old-rt' }
  const [r1, r2] = await Promise.all([
    refreshWithSingleflight(provider, 'u1', old, ac1.signal),
    refreshWithSingleflight(provider, 'u1', old, ac2.signal),
  ])
  assert.equal(calls, 1)
  assert.equal(r1.refreshToken, 'new-rt-1')
  assert.equal(r2.refreshToken, 'new-rt-1')

  // 15 秒内的晚到并发请求携带旧 refreshToken 直接复用结果，不触发二次刷新
  const r3 = await refreshWithSingleflight(provider, 'u1', old, new AbortController().signal)
  assert.equal(calls, 1)
  assert.equal(r3.accessToken, 'new-at-1')
})

test('inbound-limit: admin 与 data 限流桶严格隔离，数据面成功绝不清零管理面失败计数', () => {
  resetAuthLimiter()
  const ip = '203.0.113.7'
  const now = 1_760_000_000_000
  for (let i = 0; i < 30; i++) noteAuthFailure(ip, now, 'admin')
  assert.equal(authBlocked(ip, now, 'admin').limited, true)
  // 数据面子密钥鉴权成功只清 data 桶
  noteAuthSuccess(ip, 'data')
  assert.equal(authBlocked(ip, now, 'admin').limited, true)
  // 主密钥鉴权成功才可清 admin 桶
  noteAuthSuccess(ip, 'admin')
  assert.equal(authBlocked(ip, now, 'admin').limited, false)
})

test('payload: 同批重复回放 tool 不跨轮抢占后序 call_0，孤儿删空后移除空壳 assistant', () => {
  const dupAcrossRounds = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_0', content: 'res1' },
    { role: 'tool', tool_call_id: 'call_0', content: 'res1-dup' },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'system', content: 'sys-notice' },
    { role: 'tool', tool_call_id: 'call_0', content: 'res2' },
  ]
  const reordered = reorderEarlyToolResults(dupAcrossRounds)
  const cleaned = cleanupToolPairing(reordered)
  const tools = cleaned.filter((m: any) => m.role === 'tool').map((m: any) => m.content)
  assert.deepEqual(tools, ['res1', 'res2'])

  const orphanShell = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'gone', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'user', content: 'next' },
  ]
  const withoutShell = cleanupToolPairing(orphanShell)
  assert.equal(withoutShell.some((m: any) => m.role === 'assistant'), false)
})

test('messages & hook-pipeline: HTTP 200 裸 JSON 错误显式报错，多行 data: SSE 完整无损透传', async () => {
  const rawErr = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode('{\n  "error": { "message": "upstream quota boom" }\n}'))
      c.close()
    },
  })
  const anthOut = await new Response(toAnthropicSse(rawErr, 'claude-sonnet')).text()
  assert.ok(anthOut.includes('event: error'), `应返回 error 事件，实际：\n${anthOut}`)
  assert.ok(!anthOut.includes('"stop_reason":"end_turn"'), '不得静默返回 end_turn 假成功')

  // 多行 data: JSON 帧经 wrapInboundStreamHooks（启用 think-tags）不得被提前拆断
  const multiLineSse = [
    'data: {',
    'data:   "id": "c1",',
    'data:   "model": "m1",',
    'data:   "choices": [{"index":0,"delta":{"content":"hello"},"finish_reason":null}]',
    'data: }',
    '',
    'data: [DONE]',
    '',
  ].join('\n')
  const src = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(multiLineSse))
      c.close()
    },
  })
  const cfg = defaultGatewayMiddlewareConfig()
  cfg.enabled = true
  cfg.thinkTags.enabled = true
  const out = await new Response(
    wrapInboundStreamHooks(src, {
      config: cfg,
      providerId: 'buddy',
      dispatchedModel: 'm1',
      uid: 'u1',
      stream: true,
    }),
  ).text()
  assert.ok(out.includes('"content":"hello"'), `多行 data 应聚合完整，实际：\n${out}`)
  assert.ok(out.includes('[DONE]'))
})

test('http: GET /admin/credits/summary 参数校验、anchor 正常取值与未来日期夹紧今日', async () => {
  const runtime = createNodeRuntime(':memory:')
  runtime.env.API_KEY = 'test-admin-secret'
  try {
    const todayUtc8 = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
    const call = async (path: string) =>
      worker.fetch(
        new Request(`http://localhost${path}`, {
          headers: { Authorization: 'Bearer test-admin-secret' },
        }),
        runtime.env,
        { waitUntil: (p: Promise<unknown>) => { void p }, passThroughOnException: () => {} } as ExecutionContext,
      )

    // 1. 常规 period=day 必须精确落在今日 UTC+8（绝不落到 1970-01-01）
    const rDay = await call('/admin/credits/summary?realm=cn&period=day')
    assert.equal(rDay.status, 200)
    const dDay = (await rDay.json()) as { ok: boolean; sinceDay: string; untilDay: string; anchor: string }
    assert.equal(dDay.ok, true)
    assert.equal(dDay.anchor, todayUtc8)
    assert.equal(dDay.sinceDay, todayUtc8)
    assert.equal(dDay.untilDay, todayUtc8)

    // 2. 未来锚点 2099-01-01 必须夹紧至今日
    const rFuture = await call('/admin/credits/summary?realm=cn&period=day&anchor=2099-01-01')
    assert.equal(rFuture.status, 200)
    const dFuture = (await rFuture.json()) as { anchor: string; untilDay: string }
    assert.equal(dFuture.anchor, todayUtc8)
    assert.equal(dFuture.untilDay, todayUtc8)

    // 3. 非法 realm 白名单拦截返回 400
    const rEvil = await call('/admin/credits/summary?realm=evil&period=day')
    assert.equal(rEvil.status, 400)
  } finally {
    runtime.db.close()
  }
})

test('db: 老库升级后先有当日实时刷新再首次调用回填，不漏回填更早历史快照', () => {
  const { db, sql } = createMemSql()
  try {
    const now = Date.UTC(2026, 11, 29, 4, 0, 0) // 2026-12-29 12:00 UTC+8
    const d2 = now - 2 * 86_400_000
    const d1 = now - 1 * 86_400_000
    // 模拟老库中已存在前天/昨天的原始快照，但 credit_account_daily 尚为空
    sql.exec(
      `INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at)
       VALUES ('cn', 'buddy:a', 'buddy', 200, 0, 0, 'credit', '[]', ?),
              ('cn', 'buddy:a', 'buddy', 150, 0, 0, 'credit', '[]', ?)`,
      d2,
      d1,
    )
    // 升级后先发生一次今日实时刷新（此时表内已有 1 行当日记录）
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'buddy:a', provider: 'buddy', credits: 140, at: now })
    ensureCreditLedgersBackfilled(sql, 'cn')
    const all = queryCreditsPeriodSummary(sql, 'cn', { untilDay: utc8DayString(now), trendGranularity: 'day' })
    const alice = all.deltas.accounts.find((a) => a.uid === 'buddy:a')
    assert.ok(alice !== undefined)
    // 昨天消耗 50（回填）+ 今日消耗 10（实时）= 60
    assert.equal(alice.burned, 60)
  } finally {
    db.close()
  }
})

test('credits-unit: 纯 credit 汇总排除 zcode(token) / gemini(%) / cline(usd) 且保留单供应商桶', async () => {
  assert.equal(isStandardCreditAccount({ provider: 'buddy' }), true)
  assert.equal(isStandardCreditAccount({ provider: 'qodercn' }), true)
  assert.equal(isStandardCreditAccount({ provider: 'minimax' }), true)
  assert.equal(isStandardCreditAccount({ provider: 'zcode' }), false)
  assert.equal(isStandardCreditAccount({ provider: 'gemini' }), false)
  assert.equal(isStandardCreditAccount({ provider: 'cline' }), false)
  assert.equal(isStandardCreditAccount({ provider: 'custom', balanceUnit: 'token' }), false)
  assert.equal(isStandardCreditAccount({ provider: 'custom', balanceUnit: 'percent' }), false)
  assert.equal(isStandardCreditAccount({ provider: 'custom', balanceUnit: 'usd' }), false)
  assert.equal(isStandardCreditAccount({ provider: 'zcode', balanceUnit: 'credit' }), true)

  const runtime = createNodeRuntime(':memory:')
  runtime.env.API_KEY = 'test-admin-secret'
  try {
    const now = Date.now()
    const cnPool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
    const futureExp = now + 3_600_000

    const buddy = createAccountState({ uid: 'buddy:c1', nickname: 'b', realm: 'cn', provider: 'buddy' })
    buddy.credits = 1000
    buddy.creditsExpiring = 200
    buddy.creditsEarliestExpiry = futureExp
    buddy.balanceUnit = 'credit'
    buddy.samples = [{ at: now, credits: 1000 }]
    await cnPool.upsertAccount(buddy, now)

    const zcode = createAccountState({ uid: 'zcode:z1', nickname: 'z', realm: 'cn', provider: 'zcode' })
    zcode.credits = 50_000_000
    zcode.creditsExpiring = 10_000_000
    zcode.creditsEarliestExpiry = futureExp
    zcode.balanceUnit = 'token'
    zcode.samples = [{ at: now, credits: 50_000_000 }]
    await cnPool.upsertAccount(zcode, now)

    const gemini = createAccountState({ uid: 'gemini:g1', nickname: 'g', realm: 'cn', provider: 'gemini' })
    gemini.credits = 100
    gemini.balanceUnit = 'percent'
    gemini.samples = [{ at: now, credits: 100 }]
    await cnPool.upsertAccount(gemini, now)

    const cline = createAccountState({ uid: 'cline:l1', nickname: 'l', realm: 'cn', provider: 'cline' })
    cline.credits = 25
    cline.balanceUnit = 'usd'
    cline.samples = [{ at: now, credits: 25 }]
    await cnPool.upsertAccount(cline, now)

    const ctx = { waitUntil: (p: Promise<unknown>) => { void p }, passThroughOnException: () => {} } as ExecutionContext
    const call = async (path: string) =>
      worker.fetch(
        new Request(`http://localhost${path}`, {
          headers: { Authorization: 'Bearer test-admin-secret' },
        }),
        runtime.env,
        ctx,
      )

    const accRes = await call('/admin/accounts?realm=cn')
    assert.equal(accRes.status, 200)
    const accBody = (await accRes.json()) as {
      summary: { totalCredits: number; totalExpiringCredits: number }
      accounts: Array<{ uid: string; balanceUnit?: string }>
    }
    assert.equal(accBody.summary.totalCredits, 1000)
    assert.equal(accBody.summary.totalExpiringCredits, 200)
    assert.equal(accBody.accounts.find((a) => a.uid === 'zcode:z1')?.balanceUnit, 'token')
    assert.equal(accBody.accounts.find((a) => a.uid === 'gemini:g1')?.balanceUnit, 'percent')
    assert.equal(accBody.accounts.find((a) => a.uid === 'cline:l1')?.balanceUnit, 'usd')
    assert.equal(accBody.accounts.find((a) => a.uid === 'buddy:c1')?.balanceUnit, 'credit')

    const balRes = await call('/v1/balance-summary?realm=cn')
    assert.equal(balRes.status, 200)
    const balBody = (await balRes.json()) as {
      totalCredits: number
      expiringCredits: number
      totalAccounts: number
      byProvider: Record<string, { totalCredits: number; expiringCredits: number }>
    }
    assert.equal(balBody.totalCredits, 1000)
    assert.equal(balBody.expiringCredits, 200)
    assert.equal(balBody.totalAccounts, 4)
    assert.equal(balBody.byProvider.zcode?.totalCredits, 50_000_000)
    assert.equal(balBody.byProvider.zcode?.expiringCredits, 10_000_000)
    assert.equal(balBody.byProvider.gemini?.totalCredits, 100)
    assert.equal(balBody.byProvider.cline?.totalCredits, 25)
  } finally {
    runtime.db.close()
  }
})

test('expiry-v242: 排除 2035 年永久包与超临期长期包，前后端同口径且不击穿永久积分锁', async () => {
  const now = Date.UTC(2026, 11, 29, 6, 0, 0)
  const DAY = 86_400_000
  const HOUR = 3_600_000
  const permExpiry = now + 8 * 365 * DAY // 2035 年永久包

  // 1) 国内 buddy：9 个 7 天内签到包合计 542 + 1 个 2035 年 2568 永久包
  const cnPkgs = [
    ...Array.from({ length: 8 }, (_, idx) => ({ amount: 60, expiry: now + (idx + 1) * 12 * HOUR })),
    { amount: 62, expiry: now + 5 * DAY },
    { amount: 2568, expiry: permExpiry },
  ]
  const cnBuckets = extractExpiryBuckets(cnPkgs, 542, now + 12 * HOUR, now, { capToExpiring: true })
  assert.equal(cnBuckets.length, 8)
  assert.equal(
    Math.round(cnBuckets.reduce((s, b) => s + b.amount, 0) * 1e6) / 1e6,
    542,
  )
  assert.ok(cnBuckets.every((b) => b.expiry - now <= PERMANENT_PACKAGE_HORIZON_MS))

  // 2) 国际 workbuddy：253.32(2d) + 250(6d) + 100(80d)，fallbackExpiring=503.32 精准截断长期包
  const intlBuckets = extractExpiryBuckets(
    [
      { amount: 253.32, expiry: now + 2 * DAY },
      { amount: 250, expiry: now + 6 * DAY },
      { amount: 100, expiry: now + 80 * DAY },
    ],
    503.32,
    now + 2 * DAY,
    now,
    { capToExpiring: true },
  )
  assert.equal(intlBuckets.length, 2)
  assert.equal(
    Math.round(intlBuckets.reduce((s, b) => s + b.amount, 0) * 1e6) / 1e6,
    503.32,
  )

  // 3) 上游报 expiring=0 但含 2035 年永久包 => 直接返回空数组
  assert.deepEqual(
    extractExpiryBuckets([{ amount: 2685, expiry: permExpiry }], 0, permExpiry, now, {
      capToExpiring: true,
    }),
    [],
  )

  // 4) 已落盘脏数据兜底：前后端均精确返回 542，绝不把 2035 年 2685 算进临期
  const dirtyAccount = {
    credits: 3110,
    creditsExpiring: 542,
    creditsEarliestExpiry: now + 2 * DAY,
    expiryBuckets: [
      { expiry: now + 2 * DAY, amount: 100 },
      { expiry: now + 3 * DAY, amount: 442 },
      { expiry: permExpiry, amount: 2685 },
    ],
  }
  const backendEff = resolveEffectiveCredits(dirtyAccount, now)
  const frontendExp = effectiveExpiringCredits(dirtyAccount, now)
  assert.equal(backendEff.expiring, 542)
  assert.equal(frontendExp, 542)
  assert.equal(backendEff.earliestExpiry, now + 2 * DAY)

  // 5) creditsExpiring=0 但残留远期脏桶 => expiring=0 且 permanentLocks 必须拦截
  const permState = createAccountState({ uid: 'buddy:perm', nickname: 'perm', realm: 'cn', provider: 'buddy' })
  permState.credits = 2685
  permState.creditsExpiring = 0
  permState.creditsEarliestExpiry = permExpiry
  permState.expiryBuckets = [{ expiry: permExpiry, amount: 2685 }]
  const permView = resolveEffectiveCredits(permState, now)
  assert.equal(permView.expiring, 0)
  assert.equal(permView.earliestExpiry, 0)
  assert.equal(
    candidateBlock(permState, { now, model: 'claude-sonnet', free: false, permanentLocks: { buddy: true } }, true),
    'locked',
  )

  // 6) 红队 #3/#5：前后端在「全桶被 366d 过滤回退」及「creditsExpiring=0 残留已过期桶」上 100% 同口径
  const fallbackExpired = {
    credits: 3110,
    creditsExpiring: 542,
    creditsEarliestExpiry: now - 1000,
    expiryBuckets: [{ expiry: permExpiry, amount: 2685 }],
  }
  assert.equal(resolveEffectiveCredits(fallbackExpired, now).credits, 2568)
  assert.equal(effectiveAvailableCredits(fallbackExpired, now), 2568)
  assert.equal(effectiveExpiringCredits(fallbackExpired, now), 0)

  const staleZeroExpiring = {
    credits: 1000,
    creditsExpiring: 0,
    creditsEarliestExpiry: 0,
    expiryBuckets: [
      { expiry: now - 1000, amount: 100 },
      { expiry: now + 3 * DAY, amount: 200 },
    ],
  }
  assert.equal(resolveEffectiveCredits(staleZeroExpiring, now).credits, 1000)
  assert.equal(resolveEffectiveCredits(staleZeroExpiring, now).expiring, 0)
  assert.equal(effectiveAvailableCredits(staleZeroExpiring, now), 1000)
  assert.equal(effectiveExpiringCredits(staleZeroExpiring, now), 0)

  // 7) 红队 #4：noteSuccess 滤空/扣空 expiryBuckets 时同步清零 creditsExpiring，绝不反向击穿 permanentLocks
  const rt = createNodeRuntime(':memory:')
  try {
    const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const dirtyNote = createAccountState({ uid: 'buddy:dirty-note', nickname: 'd', realm: 'cn', provider: 'buddy' })
    dirtyNote.credits = 3110
    dirtyNote.creditsExpiring = 500
    dirtyNote.creditsEarliestExpiry = now + 2 * DAY
    dirtyNote.expiryBuckets = [{ expiry: permExpiry, amount: 2685 }]
    await pool.upsertAccount(dirtyNote, now)
    await pool.noteSuccess('buddy:dirty-note', now, undefined, 'claude-sonnet', 10)
    const after = await pool.getAccount('buddy:dirty-note')
    assert.ok(after !== undefined)
    assert.equal(after.credits, 3100)
    assert.equal(after.creditsExpiring, 0)
    assert.equal(after.creditsEarliestExpiry, 0)
    assert.equal(after.expiryBuckets, undefined)
    assert.equal(
      candidateBlock(after, { now, model: 'claude-sonnet', free: false, permanentLocks: { buddy: true } }, true),
      'locked',
    )
  } finally {
    rt.db.close()
  }
})

test('db-v242: v2 回填修复同日漏算（先有 warm_sweep 也不漏上午快照）并保护 90 天历史边界', () => {
  const { db, sql } = createMemSql()
  try {
    const t28 = Date.parse('2026-12-28T20:00:00+08:00')
    const t29_00 = Date.parse('2026-12-29T00:00:00+08:00')
    const t29_09 = Date.parse('2026-12-29T09:01:00+08:00')
    const t29_1110 = Date.parse('2026-12-29T11:10:00+08:00')
    const t29_1134 = Date.parse('2026-12-29T11:34:00+08:00')

    // 模拟 12-28 到 12-29 完整快照（+25 签到，-50 与 -27 两次消耗）
    sql.exec(
      `INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at)
       VALUES ('global', 'wb:1', 'workbuddy', 589, 489, 0, 'credit', '[]', ?),
              ('global', 'wb:1', 'workbuddy', 585, 485, 0, 'credit', '[]', ?),
              ('global', 'wb:1', 'workbuddy', 610, 510, 0, 'credit', '[]', ?),
              ('global', 'wb:1', 'workbuddy', 560, 460, 0, 'credit', '[]', ?),
              ('global', 'wb:1', 'workbuddy', 533, 433, 0, 'credit', '[]', ?)`,
      t28, t29_00, t29_09, t29_1110, t29_1134,
    )
    // 模拟 v2.4.1 故障态：credit_account_daily 仅存 11:34 单条（burned=27, samples=1）且已写旧 v1 标志
    sql.exec(
      `INSERT INTO credit_account_daily (realm, day, uid, provider, unit, burned, gained, expired, net_delta, start_credits, end_credits, samples, updated_at)
       VALUES ('global', '2026-12-29', 'wb:1', 'workbuddy', 'credit', 27, 0, 0, -27, 560, 533, 1, ?)`,
      t29_1134,
    )
    sql.exec(
      `INSERT INTO credit_ledger_meta (realm, key, done_at) VALUES ('global', 'account_daily_backfilled', ?)`,
      t29_1134,
    )

    ensureCreditLedgersBackfilled(sql, 'global')
    const res = queryCreditsPeriodSummary(sql, 'global', {
      sinceDay: '2026-12-29',
      untilDay: '2026-12-29',
      trendGranularity: 'day',
    })
    const wb = res.deltas.accounts.find((a) => a.uid === 'wb:1')
    assert.ok(wb !== undefined)
    // 12-29：00:00 (-4) + 09:01 (+25) + 11:10 (-50) + 11:34 (-27) => burned=81, gained=25, netDelta=-56, samples=4
    assert.equal(wb.burned, 81)
    assert.equal(wb.gained, 25)
    assert.equal(wb.netDelta, -56)
    assert.equal(wb.samples, 4)

    // 90 天裁剪边界保护测试（独立 realm = 'cn'）
    sql.exec(
      `INSERT INTO credit_account_daily (realm, day, uid, provider, unit, burned, gained, expired, net_delta, start_credits, end_credits, samples, updated_at)
       VALUES ('cn', '2026-09-01', 'b:old', 'buddy', 'credit', 10, 0, 0, -10, 100, 90, 2, 1000),
              ('cn', '2026-12-01', 'b:old', 'buddy', 'credit', 5, 0, 0, -5, 90, 85, 1, 2000)`,
    )
    const tDec01 = Date.parse('2026-12-01T12:00:00+08:00')
    const tDec02 = Date.parse('2026-12-02T12:00:00+08:00')
    sql.exec(
      `INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at)
       VALUES ('cn', 'b:old', 'buddy', 85, 0, 0, 'credit', '[]', ?),
              ('cn', 'b:old', 'buddy', 75, 0, 0, 'credit', '[]', ?)`,
      tDec01, tDec02,
    )
    ensureCreditLedgersBackfilled(sql, 'cn')
    const rows = sql
      .exec<{ day: string; burned: number }>(
        `SELECT day, burned FROM credit_account_daily WHERE realm = 'cn' ORDER BY day ASC`,
      )
      .toArray()
    assert.deepEqual(
      rows.map((r) => [r.day, r.burned]),
      [
        ['2026-09-01', 10],
        ['2026-12-01', 5],
        ['2026-12-02', 10],
      ],
    )
  } finally {
    db.close()
  }
})

test('db-v242: netDelta 扣除 expired 严格满足 start + gained - burned - expired === end', () => {
  const { db, sql } = createMemSql()
  try {
    const t0 = Date.parse('2026-12-27T10:00:00+08:00')
    const expAt = Date.parse('2026-12-28T00:00:00+08:00')
    const t1 = Date.parse('2026-12-27T12:00:00+08:00')
    const t2 = Date.parse('2026-12-27T18:00:00+08:00')
    const t3 = Date.parse('2026-12-28T02:00:00+08:00')

    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z1', provider: 'zcode', unit: 'token', credits: 8_000_000, expiring: 0, earliestExpiry: 0, at: t0 }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z1', provider: 'zcode', unit: 'token', credits: 108_000_000, expiring: 100_000_000, earliestExpiry: expAt, expiryBuckets: [{ expiry: expAt, amount: 100_000_000 }], at: t1 }, 0)
    // t2 消耗 5,000 后临时包剩 99,995,000；t3 到期清零 99,995,000 后永久余额回到 8,000,000
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z1', provider: 'zcode', unit: 'token', credits: 107_995_000, expiring: 99_995_000, earliestExpiry: expAt, expiryBuckets: [{ expiry: expAt, amount: 99_995_000 }], at: t2 }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z1', provider: 'zcode', unit: 'token', credits: 8_000_000, expiring: 0, earliestExpiry: 0, expiryBuckets: [], at: t3 }, 0)

    const summary = queryCreditsPeriodSummary(sql, 'cn', { untilDay: '2026-12-29', trendGranularity: 'day' })
    const z = summary.deltas.accounts.find((a) => a.uid === 'zcode:z1')
    assert.ok(z !== undefined)
    assert.equal(z.gained, 100_000_000)
    assert.equal(z.burned, 5_000)
    assert.equal(z.expired, 99_995_000)
    assert.equal(z.netDelta, 0)
    assert.equal(z.startCredits + z.gained - z.burned - z.expired, z.endCredits)

    // 另一场景：纯领 1 亿临时包未消费即过期（start=8M -> 108M -> 8M），netDelta 严格为 0
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z2', provider: 'zcode', unit: 'token', credits: 8_000_000, expiring: 0, earliestExpiry: 0, at: t0 }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z2', provider: 'zcode', unit: 'token', credits: 108_000_000, expiring: 100_000_000, earliestExpiry: expAt, expiryBuckets: [{ expiry: expAt, amount: 100_000_000 }], at: t1 }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'zcode:z2', provider: 'zcode', unit: 'token', credits: 8_000_000, expiring: 0, earliestExpiry: 0, expiryBuckets: [], at: t3 }, 0)
    const summary2 = queryCreditsPeriodSummary(sql, 'cn', { untilDay: '2026-12-29', trendGranularity: 'day' })
    const z2 = summary2.deltas.accounts.find((a) => a.uid === 'zcode:z2')
    assert.ok(z2 !== undefined)
    assert.equal(z2.gained, 100_000_000)
    assert.equal(z2.burned, 0)
    assert.equal(z2.expired, 100_000_000)
    assert.equal(z2.netDelta, 0)
    assert.equal(z2.startCredits + z2.gained - z2.burned - z2.expired, z2.endCredits)

    // 红队 #1/#2：v2 迁移对健康历史日绝不 DELETE 重算（防 request_logs 10k 裁剪误吞 burned），但必须修正其 net_delta
    sql.exec(
      `INSERT INTO credit_account_daily (realm, day, uid, provider, unit, burned, gained, expired, net_delta, start_credits, end_credits, samples, updated_at)
       VALUES ('global', '2026-12-20', 'z:hist', 'zcode', 'token', 5000, 100000000, 100000000, 99995000, 8000000, 7995000, 2, 1000)`,
    )
    sql.exec(
      `INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at)
       VALUES ('global', 'z:hist', 'zcode', 108000000, 100000000, ?, 'token', '[]', ?),
              ('global', 'z:hist', 'zcode', 7995000, 0, 0, 'token', '[]', ?)`,
      Date.parse('2026-12-20T09:00:00+08:00'),
      Date.parse('2026-12-20T08:00:00+08:00'),
      Date.parse('2026-12-20T10:00:00+08:00'),
    )
    ensureCreditLedgersBackfilled(sql, 'global')
    const histRow = sql
      .exec<{ burned: number; expired: number; net_delta: number; samples: number }>(
        `SELECT burned, expired, net_delta, samples FROM credit_account_daily WHERE realm = 'global' AND day = '2026-12-20' AND uid = 'z:hist'`,
      )
      .one()
    // 样本数已完整（2 == 2），burned 保持 5000 不被日志缺失覆写，且 net_delta 被就地修复为 -5000
    assert.equal(histRow.burned, 5000)
    assert.equal(histRow.expired, 100000000)
    assert.equal(histRow.net_delta, -5000)
  } finally {
    db.close()
  }
})
