import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import type { Env } from '../src/env.js'
import { AccountPoolDO, SPREAD_WINDOW_MS, type PickRequest } from '../src/pool/AccountPoolDO.js'
import { appendBalanceSample, detectBurnRate } from '../src/pool/burn-rate.js'
import {
  computeAccountPace, computeAccountUsedPct, rankAccountsByCeiling, rankAccountsByPace,
  sanitizeCeilingPct, sanitizePaceWindowHours, selectScheduledAccount,
} from '../src/pool/schedule.js'
import {
  createAccountState, healthy, healthyForModel, modelExempt, normalizeAccountState, pruneExpired,
  type AccountState,
} from '../src/pool/state.js'
import { createNodeDurableObjectState } from '../src/server/storage.js'
import { listAccounts, writeAccount } from '../src/store/db.js'

const now = 1_700_000_000_000
const hour = 3_600_000
const realm = 'cn'
const request: PickRequest = { realm, now, provider: 'buddy', model: 'm', exclude: [] }

function account(uid: string, changes: Partial<AccountState> = {}): AccountState {
  return { ...createAccountState({ uid, nickname: uid, realm }), ...changes }
}

function cooldown(until: number, auditOnly = false) {
  return { until, resetAt: 0, reason: 'test', hits: 1, auditOnly }
}

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const env = { CREDENTIAL_KEY: crypto.randomUUID() } as Env
  const open = (name = realm) => {
    const ctx = createNodeDurableObjectState({ db, instanceId: 'pool:' + name })
    const pool = new AccountPoolDO(ctx, env)
    return { pool, sql: ctx.storage.sql }
  }
  return { ...open(), db, open }
}

// 直接从 SQLite 重建预期值，独立于 DO 的索引、统计增量和读改写副本。
async function checkStored(pool: AccountPoolDO, db: DatabaseSync, at = now) {
  const rows = db.prepare('SELECT state FROM accounts WHERE realm = ?').all(realm)
  const states = rows.map((row) => normalizeAccountState(JSON.parse(String(row.state)))!)
  const expected = { total: rows.length, healthy: 0, disabled: 0, cooling: 0, modelExempt: 0 }
  const safety = await pool.getSafetyConfig()
  for (const state of states) {
    assert.deepEqual(await pool.getAccount(state.uid), state)
    pruneExpired(state, at, 6 * hour)
    const enabled = state.safetyOverride?.modelCooldownEnabled ?? safety.modelCooldownEnabled
    if (state.disabled) expected.disabled++
    else if (!healthy(state, at)) expected.cooling++
    else if (enabled && modelExempt(state, at)) expected.modelExempt++
    else expected.healthy++
    const pick = await pool.pick({ ...request, provider: state.provider, pinned: state.uid, now: at })
    if (enabled ? healthyForModel(state, at, request.model) : healthy(state, at)) {
      assert.deepEqual(pick, { uid: state.uid, state })
    } else {
      assert.equal(pick?.pinnedUnavailable, true)
    }
  }
  assert.deepEqual(await pool.listAccounts(realm, at), states)
  assert.deepEqual(await pool.counts(realm, at), expected)
}

test('空池预热、创建与重复创建、覆盖供应商、删除、重建和冷热实例一致', async (t) => {
  const { pool, db, open } = setup(t)
  await checkStored(pool, db)
  assert.equal(await pool.pick(request), undefined)
  const created = await pool.createAccount({ uid: 'a', nickname: 'A', realm }, now)
  created.tokenUsage.input = 99
  await checkStored(pool, db)
  const existing = await pool.createAccount({ uid: 'a', nickname: 'ignored', realm, isPaid: true }, now)
  assert.equal(existing.nickname, 'A')
  assert.equal(existing.isPaid, true)
  existing.disabled = true
  await checkStored(pool, db)
  await pool.upsertAccount(account('a', { provider: 'other', credits: 25 }), now)
  assert.equal(await pool.pick(request), undefined)
  assert.equal((await pool.pick({ ...request, provider: 'other' }))?.state.credits, 25)
  await checkStored(pool, db)
  await pool.setPin('a', 'only')
  await pool.removeAccount('a')
  assert.deepEqual(await pool.getPins(), {})
  assert.equal(await pool.getAccount('a'), undefined)
  assert.equal(await pool.pick({ ...request, provider: '' }), undefined)
  await checkStored(pool, db)
  await pool.upsertAccount(account('a'), now)
  await pool.upsertAccount(account('b'), now)
  assert.equal((await pool.pick(request))?.uid, 'a', '重新添加不继承已删除账号的轮转记录')
  await checkStored(pool, db)
  await checkStored(open().pool, db)
})

