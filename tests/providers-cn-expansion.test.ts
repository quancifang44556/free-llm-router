/**
 * 国产高价值供应商扩展单测：
 * - `qwenwork` / `qwenwork-intl`（阿里千问办公 国内/国际版）
 * - `comate`（百度文心快码）
 * - `catpaw`（美团妙手 CatPaw）
 * - `astudio`（科大讯飞 Astron Studio）
 * - `bailucode`（BAILU 白鹿 AI）
 *
 * 覆盖纯 Web Standard 红线、凭据自动识别防冲突、登录轮询、模型目录、流式对话、
 * 余额查询、每日签到与网关登录路由端到端集成。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  findProvider,
  getBuiltinModels,
  parseCredentialAnywhere,
  providerIds,
} from '../src/providers/index.ts'
import { ProviderError, splitModelName, type ProviderCredential } from '../src/providers/types.ts'
import { canonicalKeyFor } from '../src/providers/canonical-models.ts'
import {
  buildQoderProduct,
  fetchQoderUserNickname,
  pollQoderLogin,
  qwenworkIntlProvider,
  qwenworkProvider,
  resetQoderCatalogCache,
  startQoderLogin,
} from '../src/providers/qoder.ts'
import {
  COMATE_PROVIDER_ID,
  comateProvider,
  pollComateLogin,
  startComateLogin,
} from '../src/providers/comate.ts'
import {
  CATPAW_PROVIDER_ID,
  catpawProvider,
  pollCatPawLogin,
  resetCatPawModelCache,
  startCatPawLogin,
} from '../src/providers/catpaw.ts'
import {
  ASTUDIO_PROVIDER_ID,
  astudioProvider,
  buildAStudioResponsesPayload,
  exchangeAStudioModelToken,
  resetAStudioMigrationCache,
  responsesSseToChatCompletionsStream,
} from '../src/providers/astudio.ts'
import {
  BAILUCODE_PROVIDER_ID,
  bailucodeProvider,
  extractBailuBootState,
} from '../src/providers/bailucode.ts'
import worker from '../src/index.ts'
import type { Env } from '../src/env.ts'

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
}

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return await handler(url, init)
  }) as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

async function readAllText(res: Response): Promise<string> {
  return await res.text()
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const enc = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}.sig`
}

// ─────────────────── 1. 纯 Web Standard 与注册表纪律 ───────────────────

test('纯 Web Standard 红线：四家新供应商源码零 node:* / Buffer / process.env', () => {
  const files = [
    'src/providers/comate.ts',
    'src/providers/catpaw.ts',
    'src/providers/astudio.ts',
    'src/providers/bailucode.ts',
  ]
  for (const file of files) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.equal(/['"]node:/.test(code), false, `${file} 不得导入 node:* 内置模块`)
    assert.equal(/\bBuffer\b/.test(code), false, `${file} 不得使用 Buffer`)
    assert.equal(/\bprocess\./.test(code), false, `${file} 不得访问 process.*`)
  }
})

test('注册表纪律与模型路由：6 家全部注册、不挤动默认供应商且内置目录完备', () => {
  const ids = providerIds()
  assert.equal(ids[0], 'buddy')
  assert.equal(DEFAULT_PROVIDER, 'buddy')
  assert.equal(PROVIDERS[PROVIDERS.length - 1]?.id, 'meoo')

  for (const id of ['qwenwork', 'qwenwork-intl', 'comate', 'catpaw', 'astudio', 'bailucode']) {
    assert.notEqual(findProvider(id), undefined, `应已注册供应商 ${id}`)
    const split = splitModelName(`${id}/demo-model`, ids, DEFAULT_PROVIDER)
    assert.equal(split.provider, id)
    assert.equal(split.model, 'demo-model')
    assert.ok(
      getBuiltinModels().some((m) => m.provider === id),
      `getBuiltinModels 应包含 ${id} 的兜底模型`,
    )
  }

  // 规范名归并
  assert.equal(canonicalKeyFor('astudio', 'xdeepseek-flash-in', 'DeepSeek-V4.1-Flash').key, 'deepseek-v4-1-flash')
  assert.equal(canonicalKeyFor('astudio', 'zhipu/glm-5.4', 'GLM-5.4').key, 'glm-5-4')
  assert.equal(canonicalKeyFor('catpaw', 'deepseek-v4-flash', 'DeepSeek-V4-Flash').key, 'deepseek-v4-flash')
  assert.equal(canonicalKeyFor('qwenwork', 'qwen3.8-max-preview', 'Qwen3.8-Max').key, 'qwen3-8-max')
})

test('凭据自动识别精确分流且绝不抢占其他供应商', () => {
  // 1) OpenCode 裸 sk-... 仍归 opencode，不被 bailucode 抢走
  const oc = parseCredentialAnywhere('sk-opencode-1234567890')
  assert.equal(oc.provider.id, 'opencode')

  // 2) bailucode 显式声明或前缀/对象形态归 bailucode
  const blBare = parseCredentialAnywhere('bailucode:sk-bailu12345678')
  assert.equal(blBare.provider.id, 'bailucode')
  assert.equal(blBare.credential.accessToken, 'sk-bailu12345678')
  const blExplicit = parseCredentialAnywhere('sk-bailu-direct-9999', 'bailucode')
  assert.equal(blExplicit.provider.id, 'bailucode')
  const blObj = parseCredentialAnywhere({ provider: 'bailucode', apiKey: 'sk-bailu-obj-1234', session: 'session_token=abc' })
  assert.equal(blObj.provider.id, 'bailucode')
  assert.equal(blObj.credential.extras['session'], 'session_token=abc')

  // 3) Comate 识别 license 字段 / 前缀
  const cm = parseCredentialAnywhere({ license: '550e8400-e29b-41d4-a716-446655440000', cookie: 'BDUSS=xyz' })
  assert.equal(cm.provider.id, 'comate')
  assert.equal(cm.credential.extras['cookie'], 'BDUSS=xyz')
  const cmBare = parseCredentialAnywhere('comate:550e8400-e29b-41d4-a716-446655440000')
  assert.equal(cmBare.provider.id, 'comate')

  // 4) CatPaw 识别桌面端 auth.json 形态
  const cp = parseCredentialAnywhere({ auth: { accessToken: 'cp-passport-token-123456' }, account: { uid: '9988', name: '妙手测试' } })
  assert.equal(cp.provider.id, 'catpaw')
  assert.equal(cp.credential.uid, '9988')
  assert.equal(cp.credential.nickname, '妙手测试')

  // 5) AStudio 识别桌面端 astron-session.json 形态
  const jwt = makeFakeJwt({ uid: '18800001111' })
  const asCred = parseCredentialAnywhere({
    modelBearerToken: jwt,
    token: 'web-tok',
    accountId: '18800001111',
    ssoSessionId: 'sso-999',
  })
  assert.equal(asCred.provider.id, 'astudio')
  assert.equal(asCred.credential.uid, '18800001111')
  assert.equal(asCred.credential.extras['ssoSessionId'], 'sso-999')

  // 6) QwenWork 国内/国际与 Qoder/QoderCN 互不串号
  const qwCn = parseCredentialAnywhere({
    provider: 'qwenwork',
    deviceToken: 'dt-cn',
    deviceRefresh: 'dr-cn',
    uid: 'qw-u1',
    machineId: 'm1',
  })
  assert.equal(qwCn.provider.id, 'qwenwork')
  const qwIntl = parseCredentialAnywhere({
    domain: 'https://gateway.qwenwork.ai',
    security_oauth_token: 'dt-intl',
    uid: 'qw-u2',
    machine_id: 'm2',
  })
  assert.equal(qwIntl.provider.id, 'qwenwork-intl')
  const qdCn = parseCredentialAnywhere({
    domain: 'https://qoder.cn',
    security_oauth_token: 'qd-cn-tok',
    uid: 'qd-u1',
    machine_id: 'm3',
  })
  assert.equal(qdCn.provider.id, 'qodercn')

  // 7) 通用 { accessToken, uid } 仍归 buddy 兜底
  const wb = parseCredentialAnywhere({ accessToken: makeFakeJwt({ sub: 'wb1' }), uid: 'wb1' })
  assert.equal(wb.provider.id, 'buddy')
})

// ─────────────────── 2. QwenWork & QwenWork Intl ───────────────────

test('QwenWork 与 QwenWork Intl：设备码登录、刷新、目录、余额与对话完整协议', async () => {
  resetQoderCatalogCache()
  // ① 设备码启动 URL 校验
  const cnSess = await startQoderLogin('qwenwork')
  const cnUrl = new URL(cnSess.loginUrl)
  assert.equal(cnUrl.origin, 'https://gateway.qwenwork.cn')
  assert.equal(cnUrl.searchParams.get('redirect_uri'), 'qwenwork-cn://')
  assert.equal(cnUrl.searchParams.get('client_id'), 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb')

  const intlSess = await startQoderLogin('qwenwork-intl')
  const intlUrl = new URL(intlSess.loginUrl)
  assert.equal(intlUrl.origin, 'https://gateway.qwenwork.ai')
  assert.equal(intlUrl.searchParams.get('redirect_uri'), 'qwenwork://')
  assert.equal(intlUrl.searchParams.get('client_id'), 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a')

  assert.equal(qwenworkProvider.capabilities.checkin, false)
  assert.equal(qwenworkIntlProvider.capabilities.checkin, false)

  // ② 轮询 + 补 biz 身份 + 续期 + 余额 + 模型目录（含 freePricing=false）
  const seenCalls: Array<{ url: string; headers: Record<string, string>; body?: string }> = []
  let pollStep = 0
  await withMockFetch(
    (url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seenCalls.push({ url, headers, body: typeof init?.body === 'string' ? init.body : undefined })
      if (url.includes('/api/v1/deviceToken/poll')) {
        pollStep += 1
        if (pollStep === 1) return new Response('{}', { status: 404 })
        return Response.json({ token: 'dt-1', refresh_token: 'dr-1', user_id: 'u-biz', expires_in: 3600 })
      }
      if (url.includes('/api/v1/adapter/user/account-context') && url.includes('data_sharing')) {
        return Response.json({
          data: {
            user: { id: 'u-biz', name: '千问团队号', is_biz: true },
            organization: { org_id: 'org-1', team_id: 'team-7' },
          },
        })
      }
      if (url.includes('/api/v1/adapter/user/account-context')) {
        return Response.json({
          data: {
            user: { id: 'u-personal', is_biz: false },
            plan: { name: 'Free' },
            quota: { total: null, used: null, remaining: 2098.63, exceeded: false },
          },
        })
      }
      if (url.includes('/api/v1/adapter/user/wallets')) {
        const soon = new Date(Date.now() + 3 * 3600_000).toISOString()
        const later = new Date(Date.now() + 30 * 86_400_000).toISOString()
        return Response.json({
          data: {
            daily_credits: { total_balance: 98.6 },
            longterm_credits: { total_balance: 2000 },
            active_wallets: {
              wallets: [
                { balance: 98.6, valid_to: soon },
                { balance: 2000, valid_to: later },
              ],
            },
          },
        })
      }
      if (url.includes('/api/v1/deviceToken/refresh')) {
        return Response.json({ device_token: 'dt-2', refresh_token: 'dr-2', expires_in: 7200 })
      }
      if (url.includes('/algo/api/v2/model/list')) {
        return Response.json({
          qwork: [
            { key: 'qwork-auto', display_name: 'Standard｜Qwen3.8-Flash', enable: true, price_factor: 0, is_free: null, max_input_tokens: 200000 },
            { key: 'qwork-free', display_name: 'Free Tier', enable: true, price_factor: 0, is_free: true, max_input_tokens: 128000 },
          ],
        })
      }
      return new Response('not found', { status: 404 })
    },
    async () => {
      const pending = await pollQoderLogin(cnSess, AbortSignal.timeout(5000))
      assert.equal(pending, undefined)
      const cred = await pollQoderLogin(cnSess, AbortSignal.timeout(5000))
      assert.ok(cred !== undefined)
      assert.equal(cred.provider, 'qwenwork')

      // 校验 QwenWork OpenAPI 请求头
      const pollCall = seenCalls.find((c) => c.url.includes('/deviceToken/poll'))
      assert.equal(pollCall?.headers['User-Agent'], 'qoderwork/1.2.1')
      assert.equal(pollCall?.headers['X-QwenWork-Version'], '1.2.1')

      // 补 biz 身份
      const nick = await fetchQoderUserNickname('qwenwork', cred, AbortSignal.timeout(5000))
      assert.equal(nick, '千问团队号')
      assert.equal(cred.extras['identity'], 'biz')
      assert.equal(cred.extras['teamId'], 'team-7')

      // biz 账号续期带 target=biz & team_id & client_id & redirect_uri
      const refreshed = await qwenworkProvider.refresh!(cred, AbortSignal.timeout(5000))
      assert.equal(refreshed.accessToken, 'dt-2')
      const refreshCall = seenCalls.find((c) => c.url.includes('/deviceToken/refresh'))
      assert.deepEqual(JSON.parse(refreshCall!.body!), {
        refresh_token: 'dr-1',
        target: 'biz',
        team_id: 'team-7',
        client_id: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
        redirect_uri: 'qwenwork-cn://',
      })

      // 个人账号余额读 account-context + wallets 并计算最早到期批次
      const bal = await qwenworkProvider.balance!(cred, AbortSignal.timeout(5000))
      assert.equal(bal.total, 2098.63)
      assert.equal(bal.expiring, 98.6)
      assert.ok(bal.earliestExpiry > Date.now())
      assert.equal(bal.packages.length, 2)

      // 国际版模型目录：freePricing=false ⇒ price_factor=0 且 is_free=null 不标为免费
      const intlCred: ProviderCredential = {
        provider: 'qwenwork-intl',
        uid: 'u-intl',
        accessToken: 'dt-intl',
        refreshToken: 'dr-intl',
        expiresAt: 0,
        nickname: 'Intl',
        extras: { machineId: 'mid-intl' },
      }
      const intlModels = await qwenworkIntlProvider.listModels(intlCred, AbortSignal.timeout(5000))
      assert.equal(intlModels.find((m) => m.id === 'qwork-auto')?.isFree, false)
      assert.equal(intlModels.find((m) => m.id === 'qwork-free')?.isFree, true)

      // 国际版续期走 gateway.qwenwork.ai 且携带 wrapper client_id 与 qwenwork://
      seenCalls.length = 0
      await qwenworkIntlProvider.refresh!(intlCred, AbortSignal.timeout(5000))
      const intlRef = seenCalls.find((c) => c.url.includes('gateway.qwenwork.ai/api/v1/deviceToken/refresh'))
      assert.ok(intlRef !== undefined)
      assert.deepEqual(JSON.parse(intlRef.body!), {
        refresh_token: 'dr-intl',
        target: 'c',
        client_id: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
        redirect_uri: 'qwenwork://',
      })
    },
  )

  // 验证产品配置元数据
  const prod = buildQoderProduct('qwenwork')
  assert.equal(prod.clientMetadata.client_type, '6')
  assert.equal(prod.clientMetadata.scene, 'qwork')
  assert.equal(prod.cosyVersion, '1.1.59')
})

// ─────────────────── 3. Baidu Comate（文心快码） ───────────────────

test('Baidu Comate：设备码登录、模型列表、SSE 对话（含思考/工具/用量）与余额查询', async () => {
  const sess = startComateLogin()
  const authUrl = new URL(sess.authUrl)
  assert.equal(authUrl.origin, 'https://comate.baidu.com')
  assert.equal(authUrl.searchParams.get('track'), 'COMATE_CLI')
  assert.equal(authUrl.searchParams.get('clientId'), sess.clientId)

  let tokenReady = false
  let uploadedImage = false

  await withMockFetch(
    (url, init) => {
      if (url.includes('/api/client/generate/token')) {
        if (!tokenReady) {
          tokenReady = true
          return Response.json({ status: 'WAIT', data: '' })
        }
        return Response.json({ status: 'OK', data: 'temp-token-abc' })
      }
      if (url.includes('/api/client/key')) {
        const hdrs = (init?.headers ?? {}) as Record<string, string>
        assert.equal(hdrs['token'], 'temp-token-abc')
        return Response.json({ status: 'OK', data: { key: 'lic-uuid-12345678', displayName: '百度开发者' } })
      }
      if (url.includes('/api/v2/api/models/available')) {
        return Response.json({
          code: 200,
          data: [
            {
              modelId: 'glm-5.3',
              displayName: 'GLM-5.3',
              maxContextWindow: 200,
              ratio: '0.5x',
              supportImage: true,
              supportThinking: true,
              thinkingConfig: { switchable: true },
              effortConfig: { levels: ['low', 'high'], defaultLevel: 'high' },
            },
          ],
        })
      }
      if (url.includes('/v1/file/upload')) {
        uploadedImage = true
        return Response.json({ code: 200, data: { id: 'img-1', url: 'https://comate.baidu.com/f/1' } })
      }
      if (url.includes('/v2/conversation')) {
        return Response.json({ code: 200, data: { id: 'conv-1' } })
      }
      if (url.includes('/v2/task')) {
        return Response.json({ code: 200, data: { taskId: 'task-1' } })
      }
      if (url.includes('/v2/execute')) {
        return sseResponse([
          `data: ${JSON.stringify({ content: { type: 'TEXT', detail: { reasoningDelta: '先思考一下' } } })}\n\n`,
          `data: ${JSON.stringify({ content: { type: 'TEXT', detail: { delta: '你好，这是答案' } } })}\n\n`,
          `data: ${JSON.stringify({ content: { type: 'TEXT', detail: { delta: '<tool_call_call id="c1" name="get_weather"><arguments>{"city":"北京"}</arguments></tool_call_call>' } } })}\n\n`,
          `data: ${JSON.stringify({ content: { type: 'TOKEN_USAGE', detail: { usage: { inputTokens: 12, outputTokens: 8, cachedInputTokens: 4 } } } })}\n\n`,
          'data: [DONE]\n\n',
        ])
      }
      if (url.includes('/api/user/agent/balance')) {
        return Response.json({
          status: 'OK',
          data: {
            seatPoints: { total: 500, used: 100, available: 400 },
            giftPoints: { total: 50, used: 10, available: 40 },
            seatPointsNextUpdate: new Date(Date.now() + 86_400_000).toISOString(),
          },
        })
      }
      return new Response('404', { status: 404 })
    },
    async () => {
      assert.equal(await pollComateLogin(sess, AbortSignal.timeout(5000)), undefined)
      const cred = await pollComateLogin(sess, AbortSignal.timeout(5000))
      assert.ok(cred !== undefined)
      assert.equal(cred.provider, COMATE_PROVIDER_ID)
      assert.equal(cred.accessToken, 'lic-uuid-12345678')
      assert.equal(cred.nickname, '百度开发者')

      // 模型列表
      const models = await comateProvider.listModels(cred, AbortSignal.timeout(5000))
      assert.equal(models.length, 1)
      assert.equal(models[0]!.id, 'glm-5.3')
      assert.equal(models[0]!.contextWindow, 200_000)
      assert.equal(models[0]!.priceFactor, 0.5)
      assert.equal(models[0]!.supportsImage, true)
      assert.deepEqual(models[0]!.reasoningEfforts, ['low', 'high'])
      assert.equal(models[0]!.canDisableThinking, true)

      // 对话（含内联 base64 图片上传 + 思考 + XML 工具调用 + usage）
      const chatRes = await comateProvider.chat(cred, {
        model: 'glm-5.3',
        body: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: '看看这张图并查北京天气' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
              ],
            },
          ],
          tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
        },
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(chatRes.status, 200)
      assert.equal(uploadedImage, true)
      const sseText = await readAllText(chatRes)
      assert.ok(sseText.includes('"reasoning_content":"先思考一下"'))
      assert.ok(sseText.includes('"content":"你好，这是答案"'))
      assert.ok(sseText.includes('"name":"get_weather"'))
      assert.ok(sseText.includes('"finish_reason":"tool_calls"'))
      assert.ok(sseText.includes('"prompt_tokens":12'))
      assert.ok(sseText.includes('data: [DONE]'))

      // 无 Cookie 查余额报错提示清晰
      await assert.rejects(() => comateProvider.balance!(cred, AbortSignal.timeout(5000)), /BDUSS/)

      // 带 BDUSS Cookie 查余额成功
      cred.extras['cookie'] = 'BDUSS=secret-value'
      const bal = await comateProvider.balance!(cred, AbortSignal.timeout(5000))
      assert.equal(bal.total, 440)
      assert.equal(bal.packages.length, 2)
      assert.equal(bal.expiring, 400)
      assert.ok(bal.earliestExpiry > Date.now())
    },
  )

  // model.unavailable 映射为 503 且可重试换号
  await withMockFetch(
    (url) => {
      if (url.includes('/v2/conversation')) return Response.json({ code: 200, data: { id: 'c2' } })
      if (url.includes('/v2/task')) return Response.json({ code: 200, data: { taskId: 't2' } })
      return sseResponse([
        `data: ${JSON.stringify({ content: { type: 'EXCEPTION', detail: { exceptionMsg: 'model.unavailable' } } })}\n\n`,
      ])
    },
    async () => {
      const cred = comateProvider.parseCredential('lic-uuid-99999999')
      await assert.rejects(
        () => comateProvider.chat(cred, { model: 'glm-5.3', body: { messages: [{ role: 'user', content: 'hi' }] }, signal: AbortSignal.timeout(5000) }),
        (err: unknown) => err instanceof ProviderError && err.httpStatus === 503 && err.retryable === true,
      )
    },
  )
})

// ─────────────────── 4. 妙手 CatPaw（美团） ───────────────────

test('妙手 CatPaw：网页 poll-token 登录、模型合并、差分流、余额 X-Auth-Token 与 402 门禁', async () => {
  resetCatPawModelCache()
  let polled = 0
  await withMockFetch(
    (url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>
      if (url.includes('/passport/login-config')) {
        return Response.json({ data: { loginEntryUrl: 'https://passport.meituan.com/login' } })
      }
      if (url.includes('/passport/poll-token')) {
        polled += 1
        return Response.json({ data: polled === 1 ? null : 'catpaw-live-token-xyz' })
      }
      if (url.includes('/passport/current-user')) {
        assert.equal(hdrs['X-Auth-Token'], 'catpaw-live-token-xyz')
        return Response.json({ data: { userId: 'u-cp-1', userName: '美团用户' } })
      }
      if (url.includes('/api/agent/maas/model-types')) {
        assert.equal(hdrs['Cookie'], 'X-Passport-Token=catpaw-live-token-xyz')
        return Response.json({
          code: 0,
          data: [
            { modelTypeId: 105, modelTypeName: 'LongCat-2.5', description: 'LongCat 2.5', supportImage: true, extendedInfo: JSON.stringify({ marketingCopy: '限时免费', rateMultiplier: '0x' }) },
            { modelTypeId: -1, modelTypeName: 'MyCustom', provider: 'USER_CUSTOM' },
          ],
        })
      }
      if (url.includes('/api/gateway/credit/balance')) {
        // 铁律：必须发 X-Auth-Token，绝不发 Cookie
        assert.equal(hdrs['X-Auth-Token'], 'catpaw-live-token-xyz')
        assert.equal(hdrs['Cookie'], undefined)
        const nextRefresh = String(Date.now() + 7 * 86_400_000)
        return Response.json({
          code: 0,
          data: { availableCredits: 320.5, userPlan: { planName: '妙手 Pro', nextRefreshTime: nextRefresh } },
        })
      }
      if (url.includes('/conversation/round')) {
        const body = JSON.parse(String(init?.body))
        assert.equal(body.source, 'CatX')
        assert.equal(body.mode, 'CATX_APP')
        return Response.json({ code: 0 })
      }
      if (url.includes('/conversation/event')) {
        return Response.json({ code: 0 })
      }
      if (url.includes('/conversation/turn')) {
        return sseResponse([
          `data: ${JSON.stringify({ message: { model: 'longcat-2.0', content: [{ type: 'text', text: '你', reasoningContent: '思' }] } })}\n\n`,
          `data: ${JSON.stringify({ message: { model: 'longcat-2.0', content: [{ type: 'text', text: '你好世界', reasoningContent: '思考完成' }] }, contextInfo: { usage: { prompt_tokens: 10, completion_tokens: 5, cache_read_tokens: 100 } } })}\n\n`,
          'data: [DONE]\n\n',
        ])
      }
      return new Response('404', { status: 404 })
    },
    async () => {
      const sess = await startCatPawLogin(AbortSignal.timeout(5000))
      assert.ok(sess.authUrl.includes(`sid=${sess.sid}`))
      assert.equal(await pollCatPawLogin(sess, AbortSignal.timeout(5000)), undefined)
      const cred = await pollCatPawLogin(sess, AbortSignal.timeout(5000))
      assert.ok(cred !== undefined)
      assert.equal(cred.provider, CATPAW_PROVIDER_ID)
      assert.equal(cred.uid, 'u-cp-1')
      assert.equal(cred.nickname, '美团用户')

      // 动态模型合并 + 过滤 USER_CUSTOM + 强制 supportsImage=false
      const models = await catpawProvider.listModels(cred, AbortSignal.timeout(5000))
      const lc25 = models.find((m) => m.id === 'longcat-2.5')
      assert.ok(lc25 !== undefined)
      assert.equal(lc25.isFree, true)
      assert.equal(lc25.supportsImage, false)
      assert.equal(models.some((m) => m.id === 'mycustom'), false)

      // 余额
      const bal = await catpawProvider.balance!(cred, AbortSignal.timeout(5000))
      assert.equal(bal.total, 320.5)
      assert.equal(bal.expiring, 320.5)
      assert.ok(bal.earliestExpiry > Date.now())

      // 拒绝图片（400）
      await assert.rejects(
        () =>
          catpawProvider.chat(cred, {
            model: 'longcat-2.0',
            body: { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }] },
            signal: AbortSignal.timeout(5000),
          }),
        (err: unknown) => err instanceof ProviderError && err.httpStatus === 400,
      )

      // 累积式差分流转 OpenAI SSE + 缓存折算 prompt_tokens
      const res = await catpawProvider.chat(cred, {
        model: 'longcat-2.0',
        body: { messages: [{ role: 'user', content: '你好' }] },
        signal: AbortSignal.timeout(5000),
      })
      const text = await readAllText(res)
      assert.ok(text.includes('"content":"你"'))
      assert.ok(text.includes('"content":"好世界"'))
      assert.ok(text.includes('"reasoning_content":"思"'))
      assert.ok(text.includes('"reasoning_content":"考完成"'))
      assert.ok(text.includes('"prompt_tokens":110'))
      assert.ok(text.includes('data: [DONE]'))
    },
  )

  // HTTP 200 余额不足门禁识别为 402 credit_exhausted
  await withMockFetch(
    (url) => {
      if (url.includes('/round')) return Response.json({ code: 0 })
      if (url.includes('/event')) return Response.json({ code: 0 })
      return sseResponse([
        `data: ${JSON.stringify({ message: { content: [{ type: 'text', text: '当前余额不足以完成本次操作，请前往充值' }] } })}\n\n`,
        'data: [DONE]\n\n',
      ])
    },
    async () => {
      const cred = catpawProvider.parseCredential('catpaw-token-quota-test')
      await assert.rejects(
        () => catpawProvider.chat(cred, { model: 'longcat-2.0', body: { messages: [{ role: 'user', content: 'hi' }] }, signal: AbortSignal.timeout(5000) }),
        (err: unknown) => err instanceof ProviderError && err.httpStatus === 402 && err.kind === 'credit_exhausted',
      )
    },
  )
})

// ─────────────────── 5. AStudio（讯飞星辰） ───────────────────

test('AStudio：换发凭据、目录补位、Responses 转 Chat SSE、429 窥探、双池余额与流水实证签到', async () => {
  resetAStudioMigrationCache()
  const jwt = makeFakeJwt({ uid: '13800138000' })

  // 封禁账号拒绝导入
  assert.throws(() => astudioProvider.parseCredential({ banned: true, modelBearerToken: jwt }), /封禁/)

  // 仅网页会话换发模型凭据
  const webOnly = astudioProvider.parseCredential({
    provider: 'astudio',
    accountId: '13800138000',
    ssoSessionId: 'sso-abc',
    token: 'tok-xyz',
  })
  let migrated = false
  let completeCalled = 0
  let grantAppeared = false

  await withMockFetch(
    (url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>
      if (url.includes('auth/bearer-token')) {
        assert.equal(hdrs['clientType'], '21')
        assert.ok(hdrs['cookie']?.includes('ssoSessionId=sso-abc'))
        return Response.json({ flag: true, code: 0, data: { modelBearerToken: jwt } })
      }
      if (url.includes('/model-manager/models')) {
        return Response.json({
          data: {
            models: [
              {
                slug: 'spark-x2.6-4b',
                display_name: 'Spark-X2.6-Lite',
                context_window: 1048576,
                max_output_tokens: 110000,
                input_modalities: ['text'],
                visibility: 'list',
                supported_in_api: true,
                badge: { text: { en: 'Free' } },
                supported_reasoning_levels: [{ effort: 'none' }, { effort: 'high' }],
              },
              {
                slug: 'zhipu/glm-5.3',
                display_name: 'GLM-5.3',
                visibility: 'hidden',
                supported_in_api: false,
              },
            ],
          },
        })
      }
      if (url.includes('/billing-migration/api/migration/start')) {
        migrated = true
        return Response.json({ ok: true })
      }
      if (url.includes('/model-gateway/v1/responses')) {
        const body = JSON.parse(String(init?.body))
        assert.equal(body.user, '13800138000')
        assert.equal(body.instructions, '你是一个助手')
        assert.equal(hdrs['clientType'], '21')
        return sseResponse([
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created' })}\n\n`,
          `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: '推理中' })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '星辰回复' })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'read_file' } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":"a.ts"}' })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } })}\n\n`,
        ])
      }
      if (url.includes('points/balance')) {
        return Response.json({
          flag: true,
          code: 0,
          data: { totalBalance: 500, sparkTotalBalance: 150, activityBalance: 0 },
        })
      }
      if (url.includes('membership/plan-config')) {
        return Response.json({ flag: true, code: 0, data: { dailyLoginEnabled: true } })
      }
      if (url.includes('points/details')) {
        // 余额 60 天流水分页与签到当日流水
        if (url.includes('pageNum=1') && !grantAppeared && completeCalled === 0) {
          const expSoon = new Date(Date.now() + 2 * 86_400_000).toISOString()
          const expLater = new Date(Date.now() + 20 * 86_400_000).toISOString()
          return Response.json({
            flag: true,
            code: 0,
            data: {
              items: [
                { assetCode: 'SPARK_POINTS', amount: 100, expireTime: expSoon },
                { assetCode: 'SPARK_POINTS', amount: 100, expireTime: expLater },
              ],
            },
          })
        }
        return Response.json({
          flag: true,
          code: 0,
          data: {
            items: grantAppeared
              ? [{ direction: 'CREDIT', operation: 'GRANT', reason: '每日登录赠送', amount: 100 }]
              : [],
          },
        })
      }
      if (url.includes('client-popups/pending')) {
        return Response.json({
          flag: true,
          code: 0,
          data: [
            { componentType: 'DOWNLOAD_REWARD', popupId: 1, instanceKey: 'skip-me' },
            { componentType: 'DAILY_REWARD_DIALOG', popupId: 42, instanceKey: 'inst-42' },
          ],
        })
      }
      if (url.includes('client-popups/complete')) {
        completeCalled += 1
        const body = JSON.parse(String(init?.body))
        assert.deepEqual(body, { popupId: 42, instanceKey: 'inst-42' })
        grantAppeared = true
        return Response.json({ flag: true, code: 0, data: { ok: true } })
      }
      return new Response('404', { status: 404 })
    },
    async () => {
      // ① 单独验证换发函数
      const exchanged = await exchangeAStudioModelToken({ accountId: '13800138000', ssoSessionId: 'sso-abc' }, AbortSignal.timeout(5000))
      assert.equal(exchanged, jwt)

      // ② 目录拉取自动触发换发 + EXTRA_CATALOG 补位（不复活 hidden 的 zhipu/glm-5.3）
      const models = await astudioProvider.listModels(webOnly, AbortSignal.timeout(5000))
      assert.equal(models.find((m) => m.id === 'spark-x2.6-4b')?.isFree, true)
      assert.equal(models.some((m) => m.id === 'xdeepseek-flash-in'), true)
      assert.equal(models.some((m) => m.id === 'zhipu/glm-5.3'), false, '目录显式 hidden 的模型不可被补位表复活')

      // ③ 对话触发新计费迁移 + Responses SSE 转 Chat Completions SSE
      const res = await astudioProvider.chat(webOnly, {
        model: 'spark-x2.6-4b',
        body: {
          messages: [
            { role: 'system', content: '你是一个助手' },
            { role: 'user', content: '读取 a.ts' },
          ],
          tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
        },
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(migrated, true)
      const sse = await readAllText(res)
      assert.ok(sse.includes('"reasoning_content":"推理中"'))
      assert.ok(sse.includes('"content":"星辰回复"'))
      assert.ok(sse.includes('"name":"read_file"'))
      assert.ok(sse.includes('\\"path\\":\\"a.ts\\"'))
      assert.ok(sse.includes('"finish_reason":"tool_calls"'))
      assert.ok(sse.includes('"prompt_tokens":20'))

      // ④ 双池余额：星火余额 150 摊到 20天后(100) + 2天后(50) ⇒ 最早到期剩余应为 50
      const bal = await astudioProvider.balance!(webOnly, AbortSignal.timeout(5000))
      assert.equal(bal.total, 650)
      assert.equal(bal.expiring, 50)
      assert.ok(bal.earliestExpiry > Date.now())

      // ⑤ 首次签到：仅 complete DAILY_REWARD_DIALOG 并经流水验证
      const ck1 = await astudioProvider.checkin!(webOnly, AbortSignal.timeout(5000))
      assert.equal(ck1.alreadyDone, false)
      assert.equal(ck1.gained, 100)
      assert.equal(completeCalled, 1)

      // ⑥ 重复签到：流水优先，零写返回 alreadyDone=true
      const ck2 = await astudioProvider.checkin!(webOnly, AbortSignal.timeout(5000))
      assert.equal(ck2.alreadyDone, true)
      assert.equal(ck2.gained, 100)
      assert.equal(completeCalled, 1, '已有流水时不得再次 POST complete')
    },
  )

  // 流开头 no valid authorization 窥探转 429 credit_exhausted
  await withMockFetch(
    (url) => {
      if (url.includes('/billing-migration')) return Response.json({ ok: true })
      return sseResponse([
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created' })}\n\n`,
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { message: 'no valid authorization: insufficient quota' } })}\n\n`,
      ])
    },
    async () => {
      const cred = astudioProvider.parseCredential({ modelBearerToken: jwt })
      await assert.rejects(
        () => astudioProvider.chat(cred, { model: 'spark-x2.6', body: { messages: [{ role: 'user', content: 'hi' }] }, signal: AbortSignal.timeout(5000) }),
        (err: unknown) => err instanceof ProviderError && err.httpStatus === 429 && err.kind === 'credit_exhausted',
      )
    },
  )

  // 验证纯函数载荷构造与流转换导出
  const p = buildAStudioResponsesPayload('spark-x2.6', { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }, 'u1')
  assert.deepEqual(p['reasoning'], { effort: 'high' })
  assert.equal(typeof responsesSseToChatCompletionsStream, 'function')
})

// ─────────────────── 6. BAILU（白鹿 AI） ───────────────────

test('BAILU 白鹿：wl-boot-data / var S 解析、模型目录、对话透传、余额与每日三项签到（含人机验证）', async () => {
  // 新版 wl-boot-data 与旧版 var S 双形态解析
  const bootHtml = `<script id="wl-boot-data" type="application/json">{"tokensPerCredit":2000,"state":{"code":{"planRemain":10,"addonTokens":4000},"api":{"usedEff":1000,"quotaEff":21000}}}</script><dt>用量重置</dt><dd>12月3日</dd>`
  const boot = extractBailuBootState(bootHtml)
  assert.equal(boot?.tokensPerCredit, 2000)
  const legacy = extractBailuBootState('<script>var S = {"code":{"planRemain":5,"addonTokens":1000}};</script>')
  assert.equal(legacy?.tokensPerCredit, 1000)

  const cred = bailucodeProvider.parseCredential({
    provider: BAILUCODE_PROVIDER_ID,
    apiKey: 'sk-bailu-live-123456',
    session: 'session_token=portal-cookie-val',
  })

  let claimMode: 'ok' | 'captcha' | 'all_done' = 'ok'

  await withMockFetch(
    (url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>
      assert.ok(String(hdrs['User-Agent'] ?? hdrs['user-agent'] ?? '').startsWith('free-llm-router-bailucode/'))
      if (url.endsWith('/models')) {
        return Response.json({ data: [{ id: 'bailu-2.9-preview', context_length: 1048576 }] })
      }
      if (url.endsWith('/chat/completions')) {
        return sseResponse([
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '白鹿响应' }, finish_reason: null }] })}\n\n`,
          'data: [DONE]\n\n',
        ])
      }
      if (url === 'https://bailucode.com/auth/') {
        const claims =
          claimMode === 'all_done'
            ? [
                { id: 'checkin', claimed: true, reward: 50 },
                { id: 'anthropic', claimed: true, reward: 100 },
                { id: 'openclaw', claimed: true, reward: 200 },
              ]
            : [
                { id: 'checkin', claimed: false, reward: 50 },
                { id: 'anthropic', claimed: false, reward: 100 },
                { id: 'openclaw', claimed: true, reward: 200 },
              ]
        const state = {
          code: { planRemain: 20, planQuota: 100, addonTokens: 5000 },
          api: { usedEff: 2000, quotaEff: 102000 },
          packs: [{ id: 'anthropic', q: 50000, u: 10000 }],
          claims,
        }
        return new Response(
          `<html><script id="wl-boot-data" type="application/json">${JSON.stringify({ tokensPerCredit: 1000, state })}</script></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
      }
      if (url.includes('/api/auth') || url.includes('/api/api_keys')) {
        if (claimMode === 'captcha') {
          return Response.json({ success: false, message: '请先完成 Cap 人机验证' })
        }
        return Response.json({ success: true })
      }
      return new Response('404', { status: 404 })
    },
    async () => {
      const models = await bailucodeProvider.listModels(cred, AbortSignal.timeout(5000))
      assert.equal(models[0]?.id, 'bailu-2.9-preview')
      assert.equal(models[0]?.supportsImage, true)

      const chatRes = await bailucodeProvider.chat(cred, {
        model: 'bailu-2.9-preview',
        body: { messages: [{ role: 'user', content: 'hi' }] },
        signal: AbortSignal.timeout(5000),
      })
      assert.ok((await readAllText(chatRes)).includes('白鹿响应'))

      const bal = await bailucodeProvider.balance!(cred, AbortSignal.timeout(5000))
      assert.equal(bal.total, 25)
      assert.equal(bal.packages.length, 3)

      // 签到成功领取 2 项
      const ckOk = await bailucodeProvider.checkin!(cred, AbortSignal.timeout(5000))
      assert.equal(ckOk.alreadyDone, false)
      assert.equal(ckOk.gained, 150)

      // 人机验证被拒 → requiresManual=true（绝不谎报已签）
      claimMode = 'captcha'
      const ckCap = await bailucodeProvider.checkin!(cred, AbortSignal.timeout(5000))
      assert.equal(ckCap.alreadyDone, false)
      assert.equal(ckCap.gained, 0)
      assert.equal(ckCap.requiresManual, true)

      // 三项皆已领 → alreadyDone=true
      claimMode = 'all_done'
      const ckDone = await bailucodeProvider.checkin!(cred, AbortSignal.timeout(5000))
      assert.equal(ckDone.alreadyDone, true)
    },
  )

  // Cloudflare 403 HTML 给出明确提示
  await withMockFetch(
    () => new Response('<html><title>Just a moment...</title></html>', { status: 403, headers: { 'content-type': 'text/html' } }),
    async () => {
      await assert.rejects(
        () => bailucodeProvider.chat(cred, { model: 'bailu-2.8', body: { messages: [{ role: 'user', content: 'hi' }] }, signal: AbortSignal.timeout(5000) }),
        /Cloudflare/,
      )
    },
  )
})

// ─────────────────── 7. Worker 路由端到端（comate / catpaw / qwenwork 登录） ───────────────────

test('Worker 管理路由：comate / catpaw / qwenwork / qwenwork-intl 登录启动与轮询接线', async () => {
  const sessions = new Map<string, Record<string, unknown>>()
  const savedCredentials: unknown[] = []
  const fakePool = {
    async saveLoginSession(state: string, payload: Record<string, unknown>) {
      sessions.set(state, payload)
    },
    async getLoginSession(state: string) {
      return sessions.get(state)
    },
    async removeLoginSession(state: string) {
      sessions.delete(state)
    },
    async createAccount() {},
    async revive() {},
    async putCredential(storageUid: string, cred: unknown) {
      savedCredentials.push({ storageUid, cred })
    },
    async updateBalance() {},
    async clearHardIfRecovered() {},
  }
  const fakeEnv = {
    API_KEY: 'master-test-key',
    CREDENTIAL_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ACCOUNT_POOL: {
      idFromName: () => 'pool-id',
      get: () => fakePool,
    },
  } as unknown as Env

  const adminHeaders = { authorization: 'Bearer master-test-key', 'content-type': 'application/json' }

  // ① Comate start + poll
  await withMockFetch(
    (url) => {
      if (url.includes('/api/client/generate/token')) return Response.json({ status: 'OK', data: 't-ok' })
      if (url.includes('/api/client/key')) return Response.json({ status: 'OK', data: { key: 'lic-route-12345678', displayName: 'Comate路由测试' } })
      return new Response('404', { status: 404 })
    },
    async () => {
      const startRes = await worker.fetch(
        new Request('https://router.test/admin/providers/login/start', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ provider: 'comate' }),
        }),
        fakeEnv,
      )
      assert.equal(startRes.status, 200)
      const startBody = (await startRes.json()) as { state: string; authUrl: string }
      assert.ok(startBody.authUrl.startsWith('https://comate.baidu.com/zh/login?'))

      const pollRes = await worker.fetch(
        new Request(`https://router.test/admin/providers/login/poll?state=${encodeURIComponent(startBody.state)}`, {
          headers: adminHeaders,
        }),
        fakeEnv,
      )
      assert.equal(pollRes.status, 200)
      const pollBody = (await pollRes.json()) as { done?: boolean; provider?: string; nickname?: string }
      assert.equal(pollBody.done, true)
      assert.equal(pollBody.provider, 'comate')
      assert.equal(pollBody.nickname, 'Comate路由测试')
    },
  )

  // ② CatPaw start + poll
  await withMockFetch(
    (url) => {
      if (url.includes('/passport/login-config')) return Response.json({ data: { loginEntryUrl: 'https://passport.meituan.com/login' } })
      if (url.includes('/passport/poll-token')) return Response.json({ data: 'catpaw-route-tok' })
      if (url.includes('/passport/current-user')) return Response.json({ data: { userId: 'cp-route-1', userName: '妙手路由' } })
      return new Response('404', { status: 404 })
    },
    async () => {
      const startRes = await worker.fetch(
        new Request('https://router.test/admin/providers/login/start', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ provider: 'catpaw' }),
        }),
        fakeEnv,
      )
      assert.equal(startRes.status, 200)
      const startBody = (await startRes.json()) as { state: string; authUrl: string }
      assert.ok(startBody.authUrl.includes('passport.meituan.com/login'))

      const pollRes = await worker.fetch(
        new Request(`https://router.test/admin/providers/login/poll?state=${encodeURIComponent(startBody.state)}`, {
          headers: adminHeaders,
        }),
        fakeEnv,
      )
      assert.equal(pollRes.status, 200)
      const pollBody = (await pollRes.json()) as { done?: boolean; provider?: string; uid?: string }
      assert.equal(pollBody.done, true)
      assert.equal(pollBody.provider, 'catpaw')
      assert.equal(pollBody.uid, 'catpaw:cp-route-1')
    },
  )

  // ③ QwenWork Intl start 路由
  const qwStart = await worker.fetch(
    new Request('https://router.test/admin/providers/login/start', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ provider: 'qwenwork-intl' }),
    }),
    fakeEnv,
  )
  assert.equal(qwStart.status, 200)
  const qwBody = (await qwStart.json()) as { authUrl: string; provider: string }
  assert.equal(qwBody.provider, 'qwenwork-intl')
  assert.ok(qwBody.authUrl.startsWith('https://gateway.qwenwork.ai/device/selectAccounts?'))

  // ④ login:false 的 astudio / bailucode 拒绝走 /login/start（403）
  for (const pid of ['astudio', 'bailucode']) {
    const blocked = await worker.fetch(
      new Request('https://router.test/admin/providers/login/start', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ provider: pid }),
      }),
      fakeEnv,
    )
    assert.equal(blocked.status, 403)
  }

  assert.ok(savedCredentials.length >= 2)
})
