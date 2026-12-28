/**
 * 网关独立中间件注册表与 Hook Pipeline（纯 Web Standard，零 `node:*` / `Buffer` / `process.env`）。
 *
 * ## 跨功能统一处理链顺序契约（与 PR #3 隐私脱敏、PR #6B 意图路由协调对齐）
 *
 * ```
 * 意图路由（路由最外层，failoverDepth === 0）
 *   → Outbound Hooks（order 100..299：history-trim [100] → system-prompt [150] → param-override [200]）
 *   → 按请求启用的机密告警（order 300，纯只读，不改写正文或工具参数）
 *   → 上游传输与网关自愈机制：
 *       1. peekStreamForError（HTTP 200 隐式错误帧预检与换号）
 *       2. 11-128 三阶渐进内容抢救（attemptChannelBlockedRescue）
 *       3. zero-output 零输出越墙自动改道（screenZeroOutputStream）
 *       4. 6004 / 14003 模型降级链（runWithModelFallback）与国际版对偶自适应切换
 *       5. wrapContinuationStream（流式截断自动续写）
 *   → 隐私入站还原（order 100..199，#3 预留挂载槽位）
 *   → Inbound Hooks（order 200..399，仅作用于单次成功上游响应确认产出之后）：
 *       - think-tags [200]（流式跨 chunk / 非流式思考标签 extract ↔ merge）
 *       - swap-detect [300]（单次响应后纯观测，比对最终实际派发模型，绝不干预冷却/熔断/换号）
 *   → streamResponse / nonStreamingResponse（帧翻译、reasoning 回显剥离与 SSE 输出）
 * ```
 *
 * ## 解耦原则
 * - `src/gateway/server.ts` 不承载具体中间件业务逻辑、不保存配置缓存，只做极简的钩子入口调用；
 * - 默认配置下（`config.enabled === false` 且无额外注册自定义钩子），出站/入站入口均 O(1) 返回原对象/原流引用，零额外开销；
 * - `swap-detect` 作为纯观测入站钩子，任何异常均被静默吞并并降级放行，绝不修改响应、绝不绕过限流/冷却/熔断、绝不触发额外换号。
 */

import type { Env } from '../env.js'
import {
  applyHistoryTrim,
  applyParamOverride,
  applySystemPrompt,
  createStreamThinkTagsTransformer,
  defaultGatewayMiddlewareConfig,
  extractModelFromChunkJson,
  extractServedModelFromRawSse,
  inspectAndRecordModelSwap,
  isThinkTagsActiveFor,
  transformNonStreamThinkTags,
  type GatewayMiddlewareConfig,
  type SwapAlertEntry,
} from './middleware.js'
import { ERROR_CHECK_FRAMES, ERROR_HINT_PATTERN, detectErrorFrame, parseSseLine } from './stream.js'
import {
  observeSecrets, readSecretAlertConfig, secretAlertScope,
  type SecretAlertConfig, type SecretAlertKind, type SecretAlertScope,
} from './secret-alert.js'

// ═══════════════════════════════════════════════════════════════════════════
// 统一阶段顺序常量
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 网关各内置及协作中间件的显式顺序锚点（数值越小越先执行）。
 *
 * 预留区间便于 #3（隐私脱敏/还原）与其他扩展以独立钩子按序接入，无需修改 `server.ts` 核心热路径。
 */
export const GATEWAY_HOOK_ORDER = {
  /** 出站：智能上下文瘦身（history-trim）。 */
  OUTBOUND_HISTORY_TRIM: 100,
  /** 出站：系统提示词注入（system-prompt）。 */
  OUTBOUND_SYSTEM_PROMPT: 150,
  /** 出站：请求参数覆写（param-override）。 */
  OUTBOUND_PARAM_OVERRIDE: 200,
  /** 出站：隐私脱敏预留槽位（#3，晚于常规请求改写、早于上游载荷构造与续写）。 */
  OUTBOUND_PRIVACY_SLOT: 300,
  /** 出站：常规改写完成后，只读观测即将发往上游的请求。 */
  OUTBOUND_SECRET_ALERT: 300,

  /** 入站：隐私还原预留槽位（#3，晚于流式续写、早于响应观测与标签互转）。 */
  INBOUND_PRIVACY_SLOT: 100,
  /** 入站：思考标签双向互转（think-tags）。 */
  INBOUND_THINK_TAGS: 200,
  /** 入站：「暗中偷换模型」单次响应纯观测（swap-detect）。 */
  INBOUND_SWAP_DETECT: 300,
} as const

