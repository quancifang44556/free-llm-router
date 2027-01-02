export type Realm = 'cn' | 'global'

export interface Provider {
  id: string
  name: string
  capabilities: {
    login: boolean
    listModels: boolean
    chat: boolean
    balance: boolean
    checkin: boolean
    checkinBlockedReason?: string
    loginBlockedReason?: string
    balanceBlockedReason?: string
  }
}

export interface Account {
  uid: string
  realm: Realm
  provider: string
  nickname: string
  /** 持久化备注（按分片+UID 独立保存，删号重登自动保留）。 */
  note?: string
  disabled: boolean
  reason: string
  credits: number
  creditsExpiring?: number
  creditsEarliestExpiry?: number
  /** 后端实时剔除但尚未刷新的已过期临时额度（> 0 时展示中性提示，不计入可用或临期）。 */
  expiredUnrefreshed?: number
  /** 有效未过期到期桶明细（供前端跨时钟边界实时对齐扣减）。 */
  expiryBuckets?: Array<{ expiry: number; amount: number }>
  /** 全量未过期限时包到期桶（8~366 天同样保留，供单号到期明细与过期日历使用）。 */
  timedBuckets?: Array<{ expiry: number; amount: number }>
  /** 余额展示与汇总口径单位（缺省按供应商推断，仅 credit 计入全局积分池总额）。 */
  balanceUnit?: BalanceUnit
  coolKind: string
  until: number
  successCount: number
  errTotal: number
  expiresAt: number | null
  lastSuccess: number
  lastErr: number
  fails: number
  breakerUntil: number
  /** 上游明确封号（11140）的解禁时刻；> now 表示「上游封号」而不是「模型限流」。 */
  restrictedUntil: number
  /** 降权（能发但慢/易失败）的解除时刻；后端 `healthy()` 把它当不可用。 */
  degradeUntil: number
  /** 凭据失效需重新登录（区别于手动停用 disabled；重登或导入凭据后自动清零）。 */
  needsRelogin?: boolean
  reloginReason?: string
  /** refresh token 明确被吊销/不可续期（后台保活跳过，需重新登录）。 */
  nonRenewable?: boolean
  refreshRevoked?: boolean
  lastAuthError?: string
  lastAuthErrorAt?: number
  /** accessToken 距离过期的剩余秒数（未提供过期时间时省略）。 */
  accessTokenLeftSeconds?: number
  isPaid?: boolean
  modelCooldowns: { model: string; until: number }[]
}

export interface PoolCounts {
  total: number
  healthy: number
  disabled: number
  cooling: number
  modelExempt: number
}

export interface UsageRow {
  count: number
  failed: number
  input: number
  cached?: number
  output: number
}

export interface DailyCreditsModelRow {
  model: string
  credits: number
  requests: number
  inputTokens: number
  outputTokens: number
}

export interface DailyCreditsAccountRow {
  uid: string
  credits: number
  requests: number
  inputTokens: number
  outputTokens: number
  snapshotBurned?: number
  snapshotGained?: number
  snapshotNetDelta?: number
}

export interface DailyCreditsAccountDelta {
  uid: string
  provider: string
  startCredits: number
  endCredits: number
  netDelta: number
  burned: number
  gained: number
  samples: number
}

export interface DailyCreditsSummary {
  ok: boolean
  realm: string
  date: string
  timezone: string
  since: number
  until: number
  deltas: {
    accounts: DailyCreditsAccountDelta[]
    totalBurned: number
    totalGained: number
    totalNetDelta: number
  }
  byModel: DailyCreditsModelRow[]
  byAccount: DailyCreditsAccountRow[]
  trend: Array<{ day: string; credits: number; requests: number }>
}

export type CreditsPeriodMode = 'day' | 'week' | 'month' | 'all'
export type CreditsWindowKind = 'rolling' | 'calendar'
export type BalanceUnit = 'credit' | 'token' | 'percent' | 'usd'

