/**
 * v2.3.23 安全加固回归单测：
 * - Node 服务 gzipCache 规范化路径 + 64 条上限、x-forwarded-proto 信任边界、500 脱敏
 * - DEVICE_TOKEN_FILE 路径穿越/符号链接拒绝、Wine 临时目录安全
 * - IPv6 SSRF 纵深（Teredo / 64:ff9b:1::/48 / 100::/64）
 * - 子密钥联网工具白名单（/v1/search、/v1/fetch、/v1/tools/*、/mcp、messages/responses 托管工具）
 * - /admin/credits/daily 历史日 until 边界与未来日期 until >= since
 * - OAuth 回调非法百分号编码返回 400、日志不泄露 state 明文
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createFileReader } from '../src/server/device-token-node.js'
import { isPrivateOrReservedHost } from '../src/upstream/media.js'
import { startServer } from '../src/server/index.js'

const readSrc = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf8')

test('v2.3.23 Node 服务：gzipCache 规范化路径与 64 条上限、x-forwarded-proto 信任边界、500 脱敏', () => {
  const src = readSrc('src/server/index.ts')
  assert.match(src, /gzipCache\.get\(rawPathname\)/, 'gzipCache 必须用规范化后的 rawPathname 作 key')
  assert.match(src, /gzipCache\.set\(rawPathname, gz\)/)
  assert.match(src, /if \(gzipCache\.size < 64\)/, 'gzipCache 必须有 64 条上限防 OOM')
  assert.match(src, /rawPathname\.startsWith\('\/panel\/'\)/)
  assert.ok(!/gzipCache\.(?:get|set)\(pathname/.test(src), '不得再用未规范化的 pathname 作为 gzipCache key')

  assert.match(
    src,
    /trustProxy === true && \(forwardedProto === 'http' \|\| forwardedProto === 'https'\)/,
    'x-forwarded-proto 仅在 trustProxy 且首段为 http/https 时采纳',
  )
  assert.match(src, /split\(','\)\[0\]/, 'x-forwarded-proto 必须取逗号分隔首段')

  const catchIdx = src.indexOf('[Unhandled Error]')
  assert.ok(catchIdx > 0, '应存在顶层 Unhandled Error 日志')
  const catchBlock = src.slice(catchIdx, catchIdx + 700)
  assert.match(catchBlock, /rawPathname/, '顶层 catch 日志只打印规范化路径')
  assert.ok(!/req\.url/.test(catchBlock), '顶层 catch 日志不得打印含 query 的完整 req.url')
  assert.match(src, /message: 'Server encountered an unexpected error'/, 'HTTP 500 响应体必须固定脱敏文案')
  assert.ok(
    !/message: err\?\.message \|\| 'Server encountered an unexpected error'/.test(src),
    'HTTP 500 不得透出 err.message',
  )
})

test('v2.3.23 DEVICE_TOKEN_FILE：目录模式拒绝越界 uid 与符号链接，Wine 使用安全临时目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-dt-sec-'))
  try {
    const tokenDir = path.join(root, 'tokens')
    fs.mkdirSync(tokenDir, { recursive: true })
    fs.writeFileSync(path.join(tokenDir, 'alice.txt'), 'v3:alice-token-123\n', 'utf8')
    const outside = path.join(root, 'secret.txt')
    fs.writeFileSync(outside, 'v3:secret-outside-999\n', 'utf8')

    const reader = createFileReader(tokenDir)
    const ok = reader('alice')
    assert.equal(ok.token, 'v3:alice-token-123')
    assert.equal(ok.error, undefined)

    for (const badUid of ['../secret', '..\\secret', 'a/../../secret', 'bad uid', 'x'.repeat(129)]) {
      const r = reader(badUid)
      assert.equal(r.token, undefined, `非法 uid ${badUid} 不得读出令牌`)
      assert.ok(typeof r.error === 'string' && r.error.length > 0, `非法 uid ${badUid} 必须返回错误`)
    }

    let symlinkCreated = false
    try {
      fs.symlinkSync(outside, path.join(tokenDir, 'evil.txt'), 'file')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      const r = reader('evil')
      assert.equal(r.token, undefined, '符号链接不得被读取')
      assert.match(r.error ?? '', /符号链接/)
      const direct = createFileReader(path.join(tokenDir, 'evil.txt'))
      const r2 = direct()
      assert.equal(r2.token, undefined, '单文件模式也不得读取符号链接')
      assert.match(r2.error ?? '', /符号链接/)
    } else {
      const src = readSrc('src/server/device-token-node.ts')
      assert.match(src, /fs\.lstatSync\(resolvedPath\)/)
      assert.match(src, /fst\.isSymbolicLink\(\)/)
    }

    const src = readSrc('src/server/device-token-node.ts')
    assert.match(src, /path\.relative\(rootResolved, candidateResolved\)/, '候选路径必须做根目录相对校验')
    assert.match(src, /fs\.mkdtempSync\(path\.join\(os\.tmpdir\(\), 'flr-dt-'\)\)/, 'Wine 必须使用 mkdtemp 随机目录')
    assert.match(src, /mode: 0o600/, 'Wine 临时脚本必须以 0600 写入')
    assert.match(src, /fs\.rmSync\(tempDir, \{ recursive: true, force: true \}\)/, 'Wine 临时目录必须整目录清理')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('v2.3.23 SSRF：isPrivateIPv6 拦截 Teredo / 64:ff9b:1::/48 / 100::/64', () => {
  for (const host of [
    '[2001::1]',
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
    '[64:ff9b:1::1]',
    '[100::1]',
  ]) {
    assert.equal(isPrivateOrReservedHost(host), true, `${host} 应判为危险地址`)
  }
  assert.equal(isPrivateOrReservedHost('[2606:4700:4700::1111]'), false)
  assert.equal(isPrivateOrReservedHost('8.8.8.8'), false)
})

test('v2.3.23 有界流读与 OAuth 回调日志源码约束', () => {
  const mcpSrc = readSrc('src/gateway/mcp.ts')
  assert.match(mcpSrc, /readJsonCapped\(request\)/, 'MCP 必须复用有界 JSON 读取')
  assert.ok(!/await request\.json\(\)/.test(mcpSrc), 'MCP 不得再无上限 request.json()')

  const indexSrc = readSrc('src/index.ts')
  assert.match(
    indexSrc,
    /readTextCapped\(request\.clone\(\) as unknown as Response, MAX_REQUEST_BYTES\)/,
    'runWithModelFallback 必须使用有界文本读取',
  )
  assert.ok(!/request\.clone\(\)\.text\(\)/.test(indexSrc), '不得再克隆后无上限 text()')
  assert.match(indexSrc, /route=\$\{CODEARTS_LOGIN_CALLBACK_PATH\}/)
  assert.match(indexSrc, /route=\$\{TRAE_LOGIN_CALLBACK_PATH\}/)
  assert.ok(!/path=\$\{path\.slice\(0, 60\)\}/.test(indexSrc), '回调日志不得打印含 state 明文的 path')

  const mediaSrc = readSrc('src/upstream/media.ts')
  assert.match(mediaSrc, /readTextCapped\(res, 200_000\)/, 'directFetch 非 HTML 分支必须按上限截断读取')
  assert.match(mediaSrc, /readTextCapped\(res, 2_000_000\)/, 'directFetch HTML 分支必须按上限截断读取')
  assert.ok(!/await res\.text\(\)/.test(mediaSrc), 'directFetch 不得再整包 res.text()')
})

test('v2.3.23 子密钥联网工具白名单、credits/daily 边界、OAuth 回调容错与日志脱敏', async () => {
  const tmp = path.join(os.tmpdir(), `v2323-sec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`)
  const originalApiKey = process.env.API_KEY
  process.env.API_KEY = 'v2323-security-key'
  const originalLog = console.log
  console.log = () => {}
  const { server, runtime } = startServer({
    port: 0,
    host: '127.0.0.1',
    databasePath: tmp,
    autoCron: false,
  })
  try {
    await new Promise<void>((resolve) => {
      if (server.listening) resolve()
      else server.once('listening', () => resolve())
    })
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const base = `http://127.0.0.1:${addr.port}`
    const adminAuth = { authorization: 'Bearer v2323-security-key', 'content-type': 'application/json' }
    const mkKey = async (models: string[]): Promise<string> => {
      const r = (await (await fetch(`${base}/admin/apikeys`, {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ name: 'sec', limits: { models } }),
      })).json()) as { key?: string }
      assert.ok(typeof r.key === 'string' && r.key !== '')
      return r.key
    }
    const deniedKey = await mkKey(['only-this-model'])
    const searchOnlyKey = await mkKey(['wb-search'])
    const searchFetchKey = await mkKey(['wb-search-fetch'])
    const bothKey = await mkKey(['wb-search', 'wb-fetch'])

    const post = async (p: string, key: string, body: unknown): Promise<Response> => {
      return await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    }
    const postStatus = async (p: string, key: string, body: unknown): Promise<number> => {
      const res = await post(p, key, body)
      await res.arrayBuffer().catch(() => undefined)
      return res.status
    }

    // 1) /v1/search、/v1/fetch 与 /v1/tools/* 的模型白名单
    for (const [p, body] of [
      ['/v1/search', { query: 'x' }],
      ['/v1/tools/search', { query: 'x' }],
      ['/v1/fetch', { url: 'https://example.com' }],
      ['/v1/tools/fetch', { url: 'https://example.com' }],
      ['/v1/tools/search_fetch', { query: 'x' }],
      ['/v1/tools/search-fetch', { query: 'x' }],
    ] as const) {
      const status = await postStatus(p, deniedKey, body)
      assert.equal(status, 403, `${p} 未授权子密钥必须 403`)
    }
    // 只允许 wb-search 的 key 调 search_fetch 仍被拒（缺 wb-fetch）
    assert.equal(await postStatus('/v1/tools/search_fetch', searchOnlyKey, { query: 'x' }), 403)
    // 放行路径不误杀（无账号池时返回业务错误，但不是 403）
    assert.notEqual(await postStatus('/v1/search', searchOnlyKey, { query: 'x' }), 403)
    assert.notEqual(await postStatus('/v1/tools/search_fetch', bothKey, { query: 'x' }), 403)
    assert.notEqual(await postStatus('/v1/tools/search-fetch', searchFetchKey, { query: 'x' }), 403)

    // 2) /mcp：tools/call web_search / web_fetch 403；tools/list 过滤掉未授权网页工具
    for (const tool of ['web_search', 'web_fetch']) {
      const status = await postStatus('/mcp', deniedKey, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: tool,
          arguments: tool === 'web_search' ? { query: 'x' } : { url: 'https://example.com' },
        },
      })
      assert.equal(status, 403, `/mcp ${tool} 未授权子密钥必须 403`)
    }
    const listRes = await post('/mcp', deniedKey, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(listRes.status, 200)
    const listJson = (await listRes.json()) as { result?: { tools?: Array<{ name?: string }> } }
    const names = (listJson.result?.tools ?? []).map((t) => t.name)
    assert.ok(!names.includes('web_search'), 'tools/list 不得列出未授权的 web_search')
    assert.ok(!names.includes('web_fetch'), 'tools/list 不得列出未授权的 web_fetch')

    // 3) messages / responses 托管网页工具
    assert.equal(await postStatus('/v1/messages', deniedKey, {
      model: 'only-this-model',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
    }), 403, '/v1/messages 托管 web_search 未授权必须 403')
    assert.equal(await postStatus('/v1/messages', deniedKey, {
      model: 'only-this-model',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }],
    }), 403, '/v1/messages 托管 web_fetch 未授权必须 403')
    assert.equal(await postStatus('/v1/responses', deniedKey, {
      model: 'only-this-model',
      input: 'hi',
      tools: [{ type: 'web_search' }],
    }), 403, '/v1/responses 托管 web_search 未授权必须 403')
    assert.equal(await postStatus('/v1/responses', deniedKey, {
      model: 'only-this-model',
      input: 'hi',
      tools: [{ type: 'web_fetch' }],
    }), 403, '/v1/responses 托管 web_fetch 未授权必须 403')

    // 4) /admin/credits/daily：历史日截止 dayEndMs - 1；未来日期 until >= since
    const histRes = await fetch(`${base}/admin/credits/daily?realm=cn&date=2020-01-01`, { headers: adminAuth })
    assert.equal(histRes.status, 200)
    const hist = (await histRes.json()) as { since: number; until: number }
    const histSince = Date.parse('2020-01-01T00:00:00+08:00')
    assert.equal(hist.since, histSince)
    assert.equal(hist.until, histSince + 86_400_000 - 1, '历史日 until 必须是 dayEndMs - 1')
    const futRes = await fetch(`${base}/admin/credits/daily?realm=cn&date=2099-01-01`, { headers: adminAuth })
    assert.equal(futRes.status, 200)
    const fut = (await futRes.json()) as { since: number; until: number }
    assert.ok(fut.until >= fut.since, '未来日期 until 不得小于 since')
    assert.equal(fut.until, fut.since)

    // 5) OAuth 回调非法百分号编码 400
    const badCodearts = await fetch(`${base}/login/codearts/callback/%E0%A4%A`)
    assert.equal(badCodearts.status, 400, 'codearts 回调非法百分号编码必须 400')
    await badCodearts.arrayBuffer().catch(() => undefined)
    const badTrae = await fetch(`${base}/login/trae/callback/%E0%A4%A`)
    assert.equal(badTrae.status, 400, 'trae 回调非法百分号编码必须 400')
    await badTrae.arrayBuffer().catch(() => undefined)

    // 6) OAuth 回调日志不得打印 state 明文
    const logs: string[] = []
    console.log = (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(' '))
    }
    try {
      const marker = 'STATE_SECRET_MARKER_12345'
      const cb = await fetch(`${base}/login/codearts/callback/${marker}`)
      // codearts 缺 secret/token 时会在查会话前先回 400，但日志已在入口打印
      assert.equal(cb.status, 400)
      await cb.arrayBuffer().catch(() => undefined)
      const cb2 = await fetch(`${base}/login/trae/callback/${marker}`)
      assert.equal(cb2.status, 410)
      await cb2.arrayBuffer().catch(() => undefined)
    } finally {
      console.log = originalLog
    }
    assert.ok(!logs.some((l) => l.includes('STATE_SECRET_MARKER_12345')), '回调日志不得泄露 state 明文')
    assert.ok(logs.some((l) => l.includes('[codearts-callback]') && l.includes('stateLen=')))
    assert.ok(logs.some((l) => l.includes('[trae-callback]') && l.includes('stateLen=')))

    // 7) /admin/accounts/:uid/device-token 非法 uid 400
    const badUidRes = await fetch(`${base}/admin/accounts/..%2f..%2fevil/device-token`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ token: 'v3:abc' }),
    })
    await badUidRes.arrayBuffer().catch(() => undefined)
    assert.equal(badUidRes.status, 400, 'device-token 路由必须拒绝非法 uid（路径穿越）')
    const badUidDel = await fetch(`${base}/admin/accounts/..%2f..%2fevil/device-token`, {
      method: 'DELETE',
      headers: adminAuth,
    })
    await badUidDel.arrayBuffer().catch(() => undefined)
    assert.equal(badUidDel.status, 400)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    runtime.db.close()
    console.log = originalLog
    if (originalApiKey === undefined) delete process.env.API_KEY
    else process.env.API_KEY = originalApiKey
    for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) fs.rmSync(f, { force: true })
  }
})
