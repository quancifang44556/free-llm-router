/**
 * 妙手 CatPaw（美团，`ai.catpaw.meituan.com`）供应商适配器。
 *
 * 100% 纯 Web Standard 实现（无 `node:*` / `Buffer` / `process.env`），
 * 适用于 Cloudflare Workers 与 Node 22+ 无头环境。
 *
 * ## 协议概览（源自 `@magpie-community/opencode-catpaw-auth`）
 *
 * - **网页登录（无本地监听）**：
 *   1. `GET https://catx.nocode.cn/api/gateway/passport/login-config` 获取官方登录页入口；
 *   2. 附 `state` / `sid` / `redirect` 打开浏览器完成登录；
 *   3. 服务端轮询 `GET https://catx.nocode.cn/api/gateway/passport/poll-token?sid=<sid>` 拿 token；
 *   4. 携带 `X-Auth-Token` 调 `GET /api/gateway/passport/current-user` 补 uid 与昵称。
 * - **模型列表**：`POST https://ai.catpaw.meituan.com/api/agent/maas/model-types`（缓存 5 分钟）+ 静态 9 模型兜底。
 * - **对话**：`round → event(running) → turn(SSE)` 简化三步链路（`source: "CatX", mode: "CATX_APP"`），
 *   上游 SSE 帧为累积式文本/思考，差分转 OpenAI SSE delta；拒绝图片（400）；支持原生 `tool_use` 与
 *   JSON 文本工具调用适配；流前窥探余额不足门禁（`"当前余额不足以完成本次操作"` → 402）。
 * - **积分余额**：`GET https://catx.nocode.cn/api/gateway/credit/balance`（**必须用 `X-Auth-Token` 头，不可用 Cookie**）。
 */

import { sseFrame } from './anthropic.js'
import { ProviderError } from './types.js'
import type {
  ChatRequest,
  Provider,
  ProviderBalance,
  ProviderCredential,
  ProviderModel,
} from './types.js'

export const CATPAW_PROVIDER_ID = 'catpaw'
export const CATPAW_ORIGIN = 'https://ai.catpaw.meituan.com'
export const CATPAW_PASSPORT_BASE = 'https://catx.nocode.cn'
export const CATPAW_BALANCE_URL = 'https://catx.nocode.cn/api/gateway/credit/balance'

const BODY_IDENTITY = Object.freeze({ source: 'CatX', mode: 'CATX_APP' })
const DEFAULT_MODEL_TYPE = 77
const QUOTA_GATE = '当前余额不足以完成本次操作'
const UPSTREAM_BODY_BUDGET = 1_000_000
const META_TIMEOUT_MS = 15_000
const CHAT_TIMEOUT_MS = 180_000
const LIVE_MODEL_TTL_MS = 5 * 60_000

/** 裸令牌判别式：仅匹配显式 `catpaw:` 前缀，防止误抢通用字符串。 */
export const CATPAW_BARE_TOKEN_PATTERN = /^catpaw:[A-Za-z0-9._-]{12,}$/i

interface CatPawModelSpec {
  id: string
  name: string
  type: number
  isFree?: boolean
  priceFactor?: number
}

export const CATPAW_STATIC_MODELS: readonly CatPawModelSpec[] = [
  { id: 'longcat-2.0', name: 'LongCat-2.0 (限时免费)', type: 77, isFree: true, priceFactor: 0 },
  { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX', type: 98 },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', type: 91 },
  { id: 'glm-5.3', name: 'GLM-5.3', type: 89 },
  { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash', type: 63 },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', type: 64 },
  { id: 'minimax-m3', name: 'MiniMax-M3', type: 70 },
  { id: 'kimi-k3', name: 'Kimi-K3', type: 83 },
  { id: 'auto', name: 'Auto (自动选择)', type: 0 },
]

const liveModelCache = new Map<string, { at: number; map: Map<string, CatPawModelSpec> }>()

