/**
 * 自带更新（Self-Update）跨平台纯 Web Standard 桥接层。
 *
 * ## 设计原则
 * 1. 严禁引入任何 `node:*` / `Buffer` / `process.env`，保证 Cloudflare Workers 零负担兼容；
 * 2. Node.js / 本地版 / Docker 运行时在启动时通过 {@link registerSelfUpdateController} 注入具体实现；
 * 3. Cloudflare Workers 未注册控制器时，仅允许只读检查 GitHub 最新版本提示，拒绝一切写入/应用操作；
 * 4. 严禁前端传入任意下载 URL：仓库固定指向官方 `NandaNg314/free-llm-router`（或服务端 `SELF_UPDATE_REPO`）。
 */

import { APP_VERSION } from '../version.js'

export type SelfUpdateMode = 'off' | 'manual' | 'auto'

export type SelfUpdateRuntime = 'local' | 'linux' | 'docker' | 'workers' | 'readonly'

export type SelfUpdateStage =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'applying'
  | 'restarting'
  | 'rolled_back'
  | 'error'

export interface SelfUpdateConfig {
  /** 更新模式：关闭 / 手动更新 / 自动更新。 */
  mode: SelfUpdateMode
  /** 自动检查间隔（小时，1–168）。 */
  checkIntervalHours: number
  /** 自动更新维护窗口起始小时（UTC+8，-1 表示随时）。 */
  windowStartHour: number
  /** 自动更新维护窗口结束小时（UTC+8，0–23）。 */
  windowEndHour: number
  /** 自动更新是否要求无在途数据面请求（`/v1/*`、`/mcp`）。 */
  requireIdle: boolean
}

export interface SelfUpdateReleaseInfo {
  version: string
  tagName: string
  name: string
  publishedAt: string
  htmlUrl: string
  notes: string
  assetName: string
  assetSize: number
  downloadUrl: string
  sha256: string
  sigDownloadUrl?: string
}

export interface SelfUpdateBackupInfo {
  name: string
  version: string
  size: number
  mtimeMs: number
}

export interface SelfUpdateRollbackInfo {
  fromVersion: string
  toVersion: string
  at: number
  reason: string
}

export interface SelfUpdateStatus {
  supported: boolean
  runtime: SelfUpdateRuntime
  currentVersion: string
  repo: string
  canApply: boolean
  disabledByEnv: boolean
  readonlyReason: string
  stage: SelfUpdateStage
  progressPct: number
  config: SelfUpdateConfig
  lastCheckAt: number
  lastCheckError: string
  lastError: string
  updateAvailable: boolean
  skippedVersion: string
  activeRequests: number
  latest?: SelfUpdateReleaseInfo
  backups: SelfUpdateBackupInfo[]
  lastRollback?: SelfUpdateRollbackInfo
}

export interface SelfUpdateActionResult {
  ok: boolean
  status?: number
  code?: string
  error?: string
  activeRequests?: number
  restarting?: boolean
  state: SelfUpdateStatus
}

export interface SelfUpdateController {
  getStatus(): SelfUpdateStatus
  checkNow(): Promise<SelfUpdateActionResult>
  saveConfig(patch: Partial<SelfUpdateConfig>): Promise<SelfUpdateActionResult>
  applyUpdate(opts?: { force?: boolean }): Promise<SelfUpdateActionResult>
  rollbackUpdate(opts?: { backup?: string }): Promise<SelfUpdateActionResult>
}

export const DEFAULT_SELF_UPDATE_REPO = 'NandaNg314/free-llm-router'

export const DEFAULT_SELF_UPDATE_CONFIG: SelfUpdateConfig = {
  mode: 'manual',
  checkIntervalHours: 6,
  windowStartHour: 3,
  windowEndHour: 5,
  requireIdle: true,
}

const VALID_MODES = new Set<SelfUpdateMode>(['off', 'manual', 'auto'])
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const CST_OFFSET_MS = 8 * 60 * 60 * 1000

