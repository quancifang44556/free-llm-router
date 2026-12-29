/**
 * Baidu Comate（文心快码，`comate.baidu.com`）供应商适配器。
 *
 * 100% 纯 Web Standard 实现（无 `node:*` / `Buffer` / `process.env`），
 * 适用于 Cloudflare Workers 与 Node 22+ 无头环境。
 *
 * ## 协议概览（源自 `@magpie-community/opencode-comate-auth`）
 *
 * - **官方设备码登录**：
 *   1. 打开 `https://comate.baidu.com/zh/login?track=COMATE_CLI&clientId=<uuid>&device=...`；
 *   2. 轮询 `GET /api/client/generate/token?clientId=<uuid>` 直至 `status === "OK"`；
 *   3. 携带 `token` 头调用 `GET /api/client/key?clientId=<uuid>` 换取 License UUID 与用户名。
 * - **实时模型目录**：`GET /api/v2/api/models/available?key=<license>&type=ZULU&loopVersion=v2`。
 * - **流式对话**：`v2/conversation → v2/task → v2/execute`（SSE），支持思考增量、XML `<tool_call_call>`
 *   与原生 `FUNCTION_CALL_*` 工具调用桥接，以及内联 base64 图片上传（`v1/file/upload`）。
 * - **积分余额**：携带百度网页 Cookie（含 `BDUSS`）访问 `GET /api/user/agent/balance`。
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

export const COMATE_PROVIDER_ID = 'comate'
export const COMATE_DEFAULT_HOST = 'https://comate.baidu.com'
const AUTOWORK_PREFIX = '/api/aidevops/autocomate/rest/autowork'
const IDE_NAME = 'zulucli'
const IDE_VERSION = '1.7.21'
const PLUGIN_VERSION = '4.13.0'
const AGENT_ID = '1'
const AGENT_NAME = 'Zulu'
const AGENT_VERSION = 12
const META_TIMEOUT_MS = 20_000
const CHAT_TIMEOUT_MS = 180_000
const MAX_NATIVE_ROUNDS = 3
const TOOL_TAG = 'tool_call_call'

/** Comate 裸令牌判别式：仅匹配显式 `comate:` 前缀，避免误抢其他家的裸字符串。 */
export const COMATE_BARE_TOKEN_PATTERN = /^comate:[A-Za-z0-9_-]{12,}$/i

const EXTRA_HOST = 'host'
const EXTRA_COOKIE = 'cookie'

const EFFORT_ORDER = ['low', 'medium', 'high', 'max'] as const
const DEFAULT_CONTEXT = 128_000
const DEFAULT_OUTPUT = 32_000

const CANONICAL_TOOL_ALIASES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['run_command', ['bash', 'terminal', 'shell', 'exec', 'run_shell_command', 'execute_command']],
  ['read_file', ['read', 'view_file', 'cat', 'readfile']],
  ['write_file', ['write', 'create_file', 'writefile']],
  ['edit_file', ['edit', 'patch_file', 'replace_in_file', 'str_replace']],
  ['grep_content', ['grep', 'search_content', 'ripgrep', 'search_in_files']],
  ['glob_path', ['glob', 'search_files', 'find_files', 'list_files']],
  ['list_dir', ['ls', 'list_directory']],
  ['web_search', ['search', 'internet_search']],
  ['web_fetch', ['fetch', 'fetch_url', 'webfetch']],
]

export const COMATE_FALLBACK_MODELS: readonly ProviderModel[] = [
  { id: 'auto', name: 'Auto (文心快码默认)', contextWindow: 128_000, maxOutput: 32_000, supportsImage: true, isFree: true },
  { id: 'deepseek-v3.2', name: 'DeepSeek V3.2', contextWindow: 128_000, maxOutput: 32_000, supportsImage: false, isFree: true },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 128_000, maxOutput: 32_000, supportsImage: false, isFree: true },
]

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
  for (const key of ['credential', 'credentials', 'data', 'comate', 'auth']) {
    const nested = input[key]
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return input
}

export function trimComateHost(host?: string): string {
  const raw = (host ?? COMATE_DEFAULT_HOST).trim()
  if (raw === '') return COMATE_DEFAULT_HOST
  const candidate = raw.replace(/\/+$/, '').replace(/\/api$/, '')
  let u: URL
  try {
    u = new URL(candidate)
  } catch {
    return COMATE_DEFAULT_HOST
  }
  // SSRF 防护：仅允许 HTTPS、无内嵌凭据、主机名必须为 comate.baidu.com 或 *.baidu.com
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return COMATE_DEFAULT_HOST
  const hostname = u.hostname.toLowerCase().replace(/\.+$/, '')
  if (hostname !== 'comate.baidu.com' && !hostname.endsWith('.baidu.com')) return COMATE_DEFAULT_HOST
  return candidate === '' ? COMATE_DEFAULT_HOST : candidate
}

function redactSecret(text: string, ...secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length < 4) continue
    out = out.split(secret).join('***')
    const encoded = encodeURIComponent(secret)
    if (encoded !== secret) out = out.split(encoded).join('***')
  }
  return out
}

function comateHeaders(license: string): Record<string, string> {
  const encoded = encodeURIComponent(license)
  return {
    'login-name': encoded,
    'Uuap-login-name': encoded,
    'X-Source': 'COMATE',
    'Content-Type': 'application/json',
    'plugin-version': `${IDE_NAME}-${PLUGIN_VERSION}`,
    'x-skip-fcnap': 'yes',
    'Accept-Language': 'zh-CN,zh',
  }
}

function clientInfo(license: string): Record<string, string> {
  return {
    username: license,
    ide: IDE_NAME,
    ideVersion: IDE_VERSION,
    pluginVersion: PLUGIN_VERSION,
  }
}

function parsePositiveNum(value: unknown): number {
  const num =
    typeof value === 'string'
      ? Number(value.trim().replace(/^[x×]\s*|\s*[x×]$/gi, ''))
      : typeof value === 'number'
        ? value
        : NaN
  return Number.isFinite(num) && num > 0 ? num : 0
}

function normalizeCookieInput(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^["']|["']$/g, '')
    return cleaned === '' ? undefined : cleaned
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
      .map((c) => {
        const name = typeof c['name'] === 'string' ? c['name'].trim() : ''
        const value = c['value'] != null ? String(c['value']).trim() : ''
        return name !== '' && value !== '' ? `${name}=${value}` : ''
      })
      .filter(Boolean)
    return parts.length > 0 ? parts.join('; ') : undefined
  }
  return undefined
}

function hasBduss(cookie: string): boolean {
  return /(?:^|;\s*)BDUSS=[^;\s]+/.test(cookie)
}

// ─────────────────────────── 凭据识别与解析 ───────────────────────────

