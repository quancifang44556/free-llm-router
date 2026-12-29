/**
 * v2.0.0 SQLite 存储与账本升级单测。
 *
 * 覆盖：
 * 1. `NodeSqlStorage` / `openSqliteDatabase` 生产 PRAGMA 性能调优（含 `:memory:` 与文件库兼容）；
 * 2. `migrate` 幂等建表与索引检查（`request_logs`、`credit_snapshots`）；
 * 3. `insertRequestLog` / `queryRequestLogs`（多维筛选、全文搜索防注入、分页）/ `clearRequestLogs` / 上限裁剪；
 * 4. `recordCreditSnapshot` 节流去重与 30 天惰性清理；
 * 5. `summarizeCreditDeltas` 精确分段扣分/加分统计（含「先扣 500、再签到 +100、再扣 300」与前置基线）；
 * 6. `queryModelCreditRates` 每 100M Token 实际烧分换算与过滤口径。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  NodeSqlStorage,
  applySqliteProductionPragmas,
  openSqliteDatabase,
} from '../src/server/storage.ts'
import {
  migrate,
  insertRequestLog,
  queryRequestLogs,
  clearRequestLogs,
  recordCreditSnapshot,
  summarizeCreditDeltas,
  queryModelCreditRates,
  type SqlStorage,
} from '../src/store/db.ts'

/** 创建并初始化内存 SQLite 适配器（转型为平台 SqlStorage 接口）。 */
function createMemorySql(): { db: DatabaseSync; sql: SqlStorage } {
  const db = new DatabaseSync(':memory:')
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  return { db, sql }
}

