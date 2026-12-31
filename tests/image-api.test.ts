/**
 * 生图 / 改图 OpenAI 兼容性与多域路由回归测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Env } from '../src/env.ts'
import { createAccountState, type AccountState } from '../src/pool/state.ts'
import type { ProviderCredential } from '../src/providers/types.ts'
import {
  executeMediaWithFailover,
  handleImageEdits,
  handleImageGenerations,
  selectMediaCandidates,
} from '../src/gateway/media-router.ts'
import { bytesToBase64, normalizeImageCount, normalizeImageSize } from '../src/upstream/media.ts'

interface FakePoolBucket {
  accounts: AccountState[]
  credentials: Map<string, ProviderCredential>
  logs: Array<Record<string, unknown>>
  usages: Array<Record<string, unknown>>
  failures: Array<Record<string, unknown>>
  successes: Array<{ uid: string; model?: string; costCredits?: number }>
  putCalls: Array<{ uid: string; credential: ProviderCredential }>
}

function createFakeEnv(buckets: Record<string, FakePoolBucket>): Env {
  return {
    ACCOUNT_POOL: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        const realm = String(id)
        const b = buckets[realm] ?? {
          accounts: [],
          credentials: new Map(),
          logs: [],
          usages: [],
          failures: [],
          successes: [],
          putCalls: [],
        }
        buckets[realm] = b
        return {
          listAccounts: async () => b.accounts,
          getCredential: async (uid: string) => b.credentials.get(uid),
          putCredential: async (uid: string, cred: ProviderCredential) => {
            b.credentials.set(uid, cred)
            b.putCalls.push({ uid, credential: cred })
          },
          appendLog: async (entry: Record<string, unknown>) => {
            b.logs.push(entry)
          },
          recordUsage: async (rec: Record<string, unknown>) => {
            b.usages.push(rec)
          },
          applyFailure: async (input: Record<string, unknown>) => {
            b.failures.push(input)
            return { disabled: false }
          },
          noteSuccess: async (uid: string, _now: number, _usage?: unknown, model?: string, costCredits?: number) => {
            b.successes.push({ uid, model, costCredits })
            const acc = b.accounts.find((a) => a.uid === uid)
            if (acc !== undefined && typeof costCredits === 'number' && costCredits > 0) {
              acc.credits = Math.max(0, acc.credits - costCredits)
            }
          },
          getPermanentLocks: async () => ({}),
        }
      },
    },
  } as unknown as Env
}

function makeAccount(
  uid: string,
  realm: 'cn' | 'global',
  provider: string,
  credits = 100,
): AccountState {
  const base = createAccountState({ uid, nickname: uid, realm, provider })
  return Object.assign(base, { credits })
}

function makeCred(uid: string, realm: 'cn' | 'global', provider: string, token: string): ProviderCredential {
  return {
    provider,
    uid,
    accessToken: token,
    refreshToken: `rt_${uid}`,
    expiresAt: Date.now() + 3_600_000,
    nickname: uid,
    extras: { realm, domain: realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn' },
  }
}

function makeBuckets(): { buckets: Record<string, FakePoolBucket>; env: Env } {
  const globalBucket: FakePoolBucket = {
    accounts: [makeAccount('g1', 'global', 'workbuddy')],
    credentials: new Map([['g1', makeCred('g1', 'global', 'workbuddy', 'tok_g1')]]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const cnBucket: FakePoolBucket = {
    accounts: [makeAccount('c1', 'cn', 'buddy')],
    credentials: new Map([['c1', makeCred('c1', 'cn', 'buddy', 'tok_c1')]]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  return { buckets: { global: globalBucket, cn: cnBucket }, env: createFakeEnv({ global: globalBucket, cn: cnBucket }) }
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function buildMultipart(
  boundary: string,
  fields: Record<string, string>,
  files: Array<{ field: string; filename: string; mime: string; bytes: Uint8Array }>,
): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  for (const [name, value] of Object.entries(fields)) {
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`))
  }
  for (const f of files) {
    parts.push(enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\n`
      + `Content-Type: ${f.mime}\r\n\r\n`,
    ))
    parts.push(f.bytes)
    parts.push(enc.encode('\r\n'))
  }
  parts.push(enc.encode(`--${boundary}--\r\n`))
  return concatBytes(parts)
}

test('生图参数校验：n>1 与超限尺寸本地 400，不打上游', async () => {
  const { env, buckets } = makeBuckets()
  let fetchCalls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetchCalls += 1
    return Response.json({ code: 0, data: { created: 1, data: [{ url: 'https://a.myqcloud.com/1.png' }], usage: { credit: 1 } } })
  }
  try {
    const nRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', n: 2 }),
      }),
      env,
    )
    assert.equal(nRes.status, 400)
    assert.match(((await nRes.json()) as { error: { message: string } }).error.message, /n 只支持 1/)

    const sizeRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', size: '2560x2560' }),
      }),
      env,
    )
    assert.equal(sizeRes.status, 400)
    assert.match(((await sizeRes.json()) as { error: { message: string } }).error.message, /总像素上限/)

    assert.equal(fetchCalls, 0)
    assert.equal(buckets.global.failures.length, 0)

    assert.deepEqual(normalizeImageCount(undefined), { ok: true, n: 1 })
    assert.equal(normalizeImageCount(2).ok, false)
    assert.deepEqual(normalizeImageSize('1536×1024'), { ok: true, size: '1536x1024' })
    assert.equal(normalizeImageSize('2048x2048').ok, true)
    assert.equal(normalizeImageSize('2560x2560').ok, false)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('生图多域路由：模型前缀剥离、CN 池路由与 CN 改图模型映射', async () => {
  const { env } = makeBuckets()
  const captured: Array<{ url: string; body: Record<string, unknown>; auth: string }> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = urlOf(input)
    if (url.endsWith('/v2/images/generations') || url.endsWith('/v2/images/edits')) {
      const h = new Headers(init?.headers)
      captured.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        auth: h.get('authorization') ?? '',
      })
      return Response.json({ code: 0, data: { created: 1700000000, data: [{ url: 'https://a.myqcloud.com/1.png' }], usage: { credit: 1 } } })
    }
    return new Response('not mocked', { status: 404 })
  }
  try {
    // 1) 带 workbuddy/ 前缀的国际模型：剥前缀后打国际版域
    const gRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', model: 'workbuddy/hy-image-3.5', size: '1536x1024', quality: 'high' }),
      }),
      env,
    )
    assert.equal(gRes.status, 200)
    assert.match(captured[0]!.url, /^https:\/\/www\.workbuddy\.ai\/v2\/images\/generations$/)
    assert.equal(captured[0]!.body.model, 'hy-image-3.5')
    assert.equal(captured[0]!.body.size, '1536x1024')
    assert.equal(captured[0]!.body.quality, 'high')
    assert.equal(captured[0]!.auth, 'Bearer tok_g1')

    // 2) cn: 前缀的国内模型：路由到 CN 池与 copilot 域
    const cRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', model: 'cn:hunyuan-image-alpha' }),
      }),
      env,
    )
    assert.equal(cRes.status, 200)
    assert.match(captured[1]!.url, /^https:\/\/copilot\.tencent\.com\/v2\/images\/generations$/)
    assert.equal(captured[1]!.body.model, 'hunyuan-image-alpha')
    assert.equal(captured[1]!.body.n, 1)
    assert.equal(captured[1]!.auth, 'Bearer tok_c1')

    // 3) 国内版改图：客户端传 hunyuan-image-alpha 自动映射为 hunyuan-image-alpha-edit
    const eRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        body: JSON.stringify({
          prompt: '加顶帽子',
          image: ['data:image/png;base64,iVBORw0KGgo='],
          model: 'hunyuan-image-alpha',
        }),
      }),
      env,
    )
    assert.equal(eRes.status, 200)
    assert.match(captured[2]!.url, /^https:\/\/copilot\.tencent\.com\/v2\/images\/edits$/)
    assert.equal(captured[2]!.body.model, 'hunyuan-image-alpha-edit')
    assert.deepEqual(captured[2]!.body.image, ['data:image/png;base64,iVBORw0KGgo='])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('response_format=b64_json：COS 取回转 base64、失败保留 url、上游直接回 b64_json 也能解析', async () => {
  const { env } = makeBuckets()
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const origFetch = globalThis.fetch
  let mode: 'ok' | 'fail' | 'upstream-b64' = 'ok'
  let upstreamUrl = 'https://bucket.cos.ap-shanghai.myqcloud.com/a.png'
  globalThis.fetch = async (input) => {
    const url = urlOf(input)
    if (url.endsWith('/v2/images/generations')) {
      const data = mode === 'upstream-b64'
        ? [{ b64_json: 'QUJD', size: '1024x1024' }]
        : [{ url: upstreamUrl, size: '1024x1024' }]
      return Response.json({ code: 0, data: { created: 1700000000, data, usage: { credit: 0.27 } } })
    }
    if (url === upstreamUrl) {
      if (mode === 'fail') throw new Error('network down')
      return new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    return new Response('not mocked', { status: 404 })
  }
  try {
    mode = 'ok'
    const res = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', response_format: 'b64_json' }),
      }),
      env,
    )
    assert.equal(res.status, 200)
    const json = (await res.json()) as { data: Array<Record<string, unknown>> }
    assert.equal(json.data[0]?.b64_json, bytesToBase64(pngBytes))
    assert.equal('url' in (json.data[0] ?? {}), false)

    mode = 'fail'
    upstreamUrl = 'https://bucket.cos.ap-shanghai.myqcloud.com/gone.png'
    const failRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', response_format: 'b64_json' }),
      }),
      env,
    )
    assert.equal(failRes.status, 200)
    const failJson = (await failRes.json()) as { data: Array<Record<string, unknown>> }
    assert.equal(failJson.data[0]?.url, upstreamUrl)
    assert.equal('b64_json' in (failJson.data[0] ?? {}), false)

    mode = 'upstream-b64'
    const b64Res = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫' }),
      }),
      env,
    )
    assert.equal(b64Res.status, 200)
    const b64Json = (await b64Res.json()) as { data: Array<Record<string, unknown>> }
    assert.equal(b64Json.data[0]?.b64_json, 'QUJD')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('改图 multipart/form-data（OpenAI SDK）：文件转 data URL，字段透传', async () => {
  const { env } = makeBuckets()
  let capturedBody: Record<string, unknown> | undefined
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = urlOf(input)
    if (url.endsWith('/v2/images/edits')) {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return Response.json({ code: 0, data: { created: 1700000000, data: [{ url: 'https://a.myqcloud.com/1.png' }], usage: { credit: 1 } } })
    }
    return new Response('not mocked', { status: 404 })
  }
  try {
    const boundary = '----flr-image-test'
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7])
    const body = buildMultipart(
      boundary,
      { prompt: '把背景换成星空', size: '1024x1024', quality: 'medium' },
      [{ field: 'image', filename: 'cat.png', mime: 'image/png', bytes: png }],
    )
    const res = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body,
      }),
      env,
    )
    assert.equal(res.status, 200)
    assert.equal(capturedBody?.prompt, '把背景换成星空')
    assert.equal(capturedBody?.size, '1024x1024')
    assert.equal(capturedBody?.quality, 'medium')
    assert.equal(capturedBody?.model, 'hy-image-3.5')
    assert.deepEqual(capturedBody?.image, [`data:image/png;base64,${bytesToBase64(png)}`])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('媒体选号：并发摊开最近选过的号，低余额号排在够用号之后', async () => {
  const bucket: FakePoolBucket = {
    accounts: [
      makeAccount('s1', 'global', 'workbuddy', 10),
      makeAccount('s2', 'global', 'workbuddy', 10),
      makeAccount('poor', 'global', 'workbuddy', 0.1),
    ],
    credentials: new Map([
      ['s1', makeCred('s1', 'global', 'workbuddy', 'tok_s1')],
      ['s2', makeCred('s2', 'global', 'workbuddy', 'tok_s2')],
      ['poor', makeCred('poor', 'global', 'workbuddy', 'tok_poor')],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))

  const candidates = await selectMediaCandidates(pool, 'global', 'workbuddy', {
    requireCredits: true,
    minCredits: 0.3,
  })
  assert.equal(candidates[0]?.uid, 's1', '同层够用号优先于低余额号')
  assert.equal(candidates.at(-1)?.uid, 'poor', '已知余额低于预估成本的号排到最后兜底')

  const picked: string[] = []
  const fn = async (acc: { uid: string }) => {
    picked.push(acc.uid)
    return 'ok'
  }
  await executeMediaWithFailover(env, [{ realm: 'global', providerId: 'workbuddy' }], fn, {
    requireCredits: true,
    minCredits: 0.3,
    spread: true,
  })
  await executeMediaWithFailover(env, [{ realm: 'global', providerId: 'workbuddy' }], fn, {
    requireCredits: true,
    minCredits: 0.3,
    spread: true,
  })
  assert.equal(picked.length, 2)
  assert.notEqual(picked[0], picked[1], '连续两次媒体请求应优先摊开到不同账号')
})

test('HTTP 200 业务码错误分类：6004 走模型级限流冷却，14401 立即 fail-fast 不罚号', async () => {
  const { env, buckets } = makeBuckets()
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => Response.json({ code: 6004, msg: '模型限流' })
    const rateRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫' }),
      }),
      env,
    )
    assert.equal(rateRes.status, 429)
    assert.ok(buckets.global.failures.some((f) => f.kind === 'model' && f.model === 'hy-image-3.5'))

    // 两个健康号：14401 是请求级错误，只打第 1 个号且不罚号
    buckets.global.accounts.push(makeAccount('g2', 'global', 'workbuddy'))
    buckets.global.credentials.set('g2', makeCred('g2', 'global', 'workbuddy', 'tok_g2'))
    buckets.global.failures.length = 0
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      return Response.json({ code: 14401, msg: 'Image model [] route config not found' })
    }
    const badRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '猫', model: 'gpt-image-2.5-sunburst' }),
      }),
      env,
    )
    assert.equal(badRes.status, 400)
    assert.equal(calls, 1)
    assert.equal(buckets.global.failures.length, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('改图 URL 安全校验：拦截内网地址与非图片 HTML 页，不罚号且不打上游', async () => {
  const { env, buckets } = makeBuckets()
  const origFetch = globalThis.fetch
  let upstreamCalls = 0
  globalThis.fetch = async (input) => {
    const url = urlOf(input)
    if (url.endsWith('/v2/images/edits')) {
      upstreamCalls += 1
      return Response.json({ code: 0, data: { created: 1, data: [{ url: 'https://a.myqcloud.com/ok.png' }] } })
    }
    if (url === 'https://example.com/fake.png') {
      return new Response('<html>403 Forbidden</html>', { status: 200, headers: { 'content-type': 'image/png' } })
    }
    if (url === 'https://a.myqcloud.com/redir.png') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/secret' } })
    }
    return new Response('not mocked', { status: 404 })
  }
  try {
    const ssrfRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        body: JSON.stringify({ prompt: '改色', image: 'http://127.0.0.1/secret.png' }),
      }),
      env,
    )
    assert.equal(ssrfRes.status, 400)

    const htmlRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        body: JSON.stringify({ prompt: '改色', image: 'https://example.com/fake.png' }),
      }),
      env,
    )
    assert.equal(htmlRes.status, 400)

    const redirRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        body: JSON.stringify({ prompt: '改色', image: 'https://a.myqcloud.com/redir.png' }),
      }),
      env,
    )
    assert.equal(redirRes.status, 400)

    // 补充：非白名单域 302 跳内网、[::1]、169.254.169.254、伪造 COS 后缀、非标端口、SVG data URL、chunked 超 10 MiB、多图超 20 MiB
    globalThis.fetch = async (input) => {
      const url = urlOf(input)
      if (url.endsWith('/v2/images/edits')) {
        upstreamCalls += 1
        return Response.json({ code: 0, data: { created: 1, data: [{ url: 'https://a.myqcloud.com/ok.png' }] } })
      }
      if (url === 'https://public.example.com/hop.png') {
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
      }
      if (url === 'https://a.myqcloud.com/huge.png') {
        // 无 content-length 的 chunked 流式响应超过 10 MiB
        const chunk = new Uint8Array(2 * 1024 * 1024)
        chunk[0] = 0x89; chunk[1] = 0x50; chunk[2] = 0x4e; chunk[3] = 0x47
        let sent = 0
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (sent >= 6) { ctrl.close(); return }
              sent += 1
              ctrl.enqueue(chunk)
            },
          }),
          { status: 200, headers: { 'content-type': 'image/png' } },
        )
      }
      if (url === 'https://a.myqcloud.com/8m.png') {
        const buf = new Uint8Array(8 * 1024 * 1024)
        buf[0] = 0x89; buf[1] = 0x50; buf[2] = 0x4e; buf[3] = 0x47
        return new Response(buf, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('blocked', { status: 404 })
    }

    for (const [badUrl, expectedPattern] of [
      ['http://[::1]/a.png', /安全策略拒绝/],
      ['http://169.254.169.254/a.png', /安全策略拒绝/],
      ['https://public.example.com/hop.png', /安全策略拒绝/],
      ['https://evil.myqcloud.com.attacker.com/a.png', /HTTP 404|安全策略拒绝/],
      ['https://a.myqcloud.com:8443/a.png', /HTTP 404|安全策略拒绝/],
      ['data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', /仅支持/],
      ['https://a.myqcloud.com/huge.png', /超过大小上限/],
    ] as const) {
      const r = await handleImageEdits(
        new Request('https://gw/v1/images/edits', {
          method: 'POST',
          body: JSON.stringify({ prompt: '改色', image: badUrl }),
        }),
        env,
      )
      assert.equal(r.status, 400, `${badUrl} 必须返回 400`)
      const errBody = await r.text()
      assert.match(errBody, expectedPattern, `${badUrl} 错误原因不匹配：${errBody}`)
    }

    // 3 张 8 MiB（总 24 MiB > 20 MiB 总预算）必须拒绝
    const overTotalRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        body: JSON.stringify({
          prompt: '融合',
          image: [
            'https://a.myqcloud.com/8m.png',
            'https://a.myqcloud.com/8m.png',
            'https://a.myqcloud.com/8m.png',
          ],
        }),
      }),
      env,
    )
    assert.equal(overTotalRes.status, 400)
    assert.match(await overTotalRes.text(), /超过大小上限|总大小超过上限/)

    assert.equal(upstreamCalls, 0, '非法输入绝不能打到上游')
    assert.equal(buckets.global.failures.length, 0, '非法输入绝不能罚号')
  } finally {
    globalThis.fetch = origFetch
  }
})
