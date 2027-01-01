/**
 * v2.5.1 专项回归单测：持久化账号备注（按 realm + uid 独立存储，删号重登不丢）
 *
 * 覆盖：
 * 1. `POST /admin/accounts/note` 鉴权 401、非法 realm / 空 uid / 非字符串 note 400
 * 2. 控制字符清洗、空白折叠与按 Unicode 码点截断至 64 字符
 * 3. 核心回归：设置备注 → `removeAccount` 删号 → 重新 `createAccount` 同 uid →
 *    `GET /admin/accounts` 与 `GET /admin/credits/expiry-schedule` 与 `GET /admin/pins` 均自动恢复备注
 * 4. 显式传入 `note: ""` 清空备注后，再删号重登不会恢复旧备注
 * 5. `cn` 与 `global` 两个分片同名 `uid` 的备注互相隔离
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import worker from '../src/index.ts'
import { createNodeRuntime } from '../src/server/env.ts'

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeRt(dir: string) {
  const rt = createNodeRuntime(path.join(dir, 'router.db'))
  rt.env.API_KEY = 'test-master-key'
  rt.env.CREDENTIAL_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  return rt
}

const dummyCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext

const AUTH_HEADERS = {
  authorization: 'Bearer test-master-key',
  'content-type': 'application/json',
}

test('v2.5.1 POST /admin/accounts/note：鉴权 401 与参数校验 400', async () => {
  const dir = makeTempDir('flr-v251-note-auth-')
  const rt = makeRt(dir)
  try {
    const unauth = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts/note', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ realm: 'cn', uid: 'u1', note: '主号' }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(unauth.status, 401)

    for (const body of [
      { realm: 'invalid', uid: 'u1', note: '主号' },
      { realm: 'cn', uid: '   ', note: '主号' },
      { realm: 'cn', uid: 'u1', note: 123 },
      { realm: 'cn', uid: 'u1\nline', note: '主号' },
      { realm: 'cn', uid: '__proto__', note: '攻击' },
      { realm: 'cn', uid: 'constructor', note: '攻击' },
      { realm: 'cn', uid: 'prototype', note: '攻击' },
      { realm: 'cn', uid: 'x'.repeat(129), note: '超长UID' },
    ]) {
      const res = await worker.fetch(
        new Request('http://127.0.0.1:11451/admin/accounts/note', {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify(body),
        }),
        rt.env,
        dummyCtx,
      )
      assert.equal(res.status, 400, `期望 400，实际 ${res.status}，body=${JSON.stringify(body)}`)
    }
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.5.1 账号备注清洗截断、删号重登保留、显式清空与分片隔离', async () => {
  const dir = makeTempDir('flr-v251-note-persist-')
  const rt = makeRt(dir)
  try {
    const now = Date.now()
    const DAY = 86_400_000
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const glPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))

    await cnPool.createAccount({ uid: 'same-uid', nickname: '小林', realm: 'cn', provider: 'buddy' }, now)
    await glPool.createAccount({ uid: 'same-uid', nickname: 'GlobalUser', realm: 'global', provider: 'workbuddy' }, now)

    // 1) 控制字符清洗、空白折叠与按 Unicode 码点截断至 64 字符（含 emoji 代理对安全截断）
    const longNote = `开发\u0000\n  主号   ${'🚀'.repeat(70)}`
    const setCn = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts/note', {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ realm: 'cn', uid: 'same-uid', note: longNote }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(setCn.status, 200)
    const setCnJson = (await setCn.json()) as { ok: boolean; realm: string; uid: string; note: string }
    assert.equal(setCnJson.ok, true)
    assert.equal(setCnJson.realm, 'cn')
    assert.equal(Array.from(setCnJson.note).length, 64)
    assert.ok(setCnJson.note.startsWith('开发 主号 '))
    assert.ok(!/[\u0000-\u001f\u007f]/.test(setCnJson.note))

    // 写入简短可读备注，并给 global 分片写不同备注验证隔离
    const setCnShort = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts/note', {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ realm: 'cn', uid: 'same-uid', note: '开发主号' }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(setCnShort.status, 200)

    const setGl = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts/note', {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ realm: 'global', uid: 'same-uid', note: '国际备用' }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(setGl.status, 200)

    // 2) 核心回归：删号后重新登录同 uid，备注必须自动保留
    await cnPool.removeAccount('same-uid')
    const afterRemove = await cnPool.getAccountNotes()
    assert.equal(afterRemove['same-uid'], '开发主号')

    await cnPool.createAccount({ uid: 'same-uid', nickname: '小林新昵称', realm: 'cn', provider: 'buddy' }, now + 1000)
    await cnPool.updateBalance('same-uid', now + 1000, {
      credits: 500,
      expiring: 120,
      earliestExpiry: now + 3 * DAY,
      unit: 'credit',
      packages: [{ name: '3天体验', amount: 120, expiry: now + 3 * DAY }],
    })
    const pinRes = await cnPool.setPin('same-uid', 'prefer', 'buddy')
    assert.equal(pinRes.ok, true)

    // GET /admin/accounts
    const cnAccRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts?realm=cn', { headers: AUTH_HEADERS }),
      rt.env,
      dummyCtx,
    )
    assert.equal(cnAccRes.status, 200)
    const cnAccJson = (await cnAccRes.json()) as { accounts: Array<{ uid: string; nickname: string; note?: string }> }
    assert.equal(cnAccJson.accounts[0]?.nickname, '小林新昵称')
    assert.equal(cnAccJson.accounts[0]?.note, '开发主号')

    // 分片隔离：global 同名 uid 仍是 '国际备用'
    const glAccRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts?realm=global', { headers: AUTH_HEADERS }),
      rt.env,
      dummyCtx,
    )
    const glAccJson = (await glAccRes.json()) as { accounts: Array<{ uid: string; note?: string }> }
    assert.equal(glAccJson.accounts[0]?.note, '国际备用')

    // GET /admin/pins
    const pinsRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/pins?realm=cn', { headers: AUTH_HEADERS }),
      rt.env,
      dummyCtx,
    )
    const pinsJson = (await pinsRes.json()) as { pins: Array<{ uid: string; note?: string }> }
    assert.equal(pinsJson.pins[0]?.note, '开发主号')

    // GET /admin/credits/expiry-schedule
    const expRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/credits/expiry-schedule?days=30', { headers: AUTH_HEADERS }),
      rt.env,
      dummyCtx,
    )
    assert.equal(expRes.status, 200)
    const expJson = (await expRes.json()) as {
      days: Array<{ accounts: Array<{ uid: string; realm: string; note?: string }> }>
    }
    const cnExpAcc = expJson.days.flatMap((d) => d.accounts).find((a) => a.realm === 'cn' && a.uid === 'same-uid')
    assert.equal(cnExpAcc?.note, '开发主号')

    // 3) 显式传空串清空备注后，删号重登不再恢复旧备注
    const clearRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts/note', {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify({ realm: 'cn', uid: 'same-uid', note: '' }),
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(clearRes.status, 200)
    const clearJson = (await clearRes.json()) as { ok: boolean; note: string }
    assert.equal(clearJson.ok, true)
    assert.equal(clearJson.note, '')

    await cnPool.removeAccount('same-uid')
    await cnPool.createAccount({ uid: 'same-uid', nickname: '重登无备注', realm: 'cn', provider: 'buddy' }, now + 2000)

    const afterClearRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts?realm=cn', { headers: AUTH_HEADERS }),
      rt.env,
      dummyCtx,
    )
    const afterClearJson = (await afterClearRes.json()) as { accounts: Array<{ uid: string; note?: string }> }
    assert.equal(afterClearJson.accounts[0]?.note, undefined)

    // global 备注未受影响
    const glCheck = await glPool.getAccountNotes()
    assert.equal(glCheck['same-uid'], '国际备用')
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.5.1 原型键安全读取、BiDi/C1 清洗、空白/null 清空与纯数字 UID 可靠 LRU 淘汰', async () => {
  const dir = makeTempDir('flr-v251-note-sec-')
  const rt = makeRt(dir)
  try {
    const now = Date.now()
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))

    // 1) 原型方法名作为 uid 未设备注时，读端不得返回 Object.prototype.toString 函数或 {}
    await cnPool.createAccount({ uid: 'toString', nickname: '原型名测试', realm: 'cn', provider: 'buddy' }, now)
    const protoAccRes = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/accounts?realm=cn', { headers: AUTH_HEADERS }),
      rt.env,
      dummyCtx,
    )
    const protoAccJson = (await protoAccRes.json()) as { accounts: Array<{ uid: string; note?: unknown }> }
    const toStrAcc = protoAccJson.accounts.find((a) => a.uid === 'toString')
    assert.equal(toStrAcc?.note, undefined)

    // 2) C1/BiDi 控制字符会被剔除
    const bidiRes = await cnPool.setAccountNote('toString', '主号\u202e\u0085备注')
    assert.equal(bidiRes.ok, true)
    if (bidiRes.ok) {
      assert.equal(bidiRes.note, '主号 备注')
    }

    // 3) 空白、null、undefined 均可清空备注
    assert.deepEqual(await cnPool.setAccountNote('toString', '   '), { ok: true, uid: 'toString', note: '' })
    assert.deepEqual(await cnPool.setAccountNote('toString', '再设'), { ok: true, uid: 'toString', note: '再设' })
    assert.deepEqual(await cnPool.setAccountNote('toString', null), { ok: true, uid: 'toString', note: '' })
    assert.deepEqual(await cnPool.setAccountNote('toString', '又设'), { ok: true, uid: 'toString', note: '又设' })
    assert.deepEqual(await cnPool.setAccountNote('toString', undefined), { ok: true, uid: 'toString', note: '' })
    assert.equal(Object.prototype.hasOwnProperty.call(await cnPool.getAccountNotes(), 'toString'), false)

    // 4) 超 2048 条上限时，可靠 LRU：先删离线历史键；若均为活跃号，不得因纯数字键排序误删最新写入的 '1'
    const seed: Record<string, string> = {}
    const seedAt: Record<string, number> = {}
    const baseAt = now - 100_000
    for (let i = 1; i <= 2048; i += 1) {
      seed[`${i}`] = `旧${i}`
      seedAt[`${i}`] = baseAt + i
    }
    // 把纯数字 '1' 标成最新，并把 '2048' 标成最旧离线
    seedAt['1'] = baseAt + 50_000
    seedAt['2048'] = baseAt - 10_000
    // 通过真实写入定位 Node DO 的 system_kv prefix，再批量注入 2048 条备注与单调时间戳
    assert.deepEqual(await cnPool.setAccountNote('seed-probe', 'init'), { ok: true, uid: 'seed-probe', note: 'init' })
    const kvRow = rt.db
      .prepare("SELECT prefix FROM system_kv WHERE key = 'accountNotes' LIMIT 1")
      .get() as { prefix: string } | undefined
    assert.ok(kvRow?.prefix, '测试环境应已写入 accountNotes 到 system_kv')
    rt.db
      .prepare("INSERT OR REPLACE INTO system_kv (prefix, key, value) VALUES (?, 'accountNotes', ?)")
      .run(kvRow.prefix, JSON.stringify(seed))
    rt.db
      .prepare("INSERT OR REPLACE INTO system_kv (prefix, key, value) VALUES (?, 'accountNotesAt', ?)")
      .run(kvRow.prefix, JSON.stringify(seedAt))

    // 让 '1' 成为活跃账号（其余均为离线历史键）
    await cnPool.createAccount({ uid: '1', nickname: '纯数字活跃号', realm: 'cn', provider: 'buddy' }, now + 10)
    const addRes = await cnPool.setAccountNote('new-uid', '新增备注')
    assert.equal(addRes.ok, true)

    const afterEvict = await cnPool.getAccountNotes()
    assert.equal(Object.keys(afterEvict).length, 2048)
    assert.equal(afterEvict['1'], '旧1', '活跃纯数字 UID 1 不得被淘汰')
    assert.equal(afterEvict['new-uid'], '新增备注')
    assert.equal(afterEvict['2048'], undefined, '最早的离线历史键 2048 应最先被淘汰')
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
