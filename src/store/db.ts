/**
 * 存储抽象：DO SQLite 之上的极薄封装。
 *
 * ## 为什么不用 KV
 *
 * AGENTS.md §8.2.3 定案：**Free 计划的 KV 只有 1,000 写/天**，且是**最终一致**
 * （≤60s 全局同步）。账号冷却/熔断/租约需要**强一致 + 高频写**，KV 两条都不满足。
 * 故全部状态落在 **DO SQLite**（天然强一致 + 单线程串行）。
 *
 * ## 设计纪律
 *
 * 1. **一次调用 = 一步**（AGENTS.md §8.2.2）：这里的每个方法都只做**一次**
 *    SQLite 往返，不做批量循环。批量遍历由调用方在多次 alarm 里分片完成。
 * 2. **不整包读写**：账号状态按 uid 逐条存取，不把整池序列化成一个大 JSON
 *    （那样每次选号都要反序列化全池，10ms CPU 预算吃不消）。
 */

import {
  codeArtsExpiryAdjustment,
  normalizeExpiryRounding,
  type ExpiryDetails,
  normalizeBalanceUnit,
  type BalanceUnit,
  type ExpiryBucket,
} from '../pool/expiry.js'
import { validCachedTokens, validTokenCount } from './usage.js'

/**
 * DO SQLite 的类型别名。
 *
 * ⚠️ **不要自己手写这个接口**：最初版本为了让单测能提供替身而自定义了一个
 * `exec<T>(...): SqlCursor<T>`，结果与平台真实签名（`exec<T extends
 * Record<string, SqlStorageValue>>`）**不兼容**，所有调用点都报类型错误。
 * 平台类型本身已经是结构化接口，单测替身照它的形状实现即可。
 */
export type SqlStorage = DurableObjectStorage['sql']

/** 创建表结构。幂等，可在构造时安全重复调用。 */
export function migrate(sql: SqlStorage, storage?: Pick<DurableObjectStorage, 'transactionSync'>): void {
  // ── 账号表：主键必须是 **(uid, realm)**，不能只是 uid ──
  //
  // ## 🔴 真实缺陷（2026-10-22 探针实测）
  //
  // 原主键是 `uid PRIMARY KEY`，而 `readAccount(sql, uid)` 只按 uid 查。
  // 但**所有 realm 共用同一个 `router.db`**（`accounts` 是全库一张表；
  // 只有 `system_kv` / `system_alarms` 用 `instanceId` 隔离）。
  // ⇒ 同一个 uid 出现在两个 realm 时，后写的**直接覆盖**先写的那条：
  //
  // ```
  // cn  里 same 的数量: 0      ← 被顶掉了
  // gl  里 same 的数量: 1
  // cn 读到的 nickname: undefined
  // ```
  //
  // 线上目前没触发（uid 都带供应商前缀：`workbuddy:…` / `qodercn:…`，天然不重叠）。
  // 但这是**运气**，不是保证：一旦某家凭据的 uid 是裸 uuid（多家上游确实如此），
  // 两个 realm 就会互相吃掉对方的账号 —— 表现为「账号莫名消失」，极难定位。
  //
  // ⚠️ 迁移必须**幂等且不丢数据**：老表 `uid PRIMARY KEY` 没法 ALTER 改主键，
  // 只能「建新表 → 搬数据 → 换名」。老数据里同一 uid 最多一条（旧主键保证），
  // 故搬迁不会冲突。
  const accountsDdl = (): string => {
    try {
      const rows = sql
        .exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='accounts'")
        .toArray() as Array<{ sql?: string }>
      return rows[0]?.sql ?? ''
    } catch {
      return ''
    }
  }

  sql.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      uid       TEXT NOT NULL,
      realm     TEXT NOT NULL DEFAULT 'cn',
      state     TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (uid, realm)
    )
  `)

  // 老库已存在同一张表时，上面的 `CREATE IF NOT EXISTS` 不会改结构 ⇒ 需要重建。
  const ddl = accountsDdl()
  if (ddl !== '' && !/PRIMARY KEY\s*\(\s*uid\s*,\s*realm\s*\)/i.test(ddl)) {
    sql.exec('DROP TABLE IF EXISTS accounts_migrated')
    sql.exec(`
      CREATE TABLE accounts_migrated (
        uid       TEXT NOT NULL,
        realm     TEXT NOT NULL DEFAULT 'cn',
        state     TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (uid, realm)
      )
    `)
    sql.exec(`
      INSERT OR REPLACE INTO accounts_migrated (uid, realm, state, updated_at)
      SELECT uid, realm, state, updated_at FROM accounts
    `)
    sql.exec('DROP TABLE accounts')
    sql.exec('ALTER TABLE accounts_migrated RENAME TO accounts')
    console.log('[migrate] accounts 主键已升级为 (uid, realm)')
  }

  sql.exec(`CREATE INDEX IF NOT EXISTS idx_accounts_realm ON accounts(realm)`)

  // 会话粘性：会话键 → uid 绑定。带过期时间，由 GC 惰性清理。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      key       TEXT PRIMARY KEY,
      uid       TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`)

  // 任务执行进度：每账号一份（TaskRunner DO 用）。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS task_progress (
      uid        TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // 凭据：**加密后**的密文（见 store/crypto.ts）。
  // ⚠️ 绝不存明文 —— Go 侧明文存盘是已知弱点，本项目不继承（AGENTS.md §7.1）。
  const createCredentials = `CREATE TABLE IF NOT EXISTS credentials (
    uid TEXT NOT NULL, realm TEXT NOT NULL DEFAULT 'cn',
    ciphertext TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (uid, realm)
  )`
  sql.exec(createCredentials)
  if (!sql.exec<{ name: string }>('PRAGMA table_info(credentials)').toArray().some(c => c.name === 'realm')) {
    // Node 共库。旧行没有分片信息，只有唯一归属时才能迁移，不能把同一份密文分给两侧。
    const hasTable = (name: string): boolean =>
      firstRow(sql.exec(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1`, name)) !== undefined
    const upgrade = () => {
      let staging = 'credentials_unassigned'
      if (hasTable(staging)) {
        let suffix = 1
        while (hasTable(`credentials_unassigned_${suffix}`)) suffix += 1
        staging = `credentials_unassigned_${suffix}`
      }
      sql.exec(`ALTER TABLE credentials RENAME TO ${staging}`)
      sql.exec(createCredentials)
      sql.exec(`INSERT INTO credentials (uid, realm, ciphertext, updated_at)
        SELECT c.uid, a.realm, c.ciphertext, c.updated_at FROM ${staging} c
        JOIN accounts a ON a.uid=c.uid GROUP BY c.uid HAVING count(*)=1`)
      sql.exec(`DELETE FROM ${staging} WHERE uid IN (SELECT uid FROM credentials)`)
      if (firstRow(sql.exec(`SELECT 1 FROM ${staging} LIMIT 1`))) {
        console.warn(`[migrate] 旧凭据归属不明，已隔离至 ${staging}，请重新导入相关账号`)
      } else {
        sql.exec(`DROP TABLE ${staging}`)
      }
    }
    if (storage) {
      storage.transactionSync(upgrade)
    } else {
      sql.exec('SAVEPOINT migrate_credentials_v2')
      try {
        upgrade()
        sql.exec('RELEASE migrate_credentials_v2')
      } catch (err) {
        try {
          sql.exec('ROLLBACK TO migrate_credentials_v2')
          sql.exec('RELEASE migrate_credentials_v2')
        } catch {
          // 忽略回滚二次异常，优先抛出原始迁移错误
        }
        throw err
      }
    }
  } else {
    // 每次启动检查隔离表残留，防止静默丢失迁移提示（绝不打印密文）
    const leftoverTables = sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND (name='credentials_unassigned' OR name LIKE 'credentials\\_unassigned\\_%' ESCAPE '\\')",
      )
      .toArray()
    for (const t of leftoverTables) {
      const cnt = firstRow<{ c: number }>(sql.exec(`SELECT count(*) AS c FROM "${t.name.replace(/"/g, '""')}"`))?.c ?? 0
      if (cnt > 0) {
        console.warn(`[migrate] 发现 ${t.name} 仍有 ${cnt} 条归属不明的旧凭据，请重新导入相关账号`)
      }
    }
  }

  // 登录会话：设备码流程的中间状态。
  // ⚠️ 必须持久化（不能放 Worker 内存）：isolate 随时可能被回收，
  // 「发起登录」与「轮询结果」会落到不同 isolate，表现为「state 永远未知」。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS login_sessions (
      state      TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_login_expires ON login_sessions(expires_at)`)

  // 请求日志表：替代原本塞在 system_kv `log:ring` 中硬截断 200 条、每次整块重写的大 JSON。
  // 单行追加 + 多维索引查询 + 按 realm 独立上限裁剪，避免写入放大并支持面板分页筛选。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS request_logs (
      id            TEXT PRIMARY KEY,
      realm         TEXT NOT NULL DEFAULT 'cn',
      time          INTEGER NOT NULL,
      type          TEXT NOT NULL DEFAULT 'api',
      model         TEXT NOT NULL DEFAULT '',
      provider      TEXT NOT NULL DEFAULT '',
      uid           TEXT NOT NULL DEFAULT '',
      status        INTEGER NOT NULL DEFAULT 200,
      duration_ms   INTEGER NOT NULL DEFAULT 0,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      credit        REAL NOT NULL DEFAULT 0,
      fallback_from TEXT NOT NULL DEFAULT '',
      error         TEXT NOT NULL DEFAULT '',
      payload       TEXT NOT NULL DEFAULT '{}',
      usage_accounted INTEGER NOT NULL DEFAULT 0
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_reqlogs_realm_time ON request_logs(realm, time DESC)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_reqlogs_realm_model ON request_logs(realm, model, time DESC)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_reqlogs_realm_uid ON request_logs(realm, uid, time DESC)`)

  // 积分历史快照账本：支撑「今日/近7天各账号真实扣分」与「每 100M Token 实际烧分换算」。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credit_snapshots (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      realm           TEXT NOT NULL DEFAULT 'cn',
      uid             TEXT NOT NULL,
      provider        TEXT NOT NULL DEFAULT 'buddy',
      credits         REAL NOT NULL,
      expiring        REAL NOT NULL DEFAULT 0,
      earliest_expiry INTEGER NOT NULL DEFAULT 0,
      unit            TEXT NOT NULL DEFAULT '',
      expiry_buckets  TEXT NOT NULL DEFAULT '[]',
      at              INTEGER NOT NULL
    )
  `)
  // 幂等升级老库：补齐 earliest_expiry / unit / expiry_buckets 列。
  const snapCols = sql
    .exec<{ name?: string }>('PRAGMA table_info(credit_snapshots)')
    .toArray()
    .map((r) => r.name)
  if (!snapCols.includes('earliest_expiry')) {
    sql.exec('ALTER TABLE credit_snapshots ADD COLUMN earliest_expiry INTEGER NOT NULL DEFAULT 0')
  }
  if (!snapCols.includes('unit')) {
    // 空串表示旧记录未声明单位，交给 normalizeBalanceUnit 按供应商推断，保留显式 credit 的优先级。
    sql.exec("ALTER TABLE credit_snapshots ADD COLUMN unit TEXT NOT NULL DEFAULT ''")
  }
  if (!snapCols.includes('expiry_buckets')) {
    sql.exec("ALTER TABLE credit_snapshots ADD COLUMN expiry_buckets TEXT NOT NULL DEFAULT '[]'")
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_csnap_realm_uid_at ON credit_snapshots(realm, uid, at DESC)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_csnap_realm_at ON credit_snapshots(realm, at DESC)`)

  // 按自然日（UTC+8）累计的积分消耗表：按 (day, model, uid) 一行聚合，不受 request_logs 1 万行滚动裁剪影响。
  // 永久保留日聚合；支持记录有 token 但上游未返 credit 的请求（credit_requests 单独计次）。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credit_usage_daily (
      realm           TEXT NOT NULL DEFAULT 'cn',
      day             TEXT NOT NULL,
      model           TEXT NOT NULL DEFAULT '',
      uid             TEXT NOT NULL DEFAULT '',
      provider        TEXT NOT NULL DEFAULT '',
      credits         REAL NOT NULL DEFAULT 0,
      credit_requests INTEGER NOT NULL DEFAULT 0,
      requests        INTEGER NOT NULL DEFAULT 0,
      input_tokens    INTEGER NOT NULL DEFAULT 0,
      cached_tokens   INTEGER NOT NULL DEFAULT 0,
      output_tokens   INTEGER NOT NULL DEFAULT 0,
      updated_at      INTEGER NOT NULL DEFAULT 0,
      usage_topup     TEXT,
      PRIMARY KEY (realm, day, model, uid)
    )
  `)
  const dailyCols = sql
    .exec<{ name?: string }>('PRAGMA table_info(credit_usage_daily)')
    .toArray()
    .map((r) => r.name)
  if (!dailyCols.includes('credit_requests')) {
    sql.exec('ALTER TABLE credit_usage_daily ADD COLUMN credit_requests INTEGER NOT NULL DEFAULT 0')
  }
  if (!dailyCols.includes('usage_topup')) {
    sql.exec('ALTER TABLE credit_usage_daily ADD COLUMN usage_topup TEXT')
  }
  if (!dailyCols.includes('cached_tokens')) {
    // 旧账没有缓存明细，只对新记录中明确上报的命中量打折。
    sql.exec('ALTER TABLE credit_usage_daily ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0')
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_credit_daily_realm_day ON credit_usage_daily(realm, day)`)

  // 按自然日（UTC+8）与账号聚合的快照变动账本：永久保留每日 burned / gained / expired / net_delta。
  // 同一账号同一天可能切换计量单位。每次切换另起一段，即使切回原单位也不跨段相减。
  const ledgerCols = sql.exec<{ name: string }>('PRAGMA table_info(credit_account_daily)').toArray()
  if (ledgerCols.length && !ledgerCols.some(c => c.name === 'segment')) {
    sql.exec('ALTER TABLE credit_account_daily RENAME TO credit_account_daily_v2')
  }
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credit_account_daily (
      realm         TEXT NOT NULL DEFAULT 'cn',
      day           TEXT NOT NULL,
      uid           TEXT NOT NULL,
      provider      TEXT NOT NULL DEFAULT 'buddy',
      unit          TEXT NOT NULL DEFAULT 'credit',
      burned        REAL NOT NULL DEFAULT 0,
      gained        REAL NOT NULL DEFAULT 0,
      expired       REAL NOT NULL DEFAULT 0,
      net_delta     REAL NOT NULL DEFAULT 0,
      start_credits REAL NOT NULL DEFAULT 0,
      end_credits   REAL NOT NULL DEFAULT 0,
      samples       INTEGER NOT NULL DEFAULT 0,
      updated_at    INTEGER NOT NULL DEFAULT 0,
      segment       INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (realm, day, uid, segment)
    )
  `)
  // 先保留旧表，完整复制后才删除。中途重启可从旧表继续，已复制的段不会重复累加。
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credit_account_daily_v2'").toArray().length) {
    sql.exec(`INSERT INTO credit_account_daily (
        realm, day, uid, provider, unit, burned, gained, expired, net_delta, start_credits, end_credits, samples, updated_at)
      SELECT realm, day, uid, provider, unit, burned, gained, expired, net_delta, start_credits, end_credits, samples, updated_at
      FROM credit_account_daily_v2 WHERE 1
      ON CONFLICT(realm, day, uid, segment) DO NOTHING`)
    sql.exec('DROP TABLE credit_account_daily_v2')
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_credit_acc_daily_realm_day ON credit_account_daily(realm, day)`)

  // 账本一次性回填完成标志表（避免老库升级后首条余额刷新占掉 accCount===0 窗口导致永久漏回填历史快照）。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credit_ledger_meta (
      realm   TEXT NOT NULL,
      key     TEXT NOT NULL,
      done_at INTEGER NOT NULL,
      PRIMARY KEY (realm, key)
    )
  `)
  if (!sql.exec<{ name: string }>('PRAGMA table_info(request_logs)').toArray().some(c => c.name === 'usage_accounted')) {
    sql.exec('ALTER TABLE request_logs ADD COLUMN usage_accounted INTEGER NOT NULL DEFAULT 0')
  }
  // 补列与迁移完成分别判定。即使上次在补列后停机，也会在首次覆盖、裁剪或查询前恢复。
  installUsageMigration(sql)
}

// ─────────────────────────── 凭据 ───────────────────────────

/** 读凭据密文。 */
export function readCredential(sql: SqlStorage, uid: string, realm: string): string | undefined {
  return firstRow(sql.exec<{ ciphertext: string }>('SELECT ciphertext FROM credentials WHERE uid = ? AND realm = ?', uid, realm))
    ?.ciphertext
}

/**
 * 读凭据的最后写入时刻（epoch ms；没有记录返回 `undefined`）。
 *
 * ⚠️ 用途只有**保活节流**：判断「这枚凭据多久没被刷新过了」。
 * 不能拿它当凭据有效性判据 —— 它只说明「我们最后一次写它是什么时候」，
 * 不说明上游是否仍然认它。
 */
export function readCredentialUpdatedAt(sql: SqlStorage, uid: string, realm: string): number | undefined {
  const row = firstRow(sql.exec<{ updated_at: number }>('SELECT updated_at FROM credentials WHERE uid = ? AND realm = ?', uid, realm))
  const at = row?.updated_at
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined
}

/** 写凭据密文（**入参必须是已加密的密文**，本层不做加密）。 */
export function writeCredential(sql: SqlStorage, uid: string, realm: string, ciphertext: string, now: number): void {
  sql.exec(
    `INSERT INTO credentials (uid, realm, ciphertext, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(uid, realm) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
    uid, realm,
    ciphertext,
    now,
  )
}

