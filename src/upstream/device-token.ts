/**
 * `X-Device-Token` 5 层解析与管理模块（100% 纯 Web Standard API，无任何 `node:*` 依赖）。
 *
 * ## 为什么需要它
 *
 * 自 2026-12 下旬起，国内版 Buddy（`www.workbuddy.cn`）在连续对话后会对缺少真实设备令牌的
 * 会话触发 `12153: refresh token revoked` 吊销。真实令牌由官方 WorkBuddy 桌面端内置的
 * `native/turing-sdk` 生成（`v3:...` 形态，紧凑档约 1150–1250 字节，Windows 完整档可达 28–38 KB）。
 *
 * ## 5 层解析优先级
 *
 * 1. 按号内存推送（`PUT /admin/accounts/:uid/device-token`）
 * 2. Node 侧文件热读钩子（`DEVICE_TOKEN_FILE`，支持单文件或按号目录）
 * 3. 全局内存推送（`PUT /admin/device-token` 或内置自动供给器写入）
 * 4. 账号凭据自带 `deviceToken`
 * 5. 静态环境变量 `DEVICE_TOKEN`（启用了按号推送且无全局推送时，未推送的 uid 不回落本项）
 *
 * ## 域隔离
 *
 * 默认仅对国内版（`cn`）生效，国际版（`global`）必须显式设 `DEVICE_TOKEN_INTL=true`
 * 才会注入该头，避免多个国际版账号共用同一设备令牌造成关联风控。
 */

/** 真机完整 `v3:` 令牌可达 28–38 KB，全链路留足余量上限设为 64 KiB（65536 字节）。 */
export const DEVICE_TOKEN_MAX_LEN = 65_536

/** 单号内存推送槽位上限（防止异常调用无限增长）。 */
export const DEVICE_TOKEN_MAX_ACCOUNTS = 2048

/** `ttl_seconds` 上限（24 小时；0 表示不设硬过期）。 */
export const DEVICE_TOKEN_MAX_TTL_SECONDS = 86_400

/** 令牌超过 15 分钟未更新时视为 `stale`（仅作提示，不阻塞使用）。 */
export const DEVICE_TOKEN_STALE_MS = 15 * 60 * 1000

/** 令牌来源标签。 */
export type DeviceTokenSource =
  | 'account_push'
  | 'file'
  | 'push'
  | 'auto'
  | 'credential'
  | 'static'
  | 'none'

/** Node 侧文件热读钩子返回结构。 */
export interface DeviceTokenFileReadResult {
  token?: string
  updatedAt?: number
  sourcePath?: string
  stale?: boolean
  error?: string
  configured?: boolean
}

/** 文件热读钩子函数签名（由 `src/server/device-token-node.ts` 注册）。 */
export type DeviceTokenFileReader = (uid?: string) => DeviceTokenFileReadResult | undefined

/** 内置自动供给器状态快照（脱敏，不含令牌正文）。 */
export interface DeviceTokenAutoStatus {
  enabled: boolean
  mode: 'win-local' | 'wine' | 'custom-node' | 'off'
  sdkDir?: string
  lastAttemptAt: number
  lastSuccessAt: number
  nextAttemptAt: number
  lastError: string
}

/** 自动供给器控制接口（由 Node 侧注册）。 */
export interface DeviceTokenAutoController {
  getStatus: () => DeviceTokenAutoStatus
  triggerRefresh: () => Promise<boolean>
}

interface PushedEntry {
  token: string
  updatedAt: number
  expiresAt: number
  source: 'push' | 'auto'
}

interface DeviceTokenState {
  staticToken: string
  intlEnabled: boolean
  maxAgeMs: number
  globalPushed: PushedEntry | undefined
  accountPushed: Map<string, PushedEntry>
  globalDynamicExpired: boolean
  accountDynamicExpired: Set<string>
  fileReader: DeviceTokenFileReader | undefined
  autoController: DeviceTokenAutoController | undefined
}

const state: DeviceTokenState = {
  staticToken: '',
  intlEnabled: false,
  maxAgeMs: 0,
  globalPushed: undefined,
  accountPushed: new Map(),
  globalDynamicExpired: false,
  accountDynamicExpired: new Set(),
  fileReader: undefined,
  autoController: undefined,
}

