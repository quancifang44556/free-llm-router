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
 * 1. 按号内存推送（`PUT /admin/accounts/:uid/device-token`），只覆盖该账号，过期后须清除或更新该记录。
 * 2. Node 侧文件热读钩子（`DEVICE_TOKEN_FILE`，支持单文件或按号目录）
 * 3. 全局内存推送（`PUT /admin/device-token` 或内置自动供给器写入）
 * 4. 账号凭据自带 `deviceToken`
 * 5. 静态环境变量 `DEVICE_TOKEN`（有其他账号的有效按号推送时，未推送账号不使用静态兜底）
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
  | 'persona'
  | 'file'
  | 'push'
  | 'auto'
  | 'credential'
  | 'static'
  | 'none'

/** Node 侧 Persona Broker 脱敏运行摘要（纯 Web Standard 接口，不含完整 K28/token）。 */
export interface DeviceTokenPersonaSummary {
  enabled: boolean
  readyCount: number
  managedCount: number
  strictAccountIsolation: boolean
  refreshIntervalMs?: number
  tokenPrefix?: string
  tokenLen?: number
  updatedAt?: number
  issuedAt?: number
  stale?: boolean
}

/** Node 侧文件热读钩子返回结构。 */
export interface DeviceTokenFileReadResult {
  token?: string
  updatedAt?: number
  stale?: boolean
  error?: string
  configured?: boolean
  /** 标识本次读取是否来自按号目录（`<bareUid>.txt`），而非共享单文件。 */
  perAccount?: boolean
}

/** 文件热读钩子函数签名（由 `src/server/device-token-node.ts` 注册）。 */
export interface DeviceTokenFileReader {
  (uid?: string): DeviceTokenFileReadResult | undefined
  clearCache?(): void
}

/** 内置自动供给器状态快照（脱敏，不含令牌正文）。 */
export interface DeviceTokenAutoStatus {
  enabled: boolean
  mode: 'win-local' | 'wine' | 'custom-node' | 'off'
  lastAttemptAt: number
  lastSuccessAt: number
  nextAttemptAt: number
  lastError: string
}

/** 宿主机运行环境（用于界面准确展示当前部署形态并适配刷票引导）。 */
export type DeviceTokenHostRuntime = 'windows' | 'macos' | 'linux' | 'docker' | 'android-chroot' | 'workers'

/** Windows 自动探测国服 WorkBuddy SDK 的脱敏诊断原因。 */
export type DeviceTokenWinSdkIssue =
  | ''
  | 'not_found'
  | 'overseas_only'
  | 'arch_unsupported'
  | 'disabled_by_file'
  | 'disabled_by_auto'

/** 脱敏宿主机运行环境快照。 */
export interface DeviceTokenHostInfo {
  runtime: DeviceTokenHostRuntime
  canAutoDetectWin: boolean
  sdkDetected: boolean
  sdkIssue?: DeviceTokenWinSdkIssue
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
  strictAccountIsolation: boolean
  managedAccountUids: Set<string>
  globalPushed: PushedEntry | undefined
  accountPushed: Map<string, PushedEntry>
  file?: {
    read: (now: number, uid?: string) => ReturnType<typeof inspectFile>
    clearCache: () => void
  }
  autoController: DeviceTokenAutoController | undefined
  hostInfoProvider: (() => DeviceTokenHostInfo) | undefined
  personaSummaryProvider: (() => DeviceTokenPersonaSummary | undefined) | undefined
}

const state: DeviceTokenState = {
  staticToken: '',
  intlEnabled: false,
  maxAgeSeconds: 0,
  strictAccountIsolation: false,
  managedAccountUids: new Set(),
  globalPushed: undefined,
  accountPushed: new Map(),
  autoController: undefined,
  hostInfoProvider: undefined,
  personaSummaryProvider: undefined,
}

/** 归一化账号 uid（兼容国内版两种历史存储前缀）。 */
export function normalizeBuddyUid(uid: string | undefined): string {
  if (typeof uid !== 'string') return ''
  return uid.trim().replace(/^(?:work)?buddy:/, '')
}

/** 归一化域标识（仅 `global` 走国际版，其余归入 `cn`）。 */
function normalizeRealm(realm: string | undefined): 'cn' | 'global' {
  return (realm ?? '').trim().toLowerCase() === 'global' ? 'global' : 'cn'
}

