import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import test from 'node:test'

import { JceReader, JceWriter } from '../src/server/turing-pure.js'
import { createCompositeFileReader, createFileReader } from '../src/server/device-token-node.js'
import { installNodePersonaRuntime } from '../src/server/persona-runtime.js'
import { fetchViaHttpConnectProxy } from '../src/server/cn-proxy.js'
import http from 'node:http'
import {
  getPersonaBrokerStatus,
  resetPersonaBrokerControllerForTests,
  savePersonaBrokerConfig,
  triggerPersonaBrokerRefresh,
  type PersonaBrokerConfig,
} from '../src/gateway/persona-broker.js'
import {
  configureDeviceTokenEnv,
  configureStrictAccountIsolation,
  getDeviceTokenStatus,
  getStrictAccountIsolationState,
  pushDeviceToken,
  registerDeviceTokenFileReader,
  resetDeviceTokenStateForTests,
  resolveDeviceToken,
} from '../src/upstream/device-token.js'
import { createNodeRuntime } from '../src/server/env.js'
import worker from '../src/index.js'

const VALID_GLOBAL_PUSH = 'v3:' + 'G'.repeat(160)
const VALID_STATIC_ENV = 'v3:' + 'S'.repeat(160)
const VALID_CRED_TOKEN = 'v3:' + 'C'.repeat(160)
const VALID_ENV_FILE_TOKEN = 'v3:' + 'F'.repeat(160)
const VALID_PER_ACCT_A = 'v3:' + 'A'.repeat(160)

/**
 * 按外层 JCE 明文 `guid` 统计每个账号的第几次请求：第 1 次必为 8117 申领 K28，其后为 8123 换 token_b；
 * 也可用 `forceNext8117` 显式指定某个 guid 下一次回 8117（模拟 K28 重申领）。绝不靠总次数奇偶猜类型。
 */
function makeMockTuringFetch(state: {
  calls: number
  k28Issued: string[]
  tokenBs: string[]
  delayMs?: number
  guidCounts?: Map<string, number>
  forceNext8117?: Set<string>
  inFlight?: number
  maxInFlight?: number
  onBeforeRespond?: (guid: string, is8117: boolean, callIndex: number) => Promise<void> | void
}) {
  const guidCounts = state.guidCounts ?? new Map<string, number>()
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    state.calls += 1
    const callIndex = state.calls
    assert.ok(init?.body, 'mock 图灵请求必须携带请求体')
    const bodyBuf = Buffer.from(init.body as Uint8Array)
    const outer = new JceReader(bodyBuf).readFields(false)
    const innerStruct = (outer[0] ?? {}) as Record<number, unknown>
    const guid = typeof innerStruct[3] === 'string' ? (innerStruct[3] as string) : ''
    assert.ok(guid, '外层包必须携带明文 guid（tag3）')

    const prev = guidCounts.get(guid) ?? 0
    const is8117 = prev === 0 || Boolean(state.forceNext8117?.has(guid))
    if (is8117) state.forceNext8117?.delete(guid)
    guidCounts.set(guid, prev + 1)

    state.inFlight = (state.inFlight ?? 0) + 1
    state.maxInFlight = Math.max(state.maxInFlight ?? 0, state.inFlight)
    try {
      if (state.delayMs && state.delayMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayMs))
      }
      await state.onBeforeRespond?.(guid, is8117, callIndex)

      const innerW = new JceWriter()
      if (is8117) {
        const k28 = `0101${String(guidCounts.size).padStart(4, '0')}${String(state.k28Issued.length).padStart(4, '0')}${'ab'.repeat(38)}`
        state.k28Issued.push(k28)
        innerW.wInt(0, 0)
        innerW.wStr(k28, 1)
        innerW.head(4, 2)
        const fb = Buffer.alloc(4)
        fb.writeFloatBE(1.5)
        innerW.parts.push(fb)
        innerW.wInt(14_400, 6)
      } else {
        const tb = `v2:mock-tb-${callIndex}-secret-never-leak`
        const fk = `mock-fkey-${String(callIndex).padStart(4, '0')}-never-leak-32ch`
        state.tokenBs.push(tb)
        innerW.wInt(0, 0)
        innerW.wStr(tb, 1)
        innerW.wInt(600, 3)
        innerW.wStr(fk, 5)
      }

      const fw = new JceWriter()
      fw.wInt(is8117 ? 18117 : 18123, 0)
      fw.wInt(0, 3)
      fw.wInt(0, 4)
      fw.wBytes(innerW.b, 5)

      const bodyW = new JceWriter()
      bodyW.head(9, 2)
      bodyW.wInt(1, 0)
      bodyW.wStructBegin(0)
      bodyW.parts.push(fw.b)
      bodyW.wStructEnd()

      const ow = new JceWriter()
      ow.wStructBegin(0)
      ow.wInt(2, 0)
      ow.wInt(0, 1)
      ow.wStructEnd()
      ow.wBytes(zlib.deflateSync(bodyW.b), 2)
      return new Response(new Uint8Array(ow.b), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    } finally {
      state.inFlight = (state.inFlight ?? 1) - 1
    }
  }) as typeof fetch
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`waitFor 超时：${label}`)
}

