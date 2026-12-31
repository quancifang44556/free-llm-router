/**
 * 账号状态模型：四维**正交**的惩罚状态机。
 *
 * ## 为什么是「四维正交」而不是一个统一的「不可用」标志
 *
 * 移植自 Go 侧 `internal/pool/entry.go` + `transition.go` 的实测设计。四个维度
 * 由**不同的现实原因**驱动，混在一起会导致误伤：
 *
 * | 维度 | 触发原因 | 语义 | 恢复条件 |
 * |---|---|---|---|
 * | `until` / `coolKind` | 402 余额耗尽、429 限流、403 WAF | 「近期被限流/没钱」 | 到期、**面板「解冻」**、或**余额刷新确认余额 > 0**（仅 `hard`） |
 * | `modelCooldowns` | 429 `code=6004`、`11102` | 「仅对**某几个模型**不可用」 | 各模型自己的重置墙钟 |
 * | `breakerUntil` | 连续 5xx/网络失败 | 「这个号反复失败，先别打」 | 指数退避到期 |
 * | `degradeUntil` | 连续业务失败 | **完全不可用**（不是「降权但仍可发」） | 固定时长到期 |

 *
 * ⚠️ **`degradeUntil` 的语义是「不可用」，不是「降级但仍派单」**（2026-10-22 澄清）。
 * `healthy()` 对它直接 `return false`。原表写「降权，别当首选」，
 * 会让人以为降权号还能接活 —— 与实现相反。若将来真要「降权但可用」，
 * 那是改 `healthy()` 的事，**不能只改这张表**。
 *
 * ⚠️ **`hard`（402 余额耗尽）的「余额恢复 ⇒ 自动解冻」曾长期只写在文档里**（2026-10-21 审查澄清）。
 * 本表原先写的是「到期，或余额恢复（仅 CoolHard）」，但全仓**从未实现**那条路径：
 * `updateBalance` 刻意「绝不动惩罚态」（否则 cron 每轮刷余额都会偷偷解冻，
 * 探测数据一抖账号就反复解冻/锁定 —— `tests/balance-refresh.test.ts`、
 * `tests/burn-rate.test.ts` 专门守这条）。
 * ⇒ 现在由**独立方法** {@link AccountPoolDO.clearHardIfRecovered} 实现：两条余额刷新入口
 *（`/admin/accounts/balance` 与整点 cron）在**余额落盘之后**显式调用它。
 * 之所以不塞进 `updateBalance`：那个方法被现有单测钉住「只写额度、不碰惩罚态」，
 * 而且「余额恢复」是一个**有条件的判断**（新余额 > 0 且确实因 `hard` 在冷却），
 * 不是每次写余额都成立的副作用 —— 把它做成显式一步，才能被测试直接调用、也才能只清一维。
 *
 * 故 `hard` 的实际恢复方式有三种：**等次日 04:00**、**用户在面板点「解冻」**
 *（`clearCooldowns`，清掉全部维度，见该方法的说明）、**余额刷新确认余额 > 0**。
 *
 * **关键正交性**（Go 侧 `transition.go:9-26` 明确记录）：
 * - `disableLocked`（禁用）只清**冷却域**，**不动熔断** —— 禁用是授权/session
 *   终态，不应覆盖熔断观测；
 * - `NoteSuccess` 清熔断与降权，**不碰 `modelCooldowns`** —— 一次成功不能证明
 *   某个模型已解除限流。
 *
 * `healthy()` 是**并列或门**（任一未到期即不可选），天然「取最远者」，不需要
 * 显式比较长短。
 */

import { BURN_SAMPLE_LIMIT, type BalanceSample } from './burn-rate.js'
import {
  type BalanceUnit,
  type ExpiryBucket,
  MAX_TIMED_BUCKETS,
  normalizeExpiryRounding,
  resolveEffectiveCredits,
  round6,
} from './expiry.js'

/** 冷却种类。`hard` 是余额耗尽（到次日 04:00），`soft` 是可恢复的限流。 */
export type CoolKind = '' | 'soft' | 'hard'

/**
 * 单个 (账号, 模型) 的独立冷却记录。
 *
 * 承载**两种语义**（Go 侧 `entry.go:141-160`）：
 * - **6004 限流**：`until` 对齐上游重置墙钟（`resetAt` 保留原始值供展示）；
 * - **11102 该后端无此模型**：指数退避（6h 起，封顶 24h）。
 */
export interface ModelCooldown {
  /** 冷却截止（epoch ms）。 */
  until: number
  /** 上游给出的原始重置时刻（epoch ms）；0 表示无。 */
  resetAt: number
  /** 原因标签，用于区分 6004 与 11102（清理由此判定，不可混淆）。 */
  reason: string
  /**
   * **跨冷却周期的坐实次数**（不随 `pruneExpired` 归零）。
   *
   * ⚠️ 为什么不复用 `hits`：`hits` 存在冷却条目内部，条目被 `pruneExpired`
   * 删掉后计数即归零 —— 于是「短观察窗」永远无法升级成「长冷却」，
   * 一个真不存在的模型会每 2 分钟被重试一次，永远停留在观察窗档位。
   *
   * `confirmed` 放在**账号状态**的同级表里（见 `modelConfirm`），
   * 与冷却条目解耦，只在「同一模型连续坐实」时递增、在真实成功时清零。
   */
  confirmed?: number
  /**
   * 结构化成因（`'busy'` / `'absent'` / `'denied'`）。
   *
   * ⚠️ 旧实现靠 `reason` 文案做 `includes('not found')` 判断，匹配面过宽 ⇒ 误杀。
   * 现在由调用方从 `classify()` 的结果直接传入，不再解析文案。
   * 缺省（旧数据）按 `'busy'` 处理：那是代价最小的解释。
   */
  cause?: 'busy' | 'absent' | 'denied'
  /**
   * 已连续命中次数，驱动 11102 的指数退避。
   * ⚠️ 刻意**不落盘**（Go 侧同口径）：重启后从基数重新学习，避免陈旧计数永久放大。
   */
  hits: number
  /**
   * 仅审计用途，**不参与**可用性判定。
   * ⚠️ `healthyForModel` / `modelExempt` 必须忽略它，否则审计条目会误伤选号。
   */
  auditOnly: boolean
}

/** 实测扣费账本条目（用于判断某模型是否免费，决定积分保底是否拦截）。 */
export interface ModelCost {
  /** 每 1k token 的实测单价。 */
  per1k: number
  /** 最近一次观测时间（epoch ms）。 */
  lastSeen: number
}

/** 令牌用量统计（纯观测，不影响调度）。 */
export interface TokenUsage {
  input: number
  output: number
}

/**
 * 账号的完整持久化状态。
 *
 * ⚠️ 与 Go 侧 `stateAccount` 的差异：Go 用 `*time.Time` + `omitempty` 实现
 * 「过期不落盘」。这里用 `number`（epoch ms）+ `0` 表示「无」——
 * `0` 在 JS 里是 falsy 但**语义明确**，且 JSON 里可省略。
 * 判据统一走 {@link isActive}，不靠 truthiness。
 */
/**
 * 上游账号级限制（`11140`）的保守冷却时长：**2 小时**。
 *
 * 依据 workbuddy2api-hub #422 的 `restrictedUntil` 口径。上游官方对申诉的答复是
 * 「1-3 工作日自动解除」，但那是人工工单的时间线；这个常量要表达的是
 * **「多久之后值得再探一次」**，而不是「保证那时已解封」——
 * 探到仍然 11140 会顺延下一次 2 小时，代价只是一个请求。
 *
 * 取 2 小时而非更短：11140 是设备/账号维度的风控标记，短时间内反复试探
 * 本身就会被记为异常行为（社区复盘：「看到 11140 立即停手」）。
 */
export const RESTRICTED_HOLD_MS = 2 * 60 * 60 * 1000

export interface AccountState {
  /** 上游 uid（账号主键）。 */
  uid: string
  /**
   * 供应商 id（`workbuddy` / `cline` / …）。
   *
   * ⚠️ 加这一维是**必须**的，不是锦上添花：不同供应商的 uid 空间互相独立，
   * 且同一份凭据在不同供应商下语义完全不同（端点、鉴权、错误分类都不同）。
   * 没有它就无法回答「这个号该用哪套协议」。
   *
   * 缺省值 `workbuddy` 是为了兼容升级前已存的账号（它们只可能是 WorkBuddy）。
   */
  provider: string
  /** 昵称（仅展示）。 */
  nickname: string
  /** 域：`cn` / `global`。 */
  realm: string
  /**
   * 是否被禁用。
   *
   * ⚠️ **只有人工能解**（面板「启用」/ `setAccountDisabled(false)`）。
   * 原文写「需人工或**余额恢复**解冻」—— 那是假的：
   * `clearHardIfRecovered` 只清 `hard` 冷却，`revive` 也不碰 `disabled`
   *（它只在导入凭据时被调用）。留着这句话，会让人以为充钱就能恢复。
   */
  disabled: boolean
  /**
   * 禁用原因 —— ⚠️ **与「冷却原因」共用同一字段**。
   *
   * 因此任何清理冷却的代码都**不得**无条件 `reason = ''`：
   * 那会把「已被手动停用」「session dead (12153 ×3)」这类真实故障从面板抹掉。
   * 参见 `clearHardIfRecovered` 里的 `if (!state.disabled)` 守卫。
   */
  reason: string

