/**
 * 网关规则化中间件流水线 + 「暗中偷换模型」实时监测。
 *
 * 借鉴 Magpie 插件生态（`history-trim` / `param-override` / `system-prompt` / `think-tags`）
 * 与 `yetone/magpie#11694` 偷换模型白名单语义设计：
 *
 * 1. `history-trim`：折叠连续空行、去重重复 system prompt、按词边界安全截断历史超长 tool result，
 *    保留最近一轮（最后一条 assistant 之后）完整不变；
 * 2. `param-override`：按 `provider` / `model` 通配匹配，安全地 `set` / `delete` 请求参数；
 * 3. `system-prompt`：按 `provider` / `model` 通配匹配，支持 `prepend` / `append` / `replace`；
 * 4. `think-tags`：思考标签双向互转 —— `extract`（流式跨 chunk / 非流式从 content 开头剥离
 *    `<think>` / `<thinking>` / `<thought>` 迁入 `reasoning_content`）与 `merge`（将
 *    `reasoning_content` 包装为 `<think>...</think>` 合并至正文前）；
 * 5. `swap-detect`：「暗中偷换模型」实时监测 —— 比对请求模型与上游回包 `model` 字段，内置白名单排除
 *    已知同源零积分别名（如 `hy4.1-flash` ↔ `hy4.1-flash-free`），维护有界内存统计与最近告警。
 *
 * ## 运行时纪律
 * - 严格纯 Web Standard（无 `node:*` / `Buffer` / `process.env`）；
 * - 全局总开关及各子能力均默认关闭（opt-in），关闭时热路径 O(1) 短路、零行为变化；
 * - 所有配置输入均经纯函数清洗，防止原型污染、XSS 与异常大输入。
 */

import { detectErrorFrame, parseSseLine } from './stream.js'

// ═══════════════════════════════════════════════════════════════════════════
// 类型定义与常量
// ═══════════════════════════════════════════════════════════════════════════

export type HistoryTruncationMode = 'head' | 'head-tail'

export interface HistoryTrimConfig {
  enabled: boolean
  maxToolLength: number
  compressToolResults: boolean
  truncationMode: HistoryTruncationMode
  preserveSystemPrompt: boolean
  preserveToolErrors: boolean
  foldContentBlocks: boolean
}

export interface ParamOverrideRule {
  name?: string
  enabled?: boolean
  /** 供应商通配匹配（省略或 `*` 匹配全部）。 */
  provider?: string
  /** 模型通配匹配（省略或 `*` 匹配全部；裸名同时匹配 `provider/model` 与裸模型名）。 */
  model?: string
  /** 需要覆写的安全请求参数（支持顶层键及点路径，自动过滤危险字段）。 */
  set?: Record<string, unknown>
  /** 需要删除的安全请求参数路径列表。 */
  delete?: string[]
}

export interface ParamOverrideConfig {
  enabled: boolean
  rules: ParamOverrideRule[]
}

export type SystemPromptMode = 'prepend' | 'append' | 'replace'

export interface SystemPromptRule {
  name?: string
  enabled?: boolean
  provider?: string
  model?: string
  mode: SystemPromptMode
  prompt: string
}

export interface SystemPromptConfig {
  enabled: boolean
  rules: SystemPromptRule[]
}

export type ThinkTagsMode = 'extract' | 'merge'

export interface ThinkTagsConfig {
  enabled: boolean
  mode: ThinkTagsMode
  /** 可选供应商通配白名单（为空表示全部供应商）。 */
  providers?: string[]
  /** 可选模型通配白名单（为空表示全部模型）。 */
  models?: string[]
}

export interface SwapDetectConfig {
  enabled: boolean
  /** 额外自定义白名单等价对，每条形如 `modelA=modelB` 或 `modelA<->modelB`。 */
  extraWhitelist: string[]
}

export interface GatewayMiddlewareConfig {
  /** 全局总开关（默认 false；关闭时所有中间件与偷换监测完全旁路）。 */
  enabled: boolean
  historyTrim: HistoryTrimConfig
  paramOverride: ParamOverrideConfig
  systemPrompt: SystemPromptConfig
  thinkTags: ThinkTagsConfig
  swapDetect: SwapDetectConfig
}

export interface SwapAlertEntry {
  id: string
  at: number
  provider: string
  uid: string
  requestedModel: string
  servedModel: string
}

export interface SwapPairStat {
  provider: string
  requestedModel: string
  servedModel: string
  count: number
  lastSeenAt: number
  lastUid: string
}

export interface SwapStatsSnapshot {
  totalChecked: number
  totalSwapped: number
  pairs: SwapPairStat[]
  recentAlerts: SwapAlertEntry[]
  updatedAt: number
}

export const DEFAULT_MAX_TOOL_LENGTH = 2000
export const MIN_MAX_TOOL_LENGTH = 256
export const MAX_MAX_TOOL_LENGTH = 1_000_000
const TOOL_TRUNCATION_LOOKBACK = 80
const HEAD_RATIO = 0.65
const TRUNCATION_SUFFIX = '\n...[truncated]'

export const MAX_PARAM_OVERRIDE_RULES = 64
export const MAX_PARAM_SET_KEYS = 32
export const MAX_PARAM_DELETE_KEYS = 32
export const MAX_SYSTEM_PROMPT_RULES = 64
export const MAX_SYSTEM_PROMPT_LEN = 32_768
export const MAX_WHITELIST_ITEMS = 128
export const MAX_FILTER_ITEMS = 64
export const MAX_SWAP_PAIR_KEYS = 200
export const MAX_SWAP_RECENT_ALERTS = 50

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])

/** 不允许被 param-override 覆写或删除的网关核心控制字段。 */
const PROTECTED_REQUEST_FIELDS: ReadonlySet<string> = new Set([
  'messages',
  'model',
  'stream',
  'input',
  'contents',
])

/**
 * 内置同源/零积分别名白名单组（组内任意两者互为合法等价映射，不误报「暗中偷换模型」）。
 *
 * 参考 `yetone/magpie#11694`：WorkBuddy 上请求 `hy4.1-flash`（0 积分）时上游会在回包中
 * 填写内部名 `hy4.1-flash-free`，而 `hy4.1-flash-free` 本身不可请求；同理 `hy4.1-flash-paid`
 * 也会回 `hy4.1-flash`。将这些已知同源别名纳入内置白名单可彻底消除假阳性。
 */
export const BUILTIN_SWAP_WHITELIST_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ['hy4.1-flash', 'hy4.1-flash-free', 'hy4.1-flash-paid'],
  ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg', 'deepseek-v4.1-flash-free'],
  ['deepseek-v4-flash', 'deepseek-v4-flash-free'],
  ['hunyuan-turbos', 'hunyuan-turbos-latest'],
]

/** 面向管理面板展示的内置白名单可读列表。 */
export const BUILTIN_SWAP_WHITELIST_PAIRS: ReadonlyArray<string> = [
  'hy4.1-flash ↔ hy4.1-flash-free / hy4.1-flash-paid',
  'deepseek-v4.1-flash ↔ deepseek-v4.1-flash-sg / deepseek-v4.1-flash-free',
  'deepseek-v4-flash ↔ deepseek-v4-flash-free',
  'hunyuan-turbos ↔ hunyuan-turbos-latest',
  '<model> ↔ <model>-YYYYMMDD（官方日期快照后缀）',
]

// ═══════════════════════════════════════════════════════════════════════════
// 默认配置与纯函数清洗
// ═══════════════════════════════════════════════════════════════════════════

export function defaultGatewayMiddlewareConfig(): GatewayMiddlewareConfig {
  return {
    enabled: false,
    historyTrim: {
      enabled: false,
      maxToolLength: DEFAULT_MAX_TOOL_LENGTH,
      compressToolResults: true,
      truncationMode: 'head',
      preserveSystemPrompt: false,
      preserveToolErrors: false,
      foldContentBlocks: false,
    },
    paramOverride: {
      enabled: false,
      rules: [],
    },
    systemPrompt: {
      enabled: false,
      rules: [],
    },
    thinkTags: {
      enabled: false,
      mode: 'extract',
      providers: [],
      models: [],
    },
    swapDetect: {
      enabled: false,
      extraWhitelist: [],
    },
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function cleanShortText(raw: unknown, maxLen = 128): string | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, maxLen)
  return s === '' ? undefined : s
}

function cleanPatternList(raw: unknown, maxItems = MAX_FILTER_ITEMS): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= maxItems) break
    const s = cleanShortText(item, 160)
    if (s === undefined) continue
    const key = s.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(s)
  }
  return out
}

