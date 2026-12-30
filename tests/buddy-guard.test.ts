/** 国内版会话保护。只使用假凭据、本地 SQLite 和模拟上游。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import worker, { checkWarmBalanceEligibility, refreshExpiringCredentials, resetKeepaliveTurnStateForTest, resetProviderCatalogCacheForTest } from '../src/index.ts'
import { runWarmBalanceSweep, startServer } from '../src/server/index.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import { handleChatCompletions, handleProviderChat, resetAggregateCatalogCacheForTest, resetUnifiedModelsConfigCache } from '../src/gateway/server.ts'
import { executeMediaWithFailover, MediaTaskLedger, mediaTaskLedger, runMediaVideoSubmit, selectMediaCandidates } from '../src/gateway/media-router.ts'
import { bindBuddy, workbuddyProvider, resetBuddyRefreshStateForTest, resetCatalogSnapshot } from '../src/providers/buddy.ts'
import { decryptCredential, encryptCredential } from '../src/store/crypto.ts'
import { isRefreshRevokedError, isRevokedBuddyResponse, isConfirmedBuddyRevocation, refreshCredential, refreshWithSingleflight, RefreshIdentityMismatchError, resetRefreshSingleflightForTest } from '../src/upstream/auth.ts'
import { classify, UpstreamError } from '../src/upstream/client.ts'
import { installNodeDeviceTokenRuntime } from '../src/server/device-token-node.ts'
import { webSearch } from '../src/upstream/media.ts'
import { defaultThreeDCredentials, ThreeDCredentialManager } from '../src/upstream/three-d.ts'
import { speechToPcm } from '../src/upstream/audio.ts'
import { referenceChatHeaders } from '../src/upstream/headers.ts'
import { configureDeviceTokenEnv, getDeviceTokenStatus, pushDeviceToken, registerDeviceTokenFileReader, resolveDeviceToken, resetDeviceTokenStateForTests } from '../src/upstream/device-token.ts'
import { executeAction } from '../src/taskrunner/actions.ts'
import { AccountPoolDO } from '../src/pool/AccountPoolDO.ts'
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
  resetUnifiedModelsConfigCache()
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
  const persisted = async (uid: string, realm = 'cn') => {
    const row = db.prepare('SELECT ciphertext FROM credentials WHERE uid = ? AND realm = ?').get(uid, realm)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', NOW + 300_101)).recentUids, 1)
  await pool.noteSuccess(c, NOW + 301_000, undefined, undefined, undefined, true, NOW + 300_500)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', NOW + 301_000)).recentUids, 1)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', until)).recentUids, 0)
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', NOW + 2)).recentUids, 1)
  }
  await pool.noteBuddyRefreshSuccess(a, NOW + 3, 'fake-stale-version', NOW + 1)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', NOW + 3)).recentUids, 1)
  await pool.noteBuddyRefreshSuccess(a, NOW + 4, version, NOW + 1)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', NOW + 4)).recentUids, 0)
  await pool.noteBuddyRevocation(a, NOW + 5, '模拟吊销', version)
  await pool.noteSuccess(b, NOW + 90_000, undefined, undefined, undefined, true, NOW + 89_000)
  await pool.noteBuddyRevocation(b, NOW + 98_000, '模拟异步吊销')
  await pool.markNeedsRelogin(c, '模拟待重登', NOW + 99_000)
  await pool.noteSuccess(c, NOW + 101_000, undefined, undefined, undefined, true, NOW + 100_000)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', NOW + 101_000)).active, true)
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, true)
  }
})

test('并发触发、更新和手动解除只影响当前出口、国内版与有效账号', async (t) => {
  const { env, pool, seed, accountPoolNamespace } = fixture(t)
  await seed()
  const other = accountPoolNamespace.get('global')
  await pool.createAccount({ uid: 'other', provider: 'qoder', realm: 'cn', nickname: '' }, NOW)
  await pool.disable(UID[2], '手动停用', NOW)
  for (const uid of ['other', 'missing', UID[2]]) assert.equal(await pool.noteBuddyRevocation(uid), 0)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
  await pool.clearSessionDeadCircuit('buddy')
  env.BUDDY_CN_EGRESS_ID = 'fake-a'
  assert.equal(await pool.buddyPausedUntil(), until)
  await pool.clearSessionDeadCircuit('buddy')
  assert.equal(await pool.buddyPausedUntil(), 0)
  assert.ok((await pool.listAccounts('cn', Date.now())).find((a) => a.uid === UID[2])?.disabled)
})

test('统一安全配置接管历史开关，显式关闭持久化，镜像到国际版也不限制国际版', async (t) => {
  const { pool, env, db, accountPoolNamespace } = fixture(t)
  db.prepare('INSERT INTO system_kv (prefix, key, value) VALUES (?, ?, ?)').run('account_pool:cn', 'buddy:limitChat', 'true')
  const path = '/admin/config/safety'
  const read = async () => (await (await api(env, path)).json()).config
  assert.equal((await read()).limitChat, true)
  assert.equal((await api(env, path, { rateJitterMs: 0 })).status, 200)
  assert.equal(await pool.buddyConservativeMode(), true)
  assert.equal((await api(env, path, { limitChat: false })).status, 200)
  assert.equal(await pool.buddyConservativeMode(), false)
  assert.equal((await read()).rateJitterMs, 0)
  const row = db.prepare("SELECT value FROM system_kv WHERE prefix='account_pool:cn' AND key='systemSafetyConfig'").get()
  assert.equal(JSON.parse(row!.value as string).limitChat, false)
  assert.equal((await api(env, path, { limitChat: true })).status, 200)
  const intl = accountPoolNamespace.get('global')
  assert.equal((await intl.getSafetyConfig()).limitChat, true)
  assert.equal(await intl.buddyConservativeMode(), false)
  for (let i = 0; i < 7; i++) assert.equal(await intl.reserveBuddyChat('fake-international'), undefined)
})

test('SQLite 重新打开后保留首个命中、熔断、限额和登录记录，管理接口鉴权并脱敏', async (t) => {
  const dir = mkdtempSync('.build/buddy-guard-')
  const file = dir + '/fake.db'
  const first = fixture(t, file)
  await first.seed()
  const path = '/admin/config/safety'
  const status = '/admin/session-dead-circuit/status?realm=cn&provider=buddy'
  const clear = '/admin/session-dead-circuit/clear'
  const target = { realm: 'cn', provider: 'buddy' }
  assert.equal((await api(first.env, path, undefined, 'fake-invalid')).status, 401)
  assert.equal((await api(first.env, path, { limitChat: 'false' })).status, 400)
  assert.equal((await api(first.env, status, undefined, 'fake-invalid')).status, 401)
  assert.equal((await (await api(first.env, path)).json()).config.limitChat, false)
  assert.equal((await (await api(first.env, path, { limitChat: true })).json()).config.limitChat, true)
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
    assert.equal((await api(third.env, clear, target, 'fake-invalid')).status, 401)
    const result = await (await api(third.env, status)).json()
    assert.equal(result.active, true)
    assert.equal(result.until, until)
    assert.equal((await (await api(third.env, path)).json()).config.limitChat, true)
    assert.doesNotMatch(JSON.stringify(result), /fake-|[Tt]oken/)
    assert.equal((await (await api(third.env, clear, target)).json()).ok, true)
    assert.equal((await (await api(third.env, status)).json()).active, false)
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  }
  await pool.noteBuddyRevocation(UID[0])
  globalThis.fetch = async () => renewed()
  await refresh(cred)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 1)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
    assert.ok((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active)
    const accounts = await pool.listAccounts('cn', Date.now())
    assert.equal(accounts.filter((a) => a.needsRelogin && a.refreshRevoked).length, 2)
    assert.equal(accounts.filter((a) => !a.needsRelogin && !a.disabled).length, 1)
  })
}

test('每账号 6 次对话滑窗默认关闭，开启后并发不超发，整 60 秒恢复', async (t) => {
  const { pool, seed } = fixture(t)
  await seed()
  assert.equal((await pool.getSafetyConfig()).limitChat, false)
  const [a, b] = UID
  for (let n = 0; n < 7; n++) assert.equal(await pool.reserveBuddyChat(a, NOW), undefined)
  await pool.setSafetyConfig({ limitChat: true })
  const attempts = await Promise.all(Array.from({ length: 10 }, () => pool.reserveBuddyChat(a, NOW)))
  assert.equal(attempts.filter((a) => a === undefined).length, 6)
  assert.equal(await pool.reserveBuddyChat(b, NOW + 100), undefined)
  assert.deepEqual(await pool.reserveBuddyChat(a, NOW + 59_999), { until: NOW + 60_000, rateLimited: true })
  assert.equal(await pool.reserveBuddyChat(a, NOW + 60_000), undefined)
  await pool.setSafetyConfig({ limitChat: false })
  assert.equal(await pool.reserveBuddyChat(a, NOW + 60_001), undefined)
})

test('已超限时两条网关路径均直接返回 429 与 Retry-After，不自动换号', async (t) => {
  const { pool, env, seed } = fixture(t)
  await seed()
  await pool.setSafetyConfig({ limitChat: true })
  for (const uid of UID) {
    for (let i = 0; i < 6; i++) await pool.reserveBuddyChat(uid)
  }
  for (const viaProvider of [false, true]) {
    const result = await chat(env, viaProvider)
    assert.equal(result.response.status, 429)
    assert.ok(result.buddyLimitUntil! > Date.now())
    assert.ok(Number(result.response.headers.get('retry-after')) > 0)
    assert.equal((await result.response.json()).error.type, 'buddy_chat_limit')
  }
})

/** 在真实分片内耗尽一个 60 秒窗口，以调用顺序核对是先撞本地额度再切流。 */
async function limitedRoutes(t: TestContext, order = ['buddy', 'workbuddy'], failAfterMs = 0) {
  const { pool, env, seed, accountPoolNamespace } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const calls: string[] = []
  const reserve = AccountPoolDO.prototype.reserveBuddyChat
  t.mock.method(AccountPoolDO.prototype, 'reserveBuddyChat', function (this: AccountPoolDO, uid: string, time?: number) {
    calls.push('额度检查')
    return reserve.call(this, uid, time)
  })
  const model = 'fake-model'
  const uid = UID[0]
  await seed([uid], now)
  await pool.putCredential(uid, { ...fakeCred(uid, now), expiresAt: now + 3_600_000 }, now)
  if (order.includes('workbuddy')) {
    const intl = accountPoolNamespace.get('global')
    const key = 'workbuddy:fake-intl'
    await intl.createAccount({ uid: key, nickname: key, realm: 'global', provider: 'workbuddy' }, now)
    await intl.putCredential(key, {
      ...fakeCred('fake-intl', now), provider: 'workbuddy', expiresAt: now + 3_600_000,
      extras: { realm: 'global', domain: 'www.workbuddy.ai' },
    }, now)
  }
  const models = order.flatMap(id => id === 'buddy' ? ['buddy/fake-model', 'buddy/fake-alt'] : ['workbuddy/fake-model'])
  await pool.setProviderSettings({ order, disabled: [] })
  await pool.setUnifiedModelsConfig({ enabled: true, rules: [{
    alias: 'fake-unified', targets: Object.fromEntries(order.map(id => [id, model])),
  }] })
  await pool.setRoutingConfig({
    aggregateCustomGroups: [{ key: 'fake-group', name: '测试', models }],
    modelFallbackEnabled: true, modelFallbackMap: { 'buddy/fake-model': ['buddy/fake-alt'] },
    // 开启双向容灾，确保候选内部不会再次选中已限额的国内版。
    cnFailoverProviders: ['workbuddy'], intlToCnFailover: true,
  })
  await pool.setSafetyConfig({ limitChat: true })
  for (let i = 0; i < 6; i++) await pool.reserveBuddyChat(uid, now - 10_500)
  calls.length = 0
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.pathname.endsWith('/v3/config')) {
      return Response.json({ code: 0, data: { models: [{ id: model }, { id: 'fake-alt' }] } })
    }
    if (url.pathname.endsWith('/get-user-resource')) {
      const Accounts = [{ CycleCapacityRemain: 100, CapacityRemain: 100, Status: 0, DeductionEndTime: '2099-12-31T23:59:59Z' }]
      return Response.json({ code: 0, data: { Response: { Data: { Accounts } } } })
    }
    calls.push(url.hostname.endsWith('workbuddy.ai') ? '国际版' : '意外请求 ' + url.pathname)
    if (failAfterMs) {
      now += failAfterMs
      return Response.json({ code: 400, msg: '模拟失败' }, { status: 400 })
    }
    const frames = [{ role: 'assistant', content: 'fake-ok' }, {}].map((delta, i) => ({
      id: 'fake-completion', object: 'chat.completion.chunk', model,
      choices: [{ index: 0, delta, finish_reason: i === 0 ? null : 'stop' }],
    }))
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  return { pool, seed, calls, send: (model: string, stream: boolean, path = '/v1/chat/completions') => api(env, path,
    path === '/v1/responses' ? { model, stream, input: '测试' }
      : { model, stream, max_tokens: 128, messages: [{ role: 'user', content: '测试' }] }) }
}

