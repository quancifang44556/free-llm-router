/** 仅使用合成样本和模拟上游，防止真实凭据进入测试、日志或数据库。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { afterEach, test, type TestContext } from 'node:test'
import {
  createGatewayHookPipeline,
  GATEWAY_HOOK_ORDER,
  listGatewayHooks,
  runOutboundHooks,
  setGatewayMiddlewareConfigCache,
} from '../src/gateway/hook-pipeline.js'
import { defaultGatewayMiddlewareConfig } from '../src/gateway/middleware.js'
import { applyCorsHeaders, withSecretAlert } from '../src/gateway/http.js'
import {
  beginSecretAlertRequest,
  clearLocalSecretAlertStats,
  defaultSecretAlertConfig,
  finishSecretAlertRequest,
  getLocalSecretAlertStats,
  inheritSecretAlertRequest,
  parseSecretAlertConfig,
  readSecretAlertConfig,
  scanSecrets,
  SECRET_ALERT_HEADER,
  SECRET_ALERT_KINDS,
  secretAlertScope,
  setSecretAlertConfigCache,
} from '../src/gateway/secret-alert.js'
import worker, { resetRuntimeConfigCaches } from '../src/index.js'
import { createAccountState } from '../src/pool/state.js'
import { createNodeRuntime } from '../src/server/env.js'
import { normalizeSecretAlertAllowlist, secretAlertForm } from '../web/src/lib/secret-alert-form.js'
import { secretAlertCache, secretAlertQuery, type SecretAlertResponse } from '../web/src/lib/secret-alert-query.js'

const active = { ...defaultSecretAlertConfig(), enabled: true }
const suffix = 'k7G2s9H4'.repeat(4) + 'j3aE'
const providerKey = 'sk-proj-' + suffix
const pem = ['-----BEGIN', 'EC PRIVATE KEY-----'].join(' ')
const password = 'm4n!fe5t-7'
const url = `postgresql://dev:${password}@db.internal`
const jwt = [btoa('{"alg":"HS256","typ":"JWT"}'), btoa('{"sub":"1234567890"}').replace(/=/g, ''), suffix].join('.')
const alternateJwt = jwt.replace('k7G2', 'k7G3')
const bodyJwt = jwt.replace('k7G2', 'k7G4')
const combined = [pem, providerKey, jwt, url].join('\n')
const context = { config: defaultGatewayMiddlewareConfig(), providerId: 'buddy', model: 'glm-5.3', secretAlert: active }
const adminPath = '/admin/config/secret-alert'

function assertRedacted(value: unknown) {
  const serialized = JSON.stringify(value)
  for (const token of [providerKey, suffix, pem, password, url, jwt, alternateJwt, bodyJwt, 'db.internal']) {
    assert.equal(serialized.includes(token), false, '摘要中出现了敏感原文')
  }
}

function captureWarnings(t: TestContext) {
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args) })
  return warnings
}

function assertOneAlert(warnings: unknown[][], count = 1) {
  const alerts = warnings.filter(([message]) => String(message).startsWith('[机密告警]'))
  assert.equal(alerts.length, 1)
  assert.equal((alerts[0]![1] as { count: number }).count, count)
  const stats = getLocalSecretAlertStats()
  assert.equal(stats.total, count)
  assert.equal(stats.recentAlerts.length, count)
  assertRedacted([warnings, stats])
}

// 仅在本次测试的中间件内存缓存中设置两个不同的合成提示词。
function useDistinctPrompts(env: ReturnType<typeof runtime>['env'], a: string, b: string) {
  assert.ok(jwt !== alternateJwt && jwt.length === alternateJwt.length && jwt.length === bodyJwt.length)
  setGatewayMiddlewareConfigCache(env, {
    ...defaultGatewayMiddlewareConfig(), enabled: true,
    systemPrompt: { enabled: true, rules: [
      { model: a, mode: 'replace', prompt: jwt },
      { model: b, mode: 'replace', prompt: alternateJwt },
    ] },
  })
}

function assertJwtAlerts(response: Response, warnings: unknown[][], count: number) {
  assert.equal(response.headers.get(SECRET_ALERT_HEADER), 'jwt')
  assertOneAlert(warnings, count)
  const stats = getLocalSecretAlertStats()
  assert.equal(stats.byKind.jwt, count)
  for (const alert of stats.recentAlerts) {
    assert.deepEqual(Object.keys(alert).sort(), ['kind', 'length', 'model', 'path', 'preview', 'provider', 'timestamp'])
    assert.equal(alert.preview, '…')
    assert.equal(alert.length, jwt.length)
  }
  const log = warnings.find(([msg]) => String(msg).startsWith('[机密告警]'))!
  assert.deepEqual(Object.keys(log[1] as object).sort(), ['count', 'kinds', 'model', 'provider'])
  assertRedacted([...response.headers])
}

function barrier() {
  let release!: () => void
  const ready = new Promise<void>((resolve) => { release = resolve })
  return { ready, release }
}

afterEach(() => {
  clearLocalSecretAlertStats()
  resetRuntimeConfigCaches()
})

test('检测模块仅用标准接口，源码中无服务端专有依赖', () => {
  const source = readFileSync('src/gateway/secret-alert.ts', 'utf8')
  assert.doesNotMatch(source, /node:|\bBuffer\b|process\.env/)
})

test('面板准确区分内存统计和部署环境日志，保存、恢复、清空均接入查询取消', () => {
  const card = readFileSync('web/src/components/SecretAlertCard.tsx', 'utf8')
  assert.ok(card.includes('统计与最近告警仅保存在当前实例内存（绝不存储敏感原文），脱敏运行日志由部署环境管理'))
  assert.doesNotMatch(card, /告警不落盘/)
  assert.match(card, /if \(patch && !busy\) save\.mutate\(patch,/)
  assert.match(card, /type="submit" disabled=\{!patch\}/)
  assert.doesNotMatch(card, /edit\(\{ \.\.\.config/)
  assert.match(card, /syncPending.*warning/)
  const source = readFileSync('web/src/lib/config.ts', 'utf8')
  const hooks = source.slice(source.indexOf('export function useSecretAlertConfig'), source.indexOf('export function previewSecretAlert'))
  assert.match(hooks, /useQuery\(secretAlertQuery\)/)
  assert.equal(hooks.match(/onMutate: cache\.cancel/g)?.length, 2)
  assert.equal(hooks.match(/await cache\.update\(res\)/g)?.length, 2)
})

test('撤销开关和规则后不发送空补丁，保留单条规则的净变化', () => {
  const base = defaultSecretAlertConfig()
  const value = structuredClone(base)
  const form = () => secretAlertForm(base, { base, value })
  assert.equal(secretAlertForm(base).patch, undefined)
  value.enabled = true
  value.responseHeader = false
  value.rules.providerKey = false
  assert.deepEqual(form().patch, { enabled: true, responseHeader: false, rules: { providerKey: false } })
  value.enabled = false
  value.responseHeader = true
  value.rules.providerKey = true
  assert.equal(form().patch, undefined)
  value.rules.jwt = false
  assert.deepEqual(form().patch, { rules: { jwt: false } })
  value.rules.jwt = true
  assert.equal(form().patch, undefined)
})

test('白名单保留编辑空行，比较与提交均使用后端相同的规范化规则', () => {
  const base = { ...active, allowlist: ['sk-proj-dev-*', 'hf_demo*'] }
  const value = structuredClone(base)
  const form = () => secretAlertForm(base, { base, value })
  value.allowlist = [' ', '', ' sk-proj-dev-*** ', 'hf_demo*  ', 'hf_demo**', '']
  assert.deepEqual(form().config.allowlist, value.allowlist)
  assert.equal(form().patch, undefined)
  assert.deepEqual(normalizeSecretAlertAllowlist(value.allowlist), parseSecretAlertConfig(value).allowlist)
  value.allowlist.push('  repo-**  ')
  assert.deepEqual(form().patch, { allowlist: [...base.allowlist, 'repo-*'] })
  value.allowlist = [' ', '']
  assert.deepEqual(form().patch, { allowlist: [] })
  assert.equal(secretAlertForm(active, { base: active, value }).patch, undefined)
  value.allowlist = [...base.allowlist, '  ']
  assert.equal(form().patch, undefined)
})

test('另一窗口保存后，已撤销的开关、规则和白名单不会随本地单规则更新写回', async (t) => {
  const { call, cn, global } = runtime(t)
  const base = defaultSecretAlertConfig()
  const value = { ...base, rules: { ...base.rules, jwt: false }, allowlist: ['  ', ''] }
  const draft = { base, value }
  const other = { enabled: true, responseHeader: false, rules: { providerKey: false }, allowlist: ['hf_demo*'] }
  const remote = await (await call('PUT', adminPath, other)).json() as any
  const updated = secretAlertForm(remote.config, draft)
  const expected = { ...remote.config, rules: { ...remote.config.rules, jwt: false } }
  assert.deepEqual(updated.config, expected)
  assert.deepEqual(updated.patch, { rules: { jwt: false } })
  const stale = secretAlertForm(base, draft)
  assert.deepEqual(stale.patch, updated.patch)
  assert.equal((await call('PUT', adminPath, stale.patch)).status, 200)
  assert.deepEqual(await cn.getSecretAlertConfig(), expected)
  assert.deepEqual(await global.getSecretAlertConfig(), expected)
  assert.equal(secretAlertForm(expected, draft).patch, undefined)
})

test('面板变更前和变更中发起的旧查询均被取消，迟到结果不能回退配置或恢复已清空统计', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => '' } })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const stats = getLocalSecretAlertStats()
  const old = { revision: 1, syncPending: false, config: defaultSecretAlertConfig(), stats: { ...stats, total: 3 } }
  const saved = { ...old, revision: 2, config: active }
  let data = old
  let pending: AbortController | undefined
  const client = {
    getQueryData: () => data,
    setQueryData(_key: unknown, update: (prev: SecretAlertResponse) => SecretAlertResponse) { data = update(data) },
    async cancelQueries(filter: unknown) {
      assert.deepEqual(filter, { queryKey: ['secret-alert'], exact: true })
      pending?.abort()
    },
  }
  const cache = secretAlertCache(client as never)
  const complete = barrier()
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_path, init: RequestInit) => {
    signals.push(init.signal!)
    await complete.ready
    // 即使传输层无视取消，旧结果也不应进入缓存。
    return Response.json(old)
  })
  function get() {
    pending = new AbortController()
    return secretAlertQuery.queryFn({ client, signal: pending.signal } as never)
  }
  const before = get()
  await cache.cancel()
  const focused = get()
  await cache.update(saved)
  assert.deepEqual(data, saved)
  const beforeClear = get()
  await cache.cancel()
  const duringClear = get()
  await cache.update({ stats })
  complete.release()
  const replies = await Promise.allSettled([before, focused, beforeClear, duringClear])
  assert.equal(signals.length, 4)
  assert.ok(signals.every((s) => s.aborted))
  assert.ok(replies.every((r) => r.status === 'rejected' && r.reason.name === 'AbortError'))
  assert.deepEqual(data, { ...saved, stats })
  await cache.update(old)
  assert.deepEqual(data, { ...saved, stats })
  assert.deepEqual(await get(), { ...saved, stats })
})

test('默认关闭且规则和响应头预设开启，关闭时不访问请求也不枚举钩子', () => {
  const off = defaultSecretAlertConfig()
  assert.equal(off.enabled, false)
  assert.equal(off.responseHeader, true)
  assert.deepEqual(Object.values(off.rules), [true, true, true, true])
  assert.deepEqual(off.allowlist, [])
  let reads = 0
  const body = new Proxy({ key: providerKey }, {
    get() { reads++; return providerKey },
    ownKeys() { reads++; return ['key'] },
  })
  const pipeline = createGatewayHookPipeline()
  pipeline.listOutbound = () => { throw new Error('不应遍历钩子') }
  assert.equal(runOutboundHooks(body, { ...context, secretAlert: off }, pipeline), body)
  assert.equal(scanSecrets(body, off).count, 0)
  assert.equal(reads, 0)
  assert.equal(getLocalSecretAlertStats().total, 0)
})

test('私钥块头覆盖常见算法、加密私钥与 PGP 私钥，不匹配公钥和证书', () => {
  for (const type of ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED ', 'PGP ']) {
    const header = `-----BEGIN ${type}PRIVATE KEY-----`
    const result = scanSecrets(header + '\n' + suffix, active)
    assert.equal(result.byKind.pemPrivateKey, 1)
    assert.equal(result.matches[0]!.length, header.length)
    assertRedacted(result)
  }
  assert.equal(scanSecrets('-----BEGIN PGP PRIVATE KEY BLOCK-----', active).count, 1)
  assert.equal(scanSecrets('-----BEGIN PUBLIC KEY-----\n-----BEGIN CERTIFICATE-----', active).count, 0)
})

test('机密告警按请求选择，并遵守管线注册、卸载、清空和恢复语义', () => {
  const pipeline = createGatewayHookPipeline({ includeBuiltins: false })
  assert.equal(pipeline.listOutbound(context).length, 0)
  pipeline.resetToBuiltins()
  assert.deepEqual(pipeline.listOutbound(context).map((hook) => hook.id),
    ['history-trim', 'system-prompt', 'param-override', 'secret-alert'])
  assert.equal(pipeline.listOutbound().length, 3)
  assert.equal(pipeline.hasCustomOutbound(), false)
  assert.equal(pipeline.unregister('secret-alert', 'outbound'), true)
  runOutboundHooks({ text: providerKey }, context, pipeline)
  assert.equal(getLocalSecretAlertStats().total, 0)
  pipeline.clear()
  assert.equal(pipeline.listOutbound(context).length, 0)
})

test('厂商密钥逐一校验前缀、长度、字符集及边界', () => {
  const samples = [
    ...['sk-proj-', 'sk-ant-', 'sk-live-', 'sk_live_', 'rk_live_', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'hf_']
      .map((prefix) => prefix + suffix),
    'github_pat_' + suffix + '_' + suffix,
    'glpat-' + suffix.slice(0, 17) + '_4D',
    ...Array.from('baprs', (kind) => 'xox' + kind + '-7521648316-' + suffix),
    'AIza' + suffix.slice(1),
    ...['AKIA', 'ASIA'].map((prefix) => prefix + suffix.slice(0, 16).toUpperCase()),
  ]
  for (const [i, token] of samples.entries()) {
    const result = scanSecrets(`const k = "${token}";`, active)
    assert.equal(result.byKind.providerKey, 1, `第 ${i + 1} 个厂商样本应命中`)
    assert.equal(result.matches[0]!.length, token.length)
    assert.ok(result.matches[0]!.preview.length <= 7)
    assert.ok(!JSON.stringify(result).includes(token))
    assert.equal(scanSecrets('notAKey' + token, active).count, 0)
  }
  assert.equal(scanSecrets(samples.join(', '), active).count, samples.length)
})

test('普通代码、公开示例、非法字符、长度不符和占位密钥不告警', () => {
  const nonSecrets = [
    'const API_KEY = process.env.KEY; // 使用 sk-proj- 或 ghp_ 前缀',
    'alice@company.net https://alice@host:8181 user:word@example.org',
    'sk-' + suffix, 'sk-proj-abc123', 'sk-ant-' + 'x'.repeat(50), 'ghp_' + '0'.repeat(32),
    ...['your_key', 'your_api_key', 'example', 'placeholder', 'xxxx', 'changeme'].map((s) => 'sk-live-' + s + suffix),
    'ghp_' + suffix + '_', 'hf_short', 'glpat-12345', 'xoxc-' + suffix,
    'AIza' + suffix, 'AIza' + suffix.slice(2), 'AKIAIOSFODNN7EXAMPLE',
    'ASIA' + suffix.slice(0, 16), 'AKIA' + suffix.slice(0, 17).toUpperCase(),
  ]
  assert.equal(scanSecrets(nonSecrets.join('\n'), active).count, 0)
})

test('三段 JWT 校验头部、有效签名长度与占位符', () => {
  assert.equal(scanSecrets(`Authorization: Bearer ${jwt}`, active).byKind.jwt, 1)
  const [header, payload] = jwt.split('.')
  for (const text of [
    header + '.' + payload,
    header + '.' + payload + '.short',
    header + '.' + payload + '.xxxxxxxxxxxxxxxx',
    'eyJnotAValidHeader.' + payload + '.' + suffix,
    btoa('{"alg":"none"}').replace(/=/g, '') + '.' + payload + '.' + suffix,
  ]) assert.equal(scanSecrets(text, active).count, 0)
})

test('带密码的 URL 支持常见协议、编码和端口，过滤邮箱与文档占位', () => {
  for (const sample of [url, 'https://alice:q7%40w8@host.test:8080/a', 'redis://app:g47-c2@[::1]:6379']) {
    const result = scanSecrets(sample, active)
    assert.equal(result.byKind.urlCredentials, 1)
    assertRedacted(result)
  }
  for (const dummy of [
    'pass', 'password', 'pwd', 'secret', 'token', 'xxx', 'changeme', 'example', 'your_password',
    '${DB_PASSWORD}', '<password>', '****', '%3Cplaceholder%3E', '%24%7BPWD%7D', 'PASSWORD123',
  ]) {
    assert.equal(scanSecrets(`https://name:${dummy}@host.invalid`, active).count, 0)
  }
})

test('四条规则可独立关闭，通配符只按字面片段顺序匹配，忽略项不计入命中', () => {
  for (const kind of SECRET_ALERT_KINDS) {
    const config = parseSecretAlertConfig({ rules: { [kind]: false } }, active)
    const result = scanSecrets(combined, config)
    assert.equal(result.count, 3)
    assert.equal(result.byKind[kind], 0)
  }
  const config = parseSecretAlertConfig({ allowlist: [' sk-**-k7*E ', 'sk-*-k7*E', 'postgresql://*@db.*'] }, active)
  assert.deepEqual(config.allowlist, ['sk-*-k7*E', 'postgresql://*@db.*'])
  const result = scanSecrets(combined, config)
  assert.equal(result.count, 2)
  assert.deepEqual(result.matches.filter((m) => m.ignored).map((m) => m.kind), ['providerKey', 'urlCredentials'])
  assertRedacted(result)
  assert.equal(scanSecrets(combined, { ...active, allowlist: ['*'] }).count, 0)
  assert.equal(scanSecrets(providerKey, { ...active, allowlist: ['sk-.*', '*aE*k7*', 'sk-proj-*ae'] }).count, 1)
})

test('白名单严格限长限量，配置不能夹带机密或未知字段', () => {
  for (const patch of [
    null, [], { enabled: 'true' }, { responseHeader: 1 }, { rules: { jwt: 'false' } },
    { allowlist: 'a' }, { allowlist: [null] }, { allowlist: ['a'.repeat(129)] },
    { allowlist: Array(33).fill('a') }, { allowlist: ['a\nb'] },
    ...[providerKey, pem, jwt, url, 'postgresql://dev:' + password + '@*', '*:' + password + '@*', 'data:image/png;base64,' + providerKey]
      .map((s) => ({ enabled: false, allowlist: [s] })),
  ]) assert.throws(() => parseSecretAlertConfig(patch))
  const allowed = parseSecretAlertConfig({ allowlist: ['postgresql://dev:*@*'] }, active)
  assert.equal(scanSecrets(url, allowed).count, 0)
  const dirty = JSON.parse('{"__proto__":{"enabled":true},"rules":{"constructor":true}}')
  assert.deepEqual(parseSecretAlertConfig({ ...dirty, extra: providerKey }), defaultSecretAlertConfig())
})

test('不进入思考和签名字段，跳过图片、音视频及大段编码，仍可检查相邻文本', () => {
  const uri = 'data:image/png;base64,' + providerKey
  const media = {
    thinking: { content: combined },
    signature: combined,
    b64_json: providerKey,
    messages: [{ content: [
      { type: 'image_url', image_url: { url: uri } },
      { type: 'input_image', image_url: uri },
      { input_image: uri },
      { type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,' + providerKey } },
      { source: { type: 'base64', data: providerKey + 'a'.repeat(500_000) } },
      { text: '图片 ![内嵌](' + uri + ')' },
    ] }],
  }
  assert.equal(scanSecrets(media, active).count, 0)
  assert.equal(scanSecrets({ media, text: url }, active).count, 1)
  assert.equal(scanSecrets(`${providerKey} ${uri} ${jwt}`, active).count, 2)
  assert.equal(scanSecrets(`![图片](${uri})，${providerKey}`, active).count, 1)
  assert.equal(scanSecrets({ data: providerKey + 'a'.repeat(500_000), text: jwt }, active).count, 1)
  assert.equal(scanSecrets({ data: providerKey }, active).count, 1)
})

test('扫描限制覆盖多字段总字符、深层与超宽结构及高密度候选串', () => {
  for (const sample of [
    ['a'.repeat(131072), 'b'.repeat(131072), providerKey],
    ' '.repeat(262144 - 32) + providerKey,
    Array.from({ length: 30 }).reduce((nested) => ({ nested }), providerKey as unknown),
    [...Array(5000).fill(''), providerKey],
  ]) {
    const result = scanSecrets(sample, active)
    assert.equal(result.count, 0)
    assert.equal(result.truncated, true)
  }
  const crowded = scanSecrets((providerKey + ' ').repeat(2000), active)
  assert.ok(crowded.count > 0 && crowded.count <= 128)
  assert.equal(crowded.truncated, true)
  const manyMedia = scanSecrets('data:image/png;base64,QQ== '.repeat(5000) + providerKey, active)
  assert.equal(manyMedia.truncated, true)
  assert.equal(manyMedia.count, 0)
})

test('超宽数组不会预枚举所有键，非下标属性不能进入摘要', () => {
  const array = new Proxy(Object.assign(Array(100_000).fill(0), { [providerKey]: jwt }), {
    ownKeys() { throw new Error('数组不应预先枚举全部下标') },
  })
  array[0] = providerKey
  const result = scanSecrets(array, active)
  assert.equal(result.count, 1)
  assert.equal(result.matches[0]!.path, '$[0]')
  assertRedacted(result)
})

test('十万属性普通对象只按协议字段定向读取，未知对象安全截断且不触发键枚举', () => {
  const obj: Record<string, unknown> = {}
  for (let i = 0; i < 100_000; i++) obj['unknown_' + i] = i
  obj[providerKey] = combined
  let probes = 0
  const guarded = new Proxy(obj, {
    ownKeys() { throw new Error('不得预先枚举全部属性') },
    getOwnPropertyDescriptor(target, name) {
      probes++
      return Reflect.getOwnPropertyDescriptor(target, name)
    },
  })
  const unknown = scanSecrets(guarded, active)
  assert.equal(unknown.truncated, true)
  assert.equal(unknown.count, 0)
  assert.ok(probes > 0 && probes < 100)
  obj.messages = [{ role: 'user', content: providerKey }]
  obj.tools = [{ input_schema: { properties: { token: { default: jwt } } } }]
  obj.input = [{ type: 'tool_use', input: { nested: { api_key: providerKey, url } } }]
  const result = scanSecrets(guarded, active)
  assert.deepEqual(result.byKind, { pemPrivateKey: 0, providerKey: 2, jwt: 1, urlCredentials: 1 })
  assert.ok(probes < 200)
  assertRedacted(result)
  assert.equal(scanSecrets(obj, active).count, 4)
})

test('大量空对象共用属性探测上限，覆盖不同协议的文本、参数和输入字段', () => {
  let probes = 0
  const guarded = new Proxy({}, {
    getOwnPropertyDescriptor() { probes++; return undefined },
    ownKeys() { throw new Error('不得枚举') },
  })
  const limited = scanSecrets([...Array(3000).fill(guarded), providerKey], active)
  assert.ok(probes <= 32 * 1024)
  assert.equal(limited.truncated, true)
  assert.equal(limited.count, 0)
  const sample = {
    instructions: pem,
    input: [{ content: [{ type: 'input_text', text: providerKey }] }, { arguments: JSON.stringify({ custom: jwt }) }],
    messages: [{ content: [{ type: 'tool_use', input: { payload: { connection: '空', url } } }] }],
    signature: combined, thinking: { content: providerKey },
  }
  assert.equal(scanSecrets(sample, active).count, 4)
})

test('钩子按出站顺序观测，保持消息、系统提示、工具定义及参数引用和字节不变', (t) => {
  const warnings = captureWarnings(t)
  const args = `{ "key" : "${providerKey}", "line" : "a\\nb\\"c" }`
  const body = {
    system: [{ type: 'text', text: pem }],
    messages: [
      { role: 'system', content: jwt },
      { role: 'assistant', tool_calls: [{ type: 'function', function: { name: 'read', arguments: args } }] },
      { role: 'tool', content: '完成' },
    ],
    tools: [{ type: 'function', function: { name: 'read', parameters: { properties: { key: { description: url } } } } }],
  }
  const snapshot = structuredClone(body)
  const bytes = JSON.stringify(body)
  const refs = [body.system, body.messages, body.messages[1]!.tool_calls, body.tools, body.tools[0]!.function.parameters]
  const pipeline = createGatewayHookPipeline()
  const trace: string[] = []
  for (const order of [301, 299]) {
    pipeline.register({ phase: 'outbound', id: String(order), order, transform: (b) => { trace.push(String(order)); return b } })
  }
  const out = runOutboundHooks(body, {
    ...context, onSecretAlert: (kinds) => trace.push(kinds.join(',')),
  }, pipeline) as typeof body
  assert.deepEqual(trace, ['299', SECRET_ALERT_KINDS.join(','), '301'])
  assert.equal(GATEWAY_HOOK_ORDER.OUTBOUND_SECRET_ALERT, GATEWAY_HOOK_ORDER.OUTBOUND_PRIVACY_SLOT)
  assert.equal(listGatewayHooks().outbound.length, 3)
  assert.equal(out, body)
  for (const [i, ref] of [out.system, out.messages, out.messages[1]!.tool_calls, out.tools, out.tools[0]!.function.parameters].entries()) {
    assert.equal(ref, refs[i])
  }
  assert.deepEqual(out, snapshot)
  assert.equal(JSON.stringify(out), bytes)
  assert.equal(out.messages[1]!.tool_calls![0]!.function.arguments, args)
  const stats = getLocalSecretAlertStats()
  assert.equal(stats.total, 4)
  assert.equal(stats.byKind.providerKey, 1)
  assert.ok(stats.recentAlerts.some((r) => r.path === '$.messages[1].tool_calls[0].function.arguments'))
  assertRedacted(stats)
  assert.equal(warnings.length, 1)
  assertRedacted(warnings)
  assert.deepEqual(warnings[0]![1], { provider: 'buddy', model: 'glm-5.3', kinds: SECRET_ALERT_KINDS, count: 4 })
})

test('告警队列有界，快照独立，字段名与模型名不能夹带机密，白名单不告警', (t) => {
  const warnings = captureWarnings(t)
  const body = { metadata: combined, get [providerKey]() { throw new Error('不应读取自定义属性') } }
  assert.equal(runOutboundHooks(body, { ...context, secretAlert: { ...active, allowlist: ['*'] } }), body)
  assert.equal(warnings.length, 0)
  assert.equal(getLocalSecretAlertStats().total, 0)
  for (let i = 0; i < 20; i++) runOutboundHooks(body, { ...context, providerId: url, model: providerKey })
  const stats = getLocalSecretAlertStats()
  assert.equal(stats.total, 80)
  assert.equal(stats.recentAlerts.length, 50)
  assert.ok(stats.recentAlerts.every((a) => a.path === '$.*' && a.timestamp > 0))
  assertRedacted([warnings, stats])
  stats.recentAlerts[0]!.model = '篡改'
  assert.notEqual(getLocalSecretAlertStats().recentAlerts[0]!.model, '篡改')
  clearLocalSecretAlertStats()
  assert.deepEqual(getLocalSecretAlertStats().recentAlerts, [])
})

test('观测与回调异常始终放行且不向日志输出异常原文', (t) => {
  const warnings = captureWarnings(t)
  const throwing = { get content(): string { throw new Error(providerKey) } }
  assert.equal(runOutboundHooks(throwing, context), throwing)
  const body = { text: providerKey }
  assert.equal(runOutboundHooks(body, { ...context, onSecretAlert: () => { throw new Error(providerKey) } }), body)
  assert.equal(warnings.length, 1)
  assertRedacted(warnings)
})

test('进程缓存关闭时 60 秒、开启时 10 秒，重置后立即失效且运行时隔离', async () => {
  let reads = 0
  let enabled = false
  const pool = {
    async getSecretAlertConfig() {
      reads++
      return { ...active, enabled }
    },
  }
  const env = { ACCOUNT_POOL: { idFromName: (name: string) => name, get: () => pool } } as never
  assert.equal((await readSecretAlertConfig(env, 0)).enabled, false)
  enabled = true
  assert.equal((await readSecretAlertConfig(env, 59_999)).enabled, false)
  assert.equal(reads, 1)
  assert.equal((await readSecretAlertConfig(env, 60_000)).enabled, true)
  enabled = false
  assert.equal((await readSecretAlertConfig(env, 69_999)).enabled, true)
  assert.equal((await readSecretAlertConfig(env, 70_000)).enabled, false)
  assert.equal(reads, 3)
  resetRuntimeConfigCaches()
  await readSecretAlertConfig(env, 70_001)
  assert.equal(reads, 4)
  setSecretAlertConfigCache(env, active, 70_002)
  assert.equal((await readSecretAlertConfig(env, 70_003)).enabled, true)
  assert.equal((await readSecretAlertConfig({} as never, 70_004)).enabled, false)
})

test('首次读取异常只短暂兜底，重试时慢请求不会覆盖新保存的配置', async (t) => {
  const warnings = captureWarnings(t)
  let reads = 0
  let finish!: (config: typeof active) => void
  const pool = {
    async getSecretAlertConfig() {
      if (++reads === 1) throw new Error(providerKey)
      return new Promise<typeof active>((resolve) => { finish = resolve })
    },
  }
  const env = { ACCOUNT_POOL: { idFromName: () => 'cn', get: () => pool } } as never
  assert.deepEqual(await readSecretAlertConfig(env, 0), defaultSecretAlertConfig())
  assert.equal((await readSecretAlertConfig(env, 999)).enabled, false)
  assert.equal(reads, 1)
  const pending = readSecretAlertConfig(env, 1_000)
  assert.equal(reads, 2)
  setSecretAlertConfigCache(env, active, 1_001)
  finish(defaultSecretAlertConfig())
  await pending
  assert.equal((await readSecretAlertConfig(env, 1_002)).enabled, true)
  assert.equal(reads, 2)
  assertRedacted(warnings)
})

test('附加告警头不读取或替换响应流，重复处理跨域头仍只暴露一次', async () => {
  const origin = 'https://client.test'
  const request = new Request('https://gateway.test/v1/responses', { headers: { origin } })
  const bytes = 'data: 原始帧\r\n\r\ndata: [DONE]\r\n\r\n'
  const response = new Response(bytes)
  const stream = response.body
  assert.equal(withSecretAlert(response, 'jwt'), response)
  withSecretAlert(response, 'providerKey,jwt,' + providerKey)
  assert.equal(response.headers.get(SECRET_ALERT_HEADER), 'providerKey,jwt')
  assert.equal(response.body, stream)
  assert.equal(response.bodyUsed, false)
  const cors = applyCorsHeaders(applyCorsHeaders(response, request, [origin]), request, [origin])
  assert.equal(cors.headers.get('access-control-expose-headers')!.match(/X-FLR-Secret-Alert/gi)?.length, 1)
  assert.equal(await cors.text(), bytes)
})

test('冷缓存按命名空间合并并发读取，失败可重试，旧代和低版本不能覆盖新值', async () => {
  const blocked = barrier()
  let reads = 0
  const env = {
    ACCOUNT_POOL: {
      idFromName: () => 'cn',
      get: () => ({
        async getSecretAlertSnapshot() {
          const n = ++reads
          if (n === 1) throw new Error('暂不可用')
          if (n === 2) await blocked.ready
          return { revision: n, config: n === 2 ? active : defaultSecretAlertConfig() }
        },
      }),
    },
  }
  const batch = (now: number) => Promise.all(Array.from({ length: 10 }, () => readSecretAlertConfig(env as never, now)))
  const first = batch(0)
  assert.equal(reads, 1)
  assert.ok((await first).every((c) => !c.enabled))
  const old = batch(60_000)
  assert.equal(reads, 2)
  const other = { ACCOUNT_POOL: { ...env.ACCOUNT_POOL } }
  assert.equal((await readSecretAlertConfig(other as never, 60_001)).enabled, false)
  assert.equal(reads, 3)
  resetRuntimeConfigCaches()
  assert.ok((await batch(60_002)).every((c) => !c.enabled))
  assert.equal(reads, 4)
  blocked.release()
  await old
  setSecretAlertConfigCache(env as never, active, 60_003, 3)
  assert.equal((await readSecretAlertConfig(env as never, 60_004)).enabled, false)
  assert.equal(reads, 4)
  await batch(120_002)
  assert.equal(reads, 5)
})

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

test('十个等待者共享同一截止时间，到期直接放行，迟到旧读取不能回退新版本', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const resume = barrier()
  t.after(() => resume.release())
  let reads = 0
  const pool = {
    async getSecretAlertSnapshot() {
      if (++reads === 1) {
        await resume.ready
        return { config: defaultSecretAlertConfig(), revision: 1 }
      }
      return { config: active, revision: 2 }
    },
  }
  const env = { ACCOUNT_POOL: { idFromName: () => 'cn', get: () => pool } } as never
  const done: boolean[] = []
  const wait = () => readSecretAlertConfig(env).then((config) => { done.push(config.enabled) })
  const calls = Array.from({ length: 9 }, wait)
  t.mock.timers.tick(9_999)
  calls.push(wait())
  await flush()
  assert.equal(reads, 1)
  assert.equal(done.length, 0)
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(done, Array(10).fill(false))
  await Promise.all(calls)
  assert.deepEqual(await readSecretAlertConfig(env), active)
  assert.equal(reads, 2)
  resume.release()
  await flush()
  assert.deepEqual(await readSecretAlertConfig(env), active)
  assert.equal(reads, 2)
})

test('刷新超时沿用最近权威配置，旧读取的完成不能清除新批次的在途标记', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const older = barrier()
  const newer = barrier()
  t.after(() => { older.release(); newer.release() })
  let reads = 0
  const pool = {
    async getSecretAlertSnapshot() {
      const attempt = ++reads
      await (attempt === 1 ? older : newer).ready
      return { config: defaultSecretAlertConfig(), revision: attempt === 1 ? 2 : 4 }
    },
  }
  const env = { ACCOUNT_POOL: { idFromName: () => 'cn', get: () => pool } } as never
  setSecretAlertConfigCache(env, active, Date.now(), 3)
  t.mock.timers.tick(10_000)
  let timedOut: boolean | undefined
  const pending = readSecretAlertConfig(env).then((config) => { timedOut = config.enabled })
  t.mock.timers.tick(10_000)
  await flush()
  assert.equal(timedOut, true)
  await pending
  const next = readSecretAlertConfig(env)
  assert.equal(reads, 2)
  older.release()
  await flush()
  const joined = readSecretAlertConfig(env)
  assert.equal(reads, 2)
  newer.release()
  assert.ok((await Promise.all([next, joined])).every((config) => !config.enabled))
})

for (const fail of [false, true]) {
  const title = fail
    ? '超时旧回包不能续期同版本缓存，新批次失败后满一秒立即重试'
    : '超时旧回包不能提前唤醒新批次，后加入的请求也要等到新版本'
  test(title, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
    const older = barrier()
    const newer = barrier()
    t.after(() => { older.release(); newer.release() })
    let reads = 0
    const pool = {
      async getSecretAlertSnapshot() {
        const attempt = ++reads
        if (attempt === 1) {
          await older.ready
          return { config: defaultSecretAlertConfig(), revision: 3 }
        }
        if (attempt === 2) {
          await newer.ready
          if (fail) throw new Error('第二批读取失败')
        }
        return { config: active, revision: 4 }
      },
    }
    const env = { ACCOUNT_POOL: { idFromName: () => 'cn', get: () => pool } } as never
    const cached = defaultSecretAlertConfig()
    setSecretAlertConfigCache(env, cached, Date.now(), 3)
    t.mock.timers.tick(60_000)
    const first = readSecretAlertConfig(env)
    t.mock.timers.tick(10_000)
    assert.equal(await first, cached)

    let completed = 0
    const wait = () => readSecretAlertConfig(env).then((config) => {
      completed++
      return config
    })
    const second = wait()
    assert.equal(reads, 2)
    older.release()
    await flush()
    const joined = wait()
    await flush()
    assert.equal(reads, 2)
    if (!fail) assert.equal(completed, 0)
    newer.release()
    const results = await Promise.all([second, joined])
    if (fail) {
      assert.deepEqual(results, [cached, cached])
      t.mock.timers.tick(999)
      assert.deepEqual(await readSecretAlertConfig(env), cached)
      assert.equal(reads, 2)
      t.mock.timers.tick(1)
    } else {
      assert.deepEqual(results, [active, active])
    }
    assert.deepEqual(await readSecretAlertConfig(env), active)
    assert.equal(reads, fail ? 3 : 2)
  })
}

test('新的权威读取成功后立即唤醒早先等待者，不必等挂起的旧请求结束', async (t) => {
  const resume = barrier()
  t.after(() => resume.release())
  let reads = 0
  const pool = {
    async getSecretAlertSnapshot() {
      if (++reads === 1) {
        await resume.ready
        return { config: defaultSecretAlertConfig(), revision: 1 }
      }
      return { config: active, revision: 2 }
    },
  }
  const env = { ACCOUNT_POOL: { idFromName: () => 'cn', get: () => pool } } as never
  let completed = 0
  const first = Array.from({ length: 10 }, () => readSecretAlertConfig(env, 0).then((config) => {
    completed++
    return config
  }))
  const second = readSecretAlertConfig(env, 10_001)
  assert.equal(reads, 2)
  assert.deepEqual(await second, active)
  await flush()
  assert.equal(completed, 10)
  resume.release()
  assert.ok((await Promise.all(first)).every((config) => config.enabled))
  assert.equal((await readSecretAlertConfig(env, 10_002)).enabled, true)
})

test('权威更新唤醒所有等待者并及时释放定时器，迟到异常不能覆盖缓存', async (t) => {
  const scheduled = t.mock.method(globalThis, 'setTimeout')
  const cleared = t.mock.method(globalThis, 'clearTimeout')
  const resume = barrier()
  t.after(() => resume.release())
  let reads = 0
  const pool = {
    async getSecretAlertSnapshot() {
      reads++
      await resume.ready
      throw new Error('暂不可用')
    },
  }
  const env = { ACCOUNT_POOL: { idFromName: () => 'cn', get: () => pool } } as never
  const done: boolean[] = []
  const waiting = Array.from({ length: 10 }, () => readSecretAlertConfig(env).then((config) => done.push(config.enabled)))
  assert.equal(reads, 1)
  setSecretAlertConfigCache(env, active, Date.now(), 2)
  await flush()
  assert.deepEqual(done, Array(10).fill(true))
  await Promise.all(waiting)
  const timers = scheduled.mock.calls.filter((c) => c.arguments[1] === 10_000)
  assert.ok(timers.length > 0)
  for (const timer of timers) assert.ok(cleared.mock.calls.some((c) => c.arguments[0] === timer.result))
  resume.release()
  await flush()
  assert.equal((await readSecretAlertConfig(env)).enabled, true)
  assert.equal(reads, 1)
})

function runtime(t: TestContext) {
  const { db, env } = createNodeRuntime(':memory:')
  env.API_KEY = 'local-test-admin-' + '42'.repeat(12)
  env.CORS_ORIGINS = 'https://client.test'
  const tasks: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => tasks.push(p), passThroughOnException() {} } as never
  const cn = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
  const global = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))
  t.after(async () => {
    await Promise.allSettled(tasks)
    db.close()
  })

  function call(method: string, path = adminPath, json?: unknown, key = env.API_KEY, extra: Record<string, string> = {}) {
    return worker.fetch(new Request('https://gateway.test' + path, {
      method,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}), ...extra },
      body: json === undefined ? undefined : JSON.stringify(json),
    }), env, ctx)
  }
  return { db, env, cn, global, call }
}

// 在分片外侧控制网络投递顺序，保留实际的存储、串行队列和管理端鉴权。
function interceptPool(
  t: TestContext, rt: ReturnType<typeof runtime>, realm: 'cn' | 'global',
  replacements: Partial<ReturnType<typeof runtime>['cn']>,
) {
  const ns = rt.env.ACCOUNT_POOL
  const original = ns.get.bind(ns)
  const stub = new Proxy(rt[realm], {
    get(target, key) {
      return Object.hasOwn(replacements, key) ? Reflect.get(replacements, key) : Reflect.get(target, key)
    },
  })
  t.mock.method(ns, 'get', (id: { name?: string }) => id.name === realm ? stub : original(id as never))
}

test('并发局部保存以主分片最新版本合并，连续五轮均保留两项更新', async (t) => {
  const { call, cn, global, env } = runtime(t)
  for (let i = 0; i < 5; i++) {
    const enabled = i % 2 === 0
    const replies = await Promise.all([
      call('PUT', adminPath, { enabled }),
      call('POST', adminPath, { rules: { jwt: !enabled } }),
    ])
    assert.deepEqual(replies.map((r) => r.status), [200, 200])
    const expected = { ...active, enabled, rules: { ...active.rules, jwt: !enabled } }
    const snapshot = { config: expected, revision: 2 * (i + 1) }
    assert.deepEqual(await cn.getSecretAlertSnapshot(), snapshot)
    assert.deepEqual(await global.getSecretAlertSnapshot(), snapshot)
    assert.deepEqual(await readSecretAlertConfig(env), expected)
  }
})

test('首次冷读失败与成功交错，旧格式权威版本零立即替代临时兜底', async (t) => {
  const rt = runtime(t)
  const { db, cn, env } = rt
  db.prepare("INSERT INTO system_kv (prefix,key,value) VALUES ('account_pool:cn', 'systemSecretAlertConfig', ?)")
    .run(JSON.stringify(active))
  const fail = barrier()
  const succeed = barrier()
  t.after(() => { fail.release(); succeed.release() })
  let reads = 0
  interceptPool(t, rt, 'cn', {
    async getSecretAlertSnapshot() {
      if (++reads === 1) {
        await fail.ready
        throw new Error('第一次读取失败')
      }
      await succeed.ready
      return cn.getSecretAlertSnapshot()
    },
  })
  const first = readSecretAlertConfig(env, 0)
  const second = readSecretAlertConfig(env, 10_001)
  assert.equal(reads, 2)
  fail.release()
  assert.deepEqual(await first, defaultSecretAlertConfig())
  succeed.release()
  assert.deepEqual(await second, active)
  assert.deepEqual(await cn.getSecretAlertSnapshot(), { revision: 0, config: active })
  assert.deepEqual(await readSecretAlertConfig(env, 10_002), active)
  assert.equal(reads, 2)
})

test('旧格式双分片分叉从版本零纠偏，镜像不能独立递增版本或回退', async (t) => {
  const { call, cn, global, db } = runtime(t)
  const put = db.prepare("INSERT INTO system_kv (prefix,key,value) VALUES (?, 'systemSecretAlertConfig', ?)")
  put.run('account_pool:cn', JSON.stringify(active))
  put.run('account_pool:global', JSON.stringify(defaultSecretAlertConfig()))
  const legacy = await (await call('GET')).json() as any
  assert.equal(legacy.revision, 0)
  assert.deepEqual(legacy.config, active)
  assert.deepEqual(await global.getSecretAlertSnapshot(), await cn.getSecretAlertSnapshot())
  await assert.rejects(global.setSecretAlertConfig({ enabled: false }))
  await assert.rejects(cn.writeSecretAlertConfig(active, 7))
  await assert.rejects(global.writeSecretAlertConfig(active, -1))
  assert.equal((await call('DELETE')).status, 200)
  await global.writeSecretAlertConfig(active, 0)
  await global.writeSecretAlertConfig(active, 1)
  assert.deepEqual(await global.getSecretAlertSnapshot(), { revision: 1, config: defaultSecretAlertConfig() })
})

test('主分片写入失败返回 503，不改镜像或现有缓存，也不泄露底层异常', async (t) => {
  const rt = runtime(t)
  const { call, env, global } = rt
  await call('PUT', adminPath, active)
  interceptPool(t, rt, 'cn', { async writeSecretAlertConfig() { throw new Error(providerKey) } })
  const res = await call('DELETE')
  assert.equal(res.status, 503)
  assertRedacted(await res.json())
  assert.deepEqual(await global.getSecretAlertSnapshot(), { revision: 1, config: active })
  assert.deepEqual(await readSecretAlertConfig(env), active)
})

for (const first of ['PUT', 'DELETE']) {
  test(`${first} 镜像投递迟到时，保存和重置都不能覆盖更新版本`, async (t) => {
    const rt = runtime(t)
    const { call, cn, global, env } = rt
    const arrived = barrier()
    const resume = barrier()
    interceptPool(t, rt, 'global', {
      async writeSecretAlertConfig(patch, revision) {
        if (revision === 1) {
          arrived.release()
          await resume.ready
        }
        return global.writeSecretAlertConfig(patch, revision)
      },
    })
    const save = () => call('PUT', adminPath, { enabled: true })
    const reset = () => call('DELETE')
    const pending = first === 'PUT' ? save() : reset()
    await arrived.ready
    const newer = await (first === 'PUT' ? reset() : save())
    resume.release()
    assert.equal(newer.status, 200)
    const older = await pending
    assert.equal(older.status, 200)
    const config = first === 'PUT' ? defaultSecretAlertConfig() : active
    const snapshot = { config, revision: 2 }
    assert.deepEqual(await cn.getSecretAlertSnapshot(), snapshot)
    assert.deepEqual(await global.getSecretAlertSnapshot(), snapshot)
    assert.deepEqual(await readSecretAlertConfig(env), config)
    assert.equal((await older.json() as any).revision, 2)
  })
}

test('镜像暂不可用返回 202，主配置和缓存立即一致，管理端读取或后续写入自动纠偏', async (t) => {
  const rt = runtime(t)
  const { env, cn, global, call } = rt
  let offline = true
  interceptPool(t, rt, 'global', {
    async writeSecretAlertConfig(patch, revision) {
      if (offline) throw new Error(providerKey)
      return global.writeSecretAlertConfig(patch, revision)
    },
  })
  const response = await call('PUT', adminPath, { enabled: true })
  assert.equal(response.status, 202)
  const accepted = await response.json() as any
  assert.equal(accepted.syncPending, true)
  assert.match(accepted.warning, /镜像暂未同步/)
  assertRedacted(accepted)
  assert.deepEqual(await readSecretAlertConfig(env), active)
  assert.equal((await cn.getSecretAlertSnapshot()).revision, 1)
  assert.equal((await global.getSecretAlertSnapshot()).revision, 0)
  assert.equal((await (await call('GET')).json() as any).syncPending, true)
  offline = false
  const repaired = await (await call('GET')).json() as any
  assert.equal(repaired.syncPending, false)
  assert.deepEqual(await global.getSecretAlertSnapshot(), { revision: 1, config: active })
  offline = true
  assert.equal((await call('DELETE')).status, 202)
  assert.deepEqual(await readSecretAlertConfig(env), defaultSecretAlertConfig())
  offline = false
  assert.equal((await call('POST', adminPath, { responseHeader: false })).status, 200)
  assert.deepEqual(await global.getSecretAlertSnapshot(), await cn.getSecretAlertSnapshot())
  assert.deepEqual(await global.getSecretAlertSnapshot(), {
    revision: 3, config: { ...defaultSecretAlertConfig(), responseHeader: false },
  })
})

test('旧镜像成功回执迟到，不能把未同步的新版本标为已同步', async (t) => {
  const rt = runtime(t)
  const { call, global, cn, env } = rt
  const arrived = barrier()
  const resume = barrier()
  let offline = true
  interceptPool(t, rt, 'global', {
    async writeSecretAlertConfig(patch, revision) {
      if (revision !== 1 && offline) throw new Error('暂不可用')
      const saved = await global.writeSecretAlertConfig(patch, revision)
      if (revision === 1) {
        arrived.release()
        await resume.ready
      }
      return saved
    },
  })
  const old = call('PUT', adminPath, active)
  await arrived.ready
  const reset = await call('DELETE')
  resume.release()
  assert.equal(reset.status, 202)
  const late = await old
  assert.equal(late.status, 202)
  const data = await late.json() as any
  assert.equal(data.revision, 2)
  assert.equal(data.syncPending, true)
  assert.deepEqual(data.config, defaultSecretAlertConfig())
  assert.deepEqual(await readSecretAlertConfig(env), data.config)
  offline = false
  assert.equal((await (await call('GET')).json() as any).syncPending, false)
  assert.deepEqual(await cn.getSecretAlertSnapshot(), await global.getSecretAlertSnapshot())
})

test('迟到的管理端 GET 与十个冷读均不能回退刚保存的版本', async (t) => {
  const rt = runtime(t)
  const { env, cn, global, call } = rt
  let reads = 0
  const arrived = barrier()
  const resume = barrier()
  interceptPool(t, rt, 'cn', {
    async getSecretAlertSnapshot() {
      const old = await cn.getSecretAlertSnapshot()
      if (++reads === 2) arrived.release()
      await resume.ready
      return old
    },
  })
  const pending = call('GET')
  const cold = Promise.all(Array.from({ length: 10 }, () => readSecretAlertConfig(env)))
  await arrived.ready
  assert.equal((await call('PUT', adminPath, { enabled: true })).status, 200)
  assert.deepEqual(await readSecretAlertConfig(env), active)
  // 不依赖镜像返回较新版本来掩盖主缓存的旧读回退。
  interceptPool(t, rt, 'global', { async writeSecretAlertConfig() { throw new Error('暂不可用') } })
  resume.release()
  assert.ok((await cold).every((config) => config.enabled))
  const late = await (await pending).json() as any
  assert.equal(late.revision, 1)
  assert.deepEqual(late.config, active)
  assert.deepEqual(await global.getSecretAlertSnapshot(), { config: active, revision: 1 })
  assert.deepEqual(await readSecretAlertConfig(env), active)
  assert.equal(reads, 2)
})

test('独立持久化键只保存配置，局部更新及重启不影响网关中间件，重置恢复默认', async () => {
  mkdirSync('.build', { recursive: true })
  const dir = mkdtempSync('.build/secret-alert-')
  const file = dir + '/test.db'
  try {
    const first = createNodeRuntime(file)
    try {
      const cn = first.env.ACCOUNT_POOL.get(first.env.ACCOUNT_POOL.idFromName('cn'))
      assert.deepEqual(await cn.getSecretAlertConfig(), defaultSecretAlertConfig())
      await cn.setGatewayMiddlewareConfig({ enabled: true })
      await cn.setSecretAlertConfig({ enabled: true, rules: { jwt: false }, extra: providerKey })
      const saved = await cn.setSecretAlertConfig({ rules: { pemPrivateKey: false }, allowlist: [' sk-dev-* '] })
      assert.equal(saved.enabled, true)
      assert.equal(saved.rules.jwt, false)
      const rows = first.db.prepare("SELECT value FROM system_kv WHERE key = 'systemSecretAlertConfig'").all()
      assert.equal(rows.length, 1)
      assertRedacted(rows)
      assert.deepEqual(JSON.parse(rows[0]!.value as string), { ...saved, revision: 2 })
      await assert.rejects(cn.setSecretAlertConfig({ allowlist: [providerKey] }))
    } finally {
      first.db.close()
    }
    const next = createNodeRuntime(file)
    try {
      const cn = next.env.ACCOUNT_POOL.get(next.env.ACCOUNT_POOL.idFromName('cn'))
      const config = await cn.getSecretAlertConfig()
      assert.equal((await cn.getSecretAlertSnapshot()).revision, 2)
      assert.equal(config.enabled, true)
      assert.equal(config.rules.pemPrivateKey, false)
      assert.deepEqual(config.allowlist, ['sk-dev-*'])
      assert.deepEqual(await cn.resetSecretAlertConfig(), defaultSecretAlertConfig())
      assert.equal((await cn.getSecretAlertSnapshot()).revision, 3)
      assert.equal((await cn.getGatewayMiddlewareConfig()).enabled, true)
    } finally {
      next.db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('所有管理接口仅允许主密钥，无凭据或无效凭据 401，真实子密钥 403', async (t) => {
  const { call } = runtime(t)
  const create = await call('POST', '/admin/apikeys', { name: '用于验证权限', limits: { models: ['*'] } })
  assert.equal(create.status, 200)
  const { key } = await create.json() as { key: string }
  assert.ok(key)
  for (const [method, suffix] of [
    ['GET', ''], ['POST', ''], ['PUT', ''], ['DELETE', ''], ['POST', '/test'], ['POST', '/stats/clear'],
  ] as const) {
    const path = adminPath + suffix
    assert.equal((await call(method, path, undefined, '')).status, 401)
    assert.equal((await call(method, path, undefined, key)).status, 403)
  }
  assert.equal((await call('GET', adminPath, undefined, 'invalid')).status, 401)
  const res = await call('GET', adminPath, undefined, undefined, { origin: 'https://client.test' })
  assert.equal(res.status, 200)
  assert.equal(res.headers.has('access-control-allow-origin'), false)
  assert.equal(res.headers.get('cache-control'), 'no-store')
})

test('管理端双分片同步，保存、按规则更新、恢复默认即时更新缓存', async (t) => {
  const { call, cn, global, env, db } = runtime(t)
  assert.equal((await readSecretAlertConfig(env)).enabled, false)
  const initial = await (await call('GET')).json() as any
  assert.deepEqual(initial.config, defaultSecretAlertConfig())
  assert.equal(initial.stats.total, 0)
  const put = await call('PUT', adminPath, { enabled: true, rules: { jwt: false }, allowlist: ['dev-*'], extra: providerKey })
  assert.equal(put.status, 200)
  const first = await put.json() as any
  assertRedacted(first)
  assert.deepEqual(first.config, await readSecretAlertConfig(env))
  assert.equal(first.config.enabled, true)
  assert.deepEqual(await global.getSecretAlertConfig(), first.config)
  const post = await call('POST', adminPath, { rules: { providerKey: false }, responseHeader: false })
  assert.equal(post.status, 200)
  const updated = await post.json() as any
  assert.equal(updated.config.rules.jwt, false)
  assert.equal(updated.config.rules.providerKey, false)
  assert.equal(updated.config.responseHeader, false)
  assert.deepEqual(updated.config.allowlist, ['dev-*'])
  assert.deepEqual(await readSecretAlertConfig(env), updated.config)
  assert.deepEqual(await cn.getSecretAlertConfig(), updated.config)
  assert.deepEqual(await global.getSecretAlertConfig(), updated.config)
  const rows = db.prepare("SELECT prefix, value FROM system_kv WHERE key = 'systemSecretAlertConfig' ORDER BY prefix").all()
  assert.deepEqual(rows.map((r) => r.prefix), ['account_pool:cn', 'account_pool:global'])
  assertRedacted(rows)
  assert.equal((await call('DELETE')).status, 200)
  for (const config of [await readSecretAlertConfig(env), await cn.getSecretAlertConfig(), await global.getSecretAlertConfig()]) {
    assert.deepEqual(config, defaultSecretAlertConfig())
  }
})

test('管理端拒绝非法配置、损坏的 JSON 及声明或实际超限的请求体，错误消息不含样本', async (t) => {
  const { call, cn, env } = runtime(t)
  for (const patch of [[], null, true, { enabled: 1 }, { rules: { jwt: 'false' } }, { allowlist: [url] }]) {
    const response = await call('PUT', adminPath, patch)
    assert.equal(response.status, 400)
    assertRedacted(await response.text())
  }
  for (const path of [adminPath, adminPath + '/test', adminPath + '/stats/clear']) {
    const broken = await worker.fetch(new Request('http://localhost' + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + env.API_KEY }, body: '{' + providerKey,
    }), env, {} as never)
    assert.equal(broken.status, 400)
    assertRedacted(await broken.text())
    const declared = await call('POST', path, {}, undefined, { 'content-length': '70000000' })
    assert.equal(declared.status, 413)
    const actual = await call('POST', path, { text: 'a'.repeat(1024 * 1024) })
    assert.equal(actual.status, 413)
  }
  assert.equal((await call('POST', adminPath + '/test', {})).status, 400)
  assert.equal((await call('POST', adminPath + '/test', { config: null, text: providerKey })).status, 400)
  assert.equal((await call('DELETE', adminPath, undefined, undefined, { 'content-length': '70000000' })).status, 413)
  assert.deepEqual(await cn.getSecretAlertConfig(), defaultSecretAlertConfig())
})

test('清空和恢复默认接受本地适配层的空流，保存和预览仍需合法正文', async (t) => {
  const { call, env, cn } = runtime(t)
  captureWarnings(t)
  await call('PUT', adminPath, active)
  runOutboundHooks({ text: providerKey }, context)
  for (const [method, suffix, status] of [
    ['PUT', '', 400], ['POST', '', 400], ['POST', '/test', 400],
    ['POST', '/stats/clear', 200], ['DELETE', '', 200],
  ] as const) {
    const request = new Request('http://localhost' + adminPath + suffix, {
      method, headers: { authorization: 'Bearer ' + env.API_KEY }, body: '',
    })
    assert.ok(request.body)
    assert.equal((await worker.fetch(request, env, {} as never)).status, status)
  }
  assert.equal(getLocalSecretAlertStats().total, 0)
  assert.deepEqual(await cn.getSecretAlertConfig(), defaultSecretAlertConfig())
})

test('预览接受文本及示例请求体，候选规则、当前白名单独立生效，不记录、不回显、不落库', async (t) => {
  const { call, db } = runtime(t)
  const warnings = captureWarnings(t)
  await call('PUT', adminPath, { allowlist: ['sk-proj-*'] })
  const test = await call('POST', adminPath + '/test', { text: combined })
  assert.equal(test.status, 200)
  const result = await test.json() as any
  assertRedacted(result)
  assert.equal(result.count, 3)
  assert.equal(result.matches.length, 4)
  assert.equal(result.matches.find((m: any) => m.kind === 'providerKey').ignored, true)
  assert.equal(result.byKind.providerKey, 0)
  const preview = await call('POST', adminPath + '/test', {
    body: { [providerKey]: combined, signature: combined },
    config: { rules: { pemPrivateKey: false }, allowlist: [] },
  })
  const candidate = await preview.json() as any
  assertRedacted(candidate)
  assert.equal(candidate.byKind.pemPrivateKey, 0)
  assert.equal(candidate.byKind.providerKey, 1)
  assert.equal(candidate.count, 3)
  assert.ok(candidate.matches.every((m: any) => m.length > m.preview.length && m.path === '$.*' && !m.ignored))
  assert.equal(warnings.length, 0)
  const live = await (await call('GET')).json() as any
  assert.equal(live.config.enabled, false)
  assert.deepEqual(live.config.allowlist, ['sk-proj-*'])
  assert.deepEqual(live.stats, getLocalSecretAlertStats())
  assert.equal(live.stats.total, 0)
  assertRedacted(db.prepare('SELECT key, value FROM system_kv').all())
})

test('管理端只能读取或清空本实例内存统计，清空不改配置', async (t) => {
  const { call, db } = runtime(t)
  captureWarnings(t)
  await call('PUT', adminPath, { enabled: true })
  runOutboundHooks({ messages: [combined] }, context)
  const live = await (await call('GET')).json() as any
  assertRedacted(live)
  assert.equal(live.stats.total, 4)
  assert.equal(live.stats.recentAlerts.length, 4)
  assertRedacted(db.prepare('SELECT key, value FROM system_kv').all())
  assert.equal(db.prepare("SELECT count(*) AS n FROM system_kv WHERE key LIKE '%SecretAlert%'").get()!.n, 2)
  const cleared = await call('POST', adminPath + '/stats/clear')
  assert.equal(cleared.status, 200)
  const snapshot = await (await call('GET')).json() as any
  assert.equal(snapshot.stats.total, 0)
  assert.equal(snapshot.stats.recentAlerts.length, 0)
  assert.equal(snapshot.config.enabled, true)
  assert.ok(Object.values(snapshot.stats.byKind).every((n) => n === 0))
})

test('预览按实际字节数决定是否检查任意字段，伪造较短的声明不能放开宽对象枚举', async (t) => {
  const { call } = runtime(t)
  const small = { 自定义: { [providerKey]: { 任意输入: combined, thinking: combined, signature: combined } } }
  const inspect = async (body: unknown) => {
    const result = await call('POST', adminPath + '/test', { body }, undefined, { 'content-length': '1' })
    assert.equal(result.status, 200)
    const parsed = await result.json() as any
    assertRedacted(parsed)
    return parsed
  }
  const sample = await inspect(small)
  assert.equal(sample.count, 4)
  assert.ok(sample.matches.every((m: any) => m.path === '$.*.*.*'))
  const large = await inspect({ ...small, 无关正文: ' '.repeat(20_000), messages: [{ content: jwt }] })
  assert.equal(large.count, 1)
  assert.equal(large.byKind.jwt, 1)
  assert.equal(large.truncated, true)
  assert.equal(getLocalSecretAlertStats().total, 0)
})

async function mockGateway(t: TestContext, provider: 'buddy' | 'workbuddy' = 'buddy') {
  const rt = runtime(t)
  const { cn, global } = rt
  const realm = provider === 'buddy' ? 'cn' : 'global'
  const pool = realm === 'cn' ? cn : global
  const uid = 'secret-alert-test'
  const now = Date.now()
  const state = createAccountState({ provider, realm, uid, nickname: '测试账号' })
  state.credits = 500
  await pool.upsertAccount(state, now)
  await pool.putCredential(uid, {
    uid, realm, expiresAt: now + 86_400_000, accessToken: 'mock-access', refreshToken: 'mock-refresh',
    ...(realm === 'global' ? { extras: { realm, domain: 'https://www.workbuddy.ai' } } : {}),
  }, now)
  // 固定时钟与会话、响应 ID，使两次独立转发可以逐字节比较。
  t.mock.method(Date, 'now', () => now)
  t.mock.method(crypto, 'randomUUID', () => '11111111-2222-4333-8444-555555555555')
  t.mock.method(crypto, 'getRandomValues', (bytes: Uint8Array) => bytes.fill(123))
  const warnings = captureWarnings(t)
  const sent: string[] = []
  const upstream = [
    { delta: { role: 'assistant', content: '原样回复：' }, finish_reason: null },
    { delta: { content: '中文与符号 🚀' }, finish_reason: 'stop' },
  ].map((choice) => 'data: ' + JSON.stringify({
    id: 'chatcmpl-fixed', created: 1_700_000_001, model: 'glm-5.3', choices: [{ index: 0, ...choice }],
  }) + '\n\n').join('') + 'data: [DONE]\n\n'
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    sent.push(String(init?.body))
    const bytes = new TextEncoder().encode(upstream)
    const split = bytes.indexOf(0xe4) + 1
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split))
        controller.enqueue(bytes.slice(split))
        controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  })
  return { ...rt, warnings, sent, fetchMock }
}

for (const path of ['/v1/chat/completions', '/v1/responses']) {
  for (const stream of [false, true]) {
    test(`${path} ${stream ? '流式' : '非流式'}：上游载荷、响应字节不变，告警头按请求去重且遵循开关与跨域限制`, async (t) => {
      const { call, sent, warnings, db } = await mockGateway(t)
      const chat = path === '/v1/chat/completions'
      const args = JSON.stringify({ token: providerKey, special: '换行\n"引号"' })
      const tool = { name: 'read', description: '只读工具', parameters: { type: 'object', properties: { token: { type: 'string' } } } }
      const payload = {
        model: 'buddy/glm-5.3', stream,
        ...(chat ? {
          messages: [
            { role: 'system', content: pem },
            { role: 'user', content: providerKey },
            { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: args } }] },
            { role: 'tool', tool_call_id: 'c1', content: '完成' },
            { role: 'user', content: jwt + '\n' + url },
          ],
          tools: [{ type: 'function', function: tool }],
        } : {
          instructions: pem,
          input: [
            { role: 'user', content: providerKey },
            { type: 'function_call', call_id: 'c1', name: 'read', arguments: args },
            { type: 'function_call_output', call_id: 'c1', output: '完成' },
            { role: 'user', content: jwt + '\n' + url },
          ],
          tools: [{ type: 'function', ...tool }],
        }),
      }
      async function send(origin = 'https://client.test') {
        const response = await call('POST', path, payload, undefined, { origin })
        assert.equal(response.status, 200)
        assert.match(response.headers.get('content-type')!, stream ? /text\/event-stream/ : /application\/json/)
        assertRedacted([...response.headers])
        const body = await response.text()
        assert.ok(body.includes('原样回复') && body.includes('中文与符号 🚀'))
        if (stream) assert.ok(body.includes(chat ? 'data: [DONE]' : 'response.completed'))
        else assert.ok(JSON.parse(body)[chat ? 'choices' : 'output'].length)
        return { body, headers: response.headers }
      }
      const baseline = await send()
      assert.equal(baseline.headers.has(SECRET_ALERT_HEADER), false)
      assert.equal(getLocalSecretAlertStats().total, 0)
      assert.equal((await call('PUT', adminPath, active)).status, 200)
      const observed = await send()
      assert.equal(observed.headers.get(SECRET_ALERT_HEADER), SECRET_ALERT_KINDS.join(','))
      assert.equal(observed.headers.get('access-control-allow-origin'), 'https://client.test')
      assert.match(observed.headers.get('access-control-expose-headers')!, /X-FLR-Secret-Alert/i)
      assert.equal(observed.body, baseline.body)
      assert.equal(sent.length, 2)
      assert.ok(sent[1] === sent[0], '开关前后发往上游的请求字节必须一致')
      const forwarded = JSON.parse(sent[1]!)
      const toolCall = forwarded.messages.find((m: any) => m.tool_calls)?.tool_calls[0]
      assert.ok(toolCall.function.arguments === args)
      assert.ok(sent[1]!.includes(providerKey) && sent[1]!.includes(jwt) && sent[1]!.includes(url))
      const stats = getLocalSecretAlertStats()
      assert.equal(stats.total, 5)
      assert.equal(stats.byKind.providerKey, 2)
      assert.equal(stats.recentAlerts[0]!.provider, 'buddy')
      assertRedacted([stats, warnings])
      assertRedacted(db.prepare('SELECT key, value FROM system_kv').all())

      const denied = await send('https://other.test')
      assert.equal(denied.headers.has('access-control-expose-headers'), false)
      await call('POST', adminPath, { responseHeader: false })
      const noHeader = await send()
      assert.equal(noHeader.headers.has(SECRET_ALERT_HEADER), false)
      assert.doesNotMatch(noHeader.headers.get('access-control-expose-headers')!, /X-FLR-Secret-Alert/i)
      assert.equal(noHeader.body, baseline.body)
      assert.equal(getLocalSecretAlertStats().total, 15)
      await call('POST', adminPath, { responseHeader: true, allowlist: ['*'] })
      const ignored = await send()
      assert.equal(ignored.headers.has(SECRET_ALERT_HEADER), false)
      assert.equal(getLocalSecretAlertStats().total, 15)
      assert.equal(ignored.body, baseline.body)
      await call('DELETE')
      assert.equal((await send()).headers.has(SECRET_ALERT_HEADER), false)
      assert.equal(getLocalSecretAlertStats().total, 15)
      assert.ok(sent.every((text) => text === sent[0]))
      assertRedacted(warnings)
    })
  }
}

test('具名国际供应商与并发请求独立，未命中请求不会继承其他请求的响应头', async (t) => {
  const { call, warnings } = await mockGateway(t, 'workbuddy')
  await call('PUT', adminPath, active)
  const replies = await Promise.all([providerKey, '你好', jwt].map(async (content) => {
    const reply = await call('POST', '/v1/chat/completions', {
      model: 'workbuddy/glm-5.3', stream: true, messages: [{ role: 'user', content }],
    })
    assert.equal(reply.status, 200)
    await reply.text()
    return reply.headers.get(SECRET_ALERT_HEADER)
  }))
  assert.deepEqual(replies, ['providerKey', null, 'jwt'])
  const stats = getLocalSecretAlertStats()
  assert.equal(stats.total, 2)
  assert.ok(stats.recentAlerts.every((a) => a.provider === 'workbuddy' && a.model === 'glm-5.3'))
  assertRedacted([warnings, stats])
})

test('出站检测后的错误响应保留原始状态码与错误正文，两种协议均可读取告警类型', async (t) => {
  const { call } = runtime(t)
  const warnings = captureWarnings(t)
  for (const model of ['buddy/glm-5.3', 'workbuddy/glm-5.3']) {
    for (const path of ['/v1/chat/completions', '/v1/responses']) {
      const payload = {
        model, stream: true,
        ...(path.endsWith('responses') ? { input: providerKey } : { messages: [{ role: 'user', content: providerKey }] }),
      }
      const send = () => call('POST', path, payload, undefined, { origin: 'https://client.test' })
      const before = await send()
      assert.equal(before.status, 503)
      assert.equal(before.headers.has(SECRET_ALERT_HEADER), false)
      await call('PUT', adminPath, active)
      const after = await send()
      assert.equal(after.status, before.status)
      assert.equal(await after.text(), await before.text())
      assert.equal(after.headers.get(SECRET_ALERT_HEADER), 'providerKey')
      assert.match(after.headers.get('access-control-expose-headers')!, /X-FLR-Secret-Alert/i)
      await call('DELETE')
    }
  }
  assert.equal(getLocalSecretAlertStats().total, 4)
  assertRedacted(warnings)
})

test('同一模型换号重试只观测一次，不增加派发次数或改变消息内容', async (t) => {
  const { call, cn, fetchMock, warnings } = await mockGateway(t)
  const uid = 'secret-alert-retry'
  const state = createAccountState({ provider: 'buddy', realm: 'cn', uid, nickname: '备用账号' })
  state.credits = 500
  await cn.upsertAccount(state, Date.now())
  await cn.putCredential(uid, {
    uid, realm: 'cn', expiresAt: Date.now() + 86_400_000, accessToken: 'mock-access', refreshToken: 'mock-refresh',
  }, Date.now())
  await call('PUT', adminPath, active)
  fetchMock.mock.mockImplementationOnce(async () => { throw new Error('模拟网络瞬断') })
  const response = await call('POST', '/v1/chat/completions', {
    model: 'buddy/glm-5.3', stream: true, messages: [{ role: 'user', content: providerKey }],
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get(SECRET_ALERT_HEADER), 'providerKey')
  assert.ok((await response.text()).includes('原样回复'))
  assert.equal(fetchMock.mock.callCount(), 2)
  for (const attempt of fetchMock.mock.calls) {
    assert.ok(String(attempt.arguments[1]?.body).includes(providerKey))
  }
  assert.equal(getLocalSecretAlertStats().total, 1)
  assertRedacted(warnings)
})

test('模型限流后按原有规则降级，最终响应同时保留模型信息和去重的告警类型', async (t) => {
  const { call, cn, fetchMock, warnings } = await mockGateway(t)
  await cn.setRoutingConfig({ modelFallbackEnabled: true, modelFallbackMap: { 'claude-opus-4-6': ['glm-5.3'] } })
  await call('PUT', adminPath, active)
  fetchMock.mock.mockImplementationOnce(async () => new Response('data: {"code":6004,"msg":"模型限流"}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }))
  const response = await call('POST', '/v1/responses', {
    model: 'buddy/claude-opus-4-6', input: providerKey, stream: false,
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('X-FLR-Fallback-From'), 'buddy/claude-opus-4-6')
  assert.equal(response.headers.get('X-FLR-Served-Model'), 'buddy/glm-5.3')
  assert.equal(response.headers.get(SECRET_ALERT_HEADER), 'providerKey')
  assert.ok((await response.text()).includes('原样回复'))
  const bodies = fetchMock.mock.calls.map((c) => JSON.parse(String(c.arguments[1]?.body)))
  assert.deepEqual(bodies.map((b) => b.model), ['claude-opus-4-6', 'glm-5.3'])
  assert.ok(bodies.every((body) => JSON.stringify(body.messages).includes(providerKey)))
  assertOneAlert(warnings)
  assert.equal(getLocalSecretAlertStats().recentAlerts[0]!.model, 'glm-5.3')
  assertRedacted([warnings, getLocalSecretAlertStats(), [...response.headers]])
})

for (const repeat of [false, true]) {
  test(`Responses 降级分别统计等长不同 JWT${repeat ? '，正文两处相同 JWT 跨重试仍算两处' : ''}`, async (t) => {
    const { call, cn, env, db, fetchMock, warnings } = await mockGateway(t)
    const a = 'claude-opus-4-6'
    const b = 'glm-5.3'
    await cn.setRoutingConfig({ modelFallbackEnabled: true, modelFallbackMap: { [a]: [b] } })
    await call('PUT', adminPath, active)
    useDistinctPrompts(env, a, b)
    fetchMock.mock.mockImplementationOnce(async () => new Response('data: {"code":6004,"msg":"模型限流"}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }))
    const response = await call('POST', '/v1/responses', {
      model: 'buddy/' + a, input: repeat ? bodyJwt + ' ' + bodyJwt : '你好', stream: false,
    })
    assert.equal(response.status, 200)
    assert.ok((await response.text()).includes('原样回复'))
    const attempts = fetchMock.mock.calls.map((c) => JSON.parse(String(c.arguments[1]?.body)))
    assert.deepEqual(attempts.map((v) => v.model), [a, b])
    assert.ok(attempts[0].messages[0].content === jwt && attempts[1].messages[0].content === alternateJwt)
    assertJwtAlerts(response, warnings, repeat ? 4 : 2)
    assertRedacted(db.prepare('SELECT key, value FROM system_kv').all())
  })
}

test('聚合模型和统一别名重新生成错误响应时保留候选的告警头', async (t) => {
  const { call, cn, fetchMock, warnings } = await mockGateway(t)
  const real = 'deepseek-v4.1-flash'
  await cn.setUnifiedModelsConfig({ enabled: true, rules: [{ alias: 'my-model', targets: { buddy: real } }] })
  await cn.setRoutingConfig({ aggregateCustomGroups: [{ key: 'my-group', name: '测试分组', models: ['buddy/' + real] }] })
  await call('PUT', adminPath, active)
  fetchMock.mock.mockImplementation(async (input) => {
    const endpoint = String(input)
    if (endpoint.includes('/v3/config')) return Response.json({ data: { models: [{ id: real, name: real }] } })
    if (endpoint.includes('/get-user-resource')) {
      const account = { CycleCapacityRemain: 500, DeductionEndTime: Date.now() + 86400_000, Status: 1 }
      return Response.json({ code: 0, data: { Response: { Data: { Accounts: [account] } } } })
    }
    throw new Error('模拟上游连接失败')
  })
  for (const model of ['aggregate/my-group', 'my-model']) {
    const res = await call('POST', '/v1/chat/completions', {
      model, messages: [{ role: 'user', content: providerKey }],
    })
    assert.ok(res.status >= 400)
    assert.match(await res.text(), /全部.*失败/)
    assert.equal(res.headers.get(SECRET_ALERT_HEADER), 'providerKey')
  }
  assert.equal(getLocalSecretAlertStats().total, 2)
  assertRedacted(warnings)
})

test('跨渠道容灾合并此前命中的类型，不改变用户已配置的供应商提示词规则', async (t) => {
  const { call, cn, sent, warnings } = await mockGateway(t, 'workbuddy')
  await cn.setGatewayMiddlewareConfig({
    enabled: true,
    systemPrompt: { enabled: true, rules: [{ provider: 'workbuddy', mode: 'replace', prompt: '使用简体中文' }] },
  })
  const send = () => call('POST', '/v1/chat/completions', {
    model: 'buddy/glm-5.3', stream: true,
    messages: [{ role: 'system', content: providerKey }, { role: 'user', content: '你好' }],
  })
  const baseline = await send()
  assert.equal(baseline.status, 200)
  assert.equal(baseline.headers.has(SECRET_ALERT_HEADER), false)
  const text = await baseline.text()
  await call('PUT', adminPath, active)
  const observed = await send()
  assert.equal(observed.status, 200)
  assert.equal(observed.headers.get(SECRET_ALERT_HEADER), 'providerKey')
  assert.equal(await observed.text(), text)
  assert.equal(sent.length, 2)
  assert.ok(sent[0] === sent[1] && sent[0]!.includes('使用简体中文') && !sent[0]!.includes(providerKey))
  assertOneAlert(warnings)
})

for (const provider of ['buddy', 'workbuddy'] as const) {
  test(`跨渠道容灾至 ${provider} 只派发一次并且同一机密只统计一次`, async (t) => {
    const { call, sent, warnings, cn } = await mockGateway(t, provider)
    if (provider === 'buddy') await cn.setRoutingConfig({ intlToCnFailover: true })
    await call('PUT', adminPath, active)
    const result = await call('POST', '/v1/chat/completions', {
      model: (provider === 'buddy' ? 'workbuddy' : 'buddy') + '/glm-5.3',
      messages: [{ role: 'user', content: providerKey }],
    })
    assert.equal(result.status, 200)
    assert.equal(result.headers.get(SECRET_ALERT_HEADER), 'providerKey')
    assert.ok((await result.text()).includes('原样回复'))
    assert.equal(sent.length, 1)
    assertOneAlert(warnings)
    assert.equal(getLocalSecretAlertStats().recentAlerts[0]!.provider, provider)
  })
}

test('跨渠道合并各自新增的规则，保留单次请求内两处相同密钥和工具参数中的命中', async (t) => {
  const { call, cn, warnings, sent } = await mockGateway(t, 'workbuddy')
  await cn.setGatewayMiddlewareConfig({
    enabled: true,
    systemPrompt: { enabled: true, rules: [
      { provider: 'buddy', mode: 'replace', prompt: pem },
      { provider: 'workbuddy', mode: 'replace', prompt: jwt },
    ] },
  })
  await call('PUT', adminPath, active)
  const args = JSON.stringify({ key: providerKey, connection: url })
  const result = await call('POST', '/v1/chat/completions', {
    model: 'buddy/glm-5.3',
    messages: [
      { role: 'user', content: providerKey + ' ' + providerKey },
      { role: 'assistant', tool_calls: [{ type: 'function', id: 'a1', function: { name: 'read', arguments: args } }] },
      { role: 'tool', tool_call_id: 'a1', content: '完成' },
      { role: 'user', content: '你好' },
    ],
  })
  assert.equal(result.status, 200)
  assert.equal(result.headers.get(SECRET_ALERT_HEADER), SECRET_ALERT_KINDS.join(','))
  assert.ok((await result.text()).includes('原样回复'))
  assert.equal(sent.length, 1)
  assertOneAlert(warnings, 6)
  assert.deepEqual(getLocalSecretAlertStats().byKind, { pemPrivateKey: 1, providerKey: 3, jwt: 1, urlCredentials: 1 })
})

for (const route of ['aggregate/my-group', 'my-model']) {
  for (const distinct of [false, true]) {
    test(`${route} 双候选均失败时${distinct ? '分别统计两条等长不同 JWT' : '只产生一条告警日志和一次统计'}`, async (t) => {
      const { cn, global, call, fetchMock, warnings, env } = await mockGateway(t)
      const now = Date.now()
      const uid = 'secret-alert-global'
      const state = createAccountState({ provider: 'workbuddy', realm: 'global', uid, nickname: '国际测试账号' })
      state.credits = 500
      await global.upsertAccount(state, now)
      await global.putCredential(uid, {
        uid, realm: 'global', expiresAt: now + 86_400_000, accessToken: 'mock-access', refreshToken: 'mock-refresh',
        extras: { realm: 'global', domain: 'https://www.workbuddy.ai' },
      }, now)
      const a = 'deepseek-v4.1-flash'
      const b = 'glm-5.3'
      await cn.setUnifiedModelsConfig({ enabled: true, rules: [{ alias: 'my-model', targets: { buddy: a, workbuddy: b } }] })
      await cn.setRoutingConfig({ aggregateCustomGroups: [{ key: 'my-group', name: '测试分组', models: ['buddy/' + a, 'buddy/' + b] }] })
      await call('PUT', adminPath, active)
      if (distinct) useDistinctPrompts(env, a, b)
      const models: string[] = []
      fetchMock.mock.mockImplementation(async (input, init) => {
        const endpoint = String(input)
        if (endpoint.includes('/v3/config')) return Response.json({ data: { models: [a, b].map((id) => ({ id, name: id })) } })
        if (endpoint.includes('/get-user-resource')) {
          const account = { CycleCapacityRemain: 500, DeductionEndTime: now + 86400_000, Status: 1 }
          return Response.json({ code: 0, data: { Response: { Data: { Accounts: [account] } } } })
        }
        const body = JSON.parse(String(init?.body ?? '{}'))
        const expected = distinct ? (body.model === a ? jwt : alternateJwt) : providerKey
        if (String(init?.body).includes(expected)) models.push(body.model)
        throw new Error('模拟上游连接失败')
      })
      const response = await call('POST', '/v1/chat/completions', {
        model: route, messages: [{ role: 'user', content: distinct ? '你好' : providerKey }],
      })
      assert.ok(response.status >= 400)
      assert.match(await response.text(), /全部.*失败/)
      assert.deepEqual(models.sort(), [a, b].sort())
      if (distinct) assertJwtAlerts(response, warnings, 2)
      else {
        assert.equal(response.headers.get(SECRET_ALERT_HEADER), 'providerKey')
        assertOneAlert(warnings)
      }
    })
  }
}

test('跨派发保留内容相同的多次出现，等长同预览的机密独立计数，请求结束即清理瞬态身份', (t) => {
  const warnings = captureWarnings(t)
  const parent = new Request('https://gateway.test/v1/responses')
  const child = new Request('https://gateway.test/v1/chat/completions')
  beginSecretAlertRequest(parent)
  inheritSecretAlertRequest(parent, child)
  const scope = secretAlertScope(child)!
  scope.config = active
  const ctx = { ...context, secretAlertScope: scope }
  const first = [providerKey, url, jwt, jwt].join(' ')
  const second = [providerKey.replace('k7G2', 'q2G5'), url.replace('m4n', 'k2r'), alternateJwt, jwt, jwt].join(' ')
  for (const content of [first, second, first]) runOutboundHooks({ messages: [{ content }] }, ctx)
  const identities = scope.matches!
  assertRedacted([...identities.keys()])
  assert.equal(finishSecretAlertRequest(parent), 'providerKey,jwt,urlCredentials')
  assert.equal(identities.size, 0)
  assert.equal(secretAlertScope(child)?.matches, undefined)
  assert.equal(finishSecretAlertRequest(child), undefined)
  assertOneAlert(warnings, 7)
  assert.deepEqual(getLocalSecretAlertStats().byKind, { pemPrivateKey: 0, providerKey: 2, jwt: 3, urlCredentials: 2 })
  const preview = scanSecrets(second, active)
  assert.equal(preview.count, 5)
  for (const match of preview.matches) assert.deepEqual(Object.keys(match).sort(), ['ignored', 'kind', 'length', 'path', 'preview'])
})
test('出站观测后抛出异常，兜底 500 的告警头和跨域暴露遵守开关，错误日志不回显原文', async (t) => {
  const rt = runtime(t)
  const warnings = captureWarnings(t)
  const errors: unknown[][] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args) })
  interceptPool(t, rt, 'cn', { async wafGateActive() { throw new Error(providerKey) } })
  for (const responseHeader of [true, false]) {
    clearLocalSecretAlertStats()
    warnings.length = 0
    await rt.call('PUT', adminPath, { enabled: true, responseHeader })
    const response = await rt.call('POST', '/v1/responses', {
      model: 'buddy/glm-5.3', input: providerKey,
    }, undefined, { origin: 'https://client.test' })
    assert.equal(response.status, 500)
    assert.equal(response.headers.get(SECRET_ALERT_HEADER), responseHeader ? 'providerKey' : null)
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://client.test')
    assert.equal(response.headers.get('access-control-expose-headers')!.includes(SECRET_ALERT_HEADER), responseHeader)
    const body = await response.json() as any
    assert.equal(body.error.code, 'internal_error')
    assertRedacted([errors, body, [...response.headers]])
    assertOneAlert(warnings)
  }
})

for (const stream of [false, true]) {
  test(`Anthropic ${stream ? '流式' : '非流式'}转换保留告警和跨域头，正文和派发字节不变`, async (t) => {
    const { call, sent, warnings } = await mockGateway(t)
    const payload = {
      model: 'buddy/glm-5.3', stream, max_tokens: 100, system: pem,
      messages: [{ role: 'user', content: [{ type: 'text', text: providerKey }] }],
    }
    const send = (path = '/v1/messages') => call('POST', path, payload, undefined, { origin: 'https://client.test' })
    const before = await send()
    assert.equal(before.status, 200)
    assert.equal(before.headers.has(SECRET_ALERT_HEADER), false)
    const bytes = await before.text()
    assert.ok(bytes.includes('原样回复'))
    if (stream) assert.ok(bytes.includes('message_stop'))
    else assert.equal(JSON.parse(bytes).type, 'message')
    await call('PUT', adminPath, active)
    for (const path of ['/v1/messages', '/messages']) {
      const observed = await send(path)
      assert.equal(observed.status, 200)
      assert.equal(await observed.text(), bytes)
      assert.equal(observed.headers.get(SECRET_ALERT_HEADER), 'pemPrivateKey,providerKey')
      assert.match(observed.headers.get('access-control-expose-headers')!, /X-FLR-Secret-Alert/i)
      assertOneAlert(warnings, 2)
      clearLocalSecretAlertStats()
      warnings.length = 0
    }
    await call('POST', adminPath, { responseHeader: false })
    const disabled = await send()
    assert.equal(disabled.headers.has(SECRET_ALERT_HEADER), false)
    assert.doesNotMatch(disabled.headers.get('access-control-expose-headers')!, /X-FLR-Secret-Alert/i)
    assert.equal(await disabled.text(), bytes)
    assertOneAlert(warnings, 2)
    assert.equal(sent.length, 4)
    assert.ok(sent.every((text) => text === sent[0] && text.includes(providerKey)))
  })
}