// ═══════════════════════════════════════════════════════════════════════════
// Hook 类型与注册表接口
// ═══════════════════════════════════════════════════════════════════════════

export interface OutboundHookContext {
  providerId: string
  /** 当前派发阶段已剥离前缀后的目标模型名。 */
  model: string
  config: GatewayMiddlewareConfig | undefined
  /** 独立于中间件总开关，仅当前请求持有检测配置和告警回调。 */
  secretAlert?: SecretAlertConfig
  secretAlertScope?: SecretAlertScope
  onSecretAlert?: (kinds: SecretAlertKind[]) => void
}

export interface InboundHookContext {
  config: GatewayMiddlewareConfig
  providerId: string
  /**
   * 最终实际派发给该上游的目标模型名（而非降级/映射前的原始别名）：
   * - 经 `6004`/`14003` 模型降级链后为最终降级目标模型；
   * - 经统一模型映射/聚合路由/裸名别名后为渠道真实模型 ID；
   * - 经国际版自适应或对偶切换后为本轮实际发往上游的 `modelForAttempt`。
   */
  dispatchedModel: string
  uid?: string
  /** 纯观测统计异步上报回调（fire-and-forget，绝不允许抛错或反向干预路由/冷却/换号）。 */
  onModelSwap?: (alert: SwapAlertEntry) => void
}

export interface InboundStreamChunkSession {
  /** 处理单条非错误 SSE 数据帧 JSON 载荷；返回 `null` 表示当前帧被暂存缓冲，不立即下发。 */
  onChunk: (rawData: string) => string | null
  /** 在 `[DONE]` 或上游 EOF 前刷出残留缓冲；返回待追加下发的 JSON 字符串数组。 */
  flush?: () => string[]
  /**
   * 可选快路径判定：当本钩子在当前流剩余部分不再需要检查或改写时返回 `true`。
   * 当所有激活钩子均返回 `true` 时，流包装器直接切入 `Uint8Array` 零拷贝透传以守住 10ms CPU 预算。
   */
  isDone?: () => boolean
}

export interface GatewayOutboundHook {
  phase: 'outbound'
  /** 唯一标识（同 phase + id 重复注册时替换原项）。 */
  id: string
  /** 显式执行顺序（越小越先执行；同 order 按注册先后稳定排序）。 */
  order: number
  /** 快速激活判定；返回 `false` 时跳过执行以保持零额外分配。 */
  isEnabled?: (ctx: OutboundHookContext) => boolean
  /** 请求体变换函数（未改动时应直接返回原引用）。 */
  transform: (body: Record<string, unknown>, ctx: OutboundHookContext) => Record<string, unknown>
}

export interface NonStreamingCompletionLike {
  model?: string
  choices?: Array<{
    message?: {
      content?: string | null
      reasoning_content?: string
      reasoning?: string
      [key: string]: unknown
    }
    [key: string]: unknown
  }>
}

export interface GatewayInboundHook {
  phase: 'inbound'
  /** 唯一标识（同 phase + id 重复注册时替换原项）。 */
  id: string
  /** 显式执行顺序（越小越先执行；同 order 按注册先后稳定排序）。 */
  order: number
  /** 快速激活判定；返回 `false` 时跳过创建流式/非流式会话。 */
  isEnabled?: (ctx: InboundHookContext) => boolean
  /** 为单次成功流式响应创建有状态块处理器。 */
  createStreamSession?: (ctx: InboundHookContext) => InboundStreamChunkSession | undefined
  /** 在非流式响应确认非空且有效产出后执行。 */
  onNonStreaming?: (
    completion: NonStreamingCompletionLike,
    rawSse: string,
    ctx: InboundHookContext,
  ) => void
}

