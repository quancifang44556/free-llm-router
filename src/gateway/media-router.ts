/**
 * 媒体 / 联网检索 / 视频 / 混元 3D 的统一智能路由、多账号容灾、任务归属绑定与幂等记账中心。
 *
 * ## 解决的四类核心缺陷
 *
 * 1. **告别第 0 号单点死取**：筛选候选时严格剔除 `disabled` 及处于冷却/熔断/受限/降权窗口
 *    （`until` / `hardUntil` / `restrictedUntil` / `breakerUntil` / `degradeUntil`）的账号；
 *    扣积分能力优先挑选「明确有积分 > 未知积分 > 未采样 0」，仅在全池 0 分时兜底尝试零分号。
 * 2. **401 自动续期 + 多号 Failover**：遇到 401 / `auth_error` / `12153` 先调 `provider.refresh`
 *    回写池凭据并在当前账号重试一次；若仍失败或遇 402 / 403 / 429 / 5xx / 网络错误，自动切换下一个候选号；
 *    遇到 400 参数/合规错误立即 fail-fast 停止换号，避免脏请求打穿整池。
 * 3. **异步任务归属绑定与重启自愈收养**：维护 `taskId -> { uid, realm, createdAt, billed }` LRU 台账，
 *    确保视频与 3D 轮询始终回到原提交账号；进程重启或跨 isolate 未命中时有界探测池内账号并自动收养。
 * 4. **全链路面板日志与幂等记账**：所有 REST 媒体/检索/3D 请求统一写入 `pool.appendLog`（`recordLog`）
 *    与 `pool.recordUsage`；异步任务终态 `usage.credit` 通过 `claimBilling` 保证幂等**只记账一次**。
 */

import type { Env } from '../env.js'
import type { AccountPoolDO } from '../pool/AccountPoolDO.js'
import { resolveEffectiveCredits } from '../pool/expiry.js'
import { isActive, type AccountState } from '../pool/state.js'
import { DEFAULT_PROVIDER, findProvider } from '../providers/index.js'
import { bindBuddy, confirmedBuddyFailure, recordRevokedCredential, WORKBUDDY_INTL, workbuddyProvider } from '../providers/buddy.js'
import type { Provider, ProviderCredential } from '../providers/types.js'
import { modelAllowed, type ApiKeyRecord } from '../store/apikeys.js'
import { isRefreshRevokedError, refreshWithSingleflight } from '../upstream/auth.js'
import { classify, UpstreamError } from '../upstream/client.js'
import {
  bytesToBase64,
  CN_IMAGE_EDIT_MODEL,
  CN_IMAGE_MODEL,
  CN_IMAGE_V3_MODEL,
  CN_VIDEO_MODEL,
  defaultImageModelForRealm,
  defaultVideoModelForRealm,
  editImage,
  FetchTargetError,
  generateImage,
  getVideoTask,
  imageModelRealm,
  ImageRequestError,
  INTl_IMAGE_MODEL,
  INTl_VIDEO_MODEL,
  isTrustedCosHttpsUrl,
  looksLikeLocalImagePath,
  mediaCapable,
  normalizeEditImageInputs,
  normalizeImageCount,
  normalizeImageSize,
  parseImageEditMultipart,
  parseImageModelPrefix,
  parseVideoModelPrefix,
  sniffImageMime,
  submitVideo,
  TRUSTED_COS_SUFFIXES,
  videoModelRealm,
  webFetch,
  webSearch,
  type FetchResult,
  type GeneratedImageItem,
  type ImageGenResult,
  type ImageRealm,
  type MediaRealm,
  type SearchResult,
  type VideoSubmitResult,
  type VideoTaskResult,
} from '../upstream/media.js'
import {
  buildThreeDUpstreamBody,
  isThreeDDone,
  isThreeDSucceeded,
  queryThreeDJob,
  redactThreeDSecrets,
  submitThreeDJob,
  THREE_D_DEFAULT_MODEL,
  THREE_D_MAX_BODY_BYTES,
  THREE_D_MODEL_ID,
  ThreeDNoCredentialError,
  type ThreeDCallOptions,
  type ThreeDState,
} from '../upstream/three-d.js'
import {
  ASR_DEFAULT_MODEL,
  ASR_REQUEST_MAX_BYTES,
  AudioRequestError,
  pcmToWav,
  parseAudioMultipart,
  speechToPcm,
  transcribeAudio,
  TTS_DEFAULT_MODEL,
  TTS_DEFAULT_VOICE,
} from '../upstream/audio.js'
import { settleSubkeyUsage } from './authz.js'
import { BodyTooLargeError, MAX_REQUEST_BYTES, readBytesCapped, readJsonCapped } from './body.js'
import { json, jsonError } from './http.js'
import { recordLog, sessionDeadCircuitResponse } from './server.js'

export const DEFAULT_TASK_LEDGER_MAX = 2048
export const DEFAULT_TASK_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_MEDIA_ATTEMPTS_PER_REALM = 4
export const MAX_PROBE_ACCOUNTS = 16
export const MAX_PROBE_TOTAL_ACCOUNTS = 24
export const DEFAULT_TASK_POLL_INTERVAL_MS = 3_000
export const MAX_WAIT_TIMEOUT_SECONDS = 600

/** 腾讯云 COS 媒体产物直链允许代理的域名后缀白名单（与 `media.ts` 同源）。 */
export const ALLOWED_MEDIA_PROXY_SUFFIXES = TRUSTED_COS_SUFFIXES

/** 校验媒体代理下载的目标 URL 是否属于受信任的腾讯云 COS 产物域名（仅允许 https 默认 443 端口）。 */
export function isAllowedMediaProxyUrl(rawUrl: string): boolean {
  return isTrustedCosHttpsUrl(rawUrl)
}

/**
 * 子密钥模型白名单检查（供 `/v1/images/*`、`/v1/videos/*`、`/v1/3d/*` 等媒体路由使用）。
 *
 * - 当子密钥未限制模型（`models` 为空）时直接放行；
 * - 对 3D 接口同时接受 `'hy-3d'`、`'workbuddy/hy-3d'`、`'buddy/hy-3d'` 与具体版本号（`'3.1'` / `'3.0'`）。
 */
export function checkMediaSubkeyModel(
  record: ApiKeyRecord | undefined,
  effectiveModels: readonly string[],
): Response | undefined {
  if (record === undefined) return undefined
  const rules = record.limits.models
  if (rules.length === 0) return undefined
  for (const candidate of effectiveModels) {
    if (candidate !== '' && modelAllowed(candidate, rules)) {
      return undefined
    }
  }
  const primary = effectiveModels[0] ?? 'media'
  return json(
    {
      error: {
        message: `该 API Key 不被允许使用模型「${primary}」`,
        type: 'permission_error',
      },
    },
    403,
  )
}

// ─────────────────────── 异步任务归属台账（LRU + 幂等记账 + Singleflight） ───────────────────────

export interface TaskOwnership {
  kind: 'video' | '3d'
  taskId: string
  uid: string
  realm: 'cn' | 'global'
  providerId: string
  model: string
  /** 提交该任务的子密钥 ID（主密钥为空，用于防止跨子密钥越权查询任务产物）。 */
  subkeyId?: string
  /** 视频任务所属会话 ID（供轮询沿用同一 X-Conversation-ID 保持官方客户端链路一致）。 */
  conversationId?: string
  createdAt: number
  lastAccessedAt: number
  /** 任务终态积分是否已结算记账（幂等锁，确保同一任务最多记账一次）。 */
  billed: boolean
  /** 终态积分快照（供重复查询在上游省略 usage 时补齐回执）。 */
  credit?: number
}

export class TaskOwnerGoneError extends Error {
  constructor(taskId: string) {
    super(`提交任务 ${taskId} 的原账号已不在账号池中`)
    this.name = 'TaskOwnerGoneError'
  }
}

export class TaskNotFoundError extends Error {
  constructor(kindLabel: string, taskId: string) {
    super(`查不到此${kindLabel}任务（${taskId}）：任务只对原提交账号可见，或已过期`)
    this.name = 'TaskNotFoundError'
  }
}

function waitPromiseWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

/**
 * 异步媒体任务（视频 / 混元 3D）归属台账。
 *
 * - 利用 `Map` 插入序维护 O(1) LRU，超出 `maxSize` 时优先清理过期项，仍超限则淘汰最久未访问项；
 * - `claimBilling` 提供原子幂等锁，保证多次轮询或并发查询只记一次积分；
 * - `pollShared` 将同一 `taskId` 的并发查询合并为单次上游请求。
 */
export class MediaTaskLedger {
  private readonly entries = new Map<string, TaskOwnership>()
  private readonly flights = new Map<string, Promise<unknown>>()
  private readonly maxSize: number
  private readonly ttlMs: number

  constructor(options: { maxSize?: number; ttlMs?: number } = {}) {
    this.maxSize = options.maxSize ?? DEFAULT_TASK_LEDGER_MAX
    this.ttlMs = options.ttlMs ?? DEFAULT_TASK_TTL_MS
  }

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.entries.clear()
    this.flights.clear()
  }

  private keyOf(kind: 'video' | '3d', taskId: string): string {
    return `${kind}:${taskId}`
  }

  get(kind: 'video' | '3d', taskId: string, now = Date.now()): TaskOwnership | undefined {
    const key = this.keyOf(kind, taskId)
    const hit = this.entries.get(key)
    if (hit === undefined) return undefined
    if (now - hit.createdAt > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    hit.lastAccessedAt = now
    // 刷新到 Map 尾部以维持 LRU 顺序
    this.entries.delete(key)
    this.entries.set(key, hit)
    return { ...hit }
  }

  register(input: {
    kind: 'video' | '3d'
    taskId: string
    uid: string
    realm: 'cn' | 'global'
    providerId: string
    model: string
    subkeyId?: string
    conversationId?: string
    now?: number
    billed?: boolean
    credit?: number
  }): TaskOwnership {
    const now = input.now ?? Date.now()
    const key = this.keyOf(input.kind, input.taskId)
    const existing = this.entries.get(key)
    const subkeyId = input.subkeyId ?? existing?.subkeyId
    const conversationId = input.conversationId ?? existing?.conversationId
    const record: TaskOwnership = {
      kind: input.kind,
      taskId: input.taskId,
      uid: input.uid,
      realm: input.realm,
      providerId: input.providerId,
      model: input.model || existing?.model || '',
      ...(subkeyId !== undefined && subkeyId !== '' ? { subkeyId } : {}),
      ...(conversationId !== undefined && conversationId !== '' ? { conversationId } : {}),
      createdAt: existing?.createdAt ?? now,
      lastAccessedAt: now,
      billed: existing?.billed === true || input.billed === true,
      ...(input.credit !== undefined && input.credit > 0
        ? { credit: input.credit }
        : existing?.credit !== undefined
          ? { credit: existing.credit }
          : {}),
    }
    if (this.entries.has(key)) this.entries.delete(key)
    this.entries.set(key, record)
    this.evictIfNeeded(now)
    return { ...record }
  }

  /**
   * 进程重启或跨 isolate 未命中时，探测命中后将任务收养进台账。
   * 已存在条目时绝不覆盖（保持已有 `billed` 状态）。
   */
  adopt(input: {
    kind: 'video' | '3d'
    taskId: string
    uid: string
    realm: 'cn' | 'global'
    providerId: string
    model: string
    now?: number
    billed?: boolean
  }): TaskOwnership {
    const key = this.keyOf(input.kind, input.taskId)
    const existing = this.entries.get(key)
    if (existing !== undefined) return { ...existing }
    return this.register(input)
  }

  /**
   * 幂等抢占该任务的唯一记账权：
   * - 仅当任务尚未记账（`billed === false`）且 `credit > 0` 时返回 `true` 并锁死 `billed = true`；
   * - 重复轮询或无积分消耗时返回 `false`。
   */
  claimBilling(kind: 'video' | '3d', taskId: string, credit: number | undefined): boolean {
    if (typeof credit !== 'number' || !Number.isFinite(credit) || credit <= 0) {
      return false
    }
    const key = this.keyOf(kind, taskId)
    const hit = this.entries.get(key)
    if (hit === undefined) return false
    hit.credit = credit
    if (hit.billed) return false
    hit.billed = true
    return true
  }

  cachedCredit(kind: 'video' | '3d', taskId: string): number | undefined {
    const hit = this.entries.get(this.keyOf(kind, taskId))
    return hit?.credit
  }

  async pollShared<T>(kind: 'video' | '3d', taskId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    const key = this.keyOf(kind, taskId)
    const active = this.flights.get(key) as Promise<T> | undefined
    if (active !== undefined) {
      return await waitPromiseWithSignal(active, signal)
    }
    const p = (async (): Promise<T> => {
      try {
        return await fn()
      } finally {
        this.flights.delete(key)
      }
    })()
    this.flights.set(key, p)
    p.catch(() => {})
    return await waitPromiseWithSignal(p, signal)
  }

  private evictIfNeeded(now: number): void {
    if (this.entries.size <= this.maxSize) return
    for (const [k, v] of this.entries) {
      if (now - v.createdAt > this.ttlMs) {
        this.entries.delete(k)
      }
    }
    while (this.entries.size > this.maxSize) {
      const lruKey = this.entries.keys().next().value
      if (lruKey === undefined) break
      this.entries.delete(lruKey)
    }
  }
}

/** 默认全局异步媒体任务台账。 */
export const mediaTaskLedger = new MediaTaskLedger()

// ─────────────────────── 候选账号智能筛选与容灾执行器 ───────────────────────

export interface RealmTarget {
  realm: 'cn' | 'global'
  providerId: string
}

export interface SelectedMediaAccount {
  uid: string
  realm: 'cn' | 'global'
  providerId: string
  credential: ProviderCredential
  pool: DurableObjectStub<AccountPoolDO>
}

function creditTier(account: AccountState): number {
  const raw = account as unknown as Record<string, unknown>
  const credits = typeof raw.credits === 'number' && Number.isFinite(raw.credits) ? raw.credits : undefined
  if (credits !== undefined && credits > 0) return 0
  if (credits === undefined) return 1
  const samples = Array.isArray(raw.samples) ? raw.samples : []
  if (credits === 0 && samples.length === 0) return 2
  return 3
}

