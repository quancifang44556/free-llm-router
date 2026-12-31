/**
 * 防封配置的**网关侧**入口：带 TTL 缓存地从账号池读 {@link SafetyConfig}，
 * 并把其中的「全局开关」推给下游（头族 / 限速器）。
 *
 * ## 为什么要缓存
 *
 * 每个对话请求都要用它（裁剪上限、限速参数）。直接每次 `pool.getSafetyConfig()`
 * 就多一次 DO 往返 —— 而这是**全局配置**，10 秒的陈旧完全可接受。
 * 与 `maxRotateFor` 的缓存同一思路（那里缓存的是 `maxRetries`）。
 *
 * ## 为什么在这里做「副作用」
 *
 * `setSessionTraceEnabled` / `configureThrottle` 改的是模块级全局值。
 * 放在**唯一**的读取入口做推送，可以保证「面板改了 → 下一次读配置 → 开关立刻跟上」，
 * 不会出现某个调用点忘了同步的状态。
 */
import type { Env } from '../env.js'
import { resolveBurnRate, resolveMaxContextMessages } from '../env.js'
import type { AccountPoolDO, SafetyConfig } from '../pool/AccountPoolDO.js'
import type { SafetyOverride } from '../pool/state.js'
import { setSessionTraceEnabled } from '../upstream/headers.js'
import { configureThrottle } from './throttle.js'

/** 缓存时长：配置是全局量，10 秒陈旧无感；面板上点一下最迟 10 秒后生效。 */
export const SAFETY_TTL_MS = 10_000

let cached: { poolNs: unknown; at: number; value: SafetyConfig } | undefined

/** 清空缓存（面板写入后调用，让改动**立刻**生效而不是等 TTL）。 */
export function resetSafetyConfigCache(): void {
  cached = undefined
}

/**
 * 读不到 DO 配置时的兜底：**回落到环境变量**。
 *
 * ⚠️ 为什么要回落而不是用硬编码常量：老部署靠环境变量配了
 * `MAX_CONTEXT_MESSAGES` / `BURN_RATE_*`，升级后若 DO 里还没有值，
 * 直接换成代码默认会把人家配好的东西**悄悄改回默认**。
 */
/**
 * 单账号 QPS 上限（`RATE_LIMIT_QPS`，默认 **0 = 不限速**）。
 *
 * ## 为什么需要它（防封的「节奏」层）
 *
 * 真人操作有停顿，脚本是连发。上游把「高频连发」并入机器行为画像。
 * `throttle.ts` 实现了按 uid 的限速 + 抖动，但**此前没有任何开启途径**：
 * `rateLimitQps` 硬编码 0、无环境变量、面板也没有对应端点 ——
 * 等于模块写好了却永远关着。
 *
 * ## 为什么沿用「环境变量回落」而不是加硬编码常量
 *
 * 与 `MAX_CONTEXT_MESSAGES` / `BURN_RATE_*` 同一口径：老部署用环境变量配过，
 * 升级后若 DO 里没值就直接用代码默认，会把人配好的东西**悄悄改回默认**。
 * 补上回落，部署方一个环境变量就能开，不必等面板端点。
 *
 * ⚠️ **默认保持 0（关闭）**：限速会改变现有用户的实际吞吐，
 * 该由部署方决定何时启用，不能升级后自动生效。
 *
 * ⚠️ 本项目跑在 **Node 单容器**（非 Workers），所以 `throttle.ts` 里
 * 「多 isolate 各一份状态」的已知限制在这里**不成立** —— 限速是精确的。
 */
/** 是否已经为某个环境变量打过「值非法」的警告（避免每秒刷日志）。 */
const warnedEnvValues = new Set<string>()

/**
 * 严格解析一个**正的十进制小数**（QPS 允许 `0.5`，所以要小数）。
 *
 * 🔴 **不能用 `Number()`**（2026-10-21 审查补，配置健壮性专项）：
 * `Number()` 接受 `'0x10'`（→16）和 `'1e3'`（→1000）这些**没人会想写**的形式。
 * 更要紧的是「写错 → `NaN` → 回落 0 → **限速被悄悄关掉**」——
 * 与同文件的 `MAX_CONTEXT_MESSAGES`（写错回落 300，即**收紧**）方向相反。
 * 本项目的纪律（`src/env.ts:1-13`）明确要求数值配置一律走统一解析器，
 * 这两个变量此前是唯一的例外（还靠 `as` 断言绕过类型）。
 */
