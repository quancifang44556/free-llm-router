import type { Env } from '../src/env.js'
import { AccountPoolDO } from '../src/pool/AccountPoolDO.js'
import { bindBuddy } from '../src/providers/buddy.js'
import { extractCodeArtsBalance } from '../src/providers/codearts.js'
import { traeProvider } from '../src/providers/trae.js'
import { zcodeProvider } from '../src/providers/zcode.js'
import { adjustSamplesForExpiredDrop, appendBalanceSample } from '../src/pool/burn-rate.js'
import { computeAccountUsedPct, rankAccountsByCeiling } from '../src/pool/schedule.js'
import { extractExpiryBuckets, resolveEffectiveCredits } from '../src/pool/expiry.js'
import { createAccountState, normalizeAccountState } from '../src/pool/state.js'
import { createNodeDurableObjectState, openSqliteDatabase } from '../src/server/storage.js'
import {
  computeSnapshotStepDelta, ensureCreditLedgersBackfilled, insertRequestLog, migrate, queryCreditsPeriodSummary, queryModelCostRates,
  recordCreditSnapshot, summarizeCreditDeltas, writeAccount, type SqlStorage,
} from '../src/store/db.js'

const now = Date.parse('2026-12-28T23:59:00+08:00')
const minute = 60_000
const uid = 'a'
const account = createAccountState({ uid, nickname: '甲', realm: 'cn' })
const period = { untilDay: '2026-12-29', trendGranularity: 'day' } as const
const balance = (credits: number) => ({ credits, expiring: 0, earliestExpiry: 0 })

// 复用项目的内存 SQLite 适配器。每个用例独立建库，可在同一库上重开分片验证冷读。
const failures: Error[] = []
async function test(
  name: string,
  run: (pool: AccountPoolDO, sql: SqlStorage, open: (realm?: string) => AccountPoolDO) => Promise<void>,
) {
  const db = openSqliteDatabase(':memory:')
  const env = {} as Env
  const context = (realm: string) => createNodeDurableObjectState({ db, instanceId: 'pool:' + realm })
  const open = (realm = 'cn') => new AccountPoolDO(context(realm), env)
  try {
    await run(open(), context('cn').storage.sql, open)
    console.log('通过', name)
  } catch (cause) {
    failures.push(new Error(name, { cause }))
  } finally {
    db.close()
  }
}

function equal(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`预期 ${expected}，实际 ${actual}`)
}

await test('跨分片列举不把旧供应商迁入本池', async (pool, _sql, open) => {
  const other = open('global')
  await pool.upsertAccount({ ...account, disabled: true, credits: 10 }, now)
  await other.upsertAccount({ ...account, provider: 'workbuddy', credits: 80 }, now)
  await pool.counts('cn', now)
  await pool.listAccounts('global', now)
  equal((await pool.getAccount(uid))?.credits, 10)
  equal((await pool.counts('cn', now)).disabled, 1)
  equal((await open().getAccount(uid))?.disabled, true)
  equal((await other.getAccount(uid))?.provider, 'workbuddy')
})

await test('跨分片清冷却不覆盖同名账号', async (pool, _sql, open) => {
  const other = open('global')
  await pool.upsertAccount({ ...account, credits: 10, until: now + minute }, now)
  await other.upsertAccount({ ...account, credits: 80, until: now + minute, modelConfirm: { m: 2 } }, now)
  await pool.counts('cn', now)
  equal(await pool.clearCooldowns('global'), 0)
  equal(await pool.clearModelCooldowns('global', undefined), 0)
  equal(await pool.clearCooldowns('global', uid), 0)
  equal((await pool.counts('cn', now)).cooling, 1)
  equal((await open().getAccount(uid))?.credits, 10)
  equal(await other.clearCooldowns('global'), 1)
  equal((await other.counts('global', now)).healthy, 1)
})

await test('旧账号的快照归属以 SQLite 分片为准', async (pool, sql, open) => {
  const other = open('global')
  writeAccount(sql, uid, 'global', JSON.stringify({ uid }), now)
  equal((await other.getAccount(uid))?.realm, 'global')
  await other.counts('global', now)
  await other.updateBalance(uid, now, balance(80))
  equal((await pool.getCreditsSummary(period)).deltas.accounts.length, 0)
  equal((await other.getCreditsSummary(period)).deltas.accounts[0]?.endCredits, 80)
  equal((await open('global').getAccount(uid))?.realm, 'global')
})

await test('共库日志主键跨分片覆盖时同步修正两端日账与行数', async (pool, sql, open) => {
  const other = open('global')
  const row = { id: 'one', uid, time: now, model: 'm', credit: 5 }
  await pool.appendLog(row)
  await other.appendLog({ ...row, credit: 2 })
  equal((await pool.getCreditsSummary(period)).byModel.length, 0)
  equal((await other.getCreditsSummary(period)).byModel[0]?.credits, 2)
  insertRequestLog(sql, 'cn', { ...row, id: 'two' }, 1)
  equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM request_logs WHERE realm='cn'").one().n, 1)
})

await test('无单位旧库回填不混加不同量纲', async (_pool, sql) => {
  sql.exec('DROP TABLE credit_snapshots')
  sql.exec(`CREATE TABLE credit_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, realm TEXT NOT NULL, uid TEXT NOT NULL, provider TEXT NOT NULL,
    credits REAL NOT NULL, expiring REAL NOT NULL DEFAULT 0, at INTEGER NOT NULL)`)
  for (const [provider, drop] of [['buddy', 5], ['zcode', 500_000], ['gemini', 20], ['cline', 0.5]] as const) {
    sql.exec(`INSERT INTO credit_snapshots (realm, uid, provider, credits, at)
              VALUES ('cn', ?, ?, ?, ?), ('cn', ?, ?, 0, ?)`, provider, provider, drop, now, provider, provider, now + minute)
  }
  migrate(sql)
  migrate(sql)
  const result = queryCreditsPeriodSummary(sql, 'cn', period)
  equal(result.deltas.totalBurned, 5)
  equal(result.trend.at(-1)?.snapshotBurned, 5)
  const units = new Map(result.deltas.accounts.map(a => [a.provider, a.unit]))
  equal(units.get('zcode'), 'token')
  equal(units.get('gemini'), 'percent')
  equal(units.get('cline'), 'usd')
})

await test('空分片参数不覆盖旧账号的有效归属', async () => {
  equal(normalizeAccountState({ uid, realm: 'global' }, '')?.realm, 'global')
})

await test('批量起点倒流只更新展示观测，留待后续顺序观测入账', async (pool, sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.upsertAccount({ ...account, uid: 'b' }, now)
  await pool.updateBalance(uid, now, balance(10))
  // 面板和定时任务遍历到乙之前，独立刷新先写入 90。随后批量查询得到 150，仍传整批起点。
  await pool.updateBalance('b', now + minute, balance(90))
  await pool.getCreditsSummary(period)
  const reopened = open()
  await reopened.counts('cn', now + minute)
  equal(await reopened.updateBalance('b', now, balance(150)), true)
  equal((await open().getAccount('b'))?.credits, 90)
  equal((await open().listAccounts('cn', now + minute)).find(a => a.uid === 'b')?.credits, 150)
  const latest = sql.exec<{ at: number; credits: number }>(
    "SELECT at, credits FROM credit_snapshots WHERE uid='b' ORDER BY at DESC, id DESC LIMIT 1").one()
  equal(latest.credits, 90)
  equal(latest.at, now + minute)
  equal((await reopened.getAccount('b'))?.samples.length, 1)
  await reopened.updateBalance('b', now + 2 * minute, balance(150))
  equal((await open().getAccount('b'))?.displayBalance, undefined)
  const row = (await reopened.getCreditsSummary(period)).deltas.accounts.find(a => a.uid === 'b')!
  equal(row.endCredits, 150)
  equal(row.gained, 60)
  equal(row.samples, 2)
  equal(summarizeCreditDeltas(sql, 'cn', now, now + 2 * minute).totalGained, 60)
})

await test('解冻清空采样后仍拒绝倒流时间戳入账', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + 2 * minute, balance(90))
  await pool.revive(uid, now + 3 * minute)
  equal(await open().updateBalance(uid, now, balance(150)), true)
  equal((await pool.getAccount(uid))?.samples.length, 0)
  equal((await pool.getCreditsSummary(period)).deltas.totalGained, 0)
})

await test('同毫秒交错的旧正余额不能解冻最新零余额', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.applyFailure({ uid, kind: 'hard', now })
  await pool.updateBalance(uid, now, balance(100))
  await pool.updateBalance(uid, now, balance(0))
  equal(await open().clearHardIfRecovered(uid, 100, now), false)
  equal(await pool.clearHardIfRecovered(uid, 100, now + minute), false)
  equal((await pool.getAccount(uid))?.coolKind, 'hard')
  await pool.updateBalance(uid, now + minute, balance(150))
  equal(await pool.clearHardIfRecovered(uid, 150, now + minute), true)
})

await test('过期后有效余额为零不能解冻', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.applyFailure({ uid, kind: 'hard', now })
  await pool.updateBalance(uid, now, { credits: 100, expiring: 100, earliestExpiry: now + minute })
  equal(await pool.clearHardIfRecovered(uid, 100, now + minute), false)
})

await test('新硬冷却使既有恢复失效，倒流批次仅更新展示余额', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + minute, balance(100))
  await pool.applyFailure({ uid, kind: 'hard', now: now + 2 * minute })
  equal(await open().clearHardIfRecovered(uid, 100, now + minute), false)
  equal(await pool.updateBalance(uid, now, balance(90)), true)
  equal(await open().clearHardIfRecovered(uid, 90, now), false)
  equal((await pool.getAccount(uid))?.credits, 100)
  equal((await open().listAccounts('cn', now + 2 * minute))[0]?.credits, 90)
  equal((await pool.getAccount(uid))?.hardBalancePendingSince, now + 2 * minute)
  await pool.updateBalance(uid, now + 3 * minute, balance(90))
  equal(await open().clearHardIfRecovered(uid, 90, now + 3 * minute), true)
})

await test('回填后拒绝旧快照', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid, credits: 100, at: now }
  recordCreditSnapshot(sql, base)
  queryCreditsPeriodSummary(sql, 'cn', period)
  recordCreditSnapshot(sql, { ...base, at: now + 2 * minute, credits: 90 })
  equal(recordCreditSnapshot(sql, { ...base, at: now + minute, credits: 150 }), false)
  equal(summarizeCreditDeltas(sql, 'cn', now, now + 2 * minute).totalBurned, 10)
})

await test('等时变动与日账本样本数一致', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid, credits: 100, at: now }
  recordCreditSnapshot(sql, base)
  queryCreditsPeriodSummary(sql, 'cn', period)
  const last = { ...base, at: now + 2 * minute, credits: 90 }
  recordCreditSnapshot(sql, last)
  equal(recordCreditSnapshot(sql, last), false)
  equal(recordCreditSnapshot(sql, { ...last, expiring: 30, earliestExpiry: now + 5 * minute }), true)
  equal(recordCreditSnapshot(sql, { ...last, credits: 85 }), true)
  const live = queryCreditsPeriodSummary(sql, 'cn', period).deltas.accounts[0]!
  const history = summarizeCreditDeltas(sql, 'cn', now, last.at).accounts[0]!
  equal(live.samples, 4)
  equal(live.samples, history.samples)
  equal(live.burned, 15)
  equal(live.burned, history.burned)
  equal(live.netDelta, live.endCredits - live.startCredits)
})

await test('到期后消费不重复冲抵已过期的桶', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  const expiry = now + minute
  const end = now + 3 * minute
  recordCreditSnapshot(sql, { ...base, at: now, credits: 600, expiring: 100, earliestExpiry: expiry,
    expiryBuckets: [{ expiry, amount: 60 }, { expiry: expiry + minute, amount: 40 }] })
  // 第一桶消费 10，余 50 到期。第二桶消费 20，余 20 到期。最后消费永久额度 30。
  for (const [time, credit] of [[expiry - 1, 10], [expiry, 20], [expiry + minute, 30]] as const) {
    insertRequestLog(sql, 'cn', { uid, model: 'm', time, credit, inputTokens: 1000 })
  }
  recordCreditSnapshot(sql, { ...base, at: end, credits: 470 })
  const row = sql.exec<{ burned: number; expired: number }>(
    'SELECT burned, expired FROM credit_account_daily WHERE day = ?', period.untilDay).one()
  equal(row.burned, 60)
  equal(row.expired, 70)
  equal(summarizeCreditDeltas(sql, 'cn', now, end).totalBurned, 60)
  sql.exec('DELETE FROM credit_account_daily')
  sql.exec('DELETE FROM credit_ledger_meta')
  const rebuilt = queryCreditsPeriodSummary({ exec: sql.exec.bind(sql) } as SqlStorage, 'cn', period).deltas
  equal(rebuilt.totalBurned, 60)
  equal(rebuilt.totalExpired, 70)
  equal(rebuilt.totalNetDelta, -130)
  // 失败请求不属于模型费率样本。
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: expiry - 2, status: 500, credit: 5 })
  equal(queryModelCostRates(sql, 'cn', end)[0]?.deltaCredits, 60)
})

await test('同窗入账抵消部分降幅时保留已知扣费', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  const expiry = now + minute
  recordCreditSnapshot(sql, { ...base, at: now, credits: 600, expiring: 100, earliestExpiry: expiry })
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: expiry + 1, credit: 30 })
  // 临期 100 到期，之后消费 30、入账 60。仅凭快照不能还原全部入账，但已知的 30 不能丢。
  recordCreditSnapshot(sql, { ...base, at: expiry + minute, credits: 530 })
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas.accounts[0]!
  equal(delta.burned, 30)
  equal(delta.netDelta, -70)
  equal(delta.gained - delta.burned - delta.expired, delta.endCredits - delta.startCredits)
})

await test('刷新前的水位不把自然到期计为消耗', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 1000, expiring: 600, earliestExpiry: now + minute })
  const state = (await pool.getAccount(uid))!
  equal(computeAccountUsedPct(state, now + minute).usedPct, 0)
  equal(state.ceilingPeakCredits, 1000)
})

for (const deduct of [false, true]) {
  await test(deduct ? '实时扣费先清到期桶也要还原风控基线' : '自然到期后连续刷新不误熔断', async (pool, _sql, open) => {
    await pool.upsertAccount(account, now)
    await pool.updateBalance(uid, now, { credits: 1000, expiring: 600, earliestExpiry: now + minute })
    if (deduct) await pool.noteSuccess(uid, now + minute, undefined, 'm', 10)
    const remaining = deduct ? 390 : 400
    await pool.updateBalance(uid, now + 2 * minute, balance(remaining))
    const reopened = open()
    await reopened.updateBalance(uid, now + 3 * minute, balance(remaining))
    const state = (await reopened.getAccount(uid))!
    equal(state.coolKind, '')
    equal(computeAccountUsedPct(state, now + 3 * minute).usedPct, deduct ? 2.5 : 0)
    equal((await reopened.getCreditsSummary(period)).deltas.totalExpired, 600)
    // 剥离过期量后，真实的 20% 消耗仍须命中。
    await reopened.updateBalance(uid, now + 4 * minute, balance(320))
    equal((await reopened.getAccount(uid))?.coolKind, 'soft')
  })
}

await test('中途领到的临期额度到期不冲减更早的永久积分，真实消费仍熔断', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(100))
  await pool.updateBalance(uid, now + minute, { credits: 200, expiring: 100, earliestExpiry: now + 2 * minute })
  await open().updateBalance(uid, now + 2 * minute, balance(100))
  await open().updateBalance(uid, now + 3 * minute, balance(70))
  const state = (await pool.getAccount(uid))!
  equal(state.samples.map(s => s.credits).join(), '100,100,100,70')
  equal(state.coolKind, 'soft')
})

await test('分批领取与实时扣费只调整对应批次的剩余额度', async (pool, _sql, open) => {
  const first = now + 2 * minute
  const second = now + 3 * minute
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 130, expiring: 30, earliestExpiry: first })
  await pool.updateBalance(uid, now + minute, { credits: 230, expiring: 130, earliestExpiry: first,
    packages: [{ expiry: first, amount: 30 }, { expiry: second, amount: 100 }] })
  await pool.noteSuccess(uid, first, undefined, 'm', 10)
  await open().updateBalance(uid, second, balance(100))
  equal((await pool.getAccount(uid))?.samples.map(s => s.credits).join(), '100,110,100')
})

await test('兼容无桶旧采样，追加前同毫秒的上一条也要结算', async (pool) => {
  await pool.upsertAccount({ ...account, credits: 200, creditsExpiring: 100, creditsEarliestExpiry: now,
    samples: [{ at: now - minute, credits: 100 }, { at: now, credits: 200 }] }, now)
  await pool.updateBalance(uid, now, balance(100))
  equal((await pool.getAccount(uid))?.samples.map(s => s.credits).join(), '100,100,100')
})

await test('亚毫秒到期时间先归一再判断，当前毫秒内不生成临期桶', async () => {
  const buckets = extractExpiryBuckets([{ expiry: now + 0.9, amount: 30 }, { expiry: now + 1.8, amount: 5 }],
    35, now + 0.9, now)
  equal(buckets.length, 1)
  equal(buckets[0]?.expiry, now + 1)
  equal(extractExpiryBuckets(undefined, 10, now + 0.5, now).length, 0)
})

await test('极大有限峰值在到期预览和落盘结算后均为有限数', async (pool, _sql, open) => {
  const st = { ...account, credits: 1000, creditsExpiring: 100, creditsEarliestExpiry: now,
    ceilingPeakCredits: Number.MAX_VALUE }
  equal(computeAccountUsedPct(st, now).usedPct, 100)
  equal(computeAccountUsedPct(st, now).peakCredits, Number.MAX_VALUE)
  await pool.upsertAccount(st, now)
  await pool.updateBalance(uid, now, balance(900))
  equal((await open().getAccount(uid))?.ceilingPeakCredits, Number.MAX_VALUE)
})

await test('快照总额不变但临期子集改变仍落盘并按剩余额度结算', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid, credits: 600, earliestExpiry: now + minute }
  recordCreditSnapshot(sql, { ...base, expiring: 100, at: now })
  equal(recordCreditSnapshot(sql, { ...base, expiring: 40, at: now + 1 }), true)
  equal(recordCreditSnapshot(sql, { ...base, expiring: 40, at: now + 2 }), false)
  recordCreditSnapshot(sql, { ...base, credits: 500, expiring: 0, earliestExpiry: 0, at: now + minute })
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas
  equal(delta.totalExpired, 40)
  equal(delta.totalBurned, 60)
})

await test('节流区分省略临期子集和显式清零', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid, credits: 600 }
  recordCreditSnapshot(sql, { ...base, expiring: 100, at: now })
  equal(recordCreditSnapshot(sql, { ...base, at: now + 1 }), false)
  equal(recordCreditSnapshot(sql, { ...base, expiring: 0, at: now + 2 }), true)
  equal(recordCreditSnapshot(sql, { ...base, expiring: 0, at: now + 3 }), false)
})

await test('导出差分函数过滤窗外、非法及负扣费，乱序输入不变且结果守恒', async () => {
  const first = now + minute
  const second = now + 2 * minute
  const prev = { ...balance(600), expiring: 100, earliestExpiry: first, at: now,
    expiryBuckets: [{ expiry: first, amount: 60 }, { expiry: second, amount: 40 }] }
  const curr = { ...balance(470), at: second }
  const logs = Object.freeze([{ time: second, credit: 30 }, { time: first, credit: 20 }, { time: first - 1, credit: 10 }])
  const bad = [{ time: now, credit: 90 }, { time: now - 1, credit: 20 }, { time: second + 1, credit: 50 },
    { time: NaN, credit: 1 }, { time: Infinity, credit: 1 }, { time: first, credit: -80 },
    { time: first, credit: 0 }, { time: first, credit: Infinity }, { time: first, credit: NaN }]
  for (const entries of [logs, ...bad.map(entry => [entry, ...logs.slice().reverse()]), [...bad, ...logs]]) {
    const step = computeSnapshotStepDelta(prev, curr, 'buddy', entries)
    equal(step.burned, 60)
    equal(step.expired, 70)
    equal(step.gained - step.burned - step.expired, -130)
  }
  equal(logs[0]?.time, second)
})

await test('已知消费超过净降幅时保留消费下限并排除混合入账费率样本', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  const expiry = now + minute
  recordCreditSnapshot(sql, { ...base, credits: 600, expiring: 100, earliestExpiry: expiry, at: now })
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: expiry + 1, credit: 30, inputTokens: 2000 })
  recordCreditSnapshot(sql, { ...base, credits: 590, at: expiry + 2 })
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas.accounts[0]!
  equal(delta.burned, 30)
  equal(delta.gained, 20)
  equal(delta.expired, 0)
  equal(delta.netDelta, -10)
  equal(delta.startCredits + delta.gained - delta.burned - delta.expired, delta.endCredits)
  equal(queryModelCostRates(sql, 'cn', expiry + 2).length, 0)
})

await test('无到期桶的同窗入账仍保留已记录消费，费率不能用净差反推', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  recordCreditSnapshot(sql, { ...base, credits: 100, at: now })
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: now + 1, credit: 30, inputTokens: 2000 })
  recordCreditSnapshot(sql, { ...base, credits: 90, at: now + 2 })
  equal(queryCreditsPeriodSummary(sql, 'cn', period).deltas.totalBurned, 30)
  equal(queryModelCostRates(sql, 'cn', now + 2).length, 0)
})

await test('同毫秒仅切换单位不把五万 Token 改标为积分', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'zcode', uid, unit: 'token' } as const
  recordCreditSnapshot(sql, { ...base, credits: 500000, at: now })
  recordCreditSnapshot(sql, { ...base, credits: 450000, at: now + 1 })
  recordCreditSnapshot(sql, { ...base, credits: 450000, unit: 'credit', at: now + 1 })
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas
  equal(delta.totalBurned, 0)
  equal(delta.segments?.find(r => r.unit === 'token')?.burned, 50000)
  equal(delta.accounts.find(r => r.unit === 'credit')?.burned, 0)
})

