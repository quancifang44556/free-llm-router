/**
 * Raccoon Work（商汤小浣熊）供应商适配器。
 *
 * ## 协议速览
 *
 * | 用途 | 端点 | 认证 |
 * |---|---|---|
 * | 对话 | `POST {base}/api/web/llm/v2/chat/completions` | `Bearer` + 桌面客户端头族 |
 * | 模型目录 | `GET {base}/api/web/llm/v2/model_catalog` | 同上 |
 * | 余额（只读） | `GET {base}/api/web/points/v1/balance` | 同上 |
 * | 每日签到（300 积分） | `GET {base}/api/web/office/v3/setting_info` | 同上（带桌面客户端头） |
 * | 积分账单 | `GET {base}/api/web/points/v2/bills?type=income` | 同上 |
 * | IAM 会话确认 | `POST {base}/api/web/auth/v1/iam/confirm` | 同上（JWT `iss` 以 `/iam` 结尾时幂等调用） |
 * | 一次性登录奖励 | `POST {base}/api/web/desktop/v1/login/points/grant` | 同上 |
 * | 扫码轮询 | `POST {base}/api/web/auth/v1/login_with_qrcode_code` | 无 |
 * | 续期 | `POST {base}/api/web/auth/v1/refresh` | 无（body 带 refresh_token） |
 *
 * ## 三个必须记住的坑（逐条来自实测）
 *
 * 1. **扫码的 `code` 由客户端自造**：官方桌面端靠 `office-raccoon://auth/callback`
 *    自定义协议回调，而 `/code/authorize` 页面的回调地址是**写死的**、改不成
 *    localhost。实测**任意自造 code 都被接受**并进入 `pending`，服务端只做轮询
 *    查询。⇒ 这就是「轮询式登录能在 Workers 上跑」的根据。**纯 HTTP**。
 * 2. **手机号必须 AES-128-CFB 加密**，密钥是公开常量 `senseraccoon2023`，
 *    输出 `Base64(iv ‖ ciphertext)`。加密错了上游回 `100003 params_encryted_error`。
 * 3. **短信登录路径在 Workers 上不可行**：`send_sms` 要求阿里云滑块验证码
 *    `captcha_param`，缺了回 `100006 captcha_verify_error` ⇒ **只保留扫码路径**。
 *
 * ## 积分语义
 *
 * | 来源 | 金额 | 触发 | 本适配器 |
 * |---|---|---|---|
 * | 新人注册礼包 | 3000 | 注册时服务端自动发 | 不涉及 |
 * | **桌面端登录奖励** | 3000 | `POST …/login/points/grant` | 见 `grantLoginReward`（**一次性**） |
 * | **每日积分** | 300 | `GET /api/web/office/v3/setting_info`（带桌面头触发入账） | ✅ 见 `checkin()` + `/points/v2/bills?type=income` 核对 |
 */

import {
  ProviderError,
  type ChatRequest,
  type CheckinResult,
  type Provider,
  type ProviderBalance,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'
import { base64ToBytes, bytesToBase64, encryptAes128Cfb } from './aes-cfb.js'
import { md5Hex } from './md5.js'
import { renderQrSvg } from './raccoon-qr.js'

// ── 协议常量 ────────────────────────────────────────────────────────

/** API 基址。 */
export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'

/** 认证端点前缀（业务侧）。 */
export const RACCOON_AUTH_PREFIX = '/api/web/auth/v1'
/** IAM 认证端点前缀（新版扫码登录 /auth/mp/qrcode 与 /auth/mp/qrcode/login）。 */
export const RACCOON_IAM_PREFIX = '/api/iam/v1'
/** 新版二维码 URL 携带的默认品牌名（对齐 xiaohuanxiong.com 官网前端）。 */
export const RACCOON_QR_APPNAME = '商汤小浣熊'
/** 推理与模型目录前缀。 */
export const RACCOON_LLM_PREFIX = '/api/web/llm/v2'
/** 积分余额端点前缀（v1）。 */
export const RACCOON_POINTS_PREFIX = '/api/web/points/v1'
/** 积分账单端点前缀（v2）。 */
export const RACCOON_POINTS_V2_PREFIX = '/api/web/points/v2'
/** 桌面端办公配置前缀（v3，含每日 300 积分自动触发端点 setting_info）。 */
export const RACCOON_OFFICE_V3_PREFIX = '/api/web/office/v3'
/** 桌面端端点前缀（含一次性登录奖励）。 */
export const RACCOON_DESKTOP_PREFIX = '/api/web/desktop/v1'

/**
 * 手机号传输层加密密钥（**公开常量**，`src/raccoon.ts:36-43`）。
 *
 * ⚠️ 客户端把它硬编码在前端 bundle 里，只用于防止手机号明文出现在日志/代理里，
 * **不是安全边界**（与其它家的 AccessKey 同性质）。
 */
export const RACCOON_PHONE_CIPHER_SECRET = 'senseraccoon2023'

/**
 * 续期兜底提前窗口（秒，向后兼容旧常量导出）。
 *
 * 实际提前量改由 {@link computeRaccoonRefreshLeadMs} 按 token 生命周期 20%
 * 并夹逼在 `[30min, 7d]` 内计算，避免 30 天（720h）长寿命 token 过早或过晚续期。
 */
export const RACCOON_TOKEN_REFRESH_WINDOW_SECONDS = 300

/** 默认令牌总寿命（30 天 / 720h，用于 JWT 缺 iat/nbf 时的兜底估算）。 */
export const RACCOON_DEFAULT_TOKEN_LIFETIME_MS = 30 * 24 * 3600_000

/** 提前续期占令牌总寿命的比例（20%）。 */
export const RACCOON_REFRESH_LEAD_RATIO = 0.2

/** 提前续期下限（30 分钟）。 */
export const RACCOON_REFRESH_MIN_LEAD_MS = 30 * 60_000

/** 提前续期上限（7 天）。 */
export const RACCOON_REFRESH_MAX_LEAD_MS = 7 * 24 * 3600_000

/**
 * `session_capped` 检测阈值（300 秒）。
 *
 * 当 refresh 返回的新 access_token 剩余寿命仍小于 300s 时，说明上游会话总时长已触顶，
 * 继续循环刷新只会造成无限续期风暴，需在凭据 `extras.session_capped` 打标止损。
 */
export const RACCOON_SESSION_CAPPED_THRESHOLD_MS = 300_000

/** 请求超时（毫秒）。 */
export const RACCOON_REQUEST_TIMEOUT_MS = 60_000

/** 扫码轮询间隔（毫秒）。与客户端一致（`src/raccoon.ts:57-58`）。 */
export const RACCOON_QR_POLL_INTERVAL_MS = 2_000

/** 扫码状态机的状态值。 */
export const RACCOON_QR_STATUS = {
  pending: 'pending',
  logging: 'logging',
  canceled: 'canceled',
  expired: 'expired',
  success: 'success',
} as const

/**
 * 客户端平台标识（对齐官方桌面端 v1.3.0：`desktop-windows-x64`）。
 *
 * `desktop/v1/login/points/grant`、`office/v3/setting_info` 与 `llm/v2/chat/completions`
 * 均强依赖官方桌面端头族，缺失或裸发 Node `undici` UA 易触发 `200109` 非官方客户端风控。
 */
export const RACCOON_CLIENT_PLATFORM = 'desktop-windows-x64'
/** 客户端版本（带 `v` 前缀，对齐官方桌面端 v1.3.0）。 */
export const RACCOON_CLIENT_VERSION = 'v1.3.0'
/** 客户端包名标识。 */
export const RACCOON_CLIENT_NAME = '@raccoon/office-desktop'
/** 客户端发行渠道标识。 */
export const RACCOON_CLIENT_CHANNEL = 'official'
/** Windows 桌面端系统版本号（对齐 Electron `process.getSystemVersion()`）。 */
export const RACCOON_CLIENT_OS_VERSION = '10.0.26100'
/** 桌面端 Web/业务接口 User-Agent（替代默认 `undici`，消除机器人特征）。 */
export const RACCOON_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Raccoon/1.3.0 Chrome/136.0.0.0 Electron/36.0.0 Safari/537.36'
/** 官方桌面端 1.3.0 内嵌 `box-agent`（Python 3.12.13 + openai-python 2.8.0）对话请求 UA。 */
export const RACCOON_OPENAI_PYTHON_VERSION = '2.8.0'
export const RACCOON_CPYTHON_VERSION = '3.12.13'
export const RACCOON_CHAT_USER_AGENT = `AsyncOpenAI/Python ${RACCOON_OPENAI_PYTHON_VERSION}`

/** 商汤非官方客户端/异常调用临时限制业务码（HTTP 429 + code 200109，需长时静默冷却防越锤越封）。 */
export const RACCOON_RISK_RESTRICTED_CODE = 200109

/** 商汤专用 ProviderError，向网关传递结构化风控码（如 `raccoon_risk_restricted`）。 */
export class RaccoonProviderError extends ProviderError {
  readonly code: string

  constructor(input: {
    message: string
    httpStatus?: number
    retryable?: boolean
    code: string
  }) {
    super({
      provider: 'raccoon',
      message: input.message,
      httpStatus: input.httpStatus,
      retryable: input.retryable,
    })
    this.name = 'RaccoonProviderError'
    this.code = input.code
  }
}

/** 识别商汤 `200109` 异常调用/非官方客户端风控限制响应。 */
export function isRaccoonRiskRestrictedError(status: number, text: string): boolean {
  if (status !== 429 && status !== 403) return false
  if (text.includes(String(RACCOON_RISK_RESTRICTED_CODE))) return true
  if (/非官方客户端|检测到异常调用|账号已临时限制/.test(text)) return true
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const errObj = typeof parsed?.error === 'object' && parsed.error !== null
      ? parsed.error as Record<string, unknown>
      : undefined
    for (const candidate of [parsed?.code, errObj?.code]) {
      if (candidate !== undefined && candidate !== null && String(candidate).trim() === String(RACCOON_RISK_RESTRICTED_CODE)) {
        return true
      }
    }
  } catch {
    // 非 JSON 忽略
  }
  return false
}

/** 识别商汤内容审核敏感词业务码（与状态码无关，属请求级拒绝，不换号不罚号）。 */
export function isRaccoonContentBlockedError(text: string): boolean {
  const lower = String(text ?? '').toLowerCase()
  for (const sig of [
    'common_sensitive_words',
    'sensitive_words_error',
    'content has sensitive words',
    'new_sensitive',
    '100041',
  ]) {
    if (lower.includes(sig)) return true
  }
  if (lower.includes('1026')) {
    for (const word of ['sensitive', 'audit', '审核', '敏感', '内容']) {
      if (lower.includes(word)) return true
    }
  }
  return false
}

/** 识别商汤余额/积分不足业务码（`14018` / `1000007`）。 */
export function isRaccoonQuotaError(text: string): boolean {
  const lower = String(text ?? '').toLowerCase()
  if (
    lower.includes('14018')
    || lower.includes('1000007')
    || lower.includes('credits exhausted')
    || lower.includes('point_exhausted')
  ) {
    return true
  }
  if (lower.includes('insufficient')) {
    for (const word of ['point', 'credit', 'balance', 'quota', '余额', '积分', '额度']) {
      if (lower.includes(word)) return true
    }
  }
  return false
}

/** 识别商汤登录态失效业务码（`200009` / `authorization_verify_error` / `登录态已失效`）。 */
export function isRaccoonSessionDeadError(text: string): boolean {
  const lower = String(text ?? '').toLowerCase()
  for (const sig of [
    '200009',
    'authorization_verify_error',
    '登录态已失效',
    '凭证已失效',
    '请重新登录',
  ]) {
    if (lower.includes(sig)) return true
  }
  return false
}

/** 一次性登录奖励的默认额度（服务端未在 popup 里给出时兜底）。 */
export const RACCOON_LOGIN_REWARD_POINTS = 3000

/** 每日签到触发入账的默认额度。 */
export const RACCOON_DAILY_GRANT_POINTS = 300

/** 登录奖励在账单里的 `event_name`（用于判定是否已领）。 */
export const RACCOON_LOGIN_REWARD_EVENT_NAME = '桌面端登录奖励'

/** IAM 未确认错误码（调用 `/api/web/auth/v1/iam/confirm` 即可恢复）。 */
export const RACCOON_IAM_CONFIRM_REQUIRED_CODE = 200901

// ── 请求头 ──────────────────────────────────────────────────────────

/**
 * 业务端点请求头（含 v1.3.0 官方桌面端完整头族与桌面 UA，杜绝裸发 Node `undici`）。
 */
