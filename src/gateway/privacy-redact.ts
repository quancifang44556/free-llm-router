/**
 * 双向隐私脱敏引擎（Privacy Redaction / Masking）+ 可选语义推理模型增强。
 *
 * ## 统一网关处理链顺序约定（与 #4 中间件流水线、#6 意图路由协调一致）
 *
 * ```
 * ① 意图路由（外层路由阶段，failoverDepth === 0）
 *   → ② 请求侧改写 / 出站中间件（history-trim / param-override / system-prompt 等）
 *   → ③ 出站隐私脱敏（本模块 {@link prepareGatewayPrivacyStage}，进入具体上游载荷构造前；
 *         确保 `wrapContinuationStream` 续写仅携带占位符、绝不泄密，且保留原始 `rawBody` 供跨渠道容灾重判）
 *   → ④ 上游传输与自愈（`11-128` 抢救、`peekStreamForError`、`zero-output`、`6004`/`14003` 模型降级、`wrapContinuationStream` 续写）
 *   → ⑤ 入站隐私还原（本模块 `stage.restoreStream`，位于流式帧转换与续写之后、`streamResponse` 之前；
 *         思考段切换正文前主动 flush 思考残留缓冲，保证后续 #7 `ReasoningEchoStripper` 看到完整一致的还原文本）
 *   → ⑥ 响应观测 / 标签互转中间件（`think-tags` 互转 + `swap-detect` 单次响应后纯观测）
 *   → ⑦ `streamResponse`（最终输出 SSE 流或聚合非流式 JSON）
 * ```
 *
 * ## 设计定位（借鉴 `yetone/magpie` 思路，纯 Web Standard 双运行时兼容）
 *
 * 1. **确定性零依赖核心**（Cloudflare Workers / Node.js 通吃，不引入 `node:*`）：
 *    - 高置信密钥（PEM 私钥、常见 API Key / Token 前缀、JWT / Bearer、URL 内嵌密码、`.env`/JSON/YAML 敏感键值）；
 *    - 个人信息 PII（邮箱排除 RFC 2606 测试域与 `@2x.png` 等资源后缀、中国大陆手机号、GB 11643 校验位通过的大陆 18 位身份证、Luhn 校验银行卡、公网 IPv4）；
 *    - 自定义敏感词、自定义正则（防嵌套量词 ReDoS）与支持 `*` 通配的「从不脱敏」白名单；
 *    - 确定性占位符 `{{KIND_<8hex>}}`：经 {@link derivePlaceholderSalt} 由部署级 `CREDENTIAL_KEY` 派生混淆种子与不可逆世代标签 `keyEpoch`；
 *      - 未配置 `CREDENTIAL_KEY` 时：占位符确定性回落到公开默认种子（`keyEpoch = 'fallback'`），多轮对话依然稳定；但保存推理模型 `apiKey` 仍严格 Fail-Closed 拒绝明文落盘；
 *      - 轮换 `CREDENTIAL_KEY` 后：新请求立即生成全新占位符与新 `keyEpoch`，旧内存 Vault 严格按 `keyEpoch` 物理隔离绝不串号；旧密钥加密的推理 `apiKey` 解密失败时绝不静默退回关闭态，而是按 `onError`（默认 `fail_closed` 503 / `rules_only` 保留规则脱敏并告警）处理。
 * 2. **严格线性 O(N) 有界窗口流式还原**：
 *    - {@link StreamingPlaceholderRestorer} 仅在末尾保留最长 {@link MAX_PENDING_SUFFIX_LEN}（37 < {@link MAX_PLACEHOLDER_LEN} 38）字符的合法未闭合前缀，
 *      先切分再还原（杜绝原文末尾含 `{{` 导致二次占位符注入），纯字符扫描零正则回溯；
 *    - {@link wrapPrivacyRestoreSseStream} 采用游标式 O(N) 行切分与 UTF-8 流式解码器，跨任意字节/单字符/多字节中文 chunk 边界均精确还原；
 *    - `tool_calls[].function.arguments` 启用 JSON 字符串内容转义还原，原值含 `"` / `\` / `\n` 也不破坏工具参数 JSON；
 *    - `assistant` 历史扫描严格跳过 `thinking` / `reasoning_content` / `signature`，保护 Anthropic 思维链签名。
 * 3. **可选语义推理模型增强（默认关闭，不增加包体与基础内存）**：
 *    - 模式 A（`openai`）：本地/内网 Ollama / LM Studio / llama.cpp / vLLM OpenAI 兼容端点，抽取自然语言实体并回原文精准定位；
 *    - 模式 B（`sidecar`）：标准 HTTP PII 推理微服务（如 GLiNER / Presidio 轻包装 `POST /detect`）；
 *    - 内置按文本段落哈希的增量 LRU 缓存，只将新增文本送检；支持置信度阈值与 `fail_closed` / `rules_only` 故障策略。
 * 4. **安全红线**：
 *    - 默认关闭（opt-in），一键暂停保留全部配置；
 *    - 映射表与观测事件**绝不落盘**、**绝不输出真实敏感原值**；
 *    - 启用推理模型且设为 `fail_closed` 时，后端超时/报错或密钥解密失败均抛 {@link PrivacyRedactFailClosedError}（HTTP 503），绝不裸奔发送原文。
 */

// ─────────────────────────── 配置类型与默认值 ───────────────────────────

/** 命中敏感信息后的处置动作。 */
export type PrivacyRedactAction = 'mask' | 'warn' | 'block'

/** 按供应商维度的生效范围。 */
export type PrivacyProviderScope = 'all' | 'include' | 'exclude'

/** 可选语义推理后端形态。 */
export type PrivacyModelDetectorKind = 'openai' | 'sidecar'

/** 可选推理模型异常时的故障处置策略。 */
export type PrivacyModelOnError = 'fail_closed' | 'rules_only'

export interface PrivacyCustomRegex {
  /** 占位符类别标签（归一化为大写字母/数字/下划线，如 `INTERNAL_ID`）。 */
  label: string
  /** JavaScript 正则源串（不含首尾斜杠）。 */
  pattern: string
}

export interface PrivacyCategoriesConfig {
  /** 高置信密钥/凭据（PEM 私钥、API Key、JWT、Bearer、URL 密码、敏感键值赋值）。 */
  secrets: boolean
  /** 邮箱地址（自动排除测试域名与 `@2x.png` 等资源名）。 */
  email: boolean
  /** 中国大陆 11 位手机号。 */
  phone: boolean
  /** 中国大陆 18 位身份证号（GB 11643 校验位 + 合法日期）。 */
  idCard: boolean
  /** 银行卡号（13–19 位 + Luhn 校验）。 */
  bankCard: boolean
  /** 公网 IPv4 地址（排除私网/回环/保留段与版本号，默认关闭）。 */
  publicIp: boolean
}

export interface PrivacyModelDetectorBaseConfig {
  enabled: boolean
  kind: PrivacyModelDetectorKind
  baseUrl: string
  model: string
  /** 置信度阈值（0.1 ~ 1.0，默认 0.75）。 */
  minScore: number
  /** 单次推理超时毫秒数（500 ~ 30000，默认 4000）。 */
  timeoutMs: number
  /** 推理失败时的降级策略（默认严格 `fail_closed` 返回 503）。 */
  onError: PrivacyModelOnError
}

/** 持久化在存储层中的完整配置（含加密后的推理端点 API Key）。 */
export interface StoredPrivacyRedactConfig {
  enabled: boolean
  paused: boolean
  action: PrivacyRedactAction
  categories: PrivacyCategoriesConfig
  providerScope: PrivacyProviderScope
  providers: string[]
  customTerms: string[]
  customRegexes: PrivacyCustomRegex[]
  allowlist: string[]
  modelDetector: PrivacyModelDetectorBaseConfig & {
    /** AES-GCM 密文串（由 `encryptCredential` 生成）；绝不存明文。 */
    encryptedApiKey?: string
  }
}

/** 对管理面板/API 暴露的安全配置视图（绝不回显明文或密文 API Key）。 */
export interface PrivacyRedactPublicConfig {
  enabled: boolean
  paused: boolean
  action: PrivacyRedactAction
  categories: PrivacyCategoriesConfig
  providerScope: PrivacyProviderScope
  providers: string[]
  customTerms: string[]
  customRegexes: PrivacyCustomRegex[]
  allowlist: string[]
  modelDetector: PrivacyModelDetectorBaseConfig & {
    hasApiKey: boolean
  }
}

/** 管理接口写入时的载荷（可附带明文 `apiKey` 或 `clearApiKey`）。 */
export interface PrivacyRedactUpdateInput {
  enabled?: unknown
  paused?: unknown
  action?: unknown
  categories?: unknown
  providerScope?: unknown
  providers?: unknown
  customTerms?: unknown
  customRegexes?: unknown
  allowlist?: unknown
  modelDetector?: {
    enabled?: unknown
    kind?: unknown
    baseUrl?: unknown
    model?: unknown
    apiKey?: unknown
    clearApiKey?: unknown
    minScore?: unknown
    timeoutMs?: unknown
    onError?: unknown
  }
}

/** 运行时配置（已解密可选的推理模型 API Key，仅驻留内存）。 */
export interface RuntimePrivacyRedactConfig extends PrivacyRedactPublicConfig {
  /** 仅驻留内存的解密后 API Key，绝不打印或返回给客户端。 */
  modelApiKey?: string
  /**
   * 当持久化存储中存在加密的推理模型 `apiKey`，但当前 `CREDENTIAL_KEY` 未配置或已轮换导致解密失败时，
   * 记录可读错误摘要（绝不含密文或密钥）。
   *
   * 注意：不直接中断整个配置读取，避免把外层规则脱敏误回落为「关闭态」导致裸奔外泄；
   * 实际执行推理模型检测时将严格按 `modelDetector.onError`（默认 `fail_closed` 503 / `rules_only` 降级）处置。
   */
  modelApiKeyDecryptError?: string
}

/** 占位符混淆种子与密钥世代派生结果（不含原始 `CREDENTIAL_KEY` 明文）。 */
export interface PlaceholderSaltInfo {
  /** 经域分离派生的占位符混淆种子。 */
  readonly seed: string
  /** 不可逆密钥世代标识，用于隔离内存 Vault，轮换 `CREDENTIAL_KEY` 后立即变更。 */
  readonly keyEpoch: string
  /** 当前是否由非空 `CREDENTIAL_KEY` 派生（`false` 表示未配置时的确定性公开回落）。 */
  readonly keyConfigured: boolean
}

/** 命中项（仅在内存中流转，绝不写入持久日志）。 */
export interface PrivacySpanMatch {
  start: number
  end: number
  kind: string
  raw: string
  source: 'rule' | 'custom_term' | 'custom_regex' | 'model'
  score: number
  priority: number
}

/** 单次脱敏执行的脱敏占位符记录（对外预览时隐藏真实原值或做安全脱敏展示）。 */
export interface PrivacyMaskRecord {
  placeholder: string
  kind: string
  source: 'rule' | 'custom_term' | 'custom_regex' | 'model'
  score: number
  length: number
  /** 仅保留首尾极短预览（如 `sk-a…9z`），用于面板「试一试」可视化确认。 */
  preview: string
}

/** 单请求脱敏会话：保存本次请求涉及的双向映射，供流式/非流式还原使用。 */
export interface PrivacyRedactSession {
  readonly providerId: string
  readonly model: string
  readonly action: PrivacyRedactAction
  /** 本次请求所属的不可逆密钥世代标识（仅允许检索同世代内存 Vault，防止密钥轮换后跨代串号）。 */
  readonly keyEpoch: string
  /** 占位符 → 原值（仅内存，包含本轮产生的所有映射）。 */
  readonly placeholderToRaw: Map<string, string>
  /** 汇总后的命中明细（无原值明文）。 */
  readonly hits: PrivacyMaskRecord[]
  /** 本轮实际被替换/命中的次数。 */
  readonly hitCount: number
  /** 本轮是否调用了可选推理模型。 */
  readonly modelUsed: boolean
  /** 推理模型是否发生故障并降级到仅规则。 */
  readonly modelDegraded: boolean
  /** 降级错误说明（若发生降级）。 */
  readonly modelError?: string
}

/**
 * 网关单次请求双向隐私管线句柄（由 {@link prepareGatewayPrivacyStage} 统一构造）。
 *
 * 将出站脱敏与入站流还原收口到唯一挂载点，供 buddy 主路径与 `handleProviderChat` 共用。
 */