test('直调 buddy 达到 6 RPM 时三种协议均透传 429 与 Retry-After，不重试或降级', async (t) => {
  const { send, calls } = await limitedRoutes(t)
  for (const path of ['/v1/chat/completions', '/v1/responses', '/v1/messages']) {
    for (const stream of [true, false]) {
      calls.length = 0
      const res = await send('buddy/fake-model', stream, path)
      const text = await res.text()
      assert.equal(res.status, 429, text)
      assert.equal(res.headers.get('Retry-After'), '50', path)
      assert.equal(JSON.parse(text).error.type, path === '/v1/messages' ? 'rate_limit_error' : 'buddy_chat_limit')
      assert.deepEqual(calls, ['额度检查'])
    }
  }
})

for (const [kind, model] of [['聚合', 'aggregate/fake-group'], ['统一', 'fake-unified']]) {
  test(kind + '模型首选 buddy 达到 6 RPM 后顺延至国际版，流式与非流式均成功', async (t) => {
    const { calls, send } = await limitedRoutes(t)
    for (const path of ['/v1/chat/completions', '/v1/responses', '/v1/messages']) {
      for (const stream of [true, false]) {
        calls.length = 0
        const res = await send(model, stream, path)
        const text = await res.text()
        assert.equal(res.status, 200, text)
        assert.match(text, /fake-ok/)
        assert.deepEqual(calls, ['额度检查', '国际版'])
      }
    }
  })
  test(kind + '模型后续渠道失败时限额已解除，返回末次错误且不带过期的 Retry-After', async (t) => {
    const { calls, send } = await limitedRoutes(t, ['buddy', 'workbuddy'], 50_000)
    const res = await send(model, false)
    const text = await res.text()
    // 供应商分支把无法归类的上游失败映射为网关 502。
    assert.equal(res.status, 502, text)
    assert.match(text, /模拟失败/)
    assert.equal(res.headers.get('Retry-After'), null)
    assert.equal(JSON.parse(text).error.type, 'provider_error')
    assert.deepEqual(calls, ['额度检查', '国际版'])
  })
  for (const order of [['buddy'], ['buddy', 'workbuddy'], ['workbuddy', 'buddy']]) {
    test(kind + '模型全部候选失败时按剩余窗口返回 429 与 Retry-After（' + order.join('、') + '）', async (t) => {
      const { calls, send } = await limitedRoutes(t, order, 4000)
      const res = await send(model, false)
      const text = await res.text()
      assert.equal(res.status, 429, text)
      assert.equal(res.headers.get('retry-after'), order.length === 1 ? '50' : '46')
      assert.equal(JSON.parse(text).error.type, 'buddy_chat_limit')
      assert.deepEqual(calls, order.map(id => id === 'buddy' ? '额度检查' : '国际版'))
    })
  }
}

test('同号鉴权失败重试亦需名额，续期成功也不能超发第七次', async (t) => {
  const { pool, seed, env } = fixture(t)
  const [uid] = UID
  await seed([uid])
  await pool.setSafetyConfig({ limitChat: true })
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
    for (const token of ['fake text', 'fake\ntext', 'fake\r\ntext', 'fake\ttext', 'fake\x00', 'fake\x7f', ' \r\n', 'a'.repeat(65537)]) {
      assert.equal((await api(env, target, { token }, admin, 'PUT')).status, 400)
    }
    const padded = await api(env, target, { token: '  ' + 'a'.repeat(65536) + '\r\n' }, admin, 'PUT')
    assert.equal(padded.status, 200)
    assert.equal((await padded.json()).status.tokenLen, 65536)
    assert.equal((await api(env, target, undefined, admin, 'DELETE')).status, 200)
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
      assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, true)
      assert.equal((await chat(env, viaProvider)).response.status, 503)
      assert.equal(requests, 0)
      await pool.clearSessionDeadCircuit('buddy')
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
  const status = gate + '/status?realm=cn&provider=buddy'
  await pool.noteSessionDeadRevoked('buddy', UID[0], now)
  assert.equal((await (await api(env, status)).json()).recentUids, 1)
  const until = await pool.noteBuddyRevocation(UID[1], now + 1)
  const upstream = await (await api(env, gate + '/status')).json()
  assert.equal(upstream.active, true)
  assert.equal(upstream.until, until)
  assert.equal(upstream.windowMs, 300_000)
  env.BUDDY_CN_EGRESS_ID = 'fake-egress-b'
  assert.equal((await (await api(env, status)).json()).active, false)
  await api(env, gate + '/clear', { provider: 'buddy' })
  env.BUDDY_CN_EGRESS_ID = 'fake-egress-a'
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).until, until)
  await api(env, gate + '/clear', { provider: 'buddy' })
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, false)
  await pool.noteBuddyRevocation(UID[0])
  await pool.noteSessionDeadRevoked('buddy', UID[1], Date.now())
  await pool.noteSessionDeadRevoked('workbuddy', 'fake-intl', Date.now())
  await api(env, gate + '/clear', { realm: 'cn', provider: 'buddy' })
  assert.equal((await pool.sessionDeadCircuitStatus('workbuddy', Date.now())).recentUids, 1)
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

test('设备令牌规范端点统一鉴权、去首尾空白、脱敏、刷新与单号清除', async (t) => {
  const { env } = fixture(t)
  const globalPath = '/admin/device-token'
  const accountPath = '/admin/accounts/fake-cn-a/device-token'
  for (const path of [globalPath, accountPath]) {
    const token = 'v3:fake-private-content'
    const res = await worker.fetch(new Request('https://fake-router.invalid' + path, {
      method: 'PUT',
      headers: { authorization: 'Bearer ' + admin, 'X-Device-Platform': 'macos' },
      body: JSON.stringify({ token: ' ' + token + '\r\n', ttl_seconds: 60 }),
    }), env, {} as never)
    assert.equal(res.status, 200)
    assert.equal((await api(env, path, undefined, 'fake-invalid')).status, 401)
    assert.equal((await api(env, path, undefined, 'fake-invalid', 'DELETE')).status, 401)
    const query = await api(env, path)
    assert.equal(query.status, 200)
    assert.equal(query.headers.get('cache-control'), 'no-store')
    const { status } = await query.json()
    assert.equal(status.ready, true)
    assert.equal(status.platform, 'macos')
    assert.equal(status.tokenPrefix, 'v3:')
    assert.equal(status.tokenLen, token.length)
    assert.equal(status.expiresAt - status.updatedAt, 60_000)
    assert.equal(status.source, path === globalPath ? 'push' : 'account_push')
    assert.doesNotMatch(JSON.stringify(status), /fake-private/)
  }
  assert.equal((await (await api(env, globalPath + '/refresh', {})).json()).status.source, 'push')
  assert.equal((await (await api(env, accountPath, undefined, admin, 'DELETE')).json()).status.source, 'push')
  assert.equal((await (await api(env, globalPath, undefined, admin, 'DELETE')).json()).status.ready, false)
  const saved = await api(env, globalPath, { token: 'fake-token', platform: 'fake-secret' }, admin, 'PUT')
  assert.doesNotMatch(await saved.text(), /fake-/)
})

