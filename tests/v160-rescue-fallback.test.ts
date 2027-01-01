/**
 * v1.6.0 三大核心加固单测：
 * 1. `11-128` 三阶渐进内容抢救（split_system → strip_system → neutral_minimal）与 LRU/TTL 记忆缓存；
 * 2. 模型 `6004 / 14003` 逐级降级链（抽象别名过滤、前缀继承、防成环、3 跳上限、子 Key 白名单约束）；
 * 3. `invalid_grant` / `refresh_revoked` 不可续期诊断识别与状态流转。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  applyRescueStage,
  clearRescueCache,
  computeRescueFingerprint,
  getCachedRescueStage,
  hasRescueCacheEntries,
  invalidateRescueCache,
  nextRescueStages,
  setCachedRescueStage,
} from '../src/gateway/rescue.ts'
import {
  resolveNextFallbackModel,
  sanitizeModelFallbackMap,
} from '../src/gateway/model-fallback.ts'
import { isRefreshRevokedError } from '../src/upstream/auth.ts'
import { normalizeAccountState } from '../src/pool/state.ts'

test('11-128 三阶渐进抢救：split_system → strip_system → neutral_minimal 转换且不修改原请求体', () => {
  const original = {
    model: 'glm-5.4',
    messages: [
      { role: 'system', content: 'You are Claude Code.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'Fix bug' },
    ],
    tools: [{ type: 'function', function: { name: 'bash' } }],
    tool_choice: 'auto',
  }

  const s1 = applyRescueStage(original, 'split_system')
  assert.equal((s1.messages as Array<{ role: string }>)[0]?.role, 'user')
  assert.match(String((s1.messages as Array<{ content: string }>)[0]?.content), /Claude Code/)
  assert.equal(Array.isArray(s1.tools), true, 'split_system 保留 tools')

  const s2 = applyRescueStage(original, 'strip_system')
  assert.equal((s2.messages as Array<{ role: string }>).some((m) => m.role === 'system'), false)
  assert.equal((s2.messages as unknown[]).length, 3)

  const s3 = applyRescueStage(original, 'neutral_minimal')
  assert.equal((s3.messages as Array<{ role: string; content: string }>)[0]?.content, 'You are a helpful assistant.')
  assert.equal(s3.tools, undefined, 'neutral_minimal 移除 tools')
  assert.equal(s3.tool_choice, undefined)

  // 原对象完好无损
  assert.equal((original.messages as unknown[]).length, 4)
  assert.equal(original.tools.length, 1)
})

test('11-128 抢救记忆缓存：空态短路、命中读写、TTL 过期、失效与阶段推进', () => {
  clearRescueCache()
  assert.equal(hasRescueCacheEntries(), false)

  const fp = computeRescueFingerprint('global', 'glm-5.4', {
    messages: [{ role: 'system', content: 'sys-a' }],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
  })
  const now = 1_700_000_000_000
  setCachedRescueStage(fp, 'strip_system', now)
  assert.equal(hasRescueCacheEntries(), true)
  assert.equal(getCachedRescueStage(fp, now + 60_000), 'strip_system')
  // 超过 30 分钟自动过期
  assert.equal(getCachedRescueStage(fp, now + 31 * 60_000), undefined)

  setCachedRescueStage(fp, 'split_system', now)
  invalidateRescueCache(fp)
  assert.equal(getCachedRescueStage(fp, now), undefined)

  assert.deepEqual(nextRescueStages(undefined), ['split_system', 'strip_system', 'neutral_minimal'])
  assert.deepEqual(nextRescueStages('split_system'), ['strip_system', 'neutral_minimal'])
  assert.deepEqual(nextRescueStages('neutral_minimal'), [])
  clearRescueCache()
})

test('模型 6004 降级链：清洗抽象别名、继承前缀、防成环、3 跳上限与子 Key 白名单约束', () => {
  const clean = sanitizeModelFallbackMap({
    'glm-5.4': ['auto', 'glm-5.4', 'deepseek-v4.1-flash', 'glm-5.3-flash', 'deep-model'],
    'deepseek-v4.1-flash': ['glm-5.4', 'minimax-m3.1-flash'],
  })
  assert.deepEqual(clean['glm-5.4'], ['deepseek-v4.1-flash', 'glm-5.3-flash'])
  assert.deepEqual(clean['deepseek-v4.1-flash'], ['glm-5.4', 'minimax-m3.1-flash'])

  // 带前缀源模型命中裸名规则时，自动继承原前缀
  const visited = new Set<string>(['buddy/glm-5.4', 'glm-5.4'])
  const hop1 = resolveNextFallbackModel({
    currentModel: 'buddy/glm-5.4',
    fallbackMap: clean,
    visited,
  })
  assert.equal(hop1, 'buddy/deepseek-v4.1-flash')

  // 严格遵守子 Key 模型白名单（禁止越权降级到未授权的 deepseek-v4.1-flash，跳过改选白名单内的 glm-5.3-flash）
  const hopWithWhitelist = resolveNextFallbackModel({
    currentModel: 'buddy/glm-5.4',
    fallbackMap: clean,
    visited,
    allowedModels: ['glm-5.4', 'glm-5.3-flash'],
  })
  assert.equal(hopWithWhitelist, 'buddy/glm-5.3-flash')

  // 严防成环：deepseek-v4.1-flash 的第一候选 glm-5.4 已在 visited 中，自动跳过取 minimax-m3.1-flash
  visited.add('buddy/deepseek-v4.1-flash')
  visited.add('deepseek-v4.1-flash')
  const hop2 = resolveNextFallbackModel({
    currentModel: 'buddy/deepseek-v4.1-flash',
    fallbackMap: clean,
    visited,
  })
  assert.equal(hop2, 'buddy/minimax-m3.1-flash')
})

test('invalid_grant / refresh_revoked 不可续期诊断识别与状态归一化保留', () => {
  assert.equal(isRefreshRevokedError(new Error('invalid_grant: refresh token revoked')), true)
  assert.equal(isRefreshRevokedError(new Error('refresh_revoked: refreshToken 已被吊销')), true)
  assert.equal(isRefreshRevokedError(new Error('network timeout 504')), false)

  const st = normalizeAccountState({
    uid: 'u-revoked',
    realm: 'cn',
    needsRelogin: true,
    reloginReason: 'refresh_revoked',
    nonRenewable: true,
    refreshRevoked: true,
  })
  assert.equal(st.needsRelogin, true)
  assert.equal(st.nonRenewable, true)
  assert.equal(st.refreshRevoked, true)
})

test('CN_UPSTREAM_PROXY 分流域名判定与代理 URL 脱敏', async () => {
  const { isCnUpstreamHost, redactProxyUrl } = await import('../src/server/cn-proxy.ts')
  assert.equal(isCnUpstreamHost('www.workbuddy.cn'), true)
  assert.equal(isCnUpstreamHost('copilot.tencent.com'), true)
  assert.equal(isCnUpstreamHost('www.codebuddy.cn'), true)
  assert.equal(isCnUpstreamHost('xiaohuanxiong.com'), true, '商汤小浣熊须走国内出口')
  assert.equal(isCnUpstreamHost('www.doubao.com'), true, '字节豆包须走国内出口')
  assert.equal(isCnUpstreamHost('accounts.doubao.com'), true, '字节豆包登录域须走国内出口')
  assert.equal(isCnUpstreamHost('evil-doubao.com'), false, '伪造后缀绝不走国内出口代理')
  assert.equal(isCnUpstreamHost('www.workbuddy.ai'), false, '国际版绝不走国内出口代理')
  assert.equal(isCnUpstreamHost('127.0.0.1'), false, '本机回环绝不走代理')
  assert.equal(redactProxyUrl('http://user:secret@127.0.0.1:18118'), 'http://user:***@127.0.0.1:18118')
  assert.equal(redactProxyUrl('http://127.0.0.1:18118'), 'http://127.0.0.1:18118')
})
