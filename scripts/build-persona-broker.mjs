#!/usr/bin/env node
/**
 * 构建三端通用按账号独立设备令牌供给器 CLI（打包为单文件 ESM，便于拷到 Linux VPS / chroot / Windows 直接 node 运行）。
 *
 * 用法：
 *   node scripts/build-persona-broker.mjs [--out <输出路径>]
 * 默认输出：<仓库>/release-local/persona-tools/persona-broker.mjs
 */
import { buildSync } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
let outFile = path.join(ROOT, 'release-local', 'persona-tools', 'persona-broker.mjs')
const oi = args.indexOf('--out')
if (oi >= 0 && args[oi + 1]) outFile = path.resolve(args[oi + 1])

fs.mkdirSync(path.dirname(outFile), { recursive: true })
buildSync({
  entryPoints: [path.join(ROOT, 'src', 'server', 'persona-broker-cli.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['undici'],
  outfile: outFile,
  logLevel: 'warning',
})

process.stdout.write(`persona broker CLI 构建完成: ${outFile} (${fs.statSync(outFile).size} bytes)\n`)
