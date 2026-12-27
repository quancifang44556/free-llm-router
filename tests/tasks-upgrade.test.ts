/**
 * 成长任务全量升级单测：
 * 1. 国服默认列表 + `mp` 列表自动合并回读与领奖（`Library_read` 仅在 mp 下发时仍能回读+Web 领奖）；
 * 2. 国际版（`global`）绝不发送任何小程序 `mp` 请求头；
 * 3. `wb_wechat_oa_subscribe_task` 走 `mp` 口径 accept/claim；
 * 4. 国服 `skill_share` 四步全自动判据链（accept → market/skill/list → c2c/channels 二次 JSON `asset_ref` → `skill_share_channel_action`）；
 * 5. 小程序 `Sequential_Tasks_1` / `Sequential_Tasks_2` 自动化与 `locked` 秒跳；
 * 6. 猫猫旅行 `record_id` / `travel/config` / `buddyQuota` `affordable` 与 `buddyBox` 防覆盖旅行记录状态机。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { Env } from '../src/env.ts'
import {
  buildSkillShareBody,
  findTaskByCode,
  isCnRealm,
  isMpTask,
  listTasks,
} from '../src/upstream/tasks.ts'
import { buddyQuota, travelClaim, travelDepart, travelStatus } from '../src/upstream/travel.ts'
import { executeAction } from '../src/taskrunner/actions.ts'

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

function installFetchMock(handler: (call: RecordedCall) => Response): {
  calls: RecordedCall[]
  restore: () => void
} {
  const realFetch = globalThis.fetch
  const calls: RecordedCall[] = []
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v
    })
    const body = typeof init.body === 'string' ? init.body : ''
    const call: RecordedCall = {
      url: String(input),
      method: init.method ?? 'GET',
      headers,
      body,
    }
    calls.push(call)
    return handler(call)
  }) as unknown as typeof fetch

  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch
    },
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

test('🔴 国服 listTasks / findTaskByCode 自动合并默认口径与 mp 口径（修复 Library_read 仅在 mp 下发被误判缺失）', async () => {
  const m = installFetchMock((call) => {
    const isMp = call.headers['x-client-platform'] === 'miniprogram' || call.headers['x-platform'] === 'wechatmp'
    if (isMp) {
      return json({
        code: 0,
        data: {
          tasks: [
            { task_code: 'Library_read', current: 1, target: 1, accept_status: 'accepted', reward_credit: 50 },
            { task_code: 'wb_wechat_oa_subscribe_task', current: 0, target: 1, accept_status: 'not_accepted' },
          ],
        },
      })
    }
    return json({
      code: 0,
      data: {
        tasks: [{ task_code: 'chat_5', current: 5, target: 5, accept_status: 'accepted', reward_credit: 100 }],
      },
    })
  })
  try {
    const all = await listTasks({ uid: 'u-cn', accessToken: 'tok', realm: 'cn' }, {} as Env)
    assert.deepEqual(
      all.map((t) => t.taskCode),
      ['chat_5', 'Library_read', 'wb_wechat_oa_subscribe_task'],
    )
    const lib = await findTaskByCode({ uid: 'u-cn', accessToken: 'tok', realm: 'cn' }, {} as Env, 'Library_read')
    assert.equal(lib?.claimable, true, '仅在 mp 列表出现的 Library_read 也必须被回读为可领')
    // Library_read 领奖仍走 Web 权威路径（非 mp 任务），而公众号订阅任务走 mp 口径
    assert.equal(isMpTask('Library_read'), false)
    assert.equal(isMpTask('wb_wechat_oa_subscribe_task'), true)
  } finally {
    m.restore()
  }
})

test('🔴 国际版（global / workbuddy）绝不发送任何小程序 mp 请求头，且仅发国际 5.12.5 X-Client-* 三头（不泄漏国内 5.13.1）', async () => {
  assert.equal(isCnRealm('cn'), true)
  assert.equal(isCnRealm('buddy'), true)
  assert.equal(isCnRealm('global'), false)
  assert.equal(isCnRealm('workbuddy'), false)

  const m = installFetchMock(() =>
    json({
      code: 0,
      data: {
        tasks: [{ task_code: 'chat_5', current: 0, target: 5, accept_status: 'not_accepted' }],
      },
    }),
  )
  try {
    const tasks = await listTasks({ uid: 'u-gl', accessToken: 'tok', realm: 'global' }, {} as Env)
    assert.equal(tasks.length, 1)
    assert.equal(m.calls.length, 1, '国际版只允许打 1 次默认任务列表，严禁再打 mp 支路')
    assert.equal(m.calls[0]?.headers['origin'], undefined, 'desktopHeaders 不再发送伪浏览器 Origin')
    assert.equal(m.calls[0]?.headers['x-domain'], 'www.workbuddy.ai', '裸 uid 国际版必须带国际 X-Domain')
    assert.equal(m.calls[0]?.headers['x-client-version'], '5.13.4', '国际版应发送 5.13.4（不得泄漏国内 5.13.2）')
    assert.equal(m.calls[0]?.headers['x-client-platform'], 'windows', '国际版应发送 windows（绝不能出现 miniprogram）')
    assert.equal(m.calls[0]?.headers['x-client-product'], 'workbuddy-ai', '国际版应发送 workbuddy-ai（不得泄漏国内 WorkBuddy）')
    assert.equal(m.calls[0]?.headers['x-platform'], undefined)

    const { acceptTasks } = await import('../src/upstream/tasks.ts')
    await acceptTasks({ uid: 'u-gl', accessToken: 'tok', realm: 'global' }, {} as Env, ['chat_5'])
    assert.equal(m.calls.length, 2)
    assert.equal(m.calls[1]?.headers['origin'], undefined)
    assert.equal(m.calls[1]?.headers['x-domain'], 'www.workbuddy.ai')
    assert.equal(m.calls[1]?.headers['x-client-version'], '5.13.4')
    assert.equal(m.calls[1]?.headers['x-client-platform'], 'windows')
    assert.equal(m.calls[1]?.headers['x-client-product'], 'workbuddy-ai')

    const explicitMp = await listTasks(
      { uid: 'u-gl', accessToken: 'tok', realm: 'global' },
      {} as Env,
      { mp: true },
    )
    assert.deepEqual(explicitMp, [])
    assert.equal(m.calls.length, 2, '显式传 mp:true 时国际版也必须直接短路返回空，0 次网络请求')
  } finally {
    m.restore()
  }
})

test('acceptPending：wb_wechat_oa_subscribe_task 走 mp 头 accept，桌面任务走桌面头 accept', async () => {
  const m = installFetchMock((call) => {
    if (call.method === 'GET') {
      const isMp = call.headers['x-client-platform'] === 'miniprogram'
      return json({
        code: 0,
        data: {
          tasks: isMp
            ? [
                { task_code: 'wb_wechat_oa_subscribe_task', current: 0, target: 1, accept_status: 'not_accepted' },
                { task_code: 'Sequential_Tasks_2', current: 0, target: 1, accept_status: 'not_accepted', locked: true },
              ]
            : [{ task_code: 'skill_share', current: 0, target: 1, accept_status: 'not_accepted' }],
        },
      })
    }
    return json({ code: 0, data: {} })
  })
  try {
    const r = await executeAction(
      { code: '_probe', action: 'acceptPending', delayMs: 0 },
      { uid: 'u-cn', nickname: 'n', realm: 'cn', accessToken: 'tok', now: Date.now() },
      {} as Env,
    )
    assert.equal(r.ok, true)
    const accepts = m.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/v2/activity/growth/tasks/accept'))
    assert.equal(accepts.length, 2, '桌面与 mp 应分两次独立 accept（locked 任务跳过）')
    const desktopBody = JSON.parse(accepts[0]!.body) as { task_codes: string[] }
    const mpBody = JSON.parse(accepts[1]!.body) as { task_codes: string[] }
    assert.deepEqual(desktopBody.task_codes, ['skill_share'])
    assert.deepEqual(mpBody.task_codes, ['wb_wechat_oa_subscribe_task'])
    assert.equal(accepts[1]!.headers['x-client-platform'], 'miniprogram')
  } finally {
    m.restore()
  }
})

test('🔴 skill_share 四步判据链：accept → 真实市场技能 → 二次 JSON 字符串 asset_ref → wechat/success/channel_id 上报', async () => {
  // 1. 纯函数协议校验：asset_ref 必须是字符串而非嵌套对象
  const rawShareBody = buildSkillShareBody({ skillId: 'sk_real_42', source: 'market' })
  const parsedShare = JSON.parse(rawShareBody) as Record<string, unknown>
  assert.equal(parsedShare.asset_kind, 'skill')
  assert.equal(parsedShare.asset_source, 'market')
  assert.equal(typeof parsedShare.asset_ref, 'string', 'asset_ref 必须是二次 JSON 字符串')
  assert.equal(parsedShare.asset_ref, '{"asset_id":"sk_real_42"}')

  // 2. 完整动作四步调用顺序与报文校验
  const m = installFetchMock((call) => {
    if (call.method === 'GET' && call.url.endsWith('/v2/activity/growth/tasks')) {
      return json({
        code: 0,
        data: {
          tasks: [{ task_code: 'skill_share', current: 0, target: 0, accept_status: 'not_accepted' }],
        },
      })
    }
    if (call.url.endsWith('/v2/activity/growth/tasks/accept')) {
      return json({ code: 0, data: {} })
    }
    if (call.url.endsWith('/portal/operation-platform/market/skill/list')) {
      return json({
        code: 0,
        data: {
          list: [
            {
              skill_id: 'skill_market_888',
              name: 'code-review-pro',
              display_name_zh: '代码审查大师',
              version: '2.1.0',
              source: 'market',
            },
          ],
        },
      })
    }
    if (call.url.endsWith('/api/v2/open-platform/asset-shares/c2c/channels')) {
      return json({ code: 0, data: { channel_id: 'ch_c2c_77777' } })
    }
    if (call.url.endsWith('/v2/report')) {
      return json({ code: 0, data: {} })
    }
    return json({ code: 404, msg: `unexpected ${call.url}` }, 404)
  })
  try {
    const r = await executeAction(
      { code: 'skill_share', action: 'skillShare', delayMs: 0 },
      { uid: 'u-cn', nickname: 'tester', realm: 'cn', accessToken: 'tok', now: 1_700_000_000_000 },
      {} as Env,
    )
    assert.equal(r.ok, true, r.detail)
    const postPaths = m.calls.filter((c) => c.method === 'POST').map((c) => new URL(c.url).pathname)
    assert.deepEqual(postPaths, [
      '/v2/activity/growth/tasks/accept',
      '/portal/operation-platform/market/skill/list',
      '/api/v2/open-platform/asset-shares/c2c/channels',
      '/v2/report',
    ])

    const c2cCall = m.calls.find((c) => c.url.includes('/asset-shares/c2c/channels'))!
    const c2cJson = JSON.parse(c2cCall.body) as Record<string, unknown>
    assert.equal(c2cJson.asset_ref, '{"asset_id":"skill_market_888"}')

    const reportCall = m.calls.find((c) => c.url.endsWith('/v2/report'))!
    const reportBody = JSON.parse(reportCall.body) as Array<Record<string, unknown>>
    const ev = Array.isArray(reportBody)
      ? reportBody[0]!
      : (((reportBody as unknown as { events: Array<Record<string, unknown>> }).events ?? [])[0]!)
    assert.equal(ev.eventCode, 'skill_share_channel_action')
    assert.equal(ev.action, 'wechat')
    assert.equal(ev.panelAction, 'success')
    assert.equal(ev.id, 'ch_c2c_77777')
    assert.equal(ev.skillId, 'skill_market_888')
  } finally {
    m.restore()
  }
})

test('🔴 skill_share：若 c2c/channels 未返回 channel_id，必须立即报错且不得发假 /v2/report', async () => {
  const m = installFetchMock((call) => {
    if (call.method === 'GET') {
      return json({
        code: 0,
        data: { tasks: [{ task_code: 'skill_share', current: 0, target: 1, accept_status: 'accepted' }] },
      })
    }
    if (call.url.endsWith('/portal/operation-platform/market/skill/list')) {
      return json({ code: 0, data: { list: [{ skill_id: 'sk_1', name: 's1' }] } })
    }
    if (call.url.endsWith('/api/v2/open-platform/asset-shares/c2c/channels')) {
      return json({ code: 0, data: {} })
    }
    return json({ code: 0, data: {} })
  })
  try {
    const r = await executeAction(
      { code: 'skill_share', action: 'skillShare', delayMs: 0 },
      { uid: 'u-cn', nickname: 'tester', realm: 'cn', accessToken: 'tok', now: Date.now() },
      {} as Env,
    )
    assert.equal(r.ok, false)
    assert.match(r.detail, /channel_id/)
    assert.equal(m.calls.some((c) => c.url.endsWith('/v2/report')), false, '缺 channel_id 时不得发埋点')
  } finally {
    m.restore()
  }
})

test('小程序 Sequential_Tasks_1 上报 mp 域，Sequential_Tasks_2 未解锁（locked）时干净跳过', async () => {
  const m = installFetchMock((call) => {
    if (call.method === 'GET' && call.url.endsWith('/v2/activity/growth/tasks')) {
      return json({
        code: 0,
        data: {
          tasks: [
            { task_code: 'Sequential_Tasks_1', current: 0, target: 1, accept_status: 'accepted' },
            { task_code: 'Sequential_Tasks_2', current: 0, target: 1, accept_status: 'not_accepted', locked: true },
          ],
        },
      })
    }
    return json({ code: 0, data: {} })
  })
  try {
    const r1 = await executeAction(
      { code: 'Sequential_Tasks_1', action: 'sequentialTask1', delayMs: 0 },
      { uid: 'u-cn', nickname: 'tester', realm: 'cn', accessToken: 'tok', now: Date.now() },
      {} as Env,
    )
    assert.equal(r1.ok, true)
    assert.ok(m.calls.some((c) => c.url === 'https://www.workbuddy.cn/v2/report'), '应向 unified billing 域 www.workbuddy.cn 上报')

    const r2 = await executeAction(
      { code: 'Sequential_Tasks_2', action: 'sequentialTask2', delayMs: 0 },
      { uid: 'u-cn', nickname: 'tester', realm: 'cn', accessToken: 'tok', now: Date.now() },
      {} as Env,
    )
    assert.equal(r2.ok, true)
    assert.match(r2.detail, /解锁/)

    // verifyAndClaim 遇到 locked 顺序任务也必须秒跳，不轮询
    const callsBefore = m.calls.length
    const vc = await executeAction(
      { code: 'Sequential_Tasks_2', action: 'verifyAndClaim', delayMs: 0 },
      { uid: 'u-cn', nickname: 'tester', realm: 'cn', accessToken: 'tok', now: Date.now() },
      {} as Env,
    )
    assert.equal(vc.ok, true)
    assert.equal(m.calls.length - callsBefore, 1, 'locked 任务只查 1 次即跳过，不走 4 轮轮询')
  } finally {
    m.restore()
  }
})

test('猫猫旅行与盲盒（db08e48）：record_id 透传、travel/config 动态目的地、buddyQuota affordable 与 buddyBox 旅行中保护', async () => {
  const m = installFetchMock((call) => {
    const path = new URL(call.url).pathname
    if (path === '/activity/growth/buddy/quota') {
      return json({ code: 0, data: { balance: 30, affordable: 3 } })
    }
    if (path === '/activity/growth/buddy/travel/status') {
      return json({
        code: 0,
        data: { state: 'traveling', daily_limit_reached: false, destination: '海边', record_id: 'rec-42' },
      })
    }
    if (path === '/activity/growth/buddy/travel/config') {
      return json({ code: 0, data: { locations: [{ id: 'loc-park', name: '公园' }] } })
    }
    if (path === '/activity/growth/buddy/travel/depart') {
      const parsed = JSON.parse(call.body) as Record<string, unknown>
      return parsed.location_id === 'loc-park'
        ? json({ code: 0, data: {} })
        : json({ code: 10002, msg: 'invalid request' }, 400)
    }
    if (path === '/activity/growth/buddy/travel/claim') {
      const parsed = JSON.parse(call.body) as Record<string, unknown>
      return parsed.record_id === 'rec-42'
        ? json({ code: 0, data: {} })
        : json({ code: 10002, msg: 'invalid request' }, 400)
    }
    if (path === '/activity/growth/buddy/open') {
      return json({ code: 0, data: {} })
    }
    return json({ code: 0, data: {} })
  })
  try {
    const q = await buddyQuota({ uid: 'u1', accessToken: 't' }, {} as Env)
    assert.equal(q.remaining, 3, '必须识别上游真实字段 affordable')

    const st = await travelStatus({ uid: 'u1', accessToken: 't' }, {} as Env)
    assert.equal(st.recordId, 'rec-42')

    const cl = await travelClaim({ uid: 'u1', accessToken: 't' }, {} as Env, st.recordId)
    assert.equal(cl.claimed, true, 'travelClaim 应携带 record_id 领奖')

    const dep = await travelDepart({ uid: 'u1', accessToken: 't' }, {} as Env)
    assert.equal(dep.departed, true, 'travelDepart 应先读 travel/config 取动态字符串目的地 id')

    // 伙伴正在 traveling 时，buddyBox 必须跳过 buddy/open 以免覆盖旅行记录
    const boxRes = await executeAction(
      { code: 'buddy_box', action: 'buddyBox', delayMs: 0 },
      { uid: 'u1', nickname: 'n', realm: 'cn', accessToken: 't', now: Date.now() },
      {} as Env,
    )
    assert.equal(boxRes.ok, true)
    assert.match(boxRes.detail, /traveling/)
    assert.equal(m.calls.some((c) => c.url.endsWith('/activity/growth/buddy/open')), false)
  } finally {
    m.restore()
  }
})

test('动态队列剪枝：老号只保留日常核心步，未下发/已领成长任务 0 请求跳过，待做/可领任务精准保留', async () => {
  const { planGrowth, pruneQueueByTaskSnapshot } = await import('../src/taskrunner/plans.ts')
  // 模拟 planGrowth({ includeRealChat: true }) 去掉首步 listTasks 后的剩余队列
  const fullQueue = planGrowth({ includeRealChat: true }).slice(1)

  // 场景 1：老号（官方列表只剩 1 个已领的 first_buddy + 1 个未领的公众号关注任务，没有任何待做的成长任务）
  const oldAcc = pruneQueueByTaskSnapshot(fullQueue, [
    { taskCode: 'first_buddy', claimed: true, claimable: false, locked: false, acceptStatus: 'accepted' },
    { taskCode: 'wb_wechat_oa_subscribe_task', claimed: false, claimable: false, locked: false, acceptStatus: 'accepted' },
  ])
  assert.deepEqual(
    oldAcc.queue.map((s) => s.action),
    ['checkin', 'makeup', 'buddyBox', 'travel', 'redeemStreak', 'lottery', 'balance'],
    '老号应只保留 7 个核心日常步骤，剪掉 acceptPending 与全部未下发/已领成长任务',
  )
  assert.ok(oldAcc.skippedSteps >= 45, `老号应至少跳过 45 步，实际 ${oldAcc.skippedSteps}`)

  // 场景 2：新号（chat_5 待做且 not_accepted；Library_read 已达标可领；Sequential_Tasks_1 待做 + Sequential_Tasks_2 locked）
  const newAcc = pruneQueueByTaskSnapshot(fullQueue, [
    { taskCode: 'chat_5', claimed: false, claimable: false, locked: false, acceptStatus: 'not_accepted' },
    { taskCode: 'Library_read', claimed: false, claimable: true, locked: false, acceptStatus: 'accepted' },
    { taskCode: 'Sequential_Tasks_1', claimed: false, claimable: false, locked: false, acceptStatus: 'accepted' },
    { taskCode: 'Sequential_Tasks_2', claimed: false, claimable: false, locked: true, acceptStatus: 'accepted' },
  ])
  const actions = newAcc.queue.map((s) => `${s.code}:${s.action}`)
  assert.ok(actions.includes('_probe:acceptPending'), '有 not_accepted 任务时必须保留 acceptPending')
  assert.ok(actions.includes('chat_5:chat5') && actions.includes('chat_5:verifyAndClaim'), '待做任务保留上报+领奖')
  assert.ok(!actions.includes('Library_read:libraryRead') && actions.includes('Library_read:verifyAndClaim'), '已达标任务跳过重复上报、只留领奖')
  assert.ok(actions.includes('Sequential_Tasks_1:sequentialTask1') && actions.includes('Sequential_Tasks_2:sequentialTask2'), '前置 1 待做时保留顺序任务 2')
  assert.ok(!actions.includes('expert_5:expert5'), '未下发的真实对话任务必须被剪掉，绝不白烧配额')
})

test('listTasks 动作成功时附带 tasksSnapshot 供 TaskRunnerDO 剪枝', async () => {
  const m = installFetchMock((call) => {
    const isMp = call.headers['x-client-platform'] === 'miniprogram' || call.headers['x-platform'] === 'wechatmp'
    if (isMp) return json({ code: 0, data: { tasks: [] } })
    return json({
      code: 0,
      data: {
        tasks: [
          { task_code: 'chat_5', current: 5, target: 5, accept_status: 'accepted', status: 'claimed', reward_credit: 100 },
          { task_code: 'skill_share', current: 0, target: 1, accept_status: 'not_accepted', reward_credit: 50 },
        ],
      },
    })
  })
  try {
    const res = await executeAction(
      { code: '_probe', action: 'listTasks', delayMs: 0 },
      { uid: 'u-cn', nickname: 'n', realm: 'cn', accessToken: 't', now: Date.now() },
      {} as Env,
    )
    assert.equal(res.ok, true)
    assert.ok(Array.isArray(res.tasksSnapshot), 'listTasks 必须附带 tasksSnapshot')
    assert.equal(res.tasksSnapshot?.length, 2)
    assert.equal(res.tasksSnapshot?.find((t) => t.taskCode === 'skill_share')?.acceptStatus, 'not_accepted')
  } finally {
    m.restore()
  }
})
