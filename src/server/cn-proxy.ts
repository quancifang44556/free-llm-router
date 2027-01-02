/**
 * Node.js 运行时专属：国内外上游分流与国际服多出口固定绑定代理。
 *
 * ## 设计与安全原则
 * 1. **国内分流（`CN_UPSTREAM_PROXY`）**：仅对 `*.workbuddy.cn` / `*.codebuddy.cn` /
 *    `copilot.tencent.com` / `acc.tencent.com` / `xiaohuanxiong.com` / `doubao.com` 走指定代理（如广州阿里云隧道），
 *    避免海外机房多号风控；其中 `xiaohuanxiong.com`（商汤小浣熊）直连会被 nginx 空体 403 拦截，
 *    `doubao.com`（字节豆包工作）走国内出口避免海外机房风控/限流。
 * 2. **国际服一号一固定出口（`GLOBAL_EGRESS_PROXIES` + `GLOBAL_EGRESS_PINNED`）**：
 *    - 仅对 `*.workbuddy.ai` / `*.codebuddy.ai` 生效；
 *    - 优先匹配显式绑定 `uid -> node`（存量老号锁 `TY-JP` 防跨国漂移），其余按 `FNV-1a` 确定性分配；
 *    - **Fail-Closed**：绑定的代理故障时直接抛错交给网关换健康账号，绝不静默回退本机直出造成 IP 漂移。
 * 3. **零外部依赖**：仅用 Node 内置 `node:http` / `node:https` / `node:tls` / `node:zlib` / `node:stream`，
 *    严格校验证书（`rejectUnauthorized: true`），完整支持 SSE 流式透传、gzip/br/deflate 解压与 `AbortSignal`。
 */

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import zlib from 'node:zlib'
import { Readable } from 'node:stream'

const CN_UPSTREAM_SUFFIXES = [
  'workbuddy.cn',
  'codebuddy.cn',
  'copilot.tencent.com',
  'acc.tencent.com',
  // 商汤小浣熊（Raccoon）：海外/机房 IP 直连被 nginx 空体 403 拦截，须走国内出口
  'xiaohuanxiong.com',
  // 字节豆包工作（DoubaoWork）：www.doubao.com / accounts.doubao.com 走国内出口，避免海外机房风控/限流
  'doubao.com',
] as const

const GLOBAL_UPSTREAM_SUFFIXES = [
  'workbuddy.ai',
  'codebuddy.ai',
] as const

export interface GlobalEgressNode {
  /** `'direct'` 表示本机直连，其余为 `http://` 或 `https://` 代理 URL（可含 Basic Auth）。 */
  url: string
  /** 日志展示用节点标签（如 `TY-JP`、`EUK-FR`、`AMD-US2`）。 */
  label: string
}

export interface UpstreamProxyOptions {
  cnProxyUrl?: string
  globalPoolRaw?: string
  globalPinnedRaw?: string
}

export interface InstalledUpstreamProxies {
  uninstall: () => void
  cnProxyLabel?: string
  globalPool: GlobalEgressNode[]
  pinnedCount: number
}

function matchHostSuffix(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (host === '') return false
  for (const suffix of suffixes) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return true
  }
  return false
}

/** 判断目标主机名是否属于需走国内出口的上游域名（WorkBuddy / CodeBuddy / 小浣熊 / 豆包）。 */
export function isCnUpstreamHost(hostname: string): boolean {
  return matchHostSuffix(hostname, CN_UPSTREAM_SUFFIXES)
}

/** 判断目标主机名是否属于国际 WorkBuddy / CodeBuddy 上游域名。 */
export function isGlobalUpstreamHost(hostname: string): boolean {
  return matchHostSuffix(hostname, GLOBAL_UPSTREAM_SUFFIXES)
}

/** 脱敏代理 URL（隐藏 Basic Auth 密码，仅保留协议与 host:port 供日志展示）。 */
export function redactProxyUrl(raw: string): string {
  try {
    const u = new URL(raw)
    const auth = u.username ? `${u.username}:***@` : ''
    return `${u.protocol}//${auth}${u.host}`
  } catch {
    return '***'
  }
}

/** 归一化出口 URL：仅接受 `'direct'` 或 `http://` / `https://` 合法地址。 */
export function normalizeEgressUrl(raw: string): string {
  const s = raw.trim()
  if (s === '') return ''
  if (s.toLowerCase() === 'direct') return 'direct'
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return s
  } catch {
    return ''
  }
}

/** 归一化国际服账号 UID（统一小写并剥离 `workbuddy:` 前缀）。 */
function normalizeGlobalUid(raw: string): string {
  return raw.trim().toLowerCase().replace(/^workbuddy:/, '')
}