export function resetCatPawModelCache(): void {
  liveModelCache.clear()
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

function gatewayHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  const traceId = crypto.randomUUID().replace(/-/g, '')
  return {
    'Content-Type': 'application/json',
    Cookie: `X-Passport-Token=${token}`,
    'User-Agent': 'axios/1.19.0',
    'm-appkey': 'com.sankuai.mcopilot.cli',
    'm-debug': 'true',
    'm-traceid': traceId,
    'x-request-id': crypto.randomUUID(),
    'x-trace-id': traceId,
    'x-agent-version': '1.2.0-beta.6',
    ...extra,
  }
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

// ─────────────────────────── 凭据识别与解析 ───────────────────────────

export function looksLikeCatPawCredential(input: Record<string, unknown>): boolean {
  if (input['catpaw'] !== null && typeof input['catpaw'] === 'object' && !Array.isArray(input['catpaw'])) {
    return true
  }
  const providerTag = readString(input, ['provider'])?.toLowerCase()
  if (providerTag === CATPAW_PROVIDER_ID) return true
  const auth =
    input['auth'] !== null && typeof input['auth'] === 'object' && !Array.isArray(input['auth'])
      ? (input['auth'] as Record<string, unknown>)
      : undefined
  const account =
    input['account'] !== null && typeof input['account'] === 'object' && !Array.isArray(input['account'])
      ? (input['account'] as Record<string, unknown>)
      : undefined
  // 妙手桌面端 ~/.meituan-catpaw/auth.json 原样结构：{ auth: { accessToken }, account: { uid, name } }
  if (
    auth !== undefined &&
    account !== undefined &&
    readString(auth, ['accessToken']) !== undefined &&
    readString(auth, ['security_oauth_token']) === undefined &&
    readString(input, ['security_oauth_token']) === undefined
  ) {
    return true
  }
  const flat = JSON.stringify(input).toLowerCase()
  return flat.includes('catpaw.meituan.com') || flat.includes('catx.nocode.cn')
}

export function parseCredential(input: unknown): ProviderCredential {
  if (typeof input === 'string') {
    const trimmed = input.trim().replace(/^["']|["']$/g, '')
    const token = trimmed.toLowerCase().startsWith('catpaw:') ? trimmed.slice('catpaw:'.length).trim() : trimmed
    if (token.length < 8) {
      throw new ProviderError({
        provider: CATPAW_PROVIDER_ID,
        message: '妙手 CatPaw 凭据需要有效的 X-Passport-Token（或桌面端 auth.json）',
      })
    }
    return {
      provider: CATPAW_PROVIDER_ID,
      uid: `catpaw-${fnv1a64Hex(token).slice(0, 12)}`,
      accessToken: token,
      refreshToken: '',
      expiresAt: 0,
      nickname: `妙手 (${token.slice(0, 6)}…)`,
      extras: {},
    }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      message: '妙手 CatPaw 凭据必须是 JSON 对象或访问令牌字符串',
    })
  }
  const root = input as Record<string, unknown>
  const nested =
    root['catpaw'] !== null && typeof root['catpaw'] === 'object' && !Array.isArray(root['catpaw'])
      ? (root['catpaw'] as Record<string, unknown>)
      : root['credential'] !== null && typeof root['credential'] === 'object' && !Array.isArray(root['credential'])
        ? (root['credential'] as Record<string, unknown>)
        : root
  const auth =
    nested['auth'] !== null && typeof nested['auth'] === 'object' && !Array.isArray(nested['auth'])
      ? (nested['auth'] as Record<string, unknown>)
      : undefined
  const account =
    nested['account'] !== null && typeof nested['account'] === 'object' && !Array.isArray(nested['account'])
      ? (nested['account'] as Record<string, unknown>)
      : undefined

  const rawToken =
    (auth !== undefined ? readString(auth, ['accessToken', 'access_token', 'token']) : undefined) ??
    readString(nested, ['accessToken', 'access_token', 'token', 'access', 'passportToken', 'X-Passport-Token'])
  if (rawToken === undefined) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      message: '妙手 CatPaw 凭据缺少 `accessToken`（请使用网页登录，或粘贴妙手桌面端 `~/.meituan-catpaw/auth.json`）',
    })
  }
  const token = rawToken.toLowerCase().startsWith('catpaw:') ? rawToken.slice('catpaw:'.length).trim() : rawToken
  const rawUid =
    (account !== undefined && account['uid'] != null ? String(account['uid']).trim() : '') ||
    readString(nested, ['uid', 'userId', 'user_id', 'accountId']) ||
    `catpaw-${fnv1a64Hex(token).slice(0, 12)}`
  const nickname =
    (account !== undefined ? readString(account, ['name', 'userName', 'nickname']) : undefined) ??
    readString(nested, ['nickname', 'userName', 'name', 'accountId']) ??
    rawUid

  return {
    provider: CATPAW_PROVIDER_ID,
    uid: rawUid,
    accessToken: token,
    refreshToken: '',
    expiresAt: 0,
    nickname,
    extras: {},
  }
}

// ─────────────────────────── 网页登录（纯 HTTP poll-token 通道） ───────────────────────────

export interface CatPawLoginSession {
  sid: string
  state: string
  authUrl: string
}

/** 第一步：请求妙手官方 `login-config` 拼出授权页地址（无本地端口监听）。 */
export async function startCatPawLogin(signal: AbortSignal): Promise<CatPawLoginSession> {
  const state = crypto.randomUUID().replace(/-/g, '')
  const sid = crypto.randomUUID().replace(/-/g, '')
  let entry: string | undefined
  try {
    const res = await fetch(`${CATPAW_PASSPORT_BASE}/api/gateway/passport/login-config`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    const payload = (await res.json().catch(() => null)) as { data?: { loginEntryUrl?: unknown } } | null
    if (typeof payload?.data?.loginEntryUrl === 'string' && payload.data.loginEntryUrl.trim() !== '') {
      entry = payload.data.loginEntryUrl.trim()
    }
  } catch (error) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      retryable: true,
      message: `无法连接妙手登录服务：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  if (entry === undefined) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 502,
      message: '妙手登录服务未返回登录入口地址（loginEntryUrl）',
    })
  }
  let url: URL
  try {
    url = new URL(entry)
  } catch {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 502,
      message: '妙手登录服务返回了非法登录入口地址（loginEntryUrl）',
    })
  }
  if (url.protocol !== 'https:') {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 502,
      message: `妙手登录入口地址必须使用 https 协议（收到 ${url.protocol}）`,
    })
  }
  url.searchParams.set('state', state)
  url.searchParams.set('sid', sid)
  url.searchParams.set('redirect', 'http://127.0.0.1:9/catpaw-callback')
  return { sid, state, authUrl: url.toString() }
}

/** 第二步：单次轮询 `poll-token?sid=`；未完成返回 `undefined`，完成返回凭据并补全 uid/昵称。 */
export async function pollCatPawLogin(
  session: CatPawLoginSession,
  signal: AbortSignal,
): Promise<ProviderCredential | undefined> {
  const res = await fetch(
    `${CATPAW_PASSPORT_BASE}/api/gateway/passport/poll-token?sid=${encodeURIComponent(session.sid)}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    },
  )
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    if (res.status === 404) return undefined
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `妙手登录轮询返回 HTTP ${res.status}`,
    })
  }
  const payload = (await res.json().catch(() => null)) as { data?: unknown } | null
  const token = typeof payload?.data === 'string' ? payload.data.trim() : ''
  if (token === '') return undefined

  let uid = ''
  let nickname = '妙手网页登录'
  try {
    const userRes = await fetch(`${CATPAW_PASSPORT_BASE}/api/gateway/passport/current-user`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'X-Auth-Token': token },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    const userJson = (await userRes.json().catch(() => null)) as {
      data?: { userId?: unknown; userName?: unknown }
    } | null
    const data = userJson?.data
    if (data !== undefined && data !== null) {
      const rawId = data.userId != null ? String(data.userId).trim() : ''
      if (rawId !== '' && rawId !== 'null') uid = rawId
      if (typeof data.userName === 'string' && data.userName.trim() !== '') nickname = data.userName.trim()
    }
  } catch {
    // 补全用户信息失败不阻断已获取 token 的登录
  }
  if (uid === '') uid = `catpaw-${fnv1a64Hex(token).slice(0, 12)}`
  return {
    provider: CATPAW_PROVIDER_ID,
    uid,
    accessToken: token,
    refreshToken: '',
    expiresAt: 0,
    nickname,
    extras: {},
  }
}

