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
  disabled: boolean
  reason: string
  credits: number
  creditsExpiring?: number
  creditsEarliestExpiry?: number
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
}
