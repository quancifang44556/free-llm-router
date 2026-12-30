/**
 * 模型目录：从上游 `/v3/config` 拉取并转成 OpenAI 兼容形状。
 *
 * ⚠️ 上游**没有** OpenAI 式的 `/v1/models`；目录在 `/v3/config`。
 */

import { resolveUpstream, type Env } from '../env.js'
import { resolveEffectiveCredits } from '../pool/expiry.js'
import { isActive, type AccountState } from '../pool/state.js'
import { DEFAULT_PROVIDER } from '../providers/index.js'
import { catalogHeaders } from '../upstream/headers.js'

/** 模型目录单条（OpenAI 兼容形状）。 */
export interface OpenAiModel {
  id: string
  object: 'model'
  created: number
  owned_by: string
  name?: string
  /**
   * 上下文窗口（上游 `maxInputTokens`）。
   *
   * ⚠️ 之前这里**丢掉了**这个字段（只留 id/name），导致面板显示「—」、
   * 客户端也拿不到真实的上下文预算。上游 `/v3/config` 本来就下发它，
   * 白丢是自己的问题。
   */
  contextWindow?: number
  /** 单次输出上限（上游 `maxOutputTokens`）。 */
  maxOutput?: number
  /** 是否接受图片输入（上游 `supportsImages`）。 */
  supportsImage?: boolean
  /** 是否支持工具调用（上游 `supportsToolCall`）。 */
  supportsToolCall?: boolean
  /** 是否支持推理（上游 `supportsReasoning`）。 */
  supportsReasoning?: boolean
  /**
   * 可选的思考档位（上游 `reasoning.supportedEfforts`，如 `['low','high','max']`）。
   *
   * ⚠️ 只有上游**明确列出**档位的模型才带；只给 `reasoning.effort`/`defaultEffort`
   * 的模型是固定档位，客户端选了也不会改变上游实际跑的档位，故不宣告。
   * DSH 等客户端只给声明了档位的模型开「推理努力」选择器，否则一律报不支持。
   */
  reasoningEfforts?: string[]
  /** 默认思考档位（上游 `reasoning.defaultEffort`，缺省回落 `reasoning.effort`）。 */
  defaultEffort?: string
  /** 能否关闭思考（上游 `reasoning.canDisableThinking`；只认显式布尔）。 */
  canDisableThinking?: boolean
  /** 是否默认模型（上游 `isDefault`）。 */
  isDefault?: boolean
  /** 厂商（上游 `vendor`）。 */
  vendor?: string
  /**
   * **计费倍率**（上游 `credits`，如 `"x0.21"`）。
   *
   * ⚠️⚠️ 这是**上游真实下发**的字段 —— 我一开始不知道它存在，
   * 于是从**模型名**里正则抠 `· x0.05` 这种后缀，结果 46 个模型里
   * **39 个抠不到**（名字里根本没写），面板显示成一片「未标注」。
   * 数据一直都在，只是没人读它。
   */
  credits?: string
}

function creditTierOf(account: AccountState): number {
  const raw = account as unknown as Record<string, unknown>
  const credits = typeof raw.credits === 'number' && Number.isFinite(raw.credits) ? raw.credits : undefined
  if (credits !== undefined && credits > 0) return 0
  if (credits === undefined) return 1
  const samples = Array.isArray(raw.samples) ? raw.samples : []
  if (credits === 0 && samples.length === 0) return 2
  return 3
}

function isAccountSelectable(account: AccountState, now: number): boolean {
  if (account.disabled || account.needsRelogin === true) return false
  const raw = account as unknown as Record<string, unknown>
  const deadlines = [
    account.until,
    typeof raw.hardUntil === 'number' ? raw.hardUntil : 0,
    account.breakerUntil,
    account.degradeUntil,
    account.restrictedUntil,
  ]
  for (const d of deadlines) {
    if (typeof d === 'number' && isActive(d, now)) return false
  }
  return true
}

/**
 * 从账号池挑选最优健康账号凭据（跳过停用、冷却、熔断、受限与降权账号，并优先选有积分或未知积分账号）。
 */
