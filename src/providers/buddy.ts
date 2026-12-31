/**
 * 腾讯 CodeBuddy / WorkBuddy 供应商适配器（**两个变体，一套实现**）。
 *
 * 把既有的 `src/upstream/*` 与 `src/gateway/*` 包成统一的 `Provider` 接口。
 * **这是参考实现** —— 其它供应商照此结构写。
 *
 * ## 为什么是一个工厂产出两个变体
 *
 * 腾讯这两条产品线**协议完全相同**（同一套 `/v3/config`、`/v2/chat/completions`、
 * 四套客户端指纹），差异只在**域名与能力**：
 *
 * | 变体 | id | 端点 | 签到 |
 * |---|---|---|---|
 * | 国内版 | `buddy` | `copilot.tencent.com` / `www.codebuddy.cn` | ✅ 有 |
 * | 国际版 | `workbuddy` | `www.workbuddy.ai` | ❌ **无签到接口** |
 *
 * 故共用一套代码、只换配置。若拆成两个文件会立刻产生 200 行重复，
 * 且上游一改协议就要改两处（正是本项目在别处反复避免的形态）。
 *
 * ⚠️ **命名历史**：本项目早期只有国内版，当时它叫 `workbuddy`。
 * 接入国际版后按参考项目（`deepseek-harness-codearts/src/product.ts:76`）的口径
 * 把 id 定为 `buddy`（国内）/ `workbuddy`（国际）——
 * 这**改变了既有 `workbuddy` 的含义**，故必须做数据迁移（见 `migrateBuddyProviderId`）。
 *
 * ## 本供应商的特殊之处（与其它家不同，不要照抄到别家）
 *
 * - 模型目录在 `/v3/config`（不是 OpenAI 的 `/v1/models`）；
 * - 响应形状是 `data.models[]` **单层**（实测 54 个模型）；
 * - 对话请求体有 4 处必须改写（见 `gateway/payload.ts`）；
 * - 模型 id 是裸的（无 `provider/` 前缀），与既有用户兼容。
 */

