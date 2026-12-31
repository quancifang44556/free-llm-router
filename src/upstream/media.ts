/**
 * 国际版（workbuddy.ai）的**媒体生成**与**联网检索**能力。
 *
 * ## 🔴 为什么只走「国际版」
 *
 * 2026-11-05 用池内真实账号实测，两套 realm 的权限**完全不同**：
 *
 * | 能力 | 国内（buddy / www.workbuddy.cn） | 国际（workbuddy / www.workbuddy.ai） |
 * |---|---|---|
 * | `/agenttool/v1/search` | **401**（APISIX 网关层直接拒） | ✅ 200 真实结果 |
 * | `/agenttool/v1/webfetch` | **401** | ✅ 200 markdown 正文 |
 * | `/v2/images/generations` | **401** | ✅ 200 出图（实测 9s、credit 0.03） |
 * | `/v2/chat/busy` | ✅ 200 | **404**（国际版没有这条路由） |
 *
 * ⚠️ **这是我在这次实现里踩过的坑，写下来防重犯**：
 * 我第一次用**国内账号**探测，拿到 401 就断定「上游不支持」—— 结论是**错的**。
 * 同一组请求头，换国际账号就是 200。
 * ⇒ 教训：**权限类问题必须每个 realm 各测一次**，不能拿一个号的结果代表全部。
 *
 * ⚠️ 还有第二个坑：域名。`agenttool` 与 `images` 挂在 **`www.workbuddy.ai`**
 * 而不是 `copilot.tencent.com`（chat 域）。用错域会得到 `404 Route Not Found`。
 *
 * ⚠️ **第三个坑（本文件第一版就踩了）**：`resolveUpstream(env).web` 的默认值是
 * **国内域名 `www.workbuddy.cn`**（见 `env.ts` 的 `DEFAULT_UPSTREAM`）。
 * 直接用它会对国内域发请求 ⇒ 401。国际版必须写死 `www.workbuddy.ai`，
 * 只有需要调试时才允许环境变量覆盖。
 */
import { resolveUpstream, type Env } from '../env.js'
import { callUpstream, classify, isChallengePage, UpstreamError } from './client.js'
import { readTextCapped } from '../gateway/body.js'
import { resolveDeviceToken } from './device-token.js'
import { clientIdentityHeaders, DESKTOP_VERSION, desktopHeaders, desktopUserAgent, randomHex32 } from './headers.js'

/** 国际版 web 域（**固定**，不跟随 `UPSTREAM_WEB_BASE`）。 */
export const INTl_WEB_BASE = 'https://www.workbuddy.ai'

/** 国内版 web 域默认基址（CN `/v2/videos/*` 默认入口）。 */
export const CN_WEB_BASE = 'https://www.workbuddy.cn'

/** 国内版 agenttool 域（`copilot.tencent.com`，挂载搜索、抓取与图像兼容入口）。 */
export const CN_AGENT_TOOL_BASE = 'https://copilot.tencent.com'

/** 媒体生成 / 检索用的模型（国际版与国内版 `/v3/config` 实测下发）。 */
export const INTl_IMAGE_MODEL = 'hy-image-3.5'
export const INTl_VIDEO_MODEL = 'kling-video-v3'
export const CN_VIDEO_MODEL = 'minimax-video-h3'

/** 国内版图像模型（文生图 hunyuan-image-alpha / hunyuan-image-v3.0-art，改图 hunyuan-image-alpha-edit）。 */
export const CN_IMAGE_MODEL = 'hunyuan-image-alpha'
export const CN_IMAGE_V3_MODEL = 'hunyuan-image-v3.0-art'
export const CN_IMAGE_EDIT_MODEL = 'hunyuan-image-alpha-edit'

export type MediaRealm = 'cn' | 'global'
export type ImageRealm = MediaRealm

export interface ParsedImageModel {
  realm?: MediaRealm
  model: string
}

export interface ParsedVideoModel {
  realm?: MediaRealm
  model: string
}

/**
 * 剥离图像模型名上的 realm / provider 前缀。
 * 支持 `cn:hunyuan-image-alpha`、`global:hy-image-3.5`、`workbuddy/hy-image-3.5`、`buddy/hunyuan-image-alpha`。
 */
export function parseImageModelPrefix(raw: string): ParsedImageModel {
  const trimmed = raw.trim()
  const colon = /^(cn|global):(.+)$/i.exec(trimmed)
  if (colon !== null) {
    return { realm: (colon[1] ?? '').toLowerCase() as MediaRealm, model: (colon[2] ?? '').trim() }
  }
  const slash = /^(buddy|workbuddy)\/(.+)$/i.exec(trimmed)
  if (slash !== null) {
    return {
      realm: (slash[1] ?? '').toLowerCase() === 'buddy' ? 'cn' : 'global',
      model: (slash[2] ?? '').trim(),
    }
  }
  return { model: trimmed }
}

/**
 * 剥离视频模型名上的 realm / provider 前缀。
 * 支持 `cn:minimax-video-h3`、`global:kling-video-v3`、`buddy/kling-video-v3`、`workbuddy/pixverse-video-v7`。
 */
export function parseVideoModelPrefix(raw: string): ParsedVideoModel {
  return parseImageModelPrefix(raw)
}

/** 已知图像模型 → 实测有路由的域；未知模型返回 undefined（由调用方按前缀/默认域决定）。 */
export function imageModelRealm(model: string): MediaRealm | undefined {
  const m = model.trim().toLowerCase()
  if (m === '') return undefined
  if (
    m === CN_IMAGE_MODEL
    || m === CN_IMAGE_V3_MODEL
    || m === CN_IMAGE_EDIT_MODEL
    || m.startsWith('hunyuan-image')
  ) {
    return 'cn'
  }
  if (
    m === INTl_IMAGE_MODEL
    || m.startsWith('hy-image')
    || m.startsWith('minimax-image')
    || m.startsWith('kling-image')
    || m.startsWith('custom-model-happywan')
  ) {
    return 'global'
  }
  return undefined
}

/**
 * 已知视频模型 → 专属域（`kling-video-v3` 与 `minimax-video-h3` 双域均有，返回 undefined 由调用方选域）。
 */
export function videoModelRealm(model: string): MediaRealm | undefined {
  const m = model.trim().toLowerCase()
  if (m === '') return undefined
  if (m === 'kling-video-v3' || m === 'minimax-video-h3') return undefined
  if (
    m.startsWith('kling-video-v4')
    || m.startsWith('pixverse-video-')
    || m === 'minimax-video-h3-lite'
    || m === 'minimax-video-h3-highspeed'
  ) {
    return 'global'
  }
  return undefined
}

export function defaultImageModelForRealm(realm: MediaRealm, edit: boolean): string {
  if (realm === 'cn') return edit ? CN_IMAGE_EDIT_MODEL : CN_IMAGE_V3_MODEL
  return INTl_IMAGE_MODEL
}

export function defaultVideoModelForRealm(realm: MediaRealm): string {
  return realm === 'cn' ? CN_VIDEO_MODEL : INTl_VIDEO_MODEL
}

export const IMAGE_DEFAULT_SIZE = '1024x1024'
/** 上游图像总像素上限（参考实测 2048×2048 通过，2560×2560 被拒且不降级）。 */
export const IMAGE_MAX_PIXELS = 4 * 1024 * 1024

export type ImageSizeCheck =
  | { ok: true; size: string }
  | { ok: false; message: string }

export function normalizeImageSize(raw?: string): ImageSizeCheck {
  const text = (raw ?? '').trim()
  const effective = text === '' || text.toLowerCase() === 'auto' ? IMAGE_DEFAULT_SIZE : text
  const m = /^(\d{2,5})\s*[xX×*]\s*(\d{2,5})$/.exec(effective)
  if (m === null) {
    return { ok: false, message: `size 必须写成「宽x高」，例如 1024x1024、1536x1024、1024x1536（给定 ${JSON.stringify(raw ?? '')}）` }
  }
  const width = Number(m[1])
  const height = Number(m[2])
  if (width < 16 || height < 16) {
    return { ok: false, message: `size 的宽高都必须大于 16 像素（给定 ${effective}）` }
  }
  if (width * height > IMAGE_MAX_PIXELS) {
    return {
      ok: false,
      message: `size ${width}x${height} 超过总像素上限 ${IMAGE_MAX_PIXELS}（约 4.19MP）；2048x2048、2048x1536、2560x1440 等在上限内，2560x2560 会被上游直接拒绝`,
    }
  }
  return { ok: true, size: `${width}x${height}` }
}

export type ImageCountCheck = { ok: true; n: number } | { ok: false; message: string }

/** 上游一次只出一张图；n>1 静默少给比明确拒绝更糟。 */
export function normalizeImageCount(raw: unknown): ImageCountCheck {
  if (raw === undefined || raw === null || raw === '') return { ok: true, n: 1 }
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    return { ok: false, message: 'n 必须是大于等于 1 的整数' }
  }
  if (n > 1) {
    return {
      ok: false,
      message: '上游一次只生成一张图，n 只支持 1；需要多张请分多次请求（每次都会真实扣减积分）',
    }
  }
  return { ok: true, n }
}

export class ImageRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ImageRequestError'
  }
}

/**
 * 目标网页抓取失败（非账号故障，例如目标站反爬/Cloudflare 盾/空正文）。
 * 调用方据此跳过账号惩罚与熔断，避免目标站拦截拖垮健康账号。
 */
export class FetchTargetError extends UpstreamError {
  constructor(input: { httpStatus: number; code?: number; message: string; detail: string }) {
    super({
      kind: 'unknown',
      httpStatus: input.httpStatus,
      code: input.code,
      message: input.message,
      detail: input.detail,
    })
    this.name = 'FetchTargetError'
  }
}

/**
 * 媒体能力是否可用（2026-12 实测国内版与国际版均已开放图像与视频生成）。
 */
export function mediaCapable(realm: string): boolean {
  return realm === 'global' || realm === 'cn'
}

/**
 * 搜索与抓取能力是否可用（国内版与国际版均支持，国内站需补齐官方 IDE 桌面头）。
 */
export function webToolCapable(realm: string): boolean {
  return realm === 'global' || realm === 'cn'
}

/** 单张生图结果（OpenAI Images 的 data 项；url 与 b64_json 至少有一个）。 */
export interface GeneratedImageItem {
  url: string
  b64_json?: string
  size?: string
  revised_prompt?: string
}

