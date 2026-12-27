/**
 * 每日配额窗口预热（`window-warmup`）。
 *
 * ## 设计原则与安全红线
 *
 * 1. **严格默认关闭（Fail-Safe / opt-in）**：
 *    主动探针会真实消耗账号上游配额并增加风控暴露面，因此默认 `enabled: false` 且无任何目标；
 *    只有用户在面板显式开启 **并且** 配置了明确目标（目标供应商或带已知供应商前缀的模型）后，
 *    整点 Cron 才允许触发；任何默认配置下严禁发出任何上游请求。
 * 2. **适配 #7 账号健康与风控状态机**：
 *    严格跳过已停用（`disabled`）、待重登（`needsRelogin`）、凭据已吊销（`refreshRevoked`）、
 *    账号级冷却/熔断/降权/11140 受限（`healthy()`）、#7 续期退避（`refreshBackoffUntil`）、
 *    #7 签到风控安全拦截锁定（`checkinBlockedUntil`）、目标模型冷却中（`modelCooldowns`）的账号，
 *    以及处于分片级 WAF 封锁（`wafGateActive`）或 11140 波次暂停（`restrictionGateActive`）的池子。
 * 3. **按北京时间（UTC+8）自然日幂等去重**：
 *    同一自然日 `cstDay(now)` 内定时任务至多自动运行一次（`lastRunDay`），同时逐账号记录
 *    `lastWarmupDayByUid`；手动触发不篡改 `lastRunDay`，而已成功的账号在同日到点 Cron 时会自动幂等跳过。
 * 4. **极小探针 + 串行 + 明确单次超时 + 失败静默隔离**：
 *    向每个目标健康账号锁定 `X-FLR-Account` 发送 `max_tokens: 1` 非流式探针，串行执行遵守
 *    Cloudflare Workers 同时 6 出站连接上限；每次探针带明确 `AbortController` + 计时器超时，
 *    单号超时或失败如实记账并静默隔离，绝不阻断其余账号或其他定时任务。
 * 5. **100% 纯 Web Standard**：仅依赖标准 Web API，零 Node 专有运行时依赖。
 */

import type { Env } from '../env.js'
import { healthy, healthyForModel, isActive, type AccountState } from '../pool/state.js'
import { DEFAULT_PROVIDER, getBuiltinModels, providerIds } from '../providers/index.js'
import { cstDay } from '../upstream/travel.js'

