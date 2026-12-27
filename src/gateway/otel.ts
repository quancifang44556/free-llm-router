/**
 * 可选 OTLP/HTTP JSON 可观测性导出（`v1/traces`）。
 *
 * ## 安全与性能纪律
 *
 * 1. **默认关闭（opt-in）**：`enabled: false` 时零网络请求、零序列化开销；
 * 2. **零依赖纯 `fetch` + `ctx.waitUntil` 异步上报**：绝不阻塞主对话响应，导出失败仅打告警日志；
 * 3. **Header Token AES-GCM 加密落库**：经项目既有 `CREDENTIAL_KEY` 加密，对外接口仅返回 `hasToken` 布尔位，绝不回显明文或密文；
 * 4. **严格元数据白名单（防隐私外泄）**：仅导出 `model` / `provider` / `uid` 前 8 位前缀 / `tokens` /
 *    `latency` / `status` / `toolCount` / `stream` / `intent`（标签），**严禁把任何敏感对话原文、提示词、
 *    完整 uid 或凭据当 span 属性外泄**。
 */

import type { Env } from '../env.js'
import {
  decryptCredential,
  encryptCredential,
  requireCredentialKey,
} from '../store/crypto.js'
import { APP_VERSION } from '../version.js'
import { sanitizeExternalHttpEndpoint } from './intent-routing.js'

export const DEFAULT_OTEL_SERVICE_NAME = 'free-llm-router'
export const DEFAULT_OTEL_HEADER_NAME = 'Authorization'
export const DEFAULT_OTEL_HEADER_PREFIX = 'Bearer '
export const DEFAULT_OTEL_TIMEOUT_MS = 3000

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g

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
  /** 仅返回是否已保存加密 Token，绝不回显明文。 */
  hasToken: boolean
  sampleRate: number
  timeoutMs: number
}

export interface OtelSpanInput {
  name?: string
  model: string
  provider: string
  /** 账号 uid（内部自动截断为前 8 位前缀，绝不外泄完整 uid）。 */
  uid?: string
  inputTokens?: number
  outputTokens?: number
  latencyMs: number
  status: number
  toolCount?: number
  stream?: boolean
  intent?: string
  /** 仅限短错误分类码/HTTP 摘要，严禁传入对话内容。 */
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

/** 截断 uid 至最多 8 位前缀，防止完整账号标识外泄到外部观测平台。 */
export function uidPrefixOf(uid: string | undefined): string {
  if (typeof uid !== 'string') return ''
  const trimmed = uid.trim()
  if (trimmed === '') return ''
  return trimmed.slice(0, 8)
}

function sanitizeHeaderName(raw: unknown, fallback = DEFAULT_OTEL_HEADER_NAME): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  return HEADER_NAME_RE.test(trimmed) ? trimmed : fallback
}

function sanitizeHeaderPrefix(raw: unknown, fallback = DEFAULT_OTEL_HEADER_PREFIX): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').slice(0, 32)
  return cleaned
}

function sanitizeServiceName(raw: unknown, fallback = DEFAULT_OTEL_SERVICE_NAME): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(CONTROL_CHAR_RE, '').trim().slice(0, 64)
  return cleaned === '' ? fallback : cleaned
}

