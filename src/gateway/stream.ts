/**
 * SSE 流翻译：上游 WorkBuddy 流 → OpenAI 兼容 chunk 流。
 *
 * ## 铁律：必须流式，禁止整包缓冲（AGENTS.md §8.2.2）
 *
 * Free 计划只有 **10ms CPU/次调用**。若把整个响应读进内存再解析
 * （`await response.json()` 或 `await response.text()`），长回答会：
 * 1. 超出 CPU 预算被掐；
 * 2. 客户端看到「卡很久然后一次性吐出」而不是逐字输出。
 *
 * ⇒ 必须**逐块透传**：上游来一帧就转一帧、推一帧。
 *
 * ## 上游帧形状
 *
 * 上游是标准 OpenAI SSE（`data: {...}\n\n`），字段名与 OpenAI 一致：
 * `choices[0].delta.content` / `.reasoning_content` / `.tool_calls`。
 *
 * ⚠️ 但**不能假设它永远规范**：Go 侧记录过多种「非预期形状被静默丢弃」
 * 的缺陷（无 `choices`、错误帧没有 `code`/`error`、响应根本不是 SSE）。
 * 故这里的策略是：**能识别的正常转发，识别不了的必须让客户端看到**
 * （通过 `error` 帧），绝不静默吞掉。
 */

import { validCachedTokens, validTokenCount } from '../store/usage.js'
import { chatFramesFromText, detectErrorFrame } from './sse-core.js'
export { detectErrorFrame, parseSseLine, type FrameKind, type ParsedFrame } from './sse-core.js'

/**
 * 把上游的一帧转成给客户端的输出。
 *
 * @returns 要写给客户端的内容（含 `data:` 前缀与结尾空行），或空串表示不写
 */
export function translateFrame(rawData: string): string {
  // ⚠️ 单帧版本（无状态）：每帧都判断 + 净化。
  //
  // ## 🔴 为什么生产路径**不用**这个函数（实测的性能铁律）
  //
  // 8000 帧 / 10ms 配额 ⇒ **每帧只有 1.25 微秒**。而实测每帧的代价：
  //
  // | 做法 | 8000 帧的 CPU |
  // |---|---|
  // | JSON 往返 | 26.7ms |
  // | 单次正则判断（`needsNormalize`） | 7.4ms |
  // | 单次 `String.includes` | 7.4ms |
  // | 正则替换 | 35.7ms |
  //
  // ⇒ **任何「每帧扫描整帧字符串」的做法都超预算**，长回答必被切断
  //（用户报「思考 78 秒又断了」）。
  //
  // 根因是量级：一条 20 分钟的生成会有 **2 万帧**，逐帧开销乘上去必然爆。
  //
  // ✅ **生产路径用 {@link createFrameTranslator}**：首帧判断**一次**，
  // 之后全程沿用同一决定（不再逐帧扫描），实测同场景降到 **5.2ms**。
  //
  // ⚠️ 本函数保留给**单帧场景**（测试、非流式聚合），语义与有状态版一致。
  return createFrameTranslator().translate(rawData)
}

/**
 * 创建一个**有状态**的帧转换器（生产路径用它）。
 *
 * ## 🔴 为什么要「首帧决定一次」（实测的性能铁律）
 *
 * 逐帧扫描整帧字符串**必然超预算**：8000 帧时单次 `includes` 就要 **7.4ms**，
 * 而 Free 计划只有 **10ms/次调用**；长回答有 **2 万帧**时更不可能。
 *
 * ⇒ 改成**首帧判断一次**，此后同一流的所有帧沿用该决定：
 * 需要净化就一路净化（不再判断），不需要就一路原样透传。
 * 实测同场景 **35.7ms → 5.2ms**。
 *
 * ## 为什么「首帧」可以代表整个流
 *
 * 实测：需要净化的**只有腾讯那两家**（`buddy` / `workbuddy`）——
 * 它们的**首帧**就带 `reasoning_content:""` 等空值标记，且**整条流都有**。
 * 而 cline / raccoon / qoder 等供应商的帧本来就干净，从不出现空值字段。
 * ⇒ 首帧的形态足以判定整条流，不会漏。
 *
 * ⚠️ 这也覆盖工具调用：buddy 的工具帧与普通帧来自同一个上游，
 * 首帧判为「需净化」后，后续的工具帧（空 `name`）同样会被净化。
 */
/** 匹配空 `choices: []` 的快速提示正则（仅在疑似携带真实 `usage` 的尾部帧上执行）。 */
const EMPTY_CHOICES_HINT_RE = /"choices"\s*:\s*\[\s*\]/

/**
 * 规范化纯 usage 壳帧：遇到 `choices: []` 且含有效 `usage` 对象、且无错误字段的帧，
 * 补齐为 `choices: [{ index: 0, delta: {}, finish_reason: null }]`。
 *
 * ## 为什么必须做
 * Google Antigravity 等严格流式客户端要求每条正常 chunk 的 `choices` 均非空，
 * 透传 `choices: []` 会触发 `no choices in chunk` 导致整轮对话失败。
 *
 * ## 为什么不破坏 10ms CPU 预算
 * 绝大多数常规内容帧末尾为 `"usage":null}`，经 O(1) `endsWith` 立即短路返回；
 * 即使不含 `"usage":null}`，无 `"usage"` 字段的帧也会直接返回，整条流只在尾部 usage 帧
 * 解析一次 JSON。绝不改写或吞掉任何携带 `error` / 业务错误码的错误帧。
 */
export function normalizeEmptyChoicesUsageFrame(rawData: string): string {
  if (rawData.endsWith('"usage":null}')) return rawData
  if (!rawData.includes('"usage"')) return rawData
  if (!EMPTY_CHOICES_HINT_RE.test(rawData)) return rawData

  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    return rawData
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return rawData
  const frame = parsed as Record<string, unknown>

  if (!Array.isArray(frame['choices']) || frame['choices'].length !== 0) return rawData
  const usage = frame['usage']
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return rawData
  if (frame['error'] !== undefined || detectErrorFrame(frame) !== undefined) return rawData

  frame['choices'] = [{ index: 0, delta: {}, finish_reason: null }]
  return JSON.stringify(frame)
}

/** 正文头部重复回显 `reasoning_content` 剥离的最小思考长度阈值（太短易误删正常正文，对齐 Magpie 0.2.79）。 */
export const REASONING_ECHO_MIN_LEN = 16

/** 思考缓存最大字节/字符上限（64 KiB），超过即放弃检测直接透传以守住内存与 10ms CPU 预算。 */
export const REASONING_ECHO_MAX_LEN = 65_536

/**
 * 正文头部重复回显 `reasoning_content` 剥离状态机（对齐 Magpie `echoText`，commit `05537dee`）。
 *
 * WorkBuddy 的 DeepSeek 系列端点会间歇把当轮已下发的 `reasoning_content` 原样（或连续两遍）
 * 回显在 `content` 开头，有时直接粘连在真实正文前且无分隔符。
 *
 * 状态流转：
 * - `init`：累积思考片段（不超过 {@link REASONING_ECHO_MAX_LEN}）；首段正文到达时进入判定；
 * - `hold`：暂存疑似与思考前缀重合的正文，命中完整回显则循环剥离（支持 1× / 2× / N× 与前导空白）；
 * - `pass`：一旦确认不再匹配回显即永久透传（O(1) 零开销，不拖慢长流）。
 * - `end()`：流结束/遇到工具调用/finish_reason 时把未满整段的真前缀原样吐出，绝不误吞正常短回复。
 */
export interface ReasoningEchoStripper {
  reason(piece: string): void
  push(text: string): string
  end(): string
  isPassed(): boolean
  readonly stripped: number
}

export function createReasoningEchoStripper(): ReasoningEchoStripper {
  let reasoning = ''
  let target = ''
  let buf = ''
  let state: 'init' | 'hold' | 'pass' = 'init'
  let capped = false
  let stripped = 0

  return {
    reason(piece: string): void {
      if (state !== 'init' || capped || typeof piece !== 'string' || piece === '') return
      if (reasoning.length + piece.length > REASONING_ECHO_MAX_LEN) {
        capped = true
        return
      }
      reasoning += piece
    },
    push(text: string): string {
      if (typeof text !== 'string' || text === '') return ''
      if (state === 'pass') return text
      if (state === 'init') {
        target = reasoning.trim()
        if (capped || target.length < REASONING_ECHO_MIN_LEN) {
          state = 'pass'
          return text
        }
        state = 'hold'
      }
      buf += text
      for (;;) {
        const rest = buf.trimStart()
        if (rest === '') return ''
        if (rest.startsWith(target)) {
          stripped += 1
          buf = rest.slice(target.length)
          continue
        }
        if (target.startsWith(rest)) return ''
        state = 'pass'
        const out = stripped > 0 ? rest : buf
        buf = ''
        return out
      }
    },
    end(): string {
      if (state !== 'hold') return ''
      state = 'pass'
      const out = stripped > 0 ? buf.trimStart() : buf
      buf = ''
      return out
    },
    isPassed(): boolean {
      return state === 'pass'
    },
    get stripped(): number {
      return stripped
    },
  }
}