function resolveMaxToolLength(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_TOOL_LENGTH
  const n = Math.floor(raw)
  if (n < MIN_MAX_TOOL_LENGTH || n > MAX_MAX_TOOL_LENGTH) return DEFAULT_MAX_TOOL_LENGTH
  return n
}

/** 校验参数路径是否安全（不含原型污染键、不触碰网关核心控制字段、深度受限）。 */
export function isSafeParamPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  if (trimmed === '' || trimmed.length > 128) return false
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false
  const segments = trimmed.split('.')
  if (segments.length === 0 || segments.length > 6) return false
  const top = segments[0]!.trim().toLowerCase()
  if (top === '' || PROTECTED_REQUEST_FIELDS.has(top)) return false
  for (const seg of segments) {
    const s = seg.trim()
    if (s === '' || FORBIDDEN_PROTO_KEYS.has(s)) return false
  }
  return true
}

/** 深度克隆并过滤原型污染键的安全 JSON 值（超深或不可序列化值返回 undefined）。 */
function sanitizeJsonValue(raw: unknown, depth = 0): unknown {
  if (depth > 8) return undefined
  if (raw === null) return null
  const t = typeof raw
  if (t === 'string' || t === 'boolean') return raw
  if (t === 'number') return Number.isFinite(raw) ? raw : undefined
  if (Array.isArray(raw)) {
    const out: unknown[] = []
    for (let i = 0; i < raw.length && i < 128; i += 1) {
      const v = sanitizeJsonValue(raw[i], depth + 1)
      if (v !== undefined) out.push(v)
    }
    return out
  }
  if (t === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (count >= 64) break
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue
      const sv = sanitizeJsonValue(v, depth + 1)
      if (sv !== undefined) {
        out[k] = sv
        count += 1
      }
    }
    return out
  }
  return undefined
}

function sanitizeParamOverrideRule(raw: unknown): ParamOverrideRule | undefined {
  if (!isPlainObject(raw)) return undefined
  const name = cleanShortText(raw.name, 80)
  const provider = cleanShortText(raw.provider, 128)
  const model = cleanShortText(raw.model, 160)
  const enabled = raw.enabled !== false

  const setOut: Record<string, unknown> = {}
  let setCount = 0
  if (isPlainObject(raw.set)) {
    for (const [k, v] of Object.entries(raw.set)) {
      if (setCount >= MAX_PARAM_SET_KEYS) break
      const cleanKey = k.trim()
      if (!isSafeParamPath(cleanKey)) continue
      const sv = sanitizeJsonValue(v)
      if (sv === undefined) continue
      setOut[cleanKey] = sv
      setCount += 1
    }
  }

  const deleteOut: string[] = []
  const seenDel = new Set<string>()
  if (Array.isArray(raw.delete)) {
    for (const item of raw.delete) {
      if (deleteOut.length >= MAX_PARAM_DELETE_KEYS) break
      if (typeof item !== 'string') continue
      const cleanKey = item.trim()
      if (!isSafeParamPath(cleanKey) || seenDel.has(cleanKey)) continue
      seenDel.add(cleanKey)
      deleteOut.push(cleanKey)
    }
  }

  if (setCount === 0 && deleteOut.length === 0) return undefined

  return {
    ...(name !== undefined ? { name } : {}),
    enabled,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(setCount > 0 ? { set: setOut } : {}),
    ...(deleteOut.length > 0 ? { delete: deleteOut } : {}),
  }
}

function sanitizeSystemPromptRule(raw: unknown): SystemPromptRule | undefined {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.prompt !== 'string') return undefined
  const prompt = raw.prompt.replace(/\x00/g, '').slice(0, MAX_SYSTEM_PROMPT_LEN)
  if (prompt.trim() === '') return undefined

  const name = cleanShortText(raw.name, 80)
  const provider = cleanShortText(raw.provider, 128)
  const model = cleanShortText(raw.model, 160)
  const enabled = raw.enabled !== false
  const mode: SystemPromptMode =
    raw.mode === 'prepend' || raw.mode === 'replace' || raw.mode === 'append' ? raw.mode : 'append'

  return {
    ...(name !== undefined ? { name } : {}),
    enabled,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    mode,
    prompt,
  }
}

/**
 * 纯函数校验与清洗网关中间件总配置，对非法输入兜底到默认安全值。
 */
export function sanitizeGatewayMiddlewareConfig(raw: unknown): GatewayMiddlewareConfig {
  const def = defaultGatewayMiddlewareConfig()
  if (!isPlainObject(raw)) return def

  const htRaw = isPlainObject(raw.historyTrim) ? raw.historyTrim : {}
  const poRaw = isPlainObject(raw.paramOverride) ? raw.paramOverride : {}
  const spRaw = isPlainObject(raw.systemPrompt) ? raw.systemPrompt : {}
  const ttRaw = isPlainObject(raw.thinkTags) ? raw.thinkTags : {}
  const sdRaw = isPlainObject(raw.swapDetect) ? raw.swapDetect : {}

  const poRules: ParamOverrideRule[] = []
  if (Array.isArray(poRaw.rules)) {
    for (const item of poRaw.rules) {
      if (poRules.length >= MAX_PARAM_OVERRIDE_RULES) break
      const cleaned = sanitizeParamOverrideRule(item)
      if (cleaned !== undefined) poRules.push(cleaned)
    }
  }

  const spRules: SystemPromptRule[] = []
  if (Array.isArray(spRaw.rules)) {
    for (const item of spRaw.rules) {
      if (spRules.length >= MAX_SYSTEM_PROMPT_RULES) break
      const cleaned = sanitizeSystemPromptRule(item)
      if (cleaned !== undefined) spRules.push(cleaned)
    }
  }

  return {
    enabled: raw.enabled === true,
    historyTrim: {
      enabled: htRaw.enabled === true,
      maxToolLength: resolveMaxToolLength(htRaw.maxToolLength),
      compressToolResults: htRaw.compressToolResults !== false,
      truncationMode: htRaw.truncationMode === 'head-tail' ? 'head-tail' : 'head',
      preserveSystemPrompt: htRaw.preserveSystemPrompt === true,
      preserveToolErrors: htRaw.preserveToolErrors === true,
      foldContentBlocks: htRaw.foldContentBlocks === true,
    },
    paramOverride: {
      enabled: poRaw.enabled === true,
      rules: poRules,
    },
    systemPrompt: {
      enabled: spRaw.enabled === true,
      rules: spRules,
    },
    thinkTags: {
      enabled: ttRaw.enabled === true,
      mode: ttRaw.mode === 'merge' ? 'merge' : 'extract',
      providers: cleanPatternList(ttRaw.providers),
      models: cleanPatternList(ttRaw.models),
    },
    swapDetect: {
      enabled: sdRaw.enabled === true,
      extraWhitelist: cleanPatternList(sdRaw.extraWhitelist, MAX_WHITELIST_ITEMS),
    },
  }
}

