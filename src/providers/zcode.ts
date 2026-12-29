/**
 * ZCode（智谱 z.ai 免费额度通道）供应商适配器。
 *
 * ## 协议要点（全部有实测出处）
 *
 * 1. **推理是可移植的**：`POST https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages`
 *    （Anthropic Messages 协议），需要 `Authorization: Bearer <jwt>`
 *    **加一个必需的 `X-Device-Mid` 头** —— 缺它回
 *    `400 {"code":3001,"msg":"parameter error"}`。
 *    出处：`deepseek-harness-codearts/src/zcode-upstream.ts:9-18` 的对照表
 *    （`GET /zcode-plan/billing/balance` 缺 Authorization → 401、
 *    缺 `X-Device-Mid` → 400 code 3001）。
 * 2. **自 3.14.4（2026-09-29）起模型请求不再索要 captcha**：
 *    `src/zcode-captcha.ts:1-20` 的实测表 ——
 *    `/api/v1/zcode-plan/anthropic`（**模型请求**）不带验证头 → **HTTP 200**
 *    （6 个采样点）；而 `/api/v1/zcode-plan/billing/claim`（**领取**）
 *    不带 → `400 {"code":3007}`，**始终索要**且校验**前置于** plan 校验。
 * 3. **签到（checkin）在 Workers 上不可行** —— 见 `capabilities.checkin` 的说明。
 * 4. **上游对请求体做内容检查**：`system` 缺官方身份块时直接回
 *    `{"code":3012,"msg":"request has been blocked due to unusual activity."}`
 *    （`src/zcode-identity.ts:1-32` 的实测矩阵）。且 **3012 有账号冷却惩罚**
 *    （30 分钟；24h 内第 3 次起 24h；5 次停用）⇒ **不要为了调试反复触发**。
 *
 * ## ⚠️ 在 Workers 上必须丢掉的一件事（诚实记录）
 *
 * 参考实现的 `src/zcode.ts:30-33` 会**解密官方客户端的凭据文件**
 * （`~/.zcode/v2/credentials.json`）：
 * ```ts
 * import { createDecipheriv, createHash } from 'node:crypto'
 * import { existsSync, readFileSync } from 'node:fs'
 * import { homedir, platform, userInfo } from 'node:os'
 * ```
 * 密钥由「平台 + 家目录 + 用户名」派生（`CREDENTIAL_PREFIX = 'enc:v1:'`、
 * `aes-256-gcm`）。Workers **没有文件系统、没有 `node:crypto`、没有
 * `os.userInfo()`** ⇒ 这条**整条回退路径丢弃**，
 * **只支持插件自存的凭据**（用户粘贴）。
 *
 * **真实的用户影响**（不是「换个写法就行」）：
 * 一个装好 ZCode 官方客户端并已登录的用户，在本项目里**不能**零操作直接可用
 * —— 他必须把 JWT 与 device_mid 手动粘进来（或走本文件的设备码登录）。
 * 参考实现把「读官方凭据」当作**回退**、把插件自存当作**优先**
 * （`src/zcode.ts:560-570` 的 `resolveZcodeCredential`），
 * 故丢弃回退路径**不改变优先级语义**，只减少了一条便利通道。
 *
 * ## ⚠️ 顺带丢弃的第二件事
 *
 * 参考实现用 `~/.zcode/v2/telemetry-state.json` 的 `deviceMid` 做设备标识
 * （`src/zcode.ts:203-215`）。Workers 上改为：**凭据里带就用**，
 * 否则**随机生成一个并持久化**。
 * 实测依据（`src/zcode-login.ts:136-143` 的 `generateDeviceMid()` = `randomUUID()`）：
 * 该值**不被服务端绑定校验**，同一账号每次重新登录都会得到一个新值 ——
 * 故自生成是安全的。但它**不是账号标识**（那是 `user_id`）。
 */

import { ProviderError } from './types.js'
import type { ErrorKind } from '../upstream/client.js'
import type {
  ChatRequest,
  CheckinResult,
  Provider,
  ProviderBalance,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import {
  anthropicSseToOpenAiSse,
  splitSystemMessages,
  toAnthropicMessages,
  toAnthropicTools,
  toAnthropicToolChoice,
  withToolCacheBreakpoint,
} from './anthropic.js'

// ─────────────────────────── 端点 ───────────────────────────

/** ZCode 平台 origin。 */
export const ZCODE_ORIGIN = 'https://zcode.z.ai'

/** 免费额度通道的 Anthropic 端点。 */
export const ZCODE_PLAN_MESSAGES_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/anthropic/v1/messages`

/** 额度余额端点（**需要 Authorization**）。 */
export const ZCODE_BILLING_BALANCE_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/balance`

/** 客户端配置端点（模型池 + captcha 配置都从这里来）。 */
export const ZCODE_CLIENT_CONFIGS_URL = `${ZCODE_ORIGIN}/api/v1/client/configs`

/**
 * 领取端点（**需要 Authorization + 阿里云 captcha**）。
 *
 * ⚠️ 实测：该端点**始终**索要 captcha（带非法 captcha 与不带都由
 * `400 / code 3007` 拒绝，且**校验前置于 plan 校验**）。
 * 参考：`deepseek-harness-codearts/src/zcode-upstream.ts:73`。
 */
export const ZCODE_BILLING_CLAIM_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/claim`

/**
 * 可领取计划预览端点（`GET`，**不需要 captcha**）。
 *
 * ⚠️ 与 claim 的区别很重要：本端点不需要验证码，故**在 Workers 上可用** ——
 * 它让「有没有可领的」这件事仍然可查（而真正领取才需要浏览器）。
 */
export const ZCODE_BILLING_PREVIEW_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/preview`

/**
 * 客户端活跃上报端点（**不需要 Authorization**，但**需要 `X-Device-Mid`**）。
 *
 * ⚠️ 它**不是可选的**：签到前必须补发，否则 `preview` 恒返回空 `plans: []`。
 * 见 `checkin()` 里的说明。
 */
export const ZCODE_EVENT_REPORT_URL = `${ZCODE_ORIGIN}/api/v1/event/report`

/** CLI 设备授权流的初始化端点。 */
export const ZCODE_OAUTH_CLI_INIT_URL = `${ZCODE_ORIGIN}/api/v1/oauth/cli/init`

/** 设备授权流的轮询端点。 */
export const zcodeOauthCliPollUrl = (flowId: string): string =>
  `${ZCODE_ORIGIN}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`

/** OAuth 换票端点（`{code, state}` 兜底用）。 */
export const ZCODE_OAUTH_TOKEN_URL = `${ZCODE_ORIGIN}/api/v1/oauth/token`

/** 桌面端 OAuth 桥接页（BigModel / Z.ai 国内版回调中转）。 */
export const ZCODE_OAUTH_BRIDGE_URL = `${ZCODE_ORIGIN}/app/oauth/login`

/** 授权流程失效业务码（HTTP 400 + code 3004）。 */
export const ZCODE_INVALID_FLOW_CODE = '3004'

/** 营销触达端点（活动标题 / 可领套餐 / 一亿 Token 权益）。 */
export const ZCODE_MARKETING_TOUCH_URL = `${ZCODE_ORIGIN}/api/v1/marketing/touch?seq=0`

/** 当前生效套餐端点。 */
export const ZCODE_BILLING_CURRENT_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/current`

/** 客户端版本兜底值（升级至 4.2.1，严格三段 semver，绝不发四段 PE 版本）。 */
export const ZCODE_APP_VERSION_FALLBACK = '4.2.1'

/** 学习自上游的错误码。 */
export const ZCODE_CONCURRENCY_CODE = '3009'
export const ZCODE_QUOTA_CODE = '1005'
export const ZCODE_SUSPENDED_CODE = '3012'

/**
 * 规范化 ZCode 客户端版本号为严格三段 semver（`major.minor.patch`）。
 *
 * ⚠️ Windows 客户端 PE 文件版本号为四段（如 `4.2.1.1234`），若原样下发给上游
 * 会触发跨代版本校验异常 ⇒ 强制裁为前 3 段，非法输入回退 {@link ZCODE_APP_VERSION_FALLBACK}。
 */
export function normalizeZcodeSemver(raw?: string): string {
  if (typeof raw !== 'string') return ZCODE_APP_VERSION_FALLBACK
  const trimmed = raw.trim()
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/i.exec(trimmed)
  if (!match) return ZCODE_APP_VERSION_FALLBACK
  return `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`
}

/** 比较两个严格三段 semver：a > b 返回 1，a < b 返回 -1，相等返回 0。 */
function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da > db ? 1 : -1
  }
  return 0
}

/**
 * 计算与 4.0 代官方 Desktop Context 同代的出站版本号：`max(凭据版本, 4.2.1)`。
 *
 * 防止旧凭据携带 3.x 版本号与新版 4.0 身份块混发触发跨代 `405 + 3012` 风控。
 */
export function resolveZcodeAppVersion(credentialVersion?: string): string {
  const normalized = normalizeZcodeSemver(credentialVersion)
  return compareSemver(normalized, ZCODE_APP_VERSION_FALLBACK) >= 0
    ? normalized
    : ZCODE_APP_VERSION_FALLBACK
}

/**
 * 严格校验 `builtin_provider_config_json` 指向的 CDN URL 白名单（防 SSRF）。
 *
 * 仅允许 `https://*.z.ai`（禁止 http、禁止凭据段、禁止非 443 端口、禁止后缀仿冒域名）。
 */
export function isAllowedZcodeCdnUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.port !== '' && parsed.port !== '443') return false
  const host = parsed.hostname.toLowerCase()
  return /^(?:[a-z0-9-]+\.)+z\.ai$/.test(host)
}

/** 历史模型兼容映射（上游 `GLM-5.3` 已平滑升级至 `GLM-5.4`；不改 `GLM-5.3-Flash`）。 */
export const ZCODE_MODEL_COMPAT_MAP: Readonly<Record<string, string>> = {
  'glm-5.3': 'GLM-5.4',
}

/** 将请求模型名经兼容映射归一化为上游实际接受的 wire model id。 */
export function resolveZcodeWireModel(model: string): string {
  const key = model.trim().toLowerCase()
  return Object.hasOwn(ZCODE_MODEL_COMPAT_MAP, key) ? (ZCODE_MODEL_COMPAT_MAP[key] ?? model) : model
}

// ─────────────────────────── 模型目录 ───────────────────────────

/** 兜底模型目录条目。 */
export interface ZcodeFallbackModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  /** 思考档位（**按展示顺序**）。 */
  reasoningLevels?: readonly string[]
  defaultReasoningLevel?: string
}

/**
 * 兜底模型目录（**实测数据**）。
 *
 * 出处：`deepseek-harness-codearts/src/zcode-product.ts:180-207`
 * （`ZCODE_FALLBACK_MODELS`，逐字照抄上游
 * `GET /api/v1/client/configs` 的 `builtinModels`，实测 2026-09-29）。
 *
 * ⚠️ **只放实测可用的两个**。服务端的模型清单里有 `GLM-5-Turbo` 与 `GLM-5.2`，
 * 但 2026-09-28 实测它们**返回空响应**（同样的三题 0/3 正确，而 GLM-5.3 是 3/3）。
 * 把不可用的模型列出来会让用户选中后收到空回复，**比不列更糟**。
 *
 * ⚠️ **能力字段必须抄上游，不能按「同族应该一样」推断**：
 * 上游 `capabilities.vision` 只有 Flash 有，GLM-5.3 是**空对象**。
 * 参考实现此前按「同族应该一样」给两个都标了 `true` —— 那是错的
 * （`src/zcode-product.ts:199-203`）。
 */
export const ZCODE_FALLBACK_MODELS: readonly ZcodeFallbackModel[] = [
  {
    id: 'GLM-5.4',
    name: 'GLM-5.4',
    contextWindow: 512_000,
    maxTokens: 128_000,
    supportsImage: true,
    reasoningLevels: ['low', 'high', 'max'],
    defaultReasoningLevel: 'max',
  },
  {
    id: 'GLM-5.3-Flash',
    name: 'GLM-5.3-Flash',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    // 上游 `capabilities.vision === true`。
    supportsImage: true,
    // 上游 `reasoning.levels` 的顺序即展示顺序（low → high → max）。
    reasoningLevels: ['low', 'high', 'max'],
    defaultReasoningLevel: 'max',
  },
]

// ─────────────────────────── 官方身份块（3012 的唯一开关） ───────────────────────────

/**
 * 第一块：CLI 身份前缀（官方 4.x 以此开头，精确 35 字符）。
 *
 * 出处：`deepseek-harness-codearts/src/zcode-identity.ts:24-25`。
 */
export const OFFICIAL_CLI_PREFIX = 'You are ZCode, an interactive agent'

/**
 * 第二块：stable 段（4.2.1 官方精确 1 段 1229 字符，每条列表项前缀 `' - '`）。
 *
 * ⚠️ 只发**准入必需**的部分。官方完整身份块还含 5KB 的 dynamic 段，
 * 那些是**给 ZCode 内 coding agent 的行为指令**，与准入无关 ——
 * 且它们会被放在 system 开头，**压过调用方自己的 prompt**，
 * 表现为「啰嗦、慢」。故此处不含 dynamic 段。
 */
export const OFFICIAL_STABLE_SECTIONS: readonly string[] = [
  "\nYou are an agent working with the user toward their goals, using your own judgment along the way.\n\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.\n\n# Harness\n - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.\n - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.\n - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.\n - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.\n - Reference code as `file_path:line_number` — it's clickable.",
]

/** system 块数量硬上限（超过则折叠，防止块数膨胀触发上游结构校验）。 */
export const MAX_SYSTEM_BLOCKS = 3

/**
 * 将 system 块数钳制在 {@link MAX_SYSTEM_BLOCKS} 以内。
 *
 * 超过上限时保留前 `MAX_SYSTEM_BLOCKS - 1` 块，把第 `MAX_SYSTEM_BLOCKS - 1` 块
 * 及之后所有块的非空 `text` 用 `\n\n` 合并进最后一块，并保留最后一个
 * `cache_control` 断点（优先原最后一块的 `cache_control`）。
 */
export function clampSystemBlocks(blocks: readonly ZcodeTextBlock[]): ZcodeTextBlock[] {
  if (blocks.length <= MAX_SYSTEM_BLOCKS) {
    return blocks.map((block) => ({ ...block }))
  }
  const kept = blocks.slice(0, MAX_SYSTEM_BLOCKS - 1).map((block) => ({ ...block }))
  const tail = blocks.slice(MAX_SYSTEM_BLOCKS - 1)
  const mergedText = tail
    .map((block) => block.text)
    .filter((text) => text.length > 0)
    .join('\n\n')
  let lastCache: { type: 'ephemeral' } | undefined
  for (let i = blocks.length - 1; i >= 0; i--) {
    const cache = blocks[i]?.cache_control
    if (cache !== undefined) {
      lastCache = cache
      break
    }
  }
  const merged: ZcodeTextBlock = { type: 'text', text: mergedText }
  if (lastCache !== undefined) {
    merged.cache_control = { ...lastCache }
    for (const block of kept) delete block.cache_control
  }
  kept.push(merged)
  return kept
}

/** `<system-reminder>` 日期块的固定文案（官方逐字）。 */
const CONTEXT_PREFIX_INTRO =
  "As you answer the user's questions, you can use the following context:"

/** 结尾段（⚠️ 前有 **6 个空格**缩进，官方逐字如此）。 */
const CONTEXT_PREFIX_OUTRO =
  '      IMPORTANT: this context may or may not be relevant to your tasks. '
  + 'You should not respond to this context unless it is highly relevant to your task.'

/** 一个 system 文本块（可带 prompt caching 断点）。 */
export interface ZcodeTextBlock {
  type: 'text'
  text: string
  cache_control?: { type: 'ephemeral' }
}

/** 本地日期（`YYYY-MM-DD`）。 */
export function formatLocalIsoDate(date: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 构造 `<system-reminder>` 上下文块（**首轮 user 消息的 content 数组最前面**）。
 *
 * ⚠️ 形态细节（逐字复刻，不要「优化」）：
 * - 整块是**一个** `{type:'text'}`，插到 `content` **数组**最前面 ——
 *   不是拼进文本字符串（后者会改变结构，**仍被判为裸请求**）；
 * - `outro` 前有 **6 个空格**缩进；
 * - 空行由 `join('\n')` 里的空串产生。
 * 出处：`deepseek-harness-codearts/src/zcode-identity.ts:208-226`。
 */
export function buildContextPrefixBlock(now: Date = new Date()): ZcodeTextBlock {
  const body = [
    CONTEXT_PREFIX_INTRO,
    `# currentDate\nToday's date is ${formatLocalIsoDate(now)}.`,
    '',
    CONTEXT_PREFIX_OUTRO,
  ].join('\n')
  return { type: 'text', text: `<system-reminder>${body}</system-reminder>` }
}

/** 一条消息的 content 是否已经是「已插过日期块」的形态。 */
function startsWithSystemReminder(content: unknown): boolean {
  if (typeof content === 'string') return content.startsWith('<system-reminder>')
  if (Array.isArray(content)) {
    const first = content[0] as { text?: unknown } | undefined
    return typeof first?.text === 'string' && first.text.startsWith('<system-reminder>')
  }
  return false
}

/**
 * 给**首轮 user 消息**的 content 数组最前面插入日期块。
 *
 * 规则（官方行为，`src/zcode-identity.ts:238-265`）：
 * - 只处理第一条消息，且它必须是 `role === 'user'`；
 * - **幂等**：已以 `<system-reminder>` 开头则不重复插。
 *
 * ⚠️ 这是 3012 的**最后一个开关**：官方客户端**总会**给首轮 user 消息插一个
 * 日期上下文块；裸请求（纯用户文本）会被判为裸请求（
 * `src/zcode-identity.ts:195-200`）。
 */
export function withContextPrefix<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  now: Date = new Date(),
): Array<Record<string, unknown>> {
  const out = messages.map((message) => ({ ...message }) as Record<string, unknown>)
  const first = out[0]
  if (first === undefined || first.role !== 'user') return out
  if (startsWithSystemReminder(first.content)) return out

  const prefix = buildContextPrefixBlock(now)
  const content = first.content
  if (Array.isArray(content)) {
    first.content = [prefix, ...content]
  } else if (typeof content === 'string') {
    first.content = [prefix, { type: 'text', text: content }]
  } else {
    first.content = [prefix]
  }
  return out
}

/**
 * 构造官方 4.2.1 形态的 `system` 块数组（严格 2 块）。
 *
 * ```
 * block[0] = OFFICIAL_CLI_PREFIX（精确 35 字符）  ← 准入必需
 * block[1] = stable + "# Environment" + 调用方 system（`\n\n` 合并，带缓存断点）
 * ```
 *
 * ⚠️ 官方 4.2.1 的 system 只有 2 块，且环境段与调用方内容都合并在第 2 块里；
 * 多块结构（旧版 3~4 块）会被上游按「非官方客户端」拒收。
 * 仍通过 {@link clampSystemBlocks} 包裹返回，作为 3-block 硬上限护栏。
 */
