/**
 * 意图路由（Intent Routing）：零延迟启发式规则分类 + 可选轻量 OpenAI 兼容小模型分类。
 *
 * ## 核心纪律
 *
 * 1. **默认关闭（opt-in）**：`enabled: false` 时零额外开销，不拦截请求、不在 `/v1/models` 暴露；
 * 2. **纯 Web Standard**：仅使用标准 Web API，零平台专属运行时依赖，同时兼容 Cloudflare Workers 与 Node.js；
 * 3. **凭据加密**：可选分类小模型的 API Key 经 `CREDENTIAL_KEY` AES-GCM 加密存库，任何对外接口绝不回显明文或密文；
 * 4. **安全回落**：分类小模型超时、网络异常、非 2xx 或输出非法标签时，静默安全回落至 `default` 路由，绝不影响主请求链路；
 * 5. **隐私边界**：内存决策追踪环仅保留有界元数据（意图标签、目标模型、分类器类型、耗时、字符数与规则标签），绝不留存用户对话原文。
 */

import type { Env } from '../env.js'
import { modelAllowed } from '../store/apikeys.js'
import {
  decryptCredential,
  encryptCredential,
  requireCredentialKey,
} from '../store/crypto.js'
import { AGGREGATE_PROVIDER_ID } from './aggregate.js'
import { parseExpiringModelPrefix } from './unified-models.js'

export type IntentCategory = 'simple' | 'coding' | 'reasoning' | 'default'

export const INTENT_CATEGORIES: readonly IntentCategory[] = ['simple', 'coding', 'reasoning', 'default']
export const DEFAULT_INTENT_VIRTUAL_MODEL = 'intent/auto'
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 2500
export const MAX_INTENT_DECISIONS = 100

export interface IntentClassifierStoredConfig {
  enabled: boolean
  endpoint: string
  model: string
  timeoutMs: number
  /** AES-GCM 密文 JSON（由 `encryptCredential` 生成）；空或缺失表示未配置密钥。 */
  apiKeyEncrypted?: string
}

export interface IntentClassifierPublicConfig {
  enabled: boolean
  endpoint: string
  model: string
  timeoutMs: number
  /** 仅告知是否已配置密钥，绝不回显明文或密文。 */
  hasApiKey: boolean
}

export interface IntentRoutingStoredConfig {
  enabled: boolean
  virtualModel: string
  routes: Record<IntentCategory, string>
  classifier: IntentClassifierStoredConfig
}

export interface IntentRoutingPublicConfig {
  enabled: boolean
  virtualModel: string
  routes: Record<IntentCategory, string>
  classifier: IntentClassifierPublicConfig
}

export interface IntentDecisionRecord {
  id: string
  at: number
  virtualModel: string
  intent: IntentCategory
  targetModel: string
  classifier: 'heuristic' | 'llm' | 'fallback'
  latencyMs: number
  reason: string
  promptChars: number
}

export interface HeuristicIntentResult {
  intent: IntentCategory
  reason: string
  confidence: number
}

export interface ResolvedIntentRoute {
  intent: IntentCategory
  /** 实际路由目标模型（保留请求或规则中的 `expiring/` 或 `expiringonly/` 前缀）。 */
  targetModel: string
  /** 不含 `expiring/` / `expiringonly/` 修饰前缀的标准目标模型（供子密钥白名单核对）。 */
  canonicalTarget: string
  classifier: 'heuristic' | 'llm' | 'fallback'
  reason: string
  latencyMs: number
  decision: IntentDecisionRecord
}