function withTempDir(fn: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flr-persona-int-'))
    try {
      await fn(dir)
    } finally {
      resetPersonaBrokerControllerForTests()
      resetDeviceTokenStateForTests()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('严格按号隔离：纳管账号缺失/过期绝不回落全局/共享单文件/凭据/静态；global 与非纳管账号不受影响', () => {
  resetDeviceTokenStateForTests()
  try {
    configureDeviceTokenEnv({ staticToken: VALID_STATIC_ENV, intlEnabled: true, maxAgeSeconds: 0 })
    pushDeviceToken(VALID_GLOBAL_PUSH, { source: 'push' })
    // 共享单文件（perAccount=false）
    registerDeviceTokenFileReader(() => ({ token: VALID_ENV_FILE_TOKEN, updatedAt: Date.now(), perAccount: false }))

    configureStrictAccountIsolation({ enabled: true, managedUids: ['acct_managed', 'acct_expired'] })
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 2 })

    // 1. 纳管账号：无专属按号文件时，即使有全局推送、共享单文件、凭据自带、静态兜底，也必须返回 undefined
    assert.equal(
      resolveDeviceToken({ realm: 'cn', uid: 'buddy:acct_managed', credentialDeviceToken: VALID_CRED_TOKEN }),
      undefined,
    )

    // 2. 纳管账号：有 perAccount=true 且有效时精准命中
    registerDeviceTokenFileReader((uid) => {
      if (uid === 'acct_managed') return { token: VALID_PER_ACCT_A, updatedAt: Date.now(), perAccount: true }
      return { token: VALID_ENV_FILE_TOKEN, updatedAt: Date.now(), perAccount: false }
    })
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_managed' }), VALID_PER_ACCT_A)

    // 3. 纳管账号：按号推送已过期占位时绝不回落
    pushDeviceToken(VALID_PER_ACCT_A, { uid: 'acct_expired', ttlSeconds: 10, now: 1_000 })
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_expired', now: 20_000 }), undefined)

    // 4. 非纳管账号：保持既有 5 层解析（命中共享文件 reader）
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_unmanaged' }), VALID_ENV_FILE_TOKEN)

    // 5. 国际版（global）：不受国内严格模式影响（仍正常走 file reader 命中该 uid 的文件）
    assert.equal(resolveDeviceToken({ realm: 'global', uid: 'acct_managed' }), VALID_PER_ACCT_A)
  } finally {
    resetDeviceTokenStateForTests()
  }
})

