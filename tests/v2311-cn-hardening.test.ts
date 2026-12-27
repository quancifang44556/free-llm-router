/**
 * v2.3.11 回归单测：WorkBuddy 国内版 5.13.1 协议指纹加固与单账号限速放开。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_UPSTREAM } from '../src/env.ts'
import { configureThrottle, resetThrottle, throttleUpstream } from '../src/gateway/throttle.ts'
import { BUDDY_CN } from '../src/providers/buddy.ts'
import { refreshCredential } from '../src/upstream/auth.ts'
import {
  billingHeaders,
  catalogHeaders,
  checkinUserAgent,
  desktopHeaders,
  referenceChatHeaders,
} from '../src/upstream/headers.ts'

const HEX_32_RE = /^[0-9a-f]{32}$/

test('v2.3.11 CN chat 头精确对齐 5.13.2 真机报文且绝不发送自造设备头与 b3', () => {
  const h1 = referenceChatHeaders({
    uid: 'cn-user-1',
    accessToken: 'tok-cn',
    variant: 'buddy',
    machineId: 'should-be-ignored',
    sessionId: 'should-be-ignored',
    conversationId: 'conv-1',
    turnRequestId: 'a'.repeat(32),
  })

  assert.equal(h1['Accept'], 'application/json')
  assert.equal(h1['X-Domain'], 'www.workbuddy.cn')
  assert.equal(h1['X-Stainless-Lang'], 'js')
  assert.equal(h1['X-Stainless-Package-Version'], '7.39.0')
  assert.equal(h1['X-Stainless-OS'], 'Windows')
  assert.equal(h1['X-Stainless-Arch'], 'x64')
  assert.equal(h1['X-Stainless-Runtime'], 'node')
  assert.equal(h1['X-Stainless-Runtime-Version'], 'v22.21.1')
  assert.equal(h1['X-Stainless-Retry-Count'], '0')

  assert.equal(h1['acp-connection-id'], undefined)
  assert.equal(h1['X-Requested-With'], undefined)
  assert.equal(h1['X-CodeBuddy-Request'], undefined)
  assert.equal(h1['X-Auth-Method'], 'bearer')
  assert.equal(
    h1['X-Userinfo'],
    btoa(JSON.stringify({ uin: 'cn-user-1', token_source: 'bearer' })),
  )
  assert.equal(h1['X-Agent-Core'], 'agent-cli')
  assert.equal(h1['X-Feature-Module'], 'local-task')
  assert.equal((h1['baggage'] ?? '').split(',').length, 8)
  assert.ok(h1['baggage']?.includes('workbuddy.client_platform=pc'))
  assert.ok(h1['baggage']?.includes('x-agent-intent=craft'))

  assert.equal(h1['X-Machine-ID'], undefined)
  assert.equal(h1['X-Session-ID'], undefined)
  assert.equal(h1['X-B3-TraceId'], undefined)
  assert.equal(h1['X-B3-SpanId'], undefined)
  assert.equal(h1['X-B3-Sampled'], undefined)
  assert.equal(h1['b3'], undefined)
  assert.equal(h1['traceparent'], undefined)
})

test('v2.3.11 GL chat 头保持零回归（保留 b3、设备头与 workbuddy.ai 域）', () => {
  const h = referenceChatHeaders({
    uid: 'workbuddy:gl-user-1',
    accessToken: 'tok-gl',
    variant: 'workbuddy',
    machineId: 'm-fixed',
    sessionId: 's-fixed',
    conversationId: 'conv-gl',
    sessionTrace: true,
  })
  assert.equal(h['Accept'], 'text/event-stream')
  assert.equal(h['X-Domain'], 'www.workbuddy.ai')
  assert.equal(h['X-Machine-ID'], 'm-fixed')
  assert.equal(h['X-Session-ID'], 's-fixed')
  assert.ok(h['X-B3-TraceId'] !== undefined)
  assert.equal(h['X-B3-Sampled'], '1')
  assert.equal(h['X-User-Id'], 'gl-user-1')
})

test('v2.3.11 desktopHeaders 与 billingHeaders 统一 www.workbuddy.cn 并清除伪浏览器头', () => {
  assert.equal(DEFAULT_UPSTREAM.billing, 'https://www.workbuddy.cn')
  assert.equal(BUDDY_CN.billingBase, 'https://www.workbuddy.cn')

  const desk = desktopHeaders({ uid: 'cn-u1', accessToken: 'tok' })
  assert.equal(desk['X-Domain'], 'www.workbuddy.cn')
  assert.equal(desk['Accept'], 'application/json, text/plain, */*')
  assert.match(desk['X-Request-ID'] ?? '', HEX_32_RE)
  assert.equal(desk['Origin'], undefined)
  assert.equal(desk['Referer'], undefined)
  assert.equal(desk['X-Requested-With'], undefined)
  assert.equal(desk['X-CodeBuddy-Request'], undefined)
  assert.equal(desk['X-No-Enterprise-Id'], undefined)

  const billCheckin = billingHeaders({
    uid: 'cn-u1',
    accessToken: 'tok',
    path: '/v2/billing/meter/daily-checkin',
  })
  assert.equal(billCheckin['X-Domain'], 'www.workbuddy.cn')
  assert.equal(billCheckin['User-Agent'], checkinUserAgent('cn'))
  assert.match(billCheckin['X-Request-ID'] ?? '', HEX_32_RE)
  assert.equal(billCheckin['Accept-Language'], undefined)
  assert.equal(billCheckin['Origin'], undefined)
  assert.equal(billCheckin['Referer'], undefined)
  assert.equal(billCheckin['X-Requested-With'], undefined)
  assert.equal(billCheckin['X-CodeBuddy-Request'], undefined)

  const billResCn = billingHeaders({
    uid: 'cn-u1',
    accessToken: 'tok',
    path: '/v2/billing/meter/get-user-resource',
  })
  assert.equal(billResCn['User-Agent'], 'axios/1.16.1')
  assert.equal(billResCn['Accept-Language'], 'zh')

  const billResGl = billingHeaders({
    uid: 'workbuddy:gl-u1',
    accessToken: 'tok',
    realm: 'global',
    path: '/v2/billing/meter/get-user-resource',
  })
  assert.equal(billResGl['X-Domain'], 'www.workbuddy.ai')
  assert.equal(billResGl['User-Agent'], 'axios/1.16.1')
  assert.equal(billResGl['Accept-Language'], 'en')
  assert.equal(billResGl['X-User-Id'], 'gl-u1')

  const billCheckinGl = billingHeaders({
    uid: 'workbuddy:gl-u1',
    accessToken: 'tok',
    realm: 'global',
    path: '/v2/billing/meter/checkin-activity-status',
  })
  assert.equal(billCheckinGl['User-Agent'], checkinUserAgent('global'))
  assert.equal(billCheckinGl['Accept-Language'], undefined)
})

