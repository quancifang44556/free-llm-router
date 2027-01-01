/**
 * v2.4.3 回归单测：
 * 1. `12153` 短窗连续多号止损熔断纯状态机（`stepSessionDeadCircuit`）
 * 2. `AccountPoolDO` 集成：防误触（已 disabled / needsRelogin 忽略）、按 provider 隔离、`noteSuccess` 自愈、手动清除
 * 3. 网关级集成（`handleChatCompletions`）：
 *    - 无国际服：5 分钟内 2 个 CN 健康号连掉 12153 → 立即刹车（第 3 号零上游调用），直返 503 + Retry-After；熔断期内新请求零上游调用直返 503
 *    - 有国际服：CN 熔断期内裸模型请求自动无缝容灾至国际版 `workbuddy` 并返回 200
 * 4. 64 KiB 设备令牌全链路：38 KB 真机长度通过、`createFileReader` 68 KiB 上限、`PUT /admin/device-token` 128 KiB 上限（超限 413）
 * 5. `DEVICE_TOKEN_MAX_AGE_SECONDS` 硬过期：超期返回 `undefined` 且绝不回退旧票、`getDeviceTokenStatus` 标 `expired: true`、`parseV3TokenIssuedAtMs` 容错
 * 6. `turing-sdk` 变体防呆校验、`configure(..., false)`、`includesOutdatedMessage: true`、`src/upstream/device-token.ts` 纯 Web Standard 门禁
 * 7. `runWarmBalanceSweep` 跳过处于 `12153` 止损熔断期的供应商账号
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

import worker, { refreshExpiringCredentials } from '../src/index.ts'
import {
  handleChatCompletions,
  resetAggregateCatalogCacheForTest,
  seedAggregateCatalogCacheForTest,
} from '../src/gateway/server.ts'
import {
  SESSION_DEAD_CIRCUIT_HOLD_MS,
  SESSION_DEAD_CIRCUIT_WINDOW_MS,
  createAccountState,
  stepSessionDeadCircuit,
} from '../src/pool/state.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import {
  createFileReader,
  detectWindowsWorkBuddySdk,
  installNodeDeviceTokenRuntime,
  listWorkBuddySdkCandidates,
  resolveWorkBuddySdkFromRoots,
  validateTuringSdkVariant,
} from '../src/server/device-token-node.ts'
import { runWarmBalanceSweep } from '../src/server/index.ts'
import {
  DEVICE_TOKEN_MAX_LEN,
  configureDeviceTokenEnv,
  getDeviceTokenStatus,
  isValidDeviceToken,
  parseV3TokenIssuedAtMs,
  pushDeviceToken,
  resetDeviceTokenStateForTests,
  resolveDeviceToken,
  triggerDeviceTokenRefresh,
} from '../src/upstream/device-token.ts'
import { parseDeviceTokenMaxAgeSeconds } from '../src/env.ts'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeRt(dir: string, name: string) {
  const dbPath = path.join(dir, `${name}.db`)
  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = 'test-master-key'
  rt.env.UPSTREAM_CHAT_BASE = 'https://www.workbuddy.cn'
  rt.env.UPSTREAM_BILLING_BASE = 'https://www.workbuddy.cn'
  return rt
}

const dummyCtx = {
  waitUntil: (_p: Promise<unknown>) => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext

function encodeV3WithIssuedAt(ts: number): string {
  const payload = JSON.stringify({ issued_at: ts, v: 3 })
  const b64 = Buffer.from(payload, 'utf8')
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
  return `v3:${b64}.sig`
}

async function seedBuddyAccount(pool: any, uid: string, now: number, opts: { provider?: string; realm?: string; disabled?: boolean; needsRelogin?: boolean } = {}) {
  const realm = opts.realm ?? 'cn'
  const provider = opts.provider ?? 'buddy'
  const st = createAccountState({ uid, nickname: uid, realm, provider }, now)
  if (opts.disabled) st.disabled = true
  if (opts.needsRelogin) st.needsRelogin = true
  st.credits = 1000
  st.creditsExpiring = 100
  st.creditsEarliestExpiry = now + 86_400_000
  await pool.upsertAccount(st, now)
  await pool.putCredential(
    uid,
    {
      accessToken: `at-${uid}`,
      refreshToken: `rt-${uid}`,
      expiresAt: now + 3600_000,
      domain: realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn',
      uid,
      enterpriseId: '',
      nickname: uid,
      realm,
      provider,
      extras: {
        domain: realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn',
        realm,
      },
    },
    now,
  )
  // putCredential 按设计会自动清 needsRelogin，预置待重登状态需在其后显式打标
  if (opts.needsRelogin) {
    await pool.markNeedsRelogin(uid, '预置待重登', now)
  }
}

test('v2.4.3 stepSessionDeadCircuit：单号不触发、5 分钟内 2 号触发 2m 熔断、激活期不续期、过窗清零', () => {
  assert.equal(SESSION_DEAD_CIRCUIT_WINDOW_MS, 300_000)
  const t0 = 1_798_500_000_000
  const s1 = stepSessionDeadCircuit(undefined, 'u1', t0)
  assert.equal(s1.active, false)
  assert.equal(s1.justTriggered, false)
  assert.equal(s1.recentUids, 1)

  // 同一个账号重复命中不构成多号
  const s1dup = stepSessionDeadCircuit(s1.next, 'u1', t0 + 10_000)
  assert.equal(s1dup.active, false)
  assert.equal(s1dup.recentUids, 1)

  // 第 2 个不同账号在 5 分钟内命中 → 触发 2 分钟熔断
  const s2 = stepSessionDeadCircuit(s1dup.next, 'u2', t0 + 20_000)
  assert.equal(s2.active, true)
  assert.equal(s2.justTriggered, true)
  assert.equal(s2.next.until, t0 + 20_000 + SESSION_DEAD_CIRCUIT_HOLD_MS)
  assert.equal(s2.retryAfterSec, 120)

  // 激活期内再命中 u3：不续期、不新增 hits
  const s3 = stepSessionDeadCircuit(s2.next, 'u3', t0 + 50_000)
  assert.equal(s3.active, true)
  assert.equal(s3.justTriggered, false)
  assert.equal(s3.next.until, s2.next.until)
  assert.equal(Object.keys(s3.next.hits).length, 0)

  // 超过 5 分钟滑动窗后旧 hit 失效
  const expiredHit = stepSessionDeadCircuit(s1.next, 'u2', t0 + SESSION_DEAD_CIRCUIT_WINDOW_MS + 1)
  assert.equal(expiredHit.active, false)
  assert.equal(expiredHit.recentUids, 1)
})

test('v2.4.3 AccountPoolDO：12153 熔断防误触、按 provider 隔离、noteSuccess 自愈、手动清除', async () => {
  const dir = makeTempDir('flr-v243-do-')
  const rt = makeRt(dir, 'pool')
  const now = Date.now()
  try {
    const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await seedBuddyAccount(pool, 'u1', now)
    await seedBuddyAccount(pool, 'u2', now)
    await seedBuddyAccount(pool, 'u3', now, { disabled: true })
    await seedBuddyAccount(pool, 'u4', now, { needsRelogin: true })
    await seedBuddyAccount(pool, 'r1', now, { provider: 'raccoon' })

    // 已禁用/待重登账号绝不计入滑动窗
    const ignored1 = await pool.noteSessionDeadRevoked('buddy', 'u3', now)
    const ignored2 = await pool.noteSessionDeadRevoked('buddy', 'u4', now + 1000)
    assert.equal(ignored1.counted, false)
    assert.equal(ignored2.counted, false)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', now + 1000)).recentUids, 0)

    // 两个健康账号触发熔断
    const h1 = await pool.noteSessionDeadRevoked('buddy', 'u1', now)
    assert.equal(h1.counted, true)
    assert.equal(h1.active, false)
    const h2 = await pool.noteSessionDeadRevoked('buddy', 'u2', now + 5000)
    assert.equal(h2.counted, true)
    assert.equal(h2.active, true)
    assert.equal(h2.justTriggered, true)

    // provider 隔离：raccoon 不受影响
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', now + 6000)).active, true)
    assert.equal((await pool.sessionDeadCircuitStatus('raccoon', now + 6000)).active, false)

    // fail-closed：未传 requestStartedAt 不得误解锁已激活熔断
    await pool.noteSuccess('u1', now + 7000)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', now + 7000)).active, true)

    // 自愈：熔断触发后新发起的请求成功才立即提前解除
    await pool.noteSuccess('u1', now + 7000, undefined, undefined, undefined, true, now + 6500)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', now + 7000)).active, false)

    // 再次触发后验证手动 clearSessionDeadCircuit
    await pool.noteSessionDeadRevoked('buddy', 'u1', now + 8000)
    await pool.noteSessionDeadRevoked('buddy', 'u2', now + 9000)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', now + 9500)).active, true)
    await pool.clearSessionDeadCircuit('buddy')
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', now + 9500)).active, false)
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 网关止损熔断：无国际服时 2 号连掉 12153 立刻保护第 3 号，零多余上游调用', async () => {
  const dir = makeTempDir('flr-v243-gw1-')
  const rt = makeRt(dir, 'gw1')
  const now = Date.now()
  const origFetch = globalThis.fetch
  const chatCalls: string[] = []
  const refreshCalls: string[] = []

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await seedBuddyAccount(cnPool, 'cn-1', now)
    await seedBuddyAccount(cnPool, 'cn-2', now)
    await seedBuddyAccount(cnPool, 'cn-3', now)

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      if (url.includes('/v2/plugin/auth/token/refresh')) {
        const uid = headers.get('x-user-id') ?? 'unknown'
        refreshCalls.push(uid)
        return new Response(
          JSON.stringify({ code: 12153, msg: 'refresh token failed: idsvc token: invalid_grant: refresh token revoked' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        )
      }
      const uid = headers.get('x-user-id') ?? 'unknown'
      chatCalls.push(uid)
      return new Response(JSON.stringify({ error: { message: 'unauthorized' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const req1 = new Request('http://127.0.0.1:11451/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'buddy/test-cn-model', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    })
    const res1 = await handleChatCompletions(req1, rt.env, 'cn', dummyCtx)
    assert.equal(res1.response.status, 503)
    assert.ok(Number(res1.response.headers.get('retry-after')) >= 1)
    const body1 = (await res1.response.json()) as { error: { code: string } }
    assert.equal(body1.error.code, 'session_dead_circuit_open')
    // 严格保护第 3 个健康号：最多只打到前 2 个账号
    assert.equal(new Set(chatCalls).size, 2, `应该只触碰 2 个账号就熔断刹车，实际: ${chatCalls.join(',')}`)
    assert.equal(new Set(refreshCalls).size, 2)

    // 熔断激活期内新请求：零上游调用直接 503
    const beforeChats = chatCalls.length
    const req2 = new Request('http://127.0.0.1:11451/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'buddy/test-cn-model', messages: [{ role: 'user', content: 'hi2' }], stream: false }),
    })
    const res2 = await handleChatCompletions(req2, rt.env, 'cn', dummyCtx)
    assert.equal(res2.response.status, 503)
    assert.equal(chatCalls.length, beforeChats, '熔断期内绝不应发起上游请求')
  } finally {
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 网关止损熔断：有国际服时 CN 熔断自动无缝容灾至 workbuddy 返回 200', async () => {
  const dir = makeTempDir('flr-v243-gw2-')
  const rt = makeRt(dir, 'gw2')
  const now = Date.now()
  const origFetch = globalThis.fetch
  let cnCalled = 0
  let intlCalled = 0

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const glPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    await seedBuddyAccount(cnPool, 'cn-1', now)
    await seedBuddyAccount(cnPool, 'cn-2', now)
    await cnPool.noteSessionDeadRevoked('buddy', 'cn-1', now)
    await cnPool.noteSessionDeadRevoked('buddy', 'cn-2', now + 100)
    await seedBuddyAccount(glPool, 'gl-1', now, { provider: 'workbuddy', realm: 'global' })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('workbuddy.cn')) {
        cnCalled += 1
        return new Response('should not hit cn', { status: 500 })
      }
      intlCalled += 1
      const sse =
        'data: ' +
        JSON.stringify({
          id: 'chatcmpl-intl',
          object: 'chat.completion.chunk',
          model: 'custom-cn-test-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok from intl' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }) +
        '\n\ndata: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const req = new Request('http://127.0.0.1:11451/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'custom-cn-test-model', messages: [{ role: 'user', content: 'hello' }], stream: false }),
    })
    const res = await handleChatCompletions(req, rt.env, 'cn', dummyCtx)
    assert.equal(res.response.status, 200)
    assert.equal(cnCalled, 0, 'CN 熔断期内零 CN 上游调用')
    assert.equal(intlCalled, 1, '应无缝容灾至国际版')

    // 聚合路径同样跳过处于 12153 止损熔断期的 CN buddy 目录探测
    const aggReq = new Request('http://127.0.0.1:11451/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'agg check' }], stream: false }),
    })
    await handleChatCompletions(aggReq, rt.env, 'cn', dummyCtx)
    assert.equal(cnCalled, 0, '聚合目录探测必须跳过处于 12153 熔断期的 CN buddy')
  } finally {
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 64 KiB 设备令牌全链路与 PUT /admin/device-token 128 KiB 请求体上限', async () => {
  resetDeviceTokenStateForTests()
  const dir = makeTempDir('flr-v243-dt-')
  const rt = makeRt(dir, 'dt')
  try {
    assert.equal(DEVICE_TOKEN_MAX_LEN, 65_536)
    const token38k = 'v3:' + 'A'.repeat(38 * 1024)
    assert.equal(isValidDeviceToken(token38k), true)
    assert.equal(pushDeviceToken(token38k, { ttlSeconds: 600 }).ok, true)

    // 文件热读 38 KB 通过、70 KB 拒绝
    const okFile = path.join(dir, 'ok-38k.txt')
    fs.writeFileSync(okFile, token38k + '\n', 'utf8')
    const readerOk = createFileReader(okFile)
    assert.equal(readerOk()?.token?.length, token38k.length)

    const bigFile = path.join(dir, 'too-big.txt')
    fs.writeFileSync(bigFile, 'v3:' + 'B'.repeat(70 * 1024) + '\n', 'utf8')
    const readerBig = createFileReader(bigFile)
    assert.equal(readerBig()?.token, undefined)
    assert.match(readerBig()?.error ?? '', /过大/)

    // HTTP PUT 38 KB 返回 200，>128 KiB 返回 413
    const putOk = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/device-token', {
        method: 'PUT',
        headers: {
          authorization: 'Bearer test-master-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: token38k, ttl_seconds: 600 }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(putOk.status, 200)
    const okJson = (await putOk.json()) as { status: { ready: boolean; tokenLen: number } }
    assert.equal(okJson.status.ready, true)
    assert.equal(okJson.status.tokenLen, token38k.length)

    const putHuge = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/device-token', {
        method: 'PUT',
        headers: {
          authorization: 'Bearer test-master-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: 'v3:' + 'C'.repeat(130 * 1024) }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(putHuge.status, 413)
  } finally {
    resetDeviceTokenStateForTests()
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 DEVICE_TOKEN_MAX_AGE_SECONDS 超期硬作废且绝不回退旧票', () => {
  resetDeviceTokenStateForTests()
  assert.equal(parseDeviceTokenMaxAgeSeconds(undefined), 0)
  assert.equal(parseDeviceTokenMaxAgeSeconds('0'), 0)
  assert.equal(parseDeviceTokenMaxAgeSeconds('300'), 300)
  assert.equal(parseDeviceTokenMaxAgeSeconds('invalid'), 0)

  const baseNow = Date.UTC(2026, 11, 29, 12, 0, 0)
  const freshTok = encodeV3WithIssuedAt(Math.floor(baseNow / 1000))
  assert.equal(parseV3TokenIssuedAtMs(freshTok), baseNow)
  assert.equal(parseV3TokenIssuedAtMs('v3:not-valid-base64!!!'), undefined)
  assert.equal(parseV3TokenIssuedAtMs('plain-token'), undefined)

  configureDeviceTokenEnv({ staticToken: 'v3:static-old', maxAgeSeconds: 300 })
  pushDeviceToken(freshTok, { uid: 'u1', ttlSeconds: 3600, now: baseNow })

  // 未超期：正常返回
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', credentialDeviceToken: 'v3:cred-old', now: baseNow + 200_000 }), freshTok)
  assert.equal(getDeviceTokenStatus(baseNow + 200_000).expired, false)

  // 超期：硬作废返回 undefined，绝不回退到凭据旧票或静态环境变量
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', credentialDeviceToken: 'v3:cred-old', now: baseNow + 301_000 }), undefined)
  const st = getDeviceTokenStatus(baseNow + 301_000)
  assert.equal(st.ready, false)
  assert.equal(st.expired, true)
  assert.equal(st.maxAgeSeconds, 300)

  resetDeviceTokenStateForTests()
})

test('v2.4.3 turing-sdk 变体防呆校验、参数对齐与纯 Web Standard 门禁', () => {
  const dir = makeTempDir('flr-v243-sdk-')
  try {
    const releaseDir = path.join(dir, 'build', 'Release')
    fs.mkdirSync(releaseDir, { recursive: true })
    fs.writeFileSync(path.join(releaseDir, 'turing-sdk-variant.json'), JSON.stringify({ variant: 'overseas' }), 'utf8')
    fs.writeFileSync(
      path.join(dir, 'index.cjs'),
      `module.exports = {
        isSupported: () => true,
        configure: (ch, pr, ver, kc) => { if (kc !== false) throw new Error('must pass false'); },
        fetchDeviceToken: async (opts) => { if (opts.includesOutdatedMessage !== true) throw new Error('must set includesOutdatedMessage=true'); return 'v3:mock-ok-token'; }
      };`,
      'utf8',
    )

    assert.equal(validateTuringSdkVariant(dir, 109144).ok, false)
    assert.equal(validateTuringSdkVariant(dir, 400111).ok, true)

    // generate.cjs 拒绝 overseas SDK 搭配国内渠道 109144
    const genPath = path.join(process.cwd(), 'scripts', 'device-token', 'generate.cjs')
    assert.throws(() => {
      execFileSync(process.execPath, [genPath, '--sdk', dir, '--out', path.join(dir, 'tok.txt'), '--channel', '109144'], {
        stdio: 'pipe',
      })
    }, /变体错配/)

    // domestic SDK 搭配 109144 且验证 configure(..., false) 与 includesOutdatedMessage: true
    fs.writeFileSync(path.join(releaseDir, 'turing-sdk-variant.json'), JSON.stringify({ variant: 'domestic' }), 'utf8')
    const outFile = path.join(dir, 'tok.txt')
    execFileSync(process.execPath, [genPath, '--sdk', dir, '--out', outFile, '--channel', '109144'], {
      stdio: 'pipe',
    })
    assert.equal(fs.readFileSync(outFile, 'utf8').trim(), 'v3:mock-ok-token')

    // 确认 device-token.ts 仍保持零 node:* / Buffer / process.env
    const dtSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'upstream', 'device-token.ts'), 'utf8')
    const codeOnly = dtSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(codeOnly, /from\s+['"]node:/)
    assert.doesNotMatch(codeOnly, /\bBuffer\b/)
    assert.doesNotMatch(codeOnly, /\bprocess\.env\b/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 runWarmBalanceSweep：跳过处于 12153 止损熔断期的供应商账号', async () => {
  const dir = makeTempDir('flr-v243-warm-')
  const rt = makeRt(dir, 'warm')
  const now = Date.now()
  const origFetch = globalThis.fetch
  let fetched = 0
  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await seedBuddyAccount(cnPool, 'cn-1', now)
    await seedBuddyAccount(cnPool, 'cn-2', now)
    await cnPool.noteSessionDeadRevoked('buddy', 'cn-1', now)
    await cnPool.noteSessionDeadRevoked('buddy', 'cn-2', now + 100)

    globalThis.fetch = (async () => {
      fetched += 1
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }) as typeof fetch

    const res = await runWarmBalanceSweep(rt.env, { gapMs: 0, staleMs: 0, now: () => now + 1000 })
    assert.equal(res.refreshed, 0)
    assert.equal(res.failed, 0)
    assert.equal(res.skipped, 2)
    assert.equal(fetched, 0)
  } finally {
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 cnFailoverProviders：默认值、空数组关闭、剔除自环与双分片镜像同步', async () => {
  const dir = makeTempDir('flr-v243-fo-cfg-')
  const rt = makeRt(dir, 'fo-cfg')
  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const glPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    assert.deepEqual((await cnPool.getRoutingConfig()).cnFailoverProviders, ['workbuddy'])

    // 通过管理 API 写入含自环 buddy、重复与非法项的列表，验证清洗与双分片镜像
    const postRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/config/routing', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-master-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          cnFailoverProviders: ['buddy', 'LOOMY', 'nonexistent', 'workbuddy', 'loomy'],
        }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(postRes.status, 200)
    const body = (await postRes.json()) as { config: { cnFailoverProviders: string[] } }
    assert.deepEqual(body.config.cnFailoverProviders, ['loomy', 'workbuddy'])
    assert.deepEqual((await glPool.getRoutingConfig()).cnFailoverProviders, ['loomy', 'workbuddy'])

    // 显式空数组 [] 必须保持关闭，绝不回落默认值
    const offRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/config/routing', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-master-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ cnFailoverProviders: [] }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(offRes.status, 200)
    assert.deepEqual((await cnPool.getRoutingConfig()).cnFailoverProviders, [])
    assert.deepEqual((await glPool.getRoutingConfig()).cnFailoverProviders, [])
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 cnFailoverProviders：支持自选优先级顺序、关闭容灾与跳过熔断/停用候选', async () => {
  const dir = makeTempDir('flr-v243-fo-gw-')
  const rt = makeRt(dir, 'fo-gw')
  const now = Date.now()
  const origFetch = globalThis.fetch
  const hitHosts: string[] = []

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const glPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    await seedBuddyAccount(cnPool, 'cn-1', now)
    await seedBuddyAccount(cnPool, 'cn-2', now)
    await cnPool.noteSessionDeadRevoked('buddy', 'cn-1', now)
    await cnPool.noteSessionDeadRevoked('buddy', 'cn-2', now + 100)
    await seedBuddyAccount(glPool, 'gl-1', now, { provider: 'workbuddy', realm: 'global' })
    await seedBuddyAccount(cnPool, 'lm-1', now, { provider: 'loomy', realm: 'cn' })
    await cnPool.putCredential(
      'lm-1',
      {
        accessToken: 'at-loomy',
        refreshToken: 'rt-loomy',
        expiresAt: now + 3600_000,
        uid: 'lm-1',
        nickname: 'lm-1',
        realm: 'cn',
        provider: 'loomy',
        extras: {
          access_token: 'at-loomy',
          token: 'at-loomy',
          realm: 'cn',
        },
      },
      now,
    )

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      hitHosts.push(new URL(url).hostname)
      const sse =
        'data: ' +
        JSON.stringify({
          id: 'chatcmpl-fo',
          object: 'chat.completion.chunk',
          model: 'custom-cn-test-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok from failover' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }) +
        '\n\ndata: [DONE]\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    // 1. 显式 [] 关闭自动容灾：即使国际版 workbuddy 健康，也直接返回 503 session_dead_circuit_open
    await cnPool.setRoutingConfig({ cnFailoverProviders: [] })
    const resOff = await handleChatCompletions(
      new Request('http://127.0.0.1:11451/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'custom-cn-test-model', messages: [{ role: 'user', content: 'off' }], stream: false }),
      }),
      rt.env,
      'cn',
      dummyCtx,
    )
    assert.equal(resOff.response.status, 503)
    assert.equal(hitHosts.length, 0)

    // 2. 自选 ['loomy', 'workbuddy'] 但 loomy 尚无目录缓存（MEDIUM-4）：保守跳过 loomy 避免盲试 11102，顺延至 workbuddy
    await cnPool.setRoutingConfig({ cnFailoverProviders: ['loomy', 'workbuddy'] })
    resetAggregateCatalogCacheForTest()
    const resNoCache = await handleChatCompletions(
      new Request('http://127.0.0.1:11451/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'custom-cn-test-model', messages: [{ role: 'user', content: 'no cache' }], stream: false }),
      }),
      rt.env,
      'cn',
      dummyCtx,
    )
    assert.equal(resNoCache.response.status, 200)
    assert.ok(hitHosts.some((h) => h.includes('workbuddy.ai')), `loomy 无目录缓存时应保守顺延至 workbuddy.ai，实际: ${hitHosts.join(',')}`)

    // 3. 预置 loomy 目录缓存后：优先容灾到 loomy 而非写死的 workbuddy
    hitHosts.length = 0
    seedAggregateCatalogCacheForTest('loomy', 'cn', [{ id: 'custom-cn-test-model', name: 'custom-cn-test-model' }], now)
    const resLoomy = await handleChatCompletions(
      new Request('http://127.0.0.1:11451/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'custom-cn-test-model', messages: [{ role: 'user', content: 'to loomy' }], stream: false }),
      }),
      rt.env,
      'cn',
      dummyCtx,
    )
    assert.equal(resLoomy.response.status, 200)
    assert.ok(hitHosts.some((h) => !h.includes('workbuddy')), `应优先切到 loomy，实际命中: ${hitHosts.join(',')}`)
    assert.ok(!hitHosts.some((h) => h.includes('workbuddy')), `不应先命中 workbuddy，实际命中: ${hitHosts.join(',')}`)

    // 4. 停用 loomy 后自动顺延至第二顺位 workbuddy
    hitHosts.length = 0
    await cnPool.setProviderSettings({ order: [], disabled: ['loomy'] })
    const resFallback = await handleChatCompletions(
      new Request('http://127.0.0.1:11451/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'custom-cn-test-model', messages: [{ role: 'user', content: 'to wb' }], stream: false }),
      }),
      rt.env,
      'cn',
      dummyCtx,
    )
    assert.equal(resFallback.response.status, 200)
    assert.ok(hitHosts.some((h) => h.includes('workbuddy.ai')), `停用 loomy 后应顺延至 workbuddy.ai，实际: ${hitHosts.join(',')}`)
  } finally {
    resetAggregateCatalogCacheForTest()
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 红队复审补测：HIGH-2 墓碑防穿透与 LOW-3 未来时间戳拦截', () => {
  resetDeviceTokenStateForTests()
  const baseNow = Date.UTC(2026, 11, 29, 12, 0, 0)

  // LOW-3：超过当前时刻 +5 分钟的未来签发时间视为不可信返回 undefined
  const futureTok = encodeV3WithIssuedAt(Math.floor((baseNow + 10 * 60_000) / 1000))
  assert.equal(parseV3TokenIssuedAtMs(futureTok, baseNow), undefined)
  const slightFutureTok = encodeV3WithIssuedAt(Math.floor((baseNow + 2 * 60_000) / 1000))
  assert.equal(parseV3TokenIssuedAtMs(slightFutureTok, baseNow), baseNow + 2 * 60_000)

  // HIGH-2 全局推送：TTL 到期被 pruneExpired 删掉后，仍不得穿透回落到凭据/静态旧票
  configureDeviceTokenEnv({ staticToken: 'v3:static-old', maxAgeSeconds: 300 })
  const shortTok = encodeV3WithIssuedAt(Math.floor(baseNow / 1000))
  pushDeviceToken(shortTok, { ttlSeconds: 60, now: baseNow })
  assert.equal(resolveDeviceToken({ realm: 'cn', credentialDeviceToken: 'v3:cred-old', now: baseNow + 10_000 }), shortTok)
  assert.equal(resolveDeviceToken({ realm: 'cn', credentialDeviceToken: 'v3:cred-old', now: baseNow + 61_000 }), undefined)
  const gStatus = getDeviceTokenStatus(baseNow + 61_000)
  assert.equal(gStatus.ready, false)
  assert.equal(gStatus.expired, true)

  // 推送新票后清除墓碑恢复可用
  const freshTok = encodeV3WithIssuedAt(Math.floor((baseNow + 62_000) / 1000))
  pushDeviceToken(freshTok, { ttlSeconds: 600, now: baseNow + 62_000 })
  assert.equal(resolveDeviceToken({ realm: 'cn', now: baseNow + 65_000 }), freshTok)
  assert.equal(getDeviceTokenStatus(baseNow + 65_000).expired, false)

  // HIGH-2 按号推送：TTL 到期被 pruneExpired 删掉后，不得穿透回落到凭据/静态旧票
  resetDeviceTokenStateForTests()
  configureDeviceTokenEnv({ staticToken: 'v3:static-old', maxAgeSeconds: 300 })
  pushDeviceToken(shortTok, { uid: 'u-acct', ttlSeconds: 60, now: baseNow })
  assert.equal(
    resolveDeviceToken({ realm: 'cn', uid: 'u-acct', credentialDeviceToken: 'v3:cred-old', now: baseNow + 61_000 }),
    undefined,
  )
  assert.equal(getDeviceTokenStatus(baseNow + 61_000).expired, true)
  assert.equal(getDeviceTokenStatus(baseNow + 61_000).ready, false)

  resetDeviceTokenStateForTests()
})

test('v2.4.3 红队复审补测：MEDIUM-1 并发熔断不丢更新与 MEDIUM-2 fail-closed', async () => {
  const dir = makeTempDir('flr-v243-rt-')
  const rt = makeRt(dir, 'rt')
  const now = Date.now()
  const origFetch = globalThis.fetch
  let fetched = 0

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const glPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))
    await seedBuddyAccount(cnPool, 'u1', now)
    await seedBuddyAccount(cnPool, 'u2', now)
    await seedBuddyAccount(glPool, 'gl-1', now, { provider: 'workbuddy', realm: 'global' })

    // MEDIUM-1：并发两个健康号触发 noteSessionDeadRevoked，不得丢更新
    await Promise.all([
      cnPool.noteSessionDeadRevoked('buddy', 'u1', now),
      cnPool.noteSessionDeadRevoked('buddy', 'u2', now + 100),
    ])
    const status = await cnPool.sessionDeadCircuitStatus('buddy', now + 200)
    assert.equal(status.active, true, '并发双号触发后熔断必须激活')

    // MEDIUM-2：getRoutingConfig 异常时 tryFailoverFromBuddy 必须 fail-closed（零上游调用，直返 503）
    // 注意 NodeDurableObjectNamespace.get() 每次返回新 Proxy，需包装 namespace.get 拦截真实调用路径
    const origGet = rt.env.ACCOUNT_POOL.get.bind(rt.env.ACCOUNT_POOL)
    ;(rt.env.ACCOUNT_POOL as { get: typeof origGet }).get = (id) => {
      const stub = origGet(id)
      const isCn = String(id).endsWith('cn') || (id as { name?: string }).name === 'cn'
      if (!isCn) return stub
      return new Proxy(stub, {
        get(target, prop, receiver) {
          if (prop === 'getRoutingConfig') {
            return async () => {
              throw new Error('simulated storage outage')
            }
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    globalThis.fetch = (async () => {
      fetched += 1
      return new Response('should never call', { status: 500 })
    }) as typeof fetch
    try {
      const res = await handleChatCompletions(
        new Request('http://127.0.0.1:11451/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'custom-cn-test-model', messages: [{ role: 'user', content: 'fc' }], stream: false }),
        }),
        rt.env,
        'cn',
        dummyCtx,
      )
      assert.equal(res.response.status, 503)
      assert.equal(fetched, 0)
    } finally {
      ;(rt.env.ACCOUNT_POOL as { get: typeof origGet }).get = origGet
    }
  } finally {
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.3 红队复审补测：HIGH-1 refreshExpiringCredentials 批内 2 号掉 12153 立刻保护第 3 号', async () => {
  const dir = makeTempDir('flr-v243-cron-')
  const rt = makeRt(dir, 'cron')
  const now = Date.now()
  const origFetch = globalThis.fetch
  const refreshCalls: string[] = []

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    for (const uid of ['c1', 'c2', 'c3']) {
      await seedBuddyAccount(cnPool, uid, now)
      await cnPool.putCredential(
        uid,
        {
          accessToken: `at-${uid}`,
          refreshToken: `rt-${uid}`,
          // 临近过期（10 分钟后）触发 urgent 主动续期
          expiresAt: now + 10 * 60_000,
          domain: 'www.workbuddy.cn',
          uid,
          enterpriseId: '',
          nickname: uid,
          realm: 'cn',
          provider: 'buddy',
          extras: { domain: 'www.workbuddy.cn', realm: 'cn' },
        },
        now,
      )
    }

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      refreshCalls.push(headers.get('x-user-id') ?? 'unknown')
      return new Response(
        JSON.stringify({ code: 12153, msg: 'refresh token failed: idsvc token: invalid_grant: refresh token revoked' }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const summary = await refreshExpiringCredentials(rt.env, now, { urgentGapMs: 0, staggerMinMs: 0, staggerMaxMs: 0 })
    assert.equal(summary.failed, 2)
    assert.equal(summary.skippedBackoff, 1)
    assert.equal(refreshCalls.length, 2, `批内熔断后第 3 号应零请求，实际调用: ${refreshCalls.join(',')}`)
    assert.equal((await cnPool.sessionDeadCircuitStatus('buddy', now + 1000)).active, true)
  } finally {
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.4 线上事故回归：首轮 200 不清空他号 hits、自身吊销态不自愈、熔断前在途请求不误解锁', async () => {
  const dir = makeTempDir('flr-v244-circuit-')
  const rt = makeRt(dir, 'v244')
  const t0 = Date.now()
  try {
    const pool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await seedBuddyAccount(pool, 'u1', t0)
    await seedBuddyAccount(pool, 'u2', t0)
    await seedBuddyAccount(pool, 'u3', t0)

    // 场景 1：还原今天线上连环全灭事故
    // u1 触发 12153 并被标记 refreshRevoked
    const h1 = await pool.noteSessionDeadRevoked('buddy', 'u1', t0)
    assert.equal(h1.counted, true)
    assert.equal(h1.active, false)
    await pool.markNeedsRelogin('u1', 'refresh_revoked: 12153', t0, { nonRenewable: true, refreshRevoked: true })

    // u1 自身处于 refreshRevoked，即使在途请求回 200 也绝不得清除自身 hit
    await pool.noteSuccess('u1', t0 + 1000, undefined, 'hy4flash-free', 0, true, t0 - 500)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', t0 + 1000)).recentUids, 1)

    // 30 秒后 u2 首轮对话 200（noteSuccess），绝不得擦除 u1 的 hit！
    await pool.noteSuccess('u2', t0 + 30_000, undefined, 'hy4flash-free', 0, true, t0 + 28_000)
    const afterU2Success = await pool.sessionDeadCircuitStatus('buddy', t0 + 30_000)
    assert.equal(afterU2Success.active, false)
    assert.equal(afterU2Success.recentUids, 1, '未触发熔断时 u2 成功绝不得清空 u1 的 hit')

    // 8 秒后 u2 异步返回 12153 → 立刻触发 2 分钟止损熔断保护 u3！
    const tTrigger = t0 + 38_000
    const h2 = await pool.noteSessionDeadRevoked('buddy', 'u2', tTrigger)
    assert.equal(h2.counted, true)
    assert.equal(h2.active, true)
    assert.equal(h2.justTriggered, true)
    await pool.markNeedsRelogin('u2', 'refresh_revoked: 12153', tTrigger, { nonRenewable: true, refreshRevoked: true })

    // 场景 2：熔断激活后，熔断前已在途的 u3 请求回 200（<= lastTriggeredAt）绝不得误解锁
    await pool.noteSuccess('u3', tTrigger + 2_000, undefined, 'hy4flash-free', 0, true, tTrigger - 1_000)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', tTrigger + 2_000)).active, true)
    await pool.noteSuccess('u3', tTrigger + 2_500, undefined, 'hy4flash-free', 0, true, tTrigger)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', tTrigger + 2_500)).active, true)

    // fail-closed：缺失或非法 requestStartedAt（undefined / NaN / Infinity / 负数 / 未来值）均不得误解锁
    for (const badStartedAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 0, tTrigger + 10_000]) {
      await pool.noteSuccess('u3', tTrigger + 2_800, undefined, 'hy4flash-free', 0, true, badStartedAt)
      assert.equal(
        (await pool.sessionDeadCircuitStatus('buddy', tTrigger + 2_800)).active,
        true,
        `非法 requestStartedAt=${String(badStartedAt)} 不得解除熔断`,
      )
    }

    // 已吊销账号 u1 即使传入熔断触发之后的 requestStartedAt，也不得解除熔断
    await pool.noteSuccess('u1', tTrigger + 3_000, undefined, 'hy4flash-free', 0, true, tTrigger + 2_500)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', tTrigger + 3_000)).active, true)

    // 熔断后新发起的健康账号 u3 测活/对话请求成功 → 正常提前解除熔断
    await pool.noteSuccess('u3', tTrigger + 5_000, undefined, 'hy4flash-free', 0, true, tTrigger + 3_000)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', tTrigger + 5_000)).active, false)

    // 场景 3：未熔断时 u1 在 noteSessionDeadRevoked 与 markNeedsRelogin 两段 await 间隙内，
    // 同号旧在途请求（requestStartedAt <= hits[u1]）回 200 不得擦除自身 hit；
    // 唯有 hit 记录之后新发起的请求成功（如重登后）才清除自身 hit。
    const t3 = t0 + 500_000
    await pool.putCredential(
      'u1',
      {
        accessToken: 'at-u1-relogin',
        refreshToken: 'rt-u1-relogin',
        expiresAt: t3 + 3600_000,
        domain: 'www.workbuddy.cn',
        uid: 'u1',
        enterpriseId: '',
        nickname: 'u1',
        realm: 'cn',
        provider: 'buddy',
        extras: { domain: 'www.workbuddy.cn', realm: 'cn' },
      },
      t3,
    )
    await pool.noteSessionDeadRevoked('buddy', 'u1', t3)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', t3 + 100)).recentUids, 1)
    await pool.noteSuccess('u1', t3 + 500, undefined, 'hy4flash-free', 0, true, t3 - 100)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', t3 + 500)).recentUids, 1, '吊销前发起的同号在途请求不得擦除自身 hit')
    await pool.noteSuccess('u1', t3 + 1000, undefined, 'hy4flash-free', 0, true, t3 + 500)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', t3 + 1000)).recentUids, 0)
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.4 端到端回归：handleChatCompletions 慢 TTFB 在途请求跨越熔断返回 200 不得误解锁', async () => {
  const dir = makeTempDir('flr-v244-ttfb-')
  const rt = makeRt(dir, 'v244-ttfb')
  const now = Date.now()
  const origFetch = globalThis.fetch
  let releaseSlow: (() => void) | undefined

  try {
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    await seedBuddyAccount(cnPool, 'u1', now)
    await seedBuddyAccount(cnPool, 'u2', now)
    await seedBuddyAccount(cnPool, 'u3', now)

    let slowStartedResolve!: () => void
    const slowStarted = new Promise<void>((r) => { slowStartedResolve = r })
    const slowGate = new Promise<void>((r) => { releaseSlow = r })

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const uid = headers.get('x-user-id') ?? 'unknown'
      if (uid === 'u3') {
        slowStartedResolve()
        await slowGate
      }
      const sse =
        'data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
        'data: {"id":"cmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n'
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as typeof fetch

    const req = new Request('http://127.0.0.1:11451/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-master-key',
        'content-type': 'application/json',
        'x-flr-account': 'u3',
      },
      body: JSON.stringify({
        model: 'buddy/hy4flash-free',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })

    const bgTasks: Promise<unknown>[] = []
    const trackingCtx = {
      waitUntil: (p: Promise<unknown>) => { bgTasks.push(p) },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext

    // 1. u3 发起请求，上游挂起（慢 TTFB）
    const pendingChat = handleChatCompletions(req, rt.env, 'cn', trackingCtx)
    await Promise.race([
      slowStarted,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout waiting for u3 upstream fetch')), 3000)),
    ])

    // 2. 等待一小段时间确保熔断触发时间戳严格晚于 u3 的 attemptStartedAt
    await new Promise((r) => setTimeout(r, 25))
    const tTrigger = Date.now()
    await cnPool.noteSessionDeadRevoked('buddy', 'u1', tTrigger - 5)
    const triggered = await cnPool.noteSessionDeadRevoked('buddy', 'u2', tTrigger)
    assert.equal(triggered.active, true)

    // 3. 再等一小段后放行 u3 的响应头与流数据，并等齐所有 waitUntil（含 noteSuccess）
    await new Promise((r) => setTimeout(r, 25))
    releaseSlow?.()
    const res = await pendingChat
    assert.equal(res.response.status, 200)
    await res.response.text()
    await Promise.allSettled(bgTasks)

    // 4. 关键断言：u3 虽在熔断后才收到 200 并完成，但其 attemptStartedAt 早于熔断激活时刻，绝不得解锁！
    const status = await cnPool.sessionDeadCircuitStatus('buddy', Date.now())
    assert.equal(status.active, true, 'handleChatCompletions 慢 TTFB 在途旧请求回 200 不得误解除 12153 熔断')
  } finally {
    releaseSlow?.()
    globalThis.fetch = origFetch
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Windows 本机国服 WorkBuddy 未安装时给出明确提示且热探测刷新不报错', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台验证自动探测提示与免重启热探测')
    return
  }
  const hardcodedSdk = 'D:\\WorkBuddy\\resources\\app.asar.unpacked\\native\\turing-sdk'
  if (fs.existsSync(path.join(hardcodedSdk, 'index.cjs')) || fs.existsSync(path.join(hardcodedSdk, 'build', 'Release', 'turing_sdk.node'))) {
    t.skip('当前机器已安装 D:\\WorkBuddy，跳过未安装态断言')
    return
  }
  const savedLocalAppData = process.env.LOCALAPPDATA
  const savedProgramFiles = process.env.ProgramFiles
  const savedProgramFilesX86 = process.env['ProgramFiles(x86)']
  const emptyDir = makeTempDir('flr-win-empty-')
  process.env.LOCALAPPDATA = emptyDir
  process.env.ProgramFiles = emptyDir
  process.env['ProgramFiles(x86)'] = emptyDir
  // 若本机真实安装并写入了注册表，直接跳过「未安装态」断言（避免与真实环境冲突）
  const realDetect = detectWindowsWorkBuddySdk()
  if (realDetect.sdkDir) {
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = savedLocalAppData
    if (savedProgramFiles === undefined) delete process.env.ProgramFiles
    else process.env.ProgramFiles = savedProgramFiles
    if (savedProgramFilesX86 === undefined) delete process.env['ProgramFiles(x86)']
    else process.env['ProgramFiles(x86)'] = savedProgramFilesX86
    fs.rmSync(emptyDir, { recursive: true, force: true })
    t.skip('当前机器注册表已检测到真实国服 WorkBuddy，跳过未安装态断言')
    return
  }
  let runtime: ReturnType<typeof installNodeDeviceTokenRuntime> | undefined
  try {
    runtime = installNodeDeviceTokenRuntime({} as Parameters<typeof installNodeDeviceTokenRuntime>[0])
    assert.match(runtime.label, /未检测到国服 WorkBuddy/)
    assert.match(runtime.label, /www\.workbuddy\.cn/)
    const statusBefore = getDeviceTokenStatus()
    assert.equal(statusBefore.auto.enabled, false)
    assert.equal(statusBefore.auto.mode, 'off')
    assert.equal(statusBefore.auto.lastError, '')

    const refreshed = await triggerDeviceTokenRefresh()
    assert.equal(refreshed.refreshed, false)
    assert.equal(refreshed.status.auto.enabled, false)
    assert.equal(refreshed.status.auto.lastError, '')
  } finally {
    runtime?.dispose()
    resetDeviceTokenStateForTests()
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = savedLocalAppData
    if (savedProgramFiles === undefined) delete process.env.ProgramFiles
    else process.env.ProgramFiles = savedProgramFiles
    if (savedProgramFilesX86 === undefined) delete process.env['ProgramFiles(x86)']
    else process.env['ProgramFiles(x86)'] = savedProgramFilesX86
    fs.rmSync(emptyDir, { recursive: true, force: true })
  }
})

test('WorkBuddy SDK 探测兼容 5.13.2+ versions/<ver> 子目录布局、版本倒序与旧版扁平回退', () => {
  const seedSdk = (sdkDir: string, variant?: 'domestic' | 'overseas'): void => {
    const releaseDir = path.join(sdkDir, 'build', 'Release')
    fs.mkdirSync(releaseDir, { recursive: true })
    fs.writeFileSync(path.join(releaseDir, 'turing_sdk.node'), 'fake-native', 'utf8')
    if (variant) {
      fs.writeFileSync(path.join(releaseDir, 'turing-sdk-variant.json'), JSON.stringify({ variant }), 'utf8')
    }
  }

  const root = makeTempDir('flr-wb-versions-')
  try {
    // 1. 空目录返回 not_found
    assert.deepEqual(resolveWorkBuddySdkFromRoots([root]), { issue: 'not_found' })

    // 2. WorkBuddy 5.13.2 新版 versions/<ver> 目录结构命中，且忽略 versions 下的普通文件
    fs.mkdirSync(path.join(root, 'versions'), { recursive: true })
    fs.writeFileSync(path.join(root, 'versions', 'current.txt'), '5.13.2', 'utf8')
    const sdk5132 = path.join(root, 'versions', '5.13.2', 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    seedSdk(sdk5132, 'domestic')
    assert.deepEqual(resolveWorkBuddySdkFromRoots([root]), { sdkDir: sdk5132, issue: '' })

    // 3. 多版本共存时按数值版本号倒序优先命中最新国服版（5.13.10 > 5.13.2 > 5.13.2-beta.1 > 5.9.0）
    const sdk590 = path.join(root, 'versions', '5.9.0', 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    const sdk5132Beta = path.join(root, 'versions', '5.13.2-beta.1', 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    const sdk51310 = path.join(root, 'versions', '5.13.10', 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    seedSdk(sdk590, 'domestic')
    seedSdk(sdk5132Beta, 'domestic')
    seedSdk(sdk51310, 'domestic')

    const candidates = listWorkBuddySdkCandidates(root)
    assert.equal(candidates[0], sdk51310)
    assert.equal(candidates[1], sdk5132)
    assert.equal(candidates[2], sdk5132Beta)
    assert.equal(candidates[3], sdk590)
    assert.equal(candidates[4], path.join(root, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk'))
    assert.deepEqual(resolveWorkBuddySdkFromRoots([root]), { sdkDir: sdk51310, issue: '' })

    // 4. 最新版本为 overseas 时自动跳过并命中次新 domestic 版本
    seedSdk(sdk51310, 'overseas')
    assert.deepEqual(resolveWorkBuddySdkFromRoots([root]), { sdkDir: sdk5132, issue: '' })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }

  // 5. 仅存在新版 overseas 时明确返回 overseas_only
  const overseasRoot = makeTempDir('flr-wb-overseas-')
  try {
    const overseasSdk = path.join(overseasRoot, 'versions', '5.13.4', 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    seedSdk(overseasSdk, 'overseas')
    assert.deepEqual(resolveWorkBuddySdkFromRoots([overseasRoot]), { issue: 'overseas_only' })
  } finally {
    fs.rmSync(overseasRoot, { recursive: true, force: true })
  }

  // 6. 旧版扁平布局仍向后兼容
  const legacyRoot = makeTempDir('flr-wb-legacy-')
  try {
    const legacySdk = path.join(legacyRoot, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk')
    seedSdk(legacySdk, 'domestic')
    assert.deepEqual(resolveWorkBuddySdkFromRoots([legacyRoot]), { sdkDir: legacySdk, issue: '' })
  } finally {
    fs.rmSync(legacyRoot, { recursive: true, force: true })
  }
})
