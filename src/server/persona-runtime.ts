/**
 * Node.js 侧「按账号独立设备令牌供给（Persona Broker）」运行时管理器。
 *
 * 适用三端：Linux 服务器 / 安卓 chroot Linux / Windows 本机。
 * - 默认关闭，须通过 `DEVICE_TOKEN_PERSONA_BROKER=1` 或管理 API 持久化显式开启；
 * - 配置优先级：持久化存储（`systemPersonaBrokerConfig`）> 环境变量 > 默认值；
 * - 开启时自动将 `<dataDir>/persona-device-tokens/` 写入按号 `<bareUid>.txt`，
 *   并与既有 `DEVICE_TOKEN_FILE` reader 组合成复合 reader（优先按号目录，不静默破坏用户原配置）；
 * - 代理出口复用 `cn-proxy.ts` 的零依赖 `fetchViaHttpConnectProxy`；显式代理协议/格式不受支持时
 *   **Fail-Closed 暂停申领**（绝不回退直连造成令牌签发 IP 与聊天出口 IP 漂移）；
 * - 严格按号隔离仅作用于**已成功生成专属令牌**的账号（尚未拿到专属令牌的账号在拿到前继续沿用原有来源，
 *   避免开启开关瞬间切断全池有效令牌造成裸奔）；
 * - 全局严格串行调度：任意时刻最多一轮 `ensureTokens` 在跑，配置热变更在当前轮结束后串行补跑，
 *   杜绝多实例并发写 `stateFile` 覆盖 K28 或旧任务回调清掉新定时器；
 * - 严禁打印或返回任何完整 K28、`token_b`、`fKey` 或 `v3:` 令牌正文。
 */

import path from 'node:path'
import {
  parsePersonaUidList,
  resolvePersonaBrokerEnabled,
  resolvePersonaRefreshMs,
  resolveStrictAccountIsolation,
  type Env,
} from '../env.js'
import {
  PERSONA_REFRESH_DEFAULT_MS,
  PERSONA_REFRESH_MAX_MS,
  PERSONA_REFRESH_MIN_MS,
  registerPersonaBrokerController,
  type PersonaAccountStatus,
  type PersonaBrokerActionResult,
  type PersonaBrokerConfig,
  type PersonaBrokerConfigPatch,
  type PersonaBrokerStatus,
} from '../gateway/persona-broker.js'
import {
  clearExpiredAccountPushed,
  configureStrictAccountIsolation,
  normalizeBuddyUid,
  registerDeviceTokenFileReader,
  registerDeviceTokenPersonaSummary,
  type DeviceTokenFileReader,
  type DeviceTokenPersonaSummary,
} from '../upstream/device-token.js'
import { fetchViaHttpConnectProxy, redactProxyUrl } from './cn-proxy.js'
import { createCompositeFileReader, createFileReader } from './device-token-node.js'
import { TuringPersonaBroker } from './turing-persona-broker.js'

export interface NodePersonaRuntimeOptions {
  env: Env
  databasePath: string
  /** 只读获取国内版 Buddy 活跃（非 disabled）账号 UID 列表（绝不发起上游请求）。 */
  listCnBuddyUids: () => Promise<string[]>
  /** 读取持久化覆盖配置。 */
  readStoredConfig: () => Promise<Partial<PersonaBrokerConfig> | undefined>
  /** 写入持久化覆盖配置（传 `null` 删除覆盖恢复环境变量）。 */
  writeStoredConfig: (patch: Partial<PersonaBrokerConfig> | null) => Promise<Partial<PersonaBrokerConfig> | undefined>
  /** 用户通过 `DEVICE_TOKEN_FILE` 配置的原有 reader（若有）。 */
  envFileReader?: DeviceTokenFileReader
  /** 可选自定义 fetchImpl（供离线单测 mock 图灵服务端）。 */
  fetchImpl?: typeof fetch
  /** 可选自定义 sleep（供单测加速）。 */
  sleepImpl?: (ms: number) => Promise<void>
  /** 可选自定义时钟（供单测确定性校验）。 */
  now?: () => number
}

export interface NodePersonaRuntime {
  label: string
  outDir: string
  stateFile: string
  getStatus: () => Promise<PersonaBrokerStatus>
  dispose: () => void
}

interface ResolvedProxy {
  mode: PersonaBrokerStatus['proxyMode']
  label: string
  url?: URL
  /** 代理显式配置但不可用/不受支持时的 Fail-Closed 错误（存在时严禁发起任何图灵直连请求）。 */
  failClosedError?: string
}