/** 生图结果（上游 `data` 原样透传，我们只补一层错误语义）。 */
export interface ImageGenResult {
  created: number
  images: GeneratedImageItem[]
  /** 本次消耗的积分（上游 `usage.credit`；未知时 undefined）。 */
  credit: number | undefined
}

/** 联网检索结果（满足 DSH Search API 契约）。 */
export interface SearchResult {
  query: string
  results: Array<{ title: string; url: string; snippet: string; date: string | null }>
  total: number | undefined
}

/** 空 URL 答案卡片改写的基础检索地址（对齐 workbuddy2api-panel d2708ca）。 */
export const CARD_SEARCH_BASE = 'https://cn.bing.com/search?q='

/** 网页抓取结果（满足 DSH Fetch API 契约）。 */
export interface FetchResult {
  url: string
  title: string
  content: string
}

function agentToolTraceparent(): string {
  const buf = new Uint8Array(24)
  crypto.getRandomValues(buf)
  const hex = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
  return `00-${hex.slice(0, 32)}-${hex.slice(32)}-01`
}

export function buildCnAgentToolHeaders(uid: string, accessToken: string, enterpriseId?: string): Record<string, string> {
  const cleanUid = uid.replace(/^buddy:|^workbuddy:/, '')
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/plain, */*',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': desktopUserAgent('cn'),
    'X-Requested-With': 'XMLHttpRequest',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': DESKTOP_VERSION,
    ...clientIdentityHeaders('cn'),
    'X-Private-Data': 'true',
    'X-Codebuddy-Request': '1',
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Type': 'main',
    'X-Product': 'SaaS',
    'X-User-Id': cleanUid,
  }
  if (enterpriseId) {
    headers['X-Tenant-Id'] = enterpriseId
    headers['X-Enterprise-Id'] = enterpriseId
  } else {
    headers['X-No-Enterprise-Id'] = '1'
  }
  headers['traceparent'] = agentToolTraceparent()
  const deviceToken = resolveDeviceToken({ realm: 'cn', uid: cleanUid })
  if (deviceToken) headers['X-Device-Token'] = deviceToken
  return headers
}

/** 构造视频接口（`/v2/videos/*`）官方会话头族，保持不附加 `X-Codebuddy-Request` / `X-No-Enterprise-Id`。 */
function buildVideoHeaders(
  ctx: {
    uid: string
    accessToken: string
    realm?: string
    conversationId?: string
  },
  endpointBase: string,
): Record<string, string> {
  const realm: MediaRealm = ctx.realm === 'cn' ? 'cn' : 'global'
  const base = desktopHeaders({
    uid: ctx.uid.replace(/^buddy:|^workbuddy:/, ''),
    accessToken: ctx.accessToken,
    realm,
  })
  const convId = ctx.conversationId && ctx.conversationId.trim() !== '' ? ctx.conversationId.trim() : crypto.randomUUID()
  const reqHex = randomHex32()
  const msgHex = randomHex32()
  let domain = realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn'
  try {
    domain = new URL(endpointBase).hostname
  } catch {
    /* 保留默认域 */
  }
  return {
    ...base,
    'X-Domain': domain,
    'X-Conversation-ID': convId,
    'X-Conversation-Request-ID': reqHex,
    'X-Root-Request-ID': reqHex,
    'X-Conversation-Message-ID': msgHex,
    'X-Request-ID': msgHex,
    'X-Agent-Intent': 'craft',
    'X-Agent-Type': 'main',
  }
}

/**
 * 通用「媒体 / 工具」族请求：支持国际版与国内版。
 * - CN `/v2/videos/*` 走 `resolveUpstream(env).web`（默认 `https://www.workbuddy.cn`）+ `buildVideoHeaders`
 *   （严禁附加 `X-Codebuddy-Request` 等多余头，实测会在 CN APISIX 触发 401）；
 * - 国际 `/v2/videos/*` 走 `INTl_WEB_BASE` + `buildVideoHeaders`；
 * - CN 图像/搜索/抓取继续走 `CN_AGENT_TOOL_BASE` + `buildCnAgentToolHeaders`。
 */
async function mediaCall<T = unknown>(
  ctx: {
    uid: string
    accessToken: string
    realm?: string
    enterpriseId?: string
    conversationId?: string
    signal?: AbortSignal
  },
  env: Env,
  path: string,
  body: unknown,
  timeoutMs = 120_000,
): Promise<{ data: T; raw: string; credit: number | undefined }> {
  const isCn = ctx.realm === 'cn'
  const isCnVideo = isCn && path.startsWith('/v2/videos/')
  const isVideo = path.startsWith('/v2/videos/')
  const endpointBase = isCnVideo
    ? resolveUpstream(env).web
    : isVideo
      ? INTl_WEB_BASE
      : isCn
        ? CN_AGENT_TOOL_BASE
        : INTl_WEB_BASE
  const headers = isVideo
    ? buildVideoHeaders(ctx, endpointBase)
    : isCn
      ? buildCnAgentToolHeaders(ctx.uid, ctx.accessToken, ctx.enterpriseId)
      : desktopHeaders({ uid: ctx.uid.replace(/^workbuddy:/, ''), accessToken: ctx.accessToken, realm: 'global' })
  const res = await callUpstream({
    method: 'POST',
    url: `${endpointBase}${path}`,
    headers,
    body: JSON.stringify(body),
    timeoutMs,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  })

  if (!res.ok) {
    const c = classify(res.httpStatus, res.raw)
    throw new UpstreamError({
      kind: c.kind,
      httpStatus: res.httpStatus,
      code: c.code,
      message: `${path} 失败（${c.kind}）：${c.msg || res.raw.slice(0, 200)}`,
      detail: res.raw.slice(0, 600), raw: res.raw,
    })
  }

  const envelope = res.envelope as { code?: unknown; msg?: unknown; data?: unknown } | undefined
  const code = envelope?.code
  if (code !== undefined && code !== 0) {
    // HTTP 200 也可能带非 0 业务码（6004 限流 / 14018 额度耗尽 / 14401 无路由等），
    // 必须走统一 classify 才能拿到正确的惩罚/换号语义。
    const c = classify(res.httpStatus, res.raw)
    const msg = typeof envelope?.msg === 'string' && envelope.msg !== '' ? envelope.msg : c.msg
    throw new UpstreamError({
      kind: c.kind,
      httpStatus: res.httpStatus,
      code: c.code ?? (typeof code === 'number' ? code : undefined),
      message: `${path} 业务码 ${String(code)}：${msg}`,
      detail: res.raw.slice(0, 600), raw: res.raw,
    })
  }

  /**
   * 🔴 **两种响应形态，必须都认**（2026-11-05 实测踩到）。
   *
   * - **媒体类**（`/v2/images/*`）回**标准信封**：
   *   `{"code":0,"msg":"OK","data":{"created":...,"data":[{"url":...}],"usage":{...}}}`
   * - **agenttool 类**（`/agenttool/v1/*`）回**裸对象**（没有 code 信封）：
   *   `{"query":"…","type":"text2text","results":[…]}`
   *
   * ⚠️ 我第一版只读 `envelope.data` ⇒ agenttool 的 `data` 是 `undefined`
   * ⇒ 工具返回「没有找到结果」，**看起来像上游没有结果，其实是解析路径错**。
   * 这种「静默空结果」比报错更难查 —— 所以这里显式兜住裸对象。
   *
   * ⚠️ 判据是「有 envelope 且 envelope.data 是对象」才用 envelope.data；
   * 否则把整个响应体当数据（但**排除**那种顶层带 code 的错误形态，
   * 因为那已经被上面拦掉了）。
   */
  const envelopeData = envelope?.data
  const data = (envelopeData !== undefined && envelopeData !== null && typeof envelopeData === 'object'
    ? envelopeData
    : (() => {
        try {
          const parsed = JSON.parse(res.raw) as unknown
          return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {}
        } catch {
          return {}
        }
      })()) as T

  // ⚠️ `credit` 在 `data.usage.credit`（媒体）或顶层 `usage.credit` 两处都见过，
  // 读不到就是 undefined —— **不要**当成 0（0 表示「免费」，语义完全不同）。
  const d = data as Record<string, unknown>
  const usage = (d.usage ?? {}) as Record<string, unknown>
  const credit = typeof usage.credit === 'number' ? usage.credit : undefined
  return { data, raw: res.raw, credit }
}

/**
 * 文生图（`POST /v2/images/generations`）。
 *
 * ⚠️ **必须带 `model`**：不带时上游回
 * `400 {"code":14401,"msg":"Image model [] route config not found"}` ——
 * 那个 `[]` 会被误读成「没有可用的图像模型」，其实只是没传。
 */
export interface ImageCommonOptions {
  model?: string
  size?: string
  n?: number
  quality?: string
  responseFormat?: string
  style?: string
  background?: string
  seed?: number
  negativePrompt?: string
  outputFormat?: string
  outputCompression?: number
  moderation?: string
  extra?: Record<string, unknown>
}

export interface ImageEditInput extends ImageCommonOptions {
  prompt: string
  /**
   * 输入图。支持两种：
   * - 字符串：单张（公网 URL 或 `data:` URL）
   * - 数组：多张（上游 `image` 字段是 **data URL 数组**）
   *
   * ⚠️ 我们**不下载、不转存**图片 —— 上游要能直接取到它。
   */
  image: string | string[]
  mask?: string
  inputFidelity?: string
}

type ImageCallCtx = { uid: string; accessToken: string; realm?: string; enterpriseId?: string; signal?: AbortSignal }

function buildImageBody(
  model: string,
  input: ImageCommonOptions & { prompt: string },
  edit?: { image: string[]; mask?: string; inputFidelity?: string },
): Record<string, unknown> {
  const sizeCheck = normalizeImageSize(input.size)
  if (!sizeCheck.ok) {
    throw new UpstreamError({ kind: 'bad_request', httpStatus: 400, message: sizeCheck.message, detail: '' })
  }
  const countCheck = normalizeImageCount(input.n)
  if (!countCheck.ok) {
    throw new UpstreamError({ kind: 'bad_request', httpStatus: 400, message: countCheck.message, detail: '' })
  }

  const isHunyuan = model.trim().toLowerCase().startsWith('hunyuan-')
  const body: Record<string, unknown> = {
    ...(input.extra ?? {}),
    model,
    prompt: input.prompt,
    size: sizeCheck.size,
  }
  // hunyuan-* 对齐官方 ImageService：只额外带 n（revise 布尔包成 { value }），不发 quality/style/background/response_format 等字段。
  if (isHunyuan) {
    body.n = 1
    if (typeof body.revise === 'boolean') {
      body.revise = { value: body.revise }
    }
  } else if (input.n !== undefined) {
    body.n = countCheck.n
  }
  if (!isHunyuan) {
    if (input.responseFormat !== undefined && input.responseFormat !== '') {
      body.response_format = input.responseFormat
    }
    if (input.quality !== undefined && input.quality !== '') body.quality = input.quality
    if (input.style !== undefined && input.style !== '') body.style = input.style
    if (input.background !== undefined && input.background !== '') body.background = input.background
    if (input.outputFormat !== undefined && input.outputFormat !== '') body.output_format = input.outputFormat
    if (input.outputCompression !== undefined && Number.isFinite(input.outputCompression)) {
      body.output_compression = input.outputCompression
    }
    if (input.moderation !== undefined && input.moderation !== '') body.moderation = input.moderation
  }
  if (input.seed !== undefined && Number.isFinite(input.seed)) body.seed = input.seed
  if (input.negativePrompt !== undefined && input.negativePrompt !== '') body.negative_prompt = input.negativePrompt

  if (edit !== undefined) {
    // 上游 edits 的 image 必须是数组（单张字符串会被拒）。
    body.image = edit.image
    if (edit.mask !== undefined && edit.mask !== '') body.mask = edit.mask
    if (edit.inputFidelity !== undefined && edit.inputFidelity !== '') body.input_fidelity = edit.inputFidelity
  }
  return body
}

function parseImageItems(raw: unknown, fallbackSize?: string): GeneratedImageItem[] {
  const images: GeneratedImageItem[] = []
  if (!Array.isArray(raw)) return images
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const url = typeof rec.url === 'string' ? rec.url : ''
    const b64 = typeof rec.b64_json === 'string' ? rec.b64_json : ''
    if (url === '' && b64 === '') continue
    const size = typeof rec.size === 'string' && rec.size.trim() !== ''
      ? rec.size
      : fallbackSize
    images.push({
      url,
      ...(b64 !== '' ? { b64_json: b64 } : {}),
      ...(size !== undefined && size !== '' ? { size } : {}),
      ...(typeof rec.revised_prompt === 'string' ? { revised_prompt: rec.revised_prompt } : {}),
    })
  }
  return images
}

