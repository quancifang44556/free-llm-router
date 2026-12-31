/**
 * MCP 端点与媒体/检索/视频/3D 能力的单测。
 *
 * ## 为什么这些断言重要
 *
 * 这一层全是**协议形状**的约束：字段名写错、少回一条响应、把工具错误
 * 报成协议错误 —— 客户端要么直接断连，要么让模型陷入无效重试。
 * 而这些失败**不会在日志里留下明显痕迹**，只能靠测试钉住。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Env } from '../src/env.ts'
import { createAccountState } from '../src/pool/state.ts'
import { handleMcp } from '../src/gateway/mcp.ts'
import { mediaTaskLedger } from '../src/gateway/media-router.ts'
import { mediaCapable, normalizeInlineImageBase64 } from '../src/upstream/media.ts'
import { ThreeDCredentialManager } from '../src/upstream/three-d.ts'
import { APP_VERSION } from '../src/version.ts'

/** 构造一个假 Env：没有账号池 ⇒ 工具执行会走「没有可用账号」分支。 */
const emptyEnv = {
  ACCOUNT_POOL: {
    idFromName: (n: string) => n,
    get: () => ({
      listAccounts: async () => [],
      getCredential: async () => undefined,
    }),
  },
} as never

function rpc(body: unknown) {
  return new Request('https://x/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('MCP：initialize 回协议版本、工具能力与同步的 APP_VERSION 服务器版本', async () => {
  const res = await handleMcp(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }), emptyEnv)
  assert.ok(res)
  const j = await res.json() as { result: Record<string, unknown> }
  assert.equal(j.result.protocolVersion, '2025-06-18', '⚠️ 客户端要的版本必须原样回')
  assert.deepEqual(j.result.capabilities, { tools: {} })
  const serverInfo = j.result.serverInfo as Record<string, unknown>
  assert.equal(serverInfo.name, 'free-llm-router')
  assert.equal(serverInfo.version, APP_VERSION, '⚠️ MCP serverInfo.version 必须与 APP_VERSION 同源')
  assert.equal(typeof j.result.instructions, 'string', '⚠️ instructions 会被塞进模型系统提示')
})

test('MCP：不认识的协议版本回我们最新的（不能原样回，否则客户端断连）', async () => {
  const res = await handleMcp(rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }), emptyEnv)
  const j = await res!.json() as { result: Record<string, unknown> }
  assert.equal(j.result.protocolVersion, '2025-11-25')
})

test('MCP：通知（无 id）不回响应', async () => {
  const res = await handleMcp(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), emptyEnv)
  assert.equal(res, undefined, '⚠️ 通知按规范不得回响应（回了会让部分客户端报协议错）')
})

test('MCP：tools/list 回全部 8 个工具（含改图、视频与 3D），且 schema 合法', async () => {
  const res = await handleMcp(rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), emptyEnv)
  const j = await res!.json() as { result: { tools: Array<Record<string, unknown>> } }
  const names = j.result.tools.map((t) => t.name)
  assert.deepEqual(
    names.sort(),
    [
      'edit_image',
      'generate_3d',
      'generate_image',
      'generate_video',
      'get_3d_task',
      'get_video_task',
      'web_fetch',
      'web_search',
    ],
  )
  for (const t of j.result.tools) {
    // ⚠️ 少 type:'object' / properties 会让客户端的校验器拒绝整份清单
    const schema = t.inputSchema as Record<string, unknown>
    assert.equal(schema.type, 'object', `${String(t.name)} 的 schema 必须 type=object`)
    assert.ok(schema.properties !== undefined, `${String(t.name)} 必须声明 properties`)
    // ⚠️ description 是模型选工具的依据，不能为空
    assert.ok(typeof t.description === 'string' && t.description.length > 20,
      `${String(t.name)} 的 description 要写清「什么时候用它」`)
  }
  const genVideo = j.result.tools.find((t) => t.name === 'generate_video')
  const genVideoProps = (genVideo?.inputSchema as { properties: Record<string, { type?: string }> }).properties
  for (const refField of ['reference_images', 'reference_videos', 'reference_audios']) {
    assert.equal(genVideoProps[refField]?.type, 'array', `generate_video 必须暴露 ${refField} 数组参数`)
  }
})

