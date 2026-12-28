import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test, type TestContext } from 'node:test'
import type { Env } from '../src/env.js'
import { wrapContinuationStream } from '../src/gateway/continuation.js'
import { repackToolResultBlocks } from '../src/gateway/payload.js'
import { streamResponse } from '../src/gateway/server.js'
import { screenZeroOutputStream, ZERO_OUTPUT_PEEK_MAX_FRAMES } from '../src/gateway/zero-output.js'
import { AccountPoolDO, SPREAD_WINDOW_MS } from '../src/pool/AccountPoolDO.js'
import { createAccountState } from '../src/pool/state.js'
import { createNodeDurableObjectState, openSqliteDatabase } from '../src/server/storage.js'

const now = 1_700_000_000_000
const request = { realm: 'cn', provider: 'buddy', model: 'test-model', exclude: [], now }

async function roundRobinPool(t: TestContext) {
  const db = openSqliteDatabase(':memory:')
  t.after(() => db.close())
  const ctx = createNodeDurableObjectState({ instanceId: 'account_pool:cn', db })
  const pool = new AccountPoolDO(ctx, {} as Env)
  await pool.setRoutingConfig({ strategy: 'roundrobin' })
  for (const [uid, creditsExpiring, ttl] of [['b', 90, 60_000], ['a', 10, 60_000], ['c', 40, 30_000]] as const) {
    const state = createAccountState({ uid, nickname: uid, realm: 'cn' })
    await pool.upsertAccount({ ...state, credits: 100, creditsExpiring, creditsEarliestExpiry: now + ttl }, now)
  }
  return pool
}

test('roundrobin 在摊开窗口外仍按最久未用轮换，临期额度不影响顺序', async (t) => {
  const pool = await roundRobinPool(t)
  const picks = []
  for (let i = 0; i < 6; i++) {
    const picked = await pool.pick({ ...request, now: now + i * SPREAD_WINDOW_MS })
    picks.push(picked?.uid)
  }
  assert.deepEqual(picks, ['a', 'b', 'c', 'a', 'b', 'c'])
})

test('临期前缀仍覆盖轮询，同到期日优先额度多的账号，已到期的额度不参与排序', async (t) => {
  const pool = await roundRobinPool(t)
  assert.equal((await pool.pick({ ...request, expiringOnly: true }))?.uid, 'c')
  assert.equal((await pool.pick({ ...request, expiringStrict: true }))?.uid, 'b')
  await pool.setRoutingConfig({ strategy: 'expiry' })
  assert.equal((await pool.pick({ ...request, now: now + 30_000 }))?.uid, 'b')
  assert.equal((await pool.pick({ ...request, now: now + 60_000 }))?.uid, 'a')
})

test('工具批次长间隔重排只线性读取消息，保持孤儿与提示的相对顺序', () => {
  const head = { role: 'assistant', tool_calls: [{ id: 'call' }] }
  const gap = Array.from({ length: 256 }, (_, i) =>
    i % 2 === 0 ? { role: 'developer', content: String(i) } : { role: 'tool', tool_call_id: 'orphan' })
  const result = { role: 'tool', tool_call_id: 'call' }
  const messages = [head, ...gap, result]
  let reads = 0
  const counted = new Proxy(messages, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++
      return Reflect.get(target, key, receiver)
    },
  })
  const packed = repackToolResultBlocks(counted)
  assert.deepEqual(packed, [head, result, ...gap])
  assert.deepEqual(messages, [head, ...gap, result])
  assert.ok(reads <= 2 * messages.length, `${messages.length} 条消息读取了 ${reads} 次`)
})

test('重排不跨越非消息或下一条 assistant，已连续的批次保留原引用', () => {
  const head = { role: 'assistant', tool_calls: [{ id: 'call' }] }
  const result = { role: 'tool', tool_call_id: 'call' }
  for (const boundary of [null, { role: 'assistant', content: 'next' }]) {
    const messages = [head, result, { role: 'user', content: 'text' }, boundary, result]
    assert.equal(repackToolResultBlocks(messages), messages)
  }
})

const encoder = new TextEncoder()
const lengthFrame = 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'
const emptyFrame = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'