export type GatewayHookDefinition = GatewayOutboundHook | GatewayInboundHook

interface RegisteredEntry<T extends GatewayHookDefinition> {
  hook: T
  seq: number
  builtin: boolean
}

export interface GatewayHookPipeline {
  register(hook: GatewayHookDefinition, options?: { builtin?: boolean }): () => void
  unregister(id: string, phase?: 'outbound' | 'inbound'): boolean
  listOutbound(ctx?: OutboundHookContext): readonly GatewayOutboundHook[]
  listInbound(): readonly GatewayInboundHook[]
  hasCustomOutbound(): boolean
  hasCustomInbound(): boolean
  resetToBuiltins(): void
  clear(): void
}

// ═══════════════════════════════════════════════════════════════════════════
// 内置钩子定义（按显式 order 排序）
// ═══════════════════════════════════════════════════════════════════════════

// 通过同一注册表挂载，只有显式开启告警的请求才选择包含它的管线。
const secretAlertHook: GatewayOutboundHook = {
  phase: 'outbound',
  id: 'secret-alert',
  order: GATEWAY_HOOK_ORDER.OUTBOUND_SECRET_ALERT,
  transform(body, ctx) {
    if (!ctx.secretAlert?.enabled) return body
    try {
      const kinds = observeSecrets(body, ctx.secretAlert, ctx.providerId, ctx.model, ctx.secretAlertScope)
      if (kinds.length) ctx.onSecretAlert?.(kinds)
    } catch {
      // 观测异常不能中断转发，也不打印可能含原文的异常消息。
    }
    return body
  },
}

function createBuiltinHooks(): GatewayHookDefinition[] {
  const historyTrimHook: GatewayOutboundHook = {
    phase: 'outbound',
    id: 'history-trim',
    order: GATEWAY_HOOK_ORDER.OUTBOUND_HISTORY_TRIM,
    isEnabled: (ctx) => ctx.config?.enabled === true && ctx.config.historyTrim.enabled === true,
    transform: (body, ctx) => applyHistoryTrim(body, ctx.config!.historyTrim),
  }

  const systemPromptHook: GatewayOutboundHook = {
    phase: 'outbound',
    id: 'system-prompt',
    order: GATEWAY_HOOK_ORDER.OUTBOUND_SYSTEM_PROMPT,
    isEnabled: (ctx) => ctx.config?.enabled === true && ctx.config.systemPrompt.enabled === true,
    transform: (body, ctx) => applySystemPrompt(body, ctx.providerId, ctx.model, ctx.config!.systemPrompt),
  }

  const paramOverrideHook: GatewayOutboundHook = {
    phase: 'outbound',
    id: 'param-override',
    order: GATEWAY_HOOK_ORDER.OUTBOUND_PARAM_OVERRIDE,
    isEnabled: (ctx) => ctx.config?.enabled === true && ctx.config.paramOverride.enabled === true,
    transform: (body, ctx) => applyParamOverride(body, ctx.providerId, ctx.model, ctx.config!.paramOverride),
  }

  const thinkTagsHook: GatewayInboundHook = {
    phase: 'inbound',
    id: 'think-tags',
    order: GATEWAY_HOOK_ORDER.INBOUND_THINK_TAGS,
    isEnabled: (ctx) => isThinkTagsActiveFor(ctx.config, ctx.providerId, ctx.dispatchedModel),
    createStreamSession: (ctx) => {
      const tx = createStreamThinkTagsTransformer(ctx.config.thinkTags.mode)
      return {
        onChunk: (rawData) => tx.transformChunk(rawData),
        flush: () => tx.flush(),
        isDone: () => tx.isPassthrough(),
      }
    },
    onNonStreaming: (completion, _rawSse, ctx) => {
      transformNonStreamThinkTags(completion, ctx.config.thinkTags.mode)
    },
  }

  const swapDetectHook: GatewayInboundHook = {
    phase: 'inbound',
    id: 'swap-detect',
    order: GATEWAY_HOOK_ORDER.INBOUND_SWAP_DETECT,
    isEnabled: (ctx) => ctx.config.enabled === true && ctx.config.swapDetect.enabled === true,
    createStreamSession: (ctx) => {
      // 单次成功响应内仅对首个含非空 `model` 字段的非错误数据帧观测比对一次；
      // 纯观测只读：绝不修改帧、绝不抛错、绝不触发换号或冷却。
      let checked = false
      return {
        onChunk: (rawData) => {
          if (!checked) {
            const servedModel = extractModelFromChunkJson(rawData)
            if (servedModel !== '') {
              checked = true
              runSwapObservation(ctx, servedModel)
            }
          }
          return rawData
        },
        isDone: () => checked,
      }
    },
    onNonStreaming: (completion, rawSse, ctx) => {
      const servedModel =
        extractServedModelFromRawSse(rawSse) ||
        (typeof completion.model === 'string' ? completion.model.trim() : '')
      if (servedModel !== '') {
        runSwapObservation(ctx, servedModel)
      }
    },
  }

  return [historyTrimHook, systemPromptHook, paramOverrideHook, secretAlertHook, thinkTagsHook, swapDetectHook]
}