// ─────────────────────────── 模型目录 ───────────────────────────

function parseRate(v: unknown): number | undefined {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*[x×]?\s*$/i.test(v)
        ? Number.parseFloat(v)
        : NaN
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function parseLiveModelRows(rows: unknown[]): Map<string, CatPawModelSpec> {
  const byType = new Map(CATPAW_STATIC_MODELS.map((m) => [m.type, m]))
  const out = new Map<string, CatPawModelSpec>()
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const r = raw as Record<string, unknown>
    const type = r['modelTypeId']
    if (typeof type !== 'number' || !Number.isInteger(type) || type < 0 || r['provider'] === 'USER_CUSTOM') continue
    const rawName = typeof r['modelTypeName'] === 'string' ? r['modelTypeName'].trim() : ''
    const staticHit = byType.get(type)
    const id = staticHit?.id ?? rawName.toLowerCase().replace(/\s+/g, '-')
    if (id === '' || out.has(id)) continue
    let ext: Record<string, unknown> = {}
    if (typeof r['extendedInfo'] === 'string') {
      try {
        const parsed = JSON.parse(r['extendedInfo']) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) ext = parsed as Record<string, unknown>
      } catch {
        // 忽略非法 extendedInfo
      }
    } else if (r['extendedInfo'] !== null && typeof r['extendedInfo'] === 'object' && !Array.isArray(r['extendedInfo'])) {
      ext = r['extendedInfo'] as Record<string, unknown>
    }
    const label =
      (typeof r['description'] === 'string' && r['description'].trim()) ||
      (typeof ext['shortName'] === 'string' && ext['shortName'].trim()) ||
      rawName ||
      id
    const copy =
      typeof ext['marketingCopy'] === 'string'
        ? ext['marketingCopy']
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : []
    const rate = parseRate(ext['rateMultiplier'])
    const isFree = copy.some((c) => c.includes('免费')) || rate === 0
    out.set(id, {
      id,
      name: staticHit?.name ?? (copy.length > 0 ? `${label} (${copy.join('、')})` : label),
      type,
      ...(rate !== undefined ? { priceFactor: rate } : {}),
      ...(isFree ? { isFree: true } : {}),
    })
  }
  return out
}

async function fetchLiveModelMap(token: string, signal: AbortSignal): Promise<Map<string, CatPawModelSpec>> {
  const hit = liveModelCache.get(token)
  if (hit !== undefined && Date.now() - hit.at < LIVE_MODEL_TTL_MS) return hit.map
  const res = await fetch(`${CATPAW_ORIGIN}/api/agent/maas/model-types`, {
    method: 'POST',
    headers: gatewayHeaders(token),
    body: JSON.stringify({ tenant: 'CatDesk', scene: 'CATX_APP', env: 'EXTERNAL' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]),
  })
  if (res.status === 401) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 401,
      message: '妙手登录态已过期（HTTP 401），请重新登录',
    })
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | unknown[] | null
  if (!res.ok || (!Array.isArray(body) && typeof body?.['code'] === 'number' && body['code'] !== 0 && body['code'] !== 200)) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: res.status >= 400 ? res.status : 502,
      retryable: res.status >= 500 || res.status === 429,
      message: `妙手模型列表返回异常（HTTP ${res.status}）`,
    })
  }
  const rows = Array.isArray(body) ? body : Array.isArray(body?.['data']) ? (body!['data'] as unknown[]) : []
  const map = parseLiveModelRows(rows)
  if (map.size > 0) liveModelCache.set(token, { at: Date.now(), map })
  return map
}

