/**
 * AccountPool Durable Object：账号池的**唯一权威状态**。
 *
 * ## 为什么必须是一个 DO，而不是 Worker 内存
 *
 * 账号池的冷却/熔断/降权/租约是**必须跨请求共享且必须串行修改**的状态。
 * Workers 会水平扩展 + 随时回收 isolate，模块级变量等于「每个 isolate 一份」，
 * 状态必然撕裂（AGENTS.md §4.2）。
 *
 * DO 提供三件这里正需要的东西：
 * 1. **单点串行** —— 无需自己实现锁；
 * 2. **持久化存储** —— 替代 Go 侧的 `data/state.json`；
 * 3. **alarm** —— 替代进程内 ticker（本 DO 暂不需要，见下）。
 *
 * 按 realm（`cn` / `global`）**分片**而不是全局单例：避免单 DO 的
 * ~1000 req/s 软上限成为瓶颈。
 *
 * ## 分层纪律（重要）
 *
 * 本 DO **只做状态读写与选号**，不做上游网络请求。
 * 理由：DO 的每次调用都消耗 10ms CPU 预算（Free 计划），
 * 把上游 fetch 放进 DO 会把 I/O 等待与状态修改耦合在一起，
 * 让「一次调用 = 一步」的纪律失效。上游请求由 Worker 侧发起。
 */

import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env.js'
import type { PersonaBrokerConfig } from '../gateway/persona-broker.js'
import { resolveBurnRate, resolveMaxContextMessages } from '../env.js'
import {
  CHAT_RPM, loginWarning, recentLogins, validBuddyUid, type LoginAttempt, type LoginWarning,
} from './buddy-guard.js'
// ⚠️ 限速参数解析放在 `gateway/safety.ts`（与 `envFallback` 同处），
// 由 DO 在"面板没存值"时回落到此 —— 这是限速唯一的开启途径。
import { resolveRateJitterMs, resolveRateLimitQps, resolveSafetyFor } from '../gateway/safety.js'
import {
  defaultUnifiedModelsConfig,
  sanitizeUnifiedModelsConfig,
  type UnifiedModelsConfig,
} from '../gateway/unified-models.js'
import {
  defaultGatewayMiddlewareConfig,
  mergeGatewayMiddlewareConfig,
  sanitizeGatewayMiddlewareConfig,
  SwapStatsCollector,
  type GatewayMiddlewareConfig,
  type SwapAlertEntry,
  type SwapStatsSnapshot,
} from '../gateway/middleware.js'
import { sanitizeModelFallbackMap } from '../gateway/model-fallback.js'
import { findProvider } from '../providers/index.js'
import { migrateBuddyProviderId } from '../providers/buddy.js'
import type { ProviderCredential } from '../providers/types.js'
import {
  sanitizeAggregateCustomGroups,
  sanitizeAggregateHiddenGroups,
  sanitizeAggregatePriority,
  type CustomAggregateGroup,
} from '../gateway/aggregate.js'
import { appendBalanceSample, adjustSamplesForExpiredDrop, detectBurnRate } from './burn-rate.js'
import {
  type BalanceUnit,
  codeArtsExpiryAdjustment,
  consumeTimedBuckets,
  expiredPeakDrop,
  expiredRefreshAmount,
  extractExpiryDetails,
  extractTimedBuckets,
  hasCodeArtsDetails,
  type ExpiryBucket,
  type ExpiryDetails,
  normalizeBalanceUnit,
  PERMANENT_PACKAGE_HORIZON_MS,
  resolveEffectiveCredits,
  round6,
} from './expiry.js'
import {
  DEFAULT_CEILING_PCT,
  DEFAULT_PACE_WINDOW_HOURS,
  isRoutingStrategy,
  selectScheduledAccount,
  sanitizeCeilingPct,
  sanitizePaceWindowHours,
  type RoutingStrategy,
} from './schedule.js'
import { advanceRefreshBackoff } from '../upstream/auth.js'
import { nextBeijingMidnightMs } from '../upstream/checkin.js'
import {
  type AccountState,
  type RestrictionGateState,
  type SafetyOverride,
  type SessionDeadCircuitMap,
  createAccountState,
  extractPaidStatusFromSummary,
  candidateBlock,
  hardCooldownActive,
  healthy,
  isActive,
  isConfirmedZeroCostModel,
  isExclusiveProModel,
  modelCooldownUntil,
  normalizeAccountState,
  normalizeModelForTierCheck,
  normalizeRestrictionGate,
  normalizeSessionDeadCircuitEntry,
  normalizeSessionDeadCircuitMap,
  pruneExpired,
  RESTRICTED_HOLD_MS,
  RESTRICTION_CALM_RESET_MS,
  RESTRICTION_HOLD_BASE_MS,
  RESTRICTION_HOLD_MAX_MS,
  RESTRICTION_WAVE_DIV,
  restrictionThreshold,
  SESSION_DEAD_CIRCUIT_HOLD_MS,
  SESSION_DEAD_CIRCUIT_THRESHOLD,
  SESSION_DEAD_CIRCUIT_WINDOW_MS,
  stepRestrictionGate,
  stepSessionDeadCircuit,
} from './state.js'
import {
  accountTableVersion,
  deleteAccount,
  deleteSession,
  listAccounts,
  listCredentialUids,
  migrate,
  pruneLoginSessions,
  pruneSessions,
  readAccount,
  readCredential,
  readCredentialUpdatedAt,
  readLoginSession,
  readSession,
  writeAccount as persistAccount,
  writeCredential,
  writeLoginSession,
  writeSession,
  deleteCredential,
  deleteLoginSession,
  appendRequestLogWithUsage,
  queryRequestLogs,
  clearRequestLogs,
  parseExpiryBuckets,
  parseExpiryDetails,
  recordCreditSnapshot,
  summarizeCreditDeltas,
  queryModelCreditRates,
  queryModelCostRates,
  queryDailyCredits,
  ensureCreditLedgersBackfilled,
  queryCreditsPeriodSummary,
  utc8DayString,
  type CreditsPeriodQueryResult,
  type DailyCreditModelRow,
  type DailyCreditAccountRow,
  type DailyCreditDayPoint,
  type RequestLogFilter,
  type RequestLogJson,
  type RequestLogQueryResult,
  type SqlStorage,
  type CreditDeltaSummary,
  type ModelCreditRate,
  type ModelCostRateStat,
} from '../store/db.js'
import { decryptCredential, encryptCredential, requireCredentialKey } from '../store/crypto.js'
import { cstDay } from '../upstream/travel.js'
import {
  emptyUsageState,
  migrateUsageState,
  pruneUsageDays,
  recordUsageInto,
  summarizeUsageState,
  trimUsageRing,
  type UsageRecord,
  type UsageState,
  type UsageSummary,
} from '../store/usage.js'
import {
  type ApiKeyLimits,
  type ApiKeyRecord,
  type ApiKeyUsage,
  checkQuota,
  defaultApiKeyLimits,
  emptyApiKeyUsage,
  isWindowExpired,
  newApiKeyId,
  normalizeApiKeyLimits,
  normalizeApiKeyRecord,
  resetUsageWindow,
} from '../store/apikeys.js'

/**
 * 用量状态的存储键（**一个 key 装明细环 + 按天聚合**）。
 *
 * ⚠️ 为什么合并成一个 key：`recordUsage` 在推理的关键路径上，每次都是一次
 * 读 + 一次写。拆成两个 key 会让每笔请求写两次 —— 在 Free 计划下白白
 * 翻倍 DO 行写入配额消耗，换不到任何好处。
 */
/**
 * 子密钥记录的存储键。
 *
 * ⚠️ 与用量计数**分开两个 key**：记录只在增删改时写（低频），
 * 而用量计数在**每个** `/v1/*` 请求后都要写（高频）。合并成一个 key 会让
 * 每次请求都重写整个记录数组 —— 白白放大 DO 写入量与冲突面。
 */
const API_KEYS_KEY = 'apiKeys'

/** 子密钥用量计数的存储键（按 id 索引）。 */
const API_KEY_USAGE_KEY = 'apiKeyUsage'

/**
 * **永久积分锁**开关表的存储键（per-provider，如 `{ buddy: true }`）。
 *
 * ## ⚠️⚠️ 为什么必须是**独立的 storage key**（真实事故，参考实现记录）
 *
 * 账号池主状态是**整体替换**语义（读全量 → 改 → 写全量）。若把开关放在
 * 主状态里，任何一次「读改写」都可能抹掉它 —— 参考实现记录过完整事故链：
 *
 * | 步骤 | 发生了什么 |
 * |---|---|
 * | 1 | 新代码写入 `permanentLocks: { buddy: true }` |
 * | 2 | 旧代码（不认识该字段）触发任意一次整体写入 |
 * | 3 | 旧代码只写它认识的键 ⇒ 锁**被静默抹掉** |
 * | 4 | 选号继续消耗永久积分 —— **烧掉不可撤回** |
 *
 * ⇒ 独立 key = 旧代码**从不读写**它，两条代码路径互不干扰。
 */
const PERMANENT_LOCKS_KEY = 'permanentLocks'

/**
 * **指定账号**（per-provider）的存储键，形如 `{ buddy: { uid, mode } }`。
 *
 * ⚠️ 与 {@link PERMANENT_LOCKS_KEY} 同一纪律：独立 key，不放进账号主状态，
 * 免得任何一次「读改写」把它静默抹掉。
 *
 * 只存在**账号所在分片**的 DO 里 —— `pick()` 读的是自身存储，
 * 存到别的分片等于没设（永久积分锁曾因此在 global 分片失效）。
 */
const ACCOUNT_PINS_KEY = 'accountPins'

/**
 * **账号备注**（per-uid，按分片隔离）的存储键，形如 `{ "<uid>": "开发主号" }`。
 *
 * ⚠️ 独立于 `accounts` 表存储：**删除账号时不清除对应备注**，
 * 确保同一账号删除后重新扫码/导入登录（同 uid）时备注自动原地保留。
 * 只有用户显式清空备注（传入空字符串）时才删除该键。
 */
const ACCOUNT_NOTES_KEY = 'accountNotes'
const ACCOUNT_NOTES_AT_KEY = 'accountNotesAt'
const MAX_ACCOUNT_NOTES = 2048
const MAX_ACCOUNT_NOTE_LEN = 64
const MAX_ACCOUNT_NOTE_INPUT_LEN = 4096
const FORBIDDEN_NOTE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isValidNoteUid(uid: unknown): uid is string {
  return (
    typeof uid === 'string' &&
    uid !== '' &&
    uid.length <= 128 &&
    !FORBIDDEN_NOTE_KEYS.has(uid) &&
    !/[\u0000-\u001f\u007f]/.test(uid)
  )
}

/** 清洗账号备注：预截断、剔除控制/BiDi 字符、折叠空白并按 Unicode 码点截断至 64 字符。 */
function sanitizeAccountNote(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const bounded = raw.length > MAX_ACCOUNT_NOTE_INPUT_LEN ? raw.slice(0, MAX_ACCOUNT_NOTE_INPUT_LEN) : raw
  const cleaned = bounded
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned === '') return ''
  const chars = Array.from(cleaned)
  return chars.length > MAX_ACCOUNT_NOTE_LEN ? chars.slice(0, MAX_ACCOUNT_NOTE_LEN).join('').trim() : cleaned
}

/**
 * 规范化一条用量记录（读库时用）。
 *
 * ⚠️ 字段缺失不能抛错、也不能算出 `NaN`：`NaN` 会让面板显示 `NaN`
 * 且**所有配额比较都为 false**（于是「超限」永远判不出来）。
 */
function normalizeApiKeyUsage(raw: unknown): ApiKeyUsage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  return {
    windowStart: num(o.windowStart),
    requests: num(o.requests),
    inputTokens: num(o.inputTokens),
    outputTokens: num(o.outputTokens),
    rejected: num(o.rejected),
    lastAt: num(o.lastAt),
    lastIp: typeof o.lastIp === 'string' ? o.lastIp : '',
    lastModel: typeof o.lastModel === 'string' ? o.lastModel : '',
  }
}

/**
 * 用量状态的存储键（**一个 key 装明细环 + 按天聚合**）。
 *
 * ⚠️ 两份数据放同一个 key 是**刻意的**：`recordUsage` 在推理关键路径上
 *（`ctx.waitUntil`），必须保持「一次读 + 一次写」。拆成两个 key 会让每笔请求
 * 写两次 —— 在 Free 计划下白白翻倍 DO 行写入配额消耗，换不到任何好处。
 */
const USAGE_STATE_KEY = 'usage:state'

/** 旧版的键（只存裸明细数组）。仅用于**一次性迁移**，见 `loadUsageState`。 */
const LEGACY_USAGE_RING_KEY = 'usage:ring'

/** 模型成本账本的存活时长：6h 外的价格不再采信（Go 侧 `modelCostTTL` 同口径）。 */
/**
 * 上游给的 `resetAt` 的**最大前瞻窗口**（2026-10-21 审查补，M2 指出无上限）。
 *
 * ## 为什么必须钳制
 * `applyFailure` 原来直接 `state.until = input.resetAt`，**没有任何上限**。
 * 而 `resetAt` 来自上游响应里的文本（`parseResetAt` 解析 `reset at … UTC+8`）。
 * 一旦上游给了**远期时刻**（或文案格式变化让解析跑偏），
 * 账号/模型就会被锁到任意远的未来 —— 实测过的真实风险：
 * 一个「日次数上限」的响应若被解析成 2027 年，账号就整整一年不派单，
 * 而面板上只显示「冷却中」，用户完全不知道要等到哪一年。
 *
 * ## 为什么是 24 小时
 * 已知的合法 `resetAt` 语义都是**日内**的：
 * - 日次数上限（qoder `110`）⇒ 次日 00:00 或 04:00
 * - 频率限制 ⇒ 几分钟到几小时
 * 故 24 小时足以覆盖全部合法情形，同时挡住「解析跑偏到远期」。
 *
 * ⚠️ 钳制**只缩短、不延长**：上游说 5 分钟后恢复，仍然 5 分钟。
 */
const MAX_RESET_AHEAD_MS = 24 * 60 * 60 * 1000

const MODEL_COST_TTL_MS = 6 * 60 * 60 * 1000

/** 会话粘性默认 TTL。 */
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000

/**
 * 防惊群的「冷却窗口」：{@link SPREAD_WINDOW_MS} 内刚被选中过的账号，
 * 下次选号会被**优先排除**（除非排除后一个不剩）。
 *
 * ## 为什么需要（实测缺陷）
 *
 * 上游对**同一账号的并发流**不友好：后来者会把先前的流**踢掉** ⇒
 * 用户看到「长回答中途突然停止、没有任何输出」。
 * 纯加权随机每次都独立掷骰，完全可能连中同一账号。
 *
 * 值取 3 秒：足够把「并发几秒内到达的请求」摊开，
 * 又不至于让账号在半天内被闲置（长回答动辄几十秒，
 * 窗口太长会让后续单发请求也被迫换号，反而丢 prompt cache）。
 */
export const SPREAD_WINDOW_MS = 3_000


/**
 * IP 级 WAF 拦截的判定窗口与阈值。
 *
 * ## 为什么需要「IP 级」这一层（Go 侧 `internal/server/wafip.go` 的教训）
 *
 * 实测记录：**3 个账号在 1 秒内全部命中 403** —— 那不是账号问题，是**出口 IP 被拦**。
 * 若只有账号级冷却，轮转逻辑会把一次客户端请求**放大 MaxRotate 倍**：
 * 每个号都去撞一次同一堵墙，反而加重风控。
 *
 * ⇒ 判据是「**短窗内多个不同账号**接连命中」，而不是「同一账号反复命中」：
 * - 同一个号反复 403 → 账号级偶发，交给软冷却（已有的逻辑）；
 * - **不同号**在 60 秒内接连 403 → 已有 IP 级证据 ⇒ fail-fast，不再轮转。
 *
 * 阈值取 2：「多号」的最小定义。Go 侧同值（实测 3 号 1s 全拦，阈值 2 更早止损）。
 */
const WAF_IP_WINDOW_MS = 60_000
const WAF_IP_THRESHOLD = 2

/**
 * `11140`（账号级限制）**波次暂停**参数 —— 对齐 workbuddy2api-hub #425。
 *
 * ## 与上面 `WAF_IP_*` 的区别（不能共用一个 gate）
 *
 * | | IP 级（`WAF_IP_*`） | 账号级波次（本组） |
 * |---|---|---|
 * | 触发 | 短窗内多号接连 **403/WAF** | 短窗内多号被 **11140 标记** |
 * | 含义 | 出口 IP 被拦 | 上游在对这一批账号做风控 |
 * | 处置 | 暂停 60s | 暂停 30 分钟（上游风控是小时级） |
 *
 * 两者都导致「一个上游请求都不发」，但判据与恢复节奏完全不同，
 * 混用会让 IP 偶发拦截拖住半小时、或让真正的账号波次只停 1 分钟。
 *
 * ## 为什么必须整池暂停（事故依据）
 *
 * workbuddy2api-hub #425：同一区域在 900 秒内被限制 2 个账号，就暂停该区域派发
 * 1800 秒。依据是社区复盘的红线「看到 11140 立即停手」——
 * **风控惩罚与持续请求正相关**，继续送号只会让更多号进标记。
 */
const RESTRICTION_WAVE_WINDOW_MS = 15 * 60 * 1000
const RESTRICTION_WAVE_THRESHOLD = 2
/**
 * 整池暂停时长。⚠️ 与 `state.ts` 的 {@link RESTRICTED_HOLD_MS}（**单账号** 2 小时）
 * 是两个不同层次的口径，名字刻意区分：
 * - `RESTRICTED_HOLD_MS`：这一个号多久后再探；
 * - `RESTRICTION_POOL_HOLD_MS`：整个区域多久不发任何上游请求。
 */
const RESTRICTION_POOL_HOLD_MS = 30 * 60 * 1000

/**
 * **连续鉴权失败几次就自动停用**（401/403 且续期也救不回来）。
 *
 * ⚠️ 与 `session_dead`（12153）的阈值**同为 3**：单次多为网络抖动，
 * 一次就杀号会误杀健康账号（`state.go:27-40` 记录过 13 个号被误 disable 的 P0）。
 * ⚠️ 计数只在「已尝试续期仍失败」时累加，成功一次即清零 —— 见 `noteAuthSuccess`。
 */
const AUTH_FAIL_LIMIT = 3

/** 选号候选上限（Go 侧 top5）。 */
const TOP_N = 5

/**
 * 选号输入。
 *
 * ⚠️ `model` 必须**真的传**：传空串会让模型级冷却过滤整体短路
 * （Go 侧 `account-pool.ts:917` 记录过的缺陷）。
 */
export interface PickRequest {
  realm: string
  /**
   * 只要该供应商的账号（空串 = 不限）。
   *
   * ⚠️ 过滤必须在这里做，**不能**在 `pick()` 返回之后再筛（实测踩到）：
   * 后者会先选中一个别家的账号、再把它丢掉，于是
   * 「池里有账号但当前供应商没账号」时表现为 `pick()` 返回了号、
   * 调用方却拿不到人 → 直接被当成「没有可用账号」。
   */
  provider?: string
  /** 目标模型；空串表示「还没定模型」——此时不做模型级过滤。 */
  model: string
  /**
   * **优先**使用的账号（会话粘性）。
   *
   * ⚠️ 语义是「优先」不是「只要」：它在候选集里**排到最前**，
   * 但若它已不可用（冷却/熔断/模型限流/被 exclude），
   * 会**自然回落到**其余候选 —— 绝不能因为「粘性的那个挂了」就报「没有可用账号」。
   *
   * ## 为什么值得做（上游 prompt cache）
   *
   * 同一会话若每次都落不同账号，上游的 prompt cache **永远不命中**：
   * 每一轮都要重新处理整个上下文 ⇒ **更慢、更贵**（按 token 计费时尤其明显）。
   * 绑定会话到账号后，第二轮起就能命中缓存。
   *
   * ⚠️ 只在**候选集内**提升优先级，不绕过任何健康检查 ——
   * 粘性不该让一个正在冷却的账号被强行使用。
   */
  preferred?: string
  /**
   * **请求级**指定账号（来自请求头 `X-FLR-Account`），语义恒为「只用它」。
   *
   * 优先级高于面板里给该供应商设的指定账号。
   */
  pinned?: string
  probeUntil?: number
  /** 已尝试过的 uid，必须排除（跨重试保留，否则会在账号间无限来回）。 */
  exclude: string[]
  now: number
  /**
   * 是否「临期优先」（`expiring/` 前缀）。
   *
   * ## ⚠️ 语义是**排序偏好**，不是硬性过滤（2026-11-07 修正）
   *
   * 第一版把它实现成「没有快过期积分的账号直接排除」，线上立刻炸：
   * 账号池里明明有临期额度，却报「快过期积分均已耗尽」。
   * 根因是 `creditsExpiring` 是**整点刷新的快照**，与实际消耗之间有窗口期。
   *
   * ⇒ 现在它**只影响选号排序**（临期额度即将到期的账号排前面），
   * 绝不把池子滤空。真正的「不许烧永久积分」由永久积分锁负责。
   *
   * ## 想要「严格只用临期」请用 {@link expiringStrict}
   */
  expiringOnly?: boolean
  /**
   * **严格只用临期额度**（`expiringonly/` 前缀）——用完就停，绝不烧永久积分。
   *
   * ## 与 {@link expiringOnly} 的区别
   *
   * | 前缀 | 无临期额度的账号 | 所有临期额度烧完时 |
   * |---|---|---|
   * | `expiring/` | **仍然可选**（排后面） | 继续烧永久积分 |
   * | `expiringonly/` | **直接排除** | **报错停止**，不碰永久积分 |
   *
   * ## 为什么这次可以做硬过滤（而 `expiringOnly` 做不到）
   *
   * `expiringOnly` 当初炸掉，是因为用户**以为**它只是「优先」，结果被静默拒绝，
   * 表现为「账号明明有钱却不能用」。语义与用户预期不符才是事故根源。
   *
   * 严格模式是**用户显式要求**的语义：「用完就停」。此时「拒绝」是**正确行为**，
   * 而不是缺陷 —— 只要错误信息说清楚「临期额度已用完」，用户就知道该充钱或换前缀。
   *
   * ⚠️ 快照延迟仍是事实（`creditsExpiring` 整点刷新）。故严格模式下的判据
   * 要求**双重证据**：`creditsExpiring > 0` **且** `creditsEarliestExpiry > now`，
   * 任一不满足即视为「没有临期额度」。宁可早停，不可误烧永久积分。
   */
  expiringStrict?: boolean
  /**
   * 目标模型是否为付费（Pro）专属模型。
   *
   * - `true`：优先排除已确认为免费档（`isPaid === false`）的候选，但遵守三条安全不变式：
   *   ① `isPaid === undefined` 一律放行；
   *   ② 若候选全为 `isPaid === false`，兜底放行（宁撞 11158 也不报无号可用）；
   *   ③ 既有粘性绑定（`preferred`）不硬拦，靠 11158 模型冷却自然换号。
   * - `undefined`：对 `buddy` / `workbuddy` 自动按已同步的 `exclusiveModels` 或冷启动兜底表判定。
   */
  requiresPaid?: boolean
  /**
   * 目标模型是否为已确认的 `0` 倍率免费模型（对标 `v2.2.2` PR #20）。
   *
   * - `true`：豁免 `permanentLocks`（永久积分锁）与 `hard` 余额耗尽保留线，只要账号未 `disabled`、
   *   未 `needsRelogin`、未 `breaker`/`degrade`、未 `restricted`、未 `soft` 限流即可派发；
   * - `undefined`：自动通过 `isConfirmedZeroCostModel(provider, model)` 识别（如 `hy4flash-free`、`hy4free`）。
   */
  isFreeModel?: boolean
}

/** 选号结果。 */
export interface PickResult {
  uid: string
  state: AccountState
  /**
   * **永久积分锁**把全部候选滤空时为 `true`（uid 为空、state 缺省）。
   *
   * ⚠️ 网关必须把这种情况翻译成**用户可见的明确错误**：
   * 「账号正常，只是永久积分已上锁」—— 绝不能静默回落换号或报含糊的
   * 「无可用账号」，否则用户会误判服务故障、甚至解锁烧掉不可撤回的永久积分。
   */
  lockedByPermanent?: true
  /** 因锁被滤掉的候选数（仅供错误信息展示）。 */
  lockedSkipped?: number
  /**
   * **严格临期模式**（`expiringonly/`）把全部候选滤空时为 `true`。
   *
   * ⚠️ 与 `lockedByPermanent` 一样是**用户显式要求**的结果，必须给出可读错误：
   * 「临期积分已用完，已停止派发以保护永久积分」——
   * 不能静默回落成「没有可用账号」，那会让用户误以为服务故障。
   *
   * ⚠️ 注意：`expiring/`（非严格）**永远不产生**这个值。
   */
  expiringCreditsExhausted?: true
  /** 「只用指定账号」但它不可用（见 {@link PinnedUnavailable}）。 */
  pinnedUnavailable?: true
  pinnedUid?: string
  pinnedLabel?: string
  pinnedReason?: string
}

/**
 * 指定账号的模式。
 *
 * - `only`：**只用它**。它不可用时直接报错（说明原因），不换别的号 ——
 *   用户明确要求「就用这个号」，静默换号会让人误以为指定生效了。
 * - `prefer`：**优先用它**。它不可用时自然回落到其余候选（同会话粘性）。
 */
export type PinMode = 'only' | 'prefer'

/** 某供应商的指定账号。 */
export interface AccountPin {
  uid: string
  mode: PinMode
}

/**
 * 「只用指定账号」但它此刻不可用时 `pick()` 的返回（uid 为空、state 缺省）。
 *
 * ⚠️ 网关必须把它翻译成**用户可见的明确错误**（带 {@link reason}），
 * 不能回落换号，也不能报含糊的「无可用账号」。
 */
export interface PinnedUnavailable {
  pinnedUnavailable: true
  pinnedUid: string
  /** 账号昵称（找不到账号时为空串）。 */
  pinnedLabel: string
  /** 人话原因，如「已停用」「冷却中，约 3 分钟后恢复」。 */
  pinnedReason: string
}

function isPinMode(v: unknown): v is PinMode {
  return v === 'only' || v === 'prefer'
}

/** 剩余时间的人话（≥1 分钟）。 */
function minutesLeft(until: number, now: number): string {
  const mins = Math.max(1, Math.round((until - now) / 60_000))
  return mins >= 120 ? `约 ${Math.round(mins / 60)} 小时` : `约 ${mins} 分钟`
}

/**
 * 某账号此刻为什么**不能**被选（可选时返回空串）。
 *
 * ⚠️ 判据与 `pick()` 的候选过滤**逐条对应**，只用于给「指定账号不可用」生成说明；
 * 顺序与 `healthy()` 一致，先报最根本的原因（停用 > 冷却 > 模型限流）。
 */
function unavailableReason(
  state: AccountState,
  now: number,
  model: string,
  opts: { excluded: boolean; permLocked: boolean; isFreeModel?: boolean },
): string {
  if (opts.excluded) return '这次请求里它已经失败过'
  if (state.disabled) return '已停用'
  if (state.needsRelogin === true) {
    return state.reloginReason ? `需重新登录（${state.reloginReason}）` : '凭据已过期，需重新登录'
  }
  const accountCoolUntil =
    opts.isFreeModel === true && state.coolKind === 'hard'
      ? 0
      : isActive(state.until, now)
        ? state.until
        : 0
  const backoff = state.refreshBackoffUntil ?? 0
  const cool = Math.max(
    accountCoolUntil,
    isActive(backoff, now) ? backoff : 0,
    isActive(state.breakerUntil, now) ? state.breakerUntil : 0,
    isActive(state.degradeUntil, now) ? state.degradeUntil : 0,
    isActive(state.restrictedUntil, now) ? state.restrictedUntil : 0,
  )
  if (cool > 0) return `冷却中，${minutesLeft(cool, now)}后恢复`
  if (!opts.permLocked && model !== '') {
    const mc = state.modelCooldowns[model]
    if (mc !== undefined && !mc.auditOnly && isActive(mc.until, now)) {
      return `模型 ${model} 在它上面限流中，${minutesLeft(mc.until, now)}后恢复`
    }
  }
  if (opts.permLocked) return '只剩永久积分，且已被「永久积分锁」保护'
  return ''
}

/** 国服 `buddy` 默认跨渠道容灾目标列表（兼容旧版固定切至国际版 `workbuddy`）。 */
export const DEFAULT_CN_FAILOVER_PROVIDERS: readonly string[] = ['workbuddy']

const CN_FAILOVER_MAX_PROVIDERS = 32

/**
 * 清洗国服跨渠道容灾目标供应商列表：
 * - `undefined` 或非数组：回落 `fallback`；
 * - 显式空数组 `[]`：保留为 `[]`（关闭自动容灾，绝不回落默认）；
 * - 严格剔除自环 `'buddy'`、去重保序，并仅放行支持对话的有效供应商。
 */
export function sanitizeCnFailoverProviders(
  raw: unknown,
  fallback: readonly string[] = DEFAULT_CN_FAILOVER_PROVIDERS,
): string[] {
  if (raw === undefined || !Array.isArray(raw)) return [...fallback]
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim().toLowerCase()
    if (id === '' || id === 'buddy' || seen.has(id)) continue
    const provider = findProvider(id)
    if (provider === undefined || !provider.capabilities.chat) continue
    seen.add(id)
    out.push(id)
    if (out.length >= CN_FAILOVER_MAX_PROVIDERS) break
  }
  return out
}

