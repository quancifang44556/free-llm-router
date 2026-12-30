/**
 * 设备码登录与 token 续期。
 *
 * ## 为什么 WorkBuddy 能在 Workers 上登录（而其他 provider 不能）
 *
 * 这是**轮询式设备码**流程，**不需要本地回调监听**：
 *
 * ```
 * ① POST /v2/plugin/auth/state?platform=CLI → 拿 state + authUrl
 * ② 用户在浏览器打开 authUrl 完成授权
 * ③ GET  /v2/plugin/auth/token?state=...    → 轮询，未完成时业务码非 0
 * ④ GET  /v2/plugin/login/account?state=... → 拿 uid / nickname
 * ```
 *
 * Workers 没有 listen socket，所以「起本地端口收 OAuth 回调」那类 provider
 * （CodeArts / LobsterAI / TRAE / Raccoon）在这里**整体不可行**。
 * WorkBuddy 的轮询式流程是它能落地 serverless 的前提之一（AGENTS.md §2.5）。
 *
 * ## 登录状态放在 DO 里，不放内存
 *
 * `state` 的有效期是分钟级，而 Worker isolate 随时可能被回收。
 * 故登录会话必须持久化 —— 否则「发起登录」与「轮询结果」可能落在不同 isolate，
 * 表现为「轮询永远说 state 未知」（Go 侧进程内 map 在多实例下就是这个问题）。
 */

import { callUpstream, classify, isGatewayAuthRejection, buddyRevocationMessage, UpstreamError } from './client.js'
import { resolveDeviceToken } from './device-token.js'
import {
  CLIENT_VERSION,
  INTL_DESKTOP_VERSION,
  clientIdentityHeaders,
  desktopUserAgent,
  randomHex32,
  type HeaderMap,
  type UpstreamRealm,
} from './headers.js'

/** 登录用的默认桌面端 RPC UA（CN 5.13.1 / CLI 2.185.0，淘汰旧 CLI/2.63.2 CodeBuddy/2.63.2）。 */
export const LOGIN_UA = desktopUserAgent('cn')

/** 归一化认证域（仅 'global' 走国际版，其余一律归入 'cn'）。 */
function normalizeAuthRealm(realm: string): UpstreamRealm {
  return realm.trim().toLowerCase() === 'global' ? 'global' : 'cn'
}

/** 认证域对应的前端主机名（用于 X-Domain）。 */
function authDomainHost(realm: UpstreamRealm): string {
  return realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn'
}

/** 设备码与续期共用的桌面端 RPC 基础头（不发浏览器 Origin/Referer/X-Requested-With）。 */
function rpcBaseHeaders(realm: UpstreamRealm): HeaderMap {
  return {
    Accept: 'application/json, text/plain, */*',
    'User-Agent': desktopUserAgent(realm),
    'X-Product': 'SaaS',
    'X-Request-ID': randomHex32(),
    ...clientIdentityHeaders(realm),
  }
}

/** 未鉴权/未落库端点的 X-No-* 哨兵头（真机值为字符串 'true'）。 */
function sentinelNoHeaders(includeAuth: boolean): HeaderMap {
  return {
    ...(includeAuth ? { 'X-No-Authorization': 'true' } : {}),
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true',
  }
}

/** POST /v2/plugin/auth/state 请求头（真机仅 POST 带 Content-Type，有令牌时注入 X-Device-Token）。 */
function stateHeaders(realm: UpstreamRealm, uid?: string): HeaderMap {
  const tok = resolveDeviceToken({ realm, uid })
  return {
    ...rpcBaseHeaders(realm),
    'Content-Type': 'application/json',
    'X-Domain': authDomainHost(realm),
    'X-Custom-Channel-Id': 'unknown',
    ...(tok ? { 'X-Device-Token': tok } : {}),
    ...sentinelNoHeaders(true),
  }
}

/** GET /v2/plugin/auth/token 请求头（真机不含 Content-Type 与 X-Domain，换票阶段必须带 X-Device-Token）。 */
function tokenHeaders(realm: UpstreamRealm, uid?: string): HeaderMap {
  const tok = resolveDeviceToken({ realm, uid })
  return {
    ...rpcBaseHeaders(realm),
    ...(tok ? { 'X-Device-Token': tok } : {}),
    ...sentinelNoHeaders(true),
  }
}

/** GET /v2/plugin/login/account 请求头（已持 Bearer，无 X-No-Authorization）。 */
function accountHeaders(realm: UpstreamRealm, accessToken: string): HeaderMap {
  return {
    ...rpcBaseHeaders(realm),
    'X-Domain': authDomainHost(realm),
    ...sentinelNoHeaders(false),
    ...(accessToken === '' ? {} : { Authorization: `Bearer ${accessToken}` }),
  }
}