test('🔴 MCP：工具执行失败回 isError=true，而不是 JSON-RPC 错误', async () => {
  const res = await handleMcp(
    rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'web_search', arguments: { query: 'x' } } }),
    emptyEnv,
  )
  const j = await res!.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: unknown }
  assert.equal(j.error, undefined, '⚠️ 不能回 JSON-RPC error')
  assert.equal(j.result?.isError, true)
  assert.match(j.result?.content?.[0]?.text ?? '', /国际版账号/,
    '⚠️ 错误文案要告诉用户「下一步做什么」（去面板登录国际版）')
})

test('MCP：未知方法回 -32601，GET 回 405 + Allow', async () => {
  const res = await handleMcp(rpc({ jsonrpc: '2.0', id: 4, method: 'nope/nope' }), emptyEnv)
  const j = await res!.json() as { error: { code: number } }
  assert.equal(j.error.code, -32601)

  const get = await handleMcp(new Request('https://x/mcp', { method: 'GET' }), emptyEnv)
  assert.equal(get!.status, 405)
  assert.equal(get!.headers.get('Allow'), 'POST', '⚠️ 客户端靠 Allow 头退回纯 POST')
})

test('MCP：资源/提示词回空清单而不是错误（否则部分客户端告警）', async () => {
  for (const m of ['resources/list', 'resources/templates/list', 'prompts/list']) {
    const res = await handleMcp(rpc({ jsonrpc: '2.0', id: 5, method: m }), emptyEnv)
    const j = await res!.json() as { result?: unknown; error?: unknown }
    assert.equal(j.error, undefined, `${m} 不应回错误`)
    assert.notEqual(j.result, undefined)
  }
})