export const DEFAULT_WARMUP_TIME = '08:00'
export const DEFAULT_WARMUP_MAX_ACCOUNTS = 10
export const DEFAULT_WARMUP_TIMEOUT_MS = 25_000
export const MIN_WARMUP_TIMEOUT_MS = 3_000
export const MAX_WARMUP_TIMEOUT_MS = 60_000
const MAX_WARMUP_UID_HISTORY = 200
const MAX_SUMMARY_RESULTS = 50
const UNSAFE_MODEL_RE = /[\x00-\x20\x7f<>"'`&\\]/

export interface WindowWarmupConfig {
  /** 是否启用每日 Cron 自动预热（严格默认 `false`）。 */
  enabled: boolean
  /** 北京时间触发时刻（`HH:MM`，Cron 按小时整点匹配，如 `"08:00"`）。 */
  scheduleTime: string
  /** 目标供应商白名单（必须显式配置，或通过 `model` 的 `provider/` 前缀隐式锁定单供应商）。 */
  providers: string[]
  /** 可选指定预热模型（裸名或 `provider/model`；留空按目标供应商自动选择轻量模型）。 */
  model: string
  /** 单次预热最多处理账号数（1–50，默认 10）。 */
  maxAccounts: number
  /** 单账号探针超时上限（毫秒，3000–60000，默认 25000）。 */
  timeoutMs: number
}

export interface WindowWarmupAccountResult {
  uid: string
  uidPrefix: string
  provider: string
  realm: string
  model: string
  ok: boolean
  status: number
  latencyMs: number
  timedOut?: boolean
  error?: string
}

export interface WindowWarmupRunSummary {
  at: number
  day: string
  trigger: 'cron' | 'manual'
  total: number
  succeeded: number
  failed: number
  skipped: number
  results: WindowWarmupAccountResult[]
}

export interface WindowWarmupState {
  lastRunDay: string
  lastRunAt: number
  lastTrigger?: 'cron' | 'manual'
  lastWarmupDayByUid: Record<string, string>
  lastSummary?: WindowWarmupRunSummary
}

export type WarmupIneligibleReason =
  | 'disabled'
  | 'needs_relogin'
  | 'refresh_revoked'
  | 'unhealthy_or_cooling'
  | 'refresh_backoff'
  | 'checkin_blocked'
  | 'model_cooldown'

export function defaultWindowWarmupConfig(): WindowWarmupConfig {
  return {
    enabled: false,
    scheduleTime: DEFAULT_WARMUP_TIME,
    providers: [],
    model: '',
    maxAccounts: DEFAULT_WARMUP_MAX_ACCOUNTS,
    timeoutMs: DEFAULT_WARMUP_TIMEOUT_MS,
  }
}

export function defaultWindowWarmupState(): WindowWarmupState {
  return {
    lastRunDay: '',
    lastRunAt: 0,
    lastWarmupDayByUid: {},
  }
}

/** 规范化 `HH:MM`（兼容单数字小时如 `8:00` 或纯数字小时 `"8"`）。 */
export function normalizeWarmupTime(raw: unknown, fallback = DEFAULT_WARMUP_TIME): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  const m = /^(\d{1,2})(?::(\d{1,2}))?$/.exec(trimmed)
  if (m === null) return fallback
  const h = Number(m[1])
  const min = m[2] !== undefined ? Number(m[2]) : 0
  if (!Number.isInteger(h) || h < 0 || h > 23) return fallback
  if (!Number.isInteger(min) || min < 0 || min > 59) return fallback
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

/** 提取预热时间的小时（0–23，UTC+8）。 */
export function parseWarmupHourUtc8(scheduleTime: string): number {
  const norm = normalizeWarmupTime(scheduleTime)
  return Number(norm.slice(0, 2))
}

/** 计算 UTC+8 小时（0–23）。 */
export function hourUtc8Of(now: number): number {
  return Math.floor((now + 8 * 3_600_000) / 3_600_000) % 24
}

function clampTimeoutMs(raw: unknown, fallback = DEFAULT_WARMUP_TIMEOUT_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(MAX_WARMUP_TIMEOUT_MS, Math.max(MIN_WARMUP_TIMEOUT_MS, Math.round(raw)))
}

/** 清洗每日预热配置（纯函数）。 */
export function sanitizeWindowWarmupConfig(
  raw: unknown,
  fallback?: WindowWarmupConfig,
): WindowWarmupConfig {
  const base = fallback ?? defaultWindowWarmupConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base, providers: [...base.providers] }
  }
  const obj = raw as Record<string, unknown>
  const known = new Set(providerIds().map((p) => p.toLowerCase()))

  let providers = [...base.providers]
  if (Array.isArray(obj.providers)) {
    const seen = new Set<string>()
    providers = []
    for (const item of obj.providers) {
      if (typeof item !== 'string') continue
      const p = item.trim().toLowerCase()
      if (p === '' || !known.has(p) || seen.has(p)) continue
      seen.add(p)
      providers.push(p)
    }
  } else if (typeof obj.providers === 'string') {
    const seen = new Set<string>()
    providers = []
    for (const part of obj.providers.split(/[,，\s]+/)) {
      const p = part.trim().toLowerCase()
      if (p === '' || !known.has(p) || seen.has(p)) continue
      seen.add(p)
      providers.push(p)
    }
  }

  let model = base.model
  if (typeof obj.model === 'string') {
    const m = obj.model.trim()
    model = m.length <= 160 && !UNSAFE_MODEL_RE.test(m) ? m : ''
  }

  let maxAccounts = base.maxAccounts
  if (typeof obj.maxAccounts === 'number' && Number.isFinite(obj.maxAccounts)) {
    maxAccounts = Math.min(50, Math.max(1, Math.round(obj.maxAccounts)))
  }

  const timeoutMs = 'timeoutMs' in obj ? clampTimeoutMs(obj.timeoutMs, base.timeoutMs) : clampTimeoutMs(base.timeoutMs)

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    scheduleTime: 'scheduleTime' in obj ? normalizeWarmupTime(obj.scheduleTime, base.scheduleTime) : base.scheduleTime,
    providers,
    model,
    maxAccounts,
    timeoutMs,
  }
}

