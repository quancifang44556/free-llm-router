/**
 * 按账号独立设备令牌供给（Persona Broker）跨平台纯 Web Standard 桥接层。
 *
 * 纪律：
 * 1. 严禁引入任何 `node:*` / `Buffer` / `process.env`，保证 Cloudflare Workers 零污染；
 * 2. Node.js 网关在启动时通过 {@link registerPersonaBrokerController} 注入运行时实现；
 * 3. 状态快照与错误摘要严禁包含完整 K28、`token_b`、`fKey` 或 `v3:` 令牌正文。
 */

export const PERSONA_REFRESH_MIN_MS = 30_000
export const PERSONA_REFRESH_MAX_MS = 3_600_000
export const PERSONA_REFRESH_DEFAULT_MS = 180_000

export interface PersonaBrokerConfig {
  enabled: boolean
  strictAccountIsolation: boolean
  refreshIntervalMs: number
  uids: string[]
  proxyUrl: string
}

export type PersonaBrokerConfigPatch = Partial<PersonaBrokerConfig> & {
  /** 设为 `true` 时删除持久化覆盖，全部恢复为环境变量 / 默认值。 */
  resetToEnv?: boolean
}

export interface PersonaAccountStatus {
  uid: string
  hasToken: boolean
  tokenLen: number
  issuedAt: number
  updatedAt: number
  stale: boolean
  expired: boolean
  lastAction: 'renewed' | 'reminted' | 'error' | 'pending'
  lastError: string
  /** 仅返回 K28 前 10 位脱敏前缀，严禁返回完整 88 位 K28。 */
  k28Prefix: string
  k28ExpiresAt: number
}

export interface PersonaBrokerStatus {
  supported: boolean
  enabled: boolean
  configSource: 'storage' | 'env' | 'default'
  strictAccountIsolation: boolean
  refreshIntervalMs: number
  proxyMode: 'custom' | 'cn_proxy' | 'direct' | 'incompatible_fallback'
  proxyLabel: string
  uidFilterMode: 'auto' | 'whitelist'
  configuredUids: string[]
  fileCoexistence: 'standalone' | 'composite_with_env_file'
  fileCoexistenceNote: string
  running: boolean
  lastRoundAt: number
  nextRoundAt: number
  managedCount: number
  readyCount: number
  accounts: PersonaAccountStatus[]
}

export interface PersonaBrokerActionResult {
  ok: boolean
  statusCode?: number
  busy?: boolean
  error?: string
  status: PersonaBrokerStatus
}

export interface PersonaBrokerController {
  getStatus(): Promise<PersonaBrokerStatus>
  saveConfig(patch: PersonaBrokerConfigPatch): Promise<PersonaBrokerActionResult>
  triggerRefresh(): Promise<PersonaBrokerActionResult>
}

let activeController: PersonaBrokerController | undefined

function unsupportedStatus(): PersonaBrokerStatus {
  return {
    supported: false,
    enabled: false,
    configSource: 'default',
    strictAccountIsolation: true,
    refreshIntervalMs: PERSONA_REFRESH_DEFAULT_MS,
    proxyMode: 'direct',
    proxyLabel: '',
    uidFilterMode: 'auto',
    configuredUids: [],
    fileCoexistence: 'standalone',
    fileCoexistenceNote: '当前运行环境不支持内置 Persona 供给，仅 Node 网关可用。',
    running: false,
    lastRoundAt: 0,
    nextRoundAt: 0,
    managedCount: 0,
    readyCount: 0,
    accounts: [],
  }
}

/** 注册或卸载 Node.js 侧 Persona 运行时控制器。 */
export function registerPersonaBrokerController(ctrl: PersonaBrokerController | undefined): void {
  activeController = ctrl
}

/** 获取当前脱敏状态快照（Workers 未注册时返回 `supported: false`）。 */
export async function getPersonaBrokerStatus(): Promise<PersonaBrokerStatus> {
  if (!activeController) return unsupportedStatus()
  return activeController.getStatus()
}

/** 持久化并热应用配置修改（Workers 返回 501）。 */
export async function savePersonaBrokerConfig(patch: PersonaBrokerConfigPatch): Promise<PersonaBrokerActionResult> {
  if (!activeController) {
    return {
      ok: false,
      statusCode: 501,
      error: '当前运行环境（Cloudflare Workers）不支持内置 Persona 设备令牌供给，仅 Node 网关可用',
      status: unsupportedStatus(),
    }
  }
  return activeController.saveConfig(patch)
}

/** 手动触发一轮按号刷新（Workers 返回 501）。 */
export async function triggerPersonaBrokerRefresh(): Promise<PersonaBrokerActionResult> {
  if (!activeController) {
    return {
      ok: false,
      statusCode: 501,
      error: '当前运行环境（Cloudflare Workers）不支持内置 Persona 设备令牌供给，仅 Node 网关可用',
      status: unsupportedStatus(),
    }
  }
  return activeController.triggerRefresh()
}

/** 仅限单测：重置控制器引用。 */
export function resetPersonaBrokerControllerForTests(): void {
  activeController = undefined
}