function isHealthyCandidate(account: AccountState, now: number): boolean {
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

function isModelCoolingFor(account: AccountState, model: string | undefined, now: number): boolean {
  if (!model) return false
  const raw = (account as unknown as Record<string, unknown>).modelCooldowns
  if (Array.isArray(raw)) {
    return raw.some((item) => {
      if (item === null || typeof item !== 'object') return false
      const rec = item as Record<string, unknown>
      return rec.model === model && typeof rec.until === 'number' && isActive(rec.until, now)
    })
  }
  if (raw !== null && typeof raw === 'object') {
    const entry = (raw as Record<string, unknown>)[model]
    if (typeof entry === 'number') return isActive(entry, now)
    if (entry !== null && typeof entry === 'object') {
      const until = (entry as Record<string, unknown>).until
      return typeof until === 'number' && isActive(until, now)
    }
  }
  return false
}

/**
 * 筛选并按池优先级排列健康候选账号。
 *
 * - 剔除 `disabled` 及处于 `until` / `hardUntil` / `restrictedUntil` / `breakerUntil` / `degradeUntil` 冷却期的账号；
 * - 若传入媒体 `model`（如 `hunyuan-tts-2.5`），优先跳过正在该模型局部冷却期的账号，避免反复命中限流号；
 * - `requireCredits: true` 时优先选有积分（临期积分优先、高余额优先）与未知积分账号，全 0 时才兜底使用零分账号。
 */
export async function selectMediaCandidates(
  pool: DurableObjectStub<AccountPoolDO>,
  realm: string,
  providerId: string,
  options: {
    now?: number
    requireCredits?: boolean
    exclude?: ReadonlySet<string>
    model?: string
    minCredits?: number
    spread?: boolean
  } = {},
): Promise<AccountState[]> {
  const now = options.now ?? Date.now()
  if (providerId === 'buddy' && await pool.buddyPausedUntil?.(now)) return []
  const accounts = await pool.listAccounts(realm, now)
  const exclude = options.exclude

  let permLocked = false
  if (options.requireCredits && typeof pool.getPermanentLocks === 'function') {
    try {
      const locks = await pool.getPermanentLocks()
      permLocked = locks?.[providerId] === true
    } catch {
      permLocked = false
    }
  }

  const healthy = accounts
    .map((account, index) => ({
      account,
      index,
      tier: creditTier(account),
      recent: options.spread === true && isRecentlyPicked(realm, account.uid, now),
      belowMin: options.minCredits !== undefined
        && typeof account.credits === 'number'
        && account.credits > 0
        && account.credits < options.minCredits,
    }))
    .filter(({ account }) => {
      if ((account.provider ?? DEFAULT_PROVIDER) !== providerId) return false
      if (exclude?.has(account.uid) || exclude?.has(`${realm}:${account.uid}`)) return false
      if (!isHealthyCandidate(account, now)) return false
      if (permLocked) {
        const eff = resolveEffectiveCredits(account, now)
        if (eff.credits > 0 && eff.expiring <= 0) {
          return false
        }
      }
      return true
    })

  // 媒体模型（如 TTS/ASR）局部冷却隔离：优先跳过正在该模型冷却中的号；仅当全部号均在局部冷却时才兜底保留
  const notCooling = options.model
    ? healthy.filter(({ account }) => !isModelCoolingFor(account, options.model, now))
    : healthy
  const filtered = notCooling.length > 0 ? notCooling : healthy

  if (options.requireCredits || options.minCredits !== undefined) {
    filtered.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.recent !== b.recent) return a.recent ? 1 : -1
      if (a.belowMin !== b.belowMin) return a.belowMin ? 1 : -1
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
  }

  return filtered.map((x) => x.account)
}

function normalizePoolCredential(
  raw: unknown,
  uid: string,
  providerId: string,
  realm: string,
): ProviderCredential | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const accessToken = typeof o.accessToken === 'string' ? o.accessToken.trim() : ''
  if (accessToken === '') return undefined
  const rawExtras = o.extras !== null && typeof o.extras === 'object' && !Array.isArray(o.extras)
    ? (o.extras as Record<string, string>)
    : {}
  return {
    provider: typeof o.provider === 'string' && o.provider !== '' ? o.provider : providerId,
    uid: typeof o.uid === 'string' && o.uid !== '' ? o.uid : uid.replace(/^(?:buddy|workbuddy):/, ''),
    accessToken,
    refreshToken: typeof o.refreshToken === 'string' ? o.refreshToken : '',
    expiresAt: typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt) ? o.expiresAt : 0,
    nickname: typeof o.nickname === 'string' ? o.nickname : '',
    extras: { realm, ...rawExtras },
  }
}

function resolveProviderForRefresh(providerId: string, env: Env): Provider | undefined {
  const found = findProvider(providerId)
  if (found !== undefined) {
    return providerId === DEFAULT_PROVIDER ? bindBuddy(env, { forRetry: true }) : found
  }
  if (providerId === WORKBUDDY_INTL.id) return workbuddyProvider
  if (providerId === DEFAULT_PROVIDER) return bindBuddy(env, { forRetry: true })
  return undefined
}

function isAuthFailure(error: unknown): boolean {
  if (error instanceof UpstreamError) {
    if (error.httpStatus === 401 || error.kind === 'auth_error' || error.kind === 'session_dead') {
      return true
    }
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /\b401\b|auth_error|unauthor|invalid.?token|token.?expir|12153/i.test(msg)
}

function isClientBadRequest(error: unknown): boolean {
  if (error instanceof ImageRequestError) return true
  if (error instanceof UpstreamError) {
    if (
      error.kind === 'bad_request'
      || error.kind === 'context_exceeded'
      || error.kind === 'image_invalid'
    ) {
      return true
    }
    if (error.httpStatus === 400 && error.kind !== 'auth_error' && error.kind !== 'rate_limited') {
      return true
    }
  }
  return false
}

/**
 * 识别 `/v1/fetch` 上游 edgebrowser 的域名/边缘级失败（`15021` 域名路由策略拒绝、`15022` 目标站连不上）。
 * 同一 URL 在同分片换任何账号结果完全一致，因此同分片立即止损退出（允许跨分片回退），且绝不罚账号。
 */
export function isFetchEdgeFault(error: unknown): boolean {
  if (error instanceof UpstreamError) {
    if (error.code === 15021 || error.code === 15022) return true
    const combined = `${error.message}\n${error.detail}`
    if (/"code"\s*:\s*1502[12]\b|业务码\s*1502[12]\b/.test(combined)) return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /"code"\s*:\s*1502[12]\b|业务码\s*1502[12]\b/.test(msg)
}

function isNonAccount4xx(error: unknown): error is UpstreamError {
  return (
    error instanceof UpstreamError
    && error.httpStatus >= 400
    && error.httpStatus < 500
    && error.httpStatus !== 401
    && error.httpStatus !== 402
    && error.httpStatus !== 403
    && error.httpStatus !== 429
    && error.kind !== 'auth_error'
    && error.kind !== 'session_dead'
    && error.kind !== 'credit_exhausted'
    && error.kind !== 'rate_limited'
    && error.kind !== 'waf_blocked'
    && error.kind !== 'request_illegal'
  )
}

function applyAccountPenaltyIfNeeded(
  pool: DurableObjectStub<AccountPoolDO>,
  uid: string,
  error: unknown,
  now: number,
  ctx?: ExecutionContext,
  model?: string,
): void {
  if (typeof pool.applyFailure !== 'function') return
  if (
    error instanceof ThreeDNoCredentialError
    || error instanceof FetchTargetError
    || isClientBadRequest(error)
    || isFetchEdgeFault(error)
  ) return

  let kind: 'soft' | 'hard' | 'breaker' | 'session_dead' | 'restricted' | 'model' | undefined
  let reason = redactThreeDSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160)
  let modelCause: 'busy' | undefined

  if (error instanceof UpstreamError) {
    switch (error.kind) {
      case 'network':
      case 'channel_blocked':
        break
      case 'auth_error':
        kind = 'soft'
        break
      case 'credit_exhausted':
        kind = 'hard'
        break
      case 'request_illegal':
        kind = 'restricted'
        break
      case 'rate_limited':
        // 🔴 媒体/语音接口限流（如 /v2/audio/speech acquire quota failed）与对话配额池独立：
        //    传了具体媒体模型时只做模型级局部冷却，绝不把整个健康聊天账号挂上 soft 冷却误伤对话选号。
        if (model) {
          kind = 'model'
          modelCause = 'busy'
        } else {
          kind = 'soft'
        }
        break
      case 'waf_blocked':
        kind = 'soft'
        break
      case 'session_dead':
        kind = 'session_dead'
        break
      case 'server':
        kind = 'breaker'
        break
      default:
        if (error.httpStatus === 402) kind = 'hard'
        else if (error.httpStatus === 401) kind = 'soft'
        else if (error.httpStatus === 429) {
          if (model) {
            kind = 'model'
            modelCause = 'busy'
          } else {
            kind = 'soft'
          }
        } else if (error.httpStatus >= 500) kind = 'breaker'
        break
    }
    if (error.detail) {
      reason = redactThreeDSecrets(`${error.kind}: ${error.message}`).slice(0, 160)
    }
  } else {
    const c = classify(502, reason)
    if (c.kind === 'credit_exhausted') kind = 'hard'
    else if (c.kind === 'rate_limited') {
      if (model) {
        kind = 'model'
        modelCause = 'busy'
      } else {
        kind = 'soft'
      }
    }
  }

  if (kind === undefined) return
  const task = pool
    .applyFailure({
      uid,
      kind,
      now,
      reason,
      ...(kind === 'model' && model ? { model, ...(modelCause !== undefined ? { modelCause } : {}) } : {}),
    })
    .catch((e: unknown) => {
      console.warn('[media-router] applyFailure 写入失败：', e instanceof Error ? e.message : String(e))
    })
  if (ctx !== undefined) ctx.waitUntil(task)
  else void task
}

export type RefreshFn = (
  providerId: string,
  credential: ProviderCredential,
  env: Env,
) => Promise<ProviderCredential | undefined>

/** 单次媒体调用预估成本（只用于选号时把明显不够的号排后，不用于报价）。 */
export const MEDIA_IMAGE_MIN_CREDITS_CN = 6
export const MEDIA_IMAGE_MIN_CREDITS_GLOBAL = 0.3
export const MEDIA_VIDEO_MIN_CREDITS = 15

/** 最近被媒体请求选中的账号（按 isolate 内存记录，用于并发时摊开，避免全打同一个号）。 */
const recentMediaPicks = new Map<string, number>()
const MEDIA_PICK_SPREAD_WINDOW_MS = 5_000

function mediaPickKey(realm: string, uid: string): string {
  return `${realm}:${uid}`
}

function isRecentlyPicked(realm: string, uid: string, now: number): boolean {
  const at = recentMediaPicks.get(mediaPickKey(realm, uid))
  return at !== undefined && now - at < MEDIA_PICK_SPREAD_WINDOW_MS
}

function markMediaPicked(realm: string, uid: string, now: number): void {
  recentMediaPicks.set(mediaPickKey(realm, uid), now)
  if (recentMediaPicks.size > 2048) {
    for (const [key, at] of recentMediaPicks) {
      if (now - at >= MEDIA_PICK_SPREAD_WINDOW_MS) recentMediaPicks.delete(key)
    }
    if (recentMediaPicks.size > 2048) recentMediaPicks.clear()
  }
}

export interface FailoverOptions {
  now?: number
  requireCredits?: boolean
  /** 已知积分低于该阈值的账号排到同层最后（仍可兜底），避免低余额号先撞 402 被硬冷却。 */
  minCredits?: number
  maxAttemptsPerRealm?: number
  modelForStats?: string
  /** 若同步调用当场返回了积分消耗（如生图/改图），传入可实时扣减快照；异步任务提交阶段不传。 */
  extractCredit?: (value: unknown) => number | undefined
  /** 并发摊开：短时间内刚被选过的账号排到同层最后（生图/改图启用，避免全打同一个号）。 */
  spread?: boolean
  /** 每次尝试候选账号时回调（便于失败审计日志准确关联最后命中的账号）。 */
  onAttempt?: (account: SelectedMediaAccount) => void
  /** 命中域名/边缘级故障时立即停止当前分片内的换号且不罚号（保留跨分片回退）。 */
  stopRealmOnError?: (error: unknown) => boolean
  /** 提交阶段将非账号级 4xx（除 401/402/403/429）一律视作请求错误立即 fail-fast 且不罚号。 */
  treat4xxAsBadRequest?: boolean
  refreshImpl?: RefreshFn
  ctx?: ExecutionContext
}

export interface FailoverSuccess<T> {
  value: T
  account: SelectedMediaAccount
  attempts: number
}

export class NoAvailableMediaAccountError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoAvailableMediaAccountError'
  }
}

async function defaultRefreshCredential(
  providerId: string,
  credential: ProviderCredential,
  env: Env,
  uid?: string,
  realm?: string,
): Promise<ProviderCredential | undefined> {
  if (!credential.refreshToken) return undefined
  const provider = resolveProviderForRefresh(providerId, env)
  if (provider?.refresh === undefined) return undefined
  return await refreshWithSingleflight(
    provider,
    uid ?? credential.uid,
    credential,
    AbortSignal.timeout(25_000),
    realm,
  )
}

async function runRefresh(
  doRefresh: RefreshFn,
  providerId: string,
  uid: string,
  credential: ProviderCredential,
  env: Env,
  realm: string,
): Promise<ProviderCredential | undefined> {
  if (doRefresh === defaultRefreshCredential) {
    return await defaultRefreshCredential(providerId, credential, env, uid, realm)
  }
  return await doRefresh(providerId, credential, env)
}

class MediaCircuitError extends UpstreamError {
  constructor(readonly provider: string, readonly until: number) {
    super({ kind: 'session_dead', httpStatus: 503, detail: 'session_dead_circuit_open',
      message: `渠道「${provider}」连续多个账号触发 12153 会话吊销，已启动止损熔断` })
  }
}

type MediaFailureSource = 'refresh' | 'business'

/** 国内版业务响应只认结构化 12153 吊销，避免把历史诊断当成本次续期失败。 */
async function recordMediaRevocation(
  account: SelectedMediaAccount,
  error: unknown,
  source: MediaFailureSource = 'business',
): Promise<boolean> {
  const { pool, uid, providerId, credential } = account
  const revoked = providerId === 'buddy' && source === 'business'
    ? confirmedBuddyFailure(error)
    : isRefreshRevokedError(error)
  if (!revoked || typeof pool.markNeedsRelogin !== 'function') return false
  const gate = await recordRevokedCredential(pool, providerId || DEFAULT_PROVIDER, uid, error, credential)
  if (gate?.active) throw new MediaCircuitError(providerId, gate.until)
  return true
}

/** 查询指定 `(pool, providerId)` 是否处于 `12153` 止损熔断期。 */
async function checkMediaCircuitOpen(
  pool: DurableObjectStub<AccountPoolDO>,
  providerId: string,
  now: number,
): Promise<{ active: boolean; until: number; retryAfterSec: number } | undefined> {
  const probe = pool as {
    sessionDeadCircuitStatus?: (p: string, n: number) => Promise<{ active: boolean; until: number; retryAfterSec: number }>
  }
  if (typeof probe.sessionDeadCircuitStatus !== 'function') return undefined
  return await probe.sessionDeadCircuitStatus(providerId || DEFAULT_PROVIDER, now).catch(() => undefined)
}

/**
 * 在给定的分片候选链上执行媒体/检索调用：
 * - 遇到 401 自动调用 `refresh` 回写池凭据并在本账号重试 1 次；
 * - 遇到 401/402/403/429/5xx/网络异常自动 failover 切换同分片下一个候选账号（再跨分片回退）；
 * - 遇到 400 请求参数错误立即 fail-fast 停止换号。
 */
