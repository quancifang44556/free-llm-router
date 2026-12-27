/**
 * Node.js / Docker / 本地版通用出口代理池与按账号出口 IP 路由引擎。
 *
 * ## 核心机制
 * 1. **统一单点出站适配**：通过 `src/server/cn-proxy.ts` 维护的唯一单点 `fetch` 钩子
 *    （{@link registerNodeEgressFetchHook}）统一分发全渠道出站请求，不再另起炉灶覆写
 *    `globalThis.fetch`，杜绝与既有 `cn-proxy` / `egress` 冲突或双重代理；
 * 2. **上下文嵌套合并**：利用 `AsyncLocalStorage` + {@link mergeEgressContext} 追踪当前请求归属的
 *    `{ uid, realm, provider }`，覆盖全部 23 家供应商、媒体/3D、签到/刷余额、保活续期与任务引擎，
 *    且内层辅助函数不会覆盖外层有效上下文；
 * 3. **全协议零依赖**：支持 `http://`、`https://`、`socks5://`、`socks5h://`；
 * 4. **凭据加密落库 + 实时热更新**：节点池、供应商默认策略与账号绑定存于 SQLite `system_kv`，
 *    代理 URL 经 AES-256-GCM 同步加解密（与 `src/store/crypto.ts` 格式完全兼容），增删改即时热生效；
 * 5. **默认 Fail-Closed + 可选故障回退直连**：绑定代理故障或停用时默认抛出 {@link EgressProxyError}
 *    交由网关换健康账号，绝不静默漂移本机 IP；仅显式开启 `fallbackDirect: true` 时回退原生直连；
 * 6. **100% 兼容既有环境变量**：`CN_UPSTREAM_PROXY`、`GLOBAL_EGRESS_PROXIES`、`GLOBAL_EGRESS_PINNED`
 *    自动以只读 `source: 'env'` 节点/兜底策略接入，不破坏既有 `.env` 部署。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Env } from '../env.js'
import {
  EgressProxyError,
  accountEgressKey,
  buildProxyUrlFromFields,
  fnv1a32,
  formatProbeLocation,
  isLoopbackOrPrivateHost,
  mergeEgressContext,
  parseProxyUrlInput,
  redactAnyProxyUrl,
  registerEgressController,
  type AccountEgressBinding,
  type AccountEgressSummary,
  type EgressActionResult,
  type EgressContext,
  type EgressNodeInput,
  type EgressNodePublic,
  type EgressProbeStatus,
  type EgressProtocol,
  type EgressStatus,
  type ProviderEgressDefault,
} from '../gateway/egress.js'
import {
  dispatchNodeEgressFetch,
  fetchViaProxyUrl,
  isCnUpstreamHost,
  isGlobalUpstreamHost,
  normalizeFetchRequest,
  parseGlobalEgressPinned,
  parseGlobalEgressPool,
  pickGlobalEgressForUid,
  redactProxyUrl,
  registerNodeEgressFetchHook,
  type EgressFetchDispatchResult,
  type GlobalEgressNode,
} from './cn-proxy.js'

const EGRESS_KV_PREFIX = 'server'
const EGRESS_KV_KEY = 'egress_pool_v1'
const MAX_PANEL_NODES = 64
const PROBE_CONCURRENCY = 4
const PROBE_TIMEOUT_MS = 10_000

const DEFAULT_PROBE_URLS = [
  'https://api.ip.sb/geoip',
  'https://ipwho.is/',
  'https://api64.ipify.org?format=json',
] as const

interface StoredPanelNode {
  id: string
  label: string
  protocol: EgressProtocol
  host: string
  port: number
  hasAuth: boolean
  /** 经 AES-256-GCM 加密的完整代理 URL（含认证信息）。 */
  encryptedUrl?: string
  /** 仅当未配置 CREDENTIAL_KEY 且 URL 不含认证信息时使用。 */
  plainUrl?: string
  enabled: boolean
  note: string
  createdAt: number
  updatedAt: number
  lastProbe?: EgressProbeStatus
}

interface PersistedEgressData {
  v: 1
  nodes: StoredPanelNode[]
  providerDefaults: Record<string, ProviderEgressDefault>
  accountBindings: Record<string, AccountEgressBinding>
}

interface RuntimeNode {
  id: string
  label: string
  protocol: EgressProtocol | 'direct'
  host: string
  port: number
  hasAuth: boolean
  /** 运行态内存中的明文代理 URL（严禁序列化到日志或 API 响应）。 */
  rawUrl: string
  maskedUrl: string
  enabled: boolean
  source: 'panel' | 'env'
  note: string
  createdAt: number
  updatedAt: number
  lastProbe?: EgressProbeStatus
}

export interface NodeEgressOptions {
  env: Env
  db: DatabaseSync
  cnProxyUrl?: string
  globalPoolRaw?: string
  globalPinnedRaw?: string
  /** 仅供测试覆写公网 IP 探测地址与本地目标代理开关。 */
  probeUrls?: readonly string[]
  allowPrivateTargetForTests?: boolean
  now?: () => number
}

export interface NodeEgressRuntime {
  label: string
  panelNodeCount: number
  envSummary: string
  dispose: () => void
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function fromBase64Url(str: string): Buffer {
  const padded = str.replaceAll('-', '+').replaceAll('_', '/')
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4))
  return Buffer.from(padded + pad, 'base64')
}