/** 局部更新合并（保留未传入的子配置段）。 */
export function mergeGatewayMiddlewareConfig(
  current: GatewayMiddlewareConfig,
  patch: unknown,
): GatewayMiddlewareConfig {
  if (patch === null) return defaultGatewayMiddlewareConfig()
  if (!isPlainObject(patch)) return current
  return sanitizeGatewayMiddlewareConfig({
    enabled: 'enabled' in patch ? patch.enabled : current.enabled,
    historyTrim: isPlainObject(patch.historyTrim)
      ? { ...current.historyTrim, ...patch.historyTrim }
      : current.historyTrim,
    paramOverride: isPlainObject(patch.paramOverride)
      ? { ...current.paramOverride, ...patch.paramOverride }
      : current.paramOverride,
    systemPrompt: isPlainObject(patch.systemPrompt)
      ? { ...current.systemPrompt, ...patch.systemPrompt }
      : current.systemPrompt,
    thinkTags: isPlainObject(patch.thinkTags)
      ? { ...current.thinkTags, ...patch.thinkTags }
      : current.thinkTags,
    swapDetect: isPlainObject(patch.swapDetect)
      ? { ...current.swapDetect, ...patch.swapDetect }
      : current.swapDetect,
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// 无 ReDoS 通配符匹配（O(N+M) 双指针）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 大小写不敏感通配符匹配（支持 `*` 与 `?`），线性时间、免疫 ReDoS。
 */
export function matchWildcard(value: string, pattern: string): boolean {
  const s = value.toLowerCase()
  const p = pattern.trim().toLowerCase()
  if (p === '' || p === '*') return true

  let si = 0
  let pi = 0
  let starIdx = -1
  let matchIdx = 0

  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      si += 1
      pi += 1
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi
      matchIdx = si
      pi += 1
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx += 1
      si = matchIdx
    } else {
      return false
    }
  }

  while (pi < p.length && p[pi] === '*') pi += 1
  return pi === p.length
}

/**
 * 判断 `(providerId, model)` 是否命中单条规则的 `provider` 与 `model` 通配条件。
 *
 * 当规则 `model` 不含 `/` 时，同时尝试匹配裸 `model` 与 `${providerId}/${model}`，
 * 方便用户直接写 `claude-*` 或 `deepseek-*` 跨供应商命中。
 */
export function matchesRuleTarget(
  providerId: string,
  model: string,
  ruleProvider?: string,
  ruleModel?: string,
): boolean {
  const pPat = ruleProvider?.trim() ?? ''
  if (pPat !== '' && pPat !== '*' && !matchWildcard(providerId, pPat)) {
    return false
  }
  const mPat = ruleModel?.trim() ?? ''
  if (mPat === '' || mPat === '*') return true

  const fullModel = providerId !== '' && !model.includes('/') ? `${providerId}/${model}` : model
  const bareModel = model.includes('/') ? (model.slice(model.lastIndexOf('/') + 1)) : model
  if (mPat.includes('/')) {
    return matchWildcard(fullModel, mPat) || matchWildcard(model, mPat)
  }
  return matchWildcard(bareModel, mPat) || matchWildcard(fullModel, mPat)
}

/** 判断 `(providerId, model)` 是否命中列表型过滤（空列表 = 匹配全部）。 */
export function matchesFilterLists(
  providerId: string,
  model: string,
  providers?: readonly string[],
  models?: readonly string[],
): boolean {
  if (providers !== undefined && providers.length > 0) {
    if (!providers.some((p) => matchWildcard(providerId, p))) return false
  }
  if (models !== undefined && models.length > 0) {
    if (!models.some((m) => matchesRuleTarget(providerId, model, undefined, m))) return false
  }
  return true
}

// ═══════════════════════════════════════════════════════════════════════════
// 中间件 1：history-trim（智能上下文瘦身）
// ═══════════════════════════════════════════════════════════════════════════

function isAssistantMessage(msg: unknown): boolean {
  return isPlainObject(msg) && msg.role === 'assistant'
}

function isSystemLikeRole(role: unknown): boolean {
  return role === 'system' || role === 'developer'
}

/** 找到当前待发送轮次的起点（最后一条 assistant 消息之后）。无 assistant 时返回 0（不触碰首轮）。 */
function findCurrentTurnStart(messages: readonly unknown[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isAssistantMessage(messages[i])) return i + 1
  }
  return 0
}

/** O(N) 去除每行末尾的空格与制表符。 */
function trimLineEnds(text: string): string {
  let out = ''
  let start = 0
  for (let i = 0; i <= text.length; i += 1) {
    const c = i < text.length ? text.charCodeAt(i) : -1
    if (c === -1 || c === 10 || c === 13 || c === 0x2028 || c === 0x2029) {
      let end = i
      while (end > start && (text.charCodeAt(end - 1) === 32 || text.charCodeAt(end - 1) === 9)) {
        end -= 1
      }
      out += text.slice(start, end)
      if (c !== -1) out += text[i]
      start = i + 1
    }
  }
  return out
}

/** 折叠 3 个及以上连续换行为单个空行，并清理行尾空白。 */
function foldWhitespaceText(text: string): string {
  return trimLineEnds(text.replace(/\n{3,}/g, '\n\n'))
}

function isPlainTextBlock(block: unknown): block is { type: 'text'; text: string } & Record<string, unknown> {
  return isPlainObject(block) && block.type === 'text' && typeof block.text === 'string'
}

function foldTextBlocks(blocks: readonly unknown[]): { blocks: unknown[]; changed: boolean } {
  let changed = false
  const out = blocks.map((block) => {
    if (!isPlainTextBlock(block)) return block
    const folded = foldWhitespaceText(block.text)
    if (folded === block.text) return block
    changed = true
    return { ...block, text: folded }
  })
  return { blocks: changed ? out : (blocks as unknown[]), changed }
}

function isNonSpaceChar(ch: string | undefined): boolean {
  return ch !== undefined && /\S/.test(ch)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function avoidSplitSurrogateBackward(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx
  return isHighSurrogate(text.charCodeAt(idx - 1)) && isLowSurrogate(text.charCodeAt(idx)) ? idx - 1 : idx
}

function avoidSplitSurrogateForward(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx
  return isHighSurrogate(text.charCodeAt(idx - 1)) && isLowSurrogate(text.charCodeAt(idx)) ? idx + 1 : idx
}

function findWhitespaceBackward(text: string, cutIndex: number): number {
  const start = Math.max(0, cutIndex - TOOL_TRUNCATION_LOOKBACK)
  for (let i = cutIndex; i > start; i -= 1) {
    if (!isNonSpaceChar(text[i - 1])) return i - 1
  }
  return -1
}

function findWhitespaceForward(text: string, cutIndex: number): number {
  const end = Math.min(text.length, cutIndex + TOOL_TRUNCATION_LOOKBACK)
  for (let i = cutIndex; i < end; i += 1) {
    if (!isNonSpaceChar(text[i])) return i
  }
  return -1
}

function snapToWordBoundary(text: string, cutIndex: number): number {
  const onBoundary = !isNonSpaceChar(text[cutIndex - 1]) || !isNonSpaceChar(text[cutIndex])
  if (onBoundary) return cutIndex
  const back = findWhitespaceBackward(text, cutIndex)
  if (back !== -1) return back
  const fwd = findWhitespaceForward(text, cutIndex)
  if (fwd !== -1) return fwd
  return cutIndex
}

function findHeadCut(text: string, budget: number): number {
  if (budget < text.length && text[budget] !== '\n' && text[budget - 1] !== '\n') {
    const start = Math.max(0, budget - TOOL_TRUNCATION_LOOKBACK)
    for (let i = budget - 1; i >= start; i -= 1) {
      if (text[i] === '\n') return i
    }
  }
  return snapToWordBoundary(text, budget)
}

function findTailCut(text: string, target: number): number {
  const end = Math.min(text.length, target + TOOL_TRUNCATION_LOOKBACK)
  for (let i = target; i < end; i += 1) {
    if (text[i] === '\n') return i + 1
  }
  if (!isNonSpaceChar(text[target - 1]) || !isNonSpaceChar(text[target])) return target
  const fwd = findWhitespaceForward(text, target)
  if (fwd !== -1) return fwd + 1
  const back = findWhitespaceBackward(text, target)
  if (back !== -1) return back + 1
  return target
}

/** 按词边界与代理对安全截断超长文本。 */
export function truncateToolText(
  text: string,
  maxLength: number,
  mode: HistoryTruncationMode = 'head',
): string {
  if (text.length <= maxLength) return text
  if (mode === 'head-tail') {
    const headBudget = Math.floor(maxLength * HEAD_RATIO)
    const tailBudget = maxLength - headBudget
    const headEnd = avoidSplitSurrogateBackward(text, findHeadCut(text, headBudget))
    const tailStart = avoidSplitSurrogateForward(text, findTailCut(text, text.length - tailBudget))
    if (tailStart <= headEnd) return text
    const omitted = tailStart - headEnd
    const result = `${text.slice(0, headEnd)}\n...[truncated ${omitted} chars]...\n${text.slice(tailStart)}`
    return result.length < text.length ? result : text
  }
  const cutIdx = avoidSplitSurrogateBackward(text, snapToWordBoundary(text, maxLength))
  const result = text.slice(0, cutIdx) + TRUNCATION_SUFFIX
  return result.length < text.length ? result : text
}

function truncateTextParts(
  parts: readonly unknown[],
  maxLength: number,
  mode: HistoryTruncationMode,
): { parts: unknown[]; changed: boolean } {
  const textIndices: number[] = []
  let totalLen = 0
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]
    if (isPlainTextBlock(p)) {
      textIndices.push(i)
      totalLen += p.text.length
    }
  }
  if (totalLen <= maxLength || textIndices.length === 0) {
    return { parts: parts as unknown[], changed: false }
  }
  if (textIndices.length === 1) {
    const idx = textIndices[0]!
    const block = parts[idx] as { type: 'text'; text: string } & Record<string, unknown>
    const cut = truncateToolText(block.text, maxLength, mode)
    if (cut === block.text) return { parts: parts as unknown[], changed: false }
    const next = parts.slice()
    next[idx] = { ...block, text: cut }
    return { parts: next, changed: true }
  }

  let remaining = maxLength
  let truncated = false
  const out: unknown[] = []
  let lastTextOutIdx = -1
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    if (!isPlainTextBlock(part)) {
      out.push(part)
      continue
    }
    if (truncated) continue
    if (part.text.length <= remaining) {
      out.push(part)
      lastTextOutIdx = out.length - 1
      remaining -= part.text.length
    } else {
      truncated = true
      if (remaining === 0) {
        if (lastTextOutIdx !== -1) {
          const prev = out[lastTextOutIdx] as { type: 'text'; text: string } & Record<string, unknown>
          out[lastTextOutIdx] = { ...prev, text: prev.text + TRUNCATION_SUFFIX }
        }
      } else {
        const cutIdx = avoidSplitSurrogateBackward(part.text, snapToWordBoundary(part.text, remaining))
        out.push({ ...part, text: part.text.slice(0, cutIdx) + TRUNCATION_SUFFIX })
      }
    }
  }

  let afterLen = 0
  for (const p of out) {
    if (isPlainTextBlock(p)) afterLen += p.text.length
  }
  if (afterLen >= totalLen) return { parts: parts as unknown[], changed: false }
  return { parts: out, changed: true }
}

