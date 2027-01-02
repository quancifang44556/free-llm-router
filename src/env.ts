/**
 * Bindings、环境解析与「不写 `parseInt(x) || 默认值`」的硬纪律。
 *
 * ## 为什么这个文件单独存在
 *
 * AGENTS.md §6.8 记录了本项目最贵的同型缺陷：`parseInt(x) || 默认值`。
 * `0` 是**合法**配置值却是 falsy，用 `||` 会被静默换成默认值 —— 开关「关不掉」。
 * `deepseek-harness-codearts` 里至少三处记录过它（`openai-gateway/config.ts:12-14`、
 * `auto-checkin.ts:188-190`、`buddy-balance-rank.ts:87-89`）。
 *
 * 故本文件是**唯一的**环境读取入口，所有解析都走下面这几个函数，
 * 不允许在业务代码里直接读 `env`。
 */

import type { AccountPoolDO } from './pool/AccountPoolDO.js'
import type { TaskRunnerDO } from './taskrunner/TaskRunnerDO.js'
import {
  DEFAULT_BURN_RATE_THRESHOLD_PCT,
  DEFAULT_BURN_RATE_WINDOW_MS,
  type BurnRateConfig,
} from './pool/burn-rate.js'

/** Worker 的 bindings 与 vars。 */
export interface Env {
  /** 账号池（每 realm 一个实例）。 */
  ACCOUNT_POOL: DurableObjectNamespace<AccountPoolDO>
  /** 任务执行器（每账号一个实例）。 */
  TASK_RUNNER: DurableObjectNamespace<TaskRunnerDO>

  /** 管理 API 与 OpenAI 兼容端口的共享密钥（用 `wrangler secret put` 设置）。 */
  API_KEY?: string
  /** 凭据加密密钥（32 字节 base64url）。**不设置则拒绝存凭据**，不静默明文落盘。 */
  CREDENTIAL_KEY?: string

  /** 上游域名（见 AGENTS.md §6.2，三个 base 不可混用）。 */
  UPSTREAM_CHAT_BASE?: string
  UPSTREAM_BILLING_BASE?: string
  UPSTREAM_WEB_BASE?: string
  /** 国内代理出口的匿名标识，Node 启动时计算。Workers 默认使用一个逻辑出口。 */
  BUDDY_CN_EGRESS_ID?: string

  /** 国际版每日活跃打卡用的模型（默认 `deepseek-v4.1-flash`，见 `upstream/webagent.ts`）。 */
  WORKBUDDY_DAILY_CHAT_MODEL?: string

  /**
   * 单请求消息数硬上限（默认 `0` = 不截断，见 `DEFAULT_MAX_CONTEXT_MESSAGES`）。
   *
   * ⚠️ `0` 或负数 = **不限制**（显式放开，见 `parseMaxContextMessages` 的说明）。
   */
  /**
   * 对外的公网地址（如 `https://router.example.com`），**用于拼 OAuth 回调地址**。
   *
   * 🔴 为什么必须有它（2026-10-21 审查补，安全面专项）：
   * 回调地址原先由 `url.origin` 拼出，而 `origin` 来自请求头 `Host` +
   * `x-forwarded-proto` —— **两者都是客户端可控的**。
   * 一旦有人拿着管理密钥调 `POST /admin/providers/login/start` 并伪造 Host，
   * 回调就会被指到攻击者域；用户完成授权后，上游把 `?secret=<换取凭据的能力凭证>`
   * 送到那里 —— 直接拿到可换 accessToken 的 secret。
   *
   * 未设置时仍回落到 `url.origin`（保持单机可用），但会**打一条 warn**。
   */
  PUBLIC_URL?: string

  MAX_CONTEXT_MESSAGES?: string

  /**
   * 消耗速率熔断的**观察窗口**（ms，默认 `3600000` = **1 小时**，与整点采样间隔一致）。
   *
   * ⚠️ `0` 或负数 = **关闭**该检测（见 `resolveBurnRate`）。
   */
  BURN_RATE_WINDOW_MS?: string

  /**
   * 消耗速率熔断的**阈值**（百分比，默认 `20` = 窗口内烧掉起点余额的 20%）。
   *
   * ⚠️ `0` 或负数 = **关闭**该检测（见 `resolveBurnRate`）。
   */
  BURN_RATE_THRESHOLD_PCT?: string

