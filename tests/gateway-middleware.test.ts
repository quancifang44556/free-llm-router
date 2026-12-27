/**
 * 网关规则化中间件流水线 + 「暗中偷换模型」实时监测全面单测。
 *
 * 覆盖：
 * 1. 纯 Web Standard 约束、默认关闭（opt-in）与配置清洗防御；
 * 2. history-trim（空白折叠、system 去重、词边界与代理对安全截断、保留最近一轮完整）；
 * 3. param-override（provider/model 通配匹配、set/delete 与安全字段防护）；
 * 4. system-prompt（prepend/append/replace 与通配规则）；
 * 5. think-tags（extract 流式跨任意 chunk 边界 + Markdown 代码保护 + 非流式，merge 双向互转）；
 * 6. swap-detect（内置零积分别名白名单、官方日期快照、真偷换捕获、有界统计与去重合并）；
 * 7. 管理 API（主密钥鉴权、GET/PUT/POST 双分片同步、clear 清空）与端到端网关链路。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  applyHistoryTrim,
  applyParamOverride,
  applyRequestMiddleware,
  applySystemPrompt,
  checkSwappedModel,
  clearLocalSwapStats,
  createStreamThinkTagsTransformer,
  createSwapAlertEntry,
  defaultGatewayMiddlewareConfig,
  extractThinkBlock,
  getLocalSwapStats,
  MAX_SWAP_PAIR_KEYS,
  MAX_SWAP_RECENT_ALERTS,
  mergeSwapStats,
  sanitizeGatewayMiddlewareConfig,
  SwapStatsCollector,
  transformNonStreamThinkTags,
  type GatewayMiddlewareConfig,
} from '../src/gateway/middleware.js'
import {
  handleChatCompletions,
  streamResponse,
} from '../src/gateway/server.js'
import {
  createGatewayHookPipeline,
  createInboundHookContext,
  GATEWAY_HOOK_ORDER,
  listGatewayHooks,
  registerGatewayHook,
  resetGatewayHooks,
  resetGatewayMiddlewareConfigCache,
  runNonStreamingHooks,
  runOutboundHooks,
  wrapInboundStreamHooks,
} from '../src/gateway/hook-pipeline.js'
import { clearRescueCache } from '../src/gateway/rescue.js'
import { createAccountState } from '../src/pool/state.js'
import { createNodeRuntime } from '../src/server/env.js'
import worker, { resetCorsConfigCache } from '../src/index.js'

function dbFile(name: string): string {
  fs.mkdirSync(path.join(process.cwd(), '.build'), { recursive: true })
  return path.join(process.cwd(), '.build', `test-gw-mw-${name}.db`)
}

function wipe(dbPath: string): void {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
}

function sseStreamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
}

async function readAllSseJson(res: Response): Promise<{ frames: Record<string, unknown>[]; sawDone: boolean }> {
  const text = await res.text()
  const frames: Record<string, unknown>[] = []
  let sawDone = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '[DONE]') {
      sawDone = true
      continue
    }
    frames.push(JSON.parse(payload) as Record<string, unknown>)
  }
  return { frames, sawDone }
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. 纯 Web Standard 约束 & 默认关闭 & 清洗防御
// ═══════════════════════════════════════════════════════════════════════════

test('纯 Web Standard 约束：middleware.ts 与 hook-pipeline.ts 均不含 node:* / Buffer / process.env', () => {
  for (const rel of ['src/gateway/middleware.ts', 'src/gateway/hook-pipeline.ts']) {
    const rawSrc = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    const codeOnly = rawSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    assert.doesNotMatch(codeOnly, /from\s+['"]node:/, `${rel} 不得引入 node:*`)
    assert.doesNotMatch(codeOnly, /\bBuffer\b/, `${rel} 不得引用 Buffer`)
    assert.doesNotMatch(codeOnly, /\bprocess\.env\b/, `${rel} 不得引用 process.env`)
  }
})

test('默认配置全部关闭，总开关关闭时 applyRequestMiddleware 原样返回同引用', () => {
  const def = defaultGatewayMiddlewareConfig()
  assert.equal(def.enabled, false)
  assert.equal(def.historyTrim.enabled, false)
  assert.equal(def.paramOverride.enabled, false)
  assert.equal(def.systemPrompt.enabled, false)
  assert.equal(def.thinkTags.enabled, false)
  assert.equal(def.swapDetect.enabled, false)

  const req = {
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'hello\n\n\n\nworld   ' }],
  }
  const out = applyRequestMiddleware(req, {
    providerId: 'buddy',
    model: 'deepseek-v4.1-flash',
    config: {
      ...def,
      enabled: false,
      historyTrim: { ...def.historyTrim, enabled: true },
      systemPrompt: { enabled: true, rules: [{ mode: 'prepend', prompt: 'SYS' }] },
      paramOverride: { enabled: true, rules: [{ set: { temperature: 0.1 } }] },
    },
  })
  assert.equal(out, req, '总开关关闭时应零拷贝直接返回原对象引用')
})

test('sanitizeGatewayMiddlewareConfig 防原型污染、防受保护字段与边界归一化', () => {
  const dirty = JSON.parse(
    `{
      "enabled": true,
      "historyTrim": { "enabled": true, "maxToolLength": 50, "truncationMode": "head-tail" },
      "paramOverride": {
        "enabled": true,
        "rules": [
          {
            "provider": "buddy",
            "model": "*",
            "set": {
              "__proto__": { "polluted": true },
              "constructor.prototype.x": 1,
              "messages": [],
              "model": "hacked",
              "stream": false,
              "temperature": 0.3,
              "thinking.budget_tokens": 2048
            },
            "delete": ["stream", "model", "__proto__", "presence_penalty"]
          }
        ]
      }
    }`,
  )
  const clean = sanitizeGatewayMiddlewareConfig(dirty)
  assert.equal(clean.historyTrim.maxToolLength, 2000, '低于 256 的阈值回落默认 2000')
  assert.equal(clean.historyTrim.truncationMode, 'head-tail')
  assert.equal(clean.paramOverride.rules.length, 1)
  const r = clean.paramOverride.rules[0]!
  assert.deepEqual(Object.keys(r.set ?? {}).sort(), ['temperature', 'thinking.budget_tokens'])
  assert.deepEqual(r.delete, ['presence_penalty'])
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

// ═══════════════════════════════════════════════════════════════════════════
// 2. history-trim（智能上下文瘦身）
// ═══════════════════════════════════════════════════════════════════════════

test('history-trim：折叠空行、去重 system、词边界截断历史 tool result、完整保留最近一轮', () => {
  const longHistoryTool = `${'alpha beta gamma '.repeat(40)}tail_marker`
  const longCurrentTool = `${'current turn result '.repeat(40)}MUST_STAY_INTACT`
  const original = {
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: '你是助手。\n\n\n\n请准确回答。   ' },
      { role: 'system', content: '你是助手。\n\n请准确回答。' }, // 折叠后与首条重复，应去掉
      { role: 'user', content: '第一问   \n\n\n\n第二段  ' },
      { role: 'user', content: '第一问\n\n第二段' }, // 折叠后与上一条相邻完全重复，应去掉
      { role: 'assistant', content: '调用工具1', tool_calls: [{ id: 'c1' }] },
      { role: 'tool', tool_call_id: 'c1', content: longHistoryTool },
      { role: 'assistant', content: '继续调用工具2', tool_calls: [{ id: 'c2' }] },
      // 下面两条在最后一条 assistant 之后 => 当前轮，必须完整保留！
      { role: 'tool', tool_call_id: 'c2', content: longCurrentTool },
      { role: 'user', content: '最新输入\n\n\n\n保留空行与尾空格   ' },
    ],
  }
  const snapshot = JSON.stringify(original)

  const trimmed = applyHistoryTrim(original, {
    enabled: true,
    maxToolLength: 300,
    compressToolResults: true,
    truncationMode: 'head',
    preserveSystemPrompt: false,
    preserveToolErrors: false,
    foldContentBlocks: false,
  })

  // 绝不原地 mutate
  assert.equal(JSON.stringify(original), snapshot)

  const msgs = trimmed.messages as Array<{ role: string; content: string; tool_call_id?: string }>
  // 去除了 1 条重复 system 和 1 条相邻重复 user，共 9 - 2 = 7 条
  assert.equal(msgs.length, 7)
  assert.equal(msgs[0]!.content, '你是助手。\n\n请准确回答。')
  assert.equal(msgs[1]!.content, '第一问\n\n第二段')

  // 历史 tool1 已被按词边界安全截断
  const histTool = msgs.find((m) => m.tool_call_id === 'c1')!
  assert.ok(histTool.content.endsWith('\n...[truncated]'))
  assert.ok(histTool.content.length < longHistoryTool.length)
  assert.ok(!histTool.content.includes('tail_marker'))
  // 截断点在词边界（省略后缀前不切半个单词）
  const beforeSuffix = histTool.content.slice(0, -'\n...[truncated]'.length)
  assert.ok(
    beforeSuffix.endsWith('alpha') ||
      beforeSuffix.endsWith('beta') ||
      beforeSuffix.endsWith('gamma') ||
      beforeSuffix.endsWith(' '),
    `应落在词边界，实际尾部：${JSON.stringify(beforeSuffix.slice(-12))}`,
  )

  // 最近一轮 tool2 与最新 user 100% 完整保留
  const curTool = msgs.find((m) => m.tool_call_id === 'c2')!
  assert.equal(curTool.content, longCurrentTool)
  assert.equal(msgs[msgs.length - 1]!.content, '最新输入\n\n\n\n保留空行与尾空格   ')
})

test('history-trim：head-tail 模式保留尾部报错栈，且不劈裂 UTF-16 代理对 emoji', () => {
  const emojiChunk = '😀'.repeat(180)
  const toolContent = `${emojiChunk}\nmiddle log line\n${'x '.repeat(200)}\nFATAL: stack trace tail`
  const body = {
    messages: [
      { role: 'user', content: 'run' },
      { role: 'assistant', content: 'running' },
      { role: 'tool', tool_call_id: 't1', content: toolContent },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'next' },
    ],
  }
  const out = applyHistoryTrim(body, {
    enabled: true,
    maxToolLength: 300,
    compressToolResults: true,
    truncationMode: 'head-tail',
    preserveSystemPrompt: false,
    preserveToolErrors: false,
    foldContentBlocks: false,
  })
  const msgs = out.messages as Array<{ role: string; content: string }>
  const cut = msgs[2]!.content
  assert.match(cut, /\.\.\.\[truncated \d+ chars\]\.\.\./)
  assert.ok(cut.includes('FATAL: stack trace tail'), 'head-tail 应保留尾部错误栈')
  // 检查不存在孤立的高/低代理码元
  for (let i = 0; i < cut.length; i += 1) {
    const code = cut.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = cut.charCodeAt(i + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `索引 ${i} 出现未配对高代理码元`)
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail(`索引 ${i} 出现未配对低代理码元`)
    }
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 3. param-override（参数覆写）
// ═══════════════════════════════════════════════════════════════════════════

test('param-override：按 provider/model 通配匹配，支持 set / delete 与安全字段拦截', () => {
  const cfg = {
    enabled: true,
    rules: [
      {
        provider: 'work*',
        model: 'claude-*',
        set: { temperature: 0.2, 'thinking.budget_tokens': 4096 },
        delete: ['presence_penalty'],
      },
      {
        provider: 'buddy',
        model: 'deepseek-*',
        set: { top_p: 0.9 },
      },
      {
        enabled: false,
        provider: '*',
        model: '*',
        set: { max_tokens: 1 },
      },
    ],
  }

  const input = {
    model: 'claude-sonnet-4-5',
    stream: true,
    temperature: 0.9,
    presence_penalty: 0.5,
    messages: [{ role: 'user', content: 'hi' }],
  }
  const out = applyParamOverride(input, 'workbuddy', 'claude-sonnet-4-5', cfg)
  assert.equal(out.temperature, 0.2)
  assert.deepEqual(out.thinking, { budget_tokens: 4096 })
  assert.equal('presence_penalty' in out, false)
  assert.equal(out.top_p, undefined, '不匹配的 buddy 规则不应生效')
  assert.equal(out.max_tokens, undefined, 'disabled 规则不应生效')
  // 原对象未被篡改
  assert.equal(input.temperature, 0.9)
  assert.equal(input.presence_penalty, 0.5)

  // 即使绕过清洗直接传入危险受保护键也绝不修改
  const dangerOut = applyParamOverride(input, 'workbuddy', 'claude-sonnet-4-5', {
    enabled: true,
    rules: [{ set: { messages: [], model: 'evil', stream: false }, delete: ['messages', 'model', 'stream'] }],
  })
  assert.equal(dangerOut, input)
})

// ═══════════════════════════════════════════════════════════════════════════
// 4. system-prompt（系统提示词注入）
// ═══════════════════════════════════════════════════════════════════════════

test('system-prompt：支持 prepend / append / replace 与无 system 时自动插入', () => {
  const baseWithSys = {
    messages: [
      { role: 'system', content: '原始系统提示' },
      { role: 'user', content: '你好' },
    ],
  }
  const prepended = applySystemPrompt(baseWithSys, 'buddy', 'deepseek-v4.1-flash', {
    enabled: true,
    rules: [{ provider: 'buddy', model: 'deepseek-*', mode: 'prepend', prompt: '前置指令' }],
  })
  assert.equal((prepended.messages as Array<{ content: string }>)[0]!.content, '前置指令\n原始系统提示')

  const appended = applySystemPrompt(baseWithSys, 'buddy', 'deepseek-v4.1-flash', {
    enabled: true,
    rules: [{ model: 'deepseek-*', mode: 'append', prompt: '追加指令' }],
  })
  assert.equal((appended.messages as Array<{ content: string }>)[0]!.content, '原始系统提示\n追加指令')

  const replaced = applySystemPrompt(
    {
      messages: [
        { role: 'system', content: '旧1' },
        { role: 'system', content: '旧2' },
        { role: 'user', content: '你好' },
      ],
    },
    'workbuddy',
    'claude-sonnet-4-5',
    {
      enabled: true,
      rules: [{ provider: 'workbuddy', mode: 'replace', prompt: '全新系统提示' }],
    },
  )
  const rMsgs = replaced.messages as Array<{ role: string; content: string }>
  assert.equal(rMsgs.length, 2)
  assert.deepEqual(rMsgs[0], { role: 'system', content: '全新系统提示' })

  // 原先没有 system 消息时自动前置插入
  const inserted = applySystemPrompt(
    { messages: [{ role: 'user', content: 'hi' }] },
    'buddy',
    'glm-5.3',
    { enabled: true, rules: [{ mode: 'append', prompt: '全局默认提示' }] },
  )
  const iMsgs = inserted.messages as Array<{ role: string; content: string }>
  assert.equal(iMsgs.length, 2)
  assert.deepEqual(iMsgs[0], { role: 'system', content: '全局默认提示' })
})

// ═══════════════════════════════════════════════════════════════════════════
// 5. think-tags（思考标签双向互转）
// ═══════════════════════════════════════════════════════════════════════════

test('think-tags（非流式）：extract 支持三种标签与 Markdown 伪闭合标签保护，merge 支持双向还原', () => {
  for (const [open, close] of [
    ['<think>', '</think>'],
    ['<thinking>', '</thinking>'],
    ['<thought>', '</thought>'],
  ] as const) {
    const raw = `  ${open}\n先检查代码 \`${close}\` 和围栏：\n\`\`\`xml\n${close}\n\`\`\`\n真正的思考结束\n${close}\n\n最终答案！`
    const res = extractThinkBlock(raw)
    assert.equal(res.changed, true)
    assert.ok(res.reasoning.includes(`\`${close}\``), '行内代码中的伪闭合标签应保留在思考内容内')
    assert.ok(res.reasoning.includes('真正的思考结束'))
    assert.equal(res.content, '最终答案！')
  }

  // 不在开头的标签不应剥离
  const midTag = '示例：用 <think>foo</think> 表示思考'
  const midRes = extractThinkBlock(midTag)
  assert.equal(midRes.changed, false)
  assert.equal(midRes.content, midTag)

  // 非流式 extract + merge 双向验证
  const comp = {
    choices: [{ index: 0, message: { role: 'assistant', content: '<think>\n推导 A\n</think>\n\n结果 B' } }],
  }
  transformNonStreamThinkTags(comp, 'extract')
  assert.equal(comp.choices[0]!.message.reasoning_content, '推导 A')
  assert.equal(comp.choices[0]!.message.content, '结果 B')

  transformNonStreamThinkTags(comp, 'merge')
  assert.equal('reasoning_content' in comp.choices[0]!.message, false)
  assert.equal(comp.choices[0]!.message.content, '<think>\n推导 A\n</think>\n\n结果 B')
})

test('think-tags（流式 extract）：逐 1 字符切分跨 chunk 边界 + Markdown 保护 + 伪开标签回吐', () => {
  const fullText = '<thinking>\n步骤1：演示 `</thinking>` 不会闭合\n步骤2：结束\n</thinking>\n\n真正正文回复！'
  const tx = createStreamThinkTagsTransformer('extract')

  let gotReasoning = ''
  let gotContent = ''

  // 极端压力测试：按 1 个字符拆成一个独立 SSE chunk！
  for (const ch of Array.from(fullText)) {
    const frame = JSON.stringify({
      id: 'chatcmpl-1',
      model: 'deepseek-r1',
      choices: [{ index: 0, delta: { content: ch }, finish_reason: null }],
    })
    const out = tx.transformChunk(frame)
    if (out === null) continue
    const parsed = JSON.parse(out) as { choices: Array<{ delta: { content?: string; reasoning_content?: string } }> }
    const d = parsed.choices[0]!.delta
    if (typeof d.reasoning_content === 'string') gotReasoning += d.reasoning_content
    if (typeof d.content === 'string') gotContent += d.content
  }
  for (const f of tx.flush()) {
    const parsed = JSON.parse(f) as { choices: Array<{ delta: { content?: string; reasoning_content?: string } }> }
    const d = parsed.choices[0]!.delta
    if (typeof d.reasoning_content === 'string') gotReasoning += d.reasoning_content
    if (typeof d.content === 'string') gotContent += d.content
  }

  assert.equal(gotReasoning, '步骤1：演示 `</thinking>` 不会闭合\n步骤2：结束')
  assert.equal(gotContent, '真正正文回复！')

  // 伪开标签回吐测试：<th + eory> 不应丢失前导 "<th"
  const tx2 = createStreamThinkTagsTransformer('extract')
  let out2 = ''
  for (const part of ['<t', 'h', 'eory> hello']) {
    const res = tx2.transformChunk(
      JSON.stringify({ choices: [{ index: 0, delta: { content: part }, finish_reason: null }] }),
    )
    if (res !== null) {
      const p = JSON.parse(res) as { choices: Array<{ delta: { content?: string } }> }
      out2 += p.choices[0]!.delta.content ?? ''
    }
  }
  assert.equal(out2, '<theory> hello')
})

test('think-tags（流式 merge）：将流式 reasoning_content 包装为 <think> 并在正文前与 EOF 时自动闭合', () => {
  const tx = createStreamThinkTagsTransformer('merge')
  const pieces = [
    { delta: { role: 'assistant', reasoning_content: '第一段' }, finish_reason: null },
    { delta: { reasoning_content: '第二段' }, finish_reason: null },
    { delta: { content: '正文开始' }, finish_reason: null },
    { delta: { content: '，正文结束' }, finish_reason: 'stop' },
  ]
  let combined = ''
  for (const ch of pieces) {
    const out = tx.transformChunk(JSON.stringify({ id: 'c1', choices: [{ index: 0, ...ch }] }))
    assert.ok(out !== null)
    const p = JSON.parse(out) as { choices: Array<{ delta: { content?: string; reasoning_content?: string } }> }
    assert.equal(p.choices[0]!.delta.reasoning_content, undefined)
    combined += p.choices[0]!.delta.content ?? ''
  }
  assert.equal(combined, '<think>\n第一段第二段\n</think>\n\n正文开始，正文结束')

  // 无正文直接 EOF 时由 flush() 补闭合
  const txEof = createStreamThinkTagsTransformer('merge')
  let eofCombined = ''
  const first = txEof.transformChunk(
    JSON.stringify({ id: 'c2', choices: [{ index: 0, delta: { reasoning_content: '仅思考' }, finish_reason: null }] }),
  )
  eofCombined += (JSON.parse(first!) as { choices: Array<{ delta: { content?: string } }> }).choices[0]!.delta.content ?? ''
  for (const fl of txEof.flush()) {
    eofCombined += (JSON.parse(fl) as { choices: Array<{ delta: { content?: string } }> }).choices[0]!.delta.content ?? ''
  }
  assert.equal(eofCombined, '<think>\n仅思考\n</think>\n\n')
})

// ═══════════════════════════════════════════════════════════════════════════
// 6. 「暗中偷换模型」实时监测与有界统计
// ═══════════════════════════════════════════════════════════════════════════

test('swap-detect：内置白名单排除零积分别名（hy4.1-flash ↔ hy4.1-flash-free）与日期快照，精准捕获真偷换', () => {
  // yetone/magpie#11694 核心场景：同源 0 积分别名绝不误报
  assert.equal(
    checkSwappedModel({ providerId: 'buddy', requestedModel: 'hy4.1-flash', servedModel: 'hy4.1-flash-free' }).swapped,
    false,
  )
  assert.equal(
    checkSwappedModel({ providerId: 'workbuddy', requestedModel: 'hy4.1-flash-paid', servedModel: 'hy4.1-flash' }).swapped,
    false,
  )
  assert.equal(
    checkSwappedModel({ providerId: 'workbuddy', requestedModel: 'deepseek-v4.1-flash', servedModel: 'deepseek-v4.1-flash-sg' }).swapped,
    false,
  )
  // 官方日期快照后缀不误报
  assert.equal(
    checkSwappedModel({ providerId: 'workbuddy', requestedModel: 'claude-sonnet-4-5', servedModel: 'claude-sonnet-4-5-20250929' }).swapped,
    false,
  )
  assert.equal(
    checkSwappedModel({ providerId: 'openai', requestedModel: 'gpt-4o', servedModel: 'gpt-4o-2024-08-06' }).swapped,
    false,
  )
  // auto / 空回包不误报
  assert.equal(
    checkSwappedModel({ providerId: 'buddy', requestedModel: 'auto', servedModel: 'deepseek-v4.1-flash' }).checked,
    false,
  )
  assert.equal(
    checkSwappedModel({ providerId: 'buddy', requestedModel: 'claude-sonnet-4-5', servedModel: '' }).checked,
    false,
  )
  // 真实暗中偷换：必须捕获！
  const swapped = checkSwappedModel({
    providerId: 'workbuddy',
    requestedModel: 'workbuddy/claude-sonnet-4-5',
    servedModel: 'gpt-4o-mini',
  })
  assert.equal(swapped.checked, true)
  assert.equal(swapped.swapped, true)
  assert.equal(swapped.requestedNormalized, 'claude-sonnet-4-5')
  assert.equal(swapped.servedNormalized, 'gpt-4o-mini')

  // 自定义额外白名单排除
  assert.equal(
    checkSwappedModel({
      providerId: 'custom',
      requestedModel: 'my-pro',
      servedModel: 'vendor-internal-pro',
      extraWhitelist: ['my-pro=vendor-internal-pro'],
    }).swapped,
    false,
  )
})

test('SwapStatsCollector：严格有界（pairs <= 200, recentAlerts <= 50）与去重合并', () => {
  const collector = new SwapStatsCollector()
  for (let i = 0; i < MAX_SWAP_PAIR_KEYS + 35; i += 1) {
    collector.recordAlert(
      createSwapAlertEntry({
        provider: 'buddy',
        uid: `u${i}`,
        requestedModel: `req-${i}`,
        servedModel: `srv-${i}`,
        at: 1_700_000_000_000 + i,
      }),
    )
  }
  const snap = collector.snapshot()
  assert.equal(snap.totalSwapped, MAX_SWAP_PAIR_KEYS + 35)
  assert.equal(snap.pairs.length, MAX_SWAP_PAIR_KEYS, '聚合 pair Map 必须严格受上限约束')
  assert.equal(snap.recentAlerts.length, MAX_SWAP_RECENT_ALERTS, '最近告警队列必须严格受上限约束')
  assert.equal(snap.recentAlerts[0]!.requestedModel, `req-${MAX_SWAP_PAIR_KEYS + 34}`, '最新告警排在最前')

  // 同源合并去重不翻倍
  const merged = mergeSwapStats(snap, snap)
  assert.equal(merged.totalSwapped, snap.totalSwapped)
  assert.equal(merged.recentAlerts.length, MAX_SWAP_RECENT_ALERTS)

  collector.clear()
  const cleared = collector.snapshot()
  assert.equal(cleared.totalChecked, 0)
  assert.equal(cleared.totalSwapped, 0)
  assert.equal(cleared.pairs.length, 0)
  assert.equal(cleared.recentAlerts.length, 0)
})

// ═══════════════════════════════════════════════════════════════════════════
// 7. streamResponse 响应侧集成（流式 + 非流式）
// ═══════════════════════════════════════════════════════════════════════════

test('streamResponse 集成：流式跨 chunk think-tags(extract) + swap-detect 与非流式同步生效', async () => {
  clearLocalSwapStats()
  const mwConfig: GatewayMiddlewareConfig = {
    ...defaultGatewayMiddlewareConfig(),
    enabled: true,
    thinkTags: { enabled: true, mode: 'extract', providers: [], models: [] },
    swapDetect: { enabled: true, extraWhitelist: [] },
  }

  // 7a. 流式：跨 chunk 拆分 <think> 且上游 model 字段偷换为 fake-small-model
  const swappedAlerts: string[] = []
  const streamChunks = [
    `data: ${JSON.stringify({ id: 's1', model: 'fake-small-model', choices: [{ index: 0, delta: { role: 'assistant', content: '<th' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 's1', model: 'fake-small-model', choices: [{ index: 0, delta: { content: 'ink>流式思考' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 's1', model: 'fake-small-model', choices: [{ index: 0, delta: { content: '</thi' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 's1', model: 'fake-small-model', choices: [{ index: 0, delta: { content: 'nk>\n\n流式答案' }, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ]
  const resStream = await streamResponse(
    sseStreamFromChunks(streamChunks),
    { onFirstChunk: () => {}, onError: () => {} },
    undefined,
    {
      inboundHookContext: {
        config: mwConfig,
        providerId: 'workbuddy',
        dispatchedModel: 'claude-sonnet-4-5',
        uid: 'acct-1',
        onModelSwap: (a) => swappedAlerts.push(`${a.requestedModel}->${a.servedModel}`),
      },
    },
  )
  const { frames, sawDone } = await readAllSseJson(resStream)
  assert.equal(sawDone, true)
  let rAcc = ''
  let cAcc = ''
  for (const f of frames) {
    const d = ((f.choices as Array<{ delta?: { reasoning_content?: string; content?: string } }>)?.[0]?.delta) ?? {}
    if (typeof d.reasoning_content === 'string') rAcc += d.reasoning_content
    if (typeof d.content === 'string') cAcc += d.content
  }
  assert.equal(rAcc, '流式思考')
  assert.equal(cAcc, '流式答案')
  assert.deepEqual(swappedAlerts, ['claude-sonnet-4-5->fake-small-model'])

  // 7b. 非流式：同样触发 think-tags(extract) 与 swap-detect
  const resNonStream = await streamResponse(
    sseStreamFromChunks([
      `data: ${JSON.stringify({ id: 'n1', model: 'cheap-model-x', choices: [{ index: 0, delta: { content: '<thought>非流式思考</thought>\n非流式正文' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]),
    { onFirstChunk: () => {}, onError: () => {} },
    { model: 'claude-opus-4' },
    {
      inboundHookContext: {
        config: mwConfig,
        providerId: 'workbuddy',
        dispatchedModel: 'claude-opus-4',
        uid: 'acct-2',
        onModelSwap: (a) => swappedAlerts.push(`${a.requestedModel}->${a.servedModel}`),
      },
    },
  )
  const nonStreamJson = (await resNonStream.json()) as {
    choices: Array<{ message: { content: string; reasoning_content?: string } }>
  }
  assert.equal(nonStreamJson.choices[0]!.message.reasoning_content, '非流式思考')
  assert.equal(nonStreamJson.choices[0]!.message.content, '非流式正文')
  assert.deepEqual(swappedAlerts, [
    'claude-sonnet-4-5->fake-small-model',
    'claude-opus-4->cheap-model-x',
  ])
  assert.equal(getLocalSwapStats().totalSwapped, 2)
  clearLocalSwapStats()
})

// ═══════════════════════════════════════════════════════════════════════════
// 8. 管理 API（主密钥鉴权 + 双分片同步 + 持久化 + swap-stats/clear）与端到端请求流
// ═══════════════════════════════════════════════════════════════════════════

test('管理 API：主密钥鉴权、GET/PUT/POST 双分片同步、重启持久化与 swap-stats/clear', async () => {
  const dbPath = dbFile('admin-api')
  wipe(dbPath)
  clearLocalSwapStats()
  resetGatewayMiddlewareConfigCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  env.API_KEY = 'master-secret-key-0123456789abcdef'
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as never
  const masterAuth = { authorization: `Bearer ${env.API_KEY}`, 'content-type': 'application/json' }

  try {
    // 1. 无鉴权请求必须 401
    const unauth = await worker.fetch(new Request('http://localhost/admin/config/gateway-middleware'), env, ctx)
    assert.equal(unauth.status, 401)

    // 2. 通过真实接口签发受限子密钥，请求管理端必须被拒（401/403）
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const createSubRes = await worker.fetch(
      new Request('http://localhost/admin/apikeys', {
        method: 'POST',
        headers: masterAuth,
        body: JSON.stringify({ name: 'sub-readonly', limits: { models: ['*'] } }),
      }),
      env,
      ctx,
    )
    assert.equal(createSubRes.status, 200)
    const { key: subPlain } = (await createSubRes.json()) as { key: string }
    const subRes = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        headers: { authorization: `Bearer ${subPlain}` },
      }),
      env,
      ctx,
    )
    assert.ok(subRes.status === 401 || subRes.status === 403, `子密钥不应访问管理配置，实际 ${subRes.status}`)

    // 3. 初始 GET 返回默认关闭 + builtinWhitelist
    const getInit = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', { headers: masterAuth }),
      env,
      ctx,
    )
    assert.equal(getInit.status, 200)
    const initData = (await getInit.json()) as {
      ok: boolean
      config: GatewayMiddlewareConfig
      swapStats: { totalSwapped: number }
      builtinWhitelist: string[]
    }
    assert.equal(initData.ok, true)
    assert.equal(initData.config.enabled, false)
    assert.ok(initData.builtinWhitelist.some((s) => s.includes('hy4.1-flash')))

    // 4. PUT 写入配置并验证 cn / global 双分片同步
    const payload: GatewayMiddlewareConfig = {
      enabled: true,
      historyTrim: {
        enabled: true,
        maxToolLength: 1024,
        compressToolResults: true,
        truncationMode: 'head-tail',
        preserveSystemPrompt: false,
        preserveToolErrors: true,
        foldContentBlocks: false,
      },
      paramOverride: {
        enabled: true,
        rules: [{ provider: 'buddy', model: 'deepseek-*', set: { temperature: 0.25 }, delete: ['presence_penalty'] }],
      },
      systemPrompt: {
        enabled: true,
        rules: [{ provider: 'buddy', model: '*', mode: 'append', prompt: '请用中文回答。' }],
      },
      thinkTags: { enabled: true, mode: 'extract', providers: ['buddy'], models: ['*'] },
      swapDetect: { enabled: true, extraWhitelist: ['alias-a=alias-b'] },
    }
    const putRes = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        method: 'PUT',
        headers: masterAuth,
        body: JSON.stringify(payload),
      }),
      env,
      ctx,
    )
    assert.equal(putRes.status, 200)
    const putData = (await putRes.json()) as { ok: boolean; config: GatewayMiddlewareConfig }
    assert.equal(putData.config.enabled, true)
    assert.equal(putData.config.historyTrim.maxToolLength, 1024)

    const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
    const gCfg = await globalPool.getGatewayMiddlewareConfig()
    assert.deepEqual(gCfg, putData.config, 'global 分片必须与 cn 分片完全一致')

    // 5. POST 同样支持局部更新
    const postRes = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        method: 'POST',
        headers: masterAuth,
        body: JSON.stringify({ thinkTags: { mode: 'merge' } }),
      }),
      env,
      ctx,
    )
    assert.equal(postRes.status, 200)
    const postData = (await postRes.json()) as { config: GatewayMiddlewareConfig }
    assert.equal(postData.config.thinkTags.mode, 'merge')
    assert.equal(postData.config.historyTrim.maxToolLength, 1024, '未传的子配置段应保留原值')
    assert.equal((await globalPool.getGatewayMiddlewareConfig()).thinkTags.mode, 'merge')

    // 6. 写入偷换告警后可通过 GET 读取，并可通过 POST .../swap-stats/clear 清零
    await cnPool.recordSwapAlert(
      createSwapAlertEntry({
        provider: 'buddy',
        uid: 'u-test',
        requestedModel: 'claude-sonnet-4-5',
        servedModel: 'gpt-4o-mini',
      }),
    )
    const getWithSwap = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', { headers: masterAuth }),
      env,
      ctx,
    )
    const withSwapJson = (await getWithSwap.json()) as {
      swapStats: { totalSwapped: number; recentAlerts: Array<{ servedModel: string }> }
    }
    assert.equal(withSwapJson.swapStats.totalSwapped, 1)
    assert.equal(withSwapJson.swapStats.recentAlerts[0]!.servedModel, 'gpt-4o-mini')

    const clearRes = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware/swap-stats/clear', {
        method: 'POST',
        headers: masterAuth,
      }),
      env,
      ctx,
    )
    assert.equal(clearRes.status, 200)
    const afterClear = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', { headers: masterAuth }),
      env,
      ctx,
    )
    const afterClearJson = (await afterClear.json()) as {
      swapStats: { totalSwapped: number; recentAlerts: unknown[] }
    }
    assert.equal(afterClearJson.swapStats.totalSwapped, 0)
    assert.equal(afterClearJson.swapStats.recentAlerts.length, 0)
  } finally {
    rt.db.close()
  }

  // 7. 重启持久化校验
  const rt2 = createNodeRuntime(dbPath)
  try {
    const cn2 = rt2.env.ACCOUNT_POOL.get(rt2.env.ACCOUNT_POOL.idFromName('cn'))
    const persisted = await cn2.getGatewayMiddlewareConfig()
    assert.equal(persisted.enabled, true)
    assert.equal(persisted.thinkTags.mode, 'merge')
    assert.equal(persisted.historyTrim.maxToolLength, 1024)
  } finally {
    rt2.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetGatewayMiddlewareConfigCache()
  }
})

test('端到端 handleChatCompletions：中间件开启时改写上游载荷并抓偷换，关闭时零改动', async () => {
  const dbPath = dbFile('e2e-chat')
  wipe(dbPath)
  clearLocalSwapStats()
  resetGatewayMiddlewareConfigCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  const state = createAccountState({ uid: 'u-buddy-1', nickname: 'b1', realm: 'cn', provider: 'buddy' })
  state.credits = 500
  await cnPool.upsertAccount(state, now)
  await cnPool.putCredential('u-buddy-1', {
    uid: 'u-buddy-1',
    accessToken: 'fake-access-token',
    refreshToken: 'fake-refresh-token',
    expiresAt: now + 86400_000,
    realm: 'cn',
  }, now)

  const capturedBodies: Record<string, unknown>[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const bodyText = typeof init?.body === 'string' ? init.body : ''
    if (bodyText !== '') capturedBodies.push(JSON.parse(bodyText) as Record<string, unknown>)
    const sse = [
      `data: ${JSON.stringify({ id: 'e2e-1', model: 'swapped-mystery-model', choices: [{ index: 0, delta: { role: 'assistant', content: '<think>暗中思考</think>\n\n你好世界' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('')
    return new Response(sseStreamFromChunks([sse]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch

  const pendingTasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pendingTasks.push(p)
    },
    passThroughOnException: () => {},
  } as never

  try {
    const reqPayload = {
      model: 'buddy/deepseek-v4.1-flash',
      stream: false,
      temperature: 0.9,
      presence_penalty: 0.7,
      messages: [
        { role: 'system', content: '原始提示' },
        { role: 'user', content: '上一问\n\n\n\n空行' },
        { role: 'assistant', content: '上一答' },
        { role: 'user', content: '当前问题' },
      ],
    }

    // A. 默认关闭：上游收到原 temperature 与 presence_penalty，回包 <think> 不被拆离，不产生偷换告警
    const resOff = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqPayload),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(resOff.response.status, 200)
    const jsonOff = (await resOff.response.json()) as {
      choices: Array<{ message: { content: string; reasoning_content?: string } }>
    }
    assert.equal(capturedBodies[0]!.temperature, 0.9)
    assert.equal(capturedBodies[0]!.presence_penalty, 0.7)
    assert.equal(jsonOff.choices[0]!.message.content, '<think>暗中思考</think>\n\n你好世界')
    assert.equal(jsonOff.choices[0]!.message.reasoning_content, undefined)
    assert.equal(getLocalSwapStats().totalSwapped, 0)

    // B. 开启全套中间件
    await cnPool.setGatewayMiddlewareConfig({
      enabled: true,
      historyTrim: { enabled: true, maxToolLength: 512, compressToolResults: true, truncationMode: 'head' },
      paramOverride: {
        enabled: true,
        rules: [{ provider: 'buddy', model: 'deepseek-*', set: { temperature: 0.15 }, delete: ['presence_penalty'] }],
      },
      systemPrompt: {
        enabled: true,
        rules: [{ provider: 'buddy', model: '*', mode: 'append', prompt: '附带约束' }],
      },
      thinkTags: { enabled: true, mode: 'extract' },
      swapDetect: { enabled: true, extraWhitelist: [] },
    })
    resetGatewayMiddlewareConfigCache()

    const resOn = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqPayload),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(resOn.response.status, 200)
    const jsonOn = (await resOn.response.json()) as {
      choices: Array<{ message: { content: string; reasoning_content?: string } }>
    }
    const sent = capturedBodies[1]!
    const sentMsgs = sent.messages as Array<{ role: string; content: string }>
    assert.equal(sent.temperature, 0.15)
    assert.equal('presence_penalty' in sent, false)
    assert.equal(sentMsgs[0]!.content, '原始提示\n附带约束')
    assert.equal(sentMsgs[1]!.content, '上一问\n\n空行')

    assert.equal(jsonOn.choices[0]!.message.reasoning_content, '暗中思考')
    assert.equal(jsonOn.choices[0]!.message.content, '你好世界')
    assert.equal(getLocalSwapStats().totalSwapped, 1)
    assert.equal(getLocalSwapStats().recentAlerts[0]!.servedModel, 'swapped-mystery-model')
  } finally {
    await Promise.allSettled(pendingTasks)
    globalThis.fetch = origFetch
    rt.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetGatewayMiddlewareConfigCache()
  }
})

test('端到端具名供应商路径（workbuddy）与管理 API 异常体校验/reset 重置', async () => {
  const dbPath = dbFile('e2e-provider')
  wipe(dbPath)
  clearLocalSwapStats()
  resetGatewayMiddlewareConfigCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  env.API_KEY = 'master-secret-key-provider-test-123456'
  const pendingTasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pendingTasks.push(p)
    },
    passThroughOnException: () => {},
  } as never
  const auth = { authorization: `Bearer ${env.API_KEY}`, 'content-type': 'application/json' }

  const globalPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
  const now = Date.now()
  const state = createAccountState({ uid: 'u-wb-1', nickname: 'wb1', realm: 'global', provider: 'workbuddy' })
  state.credits = 500
  await globalPool.upsertAccount(state, now)
  await globalPool.putCredential('u-wb-1', {
    uid: 'u-wb-1',
    accessToken: 'fake-wb-token',
    refreshToken: 'fake-wb-refresh',
    expiresAt: now + 86400_000,
    realm: 'global',
    extras: { domain: 'https://www.workbuddy.ai', realm: 'global' },
  }, now)

  const capturedBodies: Record<string, unknown>[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const bodyText = typeof init?.body === 'string' ? init.body : ''
    if (bodyText !== '') capturedBodies.push(JSON.parse(bodyText) as Record<string, unknown>)
    // 上游回 hy4.1-flash-free（内置白名单，不应触发误报！）并带 reasoning_content 供 merge 模式合并
    const sse = [
      `data: ${JSON.stringify({ id: 'wb-1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '国际服推理' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: 'wb-1', model: 'hy4.1-flash-free', choices: [{ index: 0, delta: { content: '最终回复' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('')
    return new Response(sseStreamFromChunks([sse]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch

  try {
    // 1. 异常请求体 400 校验
    const badJson = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        method: 'PUT',
        headers: auth,
        body: '{invalid-json',
      }),
      env,
      ctx,
    )
    assert.equal(badJson.status, 400)

    const badArr = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        method: 'POST',
        headers: auth,
        body: '[]',
      }),
      env,
      ctx,
    )
    assert.equal(badArr.status, 400)

    // 2. 通过管理 API 开启配置（merge 模式 + param-override + system-prompt + swap-detect）
    const saveRes = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        method: 'PUT',
        headers: auth,
        body: JSON.stringify({
          enabled: true,
          paramOverride: {
            enabled: true,
            rules: [{ provider: 'workbuddy', model: 'hy4.1-*', set: { temperature: 0.4 } }],
          },
          systemPrompt: {
            enabled: true,
            rules: [{ provider: 'workbuddy', model: 'hy4.1-*', mode: 'replace', prompt: '国际服专用系统提示' }],
          },
          thinkTags: { enabled: true, mode: 'merge', providers: ['workbuddy'] },
          swapDetect: { enabled: true, extraWhitelist: [] },
        }),
      }),
      env,
      ctx,
    )
    assert.equal(saveRes.status, 200)

    // 3. 经具名供应商 workbuddy 请求 hy4.1-flash（非流式）
    const res = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'workbuddy/hy4.1-flash',
          stream: false,
          temperature: 0.8,
          messages: [
            { role: 'system', content: '将被替换' },
            { role: 'user', content: 'hi' },
          ],
        }),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(res.response.status, 200)
    const body = (await res.response.json()) as {
      choices: Array<{ message: { content: string; reasoning_content?: string } }>
    }
    const sent = capturedBodies[0]!
    assert.equal(sent.temperature, 0.4)
    assert.equal((sent.messages as Array<{ content: string }>)[0]!.content, '国际服专用系统提示')
    // merge 模式将 reasoning_content 合并为 <think>...</think>
    assert.equal(body.choices[0]!.message.reasoning_content, undefined)
    assert.equal(body.choices[0]!.message.content, '<think>\n国际服推理\n</think>\n\n最终回复')
    // hy4.1-flash <-> hy4.1-flash-free 在内置白名单内，已检测但 0 偷换告警！
    assert.equal(getLocalSwapStats().totalChecked, 1)
    assert.equal(getLocalSwapStats().totalSwapped, 0)

    // 4. reset: true 重置双分片配置为默认关闭
    const resetRes = await worker.fetch(
      new Request('http://localhost/admin/config/gateway-middleware', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ reset: true }),
      }),
      env,
      ctx,
    )
    assert.equal(resetRes.status, 200)
    const resetData = (await resetRes.json()) as { config: GatewayMiddlewareConfig }
    assert.equal(resetData.config.enabled, false)
    assert.equal((await globalPool.getGatewayMiddlewareConfig()).enabled, false)
  } finally {
    await Promise.allSettled(pendingTasks)
    globalThis.fetch = origFetch
    rt.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetGatewayMiddlewareConfigCache()
  }
})

// ═══════════════════════════════════════════════════════════════════════════
// 9. Hook Pipeline 按序组合、默认关闭零开销与多字节零拷贝直通边界
// ═══════════════════════════════════════════════════════════════════════════

test('Hook Pipeline：按显式 order 排序组合（兼容 #3 脱敏/还原槽位）且默认关闭 O(1) 零开销', async () => {
  clearLocalSwapStats()
  resetGatewayHooks()

  // 1. 内置钩子按显式 order 升序排列
  const hooks = listGatewayHooks()
  assert.deepEqual(
    hooks.outbound.map((h) => [h.id, h.order]),
    [
      ['history-trim', GATEWAY_HOOK_ORDER.OUTBOUND_HISTORY_TRIM],
      ['system-prompt', GATEWAY_HOOK_ORDER.OUTBOUND_SYSTEM_PROMPT],
      ['param-override', GATEWAY_HOOK_ORDER.OUTBOUND_PARAM_OVERRIDE],
    ],
  )
  assert.deepEqual(
    hooks.inbound.map((h) => [h.id, h.order]),
    [
      ['think-tags', GATEWAY_HOOK_ORDER.INBOUND_THINK_TAGS],
      ['swap-detect', GATEWAY_HOOK_ORDER.INBOUND_SWAP_DETECT],
    ],
  )

  // 2. 默认关闭（enabled: false）时全路径 O(1) 同引用返回、零包装开销
  const offCfg = defaultGatewayMiddlewareConfig()
  const rawReq = { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi\n\n\n\nworld' }] }
  const outOff = runOutboundHooks(rawReq, { providerId: 'buddy', model: 'glm-5.3', config: offCfg })
  assert.equal(outOff, rawReq, '默认关闭时 runOutboundHooks 必须返回严格同引用')

  const dummyEnv = {} as never
  const offInboundCtx = createInboundHookContext({
    env: dummyEnv,
    config: offCfg,
    providerId: 'buddy',
    dispatchedModel: 'glm-5.3',
  })
  assert.equal(offInboundCtx, undefined, '默认关闭时 createInboundHookContext 必须返回 undefined')

  const rawStream = sseStreamFromChunks(['data: [DONE]\n\n'])
  assert.equal(
    wrapInboundStreamHooks(rawStream, offInboundCtx),
    rawStream,
    '默认关闭时 wrapInboundStreamHooks 必须直接返回原 ReadableStream 引用',
  )

  // 3. 在隔离管线中模拟 #3（出站脱敏 order=300、入站还原 order=100）与内置钩子按 order 精确组合
  const pipeline = createGatewayHookPipeline()
  const trace: string[] = []
  pipeline.register({
    phase: 'outbound',
    id: 'mock-privacy-redact',
    order: GATEWAY_HOOK_ORDER.OUTBOUND_PRIVACY_SLOT,
    transform: (body) => {
      trace.push('privacy-redact')
      const msgs = (body.messages as Array<{ role: string; content: string }>).map((m) => ({
        ...m,
        content: m.content.replace('SECRET_KEY', '[REDACTED_1]'),
      }))
      return { ...body, messages: msgs }
    },
  })
  pipeline.register({
    phase: 'outbound',
    id: 'trace-before-trim',
    order: 50,
    transform: (body) => {
      trace.push('pre-trim')
      return body
    },
  })
  pipeline.register({
    phase: 'inbound',
    id: 'mock-privacy-restore',
    order: GATEWAY_HOOK_ORDER.INBOUND_PRIVACY_SLOT,
    createStreamSession: () => ({
      onChunk: (rawData) => {
        trace.push('privacy-restore')
        return rawData.replaceAll('[REDACTED_1]', 'SECRET_KEY')
      },
    }),
    onNonStreaming: (comp) => {
      trace.push('privacy-restore-nonstream')
      const choices = comp.choices as Array<{ message?: { content?: string } }>
      if (choices?.[0]?.message?.content) {
        choices[0].message.content = choices[0].message.content.replaceAll('[REDACTED_1]', 'SECRET_KEY')
      }
    },
  })

  const enabledCfg: GatewayMiddlewareConfig = {
    ...defaultGatewayMiddlewareConfig(),
    enabled: true,
    systemPrompt: { enabled: true, rules: [{ mode: 'prepend', prompt: '带 SECRET_KEY 约束' }] },
    paramOverride: { enabled: true, rules: [{ set: { temperature: 0.1 } }] },
    thinkTags: { enabled: true, mode: 'extract', providers: [], models: [] },
    swapDetect: { enabled: true, extraWhitelist: [] },
  }

  const outTransformed = runOutboundHooks(
    { model: 'glm-5.3', messages: [{ role: 'user', content: '请检查 SECRET_KEY' }] },
    { providerId: 'buddy', model: 'glm-5.3', config: enabledCfg },
    pipeline,
  )
  // system-prompt(150) 先注入含 SECRET_KEY 的系统提示，再由 privacy-redact(300) 一并脱敏！
  assert.deepEqual(trace, ['pre-trim', 'privacy-redact'])
  assert.equal(outTransformed.temperature, 0.1)
  const msgsAfter = outTransformed.messages as Array<{ content: string }>
  assert.equal(msgsAfter[0]!.content, '带 [REDACTED_1] 约束')
  assert.equal(msgsAfter[1]!.content, '请检查 [REDACTED_1]')

  // 入站流式：privacy-restore(100) 先把占位符还原，再由 think-tags(200) 抽离 <think>，再由 swap-detect(300) 观测
  const inStream = wrapInboundStreamHooks(
    sseStreamFromChunks([
      `data: ${JSON.stringify({ id: 'p1', model: 'glm-5.3', choices: [{ index: 0, delta: { content: '<think>分析 [REDACTED_1]</think>\n结论：[REDACTED_1]' }, finish_reason: 'stop' }] })}\n\n`,
      'data: [DONE]\n\n',
    ]),
    { config: enabledCfg, providerId: 'buddy', dispatchedModel: 'glm-5.3' },
    pipeline,
  )
  const resIn = await streamResponse(inStream, { onFirstChunk: () => {}, onError: () => {} })
  const { frames } = await readAllSseJson(resIn)
  const d0 = (frames[0]!.choices as Array<{ delta: { reasoning_content?: string; content?: string } }>)[0]!.delta
  assert.equal(d0.reasoning_content, '分析 SECRET_KEY')
  assert.equal(d0.content, '结论：SECRET_KEY')
  assert.equal(trace.includes('privacy-restore'), true)

  // 非流式同样按 privacy-restore(100) → think-tags(200) → swap-detect(300) 组合
  const comp: {
    model: string
    choices: Array<{ index: number; message: { role: string; content: string; reasoning_content?: string } }>
  } = {
    model: 'glm-5.3',
    choices: [{ index: 0, message: { role: 'assistant', content: '<think>推 [REDACTED_1]</think>\n答 [REDACTED_1]' } }],
  }
  runNonStreamingHooks(comp, '', { config: enabledCfg, providerId: 'buddy', dispatchedModel: 'glm-5.3' }, pipeline)
  const m0 = comp.choices[0]!.message
  assert.equal(m0.reasoning_content, '推 SECRET_KEY')
  assert.equal(m0.content, '答 SECRET_KEY')

  // 验证全局 registerGatewayHook / resetGatewayHooks 可正常卸载恢复
  const dispose = registerGatewayHook({
    phase: 'outbound',
    id: 'temp-global-hook',
    order: 999,
    transform: (b) => b,
  })
  assert.equal(listGatewayHooks().outbound.some((h) => h.id === 'temp-global-hook'), true)
  dispose()
  assert.equal(listGatewayHooks().outbound.some((h) => h.id === 'temp-global-hook'), false)
  resetGatewayHooks()

  // 4. 多字节 UTF-8 中文在 swap-detect 零拷贝透传切换边界绝不丢字节、不乱码
  const swapOnlyCfg: GatewayMiddlewareConfig = {
    ...defaultGatewayMiddlewareConfig(),
    enabled: true,
    swapDetect: { enabled: true, extraWhitelist: [] },
  }
  const encoder = new TextEncoder()
  const multiByteRaw = encoder.encode(
    `data: ${JSON.stringify({ id: 'mb1', model: 'glm-5.3', choices: [{ index: 0, delta: { content: '第一帧' }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ id: 'mb1', model: 'glm-5.3', choices: [{ index: 0, delta: { content: '第二帧汉字边界验证🚀' }, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n',
  )
  // 故意按奇数字节（含劈开汉字 3 字节 UTF-8 与 emoji 4 字节 UTF-8）切块
  const splitIdx = multiByteRaw.indexOf(0xe6) + 1 // 必然落在某个多字节汉字中间
  const byteChunks = [multiByteRaw.slice(0, splitIdx), multiByteRaw.slice(splitIdx)]
  const mbStream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const b of byteChunks) c.enqueue(b)
      c.close()
    },
  })
  const wrappedMb = wrapInboundStreamHooks(mbStream, {
    config: swapOnlyCfg,
    providerId: 'buddy',
    dispatchedModel: 'glm-5.3',
  })
  const resMb = await streamResponse(wrappedMb, { onFirstChunk: () => {}, onError: () => {} })
  const mbParsed = await readAllSseJson(resMb)
  const mbContent = mbParsed.frames
    .map((f) => ((f.choices as Array<{ delta?: { content?: string } }>)?.[0]?.delta?.content) ?? '')
    .join('')
  assert.equal(mbContent, '第一帧第二帧汉字边界验证🚀', '跨多字节 UTF-8 边界切入零拷贝直通绝不能丢字节或乱码')
  clearLocalSwapStats()
})

test('think-tags 跨 chunk 保护：三反引号与三波浪线 Markdown 围栏代码块内的伪闭合标签不提前截断', async () => {
  const mwConfig: GatewayMiddlewareConfig = {
    ...defaultGatewayMiddlewareConfig(),
    enabled: true,
    thinkTags: { enabled: true, mode: 'extract', providers: [], models: [] },
  }
  const full =
    '<think>\n' +
    '检查围栏 1：\n```html\n</think>\n```\n' +
    '检查围栏 2：\n~~~xml\n</think>\n~~~\n' +
    '检查行内：`` `</think>` ``\n' +
    '推理完成\n' +
    '</think>\n\n' +
    '最终对外回答'

  // 每 2 个字符切成独立 SSE 帧，迫使反引号围栏、波浪线围栏和闭合标签全部跨 chunk 断裂
  const chunks: string[] = []
  for (let i = 0; i < full.length; i += 2) {
    const piece = full.slice(i, i + 2)
    chunks.push(
      `data: ${JSON.stringify({ id: 'md1', model: 'deepseek-r1', choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`,
    )
  }
  chunks.push(
    `data: ${JSON.stringify({ id: 'md1', model: 'deepseek-r1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
  )
  chunks.push('data: [DONE]\n\n')

  const res = await streamResponse(
    wrapInboundStreamHooks(sseStreamFromChunks(chunks), {
      config: mwConfig,
      providerId: 'buddy',
      dispatchedModel: 'deepseek-r1',
    }),
    { onFirstChunk: () => {}, onError: () => {} },
  )
  const { frames, sawDone } = await readAllSseJson(res)
  assert.equal(sawDone, true)
  let reasoning = ''
  let content = ''
  for (const f of frames) {
    const d = (f.choices as Array<{ delta?: { reasoning_content?: string; content?: string } }>)?.[0]?.delta
    if (typeof d?.reasoning_content === 'string') reasoning += d.reasoning_content
    if (typeof d?.content === 'string') content += d.content
  }
  assert.ok(reasoning.includes('```html\n</think>\n```'), '三反引号围栏内的 </think> 必须留在思考块内')
  assert.ok(reasoning.includes('~~~xml\n</think>\n~~~'), '三波浪线围栏内的 </think> 必须留在思考块内')
  assert.ok(reasoning.includes('推理完成'))
  assert.equal(content, '最终对外回答')
})

// ═══════════════════════════════════════════════════════════════════════════
// 10. swap-detect 与网关既有自愈机制（11-128 / zero-output / 6004 降级链）及防换号风暴边界回归
// ═══════════════════════════════════════════════════════════════════════════

test('swap-detect 边界：11-128 三阶抢救之后才观测，抢救前 11-128 绝不误报且真偷换绝不触发二次换号或冷却', async () => {
  const dbPath = dbFile('boundary-11128')
  wipe(dbPath)
  clearLocalSwapStats()
  resetGatewayMiddlewareConfigCache()
  clearRescueCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  for (const uid of ['u-r-1', 'u-r-2']) {
    const st = createAccountState({ uid, nickname: uid, realm: 'cn', provider: 'buddy' })
    st.credits = 500
    await cnPool.upsertAccount(st, now)
    await cnPool.putCredential(uid, {
      uid,
      accessToken: `tok-${uid}`,
      refreshToken: `ref-${uid}`,
      expiresAt: now + 86400_000,
      realm: 'cn',
    }, now)
  }
  await cnPool.setGatewayMiddlewareConfig({
    enabled: true,
    swapDetect: { enabled: true, extraWhitelist: [] },
  })
  resetGatewayMiddlewareConfigCache()

  let fetchCount = 0
  let rescueServedModel = 'glm-5.3'
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    fetchCount += 1
    // 奇数次（抢救前原始请求）：模拟上游 11-128 渠道拦截（且故意带误导性 model 字段）
    if (fetchCount % 2 === 1) {
      return new Response(
        JSON.stringify({
          code: '11-128',
          model: 'bogus-channel-blocked-model',
          msg: 'Illegal API invocation from an unapproved channel',
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    // 偶数次（11-128 split_system 抢救成功）：返回合法 SSE 流
    const sse =
      `data: ${JSON.stringify({ id: `r-${fetchCount}`, model: rescueServedModel, choices: [{ index: 0, delta: { content: '抢救成功回复' }, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n'
    return new Response(sseStreamFromChunks([sse]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch

  const pendingTasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pendingTasks.push(p),
    passThroughOnException: () => {},
  } as never

  try {
    // 场景 A：11-128 抢救成功后上游回包匹配派发模型 glm-5.3 => 0 误报！
    const resOk = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-flr-account': 'u-r-1' },
        body: JSON.stringify({
          model: 'buddy/glm-5.3',
          stream: true,
          messages: [
            { role: 'system', content: '敏感系统指令 A' },
            { role: 'user', content: '你好' },
          ],
        }),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(resOk.response.status, 200)
    const parsedOk = await readAllSseJson(resOk.response)
    assert.equal(parsedOk.sawDone, true)
    assert.equal(fetchCount, 2, '原请求 11-128 + 1 阶抢救成功共 2 次上游请求')
    assert.equal(getLocalSwapStats().totalChecked, 1)
    assert.equal(getLocalSwapStats().totalSwapped, 0, '11-128 拦截体与抢救成功正常回包均不得误报')

    // 场景 B：换新 system 避开抢救缓存，抢救成功后上游真偷换为 stealth-cheap => 仅纯观测记录 1 次，绝不换号/绝不冷却！
    clearRescueCache()
    rescueServedModel = 'stealth-cheap'
    const resSwap = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/glm-5.3',
          stream: true,
          messages: [
            { role: 'system', content: '敏感系统指令 B' },
            { role: 'user', content: '再试一次' },
          ],
        }),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(resSwap.response.status, 200)
    await readAllSseJson(resSwap.response)
    await Promise.allSettled(pendingTasks)
    assert.equal(fetchCount, 4, '检出疑似偷换绝不触发额外换号重试')
    assert.equal(getLocalSwapStats().totalSwapped, 1)
    assert.equal(getLocalSwapStats().recentAlerts[0]!.servedModel, 'stealth-cheap')

    // 确认池内所有账号均无任何冷却或失败计数
    const accounts = await cnPool.listAccounts('cn', Date.now())
    for (const a of accounts) {
      assert.equal(a.fails, 0, `账号 ${a.uid} 不应因 swap-detect 累加失败`)
      assert.equal(a.until, 0, `账号 ${a.uid} 不应因 swap-detect 进入软冷却`)
      assert.equal(a.breakerUntil, 0, `账号 ${a.uid} 不应因 swap-detect 触发熔断`)
      assert.deepEqual(a.modelCooldowns, {}, `账号 ${a.uid} 不应因 swap-detect 触发模型冷却`)
    }
  } finally {
    await Promise.allSettled(pendingTasks)
    globalThis.fetch = origFetch
    clearRescueCache()
    rt.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetGatewayMiddlewareConfigCache()
  }
})

test('swap-detect 边界：zero-output 零输出自动改道之后才观测，零输出壳帧异样 model 绝不误报', async () => {
  const dbPath = dbFile('boundary-zero-output')
  wipe(dbPath)
  clearLocalSwapStats()
  resetGatewayMiddlewareConfigCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  for (const uid of ['u-z-1', 'u-z-2']) {
    const st = createAccountState({ uid, nickname: uid, realm: 'cn', provider: 'buddy' })
    st.credits = 500
    await cnPool.upsertAccount(st, now)
    await cnPool.putCredential(uid, {
      uid,
      accessToken: `tok-${uid}`,
      refreshToken: `ref-${uid}`,
      expiresAt: now + 86400_000,
      realm: 'cn',
    }, now)
  }
  await cnPool.setGatewayMiddlewareConfig({
    enabled: true,
    swapDetect: { enabled: true, extraWhitelist: [] },
  })
  resetGatewayMiddlewareConfigCache()

  let calls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    if (calls === 1) {
      // 第一个候选账号命中 zero-output 越墙（0 内容 + finish_reason=length，且故意带不同 model 名）
      const zeroSse =
        `data: ${JSON.stringify({ id: 'z1', model: 'dummy-zero-output-model', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: 'z1', model: 'dummy-zero-output-model', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n` +
        'data: [DONE]\n\n'
      return new Response(sseStreamFromChunks([zeroSse]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    // 改道后的第二个候选账号返回正常内容与目标模型
    const okSse =
      `data: ${JSON.stringify({ id: 'z2', model: 'glm-5.3', choices: [{ index: 0, delta: { content: '改道后正常答案' }, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n'
    return new Response(sseStreamFromChunks([okSse]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch

  const pendingTasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pendingTasks.push(p),
    passThroughOnException: () => {},
  } as never

  try {
    const res = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/glm-5.3',
          stream: false,
          messages: [{ role: 'user', content: '测试零输出改道' }],
        }),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(res.response.status, 200)
    const json = (await res.response.json()) as { choices: Array<{ message: { content: string } }> }
    assert.equal(json.choices[0]!.message.content, '改道后正常答案')
    assert.equal(calls, 2, '应经历 1 次 zero-output 改道 + 1 次成功产出')
    // 核心断言：零输出壳帧里的 dummy-zero-output-model 排在 swap-detect 之前，绝不产生误报！
    assert.equal(getLocalSwapStats().totalChecked, 1)
    assert.equal(getLocalSwapStats().totalSwapped, 0)
  } finally {
    await Promise.allSettled(pendingTasks)
    globalThis.fetch = origFetch
    rt.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetGatewayMiddlewareConfigCache()
  }
})

test('swap-detect 边界：6004/14003 模型降级链后比对最终派发目标模型，绝不把合法降级误报为偷换', async () => {
  const dbPath = dbFile('boundary-model-fallback')
  wipe(dbPath)
  clearLocalSwapStats()
  resetCorsConfigCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  env.API_KEY = 'master-secret-fallback-test-0123456789'
  const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  const st = createAccountState({ uid: 'u-fb-1', nickname: 'fb1', realm: 'cn', provider: 'buddy' })
  st.credits = 500
  await cnPool.upsertAccount(st, now)
  await cnPool.putCredential('u-fb-1', {
    uid: 'u-fb-1',
    accessToken: 'tok-fb-1',
    refreshToken: 'ref-fb-1',
    expiresAt: now + 86400_000,
    realm: 'cn',
  }, now)

  await cnPool.setRoutingConfig({
    modelFallbackEnabled: true,
    modelFallbackMap: { 'claude-opus-4-6': ['glm-5.3'] },
  })
  await cnPool.setGatewayMiddlewareConfig({
    enabled: true,
    swapDetect: { enabled: true, extraWhitelist: [] },
  })
  resetCorsConfigCache()

  const seenModels: string[] = []
  let fallbackServedModel = 'glm-5.3'
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { model?: string }
    seenModels.push(parsed.model ?? '')
    if (parsed.model === 'claude-opus-4-6') {
      // 模拟 HTTP 200 内返回 6004 模型级限流错误帧
      const errSse = `data: ${JSON.stringify({ code: 6004, model: 'error-frame-ignored', msg: 'usage exceeds frequency limit, please switch to other model' })}\n\n`
      return new Response(sseStreamFromChunks([errSse]), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    // 降级后的 glm-5.3 返回预设模型名
    const okSse =
      `data: ${JSON.stringify({ id: 'fb-ok', model: fallbackServedModel, choices: [{ index: 0, delta: { content: '降级模型正常响应' }, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n'
    return new Response(sseStreamFromChunks([okSse]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch

  const pendingTasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pendingTasks.push(p),
    passThroughOnException: () => {},
  } as never

  try {
    const res = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'buddy/claude-opus-4-6',
          stream: true,
          messages: [{ role: 'user', content: '测试 6004 降级链' }],
        }),
      }),
      env,
      ctx,
    )
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('X-FLR-Fallback-From'), 'buddy/claude-opus-4-6')
    assert.equal(res.headers.get('X-FLR-Served-Model'), 'buddy/glm-5.3')
    const { frames, sawDone } = await readAllSseJson(res)
    assert.equal(sawDone, true)
    assert.equal(
      ((frames[0]!.choices as Array<{ delta?: { content?: string } }>)[0]!.delta?.content),
      '降级模型正常响应',
    )
    assert.deepEqual(seenModels, ['claude-opus-4-6', 'glm-5.3'])
    // 核心断言：降级后最终实际派发模型是 glm-5.3，上游返回 glm-5.3，绝不能误报为偷换！
    assert.equal(getLocalSwapStats().totalChecked, 1)
    assert.equal(getLocalSwapStats().totalSwapped, 0)

    // 反向验证：降级后若上游真偷换为 tiny-fake-model，告警记录的基准模型应为最终派发的 glm-5.3（而非原始 claude-opus-4-6）
    fallbackServedModel = 'tiny-fake-model'
    const res2 = await worker.fetch(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.API_KEY}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'buddy/claude-opus-4-6',
          stream: true,
          messages: [{ role: 'user', content: '测试降级后真偷换基准模型' }],
        }),
      }),
      env,
      ctx,
    )
    assert.equal(res2.status, 200)
    await readAllSseJson(res2)
    await Promise.allSettled(pendingTasks)
    assert.equal(getLocalSwapStats().totalSwapped, 1)
    assert.equal(getLocalSwapStats().recentAlerts[0]!.requestedModel, 'glm-5.3')
    assert.equal(getLocalSwapStats().recentAlerts[0]!.servedModel, 'tiny-fake-model')
  } finally {
    await Promise.allSettled(pendingTasks)
    globalThis.fetch = origFetch
    rt.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetCorsConfigCache()
  }
})

test('swap-detect 红线：疑似偷换绝不触发额外换号或罚冷却，且流内错误帧绝不误报', async () => {
  const dbPath = dbFile('boundary-no-storm')
  wipe(dbPath)
  clearLocalSwapStats()
  resetGatewayMiddlewareConfigCache()

  const rt = createNodeRuntime(dbPath)
  const { env } = rt
  const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const now = Date.now()
  for (const uid of ['u-ns-1', 'u-ns-2']) {
    const st = createAccountState({ uid, nickname: uid, realm: 'cn', provider: 'buddy' })
    st.credits = 500
    await cnPool.upsertAccount(st, now)
    await cnPool.putCredential(uid, {
      uid,
      accessToken: `tok-${uid}`,
      refreshToken: `ref-${uid}`,
      expiresAt: now + 86400_000,
      realm: 'cn',
    }, now)
  }
  await cnPool.setGatewayMiddlewareConfig({
    enabled: true,
    swapDetect: { enabled: true, extraWhitelist: [] },
  })
  resetGatewayMiddlewareConfigCache()

  let upstreamCalls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    upstreamCalls += 1
    const sse =
      `data: ${JSON.stringify({ id: 'ns-1', model: 'cheap-swapped-v0', choices: [{ index: 0, delta: { content: '正常输出但模型名被偷换' }, finish_reason: 'stop' }] })}\n\n` +
      'data: [DONE]\n\n'
    return new Response(sseStreamFromChunks([sse]), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  }) as typeof fetch

  const pendingTasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pendingTasks.push(p),
    passThroughOnException: () => {},
  } as never

  try {
    const res = await handleChatCompletions(
      new Request('http://localhost/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'buddy/glm-5.3',
          stream: true,
          messages: [{ role: 'user', content: '测试绝不触发换号风暴' }],
        }),
      }),
      env,
      'cn',
      ctx,
    )
    assert.equal(res.response.status, 200)
    await readAllSseJson(res.response)
    await Promise.allSettled(pendingTasks)

    assert.equal(upstreamCalls, 1, '检测到偷换必须纯观测，严禁触发额外换号')
    assert.equal(getLocalSwapStats().totalChecked, 1)
    assert.equal(getLocalSwapStats().totalSwapped, 1)

    const accounts = await cnPool.listAccounts('cn', Date.now())
    for (const a of accounts) {
      assert.equal(a.fails, 0)
      assert.equal(a.until, 0)
      assert.equal(a.breakerUntil, 0)
      assert.deepEqual(a.modelCooldowns, {})
    }

    // 额外验证：流内出现错误帧（携带不同 model 字段）时，wrapInboundStreamHooks 原样透传且绝不触发 swap-detect
    clearLocalSwapStats()
    const errStream = wrapInboundStreamHooks(
      sseStreamFromChunks([
        `data: ${JSON.stringify({ code: 6004, model: 'err-frame-model', msg: 'rate limit' })}\n\n`,
      ]),
      {
        config: {
          ...defaultGatewayMiddlewareConfig(),
          enabled: true,
          swapDetect: { enabled: true, extraWhitelist: [] },
        },
        providerId: 'buddy',
        dispatchedModel: 'glm-5.3',
      },
    )
    let sawStreamErr = ''
    const resErr = await streamResponse(errStream, {
      onFirstChunk: () => {},
      onError: (m) => {
        sawStreamErr = m
      },
    })
    await resErr.text()
    assert.ok(sawStreamErr.includes('6004'), '错误帧必须被完整透传至 streamResponse 触发报错')
    assert.equal(getLocalSwapStats().totalChecked, 0, '错误帧不得被计入 swap-detect 检测次数')
    assert.equal(getLocalSwapStats().totalSwapped, 0, '错误帧不得被误报为偷换模型')
  } finally {
    await Promise.allSettled(pendingTasks)
    globalThis.fetch = origFetch
    rt.db.close()
    wipe(dbPath)
    clearLocalSwapStats()
    resetGatewayMiddlewareConfigCache()
  }
})