export interface PrivacyGatewayStage {
  /** 已完成出站脱敏并按需同步目标 `model` 名的请求体（绝不原地修改 `rawBody`）。 */
  readonly body: unknown
  /** 本轮脱敏会话（未激活、无命中且无历史占位符、或 `warn` 模式时为 `undefined`）。 */
  readonly session?: PrivacyRedactSession
  /**
   * 唯一确定的入站还原挂载点：包装上游流（位于流式帧转换与 `wrapContinuationStream` 之后、`streamResponse` 之前）。
   * 未进入 `mask` 会话时零开销直通返回原流。
   */
  restoreStream: (upstream: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>
}

/** 单条内存观测事件（零敏感原值）。 */
export interface PrivacyRedactEvent {
  id: string
  time: number
  provider: string
  model: string
  action: PrivacyRedactAction
  hitCount: number
  kinds: string[]
  modelUsed: boolean
  degraded?: boolean
  blocked?: boolean
}

/** 内存观测统计快照。 */
export interface PrivacyRedactStats {
  totalScanned: number
  totalMasked: number
  totalWarned: number
  totalBlocked: number
  totalRestoredPlaceholders: number
  totalFailClosed: number
  totalModelCalls: number
  totalModelCacheHits: number
  totalModelErrors: number
  byKind: Record<string, number>
  vaultSize: number
  recentEvents: PrivacyRedactEvent[]
}

/** 命中拦截模式（`action === 'block'`）时的受控错误。 */
export class PrivacyRedactBlockedError extends Error {
  readonly status = 422
  readonly code = 'privacy_redaction_blocked'
  readonly kinds: string[]
  readonly hitCount: number
  constructor(kinds: string[], hitCount: number) {
    super(
      `隐私脱敏拦截：检测到 ${hitCount} 处敏感信息（类型：${kinds.join('、')}），已按「拦截」策略拒绝发送给外部模型。`,
    )
    this.name = 'PrivacyRedactBlockedError'
    this.kinds = kinds
    this.hitCount = hitCount
  }
}

/** Fail-Closed 错误：隐私脱敏或推理模型异常时拒绝裸奔放行原文。 */
export class PrivacyRedactFailClosedError extends Error {
  readonly status = 503
  readonly code = 'privacy_redaction_unavailable'
  constructor(detail: string) {
    super(`隐私脱敏安全保护（Fail-Closed）：${detail}。为防止敏感信息明文泄露，本次请求已拦截。`)
    this.name = 'PrivacyRedactFailClosedError'
  }
}

/** 配置校验错误（返回 HTTP 400）。 */
export class PrivacyRedactConfigError extends Error {
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'PrivacyRedactConfigError'
  }
}

// ─────────────────────────── 常量与默认值 ───────────────────────────

export const MAX_CUSTOM_TERMS = 200
export const MAX_CUSTOM_REGEXES = 30
export const MAX_CUSTOM_REGEX_LENGTH = 200
export const MAX_ALLOWLIST_ENTRIES = 200
export const MAX_PROVIDER_LIST = 64

/** 合法占位符完整格式：`{{KIND_1a2b3c4d}}`。 */
const PLACEHOLDER_RE = /\{\{([A-Z][A-Z0-9_]{1,24}_[0-9a-f]{8})\}\}/g
const PLACEHOLDER_EXACT_RE = /^\{\{[A-Z][A-Z0-9_]{1,24}_[0-9a-f]{8}\}\}$/
/** 占位符最大长度：`{{` (2) + 25 + `_` (1) + 8 + `}}` (2) = 38。 */
export const MAX_PLACEHOLDER_LEN = 38
/** 流式还原状态机有界尾部暂留窗口最大长度（严格小于完整占位符上限：37 字符）。 */
export const MAX_PENDING_SUFFIX_LEN = MAX_PLACEHOLDER_LEN - 1
/** 未配置 `CREDENTIAL_KEY` 时的确定性公开回落种子（保障开发/无密钥部署多轮占位符一致）。 */
export const PRIVACY_FALLBACK_PLACEHOLDER_SEED = 'flr:privacy:fallback-seed:v1'
/** 未配置 `CREDENTIAL_KEY` 时的默认 Vault 隔离世代标识。 */
export const PRIVACY_FALLBACK_KEY_EPOCH = 'fallback'

/** 默认配置（完全关闭，不改变存量行为）。 */
export function defaultStoredPrivacyRedactConfig(): StoredPrivacyRedactConfig {
  return {
    enabled: false,
    paused: false,
    action: 'mask',
    categories: {
      secrets: true,
      email: true,
      phone: true,
      idCard: true,
      bankCard: true,
      publicIp: false,
    },
    providerScope: 'all',
    providers: [],
    customTerms: [],
    customRegexes: [],
    allowlist: [],
    modelDetector: {
      enabled: false,
      kind: 'openai',
      baseUrl: '',
      model: '',
      minScore: 0.75,
      timeoutMs: 4_000,
      onError: 'fail_closed',
    },
  }
}

/** 将持久化配置转为安全展示视图（剔除 `encryptedApiKey`，只暴露 `hasApiKey`）。 */
export function toPublicPrivacyRedactConfig(stored: StoredPrivacyRedactConfig): PrivacyRedactPublicConfig {
  return {
    enabled: stored.enabled,
    paused: stored.paused,
    action: stored.action,
    categories: { ...stored.categories },
    providerScope: stored.providerScope,
    providers: [...stored.providers],
    customTerms: [...stored.customTerms],
    customRegexes: stored.customRegexes.map((r) => ({ ...r })),
    allowlist: [...stored.allowlist],
    modelDetector: {
      enabled: stored.modelDetector.enabled,
      kind: stored.modelDetector.kind,
      baseUrl: stored.modelDetector.baseUrl,
      model: stored.modelDetector.model,
      minScore: stored.modelDetector.minScore,
      timeoutMs: stored.modelDetector.timeoutMs,
      onError: stored.modelDetector.onError,
      hasApiKey:
        typeof stored.modelDetector.encryptedApiKey === 'string' &&
        stored.modelDetector.encryptedApiKey.trim() !== '',
    },
  }
}

/** 归一化类别名（用于自定义正则与模型实体标签），长度限制 2..25。 */
export function normalizeKindLabel(raw: string, fallback = 'CUSTOM'): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 25)
  if (cleaned.length < 2 || !/^[A-Z]/.test(cleaned)) return fallback
  return cleaned
}

/** 简单 ReDoS 防护：拒绝明显的嵌套量词（如 `(a+)+`、`(\w*)*`、`(a|aa)+` 变体）。 */
function isUnsafeRegexPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_CUSTOM_REGEX_LENGTH) return true
  // 括号内含重复量词且括号外紧跟量词
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return true
  // 连续叠加量词（排除合法的非贪婪 `+?` / `*?`）
  if (/(?:\+\+|\*\*|\{\d+,\}\s*[+*])/.test(pattern)) return true
  return false
}

/** 校验并归一化 HTTP(S) 端点 URL。 */
function normalizeHttpBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new PrivacyRedactConfigError('推理模型端点 URL 格式非法，必须是完整的 http:// 或 https:// 地址')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PrivacyRedactConfigError('推理模型端点仅支持 http:// 或 https:// 协议')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new PrivacyRedactConfigError('请不要把鉴权凭据写在 URL 里，请使用下方的 API Key 输入框加密保存')
  }
  return trimmed.replace(/\/+$/, '')
}

function normalizeStringList(raw: unknown, maxItems: number, minLen = 1, maxLen = 200): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const t = item.trim()
    if (t.length < minLen || t.length > maxLen) continue
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (out.length >= maxItems) break
  }
  return out
}

/** 从任意历史/不完整存储对象归一化出完整的持久化配置（绝不抛错）。 */
export function normalizeStoredPrivacyRedactConfig(raw: unknown): StoredPrivacyRedactConfig {
  const def = defaultStoredPrivacyRedactConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return def
  const o = raw as Record<string, unknown>
  const catsRaw =
    o.categories !== null && typeof o.categories === 'object' && !Array.isArray(o.categories)
      ? (o.categories as Record<string, unknown>)
      : {}
  const mdRaw =
    o.modelDetector !== null && typeof o.modelDetector === 'object' && !Array.isArray(o.modelDetector)
      ? (o.modelDetector as Record<string, unknown>)
      : {}

  const action: PrivacyRedactAction =
    o.action === 'mask' || o.action === 'warn' || o.action === 'block' ? o.action : def.action
  const providerScope: PrivacyProviderScope =
    o.providerScope === 'all' || o.providerScope === 'include' || o.providerScope === 'exclude'
      ? o.providerScope
      : def.providerScope
  const kind: PrivacyModelDetectorKind =
    mdRaw.kind === 'openai' || mdRaw.kind === 'sidecar' ? mdRaw.kind : def.modelDetector.kind
  const onError: PrivacyModelOnError =
    mdRaw.onError === 'fail_closed' || mdRaw.onError === 'rules_only' ? mdRaw.onError : def.modelDetector.onError

  const customRegexes: PrivacyCustomRegex[] = []
  if (Array.isArray(o.customRegexes)) {
    for (const item of o.customRegexes) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const r = item as Record<string, unknown>
      if (typeof r.pattern !== 'string' || isUnsafeRegexPattern(r.pattern)) continue
      try {
        // 验证正则可编译
        new RegExp(r.pattern, 'g')
      } catch {
        continue
      }
      customRegexes.push({
        label: normalizeKindLabel(typeof r.label === 'string' ? r.label : 'CUSTOM'),
        pattern: r.pattern,
      })
      if (customRegexes.length >= MAX_CUSTOM_REGEXES) break
    }
  }

  let baseUrl = ''
  if (typeof mdRaw.baseUrl === 'string' && mdRaw.baseUrl.trim() !== '') {
    try {
      baseUrl = normalizeHttpBaseUrl(mdRaw.baseUrl)
    } catch {
      baseUrl = ''
    }
  }

  const minScore =
    typeof mdRaw.minScore === 'number' && Number.isFinite(mdRaw.minScore)
      ? Math.min(1, Math.max(0.1, mdRaw.minScore))
      : def.modelDetector.minScore
  const timeoutMs =
    typeof mdRaw.timeoutMs === 'number' && Number.isFinite(mdRaw.timeoutMs)
      ? Math.min(30_000, Math.max(500, Math.round(mdRaw.timeoutMs)))
      : def.modelDetector.timeoutMs

  return {
    enabled: o.enabled === true,
    paused: o.paused === true,
    action,
    categories: {
      secrets: catsRaw.secrets !== false,
      email: catsRaw.email !== false,
      phone: catsRaw.phone !== false,
      idCard: catsRaw.idCard !== false,
      bankCard: catsRaw.bankCard !== false,
      publicIp: catsRaw.publicIp === true,
    },
    providerScope,
    providers: normalizeStringList(o.providers, MAX_PROVIDER_LIST, 1, 64).map((p) => p.toLowerCase()),
    customTerms: normalizeStringList(o.customTerms, MAX_CUSTOM_TERMS, 2, 160),
    customRegexes,
    allowlist: normalizeStringList(o.allowlist, MAX_ALLOWLIST_ENTRIES, 1, 160),
    modelDetector: {
      enabled: mdRaw.enabled === true,
      kind,
      baseUrl,
      model: typeof mdRaw.model === 'string' ? mdRaw.model.trim().slice(0, 128) : '',
      minScore,
      timeoutMs,
      onError,
      ...(typeof mdRaw.encryptedApiKey === 'string' && mdRaw.encryptedApiKey.trim() !== ''
        ? { encryptedApiKey: mdRaw.encryptedApiKey }
        : {}),
    },
  }
}

/**
 * 校验并合并管理接口写入的配置补丁（严格校验正则、URL、推理模型必填项）。
 *
 * `encryptApiKey` 由调用方（如 `AccountPoolDO`）传入，避免本模块直接绑定存储实现。
 */
