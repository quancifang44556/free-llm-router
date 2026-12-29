/**
 * BAILU AI（白鹿，`bailucode.com`）供应商适配器。
 *
 * 100% 纯 Web Standard 实现（无 `node:*` / `Buffer` / `process.env`），
 * 适用于 Cloudflare Workers 与 Node 22+ 无头环境。
 *
 * ## 协议概览（源自 `@magpie-community/opencode-bailucode`）
 *
 * - **推理网关**：`https://bailucode.com/openapi/v1`（标准 OpenAI Chat Completions + `/models`），
 *   单枚 Bearer API Key（`sk-...`）。必须使用诚实客户端 UA（伪装 Chrome UA 在非浏览器 TLS 栈会触发 CF 403）。
 * - **额度与每日签到**：通过白鹿通行证门户 Cookie 访问 `https://bailucode.com/auth/`，解析页面内置的
 *   `<script id="wl-boot-data">` 或 `var S = {...}` 状态，支持读取白鹿编码 Credits / API 平台 Tokens /
 *   定向额度包，以及领取每日三项奖励（白鹿编码签到、Anthropic 协议定向、白鹿 API 总额度补充）。
 *   若门户要求 Cap 人机验证且未提供 `captchaTicket`，如实返回 `requiresManual: true`（不谎报已签）。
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

export const BAILUCODE_PROVIDER_ID = 'bailucode'
export const BAILUCODE_DEFAULT_BASE = 'https://bailucode.com/openapi/v1'
export const BAILUCODE_PORTAL_URL = 'https://bailucode.com/auth/'
const BAILUCODE_UA = 'free-llm-router-bailucode/1.0'
const TIMEOUT_MS = 20_000
const CHAT_TIMEOUT_MS = 120_000
const CLOUDFLARE_HINT =
  'BAILU 网关返回了 Cloudflare 验证页（HTTP 403，非 API Key 问题）：请让 bailucode.com 走直连或更换出口 IP。'

/** 裸令牌判别式：仅认显式 `bailucode:sk-...` 前缀，避免与 OpenCode 的裸 `sk-...` 冲突。 */
export const BAILUCODE_BARE_TOKEN_PATTERN = /^bailucode:sk-[A-Za-z0-9_-]{8,}$/i

const EXTRA_BASE_URL = 'baseUrl'
const EXTRA_SESSION = 'session'
const EXTRA_CAPTCHA_TICKET = 'captchaTicket'

export const BAILUCODE_SEED_MODELS: readonly ProviderModel[] = [
  { id: 'bailu-2.9-preview', name: 'BAILU 2.9 Preview', contextWindow: 1_048_576, maxOutput: 131_072, supportsImage: true, isFree: true },
  { id: 'bailu-2.8', name: 'BAILU 2.8', contextWindow: 262_144, maxOutput: 65_536, supportsImage: true, isFree: true },
  { id: 'bailu-2.7', name: 'BAILU 2.7', contextWindow: 262_144, maxOutput: 65_536, supportsImage: false, isFree: true },
  { id: 'bailu-apex-2.7', name: 'BAILU APEX 2.7', contextWindow: 1_048_576, maxOutput: 65_536, supportsImage: false, isFree: true },
  { id: 'yuyu-air', name: 'Yuyu Air', contextWindow: 262_144, maxOutput: 65_536, supportsImage: false, isFree: true },
]

const CLAIMS: Readonly<Record<string, { url: string; action: string; label: string }>> = {
  checkin: { url: 'https://bailucode.com/api/auth', action: 'claim_daily_checkin', label: '白鹿编码签到' },
  anthropic: { url: 'https://bailucode.com/api/api_keys', action: 'claim_anthropic_promo', label: 'Anthropic 协议定向' },
  openclaw: { url: 'https://bailucode.com/api/api_keys', action: 'claim_openclaw_promo', label: '白鹿 API 总额度补充' },
}

// ─────────────────────────── 基础工具 ───────────────────────────

function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n
  const mask = 0xffffffffffffffffn
  for (const byte of new TextEncoder().encode(input)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & mask
  }
  return hash.toString(16)
}

function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = source[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return undefined
}

function unwrapObject(input: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['credential', 'credentials', 'data', 'bailucode', 'auth']) {
    const nested = input[key]
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return input
}