test('单号 DELETE 清除过期占位后立即恢复全局推送，其他账号始终可用', async (t) => {
  const { env, seed } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await seed()
  const path = '/admin/accounts/fake-cn-a/device-token'
  const alias = '/admin/accounts/workbuddy%3Afake-cn-a/device-token'
  const other = '/admin/accounts/fake-cn-b/device-token'
  const global = '/admin/device-token'
  assert.equal((await api(env, global, { token: 'fake-global' }, admin, 'PUT')).status, 200)
  assert.equal((await api(env, path, { token: 'fake-personal', ttl_seconds: 10 }, admin, 'PUT')).status, 200)
  now += 10_000
  for (const target of [path, alias, other, global]) {
    const { status } = await (await api(env, target)).json()
    const personal = target === alias || target === path
    assert.equal(status.source, personal ? 'account_push' : 'push')
    assert.equal(status.expired, personal)
    assert.equal(status.ready, !personal)
  }
  const result = await api(env, alias, undefined, admin, 'DELETE')
  assert.equal((await result.json()).status.source, 'push')
  assert.equal((await (await api(env, path)).json()).status.ready, true)
})

test('Node 启用 gzip 时面板状态接口不会命中上一轮静态缓存', async () => {
  resetDeviceTokenStateForTests()
  const { server, runtime } = startServer({ port: 0, host: '127.0.0.1', databasePath: ':memory:', autoCron: false })
  runtime.env.API_KEY = admin
  runtime.env.DEVICE_TOKEN = ''
  try {
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve))
    const { port } = server.address() as { port: number }
    const query = async () => fetch('http://127.0.0.1:' + port + '/admin/device-token', {
      headers: { authorization: 'Bearer ' + admin, 'accept-encoding': 'gzip' },
    })
    const before = await query()
    assert.equal(before.headers.get('content-encoding'), null)
    assert.equal((await before.json()).status.ready, false)
    await api(runtime.env, '/admin/device-token', { token: 'fake-private' }, admin, 'PUT')
    assert.equal((await (await query()).json()).status.ready, true)
    await api(runtime.env, '/admin/device-token', undefined, admin, 'DELETE')
    assert.equal((await (await query()).json()).status.ready, false)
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
  await pool.setSafetyConfig({ limitChat: true })
  const waits: number[] = []
  const options = {
    keepaliveStaggerRangeMs: [1000, 3000] as const, siteTurnGapMs: 0, random: () => 0.5,
    sleep: async (ms: number) => { waits.push(ms) },
  }
  const first = await refreshExpiringCredentials(env, now, options)
  assert.deepEqual(first.executedUids, ['fake-urgent', UID[0]])
  assert.equal(first.deferred, 2)
  assert.deepEqual(waits, [2000])
  await pool.setSafetyConfig({ limitChat: false })
  const second = await refreshExpiringCredentials(env, now, options)
  assert.deepEqual(second.executedUids, UID.slice(1))
  assert.equal(second.deferred, 0)
  assert.deepEqual(waits, [2000, 2000])
})

test('保守模式每轮仅预热一个国内账号，关闭后恢复原有上限', async (t) => {
  const { env, pool, seed } = fixture(t)
  const now = Date.now()
  await seed(UID, now)
  await pool.setSafetyConfig({ limitChat: true })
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
  await pool.setSafetyConfig({ limitChat: false })
  assert.deepEqual(await runWarmBalanceSweep(env, options), { refreshed: 2, failed: 0, skipped: 1, aborted: false })
  assert.equal(calls, 3)
})

test('定时计划启动名额并发互斥，未获名额时保留完整队列，到期可再取', async (t) => {
  const { pool, seed, db, taskRunnerNamespace, accountPoolNamespace } = fixture(t)
  await seed()
  const uid = UID[0]
  const now = Date.now()
  assert.equal(await pool.reserveBuddyTaskStart(now), 0)
  await pool.setSafetyConfig({ limitChat: true })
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
    await pool.setSafetyConfig({ limitChat: false })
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
  const accounts = await pool.listAccounts('cn', Date.now())
  assert.equal(accounts.filter(a => a.needsRelogin && a.refreshRevoked && a.nonRenewable).length, 3)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  assert.equal(await pool.buddyPausedUntil(), 0)
})

test('内层重试逐次占用 6 RPM 名额，HTTP 和 SSE 均在超额时返回 429', async (t) => {
  for (const [mode, used] of [['HTTP', 5], ['SSE', 4]] as const) {
    const { env, pool, seed } = fixture(t)
    await seed([UID[0]])
    await pool.setSafetyConfig({ limitChat: true })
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
    assert.ok(result.buddyLimitUntil! > Date.now())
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
      ['No invalid_grant detected', false],
      ['not refresh_token_revoked', false],
      ['not refresh_token_expired', false],
      ['without refresh_token_revoked', false],
      ['never invalid_grant', false],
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, true)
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
    assert.ok((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active)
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
    const gate = await pool.sessionDeadCircuitStatus('buddy', Date.now())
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, true)
})

test('余额诊断中提到吊销但业务消息缺失，不能确认 12153', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  globalThis.fetch = async () => Response.json({
    code: 12153, data: { previousError: 'invalid_grant' },
  }, { status: 401 })
  const result = await runWarmBalanceSweep(env, { gapMs: 0 })
  assert.equal(result.failed, 3)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 1)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
  assert.ok((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active)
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
    assert.ok((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, path)
    const remaining = (await pool.listAccounts('cn', Date.now())).find(a => !a.needsRelogin)!
    await pool.clearSessionDeadCircuit('buddy')
    await pool.noteBuddyRevocation(remaining.uid, Date.now() - 10)
    globalThis.fetch = async () => Response.json({ data: { models: [{ id: 'fake-success' }] } })
    await api(env, path)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0, path)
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 1, path)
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
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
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
      const gate = await pool.sessionDeadCircuitStatus('buddy', Date.now())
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
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, mismatch ? 0 : 1)
  }
})

test('A1 历史键与正文 UID 不同，定时续期成功与吊销均只作用于实际存储键', async (t) => {
  for (const revoke of [false, true]) {
    const { env, pool, persisted } = fixture(t)
    const now = Date.now()
    const bare = UID[0]
    const key = 'workbuddy:' + bare
    const old = { ...fakeCred(bare, now), provider: 'workbuddy' }
    await pool.createAccount({ uid: key, realm: 'cn', provider: 'workbuddy', nickname: '' }, now)
    await pool.putCredential(key, old, now)
    if (revoke) {
      await pool.createAccount({ uid: bare, realm: 'cn', provider: 'buddy', nickname: '' }, now)
      await pool.putCredential(bare, { ...old, expiresAt: now + 86_400_000 }, now)
    }
    const seen: string[] = []
    globalThis.fetch = async (_, init) => {
      seen.push(new Headers(init?.headers).get('X-User-Id')!)
      return revoke ? revoked() : renewed(fakeJwt(bare))
    }
    const result = await refreshExpiringCredentials(env, now, { urgentGapMs: 0 })
    assert.deepEqual(result.executedUids, [key])
    assert.deepEqual(seen, [bare])
    assert.equal(result.refreshed, revoke ? 0 : 1)
    assert.equal((await persisted(key)).accessToken, revoke ? old.accessToken : fakeJwt(bare))
    assert.equal(!!(await pool.getAccount(key))?.refreshRevoked, revoke)
    assert.ok(!(await pool.getAccount(bare))?.needsRelogin)
    if (revoke) assert.equal((await persisted(bare)).accessToken, old.accessToken)
  }
})

test('A2 缺少 attemptId 的旧国内授权在两个轮询入口均失效，不换票也不改写凭据', async (t) => {
  const { env, seed, pool, persisted } = fixture(t)
  const state = 'fake-legacy-state'
  const now = Date.now()
  await pool.saveLoginSession(state, { kind: 'buddy', realm: 'cn', provider: 'buddy', createdAt: now }, now + 60_000)
  await seed([UID[0]], now)
  const results = await Promise.all([LOGIN, PROVIDERS].map(path => api(env, path + '/poll?state=' + state)))
  for (const response of results) {
    assert.equal(response.status, 409)
    assert.match((await response.json()).error.message, /重新发起/)
  }
  assert.deepEqual(await persisted(UID[0]), fakeCred(UID[0], now))
})