export async function mergeAndValidatePrivacyRedactConfig(
  current: StoredPrivacyRedactConfig,
  patch: PrivacyRedactUpdateInput,
  encryptApiKey: (plain: string) => Promise<string>,
): Promise<StoredPrivacyRedactConfig> {
  const next: StoredPrivacyRedactConfig = {
    ...current,
    categories: { ...current.categories },
    providers: [...current.providers],
    customTerms: [...current.customTerms],
    customRegexes: current.customRegexes.map((r) => ({ ...r })),
    allowlist: [...current.allowlist],
    modelDetector: { ...current.modelDetector },
  }

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new PrivacyRedactConfigError('enabled 必须是布尔值')
    next.enabled = patch.enabled
  }
  if (patch.paused !== undefined) {
    if (typeof patch.paused !== 'boolean') throw new PrivacyRedactConfigError('paused 必须是布尔值')
    next.paused = patch.paused
  }
  if (patch.action !== undefined) {
    if (patch.action !== 'mask' && patch.action !== 'warn' && patch.action !== 'block') {
      throw new PrivacyRedactConfigError('action 只能是 mask、warn 或 block')
    }
    next.action = patch.action
  }
  if (patch.providerScope !== undefined) {
    if (patch.providerScope !== 'all' && patch.providerScope !== 'include' && patch.providerScope !== 'exclude') {
      throw new PrivacyRedactConfigError('providerScope 只能是 all、include 或 exclude')
    }
    next.providerScope = patch.providerScope
  }
  if (patch.providers !== undefined) {
    if (!Array.isArray(patch.providers)) throw new PrivacyRedactConfigError('providers 必须是数组')
    next.providers = normalizeStringList(patch.providers, MAX_PROVIDER_LIST, 1, 64).map((p) => p.toLowerCase())
  }
  if (patch.categories !== undefined) {
    if (patch.categories === null || typeof patch.categories !== 'object' || Array.isArray(patch.categories)) {
      throw new PrivacyRedactConfigError('categories 必须是对象')
    }
    const c = patch.categories as Record<string, unknown>
    for (const key of ['secrets', 'email', 'phone', 'idCard', 'bankCard', 'publicIp'] as const) {
      if (c[key] !== undefined) {
        if (typeof c[key] !== 'boolean') throw new PrivacyRedactConfigError(`categories.${key} 必须是布尔值`)
        next.categories[key] = c[key]
      }
    }
  }
  if (patch.customTerms !== undefined) {
    if (!Array.isArray(patch.customTerms)) throw new PrivacyRedactConfigError('customTerms 必须是数组')
    next.customTerms = normalizeStringList(patch.customTerms, MAX_CUSTOM_TERMS, 2, 160)
  }
  if (patch.allowlist !== undefined) {
    if (!Array.isArray(patch.allowlist)) throw new PrivacyRedactConfigError('allowlist 必须是数组')
    next.allowlist = normalizeStringList(patch.allowlist, MAX_ALLOWLIST_ENTRIES, 1, 160)
  }
  if (patch.customRegexes !== undefined) {
    if (!Array.isArray(patch.customRegexes)) throw new PrivacyRedactConfigError('customRegexes 必须是数组')
    const validated: PrivacyCustomRegex[] = []
    for (let i = 0; i < patch.customRegexes.length; i += 1) {
      const item = patch.customRegexes[i]
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new PrivacyRedactConfigError(`customRegexes[${i}] 必须是对象`)
      }
      const r = item as Record<string, unknown>
      const pattern = typeof r.pattern === 'string' ? r.pattern.trim() : ''
      if (pattern === '') continue
      if (isUnsafeRegexPattern(pattern)) {
        throw new PrivacyRedactConfigError(
          `自定义正则 #${i + 1} 过长或包含潜在回溯风险（嵌套量词），请简化表达式`,
        )
      }
      try {
        new RegExp(pattern, 'g')
      } catch (err) {
        throw new PrivacyRedactConfigError(
          `自定义正则 #${i + 1} 语法无效：${err instanceof Error ? err.message : String(err)}`,
        )
      }
      validated.push({
        label: normalizeKindLabel(typeof r.label === 'string' ? r.label : 'CUSTOM'),
        pattern,
      })
      if (validated.length >= MAX_CUSTOM_REGEXES) break
    }
    next.customRegexes = validated
  }

  if (patch.modelDetector !== undefined) {
    if (
      patch.modelDetector === null ||
      typeof patch.modelDetector !== 'object' ||
      Array.isArray(patch.modelDetector)
    ) {
      throw new PrivacyRedactConfigError('modelDetector 必须是对象')
    }
    const md = patch.modelDetector
    if (md.enabled !== undefined) {
      if (typeof md.enabled !== 'boolean') throw new PrivacyRedactConfigError('modelDetector.enabled 必须是布尔值')
      next.modelDetector.enabled = md.enabled
    }
    if (md.kind !== undefined) {
      if (md.kind !== 'openai' && md.kind !== 'sidecar') {
        throw new PrivacyRedactConfigError('modelDetector.kind 只能是 openai 或 sidecar')
      }
      next.modelDetector.kind = md.kind
    }
    if (md.baseUrl !== undefined) {
      next.modelDetector.baseUrl = normalizeHttpBaseUrl(md.baseUrl)
    }
    if (md.model !== undefined) {
      if (typeof md.model !== 'string') throw new PrivacyRedactConfigError('modelDetector.model 必须是字符串')
      next.modelDetector.model = md.model.trim().slice(0, 128)
    }
    if (md.minScore !== undefined) {
      if (typeof md.minScore !== 'number' || !Number.isFinite(md.minScore) || md.minScore < 0.1 || md.minScore > 1) {
        throw new PrivacyRedactConfigError('modelDetector.minScore 必须在 0.1 到 1.0 之间')
      }
      next.modelDetector.minScore = Math.round(md.minScore * 100) / 100
    }
    if (md.timeoutMs !== undefined) {
      if (
        typeof md.timeoutMs !== 'number' ||
        !Number.isFinite(md.timeoutMs) ||
        md.timeoutMs < 500 ||
        md.timeoutMs > 30_000
      ) {
        throw new PrivacyRedactConfigError('modelDetector.timeoutMs 必须在 500 到 30000 毫秒之间')
      }
      next.modelDetector.timeoutMs = Math.round(md.timeoutMs)
    }
    if (md.onError !== undefined) {
      if (md.onError !== 'fail_closed' && md.onError !== 'rules_only') {
        throw new PrivacyRedactConfigError('modelDetector.onError 只能是 fail_closed 或 rules_only')
      }
      next.modelDetector.onError = md.onError
    }
    if (md.clearApiKey === true) {
      delete next.modelDetector.encryptedApiKey
    } else if (typeof md.apiKey === 'string') {
      const trimmedKey = md.apiKey.trim()
      if (trimmedKey === '') {
        delete next.modelDetector.encryptedApiKey
      } else {
        next.modelDetector.encryptedApiKey = await encryptApiKey(trimmedKey)
      }
    }
  }

  // 开启语义推理模型时的必要完整性检查
  if (next.modelDetector.enabled) {
    if (next.modelDetector.baseUrl === '') {
      throw new PrivacyRedactConfigError('已启用语义推理模型，必须填写推理端点地址（Base URL）')
    }
    if (next.modelDetector.kind === 'openai' && next.modelDetector.model === '') {
      throw new PrivacyRedactConfigError('OpenAI 兼容模式必须填写模型名称（例如 qwen2.5:3b）')
    }
  }

  return next
}

// ─────────────────────────── 进程内缓存、Vault 与观测统计 ───────────────────────────

/** 进程内有界 LRU（防长跑内存膨胀）。 */
class BoundedLru<K, V> {
  private readonly map = new Map<K, { value: V; expiresAt: number }>()
  constructor(
    private readonly maxSize: number,
    private readonly ttlMs: number,
  ) {}

  get(key: K, now = Date.now()): V | undefined {
    const entry = this.map.get(key)
    if (entry === undefined) return undefined
    if (now >= entry.expiresAt) {
      this.map.delete(key)
      return undefined
    }
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: K, value: V, now = Date.now()): void {
    this.map.delete(key)
    if (this.map.size >= this.maxSize) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    this.map.set(key, { value, expiresAt: now + this.ttlMs })
  }

  get size(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }
}

/** 占位符 → 原值进程内内存 Vault（2 小时 TTL，上限 4096 条，绝不落盘）。 */
const memoryVault = new BoundedLru<string, string>(4096, 2 * 60 * 60 * 1000)

/** 增量语义模型检测结果缓存（30 分钟 TTL，上限 2048 条，存原文片段提取词而非整段消息）。 */
interface CachedModelSpan {
  start: number
  end: number
  kind: string
  score: number
}
const modelDetectCache = new BoundedLru<string, CachedModelSpan[]>(2048, 30 * 60 * 1000)

/** 还原位置指纹缓存（Putback 上下文保护，仅存哈希，不存明文）。 */
const putbackDigestLru = new BoundedLru<string, string>(2048, 2 * 60 * 60 * 1000)

/** 内存观测统计（仅汇总计数与无明文摘要，重启自动归零）。 */
const MAX_RECENT_EVENTS = 30
interface MutablePrivacyStats {
  totalScanned: number
  totalMasked: number
  totalWarned: number
  totalBlocked: number
  totalRestoredPlaceholders: number
  totalFailClosed: number
  totalModelCalls: number
  totalModelCacheHits: number
  totalModelErrors: number
  byKind: Record<string, number>
  recentEvents: PrivacyRedactEvent[]
}

const runtimeStats: MutablePrivacyStats = {
  totalScanned: 0,
  totalMasked: 0,
  totalWarned: 0,
  totalBlocked: 0,
  totalRestoredPlaceholders: 0,
  totalFailClosed: 0,
  totalModelCalls: 0,
  totalModelCacheHits: 0,
  totalModelErrors: 0,
  byKind: {},
  recentEvents: [],
}

/** 读取当前进程内存观测统计快照。 */
export function getPrivacyRedactStats(): PrivacyRedactStats {
  return {
    totalScanned: runtimeStats.totalScanned,
    totalMasked: runtimeStats.totalMasked,
    totalWarned: runtimeStats.totalWarned,
    totalBlocked: runtimeStats.totalBlocked,
    totalRestoredPlaceholders: runtimeStats.totalRestoredPlaceholders,
    totalFailClosed: runtimeStats.totalFailClosed,
    totalModelCalls: runtimeStats.totalModelCalls,
    totalModelCacheHits: runtimeStats.totalModelCacheHits,
    totalModelErrors: runtimeStats.totalModelErrors,
    byKind: { ...runtimeStats.byKind },
    vaultSize: memoryVault.size,
    recentEvents: runtimeStats.recentEvents.map((e) => ({ ...e, kinds: [...e.kinds] })),
  }
}

/** 清空内存观测统计（保留或按需清空 Vault）。 */
export function clearPrivacyRedactStats(clearVault = false): void {
  runtimeStats.totalScanned = 0
  runtimeStats.totalMasked = 0
  runtimeStats.totalWarned = 0
  runtimeStats.totalBlocked = 0
  runtimeStats.totalRestoredPlaceholders = 0
  runtimeStats.totalFailClosed = 0
  runtimeStats.totalModelCalls = 0
  runtimeStats.totalModelCacheHits = 0
  runtimeStats.totalModelErrors = 0
  runtimeStats.byKind = {}
  runtimeStats.recentEvents = []
  if (clearVault) {
    memoryVault.clear()
    modelDetectCache.clear()
    putbackDigestLru.clear()
  }
}

/** 单测用：彻底重置所有内存状态（含 Vault、模型缓存与统计）。 */
export function resetPrivacyRedactRuntimeForTest(): void {
  clearPrivacyRedactStats(true)
  configRuntimeCache = undefined
}

function pushPrivacyEvent(event: Omit<PrivacyRedactEvent, 'id' | 'time'>): void {
  runtimeStats.recentEvents.unshift({
    id: Math.random().toString(36).slice(2, 10),
    time: Date.now(),
    ...event,
  })
  if (runtimeStats.recentEvents.length > MAX_RECENT_EVENTS) {
    runtimeStats.recentEvents.length = MAX_RECENT_EVENTS
  }
}

// ─────────────────────────── 配置短 TTL 缓存（供网关热路径复用） ───────────────────────────

const PRIVACY_CONFIG_TTL_MS = 10_000
let configRuntimeCache:
  | { poolNs: unknown; keyEpoch: string; at: number; value: RuntimePrivacyRedactConfig }
  | undefined

/** 保存配置后立即失效热路径配置缓存与推理模型增量检测缓存（确保修改白名单/规则后立即生效）。 */
export function resetPrivacyRedactConfigCache(): void {
  configRuntimeCache = undefined
  modelDetectCache.clear()
}

/**
 * 读取网关侧隐私脱敏运行时配置（带 10 秒短 TTL 缓存，且绑定 `keyEpoch` 世代）。
 *
 * 当 `CREDENTIAL_KEY` 发生轮换时，`keyEpoch` 变化会自动失效旧缓存并重新向 DO 加载最新解密状态。
 */
export async function readRuntimePrivacyRedactConfig(
  poolNs: unknown,
  loader: () => Promise<RuntimePrivacyRedactConfig>,
  now = Date.now(),
  keyEpoch = PRIVACY_FALLBACK_KEY_EPOCH,
): Promise<RuntimePrivacyRedactConfig> {
  if (
    configRuntimeCache !== undefined &&
    configRuntimeCache.poolNs === poolNs &&
    configRuntimeCache.keyEpoch === keyEpoch &&
    now - configRuntimeCache.at < PRIVACY_CONFIG_TTL_MS
  ) {
    return configRuntimeCache.value
  }
  const value = await loader()
  configRuntimeCache = { poolNs, keyEpoch, at: now, value }
  return value
}

/** 判断当前配置是否应对某个具体供应商激活。 */
export function isPrivacyRedactActiveForProvider(
  config: Pick<PrivacyRedactPublicConfig, 'enabled' | 'paused' | 'providerScope' | 'providers'>,
  providerId: string,
): boolean {
  if (!config.enabled || config.paused) return false
  const pid = providerId.trim().toLowerCase()
  if (config.providerScope === 'all') return true
  const list = new Set(config.providers.map((p) => p.trim().toLowerCase()))
  if (config.providerScope === 'include') return list.has(pid)
  if (config.providerScope === 'exclude') return !list.has(pid)
  return true
}

// ─────────────────────────── 哈希、占位符与白名单工具 ───────────────────────────

/** 纯同步稳定 32 位哈希（8 位小写 hex），配合部署级混淆种子防止低熵字段彩虹表碰撞。 */
function stableHash8(text: string, salt = ''): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  const combined = salt === '' ? text : `${salt}\u0000${text}`
  for (let i = 0; i < combined.length; i += 1) {
    const code = combined.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193) >>> 0
    h2 ^= code + ((i & 0xff) << 7)
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0
  }
  const mixed = (h1 ^ (h2 >>> 1) ^ Math.imul(h2, 0x27d4eb2d)) >>> 0
  return mixed.toString(16).padStart(8, '0')
}

/**
 * 从部署级 `CREDENTIAL_KEY` 派生占位符混淆种子与不可逆 Vault 世代标识。
 *
 * 语义约定：
 * 1. 配置了非空 `CREDENTIAL_KEY`：经域分离派生独立 `seed` 与不可逆 `keyEpoch`（绝不留存原始密钥明文）；
 * 2. 未配置或全空白：确定性回落到 {@link PRIVACY_FALLBACK_PLACEHOLDER_SEED} 与 {@link PRIVACY_FALLBACK_KEY_EPOCH}，
 *    确保本地/无密钥测试部署的多轮对话仍能产生稳定占位符（但推理模型 API Key 保存仍严格要求 `CREDENTIAL_KEY`）；
 * 3. 轮换 `CREDENTIAL_KEY`：`seed` 与 `keyEpoch` 同步切换，新请求生成全新占位符，且旧内存 Vault 按世代隔离绝不串号。
 */