/** 同步版 AES-256-GCM 加密，二进制封装格式与 `src/store/crypto.ts` 100% 一致。 */
function encryptSync(secret: string, plaintext: unknown): string {
  const key = createHash('sha256').update(secret, 'utf8').digest()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.from(JSON.stringify(plaintext), 'utf8')
  const enc = Buffer.concat([cipher.update(data), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({
    v: 1,
    iv: toBase64Url(iv),
    ct: toBase64Url(Buffer.concat([enc, tag])),
  })
}

/** 同步版 AES-256-GCM 解密。 */
function decryptSync<T = unknown>(secret: string, stored: string): T {
  const payload = JSON.parse(stored) as { v?: unknown; iv?: unknown; ct?: unknown }
  if (payload?.v !== 1 || typeof payload.iv !== 'string' || typeof payload.ct !== 'string') {
    throw new Error('加密载荷结构无效')
  }
  const key = createHash('sha256').update(secret, 'utf8').digest()
  const iv = fromBase64Url(payload.iv)
  const ctWithTag = fromBase64Url(payload.ct)
  if (ctWithTag.length < 16) throw new Error('密文长度不足')
  const ct = ctWithTag.subarray(0, ctWithTag.length - 16)
  const tag = ctWithTag.subarray(ctWithTag.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  return JSON.parse(plain) as T
}

function generateNodeId(): string {
  return `eg_${randomBytes(6).toString('hex')}`
}

function parseProbePayload(data: unknown): {
  ip?: string
  country?: string
  region?: string
  city?: string
  isp?: string
} {
  if (!data || typeof data !== 'object') return {}
  const o = data as Record<string, unknown>
  if (o.success === false) return {}
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
  const conn = o.connection && typeof o.connection === 'object' ? (o.connection as Record<string, unknown>) : undefined
  return {
    ip: str(o.ip) ?? str(o.query),
    country: str(o.country) ?? str(o.country_code),
    region: str(o.region) ?? str(o.regionName),
    city: str(o.city),
    isp: str(o.isp) ?? str(o.organization) ?? str(conn?.isp) ?? str(conn?.org),
  }
}

let poolHookSeq = 0

/** 安装 Node.js 通用出口代理池运行时，统一接管面板代理节点池与既有 `.env` 分流规则。 */
export function installNodeEgressRuntime(opts: NodeEgressOptions): NodeEgressRuntime {
  const { env, db } = opts
  const nowFn = opts.now ?? Date.now
  const allowPrivateTarget = Boolean(opts.allowPrivateTargetForTests)
  const probeUrls = opts.probeUrls && opts.probeUrls.length > 0 ? opts.probeUrls : DEFAULT_PROBE_URLS
  const credKey = env.CREDENTIAL_KEY?.trim() ?? ''

  // ── 1. 解析既有 .env 兼容配置（只读 env 节点 + 兜底规则） ──
  const envNodes: RuntimeNode[] = []
  let cnProxyUrlObj: URL | undefined
  if (opts.cnProxyUrl && opts.cnProxyUrl.trim() !== '') {
    const parsed = parseProxyUrlInput(opts.cnProxyUrl.trim())
    if (parsed.ok) {
      cnProxyUrlObj = new URL(parsed.value.normalizedUrl)
      envNodes.push({
        id: 'env:cn',
        label: 'ENV · 国内分流',
        protocol: parsed.value.protocol,
        host: parsed.value.host,
        port: parsed.value.port,
        hasAuth: parsed.value.hasAuth,
        rawUrl: parsed.value.normalizedUrl,
        maskedUrl: parsed.value.maskedUrl,
        enabled: true,
        source: 'env',
        note: '来自环境变量 CN_UPSTREAM_PROXY（只读）',
        createdAt: 0,
        updatedAt: 0,
      })
    } else {
      console.warn(`⚠️ [Egress] 忽略无效的 CN_UPSTREAM_PROXY：${parsed.error}`)
    }
  }

  const globalPool: GlobalEgressNode[] = parseGlobalEgressPool(opts.globalPoolRaw)
  const globalPinned = parseGlobalEgressPinned(opts.globalPinnedRaw)
  globalPool.forEach((gn, idx) => {
    if (gn.url === 'direct') return
    const parsed = parseProxyUrlInput(gn.url)
    if (!parsed.ok) return
    envNodes.push({
      id: `env:global:${idx}`,
      label: `ENV · ${gn.label}`,
      protocol: parsed.value.protocol,
      host: parsed.value.host,
      port: parsed.value.port,
      hasAuth: parsed.value.hasAuth,
      rawUrl: parsed.value.normalizedUrl,
      maskedUrl: parsed.value.maskedUrl,
      enabled: true,
      source: 'env',
      note: '来自环境变量 GLOBAL_EGRESS_PROXIES（只读）',
      createdAt: 0,
      updatedAt: 0,
    })
  })

  // ── 2. 从 SQLite system_kv 加载持久化面板代理池 ──
  const panelNodes = new Map<string, RuntimeNode>()
  const storedPanelNodes = new Map<string, StoredPanelNode>()
  const providerDefaults = new Map<string, ProviderEgressDefault>()
  const accountBindings = new Map<string, AccountEgressBinding>()
  const envProbeCache = new Map<string, EgressProbeStatus>()

  const loadPersisted = () => {
    try {
      const rows = db
        .prepare('SELECT value FROM system_kv WHERE prefix = ? AND key = ?')
        .all(EGRESS_KV_PREFIX, EGRESS_KV_KEY) as Array<{ value: string }>
      if (!rows.length || !rows[0]?.value) return
      const data = JSON.parse(rows[0].value) as Partial<PersistedEgressData>
      if (Array.isArray(data.nodes)) {
        for (const item of data.nodes) {
          if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
          let rawUrl = ''
          if (typeof item.encryptedUrl === 'string' && item.encryptedUrl) {
            if (!credKey) {
              console.warn(`⚠️ [Egress] 缺少 CREDENTIAL_KEY，无法解密代理节点 ${item.id}`)
              continue
            }
            try {
              rawUrl = decryptSync<string>(credKey, item.encryptedUrl)
            } catch (err) {
              console.warn(
                `⚠️ [Egress] 解密代理节点 ${item.id} 失败：`,
                err instanceof Error ? err.message : String(err),
              )
              continue
            }
          } else if (typeof item.plainUrl === 'string' && item.plainUrl) {
            rawUrl = item.plainUrl
          }
          const parsed = parseProxyUrlInput(rawUrl)
          if (!parsed.ok) continue
          storedPanelNodes.set(item.id, item)
          panelNodes.set(item.id, {
            id: item.id,
            label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : parsed.value.host,
            protocol: parsed.value.protocol,
            host: parsed.value.host,
            port: parsed.value.port,
            hasAuth: parsed.value.hasAuth,
            rawUrl: parsed.value.normalizedUrl,
            maskedUrl: parsed.value.maskedUrl,
            enabled: item.enabled !== false,
            source: 'panel',
            note: typeof item.note === 'string' ? item.note : '',
            createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
            updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
            ...(item.lastProbe ? { lastProbe: item.lastProbe } : {}),
          })
        }
      }
      if (data.providerDefaults && typeof data.providerDefaults === 'object') {
        for (const [prov, rule] of Object.entries(data.providerDefaults)) {
          if (!prov || !rule || typeof rule !== 'object') continue
          if (rule.mode === 'direct' || rule.mode === 'hash' || rule.mode === 'node') {
            providerDefaults.set(prov, {
              mode: rule.mode,
              ...(typeof rule.nodeId === 'string' && rule.nodeId ? { nodeId: rule.nodeId } : {}),
              ...(rule.fallbackDirect === true ? { fallbackDirect: true } : {}),
            })
          }
        }
      }
      if (data.accountBindings && typeof data.accountBindings === 'object') {
        for (const [key, binding] of Object.entries(data.accountBindings)) {
          if (!key || !binding || typeof binding.target !== 'string' || !binding.target.trim()) continue
          accountBindings.set(key, {
            target: binding.target.trim(),
            ...(binding.fallbackDirect === true ? { fallbackDirect: true } : {}),
            updatedAt: typeof binding.updatedAt === 'number' ? binding.updatedAt : 0,
          })
        }
      }
    } catch (err) {
      console.warn('⚠️ [Egress] 加载代理池配置失败：', err instanceof Error ? err.message : String(err))
    }
  }

  const persist = () => {
    const payload: PersistedEgressData = {
      v: 1,
      nodes: [...storedPanelNodes.values()],
      providerDefaults: Object.fromEntries(providerDefaults.entries()),
      accountBindings: Object.fromEntries(accountBindings.entries()),
    }
    db.prepare(
      `INSERT INTO system_kv (prefix, key, value) VALUES (?, ?, ?)
       ON CONFLICT(prefix, key) DO UPDATE SET value = excluded.value`,
    ).run(EGRESS_KV_PREFIX, EGRESS_KV_KEY, JSON.stringify(payload))
  }

  loadPersisted()

  const findNodeById = (id: string): RuntimeNode | undefined => {
    return panelNodes.get(id) ?? envNodes.find((n) => n.id === id)
  }

  const enabledPanelNodes = (): RuntimeNode[] => {
    return [...panelNodes.values()].filter((n) => n.enabled)
  }

  const countBoundAccounts = (nodeId: string): number => {
    let count = 0
    for (const b of accountBindings.values()) {
      if (b.target === nodeId) count += 1
    }
    return count
  }

  const toPublicNode = (n: RuntimeNode): EgressNodePublic => {
    const lastProbe = n.source === 'env' ? (envProbeCache.get(n.id) ?? n.lastProbe) : n.lastProbe
    return {
      id: n.id,
      label: n.label,
      protocol: n.protocol,
      maskedUrl: n.maskedUrl,
      host: n.host,
      port: n.port,
      hasAuth: n.hasAuth,
      enabled: n.enabled,
      source: n.source,
      note: n.note,
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      boundCount: countBoundAccounts(n.id),
      ...(lastProbe ? { lastProbe } : {}),
    }
  }

  const buildStatus = (): EgressStatus => ({
    supported: true,
    readonlyReason: '',
    nodes: [...[...panelNodes.values()].map(toPublicNode), ...envNodes.map(toPublicNode)],
    providerDefaults: Object.fromEntries(providerDefaults.entries()),
    accountBindings: Object.fromEntries(accountBindings.entries()),
    envCompat: {
      ...(cnProxyUrlObj ? { cnProxy: redactProxyUrl(cnProxyUrlObj.toString()) } : {}),
      globalPoolCount: globalPool.length,
      globalPinnedCount: globalPinned.size,
    },
  })

  /** 解析指定账号的最终生效出口摘要（用于面板列表回显与路由诊断）。 */
  const resolveAccountSummary = (params: {
    uid: string
    realm: string
    provider: string
  }): AccountEgressSummary => {
    const key = accountEgressKey(params.realm, params.uid)
    const binding = accountBindings.get(key)

    const formatNodeHit = (
      node: RuntimeNode | undefined,
      source: AccountEgressSummary['effectiveSource'],
      target: string,
      fallbackDirect: boolean,
    ): AccountEgressSummary => {
      if (!node || !node.enabled) {
        if (fallbackDirect) {
          return {
            target,
            fallbackDirect,
            effectiveSource: source,
            effectiveNodeId: 'direct',
            effectiveLabel: node ? `${node.label}（已停用→直连）` : '节点已删（→直连）',
            unavailable: true,
          }
        }
        return {
          target,
          fallbackDirect,
          effectiveSource: source,
          effectiveNodeId: 'unavailable',
          effectiveLabel: node ? `${node.label}（已停用）` : '绑定节点已删除',
          unavailable: true,
        }
      }
      const probe = node.source === 'env' ? (envProbeCache.get(node.id) ?? node.lastProbe) : node.lastProbe
      const loc = formatProbeLocation(probe)
      return {
        target,
        fallbackDirect,
        effectiveSource: source,
        effectiveNodeId: node.id,
        effectiveLabel: node.label,
        ...(probe?.ip ? { effectiveIp: probe.ip } : {}),
        ...(loc ? { effectiveLocation: loc } : {}),
      }
    }

    // 1. 单账号显式绑定
    if (binding) {
      if (binding.target === 'direct') {
        return {
          target: 'direct',
          fallbackDirect: Boolean(binding.fallbackDirect),
          effectiveSource: 'account',
          effectiveNodeId: 'direct',
          effectiveLabel: '本机直连',
        }
      }
      return formatNodeHit(findNodeById(binding.target), 'account', binding.target, Boolean(binding.fallbackDirect))
    }

    // 2. 供应商默认策略
    const provRule = providerDefaults.get(params.provider)
    if (provRule) {
      if (provRule.mode === 'direct') {
        return {
          target: 'inherit',
          fallbackDirect: Boolean(provRule.fallbackDirect),
          effectiveSource: 'provider',
          effectiveNodeId: 'direct',
          effectiveLabel: '本机直连',
        }
      }
      if (provRule.mode === 'node' && provRule.nodeId) {
        return formatNodeHit(findNodeById(provRule.nodeId), 'provider', 'inherit', Boolean(provRule.fallbackDirect))
      }
      if (provRule.mode === 'hash') {
        const pool = enabledPanelNodes()
        if (pool.length > 0) {
          const picked = pool[fnv1a32(`${params.realm}:${params.uid}`) % pool.length]!
          return formatNodeHit(picked, 'provider', 'inherit', Boolean(provRule.fallbackDirect))
        }
      }
    }

    // 3. 环境变量兼容层（CN_UPSTREAM_PROXY / GLOBAL_EGRESS_*）
    if (params.provider === 'workbuddy' || params.realm === 'global') {
      const gn = pickGlobalEgressForUid(params.uid, globalPool, globalPinned)
      if (gn && gn.url !== 'direct') {
        const matchedEnv = envNodes.find((n) => n.rawUrl === gn.url)
        return {
          target: 'inherit',
          fallbackDirect: false,
          effectiveSource: 'env',
          effectiveNodeId: matchedEnv?.id ?? 'env:global',
          effectiveLabel: matchedEnv?.label ?? `ENV · ${gn.label}`,
          ...(matchedEnv && envProbeCache.get(matchedEnv.id)?.ip
            ? { effectiveIp: envProbeCache.get(matchedEnv.id)!.ip }
            : {}),
        }
      }
    }
    if (
      cnProxyUrlObj &&
      (params.provider === 'buddy' || params.provider === 'raccoon' || (params.realm === 'cn' && !params.provider))
    ) {
      const cnNode = envNodes.find((n) => n.id === 'env:cn')
      return {
        target: 'inherit',
        fallbackDirect: false,
        effectiveSource: 'env',
        effectiveNodeId: 'env:cn',
        effectiveLabel: cnNode?.label ?? 'ENV · 国内分流',
        ...(cnNode && envProbeCache.get(cnNode.id)?.ip ? { effectiveIp: envProbeCache.get(cnNode.id)!.ip } : {}),
      }
    }

    // 4. 默认直连
    return {
      target: 'inherit',
      fallbackDirect: false,
      effectiveSource: 'direct',
      effectiveNodeId: 'direct',
      effectiveLabel: '本机直连',
    }
  }

  /** 将明文 URL 序列化为加密存储结构（含认证信息的 URL 严禁明文落盘）。 */
  const encodeNodeForStorage = (
    id: string,
    label: string,
    parsed: ReturnType<typeof parseProxyUrlInput> & { ok: true },
    enabled: boolean,
    note: string,
    createdAt: number,
    updatedAt: number,
    lastProbe?: EgressProbeStatus,
  ): { ok: true; stored: StoredPanelNode } | { ok: false; error: string } => {
    const v = parsed.value
    if (credKey) {
      return {
        ok: true,
        stored: {
          id,
          label,
          protocol: v.protocol,
          host: v.host,
          port: v.port,
          hasAuth: v.hasAuth,
          encryptedUrl: encryptSync(credKey, v.normalizedUrl),
          enabled,
          note,
          createdAt,
          updatedAt,
          ...(lastProbe ? { lastProbe } : {}),
        },
      }
    }
    if (v.hasAuth) {
      return {
        ok: false,
        error: '未配置 CREDENTIAL_KEY，拒绝明文存储含认证凭据的代理节点',
      }
    }
    return {
      ok: true,
      stored: {
        id,
        label,
        protocol: v.protocol,
        host: v.host,
        port: v.port,
        hasAuth: false,
        plainUrl: v.normalizedUrl,
        enabled,
        note,
        createdAt,
        updatedAt,
        ...(lastProbe ? { lastProbe } : {}),
      },
    }
  }

  const resolveInputProxyUrl = (
    input: EgressNodeInput,
    existing?: RuntimeNode,
  ): ReturnType<typeof parseProxyUrlInput> => {
    const rawUrl = typeof input.url === 'string' ? input.url.trim() : ''
    if (rawUrl) {
      const parsed = parseProxyUrlInput(rawUrl)
      if (!parsed.ok) return parsed
      // 若用户传了无密码的脱敏地址或保留原密码标志且主机端口未变，自动保留原认证信息
      if (
        existing &&
        input.keepPassword !== false &&
        parsed.value.password === '***' &&
        existing.hasAuth
      ) {
        const oldParsed = parseProxyUrlInput(existing.rawUrl)
        if (oldParsed.ok) {
          return buildProxyUrlFromFields({
            protocol: parsed.value.protocol,
            host: parsed.value.host,
            port: parsed.value.port,
            username: parsed.value.username || oldParsed.value.username,
            password: oldParsed.value.password,
          })
        }
      }
      return parsed
    }

    if (input.host !== undefined || input.protocol !== undefined || input.port !== undefined) {
      const oldParsed = existing ? parseProxyUrlInput(existing.rawUrl) : undefined
      const oldVal = oldParsed && oldParsed.ok ? oldParsed.value : undefined
      const protocol = input.protocol ?? oldVal?.protocol ?? 'http'
      const host = input.host ?? oldVal?.host ?? ''
      const port = input.port ?? oldVal?.port ?? (protocol === 'https' ? 443 : protocol === 'http' ? 80 : 1080)
      const username = input.username !== undefined ? input.username : (oldVal?.username ?? '')
      let password = input.password ?? ''
      if (password === '' && input.keepPassword !== false && oldVal && username !== '') {
        password = oldVal.password
      }
      return buildProxyUrlFromFields({ protocol, host, port, username, password })
    }

    if (existing) {
      return parseProxyUrlInput(existing.rawUrl)
    }
    return { ok: false, error: '请填写代理地址（如 http://host:port 或 socks5://user:pass@host:port）' }
  }

  // ── 3. 节点 CRUD 与测速 ──
  const createNode = async (input: EgressNodeInput): Promise<EgressActionResult<{ node: EgressNodePublic }>> => {
    if (panelNodes.size >= MAX_PANEL_NODES) {
      return {
        ok: false,
        status: 400,
        code: 'too_many_nodes',
        error: `代理节点数量已达上限（${MAX_PANEL_NODES} 个）`,
        state: buildStatus(),
      }
    }
    const parsed = resolveInputProxyUrl(input)
    if (!parsed.ok) {
      return { ok: false, status: 400, code: 'invalid_url', error: parsed.error, state: buildStatus() }
    }
    const now = nowFn()
    const id = generateNodeId()
    const label =
      typeof input.label === 'string' && input.label.trim() !== ''
        ? input.label.trim().slice(0, 48)
        : `${parsed.value.host}:${parsed.value.port}`
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, 200) : ''
    const enabled = input.enabled !== false

    const enc = encodeNodeForStorage(id, label, parsed, enabled, note, now, now)
    if (!enc.ok) {
      return { ok: false, status: 400, code: 'missing_credential_key', error: enc.error, state: buildStatus() }
    }

    const rtNode: RuntimeNode = {
      id,
      label,
      protocol: parsed.value.protocol,
      host: parsed.value.host,
      port: parsed.value.port,
      hasAuth: parsed.value.hasAuth,
      rawUrl: parsed.value.normalizedUrl,
      maskedUrl: parsed.value.maskedUrl,
      enabled,
      source: 'panel',
      note,
      createdAt: now,
      updatedAt: now,
    }
    storedPanelNodes.set(id, enc.stored)
    panelNodes.set(id, rtNode)
    persist()
    return { ok: true, data: { node: toPublicNode(rtNode) }, state: buildStatus() }
  }

  const updateNode = async (
    id: string,
    input: EgressNodeInput,
  ): Promise<EgressActionResult<{ node: EgressNodePublic }>> => {
    const existing = panelNodes.get(id)
    if (!existing) {
      const isEnv = envNodes.some((n) => n.id === id)
      return {
        ok: false,
        status: isEnv ? 400 : 404,
        code: isEnv ? 'readonly_env_node' : 'node_not_found',
        error: isEnv ? '环境变量导入的节点为只读，请在 .env 中修改' : '代理节点不存在',
        state: buildStatus(),
      }
    }
    const parsed = resolveInputProxyUrl(input, existing)
    if (!parsed.ok) {
      return { ok: false, status: 400, code: 'invalid_url', error: parsed.error, state: buildStatus() }
    }
    const now = nowFn()
    const label =
      typeof input.label === 'string' && input.label.trim() !== ''
        ? input.label.trim().slice(0, 48)
        : existing.label
    const note = input.note !== undefined ? String(input.note).trim().slice(0, 200) : existing.note
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled
    const urlChanged = parsed.value.normalizedUrl !== existing.rawUrl
    const lastProbe = urlChanged ? undefined : existing.lastProbe

    const enc = encodeNodeForStorage(id, label, parsed, enabled, note, existing.createdAt, now, lastProbe)
    if (!enc.ok) {
      return { ok: false, status: 400, code: 'missing_credential_key', error: enc.error, state: buildStatus() }
    }

    const updated: RuntimeNode = {
      id,
      label,
      protocol: parsed.value.protocol,
      host: parsed.value.host,
      port: parsed.value.port,
      hasAuth: parsed.value.hasAuth,
      rawUrl: parsed.value.normalizedUrl,
      maskedUrl: parsed.value.maskedUrl,
      enabled,
      source: 'panel',
      note,
      createdAt: existing.createdAt,
      updatedAt: now,
      ...(lastProbe ? { lastProbe } : {}),
    }
    storedPanelNodes.set(id, enc.stored)
    panelNodes.set(id, updated)
    persist()
    return { ok: true, data: { node: toPublicNode(updated) }, state: buildStatus() }
  }

  const deleteNode = async (id: string, delOpts?: { forceUnbind?: boolean }): Promise<EgressActionResult> => {
    const existing = panelNodes.get(id)
    if (!existing) {
      const isEnv = envNodes.some((n) => n.id === id)
      return {
        ok: false,
        status: isEnv ? 400 : 404,
        code: isEnv ? 'readonly_env_node' : 'node_not_found',
        error: isEnv ? '环境变量导入的节点不能在面板删除' : '代理节点不存在',
        state: buildStatus(),
      }
    }
    const bound = countBoundAccounts(id)
    const boundProviders = [...providerDefaults.entries()].filter(([, r]) => r.mode === 'node' && r.nodeId === id)
    if ((bound > 0 || boundProviders.length > 0) && !delOpts?.forceUnbind) {
      return {
        ok: false,
        status: 409,
        code: 'node_in_use',
        error: `节点「${existing.label}」仍被 ${bound} 个账号${boundProviders.length > 0 ? `、${boundProviders.length} 个供应商默认规则` : ''}引用，请先解绑或勾选「强制删除并解绑」`,
        state: buildStatus(),
      }
    }
    for (const [k, b] of accountBindings.entries()) {
      if (b.target === id) accountBindings.delete(k)
    }
    for (const [prov] of boundProviders) {
      providerDefaults.delete(prov)
    }
    panelNodes.delete(id)
    storedPanelNodes.delete(id)
    persist()
    return { ok: true, state: buildStatus() }
  }

  const probeSingleProxyUrl = async (rawUrl: string): Promise<EgressProbeStatus> => {
    const startedAt = nowFn()
    let proxyUrl: URL
    try {
      proxyUrl = new URL(rawUrl)
    } catch {
      return { ok: false, testedAt: startedAt, latencyMs: 0, error: '代理地址无效' }
    }
    let lastErr = '探测失败'
    for (const target of probeUrls) {
      const t0 = nowFn()
      try {
        const res = await fetchViaProxyUrl(proxyUrl, new URL(target), {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': 'free-llm-router-egress-probe/1.0',
          },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        })
        const latencyMs = Math.max(1, nowFn() - t0)
        if (!res.ok) {
          lastErr = `探测接口返回 HTTP ${res.status}`
          continue
        }
        const text = await res.text()
        let parsed: ReturnType<typeof parseProbePayload> = {}
        try {
          parsed = parseProbePayload(JSON.parse(text))
        } catch {
          const ipTrim = text.trim()
          if (/^[0-9a-fA-F:.]{3,45}$/.test(ipTrim)) parsed = { ip: ipTrim }
        }
        if (parsed.ip) {
          return {
            ok: true,
            testedAt: nowFn(),
            latencyMs,
            ...parsed,
          }
        }
        lastErr = '探测接口未返回有效出口 IP'
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }
    return {
      ok: false,
      testedAt: nowFn(),
      latencyMs: Math.max(1, nowFn() - startedAt),
      error: lastErr,
    }
  }

  const testNodes = async (
    testOpts?: { id?: string; url?: string },
  ): Promise<EgressActionResult<{ results: Record<string, EgressProbeStatus> }>> => {
    if (testOpts?.url) {
      const parsed = parseProxyUrlInput(testOpts.url)
      if (!parsed.ok) {
        return { ok: false, status: 400, code: 'invalid_url', error: parsed.error, state: buildStatus() }
      }
      const probe = await probeSingleProxyUrl(parsed.value.normalizedUrl)
      return {
        ok: probe.ok,
        status: probe.ok ? 200 : 502,
        ...(probe.error ? { error: probe.error } : {}),
        data: { results: { preview: probe } },
        state: buildStatus(),
      }
    }

    const targets: RuntimeNode[] = []
    if (testOpts?.id) {
      const found = findNodeById(testOpts.id)
      if (!found) {
        return { ok: false, status: 404, code: 'node_not_found', error: '代理节点不存在', state: buildStatus() }
      }
      targets.push(found)
    } else {
      for (const n of panelNodes.values()) {
        if (n.enabled) targets.push(n)
      }
      for (const n of envNodes) {
        if (n.enabled) targets.push(n)
      }
    }

    const results: Record<string, EgressProbeStatus> = {}
    let panelDirty = false
    for (let i = 0; i < targets.length; i += PROBE_CONCURRENCY) {
      const chunk = targets.slice(i, i + PROBE_CONCURRENCY)
      await Promise.all(
        chunk.map(async (node) => {
          const probe = await probeSingleProxyUrl(node.rawUrl)
          results[node.id] = probe
          if (node.source === 'panel') {
            node.lastProbe = probe
            const stored = storedPanelNodes.get(node.id)
            if (stored) {
              stored.lastProbe = probe
              panelDirty = true
            }
          } else {
            envProbeCache.set(node.id, probe)
          }
        }),
      )
    }
    if (panelDirty) persist()
    return { ok: true, data: { results }, state: buildStatus() }
  }

  const setProviderDefault = async (
    provider: string,
    patch: ProviderEgressDefault | null,
  ): Promise<EgressActionResult> => {
    const cleanProv = provider.trim()
    if (!cleanProv || cleanProv.length > 64) {
      return { ok: false, status: 400, code: 'invalid_provider', error: 'provider 必填', state: buildStatus() }
    }
    if (patch === null) {
      providerDefaults.delete(cleanProv)
      persist()
      return { ok: true, state: buildStatus() }
    }
    if (patch.mode !== 'direct' && patch.mode !== 'hash' && patch.mode !== 'node') {
      return { ok: false, status: 400, code: 'invalid_mode', error: '默认策略仅支持 direct / hash / node', state: buildStatus() }
    }
    if (patch.mode === 'node') {
      if (!patch.nodeId || !findNodeById(patch.nodeId)) {
        return { ok: false, status: 404, code: 'node_not_found', error: '指定的默认代理节点不存在', state: buildStatus() }
      }
    }
    providerDefaults.set(cleanProv, {
      mode: patch.mode,
      ...(patch.mode === 'node' && patch.nodeId ? { nodeId: patch.nodeId } : {}),
      ...(patch.fallbackDirect === true ? { fallbackDirect: true } : {}),
    })
    persist()
    return { ok: true, state: buildStatus() }
  }

  const validateBindingTarget = (target: string): { ok: true; clean: string } | { ok: false; error: string; status: number } => {
    const clean = target.trim()
    if (!clean || clean === 'inherit') return { ok: true, clean: 'inherit' }
    if (clean === 'direct') return { ok: true, clean: 'direct' }
    if (!findNodeById(clean)) {
      return { ok: false, status: 404, error: `目标代理节点不存在：${clean}` }
    }
    return { ok: true, clean }
  }

  const setAccountBinding = async (params: {
    uid: string
    realm: string
    target: string
    fallbackDirect?: boolean
  }): Promise<EgressActionResult<{ binding: AccountEgressBinding | null }>> => {
    const uid = params.uid.trim()
    if (!uid) {
      return { ok: false, status: 400, code: 'invalid_uid', error: 'uid 必填', state: buildStatus() }
    }
    const realm = params.realm.trim() || 'cn'
    const v = validateBindingTarget(params.target)
    if (!v.ok) {
      return { ok: false, status: v.status, code: 'invalid_target', error: v.error, state: buildStatus() }
    }
    const key = accountEgressKey(realm, uid)
    if (v.clean === 'inherit') {
      accountBindings.delete(key)
      persist()
      return { ok: true, data: { binding: null }, state: buildStatus() }
    }
    const binding: AccountEgressBinding = {
      target: v.clean,
      ...(params.fallbackDirect === true ? { fallbackDirect: true } : {}),
      updatedAt: nowFn(),
    }
    accountBindings.set(key, binding)
    persist()
    return { ok: true, data: { binding }, state: buildStatus() }
  }

  const batchSetAccountBindings = async (params: {
    accounts: Array<{ uid: string; realm: string }>
    target: string
    fallbackDirect?: boolean
  }): Promise<EgressActionResult<{ updated: number }>> => {
    if (!Array.isArray(params.accounts) || params.accounts.length === 0) {
      return { ok: false, status: 400, code: 'empty_accounts', error: '请至少选择一个账号', state: buildStatus() }
    }
    const v = validateBindingTarget(params.target)
    if (!v.ok) {
      return { ok: false, status: v.status, code: 'invalid_target', error: v.error, state: buildStatus() }
    }
    const now = nowFn()
    let updated = 0
    for (const item of params.accounts) {
      const uid = typeof item?.uid === 'string' ? item.uid.trim() : ''
      if (!uid) continue
      const realm = typeof item?.realm === 'string' && item.realm.trim() ? item.realm.trim() : 'cn'
      const key = accountEgressKey(realm, uid)
      if (v.clean === 'inherit') {
        accountBindings.delete(key)
      } else {
        accountBindings.set(key, {
          target: v.clean,
          ...(params.fallbackDirect === true ? { fallbackDirect: true } : {}),
          updatedAt: now,
        })
      }
      updated += 1
    }
    persist()
    return { ok: true, data: { updated }, state: buildStatus() }
  }

  // ── 4. AsyncLocalStorage 与唯一单点出站适配钩子 ──
  const als = new AsyncLocalStorage<EgressContext>()

  type RouteDecision =
    | { kind: 'unmatched' }
    | { kind: 'explicit_direct' }
    | { kind: 'proxy'; node: RuntimeNode; fallbackDirect: boolean }
    | { kind: 'fail_closed'; reason: string; nodeId?: string }

  const decideRouteForTarget = (
    targetUrl: URL,
    ctx: EgressContext | undefined,
    headerUid: string,
  ): RouteDecision => {
    // 0. 显式临时覆盖（如新增账号登录弹窗指定出口）
    if (ctx?.overrideTarget && ctx.overrideTarget !== 'inherit') {
      if (ctx.overrideTarget === 'direct') return { kind: 'explicit_direct' }
      const node = findNodeById(ctx.overrideTarget)
      if (!node || !node.enabled) {
        if (ctx.fallbackDirect) return { kind: 'explicit_direct' }
        return {
          kind: 'fail_closed',
          nodeId: ctx.overrideTarget,
          reason: `指定出口节点（${node?.label ?? ctx.overrideTarget}）已停用或不存在`,
        }
      }
      return { kind: 'proxy', node, fallbackDirect: Boolean(ctx.fallbackDirect) }
    }

    // 1. 单账号显式绑定（严格按当前分片 realm 精确匹配；仅在调用方未指定 realm 时兜底查两分片，防跨分片串台）
    const uid = ctx?.uid?.trim() || ''
    const realm = ctx?.realm?.trim() || ''
    const provider = ctx?.provider?.trim() || ''
    if (uid) {
      const binding = realm
        ? accountBindings.get(accountEgressKey(realm, uid))
        : (accountBindings.get(accountEgressKey('cn', uid)) ??
            accountBindings.get(accountEgressKey('global', uid)))
      if (binding) {
        if (binding.target === 'direct') return { kind: 'explicit_direct' }
        const node = findNodeById(binding.target)
        if (!node || !node.enabled) {
          if (binding.fallbackDirect) return { kind: 'explicit_direct' }
          return {
            kind: 'fail_closed',
            nodeId: binding.target,
            reason: `账号 ${uid} 绑定出口节点「${node?.label ?? binding.target}」已停用或不存在，已按 Fail-Closed 拦截直连`,
          }
        }
        return { kind: 'proxy', node, fallbackDirect: Boolean(binding.fallbackDirect) }
      }
    }

    // 2. 供应商默认策略
    if (provider) {
      const rule = providerDefaults.get(provider)
      if (rule) {
        if (rule.mode === 'direct') return { kind: 'explicit_direct' }
        if (rule.mode === 'node' && rule.nodeId) {
          const node = findNodeById(rule.nodeId)
          if (!node || !node.enabled) {
            if (rule.fallbackDirect) return { kind: 'explicit_direct' }
            return {
              kind: 'fail_closed',
              nodeId: rule.nodeId,
              reason: `供应商 ${provider} 默认出口节点「${node?.label ?? rule.nodeId}」已停用或不存在，已按 Fail-Closed 拦截直连`,
            }
          }
          return { kind: 'proxy', node, fallbackDirect: Boolean(rule.fallbackDirect) }
        }
        if (rule.mode === 'hash' && uid) {
          const pool = enabledPanelNodes()
          if (pool.length > 0) {
            const picked = pool[fnv1a32(`${realm || 'cn'}:${uid}`) % pool.length]!
            return { kind: 'proxy', node: picked, fallbackDirect: Boolean(rule.fallbackDirect) }
          }
        }
      }
    }

    // 3. 环境变量兼容层（与既有 cn-proxy.ts 行为 100% 一致）
    if (cnProxyUrlObj && isCnUpstreamHost(targetUrl.hostname)) {
      const cnNode = envNodes.find((n) => n.id === 'env:cn')
      if (cnNode) return { kind: 'proxy', node: cnNode, fallbackDirect: false }
    }
    if ((globalPool.length > 0 || globalPinned.size > 0) && isGlobalUpstreamHost(targetUrl.hostname)) {
      const effUid = uid || headerUid
      const gn = pickGlobalEgressForUid(effUid, globalPool, globalPinned)
      if (gn && gn.url === 'direct') {
        return { kind: 'explicit_direct' }
      }
      if (gn && gn.url !== 'direct') {
        const parsed = parseProxyUrlInput(gn.url)
        if (parsed.ok) {
          return {
            kind: 'proxy',
            node: {
              id: 'env:global:matched',
              label: gn.label,
              protocol: parsed.value.protocol,
              host: parsed.value.host,
              port: parsed.value.port,
              hasAuth: parsed.value.hasAuth,
              rawUrl: parsed.value.normalizedUrl,
              maskedUrl: parsed.value.maskedUrl,
              enabled: true,
              source: 'env',
              note: '',
              createdAt: 0,
              updatedAt: 0,
            },
            fallbackDirect: false,
          }
        }
      }
    }

    return { kind: 'unmatched' }
  }

  poolHookSeq += 1
  const uninstallFetchHook = registerNodeEgressFetchHook({
    id: `egress-pool:${poolHookSeq}`,
    priority: 100,
    async dispatch(input, init, baseFetch): Promise<EgressFetchDispatchResult> {
      let targetUrl: URL
      try {
        targetUrl =
          input instanceof Request ? new URL(input.url) : input instanceof URL ? input : new URL(String(input))
      } catch {
        return { handled: false }
      }

      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        return { handled: false }
      }
      if (!allowPrivateTarget && isLoopbackOrPrivateHost(targetUrl.hostname)) {
        // 目标是回环/私网地址：显式放行原生直连，阻止落入任何低优先级代理 hook
        return { handled: true, response: await baseFetch(input, init) }
      }

      const ctx = als.getStore()
      const hasGlobalEnv = (globalPool.length > 0 || globalPinned.size > 0) && isGlobalUpstreamHost(targetUrl.hostname)
      const hasCnEnv = cnProxyUrlObj !== undefined && isCnUpstreamHost(targetUrl.hostname)

      if (!ctx && !hasCnEnv && !hasGlobalEnv) {
        return { handled: false }
      }

      // 仅在需要读取 `x-user-id`（国际服 env 兜底）时读取头，避免提前消费 Request body
      let headerUid = ''
      if (!ctx?.uid && hasGlobalEnv) {
        if (input instanceof Request) headerUid = input.headers.get('x-user-id') ?? ''
        else if (init?.headers) headerUid = new Headers(init.headers).get('x-user-id') ?? ''
      }

      const decision = decideRouteForTarget(targetUrl, ctx, headerUid)
      if (decision.kind === 'unmatched') {
        return { handled: false }
      }
      if (decision.kind === 'explicit_direct') {
        // 显式绑定 direct / 强制直连：直接走原生 baseFetch，绝不落入低优先级 legacy-upstream 代理
        return { handled: true, response: await baseFetch(input, init) }
      }
      if (decision.kind === 'fail_closed') {
        throw new EgressProxyError(decision.reason, {
          code: 'egress_fail_closed',
          ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
        })
      }

      const norm = await normalizeFetchRequest(input, init)
      try {
        const response = await fetchViaProxyUrl(new URL(decision.node.rawUrl), norm.url, norm.init)
        return { handled: true, response }
      } catch (err) {
        if (norm.init.signal?.aborted) throw err
        const msg = err instanceof Error ? err.message : String(err)
        if (decision.fallbackDirect) {
          console.warn(
            `⚠️ [Egress] 出口节点「${decision.node.label}」(${redactAnyProxyUrl(decision.node.rawUrl)}) 连接失败，已按配置回退本机直连：${msg}`,
          )
          return { handled: true, response: await baseFetch(norm.url, norm.init) }
        }
        throw new EgressProxyError(
          `出口节点「${decision.node.label}」连接失败（Fail-Closed）：${msg}`,
          { code: 'egress_connect_failed', nodeId: decision.node.id, cause: err },
        )
      }
    },
  })

  registerEgressController({
    getStatus: buildStatus,
    resolveAccountSummary,
    getCurrentContext: () => als.getStore(),
    runWithContext: <T>(ctx: EgressContext, fn: () => T): T => als.run(mergeEgressContext(als.getStore(), ctx), fn),
    fetch: (input, init) => dispatchNodeEgressFetch(input, init),
    createNode,
    updateNode,
    deleteNode,
    testNodes,
    setProviderDefault,
    setAccountBinding,
    batchSetAccountBindings,
  })

  const envParts: string[] = []
  if (cnProxyUrlObj) envParts.push(`CN=${redactProxyUrl(cnProxyUrlObj.toString())}`)
  if (globalPool.length > 0) {
    envParts.push(`Global=${globalPool.map((n) => n.label).join(',')}`)
  }
  if (globalPinned.size > 0) envParts.push(`显式绑定 ${globalPinned.size} 号`)
  const envSummary = envParts.join(' · ')
  const label =
    panelNodes.size > 0
      ? `面板节点池 ${panelNodes.size} 个${envSummary ? ` + ${envSummary}` : ''}`
      : envSummary || '已就绪（默认直连，可在面板配置代理池）'

  let disposed = false
  return {
    label,
    panelNodeCount: panelNodes.size,
    envSummary,
    dispose() {
      if (disposed) return
      disposed = true
      uninstallFetchHook()
      registerEgressController(undefined)
    },
  }
}
