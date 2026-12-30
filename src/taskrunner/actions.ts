/**
 * 任务动作注册表：`action` 名 → 执行体。
 *
 * ## 为什么用「字符串名 + 注册表」而不是直接传函数
 *
 * DO 的 RPC 只能传**可结构化克隆**的值，**函数无法跨 isolate 传递**。
 * 因此执行器必须按名字在这里解析。
 *
 * ## 分层纪律
 *
 * 这里只做**动作编排**（调哪个上游、带什么头、如何判定结果），
 * 事件形状由 `../upstream/events.ts` 的纯函数构造。
 * 上游改判据时**只改 events.ts**，本文件不动（AGENTS.md §5）。
 *
 * ## 第一版范围（AGENTS.md §8.1）
 *
 * 只做**零对话消耗**的动作。6 个需要真实对话的任务
 * （`Model_chat_GLM5.2` / `expert_5` / `Expert_team_use_3` / `skill_1` /
 * `Expert_lighthouse` / `black_cat`）**明确不在第一版** ——
 * 注册表对它们返回失败并**说明原因**，不静默跳过。
 */

import { resolveUpstream, type Env } from '../env.js'
import { billingHeaders, desktopHeaders, mpHeaders, webHeaders, deriveDeviceId, MP_MACHINE_ID, type UpstreamRealm } from '../upstream/headers.js'
import { callUpstream, UpstreamError } from '../upstream/client.js'
import { dailyCheckin, fetchBalance, isCheckinSecurityBlockedError } from '../upstream/checkin.js'
import { runWebDailyChat } from '../upstream/webagent.js'
import {
  acceptTasks,
  createSkillShareChannel,
  isCnRealm,
  isMpTask,
  listTasks,
  marketSkillList,
} from '../upstream/tasks.js'
import {
  drawAllLottery,
  lotteryDraw,
  redeemTier,
  streakStatus,
  travelClaim,
  travelDepart,
  travelStatus,
  buddyOpen,
  buddyQuota,
  energyBalance,
  fetchHeatmap,
  makeupCandidates,
  readStreakLaunchDate,
  useMakeupCard,
} from '../upstream/travel.js'
import { reportCli, reportDesktop, reportMp, reportWeb, sanitizeEvents, withFingerprint } from '../upstream/report.js'
import {
  cliChatRequestEvent,
  desktopAppearanceSkinApplyEvent,
  desktopAutomationCreatedEvent,
  desktopBuddyAppSequence,
  desktopChatSequence,
  desktopDesignCanvasEvents,
  desktopFingerprint,
  desktopPlaybookEvents,
  desktopSkillShareChannelActionEvent,
  desktopTemplateUseEvents,
  mpChatRequestEvent,
  mpExpertActualUseEvent,
  mpFingerprint,
  newIds,
  webElementClickEvent,
  webFingerprint,
  type Event,
} from '../upstream/events.js'
import {
  expertLighthouseChain,
  expertUseChain,
  marketExpertList,
  realChat,
  skillFreshChain,
  EXPERT_SUMMON_GAP_MS,
  NIGHT_CHAT_GAP_MS,
  inNightWindow,
} from '../upstream/realtime.js'
import { verifyAndClaim } from './verify.js'
import type { TaskSnapshotItem, TaskStep } from './steps.js'

/** 执行一步所需的账号上下文。 */
export interface ActionContext {
  uid: string
  nickname: string
  realm: string
  accessToken: string
  now: number
}

// 历史国内存储键也可能带有 workbuddy: 前缀，账单请求始终采用任务所属分片。
function billingContext({ uid, accessToken, realm }: ActionContext) {
  return { uid, accessToken, realm: isCnRealm(realm) ? 'cn' : 'global' } as const
}

/** 单步执行结果。 */
export interface ActionResult {
  ok: boolean
  detail: string
  /** 仅 `listTasks` 成功时附带上游真实任务列表快照，用于动态剪枝未下发/已领成长任务。 */
  tasksSnapshot?: TaskSnapshotItem[]
}

/**
 * **需要真实对话**（会消耗上游配额）的任务码。
 *
 * ⚠️ 这些任务**已实现**（见下方 `expert5` / `expertTeamUse3` / `skill1` /
 * `expertLighthouse` / `blackCat` 动作），但性质与零消耗任务不同：
 * 它们真的会花掉极少量配额（每次都是 `fast-model` 的极短对话）。
 *
 * 保留这个集合的用途：**默认不把它们放进自动计划**，只有显式请求才跑
 * （见 `plans.ts` 的 `includeRealChat` 参数）。这样「自动签到」这类日常调度
 * 不会在用户无感知的情况下消耗配额。
 */
export const NEEDS_REAL_CHAT: ReadonlySet<string> = new Set([
  'Model_chat_GLM5.2',
  'expert_5',
  // 2026-11-05 新增的 4 个指定专家任务（每个都要真实对话）
  'expert_use_maidehao',
  'expert_use_douyinyin',
  'expert_use_shangjia_xuanchuan',
  'expert_use_bowangwang',
  'WorkBuddy_Valorant',
  'Expert_team_use_3',
  'skill_1',
  'Expert_lighthouse',
  'black_cat',
])

/** 动作名 → 执行体。 */
type ActionHandler = (ctx: ActionContext, step: TaskStep, env: Env) => Promise<ActionResult>

/**
 * 单次上报的间隔常量（Go 侧实测值）。
 *
 * ⚠️ **不要为了「跑快」调小** —— 这些是反风控间隔，不是性能参数。
 */
const REPORT_GAP_MS = 1050

/** 该账号的派生设备标识（同账号恒同值）。 */
async function deviceIds(uid: string): Promise<{ machineId: string; sessionId: string }> {
  return {
    machineId: await deriveDeviceId(uid, 'machine'),
    sessionId: await deriveDeviceId(uid, 'session'),
  }
}

