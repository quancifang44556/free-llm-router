/**
 * TRAE CN `v5/generate` 通道协议实现（纯 Web Standard，零 Node API 依赖）。
 *
 * 移植并适配自 Magpie `packages/trae` 0.2.95 ~ 0.2.101（Issue #2998/#3031/#3035/#3038/#3042）：
 * - 自 2026-12-26 起 Trae CN 对 v3 端点（`llm_utils_chat` / `create_agent_task`）返回
 *   HTTP 403 `code: 4011 access_rejected [U002]`，官方 Trae CN 3.4.44 客户端改走
 *   `POST /api/agent/v5/generate`（AES-256-GCM 密封体 + `x-request-pin` + `x-requested-at` AAD）；
 * - 完整支持：内联图片上传与降级提示、长对话 O(N) 预算裁剪（保留完整 system prompt）、
 *   `ToolSearch` → `DeferExecuteTool` 代理环、深层嵌套参数分片拼接、中文工具名防误匹配、
 *   纯推理/被拒裸名工具调用续问、停滞超时 `V5_STALL`、企业内置模型（`config_source: 2`）
 *   控制台路由，以及 settled record（`get_session_usage`）的缓存命中与积分读取。
 *
 * ⚠️ Workers 约束：本模块 100% 使用 WebCrypto / `Uint8Array` / `TextEncoder` / `btoa` / `atob`
 * 与纯 JS CRC32，严禁引入 `node:*`、`Buffer` 或 `process.env`。
 */

import type { ProviderCredential } from './types.js'

// ── 常量 ──

/** 商业计费与 v5 主站基址（`api5-normal.mchost.guru`）。 */
export const TRAE_BILLING_HOST = 'https://api5-normal.mchost.guru'
/** 企业（SaaS）席位控制台基址（`console.enterprise.trae.cn`）。 */
export const TRAE_ENTERPRISE_CONSOLE_HOST = 'https://console.enterprise.trae.cn'
/** v5 对话端点路径。 */
export const TRAE_V5_PATH = '/api/agent/v5/generate'
/** 商业账单/缓存结算查询端点路径（按 `user_message_id` 查询）。 */
export const TRAE_BILLING_USAGE_PATH = '/api/v1/commercial/get_session_usage'
/** 图片资源预签名上传端点路径。 */
export const TRAE_UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
/** 图片资源上传提交确认端点路径。 */
export const TRAE_UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'

/** v5 官方客户端版本头（版本不匹配会被网关以 500 `code 5900000` 拒绝）。 */
export const TRAE_V5_CLIENT_VERSION = '3.4.44'
export const TRAE_V5_CLIENT_CODE = '20261222'
/** v3 图片上传头所用的官方客户端版本。 */
const TRAE_V3_UPLOAD_VERSION = '3.4.38'
const TRAE_V3_UPLOAD_CODE = '20261124'

/** v5 扁平化输入默认 token 预算（略低于上游 ~190k 压缩线，避免 4026）。 */
export const TRAE_V5_DEFAULT_INPUT_TOKENS = 180_000
/** v5 单轮无进展停滞超时默认毫秒数（120 秒）。 */
export const TRAE_V5_DEFAULT_STALL_MS = 120_000
/** 图片上传单次等待上限（毫秒）。 */
const TRAE_IMAGE_UPLOAD_TIMEOUT_MS = 20_000

/** 商业账单结算默认轮询参数（与 Magpie 0.2.99 一致）。 */
const BILLING_SINGLE_TIMEOUT_MS = 1_500
const BILLING_DEFAULT_WAIT_MS = 3_000
const BILLING_SETTLE_DELAYS_MS: readonly number[] = [150, 300, 550, 800, 900]
const BILLING_LAST_GUARD_MS = 250
const BILLING_CREDITS_KEYS: readonly string[] = [
  'credits_float',
  'creditsFloat',
  'credits_consumed',
  'consumed_credits',
  'credit_cost',
  'credits_cost',
  'amount_float',
  'amountFloat',
]

/** Trae CN 客户端内置 AES-256-GCM 基础密钥（32 字节 hex）。 */
const TRAE_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const TRAE_BASE_KEY_BYTES = hexToBytes(TRAE_BASE_KEY_HEX)

/** 隐藏旧别名 → v5 实际可响应的可见预设模型名（⚠️ 企业内置模型不应用此表）。 */
export const TRAE_V5_MODEL_ALIAS: Readonly<Record<string, string>> = {
  Doubao_1_6: 'Doubao-Seed-Code',
  'doubao-for-auto': 'Doubao-Seed-Code',
}

/** 思考档位映射：OpenAI/通用档位名 → v5 `options.reasoning_effort_level`。 */
const V5_REASONING_LEVELS: Readonly<Record<string, string>> = {
  max: 'extra_high',
  xhigh: 'extra_high',
  extra_high: 'extra_high',
  low: 'light',
  light: 'light',
  minimal: 'light',
  medium: 'high',
  high: 'high',
  default: 'high',
}

/** 视为“有真实进展”的 v5 SSE 事件名（仅 `progress_notice` 刷屏不算进展）。 */
const V5_PROGRESS_EVENTS: ReadonlySet<string> = new Set([
  'output_text_delta',
  'reasoning_delta',
  'tool_call_delta',
  'request_completion',
  'error',
  'token_usage',
])

const IMAGE_MIME_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

const OLD_IMAGE_PLACEHOLDER = '[历史图片（早前轮次已发过，本轮未重新附上）]'
const UNSEEN_IMAGE_PLACEHOLDER = "[an image, which this model can't see]"
const OMITTED_MESSAGES_NOTE = '[Earlier messages were omitted.]'
const CUT_START_PREFIX = '[The start of this message was omitted.]\n'

const THINK_ON_PROMPT =
  'Your previous reply ended after reasoning only, before you wrote any answer or made any tool call. '
  + 'Do not start your reasoning over: keep it short and write the answer or make the tool call directly now.'

// ── 4011 / v5 不可轮换错误判别 ──

/**
 * 判定响应是否命中 Trae CN `4011 access_rejected` 客户端渠道拦截（Issue #2998）。
 *
 * 两种高置信特征满足其一即命中：
 * 1. 响应文本明确包含 `access_rejected`（如 `access_rejected [U002]`）；
 * 2. HTTP 403 且包含业务码 `4011`（无论 JSON 字段、流内错误还是包装文案）。
 *
 * ⚠️ 这类错误不是高频限流也不是令牌过期：
 * - 不能触发 `shouldRotate` 无限轮换账号池；
 * - 不能触发 `isProviderAuthFailure` 去白白刷新并销毁轮换型 `refresh_token`。
 */
export function isTraeAccessRejected(status: number, bodyText: string): boolean {
  if (/access_rejected/i.test(bodyText)) return true
  if (status === 403 && /(?:["']?code["']?\s*[:=]\s*["']?4011\b|\(code\s+4011\)|\bcode=4011\b)/i.test(bodyText)) {
    return true
  }
  return false
}

/**
 * 判定响应是否属于“换账号必然同样失败”的 v5 请求/模型级终态错误：
 * - `4026`（`no consumed history prefix available for compaction`）：扁平化输入超过压缩线；
 * - `V5_STALL`：模型长时间仅输出 `progress_notice` 或静默无进展。
 */
export function isTraeNonRotatableV5Error(bodyText: string): boolean {
  if (/V5_STALL/.test(bodyText)) return true
  if (/no consumed history prefix available for compaction/i.test(bodyText)) return true
  if (/(?:["']?code["']?\s*[:=]\s*["']?4026\b|\(code\s+4026\)|\bcode=4026\b)/i.test(bodyText)) return true
  return false
}

/**
 * 计算 v5 拒绝响应对外返回的状态码：`4026` 与 `V5_STALL` 是请求/模型自身问题，
 * 固定归为 `400`，防止网关把它当 5xx 触发无意义的跨号重试。
 */
export function traeV5Status(code: unknown, fallbackStatus: number): number {
  const s = String(code ?? '')
  return s === '4026' || s === 'V5_STALL' ? 400 : fallbackStatus
}

// ── 字节、编解码、CRC32、AES-256-GCM 密封 ──

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim()
  const out = new Uint8Array(Math.floor(clean.length / 2))
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length)
  crypto.getRandomValues(buf)
  return buf
}

function randomHexBytes(byteCount: number): string {
  return bytesToHex(randomBytes(byteCount))
}

/**
 * 分块转标准 Base64（规避大数组 `String.fromCharCode(...bytes)` 栈溢出，纯 Web Standard）。
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    parts.push(String.fromCharCode(...slice))
  }
  return btoa(parts.join(''))
}

/**
 * 标准 Base64 解码为 `Uint8Array`（纯 Web Standard，零 `Buffer`）。
 */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '')
  const bin = atob(clean)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

/** 纯 JS IEEE 802.3 CRC32 查找表（替代 `node:zlib` 的 `crc32`）。 */
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

/** 计算字节序列的 8 位小写十六进制 CRC32（图片 PUT 的 `Content-CRC32` 头）。 */
export function crc32Hex(data: Uint8Array): string {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer as ArrayBuffer)
  return bytesToHex(new Uint8Array(digest))
}

export interface SealedV5Body {
  /** `base64(nonce(12) || ciphertext || authTag(16))` */
  body: string
  /** 8 字节随机盐的 16 位 hex，写入 `x-request-pin` 头。 */
  pin: string
  /** Unix 秒字符串，同时作为 AES-GCM AAD 与 `x-requested-at` 头。 */
  at: string
}

export interface SealV5Options {
  salt?: Uint8Array
  nonce?: Uint8Array
  at?: number
}

/**
 * 按 Trae CN 3.4.44 协议对 v5 JSON 请求体执行 AES-256-GCM 密封。
 *
 * 算法与 Magpie `v5bridge.mjs:sealV5` 逐字节一致：
 * - 取 32 字节 `TRAE_BASE_KEY_BYTES`，将前 8 字节与 8 字节 `salt` 逐字节异或；
 * - 12 字节 `nonce` 作 IV，ASCII 字符串 `String(at)` 作 AAD；
 * - 输出 `base64(nonce || ciphertext || tag)`。
 */
export async function sealV5(plain: string, options: SealV5Options = {}): Promise<SealedV5Body> {
  const salt = options.salt ?? randomBytes(8)
  const nonce = options.nonce ?? randomBytes(12)
  const atSec = options.at ?? Math.floor(Date.now() / 1000)
  const at = String(atSec)

  const keyBytes = new Uint8Array(TRAE_BASE_KEY_BYTES)
  for (let i = 0; i < 8; i++) {
    keyBytes[i] = keyBytes[i]! ^ salt[i]!
  }

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer as ArrayBuffer,
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )

  const encoder = new TextEncoder()
  const iv = new Uint8Array(nonce.byteLength)
  iv.set(nonce)
  const aad = encoder.encode(at)
  const plainBytes = encoder.encode(plain)

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: iv.buffer as ArrayBuffer,
        additionalData: aad.buffer as ArrayBuffer,
        tagLength: 128,
      },
      cryptoKey,
      plainBytes.buffer as ArrayBuffer,
    ),
  )

  const combined = new Uint8Array(nonce.length + encrypted.length)
  combined.set(nonce, 0)
  combined.set(encrypted, nonce.length)

  return {
    body: bytesToBase64(combined),
    pin: bytesToHex(salt),
    at,
  }
}

