/**
 * 可选 OTLP/HTTP JSON 追踪导出（`v1/traces`）。
 *
 * ## 安全、隐私与性能纪律
 *
 * 1. **默认关闭（Fail-Safe / opt-in）**：`enabled: false` 或未配置合法端点时零网络请求、
 *    零序列化开销；仅在用户显式启用并填写端点后才上报；
 * 2. **纯 Web Standard `fetch` + `ctx.waitUntil` 异步上报**：零 Node 专属 API 依赖，
 *    仅用标准 Fetch / Web Crypto / AbortController；带严格短超时（默认 3000ms）与全异常静默隔离，绝不阻塞或拖慢主请求链路；
 * 3. **Header Token AES-GCM 加密存库**：经项目既有 `CREDENTIAL_KEY` 加密落库（未配密钥时
 *    fail-closed 拒绝），对外接口仅返回 `hasToken` 布尔位，绝不回显明文或密文；
 * 4. **严格元数据白名单与隐私脱敏红线**：仅导出白名单匿名聚合元数据（`model` / `provider` /
 *    不可逆 SHA-256 前 8 位账号哈希 / `tokens` / `latency_ms` / `status` / `stream` /
 *    `tool_count` / 受限错误码），**严禁外发完整账号 UID、凭据、API Key 或任何用户对话/响应正文**。
 */

import type { Env } from '../env.js'
import {
  decryptCredential,
  encryptCredential,
  requireCredentialKey,
} from '../store/crypto.js'
import { APP_VERSION } from '../version.js'

export const DEFAULT_OTEL_SERVICE_NAME = 'free-llm-router'
export const DEFAULT_OTEL_HEADER_NAME = 'Authorization'
export const DEFAULT_OTEL_HEADER_PREFIX = 'Bearer '
export const DEFAULT_OTEL_TIMEOUT_MS = 3000
export const MIN_OTEL_TIMEOUT_MS = 500
export const MAX_OTEL_TIMEOUT_MS = 15_000

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g
const SAFE_SPAN_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/
const SAFE_ERROR_TYPE_RE = /^[A-Za-z0-9_.-]{1,48}$/
const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'content-type',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
])

export interface OtelStoredConfig {
  enabled: boolean
  endpoint: string
  serviceName: string
  headerName: string
  headerPrefix: string
  /** AES-GCM 加密后的 Header Token JSON；未设置时省略。 */
  tokenEncrypted?: string
  /** 采样率（0–1，默认 1）。 */
  sampleRate: number
  /** HTTP 超时（ms，500–15000，默认 3000）。 */
  timeoutMs: number
}

export interface OtelPublicConfig {
  enabled: boolean
  endpoint: string
  serviceName: string
  headerName: string
  headerPrefix: string
  /** 仅返回是否已保存加密 Token，绝不回显明文或密文。 */
  hasToken: boolean
  sampleRate: number
  timeoutMs: number
}

export interface OtelSpanInput {
  name?: string
  model: string
  provider: string
  /** 账号 UID（内部自动计算不可逆 SHA-256 前 8 位匿名哈希，绝不外发原 UID）。 */
  uid?: string
  inputTokens?: number
  outputTokens?: number
  latencyMs: number
  status: number
  toolCount?: number
  stream?: boolean
  /** 仅限短安全错误分类码（如 `zero_output` / `breaker` / `soft`），非白名单文本会被归一化丢弃。 */
  errorType?: string
  startTimeMs?: number
  endTimeMs?: number
}

export interface OtelTestResult {
  ok: boolean
  status: number
  latencyMs: number
  endpoint: string
  error?: string
}

export function defaultOtelConfig(): OtelStoredConfig {
  return {
    enabled: false,
    endpoint: '',
    serviceName: DEFAULT_OTEL_SERVICE_NAME,
    headerName: DEFAULT_OTEL_HEADER_NAME,
    headerPrefix: DEFAULT_OTEL_HEADER_PREFIX,
    sampleRate: 1,
    timeoutMs: DEFAULT_OTEL_TIMEOUT_MS,
  }
}

