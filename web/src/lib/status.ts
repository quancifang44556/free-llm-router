import type { Tone } from '@/components/ui/badge'
import type { Account } from './types'

export type AccountStatus =
  | 'ok'
  | 'cooling'
  | 'credit_exhausted'
  | 'breaker'
  | 'model'
  | 'restricted'
  | 'degraded'
  | 'relogin'
  | 'disabled'

/**
 * 账号状态判定。
 *
 * 注意：**必须与后端 `healthy()` 的维度对齐**，且区分：
 * - `disabled`：用户手动停用；
 * - `relogin`（`needsRelogin`）：凭据过期需重登（纳入异常筛选，重登或导入后自动恢复，不混同于手动停用）；
 * - `credit_exhausted`（`until > now && coolKind === 'hard'`）：当日免费额度耗尽（次日 04:00 恢复）。
 */
export function accountStatus(a: Account, now = Date.now()): AccountStatus {
  if (a.disabled) return 'disabled'
  if (a.needsRelogin) return 'relogin'
  if ((a.restrictedUntil ?? 0) > now) return 'restricted'
  if (a.breakerUntil > now) return 'breaker'
  if ((a.degradeUntil ?? 0) > now) return 'degraded'
  if (a.until > now) return a.coolKind === 'hard' ? 'credit_exhausted' : 'cooling'
  if (a.modelCooldowns?.some((m) => m.until > now)) return 'model'
  return 'ok'
}

export const STATUS_META: Record<AccountStatus, { label: string; tone: Tone }> = {
  ok: { label: '正常', tone: 'success' },
  cooling: { label: '冷却中', tone: 'warning' },
  credit_exhausted: { label: '额度耗尽', tone: 'warning' },
  breaker: { label: '熔断', tone: 'danger' },
  degraded: { label: '降权中', tone: 'warning' },
  model: { label: '模型限流', tone: 'warning' },
  restricted: { label: '上游封号', tone: 'danger' },
  relogin: { label: '需重登', tone: 'warning' },
  disabled: { label: '已停用', tone: 'neutral' },
}

/**
 * 判断账号余额是否为标准 `credit` 积分口径。
 *
 * 排除 `zcode`（token）、`gemini`（percent）、`cline`（usd）及显式非 `credit` 单位，
 * 防止数千万 Token 或百分比/美元混入侧边栏「可用积分」与全局积分池总计。
 */
export function isStandardCreditAccount(
  a: Pick<Account, 'provider' | 'balanceUnit'>,
): boolean {
  if (a.balanceUnit !== undefined) return a.balanceUnit === 'credit'
  return a.provider !== 'zcode' && a.provider !== 'gemini' && a.provider !== 'cline'
}

/**
 * 判断临期临时积分包是否已过期（含后端已完成剔除但尚未刷新清除的 expiredUnrefreshed）。
 */
export function isExpiringAlreadyExpired(
  a: Pick<Account, 'creditsExpiring' | 'creditsEarliestExpiry' | 'expiredUnrefreshed'>,
  now = Date.now(),
): boolean {
  if ((a.expiredUnrefreshed ?? 0) > 0) return true
  const expiring = a.creditsExpiring ?? 0
  const earliest = a.creditsEarliestExpiry ?? 0
  return expiring > 0 && earliest > 0 && earliest <= now
}

/** 超过 366 天（兼容闰年一年期包）到期的资源包视为永久/超长期额度，不纳入临期统计与到期扣减。 */
const PERMANENT_PACKAGE_HORIZON_MS = 366 * 24 * 60 * 60 * 1000