test('v2.3.11 catalogHeaders 不发伪浏览器与自造设备头，企业号成套发送企业头', () => {
  const personal = catalogHeaders({ uid: 'cn-u1', accessToken: 'tok', realm: 'cn' })
  assert.equal(personal['X-Domain'], 'www.workbuddy.cn')
  assert.equal(personal['X-Product'], 'SaaS')
  assert.match(personal['X-Request-ID'] ?? '', HEX_32_RE)
  assert.equal(personal['X-User-Id'], 'cn-u1')
  assert.equal(personal['X-Enterprise-Id'], undefined)
  assert.equal(personal['X-Tenant-Id'], undefined)
  assert.equal(personal['X-No-Enterprise-Id'], undefined)
  assert.equal(personal['Origin'], undefined)
  assert.equal(personal['Referer'], undefined)
  assert.equal(personal['X-Machine-ID'], undefined)
  assert.equal(personal['X-Session-ID'], undefined)
  assert.equal(personal['X-CodeBuddy-Request'], undefined)

  const ent = catalogHeaders({ uid: 'cn-u2', accessToken: 'tok', realm: 'cn', enterpriseId: 'ent-99' })
  assert.equal(ent['X-Enterprise-Id'], 'ent-99')
  assert.equal(ent['X-Tenant-Id'], 'ent-99')
})

test('v2.3.11 refreshCredential 发送 X-Auth-Refresh-Source: plugin', async () => {
  let capturedSource: string | null = null
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedSource = new Headers(init?.headers).get('x-auth-refresh-source')
    return new Response(
      JSON.stringify({ code: 0, msg: 'OK', data: { accessToken: 'at-new', refreshToken: 'rt-new', expiresIn: 3600 } }),
      { status: 200 },
    )
  }) as typeof fetch
  try {
    await refreshCredential({
      chatBase: 'https://www.workbuddy.cn',
      realm: 'cn',
      refreshToken: 'rt-old',
      accessToken: 'at-old',
      uid: 'u1',
      enterpriseId: '',
    })
    assert.equal(capturedSource, 'plugin')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v2.3.11 throttleUpstream 对 buddy 与 workbuddy 均限速，对非腾讯渠道零等待', async () => {
  resetThrottle()
  configureThrottle({ qps: 2, jitterMs: 0 })
  let clock = 10_000
  const waits: Array<{ tag: string; ms: number }> = []
  const sleep = (tag: string) => async (ms: number) => {
    waits.push({ tag, ms })
    clock += ms
  }

  try {
    await throttleUpstream('buddy-u1', sleep('buddy'), () => clock, 'buddy')
    await throttleUpstream('buddy-u1', sleep('buddy'), () => clock, 'buddy')
    await throttleUpstream('wb-u1', sleep('workbuddy'), () => clock, 'workbuddy')
    await throttleUpstream('wb-u1', sleep('workbuddy'), () => clock, 'workbuddy')
    await throttleUpstream('qoder-u1', sleep('qodercn'), () => clock, 'qodercn')
    await throttleUpstream('qoder-u1', sleep('qodercn'), () => clock, 'qodercn')
    await throttleUpstream('loomy-u1', sleep('loomy'), () => clock, 'loomy')
    await throttleUpstream('loomy-u1', sleep('loomy'), () => clock, 'loomy')

    assert.deepEqual(waits, [
      { tag: 'buddy', ms: 500 },
      { tag: 'workbuddy', ms: 500 },
    ])
  } finally {
    resetThrottle()
  }
})
