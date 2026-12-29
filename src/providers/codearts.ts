/**
 * 华为云 CodeArts（码道 Agent）供应商适配器。
 *
 * ## 本供应商的特殊之处（与其它家不同，不要照抄到别家）
 *
 * 1. **认证是华为 `SDK-HMAC-SHA256` 请求签名**，不是 Bearer —— 凭据是
 *    AK / SK / security_token 三元组，其中 security_token 存在
 *    `ProviderCredential.accessToken`，AK/SK 落在 `extras`。
 * 2. **签名参与 canonical request 的头顺序必须字节精确** —— 差一个字符就
 *    401 `APIG.0301`（见 {@link signRequestHuawei} 的逐行说明）。
 * 3. **benefit（免费额度）模型必须带 `maas_type: benefit` 且该头参与签名**
 *    （`llm-adapter.ts:1147-1160`）。
 * 4. 有**每日签到**（`/v1/ops/delivery` → `/v1/ops/claim` → `/v1/ops/confirm`）。
 *
 * ## 登录：浏览器回跳式 ticket 流程（可在 Worker 内完成，**有一处未实测**）
 *
 * 参考实现里有两套登录流程（`login.ts`），**只有第一套可用于 Worker**：
 *
 * 1. ✅ **legacy ticket + `auth_callback_url`**（`login.ts:11-30` 构造 URL、
 *    `login.ts:77-113` 轮询换凭据、`login.ts:201-213` 接住回跳的 `secret`）
 *    —— 本次采用它。关键点是 `auth_callback_url` 是**通用参数**：参考实现填
 *    `http://127.0.0.1:<port>/authentication`（`login.ts:26`），而本服务填
 *    **自己的 Worker URL**（`/login/codearts/callback/<state>`，见
 *    {@link buildCodeArtsCallbackUrl}），由 Worker 自己接住浏览器回跳。
 * 2. ❌ **portal / PKCE OAuth**（`login.ts:244-271`）：portal 只认 `port` 参数并
 *    **自己**拼 `http://127.0.0.1:<port>` 回调 —— `login.ts:268` 的原注释
 *    「真实插件 URL 不含 auth_callback_url——portal 仅凭 port 参数构造回调」。
 *    Worker 收不到打到用户 localhost 的请求，**此路不通，不要尝试**。
 *
 * ⚠️ **唯一未实测的一环**：**华为是否接受非 localhost 的 `auth_callback_url`**。
 * 没有真人登录就无法验证。已实测的只是「URL 能按契约构造出来」「ticket 端点的
 * 请求/响应契约来自参考实现的实测代码」；**未实测华为会不会拒绝或改写该
 * callback**。若被拒，现象是浏览器侧报错、本服务的会话永远停在
 * 「等待浏览器完成授权」—— 那时请回到「粘贴凭据导入」。
 *
 * ⚠️ **产出的凭据通常不可续期（已知代价，不是缺陷）**：ticket 响应只有
 * AK/SK/security_token 三元组 —— 参考 `types.ts:5-22` 的
 * `CodeArtsCredentialResponse` **没有** refresh_token / code_verifier / DPoP 私钥。
 * 故浏览器登录进来的账号**不能静默续期**（`refresh()` 会如实报「材料不全，
 * 请重新登录」），到期后需重新发起一次浏览器登录。
 * 反过来这正是我们要的效果：本服务**绝不消费**用户那份单次使用的
 * refresh_token，因此不会再出现「服务端一续期就把本地客户端踢掉 / 被本地
 * 客户端踢掉」的互毁。
 *
 * 另：非 localhost 不可用的旧结论仍然适用于**另外几家**（lobsterai / trae），
 * 它们的回调参数由上游**自己**拼成本机地址，没有通用的 callback 参数可用。
 *
 * ## 模型目录为什么是「实时拉取 + 静态兜底」而不是纯静态表
 *
 * 源实现的 `models.ts` **第 1 行就是 `import ... from 'node:fs'`** —— 它把模型
 * 列表与 benefit 集合缓存到 `~/.cache/deveco/*.json`。Workers 既没有
 * `node:fs`（本文件零 `node:` 导入），也没有跨请求的持久磁盘。
 *
 * 故这里的诚实做法是：
 * - **实时拉取**两个签名 GET 端点（`opengw gateway/config` 与
 *   `snap-access/v1/model/builtin`，移植自 `models.ts:159-227`）；
 * - 失败时回落**静态兜底表**（`llm-adapter.ts:47-53` 的 `DEFAULT_MODELS`）；
 * - 缓存只放 **isolate 内存**（同一 isolate 内复用，冷启动重新拉取），
 *   **不做磁盘缓存** —— 那在 Workers 上不存在。
 */

import {
  ProviderError,
  type ChatRequest,
  type CheckinResult,
  type Provider,
  type ProviderBalance,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'

// ── 端点常量 ──

/**
 * 推理端点基址。
 *
 * 出处：`llm-adapter.ts:22` 的 `CHAT_API_BASE`，实际请求见
 * `llm-adapter.ts:1114`（`` `${CHAT_API_BASE}/chat/completions` ``）。
 */
export const CODEARTS_CHAT_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2'

/** snap-access 网关基址（积分 / 模型目录同一 host）。 */
export const CODEARTS_SNAP_ENGINE_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com'

/** 账户/套餐端点（`codearts-credits.ts:82`）。 */
export const CODEARTS_PACKAGE_INFO_PATH = '/snap-manager/v1/statistics/plugin'
/** 活动列表端点（`codearts-credits.ts:84`）。 */
export const CODEARTS_OPS_DELIVERY_PATH = '/v1/ops/delivery'
/** 领取端点（`codearts-credits.ts:86`）。 */
export const CODEARTS_OPS_CLAIM_PATH = '/v1/ops/claim'
/** 领取确认端点（`codearts-credits.ts:88`）。 */
export const CODEARTS_OPS_CONFIRM_PATH = '/v1/ops/confirm'
/** 渠道标识（`codearts-credits.ts:91`）。 */
export const CODEARTS_OPS_CHANNEL = 'IDE'

/** 官方码道桌面客户端 User-Agent（规避华为 WAF `403 TM.00000001`）。 */
export const CODEARTS_USER_AGENT = 'codearts/1.0.0-1147257973136832'

/** DPoP `iat` 回退秒数（防止主机时钟偏快触发华为 STS `STS5.1804`）。 */
export const CODEARTS_DPOP_IAT_SKEW_SECONDS = 60

/** 单请求 base64 图片总载荷护栏上限（9.5 MiB = 9,961,472 字节）。 */
export const CODEARTS_MAX_IMAGE_BASE64_BYTES = 9_961_472

/** 上下文窗口输出预留最低下限（可用输出低于 1024 tokens 时直接提前返回 400）。 */
export const CODEARTS_MIN_OUTPUT_RESERVE_TOKENS = 1024

/** `chat()` 遇到 HTTP >= 500 时的默认原地重试退避时长（毫秒）。 */
export const CODEARTS_SERVER_ERROR_RETRY_DELAY_MS = 2_000

/**
 * benefit（免费额度）模型目录端点（`models.ts:9`）。
 * 响应路径 `result.models[]`。
 */
export const CODEARTS_GATEWAY_CONFIG_URL = 'https://opengw.developer.huaweicloud.com/api/v1/gateway/config'

/**
 * 常规模型目录端点（`models.ts:17`）。
 * 响应路径 `builtinModels[]`。
 */
export const CODEARTS_BUILTIN_MODELS_URL = `${CODEARTS_SNAP_ENGINE_BASE}/v1/model/builtin`

/**
 * 活动列表中「每日签到」的 `type` 取值（`codearts-credits.ts:100`）。
 * 其余三类（邀请 / 新人 / 学生认证）**不属于**每日签到，不能混领。
 */
export const CODEARTS_DAILY_LOGIN_TYPE = 'USER_LOGIN'

/** 每日签到活动的兼容活动 ID（实测活动列表中存在以 `campaignId = 34` 标识的每日签到活动）。 */
export const CODEARTS_DAILY_LOGIN_CAMPAIGN_ID = '34'

/**
 * 已领取状态的取值集合（`codearts-credits.ts:108` 的 `CLAIMED_STATUSES`）。
 *
 * 用于把「今天已领」与「活动未开始 / 无资格」区分开 —— 两者对用户的
 * 含义完全不同，笼统报「不可领取」会让用户以为出了问题。
 */
const CLAIMED_STATUSES: readonly string[] = ['CLAIMED', 'CONFIRMED', 'CONSUMED']

/** 控制面请求超时（毫秒）。与源实现 `codearts-credits.ts:111` 的 30s 同口径。 */
const REQUEST_TIMEOUT_MS = 30_000

// ── 续期（华为 STS OAuth2 + DPoP） ──

/**
 * 华为 STS token 端点（`src/oauth.ts:10` 的 `STS_TOKEN_ENDPOINT`）。
 *
 * ⚠️ 这是**唯一**的续期入口，与推理/积分那套签名端点完全不同源：
 * 它认 OAuth2 表单 + DPoP proof，而不是 `SDK-HMAC-SHA256`。
 */
export const CODEARTS_STS_TOKEN_ENDPOINT = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'

/** OAuth client_id（即其 URI scheme，`src/oauth.ts:8` 的 `CLIENT_ID`）。 */
const CODEARTS_OAUTH_CLIENT_ID = 'codearts-agent'

/** 续期请求超时（`src/oauth.ts:12` 的 `TOKEN_TIMEOUT_MS = 60_000`）。 */
const TOKEN_TIMEOUT_MS = 60_000

/** 凭据 extras 里承载 PKCE / DPoP 材料的键名（续期必需，见下方 parseCredential）。 */
const EXTRA_CODE_VERIFIER = 'codeVerifier'
const EXTRA_DPOP_JWK = 'dpopPrivateKeyJwk'

/** ES256 私钥 JWK（P-256；`d` 是私钥材料）。 */
interface DpopPrivateJwk extends Record<string, unknown> {
  kty: string
  crv: string
  x: string
  y: string
  d: string
}

/**
 * snap-access 端点的**签名后追加**头（不参与 canonical request）。
 *
 * ⚠️ 实测结论（`codearts-credits.ts:113-128`）：一旦 `Agent-Type` 进入
 * SignedHeaders，服务端回
 * `401 {"error_code":"APIG.0301","error_msg":"...verify ak sk signature fail"}`；
 * 同一个头在**签名之后**追加则请求成功。
 *
 * 故这两个头**不能**作为 `signRequestHuawei` 的 `extraHeaders` 传入。
 */
const SNAP_UNSIGNED_HEADERS: Readonly<Record<string, string>> = {
  'Agent-Type': 'PromptCenter',
  'X-Language': 'zh-cn',
}

// ── 静态兜底表（来自源实现，不臆造） ──

/**
 * 远端目录不可用时的兜底模型表。
 *
 * 保留 `deepseek-v4.1-flash-1017` 完整日期后缀，移除已无权的老后缀兜底，补入 `openpangu-2.1-pro`。
 */
export const FALLBACK_MODELS: readonly string[] = [
  'GLM-5.2', 'GLM-5.1', 'GLM-5',
  'glm-5.3-flash',
  'openpangu-2.1-pro', 'openpangu-2.0-flash', 'openpangu-2.0-pro',
  'deepseek-v4-flash', 'deepseek-v4-pro',
  'deepseek-v4.1-flash-1017',
]

/**
 * 已知上下文窗口（`llm-adapter.ts:64-70` 的 `CONTEXT_WINDOWS`）。
 *
 * 补充 `deepseek-v4.1-flash-1017: 1_048_576`，并通过 {@link resolveCodeArtsContextWindow}
 * 支持先查精确 id、未命中时剥离日期后缀回查基名。
 */
const CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([
  ['GLM-5.2', 202_752],
  ['glm-5.3-flash', 1_048_576],
  ['deepseek-v4-flash', 1_048_576],
  ['deepseek-v4-pro', 1_048_576],
  ['deepseek-v4.1-flash-1017', 1_048_576],
  ['deepseek-v4.1-flash', 1_048_576],
])

/** 必须完整保留日期后缀的模型 id（不可剥离 `-1017`）。 */
const PRESERVED_DATED_MODEL_IDS: ReadonlySet<string> = new Set([
  'deepseek-v4.1-flash-1017',
])

/**
 * benefit（免费额度）模型兜底集合（`models.ts:52` 的 `CODEARTS_BENEFIT_FALLBACK`）。
 *
 * 同步保留 `deepseek-v4.1-flash-1017` 完整日期后缀。
 */
const BENEFIT_FALLBACK: readonly string[] = ['glm-5.3-flash', 'deepseek-v4.1-flash-1017']

/** 剥离末尾 `-MMDD` 日期后缀以获取基名（供上下文窗口回查使用）。 */
function stripTrailingDateSuffix(id: string): string {
  if (id.length > 5) {
    const suffix = id.slice(-5)
    if (suffix.startsWith('-') && /^\d{4}$/.test(suffix.slice(1))) {
      return id.slice(0, -5)
    }
  }
  return id
}

/**
 * 查询 CodeArts 模型的上下文窗口（先按完整 id 查，未命中再剥离 `-MMDD` 日期后缀回查基名）。
 */
export function resolveCodeArtsContextWindow(model: string): number {
  const exact = CONTEXT_WINDOWS.get(model)
  if (exact !== undefined) return exact
  const lower = model.toLowerCase()
  for (const [k, v] of CONTEXT_WINDOWS) {
    if (k.toLowerCase() === lower) return v
  }
  const base = stripTrailingDateSuffix(model)
  if (base !== model) {
    const baseExact = CONTEXT_WINDOWS.get(base)
    if (baseExact !== undefined) return baseExact
    const baseLower = base.toLowerCase()
    for (const [k, v] of CONTEXT_WINDOWS) {
      if (k.toLowerCase() === baseLower) return v
    }
  }
  return 0
}

// ── 签名（华为 SDK-HMAC-SHA256） ──

/** 字节数组 → 小写 hex。 */
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** `SHA-256` 摘要的 hex（Workers 原生支持 `crypto.subtle.digest`）。 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  // `.slice()` 复制一份：避免把调用方的视图（可能是大 Buffer 的子视图）整体
  // 传给 digest，那会把 buffer 尾部无关字节一起算进去。
  const hash = await crypto.subtle.digest('SHA-256', data.slice().buffer as ArrayBuffer)
  return toHex(new Uint8Array(hash))
}