test('A3 同名国内历史键和国际键的密文、缓存、续期版本、枚举及删除分片隔离', async (t) => {
  const { env, pool, accountPoolNamespace, persisted } = fixture(t)
  const intl = accountPoolNamespace.get('global')
  const uid = 'workbuddy:' + UID[0]
  const now = Date.now()
  const cn = fakeCred(UID[0], now)
  const foreign = { ...cn, provider: 'workbuddy', accessToken: 'fake-foreign', extras: { realm: 'global' } }
  await pool.createAccount({ uid, realm: 'cn', provider: 'buddy', nickname: '' }, now)
  await pool.putCredential(uid, cn, now)
  const version = await pool.buddyCredentialVersion(uid, cn.accessToken, cn.refreshToken)
  await intl.createAccount({ uid, realm: 'global', provider: 'workbuddy', nickname: '' }, now)
  await intl.putCredential(uid, foreign, now + 100)
  assert.equal(await pool.buddyCredentialVersion(uid, cn.accessToken, cn.refreshToken), version)
  assert.equal(await pool.buddyCredentialVersion(uid, foreign.accessToken, foreign.refreshToken), null)
  assert.equal(await intl.buddyCredentialVersion(uid, foreign.accessToken, foreign.refreshToken), null)
  globalThis.fetch = async () => renewed('fake-changed-cn')
  const next = await refreshWithSingleflight(bindBuddy(env), uid, cn, AbortSignal.timeout(1000))
  await pool.putCredential(uid, next, now + 200)
  assert.equal((await persisted(uid)).accessToken, 'fake-changed-cn')
  assert.deepEqual(await persisted(uid, 'global'), foreign)
  await pool.removeCredential(uid)
  assert.equal(await pool.getCredential(uid), undefined)
  assert.deepEqual(await pool.listCredentialUids(), [])
  assert.deepEqual(await intl.listCredentialUids(), [uid])
  assert.deepEqual(await intl.getCredential(uid), foreign)
})

test('A3 旧单列库重启只迁移唯一归属，双分片歧义保留密文隔离，重复启动幂等', async (t) => {
  const dir = mkdtempSync('.build/realm-')
  const file = dir + '/fake.db'
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { db, seed, accountPoolNamespace } = fixture(t, file)
  const now = Date.now()
  const [cn, other, conflict] = UID
  await seed([cn, conflict], now)
  const intl = accountPoolNamespace.get('global')
  for (const uid of [other, conflict]) {
    await intl.createAccount({ uid, realm: 'global', provider: 'workbuddy', nickname: '' }, now)
  }
  const foreign = { ...fakeCred(other, now), provider: 'workbuddy', extras: { realm: 'global' } }
  await intl.putCredential(other, foreign, now)
  db.exec(`ALTER TABLE credentials RENAME TO tmp_creds;
    CREATE TABLE credentials (uid TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO credentials SELECT uid,ciphertext,updated_at FROM tmp_creds; DROP TABLE tmp_creds;`)
  db.close()
  for (let i = 0; i < 2; i++) {
    const runtime = createNodeRuntime(file)
    try {
      const local = runtime.accountPoolNamespace.get('cn')
      const global = runtime.accountPoolNamespace.get('global')
      assert.deepEqual(await local.getCredential(cn), fakeCred(cn, now))
      assert.deepEqual(await global.getCredential(other), foreign)
      assert.equal(await local.getCredential(other), undefined)
      assert.equal(await global.getCredential(cn), undefined)
      assert.equal(await global.getCredential(conflict), undefined)
      assert.equal(await local.getCredential(conflict), undefined)
      assert.equal(runtime.db.prepare('SELECT uid FROM credentials_unassigned').get()?.uid, conflict)
    } finally {
      runtime.db.close()
    }
  }
})

test('A4 手动签到续期撞上重登时停止重签，旧 extras 不改变新版本', async (t) => {
  const { pool, seed, env, persisted } = fixture(t)
  const uid = UID[0]
  const now = Date.now()
  await seed([uid], now)
  const old = { ...fakeCred(uid, now), extras: { realm: 'cn', enterpriseId: 'fake-old-enterprise' } }
  const fresh = { ...old, accessToken: 'fake-new-login', extras: { realm: 'cn', enterpriseId: 'fake-new-enterprise' } }
  await pool.putCredential(uid, old, now)
  const version = await pool.buddyCredentialVersion(uid, old.accessToken, old.refreshToken, old.extras.enterpriseId)
  assert.ok(version)
  let newVersion: string | null = null
  let checkins = 0
  globalThis.fetch = async (url) => {
    if (!String(url).endsWith('/token/refresh')) {
      checkins++
      return Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
    }
    await pool.putCredential(uid, fresh, now)
    newVersion = await pool.buddyCredentialVersion(uid, fresh.accessToken, fresh.refreshToken, fresh.extras.enterpriseId)
    return renewed()
  }
  const body = await (await api(env, '/admin/checkin/all', { realm: 'cn', provider: 'buddy' })).json()
  assert.ok(newVersion)
  assert.equal(checkins, 1)
  assert.equal(body.ok, 0)
  assert.match(body.results[0].detail, /旧版本/)
  assert.equal(await pool.patchCredentialExtras(uid, old.extras, now, version), false)
  assert.deepEqual(await persisted(uid), fresh)
  assert.equal(await pool.buddyCredentialVersion(uid, fresh.accessToken, fresh.refreshToken, fresh.extras.enterpriseId), newVersion)
})

for (const manual of [true, false]) for (const revoke of [false, true]) {
  test('A-R3 ' + (manual ? '手动签到' : '定时续期') + '仅替换企业 ID，旧续期' +
    (revoke ? '吊销不能处罚新凭据' : '成功不能覆盖新凭据'), async (t) => {
    // 分别覆盖旧请求尚未发出和已经在途的情况，含国内旧名导入的前缀存储键。
    for (const provider of ['buddy', 'workbuddy']) for (const inFlight of [false, true]) {
      const { env, pool, seed, persisted } = fixture(t)
      const now = Date.now()
      const cred = fakeCred(UID[1], now)
      const key = provider === 'buddy' ? cred.uid : 'workbuddy:' + cred.uid
      if (!manual) await seed([UID[0]], now)
      const submit = async (enterpriseId: string) => {
        const response = await api(env, '/admin/import', { provider, accounts: [
          { ...cred, provider, domain: 'www.workbuddy.cn', realm: 'cn', enterpriseId },
        ] })
        assert.equal((await response.json()).imported[0].uid, key)
        return pool.buddyCredentialVersion(key, cred.accessToken, cred.refreshToken, enterpriseId)
      }
      const first = await submit('fake-first')
      const original = await persisted(key)
      let second: string | null = null
      const replace = async () => { second = await submit('fake-second') }
      let checkins = 0
      const sent: Array<string | null> = []
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/daily-checkin')) {
          if (++checkins === 1 && !inFlight) await replace()
          return Response.json({ code: 401, msg: 'Unauthorized' }, { status: 401 })
        }
        const headers = new Headers(init?.headers)
        if (headers.get('x-user-id') === UID[0]) return renewed('fake-other')
        sent.push(headers.get('x-enterprise-id'))
        if (inFlight) await replace()
        return revoke ? revoked() : renewed()
      }
      if (manual) {
        const res = await api(env, '/admin/checkin/all', { realm: 'cn', provider: 'buddy' })
        assert.equal((await res.json()).ok, 0)
        assert.equal(checkins, 1)
      } else {
        const result = await refreshExpiringCredentials(env, now, {
          urgentGapMs: 1, sleep: async () => { if (!inFlight) await replace() },
        })
        assert.deepEqual(result.executedUids, [UID[0], key])
        assert.equal(result.refreshed, 1)
      }
      assert.deepEqual(sent, inFlight ? ['fake-first'] : [])
      assert.ok(first && second && second !== first)
      assert.equal(await pool.buddyCredentialVersion(key, cred.accessToken, cred.refreshToken, 'fake-first'), null)
      assert.equal(await pool.buddyCredentialVersion(key, cred.accessToken, cred.refreshToken, 'fake-second'), second)
      await assert.rejects(pool.putCredential(key, { ...original, refreshOfVersion: first }, now), /旧版本/)
      assert.deepEqual(await persisted(key), { ...original, extras: { ...original.extras, enterpriseId: 'fake-second' } })
      const state = await pool.getAccount(key)
      assert.ok(state && !state.needsRelogin && !state.refreshRevoked && !state.nonRenewable && !state.refreshBackoffUntil)
      assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
    }
  })
}

test('B1 buddy: 导入账号的三种管理操作、出站请求和过期占位共用裸 UID', async (t) => {
  const { env } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const uid = 'buddy:' + UID[0]
  const imported = await api(env, '/admin/import', { provider: 'buddy', accounts: [{ ...fakeCred(uid, now), realm: 'cn' }] })
  assert.equal((await imported.json()).imported[0].uid, uid)
  const path = '/admin/accounts/' + encodeURIComponent(uid) + '/device-token'
  const bare = '/admin/accounts/' + UID[0] + '/device-token'
  const header = () => referenceChatHeaders({ uid, accessToken: 'fake-access' })['X-Device-Token']
  await api(env, '/admin/device-token', { token: 'fake-shared' }, admin, 'PUT')
  for (const target of [path, bare]) {
    assert.equal((await api(env, target, { token: 'fake-local', ttl_seconds: 1 }, admin, 'PUT')).status, 200)
    assert.equal(header(), 'fake-local')
    assert.equal((await (await api(env, path)).json()).status.ready, true)
    now += 1000
    assert.equal(header(), undefined)
    assert.equal((await (await api(env, path)).json()).status.expired, true)
    assert.equal((await api(env, path, undefined, admin, 'DELETE')).status, 200)
    assert.equal(header(), 'fake-shared')
  }
  assert.equal((await api(env, path + '?realm=global')).status, 400)
})

test('B2 国内按号推送及占位不阻断国际文件，删除国际账号不清除国内占位', async (t) => {
  const { seed, env, accountPoolNamespace } = fixture(t)
  const bare = UID[0]
  const uid = 'workbuddy:' + bare
  const now = Date.now()
  await seed([bare], now)
  await accountPoolNamespace.get('global').createAccount({ uid, realm: 'global', provider: 'workbuddy', nickname: '' }, now)
  configureDeviceTokenEnv({ intlEnabled: true })
  registerDeviceTokenFileReader(() => ({ token: 'fake-file', updatedAt: now }))
  pushDeviceToken('fake-cn', { uid: bare, now, ttlSeconds: 1 })
  for (const time of [now, now + 1000]) {
    assert.equal(resolveDeviceToken({ realm: 'global', uid, now: time }), 'fake-file')
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: bare, now: time }), time === now ? 'fake-cn' : undefined)
  }
  assert.equal((await api(env, '/admin/accounts/remove', { uid, realm: 'global', confirm: true })).status, 200)
  assert.equal(getDeviceTokenStatus(now + 1000, bare).expired, true)
  assert.equal(resolveDeviceToken({ uid: bare, now: now + 1000 }), undefined)
})