/** 删凭据。 */
export function deleteCredential(sql: SqlStorage, uid: string, realm: string): void {
  sql.exec('DELETE FROM credentials WHERE uid = ? AND realm = ?', uid, realm)
}

/** 列出所有持有凭据的 uid（不返回密文本身 —— 调用方按需逐条解密）。 */
export function listCredentialUids(sql: SqlStorage, realm: string): string[] {
  return sql
    .exec<{ uid: string }>('SELECT uid FROM credentials WHERE realm = ?', realm)
    .toArray()
    .map((r) => r.uid)
}

// ─────────────────────────── 登录会话 ───────────────────────────

/** 写登录会话（幂等 upsert）。 */
export function writeLoginSession(sql: SqlStorage, state: string, payload: string, expiresAt: number): void {
  sql.exec(
    `INSERT INTO login_sessions (state, payload, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(state) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at`,
    state,
    payload,
    expiresAt,
  )
}

/** 读登录会话；已过期视为不存在（并顺手删除）。 */
export function readLoginSession(sql: SqlStorage, state: string, now: number): string | undefined {
  const row = firstRow(
    sql.exec<{ payload: string; expires_at: number }>(
      'SELECT payload, expires_at FROM login_sessions WHERE state = ?',
      state,
    ),
  )
  if (row === undefined) return undefined
  if (row.expires_at <= now) {
    sql.exec('DELETE FROM login_sessions WHERE state = ?', state)
    return undefined
  }
  return row.payload
}

/** 删登录会话（登录完成后清理）。 */
export function deleteLoginSession(sql: SqlStorage, state: string): void {
  sql.exec('DELETE FROM login_sessions WHERE state = ?', state)
}

/** 清理过期登录会话。 */
export function pruneLoginSessions(sql: SqlStorage, now: number): number {
  const before = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM login_sessions'))?.n ?? 0
  sql.exec('DELETE FROM login_sessions WHERE expires_at <= ?', now)
  const after = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM login_sessions'))?.n ?? 0
  return before - after
}

/**
 * 安全读单行。
 *
 * ⚠️ **不要直接用 `.one()`**：0 行它会**抛异常**
 * （`Expected exactly one result from SQL query, but got no results.`），
 * 而「查不到」在本项目里是完全正常的路径（账号不存在、会话未绑定、进度未创建）。
 *
 * 这个坑是**实测踩到的**：`/admin/tasks/start` 对不存在的账号返回
 * `error code: 1101`（Worker 抛异常），根因就是 `.one()`，
 * 而代码本意是想返回「账号不存在 → 404」。
 * 改用 `toArray()` 取首元素，把「查不到」变成 `undefined` 而不是异常。
 */
function firstRow<T extends Record<string, SqlStorageValue>>(cursor: { toArray(): T[] }): T | undefined {
  const rows = cursor.toArray()
  return rows.length === 0 ? undefined : rows[0]
}

/**
 * 读单条账号状态（JSON 文本）。不存在返回 undefined。
 *
 * ## 🔴 必须带 `realm`（2026-10-22 修）
 *
 * 原来只按 `uid` 查。而**所有 realm 共用同一个 `router.db`** ——
 * 同一个 uid 在两个 realm 各存一份时，只按 uid 查会随机拿到错的那条，
 * 更糟的是 `writeAccount` 那边的 `ON CONFLICT(uid)` 会把它**覆盖掉**。
 *
 * 探针实测：cn 里写一条、global 里写同 uid 一条 ⇒ cn 那条直接消失。
 * 线上目前靠「uid 带供应商前缀」侥幸没撞上，但那是运气不是保证。
 *
 * ⚠️ 参数**不设默认值**：漏传 realm 会静默退回跨 realm 查询，
 * 而那正是要被消灭的行为。让类型系统逼调用方明确。
 */
/**
 * 读单条账号状态（JSON 文本）。不存在返回 undefined。
 *
 * ## 🔴 必须带 `realm`（2026-10-22 修）
 *
 * 原来只按 `uid` 查。而**所有 realm 共用同一个 `router.db`** ——
 * 同一个 uid 在两个 realm 各存一份时，只按 uid 查会拿到**任意一条**
 *（SQLite 不保证顺序），而 `writeAccount` 的 `ON CONFLICT(uid)`
 * 更会把它**覆盖掉**。探针实测：cn 写一条、global 写同 uid ⇒ cn 那条消失。
 *
 * 线上目前靠「uid 带供应商前缀」侥幸没撞上，但那是运气不是保证。
 *
 * ⚠️ 参数**不设默认值**：漏传 realm 会静默退回跨 realm 查询，
 * 而那正是要被消灭的行为。让类型系统逼调用方明确。
 */
export function readAccount(sql: SqlStorage, uid: string, realm: string): string | undefined {
  return firstRow(
    sql.exec<{ state: string }>('SELECT state FROM accounts WHERE uid = ? AND realm = ?', uid, realm),
  )?.state
}

/** 列出某 realm 的全部账号状态（**只取 state 列**，不取多余的）。 */
export function listAccounts(sql: SqlStorage, realm: string): string[] {
  return sql
    .exec<{ state: string }>('SELECT state FROM accounts WHERE realm = ?', realm)
    .toArray()
    .map((row) => row.state)
}

/** 统一提取底层 db 引用作为 WeakMap 键，使包装后的 SqlStorage 共享同一缓存/版本号状态。 */
function accountVersionKey(sql: SqlStorage): object {
  return (sql as { __rawDb?: object }).__rawDb ?? sql
}

// 按底层 db 实例与 realm 追踪 accounts 表写入版本号，
// 避免直接调用 writeAccount / deleteAccount 后上层内存索引读到过期快照。
const sqlAccountVersions = new WeakMap<object, Map<string, number>>()

function bumpSqlAccountVersion(sql: SqlStorage, realm: string): void {
  const key = accountVersionKey(sql)
  let versions = sqlAccountVersions.get(key)
  if (!versions) {
    versions = new Map()
    sqlAccountVersions.set(key, versions)
  }
  versions.set(realm, (versions.get(realm) ?? 0) + 1)
}

/** 返回指定 SqlStorage 与 realm 下 accounts 表的写入版本号（无写入时为 0）。 */
export function accountTableVersion(sql: SqlStorage, realm: string): number {
  return sqlAccountVersions.get(accountVersionKey(sql))?.get(realm) ?? 0
}

