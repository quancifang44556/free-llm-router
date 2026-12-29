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
 * 1. 按号内存推送（`PUT /admin/accounts/:uid/device-token`），存在按号记录时缺号停发，禁止回退到以下来源。
 * 2. Node 侧文件热读钩子（`DEVICE_TOKEN_FILE`，支持单文件或按号目录）
 * 3. 全局内存推送（`PUT /admin/device-token` 或内置自动供给器写入）
 * 4. 账号凭据自带 `deviceToken`
 * 5. 静态环境变量 `DEVICE_TOKEN`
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

/** 令牌超过 5 分钟未更新时视为 `stale`（仅作提示，不阻塞使用）。 */
export const DEVICE_TOKEN_STALE_MS = 5 * 60 * 1000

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

interface DeviceTokenMetadata {
  issuedAt?: number
  downgraded: boolean
  /** 仅供面板展示的来源声明，不参与出站请求。 */
  platform?: 'windows' | 'macos' | 'android' | 'linux'
}

interface PushedEntry extends DeviceTokenMetadata {
  /** 过期后只保留非敏感元数据，避免删掉记录后意外启用其他来源。 */
  token?: string
  tokenLen: number
  tokenPrefix: string
  updatedAt: number
  expiresAt: number
  source: 'push' | 'auto'
}

interface DeviceTokenState {
  staticToken: string
  intlEnabled: boolean
  maxAgeSeconds: number | null
  globalPushed: PushedEntry | undefined
  accountPushed: Map<string, PushedEntry>
  fileReader: DeviceTokenFileReader | undefined
  autoController: DeviceTokenAutoController | undefined
}