function sanitizeSummary(raw: unknown): WindowWarmupRunSummary | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const trigger = o.trigger === 'cron' || o.trigger === 'manual' ? o.trigger : undefined
  const day = typeof o.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.day) ? o.day : undefined
  if (trigger === undefined || day === undefined) return undefined
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0)
  const rawResults = Array.isArray(o.results) ? o.results.slice(0, MAX_SUMMARY_RESULTS) : []
  const results: WindowWarmupAccountResult[] = []
  for (const item of rawResults) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const r = item as Record<string, unknown>
    if (typeof r.uid !== 'string' || r.uid === '') continue
    results.push({
      uid: r.uid,
      uidPrefix: typeof r.uidPrefix === 'string' && r.uidPrefix !== '' ? r.uidPrefix : r.uid.slice(0, 8),
      provider: typeof r.provider === 'string' && r.provider !== '' ? r.provider : DEFAULT_PROVIDER,
      realm: typeof r.realm === 'string' && r.realm !== '' ? r.realm : 'cn',
      model: typeof r.model === 'string' ? r.model : '',
      ok: r.ok === true,
      status: num(r.status),
      latencyMs: num(r.latencyMs),
      ...(r.timedOut === true ? { timedOut: true } : {}),
      ...(typeof r.error === 'string' && r.error !== '' ? { error: r.error.slice(0, 180) } : {}),
    })
  }
  return {
    at: num(o.at),
    day,
    trigger,
    total: num(o.total),
    succeeded: num(o.succeeded),
    failed: num(o.failed),
    skipped: num(o.skipped),
    results,
  }
}

/** 清洗持久化的预热状态（纯函数）。 */
export function sanitizeWindowWarmupState(raw: unknown): WindowWarmupState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultWindowWarmupState()
  }
  const obj = raw as Record<string, unknown>
  const byUid: Record<string, string> = {}
  if (obj.lastWarmupDayByUid !== null && typeof obj.lastWarmupDayByUid === 'object' && !Array.isArray(obj.lastWarmupDayByUid)) {
    for (const [k, v] of Object.entries(obj.lastWarmupDayByUid as Record<string, unknown>)) {
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
        byUid[k] = v
      }
    }
  }
  const summary = sanitizeSummary(obj.lastSummary)
  return {
    lastRunDay: typeof obj.lastRunDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.lastRunDay) ? obj.lastRunDay : '',
    lastRunAt: typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt) && obj.lastRunAt >= 0 ? obj.lastRunAt : 0,
    ...(obj.lastTrigger === 'cron' || obj.lastTrigger === 'manual' ? { lastTrigger: obj.lastTrigger } : {}),
    lastWarmupDayByUid: byUid,
    ...(summary !== undefined ? { lastSummary: summary } : {}),
  }
}

/**
 * 解析本次预热的目标供应商集合（纯函数）。
 *
 * Fail-Safe 规则：
 * - 优先使用显式配置的合法 `providers`；
 * - 若未显式配置供应商，但 `model` 带已知供应商前缀（如 `buddy/deepseek-v4.1-flash`），则自动锁定该供应商；
 * - 若两者皆未指定明确供应商，返回空集合 —— 调用方据此拒绝自动或盲目全池发探针。
 */
export function resolveWarmupProviderFilter(
  providers: readonly string[],
  model: string,
): Set<string> {
  const known = new Set(providerIds().map((p) => p.toLowerCase()))
  const filter = new Set<string>()
  for (const raw of providers) {
    const p = raw.trim().toLowerCase()
    if (p !== '' && known.has(p)) filter.add(p)
  }
  if (filter.size === 0) {
    const cleanModel = model.trim()
    const slash = cleanModel.indexOf('/')
    if (slash > 0) {
      const prefix = cleanModel.slice(0, slash).trim().toLowerCase()
      if (known.has(prefix)) filter.add(prefix)
    }
  }
  return filter
}

/** 是否已配置明确预热目标（未配置时严格不触发主动探针）。 */
export function hasWarmupTarget(config: Pick<WindowWarmupConfig, 'providers' | 'model'>): boolean {
  return resolveWarmupProviderFilter(config.providers, config.model).size > 0
}