/** `HMAC-SHA256` 的 hex（Workers 原生支持 `crypto.subtle.sign`）。 */
export async function hmacSha256Hex(key: Uint8Array, data: Uint8Array): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key.slice().buffer as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, data.slice().buffer as ArrayBuffer)
  return toHex(new Uint8Array(sig))
}

/**
 * 拼装 canonical request。
 *
 * 格式（`sign.ts:13-25`，逐字节照抄）：六段以 `\n` 连接 ——
 *
 * ```
 * ${method}
 * ${uri}
 * ${query}
 * ${header1:value1}\n${header2:value2}      ← 已按头名**字典序**排列
 *                                          ← 空行（header 段与 SignedHeaders 之间）
 * ${signedHeaders 以 ';' 连接}
 * ${payloadHash}
 * ```
 *
 * ⚠️ 头段与 SignedHeaders 之间是**一个空行**（`['a','b','c','d','','e','f']`），
 * 少写或多写都会导致服务端验签失败。
 */
export function buildCanonicalRequest(
  method: string,
  uri: string,
  query: string,
  headers: Map<string, string>,
  payloadHash: string,
): string {
  const signedHeaders: string[] = []
  headers.forEach((_, k) => signedHeaders.push(k))
  signedHeaders.sort()
  const headerLines = signedHeaders.map((k) => `${k}:${headers.get(k) ?? ''}`)
  return [method, uri, query, headerLines.join('\n'), '', signedHeaders.join(';'), payloadHash].join('\n')
}

/**
 * 用华为 `SDK-HMAC-SHA256` 签名一个请求，返回**需要合并到请求里的全部头**。
 *
 * 移植自 `sign.ts:28-68`，**逐行对齐**（包括两个反直觉但实测必须的点）：
 *
 * 1. `uri` 若不以 `/` 结尾会**补一个 `/`**（`sign.ts:38-39`）。于是
 *    `/api/v2/chat/completions` 在签名里是 `/api/v2/chat/completions/`。
 *    这看起来像 bug，但它是服务端验签时用的同一规则 —— 改成「正确」的写法
 *    会让**每一个**请求 401。不要「顺手修好它」。
 * 2. `dateStamp` 是 ISO 串去掉 `-` 与 `:`（`20261003T120000Z`），不是 Unix 时间戳。
 *
 * @param extraHeaders 需要**参与签名**的额外头（如 benefit 模型的
 *   `maas_type: benefit`）。它们会进 canonical request 与 SignedHeaders，
 *   因此**必须原样随请求发送**，否则服务端验签失败（`llm-adapter.ts:1158-1160`）。
 * @returns 头映射（含 `host`）。调用方**必须跳过 `host`** —— 那是 fetch 自己
 *   按连接目标生成的，手工设置会被运行时忽略/拒绝。
 */
export async function signRequestHuawei(
  ak: string,
  sk: string,
  securityToken: string,
  method: string,
  urlStr: string,
  body: Uint8Array,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<Map<string, string>> {
  const url = new URL(urlStr)
  let uri = url.pathname
  if (!uri.endsWith('/')) uri += '/'
  const query = url.search.slice(1)
  const dateStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const payloadHash = await sha256Hex(body)

  const headers = new Map<string, string>()
  headers.set('host', url.host)
  headers.set('x-sdk-date', dateStamp)
  headers.set('x-sdk-content-sha256', payloadHash)
  headers.set('x-security-token', securityToken)
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value)
  }
  // GET 不带请求体，因此无 content-type（与源实现一致）。
  if (method.toUpperCase() !== 'GET') headers.set('content-type', 'application/json')

  const signedHeaders: string[] = []
  headers.forEach((_, k) => signedHeaders.push(k))
  signedHeaders.sort()

  const canonicalRequest = buildCanonicalRequest(method, uri, query, headers, payloadHash)
  const canonicalHash = await sha256Hex(new TextEncoder().encode(canonicalRequest))
  const stringToSign = `SDK-HMAC-SHA256\n${dateStamp}\n${canonicalHash}`
  const signature = await hmacSha256Hex(new TextEncoder().encode(sk), new TextEncoder().encode(stringToSign))
  headers.set(
    'Authorization',
    `SDK-HMAC-SHA256 Access=${ak},SignedHeaders=${signedHeaders.join(';')},Signature=${signature}`,
  )
  return headers
}

/** 把签名结果装进 `Headers`（跳过 `host`）。 */
function signedHeadersToHeaders(signed: Map<string, string>): Headers {
  const headers = new Headers()
  signed.forEach((value, key) => {
    // `host` 由运行时按实际连接目标生成，手工设置会被 fetch 拒绝/忽略。
    if (key !== 'host') headers.set(key, value)
  })
  return headers
}

// ── JSON 安全读取 ──

/** 从 JSON 安全读取字符串（兼容服务端把标识符下发成数字）。 */
function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** 从 JSON 安全读取数字（兼容字符串形态的数字；取不到返回 0）。 */
function readNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/** 从 JSON 安全读取布尔（兼容 `true` / `'true'`）。 */
function readBool(source: Record<string, unknown>, key: string): boolean {
  const value = source[key]
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true'
  return false
}

/** 取出一个非数组的对象值；不是对象时返回空对象。 */
function readRecord(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key]
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

// ── benefit 判定与模型目录缓存 ──

/**
 * 远端下发的 benefit 模型 id 集合（isolate 内存缓存）。
 *
 * ⚠️ 与源实现（写 `~/.cache/deveco/codearts_benefit_models.json`）的差异：
 * Workers 无持久磁盘，故只缓存到 isolate 内存。冷启动后第一次 `listModels`
 * 会重新拉取；在拉取完成前，benefit 判定回落到静态兜底集合 —— 兜底集合里的
 * 两个模型（`glm-5.3-flash` / `deepseek-v4.1-flash`）正是最常用的免费模型，
 * 故这个窗口期不会影响主要用法。
 */
let remoteBenefitIds: string[] | undefined

/** 模型目录的 isolate 内存缓存。 */
let cachedModels: ProviderModel[] | undefined
let cachedModelsAt = 0
/** 目录缓存有效期（2 小时，与源实现 `models.ts:58` 的刷新间隔同口径）。 */
const MODEL_CACHE_TTL_MS = 2 * 3_600_000

/**
 * 判断某模型是否为 benefit（免费额度）模型 —— 决定 chat 请求是否必须带
 * `maas_type: benefit`（`models.ts:362-365`）。
 *
 * ⚠️ 这是**必须**的：不带该头，benefit 模型一律
 * `InferHub.002002009.404 The model is not registered`
 * （`llm-adapter.ts:1139-1146`）。
 */
export function isCodeArtsBenefitModel(model: string): boolean {
  if (remoteBenefitIds !== undefined && remoteBenefitIds.includes(model)) return true
  return BENEFIT_FALLBACK.includes(model)
}

/** 去掉模型 id 末尾的日期版本后缀，但保留 `deepseek-v4.1-flash-1017` 等必须保真的日期后缀模型。 */
export function normalizeModelId(id: string): string {
  if (PRESERVED_DATED_MODEL_IDS.has(id.toLowerCase())) {
    return id
  }
  return stripTrailingDateSuffix(id)
}

/**
 * 解析模型条目：对外 id 与去重键直接保留上游原始 `model_id`（同步 XuexGao `bbdbcae`），
 * 防止带日期后缀的新版可用模型（如 `-1017`）被折叠成无权调用的裸 id 而静默吞掉。
 *
 * ⚠️ 过滤视觉（VL）模型：id 含 `-VL-` 或以 `-VL` 结尾的条目上下文小、
 * 不支持工具调用，不适合当 agent 主模型（源实现同样剔除）。
 */
function parseModelEntry(entry: Record<string, unknown>, seen: Set<string>): { id: string; name: string } | undefined {
  const rawId = readString(entry, 'model_id')
  if (rawId.length === 0) return undefined
  if (rawId.includes('-VL-') || rawId.endsWith('-VL')) return undefined
  if (seen.has(rawId)) return undefined
  seen.add(rawId)
  const rawName = readString(entry, 'model_name')
  const name = rawName.length > 0 ? rawName : normalizeModelId(rawId)
  return { id: rawId, name }
}

/** 沿路径取数组（解析失败返回 undefined）。 */
function extractArray(payload: unknown, path: readonly string[]): unknown[] | undefined {
  let value: unknown = payload
  for (const key of path) {
    if (typeof value !== 'object' || value === null) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return Array.isArray(value) ? value : undefined
}

/** 一次签名 GET；非 2xx / 网络失败返回 undefined（调用方回落到兜底）。 */
async function signedGet(
  url: string,
  credential: ProviderCredential,
  signal: AbortSignal,
  unsignedHeaders?: Readonly<Record<string, string>>,
): Promise<unknown | undefined> {
  const signed = await signRequestHuawei(
    credential.extras.ak ?? '',
    credential.extras.sk ?? '',
    credential.accessToken,
    'GET',
    url,
    new Uint8Array(),
  )
  const headers = signedHeadersToHeaders(signed)
  headers.set('User-Agent', CODEARTS_USER_AGENT)
  if (unsignedHeaders !== undefined) {
    for (const [key, value] of Object.entries(unsignedHeaders)) headers.set(key, value)
  }
  try {
    const res = await fetch(url, { method: 'GET', headers, signal })
    if (!res.ok) return undefined
    return (await res.json()) as unknown
  } catch {
    return undefined
  }
}

// ── 凭据解析 ──

/**
 * 解析 CodeArts 凭据。
 *
 * ## 字段落点（**这是本供应商最容易搞错的地方**）
 *
 * | 华为凭据字段 | 本项目字段 | 说明 |
 * |---|---|---|
 * | `security_token` / `securityToken` / `access` | `accessToken` | 签名头 `x-security-token` 的值 |
 * | `access_key_id` / `accessKeyId` | `extras.ak` | 签名 `Access=` 的值 |
 * | `secret_access_key` / `secretAccessKey` | `extras.sk` | HMAC 的密钥 |
 *
 * ⚠️ `ProviderCredential.accessToken` 装的是 **security_token**（不是 AK）——
 * 这是刻意的：网关/账号池把 `accessToken` 当作「可续期的主令牌」，而
 * CodeArts 的续期轮换的正是 security_token（AK/SK 长期不变）。
 *
 * ## 宽容度
 *
 * 认三种真实形态：
 * 1. **本项目扁平形**：`{ access_token | security_token, ak, sk, uid?, nickname? }`；
 * 2. **华为 IAM `credential` 形**（`types.ts:5-13`）：
 *    `{ credential: { access, secret, securitytoken } }`；
 * 3. **华为 IAM `result` 形**（`types.ts:14-20`）：
 *    `{ result: { accessKeyId, secretAccessKey, securityToken } }`。
 *
 * 也认 snake_case 与 camelCase 两种拼写，并自动在嵌套层里找。
 *
 * ⚠️ **三元组缺任何一个都抛错**。绝不把 token 兜底成 `''` ——
 * 那会产出「永远 401」的凭据，是最难排查的失败形态（`types.ts:148-151`）。
 *
 * 导出它只为一件事：浏览器登录流程必须把拿到的凭据材料**回灌到这里**
 * （见 {@link codeArtsTicketCredentialToProvider}），从而保证「登录进来的凭据」
 * 与「粘贴导入的凭据」是**同一套解析规则**、落盘形状完全一致。
 */
export function parseCredential(input: unknown): ProviderCredential {
  const root = unwrapCredentialRoot(input)

  // ── security_token（必填） ──
  const securityToken = pickString(root, [
    'security_token', 'securityToken', 'securitytoken', 'access_token', 'accessToken', 'access', 'token',
  ])
  if (securityToken === '') {
    throw new ProviderError({
      provider: 'codearts',
      message:
        'CodeArts 凭据缺少 security_token（华为签名必需）。'
        + '请从码道 IDE / 桌面端导出凭据，或从 IAM 临时凭证里复制 `security_token`（也写作 `credential.securitytoken`）。',
    })
  }

  // ── AK / SK（必填） ──
  const ak = pickString(root, ['ak', 'access_key_id', 'accessKeyId', 'accessKey', 'AccessKeyId'])
  // `secret` 是华为 IAM `credential` 对象里的字段名（`types.ts:8`），
  // 排在最后 —— 它最泛化，只在前面几个具体名字都拿不到时才用。
  const sk = pickString(root, ['sk', 'secret_access_key', 'secretAccessKey', 'secretKey', 'SecretAccessKey', 'secret'])

  const missing: string[] = []
  if (ak === '') missing.push('AK（access_key_id）')
  if (sk === '') missing.push('SK（secret_access_key）')
  if (missing.length > 0) {
    throw new ProviderError({
      provider: 'codearts',
      message:
        `CodeArts 凭据缺少 ${missing.join(' 与 ')}。`
        + '华为云 `SDK-HMAC-SHA256` 签名必须同时具备 AK / SK / security_token 三者'
        + '（只有 security_token 无法签名，只有 AK/SK 无法通过临时凭据校验）。',
    })
  }

  // ── 账号稳定标识 ──
  // 优先服务端下发的 user_id / domain_id；都没有时回落 **AK** ——
  // AK 与账号一一对应且长期不变，是这里唯一稳定的标识（security_token 会轮换，
  // 拿它当主键会导致续期后账号池多出一条「新账号」）。
  const uid = pickString(root, ['uid', 'user_id', 'userId', 'domain_id', 'domainId']) || `ak:${ak}`
  const nickname = pickString(root, ['nickname', 'user_name', 'userName', 'name']) || 'CodeArts'
  const expiresAt = pickExpiresAt(root)

  /**
   * ⚠️ **续期所需的另外两样材料必须一起存下来**（`types.ts:931-934` 的
   * `CodeArtsCredential`）：`code_verifier`（PKCE，服务端拿它的 S256 对上授权
   * 时的 code_challenge）与 `dpop_private_key_jwk`（签 DPoP proof，服务端拿它
   * 与 refresh_token 里的 `cnf.jkt` 比对）。
   *
   * 少任一样，`refresh()` 只能抛「材料不全，请重新登录」—— 从而把一份
   * **本可自愈**的凭据变成必须人工重登的废凭据（参考 `src/service.ts:18-30`
   * 的 `isCodeArtsRefreshable` 就是这三样缺一不可）。
   */
  const extras: Record<string, string> = { ak, sk }
  const codeVerifier = pickString(root, ['code_verifier', 'codeVerifier'])
  if (codeVerifier !== '') extras[EXTRA_CODE_VERIFIER] = codeVerifier
  const dpopJwk = asJwk(root['dpop_private_key_jwk'] ?? root['dpopPrivateKeyJwk'])
  if (dpopJwk !== undefined) extras[EXTRA_DPOP_JWK] = JSON.stringify(dpopJwk)

  return {
    provider: 'codearts',
    uid,
    accessToken: securityToken,
    refreshToken: pickString(root, ['refresh_token', 'refreshToken']),
    expiresAt,
    nickname,
    extras,
  }
}

/** 取出一个合法的 ES256 私钥 JWK（形状不符返回 undefined，绝不半信半疑地用）。 */
function asJwk(value: unknown): DpopPrivateJwk | undefined {
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      return asJwk(JSON.parse(value) as unknown)
    } catch {
      return undefined
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const kty = record['kty']
  const crv = record['crv']
  const x = record['x']
  const y = record['y']
  const d = record['d']
  if (kty !== 'EC' || crv !== 'P-256') return undefined
  if (typeof x !== 'string' || typeof y !== 'string' || typeof d !== 'string') return undefined
  return { kty, crv, x, y, d }
}

/**
 * 把用户粘贴的任意形状收敛到一个「字段字典」。
 *
 * 用户可能粘贴：整个凭据 JSON、`{credential:{...}}`、`{result:{...}}`、
 * 甚至是带 `data` 包装的响应体。这里逐层下钻，把找到的层**合并**成一个
 * 平铺字典（外层优先，因为外层是用户直接写的语义）。
 */
function unwrapCredentialRoot(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: 'codearts',
      message: 'CodeArts 凭据必须是一个 JSON 对象（含 ak / sk / security_token）。',
    })
  }
  const root = input as Record<string, unknown>
  const merged: Record<string, unknown> = { ...root }
  // 只在需要的字段确实缺失时下钻，避免内层的同名字段覆盖用户显式写的值。
  for (const key of ['credential', 'result', 'data', 'auth', 'codearts']) {
    const nested = root[key]
    if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) continue
    for (const [k, v] of Object.entries(nested as Record<string, unknown>)) {
      if (merged[k] === undefined) merged[k] = v
    }
  }
  return merged
}

