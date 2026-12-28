/** 只读检查出站文本。匹配原文只在扫描栈内使用，预览、统计与日志均不接收原文。 */
import type { Env } from '../env.js'

export const SECRET_ALERT_HEADER = 'X-FLR-Secret-Alert'
export const SECRET_ALERT_KINDS = ['pemPrivateKey', 'providerKey', 'jwt', 'urlCredentials'] as const
export type SecretAlertKind = (typeof SECRET_ALERT_KINDS)[number]

export interface SecretAlertConfig {
  enabled: boolean
  responseHeader: boolean
  rules: Record<SecretAlertKind, boolean>
  allowlist: string[]
}

export interface SecretAlertSnapshot {
  revision: number
  config: SecretAlertConfig
}

type SecretAlertPatch = Partial<Omit<SecretAlertConfig, 'rules'>> & { rules?: Partial<SecretAlertConfig['rules']> }

export function defaultSecretAlertConfig(): SecretAlertConfig {
  return {
    enabled: false,
    responseHeader: true,
    rules: { pemPrivateKey: true, providerKey: true, jwt: true, urlCredentials: true },
    allowlist: [],
  }
}

const MAX_PATTERNS = 32
const MAX_PATTERN_LENGTH = 128
const MAX_CHARS = 256 * 1024
const MAX_DEPTH = 16
const MAX_NODES = 4096
const MAX_PROBES = 32 * 1024
const MAX_FULL_PREVIEW_BYTES = 16 * 1024
const MAX_CANDIDATES = 128
const MAX_RECENT = 50

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 仅转交明确提交的已知字段，避免把预览样本、未知字段或旧值写回存储。 */
export function parseSecretAlertPatch(raw: unknown): SecretAlertPatch {
  if (!isObject(raw) || (raw.rules !== undefined && !isObject(raw.rules))) {
    throw new Error('告警配置和检测规则必须是对象')
  }
  const next: SecretAlertPatch = {}
  for (const key of ['enabled', 'responseHeader'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw new Error('告警开关必须是布尔值')
    next[key] = value
  }
  for (const kind of SECRET_ALERT_KINDS) {
    const value = raw.rules?.[kind]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw new Error('检测规则开关必须是布尔值')
    next.rules ??= {}
    next.rules[kind] = value
  }
  if (raw.allowlist !== undefined) {
    if (!Array.isArray(raw.allowlist) || raw.allowlist.length > MAX_PATTERNS) {
      throw new Error('白名单必须是数组，最多 32 条')
    }
    const patterns = new Set<string>()
    for (const item of raw.allowlist) {
      if (typeof item !== 'string' || item.length > MAX_PATTERN_LENGTH || /[\r\n]/.test(item)) {
        throw new Error('每条白名单必须是单行文本，最多 128 个字符')
      }
      const pattern = item.trim().replace(/\*+/g, '*')
      if (!pattern) continue
      // 白名单会持久化且可回读。媒体本就不扫描，不能借媒体标记隐藏凭据。
      // 即使主机是通配符，URL 的密码部分也只能用 * 代替。
      if (
        /;base64,/i.test(pattern) ||
        /(?:^|\/\/)[^/@:\s]*:(?!\*@)[^/@\s]+@/.test(pattern) ||
        scanSecrets(pattern, { ...defaultSecretAlertConfig(), enabled: true }).count
      ) {
        throw new Error('白名单不可包含完整机密，请用短前缀和 * 通配符')
      }
      patterns.add(pattern)
    }
    next.allowlist = [...patterns]
  }
  return next
}

export function parseSecretAlertConfig(raw: unknown, base = defaultSecretAlertConfig()): SecretAlertConfig {
  return mergeSecretAlertPatch(parseSecretAlertPatch(raw), base)
}

export function mergeSecretAlertPatch(patch: SecretAlertPatch, base: SecretAlertConfig): SecretAlertConfig {
  return { ...base, ...patch, rules: { ...base.rules, ...patch.rules } }
}

/** 只把 * 解释为通配符，首尾锚定，中间的字面片段按顺序向前查找。 */
function matchesPattern(token: string, parts: string[]): boolean {
  if (parts.length === 1) return token === parts[0]
  const first = parts[0]!
  const last = parts[parts.length - 1]!
  if (!token.startsWith(first) || !token.endsWith(last)) return false
  let offset = first.length
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i]!
    const index = token.indexOf(part, offset)
    if (index < 0) return false
    offset = index + part.length
  }
  return offset <= token.length - last.length
}