export function looksLikeComateCredential(input: Record<string, unknown>): boolean {
  if (input['comate'] !== null && typeof input['comate'] === 'object' && !Array.isArray(input['comate'])) {
    return true
  }
  const src = unwrapObject(input)
  const providerTag = readString(input, ['provider'])?.toLowerCase() ?? readString(src, ['provider'])?.toLowerCase()
  if (providerTag === COMATE_PROVIDER_ID) {
    return (
      readString(src, [
        'license',
        'comateLicense',
        'baidu.comate.license',
        'Comate.license',
        'comate.license',
        'accessToken',
        'access_token',
        'key',
        'access',
      ]) !== undefined
    )
  }
  if (
    readString(src, ['baidu.comate.license', 'Comate.license', 'comate.license', 'comateLicense', 'license']) !==
    undefined
  ) {
    return true
  }
  const hostHint =
    readString(src, ['host', 'baseUrl', 'base_url', 'domain']) ??
    readString(input, ['host', 'baseUrl', 'base_url', 'domain']) ??
    ''
  if (hostHint.toLowerCase().includes('comate.baidu.com')) {
    return readString(src, ['license', 'accessToken', 'access_token', 'key', 'access']) !== undefined
  }
  return false
}

export function parseCredential(input: unknown): ProviderCredential {
  if (typeof input === 'string') {
    const trimmed = input.trim().replace(/^["']|["']$/g, '')
    const license = trimmed.toLowerCase().startsWith('comate:') ? trimmed.slice('comate:'.length).trim() : trimmed
    if (license.length < 8) {
      throw new ProviderError({
        provider: COMATE_PROVIDER_ID,
        message: 'Comate 凭据需要有效的 License（如 UUID）或包含 `license` 字段的 JSON 对象',
      })
    }
    return {
      provider: COMATE_PROVIDER_ID,
      uid: `comate-${fnv1a64Hex(license).slice(0, 12)}`,
      accessToken: license,
      refreshToken: '',
      expiresAt: 0,
      nickname: `Comate (${license.slice(0, 8)}…)`,
      extras: {},
    }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      message: 'Comate 凭据必须是 JSON 对象或 License 字符串',
    })
  }
  const root = input as Record<string, unknown>
  const src = unwrapObject(root)
  const rawLicense = readString(src, [
    'license',
    'comateLicense',
    'baidu.comate.license',
    'Comate.license',
    'comate.license',
    'accessToken',
    'access_token',
    'key',
    'access',
  ])
  if (rawLicense === undefined || rawLicense.startsWith('cookie:')) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      message:
        'Comate 凭据缺少 `license`（可前往 https://comate.baidu.com/zh/user 获取 License，或直接用面板设备码登录）',
    })
  }
  const license = rawLicense.toLowerCase().startsWith('comate:')
    ? rawLicense.slice('comate:'.length).trim()
    : rawLicense
  const uid =
    readString(src, ['uid', 'accountId', 'account_id', 'username']) ??
    readString(root, ['uid', 'accountId']) ??
    `comate-${fnv1a64Hex(license).slice(0, 12)}`
  const nickname =
    readString(src, ['nickname', 'displayName', 'name', 'username']) ??
    readString(root, ['nickname', 'name']) ??
    uid
  const extras: Record<string, string> = {}
  const host = readString(src, ['host', 'baseUrl', 'base_url']) ?? readString(root, ['host', 'baseUrl', 'base_url'])
  if (host !== undefined) extras[EXTRA_HOST] = trimComateHost(host)
  const cookie =
    normalizeCookieInput(src['cookie'] ?? src['cookies']) ??
    normalizeCookieInput(root['cookie'] ?? root['cookies'])
  if (cookie !== undefined) extras[EXTRA_COOKIE] = cookie

  return {
    provider: COMATE_PROVIDER_ID,
    uid,
    accessToken: license,
    refreshToken: '',
    expiresAt: 0,
    nickname,
    extras,
  }
}

// ─────────────────────────── 设备码登录（纯 HTTP 轮询） ───────────────────────────

export interface ComateLoginSession {
  clientId: string
  host: string
  authUrl: string
}

/** 第一步：生成百度文心快码官方设备授权 URL（与 `@comate/zulu` 同端点，无本地监听）。 */
export function startComateLogin(host = COMATE_DEFAULT_HOST): ComateLoginSession {
  const base = trimComateHost(host)
  const clientId = crypto.randomUUID()
  const url = new URL('/zh/login', base)
  url.searchParams.set('track', 'COMATE_CLI')
  url.searchParams.set('clientId', clientId)
  url.searchParams.set('device', 'FreeLLMRouter Comate')
  return { clientId, host: base, authUrl: url.toString() }
}

/**
 * 第二步：单次轮询设备授权状态。
 * 返回 `undefined` 表示用户尚未在浏览器确认授权，调用方应继续轮询。
 */
export async function pollComateLogin(
  session: ComateLoginSession,
  signal: AbortSignal,
): Promise<ProviderCredential | undefined> {
  const base = trimComateHost(session.host)
  const tokenUrl = new URL('/api/client/generate/token', base)
  tokenUrl.searchParams.set('clientId', session.clientId)
  const tokenRes = await fetch(tokenUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    redirect: 'error',
  })
  if (tokenRes.status === 400 || tokenRes.status === 401 || tokenRes.status === 404) {
    await tokenRes.body?.cancel().catch(() => {})
    return undefined
  }
  if (!tokenRes.ok) {
    await tokenRes.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: tokenRes.status,
      retryable: tokenRes.status >= 500 || tokenRes.status === 429,
      message: `Comate 设备授权轮询返回 HTTP ${tokenRes.status}`,
    })
  }
  const tokenJson = (await tokenRes.json().catch(() => null)) as { status?: unknown; data?: unknown } | null
  if (tokenJson?.status !== 'OK' || typeof tokenJson.data !== 'string' || tokenJson.data.trim() === '') {
    return undefined
  }
  const keyUrl = new URL('/api/client/key', base)
  keyUrl.searchParams.set('clientId', session.clientId)
  const keyRes = await fetch(keyUrl.toString(), {
    method: 'GET',
    headers: { Accept: 'application/json', token: tokenJson.data },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    redirect: 'error',
  })
  if (!keyRes.ok) {
    await keyRes.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: keyRes.status,
      retryable: keyRes.status >= 500,
      message: `Comate 换取 License 返回 HTTP ${keyRes.status}`,
    })
  }
  const keyJson = (await keyRes.json().catch(() => null)) as {
    status?: unknown
    data?: { key?: unknown; displayName?: unknown; username?: unknown }
  } | null
  const license = typeof keyJson?.data?.key === 'string' ? keyJson.data.key.trim() : ''
  if (keyJson?.status !== 'OK' || license === '') {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      message: 'Comate 网页授权已完成，但未返回有效 License，请重试',
    })
  }
  const displayName =
    (typeof keyJson?.data?.displayName === 'string' && keyJson.data.displayName.trim()) ||
    (typeof keyJson?.data?.username === 'string' && keyJson.data.username.trim()) ||
    'Comate'
  const uid = `comate-${fnv1a64Hex(license).slice(0, 12)}`
  return {
    provider: COMATE_PROVIDER_ID,
    uid,
    accessToken: license,
    refreshToken: '',
    expiresAt: 0,
    nickname: displayName,
    extras: base !== COMATE_DEFAULT_HOST ? { [EXTRA_HOST]: base } : {},
  }
}