test('默认关闭：不启 broker、不覆盖既有 DEVICE_TOKEN_FILE reader；开启后复合 reader 优先按号目录且停用可还原', withTempDir(async (dir) => {
  const dbPath = path.join(dir, 'router.db')
  const envFile = path.join(dir, 'env-shared.txt')
  fs.writeFileSync(envFile, VALID_ENV_FILE_TOKEN + '\n', 'utf8')
  const envFileReader = createFileReader(envFile)
  registerDeviceTokenFileReader(envFileReader)

  let stored: Partial<PersonaBrokerConfig> | undefined
  const mock = { calls: 0, k28Issued: [] as string[], tokenBs: [] as string[] }
  const runtime = installNodePersonaRuntime({
    env: { DEVICE_TOKEN_PERSONA_BROKER: '0' } as any,
    databasePath: dbPath,
    envFileReader,
    listCnBuddyUids: async () => ['buddy:acct_a'],
    readStoredConfig: async () => stored,
    writeStoredConfig: async (patch) => {
      stored = patch === null ? undefined : { ...(stored ?? {}), ...patch }
      return stored
    },
    fetchImpl: makeMockTuringFetch(mock),
    sleepImpl: async () => {},
  })

  try {
    const st0 = await runtime.getStatus()
    assert.equal(st0.supported, true)
    assert.equal(st0.enabled, false)
    assert.equal(st0.fileCoexistence, 'composite_with_env_file')
    assert.equal(mock.calls, 0, '默认关闭时不得发起任何图灵请求')
    // 原有 DEVICE_TOKEN_FILE 仍完好生效
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_a' }), VALID_ENV_FILE_TOKEN)

    // 复合 reader 单元测试：primary 缺失时回落 fallback
    const primaryDir = path.join(dir, 'empty-primary')
    fs.mkdirSync(primaryDir, { recursive: true })
    const composite = createCompositeFileReader(createFileReader(primaryDir), envFileReader)
    assert.equal(composite('acct_other')?.token, VALID_ENV_FILE_TOKEN)

    // 动态开启并持久化
    const res = await savePersonaBrokerConfig({ enabled: true, refreshIntervalMs: 60_000 })
    assert.equal(res.ok, true)
    assert.equal(res.status.enabled, true)
    assert.equal(res.status.configSource, 'storage')
    // 等首轮异步完成（若失败打印 lastError 便于定位）
    for (let i = 0; i < 80; i += 1) {
      const s = await getPersonaBrokerStatus()
      if (!s.running && (s.readyCount >= 1 || (s.accounts[0]?.lastAction === 'error'))) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const st1 = await getPersonaBrokerStatus()
    assert.equal(st1.readyCount, 1, `expected readyCount=1, got status=${JSON.stringify(st1)}`)
    assert.equal(st1.managedCount, 1)
    assert.equal(st1.accounts[0]?.k28Prefix.length, 10)
    // 严格脱敏：状态 JSON 不得包含完整 K28 / token_b / v3: 正文
    const serialized = JSON.stringify(st1)
    for (const k28 of mock.k28Issued) assert.equal(serialized.includes(k28), false)
    for (const tb of mock.tokenBs) assert.equal(serialized.includes(tb), false)
    assert.equal(serialized.includes('v3:'), false)

    // 按号文件已写入且优先被解析
    const tokA = resolveDeviceToken({ realm: 'cn', uid: 'acct_a' })
    assert.ok(tokA && tokA.startsWith('v3:'))
    // 纯 Persona 状态汇总：未传 uid 时也准确返回 ready=true, source='persona', 无假阳性 fileError
    const globalSt = getDeviceTokenStatus()
    assert.equal(globalSt.ready, true)
    assert.equal(globalSt.source, 'persona')
    assert.equal(globalSt.mode, 'persona')
    assert.equal(globalSt.fileError, '')
    assert.equal(globalSt.persona?.readyCount, 1)
    assert.equal(globalSt.persona?.managedCount, 1)
    // 非纳管账号仍可通过复合 reader 读取原 DEVICE_TOKEN_FILE
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_legacy' }), VALID_ENV_FILE_TOKEN)

    // resetToEnv 回到默认关闭并还原原 reader
    const rst = await savePersonaBrokerConfig({ resetToEnv: true })
    assert.equal(rst.ok, true)
    assert.equal(rst.status.enabled, false)
    assert.equal(rst.status.configSource, 'env')
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_a' }), VALID_ENV_FILE_TOKEN)
  } finally {
    runtime.dispose()
  }
}))

test('代理选择优先级（custom > CN_UPSTREAM_PROXY > direct）与不兼容协议 Fail-Closed 暂停申领（绝不回退直连）', withTempDir(async (dir) => {
  const dbPath = path.join(dir, 'router.db')
  const r1 = installNodePersonaRuntime({
    env: { CN_UPSTREAM_PROXY: 'http://user:pass@127.0.0.1:18118' } as any,
    databasePath: dbPath,
    listCnBuddyUids: async () => [],
    readStoredConfig: async () => undefined,
    writeStoredConfig: async () => undefined,
  })
  try {
    const s1 = await r1.getStatus()
    assert.equal(s1.proxyMode, 'cn_proxy')
    assert.ok(s1.proxyLabel.includes('127.0.0.1:18118'))
    assert.equal(s1.proxyLabel.includes('pass'), false, '代理密码必须脱敏')
  } finally {
    r1.dispose()
  }

  let fetchCalls = 0
  const spyFetch = (async () => {
    fetchCalls += 1
    throw new Error('Fail-Closed 下绝不允许发起任何图灵网络请求')
  }) as typeof fetch

  const r2 = installNodePersonaRuntime({
    env: {
      DEVICE_TOKEN_PERSONA_BROKER: '1',
      DEVICE_TOKEN_PERSONA_PROXY: 'socks5://127.0.0.1:1080',
      DEVICE_TOKEN_PERSONA_UIDS: 'uid_socks',
    } as any,
    databasePath: dbPath,
    listCnBuddyUids: async () => ['uid_socks'],
    readStoredConfig: async () => undefined,
    writeStoredConfig: async () => undefined,
    fetchImpl: spyFetch,
    sleepImpl: async () => {},
  })
  try {
    const s2 = await r2.getStatus()
    assert.equal(s2.proxyMode, 'incompatible_fallback')
    assert.ok(s2.proxyLabel.includes('Fail-Closed'), `proxyLabel 应说明 Fail-Closed，实际：${s2.proxyLabel}`)
    assert.ok(s2.proxyLabel.includes('暂停申领'))
    // 初始异步轮与手动触发轮都不允许发起任何图灵请求
    await triggerPersonaBrokerRefresh().then((res) => {
      assert.equal(res.ok, false)
      assert.equal(res.statusCode, 502)
      assert.ok(res.error?.includes('Fail-Closed'))
    })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(fetchCalls, 0, '代理 Fail-Closed 时严禁回退直连发起图灵请求')
  } finally {
    r2.dispose()
  }
}))

test('管理 API 鉴权（401）、并发刷新保护（409）与脱敏输出', withTempDir(async (dir) => {
  const dbPath = path.join(dir, 'router.db')
  const rt = createNodeRuntime(dbPath)
  rt.env.API_KEY = 'test-admin-key-v253'
  const mock = { calls: 0, k28Issued: [] as string[], tokenBs: [] as string[], delayMs: 80 }
  const personaRt = installNodePersonaRuntime({
    env: { ...rt.env, DEVICE_TOKEN_PERSONA_BROKER: '1', DEVICE_TOKEN_PERSONA_UIDS: 'u_api_1' },
    databasePath: dbPath,
    listCnBuddyUids: async () => ['u_api_1'],
    readStoredConfig: async () => undefined,
    writeStoredConfig: async () => undefined,
    fetchImpl: makeMockTuringFetch(mock),
    sleepImpl: async () => {},
  })

  try {
    // 1. 未鉴权访问必须 401
    const unauth = await worker.fetch(new Request('http://127.0.0.1/admin/device-token/persona'), rt.env, {
      waitUntil() {},
      passThroughOnException() {},
    } as any)
    assert.equal(unauth.status, 401)

    // 2. 鉴权通过返回脱敏快照
    const authRes = await worker.fetch(
      new Request('http://127.0.0.1/admin/device-token/persona', {
        headers: { Authorization: 'Bearer test-admin-key-v253' },
      }),
      rt.env,
      { waitUntil() {}, passThroughOnException() {} } as any,
    )
    assert.equal(authRes.status, 200)
    const authText = await authRes.text()
    assert.equal(authText.includes('v3:'), false)
    assert.equal(authText.includes('never-leak'), false)

    // 3. 并发手动刷新返回 409
    const p1 = triggerPersonaBrokerRefresh()
    const p2 = triggerPersonaBrokerRefresh()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.ok(r1.statusCode === 409 || r2.statusCode === 409, '并发刷新必须至少一个返回 409')

    // 4. 通过管理路由传入非法 JSON 类型应 400
    const badCfg = await worker.fetch(
      new Request('http://127.0.0.1/admin/device-token/persona/config', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-admin-key-v253',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: 'yes' }),
      }),
      rt.env,
      { waitUntil() {}, passThroughOnException() {} } as any,
    )
    assert.equal(badCfg.status, 400)
  } finally {
    personaRt.dispose()
    rt.db.close()
  }
}))

