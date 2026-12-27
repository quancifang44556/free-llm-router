/**
 * v2.3.23 加固单测：
 * - 供应商自定义域名白名单防 SSRF + CatPaw 登录入口强制 HTTPS；
 * - 积分记账（MCP 通道、小数余额、流式独立 usage.credit）与 SQLite 查询加固；
 * - 出站流取消与流式错误语义（出错不调用 onFinish）；
 * - 状态机（healthy 感知 refreshBackoffUntil、ceiling 独立周期高水位基线）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { createNodeRuntime } from '../src/server/env.js'
import { NodeSqlStorage } from '../src/server/storage.js'
import {
  BAILUCODE_DEFAULT_BASE,
  normalizeBailuBaseUrl,
} from '../src/providers/bailucode.js'
import { COMATE_DEFAULT_HOST, trimComateHost } from '../src/providers/comate.js'
import { resolveTraeEnterpriseConsoleHost } from '../src/providers/trae.js'
import { startCatPawLogin } from '../src/providers/catpaw.js'
import { ProviderError } from '../src/providers/types.js'
import {
  createAccountState,
  healthy,
  healthyForFreeModel,
  normalizeAccountState,
} from '../src/pool/state.js'
import { computeAccountUsedPct, rankAccountsByCeiling } from '../src/pool/schedule.js'
import { migrate, queryDailyCredits, queryModelCostRates, utc8DayString, type SqlStorage } from '../src/store/db.js'
import { streamResponse } from '../src/gateway/server.js'

function freshRuntime(tag: string) {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  const dbPath = path.join(
    process.cwd(),
    '.build',
    `test-v2323-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`,
  )
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix)
  }
  return { runtime: createNodeRuntime(dbPath), dbPath }
}

function wipe(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix)
  }
}

function memorySql(): { sql: SqlStorage; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:')
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  return { sql, db }
}

function traeCredential(extras: Record<string, string>): Parameters<typeof resolveTraeEnterpriseConsoleHost>[0] {
  return {
    provider: 'trae',
    uid: 'trae-test',
    accessToken: 'tok',
    refreshToken: '',
    expiresAt: 0,
    nickname: 'trae',
    extras,
  }
}

test('域名白名单防 SSRF：bailucode / comate / trae 均拒绝内网、非法域名、http:// 与 userinfo', () => {
  // ── BAILU ──
  assert.equal(normalizeBailuBaseUrl('https://bailucode.com/openapi/v1'), 'https://bailucode.com/openapi/v1')
  assert.equal(normalizeBailuBaseUrl('https://api.bailucode.com'), 'https://api.bailucode.com/openapi/v1')
  assert.equal(normalizeBailuBaseUrl('bailucode.com'), 'https://bailucode.com/openapi/v1')
  assert.equal(normalizeBailuBaseUrl(''), BAILUCODE_DEFAULT_BASE)
  for (const bad of [
    'http://bailucode.com/openapi/v1',
    'https://127.0.0.1/openapi/v1',
    'https://10.0.0.1/openapi/v1',
    'https://169.254.169.254/latest',
    'https://evilbailucode.com/openapi/v1',
    'https://bailucode.com.evil.com/openapi/v1',
    'https://sub.bailucode.com.evil.com/openapi/v1',
    'https://user:pass@bailucode.com/openapi/v1',
    'https://user@bailucode.com/openapi/v1',
    'https://evil.com/openapi/v1',
    'not a valid url',
  ]) {
    assert.equal(normalizeBailuBaseUrl(bad), BAILUCODE_DEFAULT_BASE, `BAILU 应拒绝 ${bad}`)
  }

  // ── Comate ──
  assert.equal(trimComateHost('https://comate.baidu.com'), 'https://comate.baidu.com')
  assert.equal(trimComateHost('https://comate.baidu.com/api'), 'https://comate.baidu.com')
  assert.equal(trimComateHost('https://passport.baidu.com/'), 'https://passport.baidu.com')
  assert.equal(trimComateHost(''), COMATE_DEFAULT_HOST)
  for (const bad of [
    'http://comate.baidu.com',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://169.254.169.254',
    'https://evilbaidu.com',
    'https://comate.baidu.com.evil.com',
    'https://baidu.com.evil.com',
    'https://user:pass@comate.baidu.com',
    'https://evil.com',
    ':::',
  ]) {
    assert.equal(trimComateHost(bad), COMATE_DEFAULT_HOST, `Comate 应拒绝 ${bad}`)
  }

  // ── Trae ──
  for (const ok of [
    'https://console.enterprise.trae.cn',
    'https://trae.cn/api',
    'https://foo.trae.cn',
    'https://api.trae.ai',
    'https://www.marscode.cn',
    'https://foo.marscode.com',
    'https://foo.bytedance.com',
  ]) {
    assert.equal(resolveTraeEnterpriseConsoleHost(traeCredential({ api_host: ok })), ok, `Trae 应允许 ${ok}`)
  }
  for (const bad of [
    'http://console.enterprise.trae.cn',
    'https://127.0.0.1',
    'https://169.254.169.254',
    'https://evil.com',
    'https://evil.trae.cn.attacker.com',
    'https://trae.cn.evil.com',
    'https://user:pass@console.enterprise.trae.cn',
    'https://trae-api-cn.mchost.guru',
  ]) {
    assert.equal(resolveTraeEnterpriseConsoleHost(traeCredential({ api_host: bad })), '', `Trae 应拒绝 ${bad}`)
    assert.equal(
      resolveTraeEnterpriseConsoleHost(traeCredential({ api_host: bad, enterprise_id: 'ent-1' })),
      'https://console.enterprise.trae.cn',
      `Trae 非法 api_host 应回落官方企业控制台：${bad}`,
    )
  }
})

test('CatPaw startCatPawLogin 拒绝非 https 登录入口地址', async () => {
  const origFetch = globalThis.fetch
  globalThis.fetch = async () =>
    Response.json({ data: { loginEntryUrl: 'http://127.0.0.1:8080/catpaw-login' } })
  try {
    await assert.rejects(
      () => startCatPawLogin(AbortSignal.timeout(5000)),
      (err: unknown) => err instanceof ProviderError && /https/.test(err.message),
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('AccountPoolDO.appendLog：MCP 通道扣费同样累加当日积分', async () => {
  const { runtime, dbPath } = freshRuntime('mcp-credit')
  try {
    const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    await pool.appendLog({
      id: 'mcp-1',
      time: now,
      type: 'mcp',
      model: 'mcp:generate_video',
      provider: 'workbuddy',
      uid: 'u-mcp-1',
      status: 200,
      durationMs: 120,
      credit: 1.25,
    })
    const dayStart = Date.parse(`${utc8DayString(now)}T00:00:00+08:00`)
    const q = await pool.getDailyCredits(dayStart, dayStart + 86_400_000, utc8DayString(dayStart))
    const row = q.byModel.find((m) => m.model === 'mcp:generate_video')
    assert.ok(row !== undefined, 'MCP 通道扣费应写入 credit_usage_daily')
    assert.equal(row.credits, 1.25)
    assert.equal(row.requests, 1)
  } finally {
    runtime.db.close()
    wipe(dbPath)
  }
})

test('AccountPoolDO.updateBalance：保留小数余额并准确记录 burned', async () => {
  const { runtime, dbPath } = freshRuntime('decimal-balance')
  try {
    const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    const uid = 'u-dec-1'
    await pool.upsertAccount(createAccountState({ uid, provider: 'buddy', realm: 'cn' }), now)

    await pool.updateBalance(uid, now, { credits: 100.8, expiring: 10.25, earliestExpiry: now + 86_400_000 })
    const first = await pool.getAccount(uid)
    assert.ok(first !== undefined)
    assert.equal(first.credits, 100.8, '余额不得被 Math.trunc 截成整数')
    assert.equal(first.creditsExpiring, 10.25)

    await pool.updateBalance(uid, now + 1000, { credits: 100.3, expiring: 10.25, earliestExpiry: now + 86_400_000 })
    const second = await pool.getAccount(uid)
    assert.ok(second !== undefined)
    assert.equal(second.credits, 100.3)

    const deltas = await pool.getCreditDeltas(now - 1, now + 2000)
    const acc = deltas.accounts.find((a) => a.uid === uid)
    assert.ok(acc !== undefined)
    assert.equal(acc.burned, 0.5, '100.8 → 100.3 应记 burned=0.5')
  } finally {
    runtime.db.close()
    wipe(dbPath)
  }
})

test('queryDailyCredits：NaN / 反向区间不抛错；queryModelCostRates WeakMap 缓存按实例与键隔离', () => {
  const { sql: sqlA, db: dbA } = memorySql()
  const { sql: sqlB, db: dbB } = memorySql()
  try {
    for (const args of [
      [Number.NaN, Date.now()],
      [Date.now(), Number.NaN],
      [Date.now() + 1000, Date.now()],
    ] as const) {
      const res = queryDailyCredits(sqlA, 'cn', args[0], args[1], '2026-12-01')
      assert.deepEqual(res, { byModel: [], byAccount: [], trend: [] })
    }

    const now = Date.now()
    const t0 = now - 6 * 3600_000
    const t1 = now - 5 * 3600_000
    const t2 = now - 4 * 3600_000
    const insSnap = (sql: SqlStorage, credits: number, at: number) => {
      sql.exec(
        'INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, at) VALUES (?, ?, ?, ?, ?, ?)',
        'cn',
        'u1',
        'buddy',
        credits,
        0,
        at,
      )
    }
    const insLog = (sql: SqlStorage, at: number) => {
      sql.exec(
        `INSERT INTO request_logs (realm, time, type, model, provider, uid, status, duration_ms, input_tokens, output_tokens, credit)
         VALUES ('cn', ?, 'api', 'buddy/deepseek-v4.1-flash', 'buddy', 'u1', 200, 500, 90000, 10000, 0)`,
        at,
      )
    }
    insSnap(sqlA, 1000, t0)
    insSnap(sqlA, 990, t1)
    insSnap(sqlA, 1090, t2)
    insLog(sqlA, t0 + 10_000)
    insLog(sqlA, t1 + 10_000)

    const first = queryModelCostRates(sqlA, 'cn', now, 30)
    assert.equal(first.length, 1)
    assert.equal(first[0]?.deltaCredits, 10)

    // 清空源表后再次查询仍命中 5 分钟内缓存（证明缓存生效，不重复跑 N×M 查询）
    sqlA.exec('DELETE FROM credit_snapshots')
    sqlA.exec('DELETE FROM request_logs')
    const cached = queryModelCostRates(sqlA, 'cn', now, 30)
    assert.equal(cached.length, 1)
    assert.equal(cached[0]?.deltaCredits, 10)

    // 另一个 SqlStorage 实例不得共享缓存（单测内存库互相隔离）
    assert.deepEqual(queryModelCostRates(sqlB, 'cn', now, 30), [])
    // 同一实例不同 realm 也不得命中
    assert.deepEqual(queryModelCostRates(sqlA, 'global', now, 30), [])
  } finally {
    dbA.close()
    dbB.close()
  }
})

test('healthy / healthyForFreeModel 拦截活跃的 refreshBackoffUntil，过期后恢复', () => {
  const now = 1_700_000_000_000
  const s = createAccountState({ uid: 'u-backoff', nickname: 'b', realm: 'cn' })
  s.refreshBackoffUntil = now + 60_000
  assert.equal(healthy(s, now), false, '退避窗内不得参与常规选号')
  assert.equal(healthyForFreeModel(s, now, 'hy4flash-free', true), false, '免费模型也不得绕过退避')
  assert.equal(healthy(s, now + 60_000), true, '退避到期后恢复健康')
  assert.equal(healthyForFreeModel(s, now + 60_000, 'hy4flash-free', true), true)
})

test('ceiling 独立周期高水位基线：连续 6 次残血刷新后仍保持高 usedPct 并退让', async () => {
  const { runtime, dbPath } = freshRuntime('ceiling-peak')
  try {
    const pool = runtime.env.ACCOUNT_POOL.get(runtime.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()
    const uid = 'u-ceiling'
    await pool.upsertAccount(createAccountState({ uid, provider: 'buddy', realm: 'cn' }), now)

    // 先建立 1000 的高水位，再连续 6 次刷新为残血余额（采样窗口上限 6，初始高点会被挤出）
    await pool.updateBalance(uid, now, { credits: 1000, expiring: 0, earliestExpiry: 0 })
    for (let i = 1; i <= 6; i += 1) {
      await pool.updateBalance(uid, now + i * 1000, {
        credits: 150 - i * 5,
        expiring: 0,
        earliestExpiry: 0,
      })
    }

    const acc = (await pool.getAccount(uid))!
    assert.equal(acc.ceilingPeakCredits, 1000, '高水位基线不得随 6 条采样窗口滚出而丢失')
    assert.ok(acc.samples.length <= 6)
    const metrics = computeAccountUsedPct(acc)
    assert.equal(metrics.hasBaseline, true)
    assert.ok(metrics.usedPct > 85, `残血余额应维持高消耗占比（实际 ${metrics.usedPct}%）`)

    // 与一个低消耗账号同池比较：残血账号必须退让（排在后面）
    const fresh = createAccountState({ uid: 'u-fresh', provider: 'buddy', realm: 'cn' })
    fresh.credits = 900
    fresh.samples = [
      { at: now - 1000, credits: 1000 },
      { at: now, credits: 900 },
    ]
    const ranked = rankAccountsByCeiling([acc, fresh], () => 0, 80)
    assert.deepEqual(
      ranked.map((a) => a.uid),
      ['u-fresh', 'u-ceiling'],
    )

    // normalizeAccountState 安全读取新字段（非法值丢弃）
    const normalized = normalizeAccountState({ ...acc, ceilingPeakCredits: 1000 })
    assert.equal(normalized?.ceilingPeakCredits, 1000)
    const bad = normalizeAccountState({ ...acc, ceilingPeakCredits: Number.NaN })
    assert.equal(bad?.ceilingPeakCredits, undefined)
    const negative = normalizeAccountState({ ...acc, ceilingPeakCredits: -1 })
    assert.equal(negative?.ceilingPeakCredits, undefined)
  } finally {
    runtime.db.close()
    wipe(dbPath)
  }
})

function byteStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    },
  })
}

async function drain(res: Response): Promise<string> {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let out = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += dec.decode(value, { stream: true })
  }
  out += dec.decode()
  return out
}

test('streamResponse：独立提取 { usage: { credit } } 且出错时不调用 onFinish', async () => {
  // ① 仅带 credit、无 prompt_tokens 的 usage 也要提取出来
  const finishes: Array<{ usage: unknown; credit: number | undefined }> = []
  const res1 = await streamResponse(
    byteStream([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }], usage: { credit: 0.35 } })}\n\n`,
      'data: [DONE]\n\n',
    ]),
    {
      onFirstChunk: () => {},
      onError: () => {},
      onFinish: (usage, credit) => finishes.push({ usage, credit }),
    },
  )
  await drain(res1)
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0]?.credit, 0.35, 'usage.credit 应独立于 prompt_tokens 被提取')
  assert.equal(finishes[0]?.usage, undefined)

  // ② 流内错误帧：不得调用 onFinish
  let errorCalls = 0
  let errorFinishCalls = 0
  const res2 = await streamResponse(
    byteStream([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ error: { message: 'upstream boom' } })}\n\n`,
    ]),
    {
      onFirstChunk: () => {},
      onError: () => {
        errorCalls += 1
      },
      onFinish: () => {
        errorFinishCalls += 1
      },
    },
  )
  await drain(res2)
  assert.equal(errorCalls, 1)
  assert.equal(errorFinishCalls, 0, '错误帧终止的流不应调用 onFinish')

  // ③ 传输中断（catch 分支）：同样不得调用 onFinish
  let abortErrors = 0
  let abortFinish = 0
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] })}\n\n`,
        ),
      )
      controller.error(new Error('upstream dropped'))
    },
  })
  const res3 = await streamResponse(broken, {
    onFirstChunk: () => {},
    onError: () => {
      abortErrors += 1
    },
    onFinish: () => {
      abortFinish += 1
    },
  })
  await drain(res3)
  assert.equal(abortErrors, 1)
  assert.equal(abortFinish, 0, '流传输中断不应调用 onFinish')
})
