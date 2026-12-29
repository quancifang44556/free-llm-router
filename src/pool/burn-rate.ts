/**
 * 消耗速率异常熔断（burn-rate breaker）。
 *
 * ## 为什么需要（不是「锦上添花」的监控）
 *
 * `AccountState.credits` 只是**一个快照**。快照只能回答「现在还剩多少」，
 * 回答不了「它掉得有多快」：
 *
 * | 场景 | 快照看到的东西 |
 * |---|---|
 * | 正常慢慢用 | 2870 → 2800 → 2760 … |
 * | 账号被盗用 / 某模型倍率异常高 | 2870 → 2296（5 分钟烧 20%） |
 *
 * 后者的**唯一**区别是「同样的数字掉得快」，快照上完全看不出来。等它掉到 0
 * 时积分已经**不可撤回**地烧掉了。故这里保留一小段采样史，用「窗口内消耗
 * 占窗口起点余额的比例」作为判据。
 *
 * ## 判据（刻意保守，只抓「确定异常」）
 *
 * - **只看下降**：余额增加（充值 / 签到 / 上游退款）绝不判为消耗；
 * - **分母取窗口起点余额**：`credits = 0` 时无从算比例，直接跳过（不做 0 除）；
 * - **窗口内不足 2 个采样**时无从比较，跳过；
 * - 达到或超过阈值 → 交给**现有软冷却**（`AccountPoolDO.applyFailure({kind:'soft'})`），
 *   不新造第二套惩罚态。这样「冷却到期自动恢复」「已在冷却中不延长」
 *   「面板显示原因」全都自动复用，不会出现两套机制互相打架。
 *
 * ## 采样上限为什么是 6
 *
 * 采样只由 `updateBalance` 追加（整点 cron + 面板手动刷新）。6 条足够覆盖
 * 默认 5 分钟窗口内每分钟一次的刷新，同时把每个账号的落盘体积钉死
 * （每条最多保留 8 个到期桶）—— 账号状态是**整条
 * JSON 重写**的，无上限的采样史会让每次写入线性变贵。
 */

import { round6, type ExpiryBucket } from './expiry.js'

/** 风控余额采样。自然到期只调整包含该批次的基线，原始余额另存于积分快照。 */
export interface BalanceSample {
  /** 采样时刻（epoch ms）。 */
  at: number
  /** 该时刻的可用总积分（已归一为 ≥0 的整数，与 `AccountState.credits` 同口径）。 */
  credits: number
  /** 采样中尚可能到期的批次。已耗尽时保留空数组，防止按旧快照复原。 */
  expiryBuckets?: ExpiryBucket[]
  /** 记录归零首批的舍入差，跨期结算只追溯持有该批的采样。 */
  expiryRounding?: ExpiryBucket
}

/** 每个账号最多保留的采样条数（满则挤掉最旧的一条）。 */
export const BURN_SAMPLE_LIMIT = 6

/** 消耗速率判据的配置。 */
export interface BurnRateConfig {
  /** 观察窗口（ms）。`0` = 关闭检测。 */
  windowMs: number
  /** 触发阈值（百分比，如 `20` 表示窗口内消耗 ≥ 起点余额的 20%）。`0` = 关闭检测。 */
  thresholdPct: number
}

/**
 * 默认观察窗口：**1 小时**。
 *
 * ## ⚠️ 为什么不是 5 分钟（这条踩过）
 *
 * 采样的**唯一生产调用点**是 `AccountPoolDO.updateBalance`，而它只由
 * **整点 cron**（`wrangler.jsonc` 的 `0 * * * *`）和面板手动刷新触发。
 * 也就是说正常运行时**每小时才有一个采样点**。
 *
 * 若窗口设成 5 分钟 ⇒ 窗口内最多命中 1 个采样 ⇒ 比较基准恒等于当前值 ⇒
 * **检测永远休眠**：既不误报，也**完全不生效**（等于白写）。
 *
 * 设成 1 小时则恰好覆盖「相邻两个整点采样」，语义变成
 * 「这一小时烧掉了起点余额的 20% 以上」，才是真正能咬人的判据。
 *
 * ⚠️ 若要更细的粒度，必须**先给网关请求路径加采样点**，再缩小窗口 ——
 * 只改窗口不改采样频率，只会让检测重新失效。
 */
export const DEFAULT_BURN_RATE_WINDOW_MS = 60 * 60_000

/** 默认阈值：20%。 */
export const DEFAULT_BURN_RATE_THRESHOLD_PCT = 20

/** 一次判定命中的结果（供日志与测试断言；不含任何凭据）。 */
export interface BurnRateTrip {
  /** 窗口起点采样的时刻（epoch ms）。 */
  fromAt: number
  /** 窗口起点余额（分母）。 */
  fromCredits: number
  /** 最新采样的时刻（epoch ms），通常等于本次 `now`。 */
  toAt: number
  /** 最新余额。 */
  credits: number
  /** 窗口内消耗的积分（`fromCredits - credits`，恒 > 0）。 */
  burned: number
  /** 消耗占窗口起点余额的百分比。 */
  pct: number
  /** 实际生效的窗口长度（ms）。 */
  windowMs: number
}

/**
 * 追加一条采样（**不修改入参**，返回新数组）。
 *
 * - 按 `at` 升序（旧数据顺序不可信，且判定依赖「首/尾」）；
 * - 超过 {@link BURN_SAMPLE_LIMIT} 条时挤掉**最旧**的。
 */
