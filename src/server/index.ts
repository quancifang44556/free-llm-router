/**
 * Node.js HTTP 服务入口（适配 VPS / Linux 生产环境）。
 *
 * ## 职责与特性
 *
 * 1. **全链路 Web 标准桥接**：将 Node.js `http.IncomingMessage` 转换为 Web 标准 `Request`，
 *    无缝交给 `src/index.ts` 的 `fetch` 路由器处理。
 * 2. **零拷贝响应流式透传**：通过 `Readable.fromWeb(stream).pipe(res)` 直通 SSE 响应，
 *    完美适配长文本推理、流式思考和工具调用，杜绝缓冲与截断。
 * 3. **客户端断连即时传递**：监听连接关闭事件并触发 `AbortSignal`，防止客户端取消时上游无效空跑。
 * 4. **后台常驻 Cron 定时任务**：模拟 Cloudflare Cron Triggers，默认每整点分发任务，
 *    并在服务启动时自动从 SQLite 恢复未结任务（Alarm）。
 * 5. **优雅停机（Graceful Shutdown）**：捕获 SIGINT/SIGTERM，平稳关闭 HTTP 连接并落盘 SQLite。
 * 6. **面板静态资源 gzip**：Workers 由 Cloudflare 边缘自动压缩，Node 直连时没人压 ——
 *    主 bundle 约 500 KB，gzip 后约 160 KB。只压 `/panel/*` 的 200 响应并按路径缓存
 *   （内容在进程内不变）；API 与 SSE 一律原样透传（压缩会缓冲流式输出）。
 */

import http from 'node:http'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import {
  resolveWarmStartBalance,
  WARM_START_DELAY_MS,
  WARM_START_GAP_MS,
  WARM_START_STALE_MS,
  type Env,
} from '../env.js'
import { isDataPlaneAuthPath } from '../gateway/authz.js'
import { createNodeRuntime } from './env.js'
import { installNodeDeviceTokenRuntime, type NodeDeviceTokenRuntime } from './device-token-node.js'
import { installNodePersonaRuntime, type NodePersonaRuntime } from './persona-runtime.js'
import { installNodeSelfUpdateRuntime, type NodeSelfUpdateRuntime } from './self-update-node.js'
import { installUpstreamProxies, redactProxyUrl, type InstalledUpstreamProxies } from './cn-proxy.js'
import { isIpAllowedByLanAcl, parseLanAllowCidr } from './lan-acl.js'
import worker, { checkWarmBalanceEligibility, executeAccountBalanceRefresh } from '../index.js'

export interface ServerOptions {
  port?: number
  host?: string
  databasePath?: string
  autoCron?: boolean
  /** 启动后是否触发一次温和余额预热（默认跟随 `WARM_START_BALANCE` 环境变量，仅在 `autoCron: true` 时生效）。 */
  warmStartBalance?: boolean
  /** 启动温和预热的初始等待毫秒数（默认 `WARM_START_DELAY_MS` = 20000ms，单测可覆写）。 */
  warmStartDelayMs?: number
  /** 启动温和预热的账号间串行间隔毫秒数（默认 `WARM_START_GAP_MS` = 2000ms，单测可覆写）。 */
  warmStartGapMs?: number
  /** 是否信任反向代理追加的 `X-Forwarded-For`（见 {@link resolveClientIp}）。 */
  trustProxy?: boolean
  /** 本地桌面模式（精简 VPS 横幅并启用控制台友好退出）。 */
  localMode?: boolean
  /** 可选来源 IP/网段白名单（覆盖 `LAN_ALLOW_CIDR` 环境变量）。 */
  lanAllowCidr?: string
}

export interface WarmBalanceSweepOptions {
  /** 每两个账号之间的串行间隔毫秒数（默认 2000ms）。 */
  gapMs?: number
  /** 距上次余额采样超过该时长才刷新（默认 15 分钟）。 */
  staleMs?: number
  /** 当前时钟函数（便于单测确定性断言）。 */
  now?: () => number
  /** 停机信号（触发时立即中断等待与在途网络请求）。 */
  signal?: AbortSignal
  /** 停机状态探针。 */
  isStopped?: () => boolean
}

export interface WarmBalanceSweepResult {
  refreshed: number
  failed: number
  skipped: number
  aborted: boolean
}

/** 可被 `AbortSignal` 立即唤醒的温和延时，且 `unref()` 绝不阻止进程退出。 */
function interruptibleSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 启动后账号余额错峰温和预热（`warm_sweep`，对标 `v2.2.2` PR #21）。
 *
 * 仅针对池内启用（`!disabled && !needsRelogin`）、非静态 API Key、且距上次余额采样超过
 * `staleMs`（默认 15 分钟）的账号，按每号间隔 `gapMs`（默认 2 秒）串行刷新一次余额快照；
 * 遇到停机或 `signal` 中止立即中断，绝不阻塞 HTTP 启动或挂死退出流程。
 */