/** 清洗 OTLP 存储配置（纯函数）。 */
export function sanitizeOtelConfig(raw: unknown, fallback?: OtelStoredConfig): OtelStoredConfig {
  const base = fallback ?? defaultOtelConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base }
  }
  const obj = raw as Record<string, unknown>
  const endpoint =
    'endpoint' in obj
      ? obj.endpoint === ''
        ? ''
        : sanitizeExternalHttpEndpoint(obj.endpoint)
      : base.endpoint
  const sampleRate =
    typeof obj.sampleRate === 'number' && Number.isFinite(obj.sampleRate)
      ? Math.min(1, Math.max(0, Math.round(obj.sampleRate * 1000) / 1000))
      : base.sampleRate
  const timeoutMs =
    typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs)
      ? Math.min(15_000, Math.max(500, Math.round(obj.timeoutMs)))
      : base.timeoutMs

  const next: OtelStoredConfig = {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    endpoint,
    serviceName: 'serviceName' in obj ? sanitizeServiceName(obj.serviceName, DEFAULT_OTEL_SERVICE_NAME) : base.serviceName,
    headerName: 'headerName' in obj ? sanitizeHeaderName(obj.headerName, DEFAULT_OTEL_HEADER_NAME) : base.headerName,
    headerPrefix: 'headerPrefix' in obj ? sanitizeHeaderPrefix(obj.headerPrefix, DEFAULT_OTEL_HEADER_PREFIX) : base.headerPrefix,
    sampleRate,
    timeoutMs,
    ...(typeof obj.tokenEncrypted === 'string' && obj.tokenEncrypted.trim() !== ''
      ? { tokenEncrypted: obj.tokenEncrypted.trim() }
      : typeof base.tokenEncrypted === 'string' && base.tokenEncrypted !== ''
        ? { tokenEncrypted: base.tokenEncrypted }
        : {}),
  }
  return next
}

/** 转为对外安全视图（绝不含明文或密文 Token）。 */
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
 * 未配置 `CREDENTIAL_KEY` 时拒绝落库（fail-closed）。
 */
export async function applyOtelConfigPatch(
  env: Env,
  patch: unknown,
  current: OtelStoredConfig,
): Promise<OtelStoredConfig> {
  if (patch === null) return defaultOtelConfig()
  const next = sanitizeOtelConfig(patch, current)
  if (patch !== null && typeof patch === 'object' && !Array.isArray(patch)) {
    const obj = patch as Record<string, unknown>
    if (obj.clearToken === true) {
      delete next.tokenEncrypted
    } else if (typeof obj.token === 'string' && obj.token.trim() !== '') {
      const secret = requireCredentialKey(env.CREDENTIAL_KEY)
      const cleanToken = obj.token.replace(CONTROL_CHAR_RE, '').trim()
      if (cleanToken !== '') {
        next.tokenEncrypted = await encryptCredential(secret, { token: cleanToken })
      }
    }
  }
  return next
}

// ── 短 TTL 内存配置缓存（与 decrypted token 解耦，关闭时零开销） ──

const OTEL_CONFIG_TTL_MS = 10_000
let otelConfigCache: { poolNs: unknown; at: number; value: OtelStoredConfig } | undefined