  /** 单账号出站 QPS 上限与随机抖动（见 `gateway/safety.ts`）。 */
  RATE_LIMIT_QPS?: string
  RATE_JITTER_MS?: string

  /**
   * 数据面（`/v1/*`、`/mcp`）允许跨域访问的浏览器来源白名单。
   *
   * - 未设置或空串：默认关闭跨域（同源或非浏览器直连不受影响）；
   * - `*`：允许任意来源（数据面仅用 Bearer / `x-api-key`，绝不附带 `Access-Control-Allow-Credentials`）；
   * - 逗号分隔的来源列表：如 `https://app.example.com, http://localhost:3000`。
   *
   * ⚠️ 管理面 `/admin/*` 与面板 `/panel/*` **永不**受此项放开。
   */
  CORS_ORIGINS?: string


  /**
   * 流式截断自动续写与预告句悬停救援开关（默认 `false` 保守关闭，避免意外多耗配额；
   * 显式设为 `1` / `true` / `on` 开启，也可通过路由配置覆盖）。
   */
  AUTO_CONTINUATION?: string

  /**
   * Node.js 服务启动后账号余额错峰温和预热开关（默认 `true` 开启；
   * 显式设为 `0` / `false` / `off` / `no` 关闭）。
   */
  WARM_START_BALANCE?: string

  /** 混元 3D 临时云凭证自动签发与手工 STS / Token 覆盖（见 `upstream/three-d.ts`）。 */
  THREE_D_AUTO_TOKEN?: string
  THREE_D_TEMP_TOKEN?: string
  THREE_D_TEMP_TOKENS?: string
  THREE_D_STS_SECRET_ID?: string
  THREE_D_STS_SECRET_KEY?: string
  THREE_D_STS_TOKEN?: string

  /** 国内版 Buddy 设备令牌（`X-Device-Token`）静态兜底与供给配置（见 `upstream/device-token.ts`）。 */
  DEVICE_TOKEN?: string
  DEVICE_TOKEN_FILE?: string
  DEVICE_TOKEN_INTL?: string
  DEVICE_TOKEN_SDK_DIR?: string
  DEVICE_TOKEN_NODE?: string
  DEVICE_TOKEN_AUTO?: string
  /** 动态设备令牌硬过期秒数上限（如 `300` = 5 分钟；`0` 或未设表示不启用硬作废）。 */
  DEVICE_TOKEN_MAX_AGE_SECONDS?: string

  /** 内置按账号独立设备令牌供给器（Persona Broker）配置（默认关闭，仅 Node 网关生效）。 */
  DEVICE_TOKEN_PERSONA_BROKER?: string
  DEVICE_TOKEN_PERSONA_REFRESH_MS?: string
  DEVICE_TOKEN_PERSONA_PROXY?: string
  DEVICE_TOKEN_PERSONA_UIDS?: string
  /** 国内版严格按号隔离（默认 `true` 开启；仅对已生成专属令牌的纳管账号强制专属，尚未生成的账号在拿到前沿用原有来源不裸奔）。 */
  DEVICE_TOKEN_STRICT_ACCOUNT?: string
  /** 国内上游分流代理（Node 侧亦可供 Persona Broker 默认复用出口，确保 IP 一致）。 */
  CN_UPSTREAM_PROXY?: string

  /** 自带更新（Self-Update）运行时控制与可选签名验签（见 `gateway/self-update.ts`）。 */
  SELF_UPDATE_ENABLED?: string
  SELF_UPDATE_MODE?: string
  SELF_UPDATE_REPO?: string
  SELF_UPDATE_MIRROR?: string
  SELF_UPDATE_PUBKEY?: string

  /**
   * 允许访问网关的来源 IP/网段白名单（仅 Node.js 服务端生效，基于真实 TCP `remoteAddress`）。
   * - 未设置/空串：不限制（兼容 VPS 默认行为）；
   * - `private`（或 `lan`）：仅放行本机回环 + 局域网私有网段（RFC1918 / CGNAT / 链路本地 / IPv6 ULA）；
   * - 逗号/空白分隔的 CIDR 列表：如 `192.168.2.0/24, 10.0.0.0/8`。
   * 若非空但全部无效则 fail-closed（仅放行本机回环）。
   */
  LAN_ALLOW_CIDR?: string
}