export function raccoonHeaders(
  credential: Pick<ProviderCredential, 'accessToken' | 'extras'>,
  opts: { platform?: string; accept?: string; title?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: opts.accept ?? 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
    'User-Agent': RACCOON_DESKTOP_USER_AGENT,
    // 个人账号在 points/v1、points/v2 与 desktop/v1 均不得传 'personal'，归一化为空串
    'X-Org-Code': credential.extras['orgCode'] && credential.extras['orgCode'] !== 'personal'
      ? credential.extras['orgCode']
      : '',
    'X-Raccoon-Language': 'zh',
    'X-Client-Version': RACCOON_CLIENT_VERSION,
    'X-Client-Name': RACCOON_CLIENT_NAME,
    'X-Client-Channel': RACCOON_CLIENT_CHANNEL,
    'X-Client-OS-Version': RACCOON_CLIENT_OS_VERSION,
  }
  const platform = opts.platform ?? RACCOON_CLIENT_PLATFORM
  if (platform.length > 0) headers['X-Client-Platform'] = platform
  const deviceId = credential.extras['deviceId'] ?? ''
  if (deviceId.length > 0) headers['X-Client-Device-ID'] = deviceId
  if (opts.title !== undefined && opts.title.length > 0) {
    headers['X-RACCOON-Title'] = encodeRaccoonTitleHeader(opts.title)
  }
  return headers
}

/**
 * 对话端点专用请求头（严格对齐官方桌面端 v1.3.0 内嵌 `box-agent 1.0.7` / `AsyncOpenAI/Python 2.8.0` 头族，
 * 规避商汤 `200109`「检测到异常调用或非官方客户端访问」风控拦截）。
 */
export function raccoonChatHeaders(
  credential: Pick<ProviderCredential, 'accessToken' | 'extras'>,
  opts: { title?: string } = {},
): Record<string, string> {
  const base = raccoonHeaders(credential, { accept: 'application/json', title: opts.title })
  // 对话 SDK 路径刻意剥离控制面的设备 ID，避免混带桌面管理端头族引发风控
  delete base['X-Client-Device-ID']
  return {
    ...base,
    'User-Agent': RACCOON_CHAT_USER_AGENT,
    'X-Stainless-Lang': 'python',
    'X-Stainless-Package-Version': RACCOON_OPENAI_PYTHON_VERSION,
    'X-Stainless-OS': 'Windows',
    'X-Stainless-Arch': 'x64',
    'X-Stainless-Runtime': 'CPython',
    'X-Stainless-Runtime-Version': RACCOON_CPYTHON_VERSION,
    'X-Stainless-Async': 'async:asyncio',
    'x-stainless-retry-count': '0',
    'x-stainless-read-timeout': '1200.0',
  }
}

/**
 * 将对话标题安全编码为 `X-RACCOON-Title` HTTP 头值。
 *
 * 1. 清除 CR/LF/NUL 等控制字符防止请求头注入；
 * 2. 若含非 ASCII 字符则进行 `encodeURIComponent` 编码，避免 Web Standard
 *    `Headers` 构造因 ByteString 越界直接抛 `TypeError`。
 */
export function encodeRaccoonTitleHeader(title: string): string {
  const cleaned = title.replace(/[\r\n\0\x01-\x1f\x7f]+/g, ' ').trim().slice(0, 256)
  if (cleaned.length === 0) return ''
  return /[^\x20-\x7e]/.test(cleaned) ? encodeURIComponent(cleaned) : cleaned
}

/** 从原始请求体里提取非空 `title` 字段（供放入 `X-RACCOON-Title` 请求头）。 */
export function extractRaccoonTitleHeader(body: Record<string, unknown>): string | undefined {
  if (typeof body.title !== 'string') return undefined
  const encoded = encodeRaccoonTitleHeader(body.title)
  return encoded.length > 0 ? encoded : undefined
}

// ── JWT 过期解码 ────────────────────────────────────────────────────

/**
 * 解码 JWT payload 的 `exp`，换算成**毫秒**时间戳。
 *
 * ⚠️ 只解码、**不验签** —— 我们只需要知道什么时候该续期，签名由服务端校验。
 * ⚠️ 任何解析失败都返回 `undefined` 而**不抛错**：凭据可能被手工改坏，
 * 那时应当降级成「无过期信息」（宁可试一次），而不是让整个 provider 崩
 * （`src/raccoon.ts:108-129`）。
 *
 * ## 为什么必须回退到 JWT 的 `exp`（这不是锦上添花）
 *
 * `expires_at` 是**可选**字段，老凭据或手工导入的凭据可能没有它。
 * 只读 `expires_at` 会让过期判定**恒为 false**，于是续期永远被跳过 ——
 * 表现为「凭据悄悄过期、续期从不触发」，且**没有任何报错**
 * （`src/raccoon.ts:131-141` 记录了这条同型缺陷）。
 */
export function decodeJwtExpMs(token: string): number | undefined {
  if (typeof token !== 'string' || token.length === 0) return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    // JWT 用 base64**url**；`atob` 只认标准 base64，故先补齐字母表与填充位。
    const payload = JSON.parse(decodeBase64Url(parts[1] ?? '')) as unknown
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
    const exp = (payload as Record<string, unknown>).exp
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return undefined
    return exp * 1000
  } catch {
    return undefined
  }
}

/** base64url → UTF-8 字符串（`atob` 不认 `-`/`_`，也不接受无填充输入）。 */
function decodeBase64Url(value: string): string {
  let base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const remainder = base64.length % 4
  if (remainder === 2) base64 += '=='
  else if (remainder === 3) base64 += '='
  const bytes = base64ToBytes(base64)
  return new TextDecoder().decode(bytes)
}

/**
 * 计算 Raccoon 令牌的提前续期窗口（毫秒）。
 *
 * 按令牌生命周期（`exp - (iat ?? nbf)`，缺省按 30 天 / 720h）的 20% 计算，
 * 并夹逼到 `[30min, 7d]`，避免 30 天长票过晚/过早刷新。
 */
export function computeRaccoonRefreshLeadMs(
  token: string,
  fallbackLifetimeMs = RACCOON_DEFAULT_TOKEN_LIFETIME_MS,
): number {
  const payload = decodeJwtPayload(token)
  let lifetimeMs = fallbackLifetimeMs
  if (payload !== undefined) {
    const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : 0
    const startRaw = typeof payload.iat === 'number' && Number.isFinite(payload.iat)
      ? payload.iat
      : (typeof payload.nbf === 'number' && Number.isFinite(payload.nbf) ? payload.nbf : 0)
    if (exp > 0 && startRaw > 0 && exp > startRaw) {
      lifetimeMs = (exp - startRaw) * 1000
    }
  }
  const rawLead = Math.round(lifetimeMs * RACCOON_REFRESH_LEAD_RATIO)
  return Math.min(RACCOON_REFRESH_MAX_LEAD_MS, Math.max(RACCOON_REFRESH_MIN_LEAD_MS, rawLead))
}

/**
 * 判断新刷出的 access_token 是否已触及会话时长上限（`session_capped`）。
 *
 * 刷新后若新票剩余寿命 `< 300s`，说明上游总会话期已逼近硬顶，
 * 继续按提前窗口刷新会引发无限续期风暴。
 */
export function isRaccoonSessionCapped(token: string, nowMs = Date.now()): boolean {
  const expMs = decodeJwtExpMs(token)
  if (expMs === undefined) return false
  return expMs - nowMs < RACCOON_SESSION_CAPPED_THRESHOLD_MS
}

/**
 * 判定 Raccoon 凭据当前是否应当触发续期。
 *
 * - 若已标记 `session_capped === 'true'`，跳过自动续期以防风暴；
 * - 否则按寿命 20% 夹逼 `[30min, 7d]` 的提前窗口判断是否临期。
 */
export function shouldRefreshRaccoonCredential(
  credential: Pick<ProviderCredential, 'accessToken' | 'expiresAt' | 'extras'>,
  nowMs = Date.now(),
): boolean {
  if (credential.extras['session_capped'] === 'true') return false
  const expMs = credential.expiresAt > 0 ? credential.expiresAt : decodeJwtExpMs(credential.accessToken)
  if (expMs === undefined || expMs <= 0) return false
  const leadMs = computeRaccoonRefreshLeadMs(credential.accessToken)
  return expMs - nowMs <= leadMs
}

// ── IAM 会话确认（解决 200901 iam_confirm_required） ────────────────

/** 已确认过的 access_token 缓存（内存幂等，上限 500 条 FIFO 淘汰，单测可用 reset 函数清空）。 */
const MAX_IAM_CONFIRMED_TOKENS = 500
const iamConfirmedTokens = new Set<string>()

function rememberIamConfirmedToken(token: string): void {
  if (iamConfirmedTokens.size >= MAX_IAM_CONFIRMED_TOKENS && !iamConfirmedTokens.has(token)) {
    const oldest = iamConfirmedTokens.values().next().value
    if (oldest !== undefined) iamConfirmedTokens.delete(oldest)
  }
  iamConfirmedTokens.add(token)
}

/** 单测辅助：清空 IAM 确认幂等缓存。 */
export function resetRaccoonIamConfirmCacheForTest(): void {
  iamConfirmedTokens.clear()
}

/** 判断 JWT `iss` 是否以 `/iam` 结尾（需要调用 `/api/web/auth/v1/iam/confirm`）。 */
export function isRaccoonIamIssuerToken(token: string): boolean {
  const payload = decodeJwtPayload(token)
  const iss = typeof payload?.iss === 'string' ? payload.iss.trim() : ''
  return iss.endsWith('/iam')
}

/** 判断响应信封或文本是否命中 `200901 iam_confirm_required`。 */
function isIamConfirmRequiredError(code: number, text: string): boolean {
  return code === RACCOON_IAM_CONFIRM_REQUIRED_CODE
    || text.includes('200901')
    || text.toLowerCase().includes('iam_confirm_required')
}

export interface RaccoonIamConfirmResult {
  /** 是否已完成确认（含缓存命中）。 */
  confirmed: boolean
  /** 本次是否实际发起了 HTTP 请求。 */
  requested: boolean
  /** 是否因非 `/iam` 签发而跳过。 */
  skipped?: boolean
  /** 是否命中幂等缓存。 */
  cached?: boolean
}

/**
 * 幂等执行 Raccoon IAM 会话确认。
 *
 * 当 JWT `iss` 以 `/iam` 结尾（或显式 `force: true` 响应 `200901 iam_confirm_required`）时，
 * 调用 `POST /api/web/auth/v1/iam/confirm`（body `{}`）完成会话激活；
 * 同一 `accessToken` 确认成功后在进程内幂等缓存，避免重复往返。
 */
