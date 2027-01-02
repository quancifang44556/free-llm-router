import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { toAnthropicUsage } from '../src/gateway/messages.ts'
import { wrapContinuationStream } from '../src/gateway/continuation.ts'
import { streamResponse } from '../src/gateway/server.ts'
import { aggregateSse, includedCachedTokens, mergeUsageObjects } from '../src/gateway/stream.ts'
import { NodeSqlStorage } from '../src/server/storage.ts'
import { appendRequestLogWithUsage, insertRequestLog, migrate, queryCreditsPeriodSummary, type SqlStorage } from '../src/store/db.ts'
import { emptyUsageState, recordUsageInto, summarizeUsageState } from '../src/store/usage.ts'
import { estimateModelOfficialCostUsd } from '../web/src/lib/official-pricing.ts'

function segment(finish: string, ...reports: object[]) {
  const first = { choices: [{ index: 0, delta: { content: '回答' }, finish_reason: finish }] }
  const frames = [first, ...reports.map((usage) => ({ choices: [], usage }))]
  return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n').body!
}

for (const stream of [true, false]) {
  const mode = stream ? '流式' : '非流式'
  const options = stream ? undefined : { model: 'm' }

  test(`${mode}原生缓存读取大于未命中输入时，分帧两种顺序与同帧结果一致`, async () => {
    const counts = { input_tokens: 2, output_tokens: 9 }
    const read = { cache_read_input_tokens: 40 }
    for (const reports of [[counts, read], [read, counts], [{ ...counts, ...read }], [counts, { credit: 0.25 }, read]]) {
      const response = await streamResponse(segment('stop', ...reports), {
        onFirstChunk() {}, onError: message => assert.fail(message),
      }, options)
      const raw = await response.text()
      const { usage } = stream ? aggregateSse(raw, { model: 'm', now: 1 }) : JSON.parse(raw)
      assert.deepEqual(toAnthropicUsage(usage), { ...counts, ...read })
      assert.equal(includedCachedTokens(usage), 0)
    }
  })

  test(`${mode}分帧记账保留输入、缓存与积分，快照重复上报不累加`, async () => {
    const body = segment('stop', { input_tokens: 100 }, { input_tokens_details: { cached_tokens: 35 } },
      { input_tokens_details: { cached_tokens: 40 } }, { output_tokens: 8 }, { credits: 0.25 })
    const billed: unknown[] = []
    const response = await streamResponse(body, {
      onFirstChunk() {}, onError: (message) => assert.fail(message),
      onFinish: (tokens, credit, cached) => billed.push({ tokens, credit, cached }),
    }, options)
    await response.text()
    assert.deepEqual(billed, [{ tokens: { input: 100, output: 8 }, credit: 0.25, cached: 40 }])
  })

  for (const wrapped of [false, true]) {
    test(`${mode}${wrapped ? '续写' : ''}同段异常尾帧保留有效快照，积分仍按末帧更新`, async () => {
      const source = segment(wrapped ? 'length' : 'stop', {
        prompt_tokens: 100, completion_tokens: 8, total_tokens: 108,
        prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 5 },
      }, {
        input_tokens: -30, output_tokens: 0.5, total_tokens: Number.MAX_SAFE_INTEGER + 1,
        input_tokens_details: { cached_tokens: -1 }, completion_thinking_tokens: -2, credits: 0.25,
      })
      const body = wrapped ? wrapContinuationStream(source, {
        requestBody: { max_tokens: 100 },
        openNextSegment: async () => segment('stop', { prompt_tokens: 120, completion_tokens: 3 }),
      }) : source
      const billed: unknown[] = []
      const response = await streamResponse(body, {
        onFirstChunk() {}, onError: (message) => assert.fail(message),
        onFinish: (tokens, credit, cached) => billed.push([tokens?.input, tokens?.output, cached, credit]),
      }, options)
      const raw = await response.text()
      assert.deepEqual(billed, [wrapped ? [220, 11, 40, 0.25] : [100, 8, 40, 0.25]])
      const { usage } = stream ? aggregateSse(raw, { model: 'm', now: 1 }) : JSON.parse(raw)
      assert.equal(usage.total_tokens, wrapped ? 131 : 108)
      assert.equal(usage.completion_tokens_details.reasoning_tokens, 5)
    })
  }

  const noInput = { input: undefined, cached: 85, output: 5 }
  for (const { name, firstCached, last, expected, visibleInput } of [
    {
      name: '按段累计缓存', firstCached: 40, last: { input: 160, cached: 55, output: 5 },
      expected: [260, 95, 13], visibleInput: 160,
    },
    { name: '仅报缓存不借前段输入打折', firstCached: 30, last: noInput, expected: [100, 30, 13], visibleInput: 100 },
    { name: '累计零命中也能覆盖末段缓存', firstCached: 0, last: noInput, expected: [100, 0, 13], visibleInput: 100 },
    ...[-30, 100.5, Number.MAX_SAFE_INTEGER + 1].map((n) => ({
      name: `非法增量 ${n} 不影响前段`, firstCached: 80, last: { input: n, cached: 20, output: n },
      expected: [100, 80, 8], visibleInput: 100,
    })),
  ]) {
    test(`${mode}续写${name}，客户端仅见末段缓存`, async () => {
      const body = wrapContinuationStream(segment('length',
        { prompt_tokens: 100, prompt_cache_hit_tokens: firstCached, completion_tokens: 8 }), {
        requestBody: {},
        openNextSegment: async () => segment('stop', {
          prompt_tokens: last.input, prompt_tokens_details: { cached_tokens: last.cached }, completion_tokens: last.output,
        }),
      })
      const billed: unknown[] = []
      const response = await streamResponse(body, {
        onFirstChunk() {}, onError: (message) => assert.fail(message),
        onFinish: (tokens, _, cached) => billed.push([tokens?.input, cached ?? 0, tokens?.output]),
      }, options)
      const raw = await response.text()
      assert.deepEqual(billed, [expected])
      assert.doesNotMatch(raw, /_flr_billed_/)
      const { usage } = stream ? aggregateSse(raw, { model: 'm', now: 1 }) : JSON.parse(raw)
      assert.equal(usage.prompt_tokens, visibleInput)
      assert.equal(usage.prompt_tokens_details.cached_tokens, last.cached)
    })
  }
}