/** 按候选键名顺序取第一个非空字符串。 */
function pickString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

/**
 * 解析过期时间（毫秒）。
 *
 * 兼容毫秒时间戳 / 秒级时间戳 / ISO 8601。⚠️ **秒 → 毫秒必须 ×1000** ——
 * 源项目记录过这个坑（AGENTS.md §9「`expiresAt` 单位」），不乘会让凭据
 * 永远被判定为「已过期」，从而每次请求都触发一次无意义的续期。
 *
 * 取不到时返回 0（= 未知/不过期），**不编造**一个「一小时后」的假值。
 */
function pickExpiresAt(source: Record<string, unknown>): number {
  const raw = pickString(source, ['expires_at', 'expiresAt', 'expiration', 'expireTime'])
  if (raw === '') return 0
  if (/^\d+$/.test(raw)) {
    const value = Number(raw)
    return value > 1_000_000_000_000 ? value : value * 1000
  }
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? 0 : parsed
}

// ── 浏览器回跳登录（legacy ticket + auth_callback_url） ──

/**
 * 华为 CodeArts 的跳转入口（`login.ts:11`）。
 *
 * ⚠️ 它与 {@link HUAWEI_AUTH_BASE} 是**两级跳**：本 URL 只负责带上
 * `auth_callback_url` / `plugin-name` / `ticket_id` 等参数，真正的登录页是后者
 * （见 {@link buildCodeArtsLoginUrl}）。直接打开本 URL 不会出现登录表单。
 */
/**
 * 华为登录入口。
 *
 * ## ⚠️ 必须是**带区域**的 `devcloud.cn-north-4.huaweicloud.com`（实测教训）
 *
 * 我一度改成不带区域的 `devcloud.huaweicloud.com`，理由是「带区域的那个返回 404」。
 * **那是误判，而且改坏了**：用户点开后跳到了
 * `https://devcloud.huaweicloud.com/home?IdeaType=jetbrains&auth_callback_url=…`
 * —— 一个毫不相关的落地页。
 *
 * 实测澄清（2026-10-04）：
 *
 * | host | 行为 |
 * |---|---|
 * | `devcloud.huaweicloud.com` | 对**任意路径**（含 `/doer/nonexistent`、`/home`）都返回同一段跳转脚本 —— 它是**通用兜底路由**，不是真正的 API |
 * | `devcloud.cn-north-4.huaweicloud.com` | `/doer/redirect` 返回**该路径专属**的跳转脚本（把 `service` 转给 `authui/login`） |
 *
 * ⚠️ **判据不能是「有没有 200 / 有没有响应」**：无区域的兜底对什么路径都回 200，
 * 看起来"更健康"，实际是把用户丢到一个无关页面。要判断一个端点是否**真的存在**，
 * 必须用**不存在的路径做对照**（`/doer/nonexistent` 也回同样内容 ⇒ 那是兜底）。
 *
 * ⚠️ 我先前那次 404 观察是**偶发**的（同一 URL 连打 6 次：5 次跳转脚本、1 次网络失败），
 * 被误读成「端点已下线」。**单次探测不足以判定端点存废**。
 */
export const CODEARTS_LOGIN_BASE = 'https://devcloud.cn-north-4.huaweicloud.com/doer/redirect'

/** 华为统一认证登录页（`login.ts:12`），用户实际看到的页面。 */
/**
 * 华为认证页。
 *
 * ⚠️ 用 `/authui/login`（无 `.html`）：`doer/redirect` 的跳转脚本就是拼这个路径
 *（实测响应体里的
 *  `window.location.replace('https://auth.huaweicloud.com/authui/login?service=' + …)`）。
 *
 * ⚠️ 它自己也只是个**中转**：响应里的脚本把浏览器再转到
 * `/authui/login.html` 并**保留 `service`**（实测响应体原文）——
 * 故这里不要直接写 `.html`，让华为自己走它那条链，避免与它的预期分叉。
 */
export const HUAWEI_AUTH_BASE = 'https://auth.huaweicloud.com/authui/login'

/**
 * ticket 换凭据端点（`login.ts:13`）。
 *
 * ⚠️ 它与推理端点同 host 但**不同前缀**：推理在 `/api/v2`，本端点在
 * `/snap-manager/v1/login/ticket`，且**不带华为签名**（此时还没有 AK/SK）。
 */
export const CODEARTS_TICKET_ENDPOINT =
  'https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/login/ticket'

/**
 * 本服务接收浏览器回跳的路径前缀。
 *
 * ⚠️ **`state` 放在路径里而不是 query 里**（见 {@link buildCodeArtsCallbackUrl}）：
 * 参考实现的回调 URL 本身**不带 query**（`login.ts:26` 的
 * `http://127.0.0.1:<port>/authentication`），因此**无法推断**华为回跳时是
 * 「按 URL API 合并 query」还是「字符串拼 `?secret=`」。若 state 在 query 里而
 * 华为用后者，回调会变成 `?state=x?secret=y` —— `secret` 直接解析不出来。
 * 放在路径里对两种行为都成立。
 */
export const CODEARTS_LOGIN_CALLBACK_PATH = '/login/codearts/callback'

/**
 * 登录会话（= `state`）的有效期：**10 分钟**。
 *
 * 取值依据：参考实现给浏览器那一程的预算是 **180 秒**
 *（`login.ts:337` 的 `OAUTH_CALLBACK_TIMEOUT_MS`），ticket 轮询默认最多
 * **120 次 × 1 秒 ≈ 2 分钟**（`login.ts:83-88`）。两者相加约 5 分钟，
 * 再留一倍余量 ⇒ 10 分钟。**刻意不设更长**：`state` 是「能领取一份凭据」的
 * 能力凭证，窗口越短越安全。
 */
export const CODEARTS_LOGIN_STATE_TTL_MS = 10 * 60 * 1000

/** ticket 端点要求的插件名（legacy 流程；`login.ts:15`）。 */
export const CODEARTS_LOGIN_PLUGIN_NAME = 'snap_jetbrains'
/**
 * ticket 端点要求的插件版本（`login.ts:16`）。
 *
 * ⚠️ 它**不是本项目的版本**，而是参考实现逆向得到的真实插件版本号，
 * 改动它会换不到凭据（与 portal 流程的 `5.2.0` 是两套，不要混用）。
 */
export const CODEARTS_LOGIN_PLUGIN_VERSION = '26.3.3'

/**
 * ticket 端点下发的一份凭据材料（字段名对齐华为 IAM 的两种形态）。
 *
 * ⚠️ `refresh_token` / `code_verifier` / `dpop_private_key_jwk` 是**可选透传**：
 * 参考实现记录的响应里**没有**它们（`types.ts:5-22`），故一般不出现；
 * 但万一某个版本的 ticket 端点下发了它们，透传下来就能让账号**可静默续期**
 * （见 {@link codeArtsTicketCredentialToProvider}），不必为此改代码。
 */
export interface CodeArtsTicketMaterial {
  access_key_id: string
  secret_access_key: string
  security_token: string
  /** ISO 8601 或秒/毫秒时间戳字符串；空串 = 服务端未给出（不当成已过期）。 */
  expires_at: string
  domain_id: string
  user_id: string
  user_name: string
  refresh_token?: string
  code_verifier?: string
  dpop_private_key_jwk?: string
}

/** 判定「是不是一个普通对象」（数组与 null 都不算）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 按候选键名取第一个非空字符串（兼容服务端把标识符下发成数字）。
 *
 * 与 {@link pickString} 的差异：这个是给**不可信的上游响应**用的，故对数字
 * 也宽容（华为的 `user_id` 实测有数字形态）。
 */
function pickLooseString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = readString(source, key)
    if (value !== '') return value
  }
  return ''
}

/**
 * 生成登录会话 id（= 回调 URL 里的 `state`）。
 *
 * ⚠️ **这就是本流程唯一的权限凭证**：谁拿到 state，谁就能把浏览器的回跳
 * 绑到某个会话上。故用 **32 字节 CSPRNG**（256 位）而不是
 * `crypto.randomUUID()`（122 位）—— 前者没有可猜的结构。
 */