await test('多次切换单位后再跨日，实时与回填按连续同单位区间隔离', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'zcode', uid }
  for (const [offset, unit, credits] of [[0, 'token', 500000], [1, 'token', 450000],
    [2, 'credit', 100], [3, 'credit', 90], [4, 'token', 200], [5, 'token', 150],
    [minute, 'credit', 30], [minute + 1, 'credit', 27]] as const) {
    recordCreditSnapshot(sql, { ...base, at: now + offset, credits, unit })
  }
  const check = () => {
    const { deltas, trend } = queryCreditsPeriodSummary(sql, 'cn', period)
    equal(deltas.totalBurned, 13)
    equal(deltas.totalNetDelta, -13)
    equal(deltas.totalGained, 0)
    equal(deltas.accounts.length, 1)
    equal(deltas.segments!.filter(a => a.unit === 'token').reduce((s, r) => s + r.burned, 0), 50050)
    equal(deltas.segments!.reduce((s, r) => s + r.samples, 0), 8)
    for (const row of deltas.accounts) equal(row.netDelta, row.endCredits - row.startCredits)
    equal(trend.map(t => t.snapshotBurned).join(), '10,3')
  }
  const before = sql.exec<{ sum: number }>("SELECT SUM(burned) AS sum FROM credit_account_daily WHERE unit='credit'").one()
  equal(before.sum, 13)
  check()
  sql.exec('DELETE FROM credit_account_daily')
  sql.exec('DELETE FROM credit_ledger_meta')
  ensureCreditLedgersBackfilled({ exec: sql.exec.bind(sql) } as SqlStorage, 'cn')
  check()
  const legacy = summarizeCreditDeltas(sql, 'cn', now, now + 2 * minute)
  equal(legacy.totalBurned, 13)
  equal(legacy.totalGained, 0)
})

await test('切换单位不制造模型费率、软冷却或水位消耗', async (pool, sql) => {
  await pool.upsertAccount({ ...account, provider: 'zcode' }, now)
  await pool.updateBalance(uid, now, { ...balance(500000), unit: 'token' })
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: now + 1, inputTokens: 2000 })
  await pool.updateBalance(uid, now + 2, { ...balance(90), unit: 'credit' })
  const state = (await pool.getAccount(uid))!
  equal(state.coolKind, '')
  equal(computeAccountUsedPct(state, now + 2).usedPct, 0)
  equal(queryModelCostRates(sql, 'cn', now + 2).length, 0)
})

await test('旧主键日表幂等升级，不覆盖没有快照的存量异单位累计', async (_pool, sql) => {
  sql.exec('DROP TABLE credit_account_daily')
  sql.exec(`CREATE TABLE credit_account_daily (realm TEXT, day TEXT, uid TEXT, provider TEXT, unit TEXT,
    burned REAL, gained REAL, expired REAL, net_delta REAL, start_credits REAL, end_credits REAL,
    samples INTEGER, updated_at INTEGER, PRIMARY KEY (realm, day, uid))`)
  sql.exec(`INSERT INTO credit_account_daily VALUES ('cn', '2026-12-28', 'a', 'zcode', 'token',
    50000, 0, 0, -50000, 500000, 450000, 2, ?)`, now - 1)
  migrate(sql)
  migrate(sql)
  recordCreditSnapshot(sql, { realm: 'cn', provider: 'zcode', uid, unit: 'credit', credits: 100, at: now })
  recordCreditSnapshot(sql, { realm: 'cn', provider: 'zcode', uid, unit: 'credit', credits: 97, at: now + 1 })
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas
  equal(delta.totalBurned, 3)
  equal(delta.segments?.find(r => r.unit === 'token')?.burned, 50000)
})

await test('已显式标为积分的旧库不按供应商强改单位', async (_pool, sql) => {
  sql.exec('DROP TABLE credit_snapshots')
  sql.exec(`CREATE TABLE credit_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, realm TEXT, uid TEXT, provider TEXT, credits REAL,
    expiring REAL DEFAULT 0, unit TEXT NOT NULL DEFAULT 'credit', at INTEGER)`)
  sql.exec(`INSERT INTO credit_snapshots (realm, uid, provider, credits, unit, at)
    VALUES ('cn', 'a', 'zcode', 50, 'credit', ?), ('cn', 'a', 'zcode', 40, 'credit', ?)`, now, now + 1)
  migrate(sql)
  equal(queryCreditsPeriodSummary(sql, 'cn', period).deltas.totalBurned, 10)
})

await test('显式积分单位覆盖供应商默认值，费率仍须排除混合入账', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'zcode', uid, unit: 'credit' } as const
  recordCreditSnapshot(sql, { ...base, credits: 50, at: now })
  insertRequestLog(sql, 'cn', { uid, model: 'm', credit: 30, time: now + 1, inputTokens: 2000 })
  recordCreditSnapshot(sql, { ...base, credits: 40, at: now + 2 })
  equal(queryModelCostRates(sql, 'cn', now + 2).length, 0)
})

await test('已有二版回填标志的旧日账本只校正可验证的到期误分类', async (pool, sql) => {
  sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now)
  for (const id of ['complete', 'pruned', 'partial']) {
    await oldLedger(pool, sql, 10, 30, id)
  }
  // 旧算法将到期后的 30 也从到期桶扣除，导致当天多报 30。另两行的日志分别全部或部分丢失。
  sql.exec("UPDATE credit_account_daily SET burned=70, expired=60 WHERE day='2026-12-29'")
  sql.exec("DELETE FROM request_logs WHERE uid='pruned' OR (uid='partial' AND credit=10)")
  ensureCreditLedgersBackfilled(sql, 'cn')
  // 更换缓存键，验证持久化标志可独立阻止重复执行。
  const reopened = { exec: sql.exec.bind(sql) } as SqlStorage
  ensureCreditLedgersBackfilled(reopened, 'cn')
  equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM credit_ledger_meta WHERE key='account_daily_timing_v3'").one().n, 1)
  const rows = sql.exec<{ uid: string; burned: number; expired: number }>(
    "SELECT uid, burned, expired FROM credit_account_daily WHERE day='2026-12-29' ORDER BY uid").toArray()
  equal(rows.map(r => r.burned).join(), '40,70,70')
  equal(rows.map(r => r.expired).join(), '90,60,60')
  equal(queryCreditsPeriodSummary(sql, 'cn', period).deltas.totalNetDelta, -390)
})

await test('只有到期合计的兼容调用不追溯到领取前的采样', async () => {
  const values = [100, 200, 100].map((credits, i) => ({ credits, at: now + i }))
  const adjusted = adjustSamplesForExpiredDrop(values, 100, now + 2)
  equal(adjusted.map(s => s.credits).join(), '100,100,100')
  equal(values[1]?.credits, 200)
})

await test('已知到期及消费总额超过降幅时不能作为纯扣费费率样本', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  const expiry = now + minute
  recordCreditSnapshot(sql, { ...base, credits: 600, expiring: 100, earliestExpiry: expiry, at: now })
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: expiry + 1, credit: 30, inputTokens: 2000 })
  recordCreditSnapshot(sql, { ...base, credits: 530, at: expiry + 2 })
  equal(queryModelCostRates(sql, 'cn', expiry + 2).length, 0)
})

await test('与前一快照同毫秒的迟到日志不能重复记入下个窗口', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  recordCreditSnapshot(sql, { ...base, at: now, credits: 600 })
  recordCreditSnapshot(sql, { ...base, at: now + 1, credits: 570, expiring: 70, earliestExpiry: now + 2 })
  insertRequestLog(sql, 'cn', { uid, model: 'm', time: now + 1, credit: 30 })
  recordCreditSnapshot(sql, { ...base, at: now + 2, credits: 500 })
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas
  equal(delta.totalExpired, 70)
  equal(delta.totalBurned, 30)
  equal(summarizeCreditDeltas(sql, 'cn', now, now + 2).totalBurned, 30)
})

await test('迟到的正余额不能凭倒流时间解冻已确认的零余额', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.applyFailure({ uid, kind: 'hard', now })
  await pool.updateBalance(uid, now + 1, balance(0))
  await pool.updateBalance(uid, now, balance(100))
  equal(await open().clearHardIfRecovered(uid, 100, now), false)
  equal((await pool.getAccount(uid))?.samples.at(-1)?.credits, 0)
  await pool.updateBalance(uid, now + 2, balance(100))
  equal(await pool.clearHardIfRecovered(uid, 100, now + 2), true)
})

await test('复活与手动清冷却不在数据库残留待确认标记', async (pool, sql) => {
  await pool.upsertAccount(account, now)
  for (const revive of [true, false]) {
    await pool.applyFailure({ uid, kind: 'hard', now })
    if (revive) await pool.revive(uid, now)
    else await pool.clearCooldowns('cn', uid)
    const raw = sql.exec<{ state: string }>('SELECT state FROM accounts WHERE uid=?', uid).one().state
    equal(JSON.parse(raw).hardBalancePendingSince, undefined)
  }
})

for (const details of [true, false]) {
  await test(details ? '写入时已到期的明细不能解冻' : '写入时已到期的合计不能解冻', async (pool, sql, open) => {
    await pool.upsertAccount(account, now)
    await pool.applyFailure({ uid, kind: 'hard', now })
    await pool.updateBalance(uid, now, { credits: 100, expiring: 100, earliestExpiry: now,
      packages: details ? [{ amount: 100, expiry: now + 0.9 }] : undefined })
    equal(await open().clearHardIfRecovered(uid, 100, now), false)
    const state = (await pool.getAccount(uid))!
    equal(state.credits, 0)
    equal(state.creditsExpiring, 0)
    equal(state.creditsEarliestExpiry, 0)
    equal(sql.exec<{ credits: number }>('SELECT credits FROM credit_snapshots').one().credits, 0)
  })
}

await test('部分过期只扣已到期的批次，保留永久与后续批次', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 200, expiring: 100, earliestExpiry: now - 1,
    packages: [{ amount: 100, expiry: 0 }, { amount: 15, expiry: now - 1 }, { amount: 25, expiry: now },
      { amount: 60, expiry: now + minute }] })
  const state = (await pool.getAccount(uid))!
  equal(state.credits, 160)
  equal(state.creditsExpiring, 60)
  equal(state.creditsEarliestExpiry, now + minute)
})

for (const source of ['明细', '合计', '缺失']) {
  await test('升级后无桶采样按历史快照恢复，不误熔断，快照' + source, async (pool, sql, open) => {
    const expiry = now + minute
    const buckets = [{ expiry, amount: 100 }]
    const samples = [now, now + 1].map(at => ({ at, credits: 200 }))
    await pool.upsertAccount({ ...account, credits: 200, creditsExpiring: 100, creditsEarliestExpiry: expiry,
      samples, expiryBuckets: buckets }, now)
    if (source !== '缺失') {
      for (const s of samples) {
        recordCreditSnapshot(sql, { ...s, realm: 'cn', provider: 'buddy', uid,
          expiring: 100, earliestExpiry: expiry, expiryBuckets: source === '明细' ? buckets : [] }, 0)
      }
    }
    await open().updateBalance(uid, expiry, balance(100))
    const state = (await pool.getAccount(uid))!
    equal(state.coolKind, '')
    if (source !== '缺失') equal(state.samples.map(s => s.credits).join(), '100,100,100')
  })
}

await test('合计刷新保留多个有效到期桶和分次到期口径', async (pool, _sql, open) => {
  const expiry = now + minute
  const packages = [{ amount: 40, expiry }, { amount: 60, expiry: expiry + minute }]
  await pool.upsertAccount(account, now)
  const total = { credits: 200, expiring: 100, earliestExpiry: expiry }
  await pool.updateBalance(uid, now, { ...total, packages })
  await open().updateBalance(uid, now + 1, total)
  equal((await pool.getAccount(uid))?.expiryBuckets?.length, 2)
  await pool.updateBalance(uid, expiry, { credits: 160, expiring: 60, earliestExpiry: expiry + minute })
  await open().updateBalance(uid, expiry + minute, balance(100))
  const state = (await pool.getAccount(uid))!
  equal(state.samples.map(s => s.credits).join(), '100,100,100,100')
  equal(state.coolKind, '')
  equal((await pool.getCreditsSummary(period)).deltas.totalExpired, 100)
})

await test('合计与余额同步减少时保留后续批次，不把剩余临期全部归给首桶', async (pool, _sql, open) => {
  const expiry = now + minute
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 200, expiring: 100, earliestExpiry: expiry,
    packages: [{ amount: 40, expiry }, { amount: 60, expiry: expiry + minute }] })
  await pool.updateBalance(uid, now + 1, { credits: 190, expiring: 90, earliestExpiry: expiry })
  equal((await open().getAccount(uid))?.expiryBuckets?.map(b => b.amount).join(), '30,60')
  await pool.updateBalance(uid, expiry, { credits: 160, expiring: 60, earliestExpiry: expiry + minute })
  await open().updateBalance(uid, expiry + minute, balance(100))
  const state = (await pool.getAccount(uid))!
  equal(state.samples.map(s => s.credits).join(), '110,100,100,100')
  equal(state.coolKind, '')
  equal(state.ceilingPeakCredits, 110)
})

await test('先通过刷新确认旧桶耗尽，再同到期补发也不能冲掉原峰值', async (pool, _sql, open) => {
  const total = { credits: 200, expiring: 10, earliestExpiry: now + minute }
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, total)
  await pool.updateBalance(uid, now + 1, balance(190))
  await open().updateBalance(uid, now + 2, total)
  equal(computeAccountUsedPct((await pool.getAccount(uid))!, now + minute).peakCredits, 200)
  await pool.updateBalance(uid, now + minute, balance(190))
  equal((await open().getAccount(uid))?.ceilingPeakCredits, 200)
})

await test('同到期时刻消费后补发不得把真实消费冲成自然过期', async (pool, _sql, open) => {
  const expiry = now + minute
  const total = { credits: 200, expiring: 60, earliestExpiry: expiry }
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, total)
  await pool.noteSuccess(uid, now + 1, undefined, 'm', 50)
  await open().updateBalance(uid, now + 2, total)
  equal(computeAccountUsedPct((await pool.getAccount(uid))!, expiry).peakCredits, 190)
  await open().updateBalance(uid, expiry, balance(140))
  const state = (await pool.getAccount(uid))!
  equal(state.samples.map(s => s.credits).join(), '190,140,140')
  equal(state.ceilingPeakCredits, 190)
  equal(state.coolKind, 'soft')
})

await test('永久峰值不受后来低水位新增的临期额度影响', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(1000))
  await pool.noteSuccess(uid, now + 1, undefined, 'm', 800)
  await open().updateBalance(uid, now + 2, { credits: 250, expiring: 50, earliestExpiry: now + minute })
  const preview = computeAccountUsedPct((await open().getAccount(uid))!, now + minute)
  equal(preview.peakCredits, 1000)
  equal(preview.usedPct, 80)
  await pool.updateBalance(uid, now + minute, balance(200))
  equal((await open().getAccount(uid))?.ceilingPeakCredits, 1000)
  await pool.revive(uid, now + minute)
  equal((await open().getAccount(uid))?.ceilingPeakExpiryBuckets, undefined)
})

await test('同毫秒整百万赠包清零仅适用无到期依据的 ZCode 令牌', async (_pool, sql) => {
  for (const unit of ['token', 'credit'] as const) {
    const base = { realm: 'cn', provider: 'zcode', uid: unit, unit, at: now }
    recordCreditSnapshot(sql, { ...base, credits: 108000000 })
    recordCreditSnapshot(sql, { ...base, credits: 8000000 })
  }
  const rows = queryCreditsPeriodSummary(sql, 'cn', period).deltas.accounts
  equal(rows.find(r => r.unit === 'token')?.expired, 100000000)
  equal(rows.find(r => r.unit === 'token')?.burned, 0)
  equal(rows.find(r => r.unit === 'credit')?.burned, 100000000)
})

await test('余额及单笔扣费先量化到微积分再分配差额', async (pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  const prev = { ...base, ...balance(100), at: now }
  const curr = { ...base, ...balance(99.8), at: now + 2 }
  const charge = { time: now + 1, credit: 0.2000005 }
  const step = computeSnapshotStepDelta(prev, curr, 'buddy', [charge])
  equal(step.burned, 0.200001)
  equal(step.gained, 0.000001)
  recordCreditSnapshot(sql, prev)
  await pool.appendLog({ uid, model: 'm', ...charge })
  recordCreditSnapshot(sql, curr)
  const result = await pool.getCreditsSummary(period)
  equal(result.deltas.totalNetDelta, -0.2)
  equal(result.deltas.totalGained, 0.000001)
  equal(result.byAccount[0]?.credits, 0.200001)
  equal(sql.exec<{ credit: number }>('SELECT credit FROM request_logs').one().credit, 0.200001)
  await pool.upsertAccount({ ...account, credits: 100 }, now)
  await pool.noteSuccess(uid, now + 1, undefined, 'm', charge.credit)
  equal((await pool.getAccount(uid))?.credits, 99.799999)
})

await test('极大有限余额跨窗口不会因量化溢出', async (_pool, sql) => {
  const prev = { realm: 'cn', provider: 'buddy', uid, ...balance(Number.MAX_VALUE), at: now }
  const curr = { ...prev, credits: 0, at: now + 1 }
  const step = computeSnapshotStepDelta(prev, curr, 'buddy')
  equal(step.burned, Number.MAX_VALUE)
  equal(step.gained, 0)
  recordCreditSnapshot(sql, prev)
  recordCreditSnapshot(sql, curr)
  const delta = queryCreditsPeriodSummary(sql, 'cn', period).deltas
  equal(delta.totalBurned, Number.MAX_VALUE)
  equal(delta.totalNetDelta, -Number.MAX_VALUE)
})

await test('超过九十天裁剪后的断档保留真实端点，展示合计仍守恒', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  const later = now + 91 * 86400000
  recordCreditSnapshot(sql, { ...base, at: now, credits: 1000 })
  recordCreditSnapshot(sql, { ...base, at: now + 1, credits: 900 })
  recordCreditSnapshot(sql, { ...base, uid: 'other', at: later, credits: 1 })
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots WHERE uid=?', uid).one().n, 0)
  recordCreditSnapshot(sql, { ...base, at: later, credits: 100 })
  recordCreditSnapshot(sql, { ...base, at: later + 1, credits: 80 })
  const { accounts, segments } = queryCreditsPeriodSummary(sql, 'cn', { ...period, untilDay: '2027-04-01' }).deltas
  const row = accounts.find(a => a.uid === uid)!
  equal(row.endCredits - row.startCredits, -120)
  equal(row.netDelta, -120)
  equal(segments?.filter(a => a.uid === uid).map(a => a.startCredits + '/' + a.endCredits).join(), '1000/900,100/80')
})

await test('面板按账号合并时只累加标准积分，原始分段独立保留', async (pool, sql) => {
  for (const [i, credits] of [500000, 450000, 100, 90, 200, 150].entries()) {
    recordCreditSnapshot(sql, { realm: 'cn', provider: 'zcode', uid, credits, at: now + i,
      unit: i === 2 || i === 3 ? 'credit' : 'token' })
  }
  const result = await pool.getCreditsSummary(period)
  // 复用面板按账号累加、任一段为积分即标记为积分的合并规则。
  const merged = new Map<string, typeof result.deltas.accounts[number]>()
  for (const row of result.deltas.accounts) {
    const hit = merged.get(row.uid)
    if (!hit) merged.set(row.uid, { ...row })
    else {
      for (const k of ['startCredits', 'endCredits', 'burned', 'gained', 'expired', 'netDelta', 'samples'] as const) {
        hit[k] = Math.round((hit[k] + row[k]) * 1e6) / 1e6
      }
      if (row.unit === 'credit') hit.unit = 'credit'
    }
  }
  const total = [...merged.values()].reduce((sum, r) => sum + (r.unit === 'credit' ? r.burned : 0), 0)
  equal(total, 10)
  equal(merged.get(uid)?.startCredits, 100)
  equal(merged.get(uid)?.endCredits, 90)
  equal(result.deltas.accounts.length, 1)
  equal(result.deltas.segments?.length, 3)
  equal(result.deltas.totalBurned, total)
  equal(result.trend[0]?.snapshotBurned, total)
})

// 直接还原旧版落库形态，避免建夹具时触发新版的首次写入校正。
async function oldLedger(pool: AccountPoolDO, sql: SqlStorage, before: number, after: number, id = uid) {
  const expiry = now + minute
  sql.exec(`INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, earliest_expiry, unit, at)
    VALUES ('cn', ?, 'buddy', 600, 100, ?, 'credit', ?), ('cn', ?, 'buddy', 470, 0, 0, 'credit', ?)`,
    id, expiry, now, id, expiry + 2)
  await pool.appendLog({ uid: id, model: 'm', credit: before, time: now + 1 })
  await pool.appendLog({ uid: id, model: 'm', credit: after, time: expiry + 1 })
  const expired = Math.max(0, 100 - before - after)
  sql.exec(`INSERT INTO credit_account_daily (realm,day,uid,provider,unit,burned,gained,expired,net_delta,
    start_credits,end_credits,samples,updated_at) VALUES
    ('cn','2026-12-28',?,'buddy','credit',0,0,0,0,600,600,1,?),
    ('cn','2026-12-29',?,'buddy','credit',?,0,?,-130,600,470,1,?)`,
    id, now, id, 130 - expired, expired, expiry + 2)
}

for (const decimal of [false, true]) {
  await test(decimal ? '有二版标记时小数扣费不阻断整日校正' : '未查询过周期汇总的旧库也校正到期分类', async (pool, sql) => {
    await oldLedger(pool, sql, 10, 30)
    sql.exec("UPDATE credit_account_daily SET burned=70, expired=60 WHERE day='2026-12-29'")
    if (decimal) {
      sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now)
      await pool.appendLog({ uid, model: 'm', credit: 0.2, time: now + minute + 3 })
      sql.exec(`INSERT INTO credit_snapshots (realm,uid,provider,credits,unit,at)
        VALUES ('cn','a','buddy',469.8,'credit',?)`, now + minute + 4)
      sql.exec(`UPDATE credit_account_daily SET burned=70.2, net_delta=-130.2, end_credits=469.8, samples=2
        WHERE day='2026-12-29'`)
    }
    const result = await pool.getCreditsSummary(period)
    equal(result.deltas.totalBurned, decimal ? 40.2 : 40)
    equal(result.deltas.totalExpired, 90)
    equal(result.deltas.totalNetDelta, decimal ? -130.2 : -130)
  })
}

await test('没有二版标记且样本数不足时先检查跨日裁剪再决定是否重建', async (pool, sql) => {
  await oldLedger(pool, sql, 30, 100)
  sql.exec("UPDATE credit_account_daily SET samples=0 WHERE day='2026-12-29'")
  sql.exec('DELETE FROM request_logs WHERE credit=30')
  const result = await pool.getCreditsSummary(period)
  equal(result.deltas.totalBurned, 130)
  equal(result.deltas.totalExpired, 0)
})

