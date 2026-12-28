import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { NodeSqlStorage } from '../src/server/storage.ts'
import {
  accumulateCreditDaily,
  migrate,
  queryDailyCredits,
  queryModelCreditRates,
  recordCreditSnapshot,
  summarizeCreditDeltas,
  utc8DayString,
  type SqlStorage,
} from '../src/store/db.ts'

function memorySql(): SqlStorage {
  const db = new DatabaseSync(':memory:')
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  return sql
}

test('utc8DayString：跨零点边界严格按 UTC+8 归日', () => {
  // 2026-12-28 15:59:59 UTC = 北京时间 2026-12-28 23:59:59
  assert.equal(utc8DayString(Date.parse('2026-12-28T15:59:59Z')), '2026-12-28')
  // 2026-12-28 16:00:00 UTC = 北京时间 2026-12-29 00:00:00
  assert.equal(utc8DayString(Date.parse('2026-12-28T16:00:00Z')), '2026-12-29')
})

test('accumulateCreditDaily + queryDailyCredits：按模型/按账号精确累加且不被签到加分抵消', () => {
  const sql = memorySql()
  const base = Date.parse('2026-12-28T04:00:00Z') // 北京时间 12:00
  const dayStart = Date.parse('2026-12-28T00:00:00+08:00')
  const dayEnd = dayStart + 86_400_000

  // 模拟账号 u1 在两模型上各产生两笔小数扣分（0.11 不能被四舍五入成 0）
  accumulateCreditDaily(sql, { realm: 'cn', atMs: base, model: 'buddy/deepseek-v4.1-flash', uid: 'u1', provider: 'buddy', credits: 0.11, inputTokens: 100, outputTokens: 20 })
  accumulateCreditDaily(sql, { realm: 'cn', atMs: base + 1000, model: 'buddy/deepseek-v4.1-flash', uid: 'u1', provider: 'buddy', credits: 0.12, inputTokens: 100, outputTokens: 20 })
  accumulateCreditDaily(sql, { realm: 'cn', atMs: base + 2000, model: 'minimax/MiniMax-M3', uid: 'u2', provider: 'minimax', credits: 1.5, inputTokens: 50, outputTokens: 30 })
  // 昨日记录不应计入今日
  accumulateCreditDaily(sql, { realm: 'cn', atMs: dayStart - 60_000, model: 'buddy/deepseek-v4.1-flash', uid: 'u1', provider: 'buddy', credits: 9.99 })

  const q = queryDailyCredits(sql, 'cn', dayStart, dayEnd, '2026-12-22')
  assert.equal(q.byModel.length, 2)
  const m1 = q.byModel.find((m) => m.model === 'buddy/deepseek-v4.1-flash')!
  assert.equal(m1.credits, 0.23)
  assert.equal(m1.requests, 2)
  const m2 = q.byModel.find((m) => m.model === 'minimax/MiniMax-M3')!
  assert.equal(m2.credits, 1.5)
  assert.equal(q.byAccount.length, 2)

  // 趋势按日补齐验证（12-27 有 9.99，12-28 有 1.73）
  const d28 = q.trend.find((t) => t.day === '2026-12-28')!
  assert.equal(d28.credits, 1.73)

  // 模拟余额快照：签到 +100 和聊天 -1.5 交错，快照 burn/gained 分段观测
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'u2', provider: 'minimax', credits: 100, at: dayStart - 1000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'u2', provider: 'minimax', credits: 200, at: base - 2000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'u2', provider: 'minimax', credits: 198.5, at: base - 1000 }, 0)
  const deltas = summarizeCreditDeltas(sql, 'cn', dayStart, dayEnd)
  const u2 = deltas.accounts.find((a) => a.uid === 'u2')!
  assert.equal(u2.gained, 100)
  assert.equal(u2.burned, 1.5)
  assert.equal(u2.netDelta, 98.5)
})