test('同 uid 分片隔离，旧记录缺字段按默认值归一，损坏 JSON 计入 skippedRows 且不打挂整分片', async (t) => {
  const { pool, sql, open } = setup(t)
  const other = open('global').pool
  writeAccount(sql, 'a', realm, JSON.stringify({ uid: 'a' }), now)
  writeAccount(sql, 'bad', realm, '{', now)
  // 损坏 JSON 计入 total(skippedRows) 并在控制台告警，不打挂整分片 healthy 查询
  const cWithBad = await pool.counts(realm, now)
  assert.equal(cWithBad.total, 2)
  assert.equal(cWithBad.healthy, 1)
  assert.deepEqual((await pool.pick(request))?.state, account('a', { nickname: '' }))
  await pool.removeAccount('bad')
  assert.deepEqual((await pool.pick(request))?.state, account('a', { nickname: '' }))
  await other.upsertAccount(account('a', { realm: 'global', credits: 88 }), now)
  assert.equal((await other.pick({ ...request, realm: 'global' }))?.state.credits, 88)
  await pool.removeAccount('a')
  assert.equal((await pool.counts(realm, now)).total, 0)
  assert.equal((await other.getAccount('a'))?.credits, 88)
  assert.equal((await pool.counts('global', now)).total, 1)
})

test('归一失败的历史行计入 total 但跳过选号，修复后立刻可选', async (t) => {
  const { pool, sql } = setup(t)
  writeAccount(sql, 'a', realm, '{}', now)
  assert.deepEqual(await pool.counts(realm, now), { total: 1, healthy: 0, disabled: 0, cooling: 0, modelExempt: 0 })
  assert.equal(await pool.pick(request), undefined)
  await pool.upsertAccount(account('a'), now)
  assert.equal((await pool.pick(request))?.uid, 'a')
})

test('首次列举进行旧供应商迁移，国际域名保持原供应商，迁移同步更新预热桶', async (t) => {
  const { pool, db } = setup(t)
  for (const uid of ['a', 'b', 'c']) await pool.upsertAccount(account(uid, { provider: 'workbuddy' }), now)
  await pool.putCredential('b', { extras: { domain: 'workbuddy.ai' } }, now)
  assert.equal(await pool.pick(request), undefined)
  const rows = await pool.listAccounts(realm, now)
  assert.deepEqual(rows.map((s) => s.provider), ['buddy', 'workbuddy', 'buddy'])
  assert.equal((await pool.pick({ ...request, provider: 'workbuddy' }))?.uid, 'b')
  assert.equal((await pool.pick(request))?.uid, 'a')
  await checkStored(pool, db)
})

test('入参、选号、单读、列表、统计和账号安全覆盖的嵌套对象不会泄漏回索引', async (t) => {
  const { pool, db } = setup(t)
  await pool.counts(realm, now)
  const initial = account('a', {
    samples: [{ at: now, credits: 100 }], modelCooldowns: { x: cooldown(now + 50) },
    modelCosts: { x: { per1k: 3, lastSeen: now } },
  })
  await pool.upsertAccount(initial, now)
  const safety = await pool.setAccountSafety('a', { modelCooldownEnabled: true })
  safety!.override.modelCooldownEnabled = false
  const copies = [initial, (await pool.pick(request))!.state, (await pool.getAccount('a'))!,
    (await pool.listAccounts(realm, now))[0]!]
  for (const state of copies) {
    state.disabled = true
    state.modelCooldowns.x!.until = 0
    state.tokenUsage.input++
    state.modelCosts.x!.per1k = 0
    state.samples[0]!.credits = 0
  }
  const counts = await pool.counts(realm, now)
  counts.modelExempt = 42
  assert.equal((await pool.counts(realm, now)).modelExempt, 1)
  assert.equal(await pool.pick({ ...request, model: 'x' }), undefined)
  await checkStored(pool, db)
})

test('真实 SQL 更新和删除失败时，索引、统计、轮转和持久化均保留上一状态', async (t) => {
  const { pool, db } = setup(t)
  await pool.upsertAccount(account('a'), now)
  await pool.upsertAccount(account('b'), now)
  await pool.counts(realm, now)
  assert.equal((await pool.pick(request))?.uid, 'a')
  db.exec(`
    CREATE TRIGGER reject_update BEFORE UPDATE ON accounts BEGIN SELECT RAISE(ABORT, 'update failed'); END;
    CREATE TRIGGER reject_delete BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'delete failed'); END;
  `)
  await assert.rejects(pool.setAccountDisabled('a', true, now), /update failed/)
  await assert.rejects(pool.noteSuccess('a', now, { input: 1, output: 2 }), /update failed/)
  await assert.rejects(pool.removeAccount('a'), /delete failed/)
  assert.equal((await pool.pick(request))?.uid, 'b')
  await checkStored(pool, db)
})

