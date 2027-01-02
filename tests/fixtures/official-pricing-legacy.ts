// v2.5.3 调用方可以继续使用原有字面量，查询和汇总的返回值仍可赋给旧类型。
import {
  lookupOfficialPrice, summarizeOfficialCost,
  type OfficialCostRow, type OfficialCostSummary, type OfficialModelPrice,
} from '../../web/src/lib/official-pricing.js'

const row: OfficialCostRow = { model: 'gpt-4o', inputTokens: 500, outputTokens: 900 }
const price: OfficialModelPrice = { label: 'GPT-4o', inputPer1M: 2.5, outputPer1M: 10 }
const summary: OfficialCostSummary = {
  totalUsd: 0, matchedModels: 0, totalModels: 0, coveredTokens: 0, totalTokens: 0, unmatchedModels: [],
}
export const prices: OfficialModelPrice[] = [price, lookupOfficialPrice(row.model)!]
export const summaries: OfficialCostSummary[] = [summary, summarizeOfficialCost([row])]
