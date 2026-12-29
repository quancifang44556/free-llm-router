import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getMergedBilledPromptTokens, mergeSegmentUsage, wrapContinuationStream } from '../src/gateway/continuation.ts'
import { toAnthropicMessage, toAnthropicSse, toAnthropicUsage } from '../src/gateway/messages.ts'
import { toResponsesObject, toResponsesSse, usageOf } from '../src/gateway/responses.ts'
import { streamResponse } from '../src/gateway/server.ts'
import { aggregateSse, createFrameTranslator, createToolCallReader, isEmptyAssistantTurn, mergeUsageObjects } from '../src/gateway/stream.ts'
import { producedVisibleOutput, screenZeroOutputStream } from '../src/gateway/zero-output.ts'
import { createSoloToOpenAiTransform, mergeTraeBillingIntoUsage } from '../src/providers/trae.ts'

const done = 'data: [DONE]\n\n'
const meta = { model: 'm', now: 1000 }

function delta(value: object, finish: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`
}

function usage(value: object): string {
  return `data: ${JSON.stringify({ choices: [], usage: value })}\n\n`
}

function source(raw: string): ReadableStream<Uint8Array> {
  return new Response(raw).body!
}

async function events(stream: ReadableStream<Uint8Array>) {
  const raw = await new Response(stream).text()
  return raw.split('\n').filter((s) => s.startsWith('data: ') && s !== 'data: [DONE]').map((s) => JSON.parse(s.slice(6)))
}

test('Messages 并行工具交错回传时按槽保留参数且块不交叠', async () => {
  const raw = delta({ tool_calls: [
    { index: 0, id: 'a', function: { name: 'lookup', arguments: '{"q":"' } },
    { index: 1, id: 'b', function: { arguments: '{"n":' } },
  ] }) + delta({ tool_calls: [
    { index: 1, function: { name: 'count', arguments: '2' } },
    { index: 0, function: { arguments: '北京' } },
  ] }) + delta({ tool_calls: [
    { index: 0, function: { arguments: '"}' } },
    { index: 1, function: { arguments: '}' } },
  ] }, 'tool_calls') + done
  const out = await events(toAnthropicSse(source(raw), 'm'))
  const blocks: Array<{ id: string; name: string; args: string }> = []
  let active: number | undefined
  for (const e of out) {
    if (e.type === 'content_block_start') {
      assert.equal(active, undefined)
      assert.equal(e.index, blocks.length)
      active = e.index
      blocks.push({ id: e.content_block.id, name: e.content_block.name, args: '' })
    } else if (e.type === 'content_block_delta') {
      assert.equal(e.index, active)
      blocks[e.index]!.args += e.delta.partial_json
    } else if (e.type === 'content_block_stop') {
      assert.equal(e.index, active)
      active = undefined
    }
  }
  assert.equal(active, undefined)
  assert.deepEqual(blocks, [
    { id: 'a', name: 'lookup', args: '{"q":"北京"}' },
    { id: 'b', name: 'count', args: '{"n":2}' },
  ])
  assert.equal(out.at(-2).delta.stop_reason, 'tool_use')
  assert.equal(out.at(-1).type, 'message_stop')
})

test('Messages 工具首片实时送达，穿插的正文不截断后续参数', async () => {
  const first = delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'lookup', arguments: '{"q":' } }] })
  const rest = delta({ content: '继' }) + delta({ content: '续' }) + delta({ reasoning_content: '确认' })
    + delta({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, 'tool_calls') + done
  const input = new TransformStream<Uint8Array, Uint8Array>()
  const writer = input.writable.getWriter()
  const reader = toAnthropicSse(input.readable, 'm').getReader()
  const decoder = new TextDecoder()
  const readEvent = async () => JSON.parse(decoder.decode((await reader.read()).value).split('data: ')[1]!)
  try {
    await writer.write(new TextEncoder().encode(first))
    assert.equal((await readEvent()).type, 'message_start')
    assert.equal((await readEvent()).type, 'content_block_start')
    assert.equal((await readEvent()).delta.partial_json, '{"q":')
    await writer.write(new TextEncoder().encode(rest))
    assert.equal((await readEvent()).delta?.partial_json, '1}')
    assert.equal((await readEvent()).type, 'content_block_stop')
    assert.equal((await readEvent()).content_block.type, 'text')
    assert.equal((await readEvent()).delta.text, '继续')
    assert.equal((await readEvent()).type, 'content_block_stop')
    assert.equal((await readEvent()).content_block.type, 'thinking')
    assert.equal((await readEvent()).delta.thinking, '确认')
  } finally {
    await reader.cancel()
    reader.releaseLock()
    writer.releaseLock()
  }
})

const legacy = delta({ function_call: { name: 'lookup', arguments: '' } })
  + delta({ function_call: { arguments: '{"q":' } })
  + delta({ function_call: { arguments: '"北京"}' } }, 'function_call') + done

test('Messages 将旧式 function_call 分片还原成单个 tool_use', async () => {
  const out = await events(toAnthropicSse(source(legacy), 'm'))
  const starts = out.filter((e) => e.type === 'content_block_start')
  assert.equal(starts.length, 1)
  assert.equal(starts[0].content_block.type, 'tool_use')
  assert.equal(starts[0].content_block.name, 'lookup')
  assert.ok(starts[0].content_block.id)
  const args = out.filter((e) => e.type === 'content_block_delta').map((e) => e.delta.partial_json)
  assert.equal(args.join(''), '{"q":"北京"}')
  assert.equal(out.at(-2).delta.stop_reason, 'tool_use')
})

test('Responses 旧式 function_call 的增量与完成项使用同一工具和参数', async () => {
  const out = await events(toResponsesSse(source(legacy), {}, 'm', 'resp_test'))
  const [call] = out.at(-1).response.output
  assert.equal(call.type, 'function_call')
  assert.equal(call.name, 'lookup')
  assert.ok(call.call_id)
  const parts = out.filter((e) => e.type === 'response.function_call_arguments.delta')
  assert.ok(parts.every((e) => e.item_id === call.id && e.output_index === 0))
  assert.equal(parts.map((e) => e.delta).join(''), '{"q":"北京"}')
  assert.equal(call.arguments, '{"q":"北京"}')
  assert.equal(out.at(-1).type, 'response.completed')
})

test('空 function_call 不拆分正文，新旧字段双写只取 tool_calls', async () => {
  const raw = delta({ content: '前', function_call: {} })
    + delta({ content: '后', function_call: { name: '', arguments: '' } })
    + delta({
      tool_calls: [{ index: 0, id: 'a', function: { name: 'lookup', arguments: '{}' } }],
      function_call: { name: 'lookup', arguments: '{}' },
    }, 'tool_calls') + done
  const messages = await events(toAnthropicSse(source(raw), 'm'))
  const starts = messages.filter((e) => e.type === 'content_block_start')
  assert.deepEqual(starts.map((e) => e.content_block.type), ['text', 'tool_use'])
  assert.equal(starts[1].content_block.id, 'a')
  const responses = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
  const output = responses.at(-1).response.output
  assert.deepEqual(output.map((item: { type: string }) => item.type), ['message', 'function_call'])
  assert.equal(output[0].content[0].text, '前后')
  assert.equal(output[1].arguments, '{}')
})

function segment(text: string, finish: string, prompt: number, output: number): string {
  return delta({ content: text }, finish)
    + usage({ prompt_tokens: prompt, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens: 1 })
    + usage({ completion_tokens: output, completion_tokens_details: { reasoning_tokens: 2 } })
    + usage({ credit: 0.25 }) + done
}

const splitUsage = segment('回答', 'stop', 100, 8)

test('Messages 在积分尾帧后保留分帧用量并单列缓存命中', async () => {
  const out = await events(toAnthropicSse(source(splitUsage), 'm'))
  assert.deepEqual(out.at(-2).usage, { input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 8 })
})

test('Responses 在积分尾帧后保留分帧用量及明细', async () => {
  const out = await events(toResponsesSse(source(splitUsage), {}, 'm', 'resp_test'))
  assert.deepEqual(out.at(-1).response.usage, {
    input_tokens: 100, input_tokens_details: { cached_tokens: 40 },
    output_tokens: 8, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 108,
  })
})

test('续写先合并段内用量再跨段记账，客户端只展示末段输入', async () => {
  const wrapped = wrapContinuationStream(source(segment('前', 'length', 100, 8)), {
    requestBody: {},
    openNextSegment: async () => source(segment('后', 'stop', 160, 5)),
  })
  const billed: unknown[] = []
  const response = await streamResponse(wrapped, {
    onFirstChunk() {},
    onError: (message) => assert.fail(message),
    onFinish: (tokens, credit) => billed.push({ tokens, credit }),
  })
  const raw = await response.text()
  assert.deepEqual(billed, [{ tokens: { input: 260, output: 13 }, credit: 0.5 }])
  assert.deepEqual(aggregateSse(raw, meta).usage, {
    prompt_tokens: 160, prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens: 13, completion_tokens_details: { reasoning_tokens: 4 },
    total_tokens: 173, credit: 0.5,
  })
})

test('Messages 收到 DONE 后取消上游失败也不能在 message_stop 后追加错误', async (t) => {
  const warning = t.mock.method(console, 'warn', () => {})
  const failure = new Error('上游清理失败')
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(delta({ content: '完成' }, 'stop') + done)) },
    cancel() { throw failure },
  })
  const out = await events(toAnthropicSse(body, 'm'))
  assert.deepEqual(out.slice(-2).map((e) => e.type), ['message_delta', 'message_stop'])
  assert.equal(body.locked, false)
  assert.equal(warning.mock.calls[0]!.arguments[1], failure)
})

for (const [terminal, expected] of [
  [done, 'response.completed'],
  ['event: error\ndata: {"message":"故障"}\n\n', 'response.failed'],
] as const) {
  test(`Responses 不等待另一条 tee 分支释放就能结束 ${expected}`, async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode(delta({ content: '正文' }) + terminal)) },
    })
    // tee 的首个 cancel 要等待另一分支也结束。消费方收到终态后才会释放另一分支。
    const [body, sibling] = stream.tee()
    const pending = events(toResponsesSse(body, {}, 'm', 'resp_test'))
    try {
      const out = await Promise.race([pending, new Promise<null>((resolve) => setTimeout(resolve, 0, null))])
      assert.ok(out, '终态不应被上游清理阻塞')
      assert.equal(out.at(-1).type, expected)
      assert.equal(body.locked, false)
    } finally {
      await sibling.cancel()
      await pending
    }
  })
}

test('续写两次截断耗尽总段数后，预告句不得再开第四段', async () => {
  const segments = [delta({ content: '第二段。' }, 'length'), delta({ content: '我来检查。' }, 'stop')]
  let opens = 0
  const wrapped = wrapContinuationStream(source(delta({ content: '第一段。' }, 'length') + done), {
    requestBody: { tools: [{ type: 'function', function: { name: 'check' } }] },
    async openNextSegment() {
      const next = segments[opens++]
      return next === undefined ? null : source(next + done)
    },
  })
  const raw = await new Response(wrapped).text()
  assert.equal(opens, 2)
  assert.equal(aggregateSse(raw, meta).choices[0]!.message.content, '第一段。第二段。我来检查。')
  assert.equal(raw.match(/\[DONE\]/g)?.length, 1)
})

const modernTool = { index: 0, id: 'a', function: { name: 'foo', arguments: '{"a":1}' } }
const modern = { tool_calls: [modernTool] }
const duplicate = { tool_calls: [], function_call: modernTool.function }

async function streamedTools(raw: string) {
  const messages = await events(toAnthropicSse(source(raw), 'm'))
  const responses = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
  return {
    names: messages.filter((e) => e.content_block?.type === 'tool_use').map((e) => e.content_block.name),
    args: messages.filter((e) => e.delta?.type === 'input_json_delta').map((e) => e.delta.partial_json).join(''),
    calls: responses.at(-1).response.output.map((item: { name: string; arguments: string }) => [item.name, item.arguments]),
  }
}

test('两种流式协议均忽略现代工具之后的旧式重复参数', async () => {
  const repeated = delta(modern) + delta(duplicate) + done
  const polluted = delta({ tool_calls: [{ ...modernTool, function: { name: 'foo', arguments: '{"a":1' } }] })
    + delta({ function_call: { arguments: '1' } })
    + delta({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }) + done
  for (const raw of [repeated, polluted]) {
    assert.deepEqual(await streamedTools(raw), { names: ['foo'], args: '{"a":1}', calls: [['foo', '{"a":1}']] })
  }
})

test('非流式聚合对同帧和跨帧双写只保留现代工具', () => {
  for (const raw of [delta({ ...duplicate, ...modern }), delta(modern) + delta(duplicate)]) {
    const message = aggregateSse(raw + done, meta).choices[0]!.message
    assert.deepEqual(message.tool_calls, [{ ...modernTool, type: 'function' }])
    assert.equal(message.function_call, undefined)
  }
})

// 上游保持开启。收到同一字节块尾部的心跳时，检查此前已经实际下发的事件。
async function beforeDone(raw: string) {
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(raw + ': checkpoint\n\n')) },
  })
  const reader = toAnthropicSse(body, 'm').getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (!text.includes(': checkpoint\n\n')) {
      const part = await reader.read()
      assert.equal(part.done, false)
      text += decoder.decode(part.value, { stream: true })
    }
    return await events(source(text))
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

test('Messages 无名工具不阻塞正文、有效工具和思考的实时下发', async () => {
  for (const slot of [{ index: 0 }, { index: 0, id: 'pending', function: { arguments: '{"x":' } }]) {
    const raw = delta({ tool_calls: [slot] }) + delta({ content: '甲' })
      + delta({ tool_calls: [{ ...modernTool, index: 1 }] }) + delta({ reasoning_content: '乙' })
    const out = await beforeDone(raw)
    assert.deepEqual(out.filter((e) => e.type === 'content_block_delta').map((e) => e.delta), [
      { type: 'text_delta', text: '甲' },
      { type: 'input_json_delta', partial_json: '{"a":1}' },
      { type: 'thinking_delta', thinking: '乙' },
    ])
    assert.ok(out.some((e) => e.content_block?.name === 'foo'))
  }
})

test('Messages 无名工具后遇错仍保留已达正文，迟到名称复用原始参数和 ID', async () => {
  const prefix = delta({ tool_calls: [{ index: 0, id: 'early', function: { arguments: '{"a":' } }] })
    + delta({ content: '已到达' })
  const failed = await events(toAnthropicSse(source(prefix + 'event: error\ndata: {"message":"故障"}\n\n'), 'm'))
  assert.deepEqual(failed.filter((e) => e.delta?.text).map((e) => e.delta.text), ['已到达'])
  assert.equal(failed.at(-1).type, 'error')
  const complete = prefix + delta({ tool_calls: [{ index: 0, function: { name: 'foo', arguments: '1}' } }] }) + done
  const out = await events(toAnthropicSse(source(complete), 'm'))
  assert.deepEqual(out.filter((e) => e.content_block).map((e) => e.content_block.type), ['text', 'tool_use'])
  assert.equal(out.find((e) => e.content_block?.type === 'tool_use').content_block.id, 'early')
  assert.equal(out.find((e) => e.delta?.partial_json).delta.partial_json, '{"a":1}')
})

test('空白旧式参数占位不拆分 Responses 正文也不阻塞 Messages', async () => {
  const raw = delta({ content: '甲' }) + delta({ function_call: { arguments: '   ' } }) + delta({ content: '乙' })
  const responses = await events(toResponsesSse(source(raw + done), {}, 'm', 'resp_test'))
  const output = responses.at(-1).response.output
  assert.equal(output.length, 1)
  assert.equal(output[0].content[0].text, '甲乙')
  assert.equal((await beforeDone(raw)).map((e) => e.delta?.text).join(''), '甲乙')
  assert.equal(aggregateSse(raw + done, meta).choices[0]!.message.function_call, undefined)
})

test('空白工具名不能抢占后到名称，字符串内部空白参数原样保留', async () => {
  for (const legacy of [true, false]) {
    const part = (fn: object) => delta(legacy ? { function_call: fn } : { tool_calls: [{ index: 0, function: fn }] })
    const raw = part({ name: '  ', arguments: '{"a":"' }) + part({ arguments: '   ' })
      + part({ name: 'foo', arguments: '"}' }) + done
    assert.deepEqual(await streamedTools(raw), { names: ['foo'], args: '{"a":"   "}', calls: [['foo', '{"a":"   "}']] })
    const msg = aggregateSse(raw, meta).choices[0]!.message
    if (legacy) assert.deepEqual(msg.function_call, { name: 'foo', arguments: '{"a":"   "}' })
    else assert.deepEqual(msg.tool_calls, [{ index: 0, id: '', type: 'function', function: { name: 'foo', arguments: '{"a":"   "}' } }])
  }
})

test('现代工具全为空壳时保留同帧有效的旧式调用', async () => {
  const raw = delta({ tool_calls: [{}, { index: 0, id: ' ', function: { name: '  ', arguments: ' ' } }],
    function_call: modernTool.function }) + done
  assert.deepEqual(await streamedTools(raw), { names: ['foo'], args: '{"a":1}', calls: [['foo', '{"a":1}']] })
  const aggregated = aggregateSse(raw, meta)
  const msg = aggregated.choices[0]!.message
  assert.equal(msg.tool_calls, undefined)
  assert.deepEqual(msg.function_call, modernTool.function)
  const output = toResponsesObject({}, 'm', aggregated, 'resp_test').output as Array<{ type: string }>
  assert.deepEqual(output.map((item) => item.type), ['function_call'])
})

test('回显候选正文在有效旧式调用到达时立即冲刷', () => {
  const translator = createFrameTranslator()
  const translate = (value: object) => translator.translate(delta(value).slice(6).trim())
  translate({ reasoning_content: '0123456789abcdefghij' })
  assert.equal(translate({ content: '012345' }), '')
  const raw = translate({ function_call: modernTool.function })
  assert.equal(JSON.parse(raw.slice(6)).choices[0].delta.content, '012345')
  assert.equal(translator.flush(), '')
})

test('分帧更新数量使旧总量失效，积分帧和显式新总量保持权威值', async () => {
  for (const [input, output] of [['prompt_tokens', 'completion_tokens'], ['input_tokens', 'output_tokens']] as const) {
    const first = { [input]: 100, [output]: 0, total_tokens: 100 }
    const raw = delta({ content: '甲' }) + usage(first) + usage({ [output]: 20 }) + usage({ credit: 0.2 }) + done
    const out = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
    const u = out.at(-1).response.usage
    assert.deepEqual([u.input_tokens, u.output_tokens, u.total_tokens], [100, 20, 120])
    const explicit = mergeUsageObjects(first, { [output]: 20, total_tokens: 128 })
    assert.equal(mergeUsageObjects(explicit, { credit: 0.2 }).total_tokens, 128)
    assert.equal(mergeUsageObjects(explicit, { [input]: 105 }).total_tokens, 125)
  }
})

test('续写末段未报缓存时清除首段输入明细，Messages 不再错扣缓存', async () => {
  const first = {
    prompt_tokens: 100, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 40 },
    input_tokens_details: { cached_tokens: 40 }, cached_tokens: 40, prompt_cache_hit_tokens: 40,
    prompt_cache_miss_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 2, prompt_cache_write_tokens: 2,
  }
  const last = { prompt_tokens: 160, completion_tokens: 5 }
  const merged = mergeSegmentUsage(first, last)
  assert.deepEqual(merged, { prompt_tokens: 160, completion_tokens: 13, total_tokens: 173 })
  assert.equal(getMergedBilledPromptTokens(merged), 260)
  const wrapped = wrapContinuationStream(source(delta({ content: '前' }, 'length') + usage(first) + done), {
    requestBody: {}, openNextSegment: async () => source(delta({ content: '后' }, 'stop') + usage(last) + done),
  })
  const out = await events(toAnthropicSse(wrapped, 'm'))
  assert.deepEqual(out.at(-2).usage, { input_tokens: 160, output_tokens: 13 })
})

test('续写切换计数别名仍取末段输入、累计输出并按全部输入记账', async () => {
  const chat = { prompt_tokens: 100, completion_tokens: 8 }
  const alt = { input_tokens: 100, output_tokens: 8 }
  const lastChat = { prompt_tokens: 160, completion_tokens: 5 }
  const lastAlt = { input_tokens: 160, output_tokens: 5 }
  for (const [first, last] of [[alt, lastAlt], [chat, lastAlt], [alt, lastChat]] as const) {
    const wrapped = wrapContinuationStream(source(delta({ content: '前' }, 'length') + usage(first) + done), {
      requestBody: {}, openNextSegment: async () => source(delta({ content: '后' }, 'stop') + usage(last) + done),
    })
    const billed: unknown[] = []
    const response = await streamResponse(wrapped, {
      onFirstChunk() {}, onError: (message) => assert.fail(message), onFinish: (tokens) => billed.push(tokens),
    })
    const raw = await response.text()
    assert.deepEqual(billed, [{ input: 260, output: 13 }])
    const expected = last === lastAlt ? { input_tokens: 160, output_tokens: 13 } : { prompt_tokens: 160, completion_tokens: 13 }
    assert.deepEqual(aggregateSse(raw, meta).usage, { ...expected, total_tokens: 173 })
    const out = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
    const u = out.at(-1).response.usage
    assert.deepEqual([u.input_tokens, u.output_tokens, u.total_tokens], [160, 13, 173])
  }
})

test('旧式工具先激活时隔离后到的现代分片，流间互不污染', async () => {
  const raw = delta({ function_call: { name: 'bar', arguments: '{"a":' } })
    + delta(modern) + delta({ function_call: { arguments: '2}' } }) + done
  const [old, current] = await Promise.all([streamedTools(raw), streamedTools(delta(modern) + done)])
  assert.deepEqual(old, { names: ['bar'], args: '{"a":2}', calls: [['bar', '{"a":2}']] })
  assert.deepEqual(current, { names: ['foo'], args: '{"a":1}', calls: [['foo', '{"a":1}']] })
  const msg = aggregateSse(raw, meta).choices[0]!.message
  assert.deepEqual(msg.function_call, { name: 'bar', arguments: '{"a":2}' })
  assert.equal(msg.tool_calls, undefined)
})

test('Messages 逐字接收嵌套参数和转义引号时只在外层对象闭合后交付正文', async () => {
  const args = JSON.stringify({ nested: { text: '左"}\\右' }, value: 1 })
  const raw = Array.from(args, (ch, i) => delta({ tool_calls: [{
    index: 0, function: { name: i === 0 ? 'foo' : '', arguments: ch },
  }] }) + (i === 1 ? delta({ content: '稍后' }) : '')).join('')
  const out = await beforeDone(raw)
  assert.equal(out.map((e) => e.delta?.partial_json).join(''), args)
  const stop = out.findIndex((e) => e.type === 'content_block_stop')
  assert.equal(out[stop - 1].delta.partial_json, '}')
  assert.equal(out[stop + 1].content_block.type, 'text')
  assert.equal(out[stop + 2].delta.text, '稍后')
})

test('零输入替换旧缓存快照，跨别名累计输出明细且双写不重复计费', () => {
  const first = {
    prompt_tokens: 100, completion_tokens: 8, prompt_cache_hit_tokens: 40,
    completion_tokens_details: { reasoning_tokens: 2 },
  }
  const last = {
    input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 1 },
  }
  const merged = mergeSegmentUsage(first, last)
  assert.deepEqual(merged, {
    input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 13,
    output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 13,
  })
  const both = mergeSegmentUsage(merged, { input_tokens: 10, prompt_tokens: 10, completion_tokens: 3, output_tokens: 3 })
  assert.equal(getMergedBilledPromptTokens(both), 110)
  assert.equal(both.completion_tokens, 16)
  assert.equal(both.output_tokens, 16)
  assert.equal(both.total_tokens, 26)
})

test('无名候选不能锁定来源，同帧或后续首次有效名称决定调用', async () => {
  const pendingModern = { tool_calls: [{ index: 0, id: 'pending' }] }
  const pendingLegacy = { function_call: { arguments: '{' } }
  const old = { function_call: modernTool.function }
  for (const [raw, isModern] of [
    [delta(pendingLegacy) + delta(modern), true],
    [delta(pendingModern) + delta(old), false],
    [delta({ ...pendingModern, ...old }), false],
    [delta({ ...modern, function_call: { name: 'other', arguments: '{}' } }), true],
  ] as const) {
    assert.deepEqual(await streamedTools(raw + done), { names: ['foo'], args: '{"a":1}', calls: [['foo', '{"a":1}']] })
    const msg = aggregateSse(raw + done, meta).choices[0]!.message
    assert.equal(!!msg.tool_calls, isModern)
    assert.equal(!!msg.function_call, !isModern)
  }
})

test('双来源候选独立保存前置参数与 ID，只回放获选来源', async () => {
  const pending = delta({
    tool_calls: [{ index: 0, id: 'real', function: { arguments: '{"modern":' } }],
    function_call: { arguments: '{"legacy":' },
  })
  for (const useModern of [false, true]) {
    const fn = { name: 'foo', arguments: '1}' }
    const raw = pending + delta(useModern ? { tool_calls: [{ index: 0, function: fn }] } : { function_call: fn }) + done
    const args = useModern ? '{"modern":1}' : '{"legacy":1}'
    assert.deepEqual(await streamedTools(raw), { names: ['foo'], args, calls: [['foo', args]] })
    const msg = aggregateSse(raw, meta).choices[0]!.message
    if (useModern) assert.deepEqual(msg.tool_calls, [{ ...modernTool, type: 'function', id: 'real', function: { name: 'foo', arguments: args } }])
    else assert.deepEqual(msg.function_call, { name: 'foo', arguments: args })
  }
})

test('段内积分别名更新覆盖旧零值，真实记账只读取最新有效积分', async () => {
  const raw = delta({ content: '回答' }, 'stop') + usage({ prompt_tokens: 100, completion_tokens: 20, credit: 0 })
    + usage({ credits: 0.2 }) + done
  const billed: unknown[] = []
  const wrapped = wrapContinuationStream(source(raw), { requestBody: {}, openNextSegment: async () => null })
  const response = await streamResponse(wrapped, {
    onFirstChunk() {}, onError: (message) => assert.fail(message), onFinish: (_, credit) => billed.push(credit),
  })
  await response.text()
  assert.deepEqual(billed, [0.2])
  assert.deepEqual(mergeUsageObjects({ credit: 0 }, { credits: 0.2 }), { credit: 0.2, credits: 0.2 })
  assert.deepEqual(mergeUsageObjects({ credits: 0.2 }, { credit: 0 }), { credit: 0, credits: 0 })
  assert.deepEqual(mergeUsageObjects({ credit: 0.2 }, { credits: null }), { credit: 0.2 })
})

test('跨段积分别名只累计一次，双写按有效单数键优先', async () => {
  const wrapped = wrapContinuationStream(source(delta({ content: '前' }, 'length') + usage({ credit: 0.1 }) + done), {
    requestBody: {},
    openNextSegment: async () => source(delta({ content: '后' }, 'stop') + usage({ credits: 0.2 }) + done),
  })
  const billed: unknown[] = []
  const response = await streamResponse(wrapped, {
    onFirstChunk() {}, onError: (message) => assert.fail(message), onFinish: (_, credit) => billed.push(credit),
  })
  const raw = await response.text()
  assert.deepEqual(billed, [0.1 + 0.2])
  assert.deepEqual(aggregateSse(raw, meta).usage, { credit: 0.1 + 0.2, credits: 0.1 + 0.2 })
  for (const pair of [{ credit: 0.2, credits: 9 }, { credits: 9, credit: 0.2 }]) {
    assert.deepEqual(mergeSegmentUsage({ credits: 0.1 }, pair), { credit: 0.1 + 0.2, credits: 0.1 + 0.2 })
  }
})

function toolPart(args: string, name?: string, index = 0): string {
  return delta({ tool_calls: [{ index, function: { name, arguments: args } }] })
}

test('Messages 工具未完成时先交付排队正文和思考再报错，不能伪造成功', async () => {
  for (const args of ['', '{']) {
    const raw = toolPart(args, 'foo') + delta({ content: '已到达' }) + delta({ reasoning_content: '已思考' })
      + 'event: error\ndata: {"message":"上游中断"}\n\n' + done
    const out = await events(toAnthropicSse(source(raw), 'm'))
    assert.deepEqual(out.filter((e) => e.delta?.text || e.delta?.thinking).map((e) => e.delta.text ?? e.delta.thinking),
      ['已到达', '已思考'])
    assert.deepEqual(out.filter((e) => e.type === 'content_block_stop').map((e) => e.index), [0, 1, 2])
    assert.equal(out.at(-1).type, 'error')
    assert.equal(out.at(-1).error.message, '上游中断')
    assert.equal(out.some((e) => e.type === 'message_delta' || e.type === 'message_stop'), false)
  }
})

test('Messages 数组根和相邻对象在每个切分点都完整透传', async () => {
  for (const args of ['[{"x":1},{"x":2}]', '  [{"x":1},{"x":2}]', '{}{"a":2}', ' {} \n {"a":2}', '{"x":1}   ']) {
    for (let split = 0; split <= args.length; split++) {
      const raw = toolPart(args.slice(0, split), 'foo') + toolPart(args.slice(split)) + done
      const out = await events(toAnthropicSse(source(raw), 'm'))
      assert.equal(out.map((e) => e.delta?.partial_json).join(''), args, JSON.stringify({ args, split }))
      assert.equal(out.at(-1).type, 'message_stop')
    }
  }
})

test('Messages 只在排队内容到达后闭合完整对象，关闭后追加参数显式报错', async () => {
  const first = toolPart('{}', 'foo')
  const waiting = await beforeDone(first)
  assert.equal(waiting.some((e) => e.type === 'content_block_stop'), false)
  const next = first + delta({ content: '立即可见' }) + delta({ reasoning_content: '思考可见' })
  const live = await beforeDone(next)
  assert.equal(live.map((e) => e.delta?.text ?? e.delta?.thinking).join(''), '立即可见思考可见')
  const out = await events(toAnthropicSse(source(next + toolPart('{"a":2}') + done), 'm'))
  assert.equal(out.at(-1).type, 'error')
  assert.match(out.at(-1).error.message, /工具/)
  assert.equal(out.some((e) => e.type === 'message_stop' || e.type === 'message_delta'), false)
})

test('非流式按原槽位归并再剔除无名残片，索引连续且没有空洞', () => {
  const raw = delta({ tool_calls: [{ index: 0 }, { index: 9, id: 'b', function: { name: 'bar', arguments: '{"b":' } }] })
    + toolPart('0', undefined, 2) + toolPart('{}', 'foo', 1) + toolPart('2}', undefined, 9) + done
  const msg = aggregateSse(raw, meta).choices[0]!.message
  assert.deepEqual(msg.tool_calls, [
    { index: 0, id: '', type: 'function', function: { name: 'foo', arguments: '{}' } },
    { index: 1, id: 'b', type: 'function', function: { name: 'bar', arguments: '{"b":2}' } },
  ])
})

test('仅有无名 ID 或参数时聚合判空，不产生不可交付的调用', () => {
  for (const raw of [
    delta({ tool_calls: [{ index: 0, id: 'pending' }] }),
    delta({ function_call: { arguments: '{"x":1}' } }),
    toolPart('{', '   ', 3),
  ]) {
    const choice = aggregateSse(raw + done, meta).choices[0]!
    assert.equal(isEmptyAssistantTurn(choice), true)
    assert.equal(choice.message.tool_calls, undefined)
    assert.equal(choice.message.function_call, undefined)
  }
})

test('同值重报保留权威总量，计数变化后 Chat 补算总量或移除失效值', () => {
  const first = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 128 }
  const readTotal = (next: object) => {
    const raw = usage(first) + usage(next) + usage({ credit: 0.2 }) + done
    return (aggregateSse(raw, meta).usage as Record<string, unknown>).total_tokens
  }
  assert.equal(readTotal({ completion_tokens: 20 }), 128)
  assert.equal(readTotal({ input_tokens: 100, output_tokens: 20 }), 128)
  assert.equal(readTotal({ output_tokens: 25 }), 125)
  assert.equal(readTotal({ prompt_tokens: 0, total_tokens: 30 }), 30)
  assert.equal(mergeUsageObjects({ prompt_tokens: 2, total_tokens: 10 }, { input_tokens: 3 }).total_tokens, undefined)
  assert.equal(mergeUsageObjects({ input_tokens: 10 }, { output_tokens: 0 }).total_tokens, 10)
})

test('段内切换明细别名覆盖旧值并保留互补字段，三协议账目一致', async () => {
  const first = {
    prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 30, audio_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 1, audio_tokens: 3 },
  }
  const next = {
    input_tokens: 110, output_tokens: 8, input_tokens_details: { cached_tokens: 32 },
    output_tokens_details: { reasoning_tokens: 3 },
  }
  const raw = delta({ content: '甲' }) + usage(first) + usage(next) + done
  const out = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
  assert.deepEqual(out.at(-1).response.usage, {
    input_tokens: 110, output_tokens: 8, total_tokens: 118,
    input_tokens_details: { cached_tokens: 32 }, output_tokens_details: { reasoning_tokens: 3 },
  })
  const chat = aggregateSse(raw, meta)
  assert.deepEqual(chat.usage, {
    input_tokens: 110, output_tokens: 8, total_tokens: 118,
    input_tokens_details: { cached_tokens: 32, audio_tokens: 2 },
    output_tokens_details: { reasoning_tokens: 3, audio_tokens: 3 },
  })
  const messages = await events(toAnthropicSse(source(raw), 'm'))
  assert.deepEqual(messages.at(-2).usage, { input_tokens: 78, cache_read_input_tokens: 32, output_tokens: 8 })
  assert.deepEqual(toAnthropicUsage(next), messages.at(-2).usage)
  assert.deepEqual(toAnthropicUsage({ input_tokens: 78, cache_read_input_tokens: 32 }),
    { input_tokens: 78, cache_read_input_tokens: 32, output_tokens: 0 })
})

test('双写输出明细跨段仅相加一次，子字段互补且与键序无关', () => {
  const first = { completion_tokens_details: { reasoning_tokens: 1 } }
  const chat = { completion_tokens_details: { reasoning_tokens: 2 } }
  for (const alt of [
    { output_tokens_details: { audio_tokens: 1 } },
    { output_tokens_details: { audio_tokens: 1, reasoning_tokens: 2 } },
    { output_tokens_details: { audio_tokens: 1, reasoning_tokens: 9 } },
  ]) {
    for (const next of [{ ...chat, ...alt }, { ...alt, ...chat }]) {
      const expected = { completion_tokens_details: { reasoning_tokens: 3, audio_tokens: 1 } }
      assert.deepEqual(mergeSegmentUsage(first, next), expected)
      assert.deepEqual(mergeSegmentUsage(first, mergeUsageObjects(undefined, next)), expected)
    }
  }
})

test('缓存明细与顶层命中数换用时同步最新数值，无效子字段不得清空已知计数', async () => {
  const first = {
    prompt_tokens: 100, completion_tokens: 8, prompt_cache_hit_tokens: 30,
    prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 3 },
  }
  for (const patch of [{ input_tokens_details: { cached_tokens: 32 } }, { prompt_cache_hit_tokens: 32 }]) {
    const raw = delta({ content: '甲' }) + usage(first) + usage(patch)
      + usage({ input_tokens_details: { cached_tokens: ' ' }, output_tokens_details: { reasoning_tokens: null } }) + done
    const messages = await events(toAnthropicSse(source(raw), 'm'))
    assert.deepEqual(messages.at(-2).usage, { input_tokens: 68, cache_read_input_tokens: 32, output_tokens: 8 })
    const responses = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
    const u = responses.at(-1).response.usage
    assert.equal(u.input_tokens_details.cached_tokens, 32)
    assert.equal(u.output_tokens_details.reasoning_tokens, 3)
  }
})

test('Solo 分帧返回无索引工具时三协议分别保留两个 ID 和参数', async () => {
  const calls = [
    { id: 'a', function: { name: 'getWeather', arguments: '{"x":1}' } },
    { id: 'b', function: { name: 'search', arguments: '{"y":2}' } },
  ]
  const solo = calls.map(({ id, function: fn }) =>
    'event: output\ndata: ' + JSON.stringify({ tool_calls: [{ id, function_call: fn }] }) + '\n\n',
  ).join('') + 'event: done\ndata: {"finish_reason":"tool_calls"}\n\n'
  const raw = await new Response(source(solo).pipeThrough(createSoloToOpenAiTransform('m'))).text()
  assert.deepEqual(aggregateSse(raw, meta).choices[0]!.message.tool_calls,
    calls.map((call, index) => ({ index, type: 'function', ...call })))
  const messages = await events(toAnthropicSse(source(raw), 'm'))
  const responses = await events(toResponsesSse(source(raw), {}, 'm', 'resp_test'))
  assert.deepEqual(messages.filter((e) => e.content_block).map((e) => [e.content_block.id, e.content_block.name]),
    [['a', 'getWeather'], ['b', 'search']])
  assert.deepEqual(messages.filter((e) => e.delta?.partial_json).map((e) => [e.index, e.delta.partial_json]),
    [[0, '{"x":1}'], [1, '{"y":2}']])
  const output: Array<{ call_id: string; name: string; arguments: string }> = responses.at(-1).response.output
  assert.deepEqual(output.map((c) => [c.call_id, c.name, c.arguments]),
    [['a', 'getWeather', '{"x":1}'], ['b', 'search', '{"y":2}']])
})

test('显式索引优先，缺索引按 ID 复用，匿名调用按新名称和最近活动槽位分流', async () => {
  const call = (id: string | undefined, name: string | undefined, args: string, index?: number) =>
    delta({ tool_calls: [{ index, id, function: { name, arguments: args } }] })
  const raw = call('a', '甲', '{"x":', 0) + call('b', '乙', '{"y":', -1)
    + call('a', undefined, '1', 1.5) + call(undefined, undefined, '}')
    + call('b', undefined, '2}') + call(undefined, '丙', '{"z":') + call(undefined, undefined, '3}')
    + call(undefined, '丁', '{}') + done
  const expected = [['甲', '{"x":1}'], ['乙', '{"y":2}'], ['丙', '{"z":3}'], ['丁', '{}']]
  assert.deepEqual((await streamedTools(raw)).calls, expected)
  const tools = aggregateSse(raw, meta).choices[0]!.message.tool_calls as Array<typeof modernTool>
  assert.deepEqual(tools.map((t) => [t.function.name, t.function.arguments]), expected)
  assert.deepEqual(tools.map((t) => t.id), ['a', 'b', '', ''])
  const mixed = call('a', '甲', '{}') + call('b', '乙', '{}', 0) + done
  assert.deepEqual((await streamedTools(mixed)).names, ['甲', '乙'])
})

test('旧式 function_call 的前置 ID 贯穿非流式 Chat、Messages 和 Responses', () => {
  const raw = delta({ function_call: { id: 'old', arguments: '{' } })
    + delta({ function_call: { name: 'foo', arguments: '}' } }) + done
  const chat = aggregateSse(raw, meta)
  assert.deepEqual(chat.choices[0]!.message.function_call, { id: 'old', name: 'foo', arguments: '{}' })
  assert.equal((toAnthropicMessage('m', chat).content as Array<{ id: string }>)[0]!.id, 'old')
  assert.equal((toResponsesObject({}, 'm', chat, 'r').output as Array<{ call_id: string }>)[0]!.call_id, 'old')
})

test('积分尾帧不能反转推理计数更新后的截断续写决策', async () => {
  for (const [initial, latest] of [[60, 10], [10, 60]] as const) {
    for (const details of ['completion_tokens_details', 'output_tokens_details']) {
      const first = { prompt_tokens: 110, completion_tokens: 100, [details]: { reasoning_tokens: initial } }
      const raw = delta({ content: '正文' }, 'length') + usage(first)
        + usage({ completion_thinking_tokens: latest }) + usage({ credit: 0.1 }) + done
      const requests: unknown[] = []
      const wrapped = wrapContinuationStream(source(raw), {
        requestBody: { max_tokens: 100 },
        openNextSegment: async (body) => {
          requests.push(body.thinking)
          return source(delta({ content: '续写' }, 'stop') + done)
        },
      })
      const out = await new Response(wrapped).text()
      assert.deepEqual(requests, latest === 60 ? [{ type: 'disabled' }] : [])
      const merged = aggregateSse(out, meta).usage as Record<string, unknown>
      assert.deepEqual(merged[details], { reasoning_tokens: latest })
      assert.equal(merged.completion_thinking_tokens, latest)
    }
  }
})

test('推理计数顶层与明细换用时按帧覆盖、按段只累计一次', () => {
  const top = { completion_thinking_tokens: 10 }
  const nested = { output_tokens_details: { reasoning_tokens: 60, audio_tokens: 2 } }
  const updated = mergeUsageObjects(top, nested)
  assert.equal(updated.completion_thinking_tokens, 60)
  assert.deepEqual(usageOf(top)?.output_tokens_details, { reasoning_tokens: 10 })
  for (const [prev, next] of [[top, nested], [nested, top]] as const) {
    const merged = mergeSegmentUsage(prev, next)
    assert.equal(merged.completion_thinking_tokens, 70)
    assert.deepEqual(merged.output_tokens_details, { reasoning_tokens: 70, audio_tokens: 2 })
  }
})

test('Trae 账单经 Chat 聚合和续写包装后保留同步的 credits，兼容 Magpie', async () => {
  const bill = mergeTraeBillingIntoUsage({ prompt_tokens: 20, completion_tokens: 5 }, { credits: 0.25, cacheRead: 3 })
  const first = delta({ content: '甲' }, 'length') + usage(bill) + done
  assert.deepEqual(aggregateSse(first, meta).usage, bill)
  const wrapped = wrapContinuationStream(source(first), {
    requestBody: {},
    openNextSegment: async () => source(delta({ content: '乙' }, 'stop') + usage({ credit: 0.5 }) + done),
  })
  const out = await new Response(wrapped).text()
  const finalUsage = (await events(source(out))).find((e) => e.usage)?.usage
  assert.equal(finalUsage.credit, 0.75)
  assert.equal(finalUsage.credits, 0.75)
  assert.deepEqual(mergeSegmentUsage({ credit: 0.25 }, { credit: 0.5 }), { credit: 0.75 })
})

test('续写单侧计数变化后删除过期总量，显式零仍参与加法', async () => {
  const input = delta({ content: '甲' }, 'stop') + usage({ prompt_tokens: 2, total_tokens: 10 })
    + usage({ input_tokens: 3 }) + done
  const single = wrapContinuationStream(source(input), { requestBody: {}, openNextSegment: async () => null })
  assert.deepEqual(aggregateSse(await new Response(single).text(), meta).usage, { prompt_tokens: 3, input_tokens: 3 })
  const output = delta({ content: '甲' }, 'length') + usage({ output_tokens: 10, total_tokens: 110 }) + done
  const two = wrapContinuationStream(source(output), {
    requestBody: {},
    openNextSegment: async () => source(delta({ content: '乙' }, 'stop') + usage({ completion_tokens: 6 }) + done),
  })
  assert.deepEqual(aggregateSse(await new Response(two).text(), meta).usage, { completion_tokens: 16 })
  assert.equal(mergeSegmentUsage(undefined, { input_tokens: 3, output_tokens: 0 }).total_tokens, 3)
  assert.equal(mergeSegmentUsage({ input_tokens: 0 }, { completion_tokens: 6 }).total_tokens, 6)
  assert.equal(mergeSegmentUsage({ input_tokens: 2, total_tokens: 10 }, { credit: 1 }).total_tokens, 10)
  const first = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
  const zero = { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 }
  assert.deepEqual(mergeSegmentUsage(first, zero), first)
  assert.equal(usageOf({ input_tokens: 3 })?.total_tokens, undefined)
})

test('切换原生 Anthropic 输入快照时清除旧明细，反向切换不沿用原生缓存', async () => {
  const chat = { prompt_tokens: 100, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 30 } }
  const native = { input_tokens: 70, cache_read_input_tokens: 30, output_tokens: 8 }
  const raw = delta({ content: '甲' }) + usage(chat) + usage(native) + done
  const out = await events(toAnthropicSse(source(raw), 'm'))
  assert.deepEqual(out.at(-2).usage, native)
  // 仅更新计数时沿用原有的含缓存口径，明确上报原生缓存字段才切换。
  assert.deepEqual(toAnthropicUsage(mergeUsageObjects(chat, { input_tokens: 70 })),
    { input_tokens: 40, cache_read_input_tokens: 30, output_tokens: 8 })
  const back = mergeUsageObjects({ ...native, cache_creation_input_tokens: 10 }, { prompt_tokens: 110 })
  assert.deepEqual(toAnthropicUsage(back), { input_tokens: 110, output_tokens: 8 })
  assert.equal(mergeUsageObjects(chat, native).prompt_tokens_details, undefined)
})

test('单独上报缓存不改变已知输入口径，先到的原生缓存也不丢失', () => {
  const cached = { cache_read_input_tokens: 20 }
  const responses = { input_tokens: 100, input_tokens_details: { cached_tokens: 30 } }
  const expected = { input_tokens: 80, output_tokens: 0, ...cached }
  assert.deepEqual(toAnthropicUsage(mergeUsageObjects(responses, cached)), expected)
  assert.deepEqual(toAnthropicUsage(mergeUsageObjects(cached, { input_tokens: 80 })), expected)
  for (const details of [{ audio_tokens: 1 }, { cached_tokens: Infinity }]) {
    assert.deepEqual(toAnthropicUsage(mergeUsageObjects(expected, { input_tokens_details: details })), expected)
  }
})

test('缓存读写别名由最新帧覆盖，缓存写入与命中都只扣一次', () => {
  const reads = ['cache_read_input_tokens', 'prompt_cache_hit_tokens', 'cache_read_tokens']
  const writes = ['cache_creation_input_tokens', 'prompt_cache_write_tokens', 'cache_write_tokens']
  for (const aliases of [writes, reads]) {
    for (const from of aliases) for (const to of aliases) {
      const merged = mergeUsageObjects({ prompt_tokens: 100, [from]: 10 }, { [to]: 20 })
      assert.deepEqual(toAnthropicUsage(merged), {
        input_tokens: 80, output_tokens: 0, [aliases[0]!]: 20,
      })
      assert.equal(merged[from], 20)
    }
  }
  const details = { prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 15 } }
  assert.deepEqual(toAnthropicUsage({ prompt_tokens: 100, ...details }), {
    input_tokens: 75, cache_read_input_tokens: 10, cache_creation_input_tokens: 15, output_tokens: 0,
  })
})

test('非有限用量不覆盖有效值，超大指数经 SSE 聚合和协议转换不产生 null', async () => {
  const first = {
    prompt_tokens: 100, completion_tokens: 8, cache_creation_input_tokens: 10, cache_read_tokens: 20,
    completion_thinking_tokens: 4, credit: 0.1, total_tokens: 108,
  }
  for (const bad of [Infinity, -Infinity, NaN]) {
    const invalid = Object.fromEntries(Object.keys(first).map((key) => [key, bad]))
    assert.deepEqual(mergeUsageObjects(first, invalid), first)
    const extra = { cache_creation: { ephemeral_5m_input_tokens: bad }, extra: { cost: bad } }
    assert.ok(!JSON.stringify(mergeUsageObjects(first, extra)).includes('null'))
    assert.equal(producedVisibleOutput({ choices: [], usage: { completion_tokens: bad } }), false)
    assert.deepEqual(toAnthropicUsage({ prompt_tokens: 100, cache_creation_input_tokens: bad }),
      { input_tokens: 100, output_tokens: 0 })
    assert.deepEqual(usageOf({ ...first, total_tokens: bad, completion_tokens_details: { reasoning_tokens: bad } }),
      usageOf(first))
  }
  const raw = usage(first) + 'data: {"choices":[],"usage":{"cache_creation_input_tokens":1e309}}\n\n' + done
  const messages = await events(toAnthropicSse(source(raw), 'm'))
  assert.deepEqual(messages.at(-2).usage, {
    input_tokens: 70, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 8,
  })
})

test('计数相加溢出时移除总量，跨段累计不写入非有限值', () => {
  const first = { prompt_tokens: 1e308, completion_tokens: 1, total_tokens: 1e308 }
  const next = { completion_tokens: 1e308 }
  for (const u of [mergeUsageObjects(first, next), mergeSegmentUsage(first, next), usageOf({ ...first, ...next, total_tokens: NaN })!]) {
    assert.equal(u.total_tokens, undefined)
    assert.ok(!JSON.stringify(u).includes('null'))
  }
  const big = {
    prompt_tokens: 1e308, completion_tokens: 1e308, credit: 1e308,
    output_tokens_details: { reasoning_tokens: 1e308, audio_tokens: 1e308 },
  }
  const merged = mergeSegmentUsage(big, big)
  assert.ok(!JSON.stringify(merged).includes('null'))
  assert.equal(getMergedBilledPromptTokens(merged), 1e308)
})

type Call = [id: string, name: string, args: string]

async function checkCalls(raw: string, expected: Call[]) {
  const chat = aggregateSse(raw, meta).choices[0]!.message.tool_calls as Array<typeof modernTool>
  assert.deepEqual(chat.map((c) => [c.id, c.function.name, c.function.arguments]), expected)
  assert.deepEqual(chat.map((c) => c.index), expected.map((_, i) => i))
  const messages = await events(toAnthropicSse(source(raw), 'm'))
  const blocks: Call[] = []
  for (const e of messages) {
    if (e.content_block?.type === 'tool_use') blocks.push([e.content_block.id, e.content_block.name, ''])
    if (e.delta?.type === 'input_json_delta') blocks[e.index]![2] += e.delta.partial_json
  }
  assert.deepEqual(blocks, expected)
  assert.equal(messages.at(-1).type, 'message_stop')
  const responses = await events(toResponsesSse(source(raw), {}, 'm', 'r'))
  const calls: Array<{ call_id: string; name: string; arguments: string }> = responses.at(-1).response.output
  assert.deepEqual(calls.map((c) => [c.call_id, c.name, c.arguments]), expected)
}

const toolFrame = (...tool_calls: object[]) => delta({ tool_calls })
const fooStart = { id: 'a', function: { name: 'foo', arguments: '{"x":' } }
const barStart = { id: 'b', function: { name: 'bar', arguments: '{"y":' } }
const pair: Call[] = [['a', 'foo', '{"x":1}'], ['b', 'bar', '{"y":2}']]

test('同一 ID 后补显式索引仍复用原槽位，后续仅有索引也不断参', async () => {
  for (const index of [0, 7]) for (const name of [undefined, 'foo']) {
    const second = { id: 'a', index, function: { name, arguments: '1' } }
    const raw = toolFrame(fooStart) + toolFrame(second) + toolPart('}', undefined, index)
    await checkCalls(raw + done, [pair[0]!])
    await checkCalls(toolFrame(fooStart) + toolFrame({ id: 'a', index, function: { name, arguments: '1}' } }) + done, [pair[0]!])
  }
})

test('已知 ID 优先且不能抢占其他工具的索引，后补 ID 与多索引均保持绑定', () => {
  const read = createToolCallReader()
  const slots = (...tool_calls: object[]) => read({ tool_calls })?.map((t) => t.index)
  assert.deepEqual(slots({ ...fooStart, index: 8 }, barStart), [0, 1])
  assert.deepEqual(slots({ id: 'b', index: 8, function: { arguments: '2' } }), [1])
  assert.deepEqual(slots({ index: 8, function: { arguments: '1}' } }), [0])
  assert.deepEqual(slots({ id: 'b', index: 4 }, { id: 'b', index: 5 }), [1, 1])
  assert.deepEqual(slots({ index: 4, function: { arguments: '}' } }, { index: 5, function: { arguments: ' ' } }), [1, 1])
  assert.deepEqual(slots({ index: 0, function: { name: 'baz' } }, { index: 0, id: 'c' }, { id: 'c' }), [2, 2, 2])
})

test('Solo 无索引并行工具的匿名续片按原数组位置拼接', async () => {
  const frame = (...tool_calls: object[]) => 'event: output\ndata: ' + JSON.stringify({ tool_calls }) + '\n\n'
  const first = frame({ id: 'a', function_call: fooStart.function }, { id: 'b', function_call: barStart.function })
  const second = frame({ function_call: { arguments: '1}' } }, { function_call: { arguments: '2}' } })
  const solo = first + second + 'event: done\ndata: {"finish_reason":"tool_calls"}\n\n'
  const raw = await new Response(source(solo).pipeThrough(createSoloToOpenAiTransform('m'))).text()
  await checkCalls(raw, pair)
})

test('无索引并行分片按位置续接，显式索引不改位置，单个匿名分片跟随活动槽', async () => {
  for (const reverse of [false, true]) for (const mask of [0, 1, 2, 3]) {
    const parts = ['a', 'b'].map((id, i) => ({
      id: mask & (1 << i) ? id : undefined, function: { arguments: String(i + 1) },
    }))
    const order = reverse ? [barStart, fooStart] : [fooStart, barStart]
    const raw = toolFrame(fooStart, barStart)
      + toolFrame(...order.map(({ id }) => ({ id, function: { arguments: '' } })))
      + toolFrame({ id: order[1]!.id, index: 7 }, { id: order[0]!.id, index: 4 })
      + toolFrame(...(reverse ? parts.reverse() : parts))
      + toolFrame({ function: { arguments: '}' } }, { function: { arguments: '}' } }) + done
    await checkCalls(raw, pair)
  }
  const single = toolFrame(fooStart, barStart) + toolFrame({ index: 7, id: 'a' }) + toolFrame({ function: { arguments: '1}' } })
    + toolFrame({ id: 'b', function: { arguments: '2}' } }) + done
  await checkCalls(single, pair)
  const mixed = toolFrame(fooStart, barStart) + toolFrame({ index: 7, id: 'a' }, { function: { arguments: '2}' } })
    + toolFrame({ id: 'a', function: { arguments: '1}' } }) + done
  await checkCalls(mixed, pair)
})

test('无索引纯名称补齐唯一候选，保留前置 ID 和参数且不猜测多个候选', async () => {
  const pending = { id: 'a', function: { arguments: '{"x":' } }
  const name = { function: { name: 'foo', arguments: '1}' } }
  await checkCalls(toolFrame(pending) + toolFrame(name) + done, [pair[0]!])
  await checkCalls(toolFrame(pending, barStart) + toolFrame(name) + toolFrame({ id: 'b', function: { arguments: '2}' } }) + done,
    [pair[1]!, pair[0]!])
  await checkCalls(toolFrame(pending, barStart) + toolFrame(name, { function: { arguments: '2}' } }) + done,
    [pair[1]!, pair[0]!])
  const read = createToolCallReader()
  assert.equal(read({ tool_calls: [pending, { id: 'b' }] }), undefined)
  const [unrelated] = read({ tool_calls: [name] })!
  assert.equal(unrelated!.id, undefined)
  assert.equal(unrelated!.args, '1}')
  assert.equal(unrelated!.index, 2)
})

test('三工具混排矩阵按实际位置接续，后补索引与匿名参数互不干扰', async () => {
  const starts = [fooStart, barStart, { id: 'c', function: { name: 'baz', arguments: '{"z":' } }]
  for (const indexed of [0, 1, 2]) for (const mask of [0, 1, 2, 3, 4, 5, 6, 7]) {
    const first = starts.map((call, i) => i === indexed ? { ...call, index: i } : call)
    const bindings = starts.map(({ id }, index) => ({ id, index })).reverse()
    const parts = starts.map(({ id }, i) => ({
      index: i === indexed ? i : undefined, id: mask & (1 << i) ? id : undefined,
      function: { arguments: String(i + 1) },
    }))
    const ends = starts.map((_, index) => ({ index, function: { arguments: '}' } }))
    const raw = toolFrame(...first) + toolFrame(...bindings) + toolFrame(...parts) + toolFrame(...ends) + done
    await checkCalls(raw, [...pair, ['c', 'baz', '{"z":3}']])
  }
})

test('首段只有总量时后段按已知计数重算或删除，积分和新权威总量不受影响', async () => {
  const first = { total_tokens: 110 }
  const last = { input_tokens: 120, output_tokens: 6 }
  const wrapped = wrapContinuationStream(source(delta({ content: '甲' }, 'length') + usage(first) + done), {
    requestBody: {},
    openNextSegment: async () => source(delta({ content: '乙' }, 'stop') + usage(last) + done),
  })
  assert.deepEqual(aggregateSse(await new Response(wrapped).text(), meta).usage, { ...last, total_tokens: 126 })
  for (const input of ['input_tokens', 'prompt_tokens']) for (const output of ['output_tokens', 'completion_tokens']) {
    for (const next of [{ [input]: 120 }, { [output]: 6 }, { [input]: 0 }, { [output]: 0 }]) {
      assert.deepEqual(mergeSegmentUsage(first, next), next)
      assert.equal(mergeSegmentUsage(first, { ...next, total_tokens: 129 }).total_tokens, 129)
    }
    const counts = { [input]: 120, [output]: 6 }
    assert.equal(mergeSegmentUsage(first, { ...counts, total_tokens: Infinity }).total_tokens, 126)
    assert.equal(mergeSegmentUsage(first, { ...counts, total_tokens: 129 }).total_tokens, 129)
    assert.equal(mergeSegmentUsage(first, { [input]: 1e308, [output]: 1e308 }).total_tokens, undefined)
  }
  assert.equal(mergeSegmentUsage(first, { credit: 0.2 }).total_tokens, 110)
  assert.equal(mergeSegmentUsage(first, { input_tokens: NaN, output_tokens: Infinity }).total_tokens, 110)
})

test('Responses 明细先到、计数先到或同值重报均保留缓存和音频明细', async () => {
  const counts = { input_tokens: 100, output_tokens: 8 }
  const details = { input_tokens_details: { cached_tokens: 30, audio_tokens: 2 } }
  for (const frames of [[details, counts], [counts, details], [{ ...details, ...counts }, counts],
    [details, { credit: 0.1 }, { input_tokens: 100 }, { output_tokens: 8 }, counts]]) {
    const raw = delta({ content: '答' }) + frames.map(usage).join('') + done
    const merged = aggregateSse(raw, meta).usage as Record<string, unknown>
    assert.deepEqual(merged.input_tokens_details, details.input_tokens_details)
    const messages = await events(toAnthropicSse(source(raw), 'm'))
    assert.deepEqual(messages.at(-2).usage, { input_tokens: 70, output_tokens: 8, cache_read_input_tokens: 30 })
    const responses = await events(toResponsesSse(source(raw), {}, 'm', 'r'))
    assert.equal(responses.at(-1).response.usage.input_tokens_details.cached_tokens, 30)
  }
})

test('原生 Anthropic 补报嵌套缓存只更新原生字段，保留未命中输入和互补明细', async () => {
  const native = { input_tokens: 70, cache_read_input_tokens: 30, cache_creation_input_tokens: 10, output_tokens: 8 }
  const aliases = [
    ['cached_tokens', 'cache_read_input_tokens', 30], ['cache_read_tokens', 'cache_read_input_tokens', 30],
    ['cache_write_tokens', 'cache_creation_input_tokens', 10], ['cache_creation_tokens', 'cache_creation_input_tokens', 10],
  ] as const
  for (const details of ['input_tokens_details', 'prompt_tokens_details']) {
    for (const [field, top, initial] of aliases) for (const count of [initial, 0, initial + 2]) {
      const patch = { [details]: { [field]: count } }
      const expected = { ...native, [top]: count }
      const merged = mergeUsageObjects(native, patch)
      assert.deepEqual(merged, expected)
      assert.deepEqual(toAnthropicUsage(merged), expected)
      const raw = delta({ content: '答' }) + usage(native) + usage(patch) + usage({ credit: 0.2 }) + done
      const messages = await events(toAnthropicSse(source(raw), 'm'))
      assert.deepEqual(messages.at(-2).usage, expected)
    }
  }
  const mixed = mergeUsageObjects(native, { input_tokens_details: { audio_tokens: 2, cached_tokens: 25 } })
  const updated = mergeUsageObjects(mixed, { input_tokens_details: { cache_write_tokens: 8 } })
  assert.deepEqual(updated.input_tokens_details, { audio_tokens: 2 })
  assert.deepEqual(toAnthropicUsage(updated), { ...native, cache_read_input_tokens: 25, cache_creation_input_tokens: 8 })
})

test('输入口径只随明确快照双向切换，裸计数与缓存补报保留原口径', () => {
  const native = { input_tokens: 70, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 }
  for (const gross of [
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 20 } },
    { input_tokens: 100, input_tokens_details: { cached_tokens: 20 } },
    { prompt_tokens: 100, prompt_cache_hit_tokens: 20 },
  ]) {
    const switched = mergeUsageObjects(native, gross)
    assert.equal(switched.cache_read_input_tokens, undefined)
    assert.equal(switched.cache_creation_input_tokens, undefined)
    const repeated = mergeUsageObjects(switched, { input_tokens: 110 })
    assert.deepEqual(toAnthropicUsage(repeated), { input_tokens: 90, cache_read_input_tokens: 20, output_tokens: 0 })
    assert.deepEqual(toAnthropicUsage(mergeUsageObjects(repeated, native)), { ...native, output_tokens: 0 })
  }
  const writeOnly = { input_tokens: 70, cache_creation_input_tokens: 10 }
  const supplemented = mergeUsageObjects(writeOnly, { input_tokens_details: { cache_read_tokens: 30 } })
  assert.deepEqual(supplemented, native)
  assert.deepEqual(toAnthropicUsage(mergeUsageObjects(supplemented, { input_tokens: 75 })),
    { ...native, input_tokens: 75, output_tokens: 0 })
  for (const key of ['prompt_tokens_details', 'input_tokens_details']) {
    const audio = { [key]: { audio_tokens: 2 } }
    assert.deepEqual(mergeUsageObjects(audio, { input_tokens: 70 }), { ...audio, input_tokens: 70 })
    assert.deepEqual(mergeUsageObjects(audio, native), native)
    assert.deepEqual(mergeSegmentUsage(writeOnly, { [key]: { cached_tokens: 30 } }), native)
  }
})

test('零输出预读按首个有限输出计数判定，超大指数不遮蔽备用计数且回放字节不变', async () => {
  for (const [data, hit] of [
    ['{"completion_tokens":1e309,"output_tokens":5}', false],
    ['{"completion_tokens":-1e309,"output_tokens":5}', false],
    ['{"output_tokens":5}', false],
    ['{"completion_tokens":1e309}', true],
    ['{"completion_tokens":0,"output_tokens":5}', true],
    ['{"completion_tokens":5,"output_tokens":0}', false],
    ['{"completion_tokens":1e309,"output_tokens":1e309}', true],
  ] as const) {
    const finish = delta({}, 'length')
    const tail = 'data: {"choices":[],"usage":' + data + '}\n\n' + done
    for (const chunks of [[finish + tail], [finish, tail]]) {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk))
          c.close()
        },
      })
      const screen = await screenZeroOutputStream(stream)
      assert.equal(await new Response(screen.stream).text(), finish + tail)
      assert.equal(screen.decided, true)
      assert.equal(screen.hit, hit, data)
      assert.equal(screen.probe.sawOutput, !hit)
    }
  }
})

const fragment = (args: string, id?: string, index?: number) => ({ id, index, function: { arguments: args } })

test('96 组单路 ID 或匿名补片均不改写并行位置', async () => {
  // 两种开场顺序 × 三种单路补片 × 中间及收尾各四种 ID 组合。
  for (const order of [[fooStart, barStart], [barStart, fooStart]]) {
    for (const single of ['b', 'a', undefined]) {
      const target = single ?? order[1]!.id
      const expected: Call[] = order.map(({ id, function: fn }) => [
        id, fn.name, fn.arguments + (target === id ? '2' : '') + (id === 'a' ? '14}' : '35}'),
      ])
      const parallel = (mask: number, a: string, b: string) => toolFrame(...order.map(({ id }, i) =>
        fragment(id === 'a' ? a : b, mask & (1 << i) ? id : undefined)))
      for (const middle of [2, 0, 1, 3]) for (const end of [3, 0, 1, 2]) {
        const raw = toolFrame(...order) + toolFrame(fragment('2', single))
          + parallel(middle, '1', '3') + parallel(end, '4}', '5}') + done
        await checkCalls(raw, expected)
      }
    }
  }
})

test('显式索引并行首帧登记原位置，后续索引重排不覆盖匿名回退', async () => {
  const first = toolFrame({ ...fooStart, index: 0 }, { ...barStart, index: 1 })
  const last = toolFrame(fragment('4}', undefined, 0), fragment('5}', undefined, 1))
  const reversed = toolFrame({ index: 1, id: 'b' }, { index: 0, id: 'a' })
  for (const middle of ['', reversed]) {
    await checkCalls(first + middle + toolFrame(fragment('1'), fragment('2')) + last + done,
      [['a', 'foo', '{"x":14}'], ['b', 'bar', '{"y":25}']])
  }
  const sparse = toolFrame({}, { ...fooStart, index: 0 }, {}, { ...barStart, index: 1 })
    + toolFrame({}, fragment('1}'), {}, fragment('2}'))
  await checkCalls(sparse + done, pair)
})

test('空壳不计入并行项，单个匿名续片始终跟随活动槽', async () => {
  const first = toolFrame({ ...fooStart, index: 7 })
  for (const empty of [{}, { index: 3 }, { function: {} }, { id: ' ', function: { name: '  ', arguments: '' } },
    fragment('  ', undefined, 3),
    { function: { arguments: 0 } }]) {
    for (const parts of [[fragment('1}'), empty], [empty, fragment('1}')]]) {
      await checkCalls(first + toolFrame(...parts) + done, [pair[0]!])
    }
  }
  const raw = toolFrame(fooStart, barStart) + toolFrame({}, fragment('2', 'b'), {})
    + toolFrame(fragment('1}'), fragment('}')) + done
  await checkCalls(raw, pair)
  const text = { ...fooStart, function: { name: 'foo', arguments: '{"x":"' } }
  await checkCalls(toolFrame(text) + toolFrame({}, fragment('  ')) + toolFrame(fragment('"}')) + done,
    [['a', 'foo', '{"x":"  "}']])
  await checkCalls(toolFrame(text, barStart) + toolFrame(fragment('  '), fragment('2}'))
    + toolFrame(fragment('"}', 'a')) + done, [['a', 'foo', '{"x":"  "}'], pair[1]!])
})

test('同帧先匹配明确身份再补齐迟到名称，两种遍历顺序均保留前置参数和原输出顺序', async () => {
  const a = fragment('{"x":1}', 'a')
  const b = fragment('{"y":2}', 'b')
  const foo = { function: { name: 'foo' } }
  const bar = { id: 'b', function: { name: 'bar' } }
  for (const pending of [toolFrame(a, b), toolFrame(b, a), toolFrame(a) + toolFrame(b)]) {
    await checkCalls(pending + toolFrame(foo, bar) + done, pair)
    await checkCalls(pending + toolFrame(bar, foo) + done, [pair[1]!, pair[0]!])
  }
  const indexed = toolFrame({ ...a, index: 0 }, { ...b, index: 1 })
  await checkCalls(indexed + toolFrame(foo, { index: 1, function: bar.function }) + done, pair)
  await checkCalls(toolFrame(a, b) + toolFrame(foo, { function: bar.function }) + done, pair)
})

test('两阶段匹配不改变同槽参数拼接次序和帧末活动槽', async () => {
  const raw = toolFrame(fooStart, barStart) + toolFrame(fragment('1'), fragment('4', 'a'))
    + toolFrame(fragment('}')) + toolFrame(fragment('2}', 'b')) + done
  await checkCalls(raw, [['a', 'foo', '{"x":14}'], pair[1]!])
  const mixed = toolFrame(fooStart, barStart) + toolFrame(fragment('1}'), fragment('2', 'b'))
    + toolFrame(fragment('}')) + done
  await checkCalls(mixed, pair)
})

const neutralDetails = [{ audio_tokens: 2 }, {}, { cached_tokens: Infinity }, { cache_write_tokens: NaN }]

test('空明细和音频明细不阻止切换原生输入，旧缓存不会重复扣减', async () => {
  const chat = { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 30 } }
  for (const key of ['input_tokens_details', 'prompt_tokens_details']) {
    for (const field of ['cache_read_input_tokens', 'cache_creation_input_tokens']) {
      for (const details of neutralDetails) {
        const native = { input_tokens: 70, [field]: 30, [key]: details }
        const expected = { input_tokens: 70, output_tokens: 0, [field]: 30 }
        const merged = mergeUsageObjects(chat, native)
        assert.deepEqual(toAnthropicUsage(merged), expected)
        if ('audio_tokens' in details) assert.deepEqual(merged[key], details)
        const raw = delta({ content: '答' }) + usage(chat) + usage(native) + done
        assert.deepEqual((await events(toAnthropicSse(source(raw), 'm'))).at(-2).usage, expected)
      }
    }
  }
})

test('原生输入重报空明细、音频或无效缓存时保留已有读写计数', () => {
  for (const cache of [{ cache_read_input_tokens: 30 }, { cache_creation_input_tokens: 10 },
    { cache_read_input_tokens: 30, cache_creation_input_tokens: 10 }]) {
    for (const key of ['input_tokens_details', 'prompt_tokens_details']) for (const details of neutralDetails) {
      const current = { input_tokens: 70, ...cache }
      const next = { input_tokens: 70, [key]: details }
      assert.deepEqual(toAnthropicUsage(mergeUsageObjects(current, next)), { ...current, output_tokens: 0 })
      const early = mergeUsageObjects({ ...cache, [key]: details }, { input_tokens: 70, cache_creation_input_tokens: 5 })
      assert.deepEqual(toAnthropicUsage(early), { ...current, cache_creation_input_tokens: 5, output_tokens: 0 })
    }
  }
  for (const field of ['cached_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_creation_tokens']) {
    const gross = { input_tokens: 100, input_tokens_details: { [field]: 0, audio_tokens: 2 } }
    assert.deepEqual(mergeUsageObjects({ input_tokens: 70, cache_read_input_tokens: 30 }, gross), gross)
  }
  // 原生顶层字段在明细中重复出现，也不能把未命中输入改判为含缓存输入。
  const native = { input_tokens: 70, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 }
  for (const details of [{ cache_read_input_tokens: 30 }, { cache_creation_input_tokens: 10 }]) {
    assert.deepEqual(toAnthropicUsage({ ...native, input_tokens_details: details }), { ...native, output_tokens: 0 })
  }
})

test('Chat 顶层缓存先到、后到和同帧到达等价，裸计数同步保留含缓存口径', async () => {
  for (const cache of [{ prompt_cache_hit_tokens: 30 }, { prompt_cache_write_tokens: 10 },
    { prompt_cache_hit_tokens: 30, prompt_cache_write_tokens: 10 }]) {
    const read = cache.prompt_cache_hit_tokens ?? 0
    const write = cache.prompt_cache_write_tokens ?? 0
    for (const input_tokens of [100, 120]) {
      const counts = { input_tokens }
      const expected = {
        input_tokens: input_tokens - read - write, output_tokens: 0,
        ...(read ? { cache_read_input_tokens: read } : {}),
        ...(write ? { cache_creation_input_tokens: write } : {}),
      }
      for (const frames of [[cache, counts], [counts, cache], [{ ...cache, ...counts }]]) {
        const raw = delta({ content: '答' }) + usage({ prompt_tokens: 100 }) + frames.map(usage).join('') + done
        const merged = aggregateSse(raw, meta).usage
        assert.deepEqual(toAnthropicUsage(merged), expected)
        assert.deepEqual(merged, { prompt_tokens: input_tokens, input_tokens, ...cache })
        assert.deepEqual((await events(toAnthropicSse(source(raw), 'm'))).at(-2).usage, expected)
      }
    }
  }
  const responses = { input_tokens: 100, input_tokens_details: { cached_tokens: 30, audio_tokens: 2 } }
  assert.deepEqual(mergeUsageObjects(responses, { input_tokens: 110 }), { ...responses, input_tokens: 110 })
  assert.deepEqual(mergeUsageObjects({ input_tokens: 100 }, { input_tokens: 110 }), { input_tokens: 110 })
})

test('16 组同 ID 双片只更新活动槽，不改写下一帧并行位置', async () => {
  const first = toolFrame(fooStart, barStart) + toolFrame(fragment('2', 'b'), fragment('3', 'b'))
  const follow = (mask: number, x: string, y: string) =>
    toolFrame(fragment(x, mask & 1 ? 'a' : undefined), fragment(y, mask & 2 ? 'b' : undefined))
  for (const mid of [2, 0, 1, 3]) for (const end of [3, 0, 1, 2]) {
    await checkCalls(first + follow(mid, '1', '4') + follow(end, '4}', '5}') + done,
      [['a', 'foo', '{"x":14}'], ['b', 'bar', '{"y":2345}']])
  }
})

test('单工具同帧混合索引、ID 和匿名参数时两种顺序都逐片拼接', async () => {
  const first = toolFrame({ ...fooStart, index: 0 })
  const last = toolFrame(fragment('}', undefined, 0))
  for (const identity of [{ index: 0 }, { id: 'a' }, { index: 0, id: 'a' }, {}]) {
    const known = { ...fragment('1'), ...identity }
    const other = fragment('4')
    await checkCalls(first + toolFrame(known, other) + last + done, [['a', 'foo', '{"x":14}']])
    await checkCalls(first + toolFrame(other, known) + last + done, [['a', 'foo', '{"x":41}']])
  }
  const previous = toolFrame(fooStart) + toolFrame(barStart)
  await checkCalls(previous + toolFrame(fragment('1'), fragment('}', 'a')) + toolFrame(fragment('2}', 'b')) + done, pair)
})

test('同帧保留 JSON 字符串内及参数首尾空白，孤立空白不创建候选', async () => {
  const start = { ...fooStart, index: 0, function: { name: 'foo', arguments: '{"x":"' } }
  const words = [fragment('hello', undefined, 0), fragment('  '), fragment('world"}', undefined, 0)]
  const expected: Call[] = [['a', 'foo', '{"x":"hello  world"}']]
  await checkCalls(toolFrame(start, ...words) + done, expected)
  await checkCalls(toolFrame(start) + toolFrame(...words) + done, expected)
  await checkCalls(toolFrame(start) + toolFrame(words[0]!, fragment(' '), fragment(' ')) + toolFrame(words[2]!) + done, expected)
  const first = toolFrame({ ...fooStart, index: 7 })
  for (const space of [fragment('  '), fragment('  ', undefined, 7)]) {
    await checkCalls(first + toolFrame(space, fragment('1}')) + done, [['a', 'foo', '{"x":  1}']])
    await checkCalls(first + toolFrame(fragment('1}'), space) + done, [['a', 'foo', '{"x":1}  ']])
  }
  await checkCalls(toolFrame(fragment('  ', undefined, 3)) + toolFrame({ ...fooStart, index: 3 })
    + toolFrame(fragment('1}')) + done, [['a', 'foo', '  {"x":1}']])
  await checkCalls(toolFrame(fragment('  ')) + toolFrame(fooStart) + toolFrame(fragment('1}')) + done, [pair[0]!])
})

test('同帧后补已知 ID 与索引先关联，声明先后及续片键名不影响参数', async () => {
  for (const index of [0, 7]) for (const reverse of [false, true]) {
    const parts = [fragment('1', undefined, index), { index, id: 'a' }]
    const raw = toolFrame(fooStart) + toolFrame(...(reverse ? parts.reverse() : parts))
    for (const tail of [fragment('4}', 'a'), fragment('4}', undefined, index)]) {
      await checkCalls(raw + toolFrame(tail) + done, [['a', 'foo', '{"x":14}']])
    }
  }
  const prior = toolFrame(fooStart, { ...barStart, index: 7 })
  for (const parts of [[fragment('2}', undefined, 7), { id: 'a', index: 7 }],
    [{ id: 'a', index: 7 }, fragment('2}', undefined, 7)]]) {
    await checkCalls(prior + toolFrame(...parts) + toolFrame(fragment('1}', 'a')) + done, pair)
  }
})

test('同帧唯一无名候选与纯名称双向匹配，首个增量即携带正确 ID', async () => {
  const name = { function: { name: 'foo' } }
  for (const index of [7, undefined]) for (const reverse of [false, true]) {
    const parts = [fragment('{"x":1}', 'a', index), name]
    if (reverse) parts.reverse()
    await checkCalls(toolFrame(...parts) + done, [pair[0]!])
    const calls = createToolCallReader()({ tool_calls: parts })!
    assert.ok(calls.every((part) => part.id === 'a' && part.name === 'foo' && part.index === 0))
  }
  const read = createToolCallReader()
  const unrelated = read({ tool_calls: [{ id: 'a' }, { id: 'b' }, name] })!
  assert.equal(unrelated[0]!.id, undefined)
  assert.deepEqual(read({ tool_calls: [name, { function: { name: 'bar' } }] })!.map((t) => t.id), ['a', 'b'])
})

test('仅 ID、仅索引和双键分片的六种排列均归入同一工具', async () => {
  const keys = [{ id: 'a' }, { index: 7 }, { id: 'a', index: 7 }]
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  for (const prefix of ['', toolFrame(fragment('{"x":', undefined, 7)), toolFrame(fragment('{"x":', 'a'))]) {
    for (const order of orders) {
      const args = prefix ? ['1', '4', '}'] : ['{"x":', '1', '4}']
      const parts = order.map((k, i) => ({ ...keys[k], function: { arguments: args[i] } }))
      const raw = prefix + toolFrame(...parts) + toolFrame({ id: 'a', function: { name: 'foo' } }) + done
      await checkCalls(raw, [['a', 'foo', '{"x":14}']])
    }
  }
})

test('陌生索引的空白不抢匿名续片，绑定后仅按原索引回放一次', async () => {
  const first = toolFrame({ ...fooStart, index: 7 })
  const space = fragment('  ', undefined, 3)
  for (const parts of [[fragment('1'), space], [space, fragment('1')]]) {
    const raw = first + toolFrame(...parts) + toolFrame(fragment('4}', undefined, 7))
    const foo: Call = ['a', 'foo', '{"x":14}']
    await checkCalls(raw + done, [foo])
    const more = toolFrame(fragment('\t', undefined, 3), fragment('\n', undefined, 5))
      + toolFrame({ ...barStart, index: 3 }) + toolFrame(fragment('2}', undefined, 3))
    // Chat 按显式索引排序，两种流式协议按首次开块顺序交付。
    const bar: Call = ['b', 'bar', '  \t{"y":2}']
    const chat = aggregateSse(raw + more + done, meta).choices[0]!.message.tool_calls as Array<typeof modernTool>
    assert.deepEqual(chat.map((t) => [t.id, t.function.name, t.function.arguments]), [bar, foo])
    assert.deepEqual(await streamedTools(raw + more + done), {
      names: ['foo', 'bar'], args: foo[2] + bar[2], calls: [foo.slice(1), bar.slice(1)],
    })
  }
  const read = createToolCallReader()
  assert.equal(read({ tool_calls: [space] }), undefined)
  assert.equal(read({ tool_calls: [fooStart] })![0]!.index, 0)
  assert.equal(read({ tool_calls: [fragment('1}', 'a', 3)] })![0]!.args, '  1}')
})

test('同帧绑定陌生索引时空白与有效分片保持原顺序', async () => {
  const first = toolFrame({ id: 'a', function: { name: 'foo', arguments: '{"x":"hello' } })
  const space = fragment('  ', undefined, 3)
  const word = fragment('world', 'a', 3)
  for (const reverse of [false, true]) {
    const raw = first + (reverse ? toolFrame(word, space) : toolFrame(space, word))
      + toolFrame(fragment('"}', undefined, 3)) + done
    await checkCalls(raw, [['a', 'foo', reverse ? '{"x":"helloworld  "}' : '{"x":"hello  world"}']])
    const other = { id: 'b', index: 3, function: { name: 'bar', arguments: '{}' } }
    const conflict = first + toolFrame(space) + (reverse ? toolFrame(word, other) : toolFrame(other, word))
      + toolFrame(fragment('"}', undefined, 3)) + done
    await checkCalls(conflict, [['a', 'foo', '{"x":"hello  world"}'], ['b', 'bar', '{}']])
  }
})

test('多个匿名名称不抢占唯一无名候选，反转顺序也能等到原工具补名', async () => {
  const first = toolFrame(fragment('{"x":1}', 'a', 7))
  const bar = { function: { name: 'bar', arguments: '{"y":2}' } }
  const baz = { function: { name: 'baz', arguments: '{"z":3}' } }
  for (const names of [[bar, baz], [baz, bar]]) {
    const raw = first + toolFrame(...names) + toolFrame({ id: 'a', index: 7, function: { name: 'foo' } }) + done
    const expected = [...names.map(({ function: fn }) => [fn.name, fn.arguments]), ['foo', '{"x":1}']]
    const calls = aggregateSse(raw, meta).choices[0]!.message.tool_calls as Array<typeof modernTool>
    assert.deepEqual(calls.map((t) => [t.id, t.function.name, t.function.arguments]),
      expected.map((t, i) => [i === 2 ? 'a' : '', ...t]))
    assert.deepEqual(await streamedTools(raw), {
      names: expected.map(([name]) => name), args: expected.map(([, args]) => args).join(''), calls: expected,
    })
  }
})

test('同帧从已有索引反向补绑 ID，再关联其他索引，声明和续片顺序无关', async () => {
  const first = toolFrame(fragment('{"x":', undefined, 7))
  for (const order of [[9, 7], [7, 9]]) {
    const links = toolFrame(...order.map((index) => ({ id: 'a', index })))
    for (const key of [{ id: 'a', index: 7 }, { index: 9 }, { index: 7 }, { id: 'a' }]) {
      await checkCalls(first + links + toolFrame({ ...key, function: { name: 'foo', arguments: '1}' } }) + done,
        [pair[0]!])
    }
    const reserved = toolFrame({ ...fooStart, index: 7 }, fragment('{"y":', undefined, 9))
    const bind = toolFrame(...order.map((index) => ({ id: 'b', index })))
    const tail = toolFrame(fragment('1}', undefined, 7), { id: 'b', function: { name: 'bar', arguments: '2}' } })
    await checkCalls(reserved + bind + tail + done, pair)
  }
})

test('并行帧内任一槽位重复时保持原位置，正逆序和交错均不串参', async () => {
  const start = toolFrame(fooStart, barStart)
  const end = toolFrame(fragment('4'), fragment('5')) + toolFrame(fragment('6}', 'a'), fragment('7}', 'b'))
  for (const sequence of ['aab', 'aba', 'baa', 'abb', 'bab', 'bba']) {
    const parts = [...sequence].map((id, i) => fragment(String(i + 1), id))
    for (const order of [parts, [...parts].reverse()]) {
      const digits = (id: string) => order.filter((p) => p.id === id).map((p) => p.function.arguments).join('')
      await checkCalls(start + toolFrame(...order) + end + done,
        [['a', 'foo', '{"x":' + digits('a') + '46}'], ['b', 'bar', '{"y":' + digits('b') + '57}']])
    }
  }
})

test('已占索引不能反向吸收新 ID，空闲索引先声明或后声明均独立', async () => {
  const first = toolFrame({ ...fooStart, index: 7 })
  for (const order of [[7, 9], [9, 7]]) {
    const links = toolFrame(...order.map((index) => ({ id: 'b', index })))
    const tail = toolFrame(fragment('1}', undefined, 7), { index: 9, function: { name: 'bar', arguments: '{"y":2}' } })
    await checkCalls(first + links + tail + done, pair)
  }
})

test('首个多槽帧含重复分片时按首次出现顺序建立匿名回退位置', async () => {
  for (const reverse of [false, true]) {
    const a = [fooStart, fragment('1', 'a')]
    const first = reverse ? toolFrame(barStart, ...a) : toolFrame(...a, barStart)
    const tail = [fragment('2}'), fragment('3}')]
    const expected: Call[] = [['a', 'foo', '{"x":12}'], ['b', 'bar', '{"y":3}']]
    await checkCalls(first + toolFrame(...(reverse ? tail.reverse() : tail)) + done,
      reverse ? expected.reverse() : expected)
  }
})

test('重复分片帧扩容第三个工具，旧位置只读且新位置可接匿名续片', async () => {
  const c = { id: 'c', function: { name: 'baz', arguments: '{"z":' } }
  const raw = toolFrame(fooStart, barStart) + toolFrame(fragment('1', 'a'), fragment('2', 'b'), c, fragment('3', 'a'))
    + toolFrame(fragment('4'), fragment('5'), fragment('6'))
    + toolFrame(fragment('}', 'a'), fragment('}', 'b'), fragment('}', 'c')) + done
  await checkCalls(raw, [['a', 'foo', '{"x":134}'], ['b', 'bar', '{"y":25}'], ['c', 'baz', '{"z":6}']])
})

test('稀疏首帧含重复分片时保留各槽首次出现的原始下标', async () => {
  const a = fragment('1', 'a')
  const expected: Call[] = [['a', 'foo', '{"x":12}'], ['b', 'bar', '{"y":3}']]
  await checkCalls(toolFrame({}, fooStart, barStart, a) + toolFrame({}, fragment('2}'), fragment('3}')) + done, expected)
  await checkCalls(toolFrame({}, fooStart, a, {}, barStart)
    + toolFrame({}, fragment('2}'), {}, {}, fragment('3}')) + done, expected)
})

test('过期的索引前导空白不插入已交付的字符串或数字', async () => {
  const space = toolFrame(fragment('  ', undefined, 3))
  for (const [prefix, tail] of [['{"x":"', 'abc"}'], ['{"x":1', '2}'], ['{"x":"键:', '值"}']] as const) {
    const first = toolFrame({ id: 'a', function: { name: 'foo', arguments: prefix } })
    await checkCalls(space + first + toolFrame(fragment(tail, 'a', 3)) + done, [['a', 'foo', prefix + tail]])
  }
  const start = toolFrame({ id: 'a', function: { name: 'foo', arguments: '{"x":"' } })
  await checkCalls(space + start + space + toolFrame(fragment('abc"}', 'a', 3)) + done, [['a', 'foo', '{"x":"  abc"}']])
  await checkCalls(toolFrame(fragment('\u00a0', undefined, 3)) + toolFrame(fooStart) + toolFrame(fragment('1}', 'a', 3)) + done, [pair[0]!])
})

test('未交付的索引空白与无名参数按真实到达顺序合并', async () => {
  const space = fragment('  ', undefined, 3)
  const first = fragment('{"x":"', 'a')
  const tail = toolFrame({ id: 'a', index: 3, function: { name: 'foo', arguments: 'abc"}' } }) + done
  for (const raw of [toolFrame(space) + toolFrame(first), toolFrame(space, first)]) {
    await checkCalls(raw + tail, [['a', 'foo', '  {"x":"abc"}']])
  }
  await checkCalls(toolFrame(first, space) + tail, [['a', 'foo', '{"x":"  abc"}']])
})

test('双键声明归并互补无名候选，先 ID 或先索引均按到达顺序拼参', async () => {
  for (const keys of [[{ id: 'a' }, { index: 7 }], [{ index: 7 }, { id: 'a' }]]) {
    const part = (args: string, i: number) => toolFrame({ ...fragment(args), ...keys[i] })
    const link = toolFrame({ id: 'a', index: 7, function: { name: 'foo', arguments: '4}' } })
    const first = part('{"x":', 0) + part('1', 1)
    await checkCalls(first + link + done, [['a', 'foo', '{"x":14}']])
    await checkCalls(first + part('2', 0) + part('3', 1) + link + done, [['a', 'foo', '{"x":1234}']])
  }
})

test('显式索引与仅 ID 的混合重排不改写既有并行位置', async () => {
  const first = toolFrame({ ...fooStart, index: 0 }, { ...barStart, index: 1 })
  for (const middle of [toolFrame({ id: 'b', index: 1 }, { id: 'a' }), toolFrame({ id: 'b' }, { id: 'a', index: 0 })]) {
    await checkCalls(first + middle + toolFrame(fragment('1}'), fragment('2}')) + done, pair)
  }
})

test('无索引整体重排释放旧位置，后续混合帧可以补入新工具', async () => {
  const c = { id: 'c', index: 3, function: { name: 'baz', arguments: '{"z":' } }
  const raw = toolFrame(fooStart, barStart) + toolFrame({}, { id: 'b' }, { id: 'a' })
    + toolFrame(c, { id: 'b' }, { id: 'a' }) + toolFrame(fragment('3}'), fragment('2}'), fragment('1}')) + done
  await checkCalls(raw, [...pair, ['c', 'baz', '{"z":3}']])
})

test('双候选归并后转移未冲突的位置，已有 ID 位置时释放重复映射', async () => {
  const id = fragment('{"x":', 'a'), indexed = fragment('1', undefined, 7)
  const link = toolFrame({ id: 'a', index: 7, function: { name: 'foo' } })
  const first = toolFrame(id) + toolFrame(indexed, barStart) + link
  await checkCalls(first + toolFrame(fragment('}'), fragment('2}')) + done, [pair[1]!, pair[0]!])
  const both = toolFrame(fragment('{"x":', undefined, 7), fragment('1', 'a')) + link
  await checkCalls(both + toolFrame({ ...barStart, index: 8 }, { id: 'a' }) + toolFrame(fragment('2}'), fragment('}')) + done, pair)
})

const bazStart = { id: 'c', function: { name: 'baz', arguments: '{"z":' } }
const toolOrders = [[fooStart, barStart], [barStart, fooStart]] as const

test('24 组重复首帧后的部分带身份续片按一致的压紧位置接续', async () => {
  for (const [left, right] of toolOrders) for (const third of [false, true]) {
    for (const key of [{ id: left.id }, { index: 7 }, { id: left.id, index: 7 }]) for (const close of [false, true]) {
      const start = 'id' in key ? left : { ...left, index: 7 }
      const first = toolFrame(start, fragment('1', left.id), right, ...(third ? [bazStart] : []))
      const next = toolFrame({ ...fragment(close ? '2}' : '2'), ...key }, fragment(close ? '3}' : '3'))
      const tail = close ? '' : toolFrame(fragment('4}', left.id), fragment('5}', right.id))
      const expected: Call[] = [
        [left.id, left.function.name, left.function.arguments + (close ? '12}' : '124}')],
        [right.id, right.function.name, right.function.arguments + (close ? '3}' : '35}')],
      ]
      if (third) expected.push(['c', 'baz', '{"z":6}'])
      await checkCalls(first + next + tail + (third ? toolFrame(fragment('6}', 'c')) : '') + done, expected)
    }
  }
})

test('压紧位置与已知身份冲突时不套用压紧表', async () => {
  const raw = toolFrame(fooStart, fragment('1', 'a'), barStart, bazStart)
    + toolFrame(fragment('2', 'c'), fragment('3}')) + toolFrame(fragment('}', 'a'), fragment('2}', 'b'))
  await checkCalls(raw + done, [...pair, ['c', 'baz', '{"z":23}']])
})

test('名称迟到时，已回放参数之后到达的索引空白仍属于字符串', async () => {
  for (const index of [3, 0]) {
    const first = toolFrame(fragment('{"x":"hello', 'a'))
    const name = toolFrame({ id: 'a', function: { name: 'foo' } })
    const space = toolFrame(fragment('  ', undefined, index))
    const end = toolFrame(fragment('world"}', 'a', index)) + done
    await checkCalls(first + space + name + end, [['a', 'foo', '{"x":"hello  world"}']])
    await checkCalls(first + space + name + space + end, [['a', 'foo', '{"x":"hello    world"}']])
  }
})

test('名称先到和空增量不改变参数序号，早于最新参数的空白不能插入值内', async () => {
  const name = toolFrame({ id: 'a', function: { name: 'foo' } })
  const space = toolFrame(fragment('  ', undefined, 3))
  for (const [prefix, tail] of [['{"x":"', 'abc"}'], ['{"x":1', '2}'], ['{"x":"转义\\"边界:', '值"}']] as const) {
    const end = toolFrame(fragment(tail, 'a', 3)) + done
    await checkCalls(name + space + toolFrame(fragment(prefix, 'a')) + end, [['a', 'foo', prefix + tail]])
    await checkCalls(toolFrame(fooStart) + space + toolFrame(fragment(prefix.slice(fooStart.function.arguments.length), 'a')) + end,
      [['a', 'foo', prefix + tail]])
  }
  const start = toolFrame({ id: 'a', function: { name: 'foo', arguments: '{"x":"' } })
  await checkCalls(start + space + name + toolFrame(fragment('abc"}', 'a', 3)) + done, [['a', 'foo', '{"x":"  abc"}']])
})

test('32 组新工具首次位置被占用时可在同帧后续空位登记', async () => {
  for (const [left, right] of toolOrders) for (const reverse of [false, true]) for (let mask = 0; mask < 8; mask++) {
    const c = mask & 1 ? { ...bazStart, index: 9 } : bazStart
    const b = fragment('1', right.id, mask & 2 ? 8 : undefined)
    const middle = toolFrame(...(reverse ? [b, c] : [c, b]), fragment('2', 'c', mask & 4 ? 9 : undefined), fragment('3', left.id))
    const raw = toolFrame(left, right) + middle + toolFrame(fragment('4}'), fragment('5}'), fragment('6}'))
    await checkCalls(raw + done, [
      [left.id, left.function.name, left.function.arguments + '34}'],
      [right.id, right.function.name, right.function.arguments + '15}'], ['c', 'baz', '{"z":26}'],
    ])
  }
})

test('30 组已命名工具迟到双键关联保留晚于已交付参数的无名分片', async () => {
  for (const index of [7, 0, 19]) for (const first of [toolFrame(fooStart),
    toolFrame(fragment('{"x":', 'a')) + toolFrame({ id: 'a', function: { name: 'foo' } })]) {
    const link = { id: 'a', index }
    const candidate = toolFrame(fragment('1', undefined, index))
    const byIndex = fragment('4}', undefined, index)
    for (const end of [toolFrame(fragment('4}', 'a', index)), toolFrame(link) + toolFrame(byIndex),
      toolFrame(link) + toolFrame(fragment('4}', 'a')), toolFrame(byIndex, link), toolFrame(link, byIndex)]) {
      await checkCalls(first + candidate + end + done, [['a', 'foo', '{"x":14}']])
    }
  }
})

test('候选只回放晚于最后一次参数交付的片段，不能吸收已开块的其他工具', async () => {
  const first = toolFrame(fooStart) + toolFrame(fragment('9', undefined, 7)) + toolFrame(fragment('1', 'a'))
  await checkCalls(first + toolFrame(fragment('2', undefined, 7)) + toolFrame(fragment('3}', 'a', 7)) + done,
    [['a', 'foo', '{"x":123}']])
  const read = createToolCallReader()
  read({ tool_calls: [fooStart, { index: 7, function: { name: 'bar' } }] })
  const calls = read({ tool_calls: [fragment('1}', 'a', 7), fragment('{"y":2}', undefined, 7)] })
  assert.deepEqual(calls?.map((t) => [t.name, t.args]), [['foo', '1}'], ['bar', '{"y":2}']])
})

test('过期空白只兼容字符串外的结构边界，跨帧转义引号不结束字符串', async () => {
  const space = toolFrame(fragment('  ', undefined, 7))
  for (const [head, middle, tail, gap] of [
    ['{', '', '"x":1}', '  '], ['{"x"', ':', '1}', '  '], ['{"x":1', ',', '"y":2}', '  '],
    ['{"x":', '[', '1]}', '  '], ['{"x":"\\', '":', '尾"}', ''], ['{"x":"', '{', '尾"}', ''],
  ] as const) {
    const raw = space + toolFrame({ id: 'a', function: { name: 'foo', arguments: head } })
      + toolFrame(fragment(middle, 'a')) + toolFrame(fragment(tail, 'a', 7)) + done
    await checkCalls(raw, [['a', 'foo', head + middle + gap + tail]])
  }
})
