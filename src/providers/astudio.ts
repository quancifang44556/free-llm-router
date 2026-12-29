/**
 * AStudio（科大讯飞 Astron Studio）供应商适配器。
 *
 * 100% 纯 Web Standard 实现（无 `node:*` / `Buffer` / `process.env`），
 * 适用于 Cloudflare Workers 与 Node 22+ 无头环境。
 *
 * ## 协议概览（源自 `@magpie-community/opencode-astudio-auth`）
 *
 * - **模型调用**：`POST https://astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1/responses`
 *   （OpenAI Responses 协议，`Authorization: Bearer <modelBearerToken>` + `clientType` / `studioVersion` 头 + `user: <uid>`）。
 *   首次调用前尽力执行 `POST .../billing-migration/api/migration/start`（5s 内幂等迁移）。
 *   流前窥探 `no valid authorization` 并转 429 `insufficient_quota`，同时将 Responses SSE 逐帧转为 OpenAI Chat Completions SSE。
 * - **模型目录**：`GET https://astronstudio-api-volces-prod.xf-yun.com/api/v1/model-manager/models`
 *   + `EXTRA_CATALOG` 补位（网关在役但目录接口滞后的模型）+ `BOOTSTRAP` 兜底。
 * - **凭据与换发**：支持直接粘贴桌面端 `astron-session.json`、或 `modelBearerToken` + 可选网页 Cookie
 *   （`ssoSessionId` + `accountId` + `token`）；仅有网页会话时可通过 `POST auth/bearer-token` 纯 HTTP 换发 3 年有效 JWT。
 * - **积分余额**：`points/balance` + `membership/me` + 60 天 `points/details?direction=CREDIT`
 *   双池（通用积分 + 星火积分），按先到期先扣反推最早到期批次。
 * - **每日签到**：严格以当日 `points/details?direction=CREDIT` `GRANT 每日登录赠送` 流水为唯一实证；
 *   未发放时读 `client-popups/pending` 精筛 `DAILY_REWARD_DIALOG` → `POST client-popups/complete` → 轮询流水验证入账。
 */

import { sseFrame } from './anthropic.js'
import { ProviderError } from './types.js'
import type {
  ChatRequest,
  CheckinResult,
  Provider,
  ProviderBalance,
  ProviderCredential,
  ProviderModel,
} from './types.js'

export const ASTUDIO_PROVIDER_ID = 'astudio'
export const ASTUDIO_MODEL_GATEWAY_BASE = 'https://astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1'
export const ASTUDIO_MODEL_MANAGER_URL = 'https://astronstudio-api-volces-prod.xf-yun.com/api/v1/model-manager/models'
export const ASTUDIO_BILLING_MIGRATION_URL =
  'https://astronstudio-api-volces-prod.xf-yun.com/billing-migration/api/migration/start'
export const ASTUDIO_STUDIO_API_BASE = 'https://agent.xfyun.cn/xingchen-studio/'

const CLIENT_TYPE = '21'
const STUDIO_VERSION = '3.5.5'
const META_TIMEOUT_MS = 15_000
const CHAT_TIMEOUT_MS = 180_000
const MIGRATION_TIMEOUT_MS = 5_000
const CHECKIN_LEDGER_POLLS = 4
const CHECKIN_LEDGER_POLL_MS = 800
const CST_OFFSET_MS = 8 * 3600_000
const PEEK_BYTES = 64 * 1024
const NO_ORDER_RE = /no valid authorization/i
const PENDING_EXCHANGE_TOKEN = '__astudio_pending_exchange__'

/** 裸令牌判别式：仅认显式 `astudio:` 前缀，避免误抢其他家的 JWT。 */
export const ASTUDIO_BARE_TOKEN_PATTERN = /^astudio:[A-Za-z0-9._-]{16,}$/i

const EXTRA_ACCOUNT_ID = 'accountId'
const EXTRA_SESSION_TOKEN = 'sessionToken'
const EXTRA_SSO_SESSION_ID = 'ssoSessionId'

export const ASTUDIO_BOOTSTRAP_MODELS: readonly ProviderModel[] = [
  { id: 'astronclaw-auto', name: 'Auto', contextWindow: 262_144, maxOutput: 32_768, supportsImage: false, isFree: false },
  { id: 'spark-x2.6', name: 'Spark-X2.6', contextWindow: 262_144, maxOutput: 32_768, supportsImage: false, isFree: false },
  { id: 'spark-x2.6-4b', name: 'Spark-X2.6-Lite', contextWindow: 1_048_576, maxOutput: 110_000, supportsImage: false, isFree: true },
  { id: 'spark-x2.5', name: 'Spark-X2.5', contextWindow: 262_144, maxOutput: 32_768, supportsImage: false, isFree: false },
  { id: 'xopglm52', name: 'GLM-5.2', contextWindow: 1_048_576, maxOutput: 32_768, supportsImage: false, isFree: false },
  { id: 'xopdeepseekv4pro0813', name: 'DeepSeek-V4-Pro', contextWindow: 1_048_576, maxOutput: 32_768, supportsImage: false, isFree: false },
  { id: 'xopdsv4flash0731in', name: 'DeepSeek-V4-Flash', contextWindow: 1_048_576, maxOutput: 32_768, supportsImage: false, isFree: false },
  { id: 'xdeepseek-flash-in', name: 'DeepSeek-V4.1-Flash', contextWindow: 1_048_576, maxOutput: 100_000, supportsImage: false, isFree: false, reasoningEfforts: ['high', 'max'], canDisableThinking: true },
  { id: 'zhipu/glm-5.4', name: 'GLM-5.4', contextWindow: 1_048_576, maxOutput: 100_000, supportsImage: false, isFree: false, reasoningEfforts: ['high', 'max'], canDisableThinking: true },
  { id: 'zhipu/glm-5.3', name: 'GLM-5.3', contextWindow: 1_048_576, maxOutput: 100_000, supportsImage: false, isFree: false, reasoningEfforts: ['high', 'max'], canDisableThinking: true },
  { id: 'zhipu/glm-5.3-flash', name: 'GLM-5.3-Flash', contextWindow: 1_048_576, maxOutput: 100_000, supportsImage: false, isFree: false, reasoningEfforts: ['high', 'max'], canDisableThinking: true },
  { id: 'moonshot/kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', contextWindow: 1_048_576, maxOutput: 100_000, supportsImage: false, isFree: false, reasoningEfforts: ['high', 'max'], canDisableThinking: true },
]