/** CN 域默认上游（主对话、计费、Web 与登录统一走官方 WorkBuddy 桌面端主入口 `www.workbuddy.cn`）。 */
export const DEFAULT_UPSTREAM = {
  chat: 'https://www.workbuddy.cn',
  billing: 'https://www.workbuddy.cn',
  web: 'https://www.workbuddy.cn',
} as const

/**
 * 显式假值集合。
 *
 * ⚠️ 判据是「**归一化后的字符串是否在集合里**」，而不是 `!value` / `Number(x) || d`。
 * 这样 `'0'`、`'false'`、`'off'`、`'no'` 都能真正关掉开关，且未设置时取默认。
 */
const FALSY = new Set(['0', 'false', 'off', 'no'])

/**
 * 解析一个「默认开」的开关。
 * 未设置 / 空串 → `fallback`；显式假值 → `false`；其余 → `true`。
 */
export function parseEnabled(raw: string | undefined, fallback = true): boolean {
  if (raw === undefined) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return fallback
  return !FALSY.has(normalized)
}

/**
 * 解析整数。
 *
 * ⚠️ 刻意**不接受** `parseInt` 的宽松语义（`'12abc'` → 12）。要求整个字符串
 * 就是整数，否则视为非法并返回 `undefined` —— 让调用方显式决定回退策略，
 * 而不是吞掉配置错误。
 */
export function parseInteger(raw: string | undefined, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  // 手写整数校验：拒绝 '12abc'、'1.5'、'0x10'、' 12 '（已 trim 故后者可行）
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined
  const value = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(value)) return undefined
  if (value < min || value > max) return undefined
  return value
}

/** 读取非空字符串；空串视为未设置。 */
export function parseString(raw: string | undefined, fallback: string): string {
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  return trimmed === '' ? fallback : trimmed
}

/** 上游域名集合。 */
export interface UpstreamBases {
  chat: string
  billing: string
  web: string
}

/**
 * 单请求消息数硬上限的默认值。
 *
 * 依据：workbuddy2api 的封禁复盘（doc/incident-postmortem-and-hardening-checklist.md，
 * P2「上下文治理」：`--optimize-context` 默认开启 + 单请求消息数硬上限，原文建议 ≤100）。
 * 三次封禁前最后一次成功请求分别是 **2552 / 428→434 / 987~993 条消息**，
 * 上游风控把「超大上下文 + 高频连发」并入机器行为画像。
 *
 * ⚠️ 我们取 **300 而不是 100**，是权衡后的决定，不是抄漏：
 * - 300 仍**低于三次封禁样本中的最小值 434**，仍在同一量级的防线内；
 * - 取 100 会把 700+ 条的正常长会话砍成 100 条（实测日志：719 → 101，
 *   一次丢掉 619 条历史），对 agent 场景是实打实的质量损失；
 * - 复盘把根因写成**多因素叠加**（无设备指纹 / 会话链缺失 / 429 热重试 / 高频），
 *   本项目其余几项（b3 链、会话 ID 链、429 熔断、限速、消耗熔断）均已具备，
 *   消息数只是其中一道，不必单独拉到最紧。
 * 要恢复复盘的保守值就设 `MAX_CONTEXT_MESSAGES=100`；要完全关掉就设 `0`。
 *
 * ## 🔴 2026-10-22：默认值改为 `0`（不截断）
 *
 * ### 为什么推翻上面那个 300
 *
 * 上面那段依据是**封号复盘**得出的，但它把两件事混成了一件事：
 * 「大上下文」与「请求形态不完整」。复盘样本里那三次封禁前的请求
 * 既超大、**又缺设备指纹/会话链**（本项目当时确实缺，见 A7）。
 *
 * 实测反证：同一账号用**官方客户端 50 并发**完全正常 —— 而官方客户端同样发大上下文。
 * 说明「大」本身不是判据，**形态不完整才是**。而我们的形态补齐了
 * （设备指纹、会话链、b3 分流、防封节奏），继续按 300 砍就变成了纯粹的自我伤害：
 * 实测日志里 agent 会话 `1767 条 → 301 条`，**一次丢掉 1466 条历史**
 * —— 丢的是系统提示与早期工具上下文，上游看到的是被腰斩的对话。
 *
 * ### 为什么「不截断」比「截断」更安全
 *
 * 截断是**静默改写用户请求**：调用方以为发的是完整对话，实际被换成了别的。
 * 对 agent 场景这不只是质量损失 —— 丢掉 tool 定义与早期结果后，模型会重复调工具、
 * 甚至基于不存在的上下文编造，**表现为「上游限流/异常」，真因在我们自己**。
 * 而放开截断后，超大请求最多是被上游按正常规则拒绝（有明确的 4xx 与原因），
 * 可定位、可解释。
 *
 * ### 风险（如实记）
 *
 * 默认不截断 ⇒ 一个病态的 20 万条请求会被原样转发，占用内存与上行带宽。
 * 需要收紧时显式设 `MAX_CONTEXT_MESSAGES`（如 `5000`）；
 * 复盘的极保守值 `100` 仍然可用。
 */