export function normalizeBailuBaseUrl(raw?: string): string {
  let val = (raw ?? '').trim()
  if (val === '') return BAILUCODE_DEFAULT_BASE
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(val)) val = `https://${val}`
  val = val.replace(/\/+$/, '')
  let u: URL
  try {
    u = new URL(val)
  } catch {
    return BAILUCODE_DEFAULT_BASE
  }
  // SSRF 防护：仅允许 HTTPS、无内嵌凭据、主机名必须属于 bailucode.com（含子域）
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return BAILUCODE_DEFAULT_BASE
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  if (host !== 'bailucode.com' && !host.endsWith('.bailucode.com')) return BAILUCODE_DEFAULT_BASE
  if (/\/openapi\/v1$/i.test(val) || /\/v1$/i.test(val)) return val
  if (/\/openapi$/i.test(val)) return `${val}/v1`
  if (u.pathname === '' || u.pathname === '/') return `${u.origin}/openapi/v1`
  return val
}

function numberOr(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function normalizeSessionCookie(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const s = raw.trim().replace(/^["']|["']$/g, '')
    return s === '' ? undefined : s
  }
  if (Array.isArray(raw)) {
    const pairs = raw
      .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
      .filter((c) => {
        const domain = typeof c['domain'] === 'string' ? c['domain'] : ''
        return domain === '' || /(^|\.)bailucode\.com$/i.test(domain)
      })
      .map((c) => {
        const name = typeof c['name'] === 'string' ? c['name'].trim() : ''
        const value = c['value'] != null ? String(c['value']).trim() : ''
        return name !== '' && value !== '' ? `${name}=${value}` : ''
      })
      .filter(Boolean)
    return pairs.length > 0 ? pairs.join('; ') : undefined
  }
  return undefined
}

// ─────────────────────────── 凭据识别与解析 ───────────────────────────

export function looksLikeBailucodeCredential(input: Record<string, unknown>): boolean {
  if (input['bailucode'] !== null && typeof input['bailucode'] === 'object' && !Array.isArray(input['bailucode'])) {
    return true
  }
  const src = unwrapObject(input)
  const providerTag = readString(input, ['provider'])?.toLowerCase() ?? readString(src, ['provider'])?.toLowerCase()
  if (providerTag === BAILUCODE_PROVIDER_ID) {
    return readString(src, ['apiKey', 'api_key', 'accessToken', 'access_token', 'key', 'access', 'bailuKey']) !== undefined
  }
  if (readString(src, ['bailuKey', 'bailu_api_key', 'BAILUCODE_API_KEY']) !== undefined) return true
  const baseHint =
    readString(src, ['baseUrl', 'base_url', 'baseURL', 'endpoint', 'domain']) ??
    readString(input, ['baseUrl', 'base_url', 'baseURL', 'endpoint', 'domain']) ??
    ''
  if (baseHint.toLowerCase().includes('bailucode.com')) {
    return readString(src, ['apiKey', 'api_key', 'accessToken', 'access_token', 'key', 'access']) !== undefined
  }
  return false
}

export function parseCredential(input: unknown): ProviderCredential {
  if (typeof input === 'string') {
    const trimmed = input.trim().replace(/^["']|["']$/g, '')
    const key = trimmed.toLowerCase().startsWith('bailucode:')
      ? trimmed.slice('bailucode:'.length).trim()
      : trimmed
    if (!/^sk-[A-Za-z0-9_-]{8,}$/.test(key)) {
      throw new ProviderError({
        provider: BAILUCODE_PROVIDER_ID,
        message: 'BAILU 裸 API Key 须形如 `sk-...`，或粘贴包含 `apiKey`（及可选通行证 `session` Cookie）的 JSON 对象',
      })
    }
    return {
      provider: BAILUCODE_PROVIDER_ID,
      uid: `bailu-${fnv1a64Hex(key).slice(0, 12)}`,
      accessToken: key,
      refreshToken: '',
      expiresAt: 0,
      nickname: `BAILU (${key.slice(0, 8)}…)`,
      extras: {},
    }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      message: 'BAILU 凭据必须是 JSON 对象或 `sk-...` API Key 字符串',
    })
  }
  const root = input as Record<string, unknown>
  const src = unwrapObject(root)
  const meta =
    src['metadata'] !== null && typeof src['metadata'] === 'object' && !Array.isArray(src['metadata'])
      ? (src['metadata'] as Record<string, unknown>)
      : root['metadata'] !== null && typeof root['metadata'] === 'object' && !Array.isArray(root['metadata'])
        ? (root['metadata'] as Record<string, unknown>)
        : undefined
  const rawKey = readString(src, ['apiKey', 'api_key', 'accessToken', 'access_token', 'key', 'access', 'bailuKey', 'BAILUCODE_API_KEY'])
  if (rawKey === undefined) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      message:
        'BAILU 凭据缺少 API Key（`apiKey` / `key`），请前往 https://bailucode.com/api_platform/#api-keys 获取',
    })
  }
  const key = rawKey.toLowerCase().startsWith('bailucode:') ? rawKey.slice('bailucode:'.length).trim() : rawKey
  const uid =
    readString(src, ['uid', 'accountId', 'account_id', 'email']) ??
    readString(root, ['uid', 'accountId', 'email']) ??
    `bailu-${fnv1a64Hex(key).slice(0, 12)}`
  const nickname =
    readString(src, ['nickname', 'name', 'email']) ??
    readString(root, ['nickname', 'name']) ??
    uid
  const extras: Record<string, string> = {}
  const base =
    readString(src, ['baseUrl', 'base_url', 'baseURL']) ??
    (meta !== undefined ? readString(meta, ['baseURL', 'baseUrl', 'base_url']) : undefined) ??
    readString(root, ['baseUrl', 'base_url', 'baseURL'])
  if (base !== undefined) extras[EXTRA_BASE_URL] = normalizeBailuBaseUrl(base)
  const session =
    normalizeSessionCookie(src['session'] ?? src['cookie'] ?? src['cookies']) ??
    (meta !== undefined ? normalizeSessionCookie(meta['session'] ?? meta['cookie']) : undefined) ??
    normalizeSessionCookie(root['session'] ?? root['cookie'] ?? root['cookies'])
  if (session !== undefined) extras[EXTRA_SESSION] = session
  const ticket = readString(src, ['captchaTicket', 'captcha_ticket']) ?? readString(root, ['captchaTicket', 'captcha_ticket'])
  if (ticket !== undefined) extras[EXTRA_CAPTCHA_TICKET] = ticket

  return {
    provider: BAILUCODE_PROVIDER_ID,
    uid,
    accessToken: key,
    refreshToken: '',
    expiresAt: 0,
    nickname,
    extras,
  }
}

