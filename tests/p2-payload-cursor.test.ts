import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  cleanupToolPairing, mergeAdjacentToolCalls, normalizeResponseFormatSchema, normalizeToolParameters,
  normalizeTools, prepareChatBody, reorderEarlyToolResults, scrubToolArguments,
} from '../src/gateway/payload.ts'
import {
  AUTH_LIMIT_CONSTANTS, authBlocked, noteAuthFailure, noteAuthSuccess, resetAuthLimiter,
} from '../src/gateway/inbound-limit.ts'
import { configureThrottle, resetThrottle, throttleParams, throttleUpstream } from '../src/gateway/throttle.ts'
import { estimateCost, estimateCreditsPer100MTokens, summarizeCost } from '../src/gateway/cost-estimate.ts'
import {
  checkQuota, defaultApiKeyLimits, emptyApiKeyUsage, hashApiKey, ipAllowed, ipMatchesRule, isIpLiteral,
  isWindowExpired, modelAllowed, normalizeApiKeyLimits, resetUsageWindow,
} from '../src/store/apikeys.ts'

function call(id: string) {
  return { id, type: 'function', function: { name: 'run', arguments: '{}' } }
}

function declaration(...ids: string[]) {
  return { role: 'assistant', tool_calls: ids.map(call) }
}

function result(id: string, i: number) {
  return { role: 'tool', tool_call_id: id, content: String(i) }
}

type Message = { role: string; tool_calls?: { id: string }[]; tool_call_id?: string; content?: string }

// 小规模差分的独立判据。逐条搜索最早可用声明，按目的位置插入，不使用生产代码的游标。
function referenceOrder(messages: Message[]): Message[] {
  const slots: { id: string; position: number; used: boolean }[] = []
  messages.forEach((m, position) => {
    if (m.role !== 'assistant') return
    for (const { id } of m.tool_calls!) {
      if (id !== '') slots.push({ id, position, used: false })
    }
  })
  const moved = new Map<number, number>()
  messages.forEach((m, i) => {
    if (m.role !== 'tool') return
    const available = (slot: typeof slots[number]) => !slot.used && slot.id === m.tool_call_id
    const match = slots.find((slot) => slot.position < i && available(slot))
      ?? slots.find((slot) => slot.position > i && available(slot))
    if (match === undefined) return
    match.used = true
    if (match.position > i) moved.set(i, match.position)
  })
  if (moved.size === 0) return messages
  const order = messages.map((_, i) => i).filter((i) => !moved.has(i))
  // 倒序插入，插入点在已存在的本批连续结果之后。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const target = moved.get(i)
    if (target === undefined) continue
    let end = order.indexOf(target) + 1
    while (end < order.length && messages[order[end]!]!.role === 'tool' && !moved.has(order[end]!)) end += 1
    order.splice(end, 0, i)
  }
  return order.map((i) => messages[i]!)
}

test('重复 ID、同批多槽、孤儿和乱序结果与逐槽搜索的参考实现一致', () => {
  let seed = 137
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % n
  }
  const id = () => ['a', 'a', 'b', 'constructor', '__proto__', ''][pick(6)]!
  for (let round = 0; round < 180; round += 1) {
    const history = Array.from({ length: 100 + pick(100) }, (_, i) => {
      const kind = pick(10)
      if (kind < 3) return declaration(...Array.from({ length: 1 + pick(3) }, id))
      if (kind < 8) return result(kind === 7 ? 'orphan' : id(), i)
      return { role: 'user', content: String(i) }
    })
    const expected = referenceOrder(history)
    const actual = reorderEarlyToolResults(history)
    assert.equal(actual === history, expected === history)
    assert.equal(actual.length, expected.length)
    expected.forEach((item, i) => assert.equal(actual[i], item, 'round=' + round + ', i=' + i))
  }
})

