/**
 * Qoder（阿里系）供应商适配器 —— 国际版 `qoder` 与中国版 `qodercn` **共用一份实现**。
 *
 * ## 为什么两个变体只有一个实现
 *
 * 中国版与国际版的**协议完全相同**，差异**全部**是配置字段值
 * （`deepseek-harness-codearts/src/qoder-product.ts:176-180`：
 * 「两个取值共用同一套协议实现……不存在『CN 要另写一份协议』的情况」）。
 * 故此文件用 {@link buildQoderProduct} 参数化，**不要**复制实现文件 ——
 * 那会让每一处已记录的缺陷修两遍
 * （`AGENTS.md` 的 qodercn 章节第 1 条）。
 *
 * ## 本供应商最容易踩的四条（全部有实测出处）
 *
 * 1. **两条推理路径认两套模型名，且 host 不同**：
 *    加密端点 `api2.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation`
 *    认**目录 key**（`qfmodel` / `dmodel`）；公开端点 `api2-v2.qoder.sh`
 *    只认通用名（`qwen-flash`），目录 key 一律 `Unsupported model`。
 *    两者**不是同一个 host**，混用 404。
 *    ⇒ 本适配器只走加密端点（`src/qoder-product.ts:188-207`）。
 * 2. **模型列表优先拉远端目录**：`GET /algo/api/v2/model/list` 需 COSY 签名 ——
 *    早先因此恒用静态表（`AGENTS.md` 的 Qoder 章节第 3 条），但静态表的倍率会过期。
 *    现把 WASM 为推理生成的签名**改签**到目录路径（{@link resignQoderHeaders}），
 *    拉取失败才回退静态表。
 * 3. **登录是 PKCE 设备码轮询**（不起本地监听端口），故 Workers 可行；
 *    但轮询的 **HTTP 404 表示「用户尚未完成授权」**，必须继续轮询而不是报错
 *    （`deepseek-harness-codearts/src/qoder-oauth.ts:107-118` 的实测依据：
 *    该端点 404，而任意不存在路径回 401）。
 * 4. **`options.tools` 必须真的下发到请求体顶层 `tools`**，且工具历史要保留
 *    `tool_calls` / `tool_call_id`（**OpenAI 风格**，不是 Anthropic 风格）。
 *    不下发会让模型用正文里的 XML 臆造工具调用 → 任务终止
 *    （`AGENTS.md` 的 Qoder 章节第 6 条，两处真实缺陷）。
 *
 * ## 与 Workers 相关的两个移植决定（都已在注释里给出后果）
 *
 * - **WASM 改为模块 import**：`src/qoder-wasm.ts` 用 wrangler 内置的
 *   `CompiledWasm` 规则（`node_modules/wrangler/wrangler-dist/cli.js:150957`）
 *   拿到 `WebAssembly.Module`，取代参考实现的 `readFileSync`。
 *   ✅ 已实测：`deploy --dry-run` 打包成功（292.00 KiB / gzip 131.05 KiB），
 *   glue 能正常产出鉴权字段与签名请求。
 * - **机器身份改为用户配置**：参考实现 spawn `runtime-info.exe`
 *   （`deepseek-harness-codearts/src/qoder-machine.ts:421`）取
 *   `Cosy-MachineToken` / `Cosy-MachineType`。Workers **无 `child_process`**
 *   （`AGENTS.md §2.5` 第 4 条）。故这两个值改为凭据 `extras` 里的两个字符串。
 *   ⚠️ **后果必须知道**（`src/qoder-machine.ts:33-59`）：缺这两个头时
 *   **国际版**的 `/sash/api/v1/me/campaigns` 只回 **1 条 `VIEW_DETAILS`、`claimable:false`**，
 *   于是「今天已领」与「服务端没下发可领项」在响应上**无法区分** ——
 *   参考实现因此把「未领取」误报成「今天已领」（用户报障）。
 *   本适配器**刻意不复制该行为**：没有可领项时 `checkin()` **抛错**
 *   说明原因，而不是返回 `alreadyDone:true`（见 {@link checkin}）。
 *   **中国版不需要**这两个头（不带反而正常下发，见 {@link QoderProduct.checkinRequiresMachine}）。
 */

import { ProviderError } from './types.js'
import type {
  ChatRequest,
  CheckinResult,
  Provider,
  ProviderBalance,
  ProviderCredential,
  ProviderModel,
} from './types.js'
import { md5Hex } from './md5.js'
import { prepareQoderInfer, resetQoderWasm, type QoderInferMessage, type QoderInferTool } from './qoder-wasm.js'

// ─────────────────────────── 产品配置 ───────────────────────────

/**
 * Qoder 客户端 COSY 协议版本号（升级至 `1.1.79`，取代 `qoder-wasm.ts` 旧默认 `1.1.49`）。
 */
export const DEFAULT_COSY_VERSION = '1.1.79'

/** 出站请求默认 `Cosy-MachineOS` 操作系统标识（桌面端抓包实证为 `win32`）。 */
export const DEFAULT_COSY_MACHINE_OS = 'win32'

/** 兜底模型目录中的一个条目。 */
export interface QoderFallbackModel {
  /** 模型目录 **key**（如 `qfmodel`）—— 只能走加密端点。 */
  id: string
  name: string
  /**
   * 模型在远端目录中的来源场景（`chat` 或 `app`）。
   *
   * 来源于 `app` 场景的模型（如 `HungerG` / `hmodel` / `QoDuck`）在出站推理时
   * 需自动切换为桌面 `app` 身份参数隔离，避免 CLI 身份被拒或串扰。
   */
  scene?: 'chat' | 'app'
  /**
   * 上下文窗口（**总上下文**）。
   *
   * ⚠️ 取目录 `context_config` 档位表的**最大档**，**不是 `max_input_tokens`**。
   * 两者经常自相矛盾（CN `dmodel`：`max_input_tokens` 96000、档位表却到 1M），
   * 而官方客户端只认档位表 —— 依据
   * `deepseek-harness-codearts/src/qoder-product.ts:36-46` 与
   * `AGENTS.md` 的「2.1」节（含 asar 里 `zX()` 的源码与 3 个模型的实测上限）。
   */
  contextWindow: number
  supportsImage?: boolean
  supportsThinking?: boolean
  /**
   * 可选思考档位（远端 `thinking_config.enabled.efforts` 的**键名**）。
   *
   * ## 三个必须记住的口径（照抄参考实现 qoder-product.ts 的实测结论）
   *
   * 1. **取键名不取值**：目录形如 `efforts: { xhigh:{}, low:{}, medium:{is_default:true} }`，
   *    键即档位 id；按**目录原始顺序**保存（官方客户端也按对象键序渲染）。
   * 2. **`is_default` 是「默认选中」不是「多选」**：IDE 里是下拉单选。
   * 3. **「关闭思考」不塞进这个数组** —— 它由 {@link supportsDisable} 单独表达
   *   （客户端会自己追加 `none`）。这里手动塞 `none` 会造成语义重复。
   *
   * ⚠️ 档位必须在客户端白名单内（`none/low/medium/high/xhigh/max`），
   * 不在的会被**静默丢弃**。
   */
  efforts?: readonly string[]
  /**
   * 默认思考档位（目录 `efforts.<key>.is_default === true` 的那一项）。
   *
   * ⚠️ **必须落在 {@link efforts} 内**，否则客户端会拿一个不存在的档位发请求
   *（本项目已有 `11150`「reasoning_effort 该模型不支持」的上游报错记录）。
   * 无 `is_default` 时不设，让上游自行决定。
   */
  defaultEffort?: string
  /**
   * 是否提供「关闭思考」（目录 `thinking_config.disabled` 分支存在即 true）。
   *
   * ⚠️ 与 {@link efforts} **相互独立**，不能用一个标志表达：实测 CN 的
   * `qmodel`/`qmodel_latest` 没有档位但能关闭；而 `gfmodel`/`gmodel` 等
   * 有档位却不能关闭。
   */
  supportsDisable?: boolean
  isFree?: boolean
  /** 计费倍率（目录 `price_factor`）。**0 是合法值（免费）**，不能当缺失。 */
  priceFactor?: number
}

/**
 * 国际版模型目录（**实测数据**，17 条）。
 *
 * 出处：`deepseek-harness-codearts/src/qoder-product.ts:362-436`
 * （`QODER_FALLBACK_MODELS`，逐条对照本机 `~/.qoder/.models/{uid}/catalog-v6`）。
 * ⚠️ **不要凭印象改数值** —— 国际版曾因「手工估值 + 单测只断言 id 列表」
 * 让 14 个模型的价格长期漂移未被发现（用户报障）。
 *
 * ⚠️ **运行时优先用远端目录**（{@link fetchQoderModelCatalog}），这张表只在
 * 远端拉取失败时兜底。`qmodel_38max` / `qmodel_latest` / `qmodel` 三项的倍率
 * 按 shuishuipingan/qoder2api-hub 的最新目录快照（0.5 / 0.5 / 0.1）校正过。
 */