// ─────────────────────────── 门户状态解析（wl-boot-data / var S） ───────────────────────────

function extractBalancedJson(text: string, marker: string): Record<string, unknown> | null {
  const at = text.indexOf(marker)
  if (at < 0) return null
  const start = text.indexOf('{', at + marker.length - 1)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1)) as unknown
          return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** 兼容新版 `<script id="wl-boot-data">` 与旧版 `var S = {...}` 两种页面嵌载形态。 */
export function extractBailuBootState(html: string): {
  wallet: Record<string, unknown>
  tokensPerCredit: number
} | null {
  const match = /<script\b[^>]*\bid=(["'])wl-boot-data\1[^>]*>([\s\S]*?)<\/script>/i.exec(html)
  if (match !== null) {
    try {
      const boot = JSON.parse(match[2]!.trim()) as Record<string, unknown>
      if (boot['state'] !== null && typeof boot['state'] === 'object' && !Array.isArray(boot['state'])) {
        const rate = numberOr(boot['tokensPerCredit'])
        return {
          wallet: boot['state'] as Record<string, unknown>,
          tokensPerCredit: rate !== undefined && rate > 0 ? rate : 1000,
        }
      }
    } catch {
      // 回落 legacy var S
    }
  }
  const legacy = extractBalancedJson(html, 'var S = ')
  return legacy !== null ? { wallet: legacy, tokensPerCredit: 1000 } : null
}

function parseResetAtMs(html: string, nowMs = Date.now()): number {
  const m = /用量重置<\/dt>\s*<dd[^>]*>\s*(\d{1,2})月(\d{1,2})日/.exec(html)
  if (m === null) return 0
  const shifted = new Date(nowMs + 8 * 3600_000)
  const month = Number(m[1])
  const day = Number(m[2])
  const build = (year: number) => Date.UTC(year, month - 1, day) - 8 * 3600_000
  let at = build(shifted.getUTCFullYear())
  if (at < nowMs - 24 * 3600_000) at = build(shifted.getUTCFullYear() + 1)
  return at
}

async function fetchPortalWallet(
  cookie: string,
  signal: AbortSignal,
): Promise<{ wallet: Record<string, unknown>; html: string; tokensPerCredit: number }> {
  const res = await fetch(BAILUCODE_PORTAL_URL, {
    method: 'GET',
    headers: {
      cookie,
      'user-agent': BAILUCODE_UA,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'zh-CN,zh;q=0.9',
    },
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: 401,
      message: '白鹿通行证 Cookie 已过期，请从浏览器重新复制通行证 Cookie',
    })
  }
  if (res.status === 403) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: 403,
      retryable: false,
      kind: 'channel_blocked',
      message: CLOUDFLARE_HINT,
    })
  }
  const html = await res.text().catch(() => '')
  if (!res.ok) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `白鹿门户返回 HTTP ${res.status}`,
    })
  }
  const parsed = extractBailuBootState(html)
  if (parsed === null) {
    const expired = /id="email"|发送验证码/.test(html)
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: expired ? 401 : 502,
      message: expired
        ? '白鹿通行证会话已过期（返回了登录页），请更新 Cookie'
        : '白鹿门户页面未找到额度状态数据（页面可能已改版）',
    })
  }
  return { ...parsed, html }
}

