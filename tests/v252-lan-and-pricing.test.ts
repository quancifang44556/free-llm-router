import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isIpAllowedByLanAcl, normalizeRemoteIp, parseLanAllowCidr } from '../src/server/lan-acl.js'
import { startServer } from '../src/server/index.js'
import { APP_VERSION } from '../src/version.js'
import { listLanIpv4Addresses, resolveLaunchConfig } from '../start-local.mjs'
import {
  USD_TO_CNY,
  estimateModelOfficialCostUsd,
  fmtOfficialMoney,
  lookupOfficialPrice,
  normalizeModelIdForPricing,
  summarizeOfficialCost,
} from '../web/src/lib/official-pricing.js'

test('lan-acl: 空配置默认 allow_all', () => {
  const acl = parseLanAllowCidr('')
  assert.equal(acl.mode, 'allow_all')
  assert.equal(isIpAllowedByLanAcl('8.8.8.8', acl), true)
  assert.equal(isIpAllowedByLanAcl('2001:4860:4860::8888', acl), true)
})

test('lan-acl: private 放行私有与回环，拒绝公网 IPv4/IPv6', () => {
  const acl = parseLanAllowCidr('private')
  assert.equal(acl.mode, 'rules')
  assert.equal(isIpAllowedByLanAcl('127.0.0.1', acl), true)
  assert.equal(isIpAllowedByLanAcl('::1', acl), true)
  assert.equal(isIpAllowedByLanAcl('10.20.30.40', acl), true)
  assert.equal(isIpAllowedByLanAcl('172.16.0.1', acl), true)
  assert.equal(isIpAllowedByLanAcl('172.31.255.254', acl), true)
  assert.equal(isIpAllowedByLanAcl('192.168.2.88', acl), true)
  assert.equal(isIpAllowedByLanAcl('100.64.10.5', acl), true)
  assert.equal(isIpAllowedByLanAcl('169.254.12.34', acl), true)
  assert.equal(isIpAllowedByLanAcl('fd00::1234', acl), true)
  assert.equal(isIpAllowedByLanAcl('fe80::1%eth0', acl), true)

  // 公网地址必须拒绝
  assert.equal(isIpAllowedByLanAcl('172.32.0.1', acl), false)
  assert.equal(isIpAllowedByLanAcl('8.8.8.8', acl), false)
  assert.equal(isIpAllowedByLanAcl('1.1.1.1', acl), false)
  assert.equal(isIpAllowedByLanAcl('2001:4860:4860::8888', acl), false)
})

test('lan-acl: 自定义 CIDR、IPv4-mapped IPv6 与 zone 归一化', () => {
  assert.equal(normalizeRemoteIp('::ffff:192.168.2.15'), '192.168.2.15')
  assert.equal(normalizeRemoteIp('::ffff:c0a8:020f'), '192.168.2.15')
  assert.equal(normalizeRemoteIp('[fe80::1%eth0]'), 'fe80::1')

  const acl = parseLanAllowCidr('192.168.2.0/24, ::ffff:10.0.0.0/120')
  assert.equal(isIpAllowedByLanAcl('192.168.2.10', acl), true)
  assert.equal(isIpAllowedByLanAcl('::ffff:192.168.2.10', acl), true)
  assert.equal(isIpAllowedByLanAcl('::ffff:c0a8:020a', acl), true)
  assert.equal(isIpAllowedByLanAcl('192.168.3.10', acl), false)
  assert.equal(isIpAllowedByLanAcl('::ffff:8.8.8.8', acl), false)
  assert.equal(isIpAllowedByLanAcl('10.0.0.200', acl), true)
  assert.equal(isIpAllowedByLanAcl('10.0.1.1', acl), false)
  // 本机回环始终豁免
  assert.equal(isIpAllowedByLanAcl('127.0.0.1', acl), true)
  assert.equal(isIpAllowedByLanAcl('::1', acl), true)
})

test('lan-acl: 全部条目无效时 fail-closed 仅放行回环', () => {
  const acl = parseLanAllowCidr('not-an-ip, 999.999.0.0/24, 192.168.1.0/99, 192.168.01.1')
  assert.equal(acl.mode, 'deny_non_loopback')
  assert.equal(acl.invalidEntries.length, 4)
  assert.equal(isIpAllowedByLanAcl('127.0.0.1', acl), true)
  assert.equal(isIpAllowedByLanAcl('::1', acl), true)
  assert.equal(isIpAllowedByLanAcl('192.168.1.5', acl), false)
  assert.equal(isIpAllowedByLanAcl('8.8.8.8', acl), false)
})