export const QODER_FALLBACK_MODELS: readonly QoderFallbackModel[] = [
  { id: 'auto', name: 'Auto', contextWindow: 200_000, supportsImage: true, priceFactor: 0.5 },
  { id: 'ultimate', name: 'Ultimate', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 2 },
  { id: 'performance', name: 'Performance', contextWindow: 1_000_000, supportsImage: true, priceFactor: 1.1 },
  { id: 'efficient', name: 'Efficient', contextWindow: 1_000_000, supportsImage: true, priceFactor: 0.3 },
  { id: 'smodel', name: 'Sonus', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 8 },
  { id: 'cmodel', name: 'Cantus', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 4 },
  // 免费额度模型（`is_free`）：e2e 探针默认用它们以免消耗积分。
  { id: 'qmodel_38max', name: 'Qwen3.8-Max', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, isFree: true, priceFactor: 0.5, efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'xhigh', supportsDisable: true },
  // ⚠️ `priceFactor: 0` 是**免费**（实测），不是缺失。
  { id: 'qfmodel', name: 'Qwen3.8-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, isFree: true, priceFactor: 0, efforts: ['xhigh', 'low', 'medium'], defaultEffort: 'medium', supportsDisable: true },
  { id: 'qmodel_latest', name: 'Qwen3.7-Max', contextWindow: 1_000_000, supportsImage: true, priceFactor: 0.5 },
  { id: 'qmodel', name: 'Qwen3.7-Plus', contextWindow: 1_000_000, supportsImage: true, priceFactor: 0.1 },
  { id: 'kmodel_latest', name: 'Kimi-K3', contextWindow: 1_000_000, supportsImage: true, priceFactor: 1.4, efforts: ['high', 'low', 'max'], defaultEffort: 'max' },
  { id: 'kmodel', name: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, supportsImage: true, priceFactor: 0.8, efforts: ['high', 'low', 'max'], defaultEffort: 'max' },
  { id: 'gmodel', name: 'GLM-5.3', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.8, efforts: ['high', 'low', 'max'], defaultEffort: 'max' },
  { id: 'gfmodel', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.1, efforts: ['high', 'max'], defaultEffort: 'max' },
  { id: 'dmodel', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.5, efforts: ['high', 'max'], defaultEffort: 'max', supportsDisable: true },
  { id: 'dfmodel', name: 'DeepSeek-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.1, efforts: ['high', 'max', 'low'], defaultEffort: 'max', supportsDisable: true },
  { id: 'mmodel', name: 'MiniMax-M3', contextWindow: 1_000_000, supportsImage: true, priceFactor: 0.2 },
]

/**
 * 中国版模型目录（**实测数据**，14 条）。
 *
 * 出处：`deepseek-harness-codearts/src/qoder-product.ts:480-581`
 * （`QODER_CN_FALLBACK_MODELS`，逐条对照本机 `~/.qoder-cn/.models/{uid}/catalog-v6`）。
 *
 * ⚠️ **不能沿用国际版那张 17 条的表**：
 * - CN 独有 `q37fmodel` / `gm51model`；
 * - CN **没有** `ultimate` / `performance` / `efficient` / `smodel` / `cmodel`
 *   —— 沿用会让菜单出现 5 个 CN 端点根本不认的模型，点了就报错；
 * - `mmodel` 在 CN 是 **MiniMax-M2.7**（国际版 M3），且档位表**只有 200K 一档**。
 *
 * ⚠️ 同国际版：**运行时优先用远端目录**，这张表只兜底；三项 Qwen 倍率已按
 * shuishuipingan/qoder2api-hub 的最新 CN 目录快照校正。
 */
export const QODER_CN_FALLBACK_MODELS: readonly QoderFallbackModel[] = [
  { id: 'auto', name: 'Auto', contextWindow: 200_000, supportsImage: true, supportsThinking: true, priceFactor: 0.5 },
  { id: 'qmodel_38max', name: 'Qwen3.8-Max', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, isFree: true, priceFactor: 0.5 },
  { id: 'qfmodel', name: 'Qwen3.8-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, isFree: true, priceFactor: 0 },
  { id: 'qmodel_latest', name: 'Qwen3.7-Max', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.5 },
  { id: 'qmodel', name: 'Qwen3.7-Plus', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.1 },
  // CN 独有：Qwen3.7-Flash（国际版目录无此 key）。
  { id: 'q37fmodel', name: 'Qwen3.7-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.1 },
  // ⚠️ CN 的 `max_input_tokens` 是 96000，但档位表有 1M 档 → 填 1M（口径见 `contextWindow`）。
  { id: 'dmodel', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.5 },
  // ⚠️ CN 目录原本这三项全缺（`supportsThinking`/`efforts`/`defaultEffort`），
  // 导致 `/v1/models` 里该模型既不能报档位、客户端也选不了思考强度。
  // 2026-10-21 实测 reasoning_tokens 单调分层：
  //   low=206 / high=436 / max=736 / **不传=1212**
  // 「不传」比 low 多 5.9 倍 —— 上游默认走最重思考，必须显式声明档位。
  { id: 'dfmodel', name: 'DeepSeek-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.1, efforts: ['low', 'high', 'max'], defaultEffort: 'high', supportsDisable: true },
  { id: 'gmodel', name: 'GLM-5.3', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.8 },
  { id: 'gfmodel', name: 'GLM-5.3-Flash', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.1 },
  // CN 独有：GLM-5.2（国际版目录无此 key）。
  { id: 'gm51model', name: 'GLM-5.2', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.6 },
  { id: 'kmodel_latest', name: 'Kimi-K3', contextWindow: 1_000_000, supportsImage: true, priceFactor: 1.4 },
  { id: 'kmodel', name: 'Kimi-K2.8-Preview', contextWindow: 1_000_000, supportsImage: true, supportsThinking: true, priceFactor: 0.8 },
  // ⚠️ 唯一档位表只有 200K 一档的 CN 模型 —— 不要跟着其它条改成 1M。
  { id: 'mmodel', name: 'MiniMax-M2.7', contextWindow: 200_000, priceFactor: 0.2 },
]

export type QoderVariant = 'qoder' | 'qodercn' | 'qwenwork' | 'qwenwork-intl'

/** QwenWork（千问办公，国内公有云 `gateway.qwenwork.cn`）兜底模型目录。 */
export const QWENWORK_FALLBACK_MODELS: readonly QoderFallbackModel[] = [
  { id: 'flash', name: '标准', contextWindow: 131_072, supportsImage: false, supportsThinking: false, isFree: true, priceFactor: 0 },
  { id: 'pro', name: '高级', contextWindow: 131_072, supportsImage: false, supportsThinking: false },
  { id: 'qwen3.8-max-preview', name: 'Qwen3.8-Max', contextWindow: 131_072, supportsImage: false, supportsThinking: false },
]

/** QwenWork Intl（国际版 `qwenwork.ai` / `gateway.qwenwork.ai`）三档路由池目录。 */
export const QWENWORK_INTL_FALLBACK_MODELS: readonly QoderFallbackModel[] = [
  { id: 'qwork-auto', name: 'Standard｜Qwen3.8-Flash', contextWindow: 200_000, supportsImage: true, isFree: false },
  { id: 'qwork-advanced', name: 'Pro', contextWindow: 400_000, supportsImage: true, isFree: false },
  { id: 'qwork-ultimate', name: 'Flagship', contextWindow: 1_000_000, supportsImage: true, isFree: false },
]

const QWENWORK_APP_VERSION = '1.2.1'
const QWENWORK_APP_RELEASE = '1.2.1-26092107'
const QWENWORK_COSY_VERSION = '1.1.59'
const QWENWORK_SYSTEM_PROMPT =
  'You are QwenWork (qw), a helpful assistant. Use the instructions below and the tools available to you to assist the user.'

function qwenworkClientHeaders(): Record<string, string> {
  return {
    'User-Agent': `qoderwork/${QWENWORK_APP_VERSION}`,
    'X-Request-Id': crypto.randomUUID(),
    'X-QwenWork-Version': QWENWORK_APP_VERSION,
    'X-QwenWork-Release-Version': QWENWORK_APP_RELEASE,
    'X-QwenWork-Build': QWENWORK_APP_RELEASE.split('-')[1] ?? '26092107',
    'X-QwenWork-Platform': 'linux',
    'X-QwenWork-Arch': 'x64',
    'X-QwenWork-Channel': 'stable',
  }
}

/** Qoder / QwenWork 产品配置（同一套 COSY 协议实现，差异收敛为配置字段）。 */
export interface QoderProduct {
  id: QoderVariant
  displayName: string
  /** 登录与 OAuth 基址。 */
  authBase: string
  /** OpenAPI 基址（轮询、续期、userinfo、`/sash/` 或 `/api/v1/adapter/` 都走它）。 */
  openApiBase: string
  /**
   * **加密推理**基址（`agent_chat_generation` 所在 host）。
   *
   * ⚠️ 与公开端点 `api2-v2.qoder.sh` **不是同一个 host**：加密端点走
   * `api2.qoder.sh`（`QoderProduct.encryptedInferBase` 的注释，
   * `src/qoder-product.ts:200-207`），写错会 404。
   */
  encryptedInferBase: string
  /**
   * OAuth client id（**prod 环境**那一个）。
   *
   * ⚠️ 两个 client id 的对应关系**容易读反**：源码
   * `client_id: i ? J_a : G_a`，调用点第 4 参是 `isProd()` —— prod → `true`
   * → **`J_a`**。用错的那个会让服务端在**授权回调阶段**拒绝，页面报
   * 「参数无效 / 你可以稍后前往 IDE 客户端并登录Qoder」（真实缺陷）。
   */
  clientId: string
  /** 请求体 `metadata.context` 的客户端标识（源码 `Fp()` 的 CLI 默认值）。 */
  clientMetadata: {
    client_type: string
    business_product: string
    business_type: string
    scene: string
  }
  /**
   * `/sash/` 端点（用量、活动）的 `Cosy-ClientType` 头取值。
   *
   * ⚠️ **与 `clientMetadata.client_type` 不是同一个身份**：
   * 那个是推理请求体加密信封里的 CLI 身份（`'5'`）；本值是官方**桌面客户端**
   * 身份（`'10'`）。服务端按这个头进入活动下发分支
   * （`src/qoder-product.ts:244-274` 的对照表：`'5'` → 空活动、`'10'` → 1 条）。
   */
  sashClientType: string
  /**
   * 每日签到是否**必须**带真实设备身份头（`Cosy-MachineToken` + `Cosy-MachineType`）。
   *
   * - **国际版 `true`**：不带 → 服务端不下发 `CLAIM_BENEFIT`（本文件 {@link checkin} 的消融表；
   *   Zhengyuuuui/qoder2api `checkin.go:73-88`、L0NE-6/Qoder-Daily 同结论）。
   * - **中国版 `false`**：完全不带指纹头 → **正常下发**；带**自造/过期**的
   *   machineToken 反而**不下发**（Zhengyuuuui/qoder2api `checkin.go:76-79` 单变量对照；
   *   shuishuipingan/qoder2api-hub 同结论：派生假头会让每日领取活动被过滤）。
   *   故 CN 缺头时照常签到，带头却没拿到可领项时再**不带头重试一次**。
   */
  checkinRequiresMachine: boolean
  userAgentPrefix: string
  fallbackModels: readonly QoderFallbackModel[]
  /** 可选覆盖的 COSY 协议版本（QwenWork 要求 `1.1.59`）。 */
  cosyVersion?: string
  /** 可选覆盖的推理 `session_type`（QwenWork 要求 `qoder_work`）。 */
  sessionType?: string
  /** 可选覆盖的推理 `business.product`（QwenWork 要求 `qoder_work`）。 */
  businessProduct?: string
  /** 可选固定系统提示前缀（QwenWork 注入官方 QwenWork 身份，防止触发 Qoder 队列拦截）。 */
  systemPrompt?: string
  /** 可选模型目录场景键（QwenWork 只读 `qwork` 场景）。 */
  modelScene?: string
  /** 国际版 QwenWork 设为 `false`：三档均带 `price_factor=0` 但仍扣积分，只认 `is_free`。 */
  freePricing?: boolean
  /** 设备码授权与续期携带的 `redirect_uri`（QwenWork 国内版 `qwenwork-cn://`，国际版 `qwenwork://`）。 */
  deviceRedirect?: string
  /** 是否为 QwenWork 站点（使用 `qwenworkClientHeaders`、`account-context`+`wallets` 余额、无签到）。 */
  isQwenWork?: boolean
}

/**
 * 构造一份产品配置（支持 `qoder` / `qodercn` / `qwenwork` / `qwenwork-intl`）。
 */
export function buildQoderProduct(variant: QoderVariant): QoderProduct {
  if (variant === 'qwenwork') {
    return {
      id: 'qwenwork',
      displayName: 'QwenWork (千问办公)',
      authBase: 'https://gateway.qwenwork.cn',
      openApiBase: 'https://gateway.qwenwork.cn',
      encryptedInferBase: 'https://gateway.qwenwork.cn',
      clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
      clientMetadata: {
        client_type: '6',
        business_product: 'qoder_work',
        business_type: 'agent',
        scene: 'qwork',
      },
      sashClientType: '6',
      checkinRequiresMachine: false,
      userAgentPrefix: 'qoderwork',
      fallbackModels: QWENWORK_FALLBACK_MODELS,
      cosyVersion: QWENWORK_COSY_VERSION,
      sessionType: 'qoder_work',
      businessProduct: 'qoder_work',
      systemPrompt: QWENWORK_SYSTEM_PROMPT,
      modelScene: 'qwork',
      deviceRedirect: 'qwenwork-cn://',
      isQwenWork: true,
    }
  }
  if (variant === 'qwenwork-intl') {
    return {
      id: 'qwenwork-intl',
      displayName: 'QwenWork Intl (千问办公国际版)',
      authBase: 'https://gateway.qwenwork.ai',
      openApiBase: 'https://gateway.qwenwork.ai',
      encryptedInferBase: 'https://gateway.qwenwork.ai',
      // 国际版设备码 wrapper 唯一接受的品牌 client_id 与裸 deeplink redirect_uri
      clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
      clientMetadata: {
        client_type: '6',
        business_product: 'qoder_work',
        business_type: 'agent',
        scene: 'qwork',
      },
      sashClientType: '6',
      checkinRequiresMachine: false,
      userAgentPrefix: 'qoderwork',
      fallbackModels: QWENWORK_INTL_FALLBACK_MODELS,
      cosyVersion: QWENWORK_COSY_VERSION,
      sessionType: 'qoder_work',
      businessProduct: 'qoder_work',
      systemPrompt: QWENWORK_SYSTEM_PROMPT,
      modelScene: 'qwork',
      freePricing: false,
      deviceRedirect: 'qwenwork://',
      isQwenWork: true,
    }
  }
  if (variant === 'qodercn') {
    return {
      id: 'qodercn',
      displayName: 'Qoder (中国版)',
      authBase: 'https://qoder.cn',
      openApiBase: 'https://openapi.qoder.com.cn',
      // ⚠️ CN **没有**可用的公开 OpenAI 兼容端点：
      // `gateway.qoder.com.cn` 上的 `/model/v1/chat/completions` 实测回 **503**
      // （`src/qoder-product.ts:594-604`）。故这里与 `encryptedInferBase` 同值
      // 仅表示「没有独立公开端点」，**不要**据此发请求。
      encryptedInferBase: 'https://gateway.qoder.com.cn',
      clientId: '732aef47-9cf2-46a2-95fe-4cebb5d0d1fa',
      // CN 沿用国际版的 **CLI** 身份（源码 `Fp()` 默认值）；CN 实测接受
      // （`AGENTS.md` 的 qodercn 章节第 5 条：CN 实测接受默认值 `qodercli`）。
      clientMetadata: {
        client_type: '5',
        business_product: 'cli',
        business_type: 'agent',
        scene: 'assistant',
      },
      sashClientType: '10',
      checkinRequiresMachine: false,
      userAgentPrefix: 'qoder',
      fallbackModels: QODER_CN_FALLBACK_MODELS,
    }
  }
  return {
    id: 'qoder',
    displayName: 'Qoder',
    authBase: 'https://qoder.com',
    openApiBase: 'https://openapi.qoder.sh',
    // ⚠️ 不是 `environments.prod.inferBaseUrl`（那是 `api2.qoder.sh`）……
    // 不，正是它：源码 `Sja = { prod: "api2-v2.qoder.sh" }` 是**公开**端点，
    // 加密端点用 `environments.prod.inferBaseUrl` = `api2.qoder.sh`。
    encryptedInferBase: 'https://api2.qoder.sh',
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    clientMetadata: {
      client_type: '5',
      business_product: 'cli',
      business_type: 'agent',
      scene: 'assistant',
    },
    sashClientType: '10',
    checkinRequiresMachine: true,
    userAgentPrefix: 'qoder',
    fallbackModels: QODER_FALLBACK_MODELS,
  }
}

// ─────────────────────────── 凭据 ───────────────────────────

/** 凭据里的关键 extras 键。 */
const EXTRA_MACHINE_ID = 'machineId'
const EXTRA_MACHINE_TOKEN = 'machineToken'
const EXTRA_MACHINE_TYPE = 'machineType'
/** 可选的第三件（`Cosy-MachineCode`），runtime-info 输出里与 token/type 同出。 */
const EXTRA_MACHINE_CODE = 'machineCode'
/** 可选的计算机主机名（`Cosy-MachineHostname`），Windows 中文系统常见非 ASCII 字符（`88lin` `43d8960`）。 */
const EXTRA_MACHINE_HOSTNAME = 'machineHostname'
/** 可选的操作系统标识（`Cosy-MachineOS`，缺省回退 {@link DEFAULT_COSY_MACHINE_OS}）。 */
const EXTRA_MACHINE_OS = 'machineOs'
/** 可选的设备身份来源标记（`real` | `derived`，参考 `xu20060420fan-cell` `6e453f3`）。 */
const EXTRA_MACHINE_IDENTITY_SOURCE = 'machineIdentitySource'

/**
 * 返回 Qoder 官方 `runtime-info` 辅助程序对应的环境码（对齐 `xu20060420fan-cell` `f46a277`）。
 *
 * - **国际版（`qoder`）→ `'3'`**：调用方式 `runtime-info 3 --account-stdin`，stdin 传入 `{"account":"<uid>"}\n`；
 * - **中国版（`qodercn`）→ `'0'`**：调用方式 `runtime-info 0 --account-stdin`。
 *
 * ⚠️ 踩坑记录：裸跑 `runtime-info`（不传 `'3'`）产出的默认是国内环境 `'0'` 的 token，
 * 拿去打国际版 `/sash/api/v1/me/campaigns` 会被静默过滤掉 `CLAIM_BENEFIT`（只剩 `VIEW_DETAILS`）。
 */
export function qoderRuntimeInfoEnv(variant: 'qoder' | 'qodercn' | string): '3' | '0' {
  const v = variant.trim().toLowerCase()
  return v === 'qodercn' || v === 'cn' || v === 'china' ? '0' : '3'
}

/**
 * 将可能含非 ASCII（如中文 Windows 主机名 `"小林的电脑"`、`"电脑-café"`）的请求头值编码为
 * Web Standard `fetch` / `Headers` 合法的 UTF-8 → Latin-1 `ByteString`，并拦截 CR/LF/NUL 头注入。
 *
 * ## 为什么必须有这一层（参考 `88lin/workbuddy-auto-signin` `43d8960`）
 *
 * WHATWG Fetch 规范要求所有请求头值为 `ByteString`（每个 UTF-16 码元 `<= 0xFF`）。
 * 当凭据携带含中文或重音字符的计算机名/设备字段时，直接传给 `fetch` 会立即抛：
 * `TypeError: Cannot convert argument to a ByteString because the character ... has a value > 255`。
 * 将 UTF-8 字节序列按单字节映射到 Latin-1 码元（`0x00..0xFF`），既满足 `Headers` 校验、对纯 ASCII 零开销且幂等，
 * 又能在底层传输层原样写出 UTF-8 字节；同时显式拒绝 `\r` / `\n` / `\0` 防止请求头行注入。
 */
export function encodeQoderHeaderValue(value: string, headerName = ''): string {
  if (/[\r\n\0]/.test(value)) {
    throw new ProviderError({
      provider: 'qoder',
      message: `Qoder 请求头${headerName === '' ? '' : ` ${headerName}`}含非法换行或空字节控制字符`,
    })
  }
  let hasNonLatin1 = false
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0xff) {
      hasNonLatin1 = true
      break
    }
  }
  if (!hasNonLatin1) return value
  const utf8 = new TextEncoder().encode(value)
  let out = ''
  for (let i = 0; i < utf8.length; i += 1) {
    out += String.fromCharCode(utf8[i]!)
  }
  return out
}

/** 对整组出站 HTTP 请求头执行控制字符校验与 UTF-8 `ByteString` 编码（幂等）。 */
export function sanitizeQoderHeaders(headers: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (/[\r\n\0]/.test(key)) {
      throw new ProviderError({
        provider: 'qoder',
        message: 'Qoder 请求头名称含非法换行或空字节控制字符',
      })
    }
    safe[key] = encodeQoderHeaderValue(value, key)
  }
  return safe
}

/** 宽容读取：接受嵌套（`{credential:{…}}` / `{data:{…}}`）与扁平两种形态。 */
function unwrapCredential(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({ provider: 'qoder', message: '凭据必须是 JSON 对象' })
  }
  const record = input as Record<string, unknown>
  // 常见的三种包装层（面板导出、DSH 快照、本项目的存储条目）。
  for (const key of ['credential', 'credentials', 'data', 'qoder']) {
    const nested = record[key]
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      return nested as Record<string, unknown>
    }
  }
  return record
}

/** 取第一个非空字符串字段。 */
function readString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** 解析绝对过期时刻（epoch ms）。兼容秒、毫秒、ISO 字符串与 `expires_in` 相对时长。 */
function readExpiresAt(source: Record<string, unknown>): number {
  for (const key of ['expire_time', 'expireTime', 'expiresAt', 'expires_at', 'expires']) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      // ⚠️ 10 位视为**秒**、13 位视为**毫秒**。Go 侧与本项目都踩过这个坑
      // （`AGENTS.md` 的「已实测发现的约束」第 5 条）。
      return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
    }
    if (typeof value === 'string' && value.length > 0) {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  const expiresIn = source['expires_in'] ?? source['expiresIn']
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Date.now() + (expiresIn < 1e7 ? Math.round(expiresIn * 1000) : Math.round(expiresIn))
  }
  return 0
}

