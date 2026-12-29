import { catpawProvider } from '../src/providers/catpaw.js'
import { clineProvider } from '../src/providers/cline.js'
import { extractCodeArtsBalance } from '../src/providers/codearts.js'
import { buildTraeV5Request, readTraeV5Events } from '../src/providers/trae-v5.js'
import { ProviderError, type ProviderCredential } from '../src/providers/types.js'
import { dailyCheckin, isCheckinSecurityBlockedError } from '../src/upstream/checkin.js'
import { UpstreamError } from '../src/upstream/client.js'

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function credential(provider: string): ProviderCredential {
  return { provider, uid: 'offline', accessToken: 'offline', refreshToken: '', expiresAt: 0, nickname: '', extras: {} }
}

const encoder = new TextEncoder()
const messages = [{ role: 'user', content: '查询天气' }]
const tools = [{ type: 'function', function: { name: 'weather', parameters: { type: 'object' } } }]

function catPawChat(body: string | ReadableStream<Uint8Array>, options: Record<string, unknown> = { tools }): Promise<Response> {
  globalThis.fetch = async (input) => {
    if (String(input).endsWith('/round') || String(input).endsWith('/event')) return Response.json({ code: 0 })
    assert(String(input).endsWith('/turn'), '出现意外的妙手请求')
    return new Response(body)
  }
  return catpawProvider.chat(credential('catpaw'), {
    model: 'longcat-2.0', body: { messages, ...options }, signal: new AbortController().signal,
  })
}

async function catPawFrames(res: Response) {
  const lines = (await res.text()).trim().split('\n\n')
  assert(lines.pop() === 'data: [DONE]', '缺少结束帧')
  return lines.map((line) => JSON.parse(line.slice(5)))
}

function catPawWire(...blocks: Record<string, unknown>[]): string {
  return blocks.map((block) => `data: ${JSON.stringify({ message: { content: [block] } })}\n\n`).join('')
}

const textBlock = (text: string) => ({ type: 'text', text })
const weatherCall = { name: 'weather', arguments: { city: '北京' } }
const proposal = JSON.stringify({ tool_calls: [weatherCall] })

async function expectEmptyCatPaw(wire: string) {
  const result = await catPawChat(wire).catch((error: unknown) => error)
  assert(result instanceof ProviderError && result.httpStatus === 502 && result.retryable,
    `空流应在返回响应前抛出可重试的 502，输入为 ${JSON.stringify(wire)}`)
  assert(result.message.includes('妙手 SSE 流结束'), '应命中原有空流错误')
}

const checkin = () => dailyCheckin(credential('buddy'), {} as Parameters<typeof dailyCheckin>[1], { retryDelayMs: 0 })

async function expectCheckinError(body: string | null, status = body === null ? 204 : 200) {
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    return new Response(body, { status })
  }
  const result = await checkin().catch((error: unknown) => error)
  assert(result instanceof UpstreamError && result.httpStatus === status, `应拒绝签到响应 ${body}`)
  assert(requests === 1, `不应重放签到请求，响应为 ${body}`)
  return result
}