test('签到、安全拦截、手动通知、国际活跃、余额、扣费、付费档和成功记账逐次与 SQLite 一致', async (t) => {
  const { pool, db } = setup(t)
  await pool.upsertAccount(account('a'), now)
  await checkStored(pool, db)
  for (const update of [
    () => pool.noteCheckinSecurityBlocked('a', now, 'test'),
    () => pool.noteCheckinDone('a', now),
    () => pool.noteManualCheckinNotified('a', now),
    () => pool.noteIntlChatDone('a', now),
    () => pool.updateBalance('a', now, { credits: 100, expiring: 10, earliestExpiry: now + hour, isPaid: true }),
    () => pool.noteSuccess('a', now, { input: 3, output: 2 }, 'm', 2.5),
    () => pool.setAccountPaid('a', false, now),
    () => pool.setAccountPaid('a', undefined, now),
  ]) {
    await update()
    await checkStored(pool, db)
  }
  const state = (await pool.pick(request))!.state
  assert.equal(state.credits, 97.5)
  assert.equal(state.creditsExpiring, 7.5)
  assert.equal(state.successCount, 1)
  assert.equal(state.isPaid, undefined)
})

test('鉴权失败、退避、重登、凭据轮换、手动停用、启用和 revive 同步到预热索引', async (t) => {
  const { pool, db } = setup(t)
  await pool.upsertAccount(account('a'), now)
  await checkStored(pool, db)
  const transient = () => pool.noteRefreshTransientFailure('a', now, { kind: 'unsure_refresh', reason: 'test' })
  const failure = () => pool.noteAuthFailure('a', now, 'test')
  for (const update of [
    transient, () => pool.noteAuthSuccess('a'), failure, failure, failure,
    () => pool.setAccountDisabled('a', false, now),
    () => pool.markNeedsRelogin('a', 'test', now),
    () => pool.clearNeedsRelogin('a', now),
    () => pool.markNeedsRelogin('a', 'revoked', now, { nonRenewable: true, refreshRevoked: true }),
    () => pool.putCredential('a', { isPaid: true }, now),
    () => pool.disable('a', 'manual', now),
    () => pool.revive('a', now, 17),
  ]) {
    await update()
    await checkStored(pool, db)
  }
  assert.equal(await pool.pick(request), undefined)
  await pool.setAccountDisabled('a', false, now)
  assert.equal((await pool.pick(request))?.state.isPaid, true)
  const backoff = await transient()
  assert.equal(await pool.pick(request), undefined)
  assert.equal((await pool.counts(realm, backoff.backoffUntil - 1)).cooling, 1)
  assert.equal((await pool.counts(realm, backoff.backoffUntil)).healthy, 1)
  assert.equal((await pool.pick({ ...request, now: backoff.backoffUntil }))?.uid, 'a')
})

test('各类惩罚、单账号解冻、单模型/批量清理和恢复余额均同步', async (t) => {
  const { pool, db } = setup(t)
  for (const uid of ['a', 'b']) await pool.upsertAccount(account(uid), now)
  await checkStored(pool, db)
  for (const [kind, times] of [['breaker', 3], ['degrade', 5], ['session_dead', 3]] as const) {
    for (let i = 0; i < times; i++) {
      await pool.applyFailure({ uid: 'a', kind, now })
      await checkStored(pool, db)
    }
    assert.equal((await pool.pick({ ...request, pinned: 'a' }))?.pinnedUnavailable, true)
    if (kind === 'session_dead') await pool.setAccountDisabled('a', false, now)
    else await pool.noteSuccess('a', now)
    await checkStored(pool, db)
  }
  await pool.applyFailure({ uid: 'a', kind: 'hard', now })
  await checkStored(pool, db)
  assert.equal(await pool.clearHardIfRecovered('a', 1, now), true)
  await checkStored(pool, db)
  await pool.applyFailure({ uid: 'a', kind: 'restricted', now })
  await checkStored(pool, db)
  assert.deepEqual(await pool.clearAccountRestriction('a'), { found: true, cleared: true })
  await checkStored(pool, db)
  for (const uid of ['a', 'b']) {
    for (const model of ['m', 'x']) await pool.applyFailure({ uid, kind: 'model', model, now })
  }
  await checkStored(pool, db)
  assert.equal(await pool.clearModelCooldowns(realm, 'a', 'm'), 1)
  await checkStored(pool, db)
  assert.equal(await pool.clearModelCooldowns(realm, undefined, 'x'), 2)
  await checkStored(pool, db)
  assert.equal(await pool.clearModelCooldowns(realm, undefined), 1)
  for (const uid of ['a', 'b']) await pool.applyFailure({ uid, kind: 'soft', now })
  await checkStored(pool, db)
  assert.equal(await pool.clearCooldowns(realm, 'a'), 1)
  await checkStored(pool, db)
  assert.equal(await pool.clearCooldowns(realm), 1)
  await checkStored(pool, db)
})