const VIRTUAL_MODEL_RE = /^[a-z0-9][a-z0-9._:/-]{1,95}$/i
const UNSAFE_MODEL_RE = /[\x00-\x20\x7f<>"'`&\\]/
const RESERVED_VIRTUAL_MODELS = new Set([
  'auto',
  AGGREGATE_PROVIDER_ID,
  `${AGGREGATE_PROVIDER_ID}/auto`,
  'wb-search',
  'wb-fetch',
  'wb-search-fetch',
  'hunyuan-tts-2.5',
  'hunyuan-asr',
])

/** 默认关闭的空白配置。 */
export function defaultIntentRoutingConfig(): IntentRoutingStoredConfig {
  return {
    enabled: false,
    virtualModel: DEFAULT_INTENT_VIRTUAL_MODEL,
    routes: {
      simple: '',
      coding: '',
      reasoning: '',
      default: '',
    },
    classifier: {
      enabled: false,
      endpoint: '',
      model: '',
      timeoutMs: DEFAULT_CLASSIFIER_TIMEOUT_MS,
    },
  }
}

/** 校验外部 HTTP/HTTPS 端点（拒绝非 HTTP 协议与内嵌凭据）。 */
export function sanitizeExternalHttpEndpoint(raw: unknown): string {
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

function sanitizeVirtualModel(raw: unknown, fallback = DEFAULT_INTENT_VIRTUAL_MODEL): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (trimmed === '' || !VIRTUAL_MODEL_RE.test(trimmed)) return fallback
  const lower = trimmed.toLowerCase()
  if (RESERVED_VIRTUAL_MODELS.has(lower) || lower.startsWith('expiring/') || lower.startsWith('expiringonly/')) {
    return fallback
  }
  return trimmed
}

function sanitizeTargetModel(raw: unknown, virtualModelLower: string): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 160 || UNSAFE_MODEL_RE.test(trimmed)) return ''
  const { bareModel } = parseExpiringModelPrefix(trimmed)
  if (bareModel === '' || bareModel.toLowerCase() === virtualModelLower) return ''
  return trimmed
}

/**
 * 清洗持久化的意图路由配置（纯函数）。
 *
 * @param options.allowEncryptedKey 默认 `true`（供持久化存储读/写）；管理接口补丁传入 `false`
 *   以禁止外部请求直接篡改 `apiKeyEncrypted` 字段。
 */
export function sanitizeIntentRoutingConfig(
  raw: unknown,
  fallback?: IntentRoutingStoredConfig,
  options?: { allowEncryptedKey?: boolean },
): IntentRoutingStoredConfig {
  const allowEncryptedKey = options?.allowEncryptedKey !== false
  const base = fallback ?? defaultIntentRoutingConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...base,
      routes: { ...base.routes },
      classifier: { ...base.classifier },
    }
  }
  const obj = raw as Record<string, unknown>
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled
  const virtualModel =
    'virtualModel' in obj ? sanitizeVirtualModel(obj.virtualModel, DEFAULT_INTENT_VIRTUAL_MODEL) : base.virtualModel
  const vmLower = virtualModel.toLowerCase()

  const rawRoutes =
    obj.routes !== null && typeof obj.routes === 'object' && !Array.isArray(obj.routes)
      ? (obj.routes as Record<string, unknown>)
      : undefined
  const routes: Record<IntentCategory, string> = { ...base.routes }
  if (rawRoutes !== undefined) {
    for (const cat of INTENT_CATEGORIES) {
      if (cat in rawRoutes) {
        routes[cat] = sanitizeTargetModel(rawRoutes[cat], vmLower)
      }
    }
  }
  // 若 virtualModel 被改成既有路由目标之一，清理对应项防止自循环
  for (const cat of INTENT_CATEGORIES) {
    if (routes[cat] !== '') {
      const { bareModel } = parseExpiringModelPrefix(routes[cat])
      if (bareModel.toLowerCase() === vmLower) routes[cat] = ''
    }
  }

  const rawCls =
    obj.classifier !== null && typeof obj.classifier === 'object' && !Array.isArray(obj.classifier)
      ? (obj.classifier as Record<string, unknown>)
      : undefined
  const classifier: IntentClassifierStoredConfig = { ...base.classifier }
  if (rawCls !== undefined) {
    if (typeof rawCls.enabled === 'boolean') classifier.enabled = rawCls.enabled
    if ('endpoint' in rawCls) {
      classifier.endpoint = rawCls.endpoint === '' ? '' : sanitizeExternalHttpEndpoint(rawCls.endpoint)
    }
    if (typeof rawCls.model === 'string') {
      const m = rawCls.model.trim()
      classifier.model = m.length <= 160 && !UNSAFE_MODEL_RE.test(m) ? m : ''
    }
    if (typeof rawCls.timeoutMs === 'number' && Number.isFinite(rawCls.timeoutMs)) {
      classifier.timeoutMs = Math.min(15_000, Math.max(300, Math.round(rawCls.timeoutMs)))
    }
    if (allowEncryptedKey && typeof rawCls.apiKeyEncrypted === 'string' && rawCls.apiKeyEncrypted.trim() !== '') {
      classifier.apiKeyEncrypted = rawCls.apiKeyEncrypted.trim()
    }
  }

  return { enabled, virtualModel, routes, classifier }
}