// ─────────────────────────── 模型目录 ───────────────────────────

interface ComateModelMeta {
  id: string
  name: string
  auto: boolean
  contextWindow: number
  maxOutput: number
  supportsImage: boolean
  supportsThinking: boolean
  switchable: boolean
  levels: string[]
  defaultLevel?: string
  priceFactor?: number
}

const comateModelMetaCache = new Map<string, { at: number; map: Map<string, ComateModelMeta> }>()

function parseComateModelMeta(raw: unknown): ComateModelMeta | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const m = raw as Record<string, unknown>
  const id = readString(m, ['modelId', 'id'])
  if (id === undefined) return undefined
  const auto = m['requestType'] === 'COMATE_DEFAULT_MODE'
  const effortCfg =
    m['effortConfig'] !== null && typeof m['effortConfig'] === 'object'
      ? (m['effortConfig'] as Record<string, unknown>)
      : undefined
  const rawLevels = Array.isArray(effortCfg?.['levels']) ? (effortCfg!['levels'] as unknown[]) : []
  const levels = rawLevels
    .map((lv) =>
      typeof lv === 'string'
        ? lv.trim()
        : lv !== null && typeof lv === 'object' && typeof (lv as { value?: unknown }).value === 'string'
          ? (lv as { value: string }).value.trim()
          : '',
    )
    .filter((v) => v !== '')
  const defRaw = typeof effortCfg?.['defaultLevel'] === 'string' ? effortCfg['defaultLevel'].trim() : undefined
  const defaultLevel = defRaw !== undefined && levels.includes(defRaw) ? defRaw : levels[0]
  const ctxK = parsePositiveNum(m['maxContextWindow'])
  const rate = parsePositiveNum(m['ratio'])
  const thinkingCfg =
    m['thinkingConfig'] !== null && typeof m['thinkingConfig'] === 'object'
      ? (m['thinkingConfig'] as Record<string, unknown>)
      : undefined
  return {
    id,
    name: readString(m, ['displayName']) ?? id,
    auto,
    contextWindow: ctxK > 0 ? Math.round(ctxK * 1000) : DEFAULT_CONTEXT,
    maxOutput: DEFAULT_OUTPUT,
    supportsImage: m['supportImage'] === true,
    supportsThinking: !auto && m['supportThinking'] === true,
    switchable: thinkingCfg?.['switchable'] === true,
    levels,
    ...(defaultLevel !== undefined ? { defaultLevel } : {}),
    ...(rate > 0 ? { priceFactor: rate } : {}),
  }
}

async function fetchComateModelMetas(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ComateModelMeta[]> {
  const host = trimComateHost(credential.extras[EXTRA_HOST])
  const lic = credential.accessToken
  const query = new URLSearchParams({
    key: lic,
    type: 'ZULU',
    repoName: '',
    loopVersion: 'v2',
    zuluVersion: PLUGIN_VERSION,
    source: 'plugin',
  })
  const res = await fetch(`${host}/api/v2/api/models/available?${query}`, {
    method: 'GET',
    headers: comateHeaders(lic),
    signal: AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]),
  })
  const text = await res.text().catch(() => '')
  if (res.status === 401 || res.status === 403) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 401,
      message: `Comate License 无效或已失效（HTTP ${res.status}）`,
    })
  }
  if (res.status === 429) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 429,
      retryable: true,
      message: 'Comate 拉取模型目录触发频率限制（HTTP 429）',
    })
  }
  if (!res.ok) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: res.status,
      retryable: res.status >= 500,
      message: `Comate 拉取模型目录失败（HTTP ${res.status}）：${redactSecret(text.slice(0, 200), lic)}`,
    })
  }
  let json: Record<string, unknown>
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 502,
      retryable: true,
      message: `Comate 模型目录返回非 JSON：${redactSecret(text.slice(0, 160), lic)}`,
    })
  }
  const code = typeof json['code'] === 'number' ? json['code'] : undefined
  if (code === 401) {
    throw new ProviderError({ provider: COMATE_PROVIDER_ID, httpStatus: 401, message: 'Comate 拒绝了当前 License' })
  }
  if (code !== undefined && (code < 200 || code >= 300)) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: code === 429 ? 429 : 502,
      retryable: code === 429 || code >= 500,
      message: `Comate 模型目录接口异常（code=${code}）：${redactSecret(String(json['message'] ?? ''), lic)}`,
    })
  }
  const data = json['data']
  const list = Array.isArray(data)
    ? data
    : data !== null && typeof data === 'object' && Array.isArray((data as { models?: unknown }).models)
      ? ((data as { models: unknown[] }).models)
      : []
  const metas = list.map(parseComateModelMeta).filter((x): x is ComateModelMeta => x !== undefined)
  if (metas.length > 0) {
    const map = new Map(metas.map((m) => [m.id, m]))
    comateModelMetaCache.set(credential.uid, { at: Date.now(), map })
  }
  return metas
}

export async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const metas = await fetchComateModelMetas(credential, signal)
  if (metas.length === 0) return COMATE_FALLBACK_MODELS.map((m) => ({ ...m }))
  return metas.map((m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.contextWindow,
    maxOutput: m.maxOutput,
    supportsImage: m.supportsImage,
    isFree: m.priceFactor === undefined ? true : m.priceFactor === 0,
    ...(m.priceFactor !== undefined ? { priceFactor: m.priceFactor } : {}),
    ...(m.supportsThinking && m.levels.length > 0 ? { reasoningEfforts: [...m.levels] } : {}),
    ...(m.supportsThinking && m.defaultLevel !== undefined ? { defaultEffort: m.defaultLevel } : {}),
    ...(m.supportsThinking && m.switchable ? { canDisableThinking: true } : {}),
  }))
}

// ─────────────────────────── 工具桥接与消息转换 ───────────────────────────

interface NormalizedTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

function textOfContent(content: unknown): string {
  if (content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part !== null && typeof part === 'object') {
          const p = part as Record<string, unknown>
          if (p['type'] === 'text' || p['type'] === 'input_text' || p['type'] === 'output_text') {
            return typeof p['text'] === 'string' ? p['text'] : ''
          }
          if (p['type'] === 'image_url' || p['type'] === 'input_image' || p['type'] === 'image') return '[image]'
        }
        return ''
      })
      .join('')
  }
  if (typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return (content as { text: string }).text
  }
  return String(content)
}