export async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  let live: Map<string, CatPawModelSpec> | undefined
  try {
    live = await fetchLiveModelMap(credential.accessToken, signal)
  } catch (error) {
    if (error instanceof ProviderError && error.httpStatus === 401) throw error
  }
  const merged = new Map<string, CatPawModelSpec>()
  for (const s of CATPAW_STATIC_MODELS) {
    const l = live?.get(s.id)
    merged.set(s.id, {
      ...s,
      ...(l?.priceFactor !== undefined ? { priceFactor: l.priceFactor } : {}),
      ...(l?.isFree !== undefined ? { isFree: l.isFree } : {}),
    })
  }
  if (live !== undefined) {
    for (const [id, spec] of live) {
      if (!merged.has(id)) merged.set(id, spec)
    }
  }
  return [...merged.values()].map((m) => ({
    id: m.id,
    name: m.name,
    contextWindow: 0,
    maxOutput: 0,
    // 对话协议只支持扁平文本 prompt，所有模型均声明不收图，避免网关透传图片触发 400
    supportsImage: false,
    isFree: m.isFree === true,
    ...(m.priceFactor !== undefined ? { priceFactor: m.priceFactor } : {}),
  }))
}

// ─────────────────────────── 文本工具适配器与请求构建 ───────────────────────────

interface CatPawTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function normalizeTools(raw: unknown): CatPawTool[] {
  if (!Array.isArray(raw)) return []
  const out: CatPawTool[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const fn = r['function'] !== null && typeof r['function'] === 'object' ? (r['function'] as Record<string, unknown>) : r
    const name = typeof fn['name'] === 'string' ? fn['name'].trim() : ''
    if (name === '') continue
    out.push({
      name,
      description: typeof fn['description'] === 'string' ? fn['description'] : '',
      parameters:
        fn['parameters'] !== null && typeof fn['parameters'] === 'object'
          ? (fn['parameters'] as Record<string, unknown>)
          : { type: 'object', properties: {} },
    })
  }
  return out
}

function hasImagePart(messages: readonly Record<string, unknown>[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m['content'])) continue
    for (const part of m['content']) {
      if (part === null || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      if (p['type'] === 'image' || p['type'] === 'image_url' || p['type'] === 'input_image') return true
      if (typeof p['text'] === 'string' && p['text'].startsWith('data:image/')) return true
    }
  }
  return false
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : c !== null && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .join('')
  }
  return ''
}

function buildFlattenedPrompt(
  messages: readonly Record<string, unknown>[],
  tools: readonly CatPawTool[],
  toolChoice: unknown,
): string {
  const parts: string[] = []
  if (tools.length > 0 && toolChoice !== 'none') {
    const schema = tools
      .map((t) => `- ${t.name}: ${t.description || 'no description'}\n  parameters: ${JSON.stringify(t.parameters)}`)
      .join('\n')
    parts.push(
      '[System Instructions]\n' +
        'You have access to the following tools. When calling tools, respond with ONLY a JSON object of the form ' +
        '{"tool_calls":[{"name":"<tool_name>","arguments":{...}}]} with no extra prose.\n' +
        schema,
    )
  }
  if (messages.length === 1 && messages[0]?.['role'] === 'user' && parts.length === 0) {
    return textOf(messages[0]['content'])
  }
  for (const m of messages) {
    const role = String(m['role'] ?? 'user')
    const content = textOf(m['content'])
    if (role === 'system' || role === 'developer') {
      if (content !== '') parts.push(`[System Instructions]\n${content}`)
    } else if (role === 'assistant') {
      const chunks: string[] = []
      if (content !== '') chunks.push(content)
      if (Array.isArray(m['tool_calls']) && (m['tool_calls'] as unknown[]).length > 0) {
        chunks.push(JSON.stringify({ tool_calls: m['tool_calls'] }))
      }
      if (chunks.length > 0) parts.push(`[Assistant]\n${chunks.join('\n')}`)
    } else if (role === 'tool') {
      const id = typeof m['tool_call_id'] === 'string' ? m['tool_call_id'] : ''
      parts.push(`[User]\nTool result for ${id || 'tool'}:\n${content}`)
    } else {
      parts.push(`[User]\n${content}`)
    }
  }
  let prompt = parts.join('\n\n')
  // OpenResty 网关单请求体约 1 MiB 限制：超限时保留首尾截断，确保不触发 413
  const maxPromptBytes = UPSTREAM_BODY_BUDGET - 4096
  if (utf8Bytes(prompt) > maxPromptBytes) {
    const half = Math.floor(prompt.length * 0.45)
    prompt = `${prompt.slice(0, half)}\n[... earlier context compacted to fit request size limit ...]\n${prompt.slice(-half)}`
    while (utf8Bytes(prompt) > maxPromptBytes && prompt.length > 512) {
      prompt = prompt.slice(Math.floor(prompt.length * 0.1))
    }
  }
  return prompt
}

function resolveCatPawToolName(raw: string, tools: readonly CatPawTool[]): string | undefined {
  const name = raw.trim()
  if (name === '') return undefined
  const exact = tools.find((t) => t.name === name)
  if (exact !== undefined) return exact.name
  const lower = name.toLowerCase()
  const ci = tools.filter((t) => t.name.toLowerCase() === lower)
  return ci.length === 1 ? ci[0]!.name : undefined
}

function repairControlCharsInJson(text: string): unknown {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
        out += ch
        continue
      }
      if (ch === '\\') {
        escaped = true
        out += ch
        continue
      }
      if (ch === '"') inString = false
      else if (ch === '\n') { out += '\\n'; continue }
      else if (ch === '\r') { out += '\\r'; continue }
      else if (ch === '\t') { out += '\\t'; continue }
    } else if (ch === '"') {
      inString = true
    }
    out += ch
  }
  try {
    return JSON.parse(out)
  } catch {
    return null
  }
}