import type { AccountPoolDO } from '../pool/AccountPoolDO.js'
import { type Env, parseString } from '../env.js'
import { normalizeBuddyUid } from '../upstream/device-token.js'
import { catalogHeaders, cliChatHeaders, deriveDeviceId, referenceChatHeaders } from '../upstream/headers.js'
import { extractModels, type OpenAiModel } from '../gateway/models.js'
import { prepareChatBody, sanitizeChatBody } from '../gateway/payload.js'
import { parseAuthDocument, parseAuthPayload } from '../upstream/import.js'
import { parseCreditsFactor } from './canonical-models.js'
import { dailyCheckin, fetchBalance } from '../upstream/checkin.js'
import { cloneCredForCaller, isConfirmedBuddyRevocation, refreshCredential, refreshSnapshotKey, RefreshIdentityMismatchError } from '../upstream/auth.js'
import { callUpstream, classify, UpstreamError } from '../upstream/client.js'
import {
  ProviderError,
  type ChatRequest,
  type Provider,
  type ProviderBalance,
  type CheckinResult,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'

/** 变体标识。 */
export type BuddyVariant = 'buddy' | 'workbuddy'

/** 国际版自适应映射的基准与 `-sg` 模型 ID。 */
const INTL_ADAPTIVE_FLASH_BASE = 'deepseek-v4.1-flash'
const INTL_ADAPTIVE_FLASH_SG = 'deepseek-v4.1-flash-sg'

/**
 * 最近一次从 `/v3/config` 拉取的实时目录模型 ID 与 `x0.00` 免费模型缓存（按变体隔离）。
 *
 * 为什么需要按变体缓存：
 * 1. 国际版上游会在 `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-sg` 之间切换下发，
 *    依赖静态写死会在切换期触发 `11102` 模型不存在；
 * 2. 上游以 `credits: "x0.00"` 标明当前免费模型，缓存确认免费集合供上层只读查询。
 */
const catalogModelIdsByProvider = new Map<BuddyVariant, ReadonlySet<string>>()
const confirmedFreeModelsByProvider = new Map<BuddyVariant, ReadonlySet<string>>()

/** 更新指定变体的实时目录 ID 集合与 `x0.00` 免费模型集合缓存。 */
export function updateCatalogSnapshot(
  provider: BuddyVariant,
  models: readonly { id: string; isFree?: boolean; credits?: string }[],
): void {
  const ids = new Set<string>()
  const freeIds = new Set<string>()
  for (const m of models) {
    const id = m.id.trim().toLowerCase()
    if (id === '') continue
    ids.add(id)
    if (m.isFree === true || m.credits === 'x0.00' || m.credits === 'x0') {
      freeIds.add(id)
    }
  }
  catalogModelIdsByProvider.set(provider, ids)
  confirmedFreeModelsByProvider.set(provider, freeIds)
}

/** 清空实时目录缓存（传 `provider` 清单个，不传清全部；供单测隔离状态用）。 */
export function resetCatalogSnapshot(provider?: BuddyVariant): void {
  if (provider === undefined) {
    catalogModelIdsByProvider.clear()
    confirmedFreeModelsByProvider.clear()
    return
  }
  catalogModelIdsByProvider.delete(provider)
  confirmedFreeModelsByProvider.delete(provider)
}

/**
 * 只读查询最近一次从 `/v3/config` 确认的 `x0.00` 免费模型 ID 集合（小写）。
 * 每次返回新集合副本，避免外部修改污染内部缓存。
 */
export function getConfirmedCatalogFreeModels(provider: string): ReadonlySet<string> {
  const key = provider.trim().toLowerCase()
  if (key !== 'buddy' && key !== 'workbuddy') return new Set<string>()
  const cached = confirmedFreeModelsByProvider.get(key)
  return cached === undefined ? new Set<string>() : new Set<string>(cached)
}

/** 只读查询最近一次从 `/v3/config` 缓存的全部模型 ID 集合（小写）。 */
export function getCachedCatalogModels(provider: string): ReadonlySet<string> {
  const key = provider.trim().toLowerCase()
  if (key !== 'buddy' && key !== 'workbuddy') return new Set<string>()
  const cached = catalogModelIdsByProvider.get(key)
  return cached === undefined ? new Set<string>() : new Set<string>(cached)
}

/**
 * 国际版 `deepseek-v4.1-flash` ↔ `deepseek-v4.1-flash-sg` 实时目录自适应映射。
 *
 * - 国际版实时目录不含 `deepseek-v4.1-flash` 但含 `deepseek-v4.1-flash-sg` ⇒ 自动映射为 `-sg`；
 * - 国际版实时目录包含原版 `deepseek-v4.1-flash` ⇒ 原版请求直发原版；
 * - 反向对称：请求 `-sg` 且实时目录不含 `-sg` 但含原版 ⇒ 自动回落为原版；
 * - 目录尚未拉取或非目标模型时原样返回（支持可选 `workbuddy/` 前缀透传）。
 */
export function resolveIntlAdaptiveModel(model: string): string {
  const trimmed = model.trim()
  if (trimmed === '') return model
  const slashIdx = trimmed.indexOf('/')
  const hasIntlPrefix = slashIdx > 0 && trimmed.slice(0, slashIdx).toLowerCase() === 'workbuddy'
  const prefix = hasIntlPrefix ? trimmed.slice(0, slashIdx + 1) : ''
  const bare = hasIntlPrefix ? trimmed.slice(slashIdx + 1) : trimmed
  const lower = bare.toLowerCase()
  if (lower !== INTL_ADAPTIVE_FLASH_BASE && lower !== INTL_ADAPTIVE_FLASH_SG) return model

  const intlCatalog = catalogModelIdsByProvider.get('workbuddy')
  if (intlCatalog === undefined || intlCatalog.size === 0) return model

  // 若原请求模型在国际服已确认为 x0.00 免费模型，仅在目标对偶变体同为免费时才允许映射（防静默扣费）
  const intlFree = confirmedFreeModelsByProvider.get('workbuddy')
  const isFreeSwapAllowed = (fromId: string, toId: string): boolean => {
    if (intlFree === undefined || !intlFree.has(fromId)) return true
    return intlFree.has(toId)
  }

  if (lower === INTL_ADAPTIVE_FLASH_BASE) {
    if (intlCatalog.has(INTL_ADAPTIVE_FLASH_BASE)) return model
    if (intlCatalog.has(INTL_ADAPTIVE_FLASH_SG) && isFreeSwapAllowed(INTL_ADAPTIVE_FLASH_BASE, INTL_ADAPTIVE_FLASH_SG)) {
      return `${prefix}${INTL_ADAPTIVE_FLASH_SG}`
    }
    return model
  }

  if (intlCatalog.has(INTL_ADAPTIVE_FLASH_SG)) return model
  if (intlCatalog.has(INTL_ADAPTIVE_FLASH_BASE) && isFreeSwapAllowed(INTL_ADAPTIVE_FLASH_SG, INTL_ADAPTIVE_FLASH_BASE)) {
    return `${prefix}${INTL_ADAPTIVE_FLASH_BASE}`
  }
  return model
}

/**
 * 一个变体的全部差异（**单一真相源**）。
 *
 * ⚠️ 刻意**不**从 `env` 读 base —— 两个变体同时存在，
 * 而 `env` 里只有一份 `UPSTREAM_*`（历史原因，服务国内版）。
 * 若让两家都读 env，切换供应商时就会用错域名。
 * env 仅作为**国内版**的覆盖口（便于本地调试指向 mock）。
 */
interface VariantConfig {
  id: BuddyVariant
  name: string
  /** 控制面：模型目录、chat、token 刷新。 */
  chatBase: string
  /** 计费面：签到、余额。 */
  billingBase: string
  /** Web 面：任务领奖、web 事件。 */
  webBase: string
  /** 是否支持每日签到。 */
  checkin: boolean
  /** 不支持签到时给用户的原因。 */
  checkinBlockedReason?: string
  /**
   * 是否**要求首条消息必须是 `role: 'system'`**。
   *
   * ⚠️ 国际版（workbuddy.ai）有这个硬要求：首条不是 system 时返回
   * **HTTP 400 + code 11128** `"first message is not system prompt"`，
   * 而且 `displayMsg` 把它**伪装成安全策略拦截**（"blocked by security"），
   * 极易误判成账号被封。
   * 依据：`deepseek-harness-codearts/src/account-probe.ts:93-107,326-327`。
   *
   * 国内版（codebuddy.cn）**没有**这个要求（同上文件的对照表）。
   */
  requiresSystemFirst?: boolean
}

/**
 * 国内版（腾讯 CodeBuddy / WorkBuddy 中国区）。
 *
 * 2026-12 升级至官方 WorkBuddy 桌面端主入口 `https://www.workbuddy.cn`
 * （`copilot.tencent.com` 为旧备用入口，不再用于主对话与登录）。
 */
export const BUDDY_CN: VariantConfig = {
  id: 'buddy',
  name: 'Buddy（国内版）',
  chatBase: 'https://www.workbuddy.cn',
  billingBase: 'https://www.workbuddy.cn',
  webBase: 'https://www.workbuddy.cn',
  checkin: true,
}

/**
 * 国际版（WorkBuddy AI）。
 *
 * 端点来自参考项目 `src/product.ts:382-388`：
 * `id: 'workbuddy'`、`platform: 'workbuddy-ai'`、
 * `endpoint: 'https://www.workbuddy.ai'`，并明确注明
 * **「该产品没有每日签到积分接口」**（内核里只有
 * `/v2/billing/meter/get-dosage-notify`）。
 *
 * ⚠️ 故 `checkin: false` 是**如实声明**，不是遗漏 ——
 * 参考项目也因此在 Jet Hub 里不为它渲染「一键领取积分」按钮。
 */
/**
 * 若该变体要求「首条必须是 system」，则按需补一条。
 *
 * ⚠️ 只在**缺失**时补：客户端自己传了 system 就尊重它，
 * 不能覆盖用户精心写的系统提示词。
 */
function withSystemFirst(input: unknown, required: boolean): unknown {
  if (!required) return input
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return input
  const body = input as Record<string, unknown>
  const messages = body.messages
  if (!Array.isArray(messages)) return input
  const first = messages.length > 0 ? (messages[0] as Record<string, unknown> | undefined) : undefined

  const roleOf = (m: Record<string, unknown> | undefined): string =>
    m === undefined ? '' : typeof m.role === 'string' ? m.role : ''
  const hasText = (m: Record<string, unknown> | undefined): boolean => {
    if (m === undefined) return false
    const c = m.content
    if (typeof c === 'string') return c.trim().length > 0
    if (Array.isArray(c)) return c.length > 0
    return false
  }

  const firstRole = roleOf(first)
  // ⚠️ 国际版不仅要求首条是 system，还要求内容**不得为空**（空串会被上游 11128 拦截）。
  if ((firstRole === 'system' || firstRole === 'developer') && hasText(first)) {
    return input
  }

  // 首条是 system 但内容为空 ⇒ 填充默认内容
  if (firstRole === 'system' && !hasText(first)) {
    return {
      ...body,
      messages: [{ role: 'system', content: 'You are a helpful assistant.' }, ...messages.slice(1)],
    }
  }

  return {
    ...body,
    messages: [{ role: 'system', content: 'You are a helpful assistant.' }, ...messages],
  }
}

export const WORKBUDDY_INTL: VariantConfig = {
  id: 'workbuddy',
  name: 'WorkBuddy（国际版）',
  chatBase: 'https://www.workbuddy.ai',
  billingBase: 'https://www.workbuddy.ai',
  webBase: 'https://www.workbuddy.ai',
  // ⚠️ 首条必须是 system（见 VariantConfig 上该字段的说明）
  requiresSystemFirst: true,
  // 2026-12-16 起国际版签到活动已开放（每日 25 积分 + 3/7/14 天里程碑）。
  checkin: true,
}

/**
 * 解析凭据。
 *
 * ⚠️ 复用既有的 `parseAuthDocument` —— 它已经处理了三种真实形态：
 * Go 版嵌套形、扁平 camelCase、DSH snake_case，
 * 以及「`expiresAt` 秒 vs 毫秒」这个踩过的坑。
 *
 * ⚠️ 国内版与国际版的凭据**形态完全相同**，无法从字段区分 ——
 * 故不做形状判别（`matchesShape` 不声明），只接受**显式声明**或默认兜底。
 * 用 `domain` 字段辅助判断（国际版凭据的 domain 会是 `www.workbuddy.ai`）。
 */
function makeParseCredential(config: VariantConfig) {
  return function parseCredential(input: unknown): ProviderCredential {
    let first
    try {
      const candidates = parseAuthPayload(input)
      const head = candidates[0]
      if (head === undefined) throw new Error('凭据为空')
      first = parseAuthDocument(head.raw, head.source)
    } catch (error) {
      throw new ProviderError({
        provider: config.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }

    // ⚠️ 凭据里的 domain 若指向国际版，说明它是国际账号 ——
    // 此时若被解析成国内版，后续请求会打错域名（必然 401）。
    // 这里**不静默接受**，而是明确报错让用户改声明。
    if (config.id === BUDDY_CN.id && first.domain.includes('workbuddy.ai')) {
      throw new ProviderError({
        provider: config.id,
        message:
          '这份凭据的 domain 指向国际版（workbuddy.ai），不能用国内版（buddy）的端点。'
          + '请在导入时显式声明 `"provider":"workbuddy"`。',
      })
    }

    return {
      provider: config.id,
      uid: first.uid,
      accessToken: first.accessToken,
      refreshToken: first.refreshToken,
      expiresAt: first.expiresAt,
      nickname: first.nickname,
      // ⚠️ `enterpriseId` 必须存下来：续期请求要带 `X-Enterprise-Id` 头
      //（见 upstream/auth.ts 的 refreshCredential），丢了会导致企业账号续期失败。
      extras: { realm: first.realm, domain: first.domain, enterpriseId: first.enterpriseId },
    }
  }
}

/** 把上游模型条目映射成统一形状。 */
export function toProviderModels(models: OpenAiModel[]): ProviderModel[] {
  return models.map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    // ⚠️ 用上游下发的真实值；缺失才回落 0=未知。
    // **不要编造数值** —— 编造会让客户端算出错误的上下文预算。
    contextWindow: m.contextWindow ?? 0,
    maxOutput: m.maxOutput ?? 0,
    supportsImage: m.supportsImage ?? false,
    // 官方下发 x0.00 则标为免费，其余收费或未知
    isFree: m.credits === 'x0.00' || m.credits === 'x0',
    ...(m.credits ? { credits: m.credits } : {}),
    // ⚠️ `priceFactor` 是**面板与聚合排序**用的数值形倍率（与上面 `credits`
    // 的字符串形态并存：面板要展示原文、排序要比较大小）。
    // 解析不出时**不带该字段**（`undefined` = 上游没给，不等于免费）。
    ...(parseCreditsFactor(m.credits) === undefined
      ? {}
      : { priceFactor: parseCreditsFactor(m.credits) as number }),
    // 思考档位：上游列出的优先，缺字段时按内置快照回落（见 `resolveReasoning`）
    ...(m.reasoningEfforts === undefined ? {} : { reasoningEfforts: m.reasoningEfforts }),
    ...(m.defaultEffort === undefined ? {} : { defaultEffort: m.defaultEffort }),
    ...(m.canDisableThinking === undefined ? {} : { canDisableThinking: m.canDisableThinking }),
  }))
}

