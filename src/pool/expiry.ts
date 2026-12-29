/**
 * 积分到期桶归一化与实时有效余额解析（纯 Web Standard，零平台依赖）。
 *
 * 用于解决两类真实账本失真：
 * 1. 限时赠送额度（如签到/每日体验/活动包）跨过到期时刻后尚未刷新余额时，
 *    面板与调度器仍将其计入可用余额；
 * 2. 无到期桶明细的存量快照在 `expiring === 0` 且 `earliestExpiry <= now` 时，
 *    不应误扣常规永久积分。
 */

/** 单个到期批次桶（epoch ms 与剩余正额度）。 */
export interface ExpiryBucket {
  /** 到期时间戳（epoch ms，> 0）。 */
  expiry: number
  /** 该到期批次剩余额度（> 0）。 */
  amount: number
}

/** 供应商余额展示与统计口径单位。 */
export type BalanceUnit = 'credit' | 'token' | 'percent' | 'usd'

/** 实时有效余额计算输入。 */
export interface EffectiveCreditsInput {
  credits: number
  creditsExpiring?: number
  creditsEarliestExpiry?: number
  expiryBuckets?: ExpiryBucket[]
}

/** 实时剔除过期未刷新额度后的视图。 */
export interface EffectiveCreditsView {
  /** 实时剔除已过到期时刻但尚未刷新清除的临时额度后的有效总余额（>= 0）。 */
  credits: number
  /** 实时仍未过期的临期额度（>= 0）。 */
  expiring: number
  /** 实时仍未过期的最早到期时刻（无则为 0）。 */
  earliestExpiry: number
  /** 已过到期时刻但尚未被后台刷新清除的过期临时额度（>= 0）。 */
  expiredUnrefreshed: number
  /** 过滤掉 expiry <= now 后的剩余有效到期桶（按 expiry 升序）。 */
  activeBuckets: ExpiryBucket[]
}

/** 到期桶保留上限（防止单账号写入过多碎片桶导致 SQLite 体积膨胀）。 */
const MAX_EXPIRY_BUCKETS = 8

/** 超过 366 天（兼容闰年一年期包）到期的资源包视为永久/超长期额度（如腾讯 10 年期 2035 年包），不纳入临期到期桶。 */
export const PERMANENT_PACKAGE_HORIZON_MS = 366 * 24 * 60 * 60 * 1000