// 固定前缀、分隔符和有界字符集，避免从任意位置反复尝试长串匹配。
const PATTERNS: Record<SecretAlertKind, RegExp> = {
  pemPrivateKey: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/g,
  providerKey: /\b(sk-proj-|sk-ant-|sk-live-|sk_live_|rk_live_|gh[pous]_|github_pat_|glpat-|hf_|xox[baprs]-|AIza|AKIA|ASIA)([\w-]{16,256})(?![\w-])/g,
  jwt: /(?<![\w-])eyJ[\w-]{8,509}\.eyJ[\w-]{8,8192}\.[\w-]{12,1024}(?![\w-])/g,
  urlCredentials: /\b[A-Za-z][\w+.-]{0,31}:\/\/[^\s/:@?#<>"'\\]{1,128}:([^\s/@?#<>"'\\{}]{3,256})@(?:\[[\da-fA-F:]{2,45}\]|[\w][\w.-]{0,252})(?![\w.@-])/g,
}
const PLACEHOLDER = /x{4}|your[-_]?(?:api[-_]?)?(?:key|token|password)|example|placeholder|changeme|redacted|replace[-_]?me|^([\w-])\1+$/i

function validProviderKey(prefix: string, suffix: string): boolean {
  if (PLACEHOLDER.test(suffix) || !/[A-Za-z0-9]/.test(suffix)) return false
  if (prefix === 'AKIA' || prefix === 'ASIA') return /^[A-Z0-9]{16}$/.test(suffix)
  if (prefix === 'AIza') return suffix.length === 35
  if (suffix.length < 20) return false
  if (prefix === 'github_pat_') return !suffix.includes('-')
  if (prefix.startsWith('xox')) return /^[A-Za-z0-9-]+$/.test(suffix)
  if (prefix.endsWith('_')) return /^[A-Za-z0-9]+$/.test(suffix)
  return true
}

function validJwt(token: string): boolean {
  try {
    const header = token.slice(0, token.indexOf('.')).replace(/-/g, '+').replace(/_/g, '/')
    const decoded = JSON.parse(atob(header))
    return typeof decoded?.alg === 'string' && decoded.alg !== '' && decoded.alg !== 'none'
      && !PLACEHOLDER.test(token.slice(token.lastIndexOf('.') + 1))
  } catch {
    return false
  }
}

function validPassword(password: string): boolean {
  try {
    password = decodeURIComponent(password).trim()
  } catch {
    return false
  }
  return password.length >= 3 && !PLACEHOLDER.test(password) && !/[<>{}]|^\*+$|^\$[\w]+$/.test(password)
    && !/^(?:pass(?:word)?|pwd|secret|token|admin|root|demo|test|foo|bar|xxx|123456)(?:123)?$/i.test(password)
}

interface SecretMatch {
  kind: SecretAlertKind
  length: number
  preview: string
  path: string
}

export interface SecretAlertResult {
  count: number
  byKind: Record<SecretAlertKind, number>
  matches: (SecretMatch & { ignored: boolean })[]
  truncated: boolean
}

function emptyCounts(): Record<SecretAlertKind, number> {
  return { pemPrivateKey: 0, providerKey: 0, jwt: 0, urlCredentials: 0 }
}

// 仅输出已知协议字段名，用户定义的属性（包括工具参数名）统一隐藏。
const PATH_FIELDS = new Set([
  'messages', 'content', 'text', 'system', 'instructions', 'input', 'output', 'tools',
  'tool_calls', 'function', 'arguments', 'parameters', 'properties', 'description', 'url',
])
// 热路径只探测固定协议字段。普通对象即使只取第一个枚举键，引擎也可能先生成所有键。
const PROTOCOL_FIELDS = [
  ...PATH_FIELDS, 'prompt', 'input_text', 'output_text', 'input_schema', 'schema', 'json_schema',
  'response_format', 'tool_use', 'tool_result', 'function_call', 'functions', 'items', 'default',
  'examples', 'enum', 'const', 'anyOf', 'allOf', 'oneOf', 'title', 'name', 'value', 'values',
  'key', 'api_key', 'apiKey', 'token', 'access_token', 'authorization', 'password', 'secret',
  'query', 'command', 'code', 'payload', 'body', 'nested', 'metadata', 'headers', 'args', 'params',
  'connection', 'credentials', 'auth', 'config', 'request', 'message', 'tool_input', 'result',
  'api_token', 'Authorization', 'base_url', 'example', 'fields', 'location', 'target',
  'parts', 'context', 'data', 'source', 'image_url', 'input_image', 'input_audio', 'file_data',
]
const MEDIA = /data:(?:[\w.+-]{1,32}\/[\w.+-]{1,96})?(?:;[\w.+-]+=[\w.+-]+)*;base64,[\w+/-]*={0,2}/gi
const MEDIA_FIELDS = new Set(['url', 'image_url', 'input_image', 'data', 'file_data'])

function scanBudget() {
  return { chars: MAX_CHARS, nodes: MAX_NODES, candidates: MAX_CANDIDATES, probes: MAX_PROBES }
}

// 两个独立的 32 位累加值仅供同一请求内判重。原文不出扫描栈，指纹不进入展示对象。
function contentFingerprint(token: string): string {
  let a = 0x811c9dc5
  let b = 0x9e3779b9
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul(b ^ code, 0x85ebca6b)
  }
  return `${a >>> 0}:${b >>> 0}`
}