/** 按账号并发去重（singleflight）与 15s 刚轮换旧令牌短路复用（防腾讯 OAuth2 Rotation 吊销 12153）。 */
const BUDDY_RECENT_REFRESH_TTL_MS = 15_000
const BUDDY_MAX_RECENT_REFRESH_CACHE = 128

interface BuddyRecentRefreshEntry {
  fresh: ProviderCredential
  at: number
}

const buddyRefreshInFlight = new Map<string, Promise<ProviderCredential>>()
const buddyRecentRefreshCache = new Map<string, BuddyRecentRefreshEntry>()

// 失败可能由多个单飞等待方接收。仅在本次调用链附带版本，不写入错误正文、日志或客户端响应。
const failedRefreshVersions = new WeakMap<Error, string>()

export function buddyRefreshVersion(error: unknown): string | undefined {
  return error instanceof Error ? failedRefreshVersions.get(error) : undefined
}

type BuddySnapshot = Pick<ProviderCredential, 'accessToken' | 'refreshToken'> & { extras?: ProviderCredential['extras'] }

/** 业务结果记账前核对本次使用的凭据。null 表示凭据已经被替换。 */
export async function buddyRequestVersion(
  pool: DurableObjectStub<AccountPoolDO>, providerId: string, uid: string,
  credential: BuddySnapshot,
): Promise<string | null | undefined> {
  if (providerId !== 'buddy') return
  return pool.buddyCredentialVersion?.(uid, credential.accessToken, credential.refreshToken, credential.extras?.enterpriseId)
}