/** 判断在当前时间点是否应当触发每日定时预热（纯函数，含默认关闭、目标检查与按日幂等去重）。 */
export function shouldRunScheduledWarmup(
  config: WindowWarmupConfig,
  state: WindowWarmupState,
  now: number,
): boolean {
  if (!config.enabled) return false
  if (!hasWarmupTarget(config)) return false
  const targetHour = parseWarmupHourUtc8(config.scheduleTime)
  if (hourUtc8Of(now) !== targetHour) return false
  const today = cstDay(now)
  if (state.lastRunDay === today) return false
  return true
}

/** 为指定供应商挑选极简预热模型（确保返回标准 `provider/<model>`，绝不产生重复前缀）。 */
export function pickWarmupModelForProvider(providerId: string, configuredModel: string): string {
  const known = new Set(providerIds().map((p) => p.toLowerCase()))
  const pidLower = providerId.toLowerCase()
  const clean = configuredModel.trim()

  if (clean !== '') {
    const slash = clean.indexOf('/')
    if (slash > 0) {
      const prefix = clean.slice(0, slash).trim().toLowerCase()
      const rest = clean.slice(slash + 1).trim()
      // 仅当第一段确实是已知供应商前缀时才剥离重写，避免误截如 `cline-free/minimax-m3.1-flash`
      if ((prefix === pidLower || known.has(prefix)) && rest !== '') {
        return `${providerId}/${rest}`
      }
    }
    return `${providerId}/${clean}`
  }

  const builtins = getBuiltinModels().filter((m) => m.provider.toLowerCase() === pidLower)
  if (builtins.length > 0) {
    const light =
      builtins.find((m) => /flash|mini|lite|free|haiku|turbo/i.test(m.id)) ??
      builtins.find((m) => m.isFree) ??
      builtins[0]!
    // 内置模型 id 本身已带 `${providerId}/` 前缀时直接复用，防止拼出 `buddy/buddy/...`
    if (light.id.toLowerCase().startsWith(`${pidLower}/`)) {
      return `${providerId}/${light.id.slice(pidLower.length + 1)}`
    }
    return `${providerId}/${light.id}`
  }
  if (pidLower === 'buddy' || pidLower === 'workbuddy') {
    return `${providerId}/deepseek-v4.1-flash`
  }
  return `${providerId}/auto`
}

/** 剥离模型名开头的当前供应商前缀，用于匹配 `modelCooldowns` 中的裸模型键。 */
function bareModelOf(fullModel: string, providerId: string): string {
  const prefix = `${providerId.toLowerCase()}/`
  if (fullModel.toLowerCase().startsWith(prefix)) {
    return fullModel.slice(prefix.length)
  }
  return fullModel
}

/**
 * 判断单个账号当前是否允许发起主动预热探针（纯函数）。
 *
 * 严格适配 #7 强化后的账号状态机：
 * - 跳过已停用（`disabled`）、待重登（`needsRelogin`）、refreshToken 已吊销（`refreshRevoked`）；
 * - 跳过账号级冷却（`until`）、熔断（`breakerUntil`）、降权（`degradeUntil`）、11140 账号限制（`restrictedUntil`）；
 * - 跳过 #7 续期退避窗内（`refreshBackoffUntil`）与签到风控拦截锁定中（`checkinBlockedUntil`）的账号；
 * - 若传入本次目标模型，跳过该模型正在 6004/11102 模型级冷却中的账号。
 */
export function isAccountEligibleForWarmup(
  acc: AccountState,
  now: number,
  warmupModel?: string,
): { eligible: boolean; reason?: WarmupIneligibleReason } {
  if (acc.disabled) return { eligible: false, reason: 'disabled' }
  if (acc.needsRelogin === true) return { eligible: false, reason: 'needs_relogin' }
  if (acc.refreshRevoked === true) return { eligible: false, reason: 'refresh_revoked' }
  if (!healthy(acc, now)) return { eligible: false, reason: 'unhealthy_or_cooling' }
  if (typeof acc.refreshBackoffUntil === 'number' && isActive(acc.refreshBackoffUntil, now)) {
    return { eligible: false, reason: 'refresh_backoff' }
  }
  if (typeof acc.checkinBlockedUntil === 'number' && isActive(acc.checkinBlockedUntil, now)) {
    return { eligible: false, reason: 'checkin_blocked' }
  }
  if (warmupModel !== undefined && warmupModel !== '') {
    const providerId = acc.provider ?? DEFAULT_PROVIDER
    const bare = bareModelOf(warmupModel, providerId)
    if (!healthyForModel(acc, now, bare) || !healthyForModel(acc, now, warmupModel)) {
      return { eligible: false, reason: 'model_cooldown' }
    }
  }
  return { eligible: true }
}

