/**
 * 主流大模型官方标准 API 挂牌价参考表（纯前端估算，零后端依赖）。
 *
 * 单位：美元 / 1M Tokens（inputPer1M / outputPer1M）。
 * 仅用于估算「折合官网价（参考）」展示，未计缓存命中、Batch 或渠道折扣；
 * 未收录模型严格返回 `null`，绝不虚构价格。
 */

export const USD_TO_CNY = 7.2
export const PRICING_UPDATED_AT = '2027-01'

export type OfficialCostCurrency = 'usd' | 'cny'

export interface OfficialModelPrice {
  label: string
  inputPer1M: number
  outputPer1M: number
}

export interface OfficialCostRow {
  model: string
  inputTokens: number
  outputTokens: number
}

export interface OfficialCostSummary {
  totalUsd: number
  matchedModels: number
  totalModels: number
  coveredTokens: number
  totalTokens: number
  unmatchedModels: string[]
}

const KNOWN_COLON_PREFIXES = new Set([
  'workbuddy',
  'buddy',
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'zhipu',
  'zhipuai',
  'glm',
  'moonshot',
  'moonshotai',
  'kimi',
  'minimax',
  'qwen',
  'alibaba',
  'doubao',
  'doubaowork',
  'bytedance',
  'hunyuan',
  'tencent',
  'raccoon',
  'sensetime',
  'loomy',
  'iflytek',
  'zcode',
  'cline',
  'croli',
  'gemini',
  'vertex',
  'bedrock',
  'openrouter',
  'modelscope',
  'opencode',
  'astudio',
  'catpaw',
  'qwenwork',
])

/**
 * 归一化模型 ID 以便匹配官方价目表：
 * - 忽略 `mcp:` 工具调用；
 * - 转小写并去空白；
 * - 剥离最后一个 `/` 及其前缀（如 `workbuddy/`、`raccoon/`、`croli/`、`openrouter/anthropic/` 等）；
 * - 剥离已知冒号前缀（如 `workbuddy:`、`buddy:`）；
 * - 剥离 `:free` 后缀与商汤 `sn-` 前缀；
 * - 循环剥离常见非价格档位后缀（日期、`MMdd` 渠道尾标、region、思考档、free/paid/dev 等），
 *   保留价格档位词（`opus`/`sonnet`/`haiku`/`pro`/`flash`/`mini`/`nano`/`lite`/`r1`/`max`/`plus`/`turbo`）；
 * - `.` 与空白统一归一为 `-`。
 */
export function normalizeModelIdForPricing(model: string): string {
  let s = (model ?? '').trim().toLowerCase()
  if (!s || s.startsWith('mcp:')) return ''

  // 剥离已知冒号前缀（如 workbuddy:claude-sonnet-4）
  const colonIdx = s.indexOf(':')
  if (colonIdx > 0 && colonIdx < 24 && !s.startsWith('http')) {
    const head = s.slice(0, colonIdx)
    if (KNOWN_COLON_PREFIXES.has(head)) {
      s = s.slice(colonIdx + 1)
    }
  }

  // 剥离最后一个 `/` 及其前缀（覆盖 workbuddy/、croli/、cline-free/、deepseek-ai/、openrouter/anthropic/ 等）
  const lastSlash = s.lastIndexOf('/')
  if (lastSlash >= 0) {
    s = s.slice(lastSlash + 1)
  }

  // 剥离 `:free` 后缀与商汤 `sn-` 前缀
  s = s.replace(/:free$/, '')
  s = s.replace(/^sn-/, '')

  // 统一将版本号点号与空白替换为连字符，便于后续后缀剥离与匹配
  s = s.replace(/\./g, '-').replace(/\s+/g, '-')

  // 循环剥离尾部非价格档位后缀（日期、4 位 MMdd 渠道尾标、思考档、区域/通道标）
  s = s.replace(/@\d{8}$/, '')
  let suffixChanged = true
  while (suffixChanged) {
    suffixChanged = false
    const next = s
      .replace(/-(202\d-\d{2}-\d{2}|202\d{5})$/, '')
      .replace(/-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, '')
      .replace(/-(thinking|high|low|medium|xhigh|preview|latest|global|cn|intl|sg|official|free|paid|dev)$/, '')
    if (next !== s) {
      s = next
      suffixChanged = true
    }
  }

  return s.trim()
}