test('前端静态合规检查：PersonaSection 与 DeviceTokenSection 无内联脚本、cookie 或 innerHTML', () => {
  const root = process.cwd()
  const files = [
    path.join(root, 'web/src/pages/providers/PersonaSection.tsx'),
    path.join(root, 'web/src/pages/providers/DeviceTokenSection.tsx'),
  ]
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8')
    assert.equal(/<script\b/i.test(content), false, `${f} 不得含内联 <script>`)
    assert.equal(/document\.cookie/.test(content), false, `${f} 不得操作 document.cookie`)
    assert.equal(/innerHTML|dangerouslySetInnerHTML|\beval\s*\(/.test(content), false, `${f} 不得使用 innerHTML/eval`)
  }
})

test('P1-2 防回归：开启 broker 首轮未完成时不切断原全局令牌，拿到专属令牌后才进入严格隔离', withTempDir(async (dir) => {
  resetDeviceTokenStateForTests()
  registerDeviceTokenFileReader(undefined)
  pushDeviceToken(VALID_GLOBAL_PUSH, { source: 'push' })
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'uid_ready' }), VALID_GLOBAL_PUSH)

  let releaseFirst!: () => void
  const firstGate = new Promise<void>((r) => { releaseFirst = r })
  let blockedOnce = false
  const mock = {
    calls: 0,
    k28Issued: [] as string[],
    tokenBs: [] as string[],
    guidCounts: new Map<string, number>(),
    onBeforeRespond: async () => {
      if (!blockedOnce) {
        blockedOnce = true
        await firstGate
      }
    },
  }

  const rt = installNodePersonaRuntime({
    env: {
      DEVICE_TOKEN_PERSONA_BROKER: '1',
      DEVICE_TOKEN_STRICT_ACCOUNT: '1',
      DEVICE_TOKEN_PERSONA_UIDS: 'uid_ready',
    } as any,
    databasePath: path.join(dir, 'router.db'),
    listCnBuddyUids: async () => ['uid_ready'],
    readStoredConfig: async () => undefined,
    writeStoredConfig: async () => undefined,
    fetchImpl: makeMockTuringFetch(mock),
    sleepImpl: async () => {},
  })

  try {
    // 等首轮已启动且仍卡在首个图灵请求上
    await waitFor(async () => mock.calls >= 1 && (await rt.getStatus()).running, 3000, '首轮卡在图灵请求中')
    assert.equal(
      resolveDeviceToken({ realm: 'cn', uid: 'uid_ready' }),
      VALID_GLOBAL_PUSH,
      '尚未拿到专属令牌前必须继续沿用原全局令牌，绝不能提前裸奔',
    )
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 0 })

    // 放行首轮，等专属令牌生成并进入严格隔离
    releaseFirst()
    await waitFor(async () => {
      const s = await rt.getStatus()
      return !s.running && s.readyCount === 1
    }, 5000, '首轮专属令牌生成')

    const ownToken = resolveDeviceToken({ realm: 'cn', uid: 'uid_ready' })
    assert.ok(ownToken && ownToken.startsWith('v3:') && ownToken !== VALID_GLOBAL_PUSH, '拿到专属令牌后应解析到专属 v3: 令牌')
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 1 })

    // 进入严格隔离后：即使专属文件被删除损坏，也绝不回落全局推送（宁可不带头）
    fs.rmSync(path.join(rt.outDir, 'uid_ready.txt'), { force: true })
    const origDateNow = Date.now
    try {
      // 前推时钟越过 createFileReader 的 5 秒内存缓存 TTL，让 reader 读到删除后的真实磁盘状态
      Date.now = () => origDateNow() + 10_000
      assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'uid_ready' }), undefined, '已纳管账号专属令牌缺失后不得回落全局令牌')
    } finally {
      Date.now = origDateNow
    }

    // 只读 getStatus 不得篡改隔离集合
    await rt.getStatus()
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 1 })
  } finally {
    releaseFirst()
    rt.dispose()
  }
}))