  // ── 冷却域 ──
  /** 账号级冷却截止（epoch ms，0 = 无）。 */
  until: number
  /** 冷却种类。 */
  coolKind: CoolKind
  /** 本次硬冷却尚未收到后续余额写入时的起点，按落盘顺序在下一次刷新时移除。 */
  hardBalancePendingSince?: number
  /** 连续软冷却次数，驱动指数退避。`NoteSuccess` 清零。 */
  softStreak: number
  /** 模型级冷却表。 */
  modelCooldowns: Record<string, ModelCooldown>
  /**
   * 每个模型的**跨周期坐实次数**（键为模型名，值为连续失败轮次）。
   *
   * 与 `modelCooldowns[model].confirmed` 冗余保存一份在账号级，
   * 这样 `pruneExpired` 删掉冷却条目后，坐实进度**不会丢失**。
   * 真实成功（`noteSuccess`）时清零。
   */
  modelConfirm: Record<string, number>

  // ── 熔断域 ──
  /** 熔断截止（epoch ms，0 = 无）。 */
  breakerUntil: number
  /**
   * 上游**账号级限制**（`11140`）的解除时刻（epoch ms，0 = 未受限）。
   *
   * 与 `breakerUntil` 刻意分开（两者语义不同，不能共用一个字段）：
   * - `breakerUntil`：**我们自己**怀疑这个号不行（连续 5xx），指数退避，
   *   上游并没有对它做任何标记 —— 换个时间重试就可能好；
   * - `restrictedUntil`：**上游明确标记**了该账号（"account has been restricted"），
   *   一次即生效，固定 2 小时。它与请求内容无关、与其它账号无关。
   *
   * ⚠️ 持久化在 SQLite 里，重启 / 刷新 token 都不会丢 —— 这正是
   * workbuddy2api-hub #422 修掉的那个 bug（冷却只存内存，重启就重新送死）。
   */
  restrictedUntil: number
  /** 已熔断次数（指数退避的指数）。 */
  retryCount: number
  /** 连续失败计数（喂熔断器）。**唯一**权威连续失败计数。 */
  fails: number

  // ── 降权域 ──
  /** 降权截止（epoch ms，0 = 无）。 */
  degradeUntil: number
  /** 连败降权进度。 */
  consecutiveFails: number

  // ── session 死亡计数 ──
  /** 连续 12153 计数。达阈值（3）才禁用 —— 单次多为网络抖动。 */
  sessionDeadFails: number

  /**
   * **连续鉴权失败计数**（401 / 403 / `auth_error`）。
   *
   * 达到阈值（3）⇒ 自动 `disabled` + `reason='需重新登录'`。
   *
   * ## 为什么需要（2026-11-05 线上事故）
   *
   * AMD VPS 上账号 `2f7e22bc` 连续 **13 天**每小时报 `upstream 401`（293 次），
   * 而面板一直显示「正常」—— 因为它的 `expiresAt` 写着 9 天后才过期，
   * 续期判据永远不触发，也没有任何机制把「一直 401」变成「需重新登录」。
   *
   * ⚠️ 与 `sessionDeadFails` 分开：那是 12153（会话失效，续期可救），
   * 这是鉴权失败（续期也救不回来 ⇒ 只能重登）。
   * ⚠️ 只在**续期之后仍然鉴权失败**时累加（见 `refreshAccountBalances`）——
   * 先续期、救不回来才判死，避免把「能自动续期的过期」误杀成「需重登」。
   */
  authFailStreak: number

  // ── 观测与账本 ──
  successCount: number
  errTotal: number
  lastSuccess: number
  /** 最近一次实际扣费的时刻，免费请求不推进此时间。 */
  lastChargeAt?: number
  lastErr: number
  /** 最近一次签到成功的 UTC+8 日期（`YYYY-MM-DD`）。 */
  lastCheckinDay: string
  /** 最近一次定时签到已探测且返回 `requiresManual`（需人工处理）的 UTC+8 日期（`YYYY-MM-DD`），防止同日重复探测刷屏。 */
  lastManualCheckinDay?: string
  /**
   * 签到命中上游风控安全拦截（如 `blocked for security reasons`）时的自动签到熔断截止时刻（epoch ms，北京时间次日 00:00）。
   * 锁定期间定时任务跳过自动签到避免每小时重复撞枪口；手动触发仍允许显式重试。
   */
  checkinBlockedUntil?: number
  /** 最近一次签到风控安全拦截的原因文案（仅诊断/展示）。 */
  checkinBlockedReason?: string
  /**
   * 最近一次「国际版网页端活跃打卡」成功的 UTC+8 日期（`YYYY-MM-DD`）。
   * ⚠️ 与 `lastCheckinDay`（每日签到）分开：两者是两个独立每日奖励，
   * 共用同一字段会互相压制（签到成功导致活跃打卡被跳过，反之亦然）。
   */
  lastIntlChatDay?: string
  tokenUsage: TokenUsage
  modelCosts: Record<string, ModelCost>

  // ── 积分快照 ──
  credits: number
  /** 倒流批次的完整展示观测，与用于调度、扣费和解冻的主余额分开保存。 */
  displayBalance?: {
    credits: number
    creditsExpiring: number
    creditsEarliestExpiry: number
    balanceUnit: BalanceUnit
    expiryBuckets: ExpiryBucket[]
  }
  /** 快过期积分子集（`credits` 的子集）。 */
  creditsExpiring: number
  /** 最早到期时刻（epoch ms）。 */
  creditsEarliestExpiry: number
  /** 余额统计与展示口径单位（如 credit / token / percent / usd）。 */
  balanceUnit?: BalanceUnit
  /** 有效到期批次桶（按到期时刻升序，最多 8 桶），供跨到期时刻未刷新时实时扣减过期临时额度。 */
  expiryBuckets?: ExpiryBucket[]
  /** 全量限时包到期批次桶（8~366 天同样保留，最多 90 桶），仅供按天过期日历展示，不参与 7 天调度。 */
  timedBuckets?: ExpiryBucket[]
  /** CodeArts 原始申报额中由首批承担的舍入差，独立于正额批次。 */
  expiryRounding?: ExpiryBucket
  /**
   * 最近 {@link BURN_SAMPLE_LIMIT} 次余额采样（升序，末位最新）。
   *
   * ⚠️ **只由 `updateBalance` 追加**（整点 cron 与面板手动刷新）。
   * 用途唯一：判断「窗口内烧掉的比例」是否异常（见 `burn-rate.ts`）——
   * 快照只能回答「还剩多少」，回答不了「掉得多快」，而后者才是账号被盗用 /
   * 某模型倍率异常高的**唯一**早期信号。
   *
   * ⚠️ 旧数据没有这个字段（升级前的记录）⇒ `normalizeAccountState` 补 `[]`，**不清号、不报错**。
   */
  samples: BalanceSample[]
  /**
   * **本账号**对「防封」配置的覆盖（缺省 = 沿用全局）。
   *
   * ## 为什么必须能按账号配（用户 2026-10-22 要求）
   *
   * 用户原话：「我希望这个功能放到账号那里，因为我目前只是不想给 qd 限制，
   * 防封开关也是，我希望我可以每个账号不同设置」。
   *
   * 这句话点出了全局开关的根本问题：**不同上游的风控模型完全不同**。
   * - `workbuddy` 是我们在冒充桌面客户端，需要伪装（节奏、b3 三件套）；
   * - `qodercn` 用的是它自己的官方凭据，实测 20 并发零损伤 ——
   *   给它加延迟、给它锁模型，纯粹是自己限制自己。
   *
   * 一个全局开关只能让两种诉求互相迁就：关掉则 workbuddy 失去保护，
   * 开着则 qodercn 被无谓限制。**配置的粒度必须与被约束对象对齐。**
   *
   * ## 语义：逐字段覆盖，`undefined` = 沿用全局
   *
   * 只存用户真正改过的字段。这让「全局改了默认值」仍能作用到
   * 没有单独设置过的账号上 —— 若整体存一份完整配置，全局后续调整
   * 就再也影响不到老账号（`setSafetyConfig` 上已踩过这个坑）。
   */
  safetyOverride?: SafetyOverride
  /**
   * 账号是否具备付费权益（Pro / VIP 套餐）。
   *
   * - `true`：已观测到有效付费套餐；
   * - `false`：已观测到该账号仅为免费档；
   * - `undefined`（字段省略）：尚未观测过付费状态 —— 选号对 Pro 专属模型**一律放行**。
   *
   * ⚠️ 与 {@link safetyOverride} 同一纪律：未知时不落盘空键，避免将「未观测」误序列化成布尔值。
   */
  isPaid?: boolean
  /**
   * 凭据刷新链路已明确失效（如一次性 `refresh_token` 作废或缺少续期材料），需用户重新登录授权。
   *
   * ⚠️ 与手动停用 {@link disabled} **严格正交**：
   * - `disabled` 表示管理员在面板**主动停用**（刷新凭据不会擅自重新启用）；
   * - `needsRelogin` 表示账号因凭据彻底失效暂停派发，一旦凭据刷新成功或重登导入即**自动清零**恢复健康！
   * - 未处于待重登状态时省略该键（不写 `undefined` 死键）。
   */
  needsRelogin?: boolean
  /** 待重新登录的具体原因说明（仅在 `needsRelogin === true` 时携带）。 */
  reloginReason?: string
  /** 明确不可自动续期（refresh token 已被吊销/失效，后台保活应跳过）。 */
  nonRenewable?: boolean
  /** refresh token 明确遭遇 `invalid_grant` / `revoked`（多端并发刷新或异地重登导致）。 */
  refreshRevoked?: boolean
  /** 续期响应属于另一账号，必须人工重登。不能计为上游吊销。 */
  refreshIdentityMismatch?: boolean
  /** 最近一次持久化鉴权/续期失败诊断原文（上限 500 字符，成功刷新或请求恢复后清零）。 */
  lastAuthError?: string
  /** 最近一次持久化鉴权/续期失败时刻（epoch ms）。 */
  lastAuthErrorAt?: number
  /** 非吊销 12153 / 刚续期后偶发 401 的连续失败计数（1/2/4/8/16 分钟退避，达阈值才标待重登）。 */
  refreshFailStreak?: number
  /** 非吊销续期失败 / 刚续期后偶发 401 的退避截止时刻（epoch ms，窗内不再重复消耗 refreshToken）。 */
  refreshBackoffUntil?: number
  /** 当前退避来源类型。 */
  refreshBackoffKind?: 'unsure_refresh' | 'post_refresh_401'
  /** 归一化后的最近一次退避原因指纹（用于同文案 6 次 / 变文案 12 次收敛）。 */
  refreshFailSignature?: string
  /** 同文案连续命中次数。 */
  refreshFailSameStreak?: number
  /** `ceiling` 策略的独立周期高水位基线（不随 6 条采样窗口滚出而失忆）。 */
  ceilingPeakCredits?: number
  /** 峰值中仍可自然到期的余额。空数组表示已知无临期，缺省表示旧版未记录。 */
  ceilingPeakExpiryBuckets?: ExpiryBucket[]
  ceilingPeakExpiryRounding?: ExpiryBucket
  /** 复活或重置水位的时刻，恢复峰值批次时不得引用此前的余额快照。 */
  ceilingPeakResetAt?: number
}