export async function pickCredential(
  env: Env,
  realm: string,
  /**
   * 只要该供应商的账号。
   *
   * ⚠️ 这个过滤是**必须**的（实测踩到）：不带它时，一个「有 cline 账号、
   * 没有 workbuddy 账号」的部署会把 cline 的凭据拿去打 WorkBuddy 的端点，
   * 报的是上游 401 —— 看起来像「凭据坏了」，实际是选错了账号。
   */
  providerId = DEFAULT_PROVIDER,
): Promise<{
  uid: string
  credential: { accessToken: string; enterpriseId?: string; extras?: Record<string, string> }
} | undefined> {
  const now = Date.now()
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  const accounts = await pool.listAccounts(realm, now)

  const candidates = accounts
    .map((account, index) => ({ account, index, tier: creditTierOf(account) }))
    .filter(({ account }) => (account.provider ?? DEFAULT_PROVIDER) === providerId && isAccountSelectable(account, now))
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.tier === 0) {
        const effA = resolveEffectiveCredits(a.account, now)
        const effB = resolveEffectiveCredits(b.account, now)
        const expDiff = effB.expiring - effA.expiring
        if (expDiff !== 0) return expDiff
        const credDiff = effB.credits - effA.credits
        if (credDiff !== 0) return credDiff
      }
      return a.index - b.index
    })

  for (const { account } of candidates) {
    const credential = (await pool.getCredential(account.uid)) as {
      accessToken?: string
      enterpriseId?: string
      enterprise_id?: string
      extras?: Record<string, string>
    } | undefined
    if (credential !== undefined && typeof credential.accessToken === 'string' && credential.accessToken !== '') {
      const enterpriseId = (
        credential.enterpriseId ??
        credential.enterprise_id ??
        credential.extras?.enterpriseId ??
        credential.extras?.enterprise_id ??
        ''
      ).trim()
      return {
        uid: account.uid,
        credential: {
          accessToken: credential.accessToken,
          ...(enterpriseId !== '' ? { enterpriseId } : {}),
          extras: credential.extras,
        },
      }
    }
  }
  return undefined
}

/**
 * 构造目录读取的账号身份头（同步自 `dsh-connect-workbuddy` `94efc8f`，issue #303）。
 *
 * - `/v3/config` 按账号作答：企业成员账号若不带企业头会被网关降级答成个人名册；
 * - **成套发送纪律**：实测只发 `X-Enterprise-Id` 不发 `X-User-Id` 会返回空的 `cli` 名册（比不发更糟），
 *   故只有 `uid` 与 `enterpriseId` 同时非空时才一并附带 `X-Enterprise-Id` 与 `X-Tenant-Id`；
 * - 个人账号（无 `enterpriseId`）不发送任何企业头，也绝不编造 `X-No-Enterprise-Id`。
 */
export function catalogIdentityHeaders(input: {
  uid?: string
  enterpriseId?: string
  extras?: Record<string, string>
}): Record<string, string> {
  const bareUid = (input.uid ?? '').replace(/^workbuddy:/, '').trim()
  if (bareUid === '') return {}
  const eid = (
    input.enterpriseId ??
    input.extras?.enterpriseId ??
    input.extras?.enterprise_id ??
    ''
  ).trim()
  return {
    'X-User-Id': bareUid,
    ...(eid !== '' ? { 'X-Enterprise-Id': eid, 'X-Tenant-Id': eid } : {}),
  }
}

/**
 * 拉取模型目录。
 *
 * 目录响应几十 KB，这里允许整体解析 —— 它是**一次性**调用，
 * 不在流式回答的热路径上（那条路径绝不能缓冲）。
 */
export async function listModels(
  ctx: {
    uid: string
    accessToken: string
    enterpriseId?: string
    extras?: Record<string, string>
  },
  env: Env,
): Promise<OpenAiModel[]> {
  const bases = resolveUpstream(env)
  const eid = (
    ctx.enterpriseId ??
    ctx.extras?.enterpriseId ??
    ctx.extras?.enterprise_id ??
    ''
  ).trim()
  const headers = catalogHeaders({
    uid: ctx.uid,
    accessToken: ctx.accessToken,
    realm: bases.chat.includes('workbuddy.ai') ? 'global' : 'cn',
    ...(eid !== '' ? { enterpriseId: eid } : {}),
  })

  const res = await fetch(`${bases.chat}/v3/config`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(20_000),
  })

  if (!res.ok) throw new Error(`模型目录拉取失败：http=${res.status}`)
  const payload = (await res.json()) as unknown
  return extractModels(payload)
}