/** 网关已接受但 `/model-manager/models` 滞后的补位条目。 */
const EXTRA_CATALOG: readonly ProviderModel[] = ASTUDIO_BOOTSTRAP_MODELS.slice(7)

const migratedKeys = new Map<string, Promise<boolean>>()
const MIGRATED_KEYS_MAX = 512

export function resetAStudioMigrationCache(): void {
  migratedKeys.clear()
}

// ─────────────────────────── 基础工具 ───────────────────────────

function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = source[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return undefined
}

function unwrapObject(input: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data', 'astudio', 'auth']) {
    const nested = input[key]
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return input
}

function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n
  const mask = 0xffffffffffffffffn
  for (const byte of new TextEncoder().encode(input)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & mask
  }
  return hash.toString(16)
}

/** 纯 Web Standard 解析 HS256 JWT payload 中的 `uid`（不验签，仅用于标识与迁移）。 */
export function uidFromAStudioToken(token: string): string {
  try {
    const part = token.split('.')[1]
    if (!part) return ''
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const bin = atob(padded)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const claims = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
    const uid = claims['uid'] ?? claims['user_id'] ?? claims['sub']
    return uid != null ? String(uid).trim() : ''
  } catch {
    return ''
  }
}

interface AStudioCookieSession {
  accountId: string
  token?: string
  ssoSessionId?: string
}

function sessionFromCredential(credential: ProviderCredential): AStudioCookieSession | undefined {
  const accountId = (credential.extras[EXTRA_ACCOUNT_ID] ?? '').trim()
  const token = (credential.extras[EXTRA_SESSION_TOKEN] ?? '').trim()
  const ssoSessionId = (credential.extras[EXTRA_SSO_SESSION_ID] ?? '').trim()
  if (accountId === '' || (token === '' && ssoSessionId === '')) return undefined
  return {
    accountId,
    ...(token !== '' ? { token } : {}),
    ...(ssoSessionId !== '' ? { ssoSessionId } : {}),
  }
}

export function buildAStudioCookieHeader(session: AStudioCookieSession): string {
  const parts: string[] = []
  if (session.ssoSessionId) parts.push(`ssoSessionId=${session.ssoSessionId}`, `sso_sessionid=${session.ssoSessionId}`)
  if (session.accountId) parts.push(`account_id=${session.accountId}`)
  if (session.token) parts.push(`token=${session.token}`)
  return parts.join('; ')
}

function cstStamp(ms: number): string {
  const d = new Date(ms + CST_OFFSET_MS)
  const p2 = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`
}

const cstDayStart = (ms: number): number => Math.floor((ms + CST_OFFSET_MS) / 86_400_000) * 86_400_000 - CST_OFFSET_MS
const cstDayOf = (ms: number): number => Math.floor((ms + CST_OFFSET_MS) / 86_400_000)
const parseCst = (s: string): number => Date.parse(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}+08:00`)

function sleepMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const onAbort = () => { clearTimeout(t); reject(signal.reason) }
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// ─────────────────────────── 凭据识别与解析 ───────────────────────────

export function looksLikeAStudioCredential(input: Record<string, unknown>): boolean {
  if (input['astudio'] !== null && typeof input['astudio'] === 'object' && !Array.isArray(input['astudio'])) {
    return true
  }
  const src = unwrapObject(input)
  const providerTag = readString(input, ['provider'])?.toLowerCase() ?? readString(src, ['provider'])?.toLowerCase()
  if (providerTag === ASTUDIO_PROVIDER_ID) return true
  // 独有字段：astron-session.json 的 modelBearerToken / ssoSessionId，或 acode 的 experimental_bearer_token
  if (readString(src, ['modelBearerToken', 'experimental_bearer_token', 'ssoSessionId', 'sso_sessionid']) !== undefined) {
    return true
  }
  const meta =
    src['metadata'] !== null && typeof src['metadata'] === 'object' && !Array.isArray(src['metadata'])
      ? (src['metadata'] as Record<string, unknown>)
      : undefined
  const sess =
    (src['session'] !== null && typeof src['session'] === 'object' && !Array.isArray(src['session'])
      ? (src['session'] as Record<string, unknown>)
      : meta?.['session'] !== null && typeof meta?.['session'] === 'object' && !Array.isArray(meta?.['session'])
        ? (meta!['session'] as Record<string, unknown>)
        : undefined)
  if (sess !== undefined && readString(sess, ['ssoSessionId', 'sso_sessionid']) !== undefined) return true
  const flat = JSON.stringify(input).toLowerCase()
  return flat.includes('astronstudio-api-volces-prod.xf-yun.com') || flat.includes('agent.xfyun.cn/xingchen-studio')
}