/**
 * 单个账号对防封配置的**局部覆盖**（`undefined` 字段 = 用全局值）。
 *
 * ⚠️ 字段名必须与 `SafetyConfig` **同名同义**。这里刻意用 `Partial`，
 * 而不是另立一套结构 —— 两套结构必然分叉（本项目最反复的缺陷类型）。
 */
export type SafetyOverride = Partial<{
  sessionTrace: boolean
  modelCooldownEnabled: boolean
  maxContextMessages: number
  burnRateWindowMs: number
  burnRateThresholdPct: number
  rateLimitQps: number
  rateJitterMs: number
}>

/** 连续 12153 达此值才禁用（Go 侧 `entry.go:516`）。 */
export const SESSION_DEAD_THRESHOLD = 3

/** 创建一个空白账号状态（所有计数字段显式归零，不依赖 undefined）。 */
export function createAccountState(input: {
  uid: string
  nickname: string
  realm: string
  /**
   * 供应商 id。
   *
   * ⚠️ 缺省必须是 **`buddy`**，与 `normalizeAccountState`、`DEFAULT_PROVIDER`
   * 保持一致（2026-10-22 统一）。
   *
   * 原注释写「缺省 `workbuddy`（兼容升级前只可能是它）」，但那是**错的**：
   * 读路径（`normalizeAccountState` / 选号 / 面板）对缺失字段一律按 `buddy` 解释，
   * 于是「新建时缺省 workbuddy、老记录缺省 buddy」—— 同一份数据两种默认值。
   * 结果是同一批账号按创建时间不同，被当成国内版/国际版两种东西。
   */
  provider?: string
  /** 可选付费状态（仅在已明确观测为 `boolean` 时写入；未知保持省略）。 */
  isPaid?: boolean
  /** 可选待重登标记（仅在显式 `true` 时写入；正常状态保持省略）。 */
  needsRelogin?: boolean
  reloginReason?: string
}): AccountState {
  return {
    uid: input.uid,
    provider: input.provider ?? 'buddy',
    nickname: input.nickname,
    realm: input.realm,
    disabled: false,
    reason: '',
    until: 0,
    coolKind: '',
    softStreak: 0,
    modelCooldowns: {},
    modelConfirm: {},
    breakerUntil: 0,
    restrictedUntil: 0,
    retryCount: 0,
    fails: 0,
    degradeUntil: 0,
    consecutiveFails: 0,
    sessionDeadFails: 0,
    authFailStreak: 0,
    successCount: 0,
    errTotal: 0,
    lastSuccess: 0,
    lastErr: 0,
    lastCheckinDay: '',
    tokenUsage: { input: 0, output: 0 },
    modelCosts: {},
    credits: 0,
    creditsExpiring: 0,
    creditsEarliestExpiry: 0,
    samples: [],
    // ⚠️ 刻意**不**初始化 `safetyOverride: {}` / `isPaid: undefined` / `needsRelogin: undefined`：
    // `undefined` 在语义上表示「沿用全局 / 尚未观测 / 无需重登」，只有省略键才不会让
    // `normalizeAccountState` 出现值为 `undefined` 的死键。
    ...(typeof input.isPaid === 'boolean' ? { isPaid: input.isPaid } : {}),
    ...(input.needsRelogin === true ? { needsRelogin: true } : {}),
    ...(input.needsRelogin === true && typeof input.reloginReason === 'string' && input.reloginReason.trim() !== ''
      ? { reloginReason: input.reloginReason.trim() }
      : {}),
  }
}

/**
 * 归一采样史。
 *
 * ⚠️ 这里**不是**「信任已存数据」而是逐条校验：
 * 采样史参与「是否熔断」的判定，一个 `NaN` / 字符串 `credits` 会让
 * `burned = from - to` 变成 `NaN` ⇒ `pct < threshold` 恒为 false ⇒
 * **熔断永不触发**（静默失效，没有任何报错）。故坏条目直接丢弃，
 * 并在超出上限时只保留**最新**的若干条。
 */
function normalizeSamples(raw: unknown): BalanceSample[] {
  if (!Array.isArray(raw)) return []
  const out: BalanceSample[] = []
  let ordered = true
  let previous = -Infinity
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const s = item as Record<string, unknown>
    if (typeof s.at !== 'number' || !Number.isFinite(s.at)) continue
    if (typeof s.credits !== 'number' || !Number.isFinite(s.credits)) continue
    if (s.at < previous) ordered = false
    previous = s.at
    const sample: BalanceSample = { at: s.at, credits: s.credits }
    if (Array.isArray(s.expiryBuckets)) sample.expiryBuckets = normalizeExpiryBuckets(s.expiryBuckets) ?? []
    const rounding = normalizeExpiryRounding(s.expiryRounding)
    if (rounding) sample.expiryRounding = rounding
    out.push(sample)
  }
  // 升序：判定依赖「窗口内首/尾」，顺序不可信就必须先排好。
  if (!ordered) out.sort((a, b) => a.at - b.at)
  return out.length > BURN_SAMPLE_LIMIT ? out.slice(-BURN_SAMPLE_LIMIT) : out
}

/** 归一到期批次桶：丢弃非有限/非正值，按到期时刻升序并截断至指定上限。 */
function normalizeExpiryBuckets(raw: unknown, maxBuckets = 8): ExpiryBucket[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ExpiryBucket[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const b = item as Record<string, unknown>
    if (typeof b.expiry !== 'number' || !Number.isFinite(b.expiry) || Math.trunc(b.expiry) <= 0) continue
    if (typeof b.amount !== 'number' || !Number.isFinite(b.amount) || b.amount <= 0) continue
    out.push({
      expiry: Math.trunc(b.expiry),
      amount: round6(b.amount),
    })
  }
  if (out.length === 0) return undefined
  out.sort((a, b) => a.expiry - b.expiry)
  return out.length > maxBuckets ? out.slice(0, maxBuckets) : out
}

function parseBalanceUnit(raw: unknown): BalanceUnit | undefined {
  if (raw === 'credit' || raw === 'token' || raw === 'percent' || raw === 'usd') return raw
  return undefined
}

function normalizeDisplayBalance(raw: unknown): AccountState['displayBalance'] {
  if (!raw || typeof raw !== 'object') return undefined
  const b = raw as Record<string, unknown>
  const balanceUnit = parseBalanceUnit(b.balanceUnit)
  if (!balanceUnit || typeof b.credits !== 'number' || !Number.isFinite(b.credits) ||
      typeof b.creditsExpiring !== 'number' || !Number.isFinite(b.creditsExpiring) ||
      typeof b.creditsEarliestExpiry !== 'number' || !Number.isFinite(b.creditsEarliestExpiry)) return undefined
  return {
    credits: round6(b.credits), creditsExpiring: round6(b.creditsExpiring),
    creditsEarliestExpiry: Math.max(0, Math.trunc(b.creditsEarliestExpiry)),
    balanceUnit, expiryBuckets: normalizeExpiryBuckets(b.expiryBuckets) ?? [],
  }
}

/**
 * 把已存的 JSON 归一成完整 `AccountState`。
 *
 * ## 为什么需要它（而不是直接 `as AccountState`）
 *
 * 账号状态是**跨版本持久化**的：升级前存的记录里没有后来新增的字段。
 * 直接断言类型会让那些字段变成 `undefined` —— 而 `undefined` 在布尔语境里
 * 是 falsy、在算术里是 `NaN`，会在**很远的地方**引发难以定位的故障。
 *
 * 故每次从存储读出都过一遍这里，显式补默认值。
 * 这与本项目「不静默接受坏数据」的纪律一致：宁可在这里补，也不要在业务逻辑里猜。
 */