function creditFromImageData(data: { usage?: unknown }, fallback: number | undefined): number | undefined {
  const usage = data.usage !== null && typeof data.usage === 'object' ? (data.usage as Record<string, unknown>) : undefined
  const c = usage?.credit
  return typeof c === 'number' ? c : fallback
}

export async function generateImage(
  ctx: ImageCallCtx,
  env: Env,
  input: ImageCommonOptions & { prompt: string },
): Promise<ImageGenResult> {
  const model = parseImageModelPrefix(input.model ?? '').model || INTl_IMAGE_MODEL
  const body = buildImageBody(model, input)

  const { data, credit } = await mediaCall<{
    created?: unknown
    data?: unknown
    usage?: { credit?: unknown }
  }>(ctx, env, '/v2/images/generations', body)

  return {
    created: typeof data.created === 'number' ? data.created : Math.floor(Date.now() / 1000),
    images: parseImageItems(data.data, typeof body.size === 'string' ? body.size : undefined),
    credit: creditFromImageData(data, credit),
  }
}

/** 改图输入图单张字节上限（10 MiB）与单请求总解码字节上限（20 MiB，防 Workers 128 MiB OOM）。 */
export const EDIT_MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const EDIT_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024

/** 识别常见本机文件路径（Windows 盘符、POSIX 绝对路径、家目录、file://）。 */
export function looksLikeLocalImagePath(raw: string): boolean {
  const s = raw.trim()
  return /^(?:[a-zA-Z]:[\\/]|\\\\|\/|~\/|file:\/\/)/i.test(s)
}

export const TRUSTED_COS_SUFFIXES = ['.myqcloud.com', '.tencentcos.cn'] as const

/** 校验 URL 是否属于受信任的腾讯云 COS 产物域名（仅允许 https 默认 443 端口、无 userinfo）。 */
export function isTrustedCosHttpsUrl(rawOrParsed: string | URL): boolean {
  try {
    const parsed = typeof rawOrParsed === 'string' ? new URL(rawOrParsed) : rawOrParsed
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false
    if (parsed.port !== '' && parsed.port !== '443') return false
    const host = parsed.hostname.toLowerCase()
    return host !== '' && TRUSTED_COS_SUFFIXES.some((suffix) => host.endsWith(suffix))
  } catch {
    return false
  }
}

export function estimateBase64DecodedBytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '')
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad)
}

/** 严格解码 base64（可选剥离空白）为字节数组，拒绝非法字符。 */
export function decodeBase64Strict(raw: string): Uint8Array | undefined {
  const clean = raw.replace(/\s+/g, '')
  if (clean === '' || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    return undefined
  }
  let bin: string
  try {
    bin = atob(clean)
  } catch {
    return undefined
  }
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

/** 校验并归一化内联图片 base64（供 MCP `return_image: true` 复用，防超限/错标 MIME/非 canonical）。 */
export function normalizeInlineImageBase64(
  raw: string,
  maxBytes: number,
  allowedMimes: ReadonlySet<string>,
): { data: string; mimeType: string } | undefined {
  let payload = raw.trim()
  if (/^data:/i.test(payload)) {
    const comma = payload.indexOf(',')
    if (comma === -1 || !/^data:image\/[a-z0-9.+-]+;base64$/i.test(payload.slice(0, comma))) {
      return undefined
    }
    payload = payload.slice(comma + 1)
  }
  const cleanLen = payload.length
  // 快速预拒极大字符串（宽松估算，避免把巨型 payload 全量解码进内存）
  if (cleanLen === 0 || cleanLen > Math.ceil((maxBytes * 4) / 3) + 1024) {
    // 仍可能是带大量换行的合法串，仅当去空白后仍超限才拒
    const stripped = payload.replace(/\s+/g, '')
    if (stripped.length === 0 || estimateBase64DecodedBytes(stripped) > maxBytes) return undefined
    payload = stripped
  } else if (estimateBase64DecodedBytes(payload) > maxBytes) {
    return undefined
  }
  const bytes = decodeBase64Strict(payload)
  if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > maxBytes) return undefined
  const mimeType = sniffImageMime(bytes)
  if (mimeType === undefined || !allowedMimes.has(mimeType)) return undefined
  return { data: bytesToBase64(bytes), mimeType }
}

async function readBytesWithCap(res: Response, maxBytes: number, label: string): Promise<Uint8Array> {
  const lenHeader = res.headers.get('content-length')
  if (lenHeader !== null && Number.isFinite(Number(lenHeader)) && Number(lenHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new ImageRequestError(`${label}超过大小上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`)
  }
  if (res.body === null) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      throw new ImageRequestError(`${label}超过大小上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`)
    }
    return buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value !== undefined) {
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ImageRequestError(`${label}超过大小上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`)
      }
      chunks.push(value)
    }
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * 将改图输入的 `image` / `mask` 归一化为上游 `HY-Image-3.5` / `TokenHub` 稳定接受的 `data:image/<真实MIME>;base64,...`。
 *
 * 根因（2026-12-31 实测确认）：直接把 COS 签名 URL 传给 `/v2/images/edits` 会触发上游 visual adapter
 * `cannot identify image file <_io.BytesIO object>` HTTP 500（包装为 400），转为带真实魔数 MIME 的 data URL 后 100% 通过。
 */