/** 管理端预览和配置校验只生成脱敏结果，不计算指纹。 */
export function scanSecrets(
  body: unknown, config: SecretAlertConfig,
  options?: { previewBytes?: number },
): SecretAlertResult {
  return scanSecretContent(body, config, options)
}

function scanSecretContent(
  body: unknown, config: SecretAlertConfig,
  options?: { budget?: ReturnType<typeof scanBudget>; previewBytes?: number },
  onHit?: (match: SecretMatch, fingerprint: string) => void,
): SecretAlertResult {
  const result: SecretAlertResult = { count: 0, byKind: emptyCounts(), matches: [], truncated: false }
  if (!config.enabled || !SECRET_ALERT_KINDS.some((kind) => config.rules[kind])) return result
  const budget = options?.budget ?? scanBudget()
  // 仅管理端已按实际字节数限长并解析的小样本可以预览任意自定义字段。
  const fullPreview = options?.previewBytes !== undefined && options.previewBytes > 0 && options.previewBytes <= MAX_FULL_PREVIEW_BYTES
  let patterns: string[][] | undefined

  function canVisit(): boolean {
    if (--budget.nodes >= 0 && budget.chars > 0 && budget.candidates >= 0 && budget.probes >= 0) return true
    result.truncated = true
    return false
  }

  function scanText(text: string, path: string, cut = false): void {
    if (text.length < 10 || budget.candidates < 0) return
    for (const kind of SECRET_ALERT_KINDS) {
      if (!config.rules[kind] || (kind === 'urlCredentials' && !text.includes('://'))) continue
      for (const match of text.matchAll(PATTERNS[kind])) {
        if (--budget.candidates < 0) {
          result.truncated = true
          return
        }
        const token = match[0]
        // 人工截断处不是凭据边界，避免把超长串的前半截当成完整密钥。
        if (cut && match.index + token.length === text.length && kind !== 'pemPrivateKey') continue
        if (kind === 'providerKey' && !validProviderKey(match[1]!, match[2]!)) continue
        if (kind === 'jwt' && !validJwt(token)) continue
        if (kind === 'urlCredentials' && !validPassword(match[1]!)) continue
        patterns ??= config.allowlist.map((p) => p.split('*'))
        const ignored = patterns.some((p) => matchesPattern(token, p))
        const preview = kind === 'providerKey' ? token.slice(0, 4) + '…' + token.slice(-2) : '…'
        const summary = { kind, length: token.length, preview, path }
        if (!onHit) result.matches.push({ ...summary, ignored })
        if (!ignored) {
          onHit?.(summary, contentFingerprint(token))
          result.count++
          result.byKind[kind]++
        }
      }
    }
  }

  function visit(value: unknown, path: string, depth: number): void {
    if (depth > MAX_DEPTH) {
      result.truncated = true
      return
    }
    if (typeof value === 'string') {
      const text = value.slice(0, budget.chars)
      budget.chars -= text.length
      if (text.length < value.length) result.truncated = true
      if (text.length < 10) return
      // 同一段文本也可能在图片前后包含普通正文，只跳过数据 URI 本身。
      let start = 0
      if (/data:/i.test(text)) {
        for (const media of text.matchAll(MEDIA)) {
          if (--budget.nodes < 0) {
            result.truncated = true
            return
          }
          if (media.index > start) scanText(text.slice(start, media.index), path)
          if (budget.candidates < 0) return
          start = media.index + media[0].length
        }
      }
      if (start < text.length) scanText(text.slice(start), path, text.length < value.length)
      return
    }
    if (value === null || typeof value !== 'object') return
    // 按下标访问，避免枚举超宽数组时先生成全部下标，也不会把自定义属性当成路径。
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        if (!canVisit()) return
        visit(value[i], `${path}[${i}]`, depth + 1)
      }
      return
    }
    const obj = value as Record<string, unknown>
    const fields = fullPreview ? Object.keys(obj) : PROTOCOL_FIELDS
    let known = false
    for (const key of fields) {
      if (--budget.probes < 0) {
        result.truncated = true
        return
      }
      if (!Object.hasOwn(obj, key)) continue
      known = true
      if (key === 'thinking' || key === 'signature' || key === 'b64_json') continue
      if (!canVisit()) return
      const child = obj[key]
      if (typeof child === 'string') {
        if (MEDIA_FIELDS.has(key) && /^data:[^,]{0,192};base64,/i.test(child)) continue
        if (key === 'data' && (obj.type === 'base64' ||
          (child.length >= 256 && /^[\w+/\r\n=-]+$/.test(child.slice(0, 256))))) continue
      }
      visit(child, path + '.' + (PATH_FIELDS.has(key) ? key : '*'), depth + 1)
    }
    // 大样本只覆盖协议字段，不假定未知属性已全部扫描。
    if (!fullPreview && (!known || options?.previewBytes !== undefined)) result.truncated = true
  }
  if (canVisit()) visit(body, '$', 0)
  return result
}