// 旧请求的扩展字段也不能写进新会话。国内版按调用快照核验，写入端在加密后再次检查。
export async function syncCredentialExtras(
  pool: DurableObjectStub<AccountPoolDO>, uid: string, cred: ProviderCredential, now: number,
  version?: string | null,
): Promise<void> {
  try {
    if (version === undefined) version = await buddyRequestVersion(pool, cred.provider, uid, cred)
    if (version === null) return
    if (pool.patchCredentialExtras) await pool.patchCredentialExtras(uid, cred.extras ?? {}, now, version)
    else await pool.putCredential(uid, cred, now)
  } catch {
    console.warn('[pool] 凭据扩展字段同步失败')
  }
}

/** 普通与聚合目录共用鉴权判断。先排除明确吊销，再决定是否允许续期重试。 */
export class BuddyCatalogError extends UpstreamError {
  get authFailure(): boolean {
    if (this.kind === 'auth_error') return true
    // 上游也可能把鉴权错误包在 HTTP 200 的业务信封里。
    if (this.httpStatus === 200) return this.code === 401 || this.code === 403 || this.code === 12153
    return this.code === 12153 && (this.httpStatus === 401 || this.httpStatus === 403)
  }
}

/** 测试辅助：清空 buddy/workbuddy 刷新并发去重表与短期缓存。 */
export function resetBuddyRefreshStateForTest(): void {
  buddyRefreshInFlight.clear()
  buddyRecentRefreshCache.clear()
}

function raceBuddyRefreshWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('刷新已取消'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error('刷新已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/** 构造一个变体的 Provider（绑定该变体的域名）。 */
export function buildBuddyProvider(config: VariantConfig, env?: Env, forRetry = false): Provider {
  /** 国内版允许被 env 覆盖（本地调试指向 mock）；国际版恒用官方域名。 */
  const bases =
    config.id === BUDDY_CN.id && env !== undefined
      ? {
          /**
           * ⚠️ **必须走 `parseString`（trim 后空串回落），不能用 `||`**
           *（2026-10-21 审查补，配置健壮性专项）。
           *
           * `||` 只挡「假值」，挡不住**纯空白**：`.env` 里写
           * `UPSTREAM_CHAT_BASE= `（只有空格）时，`'  '` 是**真值**，
           * base 就变成了 `'  '`，拼出的 URL 是 `'  /v3/config'`
           * ⇒ `fetch` 抛 `Failed to parse URL`。
           *
           * 而另外 15 处（任务/签到/余额…）都走 `resolveUpstream` → `parseString`，
           * 于是表现为「**网关 500、任务侧一切正常**」的半侧故障 —— 极难定位。
           *
           * 默认值仍用**本变体**的 `config.*Base`（不是 `DEFAULT_UPSTREAM`）：
           * 两者内容相同，但这里要的是「这个变体的域名」。
           */
          chat: parseString(env.UPSTREAM_CHAT_BASE, config.chatBase),
          billing: parseString(env.UPSTREAM_BILLING_BASE, config.billingBase),
          web: parseString(env.UPSTREAM_WEB_BASE, config.webBase),
        }
      : { chat: config.chatBase, billing: config.billingBase, web: config.webBase }

  /** 这些调用也来自管理接口、启动预热和定时任务，不能只在网关选号时检查。 */
  async function requireOpenPool() {
    if (config.id !== BUDDY_CN.id || !env?.ACCOUNT_POOL) return
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    if (await pool.buddyPausedUntil?.()) {
      throw new Error('国内版会话吊销保护已生效，暂停请求，请稍后再试。')
    }
    return pool
  }

  async function listModels(credential: ProviderCredential, signal?: AbortSignal, storageUid = credential.uid): Promise<ProviderModel[]> {
    const pool = await requireOpenPool()
    let headers: Record<string, string>
    if (config.id === BUDDY_CN.id) {
      headers = catalogHeaders({
        uid: credential.uid,
        accessToken: credential.accessToken,
        realm: 'cn',
        enterpriseId: credential.extras['enterpriseId'] ?? '',
      })
    } else {
      const machineId = await deriveDeviceId(credential.uid, 'machine')
      const sessionId = await deriveDeviceId(credential.uid, 'session')
      headers = cliChatHeaders({
        uid: credential.uid,
        machineId,
        sessionId,
        accessToken: credential.accessToken,
        conversationRequestId: crypto.randomUUID().replaceAll('-', ''),
        // ⚠️ **必须传变体**：国际版与国内版要求不同的渠道指纹，
        // 用错会回 `11128 unapproved channel`（伪装成「安全策略拦截」）。
        variant: config.id,
      })
    }

    const catalogStartedAt = Date.now()
    const res = await callUpstream({
      url: `${bases.chat}/v3/config`,
      method: 'GET',
      headers,
      signal,
      timeoutMs: 20_000,
    })
    if (!res.ok) {
      // 只把业务码与同层消息交给终态判据。data 中的历史错误既不参与判断，也不回显。
      const { kind, code } = classify(res.httpStatus, res.raw)
      const msg = res.envelope?.msg ?? ''
      throw new BuddyCatalogError({
        kind, code, httpStatus: res.httpStatus,
        message: `模型目录拉取失败：http=${res.httpStatus}${code === undefined ? '' : ` code=${code}`}${msg ? `（${msg.slice(0, 200)}）` : ''}`,
        detail: code === undefined ? '' : JSON.stringify({ code, msg }), raw: res.raw,
      })
    }
    // 部分目录只有 data.models，没有 code，仍沿用原来的解析方式。
    const models = toProviderModels(extractModels(res.envelope ?? JSON.parse(res.raw)))
    if (models.length > 0) {
      updateCatalogSnapshot(config.id, models)
      if (pool) {
        const version = await buddyRequestVersion(pool, config.id, storageUid, credential)
        if (version !== null) await pool.noteBuddyRefreshSuccess?.(storageUid, Date.now(), version, catalogStartedAt)
      }
    }
    return models
  }

  /** 「发出请求 → 收到响应头」的预算。超时即中止并交给网关换号（见 `chat()` 的说明）。 */
const FIRST_FRAME_TIMEOUT_MS = 120_000

  async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
    // 复用网关的请求体准备逻辑（4 处必改 + 工具配对清理）
    let body: string
    try {
      // ⚠️ 国际版**要求首条消息是 `role: 'system'`**，否则返回
      // HTTP 400 + code 11128 `"first message is not system prompt"`，
      // 且被 `displayMsg` 伪装成「安全策略拦截」，极易误判成账号被封。
      // 依据：`deepseek-harness-codearts/src/account-probe.ts:93-107,326-327`。
      //
      // 用户不会知道这个要求，故在这里**自动补一条**。必须在
      // `prepareChatBody` **之前**改（它返回的是已序列化的字符串）。
      // 已有 system 首条则原样保留，不覆盖用户自己的系统提示词。
      let input = withSystemFirst(request.body, config.requiresSystemFirst === true)
      if (
        config.id === WORKBUDDY_INTL.id &&
        input !== null &&
        typeof input === 'object' &&
        !Array.isArray(input)
      ) {
        const record = input as Record<string, unknown>
        if (typeof record.model === 'string' && record.model.trim() !== '') {
          const adapted = resolveIntlAdaptiveModel(record.model)
          if (adapted !== record.model) {
            input = { ...record, model: adapted }
          }
        }
      }
      body = sanitizeChatBody(prepareChatBody(input).body)
    } catch (error) {
      throw new ProviderError({
        provider: config.id,
        message: error instanceof Error ? error.message : String(error),
      })
    }

    // 与 listModels() (/v3/config) 同源派生设备 ID，消除同号双设备指纹分裂
    const machineId = await deriveDeviceId(credential.uid, 'machine')
    const sessionId = await deriveDeviceId(credential.uid, 'session')

    /**
     * 🔴 **首帧超时**（2026-10-21 审查补，M3 指出：buddy.chat 此前**完全没有**超时）。
     *
     * 原来直接把 `request.signal` 交给 `fetch` —— 而那个信号只在**客户端断开**时触发。
     * 于是上游「接了连接但永不回响应头」时（黑洞 / 半开连接 / 网关卡死），
     * 这条请求会**无限挂起**：客户端等不到任何字节，网关也不会换号。
     *
     * ## 为什么计时器必须「首帧到了就撤掉」
     * qoder 踩过同一个坑（见其 `chat()` 注释）：`AbortSignal.timeout()` 直接挂在
     * `fetch` 上时，它**同样管着响应体** ⇒ 任何超过阈值的回答都会被**拦腰截断**。
     * 故这里用 `AbortController` + `setTimeout`，并在 `finally` 里 `clearTimeout`。
     *
     * ## 只覆盖「到响应头」这一段
     * buddy 的首帧错误由网关的 `peekStreamForError` 识别，这里不必再窥探；
     * 拿到 `Response` 即撤计时器，后续流只受客户端取消约束。
     */
    const controller = new AbortController()
    const onClientAbort = (): void => controller.abort(request.signal.reason)
    if (request.signal.aborted) controller.abort(request.signal.reason)
    else request.signal.addEventListener('abort', onClientAbort, { once: true })
    const timer = setTimeout(() => {
      const timeout = new Error(`buddy first frame timeout after ${FIRST_FRAME_TIMEOUT_MS}ms`)
      timeout.name = 'TimeoutError'
      controller.abort(timeout)
    }, FIRST_FRAME_TIMEOUT_MS)
    let gotResponse = false
    try {
      const response = await fetch(`${bases.chat}/v2/chat/completions`, {
      method: 'POST',
      // ⚠️ **chat 用参考实现口径的头**（11 个），不是 Go 侧那套。
      //
      // 实测对比：用户「在 DSH 用参考插件几乎没失败过」，而我们一直回 11128。
      // 逐行对比后确认两套头差异很大（见 `referenceChatHeaders` 的对照表）——
      // 我们多发了一批 Go 侧口径的头（Origin/Referer/X-Machine-ID/
      // X-Conversation-Request-ID…），**在国际版端点上不被认可**。
      //
      // 唯一保留的额外头是 `Authorization`（参考实现也发）。
      // ⚠️ 国际服要求会话头族；`conversation` 由网关在重试循环外算好传进来。
      // 缺失时回落为「现生成」——能用但画像不理想，故不算错误路径。
      headers: referenceChatHeaders({
        uid: credential.uid,
        accessToken: credential.accessToken,
        variant: config.id,
        machineId,
        sessionId,
        ...(request.sessionTrace === undefined ? {} : { sessionTrace: request.sessionTrace }),
        ...(request.conversation === undefined
          ? {}
          : {
              conversationId: request.conversation.conversationId,
              turnRequestId: request.conversation.turnRequestId,
            }),
      }),
      body,
      signal: controller.signal,
      })
      gotResponse = true
      return response
    } finally {
      // 计时器只管到「拿到响应头」；拿到就撤，否则会掐断正在进行的流。
      clearTimeout(timer)
      // 失败路径摘掉客户端取消监听；成功路径**保留**（客户端中途取消仍要能掐断上游）。
      if (!gotResponse) request.signal.removeEventListener('abort', onClientAbort)
    }
  }

  async function balance(credential: ProviderCredential, signal?: AbortSignal): Promise<ProviderBalance> {
    await requireOpenPool()
    // ⚠️ `fetchBalance` 内部按 `env` 决定域，国际版需临时覆盖。
    const effectiveEnv =
      config.id === BUDDY_CN.id
        ? (env as Env)
        : ({ ...(env ?? {}), UPSTREAM_BILLING_BASE: bases.billing } as Env)
    const b = await fetchBalance(
      {
        uid: credential.uid,
        accessToken: credential.accessToken,
        realm: config.id === BUDDY_CN.id ? 'cn' : 'global',
      },
      effectiveEnv,
      Date.now(),
      signal,
    )
    return {
      total: b.total,
      expiring: b.expiring,
      earliestExpiry: b.earliestExpiry,
      // ⚠️ 包结构里没有「包名」，额度字段是 cycleRemain/totalRemain。
      // 如实映射，不编造包名。
      packages: b.packages.map((p, i) => ({
        name: `包 ${i + 1}`,
        amount: p.cycleRemain,
        expiry: p.expiresAt,
      })),
    }
  }

  /**
   * 每日签到（国内版与国际版均支持；国际版 2026-12-16 起活动已开放）。
   *
   * 幂等由上游业务码保证（已签到返回 `10001`/`1001`，映射为 `alreadyDone`）——
   * 故重复点击是安全的。
   */
  async function checkin(credential: ProviderCredential): Promise<CheckinResult> {
    await requireOpenPool()
    const realm = config.id === BUDDY_CN.id ? 'cn' : 'global'
    const effectiveEnv =
      config.id === BUDDY_CN.id
        ? (env as Env)
        : ({ ...(env ?? {}), UPSTREAM_BILLING_BASE: bases.billing } as Env)
    const r = await dailyCheckin(
      { uid: credential.uid, accessToken: credential.accessToken, realm },
      effectiveEnv,
    )
    return {
      alreadyDone: r.alreadyDone,
      gained: r.credit,
      detail: r.alreadyDone ? '今日已签到（幂等命中）' : `签到成功，获得 ${r.credit}`,
    }
  }

  /**
   * 续期凭据。
   *
   * ⚠️ 国内版与国际版的**续期域不同**：
   * - 国内版 → `www.codebuddy.cn`
   * - 国际版 → `www.workbuddy.ai`
   *（见 upstream/auth.ts 的 `origin` 判定，按 `realm` 选）。
   */
  async function refresh(credential: ProviderCredential, signal?: AbortSignal, storageUid = credential.uid, storageRealm?: string): Promise<ProviderCredential> {
    // 变体权威域优先，避免 buddy 错发 global Origin 或 workbuddy 空 realm 错发 cn Origin
    const realm: 'cn' | 'global' =
      config.id === WORKBUDDY_INTL.id ? 'global' : 'cn'
    // 国内版历史导入会把 workbuddy: 前缀保留在存储键中。单飞、缓存和账号写入
    // 都按实际记录隔离，只有上游请求和 JWT 主体比较使用裸 UID。
    const upstreamUid = realm === 'cn' ? normalizeBuddyUid(credential.uid) : credential.uid.replace(/^workbuddy:/, '')
    if (realm === 'cn' && normalizeBuddyUid(storageUid) !== upstreamUid) {
      throw new Error('账号与凭据归属不一致，取消续期。')
    }
    const cacheKey = refreshSnapshotKey(config.id, storageUid, credential, storageRealm)
    const now = Date.now()

    for (const [k, entry] of buddyRecentRefreshCache) {
      if (now - entry.at > BUDDY_RECENT_REFRESH_TTL_MS) {
        buddyRecentRefreshCache.delete(k)
      }
    }

    const recent = buddyRecentRefreshCache.get(cacheKey)
    if (recent) return cloneCredForCaller(recent.fresh)

    let shared = buddyRefreshInFlight.get(cacheKey)
    if (shared === undefined) {
      const { accessToken, refreshToken } = credential
      const enterpriseId = credential.extras?.enterpriseId ?? ''
      // 门禁放在合并后的实际网络调用内。手动、定时和鉴权失败触发的续期共用这条路径。
      shared = (async () => {
        const pool = await requireOpenPool()
        const version = await pool?.buddyCredentialVersion?.(storageUid, accessToken, refreshToken, enterpriseId)
        if (version === null) throw new Error('账号凭据已更换或移除，取消旧版本续期。')
        try {
          const refreshStartedAt = Date.now()
          const renewed = await refreshCredential({
            chatBase: bases.chat,
            realm,
            refreshToken,
            accessToken,
            uid: upstreamUid,
            enterpriseId,
          })
          // 重试链以最终业务结果为准。中间续期成功不能冲掉上一账号的吊销记录。
          if (!forRetry) await pool?.noteBuddyRefreshSuccess?.(storageUid, Date.now(), version, refreshStartedAt).catch(() => {
            console.warn('[buddy] 续期成功，但未能更新本账号的吊销记录')
          })
          return { ...renewed, version }
        } catch (error) {
          if (version && error instanceof Error) failedRefreshVersions.set(error, version)
          if (pool && error instanceof RefreshIdentityMismatchError) {
            await pool.markNeedsRelogin(storageUid, error.message, Date.now(), {
              nonRenewable: true, refreshIdentityMismatch: true, version,
            })
          } else if (pool && confirmedBuddyFailure(error)) {
            await pool.noteBuddyRevocation(storageUid, Date.now(), revokedReason, version)
          }
          throw error
        }
      })()
        .then((r) => {
          const prevDomain = credential.extras['domain'] ?? ''
          const fresh: ProviderCredential = {
            ...credential,
            ...(r.version ? { refreshOfVersion: r.version } : {}),
            accessToken: r.accessToken,
            // ⚠️ 上游可能不返回新 refreshToken —— 此时保留旧的，避免下次续期因空串失败。
            refreshToken: r.refreshToken === '' ? refreshToken : r.refreshToken,
            expiresAt: r.expiresAt,
            // ⚠️ 续期响应缺 domain 时保留原有 domain，绝不把 www.workbuddy.ai 清空（防误迁移成国内版）。
            extras: {
              ...credential.extras,
              realm,
              domain: r.domain !== '' ? r.domain : prevDomain,
            },
          }
          buddyRecentRefreshCache.delete(cacheKey)
          if (buddyRecentRefreshCache.size >= BUDDY_MAX_RECENT_REFRESH_CACHE) {
            const oldestKey = buddyRecentRefreshCache.keys().next().value
            if (oldestKey !== undefined) buddyRecentRefreshCache.delete(oldestKey)
          }
          buddyRecentRefreshCache.set(cacheKey, {
            fresh,
            at: Date.now(),
          })
          buddyRefreshInFlight.delete(cacheKey)
          return fresh
        })
        .catch((err) => {
          buddyRefreshInFlight.delete(cacheKey)
          throw err
        })
      buddyRefreshInFlight.set(cacheKey, shared)
    }

    return cloneCredForCaller(await raceBuddyRefreshWithSignal(shared, signal))
  }

  const provider: Provider = {
    id: config.id,
    name: config.name,
    capabilities: {
      login: true,
      listModels: true,
      chat: true,
      balance: true,
      checkin: config.checkin,
      ...(config.checkinBlockedReason === undefined
        ? {}
        : { checkinBlockedReason: config.checkinBlockedReason }),
    },
    /**
     * 对象判别式。
     *
     * ⚠️ 国内版（buddy）**不声明** —— 它是默认供应商，自动识别时永远参与，
     * 且形态最宽松，作为兜底最合适（声明了反而会把它自己排除掉）。
     *
     * ⚠️ 国际版（workbuddy）**必须声明** —— 否则对象形态下它不参与自动识别，
     * 国际版凭据会被 buddy 收下并**在 parseCredential 里被拒**
     *（buddy 明确拒绝 domain 含 workbuddy.ai 的凭据），
     * 于是最终报「没有任何供应商能解析这份凭据」——
     * 实测本地 WORKBUDDY_ACCOUNT 凭据就卡在这里。
     *
     * 判据：`domain` 或 `enterprise_id` 指向 workbuddy.ai，
     * 或显式带 `platform: 'workbuddy-ai'`。
     */
    ...(config.id === WORKBUDDY_INTL.id
      ? {
          matchesShape(input: Record<string, unknown>) {
            const auth = input['auth'] as Record<string, unknown> | undefined
            const domain = typeof input['domain'] === 'string'
              ? input['domain']
              : typeof auth?.['domain'] === 'string'
                ? auth['domain']
                : ''
            if (domain.includes('workbuddy.ai')) return true

            const realm = typeof input['realm'] === 'string'
              ? input['realm']
              : typeof auth?.['realm'] === 'string'
                ? auth['realm']
                : ''
            if (realm === 'global') return true

            const platform = typeof input['platform'] === 'string'
              ? input['platform']
              : typeof auth?.['platform'] === 'string'
                ? auth['platform']
                : ''
            return platform === 'workbuddy-ai'
          },
        }
      : {}),
    parseCredential: makeParseCredential(config),
    listModels,
    chat,
    balance,
    // 2026-12-16 起国际版签到活动也已开放（每日 25 积分 + 3/7/14 天里程碑），
    // 国内版与国际版都挂上 checkin。
    ...(config.checkin ? { checkin } : {}),
    refresh,
  }

  return provider
}

/** 国内版 Provider（默认供应商）。 */
export const buddyProvider: Provider = buildBuddyProvider(BUDDY_CN)

/** 国际版 Provider。 */
export const workbuddyProvider: Provider = buildBuddyProvider(WORKBUDDY_INTL)

/**
 * 绑定 `env`（国内版允许用 env 覆盖域名，便于本地调试）。
 *
 * ## 为什么只有国内版需要这一步
 *
 * `Provider` 接口的方法签名里**没有 `env`** —— 绝大多数纯 HTTP 供应商不需要它。
 * 但国内版的上游 base 历史上来自 `env`（支持换域）。
 * 国际版恒用官方域名，故无需绑定。
 */
export function bindBuddy(env: Env, options?: { forRetry?: boolean }): Provider {
  return buildBuddyProvider(BUDDY_CN, env, options?.forRetry)
}

/**
 * 把存储里旧的 `provider: 'workbuddy'`（当时指国内版）迁到 `'buddy'`。
 *
 * ## ⚠️ 为什么必须迁移（否则是静默的数据错误）
 *
 * 本项目早期只有国内版，且它当时的 id 就是 `workbuddy`。
 * 接入国际版后 `workbuddy` 的含义**变成了国际版** ——
 * 若不迁移，既有的国内账号会被当成国际账号，
 * 于是拿国内凭据去打 `www.workbuddy.ai`，**必然 401**。
 *
 * 且这个错误**很难归因**：用户看到的是「凭据失效」，
 * 而真实原因是 id 语义变了。
 *
 * 判据：`provider === 'workbuddy'` **且**凭据的 `domain` 不含 `workbuddy.ai`
 * ⇒ 它是迁移前存的国内账号。
 */
export function migrateBuddyProviderId(state: { provider?: string }, credentialDomain?: string): 'buddy' | undefined {
  if (state.provider !== 'workbuddy') return undefined
  // domain 明确是国际版 → 确实是国际账号，不动
  if (credentialDomain !== undefined && credentialDomain.includes('workbuddy.ai')) return undefined
  return 'buddy'
}

const revokedReason = '上游明确吊销了国内版会话（12153），请重新登录。'

export function confirmedBuddyFailure(error: unknown): boolean {
  return error instanceof UpstreamError && isConfirmedBuddyRevocation(error.code, error)
}

/** 单号终态和多号熔断共用入口。续期已记过的只读状态，直接业务错误按本次所用凭据核对。 */
export async function recordRevokedCredential(
  pool: DurableObjectStub<AccountPoolDO>,
  providerId: string,
  uid: string,
  error: unknown,
  credential?: BuddySnapshot,
): Promise<{ active: boolean; until: number; retryAfterSec: number } | undefined> {
  const now = Date.now()
  const reason = error instanceof Error ? error.message : String(error)
  if (providerId === 'buddy') {
    const refreshVersion = buddyRefreshVersion(error)
    const version = refreshVersion ?? (credential && await buddyRequestVersion(pool, providerId, uid, credential))
    if (version !== null) {
      if (confirmedBuddyFailure(error)) {
        // 绑定版续期在单飞内部已经原子提交。余额、媒体等直接业务失败则在这里提交。
        if (!refreshVersion) return pool.noteSessionDeadRevoked('buddy', uid, now, revokedReason, version)
      } else {
        await pool.markNeedsRelogin(uid, reason, now, { nonRenewable: true, refreshRevoked: true, version })
      }
    }
    return pool.sessionDeadCircuitStatus?.(providerId, now)
  }
  // 其他渠道保留原先的计数和标记顺序。
  const gate = await pool.noteSessionDeadRevoked?.(providerId, uid, now).catch(() => {
    console.warn('[session-dead-circuit] 无法记录会话吊销，将继续隔离已吊销的账号')
    return undefined
  })
  await pool.markNeedsRelogin(uid, reason, now, { nonRenewable: true, refreshRevoked: true })
  return gate
}