/** 从 JWT 的 payload 段里取字段（**不验签** —— 只用于展示/兜底，不做安全判据）。 */
export function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  const payload = parts[1] ?? ''
  try {
    // base64url → 标准 base64，再补齐 padding（`atob` 不接受缺 padding 的输入）。
    const padded = payload.replace(/-/g, '+').replace(/_/g, '/')
    const withPad = padded + '='.repeat((4 - (padded.length % 4)) % 4)
    const json = atob(withPad)
    const parsed = JSON.parse(json) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析 Qoder 凭据。
 *
 * 接受的形态（都来自真实世界）：
 * 1. 本插件登录产出的 `QoderCredential`（`security_oauth_token` / `access_token`
 *    **双写同值**，见 `deepseek-harness-codearts/src/qoder.ts:144-164`）；
 * 2. 只写了 `access_token` / `token` 的扁平形态；
 * 3. 上面任一种再套一层 `{credential:{…}}` / `{data:{…}}`。
 *
 * ⚠️ **`machineId` 缺失时自动生成**：它是**本插件自己生成并持久化**的随机
 * UUID（不是硬件指纹，见 `src/qoder.ts:71-79`），且「值不被服务端绑定校验」
 * —— 但**加密推理必需**，因为它参与 `QoderContext` 的密钥派生。
 * 服务端对它的要求是「同一个凭据每次用同一个值」，故这里**生成后必须由调用方
 * 持久化**（本函数把它放进 `extras`，调用方会连同凭据一起加密存盘）。
 *
 * ⚠️ **绝不用空串兜底 access token**（`types.ts` 的硬要求）。
 */
export function parseCredential(input: unknown, providerId: QoderVariant = 'qoder'): ProviderCredential {
  const source = unwrapCredential(input)

  const accessToken = readString(source, [
    'security_oauth_token',
    'securityOauthToken',
    'deviceToken',
    'device_token',
    'access_token',
    'accessToken',
    'token',
    'access',
  ])
  if (accessToken === undefined) {
    throw new ProviderError({
      provider: providerId,
      message: `${providerId} 凭据缺少访问令牌（需要 \`access_token\` / \`security_oauth_token\` / \`deviceToken\`）；`
        + '请用面板的设备码登录，或从客户端导出后粘贴完整 JSON',
    })
  }

  const machineId = readString(source, ['machine_id', 'machineId'])
    ?? crypto.randomUUID()

  // uid：优先显式字段，其次 JWT 的 `sub` / `user_id`。
  // ⚠️ **加密推理需要 uid**（`generate_runtime_auth_fields` 用它派生
  // `encrypt_user_info`；参考实现 `src/qoder.ts:154-161` 的实测结论）。
  const jwt = decodeJwtPayload(accessToken)
  const uid = readString(source, ['uid', 'user_id', 'userId'])
    ?? (jwt === undefined ? undefined : readString(jwt, ['sub', 'user_id', 'userId', 'uid']))
  if (uid === undefined) {
    throw new ProviderError({
      provider: providerId,
      message: `${providerId} 凭据缺少账号 id（\`uid\` / \`user_id\`），且访问令牌里也解不出 \`sub\`。`
        + '加密推理必须知道 uid，请重新走一次设备码登录',
    })
  }

  const nickname = readString(source, ['nickname', 'user_name', 'userName', 'name', 'email'])
    ?? (jwt === undefined ? undefined : readString(jwt, ['name', 'nickname']))

  /**
   * extras 是兜底口袋；机器头是**用户提供的配置**（Workers 无 child_process）。
   * 只有国际版签到必需；中国版不需要（见 `checkinRequiresMachine`）。
   */
  const extras: Record<string, string> = { [EXTRA_MACHINE_ID]: machineId }
  const machineToken = readString(source, ['machineToken', 'machine_token', 'cosyMachineToken'])
  const machineType = readString(source, ['machineType', 'machine_type', 'cosyMachineType'])
  if (machineToken !== undefined) extras[EXTRA_MACHINE_TOKEN] = machineToken
  if (machineType !== undefined) extras[EXTRA_MACHINE_TYPE] = machineType
  const machineCode = readString(source, ['machineCode', 'machine_code', 'cosyMachineCode'])
  if (machineCode !== undefined) extras[EXTRA_MACHINE_CODE] = machineCode
  const machineHostname = readString(source, [
    'machineHostname',
    'machine_hostname',
    'cosyMachineHostname',
    'hostname',
    'computerName',
    'computer_name',
  ])
  if (machineHostname !== undefined) extras[EXTRA_MACHINE_HOSTNAME] = machineHostname
  const machineOs = readString(source, ['machineOs', 'machine_os', 'cosyMachineOs'])
  if (machineOs !== undefined) extras[EXTRA_MACHINE_OS] = machineOs
  const identitySource = readString(source, ['machineIdentitySource', 'identity_source', 'identitySource'])
  if (identitySource !== undefined) extras[EXTRA_MACHINE_IDENTITY_SOURCE] = identitySource
  // QwenWork 企业/团队账号刷新需要保留 identity=biz 与 teamId
  const identity = readString(source, ['identity'])
  const teamId = readString(source, ['teamId', 'team_id'])
  if (identity !== undefined) extras['identity'] = identity
  if (teamId !== undefined) extras['teamId'] = teamId

  return {
    provider: providerId,
    uid,
    accessToken,
    refreshToken: readString(source, ['deviceRefresh', 'device_refresh', 'refresh_token', 'refreshToken', 'refresh']) ?? '',
    expiresAt: readExpiresAt(source),
    nickname: nickname ?? uid,
    extras,
  }
}

// ─────────────────────────── 模型目录 ───────────────────────────

/**
 * 兜底表 / 远端目录 → 统一形状。
 *
 * ## `isFree` 的口径：**只认倍率 0**
 *
 * ⚠️ 目录的 `is_free` **不等于「不扣费」**：它标的是「免费额度模型」
 *（Qwen3.8-Max 的 `is_free=true`，但 `price_factor=0.5`，照样按 0.5 扣）。
 * 面板与 `/v1/models` 把 `isFree` 渲染成「免费」—— 直接透传会让用户以为
 * Qwen3.8-Max 不花钱。故：有倍率时**以倍率为准**（0 才是免费），
 * 只有缺倍率时才退回 `is_free`。
 */
export function toProviderModels(
  models: readonly QoderFallbackModel[],
  options: { freePricing?: boolean } = {},
): ProviderModel[] {
  const byPrice = options.freePricing !== false
  return models.map((m) => ({
    id: m.id,
    name: m.name,
    contextWindow: m.contextWindow,
    // ⚠️ 目录里**没有**单次输出上限字段（那是 `max_input_tokens` 之外的另一个
    // 概念，官方目录未下发）。给 0 = 未知，**不编造** —— 编造会让客户端算出
    // 错误的输出预算（与 `workbuddy.ts:97-99` 同款纪律）。
    maxOutput: 0,
    supportsImage: m.supportsImage === true,
    isFree: byPrice && m.priceFactor !== undefined ? m.priceFactor === 0 : m.isFree === true,
    // ⚠️ **必须透传倍率**：面板「资费」列与 `/v1/models` 的名称都靠它显示
    //（早先漏传，面板里 Qoder 一律显示「—」、客户端看不到倍率）。
    ...(m.priceFactor === undefined ? {} : { priceFactor: m.priceFactor }),
    // ⚠️ **必须透传思考档位**（同款教训：漏传 = 下游一律看不到）。
    // `/v1/models` 的 `reasoning_efforts` 与面板生成的 DSH `reasoningEfforts`
    // 都从这三个字段来；漏一个，用户就会看到「这个模型选不了思考强度」。
    ...(m.efforts === undefined || m.efforts.length === 0 ? {} : { reasoningEfforts: [...m.efforts] }),
    ...(m.defaultEffort === undefined ? {} : { defaultEffort: m.defaultEffort }),
    ...(m.supportsDisable === true ? { canDisableThinking: true } : {}),
  }))
}

/** 远端模型目录的签名路径（签名时去掉 `/algo` 前缀，见 {@link resignQoderHeaders}）。 */
const QODER_MODEL_LIST_PATH = '/api/v2/model/list'
/** 远端目录缓存时长：目录变化很慢，但倍率有错峰促销，10 分钟足够跟上。 */
/**
 * 客户端接受的思考档位白名单（官方 asar 常量 `Qj`）。
 *
 * ⚠️ 不在白名单内的档位会被客户端**静默丢弃**，表现为「设了没生效」。
 * 另有别名 `disabled`/`off` → `none`，但那是由客户端处理的，这里不重复。
 */
const EFFORT_WHITELIST = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

const QODER_CATALOG_TTL_MS = 10 * 60_000
/** 拉目录的单次超时（只读接口，不该拖慢 `/v1/models`）。 */
const QODER_CATALOG_TIMEOUT_MS = 15_000

/** 每个变体（`qoder` / `qodercn`）一份的目录缓存。 */
const qoderCatalogCache = new Map<string, { at: number; models: QoderFallbackModel[] }>()

/** 测试用：清空目录缓存。 */
export function resetQoderCatalogCache(): void {
  qoderCatalogCache.clear()
}

/** 大小写不敏感地找头名（WASM 给的是 `Authorization` / `Cosy-Key` 这种首字母大写形态）。 */
function findHeaderName(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  return Object.keys(headers).find((k) => k.toLowerCase() === lower)
}

/**
 * 把 WASM 为推理请求生成的 COSY 签名**改签到另一个路径 / body**。
 *
 * ## 为什么能这样做（本地实测）
 *
 * `Authorization: Bearer COSY.<载荷>.<签名>` 里的签名是
 *
 * ```
 * md5hex(载荷 + "\n" + Cosy-Key + "\n" + Cosy-Date + "\n" + body + "\n" + 路径（去掉 /algo）)
 * ```
 *
 * —— 用这条公式对 WASM 的推理请求重算，结果与 WASM 输出**逐字节一致**；
 * 再用它给 `GET /algo/api/v2/model/list`（body 为空串）改签，网关**通过签名校验**
 *（假令牌实测：改签后回 `105 Login expired`，不改签回 `101 Signature invalid`）。
 * 公式与 Zhengyuuuui/qoder2api 的 `cosy.SignRequest`、shuishuipingan/qoder2api-hub
 * 的 `qoder_sign.py` 一致（只参考了公式，未复制代码）。
 *
 * ⚠️ 只改签名，**载荷原样保留**：载荷里是 WASM 加密的用户信息，我们没有、也不需要密钥。
 */
export function resignQoderHeaders(
  headers: Record<string, string>,
  signPath: string,
  body: string,
): Record<string, string> {
  const authName = findHeaderName(headers, 'Authorization')
  const keyName = findHeaderName(headers, 'Cosy-Key')
  const dateName = findHeaderName(headers, 'Cosy-Date')
  const auth = authName === undefined ? undefined : headers[authName]
  const match = auth === undefined ? null : /^Bearer\s+COSY\.([^.\s]+)\.[0-9a-fA-F]+$/.exec(auth)
  if (authName === undefined || keyName === undefined || dateName === undefined || match === null) {
    throw new Error('WASM 返回的请求头里没有可识别的 COSY 签名')
  }
  const payload = match[1] ?? ''
  const path = signPath.startsWith('/algo/') ? signPath.slice('/algo'.length) : signPath
  const material = [payload, headers[keyName] ?? '', headers[dateName] ?? '', body, path].join('\n')
  const signature = md5Hex(new TextEncoder().encode(material))
  return { ...headers, [authName]: `Bearer COSY.${payload}.${signature}` }
}

/**
 * 非聊天模型（补全 / 代码检索 / 生图）—— 不能出现在 `/v1/models` 里。
 *
 * 判据来自 shuishuipingan/qoder2api-hub 对远端目录的过滤口径：远端 `chat`
 * 场景里偶尔混入这些内部模型，点了只会报错。
 */
export function isNonChatQoderModel(key: string): boolean {
  const k = key.toLowerCase()
  return k === 'lite'
    || k.startsWith('codewise-')
    || k.startsWith('completion-')
    || k.endsWith('-image-alpha')
    || k.endsWith('-image-alpha-edit')
    || k.endsWith('-taco-completion')
}

/**
 * 解析远端 `GET /algo/api/v2/model/list` 的响应。
 *
 * 合并 `chat` + `app` 两个场景的条目并按 `key` 去重（`chat` 优先、`app` 补充，
 * 解锁 `QoDuck` / `HungerG` 等桌面端模型），同时记录来源 `scene` 供推理出站隔离。
 */
export function parseQoderModelCatalog(raw: unknown, sceneKey?: string): QoderFallbackModel[] {
  const root = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  const sources: Array<{ scene: 'chat' | 'app'; items: unknown[] }> = sceneKey !== undefined
    ? [{ scene: 'chat', items: Array.isArray(root[sceneKey]) ? (root[sceneKey] as unknown[]) : [] }]
    : [
        { scene: 'chat', items: Array.isArray(root.chat) ? root.chat : [] },
        { scene: 'app', items: Array.isArray(root.app) ? root.app : [] },
      ]
  const enabled: QoderFallbackModel[] = []
  const all: QoderFallbackModel[] = []
  const seen = new Set<string>()
  for (const { scene, items } of sources) {
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const key = typeof entry.key === 'string' ? entry.key.trim() : ''
      if (key === '' || seen.has(key) || isNonChatQoderModel(key)) continue
      seen.add(key)

      let contextWindow = 0
      const tiers = entry.context_config
      if (typeof tiers === 'object' && tiers !== null) {
        for (const tier of Object.values(tiers as Record<string, unknown>)) {
          const count = typeof tier === 'object' && tier !== null
            ? (tier as Record<string, unknown>).token_count
            : undefined
          if (typeof count === 'number' && Number.isFinite(count) && count > contextWindow) contextWindow = count
        }
      }
      if (contextWindow === 0 && typeof entry.max_input_tokens === 'number' && entry.max_input_tokens > 0) {
        contextWindow = entry.max_input_tokens
      }

      const price = entry.price_factor
      const priceFactor = typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : undefined
      const displayName = typeof entry.display_name === 'string' && entry.display_name.trim() !== ''
        ? entry.display_name.trim()
        : key
      const thinkingConfig = typeof entry.thinking_config === 'object' && entry.thinking_config !== null
        ? entry.thinking_config as Record<string, unknown>
        : undefined
      const enabledBranch = thinkingConfig !== undefined && typeof thinkingConfig.enabled === 'object' && thinkingConfig.enabled !== null
        ? thinkingConfig.enabled as Record<string, unknown>
        : undefined
      const rawEfforts = enabledBranch !== undefined && typeof enabledBranch.efforts === 'object' && enabledBranch.efforts !== null
        ? enabledBranch.efforts as Record<string, unknown>
        : undefined
      const efforts: string[] = []
      let defaultEffort: string | undefined
      if (rawEfforts !== undefined) {
        for (const [effortKey, meta] of Object.entries(rawEfforts)) {
          const id = effortKey.trim().toLowerCase()
          if (!EFFORT_WHITELIST.has(id) || efforts.includes(id)) continue
          efforts.push(id)
          if (defaultEffort === undefined && typeof meta === 'object' && meta !== null
            && (meta as Record<string, unknown>).is_default === true) {
            defaultEffort = id
          }
        }
      }
      if (defaultEffort !== undefined && !efforts.includes(defaultEffort)) defaultEffort = undefined

      const model: QoderFallbackModel = {
        id: key,
        name: displayName,
        scene,
        contextWindow,
        supportsImage: entry.is_vl === true,
        supportsThinking: entry.is_reasoning === true,
        ...(entry.is_free === true ? { isFree: true } : {}),
        ...(priceFactor === undefined ? {} : { priceFactor }),
        ...(efforts.length === 0 ? {} : { efforts }),
        ...(defaultEffort === undefined ? {} : { defaultEffort }),
        ...(thinkingConfig !== undefined && thinkingConfig.disabled !== undefined ? { supportsDisable: true } : {}),
      }
      all.push(model)
      if (entry.enable !== false) enabled.push(model)
    }
  }
  return enabled.length > 0 ? enabled : all
}

/**
 * 判断模型是否属于桌面 `app` 场景（如 `HungerG` / `hmodel` / `QoDuck`）。
 *
 * 命中后出站需自动切换为桌面 `app` 身份参数隔离，避免 CLI 身份被拒或串扰。
 */
export function isQoderAppSceneModel(modelKey: string, catalogEntry?: QoderFallbackModel): boolean {
  if (catalogEntry?.scene === 'app') return true
  const keyLower = modelKey.trim().toLowerCase()
  if (keyLower === 'hmodel' || keyLower === 'hungerg' || keyLower === 'qoduck') return true
  if (catalogEntry !== undefined && /(?:hungerg|qoduck)/i.test(catalogEntry.name)) return true
  return false
}

/** 按模型归属场景生成出站 `metadata`（普通模型走 CLI 身份，`HungerG`/`hmodel`/`app` 场景切桌面 `app` 隔离）。 */
export function resolveQoderInferMetadata(
  product: QoderProduct,
  modelKey: string,
  catalogEntry?: QoderFallbackModel,
): QoderProduct['clientMetadata'] {
  if (isQoderAppSceneModel(modelKey, catalogEntry)) {
    return {
      client_type: product.sashClientType,
      business_product: 'app',
      business_type: 'agent',
      scene: 'app',
    }
  }
  return { ...product.clientMetadata }
}

/** 为推理与目录请求头补齐 `Cosy-MachineOS`（若 WASM 未带）。 */
function withCosyMachineOsHeader(
  headers: Record<string, string>,
  credential: ProviderCredential,
): Record<string, string> {
  if (findHeaderName(headers, 'Cosy-MachineOS') !== undefined) return headers
  return {
    ...headers,
    'Cosy-MachineOS': credential.extras[EXTRA_MACHINE_OS] ?? DEFAULT_COSY_MACHINE_OS,
  }
}

/**
 * 用账号凭据拉远端模型目录（带 10 分钟缓存）。
 *
 * ## 请求形态
 *
 * `GET {encryptedInferBase}/algo/api/v2/model/list?Encode=1`，头部取 WASM 为推理
 * 生成的那一套（`Cosy-*` 设备 / 版本 / 用户头 + COSY 签名），再
 * {@link resignQoderHeaders 改签}到目录路径、body 为空串。
 *
 * ⚠️ hub 版说要带 `qoder_encode("{}")` 作 body 发 GET —— 但 `fetch` 规范禁止 GET
 * 带 body；空 body 的签名实测同样通过校验（Zhengyuuuui 版也是空 body）。
 */