const PERSONA_SEED_FRESH_MS = 10 * 60 * 1000
const PERSONA_MAX_UIDS = 256
const PERSONA_MAX_PROXY_LEN = 512
const PERSONA_SAFE_UID_RE = /^[A-Za-z0-9_-]{1,64}$/

function validatePersonaProxyUrl(raw: string): string | undefined {
  if (raw.length > PERSONA_MAX_PROXY_LEN) {
    return `proxyUrl 长度不能超过 ${PERSONA_MAX_PROXY_LEN} 字节`
  }
  if (!raw) return undefined
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return 'proxyUrl 仅支持 http:// 或 https:// 协议'
    }
    return undefined
  } catch {
    return 'proxyUrl 不是合法的 URL'
  }
}

function resolveProxySelection(
  storedProxy: string | undefined,
  env: Env,
): ResolvedProxy {
  const customStored = storedProxy !== undefined ? storedProxy.trim() : undefined
  const envPersona = env.DEVICE_TOKEN_PERSONA_PROXY?.trim() || ''
  const envCn = env.CN_UPSTREAM_PROXY?.trim() || ''

  let raw = ''
  let sourceMode: 'custom' | 'cn_proxy' | 'direct' = 'direct'
  if (customStored === '') {
    // 持久化显式保存为空串时视为用户主动清空自定义代理，不静默回落到 env 代理
    return { mode: 'direct', label: '直连' }
  } else if (customStored !== undefined) {
    raw = customStored
    sourceMode = 'custom'
  } else if (envPersona !== '') {
    raw = envPersona
    sourceMode = 'custom'
  } else if (envCn !== '') {
    raw = envCn
    sourceMode = 'cn_proxy'
  }

  if (!raw) return { mode: 'direct', label: '直连' }
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      const msg = `代理协议 ${parsed.protocol} 不受支持（仅支持 http:// 或 https://）；为避免令牌签发 IP 漂移，已 Fail-Closed 暂停图灵申领（不回退直连）`
      console.warn(`⚠️ [persona-broker] ${msg}：${redactProxyUrl(raw)}`)
      return {
        mode: 'incompatible_fallback',
        label: `协议不支持(${parsed.protocol})，Fail-Closed 暂停申领`,
        failClosedError: msg,
      }
    }
    return {
      mode: sourceMode,
      label: `${sourceMode === 'cn_proxy' ? '复用国内出口 ' : ''}${redactProxyUrl(raw)}`,
      url: parsed,
    }
  } catch {
    const msg = '代理 URL 格式无效；为避免令牌签发 IP 漂移，已 Fail-Closed 暂停图灵申领（不回退直连）'
    console.warn(`⚠️ [persona-broker] ${msg}`)
    return {
      mode: 'incompatible_fallback',
      label: '代理格式无效，Fail-Closed 暂停申领',
      failClosedError: msg,
    }
  }
}

function buildEffectiveConfig(
  env: Env,
  stored: Partial<PersonaBrokerConfig> | undefined,
): {
  config: PersonaBrokerConfig
  configSource: PersonaBrokerStatus['configSource']
  proxy: ResolvedProxy
} {
  const hasAnyEnv =
    (env.DEVICE_TOKEN_PERSONA_BROKER?.trim() ?? '') !== '' ||
    (env.DEVICE_TOKEN_PERSONA_REFRESH_MS?.trim() ?? '') !== '' ||
    (env.DEVICE_TOKEN_PERSONA_PROXY?.trim() ?? '') !== '' ||
    (env.DEVICE_TOKEN_PERSONA_UIDS?.trim() ?? '') !== '' ||
    (env.DEVICE_TOKEN_STRICT_ACCOUNT?.trim() ?? '') !== ''
  const hasStored = stored !== undefined && Object.keys(stored).length > 0

  const enabled = stored?.enabled !== undefined ? stored.enabled : resolvePersonaBrokerEnabled(env)
  const strictAccountIsolation =
    stored?.strictAccountIsolation !== undefined
      ? stored.strictAccountIsolation
      : resolveStrictAccountIsolation(env)
  const refreshIntervalMs =
    stored?.refreshIntervalMs !== undefined
      ? stored.refreshIntervalMs
      : env.DEVICE_TOKEN_PERSONA_REFRESH_MS?.trim()
        ? resolvePersonaRefreshMs(env)
        : PERSONA_REFRESH_DEFAULT_MS
  const uids =
    stored?.uids !== undefined
      ? parsePersonaUidList(stored.uids)
      : parsePersonaUidList(env.DEVICE_TOKEN_PERSONA_UIDS)
  const proxy = resolveProxySelection(stored?.proxyUrl, env)

  return {
    config: {
      enabled,
      strictAccountIsolation,
      refreshIntervalMs,
      uids,
      proxyUrl: stored?.proxyUrl ?? env.DEVICE_TOKEN_PERSONA_PROXY?.trim() ?? '',
    },
    configSource: hasStored ? 'storage' : hasAnyEnv ? 'env' : 'default',
    proxy,
  }
}

