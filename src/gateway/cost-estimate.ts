/**
 * 费用估算：把 token 用量 × 供应商倍率换算成「相对费用」。
 *
 * ## ⚠️⚠️ 这不是「钱」，是**无量纲的相对值**
 *
 * 本模块刻意**不**输出货币金额，原因有三，每条都是硬约束：
 *
 * 1. **各家的 `priceFactor` 不是同一个基准**。它来自上游各自的目录字段
 *    （Qoder 的 `creditsFactor`、buddy 的倍率、LobsterAI 的 `priceFactor`），
 *    参考实现与我们都只把它当**同一家内部**的相对权重用。
 *    跨供应商相加在数学上没有意义 —— 那正是本项目
 *    面板用量页只统计 token / 请求数、不给出跨供应商「积分总额」的原因。
 * 2. **没有权威单价**。真换算成钱必须知道每家的「积分→人民币」汇率，
 *    而那个汇率会变、且不是所有家都公开。
 * 3. **`priceFactor` 可能是 `undefined`**，语义是「该家没提供」
 *    （见 `src/providers/types.ts:120`）—— 它**不是** 0，也不是「免费」。
 *    把 undefined 当 0 会把「未知」算成「免费」，是最典型的静默算错。
 *
 * ⇒ 故本模块只回答一个问题：**「在这家内部，这段时间用了多少相对量」**，
 *    用于横向比较「哪个号用得凶」「这周比上周涨了多少」。
 *
 * @module src/gateway/cost-estimate.ts
 */

/** 一次推理的 token 用量（与 `src/pool/state.ts` 的 `TokenUsage` 同形）。 */
export interface CostUsage {
  input: number
  output: number
}

/**
 * 估算结果。
 *
 * `amount` 是**相对费用**（token × 倍率），不是钱。
 */
export interface CostEstimate {
  /** 相对费用。`undefined` 表示**无法估算**（缺倍率或缺用量）。 */
  amount: number | undefined
  /** 相对费用是否可比（false ⇒ 该家的倍率未知，不该拿去跟别家比）。 */
  comparable: boolean
  /** 人类可读的一句话说明，面板可直接渲染。 */
  note: string
}

/** 把任意值安全读成「有限的非负数」，否则 undefined。 */
function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number') return undefined
  if (!Number.isFinite(value)) return undefined
  if (value < 0) return undefined
  return value
}

/** 调用方已校验三个操作数。免费时避免先求和溢出，也统一 -0。 */
function costAmount(input: number, output: number, factor: number): number {
  return factor === 0 ? 0 : (input + output) * factor
}

/**
 * 估算一次/一段用量的相对费用。
 *
 * @param usage        token 用量（`input` / `output`）
 * @param priceFactor  供应商倍率；`undefined` = 该家没提供（**不是** 0）
 *
 * ## 判据（每一条都有对应的单测）
 *
 * | 情形 | amount | comparable | 为什么 |
 * |---|---|---|---|
 * | 倍率或用量缺失/非法 | `undefined` | `false` | 缺数据必须**如实说不知道**，不能当 0 |
 * | 倍率 = 0 | `0` | `true` | 0 是**合法值**（该家标注为免费），与「未知」不同 |
 * | 用量 = 0 | `0` | `true` | 真的没用，0 是对的 |
 * | 正常 | `(in+out)*factor` | `true` | |
 *
 * ⚠️ 「倍率 = 0」与「倍率未知」必须分开：前者是**免费**，后者是**不知道**。
 * 混为一谈会让面板把「查不到倍率的家」显示成「免费」，用户会以为白嫖。
 */
export function estimateCost(usage: CostUsage, priceFactor: number | undefined): CostEstimate {
  const input = finiteNonNegative(usage?.input)
  const output = finiteNonNegative(usage?.output)
  const factor = finiteNonNegative(priceFactor)

  // ⚠️ 倍率未知 ⇒ 不估算（undefined 不是 0）
  if (factor === undefined) {
    return {
      amount: undefined,
      comparable: false,
      note: '该供应商未提供计费倍率，无法估算（这不等于免费）',
    }
  }
  // ⚠️ 用量本身非法 ⇒ 不估算（NaN 参与任何比较都是 false，会静默算错）
  if (input === undefined || output === undefined) {
    return {
      amount: undefined,
      comparable: false,
      note: '用量数据缺失或非法，无法估算',
    }
  }

  const amount = costAmount(input, output, factor)
  if (!Number.isFinite(amount)) {
    return { amount: undefined, comparable: false, note: '估算结果溢出，无法给出可信数字' }
  }
  return {
    amount,
    comparable: true,
    note: factor === 0 ? '该供应商标注为免费' : '',
  }
}

/** 汇总一组用量后的相对费用（按同一倍率）。 */
export interface CostSummary {
  input: number
  output: number
  amount: number | undefined
  comparable: boolean
  /** 参与汇总的条目数。 */
  entries: number
  /** 因缺倍率/缺用量而**未**计入的条目数。 */
  skipped: number
}

/**
 * 汇总多条用量。
 *
 * ⚠️ **只对同一家供应商有意义** —— 跨家相加没有数学意义（见模块头）。
 * 调用方必须自己保证「同一家」，本函数无法检查（`priceFactor` 是外部传入的）。
 *
 * ⚠️ 有 skipped 时 `comparable` 仍可为 true，但 `note` 风格的信息由调用方拼 —— 
 * 这里只如实给出 `skipped` 计数，**不隐瞒**有多少条目没算进去。
 */
