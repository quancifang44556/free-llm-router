/**
 * Node.js / 本地版 / Docker 自带更新（Self-Update）核心引擎。
 *
 * ## 核心安全护栏
 * 1. 更新源只允许官方 `owner/repo` Releases（严禁前端传任意下载 URL）；
 * 2. 强制校验 SHA-256 摘要（缺失摘要直接拒绝），可选 Ed25519 公钥强验签（`SELF_UPDATE_PUBKEY`）；
 * 3. 下载完成后执行 `node --check` 语法预检，损坏包绝不覆盖旧版；
 * 4. 覆盖前执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并原子备份 `data/router.db.bak-pre-update` 与旧 `dist/server.mjs.bak-*`；
 * 5. 单文件 bind mount 自动检测：Linux 内核禁止容器内 `rename()` 替换单文件挂载，自动降级为只读提示并指引改目录挂载；
 * 6. 本地版解压至 `data/.staging-update/`，通过退出码 `75` 交由启动器在加载 `server.mjs` 前原子替换（规避 Windows 文件锁）；
 * 7. 启动看门狗：新版连续崩溃 2 次自动回滚至备份并写入 `skippedVersion` 防止循环踩坑。
 */

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import type { DatabaseSync } from 'node:sqlite'
import { parseEnabled, type Env } from '../env.js'
import { APP_VERSION } from '../version.js'
import {
  DEFAULT_SELF_UPDATE_CONFIG,
  compareSemver,
  fetchLatestGithubReleaseViaWeb,
  formatGithubApiError,
  isWithinMaintenanceWindow,
  normalizeUpdateRepo,
  parseGithubReleasePayload,
  registerSelfUpdateController,
  sanitizeSelfUpdateConfig,
  type SelfUpdateActionResult,
  type SelfUpdateBackupInfo,
  type SelfUpdateConfig,
  type SelfUpdateReleaseInfo,
  type SelfUpdateRollbackInfo,
  type SelfUpdateRuntime,
  type SelfUpdateStage,
  type SelfUpdateStatus,
} from '../gateway/self-update.js'

const CONFIG_KV_PREFIX = 'server'
const CONFIG_KV_KEY = 'self_update_config'
const STATE_FILE_NAME = 'update-state.json'
const STAGING_DIR_NAME = '.staging-update'
const DB_BACKUP_NAME = 'router.db.bak-pre-update'
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
const VERIFY_STABLE_MS = 15_000
const SCHEDULER_TICK_MS = 10 * 60 * 1000
const SCHEDULER_FIRST_DELAY_MS = 60_000
const BACKUP_KEEP_COUNT = 3
const BACKUP_NAME_RE = /^server\.mjs\.bak-[A-Za-z0-9._-]+$/
const LOCAL_RESTART_EXIT_CODE = 75

interface PersistedUpdateState {
  status: 'pending_verify' | 'verified' | 'rolled_back'
  fromVersion: string
  toVersion: string
  backupFile?: string
  appliedAt?: number
  bootFailures?: number
  skippedVersion?: string
  lastRollback?: SelfUpdateRollbackInfo
}

export interface NodeSelfUpdateOptions {
  env: Env
  db: DatabaseSync
  localMode: boolean
  getActiveRequests: () => number
  onRequestRestart: (exitCode: number) => void
  /** 仅供测试覆写路径与依赖。 */
  entryFile?: string
  appDir?: string
  dataDir?: string
  apiBaseUrl?: string
  webBaseUrl?: string
  fetchImpl?: typeof fetch
  verifyDelayMs?: number
  schedulerFirstDelayMs?: number
  enableScheduler?: boolean
  mountInfoText?: string
  inDockerOverride?: boolean
  now?: () => number
}

export interface NodeSelfUpdateRuntime {
  label: string
  readonly isRestarting: boolean
  dispose(opts?: { cancelRestart?: boolean }): void
}

