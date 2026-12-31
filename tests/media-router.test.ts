/**
 * 媒体账号池智能路由、401 自动续期、多账号容灾、异步任务归属绑定/探测收养与幂等记账单测。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Env } from '../src/env.ts'
import { createAccountState, type AccountState } from '../src/pool/state.ts'
import type { ProviderCredential } from '../src/providers/types.ts'
import { UpstreamError } from '../src/upstream/client.ts'
import { normalizeVideoReferences } from '../src/upstream/media.ts'
import { ThreeDCredentialManager } from '../src/upstream/three-d.ts'
import { pickCredential } from '../src/gateway/models.ts'
import {
  checkMediaSubkeyModel,
  executeMediaWithFailover,
  handleAudioSpeech,
  handleAudioTranscriptions,
  handleFetch,
  handleImageEdits,
  handleImageGenerations,
  handleSearch,
  handleSearchFetch,
  handleThreeDGenerations,
  handleThreeDJobGet,
  handleThreeDTasks,
  handleVideoGenerations,
  handleVideoTasks,
  isAllowedMediaProxyUrl,
  MediaTaskLedger,
  mediaTaskLedger,
  runMediaThreeDQuery,
  runMediaThreeDSubmit,
  runMediaVideoSubmit,
  selectMediaCandidates,
} from '../src/gateway/media-router.ts'

interface FakePoolBucket {
  accounts: AccountState[]
  credentials: Map<string, ProviderCredential>
  logs: Array<Record<string, unknown>>
  usages: Array<Record<string, unknown>>
  failures: Array<Record<string, unknown>>
  successes: Array<{ uid: string; model?: string; costCredits?: number }>
  putCalls: Array<{ uid: string; credential: ProviderCredential }>
}

function createFakeEnv(buckets: Record<string, FakePoolBucket>): Env {
  return {
    ACCOUNT_POOL: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        const realm = String(id)
        const b = buckets[realm] ?? {
          accounts: [],
          credentials: new Map(),
          logs: [],
          usages: [],
          failures: [],
          successes: [],
          putCalls: [],
        }
        buckets[realm] = b
        return {
          listAccounts: async () => b.accounts,
          getCredential: async (uid: string) => b.credentials.get(uid),
          putCredential: async (uid: string, cred: ProviderCredential) => {
            b.credentials.set(uid, cred)
            b.putCalls.push({ uid, credential: cred })
          },
          appendLog: async (entry: Record<string, unknown>) => {
            b.logs.push(entry)
          },
          recordUsage: async (rec: Record<string, unknown>) => {
            b.usages.push(rec)
          },
          applyFailure: async (input: Record<string, unknown>) => {
            b.failures.push(input)
            return { disabled: false }
          },
          noteSuccess: async (uid: string, _now: number, _usage?: unknown, model?: string, costCredits?: number) => {
            b.successes.push({ uid, model, costCredits })
            const acc = b.accounts.find((a) => a.uid === uid)
            if (acc !== undefined && typeof costCredits === 'number' && costCredits > 0) {
              acc.credits = Math.max(0, acc.credits - costCredits)
            }
          },
          getPermanentLocks: async () => ({}),
        }
      },
    },
  } as unknown as Env
}

function makeAccount(
  uid: string,
  overrides: Partial<AccountState> & { hardUntil?: number } = {},
): AccountState {
  const base = createAccountState({
    uid,
    nickname: uid,
    realm: overrides.realm ?? 'global',
    provider: overrides.provider ?? 'workbuddy',
  })
  return Object.assign(base, overrides)
}

function makeCred(uid: string, token: string, refreshToken = `rt_${uid}`): ProviderCredential {
  return {
    provider: 'workbuddy',
    uid,
    accessToken: token,
    refreshToken,
    expiresAt: Date.now() + 3_600_000,
    nickname: uid,
    extras: { realm: 'global', domain: 'www.workbuddy.ai' },
  }
}

test('🔴 候选筛选与 pickCredential：跳过 disabled/冷却/熔断/受限号，优先选有积分号，全 0 时兜底', async () => {
  const now = Date.now()
  const bucket: FakePoolBucket = {
    accounts: [
      makeAccount('u0-disabled', { disabled: true, credits: 999 }),
      makeAccount('u1-hard', { until: now + 60_000, coolKind: 'hard', credits: 500 }),
      makeAccount('u2-restricted', { restrictedUntil: now + 120_000, credits: 400 }),
      makeAccount('u3-breaker', { breakerUntil: now + 30_000, credits: 300 }),
      makeAccount('u4-zero', { credits: 0, samples: [{ at: now - 1000, credits: 0 }] }),
      makeAccount('u5-rich', { credits: 120, creditsExpiring: 40 }),
    ],
    credentials: new Map([
      ['u0-disabled', makeCred('u0-disabled', 'tok0')],
      ['u1-hard', makeCred('u1-hard', 'tok1')],
      ['u2-restricted', makeCred('u2-restricted', 'tok2')],
      ['u3-breaker', makeCred('u3-breaker', 'tok3')],
      ['u4-zero', makeCred('u4-zero', 'tok4')],
      ['u5-rich', makeCred('u5-rich', 'tok5')],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('global'))

  const candidates = await selectMediaCandidates(pool, 'global', 'workbuddy', { now, requireCredits: true })
  assert.deepEqual(
    candidates.map((a) => a.uid),
    ['u5-rich', 'u4-zero'],
    '应剔除全部不健康号，并把有积分的 u5-rich 排在零分兜底号 u4-zero 前面',
  )

  const picked = await pickCredential(env, 'global', 'workbuddy')
  assert.equal(picked?.uid, 'u5-rich')

  // 当 u5-rich 也无凭据或仅剩零分号时，允许零分号兜底尝试
  bucket.credentials.delete('u5-rich')
  const fallbackPicked = await pickCredential(env, 'global', 'workbuddy')
  assert.equal(fallbackPicked?.uid, 'u4-zero')
})

test('🔴 executeMediaWithFailover：401 先走 refresh 回写重试，401/429/5xx 自动切换下一健康账号，400 立即停手', async () => {
  const bucket: FakePoolBucket = {
    accounts: [
      makeAccount('u1', { credits: 100 }),
      makeAccount('u2', { credits: 90 }),
      makeAccount('u3', { credits: 80 }),
    ],
    credentials: new Map([
      ['u1', makeCred('u1', 'old_tok_1')],
      ['u2', makeCred('u2', 'tok_2')],
      ['u3', makeCred('u3', 'tok_3')],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })

  // 场景 A：u1 返回 401 -> refresh 刷新成功 -> 回写池凭据并在 u1 重试成功，不切 u2
  let u1Calls = 0
  const healed = await executeMediaWithFailover(
    env,
    [{ realm: 'global', providerId: 'workbuddy' }],
    async (acc) => {
      assert.equal(acc.uid, 'u1')
      u1Calls += 1
      if (acc.credential.accessToken === 'old_tok_1') {
        throw new UpstreamError({ kind: 'auth_error', httpStatus: 401, message: 'token expired', detail: '401' })
      }
      return `ok:${acc.credential.accessToken}`
    },
    {
      requireCredits: true,
      refreshImpl: async (_pid, cred) => ({ ...cred, accessToken: 'fresh_tok_1' }),
    },
  )
  assert.equal(healed.value, 'ok:fresh_tok_1')
  assert.equal(u1Calls, 2)
  assert.equal(bucket.putCalls.length, 1)
  assert.equal(bucket.putCalls[0]?.credential.accessToken, 'fresh_tok_1')

  // 场景 B：u1 续期后仍 403，u2 遇 429 限流 -> 自动 failover 到 u3 成功！
  const sequence: string[] = []
  const failedOver = await executeMediaWithFailover(
    env,
    [{ realm: 'global', providerId: 'workbuddy' }],
    async (acc) => {
      sequence.push(acc.uid)
      if (acc.uid === 'u1') {
        throw new UpstreamError({ kind: 'auth_error', httpStatus: 401, message: 'dead', detail: '401' })
      }
      if (acc.uid === 'u2') {
        throw new UpstreamError({ kind: 'rate_limited', httpStatus: 429, message: 'rate limit', detail: '429' })
      }
      return `win:${acc.uid}`
    },
    {
      requireCredits: true,
      refreshImpl: async (_pid, cred) => ({ ...cred, accessToken: 'still_bad_tok' }),
    },
  )
  assert.equal(failedOver.value, 'win:u3')
  assert.deepEqual(sequence, ['u1', 'u1', 'u2', 'u3'])
  assert.ok(bucket.failures.some((f) => f.uid === 'u2' && f.kind === 'soft'), 'u2 429 应记录软冷却')

  // 场景 C：400 参数错误立即 fail-fast，不遍历后续账号、不罚号
  const badSeq: string[] = []
  const prevFailureCount = bucket.failures.length
  await assert.rejects(
    () =>
      executeMediaWithFailover(
        env,
        [{ realm: 'global', providerId: 'workbuddy' }],
        async (acc) => {
          badSeq.push(acc.uid)
          throw new UpstreamError({ kind: 'bad_request', httpStatus: 400, message: 'invalid size', detail: '400' })
        },
      ),
    /invalid size/,
  )
  assert.deepEqual(badSeq, ['u1'], 'bad_request 必须在第 1 个账号处立即停手')
  assert.equal(bucket.failures.length, prevFailureCount, 'bad_request 绝不罚号')
})

test('MediaTaskLedger：O(1) LRU 超容量淘汰最久未访问条目', () => {
  const ledger = new MediaTaskLedger({ maxSize: 3, ttlMs: 60_000 })
  ledger.register({ kind: '3d', taskId: 'j1', uid: 'u1', realm: 'global', providerId: 'workbuddy', model: '3.1', now: 1000 })
  ledger.register({ kind: '3d', taskId: 'j2', uid: 'u2', realm: 'global', providerId: 'workbuddy', model: '3.1', now: 1001 })
  ledger.register({ kind: '3d', taskId: 'j3', uid: 'u3', realm: 'global', providerId: 'workbuddy', model: '3.1', now: 1002 })

  // 访问 j1 使其成为最近使用，j2 成为最久未访问
  assert.equal(ledger.get('3d', 'j1', 1005)?.uid, 'u1')

  // 插入第 4 条 j4，触发淘汰 j2
  ledger.register({ kind: '3d', taskId: 'j4', uid: 'u4', realm: 'global', providerId: 'workbuddy', model: '3.1', now: 1006 })
  assert.equal(ledger.size, 3)
  assert.equal(ledger.get('3d', 'j2', 1007), undefined, '最久未访问的 j2 应被 LRU 淘汰')
  assert.equal(ledger.get('3d', 'j1', 1007)?.uid, 'u1', '刚访问过的 j1 必须保留')
  assert.equal(ledger.get('3d', 'j4', 1007)?.uid, 'u4')
})

test('🔴 3D 任务全链路：绑定原提交 uid 查询 + 进程重启探测收养 + usage.credit 幂等只记一次账', async () => {
  const bucket: FakePoolBucket = {
    accounts: [
      makeAccount('u1-fail-submit', { credits: 200 }),
      makeAccount('u2-owner', { credits: 100 }),
    ],
    credentials: new Map([
      ['u1-fail-submit', makeCred('u1-fail-submit', 'tok_u1')],
      ['u2-owner', makeCred('u2-owner', 'tok_u2')],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })
  const ledger = new MediaTaskLedger()
  const credMgr = new ThreeDCredentialManager(async (ctx) => ({
    key: `ck_t_${ctx.uid}`,
    expiresAt: Date.now() + 900_000,
  }))

  let pollCounter = 0
  const queriedByTokens: string[] = []
  const fakeThreeDFetch: typeof fetch = async (_url, init) => {
    const h = new Headers(init?.headers)
    const auth = h.get('authorization') ?? ''
    const action = h.get('x-tc-action') ?? ''

    if (action === 'SubmitHunyuanTo3DProJob') {
      if (auth.includes('hy-3d.ck_t_u1-fail-submit/')) {
        return new Response('Service Unavailable', { status: 503 })
      }
      return new Response(
        JSON.stringify({ Response: { JobId: 'job-3d-777', Status: 'SUBMITTED', RequestId: 'r-sub' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    // QueryHunyuanTo3DProJob：任务只对原提交者 u2-owner 可见，u1 查会回 404 JobNotFound
    queriedByTokens.push(auth)
    if (!auth.includes('hy-3d.ck_t_u2-owner/')) {
      return new Response(
        JSON.stringify({ Response: { Error: { Code: 'ResourceNotFound.JobNotFound', Message: 'job not found' } } }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      )
    }
    pollCounter += 1
    // 模拟上游仅首次查到 DONE 时返回 ResultCreditConsumed=30，后续重复查询省略该字段
    const body = pollCounter === 1
      ? {
          Response: {
            JobId: 'job-3d-777',
            Status: 'DONE',
            ResultCreditConsumed: 30,
            ResultFile3Ds: [{ Type: 'GLB', Url: 'https://ai3d.cos.ap-guangzhou.myqcloud.com/m.glb' }],
          },
        }
      : {
          Response: {
            JobId: 'job-3d-777',
            Status: 'DONE',
            ResultFile3Ds: [{ Type: 'GLB', Url: 'https://ai3d.cos.ap-guangzhou.myqcloud.com/m.glb' }],
          },
        }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }

  // 1. 提交任务：u1 503 自动 failover 到 u2-owner 成功，登记归属台账
  const sub = await runMediaThreeDSubmit(
    env,
    { prompt: '青花瓷瓶', result_format: 'GLB' },
    { ledger, threeDOptions: { credentials: credMgr, fetchImpl: fakeThreeDFetch } },
  )
  assert.equal(sub.uid, 'u2-owner')
  assert.equal(sub.state.jobId, 'job-3d-777')

  // 2. 即使池首 u1-fail-submit 积分更高，查询也必须直接打给原提交号 u2-owner
  const q1 = await runMediaThreeDQuery(env, 'job-3d-777', {
    ledger,
    threeDOptions: { credentials: credMgr, fetchImpl: fakeThreeDFetch },
  })
  assert.equal(q1.uid, 'u2-owner')
  assert.equal(q1.newlyBilled, true)
  assert.equal(q1.state.credit, 30)
  assert.equal(queriedByTokens.length, 1, '命中台账时直接查 u2-owner，不应打 u1')

  // 3. 连续重复查询第 2、3 次：不再重复记账，但 cachedCredit 仍能补齐积分回执
  const q2 = await runMediaThreeDQuery(env, 'job-3d-777', {
    ledger,
    threeDOptions: { credentials: credMgr, fetchImpl: fakeThreeDFetch },
  })
  assert.equal(q2.newlyBilled, false)
  assert.equal(q2.cachedCredit, 30)

  const billedSuccesses = bucket.successes.filter((s) => s.costCredits !== undefined && s.costCredits > 0)
  assert.equal(billedSuccesses.length, 1, '多次查询 DONE 任务，积分扣减必须幂等只执行 1 次')
  assert.equal(billedSuccesses[0]?.costCredits, 30)
  assert.equal(bucket.accounts.find((a) => a.uid === 'u2-owner')?.credits, 70)

  // 4. 模拟进程重启（清空内存台账）：探测 u1 (404 不罚号) -> 命中 u2 自动收养！
  ledger.clear()
  const failuresBeforeProbe = bucket.failures.length
  const qAdopted = await runMediaThreeDQuery(env, 'job-3d-777', {
    ledger,
    threeDOptions: { credentials: credMgr, fetchImpl: fakeThreeDFetch },
  })
  assert.equal(qAdopted.uid, 'u2-owner')
  assert.equal(ledger.get('3d', 'job-3d-777')?.uid, 'u2-owner', '探测命中后必须自动收养进台账')
  assert.equal(bucket.failures.length, failuresBeforeProbe, '盲探 404 绝不触发 applyFailure 罚号')
})

test('🔴 HTTP Handlers：直调图像/视频/3D/搜索/抓取全链路记录 appendLog 且视频任务幂等记账', async () => {
  mediaTaskLedger.clear()
  const bucket: FakePoolBucket = {
    accounts: [makeAccount('u-main', { credits: 200 })],
    credentials: new Map([['u-main', makeCred('u-main', 'tok_main')]]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({
    global: bucket,
    THREE_D_TEMP_TOKEN: 'ck_t_static_for_http_test',
  } as unknown as Record<string, FakePoolBucket>)
  ;(env as unknown as Record<string, unknown>).THREE_D_TEMP_TOKEN = 'ck_t_static_for_http_test'

  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === 'https://a.myqcloud.com/1.png') {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }
    if (url.endsWith('/v2/images/generations') || url.endsWith('/v2/images/edits')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { created: 1700000000, data: [{ url: 'https://a.myqcloud.com/1.png' }], usage: { credit: 5 } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/v2/videos/generations')) {
      return new Response(
        JSON.stringify({ code: 0, data: { id: 'vid-task-1', status: 'queued' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/v2/videos/tasks')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            id: 'vid-task-1',
            status: 'completed',
            data: [{ url: 'https://v.myqcloud.com/out.mp4' }],
            usage: { output_video_duration: 5, credit: 50 },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/agenttool/v1/tcproxy')) {
      const h = new Headers(init?.headers)
      if (h.get('x-tc-action') === 'SubmitHunyuanTo3DProJob') {
        return new Response(
          JSON.stringify({ Response: { JobId: 'job-http-1', Status: 'SUBMITTED' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          Response: {
            JobId: 'job-http-1',
            Status: 'DONE',
            ResultCreditConsumed: 20,
            ResultFile3Ds: [{ Type: 'GLB', Url: 'https://ai3d.cos.ap-guangzhou.myqcloud.com/1.glb' }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/agenttool/v1/search')) {
      return new Response(
        JSON.stringify({
          query: '测试词',
          results: [{ title: '结果1', url: 'https://example.com/1', snippet: '摘要1' }],
          total_results: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/agenttool/v1/webfetch')) {
      return new Response(
        JSON.stringify({ url: 'https://example.com/1', title: '标题', content: '# 正文内容' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not mocked', { status: 404 })
  }

  try {
    // 1. 生图与改图
    const imgRes = await handleImageGenerations(
      new Request('https://gw/v1/images/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '一只宇航员猫咪' }),
      }),
      env,
    )
    assert.equal(imgRes.status, 200)
    const imgJson = (await imgRes.json()) as { data: Array<{ url: string }>; usage: { credit: number } }
    assert.equal(imgJson.data[0]?.url, 'https://a.myqcloud.com/1.png')
    assert.equal(imgJson.usage.credit, 5)

    const editRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits', {
        method: 'POST',
        body: JSON.stringify({ prompt: '加一顶帽子', image: 'https://a.myqcloud.com/1.png' }),
      }),
      env,
    )
    assert.equal(editRes.status, 200)

    // 2. 视频提交 + 两次重复轮询（验证幂等只扣一次 50 积分）
    const vidSub = await handleVideoGenerations(
      new Request('https://gw/v1/videos/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '海浪拍岸' }),
      }),
      env,
    )
    assert.equal(vidSub.status, 200)

    const vidPoll1 = await handleVideoTasks(
      new Request('https://gw/v1/videos/tasks', {
        method: 'POST',
        body: JSON.stringify({ task_id: 'vid-task-1' }),
      }),
      env,
    )
    const vidPoll2 = await handleVideoTasks(
      new Request('https://gw/v1/videos/tasks', {
        method: 'POST',
        body: JSON.stringify({ task_id: 'vid-task-1' }),
      }),
      env,
    )
    assert.equal(vidPoll1.status, 200)
    assert.equal(vidPoll2.status, 200)
    const vidBilled = bucket.successes.filter((s) => s.costCredits === 50)
    assert.equal(vidBilled.length, 1, '视频任务重复轮询必须只记一次 50 积分')

    // 3. 3D 提交 + POST /v1/3d/tasks + GET /v1/3d/:job_id（验证幂等只扣一次 20 积分）
    const d3Sub = await handleThreeDGenerations(
      new Request('https://gw/v1/3d/generations', {
        method: 'POST',
        body: JSON.stringify({ prompt: '木质宝箱', result_format: 'GLB' }),
      }),
      env,
    )
    assert.equal(d3Sub.status, 200)

    const d3PostPoll = await handleThreeDTasks(
      new Request('https://gw/v1/3d/tasks', {
        method: 'POST',
        body: JSON.stringify({ job_id: 'job-http-1' }),
      }),
      env,
    )
    const d3GetPoll = await handleThreeDJobGet(new Request('https://gw/v1/3d/job-http-1', { method: 'GET' }), env)
    assert.equal(d3PostPoll.status, 200)
    assert.equal(d3GetPoll.status, 200)
    const d3GetBody = (await d3GetPoll.json()) as { result_url: string; usage: { credit: number } }
    assert.equal(d3GetBody.result_url, 'https://ai3d.cos.ap-guangzhou.myqcloud.com/1.glb')
    assert.equal(d3GetBody.usage.credit, 20)
    const d3Billed = bucket.successes.filter((s) => s.costCredits === 20)
    assert.equal(d3Billed.length, 1, '3D POST/GET 重复查询必须只记一次 20 积分')

    // 4. 搜索与抓取
    const sRes = await handleSearch(
      new Request('https://gw/v1/search', { method: 'POST', body: JSON.stringify({ query: '测试词' }) }),
      env,
    )
    assert.equal(sRes.status, 200)
    const sJson = (await sRes.json()) as { total_results: number }
    assert.equal(sJson.total_results, 1)

    const fRes = await handleFetch(
      new Request('https://gw/v1/fetch', { method: 'POST', body: JSON.stringify({ url: 'https://example.com/1' }) }),
      env,
    )
    assert.equal(fRes.status, 200)

    assert.ok(bucket.logs.length >= 9, '所有媒体/视频/3D/搜索/抓取 HTTP 入口都必须写入面板日志 appendLog')
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('安全边界：COS 媒体代理后缀白名单防 SSRF 与子密钥模型白名单校验', () => {
  assert.equal(isAllowedMediaProxyUrl('https://ai3d-1258344703.cos.ap-guangzhou.myqcloud.com/mesh.glb'), true)
  assert.equal(isAllowedMediaProxyUrl('https://bucket.cos.ap-shanghai.tencentcos.cn/video.mp4'), true)
  assert.equal(isAllowedMediaProxyUrl('http://bucket.myqcloud.com/insecure.glb'), false, '必须强制 https')
  assert.equal(isAllowedMediaProxyUrl('https://evil-myqcloud.com/ssrf'), false, '伪造后缀域名必须拒绝')
  assert.equal(isAllowedMediaProxyUrl('https://169.254.169.254/latest/meta-data/'), false)

  const restrictedSubkey = {
    id: 'k1',
    name: 'only-chat',
    prefix: 'sk-1',
    hash: 'h',
    createdAt: 1,
    enabled: true,
    limits: {
      maxRequests: 0,
      maxTokens: 0,
      windowSeconds: 0,
      expiresAt: 0,
      allowedIps: [],
      models: ['deepseek-v4'],
    },
  }
  const denied = checkMediaSubkeyModel(restrictedSubkey, ['hy-3d', '3.1'])
  assert.equal(denied?.status, 403)

  const allowedSubkey = {
    ...restrictedSubkey,
    limits: { ...restrictedSubkey.limits, models: ['hy-3d'] },
  }
  assert.equal(checkMediaSubkeyModel(allowedSubkey, ['hy-3d', '3.1']), undefined)
})

test('🔴 语音路由：TTS 缺 done 截断自动换号且不罚号 + ASR response_format(json/text/400) + appendLog 记准账号与模型', async () => {
  const cnBucket: FakePoolBucket = {
    accounts: [
      makeAccount('c1-trunc', { realm: 'cn', provider: 'buddy', credits: 100 }),
      makeAccount('c2-good', { realm: 'cn', provider: 'buddy', credits: 90 }),
    ],
    credentials: new Map([
      [
        'c1-trunc',
        { ...makeCred('c1-trunc', 'tok_c1'), provider: 'buddy', extras: { realm: 'cn', domain: 'www.workbuddy.cn' } },
      ],
      [
        'c2-good',
        { ...makeCred('c2-good', 'tok_c2'), provider: 'buddy', extras: { realm: 'cn', domain: 'www.workbuddy.cn' } },
      ],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ cn: cnBucket })

  let asrUpstreamCalls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const h = new Headers(init?.headers)
    const auth = h.get('authorization') ?? ''

    if (url.endsWith('/v2/audio/speech')) {
      if (auth.includes('tok_c1')) {
        // c1 返回被 APISIX 半途掐断的 SSE（无 speech.audio.done）
        const cut = `data: ${JSON.stringify({ type: 'speech.audio.delta', audio: { data: btoa('cut!') } })}\n\n`
        return new Response(cut, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const ok =
        `data: ${JSON.stringify({ type: 'speech.audio.delta', audio: { data: btoa('full-pcm') } })}\n\n`
        + `data: ${JSON.stringify({ type: 'speech.audio.done' })}\n\n`
      return new Response(ok, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    if (url.endsWith('/agenttool/v1/asr')) {
      asrUpstreamCalls += 1
      return Response.json({ code: 0, text: '今天天气晴朗' })
    }
    return new Response('unexpected', { status: 404 })
  }

  const buildMultipartReq = (format?: string): Request => {
    const boundary = '----flr-asr-test'
    const enc = new TextEncoder()
    const parts: string[] = [
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFF....WAVE`,
    ]
    if (format !== undefined) {
      parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\n${format}`)
    }
    parts.push(`--${boundary}--\r\n`)
    return new Request('https://gw/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: enc.encode(parts.join('\r\n')),
    })
  }

  try {
    // 1. TTS：c1 截断 -> 自动换到 c2 拿到完整 WAV，且 c1 不记熔断惩罚
    const ttsRes = await handleAudioSpeech(
      new Request('https://gw/v1/audio/speech', {
        method: 'POST',
        body: JSON.stringify({ input: '测试语音合成', response_format: 'wav' }),
      }),
      env,
    )
    assert.equal(ttsRes.status, 200)
    assert.equal(ttsRes.headers.get('content-type'), 'audio/wav')
    const wavBytes = new Uint8Array(await ttsRes.arrayBuffer())
    assert.equal(new TextDecoder().decode(wavBytes.subarray(44)), 'full-pcm', '绝不能返回 c1 的半截音频')
    assert.equal(cnBucket.failures.length, 0, 'network 截断换号不应把 c1 喂入熔断')

    const ttsLog = cnBucket.logs.find((l) => l.model === 'hunyuan-tts-2.5' && l.status === 200)
    assert.ok(ttsLog, 'TTS 成功必须写入 model=hunyuan-tts-2.5 的请求台账')
    assert.equal(ttsLog.uid, 'c2-good', 'TTS 台账必须记录真实命中的账号 uid')

    // 2. 当所有账号的 TTS 流都被截断时，必须返回 502 且失败日志带最后尝试账号与状态码 502
    cnBucket.credentials.delete('c2-good')
    const ttsFailRes = await handleAudioSpeech(
      new Request('https://gw/v1/audio/speech', {
        method: 'POST',
        body: JSON.stringify({ input: '测试截断失败' }),
      }),
      env,
    )
    assert.equal(ttsFailRes.status, 502)
    const ttsErrLog = cnBucket.logs.find((l) => l.model === 'hunyuan-tts-2.5' && l.status === 502)
    assert.ok(ttsErrLog, '截断失败日志必须记录 status=502')
    assert.equal(ttsErrLog.uid, 'c1-trunc', '失败日志也应关联最后尝试的账号')

    // 3. ASR：response_format=text / json / 不支持的时间戳格式
    const asrTextRes = await handleAudioTranscriptions(buildMultipartReq('text'), env)
    assert.equal(asrTextRes.status, 200)
    assert.match(asrTextRes.headers.get('content-type') ?? '', /^text\/plain/)
    assert.equal(await asrTextRes.text(), '今天天气晴朗')

    const asrJsonRes = await handleAudioTranscriptions(buildMultipartReq('json'), env)
    assert.equal(asrJsonRes.status, 200)
    assert.deepEqual(await asrJsonRes.json(), { text: '今天天气晴朗', realm: 'cn' })

    const asrLog = cnBucket.logs.find((l) => l.model === 'hunyuan-asr' && l.status === 200)
    assert.ok(asrLog, 'ASR 成功必须写入 model=hunyuan-asr 的请求台账')
    assert.equal(asrLog.uid, 'c1-trunc')

    const callsBeforeBadFmt = asrUpstreamCalls
    for (const unsupported of ['srt', 'vtt', 'verbose_json']) {
      const badRes = await handleAudioTranscriptions(buildMultipartReq(unsupported), env)
      assert.equal(badRes.status, 400, `${unsupported} 必须返回 400`)
      const errBody = (await badRes.json()) as { error: { message: string } }
      assert.match(errBody.error.message, /json/)
    }
    assert.equal(asrUpstreamCalls, callsBeforeBadFmt, '不支持的 response_format 必须在打上游之前直接 400 拦截')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('🔴 视频提交：reference_* 素材归一化为对象数组 + 提交阶段 4xx 不罚号不换号', async () => {
  assert.deepEqual(
    normalizeVideoReferences(['https://cdn.example.com/1.png', { image_url: 'https://cdn.example.com/2.png' }, '', 123], 'image_url'),
    [{ image_url: 'https://cdn.example.com/1.png' }, { image_url: 'https://cdn.example.com/2.png' }],
  )
  assert.deepEqual(
    normalizeVideoReferences(['https://cdn.example.com/1.mp4', { url: 'https://cdn.example.com/2.mp4' }, { audio_url: 'wrong' }], 'video_url'),
    [{ video_url: 'https://cdn.example.com/1.mp4' }, { video_url: 'https://cdn.example.com/2.mp4' }],
  )
  assert.equal(normalizeVideoReferences('https://cdn.example.com/a.wav', 'audio_url'), undefined)

  const bucket: FakePoolBucket = {
    accounts: [
      makeAccount('g1', { credits: 200 }),
      makeAccount('g2', { credits: 150 }),
    ],
    credentials: new Map([
      ['g1', makeCred('g1', 'tok_g1')],
      ['g2', makeCred('g2', 'tok_g2')],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })

  let capturedBody: Record<string, unknown> | undefined
  let submitCalls = 0
  let mockMode: 'ok' | '400' | '422' = 'ok'
  const origFetch = globalThis.fetch
  globalThis.fetch = async (_input, init) => {
    submitCalls += 1
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    if (mockMode === '400') {
      return new Response(
        JSON.stringify({ code: 14407, msg: 'unsupported video duration: 1 seconds, supported range: 4-15 seconds' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )
    }
    if (mockMode === '422') {
      return new Response(
        JSON.stringify({ code: 2013, msg: 'media url unreachable' }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      )
    }
    return Response.json({ code: 0, data: { id: 'vid-ref-1', status: 'queued' } })
  }

  try {
    // 1. reference_images / reference_videos / reference_audios 自动转换，非法项跳过
    const okRes = await handleVideoGenerations(
      new Request('https://gw/v1/videos/generations', {
        method: 'POST',
        body: JSON.stringify({
          prompt: '角色转身挥手',
          reference_images: ['https://cdn.example.com/i1.png', { url: 'https://cdn.example.com/i2.png' }, ''],
          reference_videos: ['https://cdn.example.com/v1.mp4', { audio_url: 'bad-key' }],
          reference_audios: 'not-array',
        }),
      }),
      env,
    )
    assert.equal(okRes.status, 200)
    assert.deepEqual(capturedBody?.reference_images, [
      { image_url: 'https://cdn.example.com/i1.png' },
      { image_url: 'https://cdn.example.com/i2.png' },
    ])
    assert.deepEqual(capturedBody?.reference_videos, [{ video_url: 'https://cdn.example.com/v1.mp4' }])
    assert.equal('reference_audios' in (capturedBody ?? {}), false)

    // 2. 提交阶段 400 / 422 请求级错误：只打 1 次上游（不换 g2），且零账号惩罚
    for (const mode of ['400', '422'] as const) {
      mockMode = mode
      submitCalls = 0
      const badRes = await handleVideoGenerations(
        new Request('https://gw/v1/videos/generations', {
          method: 'POST',
          body: JSON.stringify({ prompt: '测试错误参数', seconds: 1 }),
        }),
        env,
      )
      assert.equal(badRes.status, 400, `视频提交 ${mode} 应映射为 400 请求错误`)
      assert.equal(submitCalls, 1, `视频提交 ${mode} 绝不能换号打第 2 个健康号`)
      assert.equal(bucket.failures.length, 0, `视频提交 ${mode} 绝不能给健康账号记失败惩罚`)
    }
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('🔴 /v1/fetch 边缘故障（15021 路由策略拒 / 15022 目标站连不上）：同分片立即止损不轮转且不罚号，支持跨分片回退', async () => {
  for (const edge of [
    { code: 15021, msg: 'edgebrowser: API error: domain rejected by via routing policy' },
    { code: 15022, msg: 'edgebrowser: API error: net::ERR_CONNECTION_REFUSED' },
  ]) {
    const cnBucket: FakePoolBucket = {
      accounts: [
        makeAccount('c1', { realm: 'cn', provider: 'buddy' }),
        makeAccount('c2', { realm: 'cn', provider: 'buddy' }),
        makeAccount('c3', { realm: 'cn', provider: 'buddy' }),
      ],
      credentials: new Map([
        ['c1', { ...makeCred('c1', 'tok_c1'), provider: 'buddy', extras: { realm: 'cn' } }],
        ['c2', { ...makeCred('c2', 'tok_c2'), provider: 'buddy', extras: { realm: 'cn' } }],
        ['c3', { ...makeCred('c3', 'tok_c3'), provider: 'buddy', extras: { realm: 'cn' } }],
      ]),
      logs: [],
      usages: [],
      failures: [],
      successes: [],
      putCalls: [],
    }
    const globalBucket: FakePoolBucket = {
      accounts: [],
      credentials: new Map(),
      logs: [],
      usages: [],
      failures: [],
      successes: [],
      putCalls: [],
    }
    const env = createFakeEnv({ cn: cnBucket, global: globalBucket })

    const webfetchAuths: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const h = new Headers(init?.headers)
      if (url.endsWith('/agenttool/v1/webfetch')) {
        const auth = h.get('authorization') ?? ''
        webfetchAuths.push(auth)
        if (url.startsWith('https://www.workbuddy.ai')) {
          return Response.json({ url: 'https://docs.example.com/a', title: 'Global OK', content: '# 跨分片成功' })
        }
        return new Response(JSON.stringify({ code: edge.code, msg: edge.msg }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        })
      }
      // 模拟直连也连不上目标站
      return new Response('Gateway Timeout', { status: 504 })
    }

    try {
      // 仅 CN 池有 3 个号时：c1 命中 15021/15022 后同分片立即停手（c2/c3 不被打），且零惩罚
      const failRes = await handleFetch(
        new Request('https://gw/v1/fetch?realm=cn', {
          method: 'POST',
          body: JSON.stringify({ url: 'https://docs.example.com/a' }),
        }),
        env,
      )
      assert.equal(failRes.status, 502)
      assert.deepEqual(webfetchAuths, ['Bearer tok_c1'], `${edge.code} 同分片只允许打 1 个号，不得轮转 c2/c3`)
      assert.equal(cnBucket.failures.length, 0, `${edge.code} 边缘错误绝不能罚健康账号`)

      // 加入 1 个国际版号后：
      // ① 显式 ?realm=cn 严格单域：命中边缘故障后仍只停留在 CN 分片（502），不得越界打 global
      globalBucket.accounts.push(makeAccount('g1', { realm: 'global', provider: 'workbuddy' }))
      globalBucket.credentials.set('g1', makeCred('g1', 'tok_g1'))
      webfetchAuths.length = 0

      const strictCnRes = await handleFetch(
        new Request('https://gw/v1/fetch?realm=cn', {
          method: 'POST',
          body: JSON.stringify({ url: 'https://docs.example.com/a' }),
        }),
        env,
      )
      assert.equal(strictCnRes.status, 502)
      assert.deepEqual(webfetchAuths, ['Bearer tok_c1'], `${edge.code} 显式 realm=cn 应严格单域不跨分片`)

      // ② 未指定 realm（auto 模式）：优先分片命中边缘故障跳过同分片其余号并跨分片回退到另一分片返回 200
      webfetchAuths.length = 0
      const crossRes = await handleFetch(
        new Request('https://gw/v1/fetch', {
          method: 'POST',
          body: JSON.stringify({ url: 'https://docs.example.com/a' }),
        }),
        env,
      )
      assert.equal(crossRes.status, 200)
      assert.ok(webfetchAuths.includes('Bearer tok_g1'), `${edge.code} auto 模式应跨分片回退到 g1`)
      assert.equal(cnBucket.failures.length, 0)
    } finally {
      globalThis.fetch = origFetch
    }
  }
})

test('v2.4.5 回归：CN 视频直走 www.workbuddy.cn + desktopHeaders（无 X-Codebuddy-Request）+ exclude 键对齐', async () => {
  const cnBucket: FakePoolBucket = {
    accounts: [
      makeAccount('cn-v1', { realm: 'cn', provider: 'buddy', credits: 100 }),
      makeAccount('cn-v2', { realm: 'cn', provider: 'buddy', credits: 90 }),
    ],
    credentials: new Map([
      ['cn-v1', { ...makeCred('cn-v1', 'tok_cn_v1'), provider: 'buddy', extras: { realm: 'cn' } }],
      ['cn-v2', { ...makeCred('cn-v2', 'tok_cn_v2'), provider: 'buddy', extras: { realm: 'cn' } }],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ cn: cnBucket })
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))

  // 1. exclude 必须兼容 ${realm}:${uid} 键
  const excluded = await selectMediaCandidates(pool, 'cn', 'buddy', {
    exclude: new Set(['cn:cn-v1']),
  })
  assert.deepEqual(excluded.map((a) => a.uid), ['cn-v2'])

  // 2. CN 视频请求必须走 www.workbuddy.cn 且不带 X-Codebuddy-Request / X-No-Enterprise-Id
  let hitUrl = ''
  let hitHeaders: Headers | undefined
  let hitBody: Record<string, unknown> | undefined
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    hitUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    hitHeaders = new Headers(init?.headers)
    hitBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    return Response.json({ code: 0, data: { id: 'cn-vid-1', status: 'queued' } })
  }
  try {
    const res = await handleVideoGenerations(
      new Request('https://gw/v1/videos/generations?realm=cn', {
        method: 'POST',
        body: JSON.stringify({ prompt: '海边日落', resolution: '768P', enable_audio: true }),
      }),
      env,
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as { id: string; realm: string }
    assert.equal(body.id, 'cn-vid-1')
    assert.equal(body.realm, 'cn')
    assert.equal(hitUrl, 'https://www.workbuddy.cn/v2/videos/generations')
    assert.equal(hitBody?.model, 'minimax-video-h3')
    assert.equal(hitHeaders?.get('x-codebuddy-request'), null)
    assert.equal(hitHeaders?.get('x-no-enterprise-id'), null)
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('v2.4.5 回归：非对话媒体模型过滤 + auth_error 软冷却 + 11140/11128 立即止损', async () => {
  const { isNonChatModel } = await import('../src/gateway/models.ts')
  for (const id of [
    'hy-image-3.5-official',
    'minimax-image-h3',
    'minimax-image-h3-highspeed',
    'kling-image-v4',
    'custom-model-happywan',
    'custom-model-happywan-prime',
    'minimax-video-h3-lite',
    'minimax-video-h3-highspeed',
    'pixverse-video-v7',
    'kling-video-v4.5-preview',
    'kling-video-v4',
    'kling-video-v4-flash',
    'hunyuan-image-v3.0-art',
  ]) {
    assert.equal(isNonChatModel(id), true, `应过滤非对话媒体模型: ${id}`)
  }
  assert.equal(isNonChatModel({ id: 'custom-vid', videoGeneration: true }), true)
  assert.equal(isNonChatModel({ id: 'custom-img', imageGeneration: true }), true)
  assert.equal(isNonChatModel('deepseek-v4.1-flash-sg'), false)

  // 11140 必须仅罚当前号并立刻止损（不打第 2 个号）
  const bucket: FakePoolBucket = {
    accounts: [makeAccount('g1', { credits: 100 }), makeAccount('g2', { credits: 90 })],
    credentials: new Map([
      ['g1', makeCred('g1', 'tok_g1')],
      ['g2', makeCred('g2', 'tok_g2')],
    ]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })
  let calls = 0
  await assert.rejects(() =>
    executeMediaWithFailover(
      env,
      [{ realm: 'global', providerId: 'workbuddy' }],
      async () => {
        calls += 1
        const { UpstreamError } = await import('../src/upstream/client.ts')
        throw new UpstreamError({ kind: 'request_illegal', httpStatus: 403, code: 11140, message: 'restricted', detail: '' })
      },
    ),
  )
  assert.equal(calls, 1, '11140 不得换号连坐')
  assert.equal(bucket.failures.length, 1)
  assert.equal(bucket.failures[0]?.kind, 'restricted')

  // 无 refreshToken 的 401 auth_error 必须写入软冷却惩罚
  bucket.failures.length = 0
  bucket.credentials.set('g1', { ...makeCred('g1', 'tok_g1'), refreshToken: '' })
  bucket.credentials.set('g2', { ...makeCred('g2', 'tok_g2'), refreshToken: '' })
  await assert.rejects(() =>
    executeMediaWithFailover(
      env,
      [{ realm: 'global', providerId: 'workbuddy' }],
      async () => {
        const { UpstreamError } = await import('../src/upstream/client.ts')
        throw new UpstreamError({ kind: 'auth_error', httpStatus: 401, message: 'unauthorized', detail: '' })
      },
    ),
  )
  assert.ok(bucket.failures.some((f) => f.uid === 'g1' && f.kind === 'soft'), 'auth_error 必须冷却死号防止饿死健康号')
})

test('v2.4.5 回归：parseAudioMultipart 支持 LF 换行与 webFetch 不吞 401', async () => {
  const { parseAudioMultipart } = await import('../src/upstream/audio.ts')
  const { webFetch } = await import('../src/upstream/media.ts')
  const enc = new TextEncoder()
  const lfBody = enc.encode(
    '--lfbound\nContent-Disposition: form-data; name="file"; filename="a.wav"\nContent-Type: audio/wav\n\nRIFFDATA\n--lfbound--\n',
  )
  const parsed = parseAudioMultipart(lfBody, 'multipart/form-data; boundary=lfbound')
  assert.equal(new TextDecoder().decode(parsed.data), 'RIFFDATA')

  const origFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (u.endsWith('/agenttool/v1/webfetch')) {
      return new Response(JSON.stringify({ code: 401, msg: 'token expired' }), { status: 401 })
    }
    throw new Error('不应回退直连抓取')
  }
  try {
    await assert.rejects(
      () => webFetch({ uid: 'u1', accessToken: 'bad', realm: 'global' }, {} as Env, { url: 'https://example.com' }),
      (err: unknown) => err instanceof Error && /401|auth_error|token expired/.test(err.message),
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('v2.4.5 红队回归：TaskOwnership 子密钥隔离、parseAudioMultipart 边界与 redactThreeDSecrets', async () => {
  const { parseAudioMultipart } = await import('../src/upstream/audio.ts')
  const { redactThreeDSecrets } = await import('../src/upstream/three-d.ts')

  // 1. 边界长度与行首校验（--lbx 不得误切分 --lb）
  const enc = new TextEncoder()
  assert.throws(() => parseAudioMultipart(enc.encode('x'), `multipart/form-data; boundary=${'a'.repeat(201)}`))
  const trickBody = enc.encode(
    '--lb\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\nDATA--lbxNO\r\n--lb--\r\n',
  )
  const parsed = parseAudioMultipart(trickBody, 'multipart/form-data; boundary=lb')
  assert.equal(new TextDecoder().decode(parsed.data), 'DATA--lbxNO')

  // 2. redactThreeDSecrets 脱敏 Credential 与 X-Device-Token
  const redacted = redactThreeDSecrets('Authorization: TC3 Credential=AKID12345/2026/ai3d, Signature=deadbeef X-Device-Token: v3:secret-tok')
  assert.ok(!redacted.includes('AKID12345'))
  assert.ok(!redacted.includes('deadbeef'))
  assert.ok(!redacted.includes('secret-tok'))

  // 3. TaskOwnership 子密钥绑定隔离（subkey-B 不得查询 subkey-A 提交的任务）
  mediaTaskLedger.clear()
  const bucket: FakePoolBucket = {
    accounts: [makeAccount('g1', { credits: 100 })],
    credentials: new Map([['g1', makeCred('g1', 'tok_g1')]]),
    logs: [],
    usages: [],
    failures: [],
    successes: [],
    putCalls: [],
  }
  const env = createFakeEnv({ global: bucket })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (u.endsWith('/v2/videos/generations')) {
      return Response.json({ code: 0, data: { id: 'vid-owner-1', status: 'queued' } })
    }
    if (u.endsWith('/v2/videos/tasks')) {
      return Response.json({ code: 0, data: { id: 'vid-owner-1', status: 'completed', data: [{ url: 'https://a.myqcloud.com/v.mp4' }] } })
    }
    return new Response('nope', { status: 404 })
  }
  try {
    const subRes = await handleVideoGenerations(
      new Request('https://gw/v1/videos/generations?realm=global', {
        method: 'POST',
        body: JSON.stringify({ prompt: '一只猫' }),
      }),
      env,
      undefined,
      { subkeyId: 'sub-A' },
    )
    assert.equal(subRes.status, 200)

    const otherRes = await handleVideoTasks(
      new Request('https://gw/v1/videos/tasks?realm=global', {
        method: 'POST',
        body: JSON.stringify({ task_id: 'vid-owner-1' }),
      }),
      env,
      undefined,
      { subkeyId: 'sub-B' },
    )
    assert.equal(otherRes.status, 404, 'sub-B 不得读取 sub-A 的任务')

    const sameRes = await handleVideoTasks(
      new Request('https://gw/v1/videos/tasks?realm=global', {
        method: 'POST',
        body: JSON.stringify({ task_id: 'vid-owner-1' }),
      }),
      env,
      undefined,
      { subkeyId: 'sub-A' },
    )
    assert.equal(sameRes.status, 200)
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('v2.4.6 回归：3D 临时凭证头补齐 X-Device-Token/X-Domain、视频官方会话头与参数归一化', async () => {
  const { pushDeviceToken, resetDeviceTokenStateForTests } = await import('../src/upstream/device-token.ts')
  const { fetchClientTempKey } = await import('../src/upstream/three-d.ts')
  const { normalizeVideoInputForModel, defaultImageModelForRealm } = await import('../src/upstream/media.ts')

  // 1. 3D 签发临时云凭证必须带 X-Device-Token 与 X-Domain（防止 CN 首步裸 POST 触发 12153）
  resetDeviceTokenStateForTests()
  pushDeviceToken('v3:test-cn-device-tok-3d', { realm: 'cn', source: 'push' })
  try {
    let keyHeaders: Headers | undefined
    await fetchClientTempKey(
      { uid: 'cn-3d-1', accessToken: 'oauth_tok_cn', realm: 'cn', enterpriseId: 'ent-1' },
      {} as Env,
      {
        fetchImpl: async (_url, init) => {
          keyHeaders = new Headers(init?.headers)
          return Response.json({ code: 0, data: { key: 'ck_t_mock_key', expires_at: Math.floor(Date.now() / 1000) + 900 } })
        },
      },
    )
    assert.equal(keyHeaders?.get('x-device-token'), 'v3:test-cn-device-tok-3d')
    assert.equal(keyHeaders?.get('x-domain'), 'www.workbuddy.cn')
    assert.equal(keyHeaders?.get('x-enterprise-id'), 'ent-1')
    assert.equal(keyHeaders?.get('x-tenant-id'), 'ent-1')
  } finally {
    resetDeviceTokenStateForTests()
  }

  // 2. 视频参数按模型归一化（避免跨模型/自动路由触发互斥拒单）
  const mm = normalizeVideoInputForModel('minimax-video-h3', {
    seconds: 3,
    aspectRatio: 'adaptive',
    resolution: '1080P',
    enableAudio: false,
  })
  assert.equal(mm.seconds, 4)
  assert.equal(mm.aspectRatio, 'adaptive')
  assert.equal(mm.resolution, '2K')
  assert.equal(mm.enableAudio, undefined, 'minimax-video-h3 always-on 不发 enable_audio: false')

  const kl = normalizeVideoInputForModel('kling-video-v3', {
    seconds: 5,
    aspectRatio: 'adaptive',
    resolution: '768P',
    enableAudio: false,
  })
  assert.equal(kl.seconds, 5)
  assert.equal(kl.aspectRatio, '16:9')
  assert.equal(kl.resolution, '720P')
  assert.equal(kl.enableAudio, false)

  const px = normalizeVideoInputForModel('pixverse-video-v7', {
    seconds: 2,
    aspectRatio: 'adaptive',
    resolution: '2K',
  })
  assert.equal(px.seconds, 4)
  assert.equal(px.aspectRatio, '16:9')
  assert.equal(px.resolution, '1080P')

  // 3. CN 默认文生图模型为 hunyuan-image-v3.0-art
  assert.equal(defaultImageModelForRealm('cn', false), 'hunyuan-image-v3.0-art')
  assert.equal(defaultImageModelForRealm('cn', true), 'hunyuan-image-alpha-edit')

  // 4. 显式 realm 与专属模型冲突必须返回 400（不得静默跨域），且 CN 视频携带会话头族
  const env = createFakeEnv({
    cn: {
      accounts: [makeAccount('cn-1', { realm: 'cn', provider: 'buddy', credits: 100 })],
      credentials: new Map([['cn-1', makeCred('cn-1', 'tok_cn1', 'cn', 'buddy')]]),
      logs: [], usages: [], failures: [], successes: [], putCalls: [],
    },
    global: {
      accounts: [makeAccount('gl-1', { credits: 100 })],
      credentials: new Map([['gl-1', makeCred('gl-1', 'tok_gl1')]]),
      logs: [], usages: [], failures: [], successes: [], putCalls: [],
    },
  })

  const conflictVid = await handleVideoGenerations(
    new Request('https://gw/v1/videos/generations?realm=cn', {
      method: 'POST',
      body: JSON.stringify({ prompt: '测试', model: 'pixverse-video-v7' }),
    }),
    env,
  )
  assert.equal(conflictVid.status, 400)

  const conflictImg = await handleImageGenerations(
    new Request('https://gw/v1/images/generations?realm=cn', {
      method: 'POST',
      body: JSON.stringify({ prompt: '测试', model: 'hy-image-3.5' }),
    }),
    env,
  )
  assert.equal(conflictImg.status, 400)

  // 5. CN hunyuan-image-v3.0-art 改图自动映射为 hunyuan-image-alpha-edit + 过滤 quality/style + revise 包装
  let imgBody: Record<string, unknown> | undefined
  let vidHeaders: Headers | undefined
  let queryHeaders: Headers | undefined
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (u.endsWith('/v2/images/edits')) {
      imgBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return Response.json({ code: 0, data: { created: 1, data: [{ url: 'https://a.myqcloud.com/i.png' }], usage: { credit: 1 } } })
    }
    if (u.endsWith('/v2/videos/generations')) {
      vidHeaders = new Headers(init?.headers)
      return Response.json({ code: 0, data: { id: 'cn-sess-vid', status: 'queued' } })
    }
    if (u.endsWith('/v2/videos/tasks')) {
      queryHeaders = new Headers(init?.headers)
      return Response.json({ code: 0, data: { id: 'cn-sess-vid', status: 'completed', data: [{ url: 'https://a.myqcloud.com/v.mp4' }] } })
    }
    return new Response('nope', { status: 404 })
  }
  try {
    mediaTaskLedger.clear()
    const editRes = await handleImageEdits(
      new Request('https://gw/v1/images/edits?realm=cn', {
        method: 'POST',
        body: JSON.stringify({
          prompt: '改色',
          image: ['data:image/png;base64,iVBORw0KGgo='],
          model: 'hunyuan-image-v3.0-art',
          quality: 'high',
          style: 'vivid',
          revise: true,
        }),
      }),
      env,
    )
    assert.equal(editRes.status, 200)
    assert.equal(imgBody?.model, 'hunyuan-image-alpha-edit')
    assert.equal('quality' in (imgBody ?? {}), false)
    assert.equal('style' in (imgBody ?? {}), false)
    assert.deepEqual(imgBody?.revise, { value: true })

    const vRes = await handleVideoGenerations(
      new Request('https://gw/v1/videos/generations?realm=cn', {
        method: 'POST',
        body: JSON.stringify({ prompt: '海浪', model: 'minimax-video-h3' }),
      }),
      env,
    )
    assert.equal(vRes.status, 200)
    assert.ok(vidHeaders?.get('x-conversation-id'))
    assert.equal(vidHeaders?.get('x-request-id'), vidHeaders?.get('x-conversation-message-id'))
    assert.equal(vidHeaders?.get('x-agent-intent'), 'craft')
    assert.equal(vidHeaders?.get('x-codebuddy-request'), null)
    assert.equal(vidHeaders?.get('x-no-enterprise-id'), null)

    const qRes = await handleVideoTasks(
      new Request('https://gw/v1/videos/tasks?realm=cn', {
        method: 'POST',
        body: JSON.stringify({ task_id: 'cn-sess-vid' }),
      }),
      env,
    )
    assert.equal(qRes.status, 200)
    assert.equal(queryHeaders?.get('x-conversation-id'), vidHeaders?.get('x-conversation-id'))
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('v2.4.6 回归：wait=true 自动风控跨引擎回退 + 子密钥 allowedRealms 分片隔离 + search_fetch 返回 realm', async () => {
  mediaTaskLedger.clear()
  const env = createFakeEnv({
    global: {
      accounts: [makeAccount('gl-1', { credits: 100 }), makeAccount('gl-2', { credits: 95 })],
      credentials: new Map([
        ['gl-1', makeCred('gl-1', 'tok_gl1')],
        ['gl-2', makeCred('gl-2', 'tok_gl2')],
      ]),
      logs: [], usages: [], failures: [], successes: [], putCalls: [],
    },
    cn: {
      accounts: [makeAccount('cn-1', { realm: 'cn', provider: 'buddy', credits: 100 })],
      credentials: new Map([['cn-1', makeCred('cn-1', 'tok_cn1', 'cn', 'buddy')]]),
      logs: [], usages: [], failures: [], successes: [], putCalls: [],
    },
  })

  const submittedModels: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (u.endsWith('/v2/videos/generations')) {
      const b = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
      submittedModels.push(b.model ?? '')
      const id = submittedModels.length === 1 ? 'kling-risk-1' : 'minimax-ok-2'
      return Response.json({ code: 0, data: { id, status: 'queued' } })
    }
    if (u.endsWith('/v2/videos/tasks')) {
      const b = JSON.parse(String(init?.body ?? '{}')) as { task_id?: string }
      if (b.task_id === 'kling-risk-1') {
        return Response.json({ code: 0, data: { id: 'kling-risk-1', status: 'failed', error: { message: 'Failure to pass the risk control system' } } })
      }
      return Response.json({ code: 0, data: { id: 'minimax-ok-2', status: 'completed', data: [{ url: 'https://a.myqcloud.com/ok.mp4' }], usage: { credit: 18 } } })
    }
    if (u.endsWith('/agenttool/v1/search')) {
      return Response.json({ query: 'hi', results: [{ title: 'T', url: 'https://example.com', snippet: 'S' }] })
    }
    if (u.endsWith('/agenttool/v1/webfetch')) {
      return Response.json({ url: 'https://example.com', title: 'T', content: 'C' })
    }
    return new Response('nope', { status: 404 })
  }
  try {
    const out = await runMediaVideoSubmit(
      env,
      { prompt: '测试风控自动换引擎', wait: true, timeoutSeconds: 60 },
      { ledger: mediaTaskLedger, pollIntervalMs: 10 },
    )
    assert.deepEqual(submittedModels, ['kling-video-v3', 'minimax-video-h3'])
    assert.equal(out.completedTask?.status, 'completed')
    assert.equal(out.model, 'minimax-video-h3')

    // allowedRealms 仅放行 cn 时打 global 必须 403
    const deniedSearch = await handleSearch(
      new Request('https://gw/v1/search?realm=global', {
        method: 'POST',
        body: JSON.stringify({ query: 'hi' }),
      }),
      env,
      undefined,
      { allowedRealms: new Set(['cn']) },
    )
    assert.equal(deniedSearch.status, 403)

    const denied3d = await handleThreeDGenerations(
      new Request('https://gw/v1/3d/generations?realm=global', {
        method: 'POST',
        body: JSON.stringify({ prompt: 'a sword' }),
      }),
      env,
      undefined,
      { allowedRealms: new Set(['cn']) },
    )
    assert.equal(denied3d.status, 403)

    // handleSearchFetch 响应必须带 realm
    const sfRes = await handleSearchFetch(
      new Request('https://gw/v1/tools/search_fetch?realm=global', {
        method: 'POST',
        body: JSON.stringify({ query: 'hi' }),
      }),
      env,
    )
    assert.equal(sfRes.status, 200)
    const sfBody = (await sfRes.json()) as { realm?: string }
    assert.equal(sfBody.realm, 'global')
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})

test('v2.4.6 红队 P1 回归：备选引擎提交成功后轮询抛错不得再提交第 3 引擎或吞掉错位状态', async () => {
  mediaTaskLedger.clear()
  const env = createFakeEnv({
    global: {
      accounts: [makeAccount('gl-1', { credits: 100 })],
      credentials: new Map([['gl-1', makeCred('gl-1', 'tok_gl1')]]),
      logs: [], usages: [], failures: [], successes: [], putCalls: [],
    },
  })
  const submittedModels: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (u.endsWith('/v2/videos/generations')) {
      const b = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
      submittedModels.push(b.model ?? '')
      return Response.json({ code: 0, data: { id: `task-${submittedModels.length}`, status: 'queued' } })
    }
    if (u.endsWith('/v2/videos/tasks')) {
      const b = JSON.parse(String(init?.body ?? '{}')) as { task_id?: string }
      if (b.task_id === 'task-1') {
        return Response.json({ code: 0, data: { id: 'task-1', status: 'failed', error: { message: 'Failure to pass the risk control system' } } })
      }
      return new Response('upstream boom', { status: 500 })
    }
    return new Response('nope', { status: 404 })
  }
  try {
    await assert.rejects(
      () => runMediaVideoSubmit(env, { prompt: '测试轮询抛错止损', wait: true, timeoutSeconds: 60 }, { ledger: mediaTaskLedger, pollIntervalMs: 10 }),
      /500|upstream boom/,
    )
    assert.deepEqual(submittedModels, ['kling-video-v3', 'minimax-video-h3'], '轮询抛错绝不能再提交多余备选引擎或吞错混拼旧 failed 状态')
  } finally {
    globalThis.fetch = origFetch
    mediaTaskLedger.clear()
  }
})