test('P1-1 / P2-2 防回归：首轮进行中保存配置不会清掉新定时器，串行补跑且不并发覆盖 K28', withTempDir(async (dir) => {
  resetDeviceTokenStateForTests()
  registerDeviceTokenFileReader(undefined)

  let releaseFirst!: () => void
  const firstGate = new Promise<void>((r) => { releaseFirst = r })
  let blockedOnce = false
  const mock = {
    calls: 0,
    k28Issued: [] as string[],
    tokenBs: [] as string[],
    guidCounts: new Map<string, number>(),
    inFlight: 0,
    maxInFlight: 0,
    onBeforeRespond: async () => {
      if (!blockedOnce) {
        blockedOnce = true
        await firstGate
      }
    },
  }

  const rt = installNodePersonaRuntime({
    env: {
      DEVICE_TOKEN_PERSONA_BROKER: '1',
      DEVICE_TOKEN_PERSONA_REFRESH_MS: '30000',
    } as any,
    databasePath: path.join(dir, 'router.db'),
    listCnBuddyUids: async () => ['u_one', 'u_two'],
    readStoredConfig: async () => undefined,
    writeStoredConfig: async (patch) => (patch ?? undefined) as any,
    fetchImpl: makeMockTuringFetch(mock),
    sleepImpl: async () => {},
  })

  try {
    await waitFor(() => mock.calls >= 1, 3000, '首轮已开始')
    // 在旧轮仍在跑时修改刷新周期（触发 applySeq 递增与 broker 替换）
    const saved = await savePersonaBrokerConfig({ refreshIntervalMs: 45_000 })
    assert.equal(saved.ok, true)
    releaseFirst()

    // 等待旧轮与串行补跑轮全部完成
    await waitFor(async () => {
      const s = await rt.getStatus()
      return !s.running && s.readyCount === 2
    }, 5000, '串行补跑完成且两个账号均就绪')

    const st = await getPersonaBrokerStatus()
    assert.equal(st.enabled, true)
    assert.equal(st.refreshIntervalMs, 45_000)
    assert.ok(st.nextRoundAt > st.lastRoundAt, `nextRoundAt(${st.nextRoundAt}) 必须晚于 lastRoundAt(${st.lastRoundAt})，定时器不得被旧任务清掉`)
    assert.equal(mock.maxInFlight, 1, `任意时刻最多 1 个在途图灵请求（旧轮与新轮不得并发），实际 maxInFlight=${mock.maxInFlight}`)

    // 两个账号落盘的 K28 与 stateFile 中的记录一致且互不相同（未被旧实例快照覆盖）
    const stateRaw = JSON.parse(fs.readFileSync(rt.stateFile, 'utf8')) as { personas: Record<string, { deviceId101?: string }> }
    const k1 = stateRaw.personas['u_one']?.deviceId101
    const k2 = stateRaw.personas['u_two']?.deviceId101
    assert.ok(k1 && k2 && k1 !== k2, 'stateFile 中两个账号的 K28 必须独立存在且未被旧实例回写覆盖')
    assert.equal(mock.k28Issued.length, 2, '补跑轮应沿用已持久化 K28，不得重复申领')
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 2 })
  } finally {
    releaseFirst()
    rt.dispose()
  }
}))