/** 写入（upsert）单条账号状态。 */
export function writeAccount(sql: SqlStorage, uid: string, realm: string, state: string, now: number): void {
  sql.exec(
    // ⚠️ 冲突目标必须是**复合主键** `(uid, realm)`（2026-10-22）。
    // 原来写 `ON CONFLICT(uid)` —— 两个 realm 的同 uid 账号会互相覆盖，
    // 且 SQLite 会因找不到唯一约束而报错（表结构已改）。
    `INSERT INTO accounts (uid, realm, state, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(uid, realm) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    uid,
    realm,
    state,
    now,
  )
  bumpSqlAccountVersion(sql, realm)
}

/** 删除单条账号。 */
export function deleteAccount(sql: SqlStorage, uid: string, realm: string): void {
  // ⚠️ 必须带 realm：只按 uid 删会**连带删掉另一个 realm 的同名账号**。
  sql.exec('DELETE FROM accounts WHERE uid = ? AND realm = ?', uid, realm)
  bumpSqlAccountVersion(sql, realm)
}

/** 读会话绑定；已过期视为不存在。 */
export function readSession(sql: SqlStorage, key: string, now: number): string | undefined {
  const row = firstRow(
    sql.exec<{ uid: string; expires_at: number }>(
      'SELECT uid, expires_at FROM sessions WHERE key = ?',
      key,
    ),
  )
  if (row === undefined) return undefined
  if (row.expires_at <= now) return undefined
  return row.uid
}

/** 写会话绑定（含 TTL）。 */
export function writeSession(sql: SqlStorage, key: string, uid: string, expiresAt: number): void {
  sql.exec(
    `INSERT INTO sessions (key, uid, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET uid = excluded.uid, expires_at = excluded.expires_at`,
    key,
    uid,
    expiresAt,
  )
}

/** 删除会话绑定。 */
export function deleteSession(sql: SqlStorage, key: string): void {
  sql.exec('DELETE FROM sessions WHERE key = ?', key)
}

/** 清理过期会话，返回清理条数（用于观测）。 */
export function pruneSessions(sql: SqlStorage, now: number): number {
  const before = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions'))?.n ?? 0
  sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now)
  const after = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions'))?.n ?? 0
  return before - after
}

/** 读任务进度（TaskRunner 用）。 */
export function readProgress(sql: SqlStorage, uid: string): string | undefined {
  return firstRow(sql.exec<{ payload: string }>('SELECT payload FROM task_progress WHERE uid = ?', uid))?.payload
}

/** 写任务进度。 */
export function writeProgress(sql: SqlStorage, uid: string, payload: string, now: number): void {
  sql.exec(
    `INSERT INTO task_progress (uid, payload, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    uid,
    payload,
    now,
  )
}

// ─────────────────────────── 请求日志 ───────────────────────────

/** 写入请求日志时识别的标准字段（额外字段会自动保留到 payload JSON 中）。 */
export interface RequestLogFields {
  id?: string
  time?: number
  type?: string
  model?: string
  provider?: string
  uid?: string
  status?: number
  durationMs?: number
  duration_ms?: number
  tokens?: { input?: number; output?: number; total?: number }
  inputTokens?: number
  cachedTokens?: number
  outputTokens?: number
  input_tokens?: number
  output_tokens?: number
  stream?: boolean
  credit?: number
  fallbackFrom?: string
  fallback_from?: string
  error?: string
}

export type RequestLogInput = RequestLogFields | Record<string, unknown>

export interface RequestLogFilter {
  limit?: number
  offset?: number
  model?: string
  uid?: string
  type?: string
  status?: 'ok' | 'error' | number
  q?: string
  since?: number
  until?: number
}

/** 可跨 Cloudflare Workers RPC 安全序列化的非递归日志值（避免递归 TS2589 与 `unknown` 导致 Stub 缩窄为 `never`）。 */
export type RequestLogScalar = string | number | boolean | null | undefined
export type RequestLogJson =
  | RequestLogScalar
  | RequestLogScalar[]
  | Record<string, RequestLogScalar>

export interface RequestLogQueryResult {
  items: Array<Record<string, RequestLogJson>>
  total: number
}

export interface CreditSnapshotInput {
  realm: string
  uid: string
  provider: string
  credits: number
  expiring?: number
  earliestExpiry?: number
  unit?: BalanceUnit
  expiryBuckets?: ExpiryBucket[]
  expiryRounding?: ExpiryBucket
  at: number
}

export type CreditsPeriodMode = 'day' | 'week' | 'month' | 'all'
export type CreditsWindowKind = 'rolling' | 'calendar'

export interface CreditCrossRow {
  model: string
  uid: string
  provider: string
  credits: number
  creditRequests: number
  requests: number
  inputTokens: number
  cachedTokens?: number
  outputTokens: number
}

export interface CreditPeriodAccountDelta {
  uid: string
  provider: string
  unit: 'credit' | 'token' | 'percent' | 'usd'
  startCredits: number
  endCredits: number
  burned: number
  gained: number
  expired: number
  netDelta: number
  samples: number
}

export interface CreditPeriodTrendPoint {
  bucket: string
  day: string
  credits: number
  snapshotBurned: number
  requests: number
  inputTokens: number
  outputTokens: number
}

export interface CreditsPeriodQueryResult {
  rows: CreditCrossRow[]
  byModel: Array<{
    model: string
    credits: number
    creditRequests: number
    requests: number
    inputTokens: number
    cachedTokens?: number
    outputTokens: number
  }>
  byAccount: Array<{
    uid: string
    provider: string
    credits: number
    creditRequests: number
    requests: number
    inputTokens: number
    cachedTokens?: number
    outputTokens: number
  }>
  deltas: {
    accounts: CreditPeriodAccountDelta[]
    /** 存在单位切换或余额断档时，另附各段的真实起止余额。 */
    segments?: CreditPeriodAccountDelta[]
    totalBurned: number
    totalGained: number
    totalExpired: number
    totalNetDelta: number
  }
  trendGranularity: 'hour' | 'day'
  trend: CreditPeriodTrendPoint[]
  activeDays: number
  earliestDay: string | null
}

export interface SnapshotDeltaPoint {
  unit?: BalanceUnit
  credits: number
  expiring: number
  earliestExpiry: number
  at: number
  expiryBuckets?: ExpiryBucket[] | string
  expiryRounding?: ExpiryBucket
}

export interface SnapshotStepDelta {
  burned: number
  gained: number
  expired: number
}

export interface AccountCreditDelta {
  uid: string
  provider: string
  unit?: BalanceUnit
  startCredits: number
  endCredits: number
  netDelta: number
  burned: number
  gained: number
  samples: number
}

export interface CreditDeltaSummary {
  accounts: AccountCreditDelta[]
  segments?: AccountCreditDelta[]
  totalBurned: number
  totalGained: number
  totalNetDelta: number
}

export interface ModelCreditRate {
  model: string
  requests: number
  inputTokens: number
  outputTokens: number
  totalCredits: number
  creditsPer100MTokens: number
}

/** 将 epoch 毫秒转换为 UTC+8（北京时间）自然日键 `YYYY-MM-DD`。 */
export function utc8DayString(atMs: number): string {
  return new Date(atMs + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/** 累加一笔成功调用记录到当日（UTC+8）积分聚合表（永久保留日聚合，不按 30 天清理）。 */
export function accumulateCreditDaily(
  sql: SqlStorage,
  input: {
    realm: string
    atMs: number
    model: string
    uid: string
    provider: string
    credits: number
    inputTokens?: number
    cachedTokens?: number
    outputTokens?: number
  },
): void {
  ensureUsageMigrated(sql, input.realm)
  const safeCredits = Math.max(0, roundCredit(input.credits))
  const safeIn = validTokenCount(input.inputTokens) ?? 0
  const safeOut = validTokenCount(input.outputTokens) ?? 0
  // 成功调用即计一次请求，是否返回积分或令牌用量不影响请求数。
  const creditReqInc = safeCredits > 0 ? 1 : 0
  const day = utc8DayString(input.atMs)
  sql.exec(
    `INSERT INTO credit_usage_daily (
       realm, day, model, uid, provider, credits, credit_requests, requests, input_tokens, cached_tokens, output_tokens, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
     ON CONFLICT(realm, day, model, uid) DO UPDATE SET
       provider = CASE WHEN excluded.provider <> '' THEN excluded.provider ELSE provider END,
       credits = ROUND(credits + excluded.credits, 6),
       credit_requests = credit_requests + excluded.credit_requests,
       requests = requests + 1,
       input_tokens = input_tokens + excluded.input_tokens,
       cached_tokens = cached_tokens + excluded.cached_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       updated_at = MAX(credit_usage_daily.updated_at, excluded.updated_at)`,
    input.realm,
    day,
    input.model || 'unknown',
    input.uid,
    input.provider,
    safeCredits,
    creditReqInc,
    safeIn,
    validCachedTokens(input.cachedTokens, safeIn),
    safeOut,
    Math.trunc(input.atMs),
  )
}

export interface DailyCreditModelRow {
  model: string
  credits: number
  requests: number
  inputTokens: number
  outputTokens: number
}

export interface DailyCreditAccountRow {
  uid: string
  credits: number
  requests: number
  inputTokens: number
  outputTokens: number
}

export interface DailyCreditDayPoint {
  day: string
  credits: number
  requests: number
}

/**
 * 查询指定 UTC+8 自然日区间 [sinceMs, untilMs] 内按模型与按账号聚合的真实积分消耗，
 * 同时返回从 trendStartMs 起至 untilMs 的近 N 日每日消耗趋势。
 */
export function queryDailyCredits(
  sql: SqlStorage,
  realm: string,
  sinceMs: number,
  untilMs: number,
  trendStartDay: string,
): {
  byModel: DailyCreditModelRow[]
  byAccount: DailyCreditAccountRow[]
  trend: DailyCreditDayPoint[]
} {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs > untilMs) {
    return { byModel: [], byAccount: [], trend: [] }
  }
  ensureUsageMigrated(sql, realm)
  const sinceDay = utc8DayString(sinceMs)
  const untilDay = utc8DayString(Math.max(sinceMs, untilMs - 1))

  const modelRows = sql
    .exec<{
      model: string
      credits: number | null
      requests: number | null
      input_tokens: number | null
      output_tokens: number | null
    }>(
      `SELECT model,
              SUM(credits) AS credits,
              SUM(requests) AS requests,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens
       FROM credit_usage_daily
       WHERE realm = ? AND day >= ? AND day <= ?
       GROUP BY model
       ORDER BY credits DESC, requests DESC, model ASC`,
      realm,
      sinceDay,
      untilDay,
    )
    .toArray()

  const accountRows = sql
    .exec<{
      uid: string
      credits: number | null
      requests: number | null
      input_tokens: number | null
      output_tokens: number | null
    }>(
      `SELECT uid,
              SUM(credits) AS credits,
              SUM(requests) AS requests,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens
       FROM credit_usage_daily
       WHERE realm = ? AND day >= ? AND day <= ?
       GROUP BY uid
       ORDER BY credits DESC, requests DESC, uid ASC`,
      realm,
      sinceDay,
      untilDay,
    )
    .toArray()

  const trendRows = sql
    .exec<{ day: string; credits: number | null; requests: number | null }>(
      `SELECT day, SUM(credits) AS credits, SUM(requests) AS requests
       FROM credit_usage_daily
       WHERE realm = ? AND day >= ? AND day <= ?
       GROUP BY day
       ORDER BY day ASC`,
      realm,
      trendStartDay,
      untilDay,
    )
    .toArray()

  return {
    byModel: modelRows.map((r) => ({
      model: r.model,
      credits: roundCredit(Number(r.credits) || 0),
      requests: Number(r.requests) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
    })),
    byAccount: accountRows.map((r) => ({
      uid: r.uid,
      credits: roundCredit(Number(r.credits) || 0),
      requests: Number(r.requests) || 0,
      inputTokens: Number(r.input_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
    })),
    trend: trendRows.map((r) => ({
      day: r.day,
      credits: roundCredit(Number(r.credits) || 0),
      requests: Number(r.requests) || 0,
    })),
  }
}

const REQUEST_LOG_CORE_KEYS = new Set([
  'id',
  'realm',
  'time',
  'type',
  'model',
  'provider',
  'uid',
  'status',
  'durationMs',
  'duration_ms',
  'tokens',
  'inputTokens',
  'outputTokens',
  'input_tokens',
  'output_tokens',
  'credit',
  'fallbackFrom',
  'fallback_from',
  'error',
])

const CREDIT_SNAPSHOT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** 进程内轻量自增序号，避免同一毫秒缺省 id 碰撞。 */
let requestLogSeq = 0

const REQUEST_LOG_LIMIT = 10_000
// 0 表示尚未核对或非成功调用。请求、付费、输入和输出分别确认，无法确认的部分仅可撤销补差。
const USAGE_REQUEST = 1
const USAGE_CREDIT = 2
const USAGE_INPUT = 4
const USAGE_OUTPUT = 8
const USAGE_ALL = USAGE_REQUEST | USAGE_CREDIT | USAGE_INPUT | USAGE_OUTPUT
const USAGE_TOPUP_ONLY = 16
const MICRO = 1_000_000
const MAX_SCALED_CREDITS = Number.MAX_SAFE_INTEGER / MICRO
// 旧明细可能保留七位以上小数。所有日志窗口都先逐笔量化，空窗口按零处理。
const CREDIT_MICRO_SQL = 'CASE WHEN credit > 0 THEN ROUND(credit * 1000000) ELSE 0 END'
const CREDIT_MICRO_SUM_SQL = `TOTAL(${CREDIT_MICRO_SQL})`
const CREDIT_SUM_SQL = `${CREDIT_MICRO_SUM_SQL} / 1000000.0`

/** 余额和每笔扣费分别量化后再相减，避免同一差额在不同路径上舍入方向不同。 */
function toMicroCredits(value: number): number {
  return Number.isFinite(value) ? Math.round(value * MICRO) : 0
}

/** 消除 IEEE 754 浮点尾差与 `-0`。 */
function roundCredit(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (Math.abs(value) >= MAX_SCALED_CREDITS) return value
  const rounded = toMicroCredits(value) / MICRO
  return rounded === 0 ? 0 : rounded
}

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function toNonNegInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback
}

/**
 * 写入单条请求日志，并按 `maxRows` 轻量裁剪当前 `realm` 最老的溢出记录。
 *
 * 按 `id` 原位覆盖，保留同毫秒内的裁剪顺序；溢出时利用
 * `idx_reqlogs_realm_time` 反向定位最老记录精准删除，避免全表扫描与体积膨胀。
 */
export function insertRequestLog(
  sql: SqlStorage,
  realm: string,
  entry: RequestLogInput,
  maxRows?: number,
): string {
  return insertRequestLogRow(sql, realm, entry, maxRows).id
}

type RequestUsage = {
  realm: string; time: number; type: string; status: number; model: string; uid: string
  provider: string; credit: number; inputTokens: number; cachedTokens: number; outputTokens: number
}

/** 返回原记录及实际写入的统计字段，明细与实时日账共用同一时间、请求类型及用量口径。 */
export function insertRequestLogRow(
  sql: SqlStorage, realm: string, entry: RequestLogInput, maxRows = REQUEST_LOG_LIMIT, accountUsage = false,
) {
  const raw = entry as Record<string, unknown>
  const time = typeof raw.time === 'number' && Number.isFinite(raw.time) ? Math.trunc(raw.time) : Date.now()
  const id =
    typeof raw.id === 'string' && raw.id.length > 0
      ? raw.id
      : `${time.toString(36)}-${(++requestLogSeq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const status = Math.trunc(toFiniteNumber(raw.status, 200))
  const type =
    typeof raw.type === 'string' && raw.type.length > 0
      ? raw.type
      : status >= 400
        ? 'error'
        : 'api'
  const model = typeof raw.model === 'string' ? raw.model : ''
  const provider = typeof raw.provider === 'string' ? raw.provider : ''
  const uid = typeof raw.uid === 'string' ? raw.uid : ''
  const durationMs = toNonNegInt(raw.durationMs ?? raw.duration_ms, 0)

  const tokensObj =
    raw.tokens !== null && typeof raw.tokens === 'object' && !Array.isArray(raw.tokens)
      ? (raw.tokens as Record<string, unknown>)
      : undefined
  const inputTokens = validTokenCount(tokensObj?.input ?? raw.inputTokens ?? raw.input_tokens) ?? 0
  const cachedTokens = validCachedTokens(raw.cachedTokens, inputTokens)
  const outputTokens = validTokenCount(tokensObj?.output ?? raw.outputTokens ?? raw.output_tokens) ?? 0
  const credit = roundCredit(toFiniteNumber(raw.credit, 0))
  const fallbackFrom =
    typeof raw.fallbackFrom === 'string'
      ? raw.fallbackFrom
      : typeof raw.fallback_from === 'string'
        ? raw.fallback_from
        : ''
  const error = typeof raw.error === 'string' ? raw.error : ''

  // 将 stream 与其他非核心扩展字段紧凑落入 payload JSON，保证查询反序列化无损兼容。
  const extra: Record<string, unknown> = { stream: Boolean(raw.stream) }
  for (const [k, v] of Object.entries(raw)) {
    if (REQUEST_LOG_CORE_KEYS.has(k) || k === 'stream' || v === undefined) continue
    extra[k] = v
  }
  // 明细复用 payload，同一 id 覆盖时按原值回冲日账，不依赖已裁剪的历史日志。
  if (cachedTokens > 0 || raw.cachedTokens === 0) extra.cachedTokens = cachedTokens
  else delete extra.cachedTokens
  let payload = '{}'
  try {
    payload = JSON.stringify(extra)
  } catch {
    payload = JSON.stringify({ stream: Boolean(raw.stream), cachedTokens })
  }

  // 主键只有 id。共库中同一条日志也可能从其他分片迁入，必须以原行的 realm 回冲。
  ensureUsageMigrated(sql, realm)
  const readPrevious = () => firstRow(sql.exec<RequestUsage & { accounted: number }>(
    `SELECT realm, time, type, status, model, uid, provider, credit,
            ${USAGE_INPUT_SQL} AS inputTokens, ${USAGE_OUTPUT_SQL} AS outputTokens, usage_accounted AS accounted,
            ${USAGE_CACHED_SQL} AS cachedTokens
     FROM request_logs WHERE id = ?`, id,
  ))
  const found = readPrevious()
  const previous = found && found.realm !== realm && ensureUsageMigrated(sql, found.realm) ? readPrevious() : found
  const usage = { realm, time, type, status, model, uid, provider, credit, inputTokens, cachedTokens, outputTokens }
  const replay = previous && previous.realm === realm && utc8DayString(previous.time) === utc8DayString(time) &&
    previous.uid === uid && previous.model === model && previous.provider === provider && previous.type === type &&
    previous.status === status && previous.credit === credit && previous.inputTokens === inputTokens &&
    previous.outputTokens === outputTokens && previous.cachedTokens === cachedTokens
  sql.exec(
    `INSERT INTO request_logs (
       id, realm, time, type, model, provider, uid, status,
       duration_ms, input_tokens, output_tokens, credit, fallback_from, error, payload, usage_accounted
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       realm=excluded.realm, time=excluded.time, type=excluded.type, model=excluded.model,
       provider=excluded.provider, uid=excluded.uid, status=excluded.status, duration_ms=excluded.duration_ms,
       input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens, credit=excluded.credit,
       fallback_from=excluded.fallback_from, error=excluded.error, payload=excluded.payload,
       usage_accounted=excluded.usage_accounted`,
    id,
    realm,
    time,
    type,
    model,
    provider,
    uid,
    status,
    durationMs,
    inputTokens,
    outputTokens,
    credit,
    fallbackFrom,
    error,
    payload,
    replay ? previous.accounted : accountUsage && countsForUsage(usage) ? USAGE_ALL : 0,
  )

  const cap = Number.isFinite(maxRows) ? Math.max(0, Math.trunc(maxRows)) : REQUEST_LOG_LIMIT
  // 进程内按 SqlStorage 实例 + realm 缓存行数，避免每次写日志都做一次 COUNT(*) 扫描；
  // 首次未知时 COUNT 一次初始化，裁剪/清空时同步回写缓存。
  let counts = requestLogCountCache.get(accountVersionKey(sql))
  if (counts === undefined) {
    counts = new Map<string, number>()
    requestLogCountCache.set(accountVersionKey(sql), counts)
  }
  if (previous && previous.realm !== realm) counts.delete(previous.realm)
  if (cap === 0) {
    sql.exec('DELETE FROM request_logs WHERE realm = ?', realm)
    counts.set(realm, 0)
  } else {
    let total = counts.get(realm)
    if (total === undefined) {
      total = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs WHERE realm = ?', realm))?.n ?? 0
    } else if (previous?.realm !== realm) {
      total += 1
    }
    if (total > cap) {
      const excess = total - cap
      sql.exec(
        `DELETE FROM request_logs
         WHERE id IN (
           SELECT id FROM request_logs
           WHERE realm = ?
           ORDER BY time ASC, rowid ASC
           LIMIT ?
         )`,
        realm,
        excess,
      )
      total = cap
    }
    counts.set(realm, total)
  }

  // 直接导入不走实时日账。即使本进程已查过汇总，下一次查询也要补齐新增明细。
  if (!accountUsage && countsForUsage(usage)) creditLedgerBackfillDone.get(accountVersionKey(sql))?.delete(realm)
  return { id, ...usage, previous, replay }
}

const requestLogCountCache = new WeakMap<object, Map<string, number>>()

function countsForUsage(row: RequestUsage): boolean {
  return (row.type === 'api' || row.type === 'mcp') && row.status >= 200 && row.status < 300
}

/** 仅撤销被覆盖的成功请求。正常滚动裁剪的明细仍计入永久日账。 */
function updateRequestUsage(sql: SqlStorage, row: ReturnType<typeof insertRequestLogRow>): void {
  const { previous } = row
  if (row.replay) return
  if (previous && countsForUsage(previous)) {
    const day = utc8DayString(previous.time)
    const model = previous.model || 'unknown'
    const key = [previous.realm, day, model, previous.uid]
    const current = firstRow(sql.exec<{
      requests: number; paid: number; credits: number; input: number; output: number; cached: number; topup: string | null
    }>(
      `SELECT requests, credit_requests AS paid, credits, input_tokens AS input, output_tokens AS output,
              cached_tokens AS cached, usage_topup AS topup
       FROM credit_usage_daily WHERE realm = ? AND day = ? AND model = ? AND uid = ?`, ...key,
    ))
    if (current && previous.accounted) {
      // 新明细已写入，下面单独累加。原贡献的各维度独立撤销，不能从付费推断令牌也已入账。
      const { startMs, endMs } = utc8DayBounds(day)
      const remaining = sql.exec<{
        requests: number; paid: number; micros: number; input: number; output: number; cached: number
      }>(
        `SELECT COUNT(*) AS requests, COUNT(CASE WHEN credit > 0 THEN 1 END) AS paid,
                ${CREDIT_MICRO_SUM_SQL} AS micros,
                TOTAL(${USAGE_INPUT_SQL}) AS input, TOTAL(${USAGE_OUTPUT_SQL}) AS output, TOTAL(${USAGE_CACHED_SQL}) AS cached
         FROM request_logs
         WHERE realm = ? AND uid = ? AND time >= ? AND time < ? AND id <> ?
           AND ${USAGE_MODEL_SQL} = ? AND ${USAGE_FILTER_SQL}`,
        previous.realm, previous.uid, startMs, endMs, row.id, model,
      ).one()
      const bounds: { floor: number[]; extra: number[] } | null = current.topup ? JSON.parse(current.topup) : null
      const revoke = (index: number, bit: number, value: number, amount: number, retained: number) => {
        const confirmed = previous.accounted & bit
        const extra = bounds?.extra[index] ?? 0
        const debit = Math.max(0, confirmed ? amount : Math.min(amount, extra))
        const next = Math.max(bounds?.floor[index] ?? 0, retained, value - debit)
        // 其余明细或历史下界限制了回冲时，只消耗实际撤销的补差。
        if (!confirmed && bounds && next < value) bounds.extra[index] = extra - (value - next)
        return next
      }
      const paid = revoke(1, USAGE_CREDIT, current.paid, Number(previous.credit > 0), remaining.paid)
      const input = revoke(3, USAGE_INPUT, current.input, previous.inputTokens, remaining.input)
      const output = revoke(4, USAGE_OUTPUT, current.output, previous.outputTokens, remaining.output)
      // 缓存和输入共用入账标记，撤销时各自保护已裁剪的历史下界以及其余可见贡献。
      const cached = Math.min(input, revoke(5, USAGE_INPUT, current.cached, previous.cachedTokens, remaining.cached))
      // 已无计费请求时清掉旧版舍入尾差。计费明细完整时逐笔复算。
      const corrected = revoke(2, USAGE_CREDIT, toMicroCredits(current.credits), toMicroCredits(previous.credit), remaining.micros)
      const micros = paid === 0 ? 0 : paid === remaining.paid && !bounds?.floor[1] ? remaining.micros : corrected
      const requests = Math.max(revoke(0, USAGE_REQUEST, current.requests, 1, remaining.requests),
        paid, input > 0 || output > 0 ? 1 : 0)
      if (requests === 0) {
        sql.exec('DELETE FROM credit_usage_daily WHERE realm = ? AND day = ? AND model = ? AND uid = ?', ...key)
      } else {
        sql.exec(
          `UPDATE credit_usage_daily SET requests = ?, credit_requests = ?, credits = ?, input_tokens = ?, output_tokens = ?,
             cached_tokens = ?, usage_topup = ? WHERE realm = ? AND day = ? AND model = ? AND uid = ?`,
          requests, paid, micros / MICRO, input, output, cached, bounds ? JSON.stringify(bounds) : null, ...key,
        )
      }
    }
  }
  if (countsForUsage(row)) {
    accumulateCreditDaily(sql, {
      realm: row.realm, atMs: row.time, model: row.model, uid: row.uid, provider: row.provider,
      credits: row.credit, inputTokens: row.inputTokens, cachedTokens: row.cachedTokens, outputTokens: row.outputTokens,
    })
  }
}

/** 明细、旧贡献回冲和新贡献累加必须同时成功，否则重试时找不到原始贡献。 */
export function appendRequestLogWithUsage(storage: DurableObjectStorage, realm: string, entry: RequestLogInput): void {
  const { sql } = storage
  const write = () => updateRequestUsage(sql, insertRequestLogRow(sql, realm, entry, REQUEST_LOG_LIMIT, true))
  try {
    if (typeof storage.transactionSync === 'function') {
      storage.transactionSync(write)
    } else {
      // 本地 SQLite 适配器没有同步事务接口，使用可嵌套的保存点。
      sql.exec('SAVEPOINT request_usage')
      try {
        write()
        sql.exec('RELEASE request_usage')
      } catch (error) {
        sql.exec('ROLLBACK TO request_usage')
        sql.exec('RELEASE request_usage')
        throw error
      }
    }
  } catch (error) {
    requestLogCountCache.delete(accountVersionKey(sql))
    throw error
  }
}

/**
 * 多维参数化分页查询请求日志（全走 `?` 绑定防 SQL 注入）。
 *
 * 返回条目结构与既有 `/admin/logs` 保持完全向后兼容。
 */
export function queryRequestLogs(
  sql: SqlStorage,
  realm: string,
  filter?: RequestLogFilter,
): RequestLogQueryResult {
  const conditions: string[] = ['realm = ?']
  const params: SqlStorageValue[] = [realm]

  if (typeof filter?.model === 'string' && filter.model.length > 0) {
    conditions.push('model = ?')
    params.push(filter.model)
  }
  if (typeof filter?.uid === 'string' && filter.uid.length > 0) {
    conditions.push('uid = ?')
    params.push(filter.uid)
  }
  if (typeof filter?.type === 'string' && filter.type.length > 0) {
    conditions.push('type = ?')
    params.push(filter.type)
  }
  if (filter?.status === 'ok') {
    conditions.push('status >= 200 AND status < 400')
  } else if (filter?.status === 'error') {
    conditions.push('(status < 200 OR status >= 400)')
  } else if (typeof filter?.status === 'number' && Number.isFinite(filter.status)) {
    conditions.push('status = ?')
    params.push(Math.trunc(filter.status))
  }
  if (typeof filter?.since === 'number' && Number.isFinite(filter.since)) {
    conditions.push('time >= ?')
    params.push(Math.trunc(filter.since))
  }
  if (typeof filter?.until === 'number' && Number.isFinite(filter.until)) {
    conditions.push('time <= ?')
    params.push(Math.trunc(filter.until))
  }

  const q = typeof filter?.q === 'string' ? filter.q.trim() : ''
  if (q.length > 0) {
    // 转义 LIKE 通配符，防止用户输入 `%` / `_` 改变匹配语义。
    const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`)
    const pattern = `%${escaped}%`
    conditions.push(
      `(model LIKE ? ESCAPE '\\' OR provider LIKE ? ESCAPE '\\' OR uid LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\' OR fallback_from LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' OR payload LIKE ? ESCAPE '\\')`,
    )
    params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern)
  }

  const whereClause = conditions.join(' AND ')
  const total =
    firstRow(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM request_logs WHERE ${whereClause}`, ...params))?.n ?? 0

  const rawLimit = filter?.limit
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 0
      ? Math.min(Math.trunc(rawLimit), 1000)
      : 100
  const rawOffset = filter?.offset
  const offset =
    typeof rawOffset === 'number' && Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0

  if (limit === 0 || total === 0) {
    return { items: [], total }
  }

  type RequestLogRow = {
    id: string
    time: number
    type: string
    model: string
    provider: string
    uid: string
    status: number
    duration_ms: number
    input_tokens: number
    output_tokens: number
    credit: number
    fallback_from: string
    error: string
    payload: string
  }

  const rows = sql
    .exec<RequestLogRow>(
      `SELECT id, time, type, model, provider, uid, status, duration_ms,
              input_tokens, output_tokens, credit, fallback_from, error, payload
       FROM request_logs
       WHERE ${whereClause}
       ORDER BY time DESC, rowid DESC
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    )
    .toArray()

  const items = rows.map((row): Record<string, RequestLogJson> => {
    let extra: Record<string, RequestLogJson> = {}
    if (row.payload && row.payload !== '{}') {
      try {
        const parsed = JSON.parse(row.payload) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          extra = parsed as Record<string, RequestLogJson>
        }
      } catch {
        extra = {}
      }
    }
    const input = Number(row.input_tokens) || 0
    const output = Number(row.output_tokens) || 0
    return {
      ...extra,
      id: row.id,
      time: row.time,
      type: row.type,
      model: row.model,
      provider: row.provider,
      uid: row.uid,
      status: row.status,
      durationMs: row.duration_ms,
      tokens: {
        input,
        output,
        total: input + output,
      },
      stream: Boolean(extra.stream),
      error: row.error,
      credit: row.credit,
      fallbackFrom: row.fallback_from,
    }
  })

  return { items, total }
}