test('startServer: LAN ACL 豁免回环并真实拦截非白名单请求', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-v252-acl-'))
  const dbPath = path.join(tmpDir, 'router.db')
  const started = startServer({
    port: 0,
    host: '127.0.0.1',
    databasePath: dbPath,
    autoCron: false,
    warmStartBalance: false,
    lanAllowCidr: '192.168.250.0/24',
  })
  try {
    await new Promise<void>((resolve) => started.server.once('listening', () => resolve()))
    const addr = started.server.address()
    assert.ok(addr && typeof addr === 'object')
    const url = `http://127.0.0.1:${addr.port}/version`

    const okRes = await fetch(url)
    assert.equal(okRes.status, 200)
    const okBody = await okRes.json() as { version: string }
    assert.equal(okBody.version, APP_VERSION)

    // 即使伪造 X-Forwarded-For，也只依据真实 TCP remoteAddress 校验（此处本机回环仍允许，
    // 非回环拦截由上方单测与 HTTP handler emit 直接覆盖）
    const xffRes = await fetch(url, { headers: { 'x-forwarded-for': '8.8.8.8' } })
    assert.equal(xffRes.status, 200)

    // 通过伪造 socket.remoteAddress 的合成请求直接验证 HTTP 入口返回 403 forbidden_lan_ip
    let writtenStatus = 0
    let writtenBody = ''
    const fakeReq: any = {
      url: '/version',
      method: 'GET',
      headers: { host: '127.0.0.1', 'x-forwarded-for': '192.168.250.10' },
      socket: { remoteAddress: '203.0.113.5' },
      on() {},
    }
    const fakeRes: any = {
      writeHead(code: number) { writtenStatus = code },
      end(chunk: string) { writtenBody = chunk },
    }
    started.server.emit('request', fakeReq, fakeRes)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(writtenStatus, 403)
    const errJson = JSON.parse(writtenBody)
    assert.equal(errJson.error, 'forbidden_lan_ip')
  } finally {
    started.server.closeAllConnections?.()
    await new Promise<void>((resolve) => started.server.close(() => resolve()))
    started.runtime.db.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('start-local: --lan 自动绑定 0.0.0.0 且默认 private ACL', () => {
  const cfg = resolveLaunchConfig(['--lan'], {}, {})
  assert.equal(cfg.ok, true)
  if (!cfg.ok) return
  assert.equal(cfg.lanMode, true)
  assert.equal(cfg.host, '0.0.0.0')
  assert.equal(cfg.lanAllowCidr, 'private')

  // 尊重用户自定义的 LAN_ALLOW_CIDR 和 --host
  const custom = resolveLaunchConfig(
    ['--lan', '--host', '192.168.2.5'],
    {},
    { LAN_ALLOW_CIDR: '192.168.2.0/24' },
  )
  assert.equal(custom.ok, true)
  if (!custom.ok) return
  assert.equal(custom.host, '192.168.2.5')
  assert.equal(custom.lanAllowCidr, '192.168.2.0/24')

  // --lan --host=（空串）不得吞掉 --lan
  const emptyHost = resolveLaunchConfig(['--lan', '--host='], {}, {})
  assert.equal(emptyHost.ok, true)
  if (!emptyHost.ok) return
  assert.equal(emptyHost.host, '0.0.0.0')
  assert.equal(emptyHost.lanAllowCidr, 'private')
})

test('start-local: listLanIpv4Addresses 物理网卡优先并过滤回环/链路本地', () => {
  const mockIfaces = {
    Loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.25.16.1', internal: false }],
    Clash: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    WLAN: [
      { family: 'IPv4', address: '192.168.2.18', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
    ],
    '以太网': [
      { family: 'IPv4', address: '169.254.10.20', internal: false },
      { family: 'IPv4', address: '192.168.2.19', internal: false },
    ],
  }
  const addrs = listLanIpv4Addresses(mockIfaces as any)
  assert.deepEqual(
    addrs.map((x: { address: string; virtual: boolean }) => [x.address, x.virtual]),
    [
      ['192.168.2.18', false],
      ['192.168.2.19', false],
      ['172.25.16.1', true],
      ['198.18.0.1', true],
    ],
  )
})

test('official-pricing: 模型归一化、精确边界匹配与覆盖率汇总', () => {
  assert.equal(normalizeModelIdForPricing('workbuddy/claude-opus-4.6-thinking'), 'claude-opus-4-6')
  assert.equal(normalizeModelIdForPricing('openrouter/anthropic/claude-sonnet-4-20250514'), 'claude-sonnet-4')
  assert.equal(normalizeModelIdForPricing('deepseek/deepseek-r1-0528'), 'deepseek-r1')
  assert.equal(normalizeModelIdForPricing('raccoon/sn-deepseek-v4-1-flash-1214'), 'deepseek-v4-1-flash')
  assert.equal(normalizeModelIdForPricing('workbuddy/hy4flash-free'), 'hy4flash')
  assert.equal(normalizeModelIdForPricing('mcp:web_search'), '')

  // 2027-01 真实线上模型名全覆盖断言
  assert.equal(lookupOfficialPrice('workbuddy/hy4flash-free')?.label, 'Hunyuan HY4 Flash')
  assert.equal(lookupOfficialPrice('loomy/Hy4-Flash')?.label, 'Hunyuan HY4 Flash')
  assert.equal(lookupOfficialPrice('workbuddy/kimi-k3.2-flash')?.label, 'Kimi K3.2 Flash')
  assert.equal(lookupOfficialPrice('workbuddy/kimi-k3')?.label, 'Kimi K3 / K3.1')
  assert.equal(lookupOfficialPrice('raccoon/sn-kimi-k3-1-pro')?.label, 'Kimi K3.1 Pro')
  assert.equal(lookupOfficialPrice('workbuddy/deepseek-v4.1-flash')?.label, 'DeepSeek V4/V4.1 Flash')
  assert.equal(lookupOfficialPrice('workbuddy/deepseek-v4.1-flash-sg')?.label, 'DeepSeek V4/V4.1 Flash')
  assert.equal(lookupOfficialPrice('raccoon/sn-deepseek-v4-1-flash-1214')?.label, 'DeepSeek V4/V4.1 Flash')
  assert.equal(lookupOfficialPrice('loomy/deepseek-v4.1-flash-1214')?.label, 'DeepSeek V4/V4.1 Flash')
  assert.equal(lookupOfficialPrice('croli/claude-opus-5.5')?.label, 'Claude Opus 5 / 5.5')
  assert.equal(lookupOfficialPrice('zcode/GLM-5.4')?.label, 'GLM-5.x')
  assert.equal(lookupOfficialPrice('buddy/glm-5.3-flash')?.label, 'GLM-5.3 Flash')
  assert.equal(lookupOfficialPrice('minimax/MiniMax-M3')?.label, 'MiniMax M3')
  assert.equal(lookupOfficialPrice('minimax/MiniMax-M3.1-Flash')?.label, 'MiniMax M3.1 Flash')
  assert.equal(lookupOfficialPrice('raccoon/sn-minimax-m4')?.label, 'MiniMax M4')
  assert.equal(lookupOfficialPrice('doubaowork/seed-lite-7b')?.label, 'Doubao Seed Lite')

  // 边界匹配：gpt-5-mini / o1-mini / o3-pro / gpt-5-pro / glm-4.5-flash 各自精准命中；未收录变体拒绝误套父价
  assert.equal(lookupOfficialPrice('gpt-5-mini')?.label, 'GPT-5 mini')
  assert.equal(lookupOfficialPrice('gpt-5-pro')?.label, 'GPT-5 Pro')
  assert.equal(lookupOfficialPrice('gpt-5')?.label, 'GPT-5')
  assert.equal(lookupOfficialPrice('o1-mini')?.label, 'o1-mini')
  assert.equal(lookupOfficialPrice('o3-pro')?.label, 'o3-pro')
  assert.equal(lookupOfficialPrice('glm-4.5-flash')?.label, 'GLM Flash')
  assert.equal(lookupOfficialPrice('gemini-2.5-flash-lite')?.label, 'Gemini Flash-Lite')
  assert.equal(lookupOfficialPrice('gemini-2.5-flash')?.label, 'Gemini Flash')
  assert.equal(lookupOfficialPrice('deepseek-r1-0528')?.label, 'DeepSeek R1')
  assert.equal(lookupOfficialPrice('buddy/auto'), null)
  assert.equal(lookupOfficialPrice('mcp:web_search'), null)
  assert.equal(lookupOfficialPrice('deepseek-r1-distill-qwen-7b'), null)
  assert.equal(lookupOfficialPrice('claude-opus-4.7'), null)
  // 未收录模型必须返回 null
  assert.equal(lookupOfficialPrice('my-mystery-local-model-99b'), null)
  assert.equal(estimateModelOfficialCostUsd('my-mystery-local-model-99b', 1_000_000, 1_000_000), null)

  // 精准费用计算：Claude Sonnet 4 ($3 / $15 per 1M)
  const sonnetUsd = estimateModelOfficialCostUsd('claude-sonnet-4-thinking', 1_000_000, 200_000)
  assert.ok(sonnetUsd !== null && Math.abs(sonnetUsd - 6.0) < 1e-9)

  // 0 Token 媒体/工具调用不得计入 totalModels 分母
  const summary = summarizeOfficialCost([
    { model: 'claude-sonnet-4', inputTokens: 1_000_000, outputTokens: 200_000 },
    { model: 'unknown-xyz', inputTokens: 300_000, outputTokens: 0 },
    { model: 'kling-video-v3', inputTokens: 0, outputTokens: 0 },
    { model: 'mcp:web_search', inputTokens: 0, outputTokens: 0 },
  ])
  assert.equal(summary.matchedModels, 1)
  assert.equal(summary.totalModels, 2)
  assert.equal(summary.coveredTokens, 1_200_000)
  assert.equal(summary.totalTokens, 1_500_000)
  assert.deepEqual(summary.unmatchedModels, ['unknown-xyz'])

  assert.equal(fmtOfficialMoney(0, 'usd'), '$0.00')
  assert.equal(fmtOfficialMoney(0, 'cny'), '¥0.00')
  assert.equal(fmtOfficialMoney(0.001, 'usd'), '<$0.01')
  assert.equal(fmtOfficialMoney(0.001, 'cny'), '<¥0.01')
  assert.equal(fmtOfficialMoney(10, 'usd'), '$10.00')
  assert.equal(fmtOfficialMoney(10, 'cny'), `¥${(10 * USD_TO_CNY).toFixed(2)}`)
  assert.equal(fmtOfficialMoney(Number.MAX_VALUE, 'cny'), '¥0.00')
})