export async function executeMediaWithFailover<T>(
  env: Env,
  targets: readonly RealmTarget[],
  fn: (account: SelectedMediaAccount) => Promise<T>,
  options: FailoverOptions = {},
): Promise<FailoverSuccess<T>> {
  const now = options.now ?? Date.now()
  const maxPerRealm = options.maxAttemptsPerRealm ?? MAX_MEDIA_ATTEMPTS_PER_REALM
  const doRefresh = options.refreshImpl ?? defaultRefreshCredential

  let totalAttempts = 0
  let lastError: unknown
  let sawThreeDNoCred: ThreeDNoCredentialError | undefined
  const tried = new Set<string>()

  for (const target of targets) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(target.realm))
    const circuit = await checkMediaCircuitOpen(pool, target.providerId, now)
    if (circuit?.active) {
      lastError = new MediaCircuitError(target.providerId, circuit.until)
      continue
    }
    const candidates = await selectMediaCandidates(pool, target.realm, target.providerId, {
      now,
      requireCredits: options.requireCredits,
      exclude: tried,
      model: options.modelForStats,
      ...(options.minCredits === undefined ? {} : { minCredits: options.minCredits }),
      ...(options.spread === undefined ? {} : { spread: options.spread }),
    })

    let realmAttempts = 0
    for (const candidate of candidates) {
      if (realmAttempts >= maxPerRealm) break
      const until = target.providerId === 'buddy' && await pool.buddyPausedUntil?.()
      if (until) {
        lastError = new MediaCircuitError(target.providerId, until)
        break
      }
      const triedKey = `${target.realm}:${candidate.uid}`
      if (tried.has(triedKey)) continue
      tried.add(triedKey)

      const rawCred = await pool.getCredential(candidate.uid)
      const cred = normalizePoolCredential(rawCred, candidate.uid, target.providerId, target.realm)
      if (cred === undefined) continue

      realmAttempts += 1
      totalAttempts += 1
      if (options.spread === true) markMediaPicked(target.realm, candidate.uid, Date.now())
      let activeAccount: SelectedMediaAccount = {
        uid: candidate.uid,
        realm: target.realm,
        providerId: target.providerId,
        credential: cred,
        pool,
      }
      options.onAttempt?.(activeAccount)

      const attemptStartedAt = Date.now()
      try {
        const value = await fn(activeAccount)
        const creditCost = options.extractCredit?.(value)
        if (typeof pool.noteSuccess === 'function') {
          const t = pool
            .noteSuccess(candidate.uid, Date.now(), undefined, options.modelForStats, creditCost, true, attemptStartedAt)
            .catch(() => {})
          if (options.ctx !== undefined) options.ctx.waitUntil(t)
          else void t
        }
        return { value, account: activeAccount, attempts: totalAttempts }
      } catch (firstError) {
        let finalError: unknown = firstError

        // 遇到 401 鉴权失败：先走 provider.refresh 刷新并回写池凭据，在当前账号重试一次
        if (target.providerId === 'buddy' && confirmedBuddyFailure(firstError)) {
          try {
            await recordMediaRevocation(activeAccount, firstError)
          } catch (circuitErr) {
            if (circuitErr instanceof MediaCircuitError) {
              lastError = circuitErr
              break
            }
            throw circuitErr
          }
          lastError = firstError
          continue
        }
        if (isAuthFailure(firstError)) {
          let source: MediaFailureSource = 'refresh'
          try {
            const refreshed = await runRefresh(doRefresh, target.providerId, candidate.uid, cred, env, target.realm)
            source = 'business'
            if (
              refreshed !== undefined &&
              refreshed.accessToken !== '' &&
              (refreshed.accessToken !== cred.accessToken || refreshed.refreshToken !== cred.refreshToken)
            ) {
              if (typeof pool.putCredential === 'function') {
                await pool.putCredential(candidate.uid, refreshed, Date.now())
              }
              activeAccount = { ...activeAccount, credential: refreshed }
              options.onAttempt?.(activeAccount)
              const retryValue = await fn(activeAccount)
              const creditCost = options.extractCredit?.(retryValue)
              if (typeof pool.noteSuccess === 'function') {
                const t = pool
                  .noteSuccess(candidate.uid, Date.now(), undefined, options.modelForStats, creditCost, true, attemptStartedAt)
                  .catch(() => {})
                if (options.ctx !== undefined) options.ctx.waitUntil(t)
                else void t
              }
              return { value: retryValue, account: activeAccount, attempts: totalAttempts }
            }
          } catch (refreshOrRetryErr) {
            try {
              if (await recordMediaRevocation(activeAccount, refreshOrRetryErr, source)) {
                lastError = refreshOrRetryErr
                continue
              }
            } catch (circuitErr) {
              if (circuitErr instanceof MediaCircuitError) {
                lastError = circuitErr
                break
              }
              throw circuitErr
            }
            finalError = refreshOrRetryErr
          }
        }

        if (finalError instanceof ThreeDNoCredentialError) {
          sawThreeDNoCred = finalError
          continue
        }

        if (options.treat4xxAsBadRequest && isNonAccount4xx(finalError)) {
          throw new UpstreamError({
            kind: 'bad_request',
            httpStatus: 400,
            code: finalError.code,
            message: finalError.message,
            detail: finalError.detail,
          })
        }

        // 请求自身的参数/内容合规错误：立即 fail-fast，不罚号、不继续打其他账号
        if (isClientBadRequest(finalError)) {
          throw finalError
        }

        // 域名/边缘级故障（如 /v1/fetch 的 15021/15022）：不罚号，立即退出本分片避免同域死循环换号
        if (options.stopRealmOnError?.(finalError)) {
          lastError = finalError
          break
        }

        lastError = finalError
        applyAccountPenaltyIfNeeded(pool, candidate.uid, finalError, Date.now(), options.ctx, options.modelForStats)
        // 11140（账号异常限制）与 11128（渠道指纹拒绝）：绝不在同一请求内换号连坐或刷穿全池
        if (
          finalError instanceof UpstreamError
          && (finalError.kind === 'request_illegal' || finalError.kind === 'channel_blocked')
        ) {
          throw finalError
        }
      }
    }
  }

  if (lastError !== undefined) {
    throw lastError
  }
  if (sawThreeDNoCred !== undefined) {
    throw sawThreeDNoCred
  }
  const needsIntl = targets.length === 1 && targets[0]?.realm === 'global'
  throw new NoAvailableMediaAccountError(
    needsIntl
      ? '这个网关没有可用的 WorkBuddy 国际版账号。生图、视频等能力需要国际版支持，请先在面板「供应商与账号」登录或解冻一个国际版账号再重试。'
      : '没有可用的健康账号（请先在面板登录国内或国际版账号，或检查账号是否处于冷却/熔断中）',
  )
}

// ─────────────────────── 统一面板日志与用量台账记账 ───────────────────────

function recordMediaAudit(input: {
  env: Env
  pool: DurableObjectStub<AccountPoolDO>
  uid: string
  providerId: string
  model: string
  status: number
  startedAt: number
  logType?: 'api' | 'error' | 'mcp'
  credit?: number
  errorText?: string
  recordUsageEntry?: boolean
  ctx?: ExecutionContext
}): void {
  const now = Date.now()
  const durationMs = Math.max(0, now - input.startedAt)
  const safeError = input.errorText !== undefined ? redactThreeDSecrets(input.errorText).slice(0, 200) : undefined

  if (typeof input.pool.appendLog === 'function') {
    recordLog(
      input.pool,
      {
        type: input.logType ?? (input.status >= 400 ? 'error' : 'api'),
        model: input.model,
        provider: input.providerId,
        uid: input.uid,
        status: input.status,
        durationMs,
        ...(safeError === undefined ? {} : { error: safeError }),
        ...(typeof input.credit === 'number' && Number.isFinite(input.credit) ? { credit: input.credit } : {}),
      },
      input.ctx,
    )
  }

  if (input.recordUsageEntry !== false && typeof input.pool.recordUsage === 'function') {
    const ok = input.status < 400
    const usageTask = input.pool
      .recordUsage({
        at: now,
        uid: input.uid,
        model: input.model,
        input: 0,
        output: 0,
        ok,
        ...(ok ? {} : { errorKind: safeError ?? `http_${input.status}` }),
        ms: durationMs,
      })
      .catch((err: unknown) => {
        console.error('[media-router] 记录用量失败：', err instanceof Error ? err.message : String(err))
      })
    if (input.ctx !== undefined) input.ctx.waitUntil(usageTask)
    else void usageTask
  }

  if (input.credit !== undefined && input.credit > 0) {
    // 若子密钥配置了 token 预算，将媒体积分按整数计入 output 侧（无子密钥时 WeakMap 零开销）
    settleSubkeyUsage(input.ctx, input.env, 0, Math.ceil(input.credit), input.model)
  }
}

// ─────────────────────── Realm 解析助手 ───────────────────────

async function resolveDefaultMediaRealm(env: Env): Promise<string> {
  try {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    const accounts = await pool.listAccounts('global', Date.now())
    const hasIntl = accounts.some(
      (a) => !a.disabled && a.needsRelogin !== true && (a.provider ?? DEFAULT_PROVIDER) === WORKBUDDY_INTL.id,
    )
    return hasIntl ? 'global' : 'cn'
  } catch {
    return 'global'
  }
}

export async function resolveMediaRealm(env: Env, url: URL): Promise<string> {
  const explicit = url.searchParams.get('realm')
  if (explicit !== null && explicit !== '') return explicit
  return await resolveDefaultMediaRealm(env)
}

export interface ResolvedImageTarget {
  realm: ImageRealm
  providerId: string
  model: string
}

/**
 * 解析图像请求的域与裸模型名：
 * 1. 模型自带 `cn:` / `global:` / `buddy/` / `workbuddy/` 前缀优先；
 * 2. 已知模型按实测路由表（hunyuan-image-* → cn，hy-image-* → global）；
 * 3. 其次显式 `?realm=`，否则按当前账号池默认域（有国际版账号优先 global，否则 cn）。
 * 模型为空时按目标域补默认模型（CN 改图默认 hunyuan-image-alpha-edit）。
 */
export async function resolveImageTarget(
  env: Env,
  requestedRealm: string | undefined,
  requestedModel: string | undefined,
  edit: boolean,
): Promise<ResolvedImageTarget> {
  const parsed = parseImageModelPrefix(requestedModel ?? '')
  const explicit = normalizeExplicitRealm(requestedRealm)
  const known = imageModelRealm(parsed.model)
  // 当调用方显式指定 realm 时，严禁被专属模型静默改写到另一分片
  if (explicit !== undefined) {
    const lockedRealm = parsed.realm ?? known
    if (lockedRealm !== undefined && lockedRealm !== explicit) {
      throw new ImageRequestError(
        `模型「${parsed.model}」仅支持${lockedRealm === 'cn' ? '国内版' : '国际版'}线路，与当前指定的 realm=${explicit} 冲突`,
      )
    }
  }
  let realm: ImageRealm
  if (parsed.realm !== undefined) realm = parsed.realm
  else if (known !== undefined) realm = known
  else if (explicit !== undefined) realm = explicit
  else realm = (await resolveDefaultMediaRealm(env)) === 'cn' ? 'cn' : 'global'

  let model = parsed.model
  if (model === '') {
    model = defaultImageModelForRealm(realm, edit)
  } else if (edit && realm === 'cn' && (model === CN_IMAGE_MODEL || model === CN_IMAGE_V3_MODEL)) {
    // 国内版改图模型与文生图模型不同；客户端选 hunyuan-image-alpha 或 hunyuan-image-v3.0-art 时自动映射。
    model = CN_IMAGE_EDIT_MODEL
  }
  return {
    realm,
    providerId: realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id,
    model,
  }
}

export function buildDualRealmTargets(preferredRealm: string): RealmTarget[] {
  return preferredRealm === 'global'
    ? [
        { realm: 'global', providerId: WORKBUDDY_INTL.id },
        { realm: 'cn', providerId: DEFAULT_PROVIDER },
      ]
    : [
        { realm: 'cn', providerId: DEFAULT_PROVIDER },
        { realm: 'global', providerId: WORKBUDDY_INTL.id },
      ]
}

// ─────────────────────── 异步任务（视频 / 3D）原号查询与探测收养 ───────────────────────

function isTaskNotOwnedError(error: unknown): boolean {
  if (error instanceof UpstreamError) {
    if (
      error.httpStatus === 404
      || error.httpStatus === 400
      || error.httpStatus === 403
      || error.kind === 'not_found'
      || error.kind === 'bad_request'
    ) {
      return true
    }
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /not.?found|404|not.?exist|invalid.*job|invalid.*task/i.test(msg)
}

async function callSingleOwnerWithRefresh<T>(
  env: Env,
  owner: { uid: string; realm: 'cn' | 'global'; providerId: string },
  fn: (account: SelectedMediaAccount) => Promise<T>,
  refreshImpl: RefreshFn = defaultRefreshCredential,
): Promise<{ value: T; account: SelectedMediaAccount }> {
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(owner.realm))
  const until = owner.providerId === 'buddy' && await pool.buddyPausedUntil?.()
  if (until) throw new MediaCircuitError(owner.providerId, until)
  const rawCred = await pool.getCredential(owner.uid)
  const cred = normalizePoolCredential(rawCred, owner.uid, owner.providerId, owner.realm)
  if (cred === undefined) {
    throw new TaskOwnerGoneError(owner.uid)
  }

  let account: SelectedMediaAccount = {
    uid: owner.uid,
    realm: owner.realm,
    providerId: owner.providerId,
    credential: cred,
    pool,
  }

  try {
    const value = await fn(account)
    return { value, account }
  } catch (error) {
    if (owner.providerId === 'buddy' && confirmedBuddyFailure(error)) {
      await recordMediaRevocation(account, error)
      throw error
    }
    if (isAuthFailure(error)) {
      let refreshed: ProviderCredential | undefined
      try {
        refreshed = await runRefresh(refreshImpl, owner.providerId, owner.uid, cred, env, owner.realm)
      } catch (refreshErr) {
        await recordMediaRevocation(account, refreshErr, 'refresh')
        refreshed = undefined
      }
      if (
        refreshed !== undefined &&
        refreshed.accessToken !== '' &&
        (refreshed.accessToken !== cred.accessToken || refreshed.refreshToken !== cred.refreshToken)
      ) {
        if (typeof pool.putCredential === 'function') {
          await pool.putCredential(owner.uid, refreshed, Date.now())
        }
        account = { ...account, credential: refreshed }
        try {
          return { value: await fn(account), account }
        } catch (retryErr) {
          await recordMediaRevocation(account, retryErr)
          throw retryErr
        }
      }
    }
    throw error
  }
}