/**
 * 解封 `sealV5` 产出的密文体（供单测与诊断验证协议逐字节对齐）。
 */
export async function unsealV5(body: string, pin: string, at: string): Promise<string> {
  const salt = hexToBytes(pin)
  const keyBytes = new Uint8Array(TRAE_BASE_KEY_BYTES)
  for (let i = 0; i < 8; i++) {
    keyBytes[i] = keyBytes[i]! ^ (salt[i] ?? 0)
  }

  const raw = base64ToBytes(body)
  const iv = new Uint8Array(12)
  iv.set(raw.subarray(0, 12))
  const cipherAndTag = new Uint8Array(raw.length - 12)
  cipherAndTag.set(raw.subarray(12))

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes.buffer as ArrayBuffer,
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  )

  const aad = new TextEncoder().encode(String(at))
  const decrypted = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: iv.buffer as ArrayBuffer,
      additionalData: aad.buffer as ArrayBuffer,
      tagLength: 128,
    },
    cryptoKey,
    cipherAndTag.buffer as ArrayBuffer,
  )
  return new TextDecoder().decode(decrypted)
}

// ── 请求头构造 ──

/** 构造 Trae CN `v5/generate` 请求头（对齐官方 3.4.44 / 20261222 客户端）。 */
export function v5Headers(
  credential: ProviderCredential,
  sealed: SealedV5Body | null,
  appId: string,
  nowMs = Date.now(),
): Record<string, string> {
  const trace = randomHexBytes(16)
  const span = randomHexBytes(8)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'x-ide-token': credential.accessToken,
    'app-version': TRAE_V5_CLIENT_VERSION,
    'package-type': 'stable_cn',
    'x-app-id': appId,
    'x-app-version': TRAE_V5_CLIENT_VERSION,
    'x-app-version-code': TRAE_V5_CLIENT_CODE,
    'x-ide-version': TRAE_V5_CLIENT_VERSION,
    'x-ide-version-code': TRAE_V5_CLIENT_CODE,
    'x-ide-version-type': 'stable',
    'x-device-id': credential.extras.device_id ?? '',
    'x-device-brand': 'All Series',
    'x-device-cpu': 'Intel',
    'x-device-type': 'windows',
    'x-machine-id': credential.extras.machine_id ?? '',
    'x-os-version': 'Windows 11 Pro',
    'x-user-region': 'CN',
    'x-harness': '1',
    'x-bridge-transport': 'aha',
    'x-agent-host-type': '0',
    'x-lgw-req-sdk-type': '3',
    'x-trae-exec-review-capability': 'exec_review_v1',
    'x-custom-trace-id': trace,
    traceparent: `00-${trace}-${span}-01`,
    'x-flow-traceparent': `04-${trace}-${span}-01`,
    'x-request-id': `req_${crypto.randomUUID()}`,
    'x-trae-request-id': `req_${randomHexBytes(12)}`,
    'x-lscbd-aid': '787976',
    'x-ss-dp': '787976',
    'x-lscbd-platform': 'windows',
    'x-ahanet-timeout': '86400',
    'x-tt-trace-id': `00-${trace}${span}-${trace}${span.slice(0, 6)}-01`,
    referer: 'https://trae-api-cn.mchost.guru/api/agent/v5/generate',
  }
  if (sealed !== null) {
    headers['x-request-pin'] = sealed.pin
    headers['x-requested-at'] = sealed.at
    headers['x-requested-at-ms'] = String(nowMs)
  }
  return headers
}

/** 构造图片上传 API 请求头（对齐 `agentv3.mjs:v3Headers`）。 */
export function v3UploadHeaders(credential: ProviderCredential, appId: string): Record<string, string> {
  const trace = randomHexBytes(16)
  const span = randomHexBytes(8)
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'TraeClient/TTNet',
    Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
    'X-Cloudide-Token': credential.accessToken,
    'X-Ide-Token': credential.accessToken,
    'X-Uid': credential.uid,
    'X-App-Id': appId,
    'App-Version': TRAE_V3_UPLOAD_VERSION,
    'X-App-Version': TRAE_V3_UPLOAD_VERSION,
    'X-Ide-Version': TRAE_V3_UPLOAD_VERSION,
    'X-Ide-Version-Code': TRAE_V3_UPLOAD_CODE,
    'X-App-Version-Code': TRAE_V3_UPLOAD_CODE,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Id': credential.extras.device_id ?? '',
    'X-Machine-Id': credential.extras.machine_id ?? '',
    'X-Device-Type': 'windows',
    'X-Device-Cpu': 'Intel',
    'X-OS-Version': 'Windows 11 Pro',
    'X-Device-Brand': encodeURIComponent('All Series'),
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Custom-Trace-Id': trace,
    Traceparent: `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': `req_${crypto.randomUUID()}`,
    'X-Trae-Request-Id': crypto.randomUUID(),
  }
}

// ── 工具定义提取与中文工具名安全匹配（0.2.95 + 0.2.98） ──

export interface DeclaredTraeTool {
  name: string
  description: string
  parameters: unknown
}

/**
 * 提取本轮允许模型调用的工具列表（遵守 `tool_choice: "none"` 及具名工具限制）。
 */
export function offeredTraeTools(req: Record<string, unknown>): DeclaredTraeTool[] {
  const choice = req.tool_choice
  if (choice === 'none' || !Array.isArray(req.tools)) return []
  let only = ''
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const c = choice as Record<string, unknown>
    const fn = c.function as Record<string, unknown> | undefined
    only = String(fn?.name ?? c.name ?? '').trim()
  } else if (typeof choice === 'string') {
    const trimmed = choice.trim()
    if (trimmed !== '' && !['auto', 'required', 'any'].includes(trimmed.toLowerCase())) {
      only = trimmed
    }
  }

  const out = new Map<string, DeclaredTraeTool>()
  for (const item of req.tools) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const fn = typeof record.function === 'object' && record.function !== null
      ? (record.function as Record<string, unknown>)
      : record
    const name = String(fn.name ?? '').trim()
    if (name === '' || out.has(name) || (only !== '' && name !== only)) continue
    out.set(name, {
      name,
      description: String(fn.description ?? ''),
      parameters: fn.parameters ?? { type: 'object', properties: {} },
    })
  }
  return [...out.values()]
}

/**
 * Unicode 全脚本安全归一化键（对齐 Magpie `0.2.95` commit `e15a3aa7`）：
 * - 只有含 `[a-z0-9]` 的工具名才参与模糊归一化，纯中文/纯非拉丁名（如 `"读取"` / `"写入"`）
 *   返回空串，绝不会因剥离非 ASCII 字符变成相同的 `""` 而互相误触发；
 * - 归一化保留全部 Unicode 字母、组合音标和数字（`\p{L}\p{M}\p{N}`），因此
 *   `"写入2"` 与 `"读取2"` 归一后仍分别是 `"写入2"` 和 `"读取2"`，绝不会撞车；
 * - `"Read-File"` → `"readfile"`、`"读取-2"` → `"读取2"` 仍能正确容忍分隔符与大小写差异。
 */
function normalizeSafeToolKey(name: string): string {
  const lower = name.toLowerCase()
  return /[a-z0-9]/.test(lower) ? lower.replace(/[^\p{L}\p{M}\p{N}]/gu, '') : ''
}

/**
 * 安全解析模型输出的工具名到已声明工具名（防止中文前缀/全中文工具误匹配）：
 *
 * 1. 精确命中（含大小写一致）：直接返回；
 * 2. 大小写不敏感精确命中：返回声明名；
 * 3. 安全归一化命中：
 *    - 纯中文/无拉丁字母数字的工具名（`"写入"` 对 `"读取"`）归一化为空串 ⇒ **不匹配**，原样返回；
 *    - 含中文+数字（`"写入2"` 对 `"读取2"`）归一化保留中文 ⇒ **不匹配**，原样返回；
 *    - 含非拉丁字符且命中多个声明工具（如 `"读取2"` 面对 `"读取_2"` 与 `"读取2_"`）⇒ 歧义不猜，原样返回；
 *    - 唯一匹配（或纯拉丁分隔符差异如 `"Read-File"` → `"read_file"`）⇒ 返回匹配到的声明名；
 * 4. `loose: true`（⚠️ **仅限 `ToolSearch` 返回 schema 展示，严禁用于实际工具执行**）：
 *    仅在归一化键为纯 ASCII `[a-z0-9]` 且长度 ≥ 2、且唯一包含匹配时放行（如 `Read` → `read_file`）。
 */
export function resolveTraeToolName(
  rawName: string,
  offeredNames: readonly string[],
  options: { loose?: boolean } = {},
): string | undefined {
  const key = rawName.trim()
  if (key === '' || offeredNames.length === 0) return undefined
  if (offeredNames.includes(key)) return key

  const lower = key.toLowerCase()
  const exactCi = offeredNames.find((n) => n.toLowerCase() === lower)
  if (exactCi !== undefined) return exactCi

  const norm = normalizeSafeToolKey(key)
  if (norm !== '') {
    const fits = offeredNames.filter((n) => normalizeSafeToolKey(n) === norm)
    if (fits.length === 1) return fits[0]
    if (fits.length > 1) {
      // 含非拉丁字符且出现多候选歧义时绝不盲选第一个
      if (/[^a-z0-9]/.test(norm)) return undefined
      return fits[0]
    }
  }

  // loose 子串匹配仅用于 ToolSearch 展示 schema，且只允许纯拉丁字母数字键（防止中文前缀/子串误配）
  if (options.loose === true && norm.length >= 2 && /^[a-z0-9]+$/.test(norm)) {
    const near = offeredNames.filter((n) => {
      const xn = normalizeSafeToolKey(n)
      return xn !== '' && /^[a-z0-9]+$/.test(xn) && (xn.includes(norm) || norm.includes(xn))
    })
    if (near.length === 1) return near[0]
  }
  return undefined
}

function resolveDeclaredTool(
  tools: ReadonlyMap<string, DeclaredTraeTool>,
  rawName: string,
  options: { loose?: boolean } = {},
): DeclaredTraeTool | undefined {
  const matched = resolveTraeToolName(rawName, [...tools.keys()], options)
  return matched === undefined ? undefined : tools.get(matched)
}

// ── 消息展平、内联图片提取与上传（Issue #3031） ──

export interface FlattenedTraeImage {
  data: Uint8Array
  mime: string
}

export interface FlattenedTraeConversation {
  system: string
  prompt: string
  images: FlattenedTraeImage[]
}

function isImagePart(part: unknown): boolean {
  if (typeof part !== 'object' || part === null) return false
  const p = part as Record<string, unknown>
  return p.type === 'image_url' || p.type === 'image' || p.type === 'input_image' || p.image_url != null
}

function textOfPart(part: unknown): string {
  if (typeof part === 'string') return part
  if (typeof part !== 'object' || part === null) return ''
  const p = part as Record<string, unknown>
  const type = typeof p.type === 'string' ? p.type : ''
  if (type === 'text' || type === 'input_text' || type === 'output_text' || (type === '' && 'text' in p)) {
    return String(p.text ?? p.content ?? '')
  }
  return ''
}

function partsOfContent(content: unknown): unknown[] {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [content]
  if (Array.isArray(content)) return content
  return [content]
}

function extractInlineImage(part: unknown): FlattenedTraeImage | null {
  if (typeof part !== 'object' || part === null) return null
  const p = part as Record<string, unknown>
  const imageUrlField = p.image_url
  const url = typeof imageUrlField === 'string'
    ? imageUrlField
    : (typeof imageUrlField === 'object' && imageUrlField !== null
      ? (imageUrlField as Record<string, unknown>).url
      : p.url)
  if (typeof url !== 'string') return null
  const match = /^data:([^;,]+)(?:;[^;,]*)*;base64,/i.exec(url)
  if (match === null) return null
  const mime = (match[1] ?? '').toLowerCase().replace('image/jpg', 'image/jpeg')
  if (IMAGE_MIME_EXT[mime] === undefined) return null
  try {
    const data = base64ToBytes(url.slice(match[0].length))
    return data.length > 0 ? { data, mime } : null
  } catch {
    return null
  }
}

/**
 * 将 OpenAI 消息数组展平为 v5 单消息载荷，分离 `system` 段落与本轮需上传的图片列表。
 *
 * - 仅提取当前最新 user 段及自上次 assistant 回复后的内联图片，以 `[Image #N]` 占位；
 * - 更早轮次的图片用 `OLD_IMAGE_PLACEHOLDER` 占位；
 * - 当 `sees === false` 时所有图片替换为 `[an image, which this model can't see]`；
 * - 若当前提问轮次含无法上传的图片（如外链 URL 或损坏 data URL），返回 `null` 触发回退提示。
 */
export function flattenTraeMessages(
  messages: unknown,
  options: { sees?: boolean } = {},
): FlattenedTraeConversation | null {
  if (!Array.isArray(messages)) return null
  const sees = options.sees ?? true
  const roleAt = (idx: number): string => {
    const m = messages[idx]
    if (typeof m !== 'object' || m === null) return ''
    return String((m as Record<string, unknown>).role ?? '').toLowerCase()
  }
  const back = (i: number, pred: (role: string) => boolean): number => {
    let cur = i
    while (cur > 0 && pred(roleAt(cur - 1))) cur--
    return cur
  }

  const end = back(messages.length, (r) => r === 'assistant')
  const asked = back(end, (r) => r !== 'assistant')
  const userEnd = back(end, (r) => r !== 'user')
  const userFrom = back(userEnd, (r) => r === 'user')

  const images: FlattenedTraeImage[] = []
  let lost = false
  let at = 0

  const picture = (part: unknown): string => {
    if (!sees) return UNSEEN_IMAGE_PLACEHOLDER
    const image = at >= asked || (at >= userFrom && at < userEnd) ? extractInlineImage(part) : null
    if (image !== null) return `[Image #${images.push(image)}]`
    if (at >= asked) lost = true
    return OLD_IMAGE_PLACEHOLDER
  }

  const said = (content: unknown): string =>
    partsOfContent(content)
      .map((part) => (isImagePart(part) ? picture(part) : textOfPart(part)))
      .filter((s) => s.length > 0)
      .join('\n')
      .trim()

  const toolNames = new Map<string, string>()
  for (const m of messages) {
    if (typeof m !== 'object' || m === null) continue
    const tcs = (m as Record<string, unknown>).tool_calls
    if (!Array.isArray(tcs)) continue
    for (const tc of tcs) {
      if (typeof tc !== 'object' || tc === null) continue
      const c = tc as Record<string, unknown>
      const fn = (c.function ?? c.function_call) as Record<string, unknown> | undefined
      if (c.id != null && typeof fn?.name === 'string' && fn.name !== '') {
        toolNames.set(String(c.id), fn.name)
      }
    }
  }

  const blocks: string[] = []
  const systemBlocks: string[] = []

  for (at = 0; at < messages.length; at++) {
    const raw = messages[at]
    if (typeof raw !== 'object' || raw === null) continue
    const m = raw as Record<string, unknown>
    const role = String(m.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const t = said(m.content)
      if (t !== '') systemBlocks.push(t)
      continue
    }
    if (role === 'user') {
      blocks.push(`User: ${said(m.content)}`)
    } else if (role === 'assistant') {
      const t = said(m.content)
      let out = t !== '' ? `Assistant: ${t}` : 'Assistant:'
      const tcs = m.tool_calls
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          if (typeof tc !== 'object' || tc === null) continue
          const c = tc as Record<string, unknown>
          const fn = (c.function ?? c.function_call) as Record<string, unknown> | undefined
          const name = String(fn?.name ?? c.name ?? '').trim()
          let args = fn?.arguments
          if (args !== null && typeof args === 'object') args = JSON.stringify(args)
          out += `\n[Assistant called tool ${name} (call_id=${String(c.id ?? '')}) with arguments: ${String(args ?? '')}]`
        }
      }
      blocks.push(out)
    } else if (role === 'tool' || role === 'function') {
      const id = String(m.tool_call_id ?? '')
      const name = String(m.name ?? toolNames.get(id) ?? '').trim()
      blocks.push(`Tool result (call_id=${id}${name !== '' ? `, name=${name}` : ''}):\n${said(m.content)}`)
    } else {
      blocks.push(`${role}: ${said(m.content)}`)
    }
  }

  if (blocks.length === 0 || lost) return null
  return { prompt: blocks.join('\n\n'), system: systemBlocks.join('\n\n'), images }
}

