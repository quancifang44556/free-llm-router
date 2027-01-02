/**
 * Worker 入口：路由 + 鉴权 + Cron 扇出。
 *
 * ## 职责边界（重要）
 *
 * 这里**只做三件事**：
 * 1. 路由与鉴权；
 * 2. 把状态操作**转发**给 DO（账号池 / 任务执行器）；
 * 3. Cron 触发时**只负责扇出**（唤起各账号的 TaskRunner DO），**不做实际任务工作**。
 *
 * ⚠️ 第 3 条是硬纪律：Free 计划 Cron 只有 **10ms CPU**
 * （AGENTS.md §8.2.1），在这里做任何实际工作都会超限。
 *
 * ## 为什么上游请求不放在 DO 里
 *
 * DO 的每次调用都消耗 10ms CPU 预算。把上游 fetch 放进 DO 会把
 * 「I/O 等待」与「状态修改」耦合，破坏「一次调用 = 一步」的纪律。
 * 故：**Worker 发起上游请求，DO 只管状态**。
 */

import { TaskRunnerDO, type RunContext, type TaskStep } from './taskrunner/TaskRunnerDO.js'
import { classify, UpstreamError } from './upstream/client.js'
import { diagnoseAccount, extractPaidStatusFromSummary, healthy } from './pool/state.js'
import { AccountPoolDO, type PersistedCorsConfig } from './pool/AccountPoolDO.js'
import { validBuddyUid, type LoginWarning } from './pool/buddy-guard.js'
import { shouldSkipScheduledRun } from './taskrunner/dedup.js'
import {
  decideCnTaskDispatch,
  isCnDailyScheduleHour,
  isIntlDailyScheduleHour,
} from './taskrunner/jitter.js'
import { planByName, type PlanName } from './taskrunner/plans.js'
import { cstDay } from './upstream/travel.js'
import {
  clearDeviceToken,
  configureDeviceTokenEnv,
  getDeviceTokenStatus,
  normalizeBuddyUid,
  pushDeviceToken,
  triggerDeviceTokenRefresh,
} from './upstream/device-token.js'
import {
  getPersonaBrokerStatus,
  savePersonaBrokerConfig,
  triggerPersonaBrokerRefresh,
  type PersonaBrokerConfigPatch,
} from './gateway/persona-broker.js'
import {
  KEEPALIVE_MAX_PER_RUN,
  KEEPALIVE_SITE_TURN_GAP_MS,
  KEEPALIVE_STAGGER_MAX_MS,
  KEEPALIVE_STAGGER_MIN_MS,
  URGENT_REFRESH_GAP_MS,
  normalizeCorsOrigin,
  parseCorsOrigins,
  parseEnabled,
  resolveAutoContinuation,
  resolveCorsOrigins,
  resolveDeviceTokenMaxAgeSeconds,
  resolveUpstream,
  type Env,
} from './env.js'
import { cliChatHeaders } from './upstream/headers.js'
import { isValidUid, LOGIN_STATE_TTL_MS, pollLogin, startLogin } from './upstream/auth.js'

/**
 * raccoon 扫码登录会话的存活时长。
 *
 * ⚠️ 与其它家不同：raccoon 的二维码**没有服务端下发的有效期**，
 * 是我们自己定的窗口。10 分钟足够「掏出手机 → 扫码 → 在微信里确认」，
 * 又不会让一个废弃会话长期占着存储。
 */
const RACCOON_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
/**
 * loomy 微信扫码登录会话的存活时长。
 *
 * ⚠️ 与 raccoon 同量级（10 分钟）：微信二维码本身的有效期也在这个尺度，
 * 更长只会让用户拿到一个已经失效的二维码去扫。
 */
const LOOMY_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
/**
 * cline 设备码登录的节流下限（毫秒）。
 *
 * ⚠️ 与 `src/providers/cline.ts` 的 `CLINE_DEVICE_MIN_INTERVAL_MS` 同值。
 * 这里单独写一份是为了避免顶层静态 import 整个 cline 模块（它是**懒加载**的：
 * 该模块带着余额 / 目录 / 续期等一大坨代码，只有真要登录时才需要）。
 * 若两处取值分叉，`intervalMs` 缺失时的兜底会与上游要求不一致。
 */
const CLINE_DEVICE_MIN_INTERVAL_MS = 1_000

/**
 * cline 登录会话在设备码到期后**多留的宽限**（毫秒）。
 *
 * ⚠️ **不能省**：`readLoginSession` 在 `expires_at <= now` 时会直接删掉会话
 * （`src/store/db.ts:128-134`），于是轮询只会拿到通用的「会话不存在或已过期」
 * —— 那条响应**没有 `status`**，面板会当成「继续等」而不是终态，
 * 用户要空等到面板自己的 100 次超时（约 5 分钟）才知道失败。
 *
 * 留出这个窗口后，`/admin/providers/login/poll` 的 cline 分支才有机会走到
 * `now > deadline` 那条判断并回 `status: 'failed'`，让面板**立刻**停下来。
 * ⚠️ 两处 `saveLoginSession`（发起时、每轮 pending 写回时）**必须用同一个值**
 * —— 否则第一轮写回就把宽限抹掉了，等于没加。
 */
const CLINE_LOGIN_SESSION_GRACE_MS = 60_000
import type { AccountState } from './pool/state.js'
import type { Provider, ProviderModel } from './providers/types.js'
import {
  isRefreshRevokedError,
  isRefreshUnsureError,
  refreshWithSingleflight,
  type LoginCredential,
} from './upstream/auth.js'
import { normalizeBalanceUnit, resolveEffectiveCredits, round6 } from './pool/expiry.js'
import { shouldRefreshRaccoonCredential } from './providers/raccoon.js'

/** 判定刷新失败是否属于终态需重登（覆盖 Buddy/WorkBuddy/Raccoon 的 refresh_revoked 与 CodeArts）。 */
function shouldMarkNeedsReloginForRefresh(providerId: string, error: unknown): boolean {
  if (isRefreshRevokedError(error)) return true
  return providerId === 'codearts' && isCodeArtsNeedsReloginError(error)
}

async function checkinCredentialVersion(
  pool: DurableObjectStub<AccountPoolDO>, providerId: string, uid: string, credential: ProviderCredential,
) {
  const version = await buddyRequestVersion(pool, providerId, uid, credential)
  if (version === null) throw new Error('凭据已更换，停止本次签到。')
  return version
}

/** 判断签到调用失败是否属于可自动续期重签的鉴权错误（同时兼容 UpstreamError 与 ProviderError 及 200003/200009；排除安全风控拒签）。 */
function isCheckinAuthFailure(err: unknown): boolean {
  if (isCheckinSecurityBlockedError(err)) return false
  if (err instanceof ProviderError) {
    if (err.httpStatus === 401 || err.httpStatus === 403) return true
    return /auth_error|unauthor|200003|200009|登录态已失效|凭证已失效|\b401\b/i.test(err.message)
  }
  if (err instanceof UpstreamError) {
    if (err.httpStatus === 401 || err.httpStatus === 403 || err.kind === 'auth_error') return true
    return /auth_error|unauthor|200003|200009|登录态已失效|凭证已失效|\b401\b/i.test(err.message)
  }
  return false
}
import { parseAuthDocument, parseAuthPayload } from './upstream/import.js'
import { anthropicErrorJson, handleMessages, handleMessagesCountTokens } from './gateway/messages.js'
import { handleResponses } from './gateway/responses.js'
import {
  handleChatCompletions,
  type GatewayResult,
  isAutoContinuationEnabled,
  loadAggregateOverview,
  readUnifiedModelsConfig,
  refineModelScoped,
  resetAutoContinuationCache,
  resetMaxRotateCache,
  resetUnifiedModelsConfigCache,
  setAutoContinuationOverride,
  setUnifiedModelsConfigCache,
} from './gateway/server.js'
import {
  resetGatewayMiddlewareConfigCache,
  setGatewayMiddlewareConfigCache,
} from './gateway/hook-pipeline.js'
import {
  BUILTIN_SWAP_WHITELIST_PAIRS,
  clearLocalSwapStats,
  emptySwapStats,
  getLocalSwapStats,
  mergeSwapStats,
} from './gateway/middleware.js'
import {
  buildUnifiedModelEntries,
  isSubkeyModelAllowedWithUnified,
} from './gateway/unified-models.js'
import { resolveNextFallbackModel, splitModelPrefix } from './gateway/model-fallback.js'
import { handleMcp } from './gateway/mcp.js'
import { WEB_TOOL_MODELS } from './gateway/web-tools.js'
import {
  checkMediaSubkeyModel,
  handleAudioSpeech,
  handleAudioTranscriptions,
  handleFetch,
  handleImageEdits,
  handleImageGenerations,
  handleSearch,
  handleSearchFetch,
  handleThreeDGenerations,
  handleThreeDJobGet,
  handleThreeDTasks,
  handleVideoGenerations,
  handleVideoGetById,
  handleVideoTasks,
  isAllowedMediaProxyUrl,
} from './gateway/media-router.js'
import { resetSafetyConfigCache, resolveSafetyFor } from './gateway/safety.js'
import {
  emptyApiKeyUsage,
  generateApiKey,
  hashApiKey,
  isWindowExpired,
  keyPrefix,
  modelAllowed,
  type ApiKeyRecord,
  normalizeApiKeyLimits,
  resetUsageWindow,
  toApiKeyView,
} from './store/apikeys.js'
import {
  authenticate,
  clientIpOf,
  constantTimeEqual,
  isDataPlaneAuthPath,
  registerSubkeyUsage,
  resolveRequestApiKey,
} from './gateway/authz.js'
import { authBlocked, noteAuthFailure, noteAuthSuccess } from './gateway/inbound-limit.js'
import { BodyTooLargeError, MAX_IMPORT_BYTES, MAX_REQUEST_BYTES, readJsonCapped, readTextCapped } from './gateway/body.js'
import { checkinActivity, fetchBalance, isCheckinSecurityBlockedError } from './upstream/checkin.js'
import { claimCompensation, fetchCompensationStatus } from './upstream/compensation.js'
import {
  CampaignError,
  claimAccountCampaignTasks,
  fetchCampaignSnapshot,
  isCampaignEligible,
  resolveCampaignSpec,
} from './upstream/campaign.js'
import { listTasks } from './upstream/tasks.js'
import {
  getCnDeepseekPricingPeriod,
  getWorkbuddyFreeWindowHint,
  isCnDeepseekModel,
  listModels,
} from './gateway/models.js'
/** 进程内供应商模型目录短 TTL 缓存（避免频刷 `/v1/models` 触发国际服 `/v3/config` 429）。 */
const PROVIDER_CATALOG_TTL_MS = 60_000
/** 上游瞬时 429/5xx 时允许兜底返回的最长旧快照窗口（避免整组模型突然从目录消失）。 */
const PROVIDER_CATALOG_STALE_MAX_MS = 10 * 60_000

interface CachedProviderCatalog {
  models: ProviderModel[]
  fetchedAt: number
}

const providerCatalogCache = new Map<string, CachedProviderCatalog>()
const providerCatalogInflight = new Map<string, Promise<ProviderModel[]>>()

/** 测试辅助：清空进程内模型目录缓存与并发去重表，避免跨用例串台。 */
export function resetProviderCatalogCacheForTest(): void {
  providerCatalogCache.clear()
  providerCatalogInflight.clear()
}

interface CatalogCandidate {
  pool: DurableObjectStub<AccountPoolDO>
  uid: string
  healthy: boolean
  /** 账号所在分片（参与缓存 key，避免 cn/global 同 uid 串缓存）。 */
  realm?: string
}

/**
 * 统一拉取某供应商的模型目录：
 * - 按候选账号集合（+ `buddy` 的 `UPSTREAM_CHAT_BASE`）隔离短 TTL（60s）缓存，避免不同测试夹具串台；
 * - 并发调用通过 singleflight 合并为 1 次上游请求；
 * - 健康账号优先，失败自动顺延尝试下一个可用账号（避免第 1 个账号撞 429 拖垮整家目录）；
 * - 全部失败且非 `forceRefresh` 时，若存在 10 分钟内旧快照则降级返回，防止整组模型突然消失。
 */
async function fetchProviderModelsWithFallback(input: {
  env: Env
  providerId: string
  candidates: readonly CatalogCandidate[]
  forceRefresh: boolean
}): Promise<ProviderModel[]> {
  const { env, providerId, candidates, forceRefresh } = input
  if (candidates.length === 0) return []

  const uidKey = candidates.map((c) => `${c.realm ?? ''}:${c.uid}`).sort().join(',')
  const baseKey = providerId === DEFAULT_PROVIDER ? `${env.UPSTREAM_CHAT_BASE ?? ''}|` : ''
  const cacheKey = `${providerId}|${baseKey}${uidKey}`
  const now = Date.now()
  const cached = providerCatalogCache.get(cacheKey)

  if (!forceRefresh && cached !== undefined && now - cached.fetchedAt < PROVIDER_CATALOG_TTL_MS) {
    return cached.models
  }

  if (!forceRefresh) {
    const inflight = providerCatalogInflight.get(cacheKey)
    if (inflight !== undefined) return inflight
  }

  const ordered = [
    ...candidates.filter((c) => c.healthy),
    ...candidates.filter((c) => !c.healthy),
  ]
  const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : findProvider(providerId)
  if (bound === undefined) {
    throw new Error(`未知供应商「${providerId}」`)
  }

  const run = (async (): Promise<ProviderModel[]> => {
    let lastError: unknown
    for (const cand of ordered) {
      try {
        const credential = (await cand.pool.getCredential(cand.uid)) as ProviderCredential | undefined
        if (credential === undefined) continue
        const got = await withRefreshRetry(env, cand.pool, providerId, cand.uid, cand.realm, credential, (c) =>
          bound.listModels(c, AbortSignal.timeout(20_000), cand.uid),
        )
        const models = got.value
        // 防止较早发起的普通请求晚于 forceRefresh 完成、把更新的结果覆盖回旧值
        const prev = providerCatalogCache.get(cacheKey)
        const stamp = Date.now()
        if (prev === undefined || stamp >= prev.fetchedAt) {
          providerCatalogCache.set(cacheKey, { models, fetchedAt: stamp })
          if (providerCatalogCache.size > 64) {
            // 简单容量上限：淘汰最旧条目，避免长跑进程因账号增删无限增长
            const oldest = providerCatalogCache.keys().next().value
            if (oldest !== undefined) providerCatalogCache.delete(oldest)
          }
        }
        return models
      } catch (error) {
        lastError = error
        if (providerId === DEFAULT_PROVIDER && await cand.pool.buddyPausedUntil?.()) break
      }
    }

    // 全部候选均失败：非强制刷新时，允许用 10 分钟内的有效旧快照兜底，避免整组模型闪断消失
    if (!forceRefresh && cached !== undefined && Date.now() - cached.fetchedAt < PROVIDER_CATALOG_STALE_MAX_MS) {
      console.warn(
        `[catalog] ${providerId} 拉取失败，暂用 ${Math.round((Date.now() - cached.fetchedAt) / 1000)}s 前缓存兜底：`,
        lastError instanceof Error ? lastError.message : String(lastError),
      )
      return cached.models
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? '模型目录拉取失败'))
  })()

  if (!forceRefresh) {
    providerCatalogInflight.set(cacheKey, run)
  }
  try {
    return await run
  } finally {
    if (providerCatalogInflight.get(cacheKey) === run) {
      providerCatalogInflight.delete(cacheKey)
    }
  }
}

import {
  applyCorsHeaders,
  CORS_DEFAULT_MAX_AGE,
  handleCorsPreflight,
  isDataPlaneCorsPath,
  jsonError,
} from './gateway/http.js'
import { APP_VERSION } from './version.js'
import {
  applySelfUpdate,
  checkSelfUpdate,
  getSelfUpdateStatus,
  rollbackSelfUpdate,
  saveSelfUpdateConfig,
} from './gateway/self-update.js'
import {
  bindBuddy, BuddyCatalogError, buddyRefreshVersion, buddyRequestVersion, syncCredentialExtras, confirmedBuddyFailure, recordRevokedCredential, WORKBUDDY_INTL,
} from './providers/buddy.js'
import {
  DEFAULT_PROVIDER,
  findProvider,
  getBuiltinModels,
  parseCredentialAnywhere,
  providerCatalog,
  providerIds,
  PROVIDERS,
} from './providers/index.js'
import { snapshotCredentialExtras, splitModelName, ProviderError, type ProviderCredential } from './providers/types.js'
import {
  AGGREGATE_AUTO,
  AGGREGATE_PROVIDER_ID,
  applyCustomAggregateGroups,
  buildVirtualModels,
  type CustomAggregateGroup,
  type ProviderCatalog,
} from './gateway/aggregate.js'
import { aggregateAliasForBareModel } from './providers/canonical-models.js'
import {
  buildCodeArtsCallbackUrl,
  buildCodeArtsLoginUrl,
  codeArtsTicketCredentialToProvider,
  CODEARTS_LOGIN_CALLBACK_PATH,
  CODEARTS_LOGIN_STATE_TTL_MS,
  fetchCodeArtsTicket,
  generateCodeArtsLoginState,
  isCodeArtsAuthFailure,
  isCodeArtsNeedsReloginError,
  pollCodeArtsTicket,
} from './providers/codearts.js'
import {
  buildTraeCallbackUrl,
  buildTraeLoginURL,
  exchangeTraeCallback,
  generateMachineId,
  generateDeviceId,
  generateTraeLoginState,
  parseTraeCallback,
  TRAE_LOGIN_CALLBACK_PATH,
  TRAE_LOGIN_STATE_TTL_MS,
} from './providers/trae.js'
import { panelAsset, securityHeaders } from './panel/index.js'
import {
  ZCODE_CAPTCHA_JS_PATH,
  ZCODE_CAPTCHA_PATH,
  renderZcodeCaptchaHtml,
  renderZcodeCaptchaJs,
  zcodeCaptchaHeaders,
} from './panel/zcode-captcha.js'

// DO 类必须从入口导出，否则 wrangler 找不到绑定目标。
export { AccountPoolDO, TaskRunnerDO }

/** JSON 响应助手，统一 no-store（避免缓存鉴权结果）。 */
function json(value: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  })
}

/**
 * 数据面（`/v1/*`、`/mcp`）CORS 配置的进程内短 TTL 缓存（持久化真源为 `AccountPoolDO` 的 `systemCorsConfig`）。
 *
 * 未通过管理端覆盖时 `value` 为 `undefined`，自动回落到环境变量 `CORS_ORIGINS`。
 * 绑定 `poolNs`（`env.ACCOUNT_POOL` 引用）防止同一进程内多套测试运行时互相串读。
 */
const CORS_CACHE_TTL_MS = 10_000
let corsConfigCache: { poolNs: unknown; at: number; value: PersistedCorsConfig | undefined } | undefined

/** 重置运行时 CORS、自动续写、统一模型映射与网关中间件缓存（供写接口即时失效与单测隔离状态使用）。 */
export function resetCorsConfigCache(): void {
  corsConfigCache = undefined
  setAutoContinuationOverride(undefined)
  resetAutoContinuationCache()
  resetUnifiedModelsConfigCache()
  resetGatewayMiddlewareConfigCache()
}

async function readPersistedCorsConfig(env: Env, now = Date.now()): Promise<PersistedCorsConfig | undefined> {
  if (
    corsConfigCache !== undefined &&
    corsConfigCache.poolNs === env.ACCOUNT_POOL &&
    now - corsConfigCache.at < CORS_CACHE_TTL_MS
  ) {
    return corsConfigCache.value
  }
  if (env.ACCOUNT_POOL === undefined) return undefined
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const persisted = await cnPool.getCorsConfig()
    corsConfigCache = { poolNs: env.ACCOUNT_POOL, at: now, value: persisted }
    return persisted
  } catch {
    return undefined
  }
}

async function writePersistedCorsConfig(
  env: Env,
  next: PersistedCorsConfig | null,
): Promise<PersistedCorsConfig | undefined> {
  const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const saved = await cnPool.setCorsConfig(next)
  const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
  await globalPool.setCorsConfig(next)
  corsConfigCache = { poolNs: env.ACCOUNT_POOL, at: Date.now(), value: saved }
  return saved
}

async function effectiveCors(env: Env): Promise<{ origins: string[]; maxAge: number }> {
  const persisted = await readPersistedCorsConfig(env)
  if (persisted !== undefined) {
    return {
      origins: persisted.enabled ? persisted.origins : [],
      maxAge: persisted.maxAge,
    }
  }
  return {
    origins: resolveCorsOrigins(env),
    maxAge: CORS_DEFAULT_MAX_AGE,
  }
}

/**
 * 校验主密钥。未配置 `API_KEY` 时**拒绝一切**（fail-closed，不 fail-open）。
 *
 * - `/admin/*` 仅认 `Authorization: Bearer <API_KEY>`；
 * - `/v1/*` 与 `/mcp` 数据面同时兼容 `Authorization: Bearer <API_KEY>` 与 `x-api-key: <API_KEY>`。
 */
async function authorized(request: Request, env: Env): Promise<boolean> {
  const expected = env.API_KEY
  // ⚠️ fail-closed：没配密钥就是配置错误，不能静默放行。
  if (expected === undefined || expected === '') return false

  let allowXApiKey = false
  let allowQueryKey = false
  try {
    const u = new URL(request.url)
    allowXApiKey = isDataPlaneAuthPath(u.pathname)
    // 仅对只读额度汇总接口开放查询参数 ?key=<key>；请求头与 ?key= 同时给出且不一致直接拒绝
    allowQueryKey = request.method === 'GET' && u.pathname === '/v1/balance-summary'
  } catch {
    allowXApiKey = false
    allowQueryKey = false
  }
  const resolved = await resolveRequestApiKey(request, { allowXApiKey, allowQueryKey })
  if (resolved.conflict) {
    await constantTimeEqual('', expected)
    return false
  }
  // 即使 key 为空也执行恒定时间摘要比较，保持耗时形状一致
  return await constantTimeEqual(resolved.key, expected)
}

/** 路由处理。 */
/**
 * @param ctx Worker 的 ExecutionContext。
 *
 * ⚠️ **必须有它**：响应流结束后，Worker 会**取消所有未完成的 promise**。
 * 用量记账发生在流结束时（`onFinish`），若不用 `ctx.waitUntil()` 托住，
 * 它会被直接取消 —— 表现为「对话成功但用量恒为 0」，且**没有任何错误日志**
 * （线上实测踩到；这正是本项目一直在警告的静默失败形态）。
 */
/**
 * 调供应商接口，遇到 401/403 **先续期再重试一次**。
 *
 * ## ⚠️ 为什么必须抽出来（实测踩到）
 *
 * 上游令牌有寿命，过期后所有请求 401。本项目原先**从不续期** ——
 * 结果 cline/raccoon/codearts 三个账号的余额查询全报 auth_error，
 * 而它们的模型目录明明拉得到（证明凭据本身没问题，只是 access token 过期）。
 *
 * 续期只试**一次**：续期后仍 401 说明 refresh token 也废了，再试只是白打上游。
 *
 * @returns `{ credential, value }`；续期成功时 `credential` 是新凭据（调用方已落盘）。
 */
async function withRefreshRetry<T>(
  env: Env,
  pool: DurableObjectStub<AccountPoolDO>,
  providerId: string,
  writeUid: string,
  storageRealm: string | undefined,
  credential: ProviderCredential,
  call: (credential: ProviderCredential) => Promise<T>,
): Promise<{ credential: ProviderCredential; value: T }> {
  const beforeExtras = snapshotCredentialExtras(credential)
  try {
    try {
      return { credential, value: await call(credential) }
    } finally {
      if (snapshotCredentialExtras(credential) !== beforeExtras) {
        await syncCredentialExtras(pool, writeUid, credential, Date.now())
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // ⚠️ 判据要**宽**，因为各家的鉴权错误文案千差万别：
    // - WorkBuddy: `auth_error` / `upstream 401`
    // - Raccoon:   `code=200003` + `authorization_verify_error`
    // - Cline:     `http=401` + `Unauthorized`
    // - 通用:       `403` / `Forbidden` / `token` / `unauthorized`
    //
    // 实测踩到：只匹配 `auth_error|401|403|Unauthorized|token` 时，
    // Raccoon 的 `code=200003` 不含这些词 → 续期从不触发 →
    // 账号明明有**有效的** refresh token（手工验证能换到新令牌）却一直 401。
    //
    // 宁可偶尔多试一次续期（续期失败会走 catch 落回原错误），
    // 也不要漏掉真正的鉴权失败。
    const isAuth = error instanceof BuddyCatalogError ? error.authFailure
      : providerId === 'codearts'
        ? isCodeArtsAuthFailure(0, message)
        : providerId === 'lobsterai' && /lobsterai_account_restricted|\[40302\]|账号受限/i.test(message)
          ? false
          : /auth_error|unauthor|forbidden|invalid.?token|token.?expir|expired|200003|200009|登录态已失效|凭证已失效|APIG\.0602|\b401\b|\b403\b/i.test(
              message,
            )
    if (providerId === DEFAULT_PROVIDER && isRefreshRevokedError(error)) {
      await recordRevokedCredential(pool, providerId, writeUid, error, credential)
      throw error
    }
    if (!isAuth) throw error

    const provider = providerId === DEFAULT_PROVIDER ? bindBuddy(env, { forRetry: true }) : findProvider(providerId)
    if (provider?.refresh === undefined) throw error

    const isWbFamily = providerId === DEFAULT_PROVIDER || providerId === 'workbuddy'
    if (isWbFamily) {
      const backoff = await pool.isRefreshBackoffActive?.(writeUid, Date.now()).catch(() => undefined)
      if (backoff?.active === true) {
        throw error
      }
    }

    let fresh: ProviderCredential
    try {
      fresh = await refreshWithSingleflight(provider, writeUid, credential, AbortSignal.timeout(30_000), storageRealm)
    } catch (refreshErr) {
      const reason = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
      if (shouldMarkNeedsReloginForRefresh(providerId, refreshErr)) {
        if (isRefreshRevokedError(refreshErr)) {
          await recordRevokedCredential(pool, providerId, writeUid, refreshErr, credential)
        } else {
          await pool.markNeedsRelogin(writeUid, reason, Date.now(), { nonRenewable: true })
        }
      } else if (isWbFamily && isRefreshUnsureError(refreshErr)) {
        await pool
          .noteRefreshTransientFailure?.(writeUid, Date.now(), { kind: 'unsure_refresh', reason, version: buddyRefreshVersion(refreshErr) })
          ?.catch(() => undefined)
      }
      throw refreshErr
    }
    await pool.putCredential(writeUid, fresh, Date.now())
    console.warn(`[refresh] ${providerId} 续期成功，已回写凭据`)
    const beforeFreshExtras = snapshotCredentialExtras(fresh)
    try {
      return { credential: fresh, value: await call(fresh) }
    } catch (retryErr) {
      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
      const isRetryAuth = retryErr instanceof BuddyCatalogError ? retryErr.authFailure :
        /auth_error|unauthor|forbidden|invalid.?token|token.?expir|expired|登录态已失效|凭证已失效|\b401\b|\b403\b/i.test(
          retryMsg,
        )
      if (providerId === DEFAULT_PROVIDER && isRefreshRevokedError(retryErr)) {
        await recordRevokedCredential(pool, providerId, writeUid, retryErr, fresh)
      } else if (isWbFamily && isRetryAuth) {
        await pool
          .noteRefreshTransientFailure?.(writeUid, Date.now(), {
            kind: 'post_refresh_401', reason: retryMsg, version: await buddyRequestVersion(pool, providerId, writeUid, fresh),
          })
          ?.catch(() => undefined)
      }
      throw retryErr
    } finally {
      if (snapshotCredentialExtras(fresh) !== beforeFreshExtras) {
        await syncCredentialExtras(pool, writeUid, fresh, Date.now())
      }
    }
  }
}

/**
 * 把设备码登录拿到的凭据转成该供应商的 `ProviderCredential`。
 *
 * ## ⚠️ 为什么必须走供应商自己的 `parseCredential`（不要手搓字段）
 *
 * 手搓会漏掉 `extras`，而 `extras` 里有两个字段是**主流程必需**的：
 * - `realm`：决定账号落到哪个 `AccountPoolDO` **分片** —— 落错分片等于
 *   「账号存进去了，但按 realm 查永远查不到」（`/admin/import` 同样从
 *   `credential.extras['realm']` 取分片，见本文件的导入端点）；
 * - `enterpriseId`：续期请求的必填头 `X-Enterprise-Id`，漏了企业账号**永远续期失败**
 *   （`src/providers/buddy.ts:194-196` 明确记了这条）。
 *
 * `domain` 也必须落实：`migrateBuddyProviderId` 用
 * 「`provider === 'workbuddy'` **且** domain 不含 `workbuddy.ai`」判定为
 * 「本项目早期把国内版叫 workbuddy 时存下的账号」并迁到 `buddy`
 * （`src/pool/AccountPoolDO.ts:178-181`）。国际版登录若 domain 为空串，
 * 刚存进来的国际账号会被这条迁移**误判成国内账号**（静默、且要重新登录才能恢复）。
 * 故国际版缺 domain 时补上本轮登录**实际使用**的固定域名 —— 这不是编造：
 * 下面 `/admin/providers/login/start` 的 workbuddy 分支恒用该域名发起登录。
 */
function toProviderCredential(providerId: string, cred: LoginCredential): ProviderCredential {
  const provider = findProvider(providerId)
  if (provider === undefined) {
    throw new Error(`未知供应商「${providerId}」，无法把登录结果转成凭据`)
  }
  return provider.parseCredential({
    accessToken: cred.accessToken,
    refreshToken: cred.refreshToken,
    expiresAt: cred.expiresAt,
    domain:
      cred.domain !== ''
        ? cred.domain
        : providerId === WORKBUDDY_INTL.id
          ? 'www.workbuddy.ai'
          : '',
    // ⚠️ realm 用**本轮登录请求的** realm，不靠 domain 猜：
    // 上游 token 响应里未必带 domain，而 `parseAuthDocument` 在缺 domain 时会
    // 回落 `cn`（`src/upstream/import.ts:166-167`）—— 国际版会被错判成国内版。
    realm: cred.realm,
    uid: cred.uid,
    enterpriseId: cred.enterpriseId,
    nickname: cred.nickname,
  })
}

/**
 * 把供应商登录拿到的凭据加密落盘（与 `/admin/import` 同一套 key 规则）。
 *
 * ⚠️ 存储 key 的加前缀规则必须与导入路径**完全一致**，
 * 否则同一个账号会因为「登录进来」和「导入进来」而变成两条记录。
 *
 * ⚠️ **分片由凭据里的 `realm` 决定**（不是由调用方传进来的 stub 决定）：
 * `realm` 是「这个账号属于哪个 `AccountPoolDO` 分片」的唯一真相源，
 * 与 `/admin/import` 取分片的口径一致。若改为「调用方传哪个 stub 就存哪个分片」，
 * 国际版（realm=global）登录会被存进 cn 分片 —— 表现为「登录成功，但账号列表为空」，
 * 且极难归因。故这里自己按 `extras['realm']` 取 stub。
 */
async function persistProviderCredential(
  env: Env,
  credential: ProviderCredential,
  now: number,
): Promise<Record<string, unknown>> {
  const providerId = credential.provider
  const storageUid = providerId === DEFAULT_PROVIDER ? credential.uid : `${providerId}:${credential.uid}`
  const realm = credential.extras['realm'] ?? 'cn'
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  await pool.createAccount(
    { uid: storageUid, nickname: credential.nickname, realm, provider: providerId },
    now,
  )
  await pool.revive(storageUid, now)
  await pool.putCredential(storageUid, credential, now)
  return loginResultWithBalance(env, pool, storageUid, credential, now)
}

async function loginResultWithBalance(
  env: Env, pool: DurableObjectStub<AccountPoolDO>, storageUid: string, credential: ProviderCredential, now: number,
): Promise<Record<string, unknown>> {
  const providerId = credential.provider
  const realm = credential.extras['realm'] ?? 'cn'
  // 登录成功后立刻尝试拉一次余额（只读、有界超时，失败不影响登录结果），
  // 避免用户刚登录看到「0 积分」误以为登录没成功或账号没额度。
  let credits: number | undefined
  let balanceError: string | undefined
  try {
    const provider = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : findProvider(providerId)
    if (
      provider?.capabilities.balance
      && provider.balance !== undefined
      && credential.extras['authMode'] !== 'api_key'
    ) {
      const bal = await provider.balance(credential, AbortSignal.timeout(12_000))
      credits = bal.total
      await pool.updateBalance(storageUid, now, {
        credits: bal.total,
        expiring: bal.expiring,
        earliestExpiry: bal.earliestExpiry,
        packages: bal.packages,
        unit: bal.unit,
      }).catch(() => undefined)
      await pool.clearHardIfRecovered(storageUid, bal.total, now).catch(() => undefined)
    }
  } catch (error) {
    balanceError = providerId === 'buddy' ? '登录已完成，余额查询暂时失败，请稍后刷新。'
      : (error instanceof Error ? error.message : String(error)).slice(0, 160)
  }

  return {
    done: true,
    provider: providerId,
    uid: storageUid,
    nickname: credential.nickname,
    realm,
    ...(credits !== undefined ? { credits } : {}),
    ...(balanceError !== undefined ? { balanceError } : {}),
  }
}

/**
 * 找出某供应商的账号**实际在哪个分片**。
 *
 * ## ⚠️ 为什么必须有它（实测踩到：「国际版的模型管理不了」）
 *
 * 账号按凭据的 `extras.realm` 分片存放（WorkBuddy 国际版在 `global`），
 * 而模型的「启用/停用」列表是**按供应商存在分片里**的
 *（`disabledModels`，见 `AccountPoolDO`）。
 *
 * 所有管理类端点原先一律 `body.realm ?? 'cn'` —— 于是对国际版：
 * 读的是 cn 分片（那里没有它的停用记录，看起来「一个都没关」），
 * 写也写进 cn 分片（**真正的账号在 global，读的时候根本看不到**）。
 * 用户的表现就是「开关点了没反应 / 管理不了」。
 *
 * 规则：先用调用方指定的分片；若该分片里**这个供应商一个账号都没有**，
 * 就回退到另一个。只在「一个都没有」时回退，避免把
 *「有账号但都在冷却」误判成「该换分片」。
 */
async function realmForProvider(
  env: Env,
  providerId: string,
  requested: string | undefined,
): Promise<string> {
  const candidates = requested === undefined || requested === '' ? ['cn', 'global'] : [requested]
  for (const realm of candidates) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const has = (await pool.listAccounts(realm, Date.now())).some(
      (a) => (a.provider ?? DEFAULT_PROVIDER) === providerId,
    )
    if (has) return realm
  }
  // 都没账号：用调用方指定的（或默认 cn），让后续逻辑如实报「没有账号」
  return requested === undefined || requested === '' ? 'cn' : requested
}

/**
 * 写「停用模型」列表 —— 写到**该供应商账号所在的规范分片**，
 * 并把同一批 id 从**另一个分片**清掉（自愈）。
 *
 * ## ⚠️ 为什么必须清另一个分片（实测踩到）
 *
 * 修复前所有管理端点都写 `realm='cn'`，于是 WorkBuddy 国际版的停用记录
 * 被写进了 **cn** 分片（而它的账号在 global）。后来读的时候是**两个分片合并**，
 * 于是「在 global 里启用」之后，cn 分片里那条陈旧记录仍然把模型标成已停用 ——
 * 表现为「开关点了返回 ok，但状态没变」，用户说「管理不了」。
 *
 * 所以写入时必须**双写清理**：规范分片设成新值，另一个分片把同批 id 删掉。
 * 这样无论历史脏数据在哪，下一次写操作都会把它纠正过来（自愈，无需手工迁移）。
 */
async function writeDisabledModels(
  env: Env,
  providerId: string,
  realm: string,
  mutate: (current: Set<string>) => void,
): Promise<number> {
  const canonical = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  const current = new Set(await canonical.getDisabledModels(providerId))
  mutate(current)
  await canonical.setDisabledModels(providerId, [...current])

  // ⚠️ 另一个分片**镜像**成同一份列表（不是「按 current 过滤」）。
  //
  // 我第一版写成 `otherList.filter((id) => !current.has(id))` —— 那是错的：
  // 它保留的是「canonical 里**仍然**停用的 id」，于是当 canonical 本来就是空
  //（WorkBuddy 国际版的停用记录**全在 cn** 分片、global 里一条没有）时，
  // `current` 为空 ⇒ 一个都不删 ⇒ cn 那 29 条陈旧记录原封不动，
  // 合并读取后模型仍显示为停用（用户看到的还是「开关没反应」）。
  //
  // 正确做法是**镜像**：停用状态在逻辑上属于「供应商」而非「分片」，
  // 故两个分片最终应持有同一份列表。这样无论历史脏数据落在哪，
  // 任何一次写操作都会把它纠正过来（自愈），也不需要手工迁移。
  const otherRealm = realm === 'cn' ? 'global' : 'cn'
  const other = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(otherRealm))
  const finalList = [...current]
  const otherList = await other.getDisabledModels(providerId)
  const same =
    otherList.length === finalList.length && otherList.every((id) => current.has(id))
  if (!same) {
    await other.setDisabledModels(providerId, finalList)
  }
  return current.size
}

/**
 * 找出登录会话**实际存在哪个分片**（cn / global）。
 *
 * ⚠️ 必须两个都查：账号按凭据的 `realm` 分片存放，而登录会话与账号同分片 ——
 * WorkBuddy 国际版的会话在 `global`，其余家在 `cn`。只查 `cn` 会让国际版登录
 * 永远回「会话不存在或已过期」（会话就在隔壁分片里）。
 *
 * ⚠️ 这是**免鉴权路径（浏览器回调）与鉴权路径共用**的查找：两边必须
 * 用同一套规则，否则会出现「回调说会话在 global、轮询只找 cn」这类撕裂。
 */
async function findLoginSession(
  env: Env,
  state: string,
): Promise<
  { realm: string; payload: Record<string, unknown>; pool: DurableObjectStub<AccountPoolDO> } | undefined
> {
  if (state === '') return undefined
  for (const realm of ['cn', 'global']) {
    const probe = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const session = (await probe.getLoginSession(state, Date.now())) as Record<string, unknown> | undefined
    // ⚠️ 连同**命中分片的 stub** 一起返回：调用方要就地更新会话
    // （cline 的设备码节流状态每轮都要写回），自己按 realm 重建 stub
    // 容易写错分片，而写错分片的表现是「节流失效」这种静默故障。
    if (session !== undefined) return { realm, payload: session, pool: probe }
  }
  return undefined
}

/** 从会话载荷里安全读字符串（缺失/类型不符返回空串）。 */
function sessionString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'string' ? value : ''
}

interface BuddyLoginInput {
  provider?: string
  uid?: unknown
  force?: unknown
}

/** 兼容十进制整数串，不让 null、布尔值或空串被转换成永久有效的 0。 */
function deviceTtlSeconds(body: Record<string, unknown> | null): number {
  const value = body?.ttl_seconds === undefined ? body?.ttlSeconds : body.ttl_seconds
  if (body?.ttl_seconds !== undefined && body.ttlSeconds !== undefined && body.ttl_seconds !== body.ttlSeconds) return NaN
  if (value === undefined) return 0
  if (typeof value === 'number') return value
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
}

function loginWarningResponse(warning: LoginWarning): Response {
  const res = json({ error: warning }, warning.retryAt ? 429 : 409)
  if (warning.retryAt) {
    res.headers.set('Retry-After', String(Math.max(1, Math.ceil((warning.retryAt - Date.now()) / 1000))))
  }
  return res
}

async function startBuddyLogin(env: Env, body: BuddyLoginInput): Promise<Response> {
  const provider = body.provider ?? DEFAULT_PROVIDER
  if (provider !== 'buddy' && provider !== WORKBUDDY_INTL.id) {
    return json({ error: { type: 'invalid_provider', message: '该入口仅支持 WorkBuddy 国内版或国际版。' } }, 400)
  }
  // 分片只由供应商决定。不能通过客户端的 realm 绕开同一账号池的限频。
  const realm = provider === WORKBUDDY_INTL.id ? 'global' : 'cn'
  const chatBase = realm === 'global' ? WORKBUDDY_INTL.chatBase : resolveUpstream(env).chat
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  let attemptId: string | undefined
  let uid: string | undefined
  if (realm === 'cn') {
    if (body.uid !== undefined && !validBuddyUid(body.uid)) {
      return json({ error: { type: 'invalid_uid', message: '国内版账号 UID 格式不正确。' } }, 400)
    }
    uid = body.uid
    const attempt = await pool.beginBuddyLogin(uid, body.force === true)
    if ('type' in attempt) return loginWarningResponse(attempt)
    attemptId = attempt.id
  }
  try {
    const { state, authUrl } = await startLogin({ chatBase, realm, uid })
    const createdAt = Date.now()
    await pool.saveLoginSession(state, { kind: 'buddy', realm, provider, createdAt, attemptId, uid }, createdAt + LOGIN_STATE_TTL_MS)
    return json({ ok: true, state, authUrl, realm, provider, expiresInMs: LOGIN_STATE_TTL_MS })
  } catch (error) {
    return json({ error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } }, 502)
  }
}

async function pollBuddyLogin(
  env: Env, state: string, saved: NonNullable<Awaited<ReturnType<typeof findLoginSession>>>,
): Promise<Response> {
  const { pool, payload } = saved
  const provider = payload.provider === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.id : 'buddy'
  const realm = provider === WORKBUDDY_INTL.id ? 'global' : 'cn'
  const chatBase = realm === 'global' ? WORKBUDDY_INTL.chatBase : resolveUpstream(env).chat
  const receipt = (uid: string) => json({ done: true, encrypted: true, uid, provider, realm })
  if (realm === 'cn' && validBuddyUid(payload.completedUid)) return receipt(payload.completedUid)
  const id = typeof payload.attemptId === 'string' ? payload.attemptId : undefined
  if (realm === 'cn' && !id) {
    return json({ error: { type: 'expired_login', message: '旧授权会话已失效，请重新发起登录。' } }, 409)
  }
  const claim = id ? await pool.claimBuddyPoll(state, id) : undefined
  if (claim === 'busy') return json({ done: false, message: '正在确认授权，请稍候。' })
  if (claim === 'expired') {
    // 查找会话至抢租约之间，另一轮询可能刚提交。
    const latest = await pool.getLoginSession(state, Date.now()) as { completedUid?: unknown } | undefined
    if (validBuddyUid(latest?.completedUid)) return receipt(latest.completedUid)
    return json({ error: { type: 'unknown_state', message: '授权会话不存在或已过期。' } }, 404)
  }
  const lease = claim?.lease
  try {
    let cred: LoginCredential | undefined
    try {
      const uid = realm === 'cn' && validBuddyUid(payload.uid) ? payload.uid : undefined
      cred = await pollLogin({ chatBase, realm, state, uid })
    } catch (error) {
      return json({ error: { message: error instanceof Error ? error.message : String(error), type: 'login_poll_failed' } }, 502)
    }
    if (!cred) return json({ done: false, message: '等待授权中' })
    if (realm === 'cn' ? !validBuddyUid(cred.uid) : !isValidUid(cred.uid)) {
      return json({ error: { type: 'invalid_uid', message: '上游返回的 UID 含非法字符，已拒绝入库。' } }, 502)
    }
    const credential = toProviderCredential(provider, { ...cred, realm })
    if (realm === 'cn') {
      if (!id || !lease) return json({ done: false }, 409)
      const result = await pool.commitBuddyLogin(state, id, lease, credential)
      if ('type' in result) return loginWarningResponse(result)
      if (!result.committed) return receipt(result.uid)
      const summary = await loginResultWithBalance(env, pool, result.uid, credential, Date.now())
      return json({ ...summary, encrypted: true })
    }
    const result = await persistProviderCredential(env, credential, Date.now())
    await pool.removeLoginSession(state)
    return json({ ...result, encrypted: true })
  } finally {
    if (id && lease) await pool.releaseBuddyPoll(id, lease)
  }
}

/** 从会话载荷里安全读数值（缺失/类型不符返回 `undefined`）。 */
function sessionNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 渲染**浏览器回跳登录**的结果页（codearts 与 trae 共用）。
 *
 * ## 为什么是**纯静态 HTML**
 *
 * 页面必须**不带任何脚本**：面板的 CSP 是 `default-src 'none'; script-src 'self'`，
 * 而这里复用同一套安全头（`securityHeaders()`）。要放脚本就得放开
 * `unsafe-inline`，那等于放弃 XSS 防护（`src/panel/index.ts` 的原注释）。
 * 用户只需要「看一眼说明 + 点回面板」，静态 HTML 完全够用。
 *
 * ⚠️ 所有插值都经 `escapeHtml`：`detail` 可能包含**上游原文**
 * （如 ticket 端点返回的错误文案），不转义就是反射型 XSS。
 *
 * ## ⚠️ 为什么两家必须共用（而不是各写一份）
 *
 * codearts 与 trae 的回调页做的是**同一件事**（告诉用户「回面板去，凭据由面板
 * 写」），差异只有标题与说明文字。各写一份必然漂移 —— 上一轮 codearts 的页面
 * 就出现过「文案说有脚本、实际没有」这种只有一处改到的问题。
 * 故这里只保留**一个**渲染函数，两家传不同文案。
 */
function loginCallbackPage(input: {
  status: number
  ok: boolean
  title: string
  detail: string
}): Response {
  const color = input.ok ? '#1a7f37' : '#b42318'
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,'Segoe UI',sans-serif">
<main style="max-width:640px;margin:12vh auto;padding:28px 32px;background:#161b22;border:1px solid #30363d;border-radius:12px">
<h1 style="margin:0 0 12px;font-size:20px;color:${color}">${escapeHtml(input.title)}</h1>
<p style="margin:0 0 18px;line-height:1.7;font-size:14px;color:#c9d1d9">${escapeHtml(input.detail)}</p>
<p style="margin:0 0 8px;line-height:1.7;font-size:14px;color:#8b949e">
凭据由<b>面板</b>负责写入（本页不写任何凭据）。请回到面板查看结果，无需关闭本页。
</p>
<p style="margin:18px 0 0"><a href="/panel/" style="color:#58a6ff;font-size:14px">返回管理面板</a></p>
</main>
</body>
</html>`
  return new Response(body, {
    status: input.status,
    headers: {
      ...securityHeaders(),
      'x-robots-tag': 'noindex, nofollow',
      'content-type': 'text/html; charset=utf-8',
    },
  })
}

/** HTML 转义（回调页会插入上游原文，必须转义）。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 浏览器落点：`GET /login/codearts/callback/<state>?secret=…`（**免鉴权**）。
 *
 * ## 为什么不鉴权（以及凭什么安全）
 *
 * 浏览器是被华为**重定向**过来的，它带不了 `Authorization` 头。
 * 故这里**不能**用管理密钥，改用 `state` 本身作为能力凭证：
 * - `state` 是 32 字节 CSPRNG（{@link generateCodeArtsLoginState}），不可猜；
 * - 它绑定到一个**已经存在**的 `codearts` 登录会话（`kind === 'codearts'`），
 *   所以回调**永远无法**给任意其它供应商写凭据 —— 供应商只能来自会话载荷，
 *   **绝不**从 URL 参数取；
 * - 会话 10 分钟过期（{@link CODEARTS_LOGIN_STATE_TTL_MS}），且用完即删。
 *
 * ## 为什么 `state` 在**路径**里
 *
 * 见 `src/providers/codearts.ts` 的 {@link CODEARTS_LOGIN_CALLBACK_PATH} 注释：
 * 参考实现的回调 URL 不带 query（`login.ts:26`），故无法推断华为是「合并 query」
 * 还是「字符串拼 `?secret=`」；state 放路径里对两种行为都成立。
 * 同时这里对 query 形态（`?state=`）与最坏情况的「`state=x?secret=y`」都做了
 * 兼容解析，见下方剥离逻辑。
 *
 * ## 为什么真正的轮询不在这里阻塞
 *
 * 浏览器在等这一份响应，不能堵着它两分钟。故：
 * - 立刻回一个静态提示页；
 * - `ctx.waitUntil` 里**尽力**轮询 8 次（约 8 秒），成功就把凭据材料写回会话；
 * - 真正的权威是 `GET /admin/providers/login/poll`（面板每 3 秒调一次），
 *   它既读回这里的结果、也能自己再打一次 ticket 端点。
 * 这样即使 `waitUntil` 被 Worker 提前回收（它只是尽力而为），登录也不会失败。
 */
async function handleCodeArtsCallback(
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  path: string,
): Promise<Response> {
  // ── state：路径优先，其次 query ──
  let state = ''
  if (path.startsWith(`${CODEARTS_LOGIN_CALLBACK_PATH}/`)) {
    try {
      state = decodeURIComponent(path.slice(CODEARTS_LOGIN_CALLBACK_PATH.length + 1))
    } catch {
      return loginCallbackPage({
        status: 400,
        ok: false,
        title: '回调参数编码非法',
        detail: '回调路径中的 state 百分号编码无法解码。请在面板重新发起登录。',
      })
    }
  }
  const params = url.searchParams
  if (state === '') state = params.get('state') ?? ''
  let secret = params.get('secret') ?? ''

  /**
   * ⚠️ **`fingerprint` 是华为的另一种回传形态**（实测用户反馈里出现）。
   *
   * 参考实现**同时**处理两种（`login.ts:187-200` 与 `:201`）：
   * - `?secret=<值>` → 拿它去 ticket 端点换凭据；
   * - `?fingerprint=<base64(URL)>` → 解出那个 URL，从它的 query 里取
   *   `token` / `access_token` / `accessToken` / `authCode`（`pickToken`，
   *   `login.ts:149-155`）。
   *
   * 我们的实现**原先只有 `secret` 分支** —— 若华为回的是 `fingerprint`，
   * 我们会直接判「回调参数不完整」，用户看到的就是一直等不到结果。
   *
   * ⚠️ `fingerprint` 里的 URL **未必带 token**：实测用户反馈里那个
   * fingerprint 解出来只是 `/doer/login?...` 自身的地址（没有 token 字段）——
   * 那种情况下它**不是**完成信号，应继续当作「等待中」，而不是报错。
   * 故这里只在**真的解出 token** 时才认它。
   */
  let fingerprintToken = ''
  const fingerprintRaw = params.get('fingerprint') ?? ''
  if (fingerprintRaw !== '') {
    try {
      // Workers 里没有 Buffer，用 atob 解 base64（含 URL-safe 变体）
      const normalized = fingerprintRaw.replaceAll('-', '+').replaceAll('_', '/')
      const decoded = atob(normalized)
      const inner = new URLSearchParams(new URL(decoded).search)
      fingerprintToken = inner.get('token')
        ?? inner.get('access_token')
        ?? inner.get('accessToken')
        ?? inner.get('authCode')
        ?? ''
    } catch {
      // 解码失败：不当作错误（它可能只是我们看不懂的中间态），继续走 secret 分支
    }
  }

  // ⚠️ 最坏情况的剥离：若华为把 `?secret=` 直接拼在了已有 query 后面，
  // 我们会解析出 `state = "<state>?secret=<secret>"`。把 secret 剥出来，
  // 否则 state 找不到会话、而 secret 又缺失 —— 表现为「回调页报参数缺失」。
  const questionMark = state.indexOf('?')
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    if (secret === '') secret = inner.get('secret') ?? ''
    state = state.slice(0, questionMark)
  }

  // ⚠️ **诊断日志**（排查「登录后一直显示登录中」必需）。
  //
  // 用户报障：华为登录完成后面板一直停在「等待授权中…」。
  // 要判断是「浏览器压根没回跳到我们」还是「回跳了但参数形态与预期不符」，
  // 必须能看见**实际收到的参数名**。
  //
  // ⚠️ 只记**参数名与长度**，不记 `secret` 的值 —— 它是换取凭据的能力凭证，
  // 写进日志等于泄漏（日志会进面板、也可能被导出）。
  console.log(
    `[codearts-callback] 收到回跳：route=${CODEARTS_LOGIN_CALLBACK_PATH} `
    + `params=[${[...params.keys()].join(',')}] `
    + `secretLen=${secret.length} stateLen=${state.length}`,
  )

  // 用户在华为页面上取消授权：不是错误，但要如实说明（参考实现只回 400）。
  const upstreamError = params.get('error') ?? params.get('error_code')
  if (upstreamError !== null && upstreamError !== '') {
    const description = params.get('error_description') ?? params.get('error_msg') ?? ''
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '授权未完成',
      detail: `华为侧返回了错误：${upstreamError}${description === '' ? '' : `（${description}）`}。请在面板重新发起登录。`,
    })
  }

  // ⚠️ `fingerprint` 里解出 token 时，它**等价于** `secret`（都是完成信号），
  // 故不能因为它没带 `secret` 就判「参数不完整」。
  // ⚠️ 第三种可能：华为**直接回传 token**（参考实现的 `pickToken` 就是为这条路径准备的，
  // 见 `login.ts:149-155`）。它认 `token` / `access_token` / `accessToken` / `authCode`。
  // 我们的实现原先只认 `secret` —— 若上游换成直接回传，我们会判「参数不完整」。
  const directToken = params.get('token')
    ?? params.get('access_token')
    ?? params.get('accessToken')
    ?? params.get('authCode')
    ?? ''
  if (directToken !== '') secret = secret === '' ? directToken : secret

  if (state === '' || (secret === '' && fingerprintToken === '')) {
    // ⚠️ 文案要点明**收到了什么**，便于用户与我们一起定位。
    // 实测用户反馈：华为把他送到了 `/doer/login?...&fingerprint=<base64(当前URL)>`，
    // 那个 fingerprint 解出来**不含 token** —— 即浏览器还没走到回调。
    // 只说「参数不完整」会让人以为是我们这边坏了。
    const got = [...params.keys()].join(', ') || '（无 query 参数）'
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调参数不完整',
      detail: `这次跳转没有带上可用于换取凭据的 state/secret（实际收到：${got}）。`
        + '请在面板重新发起登录；若反复出现，请把浏览器地址栏内容反馈给我们。',
    })
  }

  const saved = await findLoginSession(env, state)
  // ⚠️ **必须**校验 kind：会话是「谁」只能由服务端记的载荷说了算。
  // 不校验就等于允许用任意 state 把凭据写进任意供应商的流程里。
  if (saved === undefined || saved.payload['kind'] !== 'codearts') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话不存在或已过期',
      detail: '会话有效期 10 分钟（浏览器耗时过久会过期）。请回到面板重新点「发起登录」。',
    })
  }

  const ticketId = sessionString(saved.payload, 'ticketId')
  if (ticketId === '') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话已损坏',
      detail: '会话里没有 ticket_id，无法换取凭据。请在面板重新发起登录。',
    })
  }

  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
  // ⚠️ 回写时必须用**会话原本的过期时刻**（载荷里自带的 `expiresAt`）。
  // 若写成 `Date.now() + TTL`，每次回跳都会把窗口续满 —— 一个被泄漏的 state
  // 就能被无限续期，能力凭证的窗口形同虚设。
  // （`getLoginSession` 不回传 expires_at，故创建会话时把它一并存进载荷。）
  const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + CODEARTS_LOGIN_STATE_TTL_MS)
  const withSecret: Record<string, unknown> = { ...saved.payload, secret, secretAt: Date.now() }
  await pool.saveLoginSession(state, withSecret, expiresAt)

  // 后台尽力轮询：成功即把**凭据材料**写回会话，供 `/admin/providers/login/poll` 落盘。
  // ⚠️ 这里不调用 `persistProviderCredential`：落盘只有一条路（poll 端点），
  // 避免「回调写一次、轮询又写一次」两处各自演进。
  ctx.waitUntil(
    (async (): Promise<void> => {
      try {
        const material = await pollCodeArtsTicket(ticketId, secret, { maxAttempts: 8, gapMs: 1_000 })
        await pool.saveLoginSession(state, { ...withSecret, credential: material }, expiresAt)
      } catch (error) {
        // 超时是**预期的**（8 次拿不到就交给面板继续），不写任何标记；
        // 只有服务端明确拒绝（非瞬时）才记下原因，让面板如实显示而不是空等。
        const terminal = error instanceof ProviderError && !error.retryable
        if (!terminal) return
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[codearts-login] ticket 换取凭据被拒：${message}`)
        await pool.saveLoginSession(state, { ...withSecret, failed: message }, expiresAt)
      }
    })(),
  )

  return loginCallbackPage({
    status: 200,
    ok: true,
    title: '授权完成，请回到面板',
    detail: '浏览器这一程已经走完，本服务正在用华为回传的 secret 换取凭据。'
      + '请切回管理面板（本页可以关闭），凭据会自动加密保存到账号池。',
  })
}

/**
 * 完成一次 CodeArts 浏览器登录：把 ticket 换到的材料落盘成正式凭据。
 *
 * 两个来源，优先级明确：
 * 1. 会话里已有 `credential`（回调的后台轮询写进来的）⇒ 直接用；
 * 2. 否则自己再**打一次** ticket 端点（回调的 `waitUntil` 只有 30 秒预算，
 *    且可能被提前回收 ⇒ 面板轮询必须能独立完成这件事）。
 *
 * ⚠️ 单次尝试（不是循环）：面板每 3 秒轮询一次，**在这里空等会叠加**成并发
 * 轮询同一个 ticket。按一次的粒度做，整体节奏交给面板。
 */
async function pollCodeArtsLogin(
  env: Env,
  saved: { realm: string; payload: Record<string, unknown> },
  state: string,
  now: number,
): Promise<Response> {
  const payload = saved.payload
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))

  // 终态失败：反复轮询不会有别的结果，如实复述原因（而不是让面板空等到超时）。
  const failed = sessionString(payload, 'failed')
  if (failed !== '') {
    return json({ done: false, status: 'failed', message: `CodeArts 登录失败：${failed}` })
  }

  let material: unknown = payload['credential']
  if (material === undefined) {
    const secret = sessionString(payload, 'secret')
    if (secret === '') {
      return json({
        done: false,
        status: 'awaiting_browser',
        // ⚠️ 文案里带上**自查方法**：这条分支意味着「浏览器还没回到本服务」。
        // 用户能据此区分「登录没做完」与「回调没接住」——
        // 前者继续操作即可，后者需要看浏览器地址栏并反馈给我们。
        message: '等待浏览器完成授权…（登录成功后浏览器应自动跳到本服务的「授权完成」提示页。'
          + '若浏览器停在华为页面不动、或跳到别处，请把地址栏内容反馈给我们）',
      })
    }
    const ticketId = sessionString(payload, 'ticketId')
    let outcome
    try {
      outcome = await fetchCodeArtsTicket(ticketId, secret)
    } catch (error) {
      // 明确被拒：记进会话，后续轮询复述同一原因（不静默、也不无限重试）。
      const message = error instanceof Error ? error.message : String(error)
      await pool.saveLoginSession(state, { ...payload, failed: message }, sessionNumber(payload, 'expiresAt') ?? now + CODEARTS_LOGIN_STATE_TTL_MS)
      return json({ done: false, status: 'failed', message: `CodeArts 登录失败：${message}` })
    }
    if (outcome.status === 'pending') {
      return json({ done: false, status: 'pending', message: '已收到授权回调，正在换取凭据…' })
    }
    material = outcome.credential
  }

  // ⚠️ 走 provider 自己的解析（同一套 uid / expiresAt / extras 规则），
  // 保证「登录进来」与「粘贴导入」落成**同一条**账号记录。
  const credential = codeArtsTicketCredentialToProvider(material as never)
  const result = await persistProviderCredential(env, credential, now)
  // 落盘成功后才清会话：失败时保留，用户可继续轮询重试。
  await pool.removeLoginSession(state)
  return json(result)
}

/**
 * 浏览器落点：`GET /login/trae/callback/<state>?<TRAE 回传的凭证>`（**免鉴权**）。
 *
 * ## 为什么不鉴权（以及凭什么安全）
 *
 * 与 codearts 完全同款（见 {@link handleCodeArtsCallback} 的说明）：浏览器是被
 * TRAE **重定向**过来的，带不了 `Authorization` 头，故改用 `state` 本身作为
 * 能力凭证 —— 32 字节 CSPRNG、绑定到一个**已经存在**的 `trae` 会话
 * （`kind === 'trae'`，供应商只来自会话载荷、**绝不**从 URL 取）、10 分钟过期。
 *
 * ## ⚠️ 与 codearts 的两处关键差异
 *
 * 1. **这里不换取凭据，只把材料写回会话。**
 *    TRAE 的 `ExchangeToken` 会**轮换** `refresh_token`（见 `trae.ts` 的
 *    {@link refresh}），而回调的 `ctx.waitUntil` 与面板轮询是**两个独立请求**。
 *    若两边都交换，第二次会用同一个旧 refreshToken 打上游 —— 必然失败，
 *    且可能把第一次拿到的凭据丢掉（`types.ts` 的「轮换型 refresh token 的
 *    操作纪律」）。codearts 能在回调里轮询是因为它的 ticket 换取是**幂等 GET**。
 * 2. **凭证材料必须落在会话里**（`callback` 字段），不能放模块内存 ——
 *    回调与轮询是两个 HTTP 请求，Workers 无跨请求内存（AGENTS.md §4.2）。
 *
 * ## 为什么不需要 `ctx.waitUntil`
 *
 * 这一程只做「解析 URL + 写一次 DO」，没有要等的上游请求，故同步完成即可。
 */
async function handleTraeCallback(
  env: Env,
  url: URL,
  path: string,
): Promise<Response> {
  // ── state：路径优先，其次 query ──
  let state = ''
  if (path.startsWith(`${TRAE_LOGIN_CALLBACK_PATH}/`)) {
    try {
      state = decodeURIComponent(path.slice(TRAE_LOGIN_CALLBACK_PATH.length + 1))
    } catch {
      return loginCallbackPage({
        status: 400,
        ok: false,
        title: '回调参数编码非法',
        detail: '回调路径中的 state 百分号编码无法解码。请在面板重新发起登录。',
      })
    }
  }
  const params = url.searchParams
  if (state === '') state = params.get('state') ?? ''

  // ⚠️ 最坏情况的剥离：若 TRAE 把凭证直接拼在了已有 query 后面，我们会解析出
  // `state = "<state>?refreshToken=…"`（与 codearts 的 `?secret=` 同型风险）。
  // 把 query 部分还原成可解析的 search，否则 state 找不到会话、
  // 而凭证又读不到 —— 表现为「回调页报会话不存在」。
  const questionMark = state.indexOf('?')
  let search = params
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    for (const [key, value] of inner) if (!search.has(key)) search.append(key, value)
    state = state.slice(0, questionMark)
  }

  // ⚠️ **诊断日志**（排查「登录后一直显示登录中」必需）。
  //
  // 要判断是「浏览器压根没回跳到我们」还是「回跳了但参数形态与预期不符」，
  // 必须能看见**实际收到的参数名**。
  //
  // ⚠️ 只记**参数名与长度**，不记 `refreshToken` / `userJwt` 的值 ——
  // 它们是能换取凭据的秘密，写进日志等于泄漏（日志会进面板、也可能被导出）。
  console.log(
    `[trae-callback] 收到回跳：route=${TRAE_LOGIN_CALLBACK_PATH} `
    + `params=[${[...search.keys()].join(',')}] stateLen=${state.length}`,
  )

  // 用户在 TRAE 页面上取消授权：不是错误，但要如实说明。
  const upstreamError = search.get('error') ?? search.get('error_code')
  if (upstreamError !== null && upstreamError !== '') {
    const description = search.get('error_description') ?? search.get('error_msg') ?? ''
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '授权未完成',
      detail: `TRAE 侧返回了错误：${upstreamError}${description === '' ? '' : `（${description}）`}。请在面板重新发起登录。`,
    })
  }

  if (state === '') {
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调参数不完整',
      detail: '这次跳转没有带上 state。请在面板重新发起登录；'
        + '若反复出现，请改用「粘贴凭据导入」。',
    })
  }

  const saved = await findLoginSession(env, state)
  // ⚠️ **必须**校验 kind：会话是「谁」只能由服务端记的载荷说了算。
  // 不校验就等于允许用任意 state 把凭据写进任意供应商的流程里。
  if (saved === undefined || saved.payload['kind'] !== 'trae') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话不存在或已过期',
      detail: '会话有效期 10 分钟（浏览器耗时过久会过期）。请回到面板重新点「发起登录」。',
    })
  }

  // ⚠️ 从**拼好的 search** 重建相对 URL 交给 provider 解析：这样上面剥离出来的
  // `state?refreshToken=…` 形态也能被正常解出（provider 只关心凭证参数）。
  const parsed = parseTraeCallback(`/login/trae/callback?${search.toString()}`)
  if (!parsed.ok) {
    // ⚠️ **必须把失败也写回会话**：否则面板只能一直等到超时，
    // 用户看到的是「一直在等待」，而真实原因是「上游换了流程」或「参数名变了」。
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
    const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)
    await pool.saveLoginSession(state, { ...saved.payload, failed: parsed.reason }, expiresAt)
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调无法解析',
      detail: `${parsed.reason}。请在面板重新发起登录；若反复出现，请改用「粘贴凭据导入」。`,
    })
  }

  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
  // ⚠️ 回写时必须用**会话原本的过期时刻**（载荷里自带的 `expiresAt`）。
  // 若写成 `Date.now() + TTL`，每次回跳都会把窗口续满 —— 一个被泄漏的 state
  // 就能被无限续期，能力凭证的窗口形同虚设（与 codearts 同款理由）。
  const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)
  await pool.saveLoginSession(
    state,
    { ...saved.payload, callback: parsed.info, callbackAt: Date.now() },
    expiresAt,
  )

  return loginCallbackPage({
    status: 200,
    ok: true,
    title: '授权完成，请回到面板',
    detail: '浏览器这一程已经走完。请切回管理面板（本页可以关闭），'
      + '凭据会自动加密保存到账号池。',
  })
}

/**
 * 完成一次 TRAE 浏览器登录：用回调写下的材料换凭据并落盘。
 *
 * ⚠️ **只有这里调 `ExchangeToken`**（回调只解析、不交换）—— 理由见
 * {@link handleTraeCallback} 的差异说明：该端点会轮换 refreshToken，
 * 两处都调会让第二次必然失败。
 *
 * ⚠️ 单次尝试（不是循环）：面板每 3 秒轮询一次，在这里空等会叠加成并发请求。
 */
async function pollTraeLogin(
  env: Env,
  saved: { realm: string; payload: Record<string, unknown> },
  state: string,
  now: number,
): Promise<Response> {
  const payload = saved.payload
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))

  // 终态失败：反复轮询不会有别的结果，如实复述原因（而不是让面板空等到超时）。
  const failed = sessionString(payload, 'failed')
  if (failed !== '') {
    return json({ done: false, status: 'failed', message: `TRAE 登录失败：${failed}` })
  }

  // 已有材料 ⇒ 只做「换凭据 + 落盘」，不再看浏览器那一程。
  // 还没有 ⇒ 说明回调尚未到达，如实告诉面板「等浏览器」。
  //
  // ⚠️ 换取失败**不写 `failed`**：`ExchangeToken` 的 5xx / 429 是瞬时的
  // （`traePostJson` 已标 `retryable`），写死会让用户必须重新发起登录；
  // 而面板会继续轮询，下一次很可能就成功。只有明确的 4xx 才值得记成终态。
  const material = payload['callback']
  if (material === undefined || typeof material !== 'object' || material === null) {
    return json({
      done: false,
      status: 'awaiting_browser',
      message: '等待浏览器完成授权…（登录后浏览器会跳到本服务的提示页，回到本面板即可）',
    })
  }

  const machineId = sessionString(payload, 'machineId')
  const deviceId = sessionString(payload, 'deviceId')
  if (machineId === '' || deviceId === '') {
    return json({
      done: false,
      status: 'failed',
      message: 'TRAE 登录失败：登录会话缺少 machine_id / device_id，请重新发起登录',
    })
  }

  let credential: ProviderCredential
  try {
    credential = await exchangeTraeCallback(
      material as never,
      { machineId, deviceId },
      { nowMs: now },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const terminal = error instanceof ProviderError && !error.retryable
    if (terminal) {
      const expiresAt = sessionNumber(payload, 'expiresAt') ?? (now + TRAE_LOGIN_STATE_TTL_MS)
      await pool.saveLoginSession(state, { ...payload, failed: message }, expiresAt)
      return json({ done: false, status: 'failed', message: `TRAE 登录失败：${message}` })
    }
    // 瞬时失败：如实回一句，会话保留，面板下一次轮询会重试。
    return json({ done: false, status: 'pending', message: `换取凭据失败，正在重试：${message}` })
  }

  const result = await persistProviderCredential(env, credential, now)
  // 落盘成功后才清会话：失败时保留，用户可继续轮询重试。
  await pool.removeLoginSession(state)
  return json(result)
}

/**
 * Worker 的 `fetch` 入口 —— **带兜底的异常边界**。
 *
 * ## 🔴 为什么必须包这一层（实测缺陷）
 *
 * 原先 `export default { fetch: handle }` 直接暴露业务函数，而 `handle`
 * **完全没有 try/catch**。于是任何一个未捕获的抛出（provider 里某个
 * 解析分支、DO RPC、上游返回了意外形状…）都会变成 Cloudflare 的
 * **裸 `error code: 1101`**：
 *
 * - 客户端只看到 `error code: 1101` + HTTP 500，**不知道发生了什么**；
 * - 我们这边也拿不到可读原因（日志里只有 CF 的内部码）；
 * - 实测触发场景：qoder 排队 3 轮耗尽后（约 122s）抛出的路径。
 *
 * ⚠️ 这与本项目「**绝不静默失败**」（§7.2）的纪律直接冲突 ——
 * `1101` 就是最彻底的静默失败：既没有原因，也没有可操作信息。
 *
 * 故这里加一层边界：把抛出转成**带可读原因**的 500 JSON，
 * 同时在日志里打出完整堆栈（`console.error` 会进 Workers Logs）。
 *
 * ⚠️ **只兜异常，不改行为**：正常路径一个字节都不受影响。
 */
/**
 * 渠道归属前缀（`/v1/models` 的 `name` 用）的**特例**。
 *
 * 这三家用短中文标签；其余家一律用供应商展示名（`Provider.name`，
 * 如 `Qoder (中国版)`），见 {@link channelLabelFor}。
 *
 * ⚠️ 早先只给这三家加前缀，理由是「其余家的 id 前缀已可读」—— 但客户端的
 * 模型选择器**只显示 `name`、不显示 id**（用户实测：Qoder 的模型只显示
 * `DeepSeek-Flash`，看不出是哪家、多少倍率；而多家都有同名模型）。
 */
const CHANNEL_LABEL: Record<string, string> = {
  buddy: '国内',
  workbuddy: '国际',
  aggregate: '聚合',
}

/** `/v1/models` 名称里的渠道标签：特例表优先，否则用供应商展示名。 */
function channelLabelFor(providerId: string): string | undefined {
  return CHANNEL_LABEL[providerId] ?? findProvider(providerId)?.name
}

/** 倍率的展示形态：去掉浮点尾巴（`0.30000000000000004` → `0.3`）。 */
function formatPriceFactor(value: number): string {
  return String(Number(value.toFixed(4)))
}

/**
 * `/v1/models` 条目的**客户端可读化**补全。
 *
 * ## 为什么必须做（用户实测反馈）
 *
 * 上游给的字段是 `contextWindow` / `maxOutput` / `supportsImage` / `credits`，
 * 这些**不是 OpenAI 标准字段**，绝大多数第三方客户端
 *（Cherry Studio / ChatBox / LobeChat / Open WebUI …）**直接忽略** ⇒
 * 表现为「多模态没标、上下文空白、看不到倍率、分不清国内/国际」。
 *
 * ## 两条补全路径（互补，不是二选一）
 *
 * 1. **`name` 承载**（零配置通用）：`name` 是**所有客户端都会显示**的字段，
 *    故把「国内/国际」与倍率写进去。这是覆盖面最广的一条。
 * 2. **OpenRouter 风格字段**（自动识别）：`context_length` /
 *    `top_provider` / `architecture.input_modalities` —— 识别这套约定的
 *    客户端可**自动**读到上下文与多模态，无需人工配置。
 *
 * ⚠️ **原有字段一个都不删**：既有客户端与面板仍按原字段读，
 *    本次只是**追加**。`credits` 保留（面板的「倍率」列在用）。
 *
 * ⚠️ `name` 的改动会影响面板的「名称」列（变长，且倍率与「倍率」列重复）——
 *    这是为了让**外部客户端**正确显示而付的代价，已与用户确认接受。
 */
function annotateModelEntry(
  entry: Record<string, unknown>,
  providerId: string,
  now = Date.now(),
): Record<string, unknown> {
  const ctx =
    typeof entry.contextWindow === 'number' && entry.contextWindow > 0
      ? entry.contextWindow
      : undefined
  const maxOut =
    typeof entry.maxOutput === 'number' && entry.maxOutput > 0 ? entry.maxOutput : undefined
  // ⚠️ 聚合是虚拟路由，**能力位要由聚合层如实给出**（`buildVirtualModels` 已按
  //    真实候选算好 `supportsImage`，见 `imageCapableOf`）。
  //    曾用 `|| providerId === AGGREGATE_PROVIDER_ID` 无条件放行 —— 那等于
  //    「所有聚合模型都支持图片」，与路由侧（带图请求只发给 `supportsImage` 的
  //    候选）自相矛盾：目录说支持、实际却回 `400 image_not_supported`。
  //    同步自上游 `916242d`。
  const acceptsImage = entry.supportsImage === true
  const isFree = entry.isFree === true

  // ── 路径 1：名称承载渠道 + 倍率 ──
  const label = channelLabelFor(providerId)
  const rawName =
    typeof entry.name === 'string' && entry.name !== ''
      ? entry.name
      : String(entry.id).split('/').slice(1).join('/')
  const parts: string[] = []
  if (label !== undefined) parts.push(label)
  parts.push(rawName)
  // 若供应商展示名本身已含 `· x0.75` / `· ×0.8` / `· 免费`（如 Raccoon / Loomy），避免重复再拼一份倍率后缀
  const alreadyHasPriceTag = /·\s*(?:免费|[x×]\s*[0-9.]+)/i.test(rawName)
  if (!alreadyHasPriceTag) {
    if (isFree) {
      parts.push('免费')
    } else {
      // 上游的 credits 形如 `x0.21` 或 `x0.34 credits`，只取数值部分
      const mu =
        typeof entry.credits === 'string' ? entry.credits.match(/x\s*([0-9.]+)/i)?.[1] : undefined
      if (mu !== undefined) {
        parts.push(`×${mu}`)
      } else if (typeof entry.priceFactor === 'number' && Number.isFinite(entry.priceFactor)) {
        // 没有 `credits` 字符串的家（qoder / trae / lobsterai / raccoon / loomy …）用数值倍率；0 = 免费
        parts.push(entry.priceFactor === 0 ? '免费' : `×${formatPriceFactor(entry.priceFactor)}`)
      }
    }
  }

  const out: Record<string, unknown> = { ...entry, name: parts.join(' · ') }

  // ── 路径 2：OpenRouter 风格字段 ──
  if (ctx !== undefined) {
    out.context_length = ctx
    out.top_provider = {
      context_length: ctx,
      ...(maxOut === undefined ? {} : { max_completion_tokens: maxOut }),
    }
  }
  out.architecture = {
    modality: acceptsImage ? 'text+image->text' : 'text->text',
    input_modalities: acceptsImage ? ['text', 'image'] : ['text'],
    output_modalities: ['text'],
  }

  // ── 路径 3：思考档位（与 workbuddy2api-hub 的 `/v1/models` 同名字段） ──
  //
  // ⚠️ DSH 的模型发现**只读** id / name / 上下文 / 输出上限，不读这些字段 ——
  // 它只给配置里声明了 `reasoningEfforts` 的模型开「推理努力」选择器，
  // 否则报「不支持推理努力」。面板「接入指南 → DSH」据这里生成那份声明。
  if (Array.isArray(entry.reasoningEfforts) && entry.reasoningEfforts.length > 0) {
    out.reasoning_efforts = entry.reasoningEfforts
  }
  if (typeof entry.defaultEffort === 'string' && entry.defaultEffort !== '') {
    out.reasoning_default_effort = entry.defaultEffort
  }
  if (typeof entry.canDisableThinking === 'boolean') out.reasoning_can_disable = entry.canDisableThinking

  // ── 路径 4：国内版 DeepSeek 峰谷时段标识与 WorkBuddy AI 免费模型独立窗口提示 ──
  const entryId = typeof entry.id === 'string' ? entry.id : ''
  if (providerId === DEFAULT_PROVIDER && isCnDeepseekModel(entryId)) {
    const p = getCnDeepseekPricingPeriod(now)
    out.pricing_period = {
      period: p.period,
      label: p.label,
      badge: p.badge,
      schedule: p.schedule,
      next_change_at: p.nextChangeAt,
    }
  }
  const freeHint = getWorkbuddyFreeWindowHint(providerId, entryId, typeof entry.isFree === 'boolean' ? entry.isFree : undefined)
  if (freeHint !== undefined) {
    out.free_window = {
      window_hours: freeHint.windowHours,
      estimated_tokens: freeHint.estimatedTokens,
      label: freeHint.label,
      hint: freeHint.hint,
    }
  }
  return out
}

/**
 * 拼 OAuth 回调地址时用的「对外基准地址」。
 *
 * 🔴 **绝不能直接用 `url.origin`**（2026-10-21 审查补，安全面专项）：
 * 它来自 `Host` + `x-forwarded-proto` 两个**客户端可控**的请求头。
 * 伪造 Host 就能把回调指到攻击者域，而 OAuth 回调里带着
 * 「换取上游凭据的能力凭证（secret）」—— 等于把账号送人。
 *
 * 优先 `PUBLIC_URL`；未设置才回落到请求 origin（单机场景），并打一次 warn。
 */
let warnedMissingPublicUrl = false
function publicOrigin(env: Env, url: URL): string {
  const configured = env.PUBLIC_URL?.trim()
  if (configured !== undefined && configured !== '') return configured.replace(/\/+$/, '')
  if (!warnedMissingPublicUrl) {
    warnedMissingPublicUrl = true
    console.warn(
      '⚠️ [安全] 未设置 PUBLIC_URL，OAuth 回调地址将按请求头 Host 拼接。'
        + '生产环境请设置 PUBLIC_URL，否则伪造 Host 可把回调指到他人域名。',
    )
  }
  return url.origin
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  try {
    const url = new URL(request.url)
    const isCors = isDataPlaneCorsPath(url.pathname)
    const cors = isCors ? await effectiveCors(env) : undefined
    if (cors !== undefined && request.method === 'OPTIONS') {
      return handleCorsPreflight(request, cors.origins, cors.maxAge)
    }
    const response = await handleInner(request, env, ctx)
    return cors !== undefined ? applyCorsHeaders(response, request, cors.origins) : response
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? (error.stack ?? '') : ''
    let pathname = '(bad url)'
    try {
      pathname = new URL(request.url).pathname
    } catch {}
    // ⚠️ 打完整堆栈进 Workers Logs（绝不打 Authorization / x-api-key）；对外固定文案 + traceId，不回显内部异常。
    console.error(`[unhandled] ${request.method} ${pathname} → ${message}\n${stack}`)
    const traceId = crypto.randomUUID().slice(0, 8)
    console.error(`[unhandled] traceId=${traceId}（对外不再回显内部原因）`)
    const errRes = new Response(
      JSON.stringify({
        error: {
          message: `服务内部错误，请稍后重试（如反复出现请把 traceId 反馈给我们：${traceId}）`,
          type: 'internal_error',
          code: 'internal_error',
          traceId,
        },
      }),
      { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
    )
    if (!isDataPlaneCorsPath(pathname)) return errRes
    const errCors = await effectiveCors(env).catch(() => ({ origins: resolveCorsOrigins(env), maxAge: CORS_DEFAULT_MAX_AGE }))
    return applyCorsHeaders(errRes, request, errCors.origins)
  }
}

/** 真正的业务路由（异常由上面的 {@link handle} 统一兜住）。 */
/** 安全读取账号备注，避免命中 Object.prototype 保留属性或方法。 */
function lookupAccountNote(notes: Record<string, string>, uid: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(notes, uid)) return undefined
  const val = notes[uid]
  return typeof val === 'string' && val !== '' ? val : undefined
}

async function handleInner(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (env && typeof env === 'object') {
    configureDeviceTokenEnv({
      staticToken: env.DEVICE_TOKEN ?? '',
      intlEnabled: parseEnabled(env.DEVICE_TOKEN_INTL, false),
      maxAgeSeconds: resolveDeviceTokenMaxAgeSeconds(env),
    })
  }
  const url = new URL(request.url)
  const path = url.pathname

  /**
   * 🔴 **全局请求体预检**（2026-10-21 审查补，安全面专项）。
   *
   * 放在**路由之前**、也放在**鉴权之前**：攻击者不需要有效密钥就能用巨体打满内存
   *（实测一条 120 MiB 让 RSS +322 MB），所以这道门不能等鉴权。
   *
   * ⚠️ 这只是**廉价预检**：`content-length` 可省略（chunked）或伪造。
   * 真正的防线是 `readJsonCapped`——边读边计数、超限立刻 cancel。
   * 两道一起才成立；只有这一道会被轻易绕过。
   */
  /**
   * 🔴 **`realm` 必须白名单**（2026-10-21 审查补，安全面专项）。
   *
   * 原来 `?realm=` 直接喂给 `env.ACCOUNT_POOL.idFromName(realm)`，**完全不校验**。
   * 而适配层的 `get()` 按名字**永久缓存**实例、并在 SQLite 里建行 ——
   * 于是任何一把有效密钥（哪怕配额最紧的子密钥）循环 `?realm=rand` 就能：
   *   每请求 +1 个常驻实例（16–30 KB，5 分钟才回收）+ SQLite 2 行（**只增不减**）
   * ⇒ 填满数据卷 ⇒ 全站 500。实测 400 个不同 realm 全部通过鉴权并落库。
   *
   * 放在**鉴权之前**：连无效密钥也不该有机会创建实例。
   * 只有两个合法分片（与 `scheduled()`/面板遍历的取值一致）。
   */
  const requestedRealm = url.searchParams.get('realm')
  if (requestedRealm !== null && requestedRealm !== 'cn' && requestedRealm !== 'global') {
    return json(
      {
        error: {
          message: `realm 只能是 cn 或 global（收到 ${JSON.stringify(requestedRealm)}）`,
          type: 'invalid_request_error',
        },
      },
      400,
    )
  }

  const declaredLength = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declaredLength) && declaredLength > MAX_IMPORT_BYTES) {
    return json(
      {
        error: {
          message: `请求体过大：${Math.round(declaredLength / 1024 / 1024)} MiB 超过上限`
            + `（普通接口 ${Math.round(MAX_REQUEST_BYTES / 1024 / 1024)} MiB、导入 ${Math.round(MAX_IMPORT_BYTES / 1024 / 1024)} MiB）`,
          type: 'payload_too_large',
        },
      },
      413,
    )
  }

  // ── 免鉴权：存活探针（不含任何敏感信息） ──
  if (path === '/healthz') {
    return json({ ok: true, service: 'free-llm-router' })
  }

  /**
   * 版本信息（**免鉴权**，但只有版本号，不含任何部署细节）。
   *
   * ## 为什么单独开一个端点
   *
   * 本地版用户需要知道两件事：
   * 1. **我现在是哪个版本** —— 出问题时好报给我们；
   * 2. **有没有新版** —— 否则他们永远是拿到包那天的那一版。
   *
   * ⚠️ 只回版本号与仓库地址，**不回**任何配置、密钥、账号信息。
   * ⚠️ 免鉴权是刻意的：登录页就要显示版本（那时还没有密钥）。
   */
  if (path === '/version') {
    return json({
      name: 'free-llm-router',
      version: APP_VERSION,
      /**
       * ⚠️ 指向**我们自己的仓库**（origin = NandaNg314/free-llm-router），
       * 不是上游。
       *
       * 为什么重要：本地版用户查新版、报问题、看更新说明，看的都该是
       * **实际发布这套代码的地方**。指到上游会让用户拿着我们的版本号去
       * 对别人的更新日志 —— 版本号对不上，问题也提到错的地方。
       */
      repo: 'https://github.com/NandaNg314/free-llm-router',
    })
  }

  // ── 管理面板静态资源（**免鉴权**，但统统加安全响应头） ──
  // ⚠️ 为什么页面可以免鉴权：它不含任何敏感信息（不知道有哪些账号、也不知道 token）。
  // 真正的数据都在 /admin/* 与 /v1/* 后面，一律要 Bearer 密钥。
  // 页面把口令存 localStorage、每个请求带 Authorization 头 ——
  // 刻意不用 cookie（cookie 会自动附带，需要额外 CSRF 防护；Authorization 头不会）。
  const asset = panelAsset(path)
  if (asset !== undefined) {
    const headers = {
      ...securityHeaders(),
      'content-type': asset.contentType,
      'cache-control': asset.cacheControl,
      etag: asset.etag,
      'x-robots-tag': 'noindex, nofollow',
    }
    // ⚠️ 支持条件请求：内容没变就回 304（省流量），变了才回全量。
    // 这正是 `no-cache` 能成立的前提 —— 没有 ETag 的 `no-cache` 等于每次全量重下。
    const inm = request.headers.get('if-none-match')
    if (inm !== null && inm === asset.etag) {
      return new Response(null, { status: 304, headers })
    }
    return new Response(asset.body, { status: 200, headers })
  }
  // 旧版独立登录页已并入单页面板（未登录时面板自己显示登录表单）——旧书签直接跳过去。
  if (path === '/login' || path === '/login/') {
    return new Response(null, { status: 302, headers: { ...securityHeaders(), 'x-robots-tag': 'noindex, nofollow', location: '/panel/' } })
  }
  // `/panel/*` 下不存在的文件直接 404（面板用 hash 路由，不需要服务端回落到 index.html）。
  // ⚠️ 不能落进下面的鉴权分支：那会对一个静态路径返回 401 JSON，让人误以为是密钥问题。
  // 只拦带尾斜杠的子路径；`/panel` 本身在下面 302 到 `/panel/`。
  if (path.startsWith('/panel/')) {
    return new Response('Not Found', {
      status: 404,
      headers: { ...securityHeaders(), 'x-robots-tag': 'noindex, nofollow', 'content-type': 'text/plain; charset=utf-8' },
    })
  }

  // ── /favicon.ico：返回站点图标（回落 204） ──
  //
  // ⚠️ 浏览器对**每个**页面都会自动请求 `/favicon.ico`（无需 `<link>`）。
  // 此前这个路径落进了下面的鉴权分支：未登录时返回 **401 JSON** ——
  // 浏览器控制台凭空多一条错误。现在优先返回嵌入的 SVG 图标；
  // 图标缺失时回落 204 No Content（合法、无内容、无副作用、不暴露信息）。
  if (path === '/favicon.ico') {
    const icon = panelAsset('/panel/favicon.svg')
    if (icon !== undefined) {
      return new Response(icon.body, {
        status: 200,
        headers: {
          ...securityHeaders(),
          'content-type': icon.contentType,
          'cache-control': 'no-cache',
          'x-robots-tag': 'noindex, nofollow',
        },
      })
    }
    return new Response(null, { status: 204, headers: securityHeaders() })
  }

  // 老的 /panel 前缀（无尾斜杠）重定向到带斜杠，避免相对路径解析错误
  if (path === '/panel') {
    return new Response(null, { status: 302, headers: { 'x-robots-tag': 'noindex, nofollow', location: '/panel/' } })
  }

  // ── ZCode 阿里云验证码独立承载页（免鉴权，独立隔离 CSP） ──
  if (path === ZCODE_CAPTCHA_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
    return new Response(request.method === 'HEAD' ? null : renderZcodeCaptchaHtml(), {
      status: 200,
      headers: zcodeCaptchaHeaders('text/html; charset=utf-8'),
    })
  }
  if (path === ZCODE_CAPTCHA_JS_PATH && (request.method === 'GET' || request.method === 'HEAD')) {
    return new Response(request.method === 'HEAD' ? null : renderZcodeCaptchaJs(), {
      status: 200,
      headers: zcodeCaptchaHeaders('application/javascript; charset=utf-8'),
    })
  }

  // ── CodeArts 浏览器登录回调（**免鉴权**，见 handleCodeArtsCallback 的说明） ──
  //
  // ⚠️ 必须放在下面的鉴权检查**之前**：浏览器是被华为重定向过来的，
  // 带不了 `Authorization` 头。安全性由 `state`（32 字节 CSPRNG + 10 分钟 TTL
  // + 绑定 codearts 会话）保证，不靠密钥。
  if (path === CODEARTS_LOGIN_CALLBACK_PATH || path.startsWith(`${CODEARTS_LOGIN_CALLBACK_PATH}/`)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET', ...securityHeaders() } })
    }
    return await handleCodeArtsCallback(env, ctx, url, path)
  }

  // ── TRAE 浏览器登录回调（**免鉴权**，见 handleTraeCallback 的说明） ──
  //
  // ⚠️ 与 codearts 同款，必须在鉴权检查**之前**：浏览器是被 TRAE 重定向过来的。
  // 安全性由 `state`（32 字节 CSPRNG + 10 分钟 TTL + 绑定 trae 会话）保证。
  if (path === TRAE_LOGIN_CALLBACK_PATH || path.startsWith(`${TRAE_LOGIN_CALLBACK_PATH}/`)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET', ...securityHeaders() } })
    }
    return await handleTraeCallback(env, url, path)
  }

  // ── 其余一律鉴权 ──
  //
  // ## 🔴 两条身份通道（主密钥 vs 子密钥）
  //
  // 主密钥（`API_KEY`）能进 `/admin/*` 与 `/v1/*`；**子密钥只能进 `/v1/*`**。
  //
  // ⚠️ 为什么必须在这里分流、而不是在 `authorized()` 里一并放行：
  // 子密钥是"发给外部调用方的受限凭证"，它若能进 `/admin/*`，就能
  // **自己给自己扩容**（改写自己的 limits）、列出别人的 Key、读账号凭据 ——
  // 那等于把"受限"两个字作废。
  //
  // ⚠️ 判定顺序刻意为「主密钥优先」：子密钥路径要打一次 DO（查哈希），
  // 主密钥不用。日常运维走的是主密钥，不该为子密钥的选择付代价。
  const isDataPlane = isDataPlaneAuthPath(path)
  /**
   * 🔴 **子密钥记录必须提到外层作用域**（2026-10-21 审查补，M6 指出高危）。
   *
   * 原来 `sub` 只活在下面这个 `if` 块里，而模型白名单**必须等请求体解析完**
   * （那一刻才知道 `model`）才能判 ⇒ 块外的代码拿不到 `record` ⇒
   * 校验点**根本无处安放**，于是从来没有被校验过。
   */
  /**
   * 🔴 **鉴权失败限速**（2026-10-21 审查补，安全面专项）。
   *
   * 全仓原本没有入站限流：实测 **200 个乱猜 Bearer 并发打完只要 179 ms**
   *（≈1100 rps，全部 401、无 429、无延时），而每个请求都要一次 SHA-256 + 一次
   * DO/SQLite 查询。两条利用路径：在线爆破弱主密钥；无凭据打满 CPU。
   *
   * 判据是「**失败次数**」而非总流量 —— 正常客户端几乎不会鉴权失败，
   * 所以误伤面最小；且鉴权成功会把该 IP 的计数清零（防爆破不能变成拒绝服务）。
   */
  const clientIp = clientIpOf(request)
  const limitScope = isDataPlane ? 'data' : 'admin'
  const blocked = authBlocked(clientIp, undefined, limitScope)
  if (blocked.limited) {
    return json(
      {
        error: {
          message: `鉴权失败次数过多，请 ${Math.ceil(blocked.retryAfterMs / 1000)} 秒后重试`,
          type: 'rate_limit_error',
        },
      },
      429,
      { 'retry-after': String(Math.ceil(blocked.retryAfterMs / 1000)) },
    )
  }

  let subkeyRecord: ApiKeyRecord | undefined
  if (!(await authorized(request, env))) {
    // 不是主密钥 ⇒ 只有在 `/v1/*` 与 `/mcp` 数据面上才尝试子密钥（同时兼容 Bearer 与 `x-api-key`）。
    if (!isDataPlane) {
      noteAuthFailure(clientIp, undefined, 'admin')
      return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
    }
    // ⚠️ 此时还不知道模型，先传空串跳过模型检查；真正的模型校验在
    // 拿到请求体之后（见下方 `/v1/chat/completions`、`/v1/messages`、`/v1/responses` 等分支）。
    // 仅对只读 `GET /v1/balance-summary` 支持 `?key=<key>`（若与请求头不一致已在 resolveRequestApiKey 中拒绝）。
    const isBalanceSummaryGet = request.method === 'GET' && path === '/v1/balance-summary'
    const sub = await authenticate(request, env, '', {
      allowXApiKey: true,
      allowQueryKey: isBalanceSummaryGet,
      // 非只读查询在 DO 串行临界区内原子校验并预占一次请求名额（消除并发 TOCTOU 击穿 maxRequests）。
      reserveRequest: !isBalanceSummaryGet,
    })
    if (sub.kind === 'none') {
      noteAuthFailure(clientIp, undefined, 'data')
      return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
    }
    if (sub.kind === 'subkey-denied') {
      // 严禁被拒子密钥（disabled/expired/ip/quota）清零失败计数，避免攻击者借此无限绕过限流。
      // ⚠️ 429 用于配额（可重试），403 用于 IP/模型范围（换 Key 才行）。
      return json({ error: { message: sub.reason, type: 'permission_error' } }, sub.status)
    }
    // 仅子密钥鉴权且放行成功后清零 `'data'` 桶，绝不清零 `'admin'` 桶。
    noteAuthSuccess(clientIp, 'data')
    if (sub.kind === 'subkey') {
      subkeyRecord = sub.record
      registerSubkeyUsage(ctx, sub.record, clientIpOf(request))
    }
  } else {
    noteAuthSuccess(clientIp, 'admin')
    noteAuthSuccess(clientIp, 'data')
  }

  // ── 登录：发起（返回授权 URL 给前端/用户） ──
  if (path === '/admin/login/start' && request.method === 'POST') {
    const body = await request.json().catch(() => undefined) as BuddyLoginInput | undefined
    return startBuddyLogin(env, body ?? {})
  }

  if (path === '/admin/login/poll' && request.method === 'GET') {
    const state = url.searchParams.get('state')
    if (!state) return json({ error: { message: 'state 必填' } }, 400)
    const saved = await findLoginSession(env, state)
    if (!saved || (saved.payload.kind !== undefined && saved.payload.kind !== 'buddy')) {
      return json({ error: { message: '授权会话不存在或已过期，请重新发起登录', type: 'unknown_state' } }, 404)
    }
    return pollBuddyLogin(env, state, saved)
  }

  // ── 删除账号（连带凭据；不可逆，故要求显式确认字段） ──
  // ── 按账号启用/停用（面板的「停用 / 启用」按钮） ──
  //
  // ⚠️ 与 `/admin/accounts/remove` 的区别：这个**可逆**，故**不需要 confirm**。
  // 用户点错了再点一次就好，加确认反而烦。
  /**
   * 单账号的**防封覆盖**（`/admin/accounts/safety`）。
   *
   * ## 为什么是账号级（用户 2026-10-22 要求）
   *
   * 用户原话：「我希望这个功能放到账号那里，因为我目前只是不想给 qd 限制，
   * 防封开关也是，我希望我可以每个账号不同设置」。
   *
   * 不同上游的风控模型完全不同（`workbuddy` 要伪装、`qodercn` 用官方凭据
   * 实测 20 并发零损伤），一个全局开关只能让两边互相迁就。
   *
   * ## 协议
   *
   * - 字段**不出现** ⇒ 保持原样（与 `setSafetyConfig` 同一纪律）；
   * - 字段给 `null` ⇒ **删除该覆盖**，回到「沿用全局」；
   * - 字段给值 ⇒ 覆盖（`0` / `false` 是合法值，不是「没设置」）。
   *
   * ⚠️ 返回体里带上 `effective`（合并后的**实际生效**值）：
   * 面板据此回显，用户能直接看到「这个号现在到底受不受限制」，
   * 而不是自己去推断全局值加覆盖的结果。
   */
  if (path === '/admin/accounts/safety' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: unknown; realm?: unknown; patch?: unknown
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填', type: 'invalid_request_error' } }, 400)
    }
    if (body.patch === null || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
      return json({ error: { message: 'patch 必须是对象', type: 'invalid_request_error' } }, 400)
    }
    const realm = typeof body.realm === 'string' && body.realm !== '' ? body.realm : 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const result = await pool.setAccountSafety(body.uid, body.patch as Record<string, unknown>)
    if (result === undefined) {
      return json({ error: { message: '账号不存在', type: 'not_found' } }, 404)
    }
    // 合并后的实际生效值（面板回显用）
    const effective = resolveSafetyFor(await pool.getSafetyConfig(), result.override)
    return json({
      ok: true,
      uid: body.uid,
      realm,
      override: result.override,
      effective,
      // ⚠️ 越界字段**必须如实回报**，不能静默忽略 ——
      // 静默会让用户以为「已经设上了」，而这个开关的意义就是控制行为。
      ...(result.rejected.length > 0 ? { rejected: result.rejected } : {}),
    })
  }

  /** 读单账号的防封覆盖 + 实际生效值（面板打开弹窗时用）。 */
  if (path === '/admin/accounts/safety' && request.method === 'GET') {
    const uid = url.searchParams.get('uid') ?? ''
    if (uid === '') {
      return json({ error: { message: 'uid 必填', type: 'invalid_request_error' } }, 400)
    }
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const account = accounts.find((a) => a.uid === uid)
    if (account === undefined) {
      return json({ error: { message: '账号不存在', type: 'not_found' } }, 404)
    }
    const global = await pool.getSafetyConfig()
    return json({
      ok: true,
      uid,
      realm,
      override: account.safetyOverride ?? {},
      global,
      effective: resolveSafetyFor(global, account.safetyOverride),
    })
  }


  if (path === '/admin/accounts/toggle' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string; realm?: string; disabled?: boolean
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    if (typeof body.disabled !== 'boolean') {
      return json({ error: { message: 'disabled 必须是布尔值' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const ok = await pool.setAccountDisabled(body.uid, body.disabled, Date.now())
    if (!ok) return json({ error: { message: '账号不存在' } }, 404)
    return json({ ok: true, uid: body.uid, disabled: body.disabled, realm })
  }

  /**
   * 手动刷新余额快照（`POST /admin/accounts/balance`）。
   *
   * ## 为什么需要这个端点
   *
   * 余额由 cron **每小时**刷一次。但用户点开面板时想要的是**此刻**的数字，
   * 而「刚签到完 / 刚充了额度 / 刚被扣了一大笔」这三种场景下等一小时太久。
   *
   * ⚠️ 与 cron 用**同一段逻辑**（`refreshAccountBalances`）：
   * 两处各写一份必然慢慢分叉（本项目已吃过「只修一半」的亏多次）。
   *
   * ⚠️ 上游是**只读**的（`billing/meter/get-user-resource`，不消耗配额），
   * 但**本地会写状态**：余额三元组 + 采样史（`updateBalance`），
   * 以及「余额恢复 ⇒ 解冻 hard 冷却」（`clearHardIfRecovered`，**只清这一维**）。
   * 原注释写的是「不改任何账号状态」—— 那是 `clearHardIfRecovered` 落地前的说法，
   * 已不成立；留着会让下一个人以为调它不会影响选号。
   */
  if (path === '/admin/accounts/balance' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; uid?: string }
    const now = Date.now()
    const singleUid = typeof body.uid === 'string' && body.uid !== ''
    const realms = typeof body.realm === 'string' && body.realm !== '' ? [body.realm] : ['cn', 'global']
    const results: Array<{ uid: string; provider: string; ok: boolean; credits?: number; error?: string }> = []

    for (const realm of realms) {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const accounts = await pool.listAccounts(realm, now)
      for (const account of accounts) {
        if (singleUid && account.uid !== body.uid) continue
        if (!singleUid && (account.disabled || account.needsRelogin === true || account.nonRenewable === true)) {
          continue
        }
        const providerId = account.provider ?? DEFAULT_PROVIDER
        // ⚠️ 同 cron：buddy 必须用绑定版（它的 balance 闭包依赖 env）。
        const template = findProvider(providerId)
        const provider = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : template
        // 没有余额端点的家如实跳过，不编造 0。
        if (provider?.balance === undefined) {
          results.push({ uid: account.uid, provider: providerId, ok: false, error: '该供应商无余额端点' })
          continue
        }
        try {
          const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
          if (credential === undefined) {
            results.push({ uid: account.uid, provider: providerId, ok: false, error: '凭据不可读' })
            continue
          }
          // 静态 API Key（如 Gemini 官方 AIzaSy...）无在线余额端点：全量扫描直接静默跳过，单 uid 指定时如实说明
          if (credential.extras?.['authMode'] === 'api_key') {
            if (singleUid) {
              results.push({ uid: account.uid, provider: providerId, ok: false, error: '静态 API Key 无在线余额端点' })
            }
            continue
          }
          const { credential: activeCred, value: b } = await withRefreshRetry(
            env,
            pool,
            providerId,
            account.uid,
            account.realm,
            credential,
            (c) => provider.balance!(c, AbortSignal.timeout(20_000)),
          )
          await pool.noteAuthSuccess(account.uid).catch(() => undefined)
          const paid = extractPaidStatusFromSummary(b) ?? extractPaidStatusFromSummary(activeCred)
          await pool.updateBalance(account.uid, now, {
            credits: b.total,
            expiring: b.expiring,
            earliestExpiry: b.earliestExpiry,
            packages: b.packages,
            unit: b.unit,
            ...(typeof paid === 'boolean' ? { isPaid: paid } : {}),
          })
          // 🔴 余额恢复 ⇒ 解冻 `hard`（402 余额耗尽）冷却。**必须显式调用**：
          // `updateBalance` 刻意只写额度、不碰惩罚态（见该方法注释），
          // 所以「充值后自动恢复」这件事此前全仓从未实现 —— 用户充了钱仍被锁到次日 04:00。
          // ⚠️ 只清这一维（breaker/soft/restricted 各有各的现实原因，见 `clearHardIfRecovered`）。
          // ⚠️ 失败**不改变**余额刷新结论（余额已经落盘了），故单独兜住并留痕。
          await pool.clearHardIfRecovered(account.uid, b.total, now).catch((error: unknown) => {
            console.warn('[balance] 解冻 hard 冷却失败：', error instanceof Error ? error.message : String(error))
          })
          results.push({ uid: account.uid, provider: providerId, ok: true, credits: b.total })
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error)
          if (providerId !== DEFAULT_PROVIDER && shouldMarkNeedsReloginForRefresh(providerId, error)) {
            await pool
              .markNeedsRelogin(
                account.uid,
                errMsg,
                now,
                isRefreshRevokedError(error) ? { nonRenewable: true, refreshRevoked: true } : { nonRenewable: true },
              )
              .catch(() => false)
          }
          // ⚠️ 失败**不写 0**：查不到 ≠ 没钱了。
          results.push({
            uid: account.uid,
            provider: providerId,
            ok: false,
            error: errMsg.slice(0, 160),
          })
        }
      }
    }

    return json({ ok: true, refreshed: results.filter((r) => r.ok).length, results })
  }

  if (path === '/admin/accounts/remove' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { uid?: string; realm?: string; confirm?: boolean }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    // ⚠️ 删除不可逆，要求显式 confirm —— 防手滑把账号删了
    if (body.confirm !== true) {
      return json(
        { error: { message: '删除不可逆，需在请求体里带 "confirm": true', type: 'confirm_required' } },
        400,
      )
    }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const local = realm === 'cn' && (await pool.getAccount(body.uid))?.provider === 'buddy'
    await pool.removeCredential(body.uid)
    await pool.removeAccount(body.uid)
    if (local) clearDeviceToken({ uid: body.uid })
    return json({ ok: true, removed: body.uid, realm })
  }

  // ── 按供应商发起设备码登录 ──
  //
  // ⚠️ 只有**导出完整登录流程**（start + poll 两个函数）的供应商能走这里。
  // 其余家即便声明了 `login: true` 也无法从本服务发起 —— 见各 provider 的
  // `capabilities.loginBlockedReason`（这是刻意如实声明的，不是遗漏）。
  if (path === '/admin/providers/login/start' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      provider?: string; realm?: string; phone?: string
      /**
       * 登录方式（仅 loomy 用）：`'wechat'` 走微信扫码，缺省走短信。
       *
       * ⚠️ 两种方式**都可行**（微信流程全是出站 HTTPS）——
       * 见 `providers/loomy.ts` 的 `capabilities.login` 注释（那里更正过
       * 一条「微信不可行」的错误判断）。
       */
      mode?: string
      /** ZCode 登录 OAuth 渠道：`bigmodel` / `zai` / `zai_cn`（缺省 `bigmodel`）。 */
      authProvider?: string
      channel?: string
    }
    if (body.provider === 'buddy') return startBuddyLogin(env, body)
    const providerId = body.provider ?? ''
    // ⚠️ 能力声明为 login:false 的家（codearts/trae/lobsterai/minimax 等）不得从 API
    // 发起登录：面板已按 capabilities.login 隐藏入口，但直接调端点仍会走进历史遗留分支，
    // 产生「声明不可行却看起来能发起」的不一致。
    const declared = findProvider(providerId)
    if (declared !== undefined && declared.capabilities.login === false) {
      return json(
        {
          error: {
            message: declared.capabilities.loginBlockedReason
              ?? `供应商「${providerId}」不支持从本服务发起登录，请导入凭据`,
            type: 'login_not_supported',
          },
        },
        403,
      )
    }
    // ⚠️ 会话分片必须与**账号将要落入的分片**一致，否则轮询时找不到会话
    //（轮询按 realm 逐个分片查，见 `/admin/providers/login/poll`）。
    const loginRealm = providerId === WORKBUDDY_INTL.id ? 'global' : (body.realm ?? 'cn')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(loginRealm))

    // ── Qoder（国际版 / 中国版：协议同一份，仅产品配置不同）──
    //
    // ⚠️ 两个变体走**同一段**处理逻辑，只把 variant 传下去 ——
    // 参考实现明确记录「不存在『CN 要另写一份协议』的情况」
    //（\`qoder-product.ts:176-180\`），复制一份实现会让每个已记录的缺陷修两遍。
    //
    // ⚠️ 会话里必须记下 variant（\`session.productId\`）：轮询时
    // \`pollQoderLogin\` 靠它重建产品配置（token 端点与 clientId 都不同），
    // 丢了就会拿中国版的票去国际版换令牌 —— 那是必然失败且报错难懂。
    if (providerId === 'qoder' || providerId === 'qodercn' || providerId === 'qwenwork' || providerId === 'qwenwork-intl') {
      const { startQoderLogin } = await import('./providers/qoder.js')
      const variant = providerId
      const session = await startQoderLogin(variant)
      const state = crypto.randomUUID()
      // 会话存 DO（**不返回 verifier 给前端**：那是换取令牌的秘密）
      await pool.saveLoginSession(
        state,
        { provider: variant, kind: 'qoder', session },
        Date.now() + 15 * 60 * 1000,
      )
      return json({ ok: true, provider: variant, state, authUrl: session.loginUrl })
    }
    // ── comate（百度文心快码）：官方设备授权轮询 ──
    if (providerId === 'comate') {
      const { startComateLogin } = await import('./providers/comate.js')
      const session = startComateLogin()
      const state = crypto.randomUUID()
      const expiresInMs = 3 * 60_000
      await pool.saveLoginSession(
        state,
        { provider: 'comate', kind: 'comate', session, createdAt: Date.now() },
        Date.now() + expiresInMs + 30_000,
      )
      return json({ ok: true, provider: 'comate', state, authUrl: session.authUrl, expiresInMs })
    }
    // ── catpaw（美团妙手）：官方网页 poll-token 通道 ──
    if (providerId === 'catpaw') {
      const { startCatPawLogin } = await import('./providers/catpaw.js')
      try {
        const session = await startCatPawLogin(AbortSignal.timeout(15_000))
        const state = crypto.randomUUID()
        const expiresInMs = 3 * 60_000
        await pool.saveLoginSession(
          state,
          { provider: 'catpaw', kind: 'catpaw', session, createdAt: Date.now() },
          Date.now() + expiresInMs + 30_000,
        )
        return json({ ok: true, provider: 'catpaw', state, authUrl: session.authUrl, expiresInMs })
      } catch (error) {
        return jsonError(502, error instanceof Error ? error.message : String(error), 'login_start_failed')
      }
    }
    if (providerId === 'zcode') {
      const { startZcodeLogin, normalizeZcodeAuthProvider } = await import('./providers/zcode.js')
      const authProvider = normalizeZcodeAuthProvider(body.authProvider ?? body.channel ?? body.mode)
      const flow = await startZcodeLogin(AbortSignal.timeout(20_000), { authProvider })
      const state = crypto.randomUUID()
      const now = Date.now()
      const expiresInMs = typeof flow.expiresAt === 'number' && flow.expiresAt > 0
        ? Math.max(60_000, Math.min(15 * 60_000, flow.expiresAt * 1000 - now))
        : 15 * 60_000
      await pool.saveLoginSession(
        state,
        { provider: 'zcode', kind: 'zcode', requestedProvider: authProvider, step: 'login', flow },
        now + expiresInMs + 30_000,
      )
      return json({
        ok: true,
        provider: 'zcode',
        state,
        authUrl: flow.authorizeUrl,
        expiresInMs,
        authProvider: flow.authProvider ?? authProvider,
        step: 'login',
      })
    }
    // ── codearts（华为云码道）：浏览器回跳式 ticket 流程 ──
    //
    // ⚠️ 与其它家**不同**的地方（也是本分支存在的理由）：回调不是本机端口，
    // 而是**本服务自己的 URL**（`auth_callback_url` 是通用参数，
    // 参考实现 `login.ts:26` 填的是 `http://127.0.0.1:<port>/authentication`）。
    // ⚠️ **未实测**：华为是否接受非 localhost 的 callback。见 codearts.ts 文件头。
    //
    // `state` 用 32 字节 CSPRNG（不是 randomUUID）：它是这条免鉴权路径上
    // **唯一**的能力凭证 —— 谁拿到 state，谁就能把浏览器的回跳绑到该会话。
    // 它同时用于「回调 URL 的路径段」与「登录会话主键」，两者必须是**同一个值**。
    if (providerId === 'codearts') {
      const ticketId = crypto.randomUUID()
      const state = generateCodeArtsLoginState()
      // 回调地址取**本次请求的 origin** —— 自定义域与 workers.dev 都自动正确。
      const callbackUrl = buildCodeArtsCallbackUrl(publicOrigin(env, url), state)
      const { loginUrl } = buildCodeArtsLoginUrl(callbackUrl, ticketId)
      const expiresAt = Date.now() + CODEARTS_LOGIN_STATE_TTL_MS
      // ⚠️ `expiresAt` 也存进载荷：回调回写 secret 时要沿用它（否则每次回跳
      // 都会把窗口续满，`getLoginSession` 不回传 expires_at，见 store/db.ts:128）。
      await pool.saveLoginSession(
        state,
        {
          provider: 'codearts',
          kind: 'codearts',
          realm: loginRealm,
          ticketId,
          callbackUrl,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'codearts',
        state,
        authUrl: loginUrl,
        callbackUrl,
        realm: loginRealm,
        expiresInMs: CODEARTS_LOGIN_STATE_TTL_MS,
      })
    }
    // ── trae（字节 TRAE）：浏览器回跳 + ExchangeToken ──
    //
    // 与 codearts 同型（回调指向**本服务自己的 URL**），但有两处必须照抄的差异：
    //
    // 1. `machine_id` / `device_id` 必须**本次生成并持久化进凭据**
    //    （`trae.ts:17-19`）：它们是设备指纹与签到设备号，且 `device_id`
    //    **逐账号必须互异**（同一天两个账号共用会被「该设备已签到」拦截）。
    //    两者都是 **32 位 hex** —— 不是 16 位纯数字（那是 CodeBuddy 的格式）。
    // 2. `auth_callback_url` 必须是**我们自己的 URL**。参考实现写死
    //    `http://127.0.0.1:18080/authorize`（`trae-oauth.ts:4-11`），那是宿主的
    //    限制；该参数由我们构造并随登录 URL 一起发给 TRAE。
    //    ⚠️ **未验证**：TRAE 是否接受非 localhost 的回调地址 —— 见 trae.ts 文件头。
    //
    // `state` 用 32 字节 CSPRNG（不是 randomUUID）：它是这条免鉴权路径上
    // **唯一**的能力凭证 —— 谁拿到 state，谁就能把浏览器的回跳绑到该会话。
    // 它同时是「回调 URL 的路径段」与「登录会话主键」，必须是**同一个值**。
    if (providerId === 'trae') {
      const state = generateTraeLoginState()
      const machineId = generateMachineId()
      const deviceId = generateDeviceId()
      // 回调地址取**本次请求的 origin** —— 自定义域与 workers.dev 都自动正确。
      const callbackUrl = buildTraeCallbackUrl(url.origin, state)
      const authUrl = buildTraeLoginURL(machineId, deviceId, callbackUrl)
      const expiresAt = Date.now() + TRAE_LOGIN_STATE_TTL_MS
      // ⚠️ `expiresAt` 也存进载荷：回调回写凭证时要沿用它（否则每次回跳都会把
      // 窗口续满 —— `getLoginSession` 不回传 expires_at，见 store/db.ts:128）。
      await pool.saveLoginSession(
        state,
        {
          provider: 'trae',
          kind: 'trae',
          realm: loginRealm,
          machineId,
          deviceId,
          callbackUrl,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'trae',
        state,
        authUrl,
        callbackUrl,
        realm: loginRealm,
        expiresInMs: TRAE_LOGIN_STATE_TTL_MS,
      })
    }
    // ── raccoon（商汤小浣熊）：微信扫码，二维码由**本服务**渲染 ──
    //
    // ⚠️ 与其余家最关键的不同：**没有「服务端下发二维码」这一步**。
    // `qrcode_code` 是**客户端自造**的 32 位 hex（参考实现
    // `src/raccoon-oauth.ts:112-118`），二维码内容是我们自己拼的公开登录页
    //（`buildQrLoginUrl`），服务端只在轮询时认这个 code。
    //
    // 故这条流程**不需要用户点开任何外部链接**：面板直接内联 SVG，
    // 用户用微信扫即可 —— 比「打开浏览器 → 登录 → 回跳」的家更省事。
    //
    // 为什么值得做（用户诉求）：本地 DSH 客户端与本服务此前**共用同一份凭据文件**，
    // 而 raccoon 的 `refresh_token` 是**一次性轮换**的 —— 两边互相续期会把对方顶掉，
    // 账号「用一天就废」。本服务自己扫码后即拥有独立凭据，两边不再打架。
    //
    // ⚠️ 会话存 `cn` 分片：raccoon 的凭据不带 `extras.realm`，
    // 与 buddy 同属国内分片（见 `realmForProvider`）。
    if (providerId === 'raccoon') {
      const { startRaccoonQrLogin } = await import('./providers/raccoon.js')
      const started = await startRaccoonQrLogin(AbortSignal.timeout(15_000))
      const expiresInMs = started.expiresInSec !== undefined
        ? started.expiresInSec * 1000
        : RACCOON_LOGIN_STATE_TTL_MS
      const state = crypto.randomUUID()
      await pool.saveLoginSession(
        state,
        {
          provider: 'raccoon',
          kind: 'raccoon',
          realm: loginRealm,
          // ⚠️ 存服务端签发的 `qrcode_code`（`qr-...`）：轮询时原样回传
          qrCode: started.code,
          createdAt: Date.now(),
        },
        // 会话存储多留 30 秒宽限，避免服务端刚好过期时先被本地删掉会话导致前端看不到明确过期文案
        Date.now() + expiresInMs + 30_000,
      )
      return json({
        ok: true,
        provider: 'raccoon',
        state,
        // 面板把 `qrSvg` 直接插进 DOM（无需前端 QR 库）；`qrUrl` 供「复制链接」兜底。
        qrSvg: started.qrSvg,
        qrUrl: started.qrUrl,
        realm: loginRealm,
        expiresInMs,
      })
    }
    // ── cline：WorkOS 设备码（**用户码**式，不是扫码也不是回跳） ──
    //
    // ⚠️ 与其余家的关键不同：授权页要用户**手输一个 user code**，
    // 故返回体里带 `userCode`（面板必须显眼地展示它，而不是只给一个链接）。
    //
    // 三步协议（`src/providers/cline.ts` 的「设备码登录」小节，
    // 原始依据 `deepseek-harness-codearts/src/cline-oauth.ts:18-38`）：
    // ① 拿设备码 → ② 轮询 WorkOS token → ③ 注册成 Cline 自己的 token。
    // **第 ③ 步不能省**：WorkOS 的 token 只是「证明你是谁」。
    //
    // ⚠️ 会话里的 `intervalMs` / `nextPollAt` / `deadline` 是**必须持久化**的：
    // 面板每 3 秒发一个**独立** HTTP 请求来轮询，而 Workers 没有跨请求内存
    // —— 把间隔放在模块变量里会随 isolate 回收丢失，于是 `slow_down` 的
    // 累积退避**静默失效**（表现为被 WorkOS 持续限流）。
    //
    // cline 属 `cn` 分片（凭据不带 `extras.realm`，与 buddy 同域）。
    if (providerId === 'cline') {
      const { requestClineDeviceAuthorization } = await import('./providers/cline.js')
      try {
        const started = await requestClineDeviceAuthorization({ signal: AbortSignal.timeout(30_000) })
        const state = crypto.randomUUID()
        const now = Date.now()
        // 设备码自身有效期（上游 `expires_in`，缺省 5 分钟）就是会话期限 ——
        // 会话比设备码活得久没有意义（轮询只会得到 expired_token）。
        const deadline = now + started.expiresInMs
        // ⚠️ 会话 TTL 比 `deadline` **多留 {@link CLINE_LOGIN_SESSION_GRACE_MS}**：
        // 理由见该常量的注释（不留的话设备码一过期，轮询只会拿到
        // 没有 `status` 的「会话不存在」，面板会一直空等）。
        const sessionTtl = deadline + CLINE_LOGIN_SESSION_GRACE_MS
        await pool.saveLoginSession(
          state,
          {
            provider: 'cline',
            kind: 'cline',
            realm: loginRealm,
            deviceCode: started.deviceCode,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            ...started.verificationUriComplete === undefined
              ? {}
              : { verificationUriComplete: started.verificationUriComplete },
            intervalMs: started.intervalMs,
            // 首次轮询也要等满一个 interval（设备码规范要求）
            nextPollAt: now + started.intervalMs,
            deadline,
            createdAt: now,
          },
          sessionTtl,
        )
        return json({
          ok: true,
          provider: 'cline',
          state,
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          // ⚠️ 没有就不编造：面板会回落到 `verificationUri`（用户多输一次 code）
          ...started.verificationUriComplete === undefined
            ? {}
            : { verificationUriComplete: started.verificationUriComplete },
          // `requestClineDeviceAuthorization` 已保证该值 > 0（非法值回落到默认）
          expiresInMs: started.expiresInMs,
          realm: loginRealm,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }

    // ── minimax（MiniMax Code 中国版）：OAuth 设备码 + PKCE 轮询 ──
    //
    // ⚠️ 与 cline 同型（设备码 + 用户码），但三处判据不同，写错会得到
    //「用户还没来得及点授权就报失败」：
    // 1. `pending` 是 **HTTP 200 + status**，而标准 OAuth 是
    //    **非 200 + error=authorization_pending** —— **两种都要认**；
    // 2. PKCE 是 **S256**（`crypto.subtle.digest`，无需 `node:crypto`）；
    // 3. `slow_down` 退避是 **+5 秒**（cline 是 +1），且**累积**。
    // 依据：`deepseek-harness-codearts/src/minimax-oauth.ts:10-16,196-201,276-280`。
    //
    // ⚠️ 账号域是 `account.minimax.cn`，业务域是 `agent.minimax.cn` —— 不可混用。
    if (providerId === 'minimax') {
      const { startMinimaxLogin } = await import('./providers/minimax.js')
      try {
        const started = await startMinimaxLogin(AbortSignal.timeout(30_000))
        const state = crypto.randomUUID()
        const now = Date.now()
        const deadline = now + started.expiresInSec * 1000
        const sessionTtl = deadline + CLINE_LOGIN_SESSION_GRACE_MS
        await pool.saveLoginSession(
          state,
          {
            provider: 'minimax',
            kind: 'minimax',
            realm: loginRealm,
            // ⚠️ 设备码 + PKCE verifier 都必须持久化：Workers 无跨请求内存，
            // 放在模块变量里 isolate 一回收就丢，续期/轮询会静默失败。
            deviceCode: started.deviceCode,
            codeVerifier: started.codeVerifier,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            verificationUriComplete: started.verificationUriComplete,
            intervalSec: started.intervalSec,
            // 首次轮询也要等满一个 interval（设备码规范要求）
            nextPollAt: now + started.intervalSec * 1000,
            deadline,
            createdAt: now,
          },
          sessionTtl,
        )
        return json({
          ok: true,
          provider: 'minimax',
          state,
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          expiresInMs: started.expiresInSec * 1000,
          realm: loginRealm,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }

    // ── loomy（讯飞办公助手）：**短信验证码**登录 ──
    //
    // ## ⚠️ 与其它家都不同：它**没有 loginUrl**，要用户输入
    //
    // 参考实现的注释写得很清楚（`src/loomy-oauth.ts:6-7`）：
    // > 那 7 个都是「返回 loginUrl → 前端 window.open → 轮询 login.poll」。
    // > 短信登录**没有 URL 可打开**，故走「发验证码 → 用户输入 → 提交」三步。
    //
    // ## ✅ 为什么它在 Workers 上**可行**
    //
    // 短信路径是**纯 HTTP 三步**，不需要任何本地回调监听。
    //
    // ⚠️ **更正**：此处曾写「loomy 的微信扫码需要本地服务器承载弹窗页 ⇒ 不可行」。
    // **那个判断是错的** —— 它把「展示二维码的 HTML 壳」与「登录协议本身」
    // 混为一谈。微信流程的每个网络调用都是出站 HTTPS
    //（`open.weixin.qq.com` / `long.open.weixin.qq.com` / `account.xfinfr.com`），
    // 而展示二维码本该由面板渲染 `buildLoomyWechatQrImageUrl(uuid)` 承担。
    // 详见 `providers/loomy.ts` 的 `capabilities.login` 注释。
    //
    // ## 流程
    //
    // 1. `POST {provider:'loomy', phone}` → 发短信，返回 `state`（存 msgid）
    // 2. `POST {provider:'loomy', phone, code, state}` → 校验，拿 session/userid
    //
    // ⚠️ `msgid` 必须持久化在登录会话里（Workers 无跨请求内存）——
    // 丢了它第二步会被服务端判「msgid 无效」，而那个报错与真实原因无关
    //（参考实现 `loomy-oauth.ts:141-144` 专门为此不返回空串）。
    // ── loomy：**微信扫码**（二维码由本服务渲染，与 raccoon 同形态） ──
    //
    // ⚠️ 面板默认给 loomy 走短信（见 `startModalLogin`），
    // 但只要显式传 `mode: 'wechat'` 就走这条 —— 两条路径**都可行**，
    // 因为微信流程全是出站 HTTPS（见 `providers/loomy.ts` 的更正说明）。
    //
    // 流程（`providers/loomy.ts`）：
    // ① 拉微信授权页 → 正则取 `uuid`；
    // ② 面板渲染 `qrImageUrl`（`open.weixin.qq.com/connect/qrcode/<uuid>`）；
    // ③ 轮询 `long.open.weixin.qq.com/connect/l/qrconnect` 拿一次性 `code`；
    // ④ 用 `code` 换 `rcode`（`bindLoomyThirdAccount`）→ 视 `bind` 走 skip 或绑手机号。
    //
    // ⚠️ 会话里存 `uuid` 与 `lastErrcode`：轮询**必须原样回传**，
    // 而 Workers 没有跨请求内存（面板每几秒发一个独立请求）。
    if (providerId === 'loomy' && body.mode === 'wechat') {
      const { fetchLoomyWechatUuid, buildLoomyWechatQrImageUrl } = await import('./providers/loomy.js')
      try {
        const uuid = await fetchLoomyWechatUuid(
          crypto.randomUUID().replace(/-/g, ''),
          AbortSignal.timeout(30_000),
        )
        const state = crypto.randomUUID()
        await pool.saveLoginSession(
          state,
          {
            provider: 'loomy',
            kind: 'loomy-wechat',
            realm: loginRealm,
            uuid,
            // ⚠️ 长轮询要求带上一次的 errcode（`last` 参数），
            // 故它必须**持久化**，不能放模块变量。
            lastErrcode: '',
            createdAt: Date.now(),
          },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({
          ok: true,
          provider: 'loomy',
          state,
          // 面板用 `<img src>` 直接显示（微信官方图片端点，无需前端 QR 库）
          qrImageUrl: buildLoomyWechatQrImageUrl(uuid),
          realm: loginRealm,
          expiresInMs: LOOMY_LOGIN_STATE_TTL_MS,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `微信二维码获取失败：${message}`, 'wechat_qr_failed')
      }
    }

    if (providerId === 'loomy') {
      const { sendLoomySmsCode } = await import('./providers/loomy.js')
      // 🔴 **必须复用上面已经解析过的 `body`，不能再次 `request.json()`**。
      //
      // ## 实测缺陷（用户报「明明是 11 位号码却发不了验证码」）
      //
      // 原先这里写了 `await request.json()` **第二次**。而 HTTP 请求体是
      // **一次性流** —— 第二次读会抛 `TypeError: body used already`
      //（或 `Unexpected end of JSON input`），被 `.catch(() => ({}))` 吞掉后
      // `phone` 恒为 `''` ⇒ **任何号码都被判「请填写 11 位手机号」**。
      //
      // ⚠️ 症状极具误导性：错误文案说的是「号码格式不对」，而真实原因是
      // **我们没读到号码**。用户会反复检查自己输入的号码。
      // ⚠️ 这类「静默吞掉解析异常」的写法正是本项目明令禁止的
      //（AGENTS.md §7.2「失败必须显式」）—— `.catch(() => ({}))` 让一个
      // 必然失败的操作看起来像「用户传了空值」。
      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      // ⚠️ 只做**最基本的**格式检查（11 位数字，1 开头）—— 详细的号码规则
      // 交给上游判（它才知道哪些号段可用）。这里拦的是明显的空值/乱填。
      if (!/^1\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        const msgid = await sendLoomySmsCode(phone, AbortSignal.timeout(30_000))
        const state = crypto.randomUUID()
        const now = Date.now()
        // ⚠️ 验证码 5 分钟有效（上游 `LOOMY_SMS_CODE_TTL_SECONDS = 300`）。
        //
        // ## 🔴 `expiresAt` 是**绝对时刻**，不是「有效期时长」
        //
        // `saveLoginSession(state, payload, expiresAt)` 的第三个参数
        // **必须是 `Date.now() + TTL` 形态的绝对毫秒时间戳**
        //（见 `AccountPoolDO.ts:767-769` → `writeLoginSession` 直接拿它比 `now`）。
        //
        // ⚠️ 我原先写的是裸的 `5 * 60 * 1000`（= 300000）—— 那是一个
        // **1970-01-01T00:05:00Z** 的时刻 ⇒ 会话**存进去就已经过期** ⇒
        // 第二步必然报「登录会话不存在或已过期，请重新发起登录」，
        // 而第一步明明刚返回成功、验证码也真的发出去了。
        // **教训**：这个参数名是 `expiresAt`（时刻）而非 `ttl`（时长），
        // 凡是「传时长还是时刻」的接口都极易写错，且症状是**静默失效**。
        // 其他调用点全部是 `Date.now() + …`，可对照。
        const expiresAt = now + 5 * 60 * 1000
        await pool.saveLoginSession(
          state,
          { provider: 'loomy', kind: 'loomy-sms', realm: loginRealm, phone, msgid, createdAt: now, expiresAt },
          expiresAt,
        )
        return json({ ok: true, provider: 'loomy', state, phone, needsCode: true })
      } catch (error) {
        return json(
          { error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } },
          502,
        )
      }
    }
    // ── workbuddy（国际版）：与 buddy 同一套设备码协议，只是换域名 ──
    //
    // ⚠️ 这条分支此前**缺失**，故 `/admin/login/start?provider=workbuddy` 会
    // 落到下面的 501（登录不支持）—— 国际版账号只能靠粘贴凭据导入。
    //
    // 协议逐项对照（国际版与国内版**完全同形**，只有域名不同）：
    // - `POST {base}/v2/plugin/auth/state?platform=CLI` → `state` + `authUrl`
    //   （参考实现 `deepseek-harness-codearts/src/buddy-oauth.ts:134-166`；
    //    入口函数 `src/upstream/auth.ts:96-119` 的 `startLogin`，此处复用）；
    // - 轮询 `GET /v2/plugin/auth/token`、取账号 `GET /v2/plugin/login/account`
    //   （`src/upstream/auth.ts:129-200` 的 `pollLogin`）。
    //
    // ⚠️ realm 必须是 `global`：它决定账号落哪个 `AccountPoolDO` 分片，
    // 也是 `refreshCredential` 选续期域的依据
    //（`global` → `www.workbuddy.ai`，见 `src/upstream/auth.ts:266`）。
    // 且国际版必须**显式传 realm**，不能靠 domain 兜底 —— 见 `toProviderCredential`。
    if (providerId === WORKBUDDY_INTL.id) {
      try {
        const { state, authUrl } = await startLogin({ chatBase: WORKBUDDY_INTL.chatBase, realm: 'global' })
        await pool.saveLoginSession(
          state,
          { realm: 'global', provider: WORKBUDDY_INTL.id, kind: 'buddy', createdAt: Date.now() },
          Date.now() + LOGIN_STATE_TTL_MS,
        )
        return json({
          ok: true,
          provider: WORKBUDDY_INTL.id,
          state,
          authUrl,
          realm: 'global',
          expiresInMs: LOGIN_STATE_TTL_MS,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }
    // ── doubaowork（字节豆包工作 / 小豆）：纯 HTTP 扫码登录 ──
    if (providerId === 'doubaowork') {
      const { startDoubaoWorkQrLogin } = await import('./providers/doubaowork.js')
      try {
        const started = await startDoubaoWorkQrLogin(AbortSignal.timeout(20_000))
        const now = Date.now()
        const expiresInMs = Math.max(60_000, Math.min(10 * 60_000, started.expireTime - now))
        const state = crypto.randomUUID()
        await pool.saveLoginSession(
          state,
          {
            provider: 'doubaowork',
            kind: 'doubaowork-qr',
            realm: loginRealm,
            token: started.token,
            cookies: started.cookies,
            createdAt: now,
          },
          now + expiresInMs + 30_000,
        )
        return json({
          ok: true,
          provider: 'doubaowork',
          state,
          qrImageUrl: started.qrcode,
          ...(started.qrcodeIndexUrl ? { qrUrl: started.qrcodeIndexUrl } : {}),
          realm: loginRealm,
          expiresInMs,
        })
      } catch (error) {
        return jsonError(502, error instanceof Error ? error.message : String(error), 'login_start_failed')
      }
    }
    return jsonError(
      501,
      `供应商「${providerId}」不支持从本服务发起登录（${providerId === DEFAULT_PROVIDER ? '请用 /admin/login/start' : '请粘贴凭据导入'}）`,
      'login_unsupported',
    )
  }

  // ── loomy 短信登录第 2 步：提交验证码 ──
  //
  // ⚠️ 为什么单独一个端点而不是复用 `/login/poll`：
  // 短信登录**不是轮询** —— 它是「用户输入后主动提交」。
  // 塞进 poll（那是个按 state 查询的 GET）会让两种语义混在一处：
  // poll 是**幂等只读**，而这个**会消费验证码**（提交即用掉）。
  // ⚠️ 更不能做成 GET：验证码会进 URL，落进日志与 Referer。
  if (path === '/admin/providers/login/loomy/sms' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      state?: string; phone?: string; code?: string; realm?: string
    }
    const state = typeof body.state === 'string' ? body.state : ''
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')

    const realm = body.realm === 'global' ? 'global' : 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    // ⚠️ **复用既有的 `findLoginSession`，不要自己再写一遍查找循环。**
    //
    // ## 🔴 实测缺陷（用户报「讯飞登录显示登录会话不存在或已过期」）
    //
    // 我原先自己写了个循环，并把 `getLoginSession()` 的返回值当成
    // 「带 `payload` 包装」的对象去取 `hit.payload` —— **那一层不存在**：
    // `getLoginSession()` 返回的就是**会话载荷本身**（`AccountPoolDO.ts:776-779`）。
    // ⇒ `hit.payload` 恒为 `undefined` ⇒ 第二步**必然**报
    // 「登录会话不存在或已过期」，而第一步明明刚发过验证码。
    //
    // ⚠️ 而 `findLoginSession`（`index.ts:376-392`）**已经**把
    // `{realm, payload: session, pool}` 包好了 —— 它才是那个包装层。
    // **教训：同一个查找逻辑已有共享实现时，不要自己再写一遍** ——
    // 我写的那版把「包装层的形状」搞错了，而这类错误只表现为「查不到」。
    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'loomy-sms') {
      return jsonError(400, '该会话不是短信登录，请重新发起', 'wrong_flow')
    }
    const msgid = typeof saved.payload['msgid'] === 'string' ? saved.payload['msgid'] : ''
    const phone = typeof saved.payload['phone'] === 'string' ? saved.payload['phone'] : ''
    if (msgid === '' || phone === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少 msgid/phone，请重新发起登录', 'session_incomplete')
    }

    const { loginLoomyBySmsCode } = await import('./providers/loomy.js')
    try {
      const result = await loginLoomyBySmsCode(phone, code, msgid, AbortSignal.timeout(30_000))
      // ⚠️ 验证码是**一次性**的：无论成败都清掉会话，
      // 免得用户拿同一个码重复提交（上游会回「已使用」，那个报错会让人困惑）。
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      // ⚠️ 失败**也清会话**（同上：码已消费）。用户需要重新发码。
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      // ⚠️ 文案要说清「下一步做什么」：用户卡在这里最需要知道的是「重新获取验证码」。
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'sms_failed' } },
        400,
      )
    }
  }

  // ── loomy 微信扫码：补绑手机号（`bind === 0` 时才走到这里） ──
  //
  // 两个动作共用本端点（`action` 区分）：
  //   · `send`  ⇒ 向该手机号下发验证码（`bindLoomySendMsg`）
  //   · `check` ⇒ 校验验证码并完成绑定 + 登录（`bindLoomyCheckCode`）
  //
  // ⚠️ 为什么不复用短信端点：那条走的是 `/login/phone/*`（手机号**直接登录**），
  // 而这里是 `/login/thirdAccount/bind/*`（**给微信账号补绑手机号**）——
  // 端点与语义都不同。混用会让「微信登录」变成「手机号登录」，
  // 用户拿到的账号与他扫的那个微信无关。
  if (path === '/admin/providers/login/loomy/bind' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      state?: string; action?: string; phone?: string; code?: string; realm?: string
    }
    const state = typeof body.state === 'string' ? body.state : ''
    const action = body.action === 'check' ? 'check' : 'send'
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')

    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'loomy-wechat') {
      return jsonError(400, '该会话不是微信登录，请重新发起', 'wrong_flow')
    }
    const rcode = typeof saved.payload['rcode'] === 'string' ? saved.payload['rcode'] : ''
    if (rcode === '') {
      // ⚠️ 还没扫码成功就来绑手机号 ⇒ 如实说明，别让用户以为是自己填错了
      return jsonError(400, '尚未完成微信扫码，请先扫码', 'wechat_not_confirmed')
    }

    const { bindLoomySendMsg, bindLoomyCheckCode } = await import('./providers/loomy.js')
    if (action === 'send') {
      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      if (!/^1\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        const msgid = await bindLoomySendMsg(rcode, phone, AbortSignal.timeout(30_000))
        // ⚠️ `msgid` 与 `phone` 必须写回会话：校验那一步两个都要用，
        // 而 Workers 无跨请求内存。
        await saved.pool.saveLoginSession(
          state,
          { ...saved.payload, msgid, phone },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({ ok: true, sent: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `验证码发送失败：${message}`, 'bind_send_failed')
      }
    }

    // action === 'check'
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')
    const msgid = typeof saved.payload['msgid'] === 'string' ? saved.payload['msgid'] : ''
    if (msgid === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少 msgid，请重新发送验证码', 'session_incomplete')
    }
    try {
      const result = await bindLoomyCheckCode(rcode, code, msgid, AbortSignal.timeout(30_000))
      // ⚠️ 验证码一次性：无论成败都清会话（与短信端点同口径）
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'bind_failed' } },
        400,
      )
    }
  }

  // ── 轮询供应商登录结果 ──
  if (path === '/admin/providers/login/poll' && request.method === 'GET') {
    const state = url.searchParams.get('state') ?? ''
    // ⚠️ 会话按 realm 分片存放（国际版的在 `global`，其余家在 `cn`）。
    // 查找规则见 findLoginSession（**浏览器的回调路径用的是同一个函数**）。
    const saved = await findLoginSession(env, state)
    if (saved === undefined) return json({ done: false, message: '会话不存在或已过期' })

    const now = Date.now()
    try {
      if (saved.payload['kind'] === 'buddy') return pollBuddyLogin(env, state, saved)
      if (saved.payload['kind'] === 'qoder') {
        const { pollQoderLogin, fetchQoderUserNickname } = await import('./providers/qoder.js')
        try {
          const credential = await pollQoderLogin(saved.payload['session'] as never, AbortSignal.timeout(20_000))
          if (credential === undefined) return json({ done: false, message: '等待授权中…' })
          // 补一次昵称（QwenWork 同时读取 biz 团队身份写进 extras，失败不阻断登录）
          const variant =
            credential.provider === 'qodercn' || credential.provider === 'qwenwork' || credential.provider === 'qwenwork-intl'
              ? credential.provider
              : 'qoder'
          if (credential.nickname === credential.uid || variant === 'qwenwork' || variant === 'qwenwork-intl') {
            const nick = await fetchQoderUserNickname(variant, credential, AbortSignal.timeout(10_000))
            if (nick !== undefined && nick !== '' && credential.nickname === credential.uid) credential.nickname = nick
          }
          const result = await persistProviderCredential(env, credential, now)
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json(result)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable === true
          console.warn(`[login:qoder] 授权轮询失败（retryable=${retryable}）：${message}`)
          if (retryable) return json({ done: false, message: '等待授权中…' })
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'failed', message: message || 'Qoder 登录失败，请重新发起' })
        }
      }
      if (saved.payload['kind'] === 'comate') {
        const { pollComateLogin } = await import('./providers/comate.js')
        try {
          const credential = await pollComateLogin(saved.payload['session'] as never, AbortSignal.timeout(20_000))
          if (credential === undefined) return json({ done: false, message: '等待百度文心快码网页确认授权…' })
          const result = await persistProviderCredential(env, credential, now)
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json(result)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable === true
          if (retryable) return json({ done: false, message: '等待授权中…' })
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'failed', message: message || 'Comate 登录失败，请重新发起' })
        }
      }
      if (saved.payload['kind'] === 'catpaw') {
        const { pollCatPawLogin } = await import('./providers/catpaw.js')
        try {
          const credential = await pollCatPawLogin(saved.payload['session'] as never, AbortSignal.timeout(20_000))
          if (credential === undefined) return json({ done: false, message: '等待妙手网页完成登录…' })
          const result = await persistProviderCredential(env, credential, now)
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json(result)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable === true
          if (retryable) return json({ done: false, message: '等待妙手网页完成登录…' })
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'failed', message: message || '妙手登录失败，请重新发起' })
        }
      }
      if (saved.payload['kind'] === 'zcode') {
        const { pollZcodeLogin, startZcodeLogin } = await import('./providers/zcode.js')
        const flow = saved.payload['flow'] as never
        const step = typeof saved.payload['step'] === 'string' ? saved.payload['step'] : 'login'
        const requestedProvider = typeof saved.payload['requestedProvider'] === 'string'
          ? saved.payload['requestedProvider']
          : ((saved.payload['flow'] as { authProvider?: string } | undefined)?.authProvider ?? 'bigmodel')
        const linkSubjectUid = typeof saved.payload['linkSubjectUid'] === 'string'
          ? saved.payload['linkSubjectUid']
          : undefined
        try {
          const credential = await pollZcodeLogin(flow, AbortSignal.timeout(20_000))
          if (credential === undefined) return json({ done: false, message: '等待授权中…' })
          if (step === 'link_cn') {
            // 第 1 步（Z.ai 国内）拿到身份后**不落盘**：立刻发起第 2 步 BigModel 授权，
            // 让用户用同一账号重新授权，最终只保存 BigModel 的凭据。
            const nextFlow = await startZcodeLogin(AbortSignal.timeout(20_000), { authProvider: 'bigmodel' })
            const at = Date.now()
            const expiresInMs = typeof nextFlow.expiresAt === 'number' && nextFlow.expiresAt > 0
              ? Math.max(60_000, Math.min(15 * 60_000, nextFlow.expiresAt * 1000 - at))
              : 15 * 60_000
            await saved.pool.saveLoginSession(
              state,
              {
                provider: 'zcode',
                kind: 'zcode',
                requestedProvider: 'bigmodel',
                step: 'retry_bigmodel',
                linkSubjectUid: credential.uid,
                flow: nextFlow,
              },
              now + expiresInMs + 30_000,
            )
            return json({
              done: false,
              status: 'step_changed',
              step: 'retry_bigmodel',
              authProvider: 'bigmodel',
              authUrl: nextFlow.authorizeUrl,
              expiresInMs,
              message: '第 2/2 步：Z.ai 国内身份关联完成！请打开下方新授权页，用同一账号重新授权 BigModel。',
            })
          }
          if (step === 'retry_bigmodel' && linkSubjectUid && credential.uid !== linkSubjectUid) {
            await saved.pool.removeLoginSession(state).catch(() => {})
            return json({
              done: false,
              status: 'failed',
              message: 'BigModel 与 Z.ai 国内授权返回的账号身份不一致，未保存；请确保两步使用同一手机号。',
            })
          }
          const result = await persistProviderCredential(env, credential, now)
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json(result)
        } catch (error) {
          if (error instanceof ProviderError && error.kind === 'zcode_invalid_flow') {
            if (requestedProvider === 'bigmodel' && step === 'login') {
              // 旧版 BigModel 授权触发 3004：自动切到 Z.ai 国内完成身份关联，再回到 BigModel。
              const nextFlow = await startZcodeLogin(AbortSignal.timeout(20_000), { authProvider: 'zai_cn' })
              const at = Date.now()
              const expiresInMs = typeof nextFlow.expiresAt === 'number' && nextFlow.expiresAt > 0
                ? Math.max(60_000, Math.min(15 * 60_000, nextFlow.expiresAt * 1000 - at))
                : 15 * 60_000
              await saved.pool.saveLoginSession(
                state,
                {
                  provider: 'zcode',
                  kind: 'zcode',
                  requestedProvider: 'bigmodel',
                  step: 'link_cn',
                  flow: nextFlow,
                },
                now + expiresInMs + 30_000,
              )
              return json({
                done: false,
                status: 'step_changed',
                step: 'link_cn',
                authProvider: 'zai_cn',
                authUrl: nextFlow.authorizeUrl,
                expiresInMs,
                message: '第 1/2 步：旧版 BigModel 授权触发 3004（需先关联 Z.ai 国内账号）。请用同一手机号打开下方新授权页完成登录。',
              })
            }
            await saved.pool.removeLoginSession(state).catch(() => {})
            return json({
              done: false,
              status: 'failed',
              message: '授权流程已失效（3004），请优先使用「Z.ai 国内」登录，或在 https://zcode.z.ai/cn 完成登录后重试。',
            })
          }
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable === true
          console.warn(`[login:zcode] 授权轮询失败（retryable=${retryable}）：${message}`)
          if (retryable) return json({ done: false, message: '等待授权中…' })
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'failed', message: message || 'ZCode 登录失败，请重新发起' })
        }
      }
      // ── loomy：微信扫码（二维码由本服务渲染；扫完可能还要绑手机号） ──
      //
      // ⚠️ 与 raccoon 的**关键差异**：微信授权成功后还要看讯飞侧是否已绑手机号
      //（`bindLoomyThirdAccount` 返回的 `bind`）：
      //   · `bind === 1` ⇒ 直接 `bindLoomySkip` 换 session，**一次轮询就完成**；
      //   · `bind === 0` ⇒ 需要用户补手机号：先把 `rcode` 存回会话，
      //     返回 `need_phone`，由面板收集手机号后再调 `/login/loomy/bind`。
      //
      // ⚠️ `rcode` 必须**持久化**（Workers 无跨请求内存），
      // 且微信 `code` 只用一次 ⇒ 拿到 `rcode` 后立刻替换掉会话里的 `uuid`，
      // 避免重复用同一个 code 去换（第二次必然失败）。
      if (saved.payload['kind'] === 'loomy-wechat') {
        const { pollLoomyWechatOnce, bindLoomyThirdAccount, bindLoomySkip } =
          await import('./providers/loomy.js')
        // 已经拿到 rcode 却还在轮询 ⇒ 说明在等用户补手机号，不该再扫一次
        const existingRcode = saved.payload['rcode']
        if (typeof existingRcode === 'string' && existingRcode !== '') {
          return json({ done: false, status: 'need_phone', message: '请补填手机号完成绑定' })
        }
        const uuid = saved.payload['uuid']
        if (typeof uuid !== 'string' || uuid === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 uuid，请重新发起' })
        }
        const lastErrcode = typeof saved.payload['lastErrcode'] === 'string'
          ? saved.payload['lastErrcode'] : ''
        const polled = await pollLoomyWechatOnce(uuid, lastErrcode, AbortSignal.timeout(20_000))

        // ⚠️ 把本次 errcode 写回会话：长轮询的 `last` 参数依赖它，
        // 丢了会让服务端每次都当「新会话」返回 waiting。
        const bound = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
        const base = { ...saved.payload, lastErrcode: polled.errcode }
        await bound.saveLoginSession(
          state, base, Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        ).catch(() => {})

        if (polled.status === 'cancelled') {
          await bound.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'canceled', message: '用户已取消授权，请重新发起' })
        }
        if (polled.status === 'expired') {
          await bound.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'failed', message: '二维码已失效，请重新发起' })
        }
        if (polled.status === 'error') {
          // ⚠️ 网络抖动不当作失败：如实回 waiting，让面板继续轮询
          return json({ done: false, status: 'waiting', message: '等待扫码…' })
        }
        if (polled.status !== 'confirmed' || polled.code === '') {
          return json({ done: false, status: polled.status, message: '等待扫码…' })
        }

        // 已确认 ⇒ 用一次性 code 换 rcode
        const auth = await bindLoomyThirdAccount(polled.code, AbortSignal.timeout(20_000))
        if (auth.bind === 1) {
          // 讯飞侧已绑手机号 ⇒ 直接换 session，登录完成
          const result = await bindLoomySkip(auth.rcode, AbortSignal.timeout(20_000))
          const done = await persistProviderCredential(env, result.credential, now)
          await bound.removeLoginSession(state)
          return json(done)
        }
        // 需要补手机号：把 rcode 写回会话，等面板提交手机号
        await bound.saveLoginSession(
          state,
          { ...base, rcode: auth.rcode, ...(auth.nickname === undefined ? {} : { nickname: auth.nickname }) },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({
          done: false,
          status: 'need_phone',
          message: '该微信号还没绑手机号，请填写手机号完成绑定',
          ...(auth.nickname === undefined ? {} : { nickname: auth.nickname }),
        })
      }
      // ── doubaowork（豆包工作 / 小豆）：纯 HTTP 扫码轮询 ──
      if (saved.payload['kind'] === 'doubaowork-qr') {
        const { pollDoubaoWorkQrLogin } = await import('./providers/doubaowork.js')
        const qrToken = sessionString(saved.payload, 'token')
        if (qrToken === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少豆包扫码 token，请重新发起' })
        }
        const rawCookies = saved.payload['cookies']
        const cookies: Record<string, string> =
          rawCookies !== null && typeof rawCookies === 'object' && !Array.isArray(rawCookies)
            ? Object.fromEntries(
              Object.entries(rawCookies as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string')
                .map(([k, v]) => [k, v as string]),
            )
            : {}
        try {
          const polled = await pollDoubaoWorkQrLogin({ token: qrToken, cookies }, AbortSignal.timeout(20_000))
          if (polled.status === 'confirmed' && polled.credential !== undefined) {
            const persisted = await persistProviderCredential(env, polled.credential, now)
            await saved.pool.removeLoginSession(state)
            return json(persisted)
          }
          if (polled.status === 'expired') {
            await saved.pool.removeLoginSession(state)
            return json({ done: false, status: 'failed', message: '豆包二维码已过期，请重新发起扫码登录' })
          }
          if (polled.status === 'cancelled') {
            await saved.pool.removeLoginSession(state)
            return json({ done: false, status: 'canceled', message: '已在手机端取消授权，请重新发起' })
          }
          await saved.pool.saveLoginSession(
            state,
            { ...saved.payload, cookies: polled.cookies },
            now + 5 * 60_000,
          )
          return json({
            done: false,
            status: polled.status,
            message: polled.status === 'scanned' ? '已扫码，请在豆包 / 抖音 App 中确认登录…' : '等待扫码…',
          })
        } catch (err) {
          const isRetryable = err instanceof ProviderError && err.retryable === true
          const msg = err instanceof Error ? err.message : String(err)
          console.warn(`[login:doubaowork] 扫码轮询异常（retryable=${isRetryable}）：${msg}`)
          if (isRetryable) {
            return json({ done: false, status: 'waiting', message: msg || '等待扫码…' })
          }
          await saved.pool.removeLoginSession(state).catch(() => {})
          return json({ done: false, status: 'failed', message: msg || '豆包扫码登录失败，请重新发起' })
        }
      }
      // ── raccoon：新版 IAM 微信扫码（服务端签发 qr-...，扫码后激活 IAM 会话并补全 user_info） ──
      if (saved.payload['kind'] === 'raccoon') {
        const { enrichRaccoonCredential, pollRaccoonQrLogin } = await import('./providers/raccoon.js')
        const qrCode = saved.payload['qrCode']
        if (typeof qrCode !== 'string' || qrCode === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 qrcode_code，请重新发起' })
        }
        const polled = await pollRaccoonQrLogin(qrCode, AbortSignal.timeout(20_000))
        // `success` 才带凭据；先执行 IAM confirm + user_info 补齐真实 user_id/昵称，再落库
        if (polled.status === 'success' && polled.credential !== undefined) {
          const enriched = await enrichRaccoonCredential(polled.credential, AbortSignal.timeout(15_000))
          const savedResult = await persistProviderCredential(env, enriched, now)
          await saved.pool.removeLoginSession(state)
          return json(savedResult)
        }
        if (polled.status === 'expired') {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: '二维码已过期，请重新发起扫码登录' })
        }
        if (polled.status === 'canceled') {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'canceled', message: '用户已取消授权，请重新发起' })
        }
        if (polled.status === 'logging') {
          return json({ done: false, status: 'logging', message: '已扫码，请在微信中确认登录…' })
        }
        return json({ done: false, status: polled.status, message: '等待扫码…' })
      }
      // ── cline：WorkOS 设备码（单次轮询 + 会话内持久化节流） ──
      //
      // ⚠️ **必须无状态友好**：面板每 3 秒发一个**独立** HTTP 请求，Workers
      // 没有跨请求内存 —— 设备码的 `interval` / `slow_down` 退避状态只能存在
      // 会话载荷里（start 时写入，这里每轮更新）。放在模块变量里会在 isolate
      // 回收后丢失，退避**静默失效**。
      //
      // ⚠️ 三段状态机（判据逐条对齐 `src/cline-oauth.ts:266-291`）：
      // - `authorization_pending` → 继续等（**不是错误**）；
      // - `slow_down` → 间隔 **+1 秒累积**后继续；
      // - 终态错误 → `{done:false, status:'failed'}`，面板据此停止轮询。
      //
      // ⚠️ 未到下次轮询时刻时**直接返回 pending**，不打上游：
      // 面板 3 秒一次而设备码间隔可能已退避到 8 秒，不做节流会持续被限流。
      if (saved.payload['kind'] === 'cline') {
        const {
          pollClineDeviceTokenOnce,
          registerClineTokens,
          clineCredentialFromRegisterResponse,
        } = await import('./providers/cline.js')

        const deviceCode = sessionString(saved.payload, 'deviceCode')
        if (deviceCode === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 device_code，请重新发起登录' })
        }
        const deadline = sessionNumber(saved.payload, 'deadline') ?? now
        if (now > deadline) {
          // 设备码本身已过期：再轮询只会得到 `expired_token`，如实收尾。
          // ⚠️ 这条分支**依赖发起时给会话多留了宽限**（CLINE_LOGIN_SESSION_GRACE_MS）
          // —— 会话 TTL 若恰好等于 deadline，`readLoginSession` 会先一步删掉会话，
          // 我们只能回一条**没有 `status`** 的「会话不存在」，面板会当成继续等。
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: '设备码已过期，请重新发起登录' })
        }

        const intervalMs = sessionNumber(saved.payload, 'intervalMs') ?? CLINE_DEVICE_MIN_INTERVAL_MS
        const nextPollAt = sessionNumber(saved.payload, 'nextPollAt') ?? now
        if (now < nextPollAt) {
          // 还没到下一次轮询时刻（面板的 3 秒节奏快于设备码要求）
          return json({ done: false, status: 'authorization_pending', message: '等待授权中…' })
        }

        const outcome = await pollClineDeviceTokenOnce(
          { deviceCode, intervalMs },
          { signal: AbortSignal.timeout(20_000) },
        )

        if (outcome.kind === 'pending') {
          // ⚠️ 每轮都把新间隔写回会话：`slow_down` 的累积退避必须跨请求保留。
          // ⚠️ TTL 也必须带上同一个宽限值（见 CLINE_LOGIN_SESSION_GRACE_MS）——
          // 用 `deadline` 当 TTL 会把宽限窗口在第一轮就抹掉。
          await saved.pool.saveLoginSession(
            state,
            {
              ...saved.payload,
              intervalMs: outcome.intervalMs,
              nextPollAt: Date.now() + outcome.intervalMs,
              lastStatus: outcome.status,
            },
            deadline + CLINE_LOGIN_SESSION_GRACE_MS,
          )
          return json({
            done: false,
            // ⚠️ 原样回传上游状态（`authorization_pending` / `slow_down`），
            // 不糊成一句「等待中」—— 面板与排查都需要看到真实原因
            status: outcome.status,
            message: outcome.status === 'slow_down' ? '服务端要求降速，继续等待授权…' : '等待授权中…',
          })
        }

        if (outcome.kind === 'failed') {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: outcome.message })
        }

        // 第二步成功 → 第三步：注册成 Cline 自己的 token
        try {
          const registered = await registerClineTokens(outcome, { signal: AbortSignal.timeout(30_000) })
          const credential = clineCredentialFromRegisterResponse(registered, saved.realm)
          const result = await persistProviderCredential(env, credential, now)
          // ⚠️ 只有**落盘成功**后才清会话（与 buddy 分支同口径）：
          // 失败时保留，让用户能继续轮询重试。
          await saved.pool.removeLoginSession(state)
          return json(result)
        } catch (error) {
          await saved.pool.removeLoginSession(state)
          return json({
            done: false,
            status: 'failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }

      // ── minimax：设备码 + PKCE 轮询（与 cline 同型，判据不同） ──
      if (saved.payload['kind'] === 'minimax') {
        const { pollMinimaxLoginOnce } = await import('./providers/minimax.js')

        const deviceCode = sessionString(saved.payload, 'deviceCode')
        const codeVerifier = sessionString(saved.payload, 'codeVerifier')
        if (deviceCode === '' || codeVerifier === '') {
          // ⚠️ `codeVerifier` 也要查：丢了它轮询**必然换不到 token**
          //（服务端拿它的 S256 与申请时的 challenge 比对），
          // 而错误会显示成「授权失败」，完全看不出是会话缺字段。
          return json({ done: false, status: 'failed', message: '登录会话缺少设备码或 PKCE verifier，请重新发起登录' })
        }
        const deadline = sessionNumber(saved.payload, 'deadline') ?? now
        if (now > deadline) {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: '设备码已过期，请重新发起登录' })
        }

        // ⚠️ 面板 3 秒一轮，而上游要求 5 秒起（`slow_down` 后更长）。
        // 未到点就**直接回 pending，不打上游** —— 省配额也避免被限流。
        const intervalSec = sessionNumber(saved.payload, 'intervalSec') ?? 5
        const nextPollAt = sessionNumber(saved.payload, 'nextPollAt') ?? now
        if (now < nextPollAt) {
          return json({
            done: false,
            status: sessionString(saved.payload, 'lastStatus') || 'pending',
            message: `等待授权中…（${Math.ceil((nextPollAt - now) / 1000)} 秒后重试）`,
          })
        }

        const auth = {
          deviceCode,
          codeVerifier,
          userCode: sessionString(saved.payload, 'userCode'),
          verificationUri: sessionString(saved.payload, 'verificationUri'),
          verificationUriComplete: sessionString(saved.payload, 'verificationUriComplete'),
          expiresInSec: Math.max(1, Math.round((deadline - now) / 1000)),
          intervalSec,
        }
        const outcome = await pollMinimaxLoginOnce(auth, AbortSignal.timeout(20_000))

        if (outcome.kind === 'pending') {
          // ⚠️ 每轮都把新间隔写回会话：`slow_down` 的 **+5 秒累积退避**
          // 必须跨请求保留（Workers 无跨请求内存，放模块变量会静默失效）。
          // ⚠️ TTL 也要带同一个宽限值 —— 用 `deadline` 当 TTL 会把宽限在第一轮抹掉。
          await saved.pool.saveLoginSession(
            state,
            { ...saved.payload, intervalSec: outcome.intervalSec, nextPollAt: Date.now() + outcome.intervalSec * 1000, lastStatus: outcome.kind },
            deadline + CLINE_LOGIN_SESSION_GRACE_MS,
          )
          return json({ done: false, status: 'pending', message: '等待授权中…' })
        }
        if (outcome.kind === 'failed') {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: outcome.message })
        }
        const result = await persistProviderCredential(env, outcome.credential, now)
        await saved.pool.removeLoginSession(state).catch(() => {})
        return json(result)
      }
      // ── codearts：浏览器回跳 + ticket 换取凭据 ──
      // `{done:false, status}` 是**约定形状**：面板据此区分「等浏览器」
      //（awaiting_browser）/「已收到回调正在换」（pending）/「终态失败」（failed），
      // 而不是把三种状态都糊成一句「等待中」。
      if (saved.payload['kind'] === 'codearts') {
        return await pollCodeArtsLogin(env, saved, state, now)
      }
      // ── trae：浏览器回跳 + ExchangeToken（**只有这里调交换**） ──
      // 状态形状与 codearts 一致（awaiting_browser / pending / failed / done）。
      if (saved.payload['kind'] === 'trae') {
        return await pollTraeLogin(env, saved, state, now)
      }
    } catch (error) {
      const retryable = error instanceof ProviderError && error.retryable === true
      return json({
        done: false,
        ...(retryable ? {} : { status: 'failed' }),
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return json({ done: false, message: '未知的会话类型' })
  }

  // ── 全部供应商一键签到 ──
  //
  // ⚠️ 逐账号**串行**（不是 Promise.all）：同时出站连接上限是 6，
  // 且并行打上游更容易触发风控。
  //
  // 只对**声明了 checkin: true** 的供应商执行 —— 其余家显式跳过并说明原因，
  // 不静默忽略（用户需要知道「为什么这家没签」）。
  // ── 永久积分锁（防止临期额度烧完后静默消耗花钱买的永久积分） ──
  //
  // ⚠️ per-provider 开关，**锁的不是 provider 本身**：有临期额度的账号照常可选，
  // 被滤掉的只是「**只剩**永久额度」的那些。
  if (path === '/admin/permanent-locks' && request.method === 'GET') {
    // ⚠️ 锁表存在 cn 分片（与供应商设置同一纪律：这是全局开关，与 realm 无关）
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    return json({ locks: await pool.getPermanentLocks() })
  }

  if (path === '/admin/permanent-locks' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { provider?: unknown; locked?: unknown }
    const provider = typeof body.provider === 'string' ? body.provider : ''
    if (provider === '') return jsonError(400, 'provider 必填', 'invalid_request_error')
    if (typeof body.locked !== 'boolean') return jsonError(400, 'locked 必须是 boolean', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const locks = await pool.setPermanentLock(provider, body.locked)
    // ⚠️ **必须镜像到 global 分片**（真实缺陷）：`pick()` 读的是**账号所在分片**
    // 自己的存储，而 WorkBuddy 国际版的账号在 global —— 只写 cn 时国际版的锁
    // 永远不生效，照样烧永久积分。cn 仍是权威（GET 读它），这里整表覆盖同步，
    // 顺带修复旧版本只写了 cn 的历史数据（任意切换一次锁即同步）。
    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.replacePermanentLocks(locks)
    return json({ ok: true, provider, locked: body.locked, locks })
  }

  // ── 指定账号（per-provider，存在账号所在分片） ──
  //
  // GET  /admin/pins                         → { pins: [{ realm, provider, uid, mode, nickname }] }
  // POST /admin/pins { realm, uid, mode }     → 把该账号设为其供应商的指定账号
  // POST /admin/pins { realm, provider, uid: '' } → 取消该供应商的指定
  if (path === '/admin/pins' && request.method === 'GET') {
    const requested = url.searchParams.get('realm') ?? ''
    const realms = requested === '' ? ['cn', 'global'] : [requested]
    const out: Array<{ realm: string; provider: string; uid: string; mode: string; nickname: string; note?: string }> = []
    for (const realm of realms) {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const [pins, notes] = await Promise.all([pool.getPins(), pool.getAccountNotes()])
      for (const [provider, pin] of Object.entries(pins)) {
        const account = await pool.getAccount(pin.uid)
        const note = lookupAccountNote(notes, pin.uid)
        out.push({
          realm,
          provider,
          uid: pin.uid,
          mode: pin.mode,
          nickname: account?.nickname ?? '',
          ...(note ? { note } : {}),
        })
      }
    }
    return json({ pins: out })
  }

  // ── 持久化账号备注（按 realm + uid 独立存储，删号重登自动保留） ──
  //
  // POST /admin/accounts/note { realm?, uid, note } → 保存或清空（note=''）备注
  if (path === '/admin/accounts/note' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: unknown; uid?: unknown; note?: unknown
    }
    const realm = typeof body.realm === 'string' && body.realm !== '' ? body.realm : 'cn'
    if (realm !== 'cn' && realm !== 'global') return jsonError(400, 'realm 只能是 cn 或 global', 'invalid_request_error')
    const uid = typeof body.uid === 'string' ? body.uid.trim() : ''
    if (uid === '') return jsonError(400, 'uid 必填', 'invalid_request_error')
    if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') {
      return jsonError(400, 'note 必须是字符串', 'invalid_request_error')
    }
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const res = await pool.setAccountNote(uid, body.note ?? '')
    if (!res.ok) return jsonError(400, res.error, 'invalid_request_error')
    return json({ ok: true, realm, uid: res.uid, note: res.note })
  }

  if (path === '/admin/pins' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: unknown; provider?: unknown; uid?: unknown; mode?: unknown
    }
    const realm = typeof body.realm === 'string' && body.realm !== '' ? body.realm : 'cn'
    if (realm !== 'cn' && realm !== 'global') return jsonError(400, 'realm 只能是 cn 或 global', 'invalid_request_error')
    const uid = typeof body.uid === 'string' ? body.uid.trim() : ''
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    if (uid === '') {
      const provider = typeof body.provider === 'string' ? body.provider : ''
      if (provider === '') return jsonError(400, '取消指定需要 provider', 'invalid_request_error')
      const pins = await pool.clearPin(provider)
      return json({ ok: true, realm, provider, pinned: null, pins })
    }
    const mode = body.mode === undefined ? 'only' : body.mode
    if (mode !== 'only' && mode !== 'prefer') {
      return jsonError(400, 'mode 只能是 only（只用它）或 prefer（优先用它）', 'invalid_request_error')
    }
    // 调用方带了 provider 时由 DO 校验一致（不一致**不写入**），
    // 防止「以为指定给 A 家、其实落到 B 家」
    const expected = typeof body.provider === 'string' ? body.provider : undefined
    const result = await pool.setPin(uid, mode, expected)
    if (!result.ok) {
      return result.code === 'not_found'
        ? jsonError(404, `${result.error}（realm=${realm}）`, 'not_found')
        : jsonError(400, result.error, 'invalid_request_error')
    }
    return json({ ok: true, realm, provider: result.provider, pinned: { uid, mode }, pins: result.pins })
  }

  // ── 限时补偿积分（wb 面板上那个「立即领取」按钮） ──
  //
  // ⚠️ 这是**一次性写操作**，故刻意**不**接进自动签到 / cron：
  //   活动是限时的（过了 end_time 就作废），误触没有第二次机会。
  //   参考实现对此有同样的纪律（详见 upstream/compensation.ts 模块头）。
  //
  // 两个端点分开：
  //   GET  /admin/compensation          → 只查状态（安全，可反复调）
  //   POST /admin/compensation/claim    → 真的领取（一次性）
  if (path === '/admin/compensation' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const only = url.searchParams.get('provider') ?? DEFAULT_PROVIDER
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      const providerId = account.provider ?? DEFAULT_PROVIDER
      if (providerId !== only) continue
      if (account.disabled) {
        results.push({ uid: account.uid, ok: false, detail: '账号已禁用' })
        continue
      }
      const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      if (credential === undefined) {
        results.push({ uid: account.uid, ok: false, detail: '账号缺少凭据' })
        continue
      }
      // ⚠️ 凭据字段是**驼峰** accessToken（ProviderCredential），不是 snake_case。
      const accessToken = credential.accessToken
      if (accessToken === undefined || accessToken === '') {
        results.push({ uid: account.uid, ok: false, detail: '凭据缺少 accessToken' })
        continue
      }
      try {
        const status = await fetchCompensationStatus({
          uid: account.uid, accessToken, realm: account.realm === 'global' ? 'global' : 'cn',
        }, env)
        results.push({
          uid: account.uid,
          nickname: account.nickname,
          ok: true,
          // ⚠️ undefined ⇒ 上游**没有这个活动**或形态不认识。
          // 如实标出来，不要编成 active:false（那是「活动已过期」的语义，不一样）。
          available: status !== undefined,
          status: status ?? null,
        })
      } catch (error) {
        results.push({
          uid: account.uid,
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ results, now: Date.now() })
  }

  if (path === '/admin/compensation/claim' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: string
      provider?: string
      uids?: unknown
    }
    const realm = body.realm ?? 'cn'
    const only = body.provider ?? DEFAULT_PROVIDER
    // uids 缺省 ⇒ 领**全部可领**的账号；显式传 [] ⇒ 一个都不领
    const wanted = Array.isArray(body.uids)
      ? body.uids.filter((x): x is string => typeof x === 'string')
      : undefined
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      const providerId = account.provider ?? DEFAULT_PROVIDER
      if (providerId !== only) continue
      if (wanted !== undefined && !wanted.includes(account.uid)) continue
      if (account.disabled) {
        results.push({ uid: account.uid, ok: false, detail: '账号已禁用' })
        continue
      }
      const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      if (credential === undefined) {
        results.push({ uid: account.uid, ok: false, detail: '账号缺少凭据' })
        continue
      }
      // ⚠️ 凭据字段是**驼峰** accessToken（ProviderCredential），不是 snake_case。
      const accessToken = credential.accessToken
      if (accessToken === undefined || accessToken === '') {
        results.push({ uid: account.uid, ok: false, detail: '凭据缺少 accessToken' })
        continue
      }
      try {
        // ⚠️ 领之前先查一次：已经领过的**不要**白打上游（一次性写操作尤其要克制），
        // 也避免把「已领取」误报成「领取失败」。
        const billing = { uid: account.uid, accessToken, realm: account.realm === 'global' ? 'global' : 'cn' } as const
        const status = await fetchCompensationStatus(billing, env)
        if (status === undefined) {
          results.push({ uid: account.uid, ok: false, detail: '查不到补偿状态（上游无此活动或形态已变）' })
          continue
        }
        if (status.claimed) {
          results.push({ uid: account.uid, ok: true, alreadyClaimed: true, detail: '该账号此前已领取' })
          continue
        }
        if (!status.active) {
          results.push({ uid: account.uid, ok: false, detail: '补偿活动已结束' })
          continue
        }
        const r = await claimCompensation(billing, env)
        results.push({
          uid: account.uid,
          nickname: account.nickname,
          ok: true,
          claimed: r.claimed,
          alreadyClaimed: r.alreadyClaimed,
          creditNum: status.creditNum,
          detail: r.message,
        })
      } catch (error) {
        results.push({
          uid: account.uid,
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ results, now: Date.now() })
  }

  if (path === '/admin/checkin/all' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; provider?: string }
    const realm = body.realm ?? 'cn'
    const only = body.provider ?? ''
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      const providerId = account.provider ?? DEFAULT_PROVIDER
      if (only !== '' && providerId !== only) continue
      if (account.disabled) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '账号已禁用' })
        continue
      }
      if (account.needsRelogin === true) {
        results.push({ uid: account.uid, provider: providerId, ok: false, skipped: true, detail: '账号需重新登录，跳过签到' })
        continue
      }
      const provider = findProvider(providerId)
      if (provider === undefined) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '未知供应商' })
        continue
      }
      // 国际版：2026-12-16 起每日签到活动已开放（每日 25 积分 + 里程碑），
      // 先领签到，再保留网页端活跃打卡（每日活跃积分）入队。
      if (isIntlWorkbuddy(account)) {
        let credential: ProviderCredential | undefined
        try {
          credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
        } catch (error) {
          results.push({
            uid: account.uid, provider: providerId, nickname: account.nickname, ok: false,
            detail: `凭据读取失败：${error instanceof Error ? error.message : String(error)}`,
          })
          continue
        }
        let checkinPart = '未签到'
        let checkinOk = false
        let checkinManual = false
        let gained: number | undefined
        let alreadyDone = false
        const boundIntl = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
        if (credential !== undefined && provider.capabilities.checkin && boundIntl.checkin !== undefined) {
          const checkinStartedAt = Date.now()
          try {
            let r: Awaited<ReturnType<NonNullable<Provider['checkin']>>>
            try {
              r = await boundIntl.checkin(credential, AbortSignal.timeout(30_000))
            } catch (err) {
              if (isCheckinAuthFailure(err) && boundIntl.refresh !== undefined && credential.refreshToken !== '') {
                try {
                  credential = await refreshWithSingleflight(boundIntl, account.uid, credential, AbortSignal.timeout(20_000), account.realm)
                  await pool.putCredential(account.uid, credential, Date.now()).catch(() => {})
                } catch (refreshErr) {
                  const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
                  if (providerId === DEFAULT_PROVIDER && isRefreshRevokedError(refreshErr)) {
                    await recordRevokedCredential(pool, providerId, account.uid, refreshErr, credential)
                  } else if (shouldMarkNeedsReloginForRefresh(providerId, refreshErr)) {
                    await pool.markNeedsRelogin(
                      account.uid,
                      msg,
                      Date.now(),
                      isRefreshRevokedError(refreshErr) ? { nonRenewable: true, refreshRevoked: true } : { nonRenewable: true },
                    ).catch(() => false)
                  } else if ((providerId === DEFAULT_PROVIDER || providerId === 'workbuddy') && isRefreshUnsureError(refreshErr)) {
                    await pool.noteRefreshTransientFailure?.(account.uid, Date.now(), { kind: 'unsure_refresh', reason: msg, version: buddyRefreshVersion(refreshErr) })?.catch(() => undefined)
                  }
                  throw refreshErr
                }
                r = await boundIntl.checkin(credential, AbortSignal.timeout(30_000))
              } else {
                throw err
              }
            }
            gained = r.gained
            alreadyDone = r.alreadyDone
            if (r.requiresManual === true && !r.alreadyDone) {
              checkinManual = true
              checkinPart = `需手动处理：${r.detail}`
              await pool.noteManualCheckinNotified(account.uid, Date.now()).catch(() => {})
            } else {
              checkinOk = true
              checkinPart = r.alreadyDone ? '今日已签到' : `签到成功 +${r.gained} 积分`
              const at = Date.now()
              await pool.noteCheckinDone(account.uid, at).catch(() => {})
              await pool.noteSuccess(account.uid, at, undefined, undefined, undefined, true, checkinStartedAt).catch(() => {})
              // 国际版新签到成功后即时刷新余额快照，避免面板积分延迟
              if (!r.alreadyDone && boundIntl.capabilities.balance && boundIntl.balance !== undefined) {
                try {
                  const bal = await boundIntl.balance(credential, AbortSignal.timeout(15_000))
                  await pool.updateBalance(account.uid, at, {
                    credits: bal.total,
                    expiring: bal.expiring,
                    earliestExpiry: bal.earliestExpiry,
                    packages: bal.packages,
                    unit: bal.unit,
                  })
                  await pool.clearHardIfRecovered(account.uid, bal.total, at).catch(() => {})
                } catch {
                  // 余额刷新失败不影响已成功的签到结果
                }
              }
            }
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error)
            if (isCheckinSecurityBlockedError(error)) {
              await pool.noteCheckinSecurityBlocked?.(account.uid, Date.now(), errMsg)?.catch(() => 0)
            }
            checkinPart = `签到失败：${errMsg}`
          }
        }
        let webagentOk = false
        let webagentPart = ''
        if (account.lastIntlChatDay === cstDay(Date.now())) {
          webagentOk = true
          webagentPart = '今日已完成网页端活跃打卡'
        } else {
          try {
            await startRun(env, {
              uid: account.uid, nickname: account.nickname, realm: account.realm, accessToken: '', plan: 'intlDaily',
            })
            webagentOk = true
            webagentPart = '已入队网页端活跃打卡（约 1–2 分钟跑完，结果见 /admin/tasks/status）'
          } catch (error) {
            webagentPart = `网页端活跃打卡入队失败：${error instanceof Error ? error.message : String(error)}`
          }
        }
        results.push({
          uid: account.uid,
          provider: providerId,
          nickname: account.nickname,
          ok: checkinOk || webagentOk,
          ...(checkinManual ? { requiresManual: true, skipped: true } : {}),
          alreadyDone,
          ...(gained === undefined ? {} : { gained }),
          detail: `${checkinPart}；${webagentPart}`,
        })
        continue
      }
      if (!provider.capabilities.checkin || provider.checkin === undefined) {
        // ⚠️ 显式说明原因，不静默跳过
        results.push({
          uid: account.uid,
          provider: providerId,
          ok: false,
          skipped: true,
          detail: provider.capabilities.checkinBlockedReason ?? '该供应商不支持签到',
        })
        continue
      }
      let credential: ProviderCredential | undefined
      try {
        credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      } catch (error) {
        results.push({
          uid: account.uid, provider: providerId, ok: false,
          detail: `凭据读取失败：${error instanceof Error ? error.message : String(error)}`,
        })
        continue
      }
      if (credential === undefined) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '账号缺少凭据' })
        continue
      }
      const bound = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : provider
      let beforeExtras = snapshotCredentialExtras(credential)
      let checkinVersion: string | null | undefined = null
      const checkinStartedAt = Date.now()
      try {
        checkinVersion = await checkinCredentialVersion(pool, providerId, account.uid, credential)
        let r: Awaited<ReturnType<NonNullable<Provider['checkin']>>>
        try {
          r = await bound.checkin!(credential, AbortSignal.timeout(30_000))
        } catch (err) {
          // 与 cron 同口径：凭据刚好过期时 401/403（含 UpstreamError 与 Raccoon 业务码）自动续期后重签一次
          if (isCheckinAuthFailure(err) && bound.refresh !== undefined && credential.refreshToken !== '') {
            try {
              checkinVersion = null
              const fresh = await refreshWithSingleflight(bound, account.uid, credential, AbortSignal.timeout(20_000), account.realm)
              await pool.putCredential(account.uid, fresh, Date.now())
              credential = fresh
              beforeExtras = snapshotCredentialExtras(fresh)
              checkinVersion = await checkinCredentialVersion(pool, providerId, account.uid, fresh)
            } catch (refreshErr) {
              if (providerId === DEFAULT_PROVIDER && isRefreshRevokedError(refreshErr)) {
                await recordRevokedCredential(pool, providerId, account.uid, refreshErr, credential)
              } else if (shouldMarkNeedsReloginForRefresh(providerId, refreshErr)) {
                const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
                await pool.markNeedsRelogin(
                  account.uid,
                  msg,
                  Date.now(),
                  isRefreshRevokedError(refreshErr) ? { nonRenewable: true, refreshRevoked: true } : { nonRenewable: true },
                ).catch(() => false)
              }
              throw refreshErr
            }
            r = await bound.checkin!(credential, AbortSignal.timeout(30_000))
          } else {
            throw err
          }
        }
        // ⚠️ requiresManual（豆包工作只读查询 / 商汤需官网滑块）：没有代签成功，
        // 绝不能写 lastCheckinDay 或 noteSuccess —— 否则面板谎报已签到。
        if (r.requiresManual === true && !r.alreadyDone) {
          results.push({
            uid: account.uid, provider: providerId, nickname: account.nickname,
            ok: true, skipped: true, requiresManual: true, alreadyDone: false,
            gained: r.gained, detail: r.detail,
          })
          continue
        }
        results.push({
          uid: account.uid, provider: providerId, nickname: account.nickname,
          ok: true, alreadyDone: r.alreadyDone, gained: r.gained, detail: r.detail,
        })
        // ⚠️ 记录**签到日**（面板「签到 YYYY-MM-DD」标签的数据源）。
        //
        // 原实现只调 `noteSuccess`，而它**不写** `lastCheckinDay` —— 于是那句
        // 「记录签到日」的注释从来没有兑现，面板标签永远为空（实测
        // `/admin/accounts` 上两个 buddy 账号的 `lastCheckinDay` 都是 `""`）。
        // Go 侧对应的 `Pool.NoteCheckinDone`（`internal/panel/panel.go:494,499`）
        // 与清熔断是两个独立动作，故这里也分两次调用。
        if (r.alreadyDone || r.gained >= 0) {
          const at = Date.now()
          await pool.noteCheckinDone(account.uid, at).catch(() => {})
          await pool.noteSuccess(account.uid, at, undefined, undefined, undefined, true, checkinStartedAt).catch(() => {})
          // 领到新积分或首次签到完成后立刻刷新余额快照，免用户再手动点刷新
          if (!r.alreadyDone && bound.capabilities.balance && bound.balance !== undefined) {
            try {
              const bal = await bound.balance(credential, AbortSignal.timeout(15_000))
              await pool.updateBalance(account.uid, at, {
                credits: bal.total,
                expiring: bal.expiring,
                earliestExpiry: bal.earliestExpiry,
                packages: bal.packages,
                unit: bal.unit,
              })
              await pool.clearHardIfRecovered(account.uid, bal.total, at).catch(() => {})
            } catch {
              // 余额刷新失败不影响已成功的签到与奖励结果
            }
          }
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error)
        if (isCheckinSecurityBlockedError(error)) {
          await pool.noteCheckinSecurityBlocked?.(account.uid, Date.now(), errMsg)?.catch(() => 0)
        }
        results.push({
          uid: account.uid, provider: providerId, nickname: account.nickname,
          ok: false, detail: errMsg,
        })
      } finally {
        if (checkinVersion !== null && snapshotCredentialExtras(credential) !== beforeExtras) {
          await syncCredentialExtras(pool, account.uid, credential, Date.now(), checkinVersion)
        }
      }
    }
    return json({
      realm,
      total: results.length,
      ok: results.filter((r) => r.ok === true && r.requiresManual !== true).length,
      skipped: results.filter((r) => r.skipped === true || r.requiresManual === true).length,
      failed: results.filter((r) => r.ok !== true && r.skipped !== true).length,
      results,
    })
  }

  // ── buddy 每日任务（签到 + 全部成长任务 + 真实对话任务 + 领奖） ──
  //
  // ⚠️ 刻意**不暴露 plan 选项**：用户要的是「一键做完」，不是「先想清楚要跑哪个计划」。
  //
  // ⚠️ **包含真实对话任务**（`includeRealChat: true`）——
  // 那些是真正**给积分**的任务（expert_5 / Expert_team_use_3 / skill_1 /
  // Expert_lighthouse / black_cat）。用户明确要求把它们一并做掉。
  //
  // 代价：每次执行会消耗极少量配额（每次都是 fast-model 的极短对话，
  // 且**先查进度**，已达标就跳过、不重复消耗）。故只在**用户手动点按钮**时
  // 走这条路径 —— 挂 cron 的自动计划仍然不含它们（见 plans.ts 的注释）。
  if (path === '/admin/tasks/daily-all' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const started: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      if ((account.provider ?? DEFAULT_PROVIDER) !== DEFAULT_PROVIDER) continue
      if (account.disabled || account.needsRelogin === true) continue
      try {
        const result = await startRun(env, {
          uid: account.uid,
          nickname: account.nickname,
          realm: account.realm,
          // 不在 TaskRunnerDO 持久化明文 accessToken：执行时由 DO 惰性读取最新凭据
          accessToken: '',
          plan: 'growth',
          // ⚠️ 关键：带上真实对话任务（它们才给积分）。
          // 漏了这个参数，用户点了按钮却拿不到那几个任务的积分。
          includeRealChat: true,
        })
        started.push({ uid: account.uid, nickname: account.nickname, queued: result.queued })
      } catch (error) {
        started.push({
          uid: account.uid, nickname: account.nickname,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ realm, started })
  }

  // ── 模型开关（面板用：打开/关闭某供应商下的模型） ──
  //
  // ⚠️ 与「模型级冷却」是**两个独立概念**，不共用一个字段：
  // - 冷却 = 上游限流，自动恢复；
  // - 停用 = 用户手动选择，只能手动恢复。
  // 混用会导致「手动停用的模型自动复活」这类难查的行为。
  if (path === '/admin/providers/models/toggle' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: string; provider?: string; model?: string; enabled?: boolean
    }
    const providerId = body.provider ?? ''
    const model = body.model ?? ''
    // ⚠️ 用「该供应商账号实际所在的分片」，否则国际版的开关会写错分片
    const realm = await realmForProvider(env, providerId, body.realm)
    if (providerId === '' || model === '') {
      return jsonError(400, 'provider 与 model 必填', 'invalid_request')
    }
    await writeDisabledModels(env, providerId, realm, (current) => {
      if (body.enabled === false) current.add(model)
      else current.delete(model)
    })
    return json({ ok: true, provider: providerId, model, enabled: body.enabled !== false })
  }

  // ── 批量设置（一键关闭 / 一键开启全部） ──
  //
  // ⚠️ 必须服务端批量，不能让前端循环调 N 次 toggle ——
  // 那会产生 N 次 DO 往返，且中途失败会留下「关了一半」的不一致状态。
  if (path === '/admin/providers/models/bulk' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      realm?: string; provider?: string; models?: unknown; enabled?: boolean
    }
    const providerId = body.provider ?? ''
    if (providerId === '') return jsonError(400, 'provider 必填', 'invalid_request')
    // ⚠️ 同上：国际版在 global 分片
    const realm = await realmForProvider(env, providerId, body.realm)
    if (!Array.isArray(body.models)) return jsonError(400, 'models 必须是数组', 'invalid_request')

    const ids = body.models.filter((m): m is string => typeof m === 'string' && m !== '')
    const size = await writeDisabledModels(env, providerId, realm, (current) => {
      if (body.enabled === false) for (const id of ids) current.add(id)
      else for (const id of ids) current.delete(id)
    })
    return json({ ok: true, provider: providerId, changed: ids.length, disabledCount: size })
  }

  // ── 模型资费探针（发送 1-token 极简请求，检查上游返回的 usage.credit 判定是否免费） ──
  if (path === '/admin/models/probe' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { model?: string; credits?: string }
    const model = body.model ?? ''
    if (model === '') return jsonError(400, 'model 必填', 'invalid_request')

    try {
      const probeReq = new Request('https://internal/v1/chat/completions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.API_KEY}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: '1' }],
          /**
           * 🔴 **不能给 1**（2026-10-21 实测缺陷）。
           *
           * 面板上出现过这样的探测结果：
           * ```
           * 探测: upstream_problem
           * 失败 · 1467ms · 上游返回了空响应（既没有正文/思考内容…）
           * 上游原文片段: …"model":"hy4-preview"…"delta":{"content":"","reasoning…
           * ```
           * 而那个账号的状态是「正常」、积分充足 —— **探测自己报了假警**。
           *
           * 原因：`hy4-preview` 是**推理模型**，`max_tokens: 1` 的那 1 个 token
           * 全被用在「思考」上，正文必然是空串。而网关的「空响应」兜底
           * （`server.ts` 的 `content === '' && reasoning_content === ''`）
           * 在 reasoning 也为空时就会如实报「上游返回了空响应」
           * ⇒ 探测把「我给的预算太小」误报成「上游有问题」。
           *
           * ⇒ 给一个能让推理模型「思考完还留一点给正文」的预算。
           * 32 足够：探测只问一句「1」，正常模型 1-2 个 token 就答完，
           * 推理模型也能产出非空 reasoning（判据已把 reasoning 算作内容）。
           */
          max_tokens: 32,
          stream: false,
        }),
      })

      // ⚠️ 分片消歧：根据模型前缀选择正确的 realm，国际版走 global，国内版走 cn
      const targetRealm = model.startsWith('workbuddy/') ? 'global' : 'cn'
      const gatewayResult = await handleChatCompletions(probeReq, env, targetRealm, ctx)
      const res = gatewayResult.response
      if (!res.ok) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
        return json({
          model,
          ok: false,
          isFree: false,
          credit: -1,
          error: errJson.error?.message ?? `HTTP ${res.status}`,
          status: '不可用',
        })
      }

      const reply = (await res.json().catch(() => ({}))) as {
        usage?: { credit?: number }
      }
      const rawCredit = reply.usage?.credit
      const hasCreditNum = typeof rawCredit === 'number' && Number.isFinite(rawCredit)
      const creditNum = hasCreditNum ? rawCredit : 0
      const officialCredits = body.credits?.trim() || ''

      // 资费判断：
      // 1. 若实测扣费 > 0，明确为计费模型
      // 2. 若实测扣费为 0，但官方倍率明确为非 0（如 x0.11、x0.51 等），绝不误标为免费 0 积分！
      // 3. 只有官方下发 x0.00 / x0 或确认为免费基模时，才标为 0 积分免费
      let isFree = false
      let statusText = ''

      if (creditNum > 0) {
        isFree = false
        statusText = `单次消耗 ~${creditNum} 积分`
      } else if (officialCredits && officialCredits !== 'x0.00' && officialCredits !== 'x0' && officialCredits !== '0') {
        isFree = false
        statusText = `${officialCredits} 倍率 (计费)`
      } else if (officialCredits === 'x0.00' || officialCredits === 'x0' || officialCredits === '0') {
        isFree = true
        statusText = '0 积分 (完全免费)'
      } else {
        // 未声明倍率且单字扣费为 0 的模型
        isFree = creditNum === 0
        statusText = isFree ? '免费 (0积分)' : `消耗 ${creditNum} 积分`
      }

      return json({
        model,
        ok: true,
        isFree,
        credit: creditNum,
        officialCredits: officialCredits || undefined,
        status: statusText,
      })
    } catch (error) {
      return json({
        model,
        ok: false,
        isFree: false,
        credit: -1,
        error: error instanceof Error ? error.message : String(error),
        status: '检测失败',
      })
    }
  }

  // ── 清除模型级冷却（「解冻」） ──
  // ⚠️ 必须有的运维入口：模型级退避 6h 起步，而有些失败其实是**我方**问题
  // （如模型名带前缀被上游判为「没有这个模型」），修好代码后不该再等 6 小时。
  if (path === '/admin/cooldowns/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; uid?: string; model?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const cleared = await pool.clearModelCooldowns(realm, body.uid, body.model)
    // 同时清账号级熔断/冷却（排查「明明健康却选不到号」时用）
    const resetCount = await pool.clearCooldowns(realm, body.uid)
    /**
     * 🔴 **「清空冷却」必须连两道全局闸门一起解**（2026-10-21 审查补，M5 指出高危）。
     *
     * ## 缺陷
     * 两道闸门（IP 级 WAF / 11140 波次暂停）是**分片级**状态，
     * 只有 `clearWafGate()` / `clearRestrictionGate()` 能解，
     * 而本端点原来只清 `modelCooldowns` + `clearCooldowns`（账号级），**不碰闸门**。
     *
     * ⇒ 用户点「清空冷却」看到 toast 成功、列表里账号也确实「正常」，
     * 但请求仍然**全部失败**，最长 30 分钟（波次暂停的窗口）。
     * 这是最难查的一类：UI 说好了，链路说没好。
     *
     * ## 为什么只在「整个分片」时解
     * 传了 `uid` 表示「只处理这一个号」，此时去解全分片闸门属于**越权副作用**
     *（用户以为只动了一个号，实际放开了整片）。故只在 `uid` 缺省时解。
     */
    let gatesCleared = false
    if (body.uid === undefined || body.uid === '') {
      await pool.clearWafGate().catch(() => undefined)
      await pool.clearRestrictionGate().catch(() => undefined)
      await pool.clearSessionDeadCircuit?.().catch(() => undefined)
      gatesCleared = true
    }
    return json({ ok: true, realm, cleared, resetCount, gatesCleared })
  }

  // ── 供应商目录（面板用：显示每家的能力与登录阻塞原因） ──
  if (path === '/admin/providers' && request.method === 'GET') {
    // ⚠️ 带上**面板设置**（顺序 + 已关闭的家）—— 面板据此渲染
    //   「供应商」卡片与排序。「关闭」是**服务端**状态（会真的影响
    //   `/v1/models` 与路由），不是浏览器 localStorage。
    //
    // ⚠️ 设置存在 `cn` 分片的 DO 里当全局值用（见 `getProviderSettings` 的说明）。
    // 读失败**不能让整个端点失败** —— 设置只是展示偏好，缺了就用默认顺序。
    let settings: { order: string[]; disabled: string[] } = { order: [], disabled: [] }
    try {
      const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      settings = await cnPool.getProviderSettings()
    } catch {
      // 用默认值（空顺序 = 注册表原顺序；无关闭）
    }
    return json({
      default: DEFAULT_PROVIDER,
      providers: providerCatalog(),
      order: settings.order,
      disabled: settings.disabled,
    })
  }

  // ── 改供应商面板设置（顺序 / 启用开关） ──
  //
  // ⚠️ 语义（用户明确）：
  // · **关闭 = 彻底关掉** ⇒ 该家的模型从 `/v1/models` 消失、也拒绝路由到它；
  // · **排序只影响面板展示**，**不**改默认供应商
  //  （裸模型名仍回落到 `DEFAULT_PROVIDER` —— 悄悄改掉既有请求的路由不可接受）。
  if (path === '/admin/providers/settings' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { order?: unknown; disabled?: unknown }
    const known = new Set(providerIds())
    const toIds = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && known.has(x)) : []
    // ⚠️ 未知 id 一律丢弃：否则一个笔误就会在存储里留下永远匹配不上的条目。
    const order = toIds(body.order)
    const disabled = toIds(body.disabled)
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    await cnPool.setProviderSettings({ order, disabled })
    return json({ ok: true, order, disabled })
  }

  // ── 国内版 Buddy 设备令牌（X-Device-Token）管理与脱敏状态（仅限主密钥 Bearer 鉴权） ──
  // 推送的令牌仅驻留内存、永不落盘，GET 接口绝不回显令牌正文。
  if (path === '/admin/device-token/persona' && request.method === 'GET') {
    const status = await getPersonaBrokerStatus()
    return json({ ok: true, status })
  }
  if (path === '/admin/device-token/persona/refresh' && request.method === 'POST') {
    const res = await triggerPersonaBrokerRefresh()
    return json(
      { ok: res.ok, ...(res.busy ? { busy: true } : {}), ...(res.error ? { error: { message: res.error } } : {}), status: res.status },
      res.ok ? 200 : (res.statusCode ?? 500),
    )
  }
  if (path === '/admin/device-token/persona/config' && request.method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = (await readJsonCapped(request, 16 * 1024)) as Record<string, unknown>
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ error: { message: '请求体过大（上限 16 KiB）' } }, 413)
      }
      return json({ error: { message: '请求体必须是合法 JSON' } }, 400)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ error: { message: '配置必须是 JSON 对象' } }, 400)
    }
    const patch: PersonaBrokerConfigPatch = {}
    if (body.resetToEnv !== undefined) {
      if (typeof body.resetToEnv !== 'boolean') return json({ error: { message: 'resetToEnv 必须是布尔值' } }, 400)
      patch.resetToEnv = body.resetToEnv
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') return json({ error: { message: 'enabled 必须是布尔值' } }, 400)
      patch.enabled = body.enabled
    }
    if (body.strictAccountIsolation !== undefined) {
      if (typeof body.strictAccountIsolation !== 'boolean') {
        return json({ error: { message: 'strictAccountIsolation 必须是布尔值' } }, 400)
      }
      patch.strictAccountIsolation = body.strictAccountIsolation
    }
    if (body.refreshIntervalMs !== undefined) {
      if (typeof body.refreshIntervalMs !== 'number' || !Number.isInteger(body.refreshIntervalMs)) {
        return json({ error: { message: 'refreshIntervalMs 必须是整数' } }, 400)
      }
      patch.refreshIntervalMs = body.refreshIntervalMs
    }
    if (body.uids !== undefined) {
      let rawUids: string[]
      if (typeof body.uids === 'string') {
        rawUids = body.uids.split(/[\s,;]+/).filter(Boolean)
      } else if (Array.isArray(body.uids) && body.uids.every((x) => typeof x === 'string')) {
        rawUids = body.uids as string[]
      } else {
        return json({ error: { message: 'uids 必须是字符串数组或逗号分隔字符串' } }, 400)
      }
      const normUids = Array.from(new Set(rawUids.map((x) => normalizeBuddyUid(x)).filter(Boolean)))
      if (normUids.length > 256) {
        return json({ error: { message: 'uids 最多允许 256 个账号' } }, 400)
      }
      for (const u of normUids) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(u)) {
          return json({ error: { message: 'uids 含非法账号标识（仅允许字母、数字、下划线与短横线）' } }, 400)
        }
      }
      patch.uids = normUids
    }
    if (body.proxyUrl !== undefined) {
      if (typeof body.proxyUrl !== 'string') return json({ error: { message: 'proxyUrl 必须是字符串' } }, 400)
      const p = body.proxyUrl.trim()
      if (p.length > 512) return json({ error: { message: 'proxyUrl 长度不能超过 512 字节' } }, 400)
      if (p !== '') {
        try {
          const parsed = new URL(p)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return json({ error: { message: 'proxyUrl 仅支持 http:// 或 https:// 协议' } }, 400)
          }
        } catch {
          return json({ error: { message: 'proxyUrl 不是合法的 URL' } }, 400)
        }
      }
      patch.proxyUrl = p
    }
    const res = await savePersonaBrokerConfig(patch)
    return json(
      { ok: res.ok, ...(res.error ? { error: { message: res.error } } : {}), status: res.status },
      res.ok ? 200 : (res.statusCode ?? 400),
    )
  }
  if (path === '/admin/device-token/refresh' && request.method === 'POST') {
    const res = await triggerDeviceTokenRefresh()
    return json({ ok: true, refreshed: res.refreshed, status: res.status })
  }
  const acctDtMatch = /^\/admin\/accounts\/([^/]+)\/device-token$/.exec(path)
  if (path === '/admin/device-token' || acctDtMatch) {
    const encodedUid = acctDtMatch?.[1]
    let uid: string | undefined
    if (encodedUid !== undefined) {
      try {
        uid = decodeURIComponent(encodedUid)
      } catch {
        return json({ error: { message: 'uid 编码非法' } }, 400)
      }
      if ((url.searchParams.get('realm') ?? 'cn') !== 'cn') return json({ error: { message: '仅支持国内版' } }, 400)
      if (/^(?:work)?buddy:/.test(uid)) {
        // 历史国内版别名与现行国际版存储键同形，仅在能确认国内版归属时折叠。
        const bare = normalizeBuddyUid(uid)
        if (!validBuddyUid(bare) || uid !== uid.trim()) {
          return json({ error: { message: '国内版账号标识或分片非法' } }, 400)
        }
        const cn = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
        const intl = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
        const keys = [bare, 'buddy:' + bare, 'workbuddy:' + bare]
        const lookup = (pool: typeof cn) => Promise.all(keys.map(key => pool.getAccount(key)))
        const [local, foreign] = await Promise.all([lookup(cn), lookup(intl)])
        const owners = local.filter(Boolean)
        if (foreign.some(Boolean) || owners.length !== 1 || owners[0]?.provider !== 'buddy' || owners[0].realm !== 'cn') {
          return json({ error: { message: '无法确认历史标识对应的国内版账号，请使用国内版原始 UID。' } }, 400)
        }
        uid = bare
      }
      if (!validBuddyUid(uid)) return json({ error: { message: 'uid 非法' } }, 400)
    }
    const statusResponse = () => json({ ok: true, status: getDeviceTokenStatus(Date.now(), uid) })
    if (request.method === 'GET') return statusResponse()
    if (request.method === 'DELETE') {
      const all = !uid && ['1', 'true'].includes(url.searchParams.get('all') ?? '')
      clearDeviceToken({ uid, all })
      return statusResponse()
    }
    if (request.method !== 'PUT') {
      return json({ error: { message: '该路径不支持此操作。' } }, 405, { allow: 'GET, PUT, DELETE' })
    }
    let body: Record<string, unknown>
    try {
      body = (await readJsonCapped(request, 128 * 1024)) as Record<string, unknown>
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ error: { message: '请求体过大（上限 128 KiB）' } }, 413)
      }
      return json({ error: { message: '请求体必须是合法 JSON' } }, 400)
    }
    const saved = pushDeviceToken(body?.token, {
      uid, source: 'push', ttlSeconds: deviceTtlSeconds(body),
      platform: body?.platform ?? request.headers.get('X-Device-Platform'),
    })
    if (!saved.ok) return json({ error: { message: saved.error } }, 400)
    return statusResponse()
  }

  // ── 系统自带更新管理（仅限主密钥 Bearer 鉴权，子密钥已被上方鉴权拦截） ──
  if (path === '/admin/update/status' && request.method === 'GET') {
    return json({ ok: true, status: getSelfUpdateStatus() })
  }
  if (path === '/admin/update/check' && request.method === 'POST') {
    const res = await checkSelfUpdate()
    return json(
      { ok: res.ok, status: res.state, ...(res.error ? { error: { message: res.error, code: res.code } } : {}) },
      res.ok ? 200 : (res.status ?? 502),
    )
  }
  if (path === '/admin/update/config' && request.method === 'PUT') {
    let body: Record<string, unknown>
    try {
      body = (await readJsonCapped(request, 8 * 1024)) as Record<string, unknown>
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return json({ error: { message: '请求体过大（上限 8 KiB）' } }, 413)
      }
      return json({ error: { message: '请求体必须是合法 JSON' } }, 400)
    }
    const res = await saveSelfUpdateConfig(body)
    return json(
      { ok: res.ok, status: res.state, ...(res.error ? { error: { message: res.error, code: res.code } } : {}) },
      res.ok ? 200 : (res.status ?? 400),
    )
  }
  if (path === '/admin/update/apply' && request.method === 'POST') {
    let body: Record<string, unknown> = {}
    try {
      const text = await request.text()
      if (text.trim()) body = JSON.parse(text) as Record<string, unknown>
    } catch {
      return json({ error: { message: '请求体必须是合法 JSON' } }, 400)
    }
    const res = await applySelfUpdate({ force: body.force === true })
    return json(
      {
        ok: res.ok,
        restarting: Boolean(res.restarting),
        status: res.state,
        ...(res.activeRequests !== undefined ? { activeRequests: res.activeRequests } : {}),
        ...(res.error ? { error: { message: res.error, code: res.code } } : {}),
      },
      res.ok ? 200 : (res.status ?? 400),
    )
  }
  if (path === '/admin/update/rollback' && request.method === 'POST') {
    let body: Record<string, unknown> = {}
    try {
      const text = await request.text()
      if (text.trim()) body = JSON.parse(text) as Record<string, unknown>
    } catch {
      return json({ error: { message: '请求体必须是合法 JSON' } }, 400)
    }
    const backup = typeof body.backup === 'string' ? body.backup : undefined
    const res = await rollbackSelfUpdate({ backup })
    return json(
      {
        ok: res.ok,
        restarting: Boolean(res.restarting),
        status: res.state,
        ...(res.error ? { error: { message: res.error, code: res.code } } : {}),
      },
      res.ok ? 200 : (res.status ?? 400),
    )
  }

  // ── 防封（风控规避）配置 ──
  //
  // ⚠️ 与 `/admin/config/routing` **同款双分片镜像**：配置读的是「发起该请求的
  // realm」，只写 cn 会让国际版账号那一侧读到旧值（与永久积分锁同一个坑）。
  if (path === '/admin/config/safety' && request.method === 'GET') {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const config = await cnPool.getSafetyConfig()
    return json({ ok: true, config })
  }
  if (path === '/admin/config/safety' && request.method === 'POST') {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) return jsonError(400, '配置必须是 JSON 对象', 'invalid_config')
    if (body.limitChat !== undefined && typeof body.limitChat !== 'boolean') {
      return jsonError(400, 'limitChat 必须是布尔值。', 'invalid_config')
    }
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const config = await cnPool.setSafetyConfig(body)
    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.setSafetyConfig(config)
    // 立刻失效网关侧缓存：否则面板点完还要等 TTL 才看到效果，用户会以为没保存。
    resetSafetyConfigCache()
    return json({ ok: true, config })
  }

  // ── 数据面 CORS 白名单配置（持久化于 AccountPoolDO，跨 isolate 与容器重启生效；未覆盖时回落 CORS_ORIGINS 环境变量） ──
  if (path === '/admin/config/cors' && request.method === 'GET') {
    const envOrigins = resolveCorsOrigins(env)
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const persisted = await cnPool.getCorsConfig()
    corsConfigCache = { poolNs: env.ACCOUNT_POOL, at: Date.now(), value: persisted }
    const activeOrigins = persisted !== undefined ? (persisted.enabled ? persisted.origins : []) : envOrigins
    return json({
      ok: true,
      config: {
        enabled: activeOrigins.length > 0,
        origins: persisted?.origins ?? envOrigins,
        maxAge: persisted?.maxAge ?? CORS_DEFAULT_MAX_AGE,
        source: persisted !== undefined ? 'runtime' : 'env',
        envOrigins,
      },
    })
  }
  if (path === '/admin/config/cors' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      enabled?: unknown
      origins?: unknown
      maxAge?: unknown
      resetToEnv?: unknown
    }
    if (body.resetToEnv === true) {
      await writePersistedCorsConfig(env, null)
      const envOrigins = resolveCorsOrigins(env)
      return json({
        ok: true,
        config: {
          enabled: envOrigins.length > 0,
          origins: envOrigins,
          maxAge: CORS_DEFAULT_MAX_AGE,
          source: 'env',
          envOrigins,
        },
      })
    }

    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const curPersisted = await cnPool.getCorsConfig()
    const curOrigins = curPersisted?.origins ?? resolveCorsOrigins(env)
    let nextOrigins = curOrigins
    if (body.origins !== undefined) {
      const rawItems: unknown[] =
        typeof body.origins === 'string'
          ? body.origins.split(/[,\r\n]+/)
          : Array.isArray(body.origins)
            ? body.origins
            : [NaN]
      if (rawItems.length > 64) {
        return jsonError(400, '最多配置 64 条跨域来源', 'invalid_cors_origin')
      }
      const cleaned: string[] = []
      for (const item of rawItems) {
        if (typeof item !== 'string') {
          return jsonError(400, 'origins 必须是字符串或字符串数组', 'invalid_cors_origin')
        }
        if (item.trim() === '') continue
        const norm = normalizeCorsOrigin(item)
        if (norm === '') {
          return jsonError(
            400,
            `非法跨域来源「${item}」（请填写 * 或形如 https://app.example.com 的标准来源，不含路径与凭据）`,
            'invalid_cors_origin',
          )
        }
        if (!cleaned.includes(norm)) cleaned.push(norm)
      }
      nextOrigins = cleaned
    }

    let nextMaxAge = curPersisted?.maxAge ?? CORS_DEFAULT_MAX_AGE
    if (body.maxAge !== undefined) {
      if (typeof body.maxAge !== 'number' || !Number.isInteger(body.maxAge) || body.maxAge < 0 || body.maxAge > 7200) {
        return jsonError(400, 'maxAge 必须是 0–7200 之间的整数秒', 'invalid_cors_origin')
      }
      nextMaxAge = body.maxAge
    }

    const nextEnabled =
      typeof body.enabled === 'boolean' ? body.enabled : (curPersisted?.enabled ?? nextOrigins.length > 0)
    const saved = await writePersistedCorsConfig(env, {
      enabled: nextEnabled && nextOrigins.length > 0,
      origins: nextOrigins,
      maxAge: nextMaxAge,
    })
    return json({
      ok: true,
      config: {
        enabled: saved?.enabled ?? false,
        origins: saved?.origins ?? nextOrigins,
        maxAge: saved?.maxAge ?? nextMaxAge,
        source: 'runtime',
        envOrigins: resolveCorsOrigins(env),
      },
    })
  }

  // ── 聚合路由候选总览与自定义排序预览 ──
  if (path === '/admin/models/aggregate' && request.method === 'GET') {
    const overview = await loadAggregateOverview(env, 'cn', request.signal)
    return json({ ok: true, ...overview })
  }

  // ── 每模型近 30 天单模型扣分窗口实测烧分速率（合并 cn + global 分片） ──
  if (path === '/admin/models/cost-estimates' && request.method === 'GET') {
    const now = Date.now()
    const windowDays = 30
    const merged = new Map<
      string,
      { windows: number; requests: number; totalTokens: number; deltaCredits: number }
    >()
    for (const r of ['cn', 'global']) {
      try {
        const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(r))
        const stats = await pool.getModelCostRates(r, now, windowDays)
        for (const s of stats) {
          const k = `${s.provider}|${s.model}`
          const cur = merged.get(k) ?? { windows: 0, requests: 0, totalTokens: 0, deltaCredits: 0 }
          cur.windows += s.windows
          cur.requests += s.requests
          cur.totalTokens += s.totalTokens
          cur.deltaCredits += s.deltaCredits
          merged.set(k, cur)
        }
      } catch {
        // 单分片异常不拖垮整体查询
      }
    }
    const models: Record<
      string,
      { windows: number; requests: number; totalTokens: number; deltaCredits: number; creditsPer100M: number }
    > = {}
    for (const [k, v] of merged.entries()) {
      models[k] = {
        ...v,
        deltaCredits: Math.round(v.deltaCredits * 100) / 100,
        creditsPer100M: v.totalTokens > 0 ? Math.round(((v.deltaCredits / v.totalTokens) * 100_000_000) * 100) / 100 : 0,
      }
    }
    return json({ ok: true, windowDays, models })
  }

  // ── 路由与调度策略配置 ──
  if (path === '/admin/config/routing' && request.method === 'GET') {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const config = await cnPool.getRoutingConfig()
    const effectiveAutoCont =
      typeof config.autoContinuation === 'boolean' ? config.autoContinuation : await isAutoContinuationEnabled(env)
    return json({ ok: true, config: { ...config, autoContinuation: effectiveAutoCont } })
  }
  if (path === '/admin/config/routing' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    if (body.corsOrigins !== undefined) {
      const curPersisted = await readPersistedCorsConfig(env)
      const parsed =
        typeof body.corsOrigins === 'string' || Array.isArray(body.corsOrigins)
          ? parseCorsOrigins(body.corsOrigins as string | string[])
          : []
      await writePersistedCorsConfig(env, {
        enabled: parsed.length > 0,
        origins: parsed,
        maxAge: curPersisted?.maxAge ?? CORS_DEFAULT_MAX_AGE,
      })
    }
    const routingInput: Record<string, unknown> = { ...body }
    if (body.autoContinuation !== undefined) {
      routingInput.autoContinuation = body.autoContinuation === null ? null : Boolean(body.autoContinuation)
    }
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const config = await cnPool.setRoutingConfig(routingInput)
    // ⚠️ 必须镜像到 global 分片：国际版账号在那里选号 / 记冷却，
    // 只写 cn 会让「负载均衡模式」「软冷却时长」「自动续写」对国际版账号不生效（与永久积分锁同一个坑）。
    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.setRoutingConfig(
      body.autoContinuation === null ? { ...config, autoContinuation: null } : config,
    )
    setAutoContinuationOverride(undefined)
    resetMaxRotateCache()
    const effectiveAutoCont =
      typeof config.autoContinuation === 'boolean' ? config.autoContinuation : resolveAutoContinuation(env)
    return json({ ok: true, config: { ...config, autoContinuation: effectiveAutoCont } })
  }

  // ── 出口感知统一模型映射配置（持久化至 cnPool + 镜像 globalPool + 短 TTL 缓存即时失效） ──
  if (path === '/admin/config/unified-models' && request.method === 'GET') {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const config = await cnPool.getUnifiedModelsConfig()
    setUnifiedModelsConfigCache(env, config)
    return json({ ok: true, config })
  }
  if (path === '/admin/config/unified-models' && request.method === 'POST') {
    let body: unknown
    try {
      body = await readJsonCapped(request)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return jsonError(413, error.message, 'payload_too_large')
      }
      return jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error')
    }
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      return jsonError(400, '统一模型配置必须是 JSON 对象或 null', 'invalid_request_error')
    }
    const payload =
      body !== null && (body as { reset?: unknown }).reset === true ? null : body
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const saved = await cnPool.setUnifiedModelsConfig(payload)
    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.setUnifiedModelsConfig(saved)
    setUnifiedModelsConfigCache(env, saved)
    return json({ ok: true, config: saved })
  }

  // ── 网关规则化中间件流水线 + 暗中偷换模型监测配置（双分片同步 + 主密钥鉴权） ──
  if (path === '/admin/config/gateway-middleware' && request.method === 'GET') {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const config = await cnPool.getGatewayMiddlewareConfig()
    setGatewayMiddlewareConfigCache(env, config)
    const doStats = await cnPool.getSwapStats().catch(() => emptySwapStats())
    const swapStats = mergeSwapStats(doStats, getLocalSwapStats())
    return json({
      ok: true,
      config,
      swapStats,
      builtinWhitelist: BUILTIN_SWAP_WHITELIST_PAIRS,
    })
  }
  if (
    path === '/admin/config/gateway-middleware' &&
    (request.method === 'PUT' || request.method === 'POST')
  ) {
    let body: unknown
    try {
      body = await readJsonCapped(request)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return jsonError(413, error.message, 'payload_too_large')
      }
      return jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error')
    }
    if (body !== null && (typeof body !== 'object' || Array.isArray(body))) {
      return jsonError(400, '网关中间件配置必须是 JSON 对象或 null', 'invalid_request_error')
    }
    const payload = body !== null && (body as { reset?: unknown }).reset === true ? null : body
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const saved = await cnPool.setGatewayMiddlewareConfig(payload)
    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.setGatewayMiddlewareConfig(saved)
    setGatewayMiddlewareConfigCache(env, saved)
    const doStats = await cnPool.getSwapStats().catch(() => emptySwapStats())
    const swapStats = mergeSwapStats(doStats, getLocalSwapStats())
    return json({
      ok: true,
      config: saved,
      swapStats,
      builtinWhitelist: BUILTIN_SWAP_WHITELIST_PAIRS,
    })
  }
  if (path === '/admin/config/gateway-middleware/swap-stats/clear' && request.method === 'POST') {
    clearLocalSwapStats()
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    await cnPool.clearSwapStats().catch(() => emptySwapStats())
    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.clearSwapStats().catch(() => emptySwapStats())
    resetGatewayMiddlewareConfigCache()
    return json({ ok: true, swapStats: emptySwapStats() })
  }

  // ── 系统内置已知模型目录 ──
  if (path === '/admin/models/builtin' && request.method === 'GET') {
    const models = getBuiltinModels()
    return json({ ok: true, data: models, total: models.length })
  }

  // ═══════════════════ 自定义 API Key（子密钥） ═══════════════════
  //
  // ## 为什么子密钥必须只有主密钥能管
  //
  // 这几个端点全部在下面的「先过 admin 鉴权」段落之后，故天然只认主密钥 ——
  // 子密钥连**列列表**都不行。否则一把泄漏的子密钥可以自己给自己扩容。
  //
  // ## 明文只在两个地方出现
  //
  // ① 创建响应；② 重置响应。之后**永不回显**（库里只有哈希）。
  // 这是刻意的：若列表能回显明文，那么任何一次面板 XSS / 屏幕截图
  // 就等于密钥泄漏 —— 而用户本来只需保存一次。

  if (path === '/admin/apikeys' && request.method === 'GET') {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const records = await pool.listApiKeys()
    const usages = await pool.listApiKeyUsages()
    const now = Date.now()
    const keys = records.map((r) => {
      let u = usages[r.id] ?? emptyApiKeyUsage()
      // ⚠️ 面板展示要反映**当前窗口**：窗口已过期就展示归零后的值，
      // 否则用户会看到「上一窗口用满了」而实际新窗口是空的（误判成超额）。
      if (isWindowExpired(u, r.limits, now)) u = resetUsageWindow(u, now)
      return toApiKeyView(r, u)
    })
    // 最近创建的在前（新加的更容易找到）
    keys.sort((a, b) => b.createdAt - a.createdAt)
    return json({ keys, now })
  }

  if (path === '/admin/apikeys' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 60) : '未命名'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    // ⚠️ 生成→哈希→存库；明文只在本次响应里返回。
    const plaintext = generateApiKey()
    const record = await pool.addApiKey({
      name,
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
    })
    // 创建时就可以带上限制（面板的「新建」表单支持一次填完）
    const limits = normalizeApiKeyLimits(body.limits)
    const saved = await pool.updateApiKey(record.id, { limits })
    if (saved === undefined) return jsonError(500, '创建后回读失败', 'internal_error')
    return json({
      // ⚠️ **只在这里出现一次**（面板必须提示用户立即复制）
      key: plaintext,
      record: toApiKeyView(saved, emptyApiKeyUsage()),
    })
  }

  if (path === '/admin/apikeys/update' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const patch: { name?: string; enabled?: boolean; limits?: ReturnType<typeof normalizeApiKeyLimits> } = {}
    if (typeof body.name === 'string' && body.name.trim() !== '') patch.name = body.name.trim().slice(0, 60)
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
    if (body.limits !== undefined) patch.limits = normalizeApiKeyLimits(body.limits)
    const updated = await pool.updateApiKey(id, patch)
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    const usage = await pool.getApiKeyUsage(id)
    return json({ ok: true, record: toApiKeyView(updated, usage) })
  }

  // ⚠️ 重命名端点路径带 `reset` + POST：语义上「生成新的密钥材料」
  // 是**不可逆**的操作（旧 Key 立刻失效），不能是 GET。
  if (path === '/admin/apikeys/reset' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const plaintext = generateApiKey()
    const updated = await pool.updateApiKey(id, {
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
    })
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    // ⚠️ 重置后同时**清空用量**：新密钥不该继承旧密钥的配额消耗
    //（否则用户「重置一下」发现还是超限，会以为重置没生效）。
    await pool.resetApiKeyUsage(id)
    const usage = await pool.getApiKeyUsage(id)
    return json({ key: plaintext, record: toApiKeyView(updated, usage) })
  }

  if (path === '/admin/apikeys/remove' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const removed = await pool.removeApiKey(id)
    // ⚠️ 删除不存在的条目返回 404（而不是静默 ok）——
    // 静默成功会让用户以为删掉了，刷新后它又回来了。
    if (!removed) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    return json({ ok: true })
  }

  if (path === '/admin/apikeys/reset-usage' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { id?: unknown }
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const okReset = await pool.resetApiKeyUsage(id)
    if (!okReset) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    return json({ ok: true })
  }

  // ── ZCode 一亿 Token 活动：可领套餐查询 ──
  if (path === '/admin/providers/zcode/plans' && request.method === 'GET') {
    const uid = (url.searchParams.get('uid') ?? '').trim()
    if (uid === '') return jsonError(400, '缺少 uid', 'bad_request')
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const account = await pool.getAccount(uid)
    if (account === undefined) return jsonError(404, `找不到账号「${uid}」`, 'not_found')
    if ((account.provider ?? DEFAULT_PROVIDER) !== 'zcode') {
      return jsonError(400, '该账号不是 ZCode 账号', 'bad_request')
    }
    const credential = (await pool.getCredential(uid)) as ProviderCredential | undefined
    if (credential === undefined) return jsonError(404, '账号缺少凭据', 'not_found')
    if (credential.provider !== 'zcode') return jsonError(400, '该账号不是 ZCode 账号', 'bad_request')
    const { collectZcodeClaimablePlans } = await import('./providers/zcode.js')
    try {
      const result = await collectZcodeClaimablePlans(credential, AbortSignal.timeout(25_000))
      return json({ ok: true, uid, ...result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return jsonError(502, message, 'zcode_plans_failed')
    }
  }

  // ── ZCode 一亿 Token 活动：正式领卡（需验证码参数） ──
  if (path === '/admin/providers/zcode/claim' && request.method === 'POST') {
    const rawBody = await request.json().catch(() => undefined)
    const body = typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
      ? rawBody as Record<string, unknown>
      : undefined
    if (body === undefined) return jsonError(400, '请求体必须是合法 JSON 对象', 'bad_request')
    const uid = typeof body['uid'] === 'string' ? body['uid'].trim() : ''
    const planId = typeof body['planId'] === 'string' ? body['planId'].trim() : ''
    const captchaVerifyParam = typeof body['captchaVerifyParam'] === 'string' ? body['captchaVerifyParam'].trim() : ''
    if (uid === '' || planId === '' || captchaVerifyParam === '') {
      return jsonError(400, '缺少 uid / planId / captchaVerifyParam', 'bad_request')
    }
    const realm = typeof body['realm'] === 'string' && body['realm'].trim() !== '' ? body['realm'].trim() : 'cn'
    const captchaRegion = typeof body['captchaRegion'] === 'string' ? body['captchaRegion'].trim() : undefined
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const account = await pool.getAccount(uid)
    if (account === undefined) return jsonError(404, `找不到账号「${uid}」`, 'not_found')
    if ((account.provider ?? DEFAULT_PROVIDER) !== 'zcode') {
      return jsonError(400, '该账号不是 ZCode 账号', 'bad_request')
    }
    const credential = (await pool.getCredential(uid)) as ProviderCredential | undefined
    if (credential === undefined) return jsonError(404, '账号缺少凭据', 'not_found')
    if (credential.provider !== 'zcode') return jsonError(400, '该账号不是 ZCode 账号', 'bad_request')
    const { submitZcodePlanClaim, zcodeProvider } = await import('./providers/zcode.js')
    let result
    try {
      result = await submitZcodePlanClaim(
        credential,
        {
          planId,
          captchaVerifyParam,
          ...(captchaRegion === undefined || captchaRegion === '' ? {} : { captchaRegion }),
        },
        AbortSignal.timeout(25_000),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return jsonError(502, message, 'zcode_claim_failed')
    }
    let balanceUpdated = false
    if (result.ok === true && zcodeProvider.balance !== undefined) {
      try {
        const bal = await zcodeProvider.balance(credential, AbortSignal.timeout(15_000))
        const at = Date.now()
        await pool.updateBalance(uid, at, {
          credits: bal.total,
          expiring: bal.expiring,
          earliestExpiry: bal.earliestExpiry,
          packages: bal.packages,
          unit: bal.unit,
        })
        await pool.clearHardIfRecovered(uid, bal.total, at)
        balanceUpdated = true
      } catch {
        balanceUpdated = false
      }
    }
    return json({ ...result, balanceUpdated })
  }

  // ── 按供应商列模特（面板用） ──
  if (path === '/admin/providers/models' && request.method === 'GET') {
    const providerId = url.searchParams.get('provider') ?? DEFAULT_PROVIDER
    const provider = findProvider(providerId)
    if (provider === undefined) return jsonError(404, `未知供应商「${providerId}」`, 'unknown_provider')
    if (!provider.capabilities.listModels) {
      return json({ provider: providerId, models: [], note: '该供应商不支持列出模型' })
    }
    // ⚠️ **必须同时查 cn 与 global 两个 realm**。
    // 账号按凭据里的 realm 分片存（如 WorkBuddy 国际版的凭据 realm 就是 global），
    // 只查 cn 会让国际版账号「看起来不存在」—— 实测踩到：
    // 面板显示「没有该供应商的账号」，而账号其实好好地存在 global 里。
    const candidates: CatalogCandidate[] = []
    const now = Date.now()
    for (const realm of ['cn', 'global']) {
      const candidatePool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const accounts = await candidatePool.listAccounts(realm, now)
      for (const a of accounts) {
        if ((a.provider ?? DEFAULT_PROVIDER) !== providerId) continue
        if (a.disabled === true || a.needsRelogin === true) continue
        candidates.push({ pool: candidatePool, uid: a.uid, healthy: healthy(a, now), realm })
      }
    }
    if (candidates.length === 0) {
      return json({ provider: providerId, models: [], note: '没有该供应商的可用账号，无法拉取模型目录' })
    }
    const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
    let models: ProviderModel[]
    try {
      models = await fetchProviderModelsWithFallback({
        env,
        providerId,
        candidates,
        forceRefresh,
      })
    } catch (error) {
      return jsonError(
        502,
        error instanceof Error ? error.message : String(error ?? '模型目录拉取失败'),
        'list_models_failed',
      )
    }
    {
      // 带上「是否被用户停用」标记，供面板渲染开关
      // ⚠️ 合并**两个分片**的停用列表：停用记录是按供应商存在各自分片里的，
      // 只看当前分片会让「在另一个分片关掉的模型」重新显示为启用。
      const set = new Set<string>()
      for (const p of ['cn', 'global']) {
        const other = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(p))
        for (const id of await other.getDisabledModels(providerId)) set.add(id)
      }
      return json({
        provider: providerId,
        models: models.map((m) => ({ ...m, disabled: set.has(m.id) })),
        disabledCount: set.size,
      })
    }
  }

  // ── 用量统计 ──
  if (path === '/admin/usage' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // ⚠️ 时间窗：`days` 参数（1 = 今日 / 7 / 30 / 0 = 全部）。
    //
    // ## 🔴 为什么必须有这个参数（用户报「用量始终是 500 不动」）
    //
    // 那不是 HTTP 500 —— 是旧实现的 `total` **撞上了明细环形缓冲的上限**
    //（`USAGE_RING_SIZE = 500`），且**完全没有时间窗概念**：无论用多久、
    // 用多少，概览永远显示 500，且答不出「今天/本周用了多少」。
    //
    // ⇒ 现在汇总走**按天聚合**（跨天保留 90 天），窗口内的数量不再被封顶。
    //
    // ⚠️ 非法值一律回退「全部」（= 0），**不猜**用户意图：
    // 传 `days=abc` 时报错还是给全部？给全部更安全（不会让页面空白）。
    const rawDays = url.searchParams.get('days')
    const parsedDays = rawDays === null ? 0 : Number(rawDays)
    const days = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.floor(parsedDays) : 0
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const summary = await pool.usageSummary(days)
    return json({ realm, ...summary })
  }
  if (path === '/admin/usage/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearUsage()
    return json({ ok: true, realm })
  }

  // ── 请求日志（SQLite 原生索引表，支持多维筛选与分页） ──
  if (path === '/admin/logs' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10)
    const model = url.searchParams.get('model')?.trim() || undefined
    const uid = url.searchParams.get('uid')?.trim() || undefined
    const type = url.searchParams.get('type')?.trim() || undefined
    const q = url.searchParams.get('q')?.trim() || undefined
    const rawStatus = url.searchParams.get('status')?.trim()
    let status: 'ok' | 'error' | number | undefined
    if (rawStatus === 'ok' || rawStatus === 'error') status = rawStatus
    else if (rawStatus) {
      const n = Number.parseInt(rawStatus, 10)
      if (Number.isFinite(n)) status = n
    }
    const sinceRaw = url.searchParams.get('since')
    const untilRaw = url.searchParams.get('until')
    const since = sinceRaw ? Number(sinceRaw) : undefined
    const until = untilRaw ? Number(untilRaw) : undefined
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const res = await pool.queryLogs({
      limit: Number.isFinite(limit) ? limit : 100,
      offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
      ...(model !== undefined ? { model } : {}),
      ...(uid !== undefined ? { uid } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(q !== undefined ? { q } : {}),
      ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
      ...(until !== undefined && Number.isFinite(until) ? { until } : {}),
    })
    return json({ realm, logs: res.items, total: res.total })
  }
  if (path === '/admin/logs/clear' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearLogs()
    return json({ ok: true, realm })
  }

  // ── SQLite 积分真实扣分账本与每 100M Token 实测烧分换算 ──
  if (path === '/admin/credits/analytics' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const days = Math.max(1, Math.min(30, Number.parseInt(url.searchParams.get('days') ?? '1', 10) || 1))
    const untilMs = Date.now()
    const sinceMs = untilMs - days * 24 * 60 * 60 * 1000
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const [deltas, modelRates] = await Promise.all([
      pool.getCreditDeltas(sinceMs, untilMs),
      pool.getModelCreditRates(sinceMs, untilMs),
    ])
    return json({ ok: true, realm, days, since: sinceMs, until: untilMs, deltas, modelRates })
  }

  // 按 UTC+8 自然日查询积分消耗：GET /admin/credits/daily?realm=cn&date=YYYY-MM-DD
  // 同时给出「逐笔请求实测扣分」与「余额快照 burn/gained（含签到入账与净变动）」两个互补口径。
  if (path === '/admin/credits/daily' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const rawDate = (url.searchParams.get('date') ?? '').trim()
    const todayUtc8 = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayUtc8
    const sinceMs = Date.parse(`${date}T00:00:00+08:00`)
    if (!Number.isFinite(sinceMs)) {
      return json({ ok: false, error: 'invalid date, expected YYYY-MM-DD' }, 400)
    }
    const dayEndMs = sinceMs + 86_400_000
    // 历史日截止到当日最后一毫秒（dayEndMs - 1），避免次日 00:00:00.000 的整点快照被前后两天双计；
    // 未来日期时 Math.min 会得到 now < sinceMs，响应里再夹到 >= sinceMs 避免 until < since。
    const isToday = date === todayUtc8
    const untilMs = Math.min(isToday ? dayEndMs : dayEndMs - 1, Date.now())
    const trendStartDay = new Date(sinceMs - 6 * 86_400_000 + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const res = await pool.getDailyCredits(sinceMs, Math.max(sinceMs, untilMs), trendStartDay)
    return json({
      ok: true,
      realm,
      date,
      timezone: 'UTC+8',
      since: sinceMs,
      until: Math.max(sinceMs, untilMs),
      ...res,
    })
  }

  // 按天过期积分日历（主密钥保护）：GET /admin/credits/expiry-schedule?days=7|30|all&realm=all|cn|global
  if (path === '/admin/credits/expiry-schedule' && request.method === 'GET') {
    const rawDays = (url.searchParams.get('days') ?? '30').trim().toLowerCase()
    if (rawDays !== '7' && rawDays !== '30' && rawDays !== 'all') {
      return json({ ok: false, error: 'invalid days, expected 7|30|all' }, 400)
    }
    const rawRealm = (url.searchParams.get('realm') ?? 'all').trim().toLowerCase()
    if (rawRealm !== 'all' && rawRealm !== 'cn' && rawRealm !== 'global') {
      return json({ ok: false, error: 'invalid realm, expected all|cn|global' }, 400)
    }
    const windowDays = rawDays === 'all' ? Number.POSITIVE_INFINITY : Number(rawDays)
    const CST_OFFSET = 8 * 60 * 60 * 1000
    const DAY_MS = 86_400_000
    const now = Date.now()
    const fmtUtc8Day = (ms: number): string => new Date(ms + CST_OFFSET).toISOString().slice(0, 10)
    const today = fmtUtc8Day(now)
    const todayStartMs = Date.parse(`${today}T00:00:00+08:00`)

    const realms: Array<'cn' | 'global'> = rawRealm === 'all' ? ['cn', 'global'] : [rawRealm]
    const allDays = new Map<
      string,
      {
        day: string
        daysLeft: number
        total: number
        accounts: Array<{ uid: string; provider: string; realm: 'cn' | 'global'; nickname: string; note?: string; amount: number }>
      }
    >()
    const accountSet = new Set<string>()
    let totalTimed = 0
    let within7d = 0
    let within30d = 0
    let windowTotal = 0

    for (const r of realms) {
      const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(r))
      const [rows, notes] = await Promise.all([stub.listAccounts(r, now), stub.getAccountNotes()])
      for (const a of rows) {
        if (a.disabled) continue
        if (normalizeBalanceUnit(a.balanceUnit, a.provider) !== 'credit') continue
        const eff = resolveEffectiveCredits(a, now)
        if (eff.credits <= 0) continue
        const sourceBuckets =
          Array.isArray(a.timedBuckets) && a.timedBuckets.length > 0 ? a.timedBuckets : eff.activeBuckets
        if (!sourceBuckets || sourceBuckets.length === 0) continue

        const sorted = [...sourceBuckets]
          .filter((b) => Number.isFinite(b.expiry) && b.expiry > now && Number.isFinite(b.amount) && b.amount > 0)
          .sort((x, y) => x.expiry - y.expiry)
        if (sorted.length === 0) continue

        let cap = eff.credits
        const perDay = new Map<string, number>()
        for (const b of sorted) {
          if (cap <= 0) break
          const take = round6(Math.min(b.amount, cap))
          if (take <= 0) continue
          cap = round6(cap - take)
          const day = fmtUtc8Day(b.expiry)
          perDay.set(day, round6((perDay.get(day) ?? 0) + take))
        }
        if (perDay.size === 0) continue

        let touchedInWindow = false
        for (const [day, amount] of perDay) {
          const dayStartMs = Date.parse(`${day}T00:00:00+08:00`)
          const daysLeft = Math.max(0, Math.round((dayStartMs - todayStartMs) / DAY_MS))
          totalTimed = round6(totalTimed + amount)
          if (daysLeft <= 7) within7d = round6(within7d + amount)
          if (daysLeft <= 30) within30d = round6(within30d + amount)
          if (daysLeft <= windowDays) {
            windowTotal = round6(windowTotal + amount)
            touchedInWindow = true
            let entry = allDays.get(day)
            if (!entry) {
              entry = { day, daysLeft, total: 0, accounts: [] }
              allDays.set(day, entry)
            }
            entry.total = round6(entry.total + amount)
            const note = lookupAccountNote(notes, a.uid)
            entry.accounts.push({
              uid: a.uid,
              provider: a.provider,
              realm: r,
              nickname: a.nickname || a.uid,
              ...(note ? { note } : {}),
              amount,
            })
          }
        }
        if (touchedInWindow) accountSet.add(`${r}:${a.uid}`)
      }
    }

    const days = [...allDays.values()]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => ({
        ...d,
        accounts: [...d.accounts].sort((a, b) => b.amount - a.amount),
      }))

    return json({
      ok: true,
      daysParam: rawDays,
      realm: rawRealm,
      summary: {
        today,
        totalTimed,
        windowTotal,
        within7d,
        within30d,
        bucketDays: days.length,
        accountCount: accountSet.size,
      },
      days,
    })
  }

  // 多周期积分消耗汇总（主密钥保护）：GET /admin/credits/summary?realm=cn&period=day|week|month|all&window=rolling|calendar&anchor=YYYY-MM-DD|YYYY-MM
  if (path === '/admin/credits/summary' && request.method === 'GET') {
    const realm = (url.searchParams.get('realm') ?? 'cn').trim()
    if (realm !== 'cn' && realm !== 'global') {
      return json({ ok: false, error: 'invalid realm, expected cn|global' }, 400)
    }
    const rawPeriod = (url.searchParams.get('period') ?? 'day').trim().toLowerCase()
    const rawWindow = (url.searchParams.get('window') ?? 'rolling').trim().toLowerCase()
    if (rawPeriod !== 'day' && rawPeriod !== 'week' && rawPeriod !== 'month' && rawPeriod !== 'all') {
      return json({ ok: false, error: 'invalid period, expected day|week|month|all' }, 400)
    }
    if (rawWindow !== 'rolling' && rawWindow !== 'calendar') {
      return json({ ok: false, error: 'invalid window, expected rolling|calendar' }, 400)
    }
    const CST_OFFSET = 8 * 60 * 60 * 1000
    const DAY_MS = 86_400_000
    const now = Date.now()
    const todayUtc8 = new Date(now + CST_OFFSET).toISOString().slice(0, 10)
    const fmtDay = (ms: number): string => new Date(ms + CST_OFFSET).toISOString().slice(0, 10)
    const parseDayMs = (d: string): number | undefined => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return undefined
      const ms = Date.parse(`${d}T00:00:00+08:00`)
      if (!Number.isFinite(ms)) return undefined
      return fmtDay(ms) === d ? ms : undefined
    }
    const parseMonthYm = (m: string): { year: number; month: number; ym: string } | undefined => {
      const match = /^(\d{4})-(\d{2})$/.exec(m)
      if (match === null) return undefined
      const year = Number(match[1])
      const month = Number(match[2])
      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return undefined
      return { year, month, ym: `${match[1]}-${match[2]}` }
    }

    const rawAnchor = (url.searchParams.get('anchor') ?? '').trim()
    let anchor = rawAnchor === '' ? todayUtc8 : rawAnchor
    let anchorDay = ''
    let anchorStartMs = 0

    if (rawPeriod === 'month' && rawWindow === 'calendar' && /^\d{4}-\d{2}$/.test(anchor)) {
      const ymParsed = parseMonthYm(anchor)
      if (ymParsed === undefined) {
        return json({ ok: false, error: 'invalid anchor month, expected YYYY-MM or YYYY-MM-DD' }, 400)
      }
      anchorDay = `${ymParsed.ym}-01`
      anchorStartMs = parseDayMs(anchorDay)!
    } else {
      const ms = parseDayMs(anchor)
      if (ms === undefined) {
        return json({ ok: false, error: 'invalid anchor date, expected YYYY-MM-DD (or YYYY-MM for month+calendar)' }, 400)
      }
      anchorDay = anchor
      anchorStartMs = ms
      // 未来日期锚点统一夹紧到今日 UTC+8，避免返回倒挂或虚假未来区间
      if (anchorDay > todayUtc8) {
        anchorDay = todayUtc8
        anchorStartMs = parseDayMs(todayUtc8)!
      }
    }

    let sinceDay: string | undefined
    let untilDay = anchorDay
    let trendGranularity: 'hour' | 'day' = 'day'
    let dayStartMs: number | undefined
    let dayEndMs: number | undefined
    let since = 0
    let until = now

    if (rawPeriod === 'day') {
      sinceDay = anchorDay
      untilDay = anchorDay
      trendGranularity = 'hour'
      dayStartMs = anchorStartMs
      dayEndMs = anchorStartMs + DAY_MS
      since = dayStartMs
      until = Math.max(since, Math.min(anchorDay === todayUtc8 ? dayEndMs : dayEndMs - 1, now))
    } else if (rawPeriod === 'week') {
      if (rawWindow === 'calendar') {
        const dow = new Date(anchorStartMs + CST_OFFSET).getUTCDay()
        const diffToMon = (dow + 6) % 7
        const monMs = anchorStartMs - diffToMon * DAY_MS
        const sunMs = monMs + 6 * DAY_MS
        sinceDay = fmtDay(monMs)
        untilDay = fmtDay(sunMs)
        since = monMs
        until = Math.max(since, Math.min(sunMs + DAY_MS - 1, now))
      } else {
        const startMs = anchorStartMs - 6 * DAY_MS
        sinceDay = fmtDay(startMs)
        untilDay = anchorDay
        since = startMs
        until = Math.max(since, Math.min(anchorStartMs + DAY_MS - 1, now))
      }
    } else if (rawPeriod === 'month') {
      if (rawWindow === 'calendar') {
        const ymParsed = parseMonthYm(anchorDay.slice(0, 7))!
        const lastDate = new Date(Date.UTC(ymParsed.year, ymParsed.month, 0)).getUTCDate()
        const monthFirst = `${ymParsed.ym}-01`
        const monthLast = `${ymParsed.ym}-${String(lastDate).padStart(2, '0')}`
        sinceDay = monthFirst
        // 该自然月末日且不超今日（未来月则夹到月初以免 sinceDay > untilDay）
        untilDay = monthLast > todayUtc8 ? (todayUtc8 >= monthFirst ? todayUtc8 : monthFirst) : monthLast
        since = parseDayMs(sinceDay)!
        const untilEndMs = parseDayMs(untilDay)! + DAY_MS - 1
        until = Math.max(since, Math.min(untilEndMs, now))
      } else {
        const startMs = anchorStartMs - 29 * DAY_MS
        sinceDay = fmtDay(startMs)
        untilDay = anchorDay
        since = startMs
        until = Math.max(since, Math.min(anchorStartMs + DAY_MS - 1, now))
      }
    } else {
      // all：不传 sinceDay
      sinceDay = undefined
      untilDay = anchorDay
      since = 0
      until = Math.max(0, Math.min(anchorStartMs + DAY_MS - 1, now))
    }

    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const res = await pool.getCreditsSummary({
      ...(sinceDay !== undefined ? { sinceDay } : {}),
      untilDay,
      trendGranularity,
      ...(dayStartMs !== undefined ? { dayStartMs } : {}),
      ...(dayEndMs !== undefined ? { dayEndMs } : {}),
    })
    return json({
      ok: true,
      realm,
      period: rawPeriod,
      window: rawWindow,
      anchor: anchorDay,
      sinceDay: sinceDay ?? null,
      untilDay,
      timezone: 'UTC+8',
      since,
      until,
      ...res,
    })
  }

  // ── 积分包（逐账号余额明细，实时查上游） ──
  if (path === '/admin/packages' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const now = Date.now()
    const out: Array<Record<string, unknown>> = []
    // ⚠️ 串行查询：同时出站连接上限是 6，且并行打上游更容易触发风控
    for (const a of accounts) {
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) continue
      try {
        // ⚠️ **按供应商调它自己的余额接口**，不能一律用 WorkBuddy 的
        // `fetchBalance` —— 那会让所有非 buddy 账号拿到 401
        //（实测：cline/trae/qoder 等的余额全报 auth_error，
        //  而它们的模型目录明明拉得到 485/38/17 个，证明凭据是好的）。
        const pid = a.provider ?? DEFAULT_PROVIDER
        const provider = findProvider(pid)
        if (provider === undefined || !provider.capabilities.balance || provider.balance === undefined) {
          out.push({
            uid: a.uid, provider: pid, nickname: a.nickname,
            skipped: true, reason: '该供应商不支持查余额',
          })
          continue
        }
        const boundProvider = pid === DEFAULT_PROVIDER ? bindBuddy(env) : provider
        // ⚠️ 先把方法取出来再调：TS 无法透过三元表达式收窄 `boundProvider.balance`
        // 的可选性（上面已判过 `provider.balance !== undefined`）。
        const balanceFn = boundProvider.balance
        if (balanceFn === undefined) continue
        // ⚠️ 经 `unknown` 中转：存储里放的是 ProviderCredential（各供应商形态不同），
        // 而 `getCredential` 的返回类型被标注成 LoginCredential（历史原因）。
        // 边界处断言一次，符合本项目「跨存储边界断言一次」的纪律。
        const providerCred = credential as unknown as ProviderCredential
        const beforeExtras = snapshotCredentialExtras(providerCred)
        let b: Awaited<ReturnType<typeof balanceFn>>
        try {
          b = await balanceFn(providerCred, AbortSignal.timeout(30_000))
        } finally {
          if (snapshotCredentialExtras(providerCred) !== beforeExtras) {
            await syncCredentialExtras(pool, a.uid, providerCred, Date.now())
          }
        }
        out.push({
          uid: a.uid,
          // ⚠️ 必须回传 provider：面板按供应商卡片汇总积分，
          // 不回传会让所有账号的积分都算到默认供应商头上（静默算错）。
          provider: a.provider ?? DEFAULT_PROVIDER,
          nickname: a.nickname,
          total: b.total,
          expiring: b.expiring,
          earliestExpiry: b.earliestExpiry,
          packages: b.packages,
        })
      } catch (error) {
        out.push({
          uid: a.uid,
          provider: a.provider ?? DEFAULT_PROVIDER,
          nickname: a.nickname,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ realm, accounts: out })
  }

  // ── 任务总览（扫描全部账号的待办，只读） ──
  if (path === '/admin/tasks/scan' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const out: Array<Record<string, unknown>> = []
    for (const a of accounts) {
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) { out.push({ uid: a.uid, error: '无凭据' }); continue }
      try {
        const tasks = await listTasks({ uid: a.uid, accessToken: credential.accessToken, realm }, env)
        const pending = tasks.filter((t) => !t.claimed)
        const claimed = tasks.filter((t) => t.claimed)
        const sumCredit = (list: typeof tasks): number => list.reduce((acc, t) => acc + t.credit, 0)
        const checkin = realm === 'cn'
          ? await checkinActivity({ uid: a.uid, accessToken: credential.accessToken, realm }, env).catch(() => undefined)
          : undefined
        out.push({
          uid: a.uid,
          nickname: a.nickname,
          total: tasks.length,
          pendingCount: pending.length,
          claimable: tasks.filter((t) => t.claimable).map((t) => t.taskCode),
          pending: pending.map((t) => `${t.taskCode}(${t.current}/${t.target})`),
          // 每日积分明细：已领任务 + 未领任务（含奖励额度），供面板/巡检核对。
          claimedCredit: sumCredit(claimed),
          pendingCredit: sumCredit(pending),
          checkin,
          tasks: tasks.map((t) => ({
            code: t.taskCode,
            title: t.title,
            description: t.description,
            credit: t.credit,
            energy: t.energy,
            current: t.current,
            target: t.target,
            claimed: t.claimed,
            claimable: t.claimable,
            acceptStatus: t.acceptStatus,
            status: t.status,
          })),
        })
      } catch (error) {
        out.push({ uid: a.uid, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return json({ realm, accounts: out })
  }

  // ── 运营活动查询与一键领奖（`/portal/activity/...`，默认安全闸门 dryRun=true） ──
  if (path === '/admin/campaign' && request.method === 'GET') {
    const rawModule = url.searchParams.get('module') ?? undefined
    const rawCode = url.searchParams.get('code') ?? undefined
    const onlyUid = (url.searchParams.get('uid') ?? '').trim()
    let spec: { module: string; code: string }
    try {
      spec = resolveCampaignSpec({
        ...(rawModule === undefined ? {} : { module: rawModule }),
        ...(rawCode === undefined ? {} : { code: rawCode }),
      })
    } catch (error) {
      if (error instanceof CampaignError) {
        return jsonError(error.httpStatus, error.message, 'invalid_campaign_spec')
      }
      return jsonError(400, error instanceof Error ? error.message : String(error), 'invalid_campaign_spec')
    }

    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []
    let skippedIneligible = 0

    for (const a of accounts) {
      if (onlyUid !== '' ? a.uid !== onlyUid : (a.disabled || a.needsRelogin === true)) continue
      const credential = (await pool.getCredential(a.uid)) as ProviderCredential | undefined
      const enterpriseId = credential?.extras?.enterpriseId || credential?.extras?.enterprise_id
      const eligible =
        credential !== undefined &&
        isCampaignEligible({
          realm: a.realm,
          provider: a.provider ?? DEFAULT_PROVIDER,
          ...(enterpriseId ? { enterpriseId } : {}),
          accessToken: credential.accessToken,
        })
      if (!eligible) {
        skippedIneligible += 1
        if (onlyUid !== '') {
          results.push({
            uid: a.uid,
            nickname: a.nickname,
            ok: false,
            eligible: false,
            error: '仅国内个人版 Buddy OAuth 账号支持运营活动',
          })
        }
        continue
      }
      try {
        const snapshot = await fetchCampaignSnapshot(
          { uid: a.uid, accessToken: credential.accessToken, realm: a.realm },
          env,
          spec,
        )
        results.push({
          uid: a.uid,
          nickname: a.nickname,
          ok: true,
          snapshot,
        })
      } catch (error) {
        results.push({
          uid: a.uid,
          nickname: a.nickname,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return json({
      ok: true,
      realm,
      module: spec.module,
      code: spec.code,
      skippedIneligible,
      accounts: results,
      now: Date.now(),
    })
  }

  if (path === '/admin/campaign/claim' && request.method === 'POST') {
    let rawBody: Record<string, unknown> = {}
    try {
      const parsed = await readJsonCapped(request).catch((err: unknown) => {
        if (err instanceof BodyTooLargeError) throw err
        return {}
      })
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawBody = parsed as Record<string, unknown>
      }
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return jsonError(413, error.message, 'payload_too_large')
      }
    }

    const rawModule = typeof rawBody.module === 'string' ? rawBody.module : undefined
    const rawCode = typeof rawBody.code === 'string' ? rawBody.code : undefined
    let spec: { module: string; code: string }
    try {
      spec = resolveCampaignSpec({
        ...(rawModule === undefined ? {} : { module: rawModule }),
        ...(rawCode === undefined ? {} : { code: rawCode }),
      })
    } catch (error) {
      if (error instanceof CampaignError) {
        return jsonError(error.httpStatus, error.message, 'invalid_campaign_spec')
      }
      return jsonError(400, error instanceof Error ? error.message : String(error), 'invalid_campaign_spec')
    }

    // ⚠️ 默认安全闸门：未显式传 `dryRun: false`（或 `dry_run: false`）时一律预演，不向活动接口发 POST！
    const explicitDryRun =
      typeof rawBody.dryRun === 'boolean'
        ? rawBody.dryRun
        : typeof rawBody.dry_run === 'boolean'
          ? rawBody.dry_run
          : true
    const dryRun = explicitDryRun !== false

    const onlyUid = typeof rawBody.uid === 'string' ? rawBody.uid.trim() : ''
    const uidSet = Array.isArray(rawBody.uids)
      ? new Set(rawBody.uids.filter((u): u is string => typeof u === 'string' && u.trim() !== '').map((u) => u.trim()))
      : undefined
    const taskCodes = Array.isArray(rawBody.taskCodes)
      ? rawBody.taskCodes.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      : Array.isArray(rawBody.task_codes)
        ? rawBody.task_codes.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        : undefined
    const gapMs =
      typeof rawBody.gapMs === 'number' && Number.isFinite(rawBody.gapMs) && rawBody.gapMs >= 0
        ? Math.min(Math.trunc(rawBody.gapMs), 10_000)
        : undefined

    const realm =
      typeof rawBody.realm === 'string' && (rawBody.realm === 'cn' || rawBody.realm === 'global')
        ? rawBody.realm
        : (url.searchParams.get('realm') ?? 'cn')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []
    let skippedIneligible = 0

    for (const a of accounts) {
      if (onlyUid !== '' && a.uid !== onlyUid) continue
      if (uidSet !== undefined && uidSet.size > 0 && !uidSet.has(a.uid)) continue
      if (onlyUid === '' && (uidSet === undefined || uidSet.size === 0) && a.disabled) continue

      const credential = (await pool.getCredential(a.uid)) as ProviderCredential | undefined
      const enterpriseId = credential?.extras?.enterpriseId || credential?.extras?.enterprise_id
      const eligible =
        credential !== undefined &&
        isCampaignEligible({
          realm: a.realm,
          provider: a.provider ?? DEFAULT_PROVIDER,
          ...(enterpriseId ? { enterpriseId } : {}),
          accessToken: credential.accessToken,
        })
      if (!eligible) {
        skippedIneligible += 1
        continue
      }
      try {
        const summary = await claimAccountCampaignTasks(
          { uid: a.uid, accessToken: credential.accessToken, realm: a.realm },
          env,
          {
            ...spec,
            dryRun,
            ...(taskCodes === undefined ? {} : { taskCodes }),
            ...(gapMs === undefined ? {} : { gapMs }),
          },
        )
        results.push({
          ...summary,
          nickname: a.nickname,
          ok: true,
        })
      } catch (error) {
        results.push({
          uid: a.uid,
          nickname: a.nickname,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return json({
      ok: true,
      realm,
      dryRun,
      module: spec.module,
      code: spec.code,
      skippedIneligible,
      accounts: results,
      now: Date.now(),
    })
  }

  // ── IP 级 WAF 护栏状态（面板要能看出「是不是 IP 被拦了」） ──
  if (path === '/admin/waf' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const status = await pool.wafGateStatus(Date.now())
    return json({ realm, ...status, windowMs: 60_000, threshold: 2 })
  }

  // ── 人工解除 IP 级拦截 ──
  // ⚠️ gate 是**保守的推测**（也可能是账号级问题被误判）。必须留人工纠正入口，
  // 否则用户只能干等 60 秒（或误以为服务坏了）。
  if (path === '/admin/waf/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearWafGate()
    return json({ ok: true, realm, note: '已解除 IP 级拦截（若实际是账号级问题，相关账号仍处于各自的冷却中）' })
  }

  // ── 11140 账号级限制波次：查询与人工解除 ──
  //
  // 与 IP 级 gate **分开**（判据不同，见 AccountPoolDO 的 RESTRICTION_* 注释）。
  // 同样必须留人工纠正入口：波次暂停是「保守停手」，若实际是误判
  //（比如多个号同时因别的原因返回了形似 11140 的错误），用户要能立刻恢复。
  if (path === '/admin/restriction/status' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const status = await pool.restrictionGateStatus(Date.now()).catch(() => null)
    if (status === null) return json({ realm, active: false, until: 0, recentUids: 0, unsupported: true })
    return json({ realm, ...status, windowMs: 15 * 60_000, threshold: 2 })
  }

  if (path === '/admin/restriction/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; uid?: string }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    // 带 uid ⇒ 解除**该账号**的 restrictedUntil（确认误判时用）；
    // 不带 ⇒ 只清波次暂停。两层语义不同，不能混成一个动作。
    if (typeof body.uid === 'string' && body.uid !== '') {
      const outcome = await pool.clearAccountRestriction(body.uid)
      if (!outcome.found) {
        return json({ error: { message: `账号不存在：${body.uid}`, type: 'not_found' } }, 404)
      }
      return json({
        ok: true,
        realm,
        uid: body.uid,
        cleared: outcome.cleared,
        note: outcome.cleared
          ? '已解除该账号的上游限制标记与失败计数（仅用于确认误判时）'
          : '该账号本来就没有上游限制标记（失败计数已清零）',
      })
    }
    await pool.clearRestrictionGate()
    return json({
      ok: true,
      realm,
      note: '已解除账号级限制波次暂停（若账号确实被上游标记，它们各自的 restrictedUntil 仍然生效；传 uid 可解除单个账号）',
    })
  }

  // ── 12153 短窗连续多号会话吊销止损熔断：查询与人工解除 ──
  if (path === '/admin/session-dead-circuit/status' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const provider = (url.searchParams.get('provider') ?? DEFAULT_PROVIDER).trim().toLowerCase() || DEFAULT_PROVIDER
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const status = await pool.sessionDeadCircuitStatus?.(provider, Date.now()).catch(() => null)
    if (status === null || status === undefined) {
      return json({ realm, provider, active: false, until: 0, retryAfterSec: 0, recentUids: 0, unsupported: true })
    }
    return json({ realm, provider, ...status })
  }

  if (path === '/admin/session-dead-circuit/clear' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as { realm?: string; provider?: string }
    const realm = body.realm ?? 'cn'
    const provider = typeof body.provider === 'string' && body.provider.trim() !== '' ? body.provider.trim().toLowerCase() : undefined
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearSessionDeadCircuit?.(provider)
    return json({ ok: true, realm, provider: provider ?? 'all' })
  }

  // ── 账号导入（兼容 Go 的 auths/*.json 双形态） ──
  if (path === '/admin/import' && request.method === 'POST') {
    let payload: unknown
    try {
      // 导入放宽到 32 MiB（要一次塞多个 auths/*.json），但**仍然有上限**。
      payload = await readJsonCapped(request, MAX_IMPORT_BYTES)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return json({ error: { message: error.message, type: 'payload_too_large' } }, 413)
      }
      return json({ error: { message: '请求体必须是合法 JSON', type: 'invalid_json' } }, 400)
    }

    // 允许显式声明供应商（`{"provider":"cline","accounts":[...]}`）；
    // 未声明时按特征自动识别（见 parseCredentialAnywhere 的顺序说明）。
    let declaredProvider: string | undefined
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
      const p = (payload as Record<string, unknown>).provider
      if (typeof p === 'string' && p !== '') declaredProvider = p
    }

    let entries: Array<{ raw: unknown; source?: string }>
    try {
      if (typeof payload === 'string') {
        const trimmed = payload.trim()
        if (trimmed !== '' && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
          // 兼容直接传入裸令牌字符串（如 `ms-...`、`AIzaSy...`，支持多行批量粘贴）
          const lines = trimmed
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s !== '' && !s.startsWith('#'))
          entries = lines.map((raw, i) => ({ raw, source: lines.length === 1 ? '(string)' : `line[${i}]` }))
        } else {
          entries = parseAuthPayload(payload)
        }
      } else {
        entries = parseAuthPayload(payload)
      }
    } catch (error) {
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'invalid_payload' } },
        400,
      )
    }

    const now = Date.now()
    const imported: Array<{ uid: string; provider: string; nickname: string; realm: string; expiresAt: number }> = []
    const skipped: Array<{ reason: string; source?: string }> = []

    for (const entry of entries) {
      // 逐条独立：单条坏文件不应影响其他条
      //
      // ⚠️ 多供应商后不再直接调 WorkBuddy 的 `parseAuthDocument` ——
      // 那会把 cline 等供应商的凭据也当成 WorkBuddy 存下来，
      // 表现为「导入成功但一用就 401」。
      let providerId: string
      let credential: ProviderCredential
      try {
        const found = parseCredentialAnywhere(entry.raw, declaredProvider)
        providerId = found.provider.id
        credential = found.credential
      } catch (error) {
        skipped.push({
          reason: error instanceof Error ? error.message : String(error),
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      const realmOf = credential.extras['realm'] ?? 'cn'

      // 安全边界：uid 会被用作 storage key
      if (!isValidUid(credential.uid)) {
        skipped.push({
          reason: `uid 含非法字符，已拒绝：${credential.uid.slice(0, 32)}`,
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      // ⚠️ 存储 key 加供应商前缀。
      // 不同供应商的 uid 空间互相独立，可能出现同 uid 不同家的情况；
      // 不加前缀会互相覆盖凭据（表现为「导入 B 家后 A 家坏了」）。
      const legacy = realmOf === 'cn' && providerId === WORKBUDDY_INTL.id
      const storageUid = providerId === DEFAULT_PROVIDER || (legacy && credential.uid.startsWith('workbuddy:'))
        ? credential.uid : `${providerId}:${credential.uid}`

      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realmOf))
      try {
        if (legacy) {
          const domain = credential.extras.domain
          if (domain?.includes('workbuddy.ai')) throw new Error('国际版域名与国内分片冲突')
          // 两侧已有同键账号时，无域名的旧声明不能用来覆盖任一侧。
          if (!domain && await pool.getAccount(storageUid) &&
              await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global')).getAccount(storageUid)) {
            throw new Error('跨分片同名账号请显式声明 buddy 或提供国内域名')
          }
          credential.provider = providerId = DEFAULT_PROVIDER
        }
        if (providerId === 'buddy' && realmOf !== 'cn') throw new Error('国内版凭据分片错误')
        const account = await pool.createAccount(
          { uid: storageUid, nickname: credential.nickname, realm: realmOf, provider: providerId },
          now,
        )
        if (account.provider !== providerId) throw new Error('账号已属于其他供应商，拒绝覆盖凭据')
        await pool.revive(storageUid, now)
        await pool.putCredential(storageUid, credential, now)
      } catch (error) {
        // 典型：未配置 CREDENTIAL_KEY → 明确报错而不是静默明文落盘
        skipped.push({
          reason: error instanceof Error ? error.message : String(error),
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      imported.push({
        uid: storageUid,
        provider: providerId,
        nickname: credential.nickname,
        realm: realmOf,
        expiresAt: credential.expiresAt,
      })
    }

    // ⚠️ 只回 uid/nickname 等非敏感字段，**绝不回 token**
    /**
     * 🔴 **一条都没导入时不能回 200**（2026-10-21 审查补，M5 指出）。
     *
     * 原来无论成不成，都回 `200 + {ok:false, imported:[], skipped:[...]}`。
     * 而面板的 `useAction` 只认 HTTP 状态：`L()` 在 `!res.ok` 时才抛错，
     * 于是**一条都没导入也照弹「账号已导入」**，`skipped[].reason` 全库无人读。
     *
     * 用户以为导入成功，列表里却没有新账号 —— 只能怀疑「是不是要刷新」。
     *
     * 面板包装器（`web/src/lib/api.ts` 的 `api()`）在非 2xx 时会抛
     * `ApiError(status, body)` 并读 `body.error.message`，所以这里按标准
     * 错误信封返回，提示能一路显示到 toast 上。
     *
     * 状态码用 **422**：请求格式是对的，只是内容全都不可用（不是 400 语法错）。
     */
    if (imported.length === 0) {
      const first = skipped[0]
      const why = first === undefined
        ? '没有解析出任何账号'
        : `第一条原因：${first.reason}`
      return json(
        {
          error: {
            message: `没有导入任何账号（${skipped.length} 条被跳过）。${why}`,
            type: 'import_failed',
          },
          ok: false,
          imported,
          skipped,
        },
        422,
      )
    }
    return json({ ok: true, imported, skipped })
  }

  // ── 凭据状态（**不回 token**，只回是否已存 + 脱敏提示） ──
  if (path === '/admin/credentials' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const uids = await pool.listCredentialUids()
    return json({ realm, count: uids.length, uids })
  }

  // ── 账号池状态 ──
  if (path === '/admin/pool' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const counts = await stub.counts(realm, Date.now())
    return json({ realm, counts })
  }

  // ── 账号列表 ──
  /**
   * 账号当前状态诊断（五维度冷却总览）。
   *
   * ## 为什么需要它（用户明确要求）
   * 用户的原话是「能不能加一个显示冷却时间的功能，因为我看会返回当前模型达到冷却，
   * 冷却到什么时候」。而 `/admin/accounts` 虽然已经回传了 `until` / `breakerUntil` /
   * `restrictedUntil` / `modelCooldowns`，但那是**原始时间戳**，用户得自己减、
   * 自己认字段 —— 且五个维度彼此正交，看单个字段无法回答「现在到底能不能用」。
   *
   * 本端点把它们汇总成一句人话 + 结构化明细，判据全部复用 `isActive()` / `healthy()`
   *（不另写一套，避免本项目反复踩的「双判据」坑）。
   */
  if (path === '/admin/accounts/diagnose' && request.method === 'GET') {
    /**
     * ⚠️ **不传 realm 时必须聚合全部分片**（2026-10-21 修）。
     *
     * 早先是 `?? 'cn'` —— 于是 `curl /admin/accounts/diagnose` 只回 `cn` 分片的号，
     * **`workbuddy`（国际版，realm=`global`）整个消失**，看起来像「号丢了」。
     * 实测踩到：排查时以为 workbuddy 的 3 个号不见了，其实是没查 global 分片。
     *
     * ⚠️ 面板的账号列表没这个问题（它按 `realm` 分别请求 `/admin/accounts`），
     * 但本端点面向**运维/排障**，默认就该给出全景。
     */
    const requested = url.searchParams.get('realm')
    const realms = requested === null || requested === '' ? ['cn', 'global'] : [requested]
    const now = Date.now()
    const accounts = []
    for (const realm of realms) {
      const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      accounts.push(...(await stub.listAccounts(realm, now)))
    }
    return json({
      realm: realms.length === 1 ? realms[0] : 'all',
      realms,
      now,
      accounts: accounts.map((a) => diagnoseAccount(a, now)),
    })
  }

  /**
   * 主动探测：**真的打一次上游**，回答「这个号现在到底能不能用」。
   *
   * ## 与 `/admin/accounts/diagnose` 的分工
   * - `diagnose` 只看**库里已有的记录**（冷却/熔断/限制）⇒ 廉价、无副作用；
   * - `probe` 真的发一次最小请求 ⇒ 能发现「库里没记录但其实已经不可用」
   *   （如凭据悄悄失效、上游对该号静默降级）。
   *
   * ## 关键取舍：**不临时清除冷却**
   * 曾考虑探测前清冷却、探测后恢复，但：
   *   ① 恢复需要重放 `applyFailure`，会**干扰真实的指数退避计数**（把 streak 打乱）；
   *   ② 探测中途失败（超时/客户端断开）会让账号**永久停在"无冷却"状态**，
   *      相当于把保护关掉了 —— 代价远大于收益。
   * ⇒ 采用**只读探测**：不改池状态，若账号正冷却则在 `note` 里如实说明
   *   「本次探测反映上游真实状态，但网关仍不会派单」。
   *
   * ## 分类复用现有判据
   * `verdict` 由 `classify()` + `mapErrorToPunishment()` 推出，不另写一套。
   */
  if (path === '/admin/accounts/probe' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: unknown
      model?: unknown
      realm?: unknown
    }
    const explicitRealm = typeof body.realm === 'string' && body.realm !== '' ? body.realm : undefined
    if (body.uid !== undefined && (typeof body.uid !== 'string' || !body.uid.trim() || body.uid !== body.uid.trim())) {
      return jsonError(400, '探测账号 UID 非法', 'invalid_request')
    }
    const onlyUid = body.uid
    const wantedModel = typeof body.model === 'string' && body.model !== '' ? body.model : undefined

    /**
     * 🔴 **realm 不能盲目默认成 `cn`**（2026-10-21 实测缺陷）。
     *
     * 面板点「探测」时报过：
     * ```
     * 探测失败: 账号不存在：workbuddy:500b0019-3be3-493a-81b0-2330131e8939
     * ```
     * 而该账号明明在列表里、状态「正常」。
     *
     * ## 根因：**uid 的归属 realm 因 provider 而异**
     * | provider | realm | uid 形态 |
     * |---|---|---|
     * | `buddy`（国内版） | `cn` | `358a60c4-…`（**无前缀**） |
     * | `workbuddy`（国际版） | **`global`** | `workbuddy:500b0019-…` |
     * | `zcode` | `cn` | `zcode:603917…` |
     * | `qodercn` | `cn` | `qodercn:01a154b3-…` |
     *
     * 而 `/admin/accounts` 返回的账号对象**不含 `realm` 字段**，
     * 面板无法把它传回来 ⇒ 服务端必须自己解析。
     *
     * ## 处置
     * 未显式指定 realm 时，先在 `cn` 找；**找不到再找另一个 realm**。
     * 这与本文件既有的 `otherRealm = realm === 'cn' ? 'global' : 'cn'` 模式一致
     *（见 `src/index.ts:440` 附近的同类处理）。
     */
    if (explicitRealm && explicitRealm !== 'cn' && explicitRealm !== 'global') return jsonError(400, '分片非法', 'invalid_request')
    let realm = explicitRealm ?? 'cn'
    let stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const now = Date.now()
    let all = await stub.listAccounts(realm, now)
    let targets = onlyUid === undefined ? all : all.filter((a) => a.uid === onlyUid)

    if (onlyUid !== undefined && explicitRealm === undefined) {
      const other = realm === 'cn' ? 'global' : 'cn'
      const otherStub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(other))
      const otherAll = await otherStub.listAccounts(other, now)
      const otherTargets = otherAll.filter((a) => a.uid === onlyUid)
      if (otherTargets.length > 0) {
        if (targets.length) return jsonError(400, '两个分片存在同名账号，请指定 realm', 'invalid_request')
        realm = other
        stub = otherStub
        all = otherAll
        targets = otherTargets
      }
    }

    if (onlyUid !== undefined && targets.length === 0) {
      return jsonError(400, `账号不存在：${onlyUid}`, 'invalid_request')
    }

    /**
     * 单账号探测的**超时上限**（2026-10-21 补，此前完全没有超时）。
     *
     * ## 为什么必须有
     * 探测内部走 `handleChatCompletions` —— 那是**真实网关链路**，
     * 会经历上游排队。qoder 的排队预算已按用户要求提到 **60 秒**，
     * 而本端点**串行**探测 N 个账号 ⇒ 最坏 N × 60 秒。
     * 实测 3 个账号时浏览器/curl 早就断开，服务端却还在等。
     *
     * ## 为什么 30 秒
     * 探测的目的是「**快速判断这个号现在能不能用**」，不是跑完整对话。
     * 30 秒足够正常上游响应（实测 healthy 约 1.4-1.8 秒），
     * 又能把「排队/挂死」快速暴露成 `verdict: 'timeout'`。
     * 这比让用户干等 3 分钟更有用。
     *
     * ## 传播链（已核实）
     * `Request.signal` → `handleChatCompletions` 用 `request.signal`
     * → 上游 `client.ts` 用 `AbortSignal.any([options.signal, timeoutSignal])`
     * ⇒ 超时会**真正中断上游请求**，不是只让 await 返回。
     *
     * 超时抛出的 `AbortError` 由下方 catch 的
     * `/timeout|abort|timed out/i` 判据归为 `verdict: 'timeout'`。
     */
    const PROBE_TIMEOUT_MS = 30_000

    /** 每个账号一条结果的累加器。 */
    const results: Array<Record<string, unknown>> = []
    for (const acct of targets) {
      const providerId = acct.provider ?? DEFAULT_PROVIDER
      const model = wantedModel?.includes('/') ? wantedModel : `${providerId}/${wantedModel ?? 'auto'}`
      const stateBefore = diagnoseAccount(acct, Date.now())
      const startedAt = Date.now()

      // ⚠️ 串行探测：单账号池下并发打上游只会加重风控（本项目的核心教训之一）。
      // 用内部 Request 走真实网关链路，等价于一次真实调用但拿到结构化结果。
      const probeReq = new Request('https://internal/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-flr-account': acct.uid },
        // ⚠️ 超时：见上方 `PROBE_TIMEOUT_MS` 的说明。缺了它，串行探测最坏 N×60 秒。
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: '1' }],
          /**
           * ⚠️ **不能给 1**：`hy4-preview` 这类**纯推理模型**会把预算全用在
           * `reasoning_content` 上，`content` 恒为空 ⇒ 网关「空响应」兜底触发
           * ⇒ 探测误报 `upstream_problem`（而账号其实健康）。
           * 32 足够：普通模型 1-2 个 token 答完，推理模型也能产出非空 reasoning。
           */
          max_tokens: 32,
          stream: false,
        }),
      })

      let ok = false
      let detail = ''
      let verdict = 'healthy'
      try {
        const gatewayResult = await handleChatCompletions(probeReq, env, realm, ctx, 1, { providerId, single: !!onlyUid })
        if (gatewayResult.response.ok) {
          ok = true
        } else {
          const errJson = (await gatewayResult.response.json().catch(() => ({}))) as {
            error?: { message?: string }
          }
          detail = errJson.error?.message ?? `HTTP ${gatewayResult.response.status}`
          // 复用错误分类：把「谁的错」翻成用户能行动的四类
          //
          // ⚠️ **必须把 `credit_exhausted` 算作账号问题**（2026-10-21 修）：
          // 它的处置是「充值/换号」，与「稍后重试」完全相反。
          // 早先漏了它 ⇒ 用户看到「稍后重试」而实际永远好不了。
          //
          // ⚠️ **模型级限流必须算作 `model_problem`**：像 qoder 的 `110`
          // （日次数上限）分类是 `rate_limited`，但 `refineModelScoped` 会把它
          // 细化成 `dimension: 'model'` —— 只有该模型不可用，账号本身健康。
          // 若笼统报 `upstream_problem`，用户会去换账号（白费功夫），
          // 而正确做法只是**换个模型**。
          const { kind } = classify(gatewayResult.response.status, detail)
          if (
            kind === 'auth_error'
            || kind === 'request_illegal'
            || kind === 'credit_exhausted'
          ) {
            verdict = 'account_problem'
          } else if (
            kind === 'model_unavailable'
            || kind === 'model_denied'
            || refineModelScoped(kind, detail).dimension === 'model'
          ) {
            verdict = 'model_problem'
          } else {
            verdict = 'upstream_problem'
          }
        }
      } catch (error) {
        detail = error instanceof Error ? error.message : String(error)
        verdict = /timeout|abort|timed out/i.test(detail) ? 'timeout' : 'upstream_problem'
      }

      results.push({
        uid: acct.uid,
        provider: providerId,
        nickname: acct.nickname ?? '',
        model,
        ok,
        latencyMs: Date.now() - startedAt,
        verdict,
        detail: detail.slice(0, 300),
        stateBefore: { summary: stateBefore.summary, healthy: stateBefore.healthy, blockedBy: stateBefore.blockedBy },
        note:
          stateBefore.healthy
            ? ''
            : `账号当前处于「${stateBefore.summary}」，本次探测反映上游真实状态，但网关仍不会派单`,
      })
    }

    const tally = { total: results.length, healthy: 0, account_problem: 0, model_problem: 0, upstream_problem: 0, timeout: 0 }
    for (const r of results) {
      const v = String(r['verdict'] ?? '')
      if (v === 'healthy') tally.healthy += 1
      else if (v === 'account_problem') tally.account_problem += 1
      else if (v === 'model_problem') tally.model_problem += 1
      else if (v === 'timeout') tally.timeout += 1
      else tally.upstream_problem += 1
    }

    return json({ realm, probedAt: Date.now(), results, summary: tally })
  }

  if (path === '/admin/accounts' && request.method === 'GET') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const [accounts, notes] = await Promise.all([stub.listAccounts(realm, Date.now()), stub.getAccountNotes()])
    // ⚠️ **凭据过期时刻**（epoch ms）—— 用户报「动不动就掉登录」时，
    // 这是**唯一**能回答「是凭据过期了还是账号被限流了」的观测口。
    // 不暴露它就只能靠猜，而这两者的处置完全不同：
    // 前者等自动续期（cron 每小时扫一次），后者要重新登录。
    //
    // ⚠️ 走**一次**批量 RPC（不是逐账号 `getCredential`）—— 后者是 N 次
    // DO 往返 + N 次 AES 解密，账号一多就很贵。
    // ⚠️ 取不到不该让整个列表 500（凭据读不到只是少一列信息）。
    const expiry = await stub.listCredentialExpiry(Date.now()).catch(
      () => ({}) as Record<string, number | null>,
    )
    // ⚠️ 只回可展示字段，**绝不回凭据**
    const summaryNow = Date.now()
    const summary = accounts.reduce(
      (acc, cur) => {
        if (cur.disabled || cur.needsRelogin === true) return acc
        if (normalizeBalanceUnit(cur.balanceUnit, cur.provider ?? DEFAULT_PROVIDER) !== 'credit') return acc
        const eff = resolveEffectiveCredits(cur, summaryNow)
        acc.totalCredits += eff.credits
        acc.totalExpiringCredits += eff.expiring
        if (eff.earliestExpiry > summaryNow) {
          acc.earliestExpiry =
            acc.earliestExpiry === 0 ? eff.earliestExpiry : Math.min(acc.earliestExpiry, eff.earliestExpiry)
        }
        return acc
      },
      { totalCredits: 0, totalExpiringCredits: 0, earliestExpiry: 0 },
    )
    return json({
      realm,
      summary,
      accounts: accounts.map((a) => ({
        uid: a.uid,
        // ⚠️ 必须回传 provider：面板靠它把账号分到各家卡片下。
        // 不回传时面板的 `.filter(a => a.provider === id)` 恒为空，
        // 表现为「点开供应商看不到自己的账号」（实测踩到）。
        provider: a.provider ?? DEFAULT_PROVIDER,
        nickname: a.nickname,
        ...(lookupAccountNote(notes, a.uid) ? { note: lookupAccountNote(notes, a.uid)! } : {}),
        disabled: a.disabled,
        ...(a.needsRelogin === true ? { needsRelogin: true } : {}),
        ...(typeof a.reloginReason === 'string' && a.reloginReason !== ''
          ? { reloginReason: a.reloginReason }
          : {}),
        ...(a.nonRenewable === true ? { nonRenewable: true } : {}),
        ...(a.refreshRevoked === true ? { refreshRevoked: true } : {}),
        ...(typeof a.lastAuthError === 'string' && a.lastAuthError !== ''
          ? { lastAuthError: a.lastAuthError }
          : {}),
        ...(typeof a.lastAuthErrorAt === 'number' && a.lastAuthErrorAt > 0
          ? { lastAuthErrorAt: a.lastAuthErrorAt }
          : {}),
        ...(typeof a.refreshFailStreak === 'number' && a.refreshFailStreak > 0
          ? { refreshFailStreak: a.refreshFailStreak }
          : {}),
        ...(typeof a.refreshBackoffUntil === 'number' && a.refreshBackoffUntil > Date.now()
          ? { refreshBackoffUntil: a.refreshBackoffUntil }
          : {}),
        ...(typeof a.checkinBlockedUntil === 'number' && a.checkinBlockedUntil > Date.now()
          ? { checkinBlockedUntil: a.checkinBlockedUntil }
          : {}),
        ...(typeof a.checkinBlockedUntil === 'number' && a.checkinBlockedUntil > Date.now() && typeof a.checkinBlockedReason === 'string' && a.checkinBlockedReason !== ''
          ? { checkinBlockedReason: a.checkinBlockedReason }
          : {}),
        ...(typeof expiry[a.uid] === 'number' && expiry[a.uid]! > 0
          ? { accessTokenLeftSeconds: Math.max(0, Math.floor((expiry[a.uid]! - Date.now()) / 1000)) }
          : {}),
        reason: a.reason,
        ...(() => {
          const eff = resolveEffectiveCredits(a, summaryNow)
          const rawTimed = Array.isArray(a.timedBuckets) && a.timedBuckets.length > 0 ? a.timedBuckets : eff.activeBuckets
          const timedBuckets = rawTimed.filter((b) => b.expiry > summaryNow && b.amount > 0)
          return {
            credits: eff.credits,
            creditsExpiring: eff.expiring,
            creditsEarliestExpiry: eff.earliestExpiry,
            ...(a.balanceUnit !== undefined ? { balanceUnit: a.balanceUnit } : {}),
            ...(eff.expiredUnrefreshed > 0 ? { expiredUnrefreshed: eff.expiredUnrefreshed } : {}),
            ...(eff.activeBuckets.length > 0 ? { expiryBuckets: eff.activeBuckets } : {}),
            ...(timedBuckets.length > 0 ? { timedBuckets } : {}),
          }
        })(),
        ...(typeof a.isPaid === 'boolean' ? { isPaid: a.isPaid } : {}),
        coolKind: a.coolKind,
        until: a.until,
        lastCheckinDay: a.lastCheckinDay,
        lastIntlChatDay: a.lastIntlChatDay,
        // ⚠️ 这几个字段是**验证记账是否发生**的唯一观测口。
        // 不暴露它们就无法确认「网关成功/失败后有没有真的更新池状态」——
        // 而记账失效是静默的（冷却/熔断形同虚设，但表面一切正常）。
        successCount: a.successCount,
        errTotal: a.errTotal,
        // ⚠️ 凭据过期时刻（null = 未知/读不到，**不是**「已过期」）。
        expiresAt: expiry[a.uid] ?? null,
        lastSuccess: a.lastSuccess,
        lastErr: a.lastErr,
        fails: a.fails,
        breakerUntil: a.breakerUntil,
        // ⚠️ 必须暴露：账号级限制（11140）是**上游标记**，与 breakerUntil（我们自己
        // 怀疑它不行）语义不同。不暴露的话，面板上「被封的号」看起来和健康号一模一样 ——
        // 线上实测踩过：库里 rst=2h 已写入，但 /admin/accounts 不返回该字段，
        // 于是误判「三个号都没被封」。记账失效是**静默**的，这条字段就是唯一的显示出口。
        restrictedUntil: a.restrictedUntil,
        /**
         * 🔴 **`degradeUntil` 必须暴露**（2026-10-21 审查补，M5 指出高危）。
         *
         * ## 缺陷
         * `AccountPoolDO` 有「连续 5 次业务失败 ⇒ 降权 10 分钟不派单」的机制
         *（`degradeUntil`），但本白名单**没有它** ⇒ 面板**连字段都拿不到**。
         *
         * ⇒ 后果是**自相矛盾**：侧栏角标走 `counts()/healthy()` 把这个号算进
         * 「冷却中」，而账号列表因为拿不到字段，显示这个号**「正常」**。
         * 用户看到「角标说 3 个冷却 / 列表说 0 个异常」，无法定位是哪个号。
         *
         * 与 `restrictedUntil` 是**同一类缺陷**（记账有、显示出口没有），
         * 只是那个已修、这个漏了 —— 又一处「只修一半」。
         */
        degradeUntil: a.degradeUntil,
        softStreak: a.softStreak,
        // ⚠️ 不只给模型名，还要给**到期时间与原因** ——
        // 面板的「模型限流」弹窗要显示「还剩多久 / 为什么被限」，
        // 只给名字无法回答用户最关心的那两个问题。
        modelCooldowns: Object.entries(a.modelCooldowns).map(([model, info]) => ({
          model,
          until: info?.until ?? 0,
          reason: info?.reason ?? '',
          hits: info?.hits ?? 0,
        })),
      })),
    })
  }

  // ── 手动触发某账号的任务（调试/面板用） ──
  if (path === '/admin/tasks/run' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string
      realm?: string
      plan?: PlanName
      includeRealChat?: boolean
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const planName = body.plan ?? 'daily'

    // 取账号 + **解密凭据**（任务动作需要 accessToken，否则必然 401）
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const account = await pool.getAccount(body.uid)
    if (account === undefined) {
      return json({ error: { message: `账号不存在：${body.uid}` } }, 404)
    }

    const credential = (await pool.getCredential(body.uid)) as LoginCredential | undefined
    if (credential === undefined) {
      return json(
        { error: { message: `账号 ${body.uid} 没有凭据，请先通过 /admin/login/start 登录`, type: 'no_credential' } },
        409,
      )
    }

    const result = await startRun(env, {
      uid: account.uid,
      nickname: account.nickname,
      realm: account.realm,
      accessToken: credential.accessToken,
      plan: planForProvider(account, planName),
      ...(body.includeRealChat === undefined ? {} : { includeRealChat: body.includeRealChat }),
    })
    return json(result)
  }

  // ── 任务运行状态查询 ──
  if (path === '/admin/tasks/status' && request.method === 'GET') {
    const uid = url.searchParams.get('uid')
    if (uid === null || uid === '') return json({ error: { message: 'uid 必填' } }, 400)
    const stub = env.TASK_RUNNER.get(env.TASK_RUNNER.idFromName(uid))
    const status = await stub.status(uid)
    return json({ uid, status: status ?? null })
  }

  // ── 把任务步骤入队并唤起 alarm（**Worker 只转发，不执行**） ──
  if (path === '/admin/tasks/start' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      uid?: string
      realm?: string
      plan?: PlanName
      includeRealChat?: boolean
    }
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const account = await pool.getAccount(body.uid)
    if (account === undefined) {
      return json({ error: { message: `账号不存在：${body.uid}` } }, 404)
    }
    const credential = (await pool.getCredential(body.uid)) as LoginCredential | undefined
    if (credential === undefined) {
      return json(
        { error: { message: `账号 ${body.uid} 没有凭据，请先登录`, type: 'no_credential' } },
        409,
      )
    }
    const result = await startRun(env, {
      uid: body.uid,
      nickname: account.nickname,
      realm: account.realm,
      accessToken: credential.accessToken,
      plan: planForProvider(account, body.plan ?? 'daily'),
      ...(body.includeRealChat === undefined ? {} : { includeRealChat: body.includeRealChat }),
    })
    return json(result)
  }

  // ── 轻量只读缓存额度汇总（供状态栏小组件高频轮询，绝不主动请求上游，保证 <5ms 返回） ──
  if (path === '/v1/balance-summary') {
    if (request.method !== 'GET') {
      return jsonError(405, '/v1/balance-summary 仅支持 GET 请求', 'method_not_allowed')
    }
    const unifiedCfg = await readUnifiedModelsConfig(env)
    return await handleBalanceSummary(url, env, subkeyRecord, unifiedCfg.enabled ? unifiedCfg.rules : [])
  }

  // ── OpenAI 兼容：模型列表 ──
  if (path === '/v1/models' && request.method === 'GET') {
    // ⚠️ **必须遍历两个 realm**（实测踩到：WorkBuddy 国际版在目录里完全消失）。
    //
    // 账号按凭据的 `extras.realm` 分片存放（国际版在 `global`），
    // 而这里原先只看 `?realm=`（缺省 `cn`）—— 于是国际版**永远不会出现**，
    // 表现为「账号登录好了、别处也能用，但 /v1/models 里没有它」，
    // 客户端根本选不到。
    //
    // ⚠️ 每个账号要**连它的 realm 一起记**：取凭据必须回到**同一个分片**的
    // DO stub（跨分片拿不到）。丢掉 realm 会让国际版账号在取凭据时丢失，
    // 或者更糟 —— 拿 cn 分片的同名 uid 去取到别人的凭据。
    //
    // 客户端仍可用 `?realm=` 限定只看某一个分片（保留原有语义）。
    const requestedRealm = url.searchParams.get('realm')
    const realms = requestedRealm === null || requestedRealm === '' ? ['cn', 'global'] : [requestedRealm]

    const pools = new Map<string, ReturnType<typeof env.ACCOUNT_POOL.get>>()
    for (const r of realms) pools.set(r, env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(r)))

    // ⚠️ **只列「有账号」的供应商的模型**（用户要求）。
    //
    // 没有账号的供应商，其模型选了也只会报「没有可用账号」——
    // 列出来只会让客户端挑到一个必然失败的模型。
    // 这也让「登录后再显示」自然成立：登录后账号数变化，模型即出现。
    //
    // 只对声明 `listModels` 的家拉目录；逐家**串行**（同时出站连接上限 6，
    // 且并行打上游更容易触发风控）。
    // 账号 + 它所在的分片（取凭据/停用列表都要回到同一分片）
    type Sourced = { account: AccountState; realm: string }
    const byProvider = new Map<string, Sourced[]>()
    for (const r of realms) {
      const pool = pools.get(r)
      if (pool === undefined) continue
      for (const a of await pool.listAccounts(r, Date.now())) {
        const pid = a.provider ?? DEFAULT_PROVIDER
        const list = byProvider.get(pid) ?? []
        list.push({ account: a, realm: r })
        byProvider.set(pid, list)
      }
    }

    const data: Array<Record<string, unknown>> = []
    const errors: Array<{ provider: string; error: string }> = []
    let disabledTotal = 0

    // ⚠️ 读一次「已被用户关闭的供应商」——关闭 = **彻底关掉**：
    // 它们的模型**不出现在目录里**（也不允许路由到，见 handleChatCompletions
    // 的同类判据）。设置是全局的，故只需读 cn 分片一次。
    const userDisabledProviders = new Set<string>()
    try {
      const cnPool = pools.get('cn') ?? env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      for (const id of (await cnPool.getProviderSettings()).disabled) userDisabledProviders.add(id)
    } catch {
      // 读不到设置就按「都没关」处理 —— 目录功能不该因为偏好读取失败而整体失败
    }

    const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true'
    const nowMs = Date.now()
    const fetchedCatalogs: ProviderCatalog[] = []
    const disabledModels = new Map<string, Set<string>>()

    for (const [providerId, list] of byProvider) {
      // ⚠️ 用户关闭的家直接跳过（不入 errors：那不是**故障**，是用户的**选择**）
      if (userDisabledProviders.has(providerId)) continue
      const provider = findProvider(providerId)
      if (provider === undefined || !provider.capabilities.listModels) continue

      const candidates: CatalogCandidate[] = []
      for (const x of list) {
        if (x.account.disabled || x.account.needsRelogin === true) continue
        const p = pools.get(x.realm)
        if (p === undefined) continue
        candidates.push({ pool: p, uid: x.account.uid, healthy: healthy(x.account, nowMs), realm: x.realm })
      }
      if (candidates.length === 0) continue

      // ⚠️ 停用列表是**按供应商**存的，但存在各自 realm 的分片里。
      // 合并两边，否则「国际版关掉的模型」在国内分片里查不到、会重新冒出来。
      const disabled = new Set<string>()
      for (const p of pools.values()) {
        try {
          for (const id of await p.getDisabledModels(providerId)) disabled.add(id)
        } catch {
          // ignore
        }
      }
      if (disabled.size > 0) disabledModels.set(providerId, disabled)
      disabledTotal += disabled.size

      try {
        // 走短 TTL 缓存 + singleflight + 健康优先逐号回退 + 失败旧快照兜底；
        // 并直接复用本次结果构建下面的 aggregate/* 虚拟模型（消除双倍上游请求）。
        const models = await fetchProviderModelsWithFallback({
          env,
          providerId,
          candidates,
          forceRefresh,
        })
        const kept = disabled.size === 0 ? models : models.filter((m) => !disabled.has(m.id))
        if (kept.length > 0 && providerId !== AGGREGATE_PROVIDER_ID) {
          fetchedCatalogs.push({ provider: providerId, models: kept })
        }
        for (const m of kept) {
          const base = m as unknown as Record<string, unknown>
          // ⚠️ **目录里一律带 `provider/` 前缀**（用户要求「加上前缀，方便区分」）。
          //
          // 早先还给默认供应商额外暴露一份**裸名**，结果是同一个模型在目录里
          // 出现两次（`buddy/glm-5.3-flash` 与 `glm-5.3-flash`），
          // 而多家又有同名模型（`buddy/`、`codearts/`、`trae/` 都有
          // `deepseek-v4.1-flash`）—— 用户看到裸名根本分不清是哪一家。
          //
          // ⚠️ **请求侧仍然接受裸名**（回退到默认供应商，见 `splitModelName`）：
          // 已有的客户端配置不会因为这个改动而失效，只是目录里不再列它。
          // 兼容与无歧义两件事分开处理 —— 目录负责「说清楚」，路由负责「不breaking」。
          data.push(
            annotateModelEntry(
              { object: 'model', ...base, id: `${providerId}/${m.id}`, owned_by: providerId },
              providerId,
            ),
          )
        }
      } catch (error) {
        // ⚠️ 逐家兜错：一家失败不该让整个目录 500（用户可能只想用另一家）
        errors.push({
          provider: providerId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // ── 聚合 provider 的虚拟模型（直接复用上面主循环已拉取的 fetchedCatalogs，零重复请求） ──
    //
    // ⚠️ 它**不是注册表里的 Provider**（见 `gateway/aggregate.ts` 文件头），
    // 故不会被上面那个 `byProvider` 循环列出来 —— 必须在这里显式追加，
    // 否则用户看不到 `aggregate/auto` 与各规范名。
    try {
      let customGroups: CustomAggregateGroup[] = []
      let hiddenGroups: string[] = []
      if (env.ACCOUNT_POOL !== undefined) {
        try {
          const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
          const cfg = await cnPool.getRoutingConfig()
          customGroups = cfg.aggregateCustomGroups ?? []
          hiddenGroups = cfg.aggregateHiddenGroups ?? []
        } catch {
          // 瞬时失败仅回落内置分组
        }
      }
      const virtuals = applyCustomAggregateGroups(
        buildVirtualModels(fetchedCatalogs),
        fetchedCatalogs,
        { customGroups, hiddenGroups },
      )
      // `auto` 放最前（它是「不指定模型」的入口）
      // ⚠️ `name` **必须给**：面板「模型」页有「名称」列，
      // 缺了就是**整列空白**（实测反馈：19 个 aggregate 条目名称列全空，
      // 看起来像渲染失败）。`VirtualModel` 本来就有 `name` 字段，只是没往外发。
      data.push(
        annotateModelEntry(
          {
            id: `${AGGREGATE_PROVIDER_ID}/${AGGREGATE_AUTO}`,
            object: 'model',
            owned_by: AGGREGATE_PROVIDER_ID,
            name: '自动选择（临期优先）',
            // ## 🔴 自动模型必须暴露图片能力（同步自上游 `916242d`）
            //
            // ⚠️ 根因是**我们没往外发这个字段**，不是能力缺失：聚合条目此前只有
            // id/name，客户端读不到 `supportsImage` 就按 OpenAI 惯例默认「不支持」
            // ⇒ 面板和客户端都显示「自动 DeepSeek 不支持图像识别」。
            //
            // ⚠️ `auto` 跨**多个规范名**，候选池大得多 ⇒ 口径用 `every`（保守），
            // 与 `imageCapableOf`（同一规范名的多个渠道，用 `some`）不同。
            // 路由侧仍会按实际请求再过滤一次（见 `requestHasImage`），故是双保险。
            supportsImage: virtuals.length > 0 && virtuals.every((v) => v.supportsImage),
          },
          AGGREGATE_PROVIDER_ID,
        ),
      )
      for (const v of virtuals) {
        data.push(
          annotateModelEntry(
            {
              id: `${AGGREGATE_PROVIDER_ID}/${v.key}`,
              object: 'model',
              owned_by: AGGREGATE_PROVIDER_ID,
              // ⚠️ 兜底到 key：万一某条目 name 为空，也不该给一个空单元格
              name: v.name || v.key,
              // ⚠️ 用 `VirtualModel.supportsImage`（已按「任一候选支持」的
              // 口径算好），不要在这里再各算一遍 —— 两处判据分叉必然
              // 出现「目录说支持、实际却随机失败」。
              supportsImage: v.supportsImage,
            },
            AGGREGATE_PROVIDER_ID,
          ),
        )
      }
    } catch (error) {
      errors.push({
        provider: AGGREGATE_PROVIDER_ID,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    // ── 出口感知统一模型映射条目（仅当 enabled 且至少 1 个目标出口存在可用账号时追加） ──
    const unifiedCfg = await readUnifiedModelsConfig(env)
    if (unifiedCfg.enabled && unifiedCfg.rules.length > 0) {
      const onlineProviders = new Set<string>()
      for (const [providerId, list] of byProvider) {
        if (userDisabledProviders.has(providerId)) continue
        if (list.some((x) => !x.account.disabled && x.account.needsRelogin !== true)) {
          onlineProviders.add(providerId)
        }
      }
      const unifiedEntries = buildUnifiedModelEntries(unifiedCfg, onlineProviders, {
        existingModels: data as any,
        disabledModels,
      })
      for (const entry of unifiedEntries) {
        data.push(annotateModelEntry({ ...(entry as unknown as Record<string, unknown>) }, 'unified'))
      }
    }

    if (data.length === 0 && errors.length === 0) {
      return jsonError(
        503,
        '没有任何可用账号（请先在面板登录或导入凭据）',
        'no_available_account',
      )
    }

    // 网页工具伪模型：不经过任何上游模型，直接用网关的 /agenttool 能力返回结果。
    const webToolNames: Record<(typeof WEB_TOOL_MODELS)[number], string> = {
      'wb-search': '联网检索（直接返回结果）',
      'wb-fetch': '网页抓取（直接返回正文）',
      'wb-search-fetch': '检索 + 抓取（直接返回结果）',
    }
    for (const id of WEB_TOOL_MODELS) {
      data.push(
        annotateModelEntry(
          { id, object: 'model', owned_by: 'web', name: webToolNames[id] },
          'web',
        ),
      )
    }

    // 语音模型：OpenAI 的 `/v1/models` 同样会列出 tts-1 / whisper-1，
    // 这里把上游实际模型 id 暴露出来，客户端才能在下拉框里选到。
    const audioModels: Array<{ id: string; name: string; modelType: 'tts' | 'asr' }> = [
      { id: 'hunyuan-tts-2.5', name: '语音合成 · Hunyuan TTS 2.5（WAV / PCM）', modelType: 'tts' },
      { id: 'hunyuan-asr', name: '语音转写 · Hunyuan ASR', modelType: 'asr' },
    ]
    for (const m of audioModels) {
      data.push(
        annotateModelEntry(
          {
            id: m.id,
            object: 'model',
            owned_by: 'audio',
            name: m.name,
            type: 'audio',
            audio_kind: m.modelType,
          },
          'audio',
        ),
      )
    }
    /**
     * 🔴 **子密钥的模型白名单必须作用于目录本身**（2026-10-21 审查补，安全面专项）。
     *
     * 原来这个分支**从未引用 `subkeyRecord`**（`grep subkeyRecord` 只在两个 POST
     * 分支里出现），于是受限子密钥 `GET /v1/models` 能拿到部署方的**全量**目录
     *（含未授权模型、`?realm=global` 的另一分片）—— 而同一个 key 打 chat 却被 403。
     *
     * 后果不是「能白用模型」（POST 侧确实拦），而是**信息暴露**：
     * 受限方据此精挑被禁模型去试探，也暴露了内部模型规划。
     */
    const allowlist = subkeyRecord?.limits.models ?? []
    const visible = allowlist.length === 0
      ? data
      : data.filter((m) => isSubkeyModelAllowedWithUnified(String(m.id ?? ''), allowlist, unifiedCfg))

    return json({
      object: 'list',
      data: visible,
      ...(errors.length === 0 ? {} : { errors }),
      disabledCount: disabledTotal,
    })
  }

  // ── OpenAI 兼容：对话（**流式 SSE 透传**） ──
  if (path === '/v1/chat/completions' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // 🔴 子密钥的**模型白名单**在这里判（2026-10-21 审查补，M6 指出高危）。
    // 详见下方 `subkeyModelDenied` 的说明。
    const denied = await subkeyModelDenied(request, env, subkeyRecord)
    if (denied !== undefined) return denied

    // 模型 `6004 / 14003` 逐级降级链（默认关闭，关闭时 0 额外开销）
    // ⚠️ 三条 OpenAI/Anthropic 协议路由共用同一份包装（/v1/chat/completions、
    // /v1/responses、/v1/messages），否则 Codex/Claude Code 走 fallback 会失效。
    const allowedModels = subkeyRecord?.limits.models
    return runWithModelFallback({
      request,
      env,
      realm,
      ...(ctx !== undefined ? { ctx } : {}),
      ...(allowedModels !== undefined ? { allowedModels } : {}),
      call: (req) => handleChatCompletions(req, env, realm, ctx),
    })
  }

  // ── OpenAI **Responses API**（新一代客户端：Codex CLI 等） ──
  //
  // ⚠️ **与 `/v1/chat/completions` 并存**，不做「格式开关」：
  // 客户端用哪套协议由它自己请求的 URL 决定。做成互斥开关只会让
  // 「另一个协议的客户端在切换后突然失效」，而网关这边没有任何互斥的理由 ——
  // 两者共用同一份 provider 路由、账号池与图片入站。
  // 依据：参考实现 `openai-gateway/responses.ts:12-16`。
  if (path === '/v1/responses' && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    // 同 Chat 路径：子密钥的模型白名单在这条协议上也要判（否则换个协议就绕过）。
    const denied = await subkeyModelDenied(request, env, subkeyRecord)
    if (denied !== undefined) return denied
    const allowedModels = subkeyRecord?.limits.models
    return runWithModelFallback({
      request,
      env,
      realm,
      ...(ctx !== undefined ? { ctx } : {}),
      ...(allowedModels !== undefined ? { allowedModels } : {}),
      call: (req) => handleResponses(req, env, realm, ctx),
    })
  }

  // ── Anthropic **Messages API**（Claude Code / Anthropic SDK 原生协议） ──
  if ((path === '/v1/messages/count_tokens' || path === '/messages/count_tokens') && request.method === 'POST') {
    if (subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0) {
      const m = await peekOptionalModel(request)
      const unifiedCfg = m === '' ? undefined : await readUnifiedModelsConfig(env)
      if (m !== '' && !isSubkeyModelAllowedWithUnified(m, subkeyRecord.limits.models, unifiedCfg)) {
        return anthropicErrorJson(`该 API Key 不被允许使用模型「${m}」`, 403, 'permission_error')
      }
    }
    const result = await handleMessagesCountTokens(request)
    return result.response
  }

  if ((path === '/v1/messages' || path === '/messages') && request.method === 'POST') {
    const realm = url.searchParams.get('realm') ?? 'cn'
    const denied = await subkeyModelDenied(request, env, subkeyRecord, { anthropic: true })
    if (denied !== undefined) return denied
    const allowedModels = subkeyRecord?.limits.models
    return runWithModelFallback({
      request,
      env,
      realm,
      ...(ctx !== undefined ? { ctx } : {}),
      ...(allowedModels !== undefined ? { allowedModels } : {}),
      call: (req) => handleMessages(req, env, realm, ctx),
    })
  }

  // ── 媒体、视频、混元 3D、联网检索与网页抓取（统一委托 media-router 智能选号、续期容灾与幂等记账） ──
  if (path === '/v1/images/generations' && request.method === 'POST') {
    const reqModel = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0 ? await peekOptionalModel(request) : ''
    const denied = checkMediaSubkeyModel(subkeyRecord, imageModelCandidates(reqModel))
    if (denied !== undefined) return denied
    const modelGuard = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0
      ? (realm: 'cn' | 'global', model: string): Response | undefined =>
          checkMediaSubkeyModel(subkeyRecord, scopedMediaCandidates(realm, model))
      : undefined
    return await handleImageGenerations(request, env, ctx, modelGuard === undefined ? undefined : { modelGuard })
  }

  if (path === '/v1/images/edits' && request.method === 'POST') {
    const reqModel = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0 ? await peekOptionalModel(request) : ''
    const denied = checkMediaSubkeyModel(subkeyRecord, imageModelCandidates(reqModel))
    if (denied !== undefined) return denied
    const modelGuard = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0
      ? (realm: 'cn' | 'global', model: string): Response | undefined =>
          checkMediaSubkeyModel(subkeyRecord, scopedMediaCandidates(realm, model))
      : undefined
    return await handleImageEdits(request, env, ctx, modelGuard === undefined ? undefined : { modelGuard })
  }

  if (path === '/v1/search' && request.method === 'POST') {
    const denied = checkMediaSubkeyModel(subkeyRecord, ['wb-search', 'workbuddy/wb-search', 'buddy/wb-search', 'global:wb-search', 'cn:wb-search'])
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-search'])
    return await handleSearch(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }

  if (path === '/v1/fetch' && request.method === 'POST') {
    const denied = checkMediaSubkeyModel(subkeyRecord, ['wb-fetch', 'workbuddy/wb-fetch', 'buddy/wb-fetch', 'global:wb-fetch', 'cn:wb-fetch'])
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-fetch'])
    return await handleFetch(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }

  // ── 网页工具网关（与 /v1/search、/v1/fetch 同后端，只是换成 tools 命名） ──
  if (path === '/v1/tools/search' && request.method === 'POST') {
    const denied = checkMediaSubkeyModel(subkeyRecord, ['wb-search', 'workbuddy/wb-search', 'buddy/wb-search', 'global:wb-search', 'cn:wb-search'])
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-search'])
    return await handleSearch(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }
  if (path === '/v1/tools/fetch' && request.method === 'POST') {
    const denied = checkMediaSubkeyModel(subkeyRecord, ['wb-fetch', 'workbuddy/wb-fetch', 'buddy/wb-fetch', 'global:wb-fetch', 'cn:wb-fetch'])
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-fetch'])
    return await handleFetch(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }
  if ((path === '/v1/tools/search_fetch' || path === '/v1/tools/search-fetch') && request.method === 'POST') {
    const combinedDenied = checkMediaSubkeyModel(subkeyRecord, [
      'wb-search-fetch',
      'workbuddy/wb-search-fetch',
      'buddy/wb-search-fetch',
      'global:wb-search-fetch',
      'cn:wb-search-fetch',
    ])
    let allowedRealms: Set<'cn' | 'global'> | undefined
    if (combinedDenied !== undefined) {
      // 未放行组合模型时，同时具备 wb-search 与 wb-fetch 两个独立权限也允许调用
      const searchDenied = checkMediaSubkeyModel(subkeyRecord, ['wb-search', 'workbuddy/wb-search', 'buddy/wb-search', 'global:wb-search', 'cn:wb-search'])
      const fetchDenied = checkMediaSubkeyModel(subkeyRecord, ['wb-fetch', 'workbuddy/wb-fetch', 'buddy/wb-fetch', 'global:wb-fetch', 'cn:wb-fetch'])
      if (searchDenied !== undefined) return searchDenied
      if (fetchDenied !== undefined) return fetchDenied
      const sRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-search'])
      const fRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-fetch'])
      if (sRealms !== undefined && fRealms !== undefined) {
        allowedRealms = new Set([...sRealms].filter((r) => fRealms.has(r)))
      } else {
        allowedRealms = sRealms ?? fRealms
      }
    } else {
      allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, ['wb-search-fetch'])
    }
    return await handleSearchFetch(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }

  // ── OpenAI 兼容语音（TTS / ASR） ──
  if (path === '/v1/audio/speech' && request.method === 'POST') {
    const ttsIds = ['tts', 'hunyuan-tts-2.5', 'tts-1']
    const denied = checkMediaSubkeyModel(subkeyRecord, [
      ...ttsIds,
      ...ttsIds.flatMap((id) => [`workbuddy/${id}`, `buddy/${id}`, `global:${id}`, `cn:${id}`]),
    ])
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, ttsIds)
    return await handleAudioSpeech(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }
  if (path === '/v1/audio/transcriptions' && request.method === 'POST') {
    const asrIds = ['asr', 'hunyuan-asr', 'whisper-1']
    const denied = checkMediaSubkeyModel(subkeyRecord, [
      ...asrIds,
      ...asrIds.flatMap((id) => [`workbuddy/${id}`, `buddy/${id}`, `global:${id}`, `cn:${id}`]),
    ])
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, asrIds)
    return await handleAudioTranscriptions(request, env, ctx, allowedRealms === undefined ? undefined : { allowedRealms })
  }

  if ((path === '/v1/videos/generations' || path === '/v1/videos') && request.method === 'POST') {
    const reqModel = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0 ? await peekOptionalModel(request) : ''
    const denied = checkMediaSubkeyModel(subkeyRecord, videoModelCandidates(reqModel))
    if (denied !== undefined) return denied
    const modelGuard = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0
      ? (realm: 'cn' | 'global', model: string): Response | undefined =>
          checkMediaSubkeyModel(subkeyRecord, scopedMediaCandidates(realm, model))
      : undefined
    return await handleVideoGenerations(request, env, ctx, {
      ...(subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : {}),
      ...(modelGuard ? { modelGuard } : {}),
    })
  }

  if (path === '/v1/videos/tasks' && request.method === 'POST') {
    const denied = checkMediaSubkeyModel(subkeyRecord, videoModelCandidates(''))
    if (denied !== undefined) return denied
    return await handleVideoTasks(request, env, ctx, subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : undefined)
  }

  if (path.startsWith('/v1/videos/') && request.method === 'GET') {
    const denied = checkMediaSubkeyModel(subkeyRecord, videoModelCandidates(''))
    if (denied !== undefined) return denied
    return await handleVideoGetById(request, env, ctx, undefined, subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : undefined)
  }

  if (path === '/v1/3d/generations' && request.method === 'POST') {
    const reqModel = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0 ? await peekOptionalModel(request) : ''
    const baseIds = ['hy-3d', ...(reqModel === '3.0' || reqModel === '3.1' ? [`hy-3d-${reqModel}`] : [])]
    const candidates = baseIds.flatMap((id) => [id, `workbuddy/${id}`, `buddy/${id}`, `global:${id}`, `cn:${id}`])
    const denied = checkMediaSubkeyModel(subkeyRecord, candidates)
    if (denied !== undefined) return denied
    const allowedRealms = allowedMediaRealmsForSubkey(subkeyRecord, baseIds)
    return await handleThreeDGenerations(request, env, ctx, {
      ...(subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : {}),
      ...(allowedRealms !== undefined ? { allowedRealms } : {}),
    })
  }

  if (path === '/v1/3d/tasks' && request.method === 'POST') {
    const denied = checkMediaSubkeyModel(subkeyRecord, ['hy-3d', 'workbuddy/hy-3d', 'buddy/hy-3d', 'hy-3d-3.0', 'hy-3d-3.1'])
    if (denied !== undefined) return denied
    return await handleThreeDTasks(request, env, ctx, subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : undefined)
  }

  if (path.startsWith('/v1/3d/') && request.method === 'GET') {
    const denied = checkMediaSubkeyModel(subkeyRecord, ['hy-3d', 'workbuddy/hy-3d', 'buddy/hy-3d', 'hy-3d-3.0', 'hy-3d-3.1'])
    if (denied !== undefined) return denied
    return await handleThreeDJobGet(request, env, ctx, undefined, subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : undefined)
  }

  // ── 媒体**代理下载**（解决图片/视频/3D 直链的跨域问题） ──
  //
  // ## 为什么需要它
  //
  // 上游返回的是 COS **签名直链**（图片/3D 约 24h、视频约 12h 有效）。
  // 浏览器里 `<a download>` 对**跨域**资源不生效 —— 点击只会跳转打开，
  // 而不是下载。而 `fetch(url).then(blob)` 又会被 COS 的 CORS 拦掉。
  //
  // ⇒ 由网关**代理一次**：服务端拿到字节再原样回给浏览器，
  //   同源 ⇒ `download` 属性可用、`fetch` 不会被拦。
  //
  // ⚠️ **只允许代理上游白名单域名（`*.myqcloud.com` / `*.tencentcos.cn`）并禁止 302 重定向跳板**。
  if (path === '/admin/media/proxy' && request.method === 'GET') {
    const target = url.searchParams.get('url') ?? ''
    if (!isAllowedMediaProxyUrl(target)) {
      return jsonError(
        400,
        '只允许代理上游媒体直链（*.myqcloud.com / *.tencentcos.cn）。这是**有意限制**：'
          + '开放任意 URL 代理会让本服务变成可被滥用的跳板。',
        'invalid_request',
      )
    }
    try {
      const upstream = await fetch(target, {
        redirect: 'manual',
        signal: AbortSignal.timeout(120_000),
      })
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => {})
        return jsonError(502, `拒绝跟随媒体重定向：HTTP ${upstream.status}`, 'upstream_error')
      }
      if (!upstream.ok || upstream.body === null) {
        return jsonError(502, `上游媒体取回失败：HTTP ${upstream.status}`, 'upstream_error')
      }
      // ⚠️ 流式回传，不缓冲：视频 6.8MB、超时/内存都不该堆在网关里
      const headers = new Headers()
      const ct = upstream.headers.get('content-type')
      if (ct !== null) headers.set('content-type', ct)
      const cl = upstream.headers.get('content-length')
      if (cl !== null) headers.set('content-length', cl)
      // 让浏览器把它当附件下载（前端仍可用 download 属性覆盖文件名）
      headers.set('content-disposition', 'attachment')
      headers.set('x-content-type-options', 'nosniff')
      headers.set('cache-control', 'private, max-age=300')
      return new Response(upstream.body, { status: 200, headers })
    } catch (error) {
      return jsonError(502, error instanceof Error ? error.message : String(error), 'upstream_error')
    }
  }

  // ── MCP（Model Context Protocol）端点 ──
  //
  // 让 OpenCode / Claude Code / Cursor / Cline 这类 AI 客户端**自动发现并调用**
  // 我们的联网检索、网页抓取、文生图、视频与 3D 能力 —— 用户不用为每个工具写集成。
  //
  // ⚠️ 位置必须在**鉴权之后**（与其它端点一致）：MCP 能花积分（生图/视频/3D），
  //    匿名可调用等于把额度公开。
  // ⚠️ 用 `GET /mcp` 探测的客户端会收到 405 + Allow: POST —— 这是规范允许的
  //    降级信号，客户端据此退回纯 POST，不要改成 404。
  if (path === '/mcp') {
    const mcpCheck = await guardMcpSubkey(request, subkeyRecord)
    if (mcpCheck.denied !== undefined) return mcpCheck.denied
    const mcpModelGuard = subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0
      ? (realm: 'cn' | 'global', model: string): Response | undefined =>
          checkMediaSubkeyModel(subkeyRecord, scopedMediaCandidates(realm, model))
      : undefined
    const r = await handleMcp(request, env, ctx, {
      ...(subkeyRecord?.id ? { subkeyId: subkeyRecord.id } : {}),
      ...(mcpModelGuard ? { modelGuard: mcpModelGuard } : {}),
    })
    if (r === undefined) return new Response(null, { status: 202 })
    return mcpCheck.isToolsList && subkeyRecord !== undefined && subkeyRecord.limits.models.length > 0
      ? await filterMcpToolsListResponse(r, subkeyRecord)
      : r
  }

  return json({ error: { message: 'not found', path } }, 404)
}

interface UnifiedRuleLike {
  alias: string
  targets: Record<string, string>
}

/**
 * 推导受限子密钥允许访问的供应商集合（纯内存计算，零网络请求）。
 *
 * - 主密钥或 `limits.models` 为空数组 ⇒ 返回 `undefined`（允许全池未关闭供应商）；
 * - `limits.models` 非空 ⇒ 精确收敛至白名单条目指向的供应商（含已启用统一模型别名的映射目标）。
 */
function resolveAllowedProvidersForSubkey(
  record: ApiKeyRecord | undefined,
  unifiedRules: readonly UnifiedRuleLike[] = [],
): Set<string> | undefined {
  if (record === undefined || record.limits.models.length === 0) return undefined
  const allowed = new Set<string>()
  const known = new Set(providerIds())
  const builtins = getBuiltinModels()

  for (const rawRule of record.limits.models) {
    let r = rawRule.trim()
    if (r === '') continue
    const rl = r.toLowerCase()
    if (rl.startsWith('expiringonly/')) r = r.slice('expiringonly/'.length).trim()
    else if (rl.startsWith('expiring/')) r = r.slice('expiring/'.length).trim()
    if (r === '') continue

    // 1. 若命中已启用的统一模型别名，仅授权该别名配置的真实目标供应商
    const unifiedHit = unifiedRules.find(
      (u) => u.alias === r || u.alias.toLowerCase() === r.toLowerCase(),
    )
    if (unifiedHit !== undefined) {
      for (const [pid, targetModel] of Object.entries(unifiedHit.targets)) {
        if (known.has(pid) && typeof targetModel === 'string' && targetModel.trim() !== '') {
          allowed.add(pid)
        }
      }
      continue
    }

    // 2. 聚合模型规则（aggregate/auto 或 aggregate/<规范名>）
    const lower = r.toLowerCase()
    if (lower === AGGREGATE_PROVIDER_ID || lower.startsWith(`${AGGREGATE_PROVIDER_ID}/`)) {
      const aggKey = lower.includes('/') ? lower.slice(lower.indexOf('/') + 1).trim() : AGGREGATE_AUTO
      if (aggKey === '' || aggKey === AGGREGATE_AUTO) {
        for (const p of PROVIDERS) {
          if (p.capabilities.listModels) allowed.add(p.id)
        }
      } else {
        for (const b of builtins) {
          if (b.provider === AGGREGATE_PROVIDER_ID) continue
          const bBare = b.id.includes('/') ? b.id.slice(b.id.indexOf('/') + 1) : b.id
          if (aggregateAliasForBareModel(bBare) === aggKey) {
            allowed.add(b.provider)
          }
        }
      }
      continue
    }

    // 2.5 显式域前缀（cn: / global:）严格绑定对应分片供应商，绝不回落双域
    if (/^cn:/i.test(r)) {
      allowed.add(DEFAULT_PROVIDER)
      continue
    }
    if (/^global:/i.test(r)) {
      allowed.add(WORKBUDDY_INTL.id)
      continue
    }

    // 3. 显式携带已知供应商前缀（如 codearts/deepseek-v4.1-flash、modelscope/Qwen/...）
    const slash = r.indexOf('/')
    if (slash > 0) {
      const prefix = r.slice(0, slash).toLowerCase()
      if (known.has(prefix)) {
        allowed.add(prefix)
        continue
      }
    }

    // 4. 媒体 / 网页 / 语音固定裸模型名
    if (
      lower === 'wb-search' ||
      lower === 'wb-fetch' ||
      lower === 'wb-search-fetch' ||
      lower === 'hy-3d' ||
      lower === 'hy-3d-3.0' ||
      lower === 'hy-3d-3.1' ||
      lower === 'kling-video-v3' ||
      lower === 'minimax-video-h3' ||
      lower === 'hunyuan-tts-2.5' ||
      lower === 'hunyuan-asr'
    ) {
      allowed.add(WORKBUDDY_INTL.id)
      allowed.add(DEFAULT_PROVIDER)
      continue
    }
    if (
      lower === 'hunyuan-image-alpha' ||
      lower === 'hunyuan-image-alpha-edit' ||
      lower === 'hunyuan-image-v3.0-art'
    ) {
      allowed.add(DEFAULT_PROVIDER)
      continue
    }
    if (
      lower === 'hy-image-3.5' ||
      lower === 'hy-image-3.5-official' ||
      lower === 'minimax-image-h3' ||
      lower === 'minimax-image-h3-highspeed' ||
      lower === 'kling-image-v4' ||
      lower === 'custom-model-happywan' ||
      lower === 'custom-model-happywan-prime' ||
      lower === 'minimax-video-h3-lite' ||
      lower === 'minimax-video-h3-highspeed' ||
      lower === 'kling-video-v4' ||
      lower === 'kling-video-v4-flash' ||
      lower === 'kling-video-v4.5-preview' ||
      lower === 'pixverse-video-v7'
    ) {
      allowed.add(WORKBUDDY_INTL.id)
      continue
    }

    // 5. 常规对话裸模型名：匹配内置目录与规范裸名别名，兜底默认供应商与国际互备池
    let matchedBuiltin = false
    for (const b of builtins) {
      if (b.provider === AGGREGATE_PROVIDER_ID) continue
      const bBare = b.id.includes('/') ? b.id.slice(b.id.indexOf('/') + 1) : b.id
      if (bBare === r || bBare.toLowerCase() === lower) {
        allowed.add(b.provider)
        matchedBuiltin = true
      }
    }
    const bareAgg = aggregateAliasForBareModel(r)
    if (bareAgg !== undefined) {
      for (const b of builtins) {
        if (b.provider === AGGREGATE_PROVIDER_ID) continue
        const bBare = b.id.includes('/') ? b.id.slice(b.id.indexOf('/') + 1) : b.id
        if (aggregateAliasForBareModel(bBare) === bareAgg) {
          allowed.add(b.provider)
          matchedBuiltin = true
        }
      }
    }
    if (!matchedBuiltin) {
      allowed.add(DEFAULT_PROVIDER)
      allowed.add(WORKBUDDY_INTL.id)
    }
  }

  return allowed
}

export interface ProviderBalanceBucket {
  totalCredits: number
  expiringCredits: number
  earliestExpiry: number
  healthyAccounts: number
  totalAccounts: number
  unknownBalanceAccounts: number
}

/**
 * 处理 `GET /v1/balance-summary`：只读汇总缓存余额快照，绝不触发任何上游网络调用。
 */
async function handleBalanceSummary(
  url: URL,
  env: Env,
  subkeyRecord: ApiKeyRecord | undefined,
  unifiedRules: readonly UnifiedRuleLike[] = [],
): Promise<Response> {
  const now = Date.now()
  const requestedRealm = url.searchParams.get('realm')
  const realms = requestedRealm === null || requestedRealm === '' ? ['cn', 'global'] : [requestedRealm]

  const userDisabledProviders = new Set<string>()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    for (const id of (await cnPool.getProviderSettings()).disabled) userDisabledProviders.add(id)
  } catch {
    // 偏好读取异常时不阻断只读汇总
  }

  const allowedProviders = resolveAllowedProvidersForSubkey(subkeyRecord, unifiedRules)
  const round4 = (n: number): number => Math.round(n * 10_000) / 10_000

  let totalCredits = 0
  let expiringCredits = 0
  let earliestExpiry = 0
  let healthyAccounts = 0
  let totalAccounts = 0
  let unknownBalanceAccounts = 0
  let latestUpdatedAt = 0
  const byProvider: Record<string, ProviderBalanceBucket> = {}

  for (const r of realms) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(r))
    const accounts = await pool.listAccounts(r, now)
    for (const a of accounts) {
      const needsRelogin = (a as { needsRelogin?: boolean }).needsRelogin === true
      if (a.disabled || needsRelogin) continue

      const providerId = a.provider ?? DEFAULT_PROVIDER
      if (userDisabledProviders.has(providerId)) continue
      if (allowedProviders !== undefined && !allowedProviders.has(providerId)) continue

      let bucket = byProvider[providerId]
      if (bucket === undefined) {
        bucket = {
          totalCredits: 0,
          expiringCredits: 0,
          earliestExpiry: 0,
          healthyAccounts: 0,
          totalAccounts: 0,
          unknownBalanceAccounts: 0,
        }
        byProvider[providerId] = bucket
      }

      totalAccounts += 1
      bucket.totalAccounts += 1

      if (healthy(a, now)) {
        healthyAccounts += 1
        bucket.healthyAccounts += 1
      }

      const samples = Array.isArray(a.samples) ? a.samples : []
      const lastSampleAt = samples.length > 0 ? (samples[samples.length - 1]?.at ?? 0) : 0
      if (lastSampleAt > latestUpdatedAt) latestUpdatedAt = lastSampleAt

      const creditsVal =
        typeof a.credits === 'number' && Number.isFinite(a.credits) && a.credits >= 0 ? a.credits : 0
      const rawExp =
        typeof a.creditsExpiring === 'number' && Number.isFinite(a.creditsExpiring) && a.creditsExpiring > 0
          ? a.creditsExpiring
          : 0
      const rawExpAt =
        typeof a.creditsEarliestExpiry === 'number' &&
        Number.isFinite(a.creditsEarliestExpiry) &&
        a.creditsEarliestExpiry > 0
          ? a.creditsEarliestExpiry
          : 0

      // 从未采样且所有额度快照均为初始 0 时归入 unknownBalanceAccounts，不伪装成已确证 0 余额
      const hasSnapshot = samples.length > 0 || creditsVal > 0 || rawExp > 0 || rawExpAt > 0
      if (!hasSnapshot) {
        unknownBalanceAccounts += 1
        bucket.unknownBalanceAccounts += 1
        continue
      }

      const eff = resolveEffectiveCredits(a, now)
      const isCreditUnit = normalizeBalanceUnit(a.balanceUnit, providerId) === 'credit'
      if (isCreditUnit) {
        totalCredits = round4(totalCredits + eff.credits)
        expiringCredits = round4(expiringCredits + eff.expiring)
      }
      bucket.totalCredits = round4(bucket.totalCredits + eff.credits)
      bucket.expiringCredits = round4(bucket.expiringCredits + eff.expiring)

      if (eff.earliestExpiry > now) {
        if (isCreditUnit) {
          earliestExpiry = earliestExpiry === 0 ? eff.earliestExpiry : Math.min(earliestExpiry, eff.earliestExpiry)
        }
        bucket.earliestExpiry =
          bucket.earliestExpiry === 0 ? eff.earliestExpiry : Math.min(bucket.earliestExpiry, eff.earliestExpiry)
      }
    }
  }

  return json({
    object: 'balance.summary',
    realm: realms.length === 1 ? realms[0] : 'all',
    totalCredits,
    expiringCredits,
    earliestExpiry,
    healthyAccounts,
    totalAccounts,
    unknownBalanceAccounts,
    updatedAt: latestUpdatedAt > 0 ? latestUpdatedAt : null,
    byProvider,
  })
}

function parseExplicitMediaPrefix(raw: string): { realm?: 'cn' | 'global'; bare: string } {
  const m = raw.trim()
  const colon = /^(cn|global):(.+)$/i.exec(m)
  if (colon !== null) {
    return { realm: (colon[1] ?? '').toLowerCase() as 'cn' | 'global', bare: (colon[2] ?? '').trim() }
  }
  const slash = /^(buddy|workbuddy)\/(.+)$/i.exec(m)
  if (slash !== null) {
    return { realm: (slash[1] ?? '').toLowerCase() === 'buddy' ? 'cn' : 'global', bare: (slash[2] ?? '').trim() }
  }
  return { bare: m }
}

/** 按真实生效 `(realm, bare)` 构造同域候选（绝不跨前缀展开到另一分片）。 */
function scopedMediaCandidates(realm: 'cn' | 'global', rawModel: string): string[] {
  const { bare } = parseExplicitMediaPrefix(rawModel)
  if (bare === '') return []
  return realm === 'cn'
    ? [`buddy/${bare}`, `cn:${bare}`]
    : [`workbuddy/${bare}`, `global:${bare}`]
}

/**
 * 解析受限子密钥在某类媒体/工具能力上被允许访问的 realm 集合：
 * - 无子密钥或 `models` 为空：返回 `undefined`（表示不限制）；
 * - 命中无前缀裸能力名（如 `hy-3d` / `wb-search`）：双域均允许；
 * - 仅命中带前缀规则（如 `buddy/hy-3d` 或 `cn:wb-search`）：仅返回对应分片，阻断跨分片调用。
 */
function allowedMediaRealmsForSubkey(
  record: ApiKeyRecord | undefined,
  baseIds: readonly string[],
): Set<'cn' | 'global'> | undefined {
  if (record === undefined || record.limits.models.length === 0) return undefined
  const rules = record.limits.models
  const allowed = new Set<'cn' | 'global'>()
  for (const id of baseIds) {
    if (modelAllowed(id, rules)) {
      allowed.add('cn')
      allowed.add('global')
      return allowed
    }
    if (modelAllowed(`buddy/${id}`, rules) || modelAllowed(`cn:${id}`, rules)) {
      allowed.add('cn')
    }
    if (modelAllowed(`workbuddy/${id}`, rules) || modelAllowed(`global:${id}`, rules)) {
      allowed.add('global')
    }
  }
  return allowed
}

const ALL_KNOWN_VIDEO_MODELS: readonly string[] = [
  'kling-video-v3',
  'minimax-video-h3',
  'kling-video-v4',
  'kling-video-v4-flash',
  'kling-video-v4.5-preview',
  'pixverse-video-v7',
  'minimax-video-h3-lite',
  'minimax-video-h3-highspeed',
]

function isImageModelId(model: string): boolean {
  return model !== '' && /image|flux|dall-e|seedream|kolors|wanx|happywan/i.test(model)
}

function imageModelCandidates(rawModel: string): string[] {
  const m = rawModel.trim()
  if (m !== '') {
    const parsed = parseExplicitMediaPrefix(m)
    if (!isImageModelId(parsed.bare)) return []
    if (parsed.realm !== undefined) {
      return scopedMediaCandidates(parsed.realm, parsed.bare)
    }
    const lower = parsed.bare.toLowerCase()
    if (lower.startsWith('hunyuan-image')) return scopedMediaCandidates('cn', parsed.bare)
    if (
      lower.startsWith('hy-image')
      || lower.startsWith('minimax-image')
      || lower.startsWith('kling-image')
      || lower.startsWith('custom-model-happywan')
    ) {
      return scopedMediaCandidates('global', parsed.bare)
    }
    return [
      ...scopedMediaCandidates('cn', parsed.bare),
      ...scopedMediaCandidates('global', parsed.bare),
    ]
  }
  return [
    ...scopedMediaCandidates('global', 'hy-image-3.5'),
    ...scopedMediaCandidates('cn', 'hunyuan-image-alpha'),
    ...scopedMediaCandidates('cn', 'hunyuan-image-alpha-edit'),
    ...scopedMediaCandidates('cn', 'hunyuan-image-v3.0-art'),
  ]
}

function isVideoModelId(model: string): boolean {
  return model !== '' && /video|kling|veo|sora|seedance|hailuo|pixverse/i.test(model)
}

function videoModelCandidates(rawModel: string): string[] {
  const m = rawModel.trim()
  if (m !== '') {
    const parsed = parseExplicitMediaPrefix(m)
    if (!isVideoModelId(parsed.bare)) return []
    if (parsed.realm !== undefined) {
      return scopedMediaCandidates(parsed.realm, parsed.bare)
    }
    const lower = parsed.bare.toLowerCase()
    const globalOnly =
      lower.startsWith('kling-video-v4')
      || lower.startsWith('pixverse-video-')
      || lower === 'minimax-video-h3-lite'
      || lower === 'minimax-video-h3-highspeed'
    if (globalOnly) return scopedMediaCandidates('global', parsed.bare)
    return [
      ...scopedMediaCandidates('cn', parsed.bare),
      ...scopedMediaCandidates('global', parsed.bare),
    ]
  }
  const out = new Set<string>()
  for (const model of ALL_KNOWN_VIDEO_MODELS) {
    for (const c of scopedMediaCandidates('global', model)) out.add(c)
    if (model === 'kling-video-v3' || model === 'minimax-video-h3') {
      for (const c of scopedMediaCandidates('cn', model)) out.add(c)
    }
  }
  return [...out]
}

function mcpToolModelCandidates(toolName: string, argModel: string): string[] | undefined {
  switch (toolName) {
    case 'web_search':
      return ['wb-search', 'workbuddy/wb-search', 'buddy/wb-search']
    case 'web_fetch':
      return ['wb-fetch', 'workbuddy/wb-fetch', 'buddy/wb-fetch']
    case 'generate_image':
    case 'edit_image':
      return imageModelCandidates(argModel)
    case 'generate_video':
      return videoModelCandidates(argModel)
    case 'get_video_task':
      return videoModelCandidates('')
    case 'generate_3d':
      return [
        'hy-3d',
        'workbuddy/hy-3d',
        'buddy/hy-3d',
        ...(argModel === '3.0' || argModel === '3.1' ? [`hy-3d-${argModel}`] : []),
      ]
    case 'get_3d_task':
      return ['hy-3d', 'workbuddy/hy-3d', 'buddy/hy-3d', 'hy-3d-3.0', 'hy-3d-3.1']
    default:
      return undefined
  }
}

async function guardMcpSubkey(
  request: Request,
  record: ApiKeyRecord | undefined,
): Promise<{ denied?: Response; isToolsList: boolean }> {
  if (record === undefined || record.limits.models.length === 0 || request.method !== 'POST') {
    return { isToolsList: false }
  }
  let payload: unknown
  try {
    payload = await readJsonCapped(request.clone())
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return { denied: jsonError(413, '请求体超过允许上限', 'payload_too_large'), isToolsList: false }
    }
    return { isToolsList: false }
  }
  const messages = Array.isArray(payload) ? payload : [payload]
  let isToolsList = false
  for (const item of messages) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const msg = item as Record<string, unknown>
    const method = typeof msg['method'] === 'string' ? msg['method'] : ''
    if (method === 'tools/list') {
      isToolsList = true
      continue
    }
    if (method !== 'tools/call') continue
    const params =
      msg['params'] !== null && typeof msg['params'] === 'object' && !Array.isArray(msg['params'])
        ? (msg['params'] as Record<string, unknown>)
        : {}
    const toolName = typeof params['name'] === 'string' ? params['name'] : ''
    const args =
      params['arguments'] !== null && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments'])
        ? (params['arguments'] as Record<string, unknown>)
        : {}
    const argModel = typeof args['model'] === 'string' ? args['model'].trim() : ''
    const candidates = mcpToolModelCandidates(toolName, argModel)
    if (candidates !== undefined) {
      const denied = checkMediaSubkeyModel(record, candidates)
      if (denied !== undefined) return { denied, isToolsList: false }
    }
  }
  return { isToolsList }
}

async function filterMcpToolsListResponse(response: Response, record: ApiKeyRecord): Promise<Response> {
  const filterOne = (item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    const body = item as {
      jsonrpc?: string
      id?: unknown
      result?: { tools?: Array<{ name?: unknown }> }
    }
    if (!Array.isArray(body?.result?.tools)) return item
    const visibleTools = body.result.tools.filter((tool) => {
      const name = typeof tool?.name === 'string' ? tool.name : ''
      const candidates =
        name === 'generate_3d'
          ? ['hy-3d', 'workbuddy/hy-3d', 'buddy/hy-3d', 'hy-3d-3.0', 'hy-3d-3.1']
          : mcpToolModelCandidates(name, '')
      return candidates === undefined || checkMediaSubkeyModel(record, candidates) === undefined
    })
    return { ...body, result: { ...body.result, tools: visibleTools } }
  }
  try {
    const raw = (await response.clone().json()) as unknown
    const filtered = Array.isArray(raw) ? raw.map(filterOne) : filterOne(raw)
    return Response.json(filtered, { status: response.status, headers: response.headers })
  } catch {
    return response
  }
}

async function peekOptionalModel(request: Request): Promise<string> {
  try {
    const probe = request.clone()
    const body = (await readJsonCapped(probe)) as { model?: unknown } | undefined
    return typeof body?.model === 'string' ? body.model.trim() : ''
  } catch {
    return ''
  }
}


/**
 * 模型 `6004 / 14003` 逐级降级链的统一包装。
 *
 * 默认关闭（`modelFallbackEnabled !== true`）时零额外开销：直接调一次 `call`。
 * 开启时仅在**首次响应失败且状态码/文案命中限流或整池冷却**才换下一个模型重试；
 * 重建 Request 时删除旧的 `content-length`（新 body 长度不同，否则上游会截断/400）。
 */
async function runWithModelFallback(input: {
  request: Request
  env: Env
  realm: string
  ctx?: ExecutionContext
  allowedModels?: string[]
  call: (req: Request) => Promise<GatewayResult>
}): Promise<Response> {
  const { request, env, realm, allowedModels, call } = input
  let fallbackCfg: { enabled: boolean; map: Record<string, string[]> } | undefined
  try {
    const rc = await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn')).getRoutingConfig()
    if (rc.modelFallbackEnabled === true && rc.modelFallbackMap !== undefined && Object.keys(rc.modelFallbackMap).length > 0) {
      fallbackCfg = { enabled: true, map: rc.modelFallbackMap }
    }
  } catch {}
  if (fallbackCfg === undefined) return (await call(request)).response

  const rawBodyText = await readTextCapped(request.clone() as unknown as Response, MAX_REQUEST_BYTES).catch(() => '')
  let parsedBody: Record<string, unknown> | undefined
  try {
    const obj = JSON.parse(rawBodyText) as unknown
    if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
      parsedBody = obj as Record<string, unknown>
    }
  } catch {}

  const origModel = typeof parsedBody?.model === 'string' ? parsedBody.model.trim() : ''
  let currentModel = origModel
  let currentReq = request
  const visited = new Set<string>()
  if (origModel !== '') {
    visited.add(origModel.toLowerCase())
    visited.add(splitModelPrefix(origModel).bare.toLowerCase())
  }

  let hops = 0
  let result = await call(currentReq)
  let lastRes = result.response
  while (!result.buddyLimitUntil && !lastRes.ok && [429, 502, 503].includes(lastRes.status) && parsedBody !== undefined && currentModel !== '') {
    const errPreview = await lastRes.clone().text().catch(() => '')
    // 仅对模型限流（6004 / 14003 / rate_limit / 整池冷却）触发降级，绝不对参数错/鉴权错/余额不足降级
    const isRateOrCool = /6004|14003|rate_limit|cooling|cooldown|no_available_account|全部不可用|限流|冷却/i.test(errPreview)
    if (!isRateOrCool) break

    const nextModel = resolveNextFallbackModel({
      currentModel,
      fallbackMap: fallbackCfg.map,
      visited,
      hops,
      ...(allowedModels !== undefined ? { allowedModels } : {}),
    })
    if (nextModel === undefined) break

    hops += 1
    visited.add(nextModel.toLowerCase())
    visited.add(splitModelPrefix(nextModel).bare.toLowerCase())
    console.log(`[model-fallback] 模型 ${currentModel} 撞限流/冷却，自动降级至 ${nextModel}`)
    currentModel = nextModel
    const nextBody = JSON.stringify({ ...parsedBody, model: nextModel })
    const headers = new Headers(request.headers)
    headers.delete('content-length')
    currentReq = new Request(request.url, {
      method: request.method,
      headers,
      body: nextBody,
      signal: request.signal,
    })
    result = await call(currentReq)
    lastRes = result.response
  }

  if (lastRes.ok && currentModel !== '' && currentModel !== origModel) {
    const headers = new Headers(lastRes.headers)
    headers.set('X-FLR-Fallback-From', origModel)
    headers.set('X-FLR-Served-Model', currentModel)
    return new Response(lastRes.body, { status: lastRes.status, statusText: lastRes.statusText, headers })
  }
  return lastRes
}

async function subkeyModelDenied(
  request: Request,
  env: Env,
  record: ApiKeyRecord | undefined,
  options?: { anthropic?: boolean },
): Promise<Response | undefined> {
  if (record === undefined) return undefined
  const rules = record.limits.models
  if (rules.length === 0) return undefined
  // ⚠️ 同样要**有上限地读**：这里会 clone 一份 body，
  // 若上游限制缺失，同一份 120 MiB 会在内存里驻留两份（安全面专项实测）。
  const probe = request.clone()
  const body = (await readJsonCapped(probe).catch(() => undefined)) as { model?: unknown } | undefined
  const model = typeof body?.model === 'string' ? body.model : ''
  if (model === '') {
    if (options?.anthropic === true) {
      return anthropicErrorJson('model 必填，且必须是字符串', 400, 'invalid_request_error')
    }
    return json(
      { error: { message: 'model 必填，且必须是字符串', type: 'invalid_request_error' } },
      400,
    )
  }
  const unifiedCfg = await readUnifiedModelsConfig(env)
  if (isSubkeyModelAllowedWithUnified(model, rules, unifiedCfg)) return undefined
  if (options?.anthropic === true) {
    return anthropicErrorJson(`该 API Key 不被允许使用模型「${model}」`, 403, 'permission_error')
  }
  return json(
    {
      error: {
        message: `该 API Key 不被允许使用模型「${model}」`,
        type: 'permission_error',
      },
    },
    403,
  )
}

/**
 * 按供应商修正计划名：国际版（workbuddy.ai）只有网页端活跃打卡这一个计划
 *（`daily`/`growth` 全是国内版协议，对它只会白跑一轮失败）。
 */
function planForProvider(account: { provider?: string; realm: string }, requested: PlanName): PlanName {
  return isIntlWorkbuddy(account) ? 'intlDaily' : requested
}

/**
 * 是否国际版 workbuddy.ai 账号。
 *
 * ⚠️ 必须同时看 realm：升级前的老账号状态缺省 `provider: 'workbuddy'`
 *（`pool/state.ts::createAccountState`），它们其实是 cn 分片里的国内版账号。
 */
function isIntlWorkbuddy(account: { provider?: string; realm: string }): boolean {
  return account.provider === WORKBUDDY_INTL.id && account.realm === 'global'
}

/**
 * 把一次运行入队并唤起 alarm。
 *
 * ⚠️ 这里**不等待任务完成** —— 只做入队 + 排 alarm，立刻返回。
 * 实际执行发生在 TaskRunnerDO 的 `alarm()` 里（每次一步）。
 */
async function startRun(
  env: Env,
  input: {
    uid: string
    nickname: string
    realm: string
    accessToken: string
    plan: PlanName
    /** ⚠️ 显式开启才会跑「需要真实对话」的任务（会消耗配额）。 */
    includeRealChat?: boolean
    /** 可选预约触发时间戳（epoch ms，用于国内任务 08:00–10:00 确定性错峰排程）。 */
    scheduledAt?: number
    /** 触发来源（`'cron'` 表示自动定时触发，`'manual'` 表示手动触发）。 */
    triggeredBy?: 'cron' | 'manual'
  },
): Promise<{ ok: boolean; queued: number; note?: string }> {
  const steps: TaskStep[] = planByName(input.plan, {
    ...(input.includeRealChat === undefined ? {} : { includeRealChat: input.includeRealChat }),
  })
  // ⚠️ 不把明文 accessToken 持久化到 DO 存储（凭据只允许加密落库，见 AGENTS §7.1）。
  // TaskRunnerDO 每步在 `context.accessToken === ''` 时会通过 AccountPoolDO.getCredential
  // 惰性取凭据（顺带总能拿到续期后的最新令牌）。
  const context: RunContext = {
    uid: input.uid,
    nickname: input.nickname,
    realm: input.realm,
    accessToken: '',
    ...(input.triggeredBy === undefined ? {} : { triggeredBy: input.triggeredBy }),
  }
  const stub = env.TASK_RUNNER.get(env.TASK_RUNNER.idFromName(input.uid))
  // 预约可晚于当前时间半小时以上，不能据此判定已有运行超时。
  await stub.start(input.uid, steps, context, Date.now(), input.plan, input.scheduledAt)
  return {
    ok: true,
    queued: steps.length,
    note: input.accessToken === '' ? '未提供 accessToken，需要凭据的动作会失败（凭据存储见第 4 步）' : undefined,
  }
}

/**
 * 任务时点表（UTC+8）。
 *
 * ⚠️ **为什么时点在代码里而不是 cron 表达式里**：账户 Free 计划的 cron 配额只有
 * **5 个**，实测已被其他 Worker 占去 4 个，本项目只能用 **1 个**（每小时触发）。
 * 因此用「每小时唤醒 + 按 UTC+8 小时分发」的形态。
 *
 * 时点沿用 Go 侧默认（`scheduler.go`）：签到 9/21、活跃上报 10。
 * 改时点只改这张表，**不需要重新部署 wrangler 配置**。
 */
interface ScheduleJob {
  plan: PlanName
  includeRealChat?: boolean
}

const SCHEDULE_UTC8: Record<number, ScheduleJob> = {
  1: { plan: 'growth', includeRealChat: true }, // 北京时间凌晨 1 点：完整的 Buddy 每日任务（签到 + 活动 + 全部成长任务 + 真实对话 + 自动领奖）
  // 03:00 补偿：只重跑 01:00 失败/未完成的账号（成功后去重会跳过）。
  3: { plan: 'growth', includeRealChat: true },
  9: { plan: 'daily' }, // 签到
  21: { plan: 'daily' }, // 签到（第二趟，09:00 失败时重试）
}

/** 取当前 UTC+8 小时。用固定偏移，不依赖 `Intl`/本机时区（Workers 恒 UTC）。 */
function hourUtc8(now: number): number {
  const CST_OFFSET = 8 * 60 * 60 * 1000
  return new Date(now + CST_OFFSET).getUTCHours()
}

/**
 * Cron 扇出：**只唤起，不执行**。
 *
 * ⚠️ Free 计划 Cron CPU 只有 10ms（AGENTS.md §8.2.1），故这里只做：
 * 判断时点 → 列账号 → 对每个账号调一次 `start()`（入队 + 排 alarm）→ 立即返回。
 * **任何实际的上游请求都发生在 DO 的 alarm 里。**
 */
/**
 * 提前量：凭据距过期**不足**这个时长就主动续期（1 小时）。
 *
 * ⚠️ 取值对齐参考实现（`src/refresh.ts:1-2` 的 `REFRESH_LEAD_MS = 3_600_000`，
 * 注释写明「对齐真实插件的 `36e5`」）。
 *
 * 为什么是 1 小时而不是更短：本服务的续期载体是**每小时一条 cron**。
 * 若提前量 < 1 小时，就可能出现「这次 cron 看过还没到期、下次 cron 时已过期」
 * 的空档 —— 那正是「动不动就掉登录」。取 1 小时可保证**至少被扫到一次**。
 */
const REFRESH_LEAD_MS = 3_600_000

/**
 * **保活间隔**：到期时间未知的凭据，多久没刷新就无条件刷一次（24 小时）。
 *
 * ## 为什么需要它（2026-11-05）
 *
 * `refreshExpiringCredentials` 原来的判据只有「距过期不足 1 小时」。
 * 而**国内版凭据的 `expiresAt` 大量是 0（未知）** ⇒ 判据永远不成立
 * ⇒ 这些账号只能靠「请求撞到 401」才续期，几天不用就掉登录。
 *
 * 社区同类实现（`workbuddy2api-panel` 的 `schedule.keepalive`）普遍有
 * 「每天无条件保活一次」的独立任务，理由相同：**refresh token 自己也会过期**。
 *
 * ⚠️ 取 24 小时而不是更短：cron 每小时跑一次，更短的间隔会让每个整点
 * 都对同一批账号打一次续期（白耗上游配额，也扩大风控暴露面）。
 * ⚠️ 只对**到期时间未知**的生效 —— 有明确时间的仍由 `REFRESH_LEAD_MS` 精确管理。
 */
const KEEPALIVE_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * 扫一遍所有账号，把**快过期**的凭据提前续掉。
 *
 * 这是「动不动就掉登录」的根治手段：把「撞到 401 才续期」变成
 * 「过期前就换好」。
 *
 * ⚠️ **只对有 `refresh` 能力的家动手**（`provider.refresh !== undefined`）——
 * 其余家（zcode 静态凭据、opencode 匿名通道、loomy 无端点）**没有可续期的
 * 东西**，硬试只会是「不实承诺」并白打上游。
 *
 * ⚠️ 逐账号 try：单条失败不影响其他账号（一个坏凭据不该让全场不续期）。
 *
 * ⚠️ `expiresAt` 为 0 表示**未知**（不是「已过期」）—— 那是导入凭据时
 * 上游没给过期时间的情形。
 *
 * 🔴 **2026-11-05 修正**：原来这里写的是「不拿它去续期（无从判断该不该续）」，
 * 结果国内版（`expiresAt` 大量为 0）**永远走不到续期**，只能等 401 兜底 ——
 * 表现就是「几天不用就掉登录」。现在改为：到期时间未知的走
 * `KEEPALIVE_INTERVAL_MS` 的**保活**（距上次写入超过 24h 就刷一次）。
 */
/**
 * 把后台任务（续期 / 余额刷新）的失败写进**面板日志**，而不是只进 console
 * （2026-10-21 审查补，M6 指出）。
 *
 * ## 缺陷
 * 这两处的失败原来只有 `console.error` —— 面板「日志」页**一条都看不到**。
 * 用户的体验是：某账号的登录态悄悄失效、余额悄悄变成 0，
 * 而面板上一切正常，只能靠 `docker logs` 才发现。
 *
 * ## 为什么只记失败
 * 日志是 200 条的环形缓冲。每到整点、每个账号记一条成功，
 * 一小时就能把整个环刷掉 —— 真正要看的失败反而被挤没了。
 */
function logBackgroundFailure(
  pool: DurableObjectStub<AccountPoolDO>,
  input: { uid: string; provider: string; action: string; message: string },
): void {
  void pool
    .appendLog({
      id: Math.random().toString(36).slice(2, 10),
      time: Date.now(),
      type: 'error',
      model: input.action,
      provider: input.provider,
      uid: input.uid,
      status: 500,
      durationMs: 0,
      tokens: { input: 0, output: 0, total: 0 },
      stream: false,
      error: input.message,
    })
    .catch(() => undefined)
}

/** 进程内同站点保活上次执行时刻（Node 长驻进程下防止重复触发打爆同 IP）。 */
const keepaliveSiteLastRunAt = new Map<string, number>()

/** 测试辅助：清空同站点保活门控状态。 */
export function resetKeepaliveTurnStateForTest(): void {
  keepaliveSiteLastRunAt.clear()
}

export interface RefreshExpiringOptions {
  /** 单次批量保活上限（默认 {@link KEEPALIVE_MAX_PER_RUN} = 3）。 */
  maxKeepalivePerRun?: number
  /** 保活逐号错峰等待区间（默认 `[15_000, 25_000]` ms；单测可传固定小值或配合自定义 `sleep`）。 */
  keepaliveStaggerRangeMs?: readonly [number, number]
  /** 临近过期紧急刷新逐号间隔（默认 {@link URGENT_REFRESH_GAP_MS} = 3_000 ms）。 */
  urgentGapMs?: number
  /** 同站点跨轮触发的保活冷却门控（默认 {@link KEEPALIVE_SITE_TURN_GAP_MS} = 5 分钟；传 0 关闭）。 */
  siteTurnGapMs?: number
  /** 自定义等待函数（默认 `setTimeout`，供单测记录间隔且 0ms 快速返回）。 */
  sleep?: (ms: number) => Promise<void>
  /** 自定义随机数 `[0, 1)`（供单测稳定断言错峰抖动）。 */
  random?: () => number
}

export interface RefreshExpiringSummary {
  refreshed: number
  failed: number
  deferred: number
  skippedBackoff: number
  executedUids: string[]
  waitsMs: number[]
}

export async function refreshExpiringCredentials(
  env: Env,
  now: number,
  options: RefreshExpiringOptions = {},
): Promise<RefreshExpiringSummary> {
  const maxKeepalive = Math.max(0, Math.floor(options.maxKeepalivePerRun ?? KEEPALIVE_MAX_PER_RUN))
  const [staggerMin, staggerMax] = options.keepaliveStaggerRangeMs ?? [
    KEEPALIVE_STAGGER_MIN_MS,
    KEEPALIVE_STAGGER_MAX_MS,
  ]
  const urgentGapMs = Math.max(0, options.urgentGapMs ?? URGENT_REFRESH_GAP_MS)
  const siteTurnGapMs = Math.max(0, options.siteTurnGapMs ?? KEEPALIVE_SITE_TURN_GAP_MS)
  const rand = options.random ?? Math.random
  const doSleep =
    options.sleep ??
    (async (ms: number): Promise<void> => {
      if (ms > 0) await new Promise<void>((resolve) => setTimeout(resolve, ms))
    })

  interface RefreshTask {
    pool: DurableObjectStub<AccountPoolDO>
    account: AccountState
    providerId: string
    provider: NonNullable<ReturnType<typeof findProvider>>
    credential: ProviderCredential
    tier: 'urgent' | 'keepalive'
    reason: string
    lastUpdatedAt: number
  }

  const urgentQueue: RefreshTask[] = []
  const keepaliveQueue: RefreshTask[] = []
  let skippedBackoff = 0

  for (const realm of ['cn', 'global']) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, now)
    for (const account of accounts) {
      // ⚠️ 停用的账号不动它 —— 用户明确说不用了，续期是多余的上游请求。
      if (account.disabled) continue
      if (account.needsRelogin === true || account.nonRenewable === true) continue
      if (typeof account.refreshBackoffUntil === 'number' && account.refreshBackoffUntil > now) {
        skippedBackoff += 1
        continue
      }
      const providerId = account.provider ?? DEFAULT_PROVIDER
      const provider = providerId === DEFAULT_PROVIDER ? bindBuddy(env) : findProvider(providerId)
      // ⚠️ 没有 `refresh` 的家直接跳过（见函数注释的说明）。
      if (provider?.refresh === undefined) continue

      let credential: ProviderCredential | undefined
      try {
        credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      } catch {
        continue
      }
      if (credential === undefined) continue
      // 静态 API Key（如 Gemini AIzaSy...）或不含 refreshToken 的静态凭据不支持 OAuth 续期，直接跳过避免整点刷错误日志
      if (
        credential.extras?.['authMode'] === 'api_key' ||
        typeof credential.refreshToken !== 'string' ||
        credential.refreshToken.trim() === ''
      ) {
        continue
      }

      const expiresAt = credential.expiresAt
      const expiryKnown = Number.isFinite(expiresAt) && expiresAt > 0
      let due = false
      let tier: 'urgent' | 'keepalive' = 'urgent'
      let reason = ''
      let lastUpdatedAt = 0

      if (providerId === 'raccoon') {
        // Raccoon 按自身 20% 生命周期提前续期，并在 session_capped === 'true' 时停止无效刷新风暴
        if (credential.extras?.['session_capped'] === 'true') continue
        due = shouldRefreshRaccoonCredential(credential, now)
        tier = expiryKnown && expiresAt - now <= REFRESH_LEAD_MS ? 'urgent' : 'keepalive'
        reason = expiryKnown ? `raccoon 生命周期临近（距过期 ${Math.round((expiresAt - now) / 60_000)} 分钟）` : 'raccoon 到期时间未知'
      } else if (expiryKnown) {
        // 还没到「提前量」窗口 ⇒ 不动它（避免每个整点都白打一次上游）。
        due = expiresAt - now <= REFRESH_LEAD_MS
        tier = 'urgent'
        reason = `距过期 ${Math.round((expiresAt - now) / 60_000)} 分钟`
      } else {
        const last = await pool.credentialUpdatedAt(account.uid).catch(() => undefined)
        lastUpdatedAt = last ?? 0
        // 读不到时间戳 ⇒ 按「很久没刷」处理（宁可多刷一次，也不要让它烂在那里）
        const idle = last === undefined ? Number.POSITIVE_INFINITY : now - last
        due = idle >= KEEPALIVE_INTERVAL_MS
        tier = 'keepalive'
        reason = last === undefined
          ? '到期时间未知且无刷新记录'
          : `到期时间未知，已 ${Math.round(idle / 3_600_000)} 小时未刷新`
      }
      if (!due) continue

      const task: RefreshTask = {
        pool,
        account,
        providerId,
        provider,
        credential,
        tier,
        reason,
        lastUpdatedAt,
      }
      if (tier === 'urgent') urgentQueue.push(task)
      else keepaliveQueue.push(task)
    }
  }

  // 保活队列按「距上次刷新最久优先」排序，避免总刷前几个号导致尾部账号饥饿
  keepaliveQueue.sort((a, b) => a.lastUpdatedAt - b.lastUpdatedAt)

  // 同站点短窗门控（防短时间重复触发整批保活）+ 单次保活上限截断，超出的顺延下轮自然消化
  const selectedKeepalive: RefreshTask[] = []
  let buddyKeepaliveFull = false
  let deferred = 0
  for (const task of keepaliveQueue) {
    if (selectedKeepalive.length >= maxKeepalive || (task.providerId === DEFAULT_PROVIDER && buddyKeepaliveFull)) {
      deferred += 1
      continue
    }
    if (siteTurnGapMs > 0) {
      const lastAt = keepaliveSiteLastRunAt.get(task.providerId)
      if (lastAt !== undefined && now - lastAt < siteTurnGapMs) {
        deferred += 1
        continue
      }
    }
    // 保守模式每轮只处理最久没有续期的一个国内版账号，临期凭据仍走紧急队列。
    if (task.providerId === DEFAULT_PROVIDER) buddyKeepaliveFull = await task.pool.buddyConservativeMode?.() === true
    selectedKeepalive.push(task)
  }

  // 严格逐号串行执行：先临近过期紧急续期，再保活错峰续期（绝不 Promise.all 并发撞同 IP）
  const runList: RefreshTask[] = [...urgentQueue, ...selectedKeepalive]
  const summary: RefreshExpiringSummary = {
    refreshed: 0,
    failed: 0,
    deferred,
    skippedBackoff,
    executedUids: [],
    waitsMs: [],
  }

  const touchedKeepaliveSites = new Set<string>()
  const circuitOpenByShardProvider = new Map<string, boolean>()

  for (let i = 0; i < runList.length; i += 1) {
    const task = runList[i]!
    const { pool, account, providerId, provider, credential, reason } = task
    const circuitKey = `${account.realm || 'cn'}|${providerId || DEFAULT_PROVIDER}`
    let isCircuitOpen = circuitOpenByShardProvider.get(circuitKey)
    if (isCircuitOpen === undefined) {
      const probe = pool as {
        sessionDeadCircuitStatus?: (p: string, n: number) => Promise<{ active: boolean }>
      }
      isCircuitOpen =
        typeof probe.sessionDeadCircuitStatus === 'function'
          ? await probe.sessionDeadCircuitStatus(providerId || DEFAULT_PROVIDER, Date.now()).then((s) => s?.active === true).catch(() => false)
          : false
      circuitOpenByShardProvider.set(circuitKey, isCircuitOpen)
    }
    if (isCircuitOpen) {
      summary.skippedBackoff += 1
      continue
    }

    if (summary.executedUids.length > 0) {
      const waitMs =
        task.tier === 'keepalive'
          ? Math.max(
              0,
              Math.round(staggerMin + Math.max(0, staggerMax - staggerMin) * Math.min(1, Math.max(0, rand()))),
            )
          : urgentGapMs
      if (waitMs > 0) {
        summary.waitsMs.push(waitMs)
        await doSleep(waitMs)
        if (providerId === DEFAULT_PROVIDER && await pool.buddyPausedUntil?.()) {
          circuitOpenByShardProvider.set(circuitKey, true)
          summary.skippedBackoff += 1
          continue
        }
      }
    }

    summary.executedUids.push(account.uid)
    if (task.tier === 'keepalive') touchedKeepaliveSites.add(providerId)

    try {
      const fresh = await refreshWithSingleflight(provider, account.uid, credential, AbortSignal.timeout(30_000), account.realm)
      await pool.putCredential(account.uid, fresh, Date.now())
      summary.refreshed += 1
      console.log(
        `[cron] ${providerId} ${account.uid} 主动续期成功（${task.tier} / ${reason}）`,
      )
    } catch (error) {
      summary.failed += 1
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[cron] ${providerId} ${account.uid} 主动续期失败：`, message)
      if (providerId === 'codearts' && isCodeArtsNeedsReloginError(error)) {
        await pool.markNeedsRelogin(account.uid, message, now, { nonRenewable: true }).catch(() => false)
      } else if (isRefreshRevokedError(error)) {
        const circuitRes = await recordRevokedCredential(pool, providerId, account.uid, error, credential)
        if (circuitRes?.active) {
          circuitOpenByShardProvider.set(circuitKey, true)
        }
      } else if ((providerId === DEFAULT_PROVIDER || providerId === 'workbuddy') && isRefreshUnsureError(error)) {
        await pool
          .noteRefreshTransientFailure?.(account.uid, Date.now(), { kind: 'unsure_refresh', reason: message, version: buddyRefreshVersion(error) })
          ?.catch(() => undefined)
      }
      // 🔴 同时写进面板日志（否则用户只能去 `docker logs` 里找）。
      logBackgroundFailure(pool, {
        uid: account.uid,
        provider: providerId,
        action: 'cron:refresh',
        message: `主动续期失败：${message}`,
      })
    }
  }

  const finishedAt = Date.now()
  for (const site of touchedKeepaliveSites) {
    keepaliveSiteLastRunAt.set(site, Math.max(now, finishedAt))
  }
  if (deferred > 0) {
    console.log(
      `[cron] 保活续期错峰限流：本轮执行 ${selectedKeepalive.length} 个，顺延 ${deferred} 个至下轮（上限 ${maxKeepalive}）`,
    )
  }
  return summary
}

/**
 * 刷新所有账号的**余额快照**（`credits` / `creditsExpiring` / `creditsEarliestExpiry`）。
 *
 * ## 🔴 为什么必须做（2026-10-20 实测确证）
 *
 * 这三个字段此前**只在 `revive()` 里写入**，正常流程无刷新入口 ⇒ 恒为 0。
 * 实测：面板显示两个账号 `credits=0`，而直连上游
 * `v2/billing/meter/get-user-resource` 拿到的是 **2870 / 3514**（充足）。
 *
 * 后果（不是显示问题，是行为错）：
 *   1. **永久积分锁失效** —— 判据是 `credits > 0`，恒 0 就永不命中，
 *      本该拦下的「只剩永久额度」账号照样被选中、照样烧不可撤回的积分；
 *   2. `expiry` 策略（默认）按 `creditsExpiring` 排序 ⇒ 键全等 ⇒ 退化成 uid 轮转；
 *   3. `random` 策略的加权退化成等权。
 *
 * ## 设计取舍
 *
 * - **逐个 try**：一个账号查余额失败不能中断整轮（与续期扫描同口径）。
 * - **失败不写 0**：查不到就保持原值。把「查不到」写成「没钱了」是**有害**的
 *   —— 会让永久积分锁误锁、也会让面板显示假的 0。
 * - **跳过不支持的家**：`provider.balance === undefined` 直接跳过
 *   （opencode 无余额端点）。
 * - **停用账号也刷新**：用户可能只是临时停用，余额仍需准确（且不消耗请求配额
 *   —— 这是只读端点）。但为省上游调用，**优先只刷启用中的**。
 */
export interface WarmBalanceCandidate {
  pool: DurableObjectStub<AccountPoolDO>
  account: AccountState
  providerId: string
  provider: NonNullable<ReturnType<typeof findProvider>>
  credential: ProviderCredential
}

/**
 * 检查单个账号是否满足后台余额预热条件（纯本地存储读取，零网络调用）。
 */
export async function checkWarmBalanceEligibility(
  env: Env,
  pool: DurableObjectStub<AccountPoolDO>,
  account: AccountState,
): Promise<WarmBalanceCandidate | undefined> {
  if (account.disabled || account.needsRelogin === true) return undefined
  const providerId = account.provider ?? DEFAULT_PROVIDER
  if (providerId === 'buddy' && await pool.buddyPausedUntil?.()) return undefined
  const template = findProvider(providerId)
  const provider = providerId === DEFAULT_PROVIDER ? bindBuddy(env, { forRetry: true }) : template
  if (provider === undefined || provider.balance === undefined) return undefined

  let credential: ProviderCredential | undefined
  try {
    credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
  } catch {
    return undefined
  }
  if (credential === undefined) return undefined
  if (credential.extras?.['authMode'] === 'api_key') return undefined
  return { pool, account, providerId, provider, credential }
}

async function refreshAccountBalances(env: Env, now: number): Promise<void> {
  let refreshed = 0
  let failed = 0
  let skipped = 0
  // 正常健康账号的整点余额刷新降频门槛：距上次采样不足 2 小时且非 hard 冷却时跳过，
  // 避免多账号每小时整点机械齐刷暴露脚本指纹；hard 冷却号仍每小时探测以尽快解冻。
  const HEALTHY_REFRESH_MIN_GAP_MS = 2 * 60 * 60 * 1000
  // 单轮软时间预算（4 分钟），防止账号过多时整点刷新无限拖尾。
  const SOFT_BUDGET_MS = 4 * 60 * 1000
  const startedAt = Date.now()

  const byProvider = new Map<string, WarmBalanceCandidate[]>()
  for (const realm of ['cn', 'global']) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, now)
    for (const account of accounts) {
      if (account.disabled || account.needsRelogin === true || account.nonRenewable === true) {
        skipped += 1
        continue
      }
      const isHardCooling = account.coolKind === 'hard' && account.until > now
      const lastSampleAt = account.samples.length > 0 ? (account.samples[account.samples.length - 1]?.at ?? 0) : 0
      if (!isHardCooling && lastSampleAt > 0 && now - lastSampleAt < HEALTHY_REFRESH_MIN_GAP_MS) {
        skipped += 1
        continue
      }
      const providerId = account.provider ?? DEFAULT_PROVIDER
      const template = findProvider(providerId)
      const provider = providerId === DEFAULT_PROVIDER ? bindBuddy(env, { forRetry: true }) : template
      if (provider?.balance === undefined) {
        skipped += 1
        continue
      }

      let credential: ProviderCredential | undefined
      try {
        credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      } catch {
        skipped += 1
        continue
      }
      if (credential === undefined || credential.extras?.['authMode'] === 'api_key') {
        skipped += 1
        continue
      }

      let list = byProvider.get(providerId)
      if (list === undefined) {
        list = []
        byProvider.set(providerId, list)
      }
      list.push({ pool, account, providerId, provider, credential })
    }
  }

  // 按 provider 分组做最多 3 路跨供应商并发；同供应商内部严格串行以防同源风控。
  const queues = [...byProvider.values()]
  let nextIdx = 0
  const workerCount = Math.min(3, queues.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < queues.length) {
        const list = queues[nextIdx++]!
        const first = list[0]
        if (list.length > 1 && first?.providerId === DEFAULT_PROVIDER && await first.pool.buddyConservativeMode?.()) {
          // 优先补最久未采样的余额。其他账号留待下轮，避免启动一批无需等待的后台请求。
          const sampledAt = (c: WarmBalanceCandidate) => c.account.samples.at(-1)?.at ?? 0
          list.sort((a, b) => sampledAt(a) - sampledAt(b))
          skipped += list.length - 1
          list.length = 1
        }
        for (const candidate of list) {
          if (Date.now() - startedAt >= SOFT_BUDGET_MS ||
              (candidate.providerId === 'buddy' && await candidate.pool.buddyPausedUntil?.())) {
            skipped += 1
            continue
          }
          const outcome = await executeAccountBalanceRefresh(candidate, now, { logTag: 'cron' })
          if (outcome.ok) refreshed += 1
          else failed += 1
        }
      }
    }),
  )

  if (refreshed + failed + skipped > 0) {
    console.log(`[cron] 余额刷新完成：成功 ${refreshed} / 失败 ${failed} / 跳过 ${skipped}`)
  }
}

/**
 * 执行单个已就绪账号的余额刷新（含 401/403 自动续期重试、`updateBalance` 与 `clearHardIfRecovered`）。
 * 供整点 `scheduled()`（`refreshAccountBalances`）与 Node 启动后 `warm_sweep` 共用同一份判据。
 */
export async function executeAccountBalanceRefresh(
  candidate: WarmBalanceCandidate,
  now: number,
  options: { signal?: AbortSignal; logTag?: 'cron' | 'warm' } = {},
): Promise<{ ok: true; credits: number } | { ok: false; error: string }> {
  const { pool, account, providerId, provider } = candidate
  let { credential } = candidate
  const tag = options.logTag ?? 'cron'
  if (provider.balance === undefined) {
    return { ok: false, error: '该供应商无余额端点' }
  }
  const makeSignal = (ms: number): AbortSignal => {
    const t = AbortSignal.timeout(ms)
    return options.signal !== undefined && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([options.signal, t])
      : t
  }

  let balanceRetryStartedAt: number | undefined
  const isWbFamily = providerId === DEFAULT_PROVIDER || providerId === 'workbuddy'
  try {
    let b: Awaited<ReturnType<typeof provider.balance>>
    const beforeBalExtras = snapshotCredentialExtras(credential)
    try {
      try {
        b = await provider.balance(credential, makeSignal(20_000))
      } finally {
        if (snapshotCredentialExtras(credential) !== beforeBalExtras) {
          await syncCredentialExtras(pool, account.uid, credential, Date.now())
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      const isAuth =
        providerId === 'codearts'
          ? isCodeArtsAuthFailure(0, message)
          : /auth_error|unauthor|forbidden|invalid.?token|token.?expir|expired|200003|200009|登录态已失效|凭证已失效|APIG\.0602|APIG\.0301|\b401\b|\b403\b/i.test(
              message,
            )
      if (providerId === DEFAULT_PROVIDER && confirmedBuddyFailure(error)) throw error
      if (!isAuth || provider.refresh === undefined) throw error
      if (isWbFamily && typeof account.refreshBackoffUntil === 'number' && account.refreshBackoffUntil > now) {
        throw error
      }
      console.warn(`[${tag}] ${providerId} ${account.uid} 余额刷新撞鉴权错误，尝试续期：${message}`)
      const fresh = await refreshWithSingleflight(
        provider,
        account.uid,
        credential,
        options.signal === undefined ? AbortSignal.timeout(30_000) : makeSignal(30_000),
        account.realm,
      )
      await pool.putCredential(account.uid, fresh, now)
      console.log(`[${tag}] ${providerId} ${account.uid} 续期成功，重试余额查询`)
      credential = fresh
      const beforeFreshExtras = snapshotCredentialExtras(fresh)
      try {
        balanceRetryStartedAt = Date.now()
        b = await provider.balance(fresh, makeSignal(20_000))
      } finally {
        if (snapshotCredentialExtras(fresh) !== beforeFreshExtras) {
          await syncCredentialExtras(pool, account.uid, fresh, Date.now())
        }
      }
    }

    if (balanceRetryStartedAt !== undefined && providerId === DEFAULT_PROVIDER) {
      const version = await buddyRequestVersion(pool, providerId, account.uid, credential)
      if (version === null) return { ok: false, error: '账号已更新，已忽略旧版本的余额响应。' }
      await pool.noteBuddyRefreshSuccess?.(account.uid, Date.now(), version, balanceRetryStartedAt)
    }
    await pool.noteAuthSuccess(account.uid).catch(() => undefined)
    const paid = extractPaidStatusFromSummary(b) ?? extractPaidStatusFromSummary(credential)
    await pool.updateBalance(account.uid, now, {
      credits: b.total,
      expiring: b.expiring,
      earliestExpiry: b.earliestExpiry,
      packages: b.packages,
      unit: b.unit,
      ...(typeof paid === 'boolean' ? { isPaid: paid } : {}),
    })
    await pool.clearHardIfRecovered(account.uid, b.total, now).catch((error: unknown) => {
      console.warn(
        `[${tag}] ${providerId} ${account.uid} 解冻 hard 冷却失败：`,
        error instanceof Error ? error.message : String(error),
      )
    })
    return { ok: true, credits: b.total }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (options.signal?.aborted) {
      return { ok: false, error: message }
    }
    console.warn(`[${tag}] ${providerId} ${account.uid} 余额刷新失败（保持原值）：`, message)

    if (providerId === 'codearts' && isCodeArtsNeedsReloginError(error)) {
      await pool.markNeedsRelogin(account.uid, message, now, { nonRenewable: true }).catch(() => false)
    } else if (isRefreshRevokedError(error)) {
      await recordRevokedCredential(pool, providerId, account.uid, error, credential)
    } else if (isWbFamily && isRefreshUnsureError(error)) {
      // WorkBuddy 非吊销 12153/瞬时拒收：走 1/2/4/8/16 分钟指数退避，连续多次才标待重登
      await pool
        .noteRefreshTransientFailure?.(account.uid, now, {
          kind: 'unsure_refresh', reason: message,
          version: buddyRefreshVersion(error) ?? await buddyRequestVersion(pool, providerId, account.uid, credential),
        })
        ?.catch(() => undefined)
    } else {
      const isAuth =
        providerId === 'codearts'
          ? isCodeArtsAuthFailure(0, message)
          : /auth_error|unauthor|forbidden|invalid.?token|token.?expir|expired|200003|200009|登录态已失效|凭证已失效|APIG\.0602|APIG\.0301|\b401\b|\b403\b/i.test(
              message,
            )
      if (isAuth && provider.refresh !== undefined) {
        if (isWbFamily && balanceRetryStartedAt !== undefined) {
          // 刚续期成功后紧接着的余额查询偶发 401（对齐 Magpie 0.2.90）：走 1/2/4/8/16 分钟退避，不立即停用
          await pool
            .noteRefreshTransientFailure?.(account.uid, now, {
              kind: 'post_refresh_401', reason: message, version: await buddyRequestVersion(pool, providerId, account.uid, credential),
            })
            ?.catch(() => undefined)
        } else {
          const verdict = await pool
            .noteAuthFailure(account.uid, now, `${providerId} 鉴权失败（续期后仍失败）`)
            .catch(() => undefined)
          if (verdict?.disabled === true) {
            console.warn(
              `[${tag}] ${providerId} ${account.uid} 连续 ${verdict.streak} 次鉴权失败，已自动停用（需重新登录）`,
            )
            logBackgroundFailure(pool, {
              uid: account.uid,
              provider: providerId,
              action: `${tag}:auth`,
              message: `连续 ${verdict.streak} 次鉴权失败（续期也无法恢复），已自动停用，请到面板重新登录`,
            })
          }
        }
      }
    }

    logBackgroundFailure(pool, {
      uid: account.uid,
      provider: providerId,
      action: `${tag}:balance`,
      message: `余额刷新失败（保持原值）：${message}`,
    })
    return { ok: false, error: message }
  }
}

async function scheduled(event: ScheduledController, env: Env): Promise<void> {
  const now = Date.now()

  // 面板「路由与调度」里的开关。读失败按默认处理，绝不因此整轮跳过。
  let routing = { autoTaskCron: true, autoRefreshCredential: true, cnTaskJitter: false }
  try {
    const cfg = await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn')).getRoutingConfig()
    routing = {
      autoTaskCron: cfg.autoTaskCron !== false,
      autoRefreshCredential: cfg.autoRefreshCredential !== false,
      cnTaskJitter: cfg.cnTaskJitter === true,
    }
  } catch (error) {
    console.error('[cron] 读路由配置失败，按默认处理：', error instanceof Error ? error.message : String(error))
  }

  // ⚠️ **主动续期扫一遍（每个整点都做，与是否有任务时点无关）。**
  //
  // ## 🔴 为什么必须主动续期（用户报「其它账号的稳定性能不能提升一下，
  //    动不动就掉登录」）
  //
  // 在此之前，本项目的续期**只有一条路径**：网关收到 401/403 时**才**续期。
  // 那意味着**每一次凭据过期，都必然先失败一批请求** —— 用户看到的就是
  // 「动不动就掉登录」，而且掉的时候是**硬失败**（要等客户端重试才恢复）。
  //
  // ⚠️ 参考实现为此专门有 `refresh-scheduler.ts`，并在 `refresh.ts:1` 写明：
  // > 在凭据过期前**提前 1 小时**触发刷新（对齐真实插件的 `36e5`）。
  //
  // 本服务的 cron 恰好是**每小时一条**，天然就是这个「提前量」的载体 ——
  // 故在这里扫一遍：**快过期的就提前换掉**，让 401 不再发生。
  //
  // ⚠️ 扫到失败**不抛**：一条 cron 不能因为某个账号续期失败就整体不跑
  //（那会让任务分发也一起停掉）。逐账号 try，如实记日志。
  if (!routing.autoRefreshCredential) {
    console.log('[cron] 「凭据主动刷新」已在面板关闭，跳过续期扫描')
  } else {
    try {
      await refreshExpiringCredentials(env, now)
    } catch (error) {
      console.error('[cron] 主动续期整体失败：', error instanceof Error ? error.message : String(error))
    }
  }

  // ⚠️ **余额快照也必须每个整点刷**（与续期同理，不能只在被调用时才更新）。
  //
  // 这两件事**必须都做**：续期管「凭据还能不能用」，余额管「还有多少额度」。
  // 后者是永久积分锁与 `expiry` 策略的判据来源 —— 不刷新它们就等于
  // 这两个功能从未生效（见 `refreshAccountBalances` 的注释）。
  //
  // ⚠️ 放在续期**之后**、`plan === undefined` 的 return **之前**：
  // 这样即使某个整点没有任务，余额也保持新鲜。
  try {
    await refreshAccountBalances(env, now)
  } catch (error) {
    console.error('[cron] 余额刷新整体失败：', error instanceof Error ? error.message : String(error))
  }

  // 🔴 **会话表清理**（2026-10-21 审查补，M6 指出两个 pruner 零调用者）。
  // `sessions` / `login_sessions` 都是「登录时插一行、过期也不删」——
  // 没有这一步，表只增不减，长期运行后查询变慢、库文件膨胀。
  // 放在每个整点（与续期/余额同频）：一次全表 DELETE，开销可忽略。
  try {
    const pruned =
      await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn')).pruneStaleSessions(now)
      + await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global')).pruneStaleSessions(now)
    if (pruned > 0) console.log(`[cron] 清理过期会话 ${pruned} 条`)
  } catch (error) {
    console.error('[cron] 会话清理失败：', error instanceof Error ? error.message : String(error))
  }

  const hour = hourUtc8(now)
  const fixedJob = SCHEDULE_UTC8[hour]
  const isGrowthHour = fixedJob?.plan === 'growth'
  const cnDailyDue = !isGrowthHour && isCnDailyScheduleHour(hour, routing.cnTaskJitter)
  const intlDailyDue = !isGrowthHour && isIntlDailyScheduleHour(hour)
  const plan: PlanName | undefined = isGrowthHour
    ? fixedJob.plan
    : cnDailyDue
      ? 'daily'
      : intlDailyDue
        ? 'intlDaily'
        : undefined
  const activeJob: ScheduleJob | undefined = isGrowthHour
    ? fixedJob
    : cnDailyDue
      ? { plan: 'daily' }
      : undefined

  // 非任务时点：**续期已经做过了**，这里再返回。
  // ⚠️ 注意：续期在 return **之前** —— 这正是「非任务时点也保持登录态」的关键。
  if (plan === undefined) {
    console.log(`[cron] ${event.cron} UTC+8 ${hour} 时点无任务，已做完续期扫描`)
    return
  }
  if (!routing.autoTaskCron) {
    console.log(`[cron] ${event.cron} UTC+8 ${hour} 时点有任务（${plan}），但「自动每日任务」已在面板关闭，跳过`)
    return
  }

  if (activeJob !== undefined) {
    const realm = 'cn'
    const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await stub.listAccounts(realm, now)

    console.log(
      `[cron] ${event.cron} UTC+8 ${hour} 时点 → plan=${activeJob.plan}`
        + ` includeRealChat=${activeJob.includeRealChat ?? false}`
        + ` cnTaskJitter=${routing.cnTaskJitter}，扫描 ${accounts.length} 个国内池账号`,
    )

    for (const account of accounts) {
      if (account.disabled || account.needsRelogin === true) continue
      const isBuddy = (account.provider ?? DEFAULT_PROVIDER) === DEFAULT_PROVIDER
      // 非 Buddy 账号（商汤 / Qoder / CodeArts / Loomy / Meoo 等）改由下方
      // `runScheduledProviderCheckins` 调用各自原生的 `provider.checkin()`，
      // 绝不误送进只认 WorkBuddy 腾讯接口的 TaskRunnerDO。
      if (!isBuddy) continue
      const planToRun = activeJob.plan
      const includeRealChat = activeJob.includeRealChat ?? false

      // 国内每日签到任务支持 08:00–10:00 确定性随机错峰排程（`jitter.ts`）；01:00/03:00 growth 保持整点执行
      let delayMs = 0
      if (!isGrowthHour) {
        const decision = decideCnTaskDispatch({
          uid: account.uid,
          now,
          hourUtc8: hour,
          cnTaskJitter: routing.cnTaskJitter,
        })
        if (!decision.shouldRun) continue
        delayMs = decision.delayMs
      }

      try {
        let alreadyDoneToday = false
        try {
          const status = await env.TASK_RUNNER.get(env.TASK_RUNNER.idFromName(account.uid)).status(account.uid)
          alreadyDoneToday = shouldSkipScheduledRun({ status, plan: planToRun, now })
        } catch (error) {
          console.warn(
            `[cron] 读 ${account.uid} 的运行状态失败，改为直接入队（去重让位于不漏跑）：`,
            error instanceof Error ? error.message : String(error),
          )
        }
        if (alreadyDoneToday) {
          console.log(`[cron] 账号 ${account.uid} 今天已跑完 ${planToRun}，跳过（防重复烧配额）`)
          continue
        }
        await startRun(env, {
          uid: account.uid,
          nickname: account.nickname,
          realm: account.realm,
          accessToken: '',
          plan: planToRun,
          includeRealChat,
          scheduledAt: now + delayMs,
          triggeredBy: 'cron',
        })
      } catch (error) {
        // 单个账号失败不影响其他账号；如实记录原因（不静默）
        console.error(`[cron] 账号 ${account.uid} 入队失败：`, error instanceof Error ? error.message : String(error))
      }
    }

    // 所有支持签到的非 Buddy 渠道（商汤 Raccoon、Qoder、CodeArts、Loomy、Meoo 等）
    // 默认每日自动签到（按 UTC+8 同日去重，401 自动续期重签，签后顺手回写余额快照）。
    try {
      await runScheduledProviderCheckins(env, now, accounts, stub)
    } catch (error) {
      console.error('[cron] 多供应商每日自动签到整体失败：', error instanceof Error ? error.message : String(error))
    }
  }

  // 国际版（workbuddy.ai）每日活跃打卡 + 签到：只在国际签到时点（9/21）跑，当天已成功的跳过。
  // 两个时点 = 一次重试机会；按北京时间日去重，无论上游按哪个时区换日都每天至多一次。
  if (intlDailyDue) {
    try {
      await fanOutIntlDailyChat(env, now)
    } catch (error) {
      console.error('[cron] 国际版活跃打卡扇出失败：', error instanceof Error ? error.message : String(error))
    }
    try {
      const globalStub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
      const globalAccounts = await globalStub.listAccounts('global', now)
      await runScheduledProviderCheckins(env, now, globalAccounts, globalStub)
    } catch (error) {
      console.error('[cron] 国际版签到失败：', error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * 为所有声明支持签到（`capabilities.checkin === true`）的非 Buddy 供应商执行默认每日自动签到
 *（包括商汤 Raccoon、Qoder、CodeArts、Loomy、Meoo、DoubaoWork 等）。
 *
 * - 按北京时间自然日 `cstDay(now)` 去重：当日已成功签到过直接跳过；
 * - 遇到 401 且供应商支持 `refresh` 且凭据含 `refreshToken` 时，自动续期写回后再重签一次；
 * - 签到成功后记录 `noteCheckinDone` / `noteSuccess`，并顺手拉一次 `provider.balance()` 回写积分快照。
 */
export async function runScheduledProviderCheckins(
  env: Env,
  now: number,
  accounts: readonly AccountState[],
  pool: DurableObjectStub<AccountPoolDO>,
): Promise<{ checked: number; skipped: number; failed: number }> {
  const today = cstDay(now)
  const SOFT_BUDGET_MS = 4 * 60 * 1000
  const startedAt = Date.now()
  let checked = 0
  let skipped = 0
  let failed = 0

  const byProvider = new Map<string, Array<{ account: AccountState; provider: Provider }>>()
  for (const account of accounts) {
    if (account.disabled || account.needsRelogin === true) continue
    const providerId = account.provider ?? DEFAULT_PROVIDER
    if (providerId === DEFAULT_PROVIDER) continue

    const provider = findProvider(providerId)
    if (provider === undefined || !provider.capabilities.checkin || provider.checkin === undefined) {
      continue
    }
    if (account.lastCheckinDay === today || account.lastManualCheckinDay === today) {
      skipped += 1
      continue
    }
    // 签到风控安全拦截当日熔断（plugins#2845）：锁定至北京时间次日 00:00，
    // 避免定时任务每小时重复撞枪口（手动 `/admin/checkin/all` 仍允许显式重试）。
    if (typeof account.checkinBlockedUntil === 'number' && account.checkinBlockedUntil > now) {
      skipped += 1
      continue
    }
    let list = byProvider.get(providerId)
    if (list === undefined) {
      list = []
      byProvider.set(providerId, list)
    }
    list.push({ account, provider })
  }

  // 按 provider 分组做最多 3 路跨供应商并发；同供应商内部严格串行以防风控。
  const queues = [...byProvider.values()]
  let nextIdx = 0
  const workerCount = Math.min(3, queues.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < queues.length) {
        const list = queues[nextIdx++]!
        if (list.length === 0) continue
        const queueProviderId = list[0]!.account.provider ?? DEFAULT_PROVIDER
        const circuitProbe = pool as {
          sessionDeadCircuitStatus?: (p: string, n: number) => Promise<{ active: boolean }>
        }
        if (typeof circuitProbe.sessionDeadCircuitStatus === 'function') {
          const circuit = await circuitProbe
            .sessionDeadCircuitStatus(queueProviderId, Date.now())
            .catch(() => undefined)
          if (circuit?.active) {
            skipped += list.length
            continue
          }
        }
        let queueCircuitTripped = false
        for (const { account, provider } of list) {
          if (queueCircuitTripped || Date.now() - startedAt >= SOFT_BUDGET_MS) {
            skipped += 1
            continue
          }
          const providerId = account.provider ?? DEFAULT_PROVIDER
          let credential: ProviderCredential | undefined
          try {
            credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
          } catch (error) {
            // 单个坏凭据（换密钥/密文损坏）不能中断整批签到
            failed += 1
            console.warn(
              `[cron:checkin:${providerId}] ${account.uid} 读取凭据失败：`,
              error instanceof Error ? error.message : String(error),
            )
            continue
          }
          if (credential === undefined) continue

          try {
            let beforeCheckinExtras = snapshotCredentialExtras(credential)
            let checkinVersion: string | null | undefined = await checkinCredentialVersion(pool, providerId, account.uid, credential)
            const checkinStartedAt = Date.now()
            let result: Awaited<ReturnType<NonNullable<Provider['checkin']>>>
            try {
              result = await provider.checkin!(credential, AbortSignal.timeout(30_000))
            } catch (err) {
              if (isCheckinAuthFailure(err) && provider.refresh !== undefined && credential.refreshToken !== '') {
                try {
                  checkinVersion = null
                  const fresh = await refreshWithSingleflight(provider, account.uid, credential, AbortSignal.timeout(20_000), account.realm)
                  await pool.putCredential(account.uid, fresh, Date.now())
                  credential = fresh
                  beforeCheckinExtras = snapshotCredentialExtras(fresh)
                  checkinVersion = await checkinCredentialVersion(pool, providerId, account.uid, fresh)
                } catch (refreshErr) {
                  const msg = refreshErr instanceof Error ? refreshErr.message : String(refreshErr)
                  if (shouldMarkNeedsReloginForRefresh(providerId, refreshErr)) {
                    if (isRefreshRevokedError(refreshErr)) {
                      const circuitRes = await recordRevokedCredential(pool, providerId, account.uid, refreshErr, credential)
                      if (circuitRes?.active) queueCircuitTripped = true
                    } else {
                      await pool.markNeedsRelogin(account.uid, msg, Date.now(), { nonRenewable: true })
                    }
                  } else if ((providerId === DEFAULT_PROVIDER || providerId === 'workbuddy') && isRefreshUnsureError(refreshErr)) {
                    await pool.noteRefreshTransientFailure?.(account.uid, Date.now(), { kind: 'unsure_refresh', reason: msg, version: buddyRefreshVersion(refreshErr) })?.catch(() => undefined)
                  }
                  throw refreshErr
                }
                result = await provider.checkin!(credential, AbortSignal.timeout(30_000))
              } else {
                throw err
              }
            } finally {
              if (checkinVersion !== null && snapshotCredentialExtras(credential) !== beforeCheckinExtras) {
                await syncCredentialExtras(pool, account.uid, credential, Date.now(), checkinVersion)
              }
            }

            if (result.requiresManual === true && !result.alreadyDone) {
              // 只读状态查询 / 需人工处理：未实际领取，不记签到日，但单独记录 lastManualCheckinDay 防止重复刷屏。
              await pool.noteManualCheckinNotified?.(account.uid, now)?.catch(() => {})
              if (result.gained > 0 && provider.capabilities.balance && provider.balance !== undefined) {
                try {
                  const bal = await provider.balance(credential, AbortSignal.timeout(15_000))
                  await pool.updateBalance(account.uid, Date.now(), {
                    credits: bal.total,
                    expiring: bal.expiring,
                    earliestExpiry: bal.earliestExpiry,
                    packages: bal.packages,
                    unit: bal.unit,
                  })
                  await pool.clearHardIfRecovered(account.uid, bal.total, Date.now()).catch(() => {})
                } catch {
                  // 余额刷新失败不影响已完成的手动签到提示
                }
              }
              skipped += 1
              console.log(
                `[cron:checkin:${providerId}] ${account.uid} 需人工处理（未记签到日）：`
                  + ` gained=${result.gained} detail=${result.detail}`,
              )
              continue
            }

            if (result.alreadyDone || result.gained >= 0) {
              const at = Date.now()
              await pool.noteCheckinDone(account.uid, at).catch(() => {})
              await pool.noteSuccess(account.uid, at, undefined, undefined, undefined, true, checkinStartedAt).catch(() => {})
              checked += 1
              console.log(
                `[cron:checkin:${providerId}] ${account.uid} 签到完成`
                  + ` gained=${result.gained} alreadyDone=${result.alreadyDone} detail=${result.detail}`,
              )
              // 签到后顺手刷新余额并落入 SQLite 积分快照账本（失败不影响签到结果）
              if (provider.capabilities.balance && provider.balance !== undefined) {
                const beforeExtras = snapshotCredentialExtras(credential)
                try {
                  const bal = await provider.balance(credential, AbortSignal.timeout(15_000))
                  await pool.updateBalance(account.uid, at, {
                    credits: bal.total,
                    expiring: bal.expiring,
                    earliestExpiry: bal.earliestExpiry,
                    packages: bal.packages,
                    unit: bal.unit,
                  })
                  await pool.clearHardIfRecovered(account.uid, bal.total, at).catch(() => {})
                } catch {
                  // 余额刷新失败不回滚已完成的签到记录
                } finally {
                  if (snapshotCredentialExtras(credential) !== beforeExtras) {
                    await syncCredentialExtras(pool, account.uid, credential, Date.now())
                  }
                }
              }
            }
          } catch (error) {
            failed += 1
            const errMsg = error instanceof Error ? error.message : String(error)
            if (isCheckinSecurityBlockedError(error)) {
              const until = await pool.noteCheckinSecurityBlocked?.(account.uid, now, errMsg)?.catch(() => 0)
              console.warn(
                `[cron:checkin:${providerId}] ${account.uid} 签到触发风控安全拦截，已锁定自动签到至 ${until ? new Date(until).toISOString() : '次日 00:00 (UTC+8)'}：${errMsg}`,
              )
            } else {
              console.warn(`[cron:checkin:${providerId}] ${account.uid} 自动签到失败：`, errMsg)
            }
          }
        }
      }
    }),
  )
  return { checked, skipped, failed }
}

/** 给 global 分片里今天还没打卡的 workbuddy 账号入队 `intlDaily`。 */
async function fanOutIntlDailyChat(env: Env, now: number): Promise<number> {
  const realm = 'global'
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  const accounts = await pool.listAccounts(realm, now)
  const today = cstDay(now)
  let queued = 0
  for (const account of accounts) {
    if (account.disabled || account.needsRelogin === true || !isIntlWorkbuddy(account)) continue
    if (account.lastIntlChatDay === today) continue
    try {
      await startRun(env, {
        uid: account.uid, nickname: account.nickname, realm: account.realm, accessToken: '', plan: 'intlDaily',
      })
      queued += 1
    } catch (error) {
      console.error(`[cron] 国际版账号 ${account.uid} 打卡入队失败：`, error instanceof Error ? error.message : String(error))
    }
  }
  if (queued > 0) console.log(`[cron] 国际版活跃打卡：入队 ${queued} 个账号`)
  return queued
}

export default {
  fetch: handle,
  scheduled,
}

// 未被使用的导出保留给后续步骤（第 6 步的网关需要），避免 tree-shaking 误删注释里的说明。
export { annotateModelEntry, cliChatHeaders, resolveUpstream }