export async function runWarmBalanceSweep(
  env: Env,
  options: WarmBalanceSweepOptions = {},
): Promise<WarmBalanceSweepResult> {
  if (!resolveWarmStartBalance(env)) {
    return { refreshed: 0, failed: 0, skipped: 0, aborted: false }
  }
  const gapMs = Math.max(0, options.gapMs ?? WARM_START_GAP_MS)
  const staleMs = Math.max(0, options.staleMs ?? WARM_START_STALE_MS)
  const nowFn = options.now ?? Date.now
  const isStopped = (): boolean => Boolean(options.isStopped?.()) || Boolean(options.signal?.aborted)

  if (isStopped()) {
    return { refreshed: 0, failed: 0, skipped: 0, aborted: true }
  }

  let refreshed = 0
  let failed = 0
  let skipped = 0
  let attempted = 0

  const disabledProviders = new Set<string>()
  try {
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    for (const id of (await cnPool.getProviderSettings()).disabled) disabledProviders.add(id)
  } catch {
    // ignore
  }

  for (const realm of ['cn', 'global'] as const) {
    if (isStopped()) return { refreshed, failed, skipped, aborted: true }
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const snapshotNow = nowFn()
    const rawAccounts = await pool.listAccounts(realm, snapshotNow)
    // Fisher-Yates 随机洗牌副本，避免每次重启按固定账号序齐刷上游
    const accounts = [...rawAccounts]
    for (let i = accounts.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = accounts[i]!
      accounts[i] = accounts[j]!
      accounts[j] = tmp
    }
    const circuitOpenCache = new Map<string, boolean>()
    let buddyWarmFull = false

    for (const account of accounts) {
      if (isStopped()) return { refreshed, failed, skipped, aborted: true }
      const providerId = account.provider ?? 'buddy'
      if (disabledProviders.has(providerId) || (providerId === 'buddy' && buddyWarmFull)) {
        skipped += 1
        continue
      }

      // 跳过处于 12153 短窗止损熔断期的供应商账号，避免预热触碰上游风控
      let circuitOpen = circuitOpenCache.get(providerId)
      if (circuitOpen === undefined) {
        const probe = pool as {
          sessionDeadCircuitStatus?: (p: string, n: number) => Promise<{ active: boolean }>
        }
        circuitOpen =
          typeof probe.sessionDeadCircuitStatus === 'function'
            ? await probe.sessionDeadCircuitStatus(providerId, nowFn()).then((s) => Boolean(s?.active)).catch(() => false)
            : false
        circuitOpenCache.set(providerId, circuitOpen)
      }
      if (circuitOpen) {
        skipped += 1
        continue
      }

      const samples = Array.isArray(account.samples) ? account.samples : []
      const lastSampleAt = samples.length > 0 ? (samples[samples.length - 1]?.at ?? 0) : 0
      if (lastSampleAt > 0 && nowFn() - lastSampleAt <= staleMs) {
        skipped += 1
        continue
      }

      const eligible = await checkWarmBalanceEligibility(env, pool, account)
      if (eligible === undefined) {
        skipped += 1
        continue
      }

      if (attempted > 0 && gapMs > 0) {
        const cnJitter = providerId === 'buddy' ? Math.floor(Math.random() * Math.min(gapMs, 3_000)) : 0
        const slept = await interruptibleSleep(gapMs + cnJitter, options.signal)
        if (!slept || isStopped()) {
          return { refreshed, failed, skipped, aborted: true }
        }
      }
      if (isStopped()) return { refreshed, failed, skipped, aborted: true }

      if (providerId === 'buddy') {
        if (await pool.buddyPausedUntil?.(nowFn())) {
          skipped += 1
          continue
        }
        buddyWarmFull = await pool.buddyConservativeMode?.() === true
      }
      attempted += 1
      const outcome = await executeAccountBalanceRefresh(eligible, nowFn(), {
        signal: options.signal,
        logTag: 'warm',
      })
      if (isStopped()) return { refreshed, failed, skipped, aborted: true }
      if (outcome.ok) refreshed += 1
      else {
        failed += 1
        // 失败后立即失效同轮缓存，确保下一个同渠道账号立刻感知可能新触发的 12153 止损熔断
        circuitOpenCache.delete(providerId)
      }
    }
  }

  if (refreshed + failed > 0) {
    console.log(`🔥 [WarmSweep] 启动余额温和预热完成：刷新 ${refreshed} / 失败 ${failed} / 跳过 ${skipped}`)
  }
  return { refreshed, failed, skipped, aborted: false }
}

/**
 * 解析布尔型环境变量：`false/0/no/off` 为关，`true/1/yes/on` 为开，未设或其他值取默认。
 *
 * ⚠️ 此前 `AUTO_TASK_CRON` 只认字面量 `false`，写成 `0`、`no`、`False` 都会被当成「开启」，
 * 与用户的意图正好相反。
 */
export function envFlag(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase()
  if (['false', '0', 'no', 'off'].includes(v)) return false
  if (['true', '1', 'yes', 'on'].includes(v)) return true
  /**
   * 🔴 **写错要出声**（2026-10-21 审查补，配置健壮性专项）。
   *
   * 原来是静默回落：`TRUST_PROXY=ture`（漏个字母）→ 当成没设 → `false`。
   * 而 `TRUST_PROXY` 一错，反代下 `CF-Connecting-IP` 恒为反代 IP
   * ⇒ 子密钥的「来源 IP 白名单」把**所有**请求拒掉，用户只看到「密钥无效」。
   *
   * 区分「没设」（`undefined` / 空串，正常）与「设了但不认识」（多半是拼错）。
   */
  if (v !== '' && !['undefined', 'null'].includes(v)) {
    console.warn(
      `⚠️ [配置] 布尔开关的值 ${JSON.stringify(raw)} 不是 true/false，已按默认 ${fallback} 处理` +
        `（支持：true/1/yes/on、false/0/no/off）`,
    )
  }
  return fallback
}