/** 键序无关的规范化序列化，用于相邻完全重复消息判定。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * 执行 `history-trim` 智能上下文瘦身（纯函数，不修改入参对象）。
 *
 * 严格遵循「最近一轮完整保留」原则：最后一条 `assistant` 之后的所有消息
 * （含当前轮用户输入与最近一轮刚产出的工具结果）绝不被任何步骤改写。
 */
export function applyHistoryTrim(
  body: Record<string, unknown>,
  config: HistoryTrimConfig,
): Record<string, unknown> {
  if (!config.enabled || !Array.isArray(body.messages) || body.messages.length === 0) {
    return body
  }
  const messages = body.messages as unknown[]
  const start = findCurrentTurnStart(messages)
  if (start === 0) return body

  let cur = messages

  // 步骤 1：历史空白折叠（3+ 换行 -> 双换行、去行尾空白）
  {
    let changed = false
    const next = cur.map((msg, idx) => {
      if (idx >= start || !isPlainObject(msg)) return msg
      if (config.preserveSystemPrompt && isSystemLikeRole(msg.role)) return msg
      if (typeof msg.content === 'string') {
        const folded = foldWhitespaceText(msg.content)
        if (folded === msg.content) return msg
        changed = true
        return { ...msg, content: folded }
      }
      if (config.foldContentBlocks && Array.isArray(msg.content)) {
        const r = foldTextBlocks(msg.content)
        if (!r.changed) return msg
        changed = true
        return { ...msg, content: r.blocks }
      }
      return msg
    })
    if (changed) cur = next
  }

  // 步骤 2：历史重复 system / developer prompt 去重（保留首条）
  if (!config.preserveSystemPrompt) {
    const curStart = findCurrentTurnStart(cur)
    const seen = new Set<string>()
    let changed = false
    const next = cur.filter((msg, idx) => {
      if (idx >= curStart || !isPlainObject(msg) || !isSystemLikeRole(msg.role) || typeof msg.content !== 'string') {
        return true
      }
      const key = `${String(msg.role)}\0${msg.content.trim()}`
      if (seen.has(key)) {
        changed = true
        return false
      }
      seen.add(key)
      return true
    })
    if (changed) cur = next
  }

  // 步骤 3：按词边界安全截断历史超长 tool result（当前轮 >= curStart 的工具结果完整保留）
  if (config.compressToolResults) {
    const curStart = findCurrentTurnStart(cur)
    let changed = false
    const next = cur.map((msg, idx) => {
      if (idx >= curStart || !isPlainObject(msg)) return msg
      if (msg.role === 'tool') {
        if (typeof msg.content === 'string') {
          const cut = truncateToolText(msg.content, config.maxToolLength, config.truncationMode)
          if (cut === msg.content) return msg
          changed = true
          return { ...msg, content: cut }
        }
        if (Array.isArray(msg.content)) {
          const r = truncateTextParts(msg.content, config.maxToolLength, config.truncationMode)
          if (!r.changed) return msg
          changed = true
          return { ...msg, content: r.parts }
        }
        return msg
      }
      // 兼容 Anthropic 风格 user 消息内的 tool_result 块
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        let blockChanged = false
        const nextBlocks = msg.content.map((block) => {
          if (!isPlainObject(block) || block.type !== 'tool_result') return block
          if (config.preserveToolErrors && block.is_error === true) return block
          if (typeof block.content === 'string') {
            const cut = truncateToolText(block.content, config.maxToolLength, config.truncationMode)
            if (cut === block.content) return block
            blockChanged = true
            return { ...block, content: cut }
          }
          if (Array.isArray(block.content)) {
            const r = truncateTextParts(block.content, config.maxToolLength, config.truncationMode)
            if (!r.changed) return block
            blockChanged = true
            return { ...block, content: r.parts }
          }
          return block
        })
        if (!blockChanged) return msg
        changed = true
        return { ...msg, content: nextBlocks }
      }
      return msg
    })
    if (changed) cur = next
  }

  // 步骤 4：历史相邻完全重复消息去重（跳过 tool 消息，避免破坏多工具调用配对）
  {
    const curStart = findCurrentTurnStart(cur)
    let changed = false
    const next: unknown[] = []
    for (let i = 0; i < cur.length; i += 1) {
      const msg = cur[i]
      if (!isPlainObject(msg) || i >= curStart || (config.preserveSystemPrompt && isSystemLikeRole(msg.role))) {
        next.push(msg)
        continue
      }
      const prev = i > 0 ? cur[i - 1] : undefined
      if (
        i > 0 &&
        msg.role !== 'tool' &&
        isPlainObject(prev) &&
        prev.role === msg.role &&
        canonicalJson(prev) === canonicalJson(msg)
      ) {
        changed = true
        continue
      }
      next.push(msg)
    }
    if (changed) cur = next
  }

  if (cur === messages) return body
  return { ...body, messages: cur }
}

// ═══════════════════════════════════════════════════════════════════════════
// 中间件 2：param-override（参数覆写）
// ═══════════════════════════════════════════════════════════════════════════

function cloneSafeValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  return JSON.parse(JSON.stringify(v)) as unknown
}

function setByPath(target: Record<string, unknown>, pathStr: string, value: unknown): boolean {
  if (!isSafeParamPath(pathStr)) return false
  const parts = pathStr.trim().split('.')
  let cur: Record<string, unknown> = target
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]!
    const existing = cur[seg]
    if (isPlainObject(existing)) {
      const copy = { ...existing }
      cur[seg] = copy
      cur = copy
    } else {
      const fresh: Record<string, unknown> = {}
      cur[seg] = fresh
      cur = fresh
    }
  }
  cur[parts[parts.length - 1]!] = cloneSafeValue(value)
  return true
}

function deleteByPath(target: Record<string, unknown>, pathStr: string): boolean {
  if (!isSafeParamPath(pathStr)) return false
  const parts = pathStr.trim().split('.')
  if (parts.length === 1) {
    const key = parts[0]!
    if (!(key in target)) return false
    delete target[key]
    return true
  }
  // 先确认目标路径确实存在，避免不必要的浅拷贝
  let probe: unknown = target
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isPlainObject(probe)) return false
    probe = probe[parts[i]!]
  }
  const leaf = parts[parts.length - 1]!
  if (!isPlainObject(probe) || !(leaf in probe)) return false

  let cur: Record<string, unknown> = target
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i]!
    const copy = { ...(cur[seg] as Record<string, unknown>) }
    cur[seg] = copy
    cur = copy
  }
  delete cur[leaf]
  return true
}

/**
 * 执行 `param-override` 参数覆写（纯函数，按规则顺序应用 `set` 与 `delete`）。
 */
export function applyParamOverride(
  body: Record<string, unknown>,
  providerId: string,
  model: string,
  config: ParamOverrideConfig,
): Record<string, unknown> {
  if (!config.enabled || config.rules.length === 0) return body

  let out: Record<string, unknown> | undefined
  for (const rule of config.rules) {
    if (rule.enabled === false) continue
    if (!matchesRuleTarget(providerId, model, rule.provider, rule.model)) continue

    if (rule.set !== undefined) {
      for (const [k, v] of Object.entries(rule.set)) {
        if (!isSafeParamPath(k)) continue
        out ??= { ...body }
        setByPath(out, k, v)
      }
    }
    if (rule.delete !== undefined) {
      for (const k of rule.delete) {
        if (!isSafeParamPath(k)) continue
        const draft = out ?? { ...body }
        if (deleteByPath(draft, k)) {
          out = draft
        }
      }
    }
  }
  return out ?? body
}

// ═══════════════════════════════════════════════════════════════════════════
// 中间件 3：system-prompt（系统提示词注入）
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 执行 `system-prompt` 系统提示词注入（支持 `prepend` / `append` / `replace`，纯函数不修改入参）。
 */