/**
 * 校验并规范化外部 OTLP HTTP/HTTPS 端点地址（纯 Web Standard `URL`）。
 * 拒绝非 http/https 协议、空白/控制字符、过长字符串与内嵌账密（`user:pass@`）。
 */
export function sanitizeOtelEndpoint(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 512 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  if (parsed.username !== '' || parsed.password !== '') return ''
  return parsed.toString()
}

// ── 账号 UID 不可逆匿名哈希（SHA-256 前 8 位小写十六进制） ──

const UID_HASH_CACHE_LIMIT = 512
const uidHashCache = new Map<string, string>()

/**
 * 将账号 UID 映射为不可逆的 8 位 SHA-256 匿名哈希前缀（例如 `a3f19c04`）。
 *
 * 相比明文截断，即使短 UID 或邮箱型标识也绝不泄露任何原文字符，
 * 同时保持同一账号在追踪平台中可稳定聚合。
 */
export async function hashAccountUid(uid: string | undefined): Promise<string> {
  if (typeof uid !== 'string') return ''
  const trimmed = uid.trim()
  if (trimmed === '') return ''
  const cached = uidHashCache.get(trimmed)
  if (cached !== undefined) return cached
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(trimmed))
  const bytes = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < 4; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  if (uidHashCache.size >= UID_HASH_CACHE_LIMIT) {
    uidHashCache.clear()
  }
  uidHashCache.set(trimmed, out)
  return out
}

function isAllowedHeaderName(name: string): boolean {
  return HEADER_NAME_RE.test(name) && !FORBIDDEN_AUTH_HEADERS.has(name.toLowerCase())
}

function sanitizeHeaderName(raw: unknown, fallback = DEFAULT_OTEL_HEADER_NAME): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  return isAllowedHeaderName(trimmed) ? trimmed : fallback
}

function sanitizeHeaderPrefix(raw: unknown, fallback = DEFAULT_OTEL_HEADER_PREFIX): string {
  if (typeof raw !== 'string') return fallback
  return raw.replace(CONTROL_CHAR_RE, '').slice(0, 32)
}

function sanitizeServiceName(raw: unknown, fallback = DEFAULT_OTEL_SERVICE_NAME): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim().slice(0, 64)
  return cleaned === '' ? fallback : cleaned
}

function sanitizeErrorType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  return SAFE_ERROR_TYPE_RE.test(trimmed) ? trimmed : 'upstream_error'
}

function sanitizeSpanName(raw: unknown): string {
  if (typeof raw !== 'string') return 'chat.completions'
  const trimmed = raw.trim()
  return SAFE_SPAN_NAME_RE.test(trimmed) ? trimmed : 'chat.completions'
}