test('B3 国内授权发起与轮询按指定 UID 解析，过期停发，未指定沿用全局', async (t) => {
  const { env } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const seen: Array<string | null> = []
  const uid = UID[0]
  pushDeviceToken('fake-shared', { now })
  pushDeviceToken('fake-local', { uid, ttlSeconds: 2, now })
  for (const [i, target] of [uid, uid, undefined].entries()) {
    const state = 'fake-target-state-' + i
    globalThis.fetch = async (url, init) => {
      seen.push(new Headers(init?.headers).get('X-Device-Token'))
      return String(url).includes('/auth/state') ? fakeLoginStart(state) : Response.json({ code: 1 })
    }
    assert.equal((await api(env, LOGIN + '/start', { provider: 'buddy', uid: target })).status, 200)
    assert.equal((await api(env, PROVIDERS + '/poll?state=' + state)).status, 200)
    now += 2000
  }
  assert.deepEqual(seen, ['fake-local', 'fake-local', null, null, 'fake-shared', 'fake-shared'])
})

test('B5 Node 重装无静态配置后首次 HTTP 前预热绝不沿用旧值', async (t) => {
  const { env, seed } = fixture(t)
  await seed([UID[0]])
  const first = installNodeDeviceTokenRuntime({ ...env, DEVICE_TOKEN: 'fake-runtime-one' })
  assert.equal(resolveDeviceToken(), 'fake-runtime-one')
  first.dispose()
  assert.equal(resolveDeviceToken(), undefined)
  configureDeviceTokenEnv({ staticToken: 'fake-residual' })
  delete env.DEVICE_TOKEN
  const second = installNodeDeviceTokenRuntime(env)
  t.after(second.dispose)
  const sent: Array<string | null> = []
  globalThis.fetch = async (_, init) => {
    sent.push(new Headers(init?.headers).get('X-Device-Token'))
    return Response.json({ code: 0, data: { Response: { Data: { Accounts: [] } } } })
  }
  await runWarmBalanceSweep(env, { gapMs: 0 })
  assert.deepEqual(sent, [null])
})

function fakeCompletion(finish = 'stop', text = 'fake-result') {
  const frames = [{ role: 'assistant', content: text }, {}].map((delta, i) => ({
    id: 'fake-completion', object: 'chat.completion.chunk', model: 'fake-model',
    choices: [{ index: 0, delta, finish_reason: i === 0 ? null : finish }],
  }))
  return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function revokedSse() {
  return new Response('data: {"error":{"code":12153,"message":"invalid_grant"}}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

test('C1 否定式 12153 不计吊销、不隔离账号、不触发池级熔断', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  const samples = ['No invalid_grant detected', 'not refresh_token_revoked', 'not refresh_token_expired']
  let i = 0
  globalThis.fetch = async () => Response.json({ code: 12153, msg: samples[i++] }, { status: 401 })
  await refreshExpiringCredentials(env, Date.now(), { urgentGapMs: 0 })
  assert.equal(i, 3)
  assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  assert.ok((await pool.listAccounts('cn', Date.now())).every(a => !a.needsRelogin && a.refreshBackoffUntil))
})

test('C2 普通文本、HTML 和嵌套历史信封只供通用分类，两个对话入口均不误熔断', async (t) => {
  const history = '{"code":12153,"msg":"invalid_grant"}'
  const samples = ['Unauthorized. Previous error: ' + history, '<html>' + history + '</html>',
    JSON.stringify({ body: history }), JSON.stringify({ code: 0, data: JSON.parse(history) })]
  for (const raw of samples) assert.equal(isRevokedBuddyResponse(raw), false)
  assert.equal(isRevokedBuddyResponse('event: error\ndata: ' + history + '\n\n'), true)
  for (const viaProvider of [false, true]) {
    for (const status of [401, 403]) {
      const { env, seed, pool } = fixture(t)
      await seed()
      const raw = samples[status === 401 ? 0 : 1]
      assert.equal(classify(status, raw).code, 12153)
      let calls = 0
      globalThis.fetch = async () => { calls++; return new Response(raw, { status }) }
      const result = await chat(env, viaProvider)
      await result.response.text()
      assert.ok(calls > 0)
      assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
      assert.ok((await pool.listAccounts('cn', Date.now())).every(a => !a.refreshRevoked && !a.needsRelogin))
    }
  }
})

for (const stream of [false, true]) {
  test('C3 ' + (stream ? '流式' : '非流式') + '首帧因临时待重登未自愈，结算不能二次清掉原命中', async (t) => {
    const { env, seed, pool } = fixture(t)
    const uid = UID[0]
    await seed([uid])
    await pool.noteBuddyRevocation(uid, Date.now() - 1000)
    globalThis.fetch = async () => {
      await pool.markNeedsRelogin(uid, '模拟临时退避', Date.now())
      return fakeCompletion()
    }
    const response = await api(env, '/v1/chat/completions', {
      model: 'buddy/fake-model', stream, messages: [{ role: 'user', content: '测试' }],
    })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /fake-result/)
    const state = await pool.getAccount(uid)
    assert.equal(state?.successCount, 1)
    assert.ok(!state?.needsRelogin)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 1)
    // 后续真正独立的一次成功才允许自愈。
    globalThis.fetch = async () => fakeCompletion()
    await (await chat(env)).response.text()
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  })
}

test('C4 媒体及音频在截断前提取业务消息，明确吊销可识别，长诊断和旧错误不参与', async (t) => {
  const { env } = fixture(t)
  const ctx = { uid: UID[0], accessToken: 'fake-access', realm: 'cn' }
  const data = { previousError: 'invalid_grant', log: 'fake-log'.repeat(300) }
  for (const [business, terminal] of [[{}, false], [{ msg: 'timeout' }, false],
    [{ message: 'Session has been revoked' }, true], [{ error: { message: 'invalid_grant' } }, true]] as const) {
    globalThis.fetch = async () => Response.json({ code: 12153, data, ...business }, { status: 401 })
    for (const request of [() => webSearch(ctx, env, { query: 'fake' }),
      () => speechToPcm(ctx, env, { text: 'fake', voice: 'fake' })]) {
      await assert.rejects(request(), (err: unknown) => {
        assert.ok(err instanceof UpstreamError)
        assert.equal(err.detail.length, 600)
        assert.equal(isRefreshRevokedError(err), terminal)
        assert.equal(isConfirmedBuddyRevocation(err.code, err), terminal)
        return true
      })
    }
  }
})

test('C5 聚合余额探测连续两号明确吊销即停，其他健康渠道仍可返回结果', async (t) => {
  const { send, pool, seed, calls } = await limitedRoutes(t)
  await seed(UID.slice(1))
  const downstream = globalThis.fetch
  const touched = new Set<string>()
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/get-user-resource') && !url.hostname.endsWith('workbuddy.ai')) {
      touched.add(new Headers(init?.headers).get('authorization')!)
      return revoked()
    }
    return downstream(input, init)
  }
  const res = await send('aggregate/fake-group', false)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /fake-ok/)
  assert.equal(touched.size, 2)
  assert.ok(calls.includes('国际版'))
  assert.ok(await pool.buddyPausedUntil())
  assert.equal((await pool.listAccounts('cn', Date.now())).filter(a => a.refreshRevoked).length, 2)
})