test('段内按字段拒绝非法 Token，允许零值覆盖、有效别名和小数积分', () => {
  const counts = (n: number) => ({
    prompt_tokens: n, completion_tokens: n, total_tokens: n, prompt_cache_hit_tokens: n,
    prompt_tokens_details: { cached_tokens: n, audio_tokens: n },
    completion_tokens_details: { reasoning_tokens: n },
    cache_creation: { ephemeral_5m_input_tokens: n },
  })
  const first = { ...counts(10), total_tokens: 20 }
  for (const n of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.deepEqual(mergeUsageObjects(first, counts(n)), first)
    assert.deepEqual(mergeUsageObjects(first, {
      input_tokens_details: { cached_tokens: n }, output_tokens_details: { reasoning_tokens: n },
    }), first)
    const mixed = mergeUsageObjects(first, { completion_tokens: n, output_tokens: 3, credit: 0.25 })
    assert.equal(mixed.output_tokens, 3)
    assert.equal(mixed.total_tokens, 13)
    assert.equal(mixed.credit, 0.25)
  }
  assert.deepEqual(mergeUsageObjects(first, counts(0)), counts(0))
  assert.equal(mergeUsageObjects(first, { output_tokens: Number.MAX_SAFE_INTEGER }).total_tokens, undefined)
})