/** 非流式便捷函数：剥离正文开头重复回显的 `reasoning_content`（未命中原样返回）。 */
export function stripReasoningEchoPrefix(reasoning: string, content: string): string {
  if (content === '' || reasoning.trim().length < REASONING_ECHO_MIN_LEN) return content
  const stripper = createReasoningEchoStripper()
  stripper.reason(reasoning)
  const out = stripper.push(content) + stripper.end()
  return stripper.stripped > 0 ? out : content
}

function hasFilledDeltaValue(v: unknown): boolean {
  if (v === null || v === undefined || v === '') return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v as Record<string, unknown>).length > 0
  return true
}

export function createFrameTranslator(): { translate: (rawData: string) => string; flush: () => string } {
  // `undefined` = 还没遇到首帧；`true`/`false` = 已决定整条流的策略。
  let normalize: boolean | undefined
  // 首帧**学到的**空值字面量（见 `learnEmptyRun`）：后续帧用它做定点替换，快 5 倍。
  let learned: string | undefined
  // 正文头部重复回显 reasoning_content 剥离器（命中非回显正文首帧即切 pass，后续零 JSON.parse 开销）。
  const echoStripper = createReasoningEchoStripper()
  const readToolCalls = createToolCallReader()
  let lastId = ''
  let lastCreated = 0
  let lastModel = ''

  return {
    translate(rawData: string): string {
      if (normalize === undefined) {
        // ⚠️ **整个流只做这一次判断 + 一次学习**（见上方说明）。
        normalize = needsNormalize(rawData)
        if (normalize) learned = learnEmptyRun(rawData)
      } else if (normalize === false && needsNormalize(rawData)) {
        // 首帧干净不代表后续帧干净（例如首帧只有 role、后续帧带 reasoning_content:""）；
        // 命中后切到净化策略并学习该帧的空值字面量。
        normalize = true
        learned = learnEmptyRun(rawData)
      }
      const out = normalizeEmptyChoicesUsageFrame(normalize ? dropEmptyFields(rawData, learned) : rawData)

      // 极速短路：状态机已切 pass（绝大多数帧都在此直接返回，零 JSON.parse，守住 10ms CPU 预算）。
      if (echoStripper.isPassed()) {
        return `data: ${out}\n\n`
      }

      // 仅在仍处于 init/hold 期间解析该帧以采集 reasoning 并检测正文首部回显。
      let parsed: unknown
      try {
        parsed = JSON.parse(out)
      } catch {
        return `data: ${out}\n\n`
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return `data: ${out}\n\n`
      }
      const frame = parsed as Record<string, unknown>
      if (typeof frame['id'] === 'string' && frame['id'] !== '') lastId = frame['id']
      if (typeof frame['created'] === 'number' && Number.isFinite(frame['created'])) lastCreated = frame['created']
      if (typeof frame['model'] === 'string' && frame['model'] !== '') lastModel = frame['model']

      const choices = frame['choices']
      if (!Array.isArray(choices) || choices.length !== 1) {
        return `data: ${out}\n\n`
      }
      const choice = choices[0]
      if (choice === null || typeof choice !== 'object' || Array.isArray(choice)) {
        return `data: ${out}\n\n`
      }
      const c = choice as Record<string, unknown>
      const delta = c['delta']
      const d = delta !== null && typeof delta === 'object' && !Array.isArray(delta)
        ? (delta as Record<string, unknown>)
        : undefined

      const r =
        d !== undefined && typeof d['reasoning_content'] === 'string' && d['reasoning_content'] !== ''
          ? d['reasoning_content']
          : d !== undefined && typeof d['reasoning'] === 'string' && d['reasoning'] !== ''
            ? d['reasoning']
            : ''
      if (r !== '') echoStripper.reason(r)

      const finish = c['finish_reason']
      const hasFinish = finish !== null && finish !== undefined && finish !== ''
      const hasTools = d !== undefined && readToolCalls(d) !== undefined
      const hadContent = d !== undefined && typeof d['content'] === 'string' && d['content'] !== ''

      let said = hadContent ? echoStripper.push(d['content'] as string) : ''
      if (hasFinish || hasTools) said += echoStripper.end()

      if (!hadContent && said === '') return `data: ${out}\n\n`
      if (hadContent && said === d!['content']) return `data: ${out}\n\n`

      const targetDelta = d ?? ((c['delta'] = {}) as Record<string, unknown>)
      targetDelta['content'] = said
      if (said === '') {
        const hasOtherDelta = Object.keys(targetDelta).some(
          (k) => k !== 'role' && k !== 'content' && hasFilledDeltaValue(targetDelta[k]),
        )
        if (!hasOtherDelta && !hasFinish && !hasFilledDeltaValue(frame['usage']) && !hasFilledDeltaValue(c['logprobs'])) {
          return ''
        }
      }
      return `data: ${JSON.stringify(frame)}\n\n`
    },

    flush(): string {
      const left = echoStripper.end()
      if (left === '') return ''
      const payload: Record<string, unknown> = {
        ...(lastId !== '' ? { id: lastId } : {}),
        object: 'chat.completion.chunk',
        ...(lastCreated > 0 ? { created: lastCreated } : {}),
        ...(lastModel !== '' ? { model: lastModel } : {}),
        choices: [{ index: 0, delta: { content: left }, finish_reason: null }],
      }
      return `data: ${JSON.stringify(payload)}\n\n`
    },
  }
}

/**
 * 从**首帧**提取「连续空值段」的字面量，供后续帧定点替换。
 *
 * ## 为什么值得这么做（实测）
 *
 * 通用正则（按字段粒度 + 交替分支）在 20000 帧下要 **51ms**，而
 * **Free 计划只有 10ms/次调用**。改用「首帧学到的字面量 + `replaceAll`」
 * 后同场景 **9.8ms**（快 5 倍）。
 *
 * ## 为什么首帧的字面量对整条流成立
 *
 * 实测同一流里空值字段的**集合是稳定的** —— 只有这几种组合：
 * `(reasoning_content, function_call, refusal, tool_calls, extra_fields)`、
 * 少一个 `extra_fields`、只有前两个、只有一个……
 * 它们在**同一帧里总是连续**，故首帧提取的连续段对后续帧同样成立。
 *
 * ⚠️ **匹配失败时返回 `undefined`**，`dropEmptyFields` 会回落到通用正则
 * （慢但正确）—— 绝不因为「学不到」就漏净化。
 */
export function learnEmptyRun(rawData: string): string | undefined {
  // 从第一个空值字段开始，贪心吃到最后一个空值字段结束。
  const m = /,"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:"",|null,|\[\],)/.exec(rawData)
  if (m === null) return undefined
  const rest = rawData.slice(m.index + m[0].length)
  // 继续吃**紧接着**的空值字段（连续段的其余部分）
  let total = m[0]
  let tail = rest
  for (;;) {
    const n = /^"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:"",|null,|\[\],)/.exec(tail)
    if (n === null) break
    total += n[0]
    tail = tail.slice(n[0].length)
  }
  // 去掉末尾多余的逗号（保留给下一个非空字段）
  return total.endsWith(',') ? total.slice(0, -1) : total
}
/**
 * 用**字符串替换**删除帧里的非规范空值字段（不解析 JSON）。
 *
 * 覆盖字段与位置：
 * - `reasoning_content` / `refusal` / `function_call` / `tool_calls` / `extra_fields`
 *   的空值 —— **删除**（前有逗号 或 后有逗号 两种位置都处理）；
 * - `finish_reason: ""` —— **替换**成 `null`（不能删，客户端依赖它）。
 *
 * ⚠️ 工具片段里的 `"name":""` 由 `needsNormalize` 捕获，但**这里不删** ——
 * 它嵌在 `tool_calls` 数组的对象里，字符串替换无法安全定位
 *（同名键可能在别处出现）。那条路径仍走 `normalizeFrame` 的对象层净化。
 */