for (const sse of [false, true]) {
  test('C6 ' + (sse ? 'SSE' : 'HTTP') + ' 内层重试和两条自动续写路径丢弃错误前均确认吊销', async (t) => {
    for (const mode of ['内层重试', '主路径续写', '供应商续写']) {
      const { env, pool, seed } = fixture(t)
      const uid = UID[0]
      await seed([uid, UID[1]])
      await pool.noteBuddyRevocation(UID[1], Date.now() - 1, '模拟此前吊销')
      env.AUTO_CONTINUATION = 'true'
      let calls = 0
      globalThis.fetch = async () => {
        if (++calls === 1) return mode === '内层重试'
          ? Response.json({ code: '11-128', msg: 'unapproved channel' }, { status: 400 })
          : fakeCompletion('length', 'fake-first-segment'.repeat(100))
        return sse ? revokedSse() : revoked()
      }
      const { response } = await chat(env, mode === '供应商续写')
      const text = await response.text()
      if (mode !== '内层重试') {
        assert.equal(response.status, 200, mode)
        assert.match(text, /fake-first-segment/)
        assert.doesNotMatch(text, /invalid_grant/)
      } else {
        assert.equal(response.status, 503)
        assert.ok(Number(response.headers.get('Retry-After')) > 0)
      }
      assert.equal(calls, 2, mode)
      assert.ok((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, mode)
      assert.equal((await pool.getAccount(uid))?.refreshRevoked, true, mode)
    }
  })
}

test('C7 媒体 HTTP 触发熔断和已熔断均返回 503、业务类型与精确剩余秒数', async (t) => {
  const { env, pool, seed } = fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await seed()
  let calls = 0
  globalThis.fetch = async () => { calls++; return revoked() }
  for (const [path, seconds] of [['/v1/search', '120'], ['/v1/audio/speech', '113']] as const) {
    const response = await api(env, path, { realm: 'cn', query: 'fake', input: 'fake' })
    const body = await response.json()
    assert.equal(response.status, 503, JSON.stringify(body))
    assert.equal(body.error.type, 'session_dead_circuit_open')
    assert.equal(response.headers.get('Retry-After'), seconds)
    assert.equal(calls, 2)
    now += 7500
  }
  assert.ok(await pool.buddyPausedUntil())
})

test('C8 单号测活锁定国内 UID 和分片，禁用、错渠道、普通指定请求均不能代测解锁', async (t) => {
  const { env, pool, seed, accountPoolNamespace } = fixture(t)
  const [a, b, c] = UID
  await seed()
  const intl = accountPoolNamespace.get('global')
  const foreign = 'workbuddy:fake-foreign'
  await intl.createAccount({ uid: foreign, realm: 'global', provider: 'workbuddy', nickname: '' }, Date.now())
  await intl.putCredential(foreign, { ...fakeCred(foreign, Date.now()), provider: 'workbuddy', extras: { realm: 'global' } }, Date.now())
  await pool.setRoutingConfig({ cnFailoverProviders: ['workbuddy'], intlToCnFailover: true })
  await pool.noteBuddyRevocation(a, Date.now() - 2000, '模拟吊销')
  await pool.noteBuddyRevocation(b, Date.now() - 1000, '模拟吊销')
  const seen: string[] = []
  globalThis.fetch = async (input, init) => {
    seen.push(new URL(String(input)).hostname + '/' + new Headers(init?.headers).get('authorization'))
    return fakeCompletion()
  }
  const probe = async (uid: string, model?: string) =>
    (await (await api(env, '/admin/accounts/probe', { realm: 'cn', uid, model })).json()).results[0]
  assert.equal((await probe(a)).ok, false)
  assert.equal((await probe(c, 'workbuddy/fake-model')).ok, false)
  const pinned = new Request('https://fake.invalid/v1/chat/completions', {
    method: 'POST', headers: { 'x-flr-account': c },
    body: JSON.stringify({ model: 'buddy/fake-model', messages: [{ role: 'user', content: '测试' }] }),
  })
  assert.equal((await handleChatCompletions(pinned, env)).response.status, 503)
  assert.deepEqual(seen, [])
  assert.ok(await pool.buddyPausedUntil())
  const result = await probe(c)
  assert.equal(result.verdict, 'healthy', result.detail)
  assert.deepEqual(seen, ['fake-upstream.invalid/Bearer fake-access-' + c])
  assert.equal(await pool.buddyPausedUntil(), 0)
})

test('A4 在 extras 加密期间已更换同分片密文，最终版本检查拒写且旧缓存不命中', async (t) => {
  const { env, seed, pool, persisted, db } = fixture(t)
  const uid = UID[0]
  const now = Date.now()
  const initial = fakeCred(uid, now)
  await seed([uid], now)
  const version = await pool.buddyCredentialVersion(uid, initial.accessToken, initial.refreshToken)
  const next = { ...initial, accessToken: 'fake-replaced', extras: { enterpriseId: 'fake-latest' } }
  const ciphertext = await encryptCredential(env.CREDENTIAL_KEY!, next)
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
  // 模拟另一个写入方在 Web Crypto 让出执行权时完成提交。
  t.mock.method(crypto.subtle, 'encrypt', async (...args: Parameters<typeof encrypt>) => {
    const result = await encrypt(...args)
    db.prepare("UPDATE credentials SET ciphertext=? WHERE realm='cn' AND uid=?").run(ciphertext, uid)
    return result
  })
  assert.equal(await pool.patchCredentialExtras(uid, { enterpriseId: 'fake-stale' }, now, version), false)
  assert.deepEqual(await persisted(uid), next)
  assert.equal(await pool.buddyCredentialVersion(uid, initial.accessToken, initial.refreshToken), null)
  assert.deepEqual(await pool.getCredential(uid), next)
})

test('A3 管理导入允许同键分片共存，拒绝分片或供应商归属冲突的覆盖', async (t) => {
  const { env, pool, persisted } = fixture(t)
  const bare = UID[0]
  const uid = 'workbuddy:' + bare
  const submit = async (provider: string, realm: string, id: string, accessToken: string) => {
    const response = await api(env, '/admin/import', { provider, accounts: [
      { ...fakeCred(id, Date.now()), provider, realm, accessToken },
    ] })
    return response.json()
  }
  assert.equal((await submit('buddy', 'cn', uid, 'fake-cn')).imported.length, 1)
  assert.equal((await submit('workbuddy', 'global', bare, 'fake-intl')).imported.length, 1)
  assert.equal((await submit('buddy', 'global', uid, 'fake-wrong')).skipped.length, 1)
  assert.equal((await submit('workbuddy', 'cn', bare, 'fake-wrong')).skipped.length, 1)
  assert.equal((await persisted(uid)).accessToken, 'fake-cn')
  assert.equal((await persisted(uid, 'global')).accessToken, 'fake-intl')
  assert.equal((await pool.getAccount(uid))?.provider, 'buddy')
  assert.equal((await api(env, '/admin/accounts/probe', { uid })).status, 400)
})

for (const revokedLate of [false, true]) {
  test('A-R1 空库列举后导入国内旧名，迟到续期' + (revokedLate ? '吊销' : '成功') + '不改变重新导入的凭据', async (t) => {
    const { env, pool, persisted } = fixture(t)
    const now = Date.now()
    const bare = UID[0]
    const key = 'workbuddy:' + bare
    const submit = async (accessToken: string) => {
      const response = await api(env, '/admin/import', { provider: 'workbuddy', accounts: [
        { ...fakeCred(bare, now), provider: 'workbuddy', accessToken, realm: 'cn', domain: 'www.workbuddy.cn' },
      ] })
      assert.equal(response.status, 200)
      const [row] = (await response.json()).imported
      assert.equal(row.uid, key)
      assert.equal(row.provider, 'buddy')
    }
    assert.equal((await api(env, '/admin/accounts?realm=cn')).status, 200)
    await submit('fake-initial')
    const sent = Promise.withResolvers<string>()
    const late = Promise.withResolvers<Response>()
    globalThis.fetch = async (_, init) => {
      sent.resolve(new Headers(init?.headers).get('X-Domain')!)
      return late.promise
    }
    const job = refreshExpiringCredentials(env, now, { urgentGapMs: 0 })
    try {
      assert.equal(await sent.promise, 'www.workbuddy.cn')
      await submit('fake-reimport')
    } finally {
      late.resolve(revokedLate ? revoked() : renewed('fake-late'))
    }
    assert.equal((await job).refreshed, 0)
    assert.equal((await persisted(key)).accessToken, 'fake-reimport')
    assert.equal((await persisted(key)).provider, 'buddy')
    const state = await pool.getAccount(key)
    assert.ok(state && state.provider === 'buddy' && !state.refreshRevoked && !state.needsRelogin)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  })
}

test('A-R1 已设旧迁移标志仍补迁单读和列表中的漏迁账号，国际域名保留', async (t) => {
  const { db, pool, seed } = fixture(t)
  const now = Date.now()
  await seed()
  db.exec("INSERT OR REPLACE INTO system_kv(prefix,key,value) VALUES('account_pool:cn','buddyIdMigrated','true')")
  for (const uid of UID) {
    const state = await pool.getAccount(uid)
    await pool.upsertAccount({ ...state!, provider: 'workbuddy' }, now)
    await pool.putCredential(uid, { ...fakeCred(uid, now), provider: 'workbuddy',
      extras: { domain: uid === UID[2] ? 'www.workbuddy.ai' : 'www.workbuddy.cn' } }, now)
  }
  assert.equal((await pool.getAccount(UID[0]))?.provider, 'buddy')
  for (let round = 0; round < 2; round++) {
    const accounts = await pool.listAccounts('cn', now)
    assert.deepEqual(accounts.map(a => a.provider), ['buddy', 'buddy', 'workbuddy'])
  }
  const created = await pool.createAccount({ uid: 'fake-new-legacy', provider: 'workbuddy', realm: 'cn', nickname: '' }, now)
  assert.equal(created.provider, 'buddy')
})

for (const [sameAccess, sameRefresh] of [[true, false], [false, true], [false, false], [true, true]]) {
  test('A-R2 续期快照隔离，access 相同=' + sameAccess + '，refresh 相同=' + sameRefresh, async (t) => {
    fixture(t)
    const uid = 'workbuddy:' + UID[0]
    const old = { ...fakeCred(UID[0], NOW), provider: 'workbuddy', extras: { realm: 'global', enterpriseId: 'fake-one' } }
    const next = { ...old, accessToken: sameAccess ? old.accessToken : 'fake-access-next',
      refreshToken: sameRefresh ? old.refreshToken : 'fake-refresh-next' }
    let calls = 0
    globalThis.fetch = async () => renewed('fake-result-' + ++calls)
    const signal = AbortSignal.timeout(3000)
    // 同一变体的旧记录也可能位于不同物理分片。显式分片优先于正文里的旧值。
    const refresh = (cred: ProviderCredential, realm: string) =>
      refreshWithSingleflight(workbuddyProvider, uid, cred, signal, realm)
    const [a, b, repeat] = await Promise.all([refresh(old, 'cn'), refresh(next, 'global'), refresh(old, 'cn')])
    assert.equal(calls, 2)
    assert.notEqual(a.accessToken, b.accessToken)
    assert.deepEqual(repeat, a)
    assert.deepEqual(await refresh(old, 'cn'), a)
    assert.deepEqual(await refresh(next, 'global'), b)
    resetRefreshSingleflightForTest()
    assert.deepEqual(await refresh(old, 'cn'), a)
    assert.deepEqual(await refresh(next, 'global'), b)
    assert.equal(calls, 2)
    if (!sameAccess || !sameRefresh) {
      assert.notEqual((await refresh(old, 'global')).accessToken, b.accessToken)
      assert.equal(calls, 3)
    }
    const changed = await refresh({ ...next, extras: { ...next.extras, enterpriseId: 'fake-two' } }, 'global')
    assert.equal(changed.extras.enterpriseId, 'fake-two')
    assert.notEqual(changed.accessToken, b.accessToken)
  })
}

test('A-R2 同键两分片定时续期分别保留企业信息与实际所属域', async (t) => {
  const { env, persisted } = fixture(t)
  const now = Date.now()
  const bare = UID[0]
  const uid = 'workbuddy:' + bare
  for (const realm of ['cn', 'global']) {
    const response = await api(env, '/admin/import', { provider: 'workbuddy', accounts: [
      { ...fakeCred(bare, now), realm, domain: realm === 'cn' ? 'www.workbuddy.cn' : 'www.workbuddy.ai',
        enterpriseId: 'fake-' + realm },
    ] })
    assert.equal(response.status, 200)
  }
  const seen: string[] = []
  globalThis.fetch = async (_, init) => {
    const h = new Headers(init?.headers)
    seen.push(h.get('x-domain') + '/' + h.get('x-enterprise-id'))
    return renewed('fake-new-' + h.get('x-enterprise-id'))
  }
  assert.equal((await refreshExpiringCredentials(env, now, { urgentGapMs: 0 })).refreshed, 2)
  assert.deepEqual(seen, ['www.workbuddy.cn/fake-cn', 'www.workbuddy.ai/fake-global'])
  for (const realm of ['cn', 'global']) {
    const saved = await persisted(uid, realm)
    assert.equal(saved.extras.enterpriseId, 'fake-' + realm)
    assert.equal(saved.accessToken, 'fake-new-fake-' + realm)
  }
})

test('B-R1 历史国内键的补偿、任务扫描签到和任务余额均使用国内分片并遵守按号停发', async (t) => {
  const { env, seed } = fixture(t)
  const uid = 'workbuddy:' + UID[0]
  const now = Date.now()
  await seed([uid], now)
  env.DEVICE_TOKEN_INTL = 'true'
  pushDeviceToken('fake-global')
  pushDeviceToken('fake-expired', { uid: UID[0], now: now - 2000, ttlSeconds: 1 })
  const seen: Array<[string, string | null, string | null]> = []
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname
    const headers = new Headers(init?.headers)
    if (!path.endsWith('/tasks')) {
      assert.equal(headers.get('x-user-id'), UID[0], path)
      seen.push([path, headers.get('x-domain'), headers.get('x-device-token')])
    }
    return Response.json({ code: 0, data: { active: true, tasks: [], today_checked_in: true, Response: { Data: { Accounts: [] } } } })
  }
  assert.equal((await api(env, '/admin/compensation?realm=cn')).status, 200)
  assert.equal((await api(env, '/admin/compensation/claim', { realm: 'cn', uids: [uid] })).status, 200)
  const scan = await api(env, '/admin/tasks/scan', { realm: 'cn' })
  assert.equal((await scan.json()).accounts[0].checkin.checkedIn, true)
  const result = await executeAction({ code: 'balance', action: 'balance', delayMs: 0 },
    { uid, realm: 'cn', accessToken: 'fake-account', nickname: '', now }, env)
  assert.ok(result.ok, result.detail)
  assert.equal(seen.length, 5)
  assert.ok(seen[3][0].endsWith('/checkin-activity-status'))
  assert.ok(seen[4][0].endsWith('/get-user-resource'))
  for (const [path, domain, token] of seen) {
    assert.equal(domain, 'www.workbuddy.cn', path)
    assert.equal(token, null, path)
  }
  assert.equal(resolveDeviceToken({ realm: 'global', uid }), 'fake-global')
})