async function probeAndAdoptTask<T>(
  env: Env,
  kind: 'video' | '3d',
  taskId: string,
  targets: readonly RealmTarget[],
  ledger: MediaTaskLedger,
  defaultModel: string,
  fn: (account: SelectedMediaAccount) => Promise<T>,
  refreshImpl: RefreshFn = defaultRefreshCredential,
): Promise<{ value: T; account: SelectedMediaAccount }> {
  let totalProbed = 0
  let paused: MediaCircuitError | undefined
  let sawThreeDNoCred: ThreeDNoCredentialError | undefined

  for (const target of targets) {
    if (totalProbed >= MAX_PROBE_TOTAL_ACCOUNTS) break
    let realmProbed = 0
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(target.realm))
    const circuit = await checkMediaCircuitOpen(pool, target.providerId, Date.now())
    if (circuit?.active) {
      paused = new MediaCircuitError(target.providerId, circuit.until)
      continue
    }
    const accounts = await pool.listAccounts(target.realm, Date.now())
    for (const acc of accounts) {
      if (realmProbed >= MAX_PROBE_ACCOUNTS || totalProbed >= MAX_PROBE_TOTAL_ACCOUNTS) break
      const until = target.providerId === 'buddy' && await pool.buddyPausedUntil?.()
      if (until) {
        paused = new MediaCircuitError(target.providerId, until)
        break
      }
      if (acc.disabled || acc.needsRelogin === true) continue
      if ((acc.provider ?? DEFAULT_PROVIDER) !== target.providerId) continue

      const rawCred = await pool.getCredential(acc.uid)
      const cred = normalizePoolCredential(rawCred, acc.uid, target.providerId, target.realm)
      if (cred === undefined) continue

      realmProbed += 1
      totalProbed += 1
      let selected: SelectedMediaAccount = {
        uid: acc.uid,
        realm: target.realm,
        providerId: target.providerId,
        credential: cred,
        pool,
      }

      try {
        const value = await fn(selected)
        ledger.adopt({
          kind,
          taskId,
          uid: acc.uid,
          realm: target.realm,
          providerId: target.providerId,
          model: defaultModel,
        })
        return { value, account: selected }
      } catch (firstErr) {
        let err: unknown = firstErr
        if (target.providerId === 'buddy' && confirmedBuddyFailure(firstErr)) {
          try {
            await recordMediaRevocation(selected, firstErr)
          } catch (circuitErr) {
            if (circuitErr instanceof MediaCircuitError) {
              paused = circuitErr
              break
            }
            throw circuitErr
          }
          continue
        }
        if (isAuthFailure(firstErr)) {
          let source: MediaFailureSource = 'refresh'
          try {
            const refreshed = await runRefresh(refreshImpl, target.providerId, acc.uid, cred, env, target.realm)
            source = 'business'
            if (
              refreshed !== undefined &&
              refreshed.accessToken !== '' &&
              (refreshed.accessToken !== cred.accessToken || refreshed.refreshToken !== cred.refreshToken)
            ) {
              if (typeof pool.putCredential === 'function') {
                await pool.putCredential(acc.uid, refreshed, Date.now())
              }
              selected = { ...selected, credential: refreshed }
              const retryVal = await fn(selected)
              ledger.adopt({
                kind,
                taskId,
                uid: acc.uid,
                realm: target.realm,
                providerId: target.providerId,
                model: defaultModel,
              })
              return { value: retryVal, account: selected }
            }
          } catch (refreshOrRetryErr) {
            try {
              await recordMediaRevocation(selected, refreshOrRetryErr, source)
            } catch (circuitErr) {
              if (circuitErr instanceof MediaCircuitError) {
                paused = circuitErr
                break
              }
              throw circuitErr
            }
            err = refreshOrRetryErr
          }
        }

        if (err instanceof ThreeDNoCredentialError) {
          sawThreeDNoCred = err
          continue
        }
        // 不是这个账号的任务（404/400/403）：绝不罚号，继续问下一个账号
        if (isTaskNotOwnedError(err) || isAuthFailure(err)) {
          continue
        }
        // 429 限流或 5xx 上游故障：立即停止盲探，不罚号，如实抛出
        throw err
      }
    }
  }

  if (paused) throw paused
  if (sawThreeDNoCred !== undefined && totalProbed > 0) {
    throw sawThreeDNoCred
  }
  throw new TaskNotFoundError(kind === '3d' ? ' 3D ' : '视频', taskId)
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ─────────────────────── 结构化媒体执行函数（HTTP 与 MCP 共用） ───────────────────────

export interface MediaExecutionHooks {
  ledger?: MediaTaskLedger
  refreshImpl?: RefreshFn
  threeDOptions?: ThreeDCallOptions
  pollIntervalMs?: number
  ctx?: ExecutionContext
  signal?: AbortSignal
  logType?: 'api' | 'mcp'
  /** 调用方子密钥 ID（主密钥不传），用于绑定异步任务归属。 */
  subkeyId?: string
  /** 解析出真实生效 `(realm, model)` 后的二次白名单校验钩子。 */
  modelGuard?: (realm: MediaRealm, model: string) => Response | undefined
}

export class MediaModelForbiddenError extends Error {
  readonly response: Response

  constructor(response: Response, message = '该 API Key 无权使用目标线路或模型') {
    super(message)
    this.name = 'MediaModelForbiddenError'
    this.response = response
  }
}

export interface MediaImageCommonInput {
  prompt: string
  model?: string
  size?: string
  n?: number
  quality?: string
  responseFormat?: string
  style?: string
  background?: string
  seed?: number
  negativePrompt?: string
  outputFormat?: string
  outputCompression?: number
  moderation?: string
  extra?: Record<string, unknown>
  realm?: ImageRealm
  providerId?: string
}

export interface MediaImageEditInput extends MediaImageCommonInput {
  image: string | string[]
  mask?: string
  inputFidelity?: string
}

export interface ResolvedVideoTarget {
  realm: MediaRealm
  providerId: string
  model: string
  bareModel: string
  targets: RealmTarget[]
}

function normalizeExplicitRealm(raw: string | null | undefined): MediaRealm | undefined {
  const s = (raw ?? '').trim().toLowerCase()
  if (s === 'cn' || s === 'global') return s
  return undefined
}

export async function resolveVideoTargets(
  env: Env,
  explicitRealm: string | null | undefined,
  requestedModel: string | undefined,
): Promise<ResolvedVideoTarget> {
  const parsed = parseVideoModelPrefix(requestedModel ?? '')
  const explicit = normalizeExplicitRealm(explicitRealm)
  const known = videoModelRealm(parsed.model)
  if (explicit !== undefined) {
    const lockedRealm = parsed.realm ?? known
    if (lockedRealm !== undefined && lockedRealm !== explicit) {
      throw new ImageRequestError(
        `视频模型「${parsed.model}」仅支持${lockedRealm === 'cn' ? '国内版' : '国际版'}线路，与当前指定的 realm=${explicit} 冲突`,
      )
    }
  }
  let realm: MediaRealm
  let targets: RealmTarget[]
  if (parsed.realm !== undefined) {
    realm = parsed.realm
    targets = [{ realm, providerId: realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id }]
  } else if (known !== undefined) {
    realm = known
    targets = [{ realm, providerId: realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id }]
  } else if (explicit !== undefined) {
    realm = explicit
    targets = [{ realm, providerId: realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id }]
  } else {
    const preferred = await resolveDefaultMediaRealm(env)
    realm = preferred === 'cn' ? 'cn' : 'global'
    targets = buildDualRealmTargets(realm)
  }
  const bareModel = parsed.model
  const model = bareModel || defaultVideoModelForRealm(realm)
  return {
    realm,
    providerId: realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id,
    model,
    bareModel,
    targets,
  }
}

function imageAccountContext(
  acc: SelectedMediaAccount,
  signal?: AbortSignal,
): {
  uid: string
  accessToken: string
  realm: string
  enterpriseId?: string
  signal?: AbortSignal
} {
  const enterpriseId = acc.credential.extras?.enterpriseId
  return {
    uid: acc.uid,
    accessToken: acc.credential.accessToken,
    realm: acc.realm,
    ...(enterpriseId !== undefined && enterpriseId !== '' ? { enterpriseId } : {}),
    ...(signal !== undefined ? { signal } : {}),
  }
}

export async function runMediaImageGeneration(
  env: Env,
  input: MediaImageCommonInput,
  hooks: MediaExecutionHooks = {},
): Promise<{ result: ImageGenResult; uid: string; realm: MediaRealm }> {
  const startedAt = Date.now()
  const realm: ImageRealm = input.realm ?? 'global'
  const providerId = input.providerId ?? (realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id)
  const modelName = (input.model ?? '').trim() || defaultImageModelForRealm(realm, false)
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  let lastAccount: SelectedMediaAccount | undefined

  try {
    const { value, account } = await executeMediaWithFailover(
      env,
      [{ realm, providerId }],
      (acc) => generateImage(imageAccountContext(acc, hooks.signal), env, input),
      {
        requireCredits: true,
        minCredits: realm === 'cn' ? MEDIA_IMAGE_MIN_CREDITS_CN : MEDIA_IMAGE_MIN_CREDITS_GLOBAL,
        spread: true,
        modelForStats: modelName,
        extractCredit: (v) => (v as ImageGenResult).credit,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: hooks.refreshImpl,
        ctx: hooks.ctx,
      },
    )
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: hooks.logType === 'mcp' ? 'mcp:generate_image' : modelName,
      status: 200,
      startedAt,
      logType: hooks.logType,
      credit: value.credit,
      ctx: hooks.ctx,
    })
    return { result: value, uid: account.uid, realm: account.realm }
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError ? 503 : isClientBadRequest(error) ? 400 : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? pool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? providerId,
      model: hooks.logType === 'mcp' ? 'mcp:generate_image' : modelName,
      status,
      startedAt,
      logType: hooks.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: hooks.ctx,
    })
    throw error
  }
}

export async function runMediaImageEdit(
  env: Env,
  input: MediaImageEditInput,
  hooks: MediaExecutionHooks = {},
): Promise<{ result: ImageGenResult; uid: string; realm: MediaRealm }> {
  const startedAt = Date.now()
  const realm: ImageRealm = input.realm ?? 'global'
  const providerId = input.providerId ?? (realm === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id)
  const modelName = (input.model ?? '').trim() || defaultImageModelForRealm(realm, true)
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  let lastAccount: SelectedMediaAccount | undefined

  try {
    // 选号前串行把 http(s) URL 安全拉取并按魔数转码为 data URL，同时强制总解码字节上限（20 MiB）
    const rawImages = Array.isArray(input.image) ? input.image : [input.image]
    const normalized = await normalizeEditImageInputs(rawImages, input.mask, hooks.signal)
    const preparedInput: MediaImageEditInput = {
      ...input,
      image: normalized.images,
      ...(normalized.mask === undefined ? {} : { mask: normalized.mask }),
    }
    const { value, account } = await executeMediaWithFailover(
      env,
      [{ realm, providerId }],
      (acc) => editImage(imageAccountContext(acc, hooks.signal), env, preparedInput),
      {
        requireCredits: true,
        minCredits: realm === 'cn' ? MEDIA_IMAGE_MIN_CREDITS_CN : MEDIA_IMAGE_MIN_CREDITS_GLOBAL,
        spread: true,
        modelForStats: modelName,
        extractCredit: (v) => (v as ImageGenResult).credit,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: hooks.refreshImpl,
        ctx: hooks.ctx,
      },
    )
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: hooks.logType === 'mcp' ? 'mcp:edit_image' : modelName,
      status: 200,
      startedAt,
      logType: hooks.logType,
      credit: value.credit,
      ctx: hooks.ctx,
    })
    return { result: value, uid: account.uid, realm: account.realm }
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError ? 503 : isClientBadRequest(error) ? 400 : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? pool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? providerId,
      model: hooks.logType === 'mcp' ? 'mcp:edit_image' : modelName,
      status,
      startedAt,
      logType: hooks.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: hooks.ctx,
    })
    throw error
  }
}

function isVideoRiskControlFailure(task: VideoTaskResult | undefined): boolean {
  return task?.status === 'failed' && /risk control|moderation|content policy|safety system/i.test(task.error ?? '')
}

export async function runMediaVideoSubmit(
  env: Env,
  input: {
    prompt: string
    model?: string
    realm?: string | null
    seconds?: number
    aspectRatio?: string
    resolution?: string
    enableAudio?: boolean
    image?: string
    lastImage?: string
    referenceImages?: unknown
    referenceVideos?: unknown
    referenceAudios?: unknown
    wait?: boolean
    timeoutSeconds?: number
  },
  hooks: MediaExecutionHooks & { explicitRealm?: string | null } = {},
): Promise<{
  submitted: VideoSubmitResult
  completedTask?: VideoTaskResult
  uid: string
  realm: MediaRealm
  model: string
}> {
  const startedAt = Date.now()
  const resolved = await resolveVideoTargets(env, hooks.explicitRealm ?? input.realm, input.model)
  let targets = resolved.targets
  if (hooks.modelGuard !== undefined) {
    let firstDenied: Response | undefined
    targets = resolved.targets.filter((t) => {
      const candidateModel = resolved.bareModel || defaultVideoModelForRealm(t.realm)
      const denied = hooks.modelGuard!(t.realm, candidateModel)
      if (denied !== undefined && firstDenied === undefined) firstDenied = denied
      return denied === undefined
    })
    if (targets.length === 0) {
      throw new MediaModelForbiddenError(
        firstDenied ?? jsonError(403, '该 API Key 无权使用目标视频线路或模型', 'permission_error'),
      )
    }
  }
  const effectiveDefaultRealm = targets[0]?.realm ?? resolved.realm
  const modelName = resolved.bareModel || defaultVideoModelForRealm(effectiveDefaultRealm)
  const ledger = hooks.ledger ?? mediaTaskLedger
  const primaryPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(effectiveDefaultRealm))
  const conversationId = crypto.randomUUID()
  let lastAccount: SelectedMediaAccount | undefined

  let submitted: VideoSubmitResult
  let account: SelectedMediaAccount
  try {
    const res = await executeMediaWithFailover(
      env,
      targets,
      (acc) => {
        const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
        const accModel = resolved.bareModel || defaultVideoModelForRealm(acc.realm)
        return submitVideo(
          {
            uid: acc.uid,
            accessToken: acc.credential.accessToken,
            realm: acc.realm,
            conversationId,
            ...(enterpriseId ? { enterpriseId } : {}),
            ...(hooks.signal ? { signal: hooks.signal } : {}),
          },
          env,
          { ...input, model: accModel },
        )
      },
      {
        requireCredits: true,
        minCredits: MEDIA_VIDEO_MIN_CREDITS,
        spread: true,
        modelForStats: modelName,
        treat4xxAsBadRequest: true,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: hooks.refreshImpl,
        ctx: hooks.ctx,
      },
    )
    submitted = res.value
    account = res.account
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError ? 503 : isClientBadRequest(error) ? 400 : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? primaryPool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? resolved.providerId,
      model: hooks.logType === 'mcp' ? 'mcp:generate_video' : modelName,
      status,
      startedAt,
      logType: hooks.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: hooks.ctx,
    })
    throw error
  }

  let effectiveModel = resolved.bareModel || defaultVideoModelForRealm(account.realm)
  ledger.register({
    kind: 'video',
    taskId: submitted.taskId,
    uid: account.uid,
    realm: account.realm,
    providerId: account.providerId,
    model: effectiveModel,
    conversationId,
    ...(hooks.subkeyId ? { subkeyId: hooks.subkeyId } : {}),
  })

  if (!input.wait) {
    // 异步提交成功：记录请求日志与请求次数（积分待任务终态查询时幂等结算）
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: hooks.logType === 'mcp' ? 'mcp:generate_video' : effectiveModel,
      status: 200,
      startedAt,
      logType: hooks.logType,
      ctx: hooks.ctx,
    })
    return { submitted, uid: account.uid, realm: account.realm, model: effectiveModel }
  }

  const timeoutSec = typeof input.timeoutSeconds === 'number' && input.timeoutSeconds > 0
    ? Math.min(Math.trunc(input.timeoutSeconds), MAX_WAIT_TIMEOUT_SECONDS)
    : MAX_WAIT_TIMEOUT_SECONDS
  const deadline = Date.now() + timeoutSec * 1000
  const pollInterval = hooks.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS

  const pollUntilDone = async (taskId: string): Promise<VideoTaskResult | undefined> => {
    const firstDelay = hooks.pollIntervalMs !== undefined ? Math.min(1500, pollInterval) : 1500
    if (firstDelay > 0 && Date.now() + firstDelay <= deadline) {
      await sleepWithAbort(firstDelay, hooks.signal)
    }
    let current: VideoTaskResult | undefined
    while (Date.now() < deadline) {
      if (hooks.signal?.aborted) {
        throw hooks.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      }
      const queried = await runMediaVideoQuery(env, taskId, {
        ...hooks,
        ledger,
        // 轮询子步由外层合并或按完成结算，不在每次中间轮询刷屏重复 usage
        skipAuditLog: true,
      })
      current = queried.task
      if (current.status === 'completed' || current.status === 'failed') {
        break
      }
      if (Date.now() + pollInterval > deadline) break
      await sleepWithAbort(pollInterval, hooks.signal)
    }
    return current
  }

  let latestTask = await pollUntilDone(submitted.taskId)

  // wait=true 且调用方未锁定模型时，若首引擎（如可灵 v3）因内容风控拒绝（失败不扣积分），在真实开通的双域引擎间自动互为回退
  if (resolved.bareModel === '' && isVideoRiskControlFailure(latestTask)) {
    const fallbackChain: Array<{ model: string; targetRealms: RealmTarget[] }> = []
    if (effectiveModel !== CN_VIDEO_MODEL) {
      fallbackChain.push({ model: CN_VIDEO_MODEL, targetRealms: targets })
    } else {
      fallbackChain.push({ model: INTl_VIDEO_MODEL, targetRealms: targets })
    }
    for (const fb of fallbackChain) {
      if (hooks.signal?.aborted) {
        throw hooks.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      }
      if (Date.now() + 15_000 >= deadline) break
      const allowedTargets = hooks.modelGuard === undefined
        ? fb.targetRealms
        : fb.targetRealms.filter((t) => hooks.modelGuard!(t.realm, fb.model) === undefined)
      if (allowedTargets.length === 0) continue

      const fbConvId = crypto.randomUUID()
      let fbRes: FailoverSuccess<VideoSubmitResult>
      try {
        fbRes = await executeMediaWithFailover(
          env,
          allowedTargets,
          (acc) => {
            const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
            return submitVideo(
              {
                uid: acc.uid,
                accessToken: acc.credential.accessToken,
                realm: acc.realm,
                conversationId: fbConvId,
                ...(enterpriseId ? { enterpriseId } : {}),
                ...(hooks.signal ? { signal: hooks.signal } : {}),
              },
              env,
              { ...input, model: fb.model },
            )
          },
          {
            requireCredits: true,
            minCredits: MEDIA_VIDEO_MIN_CREDITS,
            spread: true,
            modelForStats: fb.model,
            treat4xxAsBadRequest: true,
            refreshImpl: hooks.refreshImpl,
            ctx: hooks.ctx,
          },
        )
      } catch (submitErr) {
        if (hooks.signal?.aborted || submitErr instanceof MediaCircuitError) throw submitErr
        // 仅在备选引擎建任务失败（未建任务、未扣分）时继续尝试下一个备选引擎
        continue
      }

      // 备选引擎一旦建任务成功，立即锁定归属与审计目标；后续轮询异常直接抛出，绝不吞错重复提交下一引擎
      submitted = fbRes.value
      account = fbRes.account
      effectiveModel = fb.model
      ledger.register({
        kind: 'video',
        taskId: submitted.taskId,
        uid: account.uid,
        realm: account.realm,
        providerId: account.providerId,
        model: effectiveModel,
        conversationId: fbConvId,
        ...(hooks.subkeyId ? { subkeyId: hooks.subkeyId } : {}),
      })
      latestTask = await pollUntilDone(submitted.taskId)
      if (!isVideoRiskControlFailure(latestTask)) break
    }
  }

  const billedInQuery = latestTask?.status === 'completed' && (latestTask.credit ?? 0) > 0
  const waitStatus = latestTask?.status === 'failed' ? 502 : latestTask?.status === 'completed' ? 200 : 202
  recordMediaAudit({
    env,
    pool: account.pool,
    uid: account.uid,
    providerId: account.providerId,
    model: hooks.logType === 'mcp' ? 'mcp:generate_video' : effectiveModel,
    status: waitStatus,
    startedAt,
    logType: hooks.logType,
    recordUsageEntry: !billedInQuery,
    ...(latestTask?.status === 'failed' && latestTask.error ? { errorText: latestTask.error } : {}),
    ctx: hooks.ctx,
  })
  return { submitted, completedTask: latestTask, uid: account.uid, realm: account.realm, model: effectiveModel }
}

