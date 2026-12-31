/**
 * v2.3.16 回归单测：
 * - `X-Device-Token` 5 层解析优先级、64 KiB 可见 ASCII 校验、域隔离与管理 API
 * - CN `5.13.2` / GL `5.13.4` 真机头体（`X-Auth-Method`/`X-Userinfo`/`X-Agent-Core`/`X-Feature-Module`、8 段 `baggage`）
 * - `injectBuddyClientExtras`（`cache_retention` / `reasoning_summary` / `extra_vars`）
 * - `src/upstream/device-token.ts` 纯 Web Standard 零 `node:*` 门禁
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createFileReader } from '../src/server/device-token-node.ts'
import { test } from 'node:test'

import { resolveDeviceTokenMaxAgeSeconds } from '../src/env.ts'
import { injectBuddyClientExtras } from '../src/gateway/payload.ts'
import {
  clearDeviceToken,
  configureDeviceTokenEnv,
  DEVICE_TOKEN_MAX_LEN,
  DEVICE_TOKEN_STALE_MS,
  triggerDeviceTokenRefresh,
  getDeviceTokenStatus,
  isValidDeviceToken,
  parseV3TokenIssuedAtMs,
  pushDeviceToken,
  registerDeviceTokenAutoController,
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
  assert.equal(resolveDeviceToken({ realm: 'cn', now }), 'v3:file')

  // 启用按号推送且无全局/文件时，未推送的 uid 不回落静态兜底
  registerDeviceTokenFileReader(undefined)
  clearDeviceToken({ all: false })
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u2', now }), undefined)
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now }), 'v3:acct1')

  // 过期自动失效，不许通过删除最后一条记录恢复静态值。
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'u1', now: now + 601_000 }), undefined)
  assert.equal(getDeviceTokenStatus(now + 601_000).expired, true)
  clearDeviceToken({ uid: 'u1' })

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

test('内存最长保留时间与 TTL 取较早截止时间，清除正文后保留标记，各账号独立', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = 1_800_000_000_000
  configureDeviceTokenEnv({ staticToken: 'v3:fake-static', maxAgeSeconds: 300 })
  pushDeviceToken('v3:fake-global', { now })
  pushDeviceToken('v3:fake-first', { now, uid: 'a', ttlSeconds: 60 })
  pushDeviceToken('v3:fake-second', { now, uid: 'b', ttlSeconds: 86400 })
  assert.equal(getDeviceTokenStatus(now, 'a').expiresAt, now + 60_000)
  assert.equal(getDeviceTokenStatus(now, 'b').expiresAt, now + 300_000)
  assert.equal(getDeviceTokenStatus(now, 'c').ready, true)
  assert.equal(getDeviceTokenStatus(now, 'c').expired, false)
  assert.equal(getDeviceTokenStatus(now + 59_999, 'a').ready, true)
  assert.equal(getDeviceTokenStatus(now + 60_000, 'a').expired, true)
  assert.equal(getDeviceTokenStatus(now + 60_000).pushedAccountCount, 1)
  assert.equal(getDeviceTokenStatus(now + 60_000, 'b').ready, true)
  assert.equal(resolveDeviceToken({ uid: 'a', now: now + 60_000, credentialDeviceToken: 'fake-old' }), undefined)
  assert.equal(resolveDeviceToken({ uid: 'c', now: now + 60_000 }), 'v3:fake-global')
  assert.equal(resolveDeviceToken({ uid: 'b', now: now + 300_000 }), undefined)
  const status = getDeviceTokenStatus(now + 300_000, 'b')
  assert.equal(status.expired, true)
  assert.equal(status.stale, false)
  assert.equal(status.ready, false)
  assert.equal(status.tokenPrefix, 'v3:')
  assert.equal(status.tokenLen, 'v3:fake-second'.length)
  assert.doesNotMatch(JSON.stringify(status), /fake-/)
  configureDeviceTokenEnv({ maxAgeSeconds: 0 })
  assert.equal(resolveDeviceToken({ uid: 'a', now }), undefined, '回拨时钟或放宽限制也不能复活已作废记录')
  clearDeviceToken({ uid: 'a' })
  clearDeviceToken({ uid: 'b' })
  assert.equal(getDeviceTokenStatus(now + 300_000).expired, true)
  assert.equal(resolveDeviceToken({ uid: 'b', now: now + 300_000 }), undefined, '全局条目过期不启用静态值')
})

test('默认不额外缩短有效期，拒绝不可见字符、非法 TTL 与错误上限配置', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = 1_800_000_000_000
  for (const char of ['\x00', '\x1f', '\x7f', '汉']) {
    assert.equal(pushDeviceToken(char + 'fake').ok, false)
    assert.equal(pushDeviceToken('fake' + char).ok, false)
  }
  for (const ttlSeconds of [-1, 0.1, 86401, NaN, Infinity]) {
    assert.equal(pushDeviceToken('fake', { ttlSeconds }).ok, false)
  }
  assert.equal(pushDeviceToken('abc', { ttlSeconds: 0, now }).ok, true)
  const initial = getDeviceTokenStatus(now + 86_400_000)
  assert.equal(initial.maxAgeSeconds, 0)
  assert.equal(initial.ready, true)
  assert.equal(initial.stale, true)
  assert.equal(initial.expired, false)
  assert.equal(initial.tokenPrefix, '')
  configureDeviceTokenEnv({ maxAgeSeconds: resolveDeviceTokenMaxAgeSeconds({ DEVICE_TOKEN_MAX_AGE_SECONDS: '12x' }) })
  assert.equal(getDeviceTokenStatus(now).maxAgeSeconds, null)
  assert.equal(getDeviceTokenStatus(now).expired, true)
  assert.equal(pushDeviceToken('fake-invalid-config').ok, false)
})

test('文件路径、自动供给器原始诊断与短字符串均不出现在状态中', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  registerDeviceTokenFileReader(() => ({ error: 'fake-secret-in-diagnostic', sourcePath: '/fake-private-path' }))
  registerDeviceTokenAutoController({
    getStatus: () => ({
      mode: 'off', enabled: false, lastAttemptAt: 0, lastSuccessAt: 0, nextAttemptAt: 0,
      lastError: 'fake-secret-in-error', sdkDir: '/fake-location',
    }),
    triggerRefresh: async () => false,
  })
  const status = getDeviceTokenStatus()
  assert.doesNotMatch(JSON.stringify(status), /fake-/)
  assert.ok(status.fileError)
  assert.ok(status.auto.lastError)
})

// 只含测试时间和填充字符的空壳，不含设备数据、签名或凭据。
function fakeOuterBytes(kind: number, when: number, size = 10) {
  const bytes = new Uint8Array(size).fill(0x46)
  bytes[0] = kind
  new DataView(bytes.buffer).setBigUint64(1, BigInt(when))
  return 'v3:' + btoa(String.fromCharCode(...bytes)) + '#fake-test-only'
}

test('只读外层时间支持有无填充两种形式，排除未知标志、过短、损坏和未来签发值', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = Date.UTC(2026, 11, 29)
  const online = fakeOuterBytes(0, now)
  for (const raw of [online, online.replace(/=/g, '')]) {
    assert.equal(parseV3TokenIssuedAtMs(raw, now), now)
    pushDeviceToken(raw, { now })
    const status = getDeviceTokenStatus(now)
    assert.equal(status.issuedAt, now)
    assert.equal(status.downgraded, false)
    assert.equal(getDeviceTokenStatus(now + 300_000).stale, false)
    assert.equal(getDeviceTokenStatus(now + 300_001).stale, false)
    assert.equal(getDeviceTokenStatus(now + 900_000).stale, false)
    assert.equal(getDeviceTokenStatus(now + 900_001).stale, true)
    assert.equal(getDeviceTokenStatus(now + 300_001).expired, false)
    assert.doesNotMatch(JSON.stringify(status), /fake-test-only/)
  }
  for (const raw of [
    fakeOuterBytes(2, now), fakeOuterBytes(0, now, 9), fakeOuterBytes(0, 0),
    fakeOuterBytes(0, Date.UTC(2019, 11, 31)), fakeOuterBytes(0, Date.UTC(2101, 0, 1)),
    fakeOuterBytes(0, now + 300_001), online.replace('#', '!#'), 'v3:AAAAA', 'v3:fake-test',
  ]) assert.equal(parseV3TokenIssuedAtMs(raw, now), undefined)
  for (const length of [272, 273, 274]) {
    pushDeviceToken(fakeOuterBytes(1, now, length), { now })
    const status = getDeviceTokenStatus(now)
    assert.equal(status.downgraded, length >= 273)
    assert.equal(status.issuedAt, undefined)
  }
})

test('最早时间决定失效，旧签发值不能通过刚更新的文件或内存延长，也不能回退', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = Date.UTC(2026, 11, 29)
  configureDeviceTokenEnv({ staticToken: 'v3:fake-fallback', maxAgeSeconds: 300 })
  const past = fakeOuterBytes(0, now - 301_000)
  const future = fakeOuterBytes(0, now + 120_000)
  pushDeviceToken('v3:fake-global', { now })
  for (const [token, updatedAt] of [[past, now], [future, now - 301_000]] as const) {
    registerDeviceTokenFileReader(() => ({ token, updatedAt }))
    const status = getDeviceTokenStatus(now)
    assert.equal(status.source, 'file')
    assert.equal(status.expiresAt, now - 1000)
    assert.equal(status.expired, true)
    assert.equal(resolveDeviceToken({ now, credentialDeviceToken: 'fake-old' }), undefined)
  }
  for (const unreadable of [undefined, { error: 'fake-path' }, { token: 'fake-no-modification-time' }]) {
    registerDeviceTokenFileReader(() => unreadable)
    const status = getDeviceTokenStatus(now)
    assert.equal(status.ready, false)
    assert.equal(status.tokenLen, unreadable?.token?.length ?? 0)
    assert.ok(status.fileError)
    assert.equal(resolveDeviceToken({ now, credentialDeviceToken: 'fake-old' }), undefined)
  }
  registerDeviceTokenFileReader(() => ({ token: 'fake-file', updatedAt: now }))
  pushDeviceToken(past, { uid: 'a', ttlSeconds: 86400, now })
  pushDeviceToken(future, { uid: 'b', now })
  assert.equal(getDeviceTokenStatus(now, 'a').expired, true)
  assert.equal(getDeviceTokenStatus(now, 'a').issuedAt, now - 301_000)
  assert.equal(getDeviceTokenStatus(now, 'b').expiresAt, now + 300_000)
  assert.equal(getDeviceTokenStatus(now, 'b').ready, true)
  assert.equal(resolveDeviceToken({ uid: 'a', now, credentialDeviceToken: 'fake-private' }), undefined)
  for (const uid of ['unknown', undefined]) {
    assert.equal(resolveDeviceToken({ uid, now, credentialDeviceToken: 'fake-private' }), 'fake-file')
  }
  configureDeviceTokenEnv({ maxAgeSeconds: 0 })
  assert.equal(resolveDeviceToken({ uid: 'a', now: now - 301_000 }), undefined)
})

test('无设备记录时默认请求头与显式关闭配置时逐字段相同，过期后也不多发头', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = Date.UTC(2026, 11, 29)
  t.mock.method(Date, 'now', () => now)
  const snapshot = () => {
    const headers = referenceChatHeaders({
      uid: 'fake-cn', accessToken: 'fake-access', variant: 'buddy',
      conversationId: 'fake-conversation', turnRequestId: 'fake-turn',
    })
    assert.equal(headers['X-Device-Token'], undefined)
    assert.ok(headers['X-Conversation-Message-ID'])
    assert.equal(headers['X-Conversation-Message-ID'], headers['X-Request-ID'])
    // 这两个字段在每次调用中独立生成，比较前只归一化随机值。
    headers['X-Conversation-Message-ID'] = headers['X-Request-ID'] = 'fake-random-id'
    return headers
  }
  const baseline = snapshot()
  configureDeviceTokenEnv({ staticToken: '', maxAgeSeconds: 0, intlEnabled: false })
  assert.deepEqual(snapshot(), baseline)
  configureDeviceTokenEnv({ maxAgeSeconds: 300 })
  pushDeviceToken(fakeOuterBytes(0, now - 301_000), { uid: 'fake-cn', now })
  assert.deepEqual(snapshot(), baseline)
})

test('有效文件优先于过期全局推送，状态与解析一致且不回退旧值', (t) => {
  t.after(resetDeviceTokenStateForTests)
  const now = Date.UTC(2026, 11, 29)
  for (const maxAgeSeconds of [0, 300]) {
    resetDeviceTokenStateForTests()
    configureDeviceTokenEnv({ staticToken: 'fake-static', maxAgeSeconds })
    pushDeviceToken('fake-expired', { now: now - 60_000, ttlSeconds: 60 })
    const opts = { uid: 'fake-user', now, credentialDeviceToken: 'fake-credential' }
    assert.equal(resolveDeviceToken(opts), undefined)
    assert.equal(getDeviceTokenStatus(now).expired, true)
    registerDeviceTokenFileReader(() => ({ token: 'fake-file', updatedAt: now }))
    const status = getDeviceTokenStatus(now, opts.uid)
    assert.equal(status.source, 'file')
    assert.equal(status.ready, true)
    assert.equal(status.expired, false)
    assert.equal(status.tokenLen, 'fake-file'.length)
    assert.equal(resolveDeviceToken(opts), 'fake-file')
    pushDeviceToken('fake-other', { now, uid: 'fake-other' })
    assert.equal(resolveDeviceToken(opts), 'fake-file')
    assert.equal(getDeviceTokenStatus(now, opts.uid).ready, true)
    clearDeviceToken({ uid: 'fake-other' })
    registerDeviceTokenFileReader(undefined)
    assert.equal(resolveDeviceToken(opts), undefined)
    assert.equal(getDeviceTokenStatus(now).source, 'push')
    assert.equal(getDeviceTokenStatus(now).expired, true)
  }
})

test('首尾空白不占 64 KiB 限额，推送、环境、凭据和请求头只使用净值', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const uid = 'fake-trim'
  const token = 'v3:fake-trim'
  for (const pad of ['\n', '\r\n', '  ', '\t', '\u00a0']) {
    const raw = pad + token + pad
    const full = token.padEnd(65536, 'a')
    assert.ok(isValidDeviceToken(pad + full + pad))
    assert.ok(!isValidDeviceToken(pad + full + 'x' + pad))
    assert.ok(!isValidDeviceToken(token + pad + 'fake'))
    assert.ok(!isValidDeviceToken(pad))
    clearDeviceToken({ all: true })
    configureDeviceTokenEnv({ staticToken: raw })
    assert.equal(resolveDeviceToken({ uid }), token)
    assert.equal(resolveDeviceToken({ uid, credentialDeviceToken: pad + 'fake-credential' + pad }), 'fake-credential')
    for (const target of [undefined, uid]) {
      assert.equal(pushDeviceToken(raw, { uid: target }).ok, true)
      assert.equal(getDeviceTokenStatus(Date.now(), target).tokenLen, token.length)
      assert.equal(resolveDeviceToken({ uid: target }), token)
      assert.equal(catalogHeaders({ uid, realm: 'cn', accessToken: 'fake-access' })['X-Device-Token'], token)
    }
  }
})

test('单号记录及过期占位只隔离该号，其他账号和全局保持文件热读，清理后立即恢复', async (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const dir = mkdtempSync('.build/fake-device-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = dir + '/fake-private.txt'
  const now = Date.now()
  const check = (uid: string | undefined, time: number, source: string, token?: string) => {
    assert.equal(resolveDeviceToken({ uid, now: time }), token)
    const status = getDeviceTokenStatus(time, uid)
    assert.equal(status.source, source)
    assert.equal(status.ready, !!token)
    assert.equal(status.expired, !token)
  }
  writeFileSync(file, '  fake-file-a\r\n')
  registerDeviceTokenFileReader(createFileReader(file))
  pushDeviceToken('fake-global', { now })
  pushDeviceToken(' fake-personal\n', { uid: 'workbuddy:fake-a', now, ttlSeconds: 60 })
  check('fake-a', now, 'account_push', 'fake-personal')
  check('workbuddy:fake-a', now, 'account_push', 'fake-personal')
  for (const uid of [undefined, 'fake-b']) check(uid, now, 'file', 'fake-file-a')
  writeFileSync(file, 'fake-file-b\n')
  assert.ok((await triggerDeviceTokenRefresh()).refreshed)
  for (const uid of [undefined, 'fake-b']) check(uid, now + 60_000, 'file', 'fake-file-b')
  for (const uid of ['fake-a', 'workbuddy:fake-a']) check(uid, now + 60_000, 'account_push')
  clearDeviceToken({ uid: 'workbuddy:fake-a' })
  check('fake-a', now + 60_000, 'file', 'fake-file-b')
  writeFileSync(file, 'fake-line-one\nfake-line-two\r\n')
  assert.equal((await triggerDeviceTokenRefresh()).status.fileError, '文件令牌格式非法')
  registerDeviceTokenFileReader(undefined)
  pushDeviceToken('fake-personal', { uid: 'fake-a', now, ttlSeconds: 1 })
  for (const time of [now, now + 1000]) {
    for (const uid of [undefined, 'fake-b']) check(uid, time, 'push', 'fake-global')
  }
  check('fake-a', now + 1000, 'account_push')
  clearDeviceToken({ uid: 'fake-a' })
  check('workbuddy:fake-a', now + 1000, 'push', 'fake-global')
})

test('文件与自动供给诊断仅返回固定分类，不泄漏路径、子进程输出和令牌片段', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const secret = ' /Users/fake-name /root/fake-home /etc/fake-file C:\\fake-dir v3:fake-token-private'
  for (const [file, reason, auto, problem] of [
    ['ENOENT', '令牌文件不存在', 'SDK variant mismatch', 'SDK 变体错配'],
    ['EACCES', '文件权限不足', 'SDK 目录缺少入口文件', '缺少 SDK 入口或运行配置'],
    ['令牌文件过大', '文件超过 68 KiB 上限', 'ETIMEDOUT', '自动供给超时'],
    ['令牌路径不是普通文件', '需要普通文件，不能使用符号链接', 'fetch failed', '网络或服务错误'],
    ['令牌格式非法', '文件令牌格式非法', 'empty token', 'SDK 返回的令牌无效'],
    ['EIO', '文件读取失败', 'HTTP 404 Not Found', '网络或服务错误'],
    ['EIO', '文件读取失败', 'HTTP/2 503 Service Unavailable', '网络或服务错误'],
    ['EIO', '文件读取失败', 'EPERM', '自动供给权限不足'],
    ['ELOOP', '需要普通文件，不能使用符号链接', 'SDK 返回的令牌无效', 'SDK 返回的令牌无效'],
  ]) {
    registerDeviceTokenFileReader(() => ({ error: file + secret, sourcePath: secret }))
    registerDeviceTokenAutoController({
      getStatus: () => ({ enabled: true, mode: 'custom-node', lastAttemptAt: 0, lastSuccessAt: 0,
        nextAttemptAt: 0, lastError: auto + secret, sdkDir: secret }),
      triggerRefresh: async () => false,
    })
    const status = getDeviceTokenStatus()
    assert.equal(status.fileError, reason)
    assert.equal(status.auto.lastError, problem)
    assert.doesNotMatch(JSON.stringify(status), /fake-|v3:|\/Users|\/root|\/etc|C:\\/)
  }
  registerDeviceTokenFileReader(() => { throw new Error('EPERM' + secret) })
  assert.equal(getDeviceTokenStatus().fileError, '文件权限不足')
})

test('文件与推送超过 15 分钟才显示陈旧，较早的硬过期单独标记', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = Date.now()
  assert.equal(DEVICE_TOKEN_STALE_MS, 900_000)
  pushDeviceToken('fake-global', { now })
  pushDeviceToken('fake-account', { uid: 'fake-a', now })
  const stale = (uid?: string) => {
    for (const elapsed of [300_000, 600_000, 899_999, 900_000, 900_001]) {
      assert.equal(getDeviceTokenStatus(now + elapsed, uid).stale, elapsed > 900_000)
    }
  }
  stale('fake-a')
  stale()
  clearDeviceToken()
  stale()
  registerDeviceTokenFileReader(() => ({ token: 'fake-file', updatedAt: now, stale: true }))
  stale('fake-b')
  configureDeviceTokenEnv({ maxAgeSeconds: 300 })
  const status = getDeviceTokenStatus(now + 300_000)
  assert.equal(status.fileError, '文件令牌已过期')
  assert.equal(status.expired, true)
  assert.equal(status.stale, false)
})

test('按号目录缓存键不与默认文件或刷新操作冲突，读取失败与超限仅返回分类', async (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const dir = mkdtempSync('.build/fake-private-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ['default', '__default__', '__flr_force_reload__']) {
    writeFileSync(dir + '/' + name + '.txt', 'fake-' + name + '\r\n')
  }
  registerDeviceTokenFileReader(createFileReader(dir))
  assert.equal(resolveDeviceToken(), 'fake-default')
  for (const uid of ['__default__', '__flr_force_reload__']) {
    assert.equal(resolveDeviceToken({ uid }), 'fake-' + uid)
  }
  const path = dir + '/fake-private.txt'
  registerDeviceTokenFileReader(createFileReader(path))
  assert.equal(getDeviceTokenStatus().fileError, '令牌文件不存在')
  writeFileSync(path, 'a'.repeat(68 * 1024 + 1))
  const { status } = await triggerDeviceTokenRefresh()
  assert.equal(status.fileError, '文件超过 68 KiB 上限')
  assert.doesNotMatch(JSON.stringify(status), /fake-|\.build|aaa/)
})

test('B4 多账号汇总以最新有效时间判定 15 分钟陈旧，忽略较新的过期记录', (t) => {
  resetDeviceTokenStateForTests()
  t.after(resetDeviceTokenStateForTests)
  const now = Date.now()
  pushDeviceToken('fake-first', { uid: 'a', now: now - 60_000 })
  pushDeviceToken('fake-second', { uid: 'b', now })
  pushDeviceToken('fake-expired', { uid: 'c', now: now + 60_000, ttlSeconds: 1 })
  assert.equal(getDeviceTokenStatus(now + 900_000).stale, false)
  const status = getDeviceTokenStatus(now + 900_001)
  assert.equal(status.pushedAccountCount, 2)
  assert.equal(status.ready, true)
  assert.equal(status.stale, true)
  assert.equal(status.tokenLen, 0)
  pushDeviceToken('fake-new', { uid: 'b', now: now + 900_002 })
  assert.equal(getDeviceTokenStatus(now + 900_002).stale, false)
})

test('B6 独立脚本日志和标准错误不回显路径、传入参数及 SDK 抛出的敏感内容', (t) => {
  const dir = mkdtempSync(resolve('.build/fake-script-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(dir + '/index.cjs', "throw new Error('SDK 变体错配 fake-diagnostic-private /root/fake-private v3:fake-sensitive')")
  const log = dir + '/log'
  const result = spawnSync(process.execPath, ['scripts/device-token/generate.cjs', '--sdk', dir,
    '--out', dir + '/fake-target', '--log', log, '--api-key', 'fake-secret'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  for (const output of [result.stderr, readFileSync(log, 'utf8')]) {
    assert.match(output, /device token failed: SDK 变体错配/)
    assert.doesNotMatch(output, /fake-|\/root|\.build|v3:/)
  }
  assert.equal(result.stdout, '')
})