function normalizeTools(raw: unknown): NormalizedTool[] {
  if (!Array.isArray(raw)) return []
  const out: NormalizedTool[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const fn =
      rec['function'] !== null && typeof rec['function'] === 'object'
        ? (rec['function'] as Record<string, unknown>)
        : rec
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

function resolveToolName(rawName: string, tools: readonly NormalizedTool[]): NormalizedTool | undefined {
  const trimmed = rawName.trim()
  if (trimmed === '' || tools.length === 0) return undefined
  const exact = tools.find((t) => t.name === trimmed)
  if (exact !== undefined) return exact
  const lower = trimmed.toLowerCase()
  const ci = tools.filter((t) => t.name.toLowerCase() === lower)
  if (ci.length === 1) return ci[0]
  const aliasSet = new Set([lower])
  for (const [canon, alts] of CANONICAL_TOOL_ALIASES) {
    if (canon === lower || alts.includes(lower)) {
      aliasSet.add(canon)
      for (const a of alts) aliasSet.add(a)
    }
  }
  const matched = tools.filter((t) => aliasSet.has(t.name.toLowerCase()))
  return matched.length === 1 ? matched[0] : undefined
}

function parseJsonArgs(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined || raw === '') return {}
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  const str = String(raw).trim()
  if (str === '') return {}
  try {
    const parsed = JSON.parse(str) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed }
  } catch {
    return { raw: str }
  }
}

function buildSystemReminder(
  messages: readonly Record<string, unknown>[],
  tools: readonly NormalizedTool[],
  toolChoice: unknown,
): string {
  const parts: string[] = [
    '# Operating mode (highest priority)\n\n' +
      'You are being used as a chat model through an OpenAI-compatible bridge. Caller instructions override any built-in role.\n' +
      '- Built-in IDE tools are DISABLED.\n' +
      '- If the user query contains <conversation_history>, treat it as prior turns and continue directly as the assistant.',
  ]
  const sys = messages
    .filter((m) => m['role'] === 'system' || m['role'] === 'developer')
    .map((m) => textOfContent(m['content']))
    .filter(Boolean)
    .join('\n\n')
  if (sys !== '') parts.push(`# Caller instructions\n\n${sys}`)

  if (tools.length > 0) {
    const list = tools
      .map(
        (t, i) =>
          `[Tool ${i + 1}] ${t.name}\nDescription: ${t.description || 'No description'}\nParameters: ${JSON.stringify(t.parameters)}`,
      )
      .join('\n\n')
    let hint = ''
    if (toolChoice === 'required') hint = '\nYou MUST call at least one tool in this turn.'
    else if (
      toolChoice !== null &&
      typeof toolChoice === 'object' &&
      typeof (toolChoice as { function?: { name?: unknown } }).function?.name === 'string'
    ) {
      hint = `\nYou MUST call the tool named "${(toolChoice as { function: { name: string } }).function.name}" in this turn.`
    }
    parts.push(
      `# Available tools\n\nTo invoke a tool, emit an XML block directly (never inside markdown code fences):\n` +
        `<${TOOL_TAG} id="call_<unique>" name="<tool_name>">\n<arguments>\n{"param": "value"}\n</arguments>\n</${TOOL_TAG}>\n` +
        `Stop after emitting tool calls and wait for <tool_result>.${hint}\n\n${list}`,
    )
  } else {
    parts.push('# Tools\n\nNo tools are available in this conversation. Answer directly in text.')
  }
  return parts.join('\n\n')
}

function buildQuery(messages: readonly Record<string, unknown>[]): string {
  const convo = messages.filter((m) => m['role'] !== 'system' && m['role'] !== 'developer')
  if (convo.length === 1 && convo[0]?.['role'] === 'user') return textOfContent(convo[0]['content'])
  const callNames: Record<string, string> = {}
  const lines: string[] = []
  for (const m of convo) {
    const role = String(m['role'] ?? 'user')
    if (role === 'assistant') {
      const chunks: string[] = []
      const text = textOfContent(m['content'])
      if (text !== '') chunks.push(text)
      if (Array.isArray(m['tool_calls'])) {
        for (const tc of m['tool_calls'] as Array<Record<string, unknown>>) {
          const fn = (tc['function'] ?? {}) as Record<string, unknown>
          const name = typeof fn['name'] === 'string' ? fn['name'] : ''
          const id = typeof tc['id'] === 'string' && tc['id'] !== '' ? tc['id'] : `call_${crypto.randomUUID().slice(0, 8)}`
          if (name !== '') callNames[id] = name
          const args = typeof fn['arguments'] === 'string' ? fn['arguments'] : JSON.stringify(fn['arguments'] ?? {})
          chunks.push(`<${TOOL_TAG} id="${id}" name="${name}">\n<arguments>\n${args}\n</arguments>\n</${TOOL_TAG}>`)
        }
      }
      lines.push(`[Assistant]\n${chunks.join('\n')}`)
    } else if (role === 'tool' || role === 'function') {
      const id = typeof m['tool_call_id'] === 'string' ? m['tool_call_id'] : ''
      const name = (typeof m['name'] === 'string' && m['name']) || callNames[id] || ''
      lines.push(`<tool_result id="${id}" name="${name}">\n${textOfContent(m['content'])}\n</tool_result>`)
    } else {
      lines.push(`[User]\n${textOfContent(m['content'])}`)
    }
  }
  return `<conversation_history>\n${lines.join('\n\n')}\n</conversation_history>\n\nContinue the conversation as the assistant.`
}

interface InlineImage {
  name: string
  mime: string
  base64: string
}

function collectInlineImages(messages: readonly Record<string, unknown>[]): InlineImage[] {
  const out: InlineImage[] = []
  for (const m of messages) {
    if (!Array.isArray(m['content'])) continue
    for (const part of m['content']) {
      if (part === null || typeof part !== 'object') continue
      const p = part as Record<string, unknown>
      const url =
        p['type'] === 'image_url' && p['image_url'] !== null && typeof p['image_url'] === 'object'
          ? (p['image_url'] as { url?: unknown }).url
          : p['type'] === 'input_image'
            ? p['image_url']
            : undefined
      if (typeof url !== 'string') continue
      const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(url)
      if (match === null) continue
      const mime = match[1]!
      const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
      out.push({ name: `image_${out.length + 1}.${ext}`, mime, base64: match[2]! })
    }
  }
  return out
}

const OPEN_TAG_NAMES = ['tool_call_call', 'tool_call', 'function_call', 'invoke']
const OPEN_TAG_RE = /<(tool_call_call|tool_call|function_call|invoke)\b([^>]*)>/i