/** 保留 6 位小数，并将非有限数/负值/负零统一归一为 0。 */
function round6(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

/**
 * 归一化余额单位：显式合法值优先，否则按供应商默认口径推断。
 */
export function normalizeBalanceUnit(unit: unknown, provider?: string): BalanceUnit {
  if (unit === 'credit' || unit === 'token' || unit === 'percent' || unit === 'usd') {
    return unit
  }
  if (provider === 'zcode') return 'token'
  if (provider === 'gemini') return 'percent'
  if (provider === 'cline') return 'usd'
  return 'credit'
}

/**
 * 从资源包列表中提取仍未过期的临期到期桶（按 `expiry` 升序合并，最多保留 8 桶）。
 *
 * - 始终忽略已过期（`expiry <= now`）、非正额度及超过 366 天（永久/超长期）的包；
 * - 当 `options?.capToExpiring === true` 时：
 *   - 若 `fallbackExpiring <= 0`，直接返回空数组；
 *   - 若 `fallbackExpiring > 0`，按到期升序累计截取，总额封顶为 `fallbackExpiring`，
 *     精准剔除超出供应商临期窗口的长期包（如国际版 WorkBuddy 80 天包）。
 * - 若 `packages` 未产出任何有效桶：
 *   - 当 `fallbackExpiring > 0 && now < fallbackEarliestExpiry <= now + 366d` 时回退为单桶；
 *   - 其他情况返回空数组。
 */
export function extractExpiryBuckets(
  packages: ReadonlyArray<{ amount: number; expiry: number }> | undefined,
  fallbackExpiring: number,
  fallbackEarliestExpiry: number,
  now: number,
  options?: { capToExpiring?: boolean },
): ExpiryBucket[] {
  const safeFallbackExpiring = round6(fallbackExpiring)
  if (options?.capToExpiring === true && safeFallbackExpiring <= 0) {
    return []
  }

  const merged = new Map<number, number>()
  if (Array.isArray(packages)) {
    for (const pkg of packages) {
      if (pkg === null || pkg === undefined) continue
      const expiry = pkg.expiry
      const amount = pkg.amount
      if (!Number.isFinite(expiry) || expiry <= now) continue
      if (expiry - now > PERMANENT_PACKAGE_HORIZON_MS) continue
      if (!Number.isFinite(amount) || amount <= 0) continue
      const key = Math.trunc(expiry)
      merged.set(key, (merged.get(key) ?? 0) + amount)
    }
  }

  if (merged.size > 0) {
    let sorted = [...merged.entries()]
      .map(([expiry, amount]) => ({ expiry, amount: round6(amount) }))
      .filter((b) => b.amount > 0)
      .sort((a, b) => a.expiry - b.expiry)

    if (options?.capToExpiring === true && safeFallbackExpiring > 0) {
      let rem = safeFallbackExpiring
      const capped: ExpiryBucket[] = []
      for (const bucket of sorted) {
        if (rem <= 0) break
        const take = round6(Math.min(bucket.amount, rem))
        if (take > 0) {
          capped.push({ expiry: bucket.expiry, amount: take })
          rem = round6(rem - take)
        }
      }
      sorted = capped
    }

    if (sorted.length <= MAX_EXPIRY_BUCKETS) {
      return sorted
    }
    // 超出上限时保留前 7 桶，把第 8 桶及之后合并至最晚到期时刻（保守策略：绝不提前误扣未过期桶）。
    const head = sorted.slice(0, MAX_EXPIRY_BUCKETS - 1)
    const tail = sorted.slice(MAX_EXPIRY_BUCKETS - 1)
    const mergedTailAmount = round6(tail.reduce((sum, b) => sum + b.amount, 0))
    head.push({
      expiry: tail[tail.length - 1]!.expiry,
      amount: mergedTailAmount,
    })
    return head
  }

  const safeFallbackExpiry =
    Number.isFinite(fallbackEarliestExpiry) && fallbackEarliestExpiry > 0
      ? Math.trunc(fallbackEarliestExpiry)
      : 0
  if (safeFallbackExpiry > 0 && safeFallbackExpiry <= now) {
    return []
  }
  if (safeFallbackExpiry > 0 && safeFallbackExpiry - now > PERMANENT_PACKAGE_HORIZON_MS) {
    return []
  }
  if (safeFallbackExpiring > 0 && safeFallbackExpiry > now) {
    return [{ expiry: safeFallbackExpiry, amount: safeFallbackExpiring }]
  }
  return []
}

/**
 * 实时计算剔除已过期但尚未刷新清除的临时额度后的有效余额视图。
 */
export function resolveEffectiveCredits(
  input: EffectiveCreditsInput,
  now: number,
): EffectiveCreditsView {
  const safeCredits = round6(input.credits)
  const safeExpiring = round6(input.creditsExpiring ?? 0)
  const earliest =
    typeof input.creditsEarliestExpiry === 'number' &&
    Number.isFinite(input.creditsEarliestExpiry) &&
    input.creditsEarliestExpiry > 0
      ? Math.trunc(input.creditsEarliestExpiry)
      : 0

  const validInputBuckets: ExpiryBucket[] = []
  if (Array.isArray(input.expiryBuckets)) {
    for (const bucket of input.expiryBuckets) {
      if (bucket === null || bucket === undefined) continue
      if (
        !Number.isFinite(bucket.expiry) ||
        bucket.expiry <= 0 ||
        bucket.expiry - now > PERMANENT_PACKAGE_HORIZON_MS ||
        !Number.isFinite(bucket.amount) ||
        bucket.amount <= 0
      ) {
        continue
      }
      validInputBuckets.push({
        expiry: Math.trunc(bucket.expiry),
        amount: round6(bucket.amount),
      })
    }
  }

  if (validInputBuckets.length > 0) {
    // 若当前账户已无临期额度（safeExpiring === 0），残留旧桶仅视为历史脏数据，绝不误扣永久余额。
    if (safeExpiring <= 0) {
      return {
        credits: safeCredits,
        expiring: 0,
        earliestExpiry: 0,
        expiredUnrefreshed: 0,
        activeBuckets: [],
      }
    }

    let expiredSum = 0
    const activeBuckets: ExpiryBucket[] = []
    for (const bucket of validInputBuckets) {
      if (bucket.expiry <= now) {
        expiredSum += bucket.amount
      } else {
        activeBuckets.push(bucket)
      }
    }
    activeBuckets.sort((a, b) => a.expiry - b.expiry)

    const expiredUnrefreshed = Math.min(safeCredits, Math.min(safeExpiring, round6(expiredSum)))
    const credits = Math.max(0, round6(safeCredits - expiredUnrefreshed))

    const expiring =
      activeBuckets.length > 0
        ? Math.min(credits, expiredSum > 0 ? Math.max(0, round6(safeExpiring - expiredSum)) : safeExpiring)
        : 0

    return {
      credits,
      expiring,
      earliestExpiry: expiring > 0 ? (activeBuckets[0]?.expiry ?? 0) : 0,
      expiredUnrefreshed,
      activeBuckets: expiring > 0 ? activeBuckets : [],
    }
  }

  // 无 expiryBuckets 时兼容存量快照：超过 366 天的远期/永久包绝不视为临期，也不误扣
  if (earliest > 0 && earliest - now > PERMANENT_PACKAGE_HORIZON_MS) {
    return {
      credits: safeCredits,
      expiring: 0,
      earliestExpiry: 0,
      expiredUnrefreshed: 0,
      activeBuckets: [],
    }
  }
  if (safeExpiring > 0 && earliest > 0 && earliest <= now) {
    const expiredUnrefreshed = Math.min(safeCredits, safeExpiring)
    return {
      credits: Math.max(0, round6(safeCredits - expiredUnrefreshed)),
      expiring: 0,
      earliestExpiry: 0,
      expiredUnrefreshed,
      activeBuckets: [],
    }
  }

  if (safeExpiring === 0 && earliest > 0 && earliest <= now) {
    // 绝不扣减永久/常规 credits，只清空已过期的 earliestExpiry 指针
    return {
      credits: safeCredits,
      expiring: 0,
      earliestExpiry: 0,
      expiredUnrefreshed: 0,
      activeBuckets: [],
    }
  }

  return {
    credits: safeCredits,
    expiring: Math.min(safeCredits, safeExpiring),
    earliestExpiry: earliest,
    expiredUnrefreshed: 0,
    activeBuckets: [],
  }
}
