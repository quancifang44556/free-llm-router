/**
 * 进阶配额调度策略（`pace` / `ceiling`）纯函数实现。
 *
 * ## 设计定位
 *
 * - **`pace`（速率平滑消化）**：按「待消化剩余额度 ÷ 距重置/过期剩余小时数」计算
 *   单号需求速率，速率越高越紧迫（越容易过期浪费），优先调度消化，避免冷热不均；
 * - **`ceiling`（上限保留 / 水位退让）**：基于账号余额采样峰值计算已消耗占比，
 *   当单号消耗达到上限阈值（默认 80%）时自动降级排后保留余量，优先派单给低水位账号；
 *   仅当全池均已触顶时按剩余余量最高顺序兜底继续服务（绝不无故拒单）。
 *
 * 与既有 `expiry` / `roundrobin` / `random` 完全正交，不修改既有策略语义。
 * 共享层纯 Web Standard 实现，不依赖 Node.js 专属 API，双运行时通用。
 */

import type { AccountState } from './state.js'
import { expiredPeakDrop, resolveEffectiveCredits, round6 } from './expiry.js'

/** 全部受支持的账号池选号策略。 */
export type RoutingStrategy = 'expiry' | 'roundrobin' | 'random' | 'pace' | 'ceiling'

/** `ceiling` 策略默认单号消耗占比上限（%）。 */
export const DEFAULT_CEILING_PCT = 80

/** `pace` 策略无明确过期时刻时的默认兜底估算窗口（小时）。 */
export const DEFAULT_PACE_WINDOW_HOURS = 24

const MS_PER_HOUR = 3_600_000
/** 剩余时间下限（15 分钟），避免即将过期的极小分母产生数值爆炸。 */
const MIN_REMAINING_HOURS = 0.25

/** 校验是否为合法选号策略。 */
export function isRoutingStrategy(v: unknown): v is RoutingStrategy {
  return v === 'expiry' || v === 'roundrobin' || v === 'random' || v === 'pace' || v === 'ceiling'
}

/** 清洗 `ceilingPct`（合法范围 1–99 整数，非法值回落默认）。 */
export function sanitizeCeilingPct(v: unknown, fallback = DEFAULT_CEILING_PCT): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  if (v < 1 || v > 99) return fallback
  return Math.round(v)
}

/** 清洗 `paceWindowHours`（合法范围 1–720 小时，非法值回落默认）。 */
export function sanitizePaceWindowHours(v: unknown, fallback = DEFAULT_PACE_WINDOW_HOURS): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  if (v < 1 || v > 720) return fallback
  return Math.round(v)
}

export interface PaceMetrics {
  /** 梯队：0 = 有未过期临期额度，1 = 无临期但有普通额度，2 = 余额为 0。 */
  tier: 0 | 1 | 2
  /** 建议消化速率（积分/小时），越大越紧迫。 */
  pace: number
  /** 参与计算的剩余小时数。 */
  remainingHours: number
  /** 参与计算的待消化积分。 */
  remainingCredits: number
}

/**
 * 计算单账号的 `pace` 消化紧迫度指标（纯函数）。
 */
export function computeAccountPace(
  state: AccountState,
  now: number,
  fallbackWindowHours = DEFAULT_PACE_WINDOW_HOURS,
): PaceMetrics {
  return paceMetrics(state, now, sanitizePaceWindowHours(fallbackWindowHours))
}

function paceMetrics(state: AccountState, now: number, safeWindow: number): PaceMetrics {
  const eff = resolveEffectiveCredits(state, now)
  const expiringCredits = eff.expiring
  const totalCredits = eff.credits
  const earliestExpiry = eff.earliestExpiry

  const hasExpiring = expiringCredits > 0 && earliestExpiry > now
  if (hasExpiring) {
    const remainingHours = Math.max(MIN_REMAINING_HOURS, (earliestExpiry - now) / MS_PER_HOUR)
    return {
      tier: 0,
      pace: expiringCredits / remainingHours,
      remainingHours,
      remainingCredits: expiringCredits,
    }
  }
  if (totalCredits > 0) {
    const remainingHours =
      earliestExpiry > now
        ? Math.max(MIN_REMAINING_HOURS, (earliestExpiry - now) / MS_PER_HOUR)
        : safeWindow
    return {
      tier: 1,
      pace: totalCredits / remainingHours,
      remainingHours,
      remainingCredits: totalCredits,
    }
  }
  return {
    tier: 2,
    pace: 0,
    remainingHours: safeWindow,
    remainingCredits: 0,
  }
}

