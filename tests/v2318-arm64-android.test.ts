/**
 * v2.3.18 ARM64 Linux 与安卓 chroot Ubuntu 24.04 适配回归单测。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'

function parseTarEntries(tarBuf: Buffer) {
  const entries: Array<{ name: string; size: number; mode: number; typeflag: string; data: Buffer }> = []
  let pos = 0
  while (pos + 512 <= tarBuf.length) {
    const block = tarBuf.subarray(pos, pos + 512)
    if (block.every((b) => b === 0)) break
    const name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const mode = Number.parseInt(block.subarray(100, 108).toString('utf8').replace(/\0.*$/, '').trim(), 8)
    const size = Number.parseInt(block.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8)
    const typeflag = String.fromCharCode(block[156]!)
    const dataStart = pos + 512
    const dataEnd = dataStart + size
    entries.push({
      name,
      size,
      mode,
      typeflag,
      data: Buffer.from(tarBuf.subarray(dataStart, dataEnd)),
    })
    pos = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

test('build-android-arm64-release.mjs 生成标准 tar.gz（0755 权限位、纯 LF、零敏感文件）', () => {
  const pkgVer = JSON.parse(fs.readFileSync('package.json', 'utf8')).version
  const r = spawnSync(process.execPath, ['scripts/build-android-arm64-release.mjs'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(r.status, 0, r.stderr)
  const outPath = path.resolve('release-local', `free-llm-router-android-chroot-arm64-v${pkgVer}.tar.gz`)
  assert.equal(fs.existsSync(outPath), true)

  const gz = fs.readFileSync(outPath)
  const tar = gunzipSync(gz)
  const entries = parseTarEntries(tar)
  const names = entries.map((e) => e.name)

  assert.ok(names.includes('free-llm-router/dist/server.mjs'))
  assert.ok(names.includes('free-llm-router/scripts/bootstrap-server.mjs'))
  assert.ok(names.includes('free-llm-router/start-android-chroot.sh'))
  assert.ok(names.includes('free-llm-router/VERSION'))
  assert.ok(!names.some((n) => n.includes('.env') || n.includes('router.db')))

  const shEntry = entries.find((e) => e.name === 'free-llm-router/start-android-chroot.sh')!
  assert.equal(shEntry.mode & 0o777, 0o755, '启动脚本必须带 0755 可执行权限')
  const shText = shEntry.data.toString('utf8')
  assert.ok(!shText.includes('\r\n'), '启动脚本必须为纯 LF 换行')
  assert.match(shText, /FLR_RESTART_ON_EXIT=1/)
  assert.match(shText, /\/sdcard/)
  assert.match(shText, /c86830dedf77f8941faa6c5a9c863bdfdd1927a336a46943decc06a38f80bfb2/)

  const verEntry = entries.find((e) => e.name === 'free-llm-router/VERSION')!
  assert.equal(verEntry.data.toString('utf8').trim(), pkgVer)
})

test('start-android-chroot.sh 通过 bash -n 且包含安全保护', () => {
  const script = path.resolve('scripts/android-chroot/start-android-chroot.sh')
  assert.equal(fs.existsSync(script), true)
  // Windows 下优先使用 Git Bash（避免 WindowsApps\\bash.exe WSL 启动器把 D:\ 当 Linux 路径）
  const candidates = process.platform === 'win32'
    ? [process.env.GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].filter((p): p is string => Boolean(p && fs.existsSync(p)))
    : ['bash']
  for (const bashBin of candidates) {
    const probe = spawnSync(bashBin, ['--version'], { stdio: 'ignore', windowsHide: true })
    if (!probe.error && probe.status === 0) {
      const check = spawnSync(bashBin, ['-n', script], { encoding: 'utf8', windowsHide: true })
      assert.equal(check.status, 0, check.stderr)
      break
    }
  }

  const text = fs.readFileSync(script, 'utf8')
  assert.ok(!text.includes('\r'), '文件不得包含 CR 字符')
  assert.ok(!text.includes('PLACEHOLDER'))
})

test('.dockerignore 拦截 .env / data / 私人文档 / web/node_modules 且不拦截构建产物与 bootstrap', () => {
  const raw = fs.readFileSync('.dockerignore', 'utf8')
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'))
  for (const req of ['.env', 'data', '.dev.vars', 'HANDOFF.md', 'MEMORY.md', 'web/node_modules', 'node_modules', 'review']) {
    assert.ok(lines.includes(req), `.dockerignore 必须包含 ${req}`)
  }
  assert.ok(!lines.includes('dist') && !lines.includes('dist/server.mjs'))
  assert.ok(!lines.includes('scripts') && !lines.includes('scripts/bootstrap-server.mjs'))
})

test('chroot 脚本通过红队安全护栏静态断言（umask 077、PID 白名单、停止标志、DNS 优先）', () => {
  const text = fs.readFileSync('scripts/android-chroot/start-android-chroot.sh', 'utf8')
  assert.match(text, /umask 077/)
  assert.match(text, /\^\[1-9\]\[0-9\]\{1,6\}\$/)
  assert.match(text, /\.stop-requested/)
  assert.match(text, /LD_\*\|BASH_\*/)
  assert.match(text, /start-android-chroot\.sh __bg_run/)
  // 红队 HIGH-1 回归：stop 分支绝不 rm $STOP_FLAG
  const stopIdx = text.indexOf('\n  stop)\n')
  assert.ok(stopIdx > 0)
  const stopBlock = text.slice(stopIdx, text.indexOf('\n  restart)\n', stopIdx))
  assert.ok(!stopBlock.includes('rm -f "$PID_FILE" "$STOP_FLAG"'), 'stop 分支不得删除 STOP_FLAG')
  assert.ok(!stopBlock.includes('rm -f "$STOP_FLAG"'), 'stop 分支不得单独删除 STOP_FLAG')
  // 确认 install_local_node 内部首先调用 ensure_dns
  const idxFunc = text.indexOf('install_local_node() {')
  assert.ok(idxFunc > 0)
  const snippet = text.slice(idxFunc, idxFunc + 120)
  assert.ok(snippet.includes('ensure_dns'), 'install_local_node 必须先执行 ensure_dns 再访问网络')

  const localText = fs.readFileSync('start-local.mjs', 'utf8')
  assert.ok(localText.includes("mode: 0o600"), 'start-local.mjs 写入 .env 必须设置 0600 权限')
})

