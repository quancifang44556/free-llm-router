/**
 * 通用出口代理池与按账号出口 IP 绑定：跨运行时纯 Web Standard 桥接与出站适配层。
 *
 * ## 双端边界与降级策略
 * 1. **100% 纯 Web Standard**：严禁引入任何 `node:*` / `Buffer` / `process.env`，
 *    保证 Cloudflare Workers 与 Node.js 双端安全打包且 Worker bundle 零膨胀；
 * 2. **Node.js / Docker / 本地版**：启动时由 `src/server/egress-node.ts` 通过
 *    {@link registerEgressController} 注入真实代理池与 `AsyncLocalStorage` 上下文，
 *    并接入 `src/server/cn-proxy.ts` 维护的唯一单点 `fetch` 调度钩子（绝不多重包裹或双重代理）；
 * 3. **Cloudflare Workers 降级直通**：未注册控制器时，
 *    {@link runWithEgressContext} 与 {@link egressFetch} 保持零行为差异的原生 `fetch` 直通，
 *    管理接口（`GET /admin/egress/status`、`GET /admin/proxies` 等）明确返回 `supported: false` 与可读说明；
 * 4. **凭据脱敏**：代理认证凭据严禁以明文暴露到状态接口或日志，统一经 {@link redactAnyProxyUrl} 脱敏。
 */

export type EgressProtocol = 'http' | 'https' | 'socks5' | 'socks5h'

export type EgressNodeSource = 'panel' | 'env'

export interface EgressProbeStatus {
  ok: boolean
  testedAt: number
  latencyMs: number
  ip?: string
  country?: string
  region?: string
  city?: string
  isp?: string
  error?: string
}

export interface EgressNodePublic {
  id: string
  label: string
  protocol: EgressProtocol | 'direct'
  /** 脱敏后的代理地址（密码替换为 `***`），`direct` 节点为 `'direct'`。 */
  maskedUrl: string
  host: string
  port: number
  hasAuth: boolean
  enabled: boolean
  source: EgressNodeSource
  note: string
  createdAt: number
  updatedAt: number
  boundCount: number
  lastProbe?: EgressProbeStatus
}

export interface AccountEgressBinding {
  /** `'direct'` 表示强制本机直连；其余为代理节点 ID。 */
  target: string
  /** 绑定代理故障或停用时是否允许回退本机直连（默认 `false`，即 Fail-Closed 防 IP 漂移）。 */
  fallbackDirect?: boolean
  updatedAt: number
}

export interface ProviderEgressDefault {
  /**
   * - `'direct'`：该供应商默认本机直连；
   * - `'hash'`：按账号 UID 做 FNV-1a 确定性分配至已启用的面板代理池（一号一固定 IP）；
   * - `'node'`：该供应商未单独绑定的账号统一走指定 `nodeId`。
   */
  mode: 'direct' | 'hash' | 'node'
  nodeId?: string
  /** 当 `mode` 为 `'node'` 或 `'hash'` 且代理不可用时是否允许回退直连（默认 `false`）。 */
  fallbackDirect?: boolean
}

export interface AccountEgressSummary {
  /** 显式绑定目标：`'inherit'`（沿用默认）、`'direct'`（强制直连）或 `<nodeId>`。 */
  target: string
  fallbackDirect: boolean
  /** 最终实际生效的规则来源。 */
  effectiveSource: 'account' | 'provider' | 'env' | 'direct'
  /** 最终生效节点 ID（`'direct'`、具体节点 ID 或 `'unavailable'`）。 */
  effectiveNodeId: string
  /** 面板短标签展示（如 `香港住宅-1`、`本机直连`、`节点已停用`）。 */
  effectiveLabel: string
  effectiveIp?: string
  effectiveLocation?: string
  unavailable?: boolean
}

export interface EgressContext {
  uid?: string
  realm?: string
  provider?: string
  /** 临时覆盖出口目标（如登录流程尚未分配 UID 时由面板指定节点 ID 或 `'direct'`）。 */
  overrideTarget?: string
  fallbackDirect?: boolean
}

export interface EgressNodeInput {
  label?: string
  /** 完整代理 URL（`http://` / `https://` / `socks5://` / `socks5h://`）。编辑时留空则保留原地址。 */
  url?: string
  protocol?: EgressProtocol
  host?: string
  port?: number
  username?: string
  password?: string
  /** 编辑节点时若 `password` 为空且 `keepPassword !== false`，自动保留原加密密码。 */
  keepPassword?: boolean
  enabled?: boolean
  note?: string
}