// ─────────────────────────── 模型目录 ───────────────────────────

function toBailuModel(raw: unknown): ProviderModel | undefined {
  if (typeof raw === 'string') {
    const id = raw.trim()
    if (id === '') return undefined
    const vision = /vision|vl\b|omni|2\.(?:8|9)/i.test(id)
    return { id, name: id, contextWindow: 262_144, maxOutput: 65_536, supportsImage: vision, isFree: true }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const m = raw as Record<string, unknown>
  const id = readString(m, ['id', 'name'])
  if (id === undefined) return undefined
  const name = readString(m, ['display_name', 'name']) ?? id
  const contextWindow =
    numberOr(m['context_length'] ?? m['context_window'] ?? m['context'] ?? m['max_context_tokens']) ?? 262_144
  const maxOutput =
    numberOr(m['max_output_tokens'] ?? m['max_completion_tokens'] ?? m['max_tokens']) ?? 65_536
  const modalities =
    m['modalities'] !== null && typeof m['modalities'] === 'object'
      ? (m['modalities'] as { input?: unknown }).input
      : undefined
  const supportsImage =
    m['vision'] === true ||
    (Array.isArray(modalities) && modalities.includes('image')) ||
    /vision|vl\b|omni|2\.(?:8|9)/i.test(id)
  return { id, name, contextWindow, maxOutput, supportsImage, isFree: true }
}

export async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const base = normalizeBailuBaseUrl(credential.extras[EXTRA_BASE_URL])
  let res: Response
  try {
    res = await fetch(`${base}/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json',
        'User-Agent': BAILUCODE_UA,
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
  } catch (error) {
    if (signal.aborted) throw new ProviderError({ provider: BAILUCODE_PROVIDER_ID, message: '请求已被客户端取消' })
    return BAILUCODE_SEED_MODELS.map((m) => ({ ...m }))
  }
  const text = await res.text().catch(() => '')
  if (res.status === 401) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: 401,
      message: 'BAILU API Key 无效或已过期，请前往 https://bailucode.com/api_platform/#api-keys 重新生成',
    })
  }
  if (res.status === 403 && text.trimStart().startsWith('<')) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: 403,
      retryable: false,
      kind: 'channel_blocked',
      message: CLOUDFLARE_HINT,
    })
  }
  if (!res.ok) return BAILUCODE_SEED_MODELS.map((m) => ({ ...m }))
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | unknown[]
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed['data'])
        ? parsed['data']
        : Array.isArray(parsed['models'])
          ? parsed['models']
          : []
    const models = list.map(toBailuModel).filter((m): m is ProviderModel => m !== undefined)
    return models.length > 0 ? models : BAILUCODE_SEED_MODELS.map((m) => ({ ...m }))
  } catch {
    return BAILUCODE_SEED_MODELS.map((m) => ({ ...m }))
  }
}

// ─────────────────────────── 对话（OpenAI 兼容透传） ───────────────────────────

function jsonCompletionToSse(payload: Record<string, unknown>, fallbackModel: string): Response {
  const id = typeof payload['id'] === 'string' && payload['id'] !== '' ? payload['id'] : `chatcmpl-${Date.now()}`
  const created = typeof payload['created'] === 'number' ? payload['created'] : Math.floor(Date.now() / 1000)
  const model = typeof payload['model'] === 'string' && payload['model'] !== '' ? payload['model'] : fallbackModel
  const choices = Array.isArray(payload['choices']) ? (payload['choices'] as Array<Record<string, unknown>>) : []
  const first = choices[0] ?? {}
  const msg = (first['message'] !== null && typeof first['message'] === 'object' ? first['message'] : {}) as Record<string, unknown>
  const finishReason =
    typeof first['finish_reason'] === 'string' && first['finish_reason'] !== ''
      ? first['finish_reason']
      : Array.isArray(msg['tool_calls']) && (msg['tool_calls'] as unknown[]).length > 0
        ? 'tool_calls'
        : 'stop'
  const delta: Record<string, unknown> = { role: 'assistant' }
  if (typeof msg['reasoning_content'] === 'string' && msg['reasoning_content'] !== '') {
    delta['reasoning_content'] = msg['reasoning_content']
  }
  if (typeof msg['content'] === 'string') delta['content'] = msg['content']
  if (Array.isArray(msg['tool_calls']) && (msg['tool_calls'] as unknown[]).length > 0) {
    delta['tool_calls'] = (msg['tool_calls'] as Array<Record<string, unknown>>).map((tc, idx) => ({
      index: typeof tc['index'] === 'number' ? tc['index'] : idx,
      ...tc,
    }))
  }
  const frames = [
    sseFrame(JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: null }] })),
    sseFrame(
      JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        ...(payload['usage'] !== null && typeof payload['usage'] === 'object' ? { usage: payload['usage'] } : {}),
      }),
    ),
    'data: [DONE]\n\n',
  ]
  return new Response(frames.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store' },
  })
}

export async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const base = normalizeBailuBaseUrl(credential.extras[EXTRA_BASE_URL])
  const payload: Record<string, unknown> = {
    ...request.body,
    model: request.model,
    stream: true,
    stream_options:
      request.body['stream_options'] !== null && typeof request.body['stream_options'] === 'object'
        ? { ...(request.body['stream_options'] as Record<string, unknown>), include_usage: true }
        : { include_usage: true },
  }
  let res: Response
  try {
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'User-Agent': BAILUCODE_UA,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(CHAT_TIMEOUT_MS)]),
    })
  } catch (error) {
    if (request.signal.aborted) {
      throw new ProviderError({ provider: BAILUCODE_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      retryable: true,
      message: `BAILU 请求网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    if (res.status === 403 && text.trimStart().startsWith('<')) {
      throw new ProviderError({
        provider: BAILUCODE_PROVIDER_ID,
        httpStatus: 403,
        retryable: false,
        kind: 'channel_blocked',
        message: CLOUDFLARE_HINT,
      })
    }
    const isBadReq4xx = res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 402 && res.status !== 429
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: res.status,
      retryable: res.status === 429 || res.status === 402 || res.status >= 500,
      ...(isBadReq4xx ? { kind: 'bad_request' } : {}),
      message: `BAILU 推理失败（HTTP ${res.status}）：${text.trim().slice(0, 240)}`,
    })
  }
  if (res.body === null) {
    throw new ProviderError({ provider: BAILUCODE_PROVIDER_ID, httpStatus: 502, retryable: true, message: 'BAILU 返回空流' })
  }
  const ct = (res.headers.get('content-type') ?? '').toLowerCase()
  if (ct.includes('text/html')) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      httpStatus: 403,
      retryable: false,
      kind: 'channel_blocked',
      message: CLOUDFLARE_HINT,
    })
  }
  if (ct.includes('application/json')) {
    const text = await res.text().catch(() => '')
    try {
      const json = JSON.parse(text) as Record<string, unknown>
      if (json['error'] !== undefined) {
        const msg =
          typeof json['error'] === 'string'
            ? json['error']
            : String((json['error'] as { message?: unknown }).message ?? text.slice(0, 200))
        throw new ProviderError({ provider: BAILUCODE_PROVIDER_ID, httpStatus: 502, retryable: true, message: `BAILU 返回错误：${msg}` })
      }
      return jsonCompletionToSse(json, request.model)
    } catch (error) {
      if (error instanceof ProviderError) throw error
      throw new ProviderError({ provider: BAILUCODE_PROVIDER_ID, httpStatus: 502, message: `BAILU 返回无法解析的 JSON` })
    }
  }
  return new Response(res.body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store' },
  })
}

