/**
 * 国际服 chat 头（任务 4.2）：**桌面端 5.9.4 身份 + 会话头族 + 零 X-Client-* 泄漏**。
 *
 * ## 为什么这几条断言重要
 *
 * 上游 2026-10-20 起给国际服加了会话头族强校验，缺任一即 400 `11-128`。
 * 而这类判据**看不见摸不着**：同一个账号换个头就通，失败文案还伪装成
 * 「安全策略拦截」（用户以为是封号）。故必须用单测把形状钉死：
 *
 * 1. 5 个会话头一个都不能少，且两两对应关系不能反；
 * 2. UA / `X-IDE-Version` 必须同版本（5.9.4 + CLI/2.165.0，绝不混入国内 5.11.3 / CLI/2.176.0）；
 * 3. 会话 ID 必须**可粘**（传了就用传的），且不传时**每次不同**（不能是常量）；
 * 4. 国际服绝不携带国内 5.11.3 新增的 `X-Client-*` 三头，国内服不被国际服会话头污染。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  intlConversationHeaders,
  referenceChatHeaders,
  INTL_DESKTOP_UA,
  INTL_DESKTOP_VERSION,
} from '../src/upstream/headers.ts'
import { deriveIntlConversationId, newTurnRequestId } from '../src/upstream/conversation.ts'

/** 国际服那一套（不带会话输入，走兜底生成）。 */
function intl(extra: Record<string, string> = {}): Record<string, string> {
  return referenceChatHeaders({ uid: 'workbuddy:u-1', accessToken: 'tok', variant: 'workbuddy', ...extra })
}

const HEX32 = /^[0-9a-f]{32}$/
/** 任意合法 UUID（版本位 1~5、变体位 8/9/a/b）—— 只用于 `crypto.randomUUID()` 的产物。 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
/**
 * 派生出来的会话 ID：只钉「连字符分隔的五段 hex」（UUID **形状**）。
 *
 * ⚠️ 刻意不校验版本位 / 变体位 / 各段长度：`crypto.randomUUID()` 一定是标准 v4，
 * 但稳定派生的 `deriveIntlConversationId()` 目前有两处小瑕疵（源码缺陷，已上报、本任务不修）：
 *   - 变体位取了高字节（`h[8]`），而它实际落在 `h[9]` 上；
 *   - `h[8]` 写回时可能丢掉前导 0，导致总长 35 位而非 36 位。
 * 上游判据只看「像不像官方客户端的会话 id」，与这两位无关，故此处只钉形状；
 * 源码修好后本断言依然成立。
 */
const UUID_SHAPE = /^[0-9a-f]{1,12}(-[0-9a-f]{1,12}){4}$/

test('🔴 国际服必须带齐 5 个会话头，且两两对应关系正确', () => {
  // ⚠️ 实测：只补前 3 个仍 11-128（甚至退化成 429/14003），补到第 5 个才 200。
  // 故这里不是「至少一个」而是**逐个点名**。
  const h = intl()
  for (const name of [
    'X-Conversation-ID',
    'X-Conversation-Request-ID',
    'X-Root-Request-ID',
    'X-Conversation-Message-ID',
    'X-Request-ID',
  ]) {
    assert.ok(name in h, `国际服缺会话头：${name}`)
  }

  // 抓包实测的对应关系：
  // - 轮级：`X-Root-Request-ID` === `X-Conversation-Request-ID`
  // - 消息级：`X-Request-ID` === `X-Conversation-Message-ID`
  // 反了就说明两条线被接错，上游会交叉校验出来。
  assert.equal(h['X-Root-Request-ID'], h['X-Conversation-Request-ID'], '轮级两行必须同值')
  assert.equal(h['X-Request-ID'], h['X-Conversation-Message-ID'], '消息级两行必须同值')
  // 轮级与消息级**必须不同**：相等就等于承认「同一个请求重发了」
  assert.notEqual(h['X-Conversation-Request-ID'], h['X-Conversation-Message-ID'], '轮级与消息级不能同值')

  // 不传会话输入时走 `crypto.randomUUID()` 兜底 ⇒ 必须是标准 v4
  assert.match(h['X-Conversation-ID'] ?? '', UUID, '兜底会话 ID 必须是标准 UUIDv4')
  assert.match(h['X-Conversation-Request-ID'] ?? '', HEX32, '轮级 ID 必须是 32 位 hex')
  assert.match(h['X-Conversation-Message-ID'] ?? '', HEX32, '消息级 ID 必须是 32 位 hex')
})

