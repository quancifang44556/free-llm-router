/**
 * 豆包工作（DoubaoWork，字节跳动）供应商适配器。
 *
 * ## 协议速览（对齐 `doubaowork2api` / `magpie-doubao-work-auth` / `doubao2api`）
 *
 * | 用途 | 端点 | 认证 |
 * |---|---|---|
 * | 扫码发起 | `GET https://accounts.doubao.com/passport/web/get_qrcode/` | 无（收集 Cookie） |
 * | 扫码轮询 | `GET https://accounts.doubao.com/passport/web/check_qrconnect/` | 会话 Cookie + `*.doubao.com` 跳链 |
 * | 账号身份 | `GET https://www.doubao.com/passport/account/info/v2/` | 登录 Cookie |
 * | 启动信息 | `POST https://www.doubao.com/alice/user/launch` | 登录 Cookie + CSRF + 桌面 Query |
 * | 模型目录 | `POST https://www.doubao.com/alice/slot/action_bar_v3/brief_list` | 登录 Cookie + CSRF + 桌面 Query |
 * | 流式对话 | `POST https://www.doubao.com/chat/completion` | 登录 Cookie + CSRF + 桌面头 |
 * | 余额配额 | `POST /alice/commerce/sale/subscription/quota/summary/` + `overview/` + `marketing/card/list/` | 登录 Cookie + CSRF |
 * | 签到查询（只读） | `POST https://www.doubao.com/alice/ug/campaign/v3/detail/` | 登录 Cookie + CSRF |
 *
 * ## 两条红线（来自真实生产事故）
 *
 * 1. **HTTP 200 正文额度墙拦截**：免费额度用尽时，豆包不返 429，而是以 HTTP 200 正文吐出
 *    「近 7 天免费额度已用完，预计12月11日 19:57 恢复」等提示。本适配器在流开头做有界前缀探测
 *    （缓冲前 ~120 字；不匹配立刻放行以保首字速度），命中时立即中止上游流并抛出可换号冷却的
 *    `429` 错误，同时解析 UTC+8 恢复时间 `resetsAt`。
 * 2. **绝不调用 Web 签到写接口 `/alice/ug/campaign/landing/checkin`**：实测 Web 侧调用写入接口
 *    必定返回 `710010702` 且不可逆作废当天 200 额度。`checkin()` 严格只读 `/alice/ug/campaign/v3/detail/`
 *    的 `daily_signin` 状态与连续签到天数，并提示用户前往官方电脑端签到。
 *
 * ## 零 `node:*` 依赖
 *
 * 本文件 100% 使用 Web Standard API（`fetch`、`Request`、`Response`、`ReadableStream`、
 * `TextEncoder`、`TextDecoder`、`crypto.randomUUID`），可在 Cloudflare Workers 与 Node.js 双端零分叉运行。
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

// ─────────────────────────── 协议常量 ───────────────────────────

export const DOUBAOWORK_PROVIDER_ID = 'doubaowork'
export const DOUBAOWORK_PROVIDER_NAME = 'DoubaoWork (豆包工作)'

export const DOUBAOWORK_BASE_URL = 'https://www.doubao.com'
export const DOUBAOWORK_ACCOUNTS_BASE_URL = 'https://accounts.doubao.com'

export const DOUBAOWORK_CHAT_PATH = '/chat/completion'
export const DOUBAOWORK_LAUNCH_PATH = '/alice/user/launch'
export const DOUBAOWORK_BRIEF_LIST_PATH = '/alice/slot/action_bar_v3/brief_list'
export const DOUBAOWORK_QUOTA_SUMMARY_PATH = '/alice/commerce/sale/subscription/quota/summary/'
export const DOUBAOWORK_SUBSCRIPTION_OVERVIEW_PATH = '/alice/commerce/sale/subscription/overview/'
export const DOUBAOWORK_MARKETING_CARD_LIST_PATH = '/alice/commerce/marketing/card/list/'
export const DOUBAOWORK_CAMPAIGN_DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
export const DOUBAOWORK_ACCOUNT_INFO_PATH = '/passport/account/info/v2/'

export const DOUBAOWORK_QR_GET_URL = `${DOUBAOWORK_ACCOUNTS_BASE_URL}/passport/web/get_qrcode/`
export const DOUBAOWORK_QR_CHECK_URL = `${DOUBAOWORK_ACCOUNTS_BASE_URL}/passport/web/check_qrconnect/`
export const DOUBAOWORK_QR_AID = '582478'

/**
 * 豆包工作网页对话应用（aid=497858，`/chat/` 页面 `_ROUTER_DATA.aid` 实测值）。
 *
 * ⚠️ 粘贴浏览器 Cookie 导入时没有显式 app_id，默认必须用 **web 档**
 * （497858 + `web_platform=browser` + 纯 Chrome UA）—— 对齐 magpie 与
 * yyydsz 的 cookie 探测口径；旧默认 1044603 是桌面客户端产品线，拿网页
 * Cookie 打它会被上游回 710012001 / 拿不到工作版模型菜单。
 */
export const DOUBAOWORK_DEFAULT_APP_ID = '497858'
/** 桌面客户端产品线 aid（二维码/客户端 JSON 显式带 desktop 时默认用它）。 */
export const DOUBAOWORK_DESKTOP_APP_ID = '1044603'
export const DOUBAOWORK_DEFAULT_PC_VERSION = '2.36.11'
/** `/chat/` 页面实测的 web 端 pc_version（会随页面升级；解析到就以页面为准）。 */
export const DOUBAOWORK_DEFAULT_WEB_PC_VERSION = '3.50.1'
export const DOUBAOWORK_DEFAULT_RUNTIME_VERSION = '3.45.3'
export const DOUBAOWORK_DEFAULT_CHROMIUM_VERSION = '147.0.7727.149'
export const DOUBAOWORK_DEFAULT_BOT_ID = '7338286299411103781'
export const DOUBAOWORK_DEFAULT_MODEL = 'person-deepseek-v4-1-flash-261017'
export const DOUBAOWORK_DEFAULT_CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3'
export const DOUBAOWORK_SIGNIN_TASK_CODE = 'daily_signin'

export const DOUBAOWORK_API_TIMEOUT_MS = 30_000
export const DOUBAOWORK_CONNECT_TIMEOUT_MS = 60_000
export const DOUBAOWORK_QUOTA_WALL_PROBE_LIMIT = 120

/** 思考档位映射：low=3 / medium=4 / high=5 / xhigh=6 / max=7。 */
export const DOUBAOWORK_REASONING_LEVELS: Readonly<Record<string, number>> = Object.freeze({
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
})

const LEVEL_TO_EFFORT: Readonly<Record<number, string>> = Object.freeze({
  3: 'low',
  4: 'medium',
  5: 'high',
  6: 'xhigh',
  7: 'max',
})

/** 友好别名 → 豆包工作真实上游模型 key。 */
export const DOUBAOWORK_MODEL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  default: 'person-deepseek-v4-1-flash-261017',
  auto: 'person-deepseek-v4-1-flash-261017',
  'deepseek-v4.1-flash': 'person-deepseek-v4-1-flash-261017',
  'deepseek-v4-1-flash': 'person-deepseek-v4-1-flash-261017',
  'deepseek-flash': 'person-deepseek-v4-1-flash-261017',
  'doubao-2.1-lite': 'seed-lite-7b',
  'doubao-2-1-lite': 'seed-lite-7b',
  'doubao-lite': 'seed-lite-7b',
  'seed-lite': 'seed-lite-7b',
  'glm-5.3-flash': 'person-glm-5-3-flash-261111',
  'glm-5-3-flash': 'person-glm-5-3-flash-261111',
  'deepseek-v4-pro': 'person-deepseek-v4-pro-ga-260813',
  'deepseek-v4-pro-ga': 'person-deepseek-v4-pro-ga-260813',
  'deepseek-v4.0-pro': 'person-deepseek-v4-pro-ga-260813',
  'deepseek-pro': 'person-deepseek-v4-pro-ga-260813',
  'glm-5.3': 'person-glm-5-3-261111',
  'glm-5-3': 'person-glm-5-3-261111',
  'kimi-k3.1-pro': 'person-kimi-k3-1-pro-261111',
  'kimi-k3-1-pro': 'person-kimi-k3-1-pro-261111',
  'kimi-k3.1-pro-highspeed': 'person-kimi-k3-1-pro-highspeed-261111',
  'kimi-k3-1-pro-highspeed': 'person-kimi-k3-1-pro-highspeed-261111',
  'kimi-k3.1-highspeed': 'person-kimi-k3-1-pro-highspeed-261111',
  'kimi-k3': 'person-kimi-k3-261111',
})

/** 已实测的 8 个兜底模型目录（动态接口失败时回退）。 */
export const DOUBAOWORK_FALLBACK_MODELS: readonly ProviderModel[] = Object.freeze([
  {
    id: 'person-deepseek-v4-1-flash-261017',
    name: 'DeepSeek V4.1 Flash (默认 · 0.01x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: true,
    priceFactor: 0.01,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'seed-lite-7b',
    name: '豆包 2.1 Lite (Seed Lite 7B · 0.01x)',
    contextWindow: 256_000,
    maxOutput: 8_192,
    supportsImage: true,
    isFree: true,
    priceFactor: 0.01,
    reasoningEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'person-glm-5-3-flash-261111',
    name: 'GLM 5.3 Flash (0.08x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: false,
    priceFactor: 0.08,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'person-deepseek-v4-pro-ga-260813',
    name: 'DeepSeek V4 Pro (0.46x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: false,
    priceFactor: 0.46,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'person-glm-5-3-261111',
    name: 'GLM 5.3 (0.80x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: false,
    priceFactor: 0.8,
    reasoningEfforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'person-kimi-k3-1-pro-261111',
    name: 'Kimi K3.1 Pro (0.95x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: false,
    priceFactor: 0.95,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'person-kimi-k3-1-pro-highspeed-261111',
    name: 'Kimi K3.1 Pro Highspeed (1.44x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: false,
    priceFactor: 1.44,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
  {
    id: 'person-kimi-k3-261111',
    name: 'Kimi K3 (1.48x)',
    contextWindow: 300_000,
    maxOutput: 16_384,
    supportsImage: true,
    isFree: false,
    priceFactor: 1.48,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    canDisableThinking: false,
  },
])

export type DoubaoWorkClientProfile = 'desktop' | 'web'

export type DoubaoWorkErrorCategory =
  | 'auth'
  | 'risk'
  | 'rate_limit'
  | 'bad_request'
  | 'quota_wall'
  | 'quota_unavailable'
  | 'checkin_rejected'
  | 'upstream'

export interface DoubaoWorkErrorClassification {
  category: DoubaoWorkErrorCategory
  httpStatus: number
  retryable: boolean
  code: string
  message: string
  kind?: string
}

/** 带有恢复时间戳（epoch ms）与细分错误码的 DoubaoWork 专用异常。 */
export class DoubaoWorkProviderError extends ProviderError {
  readonly code: string
  readonly category: DoubaoWorkErrorCategory
  /** UTC epoch 毫秒恢复时间（额度墙解析得出时填充）。 */
  readonly resetsAt?: number
  /** Unix 秒恢复时间（兼容上游习惯）。 */
  readonly resetsAtSec?: number

  constructor(input: {
    message: string
    httpStatus: number
    retryable: boolean
    code: string
    category: DoubaoWorkErrorCategory
    resetsAt?: number
    kind?: string
  }) {
    const resolvedKind = input.kind ?? (
      input.category === 'auth'
        ? 'auth_error'
        : input.category === 'bad_request'
          ? 'bad_request'
          : input.category === 'quota_unavailable'
            ? 'unknown'
            : undefined
    )
    super({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: input.message,
      httpStatus: input.httpStatus,
      retryable: input.retryable,
      ...(resolvedKind !== undefined ? { kind: resolvedKind } : {}),
    })
    this.name = 'DoubaoWorkProviderError'
    this.code = input.code
    this.category = input.category
    if (input.resetsAt !== undefined && Number.isFinite(input.resetsAt)) {
      this.resetsAt = input.resetsAt
      this.resetsAtSec = Math.floor(input.resetsAt / 1000)
    }
  }
}

// ─────────────────────────── 基础纯函数 ───────────────────────────

function fnv1a64Hex(input: string): string {
  const FNV_PRIME = 0x100000001b3n
  const FNV_MASK = 0xffffffffffffffffn
  const bytes = new TextEncoder().encode(input)
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x84222325cbf29ce4n
  for (const byte of bytes) {
    h1 = ((h1 ^ BigInt(byte)) * FNV_PRIME) & FNV_MASK
    h2 = ((h2 ^ BigInt(byte ^ 0x5a)) * FNV_PRIME) & FNV_MASK
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`
}

/** 由稳定种子派生 19 位纯数字设备/网页 ID（不以 0 开头）。 */
function deriveNumericId(seed: string): string {
  const hex = fnv1a64Hex(seed).slice(0, 16)
  const val = BigInt(`0x${hex}`) % 8_000_000_000_000_000_000n + 1_000_000_000_000_000_000n
  return val.toString(10)
}

function pickString(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = source[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return ''
}

function asNonNegativeNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return undefined
  const num = Number(typeof value === 'string' ? value.replaceAll(',', '').trim() : value)
  return Number.isFinite(num) && num >= 0 ? num : undefined
}

function normalizeEpochMs(raw: unknown): number {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const asNum = Number(raw)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.floor(asNum * 1000) : Math.floor(asNum)
    }
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.floor(raw * 1000) : Math.floor(raw)
  }
  return 0
}

/** 将 UTC epoch 毫秒格式化为 `YYYY-MM-DD HH:mm:ss UTC+8`（便于网关 `parseResetAt` 直接识别）。 */
export function formatUtcPlus8(epochMs: number): string {
  const shifted = new Date(epochMs + 8 * 3600_000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} `
    + `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())} UTC+8`
}

/** 将 URL 脱敏为 `origin + pathname`（移除 query/hash，防止泄露 ticket/token 参数）。 */
function redactRedirectTarget(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, DOUBAOWORK_BASE_URL)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return rawUrl.split(/[?#]/, 1)[0]?.slice(0, 120) || '(invalid-url)'
  }
}

/**
 * 统一处理敏感请求的意外 HTTP 3xx 响应（替代 Cloudflare Workers 默认不支持的 `redirect: 'error'`）。
 *
 * - 指向非 `https://*.doubao.com` 的外部跳转：拒绝跟随并标记 `cross_origin_redirect`，防止 Cookie/凭据泄露；
 * - 指向 `accounts.doubao.com` 或登录路径（`/passport/`、`/login`、`/auth`）：归类为登录态失效；
 * - 其余 3xx（含缺失 `Location` 头）：拒绝自动跟随并显式报错。
 */
export function handleDoubaoUnexpectedRedirect(
  path: string,
  status: number,
  locationHeader: string | null,
): DoubaoWorkProviderError {
  const rawLoc = locationHeader?.trim() ?? ''
  if (!rawLoc) {
    return new DoubaoWorkProviderError({
      message: `DoubaoWork 接口（${path}）返回异常重定向 HTTP ${status}（缺少 Location 头），已拒绝自动跟随`,
      httpStatus: 502,
      retryable: false,
      code: 'unexpected_redirect',
      category: 'upstream',
    })
  }

  let resolvedUrl: string
  let parsed: URL
  try {
    parsed = new URL(rawLoc, DOUBAOWORK_BASE_URL)
    resolvedUrl = parsed.toString()
  } catch {
    return new DoubaoWorkProviderError({
      message: `DoubaoWork 接口（${path}）返回非法重定向目标（HTTP ${status}）：${redactRedirectTarget(rawLoc)}`,
      httpStatus: 502,
      retryable: false,
      code: 'unexpected_redirect',
      category: 'upstream',
    })
  }

  const safeTarget = redactRedirectTarget(resolvedUrl)
  if (!isTrustedDoubaoUrl(resolvedUrl)) {
    return new DoubaoWorkProviderError({
      message: `已拦截 DoubaoWork 接口（${path}）的跨站重定向（HTTP ${status} → ${safeTarget}），禁止跳转到外部域名以防凭据泄露`,
      httpStatus: 502,
      retryable: false,
      code: 'cross_origin_redirect',
      category: 'upstream',
    })
  }

  const host = parsed.hostname.toLowerCase()
  const lowerPath = parsed.pathname.toLowerCase()
  if (
    host === 'accounts.doubao.com'
    || lowerPath.includes('/passport/')
    || lowerPath.includes('/login')
    || lowerPath.includes('/auth')
  ) {
    return new DoubaoWorkProviderError({
      message: `豆包工作登录态已失效：接口（${path}）被重定向至认证页面（HTTP ${status} → ${safeTarget}）`,
      httpStatus: 401,
      retryable: false,
      code: 'auth_redirect',
      category: 'auth',
    })
  }

  return new DoubaoWorkProviderError({
    message: `DoubaoWork 接口（${path}）返回意外重定向（HTTP ${status} → ${safeTarget}），已拒绝自动跟随`,
    httpStatus: 502,
    retryable: false,
    code: 'unexpected_redirect',
    category: 'upstream',
  })
}

/** 校验 URL 是否位于受信任的 `https://*.doubao.com` 白名单内。 */
export function isTrustedDoubaoUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (parsed.protocol !== 'https:') return false
    if (host !== 'doubao.com' && !host.endsWith('.doubao.com')) return false
    if (parsed.port !== '' && parsed.port !== '443') return false
    if (parsed.username !== '' || parsed.password !== '') return false
    return true
  } catch {
    return false
  }
}