function round6(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

/** 严格对齐后端 `resolveEffectiveCredits` 的纯前端计算（零运行时依赖）。 */
function computeEffectiveCredits(
  a: Pick<Account, 'credits' | 'creditsExpiring' | 'creditsEarliestExpiry' | 'expiryBuckets'>,
  now: number,
): { credits: number; expiring: number } {
  const safeCredits = round6(a.credits)
  const safeExpiring = round6(a.creditsExpiring ?? 0)
  const earliest =
    typeof a.creditsEarliestExpiry === 'number' &&
    Number.isFinite(a.creditsEarliestExpiry) &&
    a.creditsEarliestExpiry > 0
      ? Math.trunc(a.creditsEarliestExpiry)
      : 0

  const validBuckets: Array<{ expiry: number; amount: number }> = []
  if (Array.isArray(a.expiryBuckets)) {
    for (const b of a.expiryBuckets) {
      if (b === null || b === undefined) continue
      if (
        !Number.isFinite(b.expiry) ||
        b.expiry <= 0 ||
        b.expiry - now > PERMANENT_PACKAGE_HORIZON_MS ||
        !Number.isFinite(b.amount) ||
        b.amount <= 0
      ) {
        continue
      }
      validBuckets.push({ expiry: Math.trunc(b.expiry), amount: round6(b.amount) })
    }
  }

  if (validBuckets.length > 0) {
    if (safeExpiring <= 0) {
      return { credits: safeCredits, expiring: 0 }
    }
    let expiredSum = 0
    let hasActive = false
    for (const b of validBuckets) {
      if (b.expiry <= now) expiredSum += b.amount
      else hasActive = true
    }
    const expiredUnrefreshed = Math.min(safeCredits, Math.min(safeExpiring, round6(expiredSum)))
    const credits = Math.max(0, round6(safeCredits - expiredUnrefreshed))
    const expiring = hasActive
      ? Math.min(credits, expiredSum > 0 ? Math.max(0, round6(safeExpiring - expiredSum)) : safeExpiring)
      : 0
    return { credits, expiring }
  }

  if (earliest > 0 && earliest - now > PERMANENT_PACKAGE_HORIZON_MS) {
    return { credits: safeCredits, expiring: 0 }
  }
  if (safeExpiring > 0 && earliest > 0 && earliest <= now) {
    const expiredUnrefreshed = Math.min(safeCredits, safeExpiring)
    return { credits: Math.max(0, round6(safeCredits - expiredUnrefreshed)), expiring: 0 }
  }
  if (safeExpiring === 0 && earliest > 0 && earliest <= now) {
    return { credits: safeCredits, expiring: 0 }
  }
  return { credits: safeCredits, expiring: Math.min(safeCredits, safeExpiring) }
}

/** 实时有效临期积分：与后端 `resolveEffectiveCredits` 100% 同口径。 */
export function effectiveExpiringCredits(
  a: Pick<Account, 'credits' | 'creditsExpiring' | 'creditsEarliestExpiry' | 'expiryBuckets'>,
  now = Date.now(),
): number {
  return computeEffectiveCredits(a, now).expiring
}

/** 实时有效可用积分：与后端 `resolveEffectiveCredits` 100% 同口径。 */
export function effectiveAvailableCredits(
  a: Pick<Account, 'credits' | 'creditsExpiring' | 'creditsEarliestExpiry' | 'expiryBuckets'>,
  now = Date.now(),
): number {
  return computeEffectiveCredits(a, now).credits
}

/**
 * 「还要等多久」：把剩余时长压成一句话，给「恢复（还剩 7 分钟）」用。
 *
 * 注意：本文件会被后端单测在无 `web/node_modules` 环境下直接 import，故**只能有 `import type`**。
 */
export function fmtRemaining(until: number, now = Date.now()): string {
  if (!until || until <= now) return ''
  const totalSec = Math.ceil((until - now) / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const totalMin = Math.ceil(totalSec / 60)
  if (totalMin < 60) return `${totalMin} 分钟`
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}

/**
 * 「什么时候恢复、还剩多久」—— 账号行状态下面那行小字。
 *
 * 按当前状态取各自对应的截止时刻（避免封号 5 分钟却因降权 30 分钟被 Math.max 误报成 30 分钟）。
 */
export function recoveryText(a: Account, s: AccountStatus, now = Date.now()): string {
  const until =
    s === 'restricted'
      ? (a.restrictedUntil ?? 0)
      : s === 'degraded'
        ? (a.degradeUntil ?? 0)
        : s === 'breaker'
          ? Math.max(a.until, a.breakerUntil)
          : s === 'cooling' || s === 'credit_exhausted'
            ? a.until
            : s === 'model'
              ? Math.max(0, ...(a.modelCooldowns ?? []).map((m) => m.until))
              : 0
  if (!(until > now)) return ''
  const left = fmtRemaining(until, now)
  return left === '' ? '' : `恢复（还剩 ${left}）`
}