/** 归一化账号 uid（剥离 `workbuddy:` 前缀）。 */
function normalizeUid(uid: string | undefined): string {
  if (typeof uid !== 'string') return ''
  return uid.trim().replace(/^workbuddy:/, '')
}

/** 归一化域标识（仅 `global` 走国际版，其余归入 `cn`）。 */
function normalizeRealm(realm: string | undefined): 'cn' | 'global' {
  return (realm ?? '').trim().toLowerCase() === 'global' ? 'global' : 'cn'
}

/**
 * 校验设备令牌合法性：去首尾空白后长度 `1..65536`，且只允许可见 ASCII `0x21..0x7e`
 * （严禁换行、空格与控制字符，杜绝 HTTP 头注入）。
 */
export function isValidDeviceToken(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const t = raw.trim()
  if (t.length === 0 || t.length > DEVICE_TOKEN_MAX_LEN) return false
  for (let i = 0; i < t.length; i += 1) {
    const code = t.charCodeAt(i)
    if (code < 0x21 || code > 0x7e) return false
  }
  return true
}

/** `issued_at` 合法时间戳边界（2020-01-01 ~ 2100-01-01）与未来偏斜上限（5 分钟）。 */
const MIN_VALID_ISSUED_MS = Date.UTC(2020, 0, 1)
const MAX_VALID_ISSUED_MS = Date.UTC(2100, 0, 1)
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

/**
 * 纯 Web Standard 零解密解析 `v3:` 设备令牌外层 JSON 中的签发时刻（ms）。
 * 兼容 `v3:<base64url>` 与 `v3:<base64url>.<sig>` 形态；任意畸形输入或未来超 5 分钟时间戳均静默返回 `undefined`。
 */
export function parseV3TokenIssuedAtMs(token: string, now = Date.now()): number | undefined {
  if (typeof token !== 'string' || !token.startsWith('v3:')) return undefined
  const body = token.slice(3).split('.')[0]?.trim() ?? ''
  if (body === '' || body.length > DEVICE_TOKEN_MAX_LEN) return undefined
  try {
    const normalized = body.replaceAll('-', '+').replaceAll('_', '/')
    const padLen = (4 - (normalized.length % 4)) % 4
    const padded = normalized + '='.repeat(padLen)
    const decoded = atob(padded)
    const parsed = JSON.parse(decoded) as Record<string, unknown> | null
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rawTs = parsed.issued_at ?? parsed.issuedAt ?? parsed.ts ?? parsed.timestamp
    if (typeof rawTs !== 'number' || !Number.isFinite(rawTs) || rawTs <= 0) return undefined
    // 自动区分秒级与毫秒级时间戳
    const ms = rawTs < 1e12 ? rawTs * 1000 : rawTs
    if (ms < MIN_VALID_ISSUED_MS || ms > MAX_VALID_ISSUED_MS || ms > now + MAX_FUTURE_SKEW_MS) return undefined
    return Math.floor(ms)
  } catch {
    return undefined
  }
}

/** 判断动态设备令牌是否已超过 `maxAgeMs` 硬过期阈值（未开启或无基准时刻则返回 `false`）。 */
function isDynamicTokenExpired(token: string, updatedAt: number, now: number): boolean {
  if (state.maxAgeMs <= 0) return false
  const refAt = parseV3TokenIssuedAtMs(token, now) ?? (updatedAt > 0 ? updatedAt : 0)
  return refAt > 0 && now - refAt > state.maxAgeMs
}

/** 仅返回脱敏前缀（最多 3 个字符，如 `v3:`），严禁泄露令牌正文。 */
export function redactDeviceTokenPrefix(tok: string | undefined): string {
  if (!tok) return ''
  const t = tok.trim()
  if (t.length < 3) return ''
  return t.slice(0, 3)
}

