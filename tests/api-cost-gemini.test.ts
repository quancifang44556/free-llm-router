import assert from 'node:assert/strict'
import { test } from 'node:test'

import { toAnthropicUsage } from '../src/gateway/messages.ts'
import { usageOf } from '../src/gateway/responses.ts'
import { streamResponse } from '../src/gateway/server.ts'
import { aggregateSse } from '../src/gateway/stream.ts'
import { createGeminiStreamState, geminiSseToOpenAiSse, noteGeminiUsage, readGeminiUsage } from '../src/providers/gemini.ts'
import { estimateModelOfficialCostUsd } from '../web/src/lib/official-pricing.ts'

for (const stream of [true, false]) {
  test(`Gemini ${stream ? '流式' : '非流式'}输入包含缓存，输出包含思考，计价与协议转换只计算一次`, async () => {
    const model = 'gemini-2.5-pro'
    const frame = {
      candidates: [{ content: { parts: [{ text: '回答' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 120, cachedContentTokenCount: 20,
        candidatesTokenCount: 9, thoughtsTokenCount: 4, totalTokenCount: 133,
      },
    }
    const body = geminiSseToOpenAiSse(new Response(`data: ${JSON.stringify(frame)}\n\n`).body!, model)
    const billed: Array<{ input: number; output: number; cached?: number }> = []
    const response = await streamResponse(body, {
      onFirstChunk() {}, onError: (message) => assert.fail(message),
      onFinish(tokens, _, cached) {
        assert.ok(tokens)
        billed.push({ ...tokens, cached })
      },
    }, stream ? undefined : { model })
    const raw = await response.text()
    const { usage } = stream ? aggregateSse(raw, { model, now: 1 }) : JSON.parse(raw)
    assert.deepEqual(billed, [{ input: 120, cached: 20, output: 13 }])
    const cost = estimateModelOfficialCostUsd(model, billed[0].input, billed[0].output, billed[0].cached)
    assert.ok(cost !== null && Math.abs(cost - (100 * 1.25 + 20 * 0.125 + 13 * 10) / 1e6) < 1e-12)
    assert.deepEqual(usageOf(usage), {
      input_tokens: 120, input_tokens_details: { cached_tokens: 20 },
      output_tokens: 13, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 133,
    })
    assert.deepEqual(toAnthropicUsage(usage), { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 13 })
  })
}

test('Gemini 缺少候选或思考时保留已知分量，零与缺失可区分，额外的上游总量仍保留', () => {
  for (const [candidatesTokenCount, thoughtsTokenCount, totalTokenCount, output, total] of [
    [9, undefined, undefined, 9, 129],
    [undefined, 4, undefined, 4, 124],
    [0, 0, 120, 0, 120],
    [undefined, undefined, 120, undefined, 120],
    [9, 4, 140, 13, 140],
  ]) {
    const usage = readGeminiUsage({ promptTokenCount: 120, candidatesTokenCount, thoughtsTokenCount, totalTokenCount })
    assert.deepEqual([usage?.output, usage?.reasoning, usage?.total], [output, thoughtsTokenCount, total])
  }
})

test('Gemini 非法思考数不影响候选，输出加法溢出时不伪造用量', () => {
  for (const thoughtsTokenCount of [-1, 0.5, Infinity, NaN, Number.MAX_VALUE]) {
    const usage = readGeminiUsage({ candidatesTokenCount: 9, thoughtsTokenCount })
    assert.equal(usage?.output, 9)
    assert.equal(usage?.reasoning, undefined)
  }
  assert.equal(readGeminiUsage({ candidatesTokenCount: Number.MAX_SAFE_INTEGER, thoughtsTokenCount: 1 }), undefined)
  assert.equal(readGeminiUsage({ promptTokenCount: Number.MAX_SAFE_INTEGER, thoughtsTokenCount: 1 }), undefined)
})

test('Gemini 异常缓存不扣减输入，也不伪造缓存命中', () => {
  assert.equal(readGeminiUsage({ cachedContentTokenCount: 20 }), undefined)
  for (const cachedContentTokenCount of [121, -1, 1.5, Infinity, NaN]) {
    const usage = readGeminiUsage({ promptTokenCount: 120, cachedContentTokenCount })
    assert.equal(usage?.input, 120)
    assert.equal(usage?.cached, 0)
  }
})

test('Gemini 相同总量残帧与非法分量不清空已确认的缓存、候选和思考', () => {
  const state = createGeminiStreamState('gemini-2.5-pro')
  noteGeminiUsage(state, { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 9, thoughtsTokenCount: 4 })
  noteGeminiUsage(state, { totalTokenCount: 133 })
  noteGeminiUsage(state, { totalTokenCount: 133, candidatesTokenCount: -1, thoughtsTokenCount: 1.2, cachedContentTokenCount: 121 })
  assert.deepEqual(state.usage, { input: 120, output: 13, reasoning: 4, cached: 20, total: 133 })
  noteGeminiUsage(state, { candidatesTokenCount: 11, cachedContentTokenCount: 0 })
  assert.deepEqual(state.usage, { input: 120, output: 15, reasoning: 4, cached: 0, total: 135 })
})

test('仅补报缓存时保留 Gemini 总量中的额外工具用量', () => {
  const state = createGeminiStreamState('gemini-2.5-pro')
  noteGeminiUsage(state, { promptTokenCount: 120, candidatesTokenCount: 9, thoughtsTokenCount: 4, totalTokenCount: 140 })
  noteGeminiUsage(state, { cachedContentTokenCount: 20 })
  assert.deepEqual(state.usage, { input: 120, output: 13, reasoning: 4, cached: 20, total: 140 })
})

test('Gemini 总量先到时按字段接纳候选、思考和命中补报，拒绝倒退的完整快照', async () => {
  const model = 'gemini-2.5-pro'
  const reports = [
    { promptTokenCount: 120, totalTokenCount: 133 },
    { candidatesTokenCount: 9 },
    { thoughtsTokenCount: 4, cachedContentTokenCount: 20 },
    { promptTokenCount: 120, candidatesTokenCount: 9, thoughtsTokenCount: 3, totalTokenCount: 132 },
  ]
  const events = [{ candidates: [{ content: { parts: [{ text: '回答' }] } }] },
    ...reports.map(usageMetadata => ({ usageMetadata }))]
  const source = new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')).body!
  const billed: unknown[] = []
  const response = await streamResponse(geminiSseToOpenAiSse(source, model), {
    onFirstChunk() {}, onError: message => assert.fail(message),
    onFinish: (tokens, _, cached) => billed.push([tokens, cached]),
  })
  const { usage } = aggregateSse(await response.text(), { model, now: 1 })
  assert.deepEqual(billed, [[{ input: 120, output: 13 }, 20]])
  assert.deepEqual(usageOf(usage), {
    input_tokens: 120, input_tokens_details: { cached_tokens: 20 },
    output_tokens: 13, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 133,
  })
  const state = createGeminiStreamState(model)
  noteGeminiUsage(state, { promptTokenCount: 120, totalTokenCount: 140 })
  noteGeminiUsage(state, { promptTokenCount: 120, candidatesTokenCount: 9 })
  assert.equal(state.usage?.output, 9)
  noteGeminiUsage(state, { candidatesTokenCount: 10, totalTokenCount: 130 })
  noteGeminiUsage(state, { thoughtsTokenCount: 4, cachedContentTokenCount: 20 })
  noteGeminiUsage(state, { promptTokenCount: 120, candidatesTokenCount: 8, thoughtsTokenCount: 2 })
  assert.deepEqual(state.usage, { input: 120, output: 14, reasoning: 4, cached: 20, total: 140 })
})

for (const stream of [true, false]) {
  test(`Gemini ${stream ? '流式' : '非流式'}局部旧帧先到或后到均保留最新候选数`, async () => {
    const model = 'gemini-2.5-pro'
    const current = { promptTokenCount: 120, candidatesTokenCount: 9, totalTokenCount: 129 }
    const early = { candidatesTokenCount: 2, totalTokenCount: 122 }
    for (const reports of [[current, early], [early, current]]) {
      const events = [{ candidates: [{ content: { parts: [{ text: '回答' }] } }] },
        ...reports.map(usageMetadata => ({ usageMetadata }))]
      const source = new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')).body!
      const billed: unknown[] = []
      const response = await streamResponse(geminiSseToOpenAiSse(source, model), {
        onFirstChunk() {}, onError: message => assert.fail(message), onFinish: tokens => billed.push(tokens),
      }, stream ? undefined : { model })
      const raw = await response.text()
      const { usage } = stream ? aggregateSse(raw, { model, now: 1 }) : JSON.parse(raw)
      assert.deepEqual(billed, [{ input: 120, output: 9 }])
      assert.equal(usage.total_tokens, 129)
      assert.equal(usage.completion_tokens, 9)
    }
  })
}

test('Gemini 局部总量下降只拒绝倒退字段，接纳同帧新增分量和候选增长', () => {
  const state = createGeminiStreamState('gemini-2.5-pro')
  noteGeminiUsage(state, { promptTokenCount: 120, candidatesTokenCount: 9, totalTokenCount: 140 })
  noteGeminiUsage(state, { candidatesTokenCount: 2, thoughtsTokenCount: 4, cachedContentTokenCount: 20, totalTokenCount: 126 })
  assert.deepEqual(state.usage, { input: 120, output: 13, reasoning: 4, cached: 20, total: 140 })
  noteGeminiUsage(state, { promptTokenCount: 100, cachedContentTokenCount: 0, totalTokenCount: 113 })
  noteGeminiUsage(state, { candidatesTokenCount: 11, thoughtsTokenCount: 1, totalTokenCount: 132 })
  assert.deepEqual(state.usage, { input: 120, output: 15, reasoning: 4, cached: 20, total: 140 })
})