export interface CreditCrossRow {
  model: string
  uid: string
  provider: string
  credits: number
  creditRequests: number
  requests: number
  inputTokens: number
  cachedTokens?: number
  outputTokens: number
}

export interface CreditPeriodAccountDelta {
  uid: string
  provider: string
  unit: BalanceUnit
  startCredits: number
  endCredits: number
  burned: number
  gained: number
  expired: number
  netDelta: number
  samples: number
}

export interface CreditPeriodTrendPoint {
  bucket: string
  day: string
  credits: number
  snapshotBurned: number
  requests: number
  inputTokens: number
  outputTokens: number
}

export interface CreditsPeriodModelRow {
  model: string
  credits: number
  creditRequests: number
  requests: number
  inputTokens: number
  cachedTokens?: number
  outputTokens: number
}

export interface CreditsPeriodAccountRow {
  uid: string
  provider: string
  credits: number
  creditRequests: number
  requests: number
  inputTokens: number
  cachedTokens?: number
  outputTokens: number
}

export interface CreditsPeriodSummary {
  ok: boolean
  realm: string
  period: CreditsPeriodMode
  window: CreditsWindowKind
  anchor: string
  sinceDay: string | null
  untilDay: string
  timezone: 'UTC+8'
  since: number
  until: number
  rows: CreditCrossRow[]
  byModel: CreditsPeriodModelRow[]
  byAccount: CreditsPeriodAccountRow[]
  deltas: {
    accounts: CreditPeriodAccountDelta[]
    totalBurned: number
    totalGained: number
    totalExpired: number
    totalNetDelta: number
  }
  trendGranularity: 'hour' | 'day'
  trend: CreditPeriodTrendPoint[]
  activeDays: number
  earliestDay: string | null
}

export interface Usage {
  total: number
  ok: number
  failed: number
  inputTokens: number
  outputTokens: number
  avgMs: number
  byHour: (UsageRow & { hour: string })[]
  byDay: (UsageRow & { day: string })[]
  byModel: (UsageRow & { model: string })[]
  byAccount: (UsageRow & { uid: string })[]
  activeDays: number
  detailCount: number
  detailCapped: boolean
}

export interface ApiKeyLimits {
  maxRequests: number
  maxTokens: number
  windowHours: number
  models: string[]
  allowedIps: string[]
  expiresAt: number
}

export interface ApiKey {
  id: string
  name: string
  prefix: string
  createdAt: number
  lastUsedAt: number
  enabled: boolean
  limits: ApiKeyLimits
  usage: {
    requests: number
    inputTokens: number
    outputTokens: number
    rejected: number
    lastIp: string
    lastModel: string
  }
}

export interface LogEntry {
  id: string
  time: number
  type: string
  model?: string
  provider?: string
  uid?: string
  status?: number
  durationMs?: number
  tokens?: { input: number; output: number; total: number }
  /** 单笔请求上游回传的实际扣费积分（未回传时为空）。 */
  credit?: number
  /** 模型降级兜底时的原始请求模型 ID。 */
  fallbackFrom?: string
  stream?: boolean
  error?: string
}
/** 指定账号模式：only = 只用它（不可用就报错），prefer = 优先用它（不可用时自动换号）。 */
export type PinMode = 'only' | 'prefer'

export interface AccountPin {
  realm: Realm
  provider: string
  uid: string
  mode: PinMode
  nickname: string
  note?: string
}

export interface ExpiryScheduleAccount {
  uid: string
  provider: string
  realm: Realm
  nickname: string
  note?: string
  amount: number
}

export interface ExpiryScheduleDay {
  day: string
  daysLeft: number
  total: number
  accounts: ExpiryScheduleAccount[]
}

export interface ExpiryScheduleResponse {
  ok: boolean
  daysParam: '7' | '30' | 'all'
  realm: 'all' | Realm
  summary: {
    today: string
    totalTimed: number
    windowTotal: number
    within7d: number
    within30d: number
    bucketDays: number
    accountCount: number
  }
  days: ExpiryScheduleDay[]
}