export async function runMediaVideoQuery(
  env: Env,
  taskId: string,
  hooks: MediaExecutionHooks & {
    skipAuditLog?: boolean
    preferredRealm?: string
    explicitRealm?: string | null
  } = {},
): Promise<{ task: VideoTaskResult; uid: string; realm: MediaRealm; model: string; newlyBilled: boolean }> {
  const startedAt = Date.now()
  const ledger = hooks.ledger ?? mediaTaskLedger
  const owner = ledger.get('video', taskId)
  const explicit = normalizeExplicitRealm(hooks.explicitRealm)
  if (owner !== undefined) {
    if (
      (owner.subkeyId !== undefined && hooks.subkeyId !== undefined && owner.subkeyId !== hooks.subkeyId)
      || (explicit !== undefined && owner.realm !== explicit)
    ) {
      throw new TaskNotFoundError('视频', taskId)
    }
  }
  const probeTargets: RealmTarget[] = explicit !== undefined
    ? [{ realm: explicit, providerId: explicit === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id }]
    : buildDualRealmTargets(hooks.preferredRealm ?? 'global')

  const callQuery = (acc: SelectedMediaAccount): Promise<VideoTaskResult> => {
    const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
    return getVideoTask(
      {
        uid: acc.uid,
        accessToken: acc.credential.accessToken,
        realm: acc.realm,
        ...(owner?.conversationId ? { conversationId: owner.conversationId } : {}),
        ...(enterpriseId ? { enterpriseId } : {}),
        ...(hooks.signal ? { signal: hooks.signal } : {}),
      },
      env,
      taskId,
    )
  }

  const outcome = await ledger.pollShared('video', taskId, hooks.signal, async () => {
    if (owner !== undefined) {
      return await callSingleOwnerWithRefresh(env, owner, callQuery, hooks.refreshImpl)
    }
    return await probeAndAdoptTask(
      env,
      'video',
      taskId,
      probeTargets,
      ledger,
      defaultVideoModelForRealm(probeTargets[0]?.realm ?? 'global'),
      callQuery,
      hooks.refreshImpl,
    )
  })

  const activeOwner = ledger.get('video', taskId)
  const modelName = activeOwner?.model || defaultVideoModelForRealm(outcome.account.realm)
  let effectiveCredit = outcome.value.credit
  let newlyBilled = false

  if (outcome.value.status === 'completed') {
    if (effectiveCredit !== undefined && effectiveCredit > 0) {
      newlyBilled = ledger.claimBilling('video', taskId, effectiveCredit)
      if (newlyBilled) {
        if (typeof outcome.account.pool.noteSuccess === 'function') {
          const t = outcome.account.pool
            .noteSuccess(outcome.account.uid, Date.now(), undefined, modelName, effectiveCredit, true, startedAt)
            .catch(() => {})
          if (hooks.ctx !== undefined) hooks.ctx.waitUntil(t)
          else void t
        }
        recordMediaAudit({
          env,
          pool: outcome.account.pool,
          uid: outcome.account.uid,
          providerId: outcome.account.providerId,
          model: hooks.logType === 'mcp' ? 'mcp:get_video_task' : modelName,
          status: 200,
          startedAt,
          logType: hooks.logType,
          credit: effectiveCredit,
          recordUsageEntry: true,
          ctx: hooks.ctx,
        })
      }
    }
    if (effectiveCredit === undefined) {
      effectiveCredit = ledger.cachedCredit('video', taskId)
    }
  }

  if (!newlyBilled && !hooks.skipAuditLog) {
    // 非首次记账的轮询：记录面板日志供可观测排查，但不重复累加积分与计费台账
    recordMediaAudit({
      env,
      pool: outcome.account.pool,
      uid: outcome.account.uid,
      providerId: outcome.account.providerId,
      model: hooks.logType === 'mcp' ? 'mcp:get_video_task' : modelName,
      status: 200,
      startedAt,
      logType: hooks.logType,
      recordUsageEntry: false,
      ctx: hooks.ctx,
    })
  }

  const finalTask: VideoTaskResult = {
    ...outcome.value,
    credit: effectiveCredit,
  }
  return { task: finalTask, uid: outcome.account.uid, realm: outcome.account.realm, model: modelName, newlyBilled }
}

export function formatThreeDTaskPayload(
  jobId: string,
  state: ThreeDState,
  model: string,
  cachedCredit?: number,
): Record<string, unknown> {
  const effectiveModel = model || THREE_D_DEFAULT_MODEL
  const effectiveId = state.jobId || jobId
  const out: Record<string, unknown> = {
    id: effectiveId,
    job_id: effectiveId,
    object: '3d.task',
    status: state.status || 'SUBMITTED',
    model: effectiveModel,
  }
  if (state.requestId !== '') out.request_id = state.requestId
  if (state.resultUrl !== '') out.result_url = state.resultUrl
  if (state.resultFiles.length > 0) out.result_files = state.resultFiles
  if (Object.keys(state.rawResult).length > 0) out.raw_result = state.rawResult

  const credit = state.credit !== undefined && state.credit > 0 ? state.credit : cachedCredit
  if (credit !== undefined && credit > 0) {
    out.usage = { credit }
  }
  if (state.errorText !== '') {
    out.error = { message: state.errorText }
  }
  if (isThreeDSucceeded(state.status)) {
    out.hint = '3D 产物是腾讯云 COS 签名直链（约 24 小时有效），请尽快下载 GLB/OBJ 等文件保存。'
  } else if (!isThreeDDone(state.status)) {
    out.hint = '已提交。请使用 POST /v1/3d/tasks {"job_id":"…"} 或 MCP get_3d_task 按原 job_id 轮询进度，切勿重复提交。'
  }
  return out
}

export async function runMediaThreeDSubmit(
  env: Env,
  reqBody: Record<string, unknown>,
  options: {
    preferredRealm?: string
    explicitRealm?: string | null
  } & MediaExecutionHooks = {},
): Promise<{
  state: ThreeDState
  uid: string
  realm: 'cn' | 'global'
  model: string
  timedOutWaiting?: boolean
}> {
  const startedAt = Date.now()
  // 先本地严格校验参数约束（不通过直接抛错，零上游调用、不换号）
  const { model } = buildThreeDUpstreamBody(reqBody)
  const ledger = options.ledger ?? mediaTaskLedger

  const explicit = normalizeExplicitRealm(options.explicitRealm ?? (typeof reqBody.realm === 'string' ? reqBody.realm : ''))
  const targets: RealmTarget[] = explicit === 'cn'
    ? [{ realm: 'cn', providerId: DEFAULT_PROVIDER }]
    : explicit === 'global'
      ? [{ realm: 'global', providerId: WORKBUDDY_INTL.id }]
      : buildDualRealmTargets(options.preferredRealm ?? 'global')

  const primaryPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(targets[0]?.realm ?? 'global'))
  let lastAccount: SelectedMediaAccount | undefined

  let state: ThreeDState
  let account: SelectedMediaAccount
  try {
    const res = await executeMediaWithFailover(
      env,
      targets,
      async (acc) => {
        const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
        const domain = acc.credential.extras?.domain
        const out = await submitThreeDJob(
          {
            uid: acc.uid,
            accessToken: acc.credential.accessToken,
            realm: acc.realm,
            ...(domain ? { domain } : {}),
            ...(enterpriseId ? { enterpriseId } : {}),
          },
          env,
          reqBody,
          {
            ...options.threeDOptions,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          },
        )
        return out.state
      },
      {
        requireCredits: true,
        modelForStats: THREE_D_MODEL_ID,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: options.refreshImpl,
        ctx: options.ctx,
      },
    )
    state = res.value
    account = res.account
  } catch (error) {
    const status =
      error instanceof ThreeDNoCredentialError || error instanceof NoAvailableMediaAccountError
        ? 503
        : isClientBadRequest(error)
          ? 400
          : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? primaryPool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? (targets[0]?.providerId ?? WORKBUDDY_INTL.id),
      model: options.logType === 'mcp' ? 'mcp:generate_3d' : `${THREE_D_MODEL_ID}-${model}`,
      status,
      startedAt,
      logType: options.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: options.ctx,
    })
    throw error
  }

  if (state.jobId !== '') {
    ledger.register({
      kind: '3d',
      taskId: state.jobId,
      uid: account.uid,
      realm: account.realm,
      providerId: account.providerId,
      model,
      ...(options.subkeyId ? { subkeyId: options.subkeyId } : {}),
    })
  }

  const wantWait = reqBody.wait === true
  if (!wantWait || state.jobId === '' || isThreeDDone(state.status)) {
    let billedCredit: number | undefined
    if (isThreeDDone(state.status) && state.credit !== undefined && state.credit > 0) {
      if (state.jobId === '' || ledger.claimBilling('3d', state.jobId, state.credit)) {
        billedCredit = state.credit
        if (typeof account.pool.noteSuccess === 'function') {
          const t = account.pool
            .noteSuccess(account.uid, Date.now(), undefined, THREE_D_MODEL_ID, billedCredit, true, startedAt)
            .catch(() => {})
          if (options.ctx !== undefined) options.ctx.waitUntil(t)
          else void t
        }
      }
    }
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: options.logType === 'mcp' ? 'mcp:generate_3d' : `${THREE_D_MODEL_ID}-${model}`,
      status: 200,
      startedAt,
      logType: options.logType,
      credit: billedCredit,
      ctx: options.ctx,
    })
    return { state, uid: account.uid, realm: account.realm, model }
  }

  const rawTimeout = typeof reqBody.timeout_seconds === 'number' ? reqBody.timeout_seconds : MAX_WAIT_TIMEOUT_SECONDS
  const timeoutSec = rawTimeout > 0
    ? Math.min(Math.trunc(rawTimeout), MAX_WAIT_TIMEOUT_SECONDS)
    : MAX_WAIT_TIMEOUT_SECONDS
  const deadline = Date.now() + timeoutSec * 1000
  const pollInterval = options.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS

  const firstDelay = options.pollIntervalMs !== undefined ? Math.min(1500, pollInterval) : 1500
  if (firstDelay > 0 && Date.now() + firstDelay <= deadline) {
    await sleepWithAbort(firstDelay, options.signal)
  }

  let latest = state
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }
    const polled = await runMediaThreeDQuery(env, state.jobId, {
      ...options,
      ledger,
      skipAuditLog: true,
    })
    latest = polled.state
    if (isThreeDDone(latest.status)) {
      recordMediaAudit({
        env,
        pool: account.pool,
        uid: account.uid,
        providerId: account.providerId,
        model: options.logType === 'mcp' ? 'mcp:generate_3d' : `${THREE_D_MODEL_ID}-${model}`,
        status: 200,
        startedAt,
        logType: options.logType,
        recordUsageEntry: false,
        ctx: options.ctx,
      })
      return { state: latest, uid: account.uid, realm: account.realm, model }
    }
    if (Date.now() + pollInterval > deadline) break
    await sleepWithAbort(pollInterval, options.signal)
  }

  recordMediaAudit({
    env,
    pool: account.pool,
    uid: account.uid,
    providerId: account.providerId,
    model: options.logType === 'mcp' ? 'mcp:generate_3d' : `${THREE_D_MODEL_ID}-${model}`,
    status: 202,
    startedAt,
    logType: options.logType,
    recordUsageEntry: true,
    ctx: options.ctx,
  })
  return { state: latest, uid: account.uid, realm: account.realm, model, timedOutWaiting: true }
}