// 在同步调用内计数 for-of 和展开实际访问的数组元素。旧版反复扫描已占槽位和复制前缀均会超标。
// 不使用毫秒阈值，避免 CI 负载影响复杂度断言。
function countIterations(run: () => void): number {
  const iterator = Array.prototype[Symbol.iterator]
  let visits = 0
  Array.prototype[Symbol.iterator] = function* (): Generator<unknown, undefined> {
    const it = iterator.call(this)
    for (let step = it.next(); !step.done; step = it.next()) {
      visits += 1
      yield step.value
    }
    return undefined
  }
  try {
    run()
  } finally {
    Array.prototype[Symbol.iterator] = iterator
  }
  return visits
}

test('4096 个同 ID 槽的顺序、全部早到及超额结果均只需线性迭代', () => {
  const n = 4096
  const declarations = Array.from({ length: n }, () => declaration('shared'))
  const results = declarations.map((_, i) => result('shared', i))
  const ordered = declarations.flatMap((d, i) => [d, results[i]!])
  const excess = results.map((_, i) => result('shared', n + i))
  const early = [...results, ...declarations]
  for (const input of [ordered, early, [...ordered, ...excess]]) {
    let output: unknown[]
    const visits = countIterations(() => { output = reorderEarlyToolResults(input) })
    assert.ok(visits <= 8 * input.length, '数组元素访问次数 ' + visits)
    if (input === early) assert.deepEqual(output!, ordered)
    else assert.equal(output!, input)
  }
})

test('两万轮复用 call_id，早到与正常结果逐条归位且完整配对幂等', () => {
  const history = []
  const expected = []
  for (let i = 0; i < 20_000; i += 1) {
    const d = declaration('call_0')
    const r = result('call_0', i)
    history.push(i % 2 === 0 ? r : d, i % 2 === 0 ? d : r)
    expected.push(d, r)
  }
  const output = cleanupToolPairing(history)
  assert.deepEqual(output, expected)
  assert.equal(cleanupToolPairing(output), output)
})

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTree(child)
    Object.freeze(value)
  }
  return value
}

test('连续拆分的调用只追加到副本，保留中间正文及思考顺序', () => {
  const messages: Message[] = Array.from({ length: 3000 }, (_, i) =>
    ({ ...declaration(String(i)), reasoning_content: String(i) }))
  messages.splice(1450, 0, { role: 'assistant', content: 'summary' })
  freezeTree(messages)
  let merged: unknown[]
  const visits = countIterations(() => { merged = mergeAdjacentToolCalls(messages) })
  assert.ok(visits <= 5 * messages.length, '合并访问次数 ' + visits)
  assert.equal(merged!.length, 1)
  const item = merged![0] as Message & { reasoning_content: string }
  assert.equal(item.content, 'summary')
  assert.deepEqual(item.tool_calls, messages.flatMap((m) => m.tool_calls ?? []))
  assert.equal(item.reasoning_content, Array.from({ length: 3000 }, (_, i) => i).join('\n'))
})

test('跨批剪孤儿和批内去重时，保留每批首个匹配及插队消息的原始顺序', () => {
  const input = freezeTree([
    result('unused', 0), declaration('x', 'x', 'lost'), { role: 'user', content: 'gap' },
    result('x', 1), result('x', 2), declaration('y', 'missing', 'z'), result('y', 3),
    { role: 'user', content: 'gap2' }, result('z', 4), { role: 'user', content: 'end' },
  ])
  const output = cleanupToolPairing(input)
  assert.deepEqual(output, [
    declaration('x'), result('x', 1), input[2], declaration('y', 'z'),
    result('y', 3), result('z', 4), input[7], input[9],
  ])
  assert.equal(cleanupToolPairing(output), output)
})