export async function normalizeEditImageSource(
  raw: string,
  signal?: AbortSignal,
  label = 'image',
  remainingTotalBytes = EDIT_MAX_TOTAL_IMAGE_BYTES,
): Promise<{ dataUrl: string; decodedBytes: number }> {
  const src = raw.trim()
  const maxForThis = Math.min(EDIT_MAX_IMAGE_BYTES, Math.max(0, remainingTotalBytes))
  if (maxForThis <= 0) {
    throw new ImageRequestError(`改图输入图片总大小超过上限（最大 ${Math.round(EDIT_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MiB）`)
  }
  if (src === '') throw new ImageRequestError(`${label} 不能为空`)
  if (looksLikeLocalImagePath(src)) {
    throw new ImageRequestError(
      `${label} 不能是本机文件路径（远端网关无法读取本地盘）。请先压缩（建议长边 ≤ 1536px JPEG）并编码为 data:image/jpeg;base64,... 再传，或直接传上一轮 generate_image/edit_image 返回的公网图片 URL。`,
    )
  }
  if (/^data:image\//i.test(src)) {
    const comma = src.indexOf(',')
    const header = comma === -1 ? '' : src.slice(0, comma)
    if (comma === -1 || !/^data:image\/(png|jpeg|jpg|webp|gif|bmp);base64$/i.test(header)) {
      throw new ImageRequestError(`${label} 的 data URL 仅支持 png/jpeg/webp/gif/bmp 的 base64 格式`)
    }
    const payload = src.slice(comma + 1)
    if (payload.trim() === '') throw new ImageRequestError(`${label} 的 base64 内容不能为空`)
    const decodedBytes = estimateBase64DecodedBytes(payload)
    if (decodedBytes > EDIT_MAX_IMAGE_BYTES) {
      throw new ImageRequestError(`${label} 解码后超过大小上限（最大 10 MiB）`)
    }
    if (decodedBytes > maxForThis) {
      throw new ImageRequestError(`改图输入图片总大小超过上限（最大 ${Math.round(EDIT_MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))} MiB）`)
    }
    // 已通过 10 MiB 解码上限预检，内存有界；剥离空白后校验合法 base64 字母表与 4 字节对齐
    const compact = payload.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
      throw new ImageRequestError(`${label} 的 base64 编码格式不合法`)
    }
    return { dataUrl: src, decodedBytes }
  }
  if (!/^https?:\/\//i.test(src)) {
    throw new ImageRequestError(
      `${label} 必须是公网 http(s) URL（网关自动安全拉取转码）或 data:image/...;base64,...`,
    )
  }

  let currentUrl = src
  let res: Response | undefined
  const MAX_REDIRECTS = 3
  const timeoutSignal = AbortSignal.timeout(25_000)
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let parsed: URL
    try {
      parsed = new URL(currentUrl)
    } catch {
      throw new ImageRequestError(`${label} URL 格式不合法`)
    }
    // 受信任 COS 产物域（仅 https 默认 443 端口、拒绝 3xx）跳过 assertSafeFetchTarget 以兼容本地 fake-ip 代理，
    // 其 DNS 由腾讯云托管；其余公网域必须经过 assertSafeFetchTarget 校验。
    const trustedCos = isTrustedCosHttpsUrl(parsed)
    if (!trustedCos) {
      try {
        parsed = await assertSafeFetchTarget(currentUrl)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new ImageRequestError(`${label} URL 被安全策略拒绝：${msg}`)
      }
    }
    currentUrl = parsed.toString()
    try {
      res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: combinedSignal,
      })
    } catch (err) {
      if (signal?.aborted) throw err
      const msg = err instanceof Error ? err.message : String(err)
      throw new ImageRequestError(`拉取 ${label} 图片失败：${msg}`)
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      await res.body?.cancel().catch(() => {})
      if (trustedCos) {
        throw new ImageRequestError(`${label} 拒绝跟随受信任 COS 域名的重定向（HTTP ${res.status}）`)
      }
      if (location === null || location.trim() === '') {
        throw new ImageRequestError(`拉取 ${label} 图片失败：重定向缺少 Location（HTTP ${res.status}）`)
      }
      if (hop === MAX_REDIRECTS) {
        throw new ImageRequestError(`拉取 ${label} 图片失败：重定向次数超过上限（${MAX_REDIRECTS} 次）`)
      }
      try {
        currentUrl = new URL(location, currentUrl).toString()
      } catch {
        throw new ImageRequestError(`拉取 ${label} 图片失败：重定向 Location 格式不合法`)
      }
      continue
    }
    break
  }

  if (res === undefined) {
    throw new ImageRequestError(`拉取 ${label} 图片失败：未收到响应`)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new ImageRequestError(`拉取 ${label} 图片失败：HTTP ${res.status}`)
  }

  const bytes = await readBytesWithCap(res, maxForThis, `${label} 图片`)
  const mime = sniffImageMime(bytes)
  if (mime === undefined) {
    throw new ImageRequestError(
      `拉取的 ${label} 不是有效图片（仅支持 PNG/JPEG/WebP/GIF/BMP，可能返回了网页、鉴权错误页或签名已过期）`,
    )
  }
  return { dataUrl: `data:${mime};base64,${bytesToBase64(bytes)}`, decodedBytes: bytes.byteLength }
}

/** 串行归一化改图输入（image[] + 可选 mask），强制单请求总解码字节上限（20 MiB），防止并发 OOM。 */
export async function normalizeEditImageInputs(
  rawImages: readonly string[],
  rawMask?: string,
  signal?: AbortSignal,
): Promise<{ images: string[]; mask?: string }> {
  let remaining = EDIT_MAX_TOTAL_IMAGE_BYTES
  const images: string[] = []
  for (const img of rawImages) {
    const { dataUrl, decodedBytes } = await normalizeEditImageSource(img, signal, 'image', remaining)
    remaining -= decodedBytes
    images.push(dataUrl)
  }
  let mask: string | undefined
  if (rawMask !== undefined && rawMask !== '') {
    const res = await normalizeEditImageSource(rawMask, signal, 'mask', remaining)
    mask = res.dataUrl
  }
  return { images, ...(mask === undefined ? {} : { mask }) }
}

/** 改图（`POST /v2/images/edits`）。自动将公网 http(s) URL 安全拉取并按魔数嗅探转码为 data URL。 */
export async function editImage(
  ctx: ImageCallCtx,
  env: Env,
  input: ImageEditInput,
): Promise<ImageGenResult> {
  const model = parseImageModelPrefix(input.model ?? '').model || INTl_IMAGE_MODEL
  const rawImages = Array.isArray(input.image) ? input.image : [input.image]
  const normalized = await normalizeEditImageInputs(rawImages, input.mask, ctx.signal)
  const body = buildImageBody(model, input, {
    image: normalized.images,
    mask: normalized.mask,
    inputFidelity: input.inputFidelity,
  })

  const { data, credit } = await mediaCall<{
    created?: unknown
    data?: unknown
    usage?: { credit?: unknown }
  }>(ctx, env, '/v2/images/edits', body)

  return {
    created: typeof data.created === 'number' ? data.created : Math.floor(Date.now() / 1000),
    images: parseImageItems(data.data, typeof body.size === 'string' ? body.size : undefined),
    credit: creditFromImageData(data, credit),
  }
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  let chunk = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1] ?? 0 : 0
    const b2 = has2 ? bytes[i + 2] ?? 0 : 0
    chunk += BASE64_ALPHABET.charAt(b0 >> 2)
    chunk += BASE64_ALPHABET.charAt(((b0 & 3) << 4) | (b1 >> 4))
    chunk += has1 ? BASE64_ALPHABET.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '='
    chunk += has2 ? BASE64_ALPHABET.charAt(b2 & 63) : '='
    if (chunk.length >= 8192) {
      parts.push(chunk)
      chunk = ''
    }
  }
  if (chunk !== '') parts.push(chunk)
  return parts.join('')
}

const MULTIPART_MAX_IMAGE_BYTES = 8 * 1024 * 1024

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return i
  }
  return -1
}

export function sniffImageMime(data: Uint8Array): string | undefined {
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 4 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return 'image/gif'
  if (
    data.length >= 12
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50
  ) return 'image/webp'
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return 'image/bmp'
  return undefined
}

function mimeFromFilename(filename: string): string | undefined {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.bmp')) return 'image/bmp'
  return undefined
}

function parseDispositionParam(disposition: string, key: string): string | undefined {
  const re = new RegExp(`(?:^|;)\\s*${key}=(?:"([^"]*)"|([^;\\s]*))`, 'i')
  const m = re.exec(disposition)
  if (m === null) return undefined
  return m[1] ?? m[2]
}

export interface ImageEditMultipart {
  fields: Record<string, string>
  images: string[]
  mask?: string
}

/** 解析 OpenAI SDK `images.edit` 的 multipart/form-data：文件转 data URL，文本字段原样收。 */
export function parseImageEditMultipart(body: Uint8Array, contentType: string): ImageEditMultipart {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim()
  if (boundary === '') throw new ImageRequestError('multipart/form-data 缺少 boundary')

  const encoder = new TextEncoder()
  const separator = encoder.encode(`--${boundary}`)
  const crlfcrlf = encoder.encode('\r\n\r\n')
  const lflf = encoder.encode('\n\n')
  const fields: Record<string, string> = {}
  const images: string[] = []
  let mask: string | undefined

  let cursor = 0
  for (;;) {
    const start = indexOfBytes(body, separator, cursor)
    if (start < 0) break
    let partStart = start + separator.length
    if (body[partStart] === 13 && body[partStart + 1] === 10) partStart += 2
    else if (body[partStart] === 10) partStart += 1
    if (body[partStart] === 45 && body[partStart + 1] === 45) break
    const next = indexOfBytes(body, separator, partStart)
    if (next < 0) break
    let partEnd = next
    if (body[partEnd - 2] === 13 && body[partEnd - 1] === 10) partEnd -= 2
    else if (body[partEnd - 1] === 10) partEnd -= 1
    cursor = next

    let headEnd = indexOfBytes(body, crlfcrlf, partStart)
    let sepLen = crlfcrlf.length
    if (headEnd < 0 || headEnd > partEnd) {
      headEnd = indexOfBytes(body, lflf, partStart)
      sepLen = lflf.length
    }
    if (headEnd < 0 || headEnd > partEnd) continue

    const head = new TextDecoder().decode(body.subarray(partStart, headEnd))
    let field = ''
    let filename: string | undefined
    let partType = ''
    for (const line of head.split(/\r?\n/)) {
      const lower = line.toLowerCase()
      if (lower.startsWith('content-disposition:')) {
        const disposition = line.slice('content-disposition:'.length)
        field = parseDispositionParam(disposition, 'name') ?? ''
        const fn = parseDispositionParam(disposition, 'filename')
        if (fn !== undefined && fn !== '') filename = fn
      } else if (lower.startsWith('content-type:')) {
        partType = line.slice('content-type:'.length).trim().toLowerCase()
      }
    }
    if (field === '') continue
    const partData = body.subarray(headEnd + sepLen, partEnd)

    const toDataUrl = (bytes: Uint8Array, declaredType: string, fn?: string): string => {
      if (bytes.byteLength === 0) throw new ImageRequestError(`multipart 中的 ${field} 不能为空`)
      if (bytes.byteLength > MULTIPART_MAX_IMAGE_BYTES) {
        throw new ImageRequestError(`multipart 中的 ${field} 超过 ${MULTIPART_MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`)
      }
      const magic = sniffImageMime(bytes)
      const mime = magic
        ?? (declaredType.startsWith('image/') ? declaredType.split(';')[0]!.trim() : undefined)
        ?? (fn !== undefined ? mimeFromFilename(fn) : undefined)
        ?? 'image/png'
      return `data:${mime};base64,${bytesToBase64(bytes)}`
    }

    const isImageField = field === 'image' || field === 'image[]' || field === 'images'
    if (isImageField) {
      const magic = sniffImageMime(partData)
      const textLike = filename === undefined
        && magic === undefined
        && (partType === '' || partType === 'text/plain')
      if (textLike) {
        const text = new TextDecoder().decode(partData).trim()
        if (text === '') throw new ImageRequestError('multipart 中的 image 不能为空')
        images.push(text)
      } else {
        images.push(toDataUrl(partData, partType, filename))
      }
      continue
    }

    if (field === 'mask') {
      const magic = sniffImageMime(partData)
      const textLike = filename === undefined
        && magic === undefined
        && (partType === '' || partType === 'text/plain')
      mask = textLike ? new TextDecoder().decode(partData).trim() : toDataUrl(partData, partType, filename)
      continue
    }

    if (filename === undefined && (partType === '' || partType.startsWith('text/'))) {
      fields[field] = new TextDecoder().decode(partData).trim()
    }
  }

  if (images.length === 0) throw new ImageRequestError('图生图需要 image 文件或图片 URL')
  return { fields, images, ...(mask !== undefined && mask !== '' ? { mask } : {}) }
}

