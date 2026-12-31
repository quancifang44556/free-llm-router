/** SSE 分帧与上游 reader 的生命周期。仅依赖 Web Streams 和 Encoding API。 */

export interface SseFrame {
  event?: string
  data: string
  done: boolean
}

/** SSE 字段值只去掉冒号后的一个可选空格，保留多行 data 的原始缩进。 */
function fieldValue(line: string, start: number): string {
  return line.slice(line[start] === ' ' ? start + 1 : start)
}

function dataField(line: string): string | undefined {
  if (line.startsWith('data:')) return fieldValue(line, 5)
  if (line === 'data') return ''
  return undefined
}

function isDone(data: string): boolean {
  return data.trim() === '[DONE]'
}

/**
 * 每条流（续写时每段）各用一个实例。空行提交事件，EOF 还要提交未换行的最后一行。
 * 注释不参与分帧，只有需要保活透传的调用方才接收它。
 */
export class SseParser {
  private readonly decoder = new TextDecoder()
  private readonly partial: string[] = []
  private readonly data: string[] = []
  private event?: string
  private bareJson = false

  // 已确认是 SSE 时只允许 data 字段提供正文，避免把事件里的裸诊断 JSON 当作错误帧。
  constructor(private readonly onComment?: (line: string) => void, private readonly allowBareJson = true) {}

  push(chunk: Uint8Array | string): IterableIterator<SseFrame> {
    return this.consume(typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true }))
  }

  *finish(): IterableIterator<SseFrame> {
    // 补齐行结束符后再提交事件，兼容没有换行和只有一个换行的尾帧。
    yield* this.consume(this.decoder.decode() + '\n')
    const tail = this.dispatch()
    if (tail !== undefined) yield tail
  }

  private *consume(text: string): IterableIterator<SseFrame> {
    let start = 0
    for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', start)) {
      let line = text.slice(start, nl)
      start = nl + 1
      // 跨包长行只在换行时合并一次，不反复扫描已有前缀。
      if (this.partial.length > 0) {
        this.partial.push(line)
        line = this.partial.join('')
        this.partial.length = 0
      }
      const frame = this.line(line)
      if (frame !== undefined) yield frame
    }
    if (start < text.length) this.partial.push(text.slice(start))
  }

  private line(raw: string): SseFrame | undefined {
    const line = (raw.endsWith('\r') ? raw.slice(0, -1) : raw).trimStart()
    if (this.bareJson) {
      this.data.push(line)
    } else if (line === '') {
      return this.dispatch()
    } else if (line.startsWith(':')) {
      this.onComment?.(line.trimEnd())
    } else if (line.startsWith('event:') || line === 'event') {
      this.event = fieldValue(line, 6)
    } else if (this.allowBareJson && this.data.length === 0 && line.startsWith('{')) {
      // 部分上游用 HTTP 200 返回整个 JSON 错误对象（可能带缩进和空行）。
      this.bareJson = true
      this.data.push(line)
    } else {
      const data = dataField(line)
      if (data !== undefined) this.data.push(data)
    }
    return undefined
  }

  private dispatch(): SseFrame | undefined {
    const event = this.event
    this.event = undefined
    this.bareJson = false
    if (this.data.length === 0) return
    const data = this.data.join('\n')
    this.data.length = 0
    return { event, data, done: isDone(data) }
  }
}

/** 一帧的解析结果。 */
export type FrameKind = 'chunk' | 'done' | 'error' | 'ignore'

export interface ParsedFrame {
  kind: FrameKind
  /** `data:` 后面的原始 JSON 文本（`kind==='chunk'` 时）。 */
  data?: string
  /** 错误说明（`kind==='error'` 时）。 */
  error?: string
}

/** 单行接口也供 server.ts 等逐行透传的调用方使用，避免在此处解析整个 JSON。 */
export function parseSseLine(line: string): ParsedFrame {
  const data = dataField(line.trimStart())?.trim()
  if (data === undefined || data === '') return { kind: 'ignore' }
  if (isDone(data)) return { kind: 'done' }
  if (!data.startsWith('{')) return { kind: 'error', error: unexpectedData(data) }
  return { kind: 'chunk', data }
}