export interface EgressEnvCompatSummary {
  cnProxy?: string
  globalPoolCount: number
  globalPinnedCount: number
}

export interface EgressStatus {
  supported: boolean
  readonlyReason: string
  nodes: EgressNodePublic[]
  providerDefaults: Record<string, ProviderEgressDefault>
  /** 键为 `${realm}:${uid}`。 */
  accountBindings: Record<string, AccountEgressBinding>
  envCompat: EgressEnvCompatSummary
}

export interface EgressActionResult<T = Record<string, unknown>> {
  ok: boolean
  status?: number
  code?: string
  error?: string
  data?: T
  state: EgressStatus
}

export interface EgressController {
  getStatus(): EgressStatus
  resolveAccountSummary(params: { uid: string; realm: string; provider: string }): AccountEgressSummary
  getCurrentContext?(): EgressContext | undefined
  runWithContext<T>(ctx: EgressContext, fn: () => T): T
  fetch?(input: string | URL | Request, init?: RequestInit): Promise<Response>
  createNode(input: EgressNodeInput): Promise<EgressActionResult<{ node: EgressNodePublic }>>
  updateNode(id: string, input: EgressNodeInput): Promise<EgressActionResult<{ node: EgressNodePublic }>>
  deleteNode(id: string, opts?: { forceUnbind?: boolean }): Promise<EgressActionResult>
  testNodes(opts?: { id?: string; url?: string }): Promise<EgressActionResult<{ results: Record<string, EgressProbeStatus> }>>
  setProviderDefault(
    provider: string,
    patch: ProviderEgressDefault | null,
  ): Promise<EgressActionResult>
  setAccountBinding(params: {
    uid: string
    realm: string
    target: string
    fallbackDirect?: boolean
  }): Promise<EgressActionResult<{ binding: AccountEgressBinding | null }>>
  batchSetAccountBindings(params: {
    accounts: Array<{ uid: string; realm: string }>
    target: string
    fallbackDirect?: boolean
  }): Promise<EgressActionResult<{ updated: number }>>
}

export interface ParsedProxyUrl {
  protocol: EgressProtocol
  host: string
  port: number
  username: string
  password: string
  hasAuth: boolean
  normalizedUrl: string
  maskedUrl: string
}

/**
 * 出口代理层错误（用于区分「代理连接/Fail-Closed 阻断」与「上游账号鉴权 401/403」）。
 * 网关捕获后应视为当前出站链路不可用并切换其他健康账号，绝不误判为账号吊销或触发无效续期。
 */
export class EgressProxyError extends Error {
  readonly code: 'egress_fail_closed' | 'egress_connect_failed'
  readonly nodeId?: string

  constructor(
    message: string,
    opts?: { code?: 'egress_fail_closed' | 'egress_connect_failed'; nodeId?: string; cause?: unknown },
  ) {
    super(message.startsWith('[Egress]') ? message : `[Egress] ${message}`)
    this.name = 'EgressProxyError'
    this.code = opts?.code ?? 'egress_fail_closed'
    if (opts?.nodeId) this.nodeId = opts.nodeId
    if (opts?.cause !== undefined) {
      ;(this as { cause?: unknown }).cause = opts.cause
    }
  }
}

/**
 * 判断错误是否来自出口代理层的 Fail-Closed 阻断或代理连接故障。
 *
 * 兼容三类场景：
 * 1. 直接抛出的 `EgressProxyError` 实例；
 * 2. 被 `UpstreamError` / `ProviderError` 等外层错误包装后通过 `cause` 链传递的错误（含防环深度上限）；
 * 3. 未保留 `cause` 仅拼接原文进 `message` / `detail` 的包装错误（识别 `[Egress]` 或 `EgressProxyError` 标记）。
 */
export function isEgressProxyError(error: unknown, maxDepth = 6): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = error
  let depth = 0
  while (cur !== undefined && cur !== null && depth <= maxDepth) {
    if (seen.has(cur)) break
    seen.add(cur)
    depth += 1

    if (cur instanceof EgressProxyError) return true
    if (typeof cur === 'string') {
      if (cur.includes('[Egress]') || cur.includes('EgressProxyError')) return true
      break
    }
    if (typeof cur === 'object') {
      const rec = cur as { name?: unknown; message?: unknown; detail?: unknown; cause?: unknown }
      if (rec.name === 'EgressProxyError') return true
      if (typeof rec.message === 'string' && (rec.message.includes('[Egress]') || rec.message.includes('EgressProxyError'))) {
        return true
      }
      if (typeof rec.detail === 'string' && (rec.detail.includes('[Egress]') || rec.detail.includes('EgressProxyError'))) {
        return true
      }
      cur = rec.cause
      continue
    }
    break
  }
  return false
}

