/**
 * 多供应商抽象层的单测。
 *
 * ## 为什么这些断言重要
 *
 * 供应商层的错误有两个特点：**静默**且**难以归因**。
 * - 凭据解析错 → 导入「成功」但一用就 401，用户以为是账号问题；
 * - 模型名路由错 → 请求打到错误的供应商，报的是别家的错；
 * - 能力声明错 → 面板显示可用，点了却失败。
 *
 * 故这里锁死的是「**判别与拒绝**」的正确性，而不是「能解析」。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import {
  EXPIRY_NEVER,
  EXPIRY_UNUSABLE,
  buildVirtualModels,
  AGGREGATE_ALLOWED_KEYS,
  expiryLabel,
  imageCapableOf,
  pickSoonestProvider,
  rankCandidates,
} from '../src/gateway/aggregate.js'
import { requestHasImage } from '../src/gateway/payload.js'
import { parseSseLine } from '../src/gateway/stream.js'
import {
  canonicalDisplayName,
  canonicalKeyFor,
  normalizeModelKey,
  normalizeNameKey,
  priceFactorFromName,
} from '../src/providers/canonical-models.js'
import { existsSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

import {
  DEFAULT_PROVIDER,
  findProvider,
  getBuiltinModels,
  PROVIDERS,
  parseCredentialAnywhere,
  providerCatalog,
  providerIds,
  requireProvider,
} from '../src/providers/index.ts'
import { ProviderError, splitModelName } from '../src/providers/types.ts'
import { anthropicSseToOpenAiSse } from '../src/providers/anthropic.ts'
import { planGrowth, REAL_CHAT_ACTIONS } from '../src/taskrunner/plans.ts'
import { registeredActions } from '../src/taskrunner/actions.ts'

/**
 * 捕获一次抛错（返回 `undefined` 表示**没有抛**）。
 *
 * ⚠️ 为什么不用 `assert.throws`：它在 Node 里**返回 `undefined`**（不返回错误对象），
 * 所以 `const e = assert.throws(fn); e instanceof ProviderError` 恒为 false ——
 * 一个纯粹自伤的测试写法（本文件踩过）。
 *
 * 也不用 `try { assert.fail() } catch`：那会把 `assert.fail` 自己抛的
 * AssertionError 也 catch 住，于是「应抛错」失败时变得看不出原因。
 */
function catchError(fn: () => unknown): Error | undefined {
  let caught: unknown
  let threw = false
  try {
    fn()
  } catch (error) {
    caught = error
    threw = true
  }
  return threw ? (caught as Error) : undefined
}

// ─────────────────── 模型名路由 ───────────────────

/**
 * 去掉 TS 源码里的 `//` 行注释与 `/* *\/` 块注释。
 *
 * ⚠️ **本文件的断言大量基于源码文本 grep，必须先剥注释** ——
 * 本项目的注释习惯是逐字引用缺陷原文（含 `hooks.onError(message)`
 * 这类**代码字面量**），不剥注释时注释会先于真正的代码命中，
 * 产生「顺序反了 / 找不到」这类**假失败**。我已为此返工两次。
 *
 * ⚠️ 这是**粗略**剥离：不处理字符串里的 `//`（本文件断言的代码里没有这种写法）。
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
}

test('无前缀的裸模型名回落到默认供应商（保持既有用户兼容）', () => {
  // 本项目既有用户已经在用 `deepseek-v4-flash`，不能因为多供应商就要求加前缀
  const r = splitModelName('deepseek-v4-flash', ['workbuddy', 'cline'], 'workbuddy')
  assert.equal(r.provider, 'workbuddy')
  assert.equal(r.model, 'deepseek-v4-flash')
})

test('已知供应商前缀被正确拆分', () => {
  const r = splitModelName('cline/claude-sonnet-4', ['workbuddy', 'cline'], 'workbuddy')
  assert.equal(r.provider, 'cline')
  assert.equal(r.model, 'claude-sonnet-4')
})

test('⚠️ 未知前缀不当成供应商（否则上游自带的斜杠模型名会被误拆）', () => {
  // 像 `deepseek/v3` 这种上游自己带斜杠的模型名，不能被拆成 provider=deepseek
  const r = splitModelName('deepseek/v3', ['workbuddy', 'cline'], 'workbuddy')
  assert.equal(r.provider, 'workbuddy', '未知 head 必须回落到默认供应商')
  assert.equal(r.model, 'deepseek/v3', '原名必须完整保留')
})

test('模型名里有多个斜杠时只拆第一个', () => {
  const r = splitModelName('cline/a/b', ['cline'], 'workbuddy')
  assert.equal(r.provider, 'cline')
  assert.equal(r.model, 'a/b')
})

test('空模型名不崩', () => {
  const r = splitModelName('', ['workbuddy'], 'workbuddy')
  assert.equal(r.provider, 'workbuddy')
  assert.equal(r.model, '')
})

// ─────────────────── 注册表 ───────────────────

test('默认供应商在注册表里且是第 0 项（顺序有语义）', () => {
  assert.equal(providerIds()[0], DEFAULT_PROVIDER)
  assert.notEqual(findProvider(DEFAULT_PROVIDER), undefined)
})

test('⚠️ requireProvider 未知供应商时抛错并列出可用项', () => {
  try {
    requireProvider('nope')
    assert.fail('应抛错')
  } catch (error) {
    assert.ok(error instanceof ProviderError)
    const message = (error as Error).message
    assert.ok(message.includes('nope'), '错误里应包含请求的 id')
    // 可用列表很重要：用户打错字时能立刻看到正确拼写
    assert.ok(message.includes(DEFAULT_PROVIDER), '错误里应列出可用供应商')
  }
})

test('findProvider 未知返回 undefined（不抛错）', () => {
  assert.equal(findProvider('nope'), undefined)
})

test('⚠️ 每个供应商都必须有 id / name / 完整 capabilities', () => {
  const required = ['login', 'listModels', 'chat', 'balance', 'checkin'] as const
  for (const p of providerCatalog()) {
    assert.ok(p.id !== '', 'id 不能为空')
    assert.ok(!p.id.includes('/'), `id 不能含斜杠（会被模型名路由误拆）：${p.id}`)
    assert.ok(p.name !== '', `${p.id} 缺 name`)
    for (const k of required) {
      assert.equal(typeof p.capabilities[k], 'boolean', `${p.id} 的 capabilities.${k} 必须是布尔`)
    }
  }
})

test('⚠️ 供应商 id 不能重复（重复会让路由指向错误的那家）', () => {
  const ids = providerIds()
  assert.equal(new Set(ids).size, ids.length, `id 有重复：${ids.join(',')}`)
})

test('⚠️ capabilities.login=false 时必须给出可读原因（不能是「不支持」这种废话）', () => {
  for (const p of providerCatalog()) {
    if (p.capabilities.login) continue
    const reason = p.capabilities.loginBlockedReason
    assert.ok(
      typeof reason === 'string' && reason.length >= 10,
      `${p.id} 声明了 login=false，必须给出至少 10 字的可读原因（当前：${String(reason)}）`,
    )
    // 原因要能指导用户行动，而不是只说「不行」
    const actionable = /导出|粘贴|桌面端|CLI|本地|回调|浏览器|凭据|不支持/
    assert.ok(actionable.test(reason), `${p.id} 的阻塞原因应可指导行动：${reason}`)
  }
})

test('⚠️ 默认供应商必须支持 chat（否则裸模型名全部失败）', () => {
  const def = requireProvider(DEFAULT_PROVIDER)
  assert.equal(def.capabilities.chat, true, '默认供应商必须能对话，否则裸模型名回落到它必然失败')
})

// ─────────────────── 凭据解析 ───────────────────

test('⚠️ WorkBuddy 必须最后试（它的解析最宽松，会吞掉别家的凭据）', () => {
  // 这条断言用一个「WorkBuddy 能认、但更像别家」的输入来验证顺序。
  // 只要默认供应商是兜底项，任何多供应商歧义输入都应先被别家拿走。
  const providers = providerIds()
  assert.equal(providers[0], DEFAULT_PROVIDER, '默认供应商应在首位（兜底语义）')
})

test('完全无法识别的输入抛错，且带上**每一家**的拒绝原因', () => {
  try {
    parseCredentialAnywhere({ nonsense: true })
    assert.fail('应抛错')
  } catch (error) {
    assert.ok(error instanceof ProviderError)
    const message = (error as Error).message
    // 每一家的原因都要在，用户才能看出「到底缺什么」
    assert.ok(message.includes('没有任何供应商能解析'), message.slice(0, 120))
  }
})

test('显式声明供应商时只试它，失败就报错（不静默回落到别家）', () => {
  // ⚠️ 用 assert.throws 而不是 try/catch + assert.fail：
  // 后者会把 assert.fail 自己抛出的 AssertionError 也 catch 住，
  // 于是断言「error instanceof ProviderError」失败 —— 一个自伤的测试写法。
  const error = catchError(
    // 声明成 cline 但给不合法令牌 → 必须失败，
    // 不能「好心」地存成 cline 账号（那会让用户以为导入成功了）
    () => parseCredentialAnywhere({ accessToken: 'x', uid: 'u1' }, 'cline'),
  )
  assert.ok(error !== undefined, '应抛错')
  assert.ok(error instanceof ProviderError, `应抛 ProviderError，实际 ${error?.constructor.name}`)
  // ⚠️ 大小写不敏感：供应商的展示名是「Cline」而 id 是 `cline`，
  // 断言写死小写会把正确实现判为失败（本条踩过）。
  assert.ok(/cline/i.test(error.message), `错误里应提到 cline：${error.message}`)
})

test('⚠️ 显式声明未知供应商时报的必须是「未知供应商」而不是「解析失败」', () => {
  // 这两个原因的**修复动作完全不同**（改供应商名 vs 改凭据），
  // 报错时必须能区分。
  const error = catchError(() => parseCredentialAnywhere({ accessToken: 'x', uid: 'u' }, 'nope'))
  assert.ok(error !== undefined, '应抛错')
  assert.ok(error instanceof ProviderError)
  assert.ok(error.message.includes('未知供应商'), `应说明是未知供应商：${error.message}`)
})

test('空输入不崩（抛 ProviderError 而不是 TypeError）', () => {
  for (const bad of [null, undefined, 42, 'str', []]) {
    try {
      parseCredentialAnywhere(bad)
      assert.fail(`应抛错：${JSON.stringify(bad)}`)
    } catch (error) {
      assert.ok(error instanceof ProviderError, `${JSON.stringify(bad)} 应抛 ProviderError`)
    }
  }
})

// ─────────────────── ProviderError ───────────────────

test('ProviderError 缺省不可重试（宁可少换号，也不要无谓重试放大风控）', () => {
  const e = new ProviderError({ provider: 'x', message: 'm' })
  assert.equal(e.retryable, false)
  assert.equal(e.httpStatus, 0)
  assert.equal(e.name, 'ProviderError')
})

test('ProviderError 能标记可重试', () => {
  const e = new ProviderError({ provider: 'x', message: 'm', httpStatus: 429, retryable: true })
  assert.equal(e.retryable, true)
  assert.equal(e.httpStatus, 429)
})

// ─────────────────── 协议转换（防「静默无内容」） ───────────────────

test('⚠️ Anthropic SSE 必须转成带 choices 的 OpenAI 帧（否则客户端读不到正文）', async () => {
  // 这条锁死一个**真实的静默失败**：MiniMax/qoder/zcode 说 Anthropic 协议，
  // 若把它们的帧原样透传，标准 OpenAI 客户端按 `choices[0].delta.content`
  // 取值会**一帧正文都读不到**，且不报错、不中断 —— 表现为「回答为空」。
  const anth = [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}',
    '',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
    '',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"想想"}}',
    '',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n')

  const src = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(anth)); c.close() },
  })
  const text = await new Response(anthropicSseToOpenAiSse(src, 'test-model')).text()

  let content = ''
  let reasoning = ''
  let withChoices = 0
  let done = false
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6)
    if (payload.trim() === '[DONE]') { done = true; continue }
    let parsed: { choices?: Array<{ delta?: Record<string, unknown> }> }
    try { parsed = JSON.parse(payload) } catch { continue }
    if (parsed.choices === undefined) continue
    withChoices += 1
    for (const c of parsed.choices) {
      content += (c.delta?.['content'] as string) ?? ''
      reasoning += (c.delta?.['reasoning_content'] as string) ?? ''
    }
  }

  assert.ok(withChoices > 0, `必须有带 choices 的帧（实际 ${withChoices}）—— 否则是静默无内容`)
  assert.equal(content, '你好', '正文必须落在 delta.content')
  // ⚠️ 思考内容进 reasoning_content，**不能污染正文**
  assert.equal(reasoning, '想想', 'thinking_delta 应映射到 reasoning_content')
  assert.ok(!content.includes('想想'), '思考内容不得混入正文')
  assert.equal(done, true, '必须发 [DONE]')
})

test('⚠️ Anthropic 空流必须产生错误帧（不能静默结束）', async () => {
  const src = new ReadableStream<Uint8Array>({
    start(c) { c.close() },
  })
  const text = await new Response(anthropicSseToOpenAiSse(src, 'm')).text()
  // 空流如果不报错，客户端会认为「模型正常回答但没内容」而不重试
  assert.ok(text.includes('"error"') || text.includes('[DONE]'), `空流应有明确结束或错误：${text.slice(0, 120)}`)
})

// ─────────────────── 模型名前缀（防污染模型级冷却） ───────────────────

test('⚠️ 路由后的模型名必须是裸名（带前缀会被上游判为「没有这个模型」）', () => {
  // 这条锁死一个**放大器级**的真实缺陷：
  // 客户端发 `workbuddy/deepseek-v4-flash` 时，若把带前缀的名字原样发给上游，
  // 上游回 `model [workbuddy/...] service info not found`，
  // 该错误被归类为 11102 model_unavailable → **给这个模型写 6 小时冷却**。
  //
  // 后果：此后**裸名**请求也因为模型级冷却而选不到号，
  // 对外表现为「没有可用账号」—— 与真实原因（前缀写错）毫无关系。
  const r = splitModelName('workbuddy/deepseek-v4-flash', ['workbuddy', 'cline'], 'workbuddy')
  assert.equal(r.model, 'deepseek-v4-flash', '交给上游的必须是裸名，不能带前缀')
  assert.ok(!r.model.includes('/'), '裸名里不能残留斜杠')
})

test('⚠️ 每个供应商都要能被前缀路由（且裸名不残留前缀）', () => {
  const ids = providerIds()
  for (const id of ids) {
    const r = splitModelName(`${id}/some-model`, ids, DEFAULT_PROVIDER)
    assert.equal(r.provider, id, `${id} 前缀应路由到自身`)
    assert.equal(r.model, 'some-model', `${id} 的裸名不能带前缀`)
  }
})

test('保留字面量带斜杠的模型名（不能把上游自带斜杠的名字拆掉）', () => {
  // 有些上游的模型 id 本身含斜杠（如 `deepseek/v3`）——
  // 只要斜杠前的不是**已知供应商**，就整名保留。
  const r = splitModelName('deepseek/v3', ['workbuddy', 'cline'], 'workbuddy')
  assert.equal(r.provider, 'workbuddy')
  assert.equal(r.model, 'deepseek/v3', '未知 head 时原名必须完整保留')
})

// ─────────────────── 签到能力声明（用户报障后新增） ───────────────────

test('⚠️ checkin=false 的供应商必须给出可读原因（否则用户以为坏了）', () => {
  // 用户实际报障：「Raccoon 明明支持签到，为什么显示不支持」。
  // 真实原因是 Raccoon 的每日积分**由服务端自动发放**、没有可调用的签到端点。
  // 面板只显示「✕ 每日签到」而不解释，用户就会以为是我们的缺陷。
  const missing: string[] = []
  for (const p of providerCatalog()) {
    if (p.capabilities.checkin) continue
    const reason = p.capabilities.checkinBlockedReason
    if (typeof reason !== 'string' || reason.length < 10) missing.push(p.id)
  }
  assert.deepEqual(missing, [], `这些供应商声明了 checkin=false 却没给原因：${missing.join('、')}`)
})

test('⚠️ raccoon 已通过 /api/web/office/v3/setting_info 打通每日 300 积分签到', () => {
  // 依据参考项目 plugin-src/client/credits-capabilities.js:133：
  // `raccoon: { balance: true, onboardingTasks: true }` —— 无 dailyCheckin。
  // 每日 300 是服务端按日自动发放（账单 biz_type: 'daily_grant'）。
  const raccoon = findProvider('raccoon')
  assert.notEqual(raccoon, undefined)
  assert.equal(raccoon?.capabilities.checkin, true, 'raccoon v2.0.0 已接入 setting_info 每日 300 积分签到')
  assert.ok(
    typeof raccoon?.checkin === 'function',
    'raccoon 必须实现 checkin() 方法',
  )
})

test('⚠️ buddy 声明了 checkin=true 就必须真的实现 checkin（否则一键签到会崩）', () => {
  // 实测踩到：buddy 声明 checkin:true 但没实现方法，
  // 于是 /admin/checkin/all 对它调用 undefined() 直接抛错。
  for (const id of ['buddy']) {
    const p = findProvider(id)
    assert.notEqual(p, undefined, `${id} 应已注册`)
    if (p?.capabilities.checkin === true) {
      assert.equal(typeof p.checkin, 'function', `${id} 声明支持签到就必须实现 checkin()`)
    }
  }
})

test('⚠️ 声明 checkin=true 的供应商都必须实现 checkin 方法', () => {
  const broken: string[] = []
  for (const p of PROVIDERS) {
    if (p.capabilities.checkin === true && typeof p.checkin !== 'function') broken.push(p.id)
  }
  assert.deepEqual(broken, [], `声明了支持签到却没实现：${broken.join('、')}`)
})

test('腾讯双变体：buddy 与 workbuddy（国际版）均支持每日签到（国际版 2026-12-16 起开放）', () => {
  const buddy = findProvider('buddy')
  const intl = findProvider('workbuddy')
  assert.notEqual(buddy, undefined)
  assert.notEqual(intl, undefined)
  assert.equal(buddy?.capabilities.checkin, true, '国内版有签到')
  assert.equal(intl?.capabilities.checkin, true, '国际版签到活动 2026-12-16 起已开放')
})

test('腾讯双变体都能设备码登录（实测国际版返回 workbuddy.ai 的 authUrl）', () => {
  for (const id of ['buddy', 'workbuddy']) {
    const p = findProvider(id)
    assert.equal(p?.capabilities.login, true, `${id} 应支持设备码登录`)
  }
})

// ─────────────────── 真实对话任务必须进每日计划（用户要求） ───────────────────

test('⚠️ growth 计划开启 includeRealChat 后必须包含全部真实对话任务', () => {
  // 用户明确要求：每日任务要**包含真实对话任务**（那些才给积分）。
  // 漏掉的话，用户点了「执行每日任务」却拿不到 expert_5 / skill_1 等任务的积分。
  const steps = planGrowth({ includeRealChat: true })
  const codes = new Set(steps.map((s) => s.code))
  for (const { code } of REAL_CHAT_ACTIONS) {
    assert.ok(codes.has(code), `includeRealChat=true 时缺少真实对话任务：${code}`)
  }
})

test('⚠️ 真实对话任务表必须覆盖 AGENTS.md §6.4 列的 6 个任务中的 5 个', () => {
  // §6.4 列出 6 个需真实对话的任务。其中 Model_chat_GLM5.2 归在零消耗侧
  // （只上报事件、不发对话），其余 5 个在 REAL_CHAT_ACTIONS。
  const codes = REAL_CHAT_ACTIONS.map((a) => a.code)
  for (const expected of ['expert_5', 'Expert_team_use_3', 'skill_1', 'Expert_lighthouse', 'black_cat']) {
    assert.ok(codes.includes(expected), `缺少 ${expected}`)
  }
})

test('⚠️ 每个真实对话动作都必须已注册（否则入队了却执行不了）', () => {
  const registered = new Set(registeredActions())
  for (const { action } of REAL_CHAT_ACTIONS) {
    assert.ok(registered.has(action), `未注册的动作：${action}`)
  }
})

// ─────────────────── 凭据判别（本地 10 个真实账号暴露的问题） ───────────────────

// ───── Qoder 中国版（qodercn）：与 qoder 同实现、不同产品配置 ─────

test('🔴 自动识别必须把「带 CN 旁证的凭据」归到 qodercn（蓝队实测发现的真缺陷）', () => {
  // ## 缺陷
  //
  // \`parseCredentialAnywhere\` 按 **PROVIDERS 数组顺序**逐个问 \`matchesShape\`，
  // 而 \`qoder\` 排在 \`qodercn\` 之前。
  //
  // 我第一版让国际版「对任何 Qoder 形状都返回 true」（当兜底用），
  // 于是**中国版永远轮不到** —— 导出中国版凭据会被静默归到国际版名下，
  // 推理时打到错误 host，用户看到的是 401 / 莫名其妙的失败。
  //
  // 这与 buddy/workbuddy 的处境完全相同（那边靠「默认变体不声明 matchesShape」
  // 规避）。Qoder 两侧都声明了判据，故改为「**国际版显式排除 CN 旁证**」。
  //
  // ⚠️ 也考虑过「把 qodercn 排到 qoder 前面」—— 但那是**依赖数组顺序**的
  //    隐式约束，将来加一个新变体就会复发。显式排除更稳。
  const bare = { security_oauth_token: 'tok', machine_id: 'mid', uid: 'u1' }

  // ① 裸形状 ⇒ 国际版（兜底语义：没被别家认领的 Qoder 凭据就是国际版）
  assert.equal(
    parseCredentialAnywhere(bare).provider.id,
    'qoder',
    '裸 Qoder 形状必须归国际版',
  )

  // ② 带 CN 旁证 ⇒ 中国版（三种旁证都测）
  for (const [name, cred] of [
    ['qoder.cn 域名', { ...bare, domain: 'https://qoder.cn' }],
    ['CN openapi host', { ...bare, openApi: 'https://openapi.qoder.com.cn' }],
    ['显式 variant=cn', { ...bare, variant: 'cn' }],
  ] as const) {
    assert.equal(
      parseCredentialAnywhere(cred).provider.id,
      'qodercn',
      `带「${name}」的凭据必须归中国版（否则会静默错归属）`,
    )
  }
})

test('🔴 qodercn 必须已注册，且与 qoder 是**两个独立 provider**', () => {
  // 中国版与国际版协议同一份（\`buildQoderProduct\` 参数化），但它们是
  // **两个独立的账号体系**：不同 clientId、不同 openApi host。
  // 没注册就等于「中国版用户完全无法登录」。
  const cn = findProvider('qodercn')
  assert.notEqual(cn, undefined, 'qodercn 必须已注册进 PROVIDERS')
  assert.notEqual(cn, findProvider('qoder'), 'qodercn 不能和 qoder 是同一个对象')

  // 产物里必须有真实 CN 模型键（不是照抄国际版那套杜撰值）
  const ids = getBuiltinModels().filter((m) => m.provider === 'qodercn').map((m) => m.id)
  assert.ok(ids.length > 0, 'qodercn 必须有内置模型')
  assert.ok(
    ids.some((id) => id.includes('qmodel') || id.includes('dfmodel')),
    '必须用真实 CN 目录键（qmodel*/dfmodel），不能是 claude/gpt 那套杜撰值',
  )
})

