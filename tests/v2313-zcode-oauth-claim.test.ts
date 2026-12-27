/**
 * v2.3.13：ZCode 国内版 BigModel 3004 桥接 / 两步恢复 + 一亿 Token 领卡后端单测。
 *
 * 全部走注入的 mock fetch，零真实网络请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  ZCODE_BILLING_CLAIM_URL,
  ZCODE_BILLING_CURRENT_URL,
  ZCODE_INVALID_FLOW_CODE,
  ZCODE_MARKETING_TOUCH_URL,
  ZCODE_OAUTH_BRIDGE_URL,
  ZCODE_OAUTH_TOKEN_URL,
  collectZcodeClaimablePlans,
  fetchZcodeCaptchaConfig,
  parseCredential,
  parseZcodeEntitlements,
  parseZcodeGrants,
  pollZcodeLogin,
  reportZcodeActivationEvents,
  rewriteZcodeAuthorizeUrl,
  submitZcodePlanClaim,
  zcodeProvider,
  type ZcodeLoginFlow,
} from '../src/providers/zcode.ts'
import { ProviderError, type ProviderCredential } from '../src/providers/types.ts'
import {
  ZCODE_CAPTCHA_CSP,
  ZCODE_CAPTCHA_JS_PATH,
  ZCODE_CAPTCHA_PATH,
  renderZcodeCaptchaHtml,
  renderZcodeCaptchaJs,
  zcodeCaptchaHeaders,
} from '../src/panel/zcode-captcha.ts'

interface CapturedCall {
  url: string
  method: string
  headers: Headers
  body: string
}

function mockFetch(
  handler: (call: CapturedCall, index: number) => Response | Promise<Response>,
): { fetcher: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const call: CapturedCall = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    }
    calls.push(call)
    return await handler(call, calls.length - 1)
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  const toB64Url = (obj: unknown): string =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return `${toB64Url({ alg: 'HS256', typ: 'JWT' })}.${toB64Url(payload)}.test-sig`
}

const JWT = makeUnsignedJwt({ user_id: 'u-zcode-1' })
const CREDENTIAL: ProviderCredential = parseCredential({
  zcode_jwt: JWT,
  user_id: 'u-zcode-1',
  device_mid: 'mid-zcode-1',
  app_version: '4.2.1',
})

const BASE_FLOW: ZcodeLoginFlow = {
  flowId: 'flow-1',
  authorizeUrl: 'https://bigmodel.cn/login?state=st-1&redirect=https%3A%2F%2Fzcode.z.ai%2Fapp%2Foauth%2Flogin',
  flowSecret: 'f'.repeat(64),
  pollIntervalSec: 2,
  deviceMid: 'mid-zcode-1',
  appVersion: '4.2.1',
  authProvider: 'bigmodel',
}

// ─────────────────────────── 桌面桥接 URL 重写 ───────────────────────────

test('rewriteZcodeAuthorizeUrl：bigmodel / zai_cn 走桥接，zai 原样保留', () => {
  const raw = 'https://bigmodel.cn/login?appId=zcode&state=st-1'
  const bm = new URL(rewriteZcodeAuthorizeUrl(raw, 'bigmodel', '4.3.0.99'))
  assert.equal(bm.searchParams.get('state'), 'st-1')
  const bmRedirect = bm.searchParams.get('redirect') ?? ''
  assert.ok(bmRedirect.startsWith(`${ZCODE_OAUTH_BRIDGE_URL}?`))
  assert.ok(bmRedirect.includes(`app_version=4.3.0`))
  assert.ok(bmRedirect.includes(encodeURIComponent('zcode://oauth/callback')))
  assert.ok(!bmRedirect.includes('provider=zai_cn'))

  const cn = new URL(rewriteZcodeAuthorizeUrl(raw, 'zai_cn', '4.2.1'))
  const cnRedirect = cn.searchParams.get('redirect_uri') ?? ''
  assert.ok(cnRedirect.startsWith(`${ZCODE_OAUTH_BRIDGE_URL}?`))
  assert.ok(cnRedirect.includes('provider=zai_cn'))
  assert.equal(cn.searchParams.get('redirect'), null)

  assert.equal(rewriteZcodeAuthorizeUrl(raw, 'zai', '4.2.1'), raw)
  assert.equal(rewriteZcodeAuthorizeUrl('not-a-url', 'bigmodel', '4.2.1'), 'not-a-url')
})

// ─────────────────────────── oauth/token 换票 + 3004 ───────────────────────────

test('poll：{code, state} 兜底 POST /oauth/token 换票；state 不匹配拦截', async () => {
  const { fetcher, calls } = mockFetch((call, index) => {
    if (index === 0) {
      return jsonResponse({ code: 0, data: { status: 'ready', code: 'code-1', state: 'st-1' } })
    }
    return jsonResponse({ code: 0, data: { token: JWT, user: { user_id: 'u-zcode-1' } } })
  })
  const cred = await pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher })
  assert.ok(cred !== undefined)
  assert.equal(cred.uid, 'u-zcode-1')
  assert.equal(calls.length, 2)
  assert.equal(calls[1]!.url, ZCODE_OAUTH_TOKEN_URL)
  assert.equal(calls[1]!.headers.get('authorization'), `Bearer ${BASE_FLOW.flowSecret}`)
  assert.deepEqual(JSON.parse(calls[1]!.body), {
    provider: 'bigmodel',
    code: 'code-1',
    redirect_uri: 'https://zcode.z.ai/app/oauth/login',
    state: 'st-1',
  })

  const { fetcher: f2, calls: c2 } = mockFetch(() => jsonResponse({
    code: 0,
    data: { status: 'ready', code: 'code-1', state: 'other-state' },
  }))
  await assert.rejects(
    () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher: f2 }),
    (err: unknown) => err instanceof ProviderError && /state/.test(err.message),
  )
  assert.equal(c2.length, 1)
})

test('poll：HTTP 400 + code 3004 抛 kind=zcode_invalid_flow', async () => {
  const { fetcher } = mockFetch(() => jsonResponse({ code: ZCODE_INVALID_FLOW_CODE, msg: 'flow invalid' }, 400))
  await assert.rejects(
    () => pollZcodeLogin(BASE_FLOW, AbortSignal.timeout(5_000), { fetcher }),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.kind, 'zcode_invalid_flow')
      assert.equal(err.httpStatus, 400)
      return true
    },
  )
})

// ─────────────────────────── 活跃上报 / 验证码配置 ───────────────────────────

test('reportZcodeActivationEvents：两条完整官方载荷（app_launch / app_daily_active）', async () => {
  const { fetcher, calls } = mockFetch(() => jsonResponse({ code: 0 }))
  await reportZcodeActivationEvents(CREDENTIAL, AbortSignal.timeout(5_000), fetcher)
  assert.equal(calls.length, 2)
  const names = calls.map((c) => (JSON.parse(c.body) as Record<string, unknown>)['element_name'])
  assert.deepEqual(names, ['app_launch', 'app_daily_active'])
  for (const call of calls) {
    const body = JSON.parse(call.body) as Record<string, unknown>
    assert.match(String(body['event_id']), /^[0-9a-f-]{36}$/i)
    assert.equal(body['client_timezone'], 'Asia/Shanghai')
    assert.equal(body['client_language'], 'zh-CN')
    assert.equal(body['event_region'], 'app')
    assert.equal(body['event_type'], 'view')
    assert.equal(body['event_text'], '')
    assert.deepEqual(body['event_extra_detail'], {})
    assert.equal(body['user_id'], 'u-zcode-1')
    assert.equal(body['screen_resolution'], '2560x1440')
    assert.equal(body['app_version'], '4.2.1')
    assert.equal(body['device_os_category'], 'windows')
    assert.equal(body['device_os_version'], '10.0.22631')
    assert.equal(body['device_mid'], 'mid-zcode-1')
    assert.equal(body['mac_id'], '')
    assert.equal(body['marketing_params'], '{}')
  }
})

test('reportZcodeActivationEvents：单条失败静默吞掉不阻塞第二条', async () => {
  const { fetcher, calls } = mockFetch((_call, index) => {
    if (index === 0) throw new Error('network down')
    return jsonResponse({ code: 0 })
  })
  await reportZcodeActivationEvents(CREDENTIAL, AbortSignal.timeout(5_000), fetcher)
  assert.equal(calls.length, 2)
})

test('fetchZcodeCaptchaConfig：远端解析与兜底默认值', async () => {
  const { fetcher } = mockFetch(() => jsonResponse({
    code: 0,
    data: { configs: { captcha: { enabled: true, region: 'sgp', prefix: 'abc123', sceneId: 'scene99' } } },
  }))
  const remote = await fetchZcodeCaptchaConfig(AbortSignal.timeout(5_000), { fetcher })
  assert.deepEqual(remote, { enabled: true, region: 'sgp', prefix: 'abc123', sceneId: 'scene99' })

  const { fetcher: failing } = mockFetch(() => new Response('boom', { status: 500 }))
  const fallback = await fetchZcodeCaptchaConfig(AbortSignal.timeout(5_000), { fetcher: failing })
  assert.deepEqual(fallback, { enabled: true, region: 'cn', prefix: 'no8xfe', sceneId: '11xygtvd' })
})

// ─────────────────────────── collectZcodeClaimablePlans ───────────────────────────

test('collectZcodeClaimablePlans：合并 preview + marketing/touch（1亿 Token）+ billing/current + captcha', async () => {
  const { fetcher } = mockFetch((call) => {
    if (call.url.includes('/event/report')) return jsonResponse({ code: 0 })
    if (call.url.startsWith('https://zcode.z.ai/api/v1/zcode-plan/billing/preview')) {
      return jsonResponse({
        code: 0,
        data: {
          plans: [
            {
              plan_id: 'plan-a',
              name: 'GLM 月度包',
              description: 'preview 描述',
              priority: 10,
              entitlements: [
                { meter: 'model_usage', unit_type: 'token', units: 50_000_000, period: 'monthly', name: 'GLM-5.4' },
              ],
            },
          ],
        },
      })
    }
    if (call.url.startsWith(ZCODE_MARKETING_TOUCH_URL)) {
      return jsonResponse({
        code: 0,
        data: {
          deliveries: [
            {
              campaign: { title: '一亿 Token 大放送', description: '活动说明', starts_at: 1760000000, ends_at: 1762592000 },
              action: { type: 'claim_zcode_plan', plan_id: 'plan-b' },
            },
            {
              plan_id: 'plan-a',
              name: 'GLM 月度包',
              campaign_title: '一亿 Token 大放送',
            },
            {
              plan_id: 'plan-b',
              name: '一亿 Token 专享包',
              priority: 5,
              entitlements: [
                { meter: 'model_usage', unit_type: 'token', units: 100_000_000, period: 'monthly', name: 'GLM-5.4' },
                { meter: 'other', unit_type: 'token', units: 999, period: 'monthly', name: '应被过滤' },
              ],
            },
          ],
        },
      })
    }
    if (call.url.startsWith(ZCODE_BILLING_CURRENT_URL)) {
      return jsonResponse({
        code: 0,
        data: {
          plans: [
            { user_plan_id: 'up-1', plan_id: 'active-1', name: '当前套餐', status: 'active', starts_at: 1760000000, ends_at: 1762592000 },
          ],
        },
      })
    }
    if (call.url.includes('/billing/balance')) {
      return jsonResponse({
        code: 0,
        plans: [
          { user_plan_id: 'up-1', plan_id: 'active-1', name: '当前套餐', status: 'active' },
          { user_plan_id: 'up-2', plan_id: 'active-2', name: '赠送套餐', status: 'active' },
        ],
      })
    }
    if (call.url.includes('/client/configs')) {
      return jsonResponse({
        code: 0,
        data: { configs: { captcha: { enabled: true, region: 'cn', prefix: 'no8xfe', sceneId: '11xygtvd' } } },
      })
    }
    return jsonResponse({ code: 0 })
  })

  const result = await collectZcodeClaimablePlans(CREDENTIAL, AbortSignal.timeout(10_000), { fetcher })
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(result.claimable.map((p) => p.planId), ['plan-a', 'plan-b'])
  const planA = result.claimable[0]!
  assert.equal(planA.campaignTitle, '一亿 Token 大放送')
  assert.equal(planA.grants[0]!.formatted, 'GLM-5.4 · 5000万 Token（每月）')
  const planB = result.claimable[1]!
  assert.equal(planB.grants.length, 1, '非 model_usage/token 权益必须被过滤')
  assert.equal(planB.grants[0]!.formatted, 'GLM-5.4 · 1亿 Token（每月）')
  assert.equal(planB.campaignTitle, '一亿 Token 大放送')
  assert.equal(planB.startsAt, 1760000000000)
  assert.equal(planB.endsAt, 1762592000000)
  assert.deepEqual(result.active.map((p) => p.userPlanId), ['up-1', 'up-2'])
  assert.equal(result.captcha.sceneId, '11xygtvd')
})

test('collectZcodeClaimablePlans：billing/current 为空 {} 时从 billing/balance data.plans 提取 ZCode Start Plan 的 entitlements（含数组与对象形态）', async () => {
  const { fetcher } = mockFetch((call) => {
    if (call.url.includes('/event/report')) return jsonResponse({ code: 0 })
    if (call.url.includes('/billing/preview')) return jsonResponse({ code: 0, data: { plans: [] } })
    if (call.url.startsWith(ZCODE_MARKETING_TOUCH_URL)) return jsonResponse({ code: 0, data: { deliveries: [] } })
    if (call.url.startsWith(ZCODE_BILLING_CURRENT_URL)) return jsonResponse({})
    if (call.url.includes('/billing/balance')) {
      return jsonResponse({
        code: 0,
        data: {
          plans: [
            {
              plan_name: 'ZCode Start Plan',
              status: 'active',
              entitlements: {
                'GLM-5.4': { limit: 3_000_000, period: 'daily' },
                'GLM-5.3-Flash': { limit: 5_000_000, period: 'daily' },
              },
            },
          ],
          balances: [],
        },
      })
    }
    return jsonResponse({ code: 0, data: { configs: { captcha: { enabled: true, region: 'cn', prefix: 'no8xfe', sceneId: '11xygtvd' } } } })
  })

  const result = await collectZcodeClaimablePlans(CREDENTIAL, AbortSignal.timeout(10_000), { fetcher })
  assert.equal(result.active.length, 1)
  const startPlan = result.active[0]!
  assert.equal(startPlan.name, 'ZCode Start Plan')
  assert.deepEqual(
    startPlan.grants.map((g) => g.formatted),
    [
      'GLM-5.4 · 300万 Token（每日）',
      'GLM-5.3-Flash · 500万 Token（每日）',
    ],
  )
})

test('collectZcodeClaimablePlans：billing/current 无 entitlements 时由同套餐 billing/balance 补全 active[].grants', async () => {
  const { fetcher } = mockFetch((call) => {
    if (call.url.includes('/event/report')) return jsonResponse({ code: 0 })
    if (call.url.includes('/billing/preview')) return jsonResponse({ code: 0, data: { plans: [] } })
    if (call.url.startsWith(ZCODE_MARKETING_TOUCH_URL)) return jsonResponse({ code: 0, data: { deliveries: [] } })
    if (call.url.startsWith(ZCODE_BILLING_CURRENT_URL)) {
      return jsonResponse({
        code: 0,
        data: {
          plans: [
            { user_plan_id: 'up-start', plan_id: 'zcode-start', plan_name: 'ZCode Start Plan', status: 'active', ends_at: 1762592000 },
          ],
        },
      })
    }
    if (call.url.includes('/billing/balance')) {
      return jsonResponse({
        code: 0,
        data: {
          plans: [
            {
              plan_id: 'zcode-start',
              plan_name: 'ZCode Start Plan',
              status: 'active',
              entitlements: [
                { model: 'GLM-5.4', unit: 'token', total_units: 3_000_000, refresh_period: 'daily' },
                { models: ['GLM-5.3-Flash'], quota: 5_000_000, reset_period: '1d' },
              ],
            },
          ],
        },
      })
    }
    return jsonResponse({ code: 0 })
  })

  const result = await collectZcodeClaimablePlans(CREDENTIAL, AbortSignal.timeout(10_000), { fetcher })
  assert.equal(result.active.length, 1)
  assert.equal(result.active[0]!.userPlanId, 'up-start')
  assert.equal(result.active[0]!.endsAt, 1762592000000)
  assert.deepEqual(
    result.active[0]!.grants.map((g) => g.formatted),
    [
      'GLM-5.4 · 300万 Token（每日）',
      'GLM-5.3-Flash · 500万 Token（每日）',
    ],
  )
})

test('parseZcodeGrants / parseZcodeEntitlements：兼容数组、序号字典、模型数值字典与包装对象并过滤非 Token 项', () => {
  assert.equal(parseZcodeEntitlements, parseZcodeGrants)

  // 1) 序号对象字典 {"0": {...}, "1": {...}} + 缺省 meter
  const fromIndexed = parseZcodeGrants(
    {
      '0': { model_id: 'GLM-5.4', daily_limit: 3_000_000, unit_type: 'tokens' },
      '1': { show_name: 'GLM-5.3-Flash', limit: '5000000', period: 86_400 },
      '2': { name: '搜索次数', meter: 'web_search', units: 100, period: 'daily' },
      '3': { name: '调用次数', unit_type: 'request', units: 200, period: 'daily' },
    },
    'ZCode Start Plan',
  )
  assert.deepEqual(
    fromIndexed.map((g) => g.formatted),
    [
      'GLM-5.4 · 300万 Token（每日）',
      'GLM-5.3-Flash · 500万 Token（每日）',
    ],
  )

  // 2) 周期分组数值映射 {"daily": {"GLM-5.4": 3000000, "GLM-5.3-Flash": 5000000}}
  const fromPeriodMap = parseZcodeGrants(
    {
      daily: {
        'GLM-5.4': 3_000_000,
        'GLM-5.3-Flash': 5_000_000,
      },
    },
    'ZCode Start Plan',
  )
  assert.deepEqual(
    fromPeriodMap.map((g) => g.formatted),
    [
      'GLM-5.4 · 300万 Token（每日）',
      'GLM-5.3-Flash · 500万 Token（每日）',
    ],
  )

  // 3) 原型链特殊键名防御（__proto__ / constructor / prototype / toString）
  const protoPayload = JSON.parse(
    '{"__proto__":999999,"constructor":{"limit":888888,"period":"daily"},"prototype":777777,"GLM-5.4":{"limit":3000000,"period":"constructor"}}',
  ) as unknown
  const fromProto = parseZcodeGrants(protoPayload, 'ZCode Start Plan')
  assert.equal(fromProto.length, 1)
  assert.equal(typeof fromProto[0]!.period, 'string')
  assert.equal(fromProto[0]!.period, 'constructor')
  assert.equal(fromProto[0]!.formatted, 'GLM-5.4 · 300万 Token（constructor）')
})

test('zcodeProvider.capabilities.checkinBlockedReason：无裸 markdown 星号且包含验证码/3007/免费额度卡指引', () => {
  const reason = zcodeProvider.capabilities.checkinBlockedReason ?? ''
  assert.ok(reason.length > 20)
  assert.ok(!reason.includes('**'), 'checkinBlockedReason 不得残留未解析的 ** markdown 星号')
  assert.match(reason, /验证码/)
  assert.match(reason, /3007/)
  assert.match(reason, /免费额度卡/)
})

test('collectZcodeClaimablePlans：单子源失败写 warnings；preview 与 marketing 同时失败才抛错', async () => {
  const { fetcher } = mockFetch((call) => {
    if (call.url.includes('/event/report')) return jsonResponse({ code: 0 })
    if (call.url.includes('/billing/preview')) return new Response('boom', { status: 500 })
    if (call.url.startsWith(ZCODE_MARKETING_TOUCH_URL)) {
      return jsonResponse({
        code: 0,
        data: { deliveries: [{ plan_id: 'plan-m', name: '营销套餐', priority: 1 }] },
      })
    }
    if (call.url.includes('/billing/current') || call.url.includes('/billing/balance')) {
      return jsonResponse({ code: 0, plans: [] })
    }
    return jsonResponse({ code: 0, data: { configs: { captcha: { enabled: true, region: 'cn', prefix: 'no8xfe', sceneId: '11xygtvd' } } } })
  })
  const ok = await collectZcodeClaimablePlans(CREDENTIAL, AbortSignal.timeout(10_000), { fetcher })
  assert.equal(ok.claimable.length, 1)
  assert.ok(ok.warnings.some((w) => w.includes('billing/preview')))

  const { fetcher: bothFail } = mockFetch((call) => {
    if (call.url.includes('/event/report')) return jsonResponse({ code: 0 })
    if (call.url.includes('/billing/preview')) return new Response('boom', { status: 500 })
    if (call.url.startsWith(ZCODE_MARKETING_TOUCH_URL)) return new Response('boom', { status: 500 })
    if (call.url.includes('/billing/current') || call.url.includes('/billing/balance')) {
      return jsonResponse({ code: 0, plans: [] })
    }
    return jsonResponse({ code: 0, data: { configs: { captcha: { enabled: true, region: 'cn', prefix: 'no8xfe', sceneId: '11xygtvd' } } } })
  })
  await assert.rejects(
    () => collectZcodeClaimablePlans(CREDENTIAL, AbortSignal.timeout(10_000), { fetcher: bothFail }),
    (err: unknown) => err instanceof ProviderError && /preview 与 marketing/.test(err.message),
  )
})

// ─────────────────────────── submitZcodePlanClaim ───────────────────────────

test('submitZcodePlanClaim：校验入参 + 携带验证码头 + body {plan_id}', async () => {
  await assert.rejects(
    () => submitZcodePlanClaim(CREDENTIAL, { planId: '  ', captchaVerifyParam: 'x' }, AbortSignal.timeout(5_000)),
    (err: unknown) => err instanceof ProviderError && err.kind === 'bad_request',
  )
  await assert.rejects(
    () => submitZcodePlanClaim(CREDENTIAL, { planId: 'p', captchaVerifyParam: ' ' }, AbortSignal.timeout(5_000)),
    (err: unknown) => err instanceof ProviderError && err.kind === 'bad_request',
  )

  const { fetcher, calls } = mockFetch(() => jsonResponse({
    code: 0,
    data: { name: '一亿 Token 专享包', starts_at: 1760000000, ends_at: 1762592000 },
  }))
  const result = await submitZcodePlanClaim(
    CREDENTIAL,
    { planId: 'plan-b', captchaVerifyParam: '  verify-param  ', captchaRegion: 'cn' },
    AbortSignal.timeout(5_000),
    { fetcher },
  )
  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(result.planId, 'plan-b')
  assert.equal(result.name, '一亿 Token 专享包')
  assert.equal(result.startsAt, 1760000000000)
  assert.equal(result.endsAt, 1762592000000)
  assert.equal(result.message, '领取成功')
  const call = calls[0]!
  assert.equal(call.url, ZCODE_BILLING_CLAIM_URL)
  assert.equal(call.headers.get('authorization'), `Bearer ${CREDENTIAL.accessToken}`)
  assert.equal(call.headers.get('x-aliyun-captcha-verify-param'), 'verify-param')
  assert.equal(call.headers.get('x-aliyun-captcha-verify-region'), 'cn')
  assert.deepEqual(JSON.parse(call.body), { plan_id: 'plan-b' })
})

test('submitZcodePlanClaim：全部业务错误码映射（含字符串数字）', async () => {
  const cases: Array<{ code: number | string; expected: Partial<{ ok: boolean; alreadyClaimed: boolean; captchaRejected: boolean; message: RegExp }> }> = [
    { code: 1003, expected: { ok: true, alreadyClaimed: true, message: /已领取/ } },
    { code: '1003', expected: { ok: true, alreadyClaimed: true, message: /已领取/ } },
    { code: 1001, expected: { ok: false, message: /套餐不存在/ } },
    { code: 1002, expected: { ok: false, message: /活动已结束或尚未开始/ } },
    { code: 1004, expected: { ok: false, message: /不符合领取条件/ } },
    { code: 1005, expected: { ok: false, message: /名额已领完/ } },
    { code: 3001, expected: { ok: false, message: /参数无效/ } },
    { code: 3007, expected: { ok: false, captchaRejected: true, message: /验证码校验失败/ } },
    { code: 401, expected: { ok: false, message: /登录已过期/ } },
  ]
  for (const c of cases) {
    const { fetcher } = mockFetch(() => jsonResponse({ code: c.code, msg: 'upstream msg' }))
    const result = await submitZcodePlanClaim(
      CREDENTIAL,
      { planId: 'plan-x', captchaVerifyParam: 'vp' },
      AbortSignal.timeout(5_000),
      { fetcher },
    )
    if (c.expected.ok !== undefined) assert.equal(result.ok, c.expected.ok, `code=${String(c.code)} ok`)
    if (c.expected.alreadyClaimed !== undefined) assert.equal(result.alreadyClaimed, c.expected.alreadyClaimed)
    if (c.expected.captchaRejected !== undefined) assert.equal(result.captchaRejected, c.expected.captchaRejected)
    if (c.expected.message !== undefined) assert.match(result.message, c.expected.message, `code=${String(c.code)} message`)
  }
})

test('submitZcodePlanClaim：401/403 带验证码头或 captcha 文案 → challenge=true', async () => {
  const { fetcher: fHeader } = mockFetch(() => new Response(JSON.stringify({ code: 401 }), {
    status: 401,
    headers: { 'content-type': 'application/json', 'x-aliyun-captcha-verify-param': 'required' },
  }))
  const r1 = await submitZcodePlanClaim(CREDENTIAL, { planId: 'p', captchaVerifyParam: 'vp' }, AbortSignal.timeout(5_000), { fetcher: fHeader })
  assert.equal(r1.ok, false)
  assert.equal(r1.challenge, true)
  assert.equal(r1.code, -2)
  assert.match(r1.message, /人机验证挑战/)

  const { fetcher: fBody } = mockFetch(() => new Response('please complete captcha', { status: 403 }))
  const r2 = await submitZcodePlanClaim(CREDENTIAL, { planId: 'p', captchaVerifyParam: 'vp' }, AbortSignal.timeout(5_000), { fetcher: fBody })
  assert.equal(r2.challenge, true)
  assert.equal(r2.code, -2)
})

// ─────────────────────────── /zcode-captcha 独立承载页 ───────────────────────────

test('/zcode-captcha：独立 CSP、零内联 script、零 innerHTML', () => {
  assert.equal(ZCODE_CAPTCHA_PATH, '/zcode-captcha')
  assert.equal(ZCODE_CAPTCHA_JS_PATH, '/zcode-captcha.js')
  assert.match(ZCODE_CAPTCHA_CSP, /default-src 'none'/)
  assert.match(ZCODE_CAPTCHA_CSP, /script-src 'self' https:\/\/o\.alicdn\.com/)
  assert.match(ZCODE_CAPTCHA_CSP, /frame-ancestors 'none'/)

  const headers = zcodeCaptchaHeaders('text/html; charset=utf-8')
  assert.equal(headers['content-security-policy'], ZCODE_CAPTCHA_CSP)
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.equal(headers['x-frame-options'], 'DENY')
  assert.equal(headers['referrer-policy'], 'no-referrer')
  assert.equal(headers['cache-control'], 'no-store')
  assert.equal(headers['x-robots-tag'], 'noindex, nofollow')
  assert.equal(headers['content-type'], 'text/html; charset=utf-8')

  const html = renderZcodeCaptchaHtml()
  assert.ok(html.includes('id="zcode-captcha-status"'))
  assert.ok(html.includes('id="zcode-captcha-mount"'))
  assert.ok(html.includes('id="zcode-captcha-trigger"'))
  assert.ok(html.includes('id="zcode-captcha-fallback"'))
  assert.ok(html.includes('<script src="/zcode-captcha.js" defer></script>'))
  const scriptTags = html.match(/<script\b[^>]*>/gi) ?? []
  assert.equal(scriptTags.length, 1, '只允许一个外部 script 标签')
  assert.ok(/<script\s+src="\/zcode-captcha\.js"/.test(scriptTags[0]!))
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), '严禁内联 script')
  assert.ok(!/\bon[a-z]+\s*=/i.test(html), '严禁内联事件处理器')

  const js = renderZcodeCaptchaJs()
  assert.ok(!html.includes('innerHTML'))
  assert.ok(!js.includes('innerHTML'))
  assert.ok(js.includes('https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js'))
  assert.ok(js.includes('initAliyunCaptcha'))
  assert.ok(js.includes('startTracelessVerification'))
  assert.ok(js.includes('zcode-captcha-ok'))
  assert.ok(js.includes('postMessage'))
  assert.ok(js.includes('F001'))
  assert.ok(js.includes('F008'))
  assert.ok(js.includes('/^[A-Za-z0-9_-]{4,64}$/'))
  assert.ok(js.includes('/^(cn|sgp|sg)$/i'))
})

// ─────────────────────────── src/index.ts 接线断言 ───────────────────────────

test('src/index.ts：验证码路由 / link_cn / retry_bigmodel / plans / claim 接线齐全', () => {
  const src = readFileSync('src/index.ts', 'utf8')
  assert.ok(src.includes('ZCODE_CAPTCHA_PATH'))
  assert.ok(src.includes('ZCODE_CAPTCHA_JS_PATH'))
  assert.ok(src.includes('renderZcodeCaptchaHtml()'))
  assert.ok(src.includes('renderZcodeCaptchaJs()'))
  assert.ok(src.includes('zcodeCaptchaHeaders'))
  assert.ok(src.includes("step: 'login'"))
  assert.ok(src.includes("step === 'link_cn'"))
  assert.ok(src.includes("step: 'retry_bigmodel'"))
  assert.ok(src.includes("requestedProvider: 'bigmodel'"))
  assert.ok(src.includes("step: 'link_cn'"))
  assert.ok(src.includes("authProvider: 'zai_cn'"))
  assert.ok(src.includes("error.kind === 'zcode_invalid_flow'"))
  assert.ok(src.includes("path === '/admin/providers/zcode/plans'"))
  assert.ok(src.includes("path === '/admin/providers/zcode/claim'"))
  assert.ok(src.includes('collectZcodeClaimablePlans'))
  assert.ok(src.includes('submitZcodePlanClaim'))
  assert.ok(src.includes('balanceUpdated'))
  assert.ok(src.includes('clearHardIfRecovered'))
})