export function normalizeAccountState(raw: unknown, storedRealm?: string): AccountState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const uid = typeof o.uid === 'string' ? o.uid : ''
  if (uid === '') return undefined

  const base = createAccountState({
    uid,
    nickname: typeof o.nickname === 'string' ? o.nickname : '',
    // 旧 JSON 可能缺少或误存分片，读库时以复合主键中的分片为准。
    realm: typeof storedRealm === 'string' && storedRealm !== '' ? storedRealm : (typeof o.realm === 'string' ? o.realm : 'cn'),
    // ⚠️ 缺省供应商为国内版默认供应商 buddy
    provider: typeof o.provider === 'string' && o.provider !== '' ? o.provider : 'buddy',
  })

  // 逐字段合并（只认类型正确的值，其余保留默认）
  const num = (k: string, d: number): number => (typeof o[k] === 'number' && Number.isFinite(o[k]) ? (o[k] as number) : d)
  const str = (k: string, d: string): string => (typeof o[k] === 'string' ? (o[k] as string) : d)
  const bool = (k: string, d: boolean): boolean => (typeof o[k] === 'boolean' ? (o[k] as boolean) : d)
  const obj = <T>(k: string, d: T): T =>
    o[k] !== null && typeof o[k] === 'object' && !Array.isArray(o[k]) ? (o[k] as T) : d
  const displayBalance = normalizeDisplayBalance(o.displayBalance)
  const expiryRounding = normalizeExpiryRounding(o.expiryRounding)
  const ceilingPeakExpiryRounding = normalizeExpiryRounding(o.ceilingPeakExpiryRounding)

  return {
    ...base,
    disabled: bool('disabled', base.disabled),
    reason: str('reason', base.reason),
    until: num('until', base.until),
    coolKind: str('coolKind', base.coolKind) as AccountState['coolKind'],
    ...(o.coolKind === 'hard' && typeof o.hardBalancePendingSince === 'number' && Number.isFinite(o.hardBalancePendingSince)
      ? { hardBalancePendingSince: o.hardBalancePendingSince } : {}),
    softStreak: num('softStreak', base.softStreak),
    modelCooldowns: obj('modelCooldowns', base.modelCooldowns),
    modelConfirm: obj('modelConfirm', base.modelConfirm),
    breakerUntil: num('breakerUntil', base.breakerUntil),
    // ⚠️ 必须显式列出：`normalizeAccountState` 是**逐字段重建**对象的，
    // 没列出的字段不会从 `base` 继承 —— 老记录读出来就是 `undefined`。
    // 线上实测后果：`Math.max(undefined, x)` = NaN → 写库后读回 0，
    // 表现为「11140 罚了却看不出罚」，排查极难。
    restrictedUntil: num('restrictedUntil', base.restrictedUntil),
    retryCount: num('retryCount', base.retryCount),
    fails: num('fails', base.fails),
    degradeUntil: num('degradeUntil', base.degradeUntil),
    consecutiveFails: num('consecutiveFails', base.consecutiveFails),
    sessionDeadFails: num('sessionDeadFails', base.sessionDeadFails),
    authFailStreak: num('authFailStreak', base.authFailStreak),
    successCount: num('successCount', base.successCount),
    errTotal: num('errTotal', base.errTotal),
    lastSuccess: num('lastSuccess', base.lastSuccess),
    ...(typeof o.lastChargeAt === 'number' && Number.isFinite(o.lastChargeAt) ? { lastChargeAt: o.lastChargeAt } : {}),
    lastErr: num('lastErr', base.lastErr),
    lastCheckinDay: str('lastCheckinDay', base.lastCheckinDay),
    tokenUsage: obj('tokenUsage', base.tokenUsage),
    modelCosts: obj('modelCosts', base.modelCosts),
    // 兼容仅拆出可信数值的旧记录，原单位和到期桶均属于该数值。
    credits: num('settledCredits', num('credits', base.credits)),
    ...(displayBalance ? { displayBalance } : {}),
    ...(expiryRounding ? { expiryRounding } : {}),
    ...(ceilingPeakExpiryRounding ? { ceilingPeakExpiryRounding } : {}),
    creditsExpiring: num('creditsExpiring', base.creditsExpiring),
    creditsEarliestExpiry: num('creditsEarliestExpiry', base.creditsEarliestExpiry),
    ...(parseBalanceUnit(o.balanceUnit) !== undefined ? { balanceUnit: parseBalanceUnit(o.balanceUnit)! } : {}),
    ...(normalizeExpiryBuckets(o.expiryBuckets) !== undefined ? { expiryBuckets: normalizeExpiryBuckets(o.expiryBuckets)! } : {}),
    ...(normalizeExpiryBuckets(o.timedBuckets, MAX_TIMED_BUCKETS) !== undefined ? { timedBuckets: normalizeExpiryBuckets(o.timedBuckets, MAX_TIMED_BUCKETS)! } : {}),
    // ⚠️ 旧数据（升级前）没有该字段 ⇒ `[]`。补空是**必须**的：`undefined` 会让
    // `appendBalanceSample` 的展开抛 `TypeError`（整个余额刷新路径 500）。
    samples: normalizeSamples(o.samples),
    /**
     * ⚠️ **新增字段必须在这里显式列出**（2026-10-22 我自己又踩了一次）。
     *
     * 本函数是**逐字段重建**，没列出的字段不会被保留。我加 `safetyOverride`
     * 时只改了接口与 `setAccountSafety`，忘了这里 ⇒ 写进去的覆盖**读出来就没了**，
     * 表现为「面板保存成功、但行为毫无变化」。四条测试同时抓到。
     *
     * 这种「加字段忘了同步归一化」在本文件已记录过一次（`restrictedUntil`，
     * 后果是 11140 罚了看不出罚）。故这里用 `obj()` 而非直接透传：
     * 非法形态（数组 / 字符串 / null）一律当「没设置过」，不让脏数据流进判定。
     *
     * ⚠️ 注意**不能**把 `{}` 补成默认值：`undefined` 与 `{}` 在合并语义上等价，
     * 但前者才表示「从没设置过」。补成 `{}` 会让「删除全部覆盖」这个操作
     * 无法与「没设置过」区分。
     */
    ...(o.safetyOverride !== null && typeof o.safetyOverride === 'object' && !Array.isArray(o.safetyOverride)
      ? { safetyOverride: o.safetyOverride as SafetyOverride }
      : {}),
    ...(typeof o.isPaid === 'boolean' ? { isPaid: o.isPaid } : {}),
    ...(o.needsRelogin === true ? { needsRelogin: true } : {}),
    ...(o.needsRelogin === true && typeof o.reloginReason === 'string' && o.reloginReason.trim() !== ''
      ? { reloginReason: o.reloginReason.trim() }
      : {}),
    ...(o.nonRenewable === true ? { nonRenewable: true } : {}),
    ...(o.refreshRevoked === true ? { refreshRevoked: true } : {}),
    ...(o.refreshIdentityMismatch === true ? { refreshIdentityMismatch: true } : {}),
    ...(typeof o.lastManualCheckinDay === 'string' && o.lastManualCheckinDay.trim() !== ''
      ? { lastManualCheckinDay: o.lastManualCheckinDay.trim() }
      : {}),
    ...(typeof o.checkinBlockedUntil === 'number' && Number.isFinite(o.checkinBlockedUntil) && o.checkinBlockedUntil > 0
      ? { checkinBlockedUntil: o.checkinBlockedUntil }
      : {}),
    ...(typeof o.checkinBlockedReason === 'string' && o.checkinBlockedReason.trim() !== ''
      ? { checkinBlockedReason: o.checkinBlockedReason.trim().slice(0, 200) }
      : {}),
    ...(typeof o.lastIntlChatDay === 'string' && o.lastIntlChatDay.trim() !== ''
      ? { lastIntlChatDay: o.lastIntlChatDay.trim() }
      : {}),
    ...(typeof o.lastAuthError === 'string' && o.lastAuthError.trim() !== ''
      ? { lastAuthError: o.lastAuthError.trim().slice(0, 500) }
      : {}),
    ...(typeof o.lastAuthErrorAt === 'number' && Number.isFinite(o.lastAuthErrorAt) && o.lastAuthErrorAt > 0
      ? { lastAuthErrorAt: o.lastAuthErrorAt }
      : {}),
    ...(typeof o.refreshFailStreak === 'number' && Number.isFinite(o.refreshFailStreak) && o.refreshFailStreak > 0
      ? { refreshFailStreak: Math.floor(o.refreshFailStreak) }
      : {}),
    ...(typeof o.refreshBackoffUntil === 'number' && Number.isFinite(o.refreshBackoffUntil) && o.refreshBackoffUntil > 0
      ? { refreshBackoffUntil: o.refreshBackoffUntil }
      : {}),
    ...(o.refreshBackoffKind === 'unsure_refresh' || o.refreshBackoffKind === 'post_refresh_401'
      ? { refreshBackoffKind: o.refreshBackoffKind }
      : {}),
    ...(typeof o.refreshFailSignature === 'string' && o.refreshFailSignature.trim() !== ''
      ? { refreshFailSignature: o.refreshFailSignature.trim().slice(0, 160) }
      : {}),
    ...(typeof o.refreshFailSameStreak === 'number' && Number.isFinite(o.refreshFailSameStreak) && o.refreshFailSameStreak > 0
      ? { refreshFailSameStreak: Math.floor(o.refreshFailSameStreak) }
      : {}),
    ...(typeof o.ceilingPeakCredits === 'number' && Number.isFinite(o.ceilingPeakCredits) && o.ceilingPeakCredits >= 0
      ? { ceilingPeakCredits: o.ceilingPeakCredits }
      : {}),
    ...(Array.isArray(o.ceilingPeakExpiryBuckets)
      ? { ceilingPeakExpiryBuckets: normalizeExpiryBuckets(o.ceilingPeakExpiryBuckets) ?? [] }
      : {}),
    ...(typeof o.ceilingPeakResetAt === 'number' && Number.isFinite(o.ceilingPeakResetAt)
      ? { ceilingPeakResetAt: Math.trunc(o.ceilingPeakResetAt) }
      : {}),
  }
}