export function summarizeCost(
  rows: ReadonlyArray<{ usage: CostUsage; priceFactor: number | undefined }>,
): CostSummary {
  let input = 0
  let output = 0
  let amount = 0
  let entries = 0
  let skipped = 0

  for (const { usage, priceFactor } of rows) {
    const i = finiteNonNegative(usage?.input)
    const o = finiteNonNegative(usage?.output)
    const factor = finiteNonNegative(priceFactor)
    if (i === undefined || o === undefined || factor === undefined) {
      skipped += 1
      continue
    }
    // 汇总不创建逐行的展示对象。无法表示的用量不计入，费用累计溢出则整组不可比。
    const cost = costAmount(i, o, factor)
    if (!Number.isFinite(cost) || !Number.isFinite(input + i) || !Number.isFinite(output + o)) {
      skipped += 1
      continue
    }
    input += i
    output += o
    amount += cost
    entries += 1
  }

  const comparable = entries > 0 && Number.isFinite(amount)
  return { input, output, amount: comparable ? amount : undefined, comparable, entries, skipped }
}

/** 单个模型的账本实测扣分速率样本。 */
export interface MeasuredModelCostRate {
  windows: number
  requests: number
  totalTokens: number
  deltaCredits: number
  creditsPer100M: number
}

/** 估算每消耗 1 亿 Token 的积分成本的输入参数。 */
export interface CreditsPer100MInput {
  provider: string
  modelId: string
  isFree?: boolean
  priceFactor?: number
  measuredByModel?: MeasuredModelCostRate
  /** 同厂商基于实测样本反算出的 `x1.0` 倍率基准（每 1 亿 Token 积分）。 */
  measuredProviderUnitRate?: number
}

/** 估算每消耗 1 亿 Token 的积分成本结果。 */
export interface CreditsPer100MEstimate {
  credits: number
  source: 'free' | 'measured' | 'calibrated' | 'reference'
  note: string
  samples?: number
}

/** 厂商缺实测样本时的参考基准（每 1 亿 Token @ x1.0 倍率）。 */
const REFERENCE_UNIT_RATE_BY_PROVIDER: Record<string, { rate: number; note: string }> = {
  buddy: {
    rate: 28_000,
    note: '按冷请求参考基准推算（高缓存 Agent 场景通常低至约 1/10），跑出真实扣分样本后自动校准',
  },
  workbuddy: {
    rate: 28_000,
    note: '按冷请求参考基准推算（高缓存 Agent 场景通常低至约 1/10），跑出真实扣分样本后自动校准',
  },
  raccoon: {
    rate: 10_000,
    note: '按商汤参考基准推算，跑出真实扣分样本后自动校准',
  },
}

const GENERIC_REFERENCE_UNIT_RATE = 10_000
const MIN_MEASURED_TOKENS = 50_000

/**
 * 估算某模型消耗 1 亿（100M）Token 的预计积分（纯函数，无量纲仅作同厂商或实测参考）。
 */
export function estimateCreditsPer100MTokens(
  input: CreditsPer100MInput,
): CreditsPer100MEstimate | undefined {
  const factor = finiteNonNegative(input.priceFactor)
  if (input.isFree === true || factor === 0) {
    return {
      credits: 0,
      source: 'free',
      note: '免费模型，消耗 1 亿 Token 预计 0 积分',
    }
  }

  const m = input.measuredByModel
  if (
    m !== undefined &&
    Number.isFinite(m.totalTokens) &&
    m.totalTokens >= MIN_MEASURED_TOKENS &&
    Number.isFinite(m.deltaCredits) &&
    m.deltaCredits > 0 &&
    Number.isFinite(m.creditsPer100M) && m.creditsPer100M >= 0 &&
    Number.isFinite(m.windows) && m.windows > 0 &&
    Number.isFinite(m.requests) && m.requests > 0
  ) {
    return {
      credits: m.creditsPer100M,
      source: 'measured',
      samples: m.windows,
      note: `基于近 30 天 ${m.windows} 个单模型扣分窗口实测（累计 ${m.requests} 次请求 / ${Math.round(m.totalTokens).toLocaleString('zh-CN')} Token 扣 ${Math.round(m.deltaCredits * 100) / 100} 分）`,
    }
  }

  if (factor !== undefined && factor > 0) {
    const unitRate = finiteNonNegative(input.measuredProviderUnitRate)
    if (unitRate !== undefined && unitRate > 0) {
      const credits = unitRate * factor
      if (!Number.isFinite(credits)) return undefined
      return {
        credits,
        source: 'calibrated',
        note: `按同厂商实测 x1.0 基准（约 ${Math.round(unitRate).toLocaleString('zh-CN')} 分/亿）× 倍率 ${factor} 推算`,
      }
    }

    const providerKey = input.provider.trim().toLowerCase()
    const ref = Object.hasOwn(REFERENCE_UNIT_RATE_BY_PROVIDER, providerKey)
      ? REFERENCE_UNIT_RATE_BY_PROVIDER[providerKey] : undefined
    const credits = (ref?.rate ?? GENERIC_REFERENCE_UNIT_RATE) * factor
    if (!Number.isFinite(credits)) return undefined
    if (ref !== undefined) {
      return {
        credits,
        source: 'reference',
        note: `${ref.note}（参考 x1.0=${ref.rate.toLocaleString('zh-CN')} × ${factor}）`,
      }
    }

    return {
      credits,
      source: 'reference',
      note: `通用参考（各家积分单位不同，跑出扣分记录后自动校准；参考 x1.0=${GENERIC_REFERENCE_UNIT_RATE.toLocaleString('zh-CN')} × ${factor}）`,
    }
  }

  return undefined
}