export function appendBalanceSample(
  samples: readonly BalanceSample[],
  at: number,
  credits: number,
  expiryBuckets?: ExpiryBucket[],
  expiryRounding?: ExpiryBucket,
): BalanceSample[] {
  const sample: BalanceSample = { at, credits }
  if (Array.isArray(expiryBuckets)) sample.expiryBuckets = expiryBuckets
  if (expiryRounding) sample.expiryRounding = expiryRounding
  // 常规写入已按时序排列，直接复制保留区间。旧数据乱序或时钟回拨才需要稳定排序。
  let ordered = true
  let previous = -Infinity
  for (const sample of samples) {
    if (sample.at < previous) {
      ordered = false
      break
    }
    previous = sample.at
  }
  if (ordered && at >= previous) {
    const next = samples.slice(1 - BURN_SAMPLE_LIMIT)
    next.push(sample)
    return next
  }
  const next = [...samples, sample]
  next.sort((a, b) => a.at - b.at)
  return next.length > BURN_SAMPLE_LIMIT ? next.slice(-BURN_SAMPLE_LIMIT) : next
}

/**
 * 判断「窗口内消耗速率是否异常」。
 *
 * 命中返回 {@link BurnRateTrip}（供日志与测试），未命中返回 `undefined`。
 * **纯函数**：不改状态、不写日志、不碰存储 —— 副作用留给调用方（DO），
 * 这样判定本身可以脱离运行时被穷举测试。
 */
export function detectBurnRate(
  samples: readonly BalanceSample[],
  now: number,
  config: BurnRateConfig,
): BurnRateTrip | undefined {
  // 0 / 负数 = 关闭检测（见 `env.ts:resolveBurnRate`，那里保证不会把 0 换成默认值）。
  if (!(config.windowMs > 0 && config.thresholdPct > 0) || samples.length < 2) return undefined

  // 一遍找到时间两端和越界最近点。时间相同按原插入顺序，未来采样不参与判定。
  const cutoff = now - config.windowMs
  let first: BalanceSample | undefined
  let last: BalanceSample | undefined
  let older: BalanceSample | undefined
  let count = 0
  for (const sample of samples) {
    if (sample.at > now) continue
    if (sample.at < cutoff) {
      if (older === undefined || sample.at >= older.at) older = sample
    } else if (sample.at >= cutoff) {
      if (first === undefined || sample.at < first.at) first = sample
      if (last === undefined || sample.at >= last.at) last = sample
      count += 1
    }
  }
  if (first === undefined || last === undefined) return undefined
  // 整点采样可能因抖动刚好跨出窗口。仅剩一个点时允许补最近基线，最多宽限 5% 或 10 秒。
  if (count === 1 && older !== undefined) {
    const tolerance = Math.max(10_000, Math.floor(config.windowMs * 0.05))
    if (cutoff - older.at <= tolerance) first = older
  }
  if (last.at <= first.at) return undefined

  // 分母必须为正：起点余额为 0 时任何比例都无意义（且会除零）。
  if (!(first.credits > 0)) return undefined

  const burned = first.credits - last.credits
  // ⚠️ `burned <= 0` 一律不判：余额增加是充值 / 签到 / 退款，不是消耗。
  if (!(burned > 0)) return undefined

  // 先乘后除，避免 29 / 100 * 100 落到 29% 阈值下方。
  const pct = first.credits > Number.MAX_VALUE / 100
    ? (burned / first.credits) * 100
    : (burned * 100) / first.credits
  // 「达到或超过」阈值即命中：20% 就是 20%，不该要求 20.0001%。
  if (pct < config.thresholdPct) return undefined

  return {
    fromAt: first.at,
    fromCredits: first.credits,
    toAt: last.at,
    credits: last.credits,
    burned,
    pct: Math.round(pct * 10) / 10,
    windowMs: config.windowMs,
  }
}

/**
 * 扣除历史采样中的自然过期滑落额度（不修改原数组）。
 *
 * 用于在跨越到期桶时刻做烧分率判定时平滑历史基线，
 * 避免临时积分自然到期清零被误判为异常高速烧分并触发 `soft` 软冷却。
 */
export function adjustSamplesForExpiredDrop(
  samples: readonly BalanceSample[],
  expiredDrop: number,
  currentSampleAt?: number,
  expiredBuckets?: readonly ExpiryBucket[],
): BalanceSample[] {
  if (!(expiredDrop > 0) || !Number.isFinite(expiredDrop)) {
    return [...samples]
  }
  if (expiredBuckets !== undefined) {
    // 在追加新采样之前结算，数组内同毫秒的记录也都是旧采样。
    // 逆序追溯每个批次，曾耗尽或尚未领取时即停止，避免同一到期时间的后续赠送冲减旧余额。
    const next = [...samples]
    let remaining = expiredDrop
    for (const bucket of expiredBuckets) {
      let amount = Math.min(bucket.amount, remaining)
      remaining = round6(remaining - amount)
      for (let i = next.length - 1; i >= 0 && amount > 0; i--) {
        const s = next[i]!
        const held = s.expiryBuckets?.find(b => b.expiry === bucket.expiry)?.amount
        if (held === undefined) break
        amount = Math.min(amount, held)
        next[i] = { ...s, credits: round6(s.credits - amount) }
      }
    }
    return next
  }
  // 兼容只传合计且已追加当前采样的旧调用，缺少批次时最多只能追溯到相邻的前一个点。
  const next = [...samples]
  let i = next.length - 1
  if (currentSampleAt !== undefined) {
    while (i >= 0 && next[i]!.at > currentSampleAt) i--
  }
  if (currentSampleAt === undefined || next[i]?.at === currentSampleAt) i--
  if (i >= 0) next[i] = { ...next[i]!, credits: round6(next[i]!.credits - expiredDrop) }
  return next
}