/** 该时刻是否仍在未来（`0` = 无，恒为 false）。 */
export function isActive(deadline: number, now: number): boolean {
  return deadline > 0 && now < deadline
}

/**
 * 是否**正因余额耗尽（`hard` / 402）处于冷却中**。
 *
 * ## 为什么必须是一个共用函数，而不是各处手抄 `coolKind === 'hard' && isActive(...)`
 *
 * 这个判据有**三个**用途，含义必须完全一致，否则状态会自相矛盾：
 *
 * 1. `applyFailure` 的 `soft` 分支：命中时**不得**把 `coolKind` 改写成 `'soft'`。
 *    缺陷现象：账号因 402 余额耗尽被锁到次日 04:00，随后一次普通 429 失败
 *    就把它改写成「临时冷却（soft）」—— 面板上「余额问题」变成「限流」，
 *    用户按「等一分钟」去处理，实际要等到 04:00 或充值。**这是误导，不是显示问题。**
 * 2. `enforceBurnRate`：命中时**跳过**消耗速率判定（余额为 0 时谈不上「烧太快」，
 *    且软冷却分支会把 `hard` 降级成 `soft`）。
 * 3. `clearHardIfRecovered`：只有命中时才允许「余额恢复 ⇒ 解冻」清掉它。
 *
 * ⚠️ 三处**只抄其中一处**正是本仓库反复踩到的「同一概念两处判据」缺陷
 *（`modelExempt` 曾手抄 `healthy()` 的 4 个维度、漏了 `restrictedUntil`）。
 * 故这里只写一份，三处都调它。
 *
 * ⚠️ 只看**冷却域**这一个维度：`breakerUntil` / `degradeUntil` / `restrictedUntil`
 * 各有各的现实原因（我们自己怀疑它不行 / 连败降权 / 上游明确封号），
 * 混进来会让「余额恢复」顺手清掉真实故障的观测。
 */
export function hardCooldownActive(state: AccountState, now: number): boolean {
  return state.coolKind === 'hard' && isActive(state.until, now)
}

/**
 * 账号当前是否可选。
 *
 * ⚠️ 这是**并列或门**，不是加权叠加：任一维度未到期即不可选。
 * 因此天然「取最远者」，无需显式比较三个截止时间的长短。
 */
export function healthy(state: AccountState, now: number): boolean {
  return accountHealthy(state, now, false)
}

function accountHealthy(state: AccountState, now: number, free: boolean): boolean {
  if (state.disabled) return false
  if (state.needsRelogin === true) return false
  if (isActive(state.refreshBackoffUntil ?? 0, now)) return false
  if (!(free && state.coolKind === 'hard') && isActive(state.until, now)) return false
  if (isActive(state.breakerUntil, now)) return false
  if (isActive(state.degradeUntil, now)) return false
  // 上游账号级限制（11140）：区别于上面三个「我们自己怀疑它不行」的维度 ——
  // 这条是上游**明确标记**过该账号，必须真的不派单，否则会持续撞同一堵墙。
  if (isActive(state.restrictedUntil, now)) return false
  return true
}

/**
 * 免费零成本模型的健康判据（对标 `v2.2.2` PR #20）：
 * - `disabled`、`needsRelogin`、`breaker`、`degrade`、`restricted` 以及 `soft` 限流冷却仍然拦截；
 * - **唯一豁免**：因余额耗尽触发的 `hard` 冷却（积分保留线/零余额锁）不拦截免费模型，
 *   因为确认零倍率的免费模型不扣减任何积分。
 */
export function healthyForFreeModel(
  state: AccountState,
  now: number,
  model: string,
  modelCooldownEnabled = true,
): boolean {
  return accountHealthy(state, now, true) && (!modelCooldownEnabled || modelAvailable(state, now, model))
}

/**
 * 该账号对指定模型是否可用。
 *
 * 只有**该模型的**冷却未过期才拦截；其他模型的冷却不影响本模型 ——
 * 这正是「6004 不该罚整个账号」的实现。
 */
export function healthyForModel(state: AccountState, now: number, model: string): boolean {
  return healthy(state, now) && modelAvailable(state, now, model)
}

function modelAvailable(state: AccountState, now: number, model: string): boolean {
  if (model === '') return true
  const mc = state.modelCooldowns[model]
  if (mc === undefined) return true
  // ⚠️ 审计条目不参与判定，否则会误伤选号。
  if (mc.auditOnly) return true
  return !isActive(mc.until, now)
}

/**
 * 是否处于「6004 模型级软冷却」形态：账号本身健康，但存在某模型的独立冷却。
 *
 * 此形态下账号**仅对限流中的模型不可用**，其他模型仍可选。
 * 供 `/healthz` 探活与选号共用，保证两者口径一致（Go 侧 issue #31 的教训）。
 */
export function modelExempt(state: AccountState, now: number): boolean {
  /**
   * 🔴 **账号级判据必须直接用 `healthy()`，不要手抄**
   *（2026-10-21 审查补，重复实现专项）。
   *
   * 原来这里逐个抄了 4 个维度，**漏了 `restrictedUntil`**（上游明确封号，11140）——
   * 而 `healthy()` 有 5 个。于是「被封号 + 同时有模型限流」的账号会走进
   * `modelExempt` 的 `true` 分支，池摘要把它算成「模型限流」，
   * 而 `/admin/accounts/diagnose` 说是「上游标记账号受限，还剩 1 小时 58 分」。
   *
   * 用户按「换个模型」去处理，实际要等 2 小时或点解冻。
   * 手抄一份判据 = 等着下次加维度时再漏一次。
   */
  return healthy(state, now) && isActive(modelCooldownUntil(state), now)
}

/** 最晚的非审计模型冷却截止时间。过期判断不需要先修改持久化快照。 */
export function modelCooldownUntil(state: AccountState): number {
  let until = 0
  for (const model in state.modelCooldowns) {
    const mc = state.modelCooldowns[model]!
    if (!mc.auditOnly && mc.until > until) until = mc.until
  }
  return until
}

/**
 * 清理已过期的模型冷却与陈旧成本账本（惰性剪枝）。
 *
 * 仅在输出副本或需要更新命中次数时调用。只读选号、统计直接比较截止时间。
 */
export function pruneExpired(state: AccountState, now: number, costTtlMs: number): boolean {
  let changed = false

  for (const model in state.modelCooldowns) {
    const mc = state.modelCooldowns[model]!
    if (mc.until > 0 && now >= mc.until) {
      delete state.modelCooldowns[model]
      changed = true
    }
  }

  for (const model in state.modelCosts) {
    const cost = state.modelCosts[model]!
    if (cost.lastSeen <= 0 || now - cost.lastSeen > costTtlMs) {
      delete state.modelCosts[model]
      changed = true
    }
  }

  return changed
}

// ─────────────────────────────────────────────────────────────────────────────
// 账号状态诊断（供 `/admin/accounts/diagnose` 与面板使用）
// ─────────────────────────────────────────────────────────────────────────────

/** 单个维度的诊断结果。 */
export interface DimensionView {
  active: boolean
  /** 到期时刻（epoch ms）。`0` = 无。 */
  until: number
  /** 还剩多少毫秒（已 clamp 到 >= 0）。前端不该自己减，避免时钟漂移两处不一致。 */
  remainingMs: number
  /** 可读原因。 */
  reason: string
}

/** 模型级冷却的诊断条目（比 DimensionView 多模型名与计数）。 */
export interface ModelDimensionView extends DimensionView {
  model: string
  hits: number
  /**
   * 审计条目（`auditOnly`）不参与选号判定。
   *
   * ⚠️ 必须暴露：否则用户看到「这个模型冷却中」却发现请求能通，会以为面板在骗人。
   */
  auditOnly: boolean
  /** 上游给出的原始重置时刻；`0` = 无。 */
  resetAt: number
}

/** 一个账号的完整诊断。 */
export interface AccountDiagnosis {
  uid: string
  provider: string
  nickname: string
  disabled: boolean
  /** 是否可派单。**与 `blockedBy` 同源**（都用 `healthy()` 的判据），不会自相矛盾。 */
  healthy: boolean
  /**
   * 命中了哪些维度（可多个）。
   *
   * 取值：`disabled` / `account_cooldown` / `model_cooldown` / `breaker` /
   * `degrade` / `restricted`
   */
  blockedBy: string[]
  /**
   * 一句人话总结。
   *
   * ⚠️ 多维度同时命中时取「**最远的那个**」作为主因 —— 因为用户真正关心的是
   * 「什么时候能恢复」，而恢复时刻由最远的那个维度决定。
   */
  summary: string
  dimensions: {
    accountCooldown: DimensionView & { kind: string }
    modelCooldowns: ModelDimensionView[]
    breaker: DimensionView
    degrade: DimensionView
    restricted: DimensionView
    refreshBackoff: DimensionView
  }
  counters: {
    fails: number
    softStreak: number
    consecutiveFails: number
    successCount: number
    errTotal: number
    lastSuccess: number
    lastErr: number
  }
  /** `AccountState.reason` 原文（上游/我们的最后一条原因）。 */
  reason: string
  isPaid?: boolean
  needsRelogin?: boolean
  reloginReason?: string
}