test('交叠截止时间、审计冷却、回拨与剪枝均以本次请求的 now 为准', async (t) => {
  const { pool, db } = setup(t)
  const state = account('a', {
    until: now + 5, breakerUntil: now + 10, degradeUntil: now + 15, restrictedUntil: now + 20,
    modelCooldowns: { m: cooldown(now + 30), x: cooldown(now + 40), audit: cooldown(now + 50, true) },
    modelCosts: { m: { per1k: 1, lastSeen: now - 6 * hour + 30 } },
  })
  await pool.upsertAccount(state, now)
  for (const offset of [0, 5, 15, 19, 20, 29, 30, 40, 100, 20, 0]) {
    await checkStored(pool, db, now + offset)
    const counts = await pool.counts(realm, now + offset)
    assert.equal(counts.cooling, Number(offset < 20))
    assert.equal(counts.modelExempt, Number(offset >= 20 && offset < 40))
  }
  assert.equal(modelExempt(state, now + 40), false)
  const picked = (await pool.pick({ ...request, now: now + 30 }))!.state
  assert.equal(picked.modelCooldowns.m, undefined)
  assert.equal(picked.modelCosts.m!.per1k, 1)
  assert.deepEqual((await pool.pick({ ...request, now: now + 31 }))?.state.modelCosts, {})
  assert.deepEqual(await pool.getAccount('a'), state)
})

test('全局与账号级模型冷却开关切换、并发写入和成功反证共用同一份状态', async (t) => {
  const { pool, db } = setup(t)
  await pool.upsertAccount(account('a'), now)
  await pool.counts(realm, now)
  await Promise.all(['m', 'x'].map((model) =>
    pool.applyFailure({ uid: 'a', kind: 'model', model, modelCause: 'absent', now })))
  assert.deepEqual(Object.keys((await pool.getAccount('a'))!.modelCooldowns).sort(), ['m', 'x'])
  assert.equal(await pool.pick(request), undefined)
  await pool.setSafetyConfig({ modelCooldownEnabled: false })
  assert.equal((await pool.counts(realm, now)).modelExempt, 0)
  assert.equal((await pool.pick(request))?.uid, 'a')
  await pool.setAccountSafety('a', { modelCooldownEnabled: true })
  await checkStored(pool, db)
  assert.equal(await pool.pick(request), undefined)
  await pool.noteSuccess('a', now, undefined, 'm')
  assert.equal((await pool.pick(request))?.uid, 'a')
  assert.equal((await pool.counts(realm, now)).modelExempt, 1)
  await pool.setSafetyConfig({ modelCooldownEnabled: true })
  await pool.setAccountSafety('a', { modelCooldownEnabled: false })
  await pool.applyFailure({ uid: 'a', kind: 'model', model: 'm', now })
  assert.equal((await pool.getAccount('a'))!.modelCooldowns.m, undefined)
  assert.equal((await pool.counts(realm, now)).modelExempt, 0)
  await pool.setAccountSafety('a', { modelCooldownEnabled: null })
  assert.equal((await pool.counts(realm, now)).modelExempt, 1)
  await checkStored(pool, db)
})

test('临期优先与严格临期、永久积分锁、免费豁免、真实扣费和过期边界', async (t) => {
  const { pool } = setup(t)
  await pool.setRoutingConfig({ strategy: 'roundrobin' })
  await pool.upsertAccount(account('a', { credits: 50 }), now)
  for (const [uid, amount] of [['b', 1], ['c', 2]] as const) {
    await pool.upsertAccount(account(uid, { credits: 5, creditsExpiring: amount, creditsEarliestExpiry: now + 10 }), now)
  }
  assert.equal((await pool.pick({ ...request, expiringOnly: true }))?.uid, 'c')
  await pool.noteSuccess('c', now, undefined, 'm', 2)
  await pool.setPermanentLock('buddy', true)
  const strict = { ...request, expiringStrict: true }
  assert.equal((await pool.pick(strict))?.uid, 'b')
  assert.deepEqual(await pool.pick({ ...strict, now: now + 10 }), { expiringCreditsExhausted: true, lockedSkipped: 3 })
  assert.match((await pool.pick({ ...strict, pinned: 'a' }))!.pinnedReason!, /严格临期/)
  await pool.updateBalance('b', now, { credits: 4, expiring: 0, earliestExpiry: 0 })
  assert.deepEqual(await pool.pick(request), { lockedByPermanent: true, lockedSkipped: 3 })
  assert.match((await pool.pick({ ...request, pinned: 'a' }))!.pinnedReason!, /永久积分锁/)
  await pool.applyFailure({ uid: 'a', kind: 'hard', now })
  assert.deepEqual(await pool.pick(request), { lockedByPermanent: true, lockedSkipped: 2 })
  assert.equal((await pool.pick({ ...strict, model: 'hy4free', pinned: 'a' }))?.uid, 'a')
  await pool.replacePermanentLocks({})
  assert.ok((await pool.pick({ ...request, expiringOnly: true }))?.uid)
})