test('bootstrap-server.mjs 空挂载目录自动从 bundled-dist 补齐入口文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-seed-'))
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true }) // 空 dist/
    fs.mkdirSync(path.join(dir, 'bundled-dist'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'bundled-dist', 'server.mjs'), 'console.log("SEEDED_SERVER_OK", process.arch);\n', 'utf8')
    fs.copyFileSync(path.resolve('scripts/bootstrap-server.mjs'), path.join(dir, 'bootstrap.mjs'))

    const r = spawnSync(process.execPath, [path.join(dir, 'bootstrap.mjs')], {
      cwd: dir,
      env: { ...process.env, DATABASE_PATH: path.join(dir, 'data', 'router.db') },
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /SEEDED_SERVER_OK/)
    assert.equal(fs.existsSync(path.join(dir, 'dist', 'server.mjs')), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('bootstrap-server.mjs 退出码 75 透传与防绕过看门狗：pending_verify 内连续秒退 75 会计入崩溃并回滚', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-code75-'))
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'dist', 'server.mjs'), 'process.exit(75);\n', 'utf8')
    const backupName = 'server.mjs.bak-2.3.17-1000'
    fs.writeFileSync(path.join(dir, 'dist', backupName), 'console.log("RESTORED_OK");\n', 'utf8')
    fs.writeFileSync(
      path.join(dir, 'data', 'update-state.json'),
      JSON.stringify({ status: 'pending_verify', fromVersion: '2.3.17', toVersion: '2.3.18', backupFile: backupName, bootFailures: 0 }),
      'utf8',
    )
    fs.copyFileSync(path.resolve('scripts/bootstrap-server.mjs'), path.join(dir, 'bootstrap.mjs'))
    const env = { ...process.env, DATABASE_PATH: path.join(dir, 'data', 'router.db'), FLR_VERIFY_MS: '10000' }

    const r1 = spawnSync(process.execPath, [path.join(dir, 'bootstrap.mjs')], { cwd: dir, env, encoding: 'utf8', windowsHide: true })
    assert.equal(r1.status, 75)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'update-state.json'), 'utf8')).bootFailures, 1)

    const r2 = spawnSync(process.execPath, [path.join(dir, 'bootstrap.mjs')], { cwd: dir, env, encoding: 'utf8', windowsHide: true })
    assert.equal(r2.status, 75)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'update-state.json'), 'utf8')).bootFailures, 2)

    // 第 3 次启动前看门狗自动回滚旧版
    const r3 = spawnSync(process.execPath, [path.join(dir, 'bootstrap.mjs')], { cwd: dir, env, encoding: 'utf8', windowsHide: true })
    assert.equal(r3.status, 0)
    assert.match(r3.stdout, /RESTORED_OK/)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'update-state.json'), 'utf8')).status, 'rolled_back')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
