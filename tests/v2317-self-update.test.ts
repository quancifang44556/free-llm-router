/**
 * v2.3.17 自带更新（Self-Update）单元测试：
 * 1. 纯函数：semver 比较、UTC+8 维护窗口（含跨午夜与随时）、SHA-256 摘要解析与正文兜底、配置清洗、单文件 bind mount 判定；
 * 2. Workers 无控制器降级（仅只读提示，拒绝配置/应用/回滚写入）；
 * 3. Node 引擎端到端（本地 HTTP mock GitHub API + 临时目录 + SQLite）：
 *    检查更新、配置持久化、SHA-256 不一致拦截、语法坏包拦截、在途请求 409 拦截与 force 放行、
 *    正常更新备份 DB/旧产物并触发重启回调、手动回滚与路径穿越拦截；
 * 4. `scripts/bootstrap-server.mjs` 看门狗自动回滚实测（连续 2 次崩溃后第 3 次自动还原备份）；
 * 5. `start-local.mjs` 本地版 `.staging-update` 早期应用替换与 `.env`/`data/router.db` 零改动校验。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'

import type { Env } from '../src/env.ts'
import { APP_VERSION } from '../src/version.ts'
import {
  applySelfUpdate,
  compareSemver,
  extractSha256FromReleaseBody,
  getSelfUpdateStatus,
  isWithinMaintenanceWindow,
  parseSha256Digest,
  resetSelfUpdateStateForTests,
  rollbackSelfUpdate,
  sanitizeSelfUpdateConfig,
  saveSelfUpdateConfig,
} from '../src/gateway/self-update.ts'
import {
  detectSingleFileBindMount,
  installNodeSelfUpdateRuntime,
} from '../src/server/self-update-node.ts'

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeTempDb(dir: string): DatabaseSync {
  const dbPath = path.join(dir, 'router.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS system_kv (
      prefix TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (prefix, key)
    );
  `)
  db.prepare('INSERT OR REPLACE INTO system_kv (prefix, key, value) VALUES (?, ?, ?)').run(
    'server',
    'marker',
    JSON.stringify('keep-me'),
  )
  return db
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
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

function buildMiniZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8')
    const body = deflateRawSync(f.data)
    const crc = crc32(f.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(f.data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    locals.push(local, nameBuf, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(f.data.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(0o100644 << 16, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }
  const cdSize = centrals.reduce((s, b) => s + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, eocd])
}

test('self-update 纯函数：semver、维护窗口、摘要解析、配置清洗与单文件挂载判定', () => {
  assert.equal(compareSemver('2.3.18', '2.3.17'), 1)
  assert.equal(compareSemver('v2.3.17', '2.3.17'), 0)
  assert.equal(compareSemver('2.3.16', '2.3.17'), -1)
  assert.equal(compareSemver('2.3.17', '2.3.17-beta.1'), 1)
  assert.equal(compareSemver('bad', '2.3.17'), null)

  // UTC+8 03:30 = UTC 19:30 (前一日)
  const cst0330 = Date.parse('2026-12-27T19:30:00Z')
  const cst0530 = Date.parse('2026-12-27T21:30:00Z')
  const cst2330 = Date.parse('2026-12-27T15:30:00Z')
  const cst0130 = Date.parse('2026-12-27T17:30:00Z')
  assert.equal(isWithinMaintenanceWindow(cst0330, 3, 5), true)
  assert.equal(isWithinMaintenanceWindow(cst0530, 3, 5), false)
  assert.equal(isWithinMaintenanceWindow(cst0530, -1, 5), true)
  assert.equal(isWithinMaintenanceWindow(cst2330, 23, 2), true)
  assert.equal(isWithinMaintenanceWindow(cst0130, 23, 2), true)
  assert.equal(isWithinMaintenanceWindow(cst0330, 23, 2), false)

  const sampleHash = 'a'.repeat(64)
  assert.equal(parseSha256Digest(`SHA256:${sampleHash.toUpperCase()}`), sampleHash)
  assert.equal(parseSha256Digest(sampleHash), sampleHash)
  assert.equal(parseSha256Digest('not-a-hash'), '')

  const body = `| \`server.mjs\` | \`123\` | \`${'B'.repeat(64)}\` |`
  assert.equal(extractSha256FromReleaseBody(body, 'server.mjs'), 'b'.repeat(64))

  const cfg = sanitizeSelfUpdateConfig({
    mode: 'auto',
    checkIntervalHours: 999,
    windowStartHour: -5,
    windowEndHour: 40,
    requireIdle: false,
  })
  assert.deepEqual(cfg, {
    mode: 'auto',
    checkIntervalHours: 168,
    windowStartHour: -1,
    windowEndHour: 23,
    requireIdle: false,
  })

  const mountinfo = [
    '100 90 8:1 /home/u/data /app/data rw,relatime - ext4 /dev/sda1 rw',
    '101 90 8:1 /home/u/dist/server.mjs /app/dist/server.mjs rw,relatime - ext4 /dev/sda1 rw',
  ].join('\n')
  assert.equal(detectSingleFileBindMount('/app/dist/server.mjs', mountinfo), true)
  assert.equal(detectSingleFileBindMount('/app/dist/other.mjs', mountinfo), false)
})

test('Workers 降级态：无控制器时返回 unsupported 且拒绝写入与回滚', async () => {
  resetSelfUpdateStateForTests()
  const st = getSelfUpdateStatus()
  assert.equal(st.supported, false)
  assert.equal(st.runtime, 'workers')
  assert.equal(st.canApply, false)

  const cfgRes = await saveSelfUpdateConfig({ mode: 'auto' })
  assert.equal(cfgRes.ok, false)
  assert.equal(cfgRes.status, 400)

  const applyRes = await applySelfUpdate({ force: true })
  assert.equal(applyRes.ok, false)
  assert.equal(applyRes.status, 400)

  const rbRes = await rollbackSelfUpdate({})
  assert.equal(rbRes.ok, false)
  assert.equal(rbRes.status, 400)
})

test('Node 自更新端到端：校验拦截、在途保护、原子替换、DB 备份与回滚', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-selfupd-'))
  const distDir = path.join(dir, 'dist')
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const entryFile = path.join(distDir, 'server.mjs')
  const oldCode = `export const VERSION = "${APP_VERSION}";\n`
  fs.writeFileSync(entryFile, oldCode, 'utf8')
  const db = makeTempDb(dataDir)

  const goodCode = Buffer.from('export const VERSION = "9.9.9";\n', 'utf8')
  const badSyntax = Buffer.from('export const BROKEN = (\n', 'utf8')
  let servedPayload = goodCode
  let servedDigest = `sha256:${sha256Hex(goodCode)}`

  const mock = await startMockServer((req, res) => {
    if (req.url === '/repos/NandaNg314/free-llm-router/releases/latest') {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          tag_name: 'v9.9.9',
          name: 'v9.9.9',
          published_at: '2026-12-27T12:00:00Z',
          html_url: 'https://github.com/NandaNg314/free-llm-router/releases/tag/v9.9.9',
          body: 'test release',
          assets: [
            {
              name: 'server.mjs',
              size: servedPayload.length,
              browser_download_url: `${mock.url}/download/server.mjs`,
              digest: servedDigest,
            },
          ],
        }),
      )
      return
    }
    if (req.url === '/download/server.mjs') {
      res.setHeader('content-length', String(servedPayload.length))
      res.end(servedPayload)
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  let activeReqs = 0
  const restartCodes: number[] = []
  const prevDbEnv = process.env.DATABASE_PATH
  process.env.DATABASE_PATH = path.join(dataDir, 'router.db')

  const rt = installNodeSelfUpdateRuntime({
    env: { SELF_UPDATE_ENABLED: '1' } as Env,
    db,
    localMode: false,
    getActiveRequests: () => activeReqs,
    onRequestRestart: (code) => restartCodes.push(code),
    entryFile,
    appDir: dir,
    dataDir,
    apiBaseUrl: mock.url,
    enableScheduler: false,
    inDockerOverride: false,
    mountInfoText: '',
  })

  try {
    // 1. 配置持久化
    const saveRes = await saveSelfUpdateConfig({ mode: 'auto', checkIntervalHours: 12, windowStartHour: 2, windowEndHour: 4 })
    assert.equal(saveRes.ok, true)
    assert.equal(saveRes.state.config.mode, 'auto')
    assert.equal(saveRes.state.config.checkIntervalHours, 12)

    // 2. SHA-256 不一致拦截
    servedDigest = `sha256:${'0'.repeat(64)}`
    let checkRes = await fetchCheck()
    assert.equal(checkRes.ok, true)
    assert.equal(checkRes.state.updateAvailable, true)
    const shaFail = await applySelfUpdate({ force: true })
    assert.equal(shaFail.ok, false)
    assert.match(shaFail.error ?? '', /SHA-256/)
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)

    // 3. 语法坏包拦截
    servedPayload = badSyntax
    servedDigest = `sha256:${sha256Hex(badSyntax)}`
    await fetchCheck()
    const synFail = await applySelfUpdate({ force: true })
    assert.equal(synFail.ok, false)
    assert.match(synFail.error ?? '', /语法检查/)
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)

    // 4. 在途请求 409 拦截
    servedPayload = goodCode
    servedDigest = `sha256:${sha256Hex(goodCode)}`
    await fetchCheck()
    activeReqs = 2
    const busyRes = await applySelfUpdate({ force: false })
    assert.equal(busyRes.ok, false)
    assert.equal(busyRes.status, 409)
    assert.equal(busyRes.code, 'busy_active_requests')

    // 5. 正常强制更新成功
    const okRes = await applySelfUpdate({ force: true })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.restarting, true)
    assert.equal(fs.readFileSync(entryFile, 'utf8'), goodCode.toString('utf8'))
    assert.equal(fs.existsSync(path.join(dataDir, 'router.db.bak-pre-update')), true)
    const stateJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'))
    assert.equal(stateJson.status, 'pending_verify')
    assert.equal(stateJson.toVersion, '9.9.9')
    assert.ok(fs.existsSync(path.join(distDir, stateJson.backupFile)))

    await new Promise((r) => setTimeout(r, 450))
    assert.deepEqual(restartCodes, [0])

    // 6. 非法回滚文件名拦截
    const badRb = await rollbackSelfUpdate({ backup: '../secret.mjs' })
    assert.equal(badRb.ok, false)
    assert.equal(badRb.status, 400)

    // 7. 正常回滚成功
    const rbOk = await rollbackSelfUpdate({ backup: stateJson.backupFile })
    assert.equal(rbOk.ok, true)
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)
  } finally {
    rt.dispose()
    db.close()
    await mock.close()
    if (prevDbEnv === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevDbEnv
    fs.rmSync(dir, { recursive: true, force: true })
  }

  async function fetchCheck() {
    const { checkSelfUpdate } = await import('../src/gateway/self-update.ts')
    return checkSelfUpdate()
  }
})

test('bootstrap-server.mjs 看门狗：连续 2 次启动崩溃后第 3 次自动回滚并跳过坏版本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-wd-'))
  const distDir = path.join(dir, 'dist')
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })

  const entryFile = path.join(distDir, 'server.mjs')
  const backupName = 'server.mjs.bak-2.3.16-1000'
  fs.writeFileSync(path.join(distDir, backupName), 'console.log("RECOVERED_OLD_VERSION");\n', 'utf8')
  fs.writeFileSync(entryFile, 'console.error("CRASH_NEW"); process.exit(1);\n', 'utf8')
  fs.writeFileSync(
    path.join(dataDir, 'update-state.json'),
    JSON.stringify({
      status: 'pending_verify',
      fromVersion: '2.3.16',
      toVersion: '2.3.17',
      backupFile: backupName,
      bootFailures: 0,
    }),
    'utf8',
  )

  const env = {
    ...process.env,
    FLR_ENTRY_FILE: entryFile,
    FLR_DATA_DIR: dataDir,
    FLR_VERIFY_MS: '10000',
  }
  const script = path.resolve('scripts/bootstrap-server.mjs')

  try {
    const r1 = spawnSync(process.execPath, [script], { env, encoding: 'utf8', windowsHide: true })
    assert.equal(r1.status, 1)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8')).bootFailures, 1)

    const r2 = spawnSync(process.execPath, [script], { env, encoding: 'utf8', windowsHide: true })
    assert.equal(r2.status, 1)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8')).bootFailures, 2)

    const r3 = spawnSync(process.execPath, [script], { env, encoding: 'utf8', windowsHide: true })
    assert.equal(r3.status, 0)
    assert.match(r3.stdout, /RECOVERED_OLD_VERSION/)
    const finalState = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'))
    assert.equal(finalState.status, 'rolled_back')
    assert.equal(finalState.skippedVersion, '2.3.17')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('start-local.mjs 暂存更新：加载前应用 .staging-update 且绝不触碰 .env 与 data/router.db', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-staged-'))
  const distDir = path.join(dir, 'dist')
  const dataDir = path.join(dir, 'data')
  const pkgDir = path.join(dataDir, '.staging-update', 'pkg')
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true })

  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=secret\n', 'utf8')
  fs.writeFileSync(path.join(dataDir, 'router.db'), 'sqlite-bytes', 'utf8')
  const envHashBefore = sha256Hex(fs.readFileSync(path.join(dir, '.env')))
  const dbHashBefore = sha256Hex(fs.readFileSync(path.join(dataDir, 'router.db')))

  fs.writeFileSync(path.join(distDir, 'server.mjs'), 'export const v = "1.0.0";\n', 'utf8')
  fs.writeFileSync(path.join(pkgDir, 'dist', 'server.mjs'), 'export const v = "2.0.0";\n', 'utf8')
  fs.writeFileSync(path.join(pkgDir, 'VERSION'), '2.0.0\n', 'utf8')
  fs.writeFileSync(
    path.join(dataDir, '.staging-update', 'manifest.json'),
    JSON.stringify({ fromVersion: '1.0.0', toVersion: '2.0.0', packageDir: 'pkg' }),
    'utf8',
  )

  try {
    const mod = await import('../start-local.mjs')
    const res = mod.applyStagedUpdateIfAny(dir)
    assert.equal(res.applied, true)
    assert.equal(fs.readFileSync(path.join(distDir, 'server.mjs'), 'utf8'), 'export const v = "2.0.0";\n')
    assert.equal(fs.readFileSync(path.join(dir, 'VERSION'), 'utf8'), '2.0.0\n')
    assert.equal(fs.existsSync(path.join(dataDir, '.staging-update')), false)
    assert.equal(sha256Hex(fs.readFileSync(path.join(dir, '.env'))), envHashBefore)
    assert.equal(sha256Hex(fs.readFileSync(path.join(dataDir, 'router.db'))), dbHashBefore)
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'))
    assert.equal(state.status, 'pending_verify')
    assert.equal(state.toVersion, '2.0.0')
  } finally {
    // 保留 unused helper 引用消除 tsc 警告
    void buildMiniZip
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