test('Pin 覆盖、跨供应商、重试排除、prefer 回退和 WAF 闸门仍保留诊断', async (t) => {
  const { pool } = setup(t)
  for (const uid of ['a', 'b']) await pool.upsertAccount(account(uid), now)
  await pool.upsertAccount(account('c', { provider: 'other' }), now)
  await pool.setPin('a', 'only')
  assert.equal((await pool.pick({ ...request, preferred: 'b' }))?.uid, 'a')
  assert.equal((await pool.pick({ ...request, pinned: ' b ' }))?.uid, 'b')
  assert.match((await pool.pick({ ...request, pinned: 'c' }))!.pinnedReason!, /other/)
  assert.match((await pool.pick({ ...request, pinned: 'd' }))!.pinnedReason!, /不存在/)
  assert.match((await pool.pick({ ...request, exclude: ['a'] }))!.pinnedReason!, /失败过/)
  await pool.applyFailure({ uid: 'a', kind: 'model', model: 'm', now })
  const blocked = await pool.pick(request)
  assert.equal(blocked?.pinnedLabel, 'a')
  assert.match(blocked!.pinnedReason!, /模型 m/)
  await pool.setPin('a', 'prefer')
  assert.equal((await pool.pick(request))?.uid, 'b')
  await pool.clearPin('buddy')
  assert.equal((await pool.pick({ ...request, preferred: 'a' }))?.uid, 'b')
  await pool.noteWaf('a', now)
  await pool.noteWaf('b', now)
  assert.equal(await pool.pick({ ...request, pinned: 'b' }), undefined)
  await pool.clearWafGate()
  assert.equal((await pool.pick(request))?.uid, 'b')
})

test('Pro 过滤优先于摊开，未知档、全免费回落、会话和动态专属列表保持优先级', async (t) => {
  const { pool } = setup(t)
  await pool.upsertAccount(account('a', { isPaid: false }), now)
  await pool.upsertAccount(account('b'), now)
  const pro = { ...request, model: 'primary-model' }
  assert.equal((await pool.pick(pro))?.uid, 'b')
  assert.equal((await pool.pick(pro))?.uid, 'b')
  assert.equal((await pool.pick({ ...pro, preferred: 'a' }))?.uid, 'a')
  assert.equal((await pool.pick({ ...pro, pinned: 'a' }))?.uid, 'a')
  await pool.setAccountPaid('b', false, now)
  assert.equal((await pool.pick(pro))?.uid, 'a')
  await pool.setAccountPaid('b', true, now)
  await pool.setExclusiveModels(['BUDDY/M'])
  assert.equal((await pool.pick(pro))?.uid, 'a')
  assert.equal((await pool.pick(request))?.uid, 'b')
  assert.equal((await pool.pick({ ...request, exclude: ['b'] }))?.uid, 'a')
})

test('限制波次分母复用统计，停用和冷却扣减，受限保留，到期恢复', async (t) => {
  const { pool } = setup(t)
  for (let i = 0; i < 30; i++) await pool.upsertAccount(account(String(i)), now)
  const threshold = async (at: number) => (await pool.restrictionGateStatus(at)).threshold
  assert.equal(await threshold(now), 3)
  await pool.applyFailure({ uid: '0', kind: 'restricted', now })
  assert.equal(await threshold(now), 3)
  await pool.setAccountDisabled('1', true, now)
  assert.equal(await threshold(now), 2)
  await pool.setAccountDisabled('1', false, now)
  await pool.applyFailure({ uid: '0', kind: 'soft', now, resetAt: now + 10 })
  assert.equal(await threshold(now), 2)
  assert.equal(await threshold(now + 10), 3)
  assert.equal((await pool.counts(realm, now + 10)).cooling, 1)
  await pool.removeAccount('2')
  assert.equal(await threshold(now + 10), 2)
})