export function buildZcodeSystemBlocks(
  callerSystem: string | undefined,
  options: { cwd: string; provider?: string; model?: string; platform?: string },
): ZcodeTextBlock[] {
  const stable = OFFICIAL_STABLE_SECTIONS.join('\n\n')
  const provider = options.provider ?? 'zcode'
  const model = options.model ?? 'GLM-5.4'
  const rawPlatform = options.platform ?? 'win32'
  // ⚠️ 传入带架构后缀（如 `win32-x64`）时必须提取基础平台，
  // 否则会拼出 `OS Version: win32-x64 x64` 这种非官方形态。
  const platform = rawPlatform.trim().split('-')[0] || 'win32'
  // ⚠️ 官方每个会话都告诉模型它的运行环境。不发的实测后果：问
  // 「Which model are you?」只能答出笼统的「GLM」—— 因为它**没被告知**。
  // 出处：`src/zcode-identity.ts:154-175`。
  const environment = [
    '# Environment',
    'You have been invoked in the following environment:',
    ` - Primary working directory: ${options.cwd.trim().length > 0 ? options.cwd : '.'}`,
    // ⚠️ Workers 里**没有真实工作目录**，也无从判断是否 git 仓库
    // （参考实现用 `existsSync('.git')`，`src/zcode-identity.ts:178-186`）。
    // 这里如实写 no —— 编造 yes 会让模型以为可以跑 git 命令。
    ' - Is a git repository: no',
    ` - Platform: ${platform}`,
    ` - Shell: ${platform === 'win32' ? 'powershell' : 'bash'}`,
    // ⚠️ 官方形态是 `<platform> <arch>`（参考实现 `zcode-identity.ts:183`：
    // `${platform} ${process.arch}`）。Workers 里没有 `process.arch`，
    // 官方客户端在 Windows 上是 win32 x64，故这里显式写死 `win32 x64`。
    ` - OS Version: ${platform} x64`,
    ` - You are powered by the model named ${provider}/${model}.`,
  ].join('\n')

  const parts = [stable, environment]
  if (typeof callerSystem === 'string' && callerSystem.trim().length > 0) {
    parts.push(callerSystem)
  }
  const combinedBlock1 = parts.join('\n\n')
  return clampSystemBlocks([
    { type: 'text', text: OFFICIAL_CLI_PREFIX },
    { type: 'text', text: combinedBlock1, cache_control: { type: 'ephemeral' } },
  ])
}

// ─────────────────────────── 凭据 ───────────────────────────

/** 取第一个非空字符串字段。 */
function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/**
 * 取第一个有效标识字段（**同时接受字符串与数字**）。
 *
 * ⚠️ 上游 bigmodel / z.ai 的 `user_id` 在某些账号形态下是**数字**
 * （如 `user_id: 1234567890`），JWT payload 里的 `user_id` / `sub`
 * 也可能是数字。只认字符串会把「已拿到合法账号标识」误判成
 * 「没有 user_id」，导致 ready 后登录失败。
 *
 * 数字转成十进制字符串；`NaN` / `Infinity` / 空串一律忽略。
 */
function readIdString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}

/** 是否是普通对象（排除 null / 数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 从 JWT 的 payload 段里取字段（**不验签**）。
 *
 * ⚠️ **只用于取账号标识与展示名，绝不作为安全判据。**
 * ZCode 的 JWT payload 实测只有 `{user_id, token_version, sub, iat}`
 * —— **没有 `exp`**（`deepseek-harness-codearts/src/zcode.ts:578-586`），
 * 故不能靠它判过期。
 */
export function decodeZcodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  const payload = parts[1] ?? ''
  try {
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/')
    const withPad = padded + '='.repeat((4 - (padded.length % 4)) % 4)
    const parsed = JSON.parse(atob(withPad)) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析 ZCode 凭据。
 *
 * 接受的形态：
 * 1. **本插件登录产出的 JSON**（`{zcode_jwt, device_mid, user_id?, ...}`）；
 * 2. **只粘一个 JWT 字符串**（最常见的手工导入方式）——
 *    此时 `device_mid` **自动随机生成**（实测该值不被服务端绑定校验，
 *    见文件头）；
 * 3. 上面任一种再套一层 `{credential:{…}}` / `{data:{…}}`。
 *
 * ⚠️ **判据是上游真正需要的两个字段**（JWT 与 device_mid）：
 * 其余（`coding_plan_key` 等）都可选。
 * 出处：`deepseek-harness-codearts/src/zcode.ts:570-578` 的
 * `isUsableZcodeCredential`。
 *
 * ⚠️ **官方客户端的凭据文件回退路径已丢弃**（见文件头）—— 这里**不**尝试
 * 任何文件解密，缺字段就抛错并说明从哪来。
 */
export function parseCredential(input: unknown): ProviderCredential {
  let source: Record<string, unknown>
  let bareJwt: string | undefined

  if (typeof input === 'string') {
    bareJwt = input.trim()
    source = {}
  } else if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    source = input as Record<string, unknown>
    for (const key of ['credential', 'credentials', 'data', 'zcode']) {
      const nested = source[key]
      if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
        source = nested as Record<string, unknown>
        break
      }
    }
  } else {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 凭据必须是一个 JWT 字符串，或含 `zcode_jwt` 字段的 JSON 对象',
    })
  }

  const jwt = bareJwt ?? readString(source, ['zcode_jwt', 'zcodeJwt', 'jwt', 'access_token', 'accessToken', 'token'])
  if (jwt === undefined) {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 凭据缺少 JWT（`zcode_jwt` / `jwt`）。'
        + '⚠️ 本项目**无法**读取 ZCode 官方客户端的凭据文件'
        + '（那是 AES-256-GCM + `os.userInfo()` 派生的密钥，Workers 没有文件系统与 '
        + '`node:crypto`）—— 请用面板的设备码登录，'
        + '或从客户端的 `~/.zcode/v2/credentials.json`（键名含 `zcodejwttoken`）'
        + '手工解密后把 JWT 粘进来',
    })
  }

  const payload = decodeZcodeJwtPayload(jwt)
  // ⚠️ `user_id` 可能是数字（bigmodel / z.ai 两种形态都有实测），
  // 故这里必须用 readIdString，不能用只认字符串的 readString。
  const uid = readIdString(source, ['user_id', 'userId', 'uid'])
    ?? (payload === undefined ? undefined : readIdString(payload, ['user_id', 'userId', 'sub', 'uid']))
  if (uid === undefined) {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 凭据缺少账号标识（`user_id`），且 JWT 里也解不出 —— '
        + '这个值是去重与面板展示的唯一稳定标识（`device_mid` 每次登录都会变，不能用）',
    })
  }

  // ⚠️ `device_mid` 的语义：**不是账号标识**。同一账号每次重新登录都会
  // 得到一个新值（实测其值不被服务端绑定校验），故拿它判「是否同一账号」
  // 会把同一账号判成不同账号（`src/zcode.ts:203-215`）。
  // 但它是**请求头 `X-Device-Mid` 的必需值** —— 缺了回 400 code 3001。
  const deviceMid = readString(source, ['device_mid', 'deviceMid', 'mid']) ?? crypto.randomUUID()

  const nickname = readString(source, [
    'account_name',
    'accountName',
    'displayName',
    'name',
    'nickname',
    'account_label',
    'phone',
  ]) ?? (payload === undefined ? undefined : readString(payload, ['name', 'displayName']))

  return {
    provider: 'zcode',
    uid,
    accessToken: jwt,
    // ⚠️ **ZCode 凭据是静态的**：JWT 无 `exp`，也没有 refresh 机制
    // （`src/zcode.ts:578-592` 的 `isZcodeExpired` **恒返回 false**、
    // `ZCODE_REFRESHABLE = false`）。真失效时上游回 401/1002，由错误分类处理。
    refreshToken: '',
    expiresAt: 0,
    nickname: nickname ?? uid,
    extras: {
      [EXTRA_DEVICE_MID]: deviceMid,
      // 客户端版本随请求头下发，强制规范化为严格三段 semver（绝不落盘四段 PE 版本）。
      [EXTRA_APP_VERSION]: normalizeZcodeSemver(readString(source, ['app_version', 'appVersion'])),
    },
  }
}

/** 凭据 extras 的键名。 */
const EXTRA_DEVICE_MID = 'deviceMid'
const EXTRA_APP_VERSION = 'appVersion'
/** 登录 ready 响应里的第三方 token（**可选**，仅记录，不参与推理主流程）。 */
const EXTRA_BIGMODEL_ACCESS_TOKEN = 'bigmodelAccessToken'
const EXTRA_ZAI_ACCESS_TOKEN = 'zaiAccessToken'
const EXTRA_BIGMODEL_REFRESH_TOKEN = 'bigmodelRefreshToken'
const EXTRA_ZAI_REFRESH_TOKEN = 'zaiRefreshToken'
/** 登录时选定的 OAuth 渠道（`bigmodel` / `zai` / `zai_cn`）。 */
export const EXTRA_AUTH_PROVIDER = 'authProvider'

// ── 🔴 本供应商**刻意不实现** `refresh()` ──────────────────────────
//
// ZCode 的凭据是**静态的**：JWT 的 payload 里没有 `exp`（实测只有
// `{user_id, token_version, sub, iat}`），也**没有任何续期端点**。
// 参考实现的判据是两条显式常量
//（`deepseek-harness-codearts/src/zcode.ts:592-595`）：
//
// ```ts
// export function isZcodeExpired(_credential: ZcodeCredential): boolean { return false }
// export const ZCODE_REFRESHABLE = false
// ```
//
// 而且它的 `refreshAccountCredential` **根本不发网络请求** —— 只是「重新解析
// 该账号自己的 ref 再写回它自己」（`src/zcode-auth.ts:1544-1600`）。
// 参考项目在 `src/zcode-adapter.ts:162-168` 把这条契约写得更直白：
// 「ZCode **不可续期**（凭据是静态的）。这个回调存在只是为了让适配器与其它
// provider 同形；实现应当**重读凭据**而不是去调 refresh 端点」。
//
// ⚠️ `ZcodeLoginResult.bigmodelRefreshToken`（`src/zcode-login.ts:94-96`）
// 看起来像一个可用的续期材料，但**参考仓库里没有任何地方消费它**
// （只有解析与赋值两处，零调用方）—— 它是「服务端某天给了就记下来」的字段，
// 而不是一条已跑通的续期链路。**不要**据此臆造一个续期请求。
//
// ⇒ 按 `types.ts` 的「不假装支持」纪律，这里**省略** `refresh()`。
// 真失效时上游回 401 / 业务码 1002，由 `shouldRotate` 与错误分类处理
//（换号或提示重新登录），而不是在这一层假装能续期。
//
// 📌 **行为影响**（必须知道）：网关的续期重放分支要求
// `provider.refresh !== undefined`（`gateway/server.ts:582`），故 ZCode 的凭据
// 失效后会**直接**走失败/换号路径。这对本家是正确的 —— 它没有可续的东西，
// 重放一次同样是 401。

// ─────────────────────────── 上游请求头 ───────────────────────────

/** `X-Session-Id` 的模块级有界缓存上限。 */
const MAX_SESSION_CACHE = 1024

/** `deviceMid → X-Session-Id` 映射（同设备稳定复用，异设备严格隔离）。 */
const sessionIdCache = new Map<string, string>()

/** 取（或生成）同一 `deviceMid` 的稳定会话 ID；满时淘汰最早插入键。 */
function stableZcodeSessionId(deviceMid: string): string {
  const existing = sessionIdCache.get(deviceMid)
  if (existing !== undefined) return existing
  if (sessionIdCache.size >= MAX_SESSION_CACHE) {
    const oldest = sessionIdCache.keys().next().value
    if (oldest !== undefined) sessionIdCache.delete(oldest)
  }
  const id = crypto.randomUUID()
  sessionIdCache.set(deviceMid, id)
  return id
}

/**
 * 构造 ZCode 4.2.1 官方 GUI 请求头。
 *
 * ⚠️ 这些头是官方客户端在真实流量里发的。**实测它们不是 3012 的判据**
 * （判据是请求体里的 system 内容），但它们仍是「像官方客户端」的一部分，
 * 且 **`X-Device-Mid` 是硬需求**（缺它 billing 全家桶回 400 code 3001）。
 * 出处：`deepseek-harness-codearts/src/zcode-upstream.ts:60-91`。
 */
export function buildZcodeHeaders(
  credential: ProviderCredential,
  options: { authorization?: string; json?: boolean } = {},
): Record<string, string> {
  const appVersion = resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION])
  const deviceMid = credential.extras[EXTRA_DEVICE_MID] ?? credential.uid
  const headers: Record<string, string> = {
    'User-Agent': `ZCode/${appVersion}`,
    'HTTP-Referer': ZCODE_ORIGIN,
    'X-ZCode-App-Version': appVersion,
    'X-Release-Channel': 'production',
    'X-Title': 'Z Code@electron',
    // ⚠️ 静态常量：严禁 `node:os`（Workers Web Standard 兼容）。
    'X-Os-Version': '10.0.22631',
    'X-ZCode-Agent': 'glm',
    'X-Session-Id': stableZcodeSessionId(deviceMid),
    'X-ZCode-Session-Type': 'other',
    'X-Request-Id': crypto.randomUUID(),
    'X-ZCode-Trace-Id': crypto.randomUUID(),
    'X-Client-Language': 'zh-CN',
    'X-Client-Timezone': 'Asia/Shanghai',
    // ⚠️ **必需**：缺它回 `400 {"code":3001,"msg":"parameter error"}`。
    'X-Device-Mid': deviceMid,
    // ⚠️ 参考实现硬编码 `win32-x64` / `windows`（官方客户端只在 Windows 上
    // 有这条通道，且 2026-10-25 逐字抓包确认 `X-Platform` 是 `win32-x64`，
    // 不是旧版写的 `win32`）。Workers 上没有真实平台可报，**照抄 win32-x64**
    // 而不是报 `linux` —— 上游可能按平台分池，改成 linux 是没有依据的改动。
    'X-Platform': 'win32-x64',
    'X-Os-Category': 'windows',
    'anthropic-version': '2023-06-01',
  }
  if (options.json !== false) headers['Content-Type'] = 'application/json'
  if (options.authorization !== undefined) headers['Authorization'] = options.authorization
  return headers
}

// ─────────────────────────── 请求体（Anthropic Messages） ───────────────────────────

/** 远端模型 `reasoningLevels` 的有界缓存上限。 */
const MAX_REMOTE_REASONING_CACHE = 64

/** `modelId.toLowerCase() → reasoningLevels`（供非兜底模型下发 `output_config.effort`）。 */
const remoteReasoningCache = new Map<string, readonly string[]>()

/** 写入远端思考档位缓存（有界，满时淘汰最早插入键）。 */
function setCachedReasoningLevels(modelId: string, levels: readonly string[] | undefined): void {
  if (levels === undefined || levels.length === 0) return
  const key = modelId.toLowerCase()
  if (remoteReasoningCache.has(key)) remoteReasoningCache.delete(key)
  if (remoteReasoningCache.size >= MAX_REMOTE_REASONING_CACHE) {
    const oldest = remoteReasoningCache.keys().next().value
    if (oldest !== undefined) remoteReasoningCache.delete(oldest)
  }
  remoteReasoningCache.set(key, [...levels])
}

/** 读取远端思考档位缓存。 */
function getCachedReasoningLevels(modelId: string): readonly string[] | undefined {
  return remoteReasoningCache.get(modelId.toLowerCase())
}