/** 生成对外公开视图（严格剔除加密密文，绝不回显明文密钥）。 */
export function toPublicIntentRoutingConfig(stored: IntentRoutingStoredConfig): IntentRoutingPublicConfig {
  return {
    enabled: stored.enabled,
    virtualModel: stored.virtualModel,
    routes: { ...stored.routes },
    classifier: {
      enabled: stored.classifier.enabled,
      endpoint: stored.classifier.endpoint,
      model: stored.classifier.model,
      timeoutMs: stored.classifier.timeoutMs,
      hasApiKey: typeof stored.classifier.apiKeyEncrypted === 'string' && stored.classifier.apiKeyEncrypted.length > 0,
    },
  }
}

/**
 * 合并管理接口提交的补丁：对明文 `classifier.apiKey` 使用 AES-GCM 加密后入库。
 * 若未配置 `CREDENTIAL_KEY` 且提交了非空明文密钥，直接 fail-closed 抛错。
 */
export async function applyIntentRoutingPatch(
  env: Env,
  patch: unknown,
  current: IntentRoutingStoredConfig,
): Promise<IntentRoutingStoredConfig> {
  if (patch === null) return defaultIntentRoutingConfig()
  // 禁止管理接口直接覆盖密文字段，只允许通过明文 apiKey 加密或 clearApiKey 清除
  const next = sanitizeIntentRoutingConfig(patch, current, { allowEncryptedKey: false })
  if (patch !== null && typeof patch === 'object' && !Array.isArray(patch)) {
    const obj = patch as Record<string, unknown>
    const rawCls =
      obj.classifier !== null && typeof obj.classifier === 'object' && !Array.isArray(obj.classifier)
        ? (obj.classifier as Record<string, unknown>)
        : undefined
    if (rawCls !== undefined) {
      if (rawCls.clearApiKey === true) {
        delete next.classifier.apiKeyEncrypted
      } else if (typeof rawCls.apiKey === 'string' && rawCls.apiKey.trim() !== '') {
        const secret = requireCredentialKey(env.CREDENTIAL_KEY)
        next.classifier.apiKeyEncrypted = await encryptCredential(secret, { apiKey: rawCls.apiKey.trim() })
      }
    }
  }
  return next
}

// ── 短 TTL 内存缓存（按 `ACCOUNT_POOL` 隔离，避免多测夹具串读） ──

const INTENT_CONFIG_TTL_MS = 10_000
let intentConfigCache:
  | { poolNs: unknown; at: number; value: IntentRoutingStoredConfig }
  | undefined

export function resetIntentRoutingConfigCache(): void {
  intentConfigCache = undefined
}

export function setIntentRoutingConfigCache(
  env: Env,
  config: IntentRoutingStoredConfig,
  now = Date.now(),
): void {
  intentConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: config }
}

export async function readIntentRoutingConfig(
  env: Env,
  now = Date.now(),
): Promise<IntentRoutingStoredConfig> {
  if (
    intentConfigCache !== undefined &&
    intentConfigCache.poolNs === env.ACCOUNT_POOL &&
    now - intentConfigCache.at < INTENT_CONFIG_TTL_MS
  ) {
    return intentConfigCache.value
  }
  if (env.ACCOUNT_POOL === undefined) return defaultIntentRoutingConfig()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const cfg = await cnPool.getIntentRoutingConfig()
    intentConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: cfg }
    return cfg
  } catch {
    return defaultIntentRoutingConfig()
  }
}

