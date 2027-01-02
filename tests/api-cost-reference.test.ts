import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'

import { readLocal, writeLocal } from '../web/src/lib/local-storage.ts'
import {
  estimateModelOfficialCostUsd, fmtOfficialMoney, lookupOfficialPrice, normalizeModelIdForPricing,
  PRICING_UPDATED_AT, summarizeOfficialCost, validExchangeRate,
} from '../web/src/lib/official-pricing.ts'

const row = { model: 'buddy/claude-sonnet-4-6', inputTokens: 1_000_000, outputTokens: 100_000 }
const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} ≠ ${expected}`)

test('独立挂牌的完整快照先查历史价，其余日期仍按同型号估算', () => {
  assert.equal(PRICING_UPDATED_AT, '2027-01')
  for (const model of ['gpt-4o-2024-05-13', 'buddy/GPT-4O-20240513', 'workbuddy:gpt-4o-240513',
    'openrouter/openai/gpt-4o-2024-05-13-global:free', 'gpt-4o@20240513']) {
    assert.equal(estimateModelOfficialCostUsd(model, 1_000_000, 1_000_000, 800_000), 20, model)
  }
  assert.equal(normalizeModelIdForPricing('gpt-4o-2024-05-13'), 'gpt-4o')
  assert.equal(estimateModelOfficialCostUsd('gpt-4o-2024-08-06', 1_000_000, 1_000_000), 12.5)
  for (const model of ['gpt-4o-custom-2024-05-13', 'gpt-4o-audio', 'claude-opus-4.7', 'mcp:gpt-4o-2024-05-13']) {
    assert.equal(lookupOfficialPrice(model), null)
  }
})

test('常用模型均有三项有限非负单价，缓存读取不贵于普通输入', () => {
  for (const [model, rate] of Object.entries({
    'claude-opus-4-6': 0.5, 'claude-haiku-4-5': 0.1, 'gpt-4.1': 0.5, 'gpt-4o': 1.25, o3: 0.5, 'o4-mini': 0.275,
    'gemini-3.8-flash-medium': 0.15, 'gemini-2.5-pro': 0.125, 'gemini-3-flash-preview': 0.03, 'deepseek-v4.1-flash-sg': 0.03,
    'glm-4.7': 0.11, 'glm-5.4': 0.26, 'glm-5.3-flashx': 0.075, 'glm-5.3-flash': 0.03,
    'qwen3-max': 0.12, 'qwen3-coder-plus': 0.1, 'MiniMax-M2.5': 0.06, 'kimi-k2': 0.15, 'kimi-k3.2-flash': 0.006,
  })) {
    const price = lookupOfficialPrice(model)
    assert.ok(price, model)
    assert.equal(price.cachedInputPer1M, rate, model)
    assert.ok(rate >= 0 && rate <= price.inputPer1M, model)
  }
})

test('按已覆盖输入拆出缓存，未收录模型仅影响覆盖率，排行按折后金额降序', () => {
  const total = summarizeOfficialCost([
    { ...row, cachedTokens: 500_000 },
    { model: 'gpt-4o', inputTokens: 1_000_000, outputTokens: 200_000, cachedTokens: 1_000_000 },
    { model: 'unknown', inputTokens: 500_000, outputTokens: 0, cachedTokens: 500_000 },
    { model: 'mcp:test', inputTokens: 0, outputTokens: 0 },
  ])
  assert.equal(total.coveredInputTokens, 2_000_000)
  assert.equal(total.coveredCachedTokens, 1_500_000)
  assert.equal(total.cacheHitRate, 0.75)
  assert.equal(total.coveredTokens, 2_300_000)
  assert.equal(total.totalTokens, 2_800_000)
  assert.deepEqual(total.unmatchedModels, ['unknown'])
  assert.deepEqual(total.modelBreakdown.map(r => r.model), ['gpt-4o', row.model])
  close(total.inputUsd, 1.5)
  close(total.cachedUsd, 1.4)
  close(total.outputUsd, 3.5)
  close(total.uncachedTotalUsd, 9)
  close(total.cacheSavedUsd, 2.6)
  close(total.totalUsd, 6.4)
  for (const m of total.modelBreakdown) {
    close(m.totalUsd + m.cacheSavedUsd, m.uncachedTotalUsd)
    close(m.totalUsd, m.inputUsd + m.cachedUsd + m.outputUsd)
    assert.equal(m.totalUsd, estimateModelOfficialCostUsd(m.model, m.inputTokens, m.outputTokens, m.cachedTokens))
  }
})

test('缺少、零或非法命中退回普通输入价，零输入与空窗口没有命中率', () => {
  for (const cachedTokens of [undefined, 0, -1, 0.5, Infinity, NaN, 1_000_001]) {
    const total = summarizeOfficialCost([{ ...row, cachedTokens }])
    assert.equal(total.totalUsd, 4.5)
    assert.equal(total.uncachedTotalUsd, 4.5)
    assert.equal(total.cacheSavedUsd, 0)
    assert.equal(total.coveredCachedTokens, 0)
  }
  assert.equal(summarizeOfficialCost([{ ...row, inputTokens: 0 }]).cacheHitRate, 0)
  assert.deepEqual(summarizeOfficialCost([{ ...row, model: 'unknown' }]).modelBreakdown, [])
  assert.equal(summarizeOfficialCost([]).cacheHitRate, 0)
})

test('汇率仅影响人民币，异常设置回退，保留极小金额', () => {
  for (const rate of [NaN, Infinity, -1, 0, 0.009, 100.01]) {
    assert.equal(validExchangeRate(rate), false)
    assert.equal(fmtOfficialMoney(1, 'cny', rate), '¥7.20')
  }
  assert.equal(fmtOfficialMoney(1, 'cny', 0.01), '¥0.01')
  assert.equal(fmtOfficialMoney(1, 'cny', 100), '¥100.00')
  assert.equal(fmtOfficialMoney(1, 'cny', 6.95), '¥6.95')
  assert.equal(fmtOfficialMoney(1, 'usd', 6.95), '$1.00')
  assert.equal(fmtOfficialMoney(0.001, 'cny', 6.95), '<¥0.01')
  assert.equal(fmtOfficialMoney(0.001, 'usd', 6.95), '<$0.01')
})

test('用量偏好在浏览器禁止访问或写满时保留内存值，恢复可写后继续持久化', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const denied = () => { throw new DOMException('访问受限', 'SecurityError') }
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: denied })
    assert.equal(readLocal('wb_official_price_currency'), null)
    writeLocal('wb_official_price_currency', 'cny')
    assert.equal(readLocal('wb_official_price_currency'), 'cny')
    writeLocal('wb_official_price_currency', null)
    assert.equal(readLocal('wb_official_price_currency'), null)
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: denied } })
    assert.equal(readLocal('wb_official_price_exchange_rate'), null)

    const stored = new Map([['wb_official_price_exchange_rate', '7.2']])
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem(key: string, value: string) { stored.set(key, value) },
      removeItem(key: string) { stored.delete(key) },
    }
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { ...storage, setItem() { throw new DOMException('配额不足', 'QuotaExceededError') } },
    })
    assert.equal(readLocal('wb_official_price_exchange_rate'), '7.2')
    writeLocal('wb_official_price_exchange_rate', '7.1')
    assert.equal(readLocal('wb_official_price_exchange_rate'), '7.1')

    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
    writeLocal('wb_official_price_currency', 'usd')
    writeLocal('wb_official_price_exchange_rate', '7.3')
    assert.equal(stored.get('wb_official_price_currency'), 'usd')
    assert.equal(stored.get('wb_official_price_exchange_rate'), '7.3')
    assert.equal(readLocal('wb_official_price_exchange_rate'), '7.3')
    writeLocal('wb_official_price_exchange_rate', null)
    assert.equal(stored.has('wb_official_price_exchange_rate'), false)
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('官网价类型可直接接收 v2.5.3 旧字面量，通过严格 TypeScript 编译', () => {
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc', '--strict', '--noEmit', '--skipLibCheck', '--noUncheckedIndexedAccess',
    '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', 'tests/fixtures/official-pricing-legacy.ts',
  ], { stdio: 'inherit' })
})

test('按十进制累加分项与多行金额，精确一美分和半美分边界正确展示', () => {
  const cent = { model: 'gpt-4o', inputTokens: 500, cachedTokens: 200, outputTokens: 900 }
  const half = { model: 'gpt-4o', inputTokens: 120_000, cachedTokens: 60_000, outputTokens: 87_000 }
  for (const [item, amount, formatted] of [[cent, 0.01, '$0.01'], [half, 1.095, '$1.10']] as const) {
    const { totalUsd, modelBreakdown } = summarizeOfficialCost([item])
    assert.equal(totalUsd, amount)
    assert.equal(modelBreakdown[0].totalUsd, amount)
    assert.equal(fmtOfficialMoney(totalUsd, 'usd'), formatted)
    const split = summarizeOfficialCost([
      { ...item, inputTokens: item.inputTokens - item.cachedTokens, cachedTokens: 0, outputTokens: 0 },
      { ...item, inputTokens: item.cachedTokens, outputTokens: 0 },
      { ...item, inputTokens: 0, cachedTokens: 0 },
    ])
    assert.equal(split.totalUsd, amount)
  }
  assert.equal(fmtOfficialMoney(0.009999999, 'usd'), '<$0.01')
  assert.equal(fmtOfficialMoney(1.094999999, 'usd'), '$1.09')
  assert.equal(fmtOfficialMoney(0.15, 'cny', 7.7), '¥1.16')
})