/** 清空指定 `realm` 的请求日志（不影响其他 `realm`）。 */
export function clearRequestLogs(sql: SqlStorage, realm: string): void {
  ensureUsageMigrated(sql, realm)
  sql.exec('DELETE FROM request_logs WHERE realm = ?', realm)
  requestLogCountCache.get(accountVersionKey(sql))?.set(realm, 0)
}

// ─────────────────────────── 积分快照与账本统计 ───────────────────────────

/** 兼容纯数组快照与曾将舍入差挂在首桶上的快照。新格式把两者独立保存在原列。 */
export function parseExpiryDetails(raw: SnapshotDeltaPoint['expiryBuckets'], rounding?: ExpiryBucket): ExpiryDetails {
  let list: unknown = raw
  if (typeof raw === 'string') {
    if (!raw || raw === '[]') return { expiryBuckets: [] }
    try {
      list = JSON.parse(raw)
    } catch {
      return { expiryBuckets: [] }
    }
  }
  if (list && typeof list === 'object' && !Array.isArray(list)) {
    const envelope = list as Partial<ExpiryDetails>
    rounding ??= envelope.expiryRounding
    list = envelope.expiryBuckets
  }
  if (!Array.isArray(list)) return { expiryBuckets: [] }
  const expiryBuckets: ExpiryBucket[] = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Partial<ExpiryBucket>
    const expiry = typeof rec.expiry === 'number' && Number.isFinite(rec.expiry) ? Math.trunc(rec.expiry) : 0
    const amount = typeof rec.amount === 'number' && Number.isFinite(rec.amount) ? roundCredit(rec.amount) : 0
    if (expiry > 0 && amount > 0) expiryBuckets.push({ expiry, amount })
  }
  expiryBuckets.sort((a, b) => a.expiry - b.expiry)
  const r = normalizeExpiryRounding(rounding ?? list[0]?.rounding)
  return { expiryBuckets, expiryRounding: r && r.expiry <= (expiryBuckets[0]?.expiry ?? 0) ? r : undefined }
}

export function parseExpiryBuckets(raw: SnapshotDeltaPoint['expiryBuckets']): ExpiryBucket[] {
  return parseExpiryDetails(raw).expiryBuckets
}

function serializeExpiryBuckets(input: CreditSnapshotInput): string {
  const clean = parseExpiryDetails(input.expiryBuckets, input.expiryRounding)
  return JSON.stringify(clean.expiryRounding ? clean : clean.expiryBuckets)
}

type LoggedCharge = { time: number; credit: number }

/** 数据库已按时间排序，常规路径只扫描一次。仅在需要过滤或排序时复制调用方的数组。 */
function windowCharges(logs: readonly LoggedCharge[], from: number, to: number): readonly LoggedCharge[] {
  const valid = (row: LoggedCharge) => Number.isFinite(row?.time) && row.time > from && row.time <= to &&
    Number.isFinite(row.credit) && row.credit > 0
  let ordered = true
  let clean = true
  let previous = from
  for (const row of logs) {
    if (!valid(row)) {
      clean = false
      continue
    }
    if (row.time < previous) ordered = false
    previous = row.time
  }
  if (clean && ordered) return logs
  const copy = clean ? logs.slice() : logs.filter(valid)
  return ordered ? copy : copy.sort((a, b) => a.time - b.time)
}

/**
 * 解析两个连续快照间的真实消耗、入账与自然过期量。
 *
 * - 同窗有效扣费按时间分配，只能抵扣当时尚未到期的桶。只传合计值时沿用先消费、后到期的估算。
 * - 无到期桶的旧快照按最早到期时刻估算一个批次。
 * - 保留旧版缺少 `earliest_expiry` 的 ZCode 整百万赠包清零兼容兜底。
 */
export function computeSnapshotStepDelta(
  prev: SnapshotDeltaPoint,
  curr: SnapshotDeltaPoint,
  provider: string,
  loggedConsumedInWindow: number | readonly LoggedCharge[] = 0,
): SnapshotStepDelta {
  const { burned, gained, expired } = evaluateSnapshotWindow(prev, curr, provider, loggedConsumedInWindow)
  return { burned, gained, expired }
}

type SnapshotWindow = SnapshotStepDelta & { mixed: boolean }

function evaluateSnapshotWindow(
  prev: SnapshotDeltaPoint,
  curr: SnapshotDeltaPoint,
  provider: string,
  loggedConsumedInWindow: number | readonly LoggedCharge[] = 0,
): SnapshotWindow {
  const unit = normalizeBalanceUnit(prev.unit, provider)
  if (!Number.isFinite(curr.credits - prev.credits) || unit !== normalizeBalanceUnit(curr.unit, provider)) {
    return { burned: 0, gained: 0, expired: 0, mixed: false }
  }

  const charges = typeof loggedConsumedInWindow === 'number' ? [] : windowCharges(loggedConsumedInWindow, prev.at, curr.at)
  const before = parseExpiryDetails(prev.expiryBuckets, prev.expiryRounding)
  const buckets = before.expiryBuckets
  // 超出安全整数范围的余额已经没有微积分精度，按原量级结算，避免放大后溢出。
  const large = Math.max(Math.abs(prev.credits), Math.abs(curr.credits), prev.expiring, curr.expiring) > MAX_SCALED_CREDITS ||
    (typeof loggedConsumedInWindow === 'number' ? loggedConsumedInWindow > MAX_SCALED_CREDITS :
      charges.some(c => c.credit > MAX_SCALED_CREDITS)) || buckets.some(b => b.amount > MAX_SCALED_CREDITS)
  const quantize = large ? roundCredit : toMicroCredits
  const scale = large ? 1 : MICRO
  const drop = quantize(prev.credits) - quantize(curr.credits)
  let unallocated = typeof loggedConsumedInWindow === 'number' && Number.isFinite(loggedConsumedInWindow)
    ? Math.max(0, quantize(loggedConsumedInWindow)) : 0
  let logged = unallocated
  let expiredDrop = 0
  if (buckets.length === 0) {
    if (prev.expiring > 0 && prev.earliestExpiry > 0) {
      const before = quantize(prev.expiring)
      const after = quantize(curr.expiring)
      buckets.push({ expiry: prev.earliestExpiry, amount: (before > after ? before - after : before) / scale })
    } else if (prev.earliestExpiry === 0 && provider === 'zcode' && unit === 'token' &&
        drop >= 1_000_000 * scale && drop % (1_000_000 * scale) === 0) {
      // 旧赠包没有到期时间，同毫秒清零也不能虚构一个到期时刻参与窗口过滤。
      expiredDrop = drop
    }
  }

  // 与实时扣费一致，先用最早到期的桶。恰在到期时的扣费只能结转给后续桶。
  let i = 0
  for (const bucket of buckets) {
    if (bucket.expiry <= prev.at || bucket.expiry > curr.at) continue
    while (i < charges.length && charges[i]!.time < bucket.expiry) {
      const credit = quantize(charges[i++]!.credit)
      unallocated += credit
      logged += credit
    }
    const amount = quantize(bucket.amount)
    const spent = Math.min(amount, unallocated)
    unallocated -= spent
    expiredDrop += amount - spent
  }
  // 同窗入账可能抵消部分或全部降幅。仅补齐已知消费所要求的最小入账，不猜测被抵消的过期额。
  while (i < charges.length) logged += quantize(charges[i++]!.credit)
  if (provider === 'codearts' && !logged && drop > 0) {
    const after = parseExpiryDetails(curr.expiryBuckets, curr.expiryRounding)
    const adjusted = codeArtsExpiryAdjustment(before, after, prev.at, curr.at, drop / scale, expiredDrop / scale, curr.credits)
    if (adjusted) expiredDrop = quantize(adjusted.expired)
  }
  const expired = Math.min(Math.max(0, drop - logged), expiredDrop)
  const burned = Math.max(logged, drop - expired)
  const gained = burned + expired - drop
  return { burned: burned / scale, gained: gained / scale, expired: expired / scale, mixed: logged + expiredDrop > drop }
}

/** 跨到期时刻才需要逐笔分配，普通窗口只读合计。积分扣费日志不可混入其他单位。 */
function storedSnapshotStepDelta(
  sql: SqlStorage,
  realm: string,
  uid: string,
  prev: SnapshotDeltaPoint,
  curr: SnapshotDeltaPoint,
  provider: string,
): SnapshotWindow {
  if (prev.at >= curr.at || normalizeBalanceUnit(curr.unit, provider) !== 'credit' || prev.unit !== curr.unit) {
    return evaluateSnapshotWindow(prev, curr, provider)
  }
  const due = (at: number) => prev.at < at && at <= curr.at
  const previous = parseExpiryDetails(prev.expiryBuckets, prev.expiryRounding)
  const timed = curr.credits < prev.credits && (due(prev.earliestExpiry) ||
    due(previous.expiryRounding?.expiry ?? 0) || previous.expiryBuckets.some(b => due(b.expiry)))
  const charges = sql.exec<LoggedCharge>(
    `SELECT ${timed ? 'time, credit' : '0 AS time, ' + CREDIT_SUM_SQL + ' AS credit'} FROM request_logs
     WHERE realm = ? AND uid = ? AND time > ? AND time <= ? AND credit > 0
       AND status >= 200 AND status < 300
     ${timed ? 'ORDER BY time ASC' : ''}`,
    realm, uid, prev.at, curr.at,
  ).toArray()
  return evaluateSnapshotWindow(prev, curr, provider, timed ? charges : charges[0]?.credit)
}

/** 将一条快照步长增量实时 upsert 到 `credit_account_daily`。 */
function upsertAccountDailyDelta(
  sql: SqlStorage,
  input: {
    realm: string
    day: string
    uid: string
    provider: string
    unit: BalanceUnit
    startCredits: number
    endCredits: number
    burned: number
    gained: number
    expired: number
    updatedAt: number
  },
): void {
  const netDelta = Math.max(Math.abs(input.endCredits), Math.abs(input.startCredits)) > MAX_SCALED_CREDITS
    ? input.endCredits - input.startCredits
    : (toMicroCredits(input.endCredits) - toMicroCredits(input.startCredits)) / MICRO
  sql.exec(
    `INSERT INTO credit_account_daily (
       realm, day, uid, provider, unit, burned, gained, expired, net_delta,
       start_credits, end_credits, samples, updated_at, segment
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?,
       COALESCE((SELECT segment + (unit <> ? OR ROUND(end_credits * 1000000) <> ROUND(? * 1000000)) FROM credit_account_daily
                 WHERE realm = ? AND day = ? AND uid = ? ORDER BY segment DESC LIMIT 1), 0))
     ON CONFLICT(realm, day, uid, segment) DO UPDATE SET
       provider = excluded.provider,
       burned = ROUND(burned + excluded.burned, 6),
       gained = ROUND(gained + excluded.gained, 6),
       expired = ROUND(expired + excluded.expired, 6),
       net_delta = ROUND(net_delta + excluded.net_delta, 6),
       end_credits = excluded.end_credits,
       samples = samples + 1,
       updated_at = excluded.updated_at`,
    input.realm,
    input.day,
    input.uid,
    input.provider,
    input.unit,
    roundCredit(input.burned),
    roundCredit(input.gained),
    roundCredit(input.expired),
    netDelta,
    roundCredit(input.startCredits),
    roundCredit(input.endCredits),
    Math.trunc(input.updatedAt),
    input.unit, roundCredit(input.startCredits), input.realm, input.day, input.uid,
  )
}

/**
 * 记录单次账号积分快照（带时间间隔 + 余额未变化节流去重，以及 90 天惰性淘汰），
 * 并实时将步长变动 upsert 到永久日账本 `credit_account_daily`。
 *
 * 返回 `true` 表示实际落盘了新快照，`false` 表示迟到、命中节流或入参非法。
 */
