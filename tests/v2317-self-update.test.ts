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
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import type { Env } from '../src/env.ts'
import { isDataPlaneAuthPath } from '../src/gateway/authz.ts'
import { APP_VERSION } from '../src/version.ts'
import {
  applySelfUpdate,
  checkSelfUpdate,
  compareSemver,
  extractSha256FromReleaseBody,
  formatGithubApiError,
  getSelfUpdateStatus,
  isWithinMaintenanceWindow,
  parseGithubExpandedAssetsHtml,
  parseSha256Digest,
  resetSelfUpdateStateForTests,
  rollbackSelfUpdate,
  sanitizeSelfUpdateConfig,
  saveSelfUpdateConfig,
} from '../src/gateway/self-update.ts'
import {
  detectSingleFileBindMount,
  installNodeSelfUpdateRuntime,
  parseServerBackupVersion,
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
    const checkRes = await checkSelfUpdate()
    assert.equal(checkRes.ok, true)
    assert.equal(checkRes.state.updateAvailable, true)
    const shaFail = await applySelfUpdate({ force: true })
    assert.equal(shaFail.ok, false)
    assert.match(shaFail.error ?? '', /SHA-256/)
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)

    // 3. 语法坏包拦截
    servedPayload = badSyntax
    servedDigest = `sha256:${sha256Hex(badSyntax)}`
    await checkSelfUpdate()
    const synFail = await applySelfUpdate({ force: true })
    assert.equal(synFail.ok, false)
    assert.match(synFail.error ?? '', /语法检查/)
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)

    // 4. 在途请求 409 拦截
    servedPayload = goodCode
    servedDigest = `sha256:${sha256Hex(goodCode)}`
    await checkSelfUpdate()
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
    assert.equal(rbOk.state.skippedVersion, '', '同版本还原不应将当前版本加入跳过列表')
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)
  } finally {
    rt.dispose()
    db.close()
    await mock.close()
    if (prevDbEnv === undefined) delete process.env.DATABASE_PATH
    else process.env.DATABASE_PATH = prevDbEnv
    fs.rmSync(dir, { recursive: true, force: true })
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
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('parseServerBackupVersion 与数据面路径：不误把纯时间戳解析为版本号，且覆盖 /messages 别名', () => {
  assert.equal(parseServerBackupVersion('server.mjs.bak-2.3.16-1798384235494'), '2.3.16')
  assert.equal(parseServerBackupVersion('server.mjs.bak-2.3.16-beta.1-1798384235494'), '2.3.16-beta.1')
  assert.equal(parseServerBackupVersion('server.mjs.bak-v2.3.15'), '2.3.15')
  assert.equal(parseServerBackupVersion('server.mjs.bak-v2315'), '2.3.15')
  // 纯毫秒时间戳与日期时间戳不得误拆成 v17983842354.9.4
  assert.equal(parseServerBackupVersion('server.mjs.bak-1798384235494'), '')
  assert.equal(parseServerBackupVersion('server.mjs.bak-20261227-231000'), '')
  assert.equal(parseServerBackupVersion('server.mjs.bak-old-1798384235494'), '')

  assert.equal(isDataPlaneAuthPath('/messages'), true)
  assert.equal(isDataPlaneAuthPath('/messages/count_tokens'), true)
  assert.equal(isDataPlaneAuthPath('/v1/chat/completions'), true)
  assert.equal(isDataPlaneAuthPath('/mcp'), true)
  assert.equal(isDataPlaneAuthPath('/admin/update/status'), false)
})

test('GitHub API 403 限流回退网页 Releases + ETag 304 零配额复用 + 限流提示格式化', async () => {
  const sampleSha = 'c50fa4c880fe1194e79b092ed02cb1888da1fc2c1c6cf94efa5b2ae3ea7532ee'
  const zipSha = 'f2e75112f83ed4a129bb31bcdf6adbac8def0b159f4e6392d06ff107bb8852cf'
  const expandedHtml = `
    <ul>
      <li>
        <a href="/NandaNg314/free-llm-router/releases/download/v9.9.9/free-llm-router-local-v9.9.9.zip">zip</a>
        <span>sha256:${zipSha}</span>
        <span>1.02 MB</span>
        <relative-time datetime="2026-12-27T14:57:13Z"></relative-time>
      </li>
      <li>
        <a href="/NandaNg314/free-llm-router/releases/download/v9.9.9/server.mjs">server.mjs</a>
        <span>sha256:${sampleSha}</span>
        <span>3.57 MB</span>
      </li>
      <li>
        <a href="/evil/repo/releases/download/v9.9.9/server.mjs">spoof</a>
        <span>sha256:${'f'.repeat(64)}</span>
      </li>
      <li>
        <a href="/NandaNg314/free-llm-router/archive/refs/tags/v9.9.9.zip">Source code</a>
      </li>
    </ul>
  `
  const parsedHtml = parseGithubExpandedAssetsHtml(expandedHtml, {
    repo: 'NandaNg314/free-llm-router',
    tagName: 'v9.9.9',
  })
  assert.equal(parsedHtml.assets.length, 2)
  assert.equal(parsedHtml.assets[1]?.name, 'server.mjs')
  assert.equal(parsedHtml.assets[1]?.digest, `sha256:${sampleSha}`)
  assert.equal(
    parsedHtml.assets[1]?.browser_download_url,
    'https://github.com/NandaNg314/free-llm-router/releases/download/v9.9.9/server.mjs',
  )
  assert.equal(parsedHtml.publishedAt, '2026-12-27T14:57:13Z')

  // 限流时间换算（2026-12-27T15:45:00Z = UTC+8 23:45）
  const resetTs = Math.floor(Date.parse('2026-12-27T15:45:00Z') / 1000)
  const rlMsg = formatGithubApiError(
    403,
    new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetTs) }),
  )
  assert.match(rlMsg, /匿名限流.*23:45/)

  // 端到端：API 先 200+ETag → 再 304 复用 → 再 403 限流自动回退网页 Releases
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-fb-'))
  const distDir = path.join(dir, 'dist')
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const entryFile = path.join(distDir, 'server.mjs')
  fs.writeFileSync(entryFile, 'export const ok = 1;\n', 'utf8')
  const db = makeTempDb(dataDir)

  let apiMode: '200' | '304' | '403' = '200'
  let seenIfNoneMatch = ''
  const mock = await startMockServer((req, res) => {
    if (req.url === '/repos/NandaNg314/free-llm-router/releases/latest') {
      seenIfNoneMatch = String(req.headers['if-none-match'] ?? '')
      if (apiMode === '304') {
        res.statusCode = 304
        res.end()
        return
      }
      if (apiMode === '403') {
        res.statusCode = 403
        res.setHeader('x-ratelimit-remaining', '0')
        res.setHeader('x-ratelimit-reset', String(resetTs))
        res.end('rate limit exceeded')
        return
      }
      res.setHeader('content-type', 'application/json')
      res.setHeader('etag', '"etag-v998"')
      res.end(
        JSON.stringify({
          tag_name: 'v9.9.8',
          name: 'v9.9.8',
          published_at: '2026-12-27T12:00:00Z',
          html_url: 'https://github.com/NandaNg314/free-llm-router/releases/tag/v9.9.8',
          body: '',
          assets: [
            {
              name: 'server.mjs',
              size: 100,
              browser_download_url: 'https://github.com/NandaNg314/free-llm-router/releases/download/v9.9.8/server.mjs',
              digest: `sha256:${sampleSha}`,
            },
          ],
        }),
      )
      return
    }
    if (req.url === '/NandaNg314/free-llm-router/releases/latest') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ tag_name: 'v9.9.9' }))
      return
    }
    if (req.url === '/NandaNg314/free-llm-router/releases/expanded_assets/v9.9.9') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(expandedHtml)
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const rt = installNodeSelfUpdateRuntime({
    env: { SELF_UPDATE_ENABLED: '1' } as Env,
    db,
    localMode: false,
    getActiveRequests: () => 0,
    onRequestRestart: () => {},
    entryFile,
    appDir: dir,
    dataDir,
    apiBaseUrl: mock.url,
    webBaseUrl: mock.url,
    enableScheduler: false,
    inDockerOverride: false,
    mountInfoText: '',
  })

  try {
    const r1 = await checkSelfUpdate()
    assert.equal(r1.ok, true)
    assert.equal(r1.state.latest?.version, '9.9.8')

    apiMode = '304'
    const r2 = await checkSelfUpdate()
    assert.equal(r2.ok, true)
    assert.equal(seenIfNoneMatch, '"etag-v998"')
    assert.equal(r2.state.latest?.version, '9.9.8')

    apiMode = '403'
    const r3 = await checkSelfUpdate()
    assert.equal(r3.ok, true)
    assert.equal(r3.state.lastCheckError, '')
    assert.equal(r3.state.latest?.version, '9.9.9')
    assert.equal(r3.state.latest?.sha256, sampleSha)
    assert.equal(r3.state.updateAvailable, true)
  } finally {
    rt.dispose()
    db.close()
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('下载期二次复查在途保护、手动回滚写 skippedVersion、与自动调度 requireIdle=false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-hardening-'))
  const distDir = path.join(dir, 'dist')
  const dataDir = path.join(dir, 'data')
  fs.mkdirSync(distDir, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const entryFile = path.join(distDir, 'server.mjs')
  const oldCode = `export const VERSION = "${APP_VERSION}";\n`
  fs.writeFileSync(entryFile, oldCode, 'utf8')
  const olderBackupName = 'server.mjs.bak-1.0.0-1700000000000'
  fs.writeFileSync(path.join(distDir, olderBackupName), 'export const VERSION = "1.0.0";\n', 'utf8')
  const db = makeTempDb(dataDir)

  const newCode = Buffer.from('export const VERSION = "9.9.9";\n', 'utf8')
  const newDigest = `sha256:${sha256Hex(newCode)}`
  let activeReqs = 0
  let flipBusyDuringDownload = false

  const mock = await startMockServer((req, res) => {
    if (req.url === '/repos/NandaNg314/free-llm-router/releases/latest') {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          tag_name: 'v9.9.9',
          name: 'v9.9.9',
          published_at: '2026-12-27T12:00:00Z',
          html_url: 'https://github.com/NandaNg314/free-llm-router/releases/tag/v9.9.9',
          body: '',
          assets: [
            {
              name: 'server.mjs',
              size: newCode.length,
              browser_download_url: `${mock.url}/download/server.mjs`,
              digest: newDigest,
            },
          ],
        }),
      )
      return
    }
    if (req.url === '/download/server.mjs') {
      if (flipBusyDuringDownload) activeReqs = 1
      res.setHeader('content-length', String(newCode.length))
      res.end(newCode)
      return
    }
    res.statusCode = 404
    res.end('not found')
  })

  const restartCodes: number[] = []
  const rt1 = installNodeSelfUpdateRuntime({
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
    // 1. 下载前空闲、下载中进来新请求 → 二次复查拦截并保持原产物未改
    await checkSelfUpdate()
    flipBusyDuringDownload = true
    const midBusy = await applySelfUpdate({ force: false })
    assert.equal(midBusy.ok, false)
    assert.equal(midBusy.status, 409)
    assert.equal(midBusy.code, 'busy_active_requests')
    assert.equal(fs.readFileSync(entryFile, 'utf8'), oldCode)
    assert.equal(rt1.isRestarting, false)

    // 2. 手动回滚到更旧版本备份 → 将当前 APP_VERSION 写入 skippedVersion
    const rb = await rollbackSelfUpdate({ backup: olderBackupName })
    assert.equal(rb.ok, true)
    assert.equal(rb.state.skippedVersion, APP_VERSION)
    assert.equal(rt1.isRestarting, true)
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'update-state.json'), 'utf8'))
    assert.equal(persisted.skippedVersion, APP_VERSION)
  } finally {
    rt1.dispose()
  }

  // 3. 自动调度在 requireIdle=false 且有在途请求时仍应自动应用更新
  fs.writeFileSync(entryFile, oldCode, 'utf8')
  fs.rmSync(path.join(dataDir, 'update-state.json'), { force: true })
  flipBusyDuringDownload = false
  activeReqs = 3
  db.prepare(
    `INSERT INTO system_kv (prefix, key, value) VALUES (?, ?, ?)
     ON CONFLICT(prefix, key) DO UPDATE SET value = excluded.value`,
  ).run(
    'server',
    'self_update_config',
    JSON.stringify({
      mode: 'auto',
      checkIntervalHours: 6,
      windowStartHour: -1,
      windowEndHour: 5,
      requireIdle: false,
    }),
  )

  const autoRestarts: number[] = []
  const rt2 = installNodeSelfUpdateRuntime({
    env: { SELF_UPDATE_ENABLED: '1' } as Env,
    db,
    localMode: false,
    getActiveRequests: () => activeReqs,
    onRequestRestart: (code) => autoRestarts.push(code),
    entryFile,
    appDir: dir,
    dataDir,
    apiBaseUrl: mock.url,
    enableScheduler: true,
    schedulerFirstDelayMs: 20,
    inDockerOverride: false,
    mountInfoText: '',
  })

  try {
    const deadline = Date.now() + 3000
    while (autoRestarts.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.deepEqual(autoRestarts, [0])
    assert.equal(fs.readFileSync(entryFile, 'utf8'), newCode.toString('utf8'))
  } finally {
    rt2.dispose()
    db.close()
    await mock.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('start-local.mjs 暂存更新失败返回 applied=false 且多文件替换中途失败可原子回滚', async () => {
  const mod = await import('../start-local.mjs')

  // 1. 损坏语法暂存包：不得返回 applied=true，且旧版完好、暂存目录被清理
  const dirBad = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-staged-bad-'))
  try {
    const distDir = path.join(dirBad, 'dist')
    const pkgDir = path.join(dirBad, 'data', '.staging-update', 'pkg')
    fs.mkdirSync(distDir, { recursive: true })
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(distDir, 'server.mjs'), 'export const v = "old";\n', 'utf8')
    fs.writeFileSync(path.join(pkgDir, 'dist', 'server.mjs'), 'export const BROKEN = (\n', 'utf8')
    fs.writeFileSync(
      path.join(dirBad, 'data', '.staging-update', 'manifest.json'),
      JSON.stringify({ fromVersion: '1.0.0', toVersion: '2.0.0', packageDir: 'pkg' }),
      'utf8',
    )

    const res = mod.applyStagedUpdateIfAny(dirBad)
    assert.deepEqual(res, { applied: false, rolledBack: false })
    assert.equal(fs.readFileSync(path.join(distDir, 'server.mjs'), 'utf8'), 'export const v = "old";\n')
    assert.equal(fs.existsSync(path.join(dirBad, 'data', '.staging-update')), false)
  } finally {
    fs.rmSync(dirBad, { recursive: true, force: true })
  }

  // 2. 多文件替换中途失败（VERSION 目标为非空目录触发 rename 异常）→ 已替换的 dist/server.mjs 完整回滚
  const dirPartial = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-staged-partial-'))
  try {
    const distDir = path.join(dirPartial, 'dist')
    const pkgDir = path.join(dirPartial, 'data', '.staging-update', 'pkg')
    fs.mkdirSync(distDir, { recursive: true })
    fs.mkdirSync(path.join(pkgDir, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(distDir, 'server.mjs'), 'export const v = "old";\n', 'utf8')
    // 制造冲突：VERSION 位置放一个目录，替换到 VERSION 时必然失败
    fs.mkdirSync(path.join(dirPartial, 'VERSION'), { recursive: true })
    fs.writeFileSync(path.join(dirPartial, 'VERSION', 'blocker'), 'x', 'utf8')

    fs.writeFileSync(path.join(pkgDir, 'dist', 'server.mjs'), 'export const v = "new";\n', 'utf8')
    fs.writeFileSync(path.join(pkgDir, 'VERSION'), '2.0.0\n', 'utf8')
    fs.writeFileSync(
      path.join(dirPartial, 'data', '.staging-update', 'manifest.json'),
      JSON.stringify({ fromVersion: '1.0.0', toVersion: '2.0.0', packageDir: 'pkg' }),
      'utf8',
    )

    const res = mod.applyStagedUpdateIfAny(dirPartial)
    assert.deepEqual(res, { applied: false, rolledBack: false })
    assert.equal(fs.readFileSync(path.join(distDir, 'server.mjs'), 'utf8'), 'export const v = "old";\n')
    assert.equal(fs.existsSync(path.join(dirPartial, 'data', 'update-state.json')), false)
  } finally {
    fs.rmSync(dirPartial, { recursive: true, force: true })
  }
})

test('bootstrap-server.mjs 兼容 systemd 以 WorkingDirectory 相对路径启动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-systemd-wd-'))
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
    fs.copyFileSync(path.resolve('scripts/bootstrap-server.mjs'), path.join(dir, 'scripts', 'bootstrap-server.mjs'))
    fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), 'console.log("SYSTEMD_WD_OK");\n', 'utf8')

    const cleanEnv = { ...process.env }
    delete cleanEnv.FLR_ENTRY_FILE
    delete cleanEnv.FLR_DATA_DIR
    cleanEnv.DATABASE_PATH = path.join(dir, 'data', 'router.db')

    const r = spawnSync(process.execPath, ['scripts/bootstrap-server.mjs'], {
      cwd: dir,
      env: cleanEnv,
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(r.status, 0)
    assert.match(r.stdout, /SYSTEMD_WD_OK/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('start-local.mjs 启动看门狗：startServer() 抛错时递增 bootFailures 并退出 75 触发回滚', async () => {
  const probe = net.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const freePort = (probe.address() as { port: number }).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-local-wd-'))
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
    fs.copyFileSync(path.resolve('start-local.mjs'), path.join(dir, 'start-local.mjs'))
    fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=test-key\nCREDENTIAL_KEY=test-cred-key-123456\n', 'utf8')
    const backupName = 'server.mjs.bak-2.3.16-1000'
    fs.writeFileSync(
      path.join(dir, 'dist', backupName),
      'export function startServer() { console.log("LOCAL_RECOVERED"); return { server: { once() {} } } }\n',
      'utf8',
    )
    // 语法合法、import 成功，但 startServer() 运行期抛错
    fs.writeFileSync(
      path.join(dir, 'dist', 'server.mjs'),
      'export function startServer() { throw new Error("boom-on-start") }\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(dir, 'data', 'update-state.json'),
      JSON.stringify({
        status: 'pending_verify',
        fromVersion: '2.3.16',
        toVersion: '2.3.17',
        backupFile: backupName,
        bootFailures: 0,
      }),
      'utf8',
    )

    const env = { ...process.env, FLR_SUPERVISED: '1' }
    const args = [path.join(dir, 'start-local.mjs'), '--no-open', '--port', String(freePort)]

    const r1 = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', windowsHide: true })
    assert.equal(r1.status, 75, r1.stderr)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'update-state.json'), 'utf8')).bootFailures, 1)

    const r2 = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', windowsHide: true })
    assert.equal(r2.status, 75, r2.stderr)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'update-state.json'), 'utf8')).bootFailures, 2)

    const r3 = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', windowsHide: true })
    assert.equal(r3.status, 0, r3.stderr)
    assert.match(r3.stdout, /LOCAL_RECOVERED/)
    const finalState = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'update-state.json'), 'utf8'))
    assert.equal(finalState.status, 'rolled_back')
    assert.equal(finalState.skippedVersion, '2.3.17')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