test('MCP：generate_video -> get_video_task 与 generate_3d -> get_3d_task 多号容灾端到端跑通', async () => {
  mediaTaskLedger.clear()
  const now = Date.now()
  const accCooldown = Object.assign(
    createAccountState({ uid: 'u-cooled', nickname: 'cooled', realm: 'global', provider: 'workbuddy' }),
    { until: now + 60_000, coolKind: 'hard' as const, credits: 500 },
  )
  const accBad = Object.assign(
    createAccountState({ uid: 'u-bad', nickname: 'bad', realm: 'global', provider: 'workbuddy' }),
    { credits: 200 },
  )
  const accGood = Object.assign(
    createAccountState({ uid: 'u-good', nickname: 'good', realm: 'global', provider: 'workbuddy' }),
    { credits: 150 },
  )

  const mcpLogs: Array<Record<string, unknown>> = []
  const env = {
    ACCOUNT_POOL: {
      idFromName: (n: string) => n,
      get: (id: unknown) => {
        if (String(id) !== 'global') {
          return { listAccounts: async () => [], getCredential: async () => undefined }
        }
        return {
          listAccounts: async () => [accCooldown, accBad, accGood],
          getCredential: async (uid: string) => ({
            provider: 'workbuddy',
            uid,
            accessToken: `tok_${uid}`,
            refreshToken: '',
            expiresAt: now + 3_600_000,
            nickname: uid,
            extras: { realm: 'global', domain: 'www.workbuddy.ai' },
          }),
          appendLog: async (entry: Record<string, unknown>) => {
            mcpLogs.push(entry)
          },
          recordUsage: async () => {},
          applyFailure: async () => ({ disabled: false }),
          noteSuccess: async () => {},
        }
      },
    },
  } as unknown as Env

  const credMgr = new ThreeDCredentialManager(async (ctx) => ({
    key: `ck_t_${ctx.uid}`,
    expiresAt: now + 900_000,
  }))

  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const h = new Headers(init?.headers)
    const auth = h.get('authorization') ?? ''

    // 第一个健康号 u-bad 故意返回 503，验证 MCP 自动 failover 到 u-good
    if (auth.includes('tok_u-bad') || auth.includes('ck_t_u-bad')) {
      return new Response('Upstream busy', { status: 503 })
    }

    let lastVideoBody: Record<string, unknown> | undefined
    if (url.endsWith('/v2/videos/generations')) {
      assert.equal(h.get('x-client-version'), '5.13.4', '国际媒体请求应发送国际 5.13.4 版本而非国内 5.13.2')
      assert.equal(h.get('x-client-product'), 'workbuddy-ai', '国际媒体请求绝不能泄漏国内 WorkBuddy 产品标识')
      assert.equal(h.get('x-domain'), 'www.workbuddy.ai', '国际媒体请求 X-Domain 必须为 www.workbuddy.ai')
      assert.equal(h.get('origin'), null, 'desktopHeaders 不再发送伪浏览器 Origin')
      lastVideoBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      if (lastVideoBody.prompt === '带参考素材延时') {
        assert.deepEqual(lastVideoBody.reference_images, [{ image_url: 'https://cdn.example.com/ref.png' }])
        assert.deepEqual(lastVideoBody.reference_videos, [{ video_url: 'https://cdn.example.com/ref.mp4' }])
        assert.deepEqual(lastVideoBody.reference_audios, [{ audio_url: 'https://cdn.example.com/ref.wav' }])
      }
      return new Response(JSON.stringify({ code: 0, data: { id: 'mcp-vid-9', status: 'queued' } }), { status: 200 })
    }
    if (url.endsWith('/v2/videos/tasks')) {
      assert.ok(auth.includes('tok_u-good'), 'get_video_task 必须回到原提交账号 u-good 查询')
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            id: 'mcp-vid-9',
            status: 'completed',
            data: [{ url: 'https://v.myqcloud.com/mcp.mp4' }],
            usage: { credit: 42 },
          },
        }),
        { status: 200 },
      )
    }
    if (url.endsWith('/agenttool/v1/tcproxy')) {
      if (h.get('x-tc-action') === 'SubmitHunyuanTo3DProJob') {
        return new Response(
          JSON.stringify({ Response: { JobId: 'mcp-3d-9', Status: 'SUBMITTED' } }),
          { status: 200 },
        )
      }
      assert.ok(auth.includes('ck_t_u-good'), 'get_3d_task 必须回到原提交账号 u-good 查询')
      return new Response(
        JSON.stringify({
          Response: {
            JobId: 'mcp-3d-9',
            Status: 'DONE',
            ResultCreditConsumed: 28,
            ResultFile3Ds: [{ Type: 'GLB', Url: 'https://ai3d.cos.ap-guangzhou.myqcloud.com/mcp.glb' }],
          },
        }),
        { status: 200 },
      )
    }
    return new Response('unexpected', { status: 404 })
  }

  try {
    // 1. generate_video -> get_video_task（含 reference_* 归一化透传）
    const vSub = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'generate_video',
          arguments: {
            prompt: '带参考素材延时',
            reference_images: ['https://cdn.example.com/ref.png'],
            reference_videos: ['https://cdn.example.com/ref.mp4'],
            reference_audios: ['https://cdn.example.com/ref.wav'],
          },
        },
      }),
      env,
    )
    const vSubJson = (await vSub!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.notEqual(vSubJson.result.isError, true)
    assert.match(vSubJson.result.content[0]?.text ?? '', /mcp-vid-9/)

    const vGet = await handleMcp(
      rpc({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_video_task', arguments: { task_id: 'mcp-vid-9' } } }),
      env,
    )
    const vGetJson = (await vGet!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.notEqual(vGetJson.result.isError, true)
    assert.match(vGetJson.result.content[0]?.text ?? '', /mcp\.mp4/)

    // 2. generate_3d -> get_3d_task
    const dSub = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'generate_3d', arguments: { prompt: '蒸汽朋克怀表', result_format: 'GLB' } },
      }),
      env,
      undefined,
      { threeDOptions: { credentials: credMgr } },
    )
    const dSubJson = (await dSub!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.notEqual(dSubJson.result.isError, true)
    assert.match(dSubJson.result.content[0]?.text ?? '', /mcp-3d-9/)

    const dGet = await handleMcp(
      rpc({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'get_3d_task', arguments: { job_id: 'mcp-3d-9' } } }),
      env,
      undefined,
      { threeDOptions: { credentials: credMgr } },
    )
    const dGetJson = (await dGet!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.notEqual(dGetJson.result.isError, true)
    assert.match(dGetJson.result.content[0]?.text ?? '', /mcp\.glb/)

    assert.ok(mcpLogs.some((l) => l.type === 'mcp' && l.uid === 'u-good'), 'MCP 调用必须记录命中账号的 type=mcp 日志')
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('🔴 媒体能力按 realm 判：v2.4.5 起国内版与国际版双域均已开放', () => {
  assert.equal(mediaCapable('global'), true)
  assert.equal(mediaCapable('cn'), true)
  assert.equal(mediaCapable('other'), false)
})

test('🔴 媒体端点域名隔离：国际走 INTl_WEB_BASE，CN 视频走 resolveUpstream(env).web + desktopHeaders', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  assert.ok(/INTl_WEB_BASE = 'https:\/\/www\.workbuddy\.ai'/.test(src),
    '⚠️ 必须保留国际版固定域名')
  assert.ok(/CN_WEB_BASE = 'https:\/\/www\.workbuddy\.cn'/.test(src),
    '⚠️ 必须定义国内版默认 web 域名')
  assert.ok(/const isCnVideo = isCn && path\.startsWith\('\/v2\/videos\/'\)/.test(src),
    '⚠️ CN 视频必须单独走 web 域与 desktopHeaders')
  assert.ok(/resolveUpstream\(env\)\.web/.test(src),
    '⚠️ CN 视频必须使用 resolveUpstream(env).web')
  assert.ok(!/bases\.chat\}\$\{path\}/.test(src),
    '⚠️ 不能用 chat 域（那会 404）')
})