function siteFallbackUrl(site: unknown): string {
  if (typeof site !== 'string') return ''
  const s = site.trim()
  if (!s || s.includes(' ') || !s.includes('.')) return ''
  return `https://${s.replace(/^\.+|\.+$/g, '')}`
}

/** 官方默认的网页抓取提取 Prompt。 */
export const DEFAULT_WEB_FETCH_PROMPT =
  'Extract the main content of this page as clean Markdown. Keep headings, lists, code blocks and key facts. Remove navigation, ads and boilerplate.'

/**
 * 检索查询的分词与相关性重排（Rerank / 语义去噪）。
 *
 * ## 要解决的问题（实测反馈）
 * 搜 `C2000` 时结果里混进了同名的「德州仪器 TI C2000 芯片」与
 * 「神州数码鲲鹏服务器」—— 上游全文检索只做字面匹配，**不理解语境**。
 *
 * ## 做法（轻量、无模型、可解释）
 * 1. **token 化**：中英文混排按「英文/数字串」「中文字符 bigram」双路切；
 * 2. **加权打分**：
 *    - 标题命中 `+3`、摘要命中 `+1`；
 *    - 全词组（原始 query）整串命中 `+6`（强信号）；
 *    - 稀有 token（IDF 高）权重更大 —— 用「该 token 在结果集中出现的次数」近似 IDF；
 * 3. **去噪**：明显不相关的（得分 <= 0）排到最后；
 * 4. **稳定**：得分相同保持上游原序（`stableScore` 兜底），避免结果每次抖动。
 */

/** 中文常见虚词/连接词：不参与打分（否则「的」「了」会稀释所有结果）。 */
const STOP_CHARS = new Set(['的', '了', '是', '在', '和', '与', '及', '或', '有', '这', '那', '我', '你', '他', '它'])

/** 英文停用词。 */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'with', 'by', 'at', 'from', 'as',
])

/** 切词：英文/数字串整段 + 中文连续片段按 bigram 切。 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  const lower = text.toLowerCase()
  // 英文 / 数字 / 型号串（允许连字符、点、下划线，如 c2000 / node-seek / v4.1）
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9._-]*[a-z0-9]|[a-z0-9]/g)) {
    const tok = m[0]
    if (tok.length < 2 || STOP_WORDS.has(tok)) continue
    tokens.push(tok)
  }
  // 中文片段 → bigram（单字不切，避免噪声）
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0]
    if (seg.length === 1) {
      if (!STOP_CHARS.has(seg)) tokens.push(seg)
      continue
    }
    for (let i = 0; i < seg.length - 1; i += 1) {
      const bigram = seg.slice(i, i + 2)
      if (STOP_CHARS.has(bigram.charAt(0)) && STOP_CHARS.has(bigram.charAt(1))) continue
      tokens.push(bigram)
    }
  }
  return tokens
}

/** 计算一组 token 的「逆文档频率」权重（出现越少越重要）。 */
function idfWeights(docs: readonly string[]): Map<string, number> {
  const df = new Map<string, number>()
  for (const doc of docs) {
    for (const token of new Set(tokenize(doc))) {
      df.set(token, (df.get(token) ?? 0) + 1)
    }
  }
  const total = Math.max(docs.length, 1)
  const weights = new Map<string, number>()
  for (const [token, count] of df) {
    // 平滑 IDF：1 + ln(N / df)，出现于全部文档的 token 权重 ≈ 1
    weights.set(token, 1 + Math.log(total / count))
  }
  return weights
}

/** 相关性重排：高分在前，低分/零分保留（不硬删，只降权）以免误杀。 */
export function rankByRelevance<T extends { title: string; url: string; snippet: string }>(
  query: string,
  results: readonly T[],
): T[] {
  if (results.length <= 1) return [...results]
  const queryTokens = [...new Set(tokenize(query))]
  if (queryTokens.length === 0) return [...results]

  const docs = results.map((r) => `${r.title} ${r.snippet} ${r.url}`)
  const weights = idfWeights(docs)
  const querySet = new Set(queryTokens)
  const phrase = query.trim().toLowerCase()

  const scored = results.map((result, index) => {
    const titleTokens = new Set(tokenize(result.title))
    const bodyTokens = new Set(tokenize(`${result.snippet} ${result.url}`))
    let score = 0
    for (const token of querySet) {
      const weight = weights.get(token) ?? 1
      if (titleTokens.has(token)) score += 3 * weight
      else if (bodyTokens.has(token)) score += 1 * weight
    }
    // 整串命中是强信号（如型号 "c2000" 原样出现在标题）
    const haystack = `${result.title} ${result.snippet} ${result.url}`.toLowerCase()
    if (phrase !== '' && haystack.includes(phrase)) score += 6
    // 域名/标题里带 URL 主机名匹配也加分
    try {
      const host = new URL(result.url).hostname.toLowerCase()
      for (const token of querySet) if (host.includes(token)) score += 2
    } catch {
      /* 非法 URL 忽略 */
    }
    return { result, index, score }
  })

  scored.sort((a, b) => (b.score - a.score) || (a.index - b.index))
  return scored.map((s) => s.result)
}

/**
 * 归一化上游 `/agenttool/v1/search` 载荷（纯函数，便于单测）。
 *
 * 对齐 `workbuddy2api-panel` 提交 `d2708ca` 与 `3fd3680`：
 * 1. **空 URL 答案卡片改写与多卡片去重（`d2708ca`）**：
 *    上游结构化卡片（如股价/天气表）`url` 为空，优先按检索词 `query`（空则回退 `title`，再空回退 `site`）
 *    改写为等价检索链接；当同一响应存在 **≥2 张卡片** 时依次追加 `#card-1`、`#card-2`…，
 *    避免客户端（如 `dsh-free-search`）按 URL 去重误吞后续卡片；仅 1 张卡片时不加后缀。
 * 2. **`total_results` 差值修正（`3fd3680`）**：
 *    当无法改写的坏卡片被丢弃时，`total_results` 只扣减实际丢弃条数并取 `results.length` 下限
 *    （`Math.max(total - dropped, results.length)`），不直接覆盖成当页条数；上游未给 `total_results` 时保持 `undefined`。
 */
export function normalizeSearchPayload(
  data: { query?: unknown; results?: unknown; total_results?: unknown },
  fallbackQuery: string,
  rerank = true,
): SearchResult {
  // 若上游显式返回了字符串 query（含空串 ""），优先采用上游值；仅在字段缺失时回退请求词
  const cardQuery = typeof data.query === 'string' ? data.query.trim() : fallbackQuery.trim()
  const outQuery = typeof data.query === 'string' && data.query !== '' ? data.query : fallbackQuery

  const rawItems: Array<Record<string, unknown>> = []
  if (Array.isArray(data.results)) {
    for (const item of data.results) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        rawItems.push(item as Record<string, unknown>)
      }
    }
  }

  const resolveCardBaseUrl = (rec: Record<string, unknown>): string => {
    const title = typeof rec.title === 'string' ? rec.title.trim() : ''
    const term = cardQuery !== '' ? cardQuery : title
    if (term !== '') {
      return `${CARD_SEARCH_BASE}${encodeURIComponent(term)}`
    }
    return siteFallbackUrl(rec.site)
  }

  let totalCards = 0
  for (const rec of rawItems) {
    const rawUrl = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (rawUrl === '' && resolveCardBaseUrl(rec) !== '') {
      totalCards += 1
    }
  }

  const results: SearchResult['results'] = []
  let cardNo = 0
  for (const rec of rawItems) {
    let url = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (url === '') {
      const cardBase = resolveCardBaseUrl(rec)
      if (cardBase === '') continue // query / title / site 皆空，无从改写则丢弃
      cardNo += 1
      url = totalCards > 1 ? `${cardBase}#card-${cardNo}` : cardBase
    }
    results.push({
      title: typeof rec.title === 'string' ? rec.title : '',
      url,
      snippet: typeof rec.snippet === 'string' ? rec.snippet : '',
      date: typeof rec.date === 'string' ? rec.date : null,
    })
  }

  const dropped = rawItems.length - results.length
  let total: number | undefined
  if (typeof data.total_results === 'number' && Number.isFinite(data.total_results)) {
    const rawTotal = Math.trunc(data.total_results)
    total = dropped > 0 ? Math.max(rawTotal - dropped, results.length) : rawTotal
  }

  // 默认开启重排；`rerank: false` 可关掉（调试 / 需要上游原序时）
  const ranked = rerank === false ? results : rankByRelevance(fallbackQuery, results)
  return {
    query: outQuery,
    results: ranked,
    total,
  }
}

/**
 * 联网检索（`POST /agenttool/v1/search`）。
 * 支持国内版（带 IDE 桌面头）与国际版，结果适配 DSH Search API 形状，
 * 并做一层**相关性重排**（压制同名不同物的噪声结果）。
 */
export async function webSearch(
  ctx: { uid: string; accessToken: string; realm?: string; enterpriseId?: string },
  env: Env,
  input: { query: string; maxResults?: number; count?: number; rerank?: boolean },
): Promise<SearchResult> {
  const countRaw = input.count ?? input.maxResults
  const maxResults = typeof countRaw === 'number' && countRaw > 0
    ? Math.min(countRaw, 20)
    : 5
  const { data } = await mediaCall<{
    query?: unknown
    results?: unknown
    total_results?: unknown
  }>(ctx, env, '/agenttool/v1/search', {
    query: input.query,
    type: 'text2text',
    max_results: maxResults,
  }, 20_000)

  return normalizeSearchPayload(data, input.query, input.rerank !== false)
}

/**
 * 抓网页正文（`POST /agenttool/v1/webfetch`）。
 * 支持国内版与国际版，上游返回 markdown 正文，适配 DSH Fetch API 形状。
 */