test('已有含缓存输入或命中明细时，后到的原生别名仍需校验上限', () => {
  for (const first of [
    { prompt_tokens: 2 }, { input_tokens: 2, cached_tokens: 1 },
    { input_tokens: 2, prompt_cache_hit_tokens: 1 }, { input_tokens: 2, cache_read_tokens: 1 },
    { input_tokens: 2, input_tokens_details: { cached_tokens: 1 } },
  ]) {
    assert.deepEqual(mergeUsageObjects(first, { cache_read_input_tokens: 40 }), first)
  }
  assert.deepEqual(mergeUsageObjects({ input_tokens: 2 }, { cached_tokens: 40 }), { input_tokens: 2 })
})

test('缓存写入、原生输入之外的命中与越界命中均不从输入扣除', () => {
  assert.equal(includedCachedTokens({ input_tokens: 100, cache_read_input_tokens: 20 }), 0)
  assert.equal(includedCachedTokens({ prompt_tokens: 100, cache_creation_input_tokens: 20 }), 0)
  for (const cached_tokens of [-1, 0.5, 101, Infinity, NaN]) {
    assert.equal(includedCachedTokens({ prompt_tokens: 100, cached_tokens }), 0)
  }
})

const midnight = Date.parse('2026-12-29T00:00:00+08:00')
const model = 'buddy/gpt-5.2'

test('各窗口按日聚合缓存，兼容无缓存字段的旧记录，明细裁剪不影响汇总', () => {
  const state = emptyUsageState()
  const row = { model, uid: 'a', input: 100, output: 10, ok: true, ms: 1 }
  recordUsageInto(state, { ...row, at: midnight - 1 })
  recordUsageInto(state, { ...row, at: midnight - 1, cached: 20 })
  recordUsageInto(state, { ...row, at: midnight, cached: 35 })
  state.ring = []
  for (const days of [1, 7, 30, 0]) {
    const { byModel, inputTokens, outputTokens } = summarizeUsageState(state, days, midnight)
    assert.deepEqual([inputTokens, outputTokens, byModel[0].cached], days === 1 ? [100, 10, 35] : [300, 30, 55])
  }
})

test('日账按模型与账号保留缓存，重放、仅修改缓存、明细裁剪均不重复记账', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  const write = (id: string, uid: string, cachedTokens: number) => appendRequestLogWithUsage(
    { sql } as DurableObjectStorage, 'cn',
    { id, uid, model, time: midnight, tokens: { input: 100, output: 10 }, cachedTokens, credit: 0.25 },
  )
  write('1', 'a', 20)
  write('2', 'a', 30)
  write('2', 'a', 30)
  sql.exec("DELETE FROM request_logs WHERE id = '1'")
  write('2', 'a', 40)
  write('3', 'b', 15)
  const { rows, byModel, byAccount } = queryCreditsPeriodSummary(sql, 'cn', { untilDay: '2026-12-29', trendGranularity: 'day' })
  assert.deepEqual(rows.map((r) => [r.uid, r.cachedTokens]), [['a', 60], ['b', 15]])
  assert.deepEqual(byAccount.map((r) => [r.uid, r.cachedTokens]), [['a', 60], ['b', 15]])
  const m = byModel[0]
  assert.deepEqual([m.requests, m.inputTokens, m.outputTokens, m.cachedTokens, m.credits], [3, 300, 30, 75, 0.75])
})