interface ParsedToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

// 裸数组没有工具外壳，仅允许调用协议字段。参数对象内部仍由工具自行定义。
const BARE_TOOL_FIELDS = new Set([
  'id', 'index', 'type', 'name', 'tool', 'function', 'arguments', 'args', 'params', 'parameters', 'input',
  'tool_call_id', 'toolCallId', 'toolName', 'toolParams',
])

/** 两种工具协议都只接受对象参数。字符串须能完整解析，不能把损坏的参数补成空对象。 */
function toolArguments(raw: unknown): string | undefined {
  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return typeof raw === 'string' ? raw : JSON.stringify(value)
}

/** undefined 表示普通正文，空数组表示已识别工具提案但没有可交付的调用。 */
function extractToolCallsFromReply(
  text: string,
  nativeUses: ReadonlyArray<{ id: string; name: string; params: unknown }>,
  tools: readonly CatPawTool[],
): ParsedToolCall[] | undefined {
  if (tools.length === 0) return undefined
  const fromNative: ParsedToolCall[] = []
  for (const u of nativeUses) {
    const name = resolveCatPawToolName(u.name, tools)
    if (name === undefined) continue
    const args = toolArguments(u.params)
    if (args === undefined) continue
    fromNative.push({
      id: u.id || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type: 'function',
      function: { name, arguments: args },
    })
  }
  if (fromNative.length > 0) return fromNative

  let candidate = text.trim()
  let unclosed = false
  if (candidate.startsWith('```')) {
    candidate = candidate.replace(/^```(?:json)?\s*/i, '')
    const close = /^[ \t]*```|```$/m.exec(candidate)
    if (close === null) {
      unclosed = true
    } else {
      // 第一个代码块之后仍有说明或其他代码块，整段都是正文。
      if (candidate.slice(close.index + close[0].length).trim() !== '') return undefined
      candidate = candidate.slice(0, close.index).trim()
    }
  }
  if (!candidate.startsWith('{') && !candidate.startsWith('[')) return undefined
  let parsed: unknown = null
  if (!unclosed) {
    try {
      parsed = JSON.parse(candidate)
    } catch {
      parsed = repairControlCharsInJson(candidate)
    }
  }
  if (parsed === null || typeof parsed !== 'object') {
    // 未闭合围栏和损坏的 JSON 只识别协议标记，不执行其中的提案。
    const toolShell = candidate.startsWith('{')
      ? /"tool_(?:calls|uses)"\s*:\s*\[/.test(candidate)
      : /"function"\s*:\s*\{/.test(candidate)
    return toolShell ? [] : undefined
  }
  const obj = parsed as Record<string, unknown>
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(obj['tool_calls'])
      ? obj['tool_calls']
      : obj['tool_uses']
  if (!Array.isArray(items)) return undefined
  let toolFormat = !Array.isArray(parsed)
  const out: ParsedToolCall[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (Array.isArray(parsed) && Object.keys(rec).some((key) => !BARE_TOOL_FIELDS.has(key))) return undefined
    const fn = rec['function'] !== null && typeof rec['function'] === 'object' ? (rec['function'] as Record<string, unknown>) : rec
    const rawName = typeof fn['name'] === 'string' ? fn['name'] : typeof rec['tool'] === 'string' ? rec['tool'] : ''
    const rawArgs = Object.hasOwn(fn, 'arguments') ? fn['arguments']
      : Object.hasOwn(rec, 'arguments') ? rec['arguments'] : rec['params']
    // 路由数据也常含 name 和 params。裸数组须有工具专用字段或匹配已声明的调用。
    if (fn !== rec || ['tool_call_id', 'toolCallId', 'toolName', 'toolParams'].some((key) => Object.hasOwn(rec, key))) {
      toolFormat = true
    }
    if (rawName === '' || rawArgs === undefined) continue
    const resolved = resolveCatPawToolName(rawName, tools)
    if (resolved === undefined) continue
    toolFormat = true
    const args = toolArguments(rawArgs)
    if (args === undefined) continue
    out.push({
      id: typeof rec['id'] === 'string' && rec['id'] !== '' ? rec['id'] : `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      type: 'function',
      function: { name: resolved, arguments: args },
    })
  }
  return toolFormat ? out : undefined
}

function usageFromFrame(frame: Record<string, unknown>): Record<string, unknown> | undefined {
  const ctx = frame['contextInfo'] as Record<string, unknown> | undefined
  const u = (ctx?.['usage'] !== null && typeof ctx?.['usage'] === 'object' ? ctx?.['usage'] : ctx) as Record<string, unknown> | undefined
  if (u === undefined || u === null || Array.isArray(u)) return undefined
  const pick = (...keys: string[]): number => {
    for (const k of keys) {
      const v = u[k]
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v)
    }
    return 0
  }
  const prompt = pick('prompt_tokens', 'promptTokens')
  const completion = pick('completion_tokens', 'completionTokens')
  const cached = pick('cache_read_tokens', 'cacheReadTokens')
  const wrote = pick('cache_write_tokens', 'cacheWriteTokens')
  const total = pick('total_tokens', 'totalTokens')
  if (!prompt && !completion && !cached && !wrote && !total) return undefined
  const promptTokens = prompt + cached + wrote
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completion,
    total_tokens: total || promptTokens + completion,
    ...(cached > 0 || wrote > 0
      ? { prompt_tokens_details: { cached_tokens: cached, ...(wrote > 0 ? { cache_write_tokens: wrote } : {}) } }
      : {}),
  }
}