interface PriceRule {
  prefixes: string[]
  price: OfficialModelPrice
}

/**
 * 规则按「更具体在前」排列，前缀匹配采用边界校验（精确相等或后接 `-`），
 * 防止父模型规则误命中未显式收录的子变体。
 */
const PRICE_RULES: PriceRule[] = [
  // Anthropic Claude（5.x 在前）
  { prefixes: ['claude-opus-5-5', 'claude-opus-5'], price: { label: 'Claude Opus 5 / 5.5', inputPer1M: 4, outputPer1M: 20 } },
  { prefixes: ['claude-opus-4-6', 'claude-opus-4-5'], price: { label: 'Claude Opus 4.5/4.6', inputPer1M: 5, outputPer1M: 25 } },
  { prefixes: ['claude-opus-4-1', 'claude-opus-4-0', 'claude-opus-4'], price: { label: 'Claude Opus 4/4.1', inputPer1M: 15, outputPer1M: 75 } },
  { prefixes: ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4-0', 'claude-sonnet-4', 'claude-4-sonnet', 'claude-3-7-sonnet', 'claude-3-5-sonnet'], price: { label: 'Claude Sonnet 3.5–4.6', inputPer1M: 3, outputPer1M: 15 } },
  { prefixes: ['claude-haiku-4-5', 'claude-haiku-4'], price: { label: 'Claude Haiku 4.5', inputPer1M: 1, outputPer1M: 5 } },
  { prefixes: ['claude-3-5-haiku'], price: { label: 'Claude 3.5 Haiku', inputPer1M: 0.8, outputPer1M: 4 } },

  // OpenAI GPT / o 系列（更细粒度子变体在前）
  { prefixes: ['gpt-5-pro'], price: { label: 'GPT-5 Pro', inputPer1M: 15, outputPer1M: 120 } },
  { prefixes: ['gpt-5-mini'], price: { label: 'GPT-5 mini', inputPer1M: 0.25, outputPer1M: 2 } },
  { prefixes: ['gpt-5-nano'], price: { label: 'GPT-5 nano', inputPer1M: 0.05, outputPer1M: 0.4 } },
  { prefixes: ['gpt-5-4', 'gpt-5-2', 'gpt-5-1', 'gpt-5'], price: { label: 'GPT-5', inputPer1M: 1.25, outputPer1M: 10 } },
  { prefixes: ['gpt-4-1-mini'], price: { label: 'GPT-4.1 mini', inputPer1M: 0.4, outputPer1M: 1.6 } },
  { prefixes: ['gpt-4-1-nano'], price: { label: 'GPT-4.1 nano', inputPer1M: 0.1, outputPer1M: 0.4 } },
  { prefixes: ['gpt-4-1'], price: { label: 'GPT-4.1', inputPer1M: 2, outputPer1M: 8 } },
  { prefixes: ['gpt-4o-mini'], price: { label: 'GPT-4o mini', inputPer1M: 0.15, outputPer1M: 0.6 } },
  { prefixes: ['gpt-4o'], price: { label: 'GPT-4o', inputPer1M: 2.5, outputPer1M: 10 } },
  { prefixes: ['o3-pro'], price: { label: 'o3-pro', inputPer1M: 20, outputPer1M: 80 } },
  { prefixes: ['o3-mini', 'o4-mini'], price: { label: 'o3-mini / o4-mini', inputPer1M: 1.1, outputPer1M: 4.4 } },
  { prefixes: ['o3'], price: { label: 'o3', inputPer1M: 2, outputPer1M: 8 } },
  { prefixes: ['o1-mini'], price: { label: 'o1-mini', inputPer1M: 1.1, outputPer1M: 4.4 } },
  { prefixes: ['o1-pro'], price: { label: 'o1-pro', inputPer1M: 150, outputPer1M: 600 } },
  { prefixes: ['o1'], price: { label: 'o1', inputPer1M: 15, outputPer1M: 60 } },

  // Google Gemini（flash-lite 在 flash 之前）
  { prefixes: ['gemini-2-5-flash-lite', 'gemini-3-flash-lite'], price: { label: 'Gemini Flash-Lite', inputPer1M: 0.1, outputPer1M: 0.4 } },
  { prefixes: ['gemini-3-pro', 'gemini-2-5-pro'], price: { label: 'Gemini Pro', inputPer1M: 1.25, outputPer1M: 10 } },
  { prefixes: ['gemini-3-flash', 'gemini-2-5-flash'], price: { label: 'Gemini Flash', inputPer1M: 0.3, outputPer1M: 2.5 } },
  { prefixes: ['gemini-2-0-flash'], price: { label: 'Gemini 2.0 Flash', inputPer1M: 0.1, outputPer1M: 0.4 } },

  // DeepSeek（V4 在前，Peak 标准挂牌价）
  { prefixes: ['deepseek-v4-pro'], price: { label: 'DeepSeek V4 Pro', inputPer1M: 1.32, outputPer1M: 3.96 } },
  { prefixes: ['deepseek-v4-1-flash', 'deepseek-v4-flash', 'deepseek-flash'], price: { label: 'DeepSeek V4/V4.1 Flash', inputPer1M: 0.3, outputPer1M: 1.2 } },
  { prefixes: ['deepseek-v3-2'], price: { label: 'DeepSeek V3.2', inputPer1M: 0.27, outputPer1M: 1.1 } },
  { prefixes: ['deepseek-r1', 'deepseek-reasoner'], price: { label: 'DeepSeek R1', inputPer1M: 0.55, outputPer1M: 2.19 } },
  { prefixes: ['deepseek-v3', 'deepseek-chat'], price: { label: 'DeepSeek V3', inputPer1M: 0.27, outputPer1M: 1.1 } },

  // Moonshot Kimi（K3 系列在前）
  { prefixes: ['kimi-k3-2-flash'], price: { label: 'Kimi K3.2 Flash', inputPer1M: 0.3, outputPer1M: 1.2 } },
  { prefixes: ['kimi-k3-1-pro'], price: { label: 'Kimi K3.1 Pro', inputPer1M: 2, outputPer1M: 10 } },
  { prefixes: ['kimi-k3-1', 'kimi-k3'], price: { label: 'Kimi K3 / K3.1', inputPer1M: 3, outputPer1M: 15 } },
  { prefixes: ['kimi-k2-8', 'kimi-k2-7', 'kimi-k2-6', 'kimi-k2-5', 'kimi-k2'], price: { label: 'Kimi K2.x', inputPer1M: 0.6, outputPer1M: 2.5 } },

  // 智谱 GLM（GLM-5 与 Flash/Air 在前）
  { prefixes: ['glm-5-3-flashx', 'glm-5-3-flash'], price: { label: 'GLM-5.3 Flash', inputPer1M: 0.15, outputPer1M: 0.5 } },
  { prefixes: ['glm-5-4', 'glm-5-3', 'glm-5-2', 'glm-5-1', 'glm-5'], price: { label: 'GLM-5.x', inputPer1M: 1.4, outputPer1M: 4.4 } },
  { prefixes: ['glm-4-5-air', 'glm-4-air'], price: { label: 'GLM Air', inputPer1M: 0.2, outputPer1M: 1.1 } },
  { prefixes: ['glm-4-5-flash', 'glm-4-flash'], price: { label: 'GLM Flash', inputPer1M: 0.02, outputPer1M: 0.02 } },
  { prefixes: ['glm-4-7', 'glm-4-6', 'glm-4-5', 'glm-4-plus'], price: { label: 'GLM 4.5–4.7 / Plus', inputPer1M: 0.6, outputPer1M: 2.2 } },

  // MiniMax（M4 / M3.1-Flash / M3 在前）
  { prefixes: ['minimax-m4'], price: { label: 'MiniMax M4', inputPer1M: 0.8, outputPer1M: 3.1 } },
  { prefixes: ['minimax-m3-1-flash'], price: { label: 'MiniMax M3.1 Flash', inputPer1M: 0.15, outputPer1M: 0.6 } },
  { prefixes: ['minimax-m3'], price: { label: 'MiniMax M3', inputPer1M: 0.3, outputPer1M: 1.2 } },
  { prefixes: ['minimax-m2-7', 'minimax-m2-5', 'minimax-m2-1', 'minimax-m2', 'minimax-text'], price: { label: 'MiniMax M2.x', inputPer1M: 0.3, outputPer1M: 1.2 } },

  // 腾讯混元 Hunyuan（HY4 在前）
  { prefixes: ['hy4flash', 'hy4-flash', 'hy4-1-flash', 'hunyuan-hy4-flash'], price: { label: 'Hunyuan HY4 Flash', inputPer1M: 0.07, outputPer1M: 0.28 } },
  { prefixes: ['hy4', 'hunyuan-hy4'], price: { label: 'Hunyuan HY4', inputPer1M: 0.83, outputPer1M: 2.5 } },
  { prefixes: ['hunyuan-lite'], price: { label: 'Hunyuan Lite', inputPer1M: 0.02, outputPer1M: 0.02 } },
  { prefixes: ['hunyuan-t1', 'hunyuan-turbo'], price: { label: 'Hunyuan T1 / Turbo', inputPer1M: 0.2, outputPer1M: 0.8 } },

  // 通义千问 Qwen（3.8 / 3.7 在前）
  { prefixes: ['qwen3-8-max', 'qwen-3-8-max'], price: { label: 'Qwen3.8 Max', inputPer1M: 2, outputPer1M: 6 } },
  { prefixes: ['qwen3-8-flash', 'qwen-3-8-flash', 'qwen3-7-flash'], price: { label: 'Qwen3.7/3.8 Flash', inputPer1M: 0.15, outputPer1M: 0.47 } },
  { prefixes: ['qwen3-7-max', 'qwen3-coder-plus', 'qwen3-coder', 'qwen3-max', 'qwen-max'], price: { label: 'Qwen Max / Coder', inputPer1M: 1.2, outputPer1M: 6 } },
  { prefixes: ['qwen3-7-plus', 'qwen-3-7-plus', 'qwen3-6-plus', 'qwen3-5-plus', 'qwen3-235b', 'qwen-plus'], price: { label: 'Qwen Plus / 235B', inputPer1M: 0.4, outputPer1M: 1.2 } },
  { prefixes: ['qwen-turbo', 'qwen3-32b'], price: { label: 'Qwen Turbo / 32B', inputPer1M: 0.05, outputPer1M: 0.2 } },

  // 豆包 Doubao Seed（2.1 / 2.0 在前）
  { prefixes: ['doubao-seed-2-1-pro'], price: { label: 'Doubao Seed 2.1 Pro', inputPer1M: 0.85, outputPer1M: 4.2 } },
  { prefixes: ['doubao-seed-2-1-turbo', 'doubao-seed-2-0-code'], price: { label: 'Doubao Seed 2.x Turbo/Code', inputPer1M: 0.45, outputPer1M: 2.2 } },
  { prefixes: ['doubao-seed-2-0-lite', 'seed-2-0-lite', 'seed-lite-7b', 'seed-lite'], price: { label: 'Doubao Seed Lite', inputPer1M: 0.25, outputPer1M: 2 } },
  { prefixes: ['doubao-1-5-lite', 'doubao-lite'], price: { label: 'Doubao Lite', inputPer1M: 0.05, outputPer1M: 0.15 } },
  { prefixes: ['doubao-seed-2', 'doubao-seed-1-6', 'doubao-1-5-pro'], price: { label: 'Doubao Pro / Seed', inputPer1M: 0.15, outputPer1M: 0.6 } },

  // 小米 MiMo V2.6
  { prefixes: ['mimo-v2-6-flash'], price: { label: 'MiMo V2.6 Flash', inputPer1M: 0.1, outputPer1M: 0.2 } },
  { prefixes: ['mimo-v2-6-pro'], price: { label: 'MiMo V2.6 Pro', inputPer1M: 0.4, outputPer1M: 0.8 } },
]

/** 表明属于不同计价档位/蒸馏变体的后缀词；若未被具体规则显式收录，禁止回落到父模型价格。 */
const VARIANT_GUARD_RE =
  /(?:^|-)(mini|nano|lite|pro|flash|air|turbo|max|plus|ultra|distill|coder|vl|vision|audio|realtime|image|tts|asr|embed|embedding|search|codex|instruct|base)(?:-|$)/

/** 仅允许版本修订号（如 `-001`、`-v2`、`-a22b`）作为无差价尾标通过，避免未来 `claude-opus-4-7` 误命中 `claude-opus-4`。 */
const UNKNOWN_MINOR_VER_RE = /^\d{1,2}(?:-|$)/

function matchesBoundary(normalized: string, prefix: string): boolean {
  if (normalized === prefix) return true
  if (!normalized.startsWith(`${prefix}-`)) return false
  const rest = normalized.slice(prefix.length + 1)
  if (!rest) return true
  // 拒绝含价格档位/变体词的未知子型号（如 o1-mini、deepseek-r1-distill-qwen-7b）
  if (VARIANT_GUARD_RE.test(rest)) return false
  // 拒绝未知单/双位次版本号（如 claude-opus-4-7 误命中 claude-opus-4）
  if (UNKNOWN_MINOR_VER_RE.test(rest)) return false
  return true
}

/** 查询模型对应的官方挂牌单价；未收录返回 `null`。 */
export function lookupOfficialPrice(model: string): OfficialModelPrice | null {
  const norm = normalizeModelIdForPricing(model)
  if (!norm) return null
  for (const rule of PRICE_RULES) {
    for (const prefix of rule.prefixes) {
      if (matchesBoundary(norm, prefix)) {
        return rule.price
      }
    }
  }
  return null
}

/** 按官方标准 API 挂牌价估算单个模型的美元费用；未收录返回 `null`。 */
export function estimateModelOfficialCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const price = lookupOfficialPrice(model)
  if (!price) return null
  const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0
  const safeOut = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0
  return (safeIn / 1_000_000) * price.inputPer1M + (safeOut / 1_000_000) * price.outputPer1M
}