export async function runMediaThreeDQuery(
  env: Env,
  jobId: string,
  options: { preferredRealm?: string; explicitRealm?: string | null; skipAuditLog?: boolean } & MediaExecutionHooks = {},
): Promise<{
  state: ThreeDState
  uid: string
  realm: MediaRealm
  model: string
  newlyBilled: boolean
  cachedCredit?: number
}> {
  const startedAt = Date.now()
  const ledger = options.ledger ?? mediaTaskLedger
  const owner = ledger.get('3d', jobId)
  const explicit = normalizeExplicitRealm(options.explicitRealm)
  if (owner !== undefined) {
    if (
      (owner.subkeyId !== undefined && options.subkeyId !== undefined && owner.subkeyId !== options.subkeyId)
      || (explicit !== undefined && owner.realm !== explicit)
    ) {
      throw new TaskNotFoundError(' 3D ', jobId)
    }
  }
  const probeTargets: RealmTarget[] = explicit !== undefined
    ? [{ realm: explicit, providerId: explicit === 'cn' ? DEFAULT_PROVIDER : WORKBUDDY_INTL.id }]
    : buildDualRealmTargets(options.preferredRealm ?? 'global')

  const callQuery = async (acc: SelectedMediaAccount): Promise<ThreeDState> => {
    const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
    const domain = acc.credential.extras?.domain
    return await queryThreeDJob(
      {
        uid: acc.uid,
        accessToken: acc.credential.accessToken,
        realm: acc.realm,
        ...(domain ? { domain } : {}),
        ...(enterpriseId ? { enterpriseId } : {}),
      },
      env,
      jobId,
      {
        ...options.threeDOptions,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    )
  }

  const outcome = await ledger.pollShared('3d', jobId, options.signal, async () => {
    if (owner !== undefined) {
      return await callSingleOwnerWithRefresh(env, owner, callQuery, options.refreshImpl)
    }
    return await probeAndAdoptTask(
      env,
      '3d',
      jobId,
      probeTargets,
      ledger,
      THREE_D_DEFAULT_MODEL,
      callQuery,
      options.refreshImpl,
    )
  })

  const activeOwner = ledger.get('3d', jobId)
  const model = activeOwner?.model || THREE_D_DEFAULT_MODEL
  let newlyBilled = false

  if (isThreeDDone(outcome.value.status) && outcome.value.credit !== undefined && outcome.value.credit > 0) {
    newlyBilled = ledger.claimBilling('3d', jobId, outcome.value.credit)
    if (newlyBilled) {
      if (typeof outcome.account.pool.noteSuccess === 'function') {
        const t = outcome.account.pool
          .noteSuccess(outcome.account.uid, Date.now(), undefined, THREE_D_MODEL_ID, outcome.value.credit, true, startedAt)
          .catch(() => {})
        if (options.ctx !== undefined) options.ctx.waitUntil(t)
        else void t
      }
      recordMediaAudit({
        env,
        pool: outcome.account.pool,
        uid: outcome.account.uid,
        providerId: outcome.account.providerId,
        model: options.logType === 'mcp' ? 'mcp:get_3d_task' : `${THREE_D_MODEL_ID}-${model}`,
        status: 200,
        startedAt,
        logType: options.logType,
        credit: outcome.value.credit,
        recordUsageEntry: true,
        ctx: options.ctx,
      })
    }
  }

  const cachedCredit = ledger.cachedCredit('3d', jobId)

  if (!newlyBilled && !options.skipAuditLog) {
    recordMediaAudit({
      env,
      pool: outcome.account.pool,
      uid: outcome.account.uid,
      providerId: outcome.account.providerId,
      model: options.logType === 'mcp' ? 'mcp:get_3d_task' : `${THREE_D_MODEL_ID}-${model}`,
      status: 200,
      startedAt,
      logType: options.logType,
      recordUsageEntry: false,
      ctx: options.ctx,
    })
  }

  return {
    state: outcome.value,
    uid: outcome.account.uid,
    realm: outcome.account.realm,
    model,
    newlyBilled,
    ...(cachedCredit === undefined ? {} : { cachedCredit }),
  }
}

export async function runMediaSearch(
  env: Env,
  input: { query: string; count?: number; maxResults?: number; rerank?: boolean },
  options: { targets?: readonly RealmTarget[] } & MediaExecutionHooks = {},
): Promise<{ result: SearchResult; uid: string; realm: MediaRealm }> {
  const startedAt = Date.now()
  const targets = options.targets ?? buildDualRealmTargets('global')
  const primaryPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(targets[0]?.realm ?? 'global'))
  let lastAccount: SelectedMediaAccount | undefined

  try {
    const { value, account } = await executeMediaWithFailover(
      env,
      targets,
      (acc) => {
        const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
        return webSearch(
          {
            uid: acc.uid,
            accessToken: acc.credential.accessToken,
            realm: acc.realm,
            ...(enterpriseId ? { enterpriseId } : {}),
          },
          env,
          input,
        )
      },
      {
        requireCredits: false,
        modelForStats: 'web_search',
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: options.refreshImpl,
        ctx: options.ctx,
      },
    )
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: options.logType === 'mcp' ? 'mcp:web_search' : 'web_search',
      status: 200,
      startedAt,
      logType: options.logType,
      ctx: options.ctx,
    })
    return { result: value, uid: account.uid, realm: account.realm }
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError ? 503 : isClientBadRequest(error) ? 400 : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? primaryPool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? (targets[0]?.providerId ?? WORKBUDDY_INTL.id),
      model: options.logType === 'mcp' ? 'mcp:web_search' : 'web_search',
      status,
      startedAt,
      logType: options.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: options.ctx,
    })
    throw error
  }
}

export async function runMediaFetch(
  env: Env,
  input: { url: string; prompt?: string },
  options: { targets?: readonly RealmTarget[] } & MediaExecutionHooks = {},
): Promise<{ result: FetchResult; uid: string; realm: MediaRealm }> {
  const startedAt = Date.now()
  const targets = options.targets ?? buildDualRealmTargets('global')
  const primaryPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(targets[0]?.realm ?? 'global'))
  let lastAccount: SelectedMediaAccount | undefined

  try {
    const { value, account } = await executeMediaWithFailover(
      env,
      targets,
      (acc) => {
        const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
        return webFetch(
          {
            uid: acc.uid,
            accessToken: acc.credential.accessToken,
            realm: acc.realm,
            ...(enterpriseId ? { enterpriseId } : {}),
          },
          env,
          input,
        )
      },
      {
        requireCredits: false,
        modelForStats: 'web_fetch',
        stopRealmOnError: isFetchEdgeFault,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: options.refreshImpl,
        ctx: options.ctx,
      },
    )
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: options.logType === 'mcp' ? 'mcp:web_fetch' : 'web_fetch',
      status: 200,
      startedAt,
      logType: options.logType,
      ctx: options.ctx,
    })
    return { result: value, uid: account.uid, realm: account.realm }
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError ? 503 : isClientBadRequest(error) ? 400 : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? primaryPool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? (targets[0]?.providerId ?? WORKBUDDY_INTL.id),
      model: options.logType === 'mcp' ? 'mcp:web_fetch' : 'web_fetch',
      status,
      startedAt,
      logType: options.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: options.ctx,
    })
    throw error
  }
}

// ─────────────────────── 语音（TTS / ASR） ───────────────────────

function normalizeAudioModelName(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return fallback
  return trimmed.replace(/^(?:buddy|workbuddy|audio)[:/]/i, '') || fallback
}

export async function runMediaSpeech(
  env: Env,
  input: { text: string; voice: string; model?: string },
  options: { targets?: readonly RealmTarget[] } & MediaExecutionHooks = {},
): Promise<{ pcm: Uint8Array; uid: string; realm: MediaRealm; model: string }> {
  const startedAt = Date.now()
  const modelName = normalizeAudioModelName(input.model, TTS_DEFAULT_MODEL)
  const targets = options.targets ?? buildDualRealmTargets('cn')
  const primaryPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(targets[0]?.realm ?? 'cn'))
  let lastAccount: SelectedMediaAccount | undefined

  try {
    const { value, account } = await executeMediaWithFailover(
      env,
      targets,
      (acc) => {
        const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
        return speechToPcm(
          {
            uid: acc.uid,
            accessToken: acc.credential.accessToken,
            realm: acc.realm,
            ...(enterpriseId ? { enterpriseId } : {}),
          },
          env,
          { text: input.text, voice: input.voice, model: modelName, signal: options.signal },
        )
      },
      {
        requireCredits: false,
        modelForStats: modelName,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: options.refreshImpl,
        ctx: options.ctx,
      },
    )
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: options.logType === 'mcp' ? 'mcp:tts' : modelName,
      status: 200,
      startedAt,
      logType: options.logType,
      ctx: options.ctx,
    })
    return { pcm: value.pcm, uid: account.uid, realm: account.realm, model: modelName }
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError
      ? 503
      : error instanceof AudioRequestError
        ? error.httpStatus
        : isClientBadRequest(error)
          ? 400
          : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? primaryPool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? (targets[0]?.providerId ?? DEFAULT_PROVIDER),
      model: options.logType === 'mcp' ? 'mcp:tts' : modelName,
      status,
      startedAt,
      logType: options.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: options.ctx,
    })
    throw error
  }
}

export async function runMediaTranscribe(
  env: Env,
  input: { audio: Uint8Array; filename: string; mime: string; model?: string },
  options: { targets?: readonly RealmTarget[] } & MediaExecutionHooks = {},
): Promise<{ text: string; uid: string; realm: MediaRealm; model: string }> {
  const startedAt = Date.now()
  const modelName = normalizeAudioModelName(input.model, ASR_DEFAULT_MODEL)
  const targets = options.targets ?? buildDualRealmTargets('cn')
  const primaryPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(targets[0]?.realm ?? 'cn'))
  let lastAccount: SelectedMediaAccount | undefined

  try {
    const { value, account } = await executeMediaWithFailover(
      env,
      targets,
      (acc) => {
        const enterpriseId = acc.credential.extras?.enterpriseId || acc.credential.extras?.enterprise_id
        return transcribeAudio(
          {
            uid: acc.uid,
            accessToken: acc.credential.accessToken,
            realm: acc.realm,
            ...(enterpriseId ? { enterpriseId } : {}),
          },
          env,
          { audio: input.audio, filename: input.filename, mime: input.mime, signal: options.signal },
        )
      },
      {
        requireCredits: false,
        modelForStats: modelName,
        onAttempt: (acc) => {
          lastAccount = acc
        },
        refreshImpl: options.refreshImpl,
        ctx: options.ctx,
      },
    )
    recordMediaAudit({
      env,
      pool: account.pool,
      uid: account.uid,
      providerId: account.providerId,
      model: options.logType === 'mcp' ? 'mcp:asr' : modelName,
      status: 200,
      startedAt,
      logType: options.logType,
      ctx: options.ctx,
    })
    return { text: value, uid: account.uid, realm: account.realm, model: modelName }
  } catch (error) {
    const status = error instanceof NoAvailableMediaAccountError
      ? 503
      : error instanceof AudioRequestError
        ? error.httpStatus
        : isClientBadRequest(error)
          ? 400
          : 502
    recordMediaAudit({
      env,
      pool: lastAccount?.pool ?? primaryPool,
      uid: lastAccount?.uid ?? 'unassigned',
      providerId: lastAccount?.providerId ?? (targets[0]?.providerId ?? DEFAULT_PROVIDER),
      model: options.logType === 'mcp' ? 'mcp:asr' : modelName,
      status,
      startedAt,
      logType: options.logType,
      errorText: error instanceof Error ? error.message : String(error),
      ctx: options.ctx,
    })
    throw error
  }
}

function audioErrorResponse(error: unknown): Response {
  if (error instanceof AudioRequestError) {
    return jsonError(error.httpStatus, error.message, error.httpStatus === 413 ? 'payload_too_large' : 'invalid_request')
  }
  return mapMediaErrorToResponse(error)
}

export function filterTargetsByAllowedRealms(
  targets: readonly RealmTarget[],
  allowedRealms: ReadonlySet<MediaRealm> | undefined,
): RealmTarget[] {
  if (allowedRealms === undefined) return [...targets]
  const filtered = targets.filter((t) => allowedRealms.has(t.realm))
  if (filtered.length === 0) {
    throw new MediaModelForbiddenError(
      jsonError(403, '该 API Key 无权使用当前请求的线路', 'permission_error'),
    )
  }
  return filtered
}

async function resolveRealmTargets(
  env: Env,
  url: URL,
  bodyRealm?: unknown,
  defaultPreferred?: MediaRealm,
  allowedRealms?: ReadonlySet<MediaRealm>,
): Promise<RealmTarget[]> {
  const raw = url.searchParams.get('realm') ?? (typeof bodyRealm === 'string' ? bodyRealm : undefined)
  const explicit = normalizeExplicitRealm(raw)
  let targets: RealmTarget[]
  if (explicit === 'cn') targets = [{ realm: 'cn', providerId: DEFAULT_PROVIDER }]
  else if (explicit === 'global') targets = [{ realm: 'global', providerId: WORKBUDDY_INTL.id }]
  else {
    const preferred = defaultPreferred ?? ((await resolveDefaultMediaRealm(env)) === 'cn' ? 'cn' : 'global')
    targets = buildDualRealmTargets(preferred)
  }
  return filterTargetsByAllowedRealms(targets, allowedRealms)
}

/** `POST /v1/audio/speech`（OpenAI 兼容 TTS） */
export async function handleAudioSpeech(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { allowedRealms?: ReadonlySet<MediaRealm> },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const text = typeof body.input === 'string' ? body.input.trim() : ''
  if (text === '') return jsonError(400, 'input 不能为空', 'invalid_request')
  const voice = typeof body.voice === 'string' && body.voice.trim() !== '' ? body.voice.trim() : TTS_DEFAULT_VOICE
  const model = typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : undefined
  const format = typeof body.response_format === 'string' && body.response_format.trim() !== ''
    ? body.response_format.trim().toLowerCase()
    : 'wav'
  if (format !== 'wav' && format !== 'pcm') {
    return jsonError(
      400,
      'response_format 只支持 wav 或 pcm：上游不提供 MP3，返回 MP3 头配 PCM 数据会让所有播放器都打不开。',
      'unsupported_audio_format',
    )
  }

  const url = new URL(request.url)
  let targets: RealmTarget[]
  try {
    targets = await resolveRealmTargets(env, url, body.realm, 'cn', options?.allowedRealms)
  } catch (error) {
    return audioErrorResponse(error)
  }
  try {
    const { pcm, realm } = await runMediaSpeech(
      env,
      { text, voice, ...(model === undefined ? {} : { model }) },
      { targets, ctx, signal: request.signal },
    )
    const bytes = format === 'wav' ? pcmToWav(pcm) : pcm
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': format === 'wav' ? 'audio/wav' : 'audio/pcm',
        'content-length': String(bytes.byteLength),
        'x-router-realm': realm,
        'cache-control': 'no-store',
      },
    })
  } catch (error) {
    return audioErrorResponse(error)
  }
}