/**
 * 从 `/v3/config` 响应里提取模型（**纯函数**，便于单测）。
 *
 * ## ⚠️ 路径是本文件最容易搞错的地方（已实测踩过一次）
 *
 * CN 域 `/v3/config` 的真实形状是 **`data.models[]`**（单层），
 * 实测返回 **54 个模型**。最初按 `data.data.models`（双层）去取，
 * 线上表现为 `GET /v1/models` **HTTP 200 但 models 为空数组** ——
 * 没有报错、没有提示，只是「看起来这个账号没有模型」，极难排查。
 *
 * 双层形态确实存在于**另一**端点家族（global 域企业端点），
 * 故这里同时兼容两种：先试 `data.models`，没有再看 `data.data.models`。
 */
export function extractModels(payload: unknown): OpenAiModel[] {
  if (payload === null || typeof payload !== 'object') return []
  const root = payload as Record<string, unknown>
  const data = root.data
  if (data === null || typeof data !== 'object') return []
  const outer = data as Record<string, unknown>

  // ① CN 域当前形态：data.models[]（已实测）
  const direct = outer.models
  if (Array.isArray(direct)) return mapModels(direct)

  // ② 兼容双层形态：data.data.models[]
  const inner = outer.data
  if (inner !== null && typeof inner === 'object') {
    const nested = (inner as Record<string, unknown>).models
    if (Array.isArray(nested)) return mapModels(nested)
  }

  return []
}

/** 档位名的合法形态（防止上游脏数据把奇怪的字符串塞进客户端配置）。 */
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,15}$/

/**
 * 解析上游 `reasoning` 对象（`/v3/config` 的 `data.models[].reasoning`）。
 *
 * 形如 `{"defaultEffort":"high","supportedEfforts":["low","high","max"],"summary":"auto"}`
 *（workbuddy2api-hub 内置目录与官方客户端缓存的同一形状）。
 */
export function parseReasoning(raw: unknown): Pick<OpenAiModel, 'reasoningEfforts' | 'defaultEffort' | 'canDisableThinking'> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const r = raw as Record<string, unknown>
  const out: Pick<OpenAiModel, 'reasoningEfforts' | 'defaultEffort' | 'canDisableThinking'> = {}
  if (Array.isArray(r.supportedEfforts)) {
    const efforts: string[] = []
    for (const e of r.supportedEfforts) {
      if (typeof e !== 'string') continue
      const name = e.trim().toLowerCase()
      if (EFFORT_NAME.test(name) && !efforts.includes(name)) efforts.push(name)
    }
    if (efforts.length > 0) out.reasoningEfforts = efforts
  }
  const def = typeof r.defaultEffort === 'string' ? r.defaultEffort : typeof r.effort === 'string' ? r.effort : undefined
  if (def !== undefined && EFFORT_NAME.test(def.trim().toLowerCase())) out.defaultEffort = def.trim().toLowerCase()
  if (typeof r.canDisableThinking === 'boolean') out.canDisableThinking = r.canDisableThinking
  return out
}

/**
 * 媒体生成与语音类非对话模型标签（用于从 `/v3/config` 对话模型目录中剔除非 chat 模型）。
 *
 * 为什么必须过滤：上游 `/v3/config` 会混入生图、生视频、TTS/STT 等多模态任务模型，
 * 暴露到 `/v1/chat/completions` 目录后，客户端误选会触发上游协议不兼容或直接报错。
 */
export const MEDIA_TAGS: ReadonlySet<string> = new Set([
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'image-to-video',
  'text-to-speech',
  'speech-to-text',
])

/** 已知非对话模型的精确 ID 黑名单（小写匹配）。 */
export const NON_CHAT_MODEL_IDS: ReadonlySet<string> = new Set([
  'wb-lite',
  'hy-image-3.5',
  'kling-video-v3',
])

/** 已知非对话模型的 ID 前缀黑名单（补全/内部路由占位及图像/视频媒体模型）。 */
export const NON_CHAT_MODEL_PREFIXES: readonly string[] = [
  'codewise-',
  'completion-',
  'default-',
  'minimax-video-',
  'kling-video-',
  'pixverse-video-',
  'hy-image-',
  'hunyuan-image-',
  'minimax-image-',
  'kling-image-',
  'custom-model-happywan',
]