export async function fetchQoderModelCatalog(
  product: QoderProduct,
  credential: ProviderCredential,
  signal?: AbortSignal,
): Promise<QoderFallbackModel[]> {
  const cached = qoderCatalogCache.get(product.id)
  if (cached !== undefined && Date.now() - cached.at < QODER_CATALOG_TTL_MS) return cached.models

  const prepared = await prepareQoderInfer({
    user: { uid: credential.uid, securityOauthToken: credential.accessToken },
    machineId: credential.extras[EXTRA_MACHINE_ID] ?? credential.uid,
    metadata: { ...product.clientMetadata },
    host: product.encryptedInferBase,
    clientVersion: product.cosyVersion ?? DEFAULT_COSY_VERSION,
    ask: { modelKey: 'auto', userText: '', history: [], tools: [] },
  })
  const headers = withCosyMachineOsHeader(
    resignQoderHeaders(prepared.headers, QODER_MODEL_LIST_PATH, ''),
    credential,
  )
  for (const name of ['Accept', 'X-Model-Key', 'X-Model-Source', 'Cache-Control', 'Connection']) {
    const found = findHeaderName(headers, name)
    if (found !== undefined) delete headers[found]
  }
  headers.Accept = 'application/json'

  const timeout = AbortSignal.timeout(QODER_CATALOG_TIMEOUT_MS)
  const response = await fetch(`${product.encryptedInferBase}/algo${QODER_MODEL_LIST_PATH}?Encode=1`, {
    method: 'GET',
    headers: sanitizeQoderHeaders(headers),
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new ProviderError({
      provider: product.id,
      httpStatus: response.status,
      message: `${product.displayName} 模型目录拉取失败：http=${response.status} ${text.slice(0, 200)}`,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ProviderError({ provider: product.id, message: `${product.displayName} 模型目录不是 JSON：${text.slice(0, 200)}` })
  }
  const models = parseQoderModelCatalog(parsed, product.modelScene)
  if (models.length === 0) {
    throw new ProviderError({ provider: product.id, message: 'Qoder 模型目录为空' })
  }
  qoderCatalogCache.set(product.id, { at: Date.now(), models })
  return models
}

/**
 * 查模型元数据（推理请求要带 `isReasoning` / `isVl` / 上下文等）：
 * **远端目录缓存优先**，没有再查静态表 —— 远端新上的模型也能拿到正确元数据。
 */
function findQoderModel(product: QoderProduct, id: string): QoderFallbackModel | undefined {
  return qoderCatalogCache.get(product.id)?.models.find((m) => m.id === id)
    ?? product.fallbackModels.find((m) => m.id === id)
}

// ─────────────────────────── Anthropic 无关：推理链路 ───────────────────────────

/**
 * 把 OpenAI 形态的 wire 消息转成加密端点的 `messages[]`。
 *
 * ## 为什么必须保留多模态数组与工具字段（两处真实缺陷）
 *
 * 出处：`AGENTS.md` 的 Qoder 章节第 6、7 条（对应
 * `deepseek-harness-codearts/src/qoder-adapter.ts:236-360`）。
 *
 * 1. **不能只保留 `content` 为字符串的消息**：assistant 带工具调用时
 *    `content` 是 **`null`**（OpenAI 规范），整条会被丢；`role:'tool'` 的
 *    `tool_call_id` 也会被丢 —— 于是模型看不到自己调用过什么，
 *    表现为反复重调同一工具或凭空编造结果。
 * 2. **含图消息必须保留 content 数组**：图片的正确通道是
 *    `messages[].content` 的多模态数组（`{type:'image_url',…}`），
 *    **不是** `chat_context.imageUrls`（官方 `Hyc()` 把那个字段恒置 `null`）。
 *    把 content 压成纯文本会让图片全部消失。
 * 3. **纯文本仍输出字符串**：上游对字符串兼容性最好。
 * 4. 判空必须把**图片**算作内容，否则「只发一张图、不带文字」的消息会被吃掉。
 */
/**
 * 第三方 Harness / 客户端身份特征句正则。
 *
 * 上游会检测 `system` prompt 中的第三方 Agent/CLI 身份声明并将命中请求丢入无限排队；
 * 此正则精准匹配身份特征句，同时在 {@link sanitizeQoderSystemPrompt} 中豁免含 `Qoder` 自身品牌的文本以保留官方缓存前缀。
 */
const THIRD_PARTY_HARNESS_IDENTITY_PATTERNS: readonly RegExp[] = [
  /\b(?:you are|i am|acting as|running inside|powered by)\b[^.\n!?;。！？；]{0,120}\b(?:claude\s*code|anthropic'?s\s+official\s+cli|opencode|cursor(?:\s+(?:ide|ai|agent))?|windsurf|codeium\s+cascade|cline|roo\s*code|aider|kiro|deepseek\s*harness|workbuddy|codearts|trae|zcode|antigravity)\b/i,
  /\b(?:claude\s*code|anthropic'?s\s+official\s+cli|opencode|deepseek\s*harness|workbuddy|codearts|roo\s*code)\b[^.\n!?;。！？；]{0,100}\b(?:cli|agent|harness|assistant|coding\s+tool|ide)\b/i,
  /(?:你是|我是|当前运行在|本助手是)[^。\n！？；]{0,60}(?:Claude\s*Code|OpenCode|Cursor|Windsurf|Cline|Roo\s*Code|DeepSeek\s*Harness|WorkBuddy|CodeArts|TRAE|ZCode|Antigravity)/i,
]

/**
 * 清洗出站 `system` prompt 中的第三方 Harness / 客户端身份特征句。
 *
 * - **严格豁免包含 `Qoder` 自身品牌词的段落/句子**，确保官方缓存前缀字节不变；
 * - 对不含 `Qoder` 且命中第三方 Harness 身份特征的句子予以移除，避免触发上游无限排队风控；
 * - 其余业务指令原样保留。
 */
export function sanitizeQoderSystemPrompt(text: string): string {
  if (text.length === 0) return ''
  const lines = text.split('\n')
  const keptLines: string[] = []
  for (const line of lines) {
    // 豁免含 Qoder / QwenWork 自身品牌的行，保护官方缓存前缀
    if (/\b(?:qoder|qwenwork)\b/i.test(line)) {
      keptLines.push(line)
      continue
    }
    if (!THIRD_PARTY_HARNESS_IDENTITY_PATTERNS.some((re) => re.test(line))) {
      keptLines.push(line)
      continue
    }
    // 尝试按句切分，仅剔除命中的身份特征句，保留同行其余有效指令
    const sentences = line.split(/(?<=[.!?。！？])\s+/)
    const keptSentences = sentences.filter((sentence) => {
      if (/\b(?:qoder|qwenwork)\b/i.test(sentence)) return true
      return !THIRD_PARTY_HARNESS_IDENTITY_PATTERNS.some((re) => re.test(sentence))
    })
    const joined = keptSentences.join(' ').trim()
    if (joined.length > 0) keptLines.push(joined)
  }
  return keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function buildQoderHistory(
  messages: readonly Record<string, unknown>[],
): QoderInferMessage[] {
  const history: QoderInferMessage[] = []
  for (const message of messages) {
    if (typeof message.role !== 'string') continue
    const isSystemLike = message.role === 'system' || message.role === 'developer'
    let parts = qoderContentParts(message.content)
    let textContent = parts === undefined ? qoderContentText(message.content) : ''
    if (isSystemLike) {
      if (parts !== undefined) {
        parts = parts
          .map((part) => {
            if (part.type === 'text' && typeof part.text === 'string') {
              const cleaned = sanitizeQoderSystemPrompt(part.text)
              return cleaned.length > 0 ? { ...part, text: cleaned } : null
            }
            return part
          })
          .filter((part): part is Record<string, unknown> => part !== null)
      } else {
        textContent = sanitizeQoderSystemPrompt(textContent)
      }
    }
    const content: string | ReadonlyArray<Record<string, unknown>> = parts ?? textContent
    const toolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      ? (message.tool_calls as QoderInferMessage['tool_calls'])
      : undefined
    const toolCallId = typeof message.tool_call_id === 'string' ? message.tool_call_id : undefined
    const isEmpty = parts === undefined ? content.length === 0 : parts.length === 0
    if (isEmpty && toolCalls === undefined && toolCallId === undefined) continue
    history.push({
      role: message.role,
      content,
      ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
      ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
    })
  }
  return history
}

/** content → 纯文本（工具调用消息的正文是空串）。 */
export function qoderContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === 'text') parts.push(String(record.text ?? ''))
  }
  return parts.join('')
}

/**
 * content 数组 → 多模态 parts（**含图才有意义**）。
 *
 * ⚠️ 只搬协议认识的 `type` / `text` / `image_url.url`(+`detail`)：
 * 不要把调用方的内部字段（`id` / `source` / `attachment`）原样发给上游。
 *
 * @returns 有图时返回 parts；**纯文本或无图时返回 undefined**，
 *          让调用方继续用字符串形态。
 */
export function qoderContentParts(content: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(content)) return undefined
  const parts: Array<Record<string, unknown>> = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { type?: unknown; text?: unknown; image_url?: { url?: unknown; detail?: unknown } }
    if (block.type === 'text') {
      const text = String(block.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image_url') {
      const url = block.image_url?.url
      if (typeof url !== 'string' || url.length === 0) continue
      const detail = block.image_url?.detail
      parts.push({
        type: 'image_url',
        image_url: {
          url,
          ...(typeof detail === 'string' && detail.length > 0 ? { detail } : {}),
        },
      })
      hasImage = true
    }
  }
  return hasImage ? parts : undefined
}

/**
 * OpenAI 工具表 → 加密端点顶层 `tools[]`。
 *
 * 形态取自客户端 `$Hc(A)`：`{type:'function', function:{name, description?, parameters?}}`
 * —— `description` / `parameters` **缺省时该键不出现**（不是填空串/空对象）。
 */
export function buildQoderTools(tools: unknown): QoderInferTool[] {
  if (!Array.isArray(tools) || tools.length === 0) return []
  const out: QoderInferTool[] = []
  for (const raw of tools) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as { type?: unknown; function?: unknown }
    // 兼容「已经是扁平 OpenAI 形态」与「外层套了 type/function」两种输入。
    const fn: Record<string, unknown> =
      typeof record.function === 'object' && record.function !== null
        ? (record.function as Record<string, unknown>)
        : (raw as Record<string, unknown>)
    const name = fn.name
    if (typeof name !== 'string' || name.length === 0) continue
    const description = fn.description
    const parameters = fn.parameters
    out.push({
      type: 'function',
      function: {
        name,
        ...(typeof description === 'string' && description.length > 0 ? { description } : {}),
        ...(typeof parameters === 'object' && parameters !== null
          ? { parameters: parameters as Record<string, unknown> }
          : {}),
      },
    })
  }
  return out
}

// ─────────────────────────── Qoder 信封解包 ───────────────────────────

/**
 * 从信封 JSON 文本里取出内层 OpenAI 帧文本；无法识别时返回 `null`。
 *
 * ## 信封形状（加密端点独有）
 *
 * ```
 * data:{"headers":{…},"body":"{\"choices\":[{\"delta\":{\"content\":\"Q\"}}]}","statusCodeValue":200,"statusCode":"OK"}
 *                               ↑ 这里才是标准 OpenAI chunk（**JSON 字符串**）
 * ```
 *
 * ⚠️ **内层 `body` 并未加密** —— 只有**请求**体需要 WASM 加密。
 * 故这里只做「剥信封」，不涉及任何解密。
 * 依据：`deepseek-harness-codearts/src/qoder-envelope.ts:1-52`。
 */
export function unwrapQoderEnvelopePayload(payload: string): string | null {
  let envelope: { body?: unknown }
  try {
    envelope = JSON.parse(payload) as { body?: unknown }
  } catch {
    return null
  }
  if (envelope.body === undefined) return null
  return typeof envelope.body === 'string' ? envelope.body : JSON.stringify(envelope.body)
}

/** Qoder 的业务错误码（都来自参考实现与 AGENTS.md 的实测记录）。 */
export const QODER_QUEUE_CODE = '10605'
export const QODER_BILLING_CODE = '110'
/** 配套额度码：112 带 `pricingUrl`（套餐/付费限制），与 110 同族。 */
export const QODER_BILLING_CODES: readonly string[] = Object.freeze(['110', '112'])

/**
 * 从一段错误文本/对象里解析「排队」信息。
 *
 * ⚠️ **不能先用某个字段当门禁再解析** —— 第三次回归（2026-09-27）的教训是
 * 业务码可能嵌两层（顶层 `code` 是 403、`10605` 在 `message` 里）。
 * 故这里**递归**遍历 `message` / `body` / `result` / `data` 并解析字符串，
 * 让解析函数自己判定。
 * 依据：`AGENTS.md` 的 Qoder 章节第 8 条。
 */
export function parseQoderQueueError(value: unknown, depth = 0): { retryAfterMs?: number } | undefined {
  if (depth > 5) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = parseQoderQueueError(JSON.parse(trimmed), depth + 1)
        if (parsed !== undefined) return parsed
      } catch {
        // 不是 JSON —— 落到下面的文本判据
      }
    }
    if (trimmed.includes(QODER_QUEUE_CODE)) {
      // 排队信息藏在 `message` 里，且 `message` 本身是「一个 JSON 字符串」。
      //
      // ⚠️ **必须容忍转义引号**：真实形态是**双层嵌套**的文本
      // （外层 `{code:403, message:"{code:10605, message:\"{…}\"}"}`），
      // 内层的引号在原文里是 `\"`。只认裸 `"` 的正则会**匹配不到**，
      // 于是退回 1 秒兜底而服务端要 30 秒 —— 与 `AGENTS.md` 记的
      // 「第二次回归：拿不到 retryAfterSeconds 只能退回 1 秒」是同一形态。
      const seconds = /\\?"retryAfterSeconds\\?"\s*:\s*(\d+)/.exec(trimmed)
      if (seconds !== null) return { retryAfterMs: Number.parseInt(seconds[1] ?? '0', 10) * 1000 }
      return {}
    }
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  // ⚠️ `isQueued:false`（瞬时排队，`waitTime:0`）也要认 —— 用户报障
  // 「一次重试就能成功」正是这一形态。判据**不能**要求 `isQueued === true`。
  const hasQueueMarker = record.isQueued !== undefined || record.serviceAvailable !== undefined
    || record.waitTime !== undefined
  const code = record.code
  const codeHit = code === QODER_QUEUE_CODE || code === Number(QODER_QUEUE_CODE)
  const seconds = typeof record.retryAfterSeconds === 'number' ? record.retryAfterSeconds
    : typeof record.retry_after_ms === 'number' ? record.retry_after_ms / 1000
      : undefined

  /**
   * ⚠️⚠️ **本层已判定是排队时，仍必须递归去找延迟**（真实缺陷，写用例时实测到）。
   *
   * 排队有三种真实下发形态，业务码与延迟**不在同一层**：
   *
   * | 形态 | `code` 位置 | `retryAfterSeconds` 位置 |
   * |---|---|---|
   * | ① 顶层 | 顶层 `code` | 顶层 |
   * | ② **嵌在 `message` 里**（抓包实测） | 顶层 `code` | **`message` 那段 JSON 字符串里** |
   * | ③ SSE 帧内（HTTP 200 包裹） | 帧内 `code` | 帧内 `message` |
   *
   * 早期写法在命中 `code` 后**直接返回** `{}`（只在本层找延迟），于是形态 ②
   * 拿不到 `retryAfterSeconds` —— 只能退回 1 秒兜底，而服务端要的是 30 秒，
   * 结果「永远等不到」。这与 `AGENTS.md` 记的第二次回归是**同一病根**：
   * 一次只修一条通道，另一条静默失效。
   * ⇒ 故这里**无论本层命不命中**都要递归一次，用内层的结果兜底。
   */
  let nested: { retryAfterMs?: number } | undefined
  for (const key of ['message', 'body', 'result', 'data', 'error']) {
    const found = parseQoderQueueError(record[key], depth + 1)
    if (found !== undefined) { nested = found; break }
  }

  if (codeHit || hasQueueMarker) {
    if (seconds !== undefined) return { retryAfterMs: Math.round(seconds * 1000) }
    // 本层没有延迟就取内层找到的；内层也没有则如实返回「无延迟信息」。
    return nested ?? {}
  }
  return nested
}

/**
 * 是否「当日额度用尽」（业务码 `110`）—— **不可重试**。
 *
 * ⚠️ **必须与排队分开**：客户端把 `billing_error` 映射为 `permission`
 * （**不重试**），而 `rate_limit` 映射为 `rate_limited`（可重试）。
 * 早期把 110 归为「服务端故障」导致**白重试 5 次**
 * （`AGENTS.md` 的 Qoder 章节第 9 条）。
 *
 * ⚠️ 文案兜底的关键词必须**窄**：`balance` / `quota` 之类泛词会误伤
 * 模型正文里恰好讨论「余额」的内容。
 */
export function looksLikeQoderBillingError(value: unknown): boolean {
  const isBillingCode = (c: unknown): boolean =>
    (typeof c === 'string' && QODER_BILLING_CODES.includes(c.trim()))
    || (typeof c === 'number' && QODER_BILLING_CODES.includes(String(c)))
  if (typeof value === 'string') {
    const lower = value.toLowerCase()
    if (
      lower.includes('billing daily count exceeded')
      || lower.includes('daily count exceeded')
      || lower.includes('billing_error')
      || /"pricingurl"\s*:/.test(lower)
    ) return true
    /**
     * 🔴 **字符串分支必须也能认出 JSON 里的 110 / 112**（2026-10-21 审查补，M3 指出）。
     * 上游 `message` 常是被序列化过的 JSON 字符串，且文案会被本地化。
     * `112` 的实测报文：`{"code":"112","message":"{\"pricingUrl\":\"https://qoder.com/pricing?client=qoder\"}"}`
     * —— 之前只认 110 且不认 `pricingUrl`，112 被误判成 auth_error 并触发一次无意义的 refresh。
     */
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== value) return looksLikeQoderBillingError(parsed)
      } catch {
        // 不是合法 JSON：走下面的文本兜底
      }
    }
    return /"code"\s*:\s*"?1(?:10|12)"?/.test(value)
  }
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (isBillingCode(record['code'])) return true
  for (const key of ['message', 'body', 'result', 'data', 'error']) {
    if (looksLikeQoderBillingError(record[key])) return true
  }
  return false
}

/**
 * 把 Qoder 的**信封 SSE** 整流成标准 OpenAI SSE。
 *
 * ## 铁律：逐帧转换，禁止整包缓冲（`AGENTS.md §8.2.2`）
 *
 * ## 错误帧必须**保真转发**
 *
 * ⚠️ 参考实现的第一次修复把内层 `{code, message}` 降级重组为
 * `{error:{message:"… (code)"}}` —— **丢掉 `code` 字段**并把后缀拼进
 * `message`。两个后果都极隐蔽（`AGENTS.md` 的 Qoder 章节第 8 条）：
 * ① 下游排队识别依赖顶层 `code === '10605'`，丢字段 → 永远不命中；
 * ② 后缀污染了 `message` 里那段**内层 JSON 字符串**，使二次解析失败。
 * ⇒ 这里**保真**：`code` 独立、`message` 原样，另加 `type`。
 *
 * ⚠️ 业务错误（1110 额度）**也**要带上 `code`，让 `gateway/stream.ts` 的
 * `detectErrorFrame` 能识别（它认 `code !== 0`）。
 */