export async function ensureRaccoonIamConfirm(
  credential: Pick<ProviderCredential, 'accessToken' | 'extras'>,
  signal: AbortSignal,
  options: { fetcher?: typeof fetch; force?: boolean } = {},
): Promise<RaccoonIamConfirmResult> {
  const token = credential.accessToken
  if (!token) return { confirmed: false, requested: false, skipped: true }

  const force = options.force === true
  if (!force && !isRaccoonIamIssuerToken(token)) {
    return { confirmed: false, requested: false, skipped: true }
  }
  if (!force && iamConfirmedTokens.has(token)) {
    return { confirmed: true, requested: false, cached: true }
  }

  const fetcher = options.fetcher ?? fetch
  try {
    const response = await fetcher(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/iam/confirm`, {
      method: 'POST',
      headers: raccoonHeaders(credential),
      body: '{}',
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
    const parsed: unknown = await response.json().catch(() => ({}))
    const envelope = parseEnvelope(parsed, response.status)
    if (response.ok && envelope.code === 0) {
      rememberIamConfirmedToken(token)
      return { confirmed: true, requested: true }
    }
    return { confirmed: false, requested: true }
  } catch {
    return { confirmed: false, requested: true }
  }
}

// ── 手机号加密 ──────────────────────────────────────────────────────

/**
 * 加密手机号，供 `send_sms` / `login_with_sms` 使用。
 *
 * 算法照抄客户端（渲染层模块 68284 的 `yv()`，`src/raccoon.ts:174-201`）：
 *
 * ```
 * key   = UTF8("senseraccoon2023")  → 16 字节 ⇒ AES-128
 * iv    = 随机 16 字节
 * mode  = CFB, padding = NoPadding
 * 输出  = Base64(iv ‖ ciphertext)
 * ```
 *
 * ⚠️ CFB 是**流**密码、没有补位概念：11 字节手机号两种 `setAutoPadding`
 * 设置下密文都是 11 字节（`src/raccoon.ts:188-190`）。
 * ⚠️ 实现在 `aes-cfb.ts`（WebCrypto **没有** CFB 模式），已与 Node 的
 * `createCipheriv('aes-128-cfb', …)` 逐字节对拍验证。
 *
 * ⚠️ **本函数在 Workers 上可跑，但短信登录整体不可跑** —— 还需要阿里云
 * 滑块 `captcha_param`（见文件头第 3 条）。保留它是为了（a）形状可单测、
 * （b）若将来上游去掉滑块，扫码之外的这条路径可直接启用。
 */
export function encryptRaccoonPhone(phone: string, iv?: Uint8Array): string {
  const key = new TextEncoder().encode(RACCOON_PHONE_CIPHER_SECRET)
  const nonce = iv ?? crypto.getRandomValues(new Uint8Array(16))
  const ciphertext = encryptAes128Cfb(key, nonce, new TextEncoder().encode(phone))
  const combined = new Uint8Array(nonce.length + ciphertext.length)
  combined.set(nonce)
  combined.set(ciphertext, nonce.length)
  return bytesToBase64(combined)
}

// ── 业务信封 ────────────────────────────────────────────────────────

/** 业务响应信封。 */
interface RaccoonEnvelope {
  code: number
  httpStatus: number
  message: string
  details: string
  data: Record<string, unknown> | undefined
}

/**
 * 解析业务信封。
 *
 * ⚠️ 失败可能带 HTTP 400/401，**也可能**是 HTTP 200 + 非 0 `code`
 * —— 故状态码只在**没有** `code` 字段时兜底（`src/raccoon-oauth.ts:61-73`）。
 */
function parseEnvelope(payload: unknown, status: number): RaccoonEnvelope {
  const record = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {}
  const code = typeof record.code === 'number' ? record.code : (status >= 400 ? status : 0)
  const message = typeof record.message === 'string' ? record.message : ''
  const details = typeof record.details === 'string' ? record.details : ''
  const data = typeof record.data === 'object' && record.data !== null && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined
  return { code, httpStatus: status, message, details, data }
}

/** 把信封里的错误拼成一条可读信息（服务端文案优先）。 */
function envelopeError(envelope: RaccoonEnvelope, fallback: string, path: string): string {
  const text = [envelope.message, envelope.details].filter((s) => s.length > 0).join(': ')
  const described = text.length > 0 ? text : fallback
  // 业务码能直接对上排查手册（100003 / 100006 / 200003 / 200035），故一并带上
  return `Raccoon ${path} 失败（code=${envelope.code}）：${described}`
}

/** 判断业务码是否值得换号（429/402 在 HTTP 层，这里只管业务码层）。 */
function isRetryableCode(code: number): boolean {
  // ⚠️ 100003（手机号加密错）/ 100006（滑块验证失败）是**请求本身的问题**，
  // 换号会重放同样的坏请求并放大风控 ⇒ 不换号。
  // 其余（含 5xx 兜底码）视为可换号。
  return code !== 100003 && code !== 100006 && code !== 200035
}

/** 发一次带凭证的 JSON 请求并拆信封。 */
async function raccoonRequest(
  credential: ProviderCredential,
  path: string,
  init: { method: string; body?: string; platform?: string },
  signal: AbortSignal,
): Promise<RaccoonEnvelope> {
  let response: Response
  try {
    response = await fetch(`${RACCOON_API_BASE}${path}`, {
      method: init.method,
      headers: raccoonHeaders(credential, init.platform === undefined ? {} : { platform: init.platform }),
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      message: `请求 Raccoon 失败（${path}）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 响应不是 JSON（${path}，HTTP ${response.status}）`,
      retryable: response.status === 429 || response.status === 402,
    })
  }
  return parseEnvelope(parsed, response.status)
}

/** 发一次请求；信封 `code !== 0` 时抛 `ProviderError`（遇 `200901 iam_confirm_required` 自动确认后重发一次）。 */
async function raccoonRequestOk(
  credential: ProviderCredential,
  path: string,
  init: { method: string; body?: string; platform?: string },
  signal: AbortSignal,
): Promise<RaccoonEnvelope> {
  await ensureRaccoonIamConfirm(credential, signal)
  let envelope = await raccoonRequest(credential, path, init, signal)
  if (envelope.code !== 0 && isIamConfirmRequiredError(envelope.code, `${envelope.message} ${envelope.details}`)) {
    const confirm = await ensureRaccoonIamConfirm(credential, signal, { force: true })
    if (confirm.confirmed) {
      envelope = await raccoonRequest(credential, path, init, signal)
    }
  }
  if (envelope.code !== 0) {
    const isAuthCode = envelope.code === 200003 || envelope.code === 200009
    const inferredStatus = envelope.httpStatus !== 200
      ? envelope.httpStatus
      : (isAuthCode ? 401 : undefined)
    throw new ProviderError({
      provider: 'raccoon',
      ...(inferredStatus !== undefined ? { httpStatus: inferredStatus } : {}),
      message: envelopeError(envelope, '业务请求失败', path),
      retryable: isRetryableCode(envelope.code),
    })
  }
  return envelope
}

// ── 凭据解析 ────────────────────────────────────────────────────────

/** 从任意形状里读字符串。 */
function pickString(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return ''
}

/** 读毫秒时间戳（接受数字或数字字符串）；非法返回 0（= 未知）。 */
function pickTimestamp(source: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const raw = source[key]
    const value = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN)
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}

/**
 * 解析 Raccoon 凭据。
 *
 * ## 判别特征（严格）
 *
 * 必须能与别家区分开。Raccoon 的 `access_token` 是**服务端下发的 JWT**
 * （三段 base64url，`src/raccoon.ts:78-83`），这与其它家的 32 位 hex session
 * **形态完全不同**，是最可靠的判别依据。
 *
 * 故判据是：有 token 字段**且**（是 JWT，**或**有 `refresh_token`，
 * **或**有 `user_id`/`phone`）。只看「有 access_token」会把 WorkBuddy 的
 * 凭据也吞下来。
 *
 * ## uid 的口径
 *
 * `uid` 被用作 DO 存储的 key，**必须对同一账号恒为同一个值**。优先级：
 * `user_id`（服务端稳定 id）→ JWT `sub` → JWT 的 `iat` + `access_token` 派生值。
 *
 * ⚠️ **不用 `access_token` 本身**：它每 3 小时续期一次就换一个，
 * 拿它当主键会让同一账号在池里反复新增（参考项目
 * `AccountPool.findAccountIdByCredential` 正是用 `access_token` 做身份，
 * 那在本项目这种「以 uid 为存储 key」的场景下会出问题）。
 *
 * ## ⚠️ 为什么不能「找不到稳定 id 就抛错」
 *
 * 扫码登录成功后服务端**只下发 token**（`src/raccoon-oauth.ts:238-253`），
 * 没有 `user_id`。若这里抛错，**整条扫码链路都会失败**。
 * 故回退到「从 token 确定性派生」—— 续期后 token 变了 uid 也会变，
 * 所以调用方**必须**紧接着用 {@link enrichRaccoonCredential} 把
 * 服务端的 `user_id` 补进去（那才是最终稳定的值）。
 */
function parseCredential(input: unknown): ProviderCredential {
  const fail = (message: string): never => {
    throw new ProviderError({ provider: 'raccoon', message })
  }

  if (input === null || typeof input !== 'object') {
    fail('Raccoon 凭据必须是一个 JSON 对象')
  }
  const root = Array.isArray(input) ? input[0] : input
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    fail('Raccoon 凭据必须是一个 JSON 对象（不能是空数组）')
  }
  let source = root as Record<string, unknown>
  for (const wrapper of ['credential', 'credentials', 'auth']) {
    const inner = source[wrapper]
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      source = { ...source, ...(inner as Record<string, unknown>) }
      break
    }
  }

  const accessToken = pickString(source, 'access_token', 'accessToken', 'token')
  if (accessToken === '') {
    fail('缺少访问令牌：请提供 Raccoon 的 `access_token` 字段')
  }
  const refreshToken = pickString(source, 'refresh_token', 'refreshToken')

  const jwtPayload = decodeJwtPayload(accessToken)
  const sub = typeof jwtPayload?.sub === 'string' ? jwtPayload.sub : ''
  const userId = pickString(source, 'user_id', 'userId')
  const phone = pickString(source, 'phone', 'mobile')

  const looksLikeJwt = accessToken.split('.').length >= 3
  if (!looksLikeJwt && refreshToken === '' && userId === '' && phone === '' && sub === '') {
    fail(
      '这不像是 Raccoon 凭据：`access_token` 不是 JWT（三段 base64url），'
      + '且没有 `refresh_token` / `user_id` / `phone` 可用于识别账号。'
      + '请在面板粘贴 Raccoon 登录后的凭据。',
    )
  }

  // ⚠️ uid 必须稳定：不用 access_token（每 3 小时续期就换一个）。
  // 都没有时**派生**而不是抛错 —— 抛出会让扫码登录整条链路失败
  // （扫码成功后服务端只给 token）。
  const uid = userId !== '' ? userId : (sub !== '' ? sub : deriveRaccoonUid(accessToken, phone))

  const officeIdentity = pickString(source, 'office_identity', 'officeIdentity', 'org_code')
  const nickname = pickString(source, 'nickname', 'name')
  const deviceId = pickString(source, 'device_id', 'deviceId')
  // ⚠️ `expires_at` 可能缺失 —— 此时回退到 JWT 的 `exp`（见 decodeJwtExpMs）
  const expiresAt = pickTimestamp(source, 'expires_at', 'expiresAt') || (decodeJwtExpMs(accessToken) ?? 0)

  const sessionCapped = source['session_capped'] === true || source['session_capped'] === 'true'
    || source['sessionCapped'] === true || source['sessionCapped'] === 'true'

  return {
    provider: 'raccoon',
    uid,
    accessToken,
    refreshToken,
    expiresAt,
    nickname: nickname === '' ? (phone !== '' ? `Raccoon ${phone}` : `Raccoon ${uid}`) : nickname,
    extras: {
      ...(officeIdentity === '' ? {} : { orgCode: officeIdentity }),
      ...(phone === '' ? {} : { phone }),
      ...(userId === '' ? {} : { userId }),
      ...(deviceId === '' ? {} : { deviceId }),
      ...(sessionCapped ? { session_capped: 'true' } : {}),
      // 诚实标记：raccoon **有** refresh 端点
      refreshable: refreshToken === '' ? 'false' : 'true',
      apiBase: RACCOON_API_BASE,
    },
  }
}

/** 尽力解出 JWT payload（失败返回 undefined，**不抛错**）。 */
function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const parsed: unknown = JSON.parse(decodeBase64Url(parts[1] ?? ''))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 从 token（与手机号，若提供）确定性派生 uid。
 *
 * ⚠️ 这是**过渡值**，不是最终 uid：续期换 token 后派生的 uid 会变。
 * 调用方必须在登录后立刻用 {@link enrichRaccoonCredential} 拉 `user_id`
 * 覆盖它（见 `parseCredential` 的注释）。
 * 用 MD5 而非 SHA-256 是因为 `parseCredential` **必须同步**（接口签名如此），
 * 且这里只需「确定性 + 单向」，不是安全边界。
 */
function deriveRaccoonUid(accessToken: string, phone: string): string {
  const parts = accessToken.split('.')
  // 取 payload（第 2 段）而不是整条 token：JWT 的签名段每次续期都会变，
  // 而 payload 里的 `sub`/`iat` 在同一账号同一会话内稳定得多。
  const material = `${phone}\u0000${parts.length >= 2 ? parts[1] ?? '' : accessToken}`
  return `raccoon-${md5Hex(new TextEncoder().encode(material)).slice(0, 16)}`
}

// ── 模型目录 ────────────────────────────────────────────────────────

/** 倍率格式化：去掉浮点噪声，`0.75` → `0.75`、`1` → `1`、`0.1` → `0.1`。 */
function formatMultiplier(value: number): string {
  return String(Number(value.toFixed(4)))
}

/**
 * 最终展示名：`GLM-5-3 · x0.75` / `SenseNova-6.8-Flash · 免费` /
 * `GLM-5-3-Flash · x0.2→x0.1` / `Kimi-K3 · x1`。
 *
 * ⚠️ 倍率必须拼进 `name`（**不是** `description`）：模型切换菜单只渲染 `name`
 * （`src/raccoon.ts:225-241`）。
 *
 * ⚠️ **1 倍也要显示**（真实缺陷，用户报障：「为什么 Kimi-K3 没有倍率，
 * ide 是 1 倍，1 倍也要显示倍率」）。早期按「1 倍是默认，显示属噪声」省略它，
 * 结果该模型看起来**没有计费信息** —— 用户无法区分「它就是 1 倍」与
 * 「我们没取到它的倍率」（`src/raccoon.ts:232-235`）。
 *
 * 三条展示规则：
 * - 生效价为 **0** → 显示「免费」（**不是** `x0`）；
 * - 生效价 **严格小于**原价 → `x原价→x折后价`；
 * - 其余（**含 1 倍**）→ `x生效价`。
 */
export function raccoonDisplayName(input: {
  id: string
  description: string
  effectiveMultiplier: number
  baseMultiplier: number
}): string {
  const name = input.description.length > 0 ? input.description : input.id
  const effective = input.effectiveMultiplier
  // 非有限数 / 负数：不追加后缀，避免产出「模型名 · 」这种孤立分隔符。
  // ⚠️ 这条只处理「取不到倍率」，与「倍率恰好是 1」是两回事（后者要显示）。
  if (!Number.isFinite(effective) || effective < 0) return name
  if (effective === 0) return `${name} · 免费`

  const base = input.baseMultiplier
  const hasBase = Number.isFinite(base) && base > 0
  if (hasBase && base > effective) {
    return `${name} · x${formatMultiplier(base)}→x${formatMultiplier(effective)}`
  }
  return `${name} · x${formatMultiplier(effective)}`
}

/** Raccoon 模型目录解析结果（含上游推荐的 `defaultModel`）。 */
export interface RaccoonCatalogResult {
  models: ProviderModel[]
  /** 分类或根数据给出的默认模型 id（若有）。 */
  defaultModel?: string
}

/**
 * 解析 `GET /model_catalog` 完整目录（含 `display_description` 优先与 `default_model`）。
 *
 * 只取 `categories[].type === 'chat'` 的那个分类，过滤 `visible === false`。
 */
export function parseRaccoonCatalog(payload: unknown): RaccoonCatalogResult {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return { models: [] }
  const root = payload as Record<string, unknown>
  if (root.code !== 0) return { models: [] }
  const data = typeof root.data === 'object' && root.data !== null && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : undefined
  if (data === undefined) return { models: [] }

  const categories = Array.isArray(data.categories) ? data.categories : []
  const chat = categories.find((c) => {
    return typeof c === 'object' && c !== null && !Array.isArray(c)
      && (c as Record<string, unknown>).type === 'chat'
  }) as Record<string, unknown> | undefined
  if (chat === undefined) return { models: [] }

  const defaultModelRaw = typeof chat.default_model === 'string' && chat.default_model.trim().length > 0
    ? chat.default_model.trim()
    : (typeof data.default_model === 'string' && data.default_model.trim().length > 0
      ? data.default_model.trim()
      : undefined)

  const models = Array.isArray(chat.models) ? chat.models as unknown[] : []

  const seen = new Set<string>()
  const out: ProviderModel[] = []
  for (const raw of models) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    // ⚠️ 远端把模型 id 放在 `name` 字段里（不是 `id`）
    const id = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (id === '' || seen.has(id)) continue
    // 远端 `visible` 缺省视为可见（保守：不因字段缺失而隐藏模型）
    if (entry.visible === false) continue
    seen.add(id)

    const params = typeof entry.params === 'object' && entry.params !== null
      ? entry.params as Record<string, unknown>
      : {}
    // 优先使用新版目录提供的 `display_description`，缺失时回退 `description` 与 `id`
    const displayDesc = typeof entry.display_description === 'string' ? entry.display_description.trim() : ''
    const fallbackDesc = typeof entry.description === 'string' ? entry.description.trim() : ''
    const description = displayDesc.length > 0 ? displayDesc : (fallbackDesc.length > 0 ? fallbackDesc : id)
    const effective = typeof entry.billing_effective_multiplier === 'number'
      ? entry.billing_effective_multiplier
      : Number.NaN
    const base = typeof entry.billing_multiplier === 'number' ? entry.billing_multiplier : Number.NaN
    const tags = Array.isArray(entry.tags)
      ? entry.tags.filter((t): t is string => typeof t === 'string').map((t) => t.toLowerCase())
      : []

    const contextWindow = readPositiveInt(params.context_window ?? entry.context_window)
    const maxTokens = readPositiveInt(params.max_tokens)
    const rawEfforts = Array.isArray(entry.reasoning_efforts)
      ? entry.reasoning_efforts.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
      : []
    const isThinking = isRaccoonThinkingModel(id) || tags.includes('thinking') || tags.includes('reasoning')
    const reasoningEfforts = rawEfforts.length > 0
      ? rawEfforts
      : (isThinking ? ['low', 'medium', 'high'] : undefined)
    const defaultEffortRaw = typeof entry.default_reasoning_effort === 'string' && entry.default_reasoning_effort.trim() !== ''
      ? entry.default_reasoning_effort.trim()
      : (isThinking ? 'high' : undefined)

    out.push({
      id,
      name: raccoonDisplayName({ id, description, effectiveMultiplier: effective, baseMultiplier: base }),
      // 0 = 未知（不编造数值：编造会让客户端算出错误的上下文预算）
      contextWindow,
      maxOutput: maxTokens,
      supportsImage: tags.includes('vision') || tags.includes('image') || tags.includes('image-understanding'),
      // ⚠️ `billing_status === 'limited_free'` 表示**限免**（有时限），
      // 而 `effective === 0` 是当前生效价为零。判据用后者（它是实际计价口径）；
      // 前者会随时间失效却仍被标成免费。
      isFree: effective === 0,
      ...(Number.isFinite(effective) && effective >= 0 ? { priceFactor: effective } : {}),
      ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
      ...(defaultEffortRaw === undefined ? {} : { defaultEffort: defaultEffortRaw }),
      ...(isThinking ? { canDisableThinking: true } : {}),
    })
  }
  return defaultModelRaw === undefined ? { models: out } : { models: out, defaultModel: defaultModelRaw }
}

/**
 * 解析 `GET /model_catalog` 响应的模型列表（向后兼容旧签名）。
 */
export function parseRaccoonModels(payload: unknown): ProviderModel[] {
  return parseRaccoonCatalog(payload).models
}

/** 只放行**安全正整数**（`0`/负数/`NaN` 一律回 0 = 未知）。 */
function readPositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** 拉取模型目录。 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const envelope = await raccoonRequestOk(
    credential,
    `${RACCOON_LLM_PREFIX}/model_catalog`,
    { method: 'GET' },
    signal,
  )
  const models = parseRaccoonModels({ code: 0, data: envelope.data })
  if (models.length === 0) {
    // ⚠️ 空目录必须显式失败（不返回空数组冒充成功）——
    // 那会让面板显示「该账号没有模型」，而真实原因可能是响应形状变了。
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 模型目录为空：上游响应形状可能已变化（期望 data.categories[type=chat].models[] 且 visible !== false）',
    })
  }
  return models
}

// ── 对话 ────────────────────────────────────────────────────────────

/** 判断模型名是否属于思考模型（未显式禁用思考时应剥离 `temperature`）。 */
function isRaccoonThinkingModel(model: string): boolean {
  return /(?:thinking|reason|deepseek|r1\b|glm-5|kimi-k[23]|minimax-m[23]|sensenova|sn-|qwen3|claude|o[134](?:-|$))/i.test(model)
}

/**
 * 规范化 `/v1/responses` 扁平 `tools` 为标准 Chat Completions 嵌套格式。
 *
 * 兼容 `{ type: 'function', name, description?, parameters?, strict? }` →
 * `{ type: 'function', function: { name, description?, parameters?, strict? } }`。
 */
function normalizeRaccoonTools(rawTools: unknown): unknown[] | undefined {
  if (!Array.isArray(rawTools)) return undefined
  const out: unknown[] = []
  for (const item of rawTools) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (rec.type === 'function' && (rec.function === undefined || rec.function === null)) {
      const name = typeof rec.name === 'string' ? rec.name.trim() : ''
      if (name === '') continue
      const fn: Record<string, unknown> = { name }
      if (typeof rec.description === 'string') fn.description = rec.description
      if (rec.parameters !== undefined) fn.parameters = rec.parameters
      if (typeof rec.strict === 'boolean') fn.strict = rec.strict
      out.push({ type: 'function', function: fn })
      continue
    }
    out.push(rec)
  }
  return out.length > 0 ? out : undefined
}

/** 规范化 `/v1/responses` 扁平 `tool_choice` 为标准嵌套格式。 */
function normalizeRaccoonToolChoice(rawChoice: unknown): unknown {
  if (rawChoice === null || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) {
    return rawChoice
  }
  const rec = rawChoice as Record<string, unknown>
  if (rec.type === 'function' && (rec.function === undefined || rec.function === null)) {
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (name !== '') {
      return { type: 'function', function: { name } }
    }
  }
  return rec
}

/**
 * 从上游 `max_tokens` 范围报错文本中正则提取合法闭区间 `[lo, hi]`。
 *
 * 覆盖常见上游报错形态：
 * - `max_tokens must be in [1, 8192]` / `range [1, 16384]`
 * - `max_tokens must be between 1 and 8192`
 * - `max_tokens should be from 1 to 16384`
 * - `max_tokens 范围 1-8192` / `1~8192`
 */
export function parseRaccoonMaxTokensRange(errorText: string): [number, number] | undefined {
  if (!/max_(?:completion_)?tokens/i.test(errorText)) return undefined
  const patterns = [
    /\[\s*(\d+)\s*,\s*(\d+)\s*\]/,
    /between\s+(\d+)\s+and\s+(\d+)/i,
    /from\s+(\d+)\s+to\s+(\d+)/i,
    /(?:range|范围|valid)\D{0,16}(\d+)\s*(?:~|-|to|,)\s*(\d+)/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(errorText)
    if (!match) continue
    const lo = Number(match[1])
    const hi = Number(match[2])
    if (Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo >= 1 && hi >= lo) {
      return [lo, hi]
    }
  }
  return undefined
}

/**
 * 准备出站请求体。
 *
 * 1. `model` 换成去掉 `provider/` 前缀的值，`stream` 固定 `true`；
 * 2. 剥离 `title`（由 `chat()` 编码放入 `X-RACCOON-Title` 请求头）；
 * 3. 规范化 `/v1/responses` 扁平 `tools` / `tool_choice`（无 `tools` 时删除 `tool_choice`）；
 * 4. `reasoning_effort` 映射至 `extra_body.thinking`，思考模型在非禁用思考态下剥离 `temperature`。
 */
export function prepareRaccoonBody(body: Record<string, unknown>, model: string): string {
  const out: Record<string, unknown> = { ...body, model, stream: true }
  // title 移出 body，由 chat() 放入安全编码的 X-RACCOON-Title 请求头
  delete out.title

  if (Array.isArray(out.messages)) {
    out.messages = cleanupToolPairing(out.messages)
  }

  // 规范化 /v1/responses 扁平 tools 与 tool_choice；无 tools 时必须删除 tool_choice
  const normalizedTools = normalizeRaccoonTools(out.tools)
  if (normalizedTools !== undefined) {
    out.tools = normalizedTools
    if (out.tool_choice !== undefined) {
      out.tool_choice = normalizeRaccoonToolChoice(out.tool_choice)
    }
  } else {
    delete out.tools
    delete out.tool_choice
  }

  // 兼容 /v1/responses 输出的 max_completion_tokens → max_tokens
  if (out.max_tokens === undefined && typeof out.max_completion_tokens === 'number' && Number.isFinite(out.max_completion_tokens)) {
    out.max_tokens = out.max_completion_tokens
    delete out.max_completion_tokens
  }
  if (out.stream_options === undefined) {
    out.stream_options = { include_usage: true }
  }

  // 统一解析 5 种思考入参：reasoning_effort / reasoningEffort / reasoning.effort / thinking.type / enable_thinking
  const rawReasoningObj = typeof out.reasoning === 'object' && out.reasoning !== null && !Array.isArray(out.reasoning)
    ? out.reasoning as Record<string, unknown>
    : undefined
  const rawTopThinking = typeof out.thinking === 'object' && out.thinking !== null && !Array.isArray(out.thinking)
    ? out.thinking as Record<string, unknown>
    : undefined
  const effortRaw = typeof out.reasoning_effort === 'string'
    ? out.reasoning_effort
    : (typeof out.reasoningEffort === 'string'
      ? out.reasoningEffort
      : (typeof rawReasoningObj?.effort === 'string' ? rawReasoningObj.effort : undefined))
  const effort = effortRaw?.trim().toLowerCase()
  const topThinkingType = typeof rawTopThinking?.type === 'string' ? rawTopThinking.type.trim().toLowerCase() : undefined
  const enableThinkingFlag = typeof out.enable_thinking === 'boolean' ? out.enable_thinking : undefined

  let desiredThinkingType: 'enabled' | 'disabled' | 'adaptive' | undefined
  if (effort !== undefined && effort !== '') {
    desiredThinkingType = effort === 'none' || effort === 'off' || effort === 'disabled' ? 'disabled' : 'enabled'
  } else if (topThinkingType === 'disabled' || topThinkingType === 'enabled' || topThinkingType === 'adaptive') {
    desiredThinkingType = topThinkingType
  } else if (enableThinkingFlag !== undefined) {
    desiredThinkingType = enableThinkingFlag ? 'enabled' : 'disabled'
  }

  const existingExtraBody = typeof out.extra_body === 'object' && out.extra_body !== null && !Array.isArray(out.extra_body)
    ? { ...(out.extra_body as Record<string, unknown>) }
    : undefined
  if (desiredThinkingType !== undefined) {
    // 同步写顶层 thinking（现代 OpenAI/火山方舟兼容）与 extra_body.thinking（安全合并，不覆盖其他字段）
    out.thinking = { type: desiredThinkingType }
    if (existingExtraBody !== undefined) {
      out.extra_body = { ...existingExtraBody, thinking: { type: desiredThinkingType } }
    } else {
      out.extra_body = { thinking: { type: desiredThinkingType } }
    }
  }
  // 清理无效果或已被归一化的冗余思考字段
  delete out.reasoning_effort
  delete out.reasoningEffort
  delete out.reasoning
  delete out.enable_thinking

  // 思考模型剥离 temperature：若未显式关闭思考，且处于思考开启态或命中思考模型名，删除 temperature
  const extraBody = typeof out.extra_body === 'object' && out.extra_body !== null && !Array.isArray(out.extra_body)
    ? out.extra_body as Record<string, unknown>
    : undefined
  const thinking = typeof extraBody?.thinking === 'object' && extraBody.thinking !== null && !Array.isArray(extraBody.thinking)
    ? extraBody.thinking as Record<string, unknown>
    : (typeof out.thinking === 'object' && out.thinking !== null && !Array.isArray(out.thinking)
      ? out.thinking as Record<string, unknown>
      : undefined)
  const thinkingType = typeof thinking?.type === 'string' ? thinking.type.toLowerCase() : undefined
  const thinkingDisabled = thinkingType === 'disabled'
  const thinkingExplicitlyEnabled = thinkingType === 'enabled' || thinkingType === 'adaptive'
  if (!thinkingDisabled && (thinkingExplicitlyEnabled || isRaccoonThinkingModel(model))) {
    delete out.temperature
  }

  // 对齐官方 Kimi-K3 采样参数约束：仅当调用方显式传入有限数字时预修正，未传绝不注入
  if (/kimi[-_]k3/i.test(model)) {
    const constraints: ReadonlyArray<readonly [string, number]> = [
      ['top_p', 0.95],
      ['presence_penalty', 0],
      ['frequency_penalty', 0],
    ]
    for (const [key, want] of constraints) {
      if (!(key in out)) continue
      const val = out[key]
      if (typeof val === 'number' && Number.isFinite(val) && val !== want) {
        out[key] = want
      }
    }
  }

  return JSON.stringify(out)
}

/** 清理孤儿 `tool` 消息与不完整 `tool_calls`。 */
function cleanupToolPairing(messages: unknown[]): unknown[] {
  const declared = new Set<string>()
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
    for (const call of msg.tool_calls) {
      if (call === null || typeof call !== 'object') continue
      const id = (call as Record<string, unknown>).id
      if (typeof id === 'string' && id !== '') declared.add(id)
    }
  }

  const out: unknown[] = []
  let changed = false
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') {
      out.push(raw)
      continue
    }
    const msg = raw as Record<string, unknown>
    if (msg.role === 'tool') {
      const id = msg.tool_call_id
      if (typeof id !== 'string' || id === '' || !declared.has(id)) {
        changed = true
        continue
      }
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const kept = (msg.tool_calls as unknown[]).filter((call) => {
        if (call === null || typeof call !== 'object') return false
        const fn = (call as Record<string, unknown>).function
        if (fn === null || typeof fn !== 'object') return false
        const name = (fn as Record<string, unknown>).name
        return typeof name === 'string' && name !== ''
      })
      if (kept.length !== msg.tool_calls.length) {
        changed = true
        const copy = { ...msg }
        if (kept.length === 0) delete copy.tool_calls
        else copy.tool_calls = kept
        out.push(copy)
        continue
      }
    }
    out.push(msg)
  }
  return changed ? out : messages
}

/**
 * 发起对话，返回**上游原始 `Response`**（由网关逐帧透传）。
 *
 * ⚠️ **绝不 `await response.text()`**：这是流式响应，整包缓冲会
 * （a）把整条回答读进内存、（b）让客户端干等到最后才有第一个字。
 *
 * ⚠️ 与 Loomy 不同，raccoon 的业务失败**不一定**返回 HTTP 200
 * （`src/raccoon-oauth.ts:53`：失败可能带 400/401，也可能是 200 + 非 0 code）。
 * 但这里**不 peek** SSE 流 —— 一旦 content-type 是 `text/event-stream`，
 * 读取就会消费流。错误帧交给网关的 `detectErrorFrame` 处理
 * （它已认 OpenAI 标准 `{error:{...}}` 形态，`gateway/stream.ts:78-85`）。
 */
const FIRST_FRAME_TIMEOUT_MS = 120_000

/** 仅在等待响应头阶段生效的首帧超时守卫；拿到响应头即撤除定时器，避免截断长流。 */
function withFirstFrameTimeout(
  label: string,
  clientSignal: AbortSignal,
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const controller = new AbortController()
  const onClientAbort = (): void => controller.abort(clientSignal.reason)
  if (clientSignal.aborted) controller.abort(clientSignal.reason)
  else clientSignal.addEventListener('abort', onClientAbort, { once: true })
  const timer = setTimeout(() => {
    const timeout = new Error(
      `${label} 首帧超时：${Math.round(FIRST_FRAME_TIMEOUT_MS / 1000)} 秒内没有收到响应头`
      + '（上游不响应或连接半开，已中止本次请求）。',
    )
    timeout.name = 'TimeoutError'
    controller.abort(timeout)
  }, FIRST_FRAME_TIMEOUT_MS)
  let gotResponse = false
  return send(controller.signal)
    .then((response) => {
      gotResponse = true
      return response
    })
    .finally(() => {
      clearTimeout(timer)
      if (!gotResponse) clientSignal.removeEventListener('abort', onClientAbort)
    })
}

async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  await ensureRaccoonIamConfirm(credential, request.signal)

  const titleHeader = extractRaccoonTitleHeader(request.body)
  const headers = raccoonChatHeaders(credential, { title: titleHeader })

  const sendOnce = async (payloadBody: string): Promise<Response> => {
    try {
      return await withFirstFrameTimeout('Raccoon', request.signal, (signal) =>
        fetch(`${RACCOON_API_BASE}${RACCOON_LLM_PREFIX}/chat/completions`, {
          method: 'POST',
          headers,
          body: payloadBody,
          signal,
        }),
      )
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw error
      throw new ProviderError({
        provider: 'raccoon',
        message: `Raccoon 对话请求失败：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
  }

  let currentBodyObj: Record<string, unknown> = request.body
  let response = await sendOnce(prepareRaccoonBody(currentBodyObj, request.model))
  let iamRetried = false
  let maxTokensRetried = false

  while (!response.ok) {
    const text = await response.text().catch(() => '')

    // ① 命中 200901 iam_confirm_required 时，强制执行一次 IAM 确认并原地重发
    if (!iamRetried && isIamConfirmRequiredError(0, text)) {
      iamRetried = true
      const confirmed = await ensureRaccoonIamConfirm(credential, request.signal, { force: true })
      if (confirmed.confirmed) {
        response = await sendOnce(prepareRaccoonBody(currentBodyObj, request.model))
        continue
      }
    }

    // ② 命中 max_tokens 范围报错时，正则提取 [lo, hi] 自动夹紧并原地重发一次
    if (!maxTokensRetried) {
      const range = parseRaccoonMaxTokensRange(text)
      if (range !== undefined) {
        maxTokensRetried = true
        const [lo, hi] = range
        const rawMax = typeof currentBodyObj.max_tokens === 'number' && Number.isFinite(currentBodyObj.max_tokens)
          ? currentBodyObj.max_tokens
          : (typeof currentBodyObj.max_completion_tokens === 'number' && Number.isFinite(currentBodyObj.max_completion_tokens)
            ? currentBodyObj.max_completion_tokens
            : hi)
        const clamped = Math.min(Math.max(Math.floor(rawMax), lo), hi)
        currentBodyObj = { ...currentBodyObj, max_tokens: clamped }
        if ('max_completion_tokens' in currentBodyObj) {
          delete currentBodyObj.max_completion_tokens
        }
        response = await sendOnce(prepareRaccoonBody(currentBodyObj, request.model))
        continue
      }
    }

    // ③ 命中 200109（检测到异常调用或非官方客户端访问，账号临时限制数小时）：
    //    必须标记为结构化风控码交由网关写入 restricted 长时静默冷却并切号，绝不每分钟重锤升级成永封。
    if (isRaccoonRiskRestrictedError(response.status, text)) {
      throw new RaccoonProviderError({
        code: 'raccoon_risk_restricted',
        httpStatus: 429,
        retryable: true,
        message: `Raccoon 触发临时风控限制 [200109]（已自动隔离冷却并切换其他账号）：${text.slice(0, 240) || '(空响应)'}`,
      })
    }

    // ④ 内容审核业务码（如 100041 / 1026 敏感词）：属请求级拒绝，不换号不罚号，标 bad_request 避免客户端对 502 自动重试
    if (isRaccoonContentBlockedError(text)) {
      throw new ProviderError({
        provider: 'raccoon',
        kind: 'bad_request',
        httpStatus: 400,
        retryable: false,
        message: `Raccoon 内容安全拦截（HTTP ${response.status}）：${text.slice(0, 300) || '(空响应)'}`,
      })
    }

    // ⑤ 登录态失效业务码（200009）：归类 401 以便网关尝试续期/切号
    if (isRaccoonSessionDeadError(text)) {
      throw new ProviderError({
        provider: 'raccoon',
        httpStatus: 401,
        retryable: true,
        message: `Raccoon 登录态失效（HTTP ${response.status}）：${text.slice(0, 300) || '(空响应)'}`,
      })
    }

    // ⑥ 余额/积分不足业务码（1000007 / 14018）：归类 402 以便网关切号
    if (isRaccoonQuotaError(text)) {
      throw new ProviderError({
        provider: 'raccoon',
        httpStatus: 402,
        retryable: true,
        message: `Raccoon 余额不足（HTTP ${response.status}）：${text.slice(0, 300) || '(空响应)'}`,
      })
    }

    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 对话失败（HTTP ${response.status}）：${text.slice(0, 300) || '(空响应)'}`,
      retryable: response.status === 429 || response.status === 402,
    })
  }

  // 兼容 HTTP 200 + application/json 包裹的非 0 业务码（如 200901 / 200109 / 100041 / 200009 / 1000007）
  const respContentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (respContentType.includes('application/json')) {
    const text = await response.clone().text().catch(() => '')
    let bizCode: number | undefined
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      if (typeof obj?.code === 'number') bizCode = obj.code
    } catch {
      // 非 JSON 或截断，交由网关处理
    }
    if (bizCode !== undefined && bizCode !== 0) {
      if (isIamConfirmRequiredError(bizCode, text)) {
        const confirmed = await ensureRaccoonIamConfirm(credential, request.signal, { force: true })
        if (confirmed.confirmed) {
          await response.body?.cancel().catch(() => {})
          return await sendOnce(prepareRaccoonBody(currentBodyObj, request.model))
        }
      }
      await response.body?.cancel().catch(() => {})
      if (isRaccoonRiskRestrictedError(200, text)) {
        throw new RaccoonProviderError({
          code: 'raccoon_risk_restricted',
          httpStatus: 429,
          retryable: true,
          message: `Raccoon 触发临时风控限制 [200109]（已自动隔离冷却并切换其他账号）：${text.slice(0, 240)}`,
        })
      }
      if (isRaccoonContentBlockedError(text)) {
        throw new ProviderError({
          provider: 'raccoon',
          kind: 'bad_request',
          httpStatus: 400,
          retryable: false,
          message: `Raccoon 内容安全拦截（HTTP 200 code=${bizCode}）：${text.slice(0, 300)}`,
        })
      }
      if (isRaccoonSessionDeadError(text)) {
        throw new ProviderError({
          provider: 'raccoon',
          httpStatus: 401,
          retryable: true,
          message: `Raccoon 登录态失效（HTTP 200 code=${bizCode}）：${text.slice(0, 300)}`,
        })
      }
      if (isRaccoonQuotaError(text)) {
        throw new ProviderError({
          provider: 'raccoon',
          httpStatus: 402,
          retryable: true,
          message: `Raccoon 余额不足（HTTP 200 code=${bizCode}）：${text.slice(0, 300)}`,
        })
      }
      throw new ProviderError({
        provider: 'raccoon',
        httpStatus: 200,
        retryable: isRetryableCode(bizCode),
        message: `Raccoon 对话失败（HTTP 200 code=${bizCode}）：${text.slice(0, 300)}`,
      })
    }
  }

  return response
}

// ── 余额 ────────────────────────────────────────────────────────────

/** 读成有限数字；非法返回 `undefined`（**不编造 0**）。 */
function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 查询积分余额（**只读**）。
 *
 * ⚠️ 用 `GET /points/v1/balance` 而**不是** `login/points/grant`：
 * 后者是**写**端点（一次性奖励），在「打开面板」这种高频路径上调用会
 * 意外消费掉那个一次性机会（与 Loomy 的 `first-login` 同型缺陷，
 * `src/raccoon-credits.ts:20-25`）。
 *
 * ⚠️ 各池**分开作 package**：它们的有效期与回补规则都不同
 * （每日积分每日刷新、奖励/充值积分长期有效）。
 */
async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const envelope = await raccoonRequestOk(
    credential,
    `${RACCOON_POINTS_PREFIX}/balance`,
    { method: 'GET' },
    signal,
  )
  const data = envelope.data
  const available = readNumber(data?.available_points)
  if (available === undefined) {
    // ⚠️ `available_points` 是核心字段：没有它就说明响应形状不对。
    // 返回 0 会把「查不到」伪装成「余额为 0」。
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 余额响应缺少 `available_points` 字段：无法确认额度（不返回 0 以免误报为「已用尽」）',
    })
  }

  const packages: ProviderBalance['packages'] = []
  const reward = readNumber(data?.reward_points)
  const daily = readNumber(data?.daily_points)
  const topup = readNumber(data?.topup_points)
  const monthly = readNumber(data?.monthly_points)
  if (reward !== undefined) packages.push({ name: '奖励积分', amount: reward, expiry: 0 })
  if (daily !== undefined) packages.push({ name: '每日积分（每日刷新）', amount: daily, expiry: 0 })
  if (monthly !== undefined && monthly > 0) packages.push({ name: '会员积分', amount: monthly, expiry: 0 })
  if (topup !== undefined) packages.push({ name: '充值积分', amount: topup, expiry: 0 })

  return {
    total: available,
    // ⚠️ **不声称任何过期信息**（`expiring: 0` = 未知）。
    // 服务端只给四个池的余额，**不返回**任何到期字段（参考项目的
    // `makePackage` 同样把 `expiredTime` 留空、`expiredTotal` 置 0，
    // `src/raccoon-credits.ts:106-119,157-162`）。
    // 与 Loomy 的关键差异：Loomy 的每日池有**明确记载**的当日失效语义
    //（`credits-capabilities.js:239-240`「dailyBalance（当日到期，次日重发）」），
    // 而 raccoon 的「每日 300 由服务端自动发放」并未说明该池会清零。
    // ⇒ 凭猜测标一个「即将过期」会让用户以为额度要作废，那比不报更糟。
    expiring: 0,
    earliestExpiry: 0,
    // 极端情形（服务端只给 total 不给分项）也要有至少一个包，否则 UI 空列表
    packages: packages.length > 0 ? packages : [{ name: '可用积分', amount: available, expiry: 0 }],
  }
}

// ── 一次性登录奖励（**不是**每日签到，见文件头） ────────────────────

/** 领取结果。 */
export interface RaccoonGrantResult {
  /** 本次是否真的发放了（`false` = 此前已领过，幂等命中）。 */
  granted: boolean
  /** 发放的额度（服务端未给时回落到 3000）。 */
  points: number
  /** 可读说明。 */
  detail: string
}

/**
 * 领取「桌面端登录奖励」（**一次性，幂等**）。
 *
 * ## ⚠️ 为什么它不是 `checkin()`
 *
 * `Provider.checkin` 的语义是「每日签到」（每天都有收益）。本端点实测是
 * **幂等一次性**的（已领过返回 HTTP 200 + `granted:false`，
 * `src/raccoon-credits.ts:165-172`）。把它挂到 `checkin` 上会让面板
 * 每天渲染一个必然无收益的按钮。
 *
 * 故这里作为**独立导出函数**暴露，`capabilities.checkin` 如实为 `false`
 * （与参考项目 `plugin-src/client/credits-capabilities.js:133` 把 raccoon
 * 登记为 `onboardingTasks`、**无** `dailyCheckin` 是同一口径）。
 *
 * ## ⚠️ 必需 `X-Client-Platform`
 *
 * 该头标识「来自桌面端」，缺了会被拒（`src/raccoon-credits.ts:171-173`）。
 * `raccoonHeaders` 默认就带上它。
 */
export async function grantLoginReward(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher?: typeof fetch,
): Promise<RaccoonGrantResult> {
  const envelope = fetcher === undefined
    ? await raccoonRequestOk(
        credential,
        `${RACCOON_DESKTOP_PREFIX}/login/points/grant`,
        { method: 'POST' },
        signal,
      )
    : await (async (): Promise<RaccoonEnvelope> => {
        await ensureRaccoonIamConfirm(credential, signal, { fetcher })
        const response = await fetcher(`${RACCOON_API_BASE}${RACCOON_DESKTOP_PREFIX}/login/points/grant`, {
          method: 'POST',
          headers: raccoonHeaders(credential),
          signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
        })
        const parsed = await response.json().catch(() => undefined)
        const env = parseEnvelope(parsed, response.status)
        if (!response.ok || env.code !== 0) {
          throw new ProviderError({
            provider: 'raccoon',
            httpStatus: response.status,
            message: envelopeError(env, '领取桌面端登录奖励失败', '/login/points/grant'),
          })
        }
        return env
      })()

  // 无论本次首次发放还是此前已领（幂等），都写入标记避免后续重复打写端点
  credential.extras['loginRewardClaimed'] = 'true'

  // ⚠️ 幂等判据是响应体的 `granted`，**不是** HTTP 状态码
  // （重复领取同样返回 200）。
  if (envelope.data?.granted !== true) {
    return {
      granted: false,
      points: 0,
      detail: '该账号已领取过桌面端登录奖励（每号一次，幂等命中）',
    }
  }

  const popup = typeof envelope.data.popup === 'object' && envelope.data.popup !== null
    ? envelope.data.popup as Record<string, unknown>
    : undefined
  const points = readNumber(popup?.points) ?? RACCOON_LOGIN_REWARD_POINTS
  return { granted: true, points, detail: `已领取桌面端登录奖励 +${points} 积分` }
}

/**
 * 获取当前北京日期字符串（YYYY-MM-DD），用于核对今日每日积分账单。
 */
function shanghaiDateKey(nowMs = Date.now()): string {
  const shifted = new Date(nowMs + 8 * 3600_000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 尽力把账单时间字段解析为毫秒时间戳。 */
function parseBillTimestampMs(item: Record<string, unknown>): number | undefined {
  for (const key of ['created_at', 'create_time', 'createdAt', 'timestamp', 'time']) {
    const raw = item[key]
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw < 1e12 ? raw * 1000 : raw
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const asNum = Number(raw.trim())
      if (Number.isFinite(asNum) && asNum > 0) return asNum < 1e12 ? asNum * 1000 : asNum
      const parsed = Date.parse(raw.trim())
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return undefined
}

/**
 * 商汤 Raccoon 积分领取与每日状态核查：
 *
 * 1. **阶段 1（一次性桌面端登录奖励 +3000，纯 HTTP 免验证码）**：
 *    若凭据尚未打标 `loginRewardClaimed === 'true'`，幂等调用
 *    `POST /api/web/desktop/v1/login/points/grant` 自动补领 3000 积分并写入标记；
 * 2. **阶段 2（每日 +300 积分状态核查，零假阳性）**：
 *    调用 `GET /api/web/office/v3/setting_info` 读取 `daily_point_claim`：
 *    - 命中新版显式滑块领取机制时：仅 `status === 'claimed'` 才认定今日 300 已领；
 *      `status === 'claimable'` 如实提示需前往 xiaohuanxiong.com 手动完成阿里云滑块领取，绝不虚报 +300；
 *    - 未灰度老账号（无 `daily_point_claim`）回落查 `/api/web/points/v2/bills?type=income`，
 *      仅真实核对到今日 `daily_grant` 账单才计入收益。
 */
async function checkin(credential: ProviderCredential, signal: AbortSignal): Promise<CheckinResult> {
  const notes: string[] = []
  let desktopGained = 0
  let desktopClaimed = credential.extras['loginRewardClaimed'] === 'true'

  // ── 阶段 1：一次性桌面端登录奖励（+3000，免验证码，幂等） ──
  if (!desktopClaimed) {
    try {
      const rewardRes = await grantLoginReward(credential, signal)
      desktopClaimed = true
      if (rewardRes.granted && rewardRes.points > 0) {
        desktopGained = rewardRes.points
        notes.push(`已领取桌面端登录奖励 +${desktopGained} 积分`)
      }
    } catch {
      // 桌面端奖励接口偶发失败不阻断后续每日状态检查
    }
  }

  // ── 阶段 2：查询 setting_info 与每日 300 积分领取状态 ──
  const beforeMs = Date.now()
  const settingEnvelope = await raccoonRequestOk(
    credential,
    `${RACCOON_OFFICE_V3_PREFIX}/setting_info`,
    { method: 'GET' },
    signal,
  )

  const settingData = settingEnvelope.data ?? {}
  const rawDailyClaim = settingData.daily_point_claim
  const dailyClaim = typeof rawDailyClaim === 'object' && rawDailyClaim !== null && !Array.isArray(rawDailyClaim)
    ? rawDailyClaim as Record<string, unknown>
    : undefined

  // 分支 A：商汤新版显式领取机制（需网页端阿里云滑块人机验证）
  if (dailyClaim !== undefined && dailyClaim.enabled !== false) {
    const claimStatus = typeof dailyClaim.status === 'string' ? dailyClaim.status.trim().toLowerCase() : ''
    const claimPoints = readNumber(dailyClaim.points) ?? RACCOON_DAILY_GRANT_POINTS

    if (claimStatus === 'claimed') {
      notes.push(`今日 ${claimPoints} 每日积分已领取`)
      if (desktopGained > 0) {
        return {
          alreadyDone: false,
          gained: desktopGained,
          detail: notes.join('；'),
        }
      }
      return {
        alreadyDone: true,
        gained: 0,
        detail: `${notes.join('；')}${desktopClaimed ? '（桌面端登录奖励已领）' : ''}`,
      }
    }

    // status === 'claimable' 或其它未领状态：纯后端无法代过阿里云滑块，如实汇报、绝不虚报 +300
    notes.push(
      `今日 ${claimPoints} 每日积分需前往商汤小浣熊官网（xiaohuanxiong.com）手动完成滑块领取`
        + (desktopGained === 0 && desktopClaimed ? '（一次性 +3000 桌面端登录奖励已领）' : ''),
    )
    return {
      alreadyDone: false,
      gained: desktopGained,
      requiresManual: true,
      detail: notes.join('；'),
    }
  }

  // 分支 B：未灰度老账号（无 daily_point_claim 字段）回落核对今日收入账单
  const todayKey = shanghaiDateKey(beforeMs)
  let dailyPoints: number | undefined
  let todayBillFound = false
  let billCreatedBeforeCall = false

  try {
    const billsEnvelope = await raccoonRequestOk(
      credential,
      `${RACCOON_POINTS_V2_PREFIX}/bills?type=income&paging.limit=50&paging.offset=0`,
      { method: 'GET' },
      signal,
    )
    if (billsEnvelope.code === 0 && billsEnvelope.data !== undefined) {
      const items = Array.isArray(billsEnvelope.data.items)
        ? billsEnvelope.data.items
        : (Array.isArray(billsEnvelope.data.list) ? billsEnvelope.data.list : [])
      for (const raw of items) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
        const item = raw as Record<string, unknown>
        const bizType = typeof item.biz_type === 'string' ? item.biz_type : ''
        const eventName = typeof item.event_name === 'string' ? item.event_name : ''
        if (bizType !== 'daily_grant' && !eventName.includes('每日')) continue
        const tsMs = parseBillTimestampMs(item)
        // 无有效时间戳的历史账单不得误判为今日刚入账
        if (tsMs === undefined || shanghaiDateKey(tsMs) !== todayKey) continue
        const pts = readNumber(item.points ?? item.amount ?? item.change_points)
        if (pts !== undefined && pts <= 0) continue
        todayBillFound = true
        if (pts !== undefined && pts > 0) dailyPoints = pts
        if (tsMs !== undefined && beforeMs - tsMs > 60_000) {
          billCreatedBeforeCall = true
        }
        break
      }
    }
  } catch {
    // 账单查询失败不抛出，按未核实处理
  }

  const settingPoints = readNumber(settingData.daily_points ?? settingData.daily_grant_points)
  const verifiedDailyPoints = dailyPoints ?? (settingPoints !== undefined && settingPoints > 0 ? settingPoints : RACCOON_DAILY_GRANT_POINTS)

  if (todayBillFound && !billCreatedBeforeCall) {
    notes.push(`已确认今日每日积分 +${verifiedDailyPoints} 积分`)
    return {
      alreadyDone: false,
      gained: desktopGained + verifiedDailyPoints,
      detail: notes.join('；'),
    }
  }

  if (billCreatedBeforeCall) {
    notes.push(`今日 Raccoon 每日积分（${verifiedDailyPoints} 分）已入账`)
    return {
      alreadyDone: desktopGained === 0,
      gained: desktopGained,
      detail: notes.join('；'),
    }
  }

  // 未在账单核实到今日 daily_grant：不凭空虚报 +300
  notes.push('账单暂未发现今日每日积分入账（如官方已开启滑块领取，请前往 xiaohuanxiong.com 手动领取）')
  return {
    alreadyDone: false,
    gained: desktopGained,
    requiresManual: desktopGained === 0,
    detail: notes.join('；'),
  }
}

/**
 * 查询「桌面端登录奖励」是否已领。
 *
 * 判据：`GET /api/web/points/v2/bills?type=income` 里是否已有
 * `biz_type === 'reward_grant'` 且 `event_name === '桌面端登录奖励'` 的记录。
 */
export async function fetchLoginRewardStatus(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<{ claimed: boolean; points: number }> {
  let envelope: RaccoonEnvelope
  try {
    await ensureRaccoonIamConfirm(credential, signal)
    envelope = await raccoonRequest(
      credential,
      `${RACCOON_POINTS_V2_PREFIX}/bills?type=income&paging.limit=50&paging.offset=0`,
      { method: 'GET' },
      signal,
    )
  } catch {
    return { claimed: false, points: RACCOON_LOGIN_REWARD_POINTS }
  }
  if (envelope.code !== 0 || envelope.data === undefined) {
    return { claimed: false, points: RACCOON_LOGIN_REWARD_POINTS }
  }

  const items = Array.isArray(envelope.data.items) ? envelope.data.items : []
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (item.biz_type !== 'reward_grant') continue
    if (item.event_name !== RACCOON_LOGIN_REWARD_EVENT_NAME) continue
    const points = readNumber(item.points)
    return { claimed: true, points: points !== undefined && points > 0 ? points : RACCOON_LOGIN_REWARD_POINTS }
  }
  return { claimed: false, points: RACCOON_LOGIN_REWARD_POINTS }
}

// ── 供应商导出 ──────────────────────────────────────────────────────

export const raccoonProvider: Provider = {
  /**
   * 对象判别式：Raccoon 凭据的**独有**字段。
   *
   * ⚠️ 它的 `access_token` + `user_id` 与 buddy 重叠，必须靠
   * `phone`（Raccoon 登录必带手机号）或 `user_id` 的数字形态判别。
   * 实测：不加判别时本地 RACCOON 凭据被判成 buddy（uid=7455957）。
   */
  /**
   * 续期：`POST {base}/api/web/auth/v1/refresh`（body 带 refresh_token）。
   *
   * 实测本地凭据已过期 5 小时 → 所有请求 401；
   * 接上续期后应能自动恢复，而不需要用户重新扫码。
   */
  async refresh(credential, signal) {
    return await refreshRaccoonCredential(credential, signal)
  },

  matchesShape(input) {
    // ## 🔴 必须**先排除** LobsterAI 的凭据（实测缺陷）
    //
    // 用户报「我在本地登录了 lobsterai，你推送上去试试」——实测导入后
    // 它被判成了 **raccoon**（账号以 `raccoon:116092` 出现）。
    //
    // 根因：本函数下面的判据是「`user_id` 是**纯数字**」，而
    // **LobsterAI 的 `user_id` 恰好也是纯数字**（`116092`）⇒ 判别式重叠。
    // 且 `lobsteraiProvider` 当时**没有 `matchesShape`**，
    // 在 `parseCredentialAnywhere` 的循环里会被「形状不属于该供应商」直接跳过
    // ⇒ 凭据落到排在后面的 raccoon 手里。
    //
    // ⚠️ 判据用 LobsterAI 的**独有字段** `first_keyfrom` / `latest_keyfrom`
    //（它的身份载荷必带，Raccoon 协议里没有这个概念）—— 与
    // `lobsterai.ts:299-305` 拒绝 TRAE 凭据用的是同一思路：
    // **靠凭据本身的判别特征分家，而不是靠注册顺序**。
    if (typeof input['first_keyfrom'] === 'string' || typeof input['latest_keyfrom'] === 'string') {
      return false
    }
    if (typeof input['first_keyfrom'] === 'number' || typeof input['latest_keyfrom'] === 'number') {
      return false
    }
    if (typeof input['firstKeyfrom'] === 'string' || typeof input['latestKeyfrom'] === 'string') {
      return false
    }
    // ⚠️ **必须再排除 Loomy**（同一类缺陷的下一个受害者，实测确认）
    //
    // Loomy 的凭据是 `{access_token: <32 位 hex session>, userid, phone, expires_at}`
    // —— **它同样带 11 位 `phone`**（`loomy.ts:513` 读 phone/mobile/phone_number）。
    // 而本函数下面的「有非空 phone 就返回 true」判据**与 Loomy 完全重叠**；
    // 注册表里 `raccoon`（第 10 项）**排在 `loomy`（第 11 项）之前**
    // ⇒ Loomy 凭据会被 Raccoon 抢走，存成 `raccoon:<派生uid>`，一发消息必 401。
    // 症状与上面 LobsterAI 那次完全同型（「导入成功但一发就 401」），用户无从自查。
    //
    // 判据用 Loomy 的**独有特征**排除它：讯飞 session 是 **32 位小写 hex**、
    // userid 是 **15–20 位纯数字**（`loomy.ts:450-452`）。Raccoon 的 token 是
    // 三段式 JWT、user_id 是短纯数字，两者据此可分。
    //
    // ⚠️ 只排除、**不额外要求** raccoon 必须是 JWT —— 保留下面宽松的 phone 分支，
    // 避免把「非 JWT 但确实是 raccoon」的凭据漏判（漏判会让它掉进默认供应商 buddy）。
    const raccoonToken = pickString(input, 'access_token', 'accessToken', 'token')
    if (/^[0-9a-f]{32}$/.test(raccoonToken)) return false
    // ⚠️ userid 的别名要取全（`userid` / `user_id` / `userId`）——
    // Loomy 用 `userid`，DSH 形态用 `user_id`，漏一个就会从那条别名漏进来。
    const maybeLoomyUserid = pickString(input, 'userid', 'user_id', 'userId')
    if (/^\d{15,20}$/.test(maybeLoomyUserid)) return false
    // 有 phone（且已排除 Loomy）⇒ 是 raccoon。
    if (typeof input['phone'] === 'string' && input['phone'] !== '') return true
    // Raccoon 的 user_id 是**纯数字**（buddy 的 user_id 是 UUID 形态）。
    // 走到这里已排除 Loomy 的 15–20 位 userid，故短纯数字归 raccoon。
    return /^\d+$/.test(maybeLoomyUserid)
  },
  id: 'raccoon',
  name: 'Raccoon（商汤）',
  capabilities: {
    /**
     * ✅ 登录可在 Workers 完成（**仅扫码路径**）。
     *
     * 依据：扫码的 `code` 由**客户端自造**、服务端只做轮询查询
     * （`src/raccoon.ts:14-17`、`src/raccoon-oauth.ts:112-118`），
     * 完全绕开那条收不到的 `office-raccoon://auth/callback` 自定义协议。
     * ⚠️ 参考项目里那个 `createServer` 只是承载**登录选择页**的展示壳
     * （`src/raccoon-login-page.ts:35-48`）；本服务里这一页由面板渲染：
     * `/admin/providers/login/start` 返回 `qrSvg`，面板内联显示，用户用微信扫。
     *
     * ⚠️ 这条声明此前是 `false`（「扫码登录已实现但未接线」）。现已接线到
     * `/admin/providers/login/{start,poll}`（见 `src/index.ts` 的 raccoon 分支）
     * —— 目的是让**本服务拥有自己的凭据**：本地 DSH 客户端与本服务此前共用
     * 同一份凭据文件，而 raccoon 的 `refresh_token` 是**一次性轮换**的，
     * 两边互相续期会把对方顶掉（用户报障「账号用一天就废」）。
     */
    login: true,

    listModels: true,
    chat: true,
    balance: true,
    /**
     * ✅ 支持每日 300 积分签到：带桌面客户端头调用 `GET /api/web/office/v3/setting_info`
     * 触发当日入账，并结合 `GET /api/web/points/v2/bills?type=income` 核对到账状态。
     */
    checkin: true,
  },
  parseCredential,
  listModels,
  chat,
  balance,
  checkin,
  /**
   * 429（限流）与 402（余额耗尽）值得换号 —— `Provider` 的缺省语义。
   * 另外补上 401/403：raccoon 的 access_token 寿命约 3 小时
   * （`src/raccoon.ts:45-52`），过期时换号立刻可用；
   * 而 401/403 也可能是 refresh_token 已失效（终态），换号同样正确。
   */
  shouldRotate(status, bodyText) {
    if (bodyText !== undefined) {
      if (isRaccoonContentBlockedError(bodyText)) return false
      if (isRaccoonQuotaError(bodyText) || isRaccoonSessionDeadError(bodyText)) return true
    }
    return status === 429 || status === 402 || status === 401 || status === 403
  },
}

// ── 登录（扫码轮询；供面板调用） ────────────────────────────────────
//
// ⚠️ 与 loomy 同理：这些函数的输出**全部**是「一份 ProviderCredential」，
// 必须与 parseCredential 共用同一套 uid / expiresAt 口径。

/** 一次扫码轮询的结果。 */
export interface RaccoonQrPollResult {
  status: (typeof RACCOON_QR_STATUS)[keyof typeof RACCOON_QR_STATUS]
  /** 仅 `success` 时存在。 */
  credential?: ProviderCredential
  /** 仅 `logging` 时存在（二维码有效期，供页面倒计时）。 */
  expiredAt?: string
}

/** 一次「发起扫码登录」的结果：面板拿它渲染二维码。 */
export interface RaccoonQrLoginStart {
  /** 服务端签发的 `qrcode_code`（新版为 `qr-...`）；轮询时原样回传。 */
  code: string
  /** 二维码**承载的内容** —— 微信扫码后打开的公开登录页（含 `source=platform`）。 */
  qrUrl: string
  /** 内联 SVG 字符串（面板把它插进 DOM 即可，无需前端 QR 逻辑）。 */
  qrSvg: string
  /** 二维码有效期（秒，来自服务端 `expires_in`，缺省 300）。 */
  expiresInSec?: number
  /** 建议轮询间隔（秒，来自服务端 `poll_interval`，缺省 2）。 */
  pollIntervalSec?: number
}

/**
 * 纯本地构造一份占位扫码对象（仅保留向后兼容与离线单测；
 * 线上真实登录请务必调用 {@link startRaccoonQrLogin} 向 IAM 服务端申请有效二维码）。
 */
export function beginRaccoonQrLogin(): RaccoonQrLoginStart {
  const code = generateQrCode()
  const qrUrl = buildQrLoginUrl(code)
  return { code, qrUrl, qrSvg: renderQrSvg(qrUrl) }
}

/**
 * 发起新版商汤 IAM 微信扫码登录：调用 `POST /api/iam/v1/auth/mp/qrcode`
 * 申请服务端签发的 `qrcode_code`（`qr-...`）与 `scan_path`，拼装带
 * `source=platform` 的扫码链接并渲染为内联 SVG。
 *
 * 商汤官网已下线客户端自造 32 位 hex 码模式，未在 IAM 服务端登记的 `code`
 * 被微信扫码后会直接提示「二维码已过期」；必须先由本接口向服务端创建会话。
 */
export async function startRaccoonQrLogin(
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<RaccoonQrLoginStart> {
  let response: Response
  try {
    response = await fetcher(`${RACCOON_API_BASE}${RACCOON_IAM_PREFIX}/auth/mp/qrcode`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Accept-Language': 'zh',
      },
      body: '{}',
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      message: `创建商汤扫码登录会话失败：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `商汤创建二维码响应不是 JSON（HTTP ${response.status}）`,
      retryable: response.status >= 500 || response.status === 429,
    })
  }

  const root = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {}
  const data = typeof root.data === 'object' && root.data !== null && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : undefined
  const codeStr = typeof root.code === 'string' ? root.code : ''
  const qrCode = typeof data?.qrcode_code === 'string' ? data.qrcode_code.trim() : ''
  const scanPath = typeof data?.scan_path === 'string' ? data.scan_path.trim() : '/login/mp'

  if (!response.ok || codeStr !== 'OK' || qrCode === '') {
    const msg = typeof root.message === 'string' && root.message.trim().length > 0
      ? root.message.trim()
      : `HTTP ${response.status}`
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `创建商汤扫码二维码失败（code=${codeStr || response.status}）：${msg}`,
      retryable: response.status >= 500 || response.status === 429,
    })
  }

  const rawExpires = Number(data?.expires_in)
  const expiresInSec = Number.isFinite(rawExpires) && rawExpires > 0 && rawExpires <= 3600
    ? Math.trunc(rawExpires)
    : 300
  const rawPoll = Number(data?.poll_interval)
  const pollIntervalSec = Number.isFinite(rawPoll) && rawPoll > 0 && rawPoll <= 60
    ? Math.trunc(rawPoll)
    : 2

  const qrUrl = buildQrLoginUrl(qrCode, {
    scanPath,
    appname: RACCOON_QR_APPNAME,
    source: 'platform',
  })
  return {
    code: qrCode,
    qrUrl,
    qrSvg: renderQrSvg(qrUrl),
    expiresInSec,
    pollIntervalSec,
  }
}

/**
 * 生成一个扫码用的 32 位小写 hex 随机码（仅用于旧模式离线测试兼容）。
 */
export function generateQrCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/**
 * 构造二维码承载的微信登录页 URL（严格对齐官网前端：`scan_path` + `code` + `appname` + `source=platform`）。
 */
export function buildQrLoginUrl(
  code: string,
  opts: { scanPath?: string; appname?: string; source?: string } = {},
): string {
  const rawPath = (opts.scanPath ?? '/login/mp').trim()
  const safePath = rawPath.startsWith('/') && !rawPath.startsWith('//') && !/[\\\s#]/.test(rawPath)
    ? rawPath
    : '/login/mp'
  const url = new URL(safePath, RACCOON_API_BASE)
  url.search = ''
  url.searchParams.set('code', code)
  url.searchParams.set('appname', opts.appname ?? RACCOON_QR_APPNAME)
  url.searchParams.set('source', opts.source ?? 'platform')
  return url.href
}

/**
 * 轮询一次扫码登录状态。
 *
 * - 新版 IAM 签发码（`code.startsWith('qr-')`）：调用 `POST /api/iam/v1/auth/mp/qrcode/login`，
 *   识别 `AUTH_QRCODE_EXPIRED` → `expired` 及 `pending`/`logging`/`canceled`/`success`；
 * - 历史 32 位 hex 码：保持回退调用旧端点 `POST /api/web/auth/v1/login_with_qrcode_code`。
 *
 * 网络抖动或畸形响应降级为 `pending`，避免单次网络波动中断扫码流程。
 */
export async function pollRaccoonQrLogin(
  code: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<RaccoonQrPollResult> {
  if (code.startsWith('qr-')) {
    return pollRaccoonIamQrLogin(code, signal, fetcher)
  }

  let envelope: RaccoonEnvelope
  try {
    const response = await fetcher(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/login_with_qrcode_code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qrcode_code: code }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
    envelope = parseEnvelope(await response.json(), response.status)
  } catch {
    return { status: RACCOON_QR_STATUS.pending }
  }

  if (envelope.code !== 0 || envelope.data === undefined) return { status: RACCOON_QR_STATUS.pending }

  const status = typeof envelope.data.status === 'string' ? envelope.data.status : ''
  const expiredAt = typeof envelope.data.expired_at === 'string' ? envelope.data.expired_at : undefined

  if (status === RACCOON_QR_STATUS.canceled) return { status: RACCOON_QR_STATUS.canceled }
  if (status === RACCOON_QR_STATUS.logging) {
    return { status: RACCOON_QR_STATUS.logging, ...(expiredAt === undefined ? {} : { expiredAt }) }
  }
  if (status === RACCOON_QR_STATUS.success) {
    const accessToken = typeof envelope.data.access_token === 'string' ? envelope.data.access_token : ''
    const refreshToken = typeof envelope.data.refresh_token === 'string' ? envelope.data.refresh_token : ''
    if (accessToken === '') return { status: RACCOON_QR_STATUS.pending }
    const expMs = decodeJwtExpMs(accessToken)
    const officeIdentity = typeof envelope.data.office_identity === 'string' ? envelope.data.office_identity : ''
    return {
      status: RACCOON_QR_STATUS.success,
      credential: parseCredential({
        access_token: accessToken,
        refresh_token: refreshToken,
        ...(expMs === undefined ? {} : { expires_at: String(expMs) }),
        ...(officeIdentity === '' ? {} : { office_identity: officeIdentity }),
      }),
    }
  }
  return { status: RACCOON_QR_STATUS.pending }
}

/** 轮询新版商汤 IAM 扫码状态（`POST /api/iam/v1/auth/mp/qrcode/login`）。 */
async function pollRaccoonIamQrLogin(
  code: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<RaccoonQrPollResult> {
  let response: Response
  let parsed: unknown
  try {
    response = await fetcher(`${RACCOON_API_BASE}${RACCOON_IAM_PREFIX}/auth/mp/qrcode/login`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Accept-Language': 'zh',
      },
      body: JSON.stringify({ qrcode_code: code }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
    parsed = await response.json()
  } catch {
    return { status: RACCOON_QR_STATUS.pending }
  }

  const root = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {}
  const codeStr = typeof root.code === 'string' ? root.code : ''
  if (codeStr === 'AUTH_QRCODE_EXPIRED') {
    return { status: RACCOON_QR_STATUS.expired }
  }

  const data = typeof root.data === 'object' && root.data !== null && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : undefined
  if (!response.ok || codeStr !== 'OK' || data === undefined) {
    return { status: RACCOON_QR_STATUS.pending }
  }

  const status = typeof data.status === 'string' ? data.status : ''
  if (status === RACCOON_QR_STATUS.canceled) return { status: RACCOON_QR_STATUS.canceled }
  if (status === RACCOON_QR_STATUS.expired) return { status: RACCOON_QR_STATUS.expired }
  if (status === RACCOON_QR_STATUS.logging) {
    return { status: RACCOON_QR_STATUS.logging }
  }
  if (status === RACCOON_QR_STATUS.success) {
    const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : ''
    const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token.trim() : ''
    if (accessToken === '') return { status: RACCOON_QR_STATUS.pending }
    const expMs = decodeJwtExpMs(accessToken)
    const officeIdentity = typeof data.office_identity === 'string' ? data.office_identity.trim() : ''
    return {
      status: RACCOON_QR_STATUS.success,
      credential: parseCredential({
        access_token: accessToken,
        refresh_token: refreshToken,
        ...(expMs === undefined ? {} : { expires_at: String(expMs) }),
        ...(officeIdentity === '' ? {} : { office_identity: officeIdentity }),
      }),
    }
  }
  return { status: RACCOON_QR_STATUS.pending }
}

/**
 * 补全凭据里缺失的 `user_id` / `phone` / `office_identity`。
 *
 * ## 为什么必需
 *
 * 扫码成功后服务端**只给 token**，而 `uid` 只能从 JWT 的 `sub` 推。
 * 一旦 JWT 换了签发方式（或缺 `sub`），凭据就没有稳定主键了。
 * 故登录后立刻拉一次 `GET /user_info` 把它补实。
 *
 * ⚠️ **失败时原样返回、不抛错**：用户信息只用于昵称展示与 uid 稳定化，
 * 不该因为它失败而让整个登录流程失败（登录**已经**成功了）
 * （`src/raccoon-oauth.ts:321-329`）。
 */
export async function enrichRaccoonCredential(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ProviderCredential> {
  // IAM 签发的新 JWT 访问业务侧 `/user_info` 前必须先幂等完成 `/iam/confirm`，否则可能回 200901。
  await ensureRaccoonIamConfirm(credential, signal, { fetcher })

  const fetchUserInfo = async (): Promise<{ ok: boolean; status: number; envelope: RaccoonEnvelope } | undefined> => {
    try {
      const response = await fetcher(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/user_info`, {
        method: 'GET',
        headers: raccoonHeaders(credential),
        signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
      })
      const parsed = await response.json().catch(() => undefined)
      if (parsed === undefined) return undefined
      return { ok: response.ok, status: response.status, envelope: parseEnvelope(parsed, response.status) }
    } catch {
      return undefined
    }
  }

  let res = await fetchUserInfo()
  if (
    res !== undefined
    && res.envelope.code !== 0
    && isIamConfirmRequiredError(res.envelope.code, `${res.envelope.message} ${res.envelope.details}`)
  ) {
    const confirmed = await ensureRaccoonIamConfirm(credential, signal, { fetcher, force: true })
    if (confirmed.confirmed) res = await fetchUserInfo()
  }
  if (res === undefined || !res.ok || res.envelope.code !== 0 || res.envelope.data === undefined) {
    return credential
  }
  const data = res.envelope.data
  const userId = typeof data.id === 'string' ? data.id : ''
  const name = typeof data.name === 'string' ? data.name : ''
  const officeIdentity = typeof data.office_identity === 'string' ? data.office_identity : ''
  const phone = typeof data.phone === 'string' ? data.phone : ''

  // ⚠️ 优先用服务端的 `id` 作 uid —— 它比 JWT 的 `sub` 更稳定
  // （`src/raccoon-oauth.ts:330-355`）。
  const nextUid = userId !== '' ? userId : credential.uid
  const enriched: ProviderCredential = {
    ...credential,
    uid: nextUid,
    nickname: name !== '' ? name : credential.nickname,
    extras: {
      ...credential.extras,
      ...(officeIdentity === '' || officeIdentity === 'personal' ? {} : { orgCode: officeIdentity }),
      ...(phone === '' ? {} : { phone }),
      ...(userId === '' ? {} : { userId }),
    },
  }

  // 新扫码入库时顺手自动领取一次性「桌面端登录奖励」（+3000 积分，纯 HTTP 幂等免验证）；
  // 失败绝不阻断正常登录，后续仍可在签到时补领。
  if (enriched.extras['loginRewardClaimed'] !== 'true') {
    await grantLoginReward(enriched, signal, fetcher).catch(() => undefined)
  }

  return enriched
}