// ─────────────────────────── 余额与每日签到 ───────────────────────────

export async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const session = (credential.extras[EXTRA_SESSION] ?? '').trim()
  if (session === '') {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      message:
        'BAILU 网关无按 Key 查余额接口；当前凭据未附带白鹿通行证 Cookie（不影响 API Key 正常对话），' +
        '可在凭据 JSON 中补充 `"session": "session_token=..."` 解锁额度查询与签到。',
    })
  }
  const { wallet, html, tokensPerCredit } = await fetchPortalWallet(session, signal)
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  let total = 0
  let earliestExpiry = 0
  let expiring = 0

  const code = (wallet['code'] !== null && typeof wallet['code'] === 'object' ? wallet['code'] : {}) as Record<string, unknown>
  const planRemain = numberOr(code['planRemain'])
  const addonTokens = numberOr(code['addonTokens']) ?? 0
  if (planRemain !== undefined) {
    const creditsLeft = Math.round((planRemain + addonTokens / tokensPerCredit) * 10) / 10
    total += creditsLeft
    packages.push({ name: '白鹿编码 Credits', amount: creditsLeft, expiry: 0 })
  }

  const api = (wallet['api'] !== null && typeof wallet['api'] === 'object' ? wallet['api'] : {}) as Record<string, unknown>
  const usedEff = numberOr(api['usedEff'] ?? api['used'])
  const rawQuota = numberOr(api['quota'])
  const addonRem = numberOr(api['addonRem']) ?? 0
  const quotaEff =
    numberOr(api['quotaEff']) ??
    (rawQuota !== undefined && usedEff !== undefined ? Math.max(rawQuota, usedEff) + addonRem : rawQuota)
  const resetAt = parseResetAtMs(html)
  if (usedEff !== undefined && quotaEff !== undefined && quotaEff > 0) {
    const remainTokens = Math.max(0, quotaEff - usedEff)
    const remainAsCredits = Math.round((remainTokens / tokensPerCredit) * 10) / 10
    if (total === 0) total = remainAsCredits
    if (resetAt > Date.now()) {
      earliestExpiry = resetAt
      expiring = remainAsCredits
    }
    packages.push({ name: 'API 平台剩余额度（折合 Credits）', amount: remainAsCredits, expiry: resetAt })
  }

  if (Array.isArray(wallet['packs'])) {
    for (const rawPack of wallet['packs']) {
      if (rawPack === null || typeof rawPack !== 'object') continue
      const p = rawPack as Record<string, unknown>
      const q = numberOr(p['q'])
      const u = numberOr(p['u'])
      if (q === undefined || u === undefined || q <= 0) continue
      const remain = Math.max(0, q - u)
      const label = p['id'] === 'anthropic' ? 'Anthropic 协议定向' : `${String(p['id'] ?? '定向')} 定向`
      packages.push({ name: label, amount: Math.round((remain / tokensPerCredit) * 10) / 10, expiry: 0 })
    }
  }

  if (packages.length === 0) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      message: '白鹿门户额度字段无法解析（或当前账号未开通 API 额度）',
    })
  }
  return { total, expiring, earliestExpiry, packages }
}