/** 解析 `Cookie:` 头或裸 Cookie 串为键值表。 */
export function parseCookieString(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  const cleaned = raw.trim().replace(/^cookie\s*:\s*/i, '')
  if (!cleaned) return out
  for (const part of cleaned.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (name !== '' && !/[\r\n]/.test(name) && !/[\r\n]/.test(value)) {
      out[name] = value
    }
  }
  return out
}

function serializeCookieMap(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => k.trim() !== '' && v !== '')
    .map(([k, v]) => `${k.trim()}=${v.trim()}`)
    .join('; ')
}

/** 兼容 Workers / Node `Headers.getSetCookie()` 与单字符串 fallback 的 `Set-Cookie` 收集器。 */
function extractSetCookies(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    const list = withGetSetCookie.getSetCookie()
    if (Array.isArray(list) && list.length > 0) return list
  }
  const single = headers.get('set-cookie')
  if (!single) return []
  // 按不在 Expires=Thu, 01 Jan ... 内的逗号切分
  return single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/)
}

function absorbSetCookies(jar: Record<string, string>, headers: Headers): void {
  for (const raw of extractSetCookies(headers)) {
    const pair = raw.split(';', 1)[0] ?? ''
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (!name) continue
    if (value === '') {
      delete jar[name]
    } else {
      jar[name] = value
    }
  }
}

function extractCookiesFromArray(items: unknown[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const domain = typeof rec['domain'] === 'string' ? rec['domain'].toLowerCase() : ''
    if (domain !== '' && !domain.includes('doubao.com')) continue
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : ''
    const value = typeof rec['value'] === 'string' ? rec['value'].trim() : ''
    if (name !== '' && value !== '') out[name] = value
  }
  return out
}

// ─────────────────────────── 凭据解析与识别 ───────────────────────────

/** 裸 Cookie 字符串判别正则：要求包含 `sessionid=` 或 `sessionid_ss=`。 */
export const DOUBAOWORK_BARE_COOKIE_PATTERN = /(?:^|[;\s])(?:cookie\s*:\s*)?(?:sessionid|sessionid_ss)=[^;\s]+/i

/**
 * 判别对象凭据是否属于 DoubaoWork（防抢占其他供应商）。
 */
export function looksLikeDoubaoWorkCredential(input: Record<string, unknown>): boolean {
  if (input['provider'] === DOUBAOWORK_PROVIDER_ID) return true

  // 嵌套包装层递归检查
  for (const wrap of ['credential', 'credentials', 'auth', 'data', 'doubaowork']) {
    const inner = input[wrap]
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      if (looksLikeDoubaoWorkCredential(inner as Record<string, unknown>)) return true
    }
  }

  // 直接含 sessionid / sessionid_ss
  if (
    (typeof input['sessionid'] === 'string' && input['sessionid'].trim() !== '')
    || (typeof input['sessionid_ss'] === 'string' && input['sessionid_ss'].trim() !== '')
  ) {
    return true
  }

  // cookie / Cookie 字段字符串含 sessionid= 或 sessionid_ss=
  for (const key of ['cookie', 'Cookie', 'cookies']) {
    const val = input[key]
    if (typeof val === 'string' && DOUBAOWORK_BARE_COOKIE_PATTERN.test(val)) return true
    if (Array.isArray(val)) {
      const map = extractCookiesFromArray(val)
      if (map['sessionid'] || map['sessionid_ss']) return true
    }
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>
      if (
        (typeof rec['sessionid'] === 'string' && rec['sessionid'].trim() !== '')
        || (typeof rec['sessionid_ss'] === 'string' && rec['sessionid_ss'].trim() !== '')
      ) {
        return true
      }
    }
  }

  // 豆包特征字段组合
  const hasCsrf = typeof input['passport_csrf_token'] === 'string' || typeof input['passportCsrfToken'] === 'string'
  const hasWebVerify = typeof input['s_v_web_id'] === 'string' || typeof input['sVWebId'] === 'string'
  if (hasCsrf && hasWebVerify) return true

  const pcVer = typeof input['pc_version'] === 'string' || typeof input['pcVersion'] === 'string'
  const profile = typeof input['client_profile'] === 'string' || typeof input['clientProfile'] === 'string'
  if (pcVer && profile) return true

  return false
}

/**
 * 解析 DoubaoWork 凭据（支持 Cookie JSON、裸 Cookie 字符串、完整凭据 JSON）。
 */
export function parseDoubaoWorkCredential(raw: unknown): ProviderCredential {
  const fail = (message: string): never => {
    throw new ProviderError({ provider: DOUBAOWORK_PROVIDER_ID, message })
  }

  let source: Record<string, unknown> = {}
  let cookies: Record<string, string> = {}

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) fail('DoubaoWork 凭据不能为空')

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (err) {
        fail(`DoubaoWork 凭据 JSON 解析失败：${err instanceof Error ? err.message : String(err)}`)
      }
      return parseDoubaoWorkCredential(parsed)
    }

    cookies = parseCookieString(trimmed)
  } else if (Array.isArray(raw)) {
    cookies = extractCookiesFromArray(raw)
  } else if (raw !== null && typeof raw === 'object') {
    source = raw as Record<string, unknown>
    for (const wrap of ['credential', 'credentials', 'auth', 'data', 'doubaowork']) {
      const inner = source[wrap]
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
        source = { ...source, ...(inner as Record<string, unknown>) }
        break
      }
    }

    // 1. 先检查 cookies 字段（数组 / 键值对象 / 字符串）
    const rawCookies = source['cookies'] ?? source['cookie'] ?? source['Cookie']
    if (typeof rawCookies === 'string') {
      cookies = { ...cookies, ...parseCookieString(rawCookies) }
    } else if (Array.isArray(rawCookies)) {
      cookies = { ...cookies, ...extractCookiesFromArray(rawCookies) }
    } else if (rawCookies !== null && typeof rawCookies === 'object') {
      for (const [k, v] of Object.entries(rawCookies as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim() !== '') cookies[k.trim()] = v.trim()
      }
    }

    // 2. 如果 accessToken 本身就是 Cookie 字符串，一并解析
    const rawAccessToken = source['accessToken'] ?? source['access_token']
    if (typeof rawAccessToken === 'string' && DOUBAOWORK_BARE_COOKIE_PATTERN.test(rawAccessToken)) {
      cookies = { ...parseCookieString(rawAccessToken), ...cookies }
    }

    // 3. 兼容扁平 Cookie 键值 JSON（如 { sessionid: "...", passport_csrf_token: "..." }）
    for (const ck of [
      'sessionid',
      'sessionid_ss',
      'sid_tt',
      'uid_tt',
      'uid_tt_ss',
      'passport_csrf_token',
      'passport_csrf_token_default',
      's_v_web_id',
      'ttwid',
      'odin_tt',
    ]) {
      const val = source[ck]
      if (typeof val === 'string' && val.trim() !== '' && !cookies[ck]) {
        cookies[ck] = val.trim()
      }
    }
  } else {
    fail('DoubaoWork 凭据必须是裸 Cookie 字符串、Cookie JSON 数组或凭据 JSON 对象')
  }

  const sessionId = cookies['sessionid'] || cookies['sessionid_ss'] || ''
  if (!sessionId) {
    fail('DoubaoWork 凭据缺少有效的 sessionid 或 sessionid_ss Cookie，请从已登录的豆包页面复制完整 Cookie')
  }

  const extrasObj =
    source['extras'] !== null && typeof source['extras'] === 'object' && !Array.isArray(source['extras'])
      ? (source['extras'] as Record<string, unknown>)
      : {}
  const merged: Record<string, unknown> = { ...extrasObj, ...source }

  const passportCsrfToken =
    pickString(merged, 'passport_csrf_token', 'passportCsrfToken', 'csrf_token', 'csrfToken')
    || cookies['passport_csrf_token']
    || cookies['passport_csrf_token_default']
    || ''

  const sVWebId =
    pickString(merged, 's_v_web_id', 'sVWebId', 'fingerprint', 'fp')
    || cookies['s_v_web_id']
    || cookies['fp']
    || ''

  const rawWebId = pickString(merged, 'web_id', 'webId') || cookies['web_id'] || ''
  const rawDeviceId = pickString(merged, 'device_id', 'deviceId') || cookies['device_id'] || ''
  const fallbackNumericId = deriveNumericId(`doubaowork-dev:${sessionId}`)
  const deviceId = /^[1-9]\d*$/.test(rawDeviceId)
    ? rawDeviceId
    : (/^[1-9]\d*$/.test(rawWebId) ? rawWebId : fallbackNumericId)
  const webId = /^[1-9]\d*$/.test(rawWebId) ? rawWebId : deviceId

  // 默认 web 档（粘贴浏览器 Cookie 场景）：aid=497858，纯 Chrome UA。
  // 只有显式声明 desktop 时才回到桌面客户端档（1044603 + SamanthaDoubaoWork UA）。
  const rawProfile = pickString(merged, 'client_profile', 'clientProfile').toLowerCase()
  const clientProfile: DoubaoWorkClientProfile = (rawProfile === 'desktop' || rawProfile === 'pc' || rawProfile === 'client')
    ? 'desktop'
    : 'web'
  const explicitAppId = pickString(merged, 'app_id', 'appId', 'aid')
  const appId = explicitAppId
    || (clientProfile === 'web' ? DOUBAOWORK_DEFAULT_APP_ID : DOUBAOWORK_DESKTOP_APP_ID)
  const explicitPcVersion = pickString(merged, 'pc_version', 'pcVersion', 'client_version', 'clientVersion')
  const pcVersion = explicitPcVersion
    || (clientProfile === 'web' ? DOUBAOWORK_DEFAULT_WEB_PC_VERSION : DOUBAOWORK_DEFAULT_PC_VERSION)
  const botId = pickString(merged, 'bot_id', 'botId', 'assistant_bot_id') || ''
  const userAgent = pickString(merged, 'user_agent', 'userAgent') || ''
  const campaignGroupCode = pickString(merged, 'campaign_group_code', 'campaignGroupCode') || ''
  const ttwid = pickString(merged, 'ttwid') || cookies['ttwid'] || ''

  const explicitUid = pickString(merged, 'user_id_str', 'user_id', 'userId', 'uid')
  const uid = explicitUid !== '' && explicitUid !== '0'
    ? explicitUid
    : `doubaowork-${fnv1a64Hex(cookies['uid_tt'] || sessionId).slice(0, 16)}`

  const nickname =
    pickString(merged, 'nickname', 'name', 'screen_name', 'username')
    || `豆包工作 (${uid.slice(-8)})`

  // 确保关键提取出的 Cookie 也写回 Cookie 头
  if (passportCsrfToken && !cookies['passport_csrf_token']) {
    cookies['passport_csrf_token'] = passportCsrfToken
  }
  if (sVWebId && !cookies['s_v_web_id']) {
    cookies['s_v_web_id'] = sVWebId
  }
  if (ttwid && !cookies['ttwid']) {
    cookies['ttwid'] = ttwid
  }
  // ttwid 也可能藏在客户端导出 JSON 的 cookies 里
  const cookieTtwid = cookies['ttwid'] || ''

  const cookieHeader = serializeCookieMap(cookies)
  const expiresAt = normalizeEpochMs(merged['expires_at'] ?? merged['expiresAt'])

  // 服务端 device 上下文（launch 的 config.web_id / ttwid）是否已经解析过：
  // 只有显式带 web_id/device_id（如扫码从 /chat/ 页面拿到）或已解析过的才算 resolved；
  // 纯 Cookie 导入先走稳定派生 id，首次调用时由 enrichDoubaoWorkContext 用 launch 补齐。
  const hasExplicitDevice = /^[1-9]\d*$/.test(rawWebId) || /^[1-9]\d*$/.test(rawDeviceId)
  const explicitResolved = merged['context_resolved'] === true
    || merged['context_resolved'] === '1'
    || merged['contextResolved'] === true
  const hasTtwid = (ttwid || cookieTtwid) !== ''
  const contextResolved = explicitResolved || (hasExplicitDevice && hasTtwid)

  const extras: Record<string, string> = {
    app_id: appId,
    pc_version: pcVersion,
    client_profile: clientProfile,
    device_id: deviceId,
    web_id: webId,
  }
  if (passportCsrfToken) extras['passport_csrf_token'] = passportCsrfToken
  if (sVWebId) extras['s_v_web_id'] = sVWebId
  if (botId) extras['bot_id'] = botId
  if (userAgent) extras['user_agent'] = userAgent
  if (campaignGroupCode) extras['campaign_group_code'] = campaignGroupCode
  if (ttwid || cookieTtwid) extras['ttwid'] = ttwid || cookieTtwid
  if (contextResolved) extras['context_resolved'] = '1'

  return {
    provider: DOUBAOWORK_PROVIDER_ID,
    uid,
    accessToken: cookieHeader,
    refreshToken: '',
    expiresAt,
    nickname,
    extras,
  }
}

// ─────────────────────────── Query 与请求头构造 ───────────────────────────

export function buildDoubaoWorkUserAgent(
  pcVersion = DOUBAOWORK_DEFAULT_PC_VERSION,
  profile: DoubaoWorkClientProfile = 'desktop',
): string {
  const base = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'
  return profile === 'web' ? base : `${base} SamanthaDoubaoWork/${pcVersion}`
}

/** 构造豆包工作规范公共 Query 参数。 */
export function buildDoubaoWorkQuery(
  credential: ProviderCredential,
  extra: Record<string, string> = {},
): URLSearchParams {
  const profile: DoubaoWorkClientProfile = credential.extras['client_profile'] === 'desktop' ? 'desktop' : 'web'
  const appId = credential.extras['app_id']
    || (profile === 'web' ? DOUBAOWORK_DEFAULT_APP_ID : DOUBAOWORK_DESKTOP_APP_ID)
  const pcVersion = credential.extras['pc_version']
    || (profile === 'web' ? DOUBAOWORK_DEFAULT_WEB_PC_VERSION : DOUBAOWORK_DEFAULT_PC_VERSION)
  const deviceId = credential.extras['device_id'] || deriveNumericId(`doubaowork-dev:${credential.uid}`)
  const webId = credential.extras['web_id'] || deviceId
  const sVWebId = credential.extras['s_v_web_id'] || parseCookieString(credential.accessToken)['s_v_web_id'] || ''
  const ttwid = credential.extras['ttwid'] || parseCookieString(credential.accessToken)['ttwid'] || ''

  const params: Record<string, string> = {
    aid: appId,
    real_aid: appId,
    device_id: deviceId,
    tea_uuid: deviceId,
    web_id: webId,
    device_platform: 'web',
    doubao_device_platform: profile === 'web' ? 'web' : 'desktop',
    web_platform: profile === 'web' ? 'browser' : 'desktop',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
    pkg_type: 'release_version',
    version_code: '20800',
    pc_version: pcVersion,
    doubao_pc_version: pcVersion,
    samantha_web: '1',
    'use-olympus-account': '1',
    channel: 'win',
    tz_name: 'Asia/Shanghai',
    web_tab_id: crypto.randomUUID(),
  }

  if (profile === 'desktop') {
    params['client_platform'] = 'pc_client'
    params['runtime'] = 'web'
    params['runtime_version'] = DOUBAOWORK_DEFAULT_RUNTIME_VERSION
    params['chromium_version'] = DOUBAOWORK_DEFAULT_CHROMIUM_VERSION
  }
  if (sVWebId) {
    params['fp'] = sVWebId
  }
  if (ttwid) {
    params['ttwid'] = ttwid
  }

  for (const [k, v] of Object.entries(extra)) {
    if (v !== '') params[k] = v
  }

  const ordered = new URLSearchParams()
  for (const key of Object.keys(params).sort()) {
    const val = params[key]
    if (val !== undefined) ordered.set(key, val)
  }
  return ordered
}

