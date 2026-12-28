/**
 * 上游请求限速与随机抖动（防封的「节奏」层）。
 *
 * ## 为什么需要它
 *
 * 封禁复盘 P2「限速与抖动」：真人操作有停顿，agent 是连发。
 * 上游把「高频连发」并进机器行为画像，与「超大上下文」一起算。
 * 本项目此前**完全没有**这一层 —— 请求能多快发多快。
 *
 * ## 与「换号」的关系
 *
 * ⚠️ 限速是**按账号**（key = uid）而不是全局：
 * 全局 QPS 会把多账号池的总吞吐压到单账号水平，白白浪费池子；
 * 而上游风控看到的是**单个账号**的节奏，按账号限才对准判据。
 *
 * ## 🔴 实测：本网关**不需要**并发上限（2026-10-21，勿再轻率添加）
 *
 * 用户实测官方客户端单个会话最多 20 并发子代理，并判断「只是客户端限制、
 * 完全可以放开」。为验证本网关是否有并发瓶颈，做了两轮压测（`qodercn/dfmodel`）：
 *
 * | 场景 | 结果 |
 * |---|---|
 * | **20 并发**（非流式） | **20/20 成功**，总耗时 1.73s |
 * | **20 并发 + 流式**（子代理真实形态） | **20/20 成功**，总耗时 13.2s |
 *
 * 两轮之后账号状态**零损伤**（`errTotal` 恒为 9、`until=0`、`fails=0`）。
 *
 * ⇒ **不要**为了"防封"给网关加并发信号量。本网关的瓶颈从来不在并发能力，
 *    而在**失败记账策略**（见下）。加无谓的并发限制只会自己限制自己。
 *
 * ## ⚠️ 真正会「因并发而中断」的是记账策略，不是并发本身
 *
 * 历史真实故障：单账号池（只有 1 个号）时，一次**瞬时抖动**就让该号进 60 秒
 * 软冷却，期间全部请求回 503 —— 用户体感就是「审查时被误判打断」，
 * 因为审查天然是高频并发，撞上抖动的概率极高。
 * 已修：`soft` 在 `poolSize === 1` 时也走延迟记账（见 `server.ts` 的 `deferSoft`）。
 *
 * ## ⚠️ 已知限制（诚实记录）
 *
 * 状态在**进程内存**里（`Map`）。Node 单容器部署准确；
 * Cloudflare Workers 是多 isolate，每个 isolate 一份 ⇒ 只能算**尽力而为**，
 * 跨 isolate 的合并 QPS 会高于配置值。要精确就得放进 AccountPoolDO
 * （每次请求多一次 DO 往返），成本高于收益，故不做。
 */

/** 当前生效的限速参数（由网关按面板配置刷新）。 */
let qps = 0
let jitterMs = 0

// 按最近使用顺序保留预约。容量不足时先淘汰无排队的账号，最后才动已有排队的账号。
interface Reservation {
  slot: number
  expires: number
}
const lastReleaseAt = new Map<string, Reservation>()
const queued = new Map<string, Reservation>()
const MAX_KEYS = 4096
const SWEEP_MS = 60_000
let nextSweep = 0

function reserve(key: string, now: number, interval: number, jitter: number): number {
  // 每个账号间隔不同，预约也可能远在未来，不能按插入顺序推断过期。
  if (now >= nextSweep) {
    for (const table of [lastReleaseAt, queued]) {
      for (const [id, entry] of table) {
        if (entry.expires <= now) table.delete(id)
      }
    }
    nextSweep = now + SWEEP_MS
  }

  const last = lastReleaseAt.get(key) ?? queued.get(key)
  if (last !== undefined) {
    if (!lastReleaseAt.delete(key)) queued.delete(key)
  } else if (lastReleaseAt.size + queued.size >= MAX_KEYS) {
    const table = lastReleaseAt.size > 0 ? lastReleaseAt : queued
    table.delete(table.keys().next().value!)
  }

  const earliest = last === undefined ? now : Math.max(now, last.slot + interval)
  const slot = earliest + jitter
  const table = earliest > now ? queued : lastReleaseAt
  // 保留至少一个清理周期，兼顾动态调整 QPS；低频账号必须覆盖完整的最小间隔。
  table.set(key, { slot, expires: slot + Math.max(SWEEP_MS, interval) })
  return slot - now
}

/**
 * 更新限速参数。
 *
 * ⚠️ `qps <= 0` 与 `jitterMs <= 0` 都是**合法关闭**，不能用 `||` 兜默认值。
 */