test('Schema 按路径复制，合法兄弟与数据字面量复用，依赖、组合和特殊键修复后幂等', () => {
  const literal = { type: 'int', required: ['  '], values: [null, { items: 'raw' }] }
  const stable = { type: 'string', default: literal }
  const schema = freezeTree({
    type: 'object',
    properties: {
      stable, ['__proto__']: { type: 'int', minimum: '2', exclusiveMinimum: true },
      arr: { items: [false, { type: 'str', minLength: '3' }] },
      nested: { type: 'constructor', enum: ['x'] },
    },
    patternProperties: { ['__proto__']: { type: 'bool' }, 'x\\_y': stable },
    dependentRequired: { a: ['stable', '', 2], b: false },
    dependencies: { node: { type: 'dict' }, ids: [null, 'stable'], flag: true },
    allOf: [stable, { type: 'int' }, null, false],
    additionalProperties: { type: 'str' },
    required: [' stable ', 'x', '', 'stable'],
    examples: [literal],
  })
  const fixed = normalizeToolParameters(schema)
  assert.notEqual(fixed, schema)
  const props = fixed.properties as Record<string, unknown>
  assert.equal(props.stable, stable)
  assert.equal(fixed.examples, schema.examples)
  assert.deepEqual(props.__proto__, { type: 'integer', exclusiveMinimum: 2 })
  assert.deepEqual(props.arr, { items: { type: 'string', minLength: 3 } })
  assert.deepEqual(props.nested, { type: 'string', enum: ['x'] })
  assert.deepEqual(fixed.patternProperties, { ['__proto__']: { type: 'boolean' }, x_y: stable })
  assert.deepEqual(fixed.dependentRequired, { a: ['stable'] })
  assert.deepEqual(fixed.dependencies, { node: { type: 'object', properties: {} }, ids: ['stable'], flag: true })
  assert.deepEqual(fixed.allOf, [stable, { type: 'integer' }, false])
  assert.deepEqual(fixed.additionalProperties, { type: 'string' })
  assert.deepEqual(fixed.required, ['stable', 'x'])
  assert.equal(normalizeToolParameters(freezeTree(fixed)), fixed)
  const body = { response_format: { type: 'json_schema', json_schema: { schema } } }
  assert.equal(normalizeResponseFormatSchema(body), true)
  assert.deepEqual(body.response_format.json_schema.schema, fixed)
  assert.equal(normalizeResponseFormatSchema(body), false)
  const tools = freezeTree([{ type: 'function', function: { name: 'f', parameters: fixed } }])
  const clean = { tools }
  assert.equal(normalizeTools(clean), false)
  assert.equal(clean.tools, tools)
})

test('整条出站管线可重复处理深冻结输入，改写记录与序列化结果稳定', () => {
  const input = freezeTree({
    model: 'deepseek-v4.1-flash',
    reasoning: { effort: 'MAX', summary: 'auto' },
    thinking: { type: 'enabled', effort: 'MAX' },
    tools: [{ name: 'f', parameters: { properties: { x: { type: 'int' } } } }],
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'read this' }] },
      result('r', 1),
      { role: 'assistant', content: [{ type: 'text', text: 'You are a helpful assistant.\n\nhello' }],
        tool_calls: [{ id: 'r', function: { name: 'f', arguments: { x: 2 } } }] },
      { role: 'user', content: [{ type: 'text', text: '' }, { type: 'image_url', image_url: { url: 'data:,' } }] },
    ],
  })
  const before = JSON.stringify(input)
  const first = prepareChatBody(input)
  assert.equal(JSON.stringify(input), before)
  assert.deepEqual(prepareChatBody(input), first)
  assert.deepEqual(first.applied, [
    'stream=true', 'stream_options.include_usage', 'tools', 'reasoning_effort=xhigh',
    'fingerprint', 'tool-pairing', 'empty-text-pad', 'reasoning_content',
  ])
  const next = JSON.parse(first.body)
  assert.equal(next.messages[0].role, 'system')
  assert.equal(next.messages[1].content[0].text, 'hello')
  assert.equal(next.messages[1].tool_calls[0].function.arguments, '{"x":2}')
  assert.equal(next.messages[3].content[0].text, ' ')
  assert.deepEqual(prepareChatBody(next), { body: first.body, applied: [] })
})