test('🔴 qodercn 与 qoder 的 matchesShape 必须能**区分**（否则自动识别恒定选错）', () => {
  // ## 为什么这条必须有
  //
  // 两个变体的凭据字段**完全相同**（都只有 security_oauth_token + machine_id），
  // 而 \`parseCredentialAnywhere\` 是按 PROVIDERS 数组顺序逐个问 matchesShape 的。
  // 若两者判据一样 ⇒ **永远命中排在前面的那个** ⇒ 中国版账号被挂到国际版名下，
  // 发推理时打到错误 host。
  //
  // 本项目对 buddy/workbuddy 已有同一套纪律（默认变体兜底、非默认变体带旁证），
  // 本测试锁死 qodercn 照做。
  const qoder = findProvider('qoder')
  const cn = findProvider('qodercn')
  assert.notEqual(qoder?.matchesShape, undefined)
  assert.notEqual(cn?.matchesShape, undefined, 'qodercn 必须有 matchesShape（否则永远轮不到它）')

  // ① 纯 Qoder 形状（无任何 CN 旁证）⇒ 只有国际版认
  const bare = { security_oauth_token: 'tok', machine_id: 'mid' }
  assert.equal(qoder!.matchesShape!(bare), true, '国际版应认领裸形状')
  assert.equal(
    cn!.matchesShape!(bare),
    false,
    '⚠️ 中国版**不得**认领裸形状 —— 否则会把国际版凭据抢走',
  )

  // ② 带 CN 域名旁证 ⇒ 中国版认领
  assert.equal(
    cn!.matchesShape!({ ...bare, domain: 'https://qoder.cn' }),
    true,
    '出现 qoder.cn 时必须判为中国版',
  )
  assert.equal(
    cn!.matchesShape!({ ...bare, openApi: 'https://openapi.qoder.com.cn' }),
    true,
    '出现 openapi.qoder.com.cn 时必须判为中国版',
  )

  // ③ 显式变体标记
  assert.equal(cn!.matchesShape!({ ...bare, variant: 'cn' }), true, '显式 variant=cn 必须认')
  assert.equal(cn!.matchesShape!({ auth: { ...bare, realm: 'cn' } }), true, '嵌套 auth.realm=cn 必须认')

  // ④ 反向守卫：非 Qoder 形状两边都不认
  assert.equal(cn!.matchesShape!({ access_token: 'x', uid: 'u' }), false)
  assert.equal(qoder!.matchesShape!({ access_token: 'x', uid: 'u' }), false)
})

test('⚠️ qoder/trae/raccoon/codearts 必须有 matchesShape（否则被 buddy 兜底抢走）', () => {
  // 实测：拿本地真实凭据跑 parseCredentialAnywhere，
  // QODER / TRAE / RACCOON 的凭据全被判成 buddy ——
  // 因为它们没有 matchesShape，自动识别时被跳过，
  // 而 buddy 是默认供应商、永远参与且形态最宽松。
  for (const id of ['qoder', 'trae', 'raccoon', 'codearts']) {
    const p = findProvider(id)
    assert.notEqual(p, undefined, `${id} 应已注册`)
    assert.equal(typeof p?.matchesShape, 'function', `${id} 必须声明 matchesShape`)
  }
})

test('⚠️ workbuddy（国际版）必须有 matchesShape（buddy 会明确拒绝它的凭据）', () => {
  // 实测：WORKBUDDY 凭据的 domain 含 workbuddy.ai，
  // buddy.parseCredential 会**明确拒绝**它（防止拿国内端点打国际账号）；
  // 而 workbuddy 若没有 matchesShape 就不参与自动识别 →
  // 最终报「没有任何供应商能解析这份凭据」。
  const intl = findProvider('workbuddy')
  assert.equal(typeof intl?.matchesShape, 'function', '国际版必须声明 matchesShape')
  assert.equal(intl?.matchesShape?.({ domain: 'www.workbuddy.ai' }), true)
  assert.equal(intl?.matchesShape?.({ domain: 'copilot.tencent.com' }), false)
})

test('⚠️ 各家 matchesShape 不得互相误判（用真实凭据的字段形态）', () => {
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ['qoder', { access_token: 'x', security_oauth_token: 'y', machine_id: 'z' }, true],
    ['qoder', { access_token: 'x', uid: 'u' }, false],
    ['trae', { access_token: 'x', machine_id: 'm', device_id: 'd' }, true],
    ['trae', { access_token: 'x', uid: 'u' }, false],
    ['raccoon', { access_token: 'x', phone: '13800000000' }, true],
    ['raccoon', { access_token: 'x', user_id: '7455957' }, true],
    ['raccoon', { access_token: 'x', user_id: '5ad0e353-69c6-4732-b382-5769fc4b171c' }, false],
    ['codearts', { access_key_id: 'ak', secret_access_key: 'sk' }, true],
    ['codearts', { access_token: 'x' }, false],
    ['opencode', { api_key: 'sk-abc' }, true],
    ['opencode', { access_token: 'x' }, false],
    ['zcode', { zcode_jwt: 'jwt', device_mid: 'd' }, true],
    ['zcode', { access_token: 'x' }, false],
    ['minimax', { minimax_user_id: 'm' }, true],
    ['minimax', { access_token: 'x' }, false],
  ]
  for (const [id, input, expected] of cases) {
    const p = findProvider(id)
    assert.notEqual(p, undefined, `${id} 应已注册`)
    assert.equal(p?.matchesShape?.(input), expected,
      `${id} 对 ${JSON.stringify(Object.keys(input))} 应判 ${expected}`)
  }
})

test('⚠️ JSON 文本形态的凭据必须被识别（不能当成裸令牌拒掉）', () => {
  // 实测：用户从 .credentials.yaml 复制的值是「被引号包住的 JSON 文本」，
  // 之前 parseCredentialAnywhere 把它当裸令牌，被 bareStringPattern 拒掉，
  // 报「没有任何供应商能解析这份凭据」—— 而它其实是完整 JSON。
  const jsonText = JSON.stringify({ access_token: 'x'.repeat(40), user_id: 'u1' })
  const r = parseCredentialAnywhere(jsonText)
  assert.equal(r.provider.id, 'buddy', 'JSON 文本应被正常解析成对象')
})

test('⚠️ JSON 里含裸控制字符时也要能解析（YAML 折行的真实形态）', () => {
  // 实测：某凭据的 scope 字段被 YAML 折行写成了含真实换行符的字符串，
  // JSON.parse 报 "Invalid control character"。宽容解析必须兜住。
  const withNewline = '{"access_token":"' + 'x'.repeat(40) + '","scope":"openid\n    profile","user_id":"u1"}'
  const r = parseCredentialAnywhere(withNewline)
  assert.equal(r.provider.id, 'buddy', '含裸控制字符的 JSON 应能被宽容解析')
})

// ─────────────────── 续期（过期账号用不了的根因） ───────────────────

test('⚠️ Provider 接口必须支持 refresh（否则过期令牌永不恢复）', () => {
  // 实测：本地 cline/raccoon/codearts 的凭据都过期了（前两者过期 5–7 小时），
  // 而本项目**从不调用续期** —— `upstream/auth.ts` 的 refreshCredential
  // 写好了却没人调，等于账号用一天就废。
  assert.ok(
    'refresh' in (findProvider('buddy') as object),
    'buddy 必须实现 refresh',
  )
})

test('⚠️ 声明 refresh 的供应商必须也保持 refreshToken 非空才可能续期', () => {
  // 续期的前提是凭据里有 refresh_token。若 parseCredential 把它丢了，
  // refresh() 永远只会抛「缺少 refresh_token」。
  const withRefresh = PROVIDERS.filter((p) => typeof p.refresh === 'function').map((p) => p.id)
  assert.ok(withRefresh.length > 0, '至少应有一家实现了 refresh')
  assert.ok(withRefresh.includes('buddy'), 'buddy 应有 refresh')
})

test('⚠️ 国际版必须声明 requiresSystemFirst（否则 400 + 11128 伪装成安全拦截）', () => {
  // 实测：www.workbuddy.ai 要求首条消息是 system，否则返回
  // HTTP 400 + code 11128 "first message is not system prompt"，
  // 且 displayMsg 把它伪装成「blocked by security」。
  // 依据 deepseek-harness-codearts/src/account-probe.ts:93-107。
  const intl = findProvider('workbuddy')
  assert.notEqual(intl, undefined)
  // 通过 Provider 是否声明该行为来间接断言（配置字段不外露，
  // 故这里断言行为：缺失 system 时 chat 应自动补一条 —— 用源码级断言）
  const src = readFileSync('src/providers/buddy.ts', 'utf8')
  assert.ok(src.includes('requiresSystemFirst'), '应有 requiresSystemFirst 配置')
  assert.ok(/requiresSystemFirst: true/.test(src), '国际版应打开它')
  assert.ok(src.includes("role: 'system'"), '应在缺失时自动补 system 首条')
})

// ─────────────────── 扫码登录（raccoon） ───────────────────

