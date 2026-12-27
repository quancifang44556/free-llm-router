/**
 * 每日配额窗口预热（`window-warmup`）。
 *
 * ## 目标与纪律
 *
 * 1. **默认关闭（opt-in）**：`enabled: false` 时 Cron 完全跳过，零上游请求；
 * 2. **按北京时间（UTC+8）小时整点触发 + 按日幂等去重**：同一自然日 `cstDay(now)`
 *    内至多自动触发一次（各账号亦独立记账 `lastWarmupDayByUid`），防止重复消耗；
 * 3. **极小探针激活 5 小时滚动窗口**：向每个目标健康账号精准锁定 `X-FLR-Account`
 *    发送 `max_tokens: 1` 的极简非流式请求，串行执行遵守 Workers 同时 6 连接红线；
 * 4. **手动立即预热**：提供手动触发入口（默认 `force: true`），单号失败不中断其余账号。
 */

import type { Env } from '../env.js'
import { healthy, type AccountState } from '../pool/state.js'
import { DEFAULT_PROVIDER, getBuiltinModels, providerIds } from '../providers/index.js'
import { cstDay } from '../upstream/travel.js'

export const DEFAULT_WARMUP_TIME = '08:00'
export const DEFAULT_WARMUP_MAX_ACCOUNTS = 10
const MAX_WARMUP_UID_HISTORY = 200
const UNSAFE_MODEL_RE = /[\x00-\x20\x7f<>"'`&\\]/

export interface WindowWarmupConfig {
  /** 是否启用每日 Cron 自动预热（默认 `false`）。 */
  enabled: boolean
  /** 北京时间触发时刻（`HH:MM`，Cron 按小时整点匹配，如 `"08:00"`）。 */
  scheduleTime: string
  /** 限定目标供应商列表（空数组表示按模型前缀或全部健康账号）。 */
  providers: string[]
  /** 可选指定预热模型（裸名或 `provider/model`；留空按各供应商默认轻量模型自动选）。 */
  model: string
  /** 单次预热最多处理账号数（1–50，默认 10）。 */
  maxAccounts: number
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

export function defaultWindowWarmupConfig(): WindowWarmupConfig {
  return {
    enabled: false,
    scheduleTime: DEFAULT_WARMUP_TIME,
    providers: [],
    model: '',
    maxAccounts: DEFAULT_WARMUP_MAX_ACCOUNTS,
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

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    scheduleTime: 'scheduleTime' in obj ? normalizeWarmupTime(obj.scheduleTime, base.scheduleTime) : base.scheduleTime,
    providers,
    model,
    maxAccounts,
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
  const summary =
    obj.lastSummary !== null && typeof obj.lastSummary === 'object' && !Array.isArray(obj.lastSummary)
      ? (obj.lastSummary as WindowWarmupRunSummary)
      : undefined
  return {
    lastRunDay: typeof obj.lastRunDay === 'string' ? obj.lastRunDay : '',
    lastRunAt: typeof obj.lastRunAt === 'number' && Number.isFinite(obj.lastRunAt) ? obj.lastRunAt : 0,
    ...(obj.lastTrigger === 'cron' || obj.lastTrigger === 'manual' ? { lastTrigger: obj.lastTrigger } : {}),
    lastWarmupDayByUid: byUid,
    ...(summary !== undefined ? { lastSummary: summary } : {}),
  }
}

/** 判断在当前时间点是否应当触发每日定时预热（纯函数，含按日幂等去重）。 */
export function shouldRunScheduledWarmup(
  config: WindowWarmupConfig,
  state: WindowWarmupState,
  now: number,
): boolean {
  if (!config.enabled) return false
  const targetHour = parseWarmupHourUtc8(config.scheduleTime)
  if (hourUtc8Of(now) !== targetHour) return false
  const today = cstDay(now)
  if (state.lastRunDay === today) return false
  return true
}

/** 为指定供应商挑选极简预热模型（带 `provider/` 前缀）。 */
export function pickWarmupModelForProvider(providerId: string, configuredModel: string): string {
  const clean = configuredModel.trim()
  if (clean !== '') {
    const slash = clean.indexOf('/')
    if (slash > 0) {
      const prefix = clean.slice(0, slash).trim().toLowerCase()
      const rest = clean.slice(slash + 1).trim()
      if (prefix === providerId.toLowerCase()) return `${providerId}/${rest}`
      if (rest !== '') return `${providerId}/${rest}`
    }
    return `${providerId}/${clean}`
  }

  const builtins = getBuiltinModels().filter((m) => m.provider === providerId)
  if (builtins.length > 0) {
    const light = builtins.find((m) => /flash|mini|lite|free|haiku|turbo/i.test(m.id)) ?? builtins[0]!
    return `${providerId}/${light.id}`
  }
  if (providerId === 'buddy' || providerId === 'workbuddy') {
    return `${providerId}/deepseek-v4.1-flash`
  }
  return `${providerId}/auto`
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
 * - 逐账号串行发送极小 `max_tokens: 1` 非流式探针（遵守 Workers 同时 6 出站连接上限）；
 * - 带 `X-FLR-Account` 精确锁定目标账号，不串号、不触发多余换号；
 * - 单号失败如实记录，不中断其余账号。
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
  invokeChat: WarmupChatInvoker
  ctx?: ExecutionContext
}): Promise<{ state: WindowWarmupState; summary: WindowWarmupRunSummary }> {
  const { env, config, state, now, trigger, invokeChat, ctx } = input
  const force = input.force === true
  const today = cstDay(now)

  const effectiveModel = (input.overrideModel ?? config.model).trim()
  const knownProviders = new Set(providerIds().map((p) => p.toLowerCase()))
  let providerFilter = new Set<string>(
    (input.overrideProviders ?? config.providers)
      .map((p) => p.trim().toLowerCase())
      .filter((p) => p !== '' && knownProviders.has(p)),
  )

  // 若未显式配置供应商列表但指定了 `provider/model`，自动只针对该供应商
  if (providerFilter.size === 0 && effectiveModel.includes('/')) {
    const p = effectiveModel.slice(0, effectiveModel.indexOf('/')).trim().toLowerCase()
    if (knownProviders.has(p)) providerFilter = new Set([p])
  }

  // 读取用户关闭的供应商
  const disabledProviders = new Set<string>()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    for (const id of (await cnPool.getProviderSettings()).disabled) disabledProviders.add(id.toLowerCase())
  } catch {
    // 读取失败按全启用处理
  }

  const targets: AccountState[] = []
  for (const realm of ['cn', 'global'] as const) {
    try {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const accounts = await pool.listAccounts(realm, now)
      for (const acc of accounts) {
        if (!healthy(acc, now)) continue
        const pid = (acc.provider ?? DEFAULT_PROVIDER).toLowerCase()
        if (disabledProviders.has(pid)) continue
        if (providerFilter.size > 0 && !providerFilter.has(pid)) continue
        targets.push(acc)
      }
    } catch {
      // 单分片读取异常不阻塞另一分片
    }
  }

  const nextByUid: Record<string, string> = { ...state.lastWarmupDayByUid }
  const results: WindowWarmupAccountResult[] = []
  let succeeded = 0
  let failed = 0
  let skipped = 0

  for (const acc of targets) {
    if (results.length >= config.maxAccounts) {
      skipped += 1
      continue
    }
    if (!force && nextByUid[acc.uid] === today) {
      skipped += 1
      continue
    }

    const providerId = acc.provider ?? DEFAULT_PROVIDER
    const model = pickWarmupModelForProvider(providerId, effectiveModel)
    const t0 = Date.now()

    try {
      const probeReq = new Request('https://internal/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-flr-account': acc.uid,
          ...(env.API_KEY ? { authorization: `Bearer ${env.API_KEY}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
          stream: false,
        }),
      })
      const { response } = await invokeChat(probeReq, env, acc.realm, ctx)
      const latencyMs = Math.max(0, Date.now() - t0)
      if (response.ok) {
        succeeded += 1
        nextByUid[acc.uid] = today
        results.push({
          uid: acc.uid,
          uidPrefix: acc.uid.slice(0, 8),
          provider: providerId,
          realm: acc.realm,
          model,
          ok: true,
          status: response.status,
          latencyMs,
        })
      } else {
        failed += 1
        const errText = (await response.text().catch(() => '')).slice(0, 180)
        results.push({
          uid: acc.uid,
          uidPrefix: acc.uid.slice(0, 8),
          provider: providerId,
          realm: acc.realm,
          model,
          ok: false,
          status: response.status,
          latencyMs,
          error: errText || `HTTP ${response.status}`,
        })
      }
    } catch (err) {
      failed += 1
      results.push({
        uid: acc.uid,
        uidPrefix: acc.uid.slice(0, 8),
        provider: providerId,
        realm: acc.realm,
        model,
        ok: false,
        status: 0,
        latencyMs: Math.max(0, Date.now() - t0),
        error: (err instanceof Error ? err.message : String(err)).slice(0, 180),
      })
    }
  }

  // 控制 uid 去重表体积上限（保留当日与最新条目）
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

  const nextState: WindowWarmupState = {
    lastRunDay: trigger === 'cron' ? today : (state.lastRunDay || today),
    lastRunAt: now,
    lastTrigger: trigger,
    lastWarmupDayByUid: nextByUid,
    lastSummary: summary,
  }

  return { state: nextState, summary }
}