function runSwapObservation(ctx: InboundHookContext, servedModel: string): void {
  try {
    const alert = inspectAndRecordModelSwap({
      providerId: ctx.providerId,
      ...(ctx.uid !== undefined ? { uid: ctx.uid } : {}),
      requestedModel: ctx.dispatchedModel,
      servedModel,
      extraWhitelist: ctx.config.swapDetect.extraWhitelist,
    })
    if (alert !== undefined) {
      console.warn(
        `[swap-detect] 疑似暗中偷换模型（仅观测，不改道/不罚号） provider=${alert.provider} uid=${alert.uid || '-'} dispatched=${alert.requestedModel} served=${alert.servedModel}`,
      )
      ctx.onModelSwap?.(alert)
    }
  } catch {
    // 纯观测统计异常绝不影响主响应链路
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 注册表实例构造与全局默认管线
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 创建独立管线。默认预注册常规钩子与按请求选择的机密告警，传 `{ includeBuiltins: false }` 可创建空管线。
 */
export function createGatewayHookPipeline(options?: { includeBuiltins?: boolean }): GatewayHookPipeline {
  let nextSeq = 1
  const outboundEntries = new Map<string, RegisteredEntry<GatewayOutboundHook>>()
  const inboundEntries = new Map<string, RegisteredEntry<GatewayInboundHook>>()
  let sortedOutbound: GatewayOutboundHook[] = []
  let outboundWithAlert: GatewayOutboundHook[] = []
  let sortedInbound: GatewayInboundHook[] = []
  let customOutboundCount = 0
  let customInboundCount = 0

  const rebuildOutbound = (): void => {
    const arr = Array.from(outboundEntries.values())
    arr.sort((a, b) => a.hook.order - b.hook.order || a.seq - b.seq)
    outboundWithAlert = arr.map((e) => e.hook)
    sortedOutbound = outboundWithAlert.filter((hook) => hook !== secretAlertHook)
    customOutboundCount = arr.reduce((acc, e) => acc + (e.builtin ? 0 : 1), 0)
  }

  const rebuildInbound = (): void => {
    const arr = Array.from(inboundEntries.values())
    arr.sort((a, b) => a.hook.order - b.hook.order || a.seq - b.seq)
    sortedInbound = arr.map((e) => e.hook)
    customInboundCount = arr.reduce((acc, e) => acc + (e.builtin ? 0 : 1), 0)
  }

  const register = (hook: GatewayHookDefinition, opts?: { builtin?: boolean }): (() => void) => {
    const builtin = opts?.builtin === true
    const seq = nextSeq++
    if (hook.phase === 'outbound') {
      outboundEntries.set(hook.id, { hook, seq, builtin })
      rebuildOutbound()
    } else {
      inboundEntries.set(hook.id, { hook, seq, builtin })
      rebuildInbound()
    }
    return () => {
      if (hook.phase === 'outbound') {
        const cur = outboundEntries.get(hook.id)
        if (cur !== undefined && cur.seq === seq) {
          outboundEntries.delete(hook.id)
          rebuildOutbound()
        }
      } else {
        const cur = inboundEntries.get(hook.id)
        if (cur !== undefined && cur.seq === seq) {
          inboundEntries.delete(hook.id)
          rebuildInbound()
        }
      }
    }
  }

  const unregister = (id: string, phase?: 'outbound' | 'inbound'): boolean => {
    let removed = false
    if (phase === undefined || phase === 'outbound') {
      if (outboundEntries.delete(id)) {
        rebuildOutbound()
        removed = true
      }
    }
    if (phase === undefined || phase === 'inbound') {
      if (inboundEntries.delete(id)) {
        rebuildInbound()
        removed = true
      }
    }
    return removed
  }

  const clear = (): void => {
    outboundEntries.clear()
    inboundEntries.clear()
    sortedOutbound = []
    outboundWithAlert = []
    sortedInbound = []
    customOutboundCount = 0
    customInboundCount = 0
  }

  const resetToBuiltins = (): void => {
    clear()
    for (const h of createBuiltinHooks()) {
      register(h, { builtin: true })
    }
  }

  if (options?.includeBuiltins !== false) {
    resetToBuiltins()
  }

  return {
    register,
    unregister,
    listOutbound: (ctx) => ctx?.secretAlert?.enabled === true ? outboundWithAlert : sortedOutbound,
    listInbound: () => sortedInbound,
    hasCustomOutbound: () => customOutboundCount > 0,
    hasCustomInbound: () => customInboundCount > 0,
    resetToBuiltins,
    clear,
  }
}

/** 网关默认全局 Hook Pipeline 实例。 */
export const defaultGatewayHookPipeline: GatewayHookPipeline = createGatewayHookPipeline()

/** 向默认网关管线注册一个出站或入站钩子，返回卸载函数。 */
export function registerGatewayHook(hook: GatewayHookDefinition): () => void {
  return defaultGatewayHookPipeline.register(hook)
}

/** 从默认网关管线移除指定 ID 的钩子。 */
export function unregisterGatewayHook(id: string, phase?: 'outbound' | 'inbound'): boolean {
  return defaultGatewayHookPipeline.unregister(id, phase)
}

/** 列出当前默认网关管线已按 `order` 排序的全部出站/入站钩子。 */
export function listGatewayHooks(pipeline: GatewayHookPipeline = defaultGatewayHookPipeline): {
  outbound: readonly GatewayOutboundHook[]
  inbound: readonly GatewayInboundHook[]
} {
  return {
    outbound: pipeline.listOutbound(),
    inbound: pipeline.listInbound(),
  }
}

/** 将默认网关管线恢复为初始内置钩子集合（供测试清理隔离状态使用）。 */
export function resetGatewayHooks(): void {
  defaultGatewayHookPipeline.resetToBuiltins()
}

// ═══════════════════════════════════════════════════════════════════════════
// 配置短 TTL 缓存与入站上下文构造（从 server.ts 彻底解耦）
// ═══════════════════════════════════════════════════════════════════════════

const GATEWAY_MIDDLEWARE_TTL_MS = 10_000
let gatewayMiddlewareConfigCache:
  | { poolNs: unknown; at: number; value: GatewayMiddlewareConfig }
  | undefined

export function resetGatewayMiddlewareConfigCache(): void {
  gatewayMiddlewareConfigCache = undefined
}

export function setGatewayMiddlewareConfigCache(
  env: Env,
  config: GatewayMiddlewareConfig,
  now = Date.now(),
): void {
  gatewayMiddlewareConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: config }
}

export async function readGatewayMiddlewareConfig(
  env: Env,
  now = Date.now(),
): Promise<GatewayMiddlewareConfig> {
  if (
    gatewayMiddlewareConfigCache !== undefined &&
    gatewayMiddlewareConfigCache.poolNs === env.ACCOUNT_POOL &&
    now - gatewayMiddlewareConfigCache.at <
      (gatewayMiddlewareConfigCache.value.enabled ? GATEWAY_MIDDLEWARE_TTL_MS : 60_000)
  ) {
    return gatewayMiddlewareConfigCache.value
  }
  if (env.ACCOUNT_POOL === undefined) return defaultGatewayMiddlewareConfig()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const probe = cnPool as { getGatewayMiddlewareConfig?: () => Promise<GatewayMiddlewareConfig> }
    if (typeof probe.getGatewayMiddlewareConfig !== 'function') {
      return defaultGatewayMiddlewareConfig()
    }
    const cfg = await probe.getGatewayMiddlewareConfig()
    gatewayMiddlewareConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: cfg }
    return cfg
  } catch {
    return defaultGatewayMiddlewareConfig()
  }
}

