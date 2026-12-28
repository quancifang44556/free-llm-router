import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SseParser, StreamReader, type SseFrame } from '../src/gateway/sse-core.ts'
import { aggregateSse, detectErrorFrame, findErrorFrameInRaw, parseSseLine } from '../src/gateway/stream.ts'
import { screenZeroOutputStream } from '../src/gateway/zero-output.ts'
import { wrapContinuationStream } from '../src/gateway/continuation.ts'
import { toResponsesSse } from '../src/gateway/responses.ts'

const encoder = new TextEncoder()
const meta = { model: 'm', now: 1000 }
const requestBody = { messages: [{ role: 'user', content: '继续' }] }
const role = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'
const length = 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'
const content = 'data: {"choices":[{"delta":{"content":"汉🌐"}}]}\n\n'
const multiline = 'event: message\r\ndata: {"choices":[\r\n: ping\r\ndata: {"delta":{"content":"汉🌐"},"finish_reason":"length"}]}'
const done = 'data:[DONE]\n\n'

function fromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

function bytewise(text: string): ReadableStream<Uint8Array> {
  return fromChunks(Array.from(encoder.encode(text), (byte) => Uint8Array.of(byte)))
}

function continuable(body: ReadableStream<Uint8Array>, signal?: AbortSignal): ReadableStream<Uint8Array> {
  return wrapContinuationStream(body, { requestBody, signal, openNextSegment: async () => null })
}

function responses(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return toResponsesSse(body, {}, 'm', 'resp_test')
}

function eventsOf(raw: string) {
  return raw.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)))
}

test('SSE 在每个 UTF-8 字节边界拆包，保留多行 data、忽略注释并重置事件名', () => {
  const raw = '\uFEFF: ping\r\nevent: unused\r\n\r\nevent: 名字\r\nid: 1\r\nretry: 2\r\n' +
    'data: 汉🌐\r\n: tick\r\ndata:  字\ndata:\n\ndata:next\n\ndata: [DONE]'
  const bytes = encoder.encode(raw)
  for (let cut = 0; cut <= bytes.length; cut++) {
    const parser = new SseParser()
    const frames: SseFrame[] = [
      ...parser.push(bytes.subarray(0, cut)),
      ...parser.push(bytes.subarray(cut)),
      ...parser.finish(),
    ]
    assert.deepEqual(frames, [
      { event: '名字', data: '汉🌐\n 字\n', done: false },
      { event: undefined, data: 'next', done: false },
      { event: undefined, data: '[DONE]', done: true },
    ], `cut=${cut}`)
    assert.deepEqual([...parser.finish()], [])
  }
})

test('分帧不提前提交半行或半个 CRLF，EOF 冲刷带单个换行的尾帧', () => {
  const parser = new SseParser()
  assert.deepEqual([...parser.push('data: one\r')], [])
  assert.deepEqual([...parser.push('\n\r')], [])
  assert.deepEqual([...parser.push('\ndata: two\n')].map((f) => f.data), ['one'])
  assert.deepEqual([...parser.finish()].map((f) => f.data), ['two'])
})

test('单行公开接口保持原有返回形状，聚合兼容无空格及省略帧间空行的 JSON 行', () => {
  for (const line of ['', ': heartbeat', 'event: error', 'id: 42', 'data: ']) {
    assert.deepEqual(parseSseLine(line), { kind: 'ignore' })
  }
  assert.deepEqual(parseSseLine(' data:{}\r'), { kind: 'chunk', data: '{}' })
  assert.deepEqual(parseSseLine('data:[DONE]'), { kind: 'done' })
  assert.equal(parseSseLine('data: html').kind, 'error')
  const raw = content.trim() + '\n' + content.trim() + '\n' + done.trim()
  assert.equal(aggregateSse(raw, meta).choices[0]!.message.content, '汉🌐汉🌐')
})

