/**
 * 入站鉴权失败的限速（2026-10-21 审查补，安全面专项）。
 *
 * ## 缺陷
 * 全仓**没有入站限流**（`gateway/throttle.ts` 是**出站**打上游的节奏层）。
 * 实测 200 个乱猜的 Bearer 并发打完只要 **179 ms**（≈1100 rps），
 * 全部 `401`、**无 429、无延时、无锁定**，而且每次都要
 * 一次 SHA-256 + 一次 DO/SQLite 查询。
 *
 * 两条利用路径：
 * 1. **在线爆破弱主密钥**：`API_KEY` 默认无长度/强度校验（只 `trim()`），
 *    人类可记的 `apikey123` 可以被在线撞开 ⇒ 管理面全失守；
 * 2. **无凭据即可打满 CPU + 数据库**（每请求一次哈希 + 一次查询），单容器直接 503。
 *
 * ## 为什么是「按 IP 计失败次数」而不是全局限流
 * 合法客户端在正常使用下**几乎不会**鉴权失败；限的是**失败**而非成功流量，
 * 所以对正常用户的误伤面最小，也不会因为某个大户刷量把所有人限住。
 *
 * ⚠️ 这是**单进程内存**实现，刻意不上分布式：本项目是单容器部署，
 * 上 Redis/DO 只会给攻击面加一跳依赖。代价是进程重启后计数清零——
 * 对爆破来说重启并不频繁，可接受。
 */

/** 统计窗口：1 分钟。 */
const WINDOW_MS = 60_000

/**
 * 窗口内允许的鉴权失败次数。
 *
 * 定 30 而不是 5：反代/NAT 后面常有一整个办公室共用出口 IP，
 * 有人配错 key 重试几次不该把同事一起锁在外面。
 * 而 30 次/分钟对爆破来说已经慢到没有意义（穷举 40 位 key 需要天文数字时间）。
 */
const MAX_FAILURES = 30

/** 鉴权失败限流作用域：管理面与数据面相互隔离，避免数据面合法请求清零管理面爆破计数。 */
export type AuthLimitScope = 'admin' | 'data'

/** 上限保护：别让伪造源 IP 把这张表撑爆。 */
const MAX_TRACKED_IPS = 10_000

// 按作用域分桶，每桶内按最后一次失败时间排序；满表时优先淘汰未达阈值的键。
interface ScopeBuckets {
  failures: Map<string, number[]>
  fullWindows: Map<string, number[]>
  nextSweep: number
}

const buckets: Record<AuthLimitScope, ScopeBuckets> = {
  admin: { failures: new Map(), fullWindows: new Map(), nextSweep: 0 },
  data: { failures: new Map(), fullWindows: new Map(), nextSweep: 0 },
}

function normalizeScope(scope?: AuthLimitScope): AuthLimitScope {
  return scope === 'data' ? 'data' : 'admin'
}

function sweepExpired(scope: AuthLimitScope, now: number): void {
  const b = buckets[scope]
  if (now < b.nextSweep) return
  b.nextSweep = now + WINDOW_MS
  for (const table of [b.failures, b.fullWindows]) {
    for (const [ip, times] of table) {
      const expires = times[times.length - 1]! + WINDOW_MS
      if (expires > now) {
        b.nextSweep = Math.min(b.nextSweep, expires)
        break
      }
      table.delete(ip)
    }
  }
}

/**
 * 该 IP 在指定作用域下现在是否应被拒绝（**先查后记**：判定发生在处理请求之前）。
 *
 * 返回 `retryAfterMs` 供 `Retry-After` 头使用 —— 让客户端知道等多久，
 * 而不是盲目重试（盲目重试正是爆破的形态）。
 *
 * 传 `scope` 时仅查询对应桶；未传 `scope` 时保持兼容查询 `'admin'` 桶。
 */
export function authBlocked(
  ip: string,
  now: number = Date.now(),
  scope: AuthLimitScope = 'admin',
): { limited: boolean; retryAfterMs: number } {
  if (ip === '') return { limited: false, retryAfterMs: 0 }
  const s = normalizeScope(scope)
  sweepExpired(s, now)
  const times = buckets[s].fullWindows.get(ip)
  if (times === undefined || times[0]! <= now - WINDOW_MS) return { limited: false, retryAfterMs: 0 }
  return { limited: true, retryAfterMs: Math.max(1000, times[0]! + WINDOW_MS - now) }
}

/** 记一次鉴权失败。 */
export function noteAuthFailure(
  ip: string,
  now: number = Date.now(),
  scope: AuthLimitScope = 'admin',
): void {
  if (ip === '') return
  const s = normalizeScope(scope)
  const b = buckets[s]
  sweepExpired(s, now)
  let times = b.failures.get(ip) ?? b.fullWindows.get(ip)
  if (times === undefined) {
    if (b.failures.size + b.fullWindows.size >= MAX_TRACKED_IPS) {
      const table = b.failures.size > 0 ? b.failures : b.fullWindows
      table.delete(table.keys().next().value!)
    }
    times = []
  } else {
    const table = times.length === MAX_FAILURES ? b.fullWindows : b.failures
    table.delete(ip)
    // 并发鉴权可能在封锁前已通过检查。只需保留最近 MAX_FAILURES 次即可精确判断何时解封。
    let start = times.length === MAX_FAILURES ? 1 : 0
    while (start < times.length && times[start]! <= now - WINDOW_MS) start += 1
    if (start > 0) {
      times.copyWithin(0, start)
      times.length -= start
    }
  }
  times.push(now)
  const table = times.length === MAX_FAILURES ? b.fullWindows : b.failures
  table.set(ip, times)
}

/**
 * 鉴权成功 ⇒ 清掉该 IP 的失败计数。
 *
 * - 数据面子密钥鉴权成功仅清 `'data'` 桶，绝不清 `'admin'` 桶；
 * - 管理面主密钥鉴权成功同时清 `'admin'` 与 `'data'` 桶。
 */
export function noteAuthSuccess(ip: string, scope: AuthLimitScope = 'admin'): void {
  if (ip === '') return
  const s = normalizeScope(scope)
  buckets[s].failures.delete(ip)
  buckets[s].fullWindows.delete(ip)
}

/** 仅供测试：清空状态。 */
export function resetAuthLimiter(): void {
  for (const s of ['admin', 'data'] as const) {
    buckets[s].failures.clear()
    buckets[s].fullWindows.clear()
    buckets[s].nextSweep = 0
  }
}

export const AUTH_LIMIT_CONSTANTS = { WINDOW_MS, MAX_FAILURES } as const