export const DEFAULT_MAX_CONTEXT_MESSAGES = 0

/** 上限的整数取值范围。刻意允许负数（负数 = 显式不限制），故下界不是 0。 */
const MAX_CONTEXT_MESSAGES_RANGE = 1_000_000

/**
 * 解析 `MAX_CONTEXT_MESSAGES`。
 *
 * ## ⚠️ 这里**绝对**不能写 `parseInt(x) || 100`
 *
 * 本项目最贵的同型缺陷（AGENTS.md §6.8）：`0` 是**合法**配置值却是 falsy，
 * 用 `||` 会被静默换成默认值 —— 用户写了 `MAX_CONTEXT_MESSAGES=0` 想关掉裁剪，
 * 结果照旧按 100 裁，而且**没有任何报错**。故判据只看解析结果是否为 `undefined`。
 *
 * ## 返回值的三种情形
 *
 * | 输入 | 返回 | 理由 |
 * |---|---|---|
 * | 未设置 / 空串 / 非法（`'abc'`、`'12abc'`、超范围） | `0`（= `DEFAULT_MAX_CONTEXT_MESSAGES`，不截断） | 默认值已于 2026-10-22 改为 0，理由见 `DEFAULT_MAX_CONTEXT_MESSAGES` 的说明（截断是静默改写请求，比不截断更危险） |
 * | `0` 或负数 | `0`（= 不限制） | 显式放开，必须真的生效 |
 * | 正整数 | 该值 | |
 */
export function parseMaxContextMessages(raw: string | undefined): number {
  const value = parseInteger(raw, -MAX_CONTEXT_MESSAGES_RANGE, MAX_CONTEXT_MESSAGES_RANGE)
  if (value === undefined) return DEFAULT_MAX_CONTEXT_MESSAGES
  return value > 0 ? value : 0
}

/** 从 `Env` 读 `MAX_CONTEXT_MESSAGES`（业务代码只走这个入口，不直接读 `env`）。 */
export function resolveMaxContextMessages(env: Env): number {
  return parseMaxContextMessages(env.MAX_CONTEXT_MESSAGES)
}

/** 观察窗口的整数取值范围（ms）。上界 24h：再长就不再是「近期爆发」的语义了。 */
const BURN_RATE_WINDOW_RANGE = 24 * 60 * 60 * 1000

/**
 * 阈值的整数取值范围（百分比）。
 * ⚠️ 刻意允许负数（负数 = 显式关闭）与 >100（= 事实上永不触发），故下界不是 0。
 */
const BURN_RATE_PCT_RANGE = 1_000

/**
 * 解析 `BURN_RATE_WINDOW_MS`。
 *
 * ## ⚠️ 这里**绝对**不能写 `parseInt(x) || 300000`
 *
 * AGENTS.md §6.8 的同型缺陷：`0` 是**合法**配置值却是 falsy，用 `||` 会被静默
 * 换成默认值 —— 用户写了 `BURN_RATE_WINDOW_MS=0` 想关掉检测，结果照旧每 1 小时
 * 判一次，而且**没有任何报错**。故判据只看解析结果是否为 `undefined`。
 *
 * | 输入 | 返回 | 理由 |
 * |---|---|---|
 * | 未设置 / 空串 / 非法（`'abc'`、`'5m'`） | `DEFAULT_BURN_RATE_WINDOW_MS`（**1 小时**） | 失败方向取**收紧**：检测保持开启 |
 * | `0` 或负数 | `0`（= 关闭） | 显式关闭必须真的生效 |
 * | 正整数 | 该值 | |
 */