export function dropEmptyFields(rawData: string, learned?: string): string {
  // ⚠️ **这条路径目前是「休眠」的** —— 实测上游已不再发这些空值字段
  //（44 万帧抓取里只有 31 帧含空值，全部来自 2026-10-05 上午，
  // 之后**再没出现过**）。故这里优先保证**正确**，性能只要不退化成
  // 二次方即可：真触发时说明上游又改了形状，届时按实测重做优化。
  //
  // ## 历史教训（不要再犯）
  //
  // 我为这条路径连续优化了三轮（JSON 往返 → 正则 → 循环收敛 → 字面量），
  // 每轮都以为找到了「长回答被切断」的根因，**但都没命中** ——
  // 因为这条路径对用户的实际场景**根本不触发**。
  // **正确顺序是：先确认路径会不会走到，再决定要不要优化它。**
  //
  // ## 为什么不能假设「空值段长度固定」
  //
  // 实测真实帧里的空值段长度是**变化的**：
  // ```
  // (reasoning_content, function_call, refusal, tool_calls, extra_fields)  ← 5 个
  // (reasoning_content, function_call, refusal, tool_calls)                 ← 4 个
  // (reasoning_content, function_call)                                      ← 2 个
  // (reasoning_content)                                                     ← 1 个
  // ```
  // ⇒ 任何「整段字面量」替换都会**漏帧**。必须按**字段粒度**处理。
  //
  // ## 实现：一次 `replace`（单次 `g` 扫描），不做循环
  //
  // 正则的交替分支同时覆盖「前置逗号」与「后置逗号」，删除时**只吃一侧逗号** ——
  // 相邻字段各吃自己那侧，故**不会产生新的相邻空值**，一次扫描即收敛。
  // 循环（第一版写法）会在每轮重新扫描整帧，帧数一多就是**二次方**开销。
  let out = rawData

  // ⚡ 极速短路：如果帧内完全没有空串 `""`、空数组 `[]`，也没有特定 null 字段，
  // 证明该帧是完全规范的纯文本/思考输出，直接返回，跳过全部正则扫描（大回答节约大量 CPU）。
  if (
    !out.includes('""')
    && !out.includes('[]')
    && !out.includes('function_call')
    && !out.includes('extra_fields')
  ) {
    return out
  }

  // ① 首帧学到的字面量（若有）：定点替换，比通用正则快。
  // ⚠️ 学不到就跳过，由 ② 兜底 —— **绝不因为「学不到」而漏净化**。
  if (learned !== undefined && learned !== '') out = out.replaceAll(learned, '')

  // ② 通用兜底：按字段粒度删（覆盖学到的字面量没匹配上的帧，如形状中途变化）。
  out = out.replace(EMPTY_FIELD_PATTERN, '')
  // ③ 工具片段里的空 `name` / `arguments`（字段名不同）。
  out = out.replace(EMPTY_TOOL_FIELD_PATTERN, '')
  // ④ `finish_reason` 是**替换**而不是删除：客户端靠它判断流结束。
  return out.replace('"finish_reason":""', '"finish_reason":null')
}
/**
 * 匹配**一个**非规范空值字段 + 它的一个相邻逗号（前置**或**后置）。
 *
 * ⚠️ 必须按**字段粒度**（不能假设空值段长度固定，见 `dropEmptyFields` 的说明）。
 * ⚠️ 只吃**一侧**逗号：相邻字段各吃自己那侧，故一次扫描即可收敛。
 *    `(?=})` 分支覆盖「字段是对象最后一个成员」的情况。
 */
const EMPTY_FIELD_PATTERN = new RegExp(
  ',"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:""|null|\\[\\])'
  + '|"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:""|null|\\[\\]),'
  + '|,"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:""|null|\\[\\])(?=\\})',
  'g',
)

/**
 * 工具片段里的空 `name` / `arguments` + 一个相邻逗号。
 *
 * ⚠️ 与上面的区别只是**字段名不同**（`name` / `arguments` 只在
 * `tool_calls[].function` 里出现，OpenAI 帧没有 `delta.name`）。
 */
const EMPTY_TOOL_FIELD_PATTERN = new RegExp(
  '"(?:name|arguments)":"",|,"(?:name|arguments)":""|,"(?:name|arguments)":""(?=\\})',
  'g',
)








/**
 * 这一帧**是否需要净化**（含非规范空值）。
 *
 * ⚠️ 判据必须**只匹配「空值」形态**，而且必须用**一条正则**。
 *
 * ## 这是实测出来的性能铁律（我第一版写错了，造成线上故障）
 *
 * ### 错误一：判据太宽 —— 见到键名就解析
 *
 * 第一版写 `rawData.includes('"reasoning_content"')`。但真实思考帧是
 * ```json
 * {"delta":{"content":"","reasoning_content":"The"}}   // ← 有真实内容
 * ```
 * 它**根本不需要净化**，却照样付了 `JSON.parse` + `JSON.stringify`。
 * 实测后果：`deep-model` 长思考 **8000 帧** ⇒ 每帧 JSON 往返合计
 * **26.7ms CPU**，而 **Free 计划只有 10ms/次调用** ⇒ Worker 被强制终止
 * ⇒ 用户看到「思考超过 40 秒突然停止、没有任何输出」。
 *
 * ### 错误二：用 N 次 `includes` 拼判据 —— 仍然超预算
 *
 * 改成只匹配空值后，若写成 7 次 `String.includes`，实测 **19.05ms** ——
 * 依然超 10ms（`includes` 每次都要从头扫描整个字符串）。
 *
 * ### 正确写法：一条正则
 *
 * 同一条请求下实测：**2.41ms**（比 7 次 includes 快近 8 倍）。
 * 正则在引擎里是单次扫描，而多个 `includes` 是多次全串扫描。
 *
 * ## ⚠️ 字面量匹配是安全的
 *
 * JSON 会把字符串内的引号转义成 `\"`，故键位置的引号**不会**出现在字符串值里
 * （已用「正文含伪文本」用例验证）。
 *
 * ⚠️ `finish_reason` 只匹配**空串**：`null` 是规范的合法值（思考期间就是它），
 * 若把 `null` 也算进来，等于每帧都解析 —— 又是同一个陷阱。
 */
export function needsNormalize(rawData: string): boolean {
  return EMPTY_VALUE_PATTERN.test(rawData)
}

/**
 * 匹配帧里的**非规范空值**（紧凑序列化后的逐字形态），用于**判定**是否需要净化。
 *
 * ⚠️ 这一条只管「有没有」（判定用），**不做替换** ——
 * 替换由 `EMPTY_FIELD_PATTERN` / `EMPTY_TOOL_FIELD_PATTERN` 负责。
 */
const EMPTY_VALUE_PATTERN = /"(?:reasoning_content|refusal|finish_reason|name)":""|"(?:function_call|extra_fields)":null|"tool_calls":\[\]/

/**
 * 这一帧**可能含错误**吗（廉价预检，命中才做 `JSON.parse`）。
 *
 * ## 🔴 为什么单独抽成「只在前几帧检查」的形态（实测的性能铁律）
 *
 * 8000 帧 / 10ms 配额 ⇒ **每帧只有 1.25 微秒**。实测 2 万帧下：
 *
 * | 判据 | CPU |
 * |---|---|
 * | 4 分支交替正则 | **9.6ms** |
 * | 单次 `includes('"error"')` | **9.2ms** |
 * | 单次 `includes('"code"')` | **20ms** |
 *
 * ⇒ **任何每帧全串扫描都超预算**。而错误帧的语义决定了它**不需要每帧查**：
 * 上游要拒绝请求，必然在**流的开头**就拒绝（首帧或前几帧），
 * 绝不可能先正常输出几万字再突然说「你的请求非法」。
 *
 * 故仅在**前 {@link ERROR_CHECK_FRAMES} 帧**做这个检查 —— 之后完全不查。
 * 这是「用语义换 CPU」：正确性不降，成本归零。
 */
export const ERROR_HINT_PATTERN = /"error"|"error_code"|"statusCodeValue"|"stackTrace"|"code"/

/**
 * 只在前多少帧做**错误帧**检查（见 `ERROR_HINT_PATTERN` 的说明）。
 *
 * 5 帧足够：上游拒绝必然发生在开头。放宽到 5 而不是 1，
 * 是为了容忍「首帧是 role 帧、错误在第 2 帧」这种形态。
 */
export const ERROR_CHECK_FRAMES = 5