test('多行 JSON 在非流式、逐字节 Responses 及 EOF 尾帧中一致，心跳不占序号', async () => {
  assert.equal(findErrorFrameInRaw(multiline), undefined)
  const choice = aggregateSse(multiline, meta).choices[0]!
  assert.equal(choice.message.content, '汉🌐')
  assert.equal(choice.finish_reason, 'length')
  const source = bytewise(role + 'data: {"usage":{"completion_tokens":3}}\n\n' + multiline)
  const raw = await new Response(responses(source)).text()
  assert.equal(source.locked, false)
  assert.equal(raw.match(/: ping\n\n/g)?.length, 1)
  const events = eventsOf(raw)
  assert.deepEqual(events.map((e) => e.sequence_number), events.map((_, i) => i))
  assert.deepEqual(events.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta), ['汉🌐'])
  assert.equal(events.at(-1).type, 'response.incomplete')
  assert.equal(events.at(-1).response.usage.output_tokens, 3)
})

test('续写跨段 EOF 仍能合并多行 JSON，向逐行的下游发送单行 JSON 和唯一 DONE', async () => {
  const first = bytewise(multiline)
  const second = bytewise('data:{"choices":[\ndata:{"delta":{"content":"尾"},"finish_reason":"stop"}]}\n')
  let opens = 0
  const stream = wrapContinuationStream(first, {
    requestBody,
    async openNextSegment() {
      opens++
      assert.equal(first.locked, false)
      return second
    },
  })
  const raw = await new Response(stream).text()
  assert.equal(opens, 1)
  assert.equal(second.locked, false)
  assert.match(raw, /: ping\n\n/)
  assert.equal(raw.match(/data: \[DONE\]/g)?.length, 1)
  assert.equal(aggregateSse(raw, meta).choices[0]!.message.content, '汉🌐尾')
  for (const line of raw.trim().split('\n\n')) {
    if (line.startsWith('data: {')) assert.doesNotThrow(() => JSON.parse(line.slice(6)))
  }
})

test('错误帧在预读、聚合检查、续写、Responses 之间保持一致，包括裸 JSON 和命名事件', async () => {
  const cases = [
    ['data:{"text":"[DONE]","error_code":"E42",\r\ndata:"error_msg":"拒绝"}', '上游错误 E42：拒绝'],
    ['{\n  "error_code": 503,\n\n  "error_msg": "故障"\n}', '上游错误 503：故障'],
    ['event: error\ndata: {"message":"失败"}', '失败'],
    ['event:error\r\ndata:无权限', '无权限'],
    ['data: {"error":{"message":"请求失败"}}', '请求失败'],
    ['data: {"code":7,"desc":"上限"}', '上游业务错误 code=7 msg=上限'],
    ['data: {"statusCodeValue":502,"message":"网关"}', '网关（statusCodeValue=502）'],
  ] as const
  for (const [raw, expected] of cases) {
    assert.equal(findErrorFrameInRaw(raw), expected)
    const source = bytewise(raw)
    const screen = await screenZeroOutputStream(source)
    assert.equal(screen.probe.sawError, true)
    assert.equal(screen.decided, true)
    assert.equal(screen.hit, false)
    const forwarded = await new Response(continuable(screen.stream)).text()
    assert.equal(findErrorFrameInRaw(forwarded), expected)
    assert.equal(source.locked, false)
    const events = eventsOf(await new Response(responses(bytewise(raw))).text())
    assert.deepEqual(events.map((e) => e.type), ['response.created', 'response.in_progress', 'response.failed'])
    assert.equal(events.at(-1).response.error.message, expected)
  }
  assert.equal(detectErrorFrame({ code: '0000', error_code: 0 }), undefined)
})

test('截断后的错误阻止续写，错误后的正文、DONE 和成功终态不再下发', async () => {
  const raw = content + length + 'data:{"error_code":"E1"}\n\n' + content + done
  let opens = 0
  const wrapped = wrapContinuationStream(bytewise(raw), {
    requestBody,
    async openNextSegment() { opens++; return null },
  })
  const out = await new Response(wrapped).text()
  assert.equal(opens, 0)
  assert.equal(out.match(/汉🌐/g)?.length, 1)
  assert.equal(findErrorFrameInRaw(out), '上游错误 E1')
  assert.doesNotMatch(out, /\[DONE\]/)
  const events = eventsOf(await new Response(responses(bytewise(raw))).text())
  assert.equal(events.at(-1).type, 'response.failed')
  assert.equal(events.filter((e) => e.type === 'response.output_text.delta').length, 1)
})

