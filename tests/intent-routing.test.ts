/**
 * 意图路由（Intent Routing）独立单元测试。
 *
 * 覆盖：
 * 1. 默认关闭（opt-in）：默认 `enabled: false`，`/v1/models` 不暴露，请求不触发拦截与决策记录；
 * 2. 零延迟启发式规则分类：`simple` / `coding` / `reasoning` / `default`、工具链识别、`expiring/` 前缀保留；
 * 3. 可选轻量 OpenAI 兼容小模型分类：正常分类、AES-GCM 加密存库与绝不回显明文/密文、
 *    无 `CREDENTIAL_KEY` fail-closed、防管理接口篡改 `apiKeyEncrypted`、清除密钥、双分片同步、
 *    以及超时 / HTTP 非 2xx / 非法标签 / 网络异常四种场景静默安全回落 `default`；
 * 4. 内存决策追踪环：仅记录元数据绝不留存用户对话原文、有界 100 条淘汰与管理接口查询/清空；
 * 5. 端到端 `/v1/chat/completions` + `/v1/models` + 响应头 + 受限子密钥防越权（含 `auto` 裸名防绕过、
 *    未授权目标 403、授权目标放行、显式授权虚拟模型放行、无权子密钥不暴露目录）；
 * 6. 共享层纯 Web Standard 静态守卫（零 `node:*` / `Buffer` / `process.env`）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createNodeRuntime } from '../src/server/env.js'
import { createAccountState } from '../src/pool/state.js'
import {
  classifyIntentHeuristic,
  clearIntentDecisions,
  defaultIntentRoutingConfig,
  isIntentVirtualModelExplicitlyAllowed,
  listIntentDecisions,
  MAX_INTENT_DECISIONS,
  recordIntentDecision,
  resetIntentRoutingConfigCache,
  resolveIntentRoute,
} from '../src/gateway/intent-routing.js'
import { resetMaxRotateCache } from '../src/gateway/server.js'
import worker, { resetCorsConfigCache, resetProviderCatalogCacheForTest } from '../src/index.js'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(
    process.cwd(),
    '.build',
    `test-intent-routing-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`,
  )
}

function wipe(dbPath: string): void {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
}

function makeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(Promise.resolve(p).catch(() => undefined))
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext
  return {
    ctx,
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length)
        await Promise.all(batch)
      }
    },
  }
}

function makeFreshRuntime(name: string) {
  const dbPath = dbFile(name)
  wipe(dbPath)
  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = 'test-intent-routing-master-key-0123456789'
  rt.env.CREDENTIAL_KEY = 'test-intent-routing-cred-key-abcdefghijklmnopqrstuvwxyz'
  rt.env.UPSTREAM_CHAT_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_BILLING_BASE = 'https://mock-upstream.example'
  rt.env.UPSTREAM_WEB_BASE = 'https://mock-upstream.example'
  resetMaxRotateCache()
  resetCorsConfigCache()
  resetIntentRoutingConfigCache()
  resetProviderCatalogCacheForTest()
  clearIntentDecisions()
  return {
    ...rt,
    dbPath,
    authHeaders: {
      authorization: `Bearer ${rt.env.API_KEY}`,
      'content-type': 'application/json',
    },
    cleanup() {
      resetMaxRotateCache()
      resetCorsConfigCache()
      resetIntentRoutingConfigCache()
      resetProviderCatalogCacheForTest()
      clearIntentDecisions()
      rt.db.close()
      wipe(dbPath)
    },
  }
}

function sseReply(text: string, usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }): Response {
  const body =
    `data: ${JSON.stringify({
      id: 'chatcmpl-intent-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      id: 'chatcmpl-intent-1',
      object: 'chat.completion.chunk',
      created: 1700000000,
      model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage,
    })}\n\n` +
    `data: [DONE]\n\n`
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

test('默认关闭（opt-in）：未启用时零触发、不暴露 /v1/models 且不产生决策记录', async () => {
  const rt = makeFreshRuntime('opt-in-off')
  try {
    const { ctx } = makeCtx()
    const res = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as { config: { enabled: boolean; virtualModel: string; classifier: { hasApiKey: boolean } } }
    assert.equal(body.config.enabled, false)
    assert.equal(body.config.virtualModel, 'intent/auto')
    assert.equal(body.config.classifier.hasApiKey, false)

    const resolved = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '写一段 TypeScript 代码' }] },
      rawModel: 'intent/auto',
      config: defaultIntentRoutingConfig(),
      env: rt.env,
    })
    assert.equal(resolved, undefined, '默认关闭时绝不能触发意图路由')
    assert.equal(listIntentDecisions().length, 0)
  } finally {
    rt.cleanup()
  }
})

test('零延迟启发式规则分类器：精准识别 simple / coding / reasoning / default 并支持多模态文本与临期前缀', async () => {
  assert.equal(
    classifyIntentHeuristic({ messages: [{ role: 'user', content: '你好' }] }).intent,
    'simple',
  )
  assert.equal(
    classifyIntentHeuristic({ messages: [{ role: 'user', content: '翻译成英文：今天天气很好' }] }).intent,
    'simple',
  )
  assert.equal(
    classifyIntentHeuristic({
      messages: [{ role: 'user', content: '请帮我修复这段代码：\n```ts\nconst a: number = "x"\n```' }],
    }).intent,
    'coding',
  )
  assert.equal(
    classifyIntentHeuristic({
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      messages: [{ role: 'user', content: '查看 src/index.ts 并帮我定位问题' }],
    }).intent,
    'coding',
  )
  assert.equal(
    classifyIntentHeuristic({
      messages: [{ role: 'user', content: [{ type: 'text', text: '请用数学证明逐步推导该算法的时间复杂度与架构设计权衡' }] }],
    }).intent,
    'reasoning',
  )
  assert.equal(
    classifyIntentHeuristic({ messages: [] }).intent,
    'default',
  )

  // 验证 expiring/ 前缀透传且 canonicalTarget 保持干净无前缀
  const rt = makeFreshRuntime('heuristic-expiring')
  try {
    const resolved = await resolveIntentRoute({
      rawBody: { messages: [{ role: 'user', content: '请修复 TypeError: cannot read property of undefined' }] },
      rawModel: 'expiring/intent/auto',
      config: {
        enabled: true,
        virtualModel: 'intent/auto',
        routes: {
          simple: 'buddy/glm-5.3-flash',
          coding: 'buddy/deepseek-v4.1-flash',
          reasoning: 'workbuddy/claude-sonnet-4-5',
          default: 'aggregate/auto',
        },
        classifier: { enabled: false, endpoint: '', model: '', timeoutMs: 2500 },
      },
      env: rt.env,
    })
    assert.ok(resolved && !('error' in resolved))
    assert.equal(resolved.intent, 'coding')
    assert.equal(resolved.canonicalTarget, 'buddy/deepseek-v4.1-flash')
    assert.equal(resolved.targetModel, 'expiring/buddy/deepseek-v4.1-flash')
    assert.equal(resolved.classifier, 'heuristic')
  } finally {
    rt.cleanup()
  }
})

test('可选分类小模型：API Key AES-GCM 加密不回显 + 双分片同步 + 正常分类与多类故障静默回落 default', async () => {
  const rt = makeFreshRuntime('intent-llm')
  const origFetch = globalThis.fetch
  try {
    const { ctx } = makeCtx()
    const secretKey = 'sk-intent-classifier-top-secret-998877'

    // 1. 缺失 CREDENTIAL_KEY 提交明文密钥必须 fail-closed 返回 500
    const origCredKey = rt.env.CREDENTIAL_KEY
    rt.env.CREDENTIAL_KEY = ''
    const failClosedRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          virtualModel: 'intent/auto',
          routes: { default: 'aggregate/auto' },
          classifier: {
            enabled: true,
            endpoint: 'https://classifier.example/v1',
            model: 'qwen-turbo',
            timeoutMs: 800,
            apiKey: secretKey,
          },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(failClosedRes.status, 500, '缺少 CREDENTIAL_KEY 时必须拒绝明文落库')
    rt.env.CREDENTIAL_KEY = origCredKey

    // 2. 正常保存配置（含小模型密钥）并校验双分片加密同步且绝不回显明文或密文
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          virtualModel: 'intent/auto',
          routes: {
            simple: 'buddy/glm-5.3-flash',
            coding: 'buddy/deepseek-v4.1-flash',
            reasoning: 'workbuddy/claude-sonnet-4-5',
            default: 'aggregate/auto',
          },
          classifier: {
            enabled: true,
            endpoint: 'https://classifier.example/v1',
            model: 'qwen-turbo',
            timeoutMs: 350,
            apiKey: secretKey,
          },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)
    const saveText = await saveRes.text()
    assert.equal(saveText.includes(secretKey), false, 'POST 响应绝不能回显分类小模型明文 API Key')
    assert.equal(saveText.includes('apiKeyEncrypted'), false, 'POST 响应绝不能暴露密文字段')
    const savedPub = JSON.parse(saveText) as { config: { classifier: { hasApiKey: boolean } } }
    assert.equal(savedPub.config.classifier.hasApiKey, true)

    // GET 接口同样绝不回显明文/密文
    const getRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    const getText = await getRes.text()
    assert.equal(getText.includes(secretKey), false, 'GET 响应绝不能回显分类小模型明文 API Key')
    assert.equal(getText.includes('apiKeyEncrypted'), false, 'GET 响应绝不能暴露密文字段')

    // 验证 cn + global 双分片持久化了完全相同的 AES-GCM 密文
    const cnStored = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getIntentRoutingConfig()
    const glStored = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).getIntentRoutingConfig()
    assert.ok(cnStored.classifier.apiKeyEncrypted && !cnStored.classifier.apiKeyEncrypted.includes(secretKey))
    assert.equal(glStored.classifier.apiKeyEncrypted, cnStored.classifier.apiKeyEncrypted, '双分片加密密钥配置必须一致')
    assert.deepEqual(glStored, cnStored, 'cn 与 global 分片意图路由配置必须完全同步')

    // 3. 验证外部通过管理接口伪造 apiKeyEncrypted 无法覆盖既有密文
    const tamperRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          classifier: { apiKeyEncrypted: '{"tampered":true}' },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(tamperRes.status, 200)
    const afterTamper = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getIntentRoutingConfig()
    assert.equal(afterTamper.classifier.apiKeyEncrypted, cnStored.classifier.apiKeyEncrypted, '管理接口必须禁止外部覆盖密文字段')

    // 4. Mock 分类端点：正常返回 reasoning（同时核实解密后的 Bearer 头）
    const seenAuth: string[] = []
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      seenAuth.push(h.get('authorization') ?? '')
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'reasoning' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const sensitivePrompt = '秘密对话原文-SENSITIVE-USER-PROMPT-DO-NOT-RECORD'
    const okRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: sensitivePrompt }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(okRoute && !('error' in okRoute))
    assert.equal(okRoute.intent, 'reasoning')
    assert.equal(okRoute.targetModel, 'workbuddy/claude-sonnet-4-5')
    assert.equal(okRoute.classifier, 'llm')
    assert.equal(seenAuth[0], `Bearer ${secretKey}`, '分类请求应携带解密后的 Bearer Key')

    // 5. Mock 分类端点超时（即使底层 fetch 忽略 signal 也应在 timeoutMs 内静默回落 default）
    globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch
    const timeoutRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '写一段 Go 代码' }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(timeoutRoute && !('error' in timeoutRoute))
    assert.equal(timeoutRoute.intent, 'default')
    assert.equal(timeoutRoute.targetModel, 'aggregate/auto')
    assert.equal(timeoutRoute.classifier, 'fallback')
    assert.match(timeoutRoute.reason, /classifier_timeout->default/)

    // 6. Mock 分类端点 HTTP 500 报错 → 静默安全回落 default
    globalThis.fetch = (async () => new Response('upstream boom', { status: 500 })) as typeof fetch
    const httpErrRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '写一段 Rust 代码' }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(httpErrRoute && !('error' in httpErrRoute))
    assert.equal(httpErrRoute.intent, 'default')
    assert.equal(httpErrRoute.targetModel, 'aggregate/auto')
    assert.equal(httpErrRoute.classifier, 'fallback')
    assert.match(httpErrRoute.reason, /classifier_http_500->default/)

    // 7. Mock 分类端点返回非法标签 → 静默安全回落 default
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'not_a_valid_intent' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    const badLabelRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '任意问题' }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(badLabelRoute && !('error' in badLabelRoute))
    assert.equal(badLabelRoute.intent, 'default')
    assert.equal(badLabelRoute.classifier, 'fallback')
    assert.match(badLabelRoute.reason, /classifier_invalid_label->default/)

    // 8. Mock 分类端点抛出网络异常 → 静默安全回落 default
    globalThis.fetch = (async () => {
      throw new Error('ECONNRESET')
    }) as typeof fetch
    const netErrRoute = await resolveIntentRoute({
      rawBody: { model: 'intent/auto', messages: [{ role: 'user', content: '任意问题' }] },
      rawModel: 'intent/auto',
      config: cnStored,
      env: rt.env,
    })
    assert.ok(netErrRoute && !('error' in netErrRoute))
    assert.equal(netErrRoute.intent, 'default')
    assert.equal(netErrRoute.classifier, 'fallback')
    assert.match(netErrRoute.reason, /classifier_network_error->default/)

    // 9. 决策追踪接口：仅保留元数据，绝不记录用户对话原文，且清空接口有效
    const decRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing/decisions?limit=20', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(decRes.status, 200)
    const decText = await decRes.text()
    assert.equal(decText.includes(sensitivePrompt), false, '决策追踪绝不能记录任何用户对话原文')
    assert.equal(decText.includes('SENSITIVE-USER-PROMPT'), false)
    const decJson = JSON.parse(decText) as { decisions: Array<{ intent: string; promptChars: number }> }
    assert.equal(decJson.decisions.length, 5)
    assert.ok(decJson.decisions.some((d) => d.promptChars === sensitivePrompt.length))

    const clearRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing/decisions/clear', {
        method: 'POST',
        headers: rt.authHeaders,
        body: '{}',
      }),
      rt.env,
      ctx,
    )
    assert.equal(clearRes.status, 200)
    assert.equal(listIntentDecisions().length, 0)

    // 10. clearApiKey 应同步清空双分片密文
    const clearKeyRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({ classifier: { clearApiKey: true } }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(clearKeyRes.status, 200)
    const clearPub = (await clearKeyRes.json()) as { config: { classifier: { hasApiKey: boolean } } }
    assert.equal(clearPub.config.classifier.hasApiKey, false)
    const cnCleared = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn')).getIntentRoutingConfig()
    const glCleared = await rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('global')).getIntentRoutingConfig()
    assert.equal(cnCleared.classifier.apiKeyEncrypted, undefined)
    assert.equal(glCleared.classifier.apiKeyEncrypted, undefined)
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

test('内存决策追踪环：严格有界（不超过 MAX_INTENT_DECISIONS）并按时间倒序返回', () => {
  clearIntentDecisions()
  for (let i = 0; i < MAX_INTENT_DECISIONS + 25; i += 1) {
    recordIntentDecision({
      id: `dec-${i}`,
      at: 1000 + i,
      virtualModel: 'intent/auto',
      intent: 'simple',
      targetModel: 'buddy/glm-5.3-flash',
      classifier: 'heuristic',
      latencyMs: 0,
      reason: 'short_query',
      promptChars: 4,
    })
  }
  const all = listIntentDecisions(500)
  assert.equal(all.length, MAX_INTENT_DECISIONS)
  assert.equal(all[0]?.id, `dec-${MAX_INTENT_DECISIONS + 24}`, '最新记录应排在最前面')
  assert.equal(all[all.length - 1]?.id, 'dec-25', '最旧 25 条应已被淘汰')
  clearIntentDecisions()
})

test('端到端意图路由：/v1/chat/completions 分流 + 响应头 + /v1/models 暴露 + 受限子密钥全场景防越权', async () => {
  const rt = makeFreshRuntime('intent-e2e')
  const origFetch = globalThis.fetch
  try {
    const { ctx, flush } = makeCtx()
    const cnPool = rt.env.ACCOUNT_POOL.get(rt.env.ACCOUNT_POOL.idFromName('cn'))
    const now = Date.now()

    const acc = createAccountState({ uid: 'uid-intent-1', nickname: '意图号1', realm: 'cn', provider: 'buddy' })
    acc.credits = 500
    await cnPool.upsertAccount(acc, now)
    await cnPool.putCredential(
      acc.uid,
      {
        uid: acc.uid,
        provider: 'buddy',
        nickname: '意图号1',
        accessToken: 'tok-intent-1',
        refreshToken: 'ref-intent-1',
        expiresAt: now + 3_600_000,
        extras: { realm: 'cn', domain: 'www.workbuddy.cn' },
      },
      now,
    )

    // 保存启用的意图路由配置（启发式零延迟模式）
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/intent-routing', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          enabled: true,
          virtualModel: 'intent/auto',
          routes: {
            simple: 'buddy/glm-5.3-flash',
            coding: 'buddy/deepseek-v4.1-flash',
            reasoning: 'buddy/pro-secret-model',
            default: 'buddy/glm-5.3-flash',
          },
          classifier: { enabled: false, endpoint: '', model: '', timeoutMs: 2500 },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(saveRes.status, 200)

    const upstreamModels: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/v2/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
              { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/v2/chat/completions')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
        upstreamModels.push(parsed.model ?? '')
        return sseReply('意图分流成功')
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    // 1. 主密钥拉 /v1/models 应暴露 intent/auto
    const modelsRes = await worker.fetch(
      new Request('http://localhost/v1/models', { headers: rt.authHeaders }),
      rt.env,
      ctx,
    )
    assert.equal(modelsRes.status, 200)
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> }
    assert.ok(modelsJson.data.some((m) => m.id === 'intent/auto'), '/v1/models 应列出已启用的意图虚拟模型')

    // 2. 编码请求打 intent/auto → 自动路由到 buddy/deepseek-v4.1-flash 并返回意图响应头
    const chatRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '请修复这段 TypeScript 代码报错：```ts\nconst x: number = "a"\n```' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(chatRes.status, 200)
    assert.equal(chatRes.headers.get('x-flr-intent'), 'coding')
    assert.equal(chatRes.headers.get('x-flr-intent-model'), 'buddy/deepseek-v4.1-flash')
    assert.deepEqual(upstreamModels, ['deepseek-v4.1-flash'])
    await flush()

    // 3. 创建仅授权 buddy/glm-5.3-flash 的受限子密钥
    const keyCreateRes = await worker.fetch(
      new Request('http://localhost/admin/apikeys', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          name: 'restricted-flash-only',
          limits: { models: ['buddy/glm-5.3-flash'] },
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(keyCreateRes.status, 200)
    const { key: subkey } = (await keyCreateRes.json()) as { key: string }

    // 3a. 命中允许的目标（simple -> buddy/glm-5.3-flash）应正常放行 200
    const allowedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${subkey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '你好' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(allowedRes.status, 200)
    assert.equal(allowedRes.headers.get('x-flr-intent'), 'simple')
    assert.equal(allowedRes.headers.get('x-flr-intent-model'), 'buddy/glm-5.3-flash')
    await flush()

    // 3b. 命中未授权目标（reasoning -> buddy/pro-secret-model）必须被 403 拦截
    const deniedRes = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${subkey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '请用数学证明逐步推导时间复杂度与架构设计权衡' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(deniedRes.status, 403, '受限子密钥借意图路由命中未授权模型必须被 403 拦截')

    // 4. 安全边界回归：仅授权裸名 'auto' 的受限子密钥绝不可通过剥 '/' 误匹配 'intent/auto' 越权调用高价模型
    assert.equal(isIntentVirtualModelExplicitlyAllowed('intent/auto', ['auto']), false)
    assert.equal(isIntentVirtualModelExplicitlyAllowed('intent/auto', ['intent/auto']), true)

    const autoKeyRes = await worker.fetch(
      new Request('http://localhost/admin/apikeys', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          name: 'restricted-bare-auto',
          limits: { models: ['auto', 'buddy/glm-5.3-flash'] },
        }),
      }),
      rt.env,
      ctx,
    )
    const { key: bareAutoSubkey } = (await autoKeyRes.json()) as { key: string }
    const bareAutoDenied = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${bareAutoSubkey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '请用数学证明逐步推导时间复杂度与架构设计权衡' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(bareAutoDenied.status, 403, '仅授权裸名 auto 绝不能绕过 intent/auto 的二次目标模型防越权校验')

    // 5. 完全无权访问任何意图路由目标的子密钥：/v1/models 不暴露 intent/auto 且请求直接 403
    const unrelatedKeyRes = await worker.fetch(
      new Request('http://localhost/admin/apikeys', {
        method: 'POST',
        headers: rt.authHeaders,
        body: JSON.stringify({
          name: 'restricted-unrelated',
          limits: { models: ['buddy/other-model'] },
        }),
      }),
      rt.env,
      ctx,
    )
    const { key: unrelatedSubkey } = (await unrelatedKeyRes.json()) as { key: string }
    const subModelsRes = await worker.fetch(
      new Request('http://localhost/v1/models', {
        headers: { authorization: `Bearer ${unrelatedSubkey}` },
      }),
      rt.env,
      ctx,
    )
    assert.equal(subModelsRes.status, 200)
    const subModelsJson = (await subModelsRes.json()) as { data: Array<{ id: string }> }
    assert.equal(
      subModelsJson.data.some((m) => m.id === 'intent/auto'),
      false,
      '无权访问任何路由目标的子密钥不得在 /v1/models 中看到 intent/auto',
    )
    const unrelatedChat = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${unrelatedSubkey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'intent/auto',
          stream: false,
          messages: [{ role: 'user', content: '你好' }],
        }),
      }),
      rt.env,
      ctx,
    )
    assert.equal(unrelatedChat.status, 403)
  } finally {
    globalThis.fetch = origFetch
    rt.cleanup()
  }
})

test('共享层纯 Web Standard 静态守卫：禁止 node:* / Buffer / process.env', () => {
  const rel = 'src/gateway/intent-routing.ts'
  const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
  assert.equal(/from\s+['"]node:/.test(src), false, `${rel} 不得依赖 node:*`)
  assert.equal(/\bBuffer\b/.test(src), false, `${rel} 不得使用 Buffer`)
  assert.equal(/\bprocess\.env\b/.test(src), false, `${rel} 不得使用 process.env`)
})