/**
 * 用 `refresh_token` 换新凭据。
 *
 * ## 三条必须守住的语义
 *
 * 1. **服务端可能只返回新的 `access_token`**（不带新 `refresh_token`）——
 *    此时必须**保留旧值**，否则续期一次就把账号变成不可续期
 *    （`src/raccoon-oauth.ts:281-288`）。
 * 2. **服务端不返回的附加字段（昵称、身份、设备号）也要保留** —— 故用
 *    `{...credential}` 展开而不是重建。
 * 3. **401 / 业务码 `200003` 表示 `refresh_token` 已失效**：这是**终态**，
 *    必须明确提示「请重新登录」且**不重试**（`src/raccoon-oauth.ts:289-302`）。
 */
/** Raccoon 一次性 refresh_token 并发 singleflight + 15s 刚轮换旧令牌短路复用。 */
const RACCOON_RECENT_REFRESH_TTL_MS = 15_000
const RACCOON_MAX_RECENT_REFRESH_CACHE = 128

interface RaccoonRecentRefreshEntry {
  prevAccessToken: string
  prevRefreshToken: string
  fresh: ProviderCredential
  at: number
}

const raccoonRefreshInFlight = new Map<string, Promise<ProviderCredential>>()
const raccoonRecentRefreshCache = new Map<string, RaccoonRecentRefreshEntry>()