test('旧日账补列可重复执行，异常缓存不享受折扣，重启补账不丢已知命中', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  sql.exec('DROP TRIGGER apply_request_usage_v4')
  sql.exec('ALTER TABLE credit_usage_daily DROP COLUMN cached_tokens')
  sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens) VALUES ('2026-12-28', ?, 'a', 1, 150)`, model)
  migrate(sql)
  for (const [id, cachedTokens] of [35, 101, -5, 0.5].entries()) {
    appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', {
      id: String(id), uid: 'a', model, time: midnight, inputTokens: 100, cachedTokens,
    })
  }
  migrate(sql)
  const { byModel } = queryCreditsPeriodSummary(sql, 'cn', { untilDay: '2026-12-29', trendGranularity: 'day' })
  assert.deepEqual(byModel.map((m) => [m.requests, m.inputTokens, m.cachedTokens]), [[5, 550, 35]])
})

test('非法计数不抵消已记用量，网关、明细、各聚合维度与 SQLite 口径一致', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  const state = emptyUsageState()
  const write = (input: number, output: number, cached: number) => {
    recordUsageInto(state, { at: midnight, model, uid: 'a', input, output, cached, ms: 1, ok: true })
    appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn',
      { time: midnight, model, uid: 'a', inputTokens: input, outputTokens: output, cachedTokens: cached })
  }
  write(100, 9, 80)
  for (const bad of [-30, 2.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    write(bad, bad, 20)
    assert.equal(includedCachedTokens({ prompt_tokens: bad, cached_tokens: 1 }), 0)
    for (const stream of [true, false]) {
      const billed: unknown[] = []
      const response = await streamResponse(segment('stop', {
        prompt_tokens: bad, prompt_tokens_details: { cached_tokens: 20 }, completion_tokens: 9,
      }), {
        onFirstChunk() {}, onError: (message) => assert.fail(message),
        onFinish: (tokens, _, cached) => billed.push({ tokens, cached }),
      }, stream ? undefined : { model })
      await response.text()
      assert.deepEqual(billed, [{ tokens: { input: 0, output: 9 }, cached: undefined }])
    }
  }
  write(10, 4, 11)
  const usage = summarizeUsageState(state, 1, midnight)
  assert.deepEqual([usage.inputTokens, usage.outputTokens], [110, 13])
  for (const r of [...usage.byModel, ...usage.byAccount]) assert.deepEqual([r.input, r.output, r.cached], [110, 13, 80])
  for (const r of [...usage.byHour, ...usage.byDay]) assert.deepEqual([r.input, r.output], [110, 13])
  for (const r of state.ring.slice(1, -1)) assert.deepEqual([r.input, r.output, r.cached], [0, 0, 0])
  const { byModel } = queryCreditsPeriodSummary(sql, 'cn', { untilDay: '2026-12-29', trendGranularity: 'day' })
  assert.deepEqual(byModel.map(r => [r.requests, r.inputTokens, r.outputTokens, r.cachedTokens]), [[8, 110, 13, 80]])
})

test('导入明细先补缓存，重启、重复补账和撤销导入均保留新请求的命中', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  const row = { model, uid: 'a', time: midnight, inputTokens: 100 }
  const summary = () => queryCreditsPeriodSummary(sql, 'cn', { untilDay: '2026-12-29', trendGranularity: 'day' })
    .byModel.map(r => [r.inputTokens, r.cachedTokens])
  assert.deepEqual(summary(), [])
  insertRequestLog(sql, 'cn', { ...row, id: 'import', cachedTokens: 75 })
  assert.deepEqual(summary(), [[100, 75]])
  appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id: 'new', cachedTokens: 30 })
  assert.deepEqual(summary(), [[200, 105]])
  migrate(sql)
  sql.exec("DELETE FROM request_logs WHERE id = 'new'")
  appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id: 'import', status: 500 })
  assert.deepEqual(summary(), [[100, 30]])
})

test('旧触发器和已完成的掩码迁移不阻止缓存补账，畸形明细不打折', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'usage_accounting_migrated_v2', ?)", midnight)
  sql.exec('DROP TRIGGER IF EXISTS apply_request_usage_v2')
  sql.exec(`CREATE TRIGGER apply_request_usage_v2 INSTEAD OF INSERT ON request_usage_migration
            BEGIN SELECT RAISE(ABORT, '旧触发器不得再执行'); END`)
  const payloads = ['{"cachedTokens":75}', '{', '{}', '{"cachedTokens":"10"}', '{"cachedTokens":true}',
    '{"cachedTokens":101}', '{"cachedTokens":-1}', '{"cachedTokens":2.5}']
  for (const [i, payload] of payloads.entries()) {
    sql.exec(`INSERT INTO request_logs (id, model, uid, time, input_tokens, payload, usage_accounted)
              VALUES (?, ?, 'a', ?, 100, ?, ?)`, String(i), model, midnight, payload, i === 1 ? 1 : 15)
  }
  sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, updated_at)
            VALUES ('2026-12-29', ?, 'a', ?, ?, ?)`, model, payloads.length, 100 * payloads.length, midnight)
  migrate(sql)
  migrate(sql)
  assert.equal(sql.exec("SELECT usage_accounted FROM request_logs WHERE id='1'").one().usage_accounted, 1)
  assert.equal(sql.exec('SELECT cached_tokens FROM credit_usage_daily').one().cached_tokens, 75)
  for (const i of [1, 3, 4, 5, 6, 7]) {
    appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { id: String(i), time: midnight, status: 500 })
  }
  assert.equal(sql.exec('SELECT cached_tokens FROM credit_usage_daily').one().cached_tokens, 75)
})