// ── 有界内存最近决策追踪（严禁存对话原文） ──

const decisionRing: IntentDecisionRecord[] = []

export function recordIntentDecision(record: IntentDecisionRecord): void {
  decisionRing.push(record)
  if (decisionRing.length > MAX_INTENT_DECISIONS) {
    decisionRing.splice(0, decisionRing.length - MAX_INTENT_DECISIONS)
  }
}

export function listIntentDecisions(limit = 50): IntentDecisionRecord[] {
  const cap = Math.max(1, Math.min(MAX_INTENT_DECISIONS, Math.round(limit)))
  return decisionRing.slice(-cap).reverse()
}

export function clearIntentDecisions(): number {
  const n = decisionRing.length
  decisionRing.length = 0
  return n
}

// ── 判断是否命中触发虚拟模型 & 受限子密钥防越权校验 ──

export function matchesIntentVirtualModel(
  rawModel: unknown,
  config: IntentRoutingStoredConfig | undefined,
): boolean {
  if (typeof rawModel !== 'string' || config?.enabled !== true) return false
  const { bareModel } = parseExpiringModelPrefix(rawModel)
  if (bareModel === '') return false
  return bareModel.toLowerCase() === config.virtualModel.toLowerCase()
}

/**
 * 列出当前配置的全部去重规范目标模型（已剥除 `expiring/` / `expiringonly/` 前缀，
 * 供子密钥准入预检与 `/v1/models` 暴露判据使用）。
 */
export function configuredIntentTargets(config: IntentRoutingStoredConfig | undefined): string[] {
  if (config?.enabled !== true) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const cat of INTENT_CATEGORIES) {
    const raw = config.routes[cat]?.trim() ?? ''
    if (raw === '') continue
    const { bareModel } = parseExpiringModelPrefix(raw)
    if (bareModel === '') continue
    const lower = bareModel.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      out.push(bareModel)
    }
  }
  return out
}

/**
 * 判断受限子密钥白名单是否**显式**授权了意图路由虚拟模型本身（大小写不敏感精确匹配）。
 *
 * ⚠️ 不可复用 `modelAllowed(virtualModel, rules)`：后者会对含 `/` 的名称按后缀裸名匹配，
 * 会让仅授权了 `auto` 的子密钥误命中 `intent/auto` 并绕过最终目标模型的二次防越权校验。
 */
export function isIntentVirtualModelExplicitlyAllowed(
  virtualModel: string,
  rules: readonly string[],
): boolean {
  if (rules.length === 0) return true
  const target = virtualModel.trim().toLowerCase()
  if (target === '') return false
  return rules.some((r) => r.trim().toLowerCase() === target)
}

/**
 * 判定受限子密钥在入口预检（`/v1/models`、`subkeyModelDenied`、`/v1/messages/count_tokens`）
 * 是否有权访问当前意图路由虚拟模型：
 * - 显式授权了虚拟模型本身，或至少有一个已配置的路由目标模型在子密钥白名单内时放行预检；
 * - 实际路由解析出目标后，网关还会做二次校验确保不会越权落到未授权的目标模型。
 */
export function isSubkeyModelAllowedWithIntent(
  requestedModel: string,
  rules: readonly string[],
  config: IntentRoutingStoredConfig | undefined,
): boolean {
  if (rules.length === 0) return true
  if (!matchesIntentVirtualModel(requestedModel, config) || config === undefined) return false
  if (isIntentVirtualModelExplicitlyAllowed(config.virtualModel, rules)) return true
  const ruleList = [...rules]
  return configuredIntentTargets(config).some((t) => modelAllowed(t, ruleList))
}

// ── 文本抽取与零延迟启发式规则分类器 ──

function flattenMessageContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (item !== null && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
      parts.push((item as { text: string }).text)
    }
  }
  return parts.join('\n')
}

export function extractPromptSummaryForIntent(rawBody: unknown): {
  lastUserText: string
  toolCount: number
  messageCount: number
} {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { lastUserText: '', toolCount: 0, messageCount: 0 }
  }
  const obj = rawBody as Record<string, unknown>
  const tools = Array.isArray(obj.tools) ? obj.tools.length : 0
  const messages = Array.isArray(obj.messages) ? obj.messages : []
  let lastUserText = ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m !== null && typeof m === 'object' && (m as { role?: unknown }).role === 'user') {
      const text = flattenMessageContent((m as { content?: unknown }).content).trim()
      if (text !== '') {
        lastUserText = text
        break
      }
    }
  }
  return { lastUserText, toolCount: tools, messageCount: messages.length }
}

const CODING_FENCE_RE =
  /```[\w-]*[\s\S]*?```|```(?:ts|tsx|js|jsx|py|python|go|rust|rs|java|cpp|c|sh|bash|sql|json|yaml|html|css)\b/i
const CODING_SIGNAL_RE =
  /\b(?:function\s+\w+|class\s+\w+|async\s+function|SELECT\s+.+\s+FROM|diff\s+--git|kubectl|dockerfile|webpack|vitest|pytest|git\s+(?:diff|rebase|commit))\b|\b(?:const\s+\w+\s*=|import\s+[\w{*]|def\s+\w+\(|(?:TypeError|ReferenceError|SyntaxError):|Traceback\s+\()|(?:写一个|编写|实现|重构|调试|修复|排查).{0,12}(?:代码|函数|脚本|组件|接口|SQL|正则|单测|测试|bug|报错|异常)|(?:代码|函数|堆栈|报错|编译错误|单元测试|正则表达式|类型错误|语法错误)|[a-z0-9_/-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|cpp|sql|sh)\b/i
const REASONING_SIGNAL_RE =
  /(?:逐步推导|一步步分析|数学证明|严密证明|时间复杂度|空间复杂度|架构设计|系统设计|方案权衡|利弊对比|深度分析|根因分析|博弈|最优解|形式化|反证法|归纳法)|\b(?:step\s+by\s+step|prove\s+that|mathematical\s+proof|derive\s+the|time\s+complexity|architecture\s+design|trade-?offs?|root\s+cause|formal\s+verification|first\s+principles|theorem)\b/i
const SIMPLE_SIGNAL_RE =
  /^(?:你好|您好|嗨|早上好|晚安|谢谢|感谢|hi|hello|hey|ping|test|测试|在吗)[\s!！?？。,.]*$|^(?:翻译|润色|改写|总结|概括|解释一下|什么是|帮我翻译|translate|summarize|define|what\s+is)\b/i

/**
 * 零延迟启发式规则分类器（纯函数，不碰网络、不写日志）。
 */
export function classifyIntentHeuristic(rawBody: unknown): HeuristicIntentResult {
  const { lastUserText, toolCount } = extractPromptSummaryForIntent(rawBody)
  const trimmed = lastUserText.trim()

  if (toolCount > 0 && !SIMPLE_SIGNAL_RE.test(trimmed)) {
    // 携带工具链且非极简寒暄，优先归入 coding（Agent/代码工具调用场景）
    return { intent: 'coding', reason: 'tools_present', confidence: 0.85 }
  }

  if (trimmed === '') {
    return { intent: 'default', reason: 'empty_prompt', confidence: 0.5 }
  }

  if (CODING_FENCE_RE.test(trimmed)) {
    return { intent: 'coding', reason: 'code_fence', confidence: 0.95 }
  }

  const hasCoding = CODING_SIGNAL_RE.test(trimmed)
  const hasReasoning = REASONING_SIGNAL_RE.test(trimmed)

  if (hasCoding && !hasReasoning) {
    return { intent: 'coding', reason: 'coding_keywords', confidence: 0.88 }
  }
  if (hasReasoning && !hasCoding) {
    return { intent: 'reasoning', reason: 'reasoning_keywords', confidence: 0.86 }
  }
  if (hasCoding && hasReasoning) {
    // 代码架构/算法证明等复合场景：若明确强调证明/架构权衡走 reasoning，否则走 coding
    return /(?:证明|架构设计|方案权衡|trade-?offs?|theorem|architecture\s+design)/i.test(trimmed)
      ? { intent: 'reasoning', reason: 'architecture_or_proof', confidence: 0.8 }
      : { intent: 'coding', reason: 'coding_with_analysis', confidence: 0.8 }
  }

  if (SIMPLE_SIGNAL_RE.test(trimmed) && trimmed.length <= 240) {
    return { intent: 'simple', reason: 'simple_pattern', confidence: 0.85 }
  }

  if (trimmed.length >= 400) {
    return { intent: 'reasoning', reason: 'long_complex_prompt', confidence: 0.7 }
  }

  if (trimmed.length <= 100) {
    return { intent: 'simple', reason: 'short_query', confidence: 0.72 }
  }

  return { intent: 'default', reason: 'general_default', confidence: 0.6 }
}

// ── 可选轻量 OpenAI 兼容分类小模型 ──

function normalizeClassifierEndpoint(endpoint: string): string {
  const clean = endpoint.replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(clean)) return clean
  if (/\/v1$/i.test(clean)) return `${clean}/chat/completions`
  return clean
}

function parseClassifierLabel(text: string): IntentCategory | undefined {
  const lower = text.trim().toLowerCase()
  const exact = lower.match(/^(simple|coding|reasoning|default)$/)
  if (exact !== null) return exact[1] as IntentCategory
  const token = lower.match(/\b(simple|coding|reasoning|default)\b/)
  return token !== null ? (token[1] as IntentCategory) : undefined
}

async function classifyIntentWithLlm(
  promptText: string,
  config: IntentClassifierStoredConfig,
  env: Env,
  signal?: AbortSignal,
): Promise<{ ok: true; intent: IntentCategory } | { ok: false; reason: string }> {
  const url = normalizeClassifierEndpoint(config.endpoint)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (typeof config.apiKeyEncrypted === 'string' && config.apiKeyEncrypted !== '') {
    try {
      const secret = requireCredentialKey(env.CREDENTIAL_KEY)
      const decrypted = await decryptCredential<{ apiKey?: string }>(secret, config.apiKeyEncrypted)
      if (typeof decrypted?.apiKey === 'string' && decrypted.apiKey !== '') {
        headers.authorization = `Bearer ${decrypted.apiKey}`
      }
    } catch {
      return { ok: false, reason: 'classifier_key_decrypt_failed' }
    }
  }

  if (signal?.aborted) {
    return { ok: false, reason: 'classifier_timeout' }
  }

  const controller = new AbortController()
  let timedOut = false
  let timerId: ReturnType<typeof setTimeout> | undefined
  const onParentAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onParentAbort, { once: true })

  const snippet = promptText.slice(0, 800)
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true
      controller.abort()
      reject(new Error('classifier_timeout'))
    }, config.timeoutMs)
  })

  try {
    const res = await Promise.race([
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          temperature: 0,
          max_tokens: 16,
          stream: false,
          messages: [
            {
              role: 'system',
              content:
                'Classify the user prompt into exactly one label: simple, coding, reasoning, or default. Reply with only the single lowercase word.',
            },
            {
              role: 'user',
              content: snippet,
            },
          ],
        }),
        signal: controller.signal,
      }),
      timeoutPromise,
    ])
    if (!res.ok) {
      return { ok: false, reason: `classifier_http_${res.status}` }
    }
    const json = (await Promise.race([res.json(), timeoutPromise])) as {
      choices?: Array<{ message?: { content?: unknown } }>
    }
    const rawContent = json?.choices?.[0]?.message?.content
    const label = typeof rawContent === 'string' ? parseClassifierLabel(rawContent) : undefined
    if (label === undefined) {
      return { ok: false, reason: 'classifier_invalid_label' }
    }
    return { ok: true, intent: label }
  } catch (err) {
    if (timedOut) {
      return { ok: false, reason: 'classifier_timeout' }
    }
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|abort/i.test(err.message))
    return { ok: false, reason: isTimeout ? 'classifier_timeout' : 'classifier_network_error' }
  } finally {
    if (timerId !== undefined) clearTimeout(timerId)
    signal?.removeEventListener('abort', onParentAbort)
  }
}

/**
 * 解析意图路由目标并记录无敏感信息的内存追踪。
 * 未命中触发虚拟模型或配置关闭时返回 `undefined`。
 */
export async function resolveIntentRoute(input: {
  rawBody: unknown
  rawModel: string
  config: IntentRoutingStoredConfig
  env: Env
  signal?: AbortSignal
}): Promise<ResolvedIntentRoute | { error: string; status: number } | undefined> {
  const { rawBody, rawModel, config, env, signal } = input
  if (!matchesIntentVirtualModel(rawModel, config)) return undefined

  const startedAt = Date.now()
  const { prefix: reqPrefix } = parseExpiringModelPrefix(rawModel)
  const summary = extractPromptSummaryForIntent(rawBody)

  let intent: IntentCategory = 'default'
  let classifier: 'heuristic' | 'llm' | 'fallback' = 'heuristic'
  let reason = 'heuristic'

  const useLlm =
    config.classifier.enabled &&
    config.classifier.endpoint !== '' &&
    config.classifier.model !== '' &&
    summary.lastUserText !== ''

  if (useLlm) {
    const llmRes = await classifyIntentWithLlm(summary.lastUserText, config.classifier, env, signal)
    if (llmRes.ok) {
      intent = llmRes.intent
      classifier = 'llm'
      reason = `llm:${config.classifier.model}`
    } else {
      // 小模型超时或异常时安全回落 default，绝不阻塞主链路
      intent = 'default'
      classifier = 'fallback'
      reason = `${llmRes.reason}->default`
    }
  } else {
    const h = classifyIntentHeuristic(rawBody)
    intent = h.intent
    classifier = 'heuristic'
    reason = h.reason
  }

  let selectedTarget = config.routes[intent]?.trim() || config.routes.default?.trim() || ''
  if (selectedTarget === '') {
    // 若对应分类与 default 均为空，尝试寻找任意已配置目标；仍无则明确 503
    for (const cat of INTENT_CATEGORIES) {
      const candidate = config.routes[cat]?.trim() ?? ''
      if (candidate !== '') {
        selectedTarget = candidate
        reason = `${reason}->fallback_${cat}`
        break
      }
    }
  }

  if (selectedTarget === '') {
    return {
      status: 503,
      error: `意图路由「${config.virtualModel}」尚未配置目标模型（请先在配置页设置 default 或对应分类目标模型）`,
    }
  }

  const parsedTarget = parseExpiringModelPrefix(selectedTarget)
  const canonicalTarget = parsedTarget.bareModel
  if (canonicalTarget === '') {
    return {
      status: 503,
      error: `意图路由「${config.virtualModel}」的目标模型格式无效`,
    }
  }

  // 优先保留规则自身配置的临期前缀，其次保留客户端请求携带的临期前缀
  const effectivePrefix = parsedTarget.prefix !== '' ? parsedTarget.prefix : reqPrefix
  const targetModel = effectivePrefix !== '' ? `${effectivePrefix}${canonicalTarget}` : canonicalTarget

  const latencyMs = Math.max(0, Date.now() - startedAt)
  const decision: IntentDecisionRecord = {
    id: Math.random().toString(36).slice(2, 10),
    at: Date.now(),
    virtualModel: config.virtualModel,
    intent,
    targetModel,
    classifier,
    latencyMs,
    reason,
    promptChars: summary.lastUserText.length,
  }
  recordIntentDecision(decision)

  return {
    intent,
    targetModel,
    canonicalTarget,
    classifier,
    reason,
    latencyMs,
    decision,
  }
}