test('长纯文本上下文只遍历一次消息再序列化，保持无改写输出', () => {
  const data = Array.from({ length: 5000 }, () => ({ role: 'user', content: 'ok' }))
  let reads = 0
  const messages = new Proxy(data, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1
      return Reflect.get(target, key, receiver)
    },
  })
  const prepared = prepareChatBody({ messages, stream: true, stream_options: { include_usage: false } })
  assert.deepEqual(prepared.applied, [])
  assert.equal(reads, 2 * data.length)
  assert.deepEqual(JSON.parse(prepared.body).messages, data)
})

test('工具参数脱敏保留自有 __proto__、空白、数值和数组', () => {
  const raw = '{"__proto__":{"items":[" workspace root ",123]},"other":true}'
  const fixed = scrubToolArguments(raw)
  assert.equal(fixed, '{"__proto__":{"items":[" workspace base ",123]},"other":true}')
  assert.equal(scrubToolArguments(fixed), fixed)
})

test('对象工具参数首次序列化即规范化，独立配对接口保持序列化语义', () => {
  const args = { paths: [' workspace root ', 3] }
  const messages = freezeTree([
    { role: 'assistant', tool_calls: [{ id: 'obj', function: { name: 'f', arguments: args } }] },
    result('obj', 1),
  ])
  const paired = cleanupToolPairing(messages)
  assert.deepEqual(paired[0], {
    role: 'assistant', tool_calls: [{ id: 'obj', function: { name: 'f', arguments: JSON.stringify(args) } }],
  })
  const first = prepareChatBody({ messages, stream: true, stream_options: { include_usage: true } })
  assert.deepEqual(first.applied, ['fingerprint', 'tool-pairing'])
  const next = JSON.parse(first.body)
  assert.equal(next.messages[0].tool_calls[0].function.arguments, '{"paths":[" workspace base ",3]}')
  assert.deepEqual(prepareChatBody(next), { body: first.body, applied: [] })
})

const { WINDOW_MS, MAX_FAILURES } = AUTH_LIMIT_CONSTANTS

function failRepeatedly(ip: string, at: number, count: number = MAX_FAILURES) {
  for (let i = 0; i < count; i += 1) noteAuthFailure(ip, at)
}

test('鉴权窗口左开右闭，恰好一分钟释放最早记录，成功清账且空来源不计', () => {
  resetAuthLimiter()
  failRepeatedly('', 0)
  assert.equal(authBlocked('', 0).limited, false)
  noteAuthFailure('a', 100)
  failRepeatedly('a', 200, MAX_FAILURES - 2)
  assert.equal(authBlocked('a', 200).limited, false)
  noteAuthFailure('a', 200)
  assert.deepEqual(authBlocked('a', 200), { limited: true, retryAfterMs: WINDOW_MS - 100 })
  assert.deepEqual(authBlocked('a', WINDOW_MS + 99), { limited: true, retryAfterMs: 1000 })
  assert.deepEqual(authBlocked('a', WINDOW_MS + 100), { limited: false, retryAfterMs: 0 })
  noteAuthFailure('a', WINDOW_MS + 100)
  assert.equal(authBlocked('a', WINDOW_MS + 100).limited, true)
  noteAuthSuccess('a')
  assert.equal(authBlocked('a', WINDOW_MS + 100).limited, false)
  failRepeatedly('a', WINDOW_MS + 101, MAX_FAILURES - 1)
  noteAuthSuccess('a')
  noteAuthFailure('a', WINDOW_MS + 102)
  assert.equal(authBlocked('a', WINDOW_MS + 102).limited, false)
})

// 仅同步观察带测试前缀的写入，立刻恢复原方法，不给生产模块加可读取鉴权状态的公开接口。
function observeTables(run: () => void) {
  const tables = new Set<Map<string, unknown>>()
  const set = Map.prototype.set
  Map.prototype.set = function (key, value) {
    if (typeof key === 'string' && key.startsWith('p2:')) tables.add(this)
    return set.call(this, key, value)
  }
  try {
    run()
  } finally {
    Map.prototype.set = set
  }
  return () => Array.from(tables).reduce((sum, table) => sum + table.size, 0)
}