export function generateCodeArtsLoginState(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * 生成本服务接收浏览器回跳的 URL。
 *
 * ⚠️ **不带 query**：理由见 {@link CODEARTS_LOGIN_CALLBACK_PATH}。
 * `origin` 取**收到本次请求的那个 origin**（`url.origin`），故自定义域与
 * `workers.dev` 域都能自动正确，无需配置。
 */
export function buildCodeArtsCallbackUrl(origin: string, state: string): string {
  return `${origin.replace(/\/+$/, '')}${CODEARTS_LOGIN_CALLBACK_PATH}/${encodeURIComponent(state)}`
}

/**
 * 按 `login.ts:25-30` 构造两级登录 URL。
 *
 * 与参考实现的**唯一差异**是回调地址由调用方给出（我们填自己的 Worker URL），
 * 其余参数名、顺序、编码方式逐字对齐 —— 参数顺序不影响语义，但保持原样便于
 * 与参考实现逐行对拍。
 */
export function buildCodeArtsLoginUrl(
  callbackUrl: string,
  ticketId: string,
): { redirectUrl: string; loginUrl: string } {
  const redirectUrl = `${CODEARTS_LOGIN_BASE}?IdeaType=jetbrains&auth_callback_url=${encodeURIComponent(callbackUrl)}`
    + `&plugin-name=${CODEARTS_LOGIN_PLUGIN_NAME}&plugin-version=${CODEARTS_LOGIN_PLUGIN_VERSION}`
    + `&ticket_id=${encodeURIComponent(ticketId)}`
  const loginUrl = `${HUAWEI_AUTH_BASE}?service=${encodeURIComponent(redirectUrl)}`
  return { redirectUrl, loginUrl }
}

/**
 * 把一次 ticket 响应归一化为凭据材料；**尚未就绪时返回 `null`**
 * （对应 `login.ts:33-62` 的 `parseCredentialResponse`）。
 *
 * 认两种响应形态（与参考实现一致，另加一层 `data` 解包）：
 * 1. `{ credential: { access, secret, securitytoken, expires_at } }`；
 * 2. `{ result: { accessKeyId, secretAccessKey, securityToken, expiration } }`。
 *
 * ⚠️ **与参考实现有一处刻意的差异**：参考实现在形态 1 里只要 `access` 与
 * `securitytoken` 非空就返回凭据（`secret` 允许是空串，`login.ts:37-47`），
 * 那会产出**永远 401** 的凭据（没有 SK 就无法完成 `SDK-HMAC-SHA256` 签名）。
 * 这里要求 AK / SK / security_token **三项全非空**才认为「就绪」，否则当作
 * 「还没到齐」继续轮询 —— 与 `parseCredential` 的严格口径一致
 * （`types.ts:148-151`：绝不把关键字段兜底成空串）。
 */
export function parseCodeArtsTicketResponse(data: unknown): CodeArtsTicketMaterial | null {
  const root = asRecord(data)
  if (root === undefined) return null
  // 一层 `data` 解包：ticket 端点在某些网关版本下会把载荷包在 data 里。
  const inner = asRecord(root['data'])

  const identity = (keys: readonly string[]): string =>
    pickLooseString(root, keys) || (inner === undefined ? '' : pickLooseString(inner, keys))

  const credential = asRecord(root['credential'])
    ?? (inner === undefined ? undefined : asRecord(inner['credential']))
  if (credential !== undefined) {
    const ak = pickLooseString(credential, ['access', 'access_key_id', 'accessKeyId'])
    const sk = pickLooseString(credential, ['secret', 'secret_access_key', 'secretAccessKey'])
    const st = pickLooseString(credential, ['securitytoken', 'securityToken', 'security_token'])
    if (ak !== '' && sk !== '' && st !== '') {
      return {
        access_key_id: ak,
        secret_access_key: sk,
        security_token: st,
        expires_at: pickLooseString(credential, ['expires_at', 'expiresAt', 'expiration']),
        domain_id: identity(['domain_id', 'domainId']),
        user_id: identity(['user_id', 'userId']),
        user_name: identity(['user_name', 'userName']),
        ...optionalRefreshMaterial(credential, root, inner),
      }
    }
  }

  const result = asRecord(root['result'])
    ?? (inner === undefined ? undefined : asRecord(inner['result']))
  if (result !== undefined) {
    const ak = pickLooseString(result, ['accessKeyId', 'access_key_id'])
    const sk = pickLooseString(result, ['secretAccessKey', 'secret_access_key'])
    const st = pickLooseString(result, ['securityToken', 'security_token', 'securitytoken'])
    if (ak !== '' && sk !== '' && st !== '') {
      return {
        access_key_id: ak,
        secret_access_key: sk,
        security_token: st,
        expires_at: pickLooseString(result, ['expiration', 'expiresAt', 'expires_at']),
        domain_id: identity(['domain_id', 'domainId']),
        user_id: identity(['user_id', 'userId']),
        user_name: identity(['user_name', 'userName']),
        ...optionalRefreshMaterial(result, root, inner),
      }
    }
  }
  return null
}

/** 透传可选的续期材料（三个容器里任一处出现即取；见 {@link CodeArtsTicketMaterial}）。 */
function optionalRefreshMaterial(
  ...sources: Array<Record<string, unknown> | undefined>
): Pick<CodeArtsTicketMaterial, 'refresh_token' | 'code_verifier' | 'dpop_private_key_jwk'> {
  const find = (keys: readonly string[]): string | undefined => {
    for (const source of sources) {
      if (source === undefined) continue
      const value = pickLooseString(source, keys)
      if (value !== '') return value
    }
    return undefined
  }
  const refresh = find(['refresh_token', 'refreshToken'])
  const verifier = find(['code_verifier', 'codeVerifier'])
  const jwk = find(['dpop_private_key_jwk', 'dpopPrivateKeyJwk'])
  return {
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    ...(verifier === undefined ? {} : { code_verifier: verifier }),
    ...(jwk === undefined ? {} : { dpop_private_key_jwk: jwk }),
  }
}

/** ticket 响应里的显式错误（`readCodeArtsTicketError` 的返回值）。 */
export interface CodeArtsTicketError {
  /** 服务端给的错误码（`error_code` / `code` / `statusCode`），可能为空串。 */
  code: string
  /** 可读原因（优先 `error_msg` / `message`）。 */
  message: string
  /**
   * 是否属于**瞬时**失败（服务端 5xx / 429）。
   *
   * 瞬时的继续轮询；非瞬时的立刻失败 —— 见 {@link fetchCodeArtsTicket}。
   */
  transient: boolean
}

/**
 * 从 ticket 响应里读出**显式业务错误**；没有错误返回 `undefined`。
 *
 * ⚠️ 这是**刻意比参考实现严格**的一处（参考实现把所有失败一律 `continue`，
 * `login.ts:99-108`）：
 * 在 Worker 里轮询预算受会话 TTL 限制，一个已经死掉的 ticket（如 secret 无效）
 * 若也照 120 次轮询，只会白打上游 120 个请求、并把失败拖到超时才暴露。
 * 本项目的纪律是「失败必须显式」（AGENTS.md §7.2），故：
 * - **有明确错误体**（`error_code` / `error` / 非 0 `code` / `success:false`）
 *   且不是 5xx/429 ⇒ **立刻抛错**并带上服务端原文；
 * - 其余（网络失败、非 JSON、HTTP 4xx 但无错误体、载荷里还没有凭据）
 *   ⇒ 一律当成「尚未就绪」继续轮询。
 *
 * ⚠️ 「HTTP 4xx 但无错误体」**不能**判死：ticket 尚未创建时端点很可能就回
 * 404（与 Qoder 设备码轮询同一形态，见 `providers/qoder.ts:1523-1526`）。
 */
export function readCodeArtsTicketError(data: unknown): CodeArtsTicketError | undefined {
  const root = asRecord(data)
  if (root === undefined) return undefined
  const inner = asRecord(root['data'])
  for (const source of [root, inner]) {
    if (source === undefined) continue
    const code = pickLooseString(source, ['error_code', 'code', 'statusCode', 'status_code'])
    const error = pickLooseString(source, ['error'])
    const message = pickLooseString(source, ['error_msg', 'message', 'msg', 'error_description'])
    const successFalse = source['success'] === false
    // `code` 为 0 / 200 表示「成功信封」（很多网关习惯），**不是**错误。
    const codeIsFailure = code !== '' && code !== '0' && code !== '200'
    if (!codeIsFailure && error === '' && !successFalse) continue
    const numeric = Number(code)
    const transient = Number.isFinite(numeric) && (numeric >= 500 || numeric === 429)
    return {
      code: code !== '' ? code : successFalse ? 'success=false' : '',
      message: message !== '' ? message : error !== '' ? error : '服务端未给出原因',
      transient,
    }
  }
  return undefined
}

/** 轮询一次的结果。 */
export type CodeArtsTicketAttempt =
  | { status: 'ready'; credential: CodeArtsTicketMaterial }
  | { status: 'pending' }

/** `fetchCodeArtsTicket` / `pollCodeArtsTicket` 的可注入项（单测据此全用 mock）。 */
export interface CodeArtsTicketOptions {
  /** 注入 fetch（单测用；默认全局 `fetch`）。 */
  fetcher?: typeof fetch
  /** 调用方取消信号（会与内部超时合并）。 */
  signal?: AbortSignal
  /** 单次请求超时（默认 15 秒）。 */
  timeoutMs?: number
  pluginName?: string
  pluginVersion?: string
}

/** 轮询选项（在 {@link CodeArtsTicketOptions} 之上加循环参数）。 */
export interface CodeArtsTicketPollOptions extends CodeArtsTicketOptions {
  /** 最多尝试次数（参考实现默认 120，`login.ts:83`）。 */
  maxAttempts?: number
  /** 两次尝试之间的间隔毫秒（参考实现默认 1000，`login.ts:88`）。 */
  gapMs?: number
  /** 注入 sleep（单测用，避免真等待）。 */
  sleep?: (ms: number) => Promise<void>
}

/**
 * **轮询一次** ticket 端点。
 *
 * 协议（逐字对齐 `login.ts:86-108`）：`GET {endpoint}?ticket_id=…&secret=…`，
 * 头为 `Content-Type: application/json;charset=UTF-8` + `plugin-name` +
 * `plugin-version`。
 *
 * @returns `ready` = 拿到凭据；`pending` = 尚未就绪 / 瞬时失败，调用方应继续。
 * @throws ProviderError 服务端给出**明确且非瞬时**的错误（见
 *   {@link readCodeArtsTicketError}）。
 */
export async function fetchCodeArtsTicket(
  ticketId: string,
  secret: string,
  options: CodeArtsTicketOptions = {},
): Promise<CodeArtsTicketAttempt> {
  const fetcher = options.fetcher ?? fetch
  const pluginName = options.pluginName ?? CODEARTS_LOGIN_PLUGIN_NAME
  const pluginVersion = options.pluginVersion ?? CODEARTS_LOGIN_PLUGIN_VERSION
  const timeoutMs = options.timeoutMs ?? 15_000
  const url = `${CODEARTS_TICKET_ENDPOINT}?ticket_id=${encodeURIComponent(ticketId)}&secret=${encodeURIComponent(secret)}`
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

  let response: Response
  try {
    response = await fetcher(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        'plugin-name': pluginName,
        'plugin-version': pluginVersion,
      },
      signal,
    })
  } catch {
    // 网络失败 / 超时：按瞬态处理，继续轮询（`login.ts:99-101` 的 `continue`）。
    return { status: 'pending' }
  }

  const text = await response.text().catch(() => '')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    // 非 JSON（网关 HTML 错误页等）：同样按瞬态处理（`login.ts:106-108`）。
    return { status: 'pending' }
  }

  const material = parseCodeArtsTicketResponse(body)
  if (material !== null) return { status: 'ready', credential: material }

  const failure = readCodeArtsTicketError(body)
  if (failure !== undefined && !failure.transient) {
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: response.status,
      message: `CodeArts 登录换取凭据被拒（HTTP ${response.status}，${failure.code === '' ? 'error' : failure.code}）：`
        + `${failure.message}。服务端原文片段：${text.trim().slice(0, 200) === '' ? '(空响应体)' : text.trim().slice(0, 200)}`,
    })
  }
  return { status: 'pending' }
}

/**
 * 轮询 ticket 端点直到拿到凭据（默认最多 120 次 × 1 秒，与参考实现同口径）。
 *
 * ⚠️ Worker 侧的调用方**不要**直接用默认值：10ms CPU 预算下不能在请求里空等
 * 两分钟。回调里用 8 次、面板轮询里用 1 次（见 `src/index.ts`）。
 */
export async function pollCodeArtsTicket(
  ticketId: string,
  secret: string,
  options: CodeArtsTicketPollOptions = {},
): Promise<CodeArtsTicketMaterial> {
  const maxAttempts = options.maxAttempts ?? 120
  const gapMs = options.gapMs ?? 1_000
  const sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) }))
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0 && gapMs > 0) await sleep(gapMs)
    const outcome = await fetchCodeArtsTicket(ticketId, secret, options)
    if (outcome.status === 'ready') return outcome.credential
  }
  throw new ProviderError({
    provider: 'codearts',
    retryable: true,
    message: `CodeArts 登录超时（已轮询 ${maxAttempts} 次仍未拿到凭据），请回到面板重新发起登录`,
  })
}

/**
 * 把 ticket 材料转成**本项目的凭据形状**。
 *
 * ⚠️ 这里**必须**回灌 {@link parseCredential}，而不是手搓字段：
 * 手搓会漏掉 `uid` 的兜底规则（`user_id` → `domain_id` → `ak:<AK>`）与
 * `expires_at` 的秒/毫秒/ISO 归一化，于是同一份 creds 会因为「登录进来」
 * 与「粘贴进来」而落成**两条账号记录**（或永远被判「已过期」而反复续期）。
 * 走同一条解析路径还顺带保证：缺 AK/SK/security_token 时**抛错**而不是产出
 * 一份永远 401 的凭据。
 */
export function codeArtsTicketCredentialToProvider(material: CodeArtsTicketMaterial): ProviderCredential {
  return parseCredential({
    provider: 'codearts',
    access_key_id: material.access_key_id,
    secret_access_key: material.secret_access_key,
    security_token: material.security_token,
    expires_at: material.expires_at,
    domain_id: material.domain_id,
    user_id: material.user_id,
    user_name: material.user_name,
    ...(material.refresh_token === undefined ? {} : { refresh_token: material.refresh_token }),
    ...(material.code_verifier === undefined ? {} : { code_verifier: material.code_verifier }),
    ...(material.dpop_private_key_jwk === undefined
      ? {}
      : { dpop_private_key_jwk: material.dpop_private_key_jwk }),
  })
}

// ── 模型目录 ──

/**
 * 列出模型目录。
 *
 * 实时拉取两个签名端点并合并去重（`models.ts:159-227`）：
 * 1. `opengw gateway/config` → `result.models[]`（benefit 模型）
 * 2. `snap-access /v1/model/builtin` → `builtinModels[]`（常规模型）
 *
 * 两者都失败时回落静态兜底表 —— **不抛错**：目录是建议性的，拉不到远端
 * 不代表不能对话（对话用的是调用方指定的模型 id）。
 *
 * ⚠️ 只把**未被改写 id** 的 gateway 条目记为 benefit：`normalizeModelId` 会把
 * `deepseek-v4-flash-0731` 改写成 `deepseek-v4-flash`，而两者在后端是不同模型、
 * benefit 属性相反（`models.ts:170-177`）。记录被改写过的 id 会把无后缀模型
 * 错误标成 benefit，导致它反而调用失败。
 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const now = Date.now()
  if (cachedModels !== undefined && now - cachedModelsAt < MODEL_CACHE_TTL_MS) return cachedModels

  const seen = new Set<string>()
  const entries: Array<{ id: string; name: string }> = []
  const benefitIds: string[] = []

  const gateway = await signedGet(CODEARTS_GATEWAY_CONFIG_URL, credential, signal)
  const gatewayModels = gateway === undefined ? undefined : extractArray(gateway, ['result', 'models'])
  if (gatewayModels !== undefined) {
    for (const item of gatewayModels) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const rawId = readString(entry, 'model_id')
      const parsed = parseModelEntry(entry, seen)
      if (parsed === undefined) continue
      if (rawId.length > 0 && normalizeModelId(rawId) === rawId) benefitIds.push(parsed.id)
      entries.push(parsed)
    }
  }

  const builtin = await signedGet(CODEARTS_BUILTIN_MODELS_URL, credential, signal, SNAP_UNSIGNED_HEADERS)
  const builtinModels = builtin === undefined ? undefined : extractArray(builtin, ['builtinModels'])
  if (builtinModels !== undefined) {
    for (const item of builtinModels) {
      if (typeof item !== 'object' || item === null) continue
      const parsed = parseModelEntry(item as Record<string, unknown>, seen)
      if (parsed !== undefined) entries.push(parsed)
    }
  }

  // 只在确实拿到 benefit 清单时才覆盖缓存，避免一次空响应把可用集合清空
  // （`models.ts:219-224` 同款取舍）。
  if (benefitIds.length > 0) remoteBenefitIds = benefitIds

  const source = entries.length > 0 ? entries : FALLBACK_MODELS.map((id) => ({ id, name: id }))
  const models: ProviderModel[] = source.map((entry) => ({
    id: entry.id,
    name: entry.name,
    contextWindow: resolveCodeArtsContextWindow(entry.id),
    // CodeArts 的目录响应里有 `max_tokens` 之类的字段，但源实现并不消费它
    // （`llm-adapter.ts` 目录只取 id/name）。这里给 0 = 未知，不编造。
    maxOutput: 0,
    // VL 多模态条目已在 parseModelEntry 里被剔除（源实现的同一策略），
    // 故这里恒 false —— 而非「猜」某个模型支持图片。
    supportsImage: false,
    isFree: isCodeArtsBenefitModel(entry.id),
  }))

  cachedModels = models
  cachedModelsAt = now
  return models
}

// ── 对话：护栏、退避重试与 benefit 404 摘头降级 ──

/** 单测可覆盖的 5xx 重试延时（默认 2000ms）。 */
let codeArtsServerRetryDelayMs = CODEARTS_SERVER_ERROR_RETRY_DELAY_MS