export function parseBurnRateWindowMs(raw: string | undefined): number {
  const value = parseInteger(raw, -BURN_RATE_WINDOW_RANGE, BURN_RATE_WINDOW_RANGE)
  if (value === undefined) return DEFAULT_BURN_RATE_WINDOW_MS
  return value > 0 ? value : 0
}

/** 解析 `BURN_RATE_THRESHOLD_PCT`（语义与取值表完全同 {@link parseBurnRateWindowMs}）。 */
export function parseBurnRateThresholdPct(raw: string | undefined): number {
  const value = parseInteger(raw, -BURN_RATE_PCT_RANGE, BURN_RATE_PCT_RANGE)
  if (value === undefined) return DEFAULT_BURN_RATE_THRESHOLD_PCT
  return value > 0 ? value : 0
}

/**
 * 从 `Env` 读消耗速率熔断配置（业务代码只走这个入口，不直接读 `env`）。
 *
 * 两个旋钮**任一**为 0/负数即整体关闭，并归一成 `{windowMs: 0, thresholdPct: 0}` ——
 * 让「是否启用」只有一个判据，调用方不必记住两处特例。
 */
export function resolveBurnRate(env: Env): BurnRateConfig {
  const windowMs = parseBurnRateWindowMs(env.BURN_RATE_WINDOW_MS)
  const thresholdPct = parseBurnRateThresholdPct(env.BURN_RATE_THRESHOLD_PCT)
  if (windowMs <= 0 || thresholdPct <= 0) return { windowMs: 0, thresholdPct: 0 }
  return { windowMs, thresholdPct }
}

export function resolveUpstream(env: Env): UpstreamBases {
  return {
    chat: parseString(env.UPSTREAM_CHAT_BASE, DEFAULT_UPSTREAM.chat),
    billing: parseString(env.UPSTREAM_BILLING_BASE, DEFAULT_UPSTREAM.billing),
    web: parseString(env.UPSTREAM_WEB_BASE, DEFAULT_UPSTREAM.web),
  }
}

/**
 * 归一化并校验单个 CORS 来源条目。
 *
 * - `'*'` 原样保留；
 * - 合法 `http://` / `https://` 来源归一为标准 ASCII origin（小写 scheme/host、削尾斜杠、去默认端口）；
 * - 拒绝 `'null'`、超长串、含凭据/路径/查询串/锚点/空白/引号的非法值，返回 `''`。
 */