export function recordCreditSnapshot(
  sql: SqlStorage,
  input: CreditSnapshotInput,
  minGapMs = 10 * 60 * 1000,
): boolean {
  if (
    !input.uid ||
    !Number.isFinite(input.credits) ||
    !Number.isFinite(input.at)
  ) {
    return false
  }

  const at = Math.trunc(input.at)
  const credits = roundCredit(input.credits)
  const provider = input.provider || 'buddy'
  const unit = normalizeBalanceUnit(input.unit, provider)
  const bucketsJson = serializeExpiryBuckets(input)
  const earliestExpiry =
    typeof input.earliestExpiry === 'number' && Number.isFinite(input.earliestExpiry) && input.earliestExpiry > 0
      ? Math.trunc(input.earliestExpiry)
      : 0
  const expiring = Math.max(0, roundCredit(input.expiring ?? 0))

  const last = firstRow(
    sql.exec<{
      provider: string
      credits: number
      expiring: number
      earliest_expiry: number
      unit: string
      expiry_buckets: string
      at: number
    }>(
      `SELECT provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at
       FROM credit_snapshots
       WHERE realm = ? AND uid = ?
       ORDER BY at DESC, id DESC
       LIMIT 1`,
      input.realm,
      input.uid,
    ),
  )

  if (last !== undefined) {
    // 增量账本只接受顺序追加，否则按时间重放时会出现账本中没有的中间变动。
    if (at < last.at) return false
    const gapMs = at - last.at
    const unchanged =
      Math.abs(toMicroCredits(last.credits) - toMicroCredits(credits)) < 1000 &&
      // 旧调用只报总额时仍允许节流，显式传 0 则必须记录临期子集清零。
      (input.expiring === undefined || Math.max(0, roundCredit(last.expiring ?? 0)) === expiring) &&
      (last.earliest_expiry ?? 0) === earliestExpiry &&
      ((last.expiry_buckets ?? '[]') === bucketsJson ||
        (input.expiryRounding !== undefined && last.expiry_buckets.startsWith('[') &&
          JSON.stringify(parseExpiryDetails(last.expiry_buckets)) === bucketsJson)) &&
      normalizeBalanceUnit(last.unit, last.provider) === unit
    if (minGapMs > 0 && gapMs < minGapMs && unchanged) {
      return false
    }
  }

  // 旧账必须在第一笔新版增量混入前单独复算。完成后由库和分片共用的内存标记直接返回。
  ensureCreditLedgersBackfilled(sql, input.realm, true)
  sql.exec(
    `INSERT INTO credit_snapshots (
       realm, uid, provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.realm,
    input.uid,
    provider,
    credits,
    expiring,
    earliestExpiry,
    unit,
    bucketsJson,
    at,
  )

  const day = utc8DayString(at)
  // 同一毫秒内按自增 id 排序。即使只更新到期桶，已落盘的快照也要计入样本数。
  if (last !== undefined && normalizeBalanceUnit(last.unit, last.provider) === unit) {
    const prevPoint: SnapshotDeltaPoint = {
      unit,
      credits: last.credits,
      expiring: Number(last.expiring) || 0,
      earliestExpiry: Number(last.earliest_expiry) || 0,
      at: last.at,
      expiryBuckets: last.expiry_buckets ?? '[]',
    }
    const currPoint: SnapshotDeltaPoint = {
      unit,
      credits,
      expiring,
      earliestExpiry,
      at,
      expiryBuckets: bucketsJson,
    }
    const step = storedSnapshotStepDelta(sql, input.realm, input.uid, prevPoint, currPoint, provider)
    upsertAccountDailyDelta(sql, {
      realm: input.realm,
      day,
      uid: input.uid,
      provider,
      unit,
      startCredits: last.credits,
      endCredits: credits,
      burned: step.burned,
      gained: step.gained,
      expired: step.expired,
      updatedAt: at,
    })
  } else {
    upsertAccountDailyDelta(sql, {
      realm: input.realm,
      day,
      uid: input.uid,
      provider,
      unit,
      startCredits: credits,
      endCredits: credits,
      burned: 0,
      gained: 0,
      expired: 0,
      updatedAt: at,
    })
  }

  // 惰性淘汰超过 90 天的历史快照（走 idx_csnap_realm_at 范围定位，日账本永久保留）。
  const cutoff = at - CREDIT_SNAPSHOT_RETENTION_MS
  if (cutoff > 0) {
    sql.exec('DELETE FROM credit_snapshots WHERE realm = ? AND at < ?', input.realm, cutoff)
  }

  return true
}

/** 各接口均按账号展示一行，优先标准积分，否则展示最后一种单位。断档段分别累计起止余额。 */
function displayCreditAccounts<T extends AccountCreditDelta & { expired?: number }>(segments: T[]): T[] {
  const units = new Map<string, BalanceUnit | undefined>()
  for (const s of segments) {
    if (units.get(s.uid) !== 'credit') units.set(s.uid, s.unit)
  }
  if (units.size === segments.length) return segments
  const rows = new Map<string, T>()
  for (const s of segments) {
    if (s.unit !== units.get(s.uid)) continue
    const row = rows.get(s.uid)
    if (!row) {
      rows.set(s.uid, { ...s })
      continue
    }
    for (const k of ['startCredits', 'endCredits', 'burned', 'gained', 'netDelta', 'samples'] as const) {
      row[k] = roundCredit(row[k] + s[k])
    }
    if (s.expired !== undefined) row.expired = roundCredit((row.expired ?? 0) + s.expired)
  }
  return [...rows.values()]
}

/**
 * 汇总 `[sinceMs, untilMs]` 区间内各账号及全池的精确积分消耗与增量（兼容旧接口 `/admin/credits/daily`）。
 *
 * 注：旧口径 `netDelta = gained - burned` 仅反映非过期净变动（不含 `expired` 字段）；
 * 新周期账本 `/admin/credits/summary`（`credit_account_daily`）统一使用 `netDelta = gained - burned - expired`。
 */
export function summarizeCreditDeltas(
  sql: SqlStorage,
  realm: string,
  sinceMs: number,
  untilMs: number,
): CreditDeltaSummary {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs > untilMs) {
    return { accounts: [], totalBurned: 0, totalGained: 0, totalNetDelta: 0 }
  }

  const since = Math.trunc(sinceMs)
  const until = Math.trunc(untilMs)

  const windowRows = sql
    .exec<{
      uid: string
      provider: string
      unit: string
      credits: number
      expiring: number
      earliest_expiry: number
      expiry_buckets: string
      at: number
    }>(
      `SELECT uid, provider, unit, credits, expiring, earliest_expiry, expiry_buckets, at
       FROM credit_snapshots
       WHERE realm = ? AND at >= ? AND at <= ?
       ORDER BY uid ASC, at ASC, id ASC`,
      realm,
      since,
      until,
    )
    .toArray()

  if (windowRows.length === 0) {
    return { accounts: [], totalBurned: 0, totalGained: 0, totalNetDelta: 0 }
  }

  const grouped = new Map<string, Array<SnapshotDeltaPoint & { provider: string }>>()
  for (const row of windowRows) {
    let list = grouped.get(row.uid)
    if (list === undefined) {
      list = []
      grouped.set(row.uid, list)
    }
    list.push({
      provider: row.provider,
      unit: normalizeBalanceUnit(row.unit, row.provider),
      credits: row.credits,
      expiring: Number(row.expiring) || 0,
      earliestExpiry: Number(row.earliest_expiry) || 0,
      expiryBuckets: row.expiry_buckets ?? '[]',
      at: row.at,
    })
  }

  // 一次性取回该 realm 在 since 之前各账号的最近一条基线快照（无 N+1 查询）。
  const baselineRows = sql
    .exec<{
      uid: string
      provider: string
      unit: string
      credits: number
      expiring: number
      earliest_expiry: number
      expiry_buckets: string
      at: number
    }>(
      `SELECT s.uid, s.provider, s.unit, s.credits, s.expiring, s.earliest_expiry, s.expiry_buckets, s.at
       FROM credit_snapshots s
       INNER JOIN (
         SELECT uid, MAX(at) AS max_at
         FROM credit_snapshots
         WHERE realm = ? AND at < ?
         GROUP BY uid
       ) latest
         ON s.uid = latest.uid AND s.at = latest.max_at
       WHERE s.realm = ?
       ORDER BY s.uid ASC, s.id DESC`,
      realm,
      since,
      realm,
    )
    .toArray()

  const baselineByUid = new Map<string, SnapshotDeltaPoint>()
  for (const row of baselineRows) {
    if (!baselineByUid.has(row.uid)) {
      baselineByUid.set(row.uid, {
        unit: normalizeBalanceUnit(row.unit, row.provider),
        credits: row.credits,
        expiring: Number(row.expiring) || 0,
        earliestExpiry: Number(row.earliest_expiry) || 0,
        expiryBuckets: row.expiry_buckets ?? '[]',
        at: row.at,
      })
    }
  }

  const segments: AccountCreditDelta[] = []
  let totalBurned = 0
  let totalGained = 0
  let totalNetDelta = 0

  for (const [uid, rows] of grouped.entries()) {
    let prev = baselineByUid.get(uid)
    const mixed = rows.some(r => r.unit !== (prev?.unit ?? rows[0]!.unit))
    let segment: AccountCreditDelta | undefined
    for (const curr of rows) {
      const connected = prev !== undefined && prev.unit === curr.unit
      if (!segment || !connected) {
        const start = roundCredit(connected ? prev!.credits : curr.credits)
        segment = {
          uid, provider: curr.provider, ...(mixed ? { unit: curr.unit } : {}),
          startCredits: start, endCredits: start, netDelta: 0, burned: 0, gained: 0, samples: 0,
        }
        segments.push(segment)
      }
      segment.samples++
      segment.endCredits = roundCredit(curr.credits)
      if (prev && connected) {
        const step = storedSnapshotStepDelta(sql, realm, uid, prev, curr, curr.provider)
        segment.burned = roundCredit(segment.burned + step.burned)
        segment.gained = roundCredit(segment.gained + step.gained)
        segment.netDelta = roundCredit(segment.gained - segment.burned)
        // 兼容旧接口的单一单位统计。发生单位切换的账号只能将标准积分段计入总数。
        if (!mixed || curr.unit === 'credit') {
          totalBurned += step.burned
          totalGained += step.gained
          totalNetDelta += step.gained - step.burned
        }
      }
      prev = curr
    }
  }

  const accounts = displayCreditAccounts(segments)
  accounts.sort((a, b) => (b.burned !== a.burned ? b.burned - a.burned : a.uid.localeCompare(b.uid)))

  return {
    accounts,
    ...(accounts !== segments ? { segments } : {}),
    totalBurned: roundCredit(totalBurned),
    totalGained: roundCredit(totalGained),
    totalNetDelta: roundCredit(totalNetDelta),
  }
}

/**
 * 统计 `[sinceMs, untilMs]` 区间内各模型成功对话的烧分效率（按总消耗降序）。
 *
 * 仅计入 `type = 'api' AND status >= 200 AND status < 300 AND (input_tokens + output_tokens) > 0` 的请求，
 * 换算标准为每 100M（1 亿）Token 的实际消耗积分。
 */
export function queryModelCreditRates(
  sql: SqlStorage,
  realm: string,
  sinceMs: number,
  untilMs: number,
): ModelCreditRate[] {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs > untilMs) {
    return []
  }

  const rows = sql
    .exec<{
      model: string
      requests: number
      input_tokens: number | null
      output_tokens: number | null
      total_credits: number | null
    }>(
      `SELECT
         model,
         COUNT(*) AS requests,
         SUM(input_tokens) AS input_tokens,
         SUM(output_tokens) AS output_tokens,
         ${CREDIT_SUM_SQL} AS total_credits
       FROM request_logs
       WHERE realm = ?
         AND time >= ?
         AND time <= ?
         AND type = 'api'
         AND status >= 200
         AND status < 300
         AND (input_tokens + output_tokens) > 0
       GROUP BY model
       ORDER BY total_credits DESC, requests DESC, model ASC`,
      realm,
      Math.trunc(sinceMs),
      Math.trunc(untilMs),
    )
    .toArray()

  return rows.map((row) => {
    const requests = Number(row.requests) || 0
    const inputTokens = Number(row.input_tokens) || 0
    const outputTokens = Number(row.output_tokens) || 0
    const totalCredits = roundCredit(Number(row.total_credits) || 0)
    const totalTokens = inputTokens + outputTokens
    const creditsPer100MTokens =
      totalTokens > 0 ? roundCredit((totalCredits / totalTokens) * 100_000_000) : 0
    return {
      model: row.model,
      requests,
      inputTokens,
      outputTokens,
      totalCredits,
      creditsPer100MTokens,
    }
  })
}

/** 基于 `credit_snapshots` 相邻扣分窗口与单一模型 `request_logs` 反算出的真实烧分速率。 */
export interface ModelCostRateStat {
  provider: string
  model: string
  windows: number
  requests: number
  totalTokens: number
  deltaCredits: number
  creditsPer100M: number
}

/** `queryModelCostRates` 进程内缓存 TTL：防止高频 N×M 嵌套查询阻塞 DO 串行队列。 */
const MODEL_COST_RATE_CACHE_TTL_MS = 5 * 60 * 1000
/** 按底层 db 实例隔离缓存，保证测试内存库之间互不串扰。 */
const modelCostRateCache = new WeakMap<object, Map<string, { at: number; value: ModelCostRateStat[] }>>()

/**
 * 从近 `days` 天的 `credit_snapshots` 与 `request_logs` 交叉统计单模型真实扣分速率：
 * 仅采纳 `computeSnapshotStepDelta(...).burned > 0` 且窗口内只调用过单一模型（总 Token ≥ 1000）的样本，
 * 以排除签到加分、过期清零与多模型混跑干扰。表缺失或异常时安全返回 `[]`。
 */
export function queryModelCostRates(
  sql: SqlStorage,
  realm: string,
  now: number,
  days = 30,
): ModelCostRateStat[] {
  const safeDays = Number.isFinite(days) && days > 0 ? Math.min(Math.trunc(days), 90) : 30
  const cacheKey = `${realm}:${safeDays}`
  const dbKey = accountVersionKey(sql)
  const cache = modelCostRateCache.get(dbKey)
  const hit = cache?.get(cacheKey)
  if (hit !== undefined && Date.now() - hit.at < MODEL_COST_RATE_CACHE_TTL_MS) return hit.value
  try {
    const since = Math.trunc(now - safeDays * 24 * 3600 * 1000)
    const uids = sql
      .exec<{ uid: string; provider: string }>(
        `SELECT DISTINCT uid, provider
         FROM credit_snapshots
         WHERE realm = ? AND at >= ?`,
        realm,
        since,
      )
      .toArray()

    const agg = new Map<
      string,
      { provider: string; model: string; windows: number; requests: number; totalTokens: number; deltaCredits: number }
    >()

    for (const { uid, provider } of uids) {
      const snaps = sql
        .exec<{
          provider: string
          unit: string
          credits: number
          expiring: number
          earliest_expiry: number
          expiry_buckets: string
          at: number
        }>(
          `SELECT provider, unit, credits, expiring, earliest_expiry, expiry_buckets, at
           FROM credit_snapshots
           WHERE realm = ? AND uid = ? AND at >= ?
           ORDER BY at ASC, id ASC`,
          realm,
          uid,
          since,
        )
        .toArray()

      for (let i = 1; i < snaps.length; i += 1) {
        const prev = snaps[i - 1]!
        const curr = snaps[i]!
        if (curr.credits >= prev.credits || prev.provider !== provider || curr.provider !== provider ||
            normalizeBalanceUnit(prev.unit, prev.provider) !== 'credit' ||
            normalizeBalanceUnit(curr.unit, curr.provider) !== 'credit') continue

        const reqs = sql
          .exec<{
            model: string
            n: number
            in_tok: number | null
            out_tok: number | null
          }>(
            `SELECT model,
                    COUNT(*) AS n,
                    SUM(COALESCE(input_tokens, 0)) AS in_tok,
                    SUM(COALESCE(output_tokens, 0)) AS out_tok
             FROM request_logs
             WHERE realm = ? AND uid = ? AND time > ? AND time <= ? AND status >= 200 AND status < 300
             GROUP BY model`,
            realm,
            uid,
            prev.at,
            curr.at,
          )
          .toArray()

        if (reqs.length !== 1) continue
        const row = reqs[0]!
        const tot = (Number(row.in_tok) || 0) + (Number(row.out_tok) || 0)
        if (tot < 1000) continue

        const step = storedSnapshotStepDelta(
          sql, realm, uid,
          {
            unit: 'credit',
            credits: prev.credits,
            expiring: Number(prev.expiring) || 0,
            earliestExpiry: Number(prev.earliest_expiry) || 0,
            expiryBuckets: prev.expiry_buckets ?? '[]',
            at: prev.at,
          },
          {
            unit: 'credit',
            credits: curr.credits,
            expiring: Number(curr.expiring) || 0,
            earliestExpiry: Number(curr.earliest_expiry) || 0,
            expiryBuckets: curr.expiry_buckets ?? '[]',
            at: curr.at,
          },
          provider,
        )
        // 已知扣费和未抵扣的到期额已经超过净降幅时，无法从这个窗口可靠反推单价。
        if (!Number.isFinite(step.burned) || step.burned <= 0 || step.mixed) continue

        const prov = provider || (row.model.includes('/') ? row.model.slice(0, row.model.indexOf('/')) : 'buddy')
        const key = `${prov}|${row.model}`
        const cur = agg.get(key) ?? {
          provider: prov,
          model: row.model,
          windows: 0,
          requests: 0,
          totalTokens: 0,
          deltaCredits: 0,
        }
        cur.windows += 1
        cur.requests += Number(row.n) || 0
        cur.totalTokens += tot
        cur.deltaCredits += step.burned
        agg.set(key, cur)
      }
    }

    const out: ModelCostRateStat[] = []
    for (const v of agg.values()) {
      const creditsPer100M = v.totalTokens > 0 ? roundCredit((v.deltaCredits / v.totalTokens) * 100_000_000) : 0
      out.push({
        provider: v.provider,
        model: v.model,
        windows: v.windows,
        requests: v.requests,
        totalTokens: v.totalTokens,
        deltaCredits: roundCredit(v.deltaCredits),
        creditsPer100M,
      })
    }
    let map = modelCostRateCache.get(dbKey)
    if (map === undefined) {
      map = new Map()
      modelCostRateCache.set(dbKey, map)
    }
    map.set(cacheKey, { at: Date.now(), value: out })
    return out
  } catch {
    return []
  }
}

// ──────────────────── 永久日账本回填与周期查询 ────────────────────

const creditLedgerBackfillDone = new WeakMap<object, Map<string, 'timing' | 'full'>>()

/** 将 UTC+8 日期键 `YYYY-MM-DD` 偏移指定天数。 */
function shiftUtc8Day(day: string, deltaDays: number): string {
  const parsed = Date.parse(`${day}T00:00:00+08:00`)
  if (!Number.isFinite(parsed)) return day
  return utc8DayString(parsed + deltaDays * 86_400_000)
}

/** 将 UTC+8 自然日键 `YYYY-MM-DD` 转换为当日 `[00:00:00.000, 24:00:00.000)` 毫秒边界。 */
function utc8DayBounds(day: string): { startMs: number; endMs: number } {
  const startMs = Date.parse(`${day}T00:00:00+08:00`)
  if (!Number.isFinite(startMs)) return { startMs: 0, endMs: 0 }
  return { startMs, endMs: startMs + 86_400_000 }
}

const USAGE_MASK_MIGRATION = 'usage_accounting_migrated_v2'
const USAGE_MIGRATION = 'usage_accounting_migrated_v3'
const USAGE_DAY_SQL = "strftime('%Y-%m-%d', time / 1000 + 28800, 'unixepoch')"
const USAGE_MODEL_SQL = "CASE WHEN model = '' THEN 'unknown' ELSE model END"
const USAGE_FILTER_SQL = "type IN ('api', 'mcp') AND status >= 200 AND status < 300"

// 导入的 SQLite 明细也要遵守实时写入的计数约束。只有有效 JSON 中的数值才是命中数。
function tokenCountSql(field: 'input_tokens' | 'output_tokens'): string {
  return `CASE WHEN typeof(${field}) = 'integer' AND ${field} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} THEN ${field} ELSE 0 END`
}
const USAGE_INPUT_SQL = tokenCountSql('input_tokens')
const USAGE_OUTPUT_SQL = tokenCountSql('output_tokens')
const CACHE_VALUE_SQL = "json_extract(payload, '$.cachedTokens')"
const USAGE_CACHED_SQL = `CASE WHEN json_valid(payload) THEN
  CASE WHEN json_type(payload, '$.cachedTokens') IN ('integer', 'real')
         AND ${CACHE_VALUE_SQL} BETWEEN 1 AND (${USAGE_INPUT_SQL})
         AND ${CACHE_VALUE_SQL} = CAST(${CACHE_VALUE_SQL} AS INTEGER)
       THEN ${CACHE_VALUE_SQL} ELSE 0 END ELSE 0 END`

type LegacyUsageRow = {
  rowId: string; time: number; credit: number; input: number; output: number; accounted: number
} & ({ ledger: null } | {
  ledger: string; lastAt: number; requests: number; paid: number; micros: number
  oldInput: number; oldOutput: number
})

/** 旧版按字段读取嵌套令牌，平铺字段只进明细。免费行任一维度入账即计一次，付费行必计次。 */
function matchesRealtimeTokens(
  rows: LegacyUsageRow[], input: number, output: number, free: number, lastAt: number, lastPaid: number, start = 0,
): boolean {
  // 按 rowid 递增。最后一笔付费必定写入，只有它之后实际选中的免费行才能再改写时间。
  const paidLast = lastPaid >= start && rows[lastPaid]!.time === lastAt
  if (free < 0 || (!paidLast && !free)) return false
  if (!input && !output) return free === 0 && paidLast
  let end = rows.length
  while (end > start && end - 1 > lastPaid) {
    const r = rows[end - 1]!
    if (free && r.time === lastAt && ((r.input > 0 && r.input <= input) || (r.output > 0 && r.output <= output))) break
    end--
  }
  if (!paidLast && end <= lastPaid + 1) return false
  const candidates: { x: number; y: number; count: number; writer?: boolean }[] = []
  let availableIn = 0, availableOut = 0, availableFree = 0, lastMatches = paidLast
  for (let j = start; j < end; j++) {
    const r = rows[j]!
    if (!free && r.credit <= 0) continue
    const x = r.input <= input ? r.input : 0
    const y = r.output <= output ? r.output : 0
    if (!x && !y) continue
    const count = Number(r.credit <= 0)
    const writer = j > lastPaid ? r.time === lastAt : undefined
    availableIn += x
    availableOut += y
    availableFree += count
    lastMatches = writer ?? lastMatches
    if (candidates.length <= 20) candidates.push({ x, y, count, writer })
  }
  if (availableIn < input || availableOut < output || availableFree < free) return false
  if (availableIn === input && availableOut === output) return availableFree === free && lastMatches
  // 大组仅接受线性证明。只有选中的免费行才可能是最后写入者。
  if (candidates.length > 20) return false
  // 每行有不计、只计输入、只计输出、两者都计四种选择。折半枚举，每半至多 10 行。
  // 按两维令牌合计索引。每个免费次数占两位，偶数位表示可行，奇数位还要求能解释最后写入时间。
  const half = candidates.length >> 1
  const side = 1 << half
  const matches = new Uint32Array(side * side)
  const inputs = new Map<number, number>()
  const outputs = new Map<number, number>()
  const index = (map: Map<number, number>, value: number) => {
    if (!map.has(value)) map.set(value, map.size)
    return map.get(value)!
  }
  const visit = (n: number, end: number, i: number, o: number, k: number, written?: boolean): boolean => {
    if (i > input || o > output || k > free) return false
    if (n === end) {
      if (end === half) {
        const pos = index(inputs, i) * side + index(outputs, o)
        matches[pos] = matches[pos]! | ((written ? 3 : 1) << (2 * k))
        return false
      }
      // 右半段有更晚的贡献者时，以其时间为准。没有时才查左半段的末笔。
      if (written === false) return false
      const x = inputs.get(input - i), y = outputs.get(output - o)
      if (x === undefined || y === undefined || free - k > half) return false
      const bit = 2 * (free - k) + Number(!written)
      return (matches[x * side + y]! & (1 << bit)) !== 0
    }
    const r = candidates[n]!
    const next = r.writer ?? written
    return (r.x > 0 && r.y > 0 && visit(n + 1, end, i + r.x, o + r.y, k + r.count, next)) ||
      (r.x > 0 && visit(n + 1, end, i + r.x, o, k + r.count, next)) ||
      (r.y > 0 && visit(n + 1, end, i, o + r.y, k + r.count, next)) ||
      visit(n + 1, end, i, o, k, written)
  }
  visit(0, half, 0, 0, 0, paidLast)
  return visit(half, candidates.length, 0, 0, 0)
}

/** 旧版按写入顺序回填前缀，再实时追加。时间可乱序，只有回填本身取前缀最大时间。 */
function matchesBackfilledPrefix(rows: LegacyUsageRow[], paid: number, lastPaid: number, zeros: number): boolean {
  const old = rows[0]!
  if (old.ledger === null) return false
  let input = old.oldInput, output = old.oldOutput, latest = -Infinity
  for (let p = 1; p <= old.requests; p++) {
    const r = rows[p - 1]!
    latest = Math.max(latest, r.time)
    input -= r.input
    output -= r.output
    if (r.credit > 0) paid--
    const remaining = old.requests - p
    if (input < 0 || output < 0 || remaining < paid) break
    if (!remaining) return !input && !output && latest === old.lastAt
    // 前缀尾部的有用量行可等价地由实时后缀全额计入。只需在零用量行之后另试切分。
    if (r.credit > 0 || r.input || r.output) continue
    zeros--
    // 实时后缀的零用量行不计次，数量不能超过明细与日账的请求数之差。
    if (zeros > rows.length - old.requests) continue
    if (matchesRealtimeTokens(rows, input, output, remaining - paid, old.lastAt, lastPaid, p)) return true
  }
  return false
}

function classifyUsageGroup(rows: LegacyUsageRow[], flags: Record<string, number>): void {
  const old = rows[0]!
  // 无旧账时全部用量都来自本次回填，无需核对历史贡献。
  if (old.ledger === null) {
    for (const r of rows) flags[r.rowId] = USAGE_ALL
    return
  }
  let paid = 0, micros = 0, rounding = 0, paidIn = 0, paidOut = 0
  let atLast = 0, lastPaid = -1, paidBefore = 0, confirmed = 0, zero = 0, totalIn = 0, totalOut = 0
  for (const [index, r] of rows.entries()) {
    totalIn += r.input
    totalOut += r.output
    if (r.credit > 0) {
      paid++
      const amount = toMicroCredits(r.credit)
      micros += amount
      if (amount / MICRO !== r.credit) rounding++
      if (r.time <= old.lastAt) paidBefore++
      lastPaid = index
      if (r.input <= old.oldInput) paidIn += r.input
      if (r.output <= old.oldOutput) paidOut += r.output
    } else if (!r.input && !r.output) zero++
    if (r.time === old.lastAt) atLast++
    if (r.accounted === USAGE_ALL) confirmed++
  }
  // 旧账时间必须有实际写入者。只有旧版高精度扣费有逐笔舍入差。
  const possible = atLast > 0 && old.requests <= rows.length && old.requests >= paid &&
    old.paid === paid && Math.abs(old.micros - micros) <= rounding
  // 全部请求已由留存的付费行占满，无裁剪余量，无需枚举令牌组合。
  const allPaid = old.requests === paid && rows[lastPaid]?.time === old.lastAt &&
    old.oldInput <= paidIn && old.oldOutput <= paidOut
  const realtime = possible && (allPaid ||
    matchesRealtimeTokens(rows, old.oldInput, old.oldOutput, old.requests - paid, old.lastAt, lastPaid))
  const backfilled = possible && !realtime && matchesBackfilledPrefix(rows, paid, lastPaid, zero)
  const covered = old.requests <= rows.length && old.oldInput <= totalIn && old.oldOutput <= totalOut

  for (const r of rows) {
    if (r.accounted !== 0) continue
    let mask = USAGE_TOPUP_ONLY
    if (backfilled || old.requests === confirmed) {
      mask = USAGE_ALL
    } else if (realtime) {
      if (r.credit > 0 || r.input > 0 || r.output > 0) mask = USAGE_ALL
    } else if (r.time <= old.lastAt) {
      // 有裁剪缺口时，付费只能证明计次和积分。免费请求独自推进旧账时间可证明其曾入账。
      if (r.credit > 0 && old.paid >= paidBefore) mask = USAGE_REQUEST | USAGE_CREDIT
      if (r.credit <= 0 && old.requests > old.paid && r.time === old.lastAt && atLast === 1) {
        const input = r.input > 0 && r.input <= old.oldInput
        const output = r.output > 0 && r.output <= old.oldOutput
        // 零用量也可能是回填末笔。若仅一维可行，另一维只能撤销补差。
        mask = USAGE_REQUEST
        if (input !== output) mask |= input ? USAGE_INPUT : USAGE_OUTPUT
        // 两维都能放入旧账时，滚动裁剪留下的孤立混合字段无法区分，保护两维。
        // 仅在后续平铺明细覆盖了缺口或清空后行号已重新起算时，沿用原有末笔回冲。
        else if (input && ((covered && r !== rows.at(-1)) || Number(r.rowId) < old.requests)) {
          mask |= USAGE_INPUT | USAGE_OUTPUT
        }
      }
    }
    flags[r.rowId] = mask
  }
}

/** 一次读出分片内的留存明细。日账主键已唯一标识自然日、模型和账号，按其行号相邻分组。 */
function migrateRequestUsage(sql: SqlStorage, realm: string, initial = true): void {
  const rows = sql.exec<LegacyUsageRow>(`SELECT l.rowId, l.time, l.credit, l.input, l.output, l.accounted,
      CAST(d.rowid AS TEXT) AS ledger, d.updated_at AS lastAt, d.requests,
      d.credit_requests AS paid, ROUND(d.credits * 1000000) AS micros,
      d.input_tokens AS oldInput, d.output_tokens AS oldOutput
    FROM (
      SELECT CAST(rowid AS TEXT) AS rowId, time, credit, ${USAGE_INPUT_SQL} AS input, ${USAGE_OUTPUT_SQL} AS output,
             usage_accounted AS accounted, realm, ${USAGE_DAY_SQL} AS day, ${USAGE_MODEL_SQL} AS m, uid
      FROM request_logs WHERE realm = ? AND ${USAGE_FILTER_SQL}
    ) l LEFT JOIN credit_usage_daily d ON d.realm = l.realm AND d.day = l.day AND d.model = l.m AND d.uid = l.uid
    ORDER BY d.rowid, CAST(l.rowId AS INTEGER)`, realm).toArray()
  const flags: Record<string, number> = {}
  // 旧布尔值 1 和三位掩码 7 均表示全额入账，旧 8 只允许撤销补差。
  // 新掩码中的 1 仅代表计次，后续导入明细触发补账时不能再次转换。
  const upgradeMasks = initial && !firstRow(sql.exec(
    'SELECT 1 FROM credit_ledger_meta WHERE realm = ? AND key = ?', realm, USAGE_MASK_MIGRATION,
  ))
  if (upgradeMasks) for (const r of rows) {
    if (r.accounted === 1 || r.accounted === 7) flags[r.rowId] = r.accounted = USAGE_ALL
    if (r.accounted === 8) flags[r.rowId] = r.accounted = USAGE_TOPUP_ONLY
  }
  for (let start = 0; start < rows.length;) {
    let end = start + 1
    while (end < rows.length && rows[end]!.ledger === rows[start]!.ledger) end++
    classifyUsageGroup(rows.slice(start, end), flags)
    start = end
  }
  sql.exec('INSERT INTO request_usage_migration (realm, flags, done_at) VALUES (?, ?, ?)',
    realm, JSON.stringify(flags), Date.now())
}

function installUsageMigration(sql: SqlStorage): void {
  // 视图只接收本次核对结果，不存储中间数据。两种 SQLite 均在同一语句内提交掩码、日账和分片标志。
  sql.exec('CREATE VIEW IF NOT EXISTS request_usage_migration (realm, flags, done_at) AS SELECT NULL, NULL, NULL WHERE 0')
  // 旧触发器内嵌了旧掩码或不含缓存的补账 SQL，升级时必须替换。
  sql.exec('DROP TRIGGER IF EXISTS apply_request_usage')
  sql.exec('DROP TRIGGER IF EXISTS apply_request_usage_v2')
  sql.exec('DROP TRIGGER IF EXISTS apply_request_usage_v3')
  // 分片列显式转换以便按 rowid 逐条定位，避免先扫分片索引再为每条日志遍历整个掩码表。
  sql.exec(`CREATE TRIGGER IF NOT EXISTS apply_request_usage_v4 INSTEAD OF INSERT ON request_usage_migration
    BEGIN
      UPDATE request_logs SET usage_accounted = f.value FROM json_each(NEW.flags) f
        WHERE request_logs.rowid = CAST(f.key AS INTEGER) AND CAST(request_logs.realm AS TEXT) = NEW.realm;
      ${usageRollupSql('NEW.realm')};
      INSERT OR IGNORE INTO credit_ledger_meta (realm, key, done_at) VALUES
        (NEW.realm, '${USAGE_MASK_MIGRATION}', NEW.done_at), (NEW.realm, '${USAGE_MIGRATION}', NEW.done_at);
    END`)
  const pending = sql.exec<{ realm: string }>(`SELECT DISTINCT realm FROM request_logs
    WHERE realm NOT IN (SELECT realm FROM credit_ledger_meta WHERE key = ?)`, USAGE_MIGRATION).toArray()
  for (const { realm } of pending) migrateRequestUsage(sql, realm)
}

function ensureUsageMigrated(sql: SqlStorage, realm: string): boolean {
  if (firstRow(sql.exec('SELECT 1 FROM credit_ledger_meta WHERE realm = ? AND key = ?', realm, USAGE_MIGRATION))) {
    return false
  }
  migrateRequestUsage(sql, realm)
  return true
}

/**
 * 每个向量依次为请求数、计费次数、微积分、输入令牌、输出令牌、缓存读取。
 * 旧版只有前五项。历史下界仅在首次补齐时确定，后续导入只追加未确认命中实际抬高日账的差额。
 * 每次都与更新前的日账比较，重复查询或已实时入账的请求不会扩大回冲额度。
 */
function usageRollupSql(realm: 'NEW.realm' | '?'): string {
  return `INSERT INTO credit_usage_daily (
    realm, day, model, uid, provider, credits, credit_requests, requests, input_tokens, output_tokens, cached_tokens, updated_at, usage_topup
  )
  SELECT r.realm, r.day, r.m, r.uid, r.provider, r.micros / 1000000.0, r.paid, r.n, r.input, r.output, r.cached, r.latest,
         CASE WHEN d.realm IS NOT NULL AND r.partial THEN json_object(
           'floor', json_array(MAX(0, d.requests - r.known_n), MAX(0, d.credit_requests - r.known_paid),
             CASE WHEN d.credit_requests > r.known_paid THEN MAX(0, ROUND(d.credits * 1000000) - r.known_micros) ELSE 0 END,
             MAX(0, d.input_tokens - r.known_input), MAX(0, d.output_tokens - r.known_output), MAX(0, d.cached_tokens - r.known_cached)),
           'extra', json_array(MAX(0, r.n - d.requests), MAX(0, r.paid - d.credit_requests),
             MAX(0, r.micros - ROUND(d.credits * 1000000)),
             MAX(0, r.input - d.input_tokens), MAX(0, r.output - d.output_tokens),
             MAX(0, r.cached - MAX(d.cached_tokens, r.known_cached)))
         ) END
  FROM (
    SELECT realm, ${USAGE_DAY_SQL} AS day, ${USAGE_MODEL_SQL} AS m, uid, MAX(provider) AS provider,
           MAX(time) AS latest, COUNT(*) AS n, COUNT(CASE WHEN credit > 0 THEN 1 END) AS paid,
           ${CREDIT_MICRO_SUM_SQL} AS micros, TOTAL(input_tokens) AS input, TOTAL(output_tokens) AS output, TOTAL(cached_tokens) AS cached,
           MAX(usage_accounted <> ${USAGE_ALL}) AS partial,
           COUNT(CASE WHEN usage_accounted & ${USAGE_REQUEST} THEN 1 END) AS known_n,
           COUNT(CASE WHEN (usage_accounted & ${USAGE_CREDIT}) AND credit > 0 THEN 1 END) AS known_paid,
           TOTAL(CASE WHEN usage_accounted & ${USAGE_CREDIT} THEN ${CREDIT_MICRO_SQL} END) AS known_micros,
           TOTAL(CASE WHEN usage_accounted & ${USAGE_INPUT} THEN input_tokens END) AS known_input,
           TOTAL(CASE WHEN usage_accounted & ${USAGE_OUTPUT} THEN output_tokens END) AS known_output,
           TOTAL(CASE WHEN usage_accounted & ${USAGE_INPUT} THEN cached_tokens END) AS known_cached
    FROM (
      SELECT realm, time, model, uid, provider, credit, usage_accounted,
             ${USAGE_INPUT_SQL} AS input_tokens, ${USAGE_OUTPUT_SQL} AS output_tokens, ${USAGE_CACHED_SQL} AS cached_tokens
      FROM request_logs WHERE realm = ${realm} AND ${USAGE_FILTER_SQL}
    )
    GROUP BY realm, day, m, uid
  ) r LEFT JOIN credit_usage_daily d ON d.realm = r.realm AND d.day = r.day AND d.model = r.m AND d.uid = r.uid
  WHERE 1
  ON CONFLICT(realm, day, model, uid) DO UPDATE SET
    provider = CASE WHEN credit_usage_daily.provider = '' THEN excluded.provider ELSE credit_usage_daily.provider END,
    credits = CASE WHEN credit_usage_daily.credit_requests = excluded.credit_requests AND excluded.credit_requests > 0
                        AND COALESCE(json_extract(excluded.usage_topup, '$.floor[1]'), 0) = 0 THEN excluded.credits
                   ELSE MAX(credit_usage_daily.credits, excluded.credits) END,
    usage_topup = CASE WHEN json_type(credit_usage_daily.usage_topup) = 'object'
      THEN json_set(json_insert(credit_usage_daily.usage_topup,
        '$.floor[5]', COALESCE(json_extract(excluded.usage_topup, '$.floor[5]'), 0)),
        '$.extra[5]', COALESCE(json_extract(credit_usage_daily.usage_topup, '$.extra[5]'), 0)
                    + COALESCE(json_extract(excluded.usage_topup, '$.extra[5]'), 0))
      ELSE excluded.usage_topup END,
    credit_requests = MAX(credit_usage_daily.credit_requests, excluded.credit_requests),
    requests = MAX(credit_usage_daily.requests, excluded.requests),
    input_tokens = MAX(credit_usage_daily.input_tokens, excluded.input_tokens),
    cached_tokens = MAX(credit_usage_daily.cached_tokens, excluded.cached_tokens),
    output_tokens = MAX(credit_usage_daily.output_tokens, excluded.output_tokens),
    updated_at = MAX(credit_usage_daily.updated_at, excluded.updated_at)`
}

function backfillRequestUsage(sql: SqlStorage, realm: string): void {
  // 兼容直接导入的未核对明细。已判定但只能回冲补差的旧记录有独立标记，不会重复判定。
  if (firstRow(sql.exec(
    `SELECT 1 FROM request_logs WHERE realm = ? AND usage_accounted = 0 AND ${USAGE_FILTER_SQL} LIMIT 1`, realm,
  ))) {
    migrateRequestUsage(sql, realm, false)
  } else {
    sql.exec(usageRollupSql('?'), realm)
  }
}

/**
 * 幂等一次性回填 `credit_usage_daily` 与 `credit_account_daily`（按底层 db 实例 + realm 记忆）。
 *
 * - 从 `request_logs`（成功 `api`/`mcp`）按 UTC+8 `(day, model, uid)` 补齐缺失行或用 `MAX` 补齐计数，
 *   仅当计费明细完整时按逐笔微积分校正旧版合计舍入偏差；
 * - 若 `credit_account_daily` 在该 `realm` 为空而 `credit_snapshots` 有历史记录，
 *   按账号时间序调用 {@link computeSnapshotStepDelta} 全量重建日账本。
 */
export function ensureCreditLedgersBackfilled(sql: SqlStorage, realm: string, beforeSnapshot = false): void {
  ensureUsageMigrated(sql, realm)
  const dbKey = accountVersionKey(sql)
  let stages = creditLedgerBackfillDone.get(dbKey)
  if (!stages) {
    stages = new Map()
    creditLedgerBackfillDone.set(dbKey, stages)
  }
  const stage = stages.get(realm)
  if (stage === 'full' || (beforeSnapshot && stage === 'timing')) return
  const needsTimingRepair = stage !== 'timing' && !firstRow(sql.exec(
    "SELECT 1 FROM credit_ledger_meta WHERE realm = ? AND key = 'account_daily_timing_v3'", realm,
  ))
  // 冷启动时已完成校正的库只需查一次标记。用量补齐保持在首次查询执行。
  if (beforeSnapshot && !needsTimingRepair) {
    stages.set(realm, 'timing')
    return
  }

  backfillRequestUsage(sql, realm)

  // 2) 使用持久化标志位判断是否已完成历史 credit_snapshots 回填与 v2 迁移：
  //    a) 先无条件对全部存量行修正 net_delta = ROUND(gained - burned - expired, 6)，修复 v2.4.1 会计恒等式（含空快照与 >90 天历史行）；
  //    b) 仅针对缺失的 (day, uid) 或样本数少于 credit_snapshots 的 (day, uid)（且避开 90 天裁剪边界日）执行精准重建，
  //       避免受 request_logs 10,000 条上限影响而误毁健康历史日已准确剥离的 burned / expired。
  const backfillFlag = firstRow(
    sql.exec<{ done_at: number }>(
      `SELECT done_at FROM credit_ledger_meta WHERE realm = ? AND key = 'account_daily_backfilled_v2'`,
      realm,
    ),
  )
  if (backfillFlag === undefined || needsTimingRepair) {
    if (backfillFlag === undefined) {
      sql.exec(
        `UPDATE credit_account_daily
         SET net_delta = (ROUND(gained * 1000000) - ROUND(burned * 1000000) - ROUND(expired * 1000000)) / 1000000.0
         WHERE realm = ? AND ROUND(net_delta * 1000000) <>
           ROUND(gained * 1000000) - ROUND(burned * 1000000) - ROUND(expired * 1000000)`,
        realm,
      )
    }

    const snaps = sql
      .exec<{
        uid: string
        provider: string
        credits: number
        expiring: number
        earliest_expiry: number
        unit: string
        expiry_buckets: string
        at: number
      }>(
        `SELECT uid, provider, credits, expiring, earliest_expiry, unit, expiry_buckets, at
         FROM credit_snapshots
         WHERE realm = ?
         ORDER BY uid ASC, at ASC, id ASC`,
        realm,
      )
      .toArray()

    if (snaps.length > 0) {
      // 必须遍历求全局最早时间戳（snaps 按 uid 排序，首行不是全局最早）。
      let minSnapAt = snaps[0]!.at
      for (let i = 1; i < snaps.length; i += 1) {
        if (snaps[i]!.at < minSnapAt) minSnapAt = snaps[i]!.at
      }
      const minSnapDay = utc8DayString(minSnapAt)
      const hasOlderLedger =
        firstRow(
          sql.exec<{ x: number }>(
            'SELECT 1 AS x FROM credit_account_daily WHERE realm = ? AND day < ? LIMIT 1',
            realm,
            minSnapDay,
          ),
        ) !== undefined
      // 若永久日账本存在早于快照留存边界（90 天）的历史行，保护裁剪边界日，仅允许修复次日及之后的完整快照区间。
      const safeRebuildFromDay = hasOlderLedger ? shiftUtc8Day(minSnapDay, 1) : minSnapDay

      // 重建和原位校正都要先验证日志。前一快照可能在前一天，检查范围从该窗口起点算起。
      const incompleteThrough = new Map<string, string>()
      const gaps = sql.exec<{ uid: string; day: string }>(
        `SELECT d.uid, MAX(d.day) AS day FROM (
           SELECT uid, day, SUM(credit_requests) AS n, SUM(ROUND(credits * 1000000)) AS amount
           FROM credit_usage_daily WHERE realm = ? GROUP BY uid, day
         ) d LEFT JOIN (
           SELECT uid, strftime('%Y-%m-%d', time / 1000 + 28800, 'unixepoch') AS day,
                  COUNT(*) AS n, ${CREDIT_MICRO_SUM_SQL} AS amount
           FROM request_logs WHERE realm = ? AND credit > 0 AND status >= 200 AND status < 300
             AND type IN ('api', 'mcp') GROUP BY uid, day
         ) k ON k.uid = d.uid AND k.day = d.day
         WHERE d.n <> COALESCE(k.n, 0) OR d.amount <> COALESCE(k.amount, 0)
         GROUP BY d.uid`, realm, realm,
      ).toArray()
      for (const gap of gaps) incompleteThrough.set(gap.uid, gap.day)

      const history = new Map<string, {
        uid: string; day: string; fromDay: string; count: number; segments: number; switched: boolean; start: number
      }>()
      let previous: typeof snaps[number] | undefined
      for (const s of snaps) {
        const day = utc8DayString(s.at)
        const key = day + '\t' + s.uid
        const prev = previous?.uid === s.uid ? previous : undefined
        const switched = prev !== undefined &&
          normalizeBalanceUnit(prev.unit, prev.provider) !== normalizeBalanceUnit(s.unit, s.provider)
        const info = history.get(key)
        if (info) {
          info.count++
          if (switched) info.segments++
        } else {
          history.set(key, {
            uid: s.uid, day, fromDay: prev ? utc8DayString(prev.at) : day,
            count: 1, segments: 1, switched, start: toMicroCredits(s.credits),
          })
        }
        previous = s
      }
      const existingRows = sql.exec<{ day: string; uid: string; samples: number; segments: number; start: number }>(
        `SELECT day, uid, SUM(samples) AS samples, COUNT(*) AS segments,
                MAX(CASE WHEN segment = 0 THEN ROUND(start_credits * 1000000) END) AS start
         FROM credit_account_daily WHERE realm = ? AND day >= ? GROUP BY day, uid`,
        realm, safeRebuildFromDay,
      ).toArray()
      const existing = new Map(existingRows.map(r => [r.day + '\t' + r.uid, r]))
      const dirtyKeys = new Set<string>()
      const verifyKeys = new Set<string>()
      for (const [key, info] of history) {
        if (info.day < safeRebuildFromDay) continue
        const row = existing.get(key)
        if (row && info.fromDay <= (incompleteThrough.get(info.uid) ?? '')) continue
        // 老表即使样本数正确，也可能把异单位混在一段，或从上一天的不同单位起算。
        const mixed = row && (row.segments < info.segments || (info.switched && row.start !== info.start))
        if (!row || row.samples < info.count || (row.samples === info.count && mixed)) {
          dirtyKeys.add(key)
        } else if (needsTimingRepair && row.samples === info.count && row.segments === 1) {
          verifyKeys.add(key)
        }
      }

      if (dirtyKeys.size > 0 || verifyKeys.size > 0) {
        // 一次性拉取该 realm 所有带 credit 的日志，内存双指针统计窗口内消耗，避免 N+1 SQL 查询。
        const loggedRows = sql
          .exec<{ uid: string; time: number; credit: number }>(
            `SELECT uid, time, credit
             FROM request_logs
             WHERE realm = ? AND credit > 0 AND status >= 200 AND status < 300
             ORDER BY uid ASC, time ASC`,
            realm,
          )
          .toArray()
        const logsByUid = new Map<string, Array<{ time: number; credit: number }>>()
        for (const lr of loggedRows) {
          let list = logsByUid.get(lr.uid)
          if (list === undefined) {
            list = []
            logsByUid.set(lr.uid, list)
          }
          list.push({ time: lr.time, credit: lr.credit })
        }

        // 先按 dirtyKeys 逐键清理待重建行（避免重复累加）。
        for (const key of dirtyKeys) {
          const tab = key.indexOf('\t')
          const day = key.slice(0, tab)
          const uid = key.slice(tab + 1)
          sql.exec('DELETE FROM credit_account_daily WHERE realm = ? AND day = ? AND uid = ?', realm, day, uid)
        }

        const checks = new Map<string, {
          uid: string; day: string; start: number; end: number; burned: number; gained: number; expired: number; shift: number
        }>()
        let prevUid = ''
        let prevPoint: SnapshotDeltaPoint | undefined
        let logIdx = 0
        for (const snap of snaps) {
          const provider = snap.provider || 'buddy'
          const unit = normalizeBalanceUnit(snap.unit, provider)
          const curr: SnapshotDeltaPoint = {
            unit,
            credits: snap.credits,
            expiring: Number(snap.expiring) || 0,
            earliestExpiry: Number(snap.earliest_expiry) || 0,
            expiryBuckets: snap.expiry_buckets ?? '[]',
            at: snap.at,
          }
          const day = utc8DayString(snap.at)
          const key = day + '\t' + snap.uid
          if (snap.uid !== prevUid) {
            prevUid = snap.uid
            prevPoint = undefined
            logIdx = 0
          }
          const prev = prevPoint?.unit === unit ? prevPoint : curr
          prevPoint = curr
          if (unit !== 'credit') {
            verifyKeys.delete(key)
          }
          if (!dirtyKeys.has(key) && !verifyKeys.has(key)) continue
          const logs = logsByUid.get(snap.uid) ?? []
          while (logIdx < logs.length && logs[logIdx]!.time <= prev.at) logIdx++
          const start = logIdx
          while (logIdx < logs.length && logs[logIdx]!.time <= curr.at) logIdx++
          const logged = unit === 'credit' ? logs.slice(start, logIdx) : []
          const step = computeSnapshotStepDelta(prev, curr, provider, logged)
          if (dirtyKeys.has(key)) {
            upsertAccountDailyDelta(sql, {
              realm, day, uid: snap.uid, provider, unit, startCredits: prev.credits, endCredits: curr.credits,
              ...step, updatedAt: snap.at,
            })
            continue
          }

          // 用旧的整窗合计口径复算原账。混合入账、单位切换及无法完整复算的日账均保留。
          const total = logged.reduce((sum, entry) => sum + toMicroCredits(entry.credit), 0)
          if (total > Math.max(0, toMicroCredits(prev.credits) - toMicroCredits(curr.credits))) {
            verifyKeys.delete(key)
            continue
          }
          const old = total > 0 ? computeSnapshotStepDelta(prev, curr, provider, total / MICRO) : step
          const check = checks.get(key) ?? {
            uid: snap.uid, day, start: toMicroCredits(prev.credits), end: 0, burned: 0, gained: 0, expired: 0, shift: 0,
          }
          check.end = toMicroCredits(curr.credits)
          check.burned += toMicroCredits(old.burned)
          check.gained += toMicroCredits(old.gained)
          check.expired += toMicroCredits(old.expired)
          check.shift += toMicroCredits(step.expired) - toMicroCredits(old.expired)
          checks.set(key, check)
        }
        for (const [key, c] of checks) {
          const shift = c.shift
          if (!verifyKeys.has(key) || shift <= 0) continue
          // 仅移动已证实的差额，守恒、样本数和边界余额不变。中断后重跑也不会重复调整。
          sql.exec(
            `UPDATE credit_account_daily SET burned = (ROUND(burned * 1000000) - ?) / 1000000.0,
                    expired = (ROUND(expired * 1000000) + ?) / 1000000.0
             WHERE realm = ? AND day = ? AND uid = ? AND segment = 0 AND unit = 'credit'
               AND samples = ? AND ROUND(start_credits * 1000000) = ? AND ROUND(end_credits * 1000000) = ?
               AND ROUND(burned * 1000000) = ? AND ROUND(gained * 1000000) = ?
               AND ROUND(expired * 1000000) = ? AND ROUND(net_delta * 1000000) = ?`,
            shift, shift, realm, c.day, c.uid, history.get(key)!.count, c.start, c.end,
            c.burned, c.gained, c.expired, c.end - c.start,
          )
        }
      }
    }
    sql.exec(
      `INSERT OR IGNORE INTO credit_ledger_meta (realm, key, done_at)
       VALUES (?, 'account_daily_backfilled_v2', ?), (?, 'account_daily_timing_v3', ?)`,
      realm, Date.now(), realm, Date.now(),
    )
  }

  // 快照写入与首次统计之间仍可能产生未汇总的日志，首次查询须保留补齐机会。
  stages.set(realm, beforeSnapshot ? 'timing' : 'full')
}

/**
 * 统一查询任意周期（日/周/月/全量）的积分交叉明细、模型汇总、账号汇总、快照净变动与趋势。
 *
 * `deltas.totalBurned / totalGained / totalExpired / totalNetDelta` 仅汇总
 * `normalizeBalanceUnit(a.unit, a.provider) === 'credit'` 的标准积分账号，避免与 Token/百分比/USD 混加。
 */
export function queryCreditsPeriodSummary(
  sql: SqlStorage,
  realm: string,
  opts: {
    sinceDay?: string
    untilDay: string
    trendGranularity: 'hour' | 'day'
    dayStartMs?: number
    dayEndMs?: number
  },
): CreditsPeriodQueryResult {
  ensureCreditLedgersBackfilled(sql, realm)

  const earliestUsage = firstRow(
    sql.exec<{ d: string | null }>('SELECT MIN(day) AS d FROM credit_usage_daily WHERE realm = ?', realm),
  )?.d
  const earliestAcc = firstRow(
    sql.exec<{ d: string | null }>('SELECT MIN(day) AS d FROM credit_account_daily WHERE realm = ?', realm),
  )?.d
  const earliestCandidates = [earliestUsage, earliestAcc].filter(
    (d): d is string => typeof d === 'string' && d.length > 0,
  )
  earliestCandidates.sort()
  const earliestDay: string | null = earliestCandidates[0] ?? null

  const untilDay = opts.untilDay
  const sinceDay = opts.sinceDay ?? earliestDay ?? untilDay

  // 1) (model, uid) 交叉明细
  const crossRowsRaw = sql
    .exec<{
      model: string
      uid: string
      provider: string
      credits: number | null
      credit_requests: number | null
      requests: number | null
      input_tokens: number | null
      cached_tokens: number | null
      output_tokens: number | null
    }>(
      `SELECT model,
              uid,
              MAX(provider) AS provider,
              SUM(credits) AS credits,
              SUM(credit_requests) AS credit_requests,
              SUM(requests) AS requests,
              SUM(input_tokens) AS input_tokens,
              SUM(cached_tokens) AS cached_tokens,
              SUM(output_tokens) AS output_tokens
       FROM credit_usage_daily
       WHERE realm = ? AND day >= ? AND day <= ?
       GROUP BY model, uid
       ORDER BY credits DESC, requests DESC, model ASC, uid ASC`,
      realm,
      sinceDay,
      untilDay,
    )
    .toArray()

  const rows: CreditCrossRow[] = crossRowsRaw.map((r) => ({
    model: r.model,
    uid: r.uid,
    provider: r.provider || '',
    credits: roundCredit(Number(r.credits) || 0),
    creditRequests: Number(r.credit_requests) || 0,
    requests: Number(r.requests) || 0,
    inputTokens: Number(r.input_tokens) || 0,
    ...(r.cached_tokens ? { cachedTokens: r.cached_tokens } : {}),
    outputTokens: Number(r.output_tokens) || 0,
  }))

  // 2) 按模型汇总
  const byModelMap = new Map<string, CreditsPeriodQueryResult['byModel'][number]>()
  const byAccountMap = new Map<string, CreditsPeriodQueryResult['byAccount'][number]>()

  for (const r of rows) {
    const m = byModelMap.get(r.model) ?? {
      model: r.model,
      credits: 0,
      creditRequests: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
    }
    m.credits = roundCredit(m.credits + r.credits)
    m.creditRequests += r.creditRequests
    m.requests += r.requests
    m.inputTokens += r.inputTokens
    if (r.cachedTokens) m.cachedTokens = (m.cachedTokens ?? 0) + r.cachedTokens
    m.outputTokens += r.outputTokens
    byModelMap.set(r.model, m)

    const a = byAccountMap.get(r.uid) ?? {
      uid: r.uid,
      provider: r.provider,
      credits: 0,
      creditRequests: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
    }
    if (a.provider === '' && r.provider !== '') a.provider = r.provider
    a.credits = roundCredit(a.credits + r.credits)
    a.creditRequests += r.creditRequests
    a.requests += r.requests
    a.inputTokens += r.inputTokens
    if (r.cachedTokens) a.cachedTokens = (a.cachedTokens ?? 0) + r.cachedTokens
    a.outputTokens += r.outputTokens
    byAccountMap.set(r.uid, a)
  }

  const byModel = [...byModelMap.values()].sort(
    (a, b) => b.credits - a.credits || b.requests - a.requests || a.model.localeCompare(b.model),
  )
  const byAccount = [...byAccountMap.values()].sort(
    (a, b) => b.credits - a.credits || b.requests - a.requests || a.uid.localeCompare(b.uid),
  )

  // 3) 账号快照日账本聚合（仅汇总 unit === 'credit' 到全池总计）
  const accDailyRows = sql
    .exec<{
      day: string
      uid: string
      provider: string
      unit: string
      burned: number
      gained: number
      expired: number
      net_delta: number
      start_credits: number
      end_credits: number
      samples: number
    }>(
      `SELECT day, uid, provider, unit, burned, gained, expired, net_delta,
              start_credits, end_credits, samples
       FROM credit_account_daily
       WHERE realm = ? AND day >= ? AND day <= ?
       ORDER BY day ASC, uid ASC, segment ASC`,
      realm,
      sinceDay,
      untilDay,
    )
    .toArray()

  const deltaMap = new Map<string, CreditPeriodAccountDelta>()
  const segments: CreditPeriodAccountDelta[] = []
  const snapshotBurnedByDay = new Map<string, number>()
  const activeDaySet = new Set<string>()

  for (const row of accDailyRows) {
    activeDaySet.add(row.day)
    const unit = normalizeBalanceUnit(row.unit, row.provider)
    const existing = deltaMap.get(row.uid)
    if (existing === undefined || existing.unit !== unit ||
        toMicroCredits(existing.endCredits) !== toMicroCredits(row.start_credits)) {
      const segment = {
        uid: row.uid,
        provider: row.provider,
        unit,
        startCredits: roundCredit(Number(row.start_credits) || 0),
        endCredits: roundCredit(Number(row.end_credits) || 0),
        burned: roundCredit(Number(row.burned) || 0),
        gained: roundCredit(Number(row.gained) || 0),
        expired: roundCredit(Number(row.expired) || 0),
        netDelta: roundCredit(Number(row.net_delta) || 0),
        samples: Number(row.samples) || 0,
      }
      deltaMap.set(row.uid, segment)
      segments.push(segment)
    } else {
      existing.provider = row.provider || existing.provider
      existing.endCredits = roundCredit(Number(row.end_credits) || 0)
      existing.burned = roundCredit(existing.burned + (Number(row.burned) || 0))
      existing.gained = roundCredit(existing.gained + (Number(row.gained) || 0))
      existing.expired = roundCredit(existing.expired + (Number(row.expired) || 0))
      existing.netDelta = roundCredit(existing.netDelta + (Number(row.net_delta) || 0))
      existing.samples += Number(row.samples) || 0
    }
    if (unit === 'credit') {
      snapshotBurnedByDay.set(
        row.day,
        roundCredit((snapshotBurnedByDay.get(row.day) ?? 0) + (Number(row.burned) || 0)),
      )
    }
  }

  const deltaAccounts = displayCreditAccounts(segments)
  deltaAccounts.sort(
    (a, b) => b.burned - a.burned || a.uid.localeCompare(b.uid),
  )
  let totalBurned = 0
  let totalGained = 0
  let totalExpired = 0
  let totalNetDelta = 0
  for (const a of deltaAccounts) {
    if (normalizeBalanceUnit(a.unit, a.provider) !== 'credit') continue
    totalBurned += a.burned
    totalGained += a.gained
    totalExpired += a.expired
    totalNetDelta += a.netDelta
  }

  // 统计活跃天数（合并 usage 日表与 account 日表）
  const usageDays = sql
    .exec<{ day: string }>(
      'SELECT DISTINCT day FROM credit_usage_daily WHERE realm = ? AND day >= ? AND day <= ?',
      realm,
      sinceDay,
      untilDay,
    )
    .toArray()
  for (const d of usageDays) activeDaySet.add(d.day)

  // 4) 趋势构建（单日 24 小时桶，若不在 request_logs 范围且近 7 日有汇总则自动退化为日趋势）
  let trendGranularity: 'hour' | 'day' = opts.trendGranularity
  let trend: CreditPeriodTrendPoint[] = []

  const buildDayTrend = (tSinceDay: string, tUntilDay: string): CreditPeriodTrendPoint[] => {
    const usageTrend = sql
      .exec<{
        day: string
        credits: number | null
        requests: number | null
        input_tokens: number | null
        output_tokens: number | null
      }>(
        `SELECT day,
                SUM(credits) AS credits,
                SUM(requests) AS requests,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens
         FROM credit_usage_daily
         WHERE realm = ? AND day >= ? AND day <= ?
         GROUP BY day
         ORDER BY day ASC`,
        realm,
        tSinceDay,
        tUntilDay,
      )
      .toArray()

    const snapTrend =
      tSinceDay >= sinceDay && tUntilDay <= untilDay
        ? snapshotBurnedByDay
        : (() => {
            const m = new Map<string, number>()
            const sr = sql
              .exec<{ day: string; provider: string; unit: string; burned: number }>(
                `SELECT day, provider, unit, burned
                 FROM credit_account_daily
                 WHERE realm = ? AND day >= ? AND day <= ?`,
                realm,
                tSinceDay,
                tUntilDay,
              )
              .toArray()
            for (const s of sr) {
              if (normalizeBalanceUnit(s.unit, s.provider) !== 'credit') continue
              m.set(s.day, roundCredit((m.get(s.day) ?? 0) + (Number(s.burned) || 0)))
            }
            return m
          })()

    const map = new Map<string, CreditPeriodTrendPoint>()
    for (const u of usageTrend) {
      map.set(u.day, {
        bucket: u.day,
        day: u.day,
        credits: roundCredit(Number(u.credits) || 0),
        snapshotBurned: snapTrend.get(u.day) ?? 0,
        requests: Number(u.requests) || 0,
        inputTokens: Number(u.input_tokens) || 0,
        outputTokens: Number(u.output_tokens) || 0,
      })
    }
    for (const [day, burned] of snapTrend.entries()) {
      if (!map.has(day)) {
        map.set(day, {
          bucket: day,
          day,
          credits: 0,
          snapshotBurned: burned,
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
        })
      }
    }
    return [...map.values()].sort((a, b) => a.day.localeCompare(b.day))
  }

  if (trendGranularity === 'hour') {
    const defaultBounds = utc8DayBounds(untilDay)
    const dayStartMs =
      typeof opts.dayStartMs === 'number' && Number.isFinite(opts.dayStartMs)
        ? Math.trunc(opts.dayStartMs)
        : defaultBounds.startMs
    const dayEndMs =
      typeof opts.dayEndMs === 'number' && Number.isFinite(opts.dayEndMs)
        ? Math.trunc(opts.dayEndMs)
        : defaultBounds.endMs

    const hourRows = sql
      .exec<{
        h: string
        credits: number | null
        requests: number | null
        input_tokens: number | null
        output_tokens: number | null
      }>(
        `SELECT strftime('%H', time / 1000 + 28800, 'unixepoch') AS h,
                ${CREDIT_SUM_SQL} AS credits,
                COUNT(*) AS requests,
                SUM(CASE WHEN input_tokens > 0 THEN input_tokens ELSE 0 END) AS input_tokens,
                SUM(CASE WHEN output_tokens > 0 THEN output_tokens ELSE 0 END) AS output_tokens
         FROM request_logs
         WHERE realm = ?
           AND time >= ?
           AND time < ?
           AND (type = 'api' OR type = 'mcp')
           AND status >= 200
           AND status < 300
         GROUP BY h
         ORDER BY h ASC`,
        realm,
        dayStartMs,
        dayEndMs,
      )
      .toArray()

    if (hourRows.length === 0) {
      const weekSinceDay = shiftUtc8Day(untilDay, -6)
      const fallbackCnt =
        firstRow(
          sql.exec<{ n: number }>(
            'SELECT COUNT(*) AS n FROM credit_usage_daily WHERE realm = ? AND day >= ? AND day <= ?',
            realm,
            weekSinceDay,
            untilDay,
          ),
        )?.n ?? 0
      if (fallbackCnt > 0) {
        trendGranularity = 'day'
        trend = buildDayTrend(weekSinceDay, untilDay)
      }
    }

    if (trendGranularity === 'hour') {
      const byHour = new Map(hourRows.map((r) => [r.h, r]))
      trend = []
      for (let h = 0; h < 24; h += 1) {
        const hh = String(h).padStart(2, '0')
        const r = byHour.get(hh)
        trend.push({
          bucket: `${hh}:00`,
          day: untilDay,
          credits: roundCredit(Number(r?.credits) || 0),
          snapshotBurned: 0,
          requests: Number(r?.requests) || 0,
          inputTokens: Number(r?.input_tokens) || 0,
          outputTokens: Number(r?.output_tokens) || 0,
        })
      }
    }
  } else {
    trend = buildDayTrend(sinceDay, untilDay)
  }

  return {
    rows,
    byModel,
    byAccount,
    deltas: {
      accounts: deltaAccounts,
      ...(deltaAccounts !== segments ? { segments } : {}),
      totalBurned: roundCredit(totalBurned),
      totalGained: roundCredit(totalGained),
      totalExpired: roundCredit(totalExpired),
      totalNetDelta: roundCredit(totalNetDelta),
    },
    trendGranularity,
    trend,
    activeDays: activeDaySet.size,
    earliestDay,
  }
}