/** `POST /v1/audio/transcriptions`（OpenAI 兼容 ASR） */
export async function handleAudioTranscriptions(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { allowedRealms?: ReadonlySet<MediaRealm> },
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return jsonError(400, 'content-type 必须是 multipart/form-data', 'invalid_request')
  }

  let bytes: Uint8Array
  try {
    bytes = await readBytesCapped(request, ASR_REQUEST_MAX_BYTES)
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return jsonError(413, '音频超过 3 MiB 上限', 'payload_too_large')
    }
    return jsonError(400, '读取请求体失败', 'invalid_request')
  }

  let part: ReturnType<typeof parseAudioMultipart>
  try {
    part = parseAudioMultipart(bytes, contentType)
  } catch (error) {
    return audioErrorResponse(error)
  }

  const url = new URL(request.url)
  let targets: RealmTarget[]
  try {
    targets = await resolveRealmTargets(env, url, part.realm, 'cn', options?.allowedRealms)
  } catch (error) {
    return audioErrorResponse(error)
  }
  try {
    const { text, realm } = await runMediaTranscribe(
      env,
      {
        audio: part.data,
        filename: part.filename,
        mime: part.mime,
        ...(part.model === undefined ? {} : { model: part.model }),
      },
      { targets, ctx, signal: request.signal },
    )
    if (part.responseFormat === 'text') {
      return new Response(text, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-router-realm': realm,
          'cache-control': 'no-store',
        },
      })
    }
    return json({ text, realm })
  } catch (error) {
    return audioErrorResponse(error)
  }
}

// ─────────────────────── REST HTTP Handlers（供 src/index.ts 一行转发） ───────────────────────

async function parseJsonObjectBody(
  request: Request,
  limit = MAX_REQUEST_BYTES,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const parsed = await readJsonCapped(request, limit)
    if (parsed === null || parsed === undefined || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, response: jsonError(400, '请求体必须是合法的 JSON 对象', 'invalid_request') }
    }
    return { ok: true, body: parsed as Record<string, unknown> }
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return { ok: false, response: jsonError(413, error.message, 'payload_too_large') }
    }
    return { ok: false, response: jsonError(400, '请求体不是合法 JSON', 'invalid_request') }
  }
}

function mapMediaErrorToResponse(error: unknown, fallbackNoAccountMsg?: string): Response {
  if (error instanceof MediaModelForbiddenError) {
    return error.response
  }
  if (error instanceof ImageRequestError) {
    return jsonError(400, redactThreeDSecrets(error.message), 'invalid_request')
  }
  if (error instanceof MediaCircuitError) {
    return sessionDeadCircuitResponse(error.provider, (error.until - Date.now()) / 1000)
  }
  if (error instanceof NoAvailableMediaAccountError) {
    return jsonError(503, fallbackNoAccountMsg ?? error.message, 'no_available_account')
  }
  if (error instanceof ThreeDNoCredentialError) {
    return jsonError(503, error.message, 'three_d_credential_missing')
  }
  if (error instanceof TaskOwnerGoneError || error instanceof TaskNotFoundError) {
    return jsonError(404, error.message, 'task_not_found')
  }
  if (error instanceof UpstreamError) {
    if (isClientBadRequest(error)) {
      return jsonError(400, redactThreeDSecrets(error.message), 'invalid_request')
    }
    if (error.httpStatus === 429 || error.kind === 'rate_limited') {
      return jsonError(429, redactThreeDSecrets(error.message), 'rate_limit_error')
    }
    return jsonError(502, redactThreeDSecrets(error.message), 'upstream_error')
  }
  const msg = redactThreeDSecrets(error instanceof Error ? error.message : String(error))
  return jsonError(502, msg, 'upstream_error')
}

const IMAGE_B64_MAX_BYTES = 30 * 1024 * 1024
/** MCP `return_image: true` 视觉回传单张最大字节（4 MiB，防 Workers 内存与对话上下文膨胀）。 */
export const MCP_RETURN_IMAGE_MAX_BYTES = 4 * 1024 * 1024
const MCP_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** 取回受信任 COS 直链字节（供 response_format=b64_json 与 MCP return_image 使用）。 */
export async function fetchAllowedMediaBytes(rawUrl: string, maxBytes = IMAGE_B64_MAX_BYTES): Promise<Uint8Array> {
  if (!isAllowedMediaProxyUrl(rawUrl)) {
    throw new Error('图片直链不在受信任的 COS 域名白名单内')
  }
  const res = await fetch(rawUrl, {
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`拒绝跟随媒体重定向（HTTP ${res.status}）`)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const lenHeader = res.headers.get('content-length')
  if (lenHeader !== null && Number(lenHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`图片超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`)
  }
  if (res.body === null) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) throw new Error(`图片超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`)
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) {
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`图片超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`)
      }
      chunks.push(value)
    }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** 安全下载受信任 COS 图片并按魔数编码为 MCP `image` 块；超限/失败/非支持 MIME 时返回 undefined（由调用方降级为纯文本 URL）。 */
export async function fetchAllowedImageAsBase64(
  rawUrl: string,
  maxBytes = MCP_RETURN_IMAGE_MAX_BYTES,
): Promise<{ data: string; mimeType: string } | undefined> {
  try {
    const bytes = await fetchAllowedMediaBytes(rawUrl, maxBytes)
    const mimeType = sniffImageMime(bytes)
    if (mimeType === undefined || !MCP_INLINE_IMAGE_MIMES.has(mimeType)) return undefined
    return { data: bytesToBase64(bytes), mimeType }
  } catch {
    return undefined
  }
}

async function buildImageResponseItems(
  images: readonly GeneratedImageItem[],
  wantsB64: boolean,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for (const img of images) {
    const base: Record<string, unknown> = {}
    if (img.size !== undefined) base.size = img.size
    if (img.revised_prompt !== undefined) base.revised_prompt = img.revised_prompt
    if (wantsB64) {
      let b64 = img.b64_json
      if ((b64 === undefined || b64 === '') && img.url !== '') {
        try {
          b64 = bytesToBase64(await fetchAllowedMediaBytes(img.url))
        } catch (err) {
          console.warn(
            '[images] response_format=b64_json 取图失败，保留直链：',
            err instanceof Error ? err.message : String(err),
          )
        }
      }
      if (b64 !== undefined && b64 !== '') out.push({ b64_json: b64, ...base })
      else if (img.url !== '') out.push({ url: img.url, ...base })
    } else if (img.url !== '') {
      out.push({ url: img.url, ...base })
    } else if (img.b64_json !== undefined && img.b64_json !== '') {
      out.push({ b64_json: img.b64_json, ...base })
    }
  }
  return out
}

const IMAGE_RESERVED_BODY_KEYS = new Set([
  'prompt', 'model', 'size', 'n', 'image', 'mask', 'response_format', 'quality', 'style',
  'background', 'seed', 'negative_prompt', 'input_fidelity', 'output_format', 'output_compression',
  'moderation', 'realm',
])

interface ParsedImageCommon {
  prompt: string
  size: string
  n?: number
  quality?: string
  responseFormat?: string
  style?: string
  background?: string
  seed?: number
  negativePrompt?: string
  outputFormat?: string
  outputCompression?: number
  moderation?: string
  extra?: Record<string, unknown>
}

function parseImageCommonParams(
  body: Record<string, unknown>,
): { ok: true; params: ParsedImageCommon } | { ok: false; response: Response } {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (prompt === '') return { ok: false, response: jsonError(400, 'prompt 必填', 'invalid_request') }

  if (body.size !== undefined && typeof body.size !== 'string') {
    return { ok: false, response: jsonError(400, 'size 必须是字符串，如 1024x1024', 'invalid_request') }
  }
  const sizeCheck = normalizeImageSize(typeof body.size === 'string' ? body.size : undefined)
  if (!sizeCheck.ok) return { ok: false, response: jsonError(400, sizeCheck.message, 'invalid_request') }

  const countCheck = normalizeImageCount(body.n)
  if (!countCheck.ok) return { ok: false, response: jsonError(400, countCheck.message, 'invalid_request') }
  const n = body.n === undefined ? undefined : countCheck.n

  const str = (key: string): string | undefined => {
    const v = body[key]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
  }
  const num = (key: string): number | undefined => {
    const v = body[key]
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined
  }
  const extra: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body)) {
    if (IMAGE_RESERVED_BODY_KEYS.has(k) || v === undefined) continue
    extra[k] = v
  }
  const responseFormat = str('response_format')
  const quality = str('quality')
  const style = str('style')
  const background = str('background')
  const seed = num('seed')
  const negativePrompt = str('negative_prompt')
  const outputFormat = str('output_format')
  const outputCompression = num('output_compression')
  const moderation = str('moderation')
  return {
    ok: true,
    params: {
      prompt,
      size: sizeCheck.size,
      ...(n === undefined ? {} : { n }),
      ...(quality === undefined ? {} : { quality }),
      ...(responseFormat === undefined ? {} : { responseFormat }),
      ...(style === undefined ? {} : { style }),
      ...(background === undefined ? {} : { background }),
      ...(seed === undefined ? {} : { seed }),
      ...(negativePrompt === undefined ? {} : { negativePrompt }),
      ...(outputFormat === undefined ? {} : { outputFormat }),
      ...(outputCompression === undefined ? {} : { outputCompression }),
      ...(moderation === undefined ? {} : { moderation }),
      ...(Object.keys(extra).length === 0 ? {} : { extra }),
    },
  }
}