/** 校验并规范化 `owner/repo` 标识；非法时回退默认官方仓库。 */
export function normalizeUpdateRepo(raw?: string): string {
  const t = (raw ?? '').trim()
  return REPO_PATTERN.test(t) ? t : DEFAULT_SELF_UPDATE_REPO
}

/** 比较语义化版本号：`a > b` 返回 1，`a < b` 返回 -1，相等返回 0，不可解析返回 null。 */
export function compareSemver(a: string, b: string): number | null {
  const parse = (s: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(s ?? '').trim())
    if (!m) return null
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] ?? '',
    }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.pre === pb.pre) return 0
  if (pa.pre === '') return 1
  if (pb.pre === '') return -1
  return pa.pre > pb.pre ? 1 : -1
}

/** 判断指定时间戳（毫秒）是否处于 UTC+8 维护窗口内；`startHour < 0` 表示随时允许。 */
export function isWithinMaintenanceWindow(nowMs: number, startHour: number, endHour: number): boolean {
  if (!Number.isFinite(startHour) || startHour < 0) return true
  const s = Math.floor(startHour) % 24
  const e = ((Math.floor(Number.isFinite(endHour) ? endHour : 5) % 24) + 24) % 24
  if (s === e) return true
  const cstDate = new Date(nowMs + CST_OFFSET_MS)
  const h = cstDate.getUTCHours()
  if (s < e) {
    return h >= s && h < e
  }
  // 跨午夜区间，例如 23:00–02:00
  return h >= s || h < e
}

/** 钳制整数到闭区间。 */
function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === 'number' ? val : typeof val === 'string' && val.trim() !== '' ? Number(val) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** 清洗并合并更新配置补丁，防止非法枚举或越界时间参数落库。 */
export function sanitizeSelfUpdateConfig(
  patch: Partial<SelfUpdateConfig> | Record<string, unknown> | undefined,
  prev: SelfUpdateConfig = DEFAULT_SELF_UPDATE_CONFIG,
): SelfUpdateConfig {
  const base: SelfUpdateConfig = {
    mode: VALID_MODES.has(prev.mode) ? prev.mode : DEFAULT_SELF_UPDATE_CONFIG.mode,
    checkIntervalHours: clampInt(prev.checkIntervalHours, 1, 168, DEFAULT_SELF_UPDATE_CONFIG.checkIntervalHours),
    windowStartHour: clampInt(prev.windowStartHour, -1, 23, DEFAULT_SELF_UPDATE_CONFIG.windowStartHour),
    windowEndHour: clampInt(prev.windowEndHour, 0, 23, DEFAULT_SELF_UPDATE_CONFIG.windowEndHour),
    requireIdle: typeof prev.requireIdle === 'boolean' ? prev.requireIdle : DEFAULT_SELF_UPDATE_CONFIG.requireIdle,
  }
  if (!patch || typeof patch !== 'object') return base

  const p = patch as Record<string, unknown>
  const modeRaw = typeof p.mode === 'string' ? p.mode.trim().toLowerCase() : ''
  const mode: SelfUpdateMode = VALID_MODES.has(modeRaw as SelfUpdateMode) ? (modeRaw as SelfUpdateMode) : base.mode

  return {
    mode,
    checkIntervalHours: clampInt(p.checkIntervalHours, 1, 168, base.checkIntervalHours),
    windowStartHour: clampInt(p.windowStartHour, -1, 23, base.windowStartHour),
    windowEndHour: clampInt(p.windowEndHour, 0, 23, base.windowEndHour),
    requireIdle: typeof p.requireIdle === 'boolean' ? p.requireIdle : base.requireIdle,
  }
}

/** 解析 `sha256:<64hex>` 或纯 `<64hex>` 摘要，非法返回空串。 */
export function parseSha256Digest(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().toLowerCase()
  const cleaned = trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length).trim() : trimmed
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : ''
}