/**
 * 按真机实测补齐授权链接参数：
 * - 两侧均补 `version`（CN `5.13.1` / GL `5.12.5`，已存在不覆盖）；
 * - 仅 CN（`platform=workbuddy`）补 `loginSessionId`（UUIDv4，已存在不覆盖）。
 */
export function decorateAuthUrl(rawUrl: string, realm: string, loginSessionId?: string): string {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  const normalized = normalizeAuthRealm(realm)
  const version = normalized === 'global' ? INTL_DESKTOP_VERSION : CLIENT_VERSION
  if (!u.searchParams.has('version') || u.searchParams.get('version') === '') {
    u.searchParams.set('version', version)
  }
  if (normalized === 'cn' && (!u.searchParams.has('loginSessionId') || u.searchParams.get('loginSessionId') === '')) {
    const sid = loginSessionId !== undefined && loginSessionId !== '' ? loginSessionId : crypto.randomUUID()
    u.searchParams.set('loginSessionId', sid)
  }
  return u.toString()
}

/** 登录 state 的有效期：5 分钟（对齐 IDE 的 5×60s 轮询上限）。 */
export const LOGIN_STATE_TTL_MS = 5 * 60 * 1000

/** 一次性登录会话（持久化在 DO storage 里）。 */
export interface LoginSession {
  state: string
  authUrl: string
  realm: string
  createdAt: number
  /** 完成后的凭据（未完成时为空）。 */
  credential?: LoginCredential
}

/** 登录得到的凭据。 */
export interface LoginCredential {
  accessToken: string
  refreshToken: string
  /** 绝对过期时刻（epoch ms）。 */
  expiresAt: number
  domain: string
  uid: string
  enterpriseId: string
  nickname: string
  realm: string
}

/** 登录流程的错误（带可读原因，便于面板展示）。 */
export class LoginError extends Error {
  readonly stage: 'state' | 'token' | 'account' | 'invalid'
  constructor(stage: LoginError['stage'], message: string) {
    super(message)
    this.name = 'LoginError'
    this.stage = stage
  }
}

/** 各 realm 的设备码端点与 Origin（CN 用 platform=workbuddy，GL 用 platform=workbuddy-ai）。 */
export function loginEndpoints(base: string, realm: string): { state: string; token: string; account: string; origin: string } {
  const normalized = normalizeAuthRealm(realm)
  const platform = normalized === 'global' ? 'workbuddy-ai' : 'workbuddy'
  const origin = normalized === 'global' ? 'https://www.workbuddy.ai' : 'https://www.workbuddy.cn'
  return {
    state: `${base}/v2/plugin/auth/state?platform=${platform}`,
    token: `${base}/v2/plugin/auth/token?state=`,
    account: `${base}/v2/plugin/login/account?state=`,
    origin,
  }
}

/**
 * 第 ① 步：发起设备授权，拿 state + authUrl。
 *
 * 幂等、无副作用、**不消耗任何配额**（本项目出口验证探针用的就是这个端点）。
 */
export async function startLogin(input: { chatBase: string; realm: string; uid?: string }): Promise<{ state: string; authUrl: string }> {
  const normalized = normalizeAuthRealm(input.realm)
  const ep = loginEndpoints(input.chatBase, normalized)
  const headers = stateHeaders(normalized, input.uid)

  const res = await callUpstream<{ state?: unknown; authUrl?: unknown }>({
    method: 'POST',
    url: ep.state,
    headers,
    body: '{}',
    timeoutMs: 15_000,
  })

  if (!res.ok || res.envelope === undefined) {
    // 上游可能在失败信封里也附带授权材料，不把原始响应转发给面板。
    throw new LoginError('state', `发起登录失败（HTTP ${res.httpStatus}，业务码 ${res.envelope?.code ?? '未知'}）`)
  }

  const data = res.envelope.data
  const state = typeof data?.state === 'string' ? data.state : ''
  const rawAuthUrl = typeof data?.authUrl === 'string' ? data.authUrl : ''
  if (state === '' || rawAuthUrl === '') {
    throw new LoginError('state', '上游缺少授权会话或登录地址，请稍后重试。')
  }
  return { state, authUrl: decorateAuthUrl(rawAuthUrl, normalized) }
}

/**
 * 第 ③④ 步：轮询 token，成功后取账号信息。
 *
 * @returns 未完成时返回 `undefined`（**不是错误** —— 用户还没点授权是正常状态）
 *
 * ⚠️ 判据纪律：`auth/token` 未完成时返回的**业务码非 0**，而不是 HTTP 错误。
 * 故必须用 `callUpstream` 裸接口看信封，不能靠 `res.ok` 判断。
 */