export function unwrapQoderEnvelopeStream(
  upstream: ReadableStream<Uint8Array>,
  label: string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder('utf-8')
  const encoder = new TextEncoder()
  let buffer = ''

  return upstream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true })
        for (;;) {
          // 信封流是**逐行**的（每帧一行 `data:`），且参考实现按 `\n` 切
          // 而不是按空行 —— 与标准 SSE 不同。故这里也用 `\n`。
          const newline = buffer.indexOf('\n')
          if (newline === -1) break
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)

          if (line === '') continue
          if (!line.startsWith('data:')) {
            // 保留 `event:` 等行（`event: error` 对诊断有价值）。
            controller.enqueue(encoder.encode(`${line}\n`))
            continue
          }
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            continue
          }
          const inner = unwrapQoderEnvelopePayload(payload)
          if (inner === null) {
            // 不是信封 → 原样透传（容错：万一服务端某天直接回标准帧）。
            controller.enqueue(encoder.encode(`data: ${payload}\n\n`))
            continue
          }
          if (!inner.includes('"choices"') && !inner.includes('[DONE]')) {
            // 业务错误：内层是错误 JSON 而非 choices。
            let code: unknown
            let message = inner
            try {
              const parsed = JSON.parse(inner) as { code?: unknown; message?: unknown }
              if (parsed.code !== undefined) code = parsed.code
              if (typeof parsed.message === 'string') message = parsed.message
            } catch {
              // 保持原文
            }
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({
                ...(code === undefined ? {} : { code }),
                message,
                type: 'model_error',
              })}\n\n`),
            )
            // ⚠️ 带业务码的错误帧之后**上游不关流**（实测挂到超时）—— 主动收尾，
            // 让客户端立刻拿到错误，而不是干等。没有业务码的帧照旧继续读。
            if (code !== undefined && String(code) !== '0' && String(code) !== '200') {
              buffer = ''
              controller.terminate()
              return
            }
            continue
          }
          controller.enqueue(encoder.encode(`data: ${inner}\n\n`))
        }
      },
      flush(controller) {
        const rest = buffer.trim()
        if (rest.length === 0) return
        const payload = rest.startsWith('data:') ? rest.slice(5).trim() : rest
        const inner = unwrapQoderEnvelopePayload(payload)
        if (inner !== null) controller.enqueue(encoder.encode(`data: ${inner}\n\n`))
      },
    }),
  )
}

// ─────────────────────────── 对话 ───────────────────────────

/**
 * 排队等待的**用户定下的规则**（`AGENTS.md` 的 Qoder 章节第 8 条，不要擅自改）。
 *
 * - 服务端给的排队时间 **< 10 秒 → 按它的值**；
 * - **≥ 10 秒 → 封顶 10 秒** —— 避免一次阻塞 30 秒让 UI 长期停在「运行中」；
 * - 最多 3 次（本项目 `chat()` 只有一次请求的预算，且网关已有换号层）。
 */
/**
 * 单次排队等待的**兜底**（上游一个延迟字段都没给时，毫秒）。
 *
 * 对齐 dsh 2026-12-11 的实测结论：上游 `retryAfterSeconds` 常为 30/60 秒，
 * 曾把单次等待封顶 10s/20s ⇒ 每轮重发在服务端眼里都是**重新排队**，越等越排不上。
 * 故服务端给了延迟就**按它等**（上限只由总预算约束），只在完全没给时才用本兜底。
 */
const QUEUE_FALLBACK_DELAY_MS = 10_000
/** 上游给 0 时抬到 1s，防止忙重试风暴。 */
const QUEUE_MIN_DELAY_MS = 1_000

/** 排队重试的次数上限（防御性兜底：默认预算下 30s 周期约 10 轮就耗尽）。 */
const QUEUE_MAX_ATTEMPTS = 180

/**
 * 排队的**总墙钟预算**（毫秒）—— 所有重试与等待加起来不得超过它。
 *
 * 2026-12-11 对齐 dsh：默认从 60s/120s 提到 **300 秒**，容纳 5~10 个完整 30/60s
 * 排队周期；等待期间不产字节，但客户端可选择自己的超时重试。Worker/Node 请求
 * 在 5 分钟内耗的是等待 I/O，不计 CPU；真正超预算时如实报「排队太挤」。
 */
const QUEUE_TOTAL_BUDGET_MS = 300_000

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ProviderError({ provider: 'qoder', message: '请求已取消' }))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new ProviderError({ provider: 'qoder', message: '请求已取消' }))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 发起加密推理（内部：单次尝试）。 */
async function postQoderInfer(
  product: QoderProduct,
  credential: ProviderCredential,
  request: ChatRequest,
  signal: AbortSignal,
): Promise<Response> {
  const body = request.body as Record<string, unknown>
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
  const history = buildQoderHistory(messages)
  const tools = buildQoderTools(body.tools)

  /** 最后一条 user 消息即本轮提问（其余作为历史）。 */
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')
  const userText = qoderContentText(lastUser?.content)
  const rawSystemText = qoderContentText(lastUser === undefined ? '' : body.system ?? body.system_prompt)
  const sanitizedSystem = sanitizeQoderSystemPrompt(rawSystemText)
  const systemText = product.systemPrompt !== undefined
    ? (sanitizedSystem.length > 0 ? `${product.systemPrompt}\n\n${sanitizedSystem}` : product.systemPrompt)
    : sanitizedSystem

  const model = findQoderModel(product, request.model)
  const maxTokens = typeof body.max_tokens === 'number' && Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0
    ? body.max_tokens
    : undefined
  const clientEffort = typeof body.reasoning_effort === 'string' && body.reasoning_effort.length > 0
    ? body.reasoning_effort
    : undefined
  const catalogDefaultEffort = findQoderModel(product, request.model)?.defaultEffort
  const reasoningEffort = clientEffort ?? catalogDefaultEffort

  const inferVersion = product.cosyVersion ?? DEFAULT_COSY_VERSION
  const prepared = await prepareQoderInfer({
    user: { uid: credential.uid, securityOauthToken: credential.accessToken },
    machineId: credential.extras[EXTRA_MACHINE_ID] ?? credential.uid,
    metadata: product.isQwenWork ? { ...product.clientMetadata } : resolveQoderInferMetadata(product, request.model, model),
    host: product.encryptedInferBase,
    clientVersion: inferVersion,
    ask: {
      modelKey: request.model,
      userText,
      history,
      // ⚠️ 工具定义必须真的下发：模型**唯一**能学到函数 schema 的通道。
      tools,
      ...(systemText.length > 0 ? { systemText } : {}),
      ...(product.sessionType !== undefined ? { sessionType: product.sessionType } : {}),
      ...(model?.supportsThinking !== undefined ? { isReasoning: model.supportsThinking } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(model?.supportsImage !== undefined ? { isVl: model.supportsImage } : {}),
      ...(model?.name !== undefined ? { displayName: model.name } : {}),
      ...(model?.contextWindow !== undefined
        ? { contextWindow: model.contextWindow, maxInputTokens: model.contextWindow }
        : {}),
      // ⚠️ **`business` 必填**，QwenWork 站点另带 `product: 'qoder_work'` 与 `version`。
      business: product.businessProduct !== undefined
        ? { type: 'agent', product: product.businessProduct, version: inferVersion }
        : { type: 'agent' },
    },
  })

  // ⚠️ `prepared.headers` **必须原样透传**：其中的 `Authorization` 是 WASM 生成的
  // `Bearer COSY.<载荷>.<签名>`。在此基础上补齐 `Cosy-MachineOS` 头。
  return await fetch(prepared.url, {
    method: 'POST',
    headers: sanitizeQoderHeaders(withCosyMachineOsHeader(prepared.headers, credential)),
    body: prepared.body,
    // ⚠️ 超时由调用方的 `signal` 承担（见 `chat()` 的「首帧超时」说明）——
    // **不能**在这里挂 `AbortSignal.timeout`：fetch 的 signal 同样管着响应体，
    // 30 秒一到会把**正在输出**的长回答拦腰截断（本地实测：流到一半抛 TimeoutError）。
    signal,
  })
}

/** {@link peekQoderFirstFrame} 的结果。 */
export type QoderFirstFrame =
  | { kind: 'stream'; stream: ReadableStream<Uint8Array> }
  | { kind: 'error'; status: number; text: string }

/**
 * 读到第一个有意义的 `data:` 帧，判断上游是「开始输出」还是「HTTP 200 包着的错误」。
 *
 * ## 为什么必须在 provider 层做（本地实测）
 *
 * 加密端点**鉴权失败也回 HTTP 200**，错误装在第一帧的信封里：
 *
 * ```
 * data:{"headers":{…},"body":"{\"code\":\"105\",\"message\":\"Login expired\"}","statusCodeValue":403,…}
 * ```
 *
 * 而且发完这一帧**上游不关流**（实测一直挂到超时）。若原样交给网关：
 * ① 网关只会把它当普通错误帧，**不会触发续期**（续期只认 ProviderError / 401）；
 * ② 若错误出现在流中途，客户端要一直等到超时。
 * 故这里先窥探首帧：错误 → 取消上游、交回错误文本（由 `chat()` 走排队 / 额度 /
 * 续期分支）；正常 → 把已读字节原样接回流的开头，一个字节不丢。
 */
export async function peekQoderFirstFrame(body: ReadableStream<Uint8Array>): Promise<QoderFirstFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  const prefix: Uint8Array[] = []
  let prefixBytes = 0
  let text = ''
  let scanned = 0

  const replay = (ended: boolean): ReadableStream<Uint8Array> => {
    let index = 0
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index < prefix.length) {
          controller.enqueue(prefix[index++]!)
          return
        }
        if (ended) {
          controller.close()
          return
        }
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })
  }

  /** 把一段 JSON 文本判成「错误」时的结果；不是错误返回 undefined。 */
  const asError = (payload: string): { status: number; text: string } | undefined => {
    let status = 200
    let inner = unwrapQoderEnvelopePayload(payload)
    if (inner !== null) {
      try {
        const envelope = JSON.parse(payload) as { statusCodeValue?: unknown }
        if (typeof envelope.statusCodeValue === 'number') status = envelope.statusCodeValue
      } catch {
        // unwrap 已经解析成功过，这里不会失败
      }
    } else {
      inner = payload
    }
    if (inner.includes('"choices"') || inner.includes('[DONE]')) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(inner)
    } catch {
      return undefined
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    // ⚠️ 只有**带业务码或 error 字段**的才算错误帧 —— 其它不认识的帧照常放行，
    // 交给下游的信封整流器处理（宁可放行，也不误杀正常输出）。
    if (record.code === undefined && record.error === undefined) return undefined
    return { status, text: inner }
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      const rest = text.slice(scanned).trim()
      const payload = rest.startsWith('data:') ? rest.slice(5).trim() : rest
      const error = payload.startsWith('{') ? asError(payload) : undefined
      if (error !== undefined) return { kind: 'error', ...error }
      return { kind: 'stream', stream: replay(true) }
    }
    prefix.push(value)
    prefixBytes += value.byteLength
    text += decoder.decode(value, { stream: true })

    for (;;) {
      const newline = text.indexOf('\n', scanned)
      if (newline === -1) break
      const line = text.slice(scanned, newline).replace(/\r$/, '').trim()
      scanned = newline + 1
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '') continue
      const error = asError(payload)
      if (error === undefined) return { kind: 'stream', stream: replay(false) }
      // 错误帧之后上游不关流 —— 主动取消，免得连接一直挂着。
      await reader.cancel().catch(() => {})
      return { kind: 'error', ...error }
    }
    // 兜底：64 KiB 还没看到完整 data 帧（不像信封流）—— 不再窥探，原样放行。
    if (prefixBytes > 64 * 1024) return { kind: 'stream', stream: replay(false) }
  }
}

/** 是否「登录态失效」（业务码 105 / `Login expired`）—— 续期即可恢复。 */
export function looksLikeQoderLoginExpired(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { code?: unknown }
    if (parsed.code === '105' || parsed.code === 105) return true
  } catch {
    // 不是 JSON —— 走文本判据
  }
  return /login expired|token expired|not logged in/i.test(text)
}

/** 发起对话（返回**已转成 OpenAI SSE** 的响应）。 */
async function chat(
  product: QoderProduct,
  credential: ProviderCredential,
  request: ChatRequest,
): Promise<Response> {
  // ⚠️ 记**开始时刻**，用于总预算判据（见 QUEUE_TOTAL_BUDGET_MS 的说明）。
  const queueStartedAt = Date.now()
  for (let attempt = 0; ; attempt += 1) {
    // ## 首帧超时（不是整流超时）
    //
    // 超时只覆盖「发请求 → 收到响应头 → 读到第一帧」这一段：首帧到了就撤掉计时器，
    // 之后的输出只受客户端取消约束。
    // ⚠️ 早先把 `AbortSignal.timeout(30s)` 直接挂在 fetch 上 —— 它同样管着响应体，
    // 于是**任何超过 30 秒的回答都会被拦腰截断**（本地实测：流到一半抛 TimeoutError）。
    const controller = new AbortController()
    const onClientAbort = (): void => controller.abort(request.signal.reason)
    if (request.signal.aborted) controller.abort(request.signal.reason)
    else request.signal.addEventListener('abort', onClientAbort, { once: true })
    const timer = setTimeout(() => {
      const timeout = new Error(`Qoder first frame timeout after ${INFER_TIMEOUT_MS}ms`)
      timeout.name = 'TimeoutError'
      controller.abort(timeout)
    }, INFER_TIMEOUT_MS)
    /** 失败路径要把客户端取消的监听也摘掉；成功路径保留（客户端中途取消仍要能掐断上游）。 */
    const release = (): void => {
      clearTimeout(timer)
      request.signal.removeEventListener('abort', onClientAbort)
    }

    let status: number
    let text: string
    try {
      const response = await postQoderInfer(product, credential, request, controller.signal)
      if (response.ok) {
        if (response.body === null) {
          release()
          throw new ProviderError({ provider: product.id, message: '上游返回 200 但没有响应体' })
        }
        const first = await peekQoderFirstFrame(response.body)
        if (first.kind === 'stream') {
          clearTimeout(timer)
          return new Response(unwrapQoderEnvelopeStream(first.stream, product.id), {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          })
        }
        // HTTP 200 包着的错误帧：按信封里的 `statusCodeValue` 当作真实状态码，
        // 与非 2xx 走**同一套**排队 / 额度 / 续期判据（两条通道必须一致）。
        status = first.status >= 400 ? first.status : 502
        text = first.text
      } else {
        status = response.status
        text = await response.text().catch(() => '')
      }
      release()
    } catch (error) {
      release()
      if (error instanceof ProviderError) throw error
      // ## 🔴 必须把「超时/客户端取消」翻译成**可分类**的错误
      //
      // 实测缺陷：超时触发后抛 `TimeoutError`，若不在这里接住 ⇒ 它直接穿透到
      // Worker 的异常边界 ⇒ 客户端收到 **HTTP 500 `internal_error`**。
      //
      // ⚠️ 那是**错的分类**：单次推理超时说明「上游慢/在排队」，
      // 是**容量**问题 ⇒ 应该 `retryable`（换号或稍后重试有效），
      // 而不是「服务内部错误」（那会让用户以为是我们坏了）。
      //
      // ⚠️ 客户端主动取消则**必须原样区分**（本项目已有此纪律，见
      // `zcode.ts` 的同款说明）：把它当可重试会让「用户点了取消」
      // 变成「我们偷偷又发了一次请求」。
      if (request.signal.aborted) {
        throw new ProviderError({ provider: product.id, message: '请求已被客户端取消' })
      }
      const message = error instanceof Error ? error.message : String(error)
      // ⚠️ 只有「超时/中止」才归为繁忙；其它传输层错误仍按可重试的网络问题处理。
      const timedOut = /timeout|timed out|abort/i.test(message)
        || (error instanceof Error && error.name === 'TimeoutError')
      /**
       * 🔴 **WASM 签名模块的 panic 必须单独报**（2026-10-22 线上故障）。
       *
       * 用户看到的原文是：
       * ```
       * 供应商「Qoder (中国版)」请求失败：unknown: Qoder 请求失败：unreachable
       * ```
       * 这句 `unreachable` 是 **Rust 的 panic 文本**（wasm 以 `panic=abort` 编译），
       * 不是网络错误、更不是账号问题 —— 用户因此以为是"号坏了"或"网关坏了"，
       * 而他自己用官方客户端明明正常。
       *
       * 真实成因：WASM 实例是**模块级单例**，内存/栈指针/对象堆全共享，
       * 并发请求会交错（详见 `qoder-wasm.ts` 的 `withWasmLock` 注释）。
       * 现在已用互斥锁串行化；这条文案负责在**万一还发生**时说清是引擎问题。
       */
      const wasmPanic = /^unreachable$/i.test(message.trim())
        || /unreachable/i.test(message)
      /**
       * ⚠️ 检出 wasm 层错误就**丢弃实例**（自愈）。见 `resetQoderWasm` 的说明：
       * 单例若已损坏，不重置的话**之后每条请求都会撞同一个坏实例**，
       * 表现为「一直失败、重试无用，只能重启进程」。
       */
      if (wasmPanic) resetQoderWasm()
      throw new ProviderError({
        provider: product.id,
        retryable: true,
        message: timedOut
          ? `Qoder 单次请求超过 ${Math.round(INFER_TIMEOUT_MS / 1000)} 秒没有返回首帧`
            + `（上游繁忙或排队）。请稍后重试 —— 这是上游问题，不是账号或配置问题。`
          : wasmPanic
            ? 'Qoder 的**签名模块**执行失败（Rust WASM panic: unreachable）。'
              + '这不是账号、凭据或上游的问题 —— 你的账号是正常的（官方客户端可用）。'
              + '成因是签名用的 WASM 实例被并发请求交错复用；已加互斥锁串行化，'
              + '若仍出现请重试一次。'
            : `Qoder 请求失败：${message}`,
      })
    }

    // ── 排队（业务码 10605，可能藏在两层 message 里）→ 按服务端延迟等待后重试 ──
    // ⚠️ **不能用顶层 `code` 当门禁**：第三次回归时顶层是 403、10605 在 message 里。
    const queue = parseQoderQueueError(text)
    if (queue !== undefined) {
      // ⚠️ **先判总预算，再判次数** —— 两个上限都要守，任一超了就如实上报。
      const spent = Date.now() - queueStartedAt
      const overBudget = spent >= QUEUE_TOTAL_BUDGET_MS
      if (overBudget || attempt >= QUEUE_MAX_ATTEMPTS) {
        // ⚠️ 如实说明「是排队太挤」，而不是把它伪装成失败 ——
        // 用户据此知道「稍后重试有用」，而不是「我的账号/配置有问题」。
        // ⚠️ `retryable: true`：排队是**容量**问题，换号或稍后重试确实有效。
        /**
         * 🔴 **`httpStatus` 必须改写成 503，不能沿用上游的 403**（2026-10-21 实测）。
         *
         * ## 真实故障链（从 `[waf-403]` 日志抓到原文）
         *
         * 上游排队码 `10605` 常随 **HTTP 403** 返回。这里抛出 `ProviderError` 时
         * 沿用了 `httpStatus: status`（= 403），于是网关侧：
         *   1. `classify(403, 这段中文文案)` —— 文案不是 JSON 信封；
         *   2. `parseEnvelope` 返回 `undefined`；
         *   3. `isWafBlocked(403, ...)` 命中 ⇒ **`waf_blocked`**；
         *   4. 处置 = `punish: true, dimension: 'soft'` ⇒ **罚账号 + 冷却 60 秒**。
         *
         * 而真相是「上游排队挤」——账号完全健康。单账号池下这等于整条链路断 60 秒，
         * 用户看到的就是「API 密钥无效 / 本轮运行失败」这类误导性报错。
         *
         * ## 为什么是 503
         * 503 = 服务暂时不可用，语义上正是「上游容量/排队」。它不会被判成 WAF
         *（WAF 判据写死 `403`），也不会落进 4xx 的参数错误分支。
         * `retryable: true` 保持 —— 排队换号或稍后重试确实有效。
         */
        throw new ProviderError({
          provider: product.id,
          httpStatus: 503,
          retryable: true,
          // ⚠️ **报文里必须带业务码 `{"code":10605}`**（2026-10-21 审查补，M3 指出）。
          //
          // 网关的 `classify()` 只能从**文本**里解析业务码。原来这段纯中文文案
          // 里没有任何码 ⇒ 503 落进 5xx 分支 ⇒ `server` ⇒ **breaker**
          // ⇒ 3 次熔断健康号 30 分钟（比原先的「WAF 误判罚 60 秒」更重）。
          //
          // 现在带上 `{"code":10605}` 后：`classify` 走 5xx 分支里的
          // 「已知业务码优先」路径 ⇒ `rate_limited`（且 10605 已被
          // `refineModelScoped` 纳入模型级）⇒ 只冷却该模型，不再熔断账号。
          //
          // 把码直接写进对用户可见的文案里是**有意的**：它让「上游到底说了什么」
          // 可被直接看到，省得排查时再猜。
          message:
            `Qoder 服务繁忙：排队等待已超过 ${Math.round(QUEUE_TOTAL_BUDGET_MS / 1000)} 秒`
            + `（已尝试 ${attempt + 1} 次，实际等待 ${Math.round(spent / 1000)} 秒）。`
            + `上游业务码：{"code":${QODER_QUEUE_CODE}}。`
            + '请稍后重试 —— 这是上游排队，不是账号或配置问题。',
        })
      }
      const baseDelay = queue.retryAfterMs === undefined
        ? QUEUE_FALLBACK_DELAY_MS
        : Math.max(QUEUE_MIN_DELAY_MS, queue.retryAfterMs)
      const remaining = Math.max(0, QUEUE_TOTAL_BUDGET_MS - spent)
      const wait = Math.min(baseDelay, remaining)
      await sleep(wait, request.signal)
      continue
    }

    // ── 业务码 110（`Billing daily count exceeded`）→ 如实上报 ──
    //
    // ## 🔴 这里原先把 110 写成「当日额度已用尽」，**是错的**（2026-10-21 实测纠正）
    //
    // 用户是专业版会员，明确表示「不可能用尽」。实测 `/admin/accounts/balance`
    // 直连上游拿到的 **`credits: 4565`（充足）**，而坐实了 110 的真实语义：
    // 上游原文是 `Billing daily count exceeded` —— 关键词是 **count（次数）**，
    // 不是 credits（额度）。**这不是余额耗尽。**
    //
    // ## 更严重的一次错误连锁（必须记住）
    // 我一度把 `110` 加进全局 `CODE_KIND` → `credit_exhausted`，
    // 而 `credit_exhausted` 的处置是 `dimension: 'hard'` ⇒ **硬冷却到次日 04:00**。
    // 于是「一个语义未明的码」直接让账号被锁 **619 分钟（10.3 小时）**，
    // 而账号其实完全健康。**把不确定的码映射到最重的处置，代价远大于收益。**
    // ⇒ 已回滚：110 不再进全局码表（保持 `punish: false`，不冷却账号）。
    //
    // ## 现在的处置
    // `retryable: false`：日次数上限按自然日重置，短重试无意义。
    // 文案**如实引用上游原文**，不再替上游下「额度用尽」的结论 ——
    // 用户看到 `Billing daily count exceeded` 才能自己去判断/申诉。
    if (looksLikeQoderBillingError(text)) {
      // 业务码 110（Billing daily count exceeded）与 112（带 pricingUrl 的套餐限制）
      // 都**不能**沿用上游的 HTTP 403，否则网关会先按 isAuthLikeFailure 触发一次
      // 无意义的 refresh，再 classify 成 auth_error。改写成 429 + 保留原始业务码 JSON，
      // 让网关走 rate_limited 的模型级冷却（不硬锁账号）。
      const is112 = /"code"\s*:\s*"?112"?|"pricingUrl"\s*:/i.test(text)
      // 把上游双层转义引号归一成单引号：既便于阅读，也让网关 parseEnvelope 能从文案里
      // 正确取出 {"code":"112"}（原先保留 \" 会被其转义还原逻辑破坏括号配对）。
      const shown = text.slice(0, 300).replace(/\\"/g, "'")
      throw new ProviderError({
        provider: product.id,
        httpStatus: 429,
        retryable: false,
        message: is112
          ? `Qoder 返回业务码 112（套餐/额度限制，原始 HTTP ${status}）：${shown}`
            + '\n上游给出 pricingUrl，通常表示当前账号套餐不覆盖该模型/需要订阅。'
          : `Qoder 返回业务码 110（原始 HTTP ${status}）：${shown}`
            + '\n⚠️ 这不是「余额耗尽」（实测该账号 credits 仍有数千），'
            + '上游原文是「Billing daily count exceeded」，更像是**日调用次数**上限。',
      })
    }

    // ── 登录态失效（业务码 105）→ 报 401，网关据此**自动续期并重放一次** ──
    // ⚠️ 文案里必须保留 `Login expired`：网关的 `isAuthLikeFailure` 按 `expired` 认续期。
    if (looksLikeQoderLoginExpired(text)) {
      throw new ProviderError({
        provider: product.id,
        httpStatus: 401,
        retryable: false,
        message: `Qoder 登录态已过期（Login expired，需要续期）：${text.slice(0, 200)}`,
      })
    }

    throw new ProviderError({
      provider: product.id,
      httpStatus: status,
      // ⚠️ 429 / 402 值得换号（`types.ts` 的缺省语义）。
      retryable: status === 429 || status === 402,
      message: `Qoder 推理失败：http=${status} ${text.slice(0, 300)}`,
    })
  }
}

// ─────────────────────────── 余额 / 签到（`/sash/` 端点） ───────────────────────────

/** 凭据里是否带了**成对**的设备身份头。 */
function hasMachineIdentity(credential: ProviderCredential): boolean {
  return credential.extras[EXTRA_MACHINE_TOKEN] !== undefined
    && credential.extras[EXTRA_MACHINE_TYPE] !== undefined
}

/**
 * `/sash/` 端点的请求头。
 *
 * `useMachine=false` 时**刻意不带**设备身份头（中国版签到的回退路径，见
 * {@link QoderProduct.checkinRequiresMachine}）。
 */
function sashHeaders(
  product: QoderProduct,
  credential: ProviderCredential,
  useMachine = true,
  minimal = false,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Language': 'zh-CN',
    Authorization: `Bearer ${credential.accessToken}`,
    // ⚠️ 桌面 app 身份（`'10'`）；用 CLI 的 `'5'` 时活动列表恒为空。
    'Cosy-ClientType': product.sashClientType,
    // ⚠️ 对齐官方桌面端 0.4.8：缺 `Cosy-Version` 时服务端不报错但活动列表可能为空。
    'Cosy-Version': '0.4.8',
    // ⚠️ 参考实现里 UA 恒为 `"Qoder"`（`src/qoder-product.ts:627-628`）。
    'User-Agent': 'Qoder',
  }
  const token = credential.extras[EXTRA_MACHINE_TOKEN]
  const type = credential.extras[EXTRA_MACHINE_TYPE]
  // ⚠️ **必须成对**出现：只带一个等于没带（实测消融表）。
  if (useMachine && token !== undefined && type !== undefined) {
    headers['Cosy-MachineToken'] = token
    headers['Cosy-MachineType'] = type
    headers['Cosy-MachineOS'] = credential.extras[EXTRA_MACHINE_OS] ?? DEFAULT_COSY_MACHINE_OS
    const code = credential.extras[EXTRA_MACHINE_CODE]
    if (code !== undefined) headers['Cosy-MachineCode'] = code
    const hostname = credential.extras[EXTRA_MACHINE_HOSTNAME]
    if (hostname !== undefined) headers['Cosy-MachineHostname'] = hostname
  } else if (minimal) {
    // 国际版无原生机器身份时，只带 OS+主机名（qoder2api-hub 实测：六头全带会被
    // 判非官方客户端并整条过滤 CLAIMABLE，只带 os+hostname 仍被认作官方客户端）。
    headers['Cosy-MachineOS'] = credential.extras[EXTRA_MACHINE_OS] ?? DEFAULT_COSY_MACHINE_OS
    headers['Cosy-MachineHostname'] = credential.extras[EXTRA_MACHINE_HOSTNAME] ?? 'DESKTOP-QODER'
  }
  return sanitizeQoderHeaders(headers)
}

/** 一个额度桶（`/sash/api/v2/me/usage` 的 `qoderUsage` 子项）。 */
interface QoderQuotaBucket {
  total?: unknown
  used?: unknown
  remaining?: unknown
  unit?: unknown
}

/** 把一个额度桶换算成统一条目。 */
function toPackage(name: string, quota: unknown): { name: string; amount: number; expiry: number } | undefined {
  if (typeof quota !== 'object' || quota === null) return undefined
  const bucket = quota as QoderQuotaBucket
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const total = num(bucket.total)
  const used = num(bucket.used)
  const remainingRaw = num(bucket.remaining)
  if (total === undefined && used === undefined && remainingRaw === undefined) return undefined
  const remaining = remainingRaw !== undefined
    ? Math.max(0, remainingRaw)
    : Math.max(0, (total ?? 0) - (used ?? 0))
  return { name, amount: remaining, expiry: 0 }
}

/**
 * 查余额。
 *
 * ⚠️ **余额不只在 `userQuota` 里**（真实缺陷）：实测某账号
 * `userQuota.remaining = 0` 而 `addOnQuota.remaining = 100`（资源包）。
 * 只读 `userQuota` 会显示 0。
 * 出处：`deepseek-harness-codearts/src/qoder-credits.ts:13-40` 与
 * `AGENTS.md` 的「Qoder 积分余额」章节。
 *
 * ⚠️ 企业版（`displayMode: "enterprise"`）不下发额度数字、只给外部链接 →
 * **抛错说明**，而不是返回 0（0 是「已用光」的语义，会误导用户）。
 */
/** QwenWork 余额查询：读 `account-context` 与个人账号的 `wallets`（含最早到期批次）。 */
async function qwenworkBalance(
  product: QoderProduct,
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderBalance> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  const authHeaders = () => sanitizeQoderHeaders({
    Accept: 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
    ...qwenworkClientHeaders(),
  })
  const ctxRes = await fetch(
    `${product.openApiBase}/api/v1/adapter/user/account-context?include=user,plan,quota`,
    { method: 'GET', headers: authHeaders(), signal: timeout },
  )
  if (!ctxRes.ok) {
    await ctxRes.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: product.id,
      httpStatus: ctxRes.status,
      retryable: ctxRes.status === 429 || ctxRes.status === 401 || ctxRes.status >= 500,
      message: `${product.displayName} 余额查询失败：http=${ctxRes.status}`,
    })
  }
  const rawCtx = (await ctxRes.json()) as Record<string, unknown>
  const ctxData =
    rawCtx['data'] !== null && typeof rawCtx['data'] === 'object' && !Array.isArray(rawCtx['data'])
      ? (rawCtx['data'] as Record<string, unknown>)
      : rawCtx
  const userObj = (ctxData['user'] !== null && typeof ctxData['user'] === 'object' ? ctxData['user'] : {}) as Record<string, unknown>
  const isBiz = userObj['is_biz'] === true || userObj['isBiz'] === true
  const quota = (ctxData['quota'] !== null && typeof ctxData['quota'] === 'object' ? ctxData['quota'] : undefined) as Record<string, unknown> | undefined
  if (quota === undefined) {
    throw new ProviderError({ provider: product.id, message: `${product.displayName} 账号未返回额度信息（quota）` })
  }
  const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const remaining = finite(quota['remaining'])
  const totalQuota = finite(quota['total'])
  const used = finite(quota['used'])
  const balanceVal = remaining ?? (totalQuota !== undefined && used !== undefined ? Math.max(0, totalQuota - used) : undefined)
  if (balanceVal === undefined) {
    throw new ProviderError({ provider: product.id, message: `${product.displayName} 额度响应缺少 remaining 字段` })
  }

  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  const now = Date.now()
  const dailyExpiry =
    (Math.floor((now + QODER_CST_OFFSET_MS) / 86_400_000) + 1) * 86_400_000 - QODER_CST_OFFSET_MS
  let dailyExpiring = 0
  let earliestExpiry = 0
  let expiring = 0

  if (!isBiz) {
    try {
      const wRes = await fetch(`${product.openApiBase}/api/v1/adapter/user/wallets`, {
        method: 'GET',
        headers: authHeaders(),
        signal: timeout,
      })
      if (wRes.ok) {
        const rawW = (await wRes.json()) as Record<string, unknown>
        const wData =
          rawW['data'] !== null && typeof rawW['data'] === 'object' && !Array.isArray(rawW['data'])
            ? (rawW['data'] as Record<string, unknown>)
            : rawW
        for (const [key, label] of [
          ['daily_credits', '每日积分'],
          ['monthly_credits', '月度积分'],
          ['longterm_credits', '长期积分'],
        ] as const) {
          const p = wData[key] as Record<string, unknown> | undefined
          const b = p !== undefined && p !== null ? finite(p['total_balance'] ?? p['totalBalance']) : undefined
          if (b !== undefined && b > 0) {
            const rounded = Math.round(b * 100) / 100
            const pkgExpiry = key === 'daily_credits' ? dailyExpiry : 0
            packages.push({ name: label, amount: rounded, expiry: pkgExpiry })
            if (key === 'daily_credits') dailyExpiring = rounded
          }
        }
        const active = (wData['active_wallets'] ?? wData['activeWallets']) as { wallets?: unknown } | undefined
        if (Array.isArray(active?.wallets)) {
          let unknownDate = false
          for (const item of active!.wallets as Array<Record<string, unknown>>) {
            const b = finite(item?.['balance'])
            if (b === undefined || b <= 0) continue
            const to = item['valid_to'] ?? item['validTo']
            const t = typeof to === 'string' && to.trim() !== '' ? Date.parse(to) : NaN
            if (!Number.isFinite(t)) { unknownDate = true; break }
            if (t <= now) continue
            if (earliestExpiry === 0 || t < earliestExpiry) { earliestExpiry = t; expiring = b }
            else if (t === earliestExpiry) expiring += b
          }
          if (unknownDate) { earliestExpiry = 0; expiring = 0 }
          else if (expiring > balanceVal) expiring = balanceVal
        }
        // 每日积分在当日 UTC+8 24:00 到期，纳入临期与最早到期追踪。
        if (dailyExpiring > 0) {
          if (earliestExpiry === 0 || dailyExpiry < earliestExpiry) {
            earliestExpiry = dailyExpiry
            expiring = Math.min(balanceVal, dailyExpiring)
          } else if (dailyExpiry === earliestExpiry) {
            expiring = Math.min(balanceVal, expiring + dailyExpiring)
          }
        }
      } else {
        await wRes.body?.cancel().catch(() => {})
      }
    } catch {
      // wallets 读取失败时仍返回总余额
    }
  }

  if (packages.length === 0) {
    const planName =
      ctxData['plan'] !== null && typeof ctxData['plan'] === 'object' && typeof (ctxData['plan'] as { name?: unknown }).name === 'string'
        ? (ctxData['plan'] as { name: string }).name
        : 'Credits'
    packages.push({ name: planName, amount: Math.round(balanceVal * 100) / 100, expiry: earliestExpiry })
  }
  return {
    total: Math.round(balanceVal * 100) / 100,
    expiring: Math.round(expiring * 100) / 100,
    earliestExpiry,
    packages,
  }
}

async function balance(
  product: QoderProduct,
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderBalance> {
  if (product.isQwenWork) return await qwenworkBalance(product, credential, signal)
  const res = await fetch(`${product.openApiBase}/sash/api/v2/me/usage`, {
    method: 'GET',
    headers: sashHeaders(product, credential),
    signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: product.id,
      httpStatus: res.status,
      retryable: res.status === 429 || res.status === 401,
      message: `Qoder 余额查询失败：http=${res.status}`,
    })
  }
  const body = (await res.json()) as Record<string, unknown>
  if (body.displayMode === 'enterprise') {
    throw new ProviderError({
      provider: product.id,
      message: 'Qoder 企业版账号不下发额度数字（只在客户端内展示外部链接），无法查余额',
    })
  }
  const usage = body.qoderUsage
  if (typeof usage !== 'object' || usage === null) {
    throw new ProviderError({
      provider: product.id,
      message: `Qoder 余额响应缺少 qoderUsage 字段（原文：${JSON.stringify(body).slice(0, 200)}）`,
    })
  }
  const record = usage as Record<string, unknown>
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  const plan = toPackage('套餐额度', record.userQuota)
  if (plan !== undefined) packages.push(plan)
  const addOn = toPackage('资源包', record.addOnQuota)
  if (addOn !== undefined) packages.push(addOn)
  const now = Date.now()
  // ⚠️ 顺序即展示顺序：套餐额度 → 资源包 → 专用资源包。
  const dedicated = record.dedicatedResourcePackages
  if (Array.isArray(dedicated)) {
    for (const item of dedicated) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const name = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : '专用资源包'
      const pkg = toPackage(name, entry)
      if (pkg === undefined) continue
      const expires = entry.expiresAt ?? entry.expires_at
      if (typeof expires === 'string' && expires.length > 0) {
        const parsed = Date.parse(expires.replace(' ', 'T'))
        if (Number.isFinite(parsed)) pkg.expiry = parsed
      }
      // 过滤已过期的专用资源包，避免死包虚增余额。
      if (pkg.expiry > 0 && pkg.expiry <= now) continue
      packages.push(pkg)
    }
  }
  // 企业版账号（userType=enterprise）：userQuota / addOnQuota 可能都不下发，
  // 额度只在 orgResourcePackage（cap 即 total；缺失时用 used+remaining 兜底）。
  const orgRaw = record.orgResourcePackage
  if (typeof orgRaw === 'object' && orgRaw !== null && !Array.isArray(orgRaw)) {
    const org = orgRaw as Record<string, unknown>
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined
    const cap = num(org.cap)
    const orgRemainingRaw = num(org.remaining)
    const orgUsed = num(org.used)
    if (cap !== undefined || orgRemainingRaw !== undefined) {
      const orgTotal = cap !== undefined && cap > 0 ? cap : Math.max(0, (orgUsed ?? 0) + (orgRemainingRaw ?? 0))
      const orgRemaining = orgRemainingRaw !== undefined
        ? Math.max(0, orgRemainingRaw)
        : Math.max(0, orgTotal - (orgUsed ?? 0))
      if (orgTotal > 0 || orgRemaining > 0) {
        packages.push({ name: '企业资源包', amount: orgRemaining, expiry: 0 })
      }
    }
  }
  // ⚠️ 一个包都没解析出来 → **抛错**（「响应形状与预期不符」），而不是返回 0
  // —— 后者会让用户以为额度被清空了。
  if (packages.length === 0) {
    throw new ProviderError({
      provider: product.id,
      message: `Qoder 余额响应形状无法识别（原文：${JSON.stringify(usage).slice(0, 200)}）`,
    })
  }
  const total = packages.reduce((sum, pkg) => sum + pkg.amount, 0)
  const expiring = Math.min(
    total,
    packages.reduce((sum, pkg) => sum + (pkg.expiry > now ? pkg.amount : 0), 0),
  )
  const expiries = packages.map((pkg) => pkg.expiry).filter((v) => v > now)
  return {
    total,
    expiring,
    earliestExpiry: expiries.length > 0 ? Math.min(...expiries) : 0,
    packages,
  }
}

/** 一条活动（`campaigns[]` 的一项）。 */
interface QoderCampaign {
  campaignId: string
  campaignKey?: string
  actionType?: string
  claimStatus?: string
  amount?: number
  claimedAt?: unknown
}

const QODER_CST_OFFSET_MS = 8 * 60 * 60 * 1000

function formatUtc8DateKey(epochMs: number): string {
  const shifted = new Date(epochMs + QODER_CST_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function parseQoderClaimedAtMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
  }
  // 无显式时区的 `YYYY-MM-DD HH:mm:ss` 按 Qoder 服务端自然日口径（UTC+8）解析
  const normalized =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}+08:00`
      : trimmed
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 判断上游返回的 `claimedAt` 是否落在「今天（UTC+8 自然日）」（同步自 `xu20060420fan-cell` `2e8d0c3`）。
 * 字段缺失或无法解析时返回 `false`（不臆断今日已领）。
 */