function unexpectedData(data: string): string {
  return `非预期的 SSE 数据帧（不是 JSON 对象）：${data.slice(0, 160)}`
}

/**
 * 判断一个已解析的 chunk 是否是**错误帧**。
 *
 * ## 为什么必须显式识别
 *
 * Go 侧记录了多个「没有任何报错就中断」的真实缺陷，全部源于解析器不认错误帧：
 * - 网关形态错误帧 `{stackTrace:[...], message, statusCodeValue:400}`
 *   —— **既没有 `code` 也没有 `error`、也没有 `choices`**；
 * - 上游直接回 JSON（完全没有 `data:` 帧）。
 *
 * 若不识别，客户端会看到「干净地停止、无任何报错」—— 这正是最糟的失败形态。
 *
 * @returns 错误说明，或 undefined（不是错误帧）
 */
export function detectErrorFrame(chunk: Record<string, unknown>): string | undefined {
  // 形态 1：OpenAI 标准错误
  const err = chunk.error
  if (err !== null && typeof err === 'object') {
    const e = err as Record<string, unknown>
    const msg = typeof e.message === 'string' ? e.message : JSON.stringify(e).slice(0, 200)
    return msg
  }

  // 形态 2：业务码非 0（同时兼容数字码与字符串码如 Loomy 的 "100002"，及 msg/desc/message）
  const code = chunk.code
  const isNumErr = typeof code === 'number' && code !== 0
  const isStrErr = typeof code === 'string' && code.trim() !== '' && code.trim() !== '0' && !/^0+$/.test(code.trim())
  if (isNumErr || isStrErr) {
    const msg = typeof chunk.msg === 'string' && chunk.msg !== ''
      ? chunk.msg
      : (typeof chunk.desc === 'string' && chunk.desc !== ''
        ? chunk.desc
        : (typeof chunk.message === 'string' ? chunk.message : ''))
    return `上游业务错误 code=${String(code)}${msg === '' ? '' : ` msg=${msg}`}`
  }

  // 形态 3：网关形态（statusCodeValue / stackTrace）—— 最容易被漏掉的一类
  const statusCodeValue = chunk.statusCodeValue
  if (typeof statusCodeValue === 'number' && statusCodeValue >= 400) {
    const msg = typeof chunk.message === 'string' ? chunk.message : '网关错误'
    return `${msg}（statusCodeValue=${statusCodeValue}）`
  }
  if (Array.isArray(chunk.stackTrace) && chunk.choices === undefined) {
    const msg = typeof chunk.message === 'string' ? chunk.message : '上游返回了堆栈信息'
    return msg
  }

  // 形态 4：华为云风格 `{error_code, error_msg}`（CodeArts 在用）。
  //
  // ⚠️ 实测踩到：CodeArts 模型名不对时上游回的是
  // `{"text":"[DONE]","error_code":"InferHub.002002009.404",
  //   "error_msg":"The model is not registered, please request other model"}`
  // —— 这一帧**既没有 `error`、也没有 `code`**（它是 `error_code`），
  // 于是被当成普通帧丢掉，最终给客户端一个 **`content:''` + `finish_reason:'stop'`
  // 的空回答**。用户看到的是「模型返回了空」，完全看不出是模型名错了。
  //
  // 这类「静默空回答」比报错更糟：用户会以为模型不行，而不是自己选错了模型。
  const errorCode = chunk.error_code
  if ((typeof errorCode === 'string' && errorCode !== '') || (typeof errorCode === 'number' && errorCode !== 0)) {
    const msg = typeof chunk.error_msg === 'string' ? chunk.error_msg : ''
    return `上游错误 ${errorCode}${msg === '' ? '' : `：${msg}`}`
  }

  // 形态 5：既没有 choices 也没有已知错误字段 —— 可疑但可能是 usage 帧
  return undefined
}

export type ChatFrame =
  | { kind: 'chunk'; data: string; chunk: Record<string, unknown> }
  | { kind: 'error'; error: string; data?: string; chunk?: Record<string, unknown> }
  | { kind: 'done' }