test('🔴 MCP 批量 JSON-RPC 数组逐项执行并全部回传', async () => {
  const env = {} as Env
  const res = await handleMcp(
    new Request('https://gw/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ]),
    }),
    env,
  )
  assert.ok(res !== undefined)
  const items = (await res.json()) as Array<{ id: number; result?: { tools?: Array<{ inputSchema: { properties: Record<string, unknown> } }> } }>
  assert.equal(items.length, 2, '通知无响应，2 个有 id 的请求必须全部返回')
  assert.equal(items[0]?.id, 1)
  assert.equal(items[1]?.id, 2)
  const tools = items[1]?.result?.tools ?? []
  assert.equal(tools.length, 8)
  for (const t of tools) {
    assert.ok('realm' in t.inputSchema.properties, '全部 8 个 MCP 工具 schema 必须支持 realm')
  }

  // 批量超过 20 条必须拒绝
  const tooMany = await handleMcp(
    new Request('https://gw/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'ping' }))),
    }),
    env,
  )
  assert.ok(tooMany !== undefined)
  const errBody = (await tooMany.json()) as { error?: { code?: number } }
  assert.equal(errBody.error?.code, -32600)
})

test('🔴 agenttool 返回「裸对象」而非 code 信封，必须都认（否则静默空结果）', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  assert.ok(/envelopeData !== undefined/.test(src), '必须先判 envelope.data')
  assert.ok(/JSON\.parse\(res\.raw\)/.test(src),
    '⚠️ 没有信封时必须回落到解析原始响应体（agenttool 是裸对象）')
})

test('🔴 生图必须带 model（不带时上游回 14401 route config not found）', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  assert.ok(/INTl_IMAGE_MODEL/.test(src), '必须有默认图像模型常量')
  assert.ok(/parseImageModelPrefix\(input\.model \?\? ''\)\.model \|\| INTl_IMAGE_MODEL/.test(src),
    '⚠️ 调用方没给 model 时必须填默认值')
  assert.ok(/model,/.test(src), '⚠️ 请求体必须带 model 字段')
})