test('预读多行 length 在 EOF 命中，取消或同块错误不会触发改道', async () => {
  const tail = 'data:{"choices":[\r\ndata:{"finish_reason":"length"}]}'
  const source = bytewise(role + tail)
  const screen = await screenZeroOutputStream(source)
  assert.equal(source.locked, false)
  assert.equal(screen.hit, true)
  assert.equal(screen.probe.frames, 2)
  assert.equal(await new Response(screen.stream).text(), role + tail)
  const mixed = length + 'data:{"error_code":"E1"}\n\n'
  const error = await screenZeroOutputStream(fromChunks([encoder.encode(mixed)]))
  assert.equal(error.probe.sawError, true)
  assert.equal(error.hit, false)
  await error.stream.cancel()
  const pending = new ReadableStream<Uint8Array>()
  const aborted = await screenZeroOutputStream(pending, { isCancelled: () => true })
  assert.equal(aborted.probe.sawAborted, true)
  assert.equal(aborted.decided, false)
  assert.equal(pending.locked, false)
  await aborted.stream.cancel()
})

test('预读字节预算落在 UTF-8 字符中间或 JSON 尾部时，原块及后续二进制字节完全一致', async () => {
  const first = encoder.encode(role + content)
  const last = Uint8Array.of(0xff, 0x80, 0, 10)
  for (const maxBytes of [0, encoder.encode(role + content.split('🌐')[0]).length + 1, first.length - 1]) {
    const body = fromChunks([first, last])
    const screen = await screenZeroOutputStream(body, { maxBytes })
    assert.equal(screen.decided, false)
    assert.equal(screen.hit, false)
    const reader = screen.stream.getReader()
    assert.equal((await reader.read()).value, first)
    assert.equal((await reader.read()).value, last)
    assert.equal((await reader.read()).done, true)
    assert.equal(body.locked, false)
    reader.releaseLock()
  }
})

test('同一字节块中的帧数预算只统计数据帧，超限后可以无损回放', async () => {
  const text = ': ping\n\n' + role + length + done
  const body = fromChunks([encoder.encode(text)])
  const screen = await screenZeroOutputStream(body, { maxFrames: 1 })
  assert.equal(screen.decided, false)
  assert.equal(screen.probe.frames, 1)
  assert.equal(screen.probe.sawLength, false)
  assert.equal(await new Response(screen.stream).text(), text)
  assert.equal(body.locked, false)
})

test('预读和回放期间发生读错误，先交还前缀再原样抛错并释放锁', async () => {
  for (const prefix of [role, content]) {
    const failure = new Error('upstream read failed')
    const bytes = encoder.encode(prefix)
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes) },
      pull(controller) { controller.error(failure) },
    }, { highWaterMark: 0 })
    const screen = await screenZeroOutputStream(source)
    assert.equal(screen.decided, prefix === content)
    assert.equal(screen.hit, false)
    if (prefix === role) assert.equal(source.locked, false)
    const reader = screen.stream.getReader()
    assert.equal((await reader.read()).value, bytes)
    await assert.rejects(reader.read(), (error) => error === failure)
    assert.equal(source.locked, false)
    reader.releaseLock()
  }
})

test('读异常与取消异常独立，清理失败仍抛最初的读取异常并只释放一次', async (t) => {
  const readError = new Error('read')
  const cancelError = new Error('cancel')
  const reasons: unknown[] = []
  const body = new ReadableStream<Uint8Array>({
    cancel(reason) { reasons.push(reason); throw cancelError },
  })
  // 原生 errored 流的 cancel 会直接拒绝同一个异常。只在 reader I/O 边界注入独立读失败。
  const native = body.getReader()
  t.mock.method(native, 'read', async () => { throw readError })
  t.mock.method(body, 'getReader', () => native)
  const release = t.mock.method(native, 'releaseLock')
  const warning = t.mock.method(console, 'warn', () => undefined)
  const reader = new StreamReader(body)
  await assert.rejects(reader.read(), (error) => error === readError)
  assert.deepEqual(reasons, [readError])
  assert.equal(warning.mock.calls[0]!.arguments[1], cancelError)
  assert.equal(release.mock.callCount(), 1)
  assert.equal(body.locked, false)
})