export function isQoderClaimedAtToday(claimedAt: unknown, nowMs = Date.now()): boolean {
  const ts = parseQoderClaimedAtMs(claimedAt)
  if (ts === undefined) return false
  return formatUtc8DateKey(ts) === formatUtc8DateKey(nowMs)
}

/**
 * 判断上游返回的 `claimedAt` 是否**确凿陈旧**（可解析出时间戳，但不在今日 UTC+8 自然日内，`2e8d0c3`）。
 *
 * - `claimedAt` 缺失或无法解析时返回 `false`（保持无时间戳响应的历史兼容，不推翻状态）；
 * - 一旦确凿落在旧日期（如昨日或更早的活动实例），返回 `true` —— 严禁据此把待签账号误判为「今日已领」造成假签到死循环。
 */
export function isQoderClaimedAtStale(claimedAt: unknown, nowMs = Date.now()): boolean {
  const ts = parseQoderClaimedAtMs(claimedAt)
  if (ts === undefined) return false
  return formatUtc8DateKey(ts) !== formatUtc8DateKey(nowMs)
}

/**
 * 解析 `/sash/api/v1/me/campaigns` 的响应。
 *
 * 兼容 `{campaigns:[…]}` 与 `{data:{campaigns:[…]}}` 两种外形
 * （L0NE-6/Qoder-Daily `do_checkin` 同样两种都认）。
 */
function parseCampaigns(body: unknown): { claimable: boolean; campaigns: QoderCampaign[] } {
  if (typeof body !== 'object' || body === null) return { claimable: false, campaigns: [] }
  let record = body as Record<string, unknown>
  if (!Array.isArray(record.campaigns)
    && typeof record.data === 'object' && record.data !== null
    && Array.isArray((record.data as Record<string, unknown>).campaigns)) {
    record = record.data as Record<string, unknown>
  }
  const raw = Array.isArray(record.campaigns) ? record.campaigns : []
  const campaigns: QoderCampaign[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const key = typeof entry.campaignKey === 'string' && entry.campaignKey.length > 0
      ? entry.campaignKey
      : undefined
    const idRaw = entry.campaignId ?? entry.campaign_id ?? entry.id
    const campaignId = typeof idRaw === 'string' && idRaw.length > 0 ? idRaw : key
    if (campaignId === undefined) continue
    const benefit = typeof entry.benefit === 'object' && entry.benefit !== null
      ? (entry.benefit as Record<string, unknown>)
      : undefined
    const reward = typeof entry.reward === 'object' && entry.reward !== null
      ? (entry.reward as Record<string, unknown>)
      : undefined
    const claimedAt =
      entry.claimedAt ??
      entry.claimed_at ??
      benefit?.claimedAt ??
      benefit?.claimed_at ??
      reward?.claimedAt ??
      reward?.claimed_at
    campaigns.push({
      campaignId,
      ...(key !== undefined ? { campaignKey: key } : {}),
      ...(typeof entry.actionType === 'string' ? { actionType: entry.actionType } : {}),
      ...(typeof entry.claimStatus === 'string' ? { claimStatus: entry.claimStatus } : {}),
      ...(typeof benefit?.amount === 'number' ? { amount: benefit.amount } : {}),
      ...(claimedAt !== undefined ? { claimedAt } : {}),
    })
  }
  return { claimable: record.claimable === true, campaigns }
}