const state: DeviceTokenState = {
  staticToken: '',
  intlEnabled: false,
  maxAgeSeconds: 0,
  globalPushed: undefined,
  accountPushed: new Map(),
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
 * 校验设备令牌合法性：原始长度 `1..65536`，且只允许可见 ASCII `0x21..0x7e`
 * （严禁换行、空格与控制字符，杜绝 HTTP 头注入）。
 */
export function isValidDeviceToken(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  if (raw.length === 0 || raw.length > DEVICE_TOKEN_MAX_LEN) return false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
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
function parseJsonIssuedAt(token: string, now = Date.now()): number | undefined {
  const body = token.slice(3).split('.', 1)[0]?.trim() ?? ''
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

/**
 * 只读外层明文字段。签发时刻只能缩短有效期，不能证明来源或延长有效期。
 * 二进制格式只解码头部，先检查完整编码长度，避免在热路径展开整个载荷。
 */
function inspectMetadata(token: string, now: number): DeviceTokenMetadata {
  const unknown = { downgraded: false }
  if (!token.startsWith('v3:') || token.length > DEVICE_TOKEN_MAX_LEN) return unknown
  const body = token.slice(3).split('#', 1)[0] ?? ''
  // 二进制标记 0 和 1 的首个 Base64 字符均为 A，其余格式交给上游 JSON 解析器。
  if (body.startsWith('A')) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return unknown
    const size = body.replace(/=+$/, '').length
    if (size % 4 === 1 || (size !== body.length && body.length % 4 !== 0)) return unknown
    const byteLength = Math.floor(size * 3 / 4)
    if (byteLength < 10) return unknown
    const header = atob(body.slice(0, 12))
    if (header.charCodeAt(0) === 1) return { downgraded: byteLength >= 273 }
    if (header.charCodeAt(0) !== 0) return unknown
    let issuedAt = 0
    for (let i = 1; i < 9; i++) issuedAt = issuedAt * 256 + header.charCodeAt(i)
    if (issuedAt < MIN_VALID_ISSUED_MS || issuedAt > MAX_VALID_ISSUED_MS || issuedAt > now + MAX_FUTURE_SKEW_MS) return unknown
    return { issuedAt, downgraded: false }
  }
  return { issuedAt: parseJsonIssuedAt(token, now), downgraded: false }
}

export function parseV3TokenIssuedAtMs(token: string, now = Date.now()): number | undefined {
  return typeof token === 'string' ? inspectMetadata(token, now).issuedAt : undefined
}

function ageBase(updatedAt: number, issuedAt?: number): number {
  return updatedAt > 0 && issuedAt !== undefined ? Math.min(updatedAt, issuedAt) : issuedAt ?? updatedAt
}

function ageDeadline(updatedAt: number, issuedAt?: number): number {
  if (state.maxAgeSeconds === null) return 0
  const base = ageBase(updatedAt, issuedAt)
  return state.maxAgeSeconds > 0 && base > 0 ? base + state.maxAgeSeconds * 1000 : 0
}

/** 仅返回脱敏前缀（最多 3 个字符，如 `v3:`），严禁泄露令牌正文。 */
export function redactDeviceTokenPrefix(tok: string | undefined): string {
  return tok && tok.length > 3 && /^v[0-9]:/.test(tok) ? tok.slice(0, 3) : ''
}

/** 只收紧既有截止时间。误配置时停止使用内存记录，状态页提示管理员。 */
function expire(entry: PushedEntry, now: number): void {
  if (entry.token === undefined) return
  const limit = ageDeadline(entry.updatedAt, entry.issuedAt)
  if (limit > 0 && (!entry.expiresAt || limit < entry.expiresAt)) entry.expiresAt = limit
  if (state.maxAgeSeconds === null || (entry.expiresAt > 0 && now >= entry.expiresAt)) delete entry.token
}

function pruneExpired(now: number): void {
  if (state.globalPushed) expire(state.globalPushed, now)
  for (const entry of state.accountPushed.values()) expire(entry, now)
}

/** 更新环境变量配置（幂等轻操作，可在请求入口安全调用）。 */
export function configureDeviceTokenEnv(cfg: {
  staticToken?: string
  intlEnabled?: boolean
  maxAgeSeconds?: number | null
}): void {
  if (cfg.maxAgeSeconds !== undefined) {
    const sec = cfg.maxAgeSeconds
    state.maxAgeSeconds = sec !== null && Number.isInteger(sec) && sec >= 0 && sec <= DEVICE_TOKEN_MAX_TTL_SECONDS ? sec : null
  }
  if (cfg.staticToken !== undefined) {
    const trimmed = cfg.staticToken.trim()
    state.staticToken = isValidDeviceToken(trimmed) ? trimmed : ''
  }
  if (cfg.intlEnabled !== undefined) {
    state.intlEnabled = Boolean(cfg.intlEnabled)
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
  opts: { uid?: string; ttlSeconds?: number; source?: 'push' | 'auto'; now?: number; platform?: unknown } = {},
): { ok: true; len: number; expiresAt: number; source: 'push' | 'auto' } | { ok: false; error: string } {
  if (typeof rawToken !== 'string') {
    return { ok: false, error: 'token 必须是字符串' }
  }
  const token = rawToken
  if (!isValidDeviceToken(token)) {
    return {
      ok: false,
      error: `token 格式非法（需为 1..${DEVICE_TOKEN_MAX_LEN} 字节单行可见 ASCII）`,
    }
  }
  const ttlSeconds = opts.ttlSeconds ?? 0
  if (
    typeof ttlSeconds !== 'number' ||
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < 0 ||
    ttlSeconds > DEVICE_TOKEN_MAX_TTL_SECONDS
  ) {
    return { ok: false, error: `ttl_seconds 超出范围（0..${DEVICE_TOKEN_MAX_TTL_SECONDS}）` }
  }
  const now = opts.now ?? Date.now()
  pruneExpired(now)

  const source: 'push' | 'auto' = opts.source === 'auto' ? 'auto' : 'push'
  // 仅允许固定标签，避免任意请求头或正文被写入状态响应。
  const label = typeof opts.platform === 'string' ? opts.platform.trim().toLowerCase() : ''
  const entry: PushedEntry = {
    platform: label === 'windows' || label === 'macos' || label === 'android' || label === 'linux' ? label : undefined,
    token,
    ...inspectMetadata(token, now),
    tokenLen: token.length,
    tokenPrefix: redactDeviceTokenPrefix(token),
    updatedAt: now,
    expiresAt: ttlSeconds > 0 ? now + ttlSeconds * 1000 : 0,
    source,
  }
  if (state.maxAgeSeconds === null) {
    return { ok: false, error: 'DEVICE_TOKEN_MAX_AGE_SECONDS 必须是 0 到 86400 的整数' }
  }
  expire(entry, now)
  const bareUid = normalizeUid(opts.uid)
  if (bareUid) {
    if (!state.accountPushed.has(bareUid) && state.accountPushed.size >= DEVICE_TOKEN_MAX_ACCOUNTS) {
      // 腾出过期元数据的槽位。新条目同步补入，按号隔离不会因此退出。
      const expired = Array.from(state.accountPushed).find(([, v]) => v.token === undefined)
      if (!expired) return { ok: false, error: `按号推送条目已达上限（${DEVICE_TOKEN_MAX_ACCOUNTS}）` }
      state.accountPushed.delete(expired[0])
    }
    state.accountPushed.set(bareUid, entry)
  } else {
    state.globalPushed = entry
  }
  return { ok: true, len: token.length, expiresAt: entry.expiresAt, source }
}

/** 清除内存推送令牌（`all=true` 清全局 + 全部按号；传 `uid` 仅清该号）。 */
export function clearDeviceToken(opts: { uid?: string; all?: boolean } = {}): void {
  if (opts.all) {
    state.globalPushed = undefined
    state.accountPushed.clear()
    return
  }
  const bareUid = normalizeUid(opts.uid)
  if (bareUid) {
    state.accountPushed.delete(bareUid)
    return
  }
  state.globalPushed = undefined
}

/** 出站和状态展示使用同一份有效期判据。开启年龄限制时，文件丢失也不能改用旧缓存。 */
function inspectFile(now: number, uid?: string) {
  if (!state.fileReader) return undefined
  const file = state.fileReader(uid)
  const token = isValidDeviceToken(file?.token) ? file.token : ''
  const updatedAt = file?.updatedAt ?? 0
  const metadata = inspectMetadata(token, now)
  const expiresAt = ageDeadline(updatedAt, metadata.issuedAt)
  const expired = state.maxAgeSeconds === null || (expiresAt > 0 && now >= expiresAt)
  const unverifiable = state.maxAgeSeconds !== 0 && (!token || !expiresAt)
  return {
    token, updatedAt, metadata, expiresAt, expired, unverifiable,
    stale: file?.stale === true, failed: Boolean(file?.error || unverifiable),
  }
}

/** 先按优先级选来源，再检查可用性。过期记录只阻止向低优先级回退。 */
function selectDynamicSource(now: number, uid?: string) {
  pruneExpired(now)
  const bareUid = normalizeUid(uid)
  const byAccount = state.accountPushed.size > 0
  const file = byAccount ? undefined : inspectFile(now, bareUid || undefined)
  const useFile = Boolean(file?.token || file?.expired || file?.unverifiable)
  const pushed = byAccount ? state.accountPushed.get(bareUid) : useFile ? undefined : state.globalPushed
  return { byAccount, file, useFile, pushed }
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
  const { byAccount, file, useFile, pushed } = selectDynamicSource(now, opts.uid)

  // 1) 缺少账号、该号未配置或已失效时一律停发。
  if (byAccount) {
    if (normalizeRealm(opts.realm) !== 'cn') return undefined
    return pushed?.token
  }

  // 2) 文件热读钩子（单文件或按号目录）
  if (useFile && file) return file.unverifiable || file.expired ? undefined : file.token

  // 3) 全局内存推送（含内置自动供给器写入）
  if (pushed) return pushed.token

  // 4) 账号凭据自带
  if (opts.credentialDeviceToken && isValidDeviceToken(opts.credentialDeviceToken)) {
    return opts.credentialDeviceToken.trim()
  }

  // 5) 静态环境变量兜底
  if (state.staticToken && isValidDeviceToken(state.staticToken)) {
    return state.staticToken
  }
  return undefined
}

/** 对外返回的脱敏设备令牌状态（严禁包含完整 token）。 */
export interface DeviceTokenStatus extends DeviceTokenMetadata {
  ready: boolean
  stale: boolean
  expired: boolean
  maxAgeSeconds: number | null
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
export function getDeviceTokenStatus(now = Date.now(), uid?: string): DeviceTokenStatus {
  const { byAccount, file, useFile, pushed: selected } = selectDynamicSource(now, uid)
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

  let ready = false
  let stale = false
  let source: DeviceTokenSource = 'none'
  let mode: DeviceTokenStatus['mode'] = 'none'
  let token = ''
  let updatedAt = 0
  let expiresAt = 0

  let metadata: DeviceTokenMetadata = { downgraded: false }
  let active = 0
  let example: PushedEntry | undefined
  for (const entry of state.accountPushed.values()) {
    if (entry.token) active++
    if (!example?.token) example = entry
  }
  const pushed = byAccount && uid === undefined ? example : selected
  let expired = pushed !== undefined && pushed.token === undefined
  if (pushed) {
    ready = !expired
    source = byAccount ? 'account_push' : pushed.source
    mode = source
    updatedAt = pushed.updatedAt
    expiresAt = pushed.expiresAt
    metadata = { issuedAt: pushed.issuedAt, downgraded: pushed.downgraded, platform: pushed.platform }
  } else if (byAccount) {
    mode = 'account_push'
  } else if (useFile && file) {
    source = 'file'
    mode = 'file'
    token = file.token
    updatedAt = file.updatedAt
    metadata = file.metadata
    expiresAt = file.expiresAt
    expired = file.expired
    ready = !expired && !file.unverifiable
    stale = file.stale
  } else if (state.staticToken && isValidDeviceToken(state.staticToken)) {
    ready = true
    source = 'static'
    mode = 'static'
    token = state.staticToken
    metadata = inspectMetadata(token, now)
  } else if (file) {
    mode = 'file'
  } else if (auto.enabled) {
    mode = 'auto'
  }

  const since = ageBase(updatedAt, metadata.issuedAt)
  return {
    ready,
    stale: expired || stale || (since > 0 && now - since > DEVICE_TOKEN_STALE_MS),
    expired,
    ...metadata,
    maxAgeSeconds: state.maxAgeSeconds,
    mode,
    source,
    tokenPrefix: source === 'file' || source === 'static' ? redactDeviceTokenPrefix(token) : pushed?.tokenPrefix ?? '',
    tokenLen: source === 'file' || source === 'static' ? token.length : pushed?.tokenLen ?? 0,
    updatedAt,
    expiresAt,
    intlEnabled: state.intlEnabled,
    pushedAccountCount: active,
    fileConfigured: Boolean(state.fileReader),
    // 文件路径和外部程序诊断可能夹带敏感内容，状态接口只返回固定提示。
    fileError: file?.failed ? '无法确认文件内容或有效期，请检查本机配置。' : '',
    auto: {
      enabled: auto.enabled, mode: auto.mode,
      lastAttemptAt: auto.lastAttemptAt, lastSuccessAt: auto.lastSuccessAt, nextAttemptAt: auto.nextAttemptAt,
      lastError: auto.lastError ? '自动供给失败，请检查本机配置。' : '',
    },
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
  state.maxAgeSeconds = 0
  state.staticToken = ''
  state.intlEnabled = false
  state.globalPushed = undefined
  state.accountPushed.clear()
  state.fileReader = undefined
  state.autoController = undefined
}