test('SQLite 生产 PRAGMA 调优：兼容 :memory: 与持久化文件库', () => {
  // 1. 内存库不抛异常，且非 WAL 类 PRAGMA 生效
  const memDb = new DatabaseSync(':memory:')
  const memSql = new NodeSqlStorage(memDb)
  const memBusy = memSql.exec<{ timeout: number }>('PRAGMA busy_timeout').one()
  const memCache = memSql.exec<{ cache_size: number }>('PRAGMA cache_size').one()
  const memTemp = memSql.exec<{ temp_store: number }>('PRAGMA temp_store').one()
  assert.equal(memBusy.timeout, 5000)
  assert.equal(memCache.cache_size, -16000)
  assert.equal(memTemp.temp_store, 2) // 2 = MEMORY
  // 重复调用幂等
  applySqliteProductionPragmas(memDb)
  memDb.close()

  // 2. 持久化文件库全部 5 项 PRAGMA 生效（包括 WAL 与 NORMAL）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-route-sqlite-'))
  const dbFile = path.join(tmpDir, 'upgrade.db')
  const fileDb = openSqliteDatabase(dbFile)
  try {
    const fileSql = new NodeSqlStorage(fileDb)
    const journal = fileSql.exec<{ journal_mode: string }>('PRAGMA journal_mode').one()
    const sync = fileSql.exec<{ synchronous: number }>('PRAGMA synchronous').one()
    const busy = fileSql.exec<{ timeout: number }>('PRAGMA busy_timeout').one()
    const cache = fileSql.exec<{ cache_size: number }>('PRAGMA cache_size').one()
    const temp = fileSql.exec<{ temp_store: number }>('PRAGMA temp_store').one()

    assert.equal(journal.journal_mode.toLowerCase(), 'wal')
    assert.equal(sync.synchronous, 1) // 1 = NORMAL
    assert.equal(busy.timeout, 5000)
    assert.equal(cache.cache_size, -16000)
    assert.equal(temp.temp_store, 2)
  } finally {
    fileDb.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('migrate 幂等创建 request_logs、credit_snapshots 表及全部索引', () => {
  const { db, sql } = createMemorySql()
  try {
    // 再次调用 migrate 应完全幂等且不抛错
    migrate(sql)
    migrate(sql)

    const tables = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .toArray()
      .map((r) => r.name)
    assert.ok(tables.includes('request_logs'))
    assert.ok(tables.includes('credit_snapshots'))

    const indexes = sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .toArray()
      .map((r) => r.name)
    for (const idx of [
      'idx_reqlogs_realm_time',
      'idx_reqlogs_realm_model',
      'idx_reqlogs_realm_uid',
      'idx_csnap_realm_uid_at',
      'idx_csnap_realm_at',
    ]) {
      assert.ok(indexes.includes(idx), `缺少索引 ${idx}`)
    }
  } finally {
    db.close()
  }
})

test('request_logs：写入兼容结构、多维参数化筛选、分页与防 SQL 注入', () => {
  const { db, sql } = createMemorySql()
  try {
    const t0 = 1_760_000_000_000
    insertRequestLog(sql, 'cn', {
      id: 'log-1',
      time: t0 + 1000,
      type: 'api',
      model: 'claude-sonnet-4',
      provider: 'buddy',
      uid: 'buddy:u1',
      status: 200,
      durationMs: 1234,
      tokens: { input: 100, output: 250, total: 350 },
      stream: true,
      credit: 1.5,
      fallbackFrom: '',
      ua: 'cursor/1.0',
    })
    insertRequestLog(sql, 'cn', {
      id: 'log-2',
      time: t0 + 2000,
      type: 'error',
      model: 'claude-sonnet-4',
      provider: 'buddy',
      uid: 'buddy:u1',
      status: 429,
      durationMs: 420,
      tokens: { input: 0, output: 0, total: 0 },
      stream: false,
      error: 'rate_limit 100%_quota',
      fallbackFrom: 'gpt-4o',
    })
    insertRequestLog(sql, 'cn', {
      id: 'log-3',
      time: t0 + 3000,
      type: 'mcp',
      model: 'web_search',
      provider: 'qoder',
      uid: 'qoder:u2',
      status: 200,
      durationMs: 800,
      tokens: { input: 10, output: 20, total: 30 },
      stream: false,
    })
    insertRequestLog(sql, 'cn', {
      id: 'log-4',
      time: t0 + 4000,
      type: 'api',
      model: 'gpt-4o',
      provider: 'trae',
      uid: 'trae:u3',
      status: 502,
      durationMs: 2500,
      error: 'upstream bad gateway',
    })
    // 另一个 realm 的数据必须完全隔离
    insertRequestLog(sql, 'global', {
      id: 'log-gl-1',
      time: t0 + 5000,
      type: 'api',
      model: 'claude-sonnet-4',
      provider: 'cline',
      uid: 'cline:g1',
      status: 200,
      durationMs: 300,
      tokens: { input: 50, output: 50, total: 100 },
    })

    // 1. 全量查询（按 time 倒序）与向后兼容结构校验
    const allCn = queryRequestLogs(sql, 'cn')
    assert.equal(allCn.total, 4)
    assert.deepEqual(
      allCn.items.map((x) => x.id),
      ['log-4', 'log-3', 'log-2', 'log-1'],
    )
    const firstItem = allCn.items[3]!
    assert.equal(firstItem.id, 'log-1')
    assert.equal(firstItem.time, t0 + 1000)
    assert.equal(firstItem.type, 'api')
    assert.equal(firstItem.model, 'claude-sonnet-4')
    assert.equal(firstItem.provider, 'buddy')
    assert.equal(firstItem.uid, 'buddy:u1')
    assert.equal(firstItem.status, 200)
    assert.equal(firstItem.durationMs, 1234)
    assert.deepEqual(firstItem.tokens, { input: 100, output: 250, total: 350 })
    assert.equal(firstItem.stream, true)
    assert.equal(firstItem.credit, 1.5)
    assert.equal(firstItem.fallbackFrom, '')
    assert.equal(firstItem.error, '')
    assert.equal(firstItem.ua, 'cursor/1.0')

    // 2. 分页 limit + offset，total 保持总匹配数
    const page2 = queryRequestLogs(sql, 'cn', { limit: 2, offset: 1 })
    assert.equal(page2.total, 4)
    assert.deepEqual(
      page2.items.map((x) => x.id),
      ['log-3', 'log-2'],
    )

    // 3. 多维筛选：model / uid / type / status / since / until
    assert.equal(queryRequestLogs(sql, 'cn', { model: 'claude-sonnet-4' }).total, 2)
    assert.equal(queryRequestLogs(sql, 'cn', { uid: 'qoder:u2' }).total, 1)
    assert.equal(queryRequestLogs(sql, 'cn', { type: 'mcp' }).total, 1)
    assert.deepEqual(
      queryRequestLogs(sql, 'cn', { status: 'ok' }).items.map((x) => x.id),
      ['log-3', 'log-1'],
    )
    assert.deepEqual(
      queryRequestLogs(sql, 'cn', { status: 'error' }).items.map((x) => x.id),
      ['log-4', 'log-2'],
    )
    assert.deepEqual(
      queryRequestLogs(sql, 'cn', { status: 429 }).items.map((x) => x.id),
      ['log-2'],
    )
    assert.deepEqual(
      queryRequestLogs(sql, 'cn', { since: t0 + 2000, until: t0 + 3000 }).items.map((x) => x.id),
      ['log-3', 'log-2'],
    )

    // 4. 关键词搜索：转义 LIKE 特殊字符 `%` / `_` 且防 SQL 注入
    const literalPercent = queryRequestLogs(sql, 'cn', { q: '100%_quota' })
    assert.deepEqual(
      literalPercent.items.map((x) => x.id),
      ['log-2'],
    )
    const injectionAttempt = queryRequestLogs(sql, 'cn', { q: "' OR 1=1 --" })
    assert.equal(injectionAttempt.total, 0)
    assert.equal(injectionAttempt.items.length, 0)

    // 5. 同 id INSERT OR REPLACE 幂等更新
    insertRequestLog(sql, 'cn', {
      id: 'log-1',
      time: t0 + 1000,
      type: 'api',
      model: 'claude-sonnet-4',
      provider: 'buddy',
      uid: 'buddy:u1',
      status: 200,
      durationMs: 999,
      tokens: { input: 200, output: 300, total: 500 },
      credit: 2.0,
    })
    const replaced = queryRequestLogs(sql, 'cn', { q: 'log-1' })
    assert.equal(replaced.total, 1)
    assert.equal(replaced.items[0]?.durationMs, 999)
    assert.equal(replaced.items[0]?.credit, 2)

    // 6. clearRequestLogs 仅清理目标 realm，不误删 global
    clearRequestLogs(sql, 'cn')
    assert.equal(queryRequestLogs(sql, 'cn').total, 0)
    assert.equal(queryRequestLogs(sql, 'global').total, 1)
  } finally {
    db.close()
  }
})

test('request_logs：超过 maxRows 上限时精准裁剪最老记录（同 realm 独立隔离）', () => {
  const { db, sql } = createMemorySql()
  try {
    const base = 1_760_000_000_000
    // 先在 global 写两条，确认裁剪 cn 不伤 global
    insertRequestLog(sql, 'global', { id: 'g1', time: base + 1, model: 'm' }, 5)
    insertRequestLog(sql, 'global', { id: 'g2', time: base + 2, model: 'm' }, 5)

    // 向 cn 连续写入 9 条，maxRows = 5
    for (let i = 1; i <= 9; i += 1) {
      insertRequestLog(
        sql,
        'cn',
        {
          id: `c-${i}`,
          time: base + i * 100,
          model: 'gpt-4o',
          status: 200,
        },
        5,
      )
    }

    const cnRes = queryRequestLogs(sql, 'cn', { limit: 20 })
    assert.equal(cnRes.total, 5)
    assert.deepEqual(
      cnRes.items.map((x) => x.id),
      ['c-9', 'c-8', 'c-7', 'c-6', 'c-5'],
    )

    // global 完好无损
    assert.equal(queryRequestLogs(sql, 'global').total, 2)
  } finally {
    db.close()
  }
})

test('recordCreditSnapshot：节流去重、余额变动立即落盘、以及 90 天惰性清理', () => {
  const { db, sql } = createMemorySql()
  try {
    const DAY = 24 * 60 * 60 * 1000
    const MIN = 60 * 1000
    const now = 1_760_000_000_000
    const minGapMs = 10 * MIN

    // 先写入两条历史记录：91 天前（应被后续惰性清理）与 89 天前（应保留）
    assert.equal(
      recordCreditSnapshot(
        sql,
        { realm: 'cn', uid: 'u-old', provider: 'buddy', credits: 500, at: now - 91 * DAY },
        minGapMs,
      ),
      true,
    )
    assert.equal(
      recordCreditSnapshot(
        sql,
        { realm: 'cn', uid: 'u-keep', provider: 'buddy', credits: 600, at: now - 89 * DAY },
        minGapMs,
      ),
      true,
    )

    // 账号 u1 首条快照：立即落盘
    assert.equal(
      recordCreditSnapshot(
        sql,
        { realm: 'cn', uid: 'u1', provider: 'buddy', credits: 1000, expiring: 200, at: now },
        minGapMs,
      ),
      true,
    )

    // 5 分钟后余额几乎不变（差值 < 0.001）：应被节流跳过
    assert.equal(
      recordCreditSnapshot(
        sql,
        { realm: 'cn', uid: 'u1', provider: 'buddy', credits: 1000.0005, at: now + 5 * MIN },
        minGapMs,
      ),
      false,
    )

    // 6 分钟后余额发生变化（-10）：即便不足 10 分钟也应立即落盘
    assert.equal(
      recordCreditSnapshot(
        sql,
        { realm: 'cn', uid: 'u1', provider: 'buddy', credits: 990, at: now + 6 * MIN },
        minGapMs,
      ),
      true,
    )

    // 再过 10 分钟余额未变：满 minGapMs 间隔应落盘
    assert.equal(
      recordCreditSnapshot(
        sql,
        { realm: 'cn', uid: 'u1', provider: 'buddy', credits: 990, at: now + 16 * MIN },
        minGapMs,
      ),
      true,
    )

    const u1Rows = sql
      .exec<{ credits: number; at: number }>(
        'SELECT credits, at FROM credit_snapshots WHERE realm = ? AND uid = ? ORDER BY at ASC',
        'cn',
        'u1',
      )
      .toArray()
    assert.equal(u1Rows.length, 3)
    assert.deepEqual(
      u1Rows.map((r) => r.credits),
      [1000, 990, 990],
    )

    // 31 天前的快照应已被惰性淘汰，29 天前的仍保留
    const oldCount = sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots WHERE uid = ?', 'u-old')
      .toArray()[0]?.n
    const keepCount = sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM credit_snapshots WHERE uid = ?', 'u-keep')
      .toArray()[0]?.n
    assert.equal(oldCount, 0)
    assert.equal(keepCount, 1)
  } finally {
    db.close()
  }
})

test('summarizeCreditDeltas：精准区分中途签到加分与真实扣分，并衔接区间前基线', () => {
  const { db, sql } = createMemorySql()
  try {
    const HOUR = 60 * 60 * 1000
    const dayStart = 1_760_000_000_000
    const dayEnd = dayStart + 24 * HOUR

    // 账号 A：区间内「先扣 500、再签到 +100、再扣 300」
    // 预期：start=1000, end=300, burned=800, gained=100, netDelta=-700, samples=4
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-a', provider: 'buddy', credits: 1000, at: dayStart + 1 * HOUR }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-a', provider: 'buddy', credits: 500, at: dayStart + 3 * HOUR }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-a', provider: 'buddy', credits: 600, at: dayStart + 5 * HOUR }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-a', provider: 'buddy', credits: 300, at: dayStart + 8 * HOUR }, 0)

    // 账号 B：区间前存在两条历史快照（2500 -> 2000，应以最近一条 2000 作为基线），区间内仅一条 1750
    // 预期：start=2000, end=1750, burned=250, gained=0, netDelta=-250, samples=1
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-b', provider: 'qoder', credits: 2500, at: dayStart - 5 * HOUR }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-b', provider: 'qoder', credits: 2000, at: dayStart - 1 * HOUR }, 0)
    recordCreditSnapshot(sql, { realm: 'cn', uid: 'acc-b', provider: 'qoder', credits: 1750, at: dayStart + 2 * HOUR }, 0)

    // 干扰：global realm 的快照不应混入 cn
    recordCreditSnapshot(sql, { realm: 'global', uid: 'acc-g', provider: 'cline', credits: 9000, at: dayStart + 1 * HOUR }, 0)
    recordCreditSnapshot(sql, { realm: 'global', uid: 'acc-g', provider: 'cline', credits: 1000, at: dayStart + 2 * HOUR }, 0)

    const summary = summarizeCreditDeltas(sql, 'cn', dayStart, dayEnd)
    assert.equal(summary.accounts.length, 2)

    // 按 burned 降序：acc-a (800) 在 acc-b (250) 前
    const accA = summary.accounts[0]!
    assert.deepEqual(accA, {
      uid: 'acc-a',
      provider: 'buddy',
      startCredits: 1000,
      endCredits: 300,
      netDelta: -700,
      burned: 800,
      gained: 100,
      samples: 4,
    })

    const accB = summary.accounts[1]!
    assert.deepEqual(accB, {
      uid: 'acc-b',
      provider: 'qoder',
      startCredits: 2000,
      endCredits: 1750,
      netDelta: -250,
      burned: 250,
      gained: 0,
      samples: 1,
    })

    assert.equal(summary.totalBurned, 1050)
    assert.equal(summary.totalGained, 100)
    assert.equal(summary.totalNetDelta, -950)

    // 非法/空区间返回零汇总
    const empty = summarizeCreditDeltas(sql, 'cn', dayEnd + 1, dayEnd + HOUR)
    assert.deepEqual(empty, { accounts: [], totalBurned: 0, totalGained: 0, totalNetDelta: 0 })
  } finally {
    db.close()
  }
})