await test('旧库异单位混算且快照完整时按单位分段重建', async (pool, sql) => {
  sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now)
  for (const [i, credits] of [500000, 450000, 100, 90].entries()) {
    sql.exec(`INSERT INTO credit_snapshots (realm,uid,provider,credits,unit,at) VALUES ('cn',?,'zcode',?,?,?)`,
      uid, credits, i < 2 ? 'token' : 'credit', now + i)
  }
  sql.exec('DROP TABLE credit_account_daily')
  sql.exec(`CREATE TABLE credit_account_daily (realm TEXT, day TEXT, uid TEXT, provider TEXT, unit TEXT,
    burned REAL, gained REAL, expired REAL, net_delta REAL, start_credits REAL, end_credits REAL,
    samples INTEGER, updated_at INTEGER, PRIMARY KEY (realm, day, uid))`)
  sql.exec(`INSERT INTO credit_account_daily VALUES ('cn','2026-12-28','a','zcode','credit',
    499910,0,0,-499910,500000,90,4,?)`, now + 3)
  migrate(sql)
  const result = await pool.getCreditsSummary(period)
  equal(result.deltas.totalBurned, 10)
  equal(result.deltas.segments?.map(a => a.burned).join(), '50000,10')
  migrate(sql)
  equal(queryCreditsPeriodSummary({ exec: sql.exec.bind(sql) } as SqlStorage, 'cn', period).deltas.totalBurned, 10)
})

// 仅在本地服务端执行，验证真实 SQLite 适配器的返回值与 HTTP 路由的批量调用时序。
await test('真实追加一万零一条日志触发滚动裁剪，升级不得改写原消费分类', async (pool, sql, open) => {
  sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now)
  await oldLedger(pool, sql, 30, 100)
  for (let i = 0; i < 9999; i++) await pool.appendLog({ uid: 'other', model: 'm', time: now + minute + 10 + i })
  const kept = sql.exec<{ n: number; total: number }>('SELECT COUNT(*) AS n, SUM(credit) AS total FROM request_logs').one()
  equal(kept.n, 10000)
  equal(kept.total, 100)
  equal(sql.exec<{ total: number }>('SELECT SUM(credits) AS total FROM credit_usage_daily').one().total, 130)
  const result = await open().getCreditsSummary(period)
  equal(result.deltas.totalBurned, 130)
  equal(result.deltas.totalExpired, 0)
})

await test('实时扣费时间跨重启保留，晚于批次起点的扣费阻止提前入账', async (pool, sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(100))
  await pool.noteSuccess(uid, now + 3, undefined, 'm', 10)
  await pool.noteSuccess(uid, now + 1, undefined, 'm', 1)
  await open().updateBalance(uid, now + 2, balance(89))
  equal((await open().getAccount(uid))?.samples.length, 1)
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots').one().n, 1)
  await pool.updateBalance(uid, now + 3, balance(89))
  equal((await pool.getCreditsSummary(period)).deltas.totalBurned, 11)
})

await test('免费成功、失败请求和其他账号的扣费不阻挡顺序观测', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(100))
  await pool.noteSuccess(uid, now + 2, undefined, 'm', 0)
  await pool.appendLog({ uid, time: now + 2, status: 500, credit: 10 })
  await pool.appendLog({ uid: 'b', time: now + 2, credit: 10 })
  await pool.updateBalance(uid, now + 1, balance(90))
  equal((await pool.getAccount(uid))?.samples.length, 2)
})

await test('倒流切换单位仅更新展示余额，零余额不能误解冻', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.applyFailure({ uid, kind: 'hard', now })
  await pool.updateBalance(uid, now + 1, { ...balance(0), unit: 'credit' })
  const trusted = (await pool.getAccount(uid))!
  await open().updateBalance(uid, now, { ...balance(100), unit: 'token', isPaid: true })
  equal(await pool.clearHardIfRecovered(uid, 100, now), false)
  const { displayBalance, ...saved } = (await open().getAccount(uid))!
  equal(JSON.stringify(saved), JSON.stringify(trusted))
  equal(displayBalance?.credits, 100)
  equal(displayBalance?.balanceUnit, 'token')
})

await test('复活后倒流正余额不得清掉新硬冷却的待确认标记', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + 1, balance(0))
  await pool.revive(uid, now + 2)
  await pool.applyFailure({ uid, kind: 'hard', now: now + 3 })
  await open().updateBalance(uid, now, balance(100))
  equal(await pool.clearHardIfRecovered(uid, 100, now), false)
  equal((await open().getAccount(uid))?.hardBalancePendingSince, now + 3)
})

for (const expired of [false, true]) {
  await test(expired ? '采样清空后回查已到期快照阻止解冻' : '采样清空后回查零余额快照阻止解冻', async (pool, sql) => {
    recordCreditSnapshot(sql, { realm: 'cn', provider: 'buddy', uid, at: now,
      credits: expired ? 100 : 0, expiring: expired ? 100 : 0, earliestExpiry: expired ? now + 1 : 0 })
    await pool.upsertAccount({ ...account, credits: 100, coolKind: 'hard', until: now + minute }, now)
    equal(await pool.clearHardIfRecovered(uid, 100, now + 1), false)
  })
}

await test('倒流无桶余额不能删除可信到期桶或制造软冷却', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + 2, { credits: 200, expiring: 100, earliestExpiry: now + 10 })
  const prior = (await pool.getAccount(uid))!
  await open().updateBalance(uid, now + 1, balance(100))
  const { displayBalance, ...saved } = (await pool.getAccount(uid))!
  equal(JSON.stringify(saved), JSON.stringify(prior))
  equal(displayBalance?.credits, 100)
  equal(displayBalance?.expiryBuckets.length, 0)
  await open().updateBalance(uid, now + 11, balance(100))
  const s = (await pool.getAccount(uid))!
  equal(s.coolKind, '')
  equal(s.samples.map(x => x.credits).join(), '100,100')
})

await test('倒流高余额不拉升可信峰值', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + 2, balance(100))
  await pool.updateBalance(uid, now + 1, balance(1000))
  equal((await open().getAccount(uid))?.ceilingPeakCredits, 100)
  await pool.updateBalance(uid, now + 3, balance(100))
  equal(computeAccountUsedPct((await pool.getAccount(uid))!, now + 3).usedPct, 0)
})

await test('倒流展示余额不能提前影响到期水位或在实时扣费时重复扣掉到期额', async (pool, _sql, open) => {
  const expiry = now + minute
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + 2, { credits: 200, expiring: 100, earliestExpiry: expiry })
  await pool.updateBalance(uid, now + 1, balance(100))
  const state = (await open().getAccount(uid))!
  equal(computeAccountUsedPct(state, expiry).usedPct, 0)
  equal(computeAccountUsedPct(state).usedPct, 0)
  equal(resolveEffectiveCredits(state, expiry).credits, 100)
  equal(resolveEffectiveCredits(state, expiry).expiredUnrefreshed, 100)
  equal(resolveEffectiveCredits((await open().listAccounts('cn', expiry))[0]!, expiry).expiredUnrefreshed, 0)
  await open().noteSuccess(uid, expiry, undefined, 'm', 10)
  equal((await pool.getAccount(uid))?.credits, 90)
  await pool.updateBalance(uid, expiry + 1, balance(90))
  equal((await pool.getAccount(uid))?.coolKind, '')
})

for (const revive of [false, true]) {
  await test(revive ? '复活不把倒流展示余额变成扣费基线' : '旧库升级首次刷新倒流也保留原扣费基线', async (pool, sql, open) => {
    const expiry = now + minute
    const total = { credits: 200, expiring: 100, earliestExpiry: expiry }
    if (revive) {
      await pool.upsertAccount(account, now)
      await pool.updateBalance(uid, now + 2, total)
    } else {
      recordCreditSnapshot(sql, { realm: 'cn', provider: 'buddy', uid, at: now + 2, ...total })
      await pool.upsertAccount({ ...account, credits: 200, creditsExpiring: 100, creditsEarliestExpiry: expiry,
        ceilingPeakCredits: 200, samples: [{ at: now + 2, credits: 200 }] }, now + 2)
    }
    await open().updateBalance(uid, now + 1, balance(100))
    if (revive) await pool.revive(uid, now + 3)
    await open().noteSuccess(uid, expiry, undefined, 'm', 10)
    equal((await pool.getAccount(uid))?.credits, 90)
  })
}

await test('节流未留快照的永久采样保留空桶，识别后续真实消费', async (pool, sql, open) => {
  const expiry = now + 59 * minute
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now - 5 * minute, balance(100))
  await pool.updateBalance(uid, now, balance(100))
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots WHERE at=?', now).one().n, 0)
  await pool.updateBalance(uid, now + minute, { credits: 170, expiring: 100, earliestExpiry: expiry })
  await open().updateBalance(uid, expiry, balance(70))
  const state = (await pool.getAccount(uid))!
  equal(state.coolKind, 'soft')
  equal(state.samples[1]?.expiryBuckets?.length, 0)
  equal(appendBalanceSample([], now, 100, [])[0]?.expiryBuckets?.length, 0)
  equal(appendBalanceSample([], now, 100)[0]?.expiryBuckets, undefined)
})

await test('同毫秒已确认的永久采样不占用旧采样的明细快照', async (pool, sql, open) => {
  const expiry = now + minute
  const buckets = [{ expiry, amount: 60 }]
  recordCreditSnapshot(sql, { realm: 'cn', uid, provider: 'buddy', at: now, credits: 200,
    expiring: 60, earliestExpiry: expiry, expiryBuckets: buckets })
  await pool.upsertAccount({ ...account, credits: 200, creditsExpiring: 60, creditsEarliestExpiry: expiry,
    expiryBuckets: buckets, samples: [{ at: now, credits: 200 }, { at: now, credits: 200, expiryBuckets: [] }] }, now)
  await open().updateBalance(uid, now + 1, { credits: 200, expiring: 60, earliestExpiry: expiry })
  const saved = (await pool.getAccount(uid))!.samples
  equal(saved[0]?.expiryBuckets?.[0]?.amount, 60)
  equal(saved[1]?.expiryBuckets?.length, 0)
})

for (const viaSuccess of [false, true]) {
  await test(viaSuccess ? '升级后先扣费再补发同批次仍保留真实消费' : '旧版已扣费再升级并补发同批次仍保留真实消费',
    async (pool, sql, open) => {
      const expiry = now + minute
      const total = { credits: 200, expiring: 60, earliestExpiry: expiry }
      recordCreditSnapshot(sql, { realm: 'cn', provider: 'buddy', uid, at: now, ...total,
        expiryBuckets: [{ expiry, amount: 60 }] })
      await pool.upsertAccount({ ...account, credits: 150, creditsExpiring: 10, creditsEarliestExpiry: expiry,
        ceilingPeakCredits: 200, expiryBuckets: [{ expiry, amount: 10 }], samples: [{ at: now, credits: 200 }] }, now + 1)
      if (viaSuccess) await open().noteSuccess(uid, now + 2, undefined, 'm', 5)
      await open().updateBalance(uid, now + 3, total)
      await open().updateBalance(uid, expiry, balance(140))
      const state = (await pool.getAccount(uid))!
      equal(state.samples.map(s => s.credits).join(), viaSuccess ? '195,140,140' : '190,140,140')
      equal(state.ceilingPeakCredits, viaSuccess ? 195 : 190)
      equal(state.coolKind, 'soft')
    })
}

await test('空明细数组与省略明细同样保留可信多桶，显式清零才移除', async (pool, _sql, open) => {
  const expiry = now + minute
  const total = { credits: 200, expiring: 100, earliestExpiry: expiry }
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { ...total, packages: [{ amount: 40, expiry }, { amount: 60, expiry: expiry + minute }] })
  await pool.updateBalance(uid, now + 1, { ...total, packages: [] })
  equal((await open().getAccount(uid))?.expiryBuckets?.map(b => b.amount).join(), '40,60')
  await pool.updateBalance(uid, expiry, { credits: 160, expiring: 60, earliestExpiry: expiry + minute, packages: [] })
  await open().updateBalance(uid, expiry + minute, { ...balance(100), packages: [] })
  equal((await pool.getAccount(uid))?.coolKind, '')
  equal((await pool.getAccount(uid))?.expiryBuckets, undefined)
})

for (const readFirst of [true, false]) {
  await test(readFirst ? '升级先读后写独立校正旧账' : '升级先写后读也在混合增量之前校正旧账', async (pool, sql) => {
    await oldLedger(pool, sql, 10, 30)
    sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now)
    if (readFirst) await pool.getCreditsSummary(period)
    await pool.appendLog({ uid, model: 'm', credit: 30, time: now + minute + 3 })
    recordCreditSnapshot(sql, { realm: 'cn', provider: 'buddy', uid, credits: 460, at: now + minute + 4 })
    const row = sql.exec<{ burned: number; expired: number }>(
      'SELECT burned, expired FROM credit_account_daily WHERE day=?', period.untilDay).one()
    equal(row.burned, 70)
    equal(row.expired, 90)
    const result = await pool.getCreditsSummary(period)
    equal(result.deltas.totalBurned, 70)
    equal(result.deltas.totalExpired, 90)
    equal(result.deltas.totalGained, 20)
  })
}

await test('已完成时序校正的冷库首次写快照只查标记，后续写入不重复扫描', async (_pool, sql) => {
  ensureCreditLedgersBackfilled(sql, 'cn')
  let markerReads = 0
  let usageWrites = 0
  const cold = { exec(query: string, ...args: SqlStorageValue[]) {
    if (query.includes('account_daily_timing_v3')) markerReads++
    if (query.includes('INSERT INTO credit_usage_daily')) usageWrites++
    return sql.exec(query, ...args)
  } } as SqlStorage
  for (let i = 0; i < 3; i++) {
    recordCreditSnapshot(cold, { realm: 'cn', provider: 'buddy', uid, credits: 100 - i, at: now + i })
  }
  equal(markerReads, 1)
  equal(usageWrites, 0)
  equal(queryCreditsPeriodSummary(cold, 'cn', period).deltas.totalBurned, 2)
  equal(usageWrites, 1)
})

await test('旧库永久峰值按同账号同单位快照恢复，预览和落盘均保持八成水位', async (pool, sql, open) => {
  const expiry = now + minute
  const base = { realm: 'cn', provider: 'buddy', uid }
  recordCreditSnapshot(sql, { ...base, credits: 1000, at: now })
  recordCreditSnapshot(sql, { ...base, credits: 250, expiring: 50, earliestExpiry: expiry, at: now + 1 })
  await pool.upsertAccount({ ...account, credits: 250, creditsExpiring: 50, creditsEarliestExpiry: expiry,
    expiryBuckets: [{ expiry, amount: 50 }], ceilingPeakCredits: 1000,
    samples: [{ at: now + 1, credits: 250 }] }, now + 1)
  const upgraded = (await open().getAccount(uid))!
  equal(computeAccountUsedPct(upgraded, expiry).usedPct, 80)
  const stored = JSON.parse(sql.exec<{ state: string }>('SELECT state FROM accounts WHERE uid=?', uid).one().state)
  equal(stored.ceilingPeakExpiryBuckets?.length, 0)
  await open().updateBalance(uid, expiry, balance(200))
  equal((await pool.getAccount(uid))?.ceilingPeakCredits, 1000)
})

for (const gap of [0.001, 0.0005, 0.000001]) {
  await test('九十天裁剪后严格拆分余额断档 ' + gap, async (_pool, sql) => {
    const base = { realm: 'cn', provider: 'buddy', uid }
    const later = now + 91 * 86400000
    recordCreditSnapshot(sql, { ...base, at: now, credits: 1000 })
    recordCreditSnapshot(sql, { ...base, at: now + 1, credits: 900 })
    recordCreditSnapshot(sql, { ...base, uid: 'other', at: later, credits: 1 })
    recordCreditSnapshot(sql, { ...base, at: later, credits: 900 + gap })
    recordCreditSnapshot(sql, { ...base, at: later + 1, credits: 800 })
    const result = queryCreditsPeriodSummary(sql, 'cn', { ...period, untilDay: '2027-04-01' }).deltas
    equal(result.segments?.filter(r => r.uid === uid).length, 2)
    const row = result.accounts.find(r => r.uid === uid)!
    equal(Math.round((row.endCredits - row.startCredits) * 1e6), Math.round(row.netDelta * 1e6))
  })
}

await test('日账追加时一个微积分的断档也单独起段', async (_pool, sql) => {
  const base = { realm: 'cn', provider: 'buddy', uid }
  recordCreditSnapshot(sql, { ...base, at: now, credits: 900 })
  sql.exec('DELETE FROM credit_snapshots')
  recordCreditSnapshot(sql, { ...base, at: now + 1, credits: 900.000001 })
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_account_daily').one().n, 2)
})

await test('旧接口汇总保留三个单位区间，展示记录只含积分段', async (_pool, sql) => {
  for (const [i, credits] of [500000, 450000, 100, 90, 200, 150].entries()) {
    recordCreditSnapshot(sql, { realm: 'cn', provider: 'zcode', uid, credits, at: now + i,
      unit: i === 2 || i === 3 ? 'credit' : 'token' })
  }
  const result = summarizeCreditDeltas(sql, 'cn', now, now + minute)
  equal(result.accounts.length, 1)
  equal(result.segments?.length, 3)
  equal(result.totalBurned, 10)
  equal(result.accounts[0]?.netDelta, -10)
})

await test('真实 CodeArts 历史过期展示明细不重复扣减有效余额', async (pool) => {
  const tomorrow = now + 86400000
  const result = extractCodeArtsBalance({ metrics: [
    { name: 'usageTotalPackageCredit', package_credit_remain: 100 },
    { name: 'usageBasicPackageCredit', package_credit_remain: 100, expire_time: now - 86400000 },
    { name: 'usageBonusPackageCredit', package_credit_remain: 100, expire_time: tomorrow },
  ] }, now)
  equal(result.total, 100)
  equal(result.expiring, 100)
  equal(result.earliestExpiry, tomorrow)
  equal(result.packages.some(p => p.expiry > 0 && p.expiry < now), true)
  await pool.upsertAccount({ ...account, provider: 'codearts' }, now)
  await pool.updateBalance(uid, now, { ...result, credits: result.total })
  const state = (await pool.getAccount(uid))!
  equal(state.credits, 100)
  equal(state.creditsExpiring, 100)
  equal(state.expiryBuckets?.length, 1)
  equal(state.creditsEarliestExpiry, tomorrow)
})

for (const [name, total, history, due, future, days, expected, remaining] of [
  ['仅历史项时按合计到期，不解冻', 100, 40, 0, 0, 0, 0, 0],
  ['历史项与本次和下次到期批次分离', 100, 100, 40, 60, 1, 60, 60],
  ['历史与长期包均不影响本次合计到期', 200, 150, 0, 100, 80, 100, 0],
  ['未给到期时间时历史项不触发误熔断', 100, 40, 0, 0, -1, 100, 100],
  ['到期明细超过临期合计时保留永久余额', 200, 40, 150, 0, 0, 100, 0],
] as const) {
  await test('CodeArts ' + name, async (pool, sql, open) => {
    const day = 86_400_000
    const b = extractCodeArtsBalance({
      metrics: [
        { name: 'usageTotalPackageCredit', package_credit_remain: total, package_credit_expiring_amount: 100 },
        { name: 'usageBasicPackageCredit', package_credit_remain: history, expire_time: now - day },
        ...(due ? [{ name: 'usageBonusPackageCredit', package_credit_remain: due, expire_time: now }] : []),
        ...(future ? [{ name: 'usageOnDemandPackageCredit', package_credit_remain: future, expire_time: now + days * day }] : []),
      ],
      ...(days < 0 ? {} : { package: { expire_time: now } }),
    }, now - minute)
    equal(b.total, total)
    equal(b.expiring, 100)
    equal(b.earliestExpiry, days < 0 ? 0 : now)
    equal(b.packages.some(p => p.expiry === now - day), true)
    await pool.upsertAccount({ ...account, provider: 'codearts' }, now - 1)
    if (expected === 0) await pool.applyFailure({ uid, kind: 'hard', now: now - 1 })
    if (days < 0) await pool.updateBalance(uid, now - 1, balance(total))
    await pool.updateBalance(uid, now, { ...b, credits: b.total })
    if (expected === 0) equal(await pool.clearHardIfRecovered(uid, b.total, now), false)
    const state = (await open().getAccount(uid))!
    equal(state.credits, expected)
    equal(state.creditsExpiring, remaining)
    equal(state.creditsEarliestExpiry, days === 1 ? now + day : 0)
    equal(state.expiryBuckets?.length ?? 0, days === 1 ? 1 : 0)
    equal(state.coolKind, expected === 0 ? 'hard' : '')
    const row = sql.exec<{ credits: number; expiring: number }>(
      'SELECT credits, expiring FROM credit_snapshots ORDER BY id DESC LIMIT 1').one()
    equal(row.credits, expected)
    equal(row.expiring, remaining)
  })
}

for (const mode of ['到期写入', '预写入并预览', '硬冷却恢复', '仅总额', '总额和历史项', '总额无日期'] as const) {
  await test('CodeArts 带日期总积分包与子包去重，' + mode, async (pool, sql, open) => {
    const tomorrow = now + 86_400_000
    const details = mode !== '仅总额' && mode !== '总额和历史项'
    const b = extractCodeArtsBalance({ metrics: [
      { name: 'usageTotalPackageCredit', package_credit_remain: 100, package_credit_expiring_amount: 100,
        ...(mode === '总额无日期' ? {} : { earliest_expiry: now }) },
      ...(mode === '仅总额' ? [] : [{ name: 'usageBasicPackageCredit', package_credit_remain: 100, expire_time: now - 86_400_000 }]),
      ...(details ? [
        { name: 'usageBonusPackageCredit', package_credit_remain: 40, expire_time: now },
        { name: 'usageOnDemandPackageCredit', package_credit_remain: 60, expire_time: tomorrow },
      ] : []),
    ] }, now - minute)
    equal(b.packages[0]?.name, '总积分包')
    equal(b.packages[0]?.expiry, mode === '总额无日期' ? 0 : now)
    equal(b.earliestExpiry, now)
    equal(b.total, 100)
    equal(b.expiring, 100)
    await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
    const input = { ...b, credits: b.total }
    if (mode === '预写入并预览' || !details) {
      await pool.updateBalance(uid, now - minute, input)
      const before = (await open().getAccount(uid))!
      equal(before.expiryBuckets?.map(p => p.amount).join(), details ? '40,60' : '100')
      equal(before.expiryBuckets?.[0]?.expiry, now)
      const preview = resolveEffectiveCredits(before, now)
      equal(preview.credits, details ? 60 : 0)
      equal(preview.earliestExpiry, details ? tomorrow : 0)
      equal(preview.expiredUnrefreshed, details ? 40 : 100)
    }
    if (mode === '硬冷却恢复' || !details) await pool.applyFailure({ uid, kind: 'hard', now: now - 1 })
    await pool.updateBalance(uid, now, input)
    if (mode === '硬冷却恢复' || !details) equal(await pool.clearHardIfRecovered(uid, b.total, now), details)
    const state = (await open().getAccount(uid))!
    equal(state.credits, details ? 60 : 0)
    equal(state.creditsExpiring, details ? 60 : 0)
    equal(state.creditsEarliestExpiry, details ? tomorrow : 0)
    equal(state.coolKind, details ? '' : 'hard')
    const snap = sql.exec<{ credits: number; expiry_buckets: string }>(
      'SELECT credits, expiry_buckets FROM credit_snapshots ORDER BY id DESC LIMIT 1').one()
    equal(snap.credits, state.credits)
    equal(JSON.parse(snap.expiry_buckets).length, details ? 1 : 0)
    if (mode === '预写入并预览') {
      const { deltas } = await pool.getCreditsSummary(period)
      equal(deltas.totalExpired, 40)
      equal(deltas.totalBurned, 0)
    }
  })
}

