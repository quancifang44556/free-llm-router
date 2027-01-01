/**
 * v2.3.9 单测：国际服多出口固定绑定、域名严格隔离、透明 gzip 解压与 Fail-Closed 防漂移。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { test } from 'node:test'

import {
  installUpstreamProxies,
  isCnUpstreamHost,
  isGlobalUpstreamHost,
  parseGlobalEgressPinned,
  parseGlobalEgressPool,
  pickGlobalEgressForUid,
} from '../src/server/cn-proxy.ts'

test('isGlobalUpstreamHost 与 isCnUpstreamHost 严格互不串台', () => {
  assert.equal(isGlobalUpstreamHost('www.workbuddy.ai'), true)
  assert.equal(isGlobalUpstreamHost('workbuddy.ai'), true)
  assert.equal(isGlobalUpstreamHost('www.codebuddy.ai'), true)
  assert.equal(isGlobalUpstreamHost('api.codebuddy.ai.'), true)

  assert.equal(isGlobalUpstreamHost('www.workbuddy.cn'), false)
  assert.equal(isGlobalUpstreamHost('copilot.tencent.com'), false)
  assert.equal(isGlobalUpstreamHost('127.0.0.1'), false)
  assert.equal(isGlobalUpstreamHost('evil-workbuddy.ai'), false)

  assert.equal(isCnUpstreamHost('www.workbuddy.cn'), true)
  assert.equal(isCnUpstreamHost('www.workbuddy.ai'), false)
  assert.equal(isCnUpstreamHost('www.doubao.com'), true)
  assert.equal(isCnUpstreamHost('accounts.doubao.com'), true)
  assert.equal(isCnUpstreamHost('evil-doubao.com'), false)
  assert.equal(isGlobalUpstreamHost('www.doubao.com'), false)
})

test('parseGlobalEgressPool / parseGlobalEgressPinned / pickGlobalEgressForUid 确定性解析与前缀剥离', () => {
  const pool = parseGlobalEgressPool(
    'direct|TY-JP, http://u:p@127.0.0.1:18106|EUK-FR; ftp://bad.invalid|BAD\nhttp://u:p@127.0.0.1:18106|DUP',
  )
  assert.equal(pool.length, 2)
  assert.deepEqual(pool[0], { url: 'direct', label: 'TY-JP' })
  assert.equal(pool[1]?.label, 'EUK-FR')

  const pinned = parseGlobalEgressPinned('workbuddy:AAA-111=euk-fr, bbb-222=direct; ccc-333=http://127.0.0.1:18199')
  assert.equal(pinned.size, 3)

  // 显式绑定优先（支持 workbuddy: 前缀、大小写不敏感 label）
  assert.equal(pickGlobalEgressForUid('aaa-111', pool, pinned)?.label, 'EUK-FR')
  assert.equal(pickGlobalEgressForUid('workbuddy:BBB-222', pool, pinned)?.url, 'direct')
  assert.equal(pickGlobalEgressForUid('ccc-333', pool, pinned)?.url, 'http://127.0.0.1:18199')

  // 未绑定按 FNV-1a 确定性稳定命中（同号不同调用一致）
  const first = pickGlobalEgressForUid('workbuddy:dynamic-user-1', pool, pinned)
  const second = pickGlobalEgressForUid('dynamic-user-1', pool, pinned)
  assert.ok(first !== undefined)
  assert.equal(first?.url, second?.url)

  // 空 uid（匿名设备登录请求）返回 undefined（直连）
  assert.equal(pickGlobalEgressForUid('', pool, pinned), undefined)
})

async function startMockForwardProxy(tag: string, gzipBody = false): Promise<{
  port: number
  hits: Array<{ url: string; uid: string; auth: string }>
  close: () => Promise<void>
}> {
  const hits: Array<{ url: string; uid: string; auth: string }> = []
  const server = http.createServer((req, res) => {
    hits.push({
      url: String(req.url ?? ''),
      uid: String(req.headers['x-user-id'] ?? ''),
      auth: String(req.headers['proxy-authorization'] ?? ''),
    })
    const payload = JSON.stringify({ via: tag, uid: req.headers['x-user-id'] ?? '' })
    if (gzipBody) {
      const compressed = zlib.gzipSync(Buffer.from(payload, 'utf8'))
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' })
      res.end(compressed)
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(payload)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    port: addr.port,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('installUpstreamProxies：CN/Global 严格分流、gzip 解压、direct 直连与 Fail-Closed 防漂移', async () => {
  const cnProxy = await startMockForwardProxy('cn-gz')
  const glProxy = await startMockForwardProxy('euk-fr', true)

  const directHits: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = input instanceof Request ? input.url : String(input)
    directHits.push(u)
    return new Response(JSON.stringify({ via: 'direct', url: u }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch

  // 故意用一个已关闭端口测试 Fail-Closed
  const deadPort = 1

  const installed = installUpstreamProxies({
    cnProxyUrl: `http://cneg:cnpass@127.0.0.1:${cnProxy.port}`,
    globalPoolRaw: `direct|TY-JP,http://wbeg:glpass@127.0.0.1:${glProxy.port}|EUK-FR,http://127.0.0.1:${deadPort}|DEAD`,
    globalPinnedRaw: 'u-direct=TY-JP,u-fr=EUK-FR,u-dead=DEAD',
  })

  try {
    // 1. 国内域走 CN 代理
    const rCn = await fetch('http://www.workbuddy.cn/ping', { headers: { 'X-User-Id': 'u-cn' } })
    assert.deepEqual(await rCn.json(), { via: 'cn-gz', uid: 'u-cn' })
    assert.equal(cnProxy.hits.length, 1)
    assert.ok(cnProxy.hits[0]?.auth.startsWith('Basic '))

    // 2. 国际域 pinned 到 EUK-FR 走该代理，并自动解压 gzip 响应体
    const rFr = await fetch('http://www.workbuddy.ai/v3/config', { headers: { 'X-User-Id': 'u-fr' } })
    assert.equal(rFr.headers.get('content-encoding'), null)
    assert.deepEqual(await rFr.json(), { via: 'euk-fr', uid: 'u-fr' })
    assert.equal(glProxy.hits.length, 1)

    // 3. 国际域 pinned 到 TY-JP(direct) 与匿名请求走 originalFetch 直连
    const rDirect = await fetch('http://www.workbuddy.ai/v3/config', { headers: { 'X-User-Id': 'u-direct' } })
    assert.equal(((await rDirect.json()) as { via: string }).via, 'direct')
    const rAnon = await fetch('http://www.workbuddy.ai/v2/plugin/auth/state')
    assert.equal(((await rAnon.json()) as { via: string }).via, 'direct')

    // 4. 其它域直连
    await fetch('http://example.com/health')
    assert.equal(directHits.length, 3)

    // 5. Fail-Closed：绑定代理不可用时必须抛错，绝不静默增加 directHits
    await assert.rejects(
      () => fetch('http://www.workbuddy.ai/v3/config', { headers: { 'X-User-Id': 'u-dead' } }),
    )
    assert.equal(directHits.length, 3, '绑定代理失败不得静默回退 direct 导致 IP 漂移')
  } finally {
    installed.uninstall()
    globalThis.fetch = origFetch
    await cnProxy.close()
    await glProxy.close()
  }
})