/**
 * 确定客户端真实 IP，写进 `CF-Connecting-IP` 交给业务层（`gateway/authz.ts` 只认这个头）。
 *
 * ## ⚠️ 为什么必须由这里重写
 *
 * 在 Cloudflare 上，`CF-Connecting-IP` 由边缘强制覆盖，客户端伪造不了；
 * 但 Node 直接对外时，它只是一个**普通请求头**。原先原样透传 ⇒
 * 任何人带上 `CF-Connecting-IP: <白名单 IP>` 就能绕过子密钥的来源 IP 限制；
 * 而正常走 nginx / Caddy 反代的请求又不带这个头 ⇒ IP 为空，白名单把所有人都拒掉。
 *
 * ## 规则
 *
 * - 默认：用 TCP 连接的对端地址（不可伪造）；
 * - `TRUST_PROXY=true`（前面有自己的反代）：取 `X-Forwarded-For` **最右边**一项 ——
 *   那是你的反代追加的真实对端地址；左边的项客户端可以随便写，不能信。
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trustProxy: boolean,
): string {
  const normalize = (ip: string): string => {
    const t = ip.trim()
    return t.startsWith('::ffff:') ? t.slice(7) : t
  }
  if (trustProxy && forwardedFor !== undefined) {
    const joined = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor
    const parts = joined.split(',').map((p) => p.trim()).filter((p) => p !== '')
    const last = parts[parts.length - 1]
    if (last !== undefined) return normalize(last)
  }
  return normalize(remoteAddress ?? '')
}

/**
 * 对 SSE 响应立即刷出响应头并关闭 Nagle 算法。
 *
 * ## 为什么
 * Node 的 `Readable.fromWeb(body).pipe(res)` 要等**第一块数据**到达才真正写出响应头。
 * 而模型在「长思考」阶段可能十几秒都没有任何数据帧：客户端 / 反代 / 本地代理
 * 在这段时间里看不到任何响应头与字节，容易触发各自的空闲/响应头超时。
 *
 * 先 `flushHeaders()` 把 `200 + text/event-stream` 立刻发出去，再配合
 * `streamResponse` 的空闲 `: keepalive` 注释帧，保证等待期间连接上持续有字节。
 */
export function prepareSseResponse(res: http.ServerResponse, headers: Headers): void {
  const contentType = headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('text/event-stream')) return
  try {
    res.socket?.setNoDelay(true)
  } catch {
    // 某些测试桩/已关闭 socket 上忽略
  }
  res.flushHeaders()
}

/** 严格解析 `PORT`：只接受 1..65535 的纯十进制整数，非法即报错退出。 */
function strictPort(raw: string | undefined): number {
  const t = (raw ?? '').trim()
  if (t === '') return 11451
  if (!/^\d+$/.test(t)) {
    throw new Error(
      `PORT 配置非法：${JSON.stringify(raw)}。只接受 1-65535 的十进制整数（不接受 0x / 1e / 小数 / 多余字符）。`,
    )
  }
  const n = Number(t)
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`PORT 超出范围：${JSON.stringify(raw)}。只接受 1-65535。`)
  }
  return n
}

/** 进程级兜底是否已安装（只装一次，见 `startServer` 内的说明）。 */
let unhandledGuardInstalled = false

// 直接运行入口判定（node src/server/index.js 或打包后的 node dist/server.mjs）
const isDirectRun =
  !process.argv[1]?.includes('.test.') &&
  (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
    process.argv[1]?.endsWith('server.mjs') ||
    process.argv[1]?.endsWith('server.js'))