/** 账号池的对外 RPC 面（Worker 通过 stub 调用）。 */
export interface RoutingConfig {
  strategy: RoutingStrategy
  /** `ceiling` 策略的单号消耗占比上限百分比（1–99，默认 80）。 */
  ceilingPct?: number
  /** `pace` 策略无明确过期时刻时的默认兜底估算窗口（小时，1–720，默认 24）。 */
  paceWindowHours?: number
  maxRetries: number
  softCooldownSeconds: number
  autoTaskCron: boolean
  autoRefreshCredential: boolean
  /**
   * 截断续写与动作预告悬停救援开关覆盖（`undefined` = 未覆盖，跟随 `AUTO_CONTINUATION` 环境变量）。
   */
  autoContinuation?: boolean
  /**
   * 国内版每日福利随机错峰窗口开关（默认 `false` 保持 `09:00` / `21:00`；开启后在 `08:00–10:00` 按账号确定性打散）。
   */
  cnTaskJitter?: boolean
  /**
   * 模型 `6004 / 14003` 逐级降级链开关（默认 `false`）。
   * 开启后当目标模型撞限流或整池该模型冷却时，按 `modelFallbackMap` 自动回退（最多 3 跳，受子 Key 白名单约束）。
   */
  modelFallbackEnabled?: boolean
  /** 模型降级映射表：`{ "glm-5.4": ["deepseek-v4.1-flash", "glm-5.3-flash"] }`。 */
  modelFallbackMap?: Record<string, string[]>
  /** 聚合路由是否严格优先调用免费模型（默认 `true`）。 */
  aggregatePreferFree?: boolean
  /** 聚合路由自定义候选优先级：`{ "deepseek-v4-1-flash": ["workbuddy/deepseek-v4.1-flash", "loomy/deepseek-v4.1-flash-1214"] }`。 */
  aggregatePriority?: Record<string, string[]>
  /** 用户新建或覆写成员的自定义聚合分组。 */
  aggregateCustomGroups?: CustomAggregateGroup[]
  /** 用户隐藏（删除）的内置聚合分组键。 */
  aggregateHiddenGroups?: string[]
  /**
   * 国际版 workbuddy 全池失败时是否容灾到国内版 buddy。**默认 `false`（关闭）**。
   *
   * 2026-12-24 事故：国际服限流时自动把 12 个 global 账号的流量瞬时灌到
   * 4 个 CN 账号（2 分钟 244 次请求 / 1.07 亿 input tokens），随后 4 个 CN
   * 会话的 refresh token 被上游集中吊销。明确关闭这条单向容灾，避免跨渠道
   * 把风控压力放大到国服；反向（buddy→workbuddy）仍保留。
   */
  intlToCnFailover?: boolean
  /**
   * 国内版 buddy 不可用、限流或触发 12153 止损熔断时的跨渠道容灾目标供应商列表（按优先级排序）。
   * - 未设置（`undefined`）：默认 `['workbuddy']`（兼容历史行为）；
   * - 空数组 `[]`：显式关闭自动容灾；
   * - 自定义列表：按顺序逐家探测健康可用且支持该模型的备用供应商。
   */
  cnFailoverProviders?: string[]
}

/** 持久化在 DO 存储中的数据面 CORS 白名单配置（多 isolate 共享、重启不丢）。 */
export interface PersistedCorsConfig {
  enabled: boolean
  origins: string[]
  maxAge: number
}

/**
 * 防封（风控规避）配置。**全部即时生效**，改完不用重启 —— 面板写 DO，网关照读。
 *
 * ## ⚠️ 为什么单独于 {@link RoutingConfig} 一个键
 *
 * 两者的**受众**不同：`RoutingConfig` 影响「用哪个号」，`SafetyConfig` 影响
 * 「请求长什么样」。混在一个键里会让「只想调限速」的写入也必须携带路由字段，
 * 一旦某次合并写漏字段就会把路由策略悄悄重置。
 *
 * ## ⚠️ 默认值来自环境变量（不是硬编码）
 *
 * 本项目原先只有环境变量能配这些，已有部署依赖那一套。故 `getSafetyConfig()`
 * 在**没有存过值**时回落到 `resolveMaxContextMessages` / `resolveBurnRate`，
 * 保证「升级到有面板的版本」不会把一个原本配好的部署悄悄改回默认。
 *
 * ## ⚠️ `0` 的语义各不相同，每个字段都在注释里写清
 */
export interface SafetyConfig {
  /** 国内版池级保守模式。只对国内版生效，不允许单账号覆盖。 */
  limitChat: boolean
  /**
   * 会话链：补 `x-b3-*` 三件套与 `x-conversation-*` 链。
   *
   * 关掉 = 退回「孤立请求」形态（更像脚本、更不像官方客户端）。
   * 默认 **true** —— 复盘里这是 P1 的核心对抗项。
   */
  sessionTrace: boolean
  /** 单请求消息数上限。**`0` = 不限制**（不是「默认值」）。 */
  maxContextMessages: number
  /** 消耗速率熔断的观察窗口（ms）。**`0` = 关闭检测**。 */
  burnRateWindowMs: number
  /** 消耗速率熔断的阈值（百分比）。**`0` = 关闭检测**。 */
  burnRateThresholdPct: number
  /**
   * 每账号 QPS 上限。**`0` = 不限速**（默认）。
   *
   * ⚠️ 限速是「刹车」不是「加速」：开启后同一账号的上游请求会被**排队**，
   * 吞吐必然下降。只在被 429 咬过之后才值得开。
   */
  rateLimitQps: number
  /** 每次上游请求前的随机抖动上限（ms）。**`0` = 不抖动**（默认）。 */
  rateJitterMs: number
  /**
   * 是否启用**模型级冷却**。默认 `true`（保持既有行为）。
   *
   * ## 为什么要这个开关（用户 2026-10-22 明确要求）
   *
   * 用户原话：「为啥又冷却，不能加个开关让我把冷却关了吗，实际上完全没有冷却」。
   *
   * 这个判断是对的，而且我方确实在**过度锁模型**：实测面板上 3 个 workbuddy 账号
   * 同时挂着 `deepseek-v4.1-flash` 的 **5 小时**模型级冷却（上游 `6004` 说
   * 「19:34 重置」，我们就照锁到 19:34），而 qodercn 那个 `dfmodel` 冷却期内
   * **直接打上游 3/3 全 200** —— 冷却与被冷却对象的真实可用性**完全脱钩**。
   *
   * 根因不是某条判据写错，而是**惩罚粒度选错了**：
   * - 模型级冷却把「一次请求失败」放大成「这个 (账号,模型) 组合在 N 小时内不可用」；
   * - `absent` 阶梯一升就是 2min → 30min → 2h → 6h → 24h；
   * - 400 系列带上游墙钟时更狠（上游给的是**最坏**恢复时刻，我们当成了**必然**）；
   * - 而实测这些 429 / 10605 大多是**瞬时排队**，几秒后同一请求就能成功。
   *
   * ⇒ 关掉后：失败的请求照样如实报错、照样换号、照样记日志，
   * **只是不再把模型锁起来**。
   *
   * ⚠️ 关掉的代价（不能只讲好处）：那个模型会在**每次**请求里重新尝试。
   * 上游持续失败时，用户每次都要等一次失败往返，而不是立刻拿到「稍后重试」。
   * 对单账号池这正是用户想要的（多试几次往往就通了）；
   * 对多账号池，`breaker` / `until` 这些**账号级**维度仍然生效，不会失控。
   *
   * ⚠️ **只影响 `model` 维度**。`until` / `breakerUntil` / `degradeUntil` /
   * `restrictedUntil` / `session_dead` 一概不受影响 —— 那些是「账号真的有问题」，
   * 与「某个模型这一瞬间排队」是两回事。
   */
  modelCooldownEnabled: boolean
}

/**
 * `lastUsedAt` 的写回精度。
 *
 * 面板展示的是相对时间（「3 分钟前」），60 秒精度完全够用；
 * 而每次写回都要把**全部子密钥记录**整体序列化 —— 不值得为每个请求付这笔钱。
 */
const LAST_USED_AT_RESOLUTION_MS = 60_000

// Node 同一运行时下各分片共用 SQLite。仅共享写入版本，账号快照始终属于各自的 DO。
const accountVersions = new WeakMap<Env, Map<string, number>>()

interface PoolStats {
  at: number
  validUntil: number
  disabled: number
  cooling: number
  healthy: number
  exempt: number
  scale: number
  modelCooldownEnabled: boolean
}

/** 在同一统计时刻撤销旧记录、加入新记录。已删除的最早截止时间最多引发一次提前重算。 */
function countAccount(stats: PoolStats, state: AccountState, delta: 1 | -1): void {
  if (state.disabled) {
    stats.disabled += delta
    return
  }
  // 限制波次分母只扣除停用、账号冷却、熔断和降权，受限账号本身仍计入。
  const until = Math.max(state.until, state.breakerUntil, state.degradeUntil)
  if (isActive(until, stats.at)) stats.validUntil = Math.min(stats.validUntil, until)
  else stats.scale += delta

  if (!healthy(state, stats.at)) {
    stats.cooling += delta
    const end = Math.max(until, state.restrictedUntil, state.refreshBackoffUntil ?? 0)
    if (isActive(end, stats.at)) stats.validUntil = Math.min(stats.validUntil, end)
    return
  }
  if (state.safetyOverride?.modelCooldownEnabled ?? stats.modelCooldownEnabled) {
    const end = modelCooldownUntil(state)
    if (isActive(end, stats.at)) {
      stats.exempt += delta
      stats.validUntil = Math.min(stats.validUntil, end)
      return
    }
  }
  stats.healthy += delta
}

/**
 * 每个 DO 仅持有本分片的一份归一化快照，供应商桶只存引用。
 * 读者不得修改快照，写入成功后整体替换单条；不按请求、模型或时间累积缓存。
 */
class AccountIndex {
  readonly byUid = new Map<string, AccountState>()
  readonly byProvider = new Map<string, Map<string, AccountState>>()
  private summary?: PoolStats
  private readonly reordered = new Set<string>()
  skippedRows = 0

  constructor(public version: number, public sqlVersion: number) {}

  set(state: AccountState): void {
    const old = this.byUid.get(state.uid)
    if (old !== undefined && this.summary) countAccount(this.summary, old, -1)
    this.byUid.set(state.uid, state)
    if (old !== undefined && old.provider !== state.provider) {
      this.removeProviderEntry(old)
      this.reordered.add(state.provider)
    }
    let bucket = this.byProvider.get(state.provider)
    if (!bucket) {
      bucket = new Map()
      this.byProvider.set(state.provider, bucket)
    }
    bucket.set(state.uid, state)
    if (this.summary) countAccount(this.summary, state, 1)
  }

  candidates(provider: string): Iterable<AccountState> {
    if (provider === '') return this.byUid.values()
    const bucket = this.byProvider.get(provider)
    if (!bucket) return []
    // 供应商迁移不改变 SQLite 行序。批量迁移后按原顺序重建一次，保持抽签区间不变。
    if (this.reordered.delete(provider)) {
      bucket.clear()
      for (const state of this.byUid.values()) {
        if (state.provider === provider) bucket.set(state.uid, state)
      }
    }
    return bucket.values()
  }

  delete(uid: string): void {
    const old = this.byUid.get(uid)
    if (old === undefined) return
    if (this.summary) countAccount(this.summary, old, -1)
    this.byUid.delete(uid)
    this.removeProviderEntry(old)
  }

  private removeProviderEntry(state: AccountState): void {
    const bucket = this.byProvider.get(state.provider)!
    bucket.delete(state.uid)
    if (bucket.size === 0) {
      this.byProvider.delete(state.provider)
      this.reordered.delete(state.provider)
    }
  }

  stats(now: number, modelCooldownEnabled = this.summary?.modelCooldownEnabled ?? true): PoolStats {
    const current = this.summary
    if (current && current.modelCooldownEnabled === modelCooldownEnabled &&
        now >= current.at && now < current.validUntil) return current
    const summary: PoolStats = {
      at: now, validUntil: Infinity, modelCooldownEnabled,
      healthy: 0, disabled: 0, cooling: 0, exempt: 0, scale: 0,
    }
    for (const state of this.byUid.values()) countAccount(summary, state, 1)
    this.summary = summary
    return summary
  }
}

function prunedCopy(state: AccountState, now: number): AccountState {
  const copy = structuredClone(state)
  pruneExpired(copy, now, MODEL_COST_TTL_MS)
  return copy
}

/** 媒体路由允许零余额兜底。受锁永久号不能通过展示观测变成零余额或临期号。 */
function wouldBypassPermanentLock(state: AccountState, display: NonNullable<AccountState['displayBalance']>, now: number): boolean {
  const trusted = resolveEffectiveCredits(state, now)
  if (trusted.credits <= 0 || trusted.expiring > 0) return false
  const shown = resolveEffectiveCredits(display, now)
  return shown.credits <= 0 || shown.expiring > 0
}

type HistoricalBalance = {
  at: number; credits: number; expiring: number; earliest_expiry: number; expiry_buckets: string; unit: string; provider: string
}

function historicalBuckets(row: HistoricalBalance): ExpiryBucket[] | undefined {
  const buckets = parseExpiryBuckets(row.expiry_buckets)
  if (buckets.length) return buckets
  if (row.expiring > 0 && row.earliest_expiry > 0) return [{ expiry: row.earliest_expiry, amount: row.expiring }]
  return row.expiring === 0 && row.expiry_buckets === '[]' ? [] : undefined
}

/** 覆盖当前余额前先恢复旧采样和独立峰值，再用扣费后的剩余量限制历史批次。 */
function restoreExpiryBaselines(sql: SqlStorage, state: AccountState): void {
  const missing = state.samples.filter(s => s.expiryBuckets === undefined)
  const peak = state.ceilingPeakCredits
  const missingPeak = peak !== undefined && state.ceilingPeakExpiryBuckets === undefined
  if (!missing.length && !missingPeak) return
  const unit = normalizeBalanceUnit(state.balanceUnit, state.provider)
  const held = state.expiryBuckets ?? (state.creditsExpiring > 0 && state.creditsEarliestExpiry > 0
    ? [{ expiry: state.creditsEarliestExpiry, amount: state.creditsExpiring }] : [])
  if (missing.length) {
    const rows = sql.exec<HistoricalBalance>(
      `SELECT at, credits, expiring, earliest_expiry, expiry_buckets, unit, provider FROM credit_snapshots
       WHERE realm = ? AND uid = ? AND at IN (${missing.map(() => '?').join(',')}) ORDER BY id DESC`,
      state.realm, state.uid, ...missing.map(s => s.at),
    ).toArray()
    // 仅无批次信息的旧点参与配对。已确认的空桶也不能消耗同毫秒的快照。
    for (const sample of missing.reverse()) {
      const index = rows.findIndex(r => r.at === sample.at && round6(r.credits) === sample.credits &&
        normalizeBalanceUnit(r.unit, r.provider) === unit)
      if (index < 0) continue
      const buckets = historicalBuckets(rows.splice(index, 1)[0]!)
      if (buckets) sample.expiryBuckets = buckets
    }
    const last = state.samples.at(-1)
    if (last && last.expiryBuckets === undefined && last.credits === state.credits) {
      last.expiryBuckets = held
    }
  }
  if (missingPeak && state.samples.length) {
    // 六条风控采样可能已滚过峰值。旧版无重置时间时，用最后采样之前最近的同单位峰值快照。
    const resetAt = state.ceilingPeakResetAt ?? 0
    const sample = state.samples.find(s => s.at >= resetAt && s.credits === peak)
    if (sample?.expiryBuckets !== undefined) {
      state.ceilingPeakExpiryBuckets = sample.expiryBuckets
    } else {
      const row = sql.exec<HistoricalBalance>(
        `SELECT at, credits, expiring, earliest_expiry, expiry_buckets, unit, provider FROM credit_snapshots
         WHERE realm = ? AND uid = ? AND at >= ? AND at <= ? AND credits >= ?
           AND (unit = ? OR (unit = '' AND provider = ?)) ORDER BY at DESC, id DESC LIMIT 1`,
        state.realm, state.uid, resetAt, state.samples.at(-1)!.at, peak, unit, state.provider,
      ).toArray()[0]
      if (row && normalizeBalanceUnit(row.unit, row.provider) === unit) {
        const buckets = historicalBuckets(row)
        if (buckets) state.ceilingPeakExpiryBuckets = buckets
      }
    }
  }
  const restored = new Set<number>()
  for (const sample of missing) for (const b of sample.expiryBuckets ?? []) restored.add(b.expiry)
  if (missingPeak) for (const b of state.ceilingPeakExpiryBuckets ?? []) restored.add(b.expiry)
  for (const expiry of restored) {
    limitExpiryResidue(state, expiry, held.find(b => b.expiry === expiry)?.amount ?? 0)
  }
}

/** 消费掉的旧额度不可能再到期，即使随后补发同一到期时刻的新额度。 */
function limitExpiryResidue(state: AccountState, expiry: number, left: number): void {
  const limit = (buckets: ExpiryBucket[]) => buckets
    .map(b => b.expiry === expiry && b.amount > left ? { expiry, amount: left } : b)
    .filter(b => b.amount > 0)
  for (const sample of state.samples) {
    if (sample.expiryBuckets) sample.expiryBuckets = limit(sample.expiryBuckets)
    if (sample.expiryRounding?.expiry === expiry) delete sample.expiryRounding
  }
  if (state.ceilingPeakExpiryBuckets) state.ceilingPeakExpiryBuckets = limit(state.ceilingPeakExpiryBuckets)
  if (state.ceilingPeakExpiryRounding?.expiry === expiry) delete state.ceilingPeakExpiryRounding
}

/** 到期桶被刷新或扣费移除时，同步调整风控基线，避免下次刷新再把同一笔过期当作消费。 */
function settleExpiredBaseline(
  sql: SqlStorage, state: AccountState, expired: number, now: number, adjusted?: ReturnType<typeof codeArtsExpiryAdjustment>,
): void {
  restoreExpiryBaselines(sql, state)
  if (adjusted && adjusted.expired > expired && state.expiryBuckets) {
    const extra = { expiry: adjusted.expiry, amount: round6(adjusted.expired - expired) }
    // 只为本次结算还原已确认的到期量。若首批原已归零，必须有该批的独立持有证据。
    const held = state.expiryBuckets.find(b => b.expiry === extra.expiry)
    const restore = (buckets: ExpiryBucket[], rounding?: ExpiryBucket) => {
      if (!held) return rounding?.expiry === extra.expiry ? [extra, ...buckets] : buckets
      return buckets.map(b => b.expiry === held.expiry && b.amount === held.amount
        ? { expiry: b.expiry, amount: round6(b.amount + extra.amount) } : b)
    }
    for (const s of state.samples) if (s.expiryBuckets) s.expiryBuckets = restore(s.expiryBuckets, s.expiryRounding)
    if (state.ceilingPeakExpiryBuckets) {
      state.ceilingPeakExpiryBuckets = restore(state.ceilingPeakExpiryBuckets, state.ceilingPeakExpiryRounding)
    }
    state.expiryBuckets = restore(state.expiryBuckets, extra)
  }
  expired = adjusted?.expired ?? expired
  if (expired <= 0) return
  const due = state.expiryBuckets?.filter(b => b.expiry <= now) ??
    [{ expiry: state.creditsEarliestExpiry, amount: expired }]
  // 缺失快照且无法确认批次归属的高余额旧点，不能作为消费起点。
  const baseline = round6(state.credits - expired)
  const known = state.samples.filter(s => s.expiryBuckets !== undefined || s.credits <= baseline)
  state.samples = adjustSamplesForExpiredDrop(known, expired, now, due)
  if (state.ceilingPeakCredits !== undefined) {
    state.ceilingPeakCredits = round6(state.ceilingPeakCredits - expiredPeakDrop(state, now, expired))
  }
  for (const b of due) limitExpiryResidue(state, b.expiry, 0)
}