for (const prefix of ['buddy:', 'workbuddy:']) {
  test('B-R2 仅存 ' + prefix + ' 键时另一前缀可读写清理，跨分片及多键冲突拒绝操作', async (t) => {
    const { env, seed, accountPoolNamespace } = fixture(t)
    const bare = UID[0]
    const key = prefix + bare
    const other = (prefix === 'buddy:' ? 'workbuddy:' : 'buddy:') + bare
    const path = '/admin/accounts/' + encodeURIComponent(other) + '/device-token'
    await seed([key])
    assert.equal((await api(env, path, { token: 'fake-alias' }, admin, 'PUT')).status, 200)
    assert.equal((await (await api(env, path)).json()).status.source, 'account_push')
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: key }), 'fake-alias')
    assert.equal((await api(env, path, undefined, admin, 'DELETE')).status, 200)
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: bare }), undefined)
    pushDeviceToken('fake-preserve', { uid: bare })
    const intl = accountPoolNamespace.get('global')
    const foreign = 'workbuddy:' + bare
    await intl.createAccount({ uid: foreign, provider: 'workbuddy', realm: 'global', nickname: '' }, Date.now())
    for (const collision of ['跨分片', '多键']) {
      if (collision === '多键') {
        await intl.removeAccount(foreign)
        await seed([other])
      }
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const body = method === 'PUT' ? { token: 'fake-wrong' } : undefined
        assert.equal((await api(env, path, body, admin, method)).status, 400, collision + method)
      }
      assert.equal(resolveDeviceToken({ uid: key }), 'fake-preserve')
    }
  })
}

test('C-R1 前后置否定在续期及两种聊天入口均不记吊销', async (t) => {
  const samples = ['No evidence of invalid_grant', 'invalid_grant not detected', 'invalid_grant was not detected',
    'refresh_token_expired is false', 'refresh_token_revoked never triggered', 'invalid_grant was not found',
    'invalid_grant is not present', 'invalid_grant has not been detected']
  for (const msg of samples) {
    const { env, seed, pool } = fixture(t)
    const now = Date.now()
    await seed(UID, now)
    const raw = JSON.stringify({ code: 12153, msg })
    globalThis.fetch = async () => new Response(raw, { status: 401 })
    await assert.rejects(refreshCredential({ ...fakeCred(UID[0], now), realm: 'cn', enterpriseId: '',
      chatBase: 'https://fake-upstream.invalid' }), (error: unknown) => {
      assert.ok(error instanceof UpstreamError)
      assert.match(error.message, /^refresh_unsure:/, msg)
      assert.equal(isRefreshRevokedError(error), false)
      return true
    })
    // 直调按普通 12153 换号，供应商入口遇到 401 可以续期后重放。均不能进入吊销分支。
    for (const viaProvider of [false, true]) {
      const touched = new Set<string>()
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/token/refresh')) return renewed('fake-recovered')
        const auth = new Headers(init?.headers).get('authorization')!
        touched.add(auth)
        if (viaProvider ? auth === 'Bearer fake-recovered' : touched.size === 3) return fakeCompletion()
        return new Response(raw, { status: 401 })
      }
      const result = await chat(env, viaProvider)
      assert.equal(result.response.status, 200, msg)
      assert.match(await result.response.text(), /fake-result/)
      assert.equal(touched.size, viaProvider ? 2 : 3)
      assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
      assert.ok((await pool.listAccounts('cn', Date.now())).every(a => !a.needsRelogin && !a.refreshRevoked))
    }
  }
})

for (const valid of [false, true]) {
  test('C-R2 多行 SSE ' + (valid ? '完整吊销事件记账' : '拼接无效不熔断') + '，覆盖分包、重试和续写', async (t) => {
    const lines = valid
      ? ['data: {"error":{"code":12153,', 'data: "message":"invalid_grant"}}']
      : ['data: {"error":{"code":12153,"message":"invalid_grant"}}', 'data: previous failure only']
    for (const end of ['\n', '\r\n']) {
      const frame = lines.join(end) + end + end
      assert.equal(isRevokedBuddyResponse(frame), valid)
      assert.equal(isRevokedBuddyResponse(': 注释' + end + 'event: error' + end + frame + 'data: [DONE]' + end + end), valid)
    }
    for (const mode of ['直接对话', '供应商对话', '内层重试', '自动续写', '供应商续写']) {
      const { env, pool, seed } = fixture(t)
      const uid = UID[0]
      await seed([uid, UID[1]])
      await pool.noteBuddyRevocation(UID[1], Date.now() - 1, '模拟此前吊销')
      env.AUTO_CONTINUATION = 'true'
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        if (calls === 1 && mode === '内层重试') return Response.json({ code: '11-128', msg: 'unapproved channel' }, { status: 400 })
        if (calls === 1 && mode.endsWith('续写')) return fakeCompletion('length', 'fake-first-segment'.repeat(100))
        return new Response(new ReadableStream({
          start(controller) {
            for (const part of ['ev', 'ent: error\r\n', lines[0] + '\r', '\n', lines[1] + '\r\n', '\r', '\n']) {
              controller.enqueue(new TextEncoder().encode(part))
            }
            controller.close()
          },
        }), { headers: { 'content-type': 'text/event-stream' } })
      }
      const { response } = await chat(env, mode.startsWith('供应商'))
      const body = await response.text()
      if (mode.endsWith('续写')) assert.match(body, /fake-first-segment/)
      if (valid && !mode.endsWith('续写')) assert.equal(response.status, 503, mode)
      assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, valid, mode)
      assert.equal(!!(await pool.getAccount(uid))?.refreshRevoked, valid, mode)
    }
  })
}

test('C-R2 首事件恰好在 64 KiB 内完成才可记账，越界一字节不采信半帧', async (t) => {
  const suffix = '\ndata: {"error":{"code":12153,\ndata: "message":"invalid_grant"}}\n\n'
  for (const size of [65536, 65537]) {
    const { env, pool, seed } = fixture(t)
    await seed(UID.slice(0, 2))
    await pool.noteBuddyRevocation(UID[1], Date.now() - 1, '模拟此前吊销')
    // 同一网络块中的末尾空行决定事件是否在预读预算内结束。
    const frame = ':' + 'x'.repeat(size - suffix.length - 1) + suffix
    globalThis.fetch = async () => new Response(frame, { headers: { 'content-type': 'text/event-stream' } })
    const { response } = await chat(env)
    await response.text()
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).active, size === 65536)
    assert.equal(!!(await pool.getAccount(UID[0]))?.refreshRevoked, size === 65536)
  }
})

