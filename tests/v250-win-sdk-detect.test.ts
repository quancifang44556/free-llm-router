/**
 * v2.5.0 专项单测：
 * 1. `parseWindowsRegistryWorkBuddyRoots` 解析自定义盘符/含空格/引号/图标索引/卸载参数并去重；
 * 2. `detectWindowsWorkBuddySdk` 区分 `domestic` / `overseas_only` / 混合安装跳过海外 / `not_found`；
 * 3. `parseServerBackupVersion` 兼容历史无点号备份名（`server.mjs.bak-pre-v2316` / `server.mjs.bak-v2316-1798...`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  detectWindowsWorkBuddySdk,
  parseWindowsRegistryWorkBuddyRoots,
} from '../src/server/device-token-node.ts'
import { parseServerBackupVersion } from '../src/server/self-update-node.ts'

function makeFakeWorkBuddyRoot(baseDir: string, name: string, variant: 'domestic' | 'overseas'): string {
  const root = path.join(baseDir, name)
  const relDir = path.join(root, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release')
  fs.mkdirSync(relDir, { recursive: true })
  fs.writeFileSync(path.join(relDir, 'turing_sdk.node'), 'fake', 'utf8')
  fs.writeFileSync(path.join(relDir, 'turing-sdk-variant.json'), JSON.stringify({ variant }), 'utf8')
  return root
}

test('v2.5.0 parseWindowsRegistryWorkBuddyRoots：解析多种注册表字段并去重', () => {
  const sample = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddy',
    '    DisplayName    REG_SZ    WorkBuddy 5.13.2',
    '    InstallLocation    REG_SZ    D:\\My Apps\\WorkBuddy\\',
    '    DisplayIcon    REG_SZ    D:\\My Apps\\WorkBuddy\\WorkBuddy.exe,0',
    '    UninstallString    REG_SZ    "D:\\My Apps\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser',
    'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other',
    '    DisplayIcon    REG_SZ    C:\\Program Files\\OtherApp\\app.exe,0',
    'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddy2',
    '    UninstallString    REG_SZ    "E:\\Tools\\WorkBuddy CN\\Uninstall WorkBuddy.exe" /S',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddy3',
    '    DisplayIcon    REG_SZ    F:\\WorkBuddy Portable\\WorkBuddy.exe',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddy4',
    '    DisplayIcon    REG_SZ    D:\\WB\\WorkBuddy.exe,0',
  ].join('\r\n')

  const roots = parseWindowsRegistryWorkBuddyRoots(sample)
  assert.deepEqual(roots, [
    'D:\\My Apps\\WorkBuddy',
    'E:\\Tools\\WorkBuddy CN',
    'F:\\WorkBuddy Portable',
    'D:\\WB',
  ])
})

test('v2.5.0 detectWindowsWorkBuddySdk：区分 overseas_only 与国内/国际并存优先选国服', (t) => {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    t.skip('仅在 Windows x64 上测试本地 WorkBuddy 目录探测')
    return
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-v250-sdk-'))
  const savedLocalAppData = process.env.LOCALAPPDATA
  const savedProgramFiles = process.env.ProgramFiles
  const savedProgramFilesX86 = process.env['ProgramFiles(x86)']
  try {
    const empty = path.join(tmp, 'empty')
    fs.mkdirSync(empty, { recursive: true })
    process.env.LOCALAPPDATA = empty
    process.env.ProgramFiles = empty
    process.env['ProgramFiles(x86)'] = empty

    const overseasRoot = makeFakeWorkBuddyRoot(tmp, 'wb-intl', 'overseas')
    const domesticRoot = makeFakeWorkBuddyRoot(tmp, 'wb-cn', 'domestic')

    // 若本机硬编码路径（如 D:\WorkBuddy）未安装，则验证仅国际版返回 overseas_only、无任何安装返回 not_found
    const baseline = detectWindowsWorkBuddySdk({ skipRegistry: true })
    if (!baseline.sdkDir) {
      assert.equal(baseline.issue, 'not_found')

      const onlyIntl = detectWindowsWorkBuddySdk({ extraRoots: [overseasRoot], skipRegistry: true })
      assert.equal(onlyIntl.sdkDir, undefined)
      assert.equal(onlyIntl.issue, 'overseas_only')

      const both = detectWindowsWorkBuddySdk({ extraRoots: [overseasRoot, domesticRoot], skipRegistry: true })
      assert.equal(both.issue, '')
      assert.ok(both.sdkDir && both.sdkDir.startsWith(domesticRoot))
    } else {
      assert.equal(baseline.issue, '')
      assert.ok(baseline.sdkDir)
    }
  } finally {
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = savedLocalAppData
    if (savedProgramFiles === undefined) delete process.env.ProgramFiles
    else process.env.ProgramFiles = savedProgramFiles
    if (savedProgramFilesX86 === undefined) delete process.env['ProgramFiles(x86)']
    else process.env['ProgramFiles(x86)'] = savedProgramFilesX86
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v2.5.0 parseServerBackupVersion：兼容历史无点号与 pre- 前缀备份名', () => {
  assert.equal(parseServerBackupVersion('server.mjs.bak-v2316'), '2.3.16')
  assert.equal(parseServerBackupVersion('server.mjs.bak-pre-v2316'), '2.3.16')
  assert.equal(parseServerBackupVersion('server.mjs.bak-v2316-1798000000'), '2.3.16')
  assert.equal(parseServerBackupVersion('server.mjs.bak-pre-v249-20261231-073720'), '2.4.9')
  assert.equal(parseServerBackupVersion('server.mjs.bak-2.4.9-1798000000'), '2.4.9')
  assert.equal(parseServerBackupVersion('server.mjs.bak-random'), '')
})