function normalizeTargetUids(configured: string[], poolUids: string[]): string[] {
  const raw = configured.length > 0 ? configured : poolUids
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const bare = normalizeBuddyUid(item)
    if (!bare || seen.has(bare)) continue
    seen.add(bare)
    out.push(bare)
  }
  return out
}

function createProxiedFetch(proxyUrl: URL): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const targetUrl =
      input instanceof Request ? new URL(input.url) : input instanceof URL ? input : new URL(String(input))
    return fetchViaHttpConnectProxy(proxyUrl, targetUrl, init ?? {})
  }) as typeof fetch
}

/** 安装 Node.js 侧 Persona Broker 运行时并注册管理控制器。 */
export function installNodePersonaRuntime(opts: NodePersonaRuntimeOptions): NodePersonaRuntime {
  const dataDir = path.dirname(path.resolve(opts.databasePath))
  const stateFile = path.join(dataDir, 'persona-broker-state.json')
  const outDir = path.join(dataDir, 'persona-device-tokens')
  const nowFn = opts.now ?? (() => Date.now())

  let current = buildEffectiveConfig(opts.env, undefined)
  let labelText = ''
  let broker: TuringPersonaBroker | undefined
  let brokerReader: DeviceTokenFileReader | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let activeRound: Promise<{ attempted: boolean; fatalError?: string }> | undefined
  let roundAbort: AbortController | undefined
  let saveChain: Promise<unknown> = Promise.resolve()
  let pendingRunAfterCurrent = false
  let lastRoundAt = 0
  let nextRoundAt = 0
  let lastKnownUids: string[] = []
  /** 当前配置生命周期内已成功持有有效专属令牌的账号（严格隔离只对这批账号生效，只增不减）。 */
  const readyUids = new Set<string>()
  let disposed = false
  let applySeq = 0

  const hasEnvFile = Boolean(opts.envFileReader)

  const restoreFileReader = (): void => {
    registerDeviceTokenFileReader(opts.envFileReader)
  }

  const stopLoop = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    nextRoundAt = 0
  }

  const computeLabel = (): string =>
    current.config.enabled
      ? `按账号独立供给 (${Math.round(current.config.refreshIntervalMs / 1000)}s · ${current.proxy.label})`
      : ''

  /**
   * 同步严格隔离状态：严格隔离只覆盖「已持有有效专属令牌」的账号。
   * 停用时强制清空隔离状态，避免旧轮异步返回后误重开。
   */
  const syncStrictIsolation = (baseUids: string[]): void => {
    if (disposed || !current.config.enabled) {
      configureStrictAccountIsolation({ enabled: false, managedUids: [] })
      return
    }
    const strictReady = current.config.strictAccountIsolation
      ? baseUids.filter((u) => readyUids.has(u))
      : []
    configureStrictAccountIsolation({
      enabled: current.config.strictAccountIsolation,
      managedUids: strictReady,
    })
  }

  /**
   * 解析纳管目标账号列表。读取 DO 失败时保留上一次成功的 `lastKnownUids` 并向上抛 `PoolReadError`，
   * 绝不把「查询失败」当成「池里没账号」清空隔离集合（Fail-Open）或静默空转。
   */
  const fetchManagedUids = async (persist: boolean): Promise<string[]> => {
    if (current.config.uids.length > 0) {
      const uids = normalizeTargetUids(current.config.uids, [])
      if (persist) lastKnownUids = uids
      return uids
    }
    const poolUids = await opts.listCnBuddyUids()
    const uids = normalizeTargetUids([], poolUids)
    if (persist) lastKnownUids = uids
    return uids
  }

  const installReaderForEnabled = (): void => {
    if (!brokerReader) brokerReader = createFileReader(outDir)
    if (opts.envFileReader) {
      registerDeviceTokenFileReader(createCompositeFileReader(brokerReader, opts.envFileReader))
    } else {
      registerDeviceTokenFileReader(brokerReader)
    }
  }

  /** 启动或热应用时预填磁盘上已有的新鲜有效专属文件，重启后已纳管账号立即受严格隔离保护。 */
  const seedReadyUidsFromDisk = (uids: string[]): void => {
    if (!brokerReader) return
    const now = nowFn()
    for (const uid of uids) {
      try {
        const r = brokerReader(uid)
        const updatedAt = typeof r?.updatedAt === 'number' ? r.updatedAt : 0
        if (
          r &&
          r.perAccount &&
          r.token &&
          !r.error &&
          !r.stale &&
          updatedAt > 0 &&
          updatedAt <= now + 60_000 &&
          now - updatedAt <= PERSONA_SEED_FRESH_MS
        ) {
          readyUids.add(uid)
        }
      } catch {
        // 读取失败不预填，等首轮成功后再加入
      }
    }
  }

  const buildBroker = (): TuringPersonaBroker => {
    const fetchImpl =
      opts.fetchImpl ?? (current.proxy.url ? createProxiedFetch(current.proxy.url) : undefined)
    return new TuringPersonaBroker({
      stateFile,
      outDir,
      refreshIntervalMs: current.config.refreshIntervalMs,
      independentDeviceId: true,
      fetchImpl,
      sleepImpl: opts.sleepImpl,
      now: opts.now,
    })
  }

  const runRoundInternal = async (
    targetBroker: TuringPersonaBroker,
    roundSeq: number,
    signal: AbortSignal,
  ): Promise<{ attempted: boolean; fatalError?: string }> => {
    if (current.proxy.failClosedError) {
      return { attempted: false, fatalError: current.proxy.failClosedError }
    }
    let uids: string[]
    try {
      uids = await fetchManagedUids(true)
    } catch (err) {
      return {
        attempted: false,
        fatalError: `读取国内账号列表失败，本轮已跳过（保持上次隔离集合）：${err instanceof Error ? err.message : String(err)}`,
      }
    }
    if (disposed || !current.config.enabled || roundSeq !== applySeq || signal.aborted) {
      return { attempted: false }
    }
    syncStrictIsolation(uids)
    if (uids.length > 0) {
      const results = await targetBroker.ensureTokens(uids, { signal })
      if (disposed || !current.config.enabled || roundSeq !== applySeq || signal.aborted) {
        return { attempted: false }
      }
      const now = nowFn()
      for (const r of results) {
        if (r.ok && (r.fileWritten || (r.tokenLen ?? 0) > 0)) {
          readyUids.add(r.uid)
          // 清理已过期的历史按号内存推送占位，允许同账号新鲜 Persona 文件立即接管
          clearExpiredAccountPushed(r.uid, now)
        }
      }
      brokerReader?.clearCache?.()
      lastRoundAt = now
    }
    if (!disposed && current.config.enabled && roundSeq === applySeq && !signal.aborted) {
      syncStrictIsolation(uids)
    }
    return { attempted: true }
  }

  const scheduleNextTimer = (): void => {
    stopLoop()
    if (disposed || !current.config.enabled || !broker) return
    nextRoundAt = nowFn() + current.config.refreshIntervalMs
    timer = setTimeout(() => {
      timer = undefined
      nextRoundAt = 0
      if (disposed || !current.config.enabled) return
      if (activeRound) {
        // 上一轮尚未结束：顺延一个周期，绝不并发重入
        scheduleNextTimer()
        return
      }
      startRound()
    }, current.config.refreshIntervalMs)
    timer.unref?.()
  }

  /**
   * 启动一轮串行刷新。`activeRound` 的清理与后续调度全部收敛在此处，
   * 外部调用方不得在 `.finally` 里自行清 `activeRound` 或 `stopLoop`，避免旧任务误杀新调度。
   */
  const startRound = (): Promise<{ attempted: boolean; fatalError?: string }> => {
    if (activeRound) return activeRound
    if (disposed || !current.config.enabled || !broker) return Promise.resolve({ attempted: false })
    const b = broker
    const roundSeq = applySeq
    const ctrl = new AbortController()
    roundAbort = ctrl
    const p = runRoundInternal(b, roundSeq, ctrl.signal)
      .then(
        (outcome) => outcome,
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          const outcome = { attempted: false, fatalError: msg }
          if (!disposed) console.warn(`⚠️ [persona-broker] 刷新轮次异常：${msg}`)
          return outcome
        },
      )
      .finally(() => {
        if (roundAbort === ctrl) roundAbort = undefined
        activeRound = undefined
        if (disposed || !current.config.enabled) return
        if (pendingRunAfterCurrent) {
          pendingRunAfterCurrent = false
          // 配置在上一轮执行期间发生变更：用最新 broker 与配置串行补跑一轮
          startRound()
          return
        }
        scheduleNextTimer()
      })
    activeRound = p
    return p
  }

  const applyEffectiveConfig = async (
    stored: Partial<PersonaBrokerConfig> | undefined,
    runImmediately: boolean,
  ): Promise<void> => {
    if (disposed) return
    const seq = ++applySeq
    stopLoop()
    pendingRunAfterCurrent = false
    const nextConfig = buildEffectiveConfig(opts.env, stored)
    // 仅在停用或代理变更时中止在途图灵请求，避免仅修改刷新周期时浪费已发出的 8117 申领
    if (!nextConfig.config.enabled || nextConfig.proxy.url?.href !== current.proxy.url?.href || nextConfig.proxy.failClosedError !== current.proxy.failClosedError) {
      roundAbort?.abort()
      roundAbort = undefined
    }
    current = nextConfig
    labelText = computeLabel()

    if (!current.config.enabled) {
      broker = undefined
      lastKnownUids = []
      readyUids.clear()
      configureStrictAccountIsolation({ enabled: false, managedUids: [] })
      restoreFileReader()
      return
    }

    let uids: string[]
    try {
      uids = await fetchManagedUids(true)
    } catch (err) {
      console.warn(
        `⚠️ [persona-broker] 读取国内账号列表失败，暂时沿用上次纳管列表：${err instanceof Error ? err.message : String(err)}`,
      )
      uids = lastKnownUids
    }
    if (disposed || seq !== applySeq) return

    readyUids.clear()
    installReaderForEnabled()
    seedReadyUidsFromDisk(uids)
    syncStrictIsolation(uids)

    // 构建新 broker 实例前若旧轮仍在跑，TuringPersonaBroker.ensureTokens 开头也会 mergeDiskPersonas 合并最新落盘状态。
    const b = buildBroker()
    broker = b

    if (hasEnvFile) {
      console.log(
        'ℹ️ [persona-broker] 已启用复合文件热读：优先读取按号独立目录；严格隔离仅对已生成专属令牌的账号生效。',
      )
    }
    console.log(`ℹ️ [persona-broker] 按账号独立供给已启用（周期 ${Math.round(current.config.refreshIntervalMs / 1000)}s，出口：${current.proxy.label}）`)

    if (runImmediately) {
      if (activeRound) {
        pendingRunAfterCurrent = true
      } else {
        void startRound()
      }
    } else {
      scheduleNextTimer()
    }
  }

  /** 只读状态快照：不写 `lastKnownUids`、不改全局严格隔离配置；读取池列表失败时沿用 `lastKnownUids`。 */
  const getStatus = async (): Promise<PersonaBrokerStatus> => {
    let uids: string[]
    if (current.config.enabled) {
      try {
        uids = await fetchManagedUids(false)
      } catch {
        uids = lastKnownUids
      }
    } else {
      uids = current.config.uids.length > 0
        ? normalizeTargetUids(current.config.uids, [])
        : lastKnownUids
      if (uids.length === 0 && current.config.uids.length === 0) {
        try {
          uids = normalizeTargetUids([], await opts.listCnBuddyUids())
        } catch {
          uids = []
        }
      }
    }

    const accounts: PersonaAccountStatus[] =
      current.config.enabled && broker
        ? broker.getDesensitizedAccounts(uids, nowFn())
        : uids.map((uid) => ({
            uid,
            hasToken: false,
            tokenLen: 0,
            issuedAt: 0,
            updatedAt: 0,
            stale: false,
            expired: false,
            lastAction: 'pending' as const,
            lastError: '',
            k28Prefix: '',
            k28ExpiresAt: 0,
          }))

    const readyCount = accounts.filter((a) => a.hasToken && !a.expired && !a.stale).length
    return {
      supported: true,
      enabled: current.config.enabled,
      configSource: current.configSource,
      strictAccountIsolation: current.config.strictAccountIsolation,
      refreshIntervalMs: current.config.refreshIntervalMs,
      proxyMode: current.proxy.mode,
      proxyLabel: current.proxy.label,
      uidFilterMode: current.config.uids.length > 0 ? 'whitelist' : 'auto',
      configuredUids: [...current.config.uids],
      fileCoexistence: hasEnvFile ? 'composite_with_env_file' : 'standalone',
      fileCoexistenceNote: hasEnvFile
        ? '已与 DEVICE_TOKEN_FILE 组合：已生成专属令牌的账号读取 Persona 按号目录；未纳管账号继续回落原 DEVICE_TOKEN_FILE。'
        : '独立使用网关数据目录下的按号目录（persona-device-tokens）。',
      running: Boolean(activeRound),
      lastRoundAt,
      nextRoundAt,
      managedCount: accounts.length,
      readyCount,
      accounts,
    }
  }

  const saveConfigInner = async (patch: PersonaBrokerConfigPatch): Promise<PersonaBrokerActionResult> => {
    if (patch.resetToEnv === true) {
      await opts.writeStoredConfig(null)
      await applyEffectiveConfig(undefined, true)
      return { ok: true, status: await getStatus() }
    }

    const nextPatch: Partial<PersonaBrokerConfig> = {}
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        return { ok: false, statusCode: 400, error: 'enabled 必须是布尔值', status: await getStatus() }
      }
      nextPatch.enabled = patch.enabled
    }
    if (patch.strictAccountIsolation !== undefined) {
      if (typeof patch.strictAccountIsolation !== 'boolean') {
        return {
          ok: false,
          statusCode: 400,
          error: 'strictAccountIsolation 必须是布尔值',
          status: await getStatus(),
        }
      }
      nextPatch.strictAccountIsolation = patch.strictAccountIsolation
    }
    if (patch.refreshIntervalMs !== undefined) {
      if (
        typeof patch.refreshIntervalMs !== 'number' ||
        !Number.isInteger(patch.refreshIntervalMs) ||
        patch.refreshIntervalMs < PERSONA_REFRESH_MIN_MS ||
        patch.refreshIntervalMs > PERSONA_REFRESH_MAX_MS
      ) {
        return {
          ok: false,
          statusCode: 400,
          error: `refreshIntervalMs 必须是 ${PERSONA_REFRESH_MIN_MS}..${PERSONA_REFRESH_MAX_MS} 的整数`,
          status: await getStatus(),
        }
      }
      nextPatch.refreshIntervalMs = patch.refreshIntervalMs
    }
    if (patch.uids !== undefined) {
      const parsedUids = parsePersonaUidList(patch.uids)
      if (parsedUids.length > PERSONA_MAX_UIDS) {
        return {
          ok: false,
          statusCode: 400,
          error: `uids 最多允许 ${PERSONA_MAX_UIDS} 个账号`,
          status: await getStatus(),
        }
      }
      for (const u of parsedUids) {
        if (!PERSONA_SAFE_UID_RE.test(u)) {
          return {
            ok: false,
            statusCode: 400,
            error: `uid 格式非法：${u.slice(0, 32)}`,
            status: await getStatus(),
          }
        }
      }
      nextPatch.uids = parsedUids
    }
    if (patch.proxyUrl !== undefined) {
      if (typeof patch.proxyUrl !== 'string') {
        return { ok: false, statusCode: 400, error: 'proxyUrl 必须是字符串', status: await getStatus() }
      }
      const trimmedProxy = patch.proxyUrl.trim()
      const proxyErr = validatePersonaProxyUrl(trimmedProxy)
      if (proxyErr) {
        return { ok: false, statusCode: 400, error: proxyErr, status: await getStatus() }
      }
      nextPatch.proxyUrl = trimmedProxy
    }

    const updated = await opts.writeStoredConfig(nextPatch)
    await applyEffectiveConfig(updated, true)
    return { ok: true, status: await getStatus() }
  }

  /** 串行化并发配置写入，防止先后到达的 POST 交错写库或覆盖最新状态。 */
  const saveConfig = (patch: PersonaBrokerConfigPatch): Promise<PersonaBrokerActionResult> => {
    const run = saveChain.then(() => saveConfigInner(patch), () => saveConfigInner(patch))
    saveChain = run.catch(() => undefined)
    return run
  }

  const triggerRefresh = async (): Promise<PersonaBrokerActionResult> => {
    if (!current.config.enabled || !broker) {
      return {
        ok: false,
        statusCode: 400,
        error: '按账号独立令牌供给尚未启用，请先开启开关',
        status: await getStatus(),
      }
    }
    if (activeRound) {
      return {
        ok: false,
        statusCode: 409,
        busy: true,
        error: '上一轮刷新仍在进行中，请稍候',
        status: await getStatus(),
      }
    }
    const p = startRound()
    try {
      const outcome = await p
      if (!outcome.attempted || outcome.fatalError || (!current.config.enabled)) {
        return {
          ok: false,
          statusCode: outcome.fatalError ? (current.proxy.failClosedError ? 502 : 500) : 409,
          ...(outcome.fatalError ? { error: outcome.fatalError } : {}),
          status: await getStatus(),
        }
      }
      return { ok: true, status: await getStatus() }
    } catch (err) {
      return {
        ok: false,
        statusCode: 500,
        error: err instanceof Error ? err.message : String(err),
        status: await getStatus(),
      }
    }
  }

  /** 向全局 `device-token.ts` 提供纯 Persona 模式的脱敏聚合摘要（绝不含完整 K28 / token）。 */
  const getPersonaSummary = (): DeviceTokenPersonaSummary | undefined => {
    if (disposed || !current.config.enabled) return undefined
    const uids = lastKnownUids.length > 0 ? lastKnownUids : normalizeTargetUids(current.config.uids, [])
    const now = nowFn()
    if (!broker || uids.length === 0) {
      return {
        enabled: true,
        readyCount: 0,
        managedCount: uids.length,
        strictAccountIsolation: current.config.strictAccountIsolation,
        refreshIntervalMs: current.config.refreshIntervalMs,
      }
    }
    const accounts = broker.getDesensitizedAccounts(uids, now)
    const readyAccounts = accounts.filter((a) => a.hasToken && !a.expired && !a.stale)
    const freshPool = readyAccounts.length > 0 ? readyAccounts : accounts.filter((a) => a.hasToken && !a.expired)
    const latestUpdated = freshPool.reduce((acc, a) => Math.max(acc, a.updatedAt), 0)
    const latestIssued = freshPool.reduce((acc, a) => Math.max(acc, a.issuedAt), 0)
    const sampleLen = freshPool[0]?.tokenLen ?? 0
    return {
      enabled: true,
      readyCount: readyAccounts.length,
      managedCount: accounts.length,
      strictAccountIsolation: current.config.strictAccountIsolation,
      refreshIntervalMs: current.config.refreshIntervalMs,
      tokenPrefix: freshPool.length > 0 ? 'v3:' : '',
      tokenLen: sampleLen,
      updatedAt: latestUpdated,
      issuedAt: latestIssued > 0 ? latestIssued : undefined,
      stale: readyAccounts.length === 0 && freshPool.length > 0,
    }
  }

  registerDeviceTokenPersonaSummary(getPersonaSummary)

  // 启动时异步读取持久化覆盖并应用（不阻塞 HTTP listen）
  const initPromise = opts
    .readStoredConfig()
    .then((stored) => applyEffectiveConfig(stored, true))
    .catch((err) => {
      console.warn(
        `⚠️ [persona-broker] 读取持久化配置失败，已回落环境变量：${err instanceof Error ? err.message : String(err)}`,
      )
      return applyEffectiveConfig(undefined, true)
    })
  void initPromise

  registerPersonaBrokerController({
    getStatus: async () => {
      await initPromise.catch(() => undefined)
      return getStatus()
    },
    saveConfig: async (patch) => {
      await initPromise.catch(() => undefined)
      return saveConfig(patch)
    },
    triggerRefresh: async () => {
      await initPromise.catch(() => undefined)
      return triggerRefresh()
    },
  })

  const label = computeLabel()
  labelText = label

  return {
    get label() {
      return labelText
    },
    outDir,
    stateFile,
    getStatus: async () => {
      await initPromise.catch(() => undefined)
      return getStatus()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      applySeq += 1
      stopLoop()
      pendingRunAfterCurrent = false
      roundAbort?.abort()
      roundAbort = undefined
      broker = undefined
      readyUids.clear()
      labelText = ''
      registerPersonaBrokerController(undefined)
      registerDeviceTokenPersonaSummary(undefined)
      configureStrictAccountIsolation({ enabled: false, managedUids: [] })
      restoreFileReader()
    },
  }
}
