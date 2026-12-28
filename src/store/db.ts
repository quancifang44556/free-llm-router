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
export function migrate(sql: SqlStorage): void {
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
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credentials (
      uid        TEXT PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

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
      payload       TEXT NOT NULL DEFAULT '{}'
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
      at              INTEGER NOT NULL
    )
  `)
  // 幂等升级老库：为既有 credit_snapshots 补齐 earliest_expiry 列以识别过期清零跳变。
  const snapCols = sql
    .exec<{ name?: string }>('PRAGMA table_info(credit_snapshots)')
    .toArray()
    .map((r) => r.name)
  if (!snapCols.includes('earliest_expiry')) {
    sql.exec('ALTER TABLE credit_snapshots ADD COLUMN earliest_expiry INTEGER NOT NULL DEFAULT 0')
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_csnap_realm_uid_at ON credit_snapshots(realm, uid, at DESC)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_csnap_realm_at ON credit_snapshots(realm, at DESC)`)

  // 按自然日（UTC+8）累计的积分消耗表：按 (day, model, uid) 一行聚合，不受 request_logs 1 万行滚动裁剪影响。
  // 仅累加上游明确返回的单次扣费 credit（实测扣费），与余额快照 burn/gained 互补、互不被签到入账抵消。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credit_usage_daily (
      realm         TEXT NOT NULL DEFAULT 'cn',
      day           TEXT NOT NULL,
      model         TEXT NOT NULL DEFAULT '',
      uid           TEXT NOT NULL DEFAULT '',
      provider      TEXT NOT NULL DEFAULT '',
      credits       REAL NOT NULL DEFAULT 0,
      requests      INTEGER NOT NULL DEFAULT 0,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      updated_at    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (realm, day, model, uid)
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_credit_daily_realm_day ON credit_usage_daily(realm, day)`)
}

// ─────────────────────────── 凭据 ───────────────────────────

/** 读凭据密文。 */
export function readCredential(sql: SqlStorage, uid: string): string | undefined {
  return firstRow(sql.exec<{ ciphertext: string }>('SELECT ciphertext FROM credentials WHERE uid = ?', uid))
    ?.ciphertext
}

/**
 * 读凭据的最后写入时刻（epoch ms；没有记录返回 `undefined`）。
 *
 * ⚠️ 用途只有**保活节流**：判断「这枚凭据多久没被刷新过了」。
 * 不能拿它当凭据有效性判据 —— 它只说明「我们最后一次写它是什么时候」，
 * 不说明上游是否仍然认它。
 */
export function readCredentialUpdatedAt(sql: SqlStorage, uid: string): number | undefined {
  const row = firstRow(sql.exec<{ updated_at: number }>('SELECT updated_at FROM credentials WHERE uid = ?', uid))
  const at = row?.updated_at
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined
}

/** 写凭据密文（**入参必须是已加密的密文**，本层不做加密）。 */
export function writeCredential(sql: SqlStorage, uid: string, ciphertext: string, now: number): void {  sql.exec(
    `INSERT INTO credentials (uid, ciphertext, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
    uid,
    ciphertext,
    now,
  )
}

/** 删凭据。 */
export function deleteCredential(sql: SqlStorage, uid: string): void {
  sql.exec('DELETE FROM credentials WHERE uid = ?', uid)
}