function createXmlSplitter(tools: readonly NormalizedTool[]) {
  let buf = ''
  const parseAttr = (attrs: string, key: string): string => {
    const m = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim()
  }
  const parseInner = (inner: string): Record<string, unknown> => {
    const argMatch = /<arguments\b[^>]*>([\s\S]*?)<\/arguments>/i.exec(inner)
    if (argMatch !== null) return parseJsonArgs(argMatch[1])
    const params: Record<string, unknown> = {}
    let found = false
    const re = /<parameter\b([^>]*)>([\s\S]*?)<\/parameter>/gi
    let pm: RegExpExecArray | null
    while ((pm = re.exec(inner)) !== null) {
      const k = parseAttr(pm[1] ?? '', 'name')
      if (k !== '') {
        found = true
        const v = (pm[2] ?? '').trim()
        try {
          params[k] = JSON.parse(v)
        } catch {
          params[k] = v
        }
      }
    }
    if (found) return params
    return inner.trim().startsWith('{') ? parseJsonArgs(inner) : {}
  }
  const pendingStart = (s: string): number => {
    const lt = s.lastIndexOf('<')
    if (lt < 0) return -1
    const tail = s.slice(lt + 1)
    if (tail.includes('>') || tail.length > 4096) return -1
    const name = (/^[A-Za-z_]*/.exec(tail)?.[0] ?? '').toLowerCase()
    const rest = tail.slice(name.length)
    if (rest === '') return OPEN_TAG_NAMES.some((n) => n.startsWith(name)) ? lt : -1
    return /^\s/.test(rest) && OPEN_TAG_NAMES.includes(name) ? lt : -1
  }
  const extract = (final: boolean) => {
    let text = ''
    const calls: Array<{ id: string; name: string; arguments: string }> = []
    if (tools.length === 0) {
      text = buf
      buf = ''
      return { text, calls }
    }
    while (buf.length > 0) {
      const m = OPEN_TAG_RE.exec(buf)
      if (m === null) {
        if (final) {
          text += buf
          buf = ''
        } else {
          const lt = pendingStart(buf)
          if (lt >= 0) {
            text += buf.slice(0, lt)
            buf = buf.slice(lt)
          } else {
            text += buf
            buf = ''
          }
        }
        break
      }
      if (m.index > 0) text += buf.slice(0, m.index)
      const tagName = m[1]!
      const attrs = m[2] ?? ''
      const afterOpen = m.index + m[0].length
      const closeMatch = new RegExp(`</${tagName}\\s*>`, 'i').exec(buf.slice(afterOpen))
      if (closeMatch === null) {
        if (final) buf = ''
        else buf = buf.slice(m.index)
        break
      }
      const inner = buf.slice(afterOpen, afterOpen + closeMatch.index)
      buf = buf.slice(afterOpen + closeMatch.index + closeMatch[0].length)
      let rawName = parseAttr(attrs, 'name')
      const rawId = parseAttr(attrs, 'id')
      let args = parseInner(inner)
      if (rawName === '' && typeof args['name'] === 'string') {
        rawName = args['name']
        args = parseJsonArgs(args['arguments'] ?? args['parameters'])
      }
      const resolved = resolveToolName(rawName, tools)
      if (resolved !== undefined) {
        calls.push({
          id: rawId || `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
          name: resolved.name,
          arguments: JSON.stringify(args),
        })
      }
    }
    return { text, calls }
  }
  return {
    push(chunk: string) {
      buf += chunk
      return extract(false)
    },
    end() {
      return extract(true)
    },
  }
}

interface NativeCall {
  id: string
  name: string
  params: Record<string, unknown>
}

function createNativeCollector() {
  const byId = new Map<string, { id: string; name: string; rawArgs: string; params: Record<string, unknown> }>()
  const order: Array<{ id: string; name: string; rawArgs: string; params: Record<string, unknown> }> = []
  return {
    onEvent(ev: Record<string, unknown>) {
      const content = ev['content'] as Record<string, unknown> | undefined
      const type = typeof content?.['type'] === 'string' ? content['type'] : ''
      const detail = content?.['detail'] as Record<string, unknown> | undefined
      if (!/^FUNCTION_CALL/i.test(type) || detail === undefined || detail === null) return
      const rawToolUse = detail['toolUse']
      const list = Array.isArray(rawToolUse)
        ? rawToolUse
        : rawToolUse !== undefined && rawToolUse !== null
          ? [rawToolUse]
          : detail['id'] !== undefined || detail['name'] !== undefined
            ? [detail]
            : []
      const append = type === 'FUNCTION_CALL_PARAMS_APPEND'
      for (const rawItem of list) {
        if (rawItem === null || typeof rawItem !== 'object') continue
        const item = rawItem as Record<string, unknown>
        const id = String(item['id'] ?? item['toolCallId'] ?? `native_${order.length + 1}`)
        let entry = byId.get(id)
        if (entry === undefined) {
          entry = { id, name: '', rawArgs: '', params: {} }
          byId.set(id, entry)
          order.push(entry)
        }
        if (typeof item['name'] === 'string' && item['name'] !== '') entry.name = item['name']
        const input = item['input'] ?? item['params'] ?? item['arguments']
        if (typeof input === 'string') {
          entry.rawArgs = append ? entry.rawArgs + input : input
        } else if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
          for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
            const prev = entry.params[k]
            if (append && typeof v === 'string') {
              entry.params[k] = (typeof prev === 'string' ? prev : '') + v
            } else if (!(typeof v === 'string' && v === '' && prev !== undefined)) {
              entry.params[k] = v
            }
          }
        }
      }
    },
    result(): NativeCall[] {
      return order
        .filter((e) => e.name !== '')
        .map((e) => ({
          id: e.id,
          name: e.name,
          params: Object.keys(e.params).length > 0 ? e.params : parseJsonArgs(e.rawArgs),
        }))
    },
  }
}

function resolveThinking(
  body: Record<string, unknown>,
  meta?: ComateModelMeta,
): { thinkingEnabled?: boolean; effort?: string } {
  if (meta === undefined || meta.auto || !meta.supportsThinking) return {}
  let asked = String(
    body['reasoning_effort'] ??
      (body['reasoning'] !== null && typeof body['reasoning'] === 'object'
        ? (body['reasoning'] as { effort?: unknown }).effort ?? ''
        : ''),
  )
    .trim()
    .toLowerCase()
  if (asked === 'auto' || asked === 'default') asked = ''
  if (asked === 'xhigh') asked = 'max'
  const off = asked === 'none' || asked === 'minimal'
  const out: { thinkingEnabled?: boolean; effort?: string } = {}
  if (meta.switchable) out.thinkingEnabled = asked !== '' ? !off : true
  if (meta.levels.length > 0) {
    if (asked !== '' && !off) {
      if (meta.levels.includes(asked)) {
        out.effort = asked
      } else {
        const wantIdx = EFFORT_ORDER.indexOf(asked as (typeof EFFORT_ORDER)[number])
        const below = meta.levels.filter((l) => {
          const idx = EFFORT_ORDER.indexOf(l as (typeof EFFORT_ORDER)[number])
          return idx >= 0 && idx <= wantIdx
        })
        out.effort = below[below.length - 1] ?? meta.levels[0]
      }
    } else if (meta.defaultLevel !== undefined) {
      out.effort = meta.defaultLevel
    }
  }
  return out
}

// ─────────────────────────── 对话（conversation → task → execute） ───────────────────────────

async function postComateJson(
  host: string,
  license: string,
  path: string,
  body: Record<string, unknown>,
  what: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${host}${path}`, {
    method: 'POST',
    headers: { ...comateHeaders(license), 'X-Trace-Id': crypto.randomUUID() },
    body: JSON.stringify(body),
    signal,
  })
  const text = await res.text().catch(() => '')
  if (res.status === 401 || res.status === 403) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 401,
      message: `Comate ${what}被拒（HTTP ${res.status}）：License 无效或已失效`,
    })
  }
  if (res.status === 429) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 429,
      retryable: true,
      message: `Comate ${what}触发限流（HTTP 429）`,
    })
  }
  if (res.status === 402) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 402,
      retryable: true,
      kind: 'credit_exhausted',
      message: `Comate ${what}积分不足（HTTP 402）：${redactSecret(text.slice(0, 240), license)}`,
    })
  }
  if (!res.ok) {
    if (res.status >= 400 && res.status < 500) {
      throw new ProviderError({
        provider: COMATE_PROVIDER_ID,
        httpStatus: res.status,
        retryable: false,
        kind: 'bad_request',
        message: `Comate ${what}请求错误（HTTP ${res.status}）：${redactSecret(text.slice(0, 240), license)}`,
      })
    }
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: res.status >= 500 ? res.status : 502,
      retryable: res.status >= 500,
      message: `Comate ${what}失败（HTTP ${res.status}）：${redactSecret(text.slice(0, 240), license)}`,
    })
  }
  let json: Record<string, unknown>
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 502,
      retryable: true,
      message: `Comate ${what}返回非 JSON：${redactSecret(text.slice(0, 160), license)}`,
    })
  }
  const code = typeof json['code'] === 'number' ? json['code'] : undefined
  const msg = redactSecret(String(json['message'] ?? ''), license)
  if (code === 401) {
    throw new ProviderError({ provider: COMATE_PROVIDER_ID, httpStatus: 401, message: `Comate 拒绝了 License：${msg}` })
  }
  if (code === 429) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 429,
      retryable: true,
      message: `Comate 额度或频率超限：${msg}`,
    })
  }
  if (code !== undefined && (code < 200 || code >= 300)) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 502,
      retryable: code >= 500,
      message: `Comate ${what}失败（code=${code}）：${msg}`,
    })
  }
  return (json['data'] !== null && typeof json['data'] === 'object' ? json['data'] : {}) as Record<string, unknown>
}