/** 把毫秒转成人话（`42 秒` / `12 分钟` / `1 小时 58 分`）。 */
export function humanizeMs(ms: number): string {
  if (ms <= 0) return '0 秒'
  const totalSec = Math.ceil(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const totalMin = Math.ceil(totalSec / 60)
  if (totalMin < 60) return `${totalMin} 分钟`
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}

/** 构造单个维度视图。 */
function dimensionOf(until: number, now: number, reason: string): DimensionView {
  const active = isActive(until, now)
  return {
    active,
    until: active ? until : 0,
    remainingMs: active ? Math.max(0, until - now) : 0,
    reason: active ? reason : '',
  }
}

/**
 * 生成一个账号的完整诊断。
 *
 * ⚠️ **所有判据都复用 `isActive()`**，不另写一套 —— 本项目反复踩过
 * 「同一概念两处判据不一致」的坑（`healthy()` 说能用、`blockedBy` 说有冷却）。
 */
export function diagnoseAccount(state: AccountState, now: number): AccountDiagnosis {
  const blockedBy: string[] = []

  const accountCooldownRaw = dimensionOf(state.until, now, state.reason)
  const breaker = dimensionOf(state.breakerUntil, now, '连续失败熔断')
  const degrade = dimensionOf(state.degradeUntil, now, '连续业务失败降权')
  const restricted = dimensionOf(state.restrictedUntil, now, '上游标记账号受限（11140）')
  const refreshBackoffReason =
    state.refreshBackoffKind === 'post_refresh_401'
      ? '刚续期后偶发 401 退避中'
      : '非吊销续期失败退避中'
  const refreshBackoff = dimensionOf(state.refreshBackoffUntil ?? 0, now, refreshBackoffReason)

  const modelCooldowns: ModelDimensionView[] = Object.entries(state.modelCooldowns)
    .map(([model, mc]) => {
      const view = dimensionOf(mc.until, now, mc.reason)
      return {
        ...view,
        model,
        hits: mc.hits ?? 0,
        auditOnly: mc.auditOnly === true,
        resetAt: mc.resetAt ?? 0,
      }
    })
    // 只列「正在冷却」或「审计条目」；已过期的由 pruneExpired 清理，不必展示噪音
    .filter((m) => m.active || m.auditOnly)
    .sort((a, b) => b.remainingMs - a.remainingMs)

  if (state.disabled) blockedBy.push('disabled')
  if (state.needsRelogin === true) blockedBy.push('needs_relogin')
  if (accountCooldownRaw.active) blockedBy.push('account_cooldown')
  if (modelCooldowns.some((m) => m.active && !m.auditOnly)) blockedBy.push('model_cooldown')
  if (breaker.active) blockedBy.push('breaker')
  if (degrade.active) blockedBy.push('degrade')
  if (restricted.active) blockedBy.push('restricted')
  if (refreshBackoff.active) blockedBy.push('refresh_backoff')

  /**
   * `healthy` 直接复用 `healthy()`。
   *
   * ⚠️ 注意 `healthy()` **不看 `modelCooldowns`**（那是 `healthyForModel()` 的事）——
   * 因为模型级冷却不阻止账号被选去服务**别的**模型。
   * 故 `blockedBy` 里可能有 `model_cooldown` 而 `healthy === true`，
   * 这**不是矛盾**，而是正确语义：账号可用，但那几个模型暂时不行。
   */
  const isHealthy = healthy(state, now)

  // 主因：取剩余时间最远的那个维度（恢复时刻由它决定）
  const candidates: Array<{ label: string; ms: number }> = []
  if (state.disabled) candidates.push({ label: '账号已停用', ms: Number.MAX_SAFE_INTEGER })
  if (state.needsRelogin === true) {
    candidates.push({
      label: state.reloginReason ? `需重新登录（${state.reloginReason}）` : '需重新登录',
      ms: Number.MAX_SAFE_INTEGER - 1,
    })
  }
  if (accountCooldownRaw.active) {
    const kindText = state.coolKind === 'hard' ? '余额耗尽' : '限流'
    candidates.push({ label: `账号冷却中（${kindText}），还剩 ${humanizeMs(accountCooldownRaw.remainingMs)}`, ms: accountCooldownRaw.remainingMs })
  }
  if (breaker.active) candidates.push({ label: `连续失败熔断中，还剩 ${humanizeMs(breaker.remainingMs)}`, ms: breaker.remainingMs })
  if (degrade.active) candidates.push({ label: `降权中，还剩 ${humanizeMs(degrade.remainingMs)}`, ms: degrade.remainingMs })
  if (restricted.active) candidates.push({ label: `上游标记账号受限，还剩 ${humanizeMs(restricted.remainingMs)}`, ms: restricted.remainingMs })
  if (refreshBackoff.active) {
    candidates.push({
      label: `${refreshBackoffReason}，还剩 ${humanizeMs(refreshBackoff.remainingMs)}`,
      ms: refreshBackoff.remainingMs,
    })
  }

  const activeModels = modelCooldowns.filter((m) => m.active && !m.auditOnly)
  if (activeModels.length > 0) {
    const furthest = activeModels[0]!
    const names = activeModels.map((m) => m.model).join('、')
    candidates.push({
      label: `模型 ${names} 冷却中，还剩 ${humanizeMs(furthest.remainingMs)}（账号本身可用）`,
      ms: furthest.remainingMs,
    })
  }

  let summary = '可用'
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.ms - a.ms)
    summary = candidates[0]!.label
  }

  return {
    uid: state.uid,
    provider: state.provider ?? '',
    nickname: state.nickname ?? '',
    disabled: state.disabled,
    healthy: isHealthy,
    blockedBy,
    summary,
    dimensions: {
      accountCooldown: { ...accountCooldownRaw, kind: state.coolKind },
      modelCooldowns,
      breaker,
      degrade,
      restricted,
      refreshBackoff,
    },
    counters: {
      fails: state.fails,
      softStreak: state.softStreak,
      consecutiveFails: state.consecutiveFails,
      successCount: state.successCount,
      errTotal: state.errTotal,
      lastSuccess: state.lastSuccess,
      lastErr: state.lastErr,
    },
    reason: state.reason,
    ...(typeof state.isPaid === 'boolean' ? { isPaid: state.isPaid } : {}),
    ...(state.needsRelogin === true ? { needsRelogin: true } : {}),
    ...(state.needsRelogin === true && typeof state.reloginReason === 'string' && state.reloginReason !== ''
      ? { reloginReason: state.reloginReason }
      : {}),
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 免费零成本模型确认与低余额保留线豁免（对标 `v2.2.2` PR #20 `2674e7d` / `bd45ad3`）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 上游以 `free` 命名但未必出现在定价目录中的已确认零倍率免费模型名单。
 *
 * ⚠️ 安全铁律（对标 `bd45ad3`）：
 * 1. **明确非零价格永远优先**：哪怕名字叫 `hy4flash-free`，只要 `catalogPrice` 明确给出 `> 0`（如 `"x0.30"` 或 `0.3`），
 *    一律按付费模型处理，绝不允许绕过保留线/永久积分锁；
 * 2. **绝不信任任意 `*free` 后缀名称**：只有 `catalogPrice === 0`（或 `"x0.00"`）或价格缺失且命中本确认白名单的模型才算免费。
 */
export const CONFIRMED_FREE_MODEL_IDS: ReadonlySet<string> = new Set(['hy4flash-free', 'hy4free'])

/**
 * 判断某模型是否为确认零积分消耗的免费模型（纯函数）。
 *
 * @param providerId 供应商 ID（如 `'buddy'`、`'workbuddy'`、`'codearts'`）
 * @param modelId 模型 ID（可带 `expiring/` 或 `provider/` 前缀）
 * @param catalogPrice 可选目录价格倍率（数字 `0` / `0.3`，或字符串 `'x0.00'` / `'x0.30'`）
 */
export function isConfirmedZeroCostModel(
  providerId: string,
  modelId: string,
  catalogPrice?: number | string | null,
  extraFreeIds?: ReadonlySet<string>,
): boolean {
  if (typeof modelId !== 'string') return false
  let bare = modelId.trim().toLowerCase()
  const prov = typeof providerId === 'string' ? providerId.trim().toLowerCase() : ''

  for (let i = 0; i < 4; i += 1) {
    if (bare.startsWith('expiringonly/')) bare = bare.slice('expiringonly/'.length).trim()
    else if (bare.startsWith('expiring/')) bare = bare.slice('expiring/'.length).trim()
    else if (prov !== '' && bare.startsWith(`${prov}/`)) bare = bare.slice(prov.length + 1).trim()
    else if (bare.startsWith('buddy/')) bare = bare.slice('buddy/'.length).trim()
    else if (bare.startsWith('workbuddy/')) bare = bare.slice('workbuddy/'.length).trim()
    else break
  }
  if (bare === '') return false

  if (typeof catalogPrice === 'number') {
    if (!Number.isFinite(catalogPrice) || catalogPrice < 0) {
      // 非法数值按未知价格处理，继续看确认名单
    } else {
      return catalogPrice === 0
    }
  } else if (typeof catalogPrice === 'string') {
    const raw = catalogPrice.trim().toLowerCase()
    if (raw !== '') {
      if (raw === 'free' || raw.includes('免费')) return true
      const m = /^[x×]?\s*(\d+(?:\.\d+)?)$/.exec(raw)
      if (m !== null && m[1] !== undefined) {
        const parsed = Number(m[1])
        if (Number.isFinite(parsed)) return parsed === 0
      }
      // 明确给出了非空但非零的价格描述：付费判定优先于名称
      return false
    }
  }

  return CONFIRMED_FREE_MODEL_IDS.has(bare) || (extraFreeIds?.has(bare) === true)
}

export interface PickAccountOptions {
  provider?: string
  model?: string
  exclude?: readonly string[]
  now: number
  isFreeModel?: boolean
  permanentLocks?: Readonly<Record<string, boolean>>
  expiringStrict?: boolean
  modelCooldownEnabled?: boolean
}

/** 选号和指定账号诊断共用的拦截顺序。请求级规则只在循环外解析一次。 */
export function candidateBlock(
  state: AccountState,
  rules: { now: number; model: string; free: boolean; expiringStrict?: boolean; permanentLocks?: Readonly<Record<string, boolean>> },
  modelCooldownEnabled: boolean,
): 'unhealthy' | 'expired' | 'locked' | undefined {
  const { now, model, free } = rules
  if (!accountHealthy(state, now, free) || (modelCooldownEnabled && !modelAvailable(state, now, model))) {
    return 'unhealthy'
  }
  if (free) return undefined
  const eff = resolveEffectiveCredits(state, now)
  if (rules.expiringStrict === true && !(eff.expiring > 0 && eff.earliestExpiry > now)) return 'expired'
  if (rules.permanentLocks?.[state.provider ?? 'buddy'] === true && eff.credits > 0 && eff.expiring === 0) {
    return 'locked'
  }
  return undefined
}

/**
 * 纯函数选号候选过滤（供无存储环境的单测直接验证免费模型保留线豁免、`needsRelogin` 与四维惩罚正交性）。
 */
export function pickAccount(
  accounts: readonly AccountState[],
  options: PickAccountOptions,
): AccountState | undefined {
  const wantProvider = options.provider ?? ''
  const model = options.model ?? ''
  const now = options.now
  const excludeSet = options.exclude?.length ? new Set(options.exclude) : undefined
  const modelCooldownOn = options.modelCooldownEnabled !== false
  const free =
    typeof options.isFreeModel === 'boolean'
      ? options.isFreeModel
      : isConfirmedZeroCostModel(wantProvider || 'buddy', model)

  const rules = { now, model, free, expiringStrict: options.expiringStrict, permanentLocks: options.permanentLocks }
  for (const state of accounts) {
    const prov = state.provider ?? 'buddy'
    if (wantProvider !== '' && prov !== wantProvider) continue
    if (!excludeSet?.has(state.uid) && candidateBlock(state, rules, modelCooldownOn) === undefined) return state
  }
  return undefined
}

// ═══════════════════════════════════════════════════════════════════════════
// Pro 专属模型（accessMode = exclusive）事前选号过滤
// ═══════════════════════════════════════════════════════════════════════════

/**
 * `/v2/models` 尚未同步完成时的冷启动兜底 Pro 专属模型表（参考 `workbuddy2api-panel` `7a48d72`）。
 *
 * ⚠️ 只放已确认在免费号上 100% 返回 `11158 model not allowed for user type` 的专属模型；
 * 一旦 `/v2/models` 拉取到动态 `accessMode === 'exclusive'` 列表，即以动态列表为准。
 */
export const PRO_ONLY_FALLBACK_MODELS: ReadonlySet<string> = new Set(['primary-model'])

/** 归一模型 id：剥除路由前缀（`expiring/`、`expiringonly/`、`buddy/`、`workbuddy/`）并转小写。 */
export function normalizeModelForTierCheck(model: string): string {
  let s = model.trim().toLowerCase()
  for (let i = 0; i < 3; i += 1) {
    if (s.startsWith('expiringonly/')) s = s.slice('expiringonly/'.length)
    else if (s.startsWith('expiring/')) s = s.slice('expiring/'.length)
    else if (s.startsWith('buddy/')) s = s.slice('buddy/'.length)
    else if (s.startsWith('workbuddy/')) s = s.slice('workbuddy/'.length)
    else break
  }
  return s.trim()
}

/**
 * 从 `/v2/models` 响应体提取 `accessMode === 'exclusive'` 的 Pro 专属模型 id 列表。
 *
 * 兼容 `{ data: [...] }`、`{ data: { list: [...] } }`、`{ models: [...] }` 及裸数组。
 */
export function extractExclusiveModelIds(modelsPayload: unknown): string[] {
  let items: unknown[] = []
  if (Array.isArray(modelsPayload)) {
    items = modelsPayload
  } else if (modelsPayload !== null && typeof modelsPayload === 'object') {
    const obj = modelsPayload as Record<string, unknown>
    if (Array.isArray(obj.data)) {
      items = obj.data
    } else if (obj.data !== null && typeof obj.data === 'object') {
      const dataObj = obj.data as Record<string, unknown>
      if (Array.isArray(dataObj.list)) items = dataObj.list
      else if (Array.isArray(dataObj.models)) items = dataObj.models
    } else if (Array.isArray(obj.models)) {
      items = obj.models
    } else if (Array.isArray(obj.list)) {
      items = obj.list
    }
  }

  const out = new Set<string>()
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const m = item as Record<string, unknown>
    const accessMode =
      typeof m.accessMode === 'string'
        ? m.accessMode.trim().toLowerCase()
        : typeof m.access_mode === 'string'
          ? m.access_mode.trim().toLowerCase()
          : ''
    const explicitPaid = m.proOnly === true || m.paidOnly === true || m.exclusive === true
    if (accessMode !== 'exclusive' && !explicitPaid) continue
    for (const key of ['id', 'modelName', 'model_name', 'name'] as const) {
      const rawId = m[key]
      if (typeof rawId === 'string' && rawId.trim() !== '') {
        out.add(normalizeModelForTierCheck(rawId))
      }
    }
  }
  return [...out]
}