test('C-R2 首帧在 EOF 或预读上限后结束，正常内容仍完整回放一次', async (t) => {
  for (const prefix of ['', ':' + 'x'.repeat(65536) + '\n']) {
    const { env, seed } = fixture(t)
    await seed([UID[0]])
    const frame = 'data: {"choices":[{"index":0,"delta":{"content":"fake-last"},"finish_reason":"stop"}]}\n'
    globalThis.fetch = async () => new Response(prefix + frame, { headers: { 'content-type': 'text/event-stream' } })
    const { response } = await chat(env)
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body.error))
    assert.equal(body.choices[0].message.content, 'fake-last')
  }
})

test('C-R3 音频顶层明确吊销不被历史 refresh_unsure 掩盖，第二号返回熔断 503', async (t) => {
  const { env, pool, seed } = fixture(t)
  await seed()
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ code: 12153, msg: 'invalid_grant',
      data: { previousError: 'refresh_unsure: timeout', log: 'fake-log'.repeat(300) } }, { status: 401 })
  }
  const res = await api(env, '/v1/audio/speech', { realm: 'cn', input: 'fake' })
  assert.equal(res.status, 503)
  assert.equal((await res.json()).error.type, 'session_dead_circuit_open')
  assert.equal(calls, 2)
  assert.equal((await pool.listAccounts('cn', Date.now())).filter(a => a.refreshRevoked).length, 2)
})

test('v2.4.7 3D 同键跨分片及跨企业不合并签发，按号停发只影响国内账号', async (t) => {
  const { env } = fixture(t)
  const manager = new ThreeDCredentialManager()
  const uid = 'workbuddy:' + UID[0]
  const seen: Array<[string | null, string | null]> = []
  pushDeviceToken('fake-global')
  pushDeviceToken('fake-expired', { uid, ttlSeconds: 1, now: Date.now() - 2000 })
  configureDeviceTokenEnv({ intlEnabled: true })
  globalThis.fetch = async (_, init) => {
    const h = new Headers(init?.headers)
    seen.push([h.get('x-user-id'), h.get('x-device-token')])
    return Response.json({ code: 0, data: { key: 'ck_t_fake_' + seen.length } })
  }
  const resolve = (realm: string, enterpriseId = '') => manager.resolve({ uid, realm, accessToken: 'fake-access', enterpriseId }, env)
  const [cn, intl] = await Promise.all([resolve('cn'), resolve('global')])
  assert.notEqual(cn.tempToken, intl.tempToken)
  assert.equal((await resolve('cn')).fromCache, true)
  pushDeviceToken('fake-cn', { uid: UID[0] })
  assert.equal((await resolve('cn', 'fake-company')).fromCache, false)
  assert.deepEqual(seen, [[UID[0], null], [UID[0], 'fake-global'], [UID[0], 'fake-cn']])
  manager.invalidate({ uid, realm: 'cn', accessToken: 'fake-access' })
  assert.equal((await resolve('global')).fromCache, true)
  assert.equal((await resolve('cn', 'fake-company')).fromCache, true)
  assert.equal((await resolve('cn')).fromCache, false)
  manager.invalidate(uid)
  assert.equal((await resolve('global')).fromCache, false)
})

test('v2.4.7 3D 签发及代理临时 401 仍允许续期，历史诊断不能误罚账号', async (t) => {
  t.after(() => defaultThreeDCredentials.clearAll())
  for (const proxy of [false, true]) {
    defaultThreeDCredentials.clearAll()
    const { env, pool, seed } = fixture(t)
    await seed([UID[0]])
    let refreshes = 0
    globalThis.fetch = async url => {
      if (String(url).endsWith('/token/refresh')) {
        refreshes++
        return renewed()
      }
      if (proxy && String(url).endsWith('/v2/api-keys')) return Response.json({ code: 0, data: { key: 'ck_t_fake_key' } })
      return Response.json({ code: 12153, msg: proxy ? undefined : 'timeout', data: { previousError: 'invalid_grant' } }, { status: 401 })
    }
    const res = await api(env, '/v1/3d/generations', { realm: 'cn', prompt: '测试' })
    assert.equal(res.status, 502)
    assert.equal(refreshes, 1)
    assert.ok(!(await pool.getAccount(UID[0]))?.needsRelogin)
    assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
  }
})

for (const scene of ['签发', '代理', '已绑定任务查询', '未绑定任务探测']) {
  for (const code of [401, undefined]) {
    test(`v2.4.7 3D ${scene}续期重试返回 ${code === undefined ? '无业务码' : 'code=401'}，历史 invalid_grant 不标吊销`, async (t) => {
      const { env, pool, seed, persisted } = fixture(t)
      const uid = UID[0]
      await seed([uid])
      const jobId = 'fake-3d-job'
      defaultThreeDCredentials.clearAll()
      mediaTaskLedger.clear()
      t.after(() => {
        defaultThreeDCredentials.clearAll()
        mediaTaskLedger.clear()
      })
      if (scene === '已绑定任务查询') {
        mediaTaskLedger.register({ kind: '3d', taskId: jobId, uid, realm: 'cn', providerId: 'buddy', model: '3.1' })
      }
      let refreshes = 0
      let retried = false
      globalThis.fetch = async url => {
        const path = new URL(String(url)).pathname
        if (path.endsWith('/token/refresh')) {
          refreshes++
          return renewed()
        }
        if (path === '/v2/api-keys' && scene !== '签发') return Response.json({ code: 0, data: { key: 'ck_t_fake_key' } })
        assert.equal(path, scene === '签发' ? '/v2/api-keys' : '/agenttool/v1/tcproxy')
        if (refreshes) retried = true
        return Response.json({ code, data: { previousError: 'invalid_grant' } }, { status: 401 })
      }
      const res = scene === '签发' || scene === '代理'
        ? await api(env, '/v1/3d/generations', { realm: 'cn', prompt: '测试' })
        : await api(env, '/v1/3d/tasks', { realm: 'cn', job_id: jobId })
      assert.equal(res.status, scene === '未绑定任务探测' ? 404 : 502)
      assert.equal(refreshes, 1)
      assert.ok(retried)
      assert.equal((await persisted(uid)).accessToken, 'fake-renewed-access')
      const account = await pool.getAccount(uid)
      assert.ok(account && !account.needsRelogin && !account.refreshRevoked && !account.nonRenewable)
      assert.equal((await pool.sessionDeadCircuitStatus('buddy', Date.now())).recentUids, 0)
    })
  }
}

test('v2.4.7 3D 签发及代理仅按明确吊销熔断，第二号后停止，保留按号头', async (t) => {
  t.after(() => defaultThreeDCredentials.clearAll())
  for (const proxy of [false, true]) for (const status of [401, 200]) {
    defaultThreeDCredentials.clearAll()
    const { env, pool, seed } = fixture(t)
    await seed(['workbuddy:' + UID[0], 'buddy:' + UID[1], UID[2]])
    pushDeviceToken('fake-global')
    pushDeviceToken('fake-cn', { uid: UID[0] })
    pushDeviceToken('fake-expired', { uid: UID[1], ttlSeconds: 1, now: Date.now() - 2000 })
    const calls: Array<[string, string | null]> = []
    globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname
      calls.push([path, new Headers(init?.headers).get('x-device-token')])
      if (proxy && path === '/v2/api-keys') return Response.json({ code: 0, data: { key: 'ck_t_fake_key' } })
      return Response.json({ code: 12153, msg: 'invalid_grant' }, { status })
    }
    const res = await api(env, '/v1/3d/generations', { realm: 'cn', prompt: '测试' })
    assert.equal(res.status, 503)
    assert.equal((await res.json()).error.type, 'session_dead_circuit_open')
    assert.ok(Number(res.headers.get('Retry-After')) > 0)
    const paths = proxy ? ['/v2/api-keys', '/agenttool/v1/tcproxy'] : ['/v2/api-keys']
    assert.deepEqual(calls, ['fake-cn', null].flatMap(token => paths.map(path => [path, token])))
    assert.equal((await pool.listAccounts('cn', Date.now())).filter(a => a.refreshRevoked).length, 2)
  }
})

test('v2.4.7 视频轮询沿用提交会话，备选引擎不得吞掉 12153 熔断', async (t) => {
  const { env, seed, pool } = fixture(t)
  await seed(UID.map(uid => 'workbuddy:' + uid))
  for (const uid of UID) pushDeviceToken('fake-device-' + uid, { uid })
  const headers: Headers[] = []
  globalThis.fetch = async (url, init) => {
    headers.push(new Headers(init?.headers))
    if (headers.length === 1) return Response.json({ code: 0, data: { id: 'fake-video', status: 'queued' } })
    if (String(url).endsWith('/videos/tasks')) {
      return Response.json({ code: 0, data: { status: 'failed', error: { message: 'moderation' } } })
    }
    return revoked()
  }
  await assert.rejects(runMediaVideoSubmit(env, { prompt: '测试', wait: true, realm: 'cn' },
    { ledger: new MediaTaskLedger(), pollIntervalMs: 0 }), { httpStatus: 503, detail: 'session_dead_circuit_open' })
  assert.equal(headers.length, 4)
  const ids = headers.map(h => h.get('x-conversation-id'))
  assert.ok(ids[0] && ids[0] === ids[1] && ids[2] !== ids[0])
  for (const h of headers) assert.equal(h.get('x-device-token'), 'fake-device-' + h.get('x-user-id'))
  assert.ok(await pool.buddyPausedUntil())
})