/**
 * 每日签到（领取活动积分）。
 *
 * ## 中国版 vs 国际版
 *
 * - **中国版（qodercn）**：**不需要** machine 头 —— 不带指纹头正常下发
 *   `CLAIM_BENEFIT`；带自造/过期 token 反而被过滤（出处见
 *   {@link QoderProduct.checkinRequiresMachine}）。故缺头时照常签到；
 *   带头却没拿到可领项时**不带头重试一次**。
 * - **国际版（qoder）**：必须带真实 machine 头，见下表。
 *
 * ## ⚠️ 没有可领项时**必须抛错**，不能报「今天已领」
 *
 * 这是本适配器与参考实现**刻意不同**的一处，理由是那条被记录的真实缺陷
 * （`deepseek-harness-codearts/src/qoder-machine.ts:33-59`，国际版实测）：
 *
 * | 请求头 | `/sash/api/v1/me/campaigns` |
 * |---|---|
 * | 仅 `Cosy-ClientType: '10'` | `showCampaign:true, claimable:false`，**1 条 `VIEW_DETAILS`** |
 * | ＋ `Cosy-MachineToken` ＋ `Cosy-MachineType` | `claimable:true`，**2 条**，含 `CLAIM_BENEFIT/CLAIMABLE/amount:100` |
 *
 * 参考实现把「筛出 0 个可领活动」当成「今天已领」，于是**把
 * 『服务端没下发数据』误报成『今天已领』**（用户报障：插件说已领、官方还能领）。
 * 本适配器改为：只有看到 `CLAIMED` 才报已领；国际版缺头时抛错说明要配哪两个字段，
 * 其余「无可领项」也抛错（调用方对任何返回值都会记「今日已签到」）。
 *
 * ⚠️ 「今天已领」的**正确判据不是「列表为空」** —— 抓包实测领取前后对照
 * （`AGENTS.md` 的「Qoder 每日领取」章节）：领取成功后列表**仍非空**，
 * 只是那条 `CLAIM_BENEFIT` 的 `claimStatus` 由 `CLAIMABLE` 变 `CLAIMED`、
 * 顶层 `claimable` 变 `false`。
 *
 * ⚠️ 幂等判据是响应体的 `replayed`，**不是 HTTP 状态码**：重复领取同样返回
 * **200**，但 `replayed:true`、**不含 `benefit`**（另认 409 / `ALREADY_CLAIMED`）。
 * 成功判据是 `status === 'CLAIMED'`。
 */
async function checkin(
  product: QoderProduct,
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<CheckinResult> {
  const hasMachine = hasMachineIdentity(credential)
  const timeout = AbortSignal.timeout(25_000)
  const requestSignal = signal.aborted ? signal : AbortSignal.any([signal, timeout])

  const listCampaigns = async (useMachine: boolean, minimal = false): Promise<QoderCampaign[]> => {
    // `forceRefresh=true`：拉实时列表而不是服务端缓存（L0NE-6/Qoder-Daily `CAMPAIGNS_QUERY`）。
    const res = await fetch(`${product.openApiBase}/sash/api/v1/me/campaigns?forceRefresh=true`, {
      method: 'GET',
      headers: sashHeaders(product, credential, useMachine, minimal),
      signal: requestSignal,
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      const hint = res.status === 401 || res.status === 403 ? '（凭据失效或地区选错，请重新登录）' : ''
      throw new ProviderError({
        provider: product.id,
        httpStatus: res.status,
        retryable: res.status === 429,
        message: `Qoder 活动列表查询失败：http=${res.status}${hint}`,
      })
    }
    return parseCampaigns(await res.json().catch(() => undefined)).campaigns
  }
  /** 中国版新接口 `/sash/api/v1/me/daily-check-in/{status,claim}` 兜底（国际版该接口 404）。 */
  const tryDailyCheckin = async (): Promise<CheckinResult | undefined> => {
    let statusRes: Response
    try {
      statusRes = await fetch(`${product.openApiBase}/sash/api/v1/me/daily-check-in/status`, {
        method: 'GET',
        headers: sashHeaders(product, credential, false),
        signal: requestSignal,
      })
    } catch {
      return undefined
    }
    if (statusRes.status === 404 || statusRes.status === 405 || statusRes.status === 410) {
      await statusRes.body?.cancel().catch(() => {})
      return undefined
    }
    if (statusRes.status === 401 || statusRes.status === 403) {
      await statusRes.body?.cancel().catch(() => {})
      throw new ProviderError({
        provider: product.id,
        httpStatus: statusRes.status,
        message: `Qoder 每日签到状态查询失败：http=${statusRes.status}（凭据失效或地区选错，请重新登录）`,
      })
    }
    if (!statusRes.ok) {
      await statusRes.body?.cancel().catch(() => {})
      return undefined
    }
    const statusBody = await statusRes.json().catch(() => undefined) as Record<string, unknown> | undefined
    if (statusBody === undefined || typeof statusBody !== 'object' || statusBody === null) return undefined
    const status = String(statusBody['status'] ?? '').toUpperCase()
    const lastClaimedAt = statusBody['lastClaimedAt'] ?? statusBody['last_claimed_at']
    const claimedToday = status === 'CLAIMED'
      && (lastClaimedAt === undefined || isQoderClaimedAtToday(lastClaimedAt))
    if (claimedToday) {
      return { alreadyDone: true, gained: 0, detail: 'Qoder 今日积分已领取（daily-check-in 状态 CLAIMED）' }
    }
    // 仅 CLAIMABLE（或 CLAIMED 但时间戳明显不是今天）才发起领取；DISABLED 等状态视为无活动。
    if (status !== 'CLAIMABLE' && status !== 'CLAIMED') return undefined
    let claimRes: Response
    try {
      claimRes = await fetch(`${product.openApiBase}/sash/api/v1/me/daily-check-in/claim`, {
        method: 'POST',
        headers: { ...sashHeaders(product, credential, false), 'Content-Type': 'application/json', Origin: product.openApiBase },
        body: '{}',
        signal: requestSignal,
      })
    } catch (error) {
      throw new ProviderError({
        provider: product.id,
        retryable: true,
        message: `Qoder 每日签到领取网络失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
    const claimText = await claimRes.text().catch(() => '')
    let claimParsed: Record<string, unknown> | undefined
    try {
      const v: unknown = JSON.parse(claimText)
      if (typeof v === 'object' && v !== null) claimParsed = v as Record<string, unknown>
    } catch {
      claimParsed = undefined
    }
    if (
      claimRes.status === 409
      || claimParsed?.['result'] === 'ALREADY_CLAIMED'
      || String(claimParsed?.['error'] ?? '').includes('ALREADY_CLAIMED')
    ) {
      return { alreadyDone: true, gained: 0, detail: 'Qoder 今日已签到（服务端回 ALREADY_CLAIMED）' }
    }
    if (!claimRes.ok) {
      throw new ProviderError({
        provider: product.id,
        httpStatus: claimRes.status,
        retryable: claimRes.status === 429,
        message: `Qoder 每日签到领取失败：http=${claimRes.status} ${claimText.slice(0, 200)}`,
      })
    }
    if (claimParsed?.['success'] === false) {
      const ok2 = String(claimParsed?.['result'] ?? '').toUpperCase() === 'CLAIMED'
        || String(claimParsed?.['status'] ?? '').toUpperCase() === 'CLAIMED'
      if (!ok2) {
        throw new ProviderError({
          provider: product.id,
          message: `Qoder 每日签到未成功：${claimText.slice(0, 200)}`,
        })
      }
    }
    const rawReward = claimParsed?.['rewardCredits'] ?? claimParsed?.['reward_credits'] ?? claimParsed?.['credits']
    const reward = typeof rawReward === 'number' && Number.isFinite(rawReward) ? rawReward : 0
    return {
      alreadyDone: false,
      gained: reward,
      detail: reward > 0 ? `Qoder 每日签到成功 +${reward} 积分` : 'Qoder 每日签到成功',
    }
  }
  const isBenefit = (c: QoderCampaign): boolean => c.actionType === 'CLAIM_BENEFIT'
  const isNonStaleBenefit = (c: QoderCampaign): boolean =>
    isBenefit(c) && !(c.claimStatus === 'CLAIMED' && isQoderClaimedAtStale(c.claimedAt))
  // ⚠️ 只领 `actionType === 'CLAIM_BENEFIT' && claimStatus === 'CLAIMABLE'`：
  // 实测还有 `VIEW_DETAILS` 型活动（如「Pro 首月翻倍」），对它发 claim 是错的。
  const findTarget = (list: QoderCampaign[]): QoderCampaign | undefined =>
    list.find((c) => isBenefit(c) && c.claimStatus === 'CLAIMABLE')

  let useMachine = hasMachine
  let useMinimal = false
  let campaigns = await listCampaigns(useMachine)
  // ⚠️ 中国版：带了（可能已过期的）machine 头却没拿到今日有效 `CLAIM_BENEFIT` →
  // **不带头再查一次**。CN 不带指纹头本来就正常下发，而过期/自造的 token
  // 会让服务端过滤掉每日领取活动（见 `checkinRequiresMachine` 的出处）。
  if (useMachine && !product.checkinRequiresMachine && !campaigns.some(isNonStaleBenefit)) {
    const plain = await listCampaigns(false)
    if (plain.some(isNonStaleBenefit)) {
      useMachine = false
      campaigns = plain
    }
  }
  // 国际版缺真实机器身份时，用「最小机器头（只 OS+主机名）」再试一次活动列表
  //（qoder2api-hub 实测：只带这两头仍被认作官方客户端，可能恢复被隐藏的 CLAIM_BENEFIT）。
  if (product.checkinRequiresMachine && !hasMachine && !campaigns.some(isBenefit)) {
    try {
      const minimalList = await listCampaigns(false, true)
      if (minimalList.some(isBenefit)) {
        useMinimal = true
        campaigns = minimalList
      }
    } catch {
      // 最小头探测失败不覆盖主错误（仍走下方如实说明）
    }
  }

  let target = findTarget(campaigns)
  // 中国版若活动平台没有可领项且没有已领记录，再试新接口 /daily-check-in/status → /claim。
  if (target === undefined && !product.checkinRequiresMachine && !campaigns.some(isBenefit)) {
    const daily = await tryDailyCheckin()
    if (daily !== undefined) return daily
  }
  if (target === undefined) {
    // 有 `CLAIM_BENEFIT` 且已 `CLAIMED`：**必须校验 `claimedAt` 非历史陈旧时刻**（`2e8d0c3`）。
    // 若上游在 10:00（UTC+8）刷新前仍挂着昨日已领活动实例（`claimedAt` 落在旧日），绝不能误判成「今日已领」，
    // 否则调用方会写入今日已签标记，导致整天不再尝试签到。
    const claimedBenefits = campaigns.filter((c) => isBenefit(c) && c.claimStatus === 'CLAIMED')
    if (claimedBenefits.some((c) => !isQoderClaimedAtStale(c.claimedAt))) {
      return { alreadyDone: true, gained: 0, detail: 'Qoder 今日积分已领取（活动状态为 CLAIMED）' }
    }
    if (claimedBenefits.length > 0) {
      const staleStamps = claimedBenefits.map((c) => String(c.claimedAt ?? '')).join('、')
      throw new ProviderError({
        provider: product.id,
        message: `Qoder 当前仅下发历史已领取活动（claimedAt=${staleStamps}，非今日 UTC+8），今日签到额度尚未下发或待 10:00（UTC+8）刷新`,
      })
    }
    const listed = campaigns.length === 0
      ? '活动列表为空'
      : `服务端下发 ${campaigns.length} 条：${campaigns.map((c) => `${c.actionType ?? '?'}/${c.claimStatus ?? '?'}`).join('、')}`
    // ⚠️ 国际版缺 machine 头 → 服务端只下发 `VIEW_DETAILS`，此时「今天已领」与
    // 「没有可领项」**无法区分**，如实报错说明缺什么，绝不谎报已领。
    if (product.checkinRequiresMachine && !hasMachine) {
      const envCode = qoderRuntimeInfoEnv(product.id)
      // 国际版面板设备码登录无法产出真实 UMID 机器身份（runtime-info 是桌面端本机组件）。
      // 把这类「确定性的配置缺失」标为 requiresManual（而不是抛错），让 cron 记
      // lastManualCheckinDay 并跳过当日重复探测（避免 6 次/日刷失败日志），面板如实提示。
      return {
        alreadyDone: false,
        gained: 0,
        requiresManual: true,
        detail: 'Qoder 国际版自动签到需要真实设备身份头 `Cosy-MachineToken` + `Cosy-MachineType`（必须成对，派生/伪造值无效）。'
          + '请在导入凭据时把这两个值一并放进 `machineToken` / `machineType`（可选 `machineCode` / `machineHostname`）字段'
          + `（取自官方客户端 / qodercli：执行 \`runtime-info ${envCode} --account-stdin\` 并传入 \`{"account":"${credential.uid}"}\`，`
          + '注意国际版环境码必须是 `3` 而非裸跑默认的国内 `0`；或取桌面端 `machine_token.json` 的 `token` / `type`）。'
          + `缺这两个头时服务端不下发可领项（${listed}）`,
      }
    }
    // ⚠️ 不返回 `alreadyDone:true`：调用方会据此记「今日已签到」，
    // 而这里服务端确实没有给可领项 —— 如实报错，下一轮 cron 再试。
    const isDerived = credential.extras[EXTRA_MACHINE_IDENTITY_SOURCE]?.toLowerCase() === 'derived'
    throw new ProviderError({
      provider: product.id,
      message: `Qoder 当前没有可领取的签到活动（${listed}）。`
        + '每日活动在 10:00（UTC+8）刷新；若今天已在客户端领过，活动行可能直接消失'
        + (hasMachine
          ? (isDerived
            ? '；当前凭据标记为派生（derived）机器身份，上游会过滤非真实 runtime-info 签发的 token'
            : `；若导入了 machineToken，请确认它是真实客户端产出且环境码匹配（国际版需 \`runtime-info ${qoderRuntimeInfoEnv(product.id)} --account-stdin\`），过期或用错环境码会被过滤`)
          : ''),
    })
  }

  // ⚠️ 请求体必须是**空串**（抓包实测 `content-length: 0`；
  // Zhengyuuuui/qoder2api `doCheckinRequest` 同样空 body + `origin`）。
  const claimRes = await fetch(
    `${product.openApiBase}/sash/api/v1/me/campaigns/${encodeURIComponent(target.campaignId)}/claim`,
    {
      method: 'POST',
      headers: { ...sashHeaders(product, credential, useMachine, useMinimal), Origin: product.openApiBase },
      body: '',
      signal: requestSignal,
    },
  )
  const text = await claimRes.text().catch(() => '')
  let parsed: Record<string, unknown> | undefined
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === 'object' && value !== null) parsed = value as Record<string, unknown>
  } catch {
    parsed = undefined
  }
  const benefit = typeof parsed?.benefit === 'object' && parsed.benefit !== null
    ? (parsed.benefit as Record<string, unknown>)
    : undefined
  const claimRespClaimedAt =
    parsed?.claimedAt ?? parsed?.claimed_at ?? benefit?.claimedAt ?? benefit?.claimed_at
  // ⚠️ **幂等判据是 `replayed`，不是状态码**：重复领取也回 200，但
  // `replayed:true`、不含 `benefit`。另认 409 / `ALREADY_CLAIMED`（L0NE-6/Qoder-Daily）。
  // 但若响应明确携带历史陈旧 `claimedAt`（非今日 UTC+8，`2e8d0c3`），绝不能误判为今日已领或今日领取成功。
  if (isQoderClaimedAtStale(claimRespClaimedAt)) {
    throw new ProviderError({
      provider: product.id,
      message: `Qoder 活动领取返回历史陈旧 claimedAt（${String(claimRespClaimedAt)}，非今日 UTC+8），未计为今日已签`,
    })
  }
  if (claimRes.status === 409 || parsed?.result === 'ALREADY_CLAIMED' || parsed?.replayed === true) {
    return { alreadyDone: true, gained: 0, detail: 'Qoder 今日积分已领取（服务端回已领取/replayed）' }
  }
  if (!claimRes.ok) {
    throw new ProviderError({
      provider: product.id,
      httpStatus: claimRes.status,
      retryable: claimRes.status === 429,
      message: `Qoder 领取失败：http=${claimRes.status} ${text.slice(0, 200)}`,
    })
  }
  // 成功的权威判据是 `status === 'CLAIMED'`（三个参考实现一致）；
  // 有 status 却不是 CLAIMED → 没领成，不能报成功。
  if (typeof parsed?.status === 'string' && parsed.status !== 'CLAIMED') {
    throw new ProviderError({
      provider: product.id,
      message: `Qoder 签到未完成（上游状态 ${parsed.status}）：${text.slice(0, 200)}`,
    })
  }
  const gained = typeof benefit?.amount === 'number' ? benefit.amount : 0
  const validity = typeof benefit?.validity === 'object' && benefit.validity !== null
    ? (benefit.validity as Record<string, unknown>)
    : undefined
  const days = typeof validity?.days === 'number' ? validity.days : undefined
  const message = typeof parsed?.message === 'string' ? parsed.message : undefined
  return {
    alreadyDone: false,
    gained,
    detail: message
      ?? `Qoder 领取成功${gained > 0 ? `，+${gained} 积分` : ''}${days !== undefined ? `（${days} 天有效）` : ''}`,
  }
}

// ─────────────────────────── 续期 ───────────────────────────

/**
 * 续期路径（挂 `openApiBase`，`src/qoder.ts:27` 的 `QODER_REFRESH_PATH`）。
 *
 * ⚠️ 与登录轮询路径（`/api/v1/deviceToken/poll`）只差最后一段 —— 写错会拿到
 * 一个语义完全不同的响应（轮询在没有待授权会话时回 404），排查起来毫无头绪。
 */
const REFRESH_PATH = '/api/v1/deviceToken/refresh'

/** 单次续期超时（对齐参考 `QODER_REQUEST_TIMEOUT_MS = 30_000`，`src/qoder.ts:14`）。 */
const REFRESH_TIMEOUT_MS = 30_000

/**
 * **单次推理**的超时（毫秒）。
 *
 * ## 🔴 为什么必须有（实测缺陷）
 *
 * 原先 `postQoderInfer` 只透传 `request.signal`（**没有超时**）——
 * 于是**一次** fetch 就能无限期挂住。实测后果：
 *
 * ```
 * 一次 infer 挂住 → 排队预算（45s）根本来不及生效
 *   ⇒ 整个请求挂到 121.8s
 *   ⇒ Worker 报 `Network connection lost.`（连接被平台回收）
 * ```
 *
 * ⚠️ 我加了「排队总预算」后**仍然** 121.8s，就是因为预算只能在
 * 「每次 infer **返回之后**」才被检查 —— 而 infer 自己不返回。
 * **教训：加总预算前，必须确认每一段都有界。**
 *
 * 取值 30s：与参考实现的 `QODER_REQUEST_TIMEOUT_MS` 一致
 *（`src/qoder.ts:14`，用于 qoder 的鉴权与推理请求）。
 */
const INFER_TIMEOUT_MS = 30_000

/**
 * 用 `refresh_token` 换一份新凭据。
 *
 * ## 协议（`src/qoder-auth.ts:395-437` 的 `refreshCredential`，逐字对齐）
 *
 * ```
 * POST {openApiBase}/api/v1/deviceToken/refresh
 * headers: Content-Type: application/json + Accept + User-Agent: qoder/1.0.0
 * body:    { "refresh_token": "…", "machine_id": "…" }        ← 蛇形！
 * → { "device_token": "dt-…", "refresh_token": "drt-…",
 *     "expires_at": <ISO 串或毫秒>, "refresh_token_expires_at": …,
 *     "user_id": "…", "user_name": "…" }
 * ```
 *
 * ⚠️ **续期响应用 `device_token` 承载访问令牌**，登录响应用 `token`
 * —— 字段名不同，两个都要认（`src/qoder.ts:211-235` 的注释明确记录）。
 * 只认 `token` 会把一次成功的续期读成「响应缺少令牌」。
 *
 * ⚠️ **`machine_id` 是必填**：它参与加密推理的密钥派生
 * （`src/qoder.ts:287-293` 的 `qoderRefreshBody` 只发这两个字段，
 * `machine_token` 来自本插件没有的 UMID 子系统）。故必须从 `extras` 原样取出
 * 再回写 —— 丢了它，续期成功但**推理会失败**，且下一次续期也没有设备标识了。
 *
 * ## 终态判定（与参考一致，`src/qoder-auth.ts:411-436`）
 *
 * - 401/403 → 终态，提示重新登录；
 * - 200 但响应里没有令牌 → 终态（重试一万次也不会有）；
 * - 网络异常 / 5xx / 429 → `retryable: true`（**绝不能**报成「请重新登录」）。
 */
async function refresh(
  product: QoderProduct,
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderCredential> {
  const refreshToken = credential.refreshToken.trim()
  if (refreshToken === '') {
    throw new ProviderError({
      provider: product.id,
      message: 'Qoder 凭据缺少 refresh_token，无法自动续期，请重新走一次设备码登录',
    })
  }
  // ⚠️ `machine_id` 必须带（见上方说明）。凭据里没有时**不编造**一个随机值：
  // 随机值会让加密推理的密钥派生与服务端记录不一致，表现为「续期成功但推理 401」。
  const machineId = (credential.extras[EXTRA_MACHINE_ID] ?? '').trim()
  if (machineId === '') {
    throw new ProviderError({
      provider: product.id,
      message: 'Qoder 凭据缺少 machine_id（加密推理与续期都必需），无法自动续期，请重新走一次设备码登录',
    })
  }

  let res: Response
  try {
    const refreshHeaders: Record<string, string> = product.isQwenWork
      ? { 'Content-Type': 'application/json', Accept: 'application/json', ...qwenworkClientHeaders() }
      : { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': `${product.userAgentPrefix}/1.0.0` }
    const refreshBody: Record<string, unknown> = product.isQwenWork
      ? {
          refresh_token: refreshToken,
          ...(credential.extras['identity'] === 'biz' && credential.extras['teamId']
            ? { target: 'biz', team_id: credential.extras['teamId'] }
            : { target: 'c' }),
          ...(product.clientId !== '' && product.deviceRedirect
            ? { client_id: product.clientId, redirect_uri: product.deviceRedirect }
            : {}),
        }
      : { refresh_token: refreshToken, machine_id: machineId }
    res = await fetch(`${product.openApiBase}${REFRESH_PATH}`, {
      method: 'POST',
      headers: sanitizeQoderHeaders(refreshHeaders),
      // ⚠️ **蛇形**字段名（`refresh_token` / `machine_id`），QwenWork 另带 `target`/`client_id`/`redirect_uri`。
      body: JSON.stringify(refreshBody),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)]),
    })
  } catch (error) {
    throw new ProviderError({
      provider: product.id,
      retryable: true,
      message: `Qoder 续期网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const text = await res.text().catch(() => '')

  if (res.status === 401 || res.status === 403) {
    throw new ProviderError({
      provider: product.id,
      httpStatus: res.status,
      message: `Qoder 登录态已失效（HTTP ${res.status}），请重新登录（refresh_token 已被拒绝）`,
    })
  }

  let parsed: Record<string, unknown>
  try {
    const candidate = JSON.parse(text) as unknown
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new Error('not an object')
    }
    parsed = candidate as Record<string, unknown>
  } catch {
    throw new ProviderError({
      provider: product.id,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `Qoder 续期响应不是 JSON（HTTP ${res.status}）：${text.trim().slice(0, 160) || '(空响应体)'}`,
    })
  }

  if (!res.ok) {
    throw new ProviderError({
      provider: product.id,
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `Qoder 续期失败（HTTP ${res.status}）：${text.trim().slice(0, 200)}`,
    })
  }

  // ⚠️ 访问令牌在续期响应里叫 `device_token`（登录响应才叫 `token`）。
  const nextAccessToken = readString(parsed, ['device_token', 'token', 'access_token', 'accessToken'])
  if (nextAccessToken === undefined) {
    // 200 却没有令牌 → 终态（参考 `src/qoder-auth.ts:429-434` 的同款判据）。
    throw new ProviderError({
      provider: product.id,
      message: 'Qoder 续期响应缺少访问令牌（device_token），请重新登录',
    })
  }

  // ⚠️ 新 refresh_token 缺失时**保留旧值** —— Qoder 实测会轮换它，
  // 但「某次没下发」不该把可续期凭据变成不可续期。
  const nextRefresh = readString(parsed, ['refresh_token', 'refreshToken']) ?? credential.refreshToken
  // 过期时间来自响应（可能是 ISO 串，也可能是秒/毫秒数字）；`readExpiresAt`
  // 三种形态都认。取不到时**保留旧值**（0 = 未知），不编造。
  const parsedExpiry = readExpiresAt(parsed)
  const expiresAt = parsedExpiry > 0 ? parsedExpiry : credential.expiresAt

  // uid 不在续期响应里（参考 `applyQoderRefresh` 明确要保留它，加密推理依赖）。
  const nextUid = readString(parsed, ['user_id', 'userId']) ?? credential.uid
  const nextNickname = readString(parsed, ['user_name', 'userName']) ?? credential.nickname

  return {
    // ⚠️ `{...credential}` 展开保留 uid / nickname / extras（machineId、machineToken、
    // machineType、machineCode）—— 机器头是**用户提供的配置**，Workers 里无法重新探测，
    // 丢了积分/推理能力都会退化。
    ...credential,
    uid: nextUid,
    nickname: nextNickname,
    accessToken: nextAccessToken,
    refreshToken: nextRefresh,
    expiresAt,
    extras: { ...credential.extras, [EXTRA_MACHINE_ID]: machineId },
  }
}

// ─────────────────────────── Provider 导出 ───────────────────────────

/** 用一份产品配置造出 `Provider`。 */
export function buildQoderProvider(product: QoderProduct): Provider {
  return {
    id: product.id,
    name: product.displayName,
    capabilities: {
      login: true,
      listModels: true,
      chat: true,
      balance: true,
      checkin: !product.isQwenWork,
      ...(product.isQwenWork
        ? { checkinBlockedReason: `${product.displayName}上游未提供每日签到活动接口，个人账号每日/月度积分由系统自动发放。` }
        : {}),
    },
    matchesShape(input) {
      const auth = input['auth'] as Record<string, unknown> | undefined
      const pick = (key: string): unknown => input[key] ?? auth?.[key]
      const providerTag = typeof pick('provider') === 'string' ? (pick('provider') as string).trim().toLowerCase() : ''
      const flat = JSON.stringify(input).toLowerCase()

      const hasTokenFields =
        typeof pick('security_oauth_token') === 'string' ||
        typeof pick('deviceToken') === 'string' ||
        typeof pick('device_token') === 'string' ||
        (providerTag === product.id && (typeof pick('accessToken') === 'string' || typeof pick('access_token') === 'string' || typeof pick('token') === 'string'))

      const isQwenWorkIntl =
        providerTag === 'qwenwork-intl' || flat.includes('qwenwork.ai') || flat.includes('qwenwork-intl')
      const isQwenWorkCn =
        !isQwenWorkIntl &&
        (providerTag === 'qwenwork' || flat.includes('qwenwork.cn') || flat.includes('qoder_work') || flat.includes('qwenwork'))

      if (product.id === 'qwenwork-intl') return hasTokenFields && isQwenWorkIntl
      if (product.id === 'qwenwork') return hasTokenFields && isQwenWorkCn

      // Qoder / QoderCN 排除所有 QwenWork 凭据，防止串号
      if (isQwenWorkIntl || isQwenWorkCn) return false
      const hasQoderFields = typeof pick('security_oauth_token') === 'string'

      let cnEvidence = false
      for (const key of ['variant', 'region', 'realm']) {
        const raw = pick(key)
        if (typeof raw !== 'string') continue
        const v = raw.toLowerCase()
        if (v === 'cn' || v === 'china' || v === 'qodercn') { cnEvidence = true; break }
      }
      if (!cnEvidence && (flat.includes('qoder.com.cn') || flat.includes('qoder.cn'))) {
        cnEvidence = true
      }

      if (product.id !== 'qodercn') return hasQoderFields && !cnEvidence
      return hasQoderFields && cnEvidence
    },
    parseCredential: (input) => parseCredential(input, product.id),
    async listModels(credential, signal) {
      try {
        return toProviderModels(await fetchQoderModelCatalog(product, credential, signal), {
          freePricing: product.freePricing,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[qoder] ${product.id} 远端模型目录不可用，回退静态表：${message.slice(0, 200)}`)
        return toProviderModels(product.fallbackModels, { freePricing: product.freePricing })
      }
    },
    async refresh(credential, signal) {
      return await refresh(product, credential, signal)
    },
    async chat(credential, request) {
      return await chat(product, credential, request)
    },
    async balance(credential, signal) {
      return await balance(product, credential, signal)
    },
    ...(!product.isQwenWork
      ? {
          async checkin(credential: ProviderCredential, signal: AbortSignal) {
            return await checkin(product, credential, signal)
          },
        }
      : {}),
    shouldRotate(status, bodyText) {
      if (looksLikeQoderBillingError(bodyText)) return true
      return status === 429 || status === 402
    },
  }
}