export function startServer(options: ServerOptions = {}) {
  /**
   * 🔴 **端口不能走 `parseInt`**（2026-10-21 审查补，配置健壮性专项）。
   *
   * `Number.parseInt` 是宽松的：`PORT=0x1f` → `0`（**随机端口**，容器映射对不上，
   * 表现为「服务没起来」）、`PORT=1e3` → `1`（真去绑 1 端口）、
   * `PORT=abc` → `NaN` → 在 `listen()` 里抛 `ERR_SOCKET_BAD_PORT`，
   * 报错里**一个字都没提 PORT**。这是唯一一个不在 `Env` 里、也没走统一解析的数值配置。
   *
   * 端口**没有安全的回落方向**（随便换一个都连不上），故非法时直接报错退出。
   */
  const port = options.port ?? strictPort(process.env.PORT)
  const host = options.host ?? process.env.HOST ?? '0.0.0.0'
  const autoCron = options.autoCron ?? envFlag(process.env.AUTO_TASK_CRON, true)
  const trustProxy = options.trustProxy ?? envFlag(process.env.TRUST_PROXY, false)
  const localMode = options.localMode ?? envFlag(process.env.LOCAL_MODE, false)

  /**
   * 🔴 **进程级未捕获异常兜底**（2026-10-21 审查补，并发专项）。
   *
   * Node 22+ 默认把未处理的 rejection **直接抛成未捕获异常并退出进程**。
   * 而这个服务里有多处「后台定时器 / 存储写入」的异步尾巴，
   * 一次 `SQLITE_FULL` 或「库已关闭」就能让**整个网关**退出
   *（不是那一个任务失败）—— 实测崩之前还会把未迁移的实例留在缓存里。
   *
   * 这里改为**只记日志不退出**：单条后台失败的代价，不该是全租户中断。
   * 真正的致命错误（端口占用、库损坏到无法迁移）仍在启动阶段直接抛。
   */
  // ⚠️ 只注册一次：测试里会反复 startServer，每个都挂监听器会撞
  // `MaxListenersExceededWarning`（也会让排障时看到一堆重复日志）。
  if (!unhandledGuardInstalled) {
    unhandledGuardInstalled = true
    process.on('unhandledRejection', (error: unknown) => {
      console.error('[fatal-guard] 未处理的异步异常（已拦截，进程继续）：', error)
    })
  }

  const runtime = createNodeRuntime(options.databasePath)
  const { env, db, taskRunnerNamespace } = runtime
  const lanAcl = parseLanAllowCidr(options.lanAllowCidr ?? env.LAN_ALLOW_CIDR)
  if (lanAcl.invalidEntries.length > 0) {
    console.warn(
      `⚠️ [LAN ACL] LAN_ALLOW_CIDR 含无效条目（已忽略）：${lanAcl.invalidEntries.join(', ')}` +
        (lanAcl.mode === 'deny_non_loopback' ? '；已启用 fail-closed，仅允许本机回环访问。' : ''),
    )
  }

  // 0. 启动前准备：装配国内版 Buddy 设备令牌运行时（文件热读 / Windows 本机自动探测 / Wine）与按号 Persona 供给器（默认关闭）
  let deviceTokenRuntime: NodeDeviceTokenRuntime | undefined = installNodeDeviceTokenRuntime(env)
  const effectiveDbPath = options.databasePath || process.env.DATABASE_PATH || './data/router.db'
  let personaRuntime: NodePersonaRuntime | undefined = installNodePersonaRuntime({
    env,
    databasePath: effectiveDbPath,
    envFileReader: deviceTokenRuntime.envFileReader,
    listCnBuddyUids: async () => {
      const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      const rows = await cnPool.listAccounts('cn', Date.now())
      return rows
        .filter((a) => a.provider === 'buddy' && !a.disabled)
        .map((a) => a.uid)
    },
    readStoredConfig: async () => {
      const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      return cnPool.getPersonaBrokerStoredConfig()
    },
    writeStoredConfig: async (patch) => {
      const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      const saved = await cnPool.setPersonaBrokerStoredConfig(patch)
      const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
      await globalPool.setPersonaBrokerStoredConfig(patch === null ? null : (saved ?? patch))
      return saved
    },
  })
  let activeDataRequests = 0
  let shutdownFn: ((exitCode?: number) => void) | undefined
  let selfUpdateRuntime: NodeSelfUpdateRuntime | undefined = installNodeSelfUpdateRuntime({
    env,
    db,
    localMode,
    getActiveRequests: () => activeDataRequests,
    onRequestRestart: (code) => {
      if (shutdownFn) shutdownFn(code)
      else process.exit(code)
    },
  })

  // 1. 恢复因重启中断的后台任务
  try {
    taskRunnerNamespace.restorePendingAlarms()
    console.log('✅ [TaskRunner] 成功扫描并恢复所有未决后台任务调度。')
  } catch (err) {
    console.error('⚠️ [TaskRunner] 恢复未决任务时发生异常:', err)
  }

  // 面板静态资源的 gzip 缓存（路径 → 压缩后字节）。条目数 = 面板文件数，不会无限增长：
  // 只缓存 `/panel/*` 下返回 200 的路径，未知路径是 404，不进缓存。
  const gzipCache = new Map<string, Buffer>()

  // 追踪所有经 ctx.waitUntil 登记的异步收尾任务（停机时有限等待排空，避免丢记账）
  const pendingWaitUntil = new Set<Promise<unknown>>()
  const trackWaitUntil = (promise: Promise<unknown>, tag: string): void => {
    const tracked = Promise.resolve(promise)
      .catch((err) => console.error(tag, err))
      .finally(() => {
        pendingWaitUntil.delete(tracked)
      })
    pendingWaitUntil.add(tracked)
  }

  // 2. 创建 HTTP 服务器
  const server = http.createServer(async (req, res) => {
    // 基于真实 TCP 对端地址做来源网段校验（绝不采纳客户端可伪造的 X-Forwarded-For）
    if (!isIpAllowedByLanAcl(req.socket?.remoteAddress, lanAcl)) {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(
        JSON.stringify({
          error: 'forbidden_lan_ip',
          message: '来源 IP 不在允许的局域网网段（LAN_ALLOW_CIDR）内',
        }),
      )
      return
    }
    // 规范化 pathname（消除 `/foo/../v1/chat` 绕过数据面统计与重启期 503 拦截的窗口）
    let rawPathname = '/'
    try {
      rawPathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      rawPathname = (req.url || '/').split('?')[0] ?? '/'
    }
    const isDataPlane = isDataPlaneAuthPath(rawPathname)
    // 完成替换后还要留出管理接口返回响应的时间，这段时间内不再接收新的长连接。
    if (isDataPlane && (shuttingDown || selfUpdateRuntime?.isRestarting)) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' })
      res.end(JSON.stringify({ error: { message: '服务正在重启，请稍后重试' } }))
      return
    }
    let tracked = false
    const releaseTracked = () => {
      if (!tracked) return
      tracked = false
      activeDataRequests = Math.max(0, activeDataRequests - 1)
    }
    if (isDataPlane) {
      tracked = true
      activeDataRequests += 1
      res.once('finish', releaseTracked)
      res.once('close', releaseTracked)
    }
    // ⚠️ 仅在显式信任反向代理（trustProxy）时采纳 x-forwarded-proto，且只认单值 http/https；
    // 多段/非法值/未开 trustProxy 一律回落 http（防止客户端伪造协议影响生成的 URL）。
    const forwardedProtoRaw = req.headers['x-forwarded-proto']
    const forwardedProto = (typeof forwardedProtoRaw === 'string' ? forwardedProtoRaw : '')
      .split(',')[0]
      ?.trim()
      .toLowerCase()
    const proto = trustProxy === true && (forwardedProto === 'http' || forwardedProto === 'https')
      ? forwardedProto
      : 'http'
    const reqHost = (req.headers['host'] as string) || `${host}:${port}`
    const fullUrl = `${proto}://${reqHost}${req.url || '/'}`

    const abortCtrl = new AbortController()
    req.on('aborted', () => {
      if (!abortCtrl.signal.aborted) {
        console.warn(`[http] 下游连接中断（req.aborted）：${req.method} ${(req.url || '/').split('?')[0]}`)
      }
      abortCtrl.abort()
    })
    res.on('close', () => {
      if (!res.writableEnded) {
        if (!abortCtrl.signal.aborted) {
          console.warn(`[http] 下游连接中断（res.close，writableEnded=false）：${req.method} ${(req.url || '/').split('?')[0]}`)
        }
        abortCtrl.abort()
      }
    })

    const headers = new Headers()
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue
      // ⚠️ 客户端自带的 CF-Connecting-IP 一律丢弃，下方用可信来源重写（见 resolveClientIp）。
      if (key === 'cf-connecting-ip') continue
      if (Array.isArray(val)) {
        for (const item of val) headers.append(key, item)
      } else {
        headers.set(key, val)
      }
    }

    const clientIp = resolveClientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], trustProxy)
    if (clientIp !== '') headers.set('cf-connecting-ip', clientIp)

    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    let webReq: Request
    try {
      webReq = new Request(fullUrl, {
        method: req.method,
        headers,
        body: hasBody ? (Readable.toWeb(req) as any) : null,
        duplex: hasBody ? 'half' : undefined,
        signal: abortCtrl.signal,
      })
    } catch (err: any) {
      res.statusCode = 400
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: 'Bad Request', message: err?.message || String(err) }))
      return
    }

    const ctx = {
      waitUntil(promise: Promise<unknown>): void {
        trackWaitUntil(promise, '[Node waitUntil Error]')
      },
      passThroughOnException(): void {},
    }

    try {
      const response = await worker.fetch(webReq, env, ctx as any)
      // 等待上游期间下游可能已经关闭，此时再监听 close 已经太迟。
      if (res.destroyed) {
        void response.body?.cancel().catch(() => undefined)
        return
      }
      res.statusCode = response.status
      res.statusMessage = response.statusText

      for (const [key, val] of response.headers.entries()) {
        res.setHeader(key, val)
      }

      if (response.status === 413) {
        // 上传可能还没结束。丢弃余下字节，等 413 写完由 HTTP 层关连接，避免复用或提前断流。
        res.shouldKeepAlive = false
        res.setHeader('connection', 'close')
        if (!req.destroyed) req.resume()
      }

      if (typeof (response.headers as any).getSetCookie === 'function') {
        const cookies = (response.headers as any).getSetCookie()
        if (cookies.length > 0) {
          res.setHeader('set-cookie', cookies)
        }
      }

      // SSE 立即刷出响应头（长思考期间可能长时间没有首块数据）
      prepareSseResponse(res, response.headers)

      // ⚠️ 必须用已规范化的 rawPathname（而不是含 `?`/`..` 的 req.url）：
      // 否则 `/panel/..%2f..` 之类的未规范化路径可以绕过缓存边界，把任意响应塞进缓存。
      // 同时限制缓存条目数（≤64），避免未知路径/变体路径造成无界内存增长（OOM DoS）。
      if (
        response.body &&
        response.status === 200 &&
        rawPathname.startsWith('/panel/') &&
        !response.headers.has('content-encoding') &&
        /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))
      ) {
        let gz = gzipCache.get(rawPathname)
        if (gz === undefined) {
          gz = gzipSync(Buffer.from(await response.arrayBuffer()))
          if (gzipCache.size < 64) gzipCache.set(rawPathname, gz)
        } else {
          await response.body.cancel()
        }
        res.setHeader('content-encoding', 'gzip')
        res.setHeader('vary', 'accept-encoding')
        res.setHeader('content-length', gz.length)
        res.end(gz)
        return
      }

      if (response.body) {
        const nodeStream = Readable.fromWeb(response.body as any)
        // pipe 在下游提前关闭时只解除管道。销毁适配流才能将取消传回仍在等首帧的 Web 流。
        res.once('close', () => {
          if (!res.writableFinished) nodeStream.destroy()
        })
        nodeStream.on('error', (err) => {
          if (res.destroyed || res.writableEnded) return
          if (!res.headersSent) {
            // 尚未发出首块，错误正文不能沿用媒体文件的长度、编码或缓存校验信息。
            for (const name of [
              'content-length', 'content-encoding', 'content-disposition', 'content-range',
              'content-location', 'content-md5', 'digest', 'content-digest', 'repr-digest',
              'accept-ranges', 'etag', 'last-modified', 'transfer-encoding', 'trailer', 'expires',
            ]) res.removeHeader(name)
            const body = 'Upstream streaming error'
            res.statusCode = 502
            res.statusMessage = 'Bad Gateway'
            res.setHeader('content-type', 'text/plain; charset=utf-8')
            res.setHeader('content-length', Buffer.byteLength(body))
            res.setHeader('cache-control', 'no-store')
            res.end(body)
          } else {
            res.destroy(err)
          }
        })
        nodeStream.pipe(res)
      } else {
        res.end()
      }
    } catch (err: any) {
      // ⚠️ 只打印规范化后的路径，避免 req.url 里可能携带的 `?key=` 等敏感 query 进入日志；
      // HTTP 500 响应体固定为脱敏文案，不透出 err.message（可能含上游原文/内部路径）。
      console.error(`[Unhandled Error] ${req.method} ${rawPathname}:`, err)
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            error: 'Internal Server Error',
            message: 'Server encountered an unexpected error',
          }),
        )
      } else {
        res.destroy(err)
      }
    }
  })

  // 3. 常驻后台计划任务（模拟 Cloudflare Cron，每小时整点分发）与启动温和余额预热
  let cronInterval: NodeJS.Timeout | undefined
  let warmTimeout: NodeJS.Timeout | undefined
  const warmAbortCtrl = new AbortController()
  let shuttingDown = false

  const stopWarmSweep = () => {
    if (warmTimeout !== undefined) {
      clearTimeout(warmTimeout)
      warmTimeout = undefined
    }
    if (!warmAbortCtrl.signal.aborted) {
      warmAbortCtrl.abort()
    }
  }

  if (autoCron) {
    const warmEnabled = options.warmStartBalance ?? resolveWarmStartBalance(env)
    if (warmEnabled) {
      const delayMs = Math.max(0, options.warmStartDelayMs ?? WARM_START_DELAY_MS)
      warmTimeout = setTimeout(() => {
        warmTimeout = undefined
        if (shuttingDown || warmAbortCtrl.signal.aborted) return
        void runWarmBalanceSweep(env, {
          gapMs: options.warmStartGapMs ?? WARM_START_GAP_MS,
          signal: warmAbortCtrl.signal,
          isStopped: () => shuttingDown || warmAbortCtrl.signal.aborted,
        }).catch((err) => {
          if (!shuttingDown && !warmAbortCtrl.signal.aborted) {
            console.error('⚠️ [WarmSweep] 启动余额预热异常:', err)
          }
        })
      }, delayMs)
      warmTimeout.unref?.()
    }
    /**
     * 🔴 **用 UTC+8 的小时戳做键，绝不能用本地时区**（2026-11-05 修）。
     *
     * ## 原实现的问题
     *
     * ```ts
     * const now = new Date()
     * if (now.getMinutes() <= 2 && now.getHours() !== lastDispatchedHour)
     * ```
     *
     * 三处都踩在「本地时区」上：
     * 1. `getHours()` 读本地小时 —— 服务器是 **UTC**（凤凰城机房、容器默认 UTC），
     *    今天恰好对；但**任何人给容器加个 `TZ=Asia/Shanghai`**（很自然的想法），
     *    触发时点就整体错位 8 小时，`SCHEDULE_UTC8[9]` 会在 UTC+8 的 1 点跑；
     * 2. `getMinutes() <= 2` 是个**脆弱的容差窗**：若进程在 09:03 才起来
     *    （重启 / 部署 / 容器拉起慢），当天的 9 点签到就**静默漏掉**，
     *    而日志里只留一句「非任务时点」——极难发现；
     * 3. 重启后 `lastDispatchedHour = -1`，同一小时可能**重复触发**
     *    （`growth` 计划含 5 个真实对话任务，重复跑就是重复烧配额）。
     *
     * ## 现在的判据
     *
     * 小时戳 = `floor((now + 8h) / 1h)`。它有两个好处：
     * - **与 `SCHEDULE_UTC8` / `utc8DayKey` / `cstDay` 同一套口径**（都是手写 +8），
     *   服务器时区改成什么都**不影响**调度；
     * - 天然去重（同一小时只会有一个相等的小时戳），不需要 `getMinutes()` 容差，
     *   也不会因重启重复触发。
     *
     * ⚠️ 唯一代价：进程若在整点后很久才起来，那一小时就跳过了（不会补跑）。
     * 这是**有意的**——补跑「几个小时前」的签到会与当前时点冲突；
     * 而 `SCHEDULE_UTC8` 里 9/21 两个时点本身就是互为重试。
     */
    const CST_OFFSET_MS = 8 * 60 * 60 * 1000
    const HOUR_MS = 60 * 60 * 1000
    const hourKeyOf = (at: number): number => Math.floor((at + CST_OFFSET_MS) / HOUR_MS)
    // 启动时锚定到当前小时戳：避免每次发版/重启 30s 内无视分钟立即触发整点续期扫描，
    // 与 T+20s 的启动余额预热（warm_sweep）并发撞车导致 OAuth2 refresh_token 重放吊销。
    let lastHourKey = hourKeyOf(Date.now())

    const checkCron = async () => {
      const now = Date.now()
      const hourKey = hourKeyOf(now)
      if (hourKey === lastHourKey) return
      // ⚠️ 先落键再执行：执行期间若再次轮询，不会重复触发（执行本身可能耗时数十秒）
      lastHourKey = hourKey
      try {
        console.log(
          `⏰ [Cron] 触发后台自动任务分发：UTC+8 ${new Date(now + CST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ')}`
            + `（UTC ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')}）`,
        )
        const ctx = {
          waitUntil(promise: Promise<unknown>): void {
            trackWaitUntil(promise, '[Cron waitUntil Error]')
          },
          passThroughOnException(): void {},
        }
        await worker.scheduled(
          { cron: '0 * * * *', scheduledTime: now } as any,
          env,
          ctx as any,
        )
      } catch (err) {
        console.error('❌ [Cron] 后台任务执行失败:', err)
      }
    }

    // 每 30 秒探测一次（30 秒足够精确到「整点后不久」，又不会空转太多）
    cronInterval = setInterval(() => {
      void checkCron()
    }, 30_000)
    cronInterval.unref?.()
  }

  // 3b. 周期回收 idle TaskRunner DO 实例（内存治理，与 Cron 是否启用无关）。
  // TaskRunner 按 uid 每账号一个实例，若不回收会随账号/任务数无限增长。
  // accountPoolNamespace 固定仅 2 个常驻分片实例（cn / global），绝不回收，
  // 防止低频流量下内存 recentlyPicked / swapStats 被反复清空导致 roundrobin 永打首号。
  const pruneInterval = setInterval(() => {
    try {
      const removed = runtime.taskRunnerNamespace.pruneIdle()
      if (removed > 0) {
        console.log(`🧹 [GC] 回收 ${removed} 个 idle TaskRunner DO 实例（剩余内存实例：池 ${runtime.accountPoolNamespace.size} / 任务 ${runtime.taskRunnerNamespace.size}）`)
      }
    } catch (err) {
      console.error('⚠️ [GC] 回收 idle DO 实例失败:', err)
    }
  }, 5 * 60 * 1000)
  pruneInterval.unref?.()

  // 4. 监听错误保护（避免 EADDRINUSE / EACCES 抛裸未捕获异常堆栈）
  server.on('error', (err: NodeJS.ErrnoException) => {
    stopWarmSweep()
    if (cronInterval) clearInterval(cronInterval)
    clearInterval(pruneInterval)
    // 若测试或外部调用方额外挂了自己的 error 监听器，交由调用方断言处理
    if (server.listenerCount('error') > 1) return
    try {
      db.close()
    } catch {
      // ignore
    }
    const nextPort = Math.min(65535, Math.max(1024, port + 1))
    if (err.code === 'EADDRINUSE') {
      console.error(
        `\n❌ 启动失败：端口 ${port} (${host}) 已被其他程序占用（EADDRINUSE）。\n` +
          `   请关闭占用该端口的程序，或改用其他空闲端口（例如：--port ${nextPort}）。\n`,
      )
    } else if (err.code === 'EACCES') {
      console.error(
        `\n❌ 启动失败：没有权限绑定 ${host}:${port}（EACCES，可能是系统保留端口或权限不足）。\n` +
          `   请改用其他空闲端口重试（例如：--port ${nextPort}）。\n`,
      )
    } else {
      console.error(`\n❌ HTTP 服务监听异常（${err.code || 'UNKNOWN'}）：${err.message}\n`)
    }
    if (isDirectRun || localMode) {
      process.exit(1)
    }
  })

  // 5. 启动监听（可选国内/国际分流出口代理：CN 走广州，Global 按 UID 固定分流多海外 VPS）
  const cnProxyRaw = process.env.CN_UPSTREAM_PROXY?.trim() ?? ''
  const globalPoolRaw = process.env.GLOBAL_EGRESS_PROXIES?.trim() ?? ''
  const globalPinnedRaw = process.env.GLOBAL_EGRESS_PINNED?.trim() ?? ''
  let installedProxies: InstalledUpstreamProxies | undefined
  if (cnProxyRaw !== '' || globalPoolRaw !== '' || globalPinnedRaw !== '') {
    try {
      installedProxies = installUpstreamProxies({
        ...(cnProxyRaw !== '' ? { cnProxyUrl: cnProxyRaw } : {}),
        ...(globalPoolRaw !== '' ? { globalPoolRaw } : {}),
        ...(globalPinnedRaw !== '' ? { globalPinnedRaw } : {}),
      })
      // 只在实际启用了国内代理时分隔熔断状态。地址、用户名和密码不进入存储键。
      if (installedProxies.cnProxyLabel) {
        env.BUDDY_CN_EGRESS_ID = createHash('sha256').update(new URL(cnProxyRaw).origin).digest('hex')
      }
    } catch (error) {
      console.error(
        `⚠️ [Egress Proxy] 代理配置无效，已回退直连：`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  const globalSummary =
    installedProxies && installedProxies.globalPool.length > 0
      ? installedProxies.globalPool
          .map((n) => `${n.label}(${n.url === 'direct' ? 'direct' : redactProxyUrl(n.url)})`)
          .join(', ') +
        (installedProxies.pinnedCount > 0 ? ` · 显式绑定 ${installedProxies.pinnedCount} 号` : '')
      : installedProxies && installedProxies.pinnedCount > 0
        ? `显式绑定 ${installedProxies.pinnedCount} 号`
        : ''

  server.listen(port, host, () => {
    if (localMode) {
      // 本地版启动器 start-local.mjs 已输出完整面板地址与口令框体，此处仅输出单行就绪确认，避免「VPS」字样双横幅冲突
      const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
      console.log(
        `  ✅ 服务已就绪（监听 http://${displayHost}:${port} · 自动任务${autoCron ? '已启用' : '已禁用'} · 设备令牌: ${deviceTokenRuntime?.label ?? '未配置'}${personaRuntime?.label ? ` · ${personaRuntime.label}` : ''} · 在线更新: ${selfUpdateRuntime?.label ?? '关闭'}）\n`,
      )
      return
    }
    // 对外的公网地址（可选）：由 PUBLIC_URL 环境变量提供，避免把域名硬编码进代码。
    const publicUrl = process.env.PUBLIC_URL?.trim()
    console.log(`
🚀 free-llm-router 已启动并在 VPS 上运行！
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  ▸ 监听地址: http://${host}:${port}${publicUrl ? `\n  ▸ 对外地址: ${publicUrl}` : ''}
  ▸ 控制面板: http://${host}:${port}/panel/
  ▸ 运行平台: Node.js ${process.version} (${process.arch} - ${process.platform})
  ▸ 数据库  : ${process.env.DATABASE_PATH || './data/router.db'}
  ▸ 鉴权密钥: ${env.API_KEY ? '已配置 (Bearer ****)' : '未设置 (所有请求都会返回 401)'}
  ▸ 自动任务: ${autoCron ? '已启用 (每小时巡检与自动签到)' : '已禁用'}
  ▸ 设备令牌: ${deviceTokenRuntime?.label ?? '未配置'}${personaRuntime?.label ? `\n  ▸ 独立供给: ${personaRuntime.label}` : ''}
  ▸ 在线更新: ${selfUpdateRuntime?.label ?? '关闭'}${installedProxies?.cnProxyLabel ? `\n  ▸ 国内出口: ${installedProxies.cnProxyLabel} (分流国内 Buddy / 小浣熊 / 豆包域)` : ''}${globalSummary ? `\n  ▸ 国际出口: ${globalSummary}` : ''}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`)
  })

  // 6. 优雅退出（防重入 + Windows 控制台关闭/Ctrl+Break SIGBREAK 落盘保护）
  const shutdown = (exitCode = 0) => {
    const code = typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : 0
    if (shuttingDown) return
    shuttingDown = true
    console.log(code === 75 ? '\n🔄 正在停止旧实例以应用新版本...' : '\n🛑 正在停止 free-llm-router 服务...')
    stopWarmSweep()
    if (selfUpdateRuntime) {
      selfUpdateRuntime.dispose({ cancelRestart: code !== 75 })
      selfUpdateRuntime = undefined
    }
    if (personaRuntime) {
      personaRuntime.dispose()
      personaRuntime = undefined
    }
    if (deviceTokenRuntime) {
      deviceTokenRuntime.dispose()
      deviceTokenRuntime = undefined
    }
    if (installedProxies) {
      installedProxies.uninstall()
      installedProxies = undefined
    }
    if (cronInterval) clearInterval(cronInterval)
    clearInterval(pruneInterval)
    /**
     * 🔴 **必须带强制超时**（2026-10-21 审查补，并发专项）。
     *
     * `server.close()` 的语义是「停止接受新连接，等**现有连接全部结束**才回调」。
     * 而 SSE / 长连接（推理进行中）**不会自己结束** —— 于是回调永远不执行，
     * `db.close()` 从未跑过（注释宣称的「安全关闭并落盘 SQLite」不成立，WAL 未 checkpoint），
     * 10 秒后被 Docker 的默认 `stop_grace_period` SIGKILL 掉。
     */
    let closed = false
    let forceCloseTimer: NodeJS.Timeout | undefined
    let hardFinishTimer: NodeJS.Timeout | undefined
    // 记录停机总截止时刻（8.5s < Docker 默认 10s SIGKILL），确保排空 waitUntil 不超出总时限
    const shutdownDeadline = Date.now() + 8_500
    const finish = async (reason: string) => {
      if (closed) return
      closed = true
      if (forceCloseTimer !== undefined) clearTimeout(forceCloseTimer)
      if (hardFinishTimer !== undefined) clearTimeout(hardFinishTimer)
      const waitBudget = Math.min(2_000, Math.max(0, shutdownDeadline - Date.now()))
      // 在关闭 SQLite 前按剩余时间预算排空 ctx.waitUntil 中的在途记账/日志任务
      if (pendingWaitUntil.size > 0 && waitBudget > 0) {
        await Promise.race([
          Promise.allSettled([...pendingWaitUntil]),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, waitBudget)
            t.unref?.()
          }),
        ])
      }
      try {
        db.exec('PRAGMA wal_checkpoint(PASSIVE)')
      } catch {
        // `:memory:` 或只读库不支持 checkpoint 时静默忽略
      }
      try {
        db.close()
        console.log(`💾 SQLite 数据库连接已安全关闭（${reason}）。`)
      } catch (err) {
        console.error('关闭数据库连接失败:', err)
      }
      process.exit(code)
    }

    // 8 秒总兜底：小于 Docker 默认的 10 秒，保证我们先于 SIGKILL 收尾
    hardFinishTimer = setTimeout(() => {
      void finish('强制超时，已放弃等待长连接结束')
    }, 8_000)
    hardFinishTimer.unref?.()
    // 先仅关闭空闲连接并给在途请求最多 5 秒自然排空；超时后再强制断开剩余长连接
    server.closeIdleConnections?.()
    forceCloseTimer = setTimeout(() => {
      server.closeAllConnections?.()
    }, 5_000)
    forceCloseTimer.unref?.()
    server.close(() => {
      void finish('全部连接已结束')
    })
  }
  shutdownFn = shutdown

  const onSig = () => shutdown(0)
  process.on('SIGINT', onSig)
  process.on('SIGTERM', onSig)
  if (process.platform === 'win32') {
    try {
      process.on('SIGBREAK', onSig)
    } catch {
      // ignore
    }
  }

  // 测试反复创建/关闭 server 时自动卸载信号监听与定时器，防止 MaxListenersExceededWarning
  server.once('close', () => {
    stopWarmSweep()
    if (selfUpdateRuntime) {
      selfUpdateRuntime.dispose({ cancelRestart: true })
      selfUpdateRuntime = undefined
    }
    if (personaRuntime) {
      personaRuntime.dispose()
      personaRuntime = undefined
    }
    if (deviceTokenRuntime) {
      deviceTokenRuntime.dispose()
      deviceTokenRuntime = undefined
    }
    if (cronInterval) clearInterval(cronInterval)
    clearInterval(pruneInterval)
    process.off('SIGINT', onSig)
    process.off('SIGTERM', onSig)
    if (process.platform === 'win32') {
      try {
        process.off('SIGBREAK', onSig)
      } catch {
        // ignore
      }
    }
  })

  return { server, runtime }
}

if (isDirectRun) {
  startServer()
}