/** 构造豆包工作官方桌面/Web 请求头。 */
export function buildDoubaoWorkHeaders(
  credential: ProviderCredential,
  options: { accept?: string; stream?: boolean } = {},
): Record<string, string> {
  const profile: DoubaoWorkClientProfile = credential.extras['client_profile'] === 'desktop' ? 'desktop' : 'web'
  const pcVersion = credential.extras['pc_version']
    || (profile === 'web' ? DOUBAOWORK_DEFAULT_WEB_PC_VERSION : DOUBAOWORK_DEFAULT_PC_VERSION)
  const ua = credential.extras['user_agent'] || buildDoubaoWorkUserAgent(pcVersion, profile)
  const csrf =
    credential.extras['passport_csrf_token']
    || parseCookieString(credential.accessToken)['passport_csrf_token']
    || parseCookieString(credential.accessToken)['passport_csrf_token_default']
    || ''

  let cookieHeader = credential.accessToken
  const extraTtwid = credential.extras?.['ttwid']?.trim() ?? ''
  if (extraTtwid && !/[\r\n;]/.test(extraTtwid) && !/(?:^|;\s*)ttwid\s*=/.test(cookieHeader)) {
    cookieHeader = cookieHeader.trim() !== '' ? `${cookieHeader.trim()}; ttwid=${extraTtwid}` : `ttwid=${extraTtwid}`
  }

  const headers: Record<string, string> = {
    Accept: options.accept ?? (options.stream ? 'text/event-stream' : 'application/json, text/plain, */*'),
    'Content-Type': 'application/json',
    Cookie: cookieHeader,
    Origin: DOUBAOWORK_BASE_URL,
    Referer: `${DOUBAOWORK_BASE_URL}/chat/`,
    'User-Agent': ua,
    'agw-js-conv': 'str',
    'x-flow-trace': `04-${crypto.randomUUID().replaceAll('-', '')}`,
    'x-request-id': crypto.randomUUID(),
  }

  if (options.stream) {
    headers['last-event-id'] = 'undefined'
    headers['x-lgw-req-sdk-type'] = '3'
    headers['x-net-sdk-domain-dispatch'] = '1'
    headers['x-ttnet-bypass-decompression'] = '1'
  }
  if (csrf) {
    headers['x-tt-passport-csrf-token'] = csrf
  }
  return headers
}

// ─────────────────────────── 错误码分类 ───────────────────────────

function hasDecisionField(payload: Record<string, unknown> | undefined, rawText: string): boolean {
  if (payload) {
    if (payload['decision'] !== undefined && payload['decision'] !== null && payload['decision'] !== '') {
      return true
    }
    const extra = payload['extra']
    if (extra !== null && typeof extra === 'object' && !Array.isArray(extra)) {
      const dec = (extra as Record<string, unknown>)['decision']
      if (dec !== undefined && dec !== null && dec !== '') return true
    }
    const data = payload['data']
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const dec = (data as Record<string, unknown>)['decision']
      if (dec !== undefined && dec !== null && dec !== '') return true
    }
  }
  return /"decision"\s*:/.test(rawText)
}

function extractDoubaoCode(payload: Record<string, unknown> | undefined): string {
  if (!payload) return ''
  const nestedError =
    payload['error'] !== null && typeof payload['error'] === 'object' && !Array.isArray(payload['error'])
      ? (payload['error'] as Record<string, unknown>)
      : undefined
  const nestedData =
    payload['data'] !== null && typeof payload['data'] === 'object' && !Array.isArray(payload['data'])
      ? (payload['data'] as Record<string, unknown>)
      : undefined

  const candidates = [
    nestedError?.['code'],
    payload['error_code'],
    payload['code'],
    payload['status_code'],
    nestedData?.['error_code'],
    nestedData?.['code'],
  ]
  for (const cand of candidates) {
    if (typeof cand === 'number' && Number.isFinite(cand) && cand !== 0) return String(cand)
    if (typeof cand === 'string' && cand.trim() !== '' && cand.trim() !== '0') return cand.trim()
  }
  return ''
}

function extractDoubaoMessage(payload: Record<string, unknown> | undefined, rawText: string): string {
  if (payload) {
    const nestedError =
      payload['error'] !== null && typeof payload['error'] === 'object' && !Array.isArray(payload['error'])
        ? (payload['error'] as Record<string, unknown>)
        : undefined
    const nestedData =
      payload['data'] !== null && typeof payload['data'] === 'object' && !Array.isArray(payload['data'])
        ? (payload['data'] as Record<string, unknown>)
        : undefined
    const details =
      payload['error_details'] !== null && typeof payload['error_details'] === 'object'
        ? (payload['error_details'] as Record<string, unknown>)
        : undefined

    const candidates = [
      nestedError?.['message'],
      payload['error_msg'],
      details?.['error_message'],
      nestedData?.['description'],
      nestedData?.['error_msg'],
      nestedData?.['message'],
      payload['message'],
      payload['msg'],
    ]
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim() !== '' && c.trim() !== 'error') return c.trim()
    }
  }
  return rawText.trim().slice(0, 300) || '豆包上游返回未知错误'
}

/**
 * 精确分类豆包工作 HTTP 状态码与业务错误码。
 *
 * - `401` / `710012000` / `710012001` / `13` → 鉴权失效（`auth`, 401, retryable=false）
 * - `403` / `412` / `710022002` / `710022004` / `712010702` 及含 `decision` 的 `710012004` → 风控冷却（`risk`, 403, retryable=true）
 * - `429` / `710022005` / `710022006` 及不含 `decision` 的 `710012004` → 限流（`rate_limit`, 429, retryable=true）
 * - `710010202` / `710020202` → 参数错不罚号（`bad_request`, 400, retryable=false）
 * - `710010702` → 签到接口拒绝（`checkin_rejected`, 403, retryable=false）
 */
export function classifyDoubaoWorkError(
  httpStatus: number,
  payload?: Record<string, unknown>,
  rawText = '',
): DoubaoWorkErrorClassification {
  const code = extractDoubaoCode(payload)
  const baseMsg = extractDoubaoMessage(payload, rawText)

  // 1. 鉴权失效
  if (httpStatus === 401 || code === '710012000' || code === '710012001' || code === '13') {
    return {
      category: 'auth',
      httpStatus: 401,
      retryable: false,
      code: code || '401',
      message: `豆包工作登录态已失效（${code || httpStatus}）：${baseMsg}`,
    }
  }

  // 2. 签到接口被拒（不可重试）
  if (code === '710010702') {
    return {
      category: 'checkin_rejected',
      httpStatus: 403,
      retryable: false,
      code,
      message: `豆包工作拒绝了 Web 签到请求（710010702），请在官方电脑版客户端签到：${baseMsg}`,
    }
  }

  // 3. 710012004：含 decision 为风控冷却，无 decision 为普通限流
  if (code === '710012004') {
    if (hasDecisionField(payload, rawText)) {
      return {
        category: 'risk',
        httpStatus: 403,
        retryable: true,
        code: '710012004',
        message: `豆包工作触发风控拦截（710012004 decision），建议换号冷却或前往网页完成验证：${baseMsg}`,
      }
    }
    return {
      category: 'rate_limit',
      httpStatus: 429,
      retryable: true,
      code: '710012004',
      message: `豆包工作限流（710012004）：${baseMsg}`,
    }
  }

  // 4. 风控冷却
  if (
    httpStatus === 403
    || httpStatus === 412
    || code === '710022002'
    || code === '710022004'
    || code === '712010702'
  ) {
    return {
      category: 'risk',
      httpStatus: 403,
      retryable: true,
      code: code || String(httpStatus),
      message: `豆包工作风控冷却（${code || httpStatus}）：${baseMsg}`,
    }
  }

  // 5. 限流
  if (httpStatus === 429 || code === '710022005' || code === '710022006') {
    return {
      category: 'rate_limit',
      httpStatus: 429,
      retryable: true,
      code: code || '429',
      message: `豆包工作触发限流（${code || 429}）：${baseMsg}`,
    }
  }

  // 6. 参数错误（不罚号、不换号）
  if (code === '710010202' || code === '710020202' || (httpStatus === 400 && !code)) {
    return {
      category: 'bad_request',
      httpStatus: 400,
      retryable: false,
      code: code || '400',
      message: `豆包工作参数错误（${code || 400}）：${baseMsg}`,
    }
  }

  const effectiveStatus = httpStatus >= 400 ? httpStatus : 502
  return {
    category: 'upstream',
    httpStatus: effectiveStatus,
    retryable: effectiveStatus >= 500,
    code: code || String(effectiveStatus),
    message: `豆包工作上游错误（${code || effectiveStatus}）：${baseMsg}`,
  }
}

function toDoubaoProviderError(
  httpStatus: number,
  payload?: Record<string, unknown>,
  rawText = '',
): DoubaoWorkProviderError {
  const classified = classifyDoubaoWorkError(httpStatus, payload, rawText)
  return new DoubaoWorkProviderError(classified)
}

// ─────────────────────────── HTTP 200 正文额度墙拦截 ───────────────────────────

/**
 * 额度墙核心正则：只认「明确说额度耗尽」的表达。
 *
 * ⚠️ 旧版把 `预计.*恢复` 也并进来 —— 正常回复只要开头是「预计…恢复」就会被当成
 * 额度墙拦截并冷却账号（假阳性比漏判更糟）。恢复时间只用来补 `resetsAt`，不是墙的判据。
 */
export const DOUBAOWORK_QUOTA_WALL_REGEX =
  /(?:近\s*7\s*天\s*)?免费额度已(?:经)?(?:使用)?(?:用完|用尽|耗尽|完)|额度已(?:经)?(?:使用)?(?:用完|用尽|耗尽|完)/

/** 扩展耗尽表达正则（覆盖「近7天免费额度已用完」「免费额度已使用完」「额度已耗尽」等变体）。 */
const QUOTA_EXHAUSTED_PREFIX_RE =
  /(?:近\s*7\s*天\s*)?免费额度已(?:经)?(?:使用)?(?:用完|用尽|耗尽|完)|额度已(?:经)?(?:使用)?(?:用完|用尽|耗尽|完)/

/** 候选额度墙起手短语（用于流式前缀不匹配时立刻放行，绝不拖慢首字）。 */
const QUOTA_WALL_CANDIDATE_HEADS: readonly string[] = [
  '近7天免费额度已用完',
  '近7天免费额度已用尽',
  '近7天免费额度已使用完',
  '近7天免费额度已耗尽',
  '当前免费额度已用完',
  '您的免费额度已用完',
  '你的免费额度已用完',
  '免费额度已用完',
  '免费额度已用尽',
  '免费额度已使用完',
  '免费额度已耗尽',
  '您的额度已用尽',
  '你的额度已用尽',
  '当前额度已用尽',
  '额度已用尽',
  '额度已用完',
  '额度已耗尽',
  '抱歉免费额度已用完',
  '抱歉您的免费额度已用完',
  '抱歉您的额度已用尽',
  '抱歉当前免费额度已用完',
]

function squeezeQuotaPrefix(text: string): string {
  return text.replace(/[\s，,。、：:！!？?（）()【】[\]]/g, '')
}

/**
 * 从额度墙正文解析恢复时间（UTC+8 北京时间 → UTC epoch ms）。
 *
 * 支持形态：
 * - `2026-12-11 19:57:00` / `2026-12-11 19:57`
 * - `预计12月11日 19:57 恢复` / `12月11日 19:57`
 * - `预计 12-11 19:57 恢复`
 * - `预计今日/今天 19:57 恢复` / `预计明日/明天 08:30 恢复`
 * - `预计 19:57 恢复`
 */
export function parseDoubaoWorkResetAt(text: string, nowMs = Date.now()): number | undefined {
  const s = String(text ?? '')
  if (!s) return undefined

  // 1. 完整年月日时分（可选秒）：2026-12-11 19:57(:00) 或 2026年12月11日 19:57
  const fullMatch = s.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*[T ]?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (fullMatch) {
    const year = Number(fullMatch[1])
    const month = Number(fullMatch[2])
    const day = Number(fullMatch[3])
    const hour = Number(fullMatch[4])
    const minute = Number(fullMatch[5])
    const second = fullMatch[6] !== undefined ? Number(fullMatch[6]) : 0
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 59) {
      return Date.UTC(year, month - 1, day, hour - 8, minute, second, 0)
    }
  }

  // 2. 月日 + 时分：12月11日 19:57 或 12-11 19:57
  const mdMatch =
    s.match(/(?:预计|将于)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?\s*(?:[T ]\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?/)
    || s.match(/(?:预计|将于)?\s*(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (mdMatch) {
    const month = Number(mdMatch[1])
    const day = Number(mdMatch[2])
    const hour = Number(mdMatch[3])
    const minute = Number(mdMatch[4])
    const second = mdMatch[5] !== undefined ? Number(mdMatch[5]) : 0
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 59) {
      const bjNow = new Date(nowMs + 8 * 3600_000)
      const thisYear = bjNow.getUTCFullYear()
      let utc = Date.UTC(thisYear, month - 1, day, hour - 8, minute, second, 0)
      if (utc <= nowMs) {
        utc = Date.UTC(thisYear + 1, month - 1, day, hour - 8, minute, second, 0)
      }
      return utc
    }
  }

  // 3. 今日/今天/明日/明天 + 时分 或 纯时分 + 恢复
  const relMatch = s.match(/(今日|今天|明日|明天)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:后|左右)?\s*(?:恢复|重置)/)
  if (relMatch) {
    const dayWord = relMatch[1] ?? ''
    const hour = Number(relMatch[2])
    const minute = Number(relMatch[3])
    const second = relMatch[4] !== undefined ? Number(relMatch[4]) : 0
    if (hour <= 23 && minute <= 59 && second <= 59) {
      const bjNow = new Date(nowMs + 8 * 3600_000)
      let addDays = dayWord === '明日' || dayWord === '明天' ? 1 : 0
      let utc = Date.UTC(
        bjNow.getUTCFullYear(),
        bjNow.getUTCMonth(),
        bjNow.getUTCDate() + addDays,
        hour - 8,
        minute,
        second,
        0,
      )
      if (dayWord === '' && utc <= nowMs) {
        addDays = 1
        utc = Date.UTC(
          bjNow.getUTCFullYear(),
          bjNow.getUTCMonth(),
          bjNow.getUTCDate() + addDays,
          hour - 8,
          minute,
          second,
          0,
        )
      }
      return utc
    }
  }

  return undefined
}

export interface QuotaWallProbeResult {
  /** 是否命中额度墙。 */
  wall: boolean
  /** 尚未确定、需要继续短暂缓冲更多前缀字。 */
  hold: boolean
  /** 若命中但尚未看到「恢复」时间，建议最多再多收几个字以抓全恢复时间。 */
  awaitingResetTime?: boolean
  /** 解析出的 UTC epoch ms 恢复时间。 */
  resetsAt?: number
}

/**
 * 探测流式正文前缀是否为豆包 HTTP 200 额度墙。
 *
 * - 只检查前 120 字；
 * - 一旦前缀偏离所有候选额度墙起手语，立即返回 `{ wall: false, hold: false }` 放行，不拖慢首字。
 */
