/** 国内版会话保护。只使用假凭据、本地 SQLite 和模拟上游。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import worker, { checkWarmBalanceEligibility, refreshExpiringCredentials, resetKeepaliveTurnStateForTest, resetProviderCatalogCacheForTest } from '../src/index.ts'
import { runWarmBalanceSweep, startServer } from '../src/server/index.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import { handleChatCompletions, handleProviderChat, resetAggregateCatalogCacheForTest } from '../src/gateway/server.ts'
import { executeMediaWithFailover, selectMediaCandidates } from '../src/gateway/media-router.ts'
import { bindBuddy, resetBuddyRefreshStateForTest, resetCatalogSnapshot } from '../src/providers/buddy.ts'
import { decryptCredential, encryptCredential } from '../src/store/crypto.ts'
import { isConfirmedBuddyRevocation, refreshCredential, refreshWithSingleflight, RefreshIdentityMismatchError, resetRefreshSingleflightForTest } from '../src/upstream/auth.ts'
import { classify, UpstreamError } from '../src/upstream/client.ts'
import { resetDeviceTokenStateForTests } from '../src/upstream/device-token.ts'
import type { Env } from '../src/env.ts'
import type { ProviderCredential } from '../src/providers/types.ts'

const NOW = 1_800_000_000_000
const UID = ['fake-cn-a', 'fake-cn-b', 'fake-cn-c']
const admin = 'fake-admin-key-for-offline-guard-tests'
const originalFetch = globalThis.fetch

function fixture(t: TestContext, dbFile = ':memory:') {
  resetBuddyRefreshStateForTest()
  resetRefreshSingleflightForTest()
  resetProviderCatalogCacheForTest()
  resetAggregateCatalogCacheForTest()
  resetCatalogSnapshot()
  resetKeepaliveTurnStateForTest()
  resetDeviceTokenStateForTests()
  const runtime = createNodeRuntime(dbFile)
  const { env, db, accountPoolNamespace } = runtime
  env.API_KEY = admin
  env.DEVICE_TOKEN = ''
  env.UPSTREAM_CHAT_BASE = 'https://fake-upstream.invalid'
  const pool = accountPoolNamespace.get('cn')
  let unexpected = 0
  globalThis.fetch = async () => {
    unexpected++
    throw new Error('本用例不应请求上游')
  }
  t.after(() => {
    globalThis.fetch = originalFetch
    if (db.isOpen) db.close()
    assert.equal(unexpected, 0)
  })
  const seed = async (uids = UID, now = Date.now()) => {
    for (const uid of uids) {
      await pool.createAccount({ uid, nickname: uid, realm: 'cn', provider: 'buddy' }, now)
      await pool.putCredential(uid, fakeCred(uid, now), now)
    }
  }
  // 直接检查 SQLite 中的密文，避免内存缓存或读取时的兼容处理掩盖误写。
  const persisted = async (uid: string) => {
    const row = db.prepare('SELECT ciphertext FROM credentials WHERE uid = ?').get(uid)
    assert.ok(row)
    return decryptCredential<ProviderCredential>(env.CREDENTIAL_KEY!, row.ciphertext as string)
  }
  return { ...runtime, pool, seed, persisted }
}

function fakeCred(uid: string, now: number): ProviderCredential {
  return {
    provider: 'buddy', uid, nickname: uid, accessToken: 'fake-access-' + uid,
    refreshToken: 'fake-refresh-' + uid, expiresAt: now + 10_000, extras: { realm: 'cn' },
  }
}

function api(env: Env, path: string, body?: unknown, key = admin, method = body === undefined ? 'GET' : 'POST') {
  const request = new Request('https://fake-router.invalid' + path, {
    method,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return worker.fetch(request, env, { waitUntil() {}, passThroughOnException() {} } as never)
}

function revoked() {
  return Response.json({ code: 12153, msg: 'invalid_grant' }, { status: 401 })
}

function renewed(accessToken = 'fake-renewed-access') {
  return Response.json({ code: 0, data: { accessToken, refreshToken: 'fake-renewed-refresh', expiresIn: 86_400 } })
}

function fakeJwt(sub: string) {
  return 'fake.' + btoa(JSON.stringify({ sub })).replace(/=/g, '') + '.fake'
}

function chat(env: Env, viaProvider = false) {
  const model = 'fake-model'
  const rawBody = { model, stream: false, messages: [{ role: 'user', content: '测试' }] }
  const request = new Request('https://fake-router.invalid/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rawBody),
  })
  return viaProvider
    ? handleProviderChat({ env, model, rawBody, providerId: 'buddy', request, wantsStream: false, realm: 'cn', tried: [], sessionKey: '' })
    : handleChatCompletions(request, env)
}

test('12153 必须同时具备结构化业务码和明确吊销信号', () => {
  for (const [status, text, expected] of [
    [401, '12153 invalid_grant', false],
    [401, '<html>Unauthorized</html>', false],
    [401, '{"code":10000,"msg":"refresh_token_revoked"}', false],
    [500, '{"code":12153,"msg":"context deadline exceeded"}', false],
    [401, '{"code":12153,"msg":"refresh_unsure: 401"}', false],
    [401, '{"code":12153,"msg":"refresh token revoked: false"}', false],
    [401, '{"code":12153,"msg":"refresh_unsure: invalid_grant"}', false],
    [401, '{"code":12153,"msg":"refresh_token_revoked"}', true],
    [200, 'data: {"code":"12153","msg":"invalid_grant"}', true],
  ] as const) {
    const { code, msg } = classify(status, text)
    assert.equal(isConfirmedBuddyRevocation(code, msg), expected, text)
  }
})

test('连续吊销按不同 UID 计数，5 分钟窗外不触发，迟到成功不提前解除，120 秒自动恢复', async (t) => {
  const { pool, seed } = fixture(t)
  await seed(UID, NOW)
  const [a, b, c] = UID
  assert.equal(await pool.noteBuddyRevocation(a, NOW), 0)
  assert.equal(await pool.noteBuddyRevocation(a, NOW + 100), 0)
  assert.equal(await pool.noteBuddyRevocation(b, NOW + 300_101), 0)
  assert.equal((await pool.buddyGuardStatus(NOW + 300_101)).recentUids, 1)
  await pool.noteSuccess(c, NOW + 301_000, undefined, undefined, undefined, true, NOW + 300_500)
  assert.equal((await pool.buddyGuardStatus(NOW + 301_000)).recentUids, 1)
  const start = NOW + 540_000
  const until = start + 120_000
  assert.equal(await pool.noteBuddyRevocation(a, start), until)
  await pool.noteSuccess(c, start + 5_000, undefined, undefined, undefined, true, start - 1)
  await pool.noteBuddyRefreshSuccess(c, start + 6_000, undefined, start + 5_000)
  assert.equal(await pool.noteBuddyRevocation(c, start + 7_000), until)
  const pick = { realm: 'cn', provider: 'buddy', model: 'fake-model', exclude: [], preferred: c, pinned: c }
  assert.equal(await pool.pick({ ...pick, now: until - 1 }), undefined)
  assert.equal((await pool.reserveBuddyChat(c, until - 1))?.rateLimited, false)
  assert.equal(await pool.buddyPausedUntil(until), 0)
  assert.equal((await pool.pick({ ...pick, now: until }))?.uid, c)
  assert.equal((await pool.buddyGuardStatus(until)).recentUids, 0)
})

test('按出口记账时，后台请求仅清自己的旧命中，失效凭据和待重登账号不能自愈', async (t) => {
  const { env, pool, seed } = fixture(t)
  env.BUDDY_CN_EGRESS_ID = 'fake-egress'
  await seed(UID, NOW)
  const [a, b, c] = UID
  const cred = fakeCred(a, NOW)
  const version = await pool.buddyCredentialVersion(a, cred.accessToken, cred.refreshToken)
  await pool.noteBuddyRevocation(a, NOW)
  for (const start of [undefined, NOW, NOW - 1, NOW + 10, NaN]) {
    await pool.noteBuddyRefreshSuccess(a, NOW + 2, version, start)
    assert.equal((await pool.buddyGuardStatus(NOW + 2)).recentUids, 1)
  }
  await pool.noteBuddyRefreshSuccess(a, NOW + 3, 'fake-stale-version', NOW + 1)
  assert.equal((await pool.buddyGuardStatus(NOW + 3)).recentUids, 1)
  await pool.noteBuddyRefreshSuccess(a, NOW + 4, version, NOW + 1)
  assert.equal((await pool.buddyGuardStatus(NOW + 4)).recentUids, 0)
  await pool.noteBuddyRevocation(a, NOW + 5, '模拟吊销', version)
  await pool.noteSuccess(b, NOW + 90_000, undefined, undefined, undefined, true, NOW + 89_000)
  await pool.noteBuddyRevocation(b, NOW + 98_000, '模拟异步吊销')
  await pool.markNeedsRelogin(c, '模拟待重登', NOW + 99_000)
  await pool.noteSuccess(c, NOW + 101_000, undefined, undefined, undefined, true, NOW + 100_000)
  assert.equal((await pool.buddyGuardStatus(NOW + 101_000)).active, true)
})

test('媒体首发和续期重试的慢响应均不能解开在途期间触发的熔断', async (t) => {
  for (const retry of [false, true]) {
    const { env, pool, seed } = fixture(t)
    await seed()
    const tasks: Promise<unknown>[] = []
    let calls = 0
    globalThis.fetch = async () => renewed()
    await executeMediaWithFailover(env, [{ providerId: 'buddy', realm: 'cn' }], async ({ uid }) => {
      if (++calls === 1 && retry) throw new UpstreamError({ kind: 'auth_error', httpStatus: 401, message: '模拟续期', detail: '' })
      for (const other of UID.filter(id => id !== uid)) await pool.noteBuddyRevocation(other)
      return 'ok'
    }, { ctx: { waitUntil(p: Promise<unknown>) { tasks.push(p) } } as ExecutionContext })
    await Promise.all(tasks)
    assert.equal(calls, retry ? 2 : 1)
    assert.equal((await pool.buddyGuardStatus()).active, true)
  }
})

test('并发触发、更新和手动解除只影响当前出口、国内版与有效账号', async (t) => {
  const { env, pool, seed, accountPoolNamespace } = fixture(t)
  await seed()
  const other = accountPoolNamespace.get('global')
  await pool.createAccount({ uid: 'other', provider: 'qoder', realm: 'cn', nickname: '' }, NOW)
  await pool.disable(UID[2], '手动停用', NOW)
  for (const uid of ['other', 'missing', UID[2]]) assert.equal(await pool.noteBuddyRevocation(uid), 0)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
  env.BUDDY_CN_EGRESS_ID = 'fake-a'
  const [first, until] = await Promise.all(UID.slice(0, 2).map((uid) => pool.noteBuddyRevocation(uid)))
  assert.equal(first, 0)
  assert.ok(until > Date.now())
  const pick = { realm: 'cn', model: 'fake-model', exclude: [], now: Date.now() }
  assert.equal((await pool.pick(pick))?.uid, 'other')
  assert.equal((await pool.pick({ ...pick, provider: 'qoder' }))?.uid, 'other')
  assert.equal(await other.buddyPausedUntil(), 0)
  env.BUDDY_CN_EGRESS_ID = 'fake-b'
  assert.equal(await pool.buddyPausedUntil(), 0)
  await pool.clearBuddyGate()
  env.BUDDY_CN_EGRESS_ID = 'fake-a'
  assert.equal(await pool.buddyPausedUntil(), until)
  await pool.clearBuddyGate()
  assert.equal(await pool.buddyPausedUntil(), 0)
  assert.ok((await pool.listAccounts('cn', Date.now())).find((a) => a.uid === UID[2])?.disabled)
})

test('SQLite 重新打开后保留首个命中、熔断、限额和登录记录，管理接口鉴权并脱敏', async (t) => {
  const dir = mkdtempSync('.build/buddy-guard-')
  const file = dir + '/fake.db'
  const first = fixture(t, file)
  await first.seed()
  const path = '/admin/buddy/guard'
  assert.equal((await api(first.env, path, undefined, 'fake-invalid')).status, 401)
  assert.equal((await api(first.env, path, { limitChat: 'false' })).status, 400)
  assert.equal((await api(first.env, path + '/clear')).status, 405)
  assert.equal((await (await api(first.env, path)).json()).limitChat, false)
  assert.equal((await (await api(first.env, path, { limitChat: true })).json()).limitChat, true)
  for (let i = 0; i < 6; i++) await first.pool.reserveBuddyChat(UID[2])
  for (let i = 0; i < 3; i++) await first.pool.beginBuddyLogin(UID[0], false)
  await first.pool.noteBuddyRevocation(UID[0])
  first.db.close()
  const second = createNodeRuntime(file)
  const until = await second.accountPoolNamespace.get('cn').noteBuddyRevocation(UID[1])
  assert.ok(until > Date.now())
  second.db.close()
  const third = createNodeRuntime(file)
  third.env.API_KEY = admin
  try {
    const pool = third.accountPoolNamespace.get('cn')
    assert.equal((await api(third.env, path + '/clear', {}, 'fake-invalid')).status, 401)
    const result = await (await api(third.env, path)).json()
    assert.equal(result.active, true)
    assert.equal(result.until, until)
    assert.equal(result.limitChat, true)
    assert.doesNotMatch(JSON.stringify(result), /fake-|[Tt]oken/)
    assert.equal((await (await api(third.env, path + '/clear', {})).json()).active, false)
    assert.equal((await pool.reserveBuddyChat(UID[2]))?.rateLimited, true)
    assert.equal((await pool.beginBuddyLogin(UID[0], false)).type, 'buddy_login_confirmation')
    assert.equal((await pool.getCredential(UID[0]) as ProviderCredential).uid, UID[0])
  } finally {
    third.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('定时续期在第二个账号明确吊销时暂停，第三个账号保留原凭据且无额外请求', async (t) => {
  const { pool, seed, env } = fixture(t)
  await seed()
  let calls = 0
  globalThis.fetch = async () => { calls++; return revoked() }
  const summary = await refreshExpiringCredentials(env, Date.now(), { urgentGapMs: 0 })
  assert.equal(calls, 2)
  assert.equal(summary.skippedBackoff, 1)
  assert.equal(summary.failed, 2)
  assert.equal(summary.executedUids.length, 2)
  const accounts = await pool.listAccounts('cn', Date.now())
  assert.equal(accounts.filter((a) => a.refreshRevoked && a.needsRelogin).length, 2)
  const remaining = accounts.find((a) => !a.needsRelogin)!
  assert.equal(await checkWarmBalanceEligibility(env, pool, remaining), undefined)
  const bound = bindBuddy(env)
  const cred = await pool.getCredential(remaining.uid) as ProviderCredential
  assert.equal(cred.accessToken, 'fake-access-' + remaining.uid)
  await assert.rejects(bound.refresh!(cred), /暂停请求/)
  await assert.rejects(bound.balance!(cred), /暂停请求/)
  await assert.rejects(bound.listModels(cred), /暂停请求/)
  assert.equal((await refreshExpiringCredentials(env, Date.now(), { urgentGapMs: 0 })).skippedBackoff, 1)
  assert.equal(calls, 2)
})

test('续期成功保留他号命中，退避、普通 401、网络故障与其他业务码均不会增加计数', async (t) => {
  const { pool, seed, env } = fixture(t)
  await seed()
  const refresh = bindBuddy(env).refresh!
  const cred = fakeCred(UID[1], Date.now())
  for (const response of [
    async () => Response.json({ code: 12153, msg: 'token not revoked', revoked: false }, { status: 401 }),
    async () => Response.json({ code: 12153, msg: 'timeout', data: { revoked: false, note: 'invalid_grant' } }, { status: 401 }),
    async () => Response.json({ code: 12153, msg: 'context deadline exceeded' }, { status: 500 }),
    async () => Response.json({ code: 10000, msg: 'invalid_grant' }, { status: 401 }),
    async () => new Response('<html>Unauthorized</html>', { status: 401 }),
    async () => { throw new Error('模拟网络超时') },
  ]) {
    globalThis.fetch = response
    await assert.rejects(refresh(cred))
    assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
  }
  await pool.noteBuddyRevocation(UID[0])
  globalThis.fetch = async () => renewed()
  await refresh(cred)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 1)
  assert.ok(await pool.noteBuddyRevocation(UID[2]) > Date.now())
})

test('续期间隔内发生熔断时重新检查并顺延，无账号受额外处罚', async (t) => {
  const { pool, env, seed } = fixture(t)
  await seed()
  let requests = 0
  globalThis.fetch = async () => { requests++; return renewed() }
  const result = await refreshExpiringCredentials(env, Date.now(), {
    urgentGapMs: 1, sleep: async () => {
      await pool.noteBuddyRevocation(UID[0])
      await pool.noteBuddyRevocation(UID[1])
    },
  })
  assert.equal(requests, 1)
  assert.deepEqual([result.refreshed, result.failed, result.skippedBackoff], [1, 0, 2])
})

test('续期 JWT 的 sub 冲突时隔离账号，不缓存、不覆盖，迟到成功不能解除', async (t) => {
  const { env, pool, seed } = fixture(t)
  const [a] = UID
  await seed([a])
  const cred = await pool.getCredential(a) as ProviderCredential
  let calls = 0
  globalThis.fetch = async () => { calls++; return renewed(fakeJwt('fake-unrelated-subject')) }
  const summary = await refreshExpiringCredentials(env, Date.now())
  assert.equal(summary.failed, 1)
  await pool.noteSuccess(a, Date.now())
  await pool.noteAuthSuccess(a)
  const [account] = await pool.listAccounts('cn', Date.now())
  assert.ok(account.refreshIdentityMismatch && account.nonRenewable && account.needsRelogin)
  assert.ok(!account.refreshRevoked)
  assert.doesNotMatch(JSON.stringify(account), /fake-unrelated-subject|fake-refresh-|fake-access-/)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
  assert.deepEqual(await pool.getCredential(a), cred)
  assert.equal((await refreshExpiringCredentials(env, Date.now())).executedUids.length, 0)
  assert.equal(calls, 1)
  await assert.rejects(bindBuddy(env).refresh!(cred), RefreshIdentityMismatchError)
  assert.equal(calls, 2)
  await pool.putCredential(a, { ...cred, accessToken: 'fake-relogin' }, Date.now())
  assert.equal((await pool.listAccounts('cn', Date.now()))[0].refreshIdentityMismatch, undefined)
})

test('续期允许相同 sub 与不透明凭据，默认无设备头，国际版不套用国内版检查', async () => {
  const orig = globalThis.fetch
  try {
    resetDeviceTokenStateForTests()
    for (const [realm, access] of [['cn', fakeJwt(UID[0])], ['cn', 'fake-opaque'], ['cn', 'fake.invalid.fake'], ['global', fakeJwt('fake-foreign')]]) {
      let headers: Headers | undefined
      globalThis.fetch = async (_, init) => { headers = new Headers(init?.headers); return renewed(access) }
      const result = await refreshCredential({ chatBase: 'https://fake.invalid', realm, uid: UID[0], enterpriseId: '',
        refreshToken: 'fake-refresh', accessToken: 'fake-access' })
      assert.equal(result.accessToken, access)
      assert.equal(headers?.has('X-Device-Token'), false)
    }
  } finally {
    globalThis.fetch = orig
  }
})

test('熔断期间任务队列保持原样，alarm 按到期时间续排，媒体、对话都不出站', async (t) => {
  const { pool, env, db, seed, taskRunnerNamespace } = fixture(t)
  await seed()
  const [a, b, c] = UID
  await pool.noteBuddyRevocation(a)
  const until = await pool.noteBuddyRevocation(b)
  const runner = taskRunnerNamespace.get(c)
  await runner.start(c, [{ code: 'checkin', action: 'checkin', delayMs: 0 }],
    { uid: c, nickname: c, realm: 'cn', accessToken: '', triggeredBy: 'cron' }, Date.now() + 10_000, 'daily')
  try {
    await runner.alarm()
    const result = await runner.status(c)
    assert.equal(result?.queue.length, 1)
    assert.deepEqual(result?.done, [])
    assert.equal(result?.finished, false)
    assert.equal(db.prepare('SELECT scheduled_time FROM system_alarms').get()?.scheduled_time, until)
    assert.deepEqual(await selectMediaCandidates(pool, 'cn', 'buddy'), [])
    for (const viaProvider of [false, true]) {
      const result = await chat(env, viaProvider)
      assert.equal(result.response.status, 503)
      assert.ok(Number(result.response.headers.get('retry-after')) > 0)
      assert.equal((await result.response.json()).error.code, 'session_dead_circuit_open')
    }
  } finally {
    await runner.cancel(c)
  }
})

for (const flow of ['主路径 HTTP', '供应商路径 HTTP', '主路径 SSE', '供应商路径 SSE']) {
  test(flow + ' 连续确认吊销只触及两个账号，不向第三个账号派发', async (t) => {
    const { env, pool, seed } = fixture(t)
    await seed()
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      if (flow.endsWith('HTTP')) return revoked()
      return new Response('data: {"error":{"code":12153,"message":"invalid_grant"}}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    const result = await chat(env, flow.startsWith('供应商'))
    assert.equal(calls, 2)
    assert.equal(result.response.status, 503)
    assert.ok(Number(result.response.headers.get('retry-after')) > 0)
    assert.equal((await result.response.json()).error.type, 'session_dead_circuit_open')
    assert.ok((await pool.buddyGuardStatus()).active)
    const accounts = await pool.listAccounts('cn', Date.now())
    assert.equal(accounts.filter((a) => a.needsRelogin && a.refreshRevoked).length, 2)
    assert.equal(accounts.filter((a) => !a.needsRelogin && !a.disabled).length, 1)
  })
}

test('每账号 6 次对话滑窗默认关闭，开启后并发不超发，整 60 秒恢复', async (t) => {
  const { pool, seed } = fixture(t)
  await seed()
  assert.equal((await pool.buddyGuardStatus()).limitChat, false)
  const [a, b] = UID
  for (let n = 0; n < 7; n++) assert.equal(await pool.reserveBuddyChat(a, NOW), undefined)
  await pool.setBuddyChatLimit(true)
  const attempts = await Promise.all(Array.from({ length: 10 }, () => pool.reserveBuddyChat(a, NOW)))
  assert.equal(attempts.filter((a) => a === undefined).length, 6)
  assert.equal(await pool.reserveBuddyChat(b, NOW + 100), undefined)
  assert.deepEqual(await pool.reserveBuddyChat(a, NOW + 59_999), { until: NOW + 60_000, rateLimited: true })
  assert.equal(await pool.reserveBuddyChat(a, NOW + 60_000), undefined)
  await pool.setBuddyChatLimit(false)
  assert.equal(await pool.reserveBuddyChat(a, NOW + 60_001), undefined)
})

test('已超限时两条网关路径均直接返回 429 与 Retry-After，不自动换号', async (t) => {
  const { pool, env, seed } = fixture(t)
  await seed()
  await pool.setBuddyChatLimit(true)
  for (const uid of UID) {
    for (let i = 0; i < 6; i++) await pool.reserveBuddyChat(uid)
  }
  for (const viaProvider of [false, true]) {
    const result = await chat(env, viaProvider)
    assert.equal(result.response.status, 429)
    assert.equal(result.stopDispatch, true)
    assert.ok(Number(result.response.headers.get('retry-after')) > 0)
    assert.equal((await result.response.json()).error.type, 'buddy_chat_limit')
  }
})

test('同号鉴权失败重试亦需名额，续期成功也不能超发第七次', async (t) => {
  const { pool, seed, env } = fixture(t)
  const [uid] = UID
  await seed([uid])
  await pool.setBuddyChatLimit(true)
  for (let i = 0; i < 5; i++) await pool.reserveBuddyChat(uid)
  let calls = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('/token/refresh')) return renewed()
    calls++
    return Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
  }
  const result = await chat(env)
  assert.equal(result.response.status, 429)
  assert.equal(calls, 1)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
})

test('登录滑窗在第 4 次要求确认，按 30 分钟精确滑动，其他指定账号不受影响', async (t) => {
  const { pool } = fixture(t)
  const [a, b] = UID
  for (let i = 0; i < 3; i++) {
    assert.ok('id' in await pool.beginBuddyLogin(a, false, NOW + i * 60_000))
  }
  const boundary = NOW + 30 * 60_000
  const blocked = await pool.beginBuddyLogin(a, false, boundary - 1)
  assert.ok('type' in blocked)
  assert.equal(blocked.type, 'buddy_login_confirmation')
  assert.match(blocked.message, /30 分钟.*第 4 次.*11140/)
  assert.equal(blocked.retryAt, boundary)
  assert.ok('id' in await pool.beginBuddyLogin(b, false, boundary - 1))
  assert.ok('id' in await pool.beginBuddyLogin(a, false, boundary))
  assert.equal((await pool.beginBuddyLogin(a, false, boundary + 1)).type, 'buddy_login_confirmation')
  assert.ok('id' in await pool.beginBuddyLogin(a, true, boundary + 1))
})

test('全池 60 秒内最多 4 次发起，并发与显式确认都受硬上限约束', async (t) => {
  const { pool } = fixture(t)
  const results = await Promise.all(Array.from({ length: 10 }, (_, n) => pool.beginBuddyLogin('fake-' + n, false, NOW)))
  assert.equal(results.filter((a) => 'id' in a).length, 4)
  assert.equal(results.filter((a) => 'type' in a && a.type === 'buddy_login_busy').length, 6)
  assert.equal((await pool.beginBuddyLogin(undefined, true, NOW + 59_999)).type, 'buddy_login_busy')
  assert.ok('id' in await pool.beginBuddyLogin(undefined, false, NOW + 60_000))
})

const LOGIN = '/admin/login'
const PROVIDERS = '/admin/providers/login'
function fakeLoginStart(state: string) {
  return Response.json({ code: 0, data: { state, authUrl: 'https://fake-login.invalid/auth' } })
}

test('两套登录入口共享频控，必须传布尔 force，客户端自填 realm 无法绕开，国际版独立', async (t) => {
  const { env } = fixture(t)
  let calls = 0
  globalThis.fetch = async () => fakeLoginStart('fake-state-' + (++calls))
  const body = { provider: 'buddy', uid: UID[0], realm: 'global' }
  for (const bad of ['', ':', 'uid/other', 'x'.repeat(129), 10]) {
    assert.equal((await api(env, LOGIN + '/start', { ...body, uid: bad })).status, 400)
  }
  for (const path of [LOGIN, PROVIDERS, LOGIN]) {
    const res = await api(env, path + '/start', body)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).realm, 'cn')
  }
  for (const extra of [{ force: 'true' }, { uid: undefined }]) {
    const res = await api(env, PROVIDERS + '/start', { ...body, ...extra })
    assert.equal(res.status, 429)
    assert.ok(Number(res.headers.get('retry-after')) > 0)
    const error = (await res.json()).error
    assert.equal(error.type, 'buddy_login_confirmation')
    assert.match(error.message, /第 4 次.*11140/)
  }
  assert.equal(calls, 3)
  assert.equal((await api(env, LOGIN + '/start', { ...body, force: true })).status, 200)
  const blocked = await api(env, PROVIDERS + '/start', { ...body, uid: UID[1] })
  assert.equal(blocked.status, 429)
  assert.equal((await blocked.json()).error.type, 'buddy_login_busy')
  const intl = await api(env, LOGIN + '/start', { provider: 'workbuddy', realm: 'cn' })
  assert.equal((await intl.json()).realm, 'global')
  assert.equal(calls, 5)
})

test('同一设备码的跨入口并发轮询只查一次，完成后只读短期回执，响应无凭据', async (t) => {
  const { env, pool } = fixture(t)
  const entered = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Response>()
  const state = 'fake-state-once'
  let tokenCalls = 0
  const sentDeviceHeaders: boolean[] = []
  globalThis.fetch = async (url, init) => {
    sentDeviceHeaders.push(new Headers(init?.headers).has('X-Device-Token'))
    const path = new URL(String(url)).pathname
    if (path.endsWith('/state')) return fakeLoginStart(state)
    if (path.endsWith('/token')) {
      tokenCalls++
      entered.resolve()
      return pending.promise
    }
    if (path.endsWith('/account')) return Response.json({ code: 0, data: { uid: UID[0], nickname: '模拟账号' } })
    return Response.json({ code: 0, data: { Response: { Data: { Accounts: [] } } } })
  }
  assert.equal((await api(env, LOGIN + '/start', {})).status, 200)
  const saved = await pool.getLoginSession(state, Date.now()) as { attemptId: string }
  const poll = '/poll?state=' + state
  const first = api(env, LOGIN + poll)
  await entered.promise
  try {
    const concurrent = await api(env, PROVIDERS + poll)
    assert.equal((await concurrent.json()).done, false)
    assert.equal(tokenCalls, 1)
  } finally {
    pending.resolve(renewed())
  }
  const completed = await first
  const result = await completed.json()
  assert.equal(result.done, true)
  assert.equal(result.uid, UID[0])
  assert.doesNotMatch(JSON.stringify(result), /fake-renewed|accessToken|refreshToken/)
  assert.deepEqual(await (await api(env, LOGIN + poll)).json(), {
    done: true, encrypted: true, uid: UID[0], provider: 'buddy', realm: 'cn',
  })
  assert.equal(tokenCalls, 1)
  assert.equal(await pool.getLoginSession(state, Date.now() + 120_000), undefined)
  assert.equal(await pool.claimBuddyPoll(state, saved.attemptId), 'expired')
  assert.equal((await pool.getCredential(UID[0]) as ProviderCredential).accessToken, 'fake-renewed-access')
  assert.ok(!sentDeviceHeaders.some(Boolean))
})

test('待授权轮询释放租约，实际 UID 不符时即使 force 也不落库', async (t) => {
  const { env, pool } = fixture(t)
  let tokenCalls = 0
  const state = 'fake-state-mismatch'
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/state')) return fakeLoginStart(state)
    if (path.endsWith('/token')) return ++tokenCalls === 1 ? Response.json({ code: 1 }) : renewed()
    return Response.json({ code: 0, data: { uid: UID[1] } })
  }
  await api(env, PROVIDERS + '/start', { provider: 'buddy', uid: UID[0], force: true })
  const url = LOGIN + '/poll?state=' + state
  assert.equal((await (await api(env, url)).json()).done, false)
  const denied = await api(env, url)
  assert.equal(denied.status, 409)
  assert.match((await denied.json()).error.message, /账号不一致/)
  assert.equal((await api(env, url)).status, 404)
  assert.equal(tokenCalls, 2)
  assert.deepEqual(await pool.listAccounts('cn', Date.now()), [])
})

test('先发起的未知 UID 登录在授权完成时复核，失效租约不能覆盖新轮询', async (t) => {
  const { pool } = fixture(t)
  const start = await pool.beginBuddyLogin(undefined, false, NOW)
  assert.ok('id' in start)
  const id = start.id
  const state = 'fake-state-lease'
  await pool.saveLoginSession(state, { kind: 'buddy', provider: 'buddy', realm: 'cn', attemptId: id }, NOW + 300_000)
  const original = await pool.claimBuddyPoll(state, id, NOW)
  assert.ok(typeof original === 'object')
  assert.equal(await pool.claimBuddyPoll(state, id, NOW + 59_999), 'busy')
  const current = await pool.claimBuddyPoll(state, id, NOW + 60_000)
  assert.ok(typeof current === 'object')
  await pool.releaseBuddyPoll(id, original.lease, NOW + 60_001)
  assert.equal((await pool.commitBuddyLogin(state, id, original.lease, fakeCred(UID[0], NOW), NOW + 60_001))?.type, 'buddy_login_expired')
  for (let i = 0; i < 3; i++) assert.ok('id' in await pool.beginBuddyLogin(UID[0], false, NOW + 60_001))
  const warning = await pool.commitBuddyLogin(state, id, current.lease, fakeCred(UID[0], NOW), NOW + 60_002)
  assert.equal(warning?.type, 'buddy_login_confirmation')
  assert.equal(await pool.claimBuddyPoll(state, id, NOW + 300_000), 'expired')
})

test('原管理接口严格校验输入，账号记录查询鉴权并脱敏，不返回外部凭据', async (t) => {
  const { env } = fixture(t)
  env.DEVICE_TOKEN_MAX_AGE_SECONDS = '300'
  const path = '/admin/accounts/fake-cn-a/device-token'
  assert.equal((await api(env, path, undefined, 'fake-invalid')).status, 401)
  for (const bad of ['%2F', 'a:b', 'a%0A', 'a'.repeat(129)]) {
    assert.equal((await api(env, '/admin/accounts/' + bad + '/device-token')).status, 400)
  }
  for (const target of [path, '/admin/device-token']) {
    for (const ttl_seconds of [true, null, '', '0.5', -1, 86401]) {
      assert.equal((await api(env, target, { token: 'fake', ttl_seconds }, admin, 'PUT')).status, 400)
    }
    assert.equal((await api(env, target, { token: 'fake\n' }, admin, 'PUT')).status, 400)
  }
  const saved = await api(env, path, { token: 'v3:fake-private-content', ttl_seconds: 0 }, admin, 'PUT')
  assert.equal(saved.status, 200)
  assert.doesNotMatch(await saved.text(), /fake-private/)
  const { status } = await (await api(env, path)).json()
  assert.equal(status.maxAgeSeconds, 300)
  assert.equal(status.expiresAt - status.updatedAt, 300_000)
  assert.equal(status.tokenPrefix, 'v3:')
  assert.doesNotMatch(JSON.stringify(status), /fake-private/)
  assert.equal((await (await api(env, path.replace('-a/', '-b/'))).json()).status.ready, false)
  assert.equal((await api(env, path, undefined, admin, 'DELETE')).status, 200)
  assert.equal((await (await api(env, path)).json()).status.ready, false)
})

test('同一账号已占用的登录名额不被后发的确认授权挤掉', async (t) => {
  const { pool } = fixture(t)
  const state = 'fake-prior-state'
  const first = await pool.beginBuddyLogin(UID[0], false, NOW)
  assert.ok('id' in first)
  await pool.saveLoginSession(state, { kind: 'buddy', provider: 'buddy', realm: 'cn', attemptId: first.id }, NOW + 300_000)
  for (const force of [false, false, true]) {
    assert.ok('id' in await pool.beginBuddyLogin(UID[0], force, NOW + 1))
  }
  const claim = await pool.claimBuddyPoll(state, first.id, NOW + 2)
  assert.ok(typeof claim === 'object')
  assert.deepEqual(await pool.commitBuddyLogin(state, first.id, claim.lease, fakeCred(UID[0], NOW), NOW + 3),
    { committed: true, uid: UID[0] })
})

test('续期后重试返回明确吊销时不记瞬时退避，兼容 401 和 502 包裹信封', async (t) => {
  const { pool, env, seed } = fixture(t)
  await seed()
  for (const [i, uid] of UID.entries()) {
    const viaProvider = i !== 0
    const status = i === 2 ? 502 : 401
    let requests = 0
    globalThis.fetch = async (url) => {
      if (String(url).includes('/token/refresh')) return renewed()
      requests++
      return requests === 1
        ? Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
        : Response.json({ code: 12153, msg: 'refresh token revoked' }, { status })
    }
    if (i === 2) {
      // 前两个明确吊销之间的中间续期成功不能重置窗口。解除后再单独验证 502 信封。
      assert.equal((await pool.buddyGuardStatus()).active, true)
      assert.equal((await chat(env, viaProvider)).response.status, 503)
      assert.equal(requests, 0)
      await pool.clearBuddyGate()
    }
    assert.ok((await pool.setPin(uid, 'only', 'buddy')).ok)
    await chat(env, viaProvider)
    assert.equal(requests, 2)
    const account = (await pool.listAccounts('cn', Date.now())).find((a) => a.uid === uid)!
    assert.equal(account.refreshRevoked, true)
    assert.equal(account.refreshBackoffUntil, undefined)
  }
})

test('发起登录失败不把上游响应中的授权材料暴露给面板', async (t) => {
  const { env } = fixture(t)
  for (const code of [0, 500]) {
    globalThis.fetch = async () => Response.json({ code, data: { state: 'fake-private-state', token: 'fake-private-data' } })
    const response = await api(env, LOGIN + '/start', {})
    assert.equal(response.status, 502)
    assert.doesNotMatch(await response.text(), /fake-private/)
  }
})

test('v2.4.3 与会话保护共用熔断窗口、计时及解除操作，按出口隔离', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  const now = Date.now()
  env.BUDDY_CN_EGRESS_ID = 'fake-egress-a'
  const gate = '/admin/session-dead-circuit'
  const guard = '/admin/buddy/guard'
  await pool.noteSessionDeadRevoked('buddy', UID[0], now)
  assert.equal((await (await api(env, guard)).json()).recentUids, 1)
  const until = await pool.noteBuddyRevocation(UID[1], now + 1)
  const upstream = await (await api(env, gate + '/status')).json()
  assert.equal(upstream.active, true)
  assert.equal(upstream.until, until)
  env.BUDDY_CN_EGRESS_ID = 'fake-egress-b'
  assert.equal((await (await api(env, guard)).json()).active, false)
  await api(env, gate + '/clear', { provider: 'buddy' })
  env.BUDDY_CN_EGRESS_ID = 'fake-egress-a'
  assert.equal((await pool.buddyGuardStatus()).until, until)
  await api(env, gate + '/clear', { provider: 'buddy' })
  assert.equal((await pool.buddyGuardStatus()).active, false)
  await pool.noteBuddyRevocation(UID[0])
  await pool.noteSessionDeadRevoked('buddy', UID[1], Date.now())
  await api(env, guard + '/clear', {})
  assert.equal((await (await api(env, gate + '/status')).json()).active, false)
})

test('续期的非 12153 吊销与文本 401 不向 v2.4.3 池级门记账', async (t) => {
  const { env, seed, pool } = fixture(t)
  await seed()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return calls === 3 ? new Response('12153 invalid_grant', { status: 401 })
      : Response.json({ code: 10000, msg: 'invalid_grant' }, { status: 401 })
  }
  const summary = await refreshExpiringCredentials(env, Date.now(), { urgentGapMs: 0 })
  assert.equal(summary.failed, 3)
  assert.equal(calls, 3)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  assert.equal(await pool.buddyPausedUntil(), 0)
})

test('原管理入口严格执行 65536 和 128 KiB 边界，拒收错误时不覆盖原状态', async (t) => {
  const { env } = fixture(t)
  for (const path of ['/admin/device-token', '/admin/accounts/fake-cn-a/device-token']) {
    const token = 'v3:fake-' + 'F'.repeat(65_536 - 8)
    const body = { token, ttlSeconds: 30, platform: 'windows', padding: '' }
    body.padding = 'F'.repeat(131_072 - JSON.stringify(body).length)
    const res = await api(env, path, body, admin, 'PUT')
    assert.equal(res.status, 200)
    const saved = (await res.json()).status
    assert.equal(saved.tokenLen, 65_536)
    assert.equal(saved.expiresAt - saved.updatedAt, 30_000)
    assert.equal(saved.platform, 'windows')
    assert.doesNotMatch(JSON.stringify(saved), /fake-|FFF/)
    assert.equal((await api(env, path, { token: token + 'F' }, admin, 'PUT')).status, 400)
    assert.equal((await api(env, path, { ...body, padding: body.padding + 'F' }, admin, 'PUT')).status, 413)
    for (const ttls of [{ ttlSeconds: null }, { ttlSeconds: false }, { ttl_seconds: 30, ttlSeconds: 0 }]) {
      assert.equal((await api(env, path, { token: 'fake-new', ...ttls }, admin, 'PUT')).status, 400)
    }
    assert.equal((await (await api(env, path)).json()).status.tokenLen, 65_536)
  }
})

test('外部管理路径的查询和清除共用管理员鉴权、账号隔离及脱敏输出', async (t) => {
  const { env } = fixture(t)
  for (const [main, panel, settings] of [
    ['/admin/device-token', '/panel/api/device_token', '/settings/device-token'],
    ['/admin/accounts/fake-cn-a/device-token', '/panel/api/accounts/fake-cn-a/device_token', '/settings/device-token/accounts/fake-cn-a'],
  ]) {
    for (const path of [panel, settings]) {
      const token = 'v3:fake-private-content'
      const res = await worker.fetch(new Request('https://fake-router.invalid' + main, {
        method: 'PUT',
        headers: { authorization: 'Bearer ' + admin, 'X-Device-Platform': 'macos' },
        body: JSON.stringify({ token, ttl_seconds: 60 }),
      }), env, {} as never)
      assert.equal(res.status, 200)
      assert.equal((await api(env, path, undefined, 'fake-invalid')).status, 401)
      assert.equal((await api(env, path, undefined, 'fake-invalid', 'DELETE')).status, 401)
      const query = await api(env, path)
      assert.equal(query.status, 200)
      assert.equal(query.headers.get('cache-control'), 'no-store')
      const status = await query.json()
      assert.equal(status.ready, true)
      assert.equal(status.platform, 'macos')
      assert.equal(status.token_prefix, 'v3:')
      assert.equal(path === panel ? status.token_len : status.length, token.length)
      assert.doesNotMatch(JSON.stringify(status), /fake-private/)
      if (path.includes('fake-cn-a')) {
        const second = await api(env, path.replace('fake-cn-a', 'fake-cn-b'))
        assert.equal((await second.json()).ready, false)
        for (const uid of ['%2F', 'a:b', '%ff', 'a'.repeat(129)]) {
          assert.equal((await api(env, path.replace('fake-cn-a', uid))).status, 400)
        }
      }
      assert.equal((await api(env, path, undefined, admin, 'DELETE')).status, 200)
      assert.equal((await (await api(env, main)).json()).status.ready, false)
    }
  }
  const saved = await api(env, '/admin/device-token', { token: 'fake-token', platform: 'fake-secret' }, admin, 'PUT')
  assert.doesNotMatch(await saved.text(), /fake-/)
})

test('Node 启用 gzip 时面板状态接口不会命中上一轮静态缓存', async () => {
  resetDeviceTokenStateForTests()
  const { server, runtime } = startServer({ port: 0, host: '127.0.0.1', databasePath: ':memory:', autoCron: false })
  runtime.env.API_KEY = admin
  runtime.env.DEVICE_TOKEN = ''
  try {
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve))
    const { port } = server.address() as { port: number }
    const query = async () => fetch('http://127.0.0.1:' + port + '/panel/api/device_token', {
      headers: { authorization: 'Bearer ' + admin, 'accept-encoding': 'gzip' },
    })
    const before = await query()
    assert.equal(before.headers.get('content-encoding'), null)
    assert.equal((await before.json()).ready, false)
    await api(runtime.env, '/admin/device-token', { token: 'fake-private' }, admin, 'PUT')
    assert.equal((await (await query()).json()).ready, true)
    await api(runtime.env, '/admin/device-token', undefined, admin, 'DELETE')
    assert.equal((await (await query()).json()).ready, false)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    runtime.db.close()
    resetDeviceTokenStateForTests()
  }
})

test('保守模式每轮只执行最久未保活的一号，紧急续期照常，关闭后沿用原有错峰', async (t) => {
  const { env, pool, seed } = fixture(t)
  const now = Date.now()
  const keepalive = [...UID]
  await seed([...keepalive, 'fake-urgent'], now)
  for (const [index, uid] of keepalive.entries()) {
    await pool.putCredential(uid, { ...fakeCred(uid, now), expiresAt: 0 }, now - (30 - index) * 3_600_000)
  }
  globalThis.fetch = async () => renewed()
  await pool.setBuddyChatLimit(true)
  const waits: number[] = []
  const options = {
    keepaliveStaggerRangeMs: [1000, 3000] as const, siteTurnGapMs: 0, random: () => 0.5,
    sleep: async (ms: number) => { waits.push(ms) },
  }
  const first = await refreshExpiringCredentials(env, now, options)
  assert.deepEqual(first.executedUids, ['fake-urgent', UID[0]])
  assert.equal(first.deferred, 2)
  assert.deepEqual(waits, [2000])
  await pool.setBuddyChatLimit(false)
  const second = await refreshExpiringCredentials(env, now, options)
  assert.deepEqual(second.executedUids, UID.slice(1))
  assert.equal(second.deferred, 0)
  assert.deepEqual(waits, [2000, 2000])
})

test('保守模式每轮仅预热一个国内账号，关闭后恢复原有上限', async (t) => {
  const { env, pool, seed } = fixture(t)
  const now = Date.now()
  await seed(UID, now)
  await pool.setBuddyChatLimit(true)
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    const Accounts = [{
      CycleCapacityRemain: 300, CapacityRemain: 500, Status: 0, DeductionEndTime: '2099-12-31T23:59:59Z',
    }]
    return Response.json({ code: 0, data: { Response: { Data: { Accounts } } } })
  }
  const options = { gapMs: 0, now: () => now }
  assert.deepEqual(await runWarmBalanceSweep(env, options), { refreshed: 1, failed: 0, skipped: 2, aborted: false })
  assert.equal(calls, 1)
  await pool.setBuddyChatLimit(false)
  assert.deepEqual(await runWarmBalanceSweep(env, options), { refreshed: 2, failed: 0, skipped: 1, aborted: false })
  assert.equal(calls, 3)
})

test('定时计划启动名额并发互斥，未获名额时保留完整队列，到期可再取', async (t) => {
  const { pool, seed, db, taskRunnerNamespace, accountPoolNamespace } = fixture(t)
  await seed()
  const uid = UID[0]
  const now = Date.now()
  assert.equal(await pool.reserveBuddyTaskStart(now), 0)
  await pool.setBuddyChatLimit(true)
  const until = now + 60_000
  const times = await Promise.all(UID.map(() => pool.reserveBuddyTaskStart(now)))
  assert.deepEqual(times.sort((a, b) => a - b), [0, until, until])
  assert.equal(await accountPoolNamespace.get('global').reserveBuddyTaskStart(now), 0)
  const runner = taskRunnerNamespace.get(uid)
  await runner.start(uid, [{ code: 'checkin', action: 'checkin', delayMs: 0 }],
    { uid, nickname: uid, realm: 'cn', accessToken: '', triggeredBy: 'cron' }, now + 10_000, 'daily')
  try {
    await runner.alarm()
    const result = await runner.status(uid)
    assert.equal(result?.queue.length, 1)
    assert.deepEqual(result?.done, [])
    assert.equal(db.prepare('SELECT scheduled_time FROM system_alarms').get()?.scheduled_time, until)
    assert.equal(await pool.reserveBuddyTaskStart(until - 1), until)
    assert.equal(await pool.reserveBuddyTaskStart(until), 0)
    await pool.setBuddyChatLimit(false)
    assert.equal(await pool.reserveBuddyTaskStart(until), 0)
  } finally {
    await runner.cancel(uid)
  }
})

test('媒体续期沿用同一熔断窗，普通授权失效不计入多号吊销', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ code: 10000, msg: 'invalid_grant' }, { status: 401 })
  }
  await assert.rejects(executeMediaWithFailover(env, [{ providerId: 'buddy', realm: 'cn' }], async () => {
    throw new UpstreamError({ kind: 'auth_error', httpStatus: 401, message: '假凭据已过期', detail: 'fake' })
  }, { maxAttemptsPerRealm: 3 }))
  assert.equal(calls, 3)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
  assert.equal(await pool.buddyPausedUntil(), 0)
})

test('内层重试逐次占用 6 RPM 名额，HTTP 和 SSE 均在超额时返回 429', async (t) => {
  for (const [mode, used] of [['HTTP', 5], ['SSE', 4]] as const) {
    const { env, pool, seed } = fixture(t)
    await seed([UID[0]])
    await pool.setBuddyChatLimit(true)
    for (let i = 0; i < used; i++) await pool.reserveBuddyChat(UID[0])
    let calls = 0
    globalThis.fetch = async () => {
      calls++
      return mode === 'HTTP'
        ? Response.json({ code: '11-128', msg: 'unapproved channel' }, { status: 400 })
        : new Response('data: {"error":{"code":11128,"message":"unapproved channel"}}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
    }
    const result = await chat(env)
    assert.equal(calls, 6 - used, mode)
    assert.equal(result.response.status, 429)
    assert.ok(Number(result.response.headers.get('retry-after')) > 0)
    assert.equal(result.stopDispatch, true)
    assert.equal((await result.response.json()).error.type, 'buddy_chat_limit')
  }
})

test('内层重试前复核熔断，暂停时停止派发并返回 503', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    await pool.noteBuddyRevocation(UID[0])
    await pool.noteBuddyRevocation(UID[1])
    return Response.json({ code: '11-128', msg: 'unapproved channel' }, { status: 400 })
  }
  const { response } = await chat(env)
  assert.equal(calls, 1)
  assert.equal(response.status, 503)
  assert.ok(Number(response.headers.get('retry-after')) > 0)
  assert.equal((await response.json()).error.type, 'session_dead_circuit_open')
})

test('两服续期识别肯定式吊销，否定式与未确认诊断仍退避', async (t) => {
  fixture(t)
  for (const realm of ['cn', 'global']) {
    for (const [msg, terminal] of [
      ['Session has been revoked, please login again', true],
      ['Refresh token was revoked', true],
      ['Refresh token has not been revoked', false],
      ['Session is not revoked', false],
      ['Refresh token revoked: false', false],
      ['revoked:false', false],
      ['refresh_unsure: invalid_grant', false],
      ['context deadline exceeded', false],
    ] as const) {
      globalThis.fetch = async () => Response.json({ code: 12153, msg }, { status: 401 })
      await assert.rejects(refreshCredential({
        ...fakeCred(UID[0], NOW), realm, chatBase: 'https://fake-upstream.invalid', enterpriseId: '',
      }), (err: unknown) => {
        assert.ok(err instanceof UpstreamError)
        assert.match(err.message, terminal ? /^refresh_revoked:/ : /^refresh_unsure:/, msg)
        assert.equal(isConfirmedBuddyRevocation(err.code, err), terminal)
        assert.equal(isConfirmedBuddyRevocation(10000, err), false)
        return true
      })
    }
  }
})

test('旧管理接口仅对归属明确的国内账号兼容 workbuddy: 前缀', async (t) => {
  const { env, seed, pool, accountPoolNamespace } = fixture(t)
  const uid = UID[0]
  const prefixed = 'workbuddy:' + uid
  const path = '/admin/accounts/' + prefixed + '/device-token'
  const encoded = path.replace(':', '%3A')
  const bare = path.replace('workbuddy:', '')
  const put = () => api(env, path, { token: 'fake-private-history' }, admin, 'PUT')
  assert.equal((await put()).status, 400)
  await seed([uid])
  assert.equal((await put()).status, 200)
  for (const target of [path, encoded, bare]) {
    const status = (await (await api(env, target)).json()).status
    assert.equal(status.ready, true)
    assert.doesNotMatch(JSON.stringify(status), /fake-private/)
  }
  assert.equal((await api(env, encoded, undefined, admin, 'DELETE')).status, 200)
  assert.equal((await (await api(env, bare)).json()).status.ready, false)
  assert.equal((await api(env, path + '?realm=global')).status, 400)
  assert.equal((await api(env, LOGIN + '/start', { uid: prefixed })).status, 400)
  assert.equal((await api(env, '/panel/api/accounts/' + prefixed + '/device_token')).status, 400)
  await pool.createAccount({ uid: 'fake-other', provider: 'qoder', realm: 'cn', nickname: '' }, NOW)
  assert.equal((await api(env, path.replace(uid, 'fake-other'))).status, 400)
  await accountPoolNamespace.get('global').createAccount({ uid: prefixed, provider: 'workbuddy', realm: 'global', nickname: '' }, NOW)
  assert.equal((await put()).status, 400)
})

test('登录提交后余额仍在途，跨入口超过租约也只轮询、写库和查余额各一次', async (t) => {
  const { env, pool, db } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const state = 'fake-completed-state'
  const entered = Promise.withResolvers<void>()
  const balance = Promise.withResolvers<Response>()
  const calls = { token: 0, balance: 0 }
  db.exec(`CREATE TABLE login_writes (n INTEGER);
    CREATE TRIGGER count_login_insert AFTER INSERT ON credentials BEGIN INSERT INTO login_writes VALUES(1); END;
    CREATE TRIGGER count_login_update AFTER UPDATE ON credentials BEGIN INSERT INTO login_writes VALUES(1); END;`)
  globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname
    if (path.endsWith('/state')) return fakeLoginStart(state)
    if (path.endsWith('/token')) { calls.token++; return renewed() }
    if (path.endsWith('/account')) return Response.json({ code: 0, data: { uid: UID[0], nickname: '模拟账号' } })
    calls.balance++
    entered.resolve()
    return balance.promise
  }
  assert.equal((await api(env, LOGIN + '/start', {})).status, 200)
  const poll = '/poll?state=' + state
  const first = api(env, LOGIN + poll)
  await entered.promise
  try {
    now += 60_001
    const saved = await pool.getLoginSession(state, now)
    assert.deepEqual(saved, { kind: 'buddy', realm: 'cn', provider: 'buddy', completedUid: UID[0] })
    const repeated = await api(env, PROVIDERS + poll)
    assert.deepEqual(await repeated.json(), { done: true, encrypted: true, uid: UID[0], provider: 'buddy', realm: 'cn' })
    assert.deepEqual(calls, { token: 1, balance: 1 })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_writes').get()?.n, 1)
  } finally {
    balance.resolve(Response.json({ code: 0, data: { Response: { Data: { Accounts: [] } } } }))
  }
  assert.equal((await first).status, 200)
  assert.deepEqual(calls, { token: 1, balance: 1 })
})

test('登录提交事务失败时凭据、账号和租约一起回滚，重试成功后拒绝重复写入', async (t) => {
  const { pool, db } = fixture(t)
  const state = 'fake-transaction-state'
  const uid = UID[0]
  const attempt = await pool.beginBuddyLogin(uid, false, NOW)
  assert.ok('id' in attempt)
  const session = { kind: 'buddy', provider: 'buddy', realm: 'cn', attemptId: attempt.id }
  await pool.saveLoginSession(state, session, NOW + 300_000)
  const claim = await pool.claimBuddyPoll(state, attempt.id, NOW)
  assert.ok(typeof claim === 'object')
  const commit = (accessToken: string) => pool.commitBuddyLogin(state, attempt.id, claim.lease, {
    ...fakeCred(uid, NOW), accessToken,
  }, NOW + 1)
  db.exec(`CREATE TRIGGER fail_login BEFORE UPDATE ON login_sessions BEGIN SELECT RAISE(ABORT, 'fake-write-failure'); END;`)
  await assert.rejects(commit('fake-failed'), /fake-write-failure/)
  assert.equal(await pool.getCredential(uid), undefined)
  assert.equal(await pool.getAccount(uid), undefined)
  assert.deepEqual(await pool.getLoginSession(state, NOW + 2), session)
  assert.equal(await pool.claimBuddyPoll(state, attempt.id, NOW + 2), 'busy')
  db.exec('DROP TRIGGER fail_login')
  assert.deepEqual(await commit('fake-committed'), { committed: true, uid })
  assert.deepEqual(await commit('fake-duplicate'), { committed: false, uid })
  assert.equal((await pool.getCredential(uid) as ProviderCredential).accessToken, 'fake-committed')
  assert.equal(await pool.claimBuddyPoll(state, attempt.id, NOW + 61_000), 'expired')
})

test('余额请求将调用方的取消信号传递到上游', async (t) => {
  const { env } = fixture(t)
  const controller = new AbortController()
  const entered = Promise.withResolvers<AbortSignal>()
  globalThis.fetch = async (_url, init) => {
    const signal = init?.signal!
    entered.resolve(signal)
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  const task = bindBuddy(env).balance!(fakeCred(UID[0], NOW), controller.signal)
  const signal = await entered.promise
  controller.abort(new Error('模拟余额超时'))
  assert.equal(signal.aborted, true)
  await assert.rejects(task, /模拟余额超时/)
})

test('余额预热直接或续期后返回明确吊销，第二号熔断并跳过第三号', async (t) => {
  for (const retry of [false, true]) {
    const { env, pool, seed } = fixture(t)
    await seed()
    let balances = 0
    let refreshes = 0
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/token/refresh')) { refreshes++; return renewed() }
      balances++
      if (retry && balances % 2) return Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
      return Response.json({ code: 12153, msg: 'Session has been revoked, please login again' }, { status: 401 })
    }
    const result = await runWarmBalanceSweep(env, { gapMs: 0 })
    assert.deepEqual(result, { refreshed: 0, failed: 2, skipped: 1, aborted: false })
    assert.equal(balances, retry ? 4 : 2)
    assert.equal(refreshes, retry ? 2 : 0)
    assert.equal((await pool.buddyGuardStatus()).active, true)
    const accounts = await pool.listAccounts('cn', Date.now())
    assert.equal(accounts.filter((a) => a.needsRelogin && a.refreshRevoked).length, 2)
    assert.ok(accounts.every((a) => !a.refreshBackoffUntil))
  }
})

test('媒体直接或续期后业务吊销只触及两个账号并返回 503', async (t) => {
  for (const retry of [false, true]) {
    const { env, pool, seed } = fixture(t)
    await seed()
    let refreshes = 0
    const touched = new Set<string>()
    globalThis.fetch = async () => { refreshes++; return renewed() }
    await assert.rejects(executeMediaWithFailover(env, [{ providerId: 'buddy', realm: 'cn' }], async ({ uid }) => {
      const first = !touched.has(uid)
      touched.add(uid)
      if (retry && first) {
        throw new UpstreamError({ kind: 'auth_error', httpStatus: 401, message: 'Unauthorized', detail: 'fake' })
      }
      throw new UpstreamError({
        kind: 'session_dead', httpStatus: 401, code: 12153,
        message: retry ? 'Refresh token was revoked' : '媒体查询失败',
        detail: retry ? 'fake' : JSON.stringify({ code: 12153, msg: 'Refresh token was revoked' }),
      })
    }, { maxAttemptsPerRealm: 3 }), (error: unknown) => {
      assert.ok(error instanceof UpstreamError)
      assert.equal(error.httpStatus, 503)
      assert.equal(error.detail, 'session_dead_circuit_open')
      return true
    })
    assert.equal(touched.size, 2)
    assert.equal(refreshes, retry ? 2 : 0)
    assert.ok((await pool.buddyGuardStatus()).active)
    const accounts = await pool.listAccounts('cn', Date.now())
    assert.equal(accounts.filter((a) => a.needsRelogin && a.refreshRevoked).length, 2)
    assert.ok(accounts.every((a) => !a.sessionDeadFails))
  }
})

test('迟到的续期结果不能处罚、退避、覆盖新凭据或改变熔断窗口', async (t) => {
  for (const [label, response] of [
    ['主体冲突', () => renewed(fakeJwt('fake-other'))],
    ['明确吊销', revoked],
    ['其他业务码吊销', () => Response.json({ code: 10000, msg: 'invalid_grant' }, { status: 401 })],
    ['临时退避', () => Response.json({ code: 12153, msg: 'context deadline exceeded' }, { status: 401 })],
    ['迟到成功', () => renewed()],
  ] as const) {
    const { env, pool, seed } = fixture(t)
    const [uid, other] = UID
    const now = Date.now()
    await seed([uid], now)
    const entered = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Response>()
    globalThis.fetch = async () => { entered.resolve(); return pending.promise }
    const task = refreshExpiringCredentials(env, now, { urgentGapMs: 0 })
    await entered.promise
    // 模拟同一毫秒重登并沿用 refreshToken，不能只比较写入时间或单个令牌。
    const next = { ...fakeCred(uid, now), accessToken: 'fake-new-login', expiresAt: now + 86_400_000 }
    await pool.putCredential(uid, next, now)
    await pool.createAccount({ uid: other, provider: 'buddy', nickname: other, realm: 'cn' }, now)
    await pool.noteBuddyRevocation(other)
    pending.resolve(response())
    await task
    const saved = await pool.getAccount(uid)
    assert.ok(saved && !saved.refreshIdentityMismatch && !saved.nonRenewable && !saved.needsRelogin &&
      !saved.refreshRevoked && !saved.refreshBackoffUntil && !saved.refreshFailStreak, label)
    assert.deepEqual(await pool.getCredential(uid), next, label)
    const gate = await pool.buddyGuardStatus()
    assert.equal(gate.active, false, label)
    assert.equal(gate.recentUids, 1, label)
    assert.equal((await pool.pick({ realm: 'cn', provider: 'buddy', model: 'fake-model', now, exclude: [other] }))?.uid, uid, label)
  }
})

test('两服肯定式文案中的国内版 12153 定时续期在第二号熔断', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  let calls = 0
  globalThis.fetch = async () => Response.json({
    code: 12153, msg: ++calls === 1 ? 'Session has been revoked, please login again' : 'Refresh token was revoked',
  }, { status: 401 })
  const summary = await refreshExpiringCredentials(env, Date.now(), { urgentGapMs: 0 })
  assert.equal(calls, 2)
  assert.equal(summary.skippedBackoff, 1)
  assert.equal((await pool.buddyGuardStatus()).active, true)
})

test('余额诊断中提到吊销但业务消息缺失，不能确认 12153', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  globalThis.fetch = async () => Response.json({
    code: 12153, data: { previousError: 'invalid_grant' },
  }, { status: 401 })
  const result = await runWarmBalanceSweep(env, { gapMs: 0 })
  assert.equal(result.failed, 3)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
  assert.ok((await pool.listAccounts('cn', Date.now())).every((a) => !a.refreshRevoked && !a.needsRelogin))
})

test('同一刷新令牌重登后新旧续期不会合并，旧请求迟到不改变新版本', async (t) => {
  const { env, pool, seed } = fixture(t)
  const now = Date.now()
  const uid = UID[0]
  await seed([uid], now)
  const provider = bindBuddy(env)
  const pending = Promise.withResolvers<Response>()
  const entered = Promise.withResolvers<void>()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    if (calls === 1) { entered.resolve(); return pending.promise }
    return renewed('fake-new-access')
  }
  const refresh = (c: ProviderCredential) => refreshWithSingleflight(provider, uid, c, AbortSignal.timeout(3000))
  const original = refresh(fakeCred(uid, now))
  await entered.promise
  const relogin = { ...fakeCred(uid, now), accessToken: 'fake-relogin' }
  await pool.putCredential(uid, relogin, now)
  try {
    const next = await refresh(relogin)
    assert.equal(next.accessToken, 'fake-new-access')
    await pool.putCredential(uid, next, now)
  } finally {
    pending.resolve(revoked())
  }
  await assert.rejects(original, /refresh_revoked/)
  const saved = await pool.getCredential(uid) as ProviderCredential
  assert.equal(saved.accessToken, 'fake-new-access')
  assert.ok(!('refreshOfVersion' in saved))
  assert.equal(calls, 2)
  assert.equal((await pool.getAccount(uid))?.needsRelogin, undefined)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
})

test('重登前发出的对话迟到返回吊销，主路径与供应商路径均不处罚新凭据', async (t) => {
  for (const viaProvider of [false, true]) {
    const { env, pool, seed } = fixture(t)
    const uid = UID[0]
    await seed([uid])
    const next = { ...fakeCred(uid, Date.now()), accessToken: 'fake-relogin' }
    globalThis.fetch = async () => {
      await pool.putCredential(uid, next, Date.now())
      return revoked()
    }
    await chat(env, viaProvider)
    assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
    assert.equal((await pool.getAccount(uid))?.needsRelogin, undefined)
    assert.deepEqual(await pool.getCredential(uid), next)
  }
})

test('吊销写入故障同时回滚账号和熔断窗口，重试不重复记账', async (t) => {
  const { pool, db, seed } = fixture(t)
  await seed()
  const [a, b] = UID
  await pool.noteBuddyRevocation(a)
  db.exec(`CREATE TRIGGER fail_account_write BEFORE UPDATE ON accounts BEGIN SELECT RAISE(ABORT, 'fake-account-write-failure'); END;`)
  await assert.rejects(pool.noteBuddyRevocation(b, Date.now(), '模拟吊销'), /fake-account-write-failure/)
  db.exec('DROP TRIGGER fail_account_write')
  assert.equal((await pool.getAccount(b))?.needsRelogin, undefined)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 1)
  const stored = db.prepare("SELECT value FROM system_kv WHERE key='sessionDeadCircuit'").get()
  assert.deepEqual(Object.keys(JSON.parse(stored!.value as string).buddy.hits), [a])
  const until = await pool.noteBuddyRevocation(b, Date.now(), '模拟吊销')
  assert.ok(until > Date.now())
  const duplicate = await pool.noteSessionDeadRevoked('buddy', b, Date.now(), '模拟吊销')
  assert.equal(duplicate.counted, false)
  assert.equal(duplicate.until, until)
})

for (const legacy of ['仍标记为 workbuddy', '缺少 provider']) {
  test('历史凭据' + legacy + '，迟到续期成功不能覆盖管理接口重登结果', async (t) => {
    const { env, pool, persisted } = fixture(t)
    const uid = UID[0]
    const now = Date.now()
    const old: Partial<ProviderCredential> = { ...fakeCred(uid, now), provider: 'workbuddy' }
    if (legacy === '缺少 provider') delete old.provider
    await pool.createAccount({ uid, nickname: uid, realm: 'cn', provider: 'workbuddy' }, now)
    await pool.putCredential(uid, old, now)
    // 走实际惰性迁移，确认只有账号状态被迁移。
    assert.equal((await pool.listAccounts('cn', now))[0]?.provider, 'buddy')
    assert.deepEqual(await persisted(uid), old)
    const state = 'fake-relogin-state'
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<Response>()
    globalThis.fetch = async (url) => {
      const path = new URL(String(url)).pathname
      if (path.endsWith('/token/refresh')) { started.resolve(); return late.promise }
      if (path.endsWith('/state')) return fakeLoginStart(state)
      if (path.endsWith('/token')) return renewed('fake-new-login')
      if (path.endsWith('/account')) return Response.json({ code: 0, data: { uid, nickname: '模拟重登账号' } })
      return Response.json({ code: 0, data: { Response: { Data: { Accounts: [] } } } })
    }
    const job = refreshExpiringCredentials(env, now, { urgentGapMs: 0 })
    await started.promise
    try {
      assert.equal((await api(env, LOGIN + '/start', { uid })).status, 200)
      const login = await api(env, LOGIN + '/poll?state=' + state)
      assert.equal(login.status, 200)
      assert.equal((await login.json()).done, true)
      assert.equal((await persisted(uid)).accessToken, 'fake-new-login')
    } finally {
      late.resolve(renewed('fake-late-result'))
    }
    const result = await job
    const saved = await persisted(uid)
    assert.equal(saved.accessToken, 'fake-new-login')
    assert.ok(!('refreshOfVersion' in saved))
    assert.deepEqual(await pool.getCredential(uid), saved)
    assert.equal(result.refreshed, 0)
    assert.ok(!(await pool.getAccount(uid))?.needsRelogin)
  })
}

test('历史凭据按账号归属核验续期版本，内部字段不写入缓存或密文', async (t) => {
  const { pool, persisted, seed, accountPoolNamespace } = fixture(t)
  await seed()
  for (const uid of UID.slice(0, 2)) {
    const { provider: _, ...cred } = fakeCred(uid, Date.now())
    const old = uid === UID[0] ? { ...cred, provider: 'workbuddy' } : cred
    const version = await pool.buddyCredentialVersion(uid, cred.accessToken, cred.refreshToken)
    assert.ok(version)
    const fresh = { ...old, accessToken: 'fake-fresh', refreshOfVersion: version }
    await pool.putCredential(uid, fresh, Date.now())
    const saved = await persisted(uid)
    assert.equal(saved.accessToken, 'fake-fresh')
    assert.equal(saved.provider, 'buddy')
    assert.ok(!('refreshOfVersion' in saved))
    assert.deepEqual(await pool.getCredential(uid), saved)
    await assert.rejects(pool.putCredential(uid, { ...fresh, accessToken: 'fake-stale' }, Date.now()), /已更新/)
    await assert.rejects(pool.putCredential(uid, { ...fresh, refreshOfVersion: null }, Date.now()), /版本无效/)
    assert.deepEqual(await persisted(uid), saved)
  }
  const uid = UID[2]
  const cred = fakeCred(uid, Date.now())
  const version = await pool.buddyCredentialVersion(uid, cred.accessToken, cred.refreshToken)
  assert.ok(version)
  const fresh = { ...cred, accessToken: 'fake-wrong-owner', refreshOfVersion: version }
  await assert.rejects(accountPoolNamespace.get('global').putCredential(uid, fresh, Date.now()))
  await pool.upsertAccount({ ...(await pool.getAccount(uid))!, provider: 'qoder' }, Date.now())
  await assert.rejects(pool.putCredential(uid, fresh, Date.now()))
  assert.equal((await persisted(uid)).accessToken, cred.accessToken)
})

test('旧库误存的 refreshOfVersion 不参与读取或后续 extras 合并', async (t) => {
  const { db, env, pool, persisted } = fixture(t)
  const uid = UID[0]
  const now = Date.now()
  await pool.createAccount({ uid, nickname: uid, provider: 'buddy', realm: 'cn' }, now)
  const old = fakeCred(uid, now)
  const ciphertext = await encryptCredential(env.CREDENTIAL_KEY!, { ...old, refreshOfVersion: 'fake-old-version' })
  db.prepare('INSERT INTO credentials (uid, ciphertext, updated_at) VALUES (?, ?, ?)').run(uid, ciphertext, now)
  assert.deepEqual(await pool.getCredential(uid), old)
  assert.equal(await pool.patchCredentialExtras(uid, { enterpriseId: 'fake-enterprise' }, now), true)
  const saved = await persisted(uid)
  assert.equal(saved.extras.enterpriseId, 'fake-enterprise')
  assert.ok(!('refreshOfVersion' in saved))
})

test('/v1/models 临时 12153 仅诊断含 invalid_grant，续期恢复且零账号误隔离', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  const calls: string[] = []
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    calls.push(path)
    if (path.endsWith('/token/refresh')) return renewed('fake-catalog-new')
    if (new Headers(init?.headers).get('authorization') === 'Bearer fake-catalog-new') {
      return Response.json({ code: 0, data: { models: [{ id: 'fake-catalog-model' }] } })
    }
    return Response.json({ code: 12153, msg: 'context deadline exceeded', data: { previousError: 'invalid_grant' } }, { status: 401 })
  }
  const res = await api(env, '/v1/models')
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(calls, ['/v3/config', '/v2/plugin/auth/token/refresh', '/v3/config'])
  assert.equal(body.errors, undefined)
  assert.ok(body.data.some((m: { id: string }) => m.id === 'buddy/fake-catalog-model'))
  assert.ok((await pool.listAccounts('cn', Date.now())).every(a => !a.needsRelogin && !a.refreshRevoked && !a.refreshBackoffUntil))
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
})

test('/admin/models/aggregate 目录重试以新凭据记账，第二号明确吊销即停止', async (t) => {
  const { env, pool, seed, persisted } = fixture(t)
  await seed()
  const touched: string[] = []
  const retried: string[] = []
  const refreshed: string[] = []
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers)
    const uid = headers.get('X-User-Id')!
    if (String(url).endsWith('/token/refresh')) {
      refreshed.push(uid)
      return renewed('fake-fresh-' + uid)
    }
    if (headers.get('authorization') === 'Bearer fake-fresh-' + uid) {
      retried.push(uid)
      return Response.json({ code: '12153', message: 'Session has been revoked, please login again' }, { status: 401 })
    }
    touched.push(uid)
    return Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
  }
  const res = await api(env, '/admin/models/aggregate')
  assert.equal(res.status, 200)
  assert.equal((await res.json()).ok, true)
  assert.equal(touched.length, 2)
  assert.equal(new Set(touched).size, 2)
  assert.deepEqual(refreshed, touched)
  assert.deepEqual(retried, touched)
  assert.ok((await pool.buddyGuardStatus()).active)
  for (const uid of UID) {
    const a = await pool.getAccount(uid)
    assert.equal(!!a?.needsRelogin, touched.includes(uid))
    assert.equal(!!a?.refreshRevoked, touched.includes(uid))
    assert.ok(!a?.refreshBackoffUntil)
    assert.equal((await persisted(uid)).accessToken, (touched.includes(uid) ? 'fake-fresh-' : 'fake-access-') + uid)
  }
})

test('两个目录入口直接明确吊销均在第二号熔断，后发的成功请求只清除自身命中', async (t) => {
  for (const path of ['/v1/models', '/admin/models/aggregate']) {
    const { env, pool, seed } = fixture(t)
    await seed()
    let queries = 0
    let refreshes = 0
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/token/refresh')) { refreshes++; return renewed() }
      queries++
      return Response.json({ code: 12153, msg: 'Refresh token was revoked' }, { status: 401 })
    }
    await api(env, path)
    assert.equal(queries, 2, path)
    assert.equal(refreshes, 0, path)
    assert.ok((await pool.buddyGuardStatus()).active, path)
    const remaining = (await pool.listAccounts('cn', Date.now())).find(a => !a.needsRelogin)!
    await pool.clearBuddyGate()
    await pool.noteBuddyRevocation(remaining.uid, Date.now() - 10)
    globalThis.fetch = async () => Response.json({ data: { models: [{ id: 'fake-success' }] } })
    await api(env, path)
    assert.equal((await pool.buddyGuardStatus()).recentUids, 0, path)
  }
})

test('两个目录入口识别 HTTP 200 内的 12153，长诊断不参与判定或回显', async (t) => {
  for (const path of ['/v1/models', '/admin/models/aggregate']) {
    const { env, pool, seed } = fixture(t)
    await seed([UID[0]])
    let queries = 0
    let refreshes = 0
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/token/refresh')) { refreshes++; return renewed() }
      queries++
      const data = { previousError: 'invalid_grant', log: 'fake-history'.repeat(100) }
      return Response.json({ data, code: '12153', message: queries === 1 ? 'timeout' : 'Refresh token was revoked' })
    }
    const result = await api(env, path)
    assert.doesNotMatch(await result.text(), /invalid_grant|fake-history/)
    assert.deepEqual([queries, refreshes], [2, 1], path)
    assert.equal((await pool.buddyGuardStatus()).recentUids, 1, path)
    assert.ok((await pool.getAccount(UID[0]))?.refreshRevoked)
  }
})

test('目录响应截断时不能仅凭诊断中的 invalid_grant 判定吊销', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed([UID[0]])
  globalThis.fetch = async () => Response.json({
    code: 12153, msg: 'timeout', data: { previousError: 'invalid_grant', log: 'x'.repeat(2 * 1024 * 1024) },
  }, { status: 401 })
  const response = await api(env, '/v1/models')
  assert.doesNotMatch(await response.text(), /invalid_grant/)
  assert.equal((await pool.buddyGuardStatus()).recentUids, 0)
  assert.ok(!(await pool.getAccount(UID[0]))?.needsRelogin)
})

test('目录重试在重登后返回，旧结果不能修改新版本状态或连续计数', async (t) => {
  for (const path of ['/v1/models', '/admin/models/aggregate']) {
    for (const outcome of ['明确吊销', '临时错误', '成功']) {
      const { env, pool, seed, persisted } = fixture(t)
      const uid = UID[0]
      await seed([uid])
      const relogin = { ...fakeCred(uid, Date.now()), accessToken: 'fake-new-login' }
      let queries = 0
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/token/refresh')) return renewed()
        if (++queries === 1) return Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
        await pool.putCredential(uid, relogin, Date.now())
        await seed([UID[1]])
        await pool.noteBuddyRevocation(UID[1])
        if (outcome === '明确吊销') return revoked()
        if (outcome === '临时错误') return Response.json({ code: 12153, msg: 'timeout' }, { status: 401 })
        return Response.json({ code: 0, data: { models: [{ id: 'fake-success' }] } })
      }
      await api(env, path)
      assert.equal(queries, 2, path)
      assert.deepEqual(await persisted(uid), relogin)
      const a = await pool.getAccount(uid)
      assert.ok(a && !a.needsRelogin && !a.refreshRevoked && !a.refreshBackoffUntil, outcome)
      const gate = await pool.buddyGuardStatus()
      assert.equal(gate.active, false, outcome)
      assert.equal(gate.recentUids, 1, outcome)
    }
  }
})

test('/admin/import 保留 workbuddy: 存储键，定时续期按裸 UID 核验身份并原键回写', async (t) => {
  const { env, pool, persisted } = fixture(t)
  const now = Date.now()
  const bare = UID[0]
  const uid = 'workbuddy:' + bare
  const imported = await api(env, '/admin/import', { provider: 'buddy', accounts: [{ ...fakeCred(uid, now), realm: 'cn' }] })
  assert.equal(imported.status, 200)
  assert.equal((await imported.json()).imported[0].uid, uid)
  assert.equal((await pool.getAccount(uid))?.provider, 'buddy')
  const seen: string[] = []
  globalThis.fetch = async (_url, init) => {
    seen.push(new Headers(init?.headers).get('X-User-Id')!)
    return renewed(fakeJwt(bare))
  }
  const result = await refreshExpiringCredentials(env, now, { urgentGapMs: 0 })
  assert.deepEqual(result.executedUids, [uid])
  assert.deepEqual(seen, [bare])
  assert.equal(result.refreshed, 1)
  assert.equal(result.failed, 0)
  const saved = await persisted(uid)
  assert.equal(saved.uid, uid)
  assert.equal(saved.accessToken, fakeJwt(bare))
  assert.equal(saved.refreshToken, 'fake-renewed-refresh')
  assert.ok(saved.expiresAt > now + 3600_000)
  assert.ok(!('refreshOfVersion' in saved))
  assert.deepEqual(await pool.getCredential(uid), saved)
  assert.equal(await pool.getCredential(bare), undefined)
  assert.equal(await pool.getAccount(bare), undefined)
})

test('同名裸 UID 与前缀存储键独立续期，主体冲突和吊销只影响实际存储键', async (t) => {
  for (const mismatch of [true, false]) {
    const { env, pool, persisted, seed } = fixture(t)
    const now = Date.now()
    const bare = UID[0]
    const uid = 'workbuddy:' + bare
    await seed([bare, uid], now)
    const cred = fakeCred(bare, now)
    const old = { ...cred, uid }
    await pool.putCredential(uid, old, now)
    // 即使历史两条记录使用同一份旧凭据，也不能把另一条记录的续期结果和版本套过来。
    let calls = 0
    globalThis.fetch = async () => {
      if (++calls === 1) return renewed('fake-bare-fresh')
      return mismatch ? renewed(fakeJwt('fake-other')) : revoked()
    }
    const refresh = bindBuddy(env).refresh!
    await pool.putCredential(bare, await refresh(cred), now)
    await assert.rejects(refresh(old), mismatch ? /身份不一致/ : /refresh_revoked/)
    assert.equal(calls, 2)
    assert.equal((await persisted(bare)).accessToken, 'fake-bare-fresh')
    assert.deepEqual(await persisted(uid), old)
    const account = await pool.getAccount(uid)
    assert.ok(account?.needsRelogin)
    assert.equal(!!account.refreshIdentityMismatch, mismatch)
    assert.equal(!!account.refreshRevoked, !mismatch)
    assert.ok(!(await pool.getAccount(bare))?.needsRelogin)
    assert.equal((await pool.buddyGuardStatus()).recentUids, mismatch ? 0 : 1)
  }
})