for (const [label, total, first, later, undated, expected] of [
  ['显式临期舍入尾差', 99.998, 40.004, 59.994, 0, 59.99],
  ['自动推算临期舍入尾差', 99.998, 40.004, 59.994, 0, 59.99],
  ['显式临期反向舍入尾差', 40.012, 40.006, 0.006, 0, 0.01],
  ['自动推算临期反向舍入尾差', 40.012, 40.006, 0.006, 0, 0.01],
  ['无日期包补入首批', 100, 40, 50, 10, 50],
  ['首批缺失且含八十天长期包', 200, 0, 60, 0, 60],
] as const) {
  await test('CodeArts 保留次日明确额度，' + label, async (pool, _sql, open) => {
    const tomorrow = now + 86_400_000
    const parsed = extractCodeArtsBalance({ metrics: [
      { name: 'usageTotalPackageCredit', package_credit_remain: total, earliest_expiry: now,
        ...(label.startsWith('自动') ? {} : { package_credit_expiring_amount: Math.min(total, 100) }) },
      { name: 'usageBasicPackageCredit', package_credit_remain: undated || 100,
        expire_time: undated ? 0 : now - 86_400_000 },
      { name: 'usageBonusPackageCredit', package_credit_remain: first || 100,
        expire_time: first ? now : now + 80 * 86_400_000 },
      { name: 'usageOnDemandPackageCredit', package_credit_remain: later, expire_time: tomorrow },
    ] }, now - minute)
    const target = Math.round(Math.min(total, 100) * 100) / 100
    equal(parsed.total, Math.round(total * 100) / 100)
    equal(parsed.expiring, target)
    equal(parsed.earliestExpiry, now)
    const input = { ...parsed, credits: parsed.total }
    const remaining = parsed.total - target + expected
    const due = Math.round((target - expected) * 100) / 100
    await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
    await pool.updateBalance(uid, now - minute, input)
    const before = (await open().getAccount(uid))!
    equal(before.expiryBuckets?.map(b => b.expiry).join(), [now, tomorrow].join())
    equal(before.expiryBuckets?.map(b => b.amount).join(), [due, expected].join())
    const view = resolveEffectiveCredits(before, now)
    equal(view.credits, remaining)
    equal(view.expiring, expected)
    equal(view.earliestExpiry, tomorrow)
    const request = { realm: 'cn', provider: 'codearts', model: 'm', isFreeModel: false, exclude: [], now, expiringStrict: true }
    equal((await pool.pick(request))?.uid, uid)
    await pool.applyFailure({ uid, kind: 'hard', now })
    await pool.updateBalance(uid, now, input)
    equal(await pool.clearHardIfRecovered(uid, parsed.total, now), true)
    const after = (await open().getAccount(uid))!
    equal(after.credits, remaining)
    equal(after.creditsExpiring, expected)
    equal(after.creditsEarliestExpiry, tomorrow)
    equal(after.expiryBuckets?.map(b => b.amount).join(), String(expected))
    equal(after.coolKind, '')
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalExpired, due)
    equal(deltas.totalBurned, 0)
  })
}

function codeArtsRounded(at: number, explicit: boolean, packs: [number, number][]) {
  const total = packs.reduce((s, [value]) => s + value, 0)
  const names = ['usageBasicPackageCredit', 'usageBonusPackageCredit', 'usageOnDemandPackageCredit']
  const parsed = extractCodeArtsBalance({ metrics: [
    { name: 'usageTotalPackageCredit', package_credit_remain: total, earliest_expiry: packs[0]?.[1],
      ...(explicit ? { package_credit_expiring_amount: total } : {}) },
    ...packs.map(([value, expiry], i) => ({ name: names[i], package_credit_remain: value, expire_time: expiry })),
  ] }, at)
  return { ...parsed, credits: parsed.total }
}

for (const explicit of [true, false]) {
  const mode = explicit ? '显式' : '自动'
  const tomorrow = now + 86_400_000
  for (const sameDay of [false, true]) for (const first of [40, 0.006, 40.004]) {
    await test(`CodeArts 三包尾差按到期后的明细结算，${mode}，首批 ${first}，次日同批 ${sameDay}`, async (pool, sql, open) => {
      const later: [number, number][] = [[0.006, tomorrow], [0.006, tomorrow + (sameDay ? 0 : 86_400_000)]]
      const before = codeArtsRounded(now - minute, explicit, [[first, now], ...later])
      const after = codeArtsRounded(now, explicit, later)
      const due = first === 40 ? 40 : first === 0.006 ? 0.01 : 40.01
      equal(before.total, first === 40 ? 40.01 : first === 0.006 ? 0.02 : 40.02)
      equal(after.total, 0.01)
      await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
      await pool.updateBalance(uid, now - minute, before)
      const saved = (await open().getAccount(uid))!
      const head = first === 40 ? [39.99] : first === 0.006 ? [] : [40]
      equal(saved.expiryBuckets?.map(p => p.amount).join(), head.concat(sameDay ? [0.02] : [0.01, 0.01]).join())
      equal(saved.expiryRounding?.expiry, first === 40.004 ? undefined : now)
      equal(saved.expiryRounding?.amount, first === 40.004 ? undefined : 0.01)
      equal(resolveEffectiveCredits(saved, now).credits, 0.02)
      await open().updateBalance(uid, now, after)
      const refreshed = (await open().getAccount(uid))!
      equal(refreshed.samples.map(s => s.credits).join(), '0.01,0.01')
      equal(refreshed.ceilingPeakCredits, 0.01)
      equal(refreshed.coolKind, '')
      equal(refreshed.creditsExpiring, 0.01)
      equal(refreshed.expiryRounding?.expiry, tomorrow)
      const { deltas } = await open().getCreditsSummary(period)
      equal(deltas.totalExpired, due)
      equal(deltas.totalBurned, 0)
      const snapshots = summarizeCreditDeltas(sql, 'cn', now - minute, now + 1)
      equal(snapshots.totalGained, 0)
      equal(snapshots.totalBurned, 0)
    })
  }
  await test('CodeArts 首批恰等于舍入尾差，后续一分可选并解除硬冷却，' + mode, async (pool, _sql, open) => {
    const before = codeArtsRounded(now - minute, explicit, [[0.006, now], [0.006, tomorrow]])
    const after = codeArtsRounded(now, explicit, [[0.006, tomorrow]])
    await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
    await pool.updateBalance(uid, now - minute, before)
    const saved = (await open().getAccount(uid))!
    equal(saved.expiryBuckets?.length, 1)
    equal(saved.creditsEarliestExpiry, tomorrow)
    equal(resolveEffectiveCredits(saved, now).credits, 0.01)
    equal((await pool.pick({ realm: 'cn', provider: 'codearts', model: 'm', isFreeModel: false,
      exclude: [], now, expiringStrict: true }))?.uid, uid)
    await pool.applyFailure({ uid, kind: 'hard', now: now - 1 })
    await pool.updateBalance(uid, now, after)
    equal(await pool.clearHardIfRecovered(uid, after.total, now), true)
    equal((await open().getAccount(uid))!.credits, 0.01)
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalBurned, 0)
    equal(deltas.totalExpired, 0)
  })
}

await test('CodeArts 旧快照首桶携带的归零首批舍入差跨重启仍可追溯', async (pool, sql, open) => {
  const later: [number, number][] = [[0.006, now + minute], [0.006, now + 2 * minute]]
  const before = codeArtsRounded(now - minute, true, [[0.006, now], ...later])
  await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
  await pool.updateBalance(uid, now - minute, before)
  const old = (await pool.getAccount(uid))!
  const buckets = old.expiryBuckets!.map((b, i) => i ? b : { ...b, rounding: { expiry: now, amount: 0.01 } })
  sql.exec('UPDATE credit_snapshots SET expiry_buckets = ?', JSON.stringify(buckets))
  delete old.expiryRounding
  delete old.ceilingPeakExpiryRounding
  for (const sample of old.samples) delete sample.expiryRounding
  await pool.upsertAccount(old, now - minute)
  await open().updateBalance(uid, now - 1, { ...before, packages: undefined })
  const saved = (await open().getAccount(uid))!
  equal(saved.expiryRounding?.expiry, now)
  equal(saved.creditsEarliestExpiry, now + minute)
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots').one().n, 1)
  await open().updateBalance(uid, now, codeArtsRounded(now, true, later))
  const refreshed = (await open().getAccount(uid))!
  equal(refreshed.samples.map(s => s.credits).join(), '0.01,0.01,0.01')
  equal(refreshed.ceilingPeakCredits, 0.01)
  equal(refreshed.coolKind, '')
  equal((await open().getCreditsSummary(period)).deltas.totalBurned, 0)
})

await test('CodeArts 同窗补入常规余额后，后续包的已知降幅仍计入消费', async (pool, _sql, open) => {
  const later = now + 2 * minute
  const before = codeArtsRounded(now - minute, true, [[40, now], [0.006, now + minute], [0.006, later]])
  const after = extractCodeArtsBalance({ metrics: [
    { name: 'usageTotalPackageCredit', package_credit_remain: 0.016 },
    { name: 'usageBasicPackageCredit', package_credit_remain: 0.006, expire_time: later },
  ] }, now)
  await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
  await pool.updateBalance(uid, now - minute, before)
  await open().updateBalance(uid, now, { ...after, credits: after.total })
  equal((await open().getAccount(uid))!.samples.map(s => s.credits).join(), '0.03,0.02')
  const { deltas } = await pool.getCreditsSummary(period)
  equal(deltas.totalBurned, 0.01)
  equal(deltas.totalExpired, 39.98)
})

for (const mode of ['直接刷新', '先刷新到期', '有扣费日志']) {
  await test('CodeArts 跨期真实消费两分，' + mode, async (pool, sql, open) => {
    const later = now + 86_400_000
    await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
    await pool.updateBalance(uid, now - minute, codeArtsRounded(now - minute, true, [[40.006, now], [0.076, later]]))
    if (mode === '先刷新到期') await open().updateBalance(uid, now, codeArtsRounded(now, true, [[0.076, later]]))
    if (mode === '有扣费日志') await pool.appendLog({ id: 'real', uid, model: 'm', time: now, credit: 0.02 })
    await open().updateBalance(uid, now + 1, codeArtsRounded(now + 1, true, [[0.056, later]]))
    const saved = (await open().getAccount(uid))!
    equal(saved.samples.slice(-2).map(s => s.credits).join(), '0.08,0.06')
    equal(saved.ceilingPeakCredits, 0.08)
    equal(saved.coolKind, 'soft')
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalBurned, 0.02)
    equal(deltas.totalExpired, 40)
    equal(summarizeCreditDeltas(sql, 'cn', now - minute, now + 2).totalBurned, 0.02)
  })
}

for (const [label, value, left, charge, expired] of [
  ['无尾差消费一分', 0.01, 1, 0, 40],
  ['有尾差消费至零', 0.006, 0, 0, 40],
  ['有尾差且减少一包', 0.006, 1, 0, 39.99],
  ['有尾差且存在扣费日志', 0.006, 2, 0.01, 39.99],
] as const) {
  await test('CodeArts 真实消费不由尾差抵消，' + label, async (pool, _sql, open) => {
    const later: [number, number][] = [[value, now + minute], [value, now + 2 * minute]]
    const before = codeArtsRounded(now - minute, true, [[40, now], ...later])
    const after = codeArtsRounded(now, true, later.slice(2 - left))
    await pool.upsertAccount({ ...account, provider: 'codearts' }, now - minute)
    await pool.updateBalance(uid, now - minute, before)
    if (charge) await pool.appendLog({ id: 'real', uid, model: 'm', time: now, credit: charge })
    await pool.updateBalance(uid, now, after)
    const { deltas } = await open().getCreditsSummary(period)
    equal(deltas.totalBurned, 0.01)
    equal(deltas.totalExpired, expired)
    equal((await open().getAccount(uid))!.coolKind, 'soft')
  })
}

for (const [history, first, advance, days] of [
  [false, 0, minute, 80], [true, 0, minute, 80], [false, 40, minute, 80],
  [false, 0, minute, 7], [false, 0, 1, 7], [false, 40, 2 * 86_400_000, 6],
  [false, 0, minute, 6], [false, 0, 1, 6], [false, 0, 2 * 86_400_000, 6],
] as const) {
  await test(`CodeArts 提前 ${advance} 毫秒观测，首批 ${first}，其后 ${days} 天的包不抵扣，历史项 ${history}`, async (pool, _sql, open) => {
    const day = 86_400_000
    const observed = now - advance
    const parsed = extractCodeArtsBalance({ metrics: [
      { name: 'usageTotalPackageCredit', package_credit_remain: 200, package_credit_expiring_amount: 100, earliest_expiry: now },
      ...(history ? [{ name: 'usageBasicPackageCredit', package_credit_remain: 150, expire_time: now - day }] : []),
      ...(first ? [{ name: 'usageBonusPackageCredit', package_credit_remain: first, expire_time: now }] : []),
      { name: 'usageOnDemandPackageCredit', package_credit_remain: 100, expire_time: now + days * day },
    ] }, observed)
    equal(parsed.total, 200)
    equal(parsed.expiring, 100)
    equal(parsed.earliestExpiry, now)
    await pool.upsertAccount({ ...account, provider: 'codearts' }, observed)
    const input = { ...parsed, credits: parsed.total }
    await pool.updateBalance(uid, observed, input)
    const before = (await open().getAccount(uid))!
    equal(before.expiryBuckets?.length, 1)
    equal(before.expiryBuckets?.[0]?.expiry, now)
    equal(before.expiryBuckets?.[0]?.amount, 100)
    const preview = resolveEffectiveCredits(before, now)
    equal(preview.credits, 100)
    equal(preview.expiring, 0)
    const request = { realm: 'cn', provider: 'codearts', model: 'm', isFreeModel: false, exclude: [], now }
    equal((await pool.pick({ ...request, now: now - 1, expiringStrict: true }))?.uid, uid)
    equal((await pool.pick({ ...request, expiringStrict: true }))?.expiringCreditsExhausted, true)
    await pool.setPermanentLock('codearts', true)
    equal((await pool.pick(request))?.lockedByPermanent, true)
    await pool.updateBalance(uid, now, first && days === 80 ? input : balance(100))
    const after = (await open().getAccount(uid))!
    equal(after.credits, 100)
    equal(after.creditsExpiring, 0)
    equal(after.coolKind, '')
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalExpired, 100)
    equal(deltas.totalBurned, 0)
  })
}

for (const provider of ['codearts', 'buddy', 'workbuddy']) {
  await test(provider + ' 七天窗口包含观测后第七天整，排除再晚一毫秒的包', async pool => {
    const end = now + 7 * 86_400_000
    await pool.upsertAccount({ ...account, provider }, now)
    await pool.updateBalance(uid, now + 0.9, { credits: 200, expiring: 100, earliestExpiry: now + minute,
      packages: [{ amount: 40, expiry: now + minute }, { amount: 50, expiry: end }, { amount: 100, expiry: end + 1 }] })
    const saved = (await pool.getAccount(uid))!
    equal(saved.expiryBuckets?.map(b => b.expiry).join(), [now + minute, end].join())
    equal(saved.expiryBuckets?.map(b => b.amount).join(), '50,50')
    await pool.updateBalance(uid, now, { credits: 200, expiring: 100, earliestExpiry: end + 1 })
    equal((await pool.getAccount(uid))?.creditsExpiring, 0)
    equal((await pool.getAccount(uid))?.creditsEarliestExpiry, 0)
  })
}

for (const first of [0, 40]) {
  await test('全限时包合计中超过 366 天的余额不补入首包 ' + first, async pool => {
    const far = now + 367 * 86_400_000
    const input = { credits: first + 60, expiring: first + 60, earliestExpiry: now,
      packages: [{ amount: first, expiry: now }, { amount: 60, expiry: far }] }
    await pool.upsertAccount({ ...account, provider: 'trae' }, now - minute)
    await pool.updateBalance(uid, now - minute, input)
    const before = (await pool.getAccount(uid))!
    equal(before.creditsExpiring, first)
    equal(before.creditsEarliestExpiry, first ? now : 0)
    equal(resolveEffectiveCredits(before, now).credits, 60)
    await pool.updateBalance(uid, now, input)
    const after = (await pool.getAccount(uid))!
    equal(after.credits, 60)
    equal(after.creditsExpiring, 0)
    equal(after.creditsEarliestExpiry, 0)
  })
}

for (const [provider, first, later, total, remaining] of [
  ['zcode', 0, 100_000_000, 100_000_000, 100_000_000],
  ['trae', 0, 60, 60, 60],
  ['trae', 0, 59.998, 60, 60],
  ['trae', 40.004, 59.994, 100, 59.99],
  ['trae', 40.004, 60, 100, 60],
] as const) {
  await test(`${provider} 首包 ${first} 与三十天后到期的 ${later} 按有效批次结算`, async (pool, _sql, open) => {
    const observed = now - minute
    const next = now + 30 * 86_400_000
    const entries = [[first, now / 1000], [later, next / 1000]] as const
    const original = globalThis.fetch
    const clock = Date.now
    const adapter = provider === 'zcode' ? zcodeProvider : traeProvider
    let b
    try {
      Date.now = () => observed
      globalThis.fetch = async () => Response.json(provider === 'zcode' ? {
        balances: entries.map(([amount, expires_at]) => ({ total_units: total, available_units: amount, expires_at })),
      } : {
        user_entitlement_pack_list: entries.map(([amount, expire_time]) => ({
          entitlement_base_info: { quota: { credits_limit: amount || 10 } },
          usage: { credits_amount: amount ? 0 : 10 }, expire_time,
        })),
      })
      b = await adapter.balance!({ provider, uid, accessToken: 'test', refreshToken: '', expiresAt: next, extras: {} },
        new AbortController().signal)
    } finally { Date.now = clock; globalThis.fetch = original }
    equal(b.total, total)
    equal(b.expiring, total)
    equal(b.earliestExpiry, now)
    equal(b.packages.map(p => p.amount).join(), [first, later].join())
    const input = { ...b, credits: total }
    await pool.upsertAccount({ ...account, provider }, observed)
    await pool.updateBalance(uid, observed, input)
    const saved = (await open().getAccount(uid))!
    equal(saved.creditsEarliestExpiry, first ? now : next)
    const expired = Math.round((total - remaining) * 100) / 100
    equal(saved.expiryBuckets?.map(p => p.amount).join(), first ? [expired, remaining].join() : String(remaining))
    const view = resolveEffectiveCredits(saved, now)
    equal(view.credits, remaining)
    equal(view.expiring, remaining)
    equal(view.earliestExpiry, next)
    const request = { realm: 'cn', provider, model: 'm', isFreeModel: false, exclude: [], now, expiringStrict: true }
    equal((await pool.pick(request))?.uid, uid)
    await pool.applyFailure({ uid, kind: 'hard', now })
    await pool.updateBalance(uid, now, input)
    equal(await pool.clearHardIfRecovered(uid, total, now), true)
    const after = (await open().getAccount(uid))!
    equal(after.coolKind, '')
    equal(after.credits, remaining)
    equal(after.creditsExpiring, remaining)
    equal(after.creditsEarliestExpiry, next)
    equal(after.expiryBuckets?.map(p => p.amount).join(), String(remaining))
    equal((await pool.pick(request))?.uid, uid)
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalExpired, expired)
    equal(deltas.totalBurned, 0)
  })
}

async function parseTraeAt(at: number, entries: [number, number?][]) {
  const original = globalThis.fetch
  const clock = Date.now
  try {
    Date.now = () => at
    globalThis.fetch = async () => Response.json({
      user_entitlement_pack_list: entries.map(([amount, expiry]) => ({
        entitlement_base_info: { quota: { credits_limit: amount } },
        usage: { credits_amount: 0 }, ...(expiry === undefined ? {} : { expire_time: expiry / 1000 }),
      })),
    })
    const result = await traeProvider.balance!({ provider: 'trae', uid, accessToken: 'test',
      refreshToken: '', expiresAt: at + minute, extras: {} }, new AbortController().signal)
    return { ...result, credits: result.total }
  } finally { Date.now = clock; globalThis.fetch = original }
}

for (const [first, permanent, expected, expired] of [
  [40.004, 0.014, 0.01, 40.01], [40.004, 0.004, 0, 40.01], [40.004, 10.004, 10, 40.01],
  [40.004, 10, 10, 40], [40.006, 0.006, 0.01, 40], [0.004, 0.004, 0, 0.01], [0.006, 0.006, 0.01, 0],
] as const) {
  for (const undated of [0, undefined]) {
    await test(`TRAE 无日期包 ${permanent}，到期包 ${first}，日期字段 ${undated}`, async (pool, _sql, open) => {
      const entries: [number, number?][] = [[first, now], [permanent, undated]]
      const before = await parseTraeAt(now - minute, entries)
      const after = await parseTraeAt(now, entries)
      equal(after.total, expected)
      await pool.upsertAccount({ ...account, provider: 'trae' }, now - minute)
      await pool.updateBalance(uid, now - minute, before)
      const saved = (await open().getAccount(uid))!
      equal(saved.expiryBuckets?.[0]?.amount ?? 0, expired)
      equal(saved.creditsExpiring, expired)
      equal(resolveEffectiveCredits(saved, now).credits, expected)
      await open().updateBalance(uid, now, after)
      const state = (await open().getAccount(uid))!
      equal(state.samples.map(s => s.credits).join(), [expected, expected].join())
      equal(state.coolKind, '')
      equal(state.creditsExpiring, 0)
      const { deltas } = await pool.getCreditsSummary(period)
      equal(deltas.totalBurned, 0)
      equal(deltas.totalGained, 0)
      equal(deltas.totalExpired, expired)
      await pool.applyFailure({ uid, kind: 'hard', now })
      await pool.updateBalance(uid, now + 1, before)
      equal((await open().getAccount(uid))!.credits, expected)
      equal(await pool.clearHardIfRecovered(uid, before.total, now + 1), expected > 0)
    })
  }
}