for (const strategy of ['roundrobin', 'expiry', 'pace', 'ceiling', 'random'] as const) {
  test(strategy + ' 并发选号与冷启动后串行逐次选号等价，摊开窗口内不重号', async (t) => {
    const { pool, open } = setup(t)
    if (strategy === 'random') t.mock.method(Math, 'random', () => 0.427)
    await pool.setRoutingConfig({ strategy, ceilingPct: 65, paceWindowHours: 3 })
    for (let i = 0; i < 32; i++) {
      await pool.upsertAccount(account('u' + i, {
        credits: 50 + i, creditsExpiring: i % 7, creditsEarliestExpiry: now + (i % 3 + 1) * hour,
        ceilingPeakCredits: 150,
      }), now)
    }
    const sequential = open().pool
    const expected = []
    for (let i = 0; i < 32; i++) expected.push((await sequential.pick(request))!.uid)
    const actual = (await Promise.all(Array.from({ length: 32 }, () => pool.pick(request)))).map((s) => s!.uid)
    assert.equal(new Set(actual).size, 32)
    assert.deepEqual(actual, expected)
    for (const offset of [1, SPREAD_WINDOW_MS - 1, SPREAD_WINDOW_MS]) {
      const next = { ...request, now: now + offset }
      assert.deepEqual(await pool.pick(next), await sequential.pick(next))
    }
  })
}

test('随机按原始行序和余额加权，供应商迁移和同 uid 覆盖不改变抽签区间', async (t) => {
  const { pool } = setup(t)
  const roll = t.mock.method(Math, 'random', () => 0.74)
  await pool.setRoutingConfig({ strategy: 'random' })
  await pool.upsertAccount(account('z', { provider: 'other' }), now)
  await pool.upsertAccount(account('a'), now)
  await pool.counts(realm, now)
  await pool.upsertAccount(account('z', { credits: 200 }), now)
  await pool.setAccountPaid('z', true, now)
  assert.equal((await pool.pick(request))?.uid, 'z')
  roll.mock.mockImplementation(() => 0.76)
  assert.equal((await pool.pick({ ...request, now: now + SPREAD_WINDOW_MS }))?.uid, 'a')
  assert.equal(roll.mock.callCount(), 2)
})

test('2048 账号 × 10 轮选号和统计：对照全量读取、预热命中和单条写入成本', async (t) => {
  const { pool, sql } = setup(t)
  const size = 2048
  const rounds = 10
  for (let i = 0; i < size; i++) {
    await pool.upsertAccount(account('u' + i, { provider: i < 16 ? 'buddy' : 'other' }), now)
  }
  const exec = sql.exec.bind(sql)
  let reads = 0
  let parses = 0
  sql.exec = (query: string, ...args: unknown[]) => {
    if (/SELECT .* FROM accounts\b/i.test(query)) reads++
    return exec(query, ...args)
  }
  // 只计账号 JSON，避免将 Node 适配层模拟 KV 的配置读取混入。
  const parse = JSON.parse
  JSON.parse = (raw, reviver) => {
    if (raw.startsWith('{"uid":')) parses++
    return parse(raw, reviver)
  }
  try {
    // 复现旧 pick 和 counts 各自逐行读取、反序列化的部分。
    for (let i = 0; i < rounds * 2; i++) {
      for (const raw of listAccounts(sql, realm)) normalizeAccountState(JSON.parse(raw))
    }
    assert.deepEqual({ reads, parses }, { reads: 20, parses: 40_960 })
    reads = parses = 0
    const clone = t.mock.method(globalThis, 'structuredClone')
    for (let i = 0; i < rounds; i++) {
      assert.ok((await pool.pick({ ...request, now: now + i }))?.uid)
      assert.equal((await pool.counts(realm, now + i)).healthy, size)
    }
    assert.deepEqual({ reads, parses }, { reads: 1, parses: size })
    assert.equal(clone.mock.callCount(), rounds, '每次只复制最终返回的账号')
    const index = (pool as unknown as {
      accountIndex: { byUid: Map<string, AccountState>; byProvider: Map<string, Map<string, AccountState>> }
    }).accountIndex
    const all = t.mock.method(index.byUid, 'values')
    const bucket = t.mock.method(index.byProvider.get('buddy')!, 'values')
    await pool.pick(request)
    await pool.pick({ ...request, pinned: 'u2' })
    await pool.pick({ ...request, preferred: 'u3' })
    await pool.restrictionGateStatus(now + rounds)
    await pool.counts(realm, now + rounds)
    assert.deepEqual({ reads, parses }, { reads: 1, parses: size })
    assert.equal(bucket.mock.callCount(), 1, 'Pin 和会话命中不遍历候选桶')
    await pool.setAccountDisabled('u0', true, now + rounds)
    await pool.removeAccount('u1')
    assert.equal((await pool.counts(realm, now + rounds)).healthy, size - 2)
    assert.equal((await pool.pick({ ...request, pinned: 'u0' }))?.pinnedUnavailable, true)
    assert.equal(all.mock.callCount(), 0, '写入和删除按增量计数，无需再扫全池')
    assert.deepEqual({ reads, parses }, { reads: 1, parses: size + 1 })
  } finally {
    JSON.parse = parse
  }
})