/** 仅含 system 消息或无法展平时，按纯文本拼接会话内容。 */
function plainPromptOfMessages(messages: unknown): string {
  if (!Array.isArray(messages)) return ''
  const readText = (content: unknown): string => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map(readText).filter((s) => s.length > 0).join('\n')
    if (typeof content === 'object' && content !== null) {
      const c = content as Record<string, unknown>
      return String(c.text ?? c.content ?? '')
    }
    return ''
  }
  const blocks: string[] = []
  for (const raw of messages) {
    if (typeof raw !== 'object' || raw === null) continue
    const m = raw as Record<string, unknown>
    const role = String(m.role ?? 'user').toLowerCase()
    const body = readText(m.content).trim()
    if (body === '') continue
    if (role === 'system' || role === 'developer') blocks.push(body)
    else blocks.push(`${role === 'assistant' ? 'Assistant' : 'User'}: ${body}`)
  }
  return blocks.join('\n\n')
}

/** 进程内图片上传去重缓存（同账号同图 1 小时内不重复上传，上限 500 条）。 */
const uploadedImageCache = new Map<string, { id: string; at: number }>()
const UPLOADED_IMAGE_TTL_MS = 60 * 60 * 1000
const UPLOADED_IMAGE_MAX = 500

export function resetTraeImageUploadCacheForTest(): void {
  uploadedImageCache.clear()
}

function findOverrideResourceId(value: unknown): string {
  if (typeof value !== 'object' || value === null) return ''
  const rec = value as Record<string, unknown>
  if (typeof rec.override_resource_id === 'string' && rec.override_resource_id !== '') {
    return rec.override_resource_id
  }
  for (const child of Object.values(rec)) {
    const id = findOverrideResourceId(child)
    if (id !== '') return id
  }
  return ''
}

export interface UploadTraeImageOptions {
  appId: string
  billingHost?: string
  signal?: AbortSignal
  nowMs?: number
  fetcher?: typeof fetch
}

/** 允许接收图片预签名 PUT 的字节官方上传域白名单（防 SSRF）。 */
const TRAE_UPLOAD_ALLOWED_DOMAINS: readonly string[] = [
  'byteimg.com',
  'ibytedtos.com',
  'volces.com',
  'bytescm.com',
  'trae.ai',
  'trae.com.cn',
  'marscode.com',
  'marscode.cn',
]

/**
 * 校验图片预签名上传目标 URL 是否安全且属于字节官方域名白名单。
 */
export function isAllowedTraeUploadUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username !== '' || parsed.password !== '') return false
  if (parsed.port !== '' && parsed.port !== '443') return false
  const host = parsed.hostname.toLowerCase()
  return TRAE_UPLOAD_ALLOWED_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  )
}

/** 仅覆盖「发出请求 → 收到响应头」的首帧超时守卫，避免掐断长流响应体。 */
function fetchWithHeaderTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  clientSignal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
): Promise<Response> {
  const controller = new AbortController()
  const onClientAbort = (): void => controller.abort(clientSignal?.reason)
  if (clientSignal !== undefined) {
    if (clientSignal.aborted) controller.abort(clientSignal.reason)
    else clientSignal.addEventListener('abort', onClientAbort, { once: true })
  }
  const timer = setTimeout(() => {
    const timeout = new Error(`${label} 首帧超时：${Math.round(timeoutMs / 1000)} 秒内未收到响应头`)
    timeout.name = 'TimeoutError'
    controller.abort(timeout)
  }, timeoutMs)
  let gotResponse = false
  return fetcher(url, { ...init, signal: controller.signal })
    .then((res) => {
      gotResponse = true
      return res
    })
    .finally(() => {
      clearTimeout(timer)
      if (!gotResponse && clientSignal !== undefined) {
        clientSignal.removeEventListener('abort', onClientAbort)
      }
    })
}

/**
 * 将单张内联图片上传至 Trae 对象存储（预签名 → PUT 二进制 + CRC32 → commit 确认）。
 */