/** 单测辅助：清空 Raccoon 刷新并发去重表与短期缓存。 */
export function resetRaccoonRefreshStateForTest(): void {
  raccoonRefreshInFlight.clear()
  raccoonRecentRefreshCache.clear()
}

function raceRaccoonRefreshWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('刷新已取消'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error('刷新已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

async function performRaccoonRefreshOnce(
  credential: ProviderCredential,
): Promise<ProviderCredential> {
  const refreshHeaders: Record<string, string> = {
    ...raccoonHeaders(credential),
    'Content-Type': 'application/json',
  }
  // 续期接口不应携带可能已过期的 Authorization 头，避免严格中间件拒绝刷新
  delete refreshHeaders['Authorization']
  delete refreshHeaders['authorization']
  let response: Response
  try {
    response = await fetch(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/refresh`, {
      method: 'POST',
      headers: refreshHeaders,
      body: JSON.stringify({ refresh_token: credential.refreshToken }),
      signal: AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      message: `Raccoon 续期请求失败：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  let envelope: RaccoonEnvelope
  try {
    envelope = parseEnvelope(await response.json(), response.status)
  } catch {
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 续期响应不是 JSON（HTTP ${response.status}）`,
    })
  }

  if (response.status === 401 || envelope.code === 200003) {
    // 终态：`retryable: false`（缺省即 false），且文案必须能指导行动。
    // ⚠️ 刻意保留**连续**的「重新登录」四个字：参考项目就是靠这个子串判定
    // 「需重新登录」这一终态（`src/raccoon-auth.ts:322` 的
    // `message.includes('重新登录')`）。写成「重新扫码登录」会让该判据失配。
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: 'Raccoon 登录态已过期（refresh_token 已失效），请重新登录（微信扫码）',
    })
  }
  if (envelope.code !== 0) {
    throw new ProviderError({
      provider: 'raccoon',
      message: envelopeError(envelope, '续期失败', '/refresh'),
      retryable: isRetryableCode(envelope.code),
    })
  }

  const data = envelope.data ?? {}
  const accessToken = typeof data.access_token === 'string' ? data.access_token : ''
  if (accessToken === '') {
    throw new ProviderError({ provider: 'raccoon', message: 'Raccoon 续期响应缺少 access_token' })
  }
  const nextRefresh = typeof data.refresh_token === 'string' && data.refresh_token.length > 0
    ? data.refresh_token
    : credential.refreshToken
  const expMs = decodeJwtExpMs(accessToken)
  const sessionCapped = isRaccoonSessionCapped(accessToken)
  const nextExtras: Record<string, string> = { ...credential.extras }
  if (sessionCapped) {
    nextExtras['session_capped'] = 'true'
  } else {
    delete nextExtras['session_capped']
  }
  // ⚠️ `{...credential}` 展开保留昵称/身份/设备号等附加字段
  return {
    ...credential,
    accessToken,
    refreshToken: nextRefresh,
    ...(expMs === undefined ? {} : { expiresAt: expMs }),
    extras: nextExtras,
  }
}

export async function refreshRaccoonCredential(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderCredential> {
  if (credential.refreshToken === '') {
    throw new ProviderError({ provider: 'raccoon', message: '凭据缺少 refresh_token，请重新登录' })
  }
  const cacheKey = `raccoon:${credential.uid}`
  const flightKey = `raccoon:${credential.uid}:${credential.refreshToken}`
  const now = Date.now()
  for (const [k, entry] of raccoonRecentRefreshCache) {
    if (now - entry.at > RACCOON_RECENT_REFRESH_TTL_MS) {
      raccoonRecentRefreshCache.delete(k)
    }
  }
  const recent = raccoonRecentRefreshCache.get(cacheKey)
  if (
    recent !== undefined &&
    now - recent.at <= RACCOON_RECENT_REFRESH_TTL_MS &&
    ((credential.accessToken !== '' && credential.accessToken === recent.prevAccessToken) ||
      (credential.refreshToken !== '' && credential.refreshToken === recent.prevRefreshToken)) &&
    recent.fresh.accessToken !== credential.accessToken
  ) {
    return recent.fresh
  }
  let shared = raccoonRefreshInFlight.get(flightKey)
  if (shared === undefined) {
    const prevAccessToken = credential.accessToken
    const prevRefreshToken = credential.refreshToken
    shared = performRaccoonRefreshOnce(credential).then(
      (fresh) => {
        raccoonRecentRefreshCache.delete(cacheKey)
        if (raccoonRecentRefreshCache.size >= RACCOON_MAX_RECENT_REFRESH_CACHE) {
          const oldestKey = raccoonRecentRefreshCache.keys().next().value
          if (oldestKey !== undefined) raccoonRecentRefreshCache.delete(oldestKey)
        }
        raccoonRecentRefreshCache.set(cacheKey, {
          prevAccessToken,
          prevRefreshToken,
          fresh,
          at: Date.now(),
        })
        raccoonRefreshInFlight.delete(flightKey)
        return fresh
      },
      (err) => {
        raccoonRefreshInFlight.delete(flightKey)
        throw err
      },
    )
    raccoonRefreshInFlight.set(flightKey, shared)
  }
  return await raceRaccoonRefreshWithSignal(shared, signal)
}