function withoutSorting<T>(run: () => T): T {
  const original = Array.prototype.sort
  Array.prototype.sort = function () { throw new Error('此路径不应调用 Array.sort') }
  try {
    return run()
  } finally {
    Array.prototype.sort = original
  }
}

test('burn-rate 有序追加不排序，时钟回拨、乱序和同刻采样稳定保留最新六条', () => {
  const original = Array.from({ length: 6 }, (_, i) => ({ at: i, credits: i }))
  const next = withoutSorting(() => appendBalanceSample(original, 5, 100))
  assert.deepEqual(next.map((s) => s.credits), [1, 2, 3, 4, 5, 100])
  assert.deepEqual(appendBalanceSample(original, -1, 100), original)
  const reversed = [...original].reverse()
  assert.deepEqual(appendBalanceSample(reversed, 2, 50).map((s) => s.credits), [1, 2, 50, 3, 4, 5])
  assert.deepEqual(reversed.map((s) => s.credits), [5, 4, 3, 2, 1, 0])
  assert.equal(original[0]!.at, 0)
})

test('burn-rate 无序窗口按时间两端计算，忽略未来点、同刻、无效阈值和充值', () => {
  const cfg = { windowMs: hour, thresholdPct: 29 }
  const from = { at: now - hour, credits: 100 }
  const to = { at: now, credits: 71 }
  assert.deepEqual(detectBurnRate([to, { at: now + 1, credits: 0 }, from, { at: now - 1, credits: 85 }], now, cfg), {
    fromAt: from.at, fromCredits: 100, toAt: now, credits: 71, burned: 29, pct: 29, windowMs: hour,
  })
  assert.equal(detectBurnRate([from, { ...to, credits: 71.000001 }], now, cfg), undefined)
  assert.equal(detectBurnRate([{ ...from, at: now }, to], now, cfg), undefined)
  assert.equal(detectBurnRate([from, { ...to, credits: 101 }], now, cfg), undefined)
  assert.equal(detectBurnRate([from, to], now, { ...cfg, thresholdPct: NaN }), undefined)
  assert.equal(detectBurnRate([from, to], now, { ...cfg, thresholdPct: 0 }), undefined)
})

test('burn-rate 单点容差包含边界，仅补最近的越界点', () => {
  for (const [windowMs, tolerance] of [[hour, 180_000], [60_000, 10_000]] as const) {
    const cfg = { windowMs, thresholdPct: 50 }
    const older = { at: now - windowMs - tolerance, credits: 100 }
    const far = { at: older.at - 1, credits: 1_000 }
    const to = { at: now, credits: 5 }
    assert.equal(detectBurnRate([to, older, far], now, cfg)?.fromCredits, 100)
    assert.equal(detectBurnRate([far, to], now, cfg), undefined)
    assert.equal(detectBurnRate([older, { at: now - 1, credits: 6 }, to], now, cfg), undefined)
  }
})

test('余额刚好下降 29% 时更新触发软冷却，revive 清空历史后不重触发', async (t) => {
  const { pool, db } = setup(t)
  await pool.upsertAccount(account('a'), now)
  await pool.setAccountSafety('a', { burnRateThresholdPct: 29 })
  await pool.pick(request)
  const balance = (credits: number, at: number) =>
    pool.updateBalance('a', at, { credits, expiring: 0, earliestExpiry: 0 })
  await balance(100, now)
  await balance(71, now + 1)
  assert.equal((await pool.getAccount('a'))?.coolKind, 'soft')
  assert.equal(await pool.pick({ ...request, now: now + 1 }), undefined)
  await checkStored(pool, db, now + 1)
  await pool.revive('a', now + 2)
  await balance(40, now + 3)
  assert.equal((await pool.pick({ ...request, now: now + 3 }))?.state.samples.length, 1)
})

test('pace 时长下限、过期瞬间、无余额与配置上下界，微单位同分按轮转和 uid 排序', () => {
  assert.deepEqual([0, 1, 720, 721, NaN].map((v) => sanitizePaceWindowHours(v)), [24, 1, 720, 24, 24])
  const a = account('a', { credits: 12, creditsExpiring: 5, creditsEarliestExpiry: now + 1 })
  assert.deepEqual(computeAccountPace(a, now), { tier: 0, pace: 20, remainingCredits: 5, remainingHours: 0.25 })
  // now + 1 时临期 5 已过期并从有效余额 12 中剔除 ⇒ 有效余额为 7，按 3h 窗计算速率 7/3
  assert.deepEqual(computeAccountPace(a, now + 1, 3), { tier: 1, pace: 7 / 3, remainingCredits: 7, remainingHours: 3 })
  assert.equal(computeAccountPace(account('e'), now).tier, 2)
  const states = [account('d', { credits: 10.0000004 }), account('c', { credits: 10 }), account('b', { credits: 10 }), a]
  const ranked = rankAccountsByPace(states, now, (uid) => uid === 'b' ? 1 : 0, 1)
  assert.deepEqual(ranked.map((s) => s.uid), ['a', 'c', 'd', 'b'])
  assert.deepEqual(states.map((s) => s.uid), ['d', 'c', 'b', 'a'])
})