/** 淘汰已过期的内存推送条目；开启 `maxAgeMs` 时保留墓碑防穿透回落第 4/5 层旧票。 */
function pruneExpired(now: number): void {
  if (state.globalPushed && state.globalPushed.expiresAt > 0 && now >= state.globalPushed.expiresAt) {
    state.globalPushed = undefined
    if (state.maxAgeMs > 0) {
      state.globalDynamicExpired = true
    }
  }
  for (const [uid, entry] of state.accountPushed) {
    if (entry.expiresAt > 0 && now >= entry.expiresAt) {
      state.accountPushed.delete(uid)
      if (state.maxAgeMs > 0 && state.accountDynamicExpired.size < DEVICE_TOKEN_MAX_ACCOUNTS) {
        state.accountDynamicExpired.add(uid)
      }
    }
  }
}

/** 更新环境变量配置（幂等轻操作，可在请求入口安全调用）。 */
export function configureDeviceTokenEnv(cfg: {
  staticToken?: string
  intlEnabled?: boolean
  maxAgeSeconds?: number
}): void {
  if (cfg.staticToken !== undefined) {
    const trimmed = cfg.staticToken.trim()
    state.staticToken = isValidDeviceToken(trimmed) ? trimmed : ''
  }
  if (cfg.intlEnabled !== undefined) {
    state.intlEnabled = Boolean(cfg.intlEnabled)
  }
  if (cfg.maxAgeSeconds !== undefined) {
    const sec = Number.isFinite(cfg.maxAgeSeconds) ? Math.floor(cfg.maxAgeSeconds) : 0
    const clamped = Math.max(0, Math.min(DEVICE_TOKEN_MAX_TTL_SECONDS, sec))
    state.maxAgeMs = clamped > 0 ? clamped * 1000 : 0
    if (state.maxAgeMs === 0) {
      state.globalDynamicExpired = false
      state.accountDynamicExpired.clear()
    }
  }
}

/** 注册或卸载 Node 侧文件热读钩子。 */
export function registerDeviceTokenFileReader(reader: DeviceTokenFileReader | undefined): void {
  state.fileReader = reader
}

/** 注册或卸载 Node 侧自动供给器控制器。 */
export function registerDeviceTokenAutoController(ctrl: DeviceTokenAutoController | undefined): void {
  state.autoController = ctrl
}

/** 写入内存推送令牌（支持全局或按号，校验 64 KiB 可见 ASCII 与 TTL 范围）。 */
export function pushDeviceToken(
  rawToken: unknown,
  opts: { uid?: string; ttlSeconds?: number; source?: 'push' | 'auto'; now?: number } = {},
): { ok: true; len: number; expiresAt: number; source: 'push' | 'auto' } | { ok: false; error: string } {
  if (typeof rawToken !== 'string') {
    return { ok: false, error: 'token 必须是字符串' }
  }
  const token = rawToken.trim()
  if (!isValidDeviceToken(token)) {
    return {
      ok: false,
      error: `token 格式非法（需为 1..${DEVICE_TOKEN_MAX_LEN} 字节单行可见 ASCII）`,
    }
  }
  const ttlSeconds = opts.ttlSeconds ?? 0
  if (
    typeof ttlSeconds !== 'number' ||
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds < 0 ||
    ttlSeconds > DEVICE_TOKEN_MAX_TTL_SECONDS
  ) {
    return { ok: false, error: `ttl_seconds 超出范围（0..${DEVICE_TOKEN_MAX_TTL_SECONDS}）` }
  }
  const now = opts.now ?? Date.now()
  pruneExpired(now)

  const source: 'push' | 'auto' = opts.source === 'auto' ? 'auto' : 'push'
  const entry: PushedEntry = {
    token,
    updatedAt: now,
    expiresAt: ttlSeconds > 0 ? now + Math.floor(ttlSeconds) * 1000 : 0,
    source,
  }
  const bareUid = normalizeUid(opts.uid)
  if (bareUid) {
    if (!state.accountPushed.has(bareUid) && state.accountPushed.size >= DEVICE_TOKEN_MAX_ACCOUNTS) {
      return { ok: false, error: `按号推送条目已达上限（${DEVICE_TOKEN_MAX_ACCOUNTS}）` }
    }
    state.accountPushed.set(bareUid, entry)
    state.accountDynamicExpired.delete(bareUid)
  } else {
    state.globalPushed = entry
    state.globalDynamicExpired = false
  }
  return { ok: true, len: token.length, expiresAt: entry.expiresAt, source }
}