await test('TRAE 一万组无日期与多期限混排，逐批核对原顺序舍入后的余额', async () => {
  let seed = 0x11a5
  const rand = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const round = (x: number) => Math.round(x * 100) / 100
  for (let i = 0; i < 10_000; i++) {
    const packs = Array.from({ length: 1 + rand(8) }, (_, n) => ({
      amount: (1 + rand(100000)) / 1000, expiry: now + (n ? rand(8) : 0) * minute,
    }))
    packs.splice(rand(packs.length + 1), 0, { amount: (1 + rand(10000)) / 1000, expiry: 0 })
    const total = round(packs.reduce((s, b) => s + b.amount, 0))
    const expiring = round(packs.reduce((s, b) => s + (b.expiry ? b.amount : 0), 0))
    const expiryBuckets = extractExpiryBuckets(packs, expiring, now, now - 1, { provider: 'trae', capToExpiring: true })
    const creditsExpiring = round(expiryBuckets.reduce((s, b) => s + b.amount, 0))
    for (const { expiry } of packs) {
      if (!expiry) continue
      const next = round(packs.reduce((s, b) => !b.expiry || b.expiry > expiry ? s + b.amount : s, 0))
      equal(resolveEffectiveCredits({ credits: total, creditsExpiring, expiryBuckets }, expiry).credits, next)
    }
  }
})

for (const [later, remaining, expired] of [
  [59.994, 59.99, 40.01], [0.014, 0.01, 40.01], [0.004, 0, 40.01], [60, 60, 40],
] as const) {
  await test('TRAE 首批到期前后分别解析，后续原始额度 ' + later, async (pool, _sql, open) => {
    const entries: [number, number][] = [[40.004, now], [later, now + 30 * 86_400_000]]
    const before = await parseTraeAt(now - minute, entries)
    const after = await parseTraeAt(now, entries)
    equal(before.packages.length, 2)
    equal(after.packages.length, 1)
    equal(after.total, remaining)
    await pool.upsertAccount({ ...account, provider: 'trae' }, now - minute)
    await pool.updateBalance(uid, now - minute, before)
    const saved = (await open().getAccount(uid))!
    equal(saved.expiryBuckets?.map(b => b.amount).join(), [expired, remaining].filter(Boolean).join())
    equal(resolveEffectiveCredits(saved, now).credits, after.total)
    await pool.updateBalance(uid, now, after)
    const state = (await open().getAccount(uid))!
    equal(state.samples.map(s => s.credits).join(), [remaining, remaining].join())
    equal(state.coolKind, '')
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalBurned, 0)
    equal(deltas.totalGained, 0)
    equal(deltas.totalExpired, expired)
  })
}

for (const [a, b, c, remaining] of [[0.001, 0.003, 0.051, 0.05], [0.004, 0.005, 0.046, 0.06]] as const) {
  await test('TRAE 后续三包恰在半分边界，按上游原顺序舍入至 ' + remaining, async pool => {
    const entries: [number, number][] = [[40.004, now], [a, now + minute], [b, now + 2 * minute], [c, now + 3 * minute]]
    const before = await parseTraeAt(now - minute, entries)
    const after = await parseTraeAt(now, entries)
    equal(after.total, remaining)
    await pool.upsertAccount({ ...account, provider: 'trae' }, now - minute)
    await pool.updateBalance(uid, now - minute, before)
    equal(resolveEffectiveCredits((await pool.getAccount(uid))!, now).credits, remaining)
    await pool.updateBalance(uid, now, after)
    const { deltas } = await pool.getCreditsSummary(period)
    equal(deltas.totalBurned, 0)
    equal(deltas.totalGained, 0)
    equal(deltas.totalExpired, Math.round((before.total - remaining) * 100) / 100)
  })
}

await test('TRAE 三个批次按每次解析的剩余总额分摊，保留真实小额消费', async pool => {
  const entries: [number, number][] = [[0.009, now + 2 * minute], [40.004, now], [0.014, now + minute]]
  await pool.upsertAccount({ ...account, provider: 'trae' }, now - minute)
  for (const at of [now - minute, now, now + minute]) {
    const parsed = await parseTraeAt(at, entries)
    await pool.updateBalance(uid, at, parsed)
    const state = (await pool.getAccount(uid))!
    equal(state.coolKind, '')
    equal(resolveEffectiveCredits(state, at + minute).credits, (await parseTraeAt(at + minute, entries)).total)
    equal((await pool.getCreditsSummary(period)).deltas.totalBurned, 0)
  }
  await pool.appendLog({ id: 'real', uid, model: 'm', time: now + minute + 1, credit: 0.005 })
  await pool.updateBalance(uid, now + minute + 2, await parseTraeAt(now + minute + 2, [[0.004, now + 2 * minute]]))
  const summary = await pool.getCreditsSummary(period)
  equal(summary.byModel[0]?.credits, 0.005)
  equal(summary.deltas.totalBurned, 0.01)
  equal((await pool.getAccount(uid))?.coolKind, 'soft')
})

await test('缺失首批明细时更晚的包不能推迟临期合计的到期时刻', async () => {
  for (const days of [1, 80]) {
    const buckets = extractExpiryBuckets([{ expiry: now + days * 86_400_000, amount: 100 }],
      100, now, now - minute, { capToExpiring: true })
    equal(buckets.length, 1)
    equal(buckets[0]?.expiry, now)
    equal(buckets[0]?.amount, 100)
  }
})

await test('CodeArts 首批不足以承担尾差或明细明显超额时，仍按到期顺序封顶', async () => {
  for (const [first, later, expected] of [[0.01, 1.01, '0.01,0.99'], [0.8, 0.6, '0.8,0.2']] as const) {
    const packages = [{ expiry: now, amount: first }, { expiry: now + minute, amount: later }]
    const buckets = extractExpiryBuckets(packages, 1, now, now - minute, { provider: 'codearts', capToExpiring: true })
    equal(buckets.map(b => b.amount).join(), expected)
  }
})

await test('原精度子包按剩余总额舍入，其他渠道保留原精度', async () => {
  for (const provider of ['trae-v5', 'lobsterai', 'zcode']) {
    const packages = [{ expiry: now, amount: 40.004 }, { expiry: now + minute, amount: 0.014 }]
    const buckets = extractExpiryBuckets(packages, 40.02, now, now - minute, { provider, capToExpiring: true })
    equal(buckets.map(b => b.amount).join(), provider === 'zcode' ? '40.006,0.014' : '40.01,0.01')
  }
})

await test('缺少临期合计时仅扣有明确到期窗口的明细', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 100, expiring: 0, earliestExpiry: now,
    packages: [{ amount: 40, expiry: now - 1 }, { amount: 30, expiry: now }] })
  equal((await pool.getAccount(uid))?.credits, 70)
})

await test('本轮仅有不足一个微积分的正额明细时不误扣整个合计', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 100, expiring: 100, earliestExpiry: now,
    packages: [{ amount: 0.0000001, expiry: now }, { amount: 100, expiry: now + minute }] })
  equal((await pool.getAccount(uid))?.credits, 100)
  equal((await pool.getAccount(uid))?.creditsEarliestExpiry, now + minute)
})

await test('最早到期时刻已到时按到期明细扣除，不用未来包抵消', async (pool) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, { credits: 200, expiring: 100, earliestExpiry: now,
    packages: [{ expiry: now, amount: 100 }, { expiry: now + minute, amount: 60 }] })
  const state = (await pool.getAccount(uid))!
  equal(state.credits, 100)
  equal(state.creditsExpiring, 0)
  equal(state.creditsEarliestExpiry, 0)
})

await test('硬冷却建立前发出的余额查询不能覆盖可信零余额或解冻', async (pool, sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(0))
  await pool.applyFailure({ uid, kind: 'hard', now: now + 20 })
  await open().updateBalance(uid, now + 10, balance(100))
  equal(await pool.clearHardIfRecovered(uid, 100, now + 10), false)
  equal(await pool.clearHardIfRecovered(uid, 100, now + 30), false)
  const saved = (await open().getAccount(uid))!
  equal(saved.hardBalancePendingSince, now + 20)
  equal(saved.samples.map(s => s.credits).join(), '0')
  equal(resolveEffectiveCredits(saved, now + 30).credits, 0)
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots').one().n, 1)
  await pool.updateBalance(uid, now + 31, balance(80))
  equal(await open().clearHardIfRecovered(uid, 80, now + 31), true)
})

await test('首次查询倒流时不能用回调时刻把展示余额当成首次恢复', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.applyFailure({ uid, kind: 'hard', now: now + 20 })
  await pool.updateBalance(uid, now + 10, balance(100))
  equal(await open().clearHardIfRecovered(uid, 100, now + 30), false)
  equal((await pool.getAccount(uid))?.coolKind, 'hard')
  await pool.updateBalance(uid, now + 31, balance(100))
  equal(await pool.clearHardIfRecovered(uid, 100, now + 31), true)
})

await test('CodeArts 只有无日期总额展示项时按合计到期，不解冻硬冷却', async (pool, sql) => {
  const b = extractCodeArtsBalance({
    metrics: [{ name: 'usageTotalPackageCredit', package_credit_remain: 100 }],
    package: { expire_time: now },
  }, now - minute)
  equal(b.packages.length, 1)
  equal(b.packages[0]?.expiry, 0)
  equal(b.expiring, 100)
  equal(b.earliestExpiry, now)
  await pool.upsertAccount({ ...account, provider: 'codearts' }, now - 1)
  await pool.applyFailure({ uid, kind: 'hard', now: now - 1 })
  await pool.updateBalance(uid, now, { ...b, credits: b.total })
  equal(await pool.clearHardIfRecovered(uid, b.total, now), false)
  const row = sql.exec<{ credits: number; expiring: number; earliest_expiry: number }>(
    'SELECT credits, expiring, earliest_expiry FROM credit_snapshots').one()
  equal(row.credits, 0)
  equal(row.expiring, 0)
  equal(row.earliest_expiry, 0)
})

for (const part of [false, true]) {
  await test(part ? 'WorkBuddy 同窗两批到期只扣首批，八十天长期包不入桶' : 'WorkBuddy 八十天长期包不能抵消刚到期的临期额度',
    async (pool, sql, open) => {
      const day = 86400000
      const expiry = Date.now() + minute
      const packages = [[part ? 40 : 100, expiry], [100, expiry + 80 * day]]
      if (part) packages.push([60, expiry + 2 * day])
      const original = globalThis.fetch
      try {
        globalThis.fetch = async () => Response.json({ code: 0, data: { Response: { Data: {
          Accounts: packages.map(([amount, end]) => ({ CycleCapacityRemain: amount, DeductionEndTime: end, Status: 1 })),
        } } } })
        const b = await bindBuddy({} as Env).balance!({
          provider: 'buddy', uid, nickname: '甲', accessToken: 'test', refreshToken: '', expiresAt: expiry, extras: {},
        }, AbortSignal.timeout(2000))
        equal(b.total, 200)
        equal(b.expiring, 100)
        equal(b.earliestExpiry, expiry)
        equal(b.packages.length, packages.length)
        await pool.upsertAccount(account, expiry - minute)
        await pool.updateBalance(uid, expiry, { ...b, credits: b.total })
        const saved = (await open().getAccount(uid))!
        equal(saved.credits, part ? 160 : 100)
        equal(saved.creditsExpiring, part ? 60 : 0)
        equal(saved.creditsEarliestExpiry, part ? expiry + 2 * day : 0)
        equal(saved.expiryBuckets?.length ?? 0, part ? 1 : 0)
        equal(sql.exec<{ credits: number }>('SELECT credits FROM credit_snapshots').one().credits, saved.credits)
      } finally {
        globalThis.fetch = original
      }
    })
}

await test('旧峰值恢复只能使用复活后本周期的同值快照', async (pool, sql, open) => {
  const expiry = now + minute
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(200))
  await pool.revive(uid, now + 1)
  await pool.updateBalance(uid, now + 2, { credits: 200, expiring: 100, earliestExpiry: expiry })
  // 模拟旧版只存采样余额与独立峰值，保留真实的跨周期同值快照。
  const legacy = (await pool.getAccount(uid))!
  delete legacy.ceilingPeakExpiryBuckets
  legacy.samples = legacy.samples.map(({ credits, at }) => ({ credits, at }))
  writeAccount(sql, uid, 'cn', JSON.stringify(legacy), now + 2)
  const restored = (await open().getAccount(uid))!
  equal(computeAccountUsedPct(restored, expiry).usedPct, 0)
  equal(restored.ceilingPeakExpiryBuckets?.[0]?.amount, 100)
  await open().updateBalance(uid, expiry, balance(100))
  equal((await open().getAccount(uid))?.ceilingPeakCredits, 100)
})

for (const empty of [true, false]) {
  await test(empty ? '无采样时不借历史快照认定永久峰值' : '复活时刻之前的同值峰值不能复用', async (pool, sql, open) => {
    recordCreditSnapshot(sql, { realm: 'cn', uid, provider: 'buddy', at: now, credits: 200 })
    await pool.upsertAccount(account, now)
    if (!empty) await pool.revive(uid, now + 1)
    await pool.upsertAccount({ ...(await open().getAccount(uid))!, credits: 150, ceilingPeakCredits: 200,
      samples: empty ? [] : [{ credits: 150, at: now + 2 }] }, now + 2)
    equal((await open().getAccount(uid))?.ceilingPeakExpiryBuckets, undefined)
    if (!empty) equal(JSON.parse(sql.exec<{ state: string }>('SELECT state FROM accounts').one().state).ceilingPeakResetAt, now + 1)
  })
}

await test('旧库永久峰值滚出六条采样后仍保持八成水位，临界排名乙先于甲', async (pool, sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now, balance(1000))
  for (let i = 1; i <= 6; i++) await pool.updateBalance(uid, now + i, balance(200))
  const legacy = (await pool.getAccount(uid))!
  equal(legacy.samples.length, 6)
  equal(legacy.samples.every(s => s.credits === 200), true)
  delete legacy.ceilingPeakExpiryBuckets
  legacy.samples = legacy.samples.map(({ credits, at }) => ({ credits, at }))
  writeAccount(sql, uid, 'cn', JSON.stringify(legacy), now + 6)
  const expiry = now + minute
  await open().updateBalance(uid, now + 7, { credits: 250, expiring: 50, earliestExpiry: expiry })
  const a = (await open().getAccount(uid))!
  const b = { ...account, uid: 'b', credits: 205, ceilingPeakCredits: 1000 }
  equal(rankAccountsByCeiling([a, b], () => 0, 79, expiry).map(s => s.uid).join(), 'b,a')
  equal(computeAccountUsedPct(a, expiry).usedPct, 80)
  equal(a.ceilingPeakExpiryBuckets?.length, 0)
  await open().updateBalance(uid, expiry, balance(200))
  equal((await open().getAccount(uid))?.ceilingPeakCredits, 1000)
})

await test('旧库同值峰值都滚出窗口时取最近一次，排除未来快照', async (pool, sql, open) => {
  const expiry = now + minute
  const base = { realm: 'cn', uid, provider: 'buddy', credits: 200 }
  recordCreditSnapshot(sql, { ...base, at: now })
  recordCreditSnapshot(sql, { ...base, at: now + 1, expiring: 100, earliestExpiry: expiry })
  recordCreditSnapshot(sql, { ...base, at: now + 10 })
  await pool.upsertAccount({ ...account, credits: 180, ceilingPeakCredits: 200,
    creditsExpiring: 80, creditsEarliestExpiry: expiry, expiryBuckets: [{ expiry, amount: 80 }],
    samples: Array.from({ length: 6 }, (_, i) => ({ credits: 180, at: now + i + 2 })) }, now + 7)
  equal((await open().getAccount(uid))?.ceilingPeakExpiryBuckets?.[0]?.amount, 80)
})

await test('新库首笔快照后仍保留首次查询的用量回填机会', async (pool, sql) => {
  recordCreditSnapshot(sql, { realm: 'cn', uid, provider: 'buddy', credits: 100, at: now })
  insertRequestLog(sql, 'cn', { uid, model: 'legacy', type: 'mcp', status: 204, time: now + 1 })
  const summary = await pool.getCreditsSummary(period)
  equal(summary.byModel[0]?.requests, 1)
  equal(summary.byModel[0]?.creditRequests, 0)
  equal((await pool.getCreditsSummary(period)).byModel[0]?.requests, 1)
})

await test('首次完整回填之后实时累计无用量成功请求，排除错误与非调用日志', async (pool, sql) => {
  await pool.getCreditsSummary(period)
  for (const [type, status] of [['api', 200], ['mcp', 299], ['api', 300], ['mcp', 500], ['error', 200]] as const) {
    await pool.appendLog({ uid, time: now, model: 'free', type, status })
  }
  const result = await pool.getCreditsSummary(period)
  equal(result.byModel[0]?.requests, 2)
  equal(result.byModel[0]?.creditRequests, 0)
  equal(result.byAccount[0]?.requests, 2)
  equal(sql.exec<{ n: number }>('SELECT SUM(requests) AS n FROM credit_usage_daily').one().n, 2)
})

await test('实时请求数与用量复用明细的默认类型和令牌字段', async (pool) => {
  await pool.getCreditsSummary(period)
  await pool.appendLog({ uid, time: now, type: '', status: 204, model: 'free' })
  await pool.appendLog({ uid, time: now, type: 'mcp', status: 200, model: 'free', inputTokens: 7, output_tokens: 3 })
  const row = (await pool.getCreditsSummary(period)).byModel[0]
  equal(row?.requests, 2)
  equal(row?.creditRequests, 0)
  equal(row?.inputTokens, 7)
  equal(row?.outputTokens, 3)
})

await test('无显式时间的成功请求跨午夜只计入日志所在日一次', async (pool, sql) => {
  recordCreditSnapshot(sql, { realm: 'cn', uid, provider: 'buddy', credits: 100, at: now })
  const clock = Date.now
  let time = now + minute - 1
  try {
    Date.now = () => time++
    await pool.appendLog({ uid, model: 'free', type: 'api', status: 200 })
  } finally { Date.now = clock }
  equal((await pool.getCreditsSummary(period)).byModel[0]?.requests, 1)
  equal(sql.exec<{ day: string }>('SELECT day FROM credit_usage_daily').one().day, '2026-12-28')
})

for (const credit of [0, 0.123456]) {
  await test('同一日志重放后明细、日账、小时趋势和冷回填只计一次，积分 ' + credit, async (pool, sql, open) => {
    const hourly = { sinceDay: '2026-12-28', untilDay: '2026-12-28', trendGranularity: 'hour' } as const
    const row = { id: 'replay', uid, model: 'm', type: 'api', status: 200, time: now, credit, inputTokens: credit ? 10 : 0 }
    await pool.getCreditsSummary(hourly)
    await pool.appendLog(row)
    await open().appendLog({ ...row, durationMs: 42, time: now + 1 })
    equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs').one().n, 1)
    equal(sql.exec<{ ms: number }>('SELECT duration_ms AS ms FROM request_logs').one().ms, 42)
    const cold = { exec: sql.exec.bind(sql) } as SqlStorage
    for (const result of [await pool.getCreditsSummary(hourly), queryCreditsPeriodSummary(cold, 'cn', hourly)]) {
      equal(result.byModel[0]?.requests, 1)
      equal(result.byModel[0]?.credits, credit)
      equal(result.byModel[0]?.creditRequests, credit ? 1 : 0)
      equal(result.byModel[0]?.inputTokens, row.inputTokens)
      equal(result.trendGranularity, 'hour')
      equal(result.trend.reduce((sum, h) => sum + h.requests, 0), 1)
    }
  })
}

await test('同日乱序追加时日账更新时间保持最新一次观测时间', async (pool, sql) => {
  for (const ms of [10, 1]) await pool.appendLog({ id: String(ms), uid, model: 'm', time: now + ms, credit: 1 })
  equal(sql.exec<{ updated_at: number }>('SELECT updated_at FROM credit_usage_daily').one().updated_at, now + 10)
})

await test('同一日志跨日换模型和账号时旧日回冲且保留其他贡献', async (pool, sql, open) => {
  const entry = { id: 'moved', uid, model: 'old', type: 'mcp', time: now, credit: 0.2, tokens: { input: 7, output: 5 } }
  await pool.appendLog({ ...entry, id: 'keep', credit: 0.1 })
  await pool.appendLog(entry)
  await pool.getCreditsSummary(period)
  await open().appendLog({ ...entry, time: now + minute, uid: 'b', model: 'new', credit: 0, tokens: { input: 2, output: 3 } })
  const cold = { exec: sql.exec.bind(sql) } as SqlStorage
  for (const result of [await pool.getCreditsSummary(period), queryCreditsPeriodSummary(cold, 'cn', period)]) {
    const old = result.rows.find(r => r.uid === uid)!
    equal(old.requests, 1)
    equal(old.credits, 0.1)
    equal(old.creditRequests, 1)
    equal(old.inputTokens, 7)
    equal(old.outputTokens, 5)
    const current = result.rows.find(r => r.uid === 'b')!
    equal(current.model, 'new')
    equal(current.requests, 1)
    equal(current.creditRequests, 0)
    equal(current.inputTokens, 2)
    equal(current.outputTokens, 3)
    equal(result.trend.map(d => d.requests).join(), '1,1')
  }
})

await test('旧库覆盖时先量化六位扣费，再从已舍入的日账撤销旧贡献', async (pool, sql) => {
  const row = { id: 'moved', uid, model: 'm', time: now, credit: 0.2000005 }
  await pool.appendLog({ ...row, id: 'keep', credit: 1 })
  await pool.appendLog(row)
  // 旧版明细保留原始小数，日账累加时已舍入到六位。
  sql.exec("UPDATE request_logs SET credit = ? WHERE id = 'moved'", row.credit)
  await pool.appendLog({ ...row, time: now + minute })
  equal((await pool.getCreditsSummary(period)).trend[0]?.credits, 1)
})

await test('覆盖旧库未累计的零用量日志不误减同日已记账的其他请求', async (pool, sql) => {
  const row = { id: 'moved', uid, model: 'm', time: now }
  await pool.appendLog({ ...row, id: 'keep', tokens: { input: 5 } })
  insertRequestLog(sql, 'cn', row)
  await pool.appendLog({ ...row, time: now + minute })
  equal(sql.exec<{ requests: number }>("SELECT requests FROM credit_usage_daily WHERE day='2026-12-28'").one().requests, 1)
  equal((await pool.getCreditsSummary(period)).byModel[0]?.requests, 2)
})

const oldCharges = [
  [0.2000004, 0.3000004, 0.3, 0.5],
  [0.2000005, 0.3000005, 0.300001, 0.500002],
] as const

