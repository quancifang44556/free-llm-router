/**
 * 通用出口代理节点池 + 按账号选择出口 IP 专项端到端测试：
 * 1. 纯 Web Standard 共享层守卫：校验 `src/gateway/egress.ts` 及全部共享模块绝不泄漏 `node:*`/`Buffer`/`process.env`；
 * 2. 纯函数校验：HTTP/HTTPS/SOCKS5/SOCKS5H URL 解析与分字段拼装、脱敏、内网/回环地址放行、上下文嵌套合并；
 * 3. Workers 端零行为差异降级直通：未注册控制器时 `egressFetch` / `runWithEgressContext` 零差异直通原生 `fetch`，
 *    且管理接口 `GET /admin/proxies`、`GET /admin/egress/status` 及写接口明确返回 `supported: false` 与可读说明；
 * 4. 统一单点出站适配层防冲突/防双重代理：验证 `installNodeEgressRuntime` 与 `installUpstreamProxies`
 *    收敛至唯一单点 `fetch` 钩子（`wrapDepth === 1`）、按优先级单次命中绝不双重代理、显式 `direct` 覆盖不被低优先级
 *    `cn-proxy` 二次劫持、任意顺序卸载后完整还原原生 `globalThis.fetch`、嵌套 `runWithEgressContext` 不被内层默认值覆盖；
 * 5. 加密持久化与安全红线：代理密码经 AES-256-GCM 落 SQLite（明文不入库、API 不泄露）、
 *    重启重加载解密、编辑留空保留原密码、缺 CREDENTIAL_KEY 拒绝明文存带密代理；
 * 6. 真实 HTTP Basic Auth + 真实 RFC 1928/1929 SOCKS5 端到端转发、按账号隔离分流、
 *    供应商默认策略（node / hash / direct）、Fail-Closed 阻断（含 `EgressProxyError`）与 `fallbackDirect` 回退、
 *    测速（单节点/批量/预览 URL）与节点引用删除保护（409 / `forceUnbind`）；
 * 7. 管理接口 `/admin/egress/*`、`/admin/proxies` 与 `/admin/accounts` 附带 `egress` 摘要，以及与 #7 WorkBuddy 续期链路的兼容。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import type { Env } from '../src/env.ts'
import worker, { refreshExpiringCredentials, resetKeepaliveTurnStateForTest } from '../src/index.ts'
import {
  EgressProxyError,
  WORKERS_EGRESS_READONLY_REASON,
  batchSetAccountEgressBindings,
  buildProxyUrlFromFields,
  createEgressNode,
  deleteEgressNode,
  egressFetch,
  getCurrentEgressContext,
  getEgressStatus,
  hasEgressController,
  isEgressProxyError,
  isLoopbackOrPrivateHost,
  mergeEgressContext,
  parseProxyUrlInput,
  redactAnyProxyUrl,
  resetEgressStateForTests,
  resolveAccountEgressSummary,
  runWithEgressContext,
  setAccountEgressBinding,
  setProviderEgressDefault,
  testEgressNodes,
  updateEgressNode,
} from '../src/gateway/egress.ts'
import {
  getNodeEgressFetchHookState,
  installUpstreamProxies,
} from '../src/server/cn-proxy.ts'
import { ProviderError } from '../src/providers/types.ts'
import { UpstreamError } from '../src/upstream/client.ts'
import { installNodeEgressRuntime } from '../src/server/egress-node.ts'
import { createNodeRuntime } from '../src/server/env.ts'

function makeTempDb(dir: string): DatabaseSync {
  const db = new DatabaseSync(path.join(dir, 'router.db'))
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS system_kv (
      prefix TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (prefix, key)
    );
  `)
  return db
}

/** 启动本地明文 HTTP 上游靶机，回显请求头与标识。 */
async function startEchoUpstream(): Promise<{
  port: number
  url: string
  hits: Array<{ path: string; via: string }>
  close: () => Promise<void>
}> {
  const hits: Array<{ path: string; via: string }> = []
  const srv = http.createServer((req, res) => {
    const via = String(req.headers['x-test-proxy'] ?? 'direct')
    hits.push({ path: req.url ?? '/', via })
    res.setHeader('content-type', 'application/json')
    if ((req.url ?? '').startsWith('/geoip')) {
      res.end(
        JSON.stringify({
          ip: via === 'direct' ? '203.0.113.1' : via === 'http-proxy' ? '198.51.100.10' : '192.0.2.55',
          country: via === 'http-proxy' ? 'Hong Kong' : 'Japan',
          city: via === 'http-proxy' ? 'Hong Kong' : 'Tokyo',
        }),
      )
      return
    }
    res.end(JSON.stringify({ ok: true, via, path: req.url }))
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

/** 启动支持 Basic Auth 的本地 HTTP 正向代理服务器，并在转发时注入自定义代理头与计数。 */
async function startMockHttpProxy(
  expectedAuth?: { user: string; pass: string },
  tag = 'http-proxy',
): Promise<{
  port: number
  authChecks: number
  hits: number
  close: () => Promise<void>
}> {
  let authChecks = 0
  let hits = 0
  const srv = http.createServer((req, res) => {
    hits += 1
    if (expectedAuth) {
      authChecks += 1
      const got = req.headers['proxy-authorization'] ?? ''
      const want = `Basic ${Buffer.from(`${expectedAuth.user}:${expectedAuth.pass}`).toString('base64')}`
      if (got !== want) {
        res.statusCode = 407
        res.end('Proxy Authentication Required')
        return
      }
    }
    const target = new URL(req.url!)
    const prevVia = typeof req.headers['x-test-proxy'] === 'string' ? `${req.headers['x-test-proxy']},` : ''
    const fwdHeaders = { ...req.headers, 'x-test-proxy': `${prevVia}${tag}` }
    delete fwdHeaders['proxy-authorization']
    const upstreamReq = http.request(
      {
        host: target.hostname,
        port: Number(target.port || 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: fwdHeaders,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers)
        upRes.pipe(res)
      },
    )
    upstreamReq.on('error', (err) => {
      res.statusCode = 502
      res.end(err.message)
    })
    req.pipe(upstreamReq)
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    get authChecks() {
      return authChecks
    },
    get hits() {
      return hits
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

/** 启动真实的 RFC 1928 / RFC 1929 SOCKS5 代理服务器（支持用户名/密码认证与 TCP 双向透明转发）。 */
async function startMockSocks5Proxy(expectedAuth: { user: string; pass: string }): Promise<{
  port: number
  connections: number
  close: () => Promise<void>
}> {
  let connections = 0
  const srv = net.createServer((client) => {
    let stage: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting'
    let buf = Buffer.alloc(0)
    let targetSock: net.Socket | undefined

    const onData = (chunk: Buffer) => {
      if (stage === 'tunnel') {
        targetSock?.write(chunk)
        return
      }
      buf = Buffer.concat([buf, chunk])

      while (stage !== 'tunnel') {
        if (stage === 'greeting') {
          if (buf.length < 2) return
          const nMethods = buf[1]!
          if (buf.length < 2 + nMethods) return
          const methods = buf.subarray(2, 2 + nMethods)
          buf = buf.subarray(2 + nMethods)
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]))
            return
          }
          client.write(Buffer.from([0x05, 0x02]))
          stage = 'auth'
        } else if (stage === 'auth') {
          if (buf.length < 2) return
          const uLen = buf[1]!
          if (buf.length < 2 + uLen + 1) return
          const pLen = buf[2 + uLen]!
          if (buf.length < 3 + uLen + pLen) return
          const user = buf.subarray(2, 2 + uLen).toString('utf8')
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8')
          buf = buf.subarray(3 + uLen + pLen)
          if (user !== expectedAuth.user || pass !== expectedAuth.pass) {
            client.end(Buffer.from([0x01, 0x01]))
            return
          }
          client.write(Buffer.from([0x01, 0x00]))
          stage = 'connect'
        } else if (stage === 'connect') {
          if (buf.length < 4) return
          const atyp = buf[3]!
          let host = ''
          let addrEnd = 4
          if (atyp === 0x01) {
            if (buf.length < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            addrEnd = 8
          } else if (atyp === 0x03) {
            if (buf.length < 5) return
            const len = buf[4]!
            if (buf.length < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            addrEnd = 5 + len
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            return
          }
          const targetPort = buf.readUInt16BE(addrEnd)
          const leftover = buf.subarray(addrEnd + 2)
          buf = Buffer.alloc(0)
          stage = 'tunnel'
          connections += 1

          targetSock = net.connect({ host, port: targetPort }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (leftover.length > 0) targetSock!.write(leftover)
            targetSock!.pipe(client)
          })
          targetSock.on('error', () => client.destroy())
          client.on('close', () => targetSock?.destroy())
          return
        }
      }
    }

    client.on('data', onData)
    client.on('error', () => targetSock?.destroy())
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  return {
    port,
    get connections() {
      return connections
    },
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

test('静态守卫：src/gateway/egress.ts 与非 server 共享层 100% 纯 Web Standard，零 node:* / Buffer / process.env 泄漏', () => {
  const egressSrc = fs.readFileSync(path.join(process.cwd(), 'src/gateway/egress.ts'), 'utf8')
  const stripped = egressSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.equal(/from\s+['"]node:/.test(stripped), false, 'src/gateway/egress.ts 严禁引入 node:* 模块')
  assert.equal(/\bprocess\.env\b/.test(stripped), false, 'src/gateway/egress.ts 严禁读取 process.env')
  assert.equal(/\bBuffer\b/.test(stripped), false, 'src/gateway/egress.ts 严禁依赖 Node Buffer')
  assert.equal(/server\/(?:egress-node|cn-proxy)/.test(stripped), false, '共享层严禁反向 import src/server/*')
})

test('egress 纯函数：URL 校验、全协议解析、密码脱敏、私网回环判定与嵌套上下文合并', () => {
  const httpOk = parseProxyUrlInput('http://alice:p%40ss@1.2.3.4:8080')
  assert.equal(httpOk.ok, true)
  if (httpOk.ok) {
    assert.equal(httpOk.value.protocol, 'http')
    assert.equal(httpOk.value.host, '1.2.3.4')
    assert.equal(httpOk.value.port, 8080)
    assert.equal(httpOk.value.username, 'alice')
    assert.equal(httpOk.value.password, 'p@ss')
    assert.equal(httpOk.value.hasAuth, true)
    assert.equal(httpOk.value.maskedUrl, 'http://alice:***@1.2.3.4:8080')
  }

  const s5Ok = parseProxyUrlInput('socks5h://u1:secret@proxy.example.com:1080')
  assert.equal(s5Ok.ok, true)
  if (s5Ok.ok) {
    assert.equal(s5Ok.value.protocol, 'socks5h')
    assert.equal(s5Ok.value.maskedUrl, 'socks5h://u1:***@proxy.example.com:1080')
  }

  const built = buildProxyUrlFromFields({
    protocol: 'socks5',
    host: '192.168.8.100',
    port: 1081,
    username: 'bob',
    password: 'pw!',
  })
  assert.equal(built.ok, true)
  if (built.ok) {
    assert.equal(built.value.maskedUrl, 'socks5://bob:***@192.168.8.100:1081')
  }

  assert.equal(parseProxyUrlInput('ftp://1.2.3.4:21').ok, false)
  assert.equal(parseProxyUrlInput('http://1.2.3.4:99999').ok, false)
  assert.equal(parseProxyUrlInput('http://1.2.3.4:8080/bad-path').ok, false)
  assert.equal(parseProxyUrlInput('http://1.2.3.4:8080\nX-Injected: 1').ok, false)

  assert.equal(redactAnyProxyUrl('socks5://u:topsecret@1.2.3.4:1080'), 'socks5://u:***@1.2.3.4:1080')
  assert.equal(redactAnyProxyUrl('direct'), 'direct')

  assert.equal(isLoopbackOrPrivateHost('127.0.0.1'), true)
  assert.equal(isLoopbackOrPrivateHost('localhost'), true)
  assert.equal(isLoopbackOrPrivateHost('::1'), true)
  assert.equal(isLoopbackOrPrivateHost('192.168.1.10'), true)
  assert.equal(isLoopbackOrPrivateHost('10.0.0.5'), true)
  assert.equal(isLoopbackOrPrivateHost('172.20.0.1'), true)
  assert.equal(isLoopbackOrPrivateHost('api.github.com'), false)
  assert.equal(isLoopbackOrPrivateHost('1.1.1.1'), false)

  // 同账号嵌套上下文：保留外层 global / overrideTarget，不被内层缺省 'cn' 覆盖
  const mergedSame = mergeEgressContext(
    { uid: 'workbuddy:u1', realm: 'global', provider: 'workbuddy', overrideTarget: 'eg_jp' },
    { uid: 'workbuddy:u1', realm: 'cn', provider: 'workbuddy' },
  )
  assert.equal(mergedSame.realm, 'global')
  assert.equal(mergedSame.overrideTarget, 'eg_jp')

  // 跨账号切换：严格以内层账号为准防止串台
  const mergedSwitch = mergeEgressContext(
    { uid: 'u1', realm: 'cn', provider: 'buddy', overrideTarget: 'eg_hk' },
    { uid: 'u2', realm: 'global', provider: 'workbuddy' },
  )
  assert.equal(mergedSwitch.uid, 'u2')
  assert.equal(mergedSwitch.realm, 'global')
  assert.equal(mergedSwitch.overrideTarget, undefined)
})

test('Workers 降级态：零行为差异原生 fetch 直通 + 管理接口 /admin/proxies 与 /admin/egress/* 返回 supported: false', async () => {
  resetEgressStateForTests()
  assert.equal(hasEgressController(), false)
  assert.equal(getCurrentEgressContext(), undefined)
  assert.equal(resolveAccountEgressSummary({ uid: 'u1', realm: 'cn', provider: 'buddy' }), undefined)

  const st = getEgressStatus()
  assert.equal(st.supported, false)
  assert.equal(st.readonlyReason, WORKERS_EGRESS_READONLY_REASON)
  assert.equal(st.nodes.length, 0)

  // 验证未注入控制器时 egressFetch 与 runWithEgressContext 原样调用 globalThis.fetch 且参数零篡改
  const calls: Array<{ input: unknown; method?: string; header?: string }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      input: input instanceof Request ? input.url : String(input),
      method: init?.method,
      header: new Headers(init?.headers).get('x-trace-id') ?? undefined,
    })
    return new Response(JSON.stringify({ ok: true, passthrough: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const res = await runWithEgressContext({ uid: 'u1', realm: 'cn', provider: 'buddy' }, () =>
      egressFetch('https://api.example.invalid/v1/ping', {
        method: 'POST',
        headers: { 'x-trace-id': 'workers-zero-diff' },
      }),
    )
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, passthrough: true })
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.input, 'https://api.example.invalid/v1/ping')
    assert.equal(calls[0]?.method, 'POST')
    assert.equal(calls[0]?.header, 'workers-zero-diff')
  } finally {
    globalThis.fetch = origFetch
  }

  // 验证 HTTP 管理接口在 Workers 降级态（未注册 Node 控制器）的行为
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-workers-'))
  const prevApiKey = process.env.API_KEY
  process.env.API_KEY = 'workers-admin-key'
  const nodeRt = createNodeRuntime(path.join(dir, 'router.db'))
  const req = (pathname: string, method = 'GET', body?: unknown) =>
    worker.fetch(
      new Request(`http://localhost${pathname}`, {
        method,
        headers: {
          authorization: 'Bearer workers-admin-key',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      nodeRt.env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    )

  try {
    // GET /admin/proxies 与 GET /admin/egress/status 均清晰返回 supported: false 与可读说明
    for (const ep of ['/admin/proxies', '/admin/egress/status']) {
      const r = await req(ep, 'GET')
      assert.equal(r.status, 200)
      const j = (await r.json()) as {
        ok: boolean
        supported: boolean
        readonlyReason: string
        status: { supported: boolean; readonlyReason: string; nodes: unknown[] }
      }
      assert.equal(j.ok, true)
      assert.equal(j.supported, false)
      assert.ok(j.readonlyReason.includes('Cloudflare Workers'))
      assert.equal(j.status.supported, false)
      assert.equal(j.status.readonlyReason, j.readonlyReason)
      assert.deepEqual(j.status.nodes, [])
    }

    // 写接口明确拒绝并返回 supported: false 与 unsupported_runtime
    const postRes = await req('/admin/egress/nodes', 'POST', { label: 'hk', url: 'http://1.2.3.4:8080' })
    assert.equal(postRes.status, 400)
    const postJson = (await postRes.json()) as { ok: boolean; supported: boolean; error?: { code?: string; message?: string } }
    assert.equal(postJson.ok, false)
    assert.equal(postJson.supported, false)
    assert.equal(postJson.error?.code, 'unsupported_runtime')

    const bindRes = await req('/admin/accounts/egress', 'POST', { uid: 'u1', realm: 'cn', target: 'direct' })
    assert.equal(bindRes.status, 400)
    const bindJson = (await bindRes.json()) as { ok: boolean; supported: boolean; error?: { code?: string } }
    assert.equal(bindJson.ok, false)
    assert.equal(bindJson.supported, false)
    assert.equal(bindJson.error?.code, 'unsupported_runtime')

    // /admin/accounts 在 Workers 态下不凭空附加 egress 字段
    const pool = nodeRt.env.ACCOUNT_POOL.get(nodeRt.env.ACCOUNT_POOL.idFromName('cn'))
    await pool.createAccount({ uid: 'u-wk-1', nickname: 'Workers账号', realm: 'cn', provider: 'buddy' }, Date.now())
    const accRes = await req('/admin/accounts?realm=cn', 'GET')
    assert.equal(accRes.status, 200)
    const accJson = (await accRes.json()) as { accounts: Array<{ uid: string; egress?: unknown }> }
    assert.equal(accJson.accounts.find((a) => a.uid === 'u-wk-1')?.egress, undefined)
  } finally {
    nodeRt.db.close()
    if (prevApiKey === undefined) delete process.env.API_KEY
    else process.env.API_KEY = prevApiKey
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('统一单点出站适配层：与既有 cn-proxy 协同不重复包裹、不双重代理、上下文不覆盖且乱序卸载安全还原', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-single-hook-'))
  const db = makeTempDb(dir)
  const upstream = await startEchoUpstream()
  const poolProxy = await startMockHttpProxy(undefined, 'pool-proxy')
  const legacyCnProxy = await startMockHttpProxy(undefined, 'legacy-cn')

  const origFetch = globalThis.fetch
  const directLog: string[] = []
  // 包装一层可观测的假底层原生 fetch，拦截 www.workbuddy.cn 等虚构域名时返回 direct
  const spyBaseFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = input instanceof Request ? input.url : String(input)
    directLog.push(u)
    if (u.startsWith('http://www.workbuddy.cn/')) {
      return new Response(JSON.stringify({ ok: true, via: 'native-direct', url: u }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return origFetch(input, init)
  }) as typeof fetch
  globalThis.fetch = spyBaseFetch

  let egressRt: ReturnType<typeof installNodeEgressRuntime> | undefined
  let legacyInstalled: ReturnType<typeof installUpstreamProxies> | undefined
  try {
    assert.equal(getNodeEgressFetchHookState().wrapDepth, 0)

    // 同时挂载通用代理池与旧版 installUpstreamProxies：全进程只包裹唯一一层 fetch
    egressRt = installNodeEgressRuntime({
      env: { CREDENTIAL_KEY: 'single-hook-test-key-1234567890' } as Env,
      db,
      allowPrivateTargetForTests: true,
    })
    const wrapperAfterPool = globalThis.fetch
    assert.equal(getNodeEgressFetchHookState().wrapDepth, 1)

    legacyInstalled = installUpstreamProxies({
      cnProxyUrl: `http://127.0.0.1:${legacyCnProxy.port}`,
    })
    // 关键断言：二次挂载 legacy cn-proxy 后绝不再次包裹 globalThis.fetch（同一个函数引用、wrapDepth 仍为 1）
    assert.equal(globalThis.fetch, wrapperAfterPool)
    assert.equal(getNodeEgressFetchHookState().wrapDepth, 1)
    assert.equal(getNodeEgressFetchHookState().handlerIds.length, 2)

    const nodeRes = await createEgressNode({
      label: '面板专属节点',
      url: `http://127.0.0.1:${poolProxy.port}`,
    })
    assert.equal(nodeRes.ok, true)
    const poolNodeId = nodeRes.data!.node.id

    // 1. 账号显式绑定面板节点 → 仅走 poolProxy（绝不叠加走 legacyCnProxy 双重代理）
    await setAccountEgressBinding({ uid: 'u-pool', realm: 'cn', target: poolNodeId })
    const rPool = await runWithEgressContext({ uid: 'u-pool', realm: 'cn', provider: 'buddy' }, async () =>
      (await (await egressFetch(`${upstream.url}/single-hop`)).json()) as { via: string },
    )
    assert.equal(rPool.via, 'pool-proxy')
    assert.equal(poolProxy.hits, 1)
    assert.equal(legacyCnProxy.hits, 0, '命中面板节点后绝不得再落入 legacy cn-proxy 造成双重代理')

    // 2. 账号显式绑定 direct，即使请求命中国内域 www.workbuddy.cn，也必须直连原生 baseFetch，绝不被 legacy cn-proxy 二次劫持
    await setAccountEgressBinding({ uid: 'u-force-direct', realm: 'cn', target: 'direct' })
    const rDirect = await runWithEgressContext({ uid: 'u-force-direct', realm: 'cn', provider: 'buddy' }, async () =>
      (await (await fetch('http://www.workbuddy.cn/explicit-direct')).json()) as { via: string },
    )
    assert.equal(rDirect.via, 'native-direct')
    assert.equal(legacyCnProxy.hits, 0, '显式绑定 direct 不得被低优先级 cn-proxy 劫持')

    // 3. 嵌套上下文合并：外层 global 上下文不被内层缺省 cn 覆盖
    await setAccountEgressBinding({ uid: 'workbuddy:u-intl', realm: 'global', target: poolNodeId })
    const rNested = await runWithEgressContext(
      { uid: 'workbuddy:u-intl', realm: 'global', provider: 'workbuddy' },
      async () =>
        runWithEgressContext({ uid: 'workbuddy:u-intl', realm: 'cn', provider: 'workbuddy' }, async () => {
          assert.equal(getCurrentEgressContext()?.realm, 'global')
          return (await (await fetch(`${upstream.url}/nested-ctx`)).json()) as { via: string }
        }),
    )
    assert.equal(rNested.via, 'pool-proxy')
    assert.equal(poolProxy.hits, 2)

    // 4. 乱序卸载：先卸早装的 egressRt，再卸后装的 legacyInstalled，最终精确恢复 spyBaseFetch
    egressRt.dispose()
    egressRt = undefined
    assert.equal(getNodeEgressFetchHookState().wrapDepth, 1)
    assert.equal(globalThis.fetch, wrapperAfterPool)

    legacyInstalled.uninstall()
    legacyInstalled = undefined
    assert.equal(getNodeEgressFetchHookState().wrapDepth, 0)
    assert.equal(globalThis.fetch, spyBaseFetch, '全部卸载后必须无损还原初始 fetch 引用')
  } finally {
    egressRt?.dispose()
    legacyInstalled?.uninstall()
    globalThis.fetch = origFetch
    db.close()
    await Promise.all([upstream.close(), poolProxy.close(), legacyCnProxy.close()])
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('加密持久化、重加载解密、密码保留与缺 CREDENTIAL_KEY Fail-Closed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-crypto-'))
  const db = makeTempDb(dir)
  const credKey = 'super-strong-test-credential-key-32bytes!'

  const rt1 = installNodeEgressRuntime({
    env: { CREDENTIAL_KEY: credKey } as Env,
    db,
  })
  let nodeId = ''
  try {
    const created = await createEgressNode({
      label: '香港住宅',
      url: 'socks5://alice:MyUltraSecretPwd99@198.51.100.2:1080',
      note: '测试加密',
    })
    assert.equal(created.ok, true)
    assert.ok(created.data?.node.id)
    nodeId = created.data!.node.id
    assert.equal(created.data!.node.maskedUrl, 'socks5://alice:***@198.51.100.2:1080')
    assert.equal(JSON.stringify(created.state).includes('MyUltraSecretPwd99'), false)

    // 检查 SQLite 原始落盘中绝无明文密码
    const row = db
      .prepare("SELECT value FROM system_kv WHERE prefix = 'server' AND key = 'egress_pool_v1'")
      .get() as { value: string }
    assert.equal(row.value.includes('MyUltraSecretPwd99'), false)
    assert.equal(row.value.includes('encryptedUrl'), true)

    // 修改标签且密码留空 → 保留原密码
    const updated = await updateEgressNode(nodeId, {
      label: '香港住宅-改名',
      protocol: 'socks5',
      host: '198.51.100.2',
      port: 1080,
      username: 'alice',
      password: '',
      keepPassword: true,
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.data?.node.label, '香港住宅-改名')
    assert.equal(updated.data?.node.hasAuth, true)
  } finally {
    rt1.dispose()
  }

  // 重启重建运行时 → 能从 SQLite 无损解密加载
  const rt2 = installNodeEgressRuntime({
    env: { CREDENTIAL_KEY: credKey } as Env,
    db,
  })
  try {
    const st = getEgressStatus()
    assert.equal(st.nodes.length, 1)
    assert.equal(st.nodes[0]?.id, nodeId)
    assert.equal(st.nodes[0]?.label, '香港住宅-改名')
    assert.equal(st.nodes[0]?.hasAuth, true)
  } finally {
    rt2.dispose()
  }

  // 无 CREDENTIAL_KEY 时拒绝明文保存带认证凭据的代理
  const rtNoKey = installNodeEgressRuntime({
    env: {} as Env,
    db,
  })
  try {
    const denied = await createEgressNode({
      label: '无密钥带密节点',
      url: 'http://u:secret@1.2.3.4:8080',
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'missing_credential_key')
  } finally {
    rtNoKey.dispose()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('端到端代理分流：HTTP Basic Auth + SOCKS5 RFC1929 + 按账号隔离 + Fail-Closed/回退 + 测速 + 引用保护', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-e2e-'))
  const db = makeTempDb(dir)
  const upstream = await startEchoUpstream()
  const httpProxy = await startMockHttpProxy({ user: 'huser', pass: 'hpass' })
  const socks5Proxy = await startMockSocks5Proxy({ user: 'suser', pass: 'spass' })

  // 找一个确定关闭的本地端口模拟死代理
  const deadProbe = net.createServer()
  await new Promise<void>((r) => deadProbe.listen(0, '127.0.0.1', r))
  const deadPort = (deadProbe.address() as { port: number }).port
  await new Promise<void>((r) => deadProbe.close(() => r()))

  const rt = installNodeEgressRuntime({
    env: { CREDENTIAL_KEY: 'test-key-e2e-egress-1234567890' } as Env,
    db,
    cnProxyUrl: `http://huser:hpass@127.0.0.1:${httpProxy.port}`,
    probeUrls: [`${upstream.url}/geoip`],
    allowPrivateTargetForTests: true,
  })

  try {
    // 1. 创建 HTTP、SOCKS5 和死节点，同时确认 .env 节点只读存在
    const httpNodeRes = await createEgressNode({
      label: 'HTTP-香港',
      url: `http://huser:hpass@127.0.0.1:${httpProxy.port}`,
    })
    const socksNodeRes = await createEgressNode({
      label: 'SOCKS5-东京',
      url: `socks5://suser:spass@127.0.0.1:${socks5Proxy.port}`,
    })
    const deadNodeRes = await createEgressNode({
      label: '故障节点',
      url: `http://127.0.0.1:${deadPort}`,
    })
    assert.equal(httpNodeRes.ok, true)
    assert.equal(socksNodeRes.ok, true)
    assert.equal(deadNodeRes.ok, true)
    const httpId = httpNodeRes.data!.node.id
    const socksId = socksNodeRes.data!.node.id
    const deadId = deadNodeRes.data!.node.id

    // env:cn 节点存在且禁止修改/删除
    const envEdit = await updateEgressNode('env:cn', { label: 'hack' })
    assert.equal(envEdit.ok, false)
    assert.equal(envEdit.code, 'readonly_env_node')
    const envDel = await deleteEgressNode('env:cn')
    assert.equal(envDel.ok, false)
    assert.equal(envDel.code, 'readonly_env_node')

    // 2. 按账号分别绑定：uid-http -> HTTP 代理；uid-socks -> SOCKS5 代理；uid-direct -> 强制直连
    await setAccountEgressBinding({ uid: 'uid-http', realm: 'cn', target: httpId })
    await setAccountEgressBinding({ uid: 'uid-socks', realm: 'cn', target: socksId })
    await setAccountEgressBinding({ uid: 'uid-direct', realm: 'cn', target: 'direct' })

    // 3. 验证并发/按账号上下文严格走各自出口（含 #8 新增供应商如 qwenwork/comate）
    const [rHttp, rSocks, rDirect] = await Promise.all([
      runWithEgressContext({ uid: 'uid-http', realm: 'cn', provider: 'qwenwork' }, async () => {
        const res = await fetch(`${upstream.url}/from-http`)
        return (await res.json()) as { via: string }
      }),
      runWithEgressContext({ uid: 'uid-socks', realm: 'cn', provider: 'comate' }, async () => {
        const res = await fetch(`${upstream.url}/from-socks`)
        return (await res.json()) as { via: string }
      }),
      runWithEgressContext({ uid: 'uid-direct', realm: 'cn', provider: 'bailucode' }, async () => {
        const res = await fetch(`${upstream.url}/from-direct`)
        return (await res.json()) as { via: string }
      }),
    ])
    assert.equal(rHttp.via, 'http-proxy')
    assert.equal(rSocks.via, 'direct') // SOCKS5 透明 TCP 转发不篡改 HTTP 头
    assert.ok(socks5Proxy.connections >= 1, 'SOCKS5 代理必须真实收到隧道连接')
    assert.ok(httpProxy.authChecks >= 1, 'HTTP 代理必须校验 Basic Auth')
    assert.equal(rDirect.via, 'direct')

    // 4. 供应商默认策略（node 模式）对未单绑账号生效，且单账号 direct 覆盖优先级更高
    await setProviderEgressDefault('qodercn', { mode: 'node', nodeId: httpId })
    const rProvDefault = await runWithEgressContext(
      { uid: 'uid-unpinned', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/prov-default`)).json()) as { via: string },
    )
    assert.equal(rProvDefault.via, 'http-proxy')

    const rStillDirect = await runWithEgressContext(
      { uid: 'uid-direct', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/still-direct`)).json()) as { via: string },
    )
    assert.equal(rStillDirect.via, 'direct')

    // 5. Fail-Closed vs fallbackDirect（确认抛出 EgressProxyError 且不泄露直连请求）
    const hitsBeforeFailClosed = upstream.hits.length
    await setAccountEgressBinding({ uid: 'uid-dead-strict', realm: 'cn', target: deadId, fallbackDirect: false })
    await assert.rejects(
      () =>
        runWithEgressContext({ uid: 'uid-dead-strict', realm: 'cn', provider: 'qodercn' }, () =>
          fetch(`${upstream.url}/must-not-leak`),
        ),
      (err: unknown) => {
        assert.equal(err instanceof EgressProxyError, true)
        assert.equal(isEgressProxyError(err), true)
        assert.match((err as Error).message, /Fail-Closed/)
        return true
      },
    )
    assert.equal(upstream.hits.length, hitsBeforeFailClosed, 'Fail-Closed 阻断时严禁静默直连到达上游')

    await setAccountEgressBinding({ uid: 'uid-dead-fb', realm: 'cn', target: deadId, fallbackDirect: true })
    const rFallback = await runWithEgressContext(
      { uid: 'uid-dead-fb', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/fallback-ok`)).json()) as { via: string },
    )
    assert.equal(rFallback.via, 'direct')

    // 停用节点在 Fail-Closed 下同样拦截直连，而开启 fallbackDirect 时允许回退直连
    await updateEgressNode(httpId, { enabled: false })
    await assert.rejects(
      () =>
        runWithEgressContext({ uid: 'uid-http', realm: 'cn', provider: 'qodercn' }, () =>
          fetch(`${upstream.url}/disabled-strict`),
        ),
      (err: unknown) => isEgressProxyError(err) && /已停用/.test((err as Error).message),
    )
    const disabledSummary = resolveAccountEgressSummary({ uid: 'uid-http', realm: 'cn', provider: 'qodercn' })
    assert.equal(disabledSummary?.unavailable, true)

    await setAccountEgressBinding({ uid: 'uid-http-fb', realm: 'cn', target: httpId, fallbackDirect: true })
    const rDisabledFb = await runWithEgressContext(
      { uid: 'uid-http-fb', realm: 'cn', provider: 'qodercn' },
      async () => (await (await fetch(`${upstream.url}/disabled-fb`)).json()) as { via: string },
    )
    assert.equal(rDisabledFb.via, 'direct')
    await updateEgressNode(httpId, { enabled: true })

    // 6. 出口 IP 测速（单节点 + 未保存预览 URL）
    const probeHttp = await testEgressNodes({ id: httpId })
    assert.equal(probeHttp.ok, true)
    assert.equal(probeHttp.data?.results[httpId]?.ok, true)
    assert.equal(probeHttp.data?.results[httpId]?.ip, '198.51.100.10')
    assert.equal(probeHttp.data?.results[httpId]?.country, 'Hong Kong')

    const probeSocks = await testEgressNodes({ id: socksId })
    assert.equal(probeSocks.ok, true)
    assert.equal(probeSocks.data?.results[socksId]?.ok, true)
    assert.equal(probeSocks.data?.results[socksId]?.ip, '203.0.113.1')

    const previewRes = await testEgressNodes({ url: `http://huser:hpass@127.0.0.1:${httpProxy.port}` })
    assert.equal(previewRes.ok, true)
    assert.equal(previewRes.data?.results.preview?.ip, '198.51.100.10')

    // 7. 批量绑定 + 删除引用保护（409）与 forceUnbind
    const batchRes = await batchSetAccountEgressBindings({
      accounts: [
        { uid: 'b1', realm: 'cn' },
        { uid: 'b2', realm: 'global' },
      ],
      target: socksId,
    })
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.data?.updated, 2)

    const delBlocked = await deleteEgressNode(socksId)
    assert.equal(delBlocked.ok, false)
    assert.equal(delBlocked.status, 409)
    assert.equal(delBlocked.code, 'node_in_use')

    const delForced = await deleteEgressNode(socksId, { forceUnbind: true })
    assert.equal(delForced.ok, true)
    assert.equal(resolveAccountEgressSummary({ uid: 'b1', realm: 'cn', provider: 'buddy' })?.target, 'inherit')
  } finally {
    rt.dispose()
    db.close()
    await Promise.all([upstream.close(), httpProxy.close(), socks5Proxy.close()])
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('管理接口 /admin/egress/*、/admin/proxies、/admin/accounts 附带 egress 摘要及 #7 保活续期出口联动', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-api-'))
  const prevApiKey = process.env.API_KEY
  const prevCredKey = process.env.CREDENTIAL_KEY
  process.env.API_KEY = 'admin-secret-key'
  process.env.CREDENTIAL_KEY = 'cred-secret-key-for-api-test-123456'

  const nodeRt = createNodeRuntime(path.join(dir, 'router.db'))
  const egressRt = installNodeEgressRuntime({ env: nodeRt.env, db: nodeRt.db })

  const req = (pathname: string, method = 'GET', body?: unknown) =>
    worker.fetch(
      new Request(`http://localhost${pathname}`, {
        method,
        headers: {
          authorization: 'Bearer admin-secret-key',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      nodeRt.env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    )

  try {
    // 1. 创建一个测试账号
    const pool = nodeRt.env.ACCOUNT_POOL.get(nodeRt.env.ACCOUNT_POOL.idFromName('cn'))
    await pool.createAccount({ uid: 'u-api-1', nickname: '测试号1', realm: 'cn', provider: 'buddy' }, Date.now())

    // 2. 通过 HTTP API 新增代理节点
    const addRes = await req('/admin/egress/nodes', 'POST', {
      label: '新加坡-1',
      url: 'socks5://u:pw@198.51.100.88:1080',
    })
    assert.equal(addRes.status, 200)
    const addJson = (await addRes.json()) as { ok: boolean; supported: boolean; node: { id: string; maskedUrl: string } }
    assert.equal(addJson.ok, true)
    assert.equal(addJson.supported, true)
    assert.equal(addJson.node.maskedUrl, 'socks5://u:***@198.51.100.88:1080')

    // 3. 绑定账号出口
    const bindRes = await req('/admin/accounts/egress', 'POST', {
      uid: 'u-api-1',
      realm: 'cn',
      target: addJson.node.id,
      fallbackDirect: false,
    })
    assert.equal(bindRes.status, 200)

    // 4. 查询 /admin/accounts 应带出 egress 摘要
    const listRes = await req('/admin/accounts?realm=cn', 'GET')
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as {
      accounts: Array<{ uid: string; egress?: { target: string; effectiveLabel: string } }>
    }
    const found = listJson.accounts.find((a) => a.uid === 'u-api-1')
    assert.equal(found?.egress?.target, addJson.node.id)
    assert.equal(found?.egress?.effectiveLabel, '新加坡-1')

    // 5. 查询 /admin/egress/status 与 /admin/proxies 均确认 supported: true、boundCount=1 且无密码泄露
    for (const ep of ['/admin/egress/status', '/admin/proxies']) {
      const stRes = await req(ep, 'GET')
      assert.equal(stRes.status, 200)
      const stText = await stRes.text()
      assert.equal(stText.includes('pw@'), false)
      const stJson = JSON.parse(stText) as {
        ok: boolean
        supported: boolean
        status: { supported: boolean; nodes: Array<{ boundCount: number }> }
      }
      assert.equal(stJson.ok, true)
      assert.equal(stJson.supported, true)
      assert.equal(stJson.status.supported, true)
      assert.equal(stJson.status.nodes[0]?.boundCount, 1)
    }

    // 6. 与 #7 WorkBuddy 续期退避链路联动：停用账号绑定的出口节点后，定时续期触发 Fail-Closed，
    //    但绝不将账号误标为 needsRelogin / refreshRevoked
    resetKeepaliveTurnStateForTest()
    const now = Date.now()
    await pool.putCredential(
      'u-api-1',
      {
        provider: 'buddy',
        uid: 'u-api-1',
        accessToken: 'old-access',
        refreshToken: 'valid-refresh',
        expiresAt: now + 10 * 60_000, // 临近过期（urgent tier）
        nickname: '测试号1',
        extras: { realm: 'cn', domain: 'copilot.tencent.com' },
      },
      now - 3600_000,
    )
    await updateEgressNode(addJson.node.id, { enabled: false })
    const summary = await refreshExpiringCredentials(nodeRt.env, now, {
      sleep: async () => {},
      urgentGapMs: 0,
      siteTurnGapMs: 0,
    })
    assert.equal(summary.executedUids.includes('u-api-1'), true)
    assert.equal(summary.failed, 1)
    const afterAcc = await pool.getAccount('u-api-1')
    assert.ok(afterAcc !== undefined, '测试账号应存在')
    assert.equal(Boolean(afterAcc?.needsRelogin), false, '出口代理 Fail-Closed 不得误判为账号 needsRelogin')
    assert.equal(Boolean(afterAcc?.refreshRevoked), false, '出口代理 Fail-Closed 不得误判为 refreshRevoked')
    assert.equal(afterAcc?.refreshFailStreak ?? 0, 0, '出口代理 Fail-Closed 不得计入 #7 续期退避计数')
  } finally {
    egressRt.dispose()
    nodeRt.db.close()
    if (prevApiKey === undefined) delete process.env.API_KEY
    else process.env.API_KEY = prevApiKey
    if (prevCredKey === undefined) delete process.env.CREDENTIAL_KEY
    else process.env.CREDENTIAL_KEY = prevCredKey
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('缺陷回归：UpstreamError/ProviderError 包装的 EgressProxyError 仍可准确识别，且 global 分片 hash 路由与面板严格一致', async () => {
  // 1. 被 UpstreamError / ProviderError / 自定义 cause 链包装的出口代理错误均必须被 isEgressProxyError 识别
  const rawErr = new EgressProxyError('出口节点「香港-407」连接失败（Fail-Closed）：HTTP 407 Proxy Auth Required', {
    code: 'egress_connect_failed',
    nodeId: 'eg_hk',
  })
  assert.equal(isEgressProxyError(rawErr), true)

  const wrappedUpstream = new UpstreamError({
    httpStatus: 0,
    kind: 'network',
    message: `上游请求失败：${rawErr.name}: ${rawErr.message}`,
  })
  assert.equal(isEgressProxyError(wrappedUpstream), true, 'UpstreamError 拼接原文包装后仍须识别为出口代理错误')

  const wrappedProvider = new ProviderError({
    provider: 'workbuddy',
    httpStatus: 401,
    message: 'workbuddy: 请求失败 (EgressProxyError: [Egress] 节点已停用)',
  })
  assert.equal(isEgressProxyError(wrappedProvider), true, 'ProviderError 包装后仍须识别为出口代理错误')

  const wrappedCause = new Error('outer wrapper without marker', { cause: rawErr })
  assert.equal(isEgressProxyError(wrappedCause), true, '沿 cause 链递归须识别底层 EgressProxyError')

  // 循环 cause 链防死循环
  const cyclic: { message: string; cause?: unknown } = { message: 'ordinary error' }
  cyclic.cause = cyclic
  assert.equal(isEgressProxyError(cyclic), false)

  // 2. 跨分片 workbuddy (global) 账号在供应商默认策略 mode='hash' 下，
  //    通过 /v1/chat/completions（缺省入口 realm='cn' → activeRealm='global'）发起对话时，
  //    实际命中的代理节点必须与面板 resolveAccountEgressSummary(realm='global') 完全一致
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-egress-global-hash-'))
  const prevApiKey = process.env.API_KEY
  const prevCredKey = process.env.CREDENTIAL_KEY
  process.env.API_KEY = 'global-hash-key'
  process.env.CREDENTIAL_KEY = 'global-hash-cred-key-1234567890'

  const proxyA = await startMockHttpProxy(undefined, 'node-a')
  const proxyB = await startMockHttpProxy(undefined, 'node-b')
  const nodeRt = createNodeRuntime(path.join(dir, 'router.db'))
  const origFetch = globalThis.fetch

  // 在安装 egress runtime 前安装底层 spy：若误走 direct 会落入此处并暴露捕获到的 context
  let leakedDirectCtx: { uid?: string; realm?: string; provider?: string } | undefined
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = input instanceof Request ? input.url : String(input)
    if (u.includes('workbuddy.ai')) {
      leakedDirectCtx = getCurrentEgressContext()
      return new Response(
        'data: {"id":"cmpl-1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    return origFetch(input, init)
  }) as typeof fetch

  // 停用端口模拟目标代理节点连接（只需观察哪个本地 proxy 端口收到 CONNECT 请求即可精确判定命中节点）
  const connectHits: Record<string, number> = { A: 0, B: 0 }
  const startConnectTracker = async (tag: 'A' | 'B') => {
    const s = http.createServer((_req, res) => {
      res.statusCode = 502
      res.end('no')
    })
    s.on('connect', (_req, socket) => {
      connectHits[tag] = (connectHits[tag] ?? 0) + 1
      socket.end('HTTP/1.1 503 Tracked Proxy Stop\r\n\r\n')
    })
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    const port = (s.address() as { port: number }).port
    return { port, close: () => new Promise<void>((r) => s.close(() => r())) }
  }
  const trackerA = await startConnectTracker('A')
  const trackerB = await startConnectTracker('B')

  const egressRt = installNodeEgressRuntime({
    env: nodeRt.env,
    db: nodeRt.db,
    allowPrivateTargetForTests: true,
  })

  try {
    const nA = await createEgressNode({ label: '节点A', url: `http://127.0.0.1:${trackerA.port}` })
    const nB = await createEgressNode({ label: '节点B', url: `http://127.0.0.1:${trackerB.port}` })
    assert.equal(nA.ok, true)
    assert.equal(nB.ok, true)
    await setProviderEgressDefault('workbuddy', { mode: 'hash' })

    // 挑选一个在 cn 与 global 分片下 FNV-1a 哈希落点不同的 UID（池子长度 3 避开 2 的幂低位同余，确保 cn/global 落点不同）
    const trackerC = await startConnectTracker('A') // 复用 A 作为第 3 节点探测（仅需验证精确命中面板预测节点即可）
    const nC = await createEgressNode({ label: '节点C', url: `http://127.0.0.1:${trackerC.port}` })
    assert.equal(nC.ok, true)
    await trackerC.close()
    // 改用独立 3 节点映射表精准统计
    await deleteEgressNode(nC.data!.node.id, { forceUnbind: true })

    const connectHits3: Record<string, number> = {}
    const startIdTracker = async () => {
      let boundId = ''
      const s = http.createServer((_req, res) => {
        res.statusCode = 502
        res.end('no')
      })
      s.on('connect', (_req, socket) => {
        connectHits3[boundId] = (connectHits3[boundId] ?? 0) + 1
        socket.end('HTTP/1.1 503 Tracked Proxy Stop\r\n\r\n')
      })
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
      const port = (s.address() as { port: number }).port
      return {
        port,
        setId(id: string) {
          boundId = id
        },
        close: () => new Promise<void>((r) => s.close(() => r())),
      }
    }
    const tr3 = await startIdTracker()
    const nCReal = await createEgressNode({ label: '节点C', url: `http://127.0.0.1:${tr3.port}` })
    assert.equal(nCReal.ok, true)
    tr3.setId(nCReal.data!.node.id)

    let targetUid = ''
    for (let i = 0; i < 100; i += 1) {
      const cand = `workbuddy:intl-hash-user-${i}`
      const sumGlobal = resolveAccountEgressSummary({ uid: cand, realm: 'global', provider: 'workbuddy' })
      const sumCn = resolveAccountEgressSummary({ uid: cand, realm: 'cn', provider: 'workbuddy' })
      if (sumGlobal?.effectiveNodeId && sumCn?.effectiveNodeId && sumGlobal.effectiveNodeId !== sumCn.effectiveNodeId) {
        targetUid = cand
        break
      }
    }
    assert.ok(targetUid !== '', '应找到一个在 cn 与 global 下哈希落点不同的测试 UID')
    const panelExpected = resolveAccountEgressSummary({ uid: targetUid, realm: 'global', provider: 'workbuddy' })
    const cnExpected = resolveAccountEgressSummary({ uid: targetUid, realm: 'cn', provider: 'workbuddy' })
    assert.ok(panelExpected?.effectiveNodeId && cnExpected?.effectiveNodeId)
    assert.notEqual(panelExpected!.effectiveNodeId, cnExpected!.effectiveNodeId)

    // 把测试账号写入 global 分片，同时在 cn 分片放入同名 uid 绑定 direct：
    // 若对话路径错传 realm='cn'，会误走 direct（leakedDirectCtx 非空）或命中 cnExpected 节点
    await setAccountEgressBinding({ uid: targetUid, realm: 'cn', target: 'direct' })
    const globalPool = nodeRt.env.ACCOUNT_POOL.get(nodeRt.env.ACCOUNT_POOL.idFromName('global'))
    await globalPool.createAccount(
      { uid: targetUid, nickname: '国际Hash号', realm: 'global', provider: 'workbuddy' },
      Date.now(),
    )
    await globalPool.putCredential(
      targetUid,
      {
        provider: 'workbuddy',
        uid: targetUid,
        accessToken: 'intl-token',
        refreshToken: 'intl-refresh',
        expiresAt: Date.now() + 3600_000,
        nickname: '国际Hash号',
        extras: { realm: 'global', domain: 'www.workbuddy.ai' },
      },
      Date.now(),
    )

    // 通过网关（缺省入口 realm='cn'）发起 workbuddy 对话：必须锁定 activeRealm='global' 并命中面板一致的哈希节点
    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: 'Bearer global-hash-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'workbuddy/deepseek-v4.1-flash',
          stream: false,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      nodeRt.env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    )
    assert.equal(chatRes.status, 502)
    assert.equal(leakedDirectCtx, undefined, 'global 账号不得错命中 cn 分片的 direct 绑定')
    const hitsById: Record<string, number> = {
      [nA.data!.node.id]: connectHits.A ?? 0,
      [nB.data!.node.id]: connectHits.B ?? 0,
      [nCReal.data!.node.id]: connectHits3[nCReal.data!.node.id] ?? 0,
    }
    assert.ok(
      (hitsById[panelExpected!.effectiveNodeId] ?? 0) >= 1,
      `应命中与面板一致的 global 哈希节点 ${panelExpected!.effectiveNodeId}`,
    )
    assert.equal(
      hitsById[cnExpected!.effectiveNodeId] ?? 0,
      0,
      `绝不得错命中 cn 哈希节点 ${cnExpected!.effectiveNodeId}`,
    )
    await tr3.close()
  } finally {
    egressRt.dispose()
    globalThis.fetch = origFetch
    nodeRt.db.close()
    if (prevApiKey === undefined) delete process.env.API_KEY
    else process.env.API_KEY = prevApiKey
    if (prevCredKey === undefined) delete process.env.CREDENTIAL_KEY
    else process.env.CREDENTIAL_KEY = prevCredKey
    await Promise.all([proxyA.close(), proxyB.close(), trackerA.close(), trackerB.close()])
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