export interface SecretAlertStats {
  total: number
  byKind: Record<SecretAlertKind, number>
  recentAlerts: (SecretMatch & { provider: string; model: string; timestamp: number })[]
}

let stats: SecretAlertStats = { total: 0, byKind: emptyCounts(), recentAlerts: [] }

export function getLocalSecretAlertStats(): SecretAlertStats {
  return { ...stats, byKind: { ...stats.byKind }, recentAlerts: stats.recentAlerts.map((item) => ({ ...item })) }
}

export function clearLocalSecretAlertStats(): void {
  stats = { total: 0, byKind: emptyCounts(), recentAlerts: [] }
}

// 模型名可由客户端提供，禁止用它夹带凭据或向日志注入换行。
function safeLabel(label: string): string {
  return /^[\w./:+-]{1,96}$/.test(label) && !/(?:sk[-_]|rk_live_|gh[pous]_|github_pat_|glpat-|hf_|xox[baprs]-|AIza|AKIA|ASIA|eyJ|:\/\/)/i.test(label)
    ? label : '…'
}

/** 同一入站请求的协议转换、换模型、换渠道和重试共用预算及脱敏摘要。 */
export interface SecretAlertScope {
  config?: SecretAlertConfig
  budget?: ReturnType<typeof scanBudget>
  matches?: Map<string, SecretAlertStats['recentAlerts'][number]>
}

// 仅按请求对象关联，不能以可复用的执行上下文、模型或会话作为身份。
const scopes = new WeakMap<Request, SecretAlertScope>()

export function beginSecretAlertRequest(request: Request): void {
  scopes.set(request, {})
}