export async function webFetch(
  ctx: { uid: string; accessToken: string; realm?: string; enterpriseId?: string },
  env: Env,
  input: { url: string; prompt?: string },
): Promise<FetchResult> {
  await assertSafeFetchTarget(input.url)
  let rawContent = ''
  let title = ''
  let url = input.url

  try {
    const { data } = await mediaCall<{
      url?: unknown
      title?: unknown
      content?: unknown
    }>(ctx, env, '/agenttool/v1/webfetch', {
      url: input.url,
      format: 'markdown',
      prompt: input.prompt || DEFAULT_WEB_FETCH_PROMPT,
      timeout: 30,
      max_length: 100000,
    }, 30_000)

    rawContent = typeof data.content === 'string' ? data.content : ''
    title = typeof data.title === 'string' ? data.title : ''
    url = typeof data.url === 'string' ? data.url : input.url

    // 有有效正文且不是盾页：直接返回
    if (rawContent && !isChallengePage(200, rawContent)) {
      return { url, title, content: rawContent }
    }
    console.warn(`[webfetch] 上游 webfetch 疑似被盾拦截或正文为空（${input.url}），回退直连抓取`)
  } catch (upstreamError) {
    // 账号/鉴权/限流/额度/渠道/请求非法等明确上游错误禁止吞进 directFetch，
    // 否则既不触发凭据续期，又会在目标站反爬时把健康账号连环误熔断。
    if (
      upstreamError instanceof UpstreamError
      && (
        upstreamError.httpStatus === 401
        || upstreamError.httpStatus === 402
        || upstreamError.httpStatus === 403
        || upstreamError.httpStatus === 429
        || upstreamError.kind === 'auth_error'
        || upstreamError.kind === 'session_dead'
        || upstreamError.kind === 'rate_limited'
        || upstreamError.kind === 'credit_exhausted'
        || upstreamError.kind === 'request_illegal'
        || upstreamError.kind === 'channel_blocked'
        || upstreamError.kind === 'waf_blocked'
        || upstreamError.kind === 'bad_request'
      )
    ) {
      throw upstreamError
    }
    /**
     * 🔴 **上游 webfetch 本身失败也要回退直连**（2026-11-07 实测）。
     *
     * 真实故障（AWS Sydney 节点：`3.25.148.48`）：
     * `edgebrowser: API error: domain rejected by via routing policy`
     * —— 上游的抓取代理有域名白名单，**不在白名单的站点直接拒绝**，
     * 连页面都没抓过一次。这不是「盾」，也不是「账号问题」，
     * 但用户看到的就是「抓取失败」。
     *
     * 而这类站点**我们的直连往往能拿到**（服务器出口 IP 干净、UA 正常）。
     * ⇒ 上游失败一律尝试直连，只有直连也失败才报错。
     *
     * ⚠️ 仍然**不伪造内容**：直连失败时抛出直连的真实原因。
     */
    console.warn(
      `[webfetch] 上游 webfetch 调用失败（${input.url}），回退直连抓取：`,
      upstreamError instanceof Error ? upstreamError.message : String(upstreamError),
    )
    try {
      return await directFetch(input.url)
    } catch (directError) {
      if (directError instanceof UpstreamError && directError.kind === 'bad_request') throw directError
      const upstreamMsg = upstreamError instanceof Error ? upstreamError.message : String(upstreamError)
      const directMsg = directError instanceof Error ? directError.message : String(directError)
      const upstreamCode = upstreamError instanceof UpstreamError ? upstreamError.code : undefined
      throw new FetchTargetError({
        httpStatus: 502,
        ...(upstreamCode === undefined ? {} : { code: upstreamCode }),
        message: `抓取失败：上游接口与直连抓取均不可用`,
        detail: `上游：${upstreamMsg.slice(0, 300)}；直连：${directMsg.slice(0, 300)}`,
      })
    }
  }

  // 上游成功但没有正文 / 是盾页：回退直连抓取
  try {
    return await directFetch(input.url)
  } catch (directError) {
    if (directError instanceof UpstreamError && directError.kind === 'bad_request') throw directError
    // 直连也失败：如实报错，不计入账号故障
    if (rawContent) {
      throw new FetchTargetError({
        httpStatus: 502,
        message: '目标站点有反爬保护（Cloudflare 盾 / 人机验证），上游与直连抓取均被拦截',
        detail: `直连错误：${directError instanceof Error ? directError.message : String(directError)}；上游正文：${rawContent.slice(0, 300)}`,
      })
    }
    if (directError instanceof UpstreamError) {
      throw new FetchTargetError({
        httpStatus: directError.httpStatus || 502,
        code: directError.code,
        message: directError.message,
        detail: directError.detail,
      })
    }
    throw directError
  }
}

/**
 * 将 HTML 转为干净 Markdown（轻量、无依赖）。
 *
 * 目标不是完美还原（那需要 DOM 解析器，体积与 CPU 都不适合 Worker），
 * 而是「抽掉脚本/样式/导航噪声，留下正文条款」—— 对模型足够可读。
 */
export function htmlToMarkdown(html: string, baseUrl = ''): { title: string; markdown: string } {
  // 提取标题
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch?.[1]?.replace(/\s+/g, ' ').trim() ?? ''

  let body = html
  // 去掉脚本、样式、内嵌 SVG、注释等噪声块
  body = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|footer|aside|header)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  // 把块级标签转换成换行/前缀
  body = body
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, text) => `\n\n${'#'.repeat(Number(lvl))} ${text.trim()}\n\n`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<\/div>/gi, '\n')

  // 链接：保留文本与绝对地址
  body = body.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
    const label = stripTags(text).trim()
    if (label === '') return ''
    try {
      const abs = baseUrl ? new URL(href, baseUrl).toString() : href
      return `[${label}](${abs})`
    } catch {
      return `[${label}](${href})`
    }
  })

  // 处理图片：只保留 alt，避免产生无意义 URL
  body = body.replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*>/gi, ' $1 ').replace(/<img\b[^>]*>/gi, '')

  const text = stripTags(body)
  const markdown = decodeEntities(text)
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line, idx, arr) => line !== '' || (arr[idx - 1] ?? '') !== '')
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { title, markdown }
}

/** 去掉所有 HTML 标签（保留文本）。 */
function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ')
}

/** 解码常见 HTML 实体（够用即可，不做完整实体表）。 */
function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–',
  }
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, ent: string) => {
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole
    }
    return named[ent.toLowerCase()] ?? whole
  })
}

export type HostAddressResolver = (hostname: string) => Promise<readonly string[]>
let hostAddressResolver: HostAddressResolver | undefined

/** Node 运行时注入 DNS 解析器（Workers 无 DNS API，靠 Cloudflare 出网隔离 + 字面量检查）。 */
export function setHostAddressResolver(resolver: HostAddressResolver | undefined): void {
  hostAddressResolver = resolver
}

function parseIPv4(host: string): number[] | undefined {
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
    nums.push(n)
  }
  return nums
}