export function normalizeCorsOrigin(raw: string): string {
  const text = raw.trim()
  if (text === '') return ''
  if (text === '*') return '*'
  if (text.toLowerCase() === 'null' || text.length > 256) return ''
  if (/[\s"'<>,;\\]/.test(text)) return ''
  const stripped = text.replace(/\/+$/, '')
  try {
    const u = new URL(stripped)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    if (u.username !== '' || u.password !== '') return ''
    if (u.pathname !== '/' || u.search !== '' || u.hash !== '') return ''
    return u.origin
  } catch {
    return ''
  }
}

/**
 * 解析逗号或换行分隔的 CORS 来源白名单（去重保序，忽略空项与非法项）。
 */
export function parseCorsOrigins(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return []
  const items = typeof raw === 'string' ? raw.split(/[,\r\n]+/) : raw
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const clean = normalizeCorsOrigin(item)
    if (clean !== '' && !out.includes(clean)) {
      out.push(clean)
      if (out.length >= 64) break
    }
  }
  return out
}

/** 从 `Env` 解析数据面 CORS 来源白名单（默认空数组 = 不开启跨域）。 */
export function resolveCorsOrigins(env: Env): string[] {
  return parseCorsOrigins(env.CORS_ORIGINS)
}

/** 从 `Env` 解析流式自动续写默认开关（默认 `false` 保守策略）。 */
export function resolveAutoContinuation(env: Env): boolean {
  return parseEnabled(env.AUTO_CONTINUATION, false)
}

// workerd 会逐项校验入口导出，数字会导致整个 Worker 无法加载。调度默认值只从本模块导出。
/** 单轮非紧急保活的账号数上限。 */
export const KEEPALIVE_MAX_PER_RUN = 3
/** 定时保活逐号错峰间隔。 */
export const KEEPALIVE_STAGGER_MIN_MS = 15_000
export const KEEPALIVE_STAGGER_MAX_MS = 25_000
/** 临近过期时的逐号续期间隔。 */
export const URGENT_REFRESH_GAP_MS = 3_000
/** 同一站点跨轮保活的最小间隔。 */
export const KEEPALIVE_SITE_TURN_GAP_MS = 5 * 60_000

/** Node 启动后延迟多久触发首次温和余额预热（20 秒，避开启动瞬态高峰）。 */
export const WARM_START_DELAY_MS = 20_000

/** 启动预热仅刷新距上次采样超过该时长（15 分钟）的账号，避免短时间内重启重复打上游。 */
export const WARM_START_STALE_MS = 15 * 60 * 1000

/** 启动预热逐账号串行刷新的间隔（2 秒，温和错峰）。 */
export const WARM_START_GAP_MS = 2_000

/** 从 `Env` 解析启动余额温和预热开关（默认 `true` 开启，`0/false/off/no` 关闭）。 */
export function resolveWarmStartBalance(env: Pick<Env, 'WARM_START_BALANCE'>): boolean {
  return parseEnabled(env.WARM_START_BALANCE, true)
}

/** 解析 `DEVICE_TOKEN_MAX_AGE_SECONDS`（合法范围 `0..86400`，未设或非法返回 `0` = 关闭硬作废）。 */
export function parseDeviceTokenMaxAgeSeconds(raw: string | undefined): number {
  return resolveDeviceTokenMaxAgeSeconds({ DEVICE_TOKEN_MAX_AGE_SECONDS: raw }) ?? 0
}

/** 运行时区分未设置与显式误配。后者应停发动态记录并在面板提示。 */
export function resolveDeviceTokenMaxAgeSeconds(env: Pick<Env, 'DEVICE_TOKEN_MAX_AGE_SECONDS'>): number | null {
  const raw = env.DEVICE_TOKEN_MAX_AGE_SECONDS?.trim()
  return raw ? parseInteger(raw, 0, 86_400) ?? null : 0
}

/** 解析 `DEVICE_TOKEN_PERSONA_BROKER` 开关（默认 `false` 关闭）。 */
export function resolvePersonaBrokerEnabled(env: Pick<Env, 'DEVICE_TOKEN_PERSONA_BROKER'>): boolean {
  return parseEnabled(env.DEVICE_TOKEN_PERSONA_BROKER, false)
}

/** 解析 `DEVICE_TOKEN_STRICT_ACCOUNT` 严格按号隔离开关（默认 `true` 开启）。 */
export function resolveStrictAccountIsolation(env: Pick<Env, 'DEVICE_TOKEN_STRICT_ACCOUNT'>): boolean {
  return parseEnabled(env.DEVICE_TOKEN_STRICT_ACCOUNT, true)
}

/** 解析 `DEVICE_TOKEN_PERSONA_REFRESH_MS` 刷新周期（默认 180000ms，合法范围 30000..3600000ms）。 */
export function resolvePersonaRefreshMs(env: Pick<Env, 'DEVICE_TOKEN_PERSONA_REFRESH_MS'>): number {
  return parseInteger(env.DEVICE_TOKEN_PERSONA_REFRESH_MS, 30_000, 3_600_000) ?? 180_000
}

/** 解析 `DEVICE_TOKEN_PERSONA_UIDS` 逗号/空白分隔的账号白名单。 */
export function parsePersonaUidList(raw: string | readonly string[] | undefined): string[] {
  if (raw === undefined) return []
  const items = typeof raw === 'string' ? raw.split(/[\s,;]+/) : raw
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const clean = item.trim().replace(/^(?:work)?buddy:/, '')
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}