/** 构造好的上游请求体与模型信息。 */
export interface ZcodeInferPayload {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/**
 * 构造一次 Anthropic Messages 请求。
 *
 * 这是**纯函数**（输入 OpenAI 形状的 body，输出上游 body），故可被单测直接驱动
 * —— 无需构造网络流。
 */
export function buildZcodeInferPayload(
  credential: ProviderCredential,
  model: string,
  openAiBody: Record<string, unknown>,
): ZcodeInferPayload {
  const wire = Array.isArray(openAiBody.messages)
    ? (openAiBody.messages as Array<Record<string, unknown>>)
    : []
  // ⚠️ Anthropic 用**顶层 `system` 字段**，不是 `messages[0].role='system'`。
  const { system: callerSystem, rest } = splitSystemMessages(wire)
  const messages = withContextPrefix(toAnthropicMessages(rest))

  const wireModel = resolveZcodeWireModel(model)
  const entry = ZCODE_FALLBACK_MODELS.find((m) => m.id.toLowerCase() === wireModel.toLowerCase())
  const body: Record<string, unknown> = {
    model: wireModel,
    // ⚠️ `max_tokens` 是 Anthropic 的**必填**字段。深度思考模型（如 GLM-5.4）
    // 思维链常超过 8K token，缺省用 16384 避免未吐正文就被截断（上游上限 128000）。
    max_tokens: typeof openAiBody.max_tokens === 'number'
      && Number.isSafeInteger(openAiBody.max_tokens)
      && openAiBody.max_tokens > 0
      ? openAiBody.max_tokens
      : 16_384,
    system: buildZcodeSystemBlocks(callerSystem, {
      // ⚠️ Workers 里没有真实工作目录。官方声明「cwd is never "unknown" in
      // real traffic」，但这里**只能**给一个占位值 —— 编造一个像真的路径
      // 会让模型用相对路径瞎猜。用 `/workspace` 明确表示「服务端，无本地 FS」。
      cwd: '/workspace',
      provider: 'zcode',
      model: wireModel,
    }),
    messages,
    stream: true,
  }
  // temperature 与 top_p 互斥：传入了合法 temperature 时省略 top_p，
  // 仅在未设置 temperature 时才下发 top_p（上游对两者同传会拒或行为不定）。
  if (typeof openAiBody.temperature === 'number' && Number.isFinite(openAiBody.temperature)) {
    body.temperature = openAiBody.temperature
  } else if (typeof openAiBody.top_p === 'number' && Number.isFinite(openAiBody.top_p)) {
    body.top_p = openAiBody.top_p
  }
  if (Array.isArray(openAiBody.stop) && openAiBody.stop.length > 0) {
    body.stop_sequences = openAiBody.stop
  }
  // ⚠️ **tools 必须真的下发**（Anthropic 扁平 `input_schema` 形态）。
  if (Array.isArray(openAiBody.tools) && openAiBody.tools.length > 0) {
    const tools = toAnthropicTools(openAiBody.tools as Array<Record<string, unknown>>)
    if (tools.length > 0) {
      // ⚠️ 给**最后一个** tool 打 prompt caching 断点：前缀式缓存 ⇒
      // 覆盖「system + 全部 tools」整段。详见 `anthropic.ts` 的
      // `withToolCacheBreakpoint`。
      body.tools = withToolCacheBreakpoint(tools)
    }
  }
  const toolChoice = toAnthropicToolChoice(openAiBody.tool_choice)
  if (toolChoice !== undefined) body.tool_choice = toolChoice

  /**
   * ⚠️ **思考档位下发为 `output_config.effort`**。
   *
   * 协议名**不是** `reasoning_effort` —— 权威依据是上游 `client/configs` 里
   * 每个档位自带的写法（`src/zcode-product.ts:173-179`）：
   * ```json
   * { "path": ["output_config", "effort"], "value": "low" | "high" | "max" }
   * ```
   * 即官方把「怎么表达这个档位」也下发了 —— 照抄即可，不要自己发明字段名。
   *
   * ⚠️ 只在**模型确实声明了该档位**时才写：未知档位直接下发可能被上游拒，
   * 而请求体一旦被拒**整个推理就失败了**（档位只是锦上添花）。
   * 也不发默认值 —— 上游有自己的 `defaultLevel`，我们别去覆盖它。
   */
  const effort = openAiBody.reasoning_effort
  if (typeof effort === 'string' && effort.length > 0) {
    const allowedLevels = getCachedReasoningLevels(wireModel) ?? entry?.reasoningLevels
    if (allowedLevels?.includes(effort) === true) {
      body.output_config = { effort }
    }
  }

  return {
    url: ZCODE_PLAN_MESSAGES_URL,
    headers: buildZcodeHeaders(credential, { authorization: `Bearer ${credential.accessToken}` }),
    body,
  }
}

// ─────────────────────────── 错误分类 ───────────────────────────

/**
 * 从响应体提取结构化业务码（十进制字符串）。
 *
 * 先尝试 `JSON.parse` 读 `obj.code` / `obj.error.code`（有限整数或纯数字字符串）；
 * 解析失败且非 HTML（不以 `<` 开头）时走窄正则。
 *
 * ⚠️ 绝不用裸 `body.includes('1113')` 之类子串匹配 —— 会误伤 `11134`
 * 或 HTML 错误页里的 Request ID。
 */
export function extractZcodeBusinessCode(body: string): string | undefined {
  const trimmed = body.trim()
  if (trimmed.length === 0) return undefined
  let parsed: unknown
  let parsedOk = false
  try {
    parsed = JSON.parse(trimmed)
    parsedOk = true
  } catch {
    parsedOk = false
  }
  if (parsedOk) {
    if (!isRecord(parsed)) return undefined
    const candidates: unknown[] = [parsed['code']]
    const err = parsed['error']
    if (isRecord(err)) candidates.push(err['code'])
    for (const raw of candidates) {
      if (typeof raw === 'number' && Number.isInteger(raw)) return String(raw)
      if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return String(Number(raw.trim()))
    }
    return undefined
  }
  if (trimmed.startsWith('<')) return undefined
  const jsonLike = /"code"\s*:\s*"?(\d{3,6})"?/.exec(trimmed)
  if (jsonLike !== null) return jsonLike[1]
  const loose = /(?:^|[\s,{])code\s*[:=]\s*(\d{3,6})\b/i.exec(trimmed)
  if (loose !== null) return loose[1]
  return undefined
}

/**
 * 是否是**并发限流**（`3009 model concurrency limit exceeded`）。
 *
 * ⚠️ 它与 `429` 的另一种语义（额度用尽）**处置完全不同**：
 * 并发限流「等一下就能过」（重试），额度用尽要换账号。
 * 上游 `429 code:3009` 是**并发配额**，与剩余 token 无关
 * （`src/zcode-product.ts:75-82`）。
 *
 * ⚠️ 不判 HTTP 状态码：少数情况下上游用 200/403 包裹限流体。
 */
export function isZcodeConcurrencyLimited(status: number, body: string): boolean {
  void status
  if (extractZcodeBusinessCode(body) === ZCODE_CONCURRENCY_CODE) return true
  return /concurrency\s+limit/i.test(body)
}

/**
 * 是否是**额度用尽**（`1005 exceed quota limit` / `1113 余额不足`）。
 *
 * ⚠️ **必须排除 `3009`**：并发限流同样返回 429，但它「等一下就能过」，
 * 若被归到这里就会把账号错标成「当日用尽」（误伤一个完全可用的账号）。
 * 出处：`deepseek-harness-codearts/src/zcode-adapter.ts:1455-1472`。
 *
 * ⚠️ 文案兜底的关键词必须**窄**（`exceed quota limit` / `余额不足`）：
 * `quota` / `balance` 之类泛词会误伤模型正文里恰好讨论「额度」的内容。
 */
export function isZcodeQuotaExhausted(status: number, body: string): boolean {
  if (isZcodeConcurrencyLimited(status, body)) return false
  const code = extractZcodeBusinessCode(body)
  if (code === ZCODE_QUOTA_CODE || code === '1113') return true
  if (/余额不足/.test(body)) return true
  return /exceed\s+quota\s+limit|quota\s+(?:has\s+been\s+)?exhausted/i.test(body)
}

/** ZCode 错误细分类别。 */
export type ZcodeErrorCategory =
  | 'suspended'
  | 'quota_exhausted'
  | 'concurrency_limited'
  | 'auth_error'
  | 'upstream_error'

/**
 * 是否是**账号停用/风控拦截**（`3012` / `suspended` / `unusual activity`）。
 *
 * ⚠️ **绝对不可盲目重试、不可换号连坐**：3012 有阶梯账号冷却惩罚
 * （30 分钟 → 24 小时 → 停用），必须显式归类为 `suspended` 立刻止损。
 */
export function isZcodeSuspended(body: string): boolean {
  if (extractZcodeBusinessCode(body) === ZCODE_SUSPENDED_CODE) return true
  return /\bsuspended\b|unusual activity/i.test(body)
}

/** 是否是**风控拦截**（`3012` / `suspended`）—— 向后兼容旧导出名。 */
export function isZcodeRiskBlocked(body: string): boolean {
  return isZcodeSuspended(body)
}

/**
 * 是否是**静默空确认包**（HTTP 200 + 短 JSON `{code:0}` 且无任何正文/choices）。
 *
 * 上游在版本门控或静默拒收时会回这种 64 字节左右的空 ack —— 它不是成功，
 * 也不是额度耗尽，必须按可重试上游错误显式抛出。
 */
export function isZcodeSilentAck(body: string): boolean {
  const trimmed = body.trim()
  if (trimmed.length === 0 || trimmed.length >= 256) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return false
  }
  if (!isRecord(parsed)) return false
  const code = parsed['code']
  if (code !== 0 && code !== '0') return false
  const msg = parsed['msg']
  const message = parsed['message']
  if (msg !== undefined && msg !== '') return false
  if (message !== undefined && message !== '') return false
  if ('choices' in parsed || 'content' in parsed || 'candidates' in parsed) return false
  const data = parsed['data']
  if (isRecord(data)) {
    for (const key of ['content', 'choices', 'candidates', 'text', 'message']) {
      if (key in data) return false
    }
  } else if (typeof data === 'string' && data.length > 0) {
    return false
  }
  return true
}

/** 细粒度归类 ZCode 错误（含显式 `ProviderError.kind`）。 */
export function classifyZcodeError(
  status: number,
  body: string,
): { category: ZcodeErrorCategory; kind: ErrorKind; retryable: boolean; shouldRotate: boolean } {
  const code = extractZcodeBusinessCode(body)
  if (code === ZCODE_SUSPENDED_CODE || isZcodeSuspended(body)) {
    return { category: 'suspended', kind: 'request_illegal', retryable: false, shouldRotate: false }
  }
  if (code === ZCODE_QUOTA_CODE || code === '1113' || isZcodeQuotaExhausted(status, body)) {
    return { category: 'quota_exhausted', kind: 'credit_exhausted', retryable: false, shouldRotate: true }
  }
  if (code === ZCODE_CONCURRENCY_CODE || isZcodeConcurrencyLimited(status, body)) {
    return { category: 'concurrency_limited', kind: 'rate_limited', retryable: true, shouldRotate: true }
  }
  if (code === '3007') {
    return { category: 'upstream_error', kind: 'bad_request', retryable: false, shouldRotate: false }
  }
  if (status === 401 || code === '1002') {
    return { category: 'auth_error', kind: 'auth_error', retryable: false, shouldRotate: true }
  }
  if (status === 403) {
    return { category: 'auth_error', kind: 'auth_error', retryable: false, shouldRotate: false }
  }
  if (status === 429) {
    return { category: 'upstream_error', kind: 'rate_limited', retryable: true, shouldRotate: true }
  }
  if (status === 402) {
    return { category: 'upstream_error', kind: 'credit_exhausted', retryable: false, shouldRotate: true }
  }
  if (status >= 500) {
    return { category: 'upstream_error', kind: 'server', retryable: true, shouldRotate: false }
  }
  return { category: 'upstream_error', kind: 'unknown', retryable: false, shouldRotate: false }
}

/** HTTP 状态 → `ProviderError.retryable`。 */
export function isZcodeRetryable(status: number, body: string): boolean {
  return classifyZcodeError(status, body).retryable
}

/** 按响应体抛出带正确 `kind` 的 `ProviderError`（静默 ack 优先识别）。 */
function throwForZcodeBodyError(status: number, text: string): never {
  if (isZcodeSilentAck(text)) {
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: status,
      retryable: true,
      kind: 'server',
      message: 'ZCode 上游返回空确认包（疑似版本门控或静默拒收，非额度耗尽）',
    })
  }
  const classified = classifyZcodeError(status, text)
  const prefix = classified.category === 'suspended'
    ? 'ZCode 账号已触发风控/停用（3012 suspended，禁止重试）'
    : 'ZCode 推理失败'
  throw new ProviderError({
    provider: 'zcode',
    httpStatus: status,
    retryable: classified.retryable,
    kind: classified.kind,
    message: `${prefix}：http=${status} ${text.slice(0, 300)}`,
  })
}

// ─────────────────────────── 对话 ───────────────────────────

/** 首字节超时（建连 + 等到上游吐出第一个响应块）。 */
const FIRST_BYTE_TIMEOUT_MS = 120_000

/** 流空闲看门狗（收到首块后，连续无新数据超过该时长则判超时）。 */
const STREAM_IDLE_TIMEOUT_MS = 120_000

/** 发起对话（返回**已转成 OpenAI SSE** 的响应）。 */
async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const prepared = buildZcodeInferPayload(credential, request.model, request.body)

  /**
   * ⚠️ **超时必须由本层负责**，不能只依赖上游。
   *
   * 触发路径（真实缺陷，`src/zcode-anthropic.ts:295-315`）：上游建立连接后
   * **不吐任何数据**（智谱免费通道首字节实测有 20 秒以上长尾，也会整段静默），
   * 于是 `reader.read()` 永久挂起 —— 而它**不会被 abort 唤醒**。
   * 参考实现的解法：在 abort 时**主动 `reader.cancel()`**，
   * 让挂起的 `read()` 立刻以 `{ done: true }` 收尾。
   */
  const timeoutController = new AbortController()
  let firstByteTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => timeoutController.abort(),
    FIRST_BYTE_TIMEOUT_MS,
  )
  const clearFirstByteTimer = (): void => {
    if (firstByteTimer !== undefined) {
      clearTimeout(firstByteTimer)
      firstByteTimer = undefined
    }
  }
  const signal = AbortSignal.any([request.signal, timeoutController.signal])

  let res: Response
  try {
    res = await fetch(prepared.url, {
      method: 'POST',
      headers: prepared.headers,
      body: JSON.stringify(prepared.body),
      signal,
    })
  } catch (error) {
    clearFirstByteTimer()
    // ⚠️ **用户中断必须原样区分**：把它翻译成 TIMEOUT/TRANSPORT 会让
    // 「用户主动取消」变成「一次可重试的失败」（`src/zcode-adapter.ts:1199-1206`）。
    if (request.signal.aborted) {
      throw new ProviderError({ provider: 'zcode', message: '请求已被客户端取消' })
    }
    if (timeoutController.signal.aborted) {
      throw new ProviderError({
        provider: 'zcode',
        retryable: true,
        message: `ZCode 请求超时（${FIRST_BYTE_TIMEOUT_MS}ms 内未完成）—— 上游可能长时间不返回数据`,
      })
    }
    throw new ProviderError({
      provider: 'zcode',
      retryable: true,
      message: `ZCode 请求失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  if (!res.ok) {
    clearFirstByteTimer()
    // ⚠️ **必须先读体**：限流/额度/风控三种语义**全在响应体里**，
    // 而 body 只能读一次（`src/opencode-adapter.ts:543-556` 的同款纪律）。
    const text = await res.text().catch(() => '')
    throwForZcodeBodyError(res.status, text)
  }
  if (res.body === null) {
    clearFirstByteTimer()
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: 200,
      retryable: true,
      kind: 'server',
      message: '上游返回 200 但没有响应体',
    })
  }

  // HTTP 200 + application/json：上游把错误（或静默 ack）包在 JSON 里而不是 SSE。
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json')) {
    clearFirstByteTimer()
    const text = await res.text().catch(() => '')
    throwForZcodeBodyError(res.status, text)
  }

  // 非 JSON（预期 SSE）：先读首块（受首字节超时保护），区分空流 / 伪装 JSON 错误 / 正常 SSE。
  const reader = res.body.getReader()
  let firstChunk: Uint8Array | undefined
  let firstDone = false
  try {
    const first = await reader.read()
    if (first.done) {
      firstDone = true
    } else {
      firstChunk = first.value
    }
  } catch (error) {
    clearFirstByteTimer()
    void reader.cancel().catch(() => {})
    if (request.signal.aborted) {
      throw new ProviderError({ provider: 'zcode', message: '请求已被客户端取消' })
    }
    if (timeoutController.signal.aborted) {
      throw new ProviderError({
        provider: 'zcode',
        retryable: true,
        message: `ZCode 请求超时（${FIRST_BYTE_TIMEOUT_MS}ms 内未收到首字节）`,
      })
    }
    throw new ProviderError({
      provider: 'zcode',
      retryable: true,
      kind: 'server',
      message: `ZCode 读取响应流失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  clearFirstByteTimer()

  if (firstDone || firstChunk === undefined) {
    void reader.cancel().catch(() => {})
    if (request.signal.aborted) {
      throw new ProviderError({ provider: 'zcode', message: '请求已被客户端取消' })
    }
    if (timeoutController.signal.aborted) {
      throw new ProviderError({
        provider: 'zcode',
        retryable: true,
        message: `ZCode 请求超时（${FIRST_BYTE_TIMEOUT_MS}ms 内未收到首字节）`,
      })
    }
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: 200,
      retryable: true,
      kind: 'server',
      message: '上游返回空流',
    })
  }

  const decoder = new TextDecoder('utf-8')
  const firstText = decoder.decode(firstChunk, { stream: true })
  const trimmedFirst = firstText.trimStart()
  const looksLikeJsonBody = trimmedFirst.startsWith('{')
    && !firstText.includes('event:')
    && !firstText.includes('data:')

  if (looksLikeJsonBody) {
    // 伪装成 SSE 的 HTTP 200 JSON（错误信封或静默 ack）：继续读完（上限 8192 字节，限时 10s）再分类。
    const chunks: Uint8Array[] = [firstChunk]
    let total = firstChunk.byteLength
    const peekTimer = setTimeout(() => {
      void reader.cancel().catch(() => {})
    }, 10_000)
    try {
      while (total < 8192) {
        const next = await reader.read()
        if (next.done) break
        if (next.value !== undefined && next.value.byteLength > 0) {
          chunks.push(next.value)
          total += next.value.byteLength
        }
      }
    } catch {
      // 读取剩余块失败或超时也按已拿到的文本判定
    } finally {
      clearTimeout(peekTimer)
    }
    const joined = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      joined.set(chunk, offset)
      offset += chunk.byteLength
    }
    const text = new TextDecoder('utf-8').decode(joined)
    clearFirstByteTimer()
    void reader.cancel().catch(() => {})
    throwForZcodeBodyError(200, text)
  }

  // 正常 SSE：把首块重新前置，再交给 Anthropic → OpenAI 转换器。
  const replayStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(firstChunk)
    },
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          controller.close()
          return
        }
        if (next.value !== undefined) controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {})
    },
  })

  const converted = anthropicSseToOpenAiSse(replayStream, request.model)
  const convertedReader = converted.getReader()

  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let finished = false
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined

  function clearIdle(): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  function cancelUpstream(reason?: unknown): void {
    try {
      void reader.cancel(reason).catch(() => {})
    } catch {
      // 忽略取消竞态
    }
  }

  function finishStream(): void {
    if (finished) return
    finished = true
    clearIdle()
    request.signal.removeEventListener('abort', handleClientAbort)
  }

  function failStream(error: unknown): void {
    if (finished) return
    finishStream()
    cancelUpstream(error)
    try {
      streamController?.error(error)
    } catch {
      // 控制器可能已关闭
    }
  }

  function handleClientAbort(): void {
    failStream(new ProviderError({ provider: 'zcode', message: '请求已被客户端取消' }))
  }

  function armIdle(): void {
    clearIdle()
    if (finished) return
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      timeoutController.abort()
      failStream(new ProviderError({
        provider: 'zcode',
        httpStatus: 200,
        retryable: true,
        kind: 'server',
        message: `ZCode 流空闲超时（${STREAM_IDLE_TIMEOUT_MS}ms 未收到新数据）`,
      }))
    }, STREAM_IDLE_TIMEOUT_MS)
  }

  // 若在首块返回与建流之间客户端已取消，直接收尾并抛错，避免创建永远挂起的空流。
  if (request.signal.aborted) {
    void reader.cancel().catch(() => {})
    void convertedReader.cancel().catch(() => {})
    throw new ProviderError({ provider: 'zcode', message: '请求已被客户端取消' })
  }

  const withCleanup = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      if (request.signal.aborted) {
        handleClientAbort()
        return
      }
      request.signal.addEventListener('abort', handleClientAbort, { once: true })
      if (!finished) armIdle()
    },
    async pull(controller) {
      if (finished) return
      try {
        const next = await convertedReader.read()
        if (finished) return
        if (next.done) {
          finishStream()
          try {
            controller.close()
          } catch {
            // 已关闭
          }
          return
        }
        armIdle()
        if (next.value !== undefined && next.value.byteLength > 0) {
          try {
            controller.enqueue(next.value)
          } catch {
            // 下游已取消
          }
        }
      } catch (error) {
        failStream(error)
      }
    },
    cancel(reason) {
      finishStream()
      cancelUpstream(reason)
      return convertedReader.cancel(reason).catch(() => {})
    },
  })

  return new Response(withCleanup, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store',
    },
  })
}

// ─────────────────────────── 模型目录 / 余额 / 签到 ───────────────────────────

interface ZcodeRuleEntry {
  key?: string
  rule: Record<string, unknown>
}

/** 把 `providerRules` / `modelRules`（对象字典或数组两种形态）归一化成条目列表。 */
function collectZcodeRuleEntries(raw: unknown): ZcodeRuleEntry[] {
  const out: ZcodeRuleEntry[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue
      const keyCandidate = item['id'] ?? item['providerId'] ?? item['modelId'] ?? item['key']
      const entry: ZcodeRuleEntry = { rule: item }
      if (typeof keyCandidate === 'string' && keyCandidate.length > 0) entry.key = keyCandidate
      out.push(entry)
    }
    return out
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (!isRecord(value)) continue
      out.push({ key, rule: value })
    }
  }
  return out
}

/** 收集规则条目的所有标识（字典 key 与 rule 内 id/providerId/key）。 */
function zcodeRuleEntryIdentifiers(entry: ZcodeRuleEntry): string[] {
  const ids: string[] = []
  if (typeof entry.key === 'string' && entry.key.length > 0) ids.push(entry.key)
  for (const field of ['id', 'providerId', 'provider_id', 'key']) {
    const value = entry.rule[field]
    if (typeof value === 'string' && value.length > 0) ids.push(value)
  }
  return ids
}

/** 从数组或对象字典提取思考档位键。 */
function extractZcodeLevelKeys(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const keys: string[] = []
    for (const item of raw) {
      if (typeof item === 'string' && item.length > 0) keys.push(item)
      else if (isRecord(item)) {
        const value = item['value'] ?? item['id'] ?? item['level'] ?? item['key']
        if (typeof value === 'string' && value.length > 0) keys.push(value)
      }
    }
    return keys
  }
  if (isRecord(raw)) return Object.keys(raw)
  return []
}

/** 解析 CDN r52 `modelRules` 中的思考档位配置。 */
function parseZcodeR52Reasoning(rule: Record<string, unknown>): { levels?: string[]; defaultLevel?: string } {
  let levels: string[] | undefined
  let defaultLevel: string | undefined
  const reasoningLevel = rule['reasoningLevel']
  if (isRecord(reasoningLevel)) {
    const keys = extractZcodeLevelKeys(reasoningLevel['values'])
    if (keys.length > 0) levels = orderReasoningLevels(keys)
    const def = reasoningLevel['defaultValue']
    if (typeof def === 'string' && def.length > 0) defaultLevel = def
  }
  const reasoning = rule['reasoning']
  if (isRecord(reasoning)) {
    if (levels === undefined) {
      const keys = extractZcodeLevelKeys(reasoning['levels'])
      if (keys.length > 0) levels = orderReasoningLevels(keys)
    }
    if (defaultLevel === undefined) {
      const def = reasoning['defaultLevel']
      if (typeof def === 'string' && def.length > 0) defaultLevel = def
    }
  }
  return {
    ...(levels !== undefined ? { levels } : {}),
    ...(defaultLevel !== undefined ? { defaultLevel } : {}),
  }
}