test('并发超额失败以最近 30 条判定解封，过期 IP 在其他请求到达时回收', () => {
  resetAuthLimiter()
  const size = observeTables(() => {
    failRepeatedly('p2:busy', 0, 100_000)
    failRepeatedly('p2:busy', 5000)
    noteAuthFailure('p2:one', 5001)
  })
  assert.equal(size(), 2)
  assert.deepEqual(authBlocked('p2:busy', 5001), { limited: true, retryAfterMs: WINDOW_MS - 1 })
  assert.equal(authBlocked('p2:busy', WINDOW_MS).limited, true)
  authBlocked('other', WINDOW_MS + 5000)
  assert.equal(size(), 1)
  authBlocked('other', WINDOW_MS + 5001)
  assert.equal(size(), 0)
})

test('IP 总数硬上限 10000，新增零星失败不清除已封锁来源', () => {
  resetAuthLimiter()
  const size = observeTables(() => {
    failRepeatedly('p2:locked', 0)
    for (let i = 0; i < 12_000; i += 1) noteAuthFailure('p2:' + i, 1)
  })
  assert.equal(size(), 10_000)
  assert.equal(authBlocked('p2:locked', 1).limited, true)
  failRepeatedly('p2:11999', 2, MAX_FAILURES - 1)
  assert.equal(authBlocked('p2:11999', 2).limited, true)
  noteAuthFailure('p2:new', WINDOW_MS + 2)
  assert.equal(size(), 1)
  resetAuthLimiter()
  assert.equal(size(), 0)
})

test('出站限速仅作用于指定供应商，显式关闭和纯抖动不占预约槽位', async (t: TestContext) => {
  resetThrottle()
  configureThrottle({ qps: Infinity, jitterMs: NaN })
  assert.deepEqual(throttleParams(), { qps: 0, jitterMs: 0 })
  configureThrottle({ qps: 2, jitterMs: 0 })
  t.mock.method(Math, 'random', () => 0.5)
  const waits: number[] = []
  const sleep = async (ms: number) => { waits.push(ms) }
  const noClock = () => assert.fail('不应取时钟')
  await throttleUpstream('p2:uid', sleep, noClock, 'other')
  await throttleUpstream('p2:uid', sleep, noClock, 'buddy', { qps: 0, jitterMs: 0 })
  await throttleUpstream('p2:uid', sleep, noClock, 'buddy', { qps: NaN, jitterMs: Infinity })
  await throttleUpstream('p2:uid', sleep, noClock, 'buddy', { qps: 0, jitterMs: 80 })
  await throttleUpstream('p2:uid', sleep, () => 0, 'buddy')
  await throttleUpstream('p2:uid', sleep, () => 100, 'buddy', { qps: 4, jitterMs: 50 })
  await throttleUpstream('p2:uid', sleep, () => 100, 'buddy')
  assert.deepEqual(waits, [40, 175, 675])
})

test('出站预约最多保留 4096 个账号，清理空闲记录时保留跨分钟预约与低 QPS', async () => {
  resetThrottle()
  const waits: number[] = []
  const sleep = async (ms: number) => { waits.push(ms) }
  let time = 0
  const reserve = (uid: string, qps: number) =>
    throttleUpstream('p2:' + uid, sleep, () => time, 'workbuddy', { qps, jitterMs: 0 })
  const tasks: Promise<void>[] = []
  const size = observeTables(() => {
    tasks.push(reserve('hot', 0.005), reserve('hot', 0.005))
    for (let i = 0; i < 6000; i += 1) tasks.push(reserve(String(i), 10))
    tasks.push(reserve('slow', 0.005))
  })
  await Promise.all(tasks)
  assert.equal(size(), 4096)
  time = 60_000
  await reserve('hot', 0.005)
  await reserve('slow', 0.005)
  assert.deepEqual(waits, [200_000, 340_000, 140_000])
  assert.equal(size(), 2)
  time = 600_000
  await reserve('fresh', 10)
  assert.equal(size(), 1)
  resetThrottle()
  assert.equal(size(), 0)
})