export function derivePlaceholderSalt(credentialKey?: string): PlaceholderSaltInfo {
  const normalized = typeof credentialKey === 'string' ? credentialKey.trim() : ''
  if (normalized === '') {
    return {
      seed: PRIVACY_FALLBACK_PLACEHOLDER_SEED,
      keyEpoch: PRIVACY_FALLBACK_KEY_EPOCH,
      keyConfigured: false,
    }
  }
  const seedA = stableHash8(normalized, 'flr:privacy:seed:a:v1')
  const seedB = stableHash8(normalized, 'flr:privacy:seed:b:v1')
  const epochTag = stableHash8(normalized, 'flr:privacy:epoch:v1')
  return {
    seed: `${seedA}:${seedB}`,
    keyEpoch: `k:${epochTag}`,
    keyConfigured: true,
  }
}

/** 构造按密钥世代隔离的内存 Vault 键（防轮换后跨代串号）。 */
function makeVaultKey(keyEpoch: string, placeholder: string): string {
  return `${keyEpoch}\u0000${placeholder}`
}

/** 为原文生成确定性占位符：`{{KIND_<8hex>}}`。 */
export function makeDeterministicPlaceholder(kind: string, raw: string, salt = ''): string {
  const safeKind = normalizeKindLabel(kind, 'SECRET')
  const { seed } = derivePlaceholderSalt(salt)
  return `{{${safeKind}_${stableHash8(`${safeKind}\u0000${raw}`, seed)}}}`
}

/** 生成用于 UI「试一试」的安全预览（仅保留极短首尾，短值全掩码）。 */
export function safePreviewValue(raw: string): string {
  const singleLine = raw.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= 6) return '***'
  if (singleLine.length <= 12) return `${singleLine.slice(0, 2)}…${singleLine.slice(-2)}`
  return `${singleLine.slice(0, 4)}…${singleLine.slice(-3)}`
}

/** 通配符 `*` 匹配（大小写不敏感，用于「从不脱敏」白名单）。 */
function wildcardMatches(value: string, pattern: string): boolean {
  const v = value.trim().toLowerCase()
  const p = pattern.trim().toLowerCase()
  if (p === '') return false
  if (p === '*') return true
  if (!p.includes('*')) return v === p
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`).test(v)
}

function isAllowlisted(raw: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return false
  for (const pat of allowlist) {
    if (wildcardMatches(raw, pat)) return true
  }
  return false
}

// ─────────────────────────── 精确确定性校验算法（身份证 / 银行卡 / IP / 邮箱） ───────────────────────────

/** RFC 2606 保留测试域与常见非隐私资源扩展名。 */
const EXAMPLE_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'example.edu',
  'localhost',
  'test.com',
])
const NON_EMAIL_ASSET_TLDS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'ico',
  'css',
  'js',
  'ts',
  'tsx',
  'jsx',
  'json',
  'md',
  'txt',
  'pdf',
  'mp4',
  'mp3',
  'wasm',
  'map',
])

function isLikelyRealEmail(email: string): boolean {
  const at = email.lastIndexOf('@')
  if (at <= 0) return false
  const domain = email.slice(at + 1).toLowerCase()
  if (EXAMPLE_EMAIL_DOMAINS.has(domain)) return false
  if (domain.endsWith('.example') || domain.endsWith('.test') || domain.endsWith('.invalid') || domain.endsWith('.local')) {
    return false
  }
  const dot = domain.lastIndexOf('.')
  if (dot <= 0) return false
  const tld = domain.slice(dot + 1)
  if (NON_EMAIL_ASSET_TLDS.has(tld)) return false
  return true
}

/** GB 11643-1999 中国大陆 18 位公民身份号码严格校验。 */
const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const
const CN_ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'] as const

export function isValidChineseIdCard(value: string): boolean {
  if (!/^[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]$/.test(value)) {
    return false
  }
  const year = Number.parseInt(value.slice(6, 10), 10)
  const month = Number.parseInt(value.slice(10, 12), 10)
  const day = Number.parseInt(value.slice(12, 14), 10)
  const d = new Date(Date.UTC(year, month - 1, day))
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return false
  }
  let sum = 0
  for (let i = 0; i < 17; i += 1) {
    sum += Number.parseInt(value[i]!, 10) * CN_ID_WEIGHTS[i]!
  }
  const expected = CN_ID_CHECK[sum % 11]
  return value[17]!.toUpperCase() === expected
}

/** 银行卡号 Luhn 算法校验 + 反误报特征过滤。 */
export function isValidBankCard(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, '')
  if (digits.length < 13 || digits.length > 19) return false
  if (!/^\d+$/.test(digits)) return false
  // 主流发卡组织首段（3=Amex/JCB/Diners, 4=Visa, 5=MasterCard, 6=银联/Discover）
  const first = digits[0]!
  if (first !== '3' && first !== '4' && first !== '5' && first !== '6') return false
  // 排除全同数字（如 4444444444444444）
  if (/^(\d)\1+$/.test(digits)) return false
  let sum = 0
  let doubleIt = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number.parseInt(digits[i]!, 10)
    if (doubleIt) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    doubleIt = !doubleIt
  }
  return sum % 10 === 0
}

/** 判断 IPv4 是否属于公网路由地址（排除私网、回环、CGNAT、链路本地、组播与保留段）。 */
export function isPublicIpv4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((p) => Number.parseInt(p, 10))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false // RFC 6598 CGNAT
  if (a === 169 && b === 254) return false // Link-local
  if (a === 172 && b >= 16 && b <= 31) return false // RFC 1918
  if (a === 192 && b === 168) return false // RFC 1918
  if (a === 192 && b === 0 && octets[2] === 2) return false // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false // Benchmark
  if (a === 198 && b === 51 && octets[2] === 100) return false // TEST-NET-2
  if (a === 203 && b === 0 && octets[2] === 113) return false // TEST-NET-3
  if (a >= 224) return false // Multicast / Reserved
  return true
}

/** 明显占位/示例值黑名单（避免把文档示例里的 `your_api_key` 当真密钥）。 */
const PLACEHOLDER_VALUE_RE =
  /^(?:(?:your|my|example|sample|dummy|test|fake|insert|replace)[_-].+|changeme|placeholder|redacted|secret_here|\*+|x{4,}|0{6,}|true|false|null|undefined|none|empty|nil|\$\{[^}]+\}|\$[A-Z_][A-Z0-9_]*|process\.env\.[A-Za-z0-9_]+|os\.environ.*)$/i

function isTrivialPlaceholderValue(val: string): boolean {
  const t = val.trim()
  if (t.length < 6) return true
  if (PLACEHOLDER_EXACT_RE.test(t)) return true
  if (PLACEHOLDER_VALUE_RE.test(t)) return true
  if (/^[<\[{].*[>\]}]$/.test(t) && !t.startsWith('-----BEGIN')) return true
  return false
}

/** 语义模型实体的轻量防误报（不限制 6 字符长度，以正常支持 2–4 字中文人名）。 */
function isTrivialModelEntity(val: string): boolean {
  const t = val.trim()
  if (t.length < 2) return true
  if (PLACEHOLDER_EXACT_RE.test(t)) return true
  if (PLACEHOLDER_VALUE_RE.test(t)) return true
  return false
}

// ─────────────────────────── 确定性规则检测器 ───────────────────────────

interface RegexRule {
  kind: string
  regex: RegExp
  priority: number
  /** 当正则通过捕获组只替换值部分（而非整个匹配）时指定捕获组索引（1-based）。 */
  captureGroup?: number
  validate?: (value: string, fullText: string, start: number, end: number) => boolean
}

const SECRET_RULES: RegexRule[] = [
  // PEM 私钥块（最高优先）
  {
    kind: 'PRIVATE_KEY',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]{16,}?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    priority: 100,
  },
  // 高置信厂商前缀 API Key / Token
  {
    kind: 'API_KEY',
    regex: /\b(?:sk-(?:ant|proj|live|test|svcacct)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{24,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g,
    priority: 95,
  },
  // JWT（三段 base64url）
  {
    kind: 'JWT',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    priority: 92,
  },
  // Bearer Token（只替换 token 本体，保留 `Bearer `）
  {
    kind: 'BEARER_TOKEN',
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})\b/gi,
    priority: 90,
    captureGroup: 1,
    validate: (val) => !isTrivialPlaceholderValue(val),
  },
  // URL 内嵌密码（如 postgres://user:pass@host、https://u:p@host，仅替换密码段）
  {
    kind: 'URL_SECRET',
    regex: /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|ftp|sftp|socks5h?):\/\/[^/\s:@]*:([^/\s@]{4,})@[^\s/]+/gi,
    priority: 90,
    captureGroup: 1,
    validate: (val) => !isTrivialPlaceholderValue(val),
  },
  // .env / JSON / YAML / 配置赋值中的敏感键（仅替换值部分，保留键名与引号结构）
  {
    kind: 'SECRET',
    regex: /(?:["']?(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db[_-]?password|database[_-]?password|redis[_-]?password|passwd|password|credential[_-]?key|master[_-]?key|signing[_-]?secret)["']?\s*[:=]\s*["']?)([^\s"',;}\])`]{8,})/gi,
    priority: 80,
    captureGroup: 1,
    validate: (val) => !isTrivialPlaceholderValue(val),
  },
]

const PII_EMAIL_RULE: RegexRule = {
  kind: 'EMAIL',
  regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,12}(?![A-Za-z0-9._%+-])/g,
  priority: 75,
  validate: (val) => isLikelyRealEmail(val),
}

const PII_PHONE_RULE: RegexRule = {
  kind: 'PHONE',
  regex: /(?<![0-9A-Za-z_])(?:\+?86[-\s]?)?1[3-9]\d{9}(?![0-9A-Za-z_])/g,
  priority: 74,
}

const PII_ID_CARD_RULE: RegexRule = {
  kind: 'ID_CARD',
  regex: /(?<![0-9A-Za-z_])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?![0-9A-Za-z_])/g,
  priority: 78,
  validate: (val) => isValidChineseIdCard(val),
}

const PII_BANK_CARD_RULE: RegexRule = {
  kind: 'BANK_CARD',
  regex: /(?<![0-9A-Za-z_.-])(?:[3-6]\d{3}(?:[\s-]?\d{4}){2,3}(?:[\s-]?\d{1,3})?)(?![0-9A-Za-z_.-])/g,
  priority: 76,
  validate: (val) => isValidBankCard(val),
}

const PII_PUBLIC_IP_RULE: RegexRule = {
  kind: 'IP_ADDR',
  regex: /(?<![0-9A-Za-z_.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![0-9A-Za-z_.])/g,
  priority: 70,
  validate: (val, fullText, start) => {
    if (!isPublicIpv4(val)) return false
    // 排除紧挨版本号前缀如 `v1.2.3.4` / `version 1.2.3.4`
    const before = fullText.slice(Math.max(0, start - 10), start)
    if (/(?:version\s*[:=]?\s*|v)$/i.test(before)) return false
    return true
  },
}

/** 收集单段文本中的所有确定性规则命中（不含模型推理）。 */
export function detectRuleSpans(
  text: string,
  config: Pick<PrivacyRedactPublicConfig, 'categories' | 'customTerms' | 'customRegexes' | 'allowlist'>,
): PrivacySpanMatch[] {
  if (text === '') return []
  const matches: PrivacySpanMatch[] = []

  const runRule = (rule: RegexRule, source: 'rule' | 'custom_regex'): void => {
    const baseFlags = rule.regex.flags.replace(/g|d/g, '')
    const flags = `${baseFlags}gd`
    const re = new RegExp(rule.regex.source, flags)
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[0] === '') {
        re.lastIndex += 1
        continue
      }
      let raw = m[0]
      let start = m.index
      let end = start + raw.length
      if (rule.captureGroup !== undefined) {
        const groupVal = m[rule.captureGroup]
        const groupRange = m.indices?.[rule.captureGroup]
        if (groupVal === undefined || groupVal === '' || groupRange === undefined) continue
        raw = groupVal
        start = groupRange[0]
        end = groupRange[1]
      }
      if (PLACEHOLDER_EXACT_RE.test(raw)) continue
      if (isAllowlisted(raw, config.allowlist)) continue
      if (rule.validate !== undefined && !rule.validate(raw, text, start, end)) continue
      matches.push({ start, end, kind: rule.kind, raw, source, score: 1, priority: rule.priority })
    }
  }

  // ① 自定义字面量敏感词（按长度降序优先匹配长词）
  if (config.customTerms.length > 0) {
    const sortedTerms = [...config.customTerms].sort((a, b) => b.length - a.length)
    for (const term of sortedTerms) {
      if (term.length < 2 || PLACEHOLDER_EXACT_RE.test(term)) continue
      if (isAllowlisted(term, config.allowlist)) continue
      let pos = text.indexOf(term)
      while (pos >= 0) {
        matches.push({
          start: pos,
          end: pos + term.length,
          kind: 'CUSTOM',
          raw: term,
          source: 'custom_term',
          score: 1,
          priority: 110,
        })
        pos = text.indexOf(term, pos + term.length)
      }
    }
  }

  // ② 自定义正则
  for (const cr of config.customRegexes) {
    if (isUnsafeRegexPattern(cr.pattern)) continue
    try {
      const re = new RegExp(cr.pattern, 'g')
      runRule({ kind: normalizeKindLabel(cr.label, 'CUSTOM'), regex: re, priority: 105 }, 'custom_regex')
    } catch {
      // 忽略非法正则
    }
  }

  // ③ 高置信机密规则
  if (config.categories.secrets) {
    for (const rule of SECRET_RULES) runRule(rule, 'rule')
  }

  // ④ 个人信息 PII 规则（分项开关）
  if (config.categories.email) runRule(PII_EMAIL_RULE, 'rule')
  if (config.categories.idCard) runRule(PII_ID_CARD_RULE, 'rule')
  if (config.categories.bankCard) runRule(PII_BANK_CARD_RULE, 'rule')
  if (config.categories.phone) runRule(PII_PHONE_RULE, 'rule')
  if (config.categories.publicIp) runRule(PII_PUBLIC_IP_RULE, 'rule')

  return matches
}