/** 清洗 OTLP 存储配置（纯函数，用于 DO 读/写兜底规范化）。 */
export function sanitizeOtelConfig(
  raw: unknown,
  fallback?: OtelStoredConfig,
  options?: { allowEncryptedToken?: boolean },
): OtelStoredConfig {
  const base = fallback ?? defaultOtelConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base }
  }
  const obj = raw as Record<string, unknown>
  const allowEncryptedToken = options?.allowEncryptedToken !== false
  const endpoint =
    'endpoint' in obj
      ? obj.endpoint === ''
        ? ''
        : sanitizeOtelEndpoint(obj.endpoint)
      : base.endpoint
  const sampleRate =
    typeof obj.sampleRate === 'number' && Number.isFinite(obj.sampleRate)
      ? Math.min(1, Math.max(0, Math.round(obj.sampleRate * 1000) / 1000))
      : base.sampleRate
  const timeoutMs =
    typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs)
      ? Math.min(MAX_OTEL_TIMEOUT_MS, Math.max(MIN_OTEL_TIMEOUT_MS, Math.round(obj.timeoutMs)))
      : base.timeoutMs

  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    endpoint,
    serviceName:
      'serviceName' in obj
        ? sanitizeServiceName(obj.serviceName, DEFAULT_OTEL_SERVICE_NAME)
        : base.serviceName,
    headerName:
      'headerName' in obj
        ? sanitizeHeaderName(obj.headerName, DEFAULT_OTEL_HEADER_NAME)
        : base.headerName,
    headerPrefix:
      'headerPrefix' in obj
        ? sanitizeHeaderPrefix(obj.headerPrefix, DEFAULT_OTEL_HEADER_PREFIX)
        : base.headerPrefix,
    sampleRate,
    timeoutMs,
    ...(allowEncryptedToken && typeof obj.tokenEncrypted === 'string' && obj.tokenEncrypted.trim() !== ''
      ? { tokenEncrypted: obj.tokenEncrypted.trim() }
      : typeof base.tokenEncrypted === 'string' && base.tokenEncrypted !== ''
        ? { tokenEncrypted: base.tokenEncrypted }
        : {}),
  }
}

/** 转为对外安全视图（仅返回 `hasToken`，绝不含明文或密文 Token）。 */
export function toPublicOtelConfig(stored: OtelStoredConfig): OtelPublicConfig {
  return {
    enabled: stored.enabled,
    endpoint: stored.endpoint,
    serviceName: stored.serviceName,
    headerName: stored.headerName,
    headerPrefix: stored.headerPrefix,
    hasToken: typeof stored.tokenEncrypted === 'string' && stored.tokenEncrypted.length > 0,
    sampleRate: stored.sampleRate,
    timeoutMs: stored.timeoutMs,
  }
}

/**
 * 合并管理接口补丁并对明文 `token` 执行 AES-GCM 加密。
 *
 * - 非法非空 `endpoint` 或危险/非法 `headerName` 显式报错（不静默吞掉）；
 * - 未配置 `CREDENTIAL_KEY` 时提交明文 `token` 抛 {@link CredentialCryptoError}（fail-closed）。
 */
export async function applyOtelConfigPatch(
  env: Env,
  patch: unknown,
  current: OtelStoredConfig,
): Promise<OtelStoredConfig> {
  if (patch === null) return defaultOtelConfig()
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('OTLP 配置必须是 JSON 对象或 null')
  }
  const obj = patch as Record<string, unknown>

  if ('endpoint' in obj && obj.endpoint !== '' && obj.endpoint !== null && obj.endpoint !== undefined) {
    if (typeof obj.endpoint !== 'string' || sanitizeOtelEndpoint(obj.endpoint) === '') {
      throw new Error('OTLP 端点必须是合法的 http:// 或 https:// 地址，且不得包含内嵌账密或空白字符')
    }
  }
  if ('headerName' in obj && obj.headerName !== '' && obj.headerName !== undefined) {
    if (typeof obj.headerName !== 'string' || !isAllowedHeaderName(obj.headerName.trim())) {
      throw new Error('认证请求头名仅支持字母、数字与连字符，且不得覆盖保留 HTTP 头')
    }
  }

  // 严禁管理接口外部请求体直写 tokenEncrypted 绕过 CREDENTIAL_KEY + AES-GCM 加密校验
  const next = sanitizeOtelConfig(obj, current, { allowEncryptedToken: false })
  if (obj.clearToken === true) {
    delete next.tokenEncrypted
  } else if (typeof obj.token === 'string' && obj.token.trim() !== '') {
    const secret = requireCredentialKey(env.CREDENTIAL_KEY)
    const cleanToken = obj.token.replace(CONTROL_CHAR_RE, '').trim()
    if (cleanToken !== '') {
      next.tokenEncrypted = await encryptCredential(secret, { token: cleanToken })
    }
  }
  return next
}

// ── 短 TTL 进程内配置缓存（按 poolNs 隔离；关闭时热路径同步短路） ──