/**
 * 从余额摘要或凭据扩展字段中提取付费身份（`true` / `false`；无法判断时返回 `undefined`）。
 *
 * ⚠️ 严格遵循「不确定就返回 `undefined`」：未观测过付费状态的账号绝不能被误标成 `false`。
 */
export function extractPaidStatusFromSummary(payload: unknown): boolean | undefined {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const root = payload as Record<string, unknown>
  const targets: Array<Record<string, unknown>> = [root]
  if (root.data !== null && typeof root.data === 'object' && !Array.isArray(root.data)) {
    targets.unshift(root.data as Record<string, unknown>)
  }
  if (root.extras !== null && typeof root.extras === 'object' && !Array.isArray(root.extras)) {
    targets.push(root.extras as Record<string, unknown>)
  }

  for (const obj of targets) {
    for (const key of ['isPaid', 'isPaidUser', 'is_paid_user', 'is_paid', 'paidUser'] as const) {
      if (typeof obj[key] === 'boolean') return obj[key] as boolean
    }
    const tier =
      typeof obj.userType === 'string'
        ? obj.userType.trim().toLowerCase()
        : typeof obj.user_type === 'string'
          ? obj.user_type.trim().toLowerCase()
          : typeof obj.planType === 'string'
            ? obj.planType.trim().toLowerCase()
            : ''
    if (tier === 'pro' || tier === 'paid' || tier === 'vip' || tier === 'plus' || tier === 'enterprise') {
      return true
    }
    if (tier === 'free' || tier === 'trial') {
      return false
    }
  }
  return undefined
}

/**
 * 判断目标模型是否为 Pro 专属模型（`accessMode === 'exclusive'`）。
 *
 * - 若已同步过动态列表（`dynamicExclusiveModels !== undefined`），以动态列表为准；
 * - 若尚未同步（`dynamicExclusiveModels === undefined`），使用 {@link PRO_ONLY_FALLBACK_MODELS} 冷启动兜底。
 */
export function isExclusiveProModel(
  model: string,
  dynamicExclusiveModels?: Iterable<string>,
): boolean {
  const norm = normalizeModelForTierCheck(model)
  if (norm === '') return false
  if (dynamicExclusiveModels !== undefined) {
    for (const item of dynamicExclusiveModels) {
      if (normalizeModelForTierCheck(item) === norm) return true
    }
    return false
  }
  return PRO_ONLY_FALLBACK_MODELS.has(norm)
}

/**
 * 按付费档位对健康候选集做事前过滤，严格满足三条安全不变式：
 *
 * 1. `isPaid === undefined`（未观测过付费状态）一律放行；
 * 2. 若过滤后无候选（即全部健康候选都是 `isPaid === false`），兜底原样放行（宁撞一次 11158 也不空池报错）；
 * 3. 既有会话粘性绑定（`preferredUid`）绝不硬拦，靠 11158 模型冷却自然触发换号。
 */
export function filterCandidatesByPaidTier<T extends { uid: string; isPaid?: boolean }>(
  candidates: readonly T[],
  options: { requiresPaid?: boolean; preferredUid?: string },
): { pool: T[]; skippedFree: number; fellBackToFree: boolean } {
  if (options.requiresPaid !== true || candidates.length === 0) {
    return { pool: [...candidates], skippedFree: 0, fellBackToFree: false }
  }
  const preferredUid = options.preferredUid ?? ''
  const paidOrUnknown: T[] = []
  let skippedFree = 0

  for (const item of candidates) {
    // 不变式 ③：既有会话粘性目标不硬拦；不变式 ①：isPaid === undefined 一律放行
    if (item.isPaid === false && (preferredUid === '' || item.uid !== preferredUid)) {
      skippedFree += 1
      continue
    }
    paidOrUnknown.push(item)
  }

  // 不变式 ②：全部候选都是已确认免费号时，兜底全部放行
  if (paidOrUnknown.length === 0) {
    return { pool: [...candidates], skippedFree: 0, fellBackToFree: true }
  }
  return { pool: paidOrUnknown, skippedFree, fellBackToFree: false }
}

// ═══════════════════════════════════════════════════════════════════════════
// `11140` 区域限制波次闸门（随池规模动态阈值 + 指数退避 + 平静期清零）
// ═══════════════════════════════════════════════════════════════════════════