/** 国际版 provider（注册表用的就是它）。 */
export const qoderProvider: Provider = buildQoderProvider(buildQoderProduct('qoder'))

/** 中国版 provider（与国际版共用同一套参数化实现）。 */
export const qodercnProvider: Provider = buildQoderProvider(buildQoderProduct('qodercn'))

/** QwenWork 千问办公国内版 provider。 */
export const qwenworkProvider: Provider = buildQoderProvider(buildQoderProduct('qwenwork'))

/** QwenWork Intl 千问办公国际版 provider。 */
export const qwenworkIntlProvider: Provider = buildQoderProvider(buildQoderProduct('qwenwork-intl'))

// ─────────────────────────── 设备码登录（PKCE 轮询） ───────────────────────────

/** 一次设备登录会话（`machineId` 必须随凭据持久化）。 */
export interface QoderDeviceSession {
  verifier: string
  nonce: string
  machineId: string
  loginUrl: string
  productId: string
}

/** 生成 PKCE verifier / challenge。 */
async function createPkce(): Promise<{ verifier: string; challenge: string }> {
  // ⚠️ RFC 7636 的 unreserved 集合（共 66 个字符），与源码 `Y_a()` 一致
  // （`src/qoder.ts:33-39`）。
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'
  const length = 43 + Math.floor(86 * Math.random())
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  let verifier = ''
  for (let i = 0; i < length; i += 1) {
    verifier += alphabet[(bytes[i] ?? 0) % alphabet.length]
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  // ⚠️ base64url 且**去掉 padding** —— 带 `=` 会让服务端校验失败
  // （`src/qoder.ts:49-55`）。
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return { verifier, challenge }
}

/**
 * 第一步：构造授权 URL 并返回会话（**不打开浏览器、不等用户**）。
 *
 * 两步式是**协议要求**：浏览器只在用户点击后的短暂窗口内允许 `window.open`，
 * 若把「生成 URL → 打开 → 等授权」做成一次阻塞调用，调用方拿到 URL 时手势
 * 已过期，弹窗被拦截（`src/qoder-oauth.ts:11-17` 的真实缺陷）。
 *
 * ⚠️ `client_id` 用 **`product.clientId`**（prod 的 `J_a`）。用错的那个
 * 会让服务端在**授权回调阶段**拒绝（页面报「参数无效」），且**入口 302
 * 检查发现不了** —— 对任一 client_id（含全零 UUID）它都回 302。
 */
function parseQoderVariant(raw: string): QoderVariant {
  if (raw === 'qodercn' || raw === 'qwenwork' || raw === 'qwenwork-intl') return raw
  return 'qoder'
}

export async function startQoderLogin(
  variant: QoderVariant = 'qoder',
): Promise<QoderDeviceSession> {
  const product = buildQoderProduct(variant)
  const pkce = await createPkce()
  const nonce = crypto.randomUUID()
  const machineId = crypto.randomUUID()
  const query = new URLSearchParams({
    challenge: pkce.challenge,
    challenge_method: 'S256',
    nonce,
    machine_id: machineId,
    client_id: product.clientId,
  })
  if (product.deviceRedirect !== undefined && product.deviceRedirect !== '') {
    query.set('redirect_uri', product.deviceRedirect)
  }
  return {
    verifier: pkce.verifier,
    nonce,
    machineId,
    loginUrl: `${product.authBase}/device/selectAccounts?${query.toString()}`,
    productId: product.id,
  }
}

export async function pollQoderLogin(
  session: QoderDeviceSession,
  signal: AbortSignal,
): Promise<ProviderCredential | undefined> {
  const product = buildQoderProduct(parseQoderVariant(session.productId))
  const query = new URLSearchParams({
    nonce: session.nonce,
    verifier: session.verifier,
    challenge_method: 'S256',
  })
  const pollHeaders: Record<string, string> = product.isQwenWork
    ? { Accept: 'application/json', ...qwenworkClientHeaders() }
    : { Accept: 'application/json' }
  const res = await fetch(
    `${product.openApiBase}/api/v1/deviceToken/poll?${query.toString()}`,
    {
      method: 'GET',
      headers: sanitizeQoderHeaders(pollHeaders),
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    },
  )
  // ⚠️ 404 = 尚未授权 → 继续轮询（**不是错误**）。
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {})
    return undefined
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new ProviderError({
      provider: product.id,
      httpStatus: res.status,
      retryable: res.status >= 500,
      message: `${product.displayName} 登录轮询失败：http=${res.status}`,
    })
  }
  const payload = (await res.json()) as Record<string, unknown>
  // 登录响应用 `token`，续期响应用 `device_token` —— 两者字段名不同，故都接受
  // （`src/qoder.ts:205-235`）。
  const accessToken = readString(payload, ['token', 'device_token', 'access_token'])
  if (accessToken === undefined) return undefined
  const uid = readString(payload, ['user_id', 'userId'])
    ?? (() => {
      const jwt = decodeJwtPayload(accessToken)
      return jwt === undefined ? undefined : readString(jwt, ['sub', 'user_id', 'uid'])
    })()
  if (uid === undefined) {
    throw new ProviderError({
      provider: product.id,
      message: `${product.displayName} 设备码响应缺少 user_id，且令牌里解不出 \`sub\` —— 无法构造加密推理所需的 uid`,
    })
  }
  return {
    provider: product.id,
    uid,
    accessToken,
    refreshToken: readString(payload, ['refresh_token', 'refreshToken']) ?? '',
    expiresAt: readExpiresAt(payload),
    nickname: readString(payload, ['user_name', 'userName']) ?? uid,
    extras: { [EXTRA_MACHINE_ID]: session.machineId },
  }
}

/**
 * 补一次昵称（以及 QwenWork 的 biz 团队身份）。
 * 失败时返回 `undefined` 而**不抛错**。
 */
export async function fetchQoderUserNickname(
  variant: QoderVariant,
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<string | undefined> {
  const product = buildQoderProduct(variant)
  try {
    const path = product.isQwenWork
      ? '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing'
      : '/api/v1/userinfo'
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${credential.accessToken}`,
      ...(product.isQwenWork ? qwenworkClientHeaders() : {}),
    }
    const res = await fetch(`${product.openApiBase}${path}`, {
      method: 'GET',
      headers: sanitizeQoderHeaders(headers),
      signal: signal.aborted ? signal : AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return undefined
    }
    const body = (await res.json()) as Record<string, unknown>
    if (product.isQwenWork) {
      const data = (body['data'] !== null && typeof body['data'] === 'object' ? body['data'] : body) as Record<string, unknown>
      const user = (data['user'] !== null && typeof data['user'] === 'object' ? { ...data, ...(data['user'] as Record<string, unknown>) } : data) as Record<string, unknown>
      const org = (user['organization'] !== null && typeof user['organization'] === 'object' ? user['organization'] : undefined) as Record<string, unknown> | undefined
      const isBiz = user['is_biz'] === true || user['isBiz'] === true
      const orgId = readString(user, ['orgId', 'organization_id', 'organizationId']) ?? (org ? readString(org, ['org_id', 'orgId', 'id']) : undefined)
      const teamId = readString(user, ['team_id', 'teamId']) ?? (org ? readString(org, ['team_id', 'teamId']) : undefined)
      if (isBiz && orgId !== undefined && teamId !== undefined) {
        credential.extras['identity'] = 'biz'
        credential.extras['teamId'] = teamId
      }
      return readString(user, ['name', 'displayName', 'nickname', 'email'])
    }
    return readString(body, ['name', 'displayName', 'nickname'])
  } catch {
    return undefined
  }
}
