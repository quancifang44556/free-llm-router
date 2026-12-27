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
  const safeWindow = sanitizePaceWindowHours(fallbackWindowHours, DEFAULT_PACE_WINDOW_HOURS)
  const expiringCredits =
    typeof state.creditsExpiring === 'number' && Number.isFinite(state.creditsExpiring)
      ? Math.max(0, state.creditsExpiring)
      : 0
  const totalCredits =
    typeof state.credits === 'number' && Number.isFinite(state.credits)
      ? Math.max(0, state.credits)
      : 0
  const earliestExpiry =
    typeof state.creditsEarliestExpiry === 'number' && Number.isFinite(state.creditsEarliestExpiry)
      ? state.creditsEarliestExpiry
      : 0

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
 * 基于账号余额采样史与当前余额计算消耗占比（纯函数）。
 *
 * 峰值取 `max(currentCredits, ...samples.credits)`：
 * - 当采样峰值 1000、当前剩余 150 ⇒ `usedPct = 85%`；
 * - 若尚无下降基线（如新账号首次采样或刚充值）⇒ `usedPct = 0%`，不误伤降级。
 */
export function computeAccountUsedPct(state: AccountState): CeilingMetrics {
  const current = typeof state.credits === 'number' && Number.isFinite(state.credits) ? Math.max(0, state.credits) : 0
  const ceilingPeak =
    typeof state.ceilingPeakCredits === 'number' &&
    Number.isFinite(state.ceilingPeakCredits) &&
    state.ceilingPeakCredits > 0
      ? state.ceilingPeakCredits
      : 0
  let peak = Math.max(current, ceilingPeak)
  let hasSample = ceilingPeak > 0
  if (Array.isArray(state.samples)) {
    for (const s of state.samples) {
      if (typeof s?.credits === 'number' && Number.isFinite(s.credits) && s.credits >= 0) {
        hasSample = true
        if (s.credits > peak) peak = s.credits
      }
    }
  }
  if (peak <= 0) {
    return { usedPct: 0, peakCredits: 0, hasBaseline: false }
  }
  if (!hasSample && peak === current) {
    return { usedPct: 0, peakCredits: peak, hasBaseline: false }
  }
  const burned = Math.max(0, peak - current)
  const usedPct = Math.min(100, Math.max(0, (burned / peak) * 100))
  return { usedPct, peakCredits: peak, hasBaseline: true }
}

/**
 * 按 `pace` 策略对候选池排序（不修改入参，返回新数组）。
 *
 * 将速率预量化为微单位整数（`paceMicro = Math.round(pace * 1e6)`）按字典序比较，
 * 严格满足全序传递性，排序结果与入参排列顺序完全无关。
 */
export function rankAccountsByPace(
  pool: readonly AccountState[],
  now: number,
  pickedAt: (uid: string) => number,
  fallbackWindowHours = DEFAULT_PACE_WINDOW_HOURS,
): AccountState[] {
  const scored = pool.map((state) => {
    const metrics = computeAccountPace(state, now, fallbackWindowHours)
    return {
      state,
      tier: metrics.tier,
      paceMicro: Math.round(metrics.pace * 1_000_000),
      lastPicked: pickedAt(state.uid),
    }
  })
  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.paceMicro !== b.paceMicro) return b.paceMicro - a.paceMicro
    if (a.lastPicked !== b.lastPicked) return a.lastPicked - b.lastPicked
    return a.state.uid.localeCompare(b.state.uid)
  })
  return scored.map((x) => x.state)
}

/**
 * 按 `ceiling` 策略对候选池排序（不修改入参，返回新数组）。
 *
 * - 未达消耗上限（`usedPct < ceilingPct`）的账号恒排在已达上限账号之前；
 * - 未达上限梯队内：按 5% 离散水位桶（`Math.floor(usedPct / 5)`）升序优先低水位，
 *   同水位桶内按最久未用轮换、余额多优先、uid 稳定兜底；
 * - 全池均达上限时：兜底按预量化消耗占比（`Math.round(usedPct * 1e6)`）升序（余量最多者优先），
 *   再按最久未用轮换；
 * - 全部比较键均经离散化预处理，严格满足传递性与输入排列无关。
 */
export function rankAccountsByCeiling(
  pool: readonly AccountState[],
  pickedAt: (uid: string) => number,
  ceilingPct = DEFAULT_CEILING_PCT,
): AccountState[] {
  const limit = sanitizeCeilingPct(ceilingPct, DEFAULT_CEILING_PCT)
  const scored = pool.map((state) => {
    const credits = typeof state.credits === 'number' && Number.isFinite(state.credits) ? state.credits : 0
    const metrics = computeAccountUsedPct(state)
    return {
      state,
      // 空余额 / 尚未观测到正余额的号单独归入低优先级组，绝不因「0% 消耗」抢占正余额健康号
      emptyCredits: credits <= 0,
      usedBucket: Math.floor(metrics.usedPct / 5),
      usedMicro: Math.round(metrics.usedPct * 1_000_000),
      overCeiling: metrics.hasBaseline && metrics.usedPct >= limit,
      lastPicked: pickedAt(state.uid),
    }
  })
  scored.sort((a, b) => {
    if (a.emptyCredits !== b.emptyCredits) return a.emptyCredits ? 1 : -1
    if (a.overCeiling !== b.overCeiling) return a.overCeiling ? 1 : -1
    if (a.overCeiling && b.overCeiling) {
      if (a.usedMicro !== b.usedMicro) return a.usedMicro - b.usedMicro
      if (a.lastPicked !== b.lastPicked) return a.lastPicked - b.lastPicked
      return a.state.uid.localeCompare(b.state.uid)
    }
    if (a.usedBucket !== b.usedBucket) return a.usedBucket - b.usedBucket
    if (a.lastPicked !== b.lastPicked) return a.lastPicked - b.lastPicked
    if (a.state.credits !== b.state.credits) return b.state.credits - a.state.credits
    return a.state.uid.localeCompare(b.state.uid)
  })
  return scored.map((x) => x.state)
}