/** `11140` 波次观测时间窗（15 分钟）。 */
export const RESTRICTION_WAVE_WINDOW_MS = 15 * 60 * 1000
/** 小池/未知规模的波次最小触发阈值（至少 2 个不同账号）。 */
export const RESTRICTION_WAVE_THRESHOLD = 2
/** 大号池动态缩放分母：按有效池规模的 `1 / 10`（10%）计算触发阈值。 */
export const RESTRICTION_WAVE_DIV = 10
/** 首次触发波次暂停的基础时长（30 秒，连发波次按 2x 退避）。 */
export const RESTRICTION_HOLD_BASE_MS = 30 * 1000
/** 动态退避单次暂停上限（10 分钟，参考 `7dcae8e`）。 */
export const RESTRICTION_HOLD_MAX_MS = 10 * 60 * 1000
/** 区域限制历史兼容硬上限常量（30 分钟）。 */
export const RESTRICTION_POOL_HOLD_MS = 30 * 60 * 1000
/** 平静期时长（30 分钟内未再次触发波次，连发退避档位 `streak` 归零，参考 `de24d38`）。 */
export const RESTRICTION_CALM_RESET_MS = 30 * 60 * 1000

export interface RestrictionGateState {
  until: number
  hits: Record<string, number>
  /** 连续触发波次数（用于指数退避，平静期过后清零）。 */
  streak: number
  /** 最近一次触发整池暂停的时刻（epoch ms）。 */
  lastTriggeredAt: number
}

/**
 * 计算触发 `11140` 区域波次暂停所需的不同账号数阈值。
 *
 * 规则：`max(minThreshold, floor(poolScale / div))`（`poolScale <= 0` 或非有限数时回落 `minThreshold = 2`）。
 * 例如 340 号池需 `34` 个不同账号在窗口内命中才触发暂停，避免 2 个偶发受限号把整池封停。
 */
export function restrictionThreshold(
  poolScale: number,
  div: number = RESTRICTION_WAVE_DIV,
  minThreshold: number = RESTRICTION_WAVE_THRESHOLD,
): number {
  const safeMin = Math.max(1, Math.trunc(minThreshold))
  const safeDiv = div > 0 && Number.isFinite(div) ? Math.trunc(div) : RESTRICTION_WAVE_DIV
  if (!Number.isFinite(poolScale) || poolScale <= 0) return safeMin
  const scaled = Math.floor(poolScale / safeDiv)
  return scaled > safeMin ? scaled : safeMin
}

/** 计算第 `streak`（>=1）次波次触发的暂停时长：`min(HOLD_MAX, HOLD_BASE * 2^(streak - 1))`。 */
export function restrictionHoldDurationMs(streak: number): number {
  const exp = Math.max(0, Math.min(16, Math.trunc(streak) - 1))
  const hold = RESTRICTION_HOLD_BASE_MS * 2 ** exp
  return Math.min(RESTRICTION_HOLD_MAX_MS, RESTRICTION_POOL_HOLD_MS, hold)
}

/** 归一持久化的 `restrictionGate` 记录，并在平静期过后自动清零过期的 `hits` 与 `streak`。 */
export function normalizeRestrictionGate(raw: unknown, now?: number): RestrictionGateState {
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const until = typeof o.until === 'number' && Number.isFinite(o.until) ? o.until : 0
  const hits: Record<string, number> = {}
  if (o.hits !== null && typeof o.hits === 'object' && !Array.isArray(o.hits)) {
    for (const [k, v] of Object.entries(o.hits as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (now === undefined || now - v <= RESTRICTION_WAVE_WINDOW_MS) {
          hits[k] = v
        }
      }
    }
  }
  let streak =
    typeof o.streak === 'number' && Number.isFinite(o.streak) && o.streak > 0 ? Math.trunc(o.streak) : 0
  let lastTriggeredAt =
    typeof o.lastTriggeredAt === 'number' && Number.isFinite(o.lastTriggeredAt) && o.lastTriggeredAt > 0
      ? o.lastTriggeredAt
      : 0

  // 平静期清零：已不在暂停期内，且距上次触发已满 RESTRICTION_CALM_RESET_MS（30 分钟）
  if (
    now !== undefined &&
    until <= now &&
    lastTriggeredAt > 0 &&
    now - lastTriggeredAt >= RESTRICTION_CALM_RESET_MS
  ) {
    streak = 0
    lastTriggeredAt = 0
  }

  return { until, hits, streak, lastTriggeredAt }
}

/**
 * 推进一次 `11140` 命中状态机（纯函数，供 `AccountPoolDO.noteRestriction` 与单测共用）。
 */
export function stepRestrictionGate(
  prev: RestrictionGateState,
  uid: string,
  now: number,
  poolScale: number,
): {
  next: RestrictionGateState
  active: boolean
  justTriggered: boolean
  threshold: number
  holdMs: number
} {
  const gate = normalizeRestrictionGate(prev, now)
  const threshold = restrictionThreshold(poolScale)

  if (gate.until > now) {
    return {
      next: gate,
      active: true,
      justTriggered: false,
      threshold,
      holdMs: gate.until - now,
    }
  }

  gate.hits[uid] = now

  if (Object.keys(gate.hits).length >= threshold) {
    const nextStreak = gate.streak + 1
    const holdMs = restrictionHoldDurationMs(nextStreak)
    const next: RestrictionGateState = {
      until: now + holdMs,
      hits: {},
      streak: nextStreak,
      lastTriggeredAt: now,
    }
    return {
      next,
      active: true,
      justTriggered: true,
      threshold,
      holdMs,
    }
  }

  return {
    next: gate,
    active: false,
    justTriggered: false,
    threshold,
    holdMs: 0,
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// `12153` 短窗连续多号会话吊销止损熔断门（按 provider 隔离，保护剩余健康号）
// ═══════════════════════════════════════════════════════════════════════════

/** `12153` 止损熔断观测滑动窗口（5 分钟）。 */
export const SESSION_DEAD_CIRCUIT_WINDOW_MS = 5 * 60_000
/** 窗口内触发止损熔断所需的不同健康账号数（2 个）。 */
export const SESSION_DEAD_CIRCUIT_THRESHOLD = 2
/** 止损熔断暂停派发时长（2 分钟，激活期内不续期）。 */
export const SESSION_DEAD_CIRCUIT_HOLD_MS = 2 * 60_000

export interface SessionDeadCircuitEntry {
  until: number
  hits: Record<string, number>
  lastTriggeredAt: number
}

export type SessionDeadCircuitMap = Record<string, SessionDeadCircuitEntry>

/** 归一单个 provider 的 `12153` 熔断条目，按 `now` 自动剔除窗外 `hits`。 */
export function normalizeSessionDeadCircuitEntry(raw: unknown, now?: number): SessionDeadCircuitEntry {
  const o = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const until = typeof o.until === 'number' && Number.isFinite(o.until) && o.until > 0 ? o.until : 0
  const lastTriggeredAt =
    typeof o.lastTriggeredAt === 'number' && Number.isFinite(o.lastTriggeredAt) && o.lastTriggeredAt > 0
      ? o.lastTriggeredAt
      : 0
  const hits: Record<string, number> = {}
  if (o.hits !== null && typeof o.hits === 'object' && !Array.isArray(o.hits)) {
    for (const [k, v] of Object.entries(o.hits as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        if (now === undefined || now - v <= SESSION_DEAD_CIRCUIT_WINDOW_MS) {
          hits[k] = v
        }
      }
    }
  }
  return { until, hits, lastTriggeredAt }
}

/** 归一整个 `sessionDeadCircuit` 映射表。 */
export function normalizeSessionDeadCircuitMap(raw: unknown, now?: number): SessionDeadCircuitMap {
  const out: SessionDeadCircuitMap = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim().toLowerCase()
    if (cleanKey === '') continue
    out[cleanKey] = normalizeSessionDeadCircuitEntry(val, now)
  }
  return out
}

/**
 * 推进一次指定 provider 的 `12153` 吊销止损熔断状态机（纯函数）。
 *
 * - 激活期内（`gate.until > now`）：不续期、不新增 `hits`；
 * - 5 分钟窗内累计 2 个不同健康账号触发 → 激活 2 分钟止损熔断并清空 `hits`。
 */
export function stepSessionDeadCircuit(
  prev: SessionDeadCircuitEntry | undefined,
  uid: string,
  now: number,
): {
  next: SessionDeadCircuitEntry
  active: boolean
  justTriggered: boolean
  retryAfterSec: number
  recentUids: number
} {
  const gate = normalizeSessionDeadCircuitEntry(prev, now)
  if (gate.until > now) {
    return {
      next: gate,
      active: true,
      justTriggered: false,
      retryAfterSec: Math.max(1, Math.ceil((gate.until - now) / 1000)),
      recentUids: Object.keys(gate.hits).length,
    }
  }

  gate.hits[uid] = now
  const recentUids = Object.keys(gate.hits).length
  if (recentUids >= SESSION_DEAD_CIRCUIT_THRESHOLD) {
    const next: SessionDeadCircuitEntry = {
      until: now + SESSION_DEAD_CIRCUIT_HOLD_MS,
      hits: {},
      lastTriggeredAt: now,
    }
    return {
      next,
      active: true,
      justTriggered: true,
      retryAfterSec: Math.ceil(SESSION_DEAD_CIRCUIT_HOLD_MS / 1000),
      recentUids: 0,
    }
  }

  return {
    next: gate,
    active: false,
    justTriggered: false,
    retryAfterSec: 0,
    recentUids,
  }
}