/** 确定性 32 位 FNV-1a 哈希（同 UID 跨重启恒落同一出口）。 */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * 解析国际服多出口代理池（逗号 / 分号 / 换行分隔的 `url|label`）。
 * 例：`direct|TY-JP,http://u:p@172.17.0.1:18106|EUK-FR`
 */
export function parseGlobalEgressPool(raw: string | undefined): GlobalEgressNode[] {
  if (!raw || !raw.trim()) return []
  const seen = new Set<string>()
  const out: GlobalEgressNode[] = []
  for (const piece of raw.split(/[\r\n,;]+/)) {
    const trimmed = piece.trim()
    if (!trimmed) continue
    const pipeIdx = trimmed.indexOf('|')
    const urlPart = pipeIdx >= 0 ? trimmed.slice(0, pipeIdx).trim() : trimmed
    const labelPart = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : ''
    const url = normalizeEgressUrl(urlPart)
    if (!url || seen.has(url)) continue
    seen.add(url)
    const fallbackLabel = url === 'direct' ? 'direct' : redactProxyUrl(url)
    out.push({ url, label: labelPart || fallbackLabel })
  }
  return out
}

/**
 * 解析显式国际服账号出口绑定（逗号 / 分号 / 换行分隔的 `uid=target`）。
 * `uid` 自动剥离 `workbuddy:` 前缀并转小写；`target` 支持 `direct`、节点 `label` 或完整代理 URL。
 */
export function parseGlobalEgressPinned(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>()
  if (!raw || !raw.trim()) return map
  for (const piece of raw.split(/[\r\n,;]+/)) {
    const trimmed = piece.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const uid = normalizeGlobalUid(trimmed.slice(0, eqIdx))
    const target = trimmed.slice(eqIdx + 1).trim()
    if (uid && target) {
      map.set(uid, target)
    }
  }
  return map
}

/**
 * 为指定国际服 UID 解析固定出口节点：
 * 1. UID 为空（如匿名设备码登录）返回 `undefined`（调用方默认直连）；
 * 2. 命中显式绑定 `pinned` 优先（支持 `direct` / 节点 `label` / 代理 URL）；
 * 3. 否则按 FNV-1a 对池子确定性取模，确保一号一固定 IP。
 */
export function pickGlobalEgressForUid(
  uid: string,
  pool: readonly GlobalEgressNode[],
  pinned: ReadonlyMap<string, string>,
): GlobalEgressNode | undefined {
  const cleanUid = normalizeGlobalUid(uid)
  if (!cleanUid) return undefined

  const pinnedTarget = pinned.get(cleanUid)
  if (pinnedTarget !== undefined) {
    const targetLower = pinnedTarget.toLowerCase()
    if (targetLower === 'direct') {
      return pool.find((n) => n.url === 'direct') ?? { url: 'direct', label: 'direct' }
    }
    const byLabel = pool.find((n) => n.label.toLowerCase() === targetLower)
    if (byLabel) return byLabel
    const byUrl = pool.find((n) => n.url === pinnedTarget)
    if (byUrl) return byUrl
    const norm = normalizeEgressUrl(pinnedTarget)
    if (norm) {
      return { url: norm, label: norm === 'direct' ? 'direct' : redactProxyUrl(norm) }
    }
  }

  if (pool.length === 0) return undefined
  const idx = fnv1a32(cleanUid) % pool.length
  return pool[idx]
}

async function bodyToBuffer(body: RequestInit['body']): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (typeof (body as Blob).arrayBuffer === 'function') {
    return Buffer.from(await (body as Blob).arrayBuffer())
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) chunks.push(value)
    }
    return Buffer.concat(chunks)
  }
  return Buffer.from(String(body), 'utf8')
}

