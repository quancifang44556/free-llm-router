/**
 * Node.js 运行时存储抽象：基于 node:sqlite 的 DurableObjectStorage 完整实现。
 *
 * ## 设计纪律
 *
 * 1. **标准 node:sqlite**：Node.js 22+ 原生内置 `DatabaseSync`，零 C++ 编译、零原生依赖、无 ABI 风险。
 * 2. **完全兼容 SqlStorage**：实现 `exec(query, ...params)`，支持 `.toArray()` 与 `.one()`，
 *    无缝对接 `src/store/db.ts` 的所有迁移表结构与增删改查。
 * 3. **实例隔离 Key-Value 存储**：以 `prefix` 隔离不同 DO 实例的 KV（如 `cn:usage:state` 与 `global:usage:state`）。
 * 4. **持久化 Alarm 定时器**：将 `setAlarm` 的时间戳落盘至 `alarm_storage`，并在 Node.js 事件循环中
 *    挂载 `setTimeout`。服务重启时自动扫描并恢复待执行 Alarm。
 */

import { DatabaseSync } from 'node:sqlite'

/** 已执行过生产 PRAGMA 调优的数据库连接集合（避免每个 DO 实例重复执行 PRAGMA）。 */
const tunedDatabases = new WeakSet<DatabaseSync>()

/**
 * 生产环境 SQLite 性能与并发安全 PRAGMA 列表。
 *
 * - `journal_mode = WAL`：读写并发不互斥；
 * - `synchronous = NORMAL`：WAL 下推荐值，兼顾吞吐与崩溃安全；
 * - `busy_timeout = 5000`：高并发写入争用时最多重试 5s，避免直接 `SQLITE_BUSY`；
 * - `cache_size = -16000`：约 16 MiB 页缓存，显著降低日志分页与账本聚合的磁盘读；
 * - `temp_store = MEMORY`：排序/聚合临时表常驻内存。
 */
const PRODUCTION_PRAGMAS = [
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA busy_timeout = 5000',
  'PRAGMA cache_size = -16000',
  'PRAGMA temp_store = MEMORY',
] as const

/**
 * 为已打开的 `DatabaseSync` 实例幂等应用生产 PRAGMA 调优。
 * 逐条 `try/catch` 兜底，确保 `:memory:` 库或受限只读环境也能安全运行。
 */
export function applySqliteProductionPragmas(db: DatabaseSync): void {
  if (tunedDatabases.has(db)) return
  for (const pragma of PRODUCTION_PRAGMAS) {
    try {
      db.exec(pragma)
    } catch {
      // `:memory:` 或部分受限环境可能不支持个别 PRAGMA（如 WAL），静默跳过保证可用。
    }
  }
  tunedDatabases.add(db)
}

/**
 * 打开 SQLite 数据库并立即应用生产 PRAGMA 调优。
 */
export function openSqliteDatabase(location: string): DatabaseSync {
  const db = new DatabaseSync(location)
  applySqliteProductionPragmas(db)
  return db
}

/**
 * 适配 Cloudflare SqlStorage 接口的 SQLite 封装。
 */
export class NodeSqlStorage {
  private db: DatabaseSync
  /** 指向底层 DatabaseSync 实例，供 sqlAccountVersions 等 WeakMap 跨包装对象共享缓存版本。 */
  readonly __rawDb: object

  constructor(db: DatabaseSync) {
    this.db = db
    this.__rawDb = db
    applySqliteProductionPragmas(db)
  }

  exec<T extends Record<string, any> = Record<string, any>>(
    query: string,
    ...params: any[]
  ): { toArray(): T[]; one(): T } {
    const trimmed = query.trim()
    const isSelect = /^SELECT\b/i.test(trimmed) || /^PRAGMA\b/i.test(trimmed)

    if (params.length === 0 && !isSelect) {
      this.db.exec(query)
      return {
        toArray: () => [],
        one: () => {
          throw new Error('Expected exactly one result from SQL query, but got no results.')
        },
      }
    }

    const sanitizedParams = params.map((p) => (p === undefined ? null : p))
    const stmt = this.db.prepare(query)
    if (isSelect) {
      const rows = stmt.all(...sanitizedParams) as T[]
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) {
            throw new Error(`Expected exactly one result from SQL query, but got ${rows.length} results.`)
          }
          return rows[0]!
        },
      }
    }

    stmt.run(...sanitizedParams)
    return {
      toArray: () => [],
      one: () => {
        throw new Error('Expected exactly one result from SQL query, but got no results.')
      },
    }
  }
}

export interface NodeDurableObjectStateOptions {
  instanceId: string
  db: DatabaseSync
  onAlarm?: () => Promise<void> | void
}

/**
 * 为单个 DO 实例创建 DurableObjectState 与 Storage 适配器。
 */