/** 从 Release 正文表格或段落中兜底提取目标资产的 SHA-256。 */
export function extractSha256FromReleaseBody(body: unknown, assetName: string): string {
  if (typeof body !== 'string' || !body || !assetName) return ''
  const target = assetName.toLowerCase()
  const lines = body.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (!line.toLowerCase().includes(target)) continue
    // 优先在同行匹配 64 位 hex，其次检查紧随的 1 行
    const m = /\b([0-9a-fA-F]{64})\b/.exec(line)
    if (m?.[1]) return m[1].toLowerCase()
    const nextLine = lines[i + 1] ?? ''
    const m2 = /\b([0-9a-fA-F]{64})\b/.exec(nextLine)
    if (m2?.[1]) return m2[1].toLowerCase()
  }
  return ''
}

/** 从 GitHub Release JSON 解析出目标资产信息（纯函数，Node 与 Workers 共用）。 */
export function parseGithubReleasePayload(
  payload: unknown,
  opts: { preferLocalZip: boolean; repo: string; currentVersion?: string },
): { release?: SelfUpdateReleaseInfo; updateAvailable: boolean; error?: string } {
  if (!payload || typeof payload !== 'object') {
    return { updateAvailable: false, error: 'GitHub Release 响应格式异常' }
  }
  const rel = payload as Record<string, unknown>
  const tagName = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : ''
  const version = tagName.replace(/^v/i, '').trim()
  if (!version || compareSemver(version, '0.0.0') === null) {
    return { updateAvailable: false, error: `无效的发布版本号：${tagName || '空'}` }
  }
  const assets = Array.isArray(rel.assets) ? (rel.assets as Array<Record<string, unknown>>) : []
  const bodyText = typeof rel.body === 'string' ? rel.body : ''

  const picked = opts.preferLocalZip
    ? assets.find((a) => typeof a?.name === 'string' && /^free-llm-router-local.*\.zip$/i.test(a.name))
    : assets.find((a) => typeof a?.name === 'string' && a.name === 'server.mjs')

  const assetName = picked && typeof picked.name === 'string' ? picked.name : ''
  const downloadUrl = picked && typeof picked.browser_download_url === 'string' ? picked.browser_download_url : ''
  const assetSize = picked && typeof picked.size === 'number' && Number.isFinite(picked.size) ? picked.size : 0
  const digest = picked ? parseSha256Digest(picked.digest) : ''
  const sha256 = digest || (assetName ? extractSha256FromReleaseBody(bodyText, assetName) : '')

  // 可选 Ed25519 签名资产（`<assetName>.sig`）
  const sigAsset = assetName
    ? assets.find((a) => typeof a?.name === 'string' && a.name === `${assetName}.sig`)
    : undefined
  const sigDownloadUrl =
    sigAsset && typeof sigAsset.browser_download_url === 'string' ? sigAsset.browser_download_url : undefined

  const current = opts.currentVersion ?? APP_VERSION
  const cmp = compareSemver(version, current)
  const updateAvailable = cmp !== null && cmp > 0

  return {
    updateAvailable,
    release: {
      version,
      tagName,
      name: typeof rel.name === 'string' && rel.name.trim() ? rel.name.trim() : tagName,
      publishedAt: typeof rel.published_at === 'string' ? rel.published_at : '',
      htmlUrl:
        typeof rel.html_url === 'string' && rel.html_url.startsWith('https://')
          ? rel.html_url
          : `https://github.com/${opts.repo}/releases/tag/${encodeURIComponent(tagName)}`,
      notes: bodyText.slice(0, 12_000),
      assetName,
      assetSize,
      downloadUrl,
      sha256,
      ...(sigDownloadUrl ? { sigDownloadUrl } : {}),
    },
  }
}

let activeController: SelfUpdateController | undefined

// Workers 无控制器时的轻量只读检查缓存
let workersLastCheckAt = 0
let workersLastCheckError = ''
let workersLatest: SelfUpdateReleaseInfo | undefined
let workersUpdateAvailable = false

const WORKERS_READONLY_REASON = 'Cloudflare Workers 环境不支持在线自更新，请通过 git pull + npm run deploy 更新'