async function moveOneCharge(pool: AccountPoolDO, amount: number, left: number) {
  await pool.appendLog({ id: 'one', uid, model: 'm', time: now + minute, credit: amount })
  const { trend } = await pool.getCreditsSummary(period)
  equal(trend[0]?.credits, left)
  equal(trend[0]?.requests, 1)
}

async function checkMovedCharges(pool: AccountPoolDO, sql: SqlStorage, total: number) {
  const summary = await pool.getCreditsSummary(period)
  equal(summary.activeDays, 1)
  equal(summary.earliestDay, '2026-12-29')
  equal(summary.byModel[0]?.credits, total)
  equal(summary.byModel[0]?.requests, 2)
  equal(summary.byModel[0]?.creditRequests, 2)
  equal(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM credit_usage_daily WHERE day='2026-12-28'").one().n, 0)
}

for (const [one, two, , total] of oldCharges) {
  await test('七位小数两笔连续跨日覆盖不留下虚假活跃日 ' + one, async (pool, sql, open) => {
    // 旧版单笔明细存七位，日账按累加结果舍入。
    for (const [id, credit] of [['one', one], ['two', two]] as const) {
      await pool.appendLog({ id, uid, time: now, model: 'm', credit })
      sql.exec('UPDATE request_logs SET credit = ? WHERE id = ?', credit, id)
    }
    sql.exec('UPDATE credit_usage_daily SET credits = 0.500001')
    await pool.appendLog({ id: 'one', uid, model: 'm', time: now + minute, credit: one })
    await pool.appendLog({ id: 'two', uid, model: 'm', time: now + minute, credit: two })
    await checkMovedCharges(open(), sql, total)
  })
}

await test('两笔旧扣费移走后，仅剩令牌的成功请求不带舍入尾差', async (pool, sql) => {
  for (const [id, credit] of [['one', 0.2], ['two', 0.3]] as const) {
    await pool.appendLog({ id, uid, time: now, model: 'm', credit })
  }
  await pool.appendLog({ id: 'free', uid, time: now, model: 'm', tokens: { input: 5 } })
  sql.exec('UPDATE credit_usage_daily SET credits = 0.500001')
  for (const id of ['one', 'two']) await pool.appendLog({ id, time: now, status: 500 })
  const row = (await pool.getCreditsSummary(period)).byModel[0]!
  equal(row.requests, 1)
  equal(row.inputTokens, 5)
  equal(row.creditRequests, 0)
  equal(row.credits, 0)
})

async function checkPrunedUsage(pool: AccountPoolDO) {
  const result = await pool.getCreditsSummary(period)
  const row = result.byModel.find(r => r.model === 'm')!
  equal(row.requests, 1)
  equal(row.inputTokens, 7)
  equal(row.outputTokens, 11)
  equal(row.creditRequests, 0)
  equal(row.credits, 0)
}

for (const counted of [false, true]) {
  await test('已裁剪令牌请求不能被覆盖的零用量请求抵消，原计数 ' + (counted ? 2 : 1), async (pool, sql) => {
    const b = { id: 'b', uid, model: 'm', time: now + 1 }
    await pool.appendLog({ ...b, id: 'a', time: now, tokens: { input: 7, output: 11 } })
    if (counted) await pool.appendLog(b)
    else insertRequestLog(sql, 'cn', b)
    sql.exec("DELETE FROM request_logs WHERE id='a'")
    await pool.getCreditsSummary(period)
    await pool.appendLog({ ...b, status: 500 })
    await checkPrunedUsage(pool)
  })
}

await test('裁剪后保留两笔付费与一笔可见免费请求的计数和用量', async (pool, sql) => {
  const row = { uid, model: 'm', time: now }
  for (const id of ['paid1', 'paid2']) await pool.appendLog({ ...row, id, credit: 0.3, tokens: { input: 1 } })
  await pool.appendLog({ ...row, id: 'free' })
  insertRequestLog(sql, 'cn', { ...row, id: 'old' })
  sql.exec("DELETE FROM request_logs WHERE id IN ('paid1', 'paid2')")
  await pool.getCreditsSummary(period)
  await pool.appendLog({ ...row, id: 'old', status: 500 })
  const m = (await pool.getCreditsSummary(period)).byModel[0]!
  equal(m.requests, 3)
  equal(m.creditRequests, 2)
  equal(m.credits, 0.6)
  equal(m.inputTokens, 2)
})

await test('跨日撤销一笔扣费保留已裁剪和仍可见的两笔消费', async (pool, sql, open) => {
  const row = { uid, model: 'm', time: now }
  await pool.appendLog({ ...row, id: 'pruned', credit: 2, inputTokens: 7 })
  await pool.appendLog({ ...row, id: 'visible', credit: 3, inputTokens: 5 })
  await pool.appendLog({ ...row, id: 'move', credit: 4, inputTokens: 2 })
  sql.exec("DELETE FROM request_logs WHERE id='pruned'")
  await pool.appendLog({ ...row, id: 'move', time: now + minute, credit: 4, inputTokens: 2 })
  const m = (await open().getCreditsSummary({ ...period, untilDay: '2026-12-28' })).byModel[0]!
  equal(m.requests, 2)
  equal(m.creditRequests, 2)
  equal(m.credits, 5)
  equal(m.inputTokens, 12)
})

await test('日志入账标记随覆盖与回滚持久化，旧版未入账的完整明细能撤销', async (pool, sql, open) => {
  const entry = { uid, model: 'm', time: now }
  const flags = () => sql.exec<{ flag: number }>(
    'SELECT usage_accounted AS flag FROM request_logs ORDER BY id').toArray().map(r => r.flag).join()
  migrate(sql)
  migrate(sql)
  insertRequestLog(sql, 'cn', { ...entry, id: 'a', inputTokens: 2, outputTokens: 3 })
  await pool.appendLog({ ...entry, id: 'b' })
  await pool.appendLog({ ...entry, id: 'c', status: 500 })
  equal(flags(), '0,15,0')
  equal((await pool.getCreditsSummary(period)).byModel[0]?.requests, 2)
  equal(flags(), '15,15,0')
  await open().appendLog({ ...entry, id: 'a', status: 500 })
  await open().appendLog({ ...entry, id: 'c', input_tokens: 7, output_tokens: 11 })
  equal(flags(), '0,15,15')
  const m = (await pool.getCreditsSummary(period)).byModel[0]!
  equal([m.requests, m.inputTokens, m.outputTokens].join(), '2,7,11')
})

await test('同一日志跨午夜覆盖只保留新自然日，撤销成功请求后不留空账', async (pool, sql) => {
  const row = { id: 'replacement', uid, time: now, model: 'm', type: 'api' }
  await pool.appendLog(row)
  await pool.appendLog({ ...row, time: now + minute })
  const result = await pool.getCreditsSummary(period)
  equal(result.byModel[0]?.requests, 1)
  equal(result.earliestDay, '2026-12-29')
  equal(result.activeDays, 1)
  await pool.appendLog({ ...row, status: 500 })
  equal((await pool.getCreditsSummary(period)).byModel.length, 0)
  await pool.appendLog({ ...row, status: 204, credit: 8 })
  await pool.appendLog({ ...row, status: 204, type: 'mcp', credit: 3 })
  const updated = (await pool.getCreditsSummary(period)).byModel[0]!
  equal(updated.requests, 1)
  equal(updated.credits, 3)
  equal(updated.creditRequests, 1)
  await pool.appendLog({ ...row, type: 'error' })
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_usage_daily').one().n, 0)
})

await test('同一日志重放不能挤掉额度内的其他行，新增才触发裁剪', async (_pool, sql) => {
  for (const id of ['a', 'b', 'b', 'b']) insertRequestLog(sql, 'cn', { id, time: now }, 2)
  const ids = () => sql.exec<{ id: string }>('SELECT id FROM request_logs ORDER BY id').toArray().map(r => r.id).join()
  equal(ids(), 'a,b')
  insertRequestLog(sql, 'cn', { id: 'c', time: now + 1 }, 2)
  equal(ids(), 'b,c')
})

await test('覆盖时新日账写入失败，明细、旧日账与裁剪计数共同回滚', async (pool, sql) => {
  const row = { id: 'moved', time: now, uid, model: 'm', credit: 1 }
  await pool.appendLog(row)
  await pool.appendLog({ ...row, id: 'other', model: 'existing', uid: 'b' })
  sql.exec('CREATE UNIQUE INDEX fail_new_model ON credit_usage_daily(model)')
  let failed = false
  try { await pool.appendLog({ ...row, model: 'existing' }) } catch { failed = true }
  equal(failed, true)
  equal(sql.exec<{ model: string }>("SELECT model FROM request_logs WHERE id='moved'").one().model, 'm')
  equal(sql.exec<{ n: number }>("SELECT usage_accounted AS n FROM request_logs WHERE id='moved'").one().n, 15)
  equal(sql.exec<{ n: number }>("SELECT requests AS n FROM credit_usage_daily WHERE model='m'").one().n, 1)
  insertRequestLog(sql, 'cn', { ...row, id: 'next' }, 3)
  equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs').one().n, 3)
})

await test('未开锁时展示仅跟随展示桶到期，开启永久锁后保护可信永久余额', async (pool, _sql, open) => {
  await pool.upsertAccount(account, now)
  await pool.updateBalance(uid, now + 2, balance(100))
  const shown = async (at: number) => resolveEffectiveCredits((await open().listAccounts('cn', at))[0]!, at)
  await pool.updateBalance(uid, now, balance(0))
  equal((await shown(now + 3)).credits, 0)
  await pool.setPermanentLock('buddy', true)
  equal((await shown(now + 3)).credits, 100)
  await pool.setPermanentLock('buddy', false)
  await pool.updateBalance(uid, now, { credits: 150, expiring: 50, earliestExpiry: now + minute })
  equal((await shown(now + 3)).credits, 150)
  equal((await shown(now + 3)).expiring, 50)
  equal((await shown(now + minute)).credits, 100)
  await pool.setPermanentLock('buddy', true)
  equal((await shown(now + 3)).expiring, 0)
  await pool.updateBalance(uid, now, balance(175))
  equal((await shown(now + 3)).credits, 175)
  await pool.updateBalance(uid, now, balance(0))
  equal((await shown(now + 3)).credits, 100)
  equal((await pool.getAccount(uid))?.credits, 100)
})

// 以下用例在内存服务端执行真实路由。
await test('媒体永久锁不能因倒流零余额而放行已锁账号', async () => {
  const { createNodeRuntime } = await import('../src/server/env.js')
  const { executeMediaWithFailover, selectMediaCandidates, NoAvailableMediaAccountError } =
    await import('../src/gateway/media-router.js')
  const { env, db } = createNodeRuntime(':memory:')
  env.CREDENTIAL_KEY = crypto.randomUUID()
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  try {
    await pool.upsertAccount(account, now)
    await pool.putCredential(uid, { uid, nickname: '甲', accessToken: 'test', refreshToken: '', expiresAt: now + minute }, now)
    await pool.setPermanentLock('buddy', true)
    await pool.updateBalance(uid, now + 2, balance(100))
    await pool.updateBalance(uid, now + 1, balance(0))
    const options = { now: now + 3, requireCredits: true }
    const candidates = await selectMediaCandidates(pool, 'cn', 'buddy', options)
    let attempts = 0
    const run = () => executeMediaWithFailover(env, [{ realm: 'cn', providerId: 'buddy' }], async () => ++attempts, options)
    let blocked = false
    try { await run() } catch (e) {
      if (!(e instanceof NoAvailableMediaAccountError)) throw e
      blocked = true
    }
    equal(attempts, 0)
    equal(blocked, true)
    equal(candidates.length, 0)
    equal(resolveEffectiveCredits((await pool.getAccount(uid))!, options.now).credits, 100)
    // 媒体路由先取列表，再读锁。两次调用之间刚好开启锁时，旧列表也不能把永久号变成零分兜底。
    await pool.setPermanentLock('buddy', false)
    const switching = {
      async listAccounts(realm: string, at: number) {
        const rows = await pool.listAccounts(realm, at)
        await pool.setPermanentLock('buddy', true)
        return rows
      },
      getPermanentLocks: () => pool.getPermanentLocks(),
    } as typeof pool
    equal((await selectMediaCandidates(switching, 'cn', 'buddy', options)).length, 0)
    await pool.updateBalance(uid, now + 1, { credits: 100, expiring: 100, earliestExpiry: now + minute })
    equal((await selectMediaCandidates(pool, 'cn', 'buddy', options)).length, 0)
    await pool.updateBalance(uid, now + 3, { credits: 100, expiring: 100, earliestExpiry: now + minute })
    equal((await run()).attempts, 1)
    equal(attempts, 1)
  } finally {
    db.close()
  }
})

await test('HTTP 首笔快照后成功无用量的 API 与 MCP 请求各统计一次', async () => {
  const { createNodeRuntime } = await import('../src/server/env.js')
  const { default: worker } = await import('../src/index.js')
  const { env, db } = createNodeRuntime(':memory:')
  env.API_KEY = crypto.randomUUID()
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const clock = Date.now
  try {
    Date.now = () => now + minute
    await pool.upsertAccount(account, now)
    await pool.updateBalance(uid, now, balance(100))
    for (const type of ['api', 'mcp']) await pool.appendLog({ uid, model: type, type, status: 200, time: now + 1 })
    const res = await worker.fetch(new Request('http://localhost/admin/credits/summary?realm=cn&period=day&anchor=2026-12-28',
      { headers: { authorization: 'Bearer ' + env.API_KEY } }), env,
      { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
    equal(res.status, 200)
    const summary = await res.json<Awaited<ReturnType<AccountPoolDO['getCreditsSummary']>>>()
    equal(summary.byModel.length, 2)
    equal(summary.byModel.every(m => m.requests === 1 && m.creditRequests === 0 && m.credits === 0), true)
    equal(summary.byAccount[0]?.requests, 2)
    equal(summary.trend.reduce((total, point) => total + point.requests, 0), 2)
  } finally {
    Date.now = clock
    db.close()
  }
})

await test('HTTP 日报和分析接口各返回一条兼容展示记录', async () => {
  const { createNodeRuntime } = await import('../src/server/env.js')
  const { default: worker } = await import('../src/index.js')
  const { env, db } = createNodeRuntime(':memory:')
  env.API_KEY = crypto.randomUUID()
  const clock = Date.now
  try {
    Date.now = () => now + 10
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    await pool.upsertAccount({ ...account, provider: 'zcode' }, now)
    for (const [i, credits] of [500000, 450000, 100, 90, 200, 150].entries()) {
      await pool.updateBalance(uid, now + i, { ...balance(credits), unit: i === 2 || i === 3 ? 'credit' : 'token' })
    }
    for (const path of ['daily?realm=cn&date=2026-12-28', 'analytics?realm=cn&days=1']) {
      const res = await worker.fetch(new Request('http://localhost/admin/credits/' + path,
        { headers: { authorization: 'Bearer ' + env.API_KEY } }), env,
        { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
      equal(res.status, 200)
      const { deltas } = await res.json<{ deltas: ReturnType<typeof summarizeCreditDeltas> }>()
      equal(deltas.accounts.length, 1)
      equal(deltas.accounts[0]?.startCredits, 100)
      equal(deltas.accounts[0]?.endCredits, 90)
      equal(deltas.totalBurned, 10)
      equal(deltas.segments?.length, 3)
    }
  } finally {
    Date.now = clock
    db.close()
  }
})

for (const early of [false, true]) {
  await test(early ? 'HTTP 提前单刷后批量刷新跨日遇到更晚扣费' : 'HTTP 批量刷新跨日交错只在下一次顺序观测结算一次消费',
    () => checkCrossDayRefresh(early))
}

await test('HTTP 跨日批量查到的新余额不套用旧到期桶', () => checkCrossDayRefresh(false, 'expiry'))
await test('HTTP 批量刷新切换单位按令牌展示且排除在积分汇总外', () => checkCrossDayRefresh(false, 'token'))
await test('HTTP 批量刷新后余额接口与账号列表同步展示最新的 150', () => checkCrossDayRefresh(false, 'refill'))
await test('HTTP 未开永久锁时跨日批量查到零余额如实展示', () => checkCrossDayRefresh(false, 'zero'))
await test('HTTP 未开永久锁时跨日批量查到 150 含临期 50 如实展示', () => checkCrossDayRefresh(false, 'temporary'))
await test('HTTP 未开永久锁的零余额展示不随旧可信桶到期回跳', () => checkCrossDayRefresh(false, 'stable'))

async function checkCrossDayRefresh(early: boolean, mode: 'charge' | 'expiry' | 'token' | 'refill' | 'zero' | 'temporary' | 'stable' = 'charge') {
  const { createNodeRuntime } = await import('../src/server/env.js')
  const { findProvider } = await import('../src/providers/index.js')
  const { default: worker } = await import('../src/index.js')
  const { env, db } = createNodeRuntime(':memory:')
  env.API_KEY = crypto.randomUUID()
  env.CREDENTIAL_KEY = crypto.randomUUID()
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const provider = findProvider('cline')!
  const original = provider.balance
  const clock = Date.now
  const midnight = now + minute
  const first = midnight - (early ? 9000 : 5000)
  const before = mode === 'expiry' || mode === 'stable' ? 200 : mode === 'token' ? 0 : mode === 'refill' ? 90 : 100
  const after = mode === 'charge' ? 90 : mode === 'token' ? 500000 : mode === 'zero' || mode === 'stable' ? 0 : 150
  let time = midnight - 10000
  let enter!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => { enter = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  const refresh = async (id?: string) => {
    const response = await worker.fetch(new Request('http://localhost/admin/accounts/balance', { method: 'POST',
      headers: { authorization: 'Bearer ' + env.API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ realm: 'cn', uid: id }),
    }), env, { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
    equal(response.status, 200)
    return response.json<{ refreshed: number; results: Array<{ credits: number }> }>()
  }
  try {
    Date.now = () => time
    for (const id of ['a', 'b']) {
      await pool.upsertAccount({ ...account, uid: id, provider: 'cline' }, time)
      await pool.putCredential(id, { uid: id, nickname: id, accessToken: 'test', refreshToken: '', expiresAt: time + 3600000 }, time)
    }
    provider.balance = async ({ uid: id }) => {
      if (id === 'a') {
        enter()
        await waiting
        return { total: 10, expiring: 0, earliestExpiry: 0, packages: [], unit: 'credit' }
      }
      const expiring = time < midnight ? (mode === 'expiry' || mode === 'stable' ? 100 : 0) : mode === 'temporary' ? 50 : 0
      const expiry = mode === 'expiry' ? midnight : midnight + 10 * minute
      return { total: time < midnight ? before : after, expiring, earliestExpiry: expiring ? expiry : 0,
        packages: expiring ? [{ name: '临期', amount: expiring, expiry }] : [],
        unit: time >= midnight && mode === 'token' ? 'token' : 'credit' }
    }
    const single = async () => {
      time = first
      equal((await refresh('b')).results[0]?.credits, before)
    }
    if (early) await single()
    time = midnight - 6000
    const batch = refresh()
    await Promise.race([started, batch.then(() => { throw new Error('批量刷新未等待甲账号') })])
    if (!early) await single()
    time = midnight + 1000
    if (mode === 'charge') await pool.appendLog({ uid: 'b', model: 'm', credit: 10, time })
    time = midnight + 2000
    release()
    const result = await batch
    equal(result.refreshed, 2)
    equal(result.results[1]?.credits, after)
    for (const at of mode === 'stable' ? [time, midnight + 10 * minute, midnight + 11 * minute] : [time]) {
      time = at
      const list = await worker.fetch(new Request('http://localhost/admin/accounts?realm=cn',
        { headers: { authorization: 'Bearer ' + env.API_KEY } }), env,
        { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
      equal(list.status, 200)
      const view = await list.json<{ accounts: Array<{ uid: string; credits: number; balanceUnit: string; creditsExpiring: number }>;
        summary: { totalCredits: number; totalExpiringCredits: number } }>()
      const shown = view.accounts.find(a => a.uid === 'b')!
      equal(shown.credits, after)
      equal(shown.creditsExpiring, mode === 'temporary' ? 50 : 0)
      equal(shown.balanceUnit, mode === 'token' ? 'token' : 'credit')
      equal(view.summary.totalCredits, mode === 'token' ? 10 : 10 + after)
      equal(view.summary.totalExpiringCredits, shown.creditsExpiring)
    }
    if (mode !== 'charge') return
    time = midnight + 714000
    await refresh('b')
    const summary = await pool.getCreditsSummary(period)
    equal(summary.deltas.totalBurned, 10)
    equal(summary.deltas.totalGained, 0)
    equal(summary.trend.map(t => t.snapshotBurned).join(), '0,10')
    const snaps = db.prepare("SELECT at FROM credit_snapshots WHERE uid='b' ORDER BY id").all()
    equal(snaps.map(s => s.at).join(), [first, time].join())
  } finally {
    release()
    provider.balance = original
    Date.now = clock
    db.close()
  }
}

// 磁盘升级测试按 v2.4.2 的表结构和原始行值建库，每个阶段都关闭并重开连接。
async function diskUpgrades() {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'flr-v242-usage-'))
  try {
    type SeedRows = (sql: SqlStorage, log: (id: string, time: number, model: string, user: string,
      input: number, output: number, credit: number) => void) => void
    function seed(file: string, data: [number, number] | 'pruned' | SeedRows) {
      const db = openSqliteDatabase(join(dir, file))
      try {
        const sql: SqlStorage = createNodeDurableObjectState({ db, instanceId: 'pool:cn' }).storage.sql
        // 首次查询前 system_kv 和 credit_ledger_meta 均为空，旧账号日账尚无分段列。
        sql.exec(`
          BEGIN;
          CREATE TABLE request_logs (
            id TEXT PRIMARY KEY, realm TEXT NOT NULL DEFAULT 'cn', time INTEGER NOT NULL,
            type TEXT NOT NULL DEFAULT 'api', model TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '',
            uid TEXT NOT NULL DEFAULT '', status INTEGER NOT NULL DEFAULT 200, duration_ms INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
            credit REAL NOT NULL DEFAULT 0, fallback_from TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}'
          );
          CREATE INDEX idx_reqlogs_realm_time ON request_logs(realm, time DESC);
          CREATE INDEX idx_reqlogs_realm_model ON request_logs(realm, model, time DESC);
          CREATE INDEX idx_reqlogs_realm_uid ON request_logs(realm, uid, time DESC);
          CREATE TABLE credit_snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT, realm TEXT NOT NULL DEFAULT 'cn', uid TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT 'buddy', credits REAL NOT NULL, expiring REAL NOT NULL DEFAULT 0,
            earliest_expiry INTEGER NOT NULL DEFAULT 0, unit TEXT NOT NULL DEFAULT 'credit',
            expiry_buckets TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL
          );
          CREATE INDEX idx_csnap_realm_uid_at ON credit_snapshots(realm, uid, at DESC);
          CREATE INDEX idx_csnap_realm_at ON credit_snapshots(realm, at DESC);
          CREATE TABLE credit_usage_daily (
            realm TEXT NOT NULL DEFAULT 'cn', day TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
            uid TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '', credits REAL NOT NULL DEFAULT 0,
            credit_requests INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (realm, day, model, uid)
          );
          CREATE INDEX idx_credit_daily_realm_day ON credit_usage_daily(realm, day);
          CREATE TABLE credit_account_daily (
            realm TEXT NOT NULL DEFAULT 'cn', day TEXT NOT NULL, uid TEXT NOT NULL,
            provider TEXT NOT NULL DEFAULT 'buddy', unit TEXT NOT NULL DEFAULT 'credit',
            burned REAL NOT NULL DEFAULT 0, gained REAL NOT NULL DEFAULT 0, expired REAL NOT NULL DEFAULT 0,
            net_delta REAL NOT NULL DEFAULT 0, start_credits REAL NOT NULL DEFAULT 0, end_credits REAL NOT NULL DEFAULT 0,
            samples INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (realm, day, uid)
          );
          CREATE INDEX idx_credit_acc_daily_realm_day ON credit_account_daily(realm, day);
          CREATE TABLE credit_ledger_meta (
            realm TEXT NOT NULL, key TEXT NOT NULL, done_at INTEGER NOT NULL, PRIMARY KEY (realm, key)
          );
        `)
        const log = db.prepare(`INSERT INTO request_logs (id, time, model, uid, input_tokens, output_tokens, credit, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, '{"stream":false}')`)
        if (typeof data === 'function') {
          data(sql, (...params) => log.run(...params))
        } else if (data === 'pruned') {
          log.run('a', now, 'm', uid, 7, 11, 0)
          log.run('b', now + 1, 'm', uid, 0, 0, 0)
          for (let i = 0; i < 9999; i++) log.run('f' + i, now + 2 + i, 'f', 'other', 0, 0, 0)
          // 旧版只累计有用量的请求，滚动裁剪只删除最早的明细。
          sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
                    VALUES ('2026-12-28', 'm', ?, 1, 7, 11, ?)`, uid, now)
          equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs').one().n, 10001)
          sql.exec(`DELETE FROM request_logs WHERE id IN (
            SELECT id FROM request_logs WHERE realm = 'cn' ORDER BY time, rowid LIMIT 1)`)
          equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs').one().n, 10000)
          equal(sql.exec<{ id: string }>("SELECT id FROM request_logs WHERE model='m'").one().id, 'b')
          equal(sql.exec<{ requests: number }>("SELECT requests FROM credit_usage_daily WHERE model='m'").one().requests, 1)
        } else {
          const [one, two] = data
          log.run('one', now, 'm', uid, 0, 0, one)
          log.run('two', now, 'm', uid, 0, 0, two)
          // 首笔保留原始精度，第二笔累加后才将日账舍入到六位。
          sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, credits, credit_requests, requests, updated_at)
                    VALUES ('2026-12-28', 'm', ?, ROUND(? + ?, 6), 2, 2, ?)`, uid, one, two, now)
          equal(sql.exec<{ credits: number }>('SELECT credits FROM credit_usage_daily').one().credits, 0.500001)
        }
        sql.exec('COMMIT')
      } finally { db.close() }
    }

    async function stage(file: string, run: (pool: AccountPoolDO, sql: SqlStorage) => Promise<void>) {
      const db = openSqliteDatabase(join(dir, file))
      try {
        const ctx = createNodeDurableObjectState({ db, instanceId: 'pool:cn' })
        await run(new AccountPoolDO(ctx, {} as Env), ctx.storage.sql)
      } finally { db.close() }
    }

    for (const [one, two, left, total] of oldCharges) {
      await test('v2.4.2 磁盘库两笔七位小数跨日迁移与重启 ' + one, async () => {
        const file = one + '.sqlite'
        const row = { uid, model: 'm', time: now }
        seed(file, [one, two])
        await stage(file, async pool => {
          await pool.getCreditsSummary(period)
          await moveOneCharge(pool, one, left)
        })
        await stage(file, async (pool, sql) => {
          equal((await pool.getCreditsSummary(period)).trend[0]?.credits, left)
          await pool.appendLog({ ...row, id: 'two', time: now + minute, credit: two })
          await checkMovedCharges(pool, sql, total)
        })
        await stage(file, (pool, sql) => checkMovedCharges(pool, sql, total))
      })
    }

    for (const [label, amounts, expected] of [
      ['向下舍入', [0.2000004, 0.3000004], 0.5],
      ['向上舍入', [0.2000005, 0.3000005], 0.500002],
      ['千笔微额', Array<number>(1000).fill(0.0000014), 0.001],
    ] as const) {
      await test('旧库七位小数跨日移走一笔后，三个 HTTP 接口与模型费率一致，' + label, async () => {
        const file = label + '.sqlite'
        seed(file, (sql, log) => {
          for (const [i, credit] of [...amounts, 1].entries()) {
            log('r' + i, now, 'm', uid, 1000, 0, credit)
            sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, credits, credit_requests, requests, input_tokens, updated_at)
              VALUES ('2026-12-28', 'm', ?, ?, 1, 1, 1000, ?)
              ON CONFLICT DO UPDATE SET credits = ROUND(credits + excluded.credits, 6),
              requests = requests + 1, credit_requests = credit_requests + 1, input_tokens = input_tokens + 1000`,
              uid, credit, now)
          }
        })
        await stage(file, async (pool, sql) => {
          const before = await pool.getDailyCredits(now - 1, now + 2, '2026-12-28')
          equal(before.byModel[0]?.credits, (1_000_000 + Math.round(expected * 1_000_000)) / 1_000_000)
          await pool.appendLog({ id: 'r' + amounts.length, time: now + minute, uid, model: 'm', inputTokens: 1000, credit: 1 })
          const point = { realm: 'cn', provider: 'buddy', uid }
          recordCreditSnapshot(sql, { ...point, at: now - 1, credits: 5 })
          recordCreditSnapshot(sql, { ...point, at: now + 1, credits: 5 - expected }, 0)
          equal(queryModelCostRates(sql, 'cn', now + 2)[0]?.deltaCredits, expected)
        })
        const { createNodeRuntime } = await import('../src/server/env.js')
        const { default: worker } = await import('../src/index.js')
        const { env, db } = createNodeRuntime(join(dir, file))
        const clock = Date.now
        try {
          Date.now = () => now + 10
          env.API_KEY = crypto.randomUUID()
          const get = async (path: string) => {
            const response = await worker.fetch(new Request('http://localhost/admin/credits/' + path,
              { headers: { authorization: 'Bearer ' + env.API_KEY } }), env,
              { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
            equal(response.status, 200)
            return response.json<{ byModel: { credits: number }[]; trend: { credits: number }[]
              modelRates: { totalCredits: number }[] }>()
          }
          const daily = await get('daily?realm=cn&date=2026-12-28')
          const summary = await get('summary?realm=cn&period=day&anchor=2026-12-28')
          const analytics = await get('analytics?realm=cn&days=1')
          equal([daily.byModel[0]?.credits, summary.byModel[0]?.credits, summary.trend[23]?.credits,
            analytics.modelRates[0]?.totalCredits].join(), Array(4).fill(expected).join())
        } finally { Date.now = clock; db.close() }
      })
    }

    await test('旧库恰好一万条且从未裁剪，已入账的令牌请求可以完整撤销', async () => {
      const file = 'full.sqlite'
      seed(file, (sql, log) => {
        log('a', now, 'm', uid, 7, 11, 0)
        for (let i = 0; i < 9999; i++) log('f' + i, now + 1 + i, 'f', 'other', 0, 0, 0)
        sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
                  VALUES ('2026-12-28', 'm', ?, 1, 7, 11, ?)`, uid, now)
      })
      await stage(file, async (pool, sql) => {
        equal(sql.exec<{ n: number }>("SELECT usage_accounted AS n FROM request_logs WHERE id='a'").one().n, 15)
        await pool.appendLog({ id: 'a', uid, model: 'm', time: now, status: 500 })
        equal((await pool.getCreditsSummary(period)).byModel.some(r => r.model === 'm'), false)
      })
    })

    const usage = (sql: SqlStorage) => sql.exec<{
      requests: number; credit_requests: number; credits: number; input_tokens: number; output_tokens: number
    }>(`SELECT requests, credit_requests, credits, input_tokens, output_tokens FROM credit_usage_daily
        WHERE realm='cn' AND day='2026-12-28' AND uid=? AND model='m'`, uid).toArray()
      .map(r => [r.requests, r.credit_requests, r.credits, r.input_tokens, r.output_tokens].join()).join('|')
    const fail = { id: 'b', uid, model: 'm', time: now + 1, status: 500 }
    const { createNodeRuntime } = await import('../src/server/env.js')
    const { default: worker } = await import('../src/index.js')
    for (const kind of ['完整明细', '缺少明细', '空数组', '仅汇总', '仅历史']) {
      await test('CodeArts 余额路由等额刷新与磁盘重启保留舍入证据，' + kind, async () => {
        const { findProvider } = await import('../src/providers/index.js')
        const file = 'codearts-' + kind + '.sqlite'
        const { env, db } = createNodeRuntime(join(dir, file))
        env.API_KEY = crypto.randomUUID()
        env.CREDENTIAL_KEY = crypto.randomUUID()
        const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
        const provider = findProvider('codearts')!
        const original = provider.balance
        const clock = Date.now
        const later: [number, number][] = [[0.006, now + 86_400_000], [0.006, now + 2 * 86_400_000]]
        const before = codeArtsRounded(now - minute, true, [[40, now], ...later])
        const summary = extractCodeArtsBalance({ metrics: [{ name: 'usageTotalPackageCredit',
          package_credit_remain: 40.01, package_credit_expiring_amount: 40.01, earliest_expiry: now }] }, now - 1)
        const packages = kind === '完整明细' ? before.packages : kind === '缺少明细' ? undefined :
          kind === '空数组' ? [] : kind === '仅汇总' ? summary.packages : [{ name: '历史', expiry: now - minute, amount: 10 }]
        try {
          Date.now = () => now - minute
          await pool.upsertAccount({ ...account, provider: 'codearts' }, Date.now())
          await pool.putCredential(uid, { uid, nickname: uid, accessToken: 'test', refreshToken: '', expiresAt: now + minute }, Date.now())
          await pool.updateBalance(uid, Date.now(), before)
          Date.now = () => now - 1
          // 兼容旧调用方完全省略 packages 的实际入参。
          provider.balance = async () => ({ ...summary, packages } as typeof summary)
          const response = await worker.fetch(new Request('http://localhost/admin/accounts/balance', { method: 'POST',
            headers: { authorization: 'Bearer ' + env.API_KEY, 'content-type': 'application/json' },
            body: JSON.stringify({ realm: 'cn', uid }),
          }), env, { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
          equal(response.status, 200)
          equal((await response.json<{ refreshed: number }>()).refreshed, 1)
        } finally { provider.balance = original; Date.now = clock; db.close() }
        await stage(file, async (pool, sql) => {
          const saved = (await pool.getAccount(uid))!
          equal(saved.expiryBuckets?.length, 3)
          equal(saved.expiryRounding?.expiry, now)
          equal(resolveEffectiveCredits(saved, now).credits, 0.02)
          equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots').one().n, 1)
          await pool.updateBalance(uid, now, codeArtsRounded(now, true, later))
        })
        await stage(file, async pool => {
          const s = (await pool.getAccount(uid))!
          equal(s.samples.map(p => p.credits).join(), '0.01,0.01,0.01')
          equal(s.coolKind, '')
          const { deltas } = await pool.getCreditsSummary(period)
          equal(deltas.totalBurned, 0)
          equal(deltas.totalExpired, 40)
        })
      })
    }

    async function checkHttp(file: string, left: number[]) {
      const { env, db } = createNodeRuntime(join(dir, file))
      env.API_KEY = crypto.randomUUID()
      const clock = Date.now
      try {
        Date.now = () => now + minute
        const response = await worker.fetch(new Request('http://localhost/admin/credits/summary?realm=cn&period=day&anchor=2026-12-28',
          { headers: { authorization: 'Bearer ' + env.API_KEY } }), env,
          { waitUntil() {}, passThroughOnException() {} } as ExecutionContext)
        equal(response.status, 200)
        const summary = await response.json<Awaited<ReturnType<AccountPoolDO['getCreditsSummary']>>>()
        equal(summary.activeDays, left.length ? 1 : 0)
        equal(summary.byModel.map(m => [m.requests, m.creditRequests, m.credits, m.inputTokens, m.outputTokens].join()).join(), left.join())
        equal(summary.trendGranularity, 'hour')
        const h = summary.trend[23]!
        equal([h.requests, h.credits, h.inputTokens, h.outputTokens].join(),
          left.length ? [left[0], left[2], left[3], left[4]].join() : '0,0,0,0')
      } finally { Date.now = clock; db.close() }
    }

    // v2.4.1 与 v2.4.2 的请求明细、用量日账同构。平铺令牌只写明细，付费仍然计次。
    for (const [mode, paid] of [['滚动裁剪', 5], ['手动清空', 5], ['滚动裁剪', 0], ['手动清空', 0]] as const) {
      for (const first of ['b', 'c']) await test(`旧版${mode}后平铺用量无法解释历史 7/11，积分 ${paid}，先撤 ${first}`, async () => {
        const file = mode + paid + first + '.sqlite'
        seed(file, (sql, log) => {
          log('a', now, 'm', uid, 7, 11, 0)
          if (mode === '手动清空') sql.exec("DELETE FROM request_logs WHERE realm='cn'")
          log('b', now + 10, 'm', uid, 20, 30, paid)
          log('c', now + 20, 'm', uid, 2, 3, 0)
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, ?, ?, ?, 7, 11, ?)`, uid, paid ? 2 : 1, paid ? 1 : 0, paid, paid ? now + 10 : now)
          if (mode === '滚动裁剪') {
            for (let i = 0; i < 9998; i++) log('f' + i, now + 30 + i, 'f', 'other', 0, 0, 0)
            sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
            equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs').one().n, 10000)
          }
        })
        await stage(file, async (pool, sql) => {
          if (first === 'c') await pool.getCreditsSummary(period)
          equal(usage(sql), [2, paid ? 1 : 0, paid, 22, 33].join())
          await pool.appendLog({ ...fail, id: first })
        })
        await stage(file, async (pool, sql) => {
          await pool.appendLog({ ...fail, id: first === 'b' ? 'c' : 'b' })
          equal(usage(sql), '1,0,0,7,11')
        })
        await stage(file, checkPrunedUsage)
      })
    }

    for (const [kind, credit, input, output] of [
      ['付费嵌套', 5, 7, 11], ['两笔零用量', 0, 0, 0], ['付费平铺', 5, 20, 30],
    ] as const) {
      for (const backfill of [true, false]) for (const first of ['b', 'z']) {
        await test(`完整旧组${kind}与零用量，升级前${backfill ? '已' : '未'}回填，先撤 ${first}`, async () => {
          const file = kind + backfill + first + '.sqlite'
          seed(file, (sql, log) => {
            log('b', now, 'm', uid, input, output, credit)
            log('z', now + 1, 'm', uid, 0, 0, 0)
            if (credit) sql.exec(`INSERT INTO credit_usage_daily
              (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
              VALUES ('2026-12-28', 'm', ?, 1, 1, ?, ?, ?, ?)`, uid, credit,
              kind === '付费嵌套' ? input : 0, kind === '付费嵌套' ? output : 0, now)
            if (backfill) {
              // 复用旧版首次查询的统计方式，已有日账仅补次数、令牌与最大时间。
              sql.exec(`INSERT INTO credit_usage_daily
                (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
                SELECT '2026-12-28', model, uid, COUNT(*), SUM(credit > 0), ROUND(SUM(credit), 6),
                       SUM(input_tokens), SUM(output_tokens), MAX(time)
                FROM request_logs WHERE status >= 200 AND status < 300 GROUP BY model, uid
                ON CONFLICT DO UPDATE SET requests = MAX(requests, excluded.requests),
                  credit_requests = MAX(credit_requests, excluded.credit_requests),
                  input_tokens = MAX(input_tokens, excluded.input_tokens),
                  output_tokens = MAX(output_tokens, excluded.output_tokens),
                  updated_at = MAX(updated_at, excluded.updated_at)`)
              sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now + 2)
            }
          })
          await stage(file, async (pool, sql) => {
            if (backfill) equal(sql.exec<{ n: number }>(
              'SELECT COUNT(*) AS n FROM request_logs WHERE usage_accounted=15').one().n, 2)
            await pool.appendLog({ ...fail, id: first })
          })
          await checkHttp(file, first === 'b' ? [1, 0, 0, 0, 0] : [1, credit ? 1 : 0, credit, input, output])
          await stage(file, async (pool, sql) => {
            await pool.appendLog({ ...fail, id: first === 'b' ? 'z' : 'b' })
            equal(usage(sql), '')
            equal((await pool.getCreditsSummary(period)).activeDays, 0)
          })
          await checkHttp(file, [])
        })
      }
    }

    for (const prune of [true, false]) for (const reverse of [false, true]) {
      await test(`旧版最后贡献者之后的平铺请求不能凑入旧账，${prune ? '滚动裁剪' : '清空'}，反向撤销 ${reverse}`, async () => {
        const file = 'writer-' + prune + reverse + '.sqlite'
        seed(file, (sql, log) => {
          log('a', now, 'm', uid, 7, 11, 0)
          if (!prune) sql.exec("DELETE FROM request_logs WHERE realm='cn'")
          log('b', now + 10, 'm', uid, 8, 12, 0)
          log('c', now + 20, 'm', uid, 7, 11, 0)
          sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, 2, 15, 23, ?)`, uid, now + 10)
          if (prune) {
            for (let i = 0; i < 9998; i++) log('f' + i, now + 30 + i, 'f', 'other', 0, 0, 0)
            sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
          }
        })
        await stage(file, async (pool, sql) => {
          if (reverse) await pool.getCreditsSummary(period)
          await pool.appendLog({ ...fail, id: reverse ? 'c' : 'b' })
          equal(usage(sql), reverse ? '2,0,0,15,23' : '1,0,0,7,11')
        })
        await stage(file, async (pool, sql) => {
          await pool.appendLog({ ...fail, id: reverse ? 'b' : 'c' })
          equal(usage(sql), '1,0,0,7,11')
        })
        await stage(file, checkPrunedUsage)
      })
    }

    for (const [input, output, oldIn, oldOut, flag, keptIn] of [
      [8, 30, 15, 11, 5, 7], [20, 12, 7, 23, 9, 7], [8, 5, 15, 11, 1, 15],
    ] as const) {
      await test(`旧版滚动裁剪后免费末笔分开核对输入输出 ${input}/${output}`, async () => {
        const file = `split-${input}-${output}.sqlite`
        seed(file, (sql, log) => {
          log('a', now, 'm', uid, 7, 11, 0)
          log('b', now + 10, 'm', uid, input, output, 0)
          sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, 2, ?, ?, ?)`, uid, oldIn, oldOut, now + 10)
          for (let i = 0; i < 9999; i++) log('f' + i, now + 20 + i, 'f', 'other', 0, 0, 0)
          sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
        })
        await stage(file, async (pool, sql) => {
          equal(sql.exec<{ n: number }>("SELECT usage_accounted AS n FROM request_logs WHERE id='b'").one().n, flag)
          const topup = sql.exec<{ t: string }>("SELECT usage_topup AS t FROM credit_usage_daily WHERE model='m'").one().t
          equal(JSON.parse(topup).floor.join(), [1, 0, 0, keptIn, 11, 0].join())
          await pool.getCreditsSummary(period)
        })
        await stage(file, async (pool, sql) => {
          migrate(sql)
          await pool.appendLog(fail)
          equal(usage(sql), [1, 0, 0, keptIn, 11].join())
        })
        await stage(file, async (pool, sql) => {
          await pool.getCreditsSummary(period)
          equal(usage(sql), [1, 0, 0, keptIn, 11].join())
        })
      })
    }

    for (const prune of [true, false]) for (const reverse of [false, true]) {
      await test(`旧版可行子集须解释最后写入时间，${prune ? '滚动裁剪' : '清空后乱序'}，反向撤销 ${reverse}`, async () => {
        const file = 'last-' + prune + reverse + '.sqlite'
        seed(file, (sql, log) => {
          log('a', now + (prune ? 0 : 10), 'm', uid, 7, 11, 0)
          if (prune) {
            log('b', now + 10, 'm', uid, 8, 12, 0)
            log('c', now + 20, 'm', uid, 6, 10, 0)
            log('d', now + 30, 'm', uid, 9, 13, 0)
            for (let i = 0; i < 9997; i++) log('f' + i, now + 40 + i, 'f', 'other', 0, 0, 0)
            sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
          } else {
            sql.exec("DELETE FROM request_logs WHERE realm='cn'")
            log('b', now + 5, 'm', uid, 0, 0, 0)
            log('c', now + 15, 'm', uid, 7, 11, 0)
          }
          sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, ?, ?, ?, ?)`, uid, prune ? 2 : 1, prune ? 15 : 7, prune ? 23 : 11, now + 10)
        })
        await stage(file, async (pool, sql) => {
          if (reverse) await pool.getCreditsSummary(period)
          const ids = prune ? ['b', 'c', 'd'] : ['b', 'c']
          for (const id of reverse ? ids.reverse() : ids) await pool.appendLog({ ...fail, id })
          equal(usage(sql), '1,0,0,7,11')
        })
        await stage(file, checkPrunedUsage)
      })
    }

    for (const [label, credit, input, output, nested, time] of [
      ['零用量', 0, 0, 0, false, 20], ['免费平铺', 0, 8, 12, false, 20],
      ['付费平铺', 5, 20, 30, false, 20], ['乱序付费嵌套', 5, 8, 12, true, 5],
      ['顺序付费嵌套', 5, 8, 12, true, 20], ['免费嵌套', 0, 8, 12, true, 20],
      ['同毫秒付费平铺', 5, 8, 12, false, 10],
    ] as const) {
      for (const reverse of [false, true]) {
        await test(`旧版回填后追加${label}，反向撤销 ${reverse}`, async () => {
          const file = 'prefix-' + label + reverse + '.sqlite'
          seed(file, (sql, log) => {
            log('b', now, 'm', uid, 7, 11, 5)
            log('z', now + 10, 'm', uid, 0, 0, 0)
            sql.exec(`INSERT INTO credit_usage_daily
              (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
              SELECT '2026-12-28', model, uid, COUNT(*), SUM(credit > 0), ROUND(SUM(credit), 6),
                     SUM(input_tokens), SUM(output_tokens), MAX(time)
              FROM request_logs GROUP BY model, uid`)
            sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now + 11)
            log('c', now + time, 'm', uid, input, output, credit)
            if (credit || nested) sql.exec(`UPDATE credit_usage_daily
              SET requests=requests+1, credit_requests=credit_requests+?, credits=credits+?,
                  input_tokens=input_tokens+?, output_tokens=output_tokens+?, updated_at=?`,
              Number(credit > 0), credit, nested ? input : 0, nested ? output : 0, now + time)
          })
          const ids = reverse ? ['c', 'z', 'b'] : ['b', 'z', 'c']
          await stage(file, async (pool, sql) => {
            if (reverse) await pool.getCreditsSummary(period)
            equal(usage(sql), [3, 1 + Number(credit > 0), 5 + credit, 7 + input, 11 + output].join())
            equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs WHERE usage_accounted=15').one().n, 3)
            await pool.appendLog({ ...fail, id: ids[0] })
          })
          await checkHttp(file, reverse ? [2, 1, 5, 7, 11] : [2, Number(credit > 0), credit, input, output])
          await stage(file, async (pool, sql) => {
            for (const id of ids.slice(1)) await pool.appendLog({ ...fail, id })
            equal(usage(sql), '')
            equal((await pool.getCreditsSummary(period)).activeDays, 0)
          })
          await checkHttp(file, [])
        })
      }
    }

    for (const [count, diverse] of [[20, false], [21, false], [22, false], [21, true]] as const) {
      await test(`旧版全付费完整组线性核对 ${count} 笔，令牌各异 ${diverse}`, async () => {
        const file = 'paid-' + count + diverse + '.sqlite'
        seed(file, (sql, log) => {
          // 末笔是平铺令牌，旧账仅计入其次数和积分。
          for (let k = 1; k <= count; k++) log('p' + k, now + k, 'm', uid, diverse ? k : 1, diverse ? k * 2 : 2, 1)
          const input = diverse ? count * (count - 1) / 2 : count - 1
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, ?, ?, ?, ?, ?, ?)`, uid, count, count, count, input, input * 2, now + count)
        })
        await stage(file, async (pool, sql) => {
          equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs WHERE usage_accounted=15').one().n, count)
          for (let k = count; k; k--) await pool.appendLog({ ...fail, id: 'p' + k })
          equal(usage(sql), '')
          equal((await pool.getCreditsSummary(period)).activeDays, 0)
        })
        await checkHttp(file, [])
      })
    }

    for (const credit of [0, 5]) for (const nestedInput of [true, false]) {
      await test(`旧版单笔混合字段，积分 ${credit}，嵌套输入 ${nestedInput}`, async () => {
        const file = 'mixed-' + credit + nestedInput + '.sqlite'
        seed(file, (sql, log) => {
          log('b', now, 'm', uid, 7, 11, credit)
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, 1, ?, ?, ?, ?, ?)`, uid, Number(credit > 0), credit,
            nestedInput ? 7 : 0, nestedInput ? 0 : 11, now)
        })
        await stage(file, async (pool, sql) => {
          equal(usage(sql), [1, Number(credit > 0), credit, 7, 11].join())
          equal(sql.exec<{ mask: number }>('SELECT usage_accounted AS mask FROM request_logs').one().mask, 15)
          await pool.appendLog(fail)
          equal(usage(sql), '')
        })
        await checkHttp(file, [])
      })
    }

    for (const [label, paid, free, complete] of [
      ['必须选一笔免费和部分付费令牌', [[2, 3], [3, 5]], [[4, 6]], true],
      ['令牌匹配但多计一笔免费请求', [[2, 3]], [[3, 5], [4, 6]], false],
      ['输入与输出分别可凑齐但需要两次免费请求', [[3, 5]], [[4, 5], [3, 6]], false],
      ['付费只计嵌套输入而免费只计嵌套输出', [[7, 5]], [[4, 11]], true],
      ['二十条候选可证明', Array<[number, number]>(19).fill([3, 5]), [[4, 6]], true],
      ['二十一条候选保守保护', Array<[number, number]>(20).fill([3, 5]), [[4, 6]], false],
    ] as const) {
      await test('旧版令牌子集核对，' + label, async () => {
        const file = label + '.sqlite'
        seed(file, (sql, log) => {
          free.forEach(([i, o], n) => log('free' + n, now + 1, 'm', uid, i, o, 0))
          paid.forEach(([i, o], n) => log('paid' + n, now, 'm', uid, i, o, 1))
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, ?, ?, ?, 7, 11, ?)`, uid, paid.length + 1, paid.length, paid.length, now)
        })
        await stage(file, async (pool, sql) => {
          for (const { id } of sql.exec<{ id: string }>('SELECT id FROM request_logs ORDER BY id').toArray()) {
            await pool.appendLog({ ...fail, id })
          }
          equal(usage(sql), complete ? '' : '1,0,0,7,11')
        })
      })
    }

    // 保留写入顺序。旧版累计只读取嵌套令牌，后写的请求会直接替换 updated_at。
    for (const [label, credit, late, flat] of [
      ['乱序嵌套付费', 2, true, false],
      ['付费嵌套与平铺', 2, false, true],
      ['免费嵌套与付费平铺', 0, false, true],
      ['乱序免费嵌套与付费平铺', 0, true, true],
    ] as const) {
      for (const first of ['a', 'b']) await test('完整旧账逐条撤销与重启，' + label + '，先撤销 ' + first, async () => {
        const file = label + first + '.sqlite'
        const [ai, ao, bi, bo] = flat ? [7, 11, 20, 30] as const : [8, 12, 7, 11] as const
        const a = { id: 'a', time: now + 1 }
        const b = { id: 'b', time: now + 10 }
        seed(file, (sql, log) => {
          if (late) log(b.id, b.time, 'm', uid, bi, bo, 5)
          log(a.id, a.time, 'm', uid, ai, ao, credit)
          if (!late) log(b.id, b.time, 'm', uid, bi, bo, 5)
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, 2, ?, ?, ?, ?, ?)`, uid, credit ? 2 : 1, credit + 5,
            ai + (flat ? 0 : bi), ao + (flat ? 0 : bo), late ? a.time : b.time)
        })
        const [remove, keep] = first === 'a' ? [a, b] : [b, a]
        const expected = first === 'a' ? [1, 1, 5, bi, bo] : [1, Number(credit > 0), credit, ai, ao]
        await stage(file, async (pool, sql) => {
          equal(usage(sql), [2, credit ? 2 : 1, credit + 5, ai + bi, ao + bo].join())
          equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs WHERE usage_accounted = 15').one().n, 2)
          await pool.appendLog({ ...fail, ...remove })
          equal(usage(sql), expected.join())
        })
        await checkHttp(file, expected)
        await stage(file, async (pool, sql) => {
          await pool.appendLog({ ...fail, ...keep })
          equal(usage(sql), '')
          equal((await pool.getCreditsSummary(period)).activeDays, 0)
        })
        await checkHttp(file, [])
      })
    }

    await test('旧账乱序完整组中的零用量请求只撤销其补入的次数', async () => {
      const file = 'zero-and-paid.sqlite'
      seed(file, (sql, log) => {
        log('b', now + 10, 'm', uid, 7, 11, 5)
        log('zero', now, 'm', uid, 0, 0, 0)
        log('a', now + 1, 'm', uid, 8, 12, 2)
        sql.exec(`INSERT INTO credit_usage_daily
          (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
          VALUES ('2026-12-28', 'm', ?, 2, 2, 7, 15, 23, ?)`, uid, now + 1)
      })
      await stage(file, async (pool, sql) => {
        equal(sql.exec<{ flag: number }>('SELECT usage_accounted AS flag FROM request_logs ORDER BY id')
          .toArray().map(r => r.flag).join(), '15,15,16')
        await pool.appendLog(fail)
        equal(usage(sql), '2,1,2,8,12')
        await pool.appendLog({ ...fail, id: 'zero' })
        equal(usage(sql), '1,1,2,8,12')
        await pool.appendLog({ ...fail, id: 'a' })
        equal(usage(sql), '')
      })
    })

    // 裁剪后两种旧输入的五张表完全相同，付费能证明积分入账，无法证明令牌的原始字段形状。
    for (const nested of [false, true]) {
      await test('裁剪后付费' + (nested ? '嵌套' : '平铺') + '令牌来源不可区分时保留历史用量', async () => {
        const file = 'same-' + nested + '.sqlite'
        seed(file, (sql, log) => {
          const ai = nested ? 5 : 7
          const ao = nested ? 8 : 11
          log('a', now, 'm', uid, ai, ao, 0)
          log('b', now + 1, 'm', uid, 2, 3, 5)
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, 2, 1, 5, ?, ?, ?)`, uid, ai + (nested ? 2 : 0), ao + (nested ? 3 : 0), now + 1)
          for (let i = 0; i < 9999; i++) log('f' + i, now + 2 + i, 'f', 'other', 0, 0, 0)
          sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
        })
        await stage(file, async (pool, sql) => {
          equal(sql.exec<{ flag: number }>("SELECT usage_accounted AS flag FROM request_logs WHERE id='b'").one().flag, 3)
          await pool.appendLog(fail)
          equal(usage(sql), '1,0,0,7,11')
        })
        await stage(file, checkPrunedUsage)
      })
    }

    for (const pair of [true, false]) {
      await test('其他账号触发滚动裁剪不影响完整组撤销，' + (pair ? '两条同毫秒' : '单条'), async () => {
        const file = 'separate-' + pair + '.sqlite'
        seed(file, (sql, log) => {
          log('x', now, 'm', 'other', 7, 11, 0)
          log('b', now + 1, 'm', uid, 7, 11, 0)
          if (pair) log('c', now + 1, 'm', uid, 8, 12, 0)
          sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
                    VALUES ('2026-12-28', 'm', ?, ?, ?, ?, ?), ('2026-12-28', 'm', 'other', 1, 7, 11, ?)`,
            uid, pair ? 2 : 1, pair ? 15 : 7, pair ? 23 : 11, now + 1, now)
          for (let i = 0; i < 9999 - Number(pair); i++) log('f' + i, now + 2 + i, 'f', 'other', 0, 0, 0)
          sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
          equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs').one().n, 10000)
        })
        await stage(file, async (pool, sql) => {
          await pool.appendLog(fail)
          equal(usage(sql), pair ? '1,0,0,8,12' : '')
        })
        await stage(file, async (pool, sql) => {
          await pool.getCreditsSummary(period)
          equal(usage(sql), pair ? '1,0,0,8,12' : '')
        })
      })
    }

    for (const [label, mode, input, output, credit, nested] of [
      ['清空后平铺同额', 'clear', 7, 11, 0, false],
      ['清空后平铺超额', 'clear', 20, 30, 0, false],
      ['清空后嵌套', 'clear', 20, 30, 0, true],
      ['裁剪后付费平铺超额', 'prune', 20, 30, 5, false],
      ['裁剪后付费平铺小额', 'prune', 2, 3, 5, false],
      ['裁剪后付费平铺同额', 'prune', 7, 11, 5, false],
      ['裁剪后付费平铺同额且同组另有未入账的零用量请求', 'withFree', 7, 11, 5, false],
      ['明细完整且付费嵌套', 'keep', 20, 30, 5, true],
      ['明细完整且付费平铺', 'keep', 20, 30, 5, false],
    ] as const) {
      await test('旧库按请求、积分和令牌分别回冲，' + label, async () => {
        const file = label + '.sqlite'
        seed(file, (sql, log) => {
          log('a', now, 'm', uid, 7, 11, 0)
          if (mode === 'clear') sql.exec("DELETE FROM request_logs WHERE realm='cn'")
          log('b', now + 1, 'm', uid, input, output, credit)
          // 旧版只有付费或嵌套令牌触发累计，实时日账完全不读取平铺字段。
          const counted = Number(nested || credit > 0)
          sql.exec(`INSERT INTO credit_usage_daily
            (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
            VALUES ('2026-12-28', 'm', ?, ?, ?, ?, ?, ?, ?)`, uid, 1 + counted, Number(credit > 0), credit,
            7 + (nested ? input : 0), 11 + (nested ? output : 0), now + counted)
          if (mode === 'prune' || mode === 'withFree') {
            if (mode === 'withFree') log('free', now + 2, 'm', uid, 0, 0, 0)
            for (let i = 0; i < 9999 - Number(mode === 'withFree'); i++) log('f' + i, now + 3 + i, 'f', 'other', 0, 0, 0)
            sql.exec('DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs ORDER BY time, rowid LIMIT 1)')
          }
        })
        await stage(file, async pool => { await pool.getCreditsSummary(period) })
        await stage(file, async (pool, sql) => {
          await pool.appendLog(fail)
          equal(usage(sql), '1,0,0,7,11')
        })
        await stage(file, async (pool, sql) => {
          await pool.appendLog(fail)
          await pool.getCreditsSummary(period)
          if (mode === 'withFree') await pool.appendLog({ ...fail, id: 'free', time: now + 2 })
          equal(usage(sql), '1,0,0,7,11')
        })
      })
    }

    await test('旧版布尔值及三位掩码只升级一次，保留原补差下界并替换旧触发器', async () => {
      const file = 'legacy-masks.sqlite'
      seed(file, (sql, log) => {
        log('a', now, 'm', uid, 2, 3, 0)
        log('b', now + 1, 'm', uid, 7, 11, 5)
        log('z', now + 2, 'm', uid, 0, 0, 0)
        sql.exec('ALTER TABLE request_logs ADD COLUMN usage_accounted INTEGER NOT NULL DEFAULT 0')
        sql.exec("UPDATE request_logs SET usage_accounted = CASE id WHEN 'a' THEN 1 WHEN 'b' THEN 7 ELSE 8 END")
        sql.exec('ALTER TABLE credit_usage_daily ADD COLUMN usage_topup TEXT')
        sql.exec(`INSERT INTO credit_usage_daily
          (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at, usage_topup)
          VALUES ('2026-12-28', 'm', ?, 3, 1, 5, 9, 14, ?, '{"floor":[0,0,0,0,0],"extra":[1,0,0,0,0]}')`, uid, now + 2)
        sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'usage_accounting_migrated_v1', ?)", now + 2)
        sql.exec('CREATE VIEW request_usage_migration (realm, flags, done_at) AS SELECT NULL, NULL, NULL WHERE 0')
        sql.exec(`CREATE TRIGGER apply_request_usage INSTEAD OF INSERT ON request_usage_migration
                  BEGIN SELECT RAISE(ABORT, '旧触发器不得再执行'); END`)
      })
      await stage(file, async (pool, sql) => {
        migrate(sql)
        equal(sql.exec<{ n: number }>('SELECT usage_accounted AS n FROM request_logs ORDER BY id')
          .toArray().map(r => r.n).join(), '15,15,16')
        await pool.appendLog(fail)
        equal(usage(sql), '2,0,0,2,3')
      })
      await stage(file, async (pool, sql) => {
        await pool.appendLog({ ...fail, id: 'z' })
        equal(usage(sql), '1,0,0,2,3')
        await pool.appendLog({ ...fail, id: 'a' })
        equal(usage(sql), '')
        equal((await pool.getCreditsSummary(period)).activeDays, 0)
      })
    })

    await test('同毫秒多笔候选按写入顺序核对最后贡献者，允许跳过末笔平铺', async () => {
      const file = 'same-time-writer.sqlite'
      seed(file, (sql, log) => {
        log('a', now + 10, 'm', uid, 2, 3, 0)
        log('b', now + 20, 'm', uid, 4, 6, 0)
        log('c', now + 10, 'm', uid, 5, 7, 0)
        log('d', now + 30, 'm', uid, 2, 3, 0)
        sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
                  VALUES ('2026-12-28', 'm', ?, 2, 9, 13, ?)`, uid, now + 10)
      })
      await stage(file, async (pool, sql) => {
        equal(usage(sql), '4,0,0,13,19')
        for (const id of ['a', 'd', 'c', 'b']) await pool.appendLog({ ...fail, id })
        equal(usage(sql), '')
        equal((await pool.getCreditsSummary(period)).activeDays, 0)
      })
    })

    await test('旧库补列后中断，重开先覆盖再查询不遗留用量或活跃日', async () => {
      const file = 'interrupted.sqlite'
      seed(file, (sql, log) => {
        log('b', now + 1, 'm', uid, 7, 11, 5)
        sql.exec(`INSERT INTO credit_usage_daily
          (day, model, uid, requests, credit_requests, credits, input_tokens, output_tokens, updated_at)
          VALUES ('2026-12-28', 'm', ?, 1, 1, 5, 7, 11, ?)`, uid, now + 1)
        sql.exec('ALTER TABLE credit_usage_daily ADD COLUMN usage_topup TEXT')
        sql.exec('ALTER TABLE request_logs ADD COLUMN usage_accounted INTEGER NOT NULL DEFAULT 0')
      })
      for (let i = 0; i < 2; i++) await stage(file, async (pool, sql) => {
        migrate(sql)
        migrate(sql)
        await pool.appendLog(fail)
        equal(usage(sql), '')
        const result = await pool.getCreditsSummary(period)
        equal(result.byModel.length, 0)
        equal(result.activeDays, 0)
        equal(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM credit_ledger_meta
          WHERE realm='cn' AND key='usage_accounting_migrated_v2'`).one().n, 1)
      })
    })

    await test('旧库补账中途失败时入账标记和完成标志一同回滚，重开可重试', async () => {
      const file = 'retry.sqlite'
      seed(file, (sql, log) => {
        log('b', now + 1, 'm', uid, 7, 11, 5)
        sql.exec(`CREATE TRIGGER reject_usage BEFORE INSERT ON credit_usage_daily
                  BEGIN SELECT RAISE(ABORT, '中断补账'); END`)
      })
      const db = openSqliteDatabase(join(dir, file))
      try {
        const sql: SqlStorage = createNodeDurableObjectState({ db, instanceId: 'pool:cn' }).storage.sql
        let failed = false
        try { migrate(sql) } catch (e) { failed = String(e).includes('中断补账') }
        equal(failed, true)
        equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_ledger_meta').one().n, 0)
        equal(sql.exec<{ flag: number }>('SELECT usage_accounted AS flag FROM request_logs').one().flag, 0)
        equal(usage(sql), '')
        sql.exec('DROP TRIGGER reject_usage')
      } finally { db.close() }
      await stage(file, async (pool, sql) => {
        equal(usage(sql), '1,1,5,7,11')
        await pool.appendLog(fail)
        equal((await pool.getCreditsSummary(period)).activeDays, 0)
      })
    })

    for (const [label, count, input, output, backfilled] of [
      ['两笔令牌与零用量', 2, 0, 0, false],
      ['平铺小额令牌', 1, 2, 3, false],
      ['平铺同额令牌', 1, 7, 11, false],
      ['裁剪前已回填零用量', 2, 0, 0, true],
    ] as const) {
      for (const readFirst of [true, false]) {
        await test('旧库裁剪后覆盖成功日志，' + label + (readFirst ? '，先查后写' : '，先写后查'), async () => {
          const file = label + readFirst + '.sqlite'
          seed(file, (sql, log) => {
            for (let i = 0; i < count; i++) log('a' + i, now + i, 'm', uid, 7, 11, 0)
            // 旧版把平铺与嵌套令牌写入相同列，扩展字段均只有 stream。
            log('b', now + count, 'm', uid, input, output, 0)
            sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
              VALUES ('2026-12-28', 'm', ?, ?, ?, ?, ?)`, uid, count + Number(backfilled), 7 * count, 11 * count,
              now + count - Number(!backfilled))
            if (backfilled) {
              sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'account_daily_backfilled_v2', ?)", now + count + 1)
            }
            for (let i = 0; i < 9999; i++) log('f' + i, now + 10 + i, 'f', 'other', 0, 0, 0)
            sql.exec(`DELETE FROM request_logs WHERE id IN (SELECT id FROM request_logs
              WHERE realm = 'cn' ORDER BY time, rowid LIMIT ?)`, count)
          })
          if (readFirst) await stage(file, async pool => {
            const row = (await pool.getCreditsSummary(period)).byModel.find(r => r.model === 'm')!
            equal(row.requests, count + Number(backfilled))
          })
          const check = async (pool: AccountPoolDO) => {
            const row = (await pool.getCreditsSummary(period)).byModel.find(r => r.model === 'm')
            equal([row?.requests, row?.inputTokens, row?.outputTokens].join(), [count, 7 * count, 11 * count].join())
          }
          await stage(file, async (pool, sql) => {
            migrate(sql)
            await pool.appendLog({ id: 'b', uid, model: 'm', time: now + count, status: 500 })
            await check(pool)
          })
          await stage(file, check)
        })
      }
    }

    await test('裁剪日多条平铺用量超过历史合计时，逐条覆盖只撤销回填差额', async () => {
      const file = 'overlap.sqlite'
      seed(file, (sql, log) => {
        for (let i = 0; i < 2; i++) log('a' + i, now + i, 'm', uid, 7, 11, 0)
        log('b0', now + 2, 'm', uid, 2, 9, 0)
        log('b1', now + 3, 'm', uid, 7, 11, 0)
        log('b2', now + 4, 'm', uid, 9, 3, 0)
        sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, output_tokens, updated_at)
                  VALUES ('2026-12-28', 'm', ?, 2, 14, 22, ?)`, uid, now + 1)
        for (let i = 0; i < 9997; i++) log('f' + i, now + 10 + i, 'f', 'other', 0, 0, 0)
        sql.exec("DELETE FROM request_logs WHERE id IN ('a0', 'a1')")
      })
      const check = async (pool: AccountPoolDO, expected: string) => {
        const row = (await pool.getCreditsSummary(period)).byModel.find(r => r.model === 'm')
        equal([row?.requests, row?.inputTokens, row?.outputTokens].join(), expected)
      }
      await stage(file, pool => check(pool, '3,18,23'))
      for (let i = 0; i < 3; i++) await stage(file, async pool => {
        await pool.appendLog({ id: 'b' + i, uid, model: 'm', time: now + i + 2, status: 500 })
        await check(pool, i === 0 ? '2,16,22' : '2,14,22')
      })
      await stage(file, pool => check(pool, '2,14,22'))
    })

    await test('v2.4.2 磁盘库一万零一条日志裁剪，覆盖未计费请求后重启', async () => {
      const file = 'pruned.sqlite'
      const b = { id: 'b', uid, model: 'm', time: now + 1 }
      seed(file, 'pruned')
      await stage(file, async pool => {
        await checkPrunedUsage(pool)
        await pool.appendLog({ ...b, status: 500 })
        await checkPrunedUsage(pool)
      })
      await stage(file, checkPrunedUsage)
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

await diskUpgrades()
if (failures.length) throw new AggregateError(failures, '账号池与积分账本回归失败')