function streamOf(...chunks: string[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

test('首帧 error_code 分包后仍按错误终止，不能透传后续正文或记成功', async () => {
  const errors: string[] = []
  let started = 0
  let finished = 0
  const response = await streamResponse(streamOf(
    'data:{"error_co',
    'de":"Model.404","error_msg":"unknown model"}\n\n',
    'data: {"choices":[{"delta":{"content":"unexpected"}}]}\n\ndata: [DONE]\n\n',
  ), {
    onFirstChunk() { started++ },
    onError(message) { errors.push(message) },
    onFinish() { finished++ },
  })
  const raw = await response.text()
  const message = '上游错误 Model.404：unknown model'
  assert.equal(started, 1)
  assert.deepEqual(errors, [message])
  assert.equal(finished, 0)
  assert.equal(raw, `data: ${JSON.stringify({ error: { message, type: 'upstream_error' } })}\n\n`)
})

test('正文提及 error_code 仍正常转发和记账', async () => {
  const events: string[] = []
  const response = await streamResponse(streamOf(
    'data: {"choices":[{"delta":{"content":"error_code"}}]}\n\ndata: [DONE]\n\n',
  ), {
    onFirstChunk() { events.push('start') },
    onError(message) { assert.fail(message) },
    onFinish() { events.push('finish') },
  })
  assert.match(await response.text(), /"content":"error_code"/)
  assert.deepEqual(events, ['start', 'finish'])
})

test('续写包装器传递正文后的原始读取异常，不能把异常变为正常 EOF', async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'))
    },
  })
  const { signal } = new AbortController()
  const wrapped = wrapContinuationStream(upstream, {
    signal,
    requestBody: { messages: [] },
    openNextSegment: async () => assert.fail('断流后不能继续发起请求'),
  })
  const reader = wrapped.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial/)
  const failure = new Error('upstream disconnected')
  source.error(failure)
  await assert.rejects(reader.read(), (err) => err === failure)
  assert.equal(upstream.locked, false)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('续写包装器取消时向上游传递原因并保留取消失败', async () => {
  const failure = new Error('cancel failed')
  const reasons: unknown[] = []
  const upstream = new ReadableStream<Uint8Array>({
    cancel(reason) {
      reasons.push(reason)
      throw failure
    },
  })
  const wrapped = wrapContinuationStream(upstream, {
    requestBody: { messages: [] },
    openNextSegment: async () => assert.fail('取消后不能继续发起请求'),
  })
  await assert.rejects(wrapped.cancel('stop'), (err) => err === failure)
  assert.deepEqual(reasons, ['stop'])
  assert.equal(upstream.locked, false)
})

test('等待续写时取消，心跳停止后迟到的上游流也必须取消一次', async () => {
  const opening = Promise.withResolvers<void>()
  const segment = Promise.withResolvers<ReadableStream<Uint8Array>>()
  const reasons: unknown[] = []
  const wrapped = wrapContinuationStream(streamOf(
    'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\n',
  ), {
    requestBody: { messages: [{ role: 'user', content: 'write' }] },
    keepaliveIntervalMs: 1,
    openNextSegment() {
      opening.resolve()
      return segment.promise
    },
  })
  await opening.promise
  await wrapped.cancel('stop')
  // 等待一个心跳周期后再交付新段，覆盖上游忽略 AbortSignal 的情形。
  await new Promise((resolve) => setTimeout(resolve, 5))
  segment.resolve(new ReadableStream({ cancel(reason) { reasons.push(reason) } }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(reasons, ['stop'])
})

test('零输出探测帧预算与分包无关，预算外 length 不得触发改道', async () => {
  const frames = [...Array<string>(500).fill(emptyFrame), lengthFrame]
  for (const chunks of [[frames.join('')], frames]) {
    const screen = await screenZeroOutputStream(streamOf(...chunks))
    assert.equal(screen.probe.frames, ZERO_OUTPUT_PEEK_MAX_FRAMES)
    assert.equal(screen.decided, false)
    assert.equal(screen.hit, false)
    assert.equal(await new Response(screen.stream).text(), frames.join(''))
  }
})

test('零输出探测按 UTF-8 字节限制解码，超预算块仍逐字节回放', async () => {
  const tail = ': 心跳\n\n' + lengthFrame
  const source = emptyFrame + tail
  // 截在多字节字符内，不能解析同块后面的 length 帧。
  const maxBytes = encoder.encode(emptyFrame + ': ').length + 1
  const screen = await screenZeroOutputStream(streamOf(emptyFrame, tail), { maxBytes })
  assert.equal(screen.probe.frames, 1)
  assert.equal(screen.decided, false)
  assert.equal(screen.hit, false)
  assert.deepEqual(await new Response(screen.stream).bytes(), encoder.encode(source))
})

test('预算为零时不探测，末个可用字节和帧仍能命中 length', async () => {
  for (const limit of [{ maxBytes: 0 }, { maxFrames: 0 }]) {
    const screen = await screenZeroOutputStream(streamOf(lengthFrame), limit)
    assert.equal(screen.probe.frames, 0)
    assert.equal(screen.decided, false)
    assert.equal(screen.hit, false)
    assert.equal(await new Response(screen.stream).text(), lengthFrame)
  }
  const screen = await screenZeroOutputStream(streamOf(lengthFrame), {
    maxBytes: encoder.encode(lengthFrame).length,
    maxFrames: 1,
  })
  assert.equal(screen.hit, true)
  assert.equal(await new Response(screen.stream).text(), lengthFrame)
})