const OTEL_CONFIG_TTL_MS = 10_000
let otelConfigCache: { poolNs: unknown; at: number; value: OtelStoredConfig } | undefined

export function resetOtelConfigCache(): void {
  otelConfigCache = undefined
  uidHashCache.clear()
}

export function setOtelConfigCache(env: Env, config: OtelStoredConfig, now = Date.now()): void {
  otelConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: config }
}

export async function readOtelConfig(env: Env, now = Date.now()): Promise<OtelStoredConfig> {
  if (
    otelConfigCache !== undefined &&
    otelConfigCache.poolNs === env.ACCOUNT_POOL &&
    now - otelConfigCache.at < OTEL_CONFIG_TTL_MS
  ) {
    return otelConfigCache.value
  }
  if (env.ACCOUNT_POOL === undefined) return defaultOtelConfig()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const cfg = await cnPool.getOtelConfig()
    otelConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: cfg }
    return cfg
  } catch {
    return defaultOtelConfig()
  }
}

// ── 标准 OTLP/HTTP JSON（`v1/traces`）载荷构造 ──

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount)
  crypto.getRandomValues(bytes)
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

function msToUnixNanoString(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : Date.now()
  return (BigInt(safe) * 1_000_000n).toString()
}

type OtlpAttr =
  | { key: string; value: { stringValue: string } }
  | { key: string; value: { intValue: string } }
  | { key: string; value: { boolValue: boolean } }

function strAttr(key: string, value: string): OtlpAttr {
  return { key, value: { stringValue: value } }
}

function intAttr(key: string, value: number): OtlpAttr {
  const safe = Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
  return { key, value: { intValue: String(safe) } }
}

function boolAttr(key: string, value: boolean): OtlpAttr {
  return { key, value: { boolValue: value } }
}

function cleanMetaString(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(CONTROL_CHAR_RE, '').trim().slice(0, maxLen)
}

/**
 * 构造标准 OTLP/HTTP JSON `ExportTraceServiceRequest` 载荷（严格元数据白名单）。
 *
 * 即使调用方在运行时夹带任何非白名单字段（对话内容、凭据、API Key 等），
 * 本函数也只提取固定聚合元数据字段，绝不透传未知键。
 */
export async function buildOtlpTracePayload(
  span: OtelSpanInput,
  config: Pick<OtelStoredConfig, 'serviceName'>,
  ids?: { traceId?: string; spanId?: string },
): Promise<Record<string, unknown>> {
  const endMs = span.endTimeMs ?? Date.now()
  const latencyMs = Math.max(0, Math.trunc(Number.isFinite(span.latencyMs) ? span.latencyMs : 0))
  const startMs = span.startTimeMs ?? Math.max(0, endMs - latencyMs)
  const inputTokens = Math.max(0, Math.trunc(span.inputTokens ?? 0))
  const outputTokens = Math.max(0, Math.trunc(span.outputTokens ?? 0))
  const totalTokens = inputTokens + outputTokens
  const status = Number.isFinite(span.status) ? Math.trunc(span.status) : 0
  const toolCount = Math.max(0, Math.trunc(span.toolCount ?? 0))
  const isError = status >= 400 || status === 0
  const model = cleanMetaString(span.model, 128)
  const provider = cleanMetaString(span.provider, 64)
  const accountHash = await hashAccountUid(span.uid)
  const safeErrorType = sanitizeErrorType(span.errorType)

  const attributes: OtlpAttr[] = [
    strAttr('gen_ai.request.model', model),
    strAttr('flr.model', model),
    strAttr('gen_ai.system', provider),
    strAttr('flr.provider', provider),
    strAttr('flr.account.hash', accountHash),
    intAttr('gen_ai.usage.input_tokens', inputTokens),
    intAttr('gen_ai.usage.output_tokens', outputTokens),
    intAttr('flr.usage.total_tokens', totalTokens),
    intAttr('flr.latency_ms', latencyMs),
    intAttr('http.response.status_code', status),
    intAttr('flr.tool_count', toolCount),
    boolAttr('flr.stream', span.stream === true),
  ]

  if (safeErrorType !== undefined) {
    attributes.push(strAttr('flr.error.type', safeErrorType))
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            strAttr('service.name', sanitizeServiceName(config.serviceName)),
            strAttr('service.version', APP_VERSION),
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: 'free-llm-router',
              version: APP_VERSION,
            },
            spans: [
              {
                traceId: ids?.traceId ?? randomHex(16),
                spanId: ids?.spanId ?? randomHex(8),
                name: sanitizeSpanName(span.name),
                kind: 2, // SPAN_KIND_SERVER
                startTimeUnixNano: msToUnixNanoString(startMs),
                endTimeUnixNano: msToUnixNanoString(endMs),
                attributes,
                status: {
                  code: isError ? 2 : 1, // STATUS_CODE_ERROR = 2, STATUS_CODE_OK = 1
                  ...(isError && safeErrorType !== undefined ? { message: safeErrorType } : {}),
                },
              },
            ],
          },
        ],
      },
    ],
  }
}