test('🔴 视频查询必须用 POST /v2/videos/tasks，不是 GET 路径', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  assert.ok(/\/v2\/videos\/tasks/.test(src), '⚠️ 查询路径必须是 /v2/videos/tasks')
  assert.ok(/task_id: taskId/.test(src), '⚠️ 查询要传 task_id（body 里）')
  assert.ok(!/videos\/generations\/\$\{/.test(src),
    '⚠️ 不能用 /v2/videos/generations/{id}（404）')
})

test('🔴 视频提交响应里的任务 id 在 `id` 字段，不是 `task_id`', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  assert.ok(/typeof data\.id === 'string' \? data\.id/.test(src), '⚠️ 必须优先读 data.id')
  assert.ok(/data\.task_id/.test(src), '⚠️ 同时兼容 task_id（上游可能改字段）')
})

test('🔴 视频 failed 必须把上游原话交出去（风控原因）', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  assert.ok(/error: err !== undefined && typeof err\.message === 'string' \? err\.message/.test(src),
    '⚠️ 必须解析 error.message')
  const routerSrc = readFileSync('src/gateway/media-router.ts', 'utf8')
  assert.ok(/\.\.\.\(r\.error === undefined \? \{\} : \{ error: \{ message: r\.error \} \}\)/.test(routerSrc),
    '⚠️ 媒体路由端点必须把 failed 原因透出去')
})

test('🔴 图生视频必须用 image_url（不是 image），且 extra_parameters 要嵌套', () => {
  const src = readFileSync('src/upstream/media.ts', 'utf8')
  const start = src.indexOf('export async function submitVideo')
  const body = src.slice(start, start + 4000)

  assert.ok(/image_url: input\.image/.test(body), '⚠️ 首帧必须是 image_url')
  assert.ok(/last_image_url: input\.lastImage/.test(body), '⚠️ 尾帧必须是 last_image_url')
  assert.ok(!/\bimage: input\.image/.test(body.replace(/image_url: input\.image/g, '')),
    '⚠️ 不得再用 image（会被上游忽略）')
  assert.ok(/extra_parameters/.test(body), '⚠️ aspect_ratio/resolution 必须嵌在 extra_parameters')

  assert.ok(/if \(!hasImage\) extra\.aspect_ratio/.test(body),
    '⚠️ 图生视频不应传 aspect_ratio')
})

test('MCP：generate_image / edit_image schema 暴露一致性参数与 return_image', async () => {
  const res = await handleMcp(rpc({ jsonrpc: '2.0', id: 21, method: 'tools/list' }), emptyEnv)
  const j = (await res!.json()) as { result: { tools: Array<Record<string, unknown>> } }
  const gen = j.result.tools.find((t) => t.name === 'generate_image')
  const edit = j.result.tools.find((t) => t.name === 'edit_image')
  const genProps = (gen?.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties
  const editProps = (edit?.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties

  for (const field of ['negative_prompt', 'seed', 'style', 'background', 'return_image']) {
    assert.ok(field in genProps, `generate_image schema 缺少 ${field}`)
  }
  for (const field of ['input_fidelity', 'negative_prompt', 'seed', 'return_image']) {
    assert.ok(field in editProps, `edit_image schema 缺少 ${field}`)
  }
  assert.deepEqual(editProps.input_fidelity?.enum, ['low', 'high'])
  assert.match(String(editProps.image?.description ?? ''), /严禁本机路径/)
})

test('MCP：edit_image 传本机路径直接拒绝并给出可执行替代指引（不触碰账号池）', async () => {
  let poolTouched = false
  const spyEnv = {
    ACCOUNT_POOL: {
      idFromName: (n: string) => n,
      get: () => ({
        listAccounts: async () => {
          poolTouched = true
          return []
        },
        getCredential: async () => {
          poolTouched = true
          return undefined
        },
      }),
    },
  } as unknown as Env

  for (const badPath of ['C:\\Users\\demo\\002.jpg', '/tmp/002.jpg', '~/pic.png', 'file:///C:/a.png']) {
    const res = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'edit_image', arguments: { prompt: '换背景', image: badPath } },
      }),
      spyEnv,
    )
    const j = (await res!.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
    assert.equal(j.result.isError, true, `${badPath} 必须返回 isError=true`)
    assert.match(j.result.content[0]?.text ?? '', /data:image\/jpeg;base64/)
    assert.equal(poolTouched, false, `${badPath} 必须在触碰账号池前拦截`)
  }
})