/**
 * 这一帧**真的带 usage 数据**吗（O(1) 尾判，不做全串扫描）。
 *
 * ## 🔴 这是原实现的真实缺陷（实测定位）
 *
 * 原判据 `includes('"usage"')` **每帧都命中** —— 因为上游**每一帧**都带
 * `"usage":null`，只有末帧才是真对象：
 *
 * ```json
 * {"choices":[…],"usage":null}                       ← 每帧都是这个形状
 * {"choices":[…],"usage":{…,"prompt_tokens":33,…}}   ← 只有末帧有真数据
 * ```
 *
 * 于是每帧都 `JSON.parse` 整个帧 ⇒ 实测 6521 帧 **18.32ms CPU** ⇒ 超 10ms ⇒ 流被切断。
 *
 * 改成 `"usage":{` 后降到 3.93ms；但 2 万帧时**仍要 8.1ms**（还是全串扫描）。
 *
 * ## 最终方案：判**尾部**
 *
 * 实测该上游的帧**必然以 `"usage":null}` 结尾**（紧凑序列化、usage 是最后一个键）：
 * - 普通帧 `…,"usage":null}`
 * - 末帧   `…,"usage":{…}}`（结尾是两层 `}`）
 *
 * 故用 `endsWith` 做 **O(1)** 判断：**尾串不是 `"usage":null}` 才需要解析**。
 * 实测 8.1ms → **2.2ms**。
 *
 * ⚠️ **判错方向是安全的**：若某天上游改了字段顺序（不再是 usage 结尾），
 * 这个判据会对**所有帧**都返回「需要解析」——
 * 即**退化成原来的行为**（能拿到 usage，只是慢），**不会丢数据**。
 * 这是刻意选的失败方向：「宁慢不丢」。
 *
 * ⚠️ 注意 usage 帧的结尾是 `}}` 而不是 `"usage":null}`，故判据写成
 * 「**不以 `"usage":null}` 结尾** ⇒ 可能是真 usage」。
 */
export function mayHaveUsage(rawData: string): boolean {
  return !rawData.endsWith('"usage":null}')
}


/**
 * 把上游帧**净化成严格 OpenAI 形状**（就地修改）。
 *
 * ## ⚠️ 为什么必须做（用户报障实测）
 *
 * 用户把本 API 接入 **ZCode 客户端**后：「buddy 的 v4.1-flash 一直显示
 * 思考一段时间，每次思考只有 1 个单词」。根因是 buddy 上游**每帧都带**
 * 这些**非标准字段**（即使是空值）：
 *
 * ```json
 * {"delta":{"role":"assistant","content":"","reasoning_content":"",
 *           "function_call":null,"refusal":"","tool_calls":[],"extra_fields":null},
 *  "finish_reason":""}
 * ```
 *
 * 严格客户端看到 `delta` 里**存在** `reasoning_content` 键就认为「这是思考内容」，
 * 于是把每帧那一个字的 `content` 当成思考显示 → **一直停在"思考中"**。
 * 而 OpenAI 规范里：不需要的字段**应当省略**，不是给空值。
 *
 * ## 净化规则（逐条对应规范）
 *
 * | 字段 | 上游给的 | 规范要求 | 处理 |
 * |---|---|---|---|
 * | `reasoning_content` | `""` | 无此字段（非官方扩展） | 空串时**删除** |
 * | `function_call` | `null` | 已废弃 | `null` 时删除 |
 * | `refusal` | `""` | 只有真拒绝时才有 | 空串时删除 |
 * | `tool_calls` | `[]` | 只在有工具调用时出现 | 空数组时删除 |
 * | `extra_fields` | `null` | 非规范字段 | 一律删除 |
 * | `finish_reason` | `""` | `null` 或具体值 | 空串 → `null` |
 *
 * ⚠️ **只删「空值」，不删有内容的字段** —— 真在思考的模型（`reasoning_content`
 * 非空）必须原样保留，那是有效信息。
 */
export function normalizeFrame(frame: Record<string, unknown>): void {
  const choices = frame['choices']
  if (!Array.isArray(choices)) return
  if (choices.length === 0) {
    const usage = frame['usage']
    if (
      usage !== null
      && typeof usage === 'object'
      && !Array.isArray(usage)
      && frame['error'] === undefined
      && detectErrorFrame(frame) === undefined
    ) {
      frame['choices'] = [{ index: 0, delta: {}, finish_reason: null }]
    }
    return
  }
  for (const choice of choices) {
    if (choice === null || typeof choice !== 'object') continue
    const c = choice as Record<string, unknown>

    // `finish_reason: ""` → `null`（规范里只有 null 或具体值）
    if (c['finish_reason'] === '') c['finish_reason'] = null

    const delta = c['delta']
    if (delta === null || typeof delta !== 'object') continue
    const d = delta as Record<string, unknown>

    // ⚠️ 空串/空数组/null 一律**删除**，而不是保留空值 ——
    // 「字段存在」本身就是客户端判断的依据（这正是本次缺陷的根源）。
    if (d['reasoning_content'] === '') delete d['reasoning_content']
    if (d['refusal'] === '') delete d['refusal']
    if (d['function_call'] === null) delete d['function_call']
    delete d['extra_fields']

    if (Array.isArray(d['tool_calls'])) {
      if (d['tool_calls'].length === 0) {
        delete d['tool_calls']
      } else {
        normalizeToolCalls(d['tool_calls'])
      }
    }

    // 空的 `role` 也没什么用，但它只在首帧出现且规范里合法 —— 保留。
  }
}

/**
 * 净化流式 `tool_calls` 片段（**agent 工具能否工作就看这里**）。
 *
 * ## ⚠️ 实测缺陷：后续片段的 `function.name` 是**空串**
 *
 * 上游流式工具调用的真实形状（实测抓取）：
 *
 * ```jsonc
 * // 首帧：id / type / name 齐全
 * {"id":"call_00_bkAcI…","type":"function",
 *  "function":{"name":"get_weather","arguments":""},"index":0}
 * // 后续帧：name 是**空串**，只有 arguments 在增量
 * {"function":{"name":"","arguments":"{"},"index":0}
 * {"function":{"name":"","arguments":"\""},"index":0}
 * ```
 *
 * OpenAI 规范要求后续片段**省略** `name`，而不是给空串。
 * 严格客户端（ZCode 这类 agent 工具）在累加片段时若用**赋值**
 *（`call.function.name = frag.function.name`）而不是「非空才覆盖」，
 * 工具名会被空串**覆盖掉** → 调用失败，而报错完全不指向真正原因。
 *
 * ## 处理
 *
 * - `function.name === ''` → 删除该键（保留 `arguments` 增量）；
 * - `function.arguments === ''` → 删除（首帧那个空串同样有害）；
 * - 其余片段原样保留。
 *
 * ⚠️ **不能因为 `name` 为空就丢弃整个片段** —— 那些片段承载着
 * `arguments` 的增量，丢了参数就拼不完整。
 */
export function normalizeToolCalls(toolCalls: unknown[]): void {
  for (const item of toolCalls) {
    if (item === null || typeof item !== 'object') continue
    const call = item as Record<string, unknown>
    const fn = call['function']
    if (fn === null || typeof fn !== 'object') continue
    const f = fn as Record<string, unknown>
    if (f['name'] === '') delete f['name']
    if (f['arguments'] === '') delete f['arguments']
  }
}

