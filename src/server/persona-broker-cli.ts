/**
 * 三端通用按账号独立设备令牌供给器 CLI（Node 运行时，纯本地文件输出，绝不 HTTP 推送）。
 *
 * 适用三端：Linux 服务器 / 安卓 chroot Linux / Windows 本机。
 * 用法（构建后）：
 *   node dist/persona-broker.mjs --state-file /path/personas.json --out-dir /path/tokens --uids uid1,uid2
 *   # 或使用 uids 文件（一行一个国内版 uid）：
 *   node dist/persona-broker.mjs --state-file ... --out-dir ... --uids-file /path/uids.txt
 *
 * 网关侧接入（三端相同）：将环境变量 `DEVICE_TOKEN_FILE` 设为 `--out-dir` 的目录路径，
 * 网关现有的按号文件热读（createFileReader）会自动按 `<bareUid>.txt` 为每个账号注入各自的 X-Device-Token。
 */

import path from 'node:path'
import fs from 'node:fs'
import { TuringPersonaBroker } from './turing-persona-broker.js'

interface CliArgs {
  stateFile: string
  outDir: string
  uids: string[]
  intervalMs: number
  proxy?: string
  independentK28: boolean
}

function printHelpAndExit(): never {
  process.stdout.write([
    '按账号独立设备令牌供给器（纯协议，本地文件输出，绝不推送到网关）',
    '',
    '参数：',
    '  --state-file <path>     persona 与专属 K28 持久化状态文件路径（必填）',
    '  --out-dir <path>        按号令牌 <uid>.txt 输出目录（必填；设为网关 DEVICE_TOKEN_FILE）',
    '  --uids <a,b,c>          逗号分隔的国内版账号 uid 列表',
    '  --uids-file <path>      或从文本文件读取（每行一个 uid，支持 # 注释）',
    '  --interval-ms <n>       本地重签刷新周期毫秒数（默认 180000 = 180 秒）',
    '  --proxy <url>           请求图灵接口使用的 HTTP 代理 URL（默认直连）',
    '  --no-auto-k28           关闭每账号独立 K28 申领（退回模板自带 K28，不推荐）',
    '  --help                  显示本帮助',
    '',
  ].join('\n'))
  process.exit(0)
}

function parseArgs(argv: string[]): CliArgs {
  const map = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? ''
    if (a === '--help' || a === '-h') printHelpAndExit()
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { map.set(a.slice(2), next); i++ }
    else map.set(a.slice(2), '1')
  }
  const stateFile = map.get('state-file') || ''
  const outDir = map.get('out-dir') || ''
  const uidsRaw = map.get('uids') || ''
  const uidsFile = map.get('uids-file') || ''
  if (!stateFile || !outDir || (!uidsRaw && !uidsFile)) {
    throw new Error('缺少必填参数：--state-file、--out-dir 以及 --uids 或 --uids-file（用 --help 查看帮助）')
  }
  const uids = new Set<string>()
  for (const u of uidsRaw.split(',')) if (u.trim()) uids.add(u.trim())
  if (uidsFile) {
    for (const line of fs.readFileSync(uidsFile, 'utf8').split(/\r?\n/)) {
      const s = line.trim()
      if (s && !s.startsWith('#')) uids.add(s)
    }
  }
  if (uids.size === 0) throw new Error('账号列表为空')
  const intervalMsRaw = map.get('interval-ms')
  const intervalMs = intervalMsRaw ? Number(intervalMsRaw) : 180_000
  if (!Number.isFinite(intervalMs) || intervalMs < 30_000) throw new Error('interval-ms 必须 >= 30000（建议默认 180000）')
  return {
    stateFile: path.resolve(stateFile),
    outDir: path.resolve(outDir),
    uids: Array.from(uids),
    intervalMs: Math.floor(intervalMs),
    proxy: map.get('proxy') || undefined,
    independentK28: map.get('no-auto-k28') !== '1',
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  let dispatcher: unknown
  if (args.proxy) {
    try {
      const mod = await import('undici')
      dispatcher = new mod.ProxyAgent(args.proxy)
    } catch (e) {
      throw new Error('指定了 --proxy 但无法加载项目自带的 undici 依赖，请在仓库根目录运行（或先安装 undici）。')
    }
  }

  const broker = new TuringPersonaBroker({
    stateFile: args.stateFile,
    outDir: args.outDir,
    refreshIntervalMs: args.intervalMs,
    independentDeviceId: args.independentK28,
    dispatcher,
  })

  const runRound = async () => {
    const t0 = Date.now()
    const results = await broker.ensureTokens(args.uids)
    const okCount = results.filter(r => r.ok).length
    const actions = results.map(r => `${r.uid}:${r.ok ? r.action : 'FAIL(' + (r.error ?? '') + ')'}`).join(', ')
    // 只输出脱敏摘要（uid/状态/数量/耗时），绝不输出 token 正文
    process.stdout.write(`[${new Date().toISOString()}] 本轮完成：成功 ${okCount}/${results.length}，耗时 ${Date.now() - t0}ms -> ${actions}\n`)
  }

  process.stdout.write(`设备令牌按号供给器已启动（纯本地写文件，不推送网络）\n  状态文件: ${args.stateFile}\n  输出目录: ${args.outDir}\n  账号数: ${args.uids.length}，刷新周期: ${args.intervalMs}ms\n`)
  await runRound()

  let stopped = false
  const handle = broker.startPeriodic(() => args.uids, (round) => {
    const okCount = round.filter(r => r.ok).length
    const summary = round.map(r => `${r.uid}:${r.ok ? r.action : 'FAIL'}`).join(', ')
    process.stdout.write(`[${new Date().toISOString()}] 周期刷新完成：成功 ${okCount}/${round.length} -> ${summary}\n`)
  }, { immediate: false })
  // 保持事件循环存活（startPeriodic 内部定时器 unref）
  const keepAlive = setInterval(() => {}, 60_000)
  const shutdown = () => {
    if (stopped) return
    stopped = true
    handle.stop()
    clearInterval(keepAlive)
    process.stdout.write('收到退出信号，已停止按号令牌供给器。\n')
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch(e => {
  process.stderr.write(`启动失败: ${e instanceof Error ? e.message : String(e)}\n`)
  process.exit(1)
})