/** `POST /v1/images/generations` */
export async function handleImageGenerations(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { modelGuard?: (realm: MediaRealm, model: string) => Response | undefined },
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? ''
  if (/^multipart\/form-data/i.test(contentType)) {
    return jsonError(400, '文生图请用 application/json（multipart 只用于图生图 /v1/images/edits）', 'invalid_request')
  }
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const common = parseImageCommonParams(body)
  if (!common.ok) return common.response
  const { params } = common

  const url = new URL(request.url)
  const requestedRealm = url.searchParams.get('realm') ?? (typeof body.realm === 'string' ? body.realm.trim() : undefined)
  let target: ResolvedImageTarget
  try {
    target = await resolveImageTarget(
      env,
      normalizeExplicitRealm(requestedRealm),
      typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : undefined,
      false,
    )
  } catch (error) {
    return mapMediaErrorToResponse(error)
  }
  const guarded = options?.modelGuard?.(target.realm, target.model)
  if (guarded !== undefined) return guarded

  try {
    const { result: r, realm } = await runMediaImageGeneration(
      env,
      {
        ...params,
        model: target.model,
        realm: target.realm,
        providerId: target.providerId,
      },
      { ctx, signal: request.signal },
    )
    if (r.images.length === 0) {
      return jsonError(502, '上游返回成功但没有图片（响应里 data 为空）', 'upstream_error')
    }
    const wantsB64 = (params.responseFormat ?? '').toLowerCase() === 'b64_json'
    const data = await buildImageResponseItems(r.images, wantsB64)
    if (data.length === 0) {
      return jsonError(502, '上游返回成功但没有图片（响应里 data 为空）', 'upstream_error')
    }
    return json({
      created: r.created,
      realm,
      data,
      ...(r.credit === undefined ? {} : { usage: { credit: r.credit } }),
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的生图账号（请先在面板登录国际版或国内版账号）')
  }
}

/** `POST /v1/images/edits`（支持 application/json 与 OpenAI SDK 的 multipart/form-data） */
export async function handleImageEdits(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { modelGuard?: (realm: MediaRealm, model: string) => Response | undefined },
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? ''
  let body: Record<string, unknown>
  if (/^multipart\/form-data/i.test(contentType)) {
    let bytes: Uint8Array
    try {
      bytes = await readBytesCapped(request, MAX_REQUEST_BYTES)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return jsonError(413, error.message, 'payload_too_large')
      }
      return jsonError(400, '读取请求体失败', 'invalid_request')
    }
    try {
      const part = parseImageEditMultipart(bytes, contentType)
      body = { ...part.fields, image: part.images, ...(part.mask === undefined ? {} : { mask: part.mask }) }
    } catch (error) {
      if (error instanceof ImageRequestError) {
        return jsonError(400, error.message, 'invalid_request')
      }
      return jsonError(400, 'multipart 请求体解析失败', 'invalid_request')
    }
  } else {
    const parsed = await parseJsonObjectBody(request)
    if (!parsed.ok) return parsed.response
    body = parsed.body
  }

  const common = parseImageCommonParams(body)
  if (!common.ok) return common.response
  const { params } = common

  const rawImage = body.image
  const images: string[] = Array.isArray(rawImage)
    ? rawImage.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
    : typeof rawImage === 'string' && rawImage.trim() !== ''
      ? [rawImage.trim()]
      : []

  if (images.length === 0) {
    return jsonError(
      400,
      'image 必填。支持公网 http(s) 图片 URL（网关自动安全拉取转码）或 `data:image/...;base64,...`。',
      'invalid_request',
    )
  }
  if (images.length > 16) {
    return jsonError(400, '一次最多提交 16 张输入图', 'invalid_request')
  }
  const localImg = images.find((x) => looksLikeLocalImagePath(x))
  if (localImg !== undefined) {
    return jsonError(
      400,
      'image 不能是本机文件路径（远端网关无法读取本地盘）。请先压缩（建议长边 ≤ 1536px JPEG）编码为 `data:image/jpeg;base64,...` 再传，或传上一轮 generate_image/edit_image 返回的公网图片 URL。',
      'invalid_request',
    )
  }
  const bad = images.find((x) => !/^(https?:\/\/|data:image\/)/i.test(x))
  if (bad !== undefined) {
    return jsonError(
      400,
      'image 必须是公网 http(s) URL（网关自动安全拉取转码）或 `data:image/...;base64,...`。',
      'invalid_request',
    )
  }
  const mask = typeof body.mask === 'string' && body.mask.trim() !== '' ? body.mask.trim() : undefined
  if (mask !== undefined && looksLikeLocalImagePath(mask)) {
    return jsonError(
      400,
      'mask 不能是本机文件路径。请编码为 `data:image/png;base64,...` 或传公网图片 URL。',
      'invalid_request',
    )
  }
  if (mask !== undefined && !/^(https?:\/\/|data:image\/)/i.test(mask)) {
    return jsonError(400, 'mask 必须是公网 http(s) URL 或 `data:image/...;base64,...`', 'invalid_request')
  }
  const inputFidelity = typeof body.input_fidelity === 'string' && body.input_fidelity.trim() !== ''
    ? body.input_fidelity.trim()
    : undefined

  const url = new URL(request.url)
  const requestedRealm = url.searchParams.get('realm') ?? (typeof body.realm === 'string' ? body.realm.trim() : undefined)
  let target: ResolvedImageTarget
  try {
    target = await resolveImageTarget(
      env,
      normalizeExplicitRealm(requestedRealm),
      typeof body.model === 'string' && body.model.trim() !== '' ? body.model.trim() : undefined,
      true,
    )
  } catch (error) {
    return mapMediaErrorToResponse(error)
  }
  const guarded = options?.modelGuard?.(target.realm, target.model)
  if (guarded !== undefined) return guarded

  try {
    const { result: r, realm } = await runMediaImageEdit(
      env,
      {
        ...params,
        image: images,
        model: target.model,
        realm: target.realm,
        providerId: target.providerId,
        ...(mask === undefined ? {} : { mask }),
        ...(inputFidelity === undefined ? {} : { inputFidelity }),
      },
      { ctx, signal: request.signal },
    )
    if (r.images.length === 0) return jsonError(502, '上游返回成功但没有图片', 'upstream_error')
    const wantsB64 = (params.responseFormat ?? '').toLowerCase() === 'b64_json'
    const data = await buildImageResponseItems(r.images, wantsB64)
    if (data.length === 0) return jsonError(502, '上游返回成功但没有图片', 'upstream_error')
    return json({
      created: r.created,
      realm,
      data,
      ...(r.credit === undefined ? {} : { usage: { credit: r.credit } }),
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的生图账号（请先在面板登录国际版或国内版账号）')
  }
}

/** `POST /v1/videos/generations` */
export async function handleVideoGenerations(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { subkeyId?: string; modelGuard?: (realm: MediaRealm, model: string) => Response | undefined },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const url = new URL(request.url)
  const explicitRealm = normalizeExplicitRealm(
    url.searchParams.get('realm') ?? (typeof body.realm === 'string' ? body.realm : undefined),
  )

  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (prompt === '') return jsonError(400, 'prompt 必填', 'invalid_request')

  const pickImage = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
  const firstImage = pickImage(body.image)
  const lastImage = pickImage(body.last_image)
  for (const [name, imgUrl] of [['image', firstImage], ['last_image', lastImage]] as const) {
    if (imgUrl !== undefined && !/^(https?:\/\/|data:image\/)/i.test(imgUrl)) {
      return jsonError(400, `${name} 必须是 http(s) URL 或 \`data:image/...;base64,...\`。`, 'invalid_request')
    }
  }

  try {
    const { submitted, completedTask, realm } = await runMediaVideoSubmit(
      env,
      {
        prompt,
        ...(typeof body.model === 'string' && body.model !== '' ? { model: body.model } : {}),
        ...(typeof body.seconds === 'number' ? { seconds: body.seconds } : {}),
        ...(typeof body.aspect_ratio === 'string' && body.aspect_ratio !== ''
          ? { aspectRatio: body.aspect_ratio }
          : {}),
        ...(typeof body.resolution === 'string' && body.resolution !== ''
          ? { resolution: body.resolution }
          : {}),
        ...(typeof body.enable_audio === 'boolean' ? { enableAudio: body.enable_audio } : {}),
        ...(firstImage === undefined ? {} : { image: firstImage }),
        ...(lastImage === undefined ? {} : { lastImage }),
        ...(body.reference_images === undefined ? {} : { referenceImages: body.reference_images }),
        ...(body.reference_videos === undefined ? {} : { referenceVideos: body.reference_videos }),
        ...(body.reference_audios === undefined ? {} : { referenceAudios: body.reference_audios }),
        ...(typeof body.wait === 'boolean' ? { wait: body.wait } : {}),
        ...(typeof body.timeout_seconds === 'number' ? { timeoutSeconds: body.timeout_seconds } : {}),
      },
      {
        explicitRealm,
        ctx,
        signal: request.signal,
        ...(options?.subkeyId ? { subkeyId: options.subkeyId } : {}),
        ...(options?.modelGuard ? { modelGuard: options.modelGuard } : {}),
      },
    )

    if (completedTask !== undefined) {
      const r = completedTask
      return json({
        id: r.taskId,
        object: 'video',
        realm,
        status: r.status,
        ...(r.urls.length === 0 ? {} : { data: r.urls.map((u) => ({ url: u })) }),
        ...(r.durationSeconds === undefined ? {} : { seconds: r.durationSeconds }),
        ...(r.credit === undefined ? {} : { usage: { credit: r.credit } }),
        ...(r.error === undefined ? {} : { error: { message: r.error } }),
        ...(r.status === 'completed'
          ? { hint: '视频是签名直链（约 12 小时有效），需要请立即下载。' }
          : {}),
      })
    }

    return json({
      id: submitted.taskId,
      object: 'video',
      realm,
      status: submitted.status,
      hint:
        '已提交。用 POST /v1/videos/tasks {"task_id":"…"} 或 GET /v1/videos/<task_id> 查状态，通常 60–120 秒出片。'
        + '⚠️ 涉政 / 真实领导人 / 敏感事件等题材会被上游内容审核拒绝（返回 failed 与原因，不扣积分）；'
        + '普通题材（动物 / 静物 / 风景）不受影响。',
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的视频生成账号（请先在面板登录国内版或国际版账号）')
  }
}

/** `POST /v1/videos/tasks` */
export async function handleVideoTasks(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { subkeyId?: string },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const rawId = typeof body.task_id === 'string' && body.task_id.trim() !== ''
    ? body.task_id
    : typeof body.id === 'string'
      ? body.id
      : ''
  const taskId = rawId.trim()
  if (taskId === '') return jsonError(400, 'task_id 必填', 'invalid_request')

  const url = new URL(request.url)
  const explicitRealm = normalizeExplicitRealm(
    url.searchParams.get('realm') ?? (typeof body.realm === 'string' ? body.realm : undefined),
  )
  const preferredRealm = explicitRealm ?? await resolveDefaultMediaRealm(env)

  try {
    const { task: r, realm } = await runMediaVideoQuery(env, taskId, {
      preferredRealm,
      explicitRealm,
      ctx,
      signal: request.signal,
      ...(options?.subkeyId ? { subkeyId: options.subkeyId } : {}),
    })
    return json({
      id: r.taskId,
      object: 'video',
      realm,
      status: r.status,
      ...(r.urls.length === 0 ? {} : { data: r.urls.map((u) => ({ url: u })) }),
      ...(r.durationSeconds === undefined ? {} : { seconds: r.durationSeconds }),
      ...(r.credit === undefined ? {} : { usage: { credit: r.credit } }),
      ...(r.error === undefined ? {} : { error: { message: r.error } }),
      ...(r.status === 'completed'
        ? { hint: '视频是签名直链（约 12 小时有效），需要请立即下载。' }
        : {}),
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的视频生成账号（请先在面板登录国内版或国际版账号）')
  }
}

/** `GET /v1/videos/:task_id` */
export async function handleVideoGetById(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  taskIdOverride?: string,
  options?: { subkeyId?: string },
): Promise<Response> {
  const url = new URL(request.url)
  const rawFromPath = url.pathname.startsWith('/v1/videos/')
    ? decodeURIComponent(url.pathname.slice('/v1/videos/'.length))
    : ''
  const taskId = (taskIdOverride ?? rawFromPath).trim()
  if (taskId === '' || taskId === 'generations' || taskId === 'tasks' || taskId.includes('/')) {
    return jsonError(400, 'task_id 必填且格式必须合法', 'invalid_request')
  }

  const explicitRealm = normalizeExplicitRealm(url.searchParams.get('realm'))
  const preferredRealm = explicitRealm ?? await resolveDefaultMediaRealm(env)

  try {
    const { task: r, realm } = await runMediaVideoQuery(env, taskId, {
      preferredRealm,
      explicitRealm,
      ctx,
      signal: request.signal,
      ...(options?.subkeyId ? { subkeyId: options.subkeyId } : {}),
    })
    return json({
      id: r.taskId,
      object: 'video',
      realm,
      status: r.status,
      ...(r.urls.length === 0 ? {} : { data: r.urls.map((u) => ({ url: u })) }),
      ...(r.durationSeconds === undefined ? {} : { seconds: r.durationSeconds }),
      ...(r.credit === undefined ? {} : { usage: { credit: r.credit } }),
      ...(r.error === undefined ? {} : { error: { message: r.error } }),
      ...(r.status === 'completed'
        ? { hint: '视频是签名直链（约 12 小时有效），需要请立即下载。' }
        : {}),
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的视频生成账号（请先在面板登录国内版或国际版账号）')
  }
}

/** `POST /v1/3d/generations` */
export async function handleThreeDGenerations(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { subkeyId?: string; allowedRealms?: ReadonlySet<MediaRealm> },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request, THREE_D_MAX_BODY_BYTES)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  try {
    buildThreeDUpstreamBody(body)
  } catch (validationErr) {
    return jsonError(
      400,
      validationErr instanceof Error ? validationErr.message : String(validationErr),
      'invalid_request',
    )
  }

  const url = new URL(request.url)
  const explicitRealm = normalizeExplicitRealm(
    url.searchParams.get('realm') ?? (typeof body.realm === 'string' ? body.realm : undefined),
  )
  const preferredRealm = explicitRealm ?? await resolveDefaultMediaRealm(env)
  let effectiveExplicitRealm: MediaRealm | undefined = explicitRealm
  if (options?.allowedRealms !== undefined) {
    if (explicitRealm !== undefined && !options.allowedRealms.has(explicitRealm)) {
      return jsonError(403, '该 API Key 无权使用当前请求的 3D 线路', 'permission_error')
    }
    if (explicitRealm === undefined) {
      const hasCn = options.allowedRealms.has('cn')
      const hasGlobal = options.allowedRealms.has('global')
      if (!hasCn && !hasGlobal) {
        return jsonError(403, '该 API Key 无权使用任何 3D 线路', 'permission_error')
      }
      if (hasCn && !hasGlobal) effectiveExplicitRealm = 'cn'
      else if (hasGlobal && !hasCn) effectiveExplicitRealm = 'global'
    }
  }

  try {
    const { state, realm, model, timedOutWaiting } = await runMediaThreeDSubmit(env, body, {
      preferredRealm,
      explicitRealm: effectiveExplicitRealm,
      ctx,
      signal: request.signal,
      ...(options?.subkeyId ? { subkeyId: options.subkeyId } : {}),
    })
    const cachedCredit = state.jobId !== '' ? mediaTaskLedger.cachedCredit('3d', state.jobId) : undefined
    const payload = { ...formatThreeDTaskPayload(state.jobId, state, model, cachedCredit), realm }
    return json(payload, timedOutWaiting ? 202 : 200)
  } catch (error) {
    if (request.signal.aborted) {
      return new Response(null, { status: 499 })
    }
    return mapMediaErrorToResponse(error)
  }
}

/** `POST /v1/3d/tasks` */
export async function handleThreeDTasks(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { subkeyId?: string },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request, 64 * 1024)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const rawId = typeof body.job_id === 'string' && body.job_id.trim() !== ''
    ? body.job_id
    : typeof body.id === 'string' && body.id.trim() !== ''
      ? body.id
      : typeof body.task_id === 'string'
        ? body.task_id
        : ''
  const jobId = rawId.trim()
  if (jobId === '') return jsonError(400, 'job_id 必填', 'invalid_request')

  const url = new URL(request.url)
  const explicitRealm = normalizeExplicitRealm(
    url.searchParams.get('realm') ?? (typeof body.realm === 'string' ? body.realm : undefined),
  )
  const preferredRealm = explicitRealm ?? await resolveDefaultMediaRealm(env)

  try {
    const { state, realm, model, cachedCredit } = await runMediaThreeDQuery(env, jobId, {
      preferredRealm,
      explicitRealm,
      ctx,
      signal: request.signal,
      ...(options?.subkeyId ? { subkeyId: options.subkeyId } : {}),
    })
    return json({ ...formatThreeDTaskPayload(jobId, state, model, cachedCredit), realm })
  } catch (error) {
    return mapMediaErrorToResponse(error)
  }
}

/** `GET /v1/3d/{job_id}` */
export async function handleThreeDJobGet(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  jobIdOverride?: string,
  options?: { subkeyId?: string },
): Promise<Response> {
  const url = new URL(request.url)
  const rawFromPath = url.pathname.startsWith('/v1/3d/')
    ? decodeURIComponent(url.pathname.slice('/v1/3d/'.length))
    : ''
  const jobId = (jobIdOverride ?? rawFromPath).trim()
  if (jobId === '' || jobId === 'generations' || jobId === 'tasks' || jobId.includes('/')) {
    return jsonError(400, 'job_id 必填且格式必须合法', 'invalid_request')
  }

  const explicitRealm = normalizeExplicitRealm(url.searchParams.get('realm'))
  const preferredRealm = explicitRealm ?? await resolveDefaultMediaRealm(env)
  try {
    const { state, realm, model, cachedCredit } = await runMediaThreeDQuery(env, jobId, {
      preferredRealm,
      explicitRealm,
      ctx,
      signal: request.signal,
      ...(options?.subkeyId ? { subkeyId: options.subkeyId } : {}),
    })
    return json({ ...formatThreeDTaskPayload(jobId, state, model, cachedCredit), realm })
  } catch (error) {
    return mapMediaErrorToResponse(error)
  }
}

/** `POST /v1/search` */
export async function handleSearch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { allowedRealms?: ReadonlySet<MediaRealm> },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const query = typeof body.query === 'string' ? body.query.trim() : ''
  if (query === '') return jsonError(400, 'query 不能为空', 'invalid_request_error')

  const countRaw = body.count ?? body.max_results
  const maxResults = typeof countRaw === 'number' && countRaw > 0 ? Math.min(countRaw, 20) : 5
  const rerank = typeof body.rerank === 'boolean' ? body.rerank : true

  const url = new URL(request.url)
  try {
    const targets = await resolveRealmTargets(env, url, body.realm, undefined, options?.allowedRealms)
    const { result: r, realm } = await runMediaSearch(
      env,
      { query, count: maxResults, rerank },
      { targets, ctx, signal: request.signal },
    )
    return json({
      query: r.query,
      realm,
      results: r.results,
      ...(r.total === undefined ? {} : { total_results: r.total }),
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的搜索凭据（请先登录国内或国际版账号）')
  }
}

/** `POST /v1/fetch` */
export async function handleFetch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { allowedRealms?: ReadonlySet<MediaRealm> },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const target = typeof body.url === 'string' ? body.url.trim() : ''
  if (!/^https?:\/\//i.test(target)) {
    return jsonError(400, 'url 必须是 http(s) 绝对地址', 'invalid_request_error')
  }
  const prompt = typeof body.prompt === 'string' && body.prompt.trim() !== '' ? body.prompt.trim() : undefined

  const url = new URL(request.url)
  try {
    const targets = await resolveRealmTargets(env, url, body.realm, undefined, options?.allowedRealms)
    const { result: r, realm } = await runMediaFetch(
      env,
      { url: target, ...(prompt === undefined ? {} : { prompt }) },
      { targets, ctx, signal: request.signal },
    )
    return json({ url: r.url, title: r.title, content: r.content, realm })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的抓取凭据（请先登录国内或国际版账号）')
  }
}

/** `POST /v1/tools/search_fetch`：先检索，再抓取前 N 条结果正文。 */
export async function handleSearchFetch(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  options?: { allowedRealms?: ReadonlySet<MediaRealm> },
): Promise<Response> {
  const parsed = await parseJsonObjectBody(request)
  if (!parsed.ok) return parsed.response
  const { body } = parsed

  const query = typeof body.query === 'string' ? body.query.trim() : ''
  if (query === '') return jsonError(400, 'query 不能为空', 'invalid_request_error')
  const countRaw = body.max_results
  const maxResults = typeof countRaw === 'number' && countRaw > 0 ? Math.min(countRaw, 20) : 5
  const topRaw = body.fetch_top_n
  const topN = typeof topRaw === 'number' && topRaw > 0 ? Math.min(Math.floor(topRaw), 3) : 1
  const prompt = typeof body.prompt === 'string' && body.prompt.trim() !== '' ? body.prompt.trim() : undefined

  const url = new URL(request.url)
  try {
    const targets = await resolveRealmTargets(env, url, body.realm, undefined, options?.allowedRealms)
    const { result: search, realm } = await runMediaSearch(
      env,
      { query, count: maxResults, rerank: true },
      { targets, ctx, signal: request.signal },
    )
    const pages: Array<{ url: string; title: string; content: string; error?: string }> = []
    for (const item of search.results.slice(0, topN)) {
      try {
        const { result } = await runMediaFetch(
          env,
          { url: item.url, ...(prompt === undefined ? {} : { prompt }) },
          { targets, ctx, signal: request.signal },
        )
        pages.push({ url: result.url, title: result.title || item.title, content: result.content })
      } catch (error) {
        pages.push({
          url: item.url,
          title: item.title,
          content: '',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({
      query: search.query,
      realm,
      results: search.results,
      pages,
      ...(search.total === undefined ? {} : { total_results: search.total }),
    })
  } catch (error) {
    return mapMediaErrorToResponse(error, '没有可用的检索凭据（请先登录国内或国际版账号）')
  }
}
