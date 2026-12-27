/**
 * v2.3.8 回归单测：WorkBuddy CN 5.13.1 / CLI 2.185.0 与 GL 5.12.5 / CLI 2.181.0
 * 登录、续期及对话请求头全面对齐官方桌面端（消除旧 platform=CLI / CodeBuddyIDE/1.106.1）。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  decorateAuthUrl,
  LOGIN_UA,
  loginEndpoints,
  pollLogin,
  refreshCredential,
  startLogin,
} from '../src/upstream/auth.ts'
import { referenceChatHeaders } from '../src/upstream/headers.ts'
import { BUDDY_CN } from '../src/providers/buddy.ts'
import { DEFAULT_UPSTREAM } from '../src/env.ts'

test('v2.3.8 loginEndpoints 与 默认 CN chatBase 全面升级至桌面端口径', () => {
  assert.equal(LOGIN_UA, 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
  assert.equal(BUDDY_CN.chatBase, 'https://www.workbuddy.cn')
  assert.equal(BUDDY_CN.billingBase, 'https://www.workbuddy.cn')
  assert.equal(DEFAULT_UPSTREAM.chat, 'https://www.workbuddy.cn')
  assert.equal(DEFAULT_UPSTREAM.billing, 'https://www.workbuddy.cn')

  const cn = loginEndpoints(BUDDY_CN.chatBase, 'cn')
  assert.equal(cn.state, 'https://www.workbuddy.cn/v2/plugin/auth/state?platform=workbuddy')
  assert.equal(cn.origin, 'https://www.workbuddy.cn')
  assert.ok(!cn.state.includes('platform=CLI'))

  const gl = loginEndpoints('https://www.workbuddy.ai', 'global')
  assert.equal(gl.state, 'https://www.workbuddy.ai/v2/plugin/auth/state?platform=workbuddy-ai')
  assert.equal(gl.origin, 'https://www.workbuddy.ai')
  assert.ok(!gl.state.includes('platform=CLI'))
})

test('v2.3.8 decorateAuthUrl 按 realm 补齐 version 与 loginSessionId 且不覆盖已有参数', () => {
  const cnUrl = new URL(decorateAuthUrl('https://www.workbuddy.cn/login?platform=workbuddy&state=s1', 'cn', 'sid-fixed'))
  assert.equal(cnUrl.searchParams.get('version'), '5.13.2')
  assert.equal(cnUrl.searchParams.get('loginSessionId'), 'sid-fixed')

  const cnKeep = new URL(decorateAuthUrl('https://www.workbuddy.cn/login?version=9.9.9&loginSessionId=keep', 'cn', 'sid-new'))
  assert.equal(cnKeep.searchParams.get('version'), '9.9.9')
  assert.equal(cnKeep.searchParams.get('loginSessionId'), 'keep')

  const glUrl = new URL(decorateAuthUrl('https://www.workbuddy.ai/login/?platform=workbuddy-ai&state=s2', 'global', 'sid-ignored'))
  assert.equal(glUrl.searchParams.get('version'), '5.13.4')
  assert.equal(glUrl.searchParams.get('loginSessionId'), null, '国际版不得追加 loginSessionId')

  assert.equal(decorateAuthUrl('not-a-valid-url', 'cn'), 'not-a-valid-url')
})

test('v2.3.8 startLogin / pollLogin / refreshCredential 发出桌面 RPC 头族且不带浏览器痕迹', async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, headers, body })

    if (url.includes('/auth/state')) {
      return new Response(
        JSON.stringify({ code: 0, msg: 'OK', data: { state: 'st-1', authUrl: 'https://www.workbuddy.cn/login?platform=workbuddy&state=st-1' } }),
        { status: 200 },
      )
    }
    if (url.includes('/auth/token?state=')) {
      return new Response(
        JSON.stringify({ code: 0, msg: 'OK', data: { accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600, domain: 'www.workbuddy.cn' } }),
        { status: 200 },
      )
    }
    if (url.includes('/login/account?state=')) {
      return new Response(
        JSON.stringify({ code: 0, msg: 'OK', data: { uid: 'uid-cn-1', nickname: 'Tester', enterpriseId: '' } }),
        { status: 200 },
      )
    }
    if (url.includes('/auth/token/refresh')) {
      return new Response(
        JSON.stringify({ code: 0, msg: 'OK', data: { accessToken: 'at-2', refreshToken: 'rt-2', expiresIn: 3600, domain: 'www.workbuddy.cn' } }),
        { status: 200 },
      )
    }
    return new Response('unexpected', { status: 404 })
  }) as typeof fetch

  try {
    const started = await startLogin({ chatBase: 'https://www.workbuddy.cn', realm: 'cn' })
    assert.equal(started.state, 'st-1')
    const parsedAuthUrl = new URL(started.authUrl)
    assert.equal(parsedAuthUrl.searchParams.get('version'), '5.13.2')
    assert.ok((parsedAuthUrl.searchParams.get('loginSessionId') ?? '').length > 0)

    const cred = await pollLogin({ chatBase: 'https://www.workbuddy.cn', realm: 'cn', state: 'st-1' })
    assert.equal(cred?.uid, 'uid-cn-1')

    await refreshCredential({
      chatBase: 'https://www.workbuddy.cn',
      realm: 'cn',
      refreshToken: 'rt-1',
      accessToken: 'at-1',
      uid: 'uid-cn-1',
      enterpriseId: '',
    })

    const stateCall = calls[0]!
    const tokenCall = calls[1]!
    const accountCall = calls[2]!
    const refreshCall = calls[3]!

    // 所有 4 个 RPC 端点：统一桌面 UA、X-Product: SaaS、X-Client-* 三头、绝无浏览器 Origin/Referer/XRW
    for (const c of calls) {
      assert.equal(c.headers.get('user-agent'), 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
      assert.ok(!c.headers.get('user-agent')?.includes('2.63.2'))
      assert.equal(c.headers.get('x-product'), 'SaaS')
      assert.equal(c.headers.get('x-client-version'), '5.13.2')
      assert.equal(c.headers.get('x-client-platform'), 'windows')
      assert.equal(c.headers.get('x-client-product'), 'WorkBuddy')
      assert.match(c.headers.get('x-request-id') ?? '', /^[0-9a-f]{32}$/)
      assert.equal(c.headers.get('origin'), null)
      assert.equal(c.headers.get('referer'), null)
      assert.equal(c.headers.get('x-requested-with'), null)
    }

    assert.equal(stateCall.headers.get('content-type'), 'application/json')
    assert.equal(stateCall.headers.get('x-domain'), 'www.workbuddy.cn')
    assert.equal(stateCall.headers.get('x-custom-channel-id'), 'unknown')
    assert.equal(stateCall.headers.get('x-no-authorization'), 'true')

    assert.equal(tokenCall.headers.get('content-type'), null)
    assert.equal(tokenCall.headers.get('x-domain'), null)
    assert.equal(tokenCall.headers.get('x-no-authorization'), 'true')

    assert.equal(accountCall.headers.get('content-type'), null)
    assert.equal(accountCall.headers.get('x-domain'), 'www.workbuddy.cn')
    assert.equal(accountCall.headers.get('x-no-authorization'), null)
    assert.equal(accountCall.headers.get('x-no-user-id'), 'true')
    assert.equal(accountCall.headers.get('authorization'), 'Bearer at-1')

    assert.equal(refreshCall.body, '{}')
    assert.equal(refreshCall.headers.get('content-type'), 'application/json')
    assert.equal(refreshCall.headers.get('x-domain'), 'www.workbuddy.cn')
    assert.equal(refreshCall.headers.get('x-refresh-token'), 'rt-1')
    assert.equal(refreshCall.headers.get('x-auth-refresh-source'), 'plugin')
    assert.equal(refreshCall.headers.get('x-user-id'), 'uid-cn-1')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v2.3.8 referenceChatHeaders CN 分支发出完整 WorkBuddy 5.13.2 桌面头且绝不发 b3', () => {
  const h = referenceChatHeaders({
    uid: 'u-cn-9',
    accessToken: 'tok-cn',
    variant: 'buddy',
    conversationId: 'conv-123',
    turnRequestId: 'a'.repeat(32),
  })
  assert.equal(h['User-Agent'], 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
  assert.ok(!h['User-Agent'].includes('CodeBuddyIDE'))
  assert.equal(h['Accept'], 'application/json')
  assert.equal(h['X-Stainless-Lang'], 'js')
  assert.equal(h['X-Stainless-Package-Version'], '7.39.0')
  assert.equal(h['X-Stainless-OS'], 'Windows')
  assert.equal(h['X-Stainless-Arch'], 'x64')
  assert.equal(h['X-Stainless-Runtime'], 'node')
  assert.equal(h['X-Stainless-Runtime-Version'], 'v22.21.1')
  assert.equal(h['X-Stainless-Retry-Count'], '0')
  assert.equal(h['acp-connection-id'], undefined)
  assert.equal(h['X-Machine-ID'], undefined)
  assert.equal(h['X-Session-ID'], undefined)
  assert.equal(h['X-Domain'], 'www.workbuddy.cn')
  assert.equal(h['X-Product'], 'SaaS')
  assert.equal(h['X-IDE-Name'], 'WorkBuddy')
  assert.equal(h['X-IDE-Type'], 'WorkBuddy')
  assert.equal(h['X-IDE-Version'], '5.13.2')
  assert.equal(h['X-Agent-Purpose'], 'conversation')
  assert.equal(h['X-Agent-Type'], 'main')
  assert.equal(h['X-Agent-Core'], 'agent-cli')
  assert.equal(h['X-Agent-Intent'], 'craft')
  assert.equal(h['X-Agent-Runtime'], 'local-agent')
  assert.equal(h['X-Feature-Module'], 'local-task')
  assert.equal(h['X-Private-Data'], 'false')
  assert.equal(h['X-CodeBuddy-Request'], undefined)
  assert.equal(h['X-Requested-With'], undefined)
  assert.equal(h['X-Client-Version'], '5.13.2')
  assert.equal(h['X-Client-Product'], 'WorkBuddy')
  assert.equal(h['X-Auth-Method'], 'bearer')
  assert.equal(h['X-Userinfo'], btoa(JSON.stringify({ uin: 'u-cn-9', token_source: 'bearer' })))
  assert.equal(h['X-User-Id'], 'u-cn-9')
  assert.equal(h['X-Conversation-ID'], 'conv-123')
  assert.equal(h['X-Conversation-Request-ID'], 'a'.repeat(32))
  assert.equal(h['X-Root-Request-ID'], 'a'.repeat(32))
  assert.equal(h['X-Request-ID'], h['X-Conversation-Message-ID'])
  assert.match(
    h['baggage'] ?? '',
    new RegExp(
      `^buddyId=,buddyName=,workbuddy\\.prompt_request_id=[0-9a-f]{32},workbuddy\\.client_send_time=\\d+,codebuddy\\.session_id=conv-123,workbuddy\\.client_platform=pc,codebuddy\\.conversation_request_id=${'a'.repeat(32)},x-agent-intent=craft$`,
    ),
  )
  assert.equal(h['X-B3-TraceId'], undefined)
  assert.equal(h['X-B3-SpanId'], undefined)
  assert.equal(h['X-B3-Sampled'], undefined)
})
