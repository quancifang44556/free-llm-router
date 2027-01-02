/**
 * Node.js 侧 `X-Device-Token` 文件热读与隔离自动供给器。
 *
 * ## 覆盖两种运行形态
 * 1. **Linux VPS（方案 A）**：设置 `DEVICE_TOKEN_FILE=/app/data/device_token.txt`（单文件或按号目录），
 *    5 秒缓存热读外部 `wine64` + `systemd timer` 原子刷写的最新 `v3:` 令牌。
 * 2. **Windows 本地部署（零配置开箱即用）**：未设置 `DEVICE_TOKEN_FILE` 且未禁用 `DEVICE_TOKEN_AUTO=0` 时，
 *    自动探测本机已安装的官方 WorkBuddy `native/turing-sdk` 目录，每 4 分钟以**短生命周期子进程**
 *    隔离调用 `fetchDeviceToken` 并写入内存全局推送槽位（TTL 15 分钟），绝不把原生 `.node/.dll`
 *    加载进网关主进程；同时兼容通过 `DEVICE_TOKEN_SDK_DIR` + `DEVICE_TOKEN_NODE`（含 `wine64`）显式启用。
 *
 * ## 安全纪律
 * - 令牌明文只留进程内存，绝不打印到日志或报错信息（仅记录字节长度与来源）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { TextDecoder } from 'node:util'
import { parseEnabled, resolveDeviceTokenMaxAgeSeconds, type Env } from '../env.js'
import {
  DEVICE_TOKEN_MAX_LEN,
  DEVICE_TOKEN_STALE_MS,
  classifyDeviceTokenAutoError,
  clearDeviceToken,
  configureDeviceTokenEnv,
  isValidDeviceToken,
  pushDeviceToken,
  registerDeviceTokenAutoController,
  registerDeviceTokenFileReader,
  registerDeviceTokenHostInfo,
  type DeviceTokenAutoStatus,
  type DeviceTokenFileReadResult,
  type DeviceTokenFileReader,
  type DeviceTokenHostRuntime,
  type DeviceTokenWinSdkIssue,
} from '../upstream/device-token.js'
import { CLIENT_VERSION } from '../upstream/headers.js'
import { isRunningInDocker } from './self-update-node.js'

const FILE_CACHE_TTL_MS = 5_000
const FILE_CACHE_MAX_ENTRIES = 256
const FILE_MAX_BYTES = 68 * 1024
const CHILD_OUT_MAX_BYTES = 128 * 1024
const AUTO_REFRESH_INTERVAL_MS = 4 * 60 * 1000
const AUTO_RETRY_INTERVAL_MS = 60 * 1000
const AUTO_TOKEN_TTL_SECONDS = 15 * 60
const AUTO_CHILD_TIMEOUT_MS = 20_000
const DEFAULT_TURING_CHANNEL = 109144
const DEFAULT_TURING_PRODUCT = 'WorkBuddy'
const DOMESTIC_TURING_CHANNELS = new Set([109144, 109137])
const OVERSEAS_TURING_CHANNELS = new Set([400111, 400101])

/** 读取官方 `turing-sdk-variant.json` 声明的变体名（`domestic` / `overseas`），不存在或无效返回 `undefined`。 */
export function readTuringSdkVariant(sdkDir: string): string | undefined {
  if (!sdkDir) return undefined
  const variantPath = path.join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json')
  try {
    if (!fs.existsSync(variantPath)) return undefined
    const parsed = JSON.parse(fs.readFileSync(variantPath, 'utf8')) as { variant?: unknown }
    if (typeof parsed?.variant === 'string' && parsed.variant.trim() !== '') {
      return parsed.variant.trim().toLowerCase()
    }
  } catch {
    // 忽略损坏的变体元数据文件
  }
  return undefined
}

/** 校验 SDK 变体与渠道号是否匹配，防止国内/海外 SDK 错配。 */
export function validateTuringSdkVariant(sdkDir: string, channel: number): { ok: true; variant?: string } | { ok: false; error: string } {
  const variant = readTuringSdkVariant(sdkDir)
  if (!variant) return { ok: true }
  if (variant === 'overseas' && DOMESTIC_TURING_CHANNELS.has(channel)) {
    return { ok: false, error: `SDK 变体错配：检测到 overseas SDK，拒绝搭配国内渠道号 ${channel}` }
  }
  if (variant === 'domestic' && OVERSEAS_TURING_CHANNELS.has(channel)) {
    return { ok: false, error: `SDK 变体错配：检测到 domestic SDK，拒绝搭配海外渠道号 ${channel}` }
  }
  return { ok: true, variant }
}