export function parseCredential(input: unknown): ProviderCredential {
  if (typeof input === 'string') {
    const trimmed = input.trim().replace(/^["']|["']$/g, '')
    const token = trimmed.toLowerCase().startsWith('astudio:') ? trimmed.slice('astudio:'.length).trim() : trimmed
    if (token.length < 16 || token.length > 4096) {
      throw new ProviderError({
        provider: ASTUDIO_PROVIDER_ID,
        message: 'AStudio 凭据需要有效的 modelBearerToken（或桌面端 astron-session.json）',
      })
    }
    const uid = uidFromAStudioToken(token) || `astudio-${fnv1a64Hex(token).slice(0, 12)}`
    return {
      provider: ASTUDIO_PROVIDER_ID,
      uid,
      accessToken: token,
      refreshToken: '',
      expiresAt: 0,
      nickname: `AStudio (${uid})`,
      extras: {},
    }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      message: 'AStudio 凭据必须是 JSON 对象（如 astron-session.json）或 modelBearerToken 字符串',
    })
  }
  const root = input as Record<string, unknown>
  const src = unwrapObject(root)
  if (src['banned'] === true || root['banned'] === true) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 401,
      message: '该 AStudio 账号在会话文件中已标记为封禁（banned=true）',
    })
  }
  const meta =
    src['metadata'] !== null && typeof src['metadata'] === 'object' && !Array.isArray(src['metadata'])
      ? (src['metadata'] as Record<string, unknown>)
      : root['metadata'] !== null && typeof root['metadata'] === 'object' && !Array.isArray(root['metadata'])
        ? (root['metadata'] as Record<string, unknown>)
        : undefined
  const sessObj =
    src['session'] !== null && typeof src['session'] === 'object' && !Array.isArray(src['session'])
      ? (src['session'] as Record<string, unknown>)
      : meta !== undefined && meta['session'] !== null && typeof meta['session'] === 'object' && !Array.isArray(meta['session'])
        ? (meta['session'] as Record<string, unknown>)
        : undefined

  // 若用户传入整行 Cookie 字符串，解析其中的 ssoSessionId / account_id / token
  const cookieRaw = readString(src, ['cookie', 'cookies']) ?? readString(root, ['cookie', 'cookies'])
  const cookieMap: Record<string, string> = {}
  if (cookieRaw !== undefined) {
    for (const part of cookieRaw.split(/;\s*/)) {
      const idx = part.indexOf('=')
      if (idx > 0) cookieMap[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
    }
  }

  const accountId =
    (sessObj !== undefined ? readString(sessObj, ['accountId', 'account_id']) : undefined) ??
    readString(src, ['accountId', 'account_id']) ??
    readString(root, ['accountId', 'account_id']) ??
    cookieMap['account_id']
  const ssoSessionId =
    (sessObj !== undefined ? readString(sessObj, ['ssoSessionId', 'sso_sessionid']) : undefined) ??
    readString(src, ['ssoSessionId', 'sso_sessionid']) ??
    readString(root, ['ssoSessionId', 'sso_sessionid']) ??
    cookieMap['ssoSessionId'] ??
    cookieMap['sso_sessionid']
  const sessionToken =
    (sessObj !== undefined ? readString(sessObj, ['token', 'sessionToken']) : undefined) ??
    readString(src, ['sessionToken', 'session_token']) ??
    (readString(src, ['modelBearerToken']) !== undefined ? readString(src, ['token']) : undefined) ??
    cookieMap['token']

  const rawModelToken = readString(src, [
    'modelBearerToken',
    'experimental_bearer_token',
    'accessToken',
    'access_token',
    'key',
  ]) ?? (ssoSessionId === undefined ? readString(src, ['token']) : undefined)

  const hasWebSession = accountId !== undefined && (ssoSessionId !== undefined || sessionToken !== undefined)
  if (rawModelToken === undefined && !hasWebSession) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      message:
        'AStudio 凭据缺少 `modelBearerToken`（也缺少可换发模型令牌的网页会话 `accountId` + `ssoSessionId`/`token`）；请粘贴 `astron-session.json`',
    })
  }
  const accessToken = rawModelToken !== undefined
    ? (rawModelToken.toLowerCase().startsWith('astudio:') ? rawModelToken.slice('astudio:'.length).trim() : rawModelToken)
    : PENDING_EXCHANGE_TOKEN
  if (accessToken !== PENDING_EXCHANGE_TOKEN && accessToken.length > 4096) {
    throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, message: 'AStudio modelBearerToken 异常过长' })
  }

  const tokenUid = accessToken !== PENDING_EXCHANGE_TOKEN ? uidFromAStudioToken(accessToken) : ''
  const uid =
    tokenUid ||
    readString(src, ['uid']) ||
    (meta !== undefined ? readString(meta, ['uid']) : undefined) ||
    accountId ||
    `astudio-${fnv1a64Hex(accessToken).slice(0, 12)}`
  const nickname =
    readString(src, ['nickname', 'name']) ??
    readString(root, ['nickname', 'name']) ??
    `AStudio (${uid})`

  const extras: Record<string, string> = {}
  if (accountId !== undefined) extras[EXTRA_ACCOUNT_ID] = accountId
  if (sessionToken !== undefined) extras[EXTRA_SESSION_TOKEN] = sessionToken
  if (ssoSessionId !== undefined) extras[EXTRA_SSO_SESSION_ID] = ssoSessionId

  return {
    provider: ASTUDIO_PROVIDER_ID,
    uid,
    accessToken,
    refreshToken: '',
    expiresAt: 0,
    nickname,
    extras,
  }
}

// ─────────────────────────── 账号面接口（Cookie 会话） ───────────────────────────