function parseChatData(data: string, event?: string): ChatFrame {
  if (!data.startsWith('{')) {
    return { kind: 'error', error: event === 'error' ? data : unexpectedData(data) }
  }

  let chunk: Record<string, unknown>
  try {
    chunk = JSON.parse(data) as Record<string, unknown>
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause
    return { kind: 'error', error: `上游 SSE 数据帧 JSON 无效：${cause.message}` }
  }

  // 续写层输出的是单行 OpenAI SSE，不能把原始 JSON 内的换行写成无前缀的行。
  const payload = data.includes('\n') ? JSON.stringify(chunk) : data
  const error = detectErrorFrame(chunk)
  if (error !== undefined) return { kind: 'error', error, data: payload, chunk }
  if (event === 'error') {
    return { kind: 'error', error: typeof chunk.message === 'string' ? chunk.message : data, chunk }
  }
  return { kind: 'chunk', chunk, data: payload }
}

export function* chatFrames(events: Iterable<SseFrame>): IterableIterator<ChatFrame> {
  for (const { event, data, done } of events) {
    const payload = data.trim()
    if (payload === '') continue
    // 兼容省略事件间空行、每行独立发送一个完整 JSON 对象的 Chat 上游。
    const parts = payload.includes('\n') ? payload.split(/(?<=\})[ \t]*\n[ \t]*(?=\{|\[DONE\])/u) : [payload]
    for (const part of parts) {
      const frame: ChatFrame = done || (parts.length > 1 && isDone(part))
        ? { kind: 'done' }
        : parseChatData(part, event)
      yield frame
      if (frame.kind !== 'chunk') return
    }
  }
}

export function* chatFramesFromText(raw: string): IterableIterator<ChatFrame> {
  const parser = new SseParser()
  yield* chatFrames(parser.push(raw))
  yield* chatFrames(parser.finish())
}

/**
 * 已有主错误或中止原因时，清理失败只作诊断。Web Streams 在流已出错时
 * 会用同一个错误拒绝 cancel()，这种情况无需重复报告。
 */
export async function cancelAfterError(
  source: { cancel(reason: unknown): Promise<void> },
  reason: unknown,
): Promise<void> {
  try {
    await source.cancel(reason)
  } catch (cancelError) {
    if (cancelError !== reason) console.warn('[sse] 清理上游流时取消失败', cancelError)
  }
}

/** 每次只允许一个读取者。正常 EOF、读失败、调用方取消都在这里归还锁。 */
export class StreamReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private state: 'open' | 'eof' | 'cancelled' = 'open'

  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader()
  }

  async read(): Promise<ReadableStreamReadResult<Uint8Array>> {
    // 首帧预读可能已经读到 EOF 并释放锁。回放缓存后仍应返回正常的结束信号。
    if (this.state === 'eof') return { done: true, value: undefined }
    try {
      const result = await this.reader.read()
      if (result.done && this.state === 'open') {
        this.state = 'eof'
        this.reader.releaseLock()
      }
      return result
    } catch (error) {
      await cancelAfterError(this, error)
      throw error
    }
  }

  /** 主动取消的失败由调用方接收。reader.cancel 已同步结束挂起的 read，无需持锁等待网络清理。 */
  async cancel(reason?: unknown): Promise<void> {
    const previous = this.state
    this.state = 'cancelled'
    if (previous !== 'open') return
    try {
      return this.reader.cancel(reason)
    } finally {
      this.reader.releaseLock()
    }
  }

  /** 每次只读一个字节块，供 pull 和续写循环共用。返回 false 表示已到终态。 */
  async readFrames(parser: SseParser, consume: (frame: ChatFrame) => void): Promise<boolean> {
    const result = await this.read()
    // 取消与已兑现的 read() 可能在同一轮微任务中到达，不能把取消当成 EOF 冲刷。
    if (this.state === 'cancelled') return false
    try {
      const events = result.done ? parser.finish() : parser.push(result.value)
      for (const frame of chatFrames(events)) {
        consume(frame)
        if (frame.kind !== 'chunk') {
          // 终帧已交付，立即释放锁。tee 的取消可能要等另一分支，清理失败也不能改写终态。
          void cancelAfterError(this, frame.kind === 'error' ? frame.error : undefined)
          return false
        }
      }
      return !result.done
    } catch (error) {
      await cancelAfterError(this, error)
      throw error
    }
  }
}