export interface CeilingMetrics {
  /** 已消耗占比（0–100）。 */
  usedPct: number
  /** 观测到的周期峰值额度。 */
  peakCredits: number
  /** 是否存在有效的消耗基线。 */
  hasBaseline: boolean
}

/**
 * 基于账号余额周期峰值与实时有效余额计算消耗占比（纯函数）。
 *
 * - 优先以 `state.ceilingPeakCredits` 为权威周期峰值（不随 6 条采样窗口滚动失忆）；
 * - 仅在 `ceilingPeakCredits === undefined` 时回退扫描 `samples` 取最大值；
 * - 若尚无下降基线（如新账号首次采样或刚充值）⇒ `usedPct = 0%`，不误伤降级。
 */
export function computeAccountUsedPct(state: AccountState, now?: number): CeilingMetrics {
  const effective = now === undefined ? undefined : resolveEffectiveCredits(state, now)
  const current = effective?.credits ?? (Number.isFinite(state.credits) ? Math.max(0, state.credits) : 0)
  const hasExplicitPeak =
    typeof state.ceilingPeakCredits === 'number' &&
    Number.isFinite(state.ceilingPeakCredits) &&
    state.ceilingPeakCredits >= 0
  let peak = current
  let hasBaselineSource = false
  if (hasExplicitPeak) {
    hasBaselineSource = state.ceilingPeakCredits! > 0
    if (state.ceilingPeakCredits! > peak) peak = state.ceilingPeakCredits!
  } else if (Array.isArray(state.samples)) {
    for (const s of state.samples) {
      if (typeof s?.credits === 'number' && Number.isFinite(s.credits) && s.credits >= 0) {
        hasBaselineSource = true
        if (s.credits > peak) peak = s.credits
      }
    }
  }
  // 尚未落盘的自然到期已从当前余额剔除，峰值也要按同一口径比较。
  if (now !== undefined && effective && effective.expiredUnrefreshed > 0) {
    peak = Math.max(current, round6(peak - expiredPeakDrop(state, now, effective.expiredUnrefreshed)))
  }
  if (peak <= 0) {
    return { usedPct: 0, peakCredits: 0, hasBaseline: false }
  }
  if (!hasBaselineSource && peak === current) {
    return { usedPct: 0, peakCredits: peak, hasBaseline: false }
  }
  const burned = Math.max(0, peak - current)
  // 先乘后除，避免恰好达到 29% 等阈值时被分入较低的水位。
  const usedPct = peak > Number.MAX_VALUE / 100 ? (burned / peak) * 100 : (burned * 100) / peak
  return { usedPct, peakCredits: peak, hasBaseline: true }
}

/** 所有确定性策略共用字典序。排序和只取第一名必须使用相同的量化、轮换及平局规则。 */
interface Rank {
  state: AccountState
  group: number
  priority: number
  lastPicked: number
  credits: number
}

function compareRanks(a: Rank, b: Rank): number {
  if (a.group !== b.group) return a.group - b.group
  if (a.priority !== b.priority) return a.priority - b.priority
  if (a.lastPicked !== b.lastPicked) return a.lastPicked - b.lastPicked
  if (a.credits !== b.credits) return b.credits - a.credits
  return a.state.uid.localeCompare(b.state.uid)
}