export function inheritSecretAlertRequest(parent: Request, child: Request): void {
  const scope = scopes.get(parent)
  if (scope) scopes.set(child, scope)
}

export function secretAlertScope(request: Request): SecretAlertScope | undefined {
  return scopes.get(request)
}

function commitAlerts(matches: NonNullable<SecretAlertScope['matches']>): SecretAlertKind[] {
  const kinds = new Set<SecretAlertKind>()
  let last: SecretAlertStats['recentAlerts'][number] | undefined
  for (const match of matches.values()) {
    last = match
    kinds.add(match.kind)
    stats.total++
    stats.byKind[match.kind]++
    stats.recentAlerts.unshift(match)
    if (stats.recentAlerts.length > MAX_RECENT) stats.recentAlerts.pop()
  }
  const ordered = SECRET_ALERT_KINDS.filter((kind) => kinds.has(kind))
  if (last) {
    const { provider, model } = last
    try {
      console.warn('[机密告警] 出站请求命中高置信规则', { provider, model, kinds: ordered, count: matches.size })
    } catch {
      // 运行环境的日志异常不影响响应。
    }
  }
  return ordered
}

/** 最终响应出口统一提交，错误响应与正常响应共用，绝不访问流或正文。 */
export function finishSecretAlertRequest(request: Request): string | undefined {
  const scope = scopes.get(request)
  if (!scope) return
  scopes.delete(request)
  const matches = scope.matches
  if (!matches) return
  // 派生请求也可能仍持有该上下文，提交后立即丢弃所有瞬态键。
  scope.matches = undefined
  try {
    const kinds = commitAlerts(matches)
    if (scope.config?.responseHeader) return kinds.join(',')
  } finally {
    matches.clear()
  }
}

/** 单独使用钩子时立即提交，网关派发时只合并脱敏摘要，保留单次派发中的重复出现。 */
export function observeSecrets(
  body: unknown, config: SecretAlertConfig, providerId: string, modelId: string, scope?: SecretAlertScope,
): SecretAlertKind[] {
  const provider = safeLabel(providerId)
  const model = safeLabel(modelId)
  const timestamp = Date.now()
  const matches = scope?.matches ?? new Map<string, SecretAlertStats['recentAlerts'][number]>()
  const occurrences = new Map<string, number>()
  const budget = scope && (scope.budget ??= scanBudget())
  const result = scanSecretContent(body, config, { budget }, (match, fingerprint) => {
    // 提示词插入或历史裁剪会改变下标。按来源、内容和本轮出现序号合并跨派发重复项。
    const source = match.path.replace(/\[\d+\]/g, '[]')
    const key = `${match.kind}:${source}:${match.length}:${fingerprint}`
    const n = (occurrences.get(key) ?? 0) + 1
    occurrences.set(key, n)
    matches.set(`${key}:${n}`, { ...match, provider, model, timestamp })
  })
  if (!result.count) return []
  if (!scope) return commitAlerts(matches)
  scope.matches = matches
  return SECRET_ALERT_KINDS.filter((kind) => result.byKind[kind] > 0)
}

const CONFIG_WAIT_MS = 10_000
const CONFIG_RETRY_MS = 1_000

interface ConfigCache {
  /** 只接收主分片确认的快照，旧格式的版本零同样有效。 */
  snapshot?: SecretAlertSnapshot
  mirrored?: number
  expires: number
  retryAt: number
  reading?: { promise: Promise<void>; until: number }
  waiters: Set<() => void>
}

let caches = new WeakMap<Env['ACCOUNT_POOL'], ConfigCache>()

export function resetSecretAlertConfigCache(): void {
  // 换代后旧请求只能更新它持有的旧条目。
  caches = new WeakMap()
}

function configCache(env: Env): ConfigCache {
  let state = caches.get(env.ACCOUNT_POOL)
  if (!state) {
    state = { expires: 0, retryAt: 0, waiters: new Set() }
    caches.set(env.ACCOUNT_POOL, state)
  }
  return state
}