export function probeDoubaoWorkQuotaWall(text: string, nowMs = Date.now()): QuotaWallProbeResult {
  const head = String(text ?? '').slice(0, DOUBAOWORK_QUOTA_WALL_PROBE_LIMIT)

  if (QUOTA_EXHAUSTED_PREFIX_RE.test(head.slice(0, 60))) {
    const resetsAt = parseDoubaoWorkResetAt(text, nowMs)
    const awaitingResetTime = resetsAt === undefined && !/恢复|重置/.test(text) && text.length < DOUBAOWORK_QUOTA_WALL_PROBE_LIMIT
    return {
      wall: true,
      hold: false,
      ...(awaitingResetTime ? { awaitingResetTime: true } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    }
  }

  if (text.length >= DOUBAOWORK_QUOTA_WALL_PROBE_LIMIT) {
    return { wall: false, hold: false }
  }

  const squeezed = squeezeQuotaPrefix(head)
  if (!squeezed) {
    return { wall: false, hold: true }
  }

  // 只要仍是任一候选墙文起手语的前缀，短暂保留缓冲
  const maybeHead = QUOTA_WALL_CANDIDATE_HEADS.some((cand) => cand.startsWith(squeezed) || squeezed.startsWith(cand))
  return { wall: false, hold: maybeHead }
}

/** 构造额度墙 429 异常（附带可读 UTC+8 恢复时刻，便于网关 `parseResetAt` 自动冷却到恢复点）。 */
export function buildDoubaoWorkQuotaWallError(text: string, nowMs = Date.now()): DoubaoWorkProviderError {
  const resetsAt = parseDoubaoWorkResetAt(text, nowMs)
  const snippet = text.trim().slice(0, 200)
  const resetSuffix = resetsAt !== undefined ? `（将在 ${formatUtcPlus8(resetsAt)} 恢复）` : ''
  return new DoubaoWorkProviderError({
    message: `豆包工作额度已耗尽（HTTP 200 额度墙拦截）：${snippet}${resetSuffix}`,
    httpStatus: 429,
    retryable: true,
    code: 'quota_exhausted',
    category: 'quota_wall',
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  })
}

// ─────────────────────────── 纯 HTTP 扫码登录 ───────────────────────────

export interface DoubaoWorkQrStartResult {
  token: string
  /** Data URL（`data:image/png;base64,...`）或原始二维码字符串。 */
  qrcode: string
  qrcodeIndexUrl: string
  expireTime: number
  /** 会话 Cookie 映射，轮询时原样传回。 */
  cookies: Record<string, string>
}

export type DoubaoWorkQrPollStatus = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'cancelled'

export interface DoubaoWorkQrPollResult {
  status: DoubaoWorkQrPollStatus
  rawStatus: string
  cookies: Record<string, string>
  credential?: ProviderCredential
  userId?: string
  nickname?: string
  webId?: string
}

const QR_COMMON_QUERY: Readonly<Record<string, string>> = Object.freeze({
  aid: DOUBAOWORK_QR_AID,
  language: 'zh',
  next: `${DOUBAOWORK_BASE_URL}/`,
  is_from_ttaccountsdk: '1',
  passport_jssdk_version: '4.4.6',
  passport_jssdk_type: 'normal',
  sdk_version: '2.2.11-doubao.0',
  pkg_type: 'release_version',
  version_code: '20800',
  device_platform: 'desktop',
})

function mapQrStatus(raw: unknown): DoubaoWorkQrPollStatus {
  const word = String(raw ?? '').trim().toLowerCase()
  if (['confirmed', 'success', '3', '6'].includes(word)) return 'confirmed'
  if (['scanning', 'scanned', '2', '5'].includes(word)) return 'scanned'
  if (['expired', '4', '7'].includes(word)) return 'expired'
  if (['canceled', 'cancelled', 'refused', '8'].includes(word)) return 'cancelled'
  return 'waiting'
}

/** 从 `/chat/` HTML 提取 `window._ROUTER_DATA` 中的 `web_id` 与上下文。 */
export function extractDoubaoRouterWebContext(html: string): {
  webId: string
  appId?: string
  pcVersion?: string
} {
  const match = html.match(/window\s*\.\s*_ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i)
  if (match && match[1]) {
    try {
      const root = JSON.parse(match[1]) as Record<string, unknown>
      const loaderData = root['loaderData'] as Record<string, unknown> | undefined
      const layoutOuter = loaderData?.['chat_layout'] as Record<string, unknown> | undefined
      const layout = (layoutOuter?.['chat_layout'] ?? layoutOuter) as Record<string, unknown> | undefined
      const launchCore = layout?.['launchCore'] as Record<string, unknown> | undefined
      const webId = pickString(launchCore ?? layout ?? root, 'web_id', 'webId')
      const appId = pickString(layout ?? {}, 'aid', 'app_id')
      const pcVersion = pickString(layout ?? {}, 'pc_version', 'client_version')
      if (/^[1-9]\d*$/.test(webId)) {
        return {
          webId,
          ...(appId ? { appId } : {}),
          ...(pcVersion ? { pcVersion } : {}),
        }
      }
    } catch {
      // 回落正则提取
    }
  }
  const fallbackMatch = html.match(/"web_id"\s*:\s*"?([1-9]\d{6,})"?/)
  if (fallbackMatch && fallbackMatch[1]) {
    return { webId: fallbackMatch[1] }
  }
  return { webId: '' }
}

function buildTimedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/**
 * 发起 DoubaoWork 纯 HTTP 扫码登录（获取二维码与 token）。
 */
export async function startDoubaoWorkQrLogin(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<DoubaoWorkQrStartResult> {
  const url = `${DOUBAOWORK_QR_GET_URL}?${new URLSearchParams(QR_COMMON_QUERY).toString()}`
  const jar: Record<string, string> = {}

  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'User-Agent': buildDoubaoWorkUserAgent(),
        Origin: DOUBAOWORK_BASE_URL,
        Referer: `${DOUBAOWORK_BASE_URL}/`,
      },
      signal: buildTimedSignal(signal, DOUBAOWORK_API_TIMEOUT_MS),
    })
  } catch (err) {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: `发起豆包扫码登录网络失败：${err instanceof Error ? err.message : String(err)}`,
      retryable: true,
    })
  }

  absorbSetCookies(jar, response.headers)
  if (response.status >= 300 && response.status < 400) {
    const loc = response.headers.get('location')
    await response.body?.cancel().catch(() => {})
    throw handleDoubaoUnexpectedRedirect('/passport/web/get_qrcode/', response.status, loc)
  }
  if (!response.ok) {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      httpStatus: response.status,
      message: `豆包获取登录二维码失败（HTTP ${response.status}）`,
    })
  }

  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null
  const data =
    json?.['data'] !== null && typeof json?.['data'] === 'object' && !Array.isArray(json?.['data'])
      ? (json['data'] as Record<string, unknown>)
      : {}

  const errCode = pickString(data, 'error_code')
  if (errCode !== '' && errCode !== '0') {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: `豆包拒绝生成二维码（error_code=${errCode}）：${pickString(data, 'description', 'message')}`,
    })
  }

  const token = pickString(data, 'token')
  if (!token) {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: '豆包扫码接口未返回有效的 token',
    })
  }

  const rawQr = pickString(data, 'base64_image', 'qrcode')
  const qrcode = rawQr && !rawQr.startsWith('data:') && !rawQr.startsWith('http')
    ? `data:image/png;base64,${rawQr}`
    : rawQr
  const qrcodeIndexUrl = pickString(data, 'qrcode_index_url')
  const expireSec = asNonNegativeNumber(data['expire_time'])
  const expireTime = expireSec
    ? (expireSec < 1e12 ? expireSec * 1000 : expireSec)
    : Date.now() + 180_000

  return {
    token,
    qrcode,
    qrcodeIndexUrl,
    expireTime,
    cookies: jar,
  }
}

/**
 * 轮询豆包扫码状态；确认后安全跟随 `*.doubao.com` 白名单跳链（最多 5 跳）收集 Cookie，
 * 并查询 `/passport/account/info/v2/` 与 `/chat/` `_ROUTER_DATA` 完成凭据拼装。
 */