test('ceiling 周期高水位、精确百分比、空余额、触顶与同桶轮转', () => {
  assert.deepEqual([0, 1, 99, 100, Infinity].map((v) => sanitizeCeilingPct(v)), [80, 1, 99, 80, 80])
  const peak = (uid: string, credits: number) => account(uid, { credits, ceilingPeakCredits: 100 })
  const a = peak('a', 71)
  a.samples = [{ at: now, credits: 72 }]
  assert.deepEqual(computeAccountUsedPct(a), { usedPct: 29, peakCredits: 100, hasBaseline: true })
  assert.equal(computeAccountUsedPct(account('new', { credits: 10 })).hasBaseline, false)
  const pool = [a, peak('b', 72), peak('c', 95), peak('d', 94), peak('e', 0), peak('f', 70)]
  assert.deepEqual(rankAccountsByCeiling(pool, (uid) => uid === 'c' ? 10 : 0, 29).map((s) => s.uid),
    ['d', 'c', 'b', 'a', 'f', 'e'])
  assert.deepEqual(rankAccountsByCeiling([a, peak('f', 70)], (uid) => uid === 'a' ? 10 : 0, 29)
    .map((s) => s.uid), ['a', 'f'])
})

test('多组候选的 pace / ceiling 单遍首选等价于完整排名，不在选号时排序', () => {
  const pool = Array.from({ length: 101 }, (_, i) => account(String(i), {
    credits: (37 * i) % 100,
    creditsExpiring: i % 5,
    creditsEarliestExpiry: now + (i % 11 - 2) * hour,
    ceilingPeakCredits: 100,
  }))
  const picked = (uid: string) => Number(uid) % 9
  for (const strategy of ['pace', 'ceiling'] as const) {
    for (let step = 0; step < 15; step++) {
      const at = now + step * hour
      const states = pool.slice(step)
      const ranked = strategy === 'pace'
        ? rankAccountsByPace(states, at, picked, 4)
        : rankAccountsByCeiling(states, picked, 60, at)
      const winner = withoutSorting(() => selectScheduledAccount(
        states, { strategy, now: at, paceWindowHours: 4, ceilingPct: 60 }, picked, () => 0,
      ))
      assert.equal(winner, ranked[0])
    }
  }
})

test('同一运行时同分片实例交替写入与批量重置时，旧索引先失效再使用（跨分片写入强制隔离）', async (t) => {
  const { pool, open } = setup(t)
  const global = open('global').pool
  const second = open().pool
  await pool.upsertAccount(account('a'), now)
  await pool.counts(realm, now)
  await second.counts(realm, now)
  await global.counts('global', now)
  // global 分片写入自动强制对齐到 global，不得污染 cn 分片
  await global.upsertAccount(account('a', { until: now + hour }), now)
  assert.equal((await pool.pick(request))?.uid, 'a')
  assert.equal((await global.counts('global', now)).cooling, 1)
  // 同分片 second 实例写入冷却后，pool 立即失效重读
  await second.upsertAccount(account('a', { until: now + hour }), now)
  assert.equal(await pool.pick(request), undefined)
  assert.equal((await second.counts(realm, now)).cooling, 1)
  assert.equal(await second.clearCooldowns(realm), 1)
  assert.equal((await pool.pick(request))?.uid, 'a')
  await second.noteSuccess('a', now)
  assert.equal((await pool.getAccount('a'))?.successCount, 1)
  await pool.removeAccount('a')
  assert.equal(await second.getAccount('a'), undefined)
  assert.equal((await global.counts('global', now)).total, 1)
})

test('有限大额积分的百分比中间值不溢出', () => {
  const peak = Number.MAX_VALUE
  const samples = [{ at: now - 1, credits: peak }, { at: now, credits: peak / 2 }]
  const cfg = { windowMs: hour, thresholdPct: 50 }
  assert.equal(detectBurnRate(samples, now, cfg)?.pct, 50)
  assert.equal(computeAccountUsedPct(account('a', { samples, credits: peak / 2 })).usedPct, 50)
})
