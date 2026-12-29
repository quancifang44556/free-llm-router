/**
 * Magpie workbuddy@0.2.73~0.2.91 5 项风控与稳定性增强综合单测。
 *
 * 覆盖：
 * 1. 签到风控拦截当日熔断（`blocked for security reasons` 锁定至北京时间次日 00:00，不瞬时重试，手动仍允许）；
 * 2. 自动续期保活串行错峰节流（逐号串行、错峰间隔、单次上限与最久未刷优先、同站门控、退避跳过）；
 * 3. `12153` 精细退避与刚续期后偶发 401 容错（仅 `invalid_grant`/`revoked` 立即吊销，其余走 1/2/4/8/16 分钟退避，
 *    连续多次才标待重登，且后续正常请求成功自动摘帽）；
 * 4. 工具 Schema 数字字符串约束归一（防 400002、保护数据键、覆盖 `response_format`）、
 *    正文头部重复回显 `reasoning_content` 剥离（流式跨 chunk/逐字/非流式/防误吞）、
 *    `events.ts` `memorySize` GiB 整数单位校验；
 * 5. 国内版 DeepSeek 峰谷时段标识与 `kimi-k3.2-flash` 5 小时免费窗提示。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { KEEPALIVE_MAX_PER_RUN } from '../src/env.ts'
import {
  annotateModelEntry,
  refreshExpiringCredentials,
  resetKeepaliveTurnStateForTest,
  runScheduledProviderCheckins,
} from '../src/index.ts'
import {
  REFRESH_BACKOFF_STEPS_MS,
  REFRESH_UNSURE_SAME_LIMIT,
  REFRESH_UNSURE_TOTAL_LIMIT,
  advanceRefreshBackoff,
  computeRefreshBackoffWaitMs,
  isRefreshRevokedError,
  isRefreshUnsureError,
  normalizeRefreshErrorSignature,
  refreshCredential,
} from '../src/upstream/auth.ts'
import {
  dailyCheckin,
  isCheckinSecurityBlockedError,
  isTransientCheckinError,
  nextBeijingMidnightMs,
} from '../src/upstream/checkin.ts'
import { UpstreamError } from '../src/upstream/client.ts'
import {
  DEFAULT_DESKTOP_MEMORY_GIB,
  desktopFingerprint,
  normalizeMemorySizeGiB,
} from '../src/upstream/events.ts'
import {
  normalizeResponseFormatSchema,
  normalizeToolParameters,
  parseSchemaNumericString,
  prepareChatBody,
} from '../src/gateway/payload.ts'
import {
  REASONING_ECHO_MAX_LEN,
  REASONING_ECHO_MIN_LEN,
  aggregateSse,
  createFrameTranslator,
  createReasoningEchoStripper,
  stripReasoningEchoPrefix,
} from '../src/gateway/stream.ts'
import { streamResponse } from '../src/gateway/server.ts'
import {
  KIMI_K32_FLASH_FREE_WINDOW,
  WORKBUDDY_DEEPSEEK_FREE_WINDOW,
  getCnDeepseekPricingPeriod,
  getWorkbuddyFreeWindowHint,
  isCnDeepseekModel,
} from '../src/gateway/models.ts'
import { canonicalDisplayName } from '../src/providers/canonical-models.ts'
import { resetBuddyRefreshStateForTest } from '../src/providers/buddy.ts'
import { createAccountState, normalizeAccountState } from '../src/pool/state.ts'
import { createNodeRuntime } from '../src/server/env.ts'
import type { Env } from '../src/env.ts'
import type { ProviderCredential } from '../src/providers/types.ts'

async function withMockFetch<T>(mockFetch: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const prev = globalThis.fetch
  globalThis.fetch = mockFetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = prev
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function freshRuntime(tag: string) {
  const dir = path.join(process.cwd(), '.build', 'test-workbuddy-hardening')
  fs.mkdirSync(dir, { recursive: true })
  const dbPath = path.join(dir, `${tag}.db`)
  for (const suffix of ['', '-wal', '-shm']) {
    const p = dbPath + suffix
    if (fs.existsSync(p)) fs.unlinkSync(p)
  }
  const runtime = createNodeRuntime(dbPath, {
    CREDENTIAL_KEY: '0123456789abcdef0123456789abcdef',
    UPSTREAM_CHAT_BASE: 'https://www.workbuddy.cn',
    UPSTREAM_BILLING_BASE: 'https://www.codebuddy.cn',
    UPSTREAM_WEB_BASE: 'https://www.workbuddy.cn',
  })
  return { runtime, dbPath }
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. 签到风控拦截当日熔断（plugins#2845）
// ═══════════════════════════════════════════════════════════════════════════

test('1.1 nextBeijingMidnightMs 精确对齐下一个北京时间次日 00:00（含跨日零点边界）', () => {
  const iso = (s: string) => new Date(nextBeijingMidnightMs(Date.parse(s))).toISOString()
  assert.equal(iso('2026-12-22T14:31:00+08:00'), '2026-12-22T16:00:00.000Z')
  assert.equal(iso('2026-12-22T23:59:59+08:00'), '2026-12-22T16:00:00.000Z')
  // 恰好在次日 00:00:00+08 时，应指向再下一天的 00:00+08
  assert.equal(iso('2026-12-23T00:00:00+08:00'), '2026-12-23T16:00:00.000Z')
})

test('1.2 签到命中 blocked for security reasons（即使包在 503/10000 里）绝不重试，立刻抛错', async () => {
  const blockedMsg = 'This check-in was blocked for security reasons. Please try again later.'
  assert.equal(isCheckinSecurityBlockedError(blockedMsg), true)
  assert.equal(isCheckinSecurityBlockedError('签到触发安全原因被拦截，请稍后重试'), true)
  assert.equal(isCheckinSecurityBlockedError('network timeout'), false)

  // 即使状态码 503 或 code=10000 或含 429，只要带安全拦截文案就绝不视作可重试瞬时错误
  assert.equal(isTransientCheckinError({ httpStatus: 503, code: 10000, text: blockedMsg }), false)
  assert.equal(isTransientCheckinError({ httpStatus: 429, code: 4003, text: blockedMsg }), false)
  assert.equal(isTransientCheckinError({ httpStatus: 503, text: '请求处理中，稍后重试' }), true)

  for (const [status, code] of [
    [403, 4003],
    [503, 10000],
    [200, 4003],
  ] as const) {
    let calls = 0
    await withMockFetch(
      (async () => {
        calls += 1
        return jsonResp({ code, msg: blockedMsg }, status)
      }) as unknown as typeof fetch,
      async () => {
        let caught: unknown
        try {
          await dailyCheckin(
            { uid: 'u-sec', accessToken: 'at-sec', realm: 'global' },
            { UPSTREAM_BILLING_BASE: 'https://www.workbuddy.ai' } as unknown as Env,
            { retryDelayMs: 0, sleep: async () => {} },
          )
        } catch (err) {
          caught = err
        }
        assert.ok(caught instanceof UpstreamError)
        assert.equal(calls, 1, `status=${status} code=${code} 命中安全拦截绝不可重试`)
        assert.equal(isCheckinSecurityBlockedError(caught), true)
      },
    )
  }
})

test('1.3 runScheduledProviderCheckins 命中风控拦截后锁至次日 00:00+08，当日定时跳过、次日恢复，且成功签到自动解锁', async () => {
  const { runtime } = freshRuntime('checkin-security-block')
  const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('global'))
  const t1 = Date.parse('2026-12-22T14:31:00+08:00')
  const sameDayLater = Date.parse('2026-12-22T21:00:00+08:00')
  const nextDayMorning = Date.parse('2026-12-23T09:00:00+08:00')

  await pool.createAccount({ uid: 'workbuddy:wb-1', nickname: 'wb-1', realm: 'global', provider: 'workbuddy' }, t1)
  const cred: ProviderCredential = {
    provider: 'workbuddy',
    uid: 'workbuddy:wb-1',
    nickname: 'wb-1',
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: t1 + 86_400_000,
    extras: { realm: 'global', domain: 'www.workbuddy.ai', enterpriseId: '' },
  }
  await pool.putCredential('workbuddy:wb-1', cred, t1)

  let checkinCalls = 0
  let balanceCalls = 0
  let refreshCalls = 0
  let blockMode = true
  await withMockFetch(
    (async (url: unknown) => {
      const u = String(url)
      if (u.includes('/token/refresh')) {
        refreshCalls += 1
        return jsonResp({ code: 0, msg: 'ok', data: { accessToken: 'at-new', refreshToken: 'rt-new', expiresIn: 86_400 } })
      }
      if (u.includes('get-user-resource')) {
        balanceCalls += 1
        return jsonResp({ code: 0, msg: 'ok', data: { Response: { Data: { Accounts: [] } } } })
      }
      checkinCalls += 1
      if (blockMode) {
        return jsonResp({ code: 4003, msg: 'This check-in was blocked for security reasons. Please try again later.' }, 403)
      }
      return jsonResp({ code: 0, msg: 'ok', data: { credit: 25 } }, 200)
    }) as unknown as typeof fetch,
    async () => {
      // ① 第一次定时：命中 HTTP 403 风控拦截，绝不误触发续期也不重试，落锁至次日 00:00+08
      const accs1 = await pool.listAccounts('global', t1)
      const r1 = await runScheduledProviderCheckins(runtime.env, t1, accs1, pool)
      assert.equal(r1.failed, 1)
      assert.equal(checkinCalls, 1)
      assert.equal(refreshCalls, 0, '403 安全风控拦截绝不可误判成鉴权失效而去消耗 refreshToken')

      const after1 = (await pool.listAccounts('global', sameDayLater)).find((a) => a.uid === 'workbuddy:wb-1')
      assert.equal(after1?.checkinBlockedUntil, Date.parse('2026-12-23T00:00:00+08:00'))

      // ② 当日晚间再次定时：自动跳过，不再撞枪口
      const accs2 = await pool.listAccounts('global', sameDayLater)
      const r2 = await runScheduledProviderCheckins(runtime.env, sameDayLater, accs2, pool)
      assert.equal(r2.skipped, 1)
      assert.equal(r2.failed, 0)
      assert.equal(checkinCalls, 1, '当日熔断期内不应再次请求上游')

      // ③ 跨到次日 09:00+08：自动解锁恢复签到，成功后清理 checkinBlockedUntil 并顺手刷余额
      blockMode = false
      const accs3 = await pool.listAccounts('global', nextDayMorning)
      const r3 = await runScheduledProviderCheckins(runtime.env, nextDayMorning, accs3, pool)
      assert.equal(r3.checked, 1)
      assert.equal(checkinCalls, 2)
      assert.equal(balanceCalls, 1)

      const after3 = (await pool.listAccounts('global', nextDayMorning)).find((a) => a.uid === 'workbuddy:wb-1')
      assert.equal(after3?.checkinBlockedUntil, undefined, '签到成功后应清除风控锁定')
    },
  )
})

test('1.4 国内版 TaskRunnerDO：cron 触发跳过已熔断的 checkin，manual 触发仍允许重试', async () => {
  const { runtime } = freshRuntime('taskrunner-checkin-block')
  const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()

  await pool.createAccount({ uid: 'cn-u1', nickname: 'cn-u1', realm: 'cn', provider: 'buddy' }, now)
  await pool.putCredential(
    'cn-u1',
    {
      provider: 'buddy',
      uid: 'cn-u1',
      nickname: 'cn-u1',
      accessToken: 'at-cn',
      refreshToken: 'rt-cn',
      expiresAt: now + 86_400_000,
      extras: { realm: 'cn', domain: 'www.workbuddy.cn', enterpriseId: '' },
    },
    now,
  )
  await pool.noteCheckinSecurityBlocked('cn-u1', now, 'blocked for security reasons')

  const runner = runtime.env.TASK_RUNNER.get(runtime.env.TASK_RUNNER.idFromName('cn-u1'))
  let fetchCalls = 0
  await withMockFetch(
    (async () => {
      fetchCalls += 1
      return jsonResp({ code: 0, msg: 'ok', data: { credit: 10 } }, 200)
    }) as unknown as typeof fetch,
    async () => {
      // ① cron 触发：跳过签到，0 次网络请求
      await runner.start(
        'cn-u1',
        [{ code: 'checkin', action: 'checkin', delayMs: 0 }],
        { uid: 'cn-u1', nickname: 'cn-u1', realm: 'cn', accessToken: '', triggeredBy: 'cron' },
        now,
        'daily',
      )
      await runner.alarm()
      assert.equal(fetchCalls, 0, 'cron 触发遇到当日风控熔断应跳过上游请求')
      const stCron = await runner.status('cn-u1')
      assert.equal(stCron?.done[0]?.ok, true)
      assert.match(stCron?.done[0]?.detail ?? '', /风控安全拦截/)

      // ② manual 手动触发：允许重试，成功后自动解锁
      await runner.start(
        'cn-u1',
        [{ code: 'checkin', action: 'checkin', delayMs: 0 }],
        { uid: 'cn-u1', nickname: 'cn-u1', realm: 'cn', accessToken: '', triggeredBy: 'manual' },
        now + 1000,
        'daily',
      )
      await runner.alarm()
      assert.equal(fetchCalls, 1, '手动触发必须仍允许执行签到')
      const acc = (await pool.listAccounts('cn', now + 2000)).find((a) => a.uid === 'cn-u1')
      assert.equal(acc?.checkinBlockedUntil, undefined, '手动签到成功后应清除风控熔断')
    },
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 2. 自动续期保活串行错峰节流（plugins#2156 / #2610）
// ═══════════════════════════════════════════════════════════════════════════

test('2.1 定时批量保活：严格逐号串行、错峰间隔、单次上限与最久未刷优先、同站门控、退避跳过', async () => {
  resetBuddyRefreshStateForTest()
  resetKeepaliveTurnStateForTest()
  const { runtime } = freshRuntime('keepalive-stagger')
  const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  const dayAgo = now - 30 * 3_600_000

  // 创建 6 个 expiresAt=0 的保活账号，写入时间从老到新：u0 最老，u5 最新；再加 1 个退避中账号 u-backoff；再加 1 个临近过期紧急号 u-urgent
  for (let i = 0; i < 6; i += 1) {
    const uid = `u-ka-${i}`
    await pool.createAccount({ uid, nickname: uid, realm: 'cn', provider: 'buddy' }, dayAgo)
    await pool.putCredential(
      uid,
      {
        provider: 'buddy',
        uid,
        nickname: uid,
        accessToken: `at-${i}`,
        refreshToken: `rt-${i}`,
        expiresAt: 0,
        extras: { realm: 'cn', domain: 'www.workbuddy.cn', enterpriseId: '' },
      },
      dayAgo + i * 60_000,
    )
  }

  // 退避中账号：不应被保活刷新
  await pool.createAccount({ uid: 'u-backoff', nickname: 'u-backoff', realm: 'cn', provider: 'buddy' }, dayAgo)
  await pool.putCredential(
    'u-backoff',
    {
      provider: 'buddy',
      uid: 'u-backoff',
      nickname: 'u-backoff',
      accessToken: 'at-b',
      refreshToken: 'rt-b',
      expiresAt: 0,
      extras: { realm: 'cn', domain: 'www.workbuddy.cn', enterpriseId: '' },
    },
    dayAgo - 60_000,
  )
  await pool.noteRefreshTransientFailure('u-backoff', now - 10_000, {
    kind: 'unsure_refresh',
    reason: '12153 context deadline exceeded',
  })

  // 临近过期（15 分钟内到期）紧急号：应优先执行且不受保活上限阻塞
  await pool.createAccount({ uid: 'u-urgent', nickname: 'u-urgent', realm: 'cn', provider: 'buddy' }, dayAgo)
  await pool.putCredential(
    'u-urgent',
    {
      provider: 'buddy',
      uid: 'u-urgent',
      nickname: 'u-urgent',
      accessToken: 'at-urg',
      refreshToken: 'rt-urg',
      expiresAt: now + 15 * 60_000,
      extras: { realm: 'cn', domain: 'www.workbuddy.cn', enterpriseId: '' },
    },
    now - 3_600_000,
  )

  let inFlight = 0
  let maxConcurrent = 0
  const waits: number[] = []
  await withMockFetch(
    (async (_url: unknown, init?: RequestInit) => {
      inFlight += 1
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      const rt = new Headers(init?.headers).get('x-refresh-token') ?? ''
      inFlight -= 1
      return jsonResp({
        code: 0,
        msg: 'ok',
        data: { accessToken: `new-at-${rt}`, refreshToken: `new-${rt}`, expiresIn: 86_400 },
      })
    }) as unknown as typeof fetch,
    async () => {
      const summary = await refreshExpiringCredentials(runtime.env, now, {
        sleep: async (ms) => { waits.push(ms) },
        random: () => 0.5, // 15s~25s 中点 = 20_000ms
      })

      assert.equal(maxConcurrent, 1, '批量续期必须严格逐号串行')
      assert.equal(summary.skippedBackoff, 1, '处于退避窗内的账号应跳过')
      assert.equal(summary.refreshed, 1 + KEEPALIVE_MAX_PER_RUN, '1 个紧急号 + 默认上限 3 个保活号')
      assert.equal(summary.deferred, 6 - KEEPALIVE_MAX_PER_RUN, '剩余 3 个保活号应顺延下轮')
      assert.deepEqual(
        summary.executedUids,
        ['u-urgent', 'u-ka-0', 'u-ka-1', 'u-ka-2'],
        '紧急号最先执行，保活号按最久未刷顺序执行',
      )
      // 第 0 个无等待；后续 3 个保活号每次均走错峰等待 20_000ms
      assert.deepEqual(waits, [20_000, 20_000, 20_000])

      // 1 分钟后再次触发同一站点：受 5 分钟同站门控保护，不重复保活撞同 IP；
      // 此时 u-backoff 的 1 分钟退避已到期，加上剩余 3 个保活号共 4 个全部顺延
      const summary2 = await refreshExpiringCredentials(runtime.env, now + 60_000, {
        sleep: async () => {},
      })
      assert.equal(summary2.refreshed, 0, '同站 5 分钟门控内不应再次批量保活')
      assert.equal(summary2.deferred, 4, '剩余 3 个保活号 + 退避到期的 u-backoff 均受同站门控顺延')
    },
  )
})

// ═══════════════════════════════════════════════════════════════════════════
// 3. 12153 精细退避与刚续期后偶发 401 容错 + 正常请求成功自动摘帽
// ═══════════════════════════════════════════════════════════════════════════

test('3.1 refreshCredential 与判据：仅 invalid_grant/revoked 判吊销，其余 12153/10000 归 refresh_unsure', async () => {
  const cases = [
    {
      name: '12153 invalid_grant revoked → 立即吊销',
      status: 401,
      body: { code: 12153, msg: 'refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' },
      revoked: true,
      unsure: false,
    },
    {
      name: '12153 revoked 无 invalid_grant → 立即吊销',
      status: 401,
      body: { code: 12153, msg: 'refresh token failed: Refresh Token Revoked' },
      revoked: true,
      unsure: false,
    },
    {
      name: '12153 200 信封内 revoked → 立即吊销',
      status: 200,
      body: { code: 12153, msg: 'refresh token revoked' },
      revoked: true,
      unsure: false,
    },
    {
      name: '12153 idsvc context deadline exceeded (401) → 非吊销可退避',
      status: 401,
      body: { code: 12153, msg: 'refresh token failed:idsvc token: context deadline exceeded' },
      revoked: false,
      unsure: true,
    },
    {
      name: '12153 无文案 (401) → 非吊销可退避',
      status: 401,
      body: { code: 12153 },
      revoked: false,
      unsure: true,
    },
    {
      name: '10000 token format error (401) → 非吊销可退避',
      status: 401,
      body: { code: 10000, msg: '10000:token format error' },
      revoked: false,
      unsure: true,
    },
    {
      name: '普通 401 JSON（非 revoked）→ 非吊销可退避',
      status: 401,
      body: { code: 11001, msg: 'temporary auth service error' },
      revoked: false,
      unsure: true,
    },
  ]

  for (const tc of cases) {
    await withMockFetch(
      (async () => jsonResp(tc.body, tc.status)) as unknown as typeof fetch,
      async () => {
        let caught: unknown
        try {
          await refreshCredential({
            chatBase: 'https://www.workbuddy.cn',
            realm: 'cn',
            refreshToken: 'rt-x',
            accessToken: 'at-x',
            uid: 'u-x',
            enterpriseId: '',
          })
        } catch (err) {
          caught = err
        }
        assert.ok(caught instanceof UpstreamError, tc.name)
        assert.equal(isRefreshRevokedError(caught), tc.revoked, `${tc.name}: revoked`)
        assert.equal(isRefreshUnsureError(caught), tc.unsure, `${tc.name}: unsure`)
      },
    )
  }
})

test('3.2 指数退避阶梯（1/2/4/8/16 分钟）、退避窗并发去重、连续 6 次才标待重登 & 正常成功自动摘帽', async () => {
  // 纯函数退避序列与文案去重签名校验
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((n) => computeRefreshBackoffWaitMs(n)),
    [...REFRESH_BACKOFF_STEPS_MS],
  )
  assert.equal(
    normalizeRefreshErrorSignature('context deadline exceeded (req 7f3a-11c)'),
    normalizeRefreshErrorSignature('context deadline exceeded (req 9b2d-88e)'),
  )

  const { runtime } = freshRuntime('backoff-and-auto-clear')
  const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
  let now = Date.parse('2026-12-25T10:00:00+08:00')

  await pool.createAccount({ uid: 'u-flaky', nickname: 'u-flaky', realm: 'cn', provider: 'buddy' }, now)
  const expectedWaits = [60_000, 120_000, 240_000, 480_000, 960_000]

  for (let i = 1; i <= REFRESH_UNSURE_SAME_LIMIT; i += 1) {
    const r = await pool.noteRefreshTransientFailure('u-flaky', now, {
      kind: 'unsure_refresh',
      reason: `refresh token failed: context deadline exceeded (req 9a0-${i})`,
    })
    assert.equal(r.deduped, false)
    assert.equal(r.streak, i)

    if (i < REFRESH_UNSURE_SAME_LIMIT) {
      assert.equal(r.markedRelogin, false, `第 ${i} 次不应标待重登`)
      assert.equal(r.waitMs, expectedWaits[i - 1], `第 ${i} 次退避应为 ${expectedWaits[i - 1]}ms`)

      // 退避窗内并发撞上的 5 次失败只计 1 次（去重）
      const dup = await pool.noteRefreshTransientFailure('u-flaky', now + 5_000, {
        kind: 'unsure_refresh',
        reason: `refresh token failed: context deadline exceeded (req dup-${i})`,
      })
      assert.equal(dup.deduped, true)
      assert.equal(dup.streak, i)

      const accMid = (await pool.listAccounts('cn', now + 5_000)).find((a) => a.uid === 'u-flaky')
      assert.equal(accMid?.needsRelogin, undefined)
      assert.equal(accMid?.nonRenewable, undefined)
      assert.equal(accMid?.disabled, false)

      now += expectedWaits[i - 1]! + 1_000
    } else {
      assert.equal(r.markedRelogin, true, '同文案连续第 6 次（1+2+4+8+16 分钟后）才标待重登')
    }
  }

  const accMarked = (await pool.listAccounts('cn', now)).find((a) => a.uid === 'u-flaky')
  assert.equal(accMarked?.needsRelogin, true)
  assert.equal(accMarked?.refreshRevoked, undefined, '非吊销超限不得标 refreshRevoked')
  assert.equal(accMarked?.disabled, false)

  // 后续正常请求成功：自动摘帽 needsRelogin 并清零退避计数
  await pool.noteSuccess('u-flaky', now + 10_000)
  const accRecovered = (await pool.listAccounts('cn', now + 10_000)).find((a) => a.uid === 'u-flaky')
  assert.equal(accRecovered?.needsRelogin, undefined, '正常请求成功后应自动摘帽 needsRelogin')
  assert.equal(accRecovered?.refreshFailStreak, undefined)
  assert.equal(accRecovered?.refreshBackoffUntil, undefined)

  // 反例守卫：明确吊销（refreshRevoked=true）的账号，在途请求回 200 不得摘帽
  await pool.createAccount({ uid: 'u-revoked', nickname: 'u-revoked', realm: 'cn', provider: 'buddy' }, now)
  await pool.markNeedsRelogin('u-revoked', 'invalid_grant: refresh token revoked', now, {
    nonRenewable: true,
    refreshRevoked: true,
  })
  await pool.noteSuccess('u-revoked', now + 5_000)
  const stillRevoked = (await pool.listAccounts('cn', now + 5_000)).find((a) => a.uid === 'u-revoked')
  assert.equal(stillRevoked?.needsRelogin, true, '明确吊销的账号在途 200 不得误摘帽')
  assert.equal(stillRevoked?.refreshRevoked, true)
})

test('3.3 刚续期后偶发 401 容错：1/2/4/8/16 分钟退避，变化文案累计 12 次超限，正常请求自动摘帽', async () => {
  // 纯函数验证变化文案累计 12 次收敛
  let prev = undefined
  let t = 1_700_000_000_000
  for (let i = 1; i <= REFRESH_UNSURE_TOTAL_LIMIT; i += 1) {
    const step = advanceRefreshBackoff(prev, {
      now: t,
      kind: 'post_refresh_401',
      reason: `different error word-${String.fromCharCode(97 + (i % 7))}`,
    })
    assert.equal(step.shouldMarkRelogin, i === REFRESH_UNSURE_TOTAL_LIMIT)
    prev = step
    t += step.waitMs + 1_000
  }

  // DO 层刚续期偶发 401 + noteAuthSuccess 自动摘帽
  const { runtime } = freshRuntime('post-refresh-401')
  const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('global'))
  let now = Date.now()
  await pool.createAccount({ uid: 'workbuddy:wb-401', nickname: 'wb-401', realm: 'global', provider: 'workbuddy' }, now)

  const first = await pool.noteRefreshTransientFailure('workbuddy:wb-401', now, {
    kind: 'post_refresh_401',
    reason: 'HTTP 401 invalid_token right after refresh',
  })
  assert.equal(first.markedRelogin, false, '刚续期后偶发 1 次 401 绝不立即标待重登')
  assert.equal(first.waitMs, 60_000)

  const check = await pool.isRefreshBackoffActive('workbuddy:wb-401', now + 30_000)
  assert.equal(check.active, true)

  // 后续余额/请求成功 → noteAuthSuccess 清零退避
  await pool.noteAuthSuccess('workbuddy:wb-401')
  const cleared = await pool.isRefreshBackoffActive('workbuddy:wb-401', now + 30_000)
  assert.equal(cleared.active, false)
  assert.equal(cleared.streak, 0)
})

// ═══════════════════════════════════════════════════════════════════════════
// 4. Schema 数字字符串约束归一 + 正文头部回显剥离 + events.ts memorySize GiB
// ═══════════════════════════════════════════════════════════════════════════

test('4.1 工具 Schema 数字字符串约束归一（防 WorkBuddy 400002），覆盖全部 11 关键字、深层嵌套与 response_format，保护数据键', () => {
  assert.equal(parseSchemaNumericString('minLength', '1'), 1)
  assert.equal(parseSchemaNumericString('minLength', '-1'), undefined)
  assert.equal(parseSchemaNumericString('minLength', '1.5'), undefined)
  assert.equal(parseSchemaNumericString('minimum', '-2.5'), -2.5)
  assert.equal(parseSchemaNumericString('multipleOf', '0.5'), 0.5)
  assert.equal(parseSchemaNumericString('multipleOf', '0'), undefined)
  assert.equal(parseSchemaNumericString('maxItems', '0x10'), undefined)

  const normalized = normalizeToolParameters({
    type: 'OBJECT',
    properties: {
      Message: {
        type: 'STRING',
        minLength: '1',
        maxLength: '2048',
        default: '1',
        const: '2',
        enum: ['1', '2'],
        example: '3',
        examples: ['4'],
      },
      Items: {
        type: 'ARRAY',
        minItems: '2',
        maxItems: '12',
        items: {
          type: 'OBJECT',
          minProperties: '1',
          maxProperties: '8',
          properties: {
            score: {
              type: 'NUMBER',
              minimum: '0.5',
              maximum: '100',
              exclusiveMinimum: '0',
              exclusiveMaximum: '100.5',
              multipleOf: '0.25',
            },
            draft4: {
              type: 'NUMBER',
              minimum: '1',
              exclusiveMinimum: true,
            },
            dirty: {
              type: 'STRING',
              minLength: 'abc',
              maxLength: '-5',
            },
          },
        },
      },
    },
    $defs: {
      Nested: {
        type: 'STRING',
        minLength: '3',
      },
    },
  })

  const props = normalized.properties as Record<string, Record<string, unknown>>
  assert.equal(props.Message?.minLength, 1)
  assert.equal(props.Message?.maxLength, 2048)
  // 数据关键字严禁转为数字
  assert.equal(props.Message?.default, '1')
  assert.equal(props.Message?.const, '2')
  assert.deepEqual(props.Message?.enum, ['1', '2'])
  assert.equal(props.Message?.example, '3')
  assert.deepEqual(props.Message?.examples, ['4'])

  assert.equal(props.Items?.minItems, 2)
  assert.equal(props.Items?.maxItems, 12)
  const itemProps = (props.Items?.items as Record<string, unknown>).properties as Record<string, Record<string, unknown>>
  assert.equal((props.Items?.items as Record<string, unknown>).minProperties, 1)
  assert.equal((props.Items?.items as Record<string, unknown>).maxProperties, 8)
  assert.equal(itemProps.score?.minimum, 0.5)
  assert.equal(itemProps.score?.maximum, 100)
  assert.equal(itemProps.score?.exclusiveMinimum, 0)
  assert.equal(itemProps.score?.exclusiveMaximum, 100.5)
  assert.equal(itemProps.score?.multipleOf, 0.25)
  assert.deepEqual(itemProps.draft4, { type: 'number', exclusiveMinimum: 1 })
  assert.deepEqual(itemProps.dirty, { type: 'string' })
  assert.equal(((normalized.$defs as Record<string, Record<string, unknown>>).Nested)?.minLength, 3)

  // response_format.json_schema.schema 同样支持数字字符串归一
  const rfBody: Record<string, unknown> = {
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'hi' }],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'reply',
        schema: {
          type: 'OBJECT',
          properties: { title: { type: 'STRING', minLength: '1', maxLength: '64' } },
        },
      },
    },
  }
  const prep = prepareChatBody(rfBody)
  const parsedBody = JSON.parse(prep.body) as {
    response_format: { json_schema: { schema: { properties: { title: { minLength: number; maxLength: number } } } } }
  }
  assert.equal(parsedBody.response_format.json_schema.schema.properties.title.minLength, 1)
  assert.equal(parsedBody.response_format.json_schema.schema.properties.title.maxLength, 64)
  assert.equal(normalizeResponseFormatSchema({ response_format: { type: 'text' } }), false)
})

test('4.2 正文头部重复回显 reasoning_content 剥离（流式跨 chunk / 逐字 / 2× 回显 / 非流式 / 防误吞）', async () => {
  const REASONING = 'Interesting findings: 18:07:56 bugcheck 0x119. Let me check the WER report.'
  const ANSWER = '机器是 18:07:56 发生 bugcheck 0x119 后重启的，我来查 WER 报告。'
  assert.ok(REASONING.length >= REASONING_ECHO_MIN_LEN)

  // ① 状态机边界：正常回复首帧透传并切 pass；真前缀结束时吐出不误吞；短思考与超长思考透传
  const normal = createReasoningEchoStripper()
  normal.reason(REASONING)
  assert.equal(normal.push('  Normal reply'), '  Normal reply')
  assert.equal(normal.isPassed(), true)
  assert.equal(normal.end(), '')

  const partial = createReasoningEchoStripper()
  partial.reason(REASONING)
  assert.equal(partial.push('Interesting findings'), '')
  assert.equal(partial.end(), 'Interesting findings')

  const shortR = createReasoningEchoStripper()
  shortR.reason('short text')
  assert.equal(shortR.push('short text + ok'), 'short text + ok')

  const hugeR = createReasoningEchoStripper()
  hugeR.reason('a'.repeat(REASONING_ECHO_MAX_LEN + 10))
  assert.equal(hugeR.push('a'.repeat(30)), 'a'.repeat(30))

  // ② 非流式 aggregateSse：剥离 1× / 2× 回显并保留 reasoning_content 与干净回答
  const chunkLine = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

  const rawLeaked =
    chunkLine({ role: 'assistant', reasoning_content: REASONING.slice(0, 22) }) +
    chunkLine({ reasoning_content: REASONING.slice(22) }) +
    chunkLine({ content: `\n  ${REASONING}${REASONING}${ANSWER}` }) +
    chunkLine({}, 'stop') +
    'data: [DONE]\n\n'
  const agg = aggregateSse(rawLeaked, { model: 'deepseek-v4.1-flash', now: Date.now() })
  assert.equal(agg.choices[0]?.message.reasoning_content, REASONING)
  assert.equal(agg.choices[0]?.message.content, ANSWER)
  assert.equal(stripReasoningEchoPrefix(REASONING, ANSWER), ANSWER)

  // ③ 流式 streamResponse：逐字拆分 + 任意字节切片（13 字节切块）精准剥离回显并保留 tool_calls
  const perCharSse =
    chunkLine({ role: 'assistant', reasoning_content: REASONING.slice(0, 20) }) +
    chunkLine({ reasoning_content: REASONING.slice(20) }) +
    [...(REASONING + ANSWER)].map((ch) => chunkLine({ content: ch })).join('') +
    chunkLine({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{}' } }] }) +
    chunkLine({}, 'tool_calls') +
    'data: [DONE]\n\n'

  const encoded = new TextEncoder().encode(perCharSse)
  const byteStream = new ReadableStream<Uint8Array>({
    start(ctl) {
      for (let i = 0; i < encoded.length; i += 13) ctl.enqueue(encoded.slice(i, i + 13))
      ctl.close()
    },
  })
  const res = await streamResponse(byteStream, { onFirstChunk: () => {}, onError: () => {} })
  const outText = await res.text()
  const events = outText
    .split('\n\n')
    .filter((e) => e.startsWith('data: {'))
    .map((e) => JSON.parse(e.slice(6)) as { choices?: Array<{ delta?: { content?: string; reasoning_content?: string; tool_calls?: Array<{ id?: string }> } }> })

  const gotReasoning = events.map((e) => e.choices?.[0]?.delta?.reasoning_content ?? '').join('')
  const gotContent = events.map((e) => e.choices?.[0]?.delta?.content ?? '').join('')
  assert.equal(gotReasoning, REASONING)
  assert.equal(gotContent, ANSWER)
  assert.equal(events.some((e) => e.choices?.[0]?.delta?.tool_calls?.[0]?.id === 'call_1'), true)

  // ④ 流式真前缀不误吞：短回复为思考真前缀，在 [DONE] 前通过 flush() 完整补发
  const t = createFrameTranslator()
  t.translate(JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { reasoning_content: REASONING }, finish_reason: null }] }))
  const held = t.translate(JSON.stringify({ id: 'c2', object: 'chat.completion.chunk', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { content: 'Interesting findings' }, finish_reason: null }] }))
  assert.equal(held, '')
  const flushed = t.flush()
  assert.ok(flushed.includes('Interesting findings'), '流结束时真前缀必须完整吐出')
})

test('4.3 events.ts memorySize 单位对齐 GiB 正整数（绝不发送字节级数值，plugins#2776）', () => {
  const fp = desktopFingerprint({
    uid: 'u-1',
    nickname: 'n',
    machineId: 'm',
    sessionId: 's',
    now: Date.now(),
  })
  assert.equal(fp.memorySize, DEFAULT_DESKTOP_MEMORY_GIB)
  assert.equal(Number.isInteger(fp.memorySize), true)
  assert.ok((fp.memorySize as number) > 0 && (fp.memorySize as number) < 1024 * 1024)

  // 若传入原始字节数（如 os.totalmem() = 32 GiB 字节），自动换算为 32 GiB 整数
  assert.equal(normalizeMemorySizeGiB(32 * 1024 * 1024 * 1024), 32)
  assert.equal(normalizeMemorySizeGiB(16), 16)
  assert.equal(normalizeMemorySizeGiB(undefined), 24)
  const fpFromBytes = desktopFingerprint({
    uid: 'u-1',
    nickname: 'n',
    machineId: 'm',
    sessionId: 's',
    now: Date.now(),
    memorySize: 64 * 1024 * 1024 * 1024,
  })
  assert.equal(fpFromBytes.memorySize, 64)
})

// ═══════════════════════════════════════════════════════════════════════════
// 5. 国内版 DeepSeek 峰谷时段标识与 kimi-k3.2-flash 5 小时免费窗提示
// ═══════════════════════════════════════════════════════════════════════════

test('5.1 国内版 DeepSeek 峰谷时段判定（UTC+8 工作日 09-12/14-18 为峰，其余及周末为谷）', () => {
  assert.equal(isCnDeepseekModel('buddy/deepseek-v4.1-flash'), true)
  assert.equal(isCnDeepseekModel('deepseek-v4-pro'), true)
  assert.equal(isCnDeepseekModel('buddy/glm-5.3'), false)

  // 2026-12-23 为周三
  const wedMorningPeak = getCnDeepseekPricingPeriod(Date.parse('2026-12-23T10:30:00+08:00'))
  assert.equal(wedMorningPeak.period, 'peak')
  assert.equal(wedMorningPeak.badge, '峰时原价')
  assert.equal(wedMorningPeak.nextChangeAt, Date.parse('2026-12-23T12:00:00+08:00'))

  const wedNoonOff = getCnDeepseekPricingPeriod(Date.parse('2026-12-23T12:30:00+08:00'))
  assert.equal(wedNoonOff.period, 'offpeak')
  assert.equal(wedNoonOff.badge, '谷时 5 折')
  assert.equal(wedNoonOff.nextChangeAt, Date.parse('2026-12-23T14:00:00+08:00'))

  const wedAfternoonPeak = getCnDeepseekPricingPeriod(Date.parse('2026-12-23T15:00:00+08:00'))
  assert.equal(wedAfternoonPeak.period, 'peak')
  assert.equal(wedAfternoonPeak.nextChangeAt, Date.parse('2026-12-23T18:00:00+08:00'))

  const wedNightOff = getCnDeepseekPricingPeriod(Date.parse('2026-12-23T22:00:00+08:00'))
  assert.equal(wedNightOff.period, 'offpeak')
  assert.equal(wedNightOff.nextChangeAt, Date.parse('2026-12-24T09:00:00+08:00'))

  // 2026-12-26 为周六，全天闲时，下次切换为周一 09:00+08（2026-12-28）
  const satNoon = getCnDeepseekPricingPeriod(Date.parse('2026-12-26T10:00:00+08:00'))
  assert.equal(satNoon.period, 'offpeak')
  assert.equal(satNoon.nextChangeAt, Date.parse('2026-12-28T09:00:00+08:00'))
})

test('5.2 kimi-k3.2-flash 5 小时免费窗提示与 annotateModelEntry 透出', () => {
  assert.equal(canonicalDisplayName('kimi-k3-2-flash'), 'Kimi K3.2 Flash')

  const kimiHint = getWorkbuddyFreeWindowHint('workbuddy', 'workbuddy/kimi-k3.2-flash', true)
  assert.deepEqual(kimiHint, KIMI_K32_FLASH_FREE_WINDOW)
  assert.equal(kimiHint?.windowHours, 5)
  assert.equal(kimiHint?.estimatedTokens, 25_000_000)

  // 付费变体或非免费或国内版不误挂国际版免费窗
  assert.equal(getWorkbuddyFreeWindowHint('workbuddy', 'kimi-k3.2-flash-paid', true), undefined)
  assert.equal(getWorkbuddyFreeWindowHint('workbuddy', 'kimi-k3.2-flash', false), undefined)
  assert.equal(getWorkbuddyFreeWindowHint('buddy', 'kimi-k3.2-flash', true), undefined)

  const dsHint = getWorkbuddyFreeWindowHint('workbuddy', 'deepseek-v4.1-flash-sg', true)
  assert.deepEqual(dsHint, WORKBUDDY_DEEPSEEK_FREE_WINDOW)

  // annotateModelEntry：国内版 DeepSeek 附带 pricing_period，且不破坏原 name 格式
  const peakTime = Date.parse('2026-12-23T10:00:00+08:00')
  const cnDs = annotateModelEntry(
    { id: 'buddy/deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', isFree: false, credits: 'x0.11' },
    'buddy',
    peakTime,
  )
  assert.equal((cnDs.pricing_period as { period: string; badge: string })?.period, 'peak')
  assert.equal((cnDs.pricing_period as { period: string; badge: string })?.badge, '峰时原价')
  assert.equal(cnDs.free_window, undefined)

  const cnGlm = annotateModelEntry(
    { id: 'buddy/glm-5.3', name: 'GLM-5.3', credits: 'x0.21' },
    'buddy',
    peakTime,
  )
  assert.equal(cnGlm.pricing_period, undefined)

  // 国际版 kimi-k3.2-flash（免费）附带 5h 免费窗提示
  const intlKimi = annotateModelEntry(
    { id: 'workbuddy/kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', isFree: true, credits: 'x0.00' },
    'workbuddy',
    peakTime,
  )
  assert.equal((intlKimi.free_window as { window_hours: number; estimated_tokens: number })?.window_hours, 5)
  assert.equal((intlKimi.free_window as { window_hours: number; estimated_tokens: number })?.estimated_tokens, 25_000_000)
  assert.equal(intlKimi.pricing_period, undefined)

  // AccountState 归一化保留新增字段且对脏值安全回落
  const base = createAccountState({ uid: 'u-norm', nickname: 'n', realm: 'cn' })
  const normalized = normalizeAccountState({
    ...base,
    checkinBlockedUntil: peakTime + 3600_000,
    checkinBlockedReason: 'blocked for security reasons',
    refreshFailStreak: 3,
    refreshFailSameStreak: 3,
    refreshFailSignature: 'unsure_refresh:timeout',
    refreshBackoffUntil: peakTime + 240_000,
    refreshBackoffKind: 'unsure_refresh',
  })
  assert.equal(normalized?.checkinBlockedUntil, peakTime + 3600_000)
  assert.equal(normalized?.refreshFailStreak, 3)
  assert.equal(normalized?.refreshBackoffKind, 'unsure_refresh')
})