const VALID_PROTOCOLS = new Set<string>(['http:', 'https:', 'socks5:', 'socks5h:'])
const DEFAULT_PORTS: Record<EgressProtocol, number> = {
  http: 80,
  https: 443,
  socks5: 1080,
  socks5h: 1080,
}

/** 统一拼接账号出口绑定键（`${realm}:${uid}`）。 */
export function accountEgressKey(realm: string, uid: string): string {
  const r = realm.trim() || 'cn'
  return `${r}:${uid.trim()}`
}

/**
 * 统一推导账号归属 realm，避免国际版 `workbuddy` 因缺省参数被误标为 `cn`。
 */
export function resolveAccountRealm(
  providerId: string,
  explicitRealm?: string,
  extras?: Record<string, string>,
): string {
  const cleanExplicit = typeof explicitRealm === 'string' ? explicitRealm.trim() : ''
  if (cleanExplicit === 'cn' || cleanExplicit === 'global') return cleanExplicit
  if (providerId === 'workbuddy') return 'global'
  const extraRealm = typeof extras?.['realm'] === 'string' ? extras['realm'].trim() : ''
  if (extraRealm === 'cn' || extraRealm === 'global') return extraRealm
  return 'cn'
}

/**
 * 合并嵌套的出口上下文（防止内层辅助调用的缺省值覆盖外层已确定的出口绑定/覆盖目标）。
 * - 若内层切换到另一账号（`next.uid` 与 `parent.uid` 不同），严格以内层为准防止跨号串台；
 * - 若同账号或内层未声明 `uid`，则以非空字段增量合并并保留外层 `overrideTarget` / `fallbackDirect`。
 */
export function mergeEgressContext(
  parent: EgressContext | undefined,
  next: EgressContext,
): EgressContext {
  if (!parent) return { ...next }
  const parentUid = parent.uid?.trim() ?? ''
  const nextUid = next.uid?.trim() ?? ''
  if (parentUid !== '' && nextUid !== '' && parentUid !== nextUid) {
    return { ...next }
  }
  const merged: EgressContext = { ...parent }
  if (nextUid !== '') merged.uid = nextUid
  const nextProvider = next.provider?.trim() ?? ''
  if (nextProvider !== '') merged.provider = nextProvider
  const nextRealm = next.realm?.trim() ?? ''
  if (nextRealm !== '') {
    // 防止内层默认 'cn' 覆盖外层已明确指定的 'global'（仅在同账号/同 provider 场景）
    if (!(parent.realm === 'global' && nextRealm === 'cn' && (!nextProvider || nextProvider === parent.provider))) {
      merged.realm = nextRealm
    }
  }
  if (next.overrideTarget !== undefined && next.overrideTarget.trim() !== '') {
    merged.overrideTarget = next.overrideTarget.trim()
  }
  if (next.fallbackDirect !== undefined) {
    merged.fallbackDirect = next.fallbackDirect
  }
  return merged
}

/** 确定性 32 位 FNV-1a 哈希（同账号 UID 跨重启恒落同一代理节点）。 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** 格式化测速位置标签（如 `香港 · Hong Kong` / `日本 · Tokyo`）。 */
export function formatProbeLocation(probe?: EgressProbeStatus): string {
  if (!probe) return ''
  const parts = [probe.country, probe.region && probe.region !== probe.country ? probe.region : '', probe.city]
    .map((s) => (s ?? '').trim())
    .filter((s, i, arr) => s !== '' && arr.indexOf(s) === i)
  return parts.slice(0, 2).join(' · ')
}

/** 脱敏任意代理 URL（支持 `http://` / `https://` / `socks5://` / `socks5h://`，隐藏密码）。 */
export function redactAnyProxyUrl(raw: string): string {
  const s = raw.trim()
  if (s === '') return ''
  if (s.toLowerCase() === 'direct') return 'direct'
  try {
    const u = new URL(s)
    const hostPort = u.port ? `${u.hostname}:${u.port}` : u.hostname
    const auth = u.username || u.password ? `${u.username || 'user'}:***@` : ''
    return `${u.protocol}//${auth}${hostPort}`
  } catch {
    return '***'
  }
}

/**
 * 解析并校验代理 URL（支持 `http://`、`https://`、`socks5://`、`socks5h://`）。
 * 拒绝含换行/控制字符、空主机、越界端口或不支持协议的输入。
 */