test('MCP：edit_image 自动拉取 COS URL 按魔数转码并透传一致性参数；return_image 返回 image 块', async () => {
  const now = Date.now()
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
  const srcCosUrl = 'https://aigc-output-image-hk-1.cos.ap-hongkong.myqcloud.com/src.png'
  const outCosUrl = 'https://aigc-output-image-hk-1.cos.ap-hongkong.myqcloud.com/out.png'

  const env = {
    ACCOUNT_POOL: {
      idFromName: (n: string) => n,
      get: (id: unknown) => {
        if (String(id) !== 'global') {
          return { listAccounts: async () => [], getCredential: async () => undefined }
        }
        return {
          listAccounts: async () => [
            Object.assign(
              createAccountState({ uid: 'u-img', nickname: 'img', realm: 'global', provider: 'workbuddy' }),
              { credits: 100 },
            ),
          ],
          getCredential: async (uid: string) => ({
            provider: 'workbuddy',
            uid,
            accessToken: 'tok_img',
            refreshToken: '',
            expiresAt: now + 3_600_000,
            nickname: uid,
            extras: { realm: 'global', domain: 'www.workbuddy.ai' },
          }),
          appendLog: async () => {},
          recordUsage: async () => {},
          applyFailure: async () => ({ disabled: false }),
          noteSuccess: async () => {},
        }
      },
    },
  } as unknown as Env

  let capturedBody: Record<string, unknown> | undefined
  let fetchOutMode: 'ok' | 'fail' = 'ok'
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === srcCosUrl) {
      // 故意让扩展名是 .png 但真实魔数是 JPEG
      return new Response(jpegBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (url === outCosUrl) {
      if (fetchOutMode === 'fail') throw new Error('download error')
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (url.endsWith('/v2/images/edits')) {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return Response.json({
        code: 0,
        data: { created: 1700000000, data: [{ url: outCosUrl, size: '1024x1024' }], usage: { credit: 3.05 } },
      })
    }
    return new Response('unexpected', { status: 404 })
  }

  try {
    const okRes = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'edit_image',
          arguments: {
            prompt: '保持人物不变',
            image: srcCosUrl,
            input_fidelity: 'high',
            negative_prompt: 'blurry',
            seed: 42,
            return_image: true,
          },
        },
      }),
      env,
    )
    const okJson = (await okRes!.json()) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }
    }
    assert.notEqual(okJson.result.isError, true)
    assert.equal(capturedBody?.input_fidelity, 'high')
    assert.equal(capturedBody?.negative_prompt, 'blurry')
    assert.equal(capturedBody?.seed, 42)
    assert.deepEqual(capturedBody?.image, ['data:image/jpeg;base64,/9j/4AAQSkZJRg=='])
    const imgBlock = okJson.result.content.find((c) => c.type === 'image')
    assert.ok(imgBlock, 'return_image=true 应返回 image 块')
    assert.equal(imgBlock.mimeType, 'image/png')
    assert.equal(imgBlock.data, 'iVBORw0KGgoAAA==')

    // 拉取输出图失败时，优雅降级仅返回文本直链
    fetchOutMode = 'fail'
    const fallbackRes = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: { name: 'edit_image', arguments: { prompt: '再改一次', image: srcCosUrl, return_image: true } },
      }),
      env,
    )
    const fbJson = (await fallbackRes!.json()) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string }> }
    }
    assert.notEqual(fbJson.result.isError, true)
    assert.equal(fbJson.result.content.some((c) => c.type === 'image'), false)
    assert.match(fbJson.result.content[0]?.text ?? '', /return_image 内联预览已跳过/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('MCP：generate_image 直出 b64_json 时按真实魔数归一化 canonical base64，非法/超 4 MiB 安全跳过不双写', async () => {
  const now = Date.now()
  const jpegWithWhitespace = '  /9j/4AAQ\n  SkZJRg==  '
  const fakeSvgB64 = btoa('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const hugeB64 = 'A'.repeat(Math.ceil((4.5 * 1024 * 1024 * 4) / 3))
  // 直接断言 normalizeInlineImageBase64 对 > 4 MiB 的硬拒绝（callUpstream 本身限制 2 MiB JSON）
  assert.equal(
    normalizeInlineImageBase64(hugeB64, 4 * 1024 * 1024, new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])),
    undefined,
  )
  const env = {
    ACCOUNT_POOL: {
      idFromName: (n: string) => n,
      get: (id: unknown) => {
        if (String(id) !== 'global') {
          return { listAccounts: async () => [], getCredential: async () => undefined }
        }
        return {
          listAccounts: async () => [
            Object.assign(
              createAccountState({ uid: 'u-b64', nickname: 'b64', realm: 'global', provider: 'workbuddy' }),
              { credits: 100 },
            ),
          ],
          getCredential: async (uid: string) => ({
            provider: 'workbuddy',
            uid,
            accessToken: 'tok_b64',
            refreshToken: '',
            expiresAt: now + 3_600_000,
            nickname: uid,
            extras: { realm: 'global', domain: 'www.workbuddy.ai' },
          }),
          appendLog: async () => {},
          recordUsage: async () => {},
          applyFailure: async () => ({ disabled: false }),
          noteSuccess: async () => {},
        }
      },
    },
  } as unknown as Env

  let mode: 'jpeg' | 'invalid' = 'jpeg'
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/v2/images/generations')) {
      const b64 = mode === 'jpeg' ? jpegWithWhitespace : fakeSvgB64
      return Response.json({
        code: 0,
        data: { created: 1700000000, data: [{ b64_json: b64, size: '1024x1024' }], usage: { credit: 3.05 } },
      })
    }
    return new Response('unexpected', { status: 404 })
  }

  try {
    mode = 'jpeg'
    const res1 = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 25,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: '测试', return_image: true } },
      }),
      env,
    )
    const j1 = (await res1!.json()) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }
    }
    assert.notEqual(j1.result.isError, true)
    const img1 = j1.result.content.find((c) => c.type === 'image')
    assert.ok(img1)
    assert.equal(img1.mimeType, 'image/jpeg', '必须按真实魔数标为 image/jpeg 而非硬编码 png')
    assert.equal(img1.data, '/9j/4AAQSkZJRg==', '必须剥离空白输出 canonical base64')
    assert.doesNotMatch(j1.result.content[0]?.text ?? '', /\/9j\/4AAQ/, 'text 块不应重复塞入 base64')

    mode = 'invalid'
    const res2 = await handleMcp(
      rpc({
        jsonrpc: '2.0',
        id: 26,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: '非法魔数测试', return_image: true } },
      }),
      env,
    )
    const j2 = (await res2!.json()) as {
      result: { isError?: boolean; content: Array<{ type: string; text?: string }> }
    }
    assert.notEqual(j2.result.isError, true)
    assert.equal(j2.result.content.some((c) => c.type === 'image'), false)
    assert.match(j2.result.content[0]?.text ?? '', /return_image 内联预览已跳过/)
    assert.doesNotMatch(j2.result.content[0]?.text ?? '', /见下方 image 块/, '跳过时不得再提示见下方 image 块')
  } finally {
    globalThis.fetch = origFetch
  }
})