/** 列出所有持有凭据的 uid（不返回密文本身 —— 调用方按需逐条解密）。 */
export function listCredentialUids(sql: SqlStorage): string[] {
  return sql
    .exec<{ uid: string }>('SELECT uid FROM credentials')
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

// 按 SqlStorage 实例与 realm 追踪 accounts 表写入版本号，
// 避免直接调用 writeAccount / deleteAccount 后上层内存索引读到过期快照。
const sqlAccountVersions = new WeakMap<SqlStorage, Map<string, number>>()

function bumpSqlAccountVersion(sql: SqlStorage, realm: string): void {
  let versions = sqlAccountVersions.get(sql)
  if (!versions) {
    versions = new Map()
    sqlAccountVersions.set(sql, versions)
  }
  versions.set(realm, (versions.get(realm) ?? 0) + 1)
}

/** 返回指定 SqlStorage 与 realm 下 accounts 表的写入版本号（无写入时为 0）。 */
export function accountTableVersion(sql: SqlStorage, realm: string): number {
  return sqlAccountVersions.get(sql)?.get(realm) ?? 0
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
  at: number
}

export interface AccountCreditDelta {
  uid: string
  provider: string
  startCredits: number
  endCredits: number
  netDelta: number
  burned: number
  gained: number
  samples: number
}

export interface CreditDeltaSummary {
  accounts: AccountCreditDelta[]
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

/** 累加一笔真实扣分记录到当日（UTC+8）积分聚合表（按模型 + 账号维度）。 */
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
    outputTokens?: number
  },
): void {
  if (!Number.isFinite(input.credits) || input.credits <= 0) return
  const day = utc8DayString(input.atMs)
  sql.exec(
    `INSERT INTO credit_usage_daily (
       realm, day, model, uid, provider, credits, requests, input_tokens, output_tokens, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
     ON CONFLICT(realm, day, model, uid) DO UPDATE SET
       provider = excluded.provider,
       credits = ROUND(credits + excluded.credits, 6),
       requests = requests + 1,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       updated_at = excluded.updated_at`,
    input.realm,
    day,
    input.model || 'unknown',
    input.uid,
    input.provider,
    input.credits,
    Math.max(0, Math.trunc(input.inputTokens ?? 0)),
    Math.max(0, Math.trunc(input.outputTokens ?? 0)),
    Math.trunc(input.atMs),
  )
  // 惰性清理 30 天以前的老聚合行（相比当日日期键字符串比较即可，极少触发）
  if (Math.random() < 0.05) {
    const cutoffDay = utc8DayString(input.atMs - 30 * 86_400_000)
    sql.exec('DELETE FROM credit_usage_daily WHERE realm = ? AND day < ?', input.realm, cutoffDay)
  }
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

const CREDIT_SNAPSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** 进程内轻量自增序号，避免同一毫秒缺省 id 碰撞。 */
let requestLogSeq = 0

/** 消除 IEEE 754 浮点尾差与 `-0`。 */
function roundCredit(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Math.round(value * 1_000_000) / 1_000_000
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
 * 使用 `INSERT OR REPLACE` 保证同 `id` 幂等覆盖；溢出时利用
 * `idx_reqlogs_realm_time` 反向定位最老记录精准删除，避免全表扫描与体积膨胀。
 */
export function insertRequestLog(
  sql: SqlStorage,
  realm: string,
  entry: RequestLogInput,
  maxRows = 10_000,
): string {
  const raw = entry as Record<string, unknown>
  const time = Math.trunc(toFiniteNumber(raw.time, Date.now()))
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
  const inputTokens = toNonNegInt(tokensObj?.input ?? raw.inputTokens ?? raw.input_tokens, 0)
  const outputTokens = toNonNegInt(tokensObj?.output ?? raw.outputTokens ?? raw.output_tokens, 0)
  const credit = toFiniteNumber(raw.credit, 0)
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
  let payload = '{}'
  try {
    payload = JSON.stringify(extra)
  } catch {
    payload = JSON.stringify({ stream: Boolean(raw.stream) })
  }

  sql.exec(
    `INSERT OR REPLACE INTO request_logs (
       id, realm, time, type, model, provider, uid, status,
       duration_ms, input_tokens, output_tokens, credit, fallback_from, error, payload
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  )

  const cap = Number.isFinite(maxRows) ? Math.max(0, Math.trunc(maxRows)) : 10_000
  // 进程内按 SqlStorage 实例 + realm 缓存行数，避免每次写日志都做一次 COUNT(*) 扫描；
  // 首次未知时 COUNT 一次初始化，裁剪/清空时同步回写缓存。
  let counts = requestLogCountCache.get(sql)
  if (counts === undefined) {
    counts = new Map<string, number>()
    requestLogCountCache.set(sql, counts)
  }
  if (cap === 0) {
    sql.exec('DELETE FROM request_logs WHERE realm = ?', realm)
    counts.set(realm, 0)
  } else {
    let total = counts.get(realm)
    if (total === undefined) {
      total = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM request_logs WHERE realm = ?', realm))?.n ?? 0
    } else {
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

  return id
}

const requestLogCountCache = new WeakMap<object, Map<string, number>>()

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
  sql.exec('DELETE FROM request_logs WHERE realm = ?', realm)
  requestLogCountCache.get(sql)?.set(realm, 0)
}

// ─────────────────────────── 积分快照与账本统计 ───────────────────────────

/**
 * 记录单次账号积分快照（带时间间隔 + 余额未变化节流去重，以及 30 天惰性淘汰）。
 *
 * 返回 `true` 表示实际落盘了新快照，`false` 表示命中节流跳过或入参非法。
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
  const earliestExpiry =
    typeof input.earliestExpiry === 'number' && Number.isFinite(input.earliestExpiry) && input.earliestExpiry > 0
      ? Math.trunc(input.earliestExpiry)
      : 0
  const last = firstRow(
    sql.exec<{ credits: number; earliest_expiry: number; at: number }>(
      `SELECT credits, earliest_expiry, at FROM credit_snapshots
       WHERE realm = ? AND uid = ?
       ORDER BY at DESC, id DESC
       LIMIT 1`,
      input.realm,
      input.uid,
    ),
  )

  if (last !== undefined) {
    const gapMs = Math.abs(at - last.at)
    const unchanged =
      Math.abs(last.credits - input.credits) < 0.001 &&
      (last.earliest_expiry ?? 0) === earliestExpiry
    if (minGapMs > 0 && gapMs < minGapMs && unchanged) {
      return false
    }
  }

  const expiring =
    typeof input.expiring === 'number' && Number.isFinite(input.expiring) ? input.expiring : 0
  const provider = input.provider || 'buddy'

  sql.exec(
    `INSERT INTO credit_snapshots (realm, uid, provider, credits, expiring, earliest_expiry, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.realm,
    input.uid,
    provider,
    input.credits,
    expiring,
    earliestExpiry,
    at,
  )

  // 惰性淘汰超过 30 天的历史快照（走 idx_csnap_realm_at 范围定位，无过期行时近零开销）。
  const cutoff = at - CREDIT_SNAPSHOT_RETENTION_MS
  if (cutoff > 0) {
    sql.exec('DELETE FROM credit_snapshots WHERE realm = ? AND at < ?', input.realm, cutoff)
  }

  return true
}

interface SnapshotPoint {
  credits: number
  expiring: number
  earliestExpiry: number
  at: number
}

/**
 * 计算相邻快照之间的有效真实消耗（排除限时积分自然过期清零）：
 * 1. 若跨越了前一条快照记录的最早到期时刻，优先扣除限时桶下降量（不误伤同窗真实消耗）；
 * 2. 兼容老库升级前缺少 `earliest_expiry` 的历史 ZCode 整百万赠包清零（如 1 亿次日过期）。
 */
function effectiveBurnedDelta(prev: SnapshotPoint, curr: SnapshotPoint, provider: string): number {
  const drop = prev.credits - curr.credits
  if (!Number.isFinite(drop) || drop <= 0) return 0

  if (prev.earliestExpiry > 0 && prev.earliestExpiry <= curr.at) {
    let expiredDrop: number
    if (prev.expiring > 0) {
      const expiringDrop = prev.expiring - curr.expiring
      expiredDrop = expiringDrop > 0 ? Math.min(drop, expiringDrop) : Math.min(drop, prev.expiring)
    } else {
      expiredDrop = drop
    }
    return Math.max(0, roundCredit(drop - expiredDrop))
  }

  if (
    prev.earliestExpiry === 0 &&
    provider === 'zcode' &&
    drop >= 1_000_000 &&
    drop % 1_000_000 === 0
  ) {
    return 0
  }

  return drop
}

/**
 * 汇总 `[sinceMs, untilMs]` 区间内各账号及全池的精确积分消耗与增量。
 *
 * 算法要点：
 * - 对区间内出现的每个账号，若区间前（`at < sinceMs`）存在历史快照，取其最近一条作为基线；
 * - 对相邻观测点逐段求差：`diff < 0` 经 {@link effectiveBurnedDelta} 排除过期清零后计入 `burned`，`diff > 0` 计入 `gained`；
 * - 即使区间内发生了签到/充值（`+100`），也不会把同日真实扣分抵消算少，同时恒满足 `netDelta = gained - burned`。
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
    .exec<{ uid: string; provider: string; credits: number; expiring: number; earliest_expiry: number; at: number }>(
      `SELECT uid, provider, credits, expiring, earliest_expiry, at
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

  const grouped = new Map<string, Array<SnapshotPoint & { provider: string }>>()
  for (const row of windowRows) {
    let list = grouped.get(row.uid)
    if (list === undefined) {
      list = []
      grouped.set(row.uid, list)
    }
    list.push({
      provider: row.provider,
      credits: row.credits,
      expiring: Number(row.expiring) || 0,
      earliestExpiry: Number(row.earliest_expiry) || 0,
      at: row.at,
    })
  }

  // 一次性取回该 realm 在 since 之前各账号的最近一条基线快照（无 N+1 查询）。
  const baselineRows = sql
    .exec<{ uid: string; credits: number; expiring: number; earliest_expiry: number; at: number }>(
      `SELECT s.uid, s.credits, s.expiring, s.earliest_expiry, s.at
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

  const baselineByUid = new Map<string, SnapshotPoint>()
  for (const row of baselineRows) {
    if (!baselineByUid.has(row.uid)) {
      baselineByUid.set(row.uid, {
        credits: row.credits,
        expiring: Number(row.expiring) || 0,
        earliestExpiry: Number(row.earliest_expiry) || 0,
        at: row.at,
      })
    }
  }

  const accounts: AccountCreditDelta[] = []
  let totalBurned = 0
  let totalGained = 0
  let totalNetDelta = 0

  for (const [uid, rows] of grouped.entries()) {
    const baseline = baselineByUid.get(uid)
    const series: SnapshotPoint[] = baseline !== undefined ? [baseline] : []
    for (const r of rows) {
      series.push({
        credits: r.credits,
        expiring: r.expiring,
        earliestExpiry: r.earliestExpiry,
        at: r.at,
      })
    }

    const startCredits = roundCredit(series[0]?.credits ?? 0)
    const endCredits = roundCredit(series[series.length - 1]?.credits ?? 0)
    const lastRow = rows[rows.length - 1]!
    let burned = 0
    let gained = 0
    for (let i = 1; i < series.length; i += 1) {
      const prev = series[i - 1]!
      const curr = series[i]!
      const diff = curr.credits - prev.credits
      if (diff < 0) burned += effectiveBurnedDelta(prev, curr, lastRow.provider)
      else if (diff > 0) gained += diff
    }

    const roundedBurned = roundCredit(burned)
    const roundedGained = roundCredit(gained)
    const netDelta = roundCredit(roundedGained - roundedBurned)

    accounts.push({
      uid,
      provider: lastRow.provider,
      startCredits,
      endCredits,
      netDelta,
      burned: roundedBurned,
      gained: roundedGained,
      samples: rows.length,
    })

    totalBurned += roundedBurned
    totalGained += roundedGained
    totalNetDelta += netDelta
  }

  accounts.sort((a, b) => (b.burned !== a.burned ? b.burned - a.burned : a.uid.localeCompare(b.uid)))

  return {
    accounts,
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
         SUM(credit) AS total_credits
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
/** 按 SqlStorage 实例隔离缓存，保证测试内存库之间互不串扰。 */
const modelCostRateCache = new WeakMap<SqlStorage, Map<string, { at: number; value: ModelCostRateStat[] }>>()

/**
 * 从近 `days` 天的 `credit_snapshots` 与 `request_logs` 交叉统计单模型真实扣分速率：
 * 仅采纳 `prev.credits - curr.credits > 0` 且窗口内只调用过单一模型（总 Token ≥ 1000）的样本，
 * 以排除签到加分与多模型混跑干扰。表缺失或异常时安全返回 `[]`。
 */
export function queryModelCostRates(
  sql: SqlStorage,
  realm: string,
  now: number,
  days = 30,
): ModelCostRateStat[] {
  const safeDays = Number.isFinite(days) && days > 0 ? Math.min(Math.trunc(days), 90) : 30
  const cacheKey = `${realm}:${safeDays}`
  const cache = modelCostRateCache.get(sql)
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
        .exec<{ credits: number; expiring: number; earliest_expiry: number; at: number }>(
          `SELECT credits, expiring, earliest_expiry, at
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
        const delta = effectiveBurnedDelta(
          {
            credits: prev.credits,
            expiring: Number(prev.expiring) || 0,
            earliestExpiry: Number(prev.earliest_expiry) || 0,
            at: prev.at,
          },
          {
            credits: curr.credits,
            expiring: Number(curr.expiring) || 0,
            earliestExpiry: Number(curr.earliest_expiry) || 0,
            at: curr.at,
          },
          provider,
        )
        if (!Number.isFinite(delta) || delta <= 0) continue

        const reqs = sql
          .exec<{ model: string; n: number; in_tok: number | null; out_tok: number | null }>(
            `SELECT model, COUNT(*) AS n, SUM(COALESCE(input_tokens, 0)) AS in_tok, SUM(COALESCE(output_tokens, 0)) AS out_tok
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
        cur.deltaCredits += delta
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
    let map = modelCostRateCache.get(sql)
    if (map === undefined) {
      map = new Map()
      modelCostRateCache.set(sql, map)
    }
    map.set(cacheKey, { at: Date.now(), value: out })
    return out
  } catch {
    return []
  }
}