export function createNodeDurableObjectState(options: NodeDurableObjectStateOptions): any {
  const { instanceId, db, onAlarm } = options
  const sql = new NodeSqlStorage(db)

  // 确保存储 KV 与 Alarm 的系统表已就绪
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_kv (
      prefix     TEXT NOT NULL,
      key        TEXT NOT NULL,
      value      TEXT NOT NULL,
      PRIMARY KEY (prefix, key)
    );
    CREATE TABLE IF NOT EXISTS system_alarms (
      id              TEXT PRIMARY KEY,
      scheduled_time  INTEGER NOT NULL
    );
  `)

  let activeTimer: NodeJS.Timeout | undefined
  /**
   * alarm 处理器**正在执行中**的标志。
   *
   * ⚠️ 为什么需要它：`triggerAlarm` 一进来就 `clearTimer()`，于是**整个 handler
   * 执行期间** `activeTimer === undefined` —— 若此时有 GC（`pruneIdle`）跑过来，
   * 会把「正在算」的实例误判成 idle 并回收，下次 `get()` 新建第二个实例读写
   * **同一份 SQLite、同一个 uid** ⇒ 重复执行 / 进度互相覆盖。
   *
   * 而 TaskRunner 的**单个 alarm 内**确实会长时间阻塞（`chat5` / `blackCat`
   * 等在一步里循环 + `await setTimeout`，可轻易超过 5 分钟的 GC 空窗），
   * 故这个标志是必需的。
   */
  // 执行期间的后继调度：undefined 表示未改动，null 表示显式取消。同一毫秒重排也算新调度。
  let running: { next?: number | null } | undefined

  const clearTimer = () => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer)
      activeTimer = undefined
    }
  }

  // handler 抛异常且没有主动改动调度时，模拟 Cloudflare 的延迟重试。
  const ALARM_RETRY_DELAY_MS = 30_000

  const armTimer = (timeMs: number) => {
    clearTimer()
    activeTimer = setTimeout(() => {
      void triggerAlarm().catch((e) => console.error('[alarm] 执行失败：', e))
    }, Math.max(0, timeMs - Date.now()))
    activeTimer.unref?.()
  }

  const triggerAlarm = async () => {
    clearTimer()
    if (!onAlarm) return

    running = {}
    try {
      // 成功后再确认消费。执行中进程退出时，重启扫描仍能找到这次唤醒。
      await onAlarm()
      if (running.next === undefined) {
        db.prepare('DELETE FROM system_alarms WHERE id = ?').run(instanceId)
      }
    } catch (err) {
      console.error(`[Node Alarm Error for ${instanceId}]`, err)
      if (running.next === undefined) {
        // SQLite 暂时不可写时旧行仍在，先保留内存重试。后来的取消或重排仍能覆盖它。
        running.next = Date.now() + ALARM_RETRY_DELAY_MS
        await storage.setAlarm(running.next)
      }
    } finally {
      const next = running.next
      running = undefined
      if (next != null) armTimer(next)
    }
  }

  // 启动/恢复检查：若数据库中已存在本实例的未决 Alarm，立即恢复其定时调度
  const pendingAlarmRow = db
    .prepare('SELECT scheduled_time FROM system_alarms WHERE id = ?')
    .all(instanceId) as Array<{ scheduled_time: number }>
  if (pendingAlarmRow.length > 0) armTimer(pendingAlarmRow[0].scheduled_time)

  // 与 SQLite 后端 DO 的 storage.kv 共用同一套数据。同步事务内不能跨 await。
  const kv = {
    get<T = unknown>(key: string): T | undefined {
      const rows = db
        .prepare('SELECT value FROM system_kv WHERE prefix = ? AND key = ?')
        .all(instanceId, key) as Array<{ value: string }>
      if (rows.length === 0) return undefined
      const raw = rows[0].value
      // 历史脏数据（早期 put(undefined) 写入的 "undefined"）视为不存在并顺手清理。
      if (raw === 'undefined' || raw === 'null') {
        db.prepare('DELETE FROM system_kv WHERE prefix = ? AND key = ?').run(instanceId, key)
        return undefined
      }
      try {
        return JSON.parse(raw) as T
      } catch {
        return undefined
      }
    },

    put<T = unknown>(key: string, value: T): void {
      // ⚠️ `JSON.stringify(undefined)` 返回的是 `undefined`（不是字符串），
      // 而 node:sqlite 会把它绑定为 SQL NULL 或字符串 "undefined"，
      // 之后 get 时 JSON.parse 失败被 catch 成 undefined —— 行为侥幸正确，
      // 但会在库里留下脏行。Cloudflare 的语义是「put undefined 等价删除」，
      // 这里对齐：显式删除，不留脏数据。
      if (value === undefined) {
        db.prepare('DELETE FROM system_kv WHERE prefix = ? AND key = ?').run(instanceId, key)
        return
      }
      const serialized = JSON.stringify(value)
      if (serialized === undefined) {
        db.prepare('DELETE FROM system_kv WHERE prefix = ? AND key = ?').run(instanceId, key)
        return
      }
      db.prepare(
        `INSERT INTO system_kv (prefix, key, value) VALUES (?, ?, ?)
         ON CONFLICT(prefix, key) DO UPDATE SET value = excluded.value`,
      ).run(instanceId, key, serialized)
    },

    delete(key: string): boolean {
      const result = db
        .prepare('DELETE FROM system_kv WHERE prefix = ? AND key = ?')
        .run(instanceId, key)
      return (result.changes ?? 0) > 0
    },
  }
  let txSeq = 0
  const storage = {
    sql,
    kv,
    async get<T = unknown>(key: string): Promise<T | undefined> { return kv.get<T>(key) },
    async put<T = unknown>(key: string, value: T): Promise<void> { kv.put(key, value) },
    async delete(key: string): Promise<boolean> { return kv.delete(key) },

    transactionSync<T>(write: () => T): T {
      const sp = `do_tx_${++txSeq}`
      db.exec(`SAVEPOINT ${sp}`)
      try {
        const result = write()
        db.exec(`RELEASE ${sp}`)
        return result
      } catch (error) {
        try {
          db.exec(`ROLLBACK TO ${sp}`)
          db.exec(`RELEASE ${sp}`)
        } catch {
          // 忽略回滚二次异常，避免掩盖原始业务错误
        }
        throw error
      }
    },

    async setAlarm(scheduledTime: number | Date): Promise<void> {
      const timeMs = typeof scheduledTime === 'number' ? scheduledTime : scheduledTime.getTime()
      db.prepare(
        `INSERT INTO system_alarms (id, scheduled_time) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET scheduled_time = excluded.scheduled_time`,
      ).run(instanceId, timeMs)

      // 立即落库，但同一实例必须等旧 handler 退出才能启动下一个。
      if (running) running.next = timeMs
      else armTimer(timeMs)
    },

    async getAlarm(): Promise<number | null> {
      // 与 DO 一致，处理中只能看到新排的 alarm，不能把恢复记录当成后继调度。
      if (running) return running.next ?? null
      const rows = db
        .prepare('SELECT scheduled_time FROM system_alarms WHERE id = ?')
        .all(instanceId) as Array<{ scheduled_time: number }>
      return rows.length > 0 ? rows[0].scheduled_time : null
    },

    async deleteAlarm(): Promise<void> {
      db.prepare('DELETE FROM system_alarms WHERE id = ?').run(instanceId)
      if (running) running.next = null
      clearTimer()
    },
  }

  return {
    storage,
    // 取消后仅补录已执行的结果时，旧记录已删除。数据库不可写也要让该实例等到重试。
    __retryAlarmInMemory(timeMs: number): void {
      if (running) running.next = timeMs
      else armTimer(timeMs)
    },
    /**
     * 与 Cloudflare 真实语义一致：`ctx.id.name` 是 `idFromName()` 传入的名字。
     *
     * ## 为什么必须补上（2026-10-22）
     *
     * `AccountPoolDO` 需要知道自己服务的是哪个 realm（cn / global），
     * 才能把账号读写限定在本分片内 —— 因为**所有 realm 共用一张 `accounts` 表**，
     * 只按 uid 查会跨 realm 串味（探针实测：cn 的账号被 global 的同 uid 覆盖）。
     *
     * 真实 Cloudflare 环境本来就有 `ctx.id.name`，只有本 Node 适配层漏了 ——
     * 补上它，业务代码就能用**平台原生语义**而不是自己维护一份我是谁的映射。
     */
    id: {
      name: instanceId.includes(':') ? instanceId.slice(instanceId.indexOf(':') + 1) : instanceId,
      toString: () => instanceId,
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      return await fn()
    },
    waitUntil(promise: Promise<unknown>): void {
      promise.catch((err) => {
        console.error(`[Node waitUntil uncaught for ${instanceId}]`, err)
      })
    },
    /**
     * 本适配层的**内部**方法（非 Cloudflare DurableObjectState 标准接口）。
     *
     * 供 `NodeDurableObjectNamespace` 判断该实例是否**忙**（不可回收）：
     * - `activeTimer !== undefined`：已排了未触发的 alarm；
     * - `running !== undefined`：alarm 处理器**正在执行**（此时定时器已清空，
     *   但绝不能回收 —— 否则会新建第二个实例操作同一份数据）。
     *
     * 两者皆为假时才说明实例真正 idle，可安全从内存 Map 移除（下次用时重建）。
     */
    __hasPendingAlarm(): boolean {
      return activeTimer !== undefined || running !== undefined
    },
  }
}