export async function checkin(credential: ProviderCredential, signal: AbortSignal): Promise<CheckinResult> {
  const session = (credential.extras[EXTRA_SESSION] ?? '').trim()
  if (session === '') {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      message: 'BAILU 每日签到需要白鹿通行证 Cookie（请在凭据 JSON 中补充 `"session": "session_token=..."`）',
    })
  }
  const { wallet } = await fetchPortalWallet(session, signal)
  const claims = Array.isArray(wallet['claims']) ? (wallet['claims'] as Array<Record<string, unknown>>) : []
  if (claims.length === 0) {
    throw new ProviderError({
      provider: BAILUCODE_PROVIDER_ID,
      message: '白鹿门户未返回今日可领项列表',
    })
  }
  const pending = claims.filter((c) => !c['claimed'] && typeof c['id'] === 'string' && CLAIMS[c['id']] !== undefined)
  if (pending.length === 0) {
    return { alreadyDone: true, gained: 0, detail: '今天白鹿每日三项奖励均已领取' }
  }

  const ticket = (credential.extras[EXTRA_CAPTCHA_TICKET] ?? '').trim()
  const done: string[] = []
  const refused: string[] = []
  const failed: string[] = []
  let gained = 0

  for (const claim of pending) {
    const id = String(claim['id'])
    const target = CLAIMS[id]!
    try {
      const res = await fetch(target.url, {
        method: 'POST',
        headers: {
          cookie: session,
          'user-agent': BAILUCODE_UA,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: target.action, ...(ticket !== '' ? { captcha_ticket: ticket } : {}) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      })
      const text = await res.text().catch(() => '')
      let data: Record<string, unknown> | null = null
      try {
        data = text !== '' ? (JSON.parse(text) as Record<string, unknown>) : null
      } catch {
        data = null
      }
      if (res.status >= 500 || res.status === 429 || data === null) {
        failed.push(`${target.label}（HTTP ${res.status}）`)
        continue
      }
      if (data['success'] === true || data['already_claimed'] === true) {
        const reward = Number(claim['reward']) || 0
        gained += data['already_claimed'] === true ? 0 : reward
        done.push(`${target.label}${data['already_claimed'] === true ? '已领' : `+${reward}`}`)
        continue
      }
      refused.push(`${target.label}：${String(data['message'] ?? '领取被拒').trim()}`)
    } catch (error) {
      failed.push(`${target.label}（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  const tail = [
    refused.length > 0 ? `需到门户手动点击（${BAILUCODE_PORTAL_URL}）：${refused.join('；')}` : '',
    failed.length > 0 ? `失败：${failed.join('；')}` : '',
  ]
    .filter(Boolean)
    .join('；')

  if (done.length > 0) {
    return {
      alreadyDone: false,
      gained,
      detail: tail !== '' ? `${done.join(' · ')}；${tail}` : done.join(' · '),
    }
  }
  if (refused.length > 0) {
    return {
      alreadyDone: false,
      gained: 0,
      requiresManual: true,
      detail: `白鹿门户要求人机验证或页面点击（${refused.join('；')}），请前往 ${BAILUCODE_PORTAL_URL} 手动领取`,
    }
  }
  throw new ProviderError({
    provider: BAILUCODE_PROVIDER_ID,
    retryable: true,
    message: `白鹿每日签到失败：${tail || '未取得响应'}`,
  })
}

export const bailucodeProvider: Provider = {
  id: BAILUCODE_PROVIDER_ID,
  name: 'BAILU (白鹿)',
  capabilities: {
    login: false,
    listModels: true,
    chat: true,
    balance: true,
    checkin: true,
    loginBlockedReason:
      'BAILU 白鹿通行证登录页带 Cap 人机验证，Workers 无头环境不拉起本机浏览器；' +
      '请前往 https://bailucode.com/api_platform/#api-keys 复制 API Key（sk-...），' +
      '或粘贴 JSON {"provider":"bailucode","apiKey":"sk-...","session":"<门户Cookie>"} 导入（附 Cookie 可查余额与每日签到）。',
  },
  parseCredential,
  matchesShape(input) {
    return looksLikeBailucodeCredential(input)
  },
  bareStringPattern: BAILUCODE_BARE_TOKEN_PATTERN,
  shouldRotate(status) {
    return status === 429 || status === 402 || status >= 500
  },
  listModels,
  chat,
  balance,
  checkin,
}