/** 单测辅助：注入短退避延时，避免等待真实 2 秒。 */
export function setCodeArtsRetryDelayMsForTest(ms: number): void {
  codeArtsServerRetryDelayMs = Math.max(0, Math.trunc(ms))
}

/** 单测辅助：恢复默认 2 秒退避延时与模型缓存。 */
export function resetCodeArtsRetryDelayMsForTest(): void {
  codeArtsServerRetryDelayMs = CODEARTS_SERVER_ERROR_RETRY_DELAY_MS
}

/** 单测辅助：清空模型目录缓存。 */
export function resetCodeArtsModelCacheForTest(): void {
  cachedModels = undefined
  cachedModelsAt = 0
  remoteBenefitIds = undefined
}

/** 统计请求 `messages` 中所有 base64 图片载荷的总字节数（含 OpenAI `image_url` 与 Anthropic `image`）。 */
export function measureCodeArtsImageBase64Bytes(messages: unknown): number {
  if (!Array.isArray(messages)) return 0
  let total = 0
  const countBase64 = (data: string): void => {
    const cleaned = data.replace(/\s+/g, '')
    total += cleaned.length
  }
  const inspectDataUri = (url: string): void => {
    const match = /^data:image\/[^;,\s]+;base64,(.+)$/i.exec(url.trim())
    if (match !== null && match[1] !== undefined) {
      countBase64(match[1])
    }
  }
  for (const rawMsg of messages) {
    if (typeof rawMsg !== 'object' || rawMsg === null) continue
    const content = (rawMsg as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (typeof part !== 'object' || part === null) continue
      const block = part as Record<string, unknown>
      if (block.type === 'image_url') {
        const imageUrl = block.image_url
        if (typeof imageUrl === 'string') {
          inspectDataUri(imageUrl)
        } else if (typeof imageUrl === 'object' && imageUrl !== null) {
          const url = (imageUrl as Record<string, unknown>).url
          if (typeof url === 'string') inspectDataUri(url)
        }
      } else if (block.type === 'image') {
        const source = block.source
        if (typeof source === 'object' && source !== null) {
          const srcRec = source as Record<string, unknown>
          if (srcRec.type === 'base64' && typeof srcRec.data === 'string') {
            countBase64(srcRec.data)
          }
        }
      }
    }
  }
  return total
}

/** 估算文本 token 数（非 ASCII 按 1 token/字，ASCII 按 4 字符/token 保守估算）。 */
function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0
  let nonAscii = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) nonAscii += 1
  }
  const ascii = text.length - nonAscii
  return nonAscii + Math.ceil(ascii / 4)
}

/** 估算单次推理请求输入端消耗的 token 数（覆盖 `messages` 与 `tools`）。 */
export function estimateCodeArtsInputTokens(body: Record<string, unknown>): number {
  let tokens = 0
  if (Array.isArray(body.messages)) {
    for (const rawMsg of body.messages) {
      if (typeof rawMsg !== 'object' || rawMsg === null) continue
      const msg = rawMsg as Record<string, unknown>
      tokens += 4 // 每条消息固定结构开销
      if (typeof msg.content === 'string') {
        tokens += estimateTextTokens(msg.content)
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (typeof part !== 'object' || part === null) continue
          const block = part as Record<string, unknown>
          if (block.type === 'text' && typeof block.text === 'string') {
            tokens += estimateTextTokens(block.text)
          } else if (block.type === 'image_url' || block.type === 'image') {
            tokens += 1024
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        tokens += Math.ceil(JSON.stringify(msg.tool_calls).length / 4)
      }
    }
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    tokens += Math.ceil(JSON.stringify(body.tools).length / 4)
  }
  return tokens
}

/**
 * 出站前护栏检查与请求体归一化：
 * 1. 单请求 base64 图片总量超 9.5 MiB (`9_961_472`) ⇒ 立即抛 400 `image_payload_too_large`；
 * 2. 上下文输出预留检查：`available = contextWindow - estimatedInput < 1024` ⇒ 提前抛 400 `context_window_exceeded`；
 * 3. 若用户请求的 `max_tokens` / `max_completion_tokens` 超过 `available`，自动收缩至 `available`。
 */
export function prepareCodeArtsChatBody(
  model: string,
  rawBody: Record<string, unknown>,
): Record<string, unknown> {
  const imageBytes = measureCodeArtsImageBase64Bytes(rawBody.messages)
  if (imageBytes > CODEARTS_MAX_IMAGE_BASE64_BYTES) {
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: 400,
      retryable: false,
      message:
        `CodeArts 图片载荷超限（image_payload_too_large）：单请求 base64 图片总量 ${imageBytes} 字节`
        + ` 超过 9.5 MiB（${CODEARTS_MAX_IMAGE_BASE64_BYTES} 字节）护栏上限，请压缩或减少图片数量。`,
    })
  }

  // ── top_p 校验（对齐 CodeArts 上游约束：必须在 (0, 1] 范围内，拒绝 0 / 负数 / >1 / 非数字）──
  if (rawBody.top_p !== undefined && rawBody.top_p !== null) {
    const topP = rawBody.top_p
    if (typeof topP !== 'number' || !Number.isFinite(topP) || topP <= 0 || topP > 1) {
      throw new ProviderError({
        provider: 'codearts',
        httpStatus: 400,
        retryable: false,
        message: 'CodeArts 参数错误：top_p 必须在 (0, 1] 范围内',
      })
    }
  }

  const out: Record<string, unknown> = {
    ...rawBody,
    stream: true,
    tool_stream: true,
    ...(rawBody.stream_options === undefined ? { stream_options: { include_usage: true } } : {}),
  }
  const contextWindow = resolveCodeArtsContextWindow(model)
  if (contextWindow > 0) {
    const estimatedInput = estimateCodeArtsInputTokens(rawBody)
    const available = contextWindow - estimatedInput
    if (available < CODEARTS_MIN_OUTPUT_RESERVE_TOKENS) {
      throw new ProviderError({
        provider: 'codearts',
        httpStatus: 400,
        retryable: false,
        message:
          `CodeArts 请求超出模型上下文窗口（context_window_exceeded）：估算输入约 ${estimatedInput} tokens，`
          + `窗口上限 ${contextWindow}，剩余输出空间 ${available} < ${CODEARTS_MIN_OUTPUT_RESERVE_TOKENS} tokens。`,
      })
    }
    const clampedCap = Math.floor(available)
    if (typeof out.max_tokens === 'number' && Number.isFinite(out.max_tokens) && out.max_tokens > clampedCap) {
      out.max_tokens = clampedCap
    }
    if (
      typeof out.max_completion_tokens === 'number'
      && Number.isFinite(out.max_completion_tokens)
      && out.max_completion_tokens > clampedCap
    ) {
      out.max_completion_tokens = clampedCap
    }
  }
  return out
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 发起流式对话，返回**上游原始响应**（由共享网关逐帧透传）。
 *
 * - 出站前执行图片 9.5 MiB 护栏与上下文窗口输出预留自动收缩；
 * - 显式携带官方 UA `codearts/1.0.0-1147257973136832` 规避华为 WAF `403 TM.00000001`；
 * - 携带 `maas_type: benefit` 撞 `InferHub.APIG.0101.404` 时摘头重签原地重发；
 * - 遇 HTTP >= 500 退避 2s（测试可注入短延时）原地重试最多 1 次。
 */
const FIRST_FRAME_TIMEOUT_MS = 120_000

/** 仅在等待响应头阶段生效的首帧超时守卫；拿到响应头即撤除定时器，避免截断长流。 */
function withFirstFrameTimeout(
  label: string,
  clientSignal: AbortSignal,
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const controller = new AbortController()
  const onClientAbort = (): void => controller.abort(clientSignal.reason)
  if (clientSignal.aborted) controller.abort(clientSignal.reason)
  else clientSignal.addEventListener('abort', onClientAbort, { once: true })
  const timer = setTimeout(() => {
    const timeout = new Error(
      `${label} 首帧超时：${Math.round(FIRST_FRAME_TIMEOUT_MS / 1000)} 秒内没有收到响应头`
      + '（上游不响应或连接半开，已中止本次请求）。',
    )
    timeout.name = 'TimeoutError'
    controller.abort(timeout)
  }, FIRST_FRAME_TIMEOUT_MS)
  let gotResponse = false
  return send(controller.signal)
    .then((response) => {
      gotResponse = true
      return response
    })
    .finally(() => {
      clearTimeout(timer)
      if (!gotResponse) clientSignal.removeEventListener('abort', onClientAbort)
    })
}