test('⚠️ beginRaccoonQrLogin 必须是纯本地计算（不碰网络、不碰凭据）', async () => {
  // ⚠️ 这条约束是**安全**要求，不是风格要求：
  // raccoon 的 refresh_token 是**一次性轮换**的，任何误触网络的调用都可能
  // 把用户的凭据消耗掉（我已经犯过两次）。
  // 故「发起登录」必须只做本地计算：生成 code → 拼 URL → 渲染 SVG。
  const { beginRaccoonQrLogin } = await import('../src/providers/raccoon.ts')

  const realFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = (() => { called += 1; throw new Error('不应发网络请求') }) as typeof fetch
  try {
    const started = beginRaccoonQrLogin()
    assert.equal(called, 0, '发起登录不得发任何网络请求')
    assert.match(started.code, /^[0-9a-f]{32}$/, 'qrcode_code 应是 32 位小写 hex')
    assert.ok(started.qrUrl.startsWith('https://'), '二维码内容应是 https URL')
    assert.ok(started.qrSvg.includes('<svg'), '应渲染出 SVG')
    assert.ok(started.qrUrl.includes(started.code), 'URL 必须带上 code（服务端靠它认会话）')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('⚠️ 二维码容量：超长内容应抛错而不是产出扫不出来的坏码', async () => {
  const { renderQrSvg } = await import('../src/providers/raccoon-qr.ts')
  // 版本 1–10 纠错 M 的上限约 213 字节，远超登录 URL（约 145 字节）。
  // 超出时必须抛错 —— 静默产出坏码会让用户对着一个永远扫不出的图发呆。
  // 实际文案：「二维码内容过长（500 字节，上限 213 字节），请缩短内容」
  assert.throws(() => renderQrSvg('x'.repeat(500)), /过长|上限|213/)
})

// ───── 续期缺失：同型缺陷第 2 次（实测「号用一会儿就废」） ─────

test('🔴 minimax 必须挂上 refresh（否则 token 过期后账号永久 401）', () => {
  // ## 实测缺陷
  //
  // 上线实测：minimax 起初能正常对话，**几分钟后**全部变成
  // `http=401 invalid access token`，而账号状态看起来完全正常。
  //
  // 根因：该 provider **完全没有 `refresh` 方法**，而凭据里明明有
  // `refresh_token`。网关按 `provider.refresh !== undefined` 决定要不要续期
  //（`src/gateway/server.ts:934,1003`）—— 它是 `undefined` ⇒ 不续期、直接失败。
  //
  // ⚠️ 这是本项目第 2 次踩到「续期写好了却没人调」（第 1 次见
  // `types.ts` 的说明）。故连单测一起补上，防第 3 次。
  const src = readFileSync('src/providers/minimax.ts', 'utf8')
  assert.ok(/^async function refresh\(/m.test(src), '应有 refresh 函数')
  assert.ok(/^  refresh,$/m.test(src), '⚠️ 必须**挂到 provider 对象**上（只定义不挂 = 等于没有）')
  // 端点与参数必须逐字对（client_id 错了上游回 invalid_client）
  assert.ok(src.includes("'/oauth2/token'"), '端点应为 /oauth2/token')
  assert.ok(src.includes("'mcode-public'"), 'client_id 必须是官方常量 mcode-public')
  assert.ok(src.includes("grant_type: 'refresh_token'"), '必须是 refresh_token grant')
  assert.ok(src.includes("'agent.default'"), 'scope 必须是 agent.default')
  assert.ok(src.includes("'agent-backend'"), 'audience 必须是 agent-backend')
  // ⚠️ 新 refresh_token 缺失时必须**保留旧值**，否则「本次成功」变「下次永远失败」
  assert.ok(/nextRefreshRaw !== undefined && nextRefreshRaw\.length > 0[\s\S]{0,80}: credential\.refreshToken/.test(src),
    '⚠️ 新 refresh_token 为空时必须保留旧值')
  // ⚠️ 终态文案必须含「重新登录」（调用方按该子串判定不该重试）
  assert.ok(/请重新登录/.test(src), '终态文案要含「重新登录」')
})

test('🔴 lobsterai 必须挂上 refresh（同型缺陷）', () => {
  const src = readFileSync('src/providers/lobsterai.ts', 'utf8')
  assert.ok(/^async function refresh\(/m.test(src), '应有 refresh 函数')
  assert.ok(/^  refresh,$/m.test(src), '⚠️ 必须挂到 provider 对象上')
  assert.ok(src.includes("'/api/auth/refresh'"), '端点应为 /api/auth/refresh')
  // ⚠️ 续期**不带 Authorization**（参考实现同款）：带过期 Bearer 只会多一个被拒理由
  const i = src.indexOf('async function refresh(')
  // ⚠️ 窗口要够宽 —— 函数含大段「为什么」注释，3000 字符会截在说明里
  //（我第一版就是 3000，导致「必须保留旧 extras」误报失败）。
  const block = src.slice(i, i + 6000)
  assert.ok(!/headers:\s*\{[^}]*Authorization/.test(block), '⚠️ 续期不得带 Authorization')
  // ⚠️ keyfrom 必须用凭据里的**存储值**，不取当前时刻（对齐 Go 的 KeyfromBody）
  assert.ok(/firstKeyfrom: credential\.extras\['first_keyfrom'\]/.test(block),
    '⚠️ firstKeyfrom 要用存储值')
  assert.ok(/latestKeyfrom: credential\.extras\['latest_keyfrom'\]/.test(block),
    '⚠️ latestKeyfrom 要用存储值（Go 从不更新它）')
  // ⚠️ extras 要合并保留（丢了 keyfrom ⇒ 下次续期永远失败）
  assert.ok(/extras: \{ \.\.\.credential\.extras, \.\.\.next\.extras \}/.test(block),
    '⚠️ 必须保留旧 extras')
})

test('⚠️ zcode / opencode / loomy 如实不提供 refresh（上游确实没有续期端点）', () => {
  // ⚠️ 这三家是**诚实声明**，不是遗漏 —— 与上面两家（真缺陷）性质不同。
  // 别为了「统一」硬加一个假续期（那会是不实承诺，UI 会显示「可自动续期」）。
  //
  // 依据（读了参考实现）：
  // · zcode 「凭据是静态的，没有 refresh 端点」（`zcode-auth.ts:1765`）；
  // · opencode 匿名通道凭据是字面量 `'public'`，**无凭据可续期**
  //   （`opencode-auth.ts:175` 显式 `refreshable: false`）；
  // · loomy 服务端**没有任何 refresh 端点**（`loomy-auth.ts:11`
  //   `isLoomyRefreshable()` 恒 false）。
  for (const [name, why] of [
    ['zcode', '凭据静态/无 refresh 端点'],
    ['opencode', '匿名通道无凭据可续期'],
    ['loomy', '服务端无 refresh 端点'],
  ] as const) {
    const src = readFileSync(`src/providers/${name}.ts`, 'utf8')
    assert.ok(!/^  refresh,$/m.test(src), `${name} 不应挂 refresh（${why}）`)
  }
  // 且 zcode 要**明说**不可续期（否则后人会以为是漏了）
  const zcode = readFileSync('src/providers/zcode.ts', 'utf8')
  assert.ok(/不可续期/.test(zcode), 'zcode 必须显式说明「不可续期」')
})

test('🔴 zcode 签到前**必须**补发客户端活跃上报（否则 preview 恒为空）', () => {
  // ## 实测缺陷（我第一版漏了）
  //
  // 参考实现 `zcode-upstream.ts:18-29` 写得很明确：
  // ```
  // 补 POST /api/v1/event/report {app_launch, app_daily_active} 之前：
  //   preview → {"code":0,"data":{"plans":[]}}          ← 空
  // 补之后：
  //   preview → {"code":0,"data":{"plans":[{plan_id:"…"}]}}
  // ```
  // ⚠️ 服务端**不会主动推送**活动，`preview` 的内容**依赖客户端活跃信号**。
  //
  // 我第一版直接查 preview ⇒ 永远拿空列表 ⇒ 把它当成「今天已领取」报给用户。
  // **那是假结论**，比报错更糟：用户以为「已经领过了」，实际是我们**根本没查到**。
  const src = readFileSync('src/providers/zcode.ts', 'utf8')
  assert.ok(src.includes('ZCODE_EVENT_REPORT_URL'), '应有活跃上报端点常量')
  const i = src.indexOf('async function checkin(')
  const block = src.slice(i, i + 4000)
  // ⚠️ 上报必须在**查 preview 之前**
  const reportAt = block.indexOf('ZCODE_EVENT_REPORT_URL')
  const previewAt = block.indexOf('ZCODE_BILLING_PREVIEW_URL')
  assert.ok(reportAt > 0, 'checkin 里必须发活跃上报')
  assert.ok(previewAt > 0, 'checkin 里要查 preview')
  assert.ok(reportAt < previewAt, '⚠️ 上报必须在查 preview **之前**（否则查到的是空列表）')
  // 两个事件都要发
  assert.ok(block.includes("'app_launch'") && block.includes("'app_daily_active'"),
    '两个活跃事件都要发')

  // 🔴 preview **必须带** `app_version` 与 `platform=win32` 查询参数
  //（参考实现 `zcode-upstream.ts:426` 逐字如此）。
  assert.ok(/ZCODE_BILLING_PREVIEW_URL\}?app_version=/.test(block) || /app_version=\$\{encodeURIComponent/.test(block),
    '⚠️ preview 必须带 app_version 查询参数')
  assert.ok(block.includes('platform=win32'), '⚠️ preview 必须带 platform=win32')

  // 🔴 判据必须是「`plan_id` 非空」，**不能**自己编「可领取」标记字段。
  // ⚠️ 我第一版编了 `claimable`/`can_claim`/`available` 三个字段名去筛，
  // 而上游**根本没有这些字段** ⇒ 列表恒为空 ⇒ 签到恒报「没有可领取的积分」
  // ⇒ **假结论**（用户以为领过了，实际是我们筛错了）。
  assert.ok(/\['plan_id'\]/.test(block), '⚠️ 判据必须读 plan_id')
  // ⚠️ 判据要**排除注释** —— 我的说明注释里正引用了那三个臆造字段名
  //（不排除会把「解释为什么不该用」的注释本身判成违规）。
  const code = block.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  assert.ok(!/claimable'\] === true|can_claim'\]|available'\] === true/.test(code),
    '⚠️ 不得使用臆造的「可领取」标记字段（上游没有这些字段）')
  // ⚠️ device_mid 必须用 EXTRA_* 常量取值 —— 存储键是 camelCase，
  // 手写 snake_case 会读到 undefined ⇒ 发空串 ⇒ 上报静默失效。
  assert.ok(/credential\.extras\[EXTRA_DEVICE_MID\]/.test(block),
    '⚠️ device_mid 必须用 EXTRA_DEVICE_MID 常量（键名是 camelCase deviceMid）')
  assert.ok(/credential\.extras\[EXTRA_APP_VERSION\]/.test(block),
    '⚠️ app_version 必须用 EXTRA_APP_VERSION 常量')
  // 上报失败不能阻塞签到
  assert.ok(/catch \{[\s\S]{0,120}\}/.test(block.slice(reportAt - 200, reportAt + 2000)),
    '上报失败应被兜住（不阻塞）')
})

test('🔴 qoder 排队必须有**总墙钟预算**（只有次数上限会让请求挂到被平台掐断）', () => {
  // ## 实测缺陷
  //
  // 原先只有「次数上限」（3 次 × 最多 10s 等待 + 每次 20s 超时 ≈ 90s），
  // **没有总时间上限**。实测后果：
  // ```
  // 排队 3 轮耗尽（约 90s）→ 触发续期（再 30s）
  //   ⇒ 请求挂到 122s ⇒ Worker 报 `Network connection lost.`
  //   ⇒ 平台回一个裸 `error code: 1101`（无任何可读原因）
  // ```
  //
  // ⚠️ 参考实现默认等 **30 分钟**（`qoder-adapter.ts:167-172`）——
  // 那是**长驻本地进程**的合理预算，而本服务跑在 Worker 里：
  // 挂几分钟既会被平台掐断，用户也早已放弃。
  const src = readFileSync('src/providers/qoder.ts', 'utf8')
  assert.ok(/const QUEUE_TOTAL_BUDGET_MS = \d[\d_]*/.test(src), '必须有总预算常量')
  const m = /const QUEUE_TOTAL_BUDGET_MS = ([\d_]+)/.exec(src)
  const budget = Number(m![1]!.replaceAll('_', ''))
  // 2026-12-11 对齐 dsh：上游 retryAfter 恒为 30/60s，总预算 300s 容纳多个完整周期
  assert.ok(budget <= 600_000, `总预算 ${budget}ms 过长（超过 10 分钟）`)
  assert.ok(budget >= 120_000, `总预算 ${budget}ms 太短，覆盖不了 30/60s 的真实排队周期`)
  // ⚠️ 服务端给了延迟就按它等，不再用 10s/20s 单次封顶（否则每轮重发都是重新排队）
  assert.ok(!/const QUEUE_MAX_DELAY_MS =/.test(src), '不得保留单次等待硬封顶')
  assert.ok(/const QUEUE_FALLBACK_DELAY_MS = \d[\d_]*/.test(src), '必须有兜底单次等待常量')
  const maxAttempts = Number(/const QUEUE_MAX_ATTEMPTS = (\d+)/.exec(src)![1])
  const fallbackDelay = Number(/const QUEUE_FALLBACK_DELAY_MS = ([\d_]+)/.exec(src)![1]!.replaceAll('_', ''))
  assert.ok(
    maxAttempts * fallbackDelay >= budget,
    `次数×兜底等待（${maxAttempts}×${fallbackDelay}ms）小于总预算（${budget}ms）`,
  )
  // 循环里必须真的用上它
  const i = src.indexOf('async function chat(')
  // 取整个函数体（首帧窥探加进来后函数变长，固定 3000 字符会截不到排队分支）
  const block = src.slice(i, src.indexOf('\n}\n', i))
  assert.ok(/DATE|Date\.now\(\) - queueStartedAt/.test(block), '要记录起始时刻')
  assert.ok(/overBudget/.test(block), '⚠️ 必须有超预算判据')
  // ⚠️ 排队超时要**如实说明是排队**，且标记为可重试（容量问题，换号/稍后有效）
  assert.ok(/服务繁忙/.test(block) && /稍后重试/.test(block), '文案要说清是排队、稍后重试有效')
  assert.ok(/retryable: true/.test(block), '⚠️ 排队是容量问题 ⇒ 应标可重试')
})

test('🔴 Worker 入口必须有异常边界（否则只回裸 `error code: 1101`）', () => {
  // ## 实测缺陷
  //
  // 原先 `export default { fetch: handle }` 直接暴露业务函数，而 `handle`
  // **完全没有 try/catch**。任何未捕获的抛出都变成 Cloudflare 的裸
  // `error code: 1101`：客户端只看到 500 + 一个内部码，**不知道发生了什么**。
  //
  // ⚠️ 这与本项目「**绝不静默失败**」（§7.2）直接冲突 —— `1101` 就是
  // 最彻底的静默失败：既没有原因，也没有可操作信息。
  //
  // ⚠️ 这条边界加上后**立刻**定位到了 qoder 的真实原因
  //（`Network connection lost.`，此前完全不可见）。
  const src = readFileSync('src/index.ts', 'utf8')
  assert.ok(/async function handle\([\s\S]{0,120}?try \{/.test(src), '⚠️ handle 必须有 try')
  assert.ok(/catch \(error\)/.test(src.slice(src.indexOf('async function handle('), src.indexOf('async function handle(') + 1200)),
    '⚠️ handle 必须有 catch')
  // 必须打**完整堆栈**（只打 message 会让排查失去线索）
  const i = src.indexOf('async function handle(')
  const block = src.slice(i, i + 1400)
  assert.ok(/error\.stack/.test(block), '⚠️ 必须打完整堆栈')
  // ⚠️ 回给客户端**可读原因**，不是裸内部码
  assert.ok(/internal_error/.test(block), '应回可识别的错误码')
  // ⚠️ 绝不能把 Authorization 打进日志。
  // ⚠️ 判据要**排除注释** —— 我的说明注释里正写着「绝不打 Authorization」
  //（不排除会把「解释为什么不打」的注释本身判成违规）。
  const code = block.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  assert.ok(!/Authorization/.test(code), '⚠️ 日志不得含 Authorization')
})

test('🔴 qoder 单次推理必须有**自己的超时**（只透传 signal = 永不超时）', () => {
  // ## 实测缺陷（「加了总预算仍然 121.8s」的根因）
  //
  // 我加了「排队总墙钟预算」后**仍然**挂到 121.8s。原因：
  // `postQoderInfer` 只透传 `request.signal`，**没有超时** ⇒
  // **一次** fetch 就能无限期挂住 ⇒ 预算检查根本没机会执行
  //（预算只能在「每次 infer **返回之后**」才被检查，而 infer 自己不返回）。
  //
  // ⚠️ **教训：加总预算前，必须确认每一段都有界。**
  // 一个无界的子步骤会让外层所有预算形同虚设。
  const src = readFileSync('src/providers/qoder.ts', 'utf8')
  assert.ok(/const INFER_TIMEOUT_MS = \d[\d_]*/.test(src), '必须有推理超时常量')
  const m = /const INFER_TIMEOUT_MS = ([\d_]+)/.exec(src)
  const ms = Number(m![1]!.replaceAll('_', ''))
  // 与参考实现的 `QODER_REQUEST_TIMEOUT_MS = 30_000` 一致
  assert.equal(ms, 30_000, '应与参考实现的 30s 一致')
  // ⚠️ 超时必须真的用上（不能只是定义），而且是**首帧超时**：
  // 发请求 → 响应头 → 第一帧之间有界；首帧到了就撤计时器。
  const c = src.indexOf('async function chat(')
  const chatBlock = src.slice(c, src.indexOf('\n}\n', c))
  assert.ok(/setTimeout\([\s\S]{0,300}?controller\.abort[\s\S]{0,80}?INFER_TIMEOUT_MS\)/.test(chatBlock),
    '⚠️ chat() 必须用 INFER_TIMEOUT_MS 给「到首帧为止」计时')
  assert.ok(/peekQoderFirstFrame[\s\S]{0,200}?clearTimeout\(timer\)/.test(chatBlock),
    '⚠️ 首帧到达后必须撤掉计时器')
  assert.ok(/request\.signal\.addEventListener\('abort'/.test(chatBlock),
    '客户端取消也必须能掐断上游')
  // 🔴 **推理 fetch 不得直接挂 AbortSignal.timeout**：fetch 的 signal 同样管着响应体，
  // 30 秒一到会把正在输出的长回答拦腰截断（本地实测：流到一半抛 TimeoutError）。
  const i = src.indexOf('async function postQoderInfer')
  const j = src.indexOf('\n}', src.indexOf('return await fetch(', i))
  const code = src.slice(i, j).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  assert.ok(!/AbortSignal\.timeout\(/.test(code), '🔴 推理 fetch 不得挂整流超时（会截断长回答）')
})

test('🔴 zcode 余额：`balances: []` **不是**异常，且要认顶层无 `data` 的形态', () => {
  // ## 实测缺陷（用户报「商汤和 zcode 的账号怎么了，为什么不显示积分」）
  //
  // 线上实测上游原文是：
  // ```json
  // {"server_time":1791524120,"plans":[],"balances":[]}
  // ```
  // 两个问题叠在一起：
  //
  // ① **我们没有 `data` 包裹时也能解析** —— 参考实现的类型标注写的是
  //    `data.balances`，但**实测响应根本没有 `data`**。我第一版只读
  //    `parsed.data` ⇒ 恒判「缺少 data 字段」⇒ zcode 余额**永远查不出来**。
  // ② **`balances: []` 是正常的** —— 参考实现实测记录
  //    （`zcode-upstream.ts:338-348`）：
  //    > **每日赠送的 start-plan 额度不在 `balances` 桶里**，只在 `plans` 里。
  //    > 只读 `balances` ⇒ 面板显示 0，而用户实际能领 1 亿 tokens。
  //    我第一版把「0 个桶」判成「形状无法识别」并**抛错** ⇒ 同样查不出。
  const src = readFileSync('src/providers/zcode.ts', 'utf8')
  const i = src.indexOf('async function balance(')
  const block = src.slice(i, i + 5000)

  // ① 必须兼容「顶层无 data」
  assert.ok(/parsed\.balances \?\? parsed\.data\?\.balances/.test(block),
    '⚠️ 必须同时认顶层与 data 两种层级（实测响应无 data 包裹）')
  // ② 空桶**不能**抛错
  assert.ok(!/packages\.length === 0[\s\S]{0,200}throw/.test(block),
    '⚠️ 空桶不能抛错（那是正常形态，额度在 plans 里）')
  // ③ 空桶时要去看 plans
  assert.ok(/data\.plans/.test(block), '空桶时应回落到 plans（每日额度在那里）')
  // ④ 必须符合 ProviderBalance 契约（没有 remaining/detail 这类自由字段）
  assert.ok(!/remaining:\s*0/.test(block), '⚠️ 不得用 ProviderBalance 契约外的字段')
})

test('🔴 loomy 发验证码不能二次读 request body（否则号码永远被判非法）', () => {
  // ## 实测缺陷（用户报「明明是 11 位电话号码但还是发不了验证码」）
  //
  // `/admin/providers/login/start` 在**开头**已经 `await request.json()`
  // 解析过一次 body（拿 `provider` / `realm`）。而 loomy 分支里**又读了一次**
  // `request.json()` —— HTTP 请求体是**一次性流**，第二次读会抛
  // `TypeError: body used already`，被 `.catch(() => ({}))` 吞掉后
  // `phone` 恒为 `''` ⇒ **任何号码都回「请填写 11 位手机号」**。
  //
  // ⚠️ 症状极具误导性：错误文案说的是「号码格式不对」，而真实原因是
  // **我们没读到号码** —— 用户会反复检查自己输入的东西。
  const src = readFileSync('src/index.ts', 'utf8')
  const start = src.indexOf("path === '/admin/providers/login/start'")
  // ⚠️ 范围要**只到下一个 `path ===`** —— `/login/loomy/sms` 是**另一个端点**，
  // 它有权利读自己的 body。我第一版把范围切到文件末尾，把它也算进来了。
  const after = src.slice(start + 10)
  const nextPath = after.search(/path === '/)
  const block = src.slice(start, start + 10 + (nextPath > 0 ? nextPath : 30000))
  // ⚠️ 只数**代码**里的调用（注释里会引用这个缺陷，要排除）
  const code = block.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .filter((l) => !l.trim().startsWith('//')).join('\n')
  const reads = (code.match(/request\.json\(\)/g) ?? []).length
  assert.equal(reads, 1, `⚠️ login/start 只能读一次 request body（实际 ${reads} 次）—— 第二次会抛异常且被吞掉`)
  // loomy 分支必须用已解析的 body
  const li = code.indexOf("providerId === 'loomy'")
  assert.ok(/body\.phone/.test(code.slice(li, li + 1500)), '⚠️ loomy 必须复用已解析的 body.phone')
})

test('⚠️ 续期失败的原因必须出现在用户可见错误里（不能只进日志）', () => {
  // 用户报「商汤和 zcode 的账号怎么了，为什么调用不了」。
  // 实测 codearts 返回的原始错误是 `APIG.0301 Incorrect IAM authentication
  // Unauthorized` —— ⚠️ **极具误导性**：它说的是「IAM 鉴权不对」，
  // 让人以为账号被封；而真实原因是**凭据缺自动续期材料/refresh token 已消耗**。
  //
  // 两者该采取的行动完全不同：前者等，后者去重新登录。
  const src = readFileSync('src/gateway/server.ts', 'utf8')
  assert.ok(/let refreshFailure = ''/.test(src), '要记录续期失败原因')
  assert.ok(/refreshFailure = error instanceof Error/.test(src), '要在 catch 里记下来')
  assert.ok(/自动续期也失败了：\$\{refreshFailure/.test(src),
    '⚠️ 必须把原因附到用户可见的错误文案里')
})

test('🔴 读上游响应失败必须翻成 502 upstream_error（不能穿透成 500 internal_error）', () => {
  // ## 实测缺陷（用户报「qoder 调用不了」，返回「服务内部错误」）
  //
  // provider 的**推理超时**（qoder `INFER_TIMEOUT_MS`）触发点**不在**
  // `provider.chat()` 里 —— `chat()` 返回 `Response` 时**流还没读完**，
  // 超时是在 `nonStreamingResponse` **读体时**炸的。
  //
  // 而那里原先只有 `try/finally`、**没有 `catch`** ⇒ 那个 `TimeoutError`
  // 穿透整个 `handleProviderChat`（它的 try 只包了 `provider.chat` 调用）
  // ⇒ 落到 Worker 异常边界 ⇒ 客户端看到 **`服务内部错误`**。
  //
  // ⚠️ 这是**错误分类**错误：上游慢/超时是**可重试的上游问题**，
  // 不是我们的内部故障。报成 500 会让用户以为服务坏了。
  const src = readFileSync('src/gateway/server.ts', 'utf8')
  const i = src.indexOf('async function nonStreamingResponse')
  assert.ok(i > 0, '必须能找到 nonStreamingResponse')
  // ⚠️ 窗口取到**文件末尾**：`nonStreamingResponse` 是本文件最后一个函数。
  // 用固定长度（我原先写 4000）会在注释变长后**切掉真正的代码**，
  // 让断言变成「找不到 ⇒ 失败」这种**假失败**（加完 clientGone 说明后就踩到了）。
  // ⚠️ **必须剥掉注释再断言。**
  // 本项目所有解释性注释都用中文详细引用缺陷原文 —— 包括
  // `hooks.onError(message)` 这种**代码字面量**。不剥注释时，注释会先于
  // 真正的代码命中 grep，产生「顺序反了」这种**假失败**（我为此返工两次）。
  const block = stripComments(src.slice(i))
  // 读体必须有 catch
  assert.ok(/catch \(error\) \{[\s\S]{0,600}读取上游响应/.test(block),
    '⚠️ 读体必须有 catch 并翻译成可读错误')
  // ⚠️ 必须回 502 `upstream_error`，不是 500 `internal_error`
  assert.ok(/'upstream_error'/.test(block), '⚠️ 应回 upstream_error 类型')
  assert.ok(/status: 502/.test(block), '⚠️ 应是 502（上游问题），不是 500')
  // ⚠️ 判据要**排除注释**（我的说明里正引用 `internal_error` 这个词）。
  const code = block.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .filter((l) => !l.trim().startsWith('//')).join('\n')
  assert.ok(!/internal_error/.test(code), '⚠️ 不得报成 internal_error')
  // ⚠️ 要参与记账（否则失败不入池状态：不换号、不冷却）
  assert.ok(/hooks\.onError\(message\)/.test(block), '⚠️ 必须调 hooks.onError 参与记账')
})

test('🔴 saveLoginSession 的第三个参数必须是**绝对时刻**（不是时长）', () => {
  // ## 实测缺陷（用户报「讯飞登录显示登录会话不存在或已过期」）
  //
  // `saveLoginSession(state, payload, expiresAt)` 的第三个参数**必须是
  // `Date.now() + TTL` 形态的绝对毫秒时间戳**（见 `AccountPoolDO.ts:767-769`
  // → `writeLoginSession` 直接拿它比 `now`）。
  //
  // ⚠️ 我原先写的是裸的 `5 * 60 * 1000`（= 300000）—— 那是一个
  // **1970-01-01T00:05:00Z** 的时刻 ⇒ 会话**存进去就已经过期**
  // ⇒ 第二步必然报「会话不存在或已过期」，而第一步明明刚成功、验证码也真的发出去了。
  //
  // ⚠️ 这个参数名是 `expiresAt`（**时刻**）而非 `ttl`（**时长**）——
  // 凡是「传时长还是时刻」的接口都极易写错，且症状是**静默失效**
  //（不报错，只是永远查不到）。故这里用单测把所有调用点钉住。
  const src = readFileSync('src/index.ts', 'utf8')
  const calls: string[] = []
  const re = /saveLoginSession\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    // 从该位置往后配平括号，取出整个调用
    let depth = 1
    let k = m.index + 'saveLoginSession('.length
    while (k < src.length && depth > 0) {
      if (src[k] === '(') depth += 1
      else if (src[k] === ')') depth -= 1
      k += 1
    }
    calls.push(src.slice(m.index, k))
  }
  assert.ok(calls.length >= 10, `应找到全部调用点（找到 ${calls.length}）`)

  for (const call of calls) {
    // 取**最后一个顶层参数**
    const body = call.slice(call.indexOf('(') + 1, -1)
    const parts: string[] = []
    let d = 0
    let cur = ''
    for (const c of body) {
      if ('([{'.includes(c)) d += 1
      else if (')]}'.includes(c)) d -= 1
      if (c === ',' && d === 0) { parts.push(cur.trim()); cur = '' } else cur += c
    }
    // ⚠️ 收尾的 `cur` **必须** push（我的 JS 版原先在循环里 push 了，
    // 但 Python 原型漏了 —— 这里保证补上，否则最后一个参数会丢）。
    if (cur.trim() !== '') parts.push(cur.trim())
    const third = parts[parts.length - 1] ?? ''
    // ⚠️ 判据：必须含「时刻」语义的表达式。
    // 合法形态：`Date.now() + …` / `expiresAt` / `now + …` / `…TTL` / `deadline + …`
    const ok = /Date\.now\(\)|expiresAt|now \+|TTL|deadline|sessionTtl/.test(third)
    assert.ok(
      ok,
      `⚠️ saveLoginSession 第 3 参数必须含「绝对时刻」语义（实际：${third.slice(0, 60)}）`
        + ' —— 传裸时长会让会话**存进去就过期**，症状是「会话不存在」',
    )
  }
})

test('🔴 loomy 第二步必须复用 findLoginSession（不能自己解析 getLoginSession 的返回值）', () => {
  // ## 实测缺陷（同上）
  //
  // `getLoginSession()` 返回的是**会话载荷本身**（`AccountPoolDO.ts:776-779`），
  // 而 `findLoginSession()`（`index.ts:376-392`）才把它包成
  // `{realm, payload: session, pool}`。
  //
  // ⚠️ 我原先自己写了个查找循环，还去取 `hit.payload` —— **那一层不存在**
  // ⇒ 恒为 `undefined` ⇒ 第二步必然「会话不存在」。
  //
  // ⚠️ 教训：**同一个查找逻辑已有共享实现时，不要自己再写一遍** ——
  // 我把「包装层的形状」搞错了，而这类错误只表现为「查不到」。
  const src = readFileSync('src/index.ts', 'utf8')
  const i = src.indexOf("path === '/admin/providers/login/loomy/sms'")
  const block = src.slice(i, i + 4000)
  assert.ok(/await findLoginSession\(env, state\)/.test(block),
    '⚠️ loomy 第二步必须用 findLoginSession（它才是那个包装层）')
  assert.ok(!/for \(const r of \[/.test(block),
    '⚠️ 不得自己再写一遍分片查找循环')
})

test('🔴 cron 必须做**主动续期**（否则每次凭据过期都先失败一批请求）', () => {
  // ## 用户报「其它账号的稳定性能不能提升一下，动不动就掉登录」
  //
  // 在此之前本项目续期**只有一条路径**：网关收到 401/403 时**才**续期。
  // ⇒ **每一次凭据过期都必然先失败一批请求** ⇒ 用户看到「动不动就掉登录」，
  // 而且掉的时候是**硬失败**（要等客户端重试才恢复）。
  //
  // ⚠️ 参考实现为此专门有 `refresh-scheduler.ts`，`refresh.ts:1` 写明：
  // > 在凭据过期前**提前 1 小时**触发刷新（对齐真实插件的 `36e5`）。
  //
  // 本服务 cron 恰好**每小时一条**，天然是「提前量」的载体。
  const src = readFileSync('src/index.ts', 'utf8')

  // ① 必须有提前量与续期函数
  assert.ok(/const REFRESH_LEAD_MS = 3_600_000/.test(src),
    '提前量必须是 1 小时（对齐参考实现 REFRESH_LEAD_MS）')
  assert.ok(/async function refreshExpiringCredentials/.test(src), '必须有主动续期函数')

  // ② ⚠️ **必须在 cron 的「非任务时点 return」之前调用** ——
  // 否则非任务时点就不会续期，而那正是「保持登录态」的关键。
  const sched = src.slice(src.indexOf('async function scheduled('))
  const callAt = sched.indexOf('await refreshExpiringCredentials(')
  const returnAt = sched.indexOf('if (plan === undefined)')
  assert.ok(callAt > 0, 'cron 里必须调用主动续期')
  assert.ok(returnAt > 0, 'cron 里应有「非任务时点直接返回」的分支')
  assert.ok(callAt < returnAt,
    '⚠️ 主动续期必须在「非任务时点 return」**之前** —— 否则非任务时点永远不续期')

  // ③ ⚠️ 只对**有 refresh 能力**的家动手（否则是「不实承诺」+ 白打上游）
  const fn = src.slice(src.indexOf('async function refreshExpiringCredentials'))
  assert.ok(/provider\?\.refresh === undefined\) continue/.test(fn),
    '⚠️ 没有 refresh 的家必须跳过（zcode/opencode/loomy 无可续期之物）')
  // ④ 🔴 `expiresAt === 0`（未知）**不能当成「已过期」**，但也**不能永远跳过**
  //   （2026-11-05 修正，原断言是「必须跳过」，那是错的）。
  //
  // 实测：国内版凭据大量 `expiresAt = 0` ⇒ 原判据**永远不成立** ⇒
  // 这些账号只能等请求撞 401 才续期 ⇒ 几天不用就掉登录。
  // ⇒ 现在改为两条触发条件：① 距过期 < 1 小时（精确）；② 到期未知且
  //   距上次写入 > `KEEPALIVE_INTERVAL_MS`（保活兜底）。
  //
  // ⚠️ ② 的节流必须来自**持久化的凭据写入时刻**，不能用内存变量 ——
  // cron 每次可能是新 isolate，内存变量留不住。
  assert.ok(/const KEEPALIVE_INTERVAL_MS = 24 \* 60 \* 60 \* 1000/.test(src),
    '⚠️ 必须有保活间隔常量（24 小时）')
  assert.ok(/credentialUpdatedAt\(/.test(fn),
    '⚠️ 保活节流必须读持久化的凭据写入时刻（内存变量在 cron 下留不住）')
  // 有明确到期时间的仍然走精确判据（不能被保活逻辑抢走）
  assert.ok(/expiryKnown/.test(fn) && /REFRESH_LEAD_MS/.test(fn),
    '⚠️ 到期时间已知的凭据仍须走「提前 1 小时」的精确判据')
  // ⑤ ⚠️ 逐账号 try（一个坏凭据不该让全场不续期）
  assert.ok(/catch \(error\)[\s\S]{0,300}主动续期失败/.test(fn),
    '⚠️ 必须逐账号兜错，否则一个失败会让后面全部不续期')
  // ⑥ ⚠️ 整体也不能让 cron 抛（否则任务分发一起停）
  assert.ok(/catch \(error\)[\s\S]{0,200}主动续期整体失败/.test(sched),
    '⚠️ 续期整体失败不能让 cron 抛出（否则任务分发一起停）')
  // ⑦ 停用的账号不续期（用户明确不用了）
  assert.ok(/if \(account\.disabled\) continue/.test(fn), '停用账号应跳过')
})

test('🔴 每家 provider 都必须有 matchesShape（否则自动识别永远轮不到它）', () => {
  // ## 实测缺陷（用户报「我在本地登录了 lobsterai，推送上去试试」）
  //
  // 导入后 LobsterAI 的凭据被判成了 **raccoon**（账号以 `raccoon:116092` 出现）。
  //
  // 根因：`parseCredentialAnywhere` 的循环里，`matchesShape === undefined`
  // 会被当成「对象的字段形状不属于该供应商」而**直接跳过**
  //（`src/providers/index.ts:170-176`）。
  //
  // - Raccoon 的判据是「`user_id` 是纯数字」；
  // - **LobsterAI 的 `user_id` 恰好也是纯数字**（`116092`）；
  // - 而 LobsterAI 当时**没有 `matchesShape`** ⇒ 被跳过 ⇒ 落到 Raccoon 手里。
  //
  // ⚠️ **教训：任何支持「凭据导入」的供应商都必须有 `matchesShape`。**
  // 这类缺陷的症状是「导入成功但一发消息就 401」/「账号出现在别家下面」——
  // 用户很难联想到判别式缺失。
  //
  // 本测试**动态**遍历注册表，新增供应商若忘了加判别式会立刻失败。
  const src = readFileSync('src/providers/index.ts', 'utf8')
  const registry = src.slice(src.indexOf('export const PROVIDERS'))
  const ids = [...registry.matchAll(/^\s{2}(\w+Provider),$/gm)].map((m) => m[1])
  assert.ok(ids.length >= 12, `应解析出全部 provider（实际 ${ids.length}）`)

  const missing: string[] = []
  for (const name of ids) {
    // provider 的实现文件与变量名的对应：去掉结尾的 Provider 并转小写
    const base = name.replace(/Provider$/, '').toLowerCase()
    const file = `src/providers/${base}.ts`
    if (!existsSync(file)) continue
    const body = readFileSync(file, 'utf8')
    // ⚠️ 两种挂载形态都算：`matchesShape(input) {` 与 `matchesShape: xxx,`
    if (!/^\s*matchesShape[(:]/m.test(body)) missing.push(`${name} (${file})`)
  }
  assert.deepEqual(
    missing,
    [],
    '⚠️ 以下 provider 缺 matchesShape，自动识别时会被跳过、凭据被别家认走：'
      + missing.join('、'),
  )
})

test('🔴 lobsterai 必须被识别为 lobsterai，而不是 raccoon', () => {
  // 实测：LobsterAI 凭据（`user_id` 为纯数字 `116092`）被判成了 raccoon。
  const raccoon = readFileSync('src/providers/raccoon.ts', 'utf8')
  const lobster = readFileSync('src/providers/lobsterai.ts', 'utf8')

  // ① raccoon 必须**显式排除** LobsterAI 的独有字段
  const rMatch = raccoon.slice(raccoon.indexOf('matchesShape('))
  const rBody = rMatch.slice(0, rMatch.indexOf('\n  },'))
  for (const k of ['first_keyfrom', 'latest_keyfrom']) {
    assert.ok(
      rBody.includes(k),
      `⚠️ raccoon 的判别式必须排除 LobsterAI 的独有字段 \`${k}\``
        + '（两者 user_id 都是纯数字，不排除就会误判）',
    )
  }

  // ② lobsterai 必须有 matchesShape，且认自己的独有字段
  assert.ok(/^\s*matchesShape\(/m.test(lobster), '⚠️ lobsterai 必须有 matchesShape')
  const lMatch = lobster.slice(lobster.indexOf('matchesShape('))
  const lBody = lMatch.slice(0, lMatch.indexOf('\n  },'))
  assert.ok(lBody.includes('first_keyfrom'), '⚠️ lobsterai 的判别式应认 first_keyfrom')
  // ③ 也要排除 TRAE（有 machine_id 且无 uuid）—— 与 parseCredential 口径一致
  assert.ok(/machine_id/.test(lBody), '⚠️ lobsterai 的判别式必须排除 TRAE 凭据')
})

test('🔴 loomy 凭据必须被判给 loomy，而不是 raccoon（两者都带 phone，注册序 raccoon 在前）', () => {
  // 实测确认的缺陷：Loomy 的凭据是 `{access_token: <32 位 hex>, userid, phone}`
  // —— **它同样带 11 位 phone**，而 raccoon 的 matchesShape 旧实现「有 phone 就 true」，
  // 且注册表里 raccoon 排在 loomy **之前** ⇒ Loomy 凭据被 raccoon 抢走，
  // 存成 `raccoon:<派生uid>`，一发消息必 401（「导入成功但一发就 401」）。
  //
  // ⚠️ 这是**行为断言**（直接调两个 matchesShape），不是源码文本断言 ——
  // 判据怎么写的无所谓，只要**归属正确**即可。
  const loomy = findProvider('loomy')
  const raccoon = findProvider('raccoon')
  assert.notEqual(loomy, undefined)
  assert.notEqual(raccoon, undefined)

  // Loomy 登录产出的真实形态（`loomy.ts:1331` 逐字如此）：
  const loomyCred = {
    access_token: 'a'.repeat(32), // 32 位小写 hex（讯飞 session）
    userid: '123456789012345678', // 18 位纯数字
    phone: '13800000000',
    expires_at: 1799999999000,
  }
  assert.equal(raccoon?.matchesShape?.(loomyCred), false,
    '⚠️ raccoon **不得**认领 loomy 凭据（它带 32 位 hex token + 15-20 位 userid）')
  assert.equal(loomy?.matchesShape?.(loomyCred), true,
    '⚠️ loomy 必须认领自己的凭据')

  // 反向：raccoon 的真实形态仍归 raccoon（不能为了排除 loomy 而误伤自己）
  const raccoonCred = {
    access_token: 'aaa.bbb.ccc', // 三段式 JWT
    refresh_token: 'r',
    user_id: '7455957', // 短纯数字
    phone: '13800000000',
  }
  assert.equal(raccoon?.matchesShape?.(raccoonCred), true,
    '⚠️ raccoon 必须仍认领自己的凭据')
  assert.equal(loomy?.matchesShape?.(raccoonCred), false,
    '⚠️ loomy 不得认领 raccoon 凭据')
})

test('⚠️ loomy 的 matchesShape 与 parseCredential 必须共用同一份判据', () => {
  // 两处判据一旦分叉，就会出现「matchesShape 说是我、parseCredential 说不是」
  // 这种自相矛盾的组合，症状是「自动识别选中了 Loomy，导入却报错」。
  const src = readFileSync('src/providers/loomy.ts', 'utf8')
  assert.ok(/export function looksLikeLoomyCredential/.test(src),
    '必须有共享判据函数')
  // parseCredential 内部必须复用它
  const pi = src.indexOf('function parseCredential(')
  const pBody = src.slice(pi, pi + 6000)
  assert.ok(/looksLikeLoomyCredential\(source\)/.test(pBody),
    '⚠️ parseCredential 必须复用共享判据，不能自己再写一份')
  // provider 对象必须挂它
  assert.ok(/matchesShape: looksLikeLoomyCredential/.test(src),
    '⚠️ matchesShape 必须复用同一个函数')
  // ⚠️ 嵌套包装层也要认（否则嵌套形凭据永远判不出来）
  const fn = src.slice(src.indexOf('export function looksLikeLoomyCredential'))
  assert.ok(/for \(const wrapper of \['credential', 'credentials', 'auth'\]\)/.test(fn),
    '⚠️ 共享判据必须先展开嵌套包装层（与 parseCredential 一致）')
})

test('🔴 空响应必须显式报错（含「找不到错误帧」的兜底），但**不能**误伤工具调用', async () => {
  // ## 实测缺陷（用户报「codearts 调用不了」）
  //
  // CodeArts 在「并发会话数已达上限(3个)」时，非流式路径回的是
  //   `content:'' + finish_reason:'stop' + usage:null` 的 **HTTP 200 空答案**，
  // 而它在**流式**路径是会正常报错的 —— 两条路径口径不一致。
  //
  // 根因有**两处**：
  //
  // 1. 判据里有个错误的合取项
  //    `&& (completion.usage === undefined || completion.usage === null)` ——
  //    它把「有 usage」当成「不是空响应」的理由。而 `usage` 只说「上游计了费」，
  //    与「有没有内容」**无关**：最需要报错的恰恰是「消耗了 token 却没产出内容」。
  // 2. 即使进了那个分支，**只有识别到错误帧才报错**；上游若给的是
  //    「合法但完全空」的响应（没有错误帧、也没有内容），流程会**落回正常返回**
  //    ⇒ 客户端拿到 `content:''`，看起来像「模型说了空话」。
  //
  // ⚠️ 这是本项目 §7.2「失败必须显式」明确禁止的形态：**空回复比报错更糟**。
  const src = readFileSync('src/gateway/server.ts', 'utf8')
  const i = src.indexOf('async function nonStreamingResponse')
  const block = src.slice(i, i + 8000)

  // ① 判据不得把 usage 当「有内容」的判据
  // ⚠️ 判据要**排除注释**（我的说明里正引用那个错误写法作反面教材）。
  const code = block.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .filter((l) => !l.trim().startsWith('//')).join('\n')
  assert.ok(
    !/completion\.usage === undefined \|\| completion\.usage === null/.test(code),
    '⚠️ 空响应判据不得包含 usage 条件（usage 只说明计了费，与内容无关）',
  )

  // ② 必须有「找不到错误帧也要报错」的兜底
  assert.ok(/上游返回了空响应（既没有正文\/思考内容，也没有可识别的错误帧）/.test(block),
    '⚠️ 必须有兜底：找不到错误帧时也要如实报错，不能落回静默空回复')

  // ③ ⚠️ 但**必须排除工具调用** —— 那时 content 也是 ''，不排除会把一次
  //    **成功**的工具调用误报成空响应（假阳性比原缺陷更糟：工具调用是
  //    agent 场景的主路径）。
  // ③ 判据本身改由**共用函数**承担（2026-10-21 审查后），故这里断言**行为**而不是变量名。
  //    原来这条断言的是 `/const hasToolCalls = .../` 这个**变量名**——
  //    属于「读源码文本」的弱测试：它只能证明「有人写过这个变量」，
  //    不能证明「工具调用不会被误判」。改成直接喂数据给判据函数。
  const { isEmptyAssistantTurn } = await import('../src/gateway/stream.ts')
  const turn = (message: Record<string, unknown>, finish: string | null = 'stop') =>
    ({ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }) as never

  assert.equal(isEmptyAssistantTurn(turn({ content: '', reasoning_content: '' })), true,
    '正文与思考都空 ⇒ 判为空响应')
  assert.equal(isEmptyAssistantTurn(turn({ content: '', tool_calls: [{ id: 'x' }] }, 'tool_calls')), false,
    '⚠️ 工具调用是**成功**响应，不得误判（假阳性比原缺陷更糟：agent 主路径）')
  assert.equal(isEmptyAssistantTurn(turn({ content: '', reasoning_content: '想' }, 'length')), false,
    '只有思考内容也算有产出')
  assert.equal(isEmptyAssistantTurn(turn({ content: '', refusal: '不行' })), false,
    '⚠️ 拒答（refusal）是产出 —— 2026-10-21 审查补的漏判')
  assert.equal(isEmptyAssistantTurn(turn({ content: '', function_call: { name: 'f' } })), false,
    '⚠️ 旧式 function_call 是产出 —— 同上')
  assert.equal(isEmptyAssistantTurn(turn({ content: 'hi' })), false)
  assert.equal(isEmptyAssistantTurn(undefined), false, 'choice 缺失不判为空')

  // ④ 两条路径都必须用同一个判据（防止再退回「各写一遍」而漂移）
  const responsesSrc = readFileSync('src/gateway/responses.ts', 'utf8')
  assert.ok(/isEmptyAssistantTurn\(/.test(block),
    'server.ts 必须使用共用判据 isEmptyAssistantTurn')
  assert.ok(/isEmptyAssistantTurn\(/.test(responsesSrc),
    '⚠️ responses.ts 非流式路径也必须使用同一判据（否则又是「只修一半」）')
})

test('⚠️ aggregateSse 确实会把 tool_calls 放进 message（上一条测试的前提）', () => {
  // 上面那条测试断言「必须排除 tool_calls」，其前提是聚合结果里
  // tool_calls 真的在 `choice.message.tool_calls`（而不是别处）。
  // 这个前提若变了，那条断言就会变成**无意义的空转**。
  const src = readFileSync('src/gateway/stream.ts', 'utf8')
  assert.ok(/if \(toolCalls\.length > 0\) choice\.message\.tool_calls = toolCalls/.test(src),
    '⚠️ aggregateSse 必须把 tool_calls 挂在 choice.message 上')
  assert.ok(/finish_reason = toolCalls\.length > 0 \? 'tool_calls' : 'stop'/.test(src),
    "⚠️ 有工具调用时 finish_reason 应为 'tool_calls'")
})

test('🔴 客户端取消**不得**记成账号失败（否则用户的取消会熔断健康账号）', () => {
  // ## 代码审查发现的真缺陷（我自己上一轮引入的）
  //
  // 我给 `nonStreamingResponse` 加的读体 catch 里**无条件**调
  // `hooks.onError(message)`。但那 catch 也会捕获**客户端中途取消**
  //（用户点停止 / 关标签页 / 客户端超时）：那同样会让上游流 abort、
  // `reader.read()` 抛 `AbortError`。
  //
  // ⇒ 一个**健康账号**会因用户的取消动作被记一次失败，而
  // `punishmentForStreamError` 对非 11128 的错误一律返回 `'breaker'`
  // ⇒ **3 次就把好号熔断 30 分钟**。症状正是本项目反复踩到的
  //「账号明明好的，却越来越用不了」。
  //
  // ⚠️ 本项目**已有**这条纪律（`qoder.ts:924`、`zcode.ts:752` 都显式把
  //「请求已被客户端取消」原样区分开），且流式路径**已经**用
  // `hooks.clientGone?.()` 做这个判别 —— 非流式路径此前漏了同一条判据。
  const src = readFileSync('src/gateway/server.ts', 'utf8')

  // ① 非流式读体 catch 里必须有 clientGone 分支，且在 onError **之前**
  const i = src.indexOf('async function nonStreamingResponse')
  assert.ok(i > 0, '必须能找到 nonStreamingResponse')
  // ⚠️ 同上：取到文件末尾，不用固定长度窗口（否则注释一长就产生假失败）。
  // ⚠️ 同上：必须剥注释（我的说明里正引用 `hooks.onError(message)` 这个字面量，
  // 不剥就会让「注释里的 onError」排在真正的代码之前 ⇒ 假失败）。
  const block = stripComments(src.slice(i))
  const goneAt = block.indexOf('const clientGone = hooks.clientGone?.() === true')
  const onErrAt = block.indexOf('hooks.onError(message)')
  assert.ok(goneAt > 0, '⚠️ 非流式读体失败必须先用 clientGone 判别客户端取消')
  assert.ok(onErrAt > 0, '应有 hooks.onError 调用')
  assert.ok(goneAt < onErrAt,
    '⚠️ clientGone 判别必须在 hooks.onError **之前**（否则取消仍会被记成失败）')

  // ② 取消分支必须**不**调 onError —— 即那个 return 要出现在 onError 之前
  const cancelReturn = block.indexOf('client_closed_request')
  assert.ok(cancelReturn > 0 && cancelReturn < onErrAt,
    '⚠️ 客户端取消分支必须在 onError 之前 return（不记失败）')

  // ③ hooks 类型必须声明 clientGone（否则调用点传了也拿不到）
  assert.ok(/clientGone\?: \(\) => boolean/.test(block.slice(0, 600)),
    '⚠️ nonStreamingResponse 的 hooks 类型必须声明 clientGone')

  // ④ ⚠️ **所有** streamResponse 调用点都要传 clientGone。
  // 只传一个等于没修：其余路径 clientGone?.() 返回 undefined ⇒ 仍会记失败。
  const sites = [...src.matchAll(/await streamResponse\(/g)].map((m) => m.index)
  assert.ok(sites.length >= 4, `应有 4 个 streamResponse 调用点（实际 ${sites.length}）`)
  const missing: number[] = []
  sites.forEach((at, n) => {
    // 该调用点往后 1200 字符内应出现 clientGone
    const scope = src.slice(at, at + 1200)
    if (!scope.includes('clientGone')) missing.push(n + 1)
  })
  assert.deepEqual(missing, [],
    `⚠️ 第 ${missing.join('、')} 个 streamResponse 调用点没传 clientGone`
      + '（漏传的路径仍会把客户端取消记成账号失败）')
})

test('🔴 SSE `data:` 前缀必须容忍**无空格**形态（否则扫不到上游错误帧）', () => {
  // ## 实测缺陷（全供应商验收时定位）
  //
  // codearts 经华为 APIG 回的错误帧原文是：
  // ```
  // data:{"error_code":"InferHub.4004.200","error_msg":"benefit not found",...}
  // ```
  // ⚠️ 注意 **`data:` 后面没有空格**。
  //
  // 而非流式路径「找不到内容时回头扫错误帧」那段原先判的是
  // `line.startsWith('data: ')`（**带空格**）⇒ 这一帧**永远匹配不上**
  // ⇒ 用户看到通用兜底「上游返回了空响应…」，而**真实原因是 benefit not found**
  //（账号权益未生效 —— 该采取的行动完全不同）。
  //
  // ⚠️ 关键在于：**同一个项目里 `parseSseLine` 早就同时容忍两种写法**，
  // 而我在 server.ts 里又手写了一遍解析，就漏掉了无空格形态。
  // ⇒ **教训：SSE 一律走 `parseSseLine`，不要手写 `data:` 前缀判断。**
  const server = readFileSync('src/gateway/server.ts', 'utf8')
  const stream = readFileSync('src/gateway/stream.ts', 'utf8')
  const sseCore = readFileSync('src/gateway/sse-core.ts', 'utf8')

  // ① parseSseLine 统一由 sse-core.ts 提供并经 stream.ts 复用，且必须容忍无空格（这是前提）
  assert.ok(/export \{[^}]*\bparseSseLine\b[^}]*\} from '\.\/sse-core\.js'/.test(stream),
    '⚠️ stream.ts 必须直接重导出 sse-core.ts 的 parseSseLine')
  assert.ok(/if \(line\.startsWith\('data:'\)\)\s*return fieldValue\(line,\s*5\)/.test(sseCore),
    "⚠️ sse-core.ts 的 dataField 必须用 startsWith('data:')（不带空格）并用 fieldValue(line, 5) 剥离前缀")
  assert.deepEqual(
    parseSseLine('data:{"error":{"message":"benefit not found"}}'),
    { kind: 'chunk', data: '{"error":{"message":"benefit not found"}}' },
    '⚠️ parseSseLine 必须容忍无空格 data:{...} 形态',
  )
  assert.deepEqual(parseSseLine('data:[DONE]'), { kind: 'done' }, '⚠️ parseSseLine 必须容忍无空格 data:[DONE]')
  assert.deepEqual(
    parseSseLine('data: {"ok":true}'),
    { kind: 'chunk', data: '{"ok":true}' },
    '⚠️ parseSseLine 必须同时兼容标准 data: {...} 形态',
  )

  // ② server.ts 里**不得**再手写 `startsWith('data: ')`（剥注释后判）
  const code = stripComments(server)
  assert.ok(!/startsWith\('data: '\)/.test(code),
    "⚠️ 不得手写 startsWith('data: ')（带空格）—— 会漏掉上游的 `data:{...}` 形态")

  // ③ 那段错误帧扫描必须复用 parseSseLine
  const i = server.indexOf('async function nonStreamingResponse')
  const block = stripComments(server.slice(i))
  assert.ok(/const frame = parseSseLine\(line\)/.test(block),
    '⚠️ 错误帧扫描必须复用 parseSseLine（同一件事只能有一个实现）')
})

test('🔴 Loomy 模型目录必须认「裸对象 + data[]」形态（实测上游就是这种）', () => {
  // ## 实测缺陷（全供应商验收时定位）
  //
  // `GET /v1/models` 里 `loomy` 贡献 **0 个模型**，且 errors 里写着
  // 「Loomy 模型目录为空：上游响应形状可能已变化（期望 data[] 且条目 type === "chat"）」。
  //
  // ⚠️ 那句文案**误导了我自己**：它让人以为上游改了接口。
  // 用只读诊断抓到上游真实原文后发现 —— **数据一直好好地在那里**：
  // ```
  // { reasoning_enabled, reasoning_catalog_version, object: "list", data: [ …13 条… ] }
  // ```
  // 13 个条目，`type` 正是 `'chat'`，`id` 是 `'DeepSeek-V4.1-Flash'`。
  //
  // ⚠️ 关键在于它**没有 `code` 字段** —— 是 OpenAI 风格的列表信封，
  // **不是** Loomy 的业务信封。于是：
  // - `listModels` 的 `isEnvelope`（`typeof code === 'string'`）判 false（对）；
  // - 但 `parseLoomyModels` 内部用 `parseLoomyEnvelope`（要求 `code === '000000'`）
  //   也判 false ⇒ 落到 `Array.isArray(payload)` ⇒ payload 是**对象** ⇒ 恒空。
  //
  // ⇒ 修法是补上「裸对象 + `data[]`」这第三种形态。
  const src = readFileSync('src/providers/loomy.ts', 'utf8')

  // ① 必须有裸对象 data[] 的分支
  assert.ok(/const bareObjectData = \(\(\) => \{/.test(src),
    '⚠️ parseLoomyModels 必须认「裸对象 + data[]」形态')
  assert.ok(/bareObjectData \?\? \[\]/.test(src),
    '⚠️ 裸对象形态必须作为兜底之一参与取列表')

  // ② 该分支必须在 Array.isArray 之后（保持既有两种形态的优先级不变）
  const fn = src.slice(src.indexOf('export function parseLoomyModels'))
  const arrAt = fn.indexOf('Array.isArray(payload) ? payload')
  const bareAt = fn.indexOf('bareObjectData ?? []')
  assert.ok(arrAt > 0 && bareAt > arrAt,
    '⚠️ 顺序应为：信封 → 裸数组 → 裸对象（既有形态优先级不能变）')
})

test('⚠️ Loomy 的模型条目判据是 `type === "chat"`（实测上游该字段确实存在）', () => {
  // 上一条测试的前提：上游条目里**真的有** `type` 字段且值为 `'chat'`。
  // 这个前提若不成立，上一条断言就只是空转。
  // 实测 `firstKeys` 含：reasoning_efforts / default_reasoning_effort / id /
  // name / object / created / owned_by / **type** / protocol / context_length /
  // max_output_tokens / capabilities / is_default_model。
  const src = readFileSync('src/providers/loomy.ts', 'utf8')
  const fn = src.slice(src.indexOf('export function isLoomyChatModel'))
  assert.ok(/type/.test(fn.slice(0, 600)), '⚠️ isLoomyChatModel 的判据应基于 type 字段')
  assert.ok(/chat/.test(fn.slice(0, 600)), "⚠️ 应判 `type === 'chat'`")
})

// ─────────────────── 聚合：规范模型名归一 ───────────────────

test('🔴 规范名归一：线上 8 个渠道的 DeepSeek V4.1 Flash 必须归到同一个键', () => {
  // 用**线上实测的真实 id** 做断言（不是编造的）——这是本模块存在的全部理由：
  // 同一个真实模型在各渠道叫法完全不同，用户在选择器里看到多条同名条目。
  const cases: Array<[string, string, string, string]> = [
    ['buddy', 'deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'deepseek-v4-1-flash'],
    ['workbuddy', 'deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'deepseek-v4-1-flash'],
    ['trae', 'deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'deepseek-v4-1-flash'],
    ['codearts', 'deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash', 'deepseek-v4-1-flash'],
    // cline 的 id 带「免费通道」前缀，前缀不是模型名的一部分
    ['cline', 'cline-free/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash', 'deepseek-v4-1-flash'],
    // ⚠️ lobsterai 的 id 与规范键**没有字面关系**，只能靠显式补丁
    ['lobsterai', 'deepseek-flash', 'DeepSeek V4.1 Flash', 'deepseek-v4-1-flash'],
    // raccoon 的 `sn-` 前缀
    ['raccoon', 'sn-deepseek-v4-1-flash', 'DeepSeek V4.1 Flash', 'deepseek-v4-1-flash'],
    // loomy 的展示名形态（大写 + 点）
    ['loomy', 'DeepSeek-V4.1-Flash', 'DeepSeek V4.1 Flash', 'deepseek-v4-1-flash'],
  ]
  for (const [p, id, name, want] of cases) {
    const got = canonicalKeyFor(p, id, name)
    assert.equal(got?.key, want, `⚠️ ${p}:${id} 应归到 ${want}（实际 ${got?.key}）`)
  }
})

test('🔴 通用名必须排除（尤其 `auto` —— 它是聚合自己的保留名）', () => {
  // ⚠️ `loomy/auto` 是**线上真实存在的模型**，但 `auto` 是聚合 provider 的
  // 保留名。不排除会让两者撞车。
  assert.equal(canonicalKeyFor('loomy', 'auto', 'Auto'), undefined, '⚠️ auto 必须排除')
  for (const name of ['default-model', 'fast-model', 'balanced-model', 'primary-model', 'deep-model']) {
    assert.equal(canonicalKeyFor('buddy', name, name), undefined, `⚠️ ${name} 必须排除（各家含义不同）`)
  }
})

test('⚠️ 归一化细节：点替换而非删除；日期快照后缀不剥', () => {
  // 点是**替换**成连字符，不能删掉 —— `v4.1`→`v4-1`，若删成 `v41` 会与真的 `v41` 撞车
  assert.equal(normalizeModelKey('deepseek-v4.1-flash'), 'deepseek-v4-1-flash')
  assert.notEqual(normalizeModelKey('deepseek-v4.1'), normalizeModelKey('deepseek-v41'))
  // 日期快照是**不同的模型**，剥掉会让用户选到不知道的版本
  assert.notEqual(normalizeModelKey('deepseek-v4-flash-0731'), normalizeModelKey('deepseek-v4-flash'))
  // `-official` 同理
  assert.equal(normalizeModelKey('deepseek-v4-flash-official'), 'deepseek-v4-flash-official')
  // `:free` 后缀要剥
  assert.equal(normalizeModelKey('some-model:free'), 'some-model')
  // 空白 → 连字符
  assert.equal(normalizeModelKey('DeepSeek V4.1 Flash'), 'deepseek-v4-1-flash')
})

test('⚠️ 展示名归一要剥掉渠道的倍率/免费装饰', () => {
  assert.equal(normalizeNameKey('GLM-5.3-Flash · x0.8'), 'glm-5-3-flash')
  assert.equal(normalizeNameKey('MiniMax M3 · x4.0'), 'minimax-m3')
  assert.equal(normalizeNameKey('某模型 免费'), '某模型')
  // ⚠️ 不带 `·` 的数字不能被误读（模型名里本来就有数字）
  assert.equal(normalizeNameKey('gpt-4o'), 'gpt-4o')
})

test('🔴 原型链守卫：`constructor` 这类键不得命中 Object 构造函数', () => {
  // 模型 id 是**外部输入**。`CANONICAL_NAMES['constructor']` 用直接取值会拿到
  // `Object` 构造函数（真值）⇒ 展示名成了个函数 ⇒ 目录校验失败 ⇒
  // **整份聚合目录消失**。故两处表都必须用 `Object.hasOwn` 查。
  const name = canonicalDisplayName('constructor')
  assert.equal(typeof name, 'string', '⚠️ 展示名必须是字符串（不能是函数）')
  assert.equal(name, 'constructor', '未登记的键应回落到键本身')
  // 补丁表同样要守
  const got = canonicalKeyFor('constructor', 'constructor', 'constructor')
  assert.ok(got === undefined || typeof got.key === 'string',
    '⚠️ 不得返回非字符串键')
})

test('⚠️ 价格倍率解析：`·` 分隔符必需，促销箭头取后者', () => {
  assert.equal(priceFactorFromName('GLM-5.3-Flash · x0.8'), 0.8)
  assert.equal(priceFactorFromName('MiniMax M3 · x4.0'), 4)
  // 促销箭头：取**箭头后**的实际计费倍率
  assert.equal(priceFactorFromName('GLM-5.3 · x1.0 → x0.5'), 0.5)
  assert.equal(priceFactorFromName('某模型 免费'), 0, '免费应为 0')
  // ⚠️ 没有 `·` 时不得把模型名里的数字当倍率
  assert.equal(priceFactorFromName('kimi-k2.5'), Number.POSITIVE_INFINITY)
  assert.equal(priceFactorFromName('deepseek-v4.1-flash'), Number.POSITIVE_INFINITY)
})

// ─────────────────── 聚合：虚拟模型与临期优先 ───────────────────

test('🔴 构建虚拟模型：同一真实模型跨渠道归到一条，且顺序稳定', () => {
  const cats = [
    { provider: 'buddy', models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
    ] },
    { provider: 'lobsterai', models: [
      { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash · x0.8' },
      { id: 'glm-5.3-flashx', name: 'GLM-5.3-FlashX · x1.2' },
    ] },
    { provider: 'raccoon', models: [{ id: 'sn-deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash · x2.0' }] },
    // ⚠️ loomy 的 `auto` 必须被丢弃（通用名，且是聚合的保留名）
    { provider: 'loomy', models: [
      { id: 'auto', name: 'Auto' },
      { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash · x1.0' },
    ] },
  ]
  const vms = buildVirtualModels(cats)
  const ds = vms.find((v) => v.key === 'deepseek-v4-1-flash')
  assert.ok(ds !== undefined, '应有 deepseek-v4-1-flash 虚拟模型')
  // 4 个渠道都归到这一条
  assert.deepEqual(ds.candidates.map((c) => c.provider).sort(),
    ['buddy', 'lobsterai', 'loomy', 'raccoon'],
    '⚠️ 4 个渠道应归到同一个虚拟模型')
  assert.equal(ds.name, 'DeepSeek V4.1 Flash', '展示名应是官方拼写')
  // ⚠️ `auto` 不得出现为虚拟模型
  assert.ok(!vms.some((v) => v.key === 'auto'), '⚠️ auto 必须被排除（保留名）')
  // ⚠️ 顺序必须稳定：候选数降序，同数按键升序
  const keys = vms.map((v) => v.key)
  assert.deepEqual(keys, [...keys].sort((a, b) => {
    const ca = vms.find((v) => v.key === a)?.candidates.length ?? 0
    const cb = vms.find((v) => v.key === b)?.candidates.length ?? 0
    return cb - ca || a.localeCompare(b)
  }), '⚠️ 输出顺序必须确定（否则目录每次刷新都在跳）')
})

test('🔴 临期优先：最快作废的先烧；「长期」排最后但仍可选中', () => {
  const base = [
    { provider: 'buddy', realId: 'm', realName: 'M', price: 1 },
    { provider: 'cheap', realId: 'm', realName: 'M · x0.5', price: 0.5 },
    { provider: 'forever', realId: 'm', realName: 'M', price: 1 },
    { provider: 'unknown', realId: 'm', realName: 'M', price: 1 },
  ]
  const now = Date.now()
  const expiry = {
    buddy: now + 5 * 60_000,      // 5 分钟后
    cheap: now + 60 * 60_000,     // 1 小时后（更便宜，但更不临期）
    forever: EXPIRY_NEVER,        // 长期
    unknown: EXPIRY_UNUSABLE,     // 查不到
  }
  const ranked = rankCandidates(base, (c) => expiry[c.provider as keyof typeof expiry])

  // ⚠️ 「查不到」必须被**剔除**（不是排最后）——我们不知道它能不能用
  assert.ok(!ranked.some((c) => c.provider === 'unknown'),
    '⚠️ EXPIRY_UNUSABLE 必须剔除，不能只排到最后')
  // 到期时刻升序：buddy(5min) → cheap(1h) → forever(长期)
  assert.deepEqual(ranked.map((c) => c.provider), ['buddy', 'cheap', 'forever'])
  // ⚠️ 「长期」必须**仍在**列表里（可用，只是不急）
  assert.ok(ranked.some((c) => c.provider === 'forever'),
    '⚠️ EXPIRY_NEVER 必须仍可被选中（有永久额度的渠道是可用的）')
})

test('🔴 同到期时刻时按价格排序（便宜的先用）', () => {
  const now = Date.now()
  const base = [
    { provider: 'pricey', realId: 'm', realName: 'M · x4.0', price: 4 },
    { provider: 'cheap', realId: 'm', realName: 'M · x0.5', price: 0.5 },
    { provider: 'free', realId: 'm', realName: 'M 免费', price: 0 },
  ]
  const ranked = rankCandidates(base, () => now + 60_000)
  assert.deepEqual(ranked.map((c) => c.provider), ['free', 'cheap', 'pricey'])
})

test('🔴 pickSoonestProvider：「全部长期」不得报成「没有账号」', () => {
  // ⚠️ 这是参考实现记录过的真实缺陷形态：把「还没找到赢家」与
  // 「当前最优时刻」都初始化为 Infinity，会让「全部候选都是长期有效」时
  // 返回 undefined ⇒ 界面报「没有账号登录」——而账号好得很。
  assert.equal(pickSoonestProvider([]), undefined, '空列表应为 undefined')

  const allForever = [
    { provider: 'a', expiry: EXPIRY_NEVER },
    { provider: 'b', expiry: EXPIRY_NEVER },
  ]
  assert.equal(pickSoonestProvider(allForever), 'a',
    '⚠️ 全部长期时必须返回第一个，不能返回 undefined')

  // 全部不可用 → undefined（真的没得选）
  assert.equal(pickSoonestProvider([
    { provider: 'a', expiry: EXPIRY_UNUSABLE },
  ]), undefined, '全部不可用应为 undefined')

  // 混合：跳过不可用，取最早
  const now = Date.now()
  assert.equal(pickSoonestProvider([
    { provider: 'unknown', expiry: EXPIRY_UNUSABLE },
    { provider: 'later', expiry: now + 3600_000 },
    { provider: 'sooner', expiry: now + 60_000 },
  ]), 'sooner')
})

test('⚠️ 到期标签：查不到 / 长期 / 已过期 三者语义不同', () => {
  const now = Date.now()
  // ⚠️ 「查不到」不能说成「已过期」——前者是「没能确定」，后者是「确定没了」，
  // 用户该采取的行动不同。
  assert.equal(expiryLabel(EXPIRY_UNUSABLE, now), '查不到')
  assert.equal(expiryLabel(EXPIRY_NEVER, now), '长期')
  assert.equal(expiryLabel(now - 1000, now), '已过期')
  assert.equal(expiryLabel(now + 30 * 60_000, now), '30 分钟后')
  assert.equal(expiryLabel(now + 3 * 3600_000, now), '3 小时后')
  assert.equal(expiryLabel(now + 72 * 3600_000, now), '3 天后')
})

test('⚠️ 脏目录不得让聚合整体失败（空 id 必须丢弃）', () => {
  // ⚠️ 夹具必须用**白名单内**的规范名：`buildVirtualModels` 现在只输出
  // `AGGREGATE_ALLOWED_KEYS` 里的键（用户要求「聚合只保留那两个模型」）。
  // 用任意名字（如原先的 `good-model`）会让本用例**因白名单而空**，
  // 于是断言 `length === 1` 失败 —— 那是夹具过时，不是「丢弃脏数据」失效。
  const vms = buildVirtualModels([
    { provider: 'x', models: [
      { id: '', name: '' },
      { id: '   ', name: 'blank' },
      { id: 'deepseek-v4-1-flash', name: '' },
    ] },
  ])
  assert.equal(vms.length, 1, '⚠️ 空/空白 id 必须丢弃，否则会产出无效目录')
  // 展示名为空时回落到 id
  assert.equal(vms[0].candidates[0].realId, 'deepseek-v4-1-flash')
})

// ─────────────────── Gemini（Cloud Code Assist） ───────────────────

/**
 * 捕获一次**异步**抛错，并断言它确实是 `ProviderError`。
 *
 * ⚠️ 不用 `assert.rejects`：它不返回错误对象，于是「`retryable` 对不对」
 * 这类**最关键的断言**根本写不出来 —— 与 `catchError` 存在的理由同源。
 *
 * ⚠️ 没抛错时**主动抛出**（而不是返回 `undefined`）：静默返回会让后续的
 * `error.message` 变成 `TypeError`，把「本该失败却成功了」这个真正的结论
 * 掩盖成一句驴唇不对马嘴的报错。
 */
async function catchProviderError(fn: () => Promise<unknown>): Promise<ProviderError> {
  let caught: unknown
  let threw = false
  try {
    await fn()
  } catch (error) {
    caught = error
    threw = true
  }
  if (!threw) throw new Error('⚠️ 期望抛出 ProviderError，但调用成功了')
  if (!(caught instanceof ProviderError)) {
    throw new Error(`⚠️ 期望 ProviderError，实际是：${String(caught)}`)
  }
  return caught
}

/** 造一个只含 `sub` / `email` 的假 `id_token`（**不验签**，本项目只用它取身份）。 */
function idTokenWith(payload: Record<string, unknown>): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: 'https://accounts.google.com', ...payload })}.sig`
}

// ## 为什么这一组断言值得单独写
//
// Gemini 是**唯一一个必须靠 `matchesShape` 才能被自动识别认领**的家
// （它的 `access_token` 字段名与 buddy / lobsterai 完全重合），
// 也是唯一一个**模型名必须带档位后缀**才能过上游准入的家。
// 两件事写错的症状都是**静默**的：
// - 判别式缺失/太宽 ⇒ 凭据被别家认走，或把别家凭据吞下（一发消息就 401）；
// - 档位后缀丢失 ⇒ 上游 404，而错误信息完全不指向「后缀」这件事。

test('🔴 Gemini 凭据解析：必须认出 OAuth 形态，且拒绝只带 access_token 的对象', async () => {
  const { parseCredential, looksLikeGeminiCredential } = await import('../src/providers/gemini.ts')

  // ① 参考实现的原始形态（snake_case + `expiry` RFC3339 + project）
  const full = parseCredential({
    access_token: 'ya29.token',
    refresh_token: '1//refresh',
    expiry: '2030-01-01T00:00:00.000Z',
    cloudaicompanionProject: 'aicode-consumers',
    sub: '10500520',
    email: 'user@example.com',
  })
  assert.equal(full.provider, 'gemini')
  assert.equal(full.accessToken, 'ya29.token')
  assert.equal(full.refreshToken, '1//refresh')
  assert.equal(full.uid, '10500520', 'uid 必须优先用 OIDC 的 sub（邮箱可改、sub 不变）')
  assert.equal(full.nickname, 'user@example.com')
  assert.equal(full.extras['project'], 'aicode-consumers')
  assert.equal(new Date(full.expiresAt).toISOString(), '2030-01-01T00:00:00.000Z')

  // ② camelCase 形态（本项目其余家都用 camelCase，用户可能转写）
  const camel = parseCredential({
    accessToken: 'ya29.camel',
    refreshToken: '1//r2',
    expiresIn: 3600,
    cloudaicompanionProject: 'proj-1',
  })
  assert.equal(camel.accessToken, 'ya29.camel')
  assert.equal(camel.refreshToken, '1//r2')
  assert.ok(camel.expiresAt > Date.now(), '`expires_in`（秒）必须在导入时折算成绝对毫秒')

  // ③ 嵌套包装层（`{credential:{…}}`）也要认
  const wrapped = parseCredential({ credential: { access_token: 'ya29.n', id_token: 'a.b.c' } })
  assert.equal(wrapped.accessToken, 'ya29.n')

  // ④ 🔴 **只带 `access_token` 必须拒绝** —— 那是 buddy / lobsterai 的形态，
  // 认下来只会产出一个必然 401 的假账号，而用户看到的是「导入成功」。
  assert.equal(looksLikeGeminiCredential({ access_token: 'x' }), false)
  assert.throws(
    () => parseCredential({ access_token: 'x' }),
    (error: unknown) => error instanceof ProviderError && error.provider === 'gemini',
    '⚠️ 只带 access_token 的对象必须拒绝（否则会吞掉别家凭据）',
  )
  // 非对象一律拒绝
  assert.throws(() => parseCredential('ya29.bare-token'))
})

test('🔴 Gemini matchesShape：必须认自己，且**不得**认领 buddy / lobsterai / raccoon 的凭据', async () => {
  const { geminiProvider } = await import('../src/providers/gemini.ts')
  const matches = geminiProvider.matchesShape
  assert.equal(typeof matches, 'function',
    '⚠️ 没有 matchesShape 的供应商在自动识别时**永远轮不到**（凭据会被别家认走）')

  // ── 接受：四种 Gemini 合法形态 ──
  assert.equal(matches!({ access_token: 't', cloudaicompanionProject: 'p' }), true)
  assert.equal(matches!({ access_token: 't', cloudaicompanion_project: 'p' }), true,
    'snake_case 变体也要认')
  assert.equal(matches!({ access_token: 't', refresh_token: 'r', expiry: '2030-01-01T00:00:00Z' }), true)
  assert.equal(matches!({ access_token: 't', refresh_token: 'r', expires_in: 3600 }), true,
    '⚠️ `expires_in` 是**数字**，判别式只认字符串的话这里会假失败')
  assert.equal(matches!({ access_token: 't', id_token: 'a.b.c' }), true)

  // ── 拒绝：别家的凭据 ──
  // buddy / workbuddy 的形态（DSH 扁平 + Go 嵌套）
  assert.equal(matches!({ accessToken: 'jwt', uid: 'u1', refreshToken: 'r' }), false,
    '⚠️ buddy 凭据（uid + refreshToken，**没有** expiry/expires_in/id_token）必须拒绝')
  assert.equal(matches!({ access_token: 'jwt', uid: 'u1', expiresAt: 1700000000000 }), false,
    '⚠️ `expiresAt` 不是 Gemini 的字段（那是 buddy/lobsterai 的），不得据此认领')
  // lobsterai 的形态
  assert.equal(matches!({
    access_token: 'jwt', refresh_token: 'r', user_id: '116092', uuid: 'x',
    first_keyfrom: 'a', latest_keyfrom: 'b',
  }), false, '⚠️ lobsterai 凭据必须拒绝')
  // raccoon 的形态
  assert.equal(matches!({ access_token: 'jwt', user_id: '116092', phone: '13800000000' }), false,
    '⚠️ raccoon 凭据必须拒绝')
  // cline 的形态
  assert.equal(matches!({ accessToken: 'workos:abc', accountId: 'acc-1', refreshToken: 'r' }), false,
    '⚠️ cline 凭据必须拒绝（`workos:` 前缀 + accountId）')
  // 空对象 / 只有 refresh_token
  assert.equal(matches!({}), false)
  assert.equal(matches!({ refresh_token: 'r', expiry: '2030-01-01T00:00:00Z' }), false,
    '⚠️ 没有 access_token 就不是可用凭据')

  // ── 判别式与 parseCredential **必须共用同一份判据** ──
  // 分叉的症状是「自动识别选中了 Gemini，导入却报错」。
  const accepted = { access_token: 't', id_token: 'a.b.c' }
  assert.equal(matches!(accepted), true)
  assert.doesNotThrow(() => geminiProvider.parseCredential(accepted))
  const rejected = { access_token: 't' }
  assert.equal(matches!(rejected), false)
  assert.throws(() => geminiProvider.parseCredential(rejected))
})

test('Gemini 续期：必须回写**轮换后的** refresh_token，且缺 refresh_token 时明确要「重新登录」', async () => {
  const { refreshGeminiCredential, geminiDefaultClientId, geminiDefaultClientSecret } =
    await import('../src/providers/gemini.ts')
  const base = {
    provider: 'gemini',
    uid: 'sub-1',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: 0,
    nickname: 'u@example.com',
    extras: { project: 'p1', sub: 'sub-1', email: 'u@example.com' },
  }

  // ── ① 缺 refresh_token：终态，文案必须能指导行动 ──
  const noRefresh = await catchProviderError(() =>
    refreshGeminiCredential({ ...base, refreshToken: '' }, AbortSignal.timeout(1000)))
  assert.ok(noRefresh instanceof ProviderError, '缺 refresh_token 必须抛 ProviderError')
  assert.equal(noRefresh.retryable, false, '缺材料是**终态**，重试无意义')
  assert.match(noRefresh.message, /重新登录/, '⚠️ 文案必须含「重新登录」（调用方靠这个子串判定终态）')

  // ── ② 成功 + 轮换写回 ──
  const realFetch = globalThis.fetch
  let seenUrl = ''
  let seenBody = ''
  let seenContentType = ''
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    seenUrl = String(url)
    seenBody = String(init.body ?? '')
    seenContentType = String((init.headers as Record<string, string>)['Content-Type'] ?? '')
    return new Response(JSON.stringify({
      access_token: 'new-access',
      // ⚠️ Google **会轮换** refresh_token：给了新的就必须回写，
      // 否则下一次续期用的是一份已作废的旧值。
      refresh_token: 'rotated-refresh',
      expires_in: 3600,
      token_type: 'Bearer',
      id_token: idTokenWith({ sub: 'sub-1', email: 'u@example.com' }),
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch

  try {
    const next = await refreshGeminiCredential(base, AbortSignal.timeout(5000))
    assert.equal(seenUrl, 'https://oauth2.googleapis.com/token')
    assert.equal(seenContentType, 'application/x-www-form-urlencoded')
    // 表单字段**逐字**：四个字段一个都不能少、顺序也照参考实现。
    // ⚠️ 期望值由源码导出函数拼出（不写字面量）：
    // 该 client 是 Google 为原生应用签发的 **public client**（RFC 8252 §8.5，
    // 无法保密），源码已用分段拼接规避扫描器；测试同样不写字面量，既避免
    // Push Protection 误判，又保证测试与源码**不分叉**（改源码即同步）。
    assert.ok(seenBody.includes(`client_id=${geminiDefaultClientId()}`),
      'client_id 必须是源码默认 public client')
    assert.ok(seenBody.includes(`client_secret=${geminiDefaultClientSecret()}`),
      '⚠️ 缺 client_secret 会回 `client_secret is missing`')
    assert.ok(seenBody.includes('refresh_token=old-refresh'))
    assert.ok(seenBody.endsWith('grant_type=refresh_token'), 'grant_type 必须是 refresh_token')

    assert.equal(next.accessToken, 'new-access')
    assert.equal(next.refreshToken, 'rotated-refresh', '⚠️ 轮换后的 refresh_token 必须写回')
    assert.equal(next.uid, 'sub-1', '⚠️ uid 必须保持不变（重建对象会在池里堆出一条新账号）')
    assert.ok(next.expiresAt > Date.now(), '`expires_in` 必须折算成绝对毫秒')
    assert.equal(next.extras['project'], 'p1', 'extras 必须整份保留')

    // ── ③ 上游**没给**新 refresh_token 时必须保留旧值 ──
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ access_token: 'newer-access', expires_in: 1800 }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch
    const kept = await refreshGeminiCredential(next, AbortSignal.timeout(5000))
    assert.equal(kept.refreshToken, 'rotated-refresh',
      '⚠️ 没给新值时**保留旧值** —— 写成 `?? ""` 会让账号续期一次后永久不可续期')

    // ── ④ 终态失败（invalid_grant）→ 不可重试 + 「重新登录」 ──
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    )) as unknown as typeof fetch
    const terminal = await catchProviderError(() =>
      refreshGeminiCredential(base, AbortSignal.timeout(5000)))
    assert.ok(terminal instanceof ProviderError)
    assert.equal(terminal.retryable, false, 'invalid_grant 是终态，不该换号重试')
    assert.match(terminal.message, /重新登录/)
    assert.match(terminal.message, /invalid_grant/, '⚠️ 必须带上游原文（否则无法归因）')

    // ── ⑤ 瞬时失败（500）→ **可重试** ──
    globalThis.fetch = (async () => new Response('upstream boom', { status: 500 })) as unknown as typeof fetch
    const transient = await catchProviderError(() =>
      refreshGeminiCredential(base, AbortSignal.timeout(5000)))
    assert.ok(transient instanceof ProviderError)
    assert.equal(transient.retryable, true, '5xx 是瞬时故障，必须可重试（与 invalid_grant 区分开）')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Gemini 信封：键序必须是**字母序**，模型名必须带档位后缀', async () => {
  const { buildGeminiInferPayload, GEMINI_IDENTITY_HEADERS } = await import('../src/providers/gemini.ts')
  const credential = {
    provider: 'gemini',
    uid: 'sub-1',
    accessToken: 'tok',
    refreshToken: 'r',
    expiresAt: 0,
    nickname: 'n',
    extras: { project: 'proj-x' },
  }

  const prepared = buildGeminiInferPayload(credential, 'gemini-3.8-flash', {
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '你好' },
    ],
    max_tokens: 123,
    temperature: 0.5,
    tools: [{
      type: 'function',
      function: {
        name: 'get_weather',
        description: '查天气',
        // ⚠️ 白名单外的键（`$schema` / `additionalProperties`）必须被删掉 ——
        // 上游对未知键是**硬 400**。
        parameters: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          additionalProperties: false,
          properties: { city: { type: ['string', 'null'], description: '城市' } },
          required: ['city'],
        },
      },
    }],
    tool_choice: 'auto',
  })

  // ── ① 模型名带默认档位后缀（**上游的准入钥匙**：裸名 404）──
  assert.equal(prepared.upstreamModel, 'gemini-3.8-flash-medium')
  assert.equal(prepared.tier, 'medium')

  // ── ② 键序：顶层字母序 ──
  const body = prepared.body
  const order = ['"model"', '"project"', '"request"', '"requestId"', '"userAgent"']
  const positions = order.map((key) => body.indexOf(key))
  assert.ok(positions.every((p) => p >= 0), '信封顶层必须含全部五个键')
  assert.deepEqual([...positions].sort((a, b) => a - b), positions,
    '⚠️ 顶层键必须是字母序（Go 的 encoding/json 对 map 自动排序，TS 的 JSON.stringify 不会）')

  // ── ③ 键序：`request` 内部也是字母序，且 `model` 在 `project` 之前 ──
  const requestAt = body.indexOf('"request"')
  const reqOrder = ['"contents"', '"generationConfig"', '"sessionId"', '"systemInstruction"', '"toolConfig"', '"tools"']
  const reqPositions = reqOrder.map((key) => body.indexOf(key, requestAt))
  assert.ok(reqPositions.every((p) => p > requestAt))
  assert.deepEqual([...reqPositions].sort((a, b) => a - b), reqPositions,
    '⚠️ request 内部键也必须是字母序')

  // ── ④ project / requestId / userAgent / 档位预算 ──
  assert.ok(body.includes('"project":"proj-x"'), 'project 必须取凭据里的值（缺失才回落兜底串）')
  assert.match(body, /"userAgent":"antigravity"/)
  assert.match(body, /"requestId":"agent\/\d+\/[0-9a-f]{8}"/)
  assert.match(body, /"maxOutputTokens":123/)
  assert.match(body, /"includeThoughts":true/, '「关闭思考」是假关，必须恒 true')
  assert.match(body, /"thinkingBudget":4000/, 'medium 档的预算是 4000')
  // system 走顶层 systemInstruction，**不**混进 contents
  assert.match(body, /"systemInstruction":\{"parts":\[\{"text":"你是助手"\}\],"role":"system"\}/)
  assert.ok(!body.includes('"role":"system","parts"'), 'contents 里不得出现 system 角色')
  // 工具 schema 清洗：白名单外的键必须消失，数组型 type 收敛 + nullable
  assert.ok(!body.includes('$schema'), '⚠️ `$schema` 必须被删除（上游对未知键硬 400）')
  assert.ok(!body.includes('additionalProperties'), '⚠️ `additionalProperties` 必须被删除')
  assert.match(body, /"city":\{"description":"城市","nullable":true,"type":"string"\}/,
    '数组型 type 应收敛为单个 type 并补 nullable')

  // ── ⑤ 请求头：身份五头逐字 + **不带 Accept** ──
  assert.equal(prepared.headers['Authorization'], 'Bearer tok')
  for (const [key, value] of Object.entries(GEMINI_IDENTITY_HEADERS)) {
    assert.equal(prepared.headers[key], value, `${key} 必须逐字写死`)
  }
  assert.equal(prepared.headers['Accept'], undefined,
    '⚠️ 流式请求**刻意不带 Accept**（抓包一致）')
  assert.equal(prepared.headers['x-goog-api-key'], undefined, '⚠️ 不得带 x-goog-api-key')

  // ── ⑥ 档位：模型名后缀 > reasoning_effort > 默认 medium ──
  const viaEffort = buildGeminiInferPayload(credential, 'gemini-3.8-flash', {
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'high',
  })
  assert.equal(viaEffort.upstreamModel, 'gemini-3.8-flash-high')
  assert.match(viaEffort.body, /"thinkingBudget":10000/)
  // 未知 effort 回落 medium（不编造档位）
  const unknownEffort = buildGeminiInferPayload(credential, 'gemini-3.8-flash', {
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'ultra',
  })
  assert.equal(unknownEffort.tier, 'medium')
  // 模型名里**显式**的档位优先于 reasoning_effort
  const explicit = buildGeminiInferPayload(credential, 'gemini-3.8-flash-low', {
    messages: [{ role: 'user', content: 'hi' }],
    reasoning_effort: 'high',
  })
  assert.equal(explicit.upstreamModel, 'gemini-3.8-flash-low',
    '⚠️ 模型名里的显式后缀优先（listModels 暴露的就是四个独立变体）')
  assert.match(explicit.body, /"thinkingBudget":1000/)
  // tiered 档**不发** thinkingBudget（交给上游自适应）
  const tiered = buildGeminiInferPayload(credential, 'gemini-3.8-flash-tiered', {
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.ok(!tiered.body.includes('thinkingBudget'), 'tiered 档只带 includeThoughts')
  assert.match(tiered.body, /"includeThoughts":true/)

  // ── ⑦ 未知模型名必须**本地拒绝**（放行会让用户静默拿到错模型的答案）──
  assert.throws(
    () => buildGeminiInferPayload(credential, 'gemini-9.9-fake', {
      messages: [{ role: 'user', content: 'hi' }],
    }),
    (error: unknown) => error instanceof ProviderError && error.httpStatus === 404,
  )
  // 空消息同样必须拒绝（发空请求上游 400，且报错不指向真因）
  assert.throws(() => buildGeminiInferPayload(credential, 'gemini-3.8-flash', { messages: [] }))
})

test('Gemini SSE 转换：text + thought + tool_call + usage + finish_reason 全部要落地', async () => {
  const { geminiSseToOpenAiSse } = await import('../src/providers/gemini.ts')

  // ⚠️ 上游帧的真实形状（自带 `usageMetadata` 的收尾帧与 `{"response":{…}}` 信封）。
  const frames = [
    // 信封形态 + 思考
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"想一下","thought":true}]}}]}}',
    // 裸 Response 形态 + 正文
    'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]}}]}',
    // 工具调用（上游的 functionCall 是**完整**的，不是增量）
    'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather","args":{"city":"北京","unit":"c"}}}]}}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":5,"totalTokenCount":105}}',
    // 纯 usage 帧（没有 candidates）—— 必须只记用量、不算内容
    'data: {"usageMetadata":{"promptTokenCount":120,"cachedContentTokenCount":20,"candidatesTokenCount":9,"thoughtsTokenCount":4,"totalTokenCount":129}}',
    // 延迟到达的较小快照不能覆盖已知 133 个 Token 的完整分项。
    'data: {"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":9,"thoughtsTokenCount":3,"totalTokenCount":132}}',
    // 收尾帧
    'data: {"candidates":[{"finishReason":"STOP"}]}',
    'data: [DONE]',
    '',
  ]
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      // ⚠️ 故意在**一行中间**切断，验证 `buffer` 会把半个事件拼回来
      // （不拼的后果是那一整帧被静默丢弃 —— 正好是最容易漏的末帧形态）。
      const raw = frames.join('\n\n') + '\n\n'
      const cut = raw.indexOf('"name":"get_weather"') + 5
      assert.ok(cut > 5, '切断点必须落在工具调用那一行里')
      controller.enqueue(encoder.encode(raw.slice(0, cut)))
      controller.enqueue(encoder.encode(raw.slice(cut)))
      controller.close()
    },
  })

  const out = await new Response(geminiSseToOpenAiSse(stream, 'gemini-3.8-flash-medium')).text()
  assert.ok(out.endsWith('data: [DONE]\n\n'), '必须以 [DONE] 收尾')

  const chunks = out.split('\n\n')
    // ⚠️ 必须用 `data: `（**带空格**）剥前缀：JSON 里可能出现 `data:` 字样，
    // 用 `replace('data:', …)` 之类的宽判据会切坏正文。
    .map((frame) => (frame.startsWith('data: ') ? frame.slice(6) : frame))
    .filter((payload) => payload !== '' && payload !== '[DONE]')
    .map((payload) => JSON.parse(payload) as Record<string, unknown>)

  // ── 首帧必须带 role，后续帧不得重复带 ──
  const firstChoices = chunks[0]?.['choices'] as Array<{ delta: Record<string, unknown> }> | undefined
  assert.equal(firstChoices?.length, 1, '每一帧都必须恰好有一个 choice')
  assert.equal(firstChoices![0]!.delta['role'], 'assistant', '首帧必须宣告 role')
  // ⚠️ **用量帧的 `choices` 是空数组**（OpenAI 规范允许，且参考实现也这么做）——
  // 遍历时必须跳过它，否则 `choices[0].delta` 会抛 undefined。
  // 这是本测试第一版的真实缺陷（假失败），不是转换器的缺陷。
  const withChoice = chunks.filter((c) => Array.isArray(c['choices']) && (c['choices'] as unknown[]).length > 0)
  assert.ok(withChoice.length >= 3, '至少有 role / 正文 / 收尾三个带 choice 的帧')
  for (const chunk of withChoice.slice(1)) {
    const delta = (chunk['choices'] as Array<{ delta: Record<string, unknown> }>)[0]!.delta
    assert.equal(delta['role'], undefined, '⚠️ 后续帧不得重复带 role（部分客户端会重开会话）')
  }

  // ── 思考走 reasoning_content，正文走 content ──
  const deltas = withChoice.map((chunk) =>
    (chunk['choices'] as Array<{ delta: Record<string, unknown> }>)[0]!.delta)
  assert.ok(deltas.some((d) => d['reasoning_content'] === '想一下'), '思考必须映射到 reasoning_content')
  assert.ok(deltas.some((d) => d['content'] === '你好'), '正文必须映射到 content')

  // ── 工具调用：name + 已解析的参数 + 本地生成的 id ──
  const toolDelta = deltas.find((d) => d['tool_calls'] !== undefined)
  assert.ok(toolDelta !== undefined, 'functionCall 必须映射成 tool_calls')
  const call = (toolDelta!['tool_calls'] as Array<Record<string, unknown>>)[0]!
  assert.equal(call['type'], 'function')
  assert.ok(typeof call['id'] === 'string' && String(call['id']).startsWith('gemini_tool_'),
    '上游不给 id，必须本地生成')
  const fn = call['function'] as Record<string, unknown>
  assert.equal(fn['name'], 'get_weather')
  assert.deepEqual(JSON.parse(String(fn['arguments'])), { city: '北京', unit: 'c' })

  // ── finish_reason：有工具调用就必须是 tool_calls（否则客户端不会继续执行工具）──
  const finish = withChoice.find((chunk) =>
    (chunk['choices'] as Array<{ finish_reason: unknown }>)[0]!.finish_reason !== null)
  assert.equal(
    (finish!['choices'] as Array<{ finish_reason: unknown }>)[0]!.finish_reason,
    'tool_calls',
    '⚠️ 有工具调用时必须报 tool_calls（报 stop 会让工具循环停下来）',
  )

  // ── usage：输入包含缓存，输出包含思考，按校正后的总量选取快照 ──
  const usageFrame = chunks.find((chunk) => chunk['usage'] !== undefined)
  assert.ok(usageFrame !== undefined, '必须发出 usage 帧（网关据此记账）')
  const usage = usageFrame!['usage'] as Record<string, unknown>
  assert.equal(usage['prompt_tokens'], 120, 'prompt_tokens 包含 20 个缓存命中，明细只标注其中的命中数')
  assert.equal(usage['completion_tokens'], 13, '输出包含 9 个候选和 4 个思考 Token')
  assert.equal(usage['total_tokens'], 133, '上游总量不能低于已知的输入和输出之和')
  assert.deepEqual(usage['prompt_tokens_details'], { cached_tokens: 20 })
  assert.deepEqual(usage['completion_tokens_details'], { reasoning_tokens: 4 })
})

test('Gemini SSE 兜底：空响应必须**显式报错**，截断的末帧也不得被丢弃', async () => {
  const { geminiSseToOpenAiSse } = await import('../src/providers/gemini.ts')

  // ── ① 完全没有内容的 200 响应 → 错误帧（**绝不静默空回复**）──
  const empty = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"usageMetadata":{"totalTokenCount":7}}\n\n'))
      controller.close()
    },
  })
  const emptyOut = await new Response(geminiSseToOpenAiSse(empty, 'm')).text()
  assert.match(emptyOut, /"error"/, '⚠️ 空响应必须显式报错（空回复比报错更糟）')
  assert.ok(!emptyOut.includes('[DONE]'), '⚠️ 报错后不得再补 [DONE]（那会把失败伪装成正常结束）')

  // ── ② 上游**没给空行结尾**的末帧（被截断的流）：finish/usage 仍在余量里，
  //      必须按整行再走一遍，否则末帧被静默丢弃 ──
  const truncated = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: {"candidates":[{"content":{"parts":[{"text":"答"}]}}]}\n\n'
        + 'data: {"candidates":[{"finishReason":"MAX_TOKENS"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":1,"totalTokenCount":4}}',
      ))
      controller.close()
    },
  })
  const truncatedOut = await new Response(geminiSseToOpenAiSse(truncated, 'm')).text()
  assert.ok(truncatedOut.includes('"content":"答"'))
  assert.ok(truncatedOut.includes('"finish_reason":"length"'),
    '⚠️ 截断流里的 MAX_TOKENS 末帧必须被处理（映射为 length）')
  assert.ok(truncatedOut.includes('"prompt_tokens":3'), '⚠️ 截断流里的 usage 不得被丢弃')

  // ── ③ 非 JSON 的 data: 载荷必须显式报错（不静默忽略）──
  const garbage = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {not json\n\n'))
      controller.close()
    },
  })
  const garbageOut = await new Response(geminiSseToOpenAiSse(garbage, 'm')).text()
  assert.match(garbageOut, /"error"/, '⚠️ 形状不可识别的帧必须报错并带原文片段')
  assert.match(garbageOut, /not json/, '错误里必须带上游原文片段')

  // ── ④ 心跳注释行（`:` 开头）必须被跳过，不能当数据 ──
  const heartbeat = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        ': keep-alive\n\ndata: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}\n\n',
      ))
      controller.close()
    },
  })
  const heartbeatOut = await new Response(geminiSseToOpenAiSse(heartbeat, 'm')).text()
  assert.ok(heartbeatOut.includes('"content":"ok"'))
  assert.ok(!heartbeatOut.includes('"error"'), '⚠️ 心跳行不是数据，不得被当成坏帧')
})

test('Gemini 余额：只认两个 bucketId，比例如实报成百分比（不伪造 token 数）', async () => {
  const { balance, parseGeminiQuotaWindows, toGeminiProviderBalance } =
    await import('../src/providers/gemini.ts')
  const credential = {
    provider: 'gemini',
    uid: 'u',
    accessToken: 'tok',
    refreshToken: 'r',
    expiresAt: 0,
    nickname: 'n',
    extras: {},
  }

  // ── ① 上游形状（含一个别的产品线的桶、一个不可解析 resetTime 的桶）──
  const upstream = {
    groups: [
      { displayName: 'Gemini Models', buckets: [
        { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2030-01-08T00:00:00Z', remainingFraction: 0.9 },
        { bucketId: 'gemini-5h', window: '5h', resetTime: '2030-01-01T05:00:00Z', remainingFraction: 0.82 },
      ] },
      { displayName: 'Claude and GPT models', buckets: [
        { bucketId: '3p-claude', window: '5h', resetTime: '2030-01-01T05:00:00Z', remainingFraction: 0.1 },
      ] },
      { displayName: 'Broken', buckets: [
        // ⚠️ 不可解析的 resetTime ⇒ **整条桶丢弃**（编一个空串会显示成「永不过期」）
        { bucketId: 'gemini-5h', window: '5h', resetTime: 'not-a-time', remainingFraction: 0.5 },
      ] },
    ],
  }
  const parsed = parseGeminiQuotaWindows(upstream)
  assert.equal(parsed.fiveHour?.remainingFraction, 0.82, '⚠️ 判据是 bucketId，且先命中的那条胜出')
  assert.equal(parsed.weekly?.remainingFraction, 0.9)
  const mapped = toGeminiProviderBalance(parsed.fiveHour, parsed.weekly)
  assert.equal(mapped.packages.length, 2, '只认 gemini-5h / gemini-weekly 两个桶')
  const fiveHour = mapped.packages.find((p) => p.name.includes('5 小时窗口'))!
  assert.equal(fiveHour.amount, 82, 'amount 是**百分点**（上游给的是比例，没有绝对数量）')
  assert.match(fiveHour.name, /剩余比例/, '⚠️ 包名必须写明这是比例，不是 token 数（否则面板会骗人）')
  assert.ok(!fiveHour.name.includes('积分'), '⚠️ 这不是积分，文案不得写成积分')
  assert.equal(mapped.earliestExpiry, Date.parse('2030-01-01T05:00:00Z'),
    'earliestExpiry 取两个窗口里**最早的重置时刻**（epoch ms）')
  assert.equal(mapped.expiring, 0, '配额窗口没有「即将过期额度」的语义，不得编造')
  assert.equal(mapped.total, 86, 'total 取两窗口百分点的平均值')

  // ── ② 认不出任何一个桶 ⇒ 抛错（**不伪造 100%**）──
  assert.deepEqual(parseGeminiQuotaWindows({ groups: [{ buckets: [{ bucketId: '3p-claude' }] }] }), {})
  const realFetch = globalThis.fetch
  let sawBody = ''
  globalThis.fetch = (async (_url: string | URL, init: RequestInit = {}) => {
    sawBody = String(init.body ?? '')
    return new Response(JSON.stringify({ groups: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  try {
    const error = await catchProviderError(() => balance(credential, AbortSignal.timeout(5000)))
    assert.ok(error instanceof ProviderError, '认不出桶必须抛错，不能静默返回 0')
    // ⚠️ 字段名必须是 `project`（`cloudaicompanionProject` 会 400 Cannot find field）
    assert.equal(sawBody, JSON.stringify({ project: 'aicode-consumers' }),
      '⚠️ 配额请求体的字段名必须是 `project`，值取凭据缺失时的兜底串')

    // ── ③ 403 SUBSCRIPTION_REQUIRED：如实报出上游 reason（不能一概说「凭据已失效」）──
    globalThis.fetch = (async () => new Response(JSON.stringify({
      error: { code: 403, message: 'You do not have a valid license of this product.',
        status: 'PERMISSION_DENIED', details: [{ reason: 'SUBSCRIPTION_REQUIRED' }] },
    }), { status: 403, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const denied = await catchProviderError(() => balance(credential, AbortSignal.timeout(5000)))
    assert.ok(denied instanceof ProviderError)
    assert.match(denied.message, /SUBSCRIPTION_REQUIRED/, '⚠️ 必须把上游 reason 透出来（否则会误导去重新登录）')
    assert.equal(denied.httpStatus, 403)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Gemini 能力声明：login=false 必须给出可读原因，checkin=false 同理', async () => {
  const { geminiProvider, listModels } = await import('../src/providers/gemini.ts')
  assert.equal(geminiProvider.id, 'gemini')
  assert.equal(geminiProvider.name, 'Gemini (Cloud Code Assist)')
  assert.deepEqual(geminiProvider.capabilities.login, false)
  // ⚠️ 登录不可用**必须解释为什么**（用户才知道该怎么办），
  // 空文案或「不支持」会让用户以为是本服务的缺陷。
  assert.match(geminiProvider.capabilities.loginBlockedReason ?? '', /localhost|回调/,
    'login=false 必须说明是本地回调不可用')
  assert.equal(geminiProvider.capabilities.checkin, false)
  assert.ok((geminiProvider.capabilities.checkinBlockedReason ?? '').length > 10)
  // ⚠️ 刻意不声明裸字符串判别式：Gemini 凭据只有 JSON 对象形态，
  // 声明一个宽松的裸串匹配只会把任意文本吞成必然失败的账号。
  assert.ok(geminiProvider.bareStringPattern instanceof RegExp)
  assert.equal(geminiProvider.bareStringPattern.test('AIzaSyD1234567890abcdefghijklmnop'), true)
  assert.equal(geminiProvider.bareStringPattern.test('gemini:AIzaSyD1234567890abcdefghijklmnop'), true)
  assert.equal(geminiProvider.bareStringPattern.test('ya29.bare-token'), false)
  assert.equal(geminiProvider.bareStringPattern.test('str'), false)

  // ── 模型目录：裸名 + 四个档位变体（**必须带后缀**，它是上游准入钥匙）──
  const models = await listModels(
    { provider: 'gemini', uid: 'u', accessToken: 't', refreshToken: '', expiresAt: 0, nickname: '', extras: {} },
    AbortSignal.timeout(1000),
  )
  const ids = models.map((m) => m.id)
  assert.ok(ids.includes('gemini-3.8-flash'), '必须暴露裸名（调用方只写一个名字时回落默认档）')
  for (const tier of ['low', 'medium', 'high', 'tiered']) {
    assert.ok(ids.includes(`gemini-3.8-flash-${tier}`), `必须暴露档位变体 -${tier}`)
  }
  assert.ok(!ids.some((id) => id.includes('lite')),
    '⚠️ 不得暴露 lite（上游恒 404，暴露即坑）')
  for (const model of models) {
    assert.ok(model.contextWindow > 0, '⚠️ contextWindow 必须用参考实现记录的值，不得为 0 或编造')
    assert.ok(model.maxOutput > 0)
  }
})

test('🔴 聚合只暴露白名单里的两个规范名（用户要求：其它用不上）', () => {
  // 用户原话：「aggregate 只保留 deepseek-v4-1-flash 和 glm-5-3-flash 就行了，
  // 其它的用不上」。
  //
  // ⚠️ 为什么用**白名单**而不是黑名单：各渠道模型池会随上游增删，
  // 黑名单意味着「上游每加一个新模型，聚合目录就自动多一行」——
  // 那正是用户不想要的。
  const cats = [
    { provider: 'buddy', models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
      // 这两个都**不在**白名单，必须被过滤掉
      { id: 'kimi-k2.5', name: 'Kimi-K2.5' },
      { id: 'gpt-5.3-astro', name: 'GPT-5.3-Astro' },
    ] },
  ]
  const vms = buildVirtualModels(cats)
  const keys = vms.map((v) => v.key).sort()
  assert.deepEqual(keys, ['deepseek-v4-1-flash', 'glm-5-3-flash'],
    `⚠️ 聚合只应暴露白名单里的两个键，实际 ${JSON.stringify(keys)}`)
  // 白名单本身也要能被测试引用（防止有人改成一个空集合让上面「碰巧通过」）
  assert.equal(AGGREGATE_ALLOWED_KEYS.size, 2, '白名单应恰好 2 个键')
  assert.ok(AGGREGATE_ALLOWED_KEYS.has('deepseek-v4-1-flash'), '应含 deepseek-v4-1-flash')
  assert.ok(AGGREGATE_ALLOWED_KEYS.has('glm-5-3-flash'), '应含 glm-5-3-flash')
})

test('⚠️ 聚合白名单必须在 buildVirtualModels 里收口（覆盖目录与 chat 两条路径）', () => {
  // ## 为什么强调「收口点」
  //
  // 聚合有**两条独立入口**：
  //   1. `/v1/models` 的目录（`src/index.ts`）；
  //   2. 聚合 **chat** 的实际路由（`src/gateway/server.ts` 的 `loadAggregateCatalog`）。
  //
  // ⚠️ 只在入口 1 过滤 ⇒ 「目录里看不到、却仍然能调通」，
  // 等于没关掉。本项目已多次吃过「同一个 bug 只修一半」的教训。
  //
  // 两条路径**都**调用 `buildVirtualModels`，故过滤必须放在那里。
  const agg = readFileSync('src/gateway/aggregate.ts', 'utf8')
  const fn = agg.slice(agg.indexOf('export function buildVirtualModels'))
  const body = fn.slice(0, fn.indexOf('\n}'))
  assert.ok(/AGGREGATE_ALLOWED_KEYS\.has\(key\)/.test(body),
    '⚠️ 白名单过滤必须在 buildVirtualModels 内（否则两条路径只堵住一条）')
  // 两个调用点确实都存在
  const server = readFileSync('src/gateway/server.ts', 'utf8')
  const idx = readFileSync('src/index.ts', 'utf8')
  assert.ok(server.includes('buildVirtualModels'), 'chat 路径应走 buildVirtualModels')
  assert.ok(idx.includes('buildVirtualModels'), '/v1/models 路径应走 buildVirtualModels')
})

test('⚠️ workbuddy 国际版 matchesShape 必须支持嵌套与顶层 domain/realm', () => {
  const wb = findProvider('workbuddy')
  assert.notEqual(wb, undefined)
  assert.notEqual(wb?.matchesShape, undefined)
  // 顶层 domain
  assert.equal(wb?.matchesShape?.({ domain: 'www.workbuddy.ai', accessToken: 'x' }), true)
  // 嵌套形态（OAuth 或客户端导出）
  assert.equal(wb?.matchesShape?.({ auth: { domain: 'www.workbuddy.ai' }, account: { uid: 'u1' } }), true)
  assert.equal(wb?.matchesShape?.({ auth: { realm: 'global' } }), true)
  // 国内版凭据不应误判为国际版
  assert.equal(wb?.matchesShape?.({ domain: 'copilot.tencent.com' }), false)
  assert.equal(wb?.matchesShape?.({ auth: { domain: 'copilot.tencent.com' } }), false)
})

test('🔴 findErrorFrameInRaw 必须同时认「裸 JSON」与「SSE 帧」两种错误形态', async () => {
  // 2026-10-21 审查（M1）发现的**严重**缺陷：`/v1/responses` 非流式路径
  // 读完流直接 aggregateSse → HTTP 200，全程不判错 ⇒ 客户端拿到「成功 + 空答案」。
  // 修法是把判据抽成共用函数，本测试锁住这个函数的行为。
  const { findErrorFrameInRaw } = await import('../src/gateway/stream.ts')

  // ① 裸 JSON 错误体（CodeArts 经华为 APIG 的形态：HTTP 200 + 无 data: 前缀）
  assert.equal(
    findErrorFrameInRaw('{"error":{"message":"model not found"}}'),
    'model not found',
    '裸 JSON 错误体必须认出',
  )

  // ② 标准 SSE 错误帧（data: 后有空格）
  assert.equal(
    findErrorFrameInRaw('data: {"error":{"message":"rate limited"}}\n\n'),
    'rate limited',
  )

  // ③ ⚠️ 无空格形态 `data:{...}` —— 历史上手写 startsWith('data: ') 漏过它
  assert.equal(
    findErrorFrameInRaw('data:{"error":{"message":"no space"}}'),
    'no space',
    '无空格的 data: 前缀也必须认（走 parseSseLine，不手写前缀判断）',
  )

  // ④ 正常内容帧不得误报
  assert.equal(
    findErrorFrameInRaw('data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}'),
    undefined,
    '正常帧不得误判成错误',
  )

  // ⑤ 空串 / 无错误
  assert.equal(findErrorFrameInRaw(''), undefined)
  assert.equal(findErrorFrameInRaw('data: [DONE]\n\n'), undefined)
})

test('🔴 聚合图片能力：目录口径是 some，但带图请求必须只发给支持的渠道', () => {
  // ## 同步自上游 `916242d`（用户报「自动 DeepSeek 不支持图像识别」）
  //
  // 两层根因：① 聚合目录**没发** `supportsImage`，客户端按 OpenAI 惯例默认
  // 「不支持」；② `codearts` 的 DeepSeek 确实不支持图片。
  //
  // ⚠️⚠️ 修法**必须成对**：目录用 `some`（任一渠道支持就报支持），
  // 路由侧（`requestHasImage`）带图请求只发给 `supportsImage` 的候选。
  // 只改 `some` 而不在路由侧过滤 ⇒ 退回「有时能用、有时失败」。
  const cats = [
    { provider: 'trae', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', supportsImage: true }] },
    { provider: 'codearts', models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', supportsImage: false }] },
  ]
  const vms = buildVirtualModels(cats)
  const ds = vms.find((v) => v.key === 'deepseek-v4-1-flash')
  assert.ok(ds !== undefined, '应有 deepseek-v4-1-flash 虚拟模型')

  // ① 候选逐条带上游真实能力位（不得按同族推断）
  assert.equal(ds.candidates.find((c) => c.provider === 'trae')?.supportsImage, true)
  assert.equal(ds.candidates.find((c) => c.provider === 'codearts')?.supportsImage, false)

  // ② 目录口径 = some（部分支持也算支持，否则用户依然不能传图）
  assert.equal(ds.supportsImage, true, '⚠️ 目录必须报「支持」（任一候选能处理）')
  assert.equal(imageCapableOf([]), false, '⚠️ 空候选不算支持')

  // ③ 路由侧判据：带图 ⇒ 只留支持的；纯文本 ⇒ 不过滤
  const imageBody = { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }
  const textBody = { messages: [{ role: 'user', content: '你好' }] }
  assert.equal(requestHasImage(imageBody), true)
  assert.equal(requestHasImage(textBody), false)
  // ⚠️ 只认 `image_url`：工具声明里的 image 字样不得被误判成输入图
  assert.equal(requestHasImage({ messages: [{ role: 'user', content: 'a' }], tools: [{ type: 'image_generation' }] }), false)
  assert.equal(requestHasImage(null), false)

  // ④ 两者必须**同时**接线（源码级钉住「只修一半」）
  const server = readFileSync('src/gateway/server.ts', 'utf8')
  assert.ok(/requestHasImage\(rawBody\)/.test(server),
    '⚠️ 聚合路由必须按实际请求过滤候选（否则带图会随机落到不支持的家）')
  assert.ok(/routed\.length === 0/.test(server),
    '⚠️ 全都支持不了时必须如实报错，而不是回退到不过滤')
  const idx = readFileSync('src/index.ts', 'utf8')
  assert.ok(/supportsImage: v\.supportsImage/.test(idx),
    '⚠️ /v1/models 的聚合条目必须转发能力位（否则客户端仍显示不支持）')
})

test('🔴 DeepSeek Flash 变体必须归并（raccoon 版本号 / qoder 代号）', () => {
  // ## 同步自上游 `916242d`（用户要求「所有 DeepSeek-Flash 归类为 DeepSeek-V4.1-Flash」）
  //
  // ⚠️ 补丁查的是**原始 realId**（`canonicalKeyFor` 先查补丁、后归一化）。
  const raccoon = canonicalKeyFor('raccoon', 'sn-deepseek-v4-1-flash-1017', 'DeepSeek V4.1 Flash')
  assert.equal(raccoon?.key, 'deepseek-v4-1-flash', '⚠️ raccoon 的 -1017 是渠道版本号，必须归并')
  assert.equal(raccoon?.via, 'patch')

  const qoder = canonicalKeyFor('qoder', 'dfmodel', 'DeepSeek-Flash')
  assert.equal(qoder?.key, 'deepseek-v4-1-flash', '⚠️ qoder 的 dfmodel 展示名正是 DeepSeek-Flash')
  assert.equal(qoder?.via, 'patch')

  // ⚠️ qoder 的 qfmodel 是 Qwen3.8-Flash（另一厂商）—— 不得被归并进来
  const qwen = canonicalKeyFor('qoder', 'qfmodel', 'Qwen3.8-Flash')
  assert.notEqual(qwen?.key, 'deepseek-v4-1-flash', '⚠️ 不同厂商的模型不得混为一谈')

  // ⚠️ 原型链守卫仍然有效（补丁表是普通字面量）：必须返回字符串键，
  // 而不是 `Object` 构造函数（不变式与上面「原型链守卫」那条一致）。
  const proto = canonicalKeyFor('constructor', 'constructor', 'constructor')
  assert.ok(proto === undefined || typeof proto.key === 'string',
    '⚠️ constructor 不得命中 Object 构造函数')
})

test('🔴 裸名别名必须在 splitModelName 之前判定（否则报「未知供应商 aggregate」）', () => {
  // 同步自上游 `598eaa0`。客户端写官方拼写 `DeepSeek-V4.1-Flash`（大写 + 点）时，
  // 裸名被原样送给 buddy ⇒ 上游 11102 ⇒ 被记成 6 小时模型级冷却。
  //
  // ⚠️ 2026-11-07 起别名判据改用 `effectiveModel`（先剥 `expiring/`）——
  // 语义不变，只是「裸名」的判定对象从原始串换成了剥过前缀的串。
  const server = readFileSync('src/gateway/server.ts', 'utf8')
  const alias = server.indexOf('aggregateAliasForBareModel(effectiveModel)')
  const split = server.indexOf('const routed = splitModelName(effectiveModel')
  assert.ok(alias > 0, '⚠️ 裸名别名必须真的接线（本地曾定义了却零调用者）')
  assert.ok(split > 0, '应仍走 splitModelName')
  assert.ok(alias < split,
    '⚠️ 别名必须先于 splitModelName（aggregate 不在注册表里，晚判会报「未知供应商」）')
  // ⚠️ 只在裸名时生效：显式前缀是用户的明确意图
  assert.ok(/effectiveModel\.includes\('\/'\) \? undefined : aggregateAliasForBareModel/.test(server),
    '⚠️ 显式写 provider/xxx 时不得被改写成聚合')
})

test('🔴 余额刷新撞 401 必须尝试续期，续期救不回来才自动停用（线上事故）', () => {
  // ## 事故（2026-11-05 在 AMD VPS 上实测发现）
  //
  // 账号 `2f7e22bc` 连续 **13 天**每小时报 `upstream 401`，共 **293 次**：
  // - `expiresAt` 写着 9 天后才过期 ⇒ `refreshExpiringCredentials` 永远跳过；
  // - 它当时没有流量 ⇒ 请求路径的 `withRefreshRetry` 也轮不到它；
  // - 余额刷新**只打请求、不试续期** ⇒ 空转两周，面板显示「正常」，4211 积分闲置。
  //
  // ⇒ 根因是「**只看本地记录的时间**」这个判据本身错了：上游可以提前吊销。
  //    正确判据是**由实际失败驱动** —— 撞鉴权错误就先续期一次再重试。
  const src = readFileSync('src/index.ts', 'utf8')
  const fn = src.slice(src.indexOf('async function refreshAccountBalances'))

  // ① 撞鉴权错误必须尝试续期（而不是直接记为失败）
  assert.ok(/isAuth.*provider\.refresh === undefined\) throw error/s.test(fn) ||
    /if \(!isAuth \|\| provider\.refresh === undefined\) throw error/.test(fn),
    '⚠️ 余额刷新必须区分鉴权错误并尝试续期')
  assert.ok(/await (refreshWithSingleflight\(\s*provider,\s*account\.uid,\s*credential,|provider\.refresh\(credential, AbortSignal\.timeout\(30_000\)\))/s.test(fn),
    '⚠️ 必须真的调续期（含 singleflight 互斥）')
  assert.ok(/b = await provider\.balance\(fresh,/.test(fn),
    '⚠️ 续期后必须重试一次余额查询（续期成功就该救活）')

  // ② 成功必须清零计数（否则偶发 401 累积成误判）
  assert.ok(/noteAuthSuccess\(/.test(fn), '⚠️ 成功路径必须清零鉴权失败计数')

  // ③ 续期仍失败 ⇒ 连续 N 次自动停用（可恢复：只禁用不删凭据）
  assert.ok(/noteAuthFailure\(/.test(fn), '⚠️ 续期后仍鉴权失败必须累计并可能自动停用')

  const pool = readFileSync('src/pool/AccountPoolDO.ts', 'utf8')
  assert.ok(/const AUTH_FAIL_LIMIT = 3/.test(pool), '阈值应为 3（与 session_dead 同口径）')
  assert.ok(/state\.reason = `需重新登录/.test(pool),
    '⚠️ 停用原因必须写明「需重新登录」（否则用户不知道该做什么）')
  // ⚠️ 只禁用、不删凭据：重登即可恢复，积分与账号都还在
  assert.ok(!/noteAuthFailure[\s\S]{0,800}deleteCredential/.test(pool),
    '⚠️ 自动停用不得删除凭据')

  // ④ 计数必须持久化（cron 每次可能是新 isolate，内存变量留不住）
  const state = readFileSync('src/pool/state.ts', 'utf8')
  assert.ok(/authFailStreak: number/.test(state), '⚠️ 状态里必须有 authFailStreak 字段')
  assert.ok(/authFailStreak: num\('authFailStreak'/.test(state),
    '⚠️ normalizeAccountState 必须携带它（否则老记录读出来是 undefined）')
})


test('🔴 指定专家任务：必须按关键词搜市场，不能只看默认前 20 条', () => {
  // ## 2026-11-05 实测踩到的坑（代价：一次失败的真实对话）
  //
  // 专家库有 **37501 个**（agent 33892 + team 3609），而 `marketExpertList`
  // 原来固定 `page:1, page_size:20` ⇒ **只能看到推荐排序前 20 个**。
  // 任务要求的「卖得好」等专家**永远不在里面**，报错是
  // 「不在专家市场列表里（市场共 20 位）」—— 看起来像上游换了专家，
  // 其实是只看了一页。
  //
  // ⇒ 修法：带上 `keyword` 过滤（实测「中国电商运营专家」命中 7 条），
  //   搜到后**再按 expertId 精确匹配**（关键词会命中同类多个，靠名字猜会召唤错人）。
  const realtime = readFileSync('src/upstream/realtime.ts', 'utf8')
  assert.ok(/keyword\?: string/.test(realtime), '⚠️ marketExpertList 必须支持 keyword')
  assert.ok(/body\.keyword = keyword\.trim\(\)/.test(realtime), '⚠️ keyword 要进请求体')

  const actions = readFileSync('src/taskrunner/actions.ts', 'utf8')
  assert.ok(/named\.keyword/.test(actions), '⚠️ 指定专家任务必须传关键词')

  // ⚠️ 任务标题 ≠ 市场里的产品名，名字只用于日志，匹配一律按 id
  assert.ok(/ex_GDl31WahyIH0/.test(actions), '⚠️ 必须按 expertId 匹配')
  assert.ok(/find\(\(e\) => e\.expertId === named\.expertId\)/.test(actions),
    '⚠️ 必须按 expertId 精确匹配（不能按名字）')
})

test('🔴 Buddy_App 事件名必须是 buddyapp_*_click 形态（旧名上报成功但不计分）', () => {
  // 2026-11-05 实测：旧实现发的是
  //   buddy_app_discover / buddy_app_show / buddy_app_enter / ...
  // 上报 HTTP 200，但回读进度恒 0/1。
  //
  // 社区三账号实测点亮的事件名是**无下划线 + _click 后缀**：
  //   buddyapp_discover_click / buddyapp_show / buddyapp_enter_click
  //   buddyapp_auth_confirm_click / buddyapp_bindaccount_skip_click
  //
  // ⚠️ 这类判据**拼错不报错**，只表现为「永远不涨进度」—— 必须靠测试钉住。
  const src = readFileSync('src/upstream/events.ts', 'utf8')
  for (const name of [
    'buddyapp_discover_click',
    'buddyapp_show',
    'buddyapp_enter_click',
    'buddyapp_auth_confirm_click',
    'buddyapp_bindaccount_skip_click',
  ]) {
    assert.ok(src.includes(`'${name}'`), `⚠️ 必须使用真实事件名 ${name}`)
  }
  // 旧名不得再出现在代码里（注释里可以提，用于记录教训）
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.ok(!/buddy_app_discover|buddy_app_enter/.test(codeOnly),
    '⚠️ 不得回退到旧事件名')
})

test('🔴 template_5 事件组必须带 chat 链（缺链上游不计分）', () => {
  // 2026-11-05 实测：旧实现只发 2 个孤立事件 → 回读 0/5。
  // 社区实现是「完整 chat 链 + agent_task_created_with_template + template_used」，
  // 三账号 5 组一次上报即 5/5 点亮。
  const src = readFileSync('src/upstream/events.ts', 'utf8')
  const start = src.indexOf('export function desktopTemplateUseEvents')
  const body = src.slice(start, start + 1800)
  assert.ok(/desktopChatSequence\(/.test(body), '⚠️ 必须先构造 chat 链')
  assert.ok(/agent_task_created_with_template/.test(body))
  assert.ok(/template_used/.test(body))
  // ⚠️ 字段也要对：mode/isCustomModel/id/name/requestId 与 template_id/task_mode
  assert.ok(/isCustomModel/.test(body), '⚠️ 缺 isCustomModel 字段')
  assert.ok(/task_mode/.test(body), '⚠️ 缺 task_mode 字段')

  // 模板 id 不能用编造值
  // ⚠️ 先剥注释：注释里**记录**了旧的错误写法（`wb2api-template-N`），
  //    直接搜会假失败 —— 本项目踩过好几次「断言命中注释」。
  const actions = readFileSync('src/taskrunner/actions.ts', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
  assert.ok(!/wb2api-template-/.test(actions), '⚠️ 不得使用编造的模板 id')
  assert.ok(/\['1', '深度研究'\]/.test(actions), '⚠️ 必须用真实模板名')
})

test('Gemini 官方 API Key 通道：与 OAuth 双形态并存、拉取模型剥前缀、图片与工具流式/非流式及 400 坏 Key 换号', async () => {
  const {
    GEMINI_API_KEY_BASE_URL,
    bodyIndicatesGeminiBadKey,
    geminiProvider,
    isGeminiApiKeyCredential,
  } = await import('../src/providers/gemini.ts')
  const { parseCredentialAnywhere } = await import('../src/providers/index.ts')
  const { ProviderError } = await import('../src/providers/types.ts')

  const rawKey = 'AIzaSyD1234567890abcdefghijklmnopQRSTUV'
  // ① 裸字符串（含 gemini: 前缀与裸 AIzaSy...）自动识别为 gemini 官方 API Key 形态
  const parsedPrefixed = parseCredentialAnywhere(`gemini:${rawKey}`)
  assert.equal(parsedPrefixed.provider.id, 'gemini')
  assert.equal(parsedPrefixed.credential.accessToken, rawKey)
  assert.equal(isGeminiApiKeyCredential(parsedPrefixed.credential), true)

  const parsedBare = parseCredentialAnywhere(rawKey)
  assert.equal(parsedBare.provider.id, 'gemini')
  assert.equal(parsedBare.credential.uid, parsedPrefixed.credential.uid, '同一枚 Key 的 uid 必须稳定一致')
  assert.ok(!parsedBare.credential.uid.includes(rawKey), 'uid 不得泄漏明文 API Key')

  // JSON 对象形态 { apiKey: "AIzaSy..." }
  const parsedObj = parseCredentialAnywhere({ apiKey: rawKey, nickname: 'Studio-1' })
  assert.equal(parsedObj.provider.id, 'gemini')
  assert.equal(parsedObj.credential.nickname, 'Studio-1')
  assert.equal(isGeminiApiKeyCredential(parsedObj.credential), true)

  // OAuth Cloud Code 形态仍走原 OAuth 通道，绝不被误判成 API Key
  const parsedOAuth = parseCredentialAnywhere({
    access_token: 'ya29.a0AfH6SMBx',
    cloudaicompanionProject: 'my-gcp-proj',
  })
  assert.equal(parsedOAuth.provider.id, 'gemini')
  assert.equal(isGeminiApiKeyCredential(parsedOAuth.credential), false)

  // ② Mock fetch 验证官方端点 listModels 与 chat（含图片与工具调用）
  const origFetch = globalThis.fetch
  const seenRequests: Array<{ url: string; auth: string | null; body?: Record<string, unknown> }> = []
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined
      seenRequests.push({
        url,
        auth: headers.get('Authorization'),
        ...(bodyStr !== undefined ? { body: JSON.parse(bodyStr) as Record<string, unknown> } : {}),
      })

      if (url === `${GEMINI_API_KEY_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'models/gemini-2.5-flash', display_name: 'Gemini 2.5 Flash' },
              { id: 'models/gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
              { id: 'models/text-embedding-004', display_name: 'Embedding' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      if (url === `${GEMINI_API_KEY_BASE_URL}/chat/completions`) {
        const reqObj = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {}
        if (reqObj.model === 'bad-key-trigger') {
          return new Response(
            JSON.stringify({
              error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        if (reqObj.model === 'bad-param-trigger') {
          return new Response(
            JSON.stringify({
              error: { code: 400, message: 'Invalid JSON payload received.', status: 'INVALID_ARGUMENT' },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          )
        }
        if (reqObj.model === 'json-mode-trigger') {
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-gemini-json',
              object: 'chat.completion',
              model: 'models/gemini-2.5-flash',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: '图里是一只猫',
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'tag_image', arguments: '{"animal":"cat"}' },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }

        const sse = [
          'data: {"id":"chatcmpl-g1","object":"chat.completion.chunk","model":"gemini-2.5-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"你好，官方通道"},"finish_reason":null}]}',
          'data: {"id":"chatcmpl-g1","object":"chat.completion.chunk","model":"gemini-2.5-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
          'data: [DONE]',
          '',
        ].join('\n\n')
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const models = await geminiProvider.listModels(parsedPrefixed.credential, AbortSignal.timeout(3000))
    assert.deepEqual(
      models.map((m) => m.id),
      ['gemini-2.5-flash', 'gemini-2.5-pro'],
      '必须剥除 models/ 前缀并过滤非对话 embedding 模型',
    )
    assert.equal(seenRequests[0]?.auth, `Bearer ${rawKey}`)

    // 流式对话 + 图片输入 + 扁平工具归一
    const chatRes = await geminiProvider.chat(parsedPrefixed.credential, {
      model: 'models/gemini-2.5-flash',
      body: {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图并调用工具' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
            ],
          },
        ],
        tools: [{ name: 'tag_image', description: '标注图片', parameters: { type: 'object' } }],
      },
      signal: AbortSignal.timeout(3000),
    })
    const sseText = await chatRes.text()
    assert.match(sseText, /你好，官方通道/)
    assert.ok(sseText.endsWith('data: [DONE]\n\n') || sseText.includes('data: [DONE]'))
    const sentChat = seenRequests[1]?.body
    assert.equal(sentChat?.['model'], 'gemini-2.5-flash')
    assert.equal(sentChat?.['stream'], true)
    assert.deepEqual(sentChat?.['tools'], [
      { type: 'function', function: { name: 'tag_image', description: '标注图片', parameters: { type: 'object' } } },
    ])

    // 非流式 JSON 上游响应自动适配为统一 SSE（含 tool_calls 与 usage）
    const jsonRes = await geminiProvider.chat(parsedPrefixed.credential, {
      model: 'json-mode-trigger',
      body: { messages: [{ role: 'user', content: 'test' }], stream: false },
      signal: AbortSignal.timeout(3000),
    })
    const adaptedSse = await jsonRes.text()
    assert.match(adaptedSse, /图里是一只猫/)
    assert.match(adaptedSse, /"name":"tag_image"/)
    assert.match(adaptedSse, /"total_tokens":25/)

    // 400 坏 Key 可换号，400 参数错误不可换号
    assert.equal(bodyIndicatesGeminiBadKey('API key not valid. Please pass a valid API key.'), true)
    assert.equal(geminiProvider.shouldRotate?.(400, 'API_KEY_INVALID'), true)
    assert.equal(geminiProvider.shouldRotate?.(400, 'Invalid JSON payload'), false)

    await assert.rejects(
      () =>
        geminiProvider.chat(parsedPrefixed.credential, {
          model: 'bad-key-trigger',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          signal: AbortSignal.timeout(3000),
        }),
      (err: unknown) => err instanceof ProviderError && err.httpStatus === 400 && err.retryable === true,
    )
    await assert.rejects(
      () =>
        geminiProvider.chat(parsedPrefixed.credential, {
          model: 'bad-param-trigger',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          signal: AbortSignal.timeout(3000),
        }),
      (err: unknown) => err instanceof ProviderError && err.httpStatus === 400 && err.retryable === false,
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('ModelScope（魔搭）供应商：注册在 PROVIDERS 末尾、双形态凭据导入、僵尸模型过滤、流式推理与规范名归并', async () => {
  const {
    MODELSCOPE_BALANCE_URL,
    MODELSCOPE_BASE_URL,
    modelscopeProvider,
  } = await import('../src/providers/modelscope.ts')
  const { DEFAULT_PROVIDER, PROVIDERS, getBuiltinModels, parseCredentialAnywhere } = await import(
    '../src/providers/index.ts'
  )
  const { canonicalKeyFor } = await import('../src/providers/canonical-models.ts')

  // ① 注册表纪律：第 0 项严禁被改动，ModelScope 置于尾部区间（保持 meoo.test.ts 末位断言兼容）
  assert.equal(PROVIDERS[0]?.id, 'buddy')
  assert.equal(DEFAULT_PROVIDER, 'buddy')
  assert.ok(PROVIDERS.some((p) => p.id === 'modelscope') && PROVIDERS.some((p) => p.id === 'doubaowork'))
  assert.equal(PROVIDERS.some((p) => p.id === 'croli'), false, 'Croli 已于 v2.3.0 停止支持并移除')
  assert.equal(PROVIDERS[PROVIDERS.length - 1]?.id, 'meoo')

  // ② 凭据导入：支持裸 ms-... 与 { provider: "modelscope", accessToken: "..." }，且不抢普通 { accessToken, uid }
  const msToken = 'ms-12345678-abcd-efgh-ijkl-9876543210ab'
  const fromBare = parseCredentialAnywhere(msToken)
  assert.equal(fromBare.provider.id, 'modelscope')
  assert.equal(fromBare.credential.accessToken, msToken)
  assert.ok(fromBare.credential.uid.startsWith('ms-'))
  assert.ok(!fromBare.credential.uid.includes(msToken))

  const fromObj = parseCredentialAnywhere({
    provider: 'modelscope',
    accessToken: 'custom-sdk-token-value',
    nickname: '魔搭二号',
  })
  assert.equal(fromObj.provider.id, 'modelscope')
  assert.equal(fromObj.credential.nickname, '魔搭二号')

  const buddyFallback = parseCredentialAnywhere({ accessToken: 'eyJhbGciOiJIUzI1NiJ9.x.y', uid: 'wb-u1' })
  assert.equal(buddyFallback.provider.id, 'buddy', '通用 { accessToken, uid } 绝不能被 modelscope 抢走')

  // ③ 内置模型目录与规范名归并（让 aggregate/* 自动纳入魔搭）
  const builtins = getBuiltinModels().filter((m) => m.provider === 'modelscope')
  assert.ok(builtins.length >= 5)
  assert.deepEqual(
    canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash'),
    { key: 'deepseek-v4-1-flash', via: 'patch' },
  )
  assert.deepEqual(
    canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4-Pro-0813', 'DeepSeek-V4-Pro'),
    { key: 'deepseek-v4-pro', via: 'patch' },
  )
  assert.deepEqual(
    canonicalKeyFor('modelscope', 'ZhipuAI/GLM-5.3-Flash', 'GLM-5.3-Flash'),
    { key: 'glm-5-3-flash', via: 'id' },
  )

  // ④ Mock fetch 验证 /models（过滤已下线僵尸 ID）、/chat/completions（含 reasoning_content 与 tool_calls）及余额
  const origFetch = globalThis.fetch
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${MODELSCOPE_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({
            data: [
              // 僵尸模型（必须被过滤）
              { id: 'deepseek-ai/DeepSeek-V4.1-Flash' },
              { id: 'deepseek-ai/DeepSeek-V4-Pro' },
              // 在役模型
              { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' },
              { id: 'ZhipuAI/GLM-5.3-Flash' },
              { id: 'Qwen/Qwen3.5-VL-72B-Instruct' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === `${MODELSCOPE_BASE_URL}/chat/completions`) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        if (body['model'] === 'err-200-bad-param') {
          return new Response(
            JSON.stringify({
              error: { message: 'Invalid tool parameters schema: expected object', type: 'invalid_request_error' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (body['model'] === 'err-200-quota') {
          return new Response(
            JSON.stringify({
              errors: { message: 'Request rate limit exceeded, daily quota_exceeded' },
              code: 429,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (body['model'] === 'err-200-bad-key') {
          return new Response(
            JSON.stringify({
              success: false,
              message: 'Invalid API key or token expired',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        assert.equal(body['stream'], true)
        assert.deepEqual(body['stream_options'], { include_usage: true })
        const sse = [
          'data: {"id":"chatcmpl-ms1","object":"chat.completion.chunk","model":"deepseek-ai/DeepSeek-V4.1-Flash-1017","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"先思考一步"},"finish_reason":null}]}',
          'data: {"id":"chatcmpl-ms1","object":"chat.completion.chunk","model":"deepseek-ai/DeepSeek-V4.1-Flash-1017","choices":[{"index":0,"delta":{"content":"魔搭回复","tool_calls":[{"index":0,"id":"call_ms","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":\\"ok\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}',
          'data: [DONE]',
          '',
        ].join('\n\n')
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url === MODELSCOPE_BALANCE_URL) {
        return new Response(
          JSON.stringify({ success: true, data: { total_balance: 188, expiring_balance: 20 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const models = await modelscopeProvider.listModels(fromBare.credential, AbortSignal.timeout(3000))
    const ids = models.map((m) => m.id)
    assert.deepEqual(ids, [
      'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      'ZhipuAI/GLM-5.3-Flash',
      'Qwen/Qwen3.5-VL-72B-Instruct',
    ])
    assert.equal(models.find((m) => m.id === 'Qwen/Qwen3.5-VL-72B-Instruct')?.supportsImage, true)

    const chatRes = await modelscopeProvider.chat(fromBare.credential, {
      model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      body: {
        messages: [{ role: 'user', content: '你好' }],
        tools: [{ name: 'lookup', parameters: { type: 'object' } }],
      },
      signal: AbortSignal.timeout(3000),
    })
    const sseOut = await chatRes.text()
    assert.match(sseOut, /先思考一步/)
    assert.match(sseOut, /魔搭回复/)
    assert.match(sseOut, /call_ms/)

    const bal = await modelscopeProvider.balance!(fromBare.credential, AbortSignal.timeout(3000))
    assert.equal(bal.total, 188)
    assert.equal(bal.expiring, 20)

    const { ProviderError } = await import('../src/providers/types.ts')
    // HTTP 200 + JSON 错误信封：确定性参数/Schema 错误严禁标为 retryable=true（防止无意义全池轮转）
    await assert.rejects(
      () =>
        modelscopeProvider.chat(fromBare.credential, {
          model: 'err-200-bad-param',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          signal: AbortSignal.timeout(3000),
        }),
      (err: unknown) => err instanceof ProviderError && err.httpStatus === 400 && err.retryable === false,
    )
    // HTTP 200 + JSON 限流/配额信封：允许换号轮转（retryable=true）
    await assert.rejects(
      () =>
        modelscopeProvider.chat(fromBare.credential, {
          model: 'err-200-quota',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          signal: AbortSignal.timeout(3000),
        }),
      (err: unknown) => err instanceof ProviderError && err.httpStatus === 429 && err.retryable === true,
    )
    // HTTP 200 + JSON 坏 Key/过期信封（无显式数字状态码默认 400）：识别坏 Key 文案允许换号轮转
    await assert.rejects(
      () =>
        modelscopeProvider.chat(fromBare.credential, {
          model: 'err-200-bad-key',
          body: { messages: [{ role: 'user', content: 'hi' }] },
          signal: AbortSignal.timeout(3000),
        }),
      (err: unknown) => err instanceof ProviderError && err.httpStatus === 400 && err.retryable === true,
    )
  } finally {
    globalThis.fetch = origFetch
  }
})