test('挂起的回放读取在取消时结束，取消失败传给调用者且释放锁', async () => {
  const pending = Promise.withResolvers<void>()
  const failure = new Error('cancel replay')
  const reasons: unknown[] = []
  const source = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(content)) },
    pull() { pending.resolve() },
    cancel(reason) { reasons.push(reason); throw failure },
  }, { highWaterMark: 0 })
  const screen = await screenZeroOutputStream(source)
  const reader = screen.stream.getReader()
  await reader.read()
  const read = reader.read()
  await pending.promise
  await assert.rejects(reader.cancel('stop'), (error) => error === failure)
  assert.equal((await read).done, true)
  assert.deepEqual(reasons, ['stop'])
  assert.equal(source.locked, false)
  reader.releaseLock()
})

for (const [name, wrap] of [['Responses', responses], ['续写', continuable]] as const) {
  test(`${name} 读失败直接传给下游，不合成正常 EOF 或成功事件`, async () => {
    const failure = new Error('connection closed')
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(content)) },
      pull(controller) { controller.error(failure) },
    }, { highWaterMark: 0 })
    await assert.rejects(new Response(wrap(body)).text(), (error) => error === failure)
    assert.equal(body.locked, false)
  })

  test(`${name} 取消挂起的 read 时只取消一次，保留原因并暴露单独的取消失败`, async () => {
    const started = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<void>()
    const failure = new Error('cancel rejected')
    const reasons: unknown[] = []
    const body = new ReadableStream<Uint8Array>({
      pull() { started.resolve() },
      cancel(reason) { reasons.push(reason); return finished.promise },
    }, { highWaterMark: 0 })
    const reader = wrap(body).getReader()
    if (name === 'Responses') {
      await reader.read()
      await reader.read()
    }
    const read = reader.read()
    await started.promise
    const cancellation = reader.cancel('用户停止')
    assert.equal(body.locked, false, '上游异步清理期间不应继续持锁')
    finished.reject(failure)
    await assert.rejects(cancellation, (error) => error === failure)
    assert.equal((await read).done, true)
    assert.deepEqual(reasons, ['用户停止'])
    reader.releaseLock()
  })

  test(`${name} 遇 DONE 即结束，不等待上游断开或继续消费尾部垃圾`, async () => {
    let cancelled = 0
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(content + done + 'data:{"error_code":"late"}\n\n')) },
      cancel() { cancelled++ },
    })
    const raw = await new Response(wrap(body)).text()
    assert.doesNotMatch(raw, /late|response.failed/)
    assert.match(raw, name === 'Responses' ? /response.completed/ : /data: \[DONE\]/)
    assert.equal(cancelled, 1)
    assert.equal(body.locked, false)
  })
}

test('Responses 已有上游错误时取消失败不能覆盖 response.failed', async (t) => {
  const warning = t.mock.method(console, 'warn', () => undefined)
  const cleanup = new Error('cancel after terminal')
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode('data: {"error_code":"busy"}\n\n')) },
    cancel() { throw cleanup },
  })
  const events = eventsOf(await new Response(responses(body)).text())
  assert.equal(events.at(-1).type, 'response.failed')
  assert.equal(events.at(-1).response.error.message, '上游错误 busy')
  assert.equal(warning.mock.calls[0]!.arguments[1], cleanup)
  assert.equal(body.locked, false)
})

test('续写支持预中止和读到半帧时中止，取消不触发 EOF 冲刷', async () => {
  for (const preAborted of [true, false]) {
    const abort = new AbortController()
    const reason = new Error('client left')
    const waiting = Promise.withResolvers<void>()
    const reasons: unknown[] = []
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(encoder.encode(content.trim())) },
      pull() { waiting.resolve() },
      cancel(value) { reasons.push(value) },
    }, { highWaterMark: 0 })
    if (preAborted) abort.abort(reason)
    const stream = continuable(body, abort.signal)
    if (!preAborted) {
      await waiting.promise
      abort.abort(reason)
    }
    assert.equal(await new Response(stream).text(), '')
    assert.deepEqual(reasons, [reason])
    assert.equal(body.locked, false)
  }
})