export function parseProxyUrlInput(raw: string): { ok: true; value: ParsedProxyUrl } | { ok: false; error: string } {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return { ok: false, error: '代理地址不能为空' }
  if (/[\r\n\0\s]/.test(trimmed)) {
    return { ok: false, error: '代理地址不能包含空格或换行符' }
  }
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return { ok: false, error: '代理地址格式不合法，示例：http://user:pass@1.2.3.4:8080 或 socks5://127.0.0.1:1080' }
  }
  if (!VALID_PROTOCOLS.has(u.protocol)) {
    return { ok: false, error: `不支持的代理协议「${u.protocol}」，仅支持 http://、https://、socks5://、socks5h://` }
  }
  const protocol = u.protocol.slice(0, -1) as EgressProtocol
  const host = u.hostname.trim()
  if (!host) return { ok: false, error: '代理主机名不能为空' }

  const port = u.port ? Number(u.port) : DEFAULT_PORTS[protocol]
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `代理端口非法：${u.port || port}（须为 1–65535）` }
  }
  if (u.pathname && u.pathname !== '/') {
    return { ok: false, error: '代理地址不应包含路径后缀' }
  }

  let username = ''
  let password = ''
  try {
    username = u.username ? decodeURIComponent(u.username) : ''
    password = u.password ? decodeURIComponent(u.password) : ''
  } catch {
    return { ok: false, error: '代理认证用户名或密码包含非法 URL 编码' }
  }
  if ((protocol === 'socks5' || protocol === 'socks5h') && (username.length > 255 || password.length > 255)) {
    return { ok: false, error: 'SOCKS5 认证用户名与密码长度均不能超过 255 字节' }
  }

  const hostFmt = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const authPart =
    username !== '' || password !== ''
      ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
      : ''
  const normalizedUrl = `${protocol}://${authPart}${hostFmt}:${port}`
  const hasAuth = username !== '' || password !== ''
  const maskedUrl = `${protocol}://${hasAuth ? `${username || 'user'}:***@` : ''}${hostFmt}:${port}`

  return {
    ok: true,
    value: {
      protocol,
      host,
      port,
      username,
      password,
      hasAuth,
      normalizedUrl,
      maskedUrl,
    },
  }
}

/** 根据分字段输入拼装并校验代理 URL。 */
export function buildProxyUrlFromFields(input: {
  protocol: EgressProtocol
  host: string
  port: number | string
  username?: string
  password?: string
}): { ok: true; value: ParsedProxyUrl } | { ok: false; error: string } {
  const proto = String(input.protocol ?? '').trim().toLowerCase()
  if (!VALID_PROTOCOLS.has(`${proto}:`)) {
    return { ok: false, error: `不支持的代理协议：${proto}` }
  }
  const host = String(input.host ?? '').trim().replace(/^\[|\]$/g, '')
  if (!host || /[\s/@?#]/.test(host)) {
    return { ok: false, error: '代理主机名格式非法' }
  }
  const portNum = typeof input.port === 'number' ? input.port : Number(String(input.port ?? '').trim())
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return { ok: false, error: '代理端口须为 1–65535 之间的整数' }
  }
  const hostFmt = host.includes(':') ? `[${host}]` : host
  const u = (input.username ?? '').trim()
  const p = input.password ?? ''
  const auth = u !== '' || p !== '' ? `${encodeURIComponent(u)}:${encodeURIComponent(p)}@` : ''
  return parseProxyUrlInput(`${proto}://${auth}${hostFmt}:${portNum}`)
}

/**
 * 判定目标域名/IP 是否为回环或私网地址（目标为本机/内网的请求绝不发往外部代理，防自循环与 SSRF）。
 * 注意：仅用于判断「目标 URL」，代理服务器自身允许部署在 `127.0.0.1` 或局域网（如 Clash / Mihomo）。
 */
export function isLoopbackOrPrivateHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!clean) return true
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean === '::1' || clean === '0.0.0.0') {
    return true
  }
  // IPv4-mapped IPv6（如 ::ffff:127.0.0.1）
  const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean)
  const v4 = mappedV4?.[1] ?? clean
  const v4Parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4)
  if (v4Parts) {
    const a = Number(v4Parts[1])
    const b = Number(v4Parts[2])
    const c = Number(v4Parts[3])
    const d = Number(v4Parts[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return false
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    return false
  }
  if (clean.includes(':')) {
    // IPv6 ULA (fc00::/7) 与链路本地 (fe80::/10)
    if (clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || /^fe[89ab]/.test(clean)) {
      return true
    }
  }
  return false
}

export const WORKERS_EGRESS_READONLY_REASON =
  'Cloudflare Workers 托管环境不支持自定义代理节点或按账号切换出口 IP，请在 Node.js / Docker / 本地版中使用此功能'

function workersFallbackStatus(): EgressStatus {
  return {
    supported: false,
    readonlyReason: WORKERS_EGRESS_READONLY_REASON,
    nodes: [],
    providerDefaults: {},
    accountBindings: {},
    envCompat: {
      globalPoolCount: 0,
      globalPinnedCount: 0,
    },
  }
}

let activeEgressController: EgressController | undefined

/** 由 Node.js 运行时注册真实出口代理池控制器（传 `undefined` 卸载）。 */
export function registerEgressController(ctrl?: EgressController): void {
  activeEgressController = ctrl
}

/** 是否已注入 Node.js 出口控制器（Workers 端恒为 `false`）。 */
export function hasEgressController(): boolean {
  return activeEgressController !== undefined
}

/** 读取当前异步调用链中的出口上下文（Workers 端恒为 `undefined`）。 */
export function getCurrentEgressContext(): EgressContext | undefined {
  return activeEgressController?.getCurrentContext?.()
}

/**
 * 在指定账号/供应商出口上下文中执行回调。
 * - Node.js：合并并写入 `AsyncLocalStorage`，该调用链下所有出站请求统一走单点出站适配层路由；
 * - Cloudflare Workers：未注入控制器时零开销、零行为差异直接透传。
 */
export function runWithEgressContext<T>(ctx: EgressContext, fn: () => T): T {
  if (!activeEgressController) return fn()
  return activeEgressController.runWithContext(ctx, fn)
}

/**
 * 共享层统一出站 `fetch` 适配器：
 * - Cloudflare Workers（未注入控制器）：零行为差异原生 `globalThis.fetch` 直通；
 * - Node.js（已注入控制器）：交由单点出站调度器统一分发，不发生多层包裹或重复代理。
 */
export function egressFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (activeEgressController?.fetch) {
    return activeEgressController.fetch(input, init)
  }
  return globalThis.fetch(input, init)
}

/** 获取当前出口代理池完整状态（密码已脱敏；Workers 端返回 `supported: false` 及原因说明）。 */
export function getEgressStatus(): EgressStatus {
  if (!activeEgressController) return workersFallbackStatus()
  return activeEgressController.getStatus()
}

/** 查询单个账号的实际生效出口摘要（供 `/admin/accounts` 列表附带展示；Workers 端返回 `undefined`）。 */
export function resolveAccountEgressSummary(params: {
  uid: string
  realm: string
  provider: string
}): AccountEgressSummary | undefined {
  if (!activeEgressController) return undefined
  return activeEgressController.resolveAccountSummary(params)
}

function unsupportedActionResult<T = Record<string, unknown>>(): EgressActionResult<T> {
  return {
    ok: false,
    status: 400,
    code: 'unsupported_runtime',
    error: WORKERS_EGRESS_READONLY_REASON,
    state: workersFallbackStatus(),
  }
}

export async function createEgressNode(
  input: EgressNodeInput,
): Promise<EgressActionResult<{ node: EgressNodePublic }>> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.createNode(input)
}

export async function updateEgressNode(
  id: string,
  input: EgressNodeInput,
): Promise<EgressActionResult<{ node: EgressNodePublic }>> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.updateNode(id, input)
}

export async function deleteEgressNode(
  id: string,
  opts?: { forceUnbind?: boolean },
): Promise<EgressActionResult> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.deleteNode(id, opts)
}

export async function testEgressNodes(opts?: {
  id?: string
  url?: string
}): Promise<EgressActionResult<{ results: Record<string, EgressProbeStatus> }>> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.testNodes(opts)
}

export async function setProviderEgressDefault(
  provider: string,
  patch: ProviderEgressDefault | null,
): Promise<EgressActionResult> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.setProviderDefault(provider, patch)
}

export async function setAccountEgressBinding(params: {
  uid: string
  realm: string
  target: string
  fallbackDirect?: boolean
}): Promise<EgressActionResult<{ binding: AccountEgressBinding | null }>> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.setAccountBinding(params)
}

export async function batchSetAccountEgressBindings(params: {
  accounts: Array<{ uid: string; realm: string }>
  target: string
  fallbackDirect?: boolean
}): Promise<EgressActionResult<{ updated: number }>> {
  if (!activeEgressController) return unsupportedActionResult()
  return activeEgressController.batchSetAccountBindings(params)
}

/** 仅供单测重置模块状态。 */
export function resetEgressStateForTests(): void {
  activeEgressController = undefined
}