interface ToolCallDelta {
  legacy: boolean
  /** 流内稳定槽位，后补索引不会改变它。 */
  index: number
  /** 建槽时的显式索引，仅用于非流式结果排序。 */
  upstreamIndex?: number
  id?: string
  name: string
  args: string
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function toolIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

interface ToolFragment {
  id?: string
  name?: string
  args: string
}

interface ModernToolFragment extends ToolFragment {
  pos: number
  index?: number
  slot?: number
}

function toolFragment(fn: Record<string, unknown> | undefined, id: unknown): ToolFragment {
  return {
    id: nonBlankString(id),
    name: nonBlankString(fn?.name),
    args: typeof fn?.arguments === 'string' ? fn.arguments : '',
  }
}

/** 名称到达前按来源和槽位分别保存候选。同帧先看现代调用，首次有效名称确定整条流的来源。 */
export function createToolCallReader() {
  let source: 'modern' | 'legacy' | undefined
  type Piece = { seq: number; text: string }
  type Slot = {
    id?: string
    name?: string
    pending?: Piece[]
    upstreamIndex?: number
    lastDeliveredArgSeq: number
    jsonState?: 'string' | 'escape' | 'boundary'
  }
  const slots = new Map<number | 'legacy', Slot>()
  let seq = 1
  const byId = new Map<string, number>()
  const byIndex = new Map<number, number>()
  const byPos = new Map<number, number>()
  const pendingIndexWhitespace = new Map<number, Piece[]>()
  const unnamed = new Set<number>()
  let activeSlot: number | undefined
  let nextSlot = 0

  // 两类暂存分片共用参数交付顺序。已错过原位置的分片只允许在结构边界补 JSON 空白。
  const mergePending = (target: Slot, pieces: Piece[]) => {
    for (const piece of pieces) {
      if (piece.seq > target.lastDeliveredArgSeq || (target.jsonState === 'boundary' && !/[^ \t\r\n]/.test(piece.text))) {
        (target.pending ??= []).push(piece)
      }
    }
  }

  const linkKnownIds = (items: ModernToolFragment[]): void => {
    for (const { id, index } of items) {
      if (!id || index === undefined) continue
      const known = byId.get(id)
      const from = byIndex.get(index)
      if (known !== undefined && from !== undefined && known !== from) {
        const target = slots.get(known)!, other = slots.get(from)!
        if (other.name || other.id) continue
        if (other.pending) mergePending(target, other.pending)
        target.upstreamIndex ??= index
        for (const [pos, slot] of byPos) if (slot === from) {
          if ([...byPos.values()].includes(known)) byPos.delete(pos)
          else byPos.set(pos, known)
        }
        if (activeSlot === from) activeSlot = known
        unnamed.delete(from)
        slots.delete(from)
      }
      if (known !== undefined) byIndex.set(index, known)
    }
  }

  const bindIdentity = ({ id, index }: ModernToolFragment): number => {
    let slot = id ? byId.get(id) : undefined
    const indexed = index === undefined ? undefined : byIndex.get(index)
    // 已有其他 ID 的槽位不能接收新 ID，也不能让新 ID 抢走原索引。
    if (slot === undefined && indexed !== undefined && (!id || !slots.get(indexed)!.id)) slot = indexed
    if (slot === undefined) {
      slot = nextSlot++
      slots.set(slot, { upstreamIndex: index, lastDeliveredArgSeq: 0 })
      unnamed.add(slot)
    }
    if (id) {
      byId.set(id, slot)
      slots.get(slot)!.id ??= id
    }
    if (index !== undefined && (indexed === undefined || indexed === slot)) {
      if (indexed === undefined) byIndex.set(index, slot)
      const whitespace = pendingIndexWhitespace.get(index)
      if (whitespace !== undefined) {
        mergePending(slots.get(slot)!, whitespace)
        pendingIndexWhitespace.delete(index)
      }
    }
    return slot
  }

  const readSlot = (
    key: number | 'legacy',
    { id, name, args }: ToolFragment,
    pos?: number,
    index?: number,
  ): ToolCallDelta | undefined => {
    const order = pos === undefined ? seq++ : seq + pos
    const slot: Slot = slots.get(key) ?? { upstreamIndex: index, lastDeliveredArgSeq: 0 }
    // 现代调用已在整帧匹配时排除占位。旧式调用只跳过激活前的空白。
    if (key === 'legacy' && !name && !id && (args === '' || (!slot.name && !slot.pending && args.trim() === ''))) return
    slot.id ??= id
    slot.name ??= name
    if (key !== 'legacy') {
      activeSlot = key
      if (slot.name) unnamed.delete(key)
      else unnamed.add(key)
    }
    if (!slot.name) {
      if (args) (slot.pending ??= []).push({ seq: order, text: args })
      slots.set(key, slot)
      return
    }

    const legacy = key === 'legacy'
    if (source === undefined) {
      source = legacy ? 'legacy' : 'modern'
      if (legacy) {
        slots.clear()
        byId.clear()
        byIndex.clear()
        byPos.clear()
        pendingIndexWhitespace.clear()
        unnamed.clear()
      } else slots.delete('legacy')
    }
    if (args) slot.lastDeliveredArgSeq = order
    if (slot.pending) {
      slot.pending.sort((a, b) => a.seq - b.seq)
      slot.lastDeliveredArgSeq = Math.max(slot.lastDeliveredArgSeq, slot.pending.at(-1)!.seq)
      args = slot.pending.map((p) => p.text).join('') + args
      slot.pending = undefined
    }
    // 只记跨片的字符串和转义状态，不缓存已交付的参数全文。
    for (const ch of args) {
      if (slot.jsonState === 'escape') slot.jsonState = 'string'
      else if (ch === '"') slot.jsonState = slot.jsonState === 'string' ? undefined : 'string'
      else if (slot.jsonState === 'string') {
        if (ch === '\\') slot.jsonState = 'escape'
      } else if (!' \t\r\n'.includes(ch)) slot.jsonState = '{[,:'.includes(ch) ? 'boundary' : undefined
    }
    const part = {
      legacy, index: legacy ? 0 : key, upstreamIndex: slot.upstreamIndex,
      id: slot.id, name: slot.name, args,
    }
    slots.set(key, slot)
    return part
  }

  return (delta: Record<string, unknown>): ToolCallDelta[] | undefined => {
    if (source !== 'legacy' && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      const incoming: ModernToolFragment[] = []
      for (const [pos, raw] of delta.tool_calls.entries()) {
        if (!isRecord(raw)) continue
        const { id, name, args } = toolFragment(isRecord(raw.function) ? raw.function : undefined, raw.id)
        if (!id && !name && args === '') continue
        incoming.push({ id, name, args, index: toolIndex(raw.index), pos })
      }

      // 1A. 只关联已有槽位。先由 ID 补索引，再由索引补 ID，最后补齐该 ID 的其他索引。
      linkKnownIds(incoming)
      for (const { id, index } of incoming) {
        if (!id || index === undefined || byId.has(id)) continue
        const known = byIndex.get(index)
        if (known === undefined) continue
        const slot = slots.get(known)!
        if (slot.id) continue
        slot.id = id
        byId.set(id, known)
      }
      linkKnownIds(incoming)

      // 1B. 双键项先绑定，单键项再复用。先登记候选，名称和参数仍按原序交付。
      const distinctSlots = new Set<number>()
      for (const item of incoming) {
        if (item.id && item.index !== undefined) item.slot = bindIdentity(item)
      }
      for (const item of incoming) {
        if (!item.id && item.index === undefined) continue
        if (!item.id && !item.name && item.args.trim() === '') continue
        item.slot ??= bindIdentity(item)
        if (item.name) unnamed.delete(item.slot)
        distinctSlots.add(item.slot)
      }
      // 整帧都未绑定的索引只暂存空白。同帧已有声明时，空白留在原位置交付。
      const parts: ModernToolFragment[] = []
      for (const item of incoming) {
        if (item.slot === undefined && item.index !== undefined) {
          item.slot = byIndex.get(item.index)
          if (item.slot === undefined) {
            const prior = pendingIndexWhitespace.get(item.index) ?? []
            prior.push({ seq: seq + item.pos, text: item.args })
            pendingIndexWhitespace.set(item.index, prior)
            continue
          }
          distinctSlots.add(item.slot)
        }
        parts.push(item)
      }
      if (activeSlot === undefined && parts.every((p) => !p.id && !p.name && p.index === undefined && p.args.trim() === '')) {
        parts.length = 0
      }

      // 2. 先用已有并行位置消歧，再将迟到名称配给唯一候选。
      let compact: number[] | undefined
      if (parts.length > 1 && parts.length <= byPos.size && parts.some((p) => p.slot === undefined && !byPos.has(p.pos))) {
        const orderedSlots = [...byPos].sort(([a], [b]) => a - b).map(([, slot]) => slot)
        if (parts.every((p) => p.slot === undefined || orderedSlots[p.pos] === p.slot)) compact = orderedSlots
      }
      const unmatchedNamed: ModernToolFragment[] = []
      for (const item of parts) {
        if (item.slot !== undefined) continue
        const prior = parts.length > 1 ? compact?.[item.pos] ?? byPos.get(item.pos) : undefined
        if (prior !== undefined && (!item.name || unnamed.delete(prior))) {
          item.slot = prior
          distinctSlots.add(prior)
        } else if (item.name) unmatchedNamed.push(item)
      }
      const candidate = unnamed.size === 1 && unmatchedNamed.length === 1 ? unnamed.values().next().value : undefined
      for (const item of unmatchedNamed) {
        item.slot = candidate ?? nextSlot++
        unnamed.delete(item.slot)
        distinctSlots.add(item.slot)
      }
      // 纯参数（包括字符串内空白）优先接续本帧唯一工具，其次接续上一帧活动槽。
      const fallback = distinctSlots.size === 1 ? distinctSlots.values().next().value : activeSlot
      for (const item of parts) {
        if (item.slot !== undefined) continue
        item.slot = fallback ?? nextSlot++
        distinctSlots.add(item.slot)
      }

      // 3. 只有不带索引、每槽一片的并行帧可以重排，其余帧只补每槽首个可用位置。
      if (distinctSlots.size > 1) {
        const reorder = distinctSlots.size === parts.length && parts.every((p) => p.index === undefined)
        if (reorder) for (const [pos, slot] of byPos) if (distinctSlots.has(slot)) byPos.delete(pos)
        const seen = new Set(byPos.values())
        for (const { slot, pos } of parts) {
          if (seen.has(slot!) || (!reorder && byPos.has(pos))) continue
          byPos.set(pos, slot!)
          seen.add(slot!)
        }
      }
      const calls: ToolCallDelta[] = []
      for (const item of parts) {
        const part = readSlot(item.slot!, item, item.pos, item.index)
        if (part !== undefined) calls.push(part)
      }
      seq += delta.tool_calls.length
      if (calls.length > 0) return calls
    }
    if (source === 'modern' || !isRecord(delta.function_call)) return undefined
    const fn = delta.function_call
    const part = readSlot('legacy', toolFragment(fn, fn.id))
    return part === undefined ? undefined : [part]
  }
}

/** 生成一个错误帧（OpenAI 兼容形状），让客户端能看到失败原因。 */
export function errorFrame(message: string): string {
  const payload = JSON.stringify({
    error: { message, type: 'upstream_error' },
  })
  return `data: ${payload}\n\n`
}

/** SSE 结束标记。 */
export function doneFrame(): string {
  return 'data: [DONE]\n\n'
}

/** OpenAI 兼容的响应头。 */
export function sseHeaders(): Record<string, string> {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store',
    connection: 'keep-alive',
    // 关掉 nginx 类中间层的缓冲（虽是 CF 边缘，但保持语义正确）
    'x-accel-buffering': 'no',
  }
}