/** 动作表。键名即 `TaskStep.action`。 */
const ACTIONS: Record<string, ActionHandler> = {
  /** 每日签到（billing 域，幂等）。 */
  async checkin(ctx, _step, env): Promise<ActionResult> {
    try {
      const result = await dailyCheckin(billingContext(ctx), env)
      // ⚠️ 记录签到日（面板「签到 YYYY-MM-DD」标签的数据源）。
      // 任务引擎这条路与 `/admin/checkin/all` 是**两条独立入口**，
      // 只在一处记录会让另一条路径下面板标签永远为空。
      // 幂等命中也算「今天已签」—— 上游对重复签到回业务码而非错误，
      // 与 Go 侧 `NoteCheckinDone`（`internal/panel/panel.go:491-494`）同口径。
      //
      // 记账失败**不改变签到结果**：签到本身已经成功了，
      // 因为写状态失败就报错会让用户重跑一次真实签到（虽然幂等，但无谓）。
      await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(ctx.realm))
        .noteCheckinDone(ctx.uid, ctx.now)
        .catch(() => {})
      if (result.alreadyDone) return { ok: true, detail: '今日已签到（幂等命中）' }
      return { ok: true, detail: `签到成功${result.credit > 0 ? ` +${result.credit} 积分` : ''}` }
    } catch (error) {
      const detail = describeError(error, '签到')
      if (isCheckinSecurityBlockedError(error)) {
        await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(ctx.realm))
          .noteCheckinSecurityBlocked(ctx.uid, ctx.now, detail)
          .catch(() => 0)
      }
      return { ok: false, detail }
    }
  },

  /**
   * 查询余额并**回写账号池**。
   *
   * ## 🔴 2026-11-05 修复：原来只读不写，导致「跑完任务面板积分纹丝不动」
   *
   * 缺陷：任务跑完了、上游领奖确实成功了，但这里**从不调用 `pool.updateBalance`**。
   * 结果用户在前端点了「执行每日任务」，任务全部成功，回到面板看积分**数字完全没变**！
   * 必须手动去点账号卡片的「刷新积分」才会变。
   *
   * ⇒ 现在查到最新余额后，立刻回写账号池的 `credits`，并顺带解冻 402（hard）。
   */
  async balance(ctx, _step, env): Promise<ActionResult> {
    try {
      const result = await fetchBalance(billingContext(ctx), env, ctx.now)
      try {
        const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(ctx.realm))
        await pool.updateBalance(ctx.uid, ctx.now, {
          credits: result.total,
          expiring: result.expiring,
          earliestExpiry: result.earliestExpiry,
        })
        await pool.clearHardIfRecovered(ctx.uid, result.total, ctx.now).catch(() => {})
      } catch (error) {
        console.warn(`[taskrunner] 回写账号 ${ctx.uid} 余额失败：`, error)
      }
      return {
        ok: true,
        detail: `余额 ${result.total}${result.expiring > 0 ? `（其中 ${result.expiring} 即将过期）` : ''}，${result.packages.length} 个包`,
      }
    } catch (error) {
      return { ok: false, detail: describeError(error, '余额查询') }
    }
  },

  /** 拉取任务列表（只读）。默认口径 + mp 口径合并。 */
  /**
   * **接受（报名）尚未接受的任务**。
   *
   * ## 🔴 为什么必须有这一步
   *
   * 上游语义（`upstream/tasks.ts` 的 `acceptTasks` 说明）：
   * accept **不产生进度**，只是把状态从 `not_accepted` 变成 `accepted`。
   * 进度由服务端行为事件点亮 —— 但**只有已接受的任务才会计分**。
   *
   * ⚠️ 本引擎此前**从不调用** `acceptTasks`：`acceptStatus` 被解析、被暴露，
   * 却没有任何地方去接受 ⇒ 未接受的任务即使上报了行为事件也**不会点亮**，
   * 而用户看到的只是「任务跑了但进度不动」。
   *
   * ⚠️ accept 是**幂等**的（重复调用无害），故本动作可以安全重放。
   *
   * ⚠️ 逐个只接受 `not_accepted` 的：已接受/已领的再 accept 是白打上游，
   * 且会浪费一次反风控间隔。
   */
  async acceptPending(ctx, _step, env): Promise<ActionResult> {
    try {
      // `listTasks(ctx, env)` 对国内版（cn）自动合并「桌面默认口径 + 小程序 mp 口径」，
      // 对国际版（global）仅拉默认口径（绝不发 mp 头）。
      const all = await listTasks(ctx, env)
      const need = all.filter((t) => !t.claimed && !t.locked && t.acceptStatus === 'not_accepted')
      if (need.length === 0) return { ok: true, detail: '没有待接受的任务（全部已接受或已领）' }
      // ⚠️ 一次提交多个：上游接受的是 `task_codes` 数组。
      // 但要**逐个分类**：桌面与 mp（含 `wb_wechat_oa_subscribe_task`）走不同指纹，混在一起会有一半被拒；
      // 国际版绝不发 mp accept。
      const cn = isCnRealm(ctx.realm)
      const desktopCodes = need.filter((t) => !isMpTask(t.taskCode)).map((t) => t.taskCode)
      const mpCodes = cn ? need.filter((t) => isMpTask(t.taskCode)).map((t) => t.taskCode) : []
      if (desktopCodes.length > 0) await acceptTasks(ctx, env, desktopCodes)
      if (mpCodes.length > 0) await acceptTasks(ctx, env, mpCodes, { mp: true })
      const acceptedCount = desktopCodes.length + mpCodes.length
      if (acceptedCount === 0) return { ok: true, detail: '没有当前地区可接受的任务' }
      return {
        ok: true,
        detail: `已接受 ${acceptedCount} 个任务`
          + (mpCodes.length > 0 ? `（其中 mp ${mpCodes.length} 个）` : ''),
      }
    } catch (error) {
      return { ok: false, detail: describeError(error, '接受任务') }
    }
  },

  /**
   * 国际版（workbuddy.ai）每日活跃打卡：跑完一条网页端 agent 会话
   *（官方每日活跃积分；国际版没有签到接口，见 `upstream/webagent.ts`）。
   *
   * ⚠️ 会消耗极少量配额（`session/set_model` 钉到免费模型 `deepseek-v4.1-flash`，
   * 可用 env `WORKBUDDY_DAILY_CHAT_MODEL` 改）。成功后记签到日，
   * 调度器据此当天不再重复打卡。
   */
  async webDailyChat(ctx, _step, env): Promise<ActionResult> {
    if (ctx.accessToken === '') return { ok: false, detail: '网页端打卡：账号缺少 accessToken' }
    const r = await runWebDailyChat(
      { uid: ctx.uid, accessToken: ctx.accessToken },
      env.WORKBUDDY_DAILY_CHAT_MODEL === undefined ? {} : { model: env.WORKBUDDY_DAILY_CHAT_MODEL },
    )
    if (r.ok) {
      await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(ctx.realm))
        .noteIntlChatDone(ctx.uid, ctx.now)
        .catch(() => {})
    }
    return { ok: r.ok, detail: r.conversationId === '' ? r.detail : `${r.detail}（会话 ${r.conversationId}）` }
  },

  async listTasks(ctx, _step, env): Promise<ActionResult> {
    try {
      // 国内版自动合并默认列表与 mp 列表去重，国际版仅拉默认列表（不发 mp 头）
      const all = await listTasks(ctx, env)
      const pending = all.filter((t) => !t.claimed)
      const claimable = all.filter((t) => t.claimable)
      // 列出未领任务的进度明细：这是面板判断「还差什么」的唯一依据，
      // 也是排查「任务跑了但没点亮」的关键信息（只报数量会让人无从下手）。
      const detailList = pending
        .map((t) => `${t.taskCode}(${t.current}/${t.target}${t.claimable ? ' 可领' : ''})`)
        .join('、')
      return {
        ok: true,
        detail: `共 ${all.length} 个任务，${pending.length} 个未领，${claimable.length} 个可领` +
          (detailList === '' ? '' : `｜未领：${detailList}`),
        tasksSnapshot: all.map((t) => ({
          taskCode: t.taskCode,
          claimed: t.claimed,
          claimable: t.claimable,
          locked: t.locked === true,
          acceptStatus: t.acceptStatus,
        })),
      }
    } catch (error) {
      return { ok: false, detail: describeError(error, '任务列表拉取') }
    }
  },

  /**
   * `chat_5`：补报对话活跃事件（只补差额）。
   *
   * 幂等：先读进度算差额，已达标则跳过。
   * ⚠️ 每条之间 1050ms 间隔（`reportGap`）—— 这是反风控要求。
   */
  async chat5(ctx, _step, env): Promise<ActionResult> {
    try {
      const tasks = await listTasks(ctx, env)
      const task = tasks.find((t) => t.taskCode === 'chat_5')
      const target = task !== undefined && task.target > 0 ? task.target : 5
      const current = task?.current ?? 0
      const need = target - current

      if (need <= 0) return { ok: true, detail: `进度已达标（${current}/${target}），无需上报` }

      let sent = 0
      for (let i = 0; i < need; i += 1) {
        const ids = newIds()
        const event = cliChatRequestEvent({
          uid: ctx.uid,
          conversationId: `wb2api-chat5-${ctx.now}-${i}`,
          requestId: ids.requestId,
          now: Date.now(),
        })
        const result = await reportCli(billingContext(ctx), env, sanitizeEvents([event]))
        if (!result.ok) {
          return { ok: false, detail: `上报第 ${i + 1}/${need} 条失败：${result.detail}（已成功 ${sent} 条）` }
        }
        sent += 1
        // ⚠️ 步**内**的多条上报之间必须留间隔（反风控）；
        // 最后一条之后不再等（省一次无意义等待）。
        // 注意：步**间**的间隔由 DO 的 alarm 负责（`TaskStep.delayMs`），不在这里做。
        if (i < need - 1) {
          await new Promise<void>((r) => setTimeout(r, REPORT_GAP_MS))
        }
      }
      return { ok: true, detail: `已补报 ${sent} 条对话事件（目标 ${target}，此前 ${current}）` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'chat_5') }
    }
  },

  /**
   * `first_buddy`：前置上报 → 同意协议 → 领养。
   *
   * 顺序不可调换：领养接口要求**当日已有活跃**（前置上报产生），
   * 少了前置会恒失败于 `first_buddy task not completed yet`
   * （Go 侧记录过这个缺陷，修正后实测 +300 到账）。
   */
  async firstBuddy(ctx, step, env): Promise<ActionResult> {
    try {
      // ① 前置上报（解锁当日活跃）
      const ids = newIds()
      const pre = cliChatRequestEvent({
        uid: ctx.uid,
        conversationId: `wb2api-adopt-${ctx.now}`,
        requestId: ids.requestId,
        now: Date.now(),
      })
      const preResult = await reportCli(billingContext(ctx), env, sanitizeEvents([pre]))
      if (!preResult.ok) return { ok: false, detail: `前置上报失败：${preResult.detail}` }

      // 给上游事件处理留时间
      await new Promise<void>((r) => setTimeout(r, REPORT_GAP_MS))

      const bases = resolveUpstream(env)
      const headers = desktopHeaders({
        uid: ctx.uid,
        accessToken: ctx.accessToken,
        realm: isCnRealm(ctx.realm) ? 'cn' : 'global',
      })

      // ② 同意协议（幂等）
      const agree = await callUpstream({
        method: 'POST',
        url: `${bases.chat}/activity/growth/buddy/agreement`,
        headers,
        body: JSON.stringify({ agree: true }),
      })
      if (!agree.ok) {
        return { ok: false, detail: `同意协议失败：http=${agree.httpStatus} ${agree.raw.slice(0, 120)}` }
      }

      // ③ 领养
      const first = await callUpstream({
        method: 'POST',
        url: `${bases.chat}/activity/growth/buddy/first`,
        headers,
        body: '{}',
      })
      if (!first.ok) {
        // 门槛未过是**可重试**的（上游要求当日活跃），不是致命错误
        const msg = first.envelope?.msg ?? ''
        if (/not completed|task not/i.test(msg)) {
          return { ok: false, detail: '前置已上报，但领养门槛未过（上游要求当日活跃），可稍后重试' }
        }
        return { ok: false, detail: `领养失败：http=${first.httpStatus} ${msg || first.raw.slice(0, 120)}` }
      }
      return { ok: true, detail: '已领取 Buddy（+300 积分 +8 能量）' }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'first_buddy') }
    }
  },

  /**
   * `RichMeow_Chat`：桌面指纹对话事件链（6 事件，**纯 API 可点亮**）。
   *
   * ⚠️ 判据核心是 `chat_message_response.isSuccessful = true`。
   */
  async richMeow(ctx, _step, env): Promise<ActionResult> {
    try {
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const ids = newIds()
      const chain = desktopChatSequence({
        conversationId: ids.conversationId,
        requestId: ids.requestId,
        messageId: ids.messageId,
        modelId: 'glm-5.2',
        modelName: 'GLM-5.2',
        now: Date.now(),
      })
      const fingerprint = desktopFingerprint({
        uid: ctx.uid,
        nickname: ctx.nickname,
        machineId,
        sessionId,
        now: Date.now(),
        realm: ctx.realm,
      })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint(chain, fingerprint)),
      )
      return result.ok
        ? { ok: true, detail: '已上报桌面对话事件链（6 事件）' }
        : { ok: false, detail: `事件链上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'RichMeow_Chat') }
    }
  },

  /** `Buddy_App` / `Buddy_App_QQ`：Buddy 应用进入链（5 事件）。 */
  async buddyApp(ctx, _step, env): Promise<ActionResult> {
    try {
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const ids = newIds()
      const chain = desktopBuddyAppSequence({
        conversationId: ids.conversationId,
        // 企鹅教师助手的固定 id（Go 侧实测值）
        buddyId: 'cb_y5Dy46tPQGGWtueMxXbe',
        now: Date.now(),
      })
      const fingerprint = desktopFingerprint({
        uid: ctx.uid,
        nickname: ctx.nickname,
        machineId,
        sessionId,
        now: Date.now(),
        realm: ctx.realm,
      })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint(chain, fingerprint)),
      )
      return result.ok
        ? { ok: true, detail: '已上报 Buddy 应用进入事件链（5 事件）' }
        : { ok: false, detail: `事件链上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Buddy_App') }
    }
  },

  /** `automation_1`：定时任务创建事件（单事件）。 */
  async automationCreate(ctx, _step, env): Promise<ActionResult> {
    try {
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const ids = newIds()
      const fingerprint = desktopFingerprint({
        uid: ctx.uid, nickname: ctx.nickname, machineId, sessionId, now: Date.now(), realm: ctx.realm,
      })
      const event = desktopAutomationCreatedEvent({ conversationId: ids.conversationId, now: Date.now() })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint([event], fingerprint)),
      )
      return result.ok
        ? { ok: true, detail: '已上报定时任务创建事件' }
        : { ok: false, detail: `上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'automation_1') }
    }
  },

  /**
   * `Library_read`：资料库阅读点击（**web 域**指纹）。
   *
   * ⚠️ 走 web 域（`www.workbuddy.cn`）+ `x-client-platform: web`，
   * 不是 chat 域。发错域名点不亮。
   */
  async libraryRead(ctx, _step, env): Promise<ActionResult> {
    try {
      const machineId = await deriveDeviceId(ctx.uid, 'webmachine')
      const event = webElementClickEvent({
        uid: ctx.uid,
        machineId,
        pageUrl: 'https://www.workbuddy.cn/space/d/o0KWYeynteVv06UnAZqIFm',
        elementId: 'library_doc_intro_click',
        now: Date.now(),
      })
      const result = await reportWeb(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents([event]),
      )
      return result.ok
        ? { ok: true, detail: '已上报资料库介绍阅读事件' }
        : { ok: false, detail: `上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Library_read') }
    }
  },

  /** `template_5`：模板使用事件组 × 差额（每组 2 事件）。 */
  async templateUse(ctx, _step, env): Promise<ActionResult> {
    try {
      const tasks = await listTasks(ctx, env)
      const task = tasks.find((t) => t.taskCode === 'template_5')
      const target = task !== undefined && task.target > 0 ? task.target : 5
      const need = target - (task?.current ?? 0)
      if (need <= 0) return { ok: true, detail: `进度已达标（${target}），无需上报` }

      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const fingerprint = desktopFingerprint({
        uid: ctx.uid, nickname: ctx.nickname, machineId, sessionId, now: Date.now(), realm: ctx.realm,
      })
      /**
       * ⚠️ 模板 id 用 `"1"`~`"5"`，**不是**编造的 `wb2api-template-N`。
       *
       * 社区实测（`workbuddy2api-panel` 的 `runTemplateUse`）：
       * 「template_id 服务端不校验真实性」，用 `"1"`~`"5"` 就能点亮；
       * 而名字要用真实模板名，否则事件形态与客户端不符。
       * ⇒ **五组必须用不同的 id**（同一个 id 发 5 次只算 1 次）。
       */
      const TEMPLATES: Array<[string, string]> = [
        ['1', '深度研究'],
        ['2', '周报生成'],
        ['3', '竞品分析'],
        ['4', '活动策划'],
        ['5', '代码评审'],
      ]
      let sent = 0
      const currentOffset = Math.max(0, task?.current ?? 0)
      for (let i = 0; i < need; i += 1) {
        const ids = newIds()
        // 按已有进度偏移选取不同模板 ID（同一个 id 重复上报只算 1 次）
        const [tplId, tplName] = TEMPLATES[(currentOffset + i) % TEMPLATES.length] as [string, string]
        const events = desktopTemplateUseEvents({
          conversationId: ids.conversationId,
          requestId: ids.requestId,
          templateId: tplId,
          templateName: tplName,
          now: Date.now(),
        })
        const result = await reportDesktop(
          { uid: ctx.uid, accessToken: ctx.accessToken },
          env,
          sanitizeEvents(withFingerprint(events, fingerprint)),
        )
        if (!result.ok) return { ok: false, detail: `第 ${i + 1}/${need} 组失败：${result.detail}` }
        sent += 1
        if (i < need - 1) await new Promise<void>((r) => setTimeout(r, REPORT_GAP_MS))
      }
      return { ok: true, detail: `已上报 ${sent} 组模板使用事件` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'template_5') }
    }
  },

  /** `playbook_prompt`：灵感案例「做同款」发送事件组。 */
  async playbookPrompt(ctx, _step, env): Promise<ActionResult> {
    try {
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const ids = newIds()
      const events = desktopPlaybookEvents({
        conversationId: ids.conversationId,
        pageUrl: 'https://www.workbuddy.cn/playbook',
        now: Date.now(),
      })
      const fingerprint = desktopFingerprint({
        uid: ctx.uid, nickname: ctx.nickname, machineId, sessionId, now: Date.now(), realm: ctx.realm,
      })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint(events, fingerprint)),
      )
      return result.ok
        ? { ok: true, detail: '已上报灵感案例事件组' }
        : { ok: false, detail: `上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'playbook_prompt') }
    }
  },

  /** `create_canvas`：设计画布事件组。 */
  async createCanvas(ctx, _step, env): Promise<ActionResult> {
    try {
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const ids = newIds()
      const events = desktopDesignCanvasEvents({ conversationId: ids.conversationId, now: Date.now() })
      const fingerprint = desktopFingerprint({
        uid: ctx.uid, nickname: ctx.nickname, machineId, sessionId, now: Date.now(), realm: ctx.realm,
      })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint(events, fingerprint)),
      )
      return result.ok
        ? { ok: true, detail: '已上报设计画布事件组' }
        : { ok: false, detail: `上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'create_canvas') }
    }
  },

  /** `Hp_Appearance`：外观主题设置 + 皮肤生效事件。 */
  async hpAppearance(ctx, _step, env): Promise<ActionResult> {
    try {
      const bases = resolveUpstream(env)
      // ① 设置主题（API）
      const set = await callUpstream({
        method: 'POST',
        url: `${bases.chat}/v2/user-asset/appearance/set`,
        headers: desktopHeaders({
          uid: ctx.uid,
          accessToken: ctx.accessToken,
          realm: isCnRealm(ctx.realm) ? 'cn' : 'global',
        }),
        body: JSON.stringify({ kind: 'theme', resource_key: 'theme-tkmw7j' }),
      })
      if (!set.ok) {
        return { ok: false, detail: `设置主题失败：http=${set.httpStatus} ${set.raw.slice(0, 120)}` }
      }

      // ② 上报皮肤生效事件
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const event = desktopAppearanceSkinApplyEvent({
        uid: ctx.uid, machineId, sessionId, now: Date.now(), realm: ctx.realm,
      })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents([event]),
      )
      return result.ok
        ? { ok: true, detail: '已设置主题并上报皮肤生效事件' }
        : { ok: false, detail: `事件上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Hp_Appearance') }
    }
  },

  /**
   * `skill_share`：国服零消耗全自动任务（「分享技能」，+50 积分 +5 能量）。
   *
   * ## 社区实测四步判据链（`xu20060420fan-cell` `4271a8a`、`L0NE-6/WorkBuddy-Daily` `68cbb25`）
   *
   * ① 确保任务已 `accept`（未 accept 时 `target=0` 且事件不计分）；
   * ② `POST /portal/operation-platform/market/skill/list` 取真实市场技能（绝不编造 ID）；
   * ③ `POST /api/v2/open-platform/asset-shares/c2c/channels` 建分享通道拿真实 `channel_id`
   *    （`asset_ref` 必须是二次序列化的 JSON 字符串 `"{\"asset_id\":\"...\"}"`）；
   * ④ `POST /v2/report` 桌面指纹上报 `skill_share_channel_action`
   *    （`action: 'wechat'`, `panelAction: 'success'`, `id: channel_id`）。
   */
  async skillShare(ctx, _step, env): Promise<ActionResult> {
    try {
      if (!isCnRealm(ctx.realm)) {
        return { ok: true, detail: '国际版无 skill_share 任务，跳过' }
      }

      const tasks = await listTasks(ctx, env)
      const task = tasks.find((t) => t.taskCode === 'skill_share')
      if (tasks.length > 0 && task === undefined) {
        return { ok: true, detail: '当前未下发 skill_share 任务，跳过' }
      }
      if (task?.claimed) {
        return { ok: true, detail: 'skill_share 已领取，跳过' }
      }
      if (task?.claimable) {
        return { ok: true, detail: `skill_share 进度已达标（${task.current}/${task.target}），等待领奖` }
      }

      // ① 必须先确保任务已 accept（幂等）
      if (task === undefined || task.acceptStatus === 'not_accepted' || task.target <= 0) {
        await acceptTasks(ctx, env, ['skill_share'])
        await new Promise<void>((r) => setTimeout(r, REPORT_GAP_MS))
      }

      // ② 拉取真实市场技能（不编造 ID）
      const skills = await marketSkillList({ uid: ctx.uid, accessToken: ctx.accessToken }, env, 5)
      const skill = skills[0]
      if (skill === undefined) {
        return { ok: false, detail: '技能市场列表为空，无法取得真实 skill_id' }
      }

      // ③ 创建 C2C 分享通道拿真实 channel_id
      const { channelId } = await createSkillShareChannel(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        skill,
      )

      // ④ 桌面端指纹上报 skill_share_channel_action
      const { machineId, sessionId } = await deviceIds(ctx.uid)
      const now = Date.now()
      const fingerprint = desktopFingerprint({
        uid: ctx.uid,
        nickname: ctx.nickname,
        machineId,
        sessionId,
        now,
        realm: ctx.realm,
      })
      const event = desktopSkillShareChannelActionEvent({ skill, channelId, now })
      const result = await reportDesktop(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint([event], fingerprint)),
      )
      return result.ok
        ? { ok: true, detail: `已完成技能分享（${skill.displayNameZh || skill.skillId}，channel=${channelId}）` }
        : { ok: false, detail: `技能分享埋点上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'skill_share') }
    }
  },

  /**
   * `Sequential_Tasks_1`：小程序首对话（+100 积分 +5 能量，纯 HTTP 零对话消耗）。
   *
   * 对齐 `misakano7545/workbuddy2api-panel` `autotask.go:runSequentialTask1` 与 `L0NE-6/WorkBuddy-Daily` `t_mp_seq1`：
   * 仅国服生效，按 `mp` 头拉列表校验解锁态并 accept，随后以 `mpFingerprint` + `reportMp` 上报 `chat_request_send`。
   */
  async sequentialTask1(ctx, _step, env): Promise<ActionResult> {
    try {
      if (!isCnRealm(ctx.realm)) {
        return { ok: true, detail: '国际版无小程序顺序任务，跳过' }
      }
      const mpTasks = await listTasks(ctx, env, { mp: true })
      const task = mpTasks.find((t) => t.taskCode === 'Sequential_Tasks_1')
      if (task === undefined) {
        return { ok: true, detail: '当前未下发 Sequential_Tasks_1，跳过' }
      }
      if (task.locked) {
        return { ok: true, detail: 'Sequential_Tasks_1 尚未解锁，跳过' }
      }
      if (task.claimed) {
        return { ok: true, detail: 'Sequential_Tasks_1 已领取，跳过' }
      }
      if (task.claimable) {
        return { ok: true, detail: `Sequential_Tasks_1 进度已达标（${task.current}/${task.target}），等待领奖` }
      }

      if (task.acceptStatus === 'not_accepted' || task.target <= 0) {
        await acceptTasks(ctx, env, ['Sequential_Tasks_1'], { mp: true })
        await new Promise<void>((r) => setTimeout(r, REPORT_GAP_MS))
      }

      const ids = newIds()
      const now = Date.now()
      const fp = mpFingerprint({
        uid: ctx.uid,
        nickname: ctx.nickname,
        now,
        machineId: MP_MACHINE_ID,
      })
      const ev = mpChatRequestEvent({
        conversationId: `mp-${ids.conversationId}`,
        requestId: ids.requestId,
        now,
      })
      const result = await reportMp(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint([ev], fp)),
      )
      return result.ok
        ? { ok: true, detail: '已上报小程序首对话事件（Sequential_Tasks_1）' }
        : { ok: false, detail: `Sequential_Tasks_1 上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Sequential_Tasks_1') }
    }
  },

  /**
   * `Sequential_Tasks_2`：小程序使用专家（+200 积分 +5 能量，纯 HTTP 零对话消耗）。
   *
   * 对齐 `autotask.go:runSequentialTask2` 与 `workbuddy_daily.py:t_mp_seq2`：
   * 先从专家市场取真实专家（避免市场异常时把任务留在已 accept 半截状态），再带 `mp` 头 accept 并上报 `expert_actual_use`。
   */
  async sequentialTask2(ctx, _step, env): Promise<ActionResult> {
    try {
      if (!isCnRealm(ctx.realm)) {
        return { ok: true, detail: '国际版无小程序顺序任务，跳过' }
      }
      const mpTasks = await listTasks(ctx, env, { mp: true })
      const task = mpTasks.find((t) => t.taskCode === 'Sequential_Tasks_2')
      if (task === undefined) {
        return { ok: true, detail: '当前未下发 Sequential_Tasks_2，跳过' }
      }
      if (task.locked) {
        return { ok: true, detail: 'Sequential_Tasks_2 尚未到解锁日（每日 00:00 解锁一阶段），跳过' }
      }
      if (task.claimed) {
        return { ok: true, detail: 'Sequential_Tasks_2 已领取，跳过' }
      }
      if (task.claimable) {
        return { ok: true, detail: `Sequential_Tasks_2 进度已达标（${task.current}/${task.target}），等待领奖` }
      }

      const experts = await marketExpertList({ uid: ctx.uid, accessToken: ctx.accessToken }, env, 'agent')
      const expert = experts[0]
      if (expert === undefined) {
        return { ok: false, detail: 'Sequential_Tasks_2：专家市场列表为空，无法取真实专家 ID' }
      }

      if (task.acceptStatus === 'not_accepted' || task.target <= 0) {
        await acceptTasks(ctx, env, ['Sequential_Tasks_2'], { mp: true })
        await new Promise<void>((r) => setTimeout(r, REPORT_GAP_MS))
      }

      const now = Date.now()
      const fp = mpFingerprint({
        uid: ctx.uid,
        nickname: ctx.nickname,
        now,
        machineId: MP_MACHINE_ID,
      })
      const ev = mpExpertActualUseEvent({
        expertId: expert.expertId,
        expertTitle: expert.displayNameZh || expert.professionZh || expert.expertId,
        expertType: expert.expertType,
        now,
      })
      const result = await reportMp(
        { uid: ctx.uid, accessToken: ctx.accessToken },
        env,
        sanitizeEvents(withFingerprint([ev], fp)),
      )
      return result.ok
        ? { ok: true, detail: `已上报小程序专家使用事件（${expert.displayNameZh || expert.expertId}）` }
        : { ok: false, detail: `Sequential_Tasks_2 上报失败：${result.detail}` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Sequential_Tasks_2') }
    }
  },

  // ─────────────────── 需要真实对话的动作（会消耗配额） ───────────────────
  // ⚠️ 这些动作由 `plans.ts` 的 `includeRealChat` 控制是否入队。
  // 每个都**先查进度**：已达标就直接跳过，不做无谓的对话消耗。

  /**
   * `expert_5`：召唤并使用 5 位真实专家。
   *
   * ⚠️ 关键点：`expert_actual_use` 的判据要求
   * ① 专家 id **真实存在**（编造不计数）→ 必须先拉市场列表；
   * ② `requestId` 是**服务端签发**的（自造 UUID 不计数）→ 必须真发对话并从 SSE 抓 id。
   */
  async expert5(ctx, _step, env): Promise<ActionResult> {
    return await runExpertBatch(ctx, env, 'agent', 5, 'expert_5')
  },

  /** `Expert_team_use_3`：召唤并使用 3 个专家团（`expertType=team`）。 */
  async expertTeamUse3(ctx, _step, env): Promise<ActionResult> {
    return await runExpertBatch(ctx, env, 'team', 3, 'Expert_team_use_3')
  },

  /** `skill_1`：真实对话（`finishReason=tool_calls`）+ `skill_info` 事件。 */
  async skill1(ctx, _step, env): Promise<ActionResult> {
    try {
      const outcome = await skillFreshChain(
        { uid: ctx.uid, accessToken: ctx.accessToken, nickname: ctx.nickname },
        env,
        (events) =>
          reportDesktop({ uid: ctx.uid, accessToken: ctx.accessToken }, env, sanitizeEvents(events)),
      )
      return outcome
    } catch (error) {
      return { ok: false, detail: describeError(error, 'skill_1') }
    }
  },

  /** `Expert_lighthouse`：固定轻量云专家（可免费领一个月轻量服务器）。 */
  async expertLighthouse(ctx, _step, env): Promise<ActionResult> {
    try {
      const outcome = await expertLighthouseChain(
        { uid: ctx.uid, accessToken: ctx.accessToken, nickname: ctx.nickname },
        env,
        (events) => reportDesktop({ uid: ctx.uid, accessToken: ctx.accessToken }, env, sanitizeEvents(events)),
      )
      return outcome
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Expert_lighthouse') }
    }
  },

  /**
   * `expert_use_maidehao` / `douyinyin` / `shangjia_xuanchuan` / `bowangwang`
   * —— 2026-11-05 新增的 4 个「体验某专家并完成一次对话」任务（各 +50 积分）。
   *
   * ## 🔴 为什么要单开动作，而不是复用 `expert5`
   *
   * `expert5` 走的是「从**专家市场**随机取前 N 个」——这 4 个任务要求的是
   * **指定专家**（例如必须召唤「中国电商运营专家」），从市场乱取碰不到它们。
   *
   * ## 专家 id 从哪来（**不是猜的**）
   *
   * 上游任务列表的 `jump_url` 里直接写着 `expertId`：
   * ```
   * expert_use_maidehao          → ex_GDl31WahyIH0
   * expert_use_douyinyin         → ex_FbY5nlWTqDod
   * expert_use_shangjia_xuanchuan→ ex_Weo3x2EZuSDm
   * expert_use_bowangwang        → ex_WZY136wV5aMt
   * ```
   * ⇒ 这里用**固定表**，但**名字与分类仍从任务列表读**（见 `namedExpert`），
   * 因为事件链要带 `displayNameZh` / `professionZh`，编造会让上游判据不认。
   *
   * ⚠️ 专家 id 失效时（上游换人）表现为「召唤链上报成功但进度不涨」——
   * 这时要重新 dump 任务的 `jump_url` 对齐，**不要凭名字去市场搜**（重名很多）。
   */
  async expertUseMaidehao(ctx, _step, env): Promise<ActionResult> {
    return await runNamedExpert(ctx, env, 'expert_use_maidehao', NAMED_EXPERTS.expert_use_maidehao)
  },
  async expertUseDouyinyin(ctx, _step, env): Promise<ActionResult> {
    return await runNamedExpert(ctx, env, 'expert_use_douyinyin', NAMED_EXPERTS.expert_use_douyinyin)
  },
  async expertUseShangjia(ctx, _step, env): Promise<ActionResult> {
    return await runNamedExpert(ctx, env, 'expert_use_shangjia_xuanchuan', NAMED_EXPERTS.expert_use_shangjia_xuanchuan)
  },
  async expertUseBowangwang(ctx, _step, env): Promise<ActionResult> {
    return await runNamedExpert(ctx, env, 'expert_use_bowangwang', NAMED_EXPERTS.expert_use_bowangwang)
  },
  /** `WorkBuddy_Valorant`：无畏契约拼豆专家（+100，活动截止 2026-11-15）。 */
  async valorantExpert(ctx, _step, env): Promise<ActionResult> {
    return await runNamedExpert(ctx, env, 'WorkBuddy_Valorant', NAMED_EXPERTS.WorkBuddy_Valorant)
  },

  /**
   * `black_cat`：夜猫子——窗口内做若干次 glm-5.2 真实对话并上报。
   *
   * ⚠️ 只补**差额**（先读进度），且每次之间 4 秒间隔（Go 侧实测）。
   * 有上限 `MAX_NIGHT_CHATS` 兜底：上游若返回异常大的 target，不至于无限对话。
   */
  async blackCat(ctx, _step, env): Promise<ActionResult> {
    try {
      // ⚠️ 窗口外**直接跳过**，不做任何对话。
      // 夜猫子只在 23:00–08:00 计分；窗口外跑会白花配额，
      // 且表现为「上报成功但进度不动」——很难排查（线上实测过）。
      if (!inNightWindow(Date.now())) {
        return { ok: true, detail: '当前不在夜猫子窗口（23:00–08:00 UTC+8），已跳过（无消耗）' }
      }

      const tasks = await listTasks(ctx, env)
      const task = tasks.find((t) => t.taskCode === 'black_cat')
      if (task === undefined) return { ok: false, detail: '该账号无 black_cat 任务' }
      if (task.claimed || (task.target > 0 && task.current >= task.target)) {
        return { ok: true, detail: '进度已达标，无需对话' }
      }
      const need = Math.min(Math.max(0, task.target - task.current), MAX_NIGHT_CHATS)
      if (need === 0) return { ok: true, detail: '无需补做' }

      let done = 0
      for (let i = 0; i < need; i += 1) {
        const chat = await realChat({ uid: ctx.uid, accessToken: ctx.accessToken }, env, '')
        const event = cliChatRequestEvent({
          uid: ctx.uid,
          conversationId: chat.conversationId,
          requestId: chat.requestId,
          now: Date.now(),
          modelId: 'glm-5.2',
          modelName: 'GLM-5.2',
        })
        const r = await reportCli(billingContext(ctx), env, sanitizeEvents([event]))
        if (!r.ok) return { ok: false, detail: `第 ${i + 1}/${need} 次上报失败：${r.detail}（已完成 ${done}）` }
        done += 1
        if (i < need - 1) await new Promise<void>((res) => setTimeout(res, NIGHT_CHAT_GAP_MS))
      }
      return { ok: true, detail: `已完成 ${done} 次 glm-5.2 对话并上报` }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'black_cat') }
    }
  },

  /**
   * 通用「回读 + 自动领奖」动作。
   *
   * ⚠️ 上游计分**异步**（实测 5–8s 才落定），故必须有界轮询
   * （见 `verify.ts` 的详细说明）。只读一次会误判「未达标」而**跳过领奖**。
   */
  /**
   * 猫猫旅行：**先领取上一次的成果，再出发**（为下一次准备）。
   *
   * ⚠️ 顺序不能反：先出发会覆盖掉「可领取」状态，白丢一次奖励。
   *
   * ⚠️ 合并在一个动作里而不是拆成「出发 / 领取」两步：上游的旅行需要
   * 出发后经过一段时间才能领，而任务引擎的步进间隔由 alarm 控制（最短 1 秒）。
   * 拆两步会得到「刚出发就领 → 必然领不到」的**假失败**；
   * 真实领取时机是下一次运行（几小时后），而 `travelClaim` 是幂等的。
   */
  async travel(ctx, _step, env): Promise<ActionResult> {
    try {
      const before = await travelStatus({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      const parts: string[] = []
      if (before.destination !== '') parts.push(`目的地 ${before.destination}`)
      if (before.dailyLimitReached) {
        return { ok: true, detail: '今日已达旅行上限（已完成）' }
      }

      if (before.state === 'arrived') {
        const claimed = await travelClaim({ uid: ctx.uid, accessToken: ctx.accessToken }, env, before.recordId)
        parts.push(claimed.claimed ? `已领取（${claimed.detail}）` : `无可领取（${claimed.detail}）`)
      } else if (before.state === 'traveling') {
        parts.push('正在旅行中，等待归来')
        return { ok: true, detail: parts.join('；') }
      }

      const departed = await travelDepart({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      parts.push(departed.departed ? `已出发（${departed.detail}）` : `未出发（${departed.detail}）`)
      return { ok: true, detail: parts.join('；') }
    } catch (error) {
      return { ok: false, detail: describeError(error, '猫猫旅行') }
    }
  },

  /**
   * 连登兑换：把**已达成的每个档位**都兑换掉。
   *
   * ⚠️ 逐档尝试而不是「取最高档」：取最高档会在
   * 「高档已兑换、低档还没」时**漏掉低档**。每档都幂等，重复调用无副作用。
   *
   * ⚠️ 单档失败**不中断**其余档位 —— 档位相互独立，
   * 一个失败不该让其它可兑换的也拿不到。
   */
  async redeemStreak(ctx, _step, env): Promise<ActionResult> {
    try {
      const status = await streakStatus({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      // ⚠️ `redeemableTiers` **上游已经过滤好**（只含「已解锁但未兑换」的档位）——
      // 不要自己再判一遍「是否达成/是否已兑换」，那会与上游口径分叉。
      const tiers = status.redeemableTiers ?? []
      if (tiers.length === 0) {
        return { ok: true, detail: `连登 ${status.days} 天，没有待兑换的档位` }
      }
      const results: string[] = []
      let redeemed = 0
      for (const tier of tiers) {
        try {
          const r = await redeemTier({ uid: ctx.uid, accessToken: ctx.accessToken }, env, tier)
          if (r.redeemed) { redeemed += 1; results.push(`${tier} ✓`) }
        } catch (error) {
          // ⚠️ 单档失败**不中断**其余档位 —— 档位相互独立。
          results.push(`${tier} ✗（${describeError(error, '兑换').slice(0, 40)}）`)
        }
      }
      if (redeemed === 0 && results.length === 0) return { ok: true, detail: '连登档位都已兑换' }
      return {
        ok: true,
        detail: `连登 ${status.days} 天，兑换 ${redeemed} 个档位`
          + (results.length > 0 ? `（${results.join('、')}）` : ''),
      }
    } catch (error) {
      return { ok: false, detail: describeError(error, '连登兑换') }
    }
  },

  /**
   * 抽奖：把当前可用次数**全部**用完（上游支持一次抽多次）。
   *
   * ⚠️ 先查 `lotteryChances` 再抽：次数为 0 时**不打上游**。
   * 抽奖是**写操作**，无谓地打它既浪费配额也增加风控暴露面。
   */
  async lottery(ctx, _step, env): Promise<ActionResult> {
    try {
      const status = await streakStatus({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      if (status.lotteryChances <= 0) {
        return { ok: true, detail: '没有可抽奖次数' }
      }
      const targetDraws = Math.min(status.lotteryChances, 20)
      const result = await drawAllLottery({ uid: ctx.uid, accessToken: ctx.accessToken }, env, targetDraws, targetDraws)
      if (result.drawn > 0) {
        return { ok: true, detail: `抽了 ${result.drawn} 次：${result.details.slice(0, 3).join('；')}` }
      }
      return { ok: true, detail: `无可抽次数（已尝试 ${targetDraws} 次）` }
    } catch (error) {
      return { ok: false, detail: describeError(error, '抽奖') }
    }
  },

  /**
   * `makeup`：**断签补登**（2026-11-07 新增，移植自 88lin/workbuddy-auto-signin）。
   *
   * ## 为什么必须有它
   *
   * 连登奖励按「当月断签即清零」计算。此前本项目完全没有补登能力 ——
   * 一旦因为账号冷却 / 容器重启 / 网络抖动漏签一天，连签天数直接归零，
   * 档位奖励全部作废，**而且没有任何补救手段**。
   *
   * ## 判据全靠服务端数据，不靠本地猜测
   *
   * - 「哪天断了」只从 `heatmap`（活跃日历）里 `score === 0` 的日期判断；
   * - `makeup_dates` 是**已补过**的历史，不能当待办清单用（照抄参考实现踩过的坑）；
   * - 结构异常一律抛错 —— 补登卡是稀缺资源（每月最多 4 张），猜错就白费一张。
   *
   * ⚠️ 每轮最多用 1 张：链式补登会掩盖「为什么断签」这个更该修的问题。
   */
  async makeup(ctx, _step, env): Promise<ActionResult> {
    try {
      const [streak, heatmap] = await Promise.all([
        streakStatus({ uid: ctx.uid, accessToken: ctx.accessToken }, env),
        fetchHeatmap({ uid: ctx.uid, accessToken: ctx.accessToken }, env),
      ])
      // 优先复用 streakStatus 已带回的 launch_date，避免冗余多打一次 /activity/growth/streak
      const launchDate = streak.launchDate ?? ''

      const candidates = makeupCandidates({
        today: heatmap.today,
        launchDate,
        cells: heatmap.cells,
        makeupDates: streak.makeupDates,
      })
      if (candidates.length === 0) return { ok: true, detail: '本月没有需要补登的日期' }
      if (streak.makeupCards <= 0) {
        return { ok: true, detail: `有 ${candidates.length} 天可补登，但补登卡已用完` }
      }

      const day = candidates[0] as string
      const result = await useMakeupCard({ uid: ctx.uid, accessToken: ctx.accessToken }, env, day)
      return { ok: true, detail: result.detail }
    } catch (error) {
      return { ok: false, detail: describeError(error, '补登') }
    }
  },

  /**
   * `buddyBox`：开 Buddy 盲盒（能量型奖励）。
   *
   * ⚠️ **必须在派出旅行之前执行**：开盲盒会覆盖旅行记录（参考实现实测）。
   * 计划表里这个动作排在 `travel` 之前。
   *
   * ⚠️ 上限 5 次：单轮开太多既没必要，也会放大风控暴露面。
   */
  async buddyBox(ctx, _step, env): Promise<ActionResult> {
    try {
      const quota = await buddyQuota({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      if (quota.remaining <= 0) return { ok: true, detail: '没有可开的盲盒' }

      // ⚠️ 对齐 `L0NE-6/WorkBuddy-Daily` `db08e48` 状态机保护：
      // 开盲盒会覆盖当前伙伴的旅行记录！若上一趟旅行已归来（`arrived`），必须先带 `record_id` 领奖；
      // 仅当状态确认处于 `idle`（或状态接口未返回明确非 idle 态）时才允许开盒。
      // 查旅行状态失败时严禁假装 idle（否则 buddyOpen 会直接覆盖未领奖励的旅行记录）
      let ts = await travelStatus({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      if (ts.state === 'arrived') {
        await travelClaim({ uid: ctx.uid, accessToken: ctx.accessToken }, env, ts.recordId).catch(() => {})
        ts = await travelStatus({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      }
      if (ts.state !== '' && ts.state !== 'idle') {
        return {
          ok: true,
          detail: `伙伴当前处于 ${ts.state} 状态，跳过开盲盒以免覆盖旅行记录`,
        }
      }

      const limit = Math.min(quota.remaining, 5)
      let opened = 0
      for (let i = 0; i < limit; i += 1) {
        const r = await buddyOpen({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
        if (!r.opened) break
        opened += 1
      }
      const energy = await energyBalance({ uid: ctx.uid, accessToken: ctx.accessToken }, env)
      return {
        ok: true,
        detail: opened > 0 ? `开了 ${opened} 个盲盒，当前能量 ${energy}` : '盲盒本轮未开出（幂等命中）',
      }
    } catch (error) {
      return { ok: false, detail: describeError(error, 'Buddy 盲盒') }
    }
  },

  async verifyAndClaim(ctx, step, env): Promise<ActionResult> {
    try {
      if (isMpTask(step.code)) {
        if (!isCnRealm(ctx.realm)) {
          return { ok: true, detail: `${step.code} 属国服小程序任务，国际版跳过` }
        }
        // 小程序顺序任务若未下发或未到解锁日（`locked: true`），直接跳过，避免无谓的 12s 回读轮询
        const mpTasks = await listTasks(ctx, env, { mp: true }).catch(() => undefined)
        if (mpTasks !== undefined) {
          const found = mpTasks.find((t) => t.taskCode === step.code)
          if (found === undefined) {
            return { ok: true, detail: `${step.code} 当前未下发，跳过回读` }
          }
          if (found.locked) {
            return { ok: true, detail: `${step.code} 尚未解锁，跳过回读` }
          }
        }
      }

      const outcome = await verifyAndClaim(
        {
          uid: ctx.uid,
          accessToken: ctx.accessToken,
          realm: ctx.realm,
        },
        env,
        step.code,
      )
      // 领奖成功但进度仍显示未领取时，不作为失败（可能上游状态滞后）
      const claimOk = outcome.claim === undefined || outcome.claim.claimed || outcome.verify.done
      return { ok: claimOk, detail: outcome.detail }
    } catch (error) {
      return { ok: false, detail: describeError(error, `${step.code} 领奖`) }
    }
  },
}

/** 夜间对话的次数上限（防上游返回异常大的 target 导致无限对话）。 */
const MAX_NIGHT_CHATS = 10

/**
 * 专家批量使用：拉真实列表 → 逐个「召唤 → 真实对话 → 使用事件」。
 *
 * ⚠️ 逐个**独立容错**：某一位专家失败就换下一位，直到凑够 `count` 位。
 * 不因为一位失败就整体失败 —— 那样会让剩下的配额白花。
 */
async function runExpertBatch(
  ctx: ActionContext,
  env: Env,
  expertType: string,
  count: number,
  label: string,
): Promise<ActionResult> {
  try {
    const experts = await marketExpertList({ uid: ctx.uid, accessToken: ctx.accessToken }, env, expertType)
    if (experts.length === 0) return { ok: false, detail: `${label}：专家市场列表为空（无法取得真实专家 id）` }

    let ok = 0
    let lastError = ''
    for (let i = 0; i < experts.length && ok < count; i += 1) {
      const expert = experts[i]
      if (expert === undefined) continue
      const outcome = await expertUseChain(
        { uid: ctx.uid, accessToken: ctx.accessToken, nickname: ctx.nickname },
        env,
        expert,
        (events) => reportDesktop({ uid: ctx.uid, accessToken: ctx.accessToken }, env, sanitizeEvents(events)),
      )
      if (outcome.ok) ok += 1
      else lastError = outcome.detail
      // 间隔：反风控（Go 侧 expertSummonGap = 6s，不要调小）
      if (ok < count && i < experts.length - 1) {
        await new Promise<void>((r) => setTimeout(r, EXPERT_SUMMON_GAP_MS))
      }
    }

    return ok >= count
      ? { ok: true, detail: `已对 ${ok} 位真实专家完成召唤+使用链（类型 ${expertType}）` }
      : { ok: false, detail: `${label}：仅完成 ${ok}/${count} 位${lastError === '' ? '' : `；最后一次失败：${lastError}`}` }
  } catch (error) {
    return { ok: false, detail: describeError(error, label) }
  }
}

/** 统一错误描述（保留原文片段，便于定位）。 */
function describeError(error: unknown, label: string): string {
  if (error instanceof UpstreamError) {
    return `${label}失败（${error.kind}）：${error.message}`
  }
  return `${label}异常：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`
}

/**
 * 执行一步（**唯一入口**）。
 *
 * 判定顺序即纪律：
 * 1. **需要真实对话的任务**直接拒绝（第一版范围外，显式说明原因）；
 * 2. 未注册的动作 → 显式报错（**不静默跳过** —— 那会让用户以为任务做了）；
 * 3. 已注册动作 → 执行，异常**包装成失败结果**（不让 alarm 崩掉）。
 */
export async function executeAction(step: TaskStep, ctx: ActionContext, env: Env): Promise<ActionResult> {
  // 未注册的动作 → 显式报错（**不静默跳过**：那会让用户以为任务做了）
  const handler = ACTIONS[step.action]
  if (handler === undefined) {
    return { ok: false, detail: `未注册的动作：${step.action}` }
  }

  // ⚠️ 这里**刻意不再**拦截「需要真实对话」的任务。
  //
  // 是否跑真实对话由 **计划层** 决定（`plans.ts` 的 `includeRealChat`）——
  // 那是唯一能同时知道「用户显式要求了」与「该任务是否已达标」的地方。
  //
  // 早期版本在这里加了一道 `NEEDS_REAL_CHAT.has(step.code)` 的硬闸，
  // 结果把已经实现好的 5 个真实对话动作**全部拦死**（线上实测：
  // `growth + includeRealChat` 的 10 个步骤全部报「不在第一版范围」）。
  // 教训：门禁要放在**决定要不要入队**的地方，而不是放在执行处 ——
  // 后者会让「实现好了但没接线」这种问题只在运行时才暴露。

  // 执行；任何异常都转成失败结果（带原文），不向上抛
  try {
    return await handler(ctx, step, env)
  } catch (error) {
    return { ok: false, detail: describeError(error, step.action) }
  }
}

/** 已注册的动作名（供面板展示与单测核对）。 */
export function registeredActions(): string[] {
  return Object.keys(ACTIONS).sort()
}

/** 供外部构造步骤时复用的头构造器。 */
export const headerBuilders = {
  billing: (uid: string, token: string, realm?: UpstreamRealm) => billingHeaders({ uid, accessToken: token, realm }),
  desktop: (uid: string, token: string) => desktopHeaders({ uid, accessToken: token }),
  web: (uid: string, token: string) => webHeaders({ uid, accessToken: token }),
  mp: (uid: string, token: string) => mpHeaders({ uid, accessToken: token }),
}

/** 供单测核对 mp machineId 常量。 */
export const MP_MACHINE_ID_FOR_TEST = MP_MACHINE_ID
/** 供单测核对事件类型。 */
export type { Event }

/**
 * 「指定专家」任务表（v0.9.66）。
 *
 * ## 专家 id 的来源（**只读 dump 实测，不是猜的**）
 *
 * `GET /v2/activity/growth/tasks` 返回的每个任务都带 `jump_url`，
 * 其中 4 个 `expert_use_*` 的 deeplink 里**直接写着 expertId**：
 *
 * ```
 * expert_use_maidehao           → ex_GDl31WahyIH0   「中国电商运营专家」   +50
 * expert_use_douyinyin          → ex_FbY5nlWTqDod   「抖音策略师」         +50
 * expert_use_shangjia_xuanchuan → ex_Weo3x2EZuSDm   「商家宣传页与海报设计师」+50
 * expert_use_bowangwang         → ex_WZY136wV5aMt   「直播电商教练」       +50
 * ```
 *
 * ⚠️ `WorkBuddy_Valorant`（无畏契约拼豆专家）**不在表里** —— 它的 `jump_url`
 * 是 `workbuddy://expert`（没有 expertId），只能从市场搜，另走
 * {@link runValorantExpert}。
 *
 * ⚠️ 这些 id 是**上游数据**，会随运营活动变。失效的表现是
 * 「召唤链上报成功但进度不涨」—— 届时重新 dump `jump_url` 对齐，
 * **不要凭名字去市场搜**（同名/近名专家很多，搜错会白烧一次对话）。
 */
const NAMED_EXPERTS: Record<string, { expertId: string; name: string; keyword: string }> = {
  // ⚠️ `name` 是**市场里的真实名字**，不是任务标题 —— 实测两者不一致：
  //     任务「中国电商运营专家」在市场里叫「卖得好」
  //     任务「抖音策略师」在市场里叫「斗音音」
  //     任务「商家宣传页与海报设计师」在市场里叫「商家宣传设计师」
  //     任务「直播电商教练」在市场里叫「播旺旺」
  //   名字只用于日志展示；**匹配一律按 expertId**。
  // ⚠️ `keyword` 用于搜索：专家库有 **3.7 万个**，翻页永远翻不到，
  //    必须按关键词缩小范围再按 id 匹配。
  expert_use_maidehao: { expertId: 'ex_GDl31WahyIH0', name: '卖得好', keyword: '中国电商运营专家' },
  expert_use_douyinyin: { expertId: 'ex_FbY5nlWTqDod', name: '斗音音', keyword: '抖音策略师' },
  expert_use_shangjia_xuanchuan: { expertId: 'ex_Weo3x2EZuSDm', name: '商家宣传设计师', keyword: '商家宣传页与海报设计师' },
  expert_use_bowangwang: { expertId: 'ex_WZY136wV5aMt', name: '播旺旺', keyword: '直播电商教练' },
  /**
   * `WorkBuddy_Valorant`（无畏契约拼豆专家，+100）。
   *
   * ⚠️ 它的 `jump_url` 是 `workbuddy://expert`（**没有 expertId**），
   * 所以这里写死社区实测的 id（`ex_xQHHD1u5Jkua`，实测市场版本 v1.3.1）。
   * 验证方式：关键词搜「无畏契约」命中 3 条，该 id 在列表里。
   *
   * ⚠️ 活动截止 **2026-11-15**，过期后这个任务会从列表消失 ——
   * 届时 `runNamedExpert` 的「已完成则跳过」会先命中，不会报错。
   */
  WorkBuddy_Valorant: { expertId: 'ex_xQHHD1u5Jkua', name: '无畏契约拼豆专家', keyword: '无畏契约' },
}

/**
 * 跑一次「指定专家」任务：召唤 → 真实对话 → 使用事件。
 *
 * ## 名字与分类**从任务列表读**，不用表里的
 *
 * 事件链要带 `displayNameZh` / `professionZh` / `categories`，
 * 上游判据会核对。表里只存 id 与中文名（排障用），
 * 真实字段一律取自市场列表 —— 编造名字会让「上报 200 但进度不涨」。
 *
 * ⚠️ 市场列表里找不到该 id 时**如实报错**，不回退成「随便找一个」：
 * 那会烧掉一次真实对话配额，还点亮不了任务。
 */
async function runNamedExpert(
  ctx: ActionContext,
  env: Env,
  taskCode: string,
  named: { expertId: string; name: string; keyword: string } | undefined,
): Promise<ActionResult> {
  if (named === undefined) return { ok: false, detail: `${taskCode}：任务表里没有这个专家 id` }
  try {
    // 先看这个任务是否已经下发 / 达标 / 领过 —— 未下发（如活动已过期）或已完成的账号绝不再白烧一次真实对话
    const tasks = await listTasks({ uid: ctx.uid, accessToken: ctx.accessToken, realm: ctx.realm }, env)
    const task = tasks.find((t) => t.taskCode === taskCode)
    if (tasks.length > 0 && task === undefined) {
      return { ok: true, detail: `${taskCode} 当前未下发（活动可能已结束），跳过` }
    }
    if (task !== undefined && task.claimed) return { ok: true, detail: `${taskCode} 已完成并领取，跳过` }
    if (task !== undefined && task.claimable) return { ok: true, detail: `${taskCode} 进度已达标，跳过对话` }

    /**
     * 🔴 **必须按关键词搜，不能直接用默认列表**
     *
     * 专家库 3.7 万个，默认列表只给推荐前 20 个 —— 目标专家**永远不在里面**。
     * 我第一版就是这样，报「不在专家市场列表里（市场共 20 位）」，
     * 看起来像上游换了专家，其实是我只看了第一页。
     *
     * ⚠️ 搜到之后**仍按 expertId 精确匹配**：关键词会命中同类多个专家
     *（实测「中国电商运营专家」命中 7 条），靠名字猜会召唤错人。
     */
    const market = await marketExpertList(
      { uid: ctx.uid, accessToken: ctx.accessToken },
      env,
      'agent',
      named.keyword,
      50,
    )
    const expert = market.find((e) => e.expertId === named.expertId)
    if (expert === undefined) {
      return {
        ok: false,
        detail: `${taskCode}：搜索「${named.keyword}」得到 ${market.length} 位专家，`
          + `但里面没有 ${named.expertId}（「${named.name}」）—— 上游可能下架或换了 id，需重新对齐 jump_url`,
      }
    }

    const outcome = await expertUseChain(
      { uid: ctx.uid, accessToken: ctx.accessToken, nickname: ctx.nickname },
      env,
      expert,
      (events) => reportDesktop({ uid: ctx.uid, accessToken: ctx.accessToken }, env, sanitizeEvents(events)),
    )
    return outcome.ok
      ? { ok: true, detail: `已召唤「${named.name}」并完成对话` }
      : { ok: false, detail: `${taskCode}：${outcome.detail}` }
  } catch (error) {
    return { ok: false, detail: describeError(error, taskCode) }
  }
}