/** 在目录内查找可用 SDK 入口（兼容带 `index.cjs` 与仅含 `build/Release/turing_sdk.node` 两种布局）。 */
export function findTuringSdkEntry(sdkDir: string): string | undefined {
  if (!sdkDir) return undefined
  const shim = path.join(sdkDir, 'index.cjs')
  if (fs.existsSync(shim)) return shim
  const native = path.join(sdkDir, 'build', 'Release', 'turing_sdk.node')
  if (fs.existsSync(native)) return native
  return undefined
}

const WIN_UNINSTALL_HIVES = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
]

const MAX_REGISTRY_ROOTS = 16

/**
 * 解析 Windows `reg.exe query` 输出中的 WorkBuddy 安装根目录（纯函数，便于跨平台单测）。
 * 兼容 `InstallLocation`、`DisplayIcon`（含 `,0`）、`UninstallString`（含双引号与 `/currentuser` 等参数）
 * 以及包含空格的自定义盘符路径，按小写去重并限制上限。
 */
export function parseWindowsRegistryWorkBuddyRoots(regOutput: string): string[] {
  if (!regOutput) return []
  const seen = new Set<string>()
  const roots: string[] = []

  const expandWinEnv = (s: string): string =>
    s.replace(/%([A-Za-z0-9_()]+)%/g, (whole, name: string) => {
      const hit = Object.entries(process.env).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1]
      return typeof hit === 'string' && hit.trim() !== '' ? hit.trim() : whole
    })

  const addRoot = (rawPath: string): void => {
    if (roots.length >= MAX_REGISTRY_ROOTS) return
    let cleaned = rawPath.trim()
    if (!cleaned) return
    // 去掉首尾成对引号
    if (cleaned.startsWith('"')) {
      const endQuote = cleaned.indexOf('"', 1)
      cleaned = endQuote > 1 ? cleaned.slice(1, endQuote) : cleaned.slice(1)
    }
    cleaned = expandWinEnv(cleaned)
    // 去掉 DisplayIcon 尾部图标索引（如 `,0`）
    cleaned = cleaned.replace(/,-?\d+$/, '').trim()
    // 若包含 .exe，截取到 .exe 结尾再取父目录（自动剥离 `/currentuser`、`/S` 等命令行参数）
    const exeMatch = /^([A-Za-z]:\\[^"\r\n]*?\.exe)\b/i.exec(cleaned)
    let dir = ''
    let matchedTarget = cleaned
    if (exeMatch?.[1]) {
      matchedTarget = exeMatch[1]
      dir = path.win32.dirname(exeMatch[1])
    } else {
      // 普通目录字段（如 InstallLocation）
      const dirMatch = /^([A-Za-z]:\\[^"\r\n]*)/.exec(cleaned)
      if (dirMatch?.[1]) {
        dir = dirMatch[1].replace(/[\\/\s]+$/, '')
        matchedTarget = dir
      }
    }
    // 只要目录名或命中可执行文件名含 workbuddy 即保留（兼容 D:\WB\WorkBuddy.exe）
    if (!dir || (!/workbuddy/i.test(dir) && !/workbuddy/i.test(matchedTarget))) return
    const key = dir.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    roots.push(dir)
  }

  for (const line of regOutput.split(/\r?\n/)) {
    const m = /^\s*(InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line)
    if (m?.[2]) {
      addRoot(m[2])
      continue
    }
    // 兼容其他键名中直接出现 WorkBuddy 的 .exe 路径（惰性收紧防多项式回溯）
    const anyExe = /"([A-Za-z]:\\[^"\r\n]{0,260}?workbuddy[^"\r\n]{0,80}?\.exe)"/i.exec(line)
      ?? /([A-Za-z]:\\[^\s"\r\n]{0,260}?workbuddy[^\s"\r\n]{0,80}?\.exe)/i.exec(line)
    const hit = anyExe?.[1]
    if (hit) addRoot(hit)
  }
  return roots
}

/** 解码 `reg.exe` 原始字节输出（中文 Windows 默认 CP936/GBK，自动回退 UTF-8）。 */
function decodeRegOutput(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch {
      return buf.toString('utf8')
    }
  }
}

/** 查询 Windows 注册表 Uninstall 分支以发现自定义路径安装的 WorkBuddy。 */
function queryWindowsRegistryWorkBuddyRoots(): string[] {
  if (process.platform !== 'win32') return []
  const regExe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
  const seen = new Set<string>()
  const out: string[] = []
  for (const hive of WIN_UNINSTALL_HIVES) {
    try {
      const stdoutBuf = execFileSync(regExe, ['query', hive, '/s', '/f', 'WorkBuddy'], {
        timeout: 1_500,
        maxBuffer: 512 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }) as Buffer
      const stdout = decodeRegOutput(stdoutBuf)
      for (const root of parseWindowsRegistryWorkBuddyRoots(stdout)) {
        const key = root.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        out.push(root)
        if (out.length >= MAX_REGISTRY_ROOTS) return out
      }
    } catch {
      // 无匹配项或权限不足时 reg.exe 返回非零，静默继续下一个分支
    }
  }
  return out
}

const MAX_VERSION_DIRS = 32

function compareVersionDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split(/[.-]/)
  const pb = b.replace(/^v/i, '').split(/[.-]/)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i] ?? ''
    const sb = pb[i] ?? ''
    if (sa === sb) continue
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return nb - na
    } else if (sa === '') {
      return !Number.isNaN(nb) ? 1 : -1
    } else if (sb === '') {
      return !Number.isNaN(na) ? -1 : 1
    } else if (!Number.isNaN(na)) {
      return -1
    } else if (!Number.isNaN(nb)) {
      return 1
    } else {
      return sb.localeCompare(sa)
    }
  }
  return b.localeCompare(a)
}