/** 把 `modelRules` 归一化成 `modelId.toLowerCase() → rule` 映射。 */
function buildZcodeModelRuleMap(raw: unknown): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!isRecord(item)) continue
      const id = item['modelId'] ?? item['id'] ?? item['key']
      if (typeof id === 'string' && id.length > 0) map.set(id.toLowerCase(), item)
    }
    return map
  }
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (!isRecord(value)) continue
      map.set(key.toLowerCase(), value)
      const alias = value['modelId'] ?? value['id']
      if (typeof alias === 'string' && alias.length > 0) map.set(alias.toLowerCase(), value)
    }
  }
  return map
}

/** 结合 `modelRules`（缺字段回落兜底表，再否则保守值）生成单个模型条目。 */
function parseZcodeR52Model(id: string, rule: Record<string, unknown> | undefined): ZcodeFallbackModel {
  const fallback = ZCODE_FALLBACK_MODELS.find((m) => m.id.toLowerCase() === id.toLowerCase())
  const positive = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
  const maxOutputRaw = rule?.['maxOutputTokens']
  const maxOutput = typeof maxOutputRaw === 'number'
    ? positive(maxOutputRaw)
    : isRecord(maxOutputRaw) ? positive(maxOutputRaw['max']) : undefined
  const contextWindow = positive(rule?.['contextWindow']) ?? fallback?.contextWindow ?? 200_000
  const maxTokens = maxOutput
    ?? positive(rule?.['maxCompletionTokens'])
    ?? positive(rule?.['maxTokens'])
    ?? fallback?.maxTokens
    ?? 32_768
  const capabilities = rule !== undefined && isRecord(rule['capabilities']) ? rule['capabilities'] : undefined
  let supportsImage = fallback?.supportsImage ?? false
  if (rule !== undefined) {
    if (rule['supportsImage'] === true || capabilities?.['vision'] === true) supportsImage = true
    else if (rule['supportsImage'] === false || capabilities?.['vision'] === false) supportsImage = false
  }
  const reasoning = rule === undefined ? {} : parseZcodeR52Reasoning(rule)
  const reasoningLevels = reasoning.levels ?? fallback?.reasoningLevels
  const defaultReasoningLevel = reasoning.defaultLevel ?? fallback?.defaultReasoningLevel
  const name = rule !== undefined && typeof rule['name'] === 'string' && rule['name'].length > 0
    ? rule['name']
    : id
  return {
    id,
    name,
    contextWindow,
    maxTokens,
    supportsImage,
    ...(reasoningLevels !== undefined ? { reasoningLevels: [...reasoningLevels] } : {}),
    ...(defaultReasoningLevel !== undefined ? { defaultReasoningLevel } : {}),
  }
}

/** 解析 CDN r52 结构（`config.providerConfigRules` + `config.modelConfigRules`）。 */
function parseZcodeR52Config(config: Record<string, unknown>): ZcodeFallbackModel[] {
  const providerConfigRules = isRecord(config['providerConfigRules']) ? config['providerConfigRules'] : undefined
  if (providerConfigRules === undefined) return []
  const modelConfigRules = isRecord(config['modelConfigRules']) ? config['modelConfigRules'] : undefined
  const providerEntries = collectZcodeRuleEntries(providerConfigRules['providerRules'])
  if (providerEntries.length === 0) return []
  const preferred = new Set(['account:zai-start-plan', 'account:bigmodel-start-plan'])
  const hasBuiltinIds = (entry: ZcodeRuleEntry): boolean => {
    const ids = entry.rule['builtinModelIds']
    return Array.isArray(ids) && ids.some((v) => typeof v === 'string' && v.trim().length > 0)
  }
  const matchesPreferred = (entry: ZcodeRuleEntry): boolean =>
    zcodeRuleEntryIdentifiers(entry).some((id) => preferred.has(id))
  const matchesStartPlan = (entry: ZcodeRuleEntry): boolean =>
    zcodeRuleEntryIdentifiers(entry).some((id) => id.includes('start-plan'))
  const chosen = providerEntries.find((entry) => matchesPreferred(entry) && hasBuiltinIds(entry))
    ?? providerEntries.find((entry) => matchesStartPlan(entry) && hasBuiltinIds(entry))
  if (chosen === undefined) return []
  const modelRuleMap = buildZcodeModelRuleMap(modelConfigRules?.['modelRules'])
  const seen = new Set<string>()
  const out: ZcodeFallbackModel[] = []
  for (const raw of chosen.rule['builtinModelIds'] as unknown[]) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id.length === 0) continue
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(parseZcodeR52Model(id, modelRuleMap.get(key)))
  }
  return out
}

/**
 * 从 CDN 返回的 `builtin_provider_config_json` 对象中提取模型列表。
 *
 * 兼容多种上游嵌套形态：`{ config: { providerConfigRules, modelConfigRules } }`（r52）、
 * `{ builtinModels }`、`{ models }`、`{ data: { builtinModels } }`、
 * `{ providers: [{ models }] }` 或直接数组/对象映射。
 */
export function parseZcodeBuiltinProviderConfig(raw: unknown): ZcodeFallbackModel[] {
  if (raw === null || raw === undefined) return []
  if (Array.isArray(raw)) return parseZcodeRemoteModels(raw)
  if (typeof raw !== 'object') return []
  const obj = raw as Record<string, unknown>
  const collected: ZcodeFallbackModel[] = []
  const pushAll = (items: ZcodeFallbackModel[]): void => {
    for (const item of items) {
      if (!collected.some((existing) => existing.id.toLowerCase() === item.id.toLowerCase())) {
        collected.push(item)
      }
    }
  }
  // CDN r52 结构优先合入
  if (isRecord(obj.config)) pushAll(parseZcodeR52Config(obj.config))
  if (obj.builtinModels !== undefined) pushAll(parseZcodeRemoteModels(obj.builtinModels))
  if (obj.models !== undefined) pushAll(parseZcodeRemoteModels(obj.models))
  if (typeof obj.data === 'object' && obj.data !== null) {
    pushAll(parseZcodeBuiltinProviderConfig(obj.data))
  }
  if (Array.isArray(obj.providers)) {
    for (const provider of obj.providers) {
      if (typeof provider === 'object' && provider !== null) {
        const rec = provider as Record<string, unknown>
        if (rec.models !== undefined) pushAll(parseZcodeRemoteModels(rec.models))
        if (rec.builtinModels !== undefined) pushAll(parseZcodeRemoteModels(rec.builtinModels))
      }
    }
  }
  if (collected.length === 0) {
    // 兼容按 key 索引的对象字典（如 {"0": {...}, "glm-5.4": {...}}）
    pushAll(parseZcodeRemoteModels(obj))
  }
  return collected
}

/** 合并多来源 ZCode 模型目录（先来者优先，大小写不敏感去重）。 */
function mergeZcodeModels(...lists: ReadonlyArray<readonly ZcodeFallbackModel[]>): ZcodeFallbackModel[] {
  const seen = new Set<string>()
  const out: ZcodeFallbackModel[] = []
  for (const list of lists) {
    for (const model of list) {
      const key = model.id.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(model)
    }
  }
  return out
}

/** 拉模型目录（远端 `client/configs` + `builtin_provider_config_json` CDN JSON，失败回退兜底表）。 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  // 始终使用 max(凭据版本, 4.2.1) 的严格三段 semver 请求目录，确保拿到 4.x 新模型（GLM-5.4）
  const appVersion = resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION])
  const url = `${ZCODE_CLIENT_CONFIGS_URL}?app_version=${encodeURIComponent(appVersion)}&platform=win32-x64`
  const finalize = (models: readonly ZcodeFallbackModel[]): ProviderModel[] => {
    for (const model of models) {
      setCachedReasoningLevels(model.id, model.reasoningLevels)
    }
    return toProviderModels(models)
  }
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: buildZcodeHeaders(credential, {
        authorization: `Bearer ${credential.accessToken}`,
        json: false,
      }),
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    })
    if (!res.ok) return finalize(ZCODE_FALLBACK_MODELS)
    const parsed = (await res.json()) as {
      data?: {
        builtinModels?: unknown
        builtin_provider_config_json?: unknown
        configs?: { builtin_provider_config_json?: unknown }
        draftModelMigration?: { targetModelId?: unknown }
      }
      configs?: { builtin_provider_config_json?: unknown }
      draftModelMigration?: { targetModelId?: unknown }
    }

    let cdnModels: ZcodeFallbackModel[] = []
    const builtinConfigRef = parsed.data?.configs?.builtin_provider_config_json
      ?? parsed.configs?.builtin_provider_config_json
      ?? parsed.data?.builtin_provider_config_json

    if (typeof builtinConfigRef === 'string') {
      const trimmed = builtinConfigRef.trim()
      if (/^https?:\/\//i.test(trimmed)) {
        // ⚠️ 严格白名单校验 https://*.z.ai，防止上游异常下发内网/恶意地址导致 SSRF
        if (isAllowedZcodeCdnUrl(trimmed)) {
          try {
            const cdnRes = await fetch(trimmed, {
              method: 'GET',
              signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            })
            if (cdnRes.ok) {
              const cdnJson: unknown = await cdnRes.json()
              cdnModels = parseZcodeBuiltinProviderConfig(cdnJson)
            }
          } catch {
            // CDN 拉取失败不影响主响应解析与兜底表
          }
        }
      } else if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          cdnModels = parseZcodeBuiltinProviderConfig(JSON.parse(trimmed))
        } catch {
          // 非法内联 JSON 忽略
        }
      }
    } else if (builtinConfigRef !== undefined && builtinConfigRef !== null) {
      cdnModels = parseZcodeBuiltinProviderConfig(builtinConfigRef)
    }

    const inlineModels = parseZcodeRemoteModels(parsed.data?.builtinModels)
    const merged = mergeZcodeModels(cdnModels, inlineModels)

    // `draftModelMigration.targetModelId`：上游可能把旧模型迁移到新模型 ID，
    // 若它不在合并列表里则合入（优先兜底表同名条目，否则保守默认值）。
    const rawTarget = parsed.data?.draftModelMigration?.targetModelId
      ?? parsed.draftModelMigration?.targetModelId
    if (typeof rawTarget === 'string' && rawTarget.trim().length > 0) {
      const targetId = rawTarget.trim()
      if (!merged.some((m) => m.id.toLowerCase() === targetId.toLowerCase())) {
        const fallbackEntry = ZCODE_FALLBACK_MODELS.find(
          (m) => m.id.toLowerCase() === targetId.toLowerCase(),
        )
        merged.push(fallbackEntry ?? {
          id: targetId,
          name: targetId,
          contextWindow: 200_000,
          maxTokens: 32_768,
          supportsImage: false,
        })
      }
    }
    // ⚠️ 远端为空时**回退兜底表**，不让目录拉取失败让 provider 不可用
    return finalize(merged.length > 0 ? merged : ZCODE_FALLBACK_MODELS)
  } catch {
    return finalize(ZCODE_FALLBACK_MODELS)
  }
}

/** 兜底表 → 统一形状。 */
export function toProviderModels(models: readonly ZcodeFallbackModel[]): ProviderModel[] {
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.contextWindow,
    maxOutput: m.maxTokens,
    supportsImage: m.supportsImage,
    // ⚠️ 上游 `client/configs` **没有**免费标记字段（额度按账号计量）。
    // 给 false = 「不知道」，而不是猜 —— 猜错会让客户端把付费模型当免费刷。
    isFree: false,
    ...(m.reasoningLevels !== undefined ? { reasoningEfforts: [...m.reasoningLevels] } : {}),
    ...(m.defaultReasoningLevel !== undefined ? { defaultEffort: m.defaultReasoningLevel } : {}),
  }))
}

/**
 * 解析上游 `client/configs` 的 `builtinModels`。
 *
 * ## 上游形状（实测，`src/zcode-upstream.ts:458-476`）
 *
 * ⚠️ `builtinModels` 是**对象**（键是序号字串，实测
 * `{"0": {…GLM-5.3}, "1": {…GLM-5.3-Flash}}`）。用 `Array.isArray` 判定会得到
 * 「0 个模型」的**假阴性**（首跑真踩过）。
 */
export function parseZcodeRemoteModels(raw: unknown): ZcodeFallbackModel[] {
  if (typeof raw !== 'object' || raw === null) return []
  const entries = Array.isArray(raw) ? raw : Object.values(raw as Record<string, unknown>)
  const out: ZcodeFallbackModel[] = []
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  for (const item of entries) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const id = record.modelId ?? record.id
    if (typeof id !== 'string' || id.length === 0) continue
    const capabilities = record.capabilities
    const vision = typeof capabilities === 'object' && capabilities !== null
      ? (capabilities as { vision?: unknown }).vision === true
      : false
    const reasoning = record.reasoning
    let reasoningLevels: string[] | undefined
    let defaultReasoningLevel: string | undefined
    if (typeof reasoning === 'object' && reasoning !== null) {
      const levels = (reasoning as { levels?: unknown }).levels
      if (typeof levels === 'object' && levels !== null) {
        const keys = Object.keys(levels as Record<string, unknown>)
        if (keys.length > 0) reasoningLevels = orderReasoningLevels(keys)
      }
      const def = (reasoning as { defaultLevel?: unknown }).defaultLevel
      if (typeof def === 'string' && def.length > 0) defaultReasoningLevel = def
    }
    const contextWindow = num(record.contextWindow)
    const maxTokens = num(record.maxCompletionTokens ?? record.maxTokens)
    out.push({
      id,
      name: typeof record.name === 'string' && record.name.length > 0 ? record.name : id,
      // 缺字段时给保守值（0 会让客户端认为「无窗口」而拒绝自动压缩）。
      contextWindow: contextWindow !== undefined && contextWindow > 0 ? contextWindow : 200_000,
      maxTokens: maxTokens !== undefined && maxTokens > 0 ? maxTokens : 32_768,
      supportsImage: vision,
      ...(reasoningLevels !== undefined ? { reasoningLevels } : {}),
      ...(defaultReasoningLevel !== undefined ? { defaultReasoningLevel } : {}),
    })
  }
  return out
}

/**
 * 把档位键排成 IDE 的展示序。
 *
 * ⚠️ **不能直接用对象的键序**：上游 JSON 里 `levels` 的插入序实测是
 * `low, max, high`，而 IDE 的档位条显示 `low, high, max`（用户截图为证）。
 * 已知档位按 `none → minimal → low → medium → high → xhigh → max` 排，
 * 未知的按原序追加。出处：`src/zcode-upstream.ts:543-555`。
 */
function orderReasoningLevels(keys: readonly string[]): string[] {
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const known = order.filter((level) => keys.includes(level))
  const unknown = keys.filter((key) => !order.includes(key))
  return [...known, ...unknown]
}

/**
 * 查余额（`GET /api/v1/zcode-plan/billing/balance`）。
 *
 * ⚠️ **`Authorization` 必需**（缺则 401）；`X-Device-Mid` 也必需
 * （缺则 400 code 3001）。出处：`src/zcode-upstream.ts:193-201`。
 *
 * ⚠️ **单位是 token，不是「积分」**（真实缺陷，用户报障）：
 * 上游桶里有 `unit_type: "token"`、`meter: "model_usage"`，
 * 界面应显示 `94.54M` tokens 这种格式。本项目 `ProviderBalance` 只有数字
 * （没有单位字段），故把 `unit_type` 写进 `packages[].name` 让面板能带上它。
 * 出处：`src/zcode-upstream.ts:93-122`。
 */
/**
 * 每日签到（领取每日积分）。
 *
 * ## ⚠️ 诚实说明：本函数**大概率会失败**，原因在上游而不在我们
 *
 * 领取端点 `/zcode-plan/billing/claim` **始终强制索要阿里云 captcha**
 * （实测：带非法 captcha 与不带 captcha 都回 `400 / code 3007`，
 * 且验证码校验**前置于** plan 校验）—— 参考
 * `deepseek-harness-codearts/src/zcode-upstream.ts:14,73`。
 *
 * 而阿里云验证码是**网页 SDK**，必须由真实浏览器过风控
 *（参考实现为此在本机起了 `CarrierPageServer` 小服务 + headful Chromium；
 * `zcode-captcha.ts` 实测 `--headless=new` 也过不了）。
 * **Workers 没有 listen socket、也拉不起浏览器** ⇒ 这条链在架构上不成立。
 *
 * ## 那为什么还要实现它
 *
 * 用户明确要求「加上 zcode 签到，接受会经常失败」。故这里**如实发起请求**：
 * - 先查 `preview`（**不需要 captcha**）—— 这一步能成功，让用户知道
 *   「有没有可领的」；
 * - 再尝试 `claim` —— 若上游回 3007，就**如实把上游原话报出来**，
 *   而不是编造「签到成功」，也不是静默跳过。
 *
 * ⚠️ **绝不伪造成功**：`CheckinResult` 的成功路径只在真的拿到业务码 0 时走。
 * 谎报签到成功会让用户以为积分到账了 —— 那比失败更糟。
 *
 * ⚠️ 也**不做 captcha 绕过尝试**：那既不可行（没有浏览器），
 * 也是在主动对抗上游风控（本项目 §3.1 的合规红线）。
 */
async function checkin(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<CheckinResult> {
  // ⓪ **先补发客户端活跃上报 —— 这一步不做，下面 preview 永远是空的。**
  // 参考实现实测：补 POST /api/v1/event/report {app_launch, app_daily_active}
  // 之前 preview 恒为 `plans: []`，补之后才有可领计划；服务端不会主动推送活动。
  // 上报幂等（按 device_mid + 日期去重）、不需要 Authorization，但需要 X-Device-Mid。
  // 失败不阻塞（下一次调用会再补）。
  for (const event of ['app_launch', 'app_daily_active']) {
    try {
      const eventRes = await fetch(ZCODE_EVENT_REPORT_URL, {
        method: 'POST',
        headers: buildZcodeHeaders(credential, { json: true }),
        body: JSON.stringify({
          event,
          // ⚠️ 必须用 EXTRA_* 常量（存储键是 camelCase deviceMid/appVersion）。
          device_mid: credential.extras[EXTRA_DEVICE_MID] ?? credential.uid,
          platform: 'win32',
          app_version: resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION]),
        }),
        signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      })
      await eventRes.body?.cancel().catch(() => {})
    } catch {
      // 上报失败不阻塞签到尝试 —— 上游可能只是瞬时抖动。
    }
  }

  // ① 再查可领取计划（不需要 captcha）。
  let claimable: string[] = []
  let previewError: string | undefined
  try {
    // 必须带 app_version 与 platform=win32（参考实现逐字如此）。
    const appVersion = resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION])
    const previewUrl =
      `${ZCODE_BILLING_PREVIEW_URL}?app_version=${encodeURIComponent(appVersion)}&platform=win32`
    // ⚠️ 不带 Authorization（官方端点表明确写「否」）。
    const preview = await fetch(previewUrl, {
      method: 'GET',
      headers: buildZcodeHeaders(credential, { json: false }),
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    })
    if (!preview.ok) {
      const snippet = (await preview.text().catch(() => '')).trim().slice(0, 120)
      previewError = snippet.length > 0
        ? `HTTP ${preview.status} ${snippet}`
        : `HTTP ${preview.status}`
    } else {
      const body = (await preview.json().catch(() => undefined)) as
        | { data?: { plans?: Array<Record<string, unknown>> } }
        | undefined
      if (body === undefined) {
        previewError = 'HTTP 200 响应不是合法 JSON'
      } else {
        const plans = body?.data?.plans
        if (Array.isArray(plans)) {
          // 🔴 判据是「plan_id 非空」（上游没有 claimable/can_claim/available 字段）。
          claimable = plans
            .filter((x) => x !== null && typeof x === 'object')
            .map((x) => (x as Record<string, unknown>)['plan_id'])
            .filter((id): id is string => typeof id === 'string' && id !== '')
        }
      }
    }
  } catch (error) {
    previewError = error instanceof Error ? error.message : String(error)
  }

  // ⚠️ 预览查询失败必须如实抛错，绝不返回假 alreadyDone: true（否则用户以为已领过）。
  if (previewError !== undefined) {
    throw new ProviderError({
      provider: 'zcode',
      retryable: true,
      kind: 'server',
      message: `ZCode 签到预览查询失败：${previewError}`,
    })
  }

  if (claimable.length === 0) {
    // 没有可领的 ⇒ 这是**正常状态**（今天已领过 / 没有活动），不是错误。
    return { alreadyDone: true, gained: 0, detail: '没有可领取的每日积分（可能今天已领取）' }
  }

  // ② 尝试领取。⚠️ 不带 captcha 头 —— 我们知道它会失败，
  //    但**如实发起**比直接抛「不可用」更诚实：上游若哪天放宽了校验，
  //    这里就自然开始工作，无需再改代码。
  const res = await fetch(ZCODE_BILLING_CLAIM_URL, {
    method: 'POST',
    headers: buildZcodeHeaders(credential, { authorization: `Bearer ${credential.accessToken}` }),
    body: JSON.stringify({ plan_id: claimable[0] }),
    signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  const text = await res.text().catch(() => '')
  // ⚠️ 业务码可能是**纯数字字符串**（参考实现踩过：只认 number 会让风控码
  //    整条丢失，见 `zcode-upstream.ts:518-528`）。
  let code: number | undefined
  let msg = ''
  try {
    const parsed = JSON.parse(text) as { code?: unknown; msg?: unknown; message?: unknown }
    const raw = parsed.code
    code = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : undefined
    msg = typeof parsed.msg === 'string' ? parsed.msg : typeof parsed.message === 'string' ? parsed.message : ''
  } catch {
    // 非 JSON：保留原文供错误信息使用
  }

  if (code === 0) {
    return { alreadyDone: false, gained: 0, detail: `签到成功（${claimable.length} 个待领计划）` }
  }
  // ⚠️ 3007 = captcha 被拒；这是**最可能**的结果，文案要说清「是验证码，不是你的账号坏了」。
  if (code === 3007) {
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: res.status,
      message:
        'ZCode 签到需要阿里云验证码（上游强制要求真实浏览器过风控）。'
        + '本无头服务端无法拉起真实浏览器过风控，故签到做不到 —— '
        + '这不是你的账号问题，推理功能完全不受影响。'
        + (msg !== '' ? `上游原话：${msg}` : ''),
    })
  }
  throw new ProviderError({
    provider: 'zcode',
    httpStatus: res.status,
    message: `ZCode 签到失败（code=${String(code)}）：${msg || text.slice(0, 160) || `HTTP ${res.status}`}`,
  })
}

