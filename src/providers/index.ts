/**
 * 供应商注册表。
 *
 * ## 为什么是显式注册而不是动态发现
 *
 * Workers 是打包的，没有运行时文件系统扫描 —— 「自动发现」在这里不成立。
 * 显式注册表还有一个好处：**能不能跑在 Workers 上一眼可见**
 * （每个 import 的模块都必须是纯 Web 标准的）。
 *
 * ## 稳定性纪律
 *
 * 注册顺序决定「默认供应商」的兜底选择，故**不要随意调整顺序**。
 * 第一项是历史默认（WorkBuddy），保证既有用户的裸模型名继续可用。
 */

import type { Provider, ProviderCredential } from './types.js'
import { ProviderError } from './types.js'
import { buddyProvider, workbuddyProvider } from './buddy.js'
import { clineProvider } from './cline.js'
import { minimaxProvider } from './minimax.js'
import { codeartsProvider } from './codearts.js'
import { lobsteraiProvider } from './lobsterai.js'
import { loomyProvider } from './loomy.js'
import { geminiProvider } from './gemini.js'
import { traeProvider } from './trae.js'
import { qoderProvider, qodercnProvider, qwenworkProvider, qwenworkIntlProvider } from './qoder.js'
import { opencodeProvider } from './opencode.js'
import { raccoonProvider } from './raccoon.js'
import { zcodeProvider } from './zcode.js'
import { doubaoworkProvider } from './doubaowork.js'
import { meooProvider } from './meoo.js'
import { modelscopeProvider } from './modelscope.js'
import { comateProvider } from './comate.js'
import { catpawProvider } from './catpaw.js'
import { astudioProvider } from './astudio.js'
import { bailucodeProvider } from './bailucode.js'
import { parseJsonLenient } from '../upstream/import.js'

/**
 * 全部供应商（**顺序有意义**：第 0 项是默认供应商）。
 */
export const PROVIDERS: readonly Provider[] = [
  // ⚠️ 顺序有语义：第 0 项是默认供应商（裸模型名回落到它）。
  //
  // `buddy`（国内版）在前：本项目既有的账号与调用方都是国内版，
  // 保持它作默认才不会破坏兼容。
  //
  // 命名口径对齐参考项目 `deepseek-harness-codearts/src/product.ts:76`
  // （`id: 'buddy' | 'workbuddy'`）：buddy = 国内，workbuddy = 国际。
  buddyProvider,
  workbuddyProvider,
  clineProvider,
  minimaxProvider,
  codeartsProvider,
  lobsteraiProvider,
  traeProvider,
  qoderProvider,
  // ⚠️ 中国版与国际版**共用同一份实现**（`buildQoderProduct` 参数化），
  // 差异全在配置字段（authBase / openApiBase / clientId）。
  qodercnProvider,
  opencodeProvider,
  raccoonProvider,
  zcodeProvider,
  // ⚠️ **放在最后**：数组第 0 项是默认供应商，不能被新加的挤动。
  loomyProvider,
  geminiProvider,
  modelscopeProvider,
  doubaoworkProvider,
  qwenworkProvider,
  qwenworkIntlProvider,
  comateProvider,
  catpawProvider,
  astudioProvider,
  bailucodeProvider,
  // 保持 meoo 在末位，兼容既有单测对末位供应商的断言；第 0 项 buddy 始终不变。
  meooProvider,
]

/** 默认供应商 id（裸模型名回落到它）。 */
export const DEFAULT_PROVIDER = PROVIDERS[0]?.id ?? 'buddy'

/** 全部已注册的供应商 id。 */
export function providerIds(): string[] {
  return PROVIDERS.map((p) => p.id)
}

/** 按 id 取供应商（未知返回 undefined）。 */
export function findProvider(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id)
}

/** 按 id 取供应商，未知则抛错（带可用列表，便于排查）。 */
export function requireProvider(id: string): Provider {
  const p = findProvider(id)
  if (p === undefined) {
    throw new ProviderError({
      provider: id,
      message: `未知供应商「${id}」。可用：${providerIds().join('、')}`,
    })
  }
  return p
}

/**
 * 尝试所有供应商解析凭据，返回第一个成功的。
 *
 * ## 为什么这样设计（而不是让用户选供应商）
 *
 * 用户粘贴凭据时**不该被迫先声明这是哪家的** —— 凭据本身有足够的判别特征
 * （字段名、id 前缀、端点域）。失败时把**每一家的拒绝原因**都带上，
 * 这样用户能从错误里看出「到底缺什么」。
 */
