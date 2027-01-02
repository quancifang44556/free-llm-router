import assert from 'node:assert/strict'
import { test } from 'node:test'

import { toAnthropicUsage } from '../src/gateway/messages.ts'
import { streamResponse } from '../src/gateway/server.ts'
import { aggregateSse } from '../src/gateway/stream.ts'
import { anthropicSseToOpenAiSse } from '../src/providers/anthropic.ts'

// MiniMax 和 ZCode 都走这条转换链。原生输入不含缓存读写，转成 Chat 后两者都计入输入。
for (const stream of [true, false]) {
  test(`Anthropic ${stream ? '流式' : '非流式'}转换与记账仅折扣已读取的缓存，回转不重复扣除`, async () => {
    const model = stream ? 'minimax/MiniMax-M2.5' : 'zcode/glm-4.7'
    for (const cache of [
      { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { cache_read_input_tokens: 20 },
      { cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
      { cache_creation_input_tokens: 5 },
    ]) {
      const input = { input_tokens: 100, ...cache }
      const events = [
        { type: 'message_start', message: { usage: input } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '回答' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]
      const source = new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')).body!
      const billed: unknown[] = []
      const response = await streamResponse(anthropicSseToOpenAiSse(source, model), {
        onFirstChunk() {}, onError: (message) => assert.fail(message),
        onFinish: (tokens, _, cached) => billed.push({ tokens, cached }),
      }, stream ? undefined : { model })
      const raw = await response.text()
      const { usage } = stream ? aggregateSse(raw, { model, now: 1 }) : JSON.parse(raw)
      const cached = cache.cache_read_input_tokens
      const prompt = 100 + (cached ?? 0) + (cache.cache_creation_input_tokens ?? 0)
      assert.deepEqual(billed, [{ tokens: { input: prompt, output: 9 }, cached }])
      assert.equal(usage.prompt_tokens, prompt)
      assert.equal(usage.total_tokens, prompt + 9)
      assert.equal(usage.prompt_tokens_details.cached_tokens, cached)
      assert.equal(usage.prompt_tokens_details.cache_write_tokens, cache.cache_creation_input_tokens)
      assert.deepEqual(toAnthropicUsage(usage), { ...input, output_tokens: 9 })
    }
  })
}

test('Anthropic 拒绝使输入合计或总量溢出的单项，保留其余有效更新', async () => {
  const model = 'minimax/MiniMax-M2.5'
  const input = { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 }
  const max = Number.MAX_SAFE_INTEGER
  const events = [
    { type: 'message_start', message: { usage: input } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '回答' } },
    { type: 'message_delta', usage: { cache_read_input_tokens: max, output_tokens: 9 } },
    { type: 'message_delta', usage: { cache_creation_input_tokens: max - 120 } },
    { type: 'message_delta', usage: { input_tokens: max, output_tokens: max } },
    { type: 'message_stop' },
  ]
  const source = new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')).body!
  const billed: unknown[] = []
  const response = await streamResponse(anthropicSseToOpenAiSse(source, model), {
    onFirstChunk() {}, onError: message => assert.fail(message),
    onFinish: (tokens, _, cached) => billed.push([tokens, cached]),
  })
  const { usage } = aggregateSse(await response.text(), { model, now: 1 })
  assert.deepEqual(billed, [[{ input: 125, output: 9 }, 20]])
  assert.equal(usage.total_tokens, 134)
  assert.deepEqual(toAnthropicUsage(usage), { ...input, output_tokens: 9 })
})