/** 已知非对话模型的 ID 后缀黑名单（图像与代码补全模型）。 */
export const NON_CHAT_MODEL_SUFFIXES: readonly string[] = [
  '-image-alpha',
  '-image-alpha-edit',
  '-taco-completion',
]

/** 提取模型元数据对象上的全部标签字符串（兼容 `tags` / `capabilities` / `modalities` / `type` / `category`）。 */
function collectModelTags(raw: Record<string, unknown>): string[] {
  const out: string[] = []
  const pushStr = (v: unknown): void => {
    if (typeof v === 'string' && v.trim() !== '') out.push(v.trim().toLowerCase())
  }
  for (const field of ['tags', 'capabilities', 'modalities'] as const) {
    const val = raw[field]
    if (!Array.isArray(val)) continue
    for (const item of val) {
      if (typeof item === 'string') {
        pushStr(item)
      } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>
        pushStr(obj.name)
        pushStr(obj.code)
        pushStr(obj.id)
      }
    }
  }
  for (const field of ['tag', 'type', 'category', 'modelType', 'modality'] as const) {
    pushStr(raw[field])
  }
  return out
}

/**
 * 判断一条模型（ID 字符串或 `/v3/config` 原始对象）是否应从对话模型目录中过滤掉。
 *
 * - 命中 `MEDIA_TAGS` 任一媒体/语音标签 ⇒ 过滤；
 * - 命中 `NON_CHAT_MODEL_IDS` / `NON_CHAT_MODEL_PREFIXES` / `NON_CHAT_MODEL_SUFFIXES` ⇒ 过滤；
 * - 丢弃 `-x` 变体，**保留 `-sg` 变体**（国际版 `deepseek-v4.1-flash-sg` 属于有效对话模型）。
 */