export function parseCredentialAnywhere(
  input: unknown,
  /** 用户显式声明的供应商（给了就只试它）。 */
  expected?: string,
): { provider: Provider; credential: ProviderCredential } {
  const errors: string[] = []

  if (expected !== undefined && expected !== '') {
    // ⚠️ `requireProvider` 自己就抛 ProviderError；这里**不能**把它包进 try，
    // 否则「未知供应商」会被误报成「按声明的供应商解析失败」——
    // 掩盖了真实原因（用户只是拼错了供应商名）。
    const provider = requireProvider(expected)
    try {
      return { provider, credential: provider.parseCredential(input) }
    } catch (error) {
      // 已经是 ProviderError 就原样透出（保留其 provider/httpStatus/retryable 信息），
      // 只对非 ProviderError（如 TypeError）做包装。
      if (error instanceof ProviderError) throw error
      throw new ProviderError({
        provider: expected,
        message: `按声明的供应商「${expected}」解析凭据失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  // ⚠️ 裸字符串要按形状**预筛**供应商。
  // 否则「任意非空字符串即收下」的那几家会把任何文本吞掉，产出必然 401 的
  // 假账号（实测 `'str'` 被 minimax 收下），而用户看到的是「导入成功」。
  // ⚠️ 字符串输入有两种可能，必须**先判别**：
  //   (a) 一段 JSON 文本（用户从凭据文件里复制的值）；
  //   (b) 一个裸令牌（如 `workos:xxx` / `sk-xxx` / `public`）。
  //
  // 之前把两者都当成裸令牌，于是 (a) 会被 `bareStringPattern` 拒掉，
  // 报「没有任何供应商能解析这份凭据」—— 而它其实是一份完整的 JSON 凭据。
  // 判别方式：以 `{` 或 `[` 开头就按 JSON 解析（宽容解析，容忍裸控制字符）。
  let effective: unknown = input
  let bare: string | undefined
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        effective = parseJsonLenient(trimmed)
      } catch (error) {
        throw new ProviderError({
          provider: 'unknown',
          message: `凭据看起来是 JSON 但解析失败：${error instanceof Error ? error.message : String(error)}`,
        })
      }
    } else {
      bare = trimmed
    }
  }
  const record =
    effective !== null && typeof effective === 'object' && !Array.isArray(effective)
      ? (effective as Record<string, unknown>)
      : undefined

  // ⚠️ **WorkBuddy 必须最后试**，且通用 `{ apiKey }` 兜底的 `opencode` 排在具象前缀判别之后：
  // - `gemini` 只认 `AIza...` / `AQ....`、`modelscope` 只认 `ms-...`、`meoo` 只认 `meoo_`；
  // - 而 `opencode.matchesShape` 对任意非空 `apiKey` / `api_key` 都返回 `true`，
  //   若排在前面会把 `{ apiKey: "AIzaSy..." }` 或 `{ apiKey: "ms-..." }` 误抢成 OpenCode 账号。
  // - 若对象自身已显式声明 `provider: "<id>"`，优先尝试该供应商。
  const declaredProvider =
    record !== undefined && typeof record['provider'] === 'string'
      ? record['provider'].trim().toLowerCase()
      : ''
  const ordered = [...PROVIDERS].sort((a, b) => {
    const rank = (id: string): number => {
      if (declaredProvider !== '' && id === declaredProvider) return -1
      if (id === DEFAULT_PROVIDER) return 2
      if (id === 'opencode') return 1
      return 0
    }
    return rank(a.id) - rank(b.id)
  })

  for (const provider of ordered) {
    // ⚠️ 对象形态也按 `matchesShape` 预筛：多家凭据字段高度重叠
    // （且 WorkBuddy/cline/minimax/zcode 的令牌**都是三段式 JWT**，
    // 形状无法区分）。实测 `{accessToken, uid}` 会被 cline 抢走，
    // 存成一个永远 401 的 cline 账号，而用户以为导入的是 WorkBuddy。
    //
    // 例外：**默认供应商**（WorkBuddy）作为兜底总是参与 ——
    // 它的形态最宽松，且语义上「没被别家认领的对象就是它的」，
    // 这样既保住向后兼容，又不会抢别家的凭据。
    if (record !== undefined && provider.id !== DEFAULT_PROVIDER) {
      const matches = provider.matchesShape
      if (matches === undefined || !matches(record)) {
        errors.push(`${provider.id}: 对象的字段形状不属于该供应商`)
        continue
      }
    }

    if (bare !== undefined) {
      const pattern = provider.bareStringPattern
      if (pattern === undefined) {
        errors.push(`${provider.id}: 不支持直接粘贴令牌字符串，请提供完整 JSON`)
        continue
      }
      if (!pattern.test(bare)) {
        errors.push(`${provider.id}: 字符串形状不匹配该供应商的令牌格式`)
        continue
      }
    }
    try {
      const credential = provider.parseCredential(effective)
      return { provider, credential }
    } catch (error) {
      errors.push(`${provider.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new ProviderError({
    provider: 'unknown',
    message: `没有任何供应商能解析这份凭据。\n${errors.join('\n')}`,
  })
}

/**
 * 供应商能力总览（面板用）。
 *
 * ⚠️ 只暴露**能力与阻塞原因**，不暴露任何凭据信息。
 */
export function providerCatalog(): Array<{
  id: string
  name: string
  capabilities: Provider['capabilities']
}> {
  return PROVIDERS.map((p) => ({ id: p.id, name: p.name, capabilities: p.capabilities }))
}

export interface BuiltinModelInfo {
  id: string
  name: string
  provider: string
  providerName: string
  isFree?: boolean
  isBuiltin: boolean
}

/**
 * 获取系统内置支持的全部已知模型列表。
 * 当用户账号池尚无在线账号或拉取上游目录失败时，保证面板模型目录绝不空白。
 */
export function getBuiltinModels(): BuiltinModelInfo[] {
  return [
    // 聚合路由
    { id: 'aggregate/deepseek-v4-1-flash', name: 'DeepSeek V4.1 Flash (临期聚合)', provider: 'aggregate', providerName: '聚合路由', isFree: true, isBuiltin: true },
    { id: 'aggregate/glm-5-3-flash', name: 'GLM 5.3 Flash (临期聚合)', provider: 'aggregate', providerName: '聚合路由', isFree: true, isBuiltin: true },
    { id: 'aggregate/auto', name: 'Auto (自动优选临期渠道)', provider: 'aggregate', providerName: '聚合路由', isFree: true, isBuiltin: true },

    // Buddy 国内版（已移除上游下线的 buddy/hy3）
    { id: 'buddy/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: true, isBuiltin: true },
    { id: 'buddy/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: true, isBuiltin: true },
    { id: 'buddy/glm-5.4', name: 'GLM 5.4', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: false, isBuiltin: true },
    { id: 'buddy/hy4flash-free', name: 'Hunyuan 4 Flash (Free)', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: true, isBuiltin: true },
    { id: 'buddy/fast-model', name: 'Fast Model (快速模型)', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: true, isBuiltin: true },
    { id: 'buddy/balanced-model', name: 'Balanced Model (均衡模型)', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: true, isBuiltin: true },
    { id: 'buddy/deep-model', name: 'Deep Model (深度推理)', provider: 'buddy', providerName: 'CodeBuddy(国内版)', isFree: true, isBuiltin: true },

    // WorkBuddy 国际版
    { id: 'workbuddy/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', provider: 'workbuddy', providerName: 'WorkBuddy(国际版)', isFree: true, isBuiltin: true },
    { id: 'workbuddy/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'workbuddy', providerName: 'WorkBuddy(国际版)', isFree: true, isBuiltin: true },
    { id: 'workbuddy/fast-model', name: 'Fast Model', provider: 'workbuddy', providerName: 'WorkBuddy(国际版)', isFree: true, isBuiltin: true },
    { id: 'workbuddy/deep-model', name: 'Deep Reasoning Model', provider: 'workbuddy', providerName: 'WorkBuddy(国际版)', isFree: true, isBuiltin: true },

    // Qoder
    { id: 'qoder/claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', provider: 'qoder', providerName: 'Qoder (通义灵码)', isFree: true, isBuiltin: true },
    { id: 'qoder/gpt-4o', name: 'GPT-4o', provider: 'qoder', providerName: 'Qoder (通义灵码)', isFree: true, isBuiltin: true },
    { id: 'qoder/deepseek-v3', name: 'DeepSeek V3', provider: 'qoder', providerName: 'Qoder (通义灵码)', isFree: true, isBuiltin: true },
    { id: 'qoder/deepseek-coder', name: 'DeepSeek Coder', provider: 'qoder', providerName: 'Qoder (通义灵码)', isFree: true, isBuiltin: true },
    { id: 'qoder/qwen-2.5-coder-32b', name: 'Qwen 2.5 Coder 32B', provider: 'qoder', providerName: 'Qoder (通义灵码)', isFree: true, isBuiltin: true },

    // Qoder 中国版
    //
    // ⚠️ 模型 id 用**真实的 CN 目录键**（\`QODER_CN_FALLBACK_MODELS\`），
    // 不要照抄上面国际版那几条 —— 那些（\`claude-3-5-sonnet\` / \`gpt-4o\`）
    // 与实证目录完全不符，是早期杜撰的占位值；中国版的实际键是
    // \`qmodel_38max\` / \`dfmodel\` / \`gmodel\` 这一套。
    { id: 'qodercn/auto', name: 'Auto（自动选模型）', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: false, isBuiltin: true },
    { id: 'qodercn/qfmodel', name: 'Qwen3.8-Flash', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: true, isBuiltin: true },
    { id: 'qodercn/qmodel_38max', name: 'Qwen3.8-Max', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: true, isBuiltin: true },
    { id: 'qodercn/dfmodel', name: 'DeepSeek-Flash', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: false, isBuiltin: true },
    { id: 'qodercn/dmodel', name: 'DeepSeek-V4-Pro', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: false, isBuiltin: true },
    { id: 'qodercn/gfmodel', name: 'GLM-5.3-Flash', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: false, isBuiltin: true },
    { id: 'qodercn/gmodel', name: 'GLM-5.3', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: false, isBuiltin: true },
    { id: 'qodercn/kmodel_latest', name: 'Kimi-K3', provider: 'qodercn', providerName: 'Qoder (中国版)', isFree: false, isBuiltin: true },

    // MiniMax
    { id: 'minimax/MiniMax-Text-01', name: 'MiniMax-Text-01 (大模型推理)', provider: 'minimax', providerName: 'MiniMax', isFree: true, isBuiltin: true },
    { id: 'minimax/abab6.5s-chat', name: 'abab6.5s Chat', provider: 'minimax', providerName: 'MiniMax', isFree: true, isBuiltin: true },
    { id: 'minimax/M3', name: 'MiniMax M3', provider: 'minimax', providerName: 'MiniMax', isFree: true, isBuiltin: true },

    // CodeArts（保留完整日期后缀 -1017 并补入 openpangu-2.1-pro）
    { id: 'codearts/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', provider: 'codearts', providerName: '华为云 CodeArts', isFree: true, isBuiltin: true },
    { id: 'codearts/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'codearts', providerName: '华为云 CodeArts', isFree: true, isBuiltin: true },
    { id: 'codearts/openpangu-2.1-pro', name: 'OpenPangu 2.1 Pro', provider: 'codearts', providerName: '华为云 CodeArts', isFree: true, isBuiltin: true },

    // LobsterAI
    { id: 'lobsterai/deepseek-flash', name: 'DeepSeek Flash', provider: 'lobsterai', providerName: 'LobsterAI', isFree: true, isBuiltin: true },
    { id: 'lobsterai/glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'lobsterai', providerName: 'LobsterAI', isFree: true, isBuiltin: true },
    { id: 'lobsterai/claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', provider: 'lobsterai', providerName: 'LobsterAI', isFree: true, isBuiltin: true },

    // Trae
    { id: 'trae/claude-3-5-sonnet', name: 'Claude 3.5 Sonnet', provider: 'trae', providerName: '字节 Trae', isFree: true, isBuiltin: true },
    { id: 'trae/gpt-4o', name: 'GPT-4o', provider: 'trae', providerName: '字节 Trae', isFree: true, isBuiltin: true },
    { id: 'trae/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', provider: 'trae', providerName: '字节 Trae', isFree: true, isBuiltin: true },

    // Gemini
    { id: 'gemini/gemini-2.5-pro', name: 'Gemini 2.5 Pro', provider: 'gemini', providerName: 'Google Gemini', isFree: true, isBuiltin: true },
    { id: 'gemini/gemini-2.5-flash', name: 'Gemini 2.5 Flash', provider: 'gemini', providerName: 'Google Gemini', isFree: true, isBuiltin: true },
    { id: 'gemini/gemini-2.0-flash', name: 'Gemini 2.0 Flash', provider: 'gemini', providerName: 'Google Gemini', isFree: true, isBuiltin: true },

    // Cline
    { id: 'cline/cline-free/minimax-m3.1-flash', name: 'MiniMax M3.1 Flash (Free)', provider: 'cline', providerName: 'Cline', isFree: true, isBuiltin: true },

    // OpenCode
    { id: 'opencode/space-bunny-free', name: 'Space Bunny Free', provider: 'opencode', providerName: 'OpenCode Zen', isFree: true, isBuiltin: true },
    { id: 'opencode/deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free', provider: 'opencode', providerName: 'OpenCode Zen', isFree: true, isBuiltin: true },
    { id: 'opencode/glm-5.3-flash-free', name: 'GLM 5.3 Flash Free', provider: 'opencode', providerName: 'OpenCode Zen', isFree: true, isBuiltin: true },

    // Raccoon 商汤小浣熊
    { id: 'raccoon/sn-deepseek-v4-1-flash-1017', name: 'DeepSeek V4.1 Flash', provider: 'raccoon', providerName: '商汤 Raccoon', isFree: true, isBuiltin: true },
    { id: 'raccoon/sn-qwen4-max', name: 'Qwen 4 Max', provider: 'raccoon', providerName: '商汤 Raccoon', isFree: true, isBuiltin: true },
    { id: 'raccoon/sn-kimi-k3-1-pro', name: 'Kimi K3.1 Pro', provider: 'raccoon', providerName: '商汤 Raccoon', isFree: true, isBuiltin: true },

    // ZCode 智谱
    { id: 'zcode/GLM-5.4', name: 'GLM 5.4 (512K)', provider: 'zcode', providerName: 'ZCode', isFree: true, isBuiltin: true },
    { id: 'zcode/GLM-5.3-Flash', name: 'GLM 5.3 Flash', provider: 'zcode', providerName: 'ZCode', isFree: true, isBuiltin: true },

    // Loomy
    { id: 'loomy/deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash', provider: 'loomy', providerName: '讯飞 Loomy', isFree: false, isBuiltin: true },
    { id: 'loomy/MiniMax-M3', name: 'MiniMax M3', provider: 'loomy', providerName: '讯飞 Loomy', isFree: true, isBuiltin: true },

    // DoubaoWork 字节豆包工作
    { id: 'doubaowork/person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash (0.01x)', provider: 'doubaowork', providerName: 'DoubaoWork (豆包工作)', isFree: true, isBuiltin: true },
    { id: 'doubaowork/seed-lite-7b', name: '豆包 2.1 Lite (0.01x)', provider: 'doubaowork', providerName: 'DoubaoWork (豆包工作)', isFree: true, isBuiltin: true },
    { id: 'doubaowork/person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash (0.08x)', provider: 'doubaowork', providerName: 'DoubaoWork (豆包工作)', isFree: true, isBuiltin: true },
    { id: 'doubaowork/person-deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro (0.46x)', provider: 'doubaowork', providerName: 'DoubaoWork (豆包工作)', isFree: false, isBuiltin: true },

    // Croli 已停止支持（v2.3.0 移除）

    // Meoo 秒悟（仅保留兼容网关实际支持模型）
    { id: 'meoo/qwen3.6-plus', name: 'Qwen 3.6 Plus (默认)', provider: 'meoo', providerName: 'Meoo (秒悟)', isFree: true, isBuiltin: true },
    { id: 'meoo/deepseek-v3.2', name: 'DeepSeek V3.2', provider: 'meoo', providerName: 'Meoo (秒悟)', isFree: true, isBuiltin: true },

    // ModelScope 魔搭社区
    { id: 'modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/deepseek-ai/DeepSeek-V4-Pro-0813', name: 'DeepSeek V4 Pro', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/ZhipuAI/GLM-5.3-Flash', name: 'GLM 5.3 Flash', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/ZhipuAI/GLM-5.1', name: 'GLM-5.1', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/Qwen/Qwen3.5-Plus', name: 'Qwen3.5 Plus', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/Qwen/Qwen3-Coder-Plus', name: 'Qwen3 Coder Plus', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/moonshotai/Kimi-K2.5', name: 'Kimi K2.5', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },
    { id: 'modelscope/MiniMax/MiniMax-M2.5', name: 'MiniMax M2.5', provider: 'modelscope', providerName: 'ModelScope (魔搭)', isFree: true, isBuiltin: true },

    // QwenWork（千问办公）
    { id: 'qwenwork/flash', name: '标准', provider: 'qwenwork', providerName: 'QwenWork (千问办公)', isFree: true, isBuiltin: true },
    { id: 'qwenwork/pro', name: '高级', provider: 'qwenwork', providerName: 'QwenWork (千问办公)', isFree: false, isBuiltin: true },
    { id: 'qwenwork/qwen3.8-max-preview', name: 'Qwen3.8-Max', provider: 'qwenwork', providerName: 'QwenWork (千问办公)', isFree: false, isBuiltin: true },

    // QwenWork Intl（千问办公国际版）
    { id: 'qwenwork-intl/qwork-auto', name: 'Standard｜Qwen3.8-Flash', provider: 'qwenwork-intl', providerName: 'QwenWork Intl (千问办公国际版)', isFree: false, isBuiltin: true },
    { id: 'qwenwork-intl/qwork-advanced', name: 'Pro', provider: 'qwenwork-intl', providerName: 'QwenWork Intl (千问办公国际版)', isFree: false, isBuiltin: true },
    { id: 'qwenwork-intl/qwork-ultimate', name: 'Flagship', provider: 'qwenwork-intl', providerName: 'QwenWork Intl (千问办公国际版)', isFree: false, isBuiltin: true },

    // Baidu Comate（文心快码）
    { id: 'comate/auto', name: 'Auto (文心快码默认)', provider: 'comate', providerName: 'Baidu Comate (文心快码)', isFree: true, isBuiltin: true },
    { id: 'comate/deepseek-v3.2', name: 'DeepSeek V3.2', provider: 'comate', providerName: 'Baidu Comate (文心快码)', isFree: true, isBuiltin: true },
    { id: 'comate/glm-5.3', name: 'GLM-5.3', provider: 'comate', providerName: 'Baidu Comate (文心快码)', isFree: true, isBuiltin: true },

    // 妙手 CatPaw（美团）
    { id: 'catpaw/longcat-2.0', name: 'LongCat-2.0 (限时免费)', provider: 'catpaw', providerName: '妙手 CatPaw (美团)', isFree: true, isBuiltin: true },
    { id: 'catpaw/glm-5.3-flashx', name: 'GLM-5.3-FlashX', provider: 'catpaw', providerName: '妙手 CatPaw (美团)', isFree: false, isBuiltin: true },
    { id: 'catpaw/deepseek-v4-flash', name: 'DeepSeek-V4-Flash', provider: 'catpaw', providerName: '妙手 CatPaw (美团)', isFree: false, isBuiltin: true },
    { id: 'catpaw/minimax-m3', name: 'MiniMax-M3', provider: 'catpaw', providerName: '妙手 CatPaw (美团)', isFree: false, isBuiltin: true },
    { id: 'catpaw/kimi-k3', name: 'Kimi-K3', provider: 'catpaw', providerName: '妙手 CatPaw (美团)', isFree: false, isBuiltin: true },

    // AStudio（讯飞星辰）
    { id: 'astudio/spark-x2.6-4b', name: 'Spark-X2.6-Lite', provider: 'astudio', providerName: 'AStudio (讯飞星辰)', isFree: true, isBuiltin: true },
    { id: 'astudio/xdeepseek-flash-in', name: 'DeepSeek-V4.1-Flash', provider: 'astudio', providerName: 'AStudio (讯飞星辰)', isFree: false, isBuiltin: true },
    { id: 'astudio/zhipu/glm-5.4', name: 'GLM-5.4', provider: 'astudio', providerName: 'AStudio (讯飞星辰)', isFree: false, isBuiltin: true },
    { id: 'astudio/zhipu/glm-5.3-flash', name: 'GLM-5.3-Flash', provider: 'astudio', providerName: 'AStudio (讯飞星辰)', isFree: false, isBuiltin: true },
    { id: 'astudio/moonshot/kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', provider: 'astudio', providerName: 'AStudio (讯飞星辰)', isFree: false, isBuiltin: true },

    // BAILU（白鹿 AI）
    { id: 'bailucode/bailu-2.9-preview', name: 'BAILU 2.9 Preview', provider: 'bailucode', providerName: 'BAILU (白鹿)', isFree: true, isBuiltin: true },
    { id: 'bailucode/bailu-2.8', name: 'BAILU 2.8', provider: 'bailucode', providerName: 'BAILU (白鹿)', isFree: true, isBuiltin: true },
    { id: 'bailucode/bailu-2.7', name: 'BAILU 2.7', provider: 'bailucode', providerName: 'BAILU (白鹿)', isFree: true, isBuiltin: true },
    { id: 'bailucode/yuyu-air', name: 'Yuyu Air', provider: 'bailucode', providerName: 'BAILU (白鹿)', isFree: true, isBuiltin: true },
  ]
}