const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** 解压并安全校验 `.zip` Buffer（拦截 Zip-Slip、绝对路径、空字节与符号链接）。 */
function extractZipSafe(zipBuf: Buffer, destDir: string): void {
  if (zipBuf.length < 22) throw new Error('ZIP 文件过小或已损坏')
  const minEocd = Math.max(0, zipBuf.length - 22 - 65535)
  let eocdPos = -1
  for (let p = zipBuf.length - 22; p >= minEocd; p -= 1) {
    if (zipBuf.readUInt32LE(p) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(p + 20)
      if (p + 22 + commentLen === zipBuf.length) {
        eocdPos = p
        break
      }
      if (eocdPos === -1) eocdPos = p
    }
  }
  if (eocdPos < 0) throw new Error('ZIP 缺少 EOCD 目录尾签名')

  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10)
  const centralSize = zipBuf.readUInt32LE(eocdPos + 12)
  const centralOffset = zipBuf.readUInt32LE(eocdPos + 16)
  if (centralOffset + centralSize > eocdPos) throw new Error('ZIP Central Directory 越界')

  const root = path.resolve(destDir)
  fs.mkdirSync(root, { recursive: true })

  let pos = centralOffset
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > eocdPos || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`ZIP 第 ${i + 1} 项 Central Header 无效`)
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4)
    const method = zipBuf.readUInt16LE(pos + 10)
    const expectedCrc = zipBuf.readUInt32LE(pos + 16)
    const compSize = zipBuf.readUInt32LE(pos + 20)
    const uncompSize = zipBuf.readUInt32LE(pos + 24)
    const nameLen = zipBuf.readUInt16LE(pos + 28)
    const extraLen = zipBuf.readUInt16LE(pos + 30)
    const commentLen = zipBuf.readUInt16LE(pos + 32)
    const externalAttr = zipBuf.readUInt32LE(pos + 38)
    const localOffset = zipBuf.readUInt32LE(pos + 42)
    const nameEnd = pos + 46 + nameLen
    if (nameEnd + extraLen + commentLen > eocdPos) throw new Error('ZIP 文件名字段越界')
    const rawName = zipBuf.subarray(pos + 46, nameEnd).toString('utf8')
    pos = nameEnd + extraLen + commentLen

    if (rawName.includes('\0')) throw new Error('ZIP 条目含空字节')
    const normalized = rawName.replace(/\\/g, '/')
    if (
      normalized.startsWith('/') ||
      /^[A-Za-z]:/.test(normalized) ||
      normalized.split('/').some((seg) => seg === '..')
    ) {
      throw new Error(`拦截 Zip-Slip 路径穿越条目：${rawName}`)
    }
    const hostOs = versionMadeBy >>> 8
    const unixFileType = (externalAttr >>> 16) & 0o170000
    if (hostOs === 3 && unixFileType === 0o120000) {
      throw new Error(`拒绝解压 ZIP 内符号链接：${rawName}`)
    }

    const parts = normalized.split('/').filter((s) => s !== '' && s !== '.')
    if (parts.length === 0) continue
    const targetPath = path.resolve(root, ...parts)
    const rel = path.relative(root, targetPath)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`拦截越界解压路径：${rawName}`)
    }

    if (normalized.endsWith('/')) {
      fs.mkdirSync(targetPath, { recursive: true })
      continue
    }
    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP Local Header 无效：${normalized}`)
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26)
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > zipBuf.length) throw new Error(`ZIP 数据块截断：${normalized}`)
    if (uncompSize > MAX_DOWNLOAD_BYTES) throw new Error(`ZIP 单文件超出上限：${normalized}`)

    const slice = zipBuf.subarray(dataStart, dataEnd)
    const out = method === 0 ? Buffer.from(slice) : method === 8 ? inflateRawSync(slice) : null
    if (!out) throw new Error(`不支持的 ZIP 压缩算法：${normalized} (method=${method})`)
    if (out.length !== uncompSize) throw new Error(`ZIP 解压长度不匹配：${normalized}`)
    if (crc32(out) !== expectedCrc) throw new Error(`ZIP CRC32 校验失败：${normalized}`)

    fs.mkdirSync(path.dirname(targetPath), { recursive: true })
    fs.writeFileSync(targetPath, out)
  }
}

/** 剥离解压目录中的顶层 `free-llm-router-local` 嵌套层。 */
function unwrapStagedDir(dir: string): string | null {
  const root = path.resolve(dir)
  if (fs.existsSync(path.join(root, 'dist', 'server.mjs'))) return root
  const named = path.join(root, 'free-llm-router-local')
  if (fs.existsSync(path.join(named, 'dist', 'server.mjs'))) return named
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => path.join(root, d.name))
  const hits = dirs.filter((d) => fs.existsSync(path.join(d, 'dist', 'server.mjs')))
  return hits.length === 1 ? hits[0]! : null
}

/** 将 `/proc/self/mountinfo` 中挂载路径反转义（空格 `\040` 等）。 */
function unescapeMountField(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)))
}

/**
 * 解析 Linux `/proc/self/mountinfo`，判定目标入口文件本身是否为单文件 bind mount。
 * Linux 内核禁止对单文件挂载点执行 `rename()` 原子替换（触发 `EBUSY`）。
 */
export function detectSingleFileBindMount(entryFile: string, mountInfoText?: string): boolean {
  if (!entryFile) return false
  let text = mountInfoText
  if (text === undefined) {
    if (process.platform !== 'linux') return false
    try {
      text = fs.readFileSync('/proc/self/mountinfo', 'utf8')
    } catch {
      return false
    }
  }
  const target = path.posix.normalize(entryFile.replace(/\\/g, '/'))
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const fields = line.split(' ')
    if (fields.length < 5) continue
    const mountPoint = path.posix.normalize(unescapeMountField(fields[4]!))
    if (mountPoint === target) return true
  }
  return false
}

/** 检测当前进程是否运行在 Docker / 容器环境中。 */
export function isRunningInDocker(): boolean {
  if (process.platform !== 'linux') return false
  if (fs.existsSync('/.dockerenv')) return true
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8')
    return /docker|containerd|kubepods|podman/i.test(cgroup)
  } catch {
    return false
  }
}

/** 从备份文件名解析版本号（如 `server.mjs.bak-2.3.16-1798...`、`server.mjs.bak-v2.3.15` 或 `server.mjs.bak-v2315`）。 */
export function parseServerBackupVersion(name: string): string {
  const m1 = /^server\.mjs\.bak-(?:pre-)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:-\d+)+$/.exec(name)
  if (m1?.[1]) return m1[1]
  const m2 = /^server\.mjs\.bak-(?:pre-)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(name)
  if (m2?.[1]) return m2[1]
  const m3 = /^server\.mjs\.bak-(?:pre-)?v(\d)(\d)(\d{1,2})(?:-\d+)*$/.exec(name)
  if (m3?.[1]) return `${m3[1]}.${m3[2]}.${m3[3]}`
  return ''
}

/** 列出 `dist/` 目录中可用的 `server.mjs.bak-*` 备份（按修改时间倒序）。 */
export function listServerBackups(distDir: string): SelfUpdateBackupInfo[] {
  if (!distDir || !fs.existsSync(distDir)) return []
  try {
    return fs
      .readdirSync(distDir)
      .filter((n) => BACKUP_NAME_RE.test(n))
      .map((name) => {
        const full = path.join(distDir, name)
        try {
          const st = fs.statSync(full)
          if (!st.isFile() || st.size === 0) return null
          return {
            name,
            version: parseServerBackupVersion(name),
            size: st.size,
            mtimeMs: st.mtimeMs,
          } satisfies SelfUpdateBackupInfo
        } catch {
          return null
        }
      })
      .filter((x): x is SelfUpdateBackupInfo => x !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 10)
  } catch {
    return []
  }
}

/** 修剪自更新生成的带时间戳旧备份，保留最近 N 份（不误删手动命名的 `.bak-v2315`）。 */
function pruneSelfUpdateBackups(distDir: string, keepCount = BACKUP_KEEP_COUNT): void {
  if (!fs.existsSync(distDir)) return
  const autoBaks = fs
    .readdirSync(distDir)
    .filter((n) => /^server\.mjs\.bak-(?:\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-)?\d+$/.test(n))
    .map((name) => {
      const full = path.join(distDir, name)
      try {
        return { name, full, mtimeMs: fs.statSync(full).mtimeMs }
      } catch {
        return null
      }
    })
    .filter((x): x is { name: string; full: string; mtimeMs: number } => x !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)

  for (const old of autoBaks.slice(keepCount)) {
    try {
      fs.unlinkSync(old.full)
    } catch {
      // ignore
    }
  }
}

function validateNodeSyntax(filePath: string): { ok: true } | { ok: false; error: string } {
  let content: Buffer
  try {
    content = fs.readFileSync(filePath)
  } catch (err) {
    return { ok: false, error: `读取待校验文件失败：${err instanceof Error ? err.message : String(err)}` }
  }
  const res = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '--check'], {
    input: content,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  })
  if (res.error) return { ok: false, error: `语法检查进程失败：${res.error.message}` }
  if (res.status !== 0) {
    const tail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(0, 4).join(' ')
    return { ok: false, error: `新版程序未通过语法检查（code=${res.status}）：${tail}` }
  }
  return { ok: true }
}

function readPersistedState(statePath: string): PersistedUpdateState | undefined {
  if (!fs.existsSync(statePath)) return undefined
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as PersistedUpdateState
    if (raw && typeof raw === 'object' && typeof raw.status === 'string') return raw
  } catch {
    // ignore corrupt state
  }
  return undefined
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, filePath)
}

function parseEd25519PublicKey(raw?: string) {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return undefined
  try {
    if (trimmed.includes('BEGIN PUBLIC KEY')) {
      return createPublicKey(trimmed)
    }
    const der = Buffer.from(trimmed, 'base64')
    return createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    return undefined
  }
}

function buildDownloadUrl(officialUrl: string, mirrorBase?: string): string {
  const m = (mirrorBase ?? '').trim().replace(/\/+$/, '')
  if (!m) return officialUrl
  if (!m.startsWith('https://')) return officialUrl
  return `${m}/${officialUrl}`
}

function resolveDefaultEntryFile(): string {
  const argv1 = process.argv[1]?.trim()
  if (argv1 && argv1.endsWith('server.mjs') && fs.existsSync(argv1)) {
    return path.resolve(argv1)
  }
  const fromImport = fileURLToPath(import.meta.url)
  if (fromImport.endsWith('server.mjs') && fs.existsSync(fromImport)) {
    return path.resolve(fromImport)
  }
  return path.resolve(process.cwd(), 'dist', 'server.mjs')
}

/** 安装 Node.js 侧自带更新运行时与后台定时检查器。 */
export function installNodeSelfUpdateRuntime(opts: NodeSelfUpdateOptions): NodeSelfUpdateRuntime {
  const { env, db, localMode, getActiveRequests, onRequestRestart } = opts
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const nowFn = opts.now ?? Date.now
  const repo = normalizeUpdateRepo(env.SELF_UPDATE_REPO)
  const apiBase = (opts.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const mirrorBase = env.SELF_UPDATE_MIRROR?.trim() || ''
  const pubKeyRaw = env.SELF_UPDATE_PUBKEY?.trim() || ''
  const disabledByEnv = !parseEnabled(env.SELF_UPDATE_ENABLED, true)

  const entryFile = path.resolve(opts.entryFile ?? resolveDefaultEntryFile())
  const distDir = path.dirname(entryFile)
  const appDir = path.resolve(opts.appDir ?? path.dirname(distDir))
  const dbPath = path.resolve(process.env.DATABASE_PATH || path.join(appDir, 'data', 'router.db'))
  const dataDir = path.resolve(opts.dataDir ?? path.dirname(dbPath))
  const statePath = path.join(dataDir, STATE_FILE_NAME)
  const stagingDir = path.join(dataDir, STAGING_DIR_NAME)

  // 判断运行形态与可写性
  const inDocker = opts.inDockerOverride ?? isRunningInDocker()
  let runtime: SelfUpdateRuntime =
    localMode && fs.existsSync(path.join(appDir, 'start-local.mjs')) ? 'local' : inDocker ? 'docker' : 'linux'
  let canApply = true
  let readonlyReason = ''

  if (disabledByEnv) {
    canApply = false
    readonlyReason = '已通过环境变量 SELF_UPDATE_ENABLED=0 禁用在线更新'
  } else if (runtime !== 'local' && detectSingleFileBindMount(entryFile, opts.mountInfoText)) {
    runtime = 'readonly'
    canApply = false
    readonlyReason =
      '检测到单文件挂载 /app/dist/server.mjs（Linux 内核禁止容器内原子替换），请改为目录挂载 -v ./dist:/app/dist 并赋予 UID 1000 读写权限'
  } else {
    try {
      fs.mkdirSync(distDir, { recursive: true })
      const probe = path.join(distDir, `.flr-write-probe-${process.pid}`)
      fs.writeFileSync(probe, 'ok', 'utf8')
      fs.unlinkSync(probe)
    } catch (err) {
      runtime = 'readonly'
      canApply = false
      readonlyReason = `目录 ${distDir} 不可写（${err instanceof Error ? err.message : String(err)}），请赋予运行用户读写权限`
    }
  }

  // 从 SQLite 读取或初始化更新配置
  const loadConfig = (): SelfUpdateConfig => {
    try {
      const rows = db
        .prepare('SELECT value FROM system_kv WHERE prefix = ? AND key = ?')
        .all(CONFIG_KV_PREFIX, CONFIG_KV_KEY) as Array<{ value: string }>
      if (rows.length > 0 && rows[0]?.value) {
        return sanitizeSelfUpdateConfig(JSON.parse(rows[0].value), DEFAULT_SELF_UPDATE_CONFIG)
      }
    } catch {
      // fallback
    }
    return sanitizeSelfUpdateConfig(
      env.SELF_UPDATE_MODE ? { mode: env.SELF_UPDATE_MODE as SelfUpdateConfig['mode'] } : undefined,
      DEFAULT_SELF_UPDATE_CONFIG,
    )
  }

  const persistConfig = (cfg: SelfUpdateConfig): void => {
    db.prepare(
      `INSERT INTO system_kv (prefix, key, value) VALUES (?, ?, ?)
       ON CONFLICT(prefix, key) DO UPDATE SET value = excluded.value`,
    ).run(CONFIG_KV_PREFIX, CONFIG_KV_KEY, JSON.stringify(cfg))
  }

  let config: SelfUpdateConfig = loadConfig()
  let stage: SelfUpdateStage = 'idle'
  let progressPct = 0
  let lastCheckAt = 0
  let lastCheckError = ''
  let lastError = ''
  let latest: SelfUpdateReleaseInfo | undefined
  let lastReleaseEtag = ''
  let updateAvailable = false
  let busy = false
  let disposed = false

  // 读取启动前状态（回滚结果 / 待验证看门狗）
  const initialState = readPersistedState(statePath)
  let skippedVersion = initialState?.skippedVersion ?? ''
  let lastRollback: SelfUpdateRollbackInfo | undefined = initialState?.lastRollback
  if (initialState?.status === 'rolled_back') {
    stage = 'rolled_back'
  }

  let verifyTimer: NodeJS.Timeout | undefined
  if (initialState?.status === 'pending_verify') {
    const verifyDelayMs = Math.max(50, opts.verifyDelayMs ?? VERIFY_STABLE_MS)
    verifyTimer = setTimeout(() => {
      verifyTimer = undefined
      if (disposed) return
      try {
        const cur = readPersistedState(statePath)
        if (cur?.status === 'pending_verify') {
          writeJsonAtomic(statePath, {
            ...cur,
            status: 'verified',
            bootFailures: 0,
          } satisfies PersistedUpdateState)
          console.log(`✅ [SelfUpdate] 新版本 v${APP_VERSION} 稳定运行校验通过。`)
        }
      } catch (err) {
        console.warn('⚠️ [SelfUpdate] 写入验证完成状态失败:', err)
      }
    }, verifyDelayMs)
    verifyTimer.unref?.()
  }

  const buildStatus = (): SelfUpdateStatus => ({
    supported: true,
    runtime,
    currentVersion: APP_VERSION,
    repo,
    canApply,
    disabledByEnv,
    readonlyReason,
    stage,
    progressPct,
    config: { ...config },
    lastCheckAt,
    lastCheckError,
    lastError,
    updateAvailable,
    skippedVersion,
    activeRequests: getActiveRequests(),
    ...(latest ? { latest: { ...latest } } : {}),
    backups: listServerBackups(distDir),
    ...(lastRollback ? { lastRollback: { ...lastRollback } } : {}),
  })

  const checkNow = async (): Promise<SelfUpdateActionResult> => {
    if (busy || restartTimer) {
      return { ok: false, status: 409, code: 'update_busy', error: '更新任务正在进行中，请稍候', state: buildStatus() }
    }
    const prevStage = stage
    stage = 'checking'
    lastCheckAt = nowFn()
    lastCheckError = ''
    try {
      const reqHeaders: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `free-llm-router/${APP_VERSION}`,
      }
      if (lastReleaseEtag && latest) {
        reqHeaders['If-None-Match'] = lastReleaseEtag
      }
      const res = await fetchFn(`${apiBase}/repos/${repo}/releases/latest`, {
        headers: reqHeaders,
        signal: AbortSignal.timeout(15_000),
      })
      if (res.status === 304 && latest) {
        const cmp = compareSemver(latest.version, APP_VERSION)
        updateAvailable = cmp !== null && cmp > 0
        stage = updateAvailable ? 'available' : prevStage === 'rolled_back' ? 'rolled_back' : 'idle'
        return { ok: true, state: buildStatus() }
      }
      if (res.status === 403 || res.status === 429) {
        const apiErr = formatGithubApiError(res.status, res.headers)
        const allowWebFallback = opts.webBaseUrl !== undefined || opts.apiBaseUrl === undefined
        if (allowWebFallback) {
          try {
            const fb = await fetchLatestGithubReleaseViaWeb({
              repo,
              preferLocalZip: runtime === 'local',
              currentVersion: APP_VERSION,
              fetchImpl: fetchFn,
              webBaseUrl: opts.webBaseUrl,
            })
            if (fb.ok) {
              lastReleaseEtag = ''
              latest = fb.release
              updateAvailable = fb.updateAvailable
              stage = updateAvailable ? 'available' : prevStage === 'rolled_back' ? 'rolled_back' : 'idle'
              return { ok: true, state: buildStatus() }
            }
            lastCheckError = `${apiErr}；${fb.error}`
          } catch (fbErr) {
            lastCheckError = `${apiErr}；网页回退异常：${fbErr instanceof Error ? fbErr.message : String(fbErr)}`
          }
        } else {
          lastCheckError = apiErr
        }
        stage = prevStage === 'rolled_back' ? 'rolled_back' : 'error'
        return { ok: false, status: 502, error: lastCheckError, state: buildStatus() }
      }
      if (!res.ok) {
        lastCheckError = formatGithubApiError(res.status, res.headers)
        stage = prevStage === 'rolled_back' ? 'rolled_back' : 'error'
        return { ok: false, status: 502, error: lastCheckError, state: buildStatus() }
      }
      const parsed = parseGithubReleasePayload(await res.json(), {
        preferLocalZip: runtime === 'local',
        repo,
        currentVersion: APP_VERSION,
      })
      if (parsed.error) {
        lastCheckError = parsed.error
        stage = prevStage === 'rolled_back' ? 'rolled_back' : 'error'
        return { ok: false, status: 502, error: parsed.error, state: buildStatus() }
      }
      lastReleaseEtag = res.headers.get('etag')?.trim() ?? ''
      latest = parsed.release
      updateAvailable = parsed.updateAvailable
      stage = updateAvailable ? 'available' : prevStage === 'rolled_back' ? 'rolled_back' : 'idle'
      return { ok: true, state: buildStatus() }
    } catch (err) {
      lastCheckError = err instanceof Error ? err.message : String(err)
      stage = prevStage === 'rolled_back' ? 'rolled_back' : 'error'
      return { ok: false, status: 502, error: lastCheckError, state: buildStatus() }
    }
  }

  const downloadToBuffer = async (url: string, expectedSize: number): Promise<Buffer> => {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': `free-llm-router/${APP_VERSION}` },
      signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
    const contentLen = Number(res.headers.get('content-length') ?? 0)
    const total = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : expectedSize
    if (total > MAX_DOWNLOAD_BYTES) throw new Error(`下载文件过大（${total} B > ${MAX_DOWNLOAD_BYTES} B）`)
    if (!res.body) {
      const ab = await res.arrayBuffer()
      if (ab.byteLength > MAX_DOWNLOAD_BYTES) throw new Error('下载文件超出大小上限')
      progressPct = 100
      return Buffer.from(ab)
    }

    const reader = res.body.getReader()
    const chunks: Buffer[] = []
    let received = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      received += value.byteLength
      if (received > MAX_DOWNLOAD_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error('下载流超出大小上限（64 MiB）')
      }
      chunks.push(Buffer.from(value))
      if (total > 0) {
        progressPct = Math.min(99, Math.round((received / total) * 100))
      }
    }
    progressPct = 100
    return Buffer.concat(chunks, received)
  }

  const backupDatabase = (): void => {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // ignore if read-only or in-memory
    }
    if (!fs.existsSync(dbPath)) return
    fs.mkdirSync(dataDir, { recursive: true })
    const dst = path.join(dataDir, DB_BACKUP_NAME)
    const tmp = `${dst}.${process.pid}.tmp`
    fs.copyFileSync(dbPath, tmp)
    fs.renameSync(tmp, dst)
  }

  let restartTimer: NodeJS.Timeout | undefined
  let restartTriggered = false
  const scheduleRestart = (exitCode: number): void => {
    restartTriggered = true
    restartTimer = setTimeout(() => {
      // 释放 timer 引用避免后续测试/边界检查误判，同时 restartTriggered 保持 true 维持 isRestarting=true 直到进程退出
      restartTimer = undefined
      const effectiveCode = exitCode === 0 && process.env.FLR_RESTART_ON_EXIT === '1' ? LOCAL_RESTART_EXIT_CODE : exitCode
      onRequestRestart(effectiveCode)
    }, 350)
  }

  const activeRequestsConflict = (activeRequests: number): SelfUpdateActionResult => ({
    ok: false,
    status: 409,
    code: 'busy_active_requests',
    activeRequests,
    error: `当前有 ${activeRequests} 个进行中的请求，请等待完成或确认强制重启`,
    state: buildStatus(),
  })

  const applyUpdate = async (applyOpts?: { force?: boolean }): Promise<SelfUpdateActionResult> => {
    const force = Boolean(applyOpts?.force)
    if (!canApply) {
      return { ok: false, status: 400, code: 'readonly_runtime', error: readonlyReason || '当前环境不支持自动写入更新', state: buildStatus() }
    }
    if (busy || restartTimer) {
      return { ok: false, status: 409, code: 'update_busy', error: '更新任务正在进行中，请稍候', state: buildStatus() }
    }
    if (!latest || !updateAvailable || (compareSemver(latest.version, APP_VERSION) ?? 0) <= 0) {
      return { ok: false, status: 400, code: 'no_update', error: '当前已是最新版本，请先检查更新', state: buildStatus() }
    }
    if (!latest.downloadUrl || !latest.assetName) {
      return { ok: false, status: 400, code: 'missing_asset', error: '该 Release 缺少适配当前运行形态的安装包资产', state: buildStatus() }
    }
    if (!/^[0-9a-f]{64}$/.test(latest.sha256)) {
      return { ok: false, status: 400, code: 'missing_digest', error: '目标 Release 缺少 SHA-256 校验摘要，出于安全原因已拒绝更新', state: buildStatus() }
    }

    const activeReqs = getActiveRequests()
    if (!force && activeReqs > 0) return activeRequestsConflict(activeReqs)

    const previous = { stage, progressPct, lastError }
    busy = true
    lastError = ''
    progressPct = 0
    stage = 'downloading'
    let tmpArtifact = ''
    try {
      const downloadUrl = buildDownloadUrl(latest.downloadUrl, mirrorBase)
      const blob = await downloadToBuffer(downloadUrl, latest.assetSize)

      stage = 'verifying'
      const actualSha = createHash('sha256').update(blob).digest('hex')
      if (actualSha !== latest.sha256) {
        throw new Error(`SHA-256 校验失败（期望 ${latest.sha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`)
      }

      if (pubKeyRaw) {
        const pubKey = parseEd25519PublicKey(pubKeyRaw)
        if (!pubKey) throw new Error('SELF_UPDATE_PUBKEY 配置非法，无法解析 Ed25519 公钥')
        if (!latest.sigDownloadUrl) throw new Error('已启用强验签（SELF_UPDATE_PUBKEY），但 Release 缺少对应 .sig 签名文件')
        const sigUrl = buildDownloadUrl(latest.sigDownloadUrl, mirrorBase)
        const sigRes = await fetchFn(sigUrl, {
          headers: { 'User-Agent': `free-llm-router/${APP_VERSION}` },
          signal: AbortSignal.timeout(30_000),
        })
        if (!sigRes.ok) throw new Error(`下载签名文件失败：HTTP ${sigRes.status}`)
        const sigRaw = Buffer.from(await sigRes.arrayBuffer())
        const sigBuf = sigRaw.length === 64 ? sigRaw : Buffer.from(sigRaw.toString('utf8').trim(), 'base64')
        const ok = cryptoVerify(null, blob, pubKey, sigBuf)
        if (!ok) throw new Error('Ed25519 数字签名校验失败，已拒绝写入')
      }

      // 下载和验签会让出事件循环。最后一次 await 后先复查，再同步备份、写入和安排重启。
      const activeAfterDownload = getActiveRequests()
      if (!force && activeAfterDownload > 0) {
        stage = previous.stage
        progressPct = previous.progressPct
        lastError = previous.lastError
        return activeRequestsConflict(activeAfterDownload)
      }
      stage = 'applying'
      backupDatabase()

      if (runtime === 'local') {
        fs.rmSync(stagingDir, { recursive: true, force: true })
        const rawExtract = path.join(stagingDir, '_extract')
        extractZipSafe(blob, rawExtract)
        const pkgDir = unwrapStagedDir(rawExtract)
        if (!pkgDir) throw new Error('更新压缩包结构异常：未找到 dist/server.mjs')
        const stagedServer = path.join(pkgDir, 'dist', 'server.mjs')
        const syntax = validateNodeSyntax(stagedServer)
        if (!syntax.ok) throw new Error(syntax.error)

        // 将解包内容提升至 stagingDir 根部（便于 start-local.mjs 统一应用）
        const finalStage = path.join(stagingDir, 'pkg')
        fs.renameSync(pkgDir, finalStage)
        fs.rmSync(rawExtract, { recursive: true, force: true })
        writeJsonAtomic(path.join(stagingDir, 'manifest.json'), {
          fromVersion: APP_VERSION,
          toVersion: latest.version,
          stagedAt: nowFn(),
          packageDir: 'pkg',
        })
        stage = 'restarting'
        console.log(`🔄 [SelfUpdate] 本地版 v${latest.version} 已校验并暂存，准备重启应用...`)
        scheduleRestart(LOCAL_RESTART_EXIT_CODE)
        return { ok: true, restarting: true, state: buildStatus() }
      }

      // Linux / Docker 单文件原子替换
      tmpArtifact = path.join(distDir, `.server.mjs.update-${process.pid}-${nowFn()}.tmp`)
      fs.writeFileSync(tmpArtifact, blob, { mode: 0o644 })
      const syntax = validateNodeSyntax(tmpArtifact)
      if (!syntax.ok) throw new Error(syntax.error)

      const backupFile = `server.mjs.bak-${APP_VERSION}-${nowFn()}`
      if (fs.existsSync(entryFile)) {
        fs.copyFileSync(entryFile, path.join(distDir, backupFile))
        pruneSelfUpdateBackups(distDir, BACKUP_KEEP_COUNT)
      }

      writeJsonAtomic(statePath, {
        status: 'pending_verify',
        fromVersion: APP_VERSION,
        toVersion: latest.version,
        backupFile,
        appliedAt: nowFn(),
        bootFailures: 0,
      } satisfies PersistedUpdateState)

      fs.renameSync(tmpArtifact, entryFile)
      tmpArtifact = ''
      stage = 'restarting'
      console.log(`🔄 [SelfUpdate] v${APP_VERSION} → v${latest.version} 替换完成（备份 ${backupFile}），准备重启...`)
      scheduleRestart(0)
      return { ok: true, restarting: true, state: buildStatus() }
    } catch (err) {
      if (tmpArtifact) {
        try {
          fs.unlinkSync(tmpArtifact)
        } catch {
          // ignore
        }
      }
      if (runtime === 'local') {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true })
        } catch {
          // ignore
        }
      }
      lastError = err instanceof Error ? err.message : String(err)
      stage = 'error'
      return { ok: false, status: 500, code: 'apply_failed', error: lastError, state: buildStatus() }
    } finally {
      busy = false
    }
  }

  const rollbackUpdate = async (rbOpts?: { backup?: string }): Promise<SelfUpdateActionResult> => {
    if (!canApply) {
      return { ok: false, status: 400, code: 'readonly_runtime', error: readonlyReason || '当前环境不支持回滚', state: buildStatus() }
    }
    if (busy || restartTimer) {
      return { ok: false, status: 409, code: 'update_busy', error: '更新任务正在进行中，请稍候', state: buildStatus() }
    }
    const backups = listServerBackups(distDir)
    const reqName = rbOpts?.backup?.trim() ?? ''
    let target: SelfUpdateBackupInfo | undefined
    if (reqName) {
      if (!BACKUP_NAME_RE.test(reqName) || reqName.includes('..') || reqName.includes('/') || reqName.includes('\\')) {
        return { ok: false, status: 400, code: 'invalid_backup', error: '备份文件名非法', state: buildStatus() }
      }
      target = backups.find((b) => b.name === reqName)
      if (!target) {
        return { ok: false, status: 404, code: 'backup_not_found', error: `找不到备份文件：${reqName}`, state: buildStatus() }
      }
    } else {
      target = backups[0]
      if (!target) {
        return { ok: false, status: 404, code: 'backup_not_found', error: '没有可用的历史备份', state: buildStatus() }
      }
    }

    busy = true
    try {
      const backupPath = path.join(distDir, target.name)
      const syntax = validateNodeSyntax(backupPath)
      if (!syntax.ok) {
        return { ok: false, status: 400, code: 'invalid_backup_syntax', error: `备份文件校验失败：${syntax.error}`, state: buildStatus() }
      }
      const tmp = path.join(distDir, `.rollback-${process.pid}-${nowFn()}.tmp`)
      fs.copyFileSync(backupPath, tmp)
      fs.renameSync(tmp, entryFile)
      const rbInfo: SelfUpdateRollbackInfo = {
        fromVersion: APP_VERSION,
        toVersion: target.version || target.name,
        at: nowFn(),
        reason: `已手动回滚至备份 ${target.name}`,
      }
      const skipAfterRollback = target.version === APP_VERSION ? skippedVersion : APP_VERSION
      writeJsonAtomic(statePath, {
        status: 'rolled_back',
        fromVersion: APP_VERSION,
        toVersion: rbInfo.toVersion,
        backupFile: target.name,
        skippedVersion: skipAfterRollback,
        lastRollback: rbInfo,
      } satisfies PersistedUpdateState)
      skippedVersion = skipAfterRollback
      lastRollback = rbInfo
      stage = 'restarting'
      console.log(`↩️ [SelfUpdate] ${rbInfo.reason}，准备重启...`)
      scheduleRestart(runtime === 'local' ? LOCAL_RESTART_EXIT_CODE : 0)
      return { ok: true, restarting: true, state: buildStatus() }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      stage = 'error'
      return { ok: false, status: 500, code: 'rollback_failed', error: lastError, state: buildStatus() }
    } finally {
      busy = false
    }
  }

  const saveConfig = async (patch: Partial<SelfUpdateConfig>): Promise<SelfUpdateActionResult> => {
    if (disabledByEnv) {
      return { ok: false, status: 400, code: 'disabled_by_env', error: readonlyReason, state: buildStatus() }
    }
    config = sanitizeSelfUpdateConfig(patch, config)
    try {
      persistConfig(config)
    } catch (err) {
      return { ok: false, status: 500, error: `保存更新配置失败：${err instanceof Error ? err.message : String(err)}`, state: buildStatus() }
    }
    return { ok: true, state: buildStatus() }
  }

  registerSelfUpdateController({
    getStatus: buildStatus,
    checkNow,
    saveConfig,
    applyUpdate,
    rollbackUpdate,
  })

  // 后台定时检查与自动更新调度器
  let firstCheckTimer: NodeJS.Timeout | undefined
  let schedulerTimer: NodeJS.Timeout | undefined

  const runSchedulerTick = async () => {
    if (disposed || busy || disabledByEnv || config.mode === 'off') return
    const now = nowFn()
    const intervalMs = config.checkIntervalHours * 60 * 60 * 1000
    if (lastCheckAt === 0 || now - lastCheckAt >= intervalMs) {
      await checkNow()
    }
    if (disposed || busy || config.mode !== 'auto' || !canApply || !updateAvailable || !latest) return
    if (latest.version === skippedVersion) return
    if (!isWithinMaintenanceWindow(nowFn(), config.windowStartHour, config.windowEndHour)) return
    // 仅自动调度读取空闲偏好。手动更新始终由用户在 409 提示中明确确认强制重启。
    await applyUpdate({ force: !config.requireIdle })
  }

  if (opts.enableScheduler !== false && !disabledByEnv) {
    const firstDelayMs = Math.max(10, opts.schedulerFirstDelayMs ?? SCHEDULER_FIRST_DELAY_MS)
    firstCheckTimer = setTimeout(() => {
      firstCheckTimer = undefined
      void runSchedulerTick().catch((err) => console.warn('[SelfUpdate] 首检异常:', err))
    }, firstDelayMs)
    firstCheckTimer.unref?.()

    schedulerTimer = setInterval(() => {
      void runSchedulerTick().catch((err) => console.warn('[SelfUpdate] 定时检查异常:', err))
    }, SCHEDULER_TICK_MS)
    schedulerTimer.unref?.()
  }

  const runtimeLabel =
    runtime === 'linux' && process.platform === 'win32'
      ? 'windows'
      : runtime === 'linux' && process.platform === 'darwin'
        ? 'macos'
        : runtime
  const label = disabledByEnv
    ? '已禁用'
    : !canApply
      ? `仅提示 (${runtimeLabel})`
      : `${config.mode === 'auto' ? '自动' : config.mode === 'manual' ? '手动' : '关闭'} (${runtimeLabel})`

  return {
    label,
    get isRestarting() {
      return restartTriggered || restartTimer !== undefined
    },
    dispose(disposeOpts?: { cancelRestart?: boolean }) {
      disposed = true
      if (disposeOpts?.cancelRestart !== false && restartTimer) {
        clearTimeout(restartTimer)
        restartTimer = undefined
        restartTriggered = false
      }
      if (verifyTimer) {
        clearTimeout(verifyTimer)
        verifyTimer = undefined
      }
      if (firstCheckTimer) {
        clearTimeout(firstCheckTimer)
        firstCheckTimer = undefined
      }
      if (schedulerTimer) {
        clearInterval(schedulerTimer)
        schedulerTimer = undefined
      }
      registerSelfUpdateController(undefined)
    },
  }
}