function buildDecodedResponse(
  res: http.IncomingMessage,
  method: string,
  cleanup: () => void,
): Response {
  const resHeaders = new Headers()
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue
    if (Array.isArray(v)) {
      for (const item of v) resHeaders.append(k, item)
    } else {
      resHeaders.set(k, v)
    }
  }
  const status = res.statusCode ?? 502
  const noBody = status === 204 || status === 304 || method === 'HEAD'
  if (noBody) {
    res.once('end', cleanup)
    res.once('close', cleanup)
    res.resume()
    return new Response(null, {
      status,
      statusText: res.statusMessage ?? '',
      headers: resHeaders,
    })
  }

  // 对常见压缩编码执行透明流式解压，避免上层 JSON 解析失败
  const encoding = (resHeaders.get('content-encoding') ?? '').trim().toLowerCase()
  let outStream: NodeJS.ReadableStream = res
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    const gunzip = zlib.createGunzip()
    res.on('error', (err) => gunzip.destroy(err))
    outStream = res.pipe(gunzip)
    resHeaders.delete('content-encoding')
    resHeaders.delete('content-length')
  } else if (encoding === 'br') {
    const brotli = zlib.createBrotliDecompress()
    res.on('error', (err) => brotli.destroy(err))
    outStream = res.pipe(brotli)
    resHeaders.delete('content-encoding')
    resHeaders.delete('content-length')
  } else if (encoding === 'deflate') {
    const inflate = zlib.createInflate()
    res.on('error', (err) => inflate.destroy(err))
    outStream = res.pipe(inflate)
    resHeaders.delete('content-encoding')
    resHeaders.delete('content-length')
  }

  outStream.once('end', cleanup)
  outStream.once('close', cleanup)
  outStream.once('error', cleanup)

  const webBody = Readable.toWeb(outStream as Readable) as ReadableStream<Uint8Array>
  return new Response(webBody, {
    status,
    statusText: res.statusMessage ?? '',
    headers: resHeaders,
  })
}

function openConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    }
    if (proxy.username || proxy.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${creds}`
    }

    const reqFn = proxy.protocol === 'https:' ? https.request : http.request
    const connectReq = reqFn({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
    })

    // 跟踪当前活动 socket：CONNECT 200 之后若 TLS 握手黑洞，abort 必须能同时销毁底层隧道并 reject，
    // 否则这段窗口期无人监听 signal，await openConnectTunnel 会永久挂起导致上层刷新循环卡死。
    let activeSocket: NodeJS.ReadWriteStream & { destroy: () => void } | undefined
    const onAbort = () => {
      activeSocket?.destroy()
      connectReq.destroy()
      reject(signal?.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanupSignal = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }

    connectReq.on('connect', (res, socket, head) => {
      if (signal?.aborted) {
        socket.destroy()
        connectReq.destroy()
        reject(signal.reason ?? new Error('Aborted'))
        return
      }
      activeSocket = socket
      if (res.statusCode !== 200) {
        cleanupSignal()
        socket.destroy()
        reject(new Error(`Upstream proxy CONNECT failed: HTTP ${res.statusCode ?? 0}`))
        return
      }
      if (head.length > 0) socket.unshift(head)
      const tlsSocket = tls.connect({
        socket,
        servername: targetHost,
        rejectUnauthorized: true,
      })
      activeSocket = tlsSocket
      tlsSocket.once('error', (err) => {
        cleanupSignal()
        socket.destroy()
        reject(err)
      })
      tlsSocket.once('secureConnect', () => {
        cleanupSignal()
        tlsSocket.off('error', reject)
        resolve(tlsSocket)
      })
    })

    connectReq.on('error', (err) => {
      cleanupSignal()
      reject(err)
    })

    connectReq.end()
  })
}

export async function fetchViaHttpConnectProxy(
  proxy: URL,
  url: URL,
  init: RequestInit,
): Promise<Response> {
  const targetPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  const method = (init.method ?? 'GET').toUpperCase()
  const reqHeaders = new Headers(init.headers)
  const payload = await bodyToBuffer(init.body)
  if (payload !== undefined && !reqHeaders.has('content-length')) {
    reqHeaders.set('content-length', String(payload.byteLength))
  }
  if (!reqHeaders.has('host')) {
    reqHeaders.set('host', url.host)
  }
  // 隧道复用不跨请求，显式关闭连接避免代理侧长驻泄露
  reqHeaders.set('connection', 'close')

  const rawHeaders: Record<string, string> = {}
  reqHeaders.forEach((v, k) => {
    rawHeaders[k] = v
  })

  if (url.protocol === 'https:') {
    const tlsSocket = await openConnectTunnel(proxy, url.hostname, targetPort, init.signal)
    return await new Promise<Response>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        req.destroy()
        tlsSocket.destroy()
        if (!settled) {
          settled = true
          reject(init.signal?.reason ?? new Error('Aborted'))
        }
      }
      const cleanup = () => {
        init.signal?.removeEventListener('abort', onAbort)
      }
      const req = https.request(
        {
          host: url.hostname,
          port: targetPort,
          path: `${url.pathname}${url.search}`,
          method,
          headers: rawHeaders,
          createConnection: () => tlsSocket,
        },
        (res) => {
          settled = true
          resolve(buildDecodedResponse(res, method, cleanup))
        },
      )

      init.signal?.addEventListener('abort', onAbort, { once: true })
      req.on('error', (err) => {
        cleanup()
        tlsSocket.destroy()
        if (!settled) {
          settled = true
          reject(err)
        }
      })
      if (payload !== undefined) req.write(payload)
      req.end()
    })
  }

  // 明文 HTTP 目标：标准正向代理请求
  const proxyPort = proxy.port ? Number(proxy.port) : 80
  if (proxy.username || proxy.password) {
    const creds = Buffer.from(
      `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
    ).toString('base64')
    rawHeaders['proxy-authorization'] = `Basic ${creds}`
  }
  return await new Promise<Response>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      req.destroy()
      if (!settled) {
        settled = true
        reject(init.signal?.reason ?? new Error('Aborted'))
      }
    }
    const cleanup = () => {
      init.signal?.removeEventListener('abort', onAbort)
    }
    const req = http.request(
      {
        host: proxy.hostname,
        port: proxyPort,
        path: url.toString(),
        method,
        headers: rawHeaders,
      },
      (res) => {
        settled = true
        resolve(buildDecodedResponse(res, method, cleanup))
      },
    )
    init.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (err) => {
      cleanup()
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function normalizeFetchRequest(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<{ url: URL; init: RequestInit; headers: Headers }> {
  if (input instanceof Request) {
    const url = new URL(input.url)
    const headers = new Headers(input.headers)
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => headers.set(k, v))
    }
    const body =
      init?.body !== undefined
        ? init.body
        : input.method !== 'GET' && input.method !== 'HEAD'
          ? await input.arrayBuffer()
          : undefined
    return {
      url,
      headers,
      init: {
        method: init?.method ?? input.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: init?.signal ?? input.signal,
      },
    }
  }
  const url = input instanceof URL ? input : new URL(String(input))
  const headers = new Headers(init?.headers)
  return { url, headers, init: init ?? {} }
}