/** 同一请求在切换渠道或降级时沿用首次取得的告警配置。 */
export async function createOutboundHookContext(
  env: Env, providerId: string, model: string, request: Request,
): Promise<OutboundHookContext> {
  const scope = secretAlertScope(request)
  const [config, secretAlert] = await Promise.all([readGatewayMiddlewareConfig(env), scope?.config ?? readSecretAlertConfig(env)])
  if (scope) scope.config = secretAlert
  return { providerId, model, config, secretAlert, secretAlertScope: scope }
}

/**
 * 构造单次成功上游响应对应的入站钩子上下文。
 *
 * 当总开关及所有响应侧钩子均关闭（且无额外注册自定义入站钩子）时返回 `undefined`，
 * 确保热路径零包装、零对象分配。
 */
export function createInboundHookContext(input: {
  env: Env
  config: GatewayMiddlewareConfig | undefined
  providerId: string
  /** 最终实际派发给上游的目标模型名（降级/别名解析/自适应切换后的模型）。 */
  dispatchedModel: string
  uid?: string
  ctx?: ExecutionContext
  pipeline?: GatewayHookPipeline
}): InboundHookContext | undefined {
  const { env, config, providerId, dispatchedModel, uid, ctx } = input
  const pipeline = input.pipeline ?? defaultGatewayHookPipeline
  const effectiveConfig = config ?? defaultGatewayMiddlewareConfig()

  // 快速短路：未注册任何自定义入站钩子且总开关或两个内置入站能力均关闭 ⇒ 直接返回 undefined
  if (!pipeline.hasCustomInbound()) {
    if (!effectiveConfig.enabled) return undefined
    if (!effectiveConfig.thinkTags.enabled && !effectiveConfig.swapDetect.enabled) return undefined
  }

  const candidate: InboundHookContext = {
    config: effectiveConfig,
    providerId,
    dispatchedModel,
    ...(uid !== undefined ? { uid } : {}),
    onModelSwap: (alert) => {
      if (env.ACCOUNT_POOL === undefined) return
      try {
        const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn')) as {
          recordSwapAlert?: (a: SwapAlertEntry) => Promise<void>
        }
        if (typeof cnPool.recordSwapAlert !== 'function') return
        const task = cnPool.recordSwapAlert(alert).catch(() => {})
        if (ctx !== undefined) ctx.waitUntil(task)
        else void task
      } catch {
        // 统计上报异常不影响主链路
      }
    },
  }

  // 进一步检查本请求是否确实命中至少一个激活入站钩子（例如 thinkTags 仅限定其他 provider 时）
  const hasAnyActive = pipeline
    .listInbound()
    .some((hook) => hook.isEnabled === undefined || hook.isEnabled(candidate))
  return hasAnyActive ? candidate : undefined
}