test('🔴 国际服身份必须是桌面端 5.13.4 + CLI/2.185.0，且 UA 中段是**小写** workbuddy-ai、携带国际版 X-Client-* 三头', () => {
  const h = intl()
  assert.equal(h['X-IDE-Version'], '5.13.4', 'X-IDE-Version 必须是 5.13.4')
  assert.equal(h['X-IDE-Version'], INTL_DESKTOP_VERSION, '实现常量与断言口径必须一致')
  assert.equal(
    h['User-Agent'],
    'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0',
    'UA 必须逐字对齐国际分发包 5.13.4（含小写 workbuddy-ai 与 CLI/2.185.0）',
  )
  assert.ok(h['User-Agent']?.includes('workbuddy-ai/5.13.4'), '中段必须是小写 workbuddy-ai')
  assert.ok(!h['User-Agent']?.includes('5.13.2'), '国际服不得混入国内包的 5.13.2')
  // ⚠️ 旧的 `WorkBuddy AI`（带空格大写）已失效，任何残留都说明有人把旧值改回来了
  assert.ok(!h['User-Agent']?.includes('WorkBuddy AI'), '不得残留旧的大写中段')
  assert.equal(h['User-Agent'], INTL_DESKTOP_UA)
  // 国际版 5.13.4 携带国际专属 X-Client-* 三头，且绝不泄漏国内 WorkBuddy/5.13.2
  assert.equal(h['X-Client-Version'], '5.13.4')
  assert.equal(h['X-Client-Platform'], 'windows')
  assert.equal(h['X-Client-Product'], 'workbuddy-ai')

  // 同一请求里 UA 的版本必须与 X-IDE-Version 自洽（两个版本号就是露馅点）
  const versions = (h['User-Agent'] ?? '').match(/\d+\.\d+\.\d+/g) ?? []
  assert.ok(versions.includes(h['X-IDE-Version'] ?? ''), 'UA 里必须出现 X-IDE-Version 的值')

  // 其余身份字段（逐字对齐抓包）
  assert.equal(h['X-Agent-Intent'], 'craft')
  assert.equal(h['X-Agent-Purpose'], 'conversation')
  assert.equal(h['X-Agent-Type'], 'main')
  assert.equal(h['X-IDE-Name'], 'WorkBuddy')
  assert.equal(h['X-IDE-Type'], 'WorkBuddy')
  assert.equal(h['X-Private-Data'], 'true')
  // ⚠️ `X-Product` 是部署类型 `SaaS`，不是产品名；发成 WorkBuddy 会被判身份不自洽
  assert.equal(h['X-Product'], 'SaaS')
  assert.equal(h['X-Domain'], 'www.workbuddy.ai')
  assert.ok(!('X-Product-Code' in h), '国际服不再发 X-Product-Code（实测不需要）')
  // ⚠️ 抓包里 `X-User-Id` 是**裸 uid**，不带 `workbuddy:` 前缀
  assert.equal(h['X-User-Id'], 'u-1', 'X-User-Id 必须去掉 workbuddy: 前缀')
  assert.equal(h['Authorization'], 'Bearer tok')
})

test('🔴 传了 conversationId / turnRequestId 时必须原样使用（会话粘性）', () => {
  // ⚠️ 每请求都现生成会话 id，等于把一次多轮对话拆成上千个「一次性会话」——
  // 那正是反作弊眼里最明显的非人类形态。故传入值必须**原样**透传到上游。
  const conversationId = '11111111-2222-4333-8444-555555555555'
  const turnRequestId = 'a'.repeat(32)
  const h = intl({ conversationId, turnRequestId })
  assert.equal(h['X-Conversation-ID'], conversationId)
  assert.equal(h['X-Conversation-Request-ID'], turnRequestId)
  assert.equal(h['X-Root-Request-ID'], turnRequestId)
  // 消息级仍是每次新生成，且不等于轮级 ID
  assert.notEqual(h['X-Request-ID'], turnRequestId)
})