export function applySystemPrompt(
  body: Record<string, unknown>,
  providerId: string,
  model: string,
  config: SystemPromptConfig,
): Record<string, unknown> {
  if (!config.enabled || config.rules.length === 0 || !Array.isArray(body.messages)) {
    return body
  }

  let messages: unknown[] | undefined
  for (const rule of config.rules) {
    if (rule.enabled === false) continue
    if (typeof rule.prompt !== 'string' || rule.prompt.trim() === '') continue
    if (!matchesRuleTarget(providerId, model, rule.provider, rule.model)) continue

    const cur: unknown[] = messages ?? (body.messages as unknown[]).slice()
    const sysIdx = cur.findIndex((m) => isPlainObject(m) && isSystemLikeRole(m.role))

    if (sysIdx === -1) {
      cur.unshift({ role: 'system', content: rule.prompt })
      messages = cur
      continue
    }

    const firstSys = cur[sysIdx] as Record<string, unknown>
    if (rule.mode === 'replace') {
      const next: unknown[] = []
      for (let i = 0; i < cur.length; i += 1) {
        if (i === sysIdx) {
          next.push({ ...firstSys, role: firstSys.role === 'developer' ? 'developer' : 'system', content: rule.prompt })
        } else if (isPlainObject(cur[i]) && isSystemLikeRole((cur[i] as Record<string, unknown>).role)) {
          // replace 语义下移除其余旧系统提示词，确保最终生效的正是规则指定内容
          continue
        } else {
          next.push(cur[i])
        }
      }
      messages = next
      continue
    }

    const before = rule.mode === 'prepend'
    const existing = firstSys.content
    if (typeof existing === 'string') {
      const merged =
        existing === '' ? rule.prompt : before ? `${rule.prompt}\n${existing}` : `${existing}\n${rule.prompt}`
      cur[sysIdx] = { ...firstSys, content: merged }
      messages = cur
    } else if (Array.isArray(existing)) {
      const part = { type: 'text', text: rule.prompt }
      const nextParts = before ? [part, ...existing] : [...existing, part]
      cur[sysIdx] = { ...firstSys, content: nextParts }
      messages = cur
    } else {
      cur[sysIdx] = { ...firstSys, content: rule.prompt }
      messages = cur
    }
  }

  if (messages === undefined) return body
  return { ...body, messages }
}

/**
 * 统一请求侧中间件入口：`history-trim` → `system-prompt` → `param-override`。
 *
 * 总开关关闭时首行 O(1) 返回原始对象引用，零开销、零行为变更。
 */
export function applyRequestMiddleware(
  body: Record<string, unknown>,
  input: {
    providerId: string
    model: string
    config: GatewayMiddlewareConfig | undefined
  },
): Record<string, unknown> {
  const { config, providerId, model } = input
  if (config?.enabled !== true) return body

  let next = body
  if (config.historyTrim.enabled) {
    next = applyHistoryTrim(next, config.historyTrim)
  }
  if (config.systemPrompt.enabled) {
    next = applySystemPrompt(next, providerId, model, config.systemPrompt)
  }
  if (config.paramOverride.enabled) {
    next = applyParamOverride(next, providerId, model, config.paramOverride)
  }
  return next
}

// ═══════════════════════════════════════════════════════════════════════════
// 中间件 4：think-tags（思考标签双向互转，流式跨 chunk + 非流式）
// ═══════════════════════════════════════════════════════════════════════════

const MERGE_OPEN = '<think>'
const MERGE_CLOSE = '</think>'

const THINK_OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  '<think>': '</think>',
  '<thinking>': '</thinking>',
  '<thought>': '</thought>',
}

const THINK_OPEN_KEYS = Object.keys(THINK_OPEN_TO_CLOSE)

interface MdCodeState {
  span: number
  fence: number
  fenceCh: string
  mid: boolean
}

function createMdCodeState(): MdCodeState {
  return { span: 0, fence: 0, fenceCh: '', mid: false }
}

function matchOpeningTag(s: string): string {
  const lower = s.toLowerCase()
  for (const open of THINK_OPEN_KEYS) {
    if (lower.startsWith(open)) return open
  }
  return ''
}

function mayBeOpeningTag(s: string): boolean {
  if (s === '') return true
  const lower = s.toLowerCase()
  for (const open of THINK_OPEN_KEYS) {
    if (lower.length < open.length && open.startsWith(lower)) return true
  }
  return false
}

/**
 * 在 Markdown 语境之外定位闭合思考标签 `close`（忽略行内反引号与围栏代码块中的伪标签）。
 *
 * 返回 `[foundIndex, holdTailBytes]`：
 * - 找到时 `foundIndex >= 0`；
 * - 未找到时 `foundIndex === -1`，`holdTailBytes` 表示末尾需要暂存至下一 chunk 的字符数
 *   （可能是半个闭合标签或未完的围栏反引号/波浪线）。
 */
function findCloseTagOutsideCode(
  m: MdCodeState,
  s: string,
  isLast: boolean,
  closeLower: string,
): [number, number] {
  const lower = s.toLowerCase()
  for (let j = 0; j < s.length; ) {
    const c = s[j]!
    if (c === '`' || (c === '~' && !m.mid && m.span === 0)) {
      let k = j
      while (k < s.length && s[k] === c) k += 1
      if (k === s.length && !isLast) return [-1, s.length - j]
      const n = k - j
      if (m.fence > 0) {
        if (!m.mid && c === m.fenceCh && n >= m.fence) {
          m.fence = 0
          m.fenceCh = ''
        }
      } else if (m.span > 0) {
        if (c === '`' && n === m.span) m.span = 0
      } else if (!m.mid && n >= 3) {
        m.fence = n
        m.fenceCh = c
      } else if (c === '`') {
        m.span = n
      }
      m.mid = true
      j = k
    } else if (c === '\n') {
      m.span = 0
      m.mid = false
      j += 1
    } else if (c === ' ' || c === '\t') {
      j += 1
    } else if (c === '<' && m.span === 0 && m.fence === 0) {
      if (lower.startsWith(closeLower, j)) return [j, 0]
      if (!isLast && closeLower.startsWith(lower.slice(j))) return [-1, s.length - j]
      m.mid = true
      j += 1
    } else {
      m.mid = true
      j += 1
    }
  }
  return [-1, 0]
}

/**
 * 非流式：从文本开头提取 `<think>` / `<thinking>` / `<thought>` 思考块。
 */
export function extractThinkBlock(text: string): {
  reasoning: string
  content: string
  changed: boolean
} {
  const leadLen = /^\s*/.exec(text)?.[0].length ?? 0
  const rest = text.slice(leadLen)
  const open = matchOpeningTag(rest)
  if (open === '') return { reasoning: '', content: text, changed: false }

  const close = THINK_OPEN_TO_CLOSE[open]!
  const afterOpen = rest.slice(open.length)
  const [at] = findCloseTagOutsideCode(createMdCodeState(), afterOpen, true, close)
  if (at < 0) {
    // 截断未闭合：与流式语义一致，将开标签后的已生成思考内容迁入 reasoning
    return {
      reasoning: afterOpen.replace(/^\r?\n/, '').trimEnd(),
      content: '',
      changed: true,
    }
  }
  const reasoning = afterOpen.slice(0, at).trim()
  const content = afterOpen.slice(at + close.length).replace(/^\s+/, '')
  return { reasoning, content, changed: true }
}

/**
 * 非流式响应体转换（就地修改克隆后的 completion 或安全返回新对象）。
 */
export function transformNonStreamThinkTags<
  T extends {
    choices?: Array<{
      message?: {
        content?: string | null
        reasoning_content?: string
        reasoning?: string
        [key: string]: unknown
      }
      [key: string]: unknown
    }>
  },
>(completion: T, mode: ThinkTagsMode): T {
  if (!Array.isArray(completion.choices) || completion.choices.length === 0) return completion

  for (const choice of completion.choices) {
    const msg = choice?.message
    if (msg === undefined || msg === null) continue

    if (mode === 'extract') {
      if (typeof msg.content !== 'string' || msg.content === '') continue
      const extracted = extractThinkBlock(msg.content)
      if (!extracted.changed) continue
      msg.content = extracted.content
      if (extracted.reasoning !== '') {
        const existing =
          typeof msg.reasoning_content === 'string' && msg.reasoning_content !== ''
            ? msg.reasoning_content
            : ''
        msg.reasoning_content = existing !== '' ? `${existing}\n${extracted.reasoning}` : extracted.reasoning
      }
    } else {
      // merge：将 reasoning_content / reasoning 包装为 <think>...</think> 合并到正文前
      const r =
        typeof msg.reasoning_content === 'string' && msg.reasoning_content !== ''
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string' && msg.reasoning !== ''
            ? msg.reasoning
            : ''
      if ('reasoning_content' in msg) delete msg.reasoning_content
      if ('reasoning' in msg) delete msg.reasoning
      if (r !== '') {
        const body = typeof msg.content === 'string' ? msg.content : ''
        msg.content = `${MERGE_OPEN}\n${r}\n${MERGE_CLOSE}\n\n${body}`
      }
    }
  }
  return completion
}

