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

const entryFile = path.resolve(process.env.FLR_ENTRY_FILE || path.join(process.cwd(), 'dist', 'server.mjs'))
const distDir = path.dirname(entryFile)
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