test('五项旧补差升级后只撤销缓存差额，保留被裁剪记录和新请求的命中', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  sql.exec("INSERT INTO credit_ledger_meta VALUES ('cn', 'usage_accounting_migrated_v2', ?)", midnight)
  sql.exec(`INSERT INTO request_logs (id, model, uid, time, input_tokens, payload, usage_accounted)
            VALUES ('old', ?, 'a', ?, 100, '{"cachedTokens":75}', 16)`, model, midnight)
  sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, cached_tokens, usage_topup)
            VALUES ('2026-12-29', ?, 'a', 2, 200, 30, '{"floor":[1,0,0,100,0],"extra":[1,0,0,100,0]}')`, model)
  migrate(sql)
  const read = () => queryCreditsPeriodSummary({ exec: sql.exec.bind(sql) } as SqlStorage,
    'cn', { untilDay: '2026-12-29', trendGranularity: 'day' }).byModel.map(r => [r.requests, r.inputTokens, r.cachedTokens])
  assert.deepEqual(read(), [[2, 200, 75]])
  const row = { model, uid: 'a', time: midnight }
  appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id: 'new', inputTokens: 100, cachedTokens: 20 })
  sql.exec("DELETE FROM request_logs WHERE id='new'")
  assert.deepEqual(read(), [[3, 300, 95]])
  appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id: 'old', status: 500 })
  assert.deepEqual(read(), [[2, 200, 50]])
})

test('未带换行的完整末帧也能将先前的缓存命中更正为零', async () => {
  const raw = 'data: {"choices":[],"usage":{"prompt_tokens":100,"cached_tokens":30}}\n\n' +
    'data: {"choices":[],"usage":{"cached_tokens":0,"completion_tokens":9}}'
  const billed: unknown[] = []
  const response = await streamResponse(new Response(raw).body!, {
    onFirstChunk() {}, onError: (message) => assert.fail(message),
    onFinish: (tokens, _, cached) => billed.push([tokens, cached]),
  })
  assert.match(await response.text(), /"cached_tokens":0/)
  assert.deepEqual(billed, [[{ input: 100, output: 9 }, 0]])
})

test('首段明确上报零命中，末段无缓存明细时记账仍保留零', async () => {
  const body = wrapContinuationStream(segment('length', { prompt_tokens: 100, cached_tokens: 0, completion_tokens: 6 }), {
    requestBody: {},
    openNextSegment: async () => segment('stop', { prompt_tokens: 120, completion_tokens: 3 }),
  })
  const billed: unknown[] = []
  const response = await streamResponse(body, {
    onFirstChunk() {}, onError: (message) => assert.fail(message),
    onFinish: (tokens, _, cached) => billed.push([tokens, cached]),
  })
  const raw = await response.text()
  assert.deepEqual(billed, [[{ input: 220, output: 9 }, 0]])
  assert.doesNotMatch(raw, /_flr_billed_|cached_tokens/)
})

test('缓存各别名在覆盖前按含缓存输入校验，非法值不遮挡同帧合法值和零值', () => {
  const first = { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } }
  for (const key of ['prompt_cache_hit_tokens', 'cached_tokens', 'cache_read_input_tokens', 'cache_read_tokens']) {
    for (const patch of [{ [key]: 101 }, { input_tokens_details: { [key]: 101 } },
      { prompt_tokens_details: { [key]: 101 } }]) {
      assert.deepEqual(mergeUsageObjects(first, patch), first)
    }
  }
  assert.equal(includedCachedTokens(mergeUsageObjects(first, {
    prompt_tokens_details: { cached_tokens: 101 }, input_tokens_details: { cached_tokens: 30 },
  })), 30)
  assert.equal(includedCachedTokens(mergeUsageObjects(first, {
    prompt_cache_hit_tokens: 101, cached_tokens: 0,
  })), 0)
  assert.equal(includedCachedTokens(mergeUsageObjects(first, { prompt_tokens: 150, cached_tokens: 140 })), 140)
  assert.deepEqual(mergeUsageObjects({ input_tokens_details: { cached_tokens: 101 } }, { input_tokens: 100 }),
    { input_tokens: 100 })
  const native = { input_tokens: 2, cache_read_input_tokens: 40 }
  assert.deepEqual(toAnthropicUsage(mergeUsageObjects(native, { input_tokens_details: { cached_tokens: 50 } })),
    { input_tokens: 2, cache_read_input_tokens: 50, output_tokens: 0 })
})

for (const stream of [true, false]) {
  test(`${stream ? '流式' : '非流式'}拒绝越界命中，保留有效记账与 Messages 的未命中输入`, async () => {
    const body = segment('stop', {
      prompt_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 400_000 }, completion_tokens: 10,
    }, { input_tokens_details: { cached_tokens: 1_000_001 }, credits: 0.25 })
    const billed: unknown[] = []
    const response = await streamResponse(body, {
      onFirstChunk() {}, onError: message => assert.fail(message),
      onFinish: (tokens, credit, cached) => billed.push([tokens, cached, credit]),
    }, stream ? undefined : { model })
    const raw = await response.text()
    assert.deepEqual(billed, [[{ input: 1_000_000, output: 10 }, 400_000, 0.25]])
    assert.doesNotMatch(raw, /1000001/)
    const { usage } = stream ? aggregateSse(raw, { model, now: 1 }) : JSON.parse(raw)
    assert.equal(estimateModelOfficialCostUsd('gpt-4o', usage.prompt_tokens, usage.completion_tokens,
      includedCachedTokens(usage)), 2.0001)
    assert.deepEqual(toAnthropicUsage(usage), { input_tokens: 600_000, cache_read_input_tokens: 400_000, output_tokens: 10 })
  })
}

test('直出用量帧清除非法计数，保留零命中、小数积分和同帧有效明细', async () => {
  const body = segment('stop', { prompt_tokens: 100, cached_tokens: 40 }, {
    prompt_tokens: -1, completion_tokens: 0.5, total_tokens: Number.MAX_SAFE_INTEGER + 1,
    prompt_tokens_details: { cached_tokens: 0, audio_tokens: -2 },
    completion_tokens_details: { reasoning_tokens: -3 }, credits: 0.125,
  })
  const billed: unknown[] = []
  const response = await streamResponse(body, {
    onFirstChunk() {}, onError: message => assert.fail(message),
    onFinish: (tokens, credit, cached) => billed.push([tokens, cached, credit]),
  })
  const raw = await response.text()
  const tail = raw.split('\n').filter(line => line.includes('"usage"')).at(-1)!
  assert.deepEqual(JSON.parse(tail.slice(6)).usage, { prompt_tokens_details: { cached_tokens: 0 }, credits: 0.125 })
  assert.deepEqual(billed, [[{ input: 100, output: 0 }, 0, 0.125]])
})

test('直出首个 DONE 立即释放上游，忽略同块与后续块的尾帧', async () => {
  const start = 'data: {"choices":[],"usage":{"prompt_tokens":100,"cached_tokens":40,"completion_tokens":9}}\n\ndata: [DONE]\n\n'
  const tail = 'data: {"choices":[],"usage":{"prompt_tokens":75,"completion_tokens":2}}'
  for (const chunks of [[start + tail], [start, tail], [start + tail + '\n\ndata: [DONE]\n\n']]) {
    let cancelled = false
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift()
        if (chunk) controller.enqueue(new TextEncoder().encode(chunk))
        else controller.close()
      },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    const billed: unknown[] = []
    const response = await streamResponse(source, {
      onFirstChunk() {}, onError: message => assert.fail(message),
      onFinish: (tokens, _, cached) => billed.push([tokens, cached]),
    })
    const raw = await response.text()
    assert.deepEqual(billed, [[{ input: 100, output: 9 }, 40]])
    assert.equal(raw.slice(raw.indexOf('[DONE]')), '[DONE]\n\n')
    assert.ok(cancelled)
    assert.equal(source.locked, false)
  }
})

test('分批恢复明细时穿插汇总不改变缓存补差，撤销保留旧账下界与新请求', (t) => {
  for (const queryBetween of [true, false]) {
    for (const floor of [0, 15]) {
      const db = new DatabaseSync(':memory:')
      t.after(() => db.close())
      const sql = new NodeSqlStorage(db) as unknown as SqlStorage
      migrate(sql)
      const row = { model, uid: 'a', time: midnight, inputTokens: 100 }
      const write = (id: string, cachedTokens: number, status = 200) =>
        appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id, cachedTokens, status })
      const read = () => queryCreditsPeriodSummary({ exec: sql.exec.bind(sql) } as SqlStorage, 'cn',
        { untilDay: '2026-12-29', trendGranularity: 'day' }).byModel[0].cachedTokens ?? 0
      write('a', 0)
      write('b', 0)
      write('c', floor)
      sql.exec('DELETE FROM request_logs')
      insertRequestLog(sql, 'cn', { ...row, id: 'a', cachedTokens: 0 })
      if (queryBetween) assert.equal(read(), floor)
      insertRequestLog(sql, 'cn', { ...row, id: 'b', cachedTokens: 40 })
      assert.equal(read(), 40)
      assert.equal(read(), 40)
      write('b', 0, 500)
      assert.equal(read(), floor)
      write('new', 20)
      sql.exec("DELETE FROM request_logs WHERE id='new'")
      insertRequestLog(sql, 'cn', { ...row, id: 'c', cachedTokens: 60 })
      assert.equal(read(), 60)
      assert.equal(read(), 60)
      write('c', 0, 500)
      assert.equal(read(), floor + 20)
    }
  }
})

test('连续两笔非零缓存补差累加回冲额度，重复查询不放大额度', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = new NodeSqlStorage(db) as unknown as SqlStorage
  migrate(sql)
  const row = { model, uid: 'a', time: midnight, inputTokens: 100 }
  sql.exec(`INSERT INTO credit_usage_daily (day, model, uid, requests, input_tokens, cached_tokens, updated_at)
    VALUES ('2026-12-29', ?, 'a', 3, 300, 10, ?)`, model, midnight + 100)
  const check = (cached: number, extra: number) => {
    for (let i = 0; i < 2; i++) {
      queryCreditsPeriodSummary({ exec: sql.exec.bind(sql) } as SqlStorage, 'cn',
        { untilDay: '2026-12-29', trendGranularity: 'day' })
      const ledger = sql.exec(`SELECT cached_tokens AS cached, json_extract(usage_topup, '$.floor[5]') AS floor,
        json_extract(usage_topup, '$.extra[5]') AS extra FROM credit_usage_daily`).one()
      assert.deepEqual([ledger.cached, ledger.floor, ledger.extra], [cached, 10, extra])
    }
  }
  insertRequestLog(sql, 'cn', { ...row, id: 'a', cachedTokens: 30 })
  check(30, 20)
  insertRequestLog(sql, 'cn', { ...row, id: 'b', cachedTokens: 40 })
  check(70, 60)
  appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id: 'b', status: 500 })
  check(30, 20)
  appendRequestLogWithUsage({ sql } as DurableObjectStorage, 'cn', { ...row, id: 'a', status: 500 })
  check(10, 0)
})