test('P2-1 防回归：读取池账号列表抛错时保持原严格隔离集合不 Fail-Open，手动刷新如实报错', withTempDir(async (dir) => {
  resetDeviceTokenStateForTests()
  registerDeviceTokenFileReader(undefined)
  pushDeviceToken(VALID_GLOBAL_PUSH, { source: 'push' })

  let poolReadFails = false
  const mock = { calls: 0, k28Issued: [] as string[], tokenBs: [] as string[] }
  const rt = installNodePersonaRuntime({
    env: {
      DEVICE_TOKEN_PERSONA_BROKER: '1',
      DEVICE_TOKEN_STRICT_ACCOUNT: '1',
    } as any,
    databasePath: path.join(dir, 'router.db'),
    listCnBuddyUids: async () => {
      if (poolReadFails) throw new Error('DO listAccounts transient timeout')
      return ['pool_a', 'pool_b']
    },
    readStoredConfig: async () => undefined,
    writeStoredConfig: async () => undefined,
    fetchImpl: makeMockTuringFetch(mock),
    sleepImpl: async () => {},
  })

  try {
    await waitFor(async () => {
      const s = await rt.getStatus()
      return !s.running && s.readyCount === 2
    }, 5000, '初始两个账号就绪')
    const tokA = resolveDeviceToken({ realm: 'cn', uid: 'pool_a' })
    const tokB = resolveDeviceToken({ realm: 'cn', uid: 'pool_b' })
    assert.ok(tokA && tokB && tokA !== tokB)
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 2 })

    poolReadFails = true
    const beforeCalls = mock.calls
    const manual = await triggerPersonaBrokerRefresh()
    assert.equal(manual.ok, false, '池读取失败时手动刷新必须返回 ok=false，不得谎报成功')
    assert.match(manual.error ?? '', /读取国内账号列表失败/)
    assert.equal(mock.calls, beforeCalls, '池读取失败时不得发出图灵请求')

    // 隔离集合与按号解析必须维持原样，绝不因一次 DO 抖动清空隔离后回落到 GLOBAL
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 2 })
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'pool_a' }), tokA)
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'pool_b' }), tokB)

    const st = await getPersonaBrokerStatus()
    assert.equal(st.managedCount, 2, '只读状态在池读取失败时应沿用上次已知账号，而非显示 0')
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: true, managedCount: 2 })
  } finally {
    rt.dispose()
  }
}))