// ═══════════════════════════════════════════════════════════════════════════
// 三大执行入口：Outbound / Stream Inbound / Non-Streaming Inbound
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 按显式 `order` 顺序执行出站请求侧钩子链。
 *
 * 默认关闭（`config.enabled !== true` 且未注册自定义出站钩子）时首行 O(1) 原引用返回，零行为变更与零开销。
 */
export function runOutboundHooks(
  body: Record<string, unknown>,
  ctx: OutboundHookContext,
  pipeline: GatewayHookPipeline = defaultGatewayHookPipeline,
): Record<string, unknown> {
  if (ctx.config?.enabled !== true && ctx.secretAlert?.enabled !== true && !pipeline.hasCustomOutbound()) {
    return body
  }
  let current = body
  for (const hook of pipeline.listOutbound(ctx)) {
    if (hook.isEnabled !== undefined && !hook.isEnabled(ctx)) continue
    current = hook.transform(current, ctx)
  }
  return current
}

/** 轻量校验前几帧是否疑似错误帧，防止把上游错误帧喂给 `think-tags` 或 `swap-detect`。 */
function isErrorChunkPayload(rawData: string): boolean {
  if (!ERROR_HINT_PATTERN.test(rawData)) return false
  try {
    const parsed = JSON.parse(rawData) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return detectErrorFrame(parsed as Record<string, unknown>) !== undefined
  } catch {
    return false
  }
}

