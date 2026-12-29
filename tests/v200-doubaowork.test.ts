/**
 * DoubaoWork（豆包工作）供应商单元测试。
 *
 * 覆盖：纯 Web Standard 红线、只读签到红线、凭据解析、纯 HTTP 扫码登录与白名单/2156/2035、
 * 动态目录与 SSR 解析、工具桥接、SSE 10040/10000 分离与 usage、额度墙拦截、错误码分流、余额聚合与只读签到、STREAM_ERROR。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  doubaoworkProvider,
  DOUBAOWORK_PROVIDER_ID,
  DOUBAOWORK_DEFAULT_APP_ID,
  DOUBAOWORK_DEFAULT_WEB_PC_VERSION,
  DOUBAOWORK_FALLBACK_MODELS,
  DoubaoWorkProviderError,
  looksLikeDoubaoWorkCredential,
  parseDoubaoWorkCredential,
  isTrustedDoubaoUrl,
  startDoubaoWorkQrLogin,
  pollDoubaoWorkQrLogin,
  resolveDoubaoWorkModel,
  mapDoubaoWorkReasoningLevel,
  parseDoubaoWorkModels,
  parseDoubaoWorkSsrModels,
  decodeDoubaoWorkToolReply,
  DOUBAOWORK_TOOL_INSTRUCTION,
  parseDoubaoWorkResetAt,
  probeDoubaoWorkQuotaWall,
  classifyDoubaoWorkError,
  buildDoubaoWorkHeaders,
  buildDoubaoWorkQuery,
} from '../src/providers/doubaowork.ts'

import { ProviderError, type ProviderCredential } from '../src/providers/types.ts'

// ─────────────────────────── 测试工具 ───────────────────────────

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    return await handler(url, init)
  }) as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
}

async function readStreamText(res: Response): Promise<string> {
  return await res.text()
}

// ─────────────────────────── 1. 静态红线检查 ───────────────────────────

test('🔴 纯 Web Standard 红线：doubaowork.ts 零 node:* 导入且零 Buffer 使用', () => {
  for (const file of ['src/providers/doubaowork.ts']) {
    const src = readFileSync(file, 'utf8')
    const importLines = src.split('\n').filter((line) => /^\s*import\b/.test(line))
    for (const line of importLines) {
      assert.ok(!line.includes('node:'), `${file} 不得 import node:* 模块：${line}`)
    }
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, ''))
      .join('\n')
    assert.ok(!/\bBuffer\b/.test(stripped), `${file} 剥除注释后不得出现 Buffer 引用`)
  }
})

test('🔴 DoubaoWork 签到红线：代码中严禁出现 Web 写签到接口 /alice/ug/campaign/landing/checkin', () => {
  const src = readFileSync('src/providers/doubaowork.ts', 'utf8')
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n')
  assert.ok(
    !stripped.includes('landing/checkin'),
    'doubaowork.ts 运行代码绝不允许包含 /alice/ug/campaign/landing/checkin 写签到路径',
  )
})

// ─────────────────────────── 2. DoubaoWork 测试 ───────────────────────────

test('DoubaoWork: 凭据解析（裸 Cookie / Cookie JSON / 完整 JSON）与防抢占识别', () => {
  // 1. 裸 Cookie 字符串
  const c1 = parseDoubaoWorkCredential(
    'Cookie: sessionid=sess_abc123; passport_csrf_token=csrf_999; s_v_web_id=verify_xyz; uid_tt=u888',
  )
  assert.equal(c1.provider, DOUBAOWORK_PROVIDER_ID)
  assert.ok(c1.accessToken.includes('sessionid=sess_abc123'))
  assert.equal(c1.extras['passport_csrf_token'], 'csrf_999')
  assert.equal(c1.extras['s_v_web_id'], 'verify_xyz')
  assert.equal(c1.extras['app_id'], DOUBAOWORK_DEFAULT_APP_ID)
  assert.equal(c1.extras['pc_version'], DOUBAOWORK_DEFAULT_WEB_PC_VERSION)
  assert.equal(c1.extras['client_profile'], 'web', '纯 Cookie 导入默认 web 档（aid=497858）')
  assert.ok(/^[1-9]\d{18}$/.test(c1.extras['device_id'] ?? ''))
  assert.ok(c1.uid.startsWith('doubaowork-'))
  assert.ok(!c1.uid.includes('sess_abc123'), 'uid 不得泄露原始 sessionid')

  // 2. Cookie JSON 数组（过滤非 doubao.com 域名）
  const c2 = parseDoubaoWorkCredential([
    { name: 'sessionid_ss', value: 'ss_only_val', domain: '.doubao.com' },
    { name: 'evil', value: 'drop_me', domain: '.evil.com' },
    { name: 'passport_csrf_token', value: 'csrf_arr', domain: 'www.doubao.com' },
  ])
  assert.ok(c2.accessToken.includes('sessionid_ss=ss_only_val'))
  assert.ok(!c2.accessToken.includes('evil=drop_me'))
  assert.equal(c2.extras['passport_csrf_token'], 'csrf_arr')

  // 3. 完整凭据 JSON（web profile + 显式字段）
  const c3 = parseDoubaoWorkCredential({
    provider: 'doubaowork',
    cookie: 'sessionid=s3; s_v_web_id=verify_3',
    user_id_str: '900123456',
    nickname: '测试豆包号',
    device_id: '7400000000000000001',
    web_id: '7400000000000000002',
    app_id: '497858',
    pc_version: '2.36.99',
    client_profile: 'web',
  })
  assert.equal(c3.uid, '900123456')
  assert.equal(c3.nickname, '测试豆包号')
  assert.equal(c3.extras['device_id'], '7400000000000000001')
  assert.equal(c3.extras['web_id'], '7400000000000000002')
  assert.equal(c3.extras['app_id'], '497858')
  assert.equal(c3.extras['pc_version'], '2.36.99')
  assert.equal(c3.extras['client_profile'], 'web')

  // 4. 缺少 sessionid / sessionid_ss 必须抛错
  assert.throws(
    () => parseDoubaoWorkCredential('passport_csrf_token=only_csrf'),
    (err: unknown) => err instanceof ProviderError && /sessionid/.test(err.message),
  )

  // 5. matchesShape 防误判
  assert.equal(looksLikeDoubaoWorkCredential({ cookie: 'sessionid=abc' }), true)
  assert.equal(looksLikeDoubaoWorkCredential({ apiKey: 'sk-generic-123' }), false)
  assert.equal(looksLikeDoubaoWorkCredential({ accessToken: 'csk_1234567890abcdef' }), false)
})

test('DoubaoWork: 纯 HTTP 扫码登录完整链路与非 *.doubao.com 跳链拦截', async () => {
  const seenUrls: string[] = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    seenUrls.push(url)

    if (url.includes('/passport/web/get_qrcode/')) {
      return new Response(
        JSON.stringify({
          data: {
            token: 'qr_tok_001',
            qrcode: 'iVBORw0KGgoAAAANSUhEUg==',
            qrcode_index_url: 'https://www.doubao.com/qr?t=1',
            expire_time: Math.floor(Date.now() / 1000) + 180,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'passport_csrf_token=csrf_qr; Path=/' } },
      )
    }

    if (url.includes('/passport/web/check_qrconnect/')) {
      const hdrs = new Headers(init?.headers)
      assert.equal(hdrs.get('x-tt-passport-csrf-token'), 'csrf_qr', 'check_qrconnect 必须携带 x-tt-passport-csrf-token 防 2035 非法请求')
      assert.equal(hdrs.get('origin'), 'https://www.doubao.com')
      assert.ok(!url.includes('service='), '对齐上游 QR_PARAMS：不携带多余 service 参数')
      return new Response(
        JSON.stringify({
          data: {
            error_code: 0,
            status: 'confirmed',
            redirect_url: 'https://www.doubao.com/passport/sso/callback?ticket=ok',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'sessionid=qr_sess_888; Path=/' } },
      )
    }

    if (url.includes('/passport/sso/callback')) {
      return new Response('', {
        status: 302,
        headers: {
          location: 'https://www.doubao.com/chat/',
          'set-cookie': 's_v_web_id=verify_qr_fp; Path=/',
        },
      })
    }

    if (url.includes('/passport/account/info/v2/')) {
      return new Response(
        JSON.stringify({ data: { user_id_str: '77889900', name: '扫码用户' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    if (url === 'https://www.doubao.com/chat/') {
      const html = `<html><script>window._ROUTER_DATA = {"loaderData":{"chat_layout":{"chat_layout":{"aid":"1044603","pc_version":"2.36.11","launchCore":{"web_id":"7499887766554433221"}}}}};</script></html>`
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
    }

    return new Response('not found', { status: 404 })
  }) as typeof fetch

  const started = await startDoubaoWorkQrLogin(undefined, mockFetch)
  assert.equal(started.token, 'qr_tok_001')
  assert.ok(started.qrcode.startsWith('data:image/png;base64,'))
  assert.equal(started.cookies['passport_csrf_token'], 'csrf_qr')

  const polled = await pollDoubaoWorkQrLogin(started, undefined, mockFetch)
  assert.equal(polled.status, 'confirmed')
  assert.equal(polled.userId, '77889900')
  assert.equal(polled.webId, '7499887766554433221')
  assert.equal(polled.credential?.uid, '77889900')
  assert.equal(polled.credential?.nickname, '扫码用户')
  assert.ok(polled.credential?.accessToken.includes('sessionid=qr_sess_888'))
  assert.equal(polled.credential?.extras['web_id'], '7499887766554433221')

  // 白名单防外泄校验
  assert.equal(isTrustedDoubaoUrl('https://accounts.doubao.com/passport/web/get_qrcode/'), true)
  assert.equal(isTrustedDoubaoUrl('https://evil.com/doubao.com'), false)
  assert.equal(isTrustedDoubaoUrl('http://www.doubao.com/'), false)

  // 恶意 redirect_url 必须立即拦截
  const evilFetch = (async () =>
    new Response(
      JSON.stringify({ data: { status: 'confirmed', redirect_url: 'https://evil.example.com/steal' } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    () => pollDoubaoWorkQrLogin({ token: 'tok' }, undefined, evilFetch),
    (err: unknown) => err instanceof ProviderError && /白名单/.test(err.message),
  )

  // error_code=2035 等上游业务拒绝对话绝不可静默映射为 waiting 死转圈
  const err2035Fetch = (async () =>
    new Response(
      JSON.stringify({ data: { error_code: 2035, description: '非法请求' }, message: 'error' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    () => pollDoubaoWorkQrLogin({ token: 'tok', cookies: { passport_csrf_token: 'c1' } }, undefined, err2035Fetch),
    (err: unknown) => err instanceof ProviderError && /2035/.test(err.message) && err.retryable === false,
  )

  // 2156 是 Passport 短时频控：必须 retryable=true（保住登录会话），不能当终态销毁二维码
  const err2156Fetch = (async () =>
    new Response(
      JSON.stringify({ data: { error_code: 2156, description: '请求过于频繁' }, message: 'error' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  await assert.rejects(
    () => pollDoubaoWorkQrLogin({ token: 'tok', cookies: { passport_csrf_token: 'c1' } }, undefined, err2156Fetch),
    (err: unknown) => err instanceof ProviderError && /2156/.test(err.message) && err.retryable === true,
  )
})

test('DoubaoWork: 动态模型目录解析、8 模型兜底表、别名映射与思考档位映射', async () => {
  // 别名映射
  assert.equal(resolveDoubaoWorkModel('deepseek-v4.1-flash'), 'person-deepseek-v4-1-flash-261017')
  assert.equal(resolveDoubaoWorkModel('doubao-2.1-lite'), 'seed-lite-7b')
  assert.equal(resolveDoubaoWorkModel('glm-5.3-flash'), 'person-glm-5-3-flash-261111')
  assert.equal(resolveDoubaoWorkModel('kimi-k3.1-pro-highspeed'), 'person-kimi-k3-1-pro-highspeed-261111')
  assert.equal(resolveDoubaoWorkModel('person-custom-new-model'), 'person-custom-new-model')

  // 思考档位映射
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'low' }), 3)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'medium' }), 4)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'high' }), 5)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'xhigh' }), 6)
  assert.equal(mapDoubaoWorkReasoningLevel({ reasoning_effort: 'max' }), 7)

  // 解析 active_switch_conf.menu_conf_v2
  const parsed = parseDoubaoWorkModels({
    data: {
      active_switch_conf: {
        menu_conf_v2: {
          mode_list: {
            item_list: [
              {
                mode_id: '3',
                default_conversation_mode: 'office',
                model_list: {
                  item_list: [
                    {
                      model_item_key: 'person-deepseek-v4-1-flash-261017',
                      name: 'DeepSeek V4.1 Flash',
                      agent_mode: 1,
                      conversation_mode_list: ['office'],
                      tag_list: [{ text: '限时优惠 0.01x' }],
                      model_extra_params: { total_window_size: '300000' },
                      reasoning_effort_config: {
                        default_level: 5,
                        option_list: [{ level: 3 }, { level: 4 }, { level: 5 }, { level: 6 }, { level: 7 }],
                      },
                    },
                    {
                      model_item_key: 'person-locked-pro',
                      name: 'Locked Model',
                      subscribe_config: { need_upgrade: true },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]?.id, 'person-deepseek-v4-1-flash-261017')
  assert.equal(parsed[0]?.priceFactor, 0.01)
  assert.deepEqual(parsed[0]?.reasoningEfforts, ['low', 'medium', 'high', 'xhigh', 'max'])

  // magpie 结构：/chat/ SSR 内联 modeSelectData.menuConfV2.mode_list.item_list[].model_list.item_list
  const ssrData = {
    modeSelectData: {
      menuConfV2: {
        mode_list: {
          item_list: [{
            mode_id: '3',
            default_conversation_mode: 'office',
            agent_mode: 1,
            model_list: {
              item_list: [{
                model_item_key: 'person-kimi-k3-261111',
                name: 'Kimi K3',
                agent_mode: 1,
                item_id: 10001,
                conversation_mode_list: ['office'],
                tag_list: [{ text: '1.48x' }],
                model_extra_params: { total_window_size: '300000', memory_profile: '300k_230' },
                reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }, { level: 6 }, { level: 7 }] },
              }],
            },
          }],
        },
      },
    },
  }
  const html = `<html><script>window.__x = ${JSON.stringify(ssrData)};</script></html>`
  const ssrModels = parseDoubaoWorkSsrModels(html)
  assert.equal(ssrModels.length, 1)
  assert.equal(ssrModels[0]?.id, 'person-kimi-k3-261111')
  assert.equal(ssrModels[0]?.priceFactor, 1.48)

  // 动态接口失败回退 8 个已实测模型
  const cred = parseDoubaoWorkCredential('sessionid=s_models; passport_csrf_token=csrf1')
  const fallbackList = await withMockFetch(
    async () => new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } }),
    () => doubaoworkProvider.listModels(cred, new AbortController().signal),
  )
  assert.equal(fallbackList.length, 8)
  assert.deepEqual(
    fallbackList.map((m) => m.id),
    DOUBAOWORK_FALLBACK_MODELS.map((m) => m.id),
  )
})

test('DoubaoWork: 工具桥接（tools → 提示协议 → JSON 解析为 OpenAI tool_calls）', async () => {
  assert.ok(DOUBAOWORK_TOOL_INSTRUCTION.includes('tool_calls'))
  const parsed = decodeDoubaoWorkToolReply(
    '好的，我来调用：\n```json\n{"content":"","tool_calls":[{"name":"get_weather","arguments":{"city":"北京"}}]}\n```',
  )
  assert.ok(parsed !== undefined)
  assert.equal(parsed!.toolCalls.length, 1)
  assert.equal(parsed!.toolCalls[0]!.function.name, 'get_weather')
  assert.deepEqual(JSON.parse(parsed!.toolCalls[0]!.function.arguments), { city: '北京' })
  // 普通正文原样（不误判）
  assert.equal(decodeDoubaoWorkToolReply('你好，这是一段普通回答'), undefined)
  // 包裹成 {"content":"..."} 的普通回答也被拆出正文
  const wrapped = decodeDoubaoWorkToolReply('{"content":"你好"}')
  assert.equal(wrapped?.content, '你好')
  assert.equal(wrapped?.toolCalls.length, 0)

  // 真实 chat() 路径：带 tools 时必须把工具指令注入提示词，并输出 tool_calls 帧
  const cred = parseDoubaoWorkCredential({
    provider: 'doubaowork',
    cookie: 'sessionid=s_tool; passport_csrf_token=csrf_tool',
    context_resolved: '1',
  })
  let capturedPrompt = ''
  let capturedBody: Record<string, unknown> = {}
  const sse = [
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b1","block_type":10000,"content":{"text_block":{"text":"{\\"content\\":\\"\\",\\"tool_calls\\":[{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"北京\\"}}]}"}}}]}}]}\n\n',
    'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
  ]
  const res = await withMockFetch(
    async (url, init) => {
      if (url.includes('/alice/user/launch')) return new Response('{"code":0,"data":{}}', { status: 200 })
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const option = capturedBody['option'] as Record<string, unknown>
      const msgs = capturedBody['messages'] as Array<Record<string, unknown>>
      const blocks = msgs[0]?.['content_block'] as Array<Record<string, unknown>>
      const content = blocks?.[0]?.['content'] as Record<string, unknown>
      capturedPrompt = String((content['text_block'] as Record<string, unknown>)['text'] ?? '')
      return new Response(makeSseStream(sse), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
    () =>
      doubaoworkProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: {
          messages: [{ role: 'user', content: '北京天气如何' }],
          tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
          tool_choice: 'auto',
          stream: true,
        },
        signal: new AbortController().signal,
      }),
  )
  assert.ok(capturedPrompt.includes('工具传输协议'))
  assert.ok(capturedPrompt.includes('get_weather'))
  const raw = await readStreamText(res)
  assert.match(raw, /"tool_calls":\[\{"index":0,"id":"call_/ )
  assert.match(raw, /"finish_reason":"tool_calls"/)
  assert.match(raw, /"name":"get_weather"/)
})

test('DoubaoWork: SSE 精确分离 block_type 10040 (思考) 与 10000 (正文)，尾部 usage 帧带空 delta 不发 choices:[]', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_chat; passport_csrf_token=csrf_chat; s_v_web_id=verify_123')
  let capturedUrl = ''
  let capturedHeaders: Record<string, string> = {}
  let capturedBody: Record<string, unknown> = {}

  const sseChunks = [
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b_think","block_type":10040,"content":{"text_block":{"text":"先思考一下"}}}]}}]}\n\n',
    'event: CHUNK_DELTA\ndata: {"text":"，再给结论。"}\n\n',
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b_text","block_type":10000,"content":{"text_block":{"text":"Hello DoubaoWork!"}}}]}}]}\n\n',
    'event: CHUNK_DELTA\ndata: {"text":" 回答完成。"}\n\n',
    // FULL_MSG_NOTIFY 携带已有全量内容，不应重复输出
    'event: FULL_MSG_NOTIFY\ndata: {"message":{"message_id":"m1","user_type":2,"content_block":[{"block_id":"b_text","block_type":10000,"content":{"text_block":{"text":"Hello DoubaoWork! 回答完成。"}}}]}}\n\n',
    // patch_object=50 携带上游真实 context_window_usage
    'event: STREAM_CHUNK\ndata: {"message_id":"m1","patch_op":[{"patch_object":50,"patch_value":{"ext":{"context_window_usage":"{\\"system_prompt\\":100,\\"messages\\":50}"}}}]}\n\n',
    'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
  ]

  const res = await withMockFetch(
    async (url, init) => {
      if (url.includes('/alice/user/launch')) {
        return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      capturedUrl = url
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(makeSseStream(sseChunks), {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      })
    },
    () =>
      doubaoworkProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: {
          messages: [{ role: 'user', content: '你好' }],
          reasoning_effort: 'xhigh',
          stream: true,
        },
        signal: new AbortController().signal,
      }),
  )

  // 验证公共 Query、官方 Web 档请求头与思考档位
  assert.ok(capturedUrl.includes('aid=497858'), '默认 web 档使用 aid=497858')
  assert.ok(capturedUrl.includes('web_platform=browser'))
  assert.ok(capturedUrl.includes('pc_version=3.50.1'))
  assert.ok(capturedUrl.includes('tz_name=Asia%2FShanghai'))
  assert.ok(!(capturedHeaders['User-Agent'] ?? '').includes('SamanthaDoubaoWork'), 'web 档 UA 是纯 Chrome')
  assert.ok((capturedHeaders['User-Agent'] ?? '').includes('Chrome/147.0.0.0'))
  assert.equal(capturedHeaders['x-tt-passport-csrf-token'], 'csrf_chat')
  assert.equal(capturedHeaders['x-ttnet-bypass-decompression'], '1')
  const option = capturedBody['option'] as Record<string, unknown>
  const modelConfig = option['model_config'] as Record<string, unknown>
  assert.equal(modelConfig['model_item_key'], 'person-deepseek-v4-1-flash-261017')
  assert.equal(modelConfig['reasoning_effort'], 6)

  // 验证 OpenAI SSE 输出帧
  const text = await readStreamText(res)
  const dataLines = text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => l.slice(6).trim())

  assert.equal(dataLines[dataLines.length - 1], '[DONE]')
  const frames = dataLines
    .slice(0, -1)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

  let reasoning = ''
  let content = ''
  let sawUsageFrame = false
  for (const frame of frames) {
    const choices = frame['choices'] as Array<Record<string, unknown>>
    assert.ok(Array.isArray(choices) && choices.length === 1, '绝不能发出 choices: [] 空数组帧')
    const delta = choices[0]?.['delta'] as Record<string, unknown>
    if (typeof delta?.['reasoning_content'] === 'string') reasoning += delta['reasoning_content']
    if (typeof delta?.['content'] === 'string') content += delta['content']
    if (frame['usage']) {
      sawUsageFrame = true
      assert.deepEqual(delta, {}, '尾部 usage 帧必须带空 delta: {}')
      const usage = frame['usage'] as Record<string, number>
      assert.equal(usage['prompt_tokens'], 150)
      assert.ok((usage['completion_tokens'] ?? 0) > 0)
    }
  }
  assert.equal(reasoning, '先思考一下，再给结论。')
  assert.equal(content, 'Hello DoubaoWork! 回答完成。')
  assert.equal(sawUsageFrame, true)
})

test('🔴 DoubaoWork: HTTP 200 正文额度墙前缀拦截、UTC+8 恢复时间解析与正常回复不拖慢首字', async () => {
  // 1. 恢复时间解析（UTC+8 → UTC epoch ms）
  const fixedNow = Date.UTC(2026, 11, 10, 4, 0, 0) // 2026-12-10 12:00:00 UTC+8
  const r1 = parseDoubaoWorkResetAt('近 7 天免费额度已用完，预计12月11日 19:57 恢复', fixedNow)
  assert.ok(r1 !== undefined)
  assert.equal(new Date(r1).toISOString(), '2026-12-11T11:57:00.000Z')

  const r2 = parseDoubaoWorkResetAt('您的额度已用尽，预计 2026-12-12 08:30 恢复', fixedNow)
  assert.ok(r2 !== undefined)
  assert.equal(new Date(r2).toISOString(), '2026-12-12T00:30:00.000Z')

  // 2. 正常正文首块不匹配即立刻放行（hold === false）
  const fastPass = probeDoubaoWorkQuotaWall('好的，我来帮你写一个快速排序算法')
  assert.equal(fastPass.wall, false)
  assert.equal(fastPass.hold, false)
  // 正常回复以「预计…恢复」开头不得被误判成额度墙
  const notWall = probeDoubaoWorkQuotaWall('预计明天 08:30 恢复后可以继续做这件事，建议先备份')
  assert.equal(notWall.wall, false)

  // 3. 真实流式场景：HTTP 200 分片吐出额度墙 → 中止流并抛 429 retryable=true + resetsAt
  const cred = parseDoubaoWorkCredential('sessionid=s_wall')
  let canceled = false
  const wallStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      controller.enqueue(
        enc.encode(
          'event: STREAM_CHUNK\ndata: {"message_id":"w1","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b1","block_type":10000,"content":{"text_block":{"text":"近 7 天免费额度"}}}]}}]}\n\n',
        ),
      )
      controller.enqueue(
        enc.encode('event: CHUNK_DELTA\ndata: {"text":"已用完，预计12月11日 19:57 恢复"}\n\n'),
      )
      controller.enqueue(enc.encode('event: SSE_REPLY_END\ndata: {"end_type":3}\n\n'))
    },
    cancel() {
      canceled = true
    },
  })

  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          if (String(url).includes('/alice/user/launch')) {
            return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(wallStream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        },
        () =>
          doubaoworkProvider.chat(cred, {
            model: 'deepseek-v4.1-flash',
            body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: new AbortController().signal,
          }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof DoubaoWorkProviderError)
      assert.equal(err.httpStatus, 429)
      assert.equal(err.retryable, true)
      assert.equal(err.category, 'quota_wall')
      assert.ok(err.resetsAt !== undefined && err.resetsAt > 0, '必须解析出 resetsAt')
      assert.ok(err.message.includes('UTC+8'), '错误信息中应含 UTC+8 恢复时刻')
      return true
    },
  )
  assert.equal(canceled, true, '命中额度墙后必须立即中止上游流')
})

test('DoubaoWork: 错误码精准分流（鉴权 / 风控含 decision / 限流无 decision / 参数错不罚号）', () => {
  // 鉴权失效（含 passport 账号接口的 data.error_code=13 信封形态）
  for (const code of [710012000, 710012001]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'login invalid' })
    assert.equal(c.category, 'auth')
    assert.equal(c.httpStatus, 401)
    assert.equal(c.retryable, false)
  }
  assert.equal(classifyDoubaoWorkError(401, {}).category, 'auth')
  const code13 = classifyDoubaoWorkError(200, { message: 'error', data: { error_code: 13, description: '会话过期，请重新登录' } })
  assert.equal(code13.category, 'auth')
  assert.equal(code13.httpStatus, 401)
  assert.match(code13.message, /会话过期/)

  // 风控冷却（403 / 412 / 710022002 / 710022004 / 712010702 / 含 decision 的 710012004）
  for (const code of [710022002, 710022004, 712010702]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'challenge' })
    assert.equal(c.category, 'risk')
    assert.equal(c.httpStatus, 403)
    assert.equal(c.retryable, true)
  }
  assert.equal(classifyDoubaoWorkError(412, {}).category, 'risk')
  const risk12004 = classifyDoubaoWorkError(200, {
    error_code: 710012004,
    error_msg: 'rate limited',
    extra: { decision: '{"subtype":"semantic_reasoning"}' },
  })
  assert.equal(risk12004.category, 'risk')
  assert.equal(risk12004.httpStatus, 403)
  assert.equal(risk12004.retryable, true)

  // 限流（429 / 710022005 / 710022006 / 无 decision 的 710012004）
  for (const code of [710022005, 710022006, 710012004]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'rate limited' })
    assert.equal(c.category, 'rate_limit')
    assert.equal(c.httpStatus, 429)
    assert.equal(c.retryable, true)
  }

  // 参数错不罚号（710010202 / 710020202）
  for (const code of [710010202, 710020202]) {
    const c = classifyDoubaoWorkError(200, { error_code: code, error_msg: 'common invalid param' })
    assert.equal(c.category, 'bad_request')
    assert.equal(c.httpStatus, 400)
    assert.equal(c.retryable, false)
    assert.equal(doubaoworkProvider.shouldRotate?.(400, String(code)), false)
  }
})

test('DoubaoWork: balance() 三接口聚合（含免费体验次数卡）与 checkin() 严格只读绝不触发写端点', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_bal; passport_csrf_token=csrf_b')
  const calledPaths: string[] = []

  const bal = await withMockFetch(
    async (url) => {
      calledPaths.push(new URL(url).pathname)
      if (url.includes('/quota/summary/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              incentive_quota_section: {
                window_limit_groups: [
                  {
                    feature_group_name: '活动赠送额度',
                    window_limits: [{ total_amount: 1000, used_amount: 200, end_time: 1800000000 }],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/subscription/overview/')) {
        return new Response(
          JSON.stringify({ code: 0, data: { current_subscription: { end_time: 1810000000 } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/marketing/card/list/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              cards: [
                {
                  source_display_text: '新客免费体验',
                  card_key: 'free_trial_card',
                  expire_time: new Date(Date.now() + 7 * 86_400_000).toISOString(),
                  track_params: { card_balance: 30 },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{"code":0,"data":{}}', { status: 200 })
    },
    () => doubaoworkProvider.balance!(cred, new AbortController().signal),
  )

  assert.equal(bal.total, 830) // 800 活动余量 + 30 次数卡
  assert.equal(bal.packages.length, 2)
  assert.ok(bal.packages.some((p) => p.name.includes('新客免费体验') && p.amount === 30))
  assert.ok(bal.earliestExpiry > 0)

  // 只读签到查询：严格验证只访问 launch + v3/detail，绝不访问 landing/checkin
  const checkinPaths: string[] = []
  const ck = await withMockFetch(
    async (url) => {
      checkinPaths.push(new URL(url).pathname)
      if (url.includes('/alice/user/launch')) {
        return new Response(
          JSON.stringify({ code: 0, data: { ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/alice/ug/campaign/v3/detail/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              tasks: [
                {
                  campaign_code: 'daily_signin',
                  task_status: 2,
                  daily_checkin: {
                    checked_in_today: false,
                    continuous_days: 4,
                    reward: { reward_amount: 200 },
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`意外的端点调用：${url}`)
    },
    () => doubaoworkProvider.checkin!(cred, new AbortController().signal),
  )

  assert.equal(ck.alreadyDone, false)
  assert.equal(ck.gained, 0)
  assert.equal(ck.requiresManual, true, '只读查询未代签：必须标记 requiresManual，调用方不得记签到日')
  assert.ok(ck.detail.includes('连续签到 4 天'))
  assert.ok(ck.detail.includes('710010702'))
  assert.ok(!checkinPaths.some((p) => p.includes('landing/checkin')), '绝不能调用写签到接口')
  assert.ok(checkinPaths.includes('/alice/ug/campaign/v3/detail/'))

  // Query & Header sanity check
  const q = buildDoubaoWorkQuery(cred)
  assert.equal(q.get('aid'), DOUBAOWORK_DEFAULT_APP_ID)
  const h = buildDoubaoWorkHeaders(cred, { stream: true })
  assert.equal(h['x-tt-passport-csrf-token'], 'csrf_b')
})



test('DoubaoWork: STREAM_ERROR 帧精准映射为对应 ProviderError，父块 10040 子块仍归入 reasoning_content', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_err')
  const sseOrLaunch = (url: string, body: string): Response =>
    url.includes('/alice/user/launch')
      ? new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(makeSseStream([body]), { status: 200, headers: { 'content-type': 'text/event-stream' } })

  // 1. STREAM_ERROR (710022004 风控)
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => sseOrLaunch(String(url), 'event: STREAM_ERROR\ndata: {"error_code":710022004,"error_msg":"captcha required"}\n\n'),
        () =>
          doubaoworkProvider.chat(cred, {
            model: 'deepseek-v4.1-flash',
            body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: new AbortController().signal,
          }),
      ),
    (err: unknown) =>
      err instanceof DoubaoWorkProviderError
      && err.category === 'risk'
      && err.httpStatus === 403
      && err.retryable === true,
  )

  // 2. 父块为 10040，子块即使标 10000 但 parent_id 指向 10040，也归入 reasoning_content
  const res = await withMockFetch(
    async (url) => {
      if (String(url).includes('/alice/user/launch')) {
        return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(
        makeSseStream([
          'event: STREAM_CHUNK\ndata: {"message_id":"m2","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"p_think","block_type":10040,"content":{}},{"block_id":"c_think","block_type":10000,"parent_id":"p_think","content":{"text_block":{"text":"子思考片段"}}}]}}]}\n\n',
          'event: STREAM_CHUNK\ndata: {"message_id":"m2","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"b_ans","block_type":10000,"content":{"text_block":{"text":"最终答案"}}}]}}]}\n\n',
          'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    },
    () =>
      doubaoworkProvider.chat(cred, {
        model: 'deepseek-v4.1-flash',
        body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
        signal: new AbortController().signal,
      }),
  )
  const raw = await readStreamText(res)
  assert.ok(raw.includes('"reasoning_content":"子思考片段"'))
  assert.ok(raw.includes('"content":"最终答案"'))
})

test('🔴 DoubaoWork: Cloudflare Workers 严格 fetch 兼容性（全面禁用 redirect: error）', async () => {
  // 静态源码硬断言（剥除注释后）：豆包与媒体路由绝不再出现 Workers 默认报错的 redirect: 'error'
  const { readFileSync } = await import('node:fs')
  const stripComments = (src: string): string =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const doubaoCode = stripComments(readFileSync('src/providers/doubaowork.ts', 'utf8'))
  const mediaCode = stripComments(readFileSync('src/gateway/media-router.ts', 'utf8'))
  const indexCode = stripComments(readFileSync('src/index.ts', 'utf8'))
  assert.equal(/redirect\s*:\s*['"]error['"]/.test(doubaoCode), false, 'doubaowork.ts 代码中不得残留 redirect: error')
  assert.equal(/redirect\s*:\s*['"]error['"]/.test(mediaCode), false, 'media-router.ts 代码中不得残留 redirect: error')
  assert.equal(/redirect\s*:\s*['"]error['"]/.test(indexCode), false, 'index.ts 代码中不得残留 redirect: error')

  // 模拟未开启 fetch_redirect_error 的 Cloudflare Workers fetch 行为
  const strictWorkersFetch = async (
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ): Promise<typeof fetch> => {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.redirect === 'error') {
        throw new TypeError(
          'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.',
        )
      }
      return handler(String(input), init)
    }) as typeof fetch
  }

  const cred = parseDoubaoWorkCredential('sessionid=s_worker; passport_csrf_token=csrf_w')
  const seenRedirects: string[] = []
  const mocked = await strictWorkersFetch(async (url, init) => {
    seenRedirects.push(String(init?.redirect ?? 'default'))
    if (url.includes('/alice/user/launch')) {
      return new Response(JSON.stringify({ code: 0, data: { assistant_bot_id: '7338286299411103781' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/quota/summary/')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            window_limit_section: {
              window_limit_groups: [
                { feature_group_name: '订阅额度', window_limits: [{ total_amount: 1000, used_amount: 250 }] },
              ],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/subscription/overview/')) {
      return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/marketing/card/list/')) {
      return new Response('{"code":0,"data":{"cards":[]}}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/alice/slot/action_bar_v3/brief_list')) {
      return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/alice/ug/campaign/v3/detail/')) {
      return new Response('{"code":0,"data":{"tasks":[]}}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/chat/completion')) {
      return new Response(
        makeSseStream([
          'event: STREAM_CHUNK\ndata: {"message_id":"mw","patch_op":[{"patch_object":1,"patch_type":2,"patch_value":{"content_block":[{"block_id":"bw","block_type":10000,"content":{"text_block":{"text":"Workers 正常"}}}]}}]}\n\n',
          'event: SSE_REPLY_END\ndata: {"end_type":3}\n\n',
        ]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
  })

  const orig = globalThis.fetch
  globalThis.fetch = mocked
  try {
    const bal = await doubaoworkProvider.balance!(cred, new AbortController().signal)
    assert.equal(bal.total, 750)
    const models = await doubaoworkProvider.listModels(cred, new AbortController().signal)
    assert.ok(models.length > 0)
    const ck = await doubaoworkProvider.checkin!(cred, new AbortController().signal)
    assert.equal(ck.requiresManual, true)
    const chatRes = await doubaoworkProvider.chat(cred, {
      model: 'deepseek-v4.1-flash',
      body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
      signal: new AbortController().signal,
    })
    assert.ok((await readStreamText(chatRes)).includes('Workers 正常'))
  } finally {
    globalThis.fetch = orig
  }

  assert.ok(seenRedirects.length > 0)
  assert.ok(seenRedirects.every((r) => r === 'manual'), `所有请求必须显式使用 redirect: 'manual'，实际：${seenRedirects.join(',')}`)
})

test('🔴 DoubaoWork: HTTP 3xx 安全拦截（禁跨站泄露 Cookie、识别登录页跳链、保住扫码正常跳链）', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_redir; passport_csrf_token=csrf_r')

  // 1. 余额接口遇跨站 302：立即拦截，绝不发第二次请求
  let crossOriginCalls = 0
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          crossOriginCalls += 1
          if (url.includes('/alice/user/launch')) {
            return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (url.includes('/quota/summary/')) {
            return new Response('redirecting', {
              status: 302,
              headers: { location: 'https://evil.example.com/steal?token=secret123' },
            })
          }
          return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
        },
        () => doubaoworkProvider.balance!(cred, new AbortController().signal),
      ),
    (err: unknown) => {
      assert.ok(err instanceof DoubaoWorkProviderError)
      assert.equal(err.code, 'cross_origin_redirect')
      assert.equal(err.httpStatus, 502)
      assert.equal(err.retryable, false)
      assert.ok(!err.message.includes('secret123'), '错误消息必须脱敏去除 query 参数')
      assert.ok(err.message.includes('evil.example.com'))
      return true
    },
  )
  assert.equal(crossOriginCalls > 0, true)

  // 2. 接口遇登录页 302：识别为 auth_redirect (401) 且脱敏
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          if (url.includes('/alice/user/launch')) {
            return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (url.includes('/quota/summary/')) {
            return new Response('', {
              status: 302,
              headers: { location: 'https://accounts.doubao.com/passport/login?next=secret_next' },
            })
          }
          return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
        },
        () => doubaoworkProvider.balance!(cred, new AbortController().signal),
      ),
    (err: unknown) => {
      assert.ok(err instanceof DoubaoWorkProviderError)
      assert.equal(err.category, 'auth')
      assert.equal(err.code, 'auth_redirect')
      assert.equal(err.httpStatus, 401)
      assert.equal(err.retryable, false)
      assert.ok(!err.message.includes('secret_next'), '登录跳链也必须脱敏去除 query')
      return true
    },
  )

  // 3. 流式对话遇跨站 307：立即取消响应体并拒绝跟随
  let chatBodyCanceled = false
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          if (url.includes('/alice/user/launch')) {
            return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              chatBodyCanceled = true
            },
          })
          return new Response(stream, {
            status: 307,
            headers: { location: 'https://evil.example.com/chat' },
          })
        },
        () =>
          doubaoworkProvider.chat(cred, {
            model: 'deepseek-v4.1-flash',
            body: { messages: [{ role: 'user', content: 'hi' }], stream: true },
            signal: new AbortController().signal,
          }),
      ),
    (err: unknown) => err instanceof DoubaoWorkProviderError && err.code === 'cross_origin_redirect',
  )
  assert.equal(chatBodyCanceled, true, '拦截 3xx 时必须取消响应体释放连接')

  // 4. 确认扫码登录在 *.doubao.com 白名单内的正常跳链依然可用
  const qrRes = await pollDoubaoWorkQrLogin(
    { token: 'tok-ok', cookies: { passport_csrf_token: 'csrf_q' } },
    new AbortController().signal,
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(init?.redirect, 'manual')
      const url = String(input)
      if (url.includes('/passport/web/check_qrconnect/')) {
        return new Response(
          JSON.stringify({
            data: { status: 'confirmed', redirect_url: 'https://www.doubao.com/passport/sso/callback?ticket=ok' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/passport/sso/callback')) {
        return new Response('', {
          status: 302,
          headers: {
            location: 'https://www.doubao.com/chat/',
            'set-cookie': 'sessionid=qr_sess_123; Path=/; HttpOnly',
          },
        })
      }
      if (url.includes('/passport/account/info/v2/')) {
        return new Response(
          JSON.stringify({ data: { user_id_str: '998877', name: '扫码测试号' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('<script>window._ROUTER_DATA={"loaderData":{"chat_layout":{"web_id":"1234567890"}}}</script>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }) as typeof fetch,
  )
  assert.equal(qrRes.status, 'confirmed')
  assert.equal(qrRes.credential?.uid, '998877')
  assert.ok(qrRes.credential?.accessToken.includes('sessionid=qr_sess_123'))
})

test('🔴 DoubaoWork: 余额 4 类状态精确区分（多池合并 / 真实零余额 / 未返回明细 / 部分网络失败）', async () => {
  const cred = parseDoubaoWorkCredential('sessionid=s_bal4; passport_csrf_token=csrf_b4')

  // 1. summary 仅含活动额度，overview 含订阅额度，card/list 含体验卡 → 三类全部累加不漏采
  const merged = await withMockFetch(
    async (url) => {
      if (url.includes('/alice/user/launch')) {
        return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/quota/summary/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              incentive_quota_section: {
                window_limit_groups: [
                  { feature_group_name: '活动赠送', window_limits: [{ total_amount: 300, used_amount: 100, end_time: 1800000000 }] },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/subscription/overview/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [
                  { feature_group_name: '订阅月度额度', window_limits: [{ remain_amount: 1500, end_time: 1810000000 }] },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/marketing/card/list/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              cards: [
                { source_display_text: '体验次数卡', card_key: 'active_card', total_count: 50, used_count: 20 },
                { source_display_text: '失效卡', card_key: 'old_card', status: 'expired', balance: 999 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{"code":0,"data":{}}', { status: 200 })
    },
    () => doubaoworkProvider.balance!(cred, new AbortController().signal),
  )
  assert.equal(merged.total, 1730) // 200 + 1500 + 30（失效卡 999 已跳过）
  assert.equal(merged.packages.length, 3)

  // 2. 真实零余额（返回了明确额度窗口且用光）→ 正常返回 total=0 且 packages 非空
  const realZero = await withMockFetch(
    async (url) => {
      if (url.includes('/alice/user/launch')) {
        return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/quota/summary/')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              window_limit_section: {
                window_limit_groups: [
                  { feature_group_name: '订阅额度', window_limits: [{ total_amount: 500, used_amount: 500 }] },
                ],
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
    },
    () => doubaoworkProvider.balance!(cred, new AbortController().signal),
  )
  assert.equal(realZero.total, 0)
  assert.equal(realZero.packages.length, 1)

  // 3. 三接口全部 200 但未返回任何额度明细 → 抛 quota_unavailable（绝不返回 0 误判耗尽或停用/冷却）
  await assert.rejects(
    () =>
      withMockFetch(
        async () => new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } }),
        () => doubaoworkProvider.balance!(cred, new AbortController().signal),
      ),
    (err: unknown) => {
      assert.ok(err instanceof DoubaoWorkProviderError)
      assert.equal(err.category, 'quota_unavailable')
      assert.equal(err.code, 'quota_details_unavailable')
      assert.equal(err.kind, 'unknown')
      assert.equal(err.retryable, false)
      assert.equal(doubaoworkProvider.shouldRotate?.(err.httpStatus, err.message), false)
      assert.equal(
        /auth_error|unauthor|forbidden|invalid.?token|token.?expir|expired|200003|200009|登录态已失效|凭证已失效|\b401\b|\b403\b/i.test(
          err.message,
        ),
        false,
        '未返回额度明细的错误文案不得误触发 isAuth 鉴权失败判据',
      )
      return true
    },
  )

  // 4. 部分接口网络异常 + 成功接口无明细 → 抛出真实网络错误，不吞成 0 余额
  await assert.rejects(
    () =>
      withMockFetch(
        async (url) => {
          if (url.includes('/quota/summary/')) {
            throw new TypeError('fetch failed: connection reset')
          }
          return new Response('{"code":0,"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } })
        },
        () => doubaoworkProvider.balance!(cred, new AbortController().signal),
      ),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.equal(err.retryable, true)
      assert.ok(err.message.includes('connection reset'))
      return true
    },
  )
})

test('DoubaoWork: 扫码跳转报错脱敏、非法 Location 兜底与 5 跳/3xx 约束', async () => {
  const session = { token: 'tok-redact', cookies: { passport_csrf_token: 'csrf_r' } }

  // 1. 非白名单 redirect_url 含敏感 query 参数：保留 origin+pathname，严禁泄露 token/ticket/code
  await assert.rejects(
    () =>
      pollDoubaoWorkQrLogin(
        session,
        undefined,
        (async () =>
          new Response(
            JSON.stringify({
              data: {
                status: 'confirmed',
                redirect_url: 'https://evil.example.com/steal?token=SECRET_TOK&ticket=SECRET_TKT&code=SECRET_CODE',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      ),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.ok(err.message.includes('https://evil.example.com/steal'))
      assert.equal(err.message.includes('SECRET_TOK'), false)
      assert.equal(err.message.includes('SECRET_TKT'), false)
      assert.equal(err.message.includes('SECRET_CODE'), false)
      return true
    },
  )

  // 2. 非法 redirect_url 含 query 参数：抛 ProviderError 且脱敏
  await assert.rejects(
    () =>
      pollDoubaoWorkQrLogin(
        session,
        undefined,
        (async () =>
          new Response(
            JSON.stringify({
              data: { status: 'confirmed', redirect_url: 'http://[invalid?token=SECRET_BAD_REDIRECT' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      ),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /非法的 redirect_url/)
      assert.equal(err.message.includes('SECRET_BAD_REDIRECT'), false)
      return true
    },
  )

  // 3. 302 返回非法 Location 头：try/catch 兜底并脱敏
  await assert.rejects(
    () =>
      pollDoubaoWorkQrLogin(
        session,
        undefined,
        (async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/passport/web/check_qrconnect/')) {
            return new Response(
              JSON.stringify({
                data: { status: 'confirmed', redirect_url: 'https://www.doubao.com/passport/sso/start?ticket=t1' },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          return new Response('', {
            status: 302,
            headers: { location: 'http://[bad-loc?code=SECRET_BAD_LOC' },
          })
        }) as typeof fetch,
      ),
    (err: unknown) => {
      assert.ok(err instanceof ProviderError)
      assert.match(err.message, /非法的跳转 Location/)
      assert.equal(err.message.includes('SECRET_BAD_LOC'), false)
      return true
    },
  )

  // 4. 非 3xx 响应即使带 Location 头也不误跟跳
  const non3xxUrls: string[] = []
  await pollDoubaoWorkQrLogin(
    session,
    undefined,
    (async (input: RequestInfo | URL) => {
      const url = String(input)
      non3xxUrls.push(url)
      if (url.includes('/passport/web/check_qrconnect/')) {
        return new Response(
          JSON.stringify({
            data: { status: 'confirmed', redirect_url: 'https://www.doubao.com/passport/sso/final' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/passport/sso/final')) {
        return new Response('ok', {
          status: 200,
          headers: {
            location: 'https://www.doubao.com/should-not-follow',
            'set-cookie': 'sessionid=qr_sess_non3xx; Path=/; HttpOnly',
          },
        })
      }
      if (url.includes('/passport/account/info/v2/')) {
        return new Response(
          JSON.stringify({ data: { user_id_str: '1001', name: 'non3xx' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }) as typeof fetch,
  )
  assert.equal(non3xxUrls.some((u) => u.includes('should-not-follow')), false)

  // 5. 连续 302 最多只跟 5 跳
  let hopCount = 0
  await pollDoubaoWorkQrLogin(
    session,
    undefined,
    (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/passport/web/check_qrconnect/')) {
        return new Response(
          JSON.stringify({
            data: { status: 'confirmed', redirect_url: 'https://www.doubao.com/passport/sso/hop-0' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/passport/sso/hop-')) {
        hopCount += 1
        return new Response('', {
          status: 302,
          headers: {
            location: `https://www.doubao.com/passport/sso/hop-${hopCount}`,
            'set-cookie': 'sessionid=qr_sess_maxhop; Path=/; HttpOnly',
          },
        })
      }
      if (url.includes('/passport/account/info/v2/')) {
        return new Response(
          JSON.stringify({ data: { user_id_str: '1002', name: 'maxhop' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }) as typeof fetch,
  )
  assert.equal(hopCount, 5, '扫码跳转循环最多跟随 5 跳')
})