async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const appVersion = resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION])
  const res = await fetch(`${ZCODE_BILLING_BALANCE_URL}?app_version=${encodeURIComponent(appVersion)}`, {
    method: 'GET',
    headers: buildZcodeHeaders(credential, { authorization: `Bearer ${credential.accessToken}` }),
    signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: res.status,
      retryable: isZcodeRetryable(res.status, text),
      kind: classifyZcodeError(res.status, text).kind,
      message: `ZCode 余额查询失败：http=${res.status} ${text.slice(0, 200)}`,
    })
  }
  // ⚠️ **响应可能没有 `data` 包裹**（实测）。
  //
  // 线上实测原文是：
  // ```json
  // {"server_time":1791524120,"plans":[],"balances":[]}
  // ```
  // 而参考实现的类型标注写的是 `data.balances`（`zcode-upstream.ts:271-277`）。
  // ⇒ 两种形态都要认：**先看 `data`，没有就回落顶层**。
  //
  // ⚠️ 我第一版只读 `parsed.data` ⇒ 对上面这个真实响应恒判「缺少 data 字段」，
  // 于是 zcode 的余额**永远查不出来**（面板显示错误、账号卡片无积分）。
  // 这类「层级猜错」的缺陷不会报错得很难看，只会让功能静默失效。
  const parsed = (await res.json()) as {
    data?: { displayMode?: unknown; balances?: unknown; plans?: unknown }
    displayMode?: unknown
    balances?: unknown
    plans?: unknown
  }
  // 顶层与 `data` 里各字段取并集（顶层优先，因为实测顶层才是真实形态）
  const data = {
    displayMode: parsed.displayMode ?? parsed.data?.displayMode,
    balances: parsed.balances ?? parsed.data?.balances,
    plans: parsed.plans ?? parsed.data?.plans,
  }
  if (data.balances === undefined && data.plans === undefined) {
    throw new ProviderError({
      provider: 'zcode',
      message: `ZCode 余额响应缺少 balances/plans 字段（原文：${JSON.stringify(parsed).slice(0, 200)}）`,
    })
  }
  // ⚠️ 企业版不下发额度数字、只给外部链接 ⇒ **抛错说明**，不要显示成 0
  //（0 是「已用光」的语义，会误导用户）。
  if (data.displayMode === 'enterprise') {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 企业版账号不下发额度数字（只在客户端内展示外部链接），无法查余额',
    })
  }
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const rawBuckets = Array.isArray(data.balances) ? data.balances : []
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  const now = Date.now()
  let total = 0
  let remaining = 0
  let earliestExpiry = 0
  for (const item of rawBuckets) {
    if (typeof item !== 'object' || item === null) continue
    const bucket = item as Record<string, unknown>
    const showName = typeof bucket.show_name === 'string' && bucket.show_name.length > 0
      ? bucket.show_name
      : 'ZCode 额度'
    // ⚠️ 单位字段必须带上：上游说 `unit_type: "token"`，界面据此显示 M 量级。
    const unit = typeof bucket.unit_type === 'string' && bucket.unit_type.length > 0
      ? bucket.unit_type
      : 'token'
    // 优先用 available（若给了），否则用 remaining。
    const amount = num(bucket.available_units) ?? num(bucket.remaining_units) ?? 0
    const bucketTotal = num(bucket.total_units) ?? 0
    // ⚠️ 过滤零额度桶（0/0）：不再构造毫无意义的 0/0 假包污染面板与额度统计。
    if (amount <= 0 && bucketTotal <= 0) continue
    // ⚠️ 到期时间是 Unix **秒**，本项目用**毫秒** —— 不换算会得到一个
    // 1970 年的时刻（`AGENTS.md` 的「expiresAt 单位」踩坑记录）。
    const expiresAt = num(bucket.expires_at)
    const expiryMs = expiresAt !== undefined && expiresAt > 0 ? expiresAt * 1000 : 0
    // 过滤已过期的包，避免把死包计入可用余额与临期统计（保留 expiryMs === 0 的永久包）。
    if (expiryMs > 0 && expiryMs <= now) continue
    packages.push({ name: `${showName}（${unit}）`, amount, expiry: expiryMs })
    remaining += amount
    total += bucketTotal
    if (expiryMs > 0 && (earliestExpiry === 0 || expiryMs < earliestExpiry)) earliestExpiry = expiryMs
  }
  // ## 🔴 `balances: []`（或全为零额度桶）**是正常的** —— 不能当异常抛
  if (packages.length === 0) {
    // ⚠️ 顺带把 `plans` 里的可领额度也算进去 —— 那才是每日赠送额度的真实位置。
    const rawPlans = Array.isArray(data.plans) ? data.plans : []
    const planPackages: Array<{ name: string; amount: number; expiry: number }> = []
    for (const item of rawPlans) {
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      const planId = rec['plan_id']
      if (typeof planId !== 'string' || planId === '') continue
      const name = typeof rec['name'] === 'string' && rec['name'] !== '' ? rec['name'] : 'ZCode 每日额度'
      const amount = num(rec['amount'])
      if (amount !== undefined && amount <= 0) continue
      planPackages.push({
        name: amount !== undefined ? `可领：${name}（${amount}）` : `可领：${name}`,
        amount: amount ?? 0,
        expiry: 0,
      })
    }
    return {
      total: 0,
      expiring: 0,
      earliestExpiry: 0,
      unit: 'token',
      // 无有效桶且无计划时返回空数组，绝不构造 0/0 假包
      packages: planPackages,
    }
  }
  // 上报真实可用余额（remaining）与限时桶总额（expiring）。
  const expiring = packages.reduce((sum, pkg) => sum + (pkg.expiry > 0 ? pkg.amount : 0), 0)
  return { total: remaining, expiring, earliestExpiry, unit: 'token', packages }
}


// ─────────────────────────── Provider ───────────────────────────

export const zcodeProvider: Provider = {
  /** 对象判别式：`zcode` 独有字段（`zcode_jwt` / `device_mid`）。 */
  matchesShape(input) {
    return readString(input, ['zcode_jwt', 'zcodeJwt', 'device_mid', 'deviceMid']) !== undefined
  },

  /** 裸字符串判别式：三段式 JWT（zcode 的 `zcode_jwt`）。 */
  bareStringPattern: /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,

  id: 'zcode',
  name: 'ZCode (智谱)',
  capabilities: {
    /**
     * ✅ **可在 Workers 完成**：ZCode 用的是**服务端中介的设备授权流**
     * （`POST /api/v1/oauth/cli/init` → 用户在浏览器授权 → 
     * `GET /api/v1/oauth/cli/poll/{flow_id}`），
     * 完全**不经 `zcode://` 自定义协议回调**，故普通服务器进程就能走完。
     * 出处：`deepseek-harness-codearts/src/zcode-login.ts:1-28`。
     *
     * ⚠️ **需要网关层接线**：本文件导出了
     * {@link startZcodeLogin} / {@link pollZcodeLogin}，
     * 但 `src/index.ts` 的 `/admin/login/*` 目前只分派 workbuddy。
     */
    login: true,
    listModels: true,
    chat: true,
    balance: true,
    /**
     * ❌ **签到不可用** —— `billing/claim` 恒索要阿里云 captcha，
     * 而产出它必须 **headful** 浏览器。见 {@link checkin} 的完整依据。
     */
    /**
     * ⚠️ **改为 `true`（用户要求「加上 zcode 签到，接受会经常失败」）**，
     * 但如实声明它**大概率失败**：上游强制阿里云 captcha，Workers 无浏览器。
     * 详见 `checkin()` 的文档注释。
     */
    checkin: true,
    /**
     * ⚠️ 上游 `billing/claim` 强制索要阿里云人机验证码（需真实浏览器完成校验，
     * 无头环境尝试会返回上游 3007 拒绝），故后台定时无法静默代签。
     *
     * ✅ 模型推理完全不受影响（自 3.14.4 起模型请求无需验证码）；活动免费额度卡可由面板浏览器验证弹窗或官方桌面端领取。
     */
    checkinBlockedReason:
      '每日自动签到因上游强制阿里云人机验证码校验，无法在纯后台静默代签（无头尝试会返回上游 3007 拒绝），模型推理不受影响。'
      + '如需领取活动免费额度，可直接使用上方「免费额度卡」通过浏览器验证领取，或前往官方 ZCode 桌面端领取后刷新余额。',
  },
  parseCredential,
  listModels,
  chat,
  balance,
  checkin,
  // ⚠️ **刻意不提供 `refresh`**：ZCode 凭据是静态的、没有续期端点。
  // 完整依据与行为影响见上方「刻意不实现 refresh()」一节。
  shouldRotate(status, bodyText) {
    return classifyZcodeError(status, bodyText).shouldRotate
  },
}

// ─────────────────────────── 设备码登录 ───────────────────────────

/**
 * ZCode 登录请求的 `X-Platform` 值。
 *
 * ⚠️ 上游最新参考实现（`zcode-login.ts:181` / `zcode-upstream.ts` 2026-10-25
 * 抓包审计）是 **`win32-x64`**，旧版写的 `win32` 与官方客户端不一致。
 */
export const ZCODE_LOGIN_PLATFORM = 'win32-x64'

/** 登录 OAuth 渠道（官方 GUI 支持三家）。 */
export type ZcodeAuthProvider = 'bigmodel' | 'zai' | 'zai_cn'

/** 合法 OAuth 渠道白名单。 */
export const ZCODE_AUTH_PROVIDERS: readonly ZcodeAuthProvider[] = ['bigmodel', 'zai', 'zai_cn']

/** 归一化登录渠道：去空白转小写，仅接受白名单三项，其余一律回退 `bigmodel`。 */
export function normalizeZcodeAuthProvider(raw?: string): ZcodeAuthProvider {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return (ZCODE_AUTH_PROVIDERS as readonly string[]).includes(normalized)
    ? normalized as ZcodeAuthProvider
    : 'bigmodel'
}

/**
 * 把上游返回的授权页 URL 重写为桌面端桥接回调。
 *
 * - `bigmodel` / `zai_cn`：把回调参数指向 `ZCODE_OAUTH_BRIDGE_URL`（它再中转
 *   `zcode://oauth/callback`），否则浏览器会落到一个无法回到本服务的地址。
 * - `zai`：上游已直接支持 CLI 回调，原样返回。
 */
export function rewriteZcodeAuthorizeUrl(
  rawUrl: string,
  authProvider: ZcodeAuthProvider,
  appVersion: string,
): string {
  if (authProvider === 'zai') return rawUrl
  if (authProvider !== 'bigmodel' && authProvider !== 'zai_cn') return rawUrl
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  const bridge = `${ZCODE_OAUTH_BRIDGE_URL}?redirect=${encodeURIComponent('zcode://oauth/callback')}&app_version=${encodeURIComponent(normalizeZcodeSemver(appVersion))}${authProvider === 'zai_cn' ? '&provider=zai_cn' : ''}`
  const redirectKey = authProvider === 'bigmodel' ? 'redirect' : 'redirect_uri'
  u.searchParams.set(redirectKey, bridge)
  return u.toString()
}

/** 登录流程的可注入选项（测试用；生产调用不传，走全局 fetch 与默认版本）。 */
export interface ZcodeLoginOptions {
  fetcher?: typeof fetch
  appVersion?: string
  authProvider?: ZcodeAuthProvider
  /** 是否重写桌面桥接回调 URL（默认 `true`；测试/特殊场景可关闭）。 */
  rewriteBridge?: boolean
}

/** 一次登录流程的状态。 */
export interface ZcodeLoginFlow {
  flowId: string
  /** 用户需要打开这个 URL 完成授权。 */
  authorizeUrl: string
  /** 发起流程用的 CLI 会话密钥（作为 ③ 的 Bearer）。 */
  flowSecret: string
  pollIntervalSec: number
  /** 轮询令牌（仅诊断；③ 不要求带上它，见上游参考实现注释）。 */
  pollToken?: string
  /** 流程过期时刻（Unix 秒；0 表示上游未给）。 */
  expiresAt?: number
  /**
   * 本次登录固定下来的设备标识。
   *
   * ⚠️ 在 `startZcodeLogin` 生成并随 flow 持久化：面板每 3 秒独立轮询，
   * 若每次 poll 现生成 UUID，重试/重复轮询会让同一账号落到不同 `X-Device-Mid`。
   */
  deviceMid?: string
  /** 本次登录使用的客户端版本（init 与 poll 必须一致）。 */
  appVersion?: string
  /** 本次登录选定的 OAuth 渠道（`bigmodel` / `zai` / `zai_cn`）。 */
  authProvider?: ZcodeAuthProvider
}

/** 生成 CLI 会话密钥（官方 `randomBytes(32).toString('hex')`）。 */
export function generateFlowSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 第一步：发起设备授权流，拿到 `authorize_url`。
 *
 * ## 为什么这条路径正确（而不是「另一个可能可行」的猜测）
 *
 * 它**绕开了故障的 `POST /api/v1/oauth/token`**
 * （`dsh-free-glm` 记录该端点自 2026-09-28 起稳定 500 / code 2007）——
 * token 由轮询直接返回，完全不经过它。
 * 出处：`deepseek-harness-codearts/src/zcode-login.ts:3-17, 33-40`。
 *
 * ⚠️ `Authorization` 里的 Bearer 是**我们自己生成的会话密钥**，
 * 不是用户凭据 —— 官方就是这么做的（`src/zcode-login.ts:155-161`）。
 */
