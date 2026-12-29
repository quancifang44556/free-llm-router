/**
 * v2.3.16 回归单测：
 * - `X-Device-Token` 5 层解析优先级、64 KiB 可见 ASCII 校验、域隔离与管理 API
 * - CN `5.13.2` / GL `5.13.4` 真机头体（`X-Auth-Method`/`X-Userinfo`/`X-Agent-Core`/`X-Feature-Module`、8 段 `baggage`）
 * - `injectBuddyClientExtras`（`cache_retention` / `reasoning_summary` / `extra_vars`）
 * - `src/upstream/device-token.ts` 纯 Web Standard 零 `node:*` 门禁
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { injectBuddyClientExtras } from '../src/gateway/payload.ts'
import {
  clearDeviceToken,
  configureDeviceTokenEnv,
  DEVICE_TOKEN_MAX_LEN,
  getDeviceTokenStatus,
  isValidDeviceToken,
  pushDeviceToken,
  registerDeviceTokenFileReader,
  resetDeviceTokenStateForTests,
  resolveDeviceToken,
} from '../src/upstream/device-token.ts'
import { refreshCredential } from '../src/upstream/auth.ts'
import {
  billingHeaders,
  buildUserinfoHeader,
  catalogHeaders,
  CLIENT_VERSION,
  desktopHeaders,
  INTL_CLI_VERSION,
  INTL_DESKTOP_VERSION,
  referenceChatHeaders,
} from '../src/upstream/headers.ts'

test('v2.3.16 src/upstream/device-token.ts 保持纯 Web Standard（零 node:* / Buffer / process）', () => {
  const src = readFileSync('src/upstream/device-token.ts', 'utf8')
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(codeOnly, /from\s+['"]node:/)
  assert.doesNotMatch(codeOnly, /\bBuffer\b/)
  assert.doesNotMatch(codeOnly, /\bprocess\.env\b/)
})

test('v2.3.16 isValidDeviceToken：64 KiB 上限与单行可见 ASCII 校验', () => {
  assert.equal(DEVICE_TOKEN_MAX_LEN, 65_536)
  assert.equal(isValidDeviceToken('v3:' + 'A'.repeat(1250)), true)
  assert.equal(isValidDeviceToken('v3:' + 'A'.repeat(38 * 1024)), true)
  assert.equal(isValidDeviceToken('v3:' + 'a'.repeat(DEVICE_TOKEN_MAX_LEN - 3)), true)
  assert.equal(isValidDeviceToken('v3:' + 'a'.repeat(DEVICE_TOKEN_MAX_LEN)), false)
  assert.equal(isValidDeviceToken(''), false)
  assert.equal(isValidDeviceToken('   '), false)
  assert.equal(isValidDeviceToken('v3:abc\r\nX-Injected: 1'), false)
  assert.equal(isValidDeviceToken('v3:abc def'), false)
  assert.equal(isValidDeviceToken('v3:中文'), false)
})

test('v2.3.16 X-Device-Token 5 层解析优先级与国际版默认隔离', () => {
  resetDeviceTokenStateForTests()
  const now = 1_798_000_000_000

  // 5: 静态环境变量
  configureDeviceTokenEnv({ staticToken: 'v3:static', intlEnabled: false })
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now }), 'v3:static')
  assert.equal(resolveDeviceToken({ realm: 'global', uid: 'u1', now }), undefined, '国际版默认绝不注入')

  // 4: 凭据自带优先于静态
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', credentialDeviceToken: 'v3:cred', now }), 'v3:cred')

  // 3: 全局内存推送优先于凭据自带
  assert.equal(pushDeviceToken('v3:global', { ttlSeconds: 600, now }).ok, true)
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', credentialDeviceToken: 'v3:cred', now }), 'v3:global')

  // 2: 文件热读优先于全局推送
  registerDeviceTokenFileReader(() => ({ configured: true, token: 'v3:file', updatedAt: now }))
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now }), 'v3:file')

  // 1: 按号推送优先于文件热读
  assert.equal(pushDeviceToken('v3:acct1', { uid: 'workbuddy:u1', ttlSeconds: 600, now }).ok, true)
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now }), 'v3:acct1')
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u2', now }), 'v3:file')

  // 启用按号推送且无全局/文件时，未推送的 uid 不回落静态兜底
  registerDeviceTokenFileReader(undefined)
  clearDeviceToken({ all: false })
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u2', now }), undefined)
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now }), 'v3:acct1')

  // 过期自动失效
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now: now + 601_000 }), 'v3:static')

  // 显式开启国际版后才对 global 注入
  configureDeviceTokenEnv({ intlEnabled: true })
  assert.equal(resolveDeviceToken({ realm: 'global', uid: 'u1', now: now + 601_000 }), 'v3:static')

  // 状态接口严禁回显完整令牌
  const status = getDeviceTokenStatus(now + 601_000)
  assert.equal(status.ready, true)
  assert.equal(status.tokenPrefix, 'v3:')
  assert.equal(status.tokenLen, 'v3:static'.length)
  assert.equal(JSON.stringify(status).includes('v3:static'), false)
  resetDeviceTokenStateForTests()
})

test('v2.3.16 CN 5.13.2 / GL 5.13.4 真机头集与全链路 X-Device-Token 注入', async () => {
  resetDeviceTokenStateForTests()
  assert.equal(CLIENT_VERSION, '5.13.2')
  assert.equal(INTL_DESKTOP_VERSION, '5.13.4')
  assert.equal(INTL_CLI_VERSION, '2.185.0')

  pushDeviceToken('v3:cn-tok-12345', { ttlSeconds: 600 })

  const cnChat = referenceChatHeaders({
    uid: 'cn-user-1',
    accessToken: 'at-cn',
    variant: 'buddy',
    conversationId: 'conv-cn-1',
    turnRequestId: 'a'.repeat(32),
  })
  assert.equal(cnChat['X-Device-Token'], 'v3:cn-tok-12345')
  assert.equal(cnChat['X-Client-Version'], '5.13.2')
  assert.equal(cnChat['X-Stainless-Package-Version'], '7.39.0')
  assert.equal(cnChat['X-Auth-Method'], 'bearer')
  assert.equal(cnChat['X-Userinfo'], buildUserinfoHeader('cn-user-1'))
  assert.equal(cnChat['X-Agent-Core'], 'agent-cli')
  assert.equal(cnChat['X-Feature-Module'], 'local-task')
  assert.equal(cnChat['acp-connection-id'], undefined)
  assert.equal(cnChat['X-Requested-With'], undefined)
  assert.equal(cnChat['X-CodeBuddy-Request'], undefined)
  assert.equal(cnChat['X-B3-TraceId'], undefined)
  const baggageParts = (cnChat['baggage'] ?? '').split(',')
  assert.equal(baggageParts.length, 8, `baggage 应为 8 段，实际 ${baggageParts.length}`)
  assert.ok(baggageParts.includes('workbuddy.client_platform=pc'))
  assert.ok(baggageParts.includes('x-agent-intent=craft'))

  // 国际版默认不带 X-Device-Token
  const glChat = referenceChatHeaders({
    uid: 'workbuddy:gl-user-1',
    accessToken: 'at-gl',
    variant: 'workbuddy',
    conversationId: 'conv-gl-1',
  })
  assert.equal(glChat['X-Device-Token'], undefined)
  assert.equal(glChat['X-Client-Version'], '5.13.4')

  // RPC 族全链路带 X-Device-Token（CN）
  assert.equal(desktopHeaders({ uid: 'cn-u1', accessToken: 'at', realm: 'cn' })['X-Device-Token'], 'v3:cn-tok-12345')
  assert.equal(catalogHeaders({ uid: 'cn-u1', accessToken: 'at', realm: 'cn' })['X-Device-Token'], 'v3:cn-tok-12345')
  assert.equal(billingHeaders({ uid: 'cn-u1', accessToken: 'at', realm: 'cn', path: '/v2/billing/meter/get-user-resource' })['X-Device-Token'], 'v3:cn-tok-12345')
  assert.equal(desktopHeaders({ uid: 'workbuddy:gl-u1', accessToken: 'at', realm: 'global' })['X-Device-Token'], undefined)

  // refreshCredential 注入 X-Device-Token
  let capturedHeaders: Headers | undefined
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    capturedHeaders = new Headers(init?.headers)
    return new Response(
      JSON.stringify({ code: 0, data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 3600 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  try {
    await refreshCredential({
      chatBase: 'https://www.workbuddy.cn',
      realm: 'cn',
      refreshToken: 'old-rt',
      accessToken: 'old-at',
      uid: 'cn-u1',
      enterpriseId: '',
    })
    assert.equal(capturedHeaders?.get('x-device-token'), 'v3:cn-tok-12345')
  } finally {
    globalThis.fetch = origFetch
    resetDeviceTokenStateForTests()
  }
})

test('v2.3.16 injectBuddyClientExtras：缺才补、已有不动、UUIDv7 会话稳定', () => {
  const out1 = JSON.parse(
    injectBuddyClientExtras(
      JSON.stringify({ model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }),
      { cliVersion: '2.185.0', conversationId: 'conv-abc' },
    ),
  ) as Record<string, unknown>
  const out2 = JSON.parse(
    injectBuddyClientExtras(
      JSON.stringify({ model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi2' }] }),
      { cliVersion: '2.185.0', conversationId: 'conv-abc' },
    ),
  ) as Record<string, unknown>
  assert.equal(out1.cache_retention, 'long')
  assert.equal(out1.reasoning_summary, 'auto')
  assert.equal(out2.reasoning_summary, undefined, '未请求思考时不补 reasoning_summary')

  const ev1 = out1.extra_vars as Record<string, unknown>
  const ev2 = out2.extra_vars as Record<string, unknown>
  assert.equal(ev1.initiator, 'user')
  assert.equal(ev1.interactionType, 'prompt')
  const hm1 = JSON.parse(String(ev1.harnessMetadata)) as Record<string, unknown>
  const hm2 = JSON.parse(String(ev2.harnessMetadata)) as Record<string, unknown>
  assert.equal(hm1.harnessVersion, '2.185.0')
  assert.equal(hm1.contextWindowId, hm2.contextWindowId, '同会话 contextWindowId 必须稳定')
  assert.match(String(hm1.contextWindowId), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  // 已有值绝不覆盖
  const kept = JSON.parse(
    injectBuddyClientExtras(
      JSON.stringify({
        model: 'hy4flash-free',
        messages: [{ role: 'assistant', content: 'ok' }],
        cache_retention: 'short',
        reasoning_summary: 'detailed',
        reasoning_effort: 'high',
        extra_vars: { custom: true },
      }),
    ),
  ) as Record<string, unknown>
  assert.equal(kept.cache_retention, 'short')
  assert.equal(kept.reasoning_summary, 'detailed')
  assert.deepEqual(kept.extra_vars, { custom: true })
})