/**
 * 校验设备令牌合法性：去掉首尾空白后长度 `1..65536`，且只允许可见 ASCII `0x21..0x7e`
 * （严禁换行、空格与控制字符，杜绝 HTTP 头注入）。
 */
export function isValidDeviceToken(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const token = raw.trim()
  return token.length > 0 && token.length <= DEVICE_TOKEN_MAX_LEN && !/[^!-~]/.test(token)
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

function pruneExpired(now: number) {
  if (state.globalPushed) expire(state.globalPushed, now)
  let active = 0
  let latest = 0
  for (const entry of state.accountPushed.values()) {
    expire(entry, now)
    if (entry.token) {
      active++
      latest = Math.max(latest, ageBase(entry.updatedAt, entry.issuedAt))
    }
  }
  return { active, latest }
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

/**
 * 配置国内版「严格按号隔离」模式与纳管账号集合。
 * 开启后，凡属纳管集合（或存在按号推送记录）的国内账号，若缺少专属有效令牌或已过期，
 * 宁可返回 `undefined` 不带头，也绝不回落到全局推送、共享单文件、凭据自带或静态兜底。
 * 国际版（`global`）完全不受影响。
 */
export function configureStrictAccountIsolation(cfg: {
  enabled?: boolean
  managedUids?: Iterable<string>
}): void {
  if (cfg.enabled !== undefined) {
    state.strictAccountIsolation = Boolean(cfg.enabled)
  }
  if (cfg.managedUids !== undefined) {
    state.managedAccountUids.clear()
    for (const raw of cfg.managedUids) {
      const bare = normalizeBuddyUid(raw)
      if (bare) state.managedAccountUids.add(bare)
    }
  }
}

/** 读取当前严格按号隔离状态（脱敏，不含 uid 列表）。 */
export function getStrictAccountIsolationState(): { enabled: boolean; managedCount: number } {
  return {
    enabled: state.strictAccountIsolation,
    managedCount: state.managedAccountUids.size,
  }
}

/** 注册或卸载 Node 侧文件热读钩子。 */
export function registerDeviceTokenFileReader(reader: DeviceTokenFileReader | undefined): void {
  // 只在 Node 注册时绑定校验与诊断，Workers 不需要打包本机文件和 SDK 的错误分类。
  state.file = reader && {
    read: (now, uid) => inspectFile(reader, now, uid),
    clearCache: () => reader.clearCache?.(),
  }
}

/** 注册或卸载 Node 侧自动供给器控制器。 */
export function registerDeviceTokenAutoController(ctrl: DeviceTokenAutoController | undefined): void {
  state.autoController = ctrl && {
    getStatus: () => {
      const { enabled, mode, lastAttemptAt, lastSuccessAt, nextAttemptAt, lastError } = ctrl.getStatus()
      return { enabled, mode, lastAttemptAt, lastSuccessAt, nextAttemptAt, lastError: classifyDeviceTokenAutoError(lastError) }
    },
    triggerRefresh: () => ctrl.triggerRefresh(),
  }
}

/** 注册或卸载 Node 侧宿主机运行环境快照钩子。 */
export function registerDeviceTokenHostInfo(provider: (() => DeviceTokenHostInfo) | undefined): void {
  state.hostInfoProvider = provider
}

/** 注册或卸载 Node 侧 Persona Broker 脱敏状态摘要钩子。 */
export function registerDeviceTokenPersonaSummary(
  provider: (() => DeviceTokenPersonaSummary | undefined) | undefined,
): void {
  state.personaSummaryProvider = provider
}

/** 仅清除指定账号**已过期**的内存推送占位（绝不覆盖有效未过期的手动推送）。 */
export function clearExpiredAccountPushed(uid: string, now = Date.now()): boolean {
  const bareUid = normalizeBuddyUid(uid)
  if (!bareUid) return false
  const entry = state.accountPushed.get(bareUid)
  if (!entry) return false
  expire(entry, now)
  if (entry.token === undefined) {
    state.accountPushed.delete(bareUid)
    return true
  }
  return false
}

/** 写入内存推送令牌（支持全局或按号，校验 64 KiB 可见 ASCII 与 TTL 范围）。 */
export function pushDeviceToken(
  rawToken: unknown,
  opts: { uid?: string; ttlSeconds?: number; source?: 'push' | 'auto'; now?: number; platform?: unknown } = {},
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
  const bareUid = normalizeBuddyUid(opts.uid)
  if (bareUid) {
    if (!state.accountPushed.has(bareUid) && state.accountPushed.size >= DEVICE_TOKEN_MAX_ACCOUNTS) {
      // 过期标记也保护对应账号，不能为新 UID 腾位而使旧 UID 意外回退到全局来源。
      return { ok: false, error: `按号推送条目已达上限（${DEVICE_TOKEN_MAX_ACCOUNTS}），请先清除不用的记录` }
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
  const bareUid = normalizeBuddyUid(opts.uid)
  if (bareUid) {
    state.accountPushed.delete(bareUid)
    return
  }
  state.globalPushed = undefined
}

// 只将外部错误映射为固定分类，路径、SDK 输出及异常原文均不得进入状态响应。
function fileProblem(error: string): string {
  if (/ENOENT|不存在|缺少按号/.test(error)) return '令牌文件不存在'
  if (/EACCES|EPERM|权限/.test(error)) return '文件权限不足'
  if (/过大|EFBIG|68 KiB/.test(error)) return '文件超过 68 KiB 上限'
  if (/符号链接|普通文件|EISDIR|ENOTDIR|ELOOP/.test(error)) return '需要普通文件，不能使用符号链接'
  if (/格式|为空/.test(error)) return '文件令牌格式非法'
  if (/已过期|expired/i.test(error)) return '文件令牌已过期'
  if (/uid 非法/.test(error)) return '账号标识非法'
  return '文件读取失败'
}

/** 对外部程序输出仅保留分类，重复处理已分类的状态也不会改变含义。 */
export function classifyDeviceTokenAutoError(error: string): string {
  if (!error) return ''
  if (/\bHTTP(?:\/[\d.]+)?\s*[45]\d{2}\b/i.test(error)) return '网络或服务错误'
  if (/变体错配|variant mismatch/i.test(error)) return 'SDK 变体错配'
  if (/超时|timed?\s*out/i.test(error)) return '自动供给超时'
  if (/缺少|missing|ENOENT|not found|cannot find module/i.test(error)) return '缺少 SDK 入口或运行配置'
  if (/EACCES|EPERM|权限/.test(error)) return '自动供给权限不足'
  if (/网络|服务|network|fetch failed|ECONN|ENOTFOUND|EAI_AGAIN/i.test(error)) return '网络或服务错误'
  if (/empty token|未返回有效令牌|格式非法|令牌无效/.test(error)) return 'SDK 返回的令牌无效'
  return '自动供给失败'
}

/** 出站和状态展示使用同一份有效期判据。开启年龄限制时，文件丢失也不能改用旧缓存。 */
function inspectFile(reader: DeviceTokenFileReader, now: number, uid?: string) {
  let file: DeviceTokenFileReadResult | undefined
  try {
    file = reader(uid)
  } catch (error) {
    file = { error: String(error) }
  }
  const token = !file?.error && isValidDeviceToken(file?.token) ? file.token.trim() : ''
  const updatedAt = file?.updatedAt ?? 0
  const metadata = inspectMetadata(token, now)
  const expiresAt = ageDeadline(updatedAt, metadata.issuedAt)
  const expired = state.maxAgeSeconds === null || (expiresAt > 0 && now >= expiresAt)
  const unverifiable = state.maxAgeSeconds !== 0 && (!token || !expiresAt)
  let problem = ''
  if (file?.error) problem = fileProblem(file.error)
  else if (file?.token !== undefined && !token) problem = '文件令牌格式非法'
  else if (state.maxAgeSeconds === null) problem = '有效期配置无效'
  else if (expired) problem = '文件令牌已过期'
  else if (unverifiable) problem = '无法确认文件令牌有效期'
  return { token, updatedAt, metadata, expiresAt, expired, unverifiable, problem, perAccount: file?.perAccount === true }
}

/** 先按优先级选来源，再检查可用性。过期记录只阻止向低优先级回退（但允许同账号有效按号专属文件接管）。 */
function selectDynamicSource(now: number, uid?: string, local = true) {
  const { active, latest } = pruneExpired(now)
  const bareUid = normalizeBuddyUid(uid)
  const account = local ? state.accountPushed.get(bareUid) : undefined
  const strictManaged =
    local &&
    state.strictAccountIsolation &&
    bareUid !== '' &&
    (state.managedAccountUids.has(bareUid) || state.accountPushed.has(bareUid))
  const expiredAccount = Boolean(account && !account.token)
  const rawFile = !account || expiredAccount ? state.file?.read(now, bareUid || undefined) : undefined
  // 若按号内存推送已过期，但同账号专属文件（perAccount=true）有效未过期，则平滑由同账号文件接管（绝不回落全局）
  const adoptPerAccountFile = Boolean(
    expiredAccount &&
      rawFile?.perAccount &&
      rawFile.token &&
      !rawFile.expired &&
      !rawFile.unverifiable,
  )
  const effectiveByAccount = Boolean(account && !adoptPerAccountFile)
  const file = effectiveByAccount ? undefined : rawFile
  const useFile = adoptPerAccountFile
    ? true
    : strictManaged
      ? Boolean(file?.perAccount && (file.token || file.expired || file.unverifiable))
      : Boolean(file?.token || file?.expired || file?.unverifiable)
  const pushed = effectiveByAccount ? account : (strictManaged || useFile ? undefined : state.globalPushed)
  return {
    byAccount: effectiveByAccount,
    strictManaged,
    file,
    useFile,
    pushed,
    active,
    latest,
    allowStatic: !strictManaged && (!local || !bareUid || !active),
  }
}

/** 按 5 层优先级与域隔离闸门解析出站 `X-Device-Token`。 */
export function resolveDeviceToken(opts: {
  realm?: string
  uid?: string
  credentialDeviceToken?: string
  now?: number
} = {}): string | undefined {
  const local = normalizeRealm(opts.realm) === 'cn'
  if (!local && !state.intlEnabled) {
    return undefined
  }
  const now = opts.now ?? Date.now()
  const { byAccount, strictManaged, file, useFile, pushed, allowStatic } = selectDynamicSource(now, opts.uid, local)

  // 1) 仅命中本账号的推送记录时覆盖其他来源，包括已失效的占位。
  if (byAccount) return pushed?.token

  // 2) 文件热读钩子（严格模式下仅采纳 perAccount=true 的按号目录文件）
  if (useFile && file) return file.unverifiable || file.expired ? undefined : file.token

  // 严格按号隔离：纳管账号缺失或无有效专属按号令牌时直接不带头，绝不回落全局/共享/凭据/静态。
  if (strictManaged) return undefined

  // 3) 全局内存推送（含内置自动供给器写入）
  if (pushed) return pushed.token

  // 4) 账号凭据自带
  if (opts.credentialDeviceToken && isValidDeviceToken(opts.credentialDeviceToken)) {
    return opts.credentialDeviceToken.trim()
  }

  // 5) 静态环境变量兜底
  return allowStatic && state.staticToken ? state.staticToken : undefined
}

/** 对外返回的脱敏设备令牌状态（严禁包含完整 token）。 */
export interface DeviceTokenStatus extends DeviceTokenMetadata {
  ready: boolean
  stale: boolean
  expired: boolean
  maxAgeSeconds: number | null
  mode: 'account_push' | 'persona' | 'file' | 'auto' | 'push' | 'static' | 'none'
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
  host: DeviceTokenHostInfo
  persona?: {
    enabled: boolean
    readyCount: number
    managedCount: number
    strictAccountIsolation: boolean
    refreshIntervalMs: number
  }
}

/** 获取当前设备令牌脱敏状态快照。 */
export function getDeviceTokenStatus(now = Date.now(), uid?: string): DeviceTokenStatus {
  const { byAccount, file, useFile, pushed, active, latest, allowStatic } = selectDynamicSource(now, uid)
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
  const personaSummary = state.personaSummaryProvider?.()
  const personaField = personaSummary?.enabled
    ? {
        enabled: true,
        readyCount: personaSummary.readyCount,
        managedCount: personaSummary.managedCount,
        strictAccountIsolation: personaSummary.strictAccountIsolation,
        refreshIntervalMs: personaSummary.refreshIntervalMs ?? 180_000,
      }
    : undefined

  // 纯 Persona 模式且未指定 uid：屏蔽目录模式空 uid 找 default.txt 产生的假阳性错误，如实汇总按号就绪状态
  if (!uid && personaSummary?.enabled && personaSummary.readyCount > 0) {
    const updatedAt = personaSummary.updatedAt ?? 0
    const issuedAt = personaSummary.issuedAt
    const since = ageBase(updatedAt, issuedAt)
    const expiresAt = ageDeadline(updatedAt, issuedAt)
    const expired = state.maxAgeSeconds === null || (expiresAt > 0 && now >= expiresAt)
    return {
      ready: !expired,
      stale: Boolean(personaSummary.stale) || (since > 0 && now - since > DEVICE_TOKEN_STALE_MS),
      expired,
      issuedAt,
      downgraded: false,
      platform: undefined,
      maxAgeSeconds: state.maxAgeSeconds,
      mode: 'persona',
      source: 'persona',
      tokenPrefix: personaSummary.tokenPrefix ?? 'v3:',
      tokenLen: personaSummary.tokenLen ?? 0,
      updatedAt,
      expiresAt,
      intlEnabled: state.intlEnabled,
      pushedAccountCount: active,
      fileConfigured: Boolean(state.file),
      fileError: '',
      auto,
      host: state.hostInfoProvider
        ? state.hostInfoProvider()
        : { runtime: 'workers', canAutoDetectWin: false, sdkDetected: false },
      persona: personaField,
    }
  }

  // 没有文件或全局推送时，沿用主干的按号汇总。仅一条时展示其脱敏元数据，
  // 多条时只展示有效数，避免把某个账号的签发时间当成所有账号的状态。
  const summary = !uid && !pushed && !useFile && state.accountPushed.size > 0
  const entry = summary && state.accountPushed.size === 1 ? state.accountPushed.values().next().value : pushed
  const selectedFile = useFile ? file : undefined
  const source = byAccount || summary ? 'account_push' : selectedFile ? 'file'
    : entry?.source ?? (allowStatic && state.staticToken ? 'static' : 'none')
  const token = selectedFile?.token ?? (source === 'static' ? state.staticToken : '')
  const { issuedAt, downgraded, platform } = entry ?? selectedFile?.metadata ?? inspectMetadata(token, now)
  const updatedAt = entry?.updatedAt ?? selectedFile?.updatedAt ?? 0
  const since = summary ? latest : ageBase(updatedAt, issuedAt)
  const expired = summary ? !active : entry ? !entry.token : selectedFile?.expired ?? false
  const suppressPersonaEmptyDirErr =
    !uid &&
    Boolean(personaSummary?.enabled) &&
    !selectedFile &&
    (file?.problem === '无法确认文件令牌有效期' || file?.problem === '令牌文件不存在')
  return {
    ready: source !== 'none' && !expired && !selectedFile?.unverifiable,
    stale: since > 0 && now - since > DEVICE_TOKEN_STALE_MS,
    expired,
    issuedAt, downgraded, platform,
    maxAgeSeconds: state.maxAgeSeconds,
    mode: source !== 'none' ? source : personaSummary?.enabled ? 'persona' : file ? 'file' : auto.enabled ? 'auto' : 'none',
    source,
    tokenPrefix: entry?.tokenPrefix ?? redactDeviceTokenPrefix(token),
    tokenLen: entry?.tokenLen ?? token.length,
    updatedAt,
    expiresAt: entry?.expiresAt ?? selectedFile?.expiresAt ?? 0,
    intlEnabled: state.intlEnabled,
    pushedAccountCount: active,
    fileConfigured: Boolean(state.file),
    fileError: suppressPersonaEmptyDirErr ? '' : (file?.problem ?? ''),
    auto,
    host: state.hostInfoProvider
      ? state.hostInfoProvider()
      : { runtime: 'workers', canAutoDetectWin: false, sdkDetected: false },
    ...(personaField ? { persona: personaField } : {}),
  }
}

/** 立即刷新文件缓存，并在启用自动供给器时异步触发一次补票。 */
export async function triggerDeviceTokenRefresh(): Promise<{
  refreshed: boolean
  status: DeviceTokenStatus
}> {
  state.file?.clearCache()
  let refreshed = Boolean(state.file)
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
  state.strictAccountIsolation = false
  state.managedAccountUids.clear()
  state.globalPushed = undefined
  state.accountPushed.clear()
  state.file = undefined
  state.autoController = undefined
  state.hostInfoProvider = undefined
  state.personaSummaryProvider = undefined
}