export async function startZcodeLogin(
  signal: AbortSignal,
  options: ZcodeLoginOptions = {},
): Promise<ZcodeLoginFlow> {
  const fetchImpl = options.fetcher ?? fetch
  const flowSecret = generateFlowSecret()
  const appVersion = normalizeZcodeSemver(options.appVersion ?? ZCODE_APP_VERSION_FALLBACK)
  const deviceMid = crypto.randomUUID()
  const authProvider = normalizeZcodeAuthProvider(options.authProvider)
  let res: Response
  try {
    res = await fetchImpl(ZCODE_OAUTH_CLI_INIT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${flowSecret}`,
        'Content-Type': 'application/json',
        'User-Agent': `ZCode/${appVersion}`,
        'HTTP-Referer': ZCODE_ORIGIN,
        'X-ZCode-App-Version': appVersion,
        // ⚠️ 官方最新是 win32-x64（不是旧版的 win32）。
        'X-Platform': ZCODE_LOGIN_PLATFORM,
        'X-Device-Mid': deviceMid,
        'X-Release-Channel': 'production',
        'X-Title': 'Z Code@electron',
        'X-Request-Id': crypto.randomUUID(),
      },
      body: JSON.stringify({ provider: authProvider }),
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'zcode',
      retryable: true,
      message: `无法连接 ZCode 授权服务：${error instanceof Error ? error.message : String(error)}`,
    })
  }
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: res.status,
      retryable: res.status >= 500,
      message: `ZCode 授权初始化失败（HTTP ${res.status}）：${text.slice(0, 200)}`,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ProviderError({
      provider: 'zcode',
      message: `ZCode 授权初始化响应不是 JSON：${text.slice(0, 200)}`,
    })
  }
  const envelope = isRecord(parsed) ? parsed : {}
  const data = isRecord(envelope['data']) ? envelope['data'] : {}
  const flowId = readIdString(data, ['flow_id'])
  const authorizeUrl = readString(data, ['authorize_url'])
  if (flowId === undefined) {
    const upstreamMsg = readString(envelope, ['msg', 'message'])
    const code = envelope['code']
    const detail = upstreamMsg
      ?? (code === undefined ? undefined : `code=${String(code)}`)
      ?? text.slice(0, 160)
    throw new ProviderError({
      provider: 'zcode',
      message: `ZCode 授权初始化响应缺 flow_id：${detail}`,
    })
  }
  if (authorizeUrl === undefined || !authorizeUrl.startsWith('https://')) {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 授权初始化响应缺合法的 authorize_url',
    })
  }
  const finalAuthorizeUrl = options.rewriteBridge === false
    ? authorizeUrl
    : rewriteZcodeAuthorizeUrl(authorizeUrl, authProvider, appVersion)
  const rawInterval = data['poll_interval_sec']
  const pollIntervalSec = typeof rawInterval === 'number'
    && Number.isFinite(rawInterval) && rawInterval >= 1
    ? rawInterval
    : 2
  const rawExpires = data['expires_at']
  const expiresAt = typeof rawExpires === 'number' && Number.isFinite(rawExpires)
    ? rawExpires
    : 0
  const pollToken = readString(data, ['poll_token'])
  return {
    flowId,
    authorizeUrl: finalAuthorizeUrl,
    flowSecret,
    pollIntervalSec,
    ...(pollToken === undefined ? {} : { pollToken }),
    expiresAt,
    deviceMid,
    appVersion,
    authProvider,
  }
}

/**
 * 第二步：轮询一次。
 *
 * ⚠️ **HTTP 4xx（除 408/429）才是终态失败；5xx 与网络错误继续重试。**
 * 官方原实现：`status >= 400 && status < 500 && status !== 408 && status !== 429`
 * （`src/zcode-login.ts:266-276`）。
 *
 * @returns `undefined` 表示「继续等」（pending）；否则是解析好的凭据。
 */
export async function pollZcodeLogin(
  flow: ZcodeLoginFlow,
  signal: AbortSignal,
  options: ZcodeLoginOptions = {},
): Promise<ProviderCredential | undefined> {
  const fetchImpl = options.fetcher ?? fetch
  const appVersion = normalizeZcodeSemver(
    options.appVersion ?? flow.appVersion ?? ZCODE_APP_VERSION_FALLBACK,
  )
  const pollHeaders: Record<string, string> = {
    Authorization: `Bearer ${flow.flowSecret}`,
    'User-Agent': `ZCode/${appVersion}`,
    'HTTP-Referer': ZCODE_ORIGIN,
    'X-ZCode-App-Version': appVersion,
    'X-Platform': ZCODE_LOGIN_PLATFORM,
    'X-Release-Channel': 'production',
    'X-Title': 'Z Code@electron',
    'X-Request-Id': crypto.randomUUID(),
  }
  if (typeof flow.deviceMid === 'string' && flow.deviceMid.trim().length > 0) {
    pollHeaders['X-Device-Mid'] = flow.deviceMid.trim()
  }
  let res: Response
  try {
    res = await fetchImpl(zcodeOauthCliPollUrl(flow.flowId), {
      method: 'GET',
      headers: pollHeaders,
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    })
  } catch {
    // ⚠️ 网络抖动**不算失败** —— 返回 undefined 让调用方继续轮询
    //（`src/zcode-login.ts:250-259`）。
    return undefined
  }
  // ⚠️ 4xx（除 408/429）才是终态失败；5xx 与网络错误继续重试。
  if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
    const text = await res.text().catch(() => '')
    const code = extractZcodeBusinessCode(text)
    if (res.status === 400 && code === ZCODE_INVALID_FLOW_CODE) {
      throw new ProviderError({
        provider: 'zcode',
        httpStatus: 400,
        kind: 'zcode_invalid_flow',
        message: 'ZCode 授权流程已失效（HTTP 400，code 3004）',
      })
    }
    throw new ProviderError({
      provider: 'zcode',
      httpStatus: res.status,
      message: `ZCode 登录轮询被拒（HTTP ${res.status}）：${text.slice(0, 200)}`,
    })
  }
  if (!res.ok) return undefined

  let parsed: unknown
  try {
    parsed = await res.json()
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const data = isRecord(parsed['data']) ? parsed['data'] : undefined
  // ⚠️ 上游业务码兼容数字 0 与字符串 '0'；非 0 或没有 data 时继续轮询。
  const code = parsed['code']
  if ((code !== 0 && code !== '0') || data === undefined) return undefined
  const status = typeof data['status'] === 'string' ? data['status'] : undefined
  if (status === 'pending') return undefined
  if (status === 'failed') {
    const detail = readString(parsed, ['msg', 'message'])
    throw new ProviderError({
      provider: 'zcode',
      message: detail === undefined
        ? '用户拒绝了授权或授权失败'
        : `用户拒绝了授权或授权失败：${detail}`,
    })
  }
  if (status === 'expired') {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 授权流程已过期，请重新发起登录',
    })
  }
  if (status === 'cancelled' || status === 'canceled' || status === 'denied') {
    throw new ProviderError({
      provider: 'zcode',
      message: '用户取消了 ZCode 授权，请重新发起登录',
    })
  }
  if (status !== 'ready') {
    throw new ProviderError({
      provider: 'zcode',
      message: `ZCode 轮询响应状态无法识别：${String(status)}`,
    })
  }

  let credentialData: Record<string, unknown> = data
  let jwt = readString(credentialData, ['token'])
  if (jwt === undefined) {
    // ⚠️ 上游在某些渠道（BigModel / Z.ai 国内）不在 poll 里直接发 token，
    // 而是返回 `{code, state}`，需要用 CLI 会话密钥去 `/oauth/token` 换票。
    const dataCode = readString(credentialData, ['code'])
    const dataState = readString(credentialData, ['state'])
    if (dataCode !== undefined && dataState !== undefined) {
      const authProvider = normalizeZcodeAuthProvider(flow.authProvider)
      const redirectKey = authProvider === 'bigmodel' ? 'redirect' : 'redirect_uri'
      let authorize: URL
      try {
        authorize = new URL(flow.authorizeUrl)
      } catch {
        throw new ProviderError({
          provider: 'zcode',
          message: '授权流程的 authorizeUrl 无法解析，请重新发起登录',
        })
      }
      const expectedState = authorize.searchParams.get('state')
      const redirectUri = authorize.searchParams.get(redirectKey)
      if (expectedState === null || expectedState === '' || dataState !== expectedState) {
        throw new ProviderError({
          provider: 'zcode',
          message: '授权响应 state 与当前流程不匹配，请重新发起',
        })
      }
      if (redirectUri === null || redirectUri === '') {
        throw new ProviderError({
          provider: 'zcode',
          message: '授权流程缺少回调地址，请重新发起',
        })
      }
      const exchangeHeaders: Record<string, string> = {
        Authorization: `Bearer ${flow.flowSecret}`,
        'Content-Type': 'application/json',
        'User-Agent': `ZCode/${appVersion}`,
        'HTTP-Referer': ZCODE_ORIGIN,
        'X-ZCode-App-Version': appVersion,
        'X-Platform': ZCODE_LOGIN_PLATFORM,
        'X-Release-Channel': 'production',
        'X-Title': 'Z Code@electron',
        'X-Request-Id': crypto.randomUUID(),
      }
      if (typeof flow.deviceMid === 'string' && flow.deviceMid.trim().length > 0) {
        exchangeHeaders['X-Device-Mid'] = flow.deviceMid.trim()
      }
      let tokenRes: Response
      try {
        tokenRes = await fetchImpl(ZCODE_OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: exchangeHeaders,
          body: JSON.stringify({
            provider: authProvider,
            code: dataCode,
            redirect_uri: redirectUri,
            state: dataState,
          }),
          signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        })
      } catch (error) {
        throw new ProviderError({
          provider: 'zcode',
          retryable: true,
          message: `ZCode 授权换票请求失败：${error instanceof Error ? error.message : String(error)}`,
        })
      }
      const tokenText = await tokenRes.text().catch(() => '')
      let tokenParsed: unknown
      try {
        tokenParsed = JSON.parse(tokenText)
      } catch {
        tokenParsed = undefined
      }
      const tokenEnvelope = isRecord(tokenParsed) ? tokenParsed : undefined
      const tokenCode = tokenEnvelope?.['code']
      const tokenData = tokenEnvelope !== undefined && isRecord(tokenEnvelope['data'])
        ? tokenEnvelope['data']
        : undefined
      if (
        !tokenRes.ok
        || tokenEnvelope === undefined
        || (tokenCode !== 0 && tokenCode !== '0')
        || tokenData === undefined
        || readString(tokenData, ['token']) === undefined
      ) {
        const detail = tokenEnvelope !== undefined
          ? readString(tokenEnvelope, ['msg', 'message']) ?? `code=${String(tokenCode)}`
          : tokenText.slice(0, 160)
        throw new ProviderError({
          provider: 'zcode',
          httpStatus: tokenRes.status,
          message: `ZCode 授权换票失败（HTTP ${tokenRes.status}）：${detail}`,
        })
      }
      credentialData = tokenData
      jwt = readString(credentialData, ['token'])
    }
  }
  if (jwt === undefined) {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 轮询响应 ready 但缺 token（zcode JWT）',
    })
  }
  const user = isRecord(credentialData['user']) ? credentialData['user'] : undefined
  // ⚠️ user_id 可能是数字（bigmodel / z.ai 两种形态都可能），必须用 readIdString。
  const userId = user === undefined
    ? undefined
    : readIdString(user, ['user_id', 'userId', 'id', 'uid'])
  const jwtPayload = decodeZcodeJwtPayload(jwt)
  const fallbackUid = jwtPayload === undefined
    ? undefined
    : readIdString(jwtPayload, ['user_id', 'userId', 'sub', 'uid'])
  const uid = userId ?? fallbackUid
  if (uid === undefined) {
    throw new ProviderError({
      provider: 'zcode',
      message: 'ZCode 登录响应缺少账号标识：user.user_id / user.id 与 JWT payload 的 '
        + 'user_id / sub 均缺失或无效（数字形态也会被接受）',
    })
  }

  // 第三方 access token（bigmodel / zai）**可选**：推理只用 zcode JWT，
  // 这两个 token 仅作备用身份记录进 extras；缺失时不能拒绝整轮登录。
  const bigmodel = isRecord(credentialData['bigmodel']) ? credentialData['bigmodel'] : undefined
  const zai = isRecord(credentialData['zai']) ? credentialData['zai'] : undefined
  const bigmodelAccessToken = bigmodel === undefined
    ? undefined
    : readString(bigmodel, ['access_token', 'accessToken'])
  const zaiAccessToken = zai === undefined
    ? undefined
    : readString(zai, ['access_token', 'accessToken'])
  const bigmodelRefreshToken = bigmodel === undefined
    ? undefined
    : readString(bigmodel, ['refresh_token', 'refreshToken'])
  const zaiRefreshToken = zai === undefined
    ? undefined
    : readString(zai, ['refresh_token', 'refreshToken'])

  const displayName = (user === undefined ? undefined : readString(user, ['name', 'email', 'nickname']))
    ?? (jwtPayload === undefined ? undefined : readString(jwtPayload, ['name', 'displayName']))
  const persistedDeviceMid = typeof flow.deviceMid === 'string' && flow.deviceMid.trim().length > 0
    ? flow.deviceMid.trim()
    : crypto.randomUUID()
  const extras: Record<string, string> = {
    // ⚠️ **必须持久化**：`X-Device-Mid` 是每次请求都要带的头，缺它回 400。
    // 且它是**我们自己随机生成**的（实测其值不被服务端绑定校验），
    // 故不能在每次请求里现生成 —— 那会让设备身份每次请求都变。
    [EXTRA_DEVICE_MID]: persistedDeviceMid,
    [EXTRA_APP_VERSION]: appVersion,
  }
  if (bigmodelAccessToken !== undefined) extras[EXTRA_BIGMODEL_ACCESS_TOKEN] = bigmodelAccessToken
  if (zaiAccessToken !== undefined) extras[EXTRA_ZAI_ACCESS_TOKEN] = zaiAccessToken
  if (bigmodelRefreshToken !== undefined) extras[EXTRA_BIGMODEL_REFRESH_TOKEN] = bigmodelRefreshToken
  if (zaiRefreshToken !== undefined) extras[EXTRA_ZAI_REFRESH_TOKEN] = zaiRefreshToken
  if (typeof flow.authProvider === 'string' && flow.authProvider.trim().length > 0) {
    extras[EXTRA_AUTH_PROVIDER] = flow.authProvider.trim()
  }

  return {
    provider: 'zcode',
    uid,
    accessToken: jwt,
    refreshToken: '',
    expiresAt: 0,
    nickname: displayName ?? uid,
    extras,
  }
}

// ─────────────────────────── 一亿 Token 活动 / 验证码 / 领卡 ───────────────────────────

/** 阿里云验证码配置（来自 `client/configs` 的 `data.configs.captcha`）。 */
export interface ZcodeCaptchaConfig {
  enabled: boolean
  region: string
  prefix: string
  sceneId: string
}

/** 一条权益（如「GLM-5.4 · 1亿 Token（每月）」）。 */
export interface ZcodeGrantItem {
  name: string
  units: number
  period: string
  formatted: string
}

/** 可领取套餐摘要。 */
export interface ZcodePlanSummary {
  planId: string
  name: string
  description: string
  priority: number
  grants: ZcodeGrantItem[]
  effectiveAt?: number
  campaignTitle?: string
  campaignBody?: string
  startsAt?: number
  endsAt?: number
}

/** 当前生效套餐。 */
export interface ZcodeActivePlan {
  userPlanId: string
  planId: string
  name: string
  status: string
  startsAt?: number
  endsAt?: number
  grants: ZcodeGrantItem[]
}

/** 可领套餐汇总（含验证码配置与非致命告警）。 */
export interface ZcodeClaimableResult {
  claimable: ZcodePlanSummary[]
  active: ZcodeActivePlan[]
  captcha: ZcodeCaptchaConfig
  warnings: string[]
}

/** 正式领卡结果。 */
export interface ZcodeClaimSubmitResult {
  ok: boolean
  alreadyClaimed: boolean
  challenge?: boolean
  captchaRejected?: boolean
  code: number
  planId: string
  name?: string
  startsAt?: number
  endsAt?: number
  message: string
}

/** 验证码配置兜底默认值（上游 `client/configs` 不可用时使用）。 */
const DEFAULT_ZCODE_CAPTCHA_CONFIG: ZcodeCaptchaConfig = {
  enabled: true,
  region: 'cn',
  prefix: 'no8xfe',
  sceneId: '11xygtvd',
}

/** 验证码配置缓存 TTL（10 分钟）。 */
const ZCODE_CAPTCHA_CACHE_TTL_MS = 10 * 60 * 1000

let zcodeCaptchaCache: { value: ZcodeCaptchaConfig; expiresAt: number } | undefined

/** 解析 `client/configs` 响应中的 captcha 配置，缺字段回退默认值。 */
function parseZcodeCaptchaConfig(payload: unknown): ZcodeCaptchaConfig | undefined {
  if (!isRecord(payload)) return undefined
  const data = isRecord(payload['data']) ? payload['data'] : undefined
  const configs = data !== undefined && isRecord(data['configs'])
    ? data['configs']
    : (isRecord(payload['configs']) ? payload['configs'] : undefined)
  const captcha = configs !== undefined && isRecord(configs['captcha'])
    ? configs['captcha']
    : (data !== undefined && isRecord(data['captcha']) ? data['captcha'] : undefined)
  if (captcha === undefined) return undefined
  const enabled = typeof captcha['enabled'] === 'boolean' ? captcha['enabled'] : true
  const region = readString(captcha, ['region']) ?? DEFAULT_ZCODE_CAPTCHA_CONFIG.region
  const prefix = readString(captcha, ['prefix']) ?? DEFAULT_ZCODE_CAPTCHA_CONFIG.prefix
  const sceneId = readString(captcha, ['sceneId', 'scene_id', 'sceneID']) ?? DEFAULT_ZCODE_CAPTCHA_CONFIG.sceneId
  return { enabled, region, prefix, sceneId }
}

/**
 * 拉取阿里云验证码配置（10 分钟模块级缓存）。
 *
 * ⚠️ 注入 `fetcher` 或 `force: true` 时**不使用缓存**，避免单测之间互相污染。
 * 远端失败时回退默认值，绝不抛错阻塞活动发现。
 */
export async function fetchZcodeCaptchaConfig(
  signal: AbortSignal,
  options: { fetcher?: typeof fetch; force?: boolean } = {},
): Promise<ZcodeCaptchaConfig> {
  const now = Date.now()
  if (options.fetcher === undefined && options.force !== true && zcodeCaptchaCache !== undefined && now < zcodeCaptchaCache.expiresAt) {
    return { ...zcodeCaptchaCache.value }
  }
  const fetchImpl = options.fetcher ?? fetch
  try {
    const url = `${ZCODE_CLIENT_CONFIGS_URL}?app_version=${encodeURIComponent(ZCODE_APP_VERSION_FALLBACK)}&platform=win32-x64`
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    if (!res.ok) return { ...DEFAULT_ZCODE_CAPTCHA_CONFIG }
    const parsed: unknown = await res.json()
    const config = parseZcodeCaptchaConfig(parsed)
    if (config === undefined) return { ...DEFAULT_ZCODE_CAPTCHA_CONFIG }
    if (options.fetcher === undefined) {
      zcodeCaptchaCache = { value: { ...config }, expiresAt: now + ZCODE_CAPTCHA_CACHE_TTL_MS }
    }
    return config
  } catch {
    return { ...DEFAULT_ZCODE_CAPTCHA_CONFIG }
  }
}

/**
 * 补发客户端活跃上报（`app_launch` / `app_daily_active`），官方完整载荷。
 *
 * 单条失败静默吞掉不阻塞后续活动查询（服务端按 device_mid + 日期幂等去重）。
 */
export async function reportZcodeActivationEvents(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher?: typeof fetch,
): Promise<void> {
  const fetchImpl = fetcher ?? fetch
  const appVersion = resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION])
  const deviceMid = credential.extras[EXTRA_DEVICE_MID] ?? credential.uid
  for (const element of ['app_launch', 'app_daily_active']) {
    try {
      const eventRes = await fetchImpl(ZCODE_EVENT_REPORT_URL, {
        method: 'POST',
        headers: buildZcodeHeaders(credential, { json: true }),
        body: JSON.stringify({
          event_id: crypto.randomUUID(),
          client_timezone: 'Asia/Shanghai',
          client_language: 'zh-CN',
          element_name: element,
          event_region: 'app',
          event_type: 'view',
          event_text: '',
          event_extra_detail: {},
          user_id: credential.uid,
          screen_resolution: '2560x1440',
          app_version: appVersion,
          device_os_category: 'windows',
          device_os_version: '10.0.22631',
          device_mid: deviceMid,
          mac_id: '',
          marketing_params: '{}',
        }),
        signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      })
      await eventRes.body?.cancel().catch(() => {})
    } catch {
      // 单条失败不阻塞（下一次调用会再补）。
    }
  }
}

/** 去掉小数末尾多余的 0。 */
function trimUnitNumber(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/, '')
}

/** 把 Token 数量格式化为「1亿」「5000万」等中文量级。 */
function formatZcodeTokenUnits(units: number): string {
  if (units >= 1e8) return `${trimUnitNumber(units / 1e8)}亿`
  if (units >= 1e4) return `${trimUnitNumber(units / 1e4)}万`
  return trimUnitNumber(units)
}

const ZCODE_PERIOD_LABEL_MAP: ReadonlyMap<string, string> = new Map<string, string>([
  ['hourly', '每小时'],
  ['hour', '每小时'],
  ['1h', '每小时'],
  ['per_hour', '每小时'],
  ['5h', '每5小时'],
  ['daily', '每日'],
  ['day', '每日'],
  ['1d', '每日'],
  ['24h', '每日'],
  ['per_day', '每日'],
  ['everyday', '每日'],
  ['each_day', '每日'],
  ['weekly', '每周'],
  ['week', '每周'],
  ['1w', '每周'],
  ['7d', '每周'],
  ['per_week', '每周'],
  ['monthly', '每月'],
  ['month', '每月'],
  ['1m', '每月'],
  ['30d', '每月'],
  ['per_month', '每月'],
  ['yearly', '每年'],
  ['year', '每年'],
  ['annual', '每年'],
  ['1y', '每年'],
  ['per_year', '每年'],
  ['one_time', '一次性'],
  ['onetime', '一次性'],
  ['once', '一次性'],
  ['single', '一次性'],
  ['lifetime', '长期'],
  ['permanent', '长期'],
  ['forever', '长期'],
])

/** 归一化周期文案（兼容英文枚举、简写时长、秒数与嵌套周期对象，使用 Map 免疫原型链属性查表）。 */
function normalizeZcodePeriodLabel(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    if (raw === 3600) return '每小时'
    if (raw === 18_000) return '每5小时'
    if (raw === 86_400) return '每日'
    if (raw === 604_800) return '每周'
    if (raw >= 2_419_200 && raw <= 2_678_400) return '每月'
    if (raw >= 31_536_000 && raw <= 31_622_400) return '每年'
    return '有效期内'
  }
  if (isRecord(raw)) {
    const nested = raw['label']
      ?? raw['name']
      ?? raw['type']
      ?? raw['period_type']
      ?? raw['periodType']
      ?? raw['unit']
      ?? raw['interval']
      ?? raw['seconds']
    return nested !== undefined && nested !== raw ? normalizeZcodePeriodLabel(nested) : '有效期内'
  }
  if (typeof raw !== 'string' || raw.trim() === '') return '有效期内'
  const value = raw.trim()
  const key = value.toLowerCase().replace(/[\s-]+/g, '_')
  return ZCODE_PERIOD_LABEL_MAP.get(key) ?? value
}

/** 秒/毫秒时间戳统一成毫秒（上游多数给 Unix 秒）。 */
function toZcodeEpochMs(raw: unknown): number | undefined {
  const value = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())
      ? Number(raw.trim())
      : NaN
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

/** 解析正数额度字段（兼容有限正数与纯数字字符串）。 */
function toPositiveZcodeNumber(raw: unknown): number | undefined {
  const value = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())
      ? Number(raw.trim())
      : NaN
  return Number.isFinite(value) && value > 0 ? value : undefined
}

/** 按优先级读取第一个合法正数额度字段（避免字符串 `unit: "token"` 短路后续数值字段）。 */
function readPositiveZcodeGrantUnits(source: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const parsed = toPositiveZcodeNumber(source[key])
    if (parsed !== undefined) return parsed
  }
  return undefined
}

const ALLOWED_ZCODE_GRANT_METERS = new Set([
  'model_usage',
  'model_token',
  'model_tokens',
  'model',
  'models',
  'token_usage',
  'token',
  'tokens',
  'llm_usage',
  'llm',
  'inference',
  'chat',
])

const GENERIC_ZCODE_GRANT_CONTAINER_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'grants',
  'entitlements',
  'items',
  'list',
  'data',
  'quotas',
  'model_quotas',
  'modelquotas',
  'limits',
  'model_limits',
  'modellimits',
  'benefits',
  'models',
  'tokens',
  'token_quotas',
  'tokenquotas',
  'model_usage',
  'modelusage',
  'hourly',
  'daily',
  'day',
  'weekly',
  'week',
  'monthly',
  'month',
  'yearly',
  'year',
  'annual',
  'quota',
  'limit',
  'config',
  'detail',
  'details',
])

const ZCODE_GRANT_WRAPPER_KEYS = [
  'entitlements',
  'grants',
  'items',
  'list',
  'quotas',
  'model_quotas',
  'modelQuotas',
  'limits',
  'model_limits',
  'modelLimits',
  'benefits',
  'models',
  'model_usage',
  'modelUsage',
  'tokens',
  'token_quotas',
  'tokenQuotas',
] as const

const ZCODE_GRANT_UNIT_KEYS = [
  'units',
  'total_units',
  'totalUnits',
  'limit',
  'quota',
  'quota_limit',
  'quotaLimit',
  'unit_limit',
  'unitLimit',
  'period_units',
  'periodUnits',
  'per_period_units',
  'perPeriodUnits',
  'grant_units',
  'grantUnits',
  'max_units',
  'maxUnits',
  'token_limit',
  'tokenLimit',
  'tokens',
  'amount',
  'daily_limit',
  'dailyLimit',
  'daily_tokens',
  'dailyTokens',
  'weekly_limit',
  'weeklyLimit',
  'monthly_limit',
  'monthlyLimit',
  'monthly_tokens',
  'monthlyTokens',
  'period_limit',
  'periodLimit',
  'allowance',
  'available_units',
  'availableUnits',
  'remaining_units',
  'remainingUnits',
  'value',
  'count',
  'unit',
] as const

const ZCODE_GRANT_META_SKIP_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'id',
  'plan_id',
  'planid',
  'user_plan_id',
  'userplanid',
  'meter',
  'meter_type',
  'metertype',
  'unit_type',
  'unittype',
  'unit',
  'period',
  'period_label',
  'periodlabel',
  'cycle',
  'period_type',
  'periodtype',
  'reset_period',
  'resetperiod',
  'refresh_period',
  'refreshperiod',
  'renew_period',
  'renewperiod',
  'billing_period',
  'billingperiod',
  'quota_period',
  'quotaperiod',
  'interval',
  'reset_interval',
  'resetinterval',
  'window',
  'status',
  'state',
  'name',
  'title',
  'description',
  'desc',
  'priority',
  'version',
  'seq',
  'starts_at',
  'startsat',
  'ends_at',
  'endsat',
  'expires_at',
  'expiresat',
  'effective_at',
  'effectiveat',
  'created_at',
  'createdat',
  'updated_at',
  'updatedat',
])

const ZCODE_PERIOD_HINT_KEYS = new Set([
  'hourly',
  'hour',
  'daily',
  'day',
  'weekly',
  'week',
  'monthly',
  'month',
  'yearly',
  'year',
  'annual',
  'one_time',
  'onetime',
  'lifetime',
  'permanent',
])

function isAllowedZcodeGrantMeter(meter: string | undefined): boolean {
  if (meter === undefined) return true
  return ALLOWED_ZCODE_GRANT_METERS.has(meter.trim().toLowerCase())
}

function isAllowedZcodeGrantUnitType(unitType: string | undefined): boolean {
  if (unitType === undefined) return true
  const lower = unitType.trim().toLowerCase()
  return lower === 'token' || lower === 'tokens'
}

function usableZcodeGrantKeyHint(keyHint: string | undefined): string | undefined {
  if (typeof keyHint !== 'string') return undefined
  const trimmed = keyHint.trim()
  if (trimmed === '' || /^\d+$/.test(trimmed)) return undefined
  if (GENERIC_ZCODE_GRANT_CONTAINER_KEYS.has(trimmed.toLowerCase())) return undefined
  return trimmed
}

function readZcodeGrantModelList(rec: Record<string, unknown>): string | undefined {
  for (const key of ['models', 'model_ids', 'modelIds', 'model_list', 'modelList', 'target_models', 'targetModels']) {
    const raw = rec[key]
    if (!Array.isArray(raw)) continue
    const names = raw
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((x) => x.trim())
    if (names.length > 0) return names.join(' / ')
  }
  return undefined
}

function readZcodePeriodValue(rec: Record<string, unknown>): unknown {
  return rec['period']
    ?? rec['period_label']
    ?? rec['periodLabel']
    ?? rec['cycle']
    ?? rec['period_type']
    ?? rec['periodType']
    ?? rec['reset_period']
    ?? rec['resetPeriod']
    ?? rec['refresh_period']
    ?? rec['refreshPeriod']
    ?? rec['renew_period']
    ?? rec['renewPeriod']
    ?? rec['billing_period']
    ?? rec['billingPeriod']
    ?? rec['quota_period']
    ?? rec['quotaPeriod']
    ?? rec['reset_interval']
    ?? rec['resetInterval']
    ?? rec['interval']
    ?? rec['window']
    ?? rec['time_window']
    ?? rec['timeWindow']
}

function extractSingleZcodeGrant(
  rec: Record<string, unknown>,
  fallbackName: string,
  keyHint?: string,
  inheritedPeriod?: unknown,
): ZcodeGrantItem | undefined {
  const meter = readString(rec, ['meter', 'meter_type', 'meterType'])
  if (!isAllowedZcodeGrantMeter(meter)) return undefined
  const rawUnitField = typeof rec['unit'] === 'string' && toPositiveZcodeNumber(rec['unit']) === undefined
    ? rec['unit'].trim()
    : undefined
  const unitType = readString(rec, ['unit_type', 'unitType']) ?? (rawUnitField && rawUnitField.length > 0 ? rawUnitField : undefined)
  if (!isAllowedZcodeGrantUnitType(unitType)) return undefined

  let units = readPositiveZcodeGrantUnits(rec, ZCODE_GRANT_UNIT_KEYS)
  let impliedPeriod: string | undefined
  if (units === undefined) {
    for (const pKey of ['daily', 'weekly', 'monthly', 'yearly', 'hourly'] as const) {
      const pUnits = toPositiveZcodeNumber(rec[pKey])
      if (pUnits !== undefined) {
        units = pUnits
        impliedPeriod = pKey
        break
      }
    }
  } else if (rec['daily_limit'] !== undefined || rec['dailyLimit'] !== undefined || rec['daily_tokens'] !== undefined || rec['dailyTokens'] !== undefined) {
    impliedPeriod = 'daily'
  } else if (rec['weekly_limit'] !== undefined || rec['weeklyLimit'] !== undefined) {
    impliedPeriod = 'weekly'
  } else if (rec['monthly_limit'] !== undefined || rec['monthlyLimit'] !== undefined || rec['monthly_tokens'] !== undefined || rec['monthlyTokens'] !== undefined) {
    impliedPeriod = 'monthly'
  }
  if (units === undefined) return undefined

  const explicitModel = readString(rec, ['model_name', 'modelName', 'model', 'model_id', 'modelId'])
    ?? readZcodeGrantModelList(rec)
  const explicitLabel = readString(rec, [
    'show_name',
    'showName',
    'display_name',
    'displayName',
    'name',
    'title',
    'entitlement_name',
    'entitlementName',
    'feature_name',
    'featureName',
    'resource_name',
    'resourceName',
  ])
  const name = (explicitLabel !== undefined && explicitLabel !== fallbackName ? explicitLabel : undefined)
    ?? explicitModel
    ?? explicitLabel
    ?? usableZcodeGrantKeyHint(keyHint)
    ?? fallbackName

  const period = normalizeZcodePeriodLabel(readZcodePeriodValue(rec) ?? impliedPeriod ?? inheritedPeriod)
  return {
    name,
    units,
    period,
    formatted: `${name} · ${formatZcodeTokenUnits(units)} Token（${period}）`,
  }
}

/**
 * 从上游权益字段（兼容数组、序号字典、按模型名映射的对象、包装对象或 JSON 字符串）解析 grants。
 *
 * 显式声明了非模型/非 Token 的条目（如 `meter: 'other'` 或 `unit_type: 'request'`）仍严格过滤。
 */
export function parseZcodeGrants(
  raw: unknown,
  fallbackName: string,
  inheritedPeriod?: unknown,
): ZcodeGrantItem[] {
  const out: ZcodeGrantItem[] = []
  const pushUnique = (grant: ZcodeGrantItem | undefined): void => {
    if (grant === undefined) return
    if (!out.some((existing) => existing.formatted === grant.formatted)) {
      out.push(grant)
    }
  }

  const visit = (node: unknown, keyHint: string | undefined, periodHint: unknown, depth: number): void => {
    if (depth > 5 || node === null || node === undefined) return
    if (typeof node === 'string') {
      const trimmed = node.trim()
      if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
        try {
          visit(JSON.parse(trimmed) as unknown, keyHint, periodHint, depth + 1)
        } catch {
          // 非法 JSON 字符串忽略
        }
      }
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, keyHint, periodHint, depth + 1)
      }
      return
    }
    if (!isRecord(node)) return

    const meter = readString(node, ['meter', 'meter_type', 'meterType'])
    if (!isAllowedZcodeGrantMeter(meter)) return
    const rawUnitField = typeof node['unit'] === 'string' && toPositiveZcodeNumber(node['unit']) === undefined
      ? node['unit'].trim()
      : undefined
    const unitType = readString(node, ['unit_type', 'unitType']) ?? (rawUnitField && rawUnitField.length > 0 ? rawUnitField : undefined)
    if (!isAllowedZcodeGrantUnitType(unitType)) return

    const effectivePeriod = readZcodePeriodValue(node) ?? periodHint
    const direct = extractSingleZcodeGrant(node, fallbackName, keyHint, effectivePeriod)
    if (direct !== undefined) {
      pushUnique(direct)
      return
    }

    const ownLabelHint = readString(node, [
      'model_name',
      'modelName',
      'model',
      'model_id',
      'modelId',
      'show_name',
      'showName',
      'display_name',
      'displayName',
      'name',
      'title',
      'entitlement_name',
      'entitlementName',
    ]) ?? readZcodeGrantModelList(node) ?? keyHint

    // 优先检查常见包装字段（如 `{ grants: [...] }`、`{ entitlements: {...} }`、`{ models: {...} }`）
    let matchedWrapper = false
    for (const wKey of ZCODE_GRANT_WRAPPER_KEYS) {
      const child = node[wKey]
      if (Array.isArray(child) || isRecord(child)) {
        matchedWrapper = true
        visit(child, ownLabelHint, effectivePeriod, depth + 1)
      }
    }
    if (matchedWrapper && out.length > 0) return

    // 兼容序号字典 `{"0": {...}}`、模型字典 `{"GLM-5.4": {...}}`、数值映射 `{"GLM-5.4": 3000000}` 及周期分组 `{"daily": {...}}`
    for (const [k, v] of Object.entries(node)) {
      const lowerKey = k.trim().toLowerCase()
      if (ZCODE_GRANT_META_SKIP_KEYS.has(lowerKey)) continue
      if (matchedWrapper && (ZCODE_GRANT_WRAPPER_KEYS as readonly string[]).includes(k)) continue

      const directNum = toPositiveZcodeNumber(v)
      if (directNum !== undefined) {
        const modelKey = usableZcodeGrantKeyHint(k)
        if (modelKey !== undefined) {
          const period = normalizeZcodePeriodLabel(effectivePeriod)
          pushUnique({
            name: modelKey,
            units: directNum,
            period,
            formatted: `${modelKey} · ${formatZcodeTokenUnits(directNum)} Token（${period}）`,
          })
        }
        continue
      }

      if (Array.isArray(v) || isRecord(v)) {
        const childIsPeriod = ZCODE_PERIOD_HINT_KEYS.has(lowerKey)
        const nextPeriod = childIsPeriod ? k : effectivePeriod
        const nextKeyHint = childIsPeriod ? ownLabelHint : (usableZcodeGrantKeyHint(k) ?? ownLabelHint)
        visit(v, nextKeyHint, nextPeriod, depth + 1)
      }
    }
  }

  visit(raw, undefined, inheritedPeriod, 0)
  return out
}

/** {@link parseZcodeGrants} 的语义别名（对应上游 `entitlements` 字段）。 */
export const parseZcodeEntitlements = parseZcodeGrants

/** 从套餐对象上的多个候选权益字段提取并去重合并 grants。 */
function collectZcodePlanGrants(rec: Record<string, unknown>, fallbackName: string): ZcodeGrantItem[] {
  const planPeriod = readZcodePeriodValue(rec)
  const candidates = [
    rec['entitlements'],
    rec['grants'],
    rec['quotas'],
    rec['model_quotas'],
    rec['modelQuotas'],
    rec['limits'],
    rec['model_limits'],
    rec['modelLimits'],
    rec['benefits'],
  ]
  const out: ZcodeGrantItem[] = []
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue
    for (const grant of parseZcodeGrants(candidate, fallbackName, planPeriod)) {
      if (!out.some((existing) => existing.formatted === grant.formatted)) {
        out.push(grant)
      }
    }
  }
  return out
}

interface ZcodeCampaignContext {
  campaignTitle?: string
  campaignBody?: string
  startsAt?: number
  endsAt?: number
}

/** 解析单条套餐摘要。 */
function parseZcodePlanSummary(
  rec: Record<string, unknown>,
  campaign: ZcodeCampaignContext = {},
): ZcodePlanSummary | undefined {
  const planId = readString(rec, ['plan_id', 'planId'])
  if (planId === undefined) return undefined
  const name = readString(rec, ['name', 'title', 'plan_name', 'planName']) ?? planId
  const description = readString(rec, ['description', 'desc', 'summary', 'body']) ?? ''
  const rawPriority = rec['priority']
  const priority = typeof rawPriority === 'number' && Number.isFinite(rawPriority)
    ? rawPriority
    : typeof rawPriority === 'string' && /^-?\d+$/.test(rawPriority.trim())
      ? Number(rawPriority.trim())
      : 0
  const grants = collectZcodePlanGrants(rec, name)
  const effectiveAt = toZcodeEpochMs(
    rec['effective_at'] ?? rec['effectiveAt'] ?? rec['starts_at'] ?? rec['startsAt'] ?? rec['start_time'] ?? rec['startTime'],
  )
  const campaignTitle = readString(rec, ['campaign_title', 'campaignTitle', 'activity_title', 'activityTitle'])
    ?? campaign.campaignTitle
  const campaignBody = readString(rec, ['campaign_body', 'campaignBody', 'activity_body', 'body', 'description'])
    ?? campaign.campaignBody
  const startsAt = toZcodeEpochMs(
    rec['starts_at'] ?? rec['startsAt'] ?? rec['start_at'] ?? rec['startAt'] ?? rec['start_time'] ?? rec['startTime'],
  ) ?? campaign.startsAt
  const endsAt = toZcodeEpochMs(
    rec['ends_at'] ?? rec['endsAt'] ?? rec['end_at'] ?? rec['endAt'] ?? rec['end_time'] ?? rec['endTime'],
  ) ?? campaign.endsAt
  return {
    planId,
    name,
    description,
    priority,
    grants,
    ...(effectiveAt === undefined ? {} : { effectiveAt }),
    ...(campaignTitle === undefined ? {} : { campaignTitle }),
    ...(campaignBody === undefined ? {} : { campaignBody }),
    ...(startsAt === undefined ? {} : { startsAt }),
    ...(endsAt === undefined ? {} : { endsAt }),
  }
}

/** 合并同 planId 的摘要（保留已有字段，补全缺失字段与 grants）。 */
function mergeZcodePlanSummary(existing: ZcodePlanSummary, incoming: ZcodePlanSummary): ZcodePlanSummary {
  const grants = [...existing.grants]
  for (const grant of incoming.grants) {
    if (!grants.some((g) => g.formatted === grant.formatted)) grants.push(grant)
  }
  return {
    ...existing,
    name: existing.name !== '' && existing.name !== existing.planId ? existing.name : incoming.name,
    description: existing.description !== '' ? existing.description : incoming.description,
    priority: existing.priority !== 0 ? existing.priority : incoming.priority,
    // 同 planId 时优先保留更明确的优先级（营销侧常给真实活动权重）。
    grants,
    ...(existing.effectiveAt === undefined && incoming.effectiveAt !== undefined ? { effectiveAt: incoming.effectiveAt } : {}),
    ...(existing.campaignTitle === undefined && incoming.campaignTitle !== undefined ? { campaignTitle: incoming.campaignTitle } : {}),
    ...(existing.campaignBody === undefined && incoming.campaignBody !== undefined ? { campaignBody: incoming.campaignBody } : {}),
    ...(existing.startsAt === undefined && incoming.startsAt !== undefined ? { startsAt: incoming.startsAt } : {}),
    ...(existing.endsAt === undefined && incoming.endsAt !== undefined ? { endsAt: incoming.endsAt } : {}),
  }
}

/** 解析 preview 响应中的可领套餐。 */
function parseZcodePreviewPlans(payload: unknown): ZcodePlanSummary[] {
  if (!isRecord(payload)) return []
  const data = isRecord(payload['data']) ? payload['data'] : undefined
  const rawPlans = Array.isArray(data?.['plans'])
    ? data['plans']
    : (Array.isArray(payload['plans']) ? payload['plans'] : [])
  const campaign: ZcodeCampaignContext = {
    campaignTitle: readString(payload, ['campaign_title', 'campaignTitle', 'activity_title', 'activityTitle'])
      ?? (data === undefined ? undefined : readString(data, ['campaign_title', 'campaignTitle', 'activity_title', 'activityTitle'])),
    campaignBody: readString(payload, ['campaign_body', 'campaignBody', 'activity_body', 'activityBody'])
      ?? (data === undefined ? undefined : readString(data, ['campaign_body', 'campaignBody', 'activity_body', 'activityBody'])),
    startsAt: toZcodeEpochMs(payload['starts_at'] ?? payload['startsAt'] ?? data?.['starts_at'] ?? data?.['startsAt']),
    endsAt: toZcodeEpochMs(payload['ends_at'] ?? payload['endsAt'] ?? data?.['ends_at'] ?? data?.['endsAt']),
  }
  const out: ZcodePlanSummary[] = []
  for (const item of rawPlans) {
    if (!isRecord(item)) continue
    const summary = parseZcodePlanSummary(item, campaign)
    if (summary !== undefined) out.push(summary)
  }
  return out
}

/** 递归遍历 marketing/touch 的 deliveries，提取活动信息与可领套餐。 */
function parseZcodeMarketingPlans(payload: unknown): ZcodePlanSummary[] {
  const byId = new Map<string, ZcodePlanSummary>()
  const add = (summary: ZcodePlanSummary | undefined): void => {
    if (summary === undefined) return
    const existing = byId.get(summary.planId)
    byId.set(summary.planId, existing === undefined ? summary : mergeZcodePlanSummary(existing, summary))
  }
  const visit = (node: unknown, inherited: ZcodeCampaignContext, depth: number): void => {
    if (depth > 10 || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, inherited, depth + 1)
      return
    }
    const rec = node as Record<string, unknown>
    const campaignRec = isRecord(rec['campaign']) ? rec['campaign'] : undefined
    const campaignTitle = readString(rec, ['campaign_title', 'campaignTitle', 'activity_title', 'activityTitle', 'title'])
      ?? (campaignRec === undefined ? undefined : readString(campaignRec, ['title', 'campaign_title', 'campaignTitle', 'activity_title', 'name']))
      ?? inherited.campaignTitle
    const campaignBody = readString(rec, ['campaign_body', 'campaignBody', 'activity_body', 'activityBody', 'body', 'description'])
      ?? (campaignRec === undefined ? undefined : readString(campaignRec, ['body', 'description', 'desc', 'content', 'campaign_body']))
      ?? inherited.campaignBody
    const startsAt = toZcodeEpochMs(
      rec['starts_at'] ?? rec['startsAt'] ?? rec['start_at'] ?? rec['startAt'] ?? rec['start_time'] ?? rec['startTime']
        ?? campaignRec?.['starts_at'] ?? campaignRec?.['startsAt'] ?? campaignRec?.['start_at'] ?? campaignRec?.['startAt'],
    ) ?? inherited.startsAt
    const endsAt = toZcodeEpochMs(
      rec['ends_at'] ?? rec['endsAt'] ?? rec['end_at'] ?? rec['endAt'] ?? rec['end_time'] ?? rec['endTime']
        ?? campaignRec?.['ends_at'] ?? campaignRec?.['endsAt'] ?? campaignRec?.['end_at'] ?? campaignRec?.['endAt'],
    ) ?? inherited.endsAt
    const context: ZcodeCampaignContext = { campaignTitle, campaignBody, startsAt, endsAt }

    const plan = isRecord(rec['plan']) ? rec['plan'] : undefined
    const action = isRecord(rec['action']) ? rec['action'] : undefined
    const actionType = action === undefined ? undefined : readString(action, ['type'])
    const isClaimAction = actionType === 'claim_zcode_plan' || actionType === 'claim_plan'

    let planId = readString(rec, ['plan_id', 'planId']) ?? (plan === undefined ? undefined : readString(plan, ['plan_id', 'planId']))
    let planSource: Record<string, unknown> | undefined = plan ?? rec
    if (planId === undefined && action !== undefined && isClaimAction) {
      planId = readString(action, ['plan_id', 'planId'])
      if (planId === undefined) {
        const actionPayload = isRecord(action['payload'])
          ? action['payload']
          : (isRecord(action['params']) ? action['params'] : undefined)
        if (actionPayload !== undefined) planId = readString(actionPayload, ['plan_id', 'planId'])
      }
      planSource = action
    }
    const hasEntitlements = rec['entitlements'] !== undefined
      || rec['grants'] !== undefined
      || plan?.['entitlements'] !== undefined
      || plan?.['grants'] !== undefined
      || action?.['entitlements'] !== undefined
    const hasName = readString(rec, ['name', 'title', 'plan_name', 'planName']) !== undefined
      || (plan !== undefined && readString(plan, ['name', 'title', 'plan_name', 'planName']) !== undefined)
    if (planId !== undefined && (hasEntitlements || hasName || isClaimAction)) {
      const source: Record<string, unknown> = planSource ?? rec
      const summary = parseZcodePlanSummary(
        {
          ...source,
          plan_id: planId,
          ...(readString(source, ['name', 'title', 'plan_name', 'planName']) === undefined
            ? { name: readString(rec, ['name', 'title', 'plan_name', 'planName']) ?? campaignTitle ?? planId }
            : {}),
          ...(readString(source, ['entitlements', 'grants']) === undefined && hasEntitlements
            ? {
              entitlements: rec['entitlements'] ?? rec['grants']
                ?? plan?.['entitlements'] ?? plan?.['grants']
                ?? action?.['entitlements'],
            }
            : {}),
        },
        context,
      )
      add(summary)
    }
    for (const [key, value] of Object.entries(rec)) {
      if (key === 'plan' || key === 'action') continue
      if (value !== null && typeof value === 'object') visit(value, context, depth + 1)
    }
    if (plan !== undefined) visit(plan, context, depth + 1)
    if (action !== undefined) visit(action, context, depth + 1)
  }
  visit(payload, {}, 0)
  return [...byId.values()]
}

/** 把上游 `plans`（数组、序号对象字典或单条套餐对象）归一化为套餐记录数组。 */
function extractZcodePlanRecordList(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw.filter(isRecord)
  if (!isRecord(raw)) return []
  const looksLikeSinglePlan = readIdString(raw, ['plan_id', 'planId', 'user_plan_id', 'userPlanId', 'plan_code', 'planCode']) !== undefined
    || readString(raw, ['plan_name', 'planName']) !== undefined
  if (looksLikeSinglePlan) return [raw]
  return Object.values(raw).filter(isRecord)
}

/** 合并同一生效套餐的多源记录（如 `billing/current` 缺 `entitlements` 时用 `billing/balance` 补全 `grants`）。 */
function mergeZcodeActivePlan(existing: ZcodeActivePlan, incoming: ZcodeActivePlan): ZcodeActivePlan {
  const grants = [...existing.grants]
  for (const grant of incoming.grants) {
    if (!grants.some((g) => g.formatted === grant.formatted)) grants.push(grant)
  }
  const hasRealName = (p: ZcodeActivePlan): boolean => p.name !== '' && p.name !== p.planId && p.name !== p.userPlanId
  return {
    userPlanId: existing.userPlanId !== '' && existing.userPlanId !== existing.planId
      ? existing.userPlanId
      : (incoming.userPlanId !== '' ? incoming.userPlanId : existing.userPlanId),
    planId: existing.planId !== '' ? existing.planId : incoming.planId,
    name: hasRealName(existing) ? existing.name : (hasRealName(incoming) ? incoming.name : (existing.name || incoming.name)),
    status: existing.status !== '' ? existing.status : incoming.status,
    ...(existing.startsAt !== undefined
      ? { startsAt: existing.startsAt }
      : (incoming.startsAt !== undefined ? { startsAt: incoming.startsAt } : {})),
    ...(existing.endsAt !== undefined
      ? { endsAt: existing.endsAt }
      : (incoming.endsAt !== undefined ? { endsAt: incoming.endsAt } : {})),
    grants,
  }
}

/** 解析 billing 响应中的当前生效套餐（兼容 `data.plans` / 顶层 `plans` / 字典形态及缺 `plan_id` 的 `plan_name` 条目）。 */
function parseZcodeActivePlans(payload: unknown): ZcodeActivePlan[] {
  if (!isRecord(payload)) return []
  const data = isRecord(payload['data']) ? payload['data'] : undefined
  const candidates = [
    data?.['plans'],
    payload['plans'],
    data?.['active_plans'],
    data?.['activePlans'],
    data?.['user_plans'],
    data?.['userPlans'],
    data?.['current_plan'],
    data?.['currentPlan'],
    data?.['plan'],
  ]
  let rawPlans: Array<Record<string, unknown>> = []
  for (const candidate of candidates) {
    const extracted = extractZcodePlanRecordList(candidate)
    if (extracted.length > 0) {
      rawPlans = extracted
      break
    }
  }
  const out: ZcodeActivePlan[] = []
  for (const item of rawPlans) {
    const rawName = readString(item, ['name', 'title', 'plan_name', 'planName', 'show_name', 'showName'])
    const planId = readIdString(item, ['plan_id', 'planId', 'plan_code', 'planCode', 'code', 'id', 'user_plan_id', 'userPlanId'])
      ?? rawName
    if (planId === undefined) continue
    const userPlanId = readIdString(item, ['user_plan_id', 'userPlanId', 'id']) ?? planId
    const name = rawName ?? planId
    const status = readString(item, ['status', 'state']) ?? ''
    const startsAt = toZcodeEpochMs(
      item['starts_at'] ?? item['startsAt'] ?? item['start_at'] ?? item['startAt'] ?? item['effective_at'] ?? item['effectiveAt'] ?? item['start_time'] ?? item['startTime'],
    )
    const endsAt = toZcodeEpochMs(
      item['ends_at'] ?? item['endsAt'] ?? item['end_at'] ?? item['endAt'] ?? item['expires_at'] ?? item['expiresAt'] ?? item['expire_at'] ?? item['expireAt'] ?? item['end_time'] ?? item['endTime'],
    )
    out.push({
      userPlanId,
      planId,
      name,
      status,
      ...(startsAt === undefined ? {} : { startsAt }),
      ...(endsAt === undefined ? {} : { endsAt }),
      grants: collectZcodePlanGrants(item, name),
    })
  }
  return out
}

/**
 * 汇总可领套餐（preview + marketing/touch）、当前生效套餐与验证码配置。
 *
 * 单个子源失败只写进 `warnings`，不阻塞其余子源；
 * 仅当 preview 与 marketing **同时失败且二者都无结果** 时抛错。
 */
export async function collectZcodeClaimablePlans(
  credential: ProviderCredential,
  signal: AbortSignal,
  options: { fetcher?: typeof fetch } = {},
): Promise<ZcodeClaimableResult> {
  const fetchImpl = options.fetcher ?? fetch
  const appVersion = resolveZcodeAppVersion(credential.extras[EXTRA_APP_VERSION])
  const auth = `Bearer ${credential.accessToken}`

  await reportZcodeActivationEvents(credential, signal, fetchImpl)

  const warnings: string[] = []
  const getJson = async (url: string): Promise<{ status: number; ok: boolean; body?: unknown; error?: string }> => {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: buildZcodeHeaders(credential, { authorization: auth, json: false }),
        signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      })
      const text = await res.text().catch(() => '')
      if (!res.ok) {
        return { status: res.status, ok: false, error: `HTTP ${res.status}${text.trim() === '' ? '' : ` ${text.trim().slice(0, 120)}`}` }
      }
      if (text.trim() === '') return { status: res.status, ok: true, body: undefined }
      try {
        return { status: res.status, ok: true, body: JSON.parse(text) as unknown }
      } catch {
        return { status: res.status, ok: false, error: 'HTTP 200 响应不是合法 JSON' }
      }
    } catch (error) {
      return { status: 0, ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  const previewUrl = `${ZCODE_BILLING_PREVIEW_URL}?app_version=${encodeURIComponent(appVersion)}&platform=win32-x64`
  const currentUrl = `${ZCODE_BILLING_CURRENT_URL}?app_version=${encodeURIComponent(appVersion)}&platform=win32-x64`
  const balanceUrl = `${ZCODE_BILLING_BALANCE_URL}?app_version=${encodeURIComponent(appVersion)}`

  const [previewRes, marketingRes, currentRes, balanceRes, captcha] = await Promise.all([
    getJson(previewUrl),
    getJson(ZCODE_MARKETING_TOUCH_URL),
    getJson(currentUrl),
    getJson(balanceUrl),
    fetchZcodeCaptchaConfig(signal, { fetcher: fetchImpl }),
  ])

  let previewFailed = false
  let marketingFailed = false
  let previewPlans: ZcodePlanSummary[] = []
  let marketingPlans: ZcodePlanSummary[] = []

  if (previewRes.ok) {
    previewPlans = parseZcodePreviewPlans(previewRes.body)
  } else if (previewRes.status === 404) {
    previewPlans = []
  } else {
    previewFailed = true
    warnings.push(`billing/preview 查询失败：${previewRes.error ?? `HTTP ${previewRes.status}`}`)
  }

  if (marketingRes.ok) {
    marketingPlans = parseZcodeMarketingPlans(marketingRes.body)
  } else {
    marketingFailed = true
    warnings.push(`marketing/touch 查询失败：${marketingRes.error ?? `HTTP ${marketingRes.status}`}`)
  }

  if (previewFailed && marketingFailed && previewPlans.length === 0 && marketingPlans.length === 0) {
    throw new ProviderError({
      provider: 'zcode',
      retryable: true,
      kind: 'server',
      message: `ZCode 可领套餐查询失败（preview 与 marketing 均失败）：${warnings.join('；')}`,
    })
  }

  const merged = new Map<string, ZcodePlanSummary>()
  for (const plan of previewPlans) {
    const existing = merged.get(plan.planId)
    merged.set(plan.planId, existing === undefined ? plan : mergeZcodePlanSummary(existing, plan))
  }
  for (const plan of marketingPlans) {
    const existing = merged.get(plan.planId)
    merged.set(plan.planId, existing === undefined ? plan : mergeZcodePlanSummary(existing, plan))
  }
  const claimable = [...merged.values()].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority
    return a.planId.localeCompare(b.planId)
  })

  if (!currentRes.ok) {
    if (currentRes.status !== 404) {
      warnings.push(`billing/current 查询失败：${currentRes.error ?? `HTTP ${currentRes.status}`}`)
    }
  }
  if (!balanceRes.ok) {
    if (balanceRes.status !== 404) {
      warnings.push(`billing/balance 查询失败：${balanceRes.error ?? `HTTP ${balanceRes.status}`}`)
    }
  }

  const activeList: ZcodeActivePlan[] = []
  for (const source of [currentRes.body, balanceRes.body]) {
    if (!source) continue
    for (const plan of parseZcodeActivePlans(source)) {
      const idx = activeList.findIndex((existing) => {
        if (existing.userPlanId !== '' && plan.userPlanId !== '' && existing.userPlanId === plan.userPlanId) {
          return true
        }
        // 当其中一侧未下发独立 user_plan_id（回落为 planId）时，按同 planId 合并以补全 grants
        const existingHasDistinctUserPlan = existing.userPlanId !== '' && existing.userPlanId !== existing.planId
        const incomingHasDistinctUserPlan = plan.userPlanId !== '' && plan.userPlanId !== plan.planId
        return (!existingHasDistinctUserPlan || !incomingHasDistinctUserPlan)
          && existing.planId !== ''
          && existing.planId === plan.planId
      })
      if (idx >= 0) {
        activeList[idx] = mergeZcodeActivePlan(activeList[idx]!, plan)
      } else {
        activeList.push(plan)
      }
    }
  }

  return {
    claimable,
    active: activeList,
    captcha,
    warnings,
  }
}

/**
 * 正式提交领卡（需要阿里云验证码参数）。
 *
 * 错误码映射（上游实测）：
 * 0 成功 / 1003 已领取 / 1001 套餐不存在 / 1002 活动结束或未开始 /
 * 1004 不符合条件 / 1005 名额已领完 / 3001 参数无效 / 3007 验证码失效 / 401 登录过期。
 */
export async function submitZcodePlanClaim(
  credential: ProviderCredential,
  input: { planId: string; captchaVerifyParam: string; captchaRegion?: string },
  signal: AbortSignal,
  options: { fetcher?: typeof fetch } = {},
): Promise<ZcodeClaimSubmitResult> {
  const planId = typeof input.planId === 'string' ? input.planId.trim() : ''
  const captchaVerifyParam = typeof input.captchaVerifyParam === 'string' ? input.captchaVerifyParam.trim() : ''
  if (planId === '') {
    throw new ProviderError({ provider: 'zcode', kind: 'bad_request', message: '缺少 planId' })
  }
  if (captchaVerifyParam === '') {
    throw new ProviderError({ provider: 'zcode', kind: 'bad_request', message: '缺少验证码校验参数' })
  }
  const fetchImpl = options.fetcher ?? fetch
  const headers = buildZcodeHeaders(credential, {
    authorization: `Bearer ${credential.accessToken}`,
  })
  headers['X-Aliyun-Captcha-Verify-Param'] = captchaVerifyParam
  const captchaRegion = typeof input.captchaRegion === 'string' ? input.captchaRegion.trim() : ''
  if (captchaRegion !== '') headers['X-Aliyun-Captcha-Verify-Region'] = captchaRegion

  const res = await fetchImpl(ZCODE_BILLING_CLAIM_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ plan_id: planId }),
    signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  const text = await res.text().catch(() => '')

  if (
    (res.status === 401 || res.status === 403)
    && (res.headers.get('x-aliyun-captcha-verify-param') !== null || /captcha/i.test(text))
  ) {
    return {
      ok: false,
      alreadyClaimed: false,
      challenge: true,
      code: -2,
      planId,
      message: '触发阿里云人机验证挑战，需要完成交互式滑动验证',
    }
  }

  let parsed: Record<string, unknown> | undefined
  try {
    const raw: unknown = JSON.parse(text)
    if (isRecord(raw)) parsed = raw
  } catch {
    parsed = undefined
  }
  const data = parsed !== undefined && isRecord(parsed['data']) ? parsed['data'] : undefined
  const rawCode = parsed?.['code']
  let code: number | undefined
  if (typeof rawCode === 'number' && Number.isFinite(rawCode)) code = rawCode
  else if (typeof rawCode === 'string' && /^\d+$/.test(rawCode.trim())) code = Number(rawCode.trim())
  if (code === undefined) {
    const business = extractZcodeBusinessCode(text)
    if (business !== undefined) code = Number(business)
  }
  const upstreamMessage = (parsed === undefined ? undefined : readString(parsed, ['msg', 'message']))
    ?? (data === undefined ? undefined : readString(data, ['msg', 'message']))
  const name = (data === undefined ? undefined : readString(data, ['name', 'plan_name', 'planName']))
    ?? (parsed === undefined ? undefined : readString(parsed, ['name', 'plan_name', 'planName']))
  const startsAt = toZcodeEpochMs(data?.['starts_at'] ?? data?.['startsAt'] ?? parsed?.['starts_at'] ?? parsed?.['startsAt'])
  const endsAt = toZcodeEpochMs(data?.['ends_at'] ?? data?.['endsAt'] ?? parsed?.['ends_at'] ?? parsed?.['endsAt'])
  const base = {
    planId,
    ...(name === undefined ? {} : { name }),
    ...(startsAt === undefined ? {} : { startsAt }),
    ...(endsAt === undefined ? {} : { endsAt }),
  }

  switch (code) {
    case 0:
      return { ok: true, alreadyClaimed: false, code: 0, ...base, message: '领取成功' }
    case 1003:
      return { ok: true, alreadyClaimed: true, code: 1003, ...base, message: '已领取过该套餐' }
    case 1001:
      return { ok: false, alreadyClaimed: false, code: 1001, ...base, message: '套餐不存在' }
    case 1002:
      return { ok: false, alreadyClaimed: false, code: 1002, ...base, message: '活动已结束或尚未开始' }
    case 1004:
      return { ok: false, alreadyClaimed: false, code: 1004, ...base, message: '当前账号不符合领取条件' }
    case 1005:
      return { ok: false, alreadyClaimed: false, code: 1005, ...base, message: '当前名额已领完' }
    case 3001:
      return { ok: false, alreadyClaimed: false, code: 3001, ...base, message: '参数无效' }
    case 3007:
      return {
        ok: false,
        alreadyClaimed: false,
        captchaRejected: true,
        code: 3007,
        ...base,
        message: '验证码校验失败（参数过期或已使用），请重新验证',
      }
    case 401:
      return { ok: false, alreadyClaimed: false, code: 401, ...base, message: '登录已过期，请刷新或重登' }
    default: {
      const fallbackCode = code ?? res.status
      const message = upstreamMessage
        ?? (code === undefined ? `领取失败（HTTP ${res.status}）` : `领取失败（code=${code}）`)
      return { ok: false, alreadyClaimed: false, code: fallbackCode, ...base, message }
    }
  }
}