async function studioJson(
  path: string,
  session: AStudioCookieSession,
  signal: AbortSignal,
  options: { method?: string; body?: Record<string, unknown>; operation?: string } = {},
): Promise<unknown> {
  const operation = options.operation ?? path
  let res: Response
  try {
    res = await fetch(new URL(path, ASTUDIO_STUDIO_API_BASE).toString(), {
      method: options.method ?? 'GET',
      headers: {
        accept: 'application/json',
        clientType: CLIENT_TYPE,
        studioVersion: STUDIO_VERSION,
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        cookie: buildAStudioCookieHeader(session),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]),
      redirect: 'error',
    })
  } catch (error) {
    if (signal.aborted) throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, message: '请求已被客户端取消' })
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      retryable: true,
      message: `AStudio ${operation}网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 401,
      message: `AStudio 网页会话已失效（HTTP ${res.status}），请更新 astron-session.json / Cookie`,
    })
  }
  const text = await res.text().catch(() => '')
  let payload: Record<string, unknown>
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('non-object')
    payload = parsed as Record<string, unknown>
  } catch {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: res.status >= 400 ? res.status : 502,
      retryable: res.status >= 500,
      message: `AStudio ${operation}返回非 JSON（HTTP ${res.status}）`,
    })
  }
  const desc = typeof payload['desc'] === 'string' ? payload['desc'] : ''
  const code = payload['code']
  if (!res.ok || payload['flag'] === false || (code !== undefined && code !== 0)) {
    if (code === 80000 || /重新登录/.test(desc)) {
      throw new ProviderError({
        provider: ASTUDIO_PROVIDER_ID,
        httpStatus: 401,
        message: 'AStudio 网页会话已失效（code=80000），请重新获取网页会话 Cookie',
      })
    }
    const said = desc || String(payload['message'] ?? payload['msg'] ?? '')
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: res.status >= 400 ? res.status : 502,
      retryable: res.status >= 500 || res.status === 429,
      message: `AStudio ${operation}失败（HTTP ${res.status}${said !== '' ? `：${said.slice(0, 180)}` : ''}）`,
    })
  }
  return payload['data']
}

/** 用网页会话纯 HTTP 换发 3 年有效期的 `modelBearerToken`（桌面端同款端点）。 */
export async function exchangeAStudioModelToken(
  session: AStudioCookieSession,
  signal: AbortSignal,
): Promise<string> {
  const data = (await studioJson('auth/bearer-token', session, signal, {
    method: 'POST',
    operation: '换发模型凭据',
  })) as Record<string, unknown> | undefined
  const token = typeof data?.['modelBearerToken'] === 'string' ? data['modelBearerToken'].trim() : ''
  if (token === '') {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 502,
      message: 'AStudio 换发模型凭据失败：响应未包含 modelBearerToken',
    })
  }
  return token
}

async function resolveModelBearerToken(credential: ProviderCredential, signal: AbortSignal): Promise<string> {
  const cachedExtra = (credential.extras['modelBearerToken'] ?? '').trim()
  if (cachedExtra !== '' && cachedExtra !== PENDING_EXCHANGE_TOKEN) {
    return cachedExtra
  }
  if (credential.accessToken !== '' && credential.accessToken !== PENDING_EXCHANGE_TOKEN) {
    return credential.accessToken
  }
  const session = sessionFromCredential(credential)
  if (session === undefined) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 401,
      message: 'AStudio 缺少 modelBearerToken 且无可用网页会话换发',
    })
  }
  const token = await exchangeAStudioModelToken(session, signal)
  credential.accessToken = token
  credential.extras['modelBearerToken'] = token
  return token
}

/** 新计费迁移：每个 `(uid, token 短指纹)` 进程内尽力执行一次，失败不阻断且允许后续重试。 */
async function ensureBillingMigrated(token: string, uid: string): Promise<void> {
  if (token === '' || uid === '') return
  const key = `${uid}:${fnv1a64Hex(token).slice(0, 12)}`
  let task = migratedKeys.get(key)
  if (task === undefined) {
    if (migratedKeys.size >= MIGRATED_KEYS_MAX) {
      const oldest = migratedKeys.keys().next().value
      if (oldest !== undefined) migratedKeys.delete(oldest)
    }
    task = (async () => {
      const deadline = Date.now() + MIGRATION_TIMEOUT_MS
      const idempotencyKey = crypto.randomUUID()
      for (let attempt = 0; attempt < 3; attempt++) {
        const remain = deadline - Date.now()
        if (remain <= 0) return false
        try {
          const res = await fetch(ASTUDIO_BILLING_MIGRATION_URL, {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
              'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify({ user_id: uid }),
            signal: AbortSignal.timeout(remain),
            redirect: 'error',
          })
          await res.text().catch(() => {})
          if (res.ok) return true
          if (res.status !== 408 && res.status !== 425 && res.status !== 429 && res.status < 500) return false
        } catch {
          // 忽略网络错误，尽力迁移
        }
      }
      return false
    })()
    migratedKeys.set(key, task)
  }
  const ok = await task
  if (!ok && migratedKeys.get(key) === task) {
    migratedKeys.delete(key)
  }
}

// ─────────────────────────── 模型目录 ───────────────────────────

function modelFromCatalog(m: Record<string, unknown>): ProviderModel | undefined {
  const id = typeof m['slug'] === 'string' ? m['slug'].trim() : ''
  if (id === '') return undefined
  const modalities = Array.isArray(m['input_modalities']) ? (m['input_modalities'] as unknown[]) : []
  const supportsImage = modalities.includes('image')
  const rawLevels = Array.isArray(m['supported_reasoning_levels'])
    ? (m['supported_reasoning_levels'] as Array<{ effort?: unknown }>)
    : []
  const allEfforts = rawLevels
    .map((l) => (typeof l?.effort === 'string' ? l.effort.trim().toLowerCase() : ''))
    .filter((e) => e !== '')
  const canDisableThinking = allEfforts.includes('none')
  const efforts = allEfforts.filter((e) => e !== 'none')
  const badge = m['badge'] as { text?: { en?: unknown } } | undefined
  const isFree = badge?.text?.en === 'Free'
  const ctx = typeof m['context_window'] === 'number' && m['context_window'] > 0 ? m['context_window'] : 0
  const maxOut = typeof m['max_output_tokens'] === 'number' && m['max_output_tokens'] > 0 ? m['max_output_tokens'] : 32_768
  return {
    id,
    name: typeof m['display_name'] === 'string' && m['display_name'].trim() !== '' ? m['display_name'].trim() : id,
    contextWindow: ctx,
    maxOutput: maxOut,
    supportsImage,
    isFree,
    ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
    ...(canDisableThinking ? { canDisableThinking: true } : {}),
  }
}

export async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const token = await resolveModelBearerToken(credential, signal)
  let res: Response
  try {
    res = await fetch(ASTUDIO_MODEL_MANAGER_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]),
      redirect: 'error',
    })
  } catch (error) {
    if (signal.aborted) throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, message: '请求已被客户端取消' })
    return ASTUDIO_BOOTSTRAP_MODELS.map((m) => ({ ...m }))
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 401,
      message: `AStudio 拒绝了当前凭据（HTTP ${res.status}），请更新凭据或重新登录`,
    })
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    return ASTUDIO_BOOTSTRAP_MODELS.map((m) => ({ ...m }))
  }
  const body = (await res.json().catch(() => null)) as { data?: { models?: unknown } } | null
  const list = Array.isArray(body?.data?.models) ? (body!.data!.models as Array<Record<string, unknown>>) : []
  if (list.length === 0) return ASTUDIO_BOOTSTRAP_MODELS.map((m) => ({ ...m }))

  const seenSlugs = new Set(list.map((m) => (typeof m['slug'] === 'string' ? m['slug'] : '')))
  const out: ProviderModel[] = []
  for (const raw of list) {
    if (raw['visibility'] === 'hidden' || raw['supported_in_api'] === false) continue
    const parsed = modelFromCatalog(raw)
    if (parsed !== undefined) out.push(parsed)
  }
  for (const extra of EXTRA_CATALOG) {
    if (!seenSlugs.has(extra.id)) out.push({ ...extra })
  }
  return out.length > 0 ? out : ASTUDIO_BOOTSTRAP_MODELS.map((m) => ({ ...m }))
}

// ─────────────────────────── OpenAI Chat ↔ Responses 协议转换 ───────────────────────────

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p !== null && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('')
  }
  return ''
}

export function buildAStudioResponsesPayload(
  model: string,
  body: Record<string, unknown>,
  uid: string,
): Record<string, unknown> {
  const rawMessages = Array.isArray(body['messages']) ? (body['messages'] as Array<Record<string, unknown>>) : []
  const instructionsParts: string[] = []
  const input: Array<Record<string, unknown>> = []

  for (const m of rawMessages) {
    const role = String(m['role'] ?? 'user')
    if (role === 'system' || role === 'developer') {
      const txt = textOf(m['content']).trim()
      if (txt !== '') instructionsParts.push(txt)
      continue
    }
    if (role === 'tool') {
      const callId = typeof m['tool_call_id'] === 'string' ? m['tool_call_id'] : ''
      if (callId !== '') {
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output: textOf(m['content']),
        })
      }
      continue
    }
    if (role === 'assistant') {
      const txt = textOf(m['content'])
      if (txt !== '') {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: txt }],
        })
      }
      if (Array.isArray(m['tool_calls'])) {
        for (const rawTc of m['tool_calls']) {
          if (rawTc === null || typeof rawTc !== 'object') continue
          const tc = rawTc as Record<string, unknown>
          const fn = (tc['function'] ?? {}) as Record<string, unknown>
          const name = typeof fn['name'] === 'string' ? fn['name'] : ''
          if (name === '') continue
          const args = typeof fn['arguments'] === 'string' ? fn['arguments'] : JSON.stringify(fn['arguments'] ?? {})
          input.push({
            type: 'function_call',
            call_id: typeof tc['id'] === 'string' && tc['id'] !== '' ? tc['id'] : `call_${crypto.randomUUID().slice(0, 12)}`,
            name,
            arguments: args,
          })
        }
      }
      continue
    }
    // user（支持文本与图片）
    const content = m['content']
    if (typeof content === 'string') {
      input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] })
    } else if (Array.isArray(content)) {
      const parts: Array<Record<string, unknown>> = []
      for (const p of content) {
        if (typeof p === 'string') {
          parts.push({ type: 'input_text', text: p })
        } else if (p !== null && typeof p === 'object') {
          const rec = p as Record<string, unknown>
          if ((rec['type'] === 'text' || rec['type'] === 'input_text') && typeof rec['text'] === 'string') {
            parts.push({ type: 'input_text', text: rec['text'] })
          } else if (rec['type'] === 'image_url' || rec['type'] === 'input_image') {
            const rawUrl =
              typeof rec['image_url'] === 'string'
                ? rec['image_url']
                : rec['image_url'] !== null && typeof rec['image_url'] === 'object'
                  ? (rec['image_url'] as { url?: unknown }).url
                  : undefined
            if (typeof rawUrl === 'string' && rawUrl !== '') {
              parts.push({ type: 'input_image', image_url: rawUrl })
            }
          }
        }
      }
      if (parts.length > 0) input.push({ type: 'message', role: 'user', content: parts })
    }
  }

  const payload: Record<string, unknown> = {
    model,
    input,
    stream: true,
    ...(uid !== '' ? { user: uid } : {}),
  }
  if (instructionsParts.length > 0) payload['instructions'] = instructionsParts.join('\n\n')
  const maxTokens = body['max_output_tokens'] ?? body['max_completion_tokens'] ?? body['max_tokens']
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
    payload['max_output_tokens'] = Math.floor(maxTokens)
  }
  if (typeof body['temperature'] === 'number') payload['temperature'] = body['temperature']
  if (typeof body['top_p'] === 'number') payload['top_p'] = body['top_p']

  const rawEffort =
    typeof body['reasoning_effort'] === 'string'
      ? body['reasoning_effort'].trim()
      : body['reasoning'] !== null && typeof body['reasoning'] === 'object' && typeof (body['reasoning'] as { effort?: unknown }).effort === 'string'
        ? (body['reasoning'] as { effort: string }).effort.trim()
        : ''
  if (rawEffort !== '') payload['reasoning'] = { effort: rawEffort }

  if (Array.isArray(body['tools']) && (body['tools'] as unknown[]).length > 0) {
    const tools: Array<Record<string, unknown>> = []
    for (const rawTool of body['tools']) {
      if (rawTool === null || typeof rawTool !== 'object') continue
      const t = rawTool as Record<string, unknown>
      const fn = t['function'] !== null && typeof t['function'] === 'object' ? (t['function'] as Record<string, unknown>) : t
      const name = typeof fn['name'] === 'string' ? fn['name'].trim() : ''
      if (name === '') continue
      tools.push({
        type: 'function',
        name,
        ...(typeof fn['description'] === 'string' ? { description: fn['description'] } : {}),
        parameters:
          fn['parameters'] !== null && typeof fn['parameters'] === 'object'
            ? fn['parameters']
            : { type: 'object', properties: {} },
      })
    }
    if (tools.length > 0) {
      payload['tools'] = tools
      if (body['tool_choice'] !== undefined) {
        const tc = body['tool_choice']
        if (typeof tc === 'string') {
          payload['tool_choice'] = tc
        } else if (tc !== null && typeof tc === 'object') {
          const tcObj = tc as Record<string, unknown>
          const fnName =
            typeof tcObj['name'] === 'string'
              ? tcObj['name']
              : tcObj['function'] !== null && typeof tcObj['function'] === 'object' && typeof (tcObj['function'] as { name?: unknown }).name === 'string'
                ? (tcObj['function'] as { name: string }).name
                : ''
          if (fnName !== '') payload['tool_choice'] = { type: 'function', name: fnName }
        }
      }
    }
  }
  return payload
}

function noOrderMessageOf(value: unknown): string | undefined {
  const v = (value !== null && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const errRaw = v['error'] ?? (v['response'] !== null && typeof v['response'] === 'object' ? (v['response'] as Record<string, unknown>)['error'] : undefined) ?? v
  const errObj = (typeof errRaw === 'string' ? { message: errRaw } : errRaw !== null && typeof errRaw === 'object' ? errRaw : {}) as Record<string, unknown>
  const msg = typeof errObj['message'] === 'string' ? errObj['message'] : ''
  const code = typeof errObj['code'] === 'string' || typeof errObj['code'] === 'number' ? String(errObj['code']) : ''
  if (NO_ORDER_RE.test(msg) || NO_ORDER_RE.test(code)) return msg || code
  return undefined
}

function checkStreamVerdict(text: string): 'pass' | string | null {
  const events = text.split(/\r?\n\r?\n/)
  events.pop()
  for (const ev of events) {
    let evName = ''
    const dataLines: string[] = []
    for (const line of ev.split(/\r?\n/)) {
      if (line.startsWith('event:')) evName = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
    if (dataLines.length === 0) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(dataLines.join('\n')) as Record<string, unknown>
    } catch {
      return 'pass'
    }
    const type = typeof obj['type'] === 'string' ? obj['type'] : evName
    if (type === 'response.created' || type === 'response.in_progress') continue
    if (type === 'error' || type === 'response.failed') return noOrderMessageOf(obj) ?? 'pass'
    return 'pass'
  }
  return null
}

/** 将 OpenAI Responses SSE 流逐帧实时转换为标准 OpenAI Chat Completions SSE 流。 */
export function responsesSseToChatCompletionsStream(
  upstream: ReadableStream<Uint8Array>,
  model: string,
): ReadableStream<Uint8Array> {
  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buf = ''
  let sentRole = false
  let doneEmitted = false
  let sawToolCall = false
  let nextToolIdx = 0
  const itemIdToToolIdx = new Map<string, number>()

  const makeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: Record<string, unknown>,
  ): Uint8Array =>
    encoder.encode(
      sseFrame(
        JSON.stringify({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage !== undefined ? { usage } : {}),
        }),
      ),
    )

  const handleEventBlock = (rawBlock: string, controller: TransformStreamDefaultController<Uint8Array>): void => {
    let evName = ''
    const dataLines: string[] = []
    for (const rawLine of rawBlock.split(/\r?\n/)) {
      if (rawLine.startsWith('event:')) evName = rawLine.slice(6).trim()
      else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).replace(/^ /, ''))
    }
    if (dataLines.length === 0) return
    const dataStr = dataLines.join('\n').trim()
    if (dataStr === '' || dataStr === '[DONE]') return
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(dataStr) as Record<string, unknown>
    } catch {
      return
    }
    const type = typeof obj['type'] === 'string' ? obj['type'] : evName

    if (!sentRole && type !== 'error' && type !== 'response.failed') {
      sentRole = true
      controller.enqueue(makeChunk({ role: 'assistant' }))
    }

    if (type === 'response.output_text.delta') {
      const delta = typeof obj['delta'] === 'string' ? obj['delta'] : ''
      if (delta !== '') controller.enqueue(makeChunk({ content: delta }))
      return
    }
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const delta = typeof obj['delta'] === 'string' ? obj['delta'] : ''
      if (delta !== '') controller.enqueue(makeChunk({ reasoning_content: delta }))
      return
    }
    if (type === 'response.output_item.added') {
      const item = obj['item'] as Record<string, unknown> | undefined
      if (item?.['type'] === 'function_call') {
        sawToolCall = true
        const idx = nextToolIdx++
        const itemId = typeof item['id'] === 'string' ? item['id'] : `item_${idx}`
        const callId = typeof item['call_id'] === 'string' && item['call_id'] !== '' ? item['call_id'] : itemId
        const name = typeof item['name'] === 'string' ? item['name'] : ''
        itemIdToToolIdx.set(itemId, idx)
        controller.enqueue(
          makeChunk({
            tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: '' } }],
          }),
        )
      }
      return
    }
    if (type === 'response.function_call_arguments.delta') {
      const itemId = typeof obj['item_id'] === 'string' ? obj['item_id'] : ''
      const delta = typeof obj['delta'] === 'string' ? obj['delta'] : ''
      const idx = itemIdToToolIdx.get(itemId)
      if (idx !== undefined && delta !== '') {
        controller.enqueue(makeChunk({ tool_calls: [{ index: idx, function: { arguments: delta } }] }))
      }
      return
    }
    if (type === 'response.output_item.done') {
      const item = obj['item'] as Record<string, unknown> | undefined
      if (item?.['type'] === 'function_call') {
        const itemId = typeof item['id'] === 'string' ? item['id'] : ''
        if (!itemIdToToolIdx.has(itemId)) {
          sawToolCall = true
          const idx = nextToolIdx++
          const callId = typeof item['call_id'] === 'string' && item['call_id'] !== '' ? item['call_id'] : `call_${idx}`
          const name = typeof item['name'] === 'string' ? item['name'] : ''
          const args = typeof item['arguments'] === 'string' ? item['arguments'] : JSON.stringify(item['arguments'] ?? {})
          itemIdToToolIdx.set(itemId || callId, idx)
          controller.enqueue(
            makeChunk({
              tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: args } }],
            }),
          )
        }
      }
      return
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      const resp = obj['response'] as Record<string, unknown> | undefined
      const rawUsage = resp?.['usage'] as Record<string, unknown> | undefined
      let usage: Record<string, unknown> | undefined
      if (rawUsage !== undefined && rawUsage !== null) {
        const inp = Number(rawUsage['input_tokens'] ?? 0) || 0
        const out = Number(rawUsage['output_tokens'] ?? 0) || 0
        const cached = Number((rawUsage['input_tokens_details'] as { cached_tokens?: unknown } | undefined)?.cached_tokens ?? 0) || 0
        usage = {
          prompt_tokens: inp,
          completion_tokens: out,
          total_tokens: Number(rawUsage['total_tokens'] ?? inp + out) || inp + out,
          ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
        }
      }
      const finishReason = type === 'response.incomplete' ? 'length' : sawToolCall ? 'tool_calls' : 'stop'
      controller.enqueue(makeChunk({}, finishReason, usage))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      doneEmitted = true
      return
    }
    if (type === 'error' || type === 'response.failed') {
      const errObj = (obj['error'] ?? (obj['response'] as Record<string, unknown> | undefined)?.['error'] ?? obj) as Record<string, unknown>
      const msg = typeof errObj['message'] === 'string' ? errObj['message'] : JSON.stringify(errObj).slice(0, 240)
      controller.enqueue(encoder.encode(sseFrame(JSON.stringify({ error: { message: msg, type: 'upstream_error' } }))))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      doneEmitted = true
    }
  }

  return upstream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buf += decoder.decode(chunk, { stream: true })
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buf)
          if (match === null) break
          const block = buf.slice(0, match.index)
          buf = buf.slice(match.index + match[0].length)
          handleEventBlock(block, controller)
        }
      },
      flush(controller) {
        const tail = (buf + decoder.decode()).trim()
        if (tail !== '') handleEventBlock(tail, controller)
        if (!doneEmitted) {
          controller.enqueue(makeChunk({}, sawToolCall ? 'tool_calls' : 'stop'))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        }
      },
    }),
  )
}

export async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const token = await resolveModelBearerToken(credential, request.signal)
  const uid = uidFromAStudioToken(token) || credential.uid
  await ensureBillingMigrated(token, uid)

  const payload = buildAStudioResponsesPayload(request.model, request.body, uid)
  let res: Response
  try {
    res = await fetch(`${ASTUDIO_MODEL_GATEWAY_BASE}/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        clientType: CLIENT_TYPE,
        studioVersion: STUDIO_VERSION,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(CHAT_TIMEOUT_MS)]),
    })
  } catch (error) {
    if (request.signal.aborted) {
      throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      retryable: true,
      message: `AStudio 请求网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let noOrder: string | undefined
    try {
      noOrder = noOrderMessageOf(JSON.parse(text))
    } catch {
      if (NO_ORDER_RE.test(text)) noOrder = text.trim().slice(0, 300)
    }
    if (noOrder !== undefined) {
      throw new ProviderError({
        provider: ASTUDIO_PROVIDER_ID,
        httpStatus: 429,
        retryable: true,
        kind: 'credit_exhausted',
        message: `AStudio 当前模型配额不足或无有效订单（${noOrder}）`,
      })
    }
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: res.status,
      retryable: res.status === 429 || res.status === 402 || res.status >= 500,
      message: `AStudio 推理失败（HTTP ${res.status}）：${text.trim().slice(0, 240)}`,
    })
  }
  if (res.body === null) {
    throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, httpStatus: 502, retryable: true, message: 'AStudio 返回空响应流' })
  }

  // 流前窥探：捕获 HTTP 200 流中的 `no valid authorization` 拒绝并转 429
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const held: Uint8Array[] = []
  let peekText = ''
  let verdict: 'pass' | string | null = null
  let done = false
  while (verdict === null) {
    const step = await reader.read()
    if (step.done) { done = true; break }
    held.push(step.value)
    peekText += decoder.decode(step.value, { stream: true })
    verdict = checkStreamVerdict(peekText) ?? (peekText.length > PEEK_BYTES ? 'pass' : null)
  }
  if (verdict === null && done) verdict = checkStreamVerdict(`${peekText}\n\n`) ?? 'pass'
  if (verdict !== 'pass') {
    if (!done) await reader.cancel().catch(() => {})
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 429,
      retryable: true,
      kind: 'credit_exhausted',
      message: `AStudio 当前模型配额已用尽或无有效订单（${verdict}）`,
    })
  }

  const replayed = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of held) controller.enqueue(chunk)
      if (done) controller.close()
    },
    async pull(controller) {
      if (done) return
      const step = await reader.read()
      if (step.done) { done = true; controller.close() }
      else controller.enqueue(step.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })

  return new Response(responsesSseToChatCompletionsStream(replayed, request.model), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store' },
  })
}

// ─────────────────────────── 余额（通用积分 + 星火积分双池） ───────────────────────────

async function readSparkExpiry(
  session: AStudioCookieSession,
  sparkBalance: number,
  signal: AbortSignal,
  nowMs = Date.now(),
): Promise<{ expiry: number; amount: number } | undefined> {
  if (!Number.isFinite(sparkBalance) || sparkBalance <= 0) return undefined
  const startTime = encodeURIComponent(cstStamp(nowMs - 60 * 86_400_000))
  const endTime = encodeURIComponent(cstStamp(nowMs))
  const seen = new Set<string>()
  const grants: Array<{ pts: number; expMs: number }> = []
  for (let page = 1; page <= 10; page++) {
    const data = (await studioJson(
      `points/details?pageNum=${page}&pageSize=50&direction=CREDIT&startTime=${startTime}&endTime=${endTime}`,
      session,
      signal,
      { operation: '获得明细' },
    )) as { items?: unknown } | undefined
    const batch = Array.isArray(data?.items) ? (data!.items as Array<Record<string, unknown>>) : []
    for (const item of batch) {
      const k = JSON.stringify(item)
      if (seen.has(k)) continue
      seen.add(k)
      if (item['assetCode'] !== 'SPARK_POINTS') continue
      const pts = Number(item['amount'])
      const expMs = typeof item['expireTime'] === 'string' ? parseCst(item['expireTime']) : NaN
      if (Number.isFinite(pts) && pts > 0 && Number.isFinite(expMs) && expMs > nowMs) {
        grants.push({ pts, expMs })
      }
    }
    if (batch.length < 50) break
  }
  if (grants.length === 0) return undefined
  // 先到期先扣 ⇒ 余额留在后到期批次中，从晚到早摊算每批剩余
  let left = sparkBalance
  const held = [...grants]
    .sort((a, b) => b.expMs - a.expMs)
    .map((g) => {
      const h = Math.min(g.pts, left)
      left -= h
      return { expMs: g.expMs, held: h }
    })
  let soonest = 0
  let expiring = 0
  for (const g of held) {
    if (g.held <= 0) continue
    if (soonest === 0 || g.expMs < soonest) { soonest = g.expMs; expiring = g.held }
    else if (g.expMs === soonest) expiring += g.held
  }
  return soonest > 0 ? { expiry: soonest, amount: expiring } : undefined
}

export async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const session = sessionFromCredential(credential)
  if (session === undefined) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      message:
        'AStudio 查询积分余额需要网页会话（`accountId` + `ssoSessionId`/`token`）；' +
        '当前仅持有 modelBearerToken（不影响模型对话），请粘贴完整 `astron-session.json` 解锁余额与签到。',
    })
  }
  const bal = (await studioJson('points/balance', session, signal, { operation: '积分余额' })) as Record<string, unknown> | undefined
  if (bal === undefined || bal === null) {
    throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, message: 'AStudio 积分余额返回空数据' })
  }
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  let total = 0
  let earliestExpiry = 0
  let expiring = 0

  if (typeof bal['totalBalance'] === 'number' && Number.isFinite(bal['totalBalance'])) {
    const amt = bal['totalBalance']
    total += amt
    const actAmt = typeof bal['activityBalance'] === 'number' && bal['activityBalance'] > 0 ? bal['activityBalance'] : 0
    const actExp = typeof bal['activityNextExpireTime'] === 'string' ? parseCst(bal['activityNextExpireTime']) : NaN
    const expiry = actAmt > 0 && Number.isFinite(actExp) && actExp > Date.now() ? actExp : 0
    packages.push({ name: '通用积分', amount: amt, expiry })
    if (expiry > 0) { earliestExpiry = expiry; expiring = actAmt }
  }
  if (typeof bal['sparkTotalBalance'] === 'number' && Number.isFinite(bal['sparkTotalBalance'])) {
    const amt = bal['sparkTotalBalance']
    total += amt
    const sparkExp = await readSparkExpiry(session, amt, signal).catch(() => undefined)
    const expiry = sparkExp?.expiry ?? 0
    packages.push({ name: '星火积分', amount: amt, expiry })
    if (expiry > 0 && (earliestExpiry === 0 || expiry < earliestExpiry)) {
      earliestExpiry = expiry
      expiring = sparkExp!.amount
    } else if (expiry > 0 && expiry === earliestExpiry) {
      expiring += sparkExp!.amount
    }
  }
  if (packages.length === 0) {
    throw new ProviderError({ provider: ASTUDIO_PROVIDER_ID, message: 'AStudio 积分余额响应格式无法识别' })
  }
  return { total, expiring, earliestExpiry, packages }
}

// ─────────────────────────── 每日签到（流水实证 + 每日奖励弹窗） ───────────────────────────

async function readDailyGrantLedger(
  session: AStudioCookieSession,
  signal: AbortSignal,
  nowMs = Date.now(),
): Promise<Record<string, unknown> | undefined> {
  const q = `pageNum=1&pageSize=50&direction=CREDIT&startTime=${encodeURIComponent(cstStamp(cstDayStart(nowMs)))}&endTime=${encodeURIComponent(cstStamp(nowMs))}`
  const data = (await studioJson(`points/details?${q}`, session, signal, { operation: '获得明细' })) as { items?: unknown } | undefined
  const items = Array.isArray(data?.items) ? (data!.items as Array<Record<string, unknown>>) : []
  return items.find((i) => i['direction'] === 'CREDIT' && i['operation'] === 'GRANT' && i['reason'] === '每日登录赠送')
}

export async function checkin(credential: ProviderCredential, signal: AbortSignal): Promise<CheckinResult> {
  const session = sessionFromCredential(credential)
  if (session === undefined) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      message: 'AStudio 每日签到需要网页会话（请粘贴完整 `astron-session.json` 或补充 `accountId` + `ssoSessionId`/`token`）',
    })
  }
  const config = (await studioJson('membership/plan-config', session, signal, { operation: '签到配置' })) as {
    dailyLoginEnabled?: unknown
  } | undefined
  if (config?.dailyLoginEnabled === false) {
    return { alreadyDone: false, gained: 0, requiresManual: true, detail: '当前未开放 AStudio 每日登录积分活动' }
  }

  const expiryNote = async (): Promise<string> => {
    try {
      const bal = (await studioJson('points/balance', session, signal, { operation: '积分余额' })) as Record<string, unknown> | undefined
      const sparkAmt = typeof bal?.['sparkTotalBalance'] === 'number' ? bal['sparkTotalBalance'] : 0
      const exp = await readSparkExpiry(session, sparkAmt, signal)
      if (exp === undefined) return ''
      const daysLeft = cstDayOf(exp.expiry) - cstDayOf(Date.now())
      if (daysLeft > 7) return ''
      return `；注意 ${exp.amount} 星火积分${daysLeft <= 0 ? '今天' : ` ${daysLeft} 天内`}到期`
    } catch {
      return ''
    }
  }

  // 1) 流水优先：已有当日 GRANT 行即零写返回已签
  const firstGrant = await readDailyGrantLedger(session, signal)
  if (firstGrant !== undefined) {
    const gained = Math.max(0, Number(firstGrant['amount']) || 0)
    return {
      alreadyDone: true,
      gained,
      detail: `每日登录积分 +${gained || '?'}（今日已发放，流水实证）${await expiryNote()}`,
    }
  }

  // 2) 未发放：仅领取 DAILY_REWARD_DIALOG 弹窗（不碰下载奖/新人礼包等其他弹窗）
  const popups = await studioJson('client-popups/pending', session, signal, { operation: '每日奖励弹窗' })
  const daily = Array.isArray(popups)
    ? (popups as Array<Record<string, unknown>>).find(
        (item) =>
          item['componentType'] === 'DAILY_REWARD_DIALOG' &&
          typeof item['popupId'] === 'number' &&
          Number.isSafeInteger(item['popupId']) &&
          item['popupId'] > 0 &&
          typeof item['instanceKey'] === 'string' &&
          item['instanceKey'].trim() !== '',
      )
    : undefined

  if (daily === undefined) {
    return {
      alreadyDone: false,
      gained: 0,
      requiresManual: true,
      detail: '当日没有待领取的每日登录积分弹窗（可在 AStudio 网页端确认）',
    }
  }

  await studioJson('client-popups/complete', session, signal, {
    method: 'POST',
    operation: '每日奖励领取',
    body: { popupId: daily['popupId'], instanceKey: daily['instanceKey'] },
  })

  // 3) 轮询流水确认入账（未出现流水绝不谎报已签）
  let verified = await readDailyGrantLedger(session, signal)
  for (let i = 0; verified === undefined && i < CHECKIN_LEDGER_POLLS; i++) {
    await sleepMs(CHECKIN_LEDGER_POLL_MS, signal)
    verified = await readDailyGrantLedger(session, signal)
  }
  if (verified !== undefined) {
    const gained = Math.max(0, Number(verified['amount']) || 0)
    return {
      alreadyDone: false,
      gained,
      detail: `每日登录积分 +${gained || '?'}（本次领取，流水实证）${await expiryNote()}`,
    }
  }
  throw new ProviderError({
    provider: ASTUDIO_PROVIDER_ID,
    retryable: true,
    message: '已提交每日奖励弹窗领取，但当日获得流水尚未出现（请稍后重试确认）',
  })
}

/** 若携带网页会话，支持 401 时纯 HTTP 重新换发模型凭据。 */
export async function refresh(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderCredential> {
  const session = sessionFromCredential(credential)
  if (session === undefined) {
    throw new ProviderError({
      provider: ASTUDIO_PROVIDER_ID,
      httpStatus: 401,
      message: 'AStudio 凭据缺少网页会话，无法自动换发新 modelBearerToken，请重新粘贴 astron-session.json',
    })
  }
  const token = await exchangeAStudioModelToken(session, signal)
  const uid = uidFromAStudioToken(token) || credential.uid
  return { ...credential, uid, accessToken: token }
}

export const astudioProvider: Provider = {
  id: ASTUDIO_PROVIDER_ID,
  name: 'AStudio (讯飞星辰)',
  capabilities: {
    login: false,
    listModels: true,
    chat: true,
    balance: true,
    checkin: true,
    loginBlockedReason:
      'AStudio 登录依赖讯飞网页极验/浏览器 Cookie，Workers 无头环境不拉起本机 Chrome；' +
      '请直接粘贴桌面端 `astron-session.json`，或粘贴包含 `modelBearerToken`（及可选 `accountId` + `ssoSessionId`/`token` 网页会话）的 JSON 导入（附网页会话解锁余额、每日签到与自动换发模型令牌）。',
  },
  parseCredential,
  matchesShape(input) {
    return looksLikeAStudioCredential(input)
  },
  bareStringPattern: ASTUDIO_BARE_TOKEN_PATTERN,
  shouldRotate(status, bodyText) {
    return status === 429 || status === 402 || NO_ORDER_RE.test(bodyText)
  },
  listModels,
  chat,
  balance,
  checkin,
  refresh,
}