test('queryModelCreditRates：request_logs.credit 修复后可正常算单模型每亿 Token 烧分速率', () => {
  const sql = memorySql()
  const now = Date.parse('2026-12-28T05:00:00Z')
  for (let i = 0; i < 2; i++) {
    sql.exec(
      `INSERT OR REPLACE INTO request_logs (id, realm, time, type, model, provider, uid, status, duration_ms, input_tokens, output_tokens, credit)
       VALUES (?, 'cn', ?, 'api', 'buddy/kimi-k3', 'buddy', 'u1', 200, 1200, 5000, 5000, 1.5)`,
      `r-${i}`,
      now + i,
    )
  }
  const rates = queryModelCreditRates(sql, 'cn', now - 60_000, now + 60_000)
  assert.equal(rates.length, 1)
  assert.equal(rates[0]!.model, 'buddy/kimi-k3')
  assert.equal(rates[0]!.totalCredits, 3)
  assert.equal(rates[0]!.requests, 2)
})

test('HTTP GET /admin/credits/daily 端到端返回按模型/按账号汇总（含非法日期回退当天）', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { createNodeRuntime } = await import('../src/server/env.ts')
  const workerMod = await import('../src/index.ts')
  const worker = (workerMod.default as unknown as { fetch: (req: Request, env: unknown, ctx: ExecutionContext) => Promise<Response> }).fetch

  fs.mkdirSync('.build', { recursive: true })
  const dbFile = path.join(process.cwd(), '.build', `test-daily-http-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`)
  const prevKey = process.env.API_KEY
  process.env.API_KEY = 'test-daily-key-12345'
  const rt = createNodeRuntime(dbFile)
  const ctx = {
    waitUntil(p: Promise<unknown>) { void p.catch(() => {}) },
    passThroughOnException() {},
  } as unknown as ExecutionContext
  try {
    const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    await pool.appendLog({
      id: 't1',
      time: now,
      type: 'api',
      model: 'buddy/test-model',
      provider: 'buddy',
      uid: 'u-http-1',
      status: 200,
      durationMs: 100,
      tokens: { input: 10, output: 5, total: 15 },
      credit: 0.37,
    })
    await pool.appendLog({
      id: 't2',
      time: now,
      type: 'api',
      model: 'buddy/test-model',
      provider: 'buddy',
      uid: 'u-http-2',
      status: 200,
      durationMs: 100,
      tokens: { input: 10, output: 5, total: 15 },
      credit: 0.63,
    })

    const todayCst = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)
    const res = await worker(
      new Request(`http://localhost/admin/credits/daily?realm=cn&date=${todayCst}`, {
        headers: { Authorization: 'Bearer test-daily-key-12345' },
      }),
      rt.env,
      ctx,
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      ok: boolean
      date: string
      byModel: Array<{ model: string; credits: number }>
      byAccount: Array<{ uid: string; credits: number }>
    }
    assert.equal(body.ok, true)
    assert.equal(body.date, todayCst)
    assert.equal(body.byModel.find((m) => m.model === 'buddy/test-model')?.credits, 1)
    assert.equal(body.byAccount.length, 2)
  } finally {
    if (prevKey === undefined) delete process.env.API_KEY
    else process.env.API_KEY = prevKey
    rt.db.close()
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbFile + suffix)) fs.unlinkSync(dbFile + suffix)
    }
  }
})