// ─────────────────── 非流式聚合（客户端要 stream:false 时用） ───────────────────

/** 聚合后的单次补全（OpenAI 非流式形状）。 */
/**
 * 判断一个聚合后的 choice 是否表示「**上游什么都没给**」。
 *
 * ## 为什么抽成函数
 * 这个判据原本在 `server.ts` 的 `nonStreamingResponse` 里手写了一遍，
 * 而 `responses.ts` 的非流式路径**完全没有**它 —— 于是同一件事两套口径：
 * `/v1/chat/completions` 会报 502，`/v1/responses` 却回 **HTTP 200 + 空答案**。
 * 这正是本项目最主要的缺陷形态「**同一概念两处独立实现，口径漂移**」。
 * 抽到这里之后，两条路径调**同一个函数**，结构上不可能再漂。
 *
 * ## 判据（必须同时满足才算「空」）
 * - `content === ''`
 * - `reasoning_content === ''`
 * - **没有** `tool_calls`（只有工具调用的响应是**成功**的，不能误报）
 * - **没有** `refusal`（拒答也是产出，2026-10-21 审查补）
 * - **没有**旧式 `function_call`（同上，2026-10-21 审查补）
 *
 * ⚠️ `usage` **不参与判断**：它只说明「上游计了费」。
 * 历史上曾用 `usage === undefined` 当「不是空响应」的理由，
 * 结果「消耗了 token 但零产出」这种**最该报错**的形态被放过（实测 codearts）。
 */
export function isEmptyAssistantTurn(
  choice: AggregatedCompletion['choices'][number] | undefined,
): boolean {
  if (choice === undefined) return false
  // ⚠️ 这里**不再**把 `message` 断言成一个临时形状。
  // 原来那句 `const msg = choice.message as { … refusal?: unknown … }` 正是本缺陷的温床：
  // 断言「message 上有 refusal / function_call」让编译器闭嘴，于是
  // 「判据读的两个字段**根本没人生产**」这件事**类型系统看不见** ——
  // 判据成了死代码，而代码看起来完全正常（注释还写着「已补上漏判」）。
  // 字段现已进 `AggregatedCompletion`，直接读即可由类型检查兜住。
  const msg = choice.message
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return false
  // ⚠️ `refusal` 与旧式 `function_call` 同样是「有产出」——
  // 漏掉它们会把**合法的拒答/函数调用**反向误报成「上游空响应」（502）。
  if (msg.refusal !== undefined && msg.refusal !== null && msg.refusal !== '') return false
  if (msg.function_call !== undefined && msg.function_call !== null) return false
  if ((msg.content ?? '') !== '') return false
  if ((msg.reasoning_content ?? '') !== '') return false
  return true
}

/** 扫描 HTTP 200 响应中的 SSE 错误事件或裸 JSON 错误对象。 */
export function findErrorFrameInRaw(raw: string): string | undefined {
  for (const frame of chatFramesFromText(raw)) {
    if (frame.kind === 'error') return frame.error
  }
  return undefined
}

export interface AggregatedCompletion {
  id: string
  object: 'chat.completion'
  created: number
  model: string
  choices: Array<{
    index: number
    message: {
      role: 'assistant'
      content: string
      reasoning_content?: string
      tool_calls?: unknown[]
      /**
       * 拒答正文（`delta.refusal` 累积出来的）。
       *
       * ⚠️ **为什么它必须出现在这个类型里**：`isEmptyAssistantTurn` 早就把
       * 「有 `refusal`」当成「不是空响应」的判据，但本类型的 message 里
       * **没有这个字段**、`aggregateSse` 也**从不累积它** —— 于是那条判据
       * 永远读到 `undefined`，是一段**不可达的死代码**（修复前后行为完全一致）。
       * 字段进类型后，「谁生产、谁消费」才由编译器看住。
       */
      refusal?: string
      /**
       * 旧式函数调用（`delta.function_call` 累积出来的）。
       * 同上：`isEmptyAssistantTurn` 已在判它，而生产者此前根本没有。
       */
      function_call?: { id?: string; name: string; arguments: string }
    }
    finish_reason: string | null
  }>
  usage?: unknown
}

/**
 * 把上游 SSE 流聚合成**一个**非流式补全。
 *
 * ## ⚠️ 为什么必须做（实测踩到的严重缺陷）
 *
 * 上游**只支持流式**（`AGENTS.md §6.x`：请求体必须 `stream: true`），
 * 故我们一律以流式请求上游。但**客户端**可能要非流式（`stream: false`。
 *
 * 原来的实现**从不检查客户端要什么**，一律把 SSE 转发回去 ——
 * 于是非流式客户端拿到 `data: {...}` 这样的文本，试图 `JSON.parse` 就报
 * `Unexpected JSON token at offset 5: Expected EOF after parsing, but had : instead`
 *（offset 5 正是 `data:` 的冒号）。
 *
 * 修法：客户端要非流式时，在这里把 SSE 帧合并成一条完整回复。
 *
 * ⚠️ 与流式路径的取舍不同：这里**必须缓冲**（非流式的语义就是「一次给完」）。
 * 故它只用于非流式请求；流式路径仍然逐帧透传（10ms CPU 纪律）。
 */
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function finiteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function inputTokenCount(usage: Record<string, unknown>): number | undefined {
  return finiteCount(usage.prompt_tokens) ?? finiteCount(usage.input_tokens)
}

export function outputTokenCount(usage: Record<string, unknown>): number | undefined {
  return finiteCount(usage.completion_tokens) ?? finiteCount(usage.output_tokens)
}

const TOKEN_ALIASES = [['prompt_tokens', 'input_tokens'], ['completion_tokens', 'output_tokens']] as const
const INPUT_DETAILS = ['prompt_tokens_details', 'input_tokens_details'] as const
const DETAIL_ALIASES = [INPUT_DETAILS, ['completion_tokens_details', 'output_tokens_details']] as const
const CACHE_DETAIL_FIELDS = ['cached_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cache_creation_tokens']
const CACHE_READ_FIELDS = ['prompt_cache_hit_tokens', 'cached_tokens', 'cache_read_input_tokens', 'cache_read_tokens']
const CACHE_WRITE_FIELDS = ['cache_creation_input_tokens', 'prompt_cache_write_tokens', 'cache_write_tokens', 'cache_creation_tokens']
export const INPUT_CACHE_FIELDS = [
  ...INPUT_DETAILS, ...CACHE_READ_FIELDS, ...CACHE_WRITE_FIELDS, 'prompt_cache_miss_tokens', 'cache_creation',
] as const

function firstCount(data: unknown, fields: string[]): number | undefined {
  if (!isRecord(data)) return undefined
  for (const key of fields) {
    const count = finiteCount(data[key])
    if (count !== undefined) return count
  }
  return undefined
}

/** Chat 和 Responses 的输入包含缓存。空明细和音频明细不能改变原生输入口径。 */
export function inputIncludesCache(usage: Record<string, unknown>): boolean {
  return finiteCount(usage.prompt_tokens) !== undefined ||
    INPUT_DETAILS.some((key) => firstCount(usage[key], CACHE_DETAIL_FIELDS) !== undefined)
}

