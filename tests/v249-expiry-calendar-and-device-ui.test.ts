/**
 * v2.4.9 专项回归单测：
 * 1. `extractTimedBuckets` / `consumeTimedBuckets` 双轨限时包桶（8~366 天保留、>366 天剔除、总积分包剔除、实时扣减且不污染 7 天 `expiryBuckets`）
 * 2. `GET /admin/credits/expiry-schedule` 鉴权 401、days=7|30|all、参数校验 400、排除非 credit / 停用账号、UTC+8 按日聚合与有效余额封顶
 * 3. `GET /admin/device-token` 返回脱敏 `host: { runtime, canAutoDetectWin, sdkDetected }` 上下文
 * 4. `mcp.ts` 生图/改图 URL 与 `（尺寸）` 间保留空格防 COS 签名粘连 403
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import worker from '../src/index.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import { consumeTimedBuckets, extractTimedBuckets } from '../src/pool/expiry.ts'
import {
  getDeviceTokenStatus,
  registerDeviceTokenHostInfo,
  resetDeviceTokenStateForTests,
} from '../src/upstream/device-token.ts'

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

test('v2.4.9 extractTimedBuckets 与 consumeTimedBuckets：保留 8~366 天限时包、剔除 >366 天永久包与总积分包', () => {
  const DAY = 86_400_000
  const now = Date.UTC(2026, 11, 31, 4, 0, 0)
  const pkgs = [
    { name: '总积分包', amount: 9999, expiry: now + 3 * DAY },
    { name: '已过期包', amount: 50, expiry: now - DAY },
    { name: '3天体验包', amount: 100, expiry: now + 3 * DAY },
    { name: '15天活动包', amount: 250, expiry: now + 15 * DAY },
    { name: '15天补充包', amount: 50, expiry: now + 15 * DAY },
    { name: '80天长期包', amount: 500, expiry: now + 80 * DAY },
    { name: '十年永久包', amount: 3000, expiry: now + 400 * DAY },
  ]

  const timed = extractTimedBuckets(pkgs, undefined, now)
  assert.deepEqual(timed, [
    { expiry: now + 3 * DAY, amount: 100 },
    { expiry: now + 15 * DAY, amount: 300 },
    { expiry: now + 80 * DAY, amount: 500 },
  ])

  const afterConsume = consumeTimedBuckets(timed, 180, now)
  assert.deepEqual(afterConsume, [
    { expiry: now + 15 * DAY, amount: 220 },
    { expiry: now + 80 * DAY, amount: 500 },
  ])

  // 无 packages 时回退使用现有 fallbackBuckets
  const fb = extractTimedBuckets(undefined, [{ expiry: now + 5 * DAY, amount: 77 }], now)
  assert.deepEqual(fb, [{ expiry: now + 5 * DAY, amount: 77 }])

  // 超过 90 个精确时间戳桶时，先按 UTC+8 自然日归并，不推迟近期到期桶
  const manySameDay: Array<{ amount: number; expiry: number }> = []
  for (let i = 0; i < 95; i += 1) {
    manySameDay.push({ amount: 1, expiry: now + 10 * DAY + i * 1000 })
  }
  manySameDay.push({ amount: 50, expiry: now + 2 * DAY })
  const collapsed = extractTimedBuckets(manySameDay, undefined, now)
  assert.equal(collapsed.length, 2)
  assert.equal(collapsed[0]?.amount, 50)
  assert.equal(collapsed[1]?.amount, 95)
})

test('v2.4.9 GET /admin/credits/expiry-schedule：鉴权、参数校验、纯 credit 过滤、有效余额封顶与 noteSuccess 扣减', async () => {
  const dir = makeTempDir('flr-v249-exp-')
  const rt = makeRt(dir)
  try {
    // 1) 无鉴权 401
    const unauth = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/credits/expiry-schedule?days=30'),
      rt.env,
      dummyCtx,
    )
    assert.equal(unauth.status, 401)

    // 2) 非法参数 400
    const badDays = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/credits/expiry-schedule?days=15', {
        headers: { authorization: 'Bearer test-master-key' },
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(badDays.status, 400)

    const DAY = 86_400_000
    const now = Date.now()
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const glPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global'))

    // CN credit 账号（含 2 天 + 20 天 + 90 天 + 永久包；noteSuccess 应同步扣减 timedBuckets）
    await cnPool.createAccount({ uid: 'cn-credit', nickname: '国内积分号', realm: 'cn', provider: 'buddy' }, now)
    await cnPool.updateBalance('cn-credit', now, {
      credits: 1000,
      expiring: 100,
      earliestExpiry: now + 2 * DAY,
      unit: 'credit',
      packages: [
        { name: '2天体验', amount: 100, expiry: now + 2 * DAY },
        { name: '20天活动', amount: 200, expiry: now + 20 * DAY },
        { name: '90天赠送', amount: 300, expiry: now + 90 * DAY },
        { name: '永久包', amount: 400, expiry: now + 500 * DAY },
      ],
    })
    await cnPool.noteSuccess('cn-credit', now + 1000, undefined, undefined, 120)

    // 停用账号应排除
    await cnPool.createAccount({ uid: 'cn-off', nickname: '停用号', realm: 'cn', provider: 'buddy' }, now)
    await cnPool.updateBalance('cn-off', now, {
      credits: 500,
      expiring: 500,
      earliestExpiry: now + 2 * DAY,
      unit: 'credit',
      packages: [{ amount: 500, expiry: now + 2 * DAY }],
    })
    await cnPool.setAccountDisabled('cn-off', true, now)

    // 非 credit 单位（zcode token）应排除
    await cnPool.createAccount({ uid: 'cn-tok', nickname: 'Token号', realm: 'cn', provider: 'zcode' }, now)
    await cnPool.updateBalance('cn-tok', now, {
      credits: 5000,
      expiring: 5000,
      earliestExpiry: now + 2 * DAY,
      unit: 'token',
      packages: [{ amount: 5000, expiry: now + 2 * DAY }],
    })

    // Global credit 账号（桶总和超过有效余额，验证按 credits 封顶）
    await glPool.createAccount({ uid: 'gl-credit', nickname: '国际积分号', realm: 'global', provider: 'workbuddy' }, now)
    await glPool.updateBalance('gl-credit', now, {
      credits: 150,
      expiring: 0,
      earliestExpiry: now + 45 * DAY,
      unit: 'credit',
      packages: [
        { amount: 100, expiry: now + 45 * DAY },
        { amount: 200, expiry: now + 60 * DAY },
      ],
    })

    // 查 30 天窗口：仅剩 cn-credit 的 20 天包（200 - 20 = 180）
    const res30 = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/credits/expiry-schedule?days=30', {
        headers: { authorization: 'Bearer test-master-key' },
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(res30.status, 200)
    const body30 = (await res30.json()) as {
      ok: boolean
      summary: { totalTimed: number; windowTotal: number; within7d: number; within30d: number; accountCount: number }
      days: Array<{ day: string; total: number; accounts: Array<{ uid: string; amount: number }> }>
    }
    assert.equal(body30.ok, true)
    assert.equal(body30.summary.within7d, 0)
    assert.equal(body30.summary.within30d, 180)
    assert.equal(body30.summary.windowTotal, 180)
    assert.equal(body30.summary.totalTimed, 630) // cn: 180+300=480, gl: min(300,150)=150 => 630
    assert.equal(body30.summary.accountCount, 1)
    assert.equal(body30.days.length, 1)
    assert.equal(body30.days[0]?.accounts[0]?.uid, 'cn-credit')
    assert.equal(body30.days[0]?.accounts[0]?.amount, 180)

    // 查全部限时包：包含 cn 20d(180)、gl 45d(100)、gl 60d(50 封顶)、cn 90d(300)
    const resAll = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/credits/expiry-schedule?days=all', {
        headers: { authorization: 'Bearer test-master-key' },
      }),
      rt.env,
      dummyCtx,
    )
    assert.equal(resAll.status, 200)
    const bodyAll = (await resAll.json()) as {
      summary: { windowTotal: number; totalTimed: number; accountCount: number }
      days: Array<{ total: number }>
    }
    assert.equal(bodyAll.summary.windowTotal, 630)
    assert.equal(bodyAll.summary.accountCount, 2)
    assert.equal(bodyAll.days.reduce((s, d) => s + d.total, 0), 630)

    // 仅返回汇总（无 packages）的余额刷新不应抹掉 cn-credit 原有的 20d/90d 远期限时包
    await cnPool.updateBalance('cn-credit', now + 2000, {
      credits: 860,
      expiring: 0,
      earliestExpiry: 0,
      unit: 'credit',
    })
    const resAfterSummary = await worker.fetch(
      new Request('http://127.0.0.1:11451/admin/credits/expiry-schedule?days=all&realm=cn', {
        headers: { authorization: 'Bearer test-master-key' },
      }),
      rt.env,
      dummyCtx,
    )
    const bodyAfter = (await resAfterSummary.json()) as { summary: { totalTimed: number } }
    assert.equal(bodyAfter.summary.totalTimed, 460) // 180 + 300 - 20(diff) = 460
  } finally {
    rt.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v2.4.9 device-token host 上下文与 mcp.ts URL 防粘连空格检查', () => {
  resetDeviceTokenStateForTests()
  try {
    // 默认无注册时为 workers
    assert.deepEqual(getDeviceTokenStatus().host, {
      runtime: 'workers',
      canAutoDetectWin: false,
      sdkDetected: false,
    })

    registerDeviceTokenHostInfo(() => ({
      runtime: 'docker',
      canAutoDetectWin: false,
      sdkDetected: false,
    }))
    assert.deepEqual(getDeviceTokenStatus().host, {
      runtime: 'docker',
      canAutoDetectWin: false,
      sdkDetected: false,
    })
  } finally {
    resetDeviceTokenStateForTests()
  }

  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(here, '..', 'src', 'gateway', 'mcp.ts'),
    path.resolve(here, '..', '..', 'src', 'gateway', 'mcp.ts'),
  ]
  const mcpPath = candidates.find((p) => fs.existsSync(p)) ?? path.resolve(process.cwd(), 'src', 'gateway', 'mcp.ts')
  const mcpSrc = fs.readFileSync(mcpPath, 'utf8')
  assert.match(mcpSrc, /return `\$\{i \+ 1\}\. \$\{x\.url\}\$\{x\.size \? ` （\$\{x\.size\}）` : ''\}`/)
})