export async function pollDoubaoWorkQrLogin(
  session: { token: string; cookies?: Record<string, string> } | string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<DoubaoWorkQrPollResult> {
  const token = typeof session === 'string' ? session.trim() : session.token.trim()
  if (!token) {
    throw new ProviderError({ provider: DOUBAOWORK_PROVIDER_ID, message: '轮询扫码缺少 token' })
  }
  const jar: Record<string, string> = typeof session === 'string' ? {} : { ...(session.cookies ?? {}) }
  const ua = buildDoubaoWorkUserAgent()

  const requestWithJar = async (rawUrl: string, accept = 'application/json'): Promise<Response> => {
    if (!isTrustedDoubaoUrl(rawUrl)) {
      throw new ProviderError({
        provider: DOUBAOWORK_PROVIDER_ID,
        message: `拒绝访问非 *.doubao.com 白名单地址：${redactRedirectTarget(rawUrl)}`,
      })
    }
    const cookieHeader = serializeCookieMap(jar)
    const csrfToken = jar['passport_csrf_token'] || jar['passport_csrf_token_default'] || ''
    const headers: Record<string, string> = {
      Accept: accept,
      'User-Agent': ua,
      Origin: DOUBAOWORK_BASE_URL,
      Referer: `${DOUBAOWORK_BASE_URL}/`,
    }
    if (cookieHeader) headers['Cookie'] = cookieHeader
    // 🔴 实测根因：字节 check_qrconnect 强校验 x-tt-passport-csrf-token，缺失必返 error_code=2035「非法请求」
    if (csrfToken) headers['x-tt-passport-csrf-token'] = csrfToken

    let res: Response
    try {
      res = await fetchImpl(rawUrl, {
        method: 'GET',
        redirect: 'manual',
        headers,
        signal: buildTimedSignal(signal, DOUBAOWORK_API_TIMEOUT_MS),
      })
    } catch (err) {
      throw new ProviderError({
        provider: DOUBAOWORK_PROVIDER_ID,
        message: `豆包扫码轮询网络异常：${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      })
    }
    absorbSetCookies(jar, res.headers)
    return res
  }

  const checkUrl = `${DOUBAOWORK_QR_CHECK_URL}?${new URLSearchParams({ ...QR_COMMON_QUERY, token }).toString()}`
  const checkRes = await requestWithJar(checkUrl)
  if (checkRes.status >= 300 && checkRes.status < 400) {
    const loc = checkRes.headers.get('location')
    await checkRes.body?.cancel().catch(() => {})
    throw handleDoubaoUnexpectedRedirect('/passport/web/check_qrconnect/', checkRes.status, loc)
  }
  if (!checkRes.ok) {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      httpStatus: checkRes.status,
      message: `豆包扫码状态查询失败（HTTP ${checkRes.status}）`,
    })
  }

  const checkJson = (await checkRes.json().catch(() => null)) as Record<string, unknown> | null
  const data =
    checkJson?.['data'] !== null && typeof checkJson?.['data'] === 'object' && !Array.isArray(checkJson?.['data'])
      ? (checkJson['data'] as Record<string, unknown>)
      : {}

  // 严禁吞掉上游业务错误（如 error_code=2035 非法请求）：此前漏检 error_code 会把空 status 静默映成 waiting 死转圈。
  // 2156 是 Passport 短时频控（同 IP 轮询过密），按可重试处理保住登录会话并让面板退避，
  // 而不是把它当终态错误销毁二维码（yyydsz 实测：等 15~30 秒后同一 token 继续可用）。
  const checkErrCode = pickString(data, 'error_code')
  if (checkErrCode !== '' && checkErrCode !== '0') {
    const desc = pickString(data, 'description', 'message') || '未知错误'
    const rateLimited = checkErrCode === '2156'
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      httpStatus: checkRes.status,
      retryable: rateLimited,
      message: rateLimited
        ? `豆包扫码状态查询触发频控（error_code=2156）：请等待 15~30 秒后重试；若多次出现，说明当前出口 IP 被字节风控，建议在本机浏览器登录 www.doubao.com 后复制 Cookie 到面板「导入凭据」`
        : `豆包扫码状态校验失败（error_code=${checkErrCode}）：${desc}`,
    })
  }

  const rawStatus = String(data['status'] ?? '')
  const status = mapQrStatus(rawStatus)

  if (status !== 'confirmed') {
    return { status, rawStatus, cookies: jar }
  }

  // 跟随 redirect_url（仅限 *.doubao.com 白名单，最多 5 跳）
  let redirectUrl = pickString(data, 'redirect_url')
  if (redirectUrl) {
    try {
      redirectUrl = new URL(redirectUrl, DOUBAOWORK_ACCOUNTS_BASE_URL).toString()
    } catch {
      throw new ProviderError({
        provider: DOUBAOWORK_PROVIDER_ID,
        message: `豆包扫码返回了非法的 redirect_url：${redactRedirectTarget(redirectUrl)}`,
      })
    }
  }
  for (let hop = 0; hop < 5 && redirectUrl; hop += 1) {
    if (!isTrustedDoubaoUrl(redirectUrl)) {
      throw new ProviderError({
        provider: DOUBAOWORK_PROVIDER_ID,
        message: `扫码跳转地址超出 *.doubao.com 白名单，已中止：${redactRedirectTarget(redirectUrl)}`,
      })
    }
    const hopRes = await requestWithJar(redirectUrl, 'text/html,application/xhtml+xml,*/*')
    const loc = hopRes.headers.get('location')
    await hopRes.body?.cancel().catch(() => {})
    // 仅在 3xx 响应时继续跟随 Location，避免把非重定向响应带的 Location 头误当跳链
    if (hopRes.status < 300 || hopRes.status >= 400 || !loc) break
    try {
      redirectUrl = new URL(loc, redirectUrl).toString()
    } catch {
      throw new ProviderError({
        provider: DOUBAOWORK_PROVIDER_ID,
        message: `豆包扫码返回了非法的跳转 Location：${redactRedirectTarget(loc)}`,
      })
    }
  }

  // 查询账号身份 /passport/account/info/v2/
  const infoQuery = new URLSearchParams({
    aid: DOUBAOWORK_QR_AID,
    real_aid: DOUBAOWORK_QR_AID,
    account_sdk_source: 'web',
    sdk_version: '2.2.5',
  }).toString()
  const infoRes = await requestWithJar(`${DOUBAOWORK_BASE_URL}${DOUBAOWORK_ACCOUNT_INFO_PATH}?${infoQuery}`)
  if (infoRes.status >= 300 && infoRes.status < 400) {
    const loc = infoRes.headers.get('location')
    await infoRes.body?.cancel().catch(() => {})
    throw handleDoubaoUnexpectedRedirect(DOUBAOWORK_ACCOUNT_INFO_PATH, infoRes.status, loc)
  }
  const infoJson = (await infoRes.json().catch(() => ({}))) as Record<string, unknown>
  const userInfo =
    infoJson['data'] !== null && typeof infoJson['data'] === 'object' && !Array.isArray(infoJson['data'])
      ? (infoJson['data'] as Record<string, unknown>)
      : infoJson

  const userId = pickString(userInfo, 'user_id_str', 'user_id')
  const nickname = pickString(userInfo, 'name', 'screen_name') || '豆包扫码账号'

  // 拉取 /chat/ 解析 _ROUTER_DATA 中的 web_id（失败不阻断，但能取到就保留）
  let webId = ''
  let appId = DOUBAOWORK_DEFAULT_APP_ID
  let pcVersion = DOUBAOWORK_DEFAULT_PC_VERSION
  try {
    const chatRes = await requestWithJar(`${DOUBAOWORK_BASE_URL}/chat/`, 'text/html')
    if (chatRes.status >= 300 && chatRes.status < 400) {
      await chatRes.body?.cancel().catch(() => {})
    } else if (chatRes.ok) {
      const html = await chatRes.text()
      const ctx = extractDoubaoRouterWebContext(html)
      webId = ctx.webId
      if (ctx.appId) appId = ctx.appId
      if (ctx.pcVersion) pcVersion = ctx.pcVersion
    }
  } catch {
    // 网页上下文拉取失败时保留已拿到的 Cookie 与身份，走稳定派生 web_id
  }

  const credential = parseDoubaoWorkCredential({
    provider: DOUBAOWORK_PROVIDER_ID,
    cookies: jar,
    user_id_str: userId,
    nickname,
    ...(webId ? { web_id: webId, device_id: webId } : {}),
    app_id: appId,
    pc_version: pcVersion,
    client_profile: 'web',
  })

  return {
    status: 'confirmed',
    rawStatus,
    cookies: jar,
    credential,
    ...(userId ? { userId } : {}),
    nickname,
    ...(webId ? { webId } : {}),
  }
}

// ─────────────────────────── 底层 JSON 请求 ───────────────────────────

async function doubaoPostJson(
  credential: ProviderCredential,
  path: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  extraQuery: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const url = `${DOUBAOWORK_BASE_URL}${path}?${buildDoubaoWorkQuery(credential, extraQuery).toString()}`
  let response: Response
  try {
    // ⚠️ Cloudflare Workers 默认未开启 fetch_redirect_error，不可使用 redirect: 'error'；
    // 改用 redirect: 'manual' 并手动检查 3xx 拦截跳转，以防 Cookie/CSRF 泄露到其他域名。
    response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: buildDoubaoWorkHeaders(credential, { stream: false }),
      body: JSON.stringify(body),
      signal: buildTimedSignal(signal, DOUBAOWORK_API_TIMEOUT_MS),
    })
  } catch (err) {
    if (signal.aborted) {
      throw new ProviderError({ provider: DOUBAOWORK_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: `请求 DoubaoWork 失败（${path}）：${err instanceof Error ? err.message : String(err)}`,
      retryable: true,
    })
  }

  if (response.status >= 300 && response.status < 400) {
    const loc = response.headers.get('location')
    await response.body?.cancel().catch(() => {})
    throw handleDoubaoUnexpectedRedirect(path, response.status, loc)
  }

  const rawText = await response.text().catch(() => '')
  let parsed: Record<string, unknown> | undefined
  try {
    const json = JSON.parse(rawText) as unknown
    if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
      parsed = json as Record<string, unknown>
    }
  } catch {
    parsed = undefined
  }

  if (!response.ok) {
    throw toDoubaoProviderError(response.status, parsed, rawText)
  }

  if (!parsed) {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      httpStatus: 502,
      message: `DoubaoWork ${path} 返回非 JSON 响应：${rawText.slice(0, 200)}`,
    })
  }

  const code = extractDoubaoCode(parsed)
  if (code !== '' && code !== '200') {
    throw toDoubaoProviderError(200, parsed, rawText)
  }
  if (parsed['message'] === 'error') {
    throw toDoubaoProviderError(200, parsed, rawText)
  }

  return parsed
}

// ─────────────────────────── 模型目录与别名 ───────────────────────────

/** 将友好别名或原始 ID 解析为豆包工作真实上游模型 key。 */
export function resolveDoubaoWorkModel(rawModel: string): string {
  const cleaned = rawModel.trim().replace(/^doubaowork\//i, '')
  if (!cleaned) return DOUBAOWORK_DEFAULT_MODEL
  const mapped = DOUBAOWORK_MODEL_ALIASES[cleaned.toLowerCase()]
  if (mapped) return mapped
  // 去掉可选 doubao- 前缀再试一次
  const stripped = cleaned.replace(/^doubao-/i, '').toLowerCase()
  return DOUBAOWORK_MODEL_ALIASES[stripped] ?? cleaned
}

/** 映射思考强度到豆包工作档位值（low=3 / medium=4 / high=5 / xhigh=6 / max=7）。 */
export function mapDoubaoWorkReasoningLevel(body: Record<string, unknown>, fallback = 5): number {
  const reasoningObj =
    body['reasoning'] !== null && typeof body['reasoning'] === 'object' && !Array.isArray(body['reasoning'])
      ? (body['reasoning'] as Record<string, unknown>)
      : undefined
  const thinkingObj =
    body['thinking'] !== null && typeof body['thinking'] === 'object' && !Array.isArray(body['thinking'])
      ? (body['thinking'] as Record<string, unknown>)
      : undefined

  const raw = body['reasoning_effort'] ?? reasoningObj?.['effort'] ?? thinkingObj?.['effort']
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 3 && raw <= 7) {
    return raw
  }
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase()
    if (key in DOUBAOWORK_REASONING_LEVELS) {
      return DOUBAOWORK_REASONING_LEVELS[key] ?? fallback
    }
    const asNum = Number(key)
    if (Number.isInteger(asNum) && asNum >= 3 && asNum <= 7) return asNum
  }
  return fallback
}

function parseTagRate(tags: unknown): { priceFactor?: number; isFree: boolean; tagText: string } {
  if (!Array.isArray(tags)) return { isFree: false, tagText: '' }
  for (const tag of tags) {
    const rawText =
      tag !== null && typeof tag === 'object' && typeof (tag as Record<string, unknown>)['text'] === 'string'
        ? String((tag as Record<string, unknown>)['text'])
        : (typeof tag === 'string' ? tag : '')
    const normalized = rawText
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/．/g, '.')
      .replace(/[ｘＸ×]/g, 'x')
      .trim()
    if (!normalized) continue
    const m = normalized.match(/(\d+(?:\.\d+)?)\s*(?:x|倍)/i)
    if (m && m[1]) {
      const rate = Number(m[1])
      if (Number.isFinite(rate)) {
        return { priceFactor: rate, isFree: rate <= 0.01, tagText: normalized }
      }
    }
    if (/免费/.test(normalized)) {
      return { priceFactor: 0, isFree: true, tagText: normalized }
    }
  }
  return { isFree: false, tagText: '' }
}

/**
 * 解析 `/alice/slot/action_bar_v3/brief_list` 返回的 `active_switch_conf.menu_conf_v2`（兼容多种嵌套结构）。
 */
export function parseDoubaoWorkModels(payload: unknown): ProviderModel[] {
  const knownById = new Map(DOUBAOWORK_FALLBACK_MODELS.map((m) => [m.id, m]))
  const found = new Map<string, ProviderModel>()

  const visit = (node: unknown, depth = 0): void => {
    if (depth > 16 || node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 500)) visit(item, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    const rec = node as Record<string, unknown>

    // 优先进入 active_switch_conf.menu_conf_v2
    const switchConf = rec['active_switch_conf']
    if (switchConf !== null && typeof switchConf === 'object' && !Array.isArray(switchConf)) {
      const sc = switchConf as Record<string, unknown>
      const menu = sc['menu_conf_v2'] ?? sc['menu_conf']
      if (menu !== undefined) {
        visit(menu, depth + 1)
        return
      }
    }

    const key = typeof rec['model_item_key'] === 'string' ? rec['model_item_key'].trim() : ''
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : ''
    const subConf =
      rec['subscribe_config'] !== null && typeof rec['subscribe_config'] === 'object'
        ? (rec['subscribe_config'] as Record<string, unknown>)
        : undefined

    if (key && name && subConf?.['need_upgrade'] !== true) {
      const modesRaw = Array.isArray(rec['conversation_mode_list'])
        ? rec['conversation_mode_list']
        : (Array.isArray(rec['modes']) ? rec['modes'] : [])
      // 兼容字符串数组（['office']）与对象数组（[{ mode_id: '3', ... }]）
      const modes = modesRaw.map((m) => (typeof m === 'string' ? m : JSON.stringify(m ?? '')))
      const agentMode = rec['agent_mode']
      const validAgent = agentMode === undefined || agentMode === null || String(agentMode) === '1'
      const validMode = modes.length === 0
        || modes.some((m) => ['3', 'office', 'creation', 'work'].includes(m) || /"office"|"mode_id"\s*:\s*"?(3|office)\b/.test(m))

      if (validAgent && validMode && !/^\d+$/.test(key)) {
        const base = knownById.get(key)
        const extraRaw = rec['model_extra_params']
        let extraParams: Record<string, unknown> = {}
        if (typeof extraRaw === 'string') {
          try {
            const parsedExtra = JSON.parse(extraRaw) as unknown
            if (parsedExtra !== null && typeof parsedExtra === 'object') {
              extraParams = parsedExtra as Record<string, unknown>
            }
          } catch {
            // 忽略非法 JSON
          }
        } else if (extraRaw !== null && typeof extraRaw === 'object' && !Array.isArray(extraRaw)) {
          extraParams = extraRaw as Record<string, unknown>
        }

        const win =
          asNonNegativeNumber(extraParams['total_window_size'])
          ?? asNonNegativeNumber(rec['context_window'])
          ?? base?.contextWindow
          ?? (extraParams['memory_profile'] === '256k' ? 256_000 : 300_000)

        const { priceFactor, isFree, tagText } = parseTagRate(rec['tag_list'])
        const effectiveRate = priceFactor ?? base?.priceFactor

        const effortConf =
          rec['reasoning_effort_config'] !== null && typeof rec['reasoning_effort_config'] === 'object'
            ? (rec['reasoning_effort_config'] as Record<string, unknown>)
            : undefined
        const optList = Array.isArray(effortConf?.['option_list']) ? effortConf['option_list'] : []
        const efforts: string[] = []
        for (const opt of optList) {
          const lv =
            opt !== null && typeof opt === 'object'
              ? Number((opt as Record<string, unknown>)['level'])
              : Number(opt)
          const effortName = LEVEL_TO_EFFORT[lv]
          if (effortName && !efforts.includes(effortName)) efforts.push(effortName)
        }
        const finalEfforts = efforts.length > 0 ? efforts : (base?.reasoningEfforts ?? ['low', 'medium', 'high', 'xhigh', 'max'])
        const defaultLv = Number(effortConf?.['default_level'])
        const defaultEffort =
          (LEVEL_TO_EFFORT[defaultLv] && finalEfforts.includes(LEVEL_TO_EFFORT[defaultLv] ?? ''))
            ? LEVEL_TO_EFFORT[defaultLv]
            : (base?.defaultEffort ?? finalEfforts[0])

        const displayName =
          tagText && !name.includes(tagText)
            ? `${name} (${tagText})`
            : (effectiveRate !== undefined && !name.includes('x') ? `${name} (${effectiveRate.toFixed(2)}x)` : name)

        found.set(key, {
          id: key,
          name: displayName,
          contextWindow: win,
          maxOutput: base?.maxOutput ?? 16_384,
          supportsImage: typeof rec['image_input'] === 'boolean' ? rec['image_input'] : (base?.supportsImage ?? true),
          isFree: isFree || (effectiveRate !== undefined && effectiveRate <= 0.01),
          ...(effectiveRate !== undefined ? { priceFactor: effectiveRate } : {}),
          reasoningEfforts: finalEfforts,
          ...(defaultEffort ? { defaultEffort } : {}),
          canDisableThinking: false,
        })
      }
    }

    for (const child of Object.values(rec)) {
      if (child !== null && typeof child === 'object') visit(child, depth + 1)
    }
  }

  visit(payload)
  return [...found.values()]
}

/** 找到 `{` 起始的 JSON 对象结束位置（字符串内的花括号不计）。 */
function findJsonObjectEnd(source: string, start: number): number {
  let depth = 0
  let quoted = false
  let escaped = false
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (escaped) { escaped = false; continue }
    if (quoted && ch === '\\') { escaped = true; continue }
    if (ch === '"') { quoted = !quoted; continue }
    if (quoted) continue
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * 从 `/chat/` 的 SSR HTML 提取工作版完整模型菜单（`minified` 页面内联 `"modeSelectData"`）。
 *
 * 对齐 magpie `parseSsrModels`：`/alice/slot/action_bar_v3/brief_list` 现在通常只回
 * `entry_list`（底部工具条），真正的 office 多模型菜单由服务端内联在页面 SSR 里。
 */
export function parseDoubaoWorkSsrModels(html: string): ProviderModel[] {
  if (typeof html !== 'string' || html === '') return []
  const key = '"modeSelectData"'
  for (let at = 0; ;) {
    const found = html.indexOf(key, at)
    if (found < 0) return []
    at = found + key.length
    let i = at
    while (i < html.length && /\s/.test(html[i] ?? '')) i += 1
    if (html[i] !== ':') continue
    i += 1
    while (i < html.length && /\s/.test(html[i] ?? '')) i += 1
    if (html[i] !== '{') continue
    const end = findJsonObjectEnd(html, i)
    if (end < 0) continue
    try {
      const data = JSON.parse(html.slice(i, end)) as unknown
      const models = parseDoubaoWorkModels({ modeSelectData: data })
      if (models.length > 0) return models
    } catch {
      // 尝试下一个 modeSelectData
    }
  }
}

/** 合并动态目录（按出现顺序优先）+ 兜底 8 模型（只补缺，不全量覆盖账号实际菜单）。 */
function mergeDoubaoWorkModels(...lists: ReadonlyArray<readonly ProviderModel[]>): ProviderModel[] {
  const merged = new Map<string, ProviderModel>()
  for (const list of lists) {
    for (const model of list) {
      if (!merged.has(model.id)) merged.set(model.id, model)
    }
  }
  return [...merged.values()]
}

/**
 * 用 `/alice/user/launch` 补齐账号级服务端上下文（`config.web_id` / `ttwid` / `bot_id` / 活动组）。
 *
 * 纯 Cookie 导入时没有服务端下发的设备号；用稳定派生值也能请求，但用 launch 返回的
 * 服务端认可值（`web_id` / `ttwid`）更符合官方网页会话，能避免「缺设备标识」型风控
 * （magpie `session.mjs` 的实测记录）。结果写回 `credential.extras` 供调用方持久化。
 */
export async function enrichDoubaoWorkContext(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<void> {
  if (credential.extras['context_resolved'] === '1') return
  let launch: Record<string, unknown>
  try {
    launch = await doubaoPostJson(credential, DOUBAOWORK_LAUNCH_PATH, {}, signal)
  } catch (err) {
    if (err instanceof DoubaoWorkProviderError && err.category === 'auth') throw err
    return
  }
  const data =
    launch['data'] !== null && typeof launch['data'] === 'object' && !Array.isArray(launch['data'])
      ? (launch['data'] as Record<string, unknown>)
      : launch
  const config =
    data['config'] !== null && typeof data['config'] === 'object' && !Array.isArray(data['config'])
      ? (data['config'] as Record<string, unknown>)
      : undefined
  const webId = pickString(config ?? {}, 'web_id', 'webId') || pickString(data, 'web_id', 'webId')
  const ttwid = pickString(config ?? {}, 'ttwid') || pickString(data, 'ttwid')
  const botId = pickString(data, 'assistant_bot_id')
  const ugInfo = data['ug_campaign_info']
  const groupCode = ugInfo !== null && typeof ugInfo === 'object'
    ? pickString(ugInfo as Record<string, unknown>, 'campaign_group_code')
    : ''
  if (/^[1-9]\d*$/.test(webId)) {
    credential.extras['device_id'] = webId
    credential.extras['web_id'] = webId
  }
  if (ttwid) {
    credential.extras['ttwid'] = ttwid
    const cookieMap = parseCookieString(credential.accessToken)
    if (cookieMap['ttwid'] === undefined) {
      cookieMap['ttwid'] = ttwid
      credential.accessToken = serializeCookieMap(cookieMap)
    }
  }
  if (/^[1-9]\d*$/.test(botId)) credential.extras['bot_id'] = botId
  if (groupCode) credential.extras['campaign_group_code'] = groupCode
  credential.extras['context_resolved'] = '1'
}

/** 拉取 `/chat/` HTML（用于 SSR 模型菜单；非关键路径，失败返回空串）。 */
async function fetchDoubaoWorkChatHtml(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<string> {
  let url = `${DOUBAOWORK_BASE_URL}/chat/`
  try {
    for (let hop = 0; hop < 4; hop += 1) {
      if (!isTrustedDoubaoUrl(url)) return ''
      const res = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        headers: buildDoubaoWorkHeaders(credential, { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', stream: false }),
        signal: buildTimedSignal(signal, DOUBAOWORK_API_TIMEOUT_MS),
      })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        await res.body?.cancel().catch(() => {})
        if (!loc) return ''
        const next = new URL(loc, url).toString()
        if (!isTrustedDoubaoUrl(next)) return ''
        url = next
        continue
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        return ''
      }
      return await res.text()
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * 动态拉取模型目录：先 `/alice/user/launch` 取 `assistant_bot_id`、`campaign_group_code`
 * 与设备上下文，再依次尝试 `/alice/slot/action_bar_v3/brief_list` 与 `/chat/` SSR
 * `modeSelectData`；非鉴权类失败时优雅回退 8 个已实测模型（与动态项合并，只补缺）。
 */
export async function listModels(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderModel[]> {
  let botId = credential.extras['bot_id'] || DOUBAOWORK_DEFAULT_BOT_ID
  let campaignGroupCode = credential.extras['campaign_group_code'] || ''

  try {
    await enrichDoubaoWorkContext(credential, signal)
    const launch = await doubaoPostJson(credential, DOUBAOWORK_LAUNCH_PATH, {}, signal)
    const launchData =
      launch['data'] !== null && typeof launch['data'] === 'object'
        ? (launch['data'] as Record<string, unknown>)
        : launch
    const discoveredBot = pickString(launchData, 'assistant_bot_id')
    if (/^[1-9]\d*$/.test(discoveredBot)) {
      botId = discoveredBot
      credential.extras['bot_id'] = botId
    }
    const ugInfo = launchData['ug_campaign_info']
    if (ugInfo !== null && typeof ugInfo === 'object') {
      const code = pickString(ugInfo as Record<string, unknown>, 'campaign_group_code')
      if (code) {
        campaignGroupCode = code
        credential.extras['campaign_group_code'] = code
      }
    }
    const config = launchData['config'] !== null && typeof launchData['config'] === 'object'
      ? (launchData['config'] as Record<string, unknown>)
      : undefined
    const launchWebId = pickString(config ?? {}, 'web_id') || pickString(launchData, 'web_id')
    if (/^[1-9]\d*$/.test(launchWebId)) {
      credential.extras['device_id'] = launchWebId
      credential.extras['web_id'] = launchWebId
    }
    const launchTtwid = pickString(config ?? {}, 'ttwid') || pickString(launchData, 'ttwid')
    if (launchTtwid) credential.extras['ttwid'] = launchTtwid
    credential.extras['context_resolved'] = '1'
  } catch (err) {
    if (err instanceof DoubaoWorkProviderError && err.category === 'auth') {
      throw err
    }
    // launch 临时失败不阻断目录拉取，沿用默认 bot_id
  }

  let live: ProviderModel[] = []
  try {
    const brief = await doubaoPostJson(
      credential,
      DOUBAOWORK_BRIEF_LIST_PATH,
      {
        language_code: 'zh',
        bot_id: botId,
        ...(campaignGroupCode ? { campaign_group_code: campaignGroupCode } : {}),
      },
      signal,
    )
    live = parseDoubaoWorkModels(brief)
  } catch (err) {
    if (err instanceof DoubaoWorkProviderError && err.category === 'auth') {
      throw err
    }
  }

  let ssr: ProviderModel[] = []
  if (live.length === 0) {
    const html = await fetchDoubaoWorkChatHtml(credential, signal)
    if (html) ssr = parseDoubaoWorkSsrModels(html)
  }

  return mergeDoubaoWorkModels(live, ssr, DOUBAOWORK_FALLBACK_MODELS)
}

// ─────────────────────────── 对话请求组装 ───────────────────────────

function extractOpenAiMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part)
    } else if (part !== null && typeof part === 'object') {
      const rec = part as Record<string, unknown>
      if ((rec['type'] === 'text' || rec['type'] === 'input_text') && typeof rec['text'] === 'string') {
        parts.push(rec['text'])
      }
    }
  }
  return parts.join('')
}

/** 工具桥接指令（对齐 magpie `protocol.mjs` 的文本约定，豆包上游不支持原生 function tools）。 */
export const DOUBAOWORK_TOOL_INSTRUCTION =
  '工具传输协议：需要调用外部工具时，只输出一个完整 JSON 对象，不加 Markdown、不加解释，格式为'
  + '{"content":"要说的文字或空字符串","tool_calls":[{"name":"工具名","arguments":{}}]}。'
  + '工具名和参数必须严格使用 tools 中给出的名称与 parameters Schema；只能提出调用，不要编造执行结果。'
  + 'tool_choice 为 required 或指定了工具名时必须返回对应调用；parallel_tool_calls 为 false 时最多一个。'
  + 'tool_choice 为 auto 且无需调用工具时，直接输出答复正文，不要包成 JSON。'

export function doubaoWorkToolsEnabled(body: Record<string, unknown>): boolean {
  return Array.isArray(body['tools']) && body['tools'].length > 0 && body['tool_choice'] !== 'none'
}

/** 从 OpenAI `tools` 数组提取给模型的精简定义。 */
function buildDoubaoWorkToolSpecs(body: Record<string, unknown>): Array<Record<string, unknown>> {
  if (!Array.isArray(body['tools'])) return []
  const out: Array<Record<string, unknown>> = []
  for (const raw of body['tools']) {
    if (raw === null || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    const fn = rec['function'] !== null && typeof rec['function'] === 'object' && !Array.isArray(rec['function'])
      ? (rec['function'] as Record<string, unknown>)
      : rec
    const name = typeof fn['name'] === 'string' ? fn['name'].trim() : ''
    if (!name) continue
    out.push({
      name,
      ...(typeof fn['description'] === 'string' && fn['description'] !== '' ? { description: fn['description'] } : {}),
      ...(fn['parameters'] !== undefined && fn['parameters'] !== null ? { parameters: fn['parameters'] } : {}),
    })
  }
  return out
}

/** 解析模型按工具传输协议返回的 JSON；不是该形状时返回 undefined（按普通正文处理）。 */
export function decodeDoubaoWorkToolReply(text: string): {
  content: string
  toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
} | undefined {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return undefined
  const attempts: string[] = []
  const fenced = trimmed.match(/```[a-zA-Z]*\s*([\s\S]*?)```/)
  if (fenced && fenced[1]) attempts.push(fenced[1].trim())
  attempts.push(trimmed)
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) attempts.push(trimmed.slice(first, last + 1))
  for (const candidate of attempts) {
    let value: unknown
    try {
      value = JSON.parse(candidate)
    } catch {
      continue
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const rec = value as Record<string, unknown>
    if (!('tool_calls' in rec) && !('content' in rec)) continue
    const rawCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'] : []
    const toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []
    for (const rawCall of rawCalls) {
      if (rawCall === null || typeof rawCall !== 'object' || Array.isArray(rawCall)) continue
      const call = rawCall as Record<string, unknown>
      const nestedFn = call['function'] !== null && typeof call['function'] === 'object'
        ? (call['function'] as Record<string, unknown>)
        : undefined
      const name = typeof call['name'] === 'string'
        ? call['name'].trim()
        : (typeof nestedFn?.['name'] === 'string' ? nestedFn['name'].trim() : '')
      if (!name) continue
      const rawArgs = call['arguments'] ?? nestedFn?.['arguments']
      let argsText = '{}'
      if (typeof rawArgs === 'string' && rawArgs.trim() !== '') argsText = rawArgs
      else if (rawArgs !== undefined && rawArgs !== null) {
        try { argsText = JSON.stringify(rawArgs) } catch { argsText = '{}' }
      }
      toolCalls.push({
        id: `call_${crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`,
        type: 'function',
        function: { name, arguments: argsText },
      })
    }
    const content = typeof rec['content'] === 'string' ? rec['content'] : ''
    if (toolCalls.length === 0 && !('content' in rec)) continue
    // 普通回答被包成 {"content": "..."} 也拆出正文（工具场景下模型偶尔这样回）
    return { content, toolCalls }
  }
  return undefined
}

function buildDoubaoPrompt(body: Record<string, unknown>): string {
  const rawMessages = Array.isArray(body['messages']) ? body['messages'] : []
  if (rawMessages.length === 0) {
    throw new DoubaoWorkProviderError({
      message: '豆包工作请求缺少 messages 数组',
      httpStatus: 400,
      retryable: false,
      code: 'invalid_request',
      category: 'bad_request',
    })
  }

  const instructions: string[] = []
  const turns: Array<{ role: string; text: string }> = []
  for (const item of rawMessages) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const role = String(rec['role'] ?? 'user')
    if (Array.isArray(rec['content'])) {
      for (const part of rec['content']) {
        if (part !== null && typeof part === 'object') {
          const t = (part as Record<string, unknown>)['type']
          if (t === 'image_url' || t === 'image' || t === 'input_image') {
            throw new DoubaoWorkProviderError({
              message: '豆包工作当前适配器尚未实现图片上传（attachment_block），请改用纯文本或切换到其他供应商',
              httpStatus: 400,
              retryable: false,
              code: 'image_not_supported',
              category: 'bad_request',
            })
          }
        }
      }
    }
    const text = extractOpenAiMessageText(rec['content'])
    if (role === 'system' || role === 'developer') {
      if (text) instructions.push(text)
    } else {
      turns.push({ role, text })
    }
  }

  let conversationText = ''
  if (turns.length === 1 && instructions.length === 0) {
    conversationText = turns[0]?.text ?? ''
  } else {
    const labels: Record<string, string> = { user: '用户', assistant: '助手', tool: '工具' }
    const sections: string[] = []
    if (instructions.length > 0) {
      sections.push(`系统指令：\n${instructions.join('\n')}`)
    }
    if (turns.length === 1 && turns[0]?.role === 'user') {
      sections.push(turns[0].text)
    } else if (turns.length > 0) {
      sections.push(turns.map((t) => `${labels[t.role] ?? t.role}：${t.text}`).join('\n\n'))
    }
    conversationText = sections.join('\n\n')
  }

  // 工具桥接 / 结构化输出：上游豆包工作接口不接受原生 tools，必须把协议编进提示词
  const preamble: string[] = []
  if (doubaoWorkToolsEnabled(body)) {
    const specs = buildDoubaoWorkToolSpecs(body)
    if (specs.length > 0) {
      preamble.push(DOUBAOWORK_TOOL_INSTRUCTION)
      preamble.push(`可用工具：${JSON.stringify(specs)}`)
      const choice = body['tool_choice']
      const parallel = body['parallel_tool_calls']
      preamble.push(
        `当前 tool_choice=${JSON.stringify(choice ?? 'auto')}；parallel_tool_calls=${JSON.stringify(parallel ?? true)}。`
        + '现在输出下一条 assistant 回复。',
      )
    }
  }
  const format = body['response_format']
  if (format !== null && typeof format === 'object') {
    const fmt = format as Record<string, unknown>
    if (fmt['type'] === 'json_object') preamble.push('只输出一个合法 JSON 对象，不加 Markdown。')
    else if (fmt['type'] === 'json_schema' && typeof fmt['json_schema'] === 'object' && fmt['json_schema'] !== null) {
      const schema = (fmt['json_schema'] as Record<string, unknown>)['schema']
      if (schema !== undefined) preamble.push(`只输出符合下面 JSON Schema 的 JSON，不加 Markdown：${JSON.stringify(schema)}`)
    }
  }
  if (preamble.length > 0) {
    return `${preamble.join('\n')}\n\n${conversationText}`
  }
  return conversationText
}

/** 构造发往 `/chat/completion` 的豆包工作请求体。 */
export function buildDoubaoWorkChatPayload(
  credential: ProviderCredential,
  model: string,
  body: Record<string, unknown>,
): { payload: Record<string, unknown>; resolvedModel: string; promptText: string; reasoningLevel: number } {
  const resolvedModel = resolveDoubaoWorkModel(model)
  const promptText = buildDoubaoPrompt(body)
  const reasoningLevel = mapDoubaoWorkReasoningLevel(body, 5)
  const botId = credential.extras['bot_id'] || DOUBAOWORK_DEFAULT_BOT_ID
  const itemId = resolvedModel === 'seed-lite-7b' || resolvedModel.startsWith('person-') ? 10001 : 9
  const known = DOUBAOWORK_FALLBACK_MODELS.find((m) => m.id === resolvedModel)
  const windowSize = known?.contextWindow ?? 300_000
  const memoryProfile = windowSize >= 300_000 ? '300k_230' : '256k'

  const payload: Record<string, unknown> = {
    client_meta: {
      bot_id: botId,
      conversation_id: '',
      local_conversation_id: `local_${crypto.randomUUID().replaceAll('-', '')}`,
      last_section_id: '',
      last_message_index: 0,
      local_permissions: [],
    },
    messages: [
      {
        local_message_id: crypto.randomUUID(),
        message_status: 0,
        content_block: [
          {
            block_type: 10000,
            block_id: crypto.randomUUID(),
            parent_id: '',
            content: {
              text_block: {
                text: promptText,
                icon_url: '',
                icon_url_dark: '',
                summary: '',
              },
              pc_event_block: '',
            },
            meta_info: [],
            extra_info: {},
            append_fields: [],
          },
        ],
      },
    ],
    option: {
      need_create_conversation: true,
      send_message_scene: '',
      create_time_ms: Date.now(),
      unique_key: crypto.randomUUID(),
      agent_mode: 1,
      need_deep_think: itemId,
      conversation_mode: 2,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: {
        model_item_key: resolvedModel,
        mode_id: '3',
        reasoning_effort: String(reasoningLevel),
      },
      model_config: {
        model_item_key: resolvedModel,
        model_extra_params: {
          total_window_size: String(windowSize),
          memory_profile: memoryProfile,
        },
        reasoning_effort: reasoningLevel,
      },
      aggregate_params: {
        conversation_mode: '2',
        mode_id: '3',
        model_item_key: resolvedModel,
        agent_mode: '1',
        reasoning_effort: String(reasoningLevel),
        provider_id: '',
      },
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: false,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_from: 0,
      scene_type: 0,
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      click_clear_context: false,
      from_suggest: false,
      tts_switch: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      is_regen: false,
      is_replace: false,
      disable_sse_cache: false,
      select_text_action: '',
      start_seq: 0,
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      is_ai_playground: false,
      is_old_user: true,
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
    },
    chat_ability: {},
    user_context: [],
    ext: {
      is_finish: '1',
      agent_mode: '1',
      use_deep_think: String(itemId),
      sub_conv_firstmet_type: '1',
      collection_id: '',
      commerce_credit_config_enable: '0',
    },
  }

  return { payload, resolvedModel, promptText, reasoningLevel }
}

// ─────────────────────────── SSE 解析与 OpenAI 转换 ───────────────────────────

interface DoubaoBlockState {
  blockId: string
  blockType: number
  parentId: string
  text: string
}

export interface DoubaoStreamDelta {
  content?: string
  reasoning_content?: string
}

export interface DoubaoUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

interface RawSseEvent {
  event: string
  data: string
}

function findSseBoundary(buffer: string): { start: number; end: number } | undefined {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')
  const cr = buffer.indexOf('\r\r')
  let start = -1
  let end = -1
  if (crlf >= 0) { start = crlf; end = crlf + 4 }
  if (cr >= 0 && (start < 0 || cr < start)) { start = cr; end = cr + 2 }
  if (lf >= 0 && (start < 0 || lf < start)) { start = lf; end = lf + 2 }
  return start < 0 ? undefined : { start, end }
}

function parseRawSseEvent(raw: string): RawSseEvent | undefined {
  if (!raw.trim()) return undefined
  let event = 'message'
  const lines: string[] = []
  for (const line of raw.split(/\r\n|\r|\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) lines.push(line.slice(5).trim())
  }
  if (lines.length === 0) return undefined
  return { event, data: lines.join('\n') }
}

function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff)
    ) {
      cjk += 1
    }
  }
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

function extractBlocksFromHolder(holder: unknown): Array<Record<string, unknown>> {
  if (holder === null || typeof holder !== 'object') return []
  const rec = holder as Record<string, unknown>
  if (Array.isArray(rec['content_block'])) {
    return rec['content_block'].filter((b): b is Record<string, unknown> => b !== null && typeof b === 'object')
  }
  const content = rec['content']
  if (Array.isArray(content)) {
    return content.filter((b): b is Record<string, unknown> => b !== null && typeof b === 'object')
  }
  if (content !== null && typeof content === 'object') {
    const inner = content as Record<string, unknown>
    if (Array.isArray(inner['content_block'])) {
      return inner['content_block'].filter((b): b is Record<string, unknown> => b !== null && typeof b === 'object')
    }
  }
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (Array.isArray(parsed)) {
          return parsed.filter((b): b is Record<string, unknown> => b !== null && typeof b === 'object')
        }
      } catch {
        // 当纯文本处理
      }
    }
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>
        if (typeof parsed['text'] === 'string') {
          return [{ block_id: 'msg-text', block_type: Number(parsed['block_type'] ?? 10000), content: { text_block: { text: parsed['text'] } } }]
        }
      } catch {
        // 当纯文本处理
      }
    }
    if (trimmed) {
      return [{ block_id: 'msg-text', block_type: 10000, content: { text_block: { text: content } } }]
    }
  }
  return []
}

function extractBlockText(block: Record<string, unknown>): string | undefined {
  const content = block['content']
  if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
    const c = content as Record<string, unknown>
    const textBlock = c['text_block']
    if (textBlock !== null && typeof textBlock === 'object') {
      const t = (textBlock as Record<string, unknown>)['text']
      if (typeof t === 'string') return t
    }
    const thinkingBlock = c['thinking_block'] ?? c['think_block']
    if (thinkingBlock !== null && typeof thinkingBlock === 'object') {
      const t = (thinkingBlock as Record<string, unknown>)['text']
      if (typeof t === 'string') return t
    }
    if (typeof c['text'] === 'string') return c['text']
  }
  if (typeof block['text'] === 'string') return block['text']
  return undefined
}

/** 豆包 SSE 状态机：精确维护 block 表、分离 `10040`（思考）与 `10000`（正文）并提取真实 usage。 */
export class DoubaoWorkSseParser {
  private readonly blocks = new Map<string, DoubaoBlockState>()
  private lastChunk: { messageId: string; block: Record<string, unknown> } | undefined
  finished = false
  reportedPromptTokens: number | undefined

  private isReasoningBlock(messageId: string, block: DoubaoBlockState): boolean {
    if (block.blockType === 10040) return true
    let parentId = block.parentId
    const seen = new Set<string>()
    while (parentId) {
      if (seen.has(parentId)) break
      seen.add(parentId)
      const parent = this.blocks.get(`${messageId}:${parentId}`)
      if (!parent) break
      if (parent.blockType === 10040) return true
      parentId = parent.parentId
    }
    return false
  }

  private applyBlocks(
    messageId: string,
    updates: Array<Record<string, unknown>>,
    defaultPatchType = 2,
  ): DoubaoStreamDelta[] {
    const deltas: DoubaoStreamDelta[] = []
    for (const block of updates) {
      const blockId = typeof block['block_id'] === 'string' && block['block_id'] !== ''
        ? block['block_id']
        : `anon-${block['block_type'] ?? 10000}`
      const key = `${messageId}:${blockId}`
      const prior = this.blocks.get(key)
      const patchType = Number(block['patch_type'] ?? defaultPatchType)
      if (patchType === 3 || block['is_deleted'] === true) {
        this.blocks.delete(key)
        continue
      }

      const blockType = Number(block['block_type'] ?? prior?.blockType ?? 10000)
      const parentId = typeof block['parent_id'] === 'string' ? block['parent_id'] : (prior?.parentId ?? '')
      const state: DoubaoBlockState = {
        blockId,
        blockType,
        parentId,
        text: prior?.text ?? '',
      }
      this.blocks.set(key, state)

      const rawText = extractBlockText(block)
      if (rawText === undefined) continue

      const nextText = patchType === 1 ? state.text + rawText : rawText
      const deltaText = nextText.startsWith(state.text) ? nextText.slice(state.text.length) : rawText
      state.text = nextText.startsWith(state.text) ? nextText : state.text + deltaText
      if (!deltaText) continue

      if (this.isReasoningBlock(messageId, state)) {
        deltas.push({ reasoning_content: deltaText })
      } else {
        deltas.push({ content: deltaText })
      }
    }
    return deltas
  }

  /** 消费一个原始 SSE 事件，产出零至多条增量；遇 `STREAM_ERROR` / 错误码直接抛 `DoubaoWorkProviderError`。 */
  feed(rawEvent: RawSseEvent): DoubaoStreamDelta[] {
    if (rawEvent.data === '[DONE]') {
      this.finished = true
      return []
    }
    let data: Record<string, unknown> = {}
    if (rawEvent.data) {
      try {
        const parsed = JSON.parse(rawEvent.data) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>
        }
      } catch {
        data = { message: rawEvent.data.slice(0, 300) }
      }
    }

    // 兼容部分把 event_type / event_data 包在 JSON 内的封装格式
    let eventName = rawEvent.event
    if ((eventName === 'message' || !eventName) && typeof data['event_type'] === 'string') {
      eventName = data['event_type']
    }
    if (typeof data['event_data'] === 'string' && data['event_data'].startsWith('{')) {
      try {
        const inner = JSON.parse(data['event_data']) as unknown
        if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
          data = inner as Record<string, unknown>
        }
      } catch {
        // 保留外层
      }
    }

    if (eventName === 'gateway-error' || eventName === 'STREAM_ERROR') {
      throw toDoubaoProviderError(200, data, rawEvent.data)
    }

    const errDetails =
      data['error_details'] !== null && typeof data['error_details'] === 'object'
        ? (data['error_details'] as Record<string, unknown>)
        : undefined
    const errCode = extractDoubaoCode(data)
    if ((errCode !== '' && errCode !== '200') || errDetails?.['has_error'] === true) {
      throw toDoubaoProviderError(200, data, rawEvent.data)
    }

    if (eventName === 'SSE_REPLY_END') {
      const endType = Number(data['end_type'] ?? 3)
      if (endType === 3 || endType === 2 || data['end_type'] === undefined) {
        this.finished = true
      }
      return []
    }

    if (eventName === 'FULL_MSG_NOTIFY') {
      const msg =
        data['message'] !== null && typeof data['message'] === 'object'
          ? (data['message'] as Record<string, unknown>)
          : undefined
      if (!msg) return []
      // 跳过用户自身回显（user_type === 1），只消费助手回复（user_type === 2 或未标注）
      if (msg['user_type'] !== undefined && Number(msg['user_type']) !== 2) return []
      const msgId = pickString(msg, 'message_id') || 'full'
      return this.applyBlocks(msgId, extractBlocksFromHolder(msg), 2)
    }

    if (eventName === 'STREAM_MSG_NOTIFY') {
      const meta =
        data['meta'] !== null && typeof data['meta'] === 'object'
          ? (data['meta'] as Record<string, unknown>)
          : {}
      const msgId = pickString(meta, 'message_id') || pickString(data, 'message_id') || 'stream-msg'
      return this.applyBlocks(msgId, extractBlocksFromHolder(data), 2)
    }

    if (eventName === 'STREAM_CHUNK') {
      const msgId = pickString(data, 'message_id') || 'stream'
      const patchOps = Array.isArray(data['patch_op']) ? data['patch_op'] : []
      const out: DoubaoStreamDelta[] = []
      for (const rawOp of patchOps) {
        if (rawOp === null || typeof rawOp !== 'object') continue
        const op = rawOp as Record<string, unknown>
        const patchObj = Number(op['patch_object'] ?? 1)
        const patchVal =
          op['patch_value'] !== null && typeof op['patch_value'] === 'object'
            ? (op['patch_value'] as Record<string, unknown>)
            : {}

        // patch_object === 50 携带上游真实 context_window_usage
        if (patchObj === 50) {
          const ext =
            patchVal['ext'] !== null && typeof patchVal['ext'] === 'object'
              ? (patchVal['ext'] as Record<string, unknown>)
              : undefined
          const rawUsage = ext?.['context_window_usage']
          if (typeof rawUsage === 'string') {
            try {
              const u = JSON.parse(rawUsage) as Record<string, unknown>
              const sys = Number(u['system_prompt'] ?? 0)
              const msgs = Number(u['messages'] ?? 0)
              const skills = Number(u['skills'] ?? 0)
              const tools = Number(u['tools'] ?? 0)
              if (Number.isFinite(sys) && Number.isFinite(msgs) && sys + msgs > 0) {
                this.reportedPromptTokens = sys + msgs + (Number.isFinite(skills) ? skills : 0) + (Number.isFinite(tools) ? tools : 0)
              }
            } catch {
              // 忽略无法解析的附注
            }
          }
          continue
        }

        if (patchObj !== 1) continue
        const blocks = extractBlocksFromHolder(patchVal)
        const patchType = Number(op['patch_type'] ?? 2)
        out.push(...this.applyBlocks(msgId, blocks, patchType))
        if (blocks.length === 1 && blocks[0]) {
          this.lastChunk = { messageId: msgId, block: blocks[0] }
        }
      }
      return out
    }

    if (eventName === 'CHUNK_DELTA') {
      if (this.lastChunk) {
        return this.applyBlocks(
          this.lastChunk.messageId,
          [
            {
              ...this.lastChunk.block,
              patch_type: 1,
              content: { text_block: data },
            },
          ],
          1,
        )
      }
      // 兼容直接带 text / block_type 的简化 CHUNK_DELTA 帧
      const text = typeof data['text'] === 'string' ? data['text'] : ''
      if (text) {
        const blockType = Number(data['block_type'] ?? 10000)
        return blockType === 10040 ? [{ reasoning_content: text }] : [{ content: text }]
      }
      return []
    }

    return []
  }
}

function buildOpenAiSseChunk(
  meta: { id: string; created: number; model: string },
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: DoubaoUsage,
): string {
  // 尾部 usage 帧始终携带带空 delta 的 choices[0]，绝不发 choices: []
  const payload: Record<string, unknown> = {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  }
  if (usage) payload['usage'] = usage
  return `data: ${JSON.stringify(payload)}\n\n`
}

/**
 * 发起流式对话：
 * 1. 先做 HTTP / JSON 错误校验；
 * 2. 预检流式前缀 ~120 字以拦截 HTTP 200 正文额度墙（不匹配则立刻放行不拖慢首字；命中则立即中止流并抛出 429 `DoubaoWorkProviderError`）；
 * 3. 返回标准 OpenAI SSE `Response`，精确分离 `block_type: 10040`（`reasoning_content`）与 `block_type: 10000`（`content`），尾部 usage 帧带空 `delta: {}` 而不发 `choices: []`。
 */
export async function chat(
  credential: ProviderCredential,
  request: ChatRequest,
): Promise<Response> {
  // 纯 Cookie 导入缺服务端设备上下文时，先用 launch 补齐 config.web_id / ttwid
  await enrichDoubaoWorkContext(credential, request.signal)
  const { payload, resolvedModel, promptText } = buildDoubaoWorkChatPayload(
    credential,
    request.model || DOUBAOWORK_DEFAULT_MODEL,
    request.body,
  )
  const toolMode = doubaoWorkToolsEnabled(request.body)

  const url = `${DOUBAOWORK_BASE_URL}${DOUBAOWORK_CHAT_PATH}?${buildDoubaoWorkQuery(credential).toString()}`
  const connectAbort = new AbortController()
  const connectTimer = setTimeout(() => {
    connectAbort.abort(new Error('连接豆包工作对话接口超时'))
  }, DOUBAOWORK_CONNECT_TIMEOUT_MS)

  let response: Response
  try {
    // ⚠️ Cloudflare Workers 默认不支持 redirect: 'error'；统一使用 redirect: 'manual' + 显式 3xx 拦截。
    response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: buildDoubaoWorkHeaders(credential, { stream: true }),
      body: JSON.stringify(payload),
      signal: AbortSignal.any([request.signal, connectAbort.signal]),
    })
  } catch (err) {
    clearTimeout(connectTimer)
    if (request.signal.aborted) {
      throw new ProviderError({ provider: DOUBAOWORK_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: `DoubaoWork 对话网络失败：${err instanceof Error ? err.message : String(err)}`,
      retryable: true,
    })
  } finally {
    clearTimeout(connectTimer)
  }

  if (response.status >= 300 && response.status < 400) {
    const loc = response.headers.get('location')
    await response.body?.cancel().catch(() => {})
    throw handleDoubaoUnexpectedRedirect(DOUBAOWORK_CHAT_PATH, response.status, loc)
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let json: Record<string, unknown> | undefined
    try {
      const p = JSON.parse(text) as unknown
      if (p !== null && typeof p === 'object' && !Array.isArray(p)) json = p as Record<string, unknown>
    } catch {
      // 非 JSON
    }
    throw toDoubaoProviderError(response.status, json, text)
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!contentType.includes('text/event-stream')) {
    const text = await response.text().catch(() => '')
    let json: Record<string, unknown> | undefined
    try {
      const p = JSON.parse(text) as unknown
      if (p !== null && typeof p === 'object' && !Array.isArray(p)) json = p as Record<string, unknown>
    } catch {
      // 非 JSON
    }
    throw toDoubaoProviderError(200, json, text)
  }

  if (!response.body) {
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      httpStatus: 502,
      message: 'DoubaoWork 上游返回 200 但响应体为空',
    })
  }

  const meta = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: request.model || resolvedModel,
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const encoder = new TextEncoder()
  const parser = new DoubaoWorkSseParser()

  let sseBuffer = ''
  let streamEof = false
  let wallProbing = true
  let wallPrefix = ''
  let wallHitWaitChunks = 0
  let totalOutputText = ''
  let toolText = ''
  const queuedFrames: string[] = []

  const emitContent = (text: string): void => {
    if (!text) return
    if (toolMode) {
      totalOutputText += text
      toolText += text
      return
    }
    totalOutputText += text
    queuedFrames.push(buildOpenAiSseChunk(meta, { content: text }, null))
  }

  const processAvailableEvents = (): boolean => {
    for (;;) {
      const boundary = findSseBoundary(sseBuffer)
      if (!boundary) break
      const raw = sseBuffer.slice(0, boundary.start)
      sseBuffer = sseBuffer.slice(boundary.end)
      const ev = parseRawSseEvent(raw)
      if (!ev) continue
      const deltas = parser.feed(ev)
      for (const delta of deltas) {
        if (delta.reasoning_content) {
          // 收到思考块意味着模型已正常进入推理阶段（绝非网关额度墙），立即结束前缀阻塞以保证首字速度
          if (wallProbing) wallProbing = false
          totalOutputText += delta.reasoning_content
          queuedFrames.push(buildOpenAiSseChunk(meta, { reasoning_content: delta.reasoning_content }, null))
        }
        if (delta.content) {
          if (wallProbing) {
            wallPrefix += delta.content
            const probe = probeDoubaoWorkQuotaWall(wallPrefix)
            if (probe.wall) {
              if (probe.awaitingResetTime && wallHitWaitChunks < 4) {
                wallHitWaitChunks += 1
                continue
              }
              throw buildDoubaoWorkQuotaWallError(wallPrefix)
            }
            if (!probe.hold) {
              wallProbing = false
              emitContent(wallPrefix)
              wallPrefix = ''
            }
          } else {
            emitContent(delta.content)
          }
        }
      }
      if (parser.finished) return true
    }
    return false
  }

  // 预检阶段：在返回 HTTP 200 Response 前先确认没有触发 HTTP 200 正文额度墙或首帧 STREAM_ERROR
  try {
    while (wallProbing && !parser.finished && !streamEof) {
      const { done, value } = await reader.read()
      if (done) {
        streamEof = true
        sseBuffer += decoder.decode()
        const tail = parseRawSseEvent(sseBuffer)
        sseBuffer = ''
        if (tail) {
          const deltas = parser.feed(tail)
          for (const d of deltas) {
            if (d.reasoning_content) {
              totalOutputText += d.reasoning_content
              queuedFrames.push(buildOpenAiSseChunk(meta, { reasoning_content: d.reasoning_content }, null))
            }
            if (d.content) {
              wallPrefix += d.content
            }
          }
        }
        break
      }
      sseBuffer += decoder.decode(value, { stream: true })
      processAvailableEvents()
      // 若已命中额度墙且收满后续时间碎片或不再等待，立即抛出
      if (wallProbing && wallPrefix) {
        const probe = probeDoubaoWorkQuotaWall(wallPrefix)
        if (probe.wall && (!probe.awaitingResetTime || wallHitWaitChunks >= 4)) {
          throw buildDoubaoWorkQuotaWallError(wallPrefix)
        }
      }
    }

    // 流在预检期间就结束（或已判定结束）：再检查一次残留前缀
    if (wallPrefix) {
      const finalProbe = probeDoubaoWorkQuotaWall(wallPrefix)
      if (finalProbe.wall) {
        throw buildDoubaoWorkQuotaWallError(wallPrefix)
      }
      wallProbing = false
      emitContent(wallPrefix)
      wallPrefix = ''
    }
  } catch (err) {
    await reader.cancel().catch(() => {})
    throw err
  }

  const buildFinalFrames = (): string[] => {
    const out: string[] = []
    let finishReason = 'stop'
    if (toolMode) {
      const decoded = decodeDoubaoWorkToolReply(toolText)
      if (decoded?.toolCalls && decoded.toolCalls.length > 0) {
        if (decoded.content) out.push(buildOpenAiSseChunk(meta, { content: decoded.content }, null))
        out.push(
          buildOpenAiSseChunk(
            meta,
            { tool_calls: decoded.toolCalls.map((call, index) => ({ index, ...call })) },
            null,
          ),
        )
        finishReason = 'tool_calls'
      } else {
        const contentText = decoded !== undefined ? decoded.content : toolText
        if (contentText) out.push(buildOpenAiSseChunk(meta, { content: contentText }, null))
      }
    }
    const promptTokens = parser.reportedPromptTokens ?? estimateTokens(promptText)
    const completionTokens = estimateTokens(totalOutputText)
    const usage: DoubaoUsage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    }
    out.push(buildOpenAiSseChunk(meta, {}, finishReason))
    // 尾部 usage 帧显式带空 delta: {}，不发 choices: []
    out.push(buildOpenAiSseChunk(meta, {}, null, usage))
    out.push('data: [DONE]\n\n')
    return out
  }

  let closed = false
  const outStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return
      try {
        // 先排空预检阶段缓存的帧
        if (queuedFrames.length > 0) {
          while (queuedFrames.length > 0) {
            const frame = queuedFrames.shift()
            if (frame) controller.enqueue(encoder.encode(frame))
          }
          if (parser.finished || streamEof) {
            for (const f of buildFinalFrames()) controller.enqueue(encoder.encode(f))
            closed = true
            controller.close()
          }
          return
        }

        if (parser.finished || streamEof) {
          for (const f of buildFinalFrames()) controller.enqueue(encoder.encode(f))
          closed = true
          controller.close()
          return
        }

        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            streamEof = true
            sseBuffer += decoder.decode()
            const tail = parseRawSseEvent(sseBuffer)
            sseBuffer = ''
            if (tail) {
              const deltas = parser.feed(tail)
              for (const d of deltas) {
                if (d.reasoning_content) {
                  totalOutputText += d.reasoning_content
                  queuedFrames.push(buildOpenAiSseChunk(meta, { reasoning_content: d.reasoning_content }, null))
                }
                if (d.content) {
                  emitContent(d.content)
                }
              }
            }
            for (const f of queuedFrames.splice(0)) controller.enqueue(encoder.encode(f))
            for (const f of buildFinalFrames()) controller.enqueue(encoder.encode(f))
            closed = true
            controller.close()
            return
          }

          sseBuffer += decoder.decode(value, { stream: true })
          processAvailableEvents()
          if (queuedFrames.length > 0) {
            for (const f of queuedFrames.splice(0)) controller.enqueue(encoder.encode(f))
            if (parser.finished) {
              for (const f of buildFinalFrames()) controller.enqueue(encoder.encode(f))
              closed = true
              controller.close()
            }
            return
          }
          if (parser.finished) {
            for (const f of buildFinalFrames()) controller.enqueue(encoder.encode(f))
            closed = true
            controller.close()
            return
          }
        }
      } catch (err) {
        await reader.cancel().catch(() => {})
        if (!closed) {
          closed = true
          const message = err instanceof Error ? err.message : String(err)
          const status = err instanceof ProviderError ? err.httpStatus : 502
          const errPayload = {
            error: {
              message,
              type: 'upstream_error',
              code: err instanceof DoubaoWorkProviderError ? err.code : 'upstream_error',
              status,
            },
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(errPayload)}\n\n`))
          controller.close()
        }
      }
    },
    async cancel() {
      closed = true
      await reader.cancel().catch(() => {})
    },
  })

  return new Response(outStream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store',
    },
  })
}