function stepRefused(step: string, status: number, text: string): ProviderError {
  const said = text.trim().slice(0, 300)
  if (status === 401) {
    return new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 401,
      message: `妙手 ${step} 失败（HTTP 401）：登录态已过期，请重新登录`,
    })
  }
  if (status === 429) {
    return new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 429,
      retryable: true,
      message: `妙手 ${step} 触发限流（HTTP 429），请稍后重试或切换账号`,
    })
  }
  if (status === 402 || said.includes('余额不足')) {
    return new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 402,
      retryable: true,
      kind: 'credit_exhausted',
      message: `妙手余额不足（${step} HTTP ${status}）：${said}`,
    })
  }
  if (status >= 400 && status < 500 && status !== 403) {
    return new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: status,
      retryable: false,
      kind: 'bad_request',
      message: `妙手 ${step} 请求错误（HTTP ${status}）：${said}`,
    })
  }
  return new ProviderError({
    provider: CATPAW_PROVIDER_ID,
    httpStatus: status >= 500 ? status : 502,
    retryable: status >= 500,
    message: `妙手 ${step} 失败（HTTP ${status}）：${said}`,
  })
}

type CatPawEvent =
  | { delta?: string; reasoningDelta?: string }
  | { done: true; calls: ParsedToolCall[]; usage?: Record<string, unknown> }