function rank(
  state: AccountState,
  lastPicked: number,
  strategy: Exclude<RoutingStrategy, 'random'>,
  now: number,
  windowHours: number,
  limit: number,
  reuse?: Rank,
): Rank {
  let group = 0
  let priority = 0
  let credits = 0
  const eff = resolveEffectiveCredits(state, now)
  if (strategy === 'expiry') {
    const expiring = eff.expiring > 0 && eff.earliestExpiry > now
    group = expiring ? eff.earliestExpiry : Infinity
    if (expiring) priority = -eff.expiring
    else credits = eff.credits
  } else if (strategy === 'pace') {
    const metrics = paceMetrics(state, now, windowHours)
    group = metrics.tier
    priority = -Math.round(metrics.pace * 1_000_000)
  } else if (strategy === 'ceiling') {
    const { usedPct, hasBaseline } = computeAccountUsedPct(state, now)
    const over = hasBaseline && usedPct >= limit
    const balance = eff.credits
    // 空余额排在全部正余额之后。未触顶按 5% 水位桶轮换，触顶后按消耗占比轮换；
    // 全池同水位或均已触顶时保留有效余额作为平局决胜键，避免先打穿残血小号。
    group = (balance <= 0 ? 2 : 0) + (over ? 1 : 0)
    priority = over ? Math.round(usedPct * 1_000_000) : Math.floor(usedPct / 5)
    credits = balance
  }
  if (reuse === undefined) return { state, group, priority, lastPicked, credits }
  reuse.state = state
  reuse.group = group
  reuse.priority = priority
  reuse.lastPicked = lastPicked
  reuse.credits = credits
  return reuse
}

/** 返回完整排名，不改变输入数组。 */
export function rankAccountsByPace(
  pool: readonly AccountState[],
  now: number,
  pickedAt: (uid: string) => number,
  fallbackWindowHours = DEFAULT_PACE_WINDOW_HOURS,
): AccountState[] {
  const hours = sanitizePaceWindowHours(fallbackWindowHours)
  return pool.map((s) => rank(s, pickedAt(s.uid), 'pace', now, hours, 0))
    .sort(compareRanks).map((item) => item.state)
}

export function rankAccountsByCeiling(
  pool: readonly AccountState[],
  pickedAt: (uid: string) => number,
  ceilingPct = DEFAULT_CEILING_PCT,
  now = 0,
): AccountState[] {
  const limit = sanitizeCeilingPct(ceilingPct)
  return pool.map((s) => rank(s, pickedAt(s.uid), 'ceiling', now, 0, limit))
    .sort(compareRanks).map((item) => item.state)
}

/**
 * 单遍筛选最高优先级的候选并取第一名。tier 返回 undefined 表示不可用，数值越小越优先。
 * 确定性策略复用两个比较记录。加权随机仅留同档引用，保持原抽签顺序和一次随机调用。
 */
export function selectScheduledAccount(
  accounts: Iterable<AccountState>,
  options: { strategy: RoutingStrategy; now: number; paceWindowHours?: number; ceilingPct?: number },
  pickedAt: (uid: string) => number,
  tier: (state: AccountState, lastPicked: number) => number | undefined,
): AccountState | undefined {
  const { strategy, now } = options
  const hours = sanitizePaceWindowHours(options.paceWindowHours)
  const limit = sanitizeCeilingPct(options.ceilingPct)
  let bestTier = Infinity
  let best: Rank | undefined
  let scratch: Rank | undefined
  let lottery: AccountState[] | undefined
  let total = 0
  for (const state of accounts) {
    const lastPicked = pickedAt(state.uid)
    const level = tier(state, lastPicked)
    if (level === undefined || level > bestTier) continue
    if (strategy === 'random') {
      lottery ??= []
      if (level < bestTier) {
        lottery.length = 0
        total = 0
      }
      lottery.push(state)
      total += 1 + Math.max(0, resolveEffectiveCredits(state, now).credits) / 100
    } else {
      scratch = rank(state, lastPicked, strategy, now, hours, limit, scratch)
      if (best === undefined || level < bestTier || compareRanks(scratch, best) < 0) {
        const previous = best
        best = scratch
        scratch = previous
      }
    }
    bestTier = level
  }
  if (!lottery) return best?.state
  let roll = Math.random() * total
  for (const state of lottery) {
    roll -= 1 + Math.max(0, resolveEffectiveCredits(state, now).credits) / 100
    if (roll <= 0) return state
  }
  // 浮点累加误差留给最后一个候选。
  return lottery[lottery.length - 1]
}