function isPrivateIPv4(o: readonly number[]): boolean {
  const a = o[0] ?? 0
  const b = o[1] ?? 0
  const c = o[2] ?? 0
  if (a === 0) return true
  if (a === 10) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 88 && c === 99) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function parseIPv6(host: string): number[] | undefined {
  let h = host.toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  const pct = h.indexOf('%')
  if (pct >= 0) h = h.slice(0, pct)
  if (!h.includes(':')) return undefined
  if (h.includes('.')) {
    const lastColon = h.lastIndexOf(':')
    if (lastColon < 0) return undefined
    const v4 = parseIPv4(h.slice(lastColon + 1))
    if (v4 === undefined) return undefined
    const hi = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16)
    const lo = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16)
    h = `${h.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = h.split('::')
  if (halves.length > 2) return undefined
  const left = (halves[0] ?? '') === '' ? [] : (halves[0] ?? '').split(':')
  const right = halves.length === 2 && (halves[1] ?? '') !== '' ? (halves[1] ?? '').split(':') : []
  if (left.some((g) => g === '') || right.some((g) => g === '')) return undefined
  if (halves.length === 1 && left.length !== 8) return undefined
  if (halves.length === 2 && left.length + right.length > 7) return undefined
  const missing = 8 - left.length - right.length
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...right]
  if (groups.length !== 8) return undefined
  const out: number[] = []
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined
    out.push(Number.parseInt(g, 16))
  }
  return out
}

function isPrivateIPv6(groups: readonly number[]): boolean {
  const g0 = groups[0] ?? 0
  const g1 = groups[1] ?? 0
  const g2 = groups[2] ?? 0
  const g3 = groups[3] ?? 0
  const g4 = groups[4] ?? 0
  const g5 = groups[5] ?? 0
  const g6 = groups[6] ?? 0
  const g7 = groups[7] ?? 0
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (zeroPrefix && g5 === 0) return true // :: / ::1 / IPv4-compatible
  if (zeroPrefix && g5 === 0xffff) {
    return isPrivateIPv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff])
  }
  if ((g0 & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true // fec0::/10 deprecated site-local
  if ((g0 & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((g0 & 0xff00) === 0xff00) return true // multicast
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true // 64:ff9b::/96 NAT64
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true // 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0x2002) return true // 2002::/16 6to4
  if (g0 === 0x2001 && g1 === 0x0db8) return true // documentation
  if (g0 === 0x2001 && g1 === 0x0000) return true // 2001::/32 Teredo
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true // 100::/64 discard-only
  return false
}

/** 判断主机名/IP 字面量是否属于内网、回环、链路本地或云元数据地址。 */
export function isPrivateOrReservedHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase()
  const h = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
  const v4 = parseIPv4(h)
  if (v4 !== undefined) return isPrivateIPv4(v4)
  const v6 = parseIPv6(h)
  if (v6 !== undefined) return isPrivateIPv6(v6)
  return false
}

function isBlockedHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.+$/, '')
  if (h === '') return true
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === 'metadata' || h === 'metadata.google.internal' || h === 'instance-data') return true
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa') || h.endsWith('.lan')) return true
  return false
}

function blockedFetchError(message: string): UpstreamError {
  return new UpstreamError({ kind: 'bad_request', httpStatus: 400, message, detail: '' })
}

async function assertSafeFetchTarget(rawUrl: string): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw blockedFetchError('URL 格式不合法')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw blockedFetchError('只允许抓取 http/https URL')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw blockedFetchError('URL 不允许携带用户名或密码')
  }
  const hostname = parsed.hostname
  if (isBlockedHostname(hostname) || isPrivateOrReservedHost(hostname)) {
    throw blockedFetchError('出于安全考虑，禁止抓取内网、回环、链路本地或云元数据地址')
  }
  if (hostAddressResolver !== undefined) {
    let addresses: readonly string[]
    try {
      addresses = await hostAddressResolver(hostname.replace(/^\[|\]$/g, ''))
    } catch {
      throw new UpstreamError({
        kind: 'network',
        httpStatus: 502,
        message: `DNS 解析失败：${hostname}`,
        detail: hostname,
      })
    }
    if (addresses.length === 0) {
      throw blockedFetchError('目标域名未解析到有效公网地址，已拒绝抓取')
    }
    for (const address of addresses) {
      if (isPrivateOrReservedHost(address)) {
        throw blockedFetchError('目标域名解析到内网/保留地址，已拒绝抓取')
      }
    }
  }
  return parsed
}

/**
 * 直连抓取 + HTML 转 Markdown（**反爬回退路径**）。
 *
 * ## 为什么需要它
 * 上游 `/agenttool/v1/webfetch` 在目标站点挂有 Cloudflare 5 秒盾 / 人机验证时，
 * 会拿到一页「Just a moment...」或直接失败（实测 NodeSeek 等站点）。
 * 此时回退到**我们自己**发一次带完整浏览器 UA 的直连请求：
 * - 部分站点只校验 UA / Accept 头，直连即可拿到正常 HTML；
 * - 仍被盾拦截时如实报错（不伪造内容）。
 *
 * ⚠️ 刻意**不引入 Headless 浏览器**：Workers/Node 运行时都不支持完整 Chromium，
 * 强塞只会让镜像膨胀几百 MB 且内存爆掉。这里只做「UA + 头 + HTML 清洗」。
 */
export async function directFetch(url: string): Promise<FetchResult> {
  /**
   * ⚠️ **请求头必须「像浏览器但不过度伪装」**（2026-11-07 实测踩到）。
   *
   * ## 实测故障（AWS Sydney，直连 NodeSeek 返回 403；同机 `curl -A <UA>` 是 200）
   *
   * 第一版发了一整套 `Sec-Fetch-*` + `Sec-*` + `Accept-Encoding: br` 的「完整浏览器指纹」，
   * 结果 **403**。原因是**指纹必须自洽**：
   * - 声明 `br`（Brotli）却由 Node 的 undici 解码 —— 部分 CF 规则会因此判为非浏览器；
   * - `Sec-Fetch-Site: none` + 缺 `sec-ch-ua` ⇒ 就是「伪造了一半的 Chrome」，反而更可疑。
   *
   * ⇒ 收敛成 **curl / 普通 HTTP 客户端** 的形态：UA + Accept + Accept-Language 三件套。
   * 实测同机 curl 用这套是 **200**。**少即是多**：宁可不像浏览器，也不要「半像」。
   */
  let current = await assertSafeFetchTarget(url)
  let finalUrl = current.toString()
  let res: Response | undefined
  const MAX_REDIRECTS = 5
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    res = await fetch(finalUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
          + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(25_000),
    })
    if (res.status !== 301 && res.status !== 302 && res.status !== 303 && res.status !== 307 && res.status !== 308) {
      break
    }
    const location = res.headers.get('location')
    if (location === null) break
    await res.body?.cancel().catch(() => {})
    if (hop === MAX_REDIRECTS) {
      throw blockedFetchError('重定向次数过多（超过 5 次）')
    }
    const nextUrl = new URL(location, finalUrl).toString()
    current = await assertSafeFetchTarget(nextUrl)
    finalUrl = current.toString()
  }
  if (res === undefined) {
    throw new UpstreamError({ kind: 'network', httpStatus: 502, message: '直连抓取失败', detail: url })
  }

  const contentType = res.headers.get('content-type') ?? ''
  // 非 HTML：仅在 2xx 成功时把纯文本 / JSON / markdown 原样返回；非 2xx 错误页必须抛错！
  if (!/text\/html|application\/xhtml/i.test(contentType)) {
    const text = await readTextCapped(res, 200_000)
    if (!res.ok) {
      throw new UpstreamError({
        kind: 'unknown',
        httpStatus: res.status,
        message: `直连抓取失败：目标站点返回 HTTP ${res.status}`,
        detail: `url=${url}`,
      })
    }
    return { url: finalUrl, title: '', content: text }
  }

  const html = await readTextCapped(res, 2_000_000)
  /**
   * ⚠️ **先判盾、再看状态码**（2026-11-07 实测）。
   *
   * Cloudflare 的 JS 挑战页常以 **HTTP 403** 返回，正文是 `Just a moment...`。
   * 若先按「非 2xx ⇒ 直接 throw 上游错误」处理，用户只会看到
   * 「目标站点返回 HTTP 403」，**完全看不出是盾**，也就不会知道该换个站点或换网络。
   * 故这里把盾页单独识别并给出可执行的建议。
   */
  if (isChallengePage(res.status, html)) {
    throw new UpstreamError({
      kind: 'unknown',
      httpStatus: res.status,
      message: '目标站点有 Cloudflare 人机验证（JS 挑战 / 5 秒盾）。'
        + '这需要真实浏览器执行 JS 才能通过，网关侧的纯 HTTP 抓取无法绕过；'
        + '请换用该站点的镜像、RSS、API，或直接从浏览器复制正文。',
      detail: `url=${url} status=${res.status}`,
    })
  }

  if (!res.ok) {
    throw new UpstreamError({
      kind: 'unknown',
      httpStatus: res.status,
      message: `直连抓取失败：目标站点返回 HTTP ${res.status}`,
      detail: `url=${url}`,
    })
  }

  const { title, markdown } = htmlToMarkdown(html, res.url || finalUrl)
  if (markdown === '') {
    throw new UpstreamError({
      kind: 'unknown',
      httpStatus: 502,
      message: '直连抓取成功，但页面正文为空（可能是纯前端渲染站点）',
      detail: `url=${url}`,
    })
  }
  return { url: res.url || finalUrl, title, content: markdown.slice(0, 200_000) }
}

// ─────────────────────── 视频（可灵） ───────────────────────

/** 视频任务状态（上游原样，不做归并 —— `in_progress` / `queued` 都有意义）。 */
export type VideoStatus = 'queued' | 'in_progress' | 'completed' | 'failed' | string

export interface VideoSubmitResult {
  taskId: string
  status: VideoStatus
}

export interface VideoTaskResult {
  taskId: string
  status: VideoStatus
  /** 出片后才有（签名直链，约 12 小时有效）。 */
  urls: string[]
  /** 实际时长（秒；`completed` 后上游才给）。 */
  durationSeconds: number | undefined
  /** 消耗积分（`completed` 后才有）。 */
  credit: number | undefined
  /** 失败原因（上游原话，例如风控拦截）。 */
  error: string | undefined
}

/**
 * 提交视频生成（`POST /v2/videos/generations`）。
 *
 * ## 🔴 真实请求结构（2026-11-05 从社区协议文档核对，修正了本文件此前的三处错误）
 *
 * ```json
 * {
 *   "prompt": "...",
 *   "model": "kling-video-v3",
 *   "seconds": 4,
 *   "negative_prompt": "...",
 *   "watermark": true,
 *   "image_url": "...",        // ← 图生视频的首帧（**不是 image**）
 *   "last_image_url": "...",   // ← 尾帧（**不是 last_image**）
 *   "extra_parameters": {      // ← 分辨率/音频/比例嵌在这层里（**不是顶层**）
 *     "resolution": "768P",
 *     "enable_audio": true,
 *     "aspect_ratio": "16:9"   // ⚠️ 仅文生视频有效
 *   }
 * }
 * ```
 *
 * ⚠️⚠️ **这是三处同型错误，都出在「凭直觉拼字段名」上**：
 * 1. `image` → 真实是 **`image_url`**；`last_image` → **`last_image_url`**
 *    （用户实测反馈「加了图片也没出现图的内容」—— 就是因为字段名错，上游直接忽略）；
 * 2. `aspect_ratio` 原放在**顶层**，真实位置是 `extra_parameters` 内；
 * 3. `extra_parameters` 这层完全没发（分辨率、音频开关都在里面）。
 *
 * ⚠️ 教训：**上游字段名不能猜**。为名一致的 `images/edits` 用 `image`，
 *    而 `videos/generations` 用 `image_url` —— 同一家厂商、同一条通道，命名却不同。
 *
 * ## ⚠️ 这是**异步**的，不要同步等
 *
 * 实测（2026-11-05）：4 秒片子 **73 秒**出片。直接等会超过多数 HTTP 客户端超时，
 * 所以这里只提交、立刻返回 `task_id`，出片靠 {@link getVideoTask} 轮询。
 *
 * ## ⚠️ 内容合规
 *
 * 实测同一天两次提交：
 * - 「一个人在北京天安门广场骑自行车」⇒ **62 秒后 `failed`**，
 *   `error.message = "Failure to pass the risk control system"`；
 * - 「一只橘色的小猫在阳光下的草地上奔跑」⇒ 73 秒 `completed`。
 *
 * ⇒ 拦的是**内容合规**（涉政 / 真实领导人 / 敏感事件），不是「画面里有人」。
 *    换普通题材（动物、静物、风景）即可正常出片。
 *    调用方必须把 `failed` 的 `error.message` 原样交给用户 ——
 *    笼统报「生成失败」会让人反复重试同一个 prompt。
 */
/**
 * 将视频参考素材数组（`reference_images` / `reference_videos` / `reference_audios`）
 * 归一化为上游要求的对象数组（`[{ image_url }]` / `[{ video_url }]` / `[{ audio_url }]`）。
 *
 * - 字符串条目自动包成 `{ [urlKey]: url }`；
 * - 对象条目优先取 `[urlKey]`，回退取 `url`；
 * - 非数组或无法提取有效 URL 的条目安全丢弃，避免整单因单个畸形字段被拒。
 */
export function normalizeVideoReferences(
  raw: unknown,
  urlKey: 'image_url' | 'video_url' | 'audio_url',
): Array<Record<string, string>> | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: Array<Record<string, string>> = []
  for (const item of raw) {
    let url = ''
    if (typeof item === 'string') {
      url = item.trim()
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>
      if (typeof rec[urlKey] === 'string' && rec[urlKey].trim() !== '') {
        url = rec[urlKey].trim()
      } else if (typeof rec.url === 'string' && rec.url.trim() !== '') {
        url = rec.url.trim()
      }
    }
    if (url !== '') {
      out.push({ [urlKey]: url })
    }
  }
  return out.length > 0 ? out : undefined
}

const MINIMAX_H3_ASPECTS = new Set(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const KLING_ASPECTS = new Set(['16:9', '9:16', '1:1'])

/** 按目标视频模型能力归一化时长、比例、分辨率与音轨开关，避免跨模型/自动路由触发参数互斥拒单。 */
export function normalizeVideoInputForModel(
  model: string,
  input: { seconds?: number; aspectRatio?: string; resolution?: string; enableAudio?: boolean },
): { seconds: number; aspectRatio: string; resolution?: string; enableAudio?: boolean } {
  const lower = model.trim().toLowerCase()
  const rawSeconds = typeof input.seconds === 'number' && Number.isFinite(input.seconds) && input.seconds > 0
    ? Math.round(input.seconds)
    : 5
  const rawAspect = (input.aspectRatio ?? '').trim() || '16:9'
  const rawRes = (input.resolution ?? '').trim().toUpperCase()

  if (lower.startsWith('minimax-video-h3')) {
    let resolution: string | undefined
    if (rawRes !== '') {
      if (rawRes === '720P') resolution = '768P'
      else if (rawRes === '1080P' || rawRes === '4K') resolution = '2K'
      else if (rawRes === '768P' || rawRes === '2K') resolution = rawRes
      else resolution = '768P'
    }
    return {
      seconds: Math.min(Math.max(rawSeconds, 4), 15),
      aspectRatio: MINIMAX_H3_ASPECTS.has(rawAspect) ? rawAspect : '16:9',
      resolution,
      // minimax-video-h3 为 always-on 音轨，不显式传 enable_audio: false
      enableAudio: undefined,
    }
  }

  if (lower.startsWith('kling-video-')) {
    let resolution: string | undefined
    if (rawRes !== '') {
      if (rawRes === '768P') resolution = '720P'
      else if (rawRes === '2K') resolution = '1080P'
      else if (rawRes === '720P' || rawRes === '1080P' || rawRes === '4K') resolution = rawRes
      else resolution = '720P'
    }
    return {
      seconds: Math.min(Math.max(rawSeconds, 3), 15),
      aspectRatio: KLING_ASPECTS.has(rawAspect) ? rawAspect : '16:9',
      resolution,
      enableAudio: input.enableAudio,
    }
  }

  if (lower.startsWith('pixverse-video-')) {
    let resolution: string | undefined
    if (rawRes !== '') {
      if (rawRes === '768P') resolution = '720P'
      else if (rawRes === '2K' || rawRes === '4K') resolution = '1080P'
      else if (rawRes === '720P' || rawRes === '1080P') resolution = rawRes
      else resolution = '720P'
    }
    return {
      seconds: Math.min(Math.max(rawSeconds, 4), 10),
      aspectRatio: KLING_ASPECTS.has(rawAspect) ? rawAspect : '16:9',
      resolution,
      enableAudio: input.enableAudio,
    }
  }

  return {
    seconds: Math.min(Math.max(rawSeconds, 1), 15),
    aspectRatio: rawAspect,
    resolution: rawRes === '' ? undefined : rawRes,
    enableAudio: input.enableAudio,
  }
}

export async function submitVideo(
  ctx: {
    uid: string
    accessToken: string
    realm?: string
    enterpriseId?: string
    conversationId?: string
    signal?: AbortSignal
  },
  env: Env,
  input: {
    prompt: string
    model?: string
    seconds?: number
    aspectRatio?: string
    /** 分辨率（如 `768P`），进 `extra_parameters`。 */
    resolution?: string
    /** 是否生成音轨（上游默认 true）。 */
    enableAudio?: boolean
    /**
     * 图生视频的**首帧**（可选）。
     *
     * ⚠️ 上游字段名是 **`image_url`**（不是 `image`）—— 写错会被静默忽略，
     *    表现为「加了图但生成结果和纯文本一样」。
     * ⚠️ 必须是**公网可访问的 URL** 或 **`data:` URL** —— 上游要能直接取到它，
     * 不接受裸 base64。我们**不会**替你下载或转存图片。
     */
    image?: string
    /** 尾帧（可选，字段名 **`last_image_url`**）。 */
    lastImage?: string
    /** 参考图素材（`["url"]` 或 `[{"image_url":"..."}]` / `[{"url":"..."}]`）。 */
    referenceImages?: unknown
    /** 参考视频素材（`["url"]` 或 `[{"video_url":"..."}]` / `[{"url":"..."}]`）。 */
    referenceVideos?: unknown
    /** 参考音频素材（`["url"]` 或 `[{"audio_url":"..."}]` / `[{"url":"..."}]`）。 */
    referenceAudios?: unknown
  },
): Promise<VideoSubmitResult> {
  const realm: MediaRealm = ctx.realm === 'cn' ? 'cn' : 'global'
  const parsedModel = parseVideoModelPrefix(input.model ?? '')
  const model = parsedModel.model || defaultVideoModelForRealm(realm)
  const norm = normalizeVideoInputForModel(model, input)
  const seconds = norm.seconds
  const aspect = norm.aspectRatio
  const hasImage = input.image !== undefined && input.image !== ''
  const refImages = normalizeVideoReferences(input.referenceImages, 'image_url')
  const refVideos = normalizeVideoReferences(input.referenceVideos, 'video_url')
  const refAudios = normalizeVideoReferences(input.referenceAudios, 'audio_url')

  const extra: Record<string, unknown> = {}
  if (!hasImage) extra.aspect_ratio = aspect
  if (norm.resolution !== undefined && norm.resolution !== '') extra.resolution = norm.resolution
  if (norm.enableAudio !== undefined) extra.enable_audio = norm.enableAudio

  let data: { id?: unknown; task_id?: unknown; status?: unknown }
  try {
    const res = await mediaCall<{ id?: unknown; task_id?: unknown; status?: unknown }>(
      ctx, env, '/v2/videos/generations',
      {
        model,
        prompt: input.prompt,
        seconds,
        watermark: true,
        // ⚠️ 字段名是 image_url / last_image_url，**不是 image / last_image**
        ...(hasImage ? { image_url: input.image } : {}),
        ...(input.lastImage === undefined || input.lastImage === '' ? {} : { last_image_url: input.lastImage }),
        ...(refImages === undefined ? {} : { reference_images: refImages }),
        ...(refVideos === undefined ? {} : { reference_videos: refVideos }),
        ...(refAudios === undefined ? {} : { reference_audios: refAudios }),
        ...(Object.keys(extra).length === 0 ? {} : { extra_parameters: extra }),
      },
    )
    data = res.data
  } catch (error) {
    // 视频提交阶段的 4xx（除 401/402/403/429 及账号级状态）均为建任务前的请求参数/素材拒绝
    //（如 14407 时长越界、2013 素材不可达）：未建任务、未扣积分，必须归为 bad_request 不罚号不换号。
    if (
      error instanceof UpstreamError
      && error.httpStatus >= 400
      && error.httpStatus < 500
      && error.httpStatus !== 401
      && error.httpStatus !== 402
      && error.httpStatus !== 403
      && error.httpStatus !== 429
      && error.kind !== 'auth_error'
      && error.kind !== 'session_dead'
      && error.kind !== 'credit_exhausted'
      && error.kind !== 'rate_limited'
      && error.kind !== 'waf_blocked'
      && error.kind !== 'request_illegal'
    ) {
      throw new UpstreamError({
        kind: 'bad_request',
        httpStatus: 400,
        code: error.code,
        message: error.message,
        detail: error.detail,
      })
    }
    throw error
  }

  // ⚠️ 提交响应里任务 id 在 `id`（不是 `task_id`）；两个都认，防止上游改字段
  const taskId = typeof data.id === 'string' ? data.id
    : typeof data.task_id === 'string' ? data.task_id : ''
  if (taskId === '') throw new UpstreamError({
    kind: 'unknown', httpStatus: 200,
    message: '提交成功但响应里没有任务 id（字段既不是 id 也不是 task_id）',
    detail: JSON.stringify(data).slice(0, 300),
  })

  return { taskId, status: typeof data.status === 'string' ? data.status : 'queued' }
}

/**
 * 查询视频任务（**`POST /v2/videos/tasks`**，body `{task_id}`）。
 *
 * ⚠️⚠️ **不是 GET `/v2/videos/generations/{id}`** —— 那条路径返回
 * `404 page not found`。我第一版就是按 REST 习惯写的 GET，结果永远查不到状态，
 * 看起来像「视频一直卡在排队」。
 */
export async function getVideoTask(
  ctx: {
    uid: string
    accessToken: string
    realm?: string
    enterpriseId?: string
    conversationId?: string
    signal?: AbortSignal
  },
  env: Env,
  taskId: string,
): Promise<VideoTaskResult> {
  const { data } = await mediaCall<{
    id?: unknown
    task_id?: unknown
    status?: unknown
    data?: unknown
    url?: unknown
    video_url?: unknown
    usage?: unknown
    error?: unknown
  }>(ctx, env, '/v2/videos/tasks', { task_id: taskId })

  const status = typeof data.status === 'string' ? data.status : ''

  // 出片地址：`data[]` 数组为主，也见过顶层 `url` / `video_url`
  const urls: string[] = []
  if (Array.isArray(data.data)) {
    for (const item of data.data) {
      if (item === null || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const u = typeof rec.url === 'string' ? rec.url : ''
      if (u !== '') urls.push(u)
    }
  }
  if (urls.length === 0) {
    const flat = typeof data.video_url === 'string' ? data.video_url : typeof data.url === 'string' ? data.url : ''
    if (flat !== '') urls.push(flat)
  }

  const usage = data.usage !== null && typeof data.usage === 'object' ? (data.usage as Record<string, unknown>) : {}
  const err = data.error !== null && typeof data.error === 'object'
    ? (data.error as Record<string, unknown>)
    : undefined

  return {
    taskId: typeof data.id === 'string' ? data.id : taskId,
    status,
    urls,
    durationSeconds: typeof usage.output_video_duration === 'number' ? usage.output_video_duration : undefined,
    credit: typeof usage.credit === 'number' ? usage.credit : undefined,
    error: err !== undefined && typeof err.message === 'string' ? err.message : undefined,
  }
}
