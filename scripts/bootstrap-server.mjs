#!/usr/bin/env node
/**
 * free-llm-router 极简启动看门狗（Docker / Linux 专用，零外部依赖）。
 *
 * ## 职责
 * 1. 启动前检查 `data/update-state.json`：
 *    若 `status === 'pending_verify'` 且连续崩溃次数 `bootFailures >= 2`，
 *    且对应 `dist/<backupFile>` 存在并通过 `node --check` 校验，则自动还原旧版并写入 `skippedVersion`；
 * 2. 拉起 `dist/server.mjs` 并透传 SIGINT / SIGTERM；
 * 3. 若子进程在稳定阈值（默认 15s）内非 0 退出且仍处于 `pending_verify`，
 *    递增 `bootFailures` 落盘后再退出（由 Docker `--restart unless-stopped` 或 systemd 自动重启触发回滚）。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const entryFile = path.resolve(process.env.FLR_ENTRY_FILE || path.join(process.cwd(), 'dist', 'server.mjs'))
const distDir = path.dirname(entryFile)

// 当入口不存在或为 0 字节空文件（上传中断残留）时，尝试从镜像内置 bundled-dist 补齐
const entryMissingOrEmpty = () => {
  try {
    return !fs.existsSync(entryFile) || fs.statSync(entryFile).size === 0
  } catch {
    return true
  }
}

if (entryMissingOrEmpty()) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const bundledCandidates = [
    path.join(scriptDir, 'bundled-dist', 'server.mjs'),
    '/app/bundled-dist/server.mjs',
  ]
  for (const bundled of bundledCandidates) {
    if (!fs.existsSync(bundled)) continue
    const tmp = path.join(distDir, `.seed-${process.pid}-${Date.now()}.tmp`)
    try {
      fs.mkdirSync(distDir, { recursive: true })
      fs.copyFileSync(bundled, tmp)
      fs.chmodSync(tmp, 0o644)
      fs.renameSync(tmp, entryFile)
      console.log(`[watchdog] 入口文件缺失或为空，已从内置产物补齐 ${entryFile}`)
      break
    } catch (err) {
      try { fs.unlinkSync(tmp) } catch {}
      console.error(`[watchdog] 从内置产物补齐入口失败（${bundled}）：${err?.message || String(err)}`)
    }
  }
}

// 环境/权限导致入口仍不可用时直接退出，绝不计入新版本启动崩溃（bootFailures）
if (entryMissingOrEmpty()) {
  console.error(`[watchdog] 致命错误：入口文件不存在或不可读（${entryFile}），未启动子进程（不计入更新回滚计数）。`)
  process.exit(1)
}
const dbPath = path.resolve(process.env.DATABASE_PATH || path.join(process.cwd(), 'data', 'router.db'))
const dataDir = path.resolve(process.env.FLR_DATA_DIR || path.dirname(dbPath))
const statePath = path.join(dataDir, 'update-state.json')
const verifyMs = Math.max(50, Number(process.env.FLR_VERIFY_MS || 15_000))
const maxFailures = 2
const BACKUP_NAME_RE = /^server\.mjs\.bak-[A-Za-z0-9._-]+$/

function readState() {
  if (!fs.existsSync(statePath)) return null
  try {
    const obj = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return obj && typeof obj === 'object' ? obj : null
  } catch {
    return null
  }
}

function writeState(data) {
  fs.mkdirSync(dataDir, { recursive: true })
  const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, statePath)
}

function syntaxOk(file) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '--check'], {
    input: fs.readFileSync(file),
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 20_000,
    windowsHide: true,
  })
  return r.status === 0
}

function maybeRollbackBeforeBoot() {
  const state = readState()
  if (!state || state.status !== 'pending_verify') return
  const failures = Number(state.bootFailures || 0)
  if (failures < maxFailures) return
  const backupName = typeof state.backupFile === 'string' ? state.backupFile : ''
  if (!backupName || !BACKUP_NAME_RE.test(backupName)) return
  const backupPath = path.join(distDir, backupName)
  if (!fs.existsSync(backupPath) || !syntaxOk(backupPath)) {
    console.error(`[watchdog] 待回滚备份不可用：${backupName}`)
    return
  }
  const tmp = path.join(distDir, `.rollback-watchdog-${process.pid}.tmp`)
  fs.copyFileSync(backupPath, tmp)
  fs.renameSync(tmp, entryFile)
  const reason = `新版本 v${state.toVersion || '未知'} 连续 ${failures} 次启动失败，看门狗已自动回滚至 ${backupName}`
  writeState({
    status: 'rolled_back',
    fromVersion: String(state.toVersion || ''),
    toVersion: String(state.fromVersion || ''),
    backupFile: backupName,
    skippedVersion: String(state.toVersion || ''),
    lastRollback: {
      fromVersion: String(state.toVersion || ''),
      toVersion: String(state.fromVersion || ''),
      at: Date.now(),
      reason,
    },
  })
  console.error(`[watchdog] ${reason}`)
}

maybeRollbackBeforeBoot()

const startedAt = Date.now()
let shuttingDown = false
const child = spawn(process.execPath, [entryFile, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
})

const forward = (sig) => {
  shuttingDown = true
  try {
    child.kill(sig)
  } catch {
    // ignore
  }
}
process.on('SIGINT', () => forward('SIGINT'))
process.on('SIGTERM', () => forward('SIGTERM'))

child.on('exit', (code, signal) => {
  const exitCode = typeof code === 'number' ? code : signal ? 1 : 0
  const elapsed = Date.now() - startedAt
  // 退出码 75（主动更新重启）：若在 15s 验证期内仍处于 pending_verify，仍计入启动异常计数防绕过回滚
  if (exitCode === 75 && !shuttingDown) {
    const state = readState()
    const justApplied = state && typeof state.appliedAt === 'number' && (Date.now() - state.appliedAt) < 10_000
    if (state && state.status === 'pending_verify' && elapsed < verifyMs && !justApplied) {
      const nextFailures = Number(state.bootFailures || 0) + 1
      writeState({ ...state, bootFailures: nextFailures })
      console.error(`[watchdog] 验证期内异常退出码 75（${elapsed}ms），失败计数 ${nextFailures}/${maxFailures}`)
    }
    process.exit(75)
    return
  }
  if (!shuttingDown && exitCode !== 0 && elapsed < verifyMs) {
    const state = readState()
    if (state && state.status === 'pending_verify') {
      const nextFailures = Number(state.bootFailures || 0) + 1
      writeState({ ...state, bootFailures: nextFailures })
      console.error(`[watchdog] 新版本启动后 ${elapsed}ms 异常退出（code=${exitCode}），失败计数 ${nextFailures}/${maxFailures}`)
    }
  }
  process.exit(exitCode)
})