test('summarizeCreditDeltas：排除限时积分自然过期清零，不误伤同窗与未到期真实消耗', () => {
  const sql = memorySql()
  const dayStart = Date.parse('2026-12-28T00:00:00+08:00')
  const dayEnd = dayStart + 86_400_000
  const expiryAt = dayStart + 9 * 3_600_000

  // 1. 跨 earliestExpiry 纯过期清零（ZCode 1 亿赠包过期：108M -> 8M）
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-pure-exp', provider: 'zcode', credits: 108_000_000, expiring: 100_000_000, earliestExpiry: expiryAt, at: dayStart + 8 * 3_600_000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-pure-exp', provider: 'zcode', credits: 8_000_000, expiring: 0, earliestExpiry: 0, at: dayStart + 10 * 3_600_000 }, 0)

  // 2. 跨 earliestExpiry 既有过期又有真实消费（108M -> 7,995,000，仅计 5,000）
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-mix', provider: 'zcode', credits: 108_000_000, expiring: 100_000_000, earliestExpiry: expiryAt, at: dayStart + 8 * 3_600_000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-mix', provider: 'zcode', credits: 7_995_000, expiring: 0, earliestExpiry: 0, at: dayStart + 10 * 3_600_000 }, 0)

  // 3. 未到期时的正常临期积分消费（earliestExpiry > curr.at）
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'b-active', provider: 'buddy', credits: 500, expiring: 200, earliestExpiry: dayStart + 20 * 3_600_000, at: dayStart + 8 * 3_600_000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'b-active', provider: 'buddy', credits: 470, expiring: 170, earliestExpiry: dayStart + 20 * 3_600_000, at: dayStart + 10 * 3_600_000 }, 0)

  // 4. 老库历史 ZCode 快照无 earliestExpiry：整百万清零跳过，真实对话消耗保留
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-legacy', provider: 'zcode', credits: 108_000_000, expiring: 0, earliestExpiry: 0, at: dayStart + 1 * 3_600_000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-legacy', provider: 'zcode', credits: 107_998_903, expiring: 0, earliestExpiry: 0, at: dayStart + 2 * 3_600_000 }, 0)
  recordCreditSnapshot(sql, { realm: 'cn', uid: 'z-legacy', provider: 'zcode', credits: 7_998_903, expiring: 0, earliestExpiry: 0, at: dayStart + 3 * 3_600_000 }, 0)

  const summary = summarizeCreditDeltas(sql, 'cn', dayStart, dayEnd)
  const byUid = new Map(summary.accounts.map((a) => [a.uid, a]))

  assert.equal(byUid.get('z-pure-exp')?.burned, 0)
  assert.equal(byUid.get('z-pure-exp')?.netDelta, 0)

  assert.equal(byUid.get('z-mix')?.burned, 5_000)
  assert.equal(byUid.get('z-mix')?.netDelta, -5_000)

  assert.equal(byUid.get('b-active')?.burned, 30)
  assert.equal(byUid.get('b-active')?.netDelta, -30)

  assert.equal(byUid.get('z-legacy')?.burned, 1_097)
  assert.equal(byUid.get('z-legacy')?.netDelta, -1_097)

  assert.equal(summary.totalBurned, 6_127)
  assert.equal(summary.totalNetDelta, -6_127)
})

test('migrate：老库 credit_snapshots 缺 earliest_expiry 列时幂等补齐且不丢数据', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE credit_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      realm TEXT NOT NULL DEFAULT 'cn',
      uid TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'buddy',
      credits REAL NOT NULL,
      expiring REAL NOT NULL DEFAULT 0,
      at INTEGER NOT NULL
    )
  `)
  const at = Date.parse('2026-12-28T01:00:00Z')
  db.prepare('INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)').run('cn', 'old-u', 'zcode', 108_000_000, 0, at)

  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  migrate(sql)

  const cols = sql.exec<{ name?: string }>('PRAGMA table_info(credit_snapshots)').toArray().map((c) => c.name)
  assert.ok(cols.includes('earliest_expiry'))
  const row = sql.exec<{ credits: number; earliest_expiry: number }>('SELECT credits, earliest_expiry FROM credit_snapshots WHERE uid = ?', 'old-u').toArray()[0]
  assert.equal(row?.credits, 108_000_000)
  assert.equal(row?.earliest_expiry, 0)
  db.close()
})

test('zcodeProvider.balance：准确汇总带有效期的限时桶 expiring', async () => {
  const { zcodeProvider } = await import('../src/providers/zcode.ts')
  const origFetch = globalThis.fetch
  const futureSec = Math.trunc((Date.now() + 86_400_000) / 1000)
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        balances: [
          { show_name: '限时赠包', unit_type: 'token', available_units: 100_000_000, total_units: 100_000_000, expires_at: futureSec },
          { show_name: '常驻额度', unit_type: 'token', available_units: 8_000_000, total_units: 8_000_000, expires_at: 0 },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  try {
    const bal = await zcodeProvider.balance!(
      { provider: 'zcode', uid: 'u-z', accessToken: 'tok', refreshToken: '', expiresAt: 0, extras: {} },
      new AbortController().signal,
    )
    assert.equal(bal.total, 108_000_000)
    assert.equal(bal.expiring, 100_000_000)
    assert.equal(bal.earliestExpiry, futureSec * 1000)
  } finally {
    globalThis.fetch = origFetch
  }
})