function cacheCount(usage: Record<string, unknown>, fields: string[]): number | undefined {
  return firstCount(usage.prompt_tokens_details, fields) ?? firstCount(usage.input_tokens_details, fields)
    ?? firstCount(usage, fields)
}

export function cachedInputTokenCount(usage: Record<string, unknown>): number | undefined {
  return cacheCount(usage, CACHE_READ_FIELDS)
}

/** 仅统计已含在输入总量中的缓存读取，避免从原生未命中输入里再扣一次。 */
export function includedCachedTokens(usage: Record<string, unknown>): number {
  const input = validTokenCount(inputTokenCount(usage))
  return input !== undefined && inputIncludesCache(usage) ? validCachedTokens(cachedInputTokenCount(usage), input) : 0
}

export function cacheWriteTokenCount(usage: Record<string, unknown>): number | undefined {
  return cacheCount(usage, CACHE_WRITE_FIELDS)
}

function hasNativeCache(usage: Record<string, unknown>): boolean {
  return usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined
}

/** 仅明确的输入快照可以切换缓存口径。两个参数均为归一化后的副本。 */
export function alignInputUsage(base: Record<string, unknown>, patch: Record<string, unknown>): void {
  const hadOpenAi = inputIncludesCache(base)
  const native = base.input_tokens !== undefined && hasNativeCache(base) && !hadOpenAi
  const nextOpenAi = inputTokenCount(patch) !== undefined && inputIncludesCache(patch)
  const nextNative = !nextOpenAi && patch.input_tokens !== undefined && hasNativeCache(patch)
  if (nextOpenAi || nextNative) {
    if ((native && nextOpenAi) || (hadOpenAi && nextNative)) {
      for (const key of INPUT_CACHE_FIELDS) delete base[key]
    } else if (nextNative && !native) {
      // 首次原生快照替换旧明细，保留可能先到的原生缓存计数。
      for (const key of INPUT_DETAILS) delete base[key]
    }
    return
  }

  // 原生输入已扣缓存。补报的读写数转入原生字段，音频等互补明细仍留在原处。
  const detailKey = patch.prompt_tokens_details !== undefined ? 'prompt_tokens_details' : 'input_tokens_details'
  if (native && isRecord(patch[detailKey])) {
    const details = { ...patch[detailKey] }
    const read = firstCount(details, CACHE_READ_FIELDS)
    const write = firstCount(details, CACHE_WRITE_FIELDS)
    if (read !== undefined) patch.cache_read_input_tokens = read
    if (write !== undefined) patch.cache_creation_input_tokens = write
    for (const key of CACHE_READ_FIELDS) delete details[key]
    for (const key of CACHE_WRITE_FIELDS) delete details[key]
    if (Object.keys(details).length === 0) delete patch[detailKey]
    else patch[detailKey] = details
  }
  // Chat 的顶层缓存可能在计数之后才到，裸计数始终沿用已确立的含缓存口径。
  if (base.prompt_tokens !== undefined && patch.input_tokens !== undefined) {
    patch.prompt_tokens = patch.input_tokens
  }
}

export function reasoningTokenCount(usage: Record<string, unknown>): number | undefined {
  const chat = usage.completion_tokens_details
  const alt = usage.output_tokens_details
  return finiteCount(usage.completion_thinking_tokens)
    ?? (isRecord(chat) ? finiteCount(chat.reasoning_tokens) : undefined)
    ?? (isRecord(alt) ? finiteCount(alt.reasoning_tokens) : undefined)
}

/** 同步已有的别名，保留上游向客户端提供的字段。 */
export function syncUsageAliases(
  out: Record<string, unknown>,
  patch: Record<string, unknown>,
  reasoning = reasoningTokenCount(patch),
): void {
  if (out.credits !== undefined || patch.credits !== undefined) out.credits = out.credit
  const output = out.completion_tokens_details ?? out.output_tokens_details
  if (reasoning !== undefined) {
    if (out.completion_thinking_tokens !== undefined) out.completion_thinking_tokens = reasoning
    if (isRecord(output) && output.reasoning_tokens !== undefined) output.reasoning_tokens = reasoning
  }
  const input = out.prompt_tokens_details ?? out.input_tokens_details
  for (const fields of [CACHE_READ_FIELDS, CACHE_WRITE_FIELDS]) {
    const count = cacheCount(patch, fields)
    if (count === undefined) continue
    for (const key of fields) {
      if (out[key] !== undefined) out[key] = count
      if (isRecord(input) && input[key] !== undefined) input[key] = count
    }
  }
}

/** 仅两侧计数齐全时重算总量，未知值和加法溢出都不能作为有效总量。 */
export function sumTokenCounts(usage: Record<string, unknown>): number | undefined {
  const input = inputTokenCount(usage)
  const output = outputTokenCount(usage)
  return input !== undefined && output !== undefined ? validTokenCount(input + output) : undefined
}

export function updateUsageTotal(usage: Record<string, unknown>): void {
  const total = sumTokenCounts(usage)
  if (total === undefined) delete usage.total_tokens
  else usage.total_tokens = total
}

function mergeDetails(previous: unknown, current: unknown): Record<string, unknown> {
  const out = isRecord(previous) ? { ...previous } : {}
  if (!isRecord(current)) return out
  for (const [key, value] of Object.entries(current)) {
    if (value === undefined || value === null) continue
    // 在别名归一和覆盖前逐项过滤，包含嵌套的缓存、推理等明细。积分允许小数。
    if (key.endsWith('_tokens')) {
      if (validTokenCount(value) === undefined) continue
    } else if (typeof value === 'number' && !Number.isFinite(value)) continue
    out[key] = isRecord(value) ? mergeDetails(out[key], value) : value
  }
  return out
}

/** 先逐个检查命中别名，避免一个越界值遮住同帧或上一帧的合法值。 */
function filterUsageDetails(usage: Record<string, unknown>, input?: number, allowNativeRead = false): void {
  const checkReads = (fields: Record<string, unknown>) => {
    if (input === undefined) return
    for (const key of CACHE_READ_FIELDS) {
      if (allowNativeRead && fields === usage && key === 'cache_read_input_tokens') continue
      if (typeof fields[key] === 'number' && fields[key] > input) delete fields[key]
    }
  }
  checkReads(usage)
  // 仅含非法计数的空明细不能把已有的有效快照切换到另一个别名。
  for (const keys of DETAIL_ALIASES) {
    for (const key of keys) {
      const details = usage[key]
      if (keys === INPUT_DETAILS && isRecord(details)) checkReads(details)
      if (!isRecord(details) || Object.keys(details).length === 0) delete usage[key]
    }
  }
}

/** 出站只过滤无效字段，保留原协议的字段名。 */
function cleanUsageFrame(raw: Record<string, unknown>, previous?: Record<string, unknown>): Record<string, unknown> {
  const out = mergeDetails(undefined, raw)
  const source = inputTokenCount(out) === undefined ? previous : out
  // Anthropic 原生输入只计未命中，不能用它限制单列的缓存读取。
  const native = source && hasNativeCache(source) && !inputIncludesCache(source)
  // 裸 input_tokens 先到时，仅放行后补的原生读取。两帧中已有含缓存证据时仍检查上限。
  const lateRead = source === previous && previous?.input_tokens !== undefined && out.cache_read_input_tokens !== undefined
    && !inputIncludesCache(previous) && !inputIncludesCache(out)
    && !CACHE_READ_FIELDS.some(key => key !== 'cache_read_input_tokens'
      && (previous[key] !== undefined || out[key] !== undefined))
  filterUsageDetails(out, source && !native ? inputTokenCount(source) : undefined, lateRead)
  for (const key of ['credit', 'credits']) {
    if (finiteCount(out[key]) === undefined) delete out[key]
  }
  return out
}

/** 单帧先消除别名冲突。双写时 Chat 字段优先，互补的明细子字段都保留。 */
function normalizeAliases(out: Record<string, unknown>): Record<string, unknown> {
  if (out.credits !== undefined) out.credit = out.credits = out.credit ?? out.credits
  for (const [chat, alt] of TOKEN_ALIASES) {
    if (out[chat] !== undefined && out[alt] !== undefined) out[alt] = out[chat]
  }
  for (const [chat, alt] of DETAIL_ALIASES) {
    if (out[chat] && out[alt]) {
      out[chat] = mergeDetails(out[alt], out[chat])
      delete out[alt]
    }
  }
  return out
}

export function normalizeUsageAliases(raw: Record<string, unknown>): Record<string, unknown> {
  return normalizeAliases(cleanUsageFrame(raw))
}