/** 管理端和出站读共用同一版本检查，迟到的旧读写也不能续长过期时间。 */
function publishConfig(state: ConfigCache, next: SecretAlertSnapshot, now = Date.now()): SecretAlertSnapshot {
  if (state.snapshot && next.revision < state.snapshot.revision) return state.snapshot
  state.snapshot = next
  state.expires = now + (next.config.enabled ? 10_000 : 60_000)
  state.retryAt = 0
  // 保存或另一批读取先完成时，让所有仍在等待的请求直接使用新配置。
  for (const wake of state.waiters) wake()
  state.waiters.clear()
  return next
}

export function setSecretAlertConfigCache(env: Env, value: SecretAlertConfig, now = Date.now(), revision = 0): void {
  publishConfig(configCache(env), { config: value, revision }, now)
}

/** 主分片是唯一真源。提交即更新本实例，每次管理端读取或写入都会按版本修复镜像。 */
export async function syncSecretAlertConfig(env: Env, patch?: SecretAlertPatch) {
  const state = configCache(env)
  const cn = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const snapshot = publishConfig(state, patch === undefined
    ? await cn.getSecretAlertSnapshot()
    : await cn.writeSecretAlertConfig(patch))
  try {
    const global = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    let replica = await global.writeSecretAlertConfig(snapshot.config, snapshot.revision)
    // 等待投递期间主配置可能再次更新，至多追一次。迟到的成功不能替新版本确认。
    const latest = state.snapshot!
    if (replica.revision < latest.revision) {
      replica = await global.writeSecretAlertConfig(latest.config, latest.revision)
    }
    state.mirrored = Math.max(state.mirrored ?? -1, replica.revision)
    if (replica.revision > latest.revision) publishConfig(state, await cn.getSecretAlertSnapshot())
  } catch {
    // 保留主分片已提交的配置，下次管理端读取或写入时重试。
  }
  const current = state.snapshot!
  return { ...current, syncPending: state.mirrored !== current.revision }
}

async function loadSecretAlertSnapshot(env: Env): Promise<SecretAlertSnapshot> {
  const cn = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  return typeof cn.getSecretAlertSnapshot === 'function'
    ? await cn.getSecretAlertSnapshot()
    : { revision: 0, config: await cn.getSecretAlertConfig() }
}

/** 同一命名空间合并冷读，各请求独立管理自己的计时器，不跨请求传递存根、响应或流。 */
export async function readSecretAlertConfig(env: Env, at?: number): Promise<SecretAlertConfig> {
  if (!env.ACCOUNT_POOL) return defaultSecretAlertConfig()
  const state = configCache(env)
  const now = at ?? Date.now()
  if (state.snapshot && now < state.expires) return state.snapshot.config
  if (now < state.retryAt) return state.snapshot?.config ?? defaultSecretAlertConfig()
  if (!state.reading || now >= state.reading.until) {
    const previous = state.snapshot
    const promise: Promise<void> = loadSecretAlertSnapshot(env).then((snapshot) => {
      if (state.reading?.promise !== promise) return
      if (state.snapshot && state.snapshot !== previous && state.snapshot.revision >= snapshot.revision) return
      publishConfig(state, snapshot, at ?? Date.now())
    }).catch(() => {
      // 失败只限制短期重试，不生成版本零快照，也不续期上一次成功的配置。
      if (state.reading?.promise === promise && state.snapshot === previous) {
        state.retryAt = (at ?? Date.now()) + CONFIG_RETRY_MS
      }
    }).finally(() => {
      if (state.reading?.promise === promise) state.reading = undefined
    })
    state.reading = { promise, until: now + CONFIG_WAIT_MS }
  }

  const reading = state.reading
  let wake!: () => void
  const notified = new Promise<void>((resolve) => { wake = resolve })
  state.waiters.add(wake)
  // 后加入的等待者也遵守这一批的截止时间，旧批次超时不能清除新批次。
  const timer = setTimeout(() => {
    if (state.reading?.promise === reading.promise) state.reading = undefined
    wake()
  }, Math.min(CONFIG_WAIT_MS, reading.until - now))
  try {
    await Promise.race([reading.promise, notified])
    return state.snapshot?.config ?? defaultSecretAlertConfig()
  } finally {
    clearTimeout(timer)
    state.waiters.delete(wake)
  }
}