export async function pollLogin(input: {
  chatBase: string
  realm: string
  state: string
  uid?: string
}): Promise<LoginCredential | undefined> {
  const normalized = normalizeAuthRealm(input.realm)
  const ep = loginEndpoints(input.chatBase, normalized)
  const headers = tokenHeaders(normalized, input.uid)

  const res = await callUpstream<{
    accessToken?: unknown
    refreshToken?: unknown
    expiresIn?: unknown
    domain?: unknown
  }>({
    method: 'GET',
    url: `${ep.token}${encodeURIComponent(input.state)}`,
    headers,
    timeoutMs: 15_000,
  })

  // 未完成：业务码非 0 → 继续轮询
  if (res.envelope !== undefined && res.envelope.code !== 0) {
    return undefined
  }
  if (!res.ok || res.envelope === undefined) {
    // 网络抖动也按「还没好」处理，不当作致命错误（用户可能只是还没点）
    return undefined
  }

  const data = res.envelope.data
  const accessToken = typeof data?.accessToken === 'string' ? data.accessToken : ''
  if (accessToken === '') return undefined

  const refreshToken = typeof data?.refreshToken === 'string' ? data.refreshToken : ''
  const domain = typeof data?.domain === 'string' ? data.domain : ''
  const expiresIn = typeof data?.expiresIn === 'number' ? data.expiresIn : 0

  // 取账号信息（失败不阻塞：token 已拿到，缺展示名而已）
  let uid = ''
  let nickname = ''
  let enterpriseId = ''
  try {
    const acctRes = await callUpstream<{ uid?: unknown; nickname?: unknown; enterpriseId?: unknown }>({
      method: 'GET',
      url: `${ep.account}${encodeURIComponent(input.state)}`,
      headers: accountHeaders(normalized, accessToken),
      timeoutMs: 15_000,
    })
    const acct = acctRes.envelope?.data
    uid = typeof acct?.uid === 'string' ? acct.uid : ''
    nickname = typeof acct?.nickname === 'string' ? acct.nickname : ''
    enterpriseId = typeof acct?.enterpriseId === 'string' ? acct.enterpriseId : ''
  } catch {
    // 静默跳过：账号信息缺失不影响 token 可用性
  }

  if (uid === '') {
    throw new LoginError('account', '登录成功但拿不到 uid（账号信息获取失败，请重试）')
  }

  return {
    accessToken,
    refreshToken,
    // ⚠️ expiresIn 缺省时**不编造**：置 0 让续期逻辑用 JWT 兜底，而不是假装还有一小时。
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0,
    domain,
    uid,
    nickname,
    enterpriseId,
    realm: input.realm,
  }
}

/**
 * uid 合法性校验（**安全边界**）。
 *
 * ⚠️ uid 来自上游响应，会被用作 DO storage 的 key。
 * 不校验就使用，构造出的异常 uid 可能污染其他账号的数据。
 * 实测腾讯侧 uid 是 UUID 形态，故只放行 `[A-Za-z0-9_-]` 且长度 ≤ 64。
 *
 * Go 侧记录过同型风险的更严重形态：uid 曾被直接拼进**文件名**，
 * 构成路径穿越（`workbuddy-../../evil.json`）。这里虽然不落文件系统，
 * 但作为 KV key 同样要守边界。
 */
/**
 * uid 是否可作为存储 key。
 *
 * ## ⚠️ 为什么允许冒号（实测踩到）
 *
 * 原规则只允许 `[A-Za-z0-9_-]`，于是 **CodeArts 的 uid 被拒**
 * （它的 uid 形如 `ak:HSTAGZBUB301TH1GN1V9`，是
 * 「AK 前缀 + access_key_id」的形态）。
 * 用户看到的是「uid 含非法字符，已拒绝」，但那个 uid 是**上游给的**、
 * 用户无法更改 —— 等于这家供应商永远导不进来。
 *
 * 本项目自己的存储 key 规则本来就允许冒号
 * （多供应商用 `${provider}:${uid}` 做前缀，见 index.ts 的 storageUid），
 * 故冒号在这里是安全的：它只出现在我们自己控制的 key 里，
 * 不会被用作 SQL 标识符或路径。
 *
 * 仍然拒绝的字符：空白、引号、斜杠、反斜杠、控制字符 ——
 * 那些会破坏 key 的可用性或日志可读性。
 */
export function isValidUid(uid: string): boolean {
  if (uid === '' || uid.length > 128) return false
  // 允许字母数字、下划线、连字符、冒号（CodeArts 的 AK 前缀形态）
  return /^[A-Za-z0-9_:-]+$/.test(uid)
}

