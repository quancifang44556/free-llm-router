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

/** 舍入差可能耗尽首批，因此单独保存其原始到期时刻。 */
export interface ExpiryDetails {
  expiryBuckets: ExpiryBucket[]
  expiryRounding?: ExpiryBucket
}

export function normalizeExpiryRounding(raw: unknown): ExpiryBucket | undefined {
  const r = raw as ExpiryBucket | undefined
  if (!r || !Number.isSafeInteger(r.expiry) || r.expiry <= 0 ||
      !Number.isFinite(r.amount) || r.amount > 0.05 || !round6(r.amount)) return undefined
  return { expiry: r.expiry, amount: round6(r.amount) }
}

/** 供应商余额展示与统计口径单位。 */
export type BalanceUnit = 'credit' | 'token' | 'percent' | 'usd'

/** 实时有效余额计算输入。 */
export interface EffectiveCreditsInput {
  credits: number
  /** 兼容历史记录中与当前到期桶对应的可信余额。 */
  settledCredits?: number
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

/** 全量限时包桶保留上限（用于按天过期日历展示，独立于 7 天临期调度桶）。 */
export const MAX_TIMED_BUCKETS = 90

/** 超过 366 天（兼容闰年一年期包）到期的资源包视为永久/超长期额度（如腾讯 10 年期 2035 年包），不纳入临期到期桶。 */
export const PERMANENT_PACKAGE_HORIZON_MS = 366 * 24 * 60 * 60 * 1000

/** 保留 6 位小数，并将非有限数/负值/负零统一归一为 0。 */
export function round6(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  // 大数已没有微单位精度，继续放大反而可能溢出。
  if (value >= Number.MAX_SAFE_INTEGER / 1_000_000) return value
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

/** 峰值只扣当时已有且本次确实到期的部分。旧版峰值没有批次记录，沿用合计估算。 */
export function expiredPeakDrop(
  input: EffectiveCreditsInput & { ceilingPeakExpiryBuckets?: ExpiryBucket[] },
  now: number,
  expired: number,
): number {
  if (!input.ceilingPeakExpiryBuckets) return expired
  let total = 0
  for (const held of input.ceilingPeakExpiryBuckets) {
    if (held.expiry > now) continue
    const due = input.expiryBuckets?.length
      ? input.expiryBuckets.find(b => b.expiry === held.expiry)?.amount ?? 0
      : input.creditsEarliestExpiry === held.expiry ? expired : 0
    total += Math.min(held.amount, due)
  }
  return Math.min(expired, round6(total))
}

const EXPIRING_WINDOW_MS = 7 * 86_400_000

export function hasCodeArtsDetails(
  packages: readonly (ExpiryBucket & { name?: string })[] | undefined, earliest: number, now: number,
): boolean {
  return !!packages?.some(p => p?.name !== '总积分包' && Number.isFinite(p?.amount) && p.amount >= 0 &&
    Math.trunc(p.expiry) >= earliest && Math.trunc(p.expiry) > now && Math.trunc(p.expiry) <= now + EXPIRING_WINDOW_MS)
}

/** CodeArts 与国内、国际版 WorkBuddy 从观测时刻起算七天。其他渠道按各自的限时包合计封顶。 */
function usesSevenDayWindow(provider?: string): boolean {
  return provider === 'codearts' || provider === 'buddy' || provider === 'workbuddy' || provider === 'buddy-global'
}

function hasTraeUndated(provider: string | undefined, packages: readonly ExpiryBucket[] | undefined): boolean {
  return (provider === 'trae' || provider === 'trae-v5') &&
    !!packages?.some(p => p?.expiry === 0 && p.amount > 0 && Number.isFinite(p.amount))
}

export function normalizeRefreshPackages(
  packages: readonly (ExpiryBucket & { name?: string })[] | undefined,
  earliestExpiry: number,
  expiring: number,
  now: number,
  provider?: string,
): readonly ExpiryBucket[] | undefined {
  return packages && normalizePackageDetails(packages, earliestExpiry, expiring, now, provider).expiryBuckets
}

/** 汇总包只提供上限。保留统计窗口内的真实子包，仅把未解释的临期差额归到首批。 */
function normalizePackageDetails(
  packages: readonly (ExpiryBucket & { name?: string })[] | undefined,
  earliestExpiry: number, expiring: number, now: number, provider?: string,
): ExpiryDetails {
  if (!packages?.length) return { expiryBuckets: [] }
  const total = packages.find(p => p?.name === '总积分包')
  // 全限时包渠道的合计也含超长期包。先分摊，再由建桶时的 366 天上限剔除，避免把它们补给首批。
  const end = usesSevenDayWindow(provider) ? Math.trunc(now) + EXPIRING_WINDOW_MS : Infinity
  if (earliestExpiry > end) return { expiryBuckets: [] }
  const undated = hasTraeUndated(provider, packages)
  if (!(earliestExpiry > 0) || (!(expiring > 0) && !undated)) {
    return { expiryBuckets: packages.filter(p => p?.name !== '总积分包' && Math.trunc(p?.expiry) <= end) }
  }
  const target = round6(Math.min(expiring, total?.amount ?? expiring))
  const grouped = new Map<number, number>()
  // 这些渠道保留原始子包精度，每次刷新仅将剩余总额舍入到两位。
  const raw: ExpiryBucket[] | undefined =
    provider === 'trae' || provider === 'trae-v5' || provider === 'lobsterai' ? [] : undefined
  let exhaustedFirst = false
  let subCent = false
  let dated = 0
  let permanent = 0
  for (const p of packages) {
    if (p?.name === '总积分包' || !Number.isFinite(p?.amount) || !Number.isFinite(p.expiry)) continue
    const expiry = Math.trunc(p.expiry)
    if ((expiry < earliestExpiry && !(undated && expiry === 0)) || expiry > end) continue
    if (expiry === earliestExpiry && p.amount === 0) exhaustedFirst = true
    if (p.amount <= 0) continue
    if (raw) {
      raw.push(p)
      if (Math.round(p.amount * 100) / 100 !== p.amount) subCent = true
    }
    if (expiry === 0) {
      permanent += p.amount
      continue
    }
    dated += p.amount
    grouped.set(expiry, (grouped.get(expiry) ?? 0) + p.amount)
  }
  const roundedTotal = Math.round(dated * 100) / 100
  const roundSuffix = subCent && roundedTotal === target
  // 后续包已覆盖合计却缺失首批时，以明确的首批日期为准。零额首包是已耗尽的证据。
  if (!exhaustedFirst && !grouped.has(earliestExpiry) && (round6(dated) >= target || roundSuffix)) {
    return { expiryBuckets: [{ expiry: earliestExpiry, amount: target }] }
  }
  const ordered = [...grouped].sort(([a], [b]) => a - b)
  const buckets: ExpiryBucket[] = []
  // 相邻两次剩余额之差才是到期量。
  if (raw && roundSuffix) {
    // 无日期包始终留在总余额内。单独舍入的临期合计可能比实际降幅多或少一分。
    let suffix = permanent
    let later = Math.round(permanent * 100)
    for (let i = ordered.length - 1; i >= 0; i--) {
      const [expiry, value] = ordered[i]!
      suffix += value
      let cents = suffix * 100
      // 加法顺序可能影响半分边界。浮点误差界只决定是否按上游原顺序复算，不参与金额舍入。
      const error = cents * (raw.length + 2) * Number.EPSILON
      if (Math.round(cents - error) !== Math.round(cents + error)) {
        cents = raw.reduce((sum, p) => p.expiry === 0 || p.expiry >= expiry ? sum + p.amount : sum, 0) * 100
      }
      const remaining = Math.round(cents)
      const amount = (remaining - later) / 100
      if (amount > 0) buckets.push({ expiry, amount })
      later = remaining
    }
    return { expiryBuckets: buckets.reverse() }
  }
  // CodeArts 子包逐笔舍入，合计独立舍入。小额超差由首批承担，大额冲突仍按到期顺序封顶。
  const excess = round6(round6(dated) - target)
  const head = ordered[0]
  let expiryRounding: ExpiryBucket | undefined
  if ((provider === 'codearts' || total) && head && head[1] >= excess &&
      excess > 0 && excess <= Math.min(0.05, 0.01 * ordered.length)) {
    if (provider === 'codearts') expiryRounding = { expiry: head[0], amount: excess }
    head[1] = round6(head[1] - excess)
  }
  let left = target
  let sum = 0
  for (const [expiry, value] of ordered) {
    sum += value
    const rest = round6(target - round6(sum))
    const amount = round6(left - rest)
    if (amount > 0) buckets.push({ expiry, amount })
    left = rest
    if (!left) break
  }
  if (left > 0) {
    const first = buckets[0]
    // 零额首包不能因舍入尾差重新产生余额。
    if (first && (first.expiry === earliestExpiry || (exhaustedFirst && roundedTotal === target))) {
      first.amount = round6(first.amount + left)
    } else {
      buckets.unshift({ expiry: earliestExpiry, amount: left })
    }
  }
  return { expiryBuckets: buckets, expiryRounding }
}

/** 仅在无扣费日志的跨期刷新中使用。先扣除存活子包可证实的消耗，再用前后两次舍入差的较大值封顶。 */
export function codeArtsExpiryAdjustment(
  before: ExpiryDetails, after: ExpiryDetails, from: number, now: number,
  drop: number, expired: number, credits: number,
): { expiry: number; expired: number } | undefined {
  const prev = before.expiryRounding
  const next = after.expiryRounding
  const due = (b: ExpiryBucket) => b.expiry > from && b.expiry <= now
  const crossed = prev && due(prev) ? prev : undefined
  const first = crossed ?? before.expiryBuckets.find(due)
  if (!first || drop <= 0) return
  const cap = Math.max(crossed?.amount ?? 0, next && next.expiry > now ? next.amount : 0)
  if (!cap) return
  let surviving = 0, reported = 0
  for (const b of before.expiryBuckets) {
    if (b.expiry <= now) continue
    surviving += b.amount
    reported += after.expiryBuckets.find(p => p.expiry === b.expiry)?.amount ?? 0
    // 还原本次未削减的申报额，即使该日期已无正额桶。
    if (next?.expiry === b.expiry) reported += next.amount
  }
  const confirmedBurn = round6(surviving - reported - (credits === 0 ? crossed?.amount ?? 0 : 0))
  const natural = Math.min(round6(drop - confirmedBurn), round6(expired + cap))
  return { expiry: first.expiry, expired: natural }
}

/** 仅结算从本轮最早到期时刻到写入时刻的额度，忽略供应商附带的历史展示项。 */
export function expiredRefreshAmount(
  packages: readonly ExpiryBucket[] | undefined,
  expiring: number,
  earliestExpiry: number,
  now: number,
  provider?: string,
): number {
  if (!(earliestExpiry > 0 && earliestExpiry <= now)) return 0
  const buckets = normalizeRefreshPackages(packages, earliestExpiry, expiring, now, provider)
  if (!buckets?.length) return hasTraeUndated(provider, packages) ? 0 : expiring
  let expired = 0
  for (const pkg of buckets) {
    if (!Number.isFinite(pkg?.expiry)) continue
    const expiry = Math.trunc(pkg.expiry)
    if (expiry < earliestExpiry || expiry > now || !Number.isFinite(pkg.amount) || pkg.amount <= 0) continue
    // 正额明细可能小于一个微积分，先求和再舍入，不能把它误判为没有明细。
    expired += pkg.amount
  }
  return round6(expiring > 0 && !hasTraeUndated(provider, packages) ? Math.min(expiring, expired) : expired)
}

/**
 * 从资源包列表中提取仍未过期的临期到期桶（按 `expiry` 升序合并，最多保留 8 桶）。
 *
 * - 始终忽略已过期（`expiry <= now`）、非正额度及超过 366 天（永久/超长期）的包；
 * - 当 `options?.capToExpiring === true` 时：
 *   - TRAE 同时含无日期包时，以总余额的实际降幅为准；
 *   - 其他情形若 `fallbackExpiring <= 0`，直接返回空数组；
 *   - 若 `fallbackExpiring > 0`，按到期升序累计截取，总额封顶为 `fallbackExpiring`，
 *     精准剔除超出供应商临期窗口的长期包（如国际版 WorkBuddy 80 天包）。
 * - 只有缺失明细且首批时间在供应商窗口内时，才用临期合计补单桶。
 */
export function extractExpiryBuckets(
  packages: ReadonlyArray<{ amount: number; expiry: number }> | undefined,
  fallbackExpiring: number,
  fallbackEarliestExpiry: number,
  now: number,
  options?: { capToExpiring?: boolean; provider?: string },
): ExpiryBucket[] {
  return extractExpiryDetails(packages, fallbackExpiring, fallbackEarliestExpiry, now, options).expiryBuckets
}

export function extractExpiryDetails(
  packages: readonly (ExpiryBucket & { name?: string })[] | undefined,
  fallbackExpiring: number, fallbackEarliestExpiry: number, now: number,
  options?: { capToExpiring?: boolean; provider?: string },
): ExpiryDetails {
  const safeFallbackExpiring = round6(fallbackExpiring)
  const byTotal = fallbackEarliestExpiry > 0 && hasTraeUndated(options?.provider, packages)
  if (!byTotal && options?.capToExpiring === true && safeFallbackExpiring <= 0) {
    return { expiryBuckets: [] }
  }

  const safeFallbackExpiry = Number.isFinite(fallbackEarliestExpiry) ? Math.trunc(fallbackEarliestExpiry) : 0
  const horizon = usesSevenDayWindow(options?.provider) ? EXPIRING_WINDOW_MS : PERMANENT_PACKAGE_HORIZON_MS
  if (safeFallbackExpiry - now > horizon) return { expiryBuckets: [] }
  const { expiryBuckets: normalized, expiryRounding: rounding } =
    normalizePackageDetails(packages, safeFallbackExpiry, safeFallbackExpiring, now, options?.provider)
  const expiryRounding = rounding && rounding.expiry > now ? rounding : undefined
  const merged = new Map<number, number>()
  if (Array.isArray(normalized)) {
    for (const pkg of normalized) {
      if (pkg === null || pkg === undefined || !Number.isFinite(pkg.expiry)) continue
      const expiry = Math.trunc(pkg.expiry)
      const amount = pkg.amount
      if (expiry <= now || expiry < safeFallbackExpiry) continue
      if (expiry - now > horizon) continue
      if (!Number.isFinite(amount) || amount <= 0) continue
      merged.set(expiry, (merged.get(expiry) ?? 0) + amount)
    }
  }

  if (merged.size > 0) {
    let sorted: ExpiryBucket[] = [...merged.entries()]
      .map(([expiry, amount]) => ({ expiry, amount: round6(amount) }))
      .filter((b) => b.amount > 0)
      .sort((a, b) => a.expiry - b.expiry)

    if (!byTotal && options?.capToExpiring === true && safeFallbackExpiring > 0) {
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
      return { expiryBuckets: sorted, expiryRounding }
    }
    // 超出上限时保留前 7 桶，把第 8 桶及之后合并至最晚到期时刻（保守策略：绝不提前误扣未过期桶）。
    const head = sorted.slice(0, MAX_EXPIRY_BUCKETS - 1)
    const tail = sorted.slice(MAX_EXPIRY_BUCKETS - 1)
    const mergedTailAmount = round6(tail.reduce((sum, b) => sum + b.amount, 0))
    head.push({
      expiry: tail[tail.length - 1]!.expiry,
      amount: mergedTailAmount,
    })
    return { expiryBuckets: head, expiryRounding }
  }

  if (!byTotal && !normalized?.length && safeFallbackExpiring > 0 && safeFallbackExpiry > now) {
    return { expiryBuckets: [{ expiry: safeFallbackExpiry, amount: safeFallbackExpiring }] }
  }
  return { expiryBuckets: [], expiryRounding }
}

/**
 * 从原始资源包提取全部未过期的限时包到期桶（8~366 天同样保留，独立于 7 天 `expiryBuckets` 调度口径）。
 * - 忽略 `'总积分包'` 汇总行、已过期、非正额与 >366 天永久/超长期包；
 * - 若 `packages` 缺失或未提取出有效桶，则回退过滤 `fallbackBuckets` 中未过期且 <=366 天的桶。
 */
export function extractTimedBuckets(
  packages: readonly (ExpiryBucket & { name?: string })[] | undefined,
  fallbackBuckets: readonly ExpiryBucket[] | undefined,
  now: number,
): ExpiryBucket[] {
  const merged = new Map<number, number>()
  const collect = (list: readonly (ExpiryBucket & { name?: string })[] | undefined): void => {
    if (!Array.isArray(list)) return
    for (const pkg of list) {
      if (!pkg || pkg.name === '总积分包') continue
      if (!Number.isFinite(pkg.expiry) || !Number.isFinite(pkg.amount)) continue
      const expiry = Math.trunc(pkg.expiry)
      if (expiry <= now || expiry - now > PERMANENT_PACKAGE_HORIZON_MS || pkg.amount <= 0) continue
      merged.set(expiry, (merged.get(expiry) ?? 0) + pkg.amount)
    }
  }
  collect(packages)
  if (merged.size === 0) collect(fallbackBuckets)
  if (merged.size === 0) return []

  const sorted: ExpiryBucket[] = [...merged.entries()]
    .map(([expiry, amount]) => ({ expiry, amount: round6(amount) }))
    .filter((b) => b.amount > 0)
    .sort((a, b) => a.expiry - b.expiry)

  if (sorted.length <= MAX_TIMED_BUCKETS) return sorted
  // 若超过 90 个精确时间戳桶，先按 UTC+8 自然日归并同日批次，避免近期到期桶被尾合并推迟
  const CST_OFFSET_MS = 8 * 3_600_000
  const byDay = new Map<string, { expiry: number; amount: number }>()
  for (const b of sorted) {
    const day = new Date(b.expiry + CST_OFFSET_MS).toISOString().slice(0, 10)
    const prev = byDay.get(day)
    if (prev) {
      prev.amount = round6(prev.amount + b.amount)
      if (b.expiry < prev.expiry) prev.expiry = b.expiry
    } else {
      byDay.set(day, { expiry: b.expiry, amount: b.amount })
    }
  }
  const daySorted = [...byDay.values()].sort((a, b) => a.expiry - b.expiry)
  if (daySorted.length <= MAX_TIMED_BUCKETS) return daySorted
  const head = daySorted.slice(0, MAX_TIMED_BUCKETS - 1)
  const tail = daySorted.slice(MAX_TIMED_BUCKETS - 1)
  const mergedTailAmount = round6(tail.reduce((sum, b) => sum + b.amount, 0))
  head.push({ expiry: tail[tail.length - 1]!.expiry, amount: mergedTailAmount })
  return head
}

/** 按到期时刻升序过滤已过期/超 366 天项并依次扣减消耗积分 `cost`。 */
export function consumeTimedBuckets(
  buckets: readonly ExpiryBucket[] | undefined,
  cost: number,
  now: number,
): ExpiryBucket[] {
  if (!Array.isArray(buckets) || buckets.length === 0) return []
  const valid = buckets
    .filter((b) => b && Number.isFinite(b.expiry) && Number.isFinite(b.amount))
    .map((b) => ({ expiry: Math.trunc(b.expiry), amount: round6(b.amount) }))
    .filter((b) => b.expiry > now && b.expiry - now <= PERMANENT_PACKAGE_HORIZON_MS && b.amount > 0)
    .sort((a, b) => a.expiry - b.expiry)

  let remaining = round6(cost)
  if (remaining <= 0) return valid
  const next: ExpiryBucket[] = []
  for (const b of valid) {
    if (remaining > 0) {
      const take = Math.min(b.amount, remaining)
      const left = round6(b.amount - take)
      remaining = round6(remaining - take)
      if (left > 0) next.push({ expiry: b.expiry, amount: left })
    } else {
      next.push(b)
    }
  }
  return next
}

/** 风控、调度与扣费始终使用和临期桶配套的可信余额。 */
export function resolveEffectiveCredits(
  input: EffectiveCreditsInput,
  now: number,
): EffectiveCreditsView {
  const safeCredits = round6(input.settledCredits ?? input.credits)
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
        Math.trunc(bucket.expiry) <= 0 ||
        Math.trunc(bucket.expiry) - now > PERMANENT_PACKAGE_HORIZON_MS ||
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