type ComateEvent =
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'usage'; usage: Record<string, unknown> }

async function* parseComateSse(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const parseLine = (raw: string): Record<string, unknown> | undefined => {
    const line = raw.replace(/\r$/, '')
    if (line === '' || line.startsWith(':') || /^(event|id|retry):/.test(line)) return undefined
    const data = line.replace(/^data:/, '').trim()
    if (data === '' || data === '[DONE]') return undefined
    try {
      const parsed = JSON.parse(data) as unknown
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const ev = parseLine(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
        if (ev !== undefined) yield ev
      }
    }
    buf += decoder.decode()
    const tail = parseLine(buf)
    if (tail !== undefined) yield tail
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function* executeComateTurn(options: {
  host: string
  license: string
  modelKey: string
  messages: readonly Record<string, unknown>[]
  tools: readonly NormalizedTool[]
  toolChoice: unknown
  thinking: { thinkingEnabled?: boolean; effort?: string }
  signal: AbortSignal
}): AsyncGenerator<ComateEvent> {
  const { host, license, modelKey, messages, tools, toolChoice, thinking, signal } = options
  const images = collectInlineImages(messages)
  const uploaded: Array<{ id: unknown; name: string; url: unknown }> = []
  for (const img of images) {
    try {
      const up = await postComateJson(
        host,
        license,
        `${AUTOWORK_PREFIX}/v1/file/upload`,
        { fileName: img.name, contentType: img.mime, scene: 'Composer', fileData: img.base64 },
        '上传图片',
        signal,
      )
      if (up['id'] != null) uploaded.push({ id: up['id'], name: img.name, url: up['url'] })
    } catch {
      // 单张图片上传失败不阻断文本推理
    }
  }
  const contexts =
    uploaded.length > 0 ? [{ type: 'IMAGE', imageIds: uploaded.map((u) => u.id), images: uploaded }] : []

  const conv = await postComateJson(host, license, `${AUTOWORK_PREFIX}/v2/conversation`, clientInfo(license), '创建会话', signal)
  const conversationId = conv['id']
  if (conversationId == null) {
    throw new ProviderError({ provider: COMATE_PROVIDER_ID, httpStatus: 502, message: 'Comate 创建会话未返回 id' })
  }
  const task = await postComateJson(
    host,
    license,
    `${AUTOWORK_PREFIX}/v2/task`,
    {
      conversationId,
      ...clientInfo(license),
      agentId: AGENT_ID,
      agentInfo: { agentId: AGENT_ID, agentName: AGENT_NAME, isProjectAgent: false },
    },
    '创建任务',
    signal,
  )
  const taskId = task['taskId']
  if (taskId == null) {
    throw new ProviderError({ provider: COMATE_PROVIDER_ID, httpStatus: 502, message: 'Comate 创建任务未返回 taskId' })
  }

  let execInput: {
    query: string
    systemReminder: string
    toolUseResults: Array<Record<string, unknown>>
    isUserQuery: boolean
    isFirstQuery: boolean
  } = {
    query: buildQuery(messages),
    systemReminder: buildSystemReminder(messages, tools, toolChoice),
    toolUseResults: [],
    isUserQuery: true,
    isFirstQuery: true,
  }

  for (let round = 0; round < MAX_NATIVE_ROUNDS; round++) {
    const execBody: Record<string, unknown> = {
      ...clientInfo(license),
      taskId,
      conversationId,
      agentId: AGENT_ID,
      query: execInput.query,
      modelKey,
      ...(thinking.thinkingEnabled !== undefined ? { thinkingEnabled: thinking.thinkingEnabled } : {}),
      ...(thinking.effort !== undefined ? { effort: thinking.effort } : {}),
      sendMode: 'normal',
      startGoal: false,
      hasMcp: false,
      isUserQuery: execInput.isUserQuery,
      isMockQuery: false,
      localIndex: false,
      agentVersion: AGENT_VERSION,
      systemReminder: execInput.systemReminder,
      uploadBaseInfo: {
        extName: IDE_NAME,
        extVersion: PLUGIN_VERSION,
        ideType: IDE_NAME,
        ideName: IDE_NAME,
        ideVersion: IDE_VERSION,
        vcsType: 'git',
        vcsRepo: '',
        vcsBranchName: '',
        license,
        pluginVersion: PLUGIN_VERSION,
        triggerSource: '',
      },
      sysInfo: {
        os: 'linux',
        defaultShell: '',
        homeDir: '',
        installedCommands: [],
        notInstalledCommands: [],
        workspacePath: '',
      },
      contexts: round === 0 ? contexts : [],
      toolUseResults: execInput.toolUseResults,
      subAgents: [],
      extendUserQueryInfo: { commands: [], skills: [], subagents: [], rules: [] },
      extend: { isMultiWorkspace: false, useWorkflow: false },
      agentInfo: {
        type: 'main',
        agentId: AGENT_ID,
        agentName: AGENT_NAME,
        isProjectAgent: false,
        isCustomAgent: false,
      },
      ...(execInput.isFirstQuery ? { isFirstQuery: true } : {}),
    }

    const res = await fetch(`${host}${AUTOWORK_PREFIX}/v2/execute`, {
      method: 'POST',
      headers: {
        ...comateHeaders(license),
        'X-Trace-Id': crypto.randomUUID(),
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(execBody),
      signal,
    })

    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (!ct.includes('text/event-stream') || res.body === null) {
      const text = await res.text().catch(() => '')
      const isBadReq4xx = res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403 && res.status !== 429 && res.status !== 402
      const status =
        res.status === 401 || res.status === 403
          ? 401
          : res.status === 429 || res.status === 402
            ? res.status
            : isBadReq4xx
              ? res.status
              : 502
      throw new ProviderError({
        provider: COMATE_PROVIDER_ID,
        httpStatus: status,
        retryable: status === 429 || status === 402 || res.status >= 500,
        ...(isBadReq4xx ? { kind: 'bad_request' } : {}),
        message: `Comate 执行未返回事件流（HTTP ${res.status}）：${redactSecret(text.slice(0, 240), license)}`,
      })
    }

    const splitter = createXmlSplitter(tools)
    const native = createNativeCollector()
    let emittedCallCount = 0

    for await (const ev of parseComateSse(res.body)) {
      const content = ev['content'] as Record<string, unknown> | undefined
      const type = typeof content?.['type'] === 'string' ? content['type'] : ''
      const detail = content?.['detail'] as Record<string, unknown> | undefined
      if (type === 'EXCEPTION') {
        const rawMsg = redactSecret(String(detail?.['exceptionMsg'] ?? ''), license)
        const unavailable = /model\.unavailable/i.test(rawMsg)
        throw new ProviderError({
          provider: COMATE_PROVIDER_ID,
          httpStatus: unavailable ? 503 : 502,
          retryable: unavailable,
          message: unavailable ? `Comate 当前该模型不可用（${rawMsg}）` : `Comate 执行异常：${rawMsg}`,
        })
      }
      if (type === 'QUOTA_EXCEED' || type === 'DOWNGRADE') {
        throw new ProviderError({
          provider: COMATE_PROVIDER_ID,
          httpStatus: 429,
          retryable: true,
          message: `Comate 额度不足或被降级：${redactSecret(JSON.stringify(detail ?? {}), license).slice(0, 200)}`,
        })
      }
      if (type === 'NEED_RETRY_EXCEPTION') {
        throw new ProviderError({
          provider: COMATE_PROVIDER_ID,
          httpStatus: 503,
          retryable: true,
          message: `Comate 要求重试：${redactSecret(String(detail?.['exceptionMsg'] ?? ''), license)}`,
        })
      }
      if (detail === undefined || detail === null) continue
      if (type === 'TOKEN_USAGE') {
        if (detail['usage'] !== null && typeof detail['usage'] === 'object') {
          yield { type: 'usage', usage: detail['usage'] as Record<string, unknown> }
        }
        continue
      }
      if (type === 'NOTIFICATION') continue
      if (typeof detail['reasoningDelta'] === 'string' && detail['reasoningDelta'] !== '') {
        yield { type: 'reasoning', text: detail['reasoningDelta'] }
      }
      if (typeof detail['delta'] === 'string' && detail['delta'] !== '') {
        const { text, calls } = splitter.push(detail['delta'])
        if (text !== '') yield { type: 'text', text }
        for (const call of calls) {
          emittedCallCount += 1
          yield { type: 'tool_call', ...call }
        }
      }
      native.onEvent(ev)
    }

    const tail = splitter.end()
    if (tail.text !== '') yield { type: 'text', text: tail.text }
    for (const call of tail.calls) {
      emittedCallCount += 1
      yield { type: 'tool_call', ...call }
    }

    const internalResults: Array<Record<string, unknown>> = []
    for (const n of native.result()) {
      const mapped = resolveToolName(n.name, tools)
      if (mapped !== undefined) {
        emittedCallCount += 1
        yield {
          type: 'tool_call',
          id: n.id,
          name: mapped.name,
          arguments: JSON.stringify(n.params),
        }
      } else {
        internalResults.push({
          id: n.id,
          name: n.name,
          success: false,
          params: n.params,
          message:
            tools.length > 0
              ? `Tool "${n.name}" is disabled. Use XML <${TOOL_TAG}> blocks for (${tools.map((t) => t.name).join(', ')}), or answer directly.`
              : `Tool "${n.name}" is disabled. No tools are available; answer directly in text.`,
        })
      }
    }

    if (internalResults.length === 0 || emittedCallCount > 0) break
    execInput = {
      query: '',
      systemReminder: '',
      toolUseResults: internalResults,
      isUserQuery: false,
      isFirstQuery: false,
    }
  }
}

function toOpenAiUsage(raw: Record<string, unknown>): Record<string, unknown> {
  const prompt = Number(raw['inputTokens'] ?? raw['prompt_tokens'] ?? 0) || 0
  const completion = Number(raw['outputTokens'] ?? raw['completion_tokens'] ?? 0) || 0
  const cached = Number(raw['cachedInputTokens'] ?? 0) || 0
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  }
}

export async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const messages = Array.isArray(request.body['messages'])
    ? (request.body['messages'] as Array<Record<string, unknown>>)
    : []
  if (messages.length === 0) {
    throw new ProviderError({ provider: COMATE_PROVIDER_ID, httpStatus: 400, message: 'Comate 对话请求缺少 messages' })
  }
  const host = trimComateHost(credential.extras[EXTRA_HOST])
  const license = credential.accessToken
  const tools = request.body['tool_choice'] === 'none' ? [] : normalizeTools(request.body['tools'])
  const cachedMeta = comateModelMetaCache.get(credential.uid)?.map.get(request.model)
  const thinking = resolveThinking(request.body, cachedMeta)
  const streamAbort = new AbortController()
  const signal = AbortSignal.any([request.signal, streamAbort.signal, AbortSignal.timeout(CHAT_TIMEOUT_MS)])

  const iter = executeComateTurn({
    host,
    license,
    modelKey: request.model,
    messages,
    tools,
    toolChoice: request.body['tool_choice'],
    thinking,
    signal,
  })[Symbol.asyncIterator]()

  // 首事件窥探：确保 401/429/503 在开流前以 ProviderError 抛出，支持网关自动换号。
  let first: IteratorResult<ComateEvent>
  try {
    first = await iter.next()
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (request.signal.aborted) {
      throw new ProviderError({ provider: COMATE_PROVIDER_ID, message: '请求已被客户端取消' })
    }
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 502,
      retryable: true,
      message: `Comate 对话启动失败：${redactSecret(error instanceof Error ? error.message : String(error), license)}`,
    })
  }

  const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const encoder = new TextEncoder()
  const emitChunk = (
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
          model: request.model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage !== undefined ? { usage } : {}),
        }),
      ),
    )

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let toolIndex = 0
      let usage: Record<string, unknown> | undefined
      const pushEvent = (ev: ComateEvent): void => {
        if (ev.type === 'reasoning') controller.enqueue(emitChunk({ reasoning_content: ev.text }))
        else if (ev.type === 'text') controller.enqueue(emitChunk({ content: ev.text }))
        else if (ev.type === 'tool_call') {
          controller.enqueue(
            emitChunk({
              tool_calls: [
                {
                  index: toolIndex++,
                  id: ev.id,
                  type: 'function',
                  function: { name: ev.name, arguments: ev.arguments },
                },
              ],
            }),
          )
        } else if (ev.type === 'usage') {
          usage = toOpenAiUsage(ev.usage)
        }
      }
      try {
        controller.enqueue(emitChunk({ role: 'assistant' }))
        if (!first.done) {
          pushEvent(first.value)
          for (;;) {
            const next = await iter.next()
            if (next.done) break
            pushEvent(next.value)
          }
        }
        controller.enqueue(emitChunk({}, toolIndex > 0 ? 'tool_calls' : 'stop', usage))
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      } catch (error) {
        const msg = redactSecret(error instanceof Error ? error.message : String(error), license)
        controller.enqueue(
          encoder.encode(sseFrame(JSON.stringify({ error: { message: msg, type: 'upstream_error' } }))),
        )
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
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store',
    },
  })
}