async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  const body = prepareCodeArtsChatBody(request.model, request.body)
  const payload = new TextEncoder().encode(JSON.stringify(body))
  const url = `${CODEARTS_CHAT_BASE}/chat/completions`

  const sendSigned = async (useBenefitHeader: boolean): Promise<Response> => {
    const extraSignedHeaders = useBenefitHeader ? { maas_type: 'benefit' } : undefined
    const signed = await signRequestHuawei(
      credential.extras.ak ?? '',
      credential.extras.sk ?? '',
      credential.accessToken,
      'POST',
      url,
      payload,
      extraSignedHeaders,
    )
    const headers = signedHeadersToHeaders(signed)
    headers.set('Content-Type', 'application/json')
    // 显式携带官方客户端 UA 规避华为 WAF 403 TM.00000001
    headers.set('User-Agent', CODEARTS_USER_AGENT)
    // Chat-Id / Session-Id 参与服务端的前缀缓存与并发会话计数；每次请求新生成即可。
    headers.set('Chat-Id', crypto.randomUUID().replaceAll('-', ''))
    headers.set('Session-Id', crypto.randomUUID().replaceAll('-', ''))
    headers.set('lang', 'en')

    try {
      return await withFirstFrameTimeout('CodeArts', request.signal, (signal) =>
        fetch(url, { method: 'POST', headers, body: payload, signal }),
      )
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw error
      throw new ProviderError({
        provider: 'codearts',
        message: `CodeArts 请求失败（网络层）：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      })
    }
  }

  let useBenefit = isCodeArtsBenefitModel(request.model)
  let retried5xx = false
  let droppedBenefit = false

  for (;;) {
    const res = await sendSigned(useBenefit)

    // ① benefit 模型撞上 InferHub.APIG.0101.404 时，摘掉 maas_type 头重签并原地重发一次
    if (useBenefit && !droppedBenefit && !res.ok && res.status === 404) {
      const errText = await res.text().catch(() => '')
      if (errText.includes('InferHub.APIG.0101.404')) {
        droppedBenefit = true
        useBenefit = false
        continue
      }
      const safeHeaders = new Headers(res.headers)
      safeHeaders.delete('content-encoding')
      safeHeaders.delete('content-length')
      return new Response(errText, {
        status: res.status,
        statusText: res.statusText,
        headers: safeHeaders,
      })
    }

    // ② HTTP >= 500 退避 2s 原地重试最多 1 次
    if (res.status >= 500 && !retried5xx) {
      retried5xx = true
      await res.body?.cancel().catch(() => {})
      try {
        await sleepAbortable(codeArtsServerRetryDelayMs, request.signal)
      } catch {
        throw new ProviderError({
          provider: 'codearts',
          message: 'CodeArts 请求已被客户端取消',
          retryable: false,
        })
      }
      continue
    }

    // ③ 命中 CloudWAF 拦截或参数错误码：归类 400 非可重试，避免无意义换号与罚号冷却
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      if (isCodeArtsWafBlockMessage(errText)) {
        throw new ProviderError({
          provider: 'codearts',
          httpStatus: 400,
          retryable: false,
          message: `CodeArts 请求被 CloudWAF 拦截（不冷却账号、不换号）：${errText.slice(0, 240)}`,
        })
      }
      if (isCodeArtsParamErrorMessage(errText)) {
        throw new ProviderError({
          provider: 'codearts',
          httpStatus: 400,
          retryable: false,
          message: `CodeArts 请求参数错误：${errText.slice(0, 240)}`,
        })
      }
      const safeHeaders = new Headers(res.headers)
      safeHeaders.delete('content-encoding')
      safeHeaders.delete('content-length')
      return new Response(errText, {
        status: res.status,
        statusText: res.statusText,
        headers: safeHeaders,
      })
    }

    return res
  }
}

// ── 积分：余额与签到 ──

/** 一次签名请求的解析结果。 */
type SnapResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: number; message: string }

/**
 * 把非 2xx 响应整理成**带服务端原因**的说明（`codearts-credits.ts:223-236`）。
 *
 * 为什么不能只写 `HTTP 401`：华为网关的错误体里带着真正的原因，例如
 * `{"error_code":"APIG.0301","error_msg":"...verify ak sk signature fail"}`。
 * 丢掉它会让「签名头位置不对」「凭据过期」「AK 无权限」这些**处置方式完全
 * 不同**的问题看起来一模一样。
 */
function describeHttpFailure(status: number, text: string): string {
  let detail = ''
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const code = readString(parsed, 'error_code')
    const msg = readString(parsed, 'error_msg')
    detail = [code, msg].filter((part) => part.length > 0).join(' ')
  } catch {
    // 非 JSON（网关 HTML 错误页等）：截断原文，避免把整页 HTML 塞进 UI。
    detail = text.trim().slice(0, 200)
  }
  return detail.length > 0 ? `HTTP ${status}：${detail}` : `HTTP ${status}`
}

/**
 * 解包响应信封（`codearts-credits.ts:303-325`）。
 *
 * **必须兼容两种形态**，因为两个端点的信封结构不同：
 * - `ops/*` 返回 `{ code, message, data }`，且 `code !== 0` 即业务失败；
 * - `statistics/plugin` **直接返回裸对象**（没有 `data` 解包步骤）。
 *
 * 判定顺序：先看 `code`（存在且非 0 即失败），再取 `data`，没有 `data`
 * 就认为 body 本身即数据。这样两种形态都能正确解析，且不会把业务失败
 * 当成成功。
 */
function unwrapSnapEnvelope(raw: Record<string, unknown>): SnapResult {
  const code = raw.code
  if (typeof code === 'number') {
    if (code !== 0) {
      const message = readString(raw, 'message') || readString(raw, 'msg')
      return { ok: false, code, message: message.length > 0 ? message : `业务码 ${code}` }
    }
    const data = raw.data
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      return { ok: true, data: data as Record<string, unknown> }
    }
    return { ok: false, code, message: '响应缺少 data 字段' }
  }
  // 无 code 字段：裸对象形态（statistics/plugin）。
  return { ok: true, data: raw }
}

/** 发起一次带签名的 snap-access 请求（失败保留原因）。 */
async function signedSnapRequest(
  method: 'GET' | 'POST',
  url: string,
  credential: ProviderCredential,
  body: string | undefined,
  signal: AbortSignal,
): Promise<SnapResult> {
  try {
    const payload = body === undefined ? new Uint8Array() : new TextEncoder().encode(body)
    // 签名**不含** SNAP_UNSIGNED_HEADERS：那两个头在签名后追加
    // （`codearts-credits.ts:340-348`）。
    const signed = await signRequestHuawei(
      credential.extras.ak ?? '',
      credential.extras.sk ?? '',
      credential.accessToken,
      method,
      url,
      payload,
    )
    const headers = signedHeadersToHeaders(signed)
    headers.set('User-Agent', CODEARTS_USER_AGENT)
    for (const [key, value] of Object.entries(SNAP_UNSIGNED_HEADERS)) headers.set(key, value)

    const res = await fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      // 调用方传入的 signal（网关在客户端断开时取消）优先，叠加 30s 上限。
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
    const text = await res.text()
    if (!res.ok) {
      // 把服务端的错误码/原因带出来 —— 只报 `HTTP 401` 会让「签名头放错位置」
      // 这类问题极难定位（源实现踩过，见 describeHttpFailure 的注释）。
      return { ok: false, code: res.status, message: describeHttpFailure(res.status, text) }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, code: -1, message: '请求失败或响应无法解析' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, code: -1, message: '请求失败或响应无法解析' }
    }
    return unwrapSnapEnvelope(parsed as Record<string, unknown>)
  } catch (error) {
    return { ok: false, code: -1, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 积分 metric 名 → 展示名（`codearts-credits.ts:142-148`）。 */
const CREDIT_METRIC_LABELS: Readonly<Record<string, string>> = {
  usageTotalPackageCredit: '总积分包',
  usageBasicPackageCredit: '基础积分包',
  usageOnDemandPackageCredit: '按需积分包',
  usageBonusPackageCredit: '赠送积分包',
}

/** 总额 metric 名（`codearts-credits.ts:150`）。 */
const TOTAL_CREDIT_METRIC = 'usageTotalPackageCredit'

/** 默认「即将过期积分」判定窗口：7 天内到期包计入 `expiring`（对标 `v2.2.4` PR #35）。 */
export const CODEARTS_EXPIRING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** 解析任意时间戳或日期串为毫秒（秒级自动 ×1000；纯日期串按当日 `23:59:59` UTC+8 解析；无效返回 `0`）。 */
function parseCodeArtsTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1_000_000_000_000 ? Math.trunc(raw) : Math.trunc(raw * 1000)
  }
  if (typeof raw !== 'string') return 0
  const trimmed = raw.trim()
  if (trimmed === '') return 0
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    if (!Number.isFinite(n) || n <= 0) return 0
    return n > 1_000_000_000_000 ? Math.trunc(n) : Math.trunc(n * 1000)
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsedDayEnd = Date.parse(`${trimmed}T23:59:59+08:00`)
    return Number.isFinite(parsedDayEnd) && parsedDayEnd > 0 ? parsedDayEnd : 0
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function readRecordExpiryMs(record: Record<string, unknown>): number {
  for (const key of [
    'earliest_expiry',
    'earliestExpiry',
    'expiring_end_time',
    'expiringEndTime',
    'expire_time',
    'expireTime',
    'expired_at',
    'expiredAt',
    'expires_at',
    'expiresAt',
    'expiration',
    'end_time',
    'endTime',
    'end_date',
    'endDate',
  ] as const) {
    const ts = parseCodeArtsTimestampMs(record[key])
    if (ts > 0) return ts
  }
  return 0
}

function roundCredit(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 100) / 100
}

/**
 * 从 `/snap-manager/v1/statistics/plugin` 响应数据中提取总额、即将过期积分与最近到期时刻（纯函数，对标 `v2.2.4` PR #35）。
 *
 * 同时兼容华为云两种真实下发形态：
 * 1. `metrics[]` 中的 `package_credit_expiring_amount` 聚合字段（`wb_codearts.py` PR #35 实测字段）；
 * 2. 逐套餐包列表（`packages` / `package_list` / `credit_packages` / `resource_packages` 或带有效期的 `metrics` 子项），
 *    自动汇总 **未来 7 天内（`0 < expiry - now <= 7d`）** 到期的剩余额度与最早到期时间 `earliestExpiry`。
 */
export function extractCodeArtsBalance(data: Record<string, unknown>, now = Date.now()): ProviderBalance {
  const metrics = data.metrics
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  let totalRemain: number | undefined
  let totalMetricExpiring = 0
  let subMetricExpiringSum = 0
  let datedWindowExpiringSum = 0
  let earliestExpiry = 0
  let sawAnyCreditMetric = false

  const trackExpiry = (ts: number): void => {
    if (ts > now && (earliestExpiry === 0 || ts < earliestExpiry)) {
      earliestExpiry = ts
    }
  }

  if (Array.isArray(metrics)) {
    for (const item of metrics) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      const metricName = readString(record, 'name')
      const label = CREDIT_METRIC_LABELS[metricName]
      if (label === undefined) continue
      sawAnyCreditMetric = true

      const amount = readNumber(record, 'package_credit_amount')
      const remain = readNumber(record, 'package_credit_remain')
      const metricExpiring =
        readNumber(record, 'package_credit_expiring_amount') ||
        readNumber(record, 'expiring_amount') ||
        readNumber(record, 'expiring_credit') ||
        readNumber(record, 'expiring')
      const expiry = readRecordExpiryMs(record)

      if (metricName === TOTAL_CREDIT_METRIC) {
        totalRemain = remain
        if (metricExpiring > 0) totalMetricExpiring = metricExpiring
        if (expiry > now && (metricExpiring > 0 || expiry - now <= CODEARTS_EXPIRING_WINDOW_MS)) {
          trackExpiry(expiry)
        }
      } else {
        if (metricExpiring > 0) subMetricExpiringSum += metricExpiring
        if (remain > 0 && expiry > now && expiry - now <= CODEARTS_EXPIRING_WINDOW_MS) {
          datedWindowExpiringSum += remain
          trackExpiry(expiry)
        } else if (metricExpiring > 0 && expiry > now) {
          trackExpiry(expiry)
        }
      }

      if (amount <= 0 && remain <= 0) continue
      packages.push({
        name: label,
        amount: roundCredit(remain),
        expiry: expiry > 0 ? expiry : 0,
      })
    }
  }

  // 解析细粒度套餐包明细列表（若服务端同时下发逐包有效期）
  const rawPkgLists = [
    data.packages,
    data.package_list,
    data.packageList,
    data.credit_packages,
    data.creditPackages,
    data.resource_packages,
    data.resourcePackages,
  ]
  let detailListExpiring = 0
  let sawDetailList = false
  for (const list of rawPkgLists) {
    if (!Array.isArray(list)) continue
    for (const rawPkg of list) {
      if (typeof rawPkg !== 'object' || rawPkg === null || Array.isArray(rawPkg)) continue
      const rec = rawPkg as Record<string, unknown>
      const status = readString(rec, 'status').toUpperCase()
      if (status === 'EXPIRED' || status === 'DISABLED' || status === 'INVALID') continue

      const remain =
        readNumber(rec, 'package_credit_remain') ||
        readNumber(rec, 'remain_amount') ||
        readNumber(rec, 'remain') ||
        readNumber(rec, 'balance') ||
        readNumber(rec, 'amount')
      const totalAmt = readNumber(rec, 'package_credit_amount') || readNumber(rec, 'total') || remain
      const expiry = readRecordExpiryMs(rec)
      // 已过期的历史包不计入可用或临期
      if (expiry > 0 && expiry <= now) continue
      if (totalAmt <= 0 && remain <= 0) continue

      sawDetailList = true
      const pkgName =
        readString(rec, 'package_name') ||
        readString(rec, 'packageName') ||
        readString(rec, 'name') ||
        readString(rec, 'type') ||
        '积分套餐包'

      if (!sawAnyCreditMetric) {
        packages.push({
          name: pkgName,
          amount: roundCredit(remain),
          expiry: expiry > 0 ? expiry : 0,
        })
      }
      if (remain > 0 && expiry > now && expiry - now <= CODEARTS_EXPIRING_WINDOW_MS) {
        detailListExpiring += remain
        trackExpiry(expiry)
      }
    }
    if (sawDetailList) break
  }

  if (!sawAnyCreditMetric && !sawDetailList) {
    return { total: 0, expiring: 0, earliestExpiry: 0, packages: [] }
  }

  const total = roundCredit(totalRemain ?? packages.reduce((sum, pkg) => sum + pkg.amount, 0))
  const rawExpiring =
    totalMetricExpiring > 0
      ? totalMetricExpiring
      : subMetricExpiringSum > 0
        ? subMetricExpiringSum
        : detailListExpiring > 0
          ? detailListExpiring
          : datedWindowExpiringSum

  const pkgMeta = readRecord(data, 'package')
  const pkgMetaExpiry = readRecordExpiryMs(pkgMeta)
  let expiring = rawExpiring
  if (expiring <= 0 && total > 0 && pkgMetaExpiry > now && pkgMetaExpiry - now <= CODEARTS_EXPIRING_WINDOW_MS) {
    expiring = total
    trackExpiry(pkgMetaExpiry)
  } else if (expiring > 0 && earliestExpiry === 0 && pkgMetaExpiry > now) {
    trackExpiry(pkgMetaExpiry)
  }

  expiring = Math.min(total, roundCredit(expiring))
  if (expiring <= 0) earliestExpiry = 0

  return {
    total,
    expiring,
    earliestExpiry,
    packages,
  }
}

/** 查余额。 */
async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const url = `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_PACKAGE_INFO_PATH}`
  const result = await signedSnapRequest('GET', url, credential, undefined, signal)
  if (!result.ok) {
    const classified = classifyCodeArtsError(result.message, result.code > 0 ? result.code : undefined)
    throw new CodeArtsAuthError({
      message: `CodeArts 账户信息查询失败：${result.message}`,
      httpStatus: result.code > 0 ? result.code : 0,
      retryable: classified.retryable,
      needsRelogin: classified.needsRelogin,
      category: classified.category,
    })
  }

  return extractCodeArtsBalance(result.data)
}

/**
 * 每日签到（完整三步流程，`codearts-credits.ts:568-641`）。
 *
 * 判定顺序（每一步都对应一个**对用户含义不同**的结果）：
 * 1. 查账户类型 —— 非积分账户 → 抛 `ProviderError`（活动范围明确限定
 *    「已升级到积分计费模式的用户」，Token 账户不该被报成「签到失败」，
 *    但也不能假装成功）；
 * 2. 查活动列表 —— 无 `USER_LOGIN` 活动 → 抛错（活动未对账号开放）；
 * 3. 活动不可领取且状态属已领取态 → `alreadyDone: true`；
 * 4. `POST /v1/ops/claim`；
 * 5. 响应 `id !== null` 时补 `POST /v1/ops/confirm`（漏掉会让积分停在
 *    「待确认」而不入账，`codearts-credits.ts:615-624`）。
 *
 * ⚠️ 第 3 步是**唯一**的幂等保护：本协议没有幂等键，也没有服务端
 * 「今天已签到」业务码可依赖（`codearts-credits.ts:55-61`），故预检不能省。
 */
async function checkin(credential: ProviderCredential, signal: AbortSignal): Promise<CheckinResult> {
  const account = await signedSnapRequest(
    'GET',
    `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_PACKAGE_INFO_PATH}`,
    credential,
    undefined,
    signal,
  )
  if (!account.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到前置失败（账户信息查询）：${account.message}`,
      retryable: account.code === 429,
    })
  }
  const pkg = readRecord(account.data, 'package')
  if (!readBool(pkg, 'is_credit_package')) {
    throw new ProviderError({
      provider: 'codearts',
      message: readBool(pkg, 'is_token_package')
        ? 'CodeArts 签到不可用：该账号是 Token 计费账户，不在「每日签到得积分」活动范围内。'
        : 'CodeArts 签到不可用：该账号不是积分计费账户，不在「每日签到得积分」活动范围内。',
    })
  }

  const delivery = await signedSnapRequest(
    'GET',
    `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_OPS_DELIVERY_PATH}?channel=${CODEARTS_OPS_CHANNEL}`,
    credential,
    undefined,
    signal,
  )
  if (!delivery.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到前置失败（活动列表查询）：${delivery.message}`,
      retryable: delivery.code === 429,
    })
  }
  const items = delivery.data.items
  if (!Array.isArray(items)) {
    throw new ProviderError({ provider: 'codearts', message: 'CodeArts 签到前置失败：活动列表响应缺少 items 字段' })
  }

  const activities = items
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item))
  // 兼容按 `type === 'USER_LOGIN'` 或按活动 ID `34` 匹配每日签到活动
  const activity = activities.find((item) => {
    const type = readString(item, 'type')
    const cid = readString(item, 'campaignId') || readString(item, 'campaign_id')
    return type === CODEARTS_DAILY_LOGIN_TYPE || cid === CODEARTS_DAILY_LOGIN_CAMPAIGN_ID
  })
  if (activity === undefined) {
    throw new ProviderError({
      provider: 'codearts',
      message: 'CodeArts 签到不可用：活动列表里没有「每日登录领取」（USER_LOGIN / 活动 34），该账号当前不在活动范围内。',
    })
  }

  // 已领取判据：`claimable === false` 且 status 属于已领取态。
  if (!readBool(activity, 'claimable')) {
    const status = readString(activity, 'status')
    if (CLAIMED_STATUSES.includes(status)) {
      return { alreadyDone: true, gained: 0, detail: '今天已签到（服务端状态：已领取）' }
    }
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到不可用：活动当前不可领取（status=${status || '未知'}），既非「已领取」也非「可领取」。`,
    })
  }

  // ⚠️ campaignId 服务端下发的是**数字**（实测 `1` 或 `34`），故用 readString 的
  // 数字兼容分支读取，再以字符串回传（`codearts-credits.ts:274-291`）。
  const campaignId = readString(activity, 'campaignId') || readString(activity, 'campaign_id')
  if (campaignId === '') {
    throw new ProviderError({ provider: 'codearts', message: 'CodeArts 签到失败：活动缺少 campaignId，无法领取' })
  }

  const claim = await signedSnapRequest(
    'POST',
    `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_OPS_CLAIM_PATH}`,
    credential,
    JSON.stringify({ campaignId, channel: CODEARTS_OPS_CHANNEL }),
    signal,
  )
  if (!claim.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到领取失败：${claim.message}`,
      httpStatus: claim.code > 0 ? claim.code : 0,
      retryable: claim.code === 429,
    })
  }

  // 服务端要求确认时才补 confirm（判据 `benefit.id !== null`）。
  // ⚠️ confirm 失败**不**把整体判为失败：积分已进入待确认态，报失败会让
  // 用户以为没领到而重复点击（`codearts-credits.ts:615-624`）。
  const benefitId = claim.data.id
  if (benefitId !== null && benefitId !== undefined) {
    await signedSnapRequest(
      'POST',
      `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_OPS_CONFIRM_PATH}`,
      credential,
      JSON.stringify({ campaignId }),
      signal,
    )
  }

  // 积分取多级回退：领取响应 → 活动条目。两处都没有时如实记 0，
  // 不臆造「1000」——文档里的 1000 是活动规则，不是本次发放的实测值。
  const gained = readNumber(claim.data, 'benefitAmount')
    || readNumber(claim.data, 'credit')
    || readNumber(claim.data, 'credits')
    || readNumber(claim.data, 'creditAmount')
    || readNumber(claim.data, 'amount')
    || readNumber(activity, 'benefitAmount')
    || readNumber(activity, 'amount')

  return {
    alreadyDone: false,
    gained,
    detail: gained > 0 ? `签到成功，获得 ${gained} 积分` : '签到成功（服务端未下发本次积分数量）',
  }
}