// ─────────────────────────── 余额聚合查询 ───────────────────────────

function resolveWindowRemain(record: Record<string, unknown>): { total?: number; used?: number; remain: number } | undefined {
  const total = asNonNegativeNumber(record['total_amount'])
  const used = asNonNegativeNumber(record['used_amount'])
  if (total !== undefined && used !== undefined) {
    return { total, used, remain: Math.max(0, total - used) }
  }
  const remain =
    asNonNegativeNumber(record['remain_amount'])
    ?? asNonNegativeNumber(record['remaining_amount'])
    ?? asNonNegativeNumber(record['left_amount'])
    ?? asNonNegativeNumber(record['available_amount'])
  if (remain === undefined) return undefined
  return {
    ...(total !== undefined ? { total } : {}),
    ...(used !== undefined ? { used } : {}),
    remain,
  }
}

function collectQuotaWindows(
  root: Record<string, unknown> | undefined,
  packages: Array<{ name: string; amount: number; expiry: number }>,
  seen: Set<string>,
  now = Date.now(),
): { totalRemain: number; expiringRemain: number; earliestExpiry: number; matchedEntries: number } {
  let totalRemain = 0
  let expiringRemain = 0
  let earliestExpiry = 0
  let matchedEntries = 0
  if (!root) return { totalRemain, expiringRemain, earliestExpiry, matchedEntries }

  const sections: ReadonlyArray<readonly [string, string, boolean]> = [
    ['window_limit_section', '订阅额度', false],
    ['incentive_quota_section', '活动赠送', true],
    ['enterprise_window_limit_section', '企业额度', false],
    ['free_quota_section', '免费额度', false],
    ['trial_quota_section', '体验额度', true],
  ]

  const data =
    root['data'] !== null && typeof root['data'] === 'object' && !Array.isArray(root['data'])
      ? (root['data'] as Record<string, unknown>)
      : root

  const pushLimit = (
    secKey: string,
    groupName: string,
    isExpiringPool: boolean,
    limitsLen: number,
    idx: number,
    w: Record<string, unknown>,
  ): void => {
    const parsed = resolveWindowRemain(w)
    if (!parsed) return
    const expiry = normalizeEpochMs(w['end_time'] ?? w['expire_time'] ?? w['reset_time'])
    // 过滤已过期的窗口额度，避免死包虚增可用余额。
    if (expiry > 0 && expiry <= now) return
    const dedupeKey = `${secKey}|${groupName}|${w['window_type'] ?? idx}|${parsed.total ?? ''}|${parsed.used ?? ''}|${parsed.remain}|${expiry}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)

    const name = limitsLen > 1 ? `${groupName} · 窗口${w['window_type'] ?? idx + 1}` : groupName
    packages.push({ name, amount: parsed.remain, expiry })
    matchedEntries += 1
    totalRemain += parsed.remain
    if (isExpiringPool || expiry > 0) {
      expiringRemain += parsed.remain
      if (expiry > 0 && (earliestExpiry === 0 || expiry < earliestExpiry)) {
        earliestExpiry = expiry
      }
    }
  }

  for (const [secKey, secLabel, isExpiringPool] of sections) {
    const sec = data[secKey]
    if (sec === null || typeof sec !== 'object' || Array.isArray(sec)) continue
    const secRec = sec as Record<string, unknown>

    // 兼容 window_limit_groups 以及直接挂在 section 下的 window_limits
    const groups = secRec['window_limit_groups']
    if (Array.isArray(groups)) {
      for (const grp of groups) {
        if (grp === null || typeof grp !== 'object') continue
        const g = grp as Record<string, unknown>
        const groupName = pickString(g, 'feature_group_name') || secLabel
        const limits = Array.isArray(g['window_limits']) ? g['window_limits'] : []
        for (const [idx, winRaw] of limits.entries()) {
          if (winRaw === null || typeof winRaw !== 'object') continue
          pushLimit(secKey, groupName, isExpiringPool, limits.length, idx, winRaw as Record<string, unknown>)
        }
      }
    }
    const directLimits = secRec['window_limits']
    if (Array.isArray(directLimits)) {
      for (const [idx, winRaw] of directLimits.entries()) {
        if (winRaw === null || typeof winRaw !== 'object') continue
        pushLimit(secKey, secLabel, isExpiringPool, directLimits.length, idx, winRaw as Record<string, unknown>)
      }
    }
  }

  return { totalRemain, expiringRemain, earliestExpiry, matchedEntries }
}

const INACTIVE_CARD_STATUSES = new Set(['expired', 'invalid', 'revoked', 'disabled'])

/**
 * 聚合查询 DoubaoWork 账户余额：`quota/summary` + `subscription/overview` + `marketing/card/list`
 * （含订阅额度、活动额度与免费体验次数卡）。
 *
 * 严格区分四类结果：
 * 1. 登录态失效（401 / 710012000 / 710012001 / 13 / 302 跳转认证页）→ 抛出 `auth` 错误；
 * 2. 真实零余额（至少返回 1 条额度窗口或次数卡且余量合计为 0）→ 正常返回 `{ total: 0, packages: [...] }`；
 * 3. 网络/重定向/上游异常且无有效明细 → 抛出首个真实错误，绝不伪装成 0；
 * 4. 全部 200 正常返回但未含任何额度明细 → 抛出 `quota_unavailable`（`kind: 'unknown'`, `retryable: false`），
 *    避免调用方覆盖原有余额或误判为耗尽冷却/停用。
 */
export async function balance(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderBalance> {
  await enrichDoubaoWorkContext(credential, signal)
  const [summaryRes, overviewRes, cardsRes] = await Promise.allSettled([
    doubaoPostJson(credential, DOUBAOWORK_QUOTA_SUMMARY_PATH, {}, signal),
    doubaoPostJson(credential, DOUBAOWORK_SUBSCRIPTION_OVERVIEW_PATH, { product_line: 'membership' }, signal),
    doubaoPostJson(credential, DOUBAOWORK_MARKETING_CARD_LIST_PATH, {}, signal),
  ])

  const settled = [summaryRes, overviewRes, cardsRes]
  // 任一接口报鉴权失效，立即显式抛出（不伪装余额为 0）
  for (const res of settled) {
    if (res.status === 'rejected' && res.reason instanceof DoubaoWorkProviderError && res.reason.category === 'auth') {
      throw res.reason
    }
  }

  const summary = summaryRes.status === 'fulfilled' ? summaryRes.value : undefined
  const overview = overviewRes.status === 'fulfilled' ? overviewRes.value : undefined
  const cards = cardsRes.status === 'fulfilled' ? cardsRes.value : undefined

  const firstRejected = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (!summary && !overview && !cards) {
    const firstErr = firstRejected?.reason
    if (firstErr instanceof ProviderError) throw firstErr
    throw new ProviderError({
      provider: DOUBAOWORK_PROVIDER_ID,
      message: `DoubaoWork 余额聚合查询全部失败：${firstErr instanceof Error ? firstErr.message : String(firstErr)}`,
      retryable: true,
    })
  }

  const now = Date.now()
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  const seen = new Set<string>()
  let total = 0
  let expiring = 0
  let earliestExpiry = 0

  const accSummary = collectQuotaWindows(summary, packages, seen, now)
  total += accSummary.totalRemain
  expiring += accSummary.expiringRemain
  earliestExpiry = accSummary.earliestExpiry

  // 始终合并 overview 窗口额度（通过 seen 去重），防止 summary 仅含活动额度时漏采订阅额度
  const accOverview = collectQuotaWindows(overview, packages, seen, now)
  total += accOverview.totalRemain
  expiring += accOverview.expiringRemain
  if (accOverview.earliestExpiry > 0 && (earliestExpiry === 0 || accOverview.earliestExpiry < earliestExpiry)) {
    earliestExpiry = accOverview.earliestExpiry
  }

  // 解析订阅有效期与直接挂在 current_subscription 上的额度字段
  const overviewData =
    overview?.['data'] !== null && typeof overview?.['data'] === 'object'
      ? (overview['data'] as Record<string, unknown>)
      : overview
  const currentSub =
    overviewData?.['current_subscription'] !== null && typeof overviewData?.['current_subscription'] === 'object'
      ? (overviewData['current_subscription'] as Record<string, unknown>)
      : undefined
  const subEnd = normalizeEpochMs(currentSub?.['end_time'] ?? currentSub?.['expire_time'])
  const subExpired = subEnd > 0 && subEnd <= now
  if (!subExpired && subEnd > 0 && (earliestExpiry === 0 || subEnd < earliestExpiry)) {
    earliestExpiry = subEnd
  }
  if (currentSub && !subExpired && !packages.some((p) => p.name.includes('订阅'))) {
    const subQuota = resolveWindowRemain(currentSub)
    if (subQuota) {
      const subName = pickString(currentSub, 'plan_name', 'name', 'title') || '订阅额度'
      packages.push({ name: subName, amount: subQuota.remain, expiry: subEnd })
      total += subQuota.remain
      if (subEnd > 0) expiring += subQuota.remain
    }
  }

  // 解析免费体验账号的次数卡（marketing/card/list）
  const cardsData =
    cards?.['data'] !== null && typeof cards?.['data'] === 'object'
      ? (cards['data'] as Record<string, unknown>)
      : cards
  const cardList = Array.isArray(cardsData?.['cards'])
    ? cardsData['cards']
    : (Array.isArray(cardsData?.['card_list']) ? cardsData['card_list'] : [])

  for (const rawCard of cardList) {
    if (rawCard === null || typeof rawCard !== 'object') continue
    const card = rawCard as Record<string, unknown>
    const statusText = typeof card['status'] === 'string' ? card['status'].trim().toLowerCase() : ''
    if (statusText !== '' && INACTIVE_CARD_STATUSES.has(statusText)) continue
    const track =
      card['track_params'] !== null && typeof card['track_params'] === 'object'
        ? (card['track_params'] as Record<string, unknown>)
        : {}
    const totalCount = asNonNegativeNumber(card['total_count'] ?? track['total_count'])
    const usedCount = asNonNegativeNumber(card['used_count'] ?? track['used_count'])
    const remain =
      asNonNegativeNumber(track['card_balance'])
      ?? asNonNegativeNumber(card['remain_count'])
      ?? asNonNegativeNumber(card['remaining_count'])
      ?? asNonNegativeNumber(card['available_count'])
      ?? asNonNegativeNumber(card['left_count'])
      ?? asNonNegativeNumber(card['remaining_balance'])
      ?? (totalCount !== undefined && usedCount !== undefined ? Math.max(0, totalCount - usedCount) : undefined)
      ?? asNonNegativeNumber(card['balance'])
    if (remain === undefined) continue
    const cardExpiry = normalizeEpochMs(card['expire_time'] ?? card['end_time'])
    if (cardExpiry > 0 && cardExpiry <= now) continue
    const labelPrefix = pickString(card, 'source_display_text') || '体验次数卡'
    const cardKey = pickString(card, 'card_key') || '额度卡'
    packages.push({
      name: `${labelPrefix} · ${cardKey}`,
      amount: remain,
      expiry: cardExpiry,
    })
    total += remain
    if (cardExpiry > 0) {
      expiring += remain
      if (earliestExpiry === 0 || cardExpiry < earliestExpiry) {
        earliestExpiry = cardExpiry
      }
    }
  }

  // 未拿到任何额度明细时，严禁返回 { total: 0, packages: [] } 伪造成「余额耗尽」
  if (packages.length === 0) {
    if (firstRejected) {
      const err = firstRejected.reason
      if (err instanceof ProviderError) throw err
      throw new ProviderError({
        provider: DOUBAOWORK_PROVIDER_ID,
        message: `DoubaoWork 余额查询不完整且无可用明细：${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      })
    }
    throw new DoubaoWorkProviderError({
      message: 'DoubaoWork 余额接口正常返回但未包含额度明细（无订阅窗口、活动额度或体验次数卡数据），已保留原有状态，不按余额耗尽处理',
      httpStatus: 200,
      retryable: false,
      code: 'quota_details_unavailable',
      category: 'quota_unavailable',
      kind: 'unknown',
    })
  }

  return {
    total,
    expiring,
    earliestExpiry,
    packages,
  }
}