async function resolveOtelAuthHeader(
  env: Env,
  config: OtelStoredConfig,
  plainTokenOverride?: string,
  ignoreStoredToken = false,
): Promise<{ name: string; value: string } | undefined> {
  const headerName = sanitizeHeaderName(config.headerName)
  const prefix = sanitizeHeaderPrefix(config.headerPrefix)
  if (typeof plainTokenOverride === 'string' && plainTokenOverride.trim() !== '') {
    const clean = plainTokenOverride.replace(CONTROL_CHAR_RE, '').trim()
    if (clean !== '') {
      return { name: headerName, value: `${prefix}${clean}` }
    }
  }
  if (ignoreStoredToken) return undefined
  if (typeof config.tokenEncrypted !== 'string' || config.tokenEncrypted === '') {
    return undefined
  }
  const secret = requireCredentialKey(env.CREDENTIAL_KEY)
  const decrypted = await decryptCredential<{ token?: string }>(secret, config.tokenEncrypted)
  const token = typeof decrypted?.token === 'string' ? decrypted.token.replace(CONTROL_CHAR_RE, '').trim() : ''
  if (token === '') return undefined
  return { name: headerName, value: `${prefix}${token}` }
}

async function sendOtlpPayload(
  env: Env,
  config: OtelStoredConfig,
  payload: Record<string, unknown>,
  options?: { plainTokenOverride?: string; ignoreStoredToken?: boolean },
): Promise<{ ok: boolean; status: number; latencyMs: number; error?: string }> {
  const t0 = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`OTLP 导出超时（>${config.timeoutMs}ms）`))
  }, config.timeoutMs)
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    const authHeader = await resolveOtelAuthHeader(
      env,
      config,
      options?.plainTokenOverride,
      options?.ignoreStoredToken === true,
    )
    if (authHeader !== undefined) {
      headers[authHeader.name] = authHeader.value
    }
    const res = await fetch(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const latencyMs = Math.max(0, Date.now() - t0)
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200)
      return { ok: false, status: res.status, latencyMs, error: text || `HTTP ${res.status}` }
    }
    // 及时释放连接槽（Workers 单请求同时出站连接上限 6）
    await res.body?.cancel().catch(() => undefined)
    return { ok: true, status: res.status, latencyMs }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.max(0, Date.now() - t0),
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 异步上报单条 OTLP Trace Span（经 `ctx.waitUntil` 托住，默认关闭时零开销、全异常静默隔离）。
 */