async function* runConversation(
  token: string,
  modelType: number,
  prompt: string,
  tools: readonly CatPawTool[],
  signal: AbortSignal,
): AsyncGenerator<CatPawEvent> {
  const convId = crypto.randomUUID()
  const msgId = crypto.randomUUID()
  const turnId = crypto.randomUUID()
  const userMessage = { type: 'user', messageId: msgId, content: [{ type: 'text', text: prompt }], finished: true }

  // ① round
  const r1 = await fetch(`${CATPAW_ORIGIN}/api/agent/conversation/round`, {
    method: 'POST',
    headers: gatewayHeaders(token, { 'm-spanid': '0.2', 'm-spanname': 'conversation.round' }),
    body: JSON.stringify({
      conversationId: convId,
      message: userMessage,
      modelType,
      ...BODY_IDENTITY,
      permissionMode: 'unsafeBypassPermissions',
      toolVersion: '2.0.2',
      repositories: [],
    }),
    signal,
  })
  const r1Text = await r1.text().catch(() => '')
  if (r1.status !== 200) throw stepRefused('round', r1.status, r1Text)
  let r1Json: Record<string, unknown>
  try {
    r1Json = JSON.parse(r1Text || '{}') as Record<string, unknown>
  } catch {
    throw new ProviderError({ provider: CATPAW_PROVIDER_ID, httpStatus: 502, retryable: true, message: '妙手 round 返回非 JSON 页面' })
  }
  if (r1Json['code'] !== 0) {
    const said = String(r1Json['msg'] ?? r1Json['message'] ?? '')
    if (said.includes('余额不足')) throw stepRefused('round', 402, said)
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 502,
      message: `妙手 round 失败（code=${String(r1Json['code'] ?? '?')}）：${said}`,
    })
  }

  // ② event(running)
  const r2 = await fetch(`${CATPAW_ORIGIN}/api/agent/conversation/event`, {
    method: 'POST',
    headers: gatewayHeaders(token, { 'm-spanid': '0.3', 'm-spanname': 'conversation.event' }),
    body: JSON.stringify({ conversationId: convId, eventType: 'conversation', data: { status: 'running' } }),
    signal,
  })
  if (r2.status !== 200) throw stepRefused('event', r2.status, await r2.text().catch(() => ''))
  await r2.body?.cancel().catch(() => {})

  // ③ turn(SSE)
  const r3 = await fetch(`${CATPAW_ORIGIN}/api/agent/conversation/turn`, {
    method: 'POST',
    headers: gatewayHeaders(token, {
      Accept: 'text/event-stream',
      enableheartbeat: 'true',
      'm-spanid': '0.4.1',
      'm-spanname': 'conversation.turn',
    }),
    body: JSON.stringify({
      conversationId: convId,
      turnRequestId: turnId,
      message: userMessage,
      modelType,
      ...BODY_IDENTITY,
      permissionMode: 'unsafeBypassPermissions',
      toolConfigs: [],
      toolVersion: '2.0.2',
    }),
    signal,
  })
  if (r3.status !== 200) throw stepRefused('turn', r3.status, await r3.text().catch(() => ''))
  if (r3.body === null) throw new ProviderError({ provider: CATPAW_PROVIDER_ID, httpStatus: 502, message: '妙手 turn 返回空流' })

  const reader = r3.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  let sentText = ''
  let sentReasoning = ''
  let latestText: string | undefined
  let holdingToolText = false
  let pendingBalanceHint = false
  let latestReasoning = ''
  const takeReasoningDelta = (): string => {
    if (latestReasoning === sentReasoning || (sentReasoning === '' && latestReasoning.trim() === '')) return ''
    const delta = latestReasoning.slice(sentReasoning.length)
    sentReasoning = latestReasoning
    return delta
  }
  let finalUsage: Record<string, unknown> | undefined
  const toolUses = new Map<string, { id: string; name: string; params: unknown }>()

  try {
    readStream: for (;;) {
      const { done, value } = await reader.read()
      buffered += done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = buffered.split('\n')
      // 只在还有下一块时保留半行，流结束时照常解析没有换行的末帧。
      buffered = done ? '' : lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '')
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') break readStream
        let frame: Record<string, unknown>
        try {
          frame = JSON.parse(data) as Record<string, unknown>
        } catch {
          continue
        }
        if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) continue
        const u = usageFromFrame(frame)
        if (u !== undefined) finalUsage = u
        if (frame['error'] !== undefined && frame['error'] !== null) {
          const errObj = frame['error'] as Record<string, unknown>
          const said = String(errObj['message'] ?? '')
          if (said.includes('余额不足')) throw stepRefused('turn', 402, said)
          throw new ProviderError({
            provider: CATPAW_PROVIDER_ID,
            httpStatus: 502,
            message: `妙手 SSE 错误（code=${String(errObj['code'] ?? '')}）：${said}`,
          })
        }
        const msg = frame['message'] as Record<string, unknown> | undefined
        if (msg == null || !Array.isArray(msg['content'])) continue
        const modelless = msg['model'] == null && msg['modelDisplayName'] == null
        for (const rawBlock of msg['content']) {
          if (rawBlock === null || typeof rawBlock !== 'object') continue
          const c = rawBlock as Record<string, unknown>
          if (c['type'] === 'tool_use') {
            const key = String(c['toolCallId'] ?? c['toolName'] ?? crypto.randomUUID())
            toolUses.set(key, {
              id: String(c['toolCallId'] ?? ''),
              name: String(c['toolName'] ?? ''),
              params: c['toolParams'],
            })
            continue
          }
          if (c['type'] !== 'text') continue
          const curText = c['text']
          const curReasoning = c['reasoningContent']
          // SSE 增量无法撤回。缺字段表示本帧未更新该通道，显式空串则是一次清空。
          if ((typeof curText === 'string' && !curText.startsWith(sentText))
            || (typeof curReasoning === 'string' && !curReasoning.startsWith(sentReasoning))) {
            throw new ProviderError({ provider: CATPAW_PROVIDER_ID, httpStatus: 502, message: '妙手 SSE 改写了已发送的正文或推理' })
          }
          if (typeof curReasoning === 'string') latestReasoning = curReasoning
          if (typeof curText === 'string') {
            latestText = curText
            let ready = sentText !== ''
            if (!ready) {
              const head = curText.trimStart()
              if (modelless && head.startsWith(QUOTA_GATE)) throw stepRefused('turn', 402, curText)
              // 提示尚未收全时暂缓同块和后续独立推理。正文排除余额提示后先补发推理。
              if (modelless && (head !== '' || pendingBalanceHint) && QUOTA_GATE.startsWith(head)) {
                pendingBalanceHint = true
                continue
              }
              if (pendingBalanceHint) {
                pendingBalanceHint = false
                const reasoningDelta = takeReasoningDelta()
                if (reasoningDelta) yield { reasoningDelta }
              }
              // 工具提案可能改写为正文或被清空。首次命中后只保留最新快照，结束时再决定交付内容。
              if (tools.length > 0 && (head.startsWith('{') || head.startsWith('[') || head.startsWith('`'))) {
                holdingToolText = true
              }
              ready = !holdingToolText && head !== ''
            }
            if (ready && curText !== sentText) {
              yield { delta: curText.slice(sentText.length) }
              sentText = curText
            }
          }
          if (!pendingBalanceHint && typeof curReasoning === 'string') {
            const reasoningDelta = takeReasoningDelta()
            if (reasoningDelta) yield { reasoningDelta }
          }
        }
      }
      if (done) break
    }
    // EOF 与 [DONE] 共用收尾逻辑。用量、空消息和无法交付的工具块均不能证明已有输出。
    const reasoningDelta = takeReasoningDelta()
    if (reasoningDelta) yield { reasoningDelta }
    const calls = extractToolCallsFromReply(latestText ?? '', [...toolUses.values()], tools)
    if (calls === undefined && sentText === '' && latestText?.trim()) {
      yield { delta: latestText }
    } else if (sentText === '' && sentReasoning === '' && !calls?.length) {
      throw new ProviderError({ provider: CATPAW_PROVIDER_ID, httpStatus: 502, retryable: true, message: '妙手 SSE 流结束但未收到任何帧' })
    }
    yield { done: true, calls: calls ?? [], usage: finalUsage }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const messages = Array.isArray(request.body['messages'])
    ? (request.body['messages'] as Array<Record<string, unknown>>)
    : []
  if (messages.length === 0) {
    throw new ProviderError({ provider: CATPAW_PROVIDER_ID, httpStatus: 400, message: '妙手对话请求缺少 messages' })
  }
  if (hasImagePart(messages)) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 400,
      message: '妙手 CatPaw 对话协议仅支持文本，拒绝携带图片的请求（避免静默丢图）',
    })
  }

  let spec = CATPAW_STATIC_MODELS.find((m) => m.id === request.model)
  if (spec === undefined) {
    try {
      const live = await fetchLiveModelMap(credential.accessToken, request.signal)
      spec = live.get(request.model)
    } catch (error) {
      if (error instanceof ProviderError && error.httpStatus === 401) throw error
    }
  }
  const modelType = spec?.type ?? DEFAULT_MODEL_TYPE
  const tools = request.body['tool_choice'] === 'none' ? [] : normalizeTools(request.body['tools'])
  const prompt = buildFlattenedPrompt(messages, tools, request.body['tool_choice'])
  const streamAbort = new AbortController()
  const signal = AbortSignal.any([request.signal, streamAbort.signal, AbortSignal.timeout(CHAT_TIMEOUT_MS)])

  const iter = runConversation(credential.accessToken, modelType, prompt, tools, signal)[Symbol.asyncIterator]()
  let first: IteratorResult<CatPawEvent>
  try {
    first = await iter.next()
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (request.signal.aborted) {
      throw new ProviderError({ provider: CATPAW_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 502,
      retryable: true,
      message: `妙手对话失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const encoder = new TextEncoder()
  const emit = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, unknown>): Uint8Array =>
    encoder.encode(
      sseFrame(
        JSON.stringify({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: request.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage !== undefined ? { usage } : {}),
        }),
      ),
    )

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let calls: ParsedToolCall[] = []
      let usage: Record<string, unknown> | undefined

      const handleEvent = (ev: CatPawEvent): void => {
        if ('done' in ev) {
          calls = ev.calls
          usage = ev.usage
          return
        }
        if (ev.reasoningDelta) controller.enqueue(emit({ reasoning_content: ev.reasoningDelta }))
        if (ev.delta) controller.enqueue(emit({ content: ev.delta }))
      }

      try {
        controller.enqueue(emit({ role: 'assistant' }))
        if (!first.done) {
          handleEvent(first.value)
          for (;;) {
            const next = await iter.next()
            if (next.done) break
            handleEvent(next.value)
          }
        }
        if (calls.length > 0) {
          calls.forEach((call, index) => {
            controller.enqueue(
              emit({
                tool_calls: [
                  {
                    index,
                    id: call.id,
                    type: 'function',
                    function: { name: call.function.name, arguments: call.function.arguments },
                  },
                ],
              }),
            )
          })
          controller.enqueue(emit({}, 'tool_calls', usage))
        } else {
          controller.enqueue(emit({}, 'stop', usage))
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        controller.enqueue(encoder.encode(sseFrame(JSON.stringify({ error: { message: msg, type: 'upstream_error' } }))))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      } finally {
        controller.close()
      }
    },
    async cancel() {
      streamAbort.abort()
      try {
        await iter.return(undefined)
      } catch {
        // 忽略底层取消异常
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store' },
  })
}

// ─────────────────────────── 积分余额（X-Auth-Token 鉴权） ───────────────────────────

function parseRefreshMs(v: unknown): number {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : ''
  if (!/^\d{13,}$/.test(s)) return 0
  const n = Number(s)
  return Number.isFinite(n) && n > Date.now() ? n : 0
}

export async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  // ⚠️ 余额接口必须用 X-Auth-Token，绝不能发 Cookie: X-Passport-Token（否则恒 401 code=4010）
  const res = await fetch(CATPAW_BALANCE_URL, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'X-Auth-Token': credential.accessToken,
      'gray-set': 'new-agent-sdk',
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null
  const code = typeof payload?.['code'] === 'number' ? payload['code'] : null
  if (res.status === 401 || code === 4010 || code === 4011) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: 401,
      message: '妙手登录态已过期（code=4010/4011），请重新登录',
    })
  }
  if (!res.ok || payload === null || code !== 0) {
    throw new ProviderError({
      provider: CATPAW_PROVIDER_ID,
      httpStatus: res.status >= 400 ? res.status : 502,
      retryable: res.status >= 500 || res.status === 429,
      message: `妙手余额查询失败（HTTP ${res.status}, code=${String(code)}）`,
    })
  }
  const data = payload['data'] as Record<string, unknown> | undefined
  if (data === undefined || data === null || typeof data !== 'object') {
    throw new ProviderError({ provider: CATPAW_PROVIDER_ID, message: '妙手余额响应缺少 data 字段' })
  }
  const rawCredit = data['availableCredits'] ?? data['credit'] ?? data['balance'] ?? data['available']
  const total = Number(rawCredit)
  if (!Number.isFinite(total)) {
    throw new ProviderError({ provider: CATPAW_PROVIDER_ID, message: '妙手余额接口未返回有效积分数额' })
  }
  const plan = (data['userPlan'] !== null && typeof data['userPlan'] === 'object' ? data['userPlan'] : {}) as Record<string, unknown>
  const earliestExpiry = parseRefreshMs(plan['nextRefreshTime'])
  const planName = typeof plan['planName'] === 'string' && plan['planName'].trim() !== '' ? plan['planName'].trim() : '妙手可用积分'
  return {
    total,
    expiring: earliestExpiry > 0 ? total : 0,
    earliestExpiry,
    packages: [{ name: planName, amount: total, expiry: earliestExpiry }],
  }
}

export const catpawProvider: Provider = {
  id: CATPAW_PROVIDER_ID,
  name: '妙手 CatPaw (美团)',
  capabilities: {
    login: true,
    listModels: true,
    chat: true,
    balance: true,
    checkin: false,
    checkinBlockedReason: '美团妙手 CatPaw 官方未提供每日签到活动。',
  },
  parseCredential,
  matchesShape(input) {
    return looksLikeCatPawCredential(input)
  },
  bareStringPattern: CATPAW_BARE_TOKEN_PATTERN,
  shouldRotate(status, bodyText) {
    return status === 429 || status === 402 || bodyText.includes(QUOTA_GATE)
  },
  listModels,
  chat,
  balance,
}