/**
 * 统一安装国内外上游代理拦截器（单层包裹 `globalThis.fetch`）：
 * - 国内 WorkBuddy/CodeBuddy 域 → `cnProxyUrl`
 * - 国际 WorkBuddy/CodeBuddy 域 → 按 `X-User-Id` 确定性/显式绑定多出口（Fail-Closed 防跨国 IP 漂移）
 * - 其余所有域名 → 原生 `fetch` 直连
 */
export function installUpstreamProxies(options: UpstreamProxyOptions): InstalledUpstreamProxies {
  let cnProxy: URL | undefined
  if (options.cnProxyUrl && options.cnProxyUrl.trim() !== '') {
    const parsed = new URL(options.cnProxyUrl.trim())
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`CN_UPSTREAM_PROXY 仅支持 http:// 或 https:// 协议，当前：${parsed.protocol}`)
    }
    cnProxy = parsed
  }

  const globalPool = parseGlobalEgressPool(options.globalPoolRaw)
  const globalPinned = parseGlobalEgressPinned(options.globalPinnedRaw)
  const hasGlobal = globalPool.length > 0 || globalPinned.size > 0

  const originalFetch = globalThis.fetch
  if (cnProxy || hasGlobal) {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const targetUrl =
        input instanceof Request ? new URL(input.url) : input instanceof URL ? input : new URL(String(input))
      const isCn = cnProxy !== undefined && isCnUpstreamHost(targetUrl.hostname)
      const isGlobal = !isCn && hasGlobal && isGlobalUpstreamHost(targetUrl.hostname)

      if (!isCn && !isGlobal) {
        return originalFetch(input, init)
      }

      const norm = await normalizeFetchRequest(input, init)
      if (isCn && cnProxy !== undefined) {
        return fetchViaHttpConnectProxy(cnProxy, norm.url, norm.init)
      }

      const uid = norm.headers.get('x-user-id') ?? ''
      const node = pickGlobalEgressForUid(uid, globalPool, globalPinned)
      if (!node || node.url === 'direct') {
        return originalFetch(input, init)
      }
      // Fail-Closed：绑定代理不可用时直接抛错，严禁静默回退本机直出导致跨国 IP 漂移
      const proxyUrl = new URL(node.url)
      return fetchViaHttpConnectProxy(proxyUrl, norm.url, norm.init)
    }) as typeof fetch
  }

  return {
    uninstall: () => {
      globalThis.fetch = originalFetch
    },
    ...(cnProxy ? { cnProxyLabel: redactProxyUrl(cnProxy.toString()) } : {}),
    globalPool,
    pinnedCount: globalPinned.size,
  }
}

/** 兼容旧入口：仅安装国内上游分流代理拦截器。 */
export function installCnUpstreamProxy(proxyUrl: string): () => void {
  const parsed = new URL(proxyUrl.trim())
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`CN_UPSTREAM_PROXY 仅支持 http:// 或 https:// 协议，当前：${parsed.protocol}`)
  }
  return installUpstreamProxies({ cnProxyUrl: proxyUrl }).uninstall
}