interface ExtractChoiceState {
  phase: 'pending' | 'inside' | 'trim_after' | 'passthrough'
  closeTag: string
  carry: string
  trimLeadNl: boolean
  code: MdCodeState
}

export interface StreamThinkTagsTransformer {
  /**
   * 转换单条上游 SSE JSON 数据载荷。
   * 返回转换后的 JSON 字符串，或 `null` 表示该帧因正在缓冲半个标签而被暂存（无需下发空帧）。
   */
  transformChunk(rawData: string): string | null
  /**
   * 在流结束（`[DONE]` 或上游 EOF）前刷出残留缓冲或补齐未闭合的 `</think>`。
   * 返回需要额外下发的 JSON 字符串数组（通常为空）。
   */
  flush(): string[]
  /**
   * 本转换器在当前流剩余部分是否已永久进入无状态透传阶段（无残留缓冲且不再修改后续帧）。
   * 供 Hook Pipeline 决定是否切换为 `Uint8Array` 零拷贝透传以守住 Workers 10ms CPU 预算。
   */
  isPassthrough(): boolean
}

/**
 * 创建有状态的流式 `think-tags` 转换器（支持任意字节/chunk 切割边界与 Markdown 伪标签保护）。
 */
export function createStreamThinkTagsTransformer(mode: ThinkTagsMode): StreamThinkTagsTransformer {
  if (mode === 'merge') {
    const mergeState = new Map<number, 'idle' | 'open' | 'closed'>()
    let lastTemplateId = ''
    let lastTemplateModel = ''

    return {
      transformChunk(rawData: string): string | null {
        // 性能快路径：已经全部闭合且不包含 reasoning 字段时，跳过 JSON 解析直接透传
        if (
          mergeState.size === 1 &&
          mergeState.get(0) === 'closed' &&
          !rawData.includes('"reasoning')
        ) {
          return rawData
        }

        let parsed: unknown
        try {
          parsed = JSON.parse(rawData)
        } catch {
          return rawData
        }
        if (!isPlainObject(parsed) || !Array.isArray(parsed.choices)) return rawData

        if (typeof parsed.id === 'string' && parsed.id !== '') lastTemplateId = parsed.id
        if (typeof parsed.model === 'string' && parsed.model !== '') lastTemplateModel = parsed.model

        let changed = false
        for (const item of parsed.choices) {
          if (!isPlainObject(item) || !isPlainObject(item.delta)) continue
          const idx = typeof item.index === 'number' ? item.index : 0
          const d = item.delta as Record<string, unknown>
          const state = mergeState.get(idx) ?? 'idle'

          let reasoningPiece: string | null = null
          if (typeof d.reasoning_content === 'string') {
            reasoningPiece = d.reasoning_content
            delete d.reasoning_content
            changed = true
          }
          if (typeof d.reasoning === 'string') {
            if (reasoningPiece === null || reasoningPiece === '') reasoningPiece = d.reasoning
            delete d.reasoning
            changed = true
          }

          let injected = ''
          if (reasoningPiece !== null && reasoningPiece !== '') {
            if (state === 'idle') {
              mergeState.set(idx, 'open')
              injected += `${MERGE_OPEN}\n`
            }
            injected += reasoningPiece
          }

          const content = typeof d.content === 'string' ? d.content : ''
          const curState = mergeState.get(idx) ?? 'idle'
          const hasFinish = typeof item.finish_reason === 'string' && item.finish_reason !== ''
          if (curState === 'open' && (content !== '' || hasFinish)) {
            injected += `\n${MERGE_CLOSE}\n\n`
            mergeState.set(idx, 'closed')
          }

          if (injected !== '') {
            d.content = injected + content
            changed = true
          }
        }
        return changed ? JSON.stringify(parsed) : rawData
      },

      flush(): string[] {
        const out: string[] = []
        for (const [idx, state] of mergeState.entries()) {
          if (state === 'open') {
            mergeState.set(idx, 'closed')
            out.push(
              JSON.stringify({
                ...(lastTemplateId !== '' ? { id: lastTemplateId } : {}),
                object: 'chat.completion.chunk',
                ...(lastTemplateModel !== '' ? { model: lastTemplateModel } : {}),
                choices: [{ index: idx, delta: { content: `\n${MERGE_CLOSE}\n\n` }, finish_reason: null }],
              }),
            )
          }
        }
        return out
      },

      isPassthrough(): boolean {
        // merge 模式仍需防范后续帧新出现 reasoning 字段，因此保持检查状态
        return false
      },
    }
  }

  // mode === 'extract'
  const extractStates = new Map<number, ExtractChoiceState>()
  let lastTemplateId = ''
  let lastTemplateModel = ''

  const getState = (idx: number): ExtractChoiceState => {
    let st = extractStates.get(idx)
    if (st === undefined) {
      st = {
        phase: 'pending',
        closeTag: '',
        carry: '',
        trimLeadNl: false,
        code: createMdCodeState(),
      }
      extractStates.set(idx, st)
    }
    return st
  }

  const stepExtract = (st: ExtractChoiceState, piece: string): { reasoning: string; content: string } => {
    if (st.phase === 'passthrough') {
      return { reasoning: '', content: piece }
    }

    let s = st.carry + piece
    st.carry = ''
    let reasoning = ''
    let content = ''

    for (;;) {
      if (st.phase === 'inside') {
        if (st.trimLeadNl && s.length > 0) {
          if (s.startsWith('\r\n')) {
            s = s.slice(2)
            st.trimLeadNl = false
          } else if (s.startsWith('\n')) {
            s = s.slice(1)
            st.trimLeadNl = false
          } else if (s === '\r') {
            // 可能是 \r\n 被切开，留到下一片
            st.carry = s
            break
          } else {
            st.trimLeadNl = false
          }
        }
        if (s === '') break
        const [at, hold] = findCloseTagOutsideCode(st.code, s, false, st.closeTag)
        if (at < 0) {
          let keep = hold
          // 若不在 Markdown 代码块内且暂存尾部之前紧贴单个换行，连同该换行一起暂存，
          // 以便下一片补齐闭合标签（如 `\n` + `</think>`）时与整包解析保持逐字节一致
          if (st.code.fence === 0 && st.code.span === 0) {
            const prefix = s.slice(0, s.length - keep)
            if (prefix.endsWith('\r\n')) keep += 2
            else if (prefix.endsWith('\n') || prefix.endsWith('\r')) keep += 1
          }
          const emitLen = s.length - keep
          if (emitLen > 0) reasoning += s.slice(0, emitLen)
          st.carry = keep > 0 ? s.slice(emitLen) : ''
          break
        }
        // 闭合标签前紧邻的单个尾部换行保留或清理：剥离纯为排版插入的单个 \r?\n，避免尾部多出空行
        let chunkReason = s.slice(0, at)
        if (chunkReason.endsWith('\r\n')) chunkReason = chunkReason.slice(0, -2)
        else if (chunkReason.endsWith('\n')) chunkReason = chunkReason.slice(0, -1)
        if (chunkReason !== '') reasoning += chunkReason
        s = s.slice(at + st.closeTag.length)
        st.phase = 'trim_after'
        continue
      }

      if (st.phase === 'trim_after') {
        s = s.replace(/^\s+/, '')
        if (s === '') break
        st.phase = 'passthrough'
        content += s
        break
      }

      // phase === 'pending'
      const leadLen = /^\s*/.exec(s)?.[0].length ?? 0
      const rest = s.slice(leadLen)
      if (rest === '') {
        // 全是空白：继续等待下一片确认是否紧跟 <think>
        st.carry = s
        break
      }
      const open = matchOpeningTag(rest)
      if (open !== '') {
        st.closeTag = THINK_OPEN_TO_CLOSE[open]!
        st.phase = 'inside'
        st.trimLeadNl = true
        s = rest.slice(open.length)
        continue
      }
      if (mayBeOpeningTag(rest)) {
        st.carry = s
        break
      }
      // 确定不是思考标签开头，立即进入透传模式并原样吐出含前导空白的完整内容
      st.phase = 'passthrough'
      content += s
      break
    }

    return { reasoning, content }
  }

  return {
    transformChunk(rawData: string): string | null {
      // 性能快路径：单 choice 已进入正文透传阶段时零解析直出
      if (extractStates.size === 1 && extractStates.get(0)?.phase === 'passthrough') {
        return rawData
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawData)
      } catch {
        return rawData
      }
      if (!isPlainObject(parsed) || !Array.isArray(parsed.choices)) return rawData

      if (typeof parsed.id === 'string' && parsed.id !== '') lastTemplateId = parsed.id
      if (typeof parsed.model === 'string' && parsed.model !== '') lastTemplateModel = parsed.model

      let changed = false
      let anyUsefulChoice = false
      const hasUsage = parsed.usage !== undefined && parsed.usage !== null

      for (const item of parsed.choices) {
        if (!isPlainObject(item) || !isPlainObject(item.delta)) {
          anyUsefulChoice = true
          continue
        }
        const idx = typeof item.index === 'number' ? item.index : 0
        const st = getState(idx)
        const d = item.delta as Record<string, unknown>

        if (typeof d.content === 'string' && d.content !== '') {
          const origContent = d.content
          const res = stepExtract(st, origContent)
          if (res.content !== origContent || res.reasoning !== '') {
            changed = true
            if (res.content !== '') {
              d.content = res.content
            } else {
              delete d.content
            }
            if (res.reasoning !== '') {
              const prevR = typeof d.reasoning_content === 'string' ? d.reasoning_content : ''
              d.reasoning_content = prevR + res.reasoning
            }
          }
        }

        // 若本帧带 finish_reason 且仍有暂存内容，立即随本帧刷出
        const hasFinish = typeof item.finish_reason === 'string' && item.finish_reason !== ''
        if (hasFinish && st.carry !== '') {
          const tail = st.carry
          st.carry = ''
          changed = true
          if (st.phase === 'inside') {
            const prevR = typeof d.reasoning_content === 'string' ? d.reasoning_content : ''
            d.reasoning_content = prevR + tail
          } else if (st.phase === 'pending') {
            const prevC = typeof d.content === 'string' ? d.content : ''
            d.content = prevC + tail
          }
          st.phase = 'passthrough'
        }

        const deltaKeys = Object.keys(d).filter((k) => {
          const v = d[k]
          return v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0)
        })
        if (deltaKeys.length > 0 || hasFinish) {
          anyUsefulChoice = true
        }
      }

      if (!anyUsefulChoice && !hasUsage && changed) {
        // 本帧文本全部是未完待续的开标签前缀或被剥离的空白，暂存不下发空帧
        return null
      }
      return changed ? JSON.stringify(parsed) : rawData
    },

    flush(): string[] {
      const out: string[] = []
      for (const [idx, st] of extractStates.entries()) {
        if (st.carry === '') continue
        const tail = st.carry
        st.carry = ''
        const delta: Record<string, string> =
          st.phase === 'inside' ? { reasoning_content: tail } : { content: tail }
        st.phase = 'passthrough'
        out.push(
          JSON.stringify({
            ...(lastTemplateId !== '' ? { id: lastTemplateId } : {}),
            object: 'chat.completion.chunk',
            ...(lastTemplateModel !== '' ? { model: lastTemplateModel } : {}),
            choices: [{ index: idx, delta, finish_reason: null }],
          }),
        )
      }
      return out
    },

    isPassthrough(): boolean {
      // extract 模式在单 choice 进入 passthrough 且无残留缓冲后，整条流剩余部分均可直接透传
      if (extractStates.size !== 1) return false
      const st = extractStates.get(0)
      return st !== undefined && st.phase === 'passthrough' && st.carry === ''
    },
  }
}