export function configureThrottle(next: { qps: number; jitterMs: number }): void {
  qps = Number.isFinite(next.qps) && next.qps > 0 ? next.qps : 0
  jitterMs = Number.isFinite(next.jitterMs) && next.jitterMs > 0 ? next.jitterMs : 0
}

/** 仅供测试：清空记忆。 */
export function resetThrottle(): void {
  qps = 0
  jitterMs = 0
  lastReleaseAt.clear()
  queued.clear()
  nextSweep = 0
}

/** 当前参数（供测试与日志）。 */
export function throttleParams(): { qps: number; jitterMs: number } {
  return { qps, jitterMs }
}

/** 可注入的 sleep，便于单测不真的等待。 */
export type Sleeper = (ms: number) => Promise<void>
const realSleep: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 在上游请求**之前**调用：按账号排队，并按配置抖动。
 *
 * - 关闭时**立即返回**（连 `Date.now()` 都不取，零开销）；
 * - 抖动是**额外的**随机延迟，叠加在排队之后 —— 队列本身已经整形了节奏，
 *   抖动只是把「整间隔」打散，避免出现精确等距的机器特征。
 */
export async function throttleUpstream(
  key: string,
  sleep: Sleeper = realSleep,
  now: () => number = Date.now,
  /**
   * 该请求要打的上游供应商 id。
   *
   * ## 🔴 为什么必须按供应商收窄（2026-10-22 修正）
   *
   * 限速与抖动来自封号复盘 P2「限速与抖动」—— 它的目的是**伪装**：
   * 让「机器连发」看起来像「真人操作有停顿」。**伪装只对需要伪装的上游有意义。**
   *
   * `workbuddy`（国际版）与 `buddy`（国内版）都是模拟桌面客户端协议去打腾讯上游，
   * 风控判据同源，均需受单账号限速与抖动保护。
   * 而 `qodercn` / `qoder` / `loomy` / `raccoon` / `minimax` 等走自有官方凭据/协议，
   * 不在这里加人为延迟，以免拖慢正常链路。
   */
  providerId?: string,
  /**
   * 该账号**实际生效**的限速参数（已合并全局与账号级覆盖）。
   *
   * ## 为什么从「模块级全局」改成「调用方传入」（2026-10-22）
   *
   * 原来是 `configureThrottle()` 写模块级变量，于是**全进程只有一份参数** ——
   * 无法让 `qodercn` 不限速、`workbuddy` 限速。用户要求按账号配置后，
   * 全局变量在结构上就不可能满足需求。
   *
   * ⚠️ 不传时回落模块级全局值（保持既有行为与测试兼容）：
   * 这样旧调用点即使没改也仍然可用，不会因为漏传就静默变成「不限速」——
   * 失败方向选「保持原样」而不是「意外放开」。
   */
  params?: { qps: number; jitterMs: number },
): Promise<void> {
  if (providerId !== 'workbuddy' && providerId !== 'buddy') return
  const effQps = params === undefined ? qps : params.qps
  const effJitter = params === undefined ? jitterMs : params.jitterMs
  const limited = Number.isFinite(effQps) && effQps > 0
  const jitter = Number.isFinite(effJitter) && effJitter > 0 ? Math.random() * effJitter : 0
  if (!limited) {
    // 仅抖动时没有跨请求排队，不读时钟，也不占账号槽位。
    if (jitter > 0) await sleep(jitter)
    return
  }

  /**
   * 🔴 **必须先占位、再 await**（2026-10-21 审查补，并发专项）。
   *
   * ## 缺陷
   * 原实现是 `get()` → `await sleep()` → `set()`，典型的**跨 await 的 check-then-act**。
   * 同一个 uid 上来 N 个并发请求时，N 个都在 `set` 之前读到同一个 `last`，
   * 于是**同一毫秒一起放行**。实测 qps=5、12 并发：
   *
   * ```
   * 放行时刻直方图 { 0: 1, 200: 11 }   ← 11 个全挤在同一毫秒
   * ```
   *
   * 而「连发」正是限速器唯一要消除的机器特征 —— 用户以为开了刹车，
   * 实际比不开更糟（还多了个「已限速」的错觉）。
   *
   * ## 修法
   * 在**进入 await 之前**就用当前时刻把「本请求的出场时刻」原子地写进 Map，
   * 之后只是等这个时刻到来。并发者因此排队，间隔严格 ≥ `minInterval`。
   *
   * ⚠️ 抖动**并入预约**（而不是排完队再随机等）：
   * 否则「槽位 + 随机抖动」可能让相邻两个的**实际**放行时刻反而靠近，
   * 等于把整形好的节奏又打散回去。
   */
  const wait = reserve(key, now(), 1000 / effQps, jitter)
  if (wait > 0) await sleep(wait)
}