test('cn-proxy：CONNECT 隧道建立后 TLS 握手阶段黑洞时，AbortSignal 仍能立即终止 Promise 不挂起', async () => {
  const sockets = new Set<import('node:net').Socket>()
  const srv = http.createServer()
  srv.on('connect', (_req, clientSocket) => {
    sockets.add(clientSocket)
    clientSocket.on('close', () => sockets.delete(clientSocket))
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    // 故意吞掉后续 TLS ClientHello 不回任何字节，制造握手黑洞
    clientSocket.on('data', () => {})
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const addr = srv.address()
  assert.ok(addr && typeof addr === 'object')
  try {
    const started = Date.now()
    await assert.rejects(
      fetchViaHttpConnectProxy(
        new URL(`http://127.0.0.1:${addr.port}`),
        new URL('https://tdid.m.qq.com/tmf'),
        { method: 'POST', body: 'ping', signal: AbortSignal.timeout(250) } as RequestInit,
      ),
      'TLS 握手黑洞期间 abort 必须 reject',
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed < 3000, `abort 后应在极短时间内 reject，实际耗时 ${elapsed}ms（不得永久挂起）`)
  } finally {
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})

test('CRITICAL-2 / HIGH-2 / MEDIUM-4 防回归：刷新途中停用立即中断不重开隔离、过期按号占位可由同账号文件接管、proxyUrl 清空不回落 env', withTempDir(async (dir) => {
  resetDeviceTokenStateForTests()
  registerDeviceTokenFileReader(undefined)
  pushDeviceToken(VALID_GLOBAL_PUSH, { source: 'push' })

  // 1) HIGH-2：过期按号内存推送占位可由同账号有效 perAccount=true 文件平滑接管，绝不回落全局
  pushDeviceToken(VALID_PER_ACCT_A, { uid: 'acct_handoff', ttlSeconds: 5, now: 1_000 })
  registerDeviceTokenFileReader((uid) => {
    if (uid === 'acct_handoff') return { token: VALID_ENV_FILE_TOKEN, updatedAt: 20_000, perAccount: true }
    return undefined
  })
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_handoff', now: 20_000 }), VALID_ENV_FILE_TOKEN)

  // 无 perAccount 文件时仍阻断回落到全局
  registerDeviceTokenFileReader(() => ({ token: VALID_GLOBAL_PUSH, updatedAt: 20_000, perAccount: false }))
  assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'acct_handoff', now: 20_000 }), undefined)

  // 2) CRITICAL-2：首轮卡在 8117 中途停用，旧轮返回后不得重开严格隔离
  resetDeviceTokenStateForTests()
  registerDeviceTokenFileReader(undefined)
  pushDeviceToken(VALID_GLOBAL_PUSH, { source: 'push' })
  let releaseHang!: () => void
  const hangGate = new Promise<void>((r) => { releaseHang = r })
  let stored: Partial<PersonaBrokerConfig> | undefined
  const mock = {
    calls: 0,
    k28Issued: [] as string[],
    tokenBs: [] as string[],
    onBeforeRespond: async () => { await hangGate },
  }
  const rt = installNodePersonaRuntime({
    env: {
      DEVICE_TOKEN_PERSONA_BROKER: '1',
      DEVICE_TOKEN_STRICT_ACCOUNT: '1',
      DEVICE_TOKEN_PERSONA_PROXY: 'http://127.0.0.1:18118',
      DEVICE_TOKEN_PERSONA_UIDS: 'race_u1',
    } as any,
    databasePath: path.join(dir, 'router.db'),
    listCnBuddyUids: async () => ['race_u1'],
    readStoredConfig: async () => stored,
    writeStoredConfig: async (patch) => {
      stored = patch === null ? undefined : { ...(stored ?? {}), ...patch }
      return stored
    },
    fetchImpl: makeMockTuringFetch(mock),
    sleepImpl: async () => {},
  })

  try {
    await waitFor(() => mock.calls >= 1, 3000, '等待首轮进入图灵请求')
    const offRes = await savePersonaBrokerConfig({ enabled: false })
    assert.equal(offRes.ok, true)
    assert.equal(offRes.status.enabled, false)
    releaseHang()
    await new Promise((r) => setTimeout(r, 80))
    assert.deepEqual(getStrictAccountIsolationState(), { enabled: false, managedCount: 0 })
    assert.equal(resolveDeviceToken({ realm: 'cn', uid: 'race_u1' }), VALID_GLOBAL_PUSH)

    // 3) MEDIUM-4：非法 proxyUrl 与超限/非法 uid 必须返回 400；显式空串 proxyUrl 应走 direct 而非回落 env
    const badProxy = await savePersonaBrokerConfig({ proxyUrl: 'ftp://bad.example:21' })
    assert.equal(badProxy.ok, false)
    assert.equal(badProxy.statusCode, 400)
    const badUid = await savePersonaBrokerConfig({ uids: ['../escape'] })
    assert.equal(badUid.ok, false)
    assert.equal(badUid.statusCode, 400)
    const clearProxy = await savePersonaBrokerConfig({ proxyUrl: '' })
    assert.equal(clearProxy.ok, true)
    assert.equal(clearProxy.status.proxyMode, 'direct', '显式保存空串 proxyUrl 应覆盖 env 走 direct')
  } finally {
    releaseHang()
    rt.dispose()
  }
}))