/** 仅用于发现冲突。未经验证的声明不能用于确认身份或选择要更新的账号。 */
function refreshSubject(token: string): string | undefined {
  const parts = token.split('.')
  const payload = parts[1]
  if (parts.length !== 3 || !payload || payload.length > 65_536) return undefined
  try {
    const raw = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (ch) => ch.charCodeAt(0))))
    return typeof claims?.sub === 'string' && claims.sub.trim() ? claims.sub.trim() : undefined
  } catch {
    // 旧版和不透明凭据没有可比对的声明，保留原续期行为。
    return undefined
  }
}

export class RefreshIdentityMismatchError extends Error {
  constructor() {
    super('续期响应与当前账号身份不一致，已拒绝写入。请核对账号并重新登录。')
    this.name = 'RefreshIdentityMismatchError'
  }
}

/**
 * 续期 access token。
 *
 * ## 两个必须守住的点（Go 侧实测教训）
 *
 * 1. **终态判定要结构化**：`refresh token` 失效（401/403 或 message 含
 *    `expired`/`invalid`）是**终态**，必须停止重试并提示重新登录。
 *    把它当可重试会让调度器无限打上游。
 * 2. **`expiresIn` 缺省不编造**：Go 侧把「缺省或 >10 年」视为脏值保留旧值。
 *    这里同样：非法值返回 0，让调用方知道「不知道何时过期」。
 */
export async function refreshCredential(input: {
  chatBase: string
  realm: string
  refreshToken: string
  accessToken: string
  uid: string
  enterpriseId: string
}): Promise<{ accessToken: string; refreshToken: string; expiresAt: number; domain: string }> {
  if (input.refreshToken.trim() === '') {
    throw new UpstreamError({
      kind: 'auth_error',
      httpStatus: 0,
      message: '没有 refreshToken，需要重新登录',
      detail: 'refreshToken is empty',
    })
  }

  const normalized = normalizeAuthRealm(input.realm)
  const deviceToken = resolveDeviceToken({ realm: normalized, uid: input.uid })
  const headers: HeaderMap = {
    ...rpcBaseHeaders(normalized),
    'Content-Type': 'application/json',
    'X-Domain': authDomainHost(normalized),
    Authorization: `Bearer ${input.accessToken}`,
    // ⚠️ 安全红线：X-Refresh-Token 只能出现在续期请求里（Go 侧 headers.go:214 明确记录）
    'X-Refresh-Token': input.refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
    'X-User-Id': input.uid.replace(/^workbuddy:/, ''),
    ...(deviceToken ? { 'X-Device-Token': deviceToken } : {}),
  }
  if (input.enterpriseId !== '') headers['X-Enterprise-Id'] = input.enterpriseId

  const res = await callUpstream<{
    accessToken?: unknown
    refreshToken?: unknown
    expiresIn?: unknown
    domain?: unknown
  }>({
    method: 'POST',
    url: `${input.chatBase}/v2/plugin/auth/token/refresh`,
    headers,
    // 与 WorkBuddy 5.13.1 真机抓包一致：POST 续期带空对象 '{}'（Content-Length: 2）
    body: '{}',
    timeoutMs: 30_000,
  })

  const code = res.envelope?.code
  const msg = res.envelope?.msg ?? ''

  // 防误杀（同步 workbuddy2api-hub v2.6.1 #92）：边缘网关/CDN 瞬时返回裸 HTML 401/403（无业务 JSON 信封、
  // 无 invalid_grant/revoked）属于路由/网关抖动，按临时 waf_blocked 重试，绝不误判为 refreshToken 吊销。
  const isBareHtmlAuthEdge =
    res.envelope === undefined
    && (res.httpStatus === 401 || res.httpStatus === 403)
    && !/invalid_grant|revoked|refresh_token_expired/i.test(res.raw)
    && (isGatewayAuthRejection(res.httpStatus, res.raw) || /^\s*(?:<!doctype\s+html|<html\b)/i.test(res.raw))
  if (isBareHtmlAuthEdge) {
    throw new UpstreamError({
      kind: 'waf_blocked',
      httpStatus: res.httpStatus,
      message: `续期命中网关边缘 HTML ${res.httpStatus} 拦截（暂不标记需重登，稍后重试）：${res.raw.slice(0, 120)}`,
      detail: res.raw.slice(0, 400),
    })
  }

  // 终态判据精细化（对齐 Magpie workbuddy 0.2.89，plugins#2156）：
  // 12153 是 WorkBuddy 所有续期失败的通用包裹码，上游瞬时故障（如 idsvc context deadline exceeded）
  // 也会返回 HTTP 401/500 + code=12153。**仅**明确含 `invalid_grant` / `revoked` / `refresh_token_expired`
  // 才属于不可逆吊销终态；其余非吊销 12153/10000 或未说明吊销的 401/403 一律标为 `refresh_unsure`，
  // 交由上层走 1/2/4/8/16 分钟指数退避，连续多次仍失败才标待重登，避免瞬时抖动一棍子把好号打死。
  // 单号终态和池级计数分开判定。12153 只信业务消息，不能把诊断字段当成吊销证据。
  const reason = code === 12153 ? buddyRevocationMessage(res.raw) : msg || res.raw
  const isRevoked = hasRevocationSignal(reason, code === 12153 || res.httpStatus === 401 || res.httpStatus === 403)

  if (isRevoked) {
    throw new UpstreamError({
      kind: 'auth_error',
      httpStatus: res.httpStatus,
      code: typeof code === 'number' ? code : undefined,
      message: `refresh_revoked: refreshToken 已被吊销（常见原因：多端并发刷新或异地重新登录），账号已标记为不可续期，请重新登录：${msg || res.raw.slice(0, 120)}`,
      detail: res.raw.slice(0, 400), raw: res.raw,
    })
  }

  // 非吊销的 12153 / 10000 或非 5xx/408/425/429 的 4xx 拒收：归为可退避重试的 `refresh_unsure`
  const isUnsureCode = code === 12153 || code === 10000
  const isUnsureStatus =
    !res.ok &&
    res.httpStatus >= 400 &&
    res.httpStatus < 500 &&
    res.httpStatus !== 408 &&
    res.httpStatus !== 425 &&
    res.httpStatus !== 429
  if (isUnsureCode || isUnsureStatus || code === 401 || code === 403) {
    throw new UpstreamError({
      kind: 'auth_error',
      httpStatus: res.httpStatus,
      code: typeof code === 'number' ? code : undefined,
      message: `refresh_unsure: 上游暂拒续期（非吊销，稍后退避重试）：${msg || (code === 12153 ? '12153' : res.raw.slice(0, 120))}`,
      detail: (code === 12153 ? msg : res.raw).slice(0, 400),
    })
  }

  if (!res.ok || res.envelope === undefined) {
    const c = classify(res.httpStatus, res.raw)
    throw new UpstreamError({
      kind: c.kind,
      httpStatus: res.httpStatus,
      code: c.code,
      message: `续期失败（${c.kind}）：${c.msg || res.raw.slice(0, 120)}`,
      detail: res.raw.slice(0, 400),
    })
  }

  const data = res.envelope.data
  const accessToken = typeof data?.accessToken === 'string' ? data.accessToken : ''
  if (accessToken === '') {
    throw new UpstreamError({
      kind: 'auth_error',
      httpStatus: res.httpStatus,
      message: '续期响应里没有 accessToken，需要重新登录',
      detail: res.raw.slice(0, 400),
    })
  }

  if (normalized === 'cn') {
    const subject = refreshSubject(accessToken)
    if (subject !== undefined && subject !== input.uid) throw new RefreshIdentityMismatchError()
  }
  const expiresIn = typeof data?.expiresIn === 'number' ? data.expiresIn : 0
  // ⚠️ 缺省或异常大的 expiresIn 视为脏值 → 0（表示「不知道」），不编造一个假的过期时间。
  const MAX_REASONABLE_SECONDS = 10 * 365 * 24 * 3600
  const validExpires = expiresIn > 0 && expiresIn < MAX_REASONABLE_SECONDS

  return {
    accessToken,
    refreshToken: typeof data?.refreshToken === 'string' && data.refreshToken !== '' ? data.refreshToken : input.refreshToken,
    expiresAt: validExpires ? Date.now() + expiresIn * 1000 : 0,
    domain: typeof data?.domain === 'string' ? data.domain : '',
  }
}