export function emitOtelTrace(
  env: Env | undefined,
  span: OtelSpanInput,
  ctx?: ExecutionContext,
): void {
  try {
    if (env === undefined) return
    // 内存缓存命中且明确关闭或未配端点时同步短路，避免无意义的 Promise 分配与 waitUntil 注册
    if (
      otelConfigCache !== undefined &&
      otelConfigCache.poolNs === env.ACCOUNT_POOL &&
      Date.now() - otelConfigCache.at < OTEL_CONFIG_TTL_MS &&
      (!otelConfigCache.value.enabled || otelConfigCache.value.endpoint === '')
    ) {
      return
    }
    const task = (async () => {
      const config = await readOtelConfig(env)
      if (!config.enabled || config.endpoint === '') return
      if (config.sampleRate <= 0) return
      if (config.sampleRate < 1 && Math.random() > config.sampleRate) return
      const payload = await buildOtlpTracePayload(span, config)
      const result = await sendOtlpPayload(env, config, payload)
      if (!result.ok) {
        console.warn(`[otel] 上报失败 status=${result.status} error=${result.error ?? 'unknown'}`)
      }
    })().catch((err: unknown) => {
      console.warn('[otel] 异步上报异常：', err instanceof Error ? err.message : String(err))
    })
    if (ctx !== undefined && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task)
    } else {
      void task
    }
  } catch (err) {
    console.warn('[otel] 触发异步上报异常：', err instanceof Error ? err.message : String(err))
  }
}

/**
 * 一键测通 OTLP 端点（支持使用当前已存配置或临时覆盖参数进行验证，绝不回显明文令牌）。
 */
export async function testOtelExport(
  env: Env,
  override?: {
    endpoint?: string
    serviceName?: string
    headerName?: string
    headerPrefix?: string
    token?: string
    clearToken?: boolean
    timeoutMs?: number
  },
): Promise<OtelTestResult> {
  const stored = await readOtelConfig(env)
  if (
    override?.endpoint !== undefined &&
    override.endpoint !== '' &&
    sanitizeOtelEndpoint(override.endpoint) === ''
  ) {
    return {
      ok: false,
      status: 0,
      latencyMs: 0,
      endpoint: '',
      error: '请填写合法的 OTLP HTTP/JSON 端点地址（http:// 或 https://，不含内嵌账密）',
    }
  }
  if (
    override?.headerName !== undefined &&
    override.headerName !== '' &&
    !isAllowedHeaderName(override.headerName.trim())
  ) {
    return {
      ok: false,
      status: 0,
      latencyMs: 0,
      endpoint: stored.endpoint,
      error: '认证请求头名仅支持字母、数字与连字符，且不得覆盖保留 HTTP 头',
    }
  }
  const merged = sanitizeOtelConfig(
    {
      ...stored,
      ...(override?.endpoint !== undefined ? { endpoint: override.endpoint } : {}),
      ...(override?.serviceName !== undefined ? { serviceName: override.serviceName } : {}),
      ...(override?.headerName !== undefined ? { headerName: override.headerName } : {}),
      ...(override?.headerPrefix !== undefined ? { headerPrefix: override.headerPrefix } : {}),
      ...(override?.timeoutMs !== undefined ? { timeoutMs: override.timeoutMs } : {}),
    },
    stored,
  )
  if (merged.endpoint === '') {
    return {
      ok: false,
      status: 0,
      latencyMs: 0,
      endpoint: '',
      error: '请先填写合法的 OTLP HTTP/JSON 端点地址（http:// 或 https://）',
    }
  }
  const payload = await buildOtlpTracePayload(
    {
      name: 'flr.otel.connectivity_test',
      model: 'flr/otel-test',
      provider: 'system',
      uid: 'selftest',
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 1,
      status: 200,
      toolCount: 0,
      stream: false,
    },
    merged,
  )
  const res = await sendOtlpPayload(env, merged, payload, {
    ...(override?.token !== undefined ? { plainTokenOverride: override.token } : {}),
    ...(override?.clearToken === true ? { ignoreStoredToken: true } : {}),
  })
  return {
    ...res,
    endpoint: merged.endpoint,
  }
}