export function isNonChatModel(raw: string | Record<string, unknown>): boolean {
  const id = typeof raw === 'string' ? raw : typeof raw.id === 'string' ? raw.id : ''
  const lower = id.trim().toLowerCase()
  if (lower === '') return true
  if (NON_CHAT_MODEL_IDS.has(lower)) return true
  if (NON_CHAT_MODEL_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true
  if (NON_CHAT_MODEL_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true
  // 仅丢 `-x` 内部实验变体，明确保留 `-sg` 区域变体
  if (lower.endsWith('-x')) return true
  if (typeof raw !== 'string') {
    if (raw.videoGeneration === true || raw.imageGeneration === true) return true
    for (const tag of collectModelTags(raw)) {
      if (MEDIA_TAGS.has(tag)) return true
    }
  }
  return false
}

/** 是否为 `deepseek-v4.1-flash` 或其区域变体（如 `deepseek-v4.1-flash-sg`）。 */
export function isDeepseekV41FlashModel(id: string): boolean {
  const trimmed = id.trim()
  const slash = trimmed.lastIndexOf('/')
  const bare = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim().toLowerCase()
  return bare === 'deepseek-v4.1-flash' || bare === 'deepseek-v4.1-flash-sg'
}

/**
 * 规整单个思考档位名（小写去空白，并将 `deepseek-v4.1-flash` 的 `max` 映射为 `xhigh`）。
 *
 * 原因：上游 `/v3/config` 下发 `supportedEfforts: ['low', 'high', 'max']`，但实测客户端侧与部分链路下
 * `max` 会被忽略或不稳定，`xhigh` 才是该模型各客户端最稳定的最强有效思考档位；
 * 仅对 `deepseek-v4.1-flash`（含 `-sg`）做 `max → xhigh`，不误伤其他模型。
 */
export function normalizeWorkbuddyReasoningEffort(model: string, effort: string): string {
  const norm = effort.trim().toLowerCase()
  if (norm === 'max' && isDeepseekV41FlashModel(model)) return 'xhigh'
  return norm
}

function normalizeModelReasoningResult(
  id: string,
  reasoning: Pick<OpenAiModel, 'reasoningEfforts' | 'defaultEffort' | 'canDisableThinking'>,
): Pick<OpenAiModel, 'reasoningEfforts' | 'defaultEffort' | 'canDisableThinking'> {
  if (!isDeepseekV41FlashModel(id)) return reasoning
  let changed = false
  let efforts = reasoning.reasoningEfforts
  if (efforts !== undefined) {
    const mapped: string[] = []
    for (const e of efforts) {
      const next = e === 'max' ? 'xhigh' : e
      if (next !== e) changed = true
      if (!mapped.includes(next)) mapped.push(next)
      else if (next === e) changed = true
    }
    if (mapped.length !== efforts.length) changed = true
    efforts = mapped
  }
  let def = reasoning.defaultEffort
  if (def === 'max') {
    def = 'xhigh'
    changed = true
  }
  if (!changed) return reasoning
  return {
    ...reasoning,
    ...(efforts === undefined ? {} : { reasoningEfforts: efforts }),
    ...(def === undefined ? {} : { defaultEffort: def }),
  }
}

/** 思考档位快照（取自 workbuddy2api-hub `wb_catalog.py` 的内置目录，国内/国际两表一致处合并；
 * 只收录明确列出 `supportedEfforts` 的模型，默认档位均为 `high`）。
 *
 * ## 为什么需要快照
 *
 * 上游 `/v3/config` **并不总是**把 `reasoning` 写全：有时整块缺失，有时只给一个裸
 * `effort`（看起来像固定档位）。hub 实测后改成「实时目录为准、缺字段时逐字段回落快照」
 *（`merge_reasoning`）。只信实时数据的话，DSH 片段就生成不出档位，用户照样报
 *「不支持推理努力」。
 *
 * ⚠️ 只用于 WorkBuddy（`extractModels` 只解析 `/v3/config`）；实时目录给了列表就以实时为准。
 */
const REASONING_SNAPSHOT: Readonly<Record<string, string>> = {
  'deepseek-v4.1-flash': 'low,medium,high,xhigh',
  'deepseek-v4-flash': 'high,xhigh',
  'deepseek-v4-pro': 'high,xhigh',
  'glm-5.3': 'low,high,max',
  'glm-5.3-flash': 'low,high,max',
  'glm-5.2': 'high,xhigh',
  'kimi-k3-1': 'low,high,xhigh',
  'kimi-k2.8-preview': 'low,high,max',
  'hy4-preview': 'high',
  'hy4-preview-dev': 'high',
  'hy4-preview-f': 'high',
  'primary-model': 'low,high,max',
  'gpt-6-astra': 'low,medium,high,xhigh,max',
  'gpt-5.6-sol': 'low,medium,high,xhigh,max',
  'gpt-5.6-terra': 'low,medium,high,xhigh,max',
  'gpt-5.6-luna': 'low,medium,high,xhigh,max',
  'gpt-5.5': 'low,medium,high,xhigh',
  'gpt-5.4': 'low,medium,high,xhigh',
  'grok-4.7': 'low,medium,high,xhigh',
}

/**
 * 实时 `reasoning` 与快照逐字段合并（口径同 hub `merge_reasoning`）。
 *
 * - 实时给了档位列表 ⇒ 用实时的（对 `deepseek-v4.1-flash` 同步把 `max` 归一为 `xhigh`）；
 * - 实时没给列表、快照有 ⇒ 用快照列表；实时的 `effort`/`defaultEffort` 若在列表内则作默认档位
 *  （有列表时它是「默认值」而不是「锁定档位」），否则回落 `high`；
 * - 上游显式 `supportsReasoning: false` ⇒ 不套快照。
 */
export function resolveReasoning(
  id: string,
  rawReasoning: unknown,
  supportsReasoning?: boolean,
): Pick<OpenAiModel, 'reasoningEfforts' | 'defaultEffort' | 'canDisableThinking'> {
  const live = normalizeModelReasoningResult(id, parseReasoning(rawReasoning))
  if (live.reasoningEfforts !== undefined || supportsReasoning === false) return live
  const lower = id.trim().toLowerCase()
  // `-sg` 区域变体若实时目录缺失 reasoning，可复用去 `-sg` 基础模型的思考档位快照
  const snap = REASONING_SNAPSHOT[lower] ?? (lower.endsWith('-sg') ? REASONING_SNAPSHOT[lower.slice(0, -3)] : undefined)
  if (snap === undefined) return live
  const efforts = snap.split(',')
  const def = live.defaultEffort !== undefined && efforts.includes(live.defaultEffort)
    ? live.defaultEffort
    : efforts.includes('high') ? 'high' : efforts[0]
  return { ...live, reasoningEfforts: efforts, ...(def === undefined ? {} : { defaultEffort: def }) }
}

/** 把上游模型条目映射成 OpenAI 形状（跳过无 id、媒体类及非对话模型）。 */
function mapModels(models: unknown[]): OpenAiModel[] {
  const out: OpenAiModel[] = []
  for (const raw of models) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const m = raw as Record<string, unknown>
    const id = typeof m.id === 'string' ? m.id : ''
    if (id === '' || isNonChatModel(m)) continue

    const str = (k: string): string | undefined => {
      const v = m[k]
      return typeof v === 'string' && v !== '' ? v : undefined
    }
    const num = (k: string): number | undefined => {
      const v = m[k]
      return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
    }
    const bool = (k: string): boolean | undefined => (typeof m[k] === 'boolean' ? (m[k] as boolean) : undefined)
    const reasoning = resolveReasoning(id, m.reasoning, bool('supportsReasoning'))

    out.push({
      id,
      object: 'model',
      created: 0,
      owned_by: DEFAULT_PROVIDER,
      ...(str('name') === undefined ? {} : { name: str('name') as string }),
      // ⚠️ 这些字段上游**本来就下发**（实测 `/v3/config` 的 data.models[]），
      // 之前只取 id/name 是白丢信息 —— 面板因此显示不出上下文与图片能力。
      ...(num('maxInputTokens') === undefined ? {} : { contextWindow: num('maxInputTokens') as number }),
      ...(num('maxOutputTokens') === undefined ? {} : { maxOutput: num('maxOutputTokens') as number }),
      ...(bool('supportsImages') === undefined ? {} : { supportsImage: bool('supportsImages') as boolean }),
      ...(bool('supportsToolCall') === undefined ? {} : { supportsToolCall: bool('supportsToolCall') as boolean }),
      ...(bool('supportsReasoning') === undefined ? {} : { supportsReasoning: bool('supportsReasoning') as boolean }),
      ...reasoning,
      ...(bool('isDefault') === undefined ? {} : { isDefault: bool('isDefault') as boolean }),
      ...(str('vendor') === undefined ? {} : { vendor: str('vendor') as string }),
      // ⚠️ 上游把它叫 `credits`，值是 `"x0.21"` 这种**带 x 的字符串**
      //（不是数字）—— 故这里保持字符串，由解析函数统一处理。
      ...(str('credits') === undefined ? {} : { credits: str('credits') as string }),
    })
  }
  return out
}

// ─────────────────── 国内版 DeepSeek 峰谷时段 & 免费 Token 窗提示 ───────────────────

const MODEL_BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const MODEL_HOUR_MS = 60 * 60 * 1000
const MODEL_DAY_MS = 24 * MODEL_HOUR_MS

/** 国内版 DeepSeek 峰谷计费时段快照（北京时间 UTC+8）。 */
export interface DeepseekPricingPeriod {
  /** `peak` = 高峰原价时段；`offpeak` = 闲时谷段（5 折/低消耗窗口）。 */
  period: 'peak' | 'offpeak'
  label: string
  badge: string
  schedule: string
  /** 下一次峰谷切换的 epoch ms（UTC）。 */
  nextChangeAt: number
}

/** 免费模型独立 Token 额度窗口提示（用于 WorkBuddy AI 的免费模型）。 */
export interface ModelFreeWindowHint {
  /** 固定窗口长度（小时），如 `kimi-k3.2-flash` 为 `5`，`deepseek-v4.1-flash` 为 `24`。 */
  windowHours: number
  /** 社区实测估算上限（含 `cache_read`）。 */
  estimatedTokens: number
  /** 简洁展示文案。 */
  label: string
  /** 悬浮/详情说明。 */
  hint: string
}

/** WorkBuddy AI `kimi-k3.2-flash` 5 小时免费窗口元数据（plugins#2953，实测 24.92M–25.62M / 5h）。 */
export const KIMI_K32_FLASH_FREE_WINDOW: Readonly<ModelFreeWindowHint> = {
  windowHours: 5,
  estimatedTokens: 25_000_000,
  label: '5h 免费窗 ~25M',
  hint: 'WorkBuddy AI 免费模型独立限额：每 5 小时约 25M tokens（含 cache_read，按首个请求起算 5h 固定窗）',
}

/** WorkBuddy AI `deepseek-v4.1-flash` 24 小时免费窗口元数据（plugins#2877，实测 48.7M–50.5M / 24h）。 */
export const WORKBUDDY_DEEPSEEK_FREE_WINDOW: Readonly<ModelFreeWindowHint> = {
  windowHours: 24,
  estimatedTokens: 50_000_000,
  label: '24h 免费窗 ~50M',
  hint: 'WorkBuddy AI 免费模型独立限额：每 24 小时约 50M tokens（含 cache_read，deepseek-v4.1-flash 与 -sg 共享）',
}

/** 是否为 DeepSeek 系列模型 ID（自动剥离 `provider/` 前缀）。 */
export function isCnDeepseekModel(modelId: string): boolean {
  const trimmed = modelId.trim()
  const slash = trimmed.lastIndexOf('/')
  const bare = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim().toLowerCase()
  return bare.startsWith('deepseek-')
}

/**
 * 计算北京时间当前是否处于国内版 DeepSeek 峰谷时段。
 *
 * - **高峰时段（`peak`）**：周一至周五 `09:00–12:00` 与 `14:00–18:00`（UTC+8）；
 * - **闲时谷段（`offpeak`）**：工作日其余时段（`12:00–14:00`、`18:00–次日 09:00`）及周六周日全天。
 */
export function getCnDeepseekPricingPeriod(now = Date.now()): DeepseekPricingPeriod {
  const cst = new Date(now + MODEL_BEIJING_OFFSET_MS)
  const day = cst.getUTCDay() // 0=周日, 1..5=周一..周五, 6=周六
  const hour = cst.getUTCHours()
  const dayStartUtc = Math.floor((now + MODEL_BEIJING_OFFSET_MS) / MODEL_DAY_MS) * MODEL_DAY_MS - MODEL_BEIJING_OFFSET_MS
  const isWeekday = day >= 1 && day <= 5
  const isPeak = isWeekday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))

  let nextChangeAt: number
  if (isPeak) {
    nextChangeAt = dayStartUtc + (hour < 12 ? 12 : 18) * MODEL_HOUR_MS
  } else if (isWeekday && hour < 9) {
    nextChangeAt = dayStartUtc + 9 * MODEL_HOUR_MS
  } else if (isWeekday && hour >= 12 && hour < 14) {
    nextChangeAt = dayStartUtc + 14 * MODEL_HOUR_MS
  } else {
    // 工作日 >=18:00 或周末：找下一个工作日的 09:00 (UTC+8)
    const daysToNextWeekday = day === 5 ? 3 : day === 6 ? 2 : 1
    nextChangeAt = dayStartUtc + daysToNextWeekday * MODEL_DAY_MS + 9 * MODEL_HOUR_MS
  }

  return isPeak
    ? {
        period: 'peak',
        label: '高峰时段',
        badge: '峰时原价',
        schedule: '工作日 09:00–12:00 / 14:00–18:00 (UTC+8)',
        nextChangeAt,
      }
    : {
        period: 'offpeak',
        label: '闲时谷段',
        badge: '谷时 5 折',
        schedule: '工作日 09:00–12:00 / 14:00–18:00 外及周末全天 (UTC+8)',
        nextChangeAt,
      }
}

/**
 * 获取 WorkBuddy AI 免费模型的独立 Token 窗口提示（不命中或为付费变体时返回 `undefined`）。
 *
 * - 国际版 `workbuddy` + `kimi-k3.2-flash`（免费，不含 `kimi-k3.2-flash-paid`）→ 5 小时 ~25M tokens；
 * - 国际版 `workbuddy` + `deepseek-v4.1-flash` / `deepseek-v4.1-flash-sg`（免费）→ 24 小时 ~50M tokens。
 */
export function getWorkbuddyFreeWindowHint(
  providerId: string,
  modelId: string,
  isFree?: boolean,
): ModelFreeWindowHint | undefined {
  if (providerId.trim().toLowerCase() !== 'workbuddy') return undefined
  if (isFree === false) return undefined
  const trimmed = modelId.trim()
  const slash = trimmed.lastIndexOf('/')
  const bare = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).trim().toLowerCase()
  if (bare === 'kimi-k3.2-flash') return { ...KIMI_K32_FLASH_FREE_WINDOW }
  if (bare === 'deepseek-v4.1-flash' || bare === 'deepseek-v4.1-flash-sg') {
    return { ...WORKBUDDY_DEEPSEEK_FREE_WINDOW }
  }
  return undefined
}