test('费用汇总每行用量只读取一次，区分未知、免费、单项溢出和总额溢出', () => {
  let reads = 0
  const usage = { get input() { reads += 1; return 3 }, get output() { reads += 1; return 4 } }
  const max = Number.MAX_VALUE
  const summary = summarizeCost([
    { usage, priceFactor: 2 },
    { usage: { input: 5, output: 0 }, priceFactor: 0 },
    { usage: { input: 1, output: 2 }, priceFactor: undefined },
    { usage: { input: max, output: 0 }, priceFactor: 2 },
  ])
  assert.equal(reads, 2)
  assert.deepEqual(summary, { input: 8, output: 4, amount: 14, entries: 2, skipped: 2, comparable: true })
  assert.equal(estimateCost({ input: max, output: max }, 0).amount, 0)
  assert.equal(estimateCost({ input: max, output: 0 }, 2).comparable, false)
  const row = { usage: { input: 1, output: 0 }, priceFactor: max }
  assert.deepEqual(summarizeCost([row, row]), {
    input: 2, output: 0, amount: undefined, comparable: false, entries: 2, skipped: 0,
  })
  const huge = { usage: { input: max, output: 0 }, priceFactor: 0 }
  assert.deepEqual(summarizeCost([huge, huge]), {
    input: max, output: 0, amount: 0, comparable: true, entries: 1, skipped: 1,
  })
})

test('亿 Token 估算的实测阈值、免费优先级、校准溢出与原型同名供应商', () => {
  const estimate = estimateCreditsPer100MTokens
  const measuredByModel = { totalTokens: 50_000, deltaCredits: 2, creditsPer100M: 4000, windows: 2, requests: 5 }
  const options = { modelId: 'm', provider: ' Buddy ', priceFactor: 2, measuredByModel }
  assert.equal(estimate(options)?.source, 'measured')
  assert.equal(estimate({ ...options, priceFactor: 0 })?.source, 'free')
  assert.equal(estimate({ ...options, measuredByModel: { ...measuredByModel, totalTokens: 49_999 } })?.credits, 56_000)
  assert.equal(estimate({
    ...options, measuredProviderUnitRate: 700, measuredByModel: { ...measuredByModel, creditsPer100M: -1 },
  })?.credits, 1400)
  const unknown = { provider: '__proto__', modelId: 'm' }
  assert.equal(estimate(unknown), undefined)
  assert.equal(estimate({ ...unknown, priceFactor: 1 })?.credits, 10_000)
  assert.equal(estimate({ ...unknown, provider: 'constructor', priceFactor: 2 })?.credits, 20_000)
  assert.equal(estimate({ ...unknown, priceFactor: Number.MAX_VALUE }), undefined)
  assert.equal(estimate({ ...unknown, priceFactor: 2, measuredProviderUnitRate: Number.MAX_VALUE }), undefined)
})

test('IPv4 和 IPv6 的 /0、精确、部分字节及跨族边界', () => {
  for (const [ip, rule, expected] of [
    ['255.255.255.255', '0.0.0.0/0', true], ['0.0.0.0', '255.255.255.255/1', false],
    ['192.0.2.3', '192.0.2.2/31', true], ['192.0.2.3', '192.0.2.2/32', false],
    ['192.0.2.3', '192.0.2.3/32', true], ['192.0.2.3', '::/0', false],
    ['::', '0.0.0.0/0', false], ['ffff::1', '::/0', true], ['::', '::/128', true],
    ['2001:db8::1', '2001:0DB8:0:0:0:0:0:1', true],
    ['2001:db8:0:0:7fff::', '2001:db8::/65', true],
    ['2001:db8:0:0:8000::', '2001:db8::/65', false],
    ['::3', '::2/127', true], ['::3', '::2/128', false], ['fe80::1%eth0', 'fe80::/10', true],
  ] as const) assert.equal(ipMatchesRule(ip, rule), expected, ip + ' vs ' + rule)
  assert.equal(ipAllowed('', []), true)
  assert.equal(ipAllowed('', ['::/0']), false)
  assert.equal(ipAllowed('192.0.2.1', ['::/0', '192.0.2.0/24']), true)
})