function parsePositiveDecimal(raw: string | undefined, name: string): number {
  if (raw === undefined) return 0
  const t = raw.trim()
  if (t === '') return 0
  if (!/^\d+(?:\.\d+)?$/.test(t)) {
    // 值非法：**仍然回落 0（关闭限速）** —— 卡住全部请求比不限速更糟。
    // 但必须留下可见痕迹，否则用户永远不知道「我配了但没生效」。
    if (!warnedEnvValues.has(name)) {
      warnedEnvValues.add(name)
      console.warn(`⚠️ [安全] ${name}=${JSON.stringify(raw)} 不是有效数值，已按 0（关闭）处理`)
    }
    return 0
  }
  const n = Number(t)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function resolveRateLimitQps(env: Env): number {
  return parsePositiveDecimal((env as { RATE_LIMIT_QPS?: string }).RATE_LIMIT_QPS, 'RATE_LIMIT_QPS')
}

/**
 * 限速之外的随机抖动上限（`RATE_JITTER_MS`，默认 0）。
 *
 * 固定间隔本身也是一种"机器特征"：每 1000ms 一次，比随机间隔更像脚本。
 * 抖动让节奏接近人类。只有 `RATE_LIMIT_QPS > 0` 时才有意义。
 */
export function resolveRateJitterMs(env: Env): number {
  return parsePositiveDecimal((env as { RATE_JITTER_MS?: string }).RATE_JITTER_MS, 'RATE_JITTER_MS')
}

function envFallback(env: Env): SafetyConfig {
  const burn = resolveBurnRate(env)
  return {
    limitChat: false,
    sessionTrace: true,
    // ⚠️ 与环境变量无关的字段：默认值写在这里，且必须与
    // `AccountPoolDO.getSafetyConfig()` 的回落值**逐字一致** ——
    // 两处不一致会让「读不到配置时的行为」（本函数）与「读到配置时的行为」
    // 不同，表现是「有时生效有时不生效」。
    modelCooldownEnabled: true,
    maxContextMessages: resolveMaxContextMessages(env),
    burnRateWindowMs: burn.windowMs,
    burnRateThresholdPct: burn.thresholdPct,
    rateLimitQps: resolveRateLimitQps(env),
    rateJitterMs: resolveRateJitterMs(env),
  }
}

/**
 * 取防封配置（TTL 缓存）。
 *
 * ⚠️ 读失败**绝不影响请求本身**：回落环境变量。配置链路挂了不该让网关 500。
 */
export async function safetyConfigFor(
  env: Env,
  pool: DurableObjectStub<AccountPoolDO>,
  now = Date.now(),
): Promise<SafetyConfig> {
  if (
    cached !== undefined &&
    cached.poolNs === env.ACCOUNT_POOL &&
    now - cached.at < SAFETY_TTL_MS
  ) {
    return cached.value
  }
  let value: SafetyConfig
  try {
    value = await pool.getSafetyConfig()
  } catch {
    value = envFallback(env)
  }
  cached = { poolNs: env.ACCOUNT_POOL, at: now, value }
  // 推给下游：会话链开关与限速参数都是模块级全局值。
  setSessionTraceEnabled(value.sessionTrace)
  configureThrottle({ qps: value.rateLimitQps, jitterMs: value.rateJitterMs })
  return value
}

/**
 * 把**全局配置**与**账号级覆盖**合并成该账号实际生效的配置。
 *
 * ## 为什么必须有这个函数（而不是各处 `override.x ?? global.x`）
 *
 * ……因为那样就变成「每个调用点各写一遍合并逻辑」——
 * 本项目最反复的缺陷类型（同一个语义写了两份，改一处漏一处）。
 * 合并**只能有一个实现**，否则「某个字段忘了合并」会表现为
 * 「这个开关对某些账号不生效」，而且极难定位。
 *
 * ## 语义：逐字段覆盖
 *
 * - `override` 里 `undefined` 的字段 ⇒ 用全局值；
 * - `override` 里显式给了值（**包括 `0` 与 `false`**）⇒ 用该值。
 *
 * ⚠️⚠️ **`0` 与 `false` 是合法覆盖值，绝对不能用 `||` 兜底。**
 * 这正是本项目 `parseInt(x) || 默认值` 同型缺陷的翻版：
 * `rateLimitQps: 0`（不限速）、`maxContextMessages: 0`（不裁剪）、
 * `modelCooldownEnabled: false`（不锁模型）—— 三个最常用的"关闭"语义
 * 全是 falsy。用 `||` 会让它们**静默失效**，用户点了"关闭"却毫无变化。
 * ⇒ 判据一律是 `=== undefined`。
 *
 * ## ⚠️ 越界值不在这里校验
 *
 * 校验发生在写入时（`setSafetyConfig` / `setAccountSafety`）。
 * 这里**信任已存储的值**，理由：读路径上做校验就必须决定「越界时用谁」，
 * 而那个决定又是一份判据。写入时拦住非法值，读路径保持纯粹。
 */
export function resolveSafetyFor(global: SafetyConfig, override?: SafetyOverride): SafetyConfig {
  if (override === undefined) return global
  const pick = <K extends keyof SafetyOverride>(key: K): SafetyConfig[K] =>
    override[key] === undefined ? global[key] : (override[key] as SafetyConfig[K])
  return {
    ...global,
    sessionTrace: pick('sessionTrace'),
    modelCooldownEnabled: pick('modelCooldownEnabled'),
    maxContextMessages: pick('maxContextMessages'),
    burnRateWindowMs: pick('burnRateWindowMs'),
    burnRateThresholdPct: pick('burnRateThresholdPct'),
    rateLimitQps: pick('rateLimitQps'),
    rateJitterMs: pick('rateJitterMs'),
  }
}
