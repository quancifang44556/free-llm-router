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

import { callUpstream, classify, isGatewayAuthRejection, UpstreamError } from './client.js'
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
function stateHeaders(realm: UpstreamRealm): HeaderMap {
  const tok = resolveDeviceToken({ realm })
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
function tokenHeaders(realm: UpstreamRealm): HeaderMap {
  const tok = resolveDeviceToken({ realm })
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
export async function startLogin(input: { chatBase: string; realm: string }): Promise<{ state: string; authUrl: string }> {
  const normalized = normalizeAuthRealm(input.realm)
  const ep = loginEndpoints(input.chatBase, normalized)
  const headers = stateHeaders(normalized)

  const res = await callUpstream<{ state?: unknown; authUrl?: unknown }>({
    method: 'POST',
    url: ep.state,
    headers,
    body: '{}',
    timeoutMs: 15_000,
  })

  if (!res.ok || res.envelope === undefined) {
    throw new LoginError('state', `发起登录失败：http=${res.httpStatus} ${res.raw.slice(0, 200)}`)
  }

  const data = res.envelope.data
  const state = typeof data?.state === 'string' ? data.state : ''
  const rawAuthUrl = typeof data?.authUrl === 'string' ? data.authUrl : ''
  if (state === '' || rawAuthUrl === '') {
    throw new LoginError('state', `上游未返回 state/authUrl：${res.raw.slice(0, 200)}`)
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
}): Promise<LoginCredential | undefined> {
  const normalized = normalizeAuthRealm(input.realm)
  const ep = loginEndpoints(input.chatBase, normalized)
  const headers = tokenHeaders(normalized)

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

  // 终态：refresh token 本身失效或被吊销（invalid_grant / revoked）→ 停止重试
  const isRevoked = /invalid_grant|revoked|refresh_token_expired/i.test(`${msg} ${res.raw}`)
  const isTerminal =
    isRevoked ||
    res.httpStatus === 401 ||
    res.httpStatus === 403 ||
    code === 401 ||
    code === 403 ||
    /expired|invalid/i.test(msg)

  if (isTerminal) {
    throw new UpstreamError({
      kind: 'auth_error',
      httpStatus: res.httpStatus,
      code: typeof code === 'number' ? code : undefined,
      message: isRevoked
        ? `refresh_revoked: refreshToken 已被吊销（常见原因：多端并发刷新或异地重新登录），账号已标记为不可续期，请重新登录：${msg || res.raw.slice(0, 120)}`
        : `refreshToken 已失效，需要重新登录：${msg || res.raw.slice(0, 120)}`,
      detail: res.raw.slice(0, 400),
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
 * 命中后后台保活应持久化标记 `nonRenewable` 并停止每小时无效重试。
 */
export function isRefreshRevokedError(error: unknown): boolean {
  const text =
    error instanceof Error
      ? `${error.message} ${String((error as { detail?: unknown }).detail ?? '')}`
      : String(error ?? '')
  return /invalid_grant|refresh_revoked|refresh[_ ]token[_ ]revoked|token has been revoked|refresh_token_expired|refreshToken 已被吊销|refresh[_ ]?token\s*已失效|refreshToken\s*已失效/i.test(
    text,
  )
}