test('非法地址、空前缀、非十进制及超长 CIDR 不得扩大白名单', () => {
  for (const bad of [
    '', '01.2.3.4', '1.2.3.', '256.0.0.1', '+1.2.3.4', '1.2.3.4 ', '::ffff:01.2.3.4',
    '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8::', '1:2:3:4::5:6:7:8', ':::1', '::1::',
    '::1%', '::1%a%b', '::1%zone/0', '2001:db8::g', '12345::',
  ]) {
    assert.equal(isIpLiteral(bad), false, bad)
    assert.equal(ipAllowed(bad, ['::/0', '0.0.0.0/0']), false, bad)
    assert.equal(ipMatchesRule('::1', bad + '/0'), false, bad)
  }
  for (const prefix of ['', ' ', ' 0', '0 ', '00', '+0', '-0', '-1', '0x0', '1e0', '0.0', '1/0', '129']) {
    assert.equal(ipMatchesRule('192.0.2.1', '192.0.2.1/' + prefix), false, prefix)
    assert.equal(ipMatchesRule('::1', '::1/' + prefix), false, prefix)
  }
  assert.equal(ipMatchesRule('192.0.2.1', '192.0.2.1/33'), false)
})

test('子密钥零窗口永不重置，整点过期，拒绝优先级和空模型语义不变', () => {
  const limits = normalizeApiKeyLimits({
    windowHours: '0', maxRequests: 2, maxTokens: 5, expiresAt: 100, allowedIps: [' 192.0.2.0/24 '],
    models: [' m ', '', null, 'p/n'],
  })
  assert.deepEqual(limits.models, ['m', 'p/n'])
  assert.equal(modelAllowed('p/m', limits.models), true)
  assert.equal(modelAllowed('q/n', limits.models), false)
  const usage = { ...emptyApiKeyUsage(), requests: 2, inputTokens: 4, outputTokens: 1, lastModel: 'm' }
  assert.equal(isWindowExpired(usage, limits, 100), false)
  const reset = resetUsageWindow(usage, 10)
  assert.equal(reset.lastModel, 'm')
  assert.equal(reset.requests, 0)
  assert.equal(isWindowExpired(reset, limits, 1e10), false)
  assert.equal(isWindowExpired(reset, defaultApiKeyLimits(), 86_400_009), false)
  assert.equal(isWindowExpired(reset, defaultApiKeyLimits(), 86_400_010), true)
  const record = { id: 'id', name: 'test', hash: '', prefix: '', createdAt: 0, lastUsedAt: 0, enabled: true, limits }
  const ip = '192.0.2.1'
  assert.deepEqual(checkQuota(record, reset, ip, '', 99), { ok: true })
  for (const [verdict, reason] of [
    [checkQuota({ ...record, enabled: false }, usage, '', 'x', 100), 'disabled'],
    [checkQuota(record, usage, '', 'x', 100), 'expired'],
    [checkQuota(record, usage, '', 'x', 99), 'ip'],
    [checkQuota(record, usage, ip, 'x', 99), 'model'],
    [checkQuota(record, usage, ip, 'p/m', 99), 'requests'],
    [checkQuota(record, { ...usage, requests: 1 }, ip, 'p/m', 99), 'tokens'],
  ] as const) {
    assert.equal(verdict.ok, false)
    if (!verdict.ok) assert.equal(verdict.reason, reason)
  }
})

test('SHA-256 按 UTF-8 编码并输出无填充 base64url，多次并发调用互不影响', async () => {
  const texts = ['abc', '', '示例', 'abc']
  const hashes = await Promise.all(texts.map(hashApiKey))
  for (const [i, text] of texts.entries()) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    const expected = btoa(Array.from(new Uint8Array(digest), (b) => String.fromCharCode(b)).join(''))
      .replaceAll('+', '-').replaceAll('/', '_').slice(0, -1)
    assert.equal(hashes[i], expected)
  }
})