/**
 * 列出 WorkBuddy 安装根目录下的候选 `turing-sdk` 目录：
 * - 优先扫描新版多版本布局 `<root>/versions/<ver>/resources/app.asar.unpacked/native/turing-sdk`（按版本号倒序，兼容 5.13.2+）；
 * - 回退检查旧版扁平布局 `<root>/resources/app.asar.unpacked/native/turing-sdk`。
 */
export function listWorkBuddySdkCandidates(root: string): string[] {
  const candidates: string[] = []
  const versionsDir = path.join(root, 'versions')
  try {
    const st = fs.lstatSync(versionsDir)
    if (st.isDirectory() && !st.isSymbolicLink()) {
      const versionDirs = fs
        .readdirSync(versionsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink())
        .map((e) => e.name)
        .sort(compareVersionDesc)
        .slice(0, MAX_VERSION_DIRS)
      for (const ver of versionDirs) {
        candidates.push(path.join(versionsDir, ver, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk'))
      }
    }
  } catch {
    // versions 目录不存在或不可读时静默回退旧版布局
  }
  candidates.push(path.join(root, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk'))
  return candidates
}

/** 在候选安装根目录列表中查找国服 `turing-sdk`（跳过国际版 `overseas` 并兼容多版本子目录）。 */
export function resolveWorkBuddySdkFromRoots(
  roots: string[],
): { sdkDir?: string; issue: '' | 'not_found' | 'overseas_only' } {
  let foundOverseas = false
  for (const root of roots) {
    for (const dir of listWorkBuddySdkCandidates(root)) {
      if (findTuringSdkEntry(dir)) {
        if (readTuringSdkVariant(dir) === 'overseas') {
          foundOverseas = true
          continue
        }
        return { sdkDir: dir, issue: '' }
      }
    }
  }
  return { issue: foundOverseas ? 'overseas_only' : 'not_found' }
}

/**
 * 探测 Windows 本机安装的官方国服 WorkBuddy `native/turing-sdk` 目录，并返回脱敏诊断原因。
 * - 支持常见默认路径、常见自定义盘符路径及注册表自动发现；
 * - 兼容 WorkBuddy 5.13.2+ 的 `versions/<ver>/resources/...` 子目录与旧版扁平 `resources/...` 布局；
 * - 若发现国际版（`overseas`）会跳过并继续寻找国服版，全部未命中国服时返回 `overseas_only`。
 */
export function detectWindowsWorkBuddySdk(
  opts: { extraRoots?: string[]; skipRegistry?: boolean } = {},
): { sdkDir?: string; issue: '' | 'not_found' | 'overseas_only' | 'arch_unsupported' } {
  if (process.platform !== 'win32') return { issue: '' }
  if (process.arch !== 'x64') return { issue: 'arch_unsupported' }

  const roots: string[] = []
  const seenRoots = new Set<string>()
  const pushRoot = (r: string | undefined): void => {
    const trimmed = r?.trim().replace(/[\\/]+$/, '')
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seenRoots.has(key)) return
    seenRoots.add(key)
    roots.push(trimmed)
  }

  const localAppData = process.env.LOCALAPPDATA?.trim()
  const programFiles = process.env.ProgramFiles?.trim()
  const programFilesX86 = process.env['ProgramFiles(x86)']?.trim()
  if (localAppData) {
    pushRoot(path.join(localAppData, 'Programs', 'WorkBuddy'))
    pushRoot(path.join(localAppData, 'WorkBuddy'))
  }
  if (programFiles) pushRoot(path.join(programFiles, 'WorkBuddy'))
  if (programFilesX86) pushRoot(path.join(programFilesX86, 'WorkBuddy'))
  pushRoot('C:\\WorkBuddy')
  pushRoot('D:\\WorkBuddy')
  pushRoot('D:\\Program Files\\WorkBuddy')
  pushRoot('E:\\WorkBuddy')
  pushRoot('E:\\Program Files\\WorkBuddy')
  pushRoot('F:\\WorkBuddy')

  if (opts.extraRoots) {
    for (const r of opts.extraRoots) pushRoot(r)
  }
  if (!opts.skipRegistry) {
    for (const r of queryWindowsRegistryWorkBuddyRoots()) pushRoot(r)
  }

  return resolveWorkBuddySdkFromRoots(roots)
}

/** 将 POSIX 路径转换为 Wine 可见的 `Z:\...` 路径。 */
function toWinePath(p: string): string {
  return 'Z:' + path.resolve(p).replace(/\//g, '\\')
}

/** 构造在隔离 Node/Electron/Wine 子进程中取票的极简 CJS 脚本（`node -e` 下 `argv[1]` 为 sdkDir，脚本文件下为 `argv[2]`）。 */
function buildFetchScript(outJsonPath?: string, argOffset = 1): string {
  const writer = outJsonPath
    ? `fs.writeFileSync(${JSON.stringify(outJsonPath)}, payload, 'utf8');`
    : `process.stdout.write(payload);`
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "function emit(obj) { const payload = JSON.stringify(obj); " + writer + " }",
    '(async () => {',
    `  const sdkDir = process.argv[${argOffset}];`,
    `  const channel = Number(process.argv[${argOffset + 1}] || 109144);`,
    `  const product = process.argv[${argOffset + 2}] || "WorkBuddy";`,
    `  const version = process.argv[${argOffset + 3}] || "5.13.2";`,
    `  const timeoutMs = Number(process.argv[${argOffset + 4}] || 10000);`,
    '  const shim = path.join(sdkDir, "index.cjs");',
    '  const native = path.join(sdkDir, "build", "Release", "turing_sdk.node");',
    '  const entry = fs.existsSync(shim) ? shim : (fs.existsSync(native) ? native : "");',
    '  if (!entry) { emit({ ok: false, error: "missing turing-sdk entry" }); process.exit(1); }',
    '  const variantPath = path.join(sdkDir, "build", "Release", "turing-sdk-variant.json");',
    '  if (fs.existsSync(variantPath)) {',
    '    try {',
    '      const vObj = JSON.parse(fs.readFileSync(variantPath, "utf8"));',
    '      const variant = typeof vObj?.variant === "string" ? vObj.variant.trim().toLowerCase() : "";',
    '      if (variant === "overseas" && (channel === 109144 || channel === 109137)) {',
    '        emit({ ok: false, error: "SDK variant mismatch: overseas SDK cannot use domestic channel " + channel }); process.exit(1);',
    '      }',
    '      if (variant === "domestic" && (channel === 400111 || channel === 400101)) {',
    '        emit({ ok: false, error: "SDK variant mismatch: domestic SDK cannot use overseas channel " + channel }); process.exit(1);',
    '      }',
    '    } catch {}',
    '  }',
    '  const binding = require(entry);',
    '  if (typeof binding.isSupported === "function" && !binding.isSupported()) {',
    '    const why = typeof binding.getLoadError === "function" ? binding.getLoadError() : "unsupported";',
    '    emit({ ok: false, error: String(why) }); process.exit(1);',
    '  }',
    '  binding.configure(channel, product, version, false);',
    '  const pump = setInterval(() => {}, 50);',
    '  let token;',
    '  try {',
    '    token = await binding.fetchDeviceToken({ usingCachedMessage: true, includesOutdatedMessage: true, includesDeviceInfo: true, timeoutMs });',
    '  } finally {',
    '    clearInterval(pump);',
    '  }',
    '  const clean = typeof token === "string" ? token.trim() : "";',
    '  if (!clean) { emit({ ok: false, error: "empty token" }); process.exit(1); }',
    '  emit({ ok: true, token: clean });',
    '})().catch((err) => {',
    '  emit({ ok: false, error: err && err.message ? err.message : String(err) });',
    '  process.exit(1);',
    '});',
  ].join('\n')
}

/** 目录模式下按号 uid 的白名单（与 `isValidUid` 同口径），防止 `../` 等路径穿越。 */
const SAFE_UID_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/

/** 候选路径必须严格位于根目录内部（拒绝 `..` 越界与绝对路径）。 */
function isInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rootResolved = path.resolve(rootPath)
  const candidateResolved = path.resolve(candidatePath)
  const rel = path.relative(rootResolved, candidateResolved)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** 创建带 5 秒缓存（上限 256 条）的 `DEVICE_TOKEN_FILE` 文件/按号目录热读器。 */
export function createFileReader(filePath: string) {
  const cache = new Map<string, { at: number; result: DeviceTokenFileReadResult }>()
  const cacheSet = (key: string, value: { at: number; result: DeviceTokenFileReadResult }): void => {
    if (cache.has(key)) {
      cache.delete(key)
    } else if (cache.size >= FILE_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
  }
  const readOne = (uid?: string): DeviceTokenFileReadResult => {
    const now = Date.now()
    const key = uid?.trim() ?? ''
    const hit = cache.get(key)
    if (hit && now - hit.at < FILE_CACHE_TTL_MS) return hit.result

    let resolvedPath = filePath
    let isDirMode = false
    let result: DeviceTokenFileReadResult = { configured: true }
    try {
      const st = fs.statSync(filePath)
      if (st.isDirectory()) {
        isDirMode = true
        if (key !== '' && !SAFE_UID_PATTERN.test(key)) {
          result = { configured: true, perAccount: true, error: '按号 uid 非法，拒绝读取令牌文件' }
          cacheSet(key, { at: now, result })
          return result
        }
        const candidates = key !== ''
          ? [path.join(filePath, `${key}.txt`), path.join(filePath, key)]
          : [path.join(filePath, 'default.txt')]
        const found = candidates.find((p) => {
          if (!isInsideRoot(filePath, p)) return false
          try {
            fs.lstatSync(p)
            return true
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            return false
          }
        })
        if (!found) {
          result = { configured: true, perAccount: key !== '', error: key !== '' ? `缺少按号令牌文件` : '' }
          cacheSet(key, { at: now, result })
          return result
        }
        resolvedPath = found
      }
      // ⚠️ 用 lstat 而非 stat：符号链接可被指向目录外任意文件，必须显式拒绝。
      const fst = fs.lstatSync(resolvedPath)
      if (fst.isSymbolicLink()) {
        result = { configured: true, perAccount: isDirMode && key !== '', error: '令牌文件不允许是符号链接' }
      } else if (!fst.isFile()) {
        result = { configured: true, perAccount: isDirMode && key !== '', error: '令牌路径不是普通文件' }
      } else if (fst.size > FILE_MAX_BYTES) {
        result = { configured: true, perAccount: isDirMode && key !== '', error: `令牌文件过大（${fst.size} B > ${FILE_MAX_BYTES} B）` }
      } else {
        const raw = fs.readFileSync(resolvedPath, 'utf8').trim()
        if (!raw) {
          result = { configured: true, perAccount: isDirMode && key !== '', error: '令牌文件为空' }
        } else if (!isValidDeviceToken(raw)) {
          result = { configured: true, perAccount: isDirMode && key !== '', error: `令牌格式非法（需为 <=${DEVICE_TOKEN_MAX_LEN} 字节单行可见 ASCII）` }
        } else {
          result = {
            configured: true,
            perAccount: isDirMode && key !== '',
            token: raw,
            updatedAt: fst.mtimeMs,
            stale: now - fst.mtimeMs > DEVICE_TOKEN_STALE_MS,
          }
        }
      }
    } catch (err) {
      result = {
        configured: true,
        perAccount: isDirMode && key !== '',
        error: (err as NodeJS.ErrnoException).code ?? '文件读取失败',
      }
    }
    cacheSet(key, { at: now, result })
    return result
  }
  return Object.assign(readOne, { clearCache: () => cache.clear() })
}

/**
 * 组合两个文件热读器：优先 `primary`（如 Persona 按号目录），
 * 未命中有效按号令牌时再回落 `fallback`（如用户显式配置的 `DEVICE_TOKEN_FILE`）。
 * 严格按号隔离模式下，调用方 `resolveDeviceToken` 会依据 `perAccount` 拦截非按号回落。
 */
export function createCompositeFileReader(
  primary: DeviceTokenFileReader,
  fallback: DeviceTokenFileReader,
): DeviceTokenFileReader {
  const readCombined = (uid?: string): DeviceTokenFileReadResult | undefined => {
    const first = primary(uid)
    if (first && first.token && !first.error) {
      return first
    }
    const second = fallback(uid)
    if (second && second.token && !second.error) {
      return second
    }
    return second ?? first
  }
  return Object.assign(readCombined, {
    clearCache: () => {
      primary.clearCache?.()
      fallback.clearCache?.()
    },
  })
}

export interface NodeDeviceTokenRuntime {
  /** 供启动横幅展示的简明中文描述（不含任何明文令牌）。 */
  label: string
  /** 若用户显式配置了 `DEVICE_TOKEN_FILE`，暴露该 reader 供 Persona 运行时组合。 */
  envFileReader?: DeviceTokenFileReader
  /** 停机清理定时器、子进程与注册钩子。 */
  dispose: () => void
}

/** 识别当前 Node 网关宿主机运行形态，供管理面板按平台适配设备令牌引导与状态展示。 */
export function detectDeviceTokenHostRuntime(): DeviceTokenHostRuntime {
  const hint = process.env.FLR_RUNTIME_HINT?.trim().toLowerCase()
  if (hint === 'android-chroot') return 'android-chroot'
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'macos'
  if (isRunningInDocker()) return 'docker'
  if (Boolean(process.env.ANDROID_ROOT) || fs.existsSync('/system/build.prop')) {
    return 'android-chroot'
  }
  return 'linux'
}

/** 启动 Node.js 侧设备令牌运行时（文件热读 + Windows/Wine 自动刷票器）。 */
export function installNodeDeviceTokenRuntime(env: Env): NodeDeviceTokenRuntime {
  configureDeviceTokenEnv({
    staticToken: env.DEVICE_TOKEN ?? '',
    intlEnabled: parseEnabled(env.DEVICE_TOKEN_INTL, false),
    maxAgeSeconds: resolveDeviceTokenMaxAgeSeconds(env),
  })

  const filePath = env.DEVICE_TOKEN_FILE?.trim() || ''
  const envFileReader: DeviceTokenFileReader | undefined = filePath ? createFileReader(filePath) : undefined
  if (envFileReader) {
    registerDeviceTokenFileReader(envFileReader)
  } else {
    registerDeviceTokenFileReader(undefined)
  }

  const autoFlag = parseEnabled(env.DEVICE_TOKEN_AUTO, true)
  const explicitSdkDir = env.DEVICE_TOKEN_SDK_DIR?.trim() || ''
  const customNode = env.DEVICE_TOKEN_NODE?.trim() || ''
  let autoSdkDir: string | undefined
  let winSdkIssue: DeviceTokenWinSdkIssue = ''

  if (process.platform === 'win32') {
    if (filePath) {
      winSdkIssue = 'disabled_by_file'
    } else if (!autoFlag) {
      winSdkIssue = 'disabled_by_auto'
    } else if (explicitSdkDir) {
      const variantCheck = validateTuringSdkVariant(explicitSdkDir, DEFAULT_TURING_CHANNEL)
      if (!variantCheck.ok) {
        // 显式目录指向国际版 SDK 时置空 autoSdkDir，避免同时返回 sdkDetected:true 与 overseas_only 并空转重试
        autoSdkDir = undefined
        winSdkIssue = 'overseas_only'
      } else {
        autoSdkDir = explicitSdkDir
      }
    } else {
      const detected = detectWindowsWorkBuddySdk()
      autoSdkDir = detected.sdkDir
      winSdkIssue = detected.issue
    }
  } else if (autoFlag && explicitSdkDir) {
    autoSdkDir = explicitSdkDir
  }

  const canWinAutoDetect = process.platform === 'win32' && autoFlag && !explicitSdkDir && !filePath

  let timer: ReturnType<typeof setTimeout> | undefined
  let activeChild: ChildProcess | undefined
  let inflight: Promise<boolean> | undefined
  let disposed = false

  const useWine = Boolean(autoSdkDir && process.platform !== 'win32' && /\.exe$/i.test(customNode))
  const mode: DeviceTokenAutoStatus['mode'] = !autoSdkDir
    ? 'off'
    : useWine
      ? 'wine'
      : customNode
        ? 'custom-node'
        : 'win-local'

  const autoStatus: DeviceTokenAutoStatus = {
    enabled: Boolean(autoSdkDir),
    mode,
    lastAttemptAt: 0,
    lastSuccessAt: 0,
    nextAttemptAt: 0,
    lastError: '',
  }

  const scheduleNext = (delayMs: number): void => {
    if (disposed || !autoSdkDir) return
    if (timer) clearTimeout(timer)
    autoStatus.nextAttemptAt = Date.now() + delayMs
    timer = setTimeout(() => {
      void runOnce()
    }, delayMs)
    timer.unref?.()
  }

  const runOnce = async (): Promise<boolean> => {
    if (disposed) return false
    if (canWinAutoDetect) {
      if (!autoSdkDir || !findTuringSdkEntry(autoSdkDir)) {
        const detected = detectWindowsWorkBuddySdk()
        winSdkIssue = detected.issue
        if (!detected.sdkDir) {
          autoSdkDir = undefined
          autoStatus.enabled = false
          autoStatus.mode = 'off'
          autoStatus.nextAttemptAt = 0
          autoStatus.lastError = ''
          if (timer) {
            clearTimeout(timer)
            timer = undefined
          }
          return false
        }
        autoSdkDir = detected.sdkDir
        autoStatus.enabled = true
        autoStatus.mode = 'win-local'
      }
    }
    if (!autoSdkDir) return false
    if (inflight) return inflight

    const sdkDir = autoSdkDir
    inflight = (async () => {
      autoStatus.lastAttemptAt = Date.now()
      let tempDir = ''
      let tempScript = ''
      let tempOut = ''
      try {
        if (!findTuringSdkEntry(sdkDir)) {
          throw new Error('SDK 目录缺少入口文件')
        }
        const variantCheck = validateTuringSdkVariant(sdkDir, DEFAULT_TURING_CHANNEL)
        if (!variantCheck.ok) {
          throw new Error(variantCheck.error)
        }
        const rawJson = await new Promise<string>((resolve, reject) => {
          let cmd = customNode || process.execPath
          let args: string[]
          const childEnv: NodeJS.ProcessEnv = { ...process.env }

          if (useWine) {
            // Wine 管道易阻塞，改为临时脚本 + 临时输出文件。
            // ⚠️ 必须用 mkdtemp 创建 0700 随机临时目录（不再按 pid/时间戳拼可预测路径），
            // 避免同机其它用户/进程预置同名文件或软链接劫持读写。
            tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-dt-'))
            try {
              fs.chmodSync(tempDir, 0o700)
            } catch {
              // Windows 等平台可能不支持 POSIX 权限位，忽略
            }
            tempScript = path.join(tempDir, 'fetch.cjs')
            tempOut = path.join(tempDir, 'out.json')
            fs.writeFileSync(tempScript, buildFetchScript(toWinePath(tempOut), 2), {
              encoding: 'utf8',
              mode: 0o600,
            })
            const wineCandidates = ['/usr/bin/wine64', '/usr/lib/wine/wine64', '/usr/bin/wine']
            cmd = wineCandidates.find((p) => fs.existsSync(p)) ?? 'wine64'
            childEnv.WINEDEBUG = '-all'
            args = [
              customNode,
              toWinePath(tempScript),
              toWinePath(sdkDir),
              String(DEFAULT_TURING_CHANNEL),
              DEFAULT_TURING_PRODUCT,
              CLIENT_VERSION,
              '10000',
            ]
          } else {
            // 若指定的是 WorkBuddy.exe（Electron 主程序），附加 ELECTRON_RUN_AS_NODE=1
            if (/workbuddy.*\.exe$/i.test(path.basename(cmd))) {
              childEnv.ELECTRON_RUN_AS_NODE = '1'
            }
            args = [
              '-e',
              buildFetchScript(),
              sdkDir,
              String(DEFAULT_TURING_CHANNEL),
              DEFAULT_TURING_PRODUCT,
              CLIENT_VERSION,
              '10000',
            ]
          }

          let stdout = ''
          let stderr = ''
          const child = spawn(cmd, args, {
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
          activeChild = child

          const killTimer = setTimeout(() => {
            try {
              child.kill('SIGTERM')
            } catch {
              // ignore
            }
            reject(new Error('turing-sdk 取票子进程超时'))
          }, AUTO_CHILD_TIMEOUT_MS)
          killTimer.unref?.()

          child.stdout?.on('data', (chunk: Buffer) => {
            if (stdout.length < CHILD_OUT_MAX_BYTES) stdout += chunk.toString('utf8')
          })
          child.stderr?.on('data', (chunk: Buffer) => {
            if (stderr.length < 2_048) stderr += chunk.toString('utf8')
          })
          child.on('error', (err) => {
            clearTimeout(killTimer)
            activeChild = undefined
            reject(err)
          })
          child.on('close', (code) => {
            clearTimeout(killTimer)
            activeChild = undefined
            if (useWine && tempOut) {
              // 读取 Wine 结果文件前同样校验：必须是普通文件（拒绝符号链接）且大小受限。
              try {
                const outStat = fs.lstatSync(tempOut)
                if (outStat.isFile() && !outStat.isSymbolicLink() && outStat.size <= CHILD_OUT_MAX_BYTES) {
                  const fileOut = fs.readFileSync(tempOut, 'utf8')
                  if (fileOut.trim()) {
                    resolve(fileOut.trim())
                    return
                  }
                }
              } catch {
                // 结果文件不存在或不可读：继续走 stdout / 退出码分支
              }
            }
            if (code !== 0 && !stdout.trim()) {
              reject(new Error(stderr.trim() || `exit code ${code}`))
              return
            }
            resolve(stdout.trim())
          })
        })

        if (disposed) return false
        const parsed = JSON.parse(rawJson) as { ok?: boolean; token?: string; error?: string }
        if (!parsed.ok || !parsed.token) {
          throw new Error(parsed.error || 'SDK 未返回有效令牌')
        }
        const pushed = pushDeviceToken(parsed.token, {
          ttlSeconds: AUTO_TOKEN_TTL_SECONDS,
          source: 'auto',
        })
        if (!pushed.ok) {
          throw new Error(pushed.error)
        }
        autoStatus.lastSuccessAt = Date.now()
        autoStatus.lastError = ''
        scheduleNext(AUTO_REFRESH_INTERVAL_MS)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // Windows 自动探测模式下若原目录失效，允许重新探测或回落未就绪状态，避免永久锁死旧路径
        if (canWinAutoDetect) {
          const redetected = detectWindowsWorkBuddySdk()
          winSdkIssue = redetected.issue
          if (!redetected.sdkDir) {
            autoSdkDir = undefined
            autoStatus.enabled = false
            autoStatus.mode = 'off'
            autoStatus.nextAttemptAt = 0
            autoStatus.lastError = ''
            if (timer) {
              clearTimeout(timer)
              timer = undefined
            }
            return false
          }
          if (redetected.sdkDir !== autoSdkDir) {
            autoSdkDir = redetected.sdkDir
            autoStatus.enabled = true
            autoStatus.mode = 'win-local'
          }
        }
        // 不在定时器的长期状态中保存子进程的异常原文。
        autoStatus.lastError = classifyDeviceTokenAutoError(msg)
        scheduleNext(AUTO_RETRY_INTERVAL_MS)
        return false
      } finally {
        inflight = undefined
        if (tempDir) {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true })
          } catch {
            // ignore
          }
        }
      }
    })()

    return inflight
  }

  if (autoSdkDir || canWinAutoDetect) {
    registerDeviceTokenAutoController({
      getStatus: () => ({ ...autoStatus }),
      triggerRefresh: runOnce,
    })
    if (autoSdkDir) {
      // 启动立即后台取第一枚令牌（不阻塞 HTTP 监听）
      void runOnce()
    }
  } else {
    registerDeviceTokenAutoController(undefined)
  }

  const hostRuntime = detectDeviceTokenHostRuntime()
  registerDeviceTokenHostInfo(() => ({
    runtime: hostRuntime,
    canAutoDetectWin: canWinAutoDetect,
    sdkDetected: Boolean(autoSdkDir),
    ...(winSdkIssue ? { sdkIssue: winSdkIssue } : {}),
  }))

  const label = filePath
    ? `文件热读${autoSdkDir ? ` + 自动供给 (${mode})` : ''}`
    : autoSdkDir
      ? mode === 'win-local'
        ? '本机国服 WorkBuddy 自动探测'
        : `内置自动供给 (${mode})`
      : env.DEVICE_TOKEN?.trim()
        ? '静态环境变量'
        : winSdkIssue === 'overseas_only'
          ? '检测到国际版 WorkBuddy（overseas SDK），无法用于国内版；请安装国服官网版 www.workbuddy.cn'
          : winSdkIssue === 'arch_unsupported'
            ? '当前 Node 架构不支持加载 x64 图灵盾 SDK（请改用 x64 版 Node.js）'
            : canWinAutoDetect
              ? '未检测到国服 WorkBuddy（安装 www.workbuddy.cn 客户端即可免配置自动刷票，无需打开/登录）'
              : '未配置（可在面板推送或配置 DEVICE_TOKEN_FILE）'

  return {
    label,
    envFileReader,
    dispose: () => {
      if (disposed) return
      disposed = true
      configureDeviceTokenEnv({ staticToken: '', intlEnabled: false, maxAgeSeconds: 0 })
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (activeChild) {
        try {
          activeChild.kill('SIGTERM')
        } catch {
          // ignore
        }
        activeChild = undefined
      }
      registerDeviceTokenFileReader(undefined)
      registerDeviceTokenAutoController(undefined)
      registerDeviceTokenHostInfo(undefined)
      clearDeviceToken({ all: true })
    },
  }
}