export function resetOtelConfigCache(): void {
  otelConfigCache = undefined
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

// ── 标准 OTLP/HTTP JSON (`v1/traces`) 载荷构造 ──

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

/**
 * 构造标准 OTLP/HTTP JSON `ExportTraceServiceRequest` 载荷（纯函数，严格仅元数据属性）。
 */
export function buildOtlpTracePayload(
  span: OtelSpanInput,
  config: Pick<OtelStoredConfig, 'serviceName'>,
  ids?: { traceId?: string; spanId?: string },
): Record<string, unknown> {
  const endMs = span.endTimeMs ?? Date.now()
  const latencyMs = Math.max(0, Math.trunc(Number.isFinite(span.latencyMs) ? span.latencyMs : 0))
  const startMs = span.startTimeMs ?? Math.max(0, endMs - latencyMs)
  const inputTokens = Math.max(0, Math.trunc(span.inputTokens ?? 0))
  const outputTokens = Math.max(0, Math.trunc(span.outputTokens ?? 0))
  const totalTokens = inputTokens + outputTokens
  const status = Number.isFinite(span.status) ? Math.trunc(span.status) : 0
  const toolCount = Math.max(0, Math.trunc(span.toolCount ?? 0))
  const isError = status >= 400 || status === 0

  const attributes: OtlpAttr[] = [
    strAttr('gen_ai.request.model', span.model.slice(0, 128)),
    strAttr('flr.model', span.model.slice(0, 128)),
    strAttr('gen_ai.system', span.provider.slice(0, 64)),
    strAttr('flr.provider', span.provider.slice(0, 64)),
    strAttr('flr.account.uid_prefix', uidPrefixOf(span.uid)),
    intAttr('gen_ai.usage.input_tokens', inputTokens),
    intAttr('gen_ai.usage.output_tokens', outputTokens),
    intAttr('flr.usage.total_tokens', totalTokens),
    intAttr('flr.latency_ms', latencyMs),
    intAttr('http.response.status_code', status),
    intAttr('flr.tool_count', toolCount),
    boolAttr('flr.stream', span.stream === true),
  ]

  if (typeof span.intent === 'string' && span.intent.trim() !== '') {
    attributes.push(strAttr('flr.intent', span.intent.trim().slice(0, 32)))
  }
  if (typeof span.errorType === 'string' && span.errorType.trim() !== '') {
    attributes.push(strAttr('flr.error.type', span.errorType.trim().slice(0, 64)))
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            strAttr('service.name', config.serviceName || DEFAULT_OTEL_SERVICE_NAME),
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
                name: span.name ?? 'chat.completions',
                kind: 2, // SPAN_KIND_SERVER
                startTimeUnixNano: msToUnixNanoString(startMs),
                endTimeUnixNano: msToUnixNanoString(endMs),
                attributes,
                status: {
                  code: isError ? 2 : 1, // STATUS_CODE_ERROR = 2, STATUS_CODE_OK = 1
                  ...(isError && span.errorType ? { message: span.errorType.slice(0, 64) } : {}),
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
): Promise<{ name: string; value: string } | undefined> {
  const headerName = sanitizeHeaderName(config.headerName)
  const prefix = sanitizeHeaderPrefix(config.headerPrefix)
  if (typeof plainTokenOverride === 'string' && plainTokenOverride.trim() !== '') {
    return { name: headerName, value: `${prefix}${plainTokenOverride.replace(CONTROL_CHAR_RE, '').trim()}` }
  }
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
  plainTokenOverride?: string,
): Promise<{ ok: boolean; status: number; latencyMs: number; error?: string }> {
  const t0 = Date.now()
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    }
    const authHeader = await resolveOtelAuthHeader(env, config, plainTokenOverride)
    if (authHeader !== undefined) {
      headers[authHeader.name] = authHeader.value
    }
    const res = await fetch(config.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.timeoutMs),
    })
    const latencyMs = Math.max(0, Date.now() - t0)
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200)
      return { ok: false, status: res.status, latencyMs, error: text || `HTTP ${res.status}` }
    }
    return { ok: true, status: res.status, latencyMs }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.max(0, Date.now() - t0),
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    }
  }
}

/**
 * 异步上报单条 OTLP Trace Span（经 `ctx.waitUntil` 托住，关闭时零开销）。
 */
export function emitOtelTrace(
  env: Env | undefined,
  span: OtelSpanInput,
  ctx?: ExecutionContext,
): void {
  if (env === undefined) return
  // 内存缓存命中且明确关闭时同步短路，避免无意义的 Promise 分配与 waitUntil 注册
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
    const payload = buildOtlpTracePayload(span, config)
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
}

/**
 * 一键测通 OTLP 端点（支持使用当前已存配置或临时覆盖参数进行验证）。
 */
export async function testOtelExport(
  env: Env,
  override?: {
    endpoint?: string
    serviceName?: string
    headerName?: string
    headerPrefix?: string
    token?: string
    timeoutMs?: number
  },
): Promise<OtelTestResult> {
  const stored = await readOtelConfig(env)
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
  const payload = buildOtlpTracePayload(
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
  const res = await sendOtlpPayload(env, merged, payload, override?.token)
  return {
    ...res,
    endpoint: merged.endpoint,
  }
}