export type WarmupChatInvoker = (
  request: Request,
  env: Env,
  realm: string,
  ctx?: ExecutionContext,
) => Promise<{ response: Response }>

/**
 * 执行一次配额窗口预热（供整点 Cron 与手动管理接口共用）。
 *
 * - 未配置任何目标供应商（且模型无已知供应商前缀）时严格返回 0 探测（Fail-Safe）；
 * - 跳过分片级 WAF / 11140 波次暂停门禁，以及一切停用/待重登/冷却/#7 退避/风控锁定账号；
 * - 逐账号串行发送锁定 `X-FLR-Account` 的 `max_tokens: 1` 非流式探针（遵守 Workers 6 连接红线）；
 * - 每次探针带明确超时与失败静默隔离，单号超时或异常绝不中断其余账号。
 */
export async function executeWindowWarmup(input: {
  env: Env
  config: WindowWarmupConfig
  state: WindowWarmupState
  now: number
  trigger: 'cron' | 'manual'
  force?: boolean
  overrideProviders?: readonly string[]
  overrideModel?: string
  timeoutMs?: number
  invokeChat: WarmupChatInvoker
  ctx?: ExecutionContext
}): Promise<{ state: WindowWarmupState; summary: WindowWarmupRunSummary }> {
  const { env, config, state, now, trigger, invokeChat, ctx } = input
  const force = input.force === true
  const today = cstDay(now)

  const effectiveModel = (input.overrideModel ?? config.model).trim()
  const providerFilter = resolveWarmupProviderFilter(
    input.overrideProviders ?? config.providers,
    effectiveModel,
  )

  // Fail-Safe 终极守卫：无明确目标绝不盲扫全池，也不篡改定时去重日期
  if (providerFilter.size === 0) {
    const emptySummary: WindowWarmupRunSummary = {
      at: now,
      day: today,
      trigger,
      total: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      results: [],
    }
    return { state, summary: emptySummary }
  }

  const probeTimeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.min(MAX_WARMUP_TIMEOUT_MS, Math.max(10, Math.round(input.timeoutMs)))
      : clampTimeoutMs(config.timeoutMs)

  // 读取用户关闭的供应商
  const disabledProviders = new Set<string>()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    for (const id of (await cnPool.getProviderSettings()).disabled) {
      disabledProviders.add(id.toLowerCase())
    }
  } catch {
    // 读取失败按全启用处理
  }

  const targets: Array<{ acc: AccountState; providerId: string; model: string }> = []
  let skipped = 0

  for (const realm of ['cn', 'global'] as const) {
    try {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const accounts = await pool.listAccounts(realm, now)

      // 筛选归属于本次目标且未关闭供应商的账号
      const matched: AccountState[] = []
      for (const acc of accounts) {
        const pid = (acc.provider ?? DEFAULT_PROVIDER).toLowerCase()
        if (disabledProviders.has(pid)) continue
        if (!providerFilter.has(pid)) continue
        matched.push(acc)
      }
      if (matched.length === 0) continue

      // 分片级风控门禁（出口 IP WAF 封锁 / 11140 账号级限制波次暂停）：触发期间整片静默跳过
      let gateBlocked = false
      try {
        const [wafActive, restrictionActive] = await Promise.all([
          typeof pool.wafGateActive === 'function' ? pool.wafGateActive(now) : Promise.resolve(false),
          typeof pool.restrictionGateActive === 'function' ? pool.restrictionGateActive(now) : Promise.resolve(false),
        ])
        gateBlocked = wafActive === true || restrictionActive === true
      } catch {
        // 读门禁失败不阻断单号检查
      }
      if (gateBlocked) {
        skipped += matched.length
        continue
      }

      for (const acc of matched) {
        const providerId = acc.provider ?? DEFAULT_PROVIDER
        const model = pickWarmupModelForProvider(providerId, effectiveModel)
        const check = isAccountEligibleForWarmup(acc, now, model)
        if (!check.eligible) {
          skipped += 1
          continue
        }
        targets.push({ acc, providerId, model })
      }
    } catch {
      // 单分片读取异常不阻塞另一分片
    }
  }

  const nextByUid: Record<string, string> = { ...state.lastWarmupDayByUid }
  const results: WindowWarmupAccountResult[] = []
  let succeeded = 0
  let failed = 0

  for (const { acc, providerId, model } of targets) {
    if (results.length >= config.maxAccounts) {
      skipped += 1
      continue
    }
    if (!force && nextByUid[acc.uid] === today) {
      skipped += 1
      continue
    }

    const t0 = Date.now()
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        const err = new Error(`预热探针超时（>${probeTimeoutMs}ms）`)
        controller.abort(err)
        reject(err)
      }, probeTimeoutMs)
    })

    try {
      const probeReq = new Request('https://internal/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-flr-account': acc.uid,
          ...(env.API_KEY ? { authorization: `Bearer ${env.API_KEY}` } : {}),
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
          stream: false,
        }),
      })

      const probeTask = (async () => {
        const { response } = await invokeChat(probeReq, env, acc.realm, ctx)
        if (response.ok) {
          // 显式取消响应流以尽早归还底层出站连接，避免触碰 Workers 6 连接上限
          await response.body?.cancel().catch(() => {})
          return { ok: true as const, status: response.status, error: '' }
        }
        const errText = (await response.text().catch(() => '')).slice(0, 180)
        return {
          ok: false as const,
          status: response.status,
          error: errText || `HTTP ${response.status}`,
        }
      })()
      // 防止超时先结算后原任务延迟 reject 产生未捕获拒绝
      probeTask.catch(() => {})

      const outcome = await Promise.race([probeTask, timeoutPromise])
      const latencyMs = Math.max(0, Date.now() - t0)
      if (outcome.ok) {
        succeeded += 1
        nextByUid[acc.uid] = today
        results.push({
          uid: acc.uid,
          uidPrefix: acc.uid.slice(0, 8),
          provider: providerId,
          realm: acc.realm,
          model,
          ok: true,
          status: outcome.status,
          latencyMs,
        })
      } else {
        failed += 1
        results.push({
          uid: acc.uid,
          uidPrefix: acc.uid.slice(0, 8),
          provider: providerId,
          realm: acc.realm,
          model,
          ok: false,
          status: outcome.status,
          latencyMs,
          error: outcome.error,
        })
      }
    } catch (err) {
      failed += 1
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 180)
      const isTimeoutErr = timedOut || /timeout|timed out|abort/i.test(errMsg)
      results.push({
        uid: acc.uid,
        uidPrefix: acc.uid.slice(0, 8),
        provider: providerId,
        realm: acc.realm,
        model,
        ok: false,
        status: 0,
        latencyMs: Math.max(0, Date.now() - t0),
        ...(isTimeoutErr ? { timedOut: true } : {}),
        error: errMsg || (isTimeoutErr ? `预热探针超时（>${probeTimeoutMs}ms）` : '预热探针异常'),
      })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  // 控制 uid 去重表体积上限（按日期降序保留当日与最新条目）
  const entries = Object.entries(nextByUid)
  if (entries.length > MAX_WARMUP_UID_HISTORY) {
    entries.sort((a, b) => b[1].localeCompare(a[1]))
    for (const [k] of entries.slice(MAX_WARMUP_UID_HISTORY)) {
      delete nextByUid[k]
    }
  }

  const summary: WindowWarmupRunSummary = {
    at: now,
    day: today,
    trigger,
    total: results.length,
    succeeded,
    failed,
    skipped,
    results,
  }

  // 手动触发不篡改 Cron 的 `lastRunDay`，已成功账号已通过 `lastWarmupDayByUid` 幂等去重
  const nextState: WindowWarmupState = {
    lastRunDay: trigger === 'cron' ? today : state.lastRunDay,
    lastRunAt: now,
    lastTrigger: trigger,
    lastWarmupDayByUid: nextByUid,
    lastSummary: summary,
  }

  return { state: nextState, summary }
}
