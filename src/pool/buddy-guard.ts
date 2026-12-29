/** 国内版会话保护。只保存计数所需的 UID、时间和本地请求编号。 */
export const CHAT_RPM = 6
export const LOGIN_WINDOW_MS = 30 * 60_000
const LOGIN_CONFIRM_AT = 4
const LOGIN_POOL_MAX = 4
const LOGIN_POOL_WINDOW_MS = 60_000

/** 登录和按号管理共用国内版原始 UID 规则。历史别名仅由原管理入口解析。 */
export function validBuddyUid(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export interface LoginAttempt {
  id: string
  startedAt: number
  uid?: string
  force: boolean
  completedAt?: number
  poll?: { id: string; until: number }
}

export interface LoginWarning {
  type: 'buddy_login_busy' | 'buddy_login_confirmation' | 'buddy_login_mismatch' | 'buddy_login_expired'
  message: string
  retryAt?: number
}

export function recentLogins(saved: LoginAttempt[] | undefined, now: number): LoginAttempt[] {
  return saved?.filter((a) => now - (a.completedAt ?? a.startedAt) < LOGIN_WINDOW_MS) ?? []
}

/**
 * 已知目标在发起时就占位，防止两个并发请求同时拿到最后一个名额。
 * 无目标时若已有账号达到提示线，先要求确认，授权完成后再按真实 UID 复核。
 */
export function loginWarning(
  attempts: LoginAttempt[], now: number, uid: string | undefined, force: boolean, completingId?: string,
): LoginWarning | undefined {
  if (completingId === undefined) {
    const starts = attempts.filter((a) => now - a.startedAt < LOGIN_POOL_WINDOW_MS)
    if (starts.length >= LOGIN_POOL_MAX) {
      return {
        type: 'buddy_login_busy',
        message: '国内版最近 60 秒已发起 4 次授权。请暂停批量重登，稍后再试。',
        retryAt: starts[0]!.startedAt + LOGIN_POOL_WINDOW_MS,
      }
    }
  }
  if (force) return undefined
  const history = new Map<string, number[]>()
  for (const a of attempts) {
    if (a.id === completingId || !a.uid || (uid && a.uid !== uid)) continue
    const times = history.get(a.uid) ?? []
    times.push(a.completedAt ?? a.startedAt)
    history.set(a.uid, times)
  }
  for (const times of history.values()) {
    if (times.length < LOGIN_CONFIRM_AT - 1) continue
    times.sort((a, b) => b - a)
    return {
      type: 'buddy_login_confirmation',
      message: '国内版已有账号在 30 分钟内登录或尝试重登至少 3 次。第 4 次可能触发上游限制（11140）。建议暂停重登，确认风险后可仅继续本次授权。',
      retryAt: times[LOGIN_CONFIRM_AT - 2]! + LOGIN_WINDOW_MS,
    }
  }
  return undefined
}