function workersFallbackStatus(): SelfUpdateStatus {
  return {
    supported: false,
    runtime: 'workers',
    currentVersion: APP_VERSION,
    repo: DEFAULT_SELF_UPDATE_REPO,
    canApply: false,
    disabledByEnv: false,
    readonlyReason: WORKERS_READONLY_REASON,
    stage: workersLastCheckError ? 'error' : workersUpdateAvailable ? 'available' : 'idle',
    progressPct: 0,
    config: { ...DEFAULT_SELF_UPDATE_CONFIG, mode: 'manual' },
    lastCheckAt: workersLastCheckAt,
    lastCheckError: workersLastCheckError,
    lastError: '',
    updateAvailable: workersUpdateAvailable,
    skippedVersion: '',
    activeRequests: 0,
    ...(workersLatest ? { latest: workersLatest } : {}),
    backups: [],
  }
}

/** 由 Node.js 运行时注册具体控制器（传 `undefined` 可卸载）。 */
export function registerSelfUpdateController(ctrl?: SelfUpdateController): void {
  activeController = ctrl
}

/** 获取当前自更新状态。 */
export function getSelfUpdateStatus(): SelfUpdateStatus {
  if (activeController) return activeController.getStatus()
  return workersFallbackStatus()
}

/** 立即检查 GitHub 最新版本（Workers 环境下仅只读检查并缓存内存提示）。 */
export async function checkSelfUpdate(): Promise<SelfUpdateActionResult> {
  if (activeController) return activeController.checkNow()
  workersLastCheckAt = Date.now()
  try {
    const res = await fetch(`https://api.github.com/repos/${DEFAULT_SELF_UPDATE_REPO}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `free-llm-router/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      workersLastCheckError = `GitHub API HTTP ${res.status}`
      return { ok: false, status: 502, error: workersLastCheckError, state: workersFallbackStatus() }
    }
    const parsed = parseGithubReleasePayload(await res.json(), {
      preferLocalZip: false,
      repo: DEFAULT_SELF_UPDATE_REPO,
      currentVersion: APP_VERSION,
    })
    if (parsed.error) {
      workersLastCheckError = parsed.error
      return { ok: false, status: 502, error: parsed.error, state: workersFallbackStatus() }
    }
    workersLastCheckError = ''
    workersLatest = parsed.release
    workersUpdateAvailable = parsed.updateAvailable
    return { ok: true, state: workersFallbackStatus() }
  } catch (err) {
    workersLastCheckError = err instanceof Error ? err.message : String(err)
    return { ok: false, status: 502, error: workersLastCheckError, state: workersFallbackStatus() }
  }
}

/** 保存更新配置（仅 Node 运行时支持）。 */
export async function saveSelfUpdateConfig(patch: Partial<SelfUpdateConfig>): Promise<SelfUpdateActionResult> {
  if (!activeController) {
    return { ok: false, status: 400, code: 'unsupported_runtime', error: WORKERS_READONLY_REASON, state: workersFallbackStatus() }
  }
  return activeController.saveConfig(patch)
}

/** 触发在线更新应用（仅 Node 运行时支持）。 */
export async function applySelfUpdate(opts?: { force?: boolean }): Promise<SelfUpdateActionResult> {
  if (!activeController) {
    return { ok: false, status: 400, code: 'unsupported_runtime', error: WORKERS_READONLY_REASON, state: workersFallbackStatus() }
  }
  return activeController.applyUpdate(opts)
}

/** 触发历史备份回滚（仅 Node 运行时支持）。 */
export async function rollbackSelfUpdate(opts?: { backup?: string }): Promise<SelfUpdateActionResult> {
  if (!activeController) {
    return { ok: false, status: 400, code: 'unsupported_runtime', error: WORKERS_READONLY_REASON, state: workersFallbackStatus() }
  }
  return activeController.rollbackUpdate(opts)
}

/** 仅供单测重置模块状态。 */
export function resetSelfUpdateStateForTests(): void {
  activeController = undefined
  workersLastCheckAt = 0
  workersLastCheckError = ''
  workersLatest = undefined
  workersUpdateAvailable = false
}