export async function uploadTraeImage(
  credential: ProviderCredential,
  image: FlattenedTraeImage,
  options: UploadTraeImageOptions,
): Promise<string> {
  const ext = IMAGE_MIME_EXT[image.mime]
  if (ext === undefined) throw new Error(`不支持的图片 MIME：${image.mime}`)

  const fetcher = options.fetcher ?? fetch
  const nowMs = options.nowMs ?? Date.now()
  const host = (options.billingHost ?? TRAE_BILLING_HOST).replace(/\/+$/, '')
  const hash = await sha256Hex(image.data)
  const cacheKey = `${credential.uid || credential.accessToken}|${hash}`
  const cached = uploadedImageCache.get(cacheKey)
  if (cached !== undefined && nowMs - cached.at < UPLOADED_IMAGE_TTL_MS) {
    return cached.id
  }

  const uploadTimeoutSignal = AbortSignal.timeout(TRAE_IMAGE_UPLOAD_TIMEOUT_MS)
  const uploadSignal = options.signal === undefined
    ? uploadTimeoutSignal
    : (options.signal.aborted ? options.signal : AbortSignal.any([options.signal, uploadTimeoutSignal]))

  const postJson = async (path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await fetcher(`${host}${path}`, {
      method: 'POST',
      headers: v3UploadHeaders(credential, options.appId),
      body: JSON.stringify(body),
      signal: uploadSignal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${path} 返回 HTTP ${res.status}：${text.slice(0, 200)}`)
    const parsed = JSON.parse(text) as Record<string, unknown>
    const nested = (parsed.Result ?? parsed.result ?? parsed.data) as Record<string, unknown> | undefined
    return {
      ...parsed,
      ...(nested !== null && typeof nested === 'object' ? nested : {}),
    }
  }

  const ticket = await postJson(TRAE_UPLOAD_URL_PATH, {
    targets: [`${crypto.randomUUID()}.${ext}`],
    biz_type: 'image',
  })

  const storeInfos = Array.isArray(ticket.store_infos) ? ticket.store_infos : []
  const store = storeInfos[0] as Record<string, unknown> | undefined
  const uploadHostsRaw = ticket.upload_hosts
  const uploadHost = Array.isArray(uploadHostsRaw)
    ? String(uploadHostsRaw[0] ?? '')
    : (typeof uploadHostsRaw === 'string' ? uploadHostsRaw : '')
  const storeUri = typeof store?.store_uri === 'string' ? store.store_uri : ''
  if (storeUri === '' || uploadHost === '') {
    throw new Error(`${TRAE_UPLOAD_URL_PATH} 未返回上传目标（store_uri / upload_hosts 缺失）`)
  }

  const putUrl = `${/^https?:\/\//i.test(uploadHost) ? uploadHost : `https://${uploadHost}`}/${storeUri}`
  if (!isAllowedTraeUploadUrl(putUrl)) {
    throw new Error(`已拦截非白名单或非 HTTPS 的图片上传目标：${putUrl.split(/[?#]/, 1)[0] ?? ''}`)
  }
  const bodyCopy = new Uint8Array(image.data.byteLength)
  bodyCopy.set(image.data)
  const putRes = await fetcher(putUrl, {
    method: 'PUT',
    redirect: 'error',
    headers: {
      Authorization: String(store?.auth ?? ''),
      'Content-CRC32': crc32Hex(image.data),
      'Content-Type': image.mime,
    },
    body: bodyCopy,
    signal: uploadSignal,
  })
  if (!putRes.ok) {
    const errText = await putRes.text().catch(() => '')
    throw new Error(`图片二进制上传失败（HTTP ${putRes.status}）：${errText.slice(0, 200)}`)
  }
  await putRes.body?.cancel().catch(() => {})

  const oids = [storeUri]
  const commit = await postJson(TRAE_UPLOAD_COMMIT_PATH, {
    oids,
    success_oids: oids,
    session_key: ticket.session_key,
    biz_type: 'image',
  }).catch((err: unknown) => {
    if (options.signal?.aborted === true) throw err
    return null
  })

  const finalId = findOverrideResourceId(commit) || findOverrideResourceId(ticket) || storeUri
  uploadedImageCache.delete(cacheKey)
  uploadedImageCache.set(cacheKey, { id: finalId, at: nowMs })
  if (uploadedImageCache.size > UPLOADED_IMAGE_MAX) {
    const oldestKey = uploadedImageCache.keys().next().value
    if (oldestKey !== undefined) uploadedImageCache.delete(oldestKey)
  }
  return finalId
}

/**
 * 批量上传本轮会话中的全部内联图片，返回 `sha256(image.data) -> image_id` 映射。
 */
export async function uploadTraeV5Images(
  credential: ProviderCredential,
  messages: unknown,
  options: UploadTraeImageOptions,
): Promise<Map<string, string>> {
  const flat = flattenTraeMessages(messages, { sees: true })
  const ids = new Map<string, string>()
  if (flat === null || flat.images.length === 0) return ids
  const timeoutSignal = AbortSignal.timeout(TRAE_IMAGE_UPLOAD_TIMEOUT_MS)
  const signal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal])
  await Promise.all(
    flat.images.map(async (image) => {
      const key = await sha256Hex(image.data)
      const id = await uploadTraeImage(credential, image, { ...options, signal })
      ids.set(key, id)
    }),
  )
  return ids
}

// ── 长对话预算裁剪与完整 System Prompt 保留（Issue #3031 / #3011） ──

/** 字符 token 粗估权重：CJK 0.6，代码/JSON/ASCII 0.4（留足安全余量防 4026）。 */
function charTokenCost(codeUnit: number): number {
  if (
    (codeUnit >= 0x2e80 && codeUnit <= 0x9fff)
    || (codeUnit >= 0xf900 && codeUnit <= 0xfaff)
    || (codeUnit >= 0xfe30 && codeUnit <= 0xfe4f)
    || (codeUnit >= 0xff00 && codeUnit <= 0xffef)
  ) {
    return 0.6
  }
  return 0.4
}

/** 估算文本在 v5 下的输入 token 数（线性扫描，无正则回溯）。 */
export function v5EstimateTokens(text: string): number {
  let sum = 0
  for (let i = 0; i < text.length; i++) {
    sum += charTokenCost(text.charCodeAt(i))
  }
  return Math.ceil(sum)
}

/** 从文本末尾截取可容纳在预算内的后缀，且不破坏 UTF-16 代理对。 */
function tailWithinBudget(text: string, budget: number): string {
  let at = text.length
  for (let left = budget; at > 0; at--) {
    left -= charTokenCost(text.charCodeAt(at - 1))
    if (left < 0) break
  }
  const code = text.charCodeAt(at)
  return text.slice(code >= 0xdc00 && code <= 0xdfff ? at + 1 : at)
}

interface FittedV5Conversation {
  system: string
  prompt: string
  ids: string[]
}

function wholeConversationText(r: FittedV5Conversation): string {
  return r.system !== '' ? `${r.system}\n\n${r.prompt}` : r.prompt
}

async function readV5Conversation(
  messages: unknown,
  sees: boolean,
  imageIds: ReadonlyMap<string, string> | null | undefined,
): Promise<FittedV5Conversation> {
  let flat = flattenTraeMessages(messages, { sees })
  let ids: string[] = []
  if (flat !== null && flat.images.length > 0) {
    const resolved = await Promise.all(
      flat.images.map(async (img) => {
        if (imageIds === null || imageIds === undefined) return undefined
        return imageIds.get(await sha256Hex(img.data))
      }),
    )
    if (resolved.some((id) => id === undefined || id === '')) {
      flat = flattenTraeMessages(messages, { sees: false })
      ids = []
    } else {
      ids = resolved as string[]
    }
  } else if (flat === null) {
    flat = flattenTraeMessages(messages, { sees: false })
    ids = []
  }

  if (flat !== null) {
    return { system: flat.system, prompt: flat.prompt, ids }
  }
  return { system: '', prompt: plainPromptOfMessages(messages), ids: [] }
}

/**
 * 在预算内裁剪长对话（O(N) 单遍估算，完整保留 system prompt）。
 *
 * - 扣除 `mcp_tools` schema 占用后，若未超预算直接原样返回；
 * - 超预算时分离 `system`/`developer` 与其余消息：
 *   - 保留所有 `system`/`developer` 文本（前置进主 prompt，彻底规避 Trae `raw_rules` 超长丢弃）；
 *   - 首条任务消息不超过剩余预算 1/4 时予以保留，其余从最新轮次向前贪心装入；
 *   - 丢弃的中间轮次以 `[Earlier messages were omitted.]` 提示；
 *   - 单条消息自身即超限时，在 `system` 不超过预算一半的前提下完整保留 `system`，
 *     仅截断 `prompt` 头部并保留尾部与 `[The start of this message was omitted.]\n` 前缀。
 */
export async function fitTraeV5Messages(
  messages: unknown,
  sees: boolean,
  imageIds: ReadonlyMap<string, string> | null | undefined,
  tools: ReadonlyMap<string, DeclaredTraeTool>,
  inputTokenBudget = TRAE_V5_DEFAULT_INPUT_TOKENS,
): Promise<FittedV5Conversation> {
  const all = await readV5Conversation(messages, sees, imageIds)
  const toolText = tools.size > 0 ? JSON.stringify([...tools.values()]) : ''
  const budget = Math.max(
    inputTokenBudget - Math.ceil(toolText.length * 0.35) - 200,
    Math.ceil(inputTokenBudget / 4),
  )

  if (v5EstimateTokens(wholeConversationText(all)) <= budget || !Array.isArray(messages)) {
    return all
  }

  const validMsgs = messages.filter((m): m is Record<string, unknown> => typeof m === 'object' && m !== null)
  const isSys = (m: Record<string, unknown>): boolean => /^(system|developer)$/i.test(String(m.role ?? ''))
  const sys = validMsgs.filter(isSys)
  const rest = validMsgs.filter((m) => !isSys(m))

  const estimateSingle = (m: Record<string, unknown>): number => {
    const flat = flattenTraeMessages([m], { sees: false })
    const text = flat !== null
      ? (flat.system !== '' ? `${flat.system}\n\n${flat.prompt}` : flat.prompt)
      : plainPromptOfMessages([m])
    return v5EstimateTokens(text) + 10
  }

  const sysCosts = sys.map(estimateSingle)
  const restCosts = rest.map(estimateSingle)

  let left = budget - sysCosts.reduce((a, b) => a + b, 0) - 10
  let keepFirst = rest.length > 1 && (restCosts[0] ?? 0) <= left / 4
  if (keepFirst) left -= restCosts[0] ?? 0

  let from = rest.length
  while (from > (keepFirst ? 1 : 0) && (restCosts[from - 1] ?? 0) <= left) {
    left -= restCosts[--from] ?? 0
  }
  if (rest.length > 0 && from === rest.length) from--

  const buildKept = async (): Promise<FittedV5Conversation> => {
    const selected: Record<string, unknown>[] = [
      ...sys,
      ...(from > (keepFirst ? 1 : 0) ? [{ role: 'system', content: OMITTED_MESSAGES_NOTE }] : []),
      ...(keepFirst && rest[0] !== undefined ? [rest[0]] : []),
      ...rest.slice(from),
    ]
    return await readV5Conversation(selected, sees, imageIds)
  }

  let out = await buildKept()
  while (true) {
    const over = v5EstimateTokens(wholeConversationText(out)) - budget
    if (over <= 0 || (!keepFirst && from >= rest.length - 1)) break
    if (from === rest.length - 1) {
      keepFirst = false
    } else {
      let trimmed = over
      while (trimmed > 0 && from < rest.length - 1) {
        trimmed -= restCosts[from++] ?? 0
      }
    }
    out = await buildKept()
  }

  if (v5EstimateTokens(wholeConversationText(out)) <= budget) return out

  const sysTokens = v5EstimateTokens(out.system)
  if (out.system !== '' && sysTokens <= budget / 2) {
    return {
      ...out,
      prompt: CUT_START_PREFIX + tailWithinBudget(out.prompt, Math.max(0, budget - sysTokens - 20)),
    }
  }
  return {
    ...out,
    system: '',
    prompt: CUT_START_PREFIX + tailWithinBudget(wholeConversationText(out), Math.max(0, budget - 20)),
  }
}

// ── v5 请求模板与构造（Issue #3031 / #3035 / #3042） ──

/** 构造两步工具调用引导规则（改写自 Trae-mouth Apache-2.0，仅在声明了 tools 时追加）。 */
function buildV5ToolRule(tools: ReadonlyMap<string, DeclaredTraeTool>): string {
  const first = tools.values().next().value
  const name = String(first?.name ?? 'ToolName').trim() || 'ToolName'
  const paramsObj = first?.parameters !== null && typeof first?.parameters === 'object'
    ? (first.parameters as Record<string, unknown>)
    : undefined
  const propsObj = paramsObj?.properties !== null && typeof paramsObj?.properties === 'object'
    ? (paramsObj.properties as Record<string, unknown>)
    : undefined
  const firstProp = propsObj === undefined ? undefined : Object.keys(propsObj)[0]
  const sampleParams = firstProp !== undefined ? `{"${firstProp}":"..."}` : '{...}'
  return [
    '',
    '',
    '[Tool use in this session]',
    'The tools of this session are loaded on demand: to use any tool you call ToolSearch first and then DeferExecuteTool, in exactly this form:',
    '1. ToolSearch({"tool_names":["<ToolName>"]})',
    '2. DeferExecuteTool({"toolName":"<ToolName>","params":{<arguments of the tool>}})',
    `Example: for the tool named ${name}, call ToolSearch({"tool_names":["${name}"]}) and then DeferExecuteTool({"toolName":"${name}","params":${sampleParams}}).`,
    'Every tool call goes through ToolSearch first and then DeferExecuteTool, even when the conversation above shows earlier tool calls in another form. Never write a tool call as plain text, and never end your turn with only a description of what you intend to do. If the task needs a tool, finish this turn with the DeferExecuteTool call.',
  ].join('\n')
}

function beijingClock(now = new Date()): { date: string; stamp: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(formatter.formatToParts(now).map((p) => [p.type, p.value]))
  const hh = parts.hour === '24' ? '00' : (parts.hour ?? '00')
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    stamp: `${parts.year}${parts.month}${parts.day} ${hh}:${parts.minute}:${parts.second}, ${parts.weekday}`,
  }
}

function v5ReasoningLevelOf(effort: unknown): string {
  const key = String(effort ?? '').trim().toLowerCase()
  return V5_REASONING_LEVELS[key] ?? 'high'
}

/** 构造 Trae CN 3.4.44 `v5template.json` 基准骨架（零 `fs.readFileSync`，纯对象工厂）。 */
function buildV5BaseEnvelope(): Record<string, unknown> {
  return {
    run_context: {
      agent: {
        agent_type: 'solo_agent',
        agent_id: 'solo_agent',
        agent_name: 'Agent',
        model_name: '',
        config_name: '',
        function: 'solo_agent',
        is_custom_model: false,
        provider: '',
        mode_type: 0,
        config_source: 1,
        access_type: 0,
      },
      capabilities: {
        available_tool_list: [],
        mcp_tool_names: {},
        mcp_tools: [],
        sub_session_agent_groups: {},
        skills: [],
        available_plugins: [],
        connectors: [],
        authorization_service_mode: 'connector',
        supports_server_skills: true,
        mcp_folder_base_path: '',
      },
      base_render_context: {
        render_context: {
          variables: '{}',
        },
        extra_config: {
          enable_todo_list: true,
          enable_core_memory: false,
          enable_ask_user_question_tool_user_config: true,
          enable_init_command_user_config: false,
          enable_chat_memory_user_config: true,
          hooks_configured: false,
          enable_cloud_memory_client_config: false,
        },
      },
      observation: { session_type: 'side_chat' },
      history_message_limit: 1000,
    },
    history_id_list: [],
    input: {
      user_message: {
        messages: [],
        materials: {
          references: {
            current_file: null,
            hash_files: null,
            hash_codes: null,
            hash_folder_paths: null,
            hash_code_browser_selections: null,
            hash_log_messages: null,
            workspace_contexts: null,
            selected_code_snippets: null,
            terminal_selections: null,
            unit_test_target: null,
            user_interaction_contexts: null,
            document_contexts: null,
            search_reference_data: null,
            code_language_environment: null,
            file_changes_summary: null,
            hash_folder_ls_paths: null,
            lint_errors: null,
            hash_rules: null,
            file_changes_context: null,
            resolved_slash_commands: null,
            chat_memory_context: null,
            user_uploaded_files: null,
            user_comment_text_data: null,
            user_comment_sheet_data: null,
            hooks: null,
            scheduled_task_context: null,
            artifact_refs: null,
            lark_doc_refs: null,
            lark_contact_refs: null,
            conversation_selections: null,
            message_references: null,
          },
          chat_memory_context: { user_profile: null, project_memory: null, recent_topics: [] },
          goal: { reason: 4 },
          session_initial_items: null,
        },
        skill_list_changed: false,
      },
    },
    turn_context: {
      todo_list: [],
      explicit_skill_names: [],
      is_user_retry: false,
      todo_list_source: 'todo',
    },
    options: { reasoning_effort_level: 'high' },
    render_state: { current_mode: '', plan_mode_activated: false, notify_user_status: '' },
    turn: { user_message_id: '', conversation_id: '', agent_run_id: '' },
    biz_context: { repo_urls: null, window_type: 'Agent' },
    compaction_capabilities: {
      recovery: true,
      precompute: true,
      finish_idle_precompute: true,
      sync_wait_async: true,
    },
    output_length_recovery_supported: true,
    trustlayer_context: {},
  }
}

function buildV5RenderVariables(input: {
  prompt: string
  uid: string
  umid: string
  clock: { date: string; stamp: string }
}): string {
  return JSON.stringify({
    agent_type: 'solo_agent',
    approvals_reviewer: 'user',
    assistant_onboarding_first_user_input: false,
    assistant_onboarding_messages: '',
    available_terminals: '',
    available_terminals_count: 5,
    badge_clickable: true,
    blacklist_commands:
      'rm, unlink, shred, del, erase, rd, rmdir, ri, Remove-Item, dd, truncate, mv, copy, xcopy, cpi, copy-item, mi, move, move-item, Set-Content, Out-File, kill, chmod, killall, pkill, chown',
    chat_memory_folder: '',
    computer_use_exec_version: 1,
    conversation_name: 'New chat',
    current_time: input.clock.stamp,
    date: input.clock.date,
    disable_prompt_selected_code: false,
    empty_todo_list: true,
    enable_dynamic_ui: true,
    enable_dynamic_ui_with_user_preference: true,
    enable_todo_list: true,
    environment_context: '',
    external_memory_context: JSON.stringify({
      schemaVersion: 1,
      requestId: input.umid,
      settingsRevision: 0,
      enabled: false,
      status: 'disabled',
      text: '',
    }),
    finish_tool_name: 'finish',
    global_rule: '',
    has_terminal_info: true,
    home_dir: '/root',
    input: input.prompt,
    is_command: false,
    is_git_sandbox: false,
    is_inline_chat: false,
    is_remote_req: false,
    is_solo_mode: true,
    is_use_npmmirror: 'false',
    is_workspace_folder_changed: false,
    is_worktree: false,
    language_settings: 'zh-cn',
    locale: 'en',
    max_terminals_count: 5,
    os_version: 'Windows 11 Pro for Workstations',
    project_assistant_onboarding_first_user_input: false,
    project_chat_memory_folder: '',
    project_id_for_chat_memory: '',
    project_name: '',
    raw_input: input.prompt,
    response_can_be_text: false,
    runtime_environment_context: '',
    sandbox_mode_enabled: 'false',
    system_type: 'Windows',
    terminal_shell_type: 'powershell5',
    text_to_image_url: 'https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image',
    unique_user_id: input.uid,
    upload_dir: '',
    user_data_dir: '',
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_id: '',
    workspace_path: '',
    workspace_rule: '',
  })
}

export interface TraeV5EnterpriseOption {
  /** 企业内置模型的真实供应商标识（来自 `model_detail_list[].provider`，如 `volcengine`、`aliyuncs`）。 */
  provider: string
  /** 企业控制台 host（如 `https://console.enterprise.trae.cn`）；空串则回落默认 billing host。 */
  host?: string
}

export interface BuildTraeV5RequestOptions {
  appId: string
  billingHost?: string
  effort?: string
  sees?: boolean
  imageIds?: ReadonlyMap<string, string> | null
  fn?: string
  enterprise?: TraeV5EnterpriseOption | null
  inputTokenBudget?: number
  now?: Date
  sealOptions?: SealV5Options
}

export interface BuiltTraeV5Request {
  host: string
  url: string
  headers: Record<string, string>
  body: string
  obj: Record<string, unknown>
  cfg: string
  userMessageId: string
  tools: string[]
  enterprise: boolean
}

/**
 * 构建密封后的 `POST /api/agent/v5/generate` 请求。
 *
 * - 常规预设模型：路由至 `billingHost`（`api5-normal.mchost.guru`），`config_source: 1`；
 * - 企业内置模型（Issue #3042）：路由至企业控制台 `enterprise.host`（如 `console.enterprise.trae.cn`），
 *   设置 `config_source: 2`、`is_custom_model: true`、`provider: enterprise.provider`，
 *   发送裸 `config_name`（绝不套用隐藏预设别名表 `TRAE_V5_MODEL_ALIAS`）；
 * - 若会话无有效文本内容返回 `null`。
 */
export async function buildTraeV5Request(
  req: Record<string, unknown>,
  credential: ProviderCredential,
  model: string,
  options: BuildTraeV5RequestOptions,
): Promise<BuiltTraeV5Request | null> {
  const offered = offeredTraeTools(req)
  const toolMap = new Map<string, DeclaredTraeTool>(offered.map((t) => [t.name, t]))
  const sees = options.sees ?? true
  const asked = await fitTraeV5Messages(
    req.messages,
    sees,
    options.imageIds,
    toolMap,
    options.inputTokenBudget ?? TRAE_V5_DEFAULT_INPUT_TOKENS,
  )
  const base = wholeConversationText(asked)
  if (base.trim() === '') return null

  const prompt = base + (toolMap.size > 0 ? buildV5ToolRule(toolMap) : '')
  const rawModel = String(model || req.model || '').trim().replace(/^trae-cn\//i, '')
  const enterprise = options.enterprise ?? null
  // 企业内置模型保持原名（不走隐藏预设别名映射）
  const cfg = enterprise !== null ? rawModel : (TRAE_V5_MODEL_ALIAS[rawModel] ?? rawModel)
  if (cfg === '') return null

  const envelope = buildV5BaseEnvelope()
  const umid = randomHexBytes(12)
  envelope.turn = {
    user_message_id: umid,
    conversation_id: crypto.randomUUID().replaceAll('-', ''),
    agent_run_id: `arun_${randomHexBytes(10)}`,
  }

  const runContext = envelope.run_context as Record<string, unknown>
  const agent = runContext.agent as Record<string, unknown>
  agent.model_name = cfg
  agent.config_name = cfg

  if (enterprise !== null) {
    agent.config_source = 2
    agent.is_custom_model = true
    agent.provider = String(enterprise.provider ?? '')
  }

  const fnName = String(options.fn ?? '').trim()
  if (fnName !== '') {
    agent.agent_type = fnName
    agent.agent_id = fnName
    agent.function = fnName
    agent.agent_name = fnName === 'solo_agent' ? 'Agent' : fnName
  }

  const optsObj = envelope.options as Record<string, unknown>
  optsObj.reasoning_effort_level = v5ReasoningLevelOf(
    options.effort ?? req.reasoning_effort ?? req.reasoningEffort,
  )

  const inputObj = envelope.input as Record<string, unknown>
  const userMessage = inputObj.user_message as Record<string, unknown>
  userMessage.messages = [
    { type: 'text', text_content: prompt },
    ...asked.ids.map((image_id) => ({ type: 'image', image_id })),
  ]

  const baseRender = runContext.base_render_context as Record<string, unknown>
  const renderContext = baseRender.render_context as Record<string, unknown>
  renderContext.variables = buildV5RenderVariables({
    prompt,
    uid: credential.extras.device_id || credential.uid,
    umid,
    clock: beijingClock(options.now ?? new Date()),
  })

  const capabilities = runContext.capabilities as Record<string, unknown>
  if (toolMap.size > 0) {
    capabilities.available_tool_list = ['ToolSearch', 'DeferExecuteTool']
    capabilities.mcp_tool_names = { client: [...toolMap.keys()] }
    capabilities.mcp_tools = [
      {
        server_name: 'client',
        server_label: null,
        description: null,
        defer_loading_server_name: 'client',
        tools: [...toolMap.values()].map((fn) => ({
          name: fn.name,
          label: null,
          full_label: fn.name,
          description: fn.description,
          input_schema: typeof fn.parameters === 'string' ? fn.parameters : JSON.stringify(fn.parameters),
        })),
      },
    ]
  } else {
    capabilities.available_tool_list = []
    capabilities.mcp_tool_names = {}
    capabilities.mcp_tools = []
  }

  const sealed = await sealV5(JSON.stringify(envelope), options.sealOptions)
  const billingHost = (options.billingHost ?? TRAE_BILLING_HOST).replace(/\/+$/, '')
  const rawHost = enterprise?.host !== undefined && enterprise.host.trim() !== ''
    ? enterprise.host.trim()
    : billingHost
  const host = rawHost.replace(/\/+$/, '')

  return {
    host,
    url: `${host}${TRAE_V5_PATH}`,
    headers: v5Headers(credential, sealed, options.appId, options.now?.getTime() ?? Date.now()),
    body: sealed.body,
    obj: envelope,
    cfg,
    userMessageId: umid,
    tools: [...toolMap.keys()],
    enterprise: enterprise !== null,
  }
}

// ── DeferExecuteTool 深层分片参数合并（commit 9f72fb9d + c7fa6fb0） ──

/**
 * 递归合并 `tool_call_delta` 分片对象：
 * - 任意深度字符串：若新片以已有值开头则采纳累积形态，否则拼接增量 `cur + v`；
 * - 任意深度普通对象：按键递归合并，防止 `{"params":{"command":"..."}}` 被最后一片覆盖截断。
 */
export function mergeV5Value(
  dst: Record<string, unknown>,
  src: Record<string, unknown>,
): Record<string, unknown> {
  for (const [key, value] of Object.entries(src)) {
    const cur = dst[key]
    if (typeof value === 'string') {
      dst[key] = typeof cur === 'string' && cur.length > 0
        ? (value.startsWith(cur) ? value : cur + value)
        : value
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const target = cur !== null && typeof cur === 'object' && !Array.isArray(cur)
        ? (cur as Record<string, unknown>)
        : {}
      dst[key] = mergeV5Value(target, value as Record<string, unknown>)
    } else {
      dst[key] = value
    }
  }
  return dst
}

/**
 * 合并 `tool_call_delta` 收集到的全部 `arguments_delta` 片段：
 * 1. 先尝试 `JSON.parse(pieces.join(''))`（处理标准按任意字节位置切分的 JSON 文本流）；
 * 2. 否则逐片解析为 JSON 对象后通过 {@link mergeV5Value} 递归拼接。
 */
export function mergeV5Args(pieces: readonly unknown[]): Record<string, unknown> {
  const strPieces = pieces.filter((p): p is string => typeof p === 'string')
  if (strPieces.length === pieces.length && strPieces.length > 0) {
    try {
      const whole = JSON.parse(strPieces.join('')) as unknown
      if (whole !== null && typeof whole === 'object' && !Array.isArray(whole)) {
        return whole as Record<string, unknown>
      }
    } catch {
      // 非单段完整 JSON，退回逐片对象深合并
    }
  }

  let out: Record<string, unknown> = {}
  for (const piece of pieces) {
    let obj: unknown = piece
    if (typeof obj === 'string') {
      try {
        obj = JSON.parse(obj)
      } catch {
        continue
      }
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) continue
    out = mergeV5Value(out, obj as Record<string, unknown>)
  }
  return out
}

// ── v5 SSE 解析与代理循环（Issue #3031 / #3035） ──

interface RawSseEvent {
  event: string
  data: unknown
}

async function* readRawSse(
  stream: ReadableStream<Uint8Array>,
  options: { idleMs?: number } = {},
): AsyncGenerator<RawSseEvent> {
  const idleMs = options.idleMs ?? 0
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let event = ''
  let dataLines: string[] = []

  const flush = (): RawSseEvent | null => {
    if (dataLines.length === 0) {
      event = ''
      return null
    }
    const raw = dataLines.join('\n')
    dataLines = []
    let parsed: unknown = raw
    try {
      parsed = JSON.parse(raw)
    } catch {
      // 保留原始文本
    }
    const evName = event !== ''
      ? event
      : (parsed !== null && typeof parsed === 'object'
        ? String((parsed as Record<string, unknown>).event ?? (parsed as Record<string, unknown>).type ?? '')
        : '')
    event = ''
    return { event: evName, data: parsed }
  }

  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const readResult = await (idleMs > 0
        ? Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error('idle') as Error & { stall?: boolean }
              err.stall = true
              reject(err)
            }, idleMs)
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })
        : reader.read())

      if (readResult.done) break
      buf += decoder.decode(readResult.value, { stream: true })
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        let line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          const item = flush()
          if (item !== null) yield item
        } else if (line.startsWith(':')) {
          // 忽略注释心跳行
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim()
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''))
        }
        nl = buf.indexOf('\n')
      }
    }

    if (buf.trim() !== '') {
      const line = buf.replace(/\r$/, '')
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      else if (line.startsWith('event:')) event = line.slice(6).trim()
    }
    const tail = flush()
    if (tail !== null) yield tail
  } finally {
    try { await reader.cancel() } catch { /* 忽略 */ }
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }
}