// ─────────────────────────── 积分余额（需百度网页 Cookie） ───────────────────────────

function extractPackAvailable(raw: unknown): { total: number; available: number } {
  if (raw === null || typeof raw !== 'object') return { total: 0, available: 0 }
  const r = raw as Record<string, unknown>
  const total = Number(r['total'] ?? r['totalPoints'] ?? 0) || 0
  const used = Number(r['used'] ?? r['usedPoints'] ?? 0) || 0
  const availRaw = r['available'] ?? r['availablePoints'] ?? r['remain'] ?? r['remaining']
  const available = availRaw != null ? Math.max(0, Number(availRaw) || 0) : Math.max(0, total - used)
  return { total: Math.max(0, total), available }
}

export async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const cookie = (credential.extras[EXTRA_COOKIE] ?? '').trim()
  if (cookie === '' || !hasBduss(cookie)) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      message:
        'Comate 积分余额查询需要百度网页 Cookie（含 BDUSS）；当前仅持有 License，不影响正常对话，' +
        '可在凭据 JSON 中补充 `"cookie": "BDUSS=..."` 解锁余额查询。',
    })
  }
  const host = trimComateHost(credential.extras[EXTRA_HOST])
  const res = await fetch(`${host}/api/user/agent/balance`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Cookie: cookie,
      Referer: `${host}/zh/user`,
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(META_TIMEOUT_MS)]),
  })
  if (res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 401,
      message: 'Comate 网页 Cookie（BDUSS）已失效，请重新粘贴最新 Cookie',
    })
  }
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `Comate 积分查询失败（HTTP ${res.status}）：${redactSecret(text.slice(0, 200), cookie)}`,
    })
  }
  let json: Record<string, unknown>
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 502,
      message: 'Comate 积分接口返回非 JSON 数据（可能触发登录跳转或限流）',
    })
  }
  if (json['status'] === 'FORBIDDEN' || json['code'] === 401) {
    throw new ProviderError({
      provider: COMATE_PROVIDER_ID,
      httpStatus: 401,
      message: 'Comate 网页登录态已失效，请更新 BDUSS Cookie',
    })
  }
  const bal = (json['data'] !== null && typeof json['data'] === 'object' ? json['data'] : json) as Record<string, unknown>
  const groups = [
    { name: '席位积分', p: extractPackAvailable(bal['seatPoints']) },
    { name: '增购积分', p: extractPackAvailable(bal['addonPoints']) },
    { name: '赠送积分', p: extractPackAvailable(bal['giftPoints']) },
    { name: '独立积分包', p: extractPackAvailable(bal['standalonePackPoints']) },
  ].filter((g) => g.p.total > 0 || g.p.available > 0)

  const total = Math.round(groups.reduce((sum, g) => sum + g.p.available, 0) * 100) / 100
  const nextUpdateRaw = typeof bal['seatPointsNextUpdate'] === 'string' ? bal['seatPointsNextUpdate'].trim() : ''
  const parsedExpiry = nextUpdateRaw !== '' ? Date.parse(nextUpdateRaw) : NaN
  const earliestExpiry = Number.isFinite(parsedExpiry) && parsedExpiry > Date.now() ? parsedExpiry : 0

  return {
    total,
    expiring: earliestExpiry > 0 ? groups.find((g) => g.name === '席位积分')?.p.available ?? 0 : 0,
    earliestExpiry,
    packages: groups.map((g) => ({
      name: g.name,
      amount: Math.round(g.p.available * 100) / 100,
      expiry: g.name === '席位积分' ? earliestExpiry : 0,
    })),
  }
}

export const comateProvider: Provider = {
  id: COMATE_PROVIDER_ID,
  name: 'Baidu Comate (文心快码)',
  capabilities: {
    login: true,
    listModels: true,
    chat: true,
    balance: true,
    checkin: false,
    checkinBlockedReason: '百度文心快码上游未提供每日签到活动接口。',
  },
  parseCredential,
  matchesShape(input) {
    return looksLikeComateCredential(input)
  },
  bareStringPattern: COMATE_BARE_TOKEN_PATTERN,
  shouldRotate(status, bodyText) {
    return status === 429 || status === 402 || status === 503 || /QUOTA_EXCEED|model\.unavailable/i.test(bodyText)
  },
  listModels,
  chat,
  balance,
}