test('换段时客户端中止立即停止等待，迟到的流会收到原始中止原因', async () => {
  const opening = Promise.withResolvers<AbortSignal>()
  const opened = Promise.withResolvers<ReadableStream<Uint8Array>>()
  const cancelled = Promise.withResolvers<unknown>()
  const abort = new AbortController()
  const body = bytewise(content + length + done)
  const wrapped = wrapContinuationStream(body, {
    requestBody,
    signal: abort.signal,
    openNextSegment(_, signal) {
      opening.resolve(signal)
      return opened.promise
    },
  })
  const output = new Response(wrapped).text()
  const signal = await opening.promise
  abort.abort('stop')
  assert.equal(signal.reason, 'stop')
  assert.equal(await output, content)
  assert.equal(body.locked, false)
  const late = new ReadableStream<Uint8Array>({ cancel(reason) { cancelled.resolve(reason) } })
  opened.resolve(late)
  assert.equal(await cancelled.promise, 'stop')
  assert.equal(late.locked, false)
})

test('换段回调异常会清理已到达的下一段，清理异常不掩盖回调错误', async (t) => {
  const warning = t.mock.method(console, 'warn', () => undefined)
  const primary = new Error('observer failed')
  const secondary = new Error('cancel failed')
  const reasons: unknown[] = []
  const first = bytewise(content + length + done)
  const next = new ReadableStream<Uint8Array>({
    cancel(reason) { reasons.push(reason); throw secondary },
  })
  const wrapped = wrapContinuationStream(first, {
    requestBody,
    openNextSegment: async () => next,
    onSegmentSwitch() { throw primary },
  })
  await assert.rejects(new Response(wrapped).text(), (error) => error === primary)
  assert.deepEqual(reasons, [primary])
  assert.equal(warning.mock.calls[0]!.arguments[1], secondary)
  assert.equal(first.locked, false)
  assert.equal(next.locked, false)
})

test('预读时客户端中止且上游同时报错，判定不可信，回放仍给出原始读错误', async () => {
  const abort = new AbortController()
  const failure = new Error('interrupted')
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      abort.abort()
      controller.error(failure)
    },
  }, { highWaterMark: 0 })
  const screen = await screenZeroOutputStream(body, { isCancelled: () => abort.signal.aborted })
  assert.equal(screen.probe.sawAborted, true)
  assert.equal(screen.decided, false)
  assert.equal(screen.hit, false)
  assert.equal(body.locked, false)
  await assert.rejects(new Response(screen.stream).text(), (error) => error === failure)
})

test('预读、续写和 Responses 串联时可在 EOF 前看到首个 delta，取消传回原始上游一次', async () => {
  const reasons: unknown[] = []
  const source = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(content)) },
    cancel(reason) { reasons.push(reason) },
  })
  const screen = await screenZeroOutputStream(source)
  const continued = continuable(screen.stream)
  const reader = responses(continued).getReader()
  const decoder = new TextDecoder()
  let raw = ''
  while (!raw.includes('event: response.output_text.delta')) {
    const result = await reader.read()
    assert.equal(result.done, false)
    raw += decoder.decode(result.value)
  }
  assert.equal(eventsOf(raw).at(-1).delta, '汉🌐')
  const reason = new Error('client stopped')
  await reader.cancel(reason)
  assert.deepEqual(reasons, [reason])
  for (const body of [source, screen.stream, continued]) assert.equal(body.locked, false)
  reader.releaseLock()
})

test('EOF 残缺 JSON 明确失败，避免误判为正常结束或零输出改道', async () => {
  const raw = 'data: {"choices":['
  const screen = await screenZeroOutputStream(bytewise(raw))
  assert.equal(screen.hit, false)
  assert.equal(screen.probe.sawError, true)
  const events = eventsOf(await new Response(responses(continuable(screen.stream))).text())
  assert.equal(events.at(-1).type, 'response.failed')
  assert.equal(events.at(-1).response.error.message, findErrorFrameInRaw(raw))
  assert.match(events.at(-1).response.error.message, /JSON 无效/)
})

test('Responses 同一块生成多个事件后按背压暂停读取，取消时释放锁', async () => {
  let pulls = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      controller.enqueue(encoder.encode(pulls === 1 ? content : done))
    },
  }, { highWaterMark: 0 })
  const reader = responses(body).getReader()
  await reader.read() // created
  await reader.read() // in_progress
  await reader.read() // output_item.added，队列中还包括 content_part.added 和 delta
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pulls, 1)
  await reader.cancel()
  assert.equal(body.locked, false)
  reader.releaseLock()
})