/**
 * 按显式 `order` 顺序为单次成功流式响应包装入站钩子链（位于上游自愈与 `wrapContinuationStream` 之后、`streamResponse` 之前）。
 *
 * ## 零开销与安全保证
 * 1. `ctx === undefined` 或没有任何激活的流式入站钩子时，O(1) 直接返回原始 `upstreamBody` 引用；
 * 2. 跳过错误帧：若流内出现上游业务/网关错误帧，原样透传给下游 `streamResponse`，不触发 `swap-detect` 或 `think-tags`；
 * 3. 全钩子完成快路径：所有激活钩子的 `isDone()` 均为 `true`（如仅开启 `swap-detect` 且首帧已完成比对）时，
 *    自动切换为 `Uint8Array` 零拷贝直通，守住 Cloudflare Workers 10ms CPU 预算；
 * 4. 单钩子异常容错隔离：任意钩子内部异常只打警告并降级原帧放行，绝不中断流输出。
 */
export function wrapInboundStreamHooks(
  upstreamBody: ReadableStream<Uint8Array>,
  ctx: InboundHookContext | undefined,
  pipeline: GatewayHookPipeline = defaultGatewayHookPipeline,
): ReadableStream<Uint8Array> {
  if (ctx === undefined) return upstreamBody

  const sessions: Array<{ id: string; session: InboundStreamChunkSession }> = []
  for (const hook of pipeline.listInbound()) {
    if (hook.createStreamSession === undefined) continue
    if (hook.isEnabled !== undefined && !hook.isEnabled(ctx)) continue
    const session = hook.createStreamSession(ctx)
    if (session !== undefined) {
      sessions.push({ id: hook.id, session })
    }
  }
  if (sessions.length === 0) return upstreamBody

  const allSessionsDone = (): boolean =>
    sessions.every((entry) => entry.session.isDone !== undefined && entry.session.isDone())

  const runChunkThroughSessions = (initialData: string, startIndex = 0): string | null => {
    let cur: string | null = initialData
    for (let i = startIndex; i < sessions.length; i += 1) {
      if (cur === null) return null
      const { id, session } = sessions[i]!
      try {
        cur = session.onChunk(cur)
      } catch (err) {
        console.warn(
          `[hook-pipeline] 入站流式钩子「${id}」执行异常，已降级透传：`,
          err instanceof Error ? err.message : String(err),
        )
      }
    }
    return cur
  }

  const flushSessions = (emit: (dataJson: string) => void): void => {
    for (let i = 0; i < sessions.length; i += 1) {
      const { id, session } = sessions[i]!
      if (session.flush === undefined) continue
      let flushed: string[] = []
      try {
        flushed = session.flush()
      } catch (err) {
        console.warn(
          `[hook-pipeline] 入站流式钩子「${id}」flush 异常，已忽略：`,
          err instanceof Error ? err.message : String(err),
        )
        continue
      }
      for (const item of flushed) {
        const passed = runChunkThroughSessions(item, i + 1)
        if (passed !== null) emit(passed)
      }
    }
  }

  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = upstreamBody.getReader()
      activeReader = reader
      const decoder = new TextDecoder()
      const encoder = new TextEncoder()
      let buffer = ''
      let frameSeq = 0
      let directPassthrough = false
      let flushed = false

      const enqueueText = (text: string): void => {
        if (text !== '') controller.enqueue(encoder.encode(text))
      }

      const emitChunk = (dataJson: string): void => {
        enqueueText(`data: ${dataJson}\n\n`)
      }

      const processLine = (line: string): void => {
        const trimmed = line.trim()
        if (trimmed === '') return
        if (trimmed.startsWith(':')) {
          enqueueText(`${trimmed}\n\n`)
          return
        }
        const frame = parseSseLine(line)
        if (frame.kind === 'done') {
          if (!flushed) {
            flushed = true
            flushSessions(emitChunk)
          }
          enqueueText('data: [DONE]\n\n')
          return
        }
        if (frame.kind === 'chunk' && frame.data !== undefined) {
          frameSeq += 1
          if (frameSeq <= ERROR_CHECK_FRAMES && isErrorChunkPayload(frame.data)) {
            // 错误帧原样透传给下游 streamResponse，绝不进入 swap-detect / think-tags
            emitChunk(frame.data)
            return
          }
          const transformed = runChunkThroughSessions(frame.data)
          if (transformed !== null) {
            emitChunk(transformed)
          }
          return
        }
        if (frame.kind === 'error') {
          // 非 JSON 异常行原样透传，保留下游 streamResponse 的严格报错语义
          enqueueText(`${trimmed}\n\n`)
          return
        }
        // event:/id:/retry: 等其它元行透传
        enqueueText(`${line}\n`)
      }

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            if (!directPassthrough) {
              buffer += decoder.decode()
              if (buffer !== '') {
                for (const line of buffer.split('\n')) {
                  processLine(line)
                }
                buffer = ''
              }
              if (!flushed) {
                flushed = true
                flushSessions(emitChunk)
              }
            }
            break
          }
          if (value === undefined) continue

          if (directPassthrough) {
            controller.enqueue(value)
            continue
          }

          // 末字节 < 0x80（单字节 ASCII，常见 SSE 以 `\n` 结尾）时保证 TextDecoder 内部无挂起的多字节 UTF-8 前缀
          const endsOnAsciiBoundary = value.byteLength === 0 || value[value.byteLength - 1]! < 0x80
          buffer += decoder.decode(value, { stream: true })
          let start = 0
          let nl = buffer.indexOf('\n', start)
          while (nl >= 0) {
            const line = buffer.slice(start, nl)
            start = nl + 1
            processLine(line)
            if (endsOnAsciiBoundary && allSessionsDone()) {
              // 所有激活钩子已完成职责且解码器无挂起多字节，刷出本块未扫描尾部并切入零拷贝直通
              const tail = buffer.slice(start)
              buffer = ''
              if (tail !== '') enqueueText(tail)
              directPassthrough = true
              break
            }
            nl = buffer.indexOf('\n', start)
          }
          if (!directPassthrough) {
            buffer = start > 0 ? buffer.slice(start) : buffer
          }
        }
        controller.close()
      } catch (err) {
        controller.error(err)
      } finally {
        activeReader = undefined
        try {
          reader.releaseLock()
        } catch {
          // 忽略
        }
      }
    },
    cancel(reason) {
      if (activeReader !== undefined) {
        return activeReader.cancel(reason)
      }
      return upstreamBody.cancel(reason)
    },
  })
}

/**
 * 按显式 `order` 顺序执行非流式入站钩子链（仅在非流式响应通过 `isEmptyAssistantTurn` 校验确认有效产出后调用）。
 */
export function runNonStreamingHooks<T extends NonStreamingCompletionLike>(
  completion: T,
  rawSse: string,
  ctx: InboundHookContext | undefined,
  pipeline: GatewayHookPipeline = defaultGatewayHookPipeline,
): T {
  if (ctx === undefined) return completion
  for (const hook of pipeline.listInbound()) {
    if (hook.onNonStreaming === undefined) continue
    if (hook.isEnabled !== undefined && !hook.isEnabled(ctx)) continue
    try {
      hook.onNonStreaming(completion, rawSse, ctx)
    } catch (err) {
      console.warn(
        `[hook-pipeline] 入站非流式钩子「${hook.id}」执行异常，已忽略：`,
        err instanceof Error ? err.message : String(err),
      )
    }
  }
  return completion
}