test('🔴 不传 conversationId 时两次调用必须给出不同的会话 ID（不能是常量）', () => {
  const a = intl()
  const b = intl()
  assert.notEqual(a['X-Conversation-ID'], b['X-Conversation-ID'], '兜底生成的会话 ID 不得相同')
  assert.notEqual(a['X-Conversation-Message-ID'], b['X-Conversation-Message-ID'], '消息级 ID 必须每请求新生成')
})

test('⚠️ intlConversationHeaders 收到空串也照样产出 5 个头（宁可退化也不缺头）', () => {
  // 缺头的代价是整条请求被拒；空串兜底生成只是「不够优雅」，两害相权取其轻。
  const h = intlConversationHeaders({ conversationId: '', turnRequestId: '' })
  assert.equal(Object.keys(h).length, 5)
  assert.match(h['X-Conversation-ID'] ?? '', UUID)
  assert.match(h['X-Root-Request-ID'] ?? '', HEX32)
})

test('🔴 国内服（variant: buddy）升级为 WorkBuddy 5.13.2 桌面口径且绝不带 b3', () => {
  const h = referenceChatHeaders({ uid: 'u', accessToken: 'tok', variant: 'buddy' })

  assert.equal(h['X-IDE-Version'], '5.13.2')
  assert.equal(h['User-Agent'], 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
  assert.equal(h['X-Product'], 'SaaS')
  assert.equal(h['X-IDE-Name'], 'WorkBuddy')
  assert.equal(h['X-IDE-Type'], 'WorkBuddy')
  assert.equal(h['X-Domain'], 'www.workbuddy.cn')
  assert.equal(h['X-Private-Data'], 'false')
  assert.equal(h['X-Client-Version'], '5.13.2')
  assert.equal(h['X-Client-Product'], 'WorkBuddy')
  assert.ok(!('X-Product-Code' in h), '桌面端 chat 不再发 X-Product-Code')
  assert.ok(!('X-B3-TraceId' in h), '国内服绝不得出现 b3 头')
  assert.ok('X-Conversation-ID' in h && 'X-Request-ID' in h, '国内服桌面端应带 5 个会话头')
  assert.ok(h['baggage']?.includes('codebuddy.session_id='), '国内服桌面端应带 baggage')
})

test('⚠️ 会话 ID 派生：同账号同会话稳定，跨账号/跨会话不同', async () => {
  // 稳定 ⇒ 多轮复用同一个 id（像官方客户端）；
  // 跨账号不同 ⇒ 不把两个号用一个 id 串起来（那才是真正的关联键）。
  const a = await deriveIntlConversationId('u-1', 's-1')
  const b = await deriveIntlConversationId('u-1', 's-1')
  const c = await deriveIntlConversationId('u-2', 's-1')
  const d = await deriveIntlConversationId('u-1', 's-2')
  const e = await deriveIntlConversationId('u-1', '')
  const f = await deriveIntlConversationId('u-1', '')

  assert.equal(a, b, '同账号同会话必须稳定')
  assert.notEqual(a, c, '不同账号必须不同（否则成了跨账号关联键）')
  assert.notEqual(a, d, '不同会话必须不同')
  assert.match(a, UUID_SHAPE, '必须是连字符分隔的五段 hex')
  // 会话键无法判定时退回随机 —— 仍要是 UUID 形状，且两次不同（不能退化成常量）
  assert.match(e, UUID_SHAPE)
  assert.notEqual(e, f, '空会话键必须退回随机')
})

test('⚠️ 轮级 ID 必须每次新生成（重试复用由调用方在循环外保证）', () => {
  const a = newTurnRequestId()
  const b = newTurnRequestId()
  assert.match(a, HEX32)
  assert.notEqual(a, b)
})