export interface V5NormalizedUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  reasoning_tokens?: number
}

interface UsageAccumulator {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  reasoning_tokens: number
}

function accumulateV5Usage(acc: UsageAccumulator | null, raw: Record<string, unknown>): UsageAccumulator | null {
  const p = Number(raw.prompt_tokens ?? raw.input_tokens) || 0
  const c = Number(raw.completion_tokens ?? raw.output_tokens) || 0
  if (p === 0 && c === 0) return acc
  const r = Number(raw.reasoning_tokens) || 0
  const cr = Number(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens) || 0
  const cw = Number(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens) || 0
  if (acc === null) {
    return {
      prompt_tokens: p,
      completion_tokens: c,
      total_tokens: p + c,
      cache_read_input_tokens: cr,
      cache_creation_input_tokens: cw,
      reasoning_tokens: r,
    }
  }
  acc.completion_tokens += c
  acc.total_tokens = acc.prompt_tokens + acc.completion_tokens
  acc.reasoning_tokens += r
  acc.cache_read_input_tokens = Math.max(acc.cache_read_input_tokens, cr)
  acc.cache_creation_input_tokens = Math.max(acc.cache_creation_input_tokens, cw)
  return acc
}

function finalizeV5Usage(acc: UsageAccumulator | null): V5NormalizedUsage | null {
  if (acc === null) return null
  return {
    prompt_tokens: acc.prompt_tokens,
    completion_tokens: acc.completion_tokens,
    total_tokens: acc.total_tokens,
    ...(acc.cache_read_input_tokens > 0 ? { cache_read_input_tokens: acc.cache_read_input_tokens } : {}),
    ...(acc.cache_creation_input_tokens > 0 ? { cache_creation_input_tokens: acc.cache_creation_input_tokens } : {}),
    ...(acc.reasoning_tokens > 0 ? { reasoning_tokens: acc.reasoning_tokens } : {}),
  }
}