test('queryModelCreditRates：按模型聚合成功对话并精确换算每 100M Token 烧分', () => {
  const { db, sql } = createMemorySql()
  try {
    const start = 1_760_000_000_000
    const end = start + 3_600_000

    // claude-sonnet-4：2 次成功 api，总计 1,000,000 tokens，总扣 12.5 分 => 1250 / 100M tokens
    insertRequestLog(sql, 'cn', {
      id: 'r1',
      time: start + 1000,
      type: 'api',
      model: 'claude-sonnet-4',
      provider: 'buddy',
      uid: 'u1',
      status: 200,
      tokens: { input: 400_000, output: 200_000, total: 600_000 },
      credit: 7.5,
    })
    insertRequestLog(sql, 'cn', {
      id: 'r2',
      time: start + 2000,
      type: 'api',
      model: 'claude-sonnet-4',
      provider: 'buddy',
      uid: 'u2',
      status: 201,
      tokens: { input: 200_000, output: 200_000, total: 400_000 },
      credit: 5.0,
    })

    // gpt-4o-mini：1 次成功 api，总计 500,000 tokens，总扣 1 分 => 200 / 100M tokens
    insertRequestLog(sql, 'cn', {
      id: 'r3',
      time: start + 3000,
      type: 'api',
      model: 'gpt-4o-mini',
      provider: 'trae',
      uid: 'u3',
      status: 200,
      tokens: { input: 400_000, output: 100_000, total: 500_000 },
      credit: 1.0,
    })

    // 以下干扰记录均不应计入统计：
    // 1) 非 2xx 状态码
    insertRequestLog(sql, 'cn', {
      id: 'r-err',
      time: start + 4000,
      type: 'api',
      model: 'claude-sonnet-4',
      status: 500,
      tokens: { input: 100_000, output: 50_000, total: 150_000 },
      credit: 99,
    })
    // 2) 非 api 类型
    insertRequestLog(sql, 'cn', {
      id: 'r-mcp',
      time: start + 5000,
      type: 'mcp',
      model: 'web_search',
      status: 200,
      tokens: { input: 10_000, output: 10_000, total: 20_000 },
      credit: 5,
    })
    // 3) 0 token 对话
    insertRequestLog(sql, 'cn', {
      id: 'r-zero',
      time: start + 6000,
      type: 'api',
      model: 'zero-token-model',
      status: 200,
      tokens: { input: 0, output: 0, total: 0 },
      credit: 10,
    })
    // 4) 超出时间区间
    insertRequestLog(sql, 'cn', {
      id: 'r-out-of-range',
      time: end + 1000,
      type: 'api',
      model: 'gpt-4o-mini',
      status: 200,
      tokens: { input: 500_000, output: 500_000, total: 1_000_000 },
      credit: 50,
    })
    // 5) 其他 realm
    insertRequestLog(sql, 'global', {
      id: 'r-global',
      time: start + 1500,
      type: 'api',
      model: 'claude-sonnet-4',
      status: 200,
      tokens: { input: 500_000, output: 500_000, total: 1_000_000 },
      credit: 100,
    })

    const rates = queryModelCreditRates(sql, 'cn', start, end)
    assert.equal(rates.length, 2)
    assert.deepEqual(rates, [
      {
        model: 'claude-sonnet-4',
        requests: 2,
        inputTokens: 600_000,
        outputTokens: 400_000,
        totalCredits: 12.5,
        creditsPer100MTokens: 1250,
      },
      {
        model: 'gpt-4o-mini',
        requests: 1,
        inputTokens: 400_000,
        outputTokens: 100_000,
        totalCredits: 1,
        creditsPer100MTokens: 200,
      },
    ])
  } finally {
    db.close()
  }
})