// ─────────────────────────── 只读签到查询（严禁调用写接口！） ───────────────────────────

/**
 * 只读签到状态查询（`POST /alice/ug/campaign/v3/detail/`）。
 *
 * 🔴 **红线**：绝不调用 Web 写签到接口（会触发 `710010702` 不可逆作废当天 200 额度）。
 * 本方法仅查询 `daily_signin` 状态与连续签到天数，明确告知用户今日是否已在官方电脑端签过。
 */
export async function checkin(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<CheckinResult> {
  await enrichDoubaoWorkContext(credential, signal)
  let group = credential.extras['campaign_group_code'] || ''
  if (!group) {
    try {
      const launch = await doubaoPostJson(credential, DOUBAOWORK_LAUNCH_PATH, {}, signal)
      const launchData =
        launch['data'] !== null && typeof launch['data'] === 'object'
          ? (launch['data'] as Record<string, unknown>)
          : launch
      const ugInfo = launchData['ug_campaign_info']
      if (ugInfo !== null && typeof ugInfo === 'object') {
        group = pickString(ugInfo as Record<string, unknown>, 'campaign_group_code')
      }
    } catch (err) {
      if (err instanceof DoubaoWorkProviderError && err.category === 'auth') {
        throw err
      }
    }
  }
  if (!group) group = DOUBAOWORK_DEFAULT_CAMPAIGN_GROUP

  const detail = await doubaoPostJson(
    credential,
    DOUBAOWORK_CAMPAIGN_DETAIL_PATH,
    { campaign_group_code: group },
    signal,
  )

  const data =
    detail['data'] !== null && typeof detail['data'] === 'object'
      ? (detail['data'] as Record<string, unknown>)
      : detail
  const campaignGroup =
    data['campaign_group'] !== null && typeof data['campaign_group'] === 'object'
      ? (data['campaign_group'] as Record<string, unknown>)
      : undefined
  const tasks = Array.isArray(data['tasks'])
    ? data['tasks']
    : (Array.isArray(campaignGroup?.['tasks']) ? campaignGroup['tasks'] : [])

  const withDaily = tasks.filter(
    (t): t is Record<string, unknown> =>
      t !== null && typeof t === 'object' && typeof (t as Record<string, unknown>)['daily_checkin'] === 'object' && (t as Record<string, unknown>)['daily_checkin'] !== null,
  )
  const task =
    withDaily.find((t) => pickString(t, 'campaign_code') === DOUBAOWORK_SIGNIN_TASK_CODE)
    ?? withDaily[0]

  if (!task) {
    return {
      alreadyDone: false,
      gained: 0,
      requiresManual: true,
      detail: '只读查询：当前账号活动详情中未发现 daily_signin 每日签到任务（不调用 Web 写签到接口）。该账号可能未投放签到活动或需在官方电脑端查看。',
    }
  }

  const daily = task['daily_checkin'] as Record<string, unknown>
  const checkedInToday = daily['checked_in_today'] === true
  const streak = asNonNegativeNumber(daily['continuous_days'])
  const rewardObj =
    daily['reward'] !== null && typeof daily['reward'] === 'object'
      ? (daily['reward'] as Record<string, unknown>)
      : undefined
  const rewardPoints = asNonNegativeNumber(rewardObj?.['reward_amount'])
  const streakText = streak !== undefined ? `（连续签到 ${streak} 天）` : ''
  const rewardText = rewardPoints !== undefined ? `，可领 ${rewardPoints} 额度` : ''
  const taskStatus = asNonNegativeNumber(task['task_status'])

  if (checkedInToday) {
    return {
      alreadyDone: true,
      gained: 0,
      detail: `只读查询：今日已在官方电脑端完成签到${streakText}。网关不调用 Web 写签到接口以防触发 710010702 作废额度。`,
    }
  }

  if (taskStatus !== undefined && taskStatus !== 2) {
    return {
      alreadyDone: false,
      gained: 0,
      requiresManual: true,
      detail: `只读查询：今日签到暂不可领（task_status=${taskStatus}${streakText}${rewardText}）。豆包按账号投放该活动，请到 DoubaoWork 官方电脑端确认。`,
    }
  }

  return {
    alreadyDone: false,
    gained: 0,
    requiresManual: true,
    detail: `只读查询：今日尚未在官方电脑端签到${streakText}${rewardText}。请打开 DoubaoWork 官方桌面端手动签到（严禁通过 Web 接口代签，否则会触发 710010702 不可逆作废当天 200 额度）。`,
  }
}

// ─────────────────────────── 换号判据与 Provider 导出 ───────────────────────────

export function shouldRotate(status: number, bodyText: string): boolean {
  if (status === 400 && (bodyText.includes('710010202') || bodyText.includes('710020202'))) {
    return false
  }
  if (status === 429 || status === 402 || status === 401 || status === 403 || status === 412) {
    return true
  }
  if (DOUBAOWORK_QUOTA_WALL_REGEX.test(bodyText)) return true
  return /710012000|710012001|710022002|710022004|710022005|710022006|710012004|712010702/.test(bodyText)
}

export const doubaoworkProvider: Provider = {
  id: DOUBAOWORK_PROVIDER_ID,
  name: DOUBAOWORK_PROVIDER_NAME,
  capabilities: {
    login: true,
    listModels: true,
    chat: true,
    balance: true,
    checkin: true,
  },
  matchesShape: looksLikeDoubaoWorkCredential,
  bareStringPattern: DOUBAOWORK_BARE_COOKIE_PATTERN,
  parseCredential: parseDoubaoWorkCredential,
  listModels,
  chat,
  balance,
  checkin,
  shouldRotate,
}