/** 清除内存推送令牌（`all=true` 清全局 + 全部按号；传 `uid` 仅清该号）。 */
export function clearDeviceToken(opts: { uid?: string; all?: boolean } = {}): void {
  if (opts.all) {
    state.globalPushed = undefined
    state.accountPushed.clear()
    state.globalDynamicExpired = false
    state.accountDynamicExpired.clear()
    return
  }
  const bareUid = normalizeUid(opts.uid)
  if (bareUid) {
    state.accountPushed.delete(bareUid)
    state.accountDynamicExpired.delete(bareUid)
    return
  }
  state.globalPushed = undefined
  state.globalDynamicExpired = false
}

/** 按 5 层优先级与域隔离闸门解析出站 `X-Device-Token`。 */
export function resolveDeviceToken(opts: {
  realm?: string
  uid?: string
  credentialDeviceToken?: string
  now?: number
} = {}): string | undefined {
  if (normalizeRealm(opts.realm) === 'global' && !state.intlEnabled) {
    return undefined
  }
  const now = opts.now ?? Date.now()
  pruneExpired(now)
  const bareUid = normalizeUid(opts.uid)

  // 1) 按号内存推送（开启 maxAge 后若已超期或已落入过期墓碑，硬作废停发且绝不回退旧票）
  if (bareUid) {
    const perAcct = state.accountPushed.get(bareUid)
    if (perAcct && isValidDeviceToken(perAcct.token)) {
      if (isDynamicTokenExpired(perAcct.token, perAcct.updatedAt, now)) return undefined
      return perAcct.token
    }
    if (state.maxAgeMs > 0 && state.accountDynamicExpired.has(bareUid)) {
      return undefined
    }
  }

  // 2) 文件热读钩子（单文件或按号目录；超期硬作废不回退）
  if (state.fileReader) {
    const fileRes = state.fileReader(bareUid || undefined)
    if (fileRes?.token && isValidDeviceToken(fileRes.token)) {
      const fileTok = fileRes.token.trim()
      if (isDynamicTokenExpired(fileTok, fileRes.updatedAt ?? 0, now)) return undefined
      return fileTok
    }
  }

  // 3) 全局内存推送（含内置自动供给器写入；超期或命中过期墓碑硬作废不回退）
  if (state.globalPushed && isValidDeviceToken(state.globalPushed.token)) {
    if (isDynamicTokenExpired(state.globalPushed.token, state.globalPushed.updatedAt, now)) return undefined
    return state.globalPushed.token
  }
  if (state.maxAgeMs > 0 && state.globalDynamicExpired) {
    return undefined
  }

  // 4) 账号凭据自带
  if (opts.credentialDeviceToken && isValidDeviceToken(opts.credentialDeviceToken)) {
    return opts.credentialDeviceToken.trim()
  }

  // 5) 静态环境变量兜底（启用了按号推送且无全局推送时，未推送的 uid 不回落静态兜底）
  if (bareUid && state.accountPushed.size > 0 && !state.globalPushed) {
    return undefined
  }
  if (state.staticToken && isValidDeviceToken(state.staticToken)) {
    return state.staticToken
  }
  return undefined
}

/** 对外返回的脱敏设备令牌状态（严禁包含完整 token）。 */
export interface DeviceTokenStatus {
  ready: boolean
  stale: boolean
  expired: boolean
  maxAgeSeconds: number
  mode: 'account_push' | 'file' | 'auto' | 'push' | 'static' | 'none'
  source: DeviceTokenSource
  tokenPrefix: string
  tokenLen: number
  updatedAt: number
  expiresAt: number
  intlEnabled: boolean
  pushedAccountCount: number
  fileConfigured: boolean
  fileError: string
  auto: DeviceTokenAutoStatus
}