function formatToolSearchResponse(
  names: unknown,
  tools: ReadonlyMap<string, DeclaredTraeTool>,
): string {
  const all = [...tools.values()]
  const items: string[] = []
  const seen = new Set<string>()
  const list = Array.isArray(names) ? names : [names]

  const renderTool = (fn: DeclaredTraeTool): string => {
    let schema = fn.parameters
    if (typeof schema !== 'string') {
      try {
        schema = JSON.stringify(schema, null, 2)
      } catch {
        schema = '{}'
      }
    }
    return `## ${fn.name}\n${fn.description}\n\nParameters:\n\`\`\`json\n${String(schema)}\n\`\`\``
  }

  for (const rawName of list) {
    const fn = resolveDeclaredTool(tools, String(rawName ?? ''), { loose: true })
    if (fn === undefined || seen.has(fn.name)) continue
    seen.add(fn.name)
    items.push(renderTool(fn))
  }

  if (items.length === 0) {
    for (const fn of all.slice(0, 40)) {
      items.push(renderTool(fn))
    }
  }
  if (items.length === 0) return 'No tools are available to this client.'
  return `Found ${items.length} tool(s). Use DeferExecuteTool to invoke them.\n\n${items.join('\n\n')}`
}

export interface V5OutputToolCall {
  index: number
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type TraeV5Event =
  | { event: 'output'; data: { response?: string; reasoning_content?: string; tool_calls?: V5OutputToolCall[] } }
  | { event: 'token_usage'; data: V5NormalizedUsage }
  | { event: 'done'; data: { finish_reason: string } }
  | { event: 'error'; data: { code: string | number | null; message: string } }

export interface ReadTraeV5EventsOptions {
  credential: ProviderCredential
  appId: string
  v5: BuiltTraeV5Request
  req: Record<string, unknown>
  signal?: AbortSignal
  stallMs?: number
  fetcher?: typeof fetch
}

/**
 * 消费 `v5/generate` SSE 流并推进内置代理状态机，产出统一的 v3 兼容事件流：
 * - 实时流式产出 `reasoning_delta` / `output_text_delta`；
 * - 自动响应 `ToolSearch`（回传已声明工具的 JSON Schema）；
 * - 深度合并 `DeferExecuteTool` 分片参数，并按中文安全规则（`loose: false`）解析工具名；
 * - 检测到被拒裸名工具调用（含 history 对象形态）或纯推理无正文时，基于 `context_id` + `history_id_list` 自动续问；
 * - 长时间无进展（仅 `progress_notice` 或静默）终止并返回 `V5_STALL`。
 */
export async function* readTraeV5Events(
  initialBody: ReadableStream<Uint8Array>,
  options: ReadTraeV5EventsOptions,
): AsyncGenerator<TraeV5Event> {
  const fetcher = options.fetcher ?? fetch
  const stallMs = options.stallMs ?? TRAE_V5_DEFAULT_STALL_MS
  const offered = offeredTraeTools(options.req)
  const toolMap = new Map<string, DeclaredTraeTool>(offered.map((t) => [t.name, t]))

  const obj = options.v5.obj
  const turn = obj.turn
  const turnContext = obj.turn_context
  const reqOptions = obj.options
  const renderState = obj.render_state
  const bizContext = obj.biz_context
  const compaction = obj.compaction_capabilities

  const ctxState: { ctx: string; hist: string[] } = { ctx: '', hist: [] }
  let currentBody: ReadableStream<Uint8Array> = initialBody
  let aggregatedUsage: UsageAccumulator | null = null

  const MAX_ROUNDS = 10
  const THOUGHT_ROUNDS = 3
  const REJECT_ROUNDS = 2
  let saidText = false
  let reasoned = false
  let thinkRounds = 0
  let toolRounds = 0

  const continueTurn = async (text = THINK_ON_PROMPT): Promise<ReadableStream<Uint8Array> | null> => {
    if (ctxState.ctx === '') return null
    const payload = {
      context_id: ctxState.ctx,
      history_id_list: [...ctxState.hist],
      input: { user_message: { messages: [{ type: 'text', text_content: text }] } },
      turn_context: turnContext,
      options: reqOptions,
      render_state: renderState,
      turn,
      biz_context: bizContext,
      compaction_capabilities: compaction,
      output_length_recovery_supported: true,
      trustlayer_context: {},
    }
    const sealed = await sealV5(JSON.stringify(payload))
    try {
      const res = await fetchWithHeaderTimeout(
        fetcher,
        options.v5.url,
        {
          method: 'POST',
          headers: v5Headers(options.credential, sealed, options.appId),
          body: sealed.body,
        },
        options.signal,
        TRAE_V5_DEFAULT_STALL_MS,
        'Trae CN v5 continueTurn',
      )
      if (!res.ok || res.body === null) {
        await res.body?.cancel().catch(() => {})
        return null
      }
      return res.body
    } catch {
      return null
    }
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    // 下一轮的响应体只能由下次循环消费，最后一轮不能再发起续问。
    const lastRound = round + 1 === MAX_ROUNDS
    let finish = ''
    let status = 'completed'
    let roundUsage: UsageAccumulator | null = null
    let streamErr: { code: string | number | null; message: string } | null = null
    const calls = new Map<string, { id: string; name: string; pieces: string[]; target: string }>()
    const roundRejected: string[] = []
    let stalled = false
    let lastProgress = Date.now()

    try {
      for await (const { event, data } of readRawSse(currentBody, { idleMs: stallMs })) {
        const d = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {}
        const now = Date.now()
        if (V5_PROGRESS_EVENTS.has(event)) {
          lastProgress = now
        } else if (stallMs > 0 && now - lastProgress > stallMs) {
          stalled = true
          break
        }

        if (event === 'error') {
          const rawCode = d.code
          const code = typeof rawCode === 'number' || typeof rawCode === 'string' ? rawCode : null
          streamErr = {
            code,
            message: String(d.message ?? d.msg ?? d.error ?? 'Trae CN v5 returned an error'),
          }
          break
        }
        if (event === 'context_config') {
          if (ctxState.ctx === '' && d.context_id != null) {
            ctxState.ctx = String(d.context_id)
          }
          continue
        }
        if (event === 'history') {
          const hist = d.history !== null && typeof d.history === 'object'
            ? (d.history as Record<string, unknown>)
            : undefined
          const hid = hist?.history_id != null ? String(hist.history_id) : ''
          if (hid !== '' && !ctxState.hist.includes(hid)) ctxState.hist.push(hid)
          // 检测被 v5 拒绝的裸名工具调用（兼容 messages 为字符串或对象/数组）
          const src = String(hist?.source ?? '').trim()
          const rawMessages = hist?.messages
          const said = typeof rawMessages === 'string' ? rawMessages : JSON.stringify(rawMessages ?? '')
          if (src !== '' && !roundRejected.includes(src) && /not available in given tool list/i.test(said)) {
            roundRejected.push(src)
          }
          continue
        }
        if (event === 'reasoning_delta') {
          if (typeof d.delta === 'string' && d.delta.length > 0) {
            reasoned = true
            yield { event: 'output', data: { reasoning_content: d.delta } }
          }
          continue
        }
        if (event === 'output_text_delta') {
          if (typeof d.delta === 'string' && d.delta.length > 0) {
            if (d.delta.trim() !== '') saidText = true
            yield { event: 'output', data: { response: d.delta } }
          }
          continue
        }
        if (event === 'tool_call_delta') {
          const key = String(d.tool_call_id ?? d.id ?? d.index ?? '')
          let entry = calls.get(key)
          if (entry === undefined) {
            entry = { id: String(d.tool_call_id ?? ''), name: '', pieces: [], target: '' }
            calls.set(key, entry)
          }
          if (d.tool_name != null && String(d.tool_name) !== '') entry.name = String(d.tool_name)
          if (d.execution_target != null && String(d.execution_target) !== '') {
            entry.target = String(d.execution_target)
          }
          if (typeof d.arguments_delta === 'string' && d.arguments_delta.length > 0) {
            entry.pieces.push(d.arguments_delta)
          }
          continue
        }
        if (event === 'token_usage') {
          roundUsage = accumulateV5Usage(roundUsage, d)
          continue
        }
        if (event === 'request_completion') {
          status = String(d.status ?? status)
          finish = String(d.finish_reason ?? d.stop_reason ?? '')
          if (finish === '' && status === 'completed') finish = 'stop'
          break
        }
      }
    } catch (err) {
      if ((err as { stall?: boolean } | null)?.stall === true) {
        stalled = true
      } else {
        throw err
      }
    }

    if (stalled) {
      yield {
        event: 'error',
        data: {
          code: 'V5_STALL',
          message: `Trae CN v5 made no progress for ${Math.round(stallMs / 1000)}s (model ${options.v5.cfg})`,
        },
      }
      return
    }
    if (streamErr !== null) {
      yield { event: 'error', data: streamErr }
      return
    }
    if (finish === '') {
      const stopped = status !== '' && status !== 'completed'
      yield {
        event: 'error',
        data: stopped
          ? { code: `V5_${status.toUpperCase()}`, message: `Trae's v5 turn ended as ${status}` }
          : { code: null, message: "Trae's v5 stream ended before its turn did" },
      }
      return
    }

    if (roundUsage !== null) {
      aggregatedUsage = accumulateV5Usage(aggregatedUsage, {
        prompt_tokens: roundUsage.prompt_tokens,
        completion_tokens: roundUsage.completion_tokens,
        reasoning_tokens: roundUsage.reasoning_tokens,
        cache_read_input_tokens: roundUsage.cache_read_input_tokens,
        cache_creation_input_tokens: roundUsage.cache_creation_input_tokens,
      })
    }

    const parsedCalls = [...calls.values()]
      .filter((c) => c.name !== '')
      .map((c) => ({ id: c.id, name: c.name, target: c.target, args: mergeV5Args(c.pieces) }))

    const isClientExecutable = (c: { name: string }): boolean => {
      if (c.name === 'DeferExecuteTool') return true
      if (c.name === 'ToolSearch') return false
      return toolMap.has(c.name) || [...toolMap.keys()].some((n) => n.toLowerCase() === c.name.toLowerCase())
    }

    const realCalls = parsedCalls.filter(isClientExecutable)
    const searchCalls = parsedCalls.filter((c) => c.name === 'ToolSearch')

    // 1. ToolSearch 发现轮：自动回传已声明工具 schema 并继续请求同一 v5.url
    if (finish === 'tool_calls' && searchCalls.length > 0 && realCalls.length === 0) {
      if (lastRound) break
      const results = searchCalls.map((c) => {
        const a = c.args
        const names = Array.isArray(a.tool_names)
          ? a.tool_names
          : Array.isArray(a.names)
            ? a.names
            : a.tool_name != null
              ? [a.tool_name]
              : a.query != null
                ? [a.query]
                : []
        return {
          tool_call_id: c.id !== '' ? c.id : `call_${randomHexBytes(8)}`,
          tool_name: 'ToolSearch',
          status: 'success',
          content: formatToolSearchResponse(names, toolMap),
          is_truncated: false,
        }
      })

      if (ctxState.ctx === '') {
        yield { event: 'error', data: { code: null, message: "Trae's v5 stream gave no context_id for its continuation" } }
        return
      }

      const payload = {
        context_id: ctxState.ctx,
        history_id_list: [...ctxState.hist],
        input: {
          tool_results: {
            results,
            materials: { goal: { reason: 4 }, session_initial_items: null },
          },
        },
        turn_context: turnContext,
        options: reqOptions,
        render_state: renderState,
        turn,
        biz_context: bizContext,
        compaction_capabilities: compaction,
        output_length_recovery_supported: true,
        trustlayer_context: {},
      }

      const sealed = await sealV5(JSON.stringify(payload))
      let res: Response
      try {
        res = await fetchWithHeaderTimeout(
          fetcher,
          options.v5.url,
          {
            method: 'POST',
            headers: v5Headers(options.credential, sealed, options.appId),
            body: sealed.body,
          },
          options.signal,
          TRAE_V5_DEFAULT_STALL_MS,
          'Trae CN v5 ToolSearch',
        )
      } catch (err) {
        yield {
          event: 'error',
          data: {
            code: null,
            message: `Trae CN v5 continuation failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        }
        return
      }

      if (!res.ok || res.body === null) {
        const text = await res.text().catch(() => '')
        let code: string | number | null = null
        let message = text.slice(0, 300)
        try {
          const j = JSON.parse(text) as Record<string, unknown>
          if (typeof j.code === 'number' || typeof j.code === 'string') code = j.code
          if (typeof j.message === 'string' && j.message !== '') message = j.message
        } catch {
          // 忽略非 JSON
        }
        yield { event: 'error', data: { code, message: message || `HTTP ${res.status}` } }
        return
      }
      currentBody = res.body
      continue
    }

    // 2. 模型调用了客户端未声明的工具名
    if (finish === 'tool_calls' && parsedCalls.length > 0 && realCalls.length === 0) {
      const names = parsedCalls.map((c) => c.name).join(', ')
      yield {
        event: 'error',
        data: { code: null, message: `Trae CN v5 called a tool this client did not declare: ${names}` },
      }
      return
    }

    // 3. 被拒裸名工具调用 / finish_reason=tool_calls 但缺失调用：仅在客户端确有 tools 且未写出正文时提醒重试
    if (
      realCalls.length === 0
      && toolMap.size > 0
      && (finish === 'tool_calls' || (roundRejected.length > 0 && !saidText))
      && toolRounds < REJECT_ROUNDS
    ) {
      if (lastRound) break
      toolRounds++
      const named = roundRejected.slice(0, 3)
      const promptText = named.length > 0
        ? `Your previous turn called the tool ${named.join(', ')} directly by its bare name and the call was refused. Every tool call in this session goes through ToolSearch first and then DeferExecuteTool. Make the call now in exactly that form: ToolSearch({"tool_names":["${named[0]}"]}) and then DeferExecuteTool({"toolName":"${named[0]}","params":{<arguments of the tool>}}).`
        : 'Your previous turn ended as a tool call turn without a tool call being made. Every tool call in this session goes through ToolSearch first and then DeferExecuteTool. If the task needs a tool, make the call now in exactly that form: ToolSearch({"tool_names":["<ToolName>"]}) and then DeferExecuteTool({"toolName":"<ToolName>","params":{<arguments of the tool>}}).'
      const nextBody = await continueTurn(promptText)
      if (nextBody !== null) {
        currentBody = nextBody
        continue
      }
    }

    // 4. 仅推理无正文也无工具调用：续问要求直接回答（纯空响应不续问，交网关容灾）
    if (
      realCalls.length === 0
      && !saidText
      && reasoned
      && finish !== 'tool_calls'
      && thinkRounds < THOUGHT_ROUNDS
    ) {
      if (lastRound) break
      thinkRounds++
      const nextBody = await continueTurn(THINK_ON_PROMPT)
      if (nextBody !== null) {
        currentBody = nextBody
        continue
      }
    }

    // 5. 输出真实工具调用（强制 loose: false，防未声明工具/中文名误匹配）
    if (realCalls.length > 0) {
      const toolCalls: V5OutputToolCall[] = []
      for (const c of realCalls) {
        let name = c.name
        let args: Record<string, unknown> = c.args
        if (name === 'DeferExecuteTool') {
          const tn = String(args.toolName ?? args.tool_name ?? args.name ?? '').trim()
          let params: unknown = args.params ?? args.arguments ?? args.input ?? args.args ?? {}
          if (typeof params === 'string') {
            try {
              params = JSON.parse(params)
            } catch {
              params = { input: params }
            }
          }
          if (params === null || typeof params !== 'object' || Array.isArray(params)) params = {}
          // ⚠️ loose 必须为 false：未声明的 "Bash" 绝不能误触发 "kill_bash"，"写入" 绝不能误触发 "读取"
          const resolved = resolveDeclaredTool(toolMap, tn, { loose: false })
          name = resolved?.name ?? (tn || name)
          args = params as Record<string, unknown>
        } else {
          const resolved = resolveDeclaredTool(toolMap, name, { loose: false })
          if (resolved !== undefined) name = resolved.name
        }
        if (name === '' || name === 'DeferExecuteTool') continue
        toolCalls.push({
          index: toolCalls.length,
          id: c.id !== '' ? c.id : `call_${randomHexBytes(8)}`,
          type: 'function',
          function: {
            name,
            arguments: JSON.stringify(args),
          },
        })
      }

      const finalUsage = finalizeV5Usage(aggregatedUsage)
      if (toolCalls.length > 0) {
        yield { event: 'output', data: { tool_calls: toolCalls } }
        if (finalUsage !== null) yield { event: 'token_usage', data: finalUsage }
        yield { event: 'done', data: { finish_reason: 'tool_calls' } }
      } else {
        if (finalUsage !== null) yield { event: 'token_usage', data: finalUsage }
        yield { event: 'done', data: { finish_reason: 'stop' } }
      }
      return
    }

    const finalUsage = finalizeV5Usage(aggregatedUsage)
    if (finalUsage !== null) yield { event: 'token_usage', data: finalUsage }
    yield { event: 'done', data: { finish_reason: finish || 'stop' } }
    return
  }

  yield { event: 'error', data: { code: null, message: 'Trae CN v5 took too many tool-discovery rounds' } }
}

// ── Settled Record 商业账单/缓存读取（Issue #3038 / 0.2.99） ──

export interface TraeTurnBilling {
  credits: number | null
  cacheRead: number | null
}

interface RawBillingRecord {
  credits: number | null
  cacheRead: number | null
  input: number | null
  output: number | null
}

function readNumOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const num = typeof value === 'string' ? Number(value.trim()) : Number(value)
  return Number.isFinite(num) ? num : null
}

async function readSingleBillingRecord(
  credential: ProviderCredential,
  sessionId: string,
  billingHost: string,
  budgetMs: number,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<RawBillingRecord | null | false> {
  if (billingHost === '') return false
  const url = `${billingHost.replace(/\/+$/, '')}${TRAE_BILLING_USAGE_PATH}`
  const timeoutMs = Math.max(50, Math.min(BILLING_SINGLE_TIMEOUT_MS, budgetMs))
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const reqSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])

  try {
    const res = await fetcher(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Cloud-IDE-JWT ${credential.accessToken}`,
      },
      body: JSON.stringify({ session_id: sessionId }),
      signal: reqSignal,
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      // 4xx 不会再落账，立即放弃；429/5xx 可在等待窗口内重试
      return res.status === 429 || res.status >= 500 ? null : false
    }
    const payload = (await res.json()) as Record<string, unknown>
    const data = payload.data !== null && typeof payload.data === 'object'
      ? (payload.data as Record<string, unknown>)
      : payload
    const code = String(data.code ?? payload.code ?? 0)
    if (code !== '0') return false

    const bill = (data.user_usage_group_by_session ?? data.userUsageGroupBySession ?? data) as Record<string, unknown>
    const info = (bill?.extra_info ?? bill?.extraInfo ?? {}) as Record<string, unknown>
    const bySource = bill?.credits_by_source ?? bill?.creditsBySource
    const fromSource = bySource !== null && typeof bySource === 'object'
      ? Object.values(bySource as Record<string, unknown>)
        .map(readNumOrNull)
        .filter((v): v is number => v !== null)
      : []

    let credits: number | null = null
    if (fromSource.length > 0) {
      credits = fromSource.reduce((acc, v) => acc + v, 0)
    } else {
      for (const key of BILLING_CREDITS_KEYS) {
        const val = readNumOrNull(bill?.[key])
        if (val !== null) {
          credits = val
          break
        }
      }
    }

    const cacheRead = readNumOrNull(info.cache_read_token ?? info.cacheReadToken)
    const input = readNumOrNull(info.input_token ?? info.inputToken)
    const output = readNumOrNull(info.output_token ?? info.outputToken)

    if ((credits ?? 0) > 0 || (input ?? 0) > 0 || (output ?? 0) > 0 || (cacheRead ?? 0) > 0) {
      return { credits, cacheRead, input, output }
    }
    return null
  } catch {
    return signal?.aborted === true ? false : null
  }
}

export interface FetchTraeTurnBillingOptions {
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
  billingHost?: string
  signal?: AbortSignal
  waitMs?: number
  settleDelaysMs?: readonly number[]
  fetcher?: typeof fetch
}

/**
 * 按 v5 本轮 `user_message_id` 轮询商业结算记录（`POST /api/v1/commercial/get_session_usage`），
 * 提取真实 `cache_read_token` 与 `credits`。
 *
 * 为什么必须查 settled record（Issue #3038 / 0.2.99）：
 * - v5 的 `conversation_id` 每轮全新生成，无法查账，只有 `user_message_id` 对应本轮记录；
 * - v5 SSE 的 `token_usage` 经常回 `cache_read_input_tokens: 0` 且完全不带 `credits`，
 *   而 Trae 实际按缓存价计费并记入商业账单。
 */
export async function fetchTraeTurnBilling(
  credential: ProviderCredential,
  userMessageId: string,
  options: FetchTraeTurnBillingOptions = {},
): Promise<TraeTurnBilling | null> {
  if (userMessageId === '') return null
  const billingHost = (options.billingHost ?? TRAE_BILLING_HOST).replace(/\/+$/, '')
  const waitMs = options.waitMs ?? BILLING_DEFAULT_WAIT_MS
  const delays = options.settleDelaysMs ?? BILLING_SETTLE_DELAYS_MS
  const fetcher = options.fetcher ?? fetch
  const deadline = Date.now() + waitMs

  let record: RawBillingRecord | null = null
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now()
    const res = await readSingleBillingRecord(
      credential,
      userMessageId,
      billingHost,
      Math.max(50, remaining),
      options.signal,
      fetcher,
    )
    if (res === false) return null
    record = res
    // 新单轮会话要求 cacheRead 或 credits 真正落账，防止仅 input_token 写入时提前锁死 cached=0
    if (record !== null && ((record.cacheRead ?? 0) > 0 || (record.credits ?? 0) > 0)) {
      break
    }
    const left = deadline - Date.now() - (waitMs >= BILLING_LAST_GUARD_MS * 2 ? BILLING_LAST_GUARD_MS : 0)
    if (left <= 0 || options.signal?.aborted === true) break
    const pause = Math.min(left, delays[Math.min(attempt, delays.length - 1)] ?? 200)
    if (pause > 0) {
      await new Promise((resolve) => setTimeout(resolve, pause))
    }
  }

  if (record === null || !((record.cacheRead ?? 0) > 0 || (record.credits ?? 0) > 0)) {
    return null
  }

  const asked = Number(options.usage?.prompt_tokens) || 0
  const clampCache = (n: number | null): number | null => {
    if (n === null) return null
    return asked > 0 ? Math.min(n, asked) : n
  }

  // 一轮内多次模型调用时，账单记录的 input_token 是所有调用之和，需按本轮首调用比例折算缓存读数
  if (record.cacheRead !== null && asked > 0 && (record.input ?? 0) > asked) {
    return {
      credits: record.credits,
      cacheRead: clampCache(Math.round((record.cacheRead * asked) / (record.input as number))),
    }
  }
  return {
    credits: record.credits,
    cacheRead: clampCache(record.cacheRead),
  }
}

/**
 * 将 settled record 的 `credits` 与 `cacheRead` 合并进 OpenAI `usage` 对象：
 * - `credit`（单数）：供 free-llm-router 网关 `server.ts` 实时扣减本地积分快照；
 * - `credits`（复数）：兼容 Magpie 及按复数字段读取的客户端；
 * - `prompt_tokens_details.cached_tokens`：流本身未给出非零缓存命中时回填（供 Responses / Messages 网关读取）。
 */
export function mergeTraeBillingIntoUsage(
  usage: Record<string, unknown>,
  bill: TraeTurnBilling | null,
): Record<string, unknown> {
  if (bill === null) return usage
  if (bill.credits !== null && Number.isFinite(bill.credits)) {
    usage.credit = bill.credits
    usage.credits = bill.credits
  }
  const existingDetails = usage.prompt_tokens_details !== null && typeof usage.prompt_tokens_details === 'object'
    ? (usage.prompt_tokens_details as Record<string, unknown>)
    : undefined
  const existingCached = Number(existingDetails?.cached_tokens ?? usage.cache_read_input_tokens ?? 0) || 0
  if (bill.cacheRead !== null && bill.cacheRead > 0 && existingCached === 0) {
    usage.prompt_tokens_details = {
      ...(existingDetails ?? {}),
      cached_tokens: bill.cacheRead,
    }
  }
  return usage
}

/** 将 v5 归一化 usage 转为标准 OpenAI `usage` 形状（保留 cache 与 reasoning 明细）。 */
export function v5UsageToOpenAi(usage: V5NormalizedUsage): Record<string, unknown> {
  const out: Record<string, unknown> = {
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
  }
  if (usage.cache_read_input_tokens !== undefined && usage.cache_read_input_tokens > 0) {
    out.prompt_tokens_details = { cached_tokens: usage.cache_read_input_tokens }
  }
  if (usage.reasoning_tokens !== undefined && usage.reasoning_tokens > 0) {
    out.completion_tokens_details = { reasoning_tokens: usage.reasoning_tokens }
  }
  return out
}