/** 判断某次请求的响应是否需要激活 `think-tags`。 */
export function isThinkTagsActiveFor(
  config: GatewayMiddlewareConfig | undefined,
  providerId: string,
  model: string,
): boolean {
  if (config?.enabled !== true || !config.thinkTags.enabled) return false
  return matchesFilterLists(providerId, model, config.thinkTags.providers, config.thinkTags.models)
}

// ═══════════════════════════════════════════════════════════════════════════
// 中间件 5：「暗中偷换模型」实时监测（Swapped Model Detector）
// ═══════════════════════════════════════════════════════════════════════════

/** 剥离网关虚拟前缀及供应商前缀，规范化为小写裸模型名。 */
export function normalizeModelNameForSwap(raw: string): string {
  let s = raw.trim().toLowerCase()
  if (s === '') return ''
  for (const prefix of ['expiringonly/', 'expiring/', 'aggregate/']) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length).trim()
    }
  }
  const slash = s.lastIndexOf('/')
  if (slash >= 0) s = s.slice(slash + 1).trim()
  return s
}

/** 剥除常见官方日期快照后缀（如 `-2024-08-06` 或 `-20250929`）。 */
const DATE_SNAPSHOT_SUFFIX_RE = /-(?:20\d{2}-?\d{2}-?\d{2})$/

function isInBuiltinWhitelist(reqBare: string, servedBare: string): boolean {
  for (const group of BUILTIN_SWAP_WHITELIST_GROUPS) {
    if (group.includes(reqBare) && group.includes(servedBare)) return true
  }
  return false
}

function isInExtraWhitelist(
  reqBare: string,
  servedBare: string,
  reqFull: string,
  servedFull: string,
  extraWhitelist?: readonly string[],
): boolean {
  if (extraWhitelist === undefined || extraWhitelist.length === 0) return false
  for (const rawEntry of extraWhitelist) {
    const parts = rawEntry.split(/<->|↔|=|:/).map((p) => p.trim()).filter(Boolean)
    if (parts.length < 2) continue
    const left = parts[0]!
    const right = parts[1]!
    const matchLR =
      (matchWildcard(reqBare, left) || matchWildcard(reqFull, left)) &&
      (matchWildcard(servedBare, right) || matchWildcard(servedFull, right))
    const matchRL =
      (matchWildcard(reqBare, right) || matchWildcard(reqFull, right)) &&
      (matchWildcard(servedBare, left) || matchWildcard(servedFull, left))
    if (matchLR || matchRL) return true
  }
  return false
}

export interface SwapCheckResult {
  checked: boolean
  swapped: boolean
  requestedNormalized: string
  servedNormalized: string
}

/**
 * 纯函数比对最终实际派发给上游的目标模型名与上游回包 `model` 字段，判断是否疑似「暗中偷换模型」。
 *
 * ## 与网关既有自愈机制的边界声明
 * - 仅在**单次成功上游响应确认产出之后**调用（严格排在 `peekStreamForError`、`11-128` 三阶抢救、
 *   `zero-output` 零输出自动改道、`6004`/`14003` 模型降级链、国际版自适应/对偶切换与 `wrapContinuationStream` 之后）；
 * - `requestedModel` 必须是**最终实际派发给该上游的目标模型名**（即降级链、统一模型映射、聚合路由与对偶切换后的目标模型），
 *   严禁拿降级前原始客户端别名比对而将网关自身合法降级误报为偷换；
 * - 默认关闭（opt-in），且仅做统计观测与告警记录，**绝不**触发额外换号、**绝不**绕过限流/冷却/熔断规则。
 */
export function checkSwappedModel(input: {
  providerId: string
  requestedModel: string
  servedModel: string
  extraWhitelist?: readonly string[]
}): SwapCheckResult {
  const reqBare = normalizeModelNameForSwap(input.requestedModel)
  const servedBare = normalizeModelNameForSwap(input.servedModel)

  // 回包不含 model 字段或请求为动态占位 auto 时不判定
  if (reqBare === '' || servedBare === '' || reqBare === 'auto') {
    return { checked: false, swapped: false, requestedNormalized: reqBare, servedNormalized: servedBare }
  }

  // 完全一致
  if (reqBare === servedBare) {
    return { checked: true, swapped: false, requestedNormalized: reqBare, servedNormalized: servedBare }
  }

  // 请求未指定日期快照而上游回包仅附加官方日期后缀（例如 gpt-4o -> gpt-4o-2024-08-06）
  if (!DATE_SNAPSHOT_SUFFIX_RE.test(reqBare) && servedBare.replace(DATE_SNAPSHOT_SUFFIX_RE, '') === reqBare) {
    return { checked: true, swapped: false, requestedNormalized: reqBare, servedNormalized: servedBare }
  }

  // 内置同源零积分别名白名单（如 hy4.1-flash <-> hy4.1-flash-free）
  if (isInBuiltinWhitelist(reqBare, servedBare)) {
    return { checked: true, swapped: false, requestedNormalized: reqBare, servedNormalized: servedBare }
  }

  const reqFull = input.providerId !== '' ? `${input.providerId.toLowerCase()}/${reqBare}` : reqBare
  const servedFull = input.providerId !== '' ? `${input.providerId.toLowerCase()}/${servedBare}` : servedBare
  if (isInExtraWhitelist(reqBare, servedBare, reqFull, servedFull, input.extraWhitelist)) {
    return { checked: true, swapped: false, requestedNormalized: reqBare, servedNormalized: servedBare }
  }

  return { checked: true, swapped: true, requestedNormalized: reqBare, servedNormalized: servedBare }
}