export class AccountPoolDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    let versions = accountVersions.get(env)
    if (!versions) {
      versions = new Map()
      accountVersions.set(env, versions)
    }
    this.versions = versions
    // 建表必须完成后再放行任何请求，否则首次调用会撞上不存在的表。
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage.sql, ctx.storage)
    })
  }

  /** 账号与凭据共用 DO 分片名。Node 共库时也必须按 (uid, realm) 操作，旧实例缺省 cn。 */
  private get realm(): string {
    const name = (this.ctx as { id?: { name?: string } }).id?.name
    return typeof name === 'string' && name !== '' ? name : 'cn'
  }

  private readonly versions: Map<string, number>
  private accountIndex?: AccountIndex

  private cachedAccounts(realm: string): AccountIndex | undefined {
    const index = this.accountIndex
    if (realm !== this.realm || !index) return undefined
    if (
      index.version !== this.versions.get(realm) ||
      index.sqlVersion !== accountTableVersion(this.ctx.storage.sql, realm)
    ) {
      this.accountIndex = undefined
    }
    return this.accountIndex
  }

  private accounts(realm: string): AccountIndex {
    const cached = this.cachedAccounts(realm)
    if (cached) return cached
    const sqlVersion = accountTableVersion(this.ctx.storage.sql, realm)
    const rows = listAccounts(this.ctx.storage.sql, realm)
    const index = new AccountIndex(this.versions.get(realm) ?? 0, sqlVersion)
    for (const raw of rows) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        index.skippedRows += 1
        console.warn(
          `[pool] 跳过损坏的账号状态 JSON（realm=${realm}）：`,
          error instanceof Error ? error.message : String(error),
        )
        continue
      }
      const state = normalizeAccountState(parsed, realm)
      if (state !== undefined) {
        if (realm === this.realm) this.restorePeakOnRead(state)
        index.set(state)
      } else index.skippedRows += 1
    }
    // 非本分片仍由所属 DO 管理。无有效 uid 或损坏的历史行照旧计入 total、跳过选号，不缓存残缺索引。
    if (realm === this.realm && rows.length === index.byUid.size) {
      // 旧峰值补全可能在加载过程中推进了本分片的写入版本。
      index.version = this.versions.get(realm) ?? index.version
      index.sqlVersion = accountTableVersion(this.ctx.storage.sql, realm)
      this.versions.set(realm, index.version)
      this.accountIndex = index
    }
    return index
  }

  /** 仅在 SQL 成功后通知已预热的分片。其他实例下次访问时重新加载，本实例只更新一行。 */
  private accountChanged(realm: string, uid: string, prevSqlVersion: number, raw?: string): void {
    const version = this.versions.get(realm)
    const nextSqlVersion = accountTableVersion(this.ctx.storage.sql, realm)
    if (version === undefined) return
    const current = this.accountIndex
    const index =
      realm === this.realm &&
      current !== undefined &&
      current.version === version &&
      current.sqlVersion === prevSqlVersion
        ? current
        : undefined
    this.versions.set(realm, version + 1)
    if (!index) {
      if (realm === this.realm) this.accountIndex = undefined
      return
    }
    if (raw === undefined) {
      index.delete(uid)
    } else {
      // 以实际落盘的 JSON 隔离 RPC 入参、返回对象及嵌套引用。
      const state = normalizeAccountState(JSON.parse(raw))
      if (state === undefined) {
        this.accountIndex = undefined
        return
      }
      index.set(state)
    }
    index.version = version + 1
    index.sqlVersion = nextSqlVersion
  }

  private writeAccount(state: AccountState, now: number): void {
    // 强制对齐分片 realm，防止外部传入错位 realm 污染跨分片数据。
    let aligned: AccountState = state.realm === this.realm ? state : { ...state, realm: this.realm }
    if (aligned.coolKind !== 'hard' && aligned.hardBalancePendingSince !== undefined) {
      aligned = { ...aligned, hardBalancePendingSince: undefined }
    }
    const raw = JSON.stringify(aligned)
    const prevSqlVersion = accountTableVersion(this.ctx.storage.sql, this.realm)
    persistAccount(this.ctx.storage.sql, aligned.uid, this.realm, raw, now)
    this.accountChanged(this.realm, aligned.uid, prevSqlVersion, raw)
  }

  /** 仅补全旧字段或更新展示余额时，不改写上一笔可信操作的时间。 */
  private writeWithoutAdvancingTime(state: AccountState): void {
    const row = this.ctx.storage.sql.exec<{ updated_at: number }>(
      'SELECT updated_at FROM accounts WHERE realm = ? AND uid = ?', this.realm, state.uid,
    ).one()
    this.writeAccount(state, row.updated_at)
  }

  /** 写入 / 覆盖一个账号的完整状态。 */
  async upsertAccount(state: AccountState, now: number): Promise<void> {
    this.writeAccount(state, now)
  }

  async getAccount(uid: string): Promise<AccountState | undefined> {
    let state = this.readState(uid)
    // 旧库可能在空池时就写过 buddyIdMigrated。按现存记录判定，保留旧键和明确的国际凭据。
    if (this.realm === 'cn' && state?.provider === 'workbuddy') {
      const stored = readCredential(this.ctx.storage.sql, uid, this.realm)
      let cred: ProviderCredential | undefined
      try {
        cred = await this.getCredential(uid) as ProviderCredential | undefined
      } catch {
        console.warn('[pool] 旧账号凭据不可读，保留原供应商')
        return state
      }
      if (stored !== readCredential(this.ctx.storage.sql, uid, this.realm)) return this.getAccount(uid)
      state = this.readState(uid)
      if (state && cred?.extras?.realm !== 'global' && migrateBuddyProviderId(state, cred?.extras?.domain)) {
        state.provider = 'buddy'
        this.writeWithoutAdvancingTime(state)
      }
    }
    if (state) this.restorePeakOnRead(state)
    return state
  }

  private restorePeakOnRead(state: AccountState): void {
    if (state.ceilingPeakCredits === undefined || state.ceilingPeakExpiryBuckets !== undefined) return
    restoreExpiryBaselines(this.ctx.storage.sql, state)
    if (state.ceilingPeakExpiryBuckets !== undefined) this.writeWithoutAdvancingTime(state)
  }

  /** 所有读改写操作都在独立副本上进行，SQL 写入失败不会污染索引。单条冷读无需预热整个池。 */
  private readState(uid: string, realm = this.realm): AccountState | undefined {
    const index = this.cachedAccounts(realm)
    if (index) {
      const state = index.byUid.get(uid)
      return state === undefined ? undefined : structuredClone(state)
    }
    const raw = readAccount(this.ctx.storage.sql, uid, realm)
    return raw === undefined ? undefined : normalizeAccountState(JSON.parse(raw), realm)
  }

  /** 列出某 realm 的全部账号（惰性剪枝过期条目）。 */
  async listAccounts(realm: string, now: number): Promise<AccountState[]> {
    // 只检查当前分片旧供应商桶，已迁移账号会自动移出。
    if (realm === 'cn' && this.realm === realm) {
      const legacy = this.accounts(realm).byProvider.get('workbuddy')
      if (legacy) for (const uid of legacy.keys()) await this.getAccount(uid)
    }

    const out: AccountState[] = []
    for (const state of this.accounts(realm).byUid.values()) out.push(prunedCopy(state, now))
    // 面板和媒体路由共用此列表。未开锁时整组展示，不随旧可信桶的到期切换观测。
    if (out.some(a => a.displayBalance)) {
      const locks = await this.getPermanentLocks()
      for (const a of out) {
        const display = a.displayBalance
        if (!display) continue
        delete a.displayBalance
        if (locks[a.provider] === true && wouldBypassPermanentLock(a, display, now)) continue
        Object.assign(a, display)
      }
    }
    return out
  }

  /** 删除账号（连带其会话绑定与凭据内存缓存）。 */
  async removeAccount(uid: string): Promise<void> {
    const prevSqlVersion = accountTableVersion(this.ctx.storage.sql, this.realm)
    deleteAccount(this.ctx.storage.sql, uid, this.realm)
    this.accountChanged(this.realm, uid, prevSqlVersion)
    this.recentlyPicked.delete(uid)
    this.credentialCache.delete(uid)
    if (this.realm === 'cn') await this.ctx.storage.delete(`buddy:chat:${uid}`)
    this.ctx.storage.sql.exec('DELETE FROM sessions WHERE uid = ?', uid)
    // ⚠️ 连带清掉指向它的「指定账号」：否则「只用它」会让该供应商永远报
    // 「指定的账号不存在」，而用户已经不记得设过指定了。
    const pins = await this.getPins()
    let changed = false
    for (const [provider, pin] of Object.entries(pins)) {
      if (pin.uid === uid) {
        delete pins[provider]
        changed = true
      }
    }
    if (changed) await this.ctx.storage.put(ACCOUNT_PINS_KEY, pins)
    // ⚠️ 刻意保留 accountNotes[uid]：同一账号删除后重新扫码/导入登录（同 uid）时自动恢复备注。
  }

  /** 指定账号和会话优先命中；普通候选按付费档、近期使用情况、路由策略依次比较。 */
  async pick(request: PickRequest): Promise<PickResult | undefined> {
    const { realm, model, exclude, now } = request
    if (await this.wafGateActive(now)) return undefined

    const provider = request.provider ?? ''
    const requestPin = request.pinned?.trim()
    const until = provider === 'buddy' || provider === '' ? await this.buddyPausedUntil(now) : 0
    const buddyPaused = until > 0 && !(requestPin && provider === 'buddy' && until === request.probeUntil)
    if (buddyPaused && provider === 'buddy') return undefined
    const pin: AccountPin | undefined = requestPin
      ? { uid: requestPin, mode: 'only' }
      : provider === '' ? undefined : (await this.getPins())[provider]
    const free = typeof request.isFreeModel === 'boolean'
      ? request.isFreeModel
      : isConfirmedZeroCostModel(provider || 'buddy', model)
    const permanentLocks = await this.getPermanentLocks()
    const safety = await this.getSafetyConfig()
    const requiresPaid = typeof request.requiresPaid === 'boolean'
      ? request.requiresPaid
      : (provider === '' || provider === 'buddy' || provider === 'workbuddy') &&
        isExclusiveProModel(model, await this.getExclusiveModels())
    // 重启后须读回持久化策略。所有 await 在访问账号之前结束，筛选和轮转记账之间不让出执行权。
    const config = await this.routingConfig()
    const index = this.accounts(realm)
    const excluded = exclude.length > 0 ? new Set(exclude) : undefined
    const rules = { now, model, free, permanentLocks, expiringStrict: request.expiringStrict }
    const block = (state: AccountState) => buddyPaused && state.provider === 'buddy' ? 'paused' : candidateBlock(
      state, rules, state.safetyOverride?.modelCooldownEnabled ?? safety.modelCooldownEnabled,
    )

    // 直接按 uid 查找，既不遍历其他供应商，也能区分「不属于该供应商」与「不存在」。
    if (pin !== undefined) {
      const state = index.byUid.get(pin.uid)
      let reason: string
      if (!state) {
        reason = '账号不存在（可能已被删除，或不在这个分片）'
      } else if (provider !== '' && state.provider !== provider) {
        reason = `它属于供应商「${state.provider}」，不是这次请求的「${provider}」`
      } else {
        const tried = excluded?.has(state.uid) === true
        const blocked = tried ? undefined : block(state)
        if (!tried && !blocked) return this.picked(state, now)
        reason = blocked === 'paused' ? '国内版会话吊销保护已暂停派发' : blocked === 'expired'
          ? '该账号已无即将过期的积分（严格临期模式）'
          : unavailableReason(state, now, model, {
              excluded: tried, permLocked: blocked === 'locked', isFreeModel: free,
            })
      }
      if (pin.mode === 'only') {
        const unavailable: PinnedUnavailable = {
          pinnedUnavailable: true, pinnedUid: pin.uid,
          pinnedLabel: state?.nickname ?? '', pinnedReason: reason,
        }
        return unavailable as unknown as PickResult
      }
    }
    if (request.preferred) {
      const state = index.byUid.get(request.preferred)
      if (state && (provider === '' || state.provider === provider) &&
          !excluded?.has(state.uid) && !block(state)) return this.picked(state, now)
    }

    let locked = 0
    let expired = 0
    const strategy = request.expiringOnly === true || request.expiringStrict === true ? 'expiry' : config.strategy
    const chosen = selectScheduledAccount(
      index.candidates(provider),
      { strategy, now, paceWindowHours: config.paceWindowHours, ceilingPct: config.ceilingPct },
      (uid) => this.recentlyPicked.get(uid) ?? 0,
      (state, lastPicked) => {
        if (excluded?.has(state.uid)) return undefined
        const blocked = block(state)
        if (blocked === 'expired') expired += 1
        if (blocked === 'locked') locked += 1
        if (blocked) return undefined
        // 付费档优先于防惊群。全为免费号或全在摊开窗口内时，仍在最佳可用档内派发。
        const freeTier = requiresPaid && state.isPaid === false ? 2 : 0
        return freeTier + (now - lastPicked < SPREAD_WINDOW_MS ? 1 : 0)
      },
    )
    if (chosen) return this.picked(chosen, now)
    if (expired > 0) return { expiringCreditsExhausted: true, lockedSkipped: expired } as PickResult
    if (locked > 0) return { lockedByPermanent: true, lockedSkipped: locked } as PickResult
    return undefined
  }

  /**
   * 缓存的系统路由与调度配置（避免每次 pick 高频读 storage）。
   */
  private cachedRoutingConfig?: RoutingConfig
  private cachedSafetyConfig?: SafetyConfig
  private cachedExclusiveModels?: string[] | null
  private cachedCorsConfig?: PersistedCorsConfig | null
  private cachedPersonaConfig?: Partial<PersonaBrokerConfig> | null
  private cachedUnifiedModelsConfig?: UnifiedModelsConfig
  private cachedGatewayMiddlewareConfig?: GatewayMiddlewareConfig
  /** 「暗中偷换模型」有界内存统计器（纯内存汇聚，不落 SQLite，避免高频写盘）。 */
  private readonly swapStatsCollector = new SwapStatsCollector()

  /** 读取当前分片已同步的动态 Pro 专属模型列表（未同步过返回 `undefined`，触发冷启动兜底表）。 */
  async getExclusiveModels(): Promise<string[] | undefined> {
    if (this.cachedExclusiveModels !== undefined) {
      return this.cachedExclusiveModels === null ? undefined : this.cachedExclusiveModels
    }
    const raw = await this.ctx.storage.get<unknown>('exclusiveModels')
    if (!Array.isArray(raw)) {
      this.cachedExclusiveModels = null
      return undefined
    }
    const list = raw
      .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      .map((x) => normalizeModelForTierCheck(x))
    this.cachedExclusiveModels = list
    return list
  }

  /** 更新当前分片从 `/v2/models` 同步到的 `accessMode === 'exclusive'` 模型列表。 */
  async setExclusiveModels(models: string[]): Promise<void> {
    const normalized = [
      ...new Set(
        models
          .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
          .map((x) => normalizeModelForTierCheck(x)),
      ),
    ]
    await this.ctx.storage.put('exclusiveModels', normalized)
    this.cachedExclusiveModels = normalized
  }

  /**
   * 解密凭据的内存缓存（避免每次对话高频执行 SQLite 读取与 AES-GCM 解密，节约 CPU 预算）。
   */
  private credentialCache = new Map<string, { ciphertext: string; value: unknown }>()

  /**
   * 最近一次选中该账号的时刻（**进程内**，不落存储）。
   *
   * ⚠️ 刻意只在内存里：① 每个 pick 都写存储会白烧 Free 计划的 DO 行写入配额；
   * ② DO 实例被回收后重置「只是少摊开一次」，不是正确性问题
   *（最坏情形退化成原来的加权随机）。
   */
  private recentlyPicked = new Map<string, number>()

  private picked(state: AccountState, now: number): PickResult {
    const result = prunedCopy(state, now)
    this.recentlyPicked.set(state.uid, now)
    return { uid: state.uid, state: result }
  }

  /**
   * 读**供应商面板设置**（顺序 + 是否启用）。
   *
   * ## 语义（用户 2026-10-07 明确）
   *
   * - **关闭供应商 = 彻底关掉**：该家的模型从 `/v1/models` 消失、
   *   `/v1/chat/completions` 也拒绝路由到它（故这里是**服务端**状态，
   *   不是浏览器 localStorage —— 后者只在面板生效，API 仍可调用）。
   * - **排序只影响面板展示顺序**，**不**改变默认供应商
   *   （裸模型名仍回落到 `DEFAULT_PROVIDER`）—— 那会悄悄改掉既有请求的路由。
   *
   * ⚠️ 存在 `cn` 分片的 DO 里当**全局**设置用：它描述的是「面板怎么显示」，
   * 与 realm 无关；按 realm 各存一份会让两个分片显示不一致。
   */
  async getProviderSettings(): Promise<{ order: string[]; disabled: string[] }> {
    const raw = await this.ctx.storage.get<{ order?: unknown; disabled?: unknown }>('providerSettings')
    const order = Array.isArray(raw?.order) ? raw!.order.filter((x): x is string => typeof x === 'string') : []
    const disabled = Array.isArray(raw?.disabled)
      ? raw!.disabled.filter((x): x is string => typeof x === 'string')
      : []
    return { order, disabled }
  }

  /**
   * 写入**单账号**的防封覆盖（`AccountState.safetyOverride`）。
   *
   * ## 语义：只写调用方真正提供的字段（与 `setSafetyConfig` 同一纪律）
   *
   * - 字段**不出现** ⇒ 保持原样；
   * - 字段显式给 `null` ⇒ **删除该覆盖**，回到「沿用全局」。
   *
   * ⚠️ 为什么需要 `null` 这条路径：用户给某个账号调过设置后，
   * 唯一的「恢复默认」办法就是删掉那一条。若只能写值，
   * 用户就只能手动填一个"看起来像默认值"的数字 ——
   * 而全局默认将来一改，它就不再等于默认了（静默偏离）。
   *
   * ## ⚠️ 校验必须在这里（写入侧）
   *
   * 读路径（`resolveSafetyFor`）刻意不校验，否则"越界时用谁"又是一份判据。
   * 故越界值必须在这里挡住，并**如实告诉调用方哪些被拒**（不能静默吞）。
   */
  async setAccountSafety(
    uid: string,
    patch: Record<string, unknown>,
  ): Promise<{ override: SafetyOverride; rejected: string[] } | undefined> {
    const state = this.readState(uid)
    if (state === undefined) return undefined

    const next: SafetyOverride = { ...(state.safetyOverride ?? {}) }
    const rejected: string[] = []
    const num = (v: unknown, min: number, max: number): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined

    // ⚠️ 布尔：`true` / `false` 都是合法覆盖值（`false` 是"关闭"，最常用）。
    for (const key of ['sessionTrace', 'modelCooldownEnabled'] as const) {
      if (!(key in patch)) continue
      const v = patch[key]
      if (v === null) delete next[key]
      else if (typeof v === 'boolean') next[key] = v
      else rejected.push(key)
    }
    for (const [key, min, max] of [
      ['maxContextMessages', 0, 100_000],
      ['burnRateWindowMs', 0, 86_400_000],
      ['burnRateThresholdPct', 0, 100],
      ['rateLimitQps', 0, 50],
      ['rateJitterMs', 0, 10_000],
    ] as const) {
      if (!(key in patch)) continue
      const v = patch[key]
      if (v === null) delete next[key]
      else {
        const n = num(v, min, max)
        // ⚠️ `0` 是合法值（不限制 / 关闭 / 不限速），绝不能用 `||` 兜底。
        if (n === undefined) rejected.push(key)
        else next[key] = n
      }
    }

    // 全删空 ⇒ 移除整个字段（与「从没设置过」等价，少一个需解释的状态）。
    if (Object.keys(next).length === 0) delete state.safetyOverride
    else state.safetyOverride = next

    this.writeAccount(state, Date.now())
    return { override: next, rejected }
  }

  /** 写供应商面板设置（整体覆盖，调用方负责传完整值）。 */
  async setProviderSettings(input: { order: string[]; disabled: string[] }): Promise<void> {
    await this.ctx.storage.put('providerSettings', {
      order: input.order.filter((x) => typeof x === 'string'),
      disabled: input.disabled.filter((x) => typeof x === 'string'),
    })
  }

  /** 当前路由配置（优先内存缓存，未命中再读 storage）。 */
  private async routingConfig(): Promise<RoutingConfig> {
    return this.cachedRoutingConfig ?? (await this.getRoutingConfig())
  }

  /** 获取系统调度与路由配置。 */
  async getRoutingConfig(): Promise<RoutingConfig> {
    const raw = await this.ctx.storage.get<Partial<RoutingConfig>>('systemRoutingConfig')
    const config: RoutingConfig = {
      strategy: isRoutingStrategy(raw?.strategy) ? raw.strategy : 'expiry',
      ceilingPct: sanitizeCeilingPct(raw?.ceilingPct, DEFAULT_CEILING_PCT),
      paceWindowHours: sanitizePaceWindowHours(raw?.paceWindowHours, DEFAULT_PACE_WINDOW_HOURS),
      maxRetries: typeof raw?.maxRetries === 'number' && raw.maxRetries >= 0 && raw.maxRetries <= 10 ? raw.maxRetries : 3,
      softCooldownSeconds: typeof raw?.softCooldownSeconds === 'number' && raw.softCooldownSeconds >= 10 && raw.softCooldownSeconds <= 3600 ? raw.softCooldownSeconds : 60,
      autoTaskCron: raw?.autoTaskCron !== false,
      autoRefreshCredential: raw?.autoRefreshCredential !== false,
      cnTaskJitter: raw?.cnTaskJitter === true,
      modelFallbackEnabled: raw?.modelFallbackEnabled === true,
      modelFallbackMap: sanitizeModelFallbackMap(raw?.modelFallbackMap),
      aggregatePreferFree: raw?.aggregatePreferFree !== false,
      aggregatePriority: sanitizeAggregatePriority(raw?.aggregatePriority),
      aggregateCustomGroups: sanitizeAggregateCustomGroups(raw?.aggregateCustomGroups),
      aggregateHiddenGroups: sanitizeAggregateHiddenGroups(raw?.aggregateHiddenGroups),
      // 默认关闭：国际服问题不再自动压到国服（见 RoutingConfig 声明）
      intlToCnFailover: raw?.intlToCnFailover === true,
      cnFailoverProviders:
        raw?.cnFailoverProviders === undefined
          ? [...DEFAULT_CN_FAILOVER_PROVIDERS]
          : sanitizeCnFailoverProviders(raw.cnFailoverProviders, DEFAULT_CN_FAILOVER_PROVIDERS),
      ...(typeof raw?.autoContinuation === 'boolean' ? { autoContinuation: raw.autoContinuation } : {}),
    }
    this.cachedRoutingConfig = config
    return config
  }

  /** 更新系统调度与路由配置（`autoContinuation: null` 清除覆盖回落环境变量）。 */
  async setRoutingConfig(
    input: Omit<Partial<RoutingConfig>, 'autoContinuation'> & { autoContinuation?: boolean | null },
  ): Promise<RoutingConfig> {
    const cur = await this.getRoutingConfig()
    const nextAutoCont =
      input.autoContinuation === null
        ? undefined
        : typeof input.autoContinuation === 'boolean'
          ? input.autoContinuation
          : cur.autoContinuation
    const next: RoutingConfig = {
      strategy: isRoutingStrategy(input.strategy) ? input.strategy : cur.strategy,
      ceilingPct:
        input.ceilingPct !== undefined
          ? sanitizeCeilingPct(input.ceilingPct, cur.ceilingPct ?? DEFAULT_CEILING_PCT)
          : (cur.ceilingPct ?? DEFAULT_CEILING_PCT),
      paceWindowHours:
        input.paceWindowHours !== undefined
          ? sanitizePaceWindowHours(input.paceWindowHours, cur.paceWindowHours ?? DEFAULT_PACE_WINDOW_HOURS)
          : (cur.paceWindowHours ?? DEFAULT_PACE_WINDOW_HOURS),
      maxRetries: typeof input.maxRetries === 'number' && input.maxRetries >= 0 && input.maxRetries <= 10 ? input.maxRetries : cur.maxRetries,
      softCooldownSeconds: typeof input.softCooldownSeconds === 'number' && input.softCooldownSeconds >= 10 && input.softCooldownSeconds <= 3600 ? input.softCooldownSeconds : cur.softCooldownSeconds,
      autoTaskCron: typeof input.autoTaskCron === 'boolean' ? input.autoTaskCron : cur.autoTaskCron,
      autoRefreshCredential: typeof input.autoRefreshCredential === 'boolean' ? input.autoRefreshCredential : cur.autoRefreshCredential,
      cnTaskJitter: typeof input.cnTaskJitter === 'boolean' ? input.cnTaskJitter : (cur.cnTaskJitter === true),
      modelFallbackEnabled: typeof input.modelFallbackEnabled === 'boolean' ? input.modelFallbackEnabled : (cur.modelFallbackEnabled === true),
      modelFallbackMap: input.modelFallbackMap !== undefined ? sanitizeModelFallbackMap(input.modelFallbackMap) : (cur.modelFallbackMap ?? {}),
      aggregatePreferFree:
        typeof input.aggregatePreferFree === 'boolean'
          ? input.aggregatePreferFree
          : cur.aggregatePreferFree !== false,
      aggregatePriority:
        input.aggregatePriority !== undefined
          ? sanitizeAggregatePriority(input.aggregatePriority)
          : (cur.aggregatePriority ?? {}),
      aggregateCustomGroups:
        input.aggregateCustomGroups !== undefined
          ? sanitizeAggregateCustomGroups(input.aggregateCustomGroups)
          : (cur.aggregateCustomGroups ?? []),
      aggregateHiddenGroups:
        input.aggregateHiddenGroups !== undefined
          ? sanitizeAggregateHiddenGroups(input.aggregateHiddenGroups)
          : (cur.aggregateHiddenGroups ?? []),
      intlToCnFailover: typeof input.intlToCnFailover === 'boolean' ? input.intlToCnFailover : (cur.intlToCnFailover === true),
      cnFailoverProviders:
        input.cnFailoverProviders !== undefined
          ? sanitizeCnFailoverProviders(input.cnFailoverProviders, cur.cnFailoverProviders ?? DEFAULT_CN_FAILOVER_PROVIDERS)
          : (cur.cnFailoverProviders ?? [...DEFAULT_CN_FAILOVER_PROVIDERS]),
      ...(typeof nextAutoCont === 'boolean' ? { autoContinuation: nextAutoCont } : {}),
    }
    await this.ctx.storage.put('systemRoutingConfig', next)
    this.cachedRoutingConfig = next
    return next
  }

  /**
   * 读取持久化的出口感知「统一模型映射表」（`systemUnifiedModels`）。
   *
   * 默认 `enabled: false, rules: []`，空表绝不自动回填示例数据。
   */
  async getUnifiedModelsConfig(): Promise<UnifiedModelsConfig> {
    if (this.cachedUnifiedModelsConfig !== undefined) {
      return this.cachedUnifiedModelsConfig
    }
    const raw = await this.ctx.storage.get<unknown>('systemUnifiedModels')
    const config = raw === undefined ? defaultUnifiedModelsConfig() : sanitizeUnifiedModelsConfig(raw)
    this.cachedUnifiedModelsConfig = config
    return config
  }

  /**
   * 写入持久化的出口感知「统一模型映射表」（`systemUnifiedModels`），支持整表更新或局部切换 `enabled`。
   */
  async setUnifiedModelsConfig(input: unknown): Promise<UnifiedModelsConfig> {
    if (input === null) {
      const empty = defaultUnifiedModelsConfig()
      await this.ctx.storage.put('systemUnifiedModels', empty)
      this.cachedUnifiedModelsConfig = empty
      return empty
    }
    const cur = await this.getUnifiedModelsConfig()
    let mergedInput: unknown = input
    if (input !== undefined && typeof input === 'object' && !Array.isArray(input)) {
      const obj = input as Record<string, unknown>
      mergedInput = {
        enabled: 'enabled' in obj ? obj.enabled : cur.enabled,
        rules: 'rules' in obj ? obj.rules : cur.rules,
      }
    }
    const next = sanitizeUnifiedModelsConfig(mergedInput)
    await this.ctx.storage.put('systemUnifiedModels', next)
    this.cachedUnifiedModelsConfig = next
    return next
  }

  /**
   * 读取持久化的网关规则化中间件配置（`systemGatewayMiddleware`）。
   *
   * 总开关及全部子能力默认关闭（opt-in），不改变任何既有请求/响应行为。
   */
  async getGatewayMiddlewareConfig(): Promise<GatewayMiddlewareConfig> {
    if (this.cachedGatewayMiddlewareConfig !== undefined) {
      return this.cachedGatewayMiddlewareConfig
    }
    const raw = await this.ctx.storage.get<unknown>('systemGatewayMiddleware')
    const config = raw === undefined ? defaultGatewayMiddlewareConfig() : sanitizeGatewayMiddlewareConfig(raw)
    this.cachedGatewayMiddlewareConfig = config
    return config
  }

  /**
   * 写入持久化的网关规则化中间件配置（`systemGatewayMiddleware`），支持整表更新、局部合并或 `null` 重置。
   */
  async setGatewayMiddlewareConfig(input: unknown): Promise<GatewayMiddlewareConfig> {
    if (input === null) {
      const empty = defaultGatewayMiddlewareConfig()
      await this.ctx.storage.put('systemGatewayMiddleware', empty)
      this.cachedGatewayMiddlewareConfig = empty
      return empty
    }
    const cur = await this.getGatewayMiddlewareConfig()
    const next = mergeGatewayMiddlewareConfig(cur, input)
    await this.ctx.storage.put('systemGatewayMiddleware', next)
    this.cachedGatewayMiddlewareConfig = next
    return next
  }

  /** 记录一次「暗中偷换模型」纯观测告警（有界内存汇聚，绝不阻塞主链路或写入惩罚）。 */
  async recordSwapAlert(alert: SwapAlertEntry): Promise<void> {
    this.swapStatsCollector.recordAlert(alert, { countAsChecked: true })
  }

  /** 读取当前分片汇聚的「暗中偷换模型」统计与最近告警快照。 */
  async getSwapStats(): Promise<SwapStatsSnapshot> {
    return this.swapStatsCollector.snapshot()
  }

  /** 清空「暗中偷换模型」有界内存统计与最近告警。 */
  async clearSwapStats(): Promise<SwapStatsSnapshot> {
    this.swapStatsCollector.clear()
    return this.swapStatsCollector.snapshot()
  }

  /**
   * 读取持久化的 CORS 配置覆盖（未设置过返回 `undefined`，调用方回落 `CORS_ORIGINS` 环境变量）。
   */
  async getCorsConfig(): Promise<PersistedCorsConfig | undefined> {
    if (this.cachedCorsConfig !== undefined) {
      return this.cachedCorsConfig === null ? undefined : this.cachedCorsConfig
    }
    const raw = await this.ctx.storage.get<Record<string, unknown>>('systemCorsConfig')
    if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      this.cachedCorsConfig = null
      return undefined
    }
    const origins = Array.isArray(raw['origins'])
      ? (raw['origins'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      : []
    const maxAge =
      typeof raw['maxAge'] === 'number' && Number.isInteger(raw['maxAge']) && raw['maxAge'] >= 0 && raw['maxAge'] <= 7200
        ? raw['maxAge']
        : 600
    const config: PersistedCorsConfig = {
      enabled: raw['enabled'] === true && origins.length > 0,
      origins,
      maxAge,
    }
    this.cachedCorsConfig = config
    return config
  }

  /**
   * 写入或清除持久化的 CORS 配置覆盖（传 `null` 删除覆盖，恢复跟随 `CORS_ORIGINS` 环境变量）。
   */
  async setCorsConfig(input: PersistedCorsConfig | null): Promise<PersistedCorsConfig | undefined> {
    if (input === null) {
      await this.ctx.storage.delete('systemCorsConfig')
      this.cachedCorsConfig = null
      return undefined
    }
    const origins = Array.isArray(input.origins)
      ? input.origins.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      : []
    const maxAge =
      typeof input.maxAge === 'number' && Number.isInteger(input.maxAge) && input.maxAge >= 0 && input.maxAge <= 7200
        ? input.maxAge
        : 600
    const next: PersistedCorsConfig = {
      enabled: Boolean(input.enabled) && origins.length > 0,
      origins,
      maxAge,
    }
    await this.ctx.storage.put('systemCorsConfig', next)
    this.cachedCorsConfig = next
    return next
  }

  /** 读取持久化的按账号独立设备令牌供给（Persona Broker）配置覆盖。 */
  async getPersonaBrokerStoredConfig(): Promise<Partial<PersonaBrokerConfig> | undefined> {
    if (this.cachedPersonaConfig !== undefined) {
      return this.cachedPersonaConfig === null
        ? undefined
        : {
            ...this.cachedPersonaConfig,
            ...(this.cachedPersonaConfig.uids ? { uids: [...this.cachedPersonaConfig.uids] } : {}),
          }
    }
    const raw = await this.ctx.storage.get<Record<string, unknown>>('systemPersonaBrokerConfig')
    if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      this.cachedPersonaConfig = null
      return undefined
    }
    const safeUidRe = /^[A-Za-z0-9_-]{1,64}$/
    const out: Partial<PersonaBrokerConfig> = {}
    if (typeof raw['enabled'] === 'boolean') out.enabled = raw['enabled']
    if (typeof raw['strictAccountIsolation'] === 'boolean') {
      out.strictAccountIsolation = raw['strictAccountIsolation']
    }
    if (
      typeof raw['refreshIntervalMs'] === 'number' &&
      Number.isInteger(raw['refreshIntervalMs']) &&
      raw['refreshIntervalMs'] >= 30_000 &&
      raw['refreshIntervalMs'] <= 3_600_000
    ) {
      out.refreshIntervalMs = raw['refreshIntervalMs']
    }
    if (Array.isArray(raw['uids'])) {
      out.uids = (raw['uids'] as unknown[])
        .filter((x): x is string => typeof x === 'string' && safeUidRe.test(x.trim()))
        .map((x) => x.trim())
        .slice(0, 256)
    }
    if (typeof raw['proxyUrl'] === 'string') {
      const p = raw['proxyUrl'].trim()
      if (p === '') {
        out.proxyUrl = ''
      } else if (p.length <= 512) {
        try {
          const u = new URL(p)
          if (u.protocol === 'http:' || u.protocol === 'https:') out.proxyUrl = p
        } catch {
          // 忽略历史上写入的非法代理 URL
        }
      }
    }
    this.cachedPersonaConfig = out
    return {
      ...out,
      ...(out.uids ? { uids: [...out.uids] } : {}),
    }
  }

  /**
   * 写入或清空 Persona Broker 持久化覆盖（传 `null` 删除键，恢复环境变量回落；
   * 否则仅更新显式提供的合法字段，避免将当时的 env 默认值永久固化）。
   */
  async setPersonaBrokerStoredConfig(
    input: Partial<PersonaBrokerConfig> | null,
  ): Promise<Partial<PersonaBrokerConfig> | undefined> {
    if (input === null) {
      await this.ctx.storage.delete('systemPersonaBrokerConfig')
      this.cachedPersonaConfig = null
      return undefined
    }
    const safeUidRe = /^[A-Za-z0-9_-]{1,64}$/
    const current = (await this.getPersonaBrokerStoredConfig()) ?? {}
    const next: Partial<PersonaBrokerConfig> = {
      ...current,
      ...(current.uids ? { uids: [...current.uids] } : {}),
    }
    if (typeof input.enabled === 'boolean') next.enabled = input.enabled
    if (typeof input.strictAccountIsolation === 'boolean') {
      next.strictAccountIsolation = input.strictAccountIsolation
    }
    if (
      typeof input.refreshIntervalMs === 'number' &&
      Number.isInteger(input.refreshIntervalMs) &&
      input.refreshIntervalMs >= 30_000 &&
      input.refreshIntervalMs <= 3_600_000
    ) {
      next.refreshIntervalMs = input.refreshIntervalMs
    }
    if (Array.isArray(input.uids)) {
      next.uids = input.uids
        .filter((x): x is string => typeof x === 'string' && safeUidRe.test(x.trim()))
        .map((x) => x.trim())
        .slice(0, 256)
    }
    if (typeof input.proxyUrl === 'string') {
      const p = input.proxyUrl.trim()
      if (p === '') {
        next.proxyUrl = ''
      } else if (p.length <= 512) {
        try {
          const u = new URL(p)
          if (u.protocol === 'http:' || u.protocol === 'https:') next.proxyUrl = p
        } catch {
          // 非法代理 URL 不落盘
        }
      }
    }
    await this.ctx.storage.put('systemPersonaBrokerConfig', next)
    this.cachedPersonaConfig = next
    return {
      ...next,
      ...(next.uids ? { uids: [...next.uids] } : {}),
    }
  }

  /** 获取防封配置（未存过 ⇒ 回落到环境变量，见 {@link SafetyConfig} 的说明）。 */
  async getSafetyConfig(): Promise<SafetyConfig> {
    if (this.cachedSafetyConfig !== undefined) return this.cachedSafetyConfig
    const raw = await this.ctx.storage.get<Partial<SafetyConfig>>('systemSafetyConfig')
    const envMax = resolveMaxContextMessages(this.env)
    const envBurn = resolveBurnRate(this.env)
    // 只接受范围内的有限数：越界/非数一律当「没存」，回落默认。
    // ⚠️ 不能用 `||`：`0` 是合法且**有意义**的值（不限制 / 关闭 / 不限速）。
    const num = (v: unknown, min: number, max: number): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined
    const config: SafetyConfig = {
      // 兼容早期独立存储的开关，显式保存后以统一配置为准（包括 false）。
      limitChat: (raw?.limitChat ?? this.ctx.storage.kv.get('buddy:limitChat')) === true,
      // ⚠️ 只认显式 `false` 才算关；`undefined` / 非法值都保持开启。
      sessionTrace: raw?.sessionTrace !== false,
      // 同上：只认显式 `false`。默认开启以保持既有行为不变
      //（升级后突然「全部冷却消失」会让持续 429 的场景每次请求都白打一次）。
      modelCooldownEnabled: raw?.modelCooldownEnabled !== false,
      maxContextMessages: num(raw?.maxContextMessages, 0, 100_000) ?? envMax,
      burnRateWindowMs: num(raw?.burnRateWindowMs, 0, 86_400_000) ?? envBurn.windowMs,
      burnRateThresholdPct: num(raw?.burnRateThresholdPct, 0, 100) ?? envBurn.thresholdPct,
      // 限速与抖动：面板未存值时**回落环境变量**（`RATE_LIMIT_QPS` / `RATE_JITTER_MS`）。
      //
      // ## 优先级（实测踩过坑，务必按这个顺序理解）
      //   1. 面板存过的值（`systemSafetyConfig`）—— **最高优先，环境变量改不动它**
      //   2. 没存过才用环境变量
      //   3. 都没有才是 0（关闭）
      //
      // ⚠️ **这是最容易误判的一层**：我在排查「配了 `RATE_LIMIT_QPS=0.5` 却不生效」时，
      // 先怀疑了构建产物、DO 生命周期、`this.env` 可见性，全都不是。真实原因是
      // 数据库里**早就存了** `systemSafetyConfig`（含 `rateLimitQps: 0`），
      // `num(raw?.rateLimitQps, ...)` 返回 0 且 0 是合法值，于是**永远不会**走到回落。
      //
      // 教训：限速不生效时**先查面板配置（`GET /admin/config/safety`）**，
      // 而不是查环境变量或代码路径 —— 面板值会静默覆盖环境变量。
      //
      // ⚠️ 这里原先写死 `?? 0`，注释理由是「环境变量里没有对应项」。那在当时是事实，
      // 但后果是：一旦 `systemSafetyConfig` 不存在（新部署），限速就**只能是关的**。
      // 与同函数的 maxContextMessages / burnRate* 保持同一口径，限速不该是例外。
      rateLimitQps: num(raw?.rateLimitQps, 0, 50) ?? resolveRateLimitQps(this.env),
      rateJitterMs: num(raw?.rateJitterMs, 0, 10_000) ?? resolveRateJitterMs(this.env),
    }
    this.cachedSafetyConfig = config
    return config
  }

  /**
   * 更新防封配置（**只写调用方真正提供的字段**）。
   *
   * 🔴 **不能一次写全六个字段**（2026-10-21 审查补，配置健壮性专项）。
   *
   * ## 缺陷
   * 原实现把六个字段**全部**算好再整体写入 —— 其中没提供的用 `cur` 顶替，
   * 而 `cur` 是「已存值 ?? 环境变量」的合并结果。于是：
   * 用户只要在面板点一下「会话链」开关，就把当时的**环境变量值**（常常还是 `0`）
   * 固化进 `systemSafetyConfig`；此后 `num(stored)` 恒命中，`?? resolve*()` 永不执行
   * ⇒ **环境变量被一个 UI 点击永久冻结，且零提示**。
   *
   * 实测（真 DO + 真 SQLite）：
   * ```
   * 面板保存 {"sessionTrace":true} 写成 rateLimitQps=0
   * 之后把 env 改成 "0.5" 并重读：rateLimitQps=0   ⚠️ 被压住
   * ```
   * 用户视角就是「我设了 0.5，面板显示 0」。
   *
   * ## 修法
   * 只把**本次显式提供的合法字段**落到存储；没提到的字段**不写**
   * ⇒ 它们继续走环境变量回落，改动 env 立刻生效。
   */
  async setSafetyConfig(input: Partial<SafetyConfig>): Promise<SafetyConfig> {
    const stored = (await this.ctx.storage.get<Partial<SafetyConfig>>('systemSafetyConfig')) ?? {}
    const next: Partial<SafetyConfig> = { ...stored }
    const num = (v: unknown, min: number, max: number): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined
    const rejected: string[] = []

    // ⚠️ 布尔字段统一走这张表。
    //
    // ## 为什么必须抽成表（2026-10-22，我自己刚踩）
    // 加 `modelCooldownEnabled` 时若只加到 `getSafetyConfig()`（读侧）就完事，
    // 写侧这里是一条条 `if (input.sessionTrace !== undefined)` 手写的 ——
    // 新字段**会被静默丢弃**：`POST /admin/config/safety` 回 `ok:true`、
    // GET 回显还是旧值，而用户以为「已经关了」。
    // ⇒ 这正是本项目最反复的一类缺陷（同一语义两处判据）。故此表是**唯一**入口。
    for (const key of ['sessionTrace', 'modelCooldownEnabled', 'limitChat'] as const) {
      if (input[key] === undefined) continue
      if (typeof input[key] === 'boolean') next[key] = input[key]
      else rejected.push(key)
    }
    for (const [key, min, max] of [
      ['maxContextMessages', 0, 100_000],
      ['burnRateWindowMs', 0, 86_400_000],
      ['burnRateThresholdPct', 0, 100],
      ['rateLimitQps', 0, 50],
      ['rateJitterMs', 0, 10_000],
    ] as const) {
      const raw = input[key]
      if (raw === undefined) continue
      const v = num(raw, min, max)
      if (v === undefined) rejected.push(key)
      else next[key] = v
    }

    if (rejected.length > 0) {
      // ⚠️ 越界值**不静默**：以前是「保持原值 + 回 ok:true」，脚本会误判成功。
      console.warn(`[safety] 以下字段越界或非数，已忽略：${rejected.join(', ')}`)
    }

    await this.ctx.storage.put('systemSafetyConfig', next)
    // ⚠️ 必须清缓存：合并结果（stored ?? env）变了，不复算的话本实例继续用旧值。
    this.cachedSafetyConfig = undefined
    return await this.getSafetyConfig()
  }

  /** 账号池计数摘要（供 `/healthz` 与面板）。 */
  async counts(realm: string, now: number): Promise<{
    total: number
    healthy: number
    disabled: number
    cooling: number
    modelExempt: number
  }> {
    const safety = await this.getSafetyConfig()
    const index = this.accounts(realm)
    const { healthy, disabled, cooling, exempt } = index.stats(now, safety.modelCooldownEnabled)
    return { total: index.byUid.size + index.skippedRows, healthy, disabled, cooling, modelExempt: exempt }
  }

  /** 读会话粘性绑定。 */
  async getSession(key: string, now: number): Promise<string | undefined> {
    return readSession(this.ctx.storage.sql, key, now)
  }

  /** 写会话粘性绑定（滚动续期）。 */
  async bindSession(key: string, uid: string, now: number, ttlMs = DEFAULT_SESSION_TTL_MS): Promise<void> {
    writeSession(this.ctx.storage.sql, key, uid, now + ttlMs)
  }

  /** 解绑会话（绑定的账号失败时调用）。 */
  async unbindSession(key: string): Promise<void> {
    deleteSession(this.ctx.storage.sql, key)
  }

  /**
   * 清理过期会话（`sessions` + `login_sessions`），返回总清理条数。
   *
   * 🔴 **这个方法此前零调用者**（2026-10-21 审查补，M6 指出）：
   * 两个 pruner 都实现好了，却没有任何地方调用 ⇒ **`sessions` 表只增不减**，
   * 浏览器每次登录都插一行，永不过期删除。长期运行后查询变慢、库文件膨胀。
   *
   * 现在由 `scheduled()` 每小时调一次（见 `src/index.ts` 的注释）。
   * 它顺带也有 `pruneLoginSessions` 的用途 —— 登录会话同样是只增不减。
   */
  async pruneStaleSessions(now: number): Promise<number> {
    return pruneSessions(this.ctx.storage.sql, now) + pruneLoginSessions(this.ctx.storage.sql, now)
  }

  /** 清理过期会话（保留旧名，兼容既有调用）。 */
  async pruneSessions(now: number): Promise<number> {
    return pruneSessions(this.ctx.storage.sql, now)
  }

  /**
   * 记录一次失败，按**错误类别**落到正确的维度。
   *
   * ⚠️ 这里刻意做成**一个显式入参的入口**，而不是「一个通用的 punish()」：
   * 错误分类（AGENTS.md §6.7）决定罚哪个维度，混在一起必然误伤。
   */
  async applyFailure(input: {
    uid: string
    kind: 'soft' | 'hard' | 'breaker' | 'degrade' | 'session_dead' | 'model' | 'restricted'
    now: number
    /** `kind === 'model'` 时的目标模型。 */
    model?: string
    /** 上游给出的重置时刻（epoch ms），优先于本地退避计算。 */
    resetAt?: number
    reason?: string
    /**
     * 模型级失败的**结构化成因**。
     *
     * ⚠️ 不要靠 `reason` 文案反推（旧实现就是这么错的：`includes('not found')`
     * 把一堆无关文案也判成「模型不存在」，一次误判锁 6 小时）。
     * 调用方在拿到 `classify()` 的 `kind` 时就已知道语义，直接传进来。
     *
     * - `'absent'`  —— 上游确证无此模型（11102 `service info not found`）
     * - `'denied'`  —— 模型存在但账号档位不支持（11158 `not allowed for user type`）
     * - `'busy'`    —— 模型繁忙/限频（6004 / 14003）
     */
    modelCause?: 'absent' | 'denied' | 'busy'
  }): Promise<{ disabled: boolean }> {
    // 软冷却起步时长来自路由配置（默认 60 秒）。⚠️ 在读账号**之前**取，
    // 避免「读账号 → await → 写回」之间插入别的写。
    const softBaseMs = input.kind === 'soft' ? (await this.routingConfig()).softCooldownSeconds * 1000 : 60_000
    const modelCooldownEnabled = input.kind === 'model' && (await this.getSafetyConfig()).modelCooldownEnabled
    const state = this.readState(input.uid)
    if (state === undefined) return { disabled: false }
    const { now } = input

    /**
     * 🔴 **统一的失败记账日志**（这是排查「账号莫名进冷却」的唯一可靠依据）。
     *
     * ## 为什么必须加在这里
     * 全项目的 `applyFailure` 调用点有 **12 处**（gateway/server.ts），
     * 但其中**只有 3 处**带日志。于是无论哪条路径触发冷却，用户都**看不到任何记录** ——
     * 表现为「账号明明能用，却突然 503 说在冷却中」，而我只能靠猜。
     *
     * 放在这里而不是各调用点：**一处覆盖全部路径**，不会再「只修一半」。
     *
     * ## 怎么读这条日志
     * - `kind=soft` + `model=` 空 ⇒ 账号级软冷却（**这就是误判的症状**）
     * - `kind=model`            ⇒ 只冷却该模型，不罚账号（正常）
     * - `reason` 里带 `rate_limited: ...` ⇒ 上游返回了限流类错误码
     *
     * 若 `kind=soft` 但 `reason` 里的上游原文根本不像限流 ⇒ **分类错了**，要改 `classify`。
     */
    console.warn(
      `[punish] uid=${input.uid.slice(0, 8)} kind=${input.kind}` +
        `${input.model !== undefined && input.model !== '' ? ` model=${input.model}` : ''}` +
        ` reason=${(input.reason ?? '').slice(0, 160)}`,
    )

    switch (input.kind) {
      case 'hard': {
        // 余额耗尽：冷却到次日 04:00（UTC+8）。
        //
        // 恢复方式三种（`tests/hard-recovery.test.ts` 钉住第一条）：
        //   1. **余额刷新确认余额 > 0** ⇒ {@link clearHardIfRecovered} 立刻清掉；
        //   2. 等次日 04:00 自然到期；
        //   3. 面板点「解冻」（`clearCooldowns`，清全部维度）。
        //
        // ⚠️ 第 1 条曾长期只写在注释里、全仓从未实现（2026-10-21 审查发现）：
        // 原注释声称「签到后余额恢复会自动解冻」，但 `updateBalance` 刻意
        // 「绝不动惩罚态」（否则 cron 每轮刷余额都会偷偷解冻，探测数据一抖
        // 账号就反复解冻/锁定），于是充值后仍被锁到 04:00 —— 用户只能干等到次日。
        // 现在改由**独立一步**在余额落盘之后显式判定，且**只清这一维**。
        state.until = nextDay4AmUtc8(now)
        state.coolKind = 'hard'
        state.hardBalancePendingSince = now
        state.reason = input.reason ?? 'credit exhausted'
        break
      }
      case 'soft': {
        // 🔴 当前是「余额耗尽（hard）」且仍在冷却期内 ⇒ 本次 soft 失败**一个字都不许改**。
        //
        // ## 缺陷（2026-10-21 审查，`AccountPoolDO.ts:1141`）
        //
        // 下面第一行是无条件赋值，于是「因 402 余额耗尽被锁到次日 04:00」的账号，
        // 只要再来一次普通 429 失败，`coolKind` 就被改写成 `'soft'` ——
        // 面板从「余额耗尽」变成「临时冷却」，`/admin/accounts/diagnose` 说
        // 「账号冷却中（限流），还剩 40 分钟」，而真实恢复时刻仍是次日 04:00。
        // 用户按「等一分钟」去处理，永远等不到 —— 这比不显示更糟。
        //
        // 更隐蔽的一层：若这次 soft 带上游重置墙钟（`resetAt`），下面会把
        // `until` **提前缩短**到那个墙钟，于是「余额问题」凭空变成一次短冷却。
        //
        // 全仓此前只有 `enforceBurnRate` 挡了一处（同一个判据），这就是
        // 「同一个概念两处判据、只修一处」的典型 ⇒ 现在统一走
        // {@link hardCooldownActive}，两处（以及解冻判定）共用同一份判据。
        //
        // ⚠️ `reason` 也保持不动：冷却域的 `reason` 会被面板当作「冷却原因」展示，
        // 留下 `credit exhausted` 与 `coolKind='hard'` 才是自洽的一对；
        // 若改成 `rate limited`，界面就会出现「余额耗尽（rate limited）」这种自相矛盾。
        // ⚠️ `softStreak` 也不推进：它不是 soft 冷却，不该累计退避档位。
        if (hardCooldownActive(state, now)) break
        state.coolKind = 'soft'
        state.reason = input.reason ?? 'rate limited'
        // 有上游重置墙钟就对齐它，否则按连续次数指数退避（封顶 30 分钟）。
        //
        // ⚠️ 上游墙钟**必须钳制**（见 `MAX_RESET_AHEAD_MS`）：否则一个解析跑偏的
        // 远期时刻就能把账号锁到任意远，而本地退避本身是有上限的 ——
        // 「本地封顶、上游不封顶」这种不对称正是漏洞来源。
        if (input.resetAt !== undefined && input.resetAt > now) {
          state.until = Math.min(input.resetAt, now + MAX_RESET_AHEAD_MS)
        } else if (!isActive(state.until, now)) {
          state.softStreak += 1
          // 起步时长 = 路由配置 `softCooldownSeconds`（默认 60 秒，对齐上游「Wait about a minute」），之后逐次翻倍、封顶 30 分钟
          const backoff = Math.min(softBaseMs * 2 ** (state.softStreak - 1), 30 * 60 * 1000)
          state.until = now + backoff
        }
        // ⚠️ 「已在冷却中」时**不推进不延长**（Go 侧 `cooldown.go:321`）——
        // 那会让一个持续失败的号被无限推远。
        break
      }
      // `11140` 账号级限制：上游明说 "this account has been restricted"，
      // **第一次就生效**，且固定 2 小时（对齐 workbuddy2api-hub #422 的
      // `restrictedUntil`；社区复盘给的官方口径是「1-3 工作日自动解除」，
      // 2 小时只是保守的重试间隔，真正解除靠上游）。
      //
      // ⚠️ 为什么不能用 `breaker`：breaker 要**连续 3 次**失败才冷却，而 11140
      // 是账号级封禁 —— 前 2 次会继续把请求打到一个已被封的号上，期间如果发生
      // 换号（默认已禁止），被牵连的号会更多。账号级限制必须一次即罚。
      case 'restricted': {
        // ⚠️ 用 `Number.isFinite` 兜一层：`Math.max(NaN, x)` 是 NaN，
        // 写进库再读回就成了 0 —— 惩罚被静默吞掉，比不罚更危险（以为罚了）。
        const prevRestricted = Number.isFinite(state.restrictedUntil) ? state.restrictedUntil : 0
        state.restrictedUntil = Math.max(prevRestricted, now + RESTRICTED_HOLD_MS)
        break
      }
      case 'breaker': {
        state.fails += 1
        if (state.fails >= 3) {
          state.breakerUntil = now + Math.min(30 * 60 * 1000 * 2 ** state.retryCount, 6 * 60 * 60 * 1000)
          state.retryCount += 1
          state.fails = 0
        }
        break
      }
      case 'degrade': {
        state.consecutiveFails += 1
        if (state.consecutiveFails >= 5) {
          state.degradeUntil = now + 10 * 60 * 1000
          state.consecutiveFails = 0
        }
        break
      }
      case 'session_dead': {
        // ⚠️ 连续 3 次才禁用：单次 12153 多为网络抖动，一次就杀号会误杀健康账号
        // （Go 侧 `state.go:27-40` 记录过 P0 事故：13 个 disabled 号 refresh 全部成功）。
        state.sessionDeadFails += 1
        if (state.sessionDeadFails >= 3) {
          state.sessionDeadFails = 0
          state.disabled = true
          state.reason = 'session dead (12153 ×3)'
        }
        break
      }
      case 'model': {
        const model = input.model ?? ''
        if (model === '') break
        /**
         * 🔴 **模型级冷却总开关**（用户 2026-10-22 要求：「实际上完全没有冷却」）。
         *
         * 关掉时**什么都不写**：不建条目、不动 `modelConfirm`。
         *
         * ⚠️ 为什么连 `modelConfirm` 也不涨：那是「这个模型确实不存在」的
         * **坐实计数**，只在冷却阶梯里有意义。冷却关了还继续累加，等到某天
         * 用户重新打开开关，这些陈年计数会让第一次失败直接吃到封顶 24 小时 ——
         * 也就是「关开关期间的表现」污染了「开开关之后的行为」。
         *
         * ⚠️ 判据用**该账号自己的**配置（`state.safetyOverride`），不是全局值 ——
         * 用户要的是「qodercn 放开、workbuddy 保留」。
         */
        if (!(state.safetyOverride?.modelCooldownEnabled ?? modelCooldownEnabled)) {
          console.log(`[punish] 模型冷却已关闭（含账号级覆盖），跳过记账 uid=${input.uid} model=${model}`)
          break
        }
        // ⚠️ 先剪枝再读 `hits`：否则一个**已自然到期**的旧冷却会让本次新失败
        // 从上次的陈旧 `hits` 继续往上叠（11102 路径 6h→12h→24h），使一次新
        // 失败直接吃到封顶退避。`state.ts` 明确要求 `hits` 从新鲜基数重新学习。
        pruneExpired(state, now, MODEL_COST_TTL_MS)
        const prev = state.modelCooldowns[model]
        // ⚠️ 坐实次数取自**账号级** `modelConfirm`，不是冷却条目里的 `hits`。
        // 原因：`pruneExpired` 会把过期条目整体删掉，`hits` 随之归零，
        // 于是「短观察窗 → 长冷却」的阶梯**永远不会升级**（实测踩到）。
        const confirmed = (state.modelConfirm[model] ?? 0) + 1
        const hits = confirmed
        // ═══════════════════════════════════════════════════════════════════
        // 「验证式冷却」—— 一次失败**绝不**直接锁长冷却
        // ═══════════════════════════════════════════════════════════════════
        //
        // ## 旧策略的错在哪（2026-10-20 实测事故）
        //
        // 旧实现只要 `reason` 里出现 `'not found'`，就按 11102 处理：**一次失败锁 6 小时**
        // （`hits=1` 即 `6h * 2^0`）。当天实测后果：
        //   - `default-model` / `deepseek-v4.1-flash-sg` 被锁 5.56h，
        //     而它们**连续 3 次真实调用全部 200** —— 纯粹误杀；
        //   - `'not found'` 是个过宽的字符串匹配：任何含该词的文案都会命中，
        //     包括那批失败的**根因是模型名前缀拼错**的场景（AGENTS.md §9 事故）。
        //
        // ## 新策略：先短锁、再坐实
        //
        // 一次模型级失败**只短锁**（busy 15s / 存疑 2 分钟），让账号立刻还有机会被复查：
        //   - `busy`（6004/14003）：15s 起、封顶 90s —— 实测国际服约 8 秒一发即不撞；
        //   - `absent` / `denied`：**首次也只锁 2 分钟**（不是 6 小时）；
        //     若上游确实没有该模型，2 分钟后必然**再次失败**并 `hits+1`，
        //     此时才逐级升到 30 分钟 → 2 小时 → 6 小时（封顶 24 小时）。
        //
        // ⇒ 「真不存在」的模型会在 10 分钟内自然收敛到长冷却（代价：多几次无效探测）；
        //   「其实可用」的模型则最多受影响 2 分钟就自动恢复（旧策略是 5.56 小时）。
        //
        // 额外好处：不需要探测线程、不需要额外状态字段 —— 复用失败计数本身即验证。
        //
        // ⚠️ `denied`（11158 档位不支持）虽然语义确定，仍走同一阶梯：
        //   因为换号后**别的档位账号可能可用**，一次锁死会让整个模型在全池消失。
        const cause = input.modelCause ?? 'busy'
        let fallbackCooldown: number
        if (cause === 'busy') {
          // 6004 / 14003 模型繁忙：短退避，快速自愈。
          // 原实现 60s 起、封顶 10 分钟，实测窗口只有 8~12 秒 ⇒ 白白关掉整池。
          fallbackCooldown = Math.min(15_000 * 2 ** Math.min(hits - 1, 3), 90_000)
        } else {
          // absent / denied：**阶梯式**坐实。hits=1 时只锁 2 分钟作观察窗。
          const LADDER = [
            2 * 60 * 1000, // 第 1 次：2 分钟（观察窗，误判代价极低）
            30 * 60 * 1000, // 第 2 次：30 分钟（基本坐实）
            2 * 60 * 60 * 1000, // 第 3 次：2 小时
            6 * 60 * 60 * 1000, // 第 4 次：6 小时
            24 * 60 * 60 * 1000, // 第 5 次起：24 小时封顶
          ] as const
          // 取第 `hits` 级（从 0 起），越界则取最后一档（24h 封顶）
          const tier = Math.min(hits - 1, LADDER.length - 1)
          if (tier <= 0) fallbackCooldown = LADDER[0]
          else if (tier === 1) fallbackCooldown = LADDER[1]
          else if (tier === 2) fallbackCooldown = LADDER[2]
          else if (tier === 3) fallbackCooldown = LADDER[3]
          else fallbackCooldown = LADDER[4]
          if (input.modelCause === 'denied') {
            // 档位拒绝是确定性的 ⇒ 观察窗可以更短（90s），但仍不一次锁死。
            fallbackCooldown = Math.min(fallbackCooldown, hits === 1 ? 90_000 : fallbackCooldown)
          }
        }
        // ⚠️ 同样必须钳制（见 `MAX_RESET_AHEAD_MS`）：模型级冷却若被上游
        // 一个远期时刻拉长，该模型会长期不可用，而账号看起来「健康」——
        // 用户只会觉得「这个模型坏了」，完全看不出是冷却没上限。
        const until =
          input.resetAt !== undefined && input.resetAt > now
            ? Math.min(input.resetAt, now + MAX_RESET_AHEAD_MS)
            : now + fallbackCooldown
        state.modelCooldowns[model] = {
          until,
          resetAt: input.resetAt ?? 0,
          reason: input.reason ?? 'model cooldown',
          hits,
          confirmed,
          cause,
          auditOnly: false,
        }
        state.modelConfirm[model] = confirmed
        break
      }
    }

    state.errTotal += 1
    state.lastErr = now
    this.writeAccount(state, now)
    return { disabled: state.disabled }
  }

  /** 成功清除同模型 absent/denied 弱证据，保留 busy 限频。首帧判定一次自愈，结算只计用量与成功次数。 */
  async noteSuccess(
    uid: string,
    now: number,
    usage?: { input: number; output: number },
    /** 本次成功实际使用的模型名（用于反证对应的模型冷却）。 */
    model?: string,
    /** 本次请求实际扣减的积分（若有，将实时从 creditsExpiring / credits 中扣减）。 */
    costCredits?: number,
    /**
     * 是否累加 `successCount`。流式路径会在 `onFirstChunk` 与 `onFinish` 各调一次
     * `noteSuccess`：首帧那次只负责清惩罚态/反证模型冷却，传 `false`；
     * 收尾那次才计数 —— 否则一次成功请求会把 `successCount` 加 2 次。
     */
    countSuccess = true,
    /** 本次成功请求发起时的时间戳（ms）；用于防止熔断前在途请求回 200 误解除已激活的 12153 熔断。 */
    requestStartedAt?: number,
    // 结算回调不能因首帧清除了临时待重登而重新获得自愈资格。
    skipCircuitHeal = false,
  ): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return

    // 本次成功可能清除临时待重登标记，熔断自愈资格以入场状态为准。
    const canHealCircuit = !skipCircuitHeal && !state.refreshRevoked && !state.needsRelogin
    if (countSuccess) state.successCount += 1
    state.lastSuccess = now
    state.fails = 0
    state.retryCount = 0
    state.breakerUntil = 0
    state.softStreak = 0
    state.sessionDeadFails = 0
    state.consecutiveFails = 0
    state.degradeUntil = 0
    // 正常请求成功自动清理续期瞬时失败/刚续期 401 退避状态；
    // 若此前仅因非吊销连续超限被标待重登（refreshRevoked !== true），一并自动摘帽恢复健康！
    // 若已被上游明确吊销（refreshRevoked === true），在途请求回 200 不得摘帽（对齐 Magpie 0.2.90）。
    state.authFailStreak = 0
    delete state.refreshFailStreak
    delete state.refreshFailSameStreak
    delete state.refreshFailSignature
    delete state.refreshBackoffUntil
    delete state.refreshBackoffKind
    if (state.refreshRevoked !== true && state.refreshIdentityMismatch !== true) {
      const prevReloginReason = state.reloginReason ?? ''
      if (state.needsRelogin === true || state.reloginReason !== undefined || state.nonRenewable === true) {
        delete state.needsRelogin
        delete state.reloginReason
        delete state.nonRenewable
        delete state.lastAuthError
        delete state.lastAuthErrorAt
        if (!state.disabled && (state.reason === prevReloginReason || state.reason.includes('重新登录'))) {
          state.reason = ''
        }
      } else {
        delete state.lastAuthError
        delete state.lastAuthErrorAt
      }
    }

    if (usage !== undefined) {
      state.tokenUsage.input += usage.input
      state.tokenUsage.output += usage.output
    }

    // 与请求日志逐笔量化后再扣减，半个微积分不能在两条路径上舍入到不同方向。
    const cost = round6(costCredits ?? 0)
    if (cost > 0) {
      delete state.expiryRounding
      if (Number.isFinite(now)) state.lastChargeAt = Math.max(state.lastChargeAt ?? now, now)
      // 实时扣减前先对已过期但未刷新的临时额度做惰性归零，避免错把过期额度当有效余额抵扣。
      const eff = resolveEffectiveCredits(state, now)
      settleExpiredBaseline(this.ctx.storage.sql, state, eff.expiredUnrefreshed, now)
      if (eff.expiredUnrefreshed > 0) {
        state.credits = eff.credits
        state.creditsExpiring = eff.expiring
        state.creditsEarliestExpiry = eff.earliestExpiry
        if (eff.activeBuckets.length > 0) state.expiryBuckets = eff.activeBuckets
        else delete state.expiryBuckets
      }
      // 同步按到期升序扣减 expiryBuckets，杜绝已消耗的临期额度在 resolveEffectiveCredits 中复活或被二次扣除
      const hadBuckets = Array.isArray(state.expiryBuckets) && state.expiryBuckets.length > 0
      let remainingCost = cost
      let bucketsEmptied = false
      if (hadBuckets) {
        const nextBuckets: ExpiryBucket[] = []
        const sorted = [...state.expiryBuckets!].sort((a, b) => a.expiry - b.expiry)
        for (const bucket of sorted) {
          if (
            !Number.isFinite(bucket.expiry) ||
            bucket.expiry <= now ||
            bucket.expiry - now > PERMANENT_PACKAGE_HORIZON_MS ||
            !Number.isFinite(bucket.amount) ||
            bucket.amount <= 0
          ) {
            continue
          }
          if (remainingCost > 0) {
            const take = Math.min(bucket.amount, remainingCost)
            const left = round6(bucket.amount - take)
            limitExpiryResidue(state, bucket.expiry, left)
            remainingCost = round6(remainingCost - take)
            if (left > 0) nextBuckets.push({ expiry: bucket.expiry, amount: left })
          } else {
            nextBuckets.push(bucket)
          }
        }
        if (nextBuckets.length > 0) {
          state.expiryBuckets = nextBuckets
          state.creditsEarliestExpiry = nextBuckets[0]!.expiry
        } else {
          delete state.expiryBuckets
          state.creditsEarliestExpiry = 0
          bucketsEmptied = true
        }
      }
      if (bucketsEmptied || state.creditsExpiring <= 0) {
        // 原本存在桶且已滤空/扣空，或无临期额度：同步归零 expiring 与 earliestExpiry，杜绝反向击穿 permanentLocks
        state.creditsExpiring = 0
        delete state.expiryBuckets
        state.creditsEarliestExpiry = 0
      } else {
        state.creditsExpiring = round6(state.creditsExpiring - cost)
        if (!hadBuckets && state.creditsEarliestExpiry > 0) {
          limitExpiryResidue(state, state.creditsEarliestExpiry, state.creditsExpiring)
        }
        if (state.creditsExpiring === 0) {
          delete state.expiryBuckets
          state.creditsEarliestExpiry = 0
        }
      }
      if (Array.isArray(state.timedBuckets) && state.timedBuckets.length > 0) {
        const nextTimed = consumeTimedBuckets(state.timedBuckets, cost, now)
        if (nextTimed.length > 0) state.timedBuckets = nextTimed
        else delete state.timedBuckets
      }
      state.credits = round6(eff.credits - cost)
      delete state.displayBalance
    }

    // 用「真实成功」反证弱证据的模型冷却（见上方注释）。
    if (model !== undefined && model !== '') {
      const mc = state.modelCooldowns[model]
      // 真实成功是「该模型可用」的最强证据 ⇒ 清掉弱证据冷却并重置坐实计数。
      if (mc !== undefined && (mc.cause === 'absent' || mc.cause === 'denied')) {
        delete state.modelCooldowns[model]
      }
      // 真实成功即重置坐实计数（含 busy 档）：之后若该模型转为 absent，
      // 阶梯应重新从首档开始，而不是继承历史 hits 一次跳到 6h/24h。
      delete state.modelConfirm[model]
    }

    this.writeAccount(state, now)

    // 自愈：已被上游明确吊销或待重登的账号即使在途请求回 200，绝不得清 hit 或解除 12153 熔断
    if (canHealCircuit) {
      const providerKey = this.normalizeCircuitProvider(state.provider)
      await this.healSessionDeadCircuitOnSuccess(providerKey, uid, now, requestStartedAt)
    }
  }

  /**
   * 更新账号的**余额快照**（只写额度三元组 + 采样史，**不碰任何惩罚态**）。
   *
   * ## 为什么不能用 `revive()` 代替
   *
   * `revive()` 的语义是「解冻」—— 它会清空冷却、熔断、降权、模型冷却。
   * 拿它来同步余额会**顺手把惩罚态全清掉**，等于每次刷新都偷偷解冻所有账号，
   * 熔断机制形同虚设。
   *
   * ## 为什么必须有这个方法
   *
   * `credits` / `creditsExpiring` / `creditsEarliestExpiry` 三个字段此前
   * **只在 `revive()` 里写入**，正常流程无刷新入口 ⇒ 它们恒为初始值 0。后果：
   *   1. 面板上所有账号都显示「0 积分」，与上游真实余额完全脱节；
   *   2. `random` 策略的加权 `1 + credits/100` 退化成等权；
   *   3. **永久积分锁**的判据 `credits > 0` 永不命中 ⇒ 锁形同虚设，
   *      本该被拦下的「只剩永久额度」账号照样被选中、照样烧不可撤回的积分；
   *   4. `expiry` 策略（默认）依赖 `creditsExpiring` 排序 ⇒ 键全等，
   *      退化成按 uid 轮转，没有实现它名字承诺的「临期先烧」。
   *
   * ## 消耗速率异常熔断（`burn-rate.ts`）
   *
   * 这里是**唯一**的采样入口：每次刷新把 `{at, credits}` 追加进 `state.samples`
   *（上限 6 条），然后判「窗口内烧掉的比例」是否 ≥ 阈值。
   * 命中时**复用现有软冷却**（`applyFailure({kind:'soft'})`）而**不是**新造一套惩罚态 ——
   * 这样「到期自动恢复」「已在冷却中不延长」「面板显示原因」全都自动一致，
   * 不会出现两套机制互相拆台（本项目吃过「同一个概念两处判据」的亏多次）。
   *
   * ⚠️ 顺序是**先写余额与采样，再判速率**：判定读的必须是刚刚落盘的那条采样，
   * 否则会一直拿「上一次的余额」当终点，永远差一拍。
   *
   * @param credits   可用总额；`undefined` 表示本次没查到，**保持原值**（不清零）
   * @param expiring  快过期子集（0 = 无）
   * @param earliest  最早过期时刻（0 = 无）
   */
  async updateBalance(
    uid: string,
    now: number,
    balance: {
      credits: number
      expiring: number
      earliestExpiry: number
      isPaid?: boolean
      packages?: Array<{ name?: string; amount: number; expiry: number }>
      unit?: BalanceUnit
    },
  ): Promise<boolean> {
    const state = this.readState(uid)
    if (state === undefined || !Number.isFinite(now)) return false
    // 批量刷新传整批起点。倒流时接受余额，但不能借用前一快照的时刻记账或采样。
    now = Math.trunc(now)
    const { lastAt, chargeAt } = this.ctx.storage.sql.exec<{ lastAt: number | null; chargeAt: number | null }>(
      `SELECT (SELECT MAX(at) FROM credit_snapshots WHERE realm = ? AND uid = ?) AS lastAt,
              (SELECT MAX(time) FROM request_logs WHERE realm = ? AND uid = ? AND time > ? AND credit > 0
               AND status >= 200 AND status < 300) AS chargeAt`,
      this.realm, uid, this.realm, uid, now,
    ).one()
    const observedAt = Math.max(lastAt ?? now, state.samples.at(-1)?.at ?? now,
      state.lastChargeAt ?? now, chargeAt ?? now, state.hardBalancePendingSince ?? now)
    const outOfOrder = now < observedAt
    const rawEarliestExpiry = Number.isFinite(balance.earliestExpiry) ? Math.trunc(balance.earliestExpiry) : 0
    const total = round6(balance.credits)
    const temporary = round6(balance.expiring)
    let packages = balance.packages
    const expired = Math.min(total, expiredRefreshAmount(packages, temporary, rawEarliestExpiry, now, state.provider))
    const credits = round6(total - expired)
    const unit = normalizeBalanceUnit(balance.unit ?? state.balanceUnit, state.provider)
    const expiring = round6(temporary - expired)
    // 扣减与建桶共用原始合计和首批时间。已知期限时，仅以剩余有效桶确定临期额和首批日期。
    const activeExpiry = () => {
      const { expiryBuckets, expiryRounding } = extractExpiryDetails(packages, temporary, rawEarliestExpiry, now, {
        capToExpiring: true, provider: state.provider,
      })
      return {
        expiryBuckets, expiryRounding,
        creditsExpiring: rawEarliestExpiry > 0 ? round6(expiryBuckets.reduce((sum, b) => sum + b.amount, 0)) : expiring,
        creditsEarliestExpiry: expiryBuckets[0]?.expiry ?? 0,
      }
    }
    if (outOfOrder) {
      const display = { credits, balanceUnit: unit, ...activeExpiry() }
      let blocked = false
      if (wouldBypassPermanentLock(state, display, observedAt)) {
        // 已受锁时拒绝保存会放行该账号的旧观测，避免关锁再开锁时重放。
        const version = accountTableVersion(this.ctx.storage.sql, this.realm)
        blocked = (await this.getPermanentLocks())[state.provider] === true
        // 等待配置期间的顺序刷新、删除或扣费具有优先权，不能用旧副本覆盖。
        if (version !== accountTableVersion(this.ctx.storage.sql, this.realm) &&
            JSON.stringify(this.readState(uid)) !== JSON.stringify(state)) return true
      }
      if (blocked) delete state.displayBalance
      else state.displayBalance = display
      this.writeWithoutAdvancingTime(state)
      return true
    }
    delete state.displayBalance
    delete state.hardBalancePendingSince

    // 先按旧状态与当前时刻计算跨越上次到期桶的自然过期滑落量（供峰值扣减与烧分率基线平滑）。
    const prevCredits = state.credits
    const sameUnit = unit === normalizeBalanceUnit(state.balanceUnit, state.provider)
    const previous = sameUnit ? resolveEffectiveCredits(state, now) : undefined
    const summaryOnly = state.provider === 'codearts' && !hasCodeArtsDetails(packages, rawEarliestExpiry, now)
    let before: ExpiryDetails | undefined
    if (previous && state.provider === 'codearts' && lastAt !== null && lastAt < now &&
        (credits < prevCredits || (summaryOnly && credits === prevCredits && !state.expiryRounding)) &&
        (state.lastChargeAt ?? 0) <= lastAt) {
      // 与快照差分共用前后两次申报。首批归零时也可能跨过原始到期时刻。
      const [last] = this.ctx.storage.sql.exec<{ expiry_buckets: string; credits: number }>(
        `SELECT expiry_buckets, credits FROM credit_snapshots WHERE realm = ? AND uid = ? AND at = ?
         AND NOT EXISTS (SELECT 1 FROM request_logs WHERE realm = ? AND uid = ? AND time > ? AND time <= ?
           AND credit > 0 AND status >= 200 AND status < 300) ORDER BY id DESC LIMIT 1`,
        this.realm, uid, lastAt, this.realm, uid, lastAt, now,
      ).toArray()
      if (last?.credits === prevCredits) {
        before = parseExpiryDetails(last.expiry_buckets)
        // 旧版仅快照保留舍入差，只向余额和批次均吻合的历史点补回证据。
        if (before.expiryRounding && !state.expiryRounding) {
          const held = JSON.stringify(before.expiryBuckets)
          if (JSON.stringify(state.expiryBuckets) === held) state.expiryRounding = before.expiryRounding
          for (const s of state.samples) {
            if (s.at >= lastAt && s.credits === prevCredits && JSON.stringify(s.expiryBuckets) === held) {
              s.expiryRounding = before.expiryRounding
            }
          }
          if (state.ceilingPeakCredits === prevCredits && JSON.stringify(state.ceilingPeakExpiryBuckets) === held) {
            state.ceilingPeakExpiryRounding = before.expiryRounding
          }
        }
      }
    }
    // 等额汇总没有提供新的分配依据。首批可能已被舍入差完全抵消，仍以其原始日期核对。
    const keepDetails = summaryOnly && previous?.activeBuckets.length && credits === prevCredits && expiring === previous.expiring &&
      rawEarliestExpiry > now && (rawEarliestExpiry === previous.earliestExpiry || rawEarliestExpiry === state.expiryRounding?.expiry)
    if (!keepDetails && !packages?.length && previous?.activeBuckets.length && expiring > 0) {
      // 任务刷新可能只报合计。余额和临期同步下降时沿用最早到期优先，保留后续批次。
      const active = previous.activeBuckets
      const total = round6(active.reduce((sum, b) => sum + b.amount, 0))
      if (total === expiring || (total > expiring && round6(total - expiring) === round6(previous.credits - credits))) {
        const kept: ExpiryBucket[] = []
        let rest = expiring
        for (let i = active.length - 1; i >= 0 && rest > 0; i--) {
          const b = active[i]!
          const amount = Math.min(b.amount, rest)
          kept.unshift({ expiry: b.expiry, amount })
          rest = round6(rest - amount)
        }
        if (rawEarliestExpiry <= now || kept[0]?.expiry === rawEarliestExpiry) packages = kept
      }
    }
    const next = keepDetails ? {
      expiryBuckets: previous.activeBuckets, creditsExpiring: previous.expiring, creditsEarliestExpiry: previous.earliestExpiry,
      expiryRounding: state.expiryRounding && state.expiryRounding.expiry > now ? state.expiryRounding : undefined,
    } : activeExpiry()
    const { expiryBuckets: nextBuckets, creditsExpiring, creditsEarliestExpiry, expiryRounding } = next
    if (!previous) {
      // 跨单位的余额差没有消费含义。
      state.samples = []
      state.ceilingPeakResetAt = now
      delete state.ceilingPeakCredits
      delete state.ceilingPeakExpiryBuckets
      delete state.ceilingPeakExpiryRounding
    } else {
      const adjusted = before && codeArtsExpiryAdjustment(before, next,
        lastAt!, now, round6(prevCredits - credits), previous.expiredUnrefreshed, credits)
      settleExpiredBaseline(this.ctx.storage.sql, state, previous.expiredUnrefreshed, now, adjusted)
    }
    const prevPeak =
      typeof state.ceilingPeakCredits === 'number' &&
      Number.isFinite(state.ceilingPeakCredits) &&
      state.ceilingPeakCredits >= 0
        ? state.ceilingPeakCredits
        : undefined

    if (previous) {
      for (const b of previous.activeBuckets) {
        const left = nextBuckets.find(next => next.expiry === b.expiry)?.amount ?? 0
        if (left < b.amount) limitExpiryResidue(state, b.expiry, left)
      }
    }
    state.credits = credits
    state.creditsExpiring = creditsExpiring
    state.creditsEarliestExpiry = creditsEarliestExpiry
    state.balanceUnit = unit
    state.expiryRounding = expiryRounding
    if (nextBuckets.length > 0) {
      state.expiryBuckets = nextBuckets
    } else {
      delete state.expiryBuckets
    }
    const nextTimedBuckets = !sameUnit
      ? extractTimedBuckets(packages, nextBuckets, now)
      : keepDetails
        ? consumeTimedBuckets(state.timedBuckets, 0, now)
        : Array.isArray(packages) && packages.length > 0
          ? extractTimedBuckets(packages, nextBuckets, now)
          : state.timedBuckets?.length
            ? consumeTimedBuckets(state.timedBuckets, Math.max(0, round6(prevCredits - credits)), now)
            : extractTimedBuckets(undefined, nextBuckets, now)
    if (nextTimedBuckets.length > 0) {
      state.timedBuckets = nextTimedBuckets
    } else {
      delete state.timedBuckets
    }

    // ceiling 独立周期高水位基线：
    // 1. 首次建立或创新高时抬高峰值；
    // 2. 余额下降但发生显著新周期回升/充值时重置为当前值；
    // 3. 跨越上次到期桶发生自然过期滑落时同步扣减峰值，不误抬高消耗占比；
    // 4. 常规消耗下降保留原峰值。
    const significantRefill =
      (prevCredits <= 0 && credits > 0) ||
      (credits - prevCredits >= Math.max(10, prevCredits * 0.5))
    if (prevPeak === undefined || credits > prevPeak || (credits < prevPeak && significantRefill)) {
      if (prevPeak !== undefined && credits < prevPeak) state.ceilingPeakResetAt = now
      state.ceilingPeakCredits = credits
      state.ceilingPeakExpiryBuckets = nextBuckets
      state.ceilingPeakExpiryRounding = expiryRounding
    }

    if (typeof balance.isPaid === 'boolean') {
      state.isPaid = balance.isPaid
    }
    state.samples = appendBalanceSample(state.samples, now, credits, nextBuckets, expiryRounding)

    this.writeAccount(state, now)
    // 记录 SQLite 积分快照账本，支撑按日/任意区间精确扣分、过期剥离与签到增分统计
    recordCreditSnapshot(this.ctx.storage.sql, {
      realm: state.realm,
      uid: state.uid,
      provider: state.provider,
      credits,
      expiring: state.creditsExpiring,
      earliestExpiry: state.creditsEarliestExpiry,
      unit,
      expiryBuckets: nextBuckets,
      expiryRounding,
      at: now,
    })

    await this.enforceBurnRate(state, now)
    return true
  }

  /**
   * 单独更新账号的付费身份标识（`true` / `false`；传 `undefined` 清除回「未观测」）。
   */
  async setAccountPaid(uid: string, isPaid: boolean | undefined, now: number): Promise<boolean> {
    const state = this.readState(uid)
    if (state === undefined) return false
    if (typeof isPaid === 'boolean') {
      state.isPaid = isPaid
    } else {
      delete state.isPaid
    }
    this.writeAccount(state, now)
    return true
  }

  /**
   * 按**已落盘**的采样史判一次消耗速率，异常则软冷却。
   *
   * ⚠️ 必须单独成一个方法而不是内联进 `updateBalance`：`applyFailure` 内部
   * 会**重新读**账号再整体写回，与 `updateBalance` 的「读-改-写」不是同一次事务。
   * 分开写让这条「写完再判」的时序在代码上就看得见，不会被后人误合并成一次读改写。
   */
  private async enforceBurnRate(state: AccountState, now: number): Promise<void> {
    // ⚠️ 读**面板配置**而不是环境变量：面板改完要能立刻生效，
    // 否则「关掉熔断」还得重启容器，用户会以为开关坏了。
    //
    // ⚠️ 合并该账号自己的覆盖（用户 2026-10-22 要求按账号配）：
    // 「某几个号省着用、别的号随便烧」是真实需求，而熔断判的本来就是
    // **单个账号**的消耗曲线 —— 粒度天然在账号上。
    const safety = resolveSafetyFor(await this.getSafetyConfig(), state.safetyOverride)
    const config = { windowMs: safety.burnRateWindowMs, thresholdPct: safety.burnRateThresholdPct }
    // 关闭时直接返回：连判定函数都不进，省掉每条账号一次遍历。
    if (config.windowMs <= 0 || config.thresholdPct <= 0) return

    // ⚠️ 已在**硬冷却**（余额耗尽，直到次日 04:00）时不再判：软冷却分支会把
    // `coolKind` 从 `hard` 改写成 `soft`，等于把「没钱」降级成「被限流」，
    // 而 `until` 仍指向次日 —— 状态自相矛盾。余额为 0 时也谈不上「烧太快」。
    //
    // ⚠️ 判据统一走 `hardCooldownActive()`，**不要在这里手抄一遍**
    //（`applyFailure` 的 soft 分支与 `clearHardIfRecovered` 用的是同一份）——
    // 手抄判据 = 等着下次改判据时再漏一处，本仓库已经因此踩过多次。
    if (hardCooldownActive(state, now)) return

    const trip = detectBurnRate(state.samples, now, config)
    if (trip === undefined) return

    // 已在冷却中就不再刷日志（整点 cron 会在同一窗口内重复命中同一批采样）。
    // 冷却本身仍交给 `applyFailure` —— 它对「已冷却」是幂等的（不推进、不延长）。
    if (!isActive(state.until, now)) {
      // ⚠️ 日志只放 uid **前 8 位**与额度数字，**不含任何凭据**。
      console.warn(
        `[burn] 消耗速率异常：账号 ${state.uid.slice(0, 8)}… 在 ${Math.round(trip.windowMs / 1000)}s 内` +
          `消耗 ${trip.burned} 积分（${trip.pct}%），起点 ${trip.fromCredits} → 现 ${trip.credits}，已软冷却`,
      )
    }

    // 复用现有软冷却：`until` + `coolKind='soft'` + `softStreak` 指数退避，
    // 到期自动恢复，无需在这里另写恢复逻辑。
    await this.applyFailure({
      uid: state.uid,
      kind: 'soft',
      now,
      reason: `credits burn ${trip.pct}% / ${Math.round(trip.windowMs / 1000)}s`,
    })
  }

  /**
   * 解冻账号（面板「解冻」/ 导入新凭据后重置）。清全部惩罚态，但不动 `disabled`。
   *
   * ⚠️ 注释里原先还写着「签到后余额恢复」—— 那条路径**从未实现**，也不要在这里实现：
   * 「余额恢复」只该清 **`hard` 一维**（见 {@link clearHardIfRecovered}），
   * 而 `revive` 会把熔断/降权/模型冷却一起清掉。用 `revive` 做余额恢复
   * 等于「充了钱就顺手抹掉所有真实故障的观测」。
   *
   * ⚠️ 读账号走 {@link readState}（原来裸 `JSON.parse`，缺字段会随整体写回被固化）。
   */
  async revive(uid: string, now: number, credits?: number): Promise<boolean> {
    const state = this.readState(uid)
    if (state === undefined) return false

    this.resetForRevive(state, now, credits)
    this.writeAccount(state, now)
    return true
  }

  private resetForRevive(state: AccountState, now: number, credits?: number): void {
    state.until = 0
    state.coolKind = ''
    // ⚠️ **`reason` 是共用字段**：它同时承载「冷却原因」与「停用原因」
    //（`state.ts` 里 `disabled` 的注释就写着 reason 是停用原因）。
    // 无条件清空会把「已被手动停用」「session dead (12153 ×3)」这类真实故障
    // 从面板 hint 上抹掉 —— 账号明明还停着，却看不到为什么。
    // ⇒ 只在**没被停用**时才清；停用原因必须留着。
    if (!state.disabled) state.reason = ''
    state.softStreak = 0
    state.breakerUntil = 0
    state.retryCount = 0
    state.fails = 0
    state.degradeUntil = 0
    state.consecutiveFails = 0
    state.sessionDeadFails = 0
    state.modelCooldowns = {}
    state.modelConfirm = {}
    /**
     * ⚠️ **`restrictedUntil` 必须一起清**（S9，2026-10-22）。
     *
     * `revive` 的语义是「人工判定这个号是好的，重新开始」——面板「解冻」与
     * 「重新导入凭据」都走它。原来清了 until / breaker / degrade / model，
     * **唯独漏了 `restrictedUntil`**（11140 上游封号标记）⇒ 用户点完「解冻」，
     * 面板显示正常，账号却仍被 `healthy()` 排除 —— 又一例「状态看着对、行为不对」。
     *
     * ⚠️ 与 `setAccountDisabled` 无关：`disabled` 不在本方法里动（见上面的 `reason` 守卫）。
     */
    state.restrictedUntil = 0
    // 重新导入凭据或解冻时一并清除待重登/不可续期/吊销标记（保留手动 disabled 不变）
    delete state.needsRelogin
    delete state.reloginReason
    delete state.nonRenewable
    delete state.refreshRevoked
    delete state.refreshIdentityMismatch
    delete state.lastAuthError
    delete state.lastAuthErrorAt
    delete state.refreshFailStreak
    delete state.refreshFailSameStreak
    delete state.refreshFailSignature
    delete state.refreshBackoffUntil
    delete state.refreshBackoffKind
    delete state.checkinBlockedUntil
    delete state.checkinBlockedReason
    state.authFailStreak = 0
    // ⚠️ **必须一起清空采样历史与周期峰值**：revive 的语义是「人工判定这个号是好的，解冻」。
    state.samples = []
    delete state.displayBalance
    state.ceilingPeakResetAt = Math.trunc(now)
    delete state.ceilingPeakCredits
    delete state.ceilingPeakExpiryBuckets
    delete state.ceilingPeakExpiryRounding
    if (credits !== undefined) state.credits = credits
  }

  /**
   * **余额恢复 ⇒ 解冻 `hard`（402 余额耗尽）冷却**。
   *
   * ## 🔴 缺陷（2026-10-21 审查：这条能力曾只存在于注释里）
   *
   * `applyFailure` 的 `hard` 分支注释、`state.ts` 的维度表、`plans.ts:90` 与
   * `actions.ts:144` 都写着「余额恢复的冷却账号由调用方解冻」/「签到后余额恢复会自动解冻」，
   * 但全仓**从未实现**那条路径 —— `updateBalance` 刻意「绝不动惩罚态」，
   * `revive` 又只在导入凭据时被调用。后果是**实测可复现的**：
   * 用户充了钱、余额已是 2870，账号仍被锁到次日 04:00，
   * 面板显示「余额耗尽」，只能干等或手动点「解冻」。
   *
   * ## 为什么是「独立一步」而不是塞进 `updateBalance`
   *
   * 1. `updateBalance` 的语义被现有单测钉死为「只写额度三元组 + 采样，不碰惩罚态」
   *   （`tests/balance-refresh.test.ts`、`tests/burn-rate.test.ts`）。把解冻塞进去，
   *    那两个测试立刻红，而且「余额写入」会重新变成「会偷偷改惩罚态」的操作 ——
   *    正是当初它们要防的东西。
   * 2. 解冻是有**条件**的（新余额 > 0 且确实因 `hard` 在冷却），不是一个无条件的副作用。
   *    做成显式一步，调用点读起来就是「先落盘余额，再判是否恢复」，时序看得见。
   *
   * ## ⚠️ 只清 `hard` 这一维（这是本方法的全部要点）
   *
   * `until` / `coolKind` 是**冷却域**，与另外四维正交：
   * `breakerUntil`（我们自己怀疑它反复失败）、`degradeUntil`（连败降权）、
   * `restrictedUntil`（上游明确封号）、`modelCooldowns`（模型级限流）。
   * 它们各有**不同的现实原因**，充钱不能证明它们也好了 ——
   * 顺手清掉会掩盖真实故障（本仓库反复踩过「混清一维、真实故障被抹掉」的坑）。
   * 故这里**只**动 `until` / `coolKind` / `reason`，其余一个字段都不碰。
   *
   * ⚠️ `reason` 必须一起清：它是**冷却域**的展示文案（面板把它当作冷却原因），
   * 留着 `credit exhausted` 而冷却已解除，就会出现「账号可用但带着一条余额错误」，
   * 与 `setAccountDisabled(…, false)` 清 `reason` 的理由完全一致。
   *
   * @param credits 本次刷新到的**可用余额**（未取整前的原值即可，负数/NaN 一律视为未恢复）
   * @returns 是否真的清掉了一个 `hard` 冷却（供调用方记日志 / 测试断言）
   */
  async clearHardIfRecovered(uid: string, credits: number, now: number): Promise<boolean> {
    // ⚠️ 余额 0 / 负数 / NaN 都表示「没恢复」：上游偶尔回负值，而
    // `NaN <= 0` 是 false —— 若只写 `credits <= 0` 就会把 NaN 当成「有余额」。
    if (!Number.isFinite(credits) || credits <= 0) return false

    const state = this.readState(uid)
    if (state === undefined) return false
    // 只认「因 hard 且在冷却期内」这一种形态。已过期的 hard（等到了次日 04:00）
    // 不需要清 —— 它自己已经失效，动它只会产生一次无意义的写。
    if (!Number.isFinite(now) || !hardCooldownActive(state, now)) return false
    // 旧账号从未采样时的初始 0 代表未知，仍允许调用方直接提供首次余额。
    // 已有观测时，以硬冷却后的实际写入及当前有效余额为准，防止两步间插入新冷却或零余额。
    const last = state.samples.at(-1)
    // 人工复活会清空风控采样，持久化快照仍然可以证明此前余额为零或已经到期。
    const snapshot = last ? undefined : this.ctx.storage.sql.exec<{
      at: number; credits: number; expiring: number; earliest_expiry: number; expiry_buckets: string
    }>(
      `SELECT at, credits, expiring, earliest_expiry, expiry_buckets FROM credit_snapshots
       WHERE realm = ? AND uid = ? ORDER BY at DESC, id DESC LIMIT 1`, this.realm, uid,
    ).toArray()[0]
    const trusted = last ?? snapshot
    // 首笔查询若已被隔离，回调即使用较晚的时间，也不能把展示余额当成首次恢复。
    const observed = trusted !== undefined || state.balanceUnit !== undefined || state.credits !== 0 ||
      state.displayBalance !== undefined
    if (state.hardBalancePendingSince !== undefined && (observed || now < state.hardBalancePendingSince)) return false
    const checkAt = Math.max(now, trusted?.at ?? now, state.lastChargeAt ?? now)
    if (trusted) {
      const buckets = last?.expiryBuckets ?? parseExpiryBuckets(snapshot?.expiry_buckets)
      if (resolveEffectiveCredits({
        credits: trusted.credits,
        creditsExpiring: snapshot?.expiring ?? buckets.reduce((sum, b) => sum + b.amount, 0),
        creditsEarliestExpiry: snapshot?.earliest_expiry ?? buckets[0]?.expiry,
        expiryBuckets: buckets,
      }, checkAt).credits <= 0) return false
    }
    if (observed && (state.credits <= 0 || resolveEffectiveCredits(state, checkAt).credits <= 0)) return false

    state.until = 0
    state.coolKind = ''
    delete state.hardBalancePendingSince
    // ⚠️ `reason` 是共用字段（冷却原因 + 停用原因）。停用中的账号必须留着它，
    // 否则面板上「停用」那一行的原因变成空白，用户不知道是谁、为什么停的。
    if (!state.disabled) state.reason = ''

    this.writeAccount(state, now)
    // ⚠️ 日志只放 uid 前 8 位与余额数字，**不含任何凭据**（与本文件其它日志同口径）。
    // 这条日志是「为什么账号突然能用了」的唯一可观测依据。
    console.log(
      `[pool] 余额恢复，解冻 hard 冷却：uid=${state.uid.slice(0, 8)}… credits=${credits}`,
    )
    return true
  }

  /**
   * 记录「**今天已签到**」（首次成功与幂等命中都要调）。
   *
   * ## ⚠️ 为什么必须有这个方法
   *
   * `AccountState.lastCheckinDay` 早就存在（`state.ts:133`），面板也在读它
   *（账号列表的「签到 YYYY-MM-DD」标签）——
   * 但**从来没有代码写过它**，于是那个标签永远不显示。
   *
   * 这与 Go 侧的能力不对等：Go 在签到成功与幂等两条分支后都调
   * `Pool.NoteCheckinDone`（`internal/panel/panel.go:494,499`、
   * `internal/scheduler/scheduler.go:445,453`）。本项目漏了这一步。
   *
   * 「幂等命中也算今天已签」的理由同 Go 侧（`panel.go:491-493`）：
   * 上游对重复签到回的是业务码而不是错误，用户看到的状态就该是「已签」。
   *
   * ⚠️ 日期用**固定 UTC+8**（复用 `upstream/travel.ts:45` 的 `cstDay`，
   * 与签到活动的日界口径一致），不取本机时区 —— Workerd 恒为 UTC。
   *
   * ⚠️ 读账号走 {@link readState}（原来裸 `JSON.parse`，缺字段会随整体写回被固化）。
   */
  async noteCheckinDone(uid: string, now: number): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return
    state.lastCheckinDay = cstDay(now)
    delete state.checkinBlockedUntil
    delete state.checkinBlockedReason
    this.writeAccount(state, now)
  }

  /**
   * 记录「今日签到触发风控安全拦截（如 `blocked for security reasons`）」，
   * 将该账号的自动定时签到锁定至下一个北京时间次日 `00:00`，避免每小时 cron 重复撞枪口。
   * 手动触发签到仍允许显式重试；若后续签到成功，`noteCheckinDone` 会自动解锁。
   */
  async noteCheckinSecurityBlocked(uid: string, now: number, reason?: string): Promise<number> {
    const state = this.readState(uid)
    const until = nextBeijingMidnightMs(now)
    if (state === undefined) return until
    state.checkinBlockedUntil = until
    if (typeof reason === 'string' && reason.trim() !== '') {
      state.checkinBlockedReason = reason.trim().slice(0, 200)
    }
    this.writeAccount(state, now)
    return until
  }

  /**
   * 记录一次「非吊销 12153 续期失败」或「刚续期后偶发 401」（对齐 Magpie 0.2.89/0.2.90）。
   *
   * - 指数退避阶梯：1 / 2 / 4 / 8 / 16 分钟，退避窗内并发撞上只记一次；
   * - 前 5 次仅记录退避窗与诊断文案，绝不立即标 `needsRelogin` / `nonRenewable` / `disabled`；
   * - 仅同文案连续 6 次（或变化文案累计 12 次）才标 `needsRelogin = true`（不设 `refreshRevoked`），
   *   后续一旦正常请求成功可由 `noteSuccess` / `noteAuthSuccess` 自动摘帽恢复。
   */
  async noteRefreshTransientFailure(
    uid: string,
    now: number,
    input: { kind: 'unsure_refresh' | 'post_refresh_401'; reason: string; version?: string | null },
  ): Promise<{
    streak: number
    sameStreak: number
    backoffUntil: number
    waitMs: number
    markedRelogin: boolean
    deduped: boolean
  }> {
    const state = this.readState(uid)
    if (state === undefined || !this.matchesCredential(uid, input.version)) {
      return { streak: 0, sameStreak: 0, backoffUntil: 0, waitMs: 0, markedRelogin: false, deduped: false }
    }
    const step = advanceRefreshBackoff(
      {
        streak: state.refreshFailStreak ?? 0,
        sameStreak: state.refreshFailSameStreak ?? 0,
        signature: state.refreshFailSignature ?? '',
        backoffUntil: state.refreshBackoffUntil ?? 0,
        kind: state.refreshBackoffKind,
      },
      { now, kind: input.kind, reason: input.reason },
    )
    if (step.deduped) {
      return {
        streak: step.streak,
        sameStreak: step.sameStreak,
        backoffUntil: step.backoffUntil,
        waitMs: step.waitMs,
        markedRelogin: false,
        deduped: true,
      }
    }

    const cleanReason = input.reason.trim().slice(0, 500)
    state.refreshFailStreak = step.streak
    state.refreshFailSameStreak = step.sameStreak
    state.refreshFailSignature = step.signature
    state.refreshBackoffKind = input.kind
    state.lastAuthError = cleanReason
    state.lastAuthErrorAt = now
    state.lastErr = now

    if (step.shouldMarkRelogin) {
      delete state.refreshBackoffUntil
      const reloginMsg =
        input.kind === 'post_refresh_401'
          ? `刚续期后连续 ${step.streak} 次仍返回 401，暂标待重登（请求恢复后将自动摘帽）：${cleanReason}`
          : `续期连续 ${step.streak} 次遭遇非吊销异常，暂标待重登（请求恢复后将自动摘帽）：${cleanReason}`
      state.needsRelogin = true
      state.reloginReason = reloginMsg.slice(0, 500)
      if (!state.disabled) state.reason = state.reloginReason
    } else {
      state.refreshBackoffUntil = step.backoffUntil
    }

    this.writeAccount(state, now)
    return {
      streak: step.streak,
      sameStreak: step.sameStreak,
      // 标待重登后不再有退避窗；返回当前时刻而非 0，避免调用方把「无退避」误当成时间回到纪元
      backoffUntil: step.shouldMarkRelogin ? now : step.backoffUntil,
      waitMs: step.waitMs,
      markedRelogin: step.shouldMarkRelogin,
      deduped: false,
    }
  }

  /** 查询账号当前是否处于非吊销续期/刚续期 401 退避窗口内。 */
  async isRefreshBackoffActive(uid: string, now: number): Promise<{ active: boolean; until: number; streak: number }> {
    const state = this.readState(uid)
    if (state === undefined) return { active: false, until: 0, streak: 0 }
    const until = state.refreshBackoffUntil ?? 0
    return { active: until > now, until, streak: state.refreshFailStreak ?? 0 }
  }

  /**
   * 记录「今日定时签到已探测且需人工处理」，避免同一自然日内每个整点窗口重复打上游与刷屏日志。
   * 严禁写入 `lastCheckinDay` 或调用 `noteSuccess`，保持面板与日志如实显示「未代签」。
   */
  async noteManualCheckinNotified(uid: string, now: number): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return
    state.lastManualCheckinDay = cstDay(now)
    this.writeAccount(state, now)
  }

  /**
   * 记录「今日国际版网页端活跃打卡成功」的 UTC+8 日期。
   * 与 `noteCheckinDone`（每日签到）分开存，避免两个独立奖励互相压制。
   */
  async noteIntlChatDone(uid: string, now: number): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return
    state.lastIntlChatDay = cstDay(now)
    this.writeAccount(state, now)
  }

  /**
   * **人工**启用/停用某个账号（面板的「停用 / 启用」按钮）。
   *
   * ## ⚠️ 与 `disable()` / `applyFailure` 的区别（不要混用）
   *
   * | 入口 | 语义 | 谁能解除 |
   * |---|---|---|
   * | {@link setAccountDisabled} | **用户显式**停用 | 只有用户再点「启用」 |
   * | {@link disable} | 上游强信号（如 11140）判死 | 重新登录 / 人工清状态 |
   * | `applyFailure` | 失败累积到阈值后的自动熔断 | 时间到期自动恢复 |
   *
   * ⚠️ 故这里**同时清掉自动熔断/冷却**：
   * 用户说「启用」，意思是「我要用这个号」—— 若留着旧的 `until` /
   * `breakerUntil`，号虽然 `disabled=false` 但**仍然选不到**，
   * 面板上看起来「启用了却没用」。那是本项目反复踩到的
   * 「状态看着对、行为不对」型缺陷。
   *
   * ⚠️ 也清 `reason`：那是上一次失败的原因，留着会让面板显示
   * 「正常」却带着一条旧错误，误导排查。
   */
  async setAccountDisabled(uid: string, disabled: boolean, now: number): Promise<boolean> {
    const state = this.readState(uid)
    if (state === undefined) return false
    state.disabled = disabled
    if (disabled) {
      state.reason = '已被手动停用'
    } else {
      // ⚠️ 启用时**必须一并清掉自动惩罚状态**，否则「启用了仍选不到」。
      state.reason = ''
      state.until = 0
      state.breakerUntil = 0
      state.degradeUntil = 0
      state.coolKind = ''
      state.fails = 0
      state.retryCount = 0
      state.softStreak = 0
      state.consecutiveFails = 0
      state.sessionDeadFails = 0
      delete state.needsRelogin
      delete state.reloginReason
      delete state.nonRenewable
      delete state.refreshRevoked
      delete state.refreshIdentityMismatch
      delete state.refreshFailStreak
      delete state.refreshFailSameStreak
      delete state.refreshFailSignature
      delete state.refreshBackoffUntil
      delete state.refreshBackoffKind
      delete state.checkinBlockedUntil
      delete state.checkinBlockedReason
      state.authFailStreak = 0
    }
    this.writeAccount(state, now)
    return true
  }

  /**
   * 标记账号需要重新登录（`needsRelogin = true`），区别于手动停用 `disabled`（对标 `v2.2.4` PR #34/#36）。
   *
   * 仅设置 `needsRelogin` 与 `reloginReason`（及可选的 `nonRenewable`/`refreshRevoked`），**绝不置 `disabled = true`**；
   * 后续一旦凭据刷新成功（`putCredential`）或重登导入（`revive`），将自动清零恢复派发。
   */
  async markNeedsRelogin(
    uid: string,
    reason: string,
    now = Date.now(),
    opts?: { nonRenewable?: boolean; refreshRevoked?: boolean; refreshIdentityMismatch?: boolean; version?: string },
  ): Promise<boolean> {
    if (!this.matchesCredential(uid, opts?.version)) return false
    return this.markRelogin(uid, reason, now, opts)
  }

  private markRelogin(
    uid: string, reason: string, now: number,
    opts?: { nonRenewable?: boolean; refreshRevoked?: boolean; refreshIdentityMismatch?: boolean },
  ): boolean {
    const state = this.readState(uid)
    if (state === undefined) return false
    const cleanReason = reason.trim() || '凭据已过期，请重新登录'
    state.needsRelogin = true
    state.reloginReason = cleanReason
    state.lastAuthError = cleanReason.slice(0, 500)
    state.lastAuthErrorAt = now
    if (opts?.nonRenewable === true) state.nonRenewable = true
    if (opts?.refreshRevoked === true) state.refreshRevoked = true
    if (opts?.refreshIdentityMismatch === true) state.refreshIdentityMismatch = true
    if (!state.disabled) {
      state.reason = cleanReason
    }
    state.lastErr = now
    this.writeAccount(state, now)
    return true
  }

  /**
   * 清除账号的 `needsRelogin` 待重登标记（保留手动停用 `disabled` 原样不变）。
   */
  async clearNeedsRelogin(uid: string, now = Date.now()): Promise<boolean> {
    const state = this.readState(uid)
    if (state === undefined) return false
    if (
      state.needsRelogin !== true &&
      state.reloginReason === undefined &&
      state.nonRenewable !== true &&
      state.refreshRevoked !== true &&
      state.refreshIdentityMismatch !== true &&
      state.lastAuthError === undefined &&
      state.refreshFailStreak === undefined &&
      state.refreshBackoffUntil === undefined &&
      state.authFailStreak === 0
    ) {
      return false
    }
    const prevReloginReason = state.reloginReason ?? ''
    delete state.needsRelogin
    delete state.reloginReason
    delete state.nonRenewable
    delete state.refreshRevoked
    delete state.refreshIdentityMismatch
    delete state.lastAuthError
    delete state.lastAuthErrorAt
    delete state.refreshFailStreak
    delete state.refreshFailSameStreak
    delete state.refreshFailSignature
    delete state.refreshBackoffUntil
    delete state.refreshBackoffKind
    state.authFailStreak = 0
    if (!state.disabled && (state.reason === prevReloginReason || state.reason.includes('重新登录'))) {
      state.reason = ''
    }
    this.writeAccount(state, now)
    return true
  }

  /**
   * 显式禁用（人工操作）。
   *
   * ⚠️ **不是 11140 的入口**（S10，2026-10-22 澄清）：上游封号走
   * `applyFailure(kind:'restricted')`，只写 `restrictedUntil`、**不动 `disabled`** ——
   * 因为「上游封了这个号」和「用户主动停用」是两件事，前者会到期恢复，后者不会。
   * 原注释把两者混成一句，会让人以为封号会自动把账号打成终态。
   *
   * ⚠️ 读账号走 {@link readState}（原来裸 `JSON.parse`）。这条路径尤其不能漏归一：
   * 它写的是 `disabled=true` —— **终态**，用户之后很可能再也不会碰这条记录，
   * 缺字段（`provider` / `samples` / `restrictedUntil`）就被永久固化在库里。
   */
  async disable(uid: string, reason: string, now: number): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return
    state.disabled = true
    state.reason = reason
    this.writeAccount(state, now)
  }

  /** 创建账号（供导入 / 登录流程调用）。已存在则覆盖凭证以外的状态。 */
  async createAccount(
    input: { uid: string; nickname: string; realm: string; provider?: string; isPaid?: boolean },
    now: number,
  ): Promise<AccountState> {
    let existing = this.readState(input.uid)
    if (this.realm === 'cn' && existing?.provider === 'workbuddy') existing = await this.getAccount(input.uid)
    if (existing !== undefined) {
      if (typeof input.isPaid === 'boolean' && existing.isPaid !== input.isPaid) {
        existing.isPaid = input.isPaid
        this.writeAccount(existing, now)
      }
      return existing
    }
    // 强制对齐本分片 realm，防止跨分片写入误标。
    const provider = this.realm === 'cn' && input.provider === 'workbuddy' ? 'buddy' : input.provider
    const state = createAccountState({ ...input, realm: this.realm, provider })
    this.writeAccount(state, now)
    return state
  }

  // ─────────────────────── 凭据（加密存储） ───────────────────────

  private credentialVersion(uid: string): string | undefined {
    // 每次加密的随机 IV 用作内部版本，同一毫秒的重登也能区分。
    const raw = readCredential(this.ctx.storage.sql, uid, this.realm)
    if (!raw) return
    const { iv } = JSON.parse(raw)
    return typeof iv === 'string' && iv ? iv : undefined
  }

  private matchesCredential(uid: string, version?: string | null): boolean {
    return version === undefined || (version !== null && this.credentialVersion(uid) === version)
  }

  // 切换企业时双令牌可能不变。取版本和识别重复提交必须核对同一组字段。
  private matchesBuddySnapshot(
    current: ProviderCredential | undefined, accessToken: string, refreshToken: string, enterpriseId?: string,
  ): boolean {
    return current?.accessToken === accessToken && current.refreshToken === refreshToken &&
      (current.extras?.enterpriseId ?? '') === (enterpriseId ?? '')
  }

  async buddyCredentialVersion(uid: string, accessToken: string, refreshToken: string, enterpriseId?: string): Promise<string | null> {
    if (this.realm !== 'cn' || this.readState(uid)?.provider !== 'buddy') return null
    // 解密前后都核对版本，避免排队期间重登。版本仅供内部 RPC 使用。
    const version = this.credentialVersion(uid)
    if (!version) return null
    const current = await this.getCredential(uid) as ProviderCredential | undefined
    if (current?.extras?.realm === 'global' || current?.extras?.domain?.includes('workbuddy.ai')) return null
    return this.matchesBuddySnapshot(current, accessToken, refreshToken, enterpriseId) &&
      this.matchesCredential(uid, version) && this.readState(uid)?.provider === 'buddy' ? version : null
  }

  /** 凭据加密后按分片与版本写入并同步付费状态。未配置 CREDENTIAL_KEY 时拒绝落库。 */
  async putCredential(uid: string, credential: unknown, now: number): Promise<void> {
    // 旧名迁移只改账号状态。旧凭据的 provider 可能仍是 workbuddy 或缺失，
    // 不能用它决定是否执行版本检查。仅国内版续期携带前置版本。
    let version: string | undefined
    if (credential && typeof credential === 'object' && 'refreshOfVersion' in credential) {
      const { refreshOfVersion, ...clean } = credential
      if (typeof refreshOfVersion !== 'string' || !refreshOfVersion) throw new Error('续期凭据版本无效。')
      version = refreshOfVersion
      credential = { ...clean, provider: 'buddy' }
    }
    const key = requireCredentialKey(this.env.CREDENTIAL_KEY)
    const ciphertext = await encryptCredential(key, credential)
    // 加密期间账号可能重登、删除或改变归属。核验通过后到写入之间不能再让出执行权。
    const state = this.readState(uid)
    if (version !== undefined && (this.realm !== 'cn' || state?.provider !== 'buddy')) {
      throw new Error('国内版账号归属已改变，已丢弃续期结果。')
    }
    if (!this.matchesCredential(uid, version)) {
      // 单飞的另一等待方可能已经保存同一结果，不能重复落库或清除后来设置的状态。
      const saved = await this.getCredential(uid) as ProviderCredential | undefined
      const fresh = credential as ProviderCredential
      if (this.matchesBuddySnapshot(saved, fresh.accessToken, fresh.refreshToken, fresh.extras?.enterpriseId)) return
      throw new Error('账号凭据已更新，已丢弃旧版本的续期结果。')
    }
    writeCredential(this.ctx.storage.sql, uid, this.realm, ciphertext, now)
    // ⚠️ 必须先加密并成功落盘，再写内存缓存 —— 若先写缓存，缺密钥/写库失败会留下
    // 一条「幽灵凭据」：getCredential 命中缓存返回未落盘的新值，重启后又变回旧值。
    this.credentialCache.set(uid, { ciphertext, value: credential })

    const inferredPaid = extractPaidStatusFromSummary(credential)
    if (state !== undefined) {
      let stateChanged = false
      if (typeof inferredPaid === 'boolean' && state.isPaid !== inferredPaid) {
        state.isPaid = inferredPaid
        stateChanged = true
      }
      // 凭据刷新成功或重新登录导入新凭据时，自动清除 needsRelogin / nonRenewable / refreshRevoked / 续期退避与鉴权连败计数（绝不解除手动 disabled！）
      if (
        state.needsRelogin === true ||
        state.reloginReason !== undefined ||
        state.nonRenewable === true ||
        state.refreshRevoked === true ||
        state.refreshIdentityMismatch === true ||
        state.refreshFailStreak !== undefined ||
        state.refreshBackoffUntil !== undefined ||
        state.authFailStreak !== 0
      ) {
        const prevReloginReason = state.reloginReason ?? ''
        delete state.needsRelogin
        delete state.reloginReason
        delete state.nonRenewable
        delete state.refreshRevoked
        delete state.refreshIdentityMismatch
        delete state.lastAuthError
        delete state.lastAuthErrorAt
        delete state.refreshFailStreak
        delete state.refreshFailSameStreak
        delete state.refreshFailSignature
        delete state.refreshBackoffUntil
        delete state.refreshBackoffKind
        state.authFailStreak = 0
        if (!state.disabled && (state.reason === prevReloginReason || state.reason.includes('重新登录'))) {
          state.reason = ''
        }
        stateChanged = true
      }
      if (stateChanged) {
        this.writeAccount(state, now)
      }
    }
  }

  /** 只合并同一版本的扩展字段。加密期间若发生重登或续期，放弃本次写入。 */
  async patchCredentialExtras(
    uid: string,
    extrasPatch: Record<string, string>,
    now: number,
    expectedVersion?: string | null,
  ): Promise<boolean> {
    const version = expectedVersion === undefined ? this.credentialVersion(uid) : expectedVersion
    if (!version || !this.matchesCredential(uid, version)) return false
    const entries = Object.entries(extrasPatch)
    if (entries.length === 0) return false
    const current = (await this.getCredential(uid)) as Record<string, unknown> | undefined
    if (current === undefined || typeof current !== 'object') return false
    const curExtras =
      typeof current['extras'] === 'object' && current['extras'] !== null && !Array.isArray(current['extras'])
        ? { ...(current['extras'] as Record<string, string>) }
        : {}
    let changed = false
    for (const [k, v] of entries) {
      if (curExtras[k] !== v) {
        curExtras[k] = v
        changed = true
      }
    }
    if (!changed) return false
    const merged = { ...current, extras: curExtras }
    const key = requireCredentialKey(this.env.CREDENTIAL_KEY)
    const ciphertext = await encryptCredential(key, merged)
    if (!this.matchesCredential(uid, version)) return false
    writeCredential(this.ctx.storage.sql, uid, this.realm, ciphertext, now)
    this.credentialCache.set(uid, { ciphertext, value: merged })
    return true
  }

  /** 本分片的写入时间仅供保活节流，expiresAt 未知时也能安排续期。 */
  async credentialUpdatedAt(uid: string): Promise<number | undefined> {
    return readCredentialUpdatedAt(this.ctx.storage.sql, uid, this.realm)
  }

  /**
   * 记录一次**鉴权成功**：清零连续鉴权失败计数。
   *
   * ⚠️ 必须清零：否则偶发 401（网络抖动 / 上游瞬时故障）会累积到阈值，
   * 把健康账号误判成「需重新登录」。
   */
  async noteAuthSuccess(uid: string): Promise<void> {
    const state = this.readState(uid)
    if (state === undefined) return
    const hasBackoff =
      state.refreshFailStreak !== undefined ||
      state.refreshBackoffUntil !== undefined ||
      state.refreshFailSignature !== undefined
    const canClearRelogin = state.refreshRevoked !== true && state.refreshIdentityMismatch !== true && (state.needsRelogin === true || state.reloginReason !== undefined || state.nonRenewable === true)
    if (state.authFailStreak === 0 && !hasBackoff && !canClearRelogin && state.lastAuthError === undefined) return
    const prevReloginReason = state.reloginReason ?? ''
    state.authFailStreak = 0
    delete state.refreshFailStreak
    delete state.refreshFailSameStreak
    delete state.refreshFailSignature
    delete state.refreshBackoffUntil
    delete state.refreshBackoffKind
    if (state.refreshRevoked !== true && state.refreshIdentityMismatch !== true) {
      delete state.needsRelogin
      delete state.reloginReason
      delete state.nonRenewable
      delete state.lastAuthError
      delete state.lastAuthErrorAt
      if (!state.disabled && (state.reason === prevReloginReason || state.reason.includes('重新登录'))) {
        state.reason = ''
      }
    }
    this.writeAccount(state, Date.now())
  }

  /**
   * 记录一次**鉴权失败**（续期之后仍然失败的那种）。
   *
   * 连续 {@link AUTH_FAIL_LIMIT} 次 ⇒ 自动 `disabled` + `reason='需重新登录'`。
   *
   * ## 🔴 为什么必须自动禁用（2026-11-05 线上事故）
   *
   * 账号 `2f7e22bc` 连续 **13 天**每小时报 `upstream 401`（共 **293 次**）：
   * 它的 `expiresAt` 写着 9 天后才过期 ⇒ 续期判据永不触发；
   * 它当时没有流量 ⇒ 请求路径的续期重试也轮不到它。
   * 结果它一直空转、面板一直显示「正常」，**4211 积分白白闲置两周**。
   *
   * ⚠️ 自动禁用是**可见的**（面板红标 + 日志），比「静默空转」好得多 ——
   * 用户至少要能看到「这个号需要重新登录」。
   * ⚠️ 不删凭据：重登即可恢复，不丢任何数据。
   *
   * @returns 计数与是否本次触发了自动禁用
   */
  async noteAuthFailure(uid: string, now: number, reason: string): Promise<{ streak: number; disabled: boolean }> {
    const state = this.readState(uid)
    if (state === undefined) return { streak: 0, disabled: false }
    // ⚠️ 已经停用的不再累加（否则每次 cron 都会重写一遍库，纯浪费配额）
    if (state.disabled) return { streak: state.authFailStreak, disabled: false }

    state.authFailStreak += 1
    state.lastErr = now
    let disabled = false
    if (state.authFailStreak >= AUTH_FAIL_LIMIT) {
      state.disabled = true
      // ⚠️ `reason` 是共用字段（同时承载冷却原因与停用原因），这里写明是**鉴权**失败，
      // 让用户在面板上能直接知道「该重新登录」而不是「去查别的问题」。
      state.reason = `需重新登录：${reason}（连续 ${state.authFailStreak} 次）`
      disabled = true
    }
    this.writeAccount(state, now)
    return { streak: state.authFailStreak, disabled }
  }

  /** 仅复用与当前分片密文一致的解密缓存，返回含 extras 的独立副本。 */
  async getCredential(uid: string): Promise<unknown | undefined> {
    const ciphertext = readCredential(this.ctx.storage.sql, uid, this.realm)
    if (ciphertext === undefined) return undefined
    const cached = this.credentialCache.get(uid)
    let cred = cached?.ciphertext === ciphertext ? cached.value : undefined
    if (cred === undefined) {
      const key = requireCredentialKey(this.env.CREDENTIAL_KEY)
      cred = await decryptCredential(key, ciphertext)
      if (readCredential(this.ctx.storage.sql, uid, this.realm) !== ciphertext) return this.getCredential(uid)
      // 旧版可能已误存续期前置条件，读回时剔除，避免后续合并 extras 再次写入。
      if (cred && typeof cred === 'object' && 'refreshOfVersion' in cred) delete cred.refreshOfVersion
      this.credentialCache.set(uid, { ciphertext, value: cred })
    }
    if (cred !== null && typeof cred === 'object' && !Array.isArray(cred)) {
      const obj = cred as Record<string, unknown>
      const rawExtras = obj.extras
      const extras =
        rawExtras !== null && typeof rawExtras === 'object' && !Array.isArray(rawExtras)
          ? { ...(rawExtras as Record<string, unknown>) }
          : {}
      return { ...obj, extras }
    }
    return cred
  }

  /** 一次 RPC 批量读取本分片有效期（毫秒）。单条解密失败或到期时间未知时返回 null。 */
  async listCredentialExpiry(now: number): Promise<Record<string, number | null>> {
    void now
    const out: Record<string, number | null> = {}
    // ⚠️ `requireCredentialKey` 返回的是**字符串密钥**（内部再派生），
    // 而 `decryptCredential(secret: string, stored: string)` 收的也是字符串 ——
    // 我第一版误标成 `CryptoKey` 并传给 `decryptCredential`，两处类型都不对。
    let key: string
    try {
      key = requireCredentialKey(this.env.CREDENTIAL_KEY)
    } catch {
      // 未配密钥 ⇒ 全部无从判断（不是错误，是「读不到」）。
      return out
    }
    // ⚠️ `listCredentialUids()` 是 **async**（DO 方法），必须 await。
    for (const uid of await this.listCredentialUids()) {
      const ciphertext = readCredential(this.ctx.storage.sql, uid, this.realm)
      if (ciphertext === undefined) {
        out[uid] = null
        continue
      }
      try {
        const credential = (await decryptCredential(key, ciphertext)) as { expiresAt?: unknown }
        const e = credential?.expiresAt
        out[uid] = typeof e === 'number' && Number.isFinite(e) && e > 0 ? e : null
      } catch {
        // 解密失败（密钥换了 / 数据损坏）⇒ 如实记 null，不让整表失败。
        out[uid] = null
      }
    }
    return out
  }

  /** 删除凭据。 */
  async removeCredential(uid: string): Promise<void> {
    /**
     * ⚠️ **必须先清内存缓存**（S12，2026-10-22）。
     *
     * 原来这里只删库，不清 `credentialCache` —— 而 `deleteCredential()` 会清。
     * 于是「删掉凭据」之后，`getCredential` 仍能从缓存里拿到那份已删的凭据：
     * 面板上账号没了凭据，实际却还能用（用户报「删了怎么还在跑」）。
     * 两条删除路径必须同一口径。
     */
    this.credentialCache.delete(uid)
    deleteCredential(this.ctx.storage.sql, uid, this.realm)
  }

  /** 列出持有凭据的 uid（**不返回密文**）。 */
  async listCredentialUids(): Promise<string[]> {
    return listCredentialUids(this.ctx.storage.sql, this.realm)
  }

  // ─────────────────────── 登录会话（设备码） ───────────────────────

  /**
   * 保存登录会话。
   *
   * ⚠️ 必须持久化：isolate 随时可能被回收，「发起登录」与「轮询结果」
   * 会落到不同 isolate。放内存会表现为「state 永远未知」。
   */
  async saveLoginSession(state: string, payload: unknown, expiresAt: number): Promise<void> {
    writeLoginSession(this.ctx.storage.sql, state, JSON.stringify(payload), expiresAt)
  }

  /**
   * 读登录会话（已过期视为不存在）。
   *
   * ⚠️ 同 `getCredential`：返回 `unknown`，泛型不透传 DO RPC。
   */
  async getLoginSession(state: string, now: number): Promise<unknown | undefined> {
    const raw = readLoginSession(this.ctx.storage.sql, state, now)
    return raw === undefined ? undefined : JSON.parse(raw)
  }

  /** 删除登录会话（完成或放弃后清理）。 */
  async removeLoginSession(state: string): Promise<void> {
    deleteLoginSession(this.ctx.storage.sql, state)
  }

  /** 清理过期登录会话。 */
  async pruneLoginSessions(now: number): Promise<number> {
    return pruneLoginSessions(this.ctx.storage.sql, now)
  }

  // ─────────────────────── 模型开关 ───────────────────────

  /**
   * 读某供应商被**停用**的模型 id 列表。
   *
   * ⚠️ 这是「面板层」的开关，与「模型级冷却」（上游限流）是两回事：
   * - 冷却：上游说这个模型暂时不可用，**自动**恢复；
   * - 停用：用户**手动**选择不用它，只有手动才能恢复。
   *
   * 两者不能混用一个字段 —— 混了会导致「手动停用的模型在冷却到期后
   * 自动复活」，或「被限流的模型被误认为用户停用」。
   */
  async getDisabledModels(provider: string): Promise<string[]> {
    const all = (await this.ctx.storage.get<Record<string, string[]>>('disabledModels')) ?? {}
    return all[provider] ?? []
  }

  /** 设置某供应商的停用模型列表。 */
  /**
   * 清账号级冷却与熔断（`until` / `breakerUntil` / `degradeUntil` / 连续失败计数）。
   *
   * ⚠️ 运维入口：排查「账号明明健康却选不到号」时用 ——
   * 实测踩到：codearts 账号因连续失败进了熔断（`breakerUntil` 未来 7 分钟），
   * 面板显示 disabled=false、until=0，但 pick 就是不返回它，
   * 报的是「没有可用账号」—— 完全看不出是熔断。
   *
   * 与 `clearModelCooldowns` 分开：那个清**模型级**，这个清**账号级**。
   */
  async clearCooldowns(realm: string, uid?: string): Promise<number> {
    if (realm !== this.realm) return 0
    const states = uid === undefined ? this.accounts(realm).byUid.values() : [this.readState(uid)]
    let n = 0
    for (const current of states) {
      if (current === undefined) continue
      /**
       * 🔴 **必须把「全部维度」都清掉**（2026-10-21 审查补，M2 指出语义碎片化）。
       *
       * 原来只清账号级的 `until / breakerUntil / degradeUntil / coolKind / fails / …`，
       * **漏了 `modelCooldowns` 与 `restrictedUntil`**：
       * - 用户点面板「解冻」，模型级冷却还在 ⇒ 该模型仍然选不到，
       *   面板却显示「正常」⇒ 典型的「状态看着对、行为不对」。
       * - `restrictedUntil`（11140 上游封号标记）也留着 ⇒ 用户以为解冻了，
       *   实际仍被排除。
       *
       * ⚠️ 「解冻」的语义是**用户显式要求重新开始**，故这里清掉**所有**惩罚态。
       * 与 `setAccountDisabled` 的区别：那个只切 `disabled` 位，顺带清自动熔断；
       * 本方法是「把惩罚态归零」，是面板「解冻」按钮的语义。
       */
      const hasModelCooldowns = Object.keys(current.modelCooldowns).length > 0
      const hasModelConfirm = Object.keys(current.modelConfirm ?? {}).length > 0
      const hasRefreshBackoff =
        current.refreshBackoffUntil !== undefined ||
        current.refreshFailStreak !== undefined ||
        current.refreshBackoffKind !== undefined ||
        current.refreshFailSignature !== undefined ||
        current.refreshFailSameStreak !== undefined
      const hasClearableReason = !current.disabled && current.reason !== ''
      if (
        current.until !== 0
        || current.coolKind !== ''
        || current.hardBalancePendingSince !== undefined
        || current.breakerUntil !== 0
        || current.degradeUntil !== 0
        || current.restrictedUntil !== 0
        || current.fails !== 0
        || hasModelCooldowns
        || hasModelConfirm
        || hasRefreshBackoff
        || hasClearableReason
      ) {
        const state = { ...current }
        state.until = 0
        state.breakerUntil = 0
        state.degradeUntil = 0
        state.restrictedUntil = 0
        state.coolKind = ''
        state.fails = 0
        state.retryCount = 0
        state.softStreak = 0
        state.consecutiveFails = 0
        state.sessionDeadFails = 0
        // 清理非吊销续期退避相关字段
        delete state.refreshBackoffUntil
        delete state.refreshFailStreak
        delete state.refreshBackoffKind
        delete state.refreshFailSignature
        delete state.refreshFailSameStreak
        // 未停用账号一并清理冷却遗留原因
        if (!state.disabled) state.reason = ''
        // 模型级冷却与确认计数一并归零（否则 `modelConfirm` 会让下次更快熔断）
        state.modelCooldowns = {}
        state.modelConfirm = {}
        this.writeAccount(state, Date.now())
        n += 1
      }
    }
    return n
  }

  async setDisabledModels(provider: string, models: string[]): Promise<void> {
    const all = (await this.ctx.storage.get<Record<string, string[]>>('disabledModels')) ?? {}
    all[provider] = models
    await this.ctx.storage.put('disabledModels', all)
  }

  // ─────────────────────── 用量统计 ───────────────────────

  /**
   * 记录一次请求的用量。
   *
   * ⚠️ 整条环形缓冲存在**一个 storage key** 里（`usage:ring`），而不是一行一条记录。
   * 理由：Free 计划 DO 行写入配额 100,000/天，一次对话写一行会在正常使用下撞配额；
   * 而我们要的是**近期趋势**，不是审计账本。
   *
   * 单次读改写：DO 是单线程的，不存在并发写覆盖问题。
   */
  async recordUsage(record: UsageRecord): Promise<void> {
    const state = await this.loadUsageState()
    recordUsageInto(state, record, record.at)
    // ⚠️ **一次写**（`ring` + `days` 同在一个 key）—— 见 `store/usage.ts` 文件头：
    // 拆成两个 key 会让每笔请求写两次，白白翻倍 DO 行写入配额消耗。
    await this.ctx.storage.put(USAGE_STATE_KEY, state)
  }

  /**
   * 读取用量概览（聚合在内存里做）。
   *
   * @param windowDays - 1 = 今日；7 = 近 7 天；30 = 近 30 天；0 = 全部。
   */
  async usageSummary(windowDays = 0): Promise<UsageSummary> {
    const state = await this.loadUsageState()
    return summarizeUsageState(state, windowDays, Date.now())
  }

  /**
   * 清空用量记录（**明细与按天聚合一起清**）。
   *
   * ⚠️ 必须两个都清：只清明细会让「近 30 天」仍然报出旧数字，
   * 而用户刚点了「清空」—— 那是本项目反复警告的「状态看着对、行为不对」。
   */
  async clearUsage(): Promise<void> {
    await this.ctx.storage.put(USAGE_STATE_KEY, emptyUsageState())
    // 顺带清掉旧 key，免得下次迁移又把旧数据搬回来。
    await this.ctx.storage.delete(LEGACY_USAGE_RING_KEY)
  }

  /**
   * 读用量状态，并把**旧版数据迁移**过来。
   *
   * 旧版只把裸明细数组存在 `usage:ring`，没有按天聚合（这正是
   * 「用量始终 500」那个缺陷的成因）。升级后第一次读时把它回放成聚合，
   * 用户已有的历史不会凭空消失。
   *
   * ⚠️ 迁移是**幂等**的：写完新 key 后删掉旧 key，故只会发生一次。
   * ⚠️ 迁移**不回放成未来日键**：`pruneUsageDays` 会挡掉时钟异常产生的键。
   */
  private async loadUsageState(): Promise<UsageState> {
    const state = await this.ctx.storage.get<UsageState>(USAGE_STATE_KEY)
    if (state !== undefined && Array.isArray(state.ring) && typeof state.days === 'object') {
      return state
    }
    const legacy = await this.ctx.storage.get<UsageRecord[]>(LEGACY_USAGE_RING_KEY)
    if (legacy === undefined || !Array.isArray(legacy)) {
      return emptyUsageState()
    }
    const migrated = migrateUsageState(legacy, Date.now())
    await this.ctx.storage.put(USAGE_STATE_KEY, migrated)
    await this.ctx.storage.delete(LEGACY_USAGE_RING_KEY)
    return migrated
  }

  // ─────────────────────── 请求日志（SQLite 原生索引表，单行写入，保留万条） ───────────────────────

  /**
   * 追加一条请求日志至 SQLite `request_logs` 索引表（替代原 `log:ring` 整块 JSON 覆写，容量 200 → 10,000）。
   */
  async appendLog(entry: Record<string, unknown>): Promise<void> {
    appendRequestLogWithUsage(this.ctx.storage, this.realm, entry)
  }

  /** 查询指定 UTC+8 自然日的真实积分消耗（按模型/按账号 + 余额快照 burn/gained + 近 7 日趋势）。 */
  async getDailyCredits(sinceMs: number, untilMs: number, trendStartDay: string): Promise<{
    deltas: CreditDeltaSummary
    byModel: DailyCreditModelRow[]
    byAccount: DailyCreditAccountRow[]
    trend: DailyCreditDayPoint[]
  }> {
    const deltas = summarizeCreditDeltas(this.ctx.storage.sql, this.realm, sinceMs, untilMs)
    const q = queryDailyCredits(this.ctx.storage.sql, this.realm, sinceMs, untilMs, trendStartDay)
    return { deltas, byModel: q.byModel, byAccount: q.byAccount, trend: q.trend }
  }

  /** 多周期积分汇总查询（先幂等补齐历史账本，再按自然日/小时粒度聚合）。 */
  async getCreditsSummary(input: {
    sinceDay?: string
    untilDay: string
    trendGranularity: 'hour' | 'day'
    dayStartMs?: number
    dayEndMs?: number
  }): Promise<CreditsPeriodQueryResult> {
    ensureCreditLedgersBackfilled(this.ctx.storage.sql, this.realm)
    return queryCreditsPeriodSummary(this.ctx.storage.sql, this.realm, input)
  }

  /** 读最近请求日志（最新的在前，保持既有调用方兼容）。 */
  async readLogs(limit = 100): Promise<Array<Record<string, unknown>>> {
    const res = queryRequestLogs(this.ctx.storage.sql, this.realm, {
      limit: Math.max(1, Math.min(limit, 500)),
    })
    if (res.items.length > 0) return res.items
    // 兼容升级过渡：新表尚空时惰性回读旧 `log:ring`
    const legacy = (await this.ctx.storage.get<Array<Record<string, unknown>>>('log:ring')) ?? []
    return legacy.slice(-Math.max(1, Math.min(limit, 200))).reverse()
  }

  /** 多维条件筛选与分页查询 SQLite `request_logs`（按模型、账号、状态、关键词、时间窗口）。 */
  async queryLogs(filter?: RequestLogFilter): Promise<RequestLogQueryResult> {
    const res = queryRequestLogs(this.ctx.storage.sql, this.realm, filter)
    if (res.total > 0) return res
    // 无筛选条件且新表尚空时兼容旧 `log:ring`
    const hasFilter =
      filter !== undefined &&
      Boolean(filter.model || filter.uid || filter.type || filter.status !== undefined || filter.q || filter.since || filter.until)
    if (!hasFilter) {
      const legacy = (await this.ctx.storage.get<Array<Record<string, RequestLogJson>>>('log:ring')) ?? []
      if (legacy.length > 0) {
        const lim = Math.max(1, Math.min(filter?.limit ?? 100, 500))
        return { items: legacy.slice(-lim).reverse(), total: legacy.length }
      }
    }
    return res
  }

  /** 清空本分片日志（同步清理新表与旧 `log:ring`）。 */
  async clearLogs(): Promise<void> {
    clearRequestLogs(this.ctx.storage.sql, this.realm)
    await this.ctx.storage.put('log:ring', [])
  }

  /** 查询区间内各账号真实扣分与签到/充能增分汇总（SQLite `credit_snapshots` 账本）。 */
  async getCreditDeltas(sinceMs: number, untilMs: number): Promise<CreditDeltaSummary> {
    return summarizeCreditDeltas(this.ctx.storage.sql, this.realm, sinceMs, untilMs)
  }

  /** 查询区间内各模型每 100M Token 实测烧分换算（SQLite `request_logs` 聚合）。 */
  async getModelCreditRates(sinceMs: number, untilMs: number): Promise<ModelCreditRate[]> {
    return queryModelCreditRates(this.ctx.storage.sql, this.realm, sinceMs, untilMs)
  }

  /** 基于相邻 `credit_snapshots` 单模型扣分窗口反算各模型每 1 亿 Token 真实扣分。 */
  async getModelCostRates(realm: string, now?: number, days?: number): Promise<ModelCostRateStat[]> {
    return queryModelCostRates(this.ctx.storage.sql, realm, now ?? Date.now(), days ?? 30)
  }

    /**
   * 清除模型级冷却（面板「解冻」用）。
   *
   * ## 为什么必须有这个入口
   *
   * 模型级冷却的退避是 **6 小时起步、封顶 24 小时**（对齐上游语义：11102 =
   * 该后端没有这个模型）。但有些失败**并不是上游真的没有这个模型**，
   * 而是我方请求有问题（实测：模型名带了 `provider/` 前缀，
   * 上游回 `model [...] service info not found`，被记成 11102）。
   *
   * 那种情况下用户会看到「这个模型选不到号」并**只能等 6 小时** ——
   * 而真实原因是我们的 bug 已经修好了。故必须留人工纠正入口。
   *
   * @param model 指定模型则只清它；不传则清全部。
   */
  async clearModelCooldowns(realm: string, uid: string | undefined, model?: string): Promise<number> {
    if (realm !== this.realm) return 0
    const states = uid === undefined ? this.accounts(realm).byUid.values() : [this.readState(uid)]
    let cleared = 0
    for (const current of states) {
      if (current === undefined) continue
      const cooldowns = current.modelCooldowns
      const confirms = current.modelConfirm ?? {}
      const count = model === undefined ? Object.keys(cooldowns).length : Number(Object.hasOwn(cooldowns, model))
      const hasConfirm = model === undefined ? Object.keys(confirms).length > 0 : Object.hasOwn(confirms, model)
      if (count === 0 && !hasConfirm) continue
      const modelCooldowns: AccountState['modelCooldowns'] = model === undefined ? {} : { ...cooldowns }
      const modelConfirm: AccountState['modelConfirm'] = model === undefined ? {} : { ...confirms }
      if (model !== undefined) {
        delete modelCooldowns[model]
        delete modelConfirm[model]
      }
      this.writeAccount({ ...current, modelCooldowns, modelConfirm }, Date.now())
      cleared += count
    }
    return cleared
  }

  // ─────────────────────── 国内版会话保护 ───────────────────────

  async buddyPausedUntil(now = Date.now()): Promise<number> {
    if (this.realm !== 'cn') return 0
    // 所有入口共用主干的熔断状态和写入队列。
    const gate = await this.sessionDeadCircuitStatus('buddy', now)
    return gate.active ? gate.until : 0
  }

  async noteBuddyRefreshSuccess(uid: string, now = Date.now(), version?: string, startedAt?: number): Promise<void> {
    const account = this.readState(uid)
    if (this.realm !== 'cn' || account?.provider !== 'buddy' || account.needsRelogin || account.disabled) return
    // 后台成功只能移除本账号更早的命中，不能提前解除熔断。
    await this.healSessionDeadCircuitOnSuccess(this.normalizeCircuitProvider('buddy'), uid, now, startedAt, { version })
  }

  async noteBuddyRevocation(uid: string, now = Date.now(), reason?: string, version?: string): Promise<number> {
    if (this.realm !== 'cn') return 0
    // 调用方已核验业务码和吊销消息，禁用及待重登账号由统一入口排除。
    const gate = await this.noteSessionDeadRevoked('buddy', uid, now, reason, version)
    return gate.active ? gate.until : 0
  }

  async buddyConservativeMode(): Promise<boolean> {
    return this.realm === 'cn' && (await this.getSafetyConfig()).limitChat
  }

  async reserveBuddyTaskStart(now: number): Promise<number> {
    if (!await this.buddyConservativeMode()) return 0
    return this.runCircuitMutation(async () => {
      // 每分钟最多启动一个计划，其余仍保留在各自的 TaskRunner 队列。
      const key = 'buddy:nextTaskStart'
      const next = await this.ctx.storage.get<number>(key) ?? 0
      if (next > now) return next
      await this.ctx.storage.put(key, now + 60_000)
      return 0
    })
  }

  async reserveBuddyChat(uid: string, now = Date.now(), probeUntil?: number): Promise<{ until: number; rateLimited: boolean } | undefined> {
    if (this.realm !== 'cn') return
    return this.runCircuitMutation(async () => {
      // 每次实际派发前复核，重试与自动续写也计入限额。
      const until = await this.buddyPausedUntil(now)
      if (until) {
        const target = probeUntil === until && this.readState(uid)
        if (!target || target.provider !== 'buddy' || target.disabled || target.needsRelogin || target.refreshRevoked) {
          return { until, rateLimited: false }
        }
      }
      if (!await this.buddyConservativeMode()) return
      const key = `buddy:chat:${uid}`
      const recent = (await this.ctx.storage.get<number[]>(key) ?? []).filter((t) => t > now - 60_000)
      if (recent.length >= CHAT_RPM) return { until: recent[0]! + 60_000, rateLimited: true }
      await this.ctx.storage.put(key, [...recent, now])
      return undefined
    })
  }

  private buddySession(state: string, now: number): { attemptId?: string; completedUid?: string } | undefined {
    const raw = readLoginSession(this.ctx.storage.sql, state, now)
    if (!raw) return
    const session = JSON.parse(raw)
    if (this.realm !== 'cn' || session.kind !== 'buddy' || session.provider !== 'buddy' || session.realm !== 'cn') return
    return session
  }

  private buddyLogins(now: number): LoginAttempt[] {
    return recentLogins(this.ctx.storage.kv.get<LoginAttempt[]>('buddy:loginAttempts'), now)
  }

  async beginBuddyLogin(uid: string | undefined, force: boolean, now = Date.now()): Promise<{ id: string } | LoginWarning> {
    const attempts = this.buddyLogins(now)
    const warning = loginWarning(attempts, now, uid, force)
    if (warning) return warning
    const id = crypto.randomUUID()
    // 频控记录不保存 OAuth state 或凭据。
    attempts.push({ id, startedAt: now, uid, force })
    this.ctx.storage.kv.put('buddy:loginAttempts', attempts)
    return { id }
  }

  async claimBuddyPoll(state: string, id: string, now = Date.now()): Promise<{ lease: string } | 'busy' | 'expired'> {
    // 查会话和抢租约之间，另一轮询可能已落盘并终结授权。只凭旧 id 不能再次发请求。
    const session = this.buddySession(state, now)
    if (session?.attemptId !== id) return 'expired'
    const attempts = this.buddyLogins(now)
    const a = attempts.find((item) => item.id === id)
    if (!a || a.completedAt !== undefined) return 'expired'
    if (a.poll && a.poll.until > now) return 'busy'
    // 两个上游请求各至多 15 秒，额外留出落库时间。
    a.poll = { id: crypto.randomUUID(), until: now + 60_000 }
    this.ctx.storage.kv.put('buddy:loginAttempts', attempts)
    return { lease: a.poll.id }
  }

  async releaseBuddyPoll(id: string, lease: string, now = Date.now()): Promise<void> {
    const attempts = this.buddyLogins(now)
    const a = attempts.find((item) => item.id === id)
    if (a?.poll?.id !== lease) return
    delete a.poll
    this.ctx.storage.kv.put('buddy:loginAttempts', attempts)
  }

  async commitBuddyLogin(
    state: string, id: string, lease: string, credential: ProviderCredential, at?: number,
  ): Promise<LoginWarning | { committed: boolean; uid: string }> {
    const { uid } = credential
    const expired: LoginWarning = { type: 'buddy_login_expired', message: '本次授权的轮询已过期，未保存凭据。' }
    if (this.realm !== 'cn' || credential.provider !== 'buddy' || credential.extras.realm !== 'cn' ||
        !validBuddyUid(uid) || 'refreshOfVersion' in credential) {
      return expired
    }
    const ciphertext = await encryptCredential(requireCredentialKey(this.env.CREDENTIAL_KEY), credential)
    const { storage } = this.ctx
    const now = at ?? Date.now()
    try {
      // 加密可能让出执行权。事务内复核租约、提交凭据并终结授权。
      const result = storage.transactionSync(() => {
        const session = this.buddySession(state, now)
        if (session?.completedUid) return { committed: false, uid: session.completedUid }
        const attempts = this.buddyLogins(now)
        const a = attempts.find((item) => item.id === id)
        if (session?.attemptId !== id || !a || a.completedAt !== undefined || a.poll?.id !== lease || a.poll.until <= now) {
          return expired
        }
        const account = this.readState(uid)
        // 已指定的账号在发起时占过名额，只对未指定的授权复核滑窗。
        const warning: LoginWarning | undefined = (a.uid && a.uid !== uid) || (account && account.provider !== 'buddy')
          ? { type: 'buddy_login_mismatch', message: '授权账号与指定账号不一致，已拒绝写入。请核对登录账号。' }
          : a.uid ? undefined : loginWarning(attempts, now, uid, a.force, id)
        if (warning) {
          deleteLoginSession(storage.sql, state)
          return warning
        }
        const next = account ?? createAccountState({ uid, nickname: credential.nickname, realm: 'cn', provider: 'buddy' })
        this.resetForRevive(next, now)
        const paid = extractPaidStatusFromSummary(credential)
        if (paid !== undefined) next.isPaid = paid
        writeCredential(storage.sql, uid, this.realm, ciphertext, now)
        this.writeAccount(next, now)
        a.uid = uid
        a.completedAt = now
        delete a.poll
        storage.kv.put('buddy:loginAttempts', attempts)
        // 仅保留两分钟脱敏回执，不含授权材料、租约和余额。
        writeLoginSession(storage.sql, state, JSON.stringify({
          kind: 'buddy', provider: 'buddy', realm: 'cn', completedUid: uid,
        }), now + 120_000)
        return { committed: true, uid }
      })
      if ('committed' in result && result.committed) this.credentialCache.set(uid, { ciphertext, value: credential })
      return result
    } catch (error) {
      // SQL 已回滚，下一次读取须从库里重建索引。
      this.accountIndex = undefined
      throw error
    }
  }

  // ─────────────────────── IP 级 WAF 拦截护栏 ───────────────────────

  /**
   * 记录一次**某个账号**命中 WAF 403，返回记账后 IP 级拦截是否激活。
   *
   * ## 语义（逐条对齐 Go 侧 `wafip.go:50-72`）
   *
   * - **已激活期内**新命中：不续期、不记账 —— 保守地「自然解除」，
   *   而不是被持续命中无限延长；
   * - **未激活**：记 `hits[uid] = now`（同号重复命中**覆盖**而不累计 ——
   *   判据是「不同号数」），剪掉窗外的旧命中；
   * - 不同 uid 数达阈值 → 激活到 `now + window`，并**清空判定窗**
   *   （解除后需要全新命中重新判定，不叠旧账）。
   */
  async noteWaf(uid: string, now: number): Promise<boolean> {
    const gate = await this.loadWafGate()

    if (gate.until > now) {
      // 激活期内：不续期、不记账
      return true
    }

    gate.hits[uid] = now
    // 剪枝：删掉窗口外的
    for (const [u, t] of Object.entries(gate.hits)) {
      if (now - t > WAF_IP_WINDOW_MS) delete gate.hits[u]
    }

    if (Object.keys(gate.hits).length >= WAF_IP_THRESHOLD) {
      gate.until = now + WAF_IP_WINDOW_MS
      gate.hits = {} // 清空：解除后需全新命中重新判定
      await this.saveWafGate(gate)
      // 面板与日志都需要看到「这是 IP 级，不是账号级」
      console.warn(
        `[waf] IP 级拦截激活：${WAF_IP_WINDOW_MS / 1000}s 内 ${WAF_IP_THRESHOLD} 个不同账号命中 403，` +
          `暂停轮转至 +${WAF_IP_WINDOW_MS / 1000}s`,
      )
      return true
    }

    await this.saveWafGate(gate)
    return false
  }

  /**
   * 计算当前分片用于 `11140` 波次阈值缩放的有效池规模。
   *
   * 统计未禁用、未处于冷却/熔断/降权中的账号数（仅因 `restrictedUntil` 刚被打标的账号仍计入分母，
   * 防止同一波次内随着受限号增加而把动态阈值越缩越小）。
   */
  private effectivePoolScale(now: number): number {
    return this.accounts(this.realm).stats(now).scale
  }

  /**
   * 记录一个账号被上游 `11140` 限制，判定是否形成**波次**（整池暂停）。
   *
   * - 阈值随有效账号池规模动态缩放：`max(2, floor(poolScale / 10))`（参考 `7dcae8e`）；
   * - 暂停时长从 `30s` 起按连续波次指数退避，上限 `10m`；
   * - 平静期（`30m` 无新波次触发）过后，`streak` 与窗口外 `hits` 自动清零（参考 `de24d38`）。
   */
  async noteRestriction(uid: string, now: number, poolScaleOverride?: number): Promise<boolean> {
    const prev = await this.loadRestrictionGate(now)
    const scale =
      typeof poolScaleOverride === 'number' && Number.isFinite(poolScaleOverride)
        ? poolScaleOverride
        : this.effectivePoolScale(now)
    const res = stepRestrictionGate(prev, uid, now, scale)
    await this.saveRestrictionGate(res.next)

    if (res.justTriggered) {
      console.warn(
        `[restriction] 账号级限制波次（第 ${res.next.streak} 波）：${RESTRICTION_WAVE_WINDOW_MS / 60_000} 分钟内 ` +
          `${res.threshold} 个不同账号被 11140 标记（有效池规模=${scale}，比例=1/${RESTRICTION_WAVE_DIV}，` +
          `基准=${RESTRICTION_HOLD_BASE_MS / 1000}s，上限=${RESTRICTION_HOLD_MAX_MS / 60_000}m，` +
          `平静期清零=${RESTRICTION_CALM_RESET_MS / 60_000}m），暂停该区域派发 ${Math.round(res.holdMs / 1000)}s`,
      )
    }
    return res.active
  }

  /** 账号级限制波次是否仍在暂停期（只读；若平静期已满则顺手持久化清零后的 `streak`）。 */
  async restrictionGateActive(now: number): Promise<boolean> {
    const raw = await this.ctx.storage.get<unknown>('restrictionGate')
    const gate = normalizeRestrictionGate(raw, now)
    if (
      raw !== undefined &&
      raw !== null &&
      typeof raw === 'object' &&
      typeof (raw as { streak?: unknown }).streak === 'number' &&
      (raw as { streak: number }).streak > 0 &&
      gate.streak === 0
    ) {
      await this.saveRestrictionGate(gate)
    }
    return gate.until > now
  }

  /** 波次暂停的完整状态（面板展示与单测观测用）。 */
  async restrictionGateStatus(now: number): Promise<{
    active: boolean
    until: number
    recentUids: number
    threshold: number
    streak: number
  }> {
    const raw = await this.ctx.storage.get<unknown>('restrictionGate')
    const gate = normalizeRestrictionGate(raw, now)
    if (
      raw !== undefined &&
      raw !== null &&
      typeof raw === 'object' &&
      typeof (raw as { streak?: unknown }).streak === 'number' &&
      (raw as { streak: number }).streak > 0 &&
      gate.streak === 0
    ) {
      await this.saveRestrictionGate(gate)
    }
    const scale = this.effectivePoolScale(now)
    return {
      active: gate.until > now,
      until: gate.until,
      recentUids: Object.keys(gate.hits).length,
      threshold: restrictionThreshold(scale),
      streak: gate.streak,
    }
  }

  /** 人工解除波次暂停（连带清零连发退避计数 `streak`）。 */
  async clearRestrictionGate(): Promise<void> {
    await this.ctx.storage.put('restrictionGate', {
      until: 0,
      hits: {},
      streak: 0,
      lastTriggeredAt: 0,
    } satisfies RestrictionGateState)
  }

  /**
   * 人工解除**单个账号**的 `restrictedUntil`（波次暂停之外的另一个层次）。
   *
   * ⚠️ 为什么需要这个：`clearRestrictionGate` 只清「波次暂停」，不动账号自身状态。
   * 于是出现「误判后无法解冻」——线上真实发生过：模型下线返回的错误被归到
   * 账号级限制，三个号被各锁 2 小时，面板提供的新端点也清不掉，只能等自然过期。
   *
   * 用途限定在**确认误判**时：上游限制有 2 小时自然过期，
   * 不要拿它当"绕过限制"的常规手段（见 RESTRICTED_HOLD_MS 的注释）。
   */
  async clearAccountRestriction(uid: string): Promise<{ found: boolean; cleared: boolean }> {
    const state = this.readState(uid)
    if (state === undefined) return { found: false, cleared: false }
    const wasRestricted = state.restrictedUntil !== 0
    state.restrictedUntil = 0
    state.fails = 0
    this.writeAccount(state, Date.now())
    return { found: true, cleared: wasRestricted }
  }

  private async loadRestrictionGate(now?: number): Promise<RestrictionGateState> {
    const raw = await this.ctx.storage.get<unknown>('restrictionGate')
    return normalizeRestrictionGate(raw, now)
  }

  private async saveRestrictionGate(gate: RestrictionGateState): Promise<void> {
    await this.ctx.storage.put('restrictionGate', gate)
  }

  private sessionDeadCircuitCache?: SessionDeadCircuitMap
  private circuitWriteChain: Promise<void> = Promise.resolve()

  private normalizeCircuitProvider(provider: string | undefined): string {
    const id = (provider ?? 'buddy').trim().toLowerCase() || 'buddy'
    // 直连保留上游存储键。国内代理只使用部署端生成的匿名摘要，分片由 DO 隔离。
    const egress = this.env.BUDDY_CN_EGRESS_ID
    return this.realm === 'cn' && id === 'buddy' && egress ? id + ':' + egress : id
  }

  /** 串行化熔断与限额的跨 `await` 读改写，防止并发触发丢失更新。 */
  private runCircuitMutation<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.circuitWriteChain.then(fn, fn)
    this.circuitWriteChain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async loadSessionDeadCircuitMap(now?: number): Promise<SessionDeadCircuitMap> {
    if (this.sessionDeadCircuitCache === undefined) {
      const raw = await this.ctx.storage.get<unknown>('sessionDeadCircuit')
      this.sessionDeadCircuitCache = normalizeSessionDeadCircuitMap(raw)
    }
    return now === undefined
      ? { ...this.sessionDeadCircuitCache }
      : normalizeSessionDeadCircuitMap(this.sessionDeadCircuitCache, now)
  }

  private async saveSessionDeadCircuitMap(map: SessionDeadCircuitMap): Promise<void> {
    // 先持久化成功再更新内存缓存，避免存储失败导致内存与磁盘状态撕裂
    await this.ctx.storage.put('sessionDeadCircuit', map)
    this.sessionDeadCircuitCache = map
  }

  private async healSessionDeadCircuitOnSuccess(
    providerKey: string,
    uid: string,
    now: number,
    requestStartedAt?: number,
    background?: { version?: string },
  ): Promise<void> {
    // 热路径快筛：缓存已加载且无对应 provider 记录时零额外 I/O、零入队开销
    if (this.sessionDeadCircuitCache !== undefined && this.sessionDeadCircuitCache[providerKey] === undefined) {
      return
    }
    // fail-closed：缺失、非有限、非正数或异常未来值的 requestStartedAt 一律不得用来解锁熔断或清除 hit
    const hasValidStartedAt =
      typeof requestStartedAt === 'number' &&
      Number.isFinite(requestStartedAt) &&
      requestStartedAt > 0 &&
      requestStartedAt <= now
    await this.runCircuitMutation(async () => {
      const map = await this.loadSessionDeadCircuitMap()
      const existing = map[providerKey]
      if (existing === undefined) return
      // 排队期间可能刚刚被吊销或更换凭据。
      const current = this.readState(uid)
      if (!current || current.refreshRevoked || current.needsRelogin) return
      if (background && !this.matchesCredential(uid, background.version)) return
      const normalized = normalizeSessionDeadCircuitEntry(existing, now)
      const wasActive = normalized.until > now

      if (wasActive) {
        // 熔断已激活：仅允许「熔断触发之后新发起且时间有效」的请求成功提前自愈，
        // 严禁熔断前已在途的旧请求（或缺失时间戳的调用）误解除止损保护。
        if (background || !hasValidStartedAt || requestStartedAt <= normalized.lastTriggeredAt) {
          return
        }
        const nextMap: SessionDeadCircuitMap = { ...map }
        delete nextMap[providerKey]
        await this.saveSessionDeadCircuitMap(nextMap)
        console.log(`[session-dead-circuit] 渠道「${providerKey}」单号恢复成功，已提前解除 12153 止损熔断`)
        return
      }

      // 熔断尚未激活（观测窗积累阶段）：
      // 绝不清空同渠道其他已吊销账号的 hits！否则「首轮 200 → 几秒后异步吊销 12153」会导致
      // 下一个账号首轮 200 擦掉前一个号的 hit，计数器永远 0→1→0→1 无法触发熔断。
      // 仅允许移除当前成功账号 uid 自身的旧 hit，且要求本次请求确实发起于该 hit 记录之后
      //（防范 noteSessionDeadRevoked 与 markNeedsRelogin 两段 await 间隙内同号旧在途请求误清）。
      const hadOwnHit = Object.prototype.hasOwnProperty.call(normalized.hits, uid)
      if (!hadOwnHit) {
        // 若原有条目已经自然过期且无任何有效 hits，顺手清理空壳；否则保持不动
        if (Object.keys(normalized.hits).length === 0) {
          const nextMap: SessionDeadCircuitMap = { ...map }
          delete nextMap[providerKey]
          await this.saveSessionDeadCircuitMap(nextMap)
        }
        return
      }
      if (!hasValidStartedAt || requestStartedAt <= normalized.hits[uid]!) {
        return
      }

      const nextHits: Record<string, number> = { ...normalized.hits }
      delete nextHits[uid]
      const nextMap: SessionDeadCircuitMap = { ...map }
      if (Object.keys(nextHits).length === 0) {
        delete nextMap[providerKey]
      } else {
        nextMap[providerKey] = {
          until: 0,
          hits: nextHits,
          lastTriggeredAt: normalized.lastTriggeredAt,
        }
      }
      await this.saveSessionDeadCircuitMap(nextMap)
    })
  }

  /** 按实际凭据版本记录明确吊销。5 分钟内两个不同健康账号命中，暂停该渠道 2 分钟。 */
  async noteSessionDeadRevoked(
    provider: string,
    uid: string,
    now: number,
    reloginReason?: string,
    version?: string,
  ): Promise<{ active: boolean; until: number; retryAfterSec: number; justTriggered: boolean; counted: boolean }> {
    return await this.runCircuitMutation(async () => {
      const key = this.normalizeCircuitProvider(provider)
      const map = await this.loadSessionDeadCircuitMap(now)
      const cur = normalizeSessionDeadCircuitEntry(map[key], now)
      const st = this.readState(uid)
      const cnBuddy = this.realm === 'cn' && provider === 'buddy'
      if ((cnBuddy && (st?.provider !== 'buddy' || st.refreshRevoked || !this.matchesCredential(uid, version))) ||
          st?.disabled || st?.needsRelogin) {
        const active = cur.until > now
        return {
          active,
          until: cur.until,
          retryAfterSec: active ? Math.max(1, Math.ceil((cur.until - now) / 1000)) : 0,
          justTriggered: false,
          counted: false,
        }
      }

      const res = stepSessionDeadCircuit(map[key], uid, now)
      const nextMap: SessionDeadCircuitMap = { ...map, [key]: res.next }
      if (cnBuddy && reloginReason) {
        // 从版本检查到写入同一事务之间不让出执行权。失败时索引和熔断缓存均不能领先于磁盘。
        try {
          this.ctx.storage.transactionSync(() => {
            this.ctx.storage.kv.put('sessionDeadCircuit', nextMap)
            this.markRelogin(uid, reloginReason, now, { nonRenewable: true, refreshRevoked: true })
          })
          this.sessionDeadCircuitCache = nextMap
        } catch (error) {
          this.accountIndex = undefined
          throw error
        }
      } else {
        await this.saveSessionDeadCircuitMap(nextMap)
      }
      if (res.justTriggered) {
        console.warn(
          `[session-dead-circuit] 渠道「${key}」在 ${SESSION_DEAD_CIRCUIT_WINDOW_MS / 1000}s 内连续 ` +
            `${SESSION_DEAD_CIRCUIT_THRESHOLD} 个不同健康账号触发 12153 吊销，` +
            `已启动 ${SESSION_DEAD_CIRCUIT_HOLD_MS / 1000}s 止损熔断保护剩余账号`,
        )
      }
      return {
        active: res.active,
        until: res.next.until,
        retryAfterSec: res.retryAfterSec,
        justTriggered: res.justTriggered,
        counted: true,
      }
    })
  }

  /** 只读查询指定 provider 的 `12153` 止损熔断状态。 */
  async sessionDeadCircuitStatus(
    provider: string,
    now: number,
  ): Promise<{
    active: boolean
    until: number
    retryAfterSec: number
    recentUids: number
    threshold: number
    windowMs: number
  }> {
    const key = this.normalizeCircuitProvider(provider)
    const map = await this.loadSessionDeadCircuitMap(now)
    const gate = normalizeSessionDeadCircuitEntry(map[key], now)
    const active = gate.until > now
    return {
      active,
      until: gate.until,
      retryAfterSec: active ? Math.max(1, Math.ceil((gate.until - now) / 1000)) : 0,
      recentUids: Object.keys(gate.hits).length,
      threshold: SESSION_DEAD_CIRCUIT_THRESHOLD,
      windowMs: SESSION_DEAD_CIRCUIT_WINDOW_MS,
    }
  }

  /** 手动清除 `12153` 止损熔断（传 `provider` 仅清该渠道，否则清空全部）。 */
  async clearSessionDeadCircuit(provider?: string): Promise<void> {
    await this.runCircuitMutation(async () => {
      if (provider !== undefined && provider.trim() !== '') {
        const key = this.normalizeCircuitProvider(provider)
        const map = await this.loadSessionDeadCircuitMap()
        if (key in map) {
          const nextMap: SessionDeadCircuitMap = { ...map }
          delete nextMap[key]
          await this.saveSessionDeadCircuitMap(nextMap)
        }
        return
      }
      await this.saveSessionDeadCircuitMap({})
    })
  }

  /** IP 级拦截是否激活（只读，不记账）。 */
  async wafGateActive(now: number): Promise<boolean> {
    const gate = await this.loadWafGate()
    return gate.until > now
  }

  /** 查询 gate 完整状态（供面板展示「是不是 IP 被拦了」）。 */
  async wafGateStatus(now: number): Promise<{ active: boolean; until: number; recentUids: number }> {
    const gate = await this.loadWafGate()
    let recent = 0
    for (const t of Object.values(gate.hits)) {
      if (now - t <= WAF_IP_WINDOW_MS) recent += 1
    }
    return { active: gate.until > now, until: gate.until, recentUids: recent }
  }

  /**
   * 人工解除 IP 级拦截（面板「解冻」用）。
   *
   * ⚠️ 刻意提供这个入口：gate 是**保守的推测**，接受人工纠正。
   * 若实际是账号级问题却被误判成 IP 级，用户需要能立刻恢复。
   */
  async clearWafGate(): Promise<void> {
    await this.ctx.storage.put('wafGate', { until: 0, hits: {} })
  }

  /** 读 gate 状态（不存在时返回空表）。 */
  private async loadWafGate(): Promise<{ until: number; hits: Record<string, number> }> {
    const raw = await this.ctx.storage.get<{ until?: unknown; hits?: unknown }>('wafGate')
    const until = typeof raw?.until === 'number' ? raw.until : 0
    const hits: Record<string, number> = {}
    if (raw?.hits !== null && typeof raw?.hits === 'object' && !Array.isArray(raw?.hits)) {
      for (const [k, v] of Object.entries(raw.hits as Record<string, unknown>)) {
        if (typeof v === 'number') hits[k] = v
      }
    }
    return { until, hits }
  }

  /** 写 gate 状态（**必须持久化**：DO 随时可能被回收）。 */
  private async saveWafGate(gate: { until: number; hits: Record<string, number> }): Promise<void> {
    await this.ctx.storage.put('wafGate', gate)
  }

  // ─────────────────────── 自定义 API Key ───────────────────────

  /**
   * 列出全部子密钥记录（**不含明文**，只有哈希）。
   *
   * ⚠️ 与「供应商设置」一样存在 `cn` 分片的 DO 里当**全局**设置用 ——
   * 子密钥描述的是「谁能调 `/v1/*`」，与 realm 无关；按 realm 各存一份
   * 会让同一个 Key 在不同分片下鉴权结果不一致。
   */
  // ─────────────────────── 永久积分锁 ───────────────────────

  /**
   * 读永久积分锁开关表（per-provider）。
   *
   * @returns 形如 `{ buddy: true }`；未配置过返回空对象（**缺省 = 不锁**）。
   */
  async getPermanentLocks(): Promise<Record<string, boolean>> {
    const raw = await this.ctx.storage.get<unknown>(PERMANENT_LOCKS_KEY)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      // 只认 boolean true；损坏条目跳过而不是让整个表失效
      if (v === true) out[k] = true
    }
    return out
  }

  /**
   * 设置某供应商的永久积分锁。
   *
   * ⚠️ ``permanentLocks` 的语义是「该 provider 下、**只剩永久额度**的账号
   * 不参与选号」。**不**是「该 provider 完全停用」—— 有临期额度的账号照常可用。
   */
  async setPermanentLock(provider: string, locked: boolean): Promise<Record<string, boolean>> {
    const locks = await this.getPermanentLocks()
    if (locked) locks[provider] = true
    else delete locks[provider]
    await this.ctx.storage.put(PERMANENT_LOCKS_KEY, locks)
    return locks
  }

  // ─────────────────────── 指定账号 ───────────────────────

  /**
   * 读本分片的指定账号表（per-provider）。
   *
   * @returns 形如 `{ buddy: { uid, mode: 'only' } }`；未配置过返回空对象（缺省 = 不指定）。
   */
  async getPins(): Promise<Record<string, AccountPin>> {
    const raw = await this.ctx.storage.get<unknown>(ACCOUNT_PINS_KEY)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, AccountPin> = {}
    for (const [provider, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v === null || typeof v !== 'object') continue
      const o = v as Record<string, unknown>
      // 损坏条目跳过，而不是让整个表失效
      if (typeof o.uid !== 'string' || o.uid === '' || !isPinMode(o.mode)) continue
      out[provider] = { uid: o.uid, mode: o.mode }
    }
    return out
  }

  /**
   * 把某账号设为**其所属供应商**的指定账号（每个供应商最多一个）。
   *
   * ⚠️ 供应商从账号本身取，不信调用方传的 —— 把 A 家的号指定给 B 家
   * 只会让 B 家永远报「指定账号不属于该供应商」。
   *
   * @returns 成功时带更新后的整张表；账号不存在时 `ok: false`。
   */
  async setPin(
    uid: string,
    mode: PinMode,
    /** 调用方以为的供应商（可选）；与账号实际所属不一致时拒绝，**不写入**。 */
    expectedProvider?: string,
  ): Promise<
    | { ok: true; provider: string; pins: Record<string, AccountPin> }
    | { ok: false; error: string; code: 'invalid' | 'not_found' }
  > {
    if (!isPinMode(mode)) return { ok: false, error: 'mode 只能是 only 或 prefer', code: 'invalid' }
    const account = await this.getAccount(uid)
    if (account === undefined) return { ok: false, error: `账号 ${uid} 不存在`, code: 'not_found' }
    const provider = account.provider ?? 'buddy'
    if (expectedProvider !== undefined && expectedProvider !== '' && expectedProvider !== provider) {
      return { ok: false, error: `账号 ${uid} 属于供应商「${provider}」，不是「${expectedProvider}」`, code: 'invalid' }
    }
    const pins = await this.getPins()
    pins[provider] = { uid, mode }
    await this.ctx.storage.put(ACCOUNT_PINS_KEY, pins)
    return { ok: true, provider, pins }
  }

  /** 取消某供应商的指定账号（未设过也返回成功，幂等）。 */
  async clearPin(provider: string): Promise<Record<string, AccountPin>> {
    const pins = await this.getPins()
    if (pins[provider] !== undefined) {
      delete pins[provider]
      await this.ctx.storage.put(ACCOUNT_PINS_KEY, pins)
    }
    return pins
  }

  /** 读取本分片全部账号备注（uid → note）。独立存储，不随删号清除。 */
  async getAccountNotes(): Promise<Record<string, string>> {
    const raw = await this.ctx.storage.get<unknown>(ACCOUNT_NOTES_KEY)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, string> = {}
    for (const [uid, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!isValidNoteUid(uid)) continue
      const note = sanitizeAccountNote(val)
      if (note !== '') out[uid] = note
    }
    return out
  }

  /** 读取本分片备注更新时间表（uid → 单调时间戳，用于可靠 LRU 淘汰）。 */
  private async getAccountNotesAt(): Promise<Record<string, number>> {
    const raw = await this.ctx.storage.get<unknown>(ACCOUNT_NOTES_AT_KEY)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, number> = {}
    for (const [uid, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!isValidNoteUid(uid)) continue
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) out[uid] = val
    }
    return out
  }

  /** 设置或清除某个 uid 的持久化备注（传空串即显式删除）。 */
  async setAccountNote(
    uid: string,
    rawNote: unknown,
  ): Promise<{ ok: true; uid: string; note: string } | { ok: false; error: string }> {
    const cleanUid = typeof uid === 'string' ? uid.trim() : ''
    if (!isValidNoteUid(cleanUid)) {
      return { ok: false, error: 'uid 非法' }
    }
    if (rawNote !== undefined && rawNote !== null && typeof rawNote !== 'string') {
      return { ok: false, error: 'note 必须是字符串' }
    }
    const note = sanitizeAccountNote(rawNote ?? '')
    const [notes, notesAt] = await Promise.all([this.getAccountNotes(), this.getAccountNotesAt()])
    const hasExisting = Object.prototype.hasOwnProperty.call(notes, cleanUid)
    const hasExistingAt = Object.prototype.hasOwnProperty.call(notesAt, cleanUid)

    if (note === '') {
      if (hasExisting) {
        delete notes[cleanUid]
        await this.ctx.storage.put(ACCOUNT_NOTES_KEY, notes)
      }
      if (hasExistingAt) {
        delete notesAt[cleanUid]
        await this.ctx.storage.put(ACCOUNT_NOTES_AT_KEY, notesAt)
      }
      return { ok: true, uid: cleanUid, note: '' }
    }

    // 单调递增时间戳：规避 JS 纯数字键重排及同毫秒连续写入导致的 LRU 误淘汰
    let maxAt = 0
    for (const ts of Object.values(notesAt)) {
      if (ts > maxAt) maxAt = ts
    }
    const nextAt = Math.max(Date.now(), maxAt + 1)

    notes[cleanUid] = note
    notesAt[cleanUid] = nextAt

    // 超上限时 O(N log N) 淘汰：优先删离线历史备注，再按更新时间升序淘汰最旧条目
    const keys = Object.keys(notes)
    if (keys.length > MAX_ACCOUNT_NOTES) {
      const liveRows = await this.listAccounts(this.realm, Date.now())
      const liveSet = new Set(liveRows.map((a) => a.uid))
      const candidates = keys
        .filter((k) => k !== cleanUid)
        .map((k) => ({
          uid: k,
          live: liveSet.has(k) ? 1 : 0,
          at: Object.prototype.hasOwnProperty.call(notesAt, k) ? notesAt[k]! : 0,
        }))
        .sort((a, b) => a.live - b.live || a.at - b.at || (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))

      let remaining = keys.length
      for (const c of candidates) {
        if (remaining <= MAX_ACCOUNT_NOTES) break
        delete notes[c.uid]
        delete notesAt[c.uid]
        remaining -= 1
      }
    }

    await Promise.all([
      this.ctx.storage.put(ACCOUNT_NOTES_KEY, notes),
      this.ctx.storage.put(ACCOUNT_NOTES_AT_KEY, notesAt),
    ])
    return { ok: true, uid: cleanUid, note }
  }

  /**
   * 整张替换永久积分锁表（跨分片同步用）。
   *
   * ⚠️ 只给管理接口做「cn 是权威、其余分片镜像」的同步，不做合并。
   */
  async replacePermanentLocks(locks: Record<string, boolean>): Promise<void> {
    const clean: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(locks)) if (v === true) clean[k] = true
    await this.ctx.storage.put(PERMANENT_LOCKS_KEY, clean)
  }

  async listApiKeys(): Promise<ApiKeyRecord[]> {
    const raw = await this.ctx.storage.get<unknown>(API_KEYS_KEY)
    if (!Array.isArray(raw)) return []
    const out: ApiKeyRecord[] = []
    for (const item of raw) {
      const rec = normalizeApiKeyRecord(item)
      // 跳过损坏条目，而不是让整个列表 500
      if (rec !== undefined) out.push(rec)
    }
    return out
  }

  /** 整体覆盖子密钥列表（调用方负责传完整值）。 */
  private async saveApiKeys(records: ApiKeyRecord[]): Promise<void> {
    await this.ctx.storage.put(API_KEYS_KEY, records)
  }

  /**
   * 新增一把子密钥。
   *
   * ⚠️ **必须做哈希唯一性检查**：哈希碰撞意味着两把不同的 Key 会互相鉴权通过。
   * 概率极低，但一旦发生就是「钥能当另钥用」—— 而这里的代价只是多查一次。
   */
  async addApiKey(input: { name: string; hash: string; prefix: string }): Promise<ApiKeyRecord> {
    const records = await this.listApiKeys()
    if (records.some((r) => r.hash === input.hash)) {
      throw new Error('哈希冲突：请重试（极小概率事件）')
    }
    const record: ApiKeyRecord = {
      id: newApiKeyId(),
      name: input.name,
      hash: input.hash,
      prefix: input.prefix,
      createdAt: Date.now(),
      lastUsedAt: 0,
      enabled: true,
      limits: defaultApiKeyLimits(),
    }
    records.push(record)
    await this.saveApiKeys(records)
    return record
  }

  /**
   * 改一把子密钥（名称 / 启用 / 限制）。
   *
   * @returns 改后的记录；找不到时 `undefined`。
   */
  async updateApiKey(id: string, patch: {
    name?: string
    enabled?: boolean
    limits?: ApiKeyLimits
    hash?: string
    prefix?: string
  }): Promise<ApiKeyRecord | undefined> {
    const records = await this.listApiKeys()
    const idx = records.findIndex((r) => r.id === id)
    if (idx < 0) return undefined
    const cur = records[idx]!
    const next: ApiKeyRecord = {
      ...cur,
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.limits === undefined ? {} : { limits: normalizeApiKeyLimits(patch.limits) }),
      ...(patch.hash === undefined ? {} : { hash: patch.hash }),
      ...(patch.prefix === undefined ? {} : { prefix: patch.prefix }),
    }
    records[idx] = next
    await this.saveApiKeys(records)
    return next
  }

  /** 删除一把子密钥（连带清掉它的用量计数）。 */
  async removeApiKey(id: string): Promise<boolean> {
    const records = await this.listApiKeys()
    const next = records.filter((r) => r.id !== id)
    if (next.length === records.length) return false
    await this.saveApiKeys(next)
    const usages = await this.loadApiKeyUsages()
    if (usages[id] !== undefined) { delete usages[id]; await this.ctx.storage.put(API_KEY_USAGE_KEY, usages) }
    return true
  }

  /** 读全部用量计数（按 id 索引）。 */
  private async loadApiKeyUsages(): Promise<Record<string, ApiKeyUsage>> {
    const raw = await this.ctx.storage.get<Record<string, unknown>>(API_KEY_USAGE_KEY)
    const out: Record<string, ApiKeyUsage> = {}
    if (raw === null || typeof raw !== 'object') return out
    for (const [k, v] of Object.entries(raw)) {
      const u = normalizeApiKeyUsage(v)
      if (u !== undefined) out[k] = u
    }
    return out
  }

  /** 读一把子密钥的用量计数（不存在时返回空）。 */
  async getApiKeyUsage(id: string): Promise<ApiKeyUsage> {
    const usages = await this.loadApiKeyUsages()
    return usages[id] ?? emptyApiKeyUsage()
  }

  /** 读全部用量（面板一次拉完，避免 N 次往返）。 */
  async listApiKeyUsages(): Promise<Record<string, ApiKeyUsage>> {
    return await this.loadApiKeyUsages()
  }

  /**
   * 单次原子 RPC：在同一 DO 串行临界区内完成
   *「查哈希记录 → 窗口滚动重置 → 校验配额/IP/模型 → 放行即预占请求数 / 拒绝即计 rejected」。
   * 彻底消除并发场景下 `maxRequests` 的 TOCTOU 击穿漏洞。
   */
  async verifyAndReserveSubkey(input: {
    id: string
    reserveRequest: boolean
    now: number
    ip?: string
    model?: string
  }): Promise<
    | { ok: true; record: ApiKeyRecord }
    | { ok: false; reason: 'not_found' | 'expired' | 'disabled' | 'ip' | 'model' | 'requests' | 'tokens'; status: number; message: string; record?: ApiKeyRecord }
  > {
    const records = await this.listApiKeys()
    const idx = records.findIndex((r) => r.id === input.id)
    if (idx < 0) {
      return { ok: false, reason: 'not_found', status: 401, message: 'Missing or invalid API key' }
    }
    const rec = records[idx]!
    const now = Number.isFinite(input.now) ? input.now : Date.now()
    const ip = input.ip ?? ''
    const model = input.model ?? ''

    const usages = await this.loadApiKeyUsages()
    let usage = usages[rec.id] ?? emptyApiKeyUsage()
    if (isWindowExpired(usage, rec.limits, now)) usage = resetUsageWindow(usage, now)

    const verdict = checkQuota(rec, usage, ip, model, now)
    if (!verdict.ok) {
      if (usage.windowStart === 0) usage = { ...usage, windowStart: now }
      usage.rejected += 1
      usage.lastAt = now
      if (ip !== '') usage.lastIp = ip
      if (model !== '') usage.lastModel = model
      usages[rec.id] = usage
      await this.ctx.storage.put(API_KEY_USAGE_KEY, usages)
      const status = verdict.reason === 'requests' || verdict.reason === 'tokens' ? 429 : 403
      return { ok: false, reason: verdict.reason, status, message: verdict.message, record: rec }
    }

    if (input.reserveRequest) {
      if (usage.windowStart === 0) usage = { ...usage, windowStart: now }
      usage.requests += 1
      usage.lastAt = now
      usage.lastIp = ip
      usage.lastModel = model
      usages[rec.id] = usage
      await this.ctx.storage.put(API_KEY_USAGE_KEY, usages)
      const prev = rec.lastUsedAt ?? 0
      if (now - prev >= LAST_USED_AT_RESOLUTION_MS) {
        records[idx] = { ...rec, lastUsedAt: now }
        await this.saveApiKeys(records)
      }
    }

    return { ok: true, record: rec }
  }

  /**
   * 记一次子密钥用量（**在 `/v1/*` 的关键路径上**）。
   *
   * ## ⚠️ 为什么把「重置窗口 + 计数」放在**同一个方法**里
   *
   * 分成「先读、判断、再写」三步会有一个真实的竞态：同一把 Key 的两个
   * 并发请求都读到旧计数、都判定「没超」，然后都放行 —— 配额被突破。
   * DO 的串行保证让这个方法内部成为原子操作，把窗口重置与累加收口在一处，
   * 就只剩「鉴权时的读」与「记账时的写」之间那一小段
   *（那一段的偏差最多多放行并发中的几个请求，可接受且无法完全避免）。
   */
  async recordApiKeyUse(input: {
    id: string
    ip: string
    model: string
    input: number
    output: number
    rejected?: boolean
  }): Promise<void> {
    const records = await this.listApiKeys()
    const rec = records.find((r) => r.id === input.id)
    if (rec === undefined) return

    const usages = await this.loadApiKeyUsages()
    const now = Date.now()
    let usage = usages[input.id] ?? emptyApiKeyUsage()
    // ⚠️ 窗口过期时**先在本地重置再累加**，且必须把新起点写回去 ——
    // 只清零不写起点会让下一次判定又认为「窗口没过期」而永久失效。
    if (isWindowExpired(usage, rec.limits, now)) usage = resetUsageWindow(usage, now)
    if (usage.windowStart === 0) usage = { ...usage, windowStart: now }

    if (input.rejected === true) {
      usage.rejected += 1
    } else {
      usage.requests += 1
      usage.inputTokens += input.input
      usage.outputTokens += input.output
    }
    usage.lastAt = now
    usage.lastIp = input.ip
    usage.lastModel = input.model
    usages[input.id] = usage

    await this.ctx.storage.put(API_KEY_USAGE_KEY, usages)
    /**
     * 记录上的 `lastUsedAt` 也要更新（面板列表直接展示它，不必再读用量表）。
     *
     * 🔴 **但不必每个请求都重写整个 keys 数组**（2026-10-21 审查补，并发专项）。
     *
     * 原实现每次请求都 `saveApiKeys(records)` —— 即把**全部子密钥记录**序列化后
     * 整体写回，只为把一个 `lastUsedAt` 时间戳推进几百毫秒。
     * 加上上面那次 `put(API_KEY_USAGE_KEY)`，**每个请求两次整表写**。
     *
     * 面板上的「最后使用」精确到分钟就够用了（显示的是相对时间），
     * 故 60 秒内的重复更新直接跳过：写入次数从「每请求 2 次」降到
     * 「每分钟至多 1 次」，而界面观感无差别。
     */
    const idx = records.findIndex((r) => r.id === input.id)
    if (idx >= 0) {
      const prev = records[idx]!.lastUsedAt ?? 0
      if (now - prev >= LAST_USED_AT_RESOLUTION_MS) {
        records[idx] = { ...records[idx]!, lastUsedAt: now }
        await this.saveApiKeys(records)
      }
    }
  }

  /**
   * 只补录 token（**不动请求数**）。
   *
   * ⚠️ 与 `recordApiKeyUse` 分开是必要的：请求结束补 token 时若复用
   * `recordApiKeyUse`，`requests` 会被**再加一次**（放行时已加过），
   * 于是「请求数」直接翻倍 —— 面板上会看到「用了 100 次」而实际只有 50 次。
   * 配额判定也会因此提前触发。
   */
  async adjustApiKeyTokens(input: {
    id: string
    ip: string
    model: string
    input: number
    output: number
  }): Promise<void> {
    const records = await this.listApiKeys()
    const rec = records.find((r) => r.id === input.id)
    if (rec === undefined) return
    const usages = await this.loadApiKeyUsages()
    let usage = usages[input.id] ?? emptyApiKeyUsage()
    const now = Date.now()
    if (isWindowExpired(usage, rec.limits, now)) usage = resetUsageWindow(usage, now)
    if (usage.windowStart === 0) usage = { ...usage, windowStart: now }
    usage.inputTokens += input.input
    usage.outputTokens += input.output
    usage.lastAt = now
    if (input.ip !== '') usage.lastIp = input.ip
    if (input.model !== '') usage.lastModel = input.model
    usages[input.id] = usage
    await this.ctx.storage.put(API_KEY_USAGE_KEY, usages)
  }

  /**
   * 按哈希查找一把子密钥。
   *
   * ## ⚠️ 为什么用哈希而不是明文比较
   *
   * 库里根本没有明文（只存哈希），所以「比较」天然就是查表。
   * 这样**不需要**再写恒定时间比较 —— 哈希是单向的，攻击者从哈希反推
   * 不出明文；而查表的命中/不命中耗时差异不构成时序侧信道
   *（它不能揭示**明文**，只能揭示「这个哈希在不在表里」，而哈希由攻击者自己提供）。
   */
  async findApiKeyByHash(hash: string): Promise<ApiKeyRecord | undefined> {
    const records = await this.listApiKeys()
    return records.find((r) => r.hash === hash)
  }

  /**
   * 清空一把 Key 的用量计数（面板「重置用量」用）。
   *
   * @returns 该 Key **是否存在**。
   *
   * ⚠️ 返回值语义是「密钥存在与否」，**不是**「用量条目存在与否」：
   * 一把从未用过的密钥没有用量条目，但重置它**完全合理**（用户就想把它
   * 归零），返回 404 会让面板报「找不到 API Key」—— 而它明明就在列表里。
   */
  async resetApiKeyUsage(id: string): Promise<boolean> {
    const records = await this.listApiKeys()
    if (!records.some((r) => r.id === id)) return false
    const usages = await this.loadApiKeyUsages()
    usages[id] = emptyApiKeyUsage()
    await this.ctx.storage.put(API_KEY_USAGE_KEY, usages)
    return true
  }
}

/**
 * 次日 04:00（UTC+8）。
 *
 * 用**固定 +8 偏移**而不是 `Intl` / 本机时区：Workers 恒为 UTC，
 * 且 Go 侧明确记录「不依赖容器 tzdata」（`travel.go:36`）。
 *
 * 边界语义：04:00 **之前**返回当天 04:00（此时当日签到还没跑，等当天签到即可），
 * 04:00 之后返回次日 04:00。与 Go 侧 `cooldown.go:409-418` 逐字一致。
 */
export function nextDay4AmUtc8(now: number): number {
  const CST_OFFSET = 8 * 60 * 60 * 1000
  const shifted = now + CST_OFFSET
  const dayStart = Math.floor(shifted / 86_400_000) * 86_400_000
  const today4am = dayStart + 4 * 60 * 60 * 1000
  const target = shifted < today4am ? today4am : today4am + 86_400_000
  return target - CST_OFFSET
}