const cases = {
  async 'TRAE v5 到达第十轮后不再请求下一轮，正常终帧仍可返回'() {
    const cred = credential('trae')
    const req = { model: 'glm-5.3-flash', messages, tools }
    const appId = 'offline'
    const v5 = await buildTraeV5Request(req, cred, req.model, { appId, billingHost: 'https://example.invalid' })
    assert(v5, '未构造出本地测试请求')
    const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
    const search = event('tool_call_delta', {
      tool_call_id: 's1', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["weather"]}',
    })
    for (const [label, last, reason] of [
      ['工具发现', search, 'tool_calls'],
      ['缺失调用', '', 'tool_calls'],
      ['纯推理', event('reasoning_delta', { delta: '思考' }), 'stop'],
      ['正常完成', event('output_text_delta', { delta: '晴' }), 'stop'],
      ['真实工具调用', event('tool_call_delta', {
        tool_call_id: 'w1', tool_name: 'weather', arguments_delta: '{"city":"北京"}',
      }), 'tool_calls'],
    ] as const) {
      let opened = 0
      let cancelled = 0
      const round = () => {
        opened++
        const text = event('context_config', { context_id: 'ctx' })
          + (opened === 10 ? last : search)
          + event('request_completion', { status: 'completed', finish_reason: opened === 10 ? reason : 'tool_calls' })
        // 服务端发出完成事件后仍保持连接，只有消费者主动取消才会释放。
        return new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(encoder.encode(text)) },
          cancel() { cancelled++ },
        })
      }
      const events = []
      for await (const ev of readTraeV5Events(round(), {
        credential: cred, req, v5, appId, fetcher: async () => new Response(round()),
      })) events.push(ev)
      assert(opened === 10 && cancelled === 10, `${label}打开了 ${opened} 条流，取消了 ${cancelled} 条`)
      const end = events.at(-1)
      if (label === '正常完成') {
        assert(events.some((ev) => ev.event === 'output' && ev.data.response === '晴'), '第十轮的正文丢失')
        assert(end?.event === 'done' && end.data.finish_reason === 'stop', '第十轮的正常完成被拦截')
      } else if (label === '真实工具调用') {
        const calls = events.flatMap((ev) => ev.event === 'output' ? ev.data.tool_calls ?? [] : [])
        const call = calls[0]
        assert(calls.length === 1 && call?.id === 'w1' && call.function.name === 'weather', '第十轮的工具调用丢失或重复')
        assert(JSON.parse(call.function.arguments).city === '北京', '第十轮的工具参数丢失')
        assert(end?.event === 'done' && end.data.finish_reason === 'tool_calls', '工具调用未正常完成')
      } else {
        assert(end?.event === 'error' && end.data.message.includes('too many'), `${label}超限必须明确报错`)
      }
    }
  },

  async 'Cline 目录失败时释放两个来源的错误流，保留成功来源'() {
    const cancelled: string[] = []
    let partial = false
    globalThis.fetch = async (input) => {
      const source = String(input).endsWith('/recommended-models') ? '推荐' : '全量'
      if (partial && source === '全量') return Response.json({ data: [{ id: 'offline/remote' }] })
      return new Response(new ReadableStream<Uint8Array>({
        cancel() { cancelled.push(source) },
      }), { status: source === '推荐' ? 503 : 429 })
    }
    const list = () => clineProvider.listModels(credential('cline'), new AbortController().signal)
    const failure = await list().catch((error: unknown) => error)
    assert(failure instanceof ProviderError && failure.httpStatus === 502, '双源失败应保留原始错误语义')
    assert(failure.message.includes('http=503') && failure.message.includes('http=429'), '应保留两个来源的状态码')
    assert(cancelled.length === 2 && new Set(cancelled).size === 2, `双源失败只取消了 ${cancelled.length} 条流`)
    partial = true
    const models = await list()
    assert(models.some((m) => m.id === 'offline/remote'), '单源失败不应丢弃另一来源的目录')
    assert(cancelled.slice(2).join() === '推荐', '仅取消失败来源的响应体')
  },

  async 'CatPaw 在 EOF 和 [DONE] 均拒绝无有效输出的流'() {
    for (const data of [
      '[DONE]', '{"message":null}', '{}', '{"contextInfo":{"usage":{"prompt_tokens":7}}}',
      '{"message":{"content":[{"type":"text","text":""}]}}',
      '{"message":{"content":[{"type":"text","text":" ","reasoningContent":" "}]}}',
      '{"message":{"content":[{"type":"tool_use","toolName":"未声明"}]}}',
    ]) {
      for (const ending of ['', '\n', '\r\n\r\ndata: [DONE]\r\n\r\n']) {
        await expectEmptyCatPaw(`data: ${data}${ending}`)
      }
    }
  },

  async 'CatPaw 分段余额提示中的推理不提前提交响应'() {
    const wire = catPawWire({ ...textBlock('当前'), reasoningContent: '思考' }, textBlock('当前余额不足以完成本次操作'))
    const result = await catPawChat(wire).catch((error: unknown) => error)
    assert(result instanceof ProviderError && result.httpStatus === 402 && result.kind === 'credit_exhausted',
      '分段余额提示应在首帧前按余额不足拒绝')
  },

  async 'CatPaw 余额提示跨块暂缓推理，确认正常后按推理、正文的顺序交付'() {
    const prefix = textBlock('当前')
    const reasoning = { type: 'text', reasoningContent: '分析' }
    const blocked = textBlock('当前余额不足以完成本次操作')
    for (const wire of [
      catPawWire(prefix, reasoning, blocked),
      catPawWire(prefix, { ...reasoning, text: '' }, blocked),
      `data: ${JSON.stringify({ message: { content: [prefix, reasoning, blocked] } })}`,
    ]) {
      const error = await catPawChat(wire).catch((e: unknown) => e)
      assert(error instanceof ProviderError && error.httpStatus === 402 && error.kind === 'credit_exhausted',
        '独立推理块不能先于余额判定提交响应')
    }
    for (const [wire, expectedText, expectedReasoning] of [
      [catPawWire({ ...prefix, ...reasoning }, textBlock('当前天气晴')), '当前天气晴', '分析'],
      [catPawWire(prefix, reasoning), '当前', '分析'],
      [catPawWire(prefix, reasoning, { ...reasoning, reasoningContent: '分析天气' }, textBlock('当前天气晴')), '当前天气晴', '分析天气'],
    ] as const) {
      for (const end of ['', 'data: [DONE]']) {
        const frames = await catPawFrames(await catPawChat(wire + end))
        const deltas = frames.map((f) => f.choices[0].delta)
        assert(deltas.map((d) => d.reasoning_content).join('') === expectedReasoning, '暂缓的推理丢失或重复')
        assert(deltas.map((d) => d.content).join('') === expectedText, '暂缓的正文丢失或重复')
        const firstText = deltas.findIndex((d) => d.content)
        assert(firstText > 0 && !deltas.slice(firstText).some((d) => d.reasoning_content), '应先交付推理再发送正文')
        assert(frames.at(-1).choices[0].finish_reason === 'stop', '普通短文本应正常完成')
      }
    }
  },

  async 'CatPaw 保留路由数据裸数组，仅将声明工具或显式协议字段识别为提案'() {
    const route = '[{"path":"/user/:id","name":"user","params":{"id":12}}]'
    for (const reasoningContent of ['', '分析']) {
      const frames = await catPawFrames(await catPawChat(catPawWire({ ...textBlock(route), reasoningContent })))
      const deltas = frames.map((f) => f.choices[0].delta)
      assert(deltas.map((d) => d.content).join('') === route, '路由数组必须原样交付')
      assert(deltas.map((d) => d.reasoning_content).join('') === reasoningContent, '路由正文不得影响推理')
      assert(!deltas.some((d) => d.tool_calls) && frames.at(-1).choices[0].finish_reason === 'stop', '普通路由不是工具调用')
    }
    for (const item of [{ function: { name: '未知' } }, { tool_call_id: 'x' }, { toolCallId: 'x' }, { toolName: '未知' }, { toolParams: [] }]) {
      await expectEmptyCatPaw(catPawWire(textBlock(JSON.stringify([item]))))
    }
    const valid = await catPawFrames(await catPawChat(catPawWire(textBlock(JSON.stringify([weatherCall])))))
    const calls = valid.flatMap((f) => f.choices[0].delta.tool_calls ?? [])
    assert(calls.length === 1 && calls[0].function.name === 'weather', '合法裸数组工具调用丢失')
  },

  async 'CatPaw 裸数组含业务字段时即使与已声明工具同名也完整保留正文'() {
    const options = { tools: [{ type: 'function', function: { name: 'user', parameters: { type: 'object' } } }] }
    const item = { name: 'user', params: { id: 12 } }
    for (const key of ['path', 'url', 'route', 'custom']) {
      const text = JSON.stringify([{ [key]: '/user/:id', ...item }])
      for (const reasoningContent of ['', '分析']) {
        const frames = await catPawFrames(await catPawChat(catPawWire({ ...textBlock(text), reasoningContent }), options))
        const deltas = frames.map((f) => f.choices[0].delta)
        assert(deltas.map((d) => d.content).join('') === text, '不能把同名路由当成工具调用')
        assert(deltas.map((d) => d.reasoning_content).join('') === reasoningContent, '同名路由的推理不能丢失')
        assert(!deltas.some((d) => d.tool_calls) && frames.at(-1).choices[0].finish_reason === 'stop', '业务数据触发了调用')
      }
    }
    for (const call of [item, { tool: 'user', params: { path: '/user' } }, { type: 'function', function: { name: 'user', arguments: { id: 12 } } }]) {
      const frames = await catPawFrames(await catPawChat(catPawWire(textBlock(JSON.stringify([call]))), options))
      const calls = frames.flatMap((f) => f.choices[0].delta.tool_calls ?? [])
      assert(calls.length === 1 && calls[0].function.name === 'user', '合法裸数组调用或嵌套参数被误拒')
    }
  },

  async 'CatPaw 截断的工具外壳不依赖字段顺序，裸数组和未闭合围栏也应拒绝'() {
    const object = '{"role":"assistant","content":null,"tool_calls":[{"name":"weather","arguments":{"city":"北京"'
    const array = String.raw`[{"type":"function","function":{"name":"weather","arguments":"{\"city\":\"北京\"`
    for (const broken of [object, array]) {
      for (const text of [broken, '```json\n' + broken, '```\n' + broken + '\n```']) {
        for (const end of ['', 'data: [DONE]']) await expectEmptyCatPaw(catPawWire(textBlock(text)) + end)
      }
    }
  },

  async 'CatPaw 围栏后的说明保留为正文，纯工具代码块仍可调用'() {
    const fence = '```json\n' + proposal + '\n```'
    for (const text of [fence + '\n以上是格式示例，不需要调用工具。', fence + '\n说明\n' + fence, '```json\n{"city":"北京"']) {
      const frames = await catPawFrames(await catPawChat(catPawWire(textBlock(text))))
      const deltas = frames.map((f) => f.choices[0].delta)
      assert(deltas.map((d) => d.content).join('') === text && !deltas.some((d) => d.tool_calls), '说明文档应原样保留')
      assert(frames.at(-1).choices[0].finish_reason === 'stop', '说明正文未正常结束')
    }
    const frames = await catPawFrames(await catPawChat(catPawWire(textBlock(fence + '\n  '))))
    const calls = frames.flatMap((f) => f.choices[0].delta.tool_calls ?? [])
    assert(calls.length === 1 && JSON.parse(calls[0].function.arguments).city === '北京', '纯工具代码块应正常解析一次')
    await expectEmptyCatPaw(catPawWire(textBlock('```json\n' + proposal)))
  },

  async 'CatPaw 拒绝截断的工具外层 JSON，保留普通文本和禁用工具时的正文'() {
    const broken = '{"tool_calls":[{"name":"weather","arguments":{"city":"北京"'
    for (const text of [broken, '```json\n' + broken, '```json\n' + broken + '\n```', '  { "tool_calls" : [ ']) {
      await expectEmptyCatPaw(catPawWire(textBlock(text)) + 'data: [DONE]')
    }
    const mixed = await catPawFrames(await catPawChat(catPawWire({ ...textBlock(broken), reasoningContent: '分析' })))
    const deltas = mixed.map((f) => f.choices[0].delta)
    assert(deltas.map((d) => d.reasoning_content).join('') === '分析' && !deltas.some((d) => d.content || d.tool_calls),
      '有推理时也不能回传截断的工具提案')
    for (const [options, text] of [[{}, broken], [{ tools, tool_choice: 'none' }, broken], [{ tools }, '{"city":"北京"']] as const) {
      const frames = await catPawFrames(await catPawChat(catPawWire(textBlock(text)), options))
      assert(frames.map((f) => f.choices[0].delta.content).join('') === text, '非工具文本必须原样保留')
    }
  },

  async 'CatPaw 未启用工具时保留工具标记正文，启用工具时保留普通 JSON 正文'() {
    for (const [options, text] of [
      [{}, proposal],
      [{ tools, tool_choice: 'none' }, proposal],
      [{ tools }, '{"city":"北京","weather":"晴"}'],
      [{ tools }, '[{"name":"weather","temperature":12}]'],
    ] as const) {
      const frames = await catPawFrames(await catPawChat(catPawWire(textBlock(text)), options))
      const deltas = frames.map((f) => f.choices[0].delta)
      assert(deltas.map((d) => d.content).join('') === text, `正文被错误消耗：${text}`)
      assert(!deltas.some((d) => d.tool_calls) && frames.at(-1).choices[0].finish_reason === 'stop', '不应生成工具调用')
    }
  },

  async 'CatPaw 工具提案被改写或撤回后仅采用最新快照，显式清空时拒绝空流'() {
    for (const end of ['', 'data: [DONE]']) {
      for (const texts of [[proposal, '已取消', ''], [proposal, ''], ['`', '```json\n' + proposal + '\n```', '']]) {
        await expectEmptyCatPaw(catPawWire(...texts.map(textBlock)) + end)
      }
      const frames = await catPawFrames(await catPawChat(catPawWire(textBlock(proposal), textBlock('已取消')) + end))
      const deltas = frames.map((f) => f.choices[0].delta)
      assert(deltas.map((d) => d.content).join('') === '已取消', '工具撤回后只应交付最新正文')
      assert(!deltas.some((d) => d.tool_calls) && frames.at(-1).choices[0].finish_reason === 'stop', '已撤回的调用被重发')
    }
    const reasoning = { type: 'text', reasoningContent: '思考' }
    const kept = await catPawFrames(await catPawChat(catPawWire(textBlock(proposal), reasoning)))
    const calls = kept.flatMap((f) => f.choices[0].delta.tool_calls ?? [])
    assert(calls.length === 1 && calls[0].function.name === 'weather' && JSON.parse(calls[0].function.arguments).city === '北京',
      '应交付原始工具提案且仅交付一次')
    assert(kept.at(-1).choices[0].finish_reason === 'tool_calls', '未携带正文的推理帧不应清空工具提案')
    const cleared = await catPawFrames(await catPawChat(catPawWire(textBlock(proposal), reasoning, textBlock(''))))
    const deltas = cleared.map((f) => f.choices[0].delta)
    assert(deltas.map((d) => d.reasoning_content).join('') === '思考' && !deltas.some((d) => d.content || d.tool_calls),
      '清空工具提案后应仅保留推理')
    assert(cleared.at(-1).choices[0].finish_reason === 'stop', '纯推理未正常结束')
  },

  async 'CatPaw 已发出的正文和推理遇到改写或回退时明确报错，绝不拼接新旧快照'() {
    for (const field of ['text', 'reasoningContent']) {
      for (const texts of [['前', '新值'], ['旧回复', '新', '新答案呀'], ['旧回复', '旧'], ['前', '']]) {
        const wire = catPawWire(...texts.map((value) => ({ type: 'text', [field]: value })))
        const frames = await catPawFrames(await catPawChat(wire + 'data: [DONE]'))
        assert(frames.at(-1).error?.type === 'upstream_error', `${field} 改写应以流错误结束`)
        const choices = frames.slice(0, -1).map((f) => f.choices[0])
        assert(choices.every((c) => c.finish_reason === null && !c.delta.tool_calls), '冲突后不得正常完成或调用工具')
        assert(choices.map((c) => c.delta.content ?? c.delta.reasoning_content).join('') === texts[0],
          `${field} 输出混入了新快照的尾部`)
      }
    }
  },

  async 'CatPaw 原生与文本工具均拒绝损坏或非对象参数，保留其余有效输出'() {
    const native = (toolParams: unknown) => ({ type: 'tool_use', toolName: 'weather', toolCallId: 'w1', toolParams })
    for (const bad of [[], null, false, 1, '{', '[]', 'null', 'true', '1', '"北京"', '']) {
      await expectEmptyCatPaw(catPawWire(native(bad)))
      const item = { name: 'weather', arguments: bad }
      await expectEmptyCatPaw(catPawWire(textBlock(JSON.stringify({ tool_calls: [item] }))) + 'data: [DONE]')
      await expectEmptyCatPaw(catPawWire(textBlock(JSON.stringify([{ function: item }]))))
    }
    const badText = textBlock(JSON.stringify({ tool_calls: [{ name: 'weather', arguments: '{' }] }))
    const mixed = await catPawFrames(await catPawChat(catPawWire(badText, { type: 'text', reasoningContent: '思考' })))
    const deltas = mixed.map((f) => f.choices[0].delta)
    assert(deltas.map((d) => d.reasoning_content).join('') === '思考' && !deltas.some((d) => d.content || d.tool_calls),
      '无效工具提案不能作为正文回传或覆盖推理')
    const prose = await catPawFrames(await catPawChat(catPawWire(native([]), textBlock('晴'))))
    assert(prose.map((f) => f.choices[0].delta.content).join('') === '晴'
      && prose.at(-1).choices[0].finish_reason === 'stop', '无效原生工具不得影响正常正文')
    const good = { name: 'weather', arguments: '{"city":"上海"}' }
    for (const wire of [
      catPawWire(textBlock(proposal), textBlock(''), native(good.arguments)),
      catPawWire(textBlock(proposal), textBlock(JSON.stringify({ tool_calls: [{ ...weatherCall, arguments: null }, good] }))),
    ]) {
      const frames = await catPawFrames(await catPawChat(wire))
      const calls = frames.flatMap((f) => f.choices[0].delta.tool_calls ?? [])
      assert(calls.length === 1 && JSON.parse(calls[0].function.arguments).city === '上海', '只应保留最新的有效对象参数')
      assert(!frames.some((f) => f.choices[0].delta.content), '工具提案不得同时作为正文交付')
      assert(frames.at(-1).choices[0].finish_reason === 'tool_calls', '合法调用未正常完成')
    }
  },

  async 'CatPaw 纯文本、纯推理和纯工具调用均可正常结束'() {
    for (const block of [
      { type: 'text', text: '晴' },
      { type: 'text', reasoningContent: '思考' },
      { type: 'tool_use', toolCallId: 'w1', toolName: 'weather', toolParams: { city: '北京' } },
    ]) {
      const line = `data: ${JSON.stringify({ message: { content: [block] } })}`
      for (const ending of ['', '\ndata: [DONE]', '\ndata: {}\ndata: {"message":null}\ndata: [DONE]\n']) {
        const frames = await catPawFrames(await catPawChat(line + ending))
        const deltas = frames.map((f) => f.choices[0].delta)
        const finish = frames.at(-1).choices[0].finish_reason
        if (block.type === 'tool_use') {
          const calls = deltas.flatMap((d) => d.tool_calls ?? [])
          assert(finish === 'tool_calls' && calls.length === 1 && calls[0].function.name === 'weather', '纯工具调用丢失或重复')
          assert(JSON.parse(calls[0].function.arguments).city === '北京', '纯工具参数丢失')
        } else {
          assert(finish === 'stop', '纯文本或纯推理未正常结束')
          assert(deltas.map((d) => d.content).join('') === (block.text ?? ''), '正文丢失或重复')
          assert(deltas.map((d) => d.reasoning_content).join('') === (block.reasoningContent ?? ''), '推理丢失或重复')
        }
      }
    }
  },

  async 'CatPaw 无换行末帧保留中文增量、工具参数与用量'() {
    const model = 'longcat-2.0'
    const first = { message: { model, content: [{ type: 'text', text: '查' }] } }
    const last = {
      message: { model, content: [
        { type: 'text', text: '查询' },
        { type: 'tool_use', toolCallId: 'w1', toolName: 'weather', toolParams: { city: '北京' } },
      ] },
      contextInfo: { usage: { prompt_tokens: 7, completion_tokens: 3 } },
    }
    // 正常终止和空值尾帧均不应使前面的有效输出丢失或重复。
    for (const ending of ['', '\r\n\r\ndata: [DONE]\r\n\r\n', '\ndata:null', '\ndata:{"message":null}']) {
      const wire = `data: ${JSON.stringify(first)}\r\n\r\ndata:${JSON.stringify(last)}${ending}`
      const bytes = encoder.encode(wire)
      const split = encoder.encode(wire.slice(0, wire.indexOf('询'))).length + 1
      const res = await catPawChat(new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes.slice(0, split))
          c.enqueue(bytes.slice(split))
          c.close()
        },
      }))
      const frames = await catPawFrames(res)
      const deltas = frames.map((f) => f.choices[0].delta)
      assert(deltas.map((d) => d.content).join('') === '查询', '跨块中文末尾丢失或重复')
      const calls = deltas.flatMap((d) => d.tool_calls ?? [])
      assert(calls.length === 1 && calls[0].id === 'w1' && JSON.parse(calls[0].function.arguments).city === '北京', '工具参数丢失')
      const final = frames.at(-1)
      assert(final.choices[0].finish_reason === 'tool_calls' && final.usage.total_tokens === 10, '完成原因或用量丢失')
    }
  },

  'CodeArts 已用完的套餐不按原始面额计入可用和临期积分'() {
    const now = Date.UTC(2026, 11, 1)
    for (const key of ['package_credit_remain', 'remain_amount', 'remain', 'balance']) {
      for (const zero of [0, '0']) {
        const b = extractCodeArtsBalance({ package_list: [
          { [key]: zero, amount: 100, expire_time: now + 1000 },
          { remain: '3.5', amount: 12, expire_time: now + 2000 },
          { package_credit_remain: '', remain_amount: '无效', amount: 4.5 },
        ] }, now)
        assert(b.total === 8, `${key} 明确为零时总额应为 8，实际为 ${b.total}`)
        assert(b.expiring === 3.5 && b.earliestExpiry === now + 2000, '空包污染了临期金额或最近到期日')
      }
    }
  },

  async '签到仅接受完整顶层信封的零码，拒绝嵌套错误和 HTML 中的零码且不重试'() {
    for (const body of [
      '{"error":{"code":0,"message":"服务暂不可用"}}',
      '<html><script>var cfg={"code":0}</script></html>',
      '{"error":{"data":{"code":"0"}}}',
      JSON.stringify({ body: '{"code":0}' }),
      '[{"code":0}]', 'null', '{"code":false}', '{"code":null}', '{"code":" "}', '{"code":[]}',
      '<html>维护中</html>', '{"code":', '{}', '', null,
    ]) {
      await expectCheckinError(body)
    }
  },

  async '签到业务码严格区分零和十进制幂等码，拒绝下溢、指数和非十进制字符串'() {
    for (const code of ['1e-9999', '0x0', '0e0', '-0', '00', '0.0', '0x2711', '1.0001e4', '+10001']) {
      const error = await expectCheckinError(JSON.stringify({ code }))
      assert(error.kind !== 'already_done', '非法字符串不应被标为已签到')
    }
    for (const [code, credit] of [[0, 30], ['0', 0], [' 0 ', 5]] as const) {
      globalThis.fetch = async () => Response.json({ code, data: { credit } })
      const claimed = await checkin()
      assert(claimed.claimed && !claimed.alreadyDone && claimed.credit === credit, '合法签到应保留实际积分')
    }
  },

  async '签到幂等要求有效顶层业务码，兼容 HTTP 400 和 200'() {
    for (const status of [200, 400]) {
      for (const body of [
        '<html><script>var cfg={"code":10001}</script></html>',
        '[{"code":14001}]', '{"error":{"code":0,"message":"今日已签到"}}',
        '{"body":"{\\"code\\":1001}"}', '{"data":{"msg":"今日已签到"}}', '{"msg":["今日已签到"]}',
        '{"message":"今日已签到"}', '{"msg":"already checked in"}', '{"code":null,"msg":"已签到"}',
        '{"code":"0x0","msg":"已签到"}', '{"code":"1e5","message":"Already checked in"}',
      ]) {
        const error = await expectCheckinError(body, status)
        assert(error.kind !== 'already_done', '缺少有效顶层业务码时不应被标为已签到')
      }
      for (const body of [
        { code: 10001 }, { code: 1001 }, { code: ' 14001 ' }, { code: 99999, msg: '今日已签到' },
        { code: '99999', message: '今日已签到' }, { code: 99999, msg: 'already checked in' }, { code: 14051, message: 'already signed in' },
      ]) {
        globalThis.fetch = async () => Response.json(body, { status })
        const done = await checkin()
        assert(!done.claimed && done.alreadyDone && done.credit === 0, '顶层已签到业务码和文案必须保持幂等')
      }
    }
  },

  async '签到安全拒签和非空错误优先于成功或幂等，冲突时不重试'() {
    const blocked = 'This check-in was blocked for security reasons.'
    for (const body of [
      { code: 0, error: { code: 4003, message: blocked } },
      { code: 10001, msg: '已签到', error: { message: blocked } },
      { code: 0, msg: blocked }, { code: 14001, message: '签到触发安全原因被拦截，请稍后重试' },
    ]) {
      const error = await expectCheckinError(JSON.stringify(body))
      assert(isCheckinSecurityBlockedError(error), '冲突时应保留风控拒签判据')
      assert(error.kind !== 'already_done' && error.code !== 0, '拒签异常不应携带成功或幂等信号')
    }
    for (const error of [{ message: '稍后重试' }, { code: 4003 }, 'timeout']) {
      await expectCheckinError(JSON.stringify({ code: 0, error }))
      const conflict = await expectCheckinError(JSON.stringify({ code: 10001, error }), 400)
      assert(conflict.kind !== 'already_done', '冲突的错误信封不应被标为已签到')
      await expectCheckinError(JSON.stringify({ msg: '今日已签到', error }), 429)
    }
    for (const error of [null, undefined, '', {}]) {
      globalThis.fetch = async () => Response.json({ code: 0, error, data: { credit: 5 } })
      const result = await checkin()
      assert(result.claimed && !result.alreadyDone && result.credit === 5, '空错误字段不影响合法签到')
    }
  },

  async '签到文案仅接受肯定陈述，不能覆盖明确拒绝码、否定或疑问'() {
    const illegal = await expectCheckinError('{"code":11140,"msg":"请求非法","message":"今日已签到"}', 403)
    assert(illegal.kind === 'request_illegal' && illegal.code === 11140, '次要消息不能覆盖请求非法')
    for (const code of ['11140', 4003, '4003', 5001, 14017, 14018, 401, '429', 500, '0x2711']) {
      await expectCheckinError(JSON.stringify({ code, msg: '今日已签到' }))
    }
    for (const status of [401, 403, 429, 503]) await expectCheckinError('{"message":"今日已签到"}', status)
    await expectCheckinError('{"msg":"请求非法","message":"今日已签到"}')
    for (const msg of [
      '无法确认是否已签到', '是否已签到', '今日已签到？', '已签到状态未知', '未签到', '尚未签到', '没有签到',
      'not checked in', 'not already checked in', 'unable to confirm', 'unable to confirm if already signed in',
    ]) {
      await expectCheckinError(JSON.stringify({ msg }))
    }
    for (const msg of ['今日已签到', '已签到', '您今天已经签到了', '今天已签到，请明天再来', 'already checked in', 'already signed in']) {
      await expectCheckinError(JSON.stringify({ msg }))
      globalThis.fetch = async () => Response.json({ code: 99999, msg })
      const done = await checkin()
      assert(done.alreadyDone && !done.claimed, `应识别肯定文案：${msg}`)
    }
  },

  async '签到普通瞬时错误即使带有错误字段仍只重试一次'() {
    for (const [status, body] of [
      [429, { error: { code: 429, message: 'Too Many Requests' } }],
      [429, { error: 'rate limited' }],
      [200, { code: 5001, error: { message: '请求处理中' } }],
    ] as const) {
      let requests = 0
      globalThis.fetch = async () => ++requests === 1
        ? Response.json(body, { status }) : Response.json({ code: 0, data: { credit: 5 } })
      const result = await checkin()
      assert(requests === 2 && result.claimed && result.credit === 5, '普通瞬时故障应单次重试并返回第二次结果')
      requests = 0
      globalThis.fetch = async () => {
        requests++
        return Response.json(body, { status })
      }
      const error = await checkin().catch((e: unknown) => e)
      assert(requests === 2 && error instanceof UpstreamError, '连续瞬时错误不能超过两次请求')
    }
  },

  async '签到外层瞬时故障不能掩盖嵌套的 11140 拒绝码'() {
    for (const [status, code, error] of [
      [200, 5001, { code: 11140, message: '账号存在异常行为，稍后重试' }],
      [429, 429, { code: '11140', message: '请求非法' }],
      [200, 5001, { code: 5001, data: { code: ' 11140 ' }, message: '请求处理中' }],
      [429, 429, { data: { code: 11140 } }],
    ] as const) {
      const refusal = await expectCheckinError(JSON.stringify({ code, error }), status)
      assert(refusal.kind === 'request_illegal' && refusal.code === 11140, '应保留真实拒绝码及分类')
    }
    let requests = 0
    globalThis.fetch = async () => ++requests === 1
      ? Response.json({ code: 5001, error: { code: '1.114e4', message: '请求处理中' } })
      : Response.json({ code: 0 })
    assert((await checkin()).claimed && requests === 2, '指数形式不能当成明确的 11140')
  },

  async '签到零码与否定或不确定状态冲突时不记账也不重试'() {
    for (const msg of [
      '无法确认是否已签到', '未签到', '尚未签到', '没有签到', '未能签到', '不能确认', '未确认', '是否已签到',
      '今日已签到？', '已签到状态未知', '未签到，请稍后重试', 'not already checked in', 'not yet signed in',
      'unable to confirm', 'cannot confirm', 'whether you have already signed in', 'not yet already checked in',
    ]) {
      await expectCheckinError(JSON.stringify({ code: 0, msg }))
      await expectCheckinError(JSON.stringify({ code: '0', msg: '今日已签到', message: msg }))
    }
    globalThis.fetch = async () => Response.json({ code: 0, msg: '签到成功', data: { credit: 0 } })
    const success = await checkin()
    assert(success.claimed && !success.alreadyDone && success.credit === 0, '无冲突的零积分签到应成功')
  },

  async '签到完整肯定句兼容不同提示后缀，同时排除否定、疑问和冲突消息'() {
    for (const msg of [
      '今天已签到，请明日再来', '今天已签到，请明天再来', '您今天已经签到了，请勿重复签到', '今日已签到', '已签到',
      'You have already checked in for today.', 'You have already checked in today.', 'Already signed in for today.', 'Already checked in',
      'Check-in: Already checked in for today.', '  当前账号当日已经签到过，无需重复签到。  ', '签到：已签到！明日再来',
      '该账号今日已签到，不能重复签到', '用户今天已签到，不可重复签到！', '账号今天已签到，请勿重复签到',
      "You've already signed in, please come back tomorrow!", 'User has already checked in. Please try again tomorrow.',
      'Account has already checked in today; please do not repeat.', 'Check in: ALREADY SIGNED IN!',
    ]) {
      for (const [status, code] of [[200, 99999], [400, '99999'], [200, 0], [400, '0']] as const) {
        for (const key of ['msg', 'message']) {
          globalThis.fetch = async () => Response.json({ code, [key]: msg }, { status })
          const done = await checkin()
          assert(done.alreadyDone && !done.claimed, `HTTP ${status}、业务码 ${code} 应识别完整肯定句：${msg}`)
        }
      }
    }
    for (const msg of ['无法确认是否已签到', '未签到', 'not already checked in', 'Are you already signed in?', '是否已签到']) {
      await expectCheckinError(JSON.stringify({ code: 99999, msg }))
    }
    await expectCheckinError(JSON.stringify({ code: 99999, msg: '已签到', message: '未签到' }))
    const denial = await expectCheckinError('{"code":11140,"msg":"请求非法","message":"今天已签到，请明日再来"}', 403)
    assert(denial.kind === 'request_illegal', '肯定文案不得覆盖拒绝码')
  },

  async '签到回执中的引号、从句和缺失记录不能触发记账或重试'() {
    const quoted = 'No matching record found for status "Already checked in".'
    for (const [status, body] of [
      [400, { message: 'Could not find a record showing you have already checked in today.' }],
      [400, { message: quoted }],
      [200, { code: 99999, msg: quoted }],
      [200, { code: 0, message: 'No check-in record found for today.' }],
      [200, { code: '0', msg: '未查到今日签到记录' }],
      [200, { code: 0, msg: '今日已签到', message: '未查到今日签到记录' }],
    ] as const) {
      const error = await expectCheckinError(JSON.stringify(body), status)
      assert(error.kind !== 'already_done' && error.code !== 0, '异常不得透传已签到或成功信号')
    }
  },

  async '签到文案整句匹配，零码不能覆盖任一顶层消息中的记录缺失'() {
    for (const msg of [
      '"Already checked in"', 'A label saying already signed in today.', 'Already checked in is a label',
      '“今日已签到”', '示例：您今天已经签到了', '已签到，仅为示例',
    ]) {
      await expectCheckinError(JSON.stringify({ code: 99999, msg }))
      await expectCheckinError(JSON.stringify({ code: 0, message: msg }))
    }
    for (const msg of [
      '未查找到签到记录', '未完成', '未成功', '无签到记录', '没有找到签到记录', '没有查到结果',
      'No matching check-in records found', 'No active daily check-in record', 'Could not find a record',
      'Cannot find today’s entry', "Can't find the entry", 'Unable to find a record', 'Not found',
    ]) {
      await expectCheckinError(JSON.stringify({ code: 0, msg }))
      await expectCheckinError(JSON.stringify({ code: '0', message: msg, msg: '已签到' }))
    }
  },

  async '签到查询失败、记录缺失及状态名称不能作为签到回执'() {
    for (const msg of [
      '未查询到已签到记录', '查询已签到状态失败', '未找到今日已签到的记录', '查不到已签到信息',
      '已签到，但获取结果异常', '已签到，出现错误', '无已签到记录', '已签到的详情',
      'Query already signed in status', 'Checking already checked in',
      'Failed to query already checked in status', 'No record of already signed in',
      'Already checked in record not found', 'Error checking whether already checked in', 'Already signed in: lookup failure',
      ...['查询', '核验', '检查', '确认', '获取', '检测', '判断', '未', '没', '尚未', '无法', '不能'].map((word) => word + '已签到'),
      ...['记录', '状态', '结果', '信息', '详情', '数据', '列表', '日志', '凭证', '次数', '情况'].map((word) => '已经签到' + word),
    ]) {
      for (const key of ['msg', 'message']) {
        await expectCheckinError(JSON.stringify({ [key]: msg }), 400)
        await expectCheckinError(JSON.stringify({ code: 99999, [key]: msg }))
        await expectCheckinError(JSON.stringify({ code: 0, [key]: msg }))
      }
    }
    await expectCheckinError('{"code":"0","msg":"今日已签到","message":"查询已签到状态超时"}')
  },

  async '签到 14051 遇到安全拒签或非空错误时清除幂等分类，单独出现时保持原义'() {
    const message = 'This check-in was blocked for security reasons.'
    for (const [body, blocked] of [
      [{ code: 14051, error: { code: 4003, message } }, true],
      [{ code: '14051', msg: message }, true],
      [{ code: 14051, error: 'timeout' }, false],
    ] as const) {
      const error = await expectCheckinError(JSON.stringify(body))
      assert(error.kind === 'unknown' && error.code !== 14051, '冲突时不能传递已签到分类或业务码')
      assert(isCheckinSecurityBlockedError(error) === blocked, '应按实际信号区分安全拒签和普通错误')
    }
    const standalone = await expectCheckinError('{"code":14051}')
    assert(standalone.kind === 'already_done' && standalone.code === 14051, '单独的 14051 继续保留历史异常')
  },
}

// 仅用 Web 标准运行离线用例，逐例还原请求桩，所有失败统一上报。
const failures: Error[] = []
for (const [name, run] of Object.entries(cases)) {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => { throw new Error('用例未声明此请求') }
    await run()
    console.log(`通过 ${name}`)
  } catch (cause) {
    failures.push(new Error(name, { cause }))
  } finally {
    globalThis.fetch = original
  }
}
if (failures.length > 0) throw new AggregateError(failures, '供应商与上游协议回归未通过')