/**
 * 段内按字段合并用量，后帧只更新明确上报的有效计数。
 * 积分尾帧保留先前的输入、输出和推理明细。
 */
export function mergeUsageObjects(prev: unknown, next: Record<string, unknown>): Record<string, unknown>
export function mergeUsageObjects(prev: unknown, next: unknown): unknown
export function mergeUsageObjects(prev: unknown, next: unknown): unknown {
  if (!isRecord(next)) return prev !== undefined ? prev : next
  return mergeUsageFrame(prev, next).usage
}

/** 直出流只发送本帧有效字段，记账和协议转换使用同一份补报合并后的快照。 */
export function mergeUsageFrame(prev: unknown, next: Record<string, unknown>) {
  const base = isRecord(prev) ? normalizeUsageAliases(prev) : {}
  const frame = cleanUsageFrame(next, base)
  const patch = normalizeAliases({ ...frame })
  alignInputUsage(base, patch)
  // 明细可早于输入到达。输入首次出现或更新时，也检查之前留存的命中。
  const input = inputTokenCount(patch)
  if (input !== undefined && (inputIncludesCache(base) || inputIncludesCache(patch))) {
    filterUsageDetails(base, input)
  }
  for (const [chat, alt] of TOKEN_ALIASES) {
    if (patch[chat] !== undefined || patch[alt] !== undefined) {
      delete base[chat]
      delete base[alt]
    }
  }
  // 明细可独立分帧，切换字段名时先把旧明细移到新键，再逐字段覆盖。
  for (const [chat, alt] of DETAIL_ALIASES) {
    const key = patch[chat] !== undefined ? chat : alt
    const other = key === chat ? alt : chat
    if (patch[key] !== undefined && base[other] !== undefined) {
      base[key] = base[other]
      delete base[other]
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    base[key] = isRecord(value) && isRecord(base[key]) ? mergeDetails(base[key], value) : value
  }
  syncUsageAliases(base, patch)
  // 单帧保留原始口径。后续同值重报不能覆盖包含额外计费项的权威总量。
  if (isRecord(prev) && patch.total_tokens === undefined) {
    if (inputTokenCount(base) !== inputTokenCount(prev) || outputTokenCount(base) !== outputTokenCount(prev)) {
      updateUsageTotal(base)
    }
  }
  return { usage: base, frame }
}

export function aggregateSse(
  rawSse: string,
  meta: { model: string; now: number },
): AggregatedCompletion {
  const result: AggregatedCompletion = {
    id: '',
    object: 'chat.completion',
    created: Math.floor(meta.now / 1000),
    model: meta.model,
    choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: null }],
  }

  let content = ''
  let reasoning = ''
  /**
   * 拒答正文（`delta.refusal`）。
   *
   * ## 🔴 为什么必须在这里累积（2026-10-21 审查发现的「修了等于没修」）
   *
   * `isEmptyAssistantTurn` 早就把「有 `refusal`」写成了「不是空响应」的判据
   * （注释还写着「拒答也是产出」），但**本函数从不累积它** ——
   * 而 `AggregatedCompletion` **只由本函数生产** ⇒ 那条判据永远拿不到非空值。
   *
   * 于是修复前后的**可观察行为完全一致**：上游只回一句拒答
   * `data: {"choices":[{"index":0,"delta":{"refusal":"我不能协助这个请求。"}}]}`
   * ⇒ 聚合出 `{content:''}` ⇒ `nonStreamingResponse` 判「空响应」⇒ **502**，
   * 用户看到「上游返回了空响应…」，而真相是**模型明确拒答了**（这是合法产出）。
   *
   * ⚠️ 更刺眼的是**流式路径根本没这个问题**：`normalizeFrame` 只删「空值」，
   * 非空 `refusal` 原样透传 ⇒ 同一个响应「流式能看、非流式报 502」。
   * 又是本项目最主要的缺陷形态：**同一概念两条路径口径漂移**。
   */
  let refusal = ''
  /**
   * 旧式函数调用（`delta.function_call`，与 `tool_calls` 并存的废弃形态）。
   *
   * 同上：判据已在判它，生产者此前没有 ⇒ 纯 `function_call` 的响应同样被判空 ⇒ 502。
   */
  let functionCall: { id?: string; name: string; arguments: string } | undefined
  const readToolCalls = createToolCallReader()
  const toolsBySlot = new Map<number, { upstreamIndex?: number; id: string; function: { name: string; arguments: string } }>()
  const choice = result.choices[0]
  if (choice === undefined) return result

  for (const parsed of chatFramesFromText(rawSse)) {
    if (parsed.kind !== 'chunk') break
    const frame = parsed.chunk

    // 顶层 id 取最新非空值；usage 做字段级浅合并，防止尾帧 { credit } 覆盖前一帧 token
    if (typeof frame['id'] === 'string' && frame['id'] !== '') result.id = frame['id']
    if (frame['usage'] !== undefined && frame['usage'] !== null) {
      result.usage = mergeUsageObjects(result.usage, frame['usage'])
    }

    const choices = frame['choices']
    if (!Array.isArray(choices)) continue
    for (const c of choices) {
      if (c === null || typeof c !== 'object') continue
      const ch = c as Record<string, unknown>
      const delta = ch['delta']
      if (delta !== null && typeof delta === 'object') {
        const d = delta as Record<string, unknown>
        if (typeof d['content'] === 'string') content += d['content']
        if (typeof d['reasoning_content'] === 'string' && d['reasoning_content'] !== '') {
          reasoning += d['reasoning_content']
        } else if (typeof d['reasoning'] === 'string' && d['reasoning'] !== '') {
          reasoning += d['reasoning']
        }
        // ⚠️ `refusal` 也是**分片**到达的（拒答同样是逐 token 生成），必须拼接 ——
        // 只取最后一片会把拒答截成半句，客户端看到的是一句没说完的话。
        if (typeof d['refusal'] === 'string') refusal += d['refusal']
        const fragments = readToolCalls(d)
        if (fragments !== undefined) {
          for (const part of fragments) {
            if (part.legacy) {
              functionCall ??= { name: part.name, arguments: '' }
              if (part.id) functionCall.id = part.id
              functionCall.arguments += part.args
              continue
            }
            let slot = toolsBySlot.get(part.index)
            if (slot === undefined) {
              slot = { upstreamIndex: part.upstreamIndex, id: '', function: { name: part.name, arguments: '' } }
              toolsBySlot.set(part.index, slot)
            }
            if (part.id) slot.id = part.id
            slot.function.arguments += part.args
          }
        }
      }
      const fr = ch['finish_reason']
      if (typeof fr === 'string' && fr !== '') choice.finish_reason = fr
    }
  }

  choice.message.content = reasoning !== '' ? stripReasoningEchoPrefix(reasoning, content) : content
  if (reasoning !== '') choice.message.reasoning_content = reasoning
  // 只为已命名的调用分配输出下标。上游下标可能不连续，直接写入数组会序列化出 null。
  const entries = [...toolsBySlot.values()]
  // 混有无索引工具时保留命名顺序，与两个流式转换器的开块次序一致。
  if (entries.every((slot) => slot.upstreamIndex !== undefined)) {
    entries.sort((a, b) => a.upstreamIndex! - b.upstreamIndex!)
  }
  const toolCalls = entries.map((slot, index) => ({ index, type: 'function', id: slot.id, function: slot.function }))
  if (toolCalls.length > 0) choice.message.tool_calls = toolCalls
  // ⚠️ 只在**真拿到值**时才挂字段（与 `normalizeFrame` 对 delta 的同一口径：
  // 「字段存在」本身就是客户端的判断依据，空值比没有更坏）。
  //
  // 反过来说：`function_call: {}` 这种**空壳**不能当成「有产出」——
  // 若上游每帧都带一个空对象（buddy 就爱发 `"function_call":null` 这类占位），
  // 挂上去会让「上游什么都没给」被判成「有内容」⇒ 静默 200 空答案，
  // 与本缺陷正好相反的假阴性（同样违反「失败必须显式」）。
  if (refusal !== '') choice.message.refusal = refusal
  if (functionCall !== undefined) choice.message.function_call = functionCall
  // ⚠️ 流里没给 finish_reason 时**不能编造** —— 但也不能留 null 让客户端困惑。
  // 有 tool_calls 说明是工具调用，否则按正常结束。
  if (choice.finish_reason === null) {
    choice.finish_reason = toolCalls.length > 0 ? 'tool_calls' : 'stop'
  }
  if (result.id === '') result.id = `chatcmpl-${Math.random().toString(36).slice(2, 15)}`
  return result
}