// ── 续期（OAuth2 refresh_token + DPoP） ──

/** base64url 编码（**去 padding**，DPoP 的 `jti` / JWS 段都用这个形态）。 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** UTF-8 文本 → base64url。 */
function base64UrlFromText(text: string): string {
  return base64UrlEncode(new TextEncoder().encode(text))
}

/**
 * 用持久化的 DPoP 私钥签一个 `dpop+jwt`（`src/oauth.ts:74-85` 的 `signDpopJws`）。
 *
 * `iat` 回退 60 秒（`Math.floor(nowMs / 1000) - 60`），防止宿主时钟偏快触发华为 STS `STS5.1804`。
 */
export async function signDpopJws(
  jwk: DpopPrivateJwk,
  htm: string,
  htu: string,
  nowMs = Date.now(),
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk as unknown as JsonWebKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const header = base64UrlFromText(JSON.stringify({
    alg: 'ES256',
    typ: 'dpop+jwt',
    // ⚠️ 只带公钥字段：把 `d` 放进 `jwk` 会**泄漏私钥**给上游（且不符合 RFC 9449）。
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
  }))
  const jtiBytes = crypto.getRandomValues(new Uint8Array(32))
  const payload = base64UrlFromText(JSON.stringify({
    htm,
    htu,
    iat: Math.floor(nowMs / 1000) - CODEARTS_DPOP_IAT_SKEW_SECONDS,
    jti: toHex(jtiBytes),
  }))
  const signingInput = `${header}.${payload}`
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(signingInput),
  )
  // ⚠️ WebCrypto 的 ECDSA 输出就是 JWS 要的 **raw r||s**（各 32 字节），
  // 与 jose 的产物一致，**不需要**再做 DER 转换。
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`
}

// ── 错误分类与单飞续期自愈（对标 `v2.2.4` PR #34 / #36 + v2.4.5 华为业务码细分） ──

export type CodeArtsErrorCategory =
  | 'relogin_required'
  | 'auth_expired'
  | 'waf_blocked'
  | 'rate_limited'
  | 'model_permission_denied'
  | 'credit_exhausted'
  | 'gateway_transient'
  | 'bad_request'

export interface CodeArtsErrorClassification {
  category: CodeArtsErrorCategory
  /** 是否属于凭据/鉴权类错误（401 或明确的 IAM/STS/token 失效）。 */
  isAuthError: boolean
  /**
   * 是否确认续期链路已无法恢复（需置 `AccountState.needsRelogin = true` 而**不是**手动 `disabled`）。
   */
  needsRelogin: boolean
  /** 是否允许重试或换号。 */
  retryable: boolean
}

/**
 * 携带结构化 `needsRelogin` 与 `category` 标记的 CodeArts 异常（继承 `ProviderError`，100% 兼容既有 `instanceof ProviderError`）。
 */
export class CodeArtsAuthError extends ProviderError {
  readonly needsRelogin: boolean
  readonly category: CodeArtsErrorCategory

  constructor(input: {
    message: string
    httpStatus?: number
    retryable?: boolean
    needsRelogin: boolean
    category: CodeArtsErrorCategory
  }) {
    super({
      provider: 'codearts',
      message: input.message,
      httpStatus: input.httpStatus,
      retryable: input.retryable,
    })
    this.needsRelogin = input.needsRelogin
    this.category = input.category
  }
}

/**
 * 精准判定并分类 CodeArts 错误（对标 `v2.2.4` PR #34 `eb65c27` / `bff5a8a` 与 PR #36 `56c7e9f`）：
 *
 * 1. **严防非 401 误判**：当存在明确的非 401 HTTP 状态码（如 `429`、`400`、`402`、`502`）时，
 *    即使响应体里的 `requestId` 或错误码（如 `14018`、`TM.00001041`）碰巧包含数字 `"401"` / `"403"`，
 *    也**绝不**误判为鉴权失效！
 * 2. **区分网关瞬时抖动与凭据彻底失效**：
 *    - HTML 网关错误页、`5xx`、`InvalidDPoPHeader`、网络中断 ⇒ `gateway_transient`（可重试，不标 `needsRelogin`）；
 *    - `429` 或 `TM.00001041` 并发会话达上限 ⇒ `rate_limited`（不触发续期、不标 `needsRelogin`）；
 *    - `402` 或积分不足/耗尽文案 ⇒ `credit_exhausted`；
 *    - 常规 `401` 或带 IAM/APIG 验签/token 过期标记的 `403` ⇒ `auth_expired`（应触发一次续期重试，不直接判死）；
 *    - `invalid_grant`、`ExpiredRefreshToken`、`STS5.1806`（refresh_token 已被消费/作废）或缺少续期材料 ⇒
 *      `relogin_required`（`needsRelogin: true`，供上层标记待重登而非永久 `disabled`！）。
 */
/** 识别华为 CloudWAF 访问拦截响应（属请求级拦截，不换号不冷却账号）。 */
export function isCodeArtsWafBlockMessage(text: string): boolean {
  const lower = String(text ?? '').toLowerCase()
  return lower.includes('inferhub.maas.003002002.502')
    && (lower.includes('cloudwaf') || String(text ?? '').includes('访问被拦截'))
}

/** 识别 CodeArts 请求级参数错误码（不换号不冷却账号）。 */
export function isCodeArtsParamErrorMessage(text: string): boolean {
  const lower = String(text ?? '').toLowerCase()
  for (const sig of [
    'inferhub.001001005',
    'request param is invalid',
    'inferhub.001001014',
    'tool type is invalid',
    'inferhub.001001017',
    'length over limit',
    'inferhub.001001028',
    'top_p cannot be zero',
  ]) {
    if (lower.includes(sig)) return true
  }
  return false
}

export function classifyCodeArtsError(input: unknown, explicitStatus?: number): CodeArtsErrorClassification {
  if (input instanceof CodeArtsAuthError) {
    return {
      category: input.category,
      isAuthError: input.category === 'auth_expired' || input.category === 'relogin_required',
      needsRelogin: input.needsRelogin,
      retryable: input.retryable,
    }
  }

  const rawText = input instanceof Error ? input.message : String(input ?? '')
  const lower = rawText.toLowerCase()

  let status =
    typeof explicitStatus === 'number' && Number.isFinite(explicitStatus) && explicitStatus > 0
      ? Math.trunc(explicitStatus)
      : input instanceof ProviderError && input.httpStatus > 0
        ? input.httpStatus
        : 0

  if (status === 0) {
    const m = /\bhttp(?:error)?\s+(\d{3})\b/i.exec(rawText) ?? /HTTP\s+(\d{3})[：:]/i.exec(rawText)
    if (m !== null && m[1] !== undefined) {
      status = Number.parseInt(m[1], 10)
    }
  }

  // ① DPoP 本次 proof 校验抖动（常以 401 返回）：明确属于瞬时可重试，绝非凭据失效
  if (lower.includes('invaliddpopheader')) {
    return { category: 'gateway_transient', isAuthError: false, needsRelogin: false, retryable: true }
  }

  // ② 明确续期终态：refresh_token 作废 / 材料缺失 / DPoP 私钥损坏 ⇒ 需重新登录（不置手动 disabled）
  if (
    /\binvalid_grant\b/i.test(rawText) ||
    lower.includes('expiredrefreshtoken') ||
    lower.includes('sts5.1806') ||
    lower.includes('refresh token has been used') ||
    rawText.includes('缺少自动续期所需的材料') ||
    rawText.includes('dpop_private_key_jwk 可能已损坏') ||
    rawText.includes('refresh_token 已失效')
  ) {
    return { category: 'relogin_required', isAuthError: true, needsRelogin: true, retryable: false }
  }

  // ③-a 优先拦截四大华为业务码：绝不归为 auth_expired 白耗一次性 STS refresh_token！
  if (lower.includes('tm.00000001')) {
    return { category: 'waf_blocked', isAuthError: false, needsRelogin: false, retryable: true }
  }
  if (lower.includes('tm.000010051')) {
    return { category: 'model_permission_denied', isAuthError: false, needsRelogin: false, retryable: false }
  }
  if (lower.includes('tm.00001050')) {
    return { category: 'credit_exhausted', isAuthError: false, needsRelogin: false, retryable: true }
  }

  // ③ HTML 网关错误页（502/504/WAF 静态页）不是 token 失效
  if (lower.includes('<html') || lower.includes('<!doctype html')) {
    return { category: 'gateway_transient', isAuthError: false, needsRelogin: false, retryable: true }
  }

  // ④ 明确的积分耗尽 / 402
  if (
    status === 402 ||
    rawText.includes('积分已耗尽') ||
    rawText.includes('积分不足') ||
    lower.includes('credit exhausted') ||
    lower.includes('credits exhausted') ||
    lower.includes('insufficient credit')
  ) {
    return { category: 'credit_exhausted', isAuthError: false, needsRelogin: false, retryable: true }
  }

  // ⑤ 明确的限流 / 并发会话满（TM.00001041 等，即使 requestId 里碰巧含 "401" 也绝不当鉴权错误！）
  if (
    status === 429 ||
    lower.includes('tm.00001041') ||
    rawText.includes('并发会话') ||
    lower.includes('concurrent session') ||
    lower.includes('too many requests')
  ) {
    return { category: 'rate_limited', isAuthError: false, needsRelogin: false, retryable: true }
  }

  // ⑥ 5xx 或传输层网络超时
  if (status >= 500 || rawText.includes('网络失败') || rawText.includes('请求失败（网络层）')) {
    return { category: 'gateway_transient', isAuthError: false, needsRelogin: false, retryable: true }
  }

  const hasExplicitTokenFailurePhrase =
    lower.includes('invalid_token') ||
    lower.includes('invalid-token') ||
    lower.includes('token expired') ||
    lower.includes('security_token expired') ||
    lower.includes('decrypt token fail') ||
    lower.includes('incorrect iam authentication') ||
    lower.includes('verify ak sk signature fail') ||
    /\bapig\.030[12]\b/i.test(rawText) ||
    /\bapig\.0602\b/i.test(rawText)

  // ⑦ 当存在明确的非 401 状态码时，忽略裸 "401" 数字（防止 requestId / 14018 误触发）
  if (status > 0) {
    if (status === 401) {
      return { category: 'auth_expired', isAuthError: true, needsRelogin: false, retryable: true }
    }
    if (status === 403) {
      if (hasExplicitTokenFailurePhrase || /\bunauthorized\b/i.test(rawText)) {
        return { category: 'auth_expired', isAuthError: true, needsRelogin: false, retryable: true }
      }
      return { category: 'gateway_transient', isAuthError: false, needsRelogin: false, retryable: true }
    }
    if (hasExplicitTokenFailurePhrase) {
      return { category: 'auth_expired', isAuthError: true, needsRelogin: false, retryable: true }
    }
    return { category: 'bad_request', isAuthError: false, needsRelogin: false, retryable: false }
  }

  // 无显式 HTTP 状态码时：只认独立 401 状态词或明确鉴权短语，不匹配长串数字/hex 内部子串
  const standalone401 = /(?:^|[\s:(])401(?:$|[\s:),.])/.test(lower)
  if (hasExplicitTokenFailurePhrase || standalone401 || /\bunauthorized\b/i.test(rawText)) {
    return { category: 'auth_expired', isAuthError: true, needsRelogin: false, retryable: true }
  }

  return { category: 'bad_request', isAuthError: false, needsRelogin: false, retryable: false }
}

/** 判断一次响应/异常是否属于需要触发 token 刷新的 CodeArts 鉴权错误（排除 429 与 `requestId` 含 `401` 误报）。 */
export function isCodeArtsAuthFailure(status: number, bodyOrMessage: string): boolean {
  return classifyCodeArtsError(bodyOrMessage, status).isAuthError
}

/** 判断异常是否明确要求将账号标记为 `needsRelogin = true`（而非永久 `disabled`）。 */
export function isCodeArtsNeedsReloginError(error: unknown): boolean {
  return classifyCodeArtsError(error).needsRelogin
}

/** 刚刚完成单飞刷新的短期结果缓存，供同一批并发 401 中稍晚到达的请求直接复用新凭据。 */
const RECENT_REFRESH_TTL_MS = 15_000
const MAX_RECENT_REFRESH_CACHE = 256
const refreshInFlight = new Map<string, Promise<ProviderCredential>>()
const recentRefreshCache = new Map<
  string,
  { prevAccessToken: string; prevRefreshToken: string; fresh: ProviderCredential; at: number }
>()

/** 清理进程内 CodeArts 单飞刷新去重缓存（供单测隔离使用）。 */
export function resetCodeArtsRefreshState(): void {
  refreshInFlight.clear()
  recentRefreshCache.clear()
}

function refreshSingleflightKey(credential: ProviderCredential): string {
  const uid = credential.uid.trim()
  if (uid !== '') return uid
  const ak = (credential.extras.ak ?? '').trim()
  if (ak !== '') return `ak:${ak}`
  return `rt:${credential.refreshToken.trim()}`
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/**
 * 执行单次真实 STS `refresh_token` 换新请求（内部由 {@link refresh} 的 singleflight 包装调用）。
 */
async function performRefreshOnce(credential: ProviderCredential): Promise<ProviderCredential> {
  const refreshToken = credential.refreshToken.trim()
  const codeVerifier = (credential.extras[EXTRA_CODE_VERIFIER] ?? '').trim()
  const jwkRaw = credential.extras[EXTRA_DPOP_JWK] ?? ''
  const jwk = asJwk(jwkRaw)

  // 三样缺一即不可静默续期（参考 `src/service.ts:18-30` 的 `isCodeArtsRefreshable`）。
  const missing: string[] = []
  if (refreshToken === '') missing.push('refresh_token')
  if (codeVerifier === '') missing.push('code_verifier')
  if (jwk === undefined) missing.push('dpop_private_key_jwk')
  if (jwk === undefined || missing.length > 0) {
    throw new CodeArtsAuthError({
      needsRelogin: true,
      category: 'relogin_required',
      retryable: false,
      message: `CodeArts 凭据缺少自动续期所需的材料（${missing.join('、')}），无法自动续期，`
        + '请重新登录「码道」并导出完整凭据（新版 IAM OAuth 凭据除三项 AK/SK/security_token 外，'
        + '还带 `refresh_token`、`code_verifier` 与 `dpop_private_key_jwk`）。',
    })
  }

  let dpop: string
  try {
    dpop = await signDpopJws(jwk, 'POST', CODEARTS_STS_TOKEN_ENDPOINT)
  } catch (error) {
    throw new CodeArtsAuthError({
      needsRelogin: true,
      category: 'relogin_required',
      retryable: false,
      message: `CodeArts DPoP 签名失败（dpop_private_key_jwk 可能已损坏），请重新登录：`
        + `${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const form = new URLSearchParams({
    client_id: CODEARTS_OAUTH_CLIENT_ID,
    code_verifier: codeVerifier,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })

  let res: Response
  try {
    // 底层共享请求只绑固定超时，不绑单个调用方的取消信号，避免并发调用方 A 断开时把一次性 refresh_token 轮换结果掐丢
    res = await fetch(CODEARTS_STS_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        DPoP: dpop,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    })
  } catch (error) {
    throw new CodeArtsAuthError({
      needsRelogin: false,
      category: 'gateway_transient',
      retryable: true,
      message: `CodeArts 续期网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const text = await res.text().catch(() => '')
  let parsed: Record<string, unknown> = {}
  try {
    const candidate = JSON.parse(text) as unknown
    if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>
    }
  } catch {
    // 非 JSON（网关 HTML 错误页）：保持空对象，由下方按状态码归类。
  }

  const credentials = readRecord(parsed, 'credentials')
  const securityToken = readString(credentials, 'security_token')
  const errorCode = readString(parsed, 'error_code')
  const errorName = readString(parsed, 'error')
  const errorMsg = readString(parsed, 'error_msg') || readString(parsed, 'error_description')

  if (errorName.includes('InvalidDPoPHeader') || errorCode.includes('InvalidDPoPHeader')) {
    throw new CodeArtsAuthError({
      httpStatus: res.status,
      retryable: true,
      needsRelogin: false,
      category: 'gateway_transient',
      message: `CodeArts 续期被拒（${errorName || errorCode}：本次 DPoP proof 未通过校验，多为时钟偏差或重放判定），`
        + '将重试；凭据本身仍然有效，无需人工干预',
    })
  }

  if (
    errorName === 'invalid_grant' ||
    errorCode.includes('ExpiredRefreshToken') ||
    errorCode.includes('STS5.1806') ||
    errorMsg.toLowerCase().includes('refresh token has been used')
  ) {
    throw new CodeArtsAuthError({
      httpStatus: res.status,
      retryable: false,
      needsRelogin: true,
      category: 'relogin_required',
      message: `CodeArts 登录态已过期（refresh_token 已失效：${errorName || errorCode || errorMsg}），请重新登录`,
    })
  }

  if (!res.ok || securityToken === '') {
    const detail = text.trim() === '' ? '(空响应体)' : text.slice(0, 200)
    const isRateLimited = res.status === 429
    throw new CodeArtsAuthError({
      httpStatus: res.status,
      retryable: res.status >= 500 || isRateLimited || text.toLowerCase().includes('<html'),
      needsRelogin: false,
      category: isRateLimited ? 'rate_limited' : 'gateway_transient',
      message: `CodeArts 续期失败（HTTP ${res.status}）：${detail}`,
    })
  }

  const nextAk = readString(credentials, 'access_key_id')
  const nextSk = readString(credentials, 'secret_access_key')
  const nextRefreshRaw = readString(parsed, 'refresh_token')
  const nextRefresh = nextRefreshRaw !== '' ? nextRefreshRaw : credential.refreshToken

  const expiration = readString(credentials, 'expiration')
  const parsedExpiry = expiration === '' ? Number.NaN : Date.parse(expiration)
  const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : credential.expiresAt

  return {
    ...credential,
    accessToken: securityToken,
    refreshToken: nextRefresh,
    expiresAt,
    extras: {
      ...credential.extras,
      ...(nextAk === '' ? {} : { ak: nextAk }),
      ...(nextSk === '' ? {} : { sk: nextSk }),
      [EXTRA_CODE_VERIFIER]: codeVerifier,
      [EXTRA_DPOP_JWK]: JSON.stringify(jwk),
    },
  }
}

/**
 * 用 `refresh_token` 换一份新凭据（内置按账号 singleflight 并发合并 + 刚轮换旧令牌短路复用）。
 *
 * 华为 STS 的 `refresh_token` 是一次性轮换型：同一账号多个请求同时撞上 401 时，
 * 只向 STS 发一次换新请求；同批稍晚持旧 token 进入的调用直接复用刚换出的新凭据，
 * 避免第二个请求因 `STS5.1806 the refresh token has been used` 把好账号误标成 `needsRelogin`。
 */
async function refresh(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderCredential> {
  const key = refreshSingleflightKey(credential)
  const now = Date.now()

  // 清理过期短期缓存
  for (const [k, entry] of recentRefreshCache) {
    if (now - entry.at > RECENT_REFRESH_TTL_MS) {
      recentRefreshCache.delete(k)
    }
  }

  const recent = recentRefreshCache.get(key)
  if (
    recent !== undefined &&
    now - recent.at <= RECENT_REFRESH_TTL_MS &&
    (credential.accessToken === recent.prevAccessToken || credential.refreshToken === recent.prevRefreshToken) &&
    recent.fresh.accessToken !== credential.accessToken
  ) {
    return recent.fresh
  }

  let shared = refreshInFlight.get(key)
  if (shared === undefined) {
    const prevAccessToken = credential.accessToken
    const prevRefreshToken = credential.refreshToken
    shared = performRefreshOnce(credential).then(
      (fresh) => {
        if (recentRefreshCache.size >= MAX_RECENT_REFRESH_CACHE) {
          const oldestKey = recentRefreshCache.keys().next().value
          if (oldestKey !== undefined) recentRefreshCache.delete(oldestKey)
        }
        recentRefreshCache.set(key, {
          prevAccessToken,
          prevRefreshToken,
          fresh,
          at: Date.now(),
        })
        refreshInFlight.delete(key)
        return fresh
      },
      (err) => {
        refreshInFlight.delete(key)
        throw err
      },
    )
    refreshInFlight.set(key, shared)
  }

  return await raceWithAbortSignal(shared, signal)
}

// ── 供应商实例 ──

export const codeartsProvider: Provider = {
  /**
   * 对象判别式：CodeArts 用 **AK/SK 签名**，字段与其它家完全不重叠。
   *
   * 有 `access_key_id` + `secret_access_key` 就一定是它。
   */
  matchesShape(input) {
    return (
      typeof input['access_key_id'] === 'string'
      && typeof input['secret_access_key'] === 'string'
    )
  },
  id: 'codearts',
  name: 'CodeArts（华为云码道）',
  capabilities: {
    /**
     * ❌ **不可用**：华为的登录链路在服务端就是个**死循环**，远程回调收不到。
     *
     * ## 实测结论（用户两次真实登录，地址栏取证）
     *
     * 用户登录后被送到**华为自己的中间页**（不是我们的回调）：
     * ```
     * https://devcloud.cn-north-4.huaweicloud.com/doer/login?ticket_id=…
     *   &auth_callback_url=<我们的回调>&fingerprint=<base64(该URL自身)>
     * ```
     * 其中 `fingerprint` 解码后**只是它自己**，**不含 token** ⇒ 登录尚未完成。
     *
     * 而该页返回的是一段跳转脚本，它把浏览器**又送回登录页**：
     * ```js
     * if (uri.host === window.location.host) href = targethref   // 只有同 host 才跳
     * location.replace('https://auth.huaweicloud.com/authui/login?service=' + href)
     * ```
     * ⇒ 登录页 → 登录 → `/doer/login` → 又回登录页，**无限循环**。
     *
     * 实测排除了「回调地址不合法」这一可能：对
     * `127.0.0.1` / 我们的 URL / `evil.example.com` / **完全不带该参数**，
     * 该页返回的响应**逐字节相同** —— 即它**根本不读** `auth_callback_url`。
     *
     * ## 为什么参考实现能成
     * 它的 `auth_callback_url` 是 `http://127.0.0.1:<port>/authentication` ——
     * 浏览器**直连用户本机端口**，不经过 `authui/login` 这条链的二次跳转。
     * Worker 收不到本机端口，故这条路**架构上不成立**。
     *
     * ⚠️ **不要靠「换个 callback 地址」或「补 fingerprint 分支」来修** ——
     * 那些都试过了，问题在华为侧的跳转链，不在我们这边。
     * 除非华为支持设备码或远程回调，否则只能「粘贴凭据导入」。
     */
    login: false,
    loginBlockedReason:
      '华为的登录跳转链在服务端会死循环（浏览器被反复送回登录页），'
      + '而它的回调只认本机 127.0.0.1 端口 —— Worker 收不到。这是上游的协议限制，'
      + '不是本服务的缺失。请从码道 IDE / 桌面端导出凭据后粘贴导入。',
    listModels: true,
    chat: true,
    balance: true,
    checkin: true,
  },
  parseCredential,
  listModels,
  chat,
  balance,
  checkin,
  /**
   * ✅ **可静默续期**：`POST https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens`
   * （OAuth2 `grant_type=refresh_token` + DPoP proof，完整说明见 {@link refresh}）。
   *
   * 为什么必须有它（实测踩到）：本地 CODEARTS 凭据的 `expires_at` 是 ISO 串且
   * **已经过期**，于是所有签名请求 401 `APIG.0301`；而凭据里的 `refresh_token`、
   * `code_verifier`、`dpop_private_key_jwk` 三样齐全、还能用。
   *
   * ⚠️ 与别家不同的是**续期材料**：DPoP 私钥与 PKCE verifier 现在存于
   * `extras`（旧凭据没有这两项 → 只能重新登录，见 {@link parseCredential}）。
   */
  refresh,
  /**
   * 换号判据：429（限流）与 402（额度耗尽）值得换号；
   * **401/403 也值得换号** —— CodeArts 经 APIG 网关鉴权，SecurityToken
   * 被提前吊销或 AK 无权限时正是这两个状态码，另一个账号可能仍有效
   * （`llm-adapter.ts:435-447` 的 `isAuthError` 即按 401/403 识别鉴权失败）。
   */
  /**
   * 是否该换号重试。
   *
   * ⚠️ **`TM.00001041`（并发会话数已达上限）必须算进来**。
   * 它是**账户级的瞬时并发限制**（HTTP **400**，不是 429），
   * 与账号本身是否健康无关 —— 若当成普通失败，会把一个好账号
   * 打进熔断冷却，而真实情况只是「同时开着的会话满了」。
   *
   * ⚠️ 参考实现的做法是**轮询排队状态端点**直到放行
   *（`llm-adapter.ts:268-278` 的 `QUEUE_STATUS_BASE`，最多 30 分钟）。
   * 本项目**不做**这个轮询：Workers 单次调用只有 10ms CPU，
   * 在请求内空等 10 秒 × N 次既超预算又占着连接。
   * 改为**换号**（其它账号可能还有余量）+ 如实把原因告诉调用方。
   */
  shouldRotate(status: number, detail?: string): boolean {
    if (detail !== undefined) {
      // 81011 内容安全审核拒答、TM.000010051 无权调用、CloudWAF 拦截与参数错码均属请求级拒绝，绝不换号或罚账号冷却
      if (
        /TM\.000010051|\b81011\b/i.test(detail)
        || isCodeArtsWafBlockMessage(detail)
        || isCodeArtsParamErrorMessage(detail)
      ) {
        return false
      }
      if (/TM\.00001050|TM\.00000001/i.test(detail)) return true
    }
    if (status === 429 || status === 402 || status === 401 || status === 403) return true
    if (status === 400 && detail !== undefined) {
      return /TM\.00001041|并发会话|peak\s+usage|try\s+again\s+after|high\s+demand|too\s+many\s+requests/i.test(
        detail,
      )
    }
    return false
  },
}