/** 获取当前设备令牌脱敏状态快照。 */
export function getDeviceTokenStatus(now = Date.now()): DeviceTokenStatus {
  pruneExpired(now)
  const auto: DeviceTokenAutoStatus = state.autoController
    ? state.autoController.getStatus()
    : {
        enabled: false,
        mode: 'off',
        lastAttemptAt: 0,
        lastSuccessAt: 0,
        nextAttemptAt: 0,
        lastError: '',
      }

  const fileRes = state.fileReader ? state.fileReader(undefined) : undefined
  const fileConfigured = Boolean(fileRes?.configured || fileRes?.sourcePath || fileRes?.error || fileRes?.token)
  const fileToken = fileRes?.token && isValidDeviceToken(fileRes.token) ? fileRes.token.trim() : ''

  let ready = false
  let stale = false
  let expired = false
  let source: DeviceTokenSource = 'none'
  let mode: DeviceTokenStatus['mode'] = 'none'
  let token = ''
  let updatedAt = 0
  let expiresAt = 0

  if (fileToken) {
    source = 'file'
    mode = 'file'
    token = fileToken
    updatedAt = fileRes?.updatedAt ?? 0
    expired = isDynamicTokenExpired(fileToken, updatedAt, now)
    ready = !expired
    stale = Boolean(expired || fileRes?.stale || (updatedAt > 0 && now - updatedAt > DEVICE_TOKEN_STALE_MS))
  } else if (state.globalPushed && isValidDeviceToken(state.globalPushed.token)) {
    source = state.globalPushed.source
    mode = state.globalPushed.source === 'auto' ? 'auto' : 'push'
    token = state.globalPushed.token
    updatedAt = state.globalPushed.updatedAt
    expiresAt = state.globalPushed.expiresAt
    expired = isDynamicTokenExpired(token, updatedAt, now)
    ready = !expired
    stale = Boolean(expired || (updatedAt > 0 && now - updatedAt > DEVICE_TOKEN_STALE_MS))
  } else if (state.accountPushed.size > 0) {
    const first = state.accountPushed.values().next().value
    source = 'account_push'
    mode = 'account_push'
    token = first?.token ?? ''
    updatedAt = first?.updatedAt ?? 0
    expiresAt = first?.expiresAt ?? 0
    expired = isDynamicTokenExpired(token, updatedAt, now)
    ready = !expired
    stale = Boolean(expired || (updatedAt > 0 && now - updatedAt > DEVICE_TOKEN_STALE_MS))
  } else if (state.maxAgeMs > 0 && (state.globalDynamicExpired || state.accountDynamicExpired.size > 0)) {
    ready = false
    stale = true
    expired = true
    source = 'none'
    mode = state.globalDynamicExpired ? (auto.enabled ? 'auto' : 'push') : 'account_push'
  } else if (state.staticToken && isValidDeviceToken(state.staticToken)) {
    ready = true
    source = 'static'
    mode = 'static'
    token = state.staticToken
  } else if (fileConfigured) {
    mode = 'file'
  } else if (auto.enabled) {
    mode = 'auto'
  }

  return {
    ready,
    stale,
    expired,
    maxAgeSeconds: Math.floor(state.maxAgeMs / 1000),
    mode,
    source,
    tokenPrefix: redactDeviceTokenPrefix(token),
    tokenLen: token.length,
    updatedAt,
    expiresAt,
    intlEnabled: state.intlEnabled,
    pushedAccountCount: state.accountPushed.size,
    fileConfigured,
    fileError: fileRes?.error ?? '',
    auto,
  }
}

/** 立即刷新文件缓存，并在启用自动供给器时异步触发一次补票。 */
export async function triggerDeviceTokenRefresh(): Promise<{
  refreshed: boolean
  status: DeviceTokenStatus
}> {
  // 触发一次立即重读（Node 侧文件钩子传入 special sentinel 或通过控制器清缓存）
  let refreshed = false
  if (state.fileReader) {
    state.fileReader('__flr_force_reload__')
    refreshed = true
  }
  if (state.autoController) {
    const autoOk = await state.autoController.triggerRefresh().catch(() => false)
    refreshed = refreshed || autoOk
  }
  return { refreshed, status: getDeviceTokenStatus() }
}

/** 仅限单测：重置全部内存状态。 */
export function resetDeviceTokenStateForTests(): void {
  state.staticToken = ''
  state.intlEnabled = false
  state.maxAgeMs = 0
  state.globalPushed = undefined
  state.accountPushed.clear()
  state.globalDynamicExpired = false
  state.accountDynamicExpired.clear()
  state.fileReader = undefined
  state.autoController = undefined
}