/** 距过期不足此时间即视为需要续期（Go 侧 `RefreshSkew = 10min`）。 */
export const REFRESH_SKEW_MS = 10 * 60 * 1000

/** 是否需要续期。`expiresAt === 0`（未知）恒为 true —— 宁可多续一次也不要打到 401。 */
export function needsRefresh(expiresAt: number, now: number): boolean {
  if (expiresAt <= 0) return true
  return expiresAt - now <= REFRESH_SKEW_MS
}

/**
 * 判断续期错误是否属于明确的 refresh token 吊销/不可续期终态（`invalid_grant` / `revoked`）。
 * 命中后后台保活应立即持久化标记 `nonRenewable` + `refreshRevoked` 并停止无效重试。
 *
 * ⚠️ 严格收窄：WorkBuddy 的 `code=12153` 只要文案不含 `invalid_grant` / `revoked`
 *（如 `refresh_unsure: ... context deadline exceeded`），**绝不**返回 true，
 * 而是交给 {@link isRefreshUnsureError} 走指数退避。
 */
export function isRefreshRevokedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (error instanceof UpstreamError) {
    if (error.code === 12153) return hasRevocationSignal(businessMessage(error))
    // callUpstream 截断超大响应时，detail 只有不完整的原文片段，不能作为吊销证据。
    if (error.kind === 'network') return false
    if (error.kind === 'unknown' && error.code === undefined) return hasRevocationSignal(message)
  }
  const detail = error instanceof Error ? (error as { detail?: unknown }).detail : undefined
  return hasRevocationSignal(detail ? message + ' ' + String(detail) : message)
}