/** 汇总一组模型用量记录的官网折算价与覆盖率（忽略 0 Token 的纯媒体/工具调用，避免拉低覆盖率分母）。 */
export function summarizeOfficialCost(rows: readonly OfficialCostRow[]): OfficialCostSummary {
  let totalUsd = 0
  let matchedModels = 0
  let totalModels = 0
  let coveredTokens = 0
  let totalTokens = 0
  const unmatchedModels: string[] = []

  for (const row of rows) {
    const safeIn = Number.isFinite(row.inputTokens) && row.inputTokens > 0 ? row.inputTokens : 0
    const safeOut = Number.isFinite(row.outputTokens) && row.outputTokens > 0 ? row.outputTokens : 0
    const rowTokens = safeIn + safeOut
    if (rowTokens <= 0) continue

    totalModels += 1
    totalTokens += rowTokens

    const est = estimateModelOfficialCostUsd(row.model, safeIn, safeOut)
    if (est === null) {
      unmatchedModels.push(row.model)
      continue
    }
    matchedModels += 1
    coveredTokens += rowTokens
    totalUsd += est
  }

  return {
    totalUsd,
    matchedModels,
    totalModels,
    coveredTokens,
    totalTokens,
    unmatchedModels,
  }
}

/** 格式化折合官网金额（USD / CNY），配合 `font-sans tabular-nums` 使用。 */
export function fmtOfficialMoney(usd: number, currency: OfficialCostCurrency): string {
  const symbol = currency === 'cny' ? '¥' : '$'
  if (!Number.isFinite(usd) || usd <= 0) return `${symbol}0.00`
  const amount = currency === 'cny' ? usd * USD_TO_CNY : usd
  if (!Number.isFinite(amount) || amount <= 0) return `${symbol}0.00`
  if (amount > 0 && amount < 0.01) return `<${symbol}0.01`
  return `${symbol}${amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}