/** 区间去重与重叠消歧：优先保留高优先级、其次更长区间，输出按 `start` 严格升序的不重叠区间。 */
export function resolveNonOverlappingSpans(spans: PrivacySpanMatch[]): PrivacySpanMatch[] {
  if (spans.length <= 1) return spans
  // 排除落在已有占位符内部的片段
  const sorted = [...spans].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start
    if (b.priority !== a.priority) return b.priority - a.priority
    return (b.end - b.start) - (a.end - a.start)
  })
  const kept: PrivacySpanMatch[] = []
  for (const cur of sorted) {
    if (cur.end <= cur.start) continue
    const last = kept[kept.length - 1]
    if (last === undefined || cur.start >= last.end) {
      kept.push(cur)
      continue
    }
    // 重叠：若当前优先级严格更高（或同优先但明显更长），替换前一个
    if (
      cur.priority > last.priority ||
      (cur.priority === last.priority && cur.end - cur.start > last.end - last.start)
    ) {
      kept[kept.length - 1] = cur
    }
  }
  return kept
}

// ─────────────────────────── 可选语义推理模型后端 ───────────────────────────

const OPENAI_ENTITY_SYSTEM_PROMPT = [
  'You are a strict PII and secret extraction engine.',
  'Given an input text, extract ONLY genuine sensitive personal information (real person names, physical street addresses, organizations when sensitive, phone/ID numbers, unlabelled passwords/credentials) that actually appear verbatim in the text.',
  'Do NOT extract placeholders like {{...}}, programming identifiers, variable names, generic roles, or example values.',
  'Respond with strict JSON only: {"entities":[{"text":"exact substring","type":"PERSON|ADDRESS|ORG|SECRET|FINANCIAL|ID","score":0.95}]}',
  'If nothing sensitive is found, respond with {"entities":[]}.',
].join(' ')

function buildOpenAiDetectorUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '')
  if (clean.endsWith('/chat/completions')) return clean
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`
  return `${clean}/v1/chat/completions`
}

function buildSidecarDetectorUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '')
  if (clean.endsWith('/detect')) return clean
  return `${clean}/detect`
}

function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  return fence !== null ? fence[1]!.trim() : trimmed
}

/** 定位推理模型抽取出的实体原文在原始文本中的所有出现区间。 */
function locateExtractedEntities(
  text: string,
  entities: Array<{ text?: unknown; type?: unknown; label?: unknown; score?: unknown }>,
  minScore: number,
  allowlist: string[],
): CachedModelSpan[] {
  const out: CachedModelSpan[] = []
  const seen = new Set<string>()
  for (const ent of entities) {
    if (typeof ent.text !== 'string') continue
    const raw = ent.text.trim()
    if (raw.length < 2 || raw.length > 200) continue
    if (isTrivialModelEntity(raw)) continue
    if (isAllowlisted(raw, allowlist)) continue
    const score = typeof ent.score === 'number' && Number.isFinite(ent.score) ? ent.score : 0.85
    if (score < minScore) continue
    const kind = normalizeKindLabel(
      typeof ent.type === 'string' ? ent.type : typeof ent.label === 'string' ? ent.label : 'PII',
      'PII',
    )
    let pos = text.indexOf(raw)
    while (pos >= 0) {
      const end = pos + raw.length
      const dedup = `${pos}:${end}:${kind}`
      if (!seen.has(dedup)) {
        seen.add(dedup)
        out.push({ start: pos, end, kind, score })
      }
      pos = text.indexOf(raw, end)
    }
  }
  return out
}

/** 调用 OpenAI 兼容小模型（Ollama / LM Studio / llama.cpp / vLLM）抽取单段文本的语义实体。 */
async function callOpenAiEntityDetector(
  text: string,
  detector: RuntimePrivacyRedactConfig['modelDetector'],
  apiKey: string | undefined,
  allowlist: string[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<CachedModelSpan[]> {
  const url = buildOpenAiDetectorUrl(detector.baseUrl)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (apiKey !== undefined && apiKey !== '') {
    headers.authorization = `Bearer ${apiKey}`
  }

  const makeSignal = (): AbortSignal => {
    const timeout = AbortSignal.timeout(detector.timeoutMs)
    return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
  }

  const send = async (withResponseFormat: boolean): Promise<Response> => {
    const body: Record<string, unknown> = {
      model: detector.model,
      temperature: 0,
      stream: false,
      messages: [
        { role: 'system', content: OPENAI_ENTITY_SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
    }
    if (withResponseFormat) {
      body.response_format = { type: 'json_object' }
    }
    return await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: makeSignal(),
    })
  }

  let res = await send(true)
  // 兼容不支持 response_format 的旧版 llama.cpp / Ollama 端点
  if (res.status === 400 || res.status === 422) {
    res = await send(false)
  }
  if (!res.ok) {
    const snippet = (await res.text().catch(() => '')).slice(0, 160)
    throw new Error(`OpenAI 推理端点返回 HTTP ${res.status}${snippet === '' ? '' : `：${snippet}`}`)
  }
  const payload = (await res.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>
  }
  const content = payload.choices?.[0]?.message?.content
  if (typeof content !== 'string' || content.trim() === '') return []
  const cleaned = stripJsonCodeFence(content)
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    // 若模型输出了前后说明文字，尝试截取首个 JSON 对象
    const firstBrace = cleaned.indexOf('{')
    const lastBrace = cleaned.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1))
    } else {
      throw new Error('推理模型未返回合法 JSON 实体列表')
    }
  }
  const entities =
    parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).entities)
      ? ((parsed as Record<string, unknown>).entities as Array<Record<string, unknown>>)
      : Array.isArray(parsed)
        ? (parsed as Array<Record<string, unknown>>)
        : []
  return locateExtractedEntities(text, entities, detector.minScore, allowlist)
}

/** 调用标准 PII HTTP Sidecar（如 GLiNER / Presidio 微服务 `POST /detect`）。 */
async function callSidecarEntityDetector(
  texts: string[],
  detector: RuntimePrivacyRedactConfig['modelDetector'],
  apiKey: string | undefined,
  allowlist: string[],
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<CachedModelSpan[][]> {
  const url = buildSidecarDetectorUrl(detector.baseUrl)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  }
  if (apiKey !== undefined && apiKey !== '') {
    headers.authorization = `Bearer ${apiKey}`
  }
  const timeout = AbortSignal.timeout(detector.timeoutMs)
  const combinedSignal = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout

  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ texts, threshold: detector.minScore }),
    signal: combinedSignal,
  })
  if (!res.ok) {
    const snippet = (await res.text().catch(() => '')).slice(0, 160)
    throw new Error(`PII Sidecar 返回 HTTP ${res.status}${snippet === '' ? '' : `：${snippet}`}`)
  }
  const payload = (await res.json()) as {
    results?: unknown
  }
  if (!Array.isArray(payload.results) || payload.results.length !== texts.length) {
    throw new Error('PII Sidecar 响应格式无效：缺少与输入等长的 results 数组')
  }
  return payload.results.map((itemList, idx) => {
    const text = texts[idx]!
    if (!Array.isArray(itemList)) return []
    const spans: CachedModelSpan[] = []
    for (const rawItem of itemList) {
      if (rawItem === null || typeof rawItem !== 'object') continue
      const r = rawItem as Record<string, unknown>
      const start = typeof r.start === 'number' ? Math.trunc(r.start) : -1
      const end = typeof r.end === 'number' ? Math.trunc(r.end) : -1
      const score = typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : 1
      if (start < 0 || end <= start || end > text.length) continue
      if (score < detector.minScore) continue
      const substr = text.slice(start, end)
      if (PLACEHOLDER_EXACT_RE.test(substr) || isAllowlisted(substr, allowlist)) continue
      const kind = normalizeKindLabel(
        typeof r.label === 'string' ? r.label : typeof r.type === 'string' ? r.type : 'PII',
        'PII',
      )
      spans.push({ start, end, kind, score })
    }
    return spans
  })
}

/** 批量执行可选语义模型检测（内置按文本段落哈希的增量 LRU 缓存，只推理新增文本）。 */
async function detectModelSpansBatch(
  texts: string[],
  config: RuntimePrivacyRedactConfig,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; recordStats?: boolean } = {},
): Promise<{
  spansByIndex: PrivacySpanMatch[][]
  used: boolean
  degraded: boolean
  error?: string
}> {
  const empty = texts.map(() => [] as PrivacySpanMatch[])
  if (!config.modelDetector.enabled || config.modelDetector.baseUrl === '') {
    return { spansByIndex: empty, used: false, degraded: false }
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const recordStats = options.recordStats !== false
  const md = config.modelDetector

  // 若持久化了加密推理 API Key，但因未配置或已轮换 CREDENTIAL_KEY 导致无法解密，
  // 严格按 onError 处理：默认 fail_closed 抛 503 拒发原文；rules_only 降级并保留规则脱敏。
  if (typeof config.modelApiKeyDecryptError === 'string' && config.modelApiKeyDecryptError !== '') {
    const msg = config.modelApiKeyDecryptError
    if (recordStats) runtimeStats.totalModelErrors += 1
    if (md.onError === 'fail_closed') {
      if (recordStats) runtimeStats.totalFailClosed += 1
      throw new PrivacyRedactFailClosedError(msg)
    }
    console.warn(`[privacy-redact] 推理模型 API Key 解密失败，按 rules_only 降级为仅规则脱敏：${msg}`)
    return { spansByIndex: empty, used: true, degraded: true, error: msg }
  }

  // 将白名单有序摘要纳入缓存键，确保 allowlist 变化时绝不命中旧模型缓存而漏检
  const allowlistKey =
    config.allowlist.length === 0
      ? ''
      : stableHash8([...config.allowlist].map((p) => p.trim().toLowerCase()).sort().join('\u0000'))
  const cachePrefix = `${md.kind}|${md.baseUrl}|${md.model}|${md.minScore}|${allowlistKey}`

  const spansByIndex: PrivacySpanMatch[][] = texts.map(() => [])
  const pendingIndexes: number[] = []
  const pendingTexts: string[] = []
  const pendingCacheKeys: string[] = []

  const toMatches = (text: string, cached: CachedModelSpan[]): PrivacySpanMatch[] =>
    cached
      .filter((c) => c.start >= 0 && c.end > c.start && c.end <= text.length)
      .map((c) => ({
        start: c.start,
        end: c.end,
        kind: c.kind,
        raw: text.slice(c.start, c.end),
        source: 'model' as const,
        score: c.score,
        priority: 65,
      }))

  for (let i = 0; i < texts.length; i += 1) {
    const t = texts[i]!
    // 过短文本或纯空白无需送模型
    if (t.trim().length < 4) continue
    const key = `${cachePrefix}|${stableHash8(t)}:${t.length}`
    const hit = modelDetectCache.get(key)
    if (hit !== undefined) {
      if (recordStats) runtimeStats.totalModelCacheHits += 1
      spansByIndex[i] = toMatches(t, hit)
      continue
    }
    pendingIndexes.push(i)
    pendingTexts.push(t)
    pendingCacheKeys.push(key)
  }

  if (pendingTexts.length === 0) {
    return { spansByIndex, used: texts.some((t) => t.trim().length >= 4), degraded: false }
  }

  if (recordStats) runtimeStats.totalModelCalls += 1

  try {
    if (md.kind === 'sidecar') {
      const batchRes = await callSidecarEntityDetector(
        pendingTexts,
        md,
        config.modelApiKey,
        config.allowlist,
        fetchImpl,
        options.signal,
      )
      for (let j = 0; j < pendingIndexes.length; j += 1) {
        const idx = pendingIndexes[j]!
        const list = batchRes[j] ?? []
        modelDetectCache.set(pendingCacheKeys[j]!, list)
        spansByIndex[idx] = toMatches(pendingTexts[j]!, list)
      }
    } else {
      // OpenAI 兼容模式：控制并发（≤ 3）避免同时打满本地小模型或 Workers 6 连接上限
      const CONCURRENCY = 3
      for (let start = 0; start < pendingIndexes.length; start += CONCURRENCY) {
        const slice = pendingIndexes.slice(start, start + CONCURRENCY)
        const results = await Promise.all(
          slice.map((_, offset) =>
            callOpenAiEntityDetector(
              pendingTexts[start + offset]!,
              md,
              config.modelApiKey,
              config.allowlist,
              fetchImpl,
              options.signal,
            ),
          ),
        )
        for (let offset = 0; offset < slice.length; offset += 1) {
          const idx = slice[offset]!
          const list = results[offset] ?? []
          modelDetectCache.set(pendingCacheKeys[start + offset]!, list)
          spansByIndex[idx] = toMatches(pendingTexts[start + offset]!, list)
        }
      }
    }
    return { spansByIndex, used: true, degraded: false }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (recordStats) runtimeStats.totalModelErrors += 1
    if (md.onError === 'fail_closed') {
      if (recordStats) runtimeStats.totalFailClosed += 1
      throw new PrivacyRedactFailClosedError(`语义推理模型不可用（${msg}）`)
    }
    console.warn(`[privacy-redact] 语义推理模型异常，按 rules_only 降级为仅规则脱敏：${msg}`)
    return { spansByIndex, used: true, degraded: true, error: msg }
  }
}

// ─────────────────────────── 文本与请求体脱敏 ───────────────────────────

/** 对单段文本执行合并后的区间替换，并按需登记到会话映射与同世代内存 Vault。 */
function applySpansToText(
  text: string,
  spans: PrivacySpanMatch[],
  salt: string,
  sessionMap: Map<string, string>,
  hits: PrivacyMaskRecord[],
  mutateText: boolean,
  vaultEpoch?: string,
): string {
  const cleanSpans = resolveNonOverlappingSpans(spans)
  if (cleanSpans.length === 0) return text
  let out = ''
  let cursor = 0
  for (const sp of cleanSpans) {
    const placeholder = makeDeterministicPlaceholder(sp.kind, sp.raw, salt)
    sessionMap.set(placeholder, sp.raw)
    // 仅在实际执行 mask 改写且显式提供世代标识时写入内存 Vault（warn/block/预览不留存敏感原文）
    if (mutateText && vaultEpoch !== undefined) {
      memoryVault.set(makeVaultKey(vaultEpoch, placeholder), sp.raw)
    }
    hits.push({
      placeholder,
      kind: sp.kind,
      source: sp.source,
      score: sp.score,
      length: sp.raw.length,
      preview: safePreviewValue(sp.raw),
    })
    if (mutateText) {
      out += text.slice(cursor, sp.start) + placeholder
      cursor = sp.end
    }
  }
  return mutateText ? out + text.slice(cursor) : text
}

/** 对独立文本执行一次脱敏预览（用于面板「试一试」与单测，不修改全局观测计数）。 */
export async function redactSingleText(
  text: string,
  config: RuntimePrivacyRedactConfig,
  options: {
    salt?: string
    useModel?: boolean
    fetchImpl?: typeof fetch
    signal?: AbortSignal
  } = {},
): Promise<{
  redactedText: string
  restoredText: string
  hits: PrivacyMaskRecord[]
  placeholderToRaw: Map<string, string>
  modelUsed: boolean
  modelDegraded: boolean
  modelError?: string
}> {
  const salt = options.salt ?? ''
  const ruleSpans = detectRuleSpans(text, config)
  let modelSpans: PrivacySpanMatch[] = []
  let modelUsed = false
  let modelDegraded = false
  let modelError: string | undefined

  if (options.useModel !== false && config.modelDetector.enabled) {
    const batch = await detectModelSpansBatch([text], config, {
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      recordStats: false,
    })
    modelSpans = batch.spansByIndex[0] ?? []
    modelUsed = batch.used
    modelDegraded = batch.degraded
    modelError = batch.error
  }

  const placeholderToRaw = new Map<string, string>()
  const hits: PrivacyMaskRecord[] = []
  const redactedText = applySpansToText(
    text,
    [...ruleSpans, ...modelSpans],
    salt,
    placeholderToRaw,
    hits,
    true,
  )
  const restoredText = restorePlaceholdersInText(redactedText, (ph) => placeholderToRaw.get(ph))
  return {
    redactedText,
    restoredText,
    hits,
    placeholderToRaw,
    modelUsed,
    modelDegraded,
    ...(modelError !== undefined ? { modelError } : {}),
  }
}

/** 收集 OpenAI Chat 请求体 `messages[]` 中需要扫描的可变文本槽位（绝不修改 `thinking` / `reasoning_content` / `signature`）。 */
interface TextSlot {
  text: string
  apply: (next: string) => void
}

function cloneAndCollectChatTextSlots(rawBody: unknown): {
  clonedBody: unknown
  slots: TextSlot[]
} {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { clonedBody: rawBody, slots: [] }
  }
  const obj = rawBody as Record<string, unknown>
  if (!Array.isArray(obj.messages)) {
    return { clonedBody: rawBody, slots: [] }
  }

  const slots: TextSlot[] = []
  const nextMessages = obj.messages.map((rawMsg) => {
    if (rawMsg === null || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) return rawMsg
    const msg = { ...(rawMsg as Record<string, unknown>) }
    const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : ''

    // 字符串 content
    if (typeof msg.content === 'string' && msg.content !== '') {
      slots.push({
        text: msg.content,
        apply: (next) => {
          msg.content = next
        },
      })
    } else if (Array.isArray(msg.content)) {
      msg.content = msg.content.map((part) => {
        if (part === null || typeof part !== 'object' || Array.isArray(part)) return part
        const p = { ...(part as Record<string, unknown>) }
        const pType = typeof p.type === 'string' ? p.type.toLowerCase() : ''
        // 严格跳过 thinking / redacted_thinking / image_url 等块，防止破坏签名或破坏 base64 图片
        if (
          pType === 'thinking' ||
          pType === 'redacted_thinking' ||
          pType === 'image_url' ||
          pType === 'image' ||
          pType === 'input_image'
        ) {
          return p
        }
        if (typeof p.text === 'string' && p.text !== '') {
          slots.push({
            text: p.text,
            apply: (next) => {
              p.text = next
            },
          })
        } else if (typeof p.input_text === 'string' && p.input_text !== '') {
          slots.push({
            text: p.input_text,
            apply: (next) => {
              p.input_text = next
            },
          })
        }
        return p
      })
    }

    // assistant 历史里的 tool_calls[].function.arguments（占位符无引号/转义字符，替换后 JSON 依然合法）
    if (role === 'assistant' && Array.isArray(msg.tool_calls)) {
      msg.tool_calls = msg.tool_calls.map((rawTc) => {
        if (rawTc === null || typeof rawTc !== 'object' || Array.isArray(rawTc)) return rawTc
        const tc = { ...(rawTc as Record<string, unknown>) }
        if (tc.function !== null && typeof tc.function === 'object' && !Array.isArray(tc.function)) {
          const fn = { ...(tc.function as Record<string, unknown>) }
          if (typeof fn.arguments === 'string' && fn.arguments !== '') {
            slots.push({
              text: fn.arguments,
              apply: (next) => {
                fn.arguments = next
              },
            })
          }
          tc.function = fn
        }
        return tc
      })
    }

    // 注意：刻意不触碰 msg.reasoning_content / msg.reasoning / msg.thinking / msg.signature
    return msg
  })

  return {
    clonedBody: { ...obj, messages: nextMessages },
    slots,
  }
}

/**
 * 网关出站前隐私脱敏总入口。
 *
 * - 未开启、已暂停或当前供应商不在生效范围内 ⇒ 原样返回 `{ body: rawBody, session: undefined }`（零拷贝开销）；
 * - 命中且 `action === 'block'` ⇒ 抛 {@link PrivacyRedactBlockedError}（HTTP 422）；
 * - `modelDetector` 故障且 `onError === 'fail_closed'` ⇒ 抛 {@link PrivacyRedactFailClosedError}（HTTP 503）；
 * - 命中且 `action === 'warn'` ⇒ 记录观测计数与摘要，不改写请求体；
 * - 命中且 `action === 'mask'` ⇒ 返回脱敏后的新请求体与 {@link PrivacyRedactSession}，供响应流还原。
 */
export async function redactOutboundChatRequest(input: {
  rawBody: unknown
  providerId: string
  model: string
  config: RuntimePrivacyRedactConfig
  salt?: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{
  body: unknown
  session?: PrivacyRedactSession
}> {
  const { rawBody, providerId, model, config, salt = '', fetchImpl, signal } = input
  if (!isPrivacyRedactActiveForProvider(config, providerId)) {
    return { body: rawBody }
  }

  runtimeStats.totalScanned += 1

  const { clonedBody, slots } = cloneAndCollectChatTextSlots(rawBody)
  if (slots.length === 0) {
    return { body: rawBody }
  }

  // ① 确定性规则检测
  const ruleSpansBySlot = slots.map((slot) => detectRuleSpans(slot.text, config))

  // ② 可选语义推理模型检测（增量哈希缓存）
  const modelResult = await detectModelSpansBatch(
    slots.map((s) => s.text),
    config,
    {
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      ...(signal !== undefined ? { signal } : {}),
      recordStats: true,
    },
  )

  const { keyEpoch } = derivePlaceholderSalt(salt)
  const placeholderToRaw = new Map<string, string>()
  const hits: PrivacyMaskRecord[] = []
  const shouldMutate = config.action === 'mask'

  for (let i = 0; i < slots.length; i += 1) {
    const combined = [...ruleSpansBySlot[i]!, ...(modelResult.spansByIndex[i] ?? [])]
    if (combined.length === 0) continue
    const nextText = applySpansToText(
      slots[i]!.text,
      combined,
      salt,
      placeholderToRaw,
      hits,
      shouldMutate,
      shouldMutate ? keyEpoch : undefined,
    )
    if (shouldMutate && nextText !== slots[i]!.text) {
      slots[i]!.apply(nextText)
    }
  }

  if (hits.length === 0) {
    // 即使本轮没新命中，若请求体历史文本中已存在当前密钥世代先前轮次产生的占位符，仍建轻量 session 从同世代 Vault 还原
    let hasExistingPlaceholder = false
    for (const slot of slots) {
      if (slot.text.includes('{{') && PLACEHOLDER_RE.test(slot.text)) {
        PLACEHOLDER_RE.lastIndex = 0
        hasExistingPlaceholder = true
        break
      }
      PLACEHOLDER_RE.lastIndex = 0
    }
    if (!hasExistingPlaceholder) {
      return { body: rawBody }
    }
    return {
      body: rawBody,
      session: {
        providerId,
        model,
        action: config.action,
        keyEpoch,
        placeholderToRaw,
        hits: [],
        hitCount: 0,
        modelUsed: modelResult.used,
        modelDegraded: modelResult.degraded,
        ...(modelResult.error !== undefined ? { modelError: modelResult.error } : {}),
      },
    }
  }

  // 更新观测计数（严禁写入任何原值明文）
  const kindSet = new Set<string>()
  for (const h of hits) {
    kindSet.add(h.kind)
    runtimeStats.byKind[h.kind] = (runtimeStats.byKind[h.kind] ?? 0) + 1
  }
  const kinds = [...kindSet]

  if (config.action === 'block') {
    runtimeStats.totalBlocked += 1
    pushPrivacyEvent({
      provider: providerId,
      model,
      action: 'block',
      hitCount: hits.length,
      kinds,
      modelUsed: modelResult.used,
      ...(modelResult.degraded ? { degraded: true } : {}),
      blocked: true,
    })
    throw new PrivacyRedactBlockedError(kinds, hits.length)
  }

  if (config.action === 'warn') {
    runtimeStats.totalWarned += 1
    pushPrivacyEvent({
      provider: providerId,
      model,
      action: 'warn',
      hitCount: hits.length,
      kinds,
      modelUsed: modelResult.used,
      ...(modelResult.degraded ? { degraded: true } : {}),
    })
    return { body: rawBody }
  }

  runtimeStats.totalMasked += 1
  pushPrivacyEvent({
    provider: providerId,
    model,
    action: 'mask',
    hitCount: hits.length,
    kinds,
    modelUsed: modelResult.used,
    ...(modelResult.degraded ? { degraded: true } : {}),
  })

  return {
    body: clonedBody,
    session: {
      providerId,
      model,
      action: 'mask',
      keyEpoch,
      placeholderToRaw,
      hits,
      hitCount: hits.length,
      modelUsed: modelResult.used,
      modelDegraded: modelResult.degraded,
      ...(modelResult.error !== undefined ? { modelError: modelResult.error } : {}),
    },
  }
}

/**
 * 网关双向隐私脱敏的唯一确定挂载工厂（供 `server.ts` buddy 主路径与 `handleProviderChat` 共用）。
 *
 * 挂载顺序严格位于统一处理链第 ③ 步（进入具体上游载荷构造与 `wrapContinuationStream` 之前），
 * 并返回绑定了同轮会话的 `restoreStream` 挂载方法作为第 ⑤ 步（流式帧转换与续写之后、`streamResponse` 之前）。
 *
 * - 绝不原地修改 `rawBody`，保留原文供跨渠道容灾 / 聚合候选切换按新 `providerId` 独立重判；
 * - 若未配置 `ACCOUNT_POOL` 或读取未启用的兜底实例，零开销透传；
 * - 一旦启用脱敏，拦截（422）与 Fail-Closed（503）错误统一转换为结构化失败响应，绝不裸奔放行原文。
 */
export async function prepareGatewayPrivacyStage(params: {
  poolNamespace:
    | {
        idFromName(name: string): unknown
        get(id: unknown): {
          getRuntimePrivacyRedactConfig?: () => Promise<RuntimePrivacyRedactConfig>
        }
      }
    | undefined
  credentialKey?: string
  rawBody: unknown
  providerId: string
  model: string
  /** 是否将返回的请求体对象上的 `model` 字段同步改写为去前缀后的裸名 `model`。 */
  rewriteModel?: boolean
  signal?: AbortSignal
}): Promise<
  | { ok: true; stage: PrivacyGatewayStage }
  | { ok: false; status: number; message: string; code: string }
> {
  const { poolNamespace, credentialKey, rawBody, providerId, model, rewriteModel = false, signal } = params

  const applyModelRewrite = (body: unknown): unknown => {
    if (rewriteModel && body !== null && typeof body === 'object' && !Array.isArray(body)) {
      return { ...(body as Record<string, unknown>), model }
    }
    return body
  }

  const passthrough = (): { ok: true; stage: PrivacyGatewayStage } => ({
    ok: true,
    stage: {
      body: applyModelRewrite(rawBody),
      restoreStream: (upstream) => upstream,
    },
  })

  if (poolNamespace === undefined) {
    return passthrough()
  }

  const saltInfo = derivePlaceholderSalt(credentialKey)
  let config: RuntimePrivacyRedactConfig
  try {
    config = await readRuntimePrivacyRedactConfig(
      poolNamespace,
      async () => {
        const cnPool = poolNamespace.get(poolNamespace.idFromName('cn'))
        if (typeof cnPool.getRuntimePrivacyRedactConfig !== 'function') {
          return toPublicPrivacyRedactConfig(defaultStoredPrivacyRedactConfig())
        }
        return await cnPool.getRuntimePrivacyRedactConfig()
      },
      Date.now(),
      saltInfo.keyEpoch,
    )
  } catch (err) {
    // 若同一 isolate 此前已确认隐私脱敏处于启用态，读 DO 异常绝不静默降级为关闭态裸奔放行原文
    if (
      configRuntimeCache !== undefined &&
      configRuntimeCache.poolNs === poolNamespace &&
      configRuntimeCache.value.enabled &&
      !configRuntimeCache.value.paused
    ) {
      return {
        ok: false,
        status: 503,
        message: `隐私脱敏配置读取异常（Fail-Closed）：${err instanceof Error ? err.message : String(err)}`,
        code: 'privacy_redaction_unavailable',
      }
    }
    console.warn(
      '[privacy-redact] 读取隐私脱敏配置失败，回落关闭态：',
      err instanceof Error ? err.message : String(err),
    )
    return passthrough()
  }

  try {
    const res = await redactOutboundChatRequest({
      rawBody,
      providerId,
      model,
      config,
      salt: typeof credentialKey === 'string' ? credentialKey : '',
      ...(signal !== undefined ? { signal } : {}),
    })
    const session = res.session
    return {
      ok: true,
      stage: {
        body: applyModelRewrite(res.body),
        ...(session !== undefined ? { session } : {}),
        restoreStream:
          session !== undefined && session.action === 'mask'
            ? (upstream) => wrapPrivacyRestoreSseStream(upstream, session)
            : (upstream) => upstream,
      },
    }
  } catch (err) {
    if (err instanceof PrivacyRedactBlockedError) {
      return { ok: false, status: err.status, message: err.message, code: err.code }
    }
    if (err instanceof PrivacyRedactFailClosedError) {
      return { ok: false, status: err.status, message: err.message, code: err.code }
    }
    // 兜底 Fail-Closed：一旦已启用脱敏，内部未预期异常绝不放行明文
    return {
      ok: false,
      status: 503,
      message: `隐私脱敏处理异常（Fail-Closed）：${err instanceof Error ? err.message : String(err)}`,
      code: 'privacy_redaction_unavailable',
    }
  }
}

// ─────────────────────────── 流式与非流式占位符还原器 ───────────────────────────

/** 将原值编码为可安全嵌入 JSON 字符串字面量内部的内容（去掉首尾双引号）。 */
export function escapeJsonStringContent(raw: string): string {
  return JSON.stringify(raw).slice(1, -1)
}

/** 一次性文本占位符还原（支持按需 JSON 字符串转义）。 */
export function restorePlaceholdersInText(
  text: string,
  lookup: (placeholder: string) => string | undefined,
  options: { jsonStringEscape?: boolean; onRestore?: (placeholder: string) => void } = {},
): string {
  if (!text.includes('{{')) return text
  const re = new RegExp(PLACEHOLDER_RE.source, 'g')
  return text.replace(re, (full) => {
    const raw = lookup(full)
    if (raw === undefined) return full
    options.onRestore?.(full)
    return options.jsonStringEscape === true ? escapeJsonStringContent(raw) : raw
  })
}

/**
 * 线性 O(L) 无回溯判定：检测尾部短串（1..37 字符）是否为合法且**尚未闭合**的占位符前缀。
 *
 * - 合法完整占位符：`{{<KIND: 2..25 [A-Z][A-Z0-9_]*>_<8 lowercase hex>}}`（最大 38 字符）；
 * - 已闭合串（以 `}}` 结束）恒返回 `false`，避免未知完整占位符滞留缓冲区；
 * - 长度 `>= MAX_PLACEHOLDER_LEN`（38）恒返回 `false`，硬保证缓冲窗口严格有界（≤ 37 字符）。
 */
export function isPlaceholderPrefix(tail: string): boolean {
  const len = tail.length
  if (len === 0 || len >= MAX_PLACEHOLDER_LEN) return false
  if (tail.charCodeAt(0) !== 123 /* '{' */) return false
  if (len === 1) return true
  if (tail.charCodeAt(1) !== 123 /* '{' */) return false
  if (len === 2) return true

  // 占位符类别首字符必须是 A-Z
  const c2 = tail.charCodeAt(2)
  if (c2 < 65 || c2 > 90) return false

  const isUpperOrDigitOrUnderscore = (code: number): boolean =>
    (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95
  const isLowerHex = (code: number): boolean =>
    (code >= 48 && code <= 57) || (code >= 97 && code <= 102)

  // 情况 A：末尾出现单个 '}'（仅等待最后一个 '}' 闭合），此前必须是完整的 KIND_8hex
  if (tail.charCodeAt(len - 1) === 125 /* '}' */) {
    // 最短："{{" (2) + KIND (2) + "_" (1) + 8hex (8) + "}" (1) = 14
    if (len < 14) return false
    const underscoreIdx = len - 10 // '_' 的位置，后接 8 位 hex + 1 位 '}'
    const kindLen = underscoreIdx - 2
    if (kindLen < 2 || kindLen > 25) return false
    if (tail.charCodeAt(underscoreIdx) !== 95 /* '_' */) return false
    for (let i = 3; i < underscoreIdx; i += 1) {
      if (!isUpperOrDigitOrUnderscore(tail.charCodeAt(i))) return false
    }
    for (let i = underscoreIdx + 1; i < len - 1; i += 1) {
      if (!isLowerHex(tail.charCodeAt(i))) return false
    }
    return true
  }

  // 情况 B：尚未出现 '}'，扫描 [3..len-1]
  let hasLowerAlpha = false
  let lastUnderscore = -1
  for (let i = 3; i < len; i += 1) {
    const code = tail.charCodeAt(i)
    if (code === 95 /* '_' */) {
      lastUnderscore = i
      continue
    }
    if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57)) {
      continue
    }
    if (code >= 97 && code <= 102) {
      hasLowerAlpha = true
      continue
    }
    return false
  }

  const bodyLen = len - 2
  if (hasLowerAlpha) {
    // 出现小写 a-f 说明已进入 `_<hex>` 段：最后一个 '_' 之前必须是完整 KIND（且不含小写 a-f），之后是 1..8 位 hex
    if (lastUnderscore < 4) return false // 至少 "{{AB_"
    const kindLen = lastUnderscore - 2
    if (kindLen < 2 || kindLen > 25) return false
    const hexLen = len - (lastUnderscore + 1)
    if (hexLen < 1 || hexLen > 8) return false
    for (let i = 3; i < lastUnderscore; i += 1) {
      if (!isUpperOrDigitOrUnderscore(tail.charCodeAt(i))) return false
    }
    return true
  }

  // 全为 [A-Z0-9_]：仍在 KIND 段（<= 25），或已进入 `_<0..8 digits>` 段
  if (bodyLen <= 25) return true
  if (lastUnderscore < 4) return false
  const kindLen = lastUnderscore - 2
  if (kindLen < 2 || kindLen > 25) return false
  const suffixLen = len - (lastUnderscore + 1)
  if (suffixLen > 8) return false
  for (let i = lastUnderscore + 1; i < len; i += 1) {
    const code = tail.charCodeAt(i)
    if (code < 48 || code > 57) return false
  }
  return true
}

/**
 * 跨 chunk 边界流式占位符还原状态机（严格线性 O(N) + 有界后缀窗口）。
 *
 * ## 正确性与复杂度保证
 * 1. **有界后缀窗口**：`pending.length` 恒 ≤ {@link MAX_PENDING_SUFFIX_LEN}（37 < 38 字符），
 *    单次 `push()` 仅在末尾最多 37 字符内查找 `{`，总体时间复杂度严格 O(N)，绝不产生 O(N²) 拼接/扫描；
 * 2. **先切分再还原**：先把末尾未闭合占位符前缀切入 `pending`，再对安全前缀做一次性替换，
 *    避免已还原的敏感原文末尾含 `{` / `{{` 时被二次扣留或与下个 chunk 拼接成占位符注入；
 * 3. 普通文本零延迟立即吐出；流结束调用 `flush()` 确保尾部字符绝不丢失。
 */
export class StreamingPlaceholderRestorer {
  private pending = ''

  constructor(
    private readonly lookup: (placeholder: string) => string | undefined,
    private readonly options: { jsonStringEscape?: boolean; onRestore?: (placeholder: string) => void } = {},
  ) {}

  push(chunk: string): string {
    if (chunk === '') return ''
    const combined = this.pending === '' ? chunk : this.pending + chunk
    this.pending = ''

    // 仅在末尾最多 MAX_PENDING_SUFFIX_LEN (37) 字符内从左到右找最早的合法未闭合占位符前缀
    const scanStart = Math.max(0, combined.length - MAX_PENDING_SUFFIX_LEN)
    let splitPos = -1
    let pos = combined.indexOf('{', scanStart)
    while (pos >= 0) {
      if (isPlaceholderPrefix(combined.slice(pos))) {
        splitPos = pos
        break
      }
      pos = combined.indexOf('{', pos + 1)
    }

    if (splitPos >= 0) {
      this.pending = combined.slice(splitPos)
      const safeHead = combined.slice(0, splitPos)
      return safeHead === '' ? '' : restorePlaceholdersInText(safeHead, this.lookup, this.options)
    }
    return restorePlaceholdersInText(combined, this.lookup, this.options)
  }

  flush(): string {
    if (this.pending === '') return ''
    const tail = restorePlaceholdersInText(this.pending, this.lookup, this.options)
    this.pending = ''
    return tail
  }

  hasPending(): boolean {
    return this.pending !== ''
  }

  /** 当前暂留后缀缓冲的字符长度（恒 ≤ {@link MAX_PENDING_SUFFIX_LEN}）。 */
  get pendingLength(): number {
    return this.pending.length
  }
}

/** 对非流式完整 OpenAI JSON 对象做递归还原（`arguments` 走 JSON 字符串转义还原）。 */
export function restoreOpenAiJsonObject(
  value: unknown,
  lookup: (placeholder: string) => string | undefined,
  onRestore?: (placeholder: string) => void,
  parentKey?: string,
): unknown {
  if (typeof value === 'string') {
    return restorePlaceholdersInText(value, lookup, {
      jsonStringEscape: parentKey === 'arguments',
      ...(onRestore !== undefined ? { onRestore } : {}),
    })
  }
  if (Array.isArray(value)) {
    return value.map((item) => restoreOpenAiJsonObject(item, lookup, onRestore))
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
      const next = restoreOpenAiJsonObject(v, lookup, onRestore, k)
      if (next !== v) changed = true
      out[k] = next
    }
    return changed ? out : value
  }
  return value
}

/**
 * 包装上游 OpenAI SSE 流（或整包 JSON 响应流），在返回客户端前实时无损还原占位符。
 *
 * - 普通文本帧（`delta.content` / `delta.reasoning_content` / `delta.reasoning`）按原文还原；
 * - 工具调用参数帧（`delta.tool_calls[].function.arguments`）按 JSON 字符串转义安全还原；
 * - 非 `choices` 帧（错误帧、usage 帧、注释心跳）原样透传；
 * - 在 `[DONE]` 或流结束前强制 flush 所有槽位残余缓冲，绝不吞掉尾部字符。
 */
export function wrapPrivacyRestoreSseStream(
  upstream: ReadableStream<Uint8Array>,
  session: PrivacyRedactSession | undefined,
): ReadableStream<Uint8Array> {
  if (session === undefined || session.action !== 'mask') return upstream

  const lookup = (placeholder: string): string | undefined => {
    const direct = session.placeholderToRaw.get(placeholder)
    if (direct !== undefined) return direct
    // 严格按当前会话的密钥世代隔离检索内存 Vault，防止 CREDENTIAL_KEY 轮换后跨代串号
    return memoryVault.get(makeVaultKey(session.keyEpoch, placeholder))
  }

  const onRestore = (placeholder: string): void => {
    runtimeStats.totalRestoredPlaceholders += 1
    // 记录还原摘要（仅哈希指纹，不含明文）供观测与 Putback 校验
    putbackDigestLru.set(`${session.providerId}:${placeholder}`, placeholder)
  }

  // 闭包外追踪已锁住 upstream 的 reader：当客户端在流传输中途取消时，必须经由
  // activeReader.cancel(reason) 释放并取消上游流，直接调 upstream.cancel() 会因流被锁定抛 TypeError。
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let streamCancelled = false

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()
      const reader = upstream.getReader()
      activeReader = reader
      const restorers = new Map<string, StreamingPlaceholderRestorer>()
      const slotMeta = new Map<
        string,
        { choiceIndex: number; field: 'content' | 'reasoning_content' | 'reasoning' | 'arguments'; tcIndex?: number }
      >()

      let lineBuf = ''
      let lastFrameMeta: { id?: string; model?: string; created?: number } = {}

      const getRestorer = (
        key: string,
        meta: { choiceIndex: number; field: 'content' | 'reasoning_content' | 'reasoning' | 'arguments'; tcIndex?: number },
      ): StreamingPlaceholderRestorer => {
        let r = restorers.get(key)
        if (r === undefined) {
          r = new StreamingPlaceholderRestorer(lookup, {
            jsonStringEscape: meta.field === 'arguments',
            onRestore,
          })
          restorers.set(key, r)
          slotMeta.set(key, meta)
        }
        return r
      }

      const emit = (text: string): void => {
        if (streamCancelled) return
        controller.enqueue(encoder.encode(text))
      }

      /** 把指定（或全部）槽位尚未吐出的尾部前缀合成合法 SSE 增量帧 flush 出去（天然幂等）。 */
      const flushSlots = (filter?: (key: string) => boolean): void => {
        for (const [key, r] of restorers.entries()) {
          if (filter !== undefined && !filter(key)) continue
          if (!r.hasPending()) continue
          const tail = r.flush()
          if (tail === '') continue
          const meta = slotMeta.get(key)
          if (meta === undefined) continue
          const delta: Record<string, unknown> =
            meta.field === 'arguments'
              ? {
                  tool_calls: [
                    {
                      index: meta.tcIndex ?? 0,
                      function: { arguments: tail },
                    },
                  ],
                }
              : { [meta.field]: tail }
          const frame = {
            id: lastFrameMeta.id ?? 'chatcmpl-privacy-flush',
            object: 'chat.completion.chunk',
            created: lastFrameMeta.created ?? Math.floor(Date.now() / 1000),
            model: lastFrameMeta.model ?? session.model,
            choices: [{ index: meta.choiceIndex, delta, finish_reason: null }],
          }
          emit(`data: ${JSON.stringify(frame)}\n\n`)
        }
      }

      /** 处理单条 SSE 帧 JSON 数据，返回改写后的 JSON 串。 */
      const processSseData = (rawJson: string): string => {
        if (!rawJson.includes('"choices"')) return rawJson

        let parsed: Record<string, unknown>
        try {
          const obj = JSON.parse(rawJson) as unknown
          if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return rawJson
          parsed = obj as Record<string, unknown>
        } catch {
          return rawJson
        }

        if (typeof parsed.id === 'string') lastFrameMeta.id = parsed.id
        if (typeof parsed.model === 'string') lastFrameMeta.model = parsed.model
        if (typeof parsed.created === 'number') lastFrameMeta.created = parsed.created

        const choices = parsed.choices
        if (!Array.isArray(choices)) return rawJson

        let mutated = false
        for (let i = 0; i < choices.length; i += 1) {
          const rawChoice = choices[i]
          if (rawChoice === null || typeof rawChoice !== 'object' || Array.isArray(rawChoice)) continue
          const choice = rawChoice as Record<string, unknown>
          const choiceIndex = typeof choice.index === 'number' ? choice.index : i
          const isTerminal = choice.finish_reason !== null && choice.finish_reason !== undefined
          const inlineFlushedKeys = new Set<string>()

          // 流式 delta 字段
          if (choice.delta !== null && typeof choice.delta === 'object' && !Array.isArray(choice.delta)) {
            const delta = choice.delta as Record<string, unknown>
            const hasContentOrTools =
              (typeof delta.content === 'string' && delta.content !== '') ||
              (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)

            // 先处理思考字段（reasoning_content / reasoning），若本帧同时切入正文/工具调用或终止则就地 flush
            for (const field of ['reasoning_content', 'reasoning'] as const) {
              const val = delta[field]
              if (typeof val === 'string' && val !== '') {
                const slotKey = `c:${choiceIndex}:${field}`
                const r = getRestorer(slotKey, { choiceIndex, field })
                let next = r.push(val)
                if ((isTerminal || hasContentOrTools) && r.hasPending()) {
                  next += r.flush()
                  inlineFlushedKeys.add(slotKey)
                }
                if (next !== val) {
                  delta[field] = next
                  mutated = true
                }
              }
            }

            // 当思考段在更早帧结束后本帧切入正文/工具调用时，先独立 flush 挂起的思考尾段（如末尾未闭合 `{`），
            // 确保后续 `streamResponse` 内的 #7 `ReasoningEchoStripper` 在正文首帧到达前已收齐 100% 完整的思考文本。
            if (hasContentOrTools) {
              flushSlots(
                (k) =>
                  (k === `c:${choiceIndex}:reasoning_content` || k === `c:${choiceIndex}:reasoning`) &&
                  !inlineFlushedKeys.has(k),
              )
            }

            // 再处理正文 content
            const contentVal = delta.content
            if (typeof contentVal === 'string' && contentVal !== '') {
              const slotKey = `c:${choiceIndex}:content`
              const r = getRestorer(slotKey, { choiceIndex, field: 'content' })
              let next = r.push(contentVal)
              // 若本帧同时携带 finish_reason，立即就地追加该槽位的尾部残余，保证字符顺序 100% 严格不变
              if (isTerminal && r.hasPending()) {
                next += r.flush()
                inlineFlushedKeys.add(slotKey)
              }
              if (next !== contentVal) {
                delta.content = next
                mutated = true
              }
            }
            if (Array.isArray(delta.tool_calls)) {
              for (let t = 0; t < delta.tool_calls.length; t += 1) {
                const rawTc = delta.tool_calls[t]
                if (rawTc === null || typeof rawTc !== 'object' || Array.isArray(rawTc)) continue
                const tc = rawTc as Record<string, unknown>
                const tcIndex = typeof tc.index === 'number' ? tc.index : t
                if (tc.function !== null && typeof tc.function === 'object' && !Array.isArray(tc.function)) {
                  const fn = tc.function as Record<string, unknown>
                  if (typeof fn.arguments === 'string' && fn.arguments !== '') {
                    const slotKey = `c:${choiceIndex}:tc:${tcIndex}:arguments`
                    const r = getRestorer(slotKey, {
                      choiceIndex,
                      field: 'arguments',
                      tcIndex,
                    })
                    let next = r.push(fn.arguments)
                    if (isTerminal && r.hasPending()) {
                      next += r.flush()
                      inlineFlushedKeys.add(slotKey)
                    }
                    if (next !== fn.arguments) {
                      fn.arguments = next
                      mutated = true
                    }
                  }
                }
              }
            }
          }

          // 某些兼容层把整段 message 放进 choices[].message
          if (choice.message !== null && typeof choice.message === 'object' && !Array.isArray(choice.message)) {
            const restoredMsg = restoreOpenAiJsonObject(choice.message, lookup, onRestore)
            if (restoredMsg !== choice.message) {
              choice.message = restoredMsg
              mutated = true
            }
          }

          // 其余槽位（来自更早帧的挂起前缀）在当前 finish_reason 帧之前独立 flush 出去
          if (isTerminal) {
            flushSlots((k) => k.startsWith(`c:${choiceIndex}:`) && !inlineFlushedKeys.has(k))
          }
        }

        return mutated ? JSON.stringify(parsed) : rawJson
      }

      const handleLine = (line: string): void => {
        const trimmed = line.trim()
        if (trimmed === '') {
          emit('\n')
          return
        }
        if (trimmed.startsWith(':')) {
          emit(`${line}\n`)
          return
        }
        if (trimmed.startsWith('data:')) {
          const payload = trimmed.slice(5).trim()
          if (payload === '[DONE]') {
            flushSlots()
            emit('data: [DONE]\n')
            return
          }
          if (payload.startsWith('{')) {
            const nextPayload = processSseData(payload)
            emit(`data: ${nextPayload}\n`)
            return
          }
        }
        emit(`${line}\n`)
      }

      try {
        let isRawWholeJson: boolean | undefined
        const rawWholeJsonParts: string[] = []

        for (;;) {
          if (streamCancelled) break
          const { done, value } = await reader.read()
          if (done || streamCancelled) break
          // `{ stream: true }` 严格保证多字节 UTF-8（中文/Emoji）在任意字节边界切分时不乱码
          const chunkText = decoder.decode(value, { stream: true })
          if (isRawWholeJson === undefined) {
            const leading = (lineBuf + chunkText).trimStart()
            if (leading !== '') {
              isRawWholeJson = leading.startsWith('{')
            }
          }

          if (isRawWholeJson === true) {
            rawWholeJsonParts.push(chunkText)
            continue
          }

          lineBuf = lineBuf === '' ? chunkText : lineBuf + chunkText
          // 游标式 O(N) 切行：避免逐行 `lineBuf = lineBuf.slice(...)` 在大 chunk 多行场景退化为 O(K²)
          let start = 0
          let nl = lineBuf.indexOf('\n', start)
          while (nl >= 0) {
            const rawLine = lineBuf.slice(start, nl)
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
            start = nl + 1
            handleLine(line)
            nl = lineBuf.indexOf('\n', start)
          }
          if (start > 0) {
            lineBuf = start < lineBuf.length ? lineBuf.slice(start) : ''
          }
        }

        if (!streamCancelled) {
          const tailDecoded = decoder.decode()
          if (isRawWholeJson === true) {
            if (tailDecoded !== '') rawWholeJsonParts.push(tailDecoded)
            const rawWholeJsonBuf = rawWholeJsonParts.join('')
            try {
              const parsed = JSON.parse(rawWholeJsonBuf)
              const restored = restoreOpenAiJsonObject(parsed, lookup, onRestore)
              emit(JSON.stringify(restored))
            } catch {
              emit(restorePlaceholdersInText(rawWholeJsonBuf, lookup, { onRestore }))
            }
          } else {
            if (tailDecoded !== '') {
              lineBuf = lineBuf === '' ? tailDecoded : lineBuf + tailDecoded
            }
            if (lineBuf !== '') {
              let start = 0
              let nl = lineBuf.indexOf('\n', start)
              while (nl >= 0) {
                const rawLine = lineBuf.slice(start, nl)
                handleLine(rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine)
                start = nl + 1
                nl = lineBuf.indexOf('\n', start)
              }
              if (start < lineBuf.length) {
                const rest = lineBuf.slice(start)
                handleLine(rest.endsWith('\r') ? rest.slice(0, -1) : rest)
              }
            }
            flushSlots()
          }
        }
      } catch (err) {
        if (!streamCancelled) {
          controller.error(err)
        }
        return
      } finally {
        activeReader = undefined
        try {
          reader.releaseLock()
        } catch {
          // 忽略
        }
      }
      if (!streamCancelled) {
        try {
          controller.close()
        } catch {
          // 忽略已取消流的重复关闭
        }
      }
    },
    async cancel(reason) {
      streamCancelled = true
      const reader = activeReader
      activeReader = undefined
      if (reader !== undefined) {
        await reader.cancel(reason).catch(() => undefined)
        return
      }
      await upstream.cancel(reason).catch(() => undefined)
    },
  })
}

/** 连通性测试：向配置的语义推理模型发一条轻量测试样本并测量延迟与识别结果。 */
export async function testPrivacyModelDetector(
  config: RuntimePrivacyRedactConfig,
  sampleText = '请联系张三，地址北京市朝阳区建国路88号，临时密码 MySecretPass#2026。',
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{
  ok: boolean
  latencyMs: number
  kind: PrivacyModelDetectorKind
  model: string
  detectedCount: number
  detectedKinds: string[]
  error?: string
}> {
  if (config.modelDetector.baseUrl === '') {
    return {
      ok: false,
      latencyMs: 0,
      kind: config.modelDetector.kind,
      model: config.modelDetector.model,
      detectedCount: 0,
      detectedKinds: [],
      error: '请先填写推理端点地址（Base URL）',
    }
  }
  if (typeof config.modelApiKeyDecryptError === 'string' && config.modelApiKeyDecryptError !== '') {
    return {
      ok: false,
      latencyMs: 0,
      kind: config.modelDetector.kind,
      model: config.modelDetector.model,
      detectedCount: 0,
      detectedKinds: [],
      error: config.modelApiKeyDecryptError,
    }
  }
  const startedAt = Date.now()
  const fetchImpl = options.fetchImpl ?? fetch
  try {
    let spans: CachedModelSpan[]
    if (config.modelDetector.kind === 'sidecar') {
      const res = await callSidecarEntityDetector(
        [sampleText],
        config.modelDetector,
        config.modelApiKey,
        config.allowlist,
        fetchImpl,
        options.signal,
      )
      spans = res[0] ?? []
    } else {
      if (config.modelDetector.model === '') {
        throw new Error('OpenAI 兼容模式必须填写模型名称')
      }
      spans = await callOpenAiEntityDetector(
        sampleText,
        config.modelDetector,
        config.modelApiKey,
        config.allowlist,
        fetchImpl,
        options.signal,
      )
    }
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      kind: config.modelDetector.kind,
      model: config.modelDetector.model,
      detectedCount: spans.length,
      detectedKinds: [...new Set(spans.map((s) => s.kind))],
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      kind: config.modelDetector.kind,
      model: config.modelDetector.model,
      detectedCount: 0,
      detectedKinds: [],
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