/** 媒体等接口可能用通用文案包装错误，信封完整时只取该业务码对应的消息。 */
function businessMessage(error: UpstreamError): string {
  if (error.businessMessage !== undefined) return error.businessMessage
  if (/^\s*refresh_unsure:/i.test(error.message)) return ''
  // 兼容直接构造的类型化错误。含 JSON 的展示文本或不完整信封不能回退到文本搜索。
  if (/[{<]/.test(error.detail)) return buddyRevocationMessage(error.detail)
  return /[{<]/.test(error.message) ? '' : error.message
}

function hasRevocationSignal(text: string, allowRevoked = true): boolean {
  if (/refresh_unsure:|\b(?:no|not|never|without)\s+(?:(?:been|an?|any)\s+)?(?:evidence\s+of\s+)?["']?(?:invalid_grant|(?:(?:refresh[_ ]?)?token[_ ]+|refresh_)?(?:revoked|expired))\b/i.test(text)) return false
  // 同时识别布尔字段和后置否定，不能凭 invalid_grant 等片段直接认定吊销。
  if (/(?:revoked|invalid_grant|refresh_token_expired)["']?\s*(?:[:=]\s*|(?:is|was|has(?: been)?)\s+)?(?:["']?(?:false|0)|(?:not|never)\s+(?:been\s+)?(?:detected|found|present|triggered))\b/i.test(text)) return false
  if (/\binvalid_grant\b|\brefresh_token_expired\b|refreshToken 已被吊销|refresh_token\s*已失效/i.test(text)) return true
  return allowRevoked && (
    /\brefresh_revoked\b|\b(?:session|(?:refresh[_ ]?)?token)[_ ]+(?:(?:has been|was|is)\s+)?revoked\b/i.test(text) ||
    /(?:^|[:：]\s*)revoked[.!]?$/i.test(text.trim())
  )
}

export function isRevokedBuddyResponse(raw: string): boolean {
  return hasRevocationSignal(buddyRevocationMessage(raw))
}

/** 池级门禁比单号判据更窄。不能从日志或显示文案中猜业务码。 */
export function isConfirmedBuddyRevocation(code: number | undefined, error: unknown): boolean {
  if (code !== 12153) return false
  if (error instanceof UpstreamError) return error.code === code && hasRevocationSignal(businessMessage(error))
  const message = error instanceof Error ? error.message : String(error ?? '')
  return hasRevocationSignal(message)
}

/**
 * 判断续期错误是否属于「非吊销瞬时拒收」（对齐 Magpie `signInUnsure`）。
 *
 * 覆盖：
 * - WorkBuddy `refresh_unsure:`（含无吊销文案的 `12153` / `10000` / 4xx 拒收）；
 * - 带 `code === 12153` 或 `code === 10000` 且非 `invalid_grant`/`revoked` 的 `UpstreamError`。
 * 排除：网络中断、429、5xx（由普通重试处理）、缺少 refreshToken 的显式错误。
 */
export function isRefreshUnsureError(error: unknown): boolean {
  if (isRefreshRevokedError(error)) return false
  const text =
    error instanceof Error
      ? `${error.message} ${String((error as { detail?: unknown }).detail ?? '')}`
      : String(error ?? '')
  if (/没有\s*refreshToken/i.test(text)) return false
  if (/refresh_unsure:/i.test(text)) return true
  if (error instanceof UpstreamError) {
    if (error.code === 12153 || error.code === 10000) return true
    if (
      error.kind === 'auth_error' &&
      error.httpStatus >= 400 &&
      error.httpStatus < 500 &&
      error.httpStatus !== 408 &&
      error.httpStatus !== 425 &&
      error.httpStatus !== 429
    ) {
      return true
    }
  }
  return false
}

/** 非吊销续期失败 / 刚续期后偶发 401 的指数退避阶梯：1 / 2 / 4 / 8 / 16 分钟（对齐 Magpie 0.2.89/0.2.90）。 */
export const REFRESH_BACKOFF_STEPS_MS: readonly number[] = [
  1 * 60_000,
  2 * 60_000,
  4 * 60_000,
  8 * 60_000,
  16 * 60_000,
]

/** 退避最大单步等待上限（30 分钟，兜底防超界）。 */
export const REFRESH_BACKOFF_MAX_MS = 30 * 60_000

/** 同一原因连续失败达此次数（历经 1+2+4+8+16=31 分钟后第 6 次）才标记待重登。 */
export const REFRESH_UNSURE_SAME_LIMIT = 6

/** 变化文案累计连续失败达此次数才标记待重登。 */
export const REFRESH_UNSURE_TOTAL_LIMIT = 12

/** 计算第 `streak` 次失败（1-based）后的退避等待毫秒数：1/2/4/8/16 分钟（上限 30 分钟）。 */
export function computeRefreshBackoffWaitMs(streak: number): number {
  const idx = Math.max(1, Math.floor(streak)) - 1
  if (idx < REFRESH_BACKOFF_STEPS_MS.length) {
    return REFRESH_BACKOFF_STEPS_MS[idx]!
  }
  return Math.min(60_000 * 2 ** idx, REFRESH_BACKOFF_MAX_MS)
}

/** 归一化失败文案指纹（去掉随机 request id / 十六进制串 / 数字，使同一类错误能正确累加）。 */
export function normalizeRefreshErrorSignature(reason: string): string {
  return reason
    .toLowerCase()
    .replace(/[0-9a-f-]*\d[0-9a-f-]*/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
}

export interface RefreshBackoffSnapshot {
  streak: number
  sameStreak: number
  signature: string
  backoffUntil: number
  kind?: 'unsure_refresh' | 'post_refresh_401'
}

export interface RefreshBackoffStepResult extends RefreshBackoffSnapshot {
  /** 本次是否命中已有退避窗而被去重（未推进计数、不重复触发）。 */
  deduped: boolean
  /** 本次计算的退避等待毫秒数（已标待重登时为 0）。 */
  waitMs: number
  /** 是否达到阈值，应当标记 `needsRelogin = true`（非 `refreshRevoked`，后续成功可自动摘帽）。 */
  shouldMarkRelogin: boolean
}

/**
 * 推进一次「非吊销 12153 / 刚续期后偶发 401」指数退避状态机（纯函数）。
 *
 * - 退避窗口内并发撞上的失败只记一次（`deduped: true`），避免 8 个并发请求瞬间把计数打满；
 * - 第 1~5 次分别退避 1 / 2 / 4 / 8 / 16 分钟，`shouldMarkRelogin = false`；
 * - 同文案第 6 次（或不同文案累计第 12 次）返回 `shouldMarkRelogin = true`。
 */
export function advanceRefreshBackoff(
  prev: Partial<RefreshBackoffSnapshot> | undefined,
  input: { now: number; kind: 'unsure_refresh' | 'post_refresh_401'; reason: string },
): RefreshBackoffStepResult {
  const prevUntil = typeof prev?.backoffUntil === 'number' && Number.isFinite(prev.backoffUntil) ? prev.backoffUntil : 0
  const prevStreak = typeof prev?.streak === 'number' && Number.isFinite(prev.streak) && prev.streak > 0 ? Math.floor(prev.streak) : 0
  const prevSame = typeof prev?.sameStreak === 'number' && Number.isFinite(prev.sameStreak) && prev.sameStreak > 0 ? Math.floor(prev.sameStreak) : 0
  const prevSig = typeof prev?.signature === 'string' ? prev.signature : ''

  if (prevUntil > input.now && prevStreak > 0) {
    return {
      streak: prevStreak,
      sameStreak: prevSame,
      signature: prevSig,
      backoffUntil: prevUntil,
      kind: prev?.kind ?? input.kind,
      deduped: true,
      waitMs: Math.max(0, prevUntil - input.now),
      shouldMarkRelogin: false,
    }
  }

  const sig = normalizeRefreshErrorSignature(`${input.kind}:${input.reason}`)
  const streak = prevStreak + 1
  const sameStreak = prevSig !== '' && prevSig === sig ? prevSame + 1 : 1
  const shouldMarkRelogin =
    sameStreak >= REFRESH_UNSURE_SAME_LIMIT || streak >= REFRESH_UNSURE_TOTAL_LIMIT
  const waitMs = shouldMarkRelogin ? 0 : computeRefreshBackoffWaitMs(streak)

  return {
    streak,
    sameStreak,
    signature: sig,
    backoffUntil: shouldMarkRelogin ? 0 : input.now + waitMs,
    kind: input.kind,
    deduped: false,
    waitMs,
    shouldMarkRelogin,
  }
}

/** 单飞刷新结果缓存上限（防无界增长）。 */
const REFRESH_SINGLEFLIGHT_CACHE_LIMIT = 512
/** 单飞刷新结果缓存有效期（ms）：覆盖携带刚轮换旧 refreshToken 的晚到并发请求。 */
const REFRESH_SINGLEFLIGHT_CACHE_TTL_MS = 15_000
/** 单飞刷新底层独立超时（ms）：避免第一个调用方断连取消信号打断共享刷新。 */
const REFRESH_SINGLEFLIGHT_TIMEOUT_MS = 30_000

const refreshInflight = new Map<string, Promise<unknown>>()
const refreshResultCache = new Map<string, { cred: unknown; expiresAt: number }>()

/** 淘汰过期或超上限的单飞成功缓存条目（Map 维持插入序）。 */
function pruneRefreshResultCache(now: number): void {
  for (const [k, v] of refreshResultCache) {
    if (v.expiresAt <= now) refreshResultCache.delete(k)
  }
  while (refreshResultCache.size > REFRESH_SINGLEFLIGHT_CACHE_LIMIT) {
    const oldest = refreshResultCache.keys().next().value
    if (oldest === undefined) break
    refreshResultCache.delete(oldest)
  }
}

/** 将等待方信号绑定到共享 Promise，仅取消自身等待而不打断底层刷新。 */
function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

export function cloneCredForCaller<T extends { refreshToken?: string; accessToken?: string }>(cred: T): T {
  const anyCred = cred as T & { extras?: Record<string, string> }
  if (anyCred.extras !== undefined && typeof anyCred.extras === 'object' && anyCred.extras !== null) {
    return { ...cred, extras: { ...anyCred.extras } }
  }
  return { ...cred }
}

/** 两层续期共用同一快照键。实际存储分片优先于凭据里的历史字段，键仅用于进程内比较。 */
export function refreshSnapshotKey(
  id: string, uid: string,
  cred: { refreshToken?: string; accessToken?: string; extras?: Record<string, string> },
  storageRealm?: string,
): string {
  if (id !== 'buddy' && id !== 'workbuddy') return `${id}:${uid}:${cred.refreshToken || cred.accessToken || ''}`
  const realm = storageRealm || cred.extras?.realm || (id === 'buddy' ? 'cn' : 'global')
  return JSON.stringify([id, realm, uid, cred.accessToken, cred.refreshToken, cred.extras?.enterpriseId ?? ''])
}

/**
 * 带 singleflight 合并与短期成功缓存的凭据刷新封装。
 *
 * - 仅同一快照合并并发刷新；
 * - 底层使用独立 `AbortSignal.timeout(30_000)`，调用方断连仅取消自身等待；
 * - 成功后短期缓存 15s（上限 512 条），避免携带同一枚刚轮换旧 `refreshToken`
 *   的晚到请求重复刷新触发 `invalid_grant` / `refreshRevoked` 误杀好号。
 */
export async function refreshWithSingleflight<TCred extends { refreshToken?: string; accessToken?: string }>(
  provider: { readonly id: string; refresh?: (cred: TCred, signal: AbortSignal, storageUid?: string, storageRealm?: string) => Promise<TCred> },
  uid: string,
  credential: TCred,
  signal: AbortSignal,
  storageRealm?: string,
): Promise<TCred> {
  if (typeof provider.refresh !== 'function') {
    throw new Error(`供应商 ${provider.id} 未实现 refresh`)
  }
  const now = Date.now()
  pruneRefreshResultCache(now)

  const key = refreshSnapshotKey(provider.id, uid, credential, storageRealm)

  const cached = refreshResultCache.get(key)
  if (cached !== undefined && cached.expiresAt > now) {
    // 刷新命中序，降低热点旧键被淘汰概率；返回浅拷贝防调用方原地改 extras 污染缓存
    refreshResultCache.delete(key)
    refreshResultCache.set(key, cached)
    return cloneCredForCaller(cached.cred as TCred)
  }

  let task = refreshInflight.get(key) as Promise<TCred> | undefined
  if (task === undefined) {
    const refreshFn = provider.refresh.bind(provider)
    task = (async (): Promise<TCred> => {
      try {
        const fresh = await refreshFn(credential, AbortSignal.timeout(REFRESH_SINGLEFLIGHT_TIMEOUT_MS), uid, storageRealm)
        const finishedAt = Date.now()
        pruneRefreshResultCache(finishedAt)
        refreshResultCache.set(key, {
          cred: fresh,
          expiresAt: finishedAt + REFRESH_SINGLEFLIGHT_CACHE_TTL_MS,
        })
        if (refreshResultCache.size > REFRESH_SINGLEFLIGHT_CACHE_LIMIT) {
          const oldest = refreshResultCache.keys().next().value
          if (oldest !== undefined) refreshResultCache.delete(oldest)
        }
        return fresh
      } finally {
        refreshInflight.delete(key)
      }
    })()
    refreshInflight.set(key, task)
  }

  return cloneCredForCaller(await awaitWithAbort(task, signal))
}

/** 仅供测试：清空 singleflight 在途表与短期成功缓存。 */
export function resetRefreshSingleflightForTest(): void {
  refreshInflight.clear()
  refreshResultCache.clear()
}