/**
 * 从单帧非错误 SSE JSON 字符串中提取顶层 `model` 字段（供首帧快速观测检查）。
 * 若该帧被 `detectErrorFrame` 识别为上游业务/网关错误帧，返回空串以避免把错误帧误当成成功响应模型。
 */
export function extractModelFromChunkJson(rawData: string): string {
  if (!rawData.includes('"model"')) return ''
  try {
    const parsed = JSON.parse(rawData) as unknown
    if (!isPlainObject(parsed)) return ''
    if (detectErrorFrame(parsed) !== undefined) return ''
    if (typeof parsed.model === 'string') {
      return parsed.model.trim()
    }
  } catch {
    // 忽略解析异常
  }
  return ''
}

/** 从整段非流式原始 SSE 文本中提取上游首个有效数据帧的 `model` 字段。 */
export function extractServedModelFromRawSse(rawSse: string): string {
  for (const line of rawSse.split('\n')) {
    const frame = parseSseLine(line)
    if (frame.kind !== 'chunk' || frame.data === undefined) continue
    const model = extractModelFromChunkJson(frame.data)
    if (model !== '') return model
  }
  return ''
}

export function emptySwapStats(): SwapStatsSnapshot {
  return {
    totalChecked: 0,
    totalSwapped: 0,
    pairs: [],
    recentAlerts: [],
    updatedAt: 0,
  }
}

/**
 * 有界内存偷换模型统计器（同时用于进程内快速统计与 `AccountPoolDO` 跨 isolate 汇聚）。
 */
export class SwapStatsCollector {
  private totalChecked = 0
  private totalSwapped = 0
  private readonly pairs = new Map<string, SwapPairStat>()
  private recentAlerts: SwapAlertEntry[] = []
  private readonly seenAlertIds = new Set<string>()
  private updatedAt = 0

  recordChecked(now = Date.now()): void {
    this.totalChecked += 1
    this.updatedAt = now
  }

  recordAlert(alert: SwapAlertEntry, opts?: { countAsChecked?: boolean }): void {
    if (this.seenAlertIds.has(alert.id)) return
    this.seenAlertIds.add(alert.id)
    // 保持去重集合有界
    if (this.seenAlertIds.size > MAX_SWAP_RECENT_ALERTS * 4) {
      const keep = new Set(this.recentAlerts.map((a) => a.id))
      keep.add(alert.id)
      this.seenAlertIds.clear()
      for (const id of keep) this.seenAlertIds.add(id)
    }

    if (opts?.countAsChecked !== false) {
      this.totalChecked += 1
    }
    this.totalSwapped += 1
    this.updatedAt = Math.max(this.updatedAt, alert.at)

    const pairKey = `${alert.provider}|${alert.requestedModel}|${alert.servedModel}`
    const existing = this.pairs.get(pairKey)
    if (existing !== undefined) {
      existing.count += 1
      existing.lastSeenAt = Math.max(existing.lastSeenAt, alert.at)
      if (alert.uid !== '') existing.lastUid = alert.uid
    } else {
      if (this.pairs.size >= MAX_SWAP_PAIR_KEYS) {
        // 淘汰最久未见的条目，严格守住内存上界
        let oldestKey: string | undefined
        let oldestAt = Number.POSITIVE_INFINITY
        for (const [k, v] of this.pairs.entries()) {
          if (v.lastSeenAt < oldestAt) {
            oldestAt = v.lastSeenAt
            oldestKey = k
          }
        }
        if (oldestKey !== undefined) this.pairs.delete(oldestKey)
      }
      this.pairs.set(pairKey, {
        provider: alert.provider,
        requestedModel: alert.requestedModel,
        servedModel: alert.servedModel,
        count: 1,
        lastSeenAt: alert.at,
        lastUid: alert.uid,
      })
    }

    this.recentAlerts.unshift(alert)
    if (this.recentAlerts.length > MAX_SWAP_RECENT_ALERTS) {
      this.recentAlerts.length = MAX_SWAP_RECENT_ALERTS
    }
  }

  snapshot(): SwapStatsSnapshot {
    const pairs = Array.from(this.pairs.values()).sort(
      (a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt,
    )
    return {
      totalChecked: this.totalChecked,
      totalSwapped: this.totalSwapped,
      pairs: pairs.map((p) => ({ ...p })),
      recentAlerts: this.recentAlerts.map((a) => ({ ...a })),
      updatedAt: this.updatedAt,
    }
  }

  clear(): void {
    this.totalChecked = 0
    this.totalSwapped = 0
    this.pairs.clear()
    this.recentAlerts = []
    this.seenAlertIds.clear()
    this.updatedAt = 0
  }
}

/** 进程内默认有界内存统计实例。 */
const processSwapCollector = new SwapStatsCollector()

export function createSwapAlertEntry(input: {
  provider: string
  uid: string
  requestedModel: string
  servedModel: string
  at?: number
}): SwapAlertEntry {
  const at = input.at ?? Date.now()
  return {
    id: `sw_${at.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    at,
    provider: input.provider,
    uid: input.uid,
    requestedModel: input.requestedModel,
    servedModel: input.servedModel,
  }
}

/** 检查一次模型回包并在本进程统计中落账；命中偷换时返回新告警条目。 */
export function inspectAndRecordModelSwap(input: {
  providerId: string
  uid?: string
  requestedModel: string
  servedModel: string
  extraWhitelist?: readonly string[]
  now?: number
}): SwapAlertEntry | undefined {
  const check = checkSwappedModel(input)
  if (!check.checked) return undefined
  const at = input.now ?? Date.now()
  if (!check.swapped) {
    processSwapCollector.recordChecked(at)
    return undefined
  }
  const alert = createSwapAlertEntry({
    provider: input.providerId,
    uid: input.uid ?? '',
    requestedModel: check.requestedNormalized,
    servedModel: check.servedNormalized,
    at,
  })
  processSwapCollector.recordAlert(alert, { countAsChecked: true })
  return alert
}

export function getLocalSwapStats(): SwapStatsSnapshot {
  return processSwapCollector.snapshot()
}

export function clearLocalSwapStats(): void {
  processSwapCollector.clear()
}

/**
 * 合并 DO 汇总统计与本地进程统计（按告警 ID 去重，防止同进程重复计数）。
 */
export function mergeSwapStats(
  primary: SwapStatsSnapshot | undefined,
  local: SwapStatsSnapshot | undefined,
): SwapStatsSnapshot {
  if (primary === undefined && local === undefined) return emptySwapStats()
  if (primary === undefined) return local!
  if (local === undefined) return primary

  const alertMap = new Map<string, SwapAlertEntry>()
  for (const a of primary.recentAlerts) alertMap.set(a.id, a)
  for (const a of local.recentAlerts) {
    if (!alertMap.has(a.id)) alertMap.set(a.id, a)
  }
  const recentAlerts = Array.from(alertMap.values())
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_SWAP_RECENT_ALERTS)

  // pair 聚合取两者较大计数（单进程同源不重复累加，多 isolate 下 primary 为全量汇聚）
  const pairMap = new Map<string, SwapPairStat>()
  for (const p of primary.pairs) {
    pairMap.set(`${p.provider}|${p.requestedModel}|${p.servedModel}`, { ...p })
  }
  for (const p of local.pairs) {
    const key = `${p.provider}|${p.requestedModel}|${p.servedModel}`
    const cur = pairMap.get(key)
    if (cur === undefined) {
      pairMap.set(key, { ...p })
    } else {
      cur.count = Math.max(cur.count, p.count)
      if (p.lastSeenAt > cur.lastSeenAt) {
        cur.lastSeenAt = p.lastSeenAt
        if (p.lastUid !== '') cur.lastUid = p.lastUid
      }
    }
  }
  const pairs = Array.from(pairMap.values())
    .sort((a, b) => b.count - a.count || b.lastSeenAt - a.lastSeenAt)
    .slice(0, MAX_SWAP_PAIR_KEYS)

  return {
    totalChecked: Math.max(primary.totalChecked, local.totalChecked),
    totalSwapped: Math.max(primary.totalSwapped, local.totalSwapped, recentAlerts.length),
    pairs,
    recentAlerts,
    updatedAt: Math.max(primary.updatedAt, local.updatedAt),
  }
}
