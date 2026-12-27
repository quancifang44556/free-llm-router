#!/usr/bin/env node
/**
 * 构建「ARM64 Linux / 安卓 chroot Ubuntu 24.04」预置发布包（纯 Node 实现，跨平台可构建）。
 *
 * 为什么单独打 `.tar.gz` 而不是普通 zip：
 * - `.tar.gz` 原生保留 Unix 0755 可执行权限位（解压后无需手动 chmod +x `.sh`）；
 * - 安卓 chroot / Termux 用户习惯使用 `tar -xzf` 一键解压到 `/opt/free-llm-router`。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const ROOT = process.cwd()
const version = String(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version).trim()
const OUT_DIR = join(ROOT, 'release-local', 'android-chroot-arm64')
const TAR_GZ_NAME = `free-llm-router-android-chroot-arm64-v${version}.tar.gz`
const TAR_GZ_PATH = join(ROOT, 'release-local', TAR_GZ_NAME)
const PREFIX = 'free-llm-router'

if (!existsSync(join(ROOT, 'dist', 'server.mjs'))) {
  console.error('❌ 缺少 dist/server.mjs，请先运行 npm run build:node')
  process.exit(1)
}

rmSync(OUT_DIR, { recursive: true, force: true })
mkdirSync(join(OUT_DIR, 'dist'), { recursive: true })
mkdirSync(join(OUT_DIR, 'scripts'), { recursive: true })

cpSync(join(ROOT, 'dist', 'server.mjs'), join(OUT_DIR, 'dist', 'server.mjs'))
cpSync(join(ROOT, 'scripts', 'bootstrap-server.mjs'), join(OUT_DIR, 'scripts', 'bootstrap-server.mjs'))

// 严格归一化为 LF 换行并赋可执行权限
const shRaw = readFileSync(join(ROOT, 'scripts', 'android-chroot', 'start-android-chroot.sh'), 'utf8').replace(/^\uFEFF/, '')
writeFileSync(join(OUT_DIR, 'start-android-chroot.sh'), shRaw.replace(/\r\n/g, '\n'), 'utf8')
writeFileSync(join(OUT_DIR, 'VERSION'), `${version}\n`, 'utf8')

const readme = `free-llm-router —— 安卓 chroot Ubuntu 24.04 / Linux ARM64 (aarch64) 专用包 v${version}
================================================================================

【适用设备】
  - Android 手机/平板：Termux chroot Ubuntu 24.04（arm64 rootfs，如 proot-distro / Linux Deploy / Andronix 等 chroot 方式）
  - ARM64 开发板：树莓派 4/5 (aarch64)、香橙派、RK3588、ARM NAS 等 Linux aarch64 设备

【快速安装（4 步）】
  1. 在 chroot / 安卓 Linux 终端（root 权限）中创建目录并解压：
       mkdir -p /opt/free-llm-router
       tar -xzf ${TAR_GZ_NAME} -C /opt/free-llm-router --strip-components=1
       cd /opt/free-llm-router

  2. 启动（首次运行会自动检测 Node；若系统只有 Ubuntu 源默认的 Node 18，会自动下载官方 Node v22.21.1 arm64 并校验 SHA-256 后装到本目录 .runtime/）：
       ./start-android-chroot.sh start

  3. 查看控制台登录口令（API_KEY）：
       cat .env | grep API_KEY
     或查看启动日志：
       ./start-android-chroot.sh logs

  4. 在手机浏览器打开：
       http://127.0.0.1:11451/panel/
     （如需局域网其他设备访问，可在 .env 中加入 HOST=0.0.0.0 后执行 ./start-android-chroot.sh restart）

【常用命令】
  ./start-android-chroot.sh start      # 后台启动（支持退出 chroot shell 后继续运行）
  ./start-android-chroot.sh stop       # 优雅停止并保存数据库
  ./start-android-chroot.sh restart    # 重启
  ./start-android-chroot.sh status     # 查看运行状态
  ./start-android-chroot.sh logs       # 查看实时日志
  ./start-android-chroot.sh install-node # 单独安装/重装官方 Node 22.21.1

【在线更新】
  本包内置 scripts/bootstrap-server.mjs 看门狗，支持在控制台「配置 → 运行态与维护 → 系统更新」
  检查新版并一键在线更新（本包不含 start-local.mjs，Linux 引擎直接原子替换 dist/server.mjs 并通过看门狗重启）。

【安卓 chroot 专属适配与避坑】
  1. DNS 自动修复：脚本每次启动会检查 /etc/resolv.conf，若为空或仅指向 127.x.x.x 会自动补充公网 DNS
     （原文件备份为 /etc/resolv.conf.bak-flr）。可用环境变量 FLR_DNS_SERVERS="8.8.8.8 1.1.1.1" 自定义。
  2. 严禁放在 /sdcard：脚本会拒绝在 /sdcard、/storage/emulated 路径启动，因为 FUSE 不支持 SQLite WAL 锁与原子替换。
     请务必放在 chroot 根文件系统内部目录（如 /opt/free-llm-router）。
  3. 安卓 12+ 后台杀子进程（Phantom Process Killer）：部分系统会杀掉脱离 shell 的进程。
     若 Termux 切后台后服务停止，可在安卓「开发者选项」关闭「停用子进程限制」，或执行：
       adb shell "settings put global settings_enable_monitor_phantom_procs false"
     并使用真 chroot（非 proot）以避开 seccomp 限制。
  4. 国内 Buddy 设备令牌（重要）：
     - 国内版 Buddy 需要官方 v3: 设备令牌并**每 3–4 分钟持续刷新**（只推一次几天后会陈旧），
       令牌来自官方桌面版 WorkBuddy 的 native/turing-sdk（官方无 Linux/ARM 原生库）。
     - 在任意一台已安装官方 WorkBuddy 的 Windows 电脑上，用普通版本地包 scripts/device-token/generate.cjs
       每 3–4 分钟定时执行一次远程推送（目标地址填本手机局域网 IP，需先把本包 .env 的 HOST 设为 0.0.0.0 并重启）：
         node generate.cjs --sdk "C:\\Users\\<你>\\AppData\\Local\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\native\\turing-sdk" ^
           --push "http://<手机IP>:11451" --api-key "<本机主密钥>" --ttl 900
     - 国际版 WorkBuddy 与其余 21 家渠道完全不需要此令牌，ARM 上直接满血可用。

所有数据保存在本目录的 .env 与 data/router.db，升级与备份请同时保留这两个位置。
`

writeFileSync(join(OUT_DIR, 'README-ANDROID-CHROOT.txt'), readme, 'utf8')

// 纯 Node 构造 ustar 归档（支持 prefix 字段，完整支持目录与 0755/0644 权限位）
const entries = [
  { name: `${PREFIX}/`, isDir: true, mode: 0o755, data: Buffer.alloc(0) },
  { name: `${PREFIX}/dist/`, isDir: true, mode: 0o755, data: Buffer.alloc(0) },
  { name: `${PREFIX}/scripts/`, isDir: true, mode: 0o755, data: Buffer.alloc(0) },
  { name: `${PREFIX}/dist/server.mjs`, isDir: false, mode: 0o644, data: readFileSync(join(OUT_DIR, 'dist', 'server.mjs')) },
  { name: `${PREFIX}/scripts/bootstrap-server.mjs`, isDir: false, mode: 0o644, data: readFileSync(join(OUT_DIR, 'scripts', 'bootstrap-server.mjs')) },
  { name: `${PREFIX}/start-android-chroot.sh`, isDir: false, mode: 0o755, data: readFileSync(join(OUT_DIR, 'start-android-chroot.sh')) },
  { name: `${PREFIX}/VERSION`, isDir: false, mode: 0o644, data: readFileSync(join(OUT_DIR, 'VERSION')) },
  { name: `${PREFIX}/README-ANDROID-CHROOT.txt`, isDir: false, mode: 0o644, data: readFileSync(join(OUT_DIR, 'README-ANDROID-CHROOT.txt')) },
]

function octal(val, len) {
  return Buffer.from(val.toString(8).padStart(len - 1, '0') + '\0', 'ascii')
}

function tarHeader(name, size, mode, typeflag) {
  const h = Buffer.alloc(512, 0)
  const enc = Buffer.from(name, 'utf8')
  if (enc.length > 100) throw new Error('tar 文件名超过 100 字节限制: ' + name)
  enc.copy(h, 0)
  octal(mode, 8).copy(h, 100)
  octal(0, 8).copy(h, 108)
  octal(0, 8).copy(h, 116)
  octal(size, 12).copy(h, 124)
  octal(Math.floor(Date.now() / 1000), 12).copy(h, 136)
  h.fill(0x20, 148, 156) // checksum 区域先填空格
  h[156] = typeflag.charCodeAt(0)
  Buffer.from('ustar\0', 'ascii').copy(h, 257)
  Buffer.from('00', 'ascii').copy(h, 263)
  Buffer.from('root', 'ascii').copy(h, 265)
  Buffer.from('root', 'ascii').copy(h, 297)
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += h[i]
  Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(h, 148)
  return h
}

const chunks = []
for (const e of entries) {
  chunks.push(tarHeader(e.name, e.data.length, e.mode, e.isDir ? '5' : '0'))
  if (e.data.length > 0) {
    chunks.push(e.data)
    const pad = (512 - (e.data.length % 512)) % 512
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0))
  }
}
chunks.push(Buffer.alloc(1024, 0)) // EOA 双 512 零块

const tarBuf = Buffer.concat(chunks)
const gzBuf = gzipSync(tarBuf, { level: 9 })
writeFileSync(TAR_GZ_PATH, gzBuf)
console.log(`✅ ARM64 / 安卓 chroot 发布包已生成：${TAR_GZ_PATH}（${(gzBuf.length / 1024).toFixed(1)} KiB）`)
