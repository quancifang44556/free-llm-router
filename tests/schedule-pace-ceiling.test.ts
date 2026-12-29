/**
 * 进阶配额调度策略（`pace` / `ceiling`）独立单元测试。
 *
 * 覆盖：
 * 1. 纯函数参数校验与清洗（`isRoutingStrategy` / `sanitizeCeilingPct` / `sanitizePaceWindowHours`）；
 * 2. `pace` 速率平滑排序（临期梯队优先、速率降序、极短剩余时间保护、兜底窗口、平手轮换）；
 * 3. `ceiling` 上限保留排序（峰值基线、未触顶低水位优先、触顶降级、全池触顶按余量最多兜底）；
 * 4. `AccountPoolDO` 默认策略兼容、重启持久化、`expiring/` 与 `expiringonly/` 前缀优先、`pin`/`preferred` 优先；
 * 5. 与 #7 强化状态机兼容（`disabled`、`checkinBlockedUntil`、`noteRefreshTransientFailure` 退避与达阈值 `needsRelogin`）；
 * 6. `/admin/config/routing` `cn` + `global` 双分片配置同步与非法参数保护；
 * 7. 共享层纯 Web Standard 静态守卫（无 `node:*` / `Buffer` / `process.env`）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  DEFAULT_CEILING_PCT,
  DEFAULT_PACE_WINDOW_HOURS,
  computeAccountPace,
  computeAccountUsedPct,
  isRoutingStrategy,
  rankAccountsByCeiling,
  rankAccountsByPace,
  sanitizeCeilingPct,
  sanitizePaceWindowHours,
} from '../src/pool/schedule.js'
import { resetMaxRotateCache } from '../src/gateway/server.js'
import worker from '../src/index.js'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(
    process.cwd(),
    '.build',
    `test-schedule-pace-ceiling-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`,
  )
}

function wipe(dbPath: string): void {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext
}

const HOUR_MS = 3_600_000

test('参数校验与清洗：策略守卫、ceilingPct(1-99) 与 paceWindowHours(1-720)', () => {
  for (const s of ['expiry', 'roundrobin', 'random', 'pace', 'ceiling']) {
    assert.equal(isRoutingStrategy(s), true, `应识别合法策略 ${s}`)
  }
  for (const bad of ['', 'weighted', 'PACE', null, undefined, 123, {}]) {
    assert.equal(isRoutingStrategy(bad), false)
  }

  assert.equal(sanitizeCeilingPct(1), 1)
  assert.equal(sanitizeCeilingPct(80), 80)
  assert.equal(sanitizeCeilingPct(99), 99)
  assert.equal(sanitizeCeilingPct(75.6), 76)
  assert.equal(sanitizeCeilingPct(0.6), DEFAULT_CEILING_PCT)
  assert.equal(sanitizeCeilingPct(99.4), DEFAULT_CEILING_PCT)
  assert.equal(sanitizeCeilingPct(0), DEFAULT_CEILING_PCT)
  assert.equal(sanitizeCeilingPct(100), DEFAULT_CEILING_PCT)
  assert.equal(sanitizeCeilingPct(-5, 65), 65)
  assert.equal(sanitizeCeilingPct(Number.NaN, 70), 70)
  assert.equal(sanitizeCeilingPct('80' as unknown, 70), 70)

  assert.equal(sanitizePaceWindowHours(1), 1)
  assert.equal(sanitizePaceWindowHours(24), 24)
  assert.equal(sanitizePaceWindowHours(720), 720)
  assert.equal(sanitizePaceWindowHours(11.4), 11)
  assert.equal(sanitizePaceWindowHours(0), DEFAULT_PACE_WINDOW_HOURS)
  assert.equal(sanitizePaceWindowHours(721), DEFAULT_PACE_WINDOW_HOURS)
  assert.equal(sanitizePaceWindowHours(Number.POSITIVE_INFINITY, 48), 48)
  assert.equal(sanitizePaceWindowHours(undefined, 36), 36)
})

test('pace 纯函数：临期梯队优先、按紧迫速率降序、防极小分母爆炸与平手轮换', () => {
  const now = 1_700_000_000_000

  // acc-soon：10h 后过期，100 积分 ⇒ 10/h（tier 0）
  const soon = createAccountState({ uid: 'acc-soon', nickname: 'soon', realm: 'cn', provider: 'buddy' })
  soon.credits = 100
  soon.creditsExpiring = 100
  soon.creditsEarliestExpiry = now + 10 * HOUR_MS

  // acc-urgent：20h 后过期，600 积分 ⇒ 30/h（tier 0，更紧迫）
  const urgent = createAccountState({ uid: 'acc-urgent', nickname: 'urgent', realm: 'cn', provider: 'buddy' })
  urgent.credits = 600
  urgent.creditsExpiring = 600
  urgent.creditsEarliestExpiry = now + 20 * HOUR_MS

  // acc-tiny-rem：仅剩 1 分钟，10 积分 ⇒ 分母下限 0.25h ⇒ 40/h（tier 0，最高）
  const tinyRem = createAccountState({ uid: 'acc-tiny-rem', nickname: 'tiny', realm: 'cn', provider: 'buddy' })
  tinyRem.credits = 10
  tinyRem.creditsExpiring = 10
  tinyRem.creditsEarliestExpiry = now + 60_000

  // acc-perm：无临期，仅永久 1200 积分（默认 24h 窗口 ⇒ 50/h，但属于 tier 1，排在 tier 0 之后）
  const perm = createAccountState({ uid: 'acc-perm', nickname: 'perm', realm: 'cn', provider: 'buddy' })
  perm.credits = 1200

  // acc-expired：临期时间已过且全额 240 均为已过期临时额度 ⇒ 实时有效余额为 0，归入 tier 2（排最后）
  const expired = createAccountState({ uid: 'acc-expired', nickname: 'expired', realm: 'cn', provider: 'buddy' })
  expired.credits = 240
  expired.creditsExpiring = 240
  expired.creditsEarliestExpiry = now - 60_000

  // acc-zero：零额度（tier 2，排最后）
  const zero = createAccountState({ uid: 'acc-zero', nickname: 'zero', realm: 'cn', provider: 'buddy' })
  zero.credits = 0

  assert.equal(computeAccountPace(tinyRem, now).remainingHours, 0.25)
  assert.equal(computeAccountPace(tinyRem, now).pace, 40)
  assert.equal(computeAccountPace(urgent, now).pace, 30)
  assert.equal(computeAccountPace(soon, now).pace, 10)
  assert.equal(computeAccountPace(perm, now, 24).tier, 1)
  assert.equal(computeAccountPace(perm, now, 24).pace, 50)
  assert.equal(computeAccountPace(perm, now, 48).pace, 25)
  assert.equal(computeAccountPace(expired, now, 24).tier, 2)
  assert.equal(computeAccountPace(expired, now, 24).remainingCredits, 0)
  assert.equal(computeAccountPace(zero, now).tier, 2)

  const input = [zero, expired, soon, perm, urgent, tinyRem]
  const snapshot = input.map((a) => a.uid)
  const ranked = rankAccountsByPace(input, now, () => 0, 24)
  assert.deepEqual(
    ranked.map((a) => a.uid),
    ['acc-tiny-rem', 'acc-urgent', 'acc-soon', 'acc-perm', 'acc-expired', 'acc-zero'],
  )
  // 确认纯函数不修改入参数组
  assert.deepEqual(
    input.map((a) => a.uid),
    snapshot,
  )

  // 同梯队同速率时按最久未用轮换
  const tieA = createAccountState({ uid: 'tie-a', nickname: 'a', realm: 'cn', provider: 'buddy' })
  tieA.credits = 200
  tieA.creditsExpiring = 200
  tieA.creditsEarliestExpiry = now + 10 * HOUR_MS
  const tieB = createAccountState({ uid: 'tie-b', nickname: 'b', realm: 'cn', provider: 'buddy' })
  tieB.credits = 200
  tieB.creditsExpiring = 200
  tieB.creditsEarliestExpiry = now + 10 * HOUR_MS

  const pickedMap: Record<string, number> = { 'tie-a': now - 1000, 'tie-b': now - 5000 }
  const tieRanked = rankAccountsByPace([tieA, tieB], now, (uid) => pickedMap[uid] ?? 0)
  assert.deepEqual(
    tieRanked.map((a) => a.uid),
    ['tie-b', 'tie-a'],
  )
})

test('ceiling 纯函数：低水位优先、触顶降级留余量、全池触顶兜底且新号不误伤', () => {
  const now = 1_700_000_000_000

  // acc-high：峰值 1000，当前 150 ⇒ 已消耗 85%（>= 80% 触顶降级）
  const high = createAccountState({ uid: 'acc-high', nickname: 'high', realm: 'cn', provider: 'buddy' })
  high.credits = 150
  high.samples = [
    { at: now - 2 * HOUR_MS, credits: 1000 },
    { at: now - HOUR_MS, credits: 500 },
    { at: now, credits: 150 },
  ]

  // acc-mid：峰值 1000，当前 600 ⇒ 40%（未触顶）
  const mid = createAccountState({ uid: 'acc-mid', nickname: 'mid', realm: 'cn', provider: 'buddy' })
  mid.credits = 600
  mid.samples = [
    { at: now - HOUR_MS, credits: 1000 },
    { at: now, credits: 600 },
  ]

  // acc-low：峰值 1000，当前 900 ⇒ 10%（未触顶）
  const low = createAccountState({ uid: 'acc-low', nickname: 'low', realm: 'cn', provider: 'buddy' })
  low.credits = 900
  low.samples = [
    { at: now - HOUR_MS, credits: 1000 },
    { at: now, credits: 900 },
  ]

  // acc-fresh：新账号尚无采样基线，不误伤触顶（usedPct = 0%, hasBaseline = false）
  const fresh = createAccountState({ uid: 'acc-fresh', nickname: 'fresh', realm: 'cn', provider: 'buddy' })
  fresh.credits = 500

  // acc-recharged：刚充值（当前高于历史采样），usedPct = 0%
  const recharged = createAccountState({ uid: 'acc-recharged', nickname: 'recharged', realm: 'cn', provider: 'buddy' })
  recharged.credits = 1200
  recharged.samples = [{ at: now - HOUR_MS, credits: 300 }]

  assert.equal(Math.round(computeAccountUsedPct(high).usedPct), 85)
  assert.equal(computeAccountUsedPct(high).hasBaseline, true)
  assert.equal(computeAccountUsedPct(fresh).usedPct, 0)
  assert.equal(computeAccountUsedPct(fresh).hasBaseline, false)
  assert.equal(computeAccountUsedPct(recharged).usedPct, 0)
  assert.equal(computeAccountUsedPct(recharged).peakCredits, 1200)

  const ranked = rankAccountsByCeiling([high, mid, low, fresh], () => 0, 80)
  assert.deepEqual(
    ranked.map((a) => a.uid),
    ['acc-fresh', 'acc-low', 'acc-mid', 'acc-high'],
  )

  // 未触顶梯队内：水位接近（差值 < 5%，10% vs 13%）时按最久未用轮换
  const nearLow = createAccountState({ uid: 'acc-near-low', nickname: 'near', realm: 'cn', provider: 'buddy' })
  nearLow.credits = 870
  nearLow.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 870 }] // 13%
  const nearRanked = rankAccountsByCeiling(
    [low, nearLow],
    (uid) => (uid === 'acc-low' ? now - 1000 : now - 9000),
    80,
  )
  assert.deepEqual(
    nearRanked.map((a) => a.uid),
    ['acc-near-low', 'acc-low'],
  )

  // 全池均触顶（85% vs 92%）：绝不拒单，按余量最多（消耗占比更低）兜底
  const veryHigh = createAccountState({ uid: 'acc-92', nickname: '92', realm: 'cn', provider: 'buddy' })
  veryHigh.credits = 80
  veryHigh.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 80 }]
  const fallback = rankAccountsByCeiling([veryHigh, high], () => 0, 80)
  assert.deepEqual(
    fallback.map((a) => a.uid),
    ['acc-high', 'acc-92'],
  )
})

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  const out: T[][] = []
  for (let i = 0; i < items.length; i += 1) {
    const head = items[i]!
    const rest = [...items.slice(0, i), ...items.slice(i + 1)]
    for (const tail of permutations(rest)) {
      out.push([head, ...tail])
    }
  }
  return out
}

test('严格弱序传递性：ceiling 分桶与 pace/ceiling 量化比较对任意输入排列保持完全一致结果', () => {
  const now = 1_700_000_000_000

  // 1. ceiling 未触顶三元组：10% (picked=300)、14% (picked=200)、18% (picked=100)
  // 若按差值阈值比较会产生循环偏序 B < A < C < B；改为 5% 离散分桶后（桶2: A,B；桶3: C），
  // 全部 6 种排列均恒定输出 ['acc-14', 'acc-10', 'acc-18']。
  const makeUsed = (uid: string, remaining: number, peak = 1000) => {
    const s = createAccountState({ uid, nickname: uid, realm: 'cn', provider: 'buddy' })
    s.credits = remaining
    s.samples = [{ at: now - HOUR_MS, credits: peak }, { at: now, credits: remaining }]
    return s
  }
  const c10 = makeUsed('acc-10', 900) // 10% -> bucket 2
  const c14 = makeUsed('acc-14', 860) // 14% -> bucket 2
  const c18 = makeUsed('acc-18', 820) // 18% -> bucket 3
  const cPicked: Record<string, number> = { 'acc-10': 300, 'acc-14': 200, 'acc-18': 100 }
  for (const perm of permutations([c10, c14, c18])) {
    const ranked = rankAccountsByCeiling(perm, (uid) => cPicked[uid] ?? 0, 80)
    assert.deepEqual(
      ranked.map((a) => a.uid),
      ['acc-14', 'acc-10', 'acc-18'],
    )
  }

  // 2. ceiling 全池触顶微差边界（85.0000000% / 85.0000006% / 85.0000012%）
  // 量化为整数微百分比后：o1=85000000，o2 与 o3 同为 85000001，同格内按 lastPicked 升序 o3(100) < o2(200)，
  // 全部 6 种排列均恒定输出 ['o1', 'o3', 'o2']，满足严格弱序传递性。
  const o1 = makeUsed('o1', 150_000_000, 1_000_000_000) // 85.0000000% -> 85000000
  const o2 = makeUsed('o2', 149_999_994, 1_000_000_000) // 85.0000006% -> 85000001
  const o3 = makeUsed('o3', 149_999_988, 1_000_000_000) // 85.0000012% -> 85000001
  const oPicked: Record<string, number> = { o1: 300, o2: 200, o3: 100 }
  const overBaseline = rankAccountsByCeiling([o1, o2, o3], (uid) => oPicked[uid] ?? 0, 80).map((a) => a.uid)
  assert.deepEqual(overBaseline, ['o1', 'o3', 'o2'])

  // ceiling 0 余额号不得抢在有余额的号前面（防未采样空号被误判为 0% 优先），全池 0 余额时兜底仍可轮换不拒单
  {
    const sLow = createAccountState({ uid: 'z-healthy-low', nickname: 'low', realm: 'cn', provider: 'buddy' })
    sLow.credits = 900
    sLow.samples = [{ at: 1, credits: 1000 }] as typeof sLow.samples
    const sMid = createAccountState({ uid: 'z-healthy-mid', nickname: 'mid', realm: 'cn', provider: 'buddy' })
    sMid.credits = 600
    sMid.samples = [{ at: 1, credits: 1000 }] as typeof sMid.samples
    const sZero = createAccountState({ uid: 'z-zero', nickname: 'zero', realm: 'cn', provider: 'buddy' })
    sZero.credits = 0
    const withZero = rankAccountsByCeiling([sZero, sMid, sLow], () => 0, 80).map((a) => a.uid)
    assert.deepEqual(withZero.slice(0, 2), ['z-healthy-low', 'z-healthy-mid'])
    assert.equal(withZero[2], 'z-zero')
    const onlyZero = rankAccountsByCeiling([sZero], () => 0, 80)
    assert.equal(onlyZero.length, 1)
  }
  for (const perm of permutations([o1, o2, o3])) {
    assert.deepEqual(
      rankAccountsByCeiling(perm, (uid) => oPicked[uid] ?? 0, 80).map((a) => a.uid),
      overBaseline,
    )
  }

  // 3. pace 微差边界（10.0000000 / 10.0000006 / 10.0000012）
  // 量化为整数微速率后：p1=10000000，p2 与 p3 同为 10000001，同格内按 lastPicked 升序 p2(200) < p3(300)，
  // 全部 6 种排列均恒定输出 ['p2', 'p3', 'p1']。
  const makePace = (uid: string, creditsExpiring: number) => {
    const s = createAccountState({ uid, nickname: uid, realm: 'cn', provider: 'buddy' })
    s.credits = creditsExpiring
    s.creditsExpiring = creditsExpiring
    s.creditsEarliestExpiry = now + 10 * HOUR_MS
    return s
  }
  const p1 = makePace('p1', 100) // pace = 10.0000000 -> 10000000
  const p2 = makePace('p2', 100.000006) // pace = 10.0000006 -> 10000001
  const p3 = makePace('p3', 100.000012) // pace = 10.0000012 -> 10000001
  const pPicked: Record<string, number> = { p1: 100, p2: 200, p3: 300 }
  const paceBaseline = rankAccountsByPace([p1, p2, p3], now, (uid) => pPicked[uid] ?? 0).map((a) => a.uid)
  assert.deepEqual(paceBaseline, ['p2', 'p3', 'p1'])
  for (const perm of permutations([p1, p2, p3])) {
    assert.deepEqual(
      rankAccountsByPace(perm, now, (uid) => pPicked[uid] ?? 0).map((a) => a.uid),
      paceBaseline,
    )
  }
})

test('AccountPoolDO.pick：默认策略兼容、pace/ceiling 重启持久化、expiring/ 前缀与 pin/preferred 优先级', async () => {
  const dbPath = dbFile('do-pick-persist')
  wipe(dbPath)
  const now = Date.now()
  const model = 'deepseek-v4.1-flash'

  const rt1 = createNodeRuntime(dbPath)
  try {
    const cn = rt1.env.ACCOUNT_POOL.get(rt1.env.ACCOUNT_POOL.idFromName('cn'))

    // u-soon-high-used：5h 后过期 100 积分（pace=20/h），已消耗 90%（900/1000）
    const a1 = createAccountState({ uid: 'u-soon-high-used', nickname: 'soon', realm: 'cn', provider: 'buddy' })
    a1.credits = 100
    a1.creditsExpiring = 100
    a1.creditsEarliestExpiry = now + 5 * HOUR_MS
    a1.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 100 }]

    // u-later-urgent-low-used：10h 后过期 800 积分（pace=80/h），已消耗 20%（200/1000）
    const a2 = createAccountState({ uid: 'u-later-urgent-low-used', nickname: 'later', realm: 'cn', provider: 'buddy' })
    a2.credits = 800
    a2.creditsExpiring = 800
    a2.creditsEarliestExpiry = now + 10 * HOUR_MS
    a2.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 800 }]

    await cn.upsertAccount(a1, now)
    await cn.upsertAccount(a2, now)

    // 1. 默认配置保持 expiry（不改变存量用户行为），默认参数 80 / 24
    const defCfg = await cn.getRoutingConfig()
    assert.equal(defCfg.strategy, 'expiry')
    assert.equal(defCfg.ceilingPct, 80)
    assert.equal(defCfg.paceWindowHours, 24)
    assert.equal(defCfg.intlToCnFailover, false)

    // expiry 下优先最早过期 u-soon-high-used
    const pickExpiry = await cn.pick({ realm: 'cn', model, exclude: [], now })
    assert.equal(pickExpiry?.uid, 'u-soon-high-used')

    // 2. 切到 pace：u-later-urgent-low-used (80/h) > u-soon-high-used (20/h)
    await cn.setRoutingConfig({ strategy: 'pace', paceWindowHours: 36, intlToCnFailover: true })
    const pickPace = await cn.pick({ realm: 'cn', model, exclude: [], now: now + 60_000 })
    assert.equal(pickPace?.uid, 'u-later-urgent-low-used')

    // 3. pace 下带 expiring/（expiringOnly）仍强制按临期最早过期选 u-soon-high-used
    const pickExpiring = await cn.pick({
      realm: 'cn',
      model,
      exclude: [],
      now: now + 120_000,
      expiringOnly: true,
    })
    assert.equal(pickExpiring?.uid, 'u-soon-high-used')

    // 4. pace 下会话粘性 preferred 与指定账号 pinned 均优先于策略
    const pickPreferred = await cn.pick({
      realm: 'cn',
      model,
      exclude: [],
      now: now + 180_000,
      preferred: 'u-soon-high-used',
    })
    assert.equal(pickPreferred?.uid, 'u-soon-high-used')

    const pickPinned = await cn.pick({
      realm: 'cn',
      model,
      exclude: [],
      now: now + 240_000,
      pinned: 'u-soon-high-used',
    })
    assert.equal(pickPinned?.uid, 'u-soon-high-used')

    // 5. 切到 ceiling（阈值 75%），非法参数被忽略不覆盖已存合法值
    const updated = await cn.setRoutingConfig({
      strategy: 'ceiling',
      ceilingPct: 75,
      paceWindowHours: 9999, // 非法，应保留 36
    })
    assert.equal(updated.strategy, 'ceiling')
    assert.equal(updated.ceilingPct, 75)
    assert.equal(updated.paceWindowHours, 36)
    assert.equal(updated.intlToCnFailover, true, '既有 RoutingConfig 字段不得被抹掉')

    const pickCeiling = await cn.pick({ realm: 'cn', model, exclude: [], now: now + 300_000 })
    assert.equal(pickCeiling?.uid, 'u-later-urgent-low-used', '90% >= 75% 应降级，优先选 20% 账号')

    // 6. ceiling 下 expiringStrict 若池内均无临期额度仍准确返回 expiringCreditsExhausted
    const noExp = createAccountState({ uid: 'u-no-exp', nickname: 'noexp', realm: 'cn', provider: 'buddy' })
    noExp.credits = 500
    noExp.creditsExpiring = 0
    await cn.upsertAccount(noExp, now)
    const strictRes = await cn.pick({
      realm: 'cn',
      model,
      exclude: ['u-soon-high-used', 'u-later-urgent-low-used'],
      now: now + 360_000,
      expiringStrict: true,
    })
    assert.equal(strictRes?.expiringCreditsExhausted, true)
  } finally {
    rt1.db.close()
  }

  // 7. 重启 DO（新建运行时、内存缓存全空）后策略与参数从 storage 恢复不丢失
  const rt2 = createNodeRuntime(dbPath)
  try {
    const cn2 = rt2.env.ACCOUNT_POOL.get(rt2.env.ACCOUNT_POOL.idFromName('cn'))
    // 不提前调 getRoutingConfig，直接 pick 验证冷启动自动读盘
    const pickAfterRestart = await cn2.pick({
      realm: 'cn',
      model,
      exclude: ['u-no-exp'],
      now: now + 420_000,
    })
    assert.equal(pickAfterRestart?.uid, 'u-later-urgent-low-used')

    const cfgAfterRestart = await cn2.getRoutingConfig()
    assert.equal(cfgAfterRestart.strategy, 'ceiling')
    assert.equal(cfgAfterRestart.ceilingPct, 75)
    assert.equal(cfgAfterRestart.paceWindowHours, 36)
  } finally {
    rt2.db.close()
    wipe(dbPath)
  }
})

test('与 #7 强化状态机兼容：disabled / 续期退避 / 达阈值 needsRelogin / checkinBlockedUntil 协同无冲突', async () => {
  const dbPath = dbFile('compat-pr7')
  wipe(dbPath)
  const rt = createNodeRuntime(dbPath)
  try {
    const cn = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    const model = 'deepseek-v4.1-flash'

    // acc-disabled：最高 pace（100/h），但已手动停用 → 绝不可选
    const accDisabled = createAccountState({ uid: 'acc-disabled', nickname: 'dis', realm: 'cn', provider: 'buddy' })
    accDisabled.credits = 500
    accDisabled.creditsExpiring = 500
    accDisabled.creditsEarliestExpiry = now + 5 * HOUR_MS
    accDisabled.disabled = true
    accDisabled.reason = '手动停用'

    // acc-backoff-active：次高 pace（60/h），处于 #7 首次非吊销退避窗内（未达待重登阈值）+ 签到当日风控锁定 → 推理仍健康可选！
    const accBackoff = createAccountState({ uid: 'acc-backoff', nickname: 'backoff', realm: 'cn', provider: 'buddy' })
    accBackoff.credits = 600
    accBackoff.creditsExpiring = 600
    accBackoff.creditsEarliestExpiry = now + 10 * HOUR_MS
    accBackoff.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 600 }] // used 40%

    // acc-relogin：pace 较高（80/h），将通过 #7 连续 6 次同文案失败触发 needsRelogin → 必须过滤
    const accRelogin = createAccountState({ uid: 'acc-relogin', nickname: 'relogin', realm: 'cn', provider: 'buddy' })
    accRelogin.credits = 800
    accRelogin.creditsExpiring = 800
    accRelogin.creditsEarliestExpiry = now + 10 * HOUR_MS
    accRelogin.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 800 }] // used 20%

    // acc-backup：兜底健康账号（pace=10/h，used=90% 触顶）
    const accBackup = createAccountState({ uid: 'acc-backup', nickname: 'backup', realm: 'cn', provider: 'buddy' })
    accBackup.credits = 100
    accBackup.creditsExpiring = 100
    accBackup.creditsEarliestExpiry = now + 10 * HOUR_MS
    accBackup.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 100 }] // used 90%

    await cn.upsertAccount(accDisabled, now)
    await cn.upsertAccount(accBackoff, now)
    await cn.upsertAccount(accRelogin, now)
    await cn.upsertAccount(accBackup, now)

    // 触发 #7 签到风控当日熔断（不应阻塞 API 推理调度）
    const blockedUntil = await cn.noteCheckinSecurityBlocked('acc-backoff', now, 'blocked for security reasons')
    assert.ok(blockedUntil > now)

    // 触发 #7 单次非吊销续期失败退避（streak=1，尚未标 needsRelogin）
    const transient1 = await cn.noteRefreshTransientFailure('acc-backoff', now, {
      kind: 'unsure_refresh',
      reason: 'upstream 502 bad gateway',
    })
    assert.equal(transient1.markedRelogin, false)
    assert.ok(transient1.backoffUntil > now)

    // 触发 #7 同文案连续 6 次失败，推动 acc-relogin 标为 needsRelogin=true
    let t = now
    let marked = false
    for (let i = 0; i < 6; i += 1) {
      const step = await cn.noteRefreshTransientFailure('acc-relogin', t, {
        kind: 'post_refresh_401',
        reason: 'token rejected after refresh',
      })
      marked = step.markedRelogin
      t = step.backoffUntil + 1000
    }
    assert.equal(marked, true, '连续 6 次同文案失败应标待重登')

    // 1. pace 策略：跳过 disabled(100/h) 与 needsRelogin(80/h)，选中仍在退避窗内且签到锁定的 acc-backoff(60/h)
    await cn.setRoutingConfig({ strategy: 'pace' })
    const pPace = await cn.pick({ realm: 'cn', model, exclude: [], now: t })
    assert.equal(pPace?.uid, 'acc-backoff')

    // 2. ceiling 策略：跳过 disabled 与 needsRelogin(20%)，选中未触顶的 acc-backoff(40%) 而非触顶的 acc-backup(90%)
    await cn.setRoutingConfig({ strategy: 'ceiling', ceilingPct: 80 })
    const pCeiling = await cn.pick({ realm: 'cn', model, exclude: [], now: t + 60_000 })
    assert.equal(pCeiling?.uid, 'acc-backoff')

    // 3. acc-backoff 推理成功后，#7 noteSuccess 正常清理退避态且不丢 checkinBlockedUntil
    await cn.noteSuccess('acc-backoff', t + 61_000)
    const afterList = await cn.listAccounts('cn', t + 61_000)
    const afterBackoff = afterList.find((a) => a.uid === 'acc-backoff')
    assert.equal(afterBackoff?.refreshBackoffUntil, undefined)
    assert.equal(afterBackoff?.checkinBlockedUntil, blockedUntil, '签到熔断字段应保持独立不受影响')
  } finally {
    rt.db.close()
    wipe(dbPath)
  }
})

test('POST/GET /admin/config/routing：pace/ceiling 双分片（cn + global）配置同步且对国际版立即生效', async () => {
  const dbPath = dbFile('dual-shard')
  wipe(dbPath)
  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  env.API_KEY = 'test-schedule-api-key-0123456789'
  const ctx = makeCtx()
  const headers = {
    authorization: `Bearer ${env.API_KEY}`,
    'content-type': 'application/json',
  }

  try {
    resetMaxRotateCache()
    const cn = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const global = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    const now = Date.now()

    // 在 global 分片放入两个 workbuddy 账号，测试双分片同步后实际选号生效
    const gHigh = createAccountState({ uid: 'g-high-used', nickname: 'gh', realm: 'global', provider: 'workbuddy' })
    gHigh.credits = 150
    gHigh.creditsExpiring = 150
    gHigh.creditsEarliestExpiry = now + 2 * HOUR_MS
    gHigh.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 150 }] // 85%

    const gLow = createAccountState({ uid: 'g-low-used', nickname: 'gl', realm: 'global', provider: 'workbuddy' })
    gLow.credits = 700
    gLow.creditsExpiring = 700
    gLow.creditsEarliestExpiry = now + 10 * HOUR_MS
    gLow.samples = [{ at: now - HOUR_MS, credits: 1000 }, { at: now, credits: 700 }] // 30%

    await global.upsertAccount(gHigh, now)
    await global.upsertAccount(gLow, now)

    // 1. 写入 pace + 自定义参数，校验 cn/global 同步一致
    const postPace = await worker.fetch(
      new Request('http://localhost/admin/config/routing', {
        method: 'POST',
        headers,
        body: JSON.stringify({ strategy: 'pace', paceWindowHours: 48, ceilingPct: 72 }),
      }),
      env,
      ctx,
    )
    assert.equal(postPace.status, 200)
    const paceBody = (await postPace.json()) as {
      ok: boolean
      config: { strategy: string; paceWindowHours: number; ceilingPct: number }
    }
    assert.equal(paceBody.ok, true)
    assert.equal(paceBody.config.strategy, 'pace')
    assert.equal(paceBody.config.paceWindowHours, 48)
    assert.equal(paceBody.config.ceilingPct, 72)

    const [cnCfg1, gCfg1] = await Promise.all([cn.getRoutingConfig(), global.getRoutingConfig()])
    assert.equal(cnCfg1.strategy, 'pace')
    assert.equal(gCfg1.strategy, 'pace')
    assert.equal(cnCfg1.paceWindowHours, 48)
    assert.equal(gCfg1.paceWindowHours, 48)
    assert.equal(cnCfg1.ceilingPct, 72)
    assert.equal(gCfg1.ceilingPct, 72)

    // 2. 切到 ceiling（ceilingPct: 75），校验 global 分片选号立即按 ceiling 避开 85% 账号选 30% 账号
    const postCeiling = await worker.fetch(
      new Request('http://localhost/admin/config/routing', {
        method: 'POST',
        headers,
        body: JSON.stringify({ strategy: 'ceiling', ceilingPct: 75 }),
      }),
      env,
      ctx,
    )
    assert.equal(postCeiling.status, 200)

    const gPicked = await global.pick({
      realm: 'global',
      provider: 'workbuddy',
      model: 'claude-sonnet-4-5',
      exclude: [],
      now: now + 60_000,
    })
    assert.equal(gPicked?.uid, 'g-low-used')

    // 3. GET 回读与双分片保持一致，且 paceWindowHours 未传时沿用旧值 48
    const getRes = await worker.fetch(
      new Request('http://localhost/admin/config/routing', { headers }),
      env,
      ctx,
    )
    assert.equal(getRes.status, 200)
    const getBody = (await getRes.json()) as {
      config: { strategy: string; ceilingPct: number; paceWindowHours: number }
    }
    assert.equal(getBody.config.strategy, 'ceiling')
    assert.equal(getBody.config.ceilingPct, 75)
    assert.equal(getBody.config.paceWindowHours, 48)

    // 4. 非法参数不破坏已有配置
    const badRes = await worker.fetch(
      new Request('http://localhost/admin/config/routing', {
        method: 'POST',
        headers,
        body: JSON.stringify({ strategy: 'invalid-strategy', ceilingPct: 0, paceWindowHours: 9999 }),
      }),
      env,
      ctx,
    )
    assert.equal(badRes.status, 200)
    const badBody = (await badRes.json()) as {
      config: { strategy: string; ceilingPct: number; paceWindowHours: number }
    }
    assert.equal(badBody.config.strategy, 'ceiling')
    assert.equal(badBody.config.ceilingPct, 75)
    assert.equal(badBody.config.paceWindowHours, 48)
  } finally {
    resetMaxRotateCache()
    rt.db.close()
    wipe(dbPath)
  }
})

test('共享层纯 Web Standard 静态守卫：src/pool/schedule.ts 无 Node 专属依赖', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/pool/schedule.ts'), 'utf8')
  assert.doesNotMatch(src, /from\s+['"]node:/)
  assert.doesNotMatch(src, /\bBuffer\b/)
  assert.doesNotMatch(src, /\bprocess\.env\b/)
})
