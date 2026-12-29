/**
 * 任务计划表：任务码 → 步骤序列（**纯函数**）。
 *
 * ## 为什么单独一个文件
 *
 * AGENTS.md §5 的分层纪律：**协议表与执行逻辑分离**。
 * 上游改了某个任务的判据时，**只改这里**（步骤编排）或 `../upstream/events.ts`
 * （事件形状），不动 DO 与动作实现。
 *
 * ## 反风控间隔是协议的一部分，不是性能调优
 *
 * 每个步骤的 `delayMs` 直接来自 Go 侧实测（AGENTS.md §2.4）。
 * ⚠️ **不要为了「跑快点」调小它们** —— `mpChatEventGap = 45s` 是服务端
 * **回滚进度**的下限，调小会让任务白跑。
 */

import { GAP, type TaskSnapshotItem, type TaskStep } from './steps.js'
import { NEEDS_REAL_CHAT } from './actions.js'

/**
 * 第一版支持的**零对话消耗**任务 → 动作名。
 *
 * ⚠️ 这里**只列零消耗动作**。需要真实对话的任务在 `REAL_CHAT_ACTIONS`
 * （见下方），由 `includeRealChat` 控制是否入队 ——
 * 这样挂 cron 的日常计划**永远不会**在用户无感知的情况下消耗配额。
 */
const ZERO_COST_ACTIONS: ReadonlyArray<{ code: string; action: string }> = [
  { code: 'chat_5', action: 'chat5' },
  { code: 'first_buddy', action: 'firstBuddy' },
  { code: 'RichMeow_Chat', action: 'richMeow' },
  { code: 'Buddy_App', action: 'buddyApp' },
  { code: 'Buddy_App_QQ', action: 'buddyApp' },
  { code: 'automation_1', action: 'automationCreate' },
  { code: 'Library_read', action: 'libraryRead' },
  { code: 'template_5', action: 'templateUse' },
  { code: 'playbook_prompt', action: 'playbookPrompt' },
  { code: 'create_canvas', action: 'createCanvas' },
  { code: 'Hp_Appearance', action: 'hpAppearance' },
  // 2026-11 国服新增零消耗「分享技能」（+50 积分 +5 能量，四步判据链见 actions.ts#skillShare）
  { code: 'skill_share', action: 'skillShare' },
  // 小程序顺序任务第 1、2 阶段（纯 HTTP 上报即可点亮，零模型配额消耗；未下发或未解锁时秒跳）
  { code: 'Sequential_Tasks_1', action: 'sequentialTask1' },
  { code: 'Sequential_Tasks_2', action: 'sequentialTask2' },
]

/**
 * 需要**真实对话**的任务 → 动作名（**会消耗配额**）。
 *
 * ⚠️ 这些**默认不入队**，只有 `includeRealChat` 为 true 时才加入
 * （见 `planGrowth` 的参数说明）。
 *
 * 理由：`daily` 计划挂在每小时 cron 上。若把会消耗配额的任务放进去，
 * 用户会在**无感知**的情况下持续花配额 —— 那不可接受。
 */
export const REAL_CHAT_ACTIONS: ReadonlyArray<{ code: string; action: string }> = [
  { code: 'expert_5', action: 'expert5' },
  // 2026-11-05 上游新增的 4 个「体验指定专家」任务（各 +50 积分）。
  // 每个都要真实召唤 + 一次对话，故归在真实对话组（默认不进 cron）。
  { code: 'expert_use_maidehao', action: 'expertUseMaidehao' },
  { code: 'expert_use_douyinyin', action: 'expertUseDouyinyin' },
  { code: 'expert_use_shangjia_xuanchuan', action: 'expertUseShangjia' },
  { code: 'expert_use_bowangwang', action: 'expertUseBowangwang' },
  // 注：`WorkBuddy_Valorant`（无畏契约拼豆专家，+100）已于 2026-11-15 活动截止下线，
  // 从默认执行队列移除以避免每轮白跑 2 步空跳；`actions.ts` 仍保留 `valorantExpert` 以防返场。
  { code: 'Expert_team_use_3', action: 'expertTeamUse3' },
  { code: 'skill_1', action: 'skill1' },
  { code: 'Expert_lighthouse', action: 'expertLighthouse' },
  { code: 'black_cat', action: 'blackCat' },
]

/**
 * **非任务类**的日常动作（不挂在任何 task code 上，故没有 `verifyAndClaim`）。
 *
 * ## 为什么单独一张表
 *
 * `ZERO_COST_ACTIONS` 里每一项都对应一个**成长任务**（有 task code，
 * 做完要回读 + 领奖）。而猫猫旅行 / 连登兑换 / 抽奖是**独立的活动**：
 * 它们没有 task code，奖励由活动接口直接发放，故**不能**走 `verifyAndClaim`
 * （那会去任务列表里找一个不存在的任务，白跑一轮并留下一条假的「未达标」）。
 *
 * ⚠️ 全部**零对话消耗** —— 可以安全地进挂 cron 的自动计划。
 * ⚠️ 全部**幂等**：重复执行不会重复领奖（上游对已领取回业务码）。
 */
const DAILY_ACTIVITY_ACTIONS: ReadonlyArray<{ code: string; action: string }> = [
  // ⚠️ **顺序有语义，不能随便调**：
  //
  // 1. `makeup` 必须最先：它会把连登链接回去，后面的 `redeemStreak`
  //    才能看到「已解锁」的高档位（否则断签导致档位全是 locked）。
  // 2. `buddyBox` 必须在 `travel` **之前**：开盲盒会覆盖旅行记录
  //    （参考实现 88lin/workbuddy-auto-signin 实测结论）。
  // 3. `travel` 自己保证「先领后派」。
  { code: 'makeup', action: 'makeup' },
  { code: 'buddy_box', action: 'buddyBox' },
  // 先领上一次的旅行奖励，再出发为下一次准备（动作内部保证顺序）
  { code: 'travel', action: 'travel' },
  // 连登档位兑换（逐档、单档失败不中断）
  { code: 'redeem_streak', action: 'redeemStreak' },
  // 抽奖（次数为 0 时不打上游）
  { code: 'lottery', action: 'lottery' },
]

/**
 * 每日计划：只读探测 → 签到 → 解冻相关查询。
 *
 * 顺序即执行顺序：先只读探测（确认账号可用 + 拿到进度），
 * 再做写操作（签到）。这样失败时能快速定位是「账号问题」还是「动作问题」。
 */
export function planDaily(): TaskStep[] {
  return [
    { code: '_probe', action: 'listTasks', delayMs: GAP.report },
    { code: 'checkin', action: 'checkin', delayMs: GAP.report },
    // 签到后查余额（只读展示）。
    // ⚠️ 它**不会**解冻任何账号：本引擎的 balance 动作不写 credits、也不调
    // `clearHardIfRecovered`。真正的「余额恢复 ⇒ 解冻 hard」只在
    // `/admin/accounts/balance` 与整点 cron 两条入口（见 `src/index.ts`）。
    { code: '_probe', action: 'balance', delayMs: 0 },
  ]
}

/**
 * 成长任务计划：只做**零对话消耗**的动作。
 *
 * ⚠️ 每个动作后面跟一次「回读 + 领奖」步骤：
 * 上游计分异步（实测 5–8s），且**达标后必须显式领奖**才会到账。
 * 少了这一步，任务做了但积分永远拿不到，且没有任何报错。
 */
export function planGrowth(options?: { includeRealChat?: boolean }): TaskStep[] {
  const includeRealChat = options?.includeRealChat === true

  const steps: TaskStep[] = [
    // 先拉一次列表，确认账号可用并拿到当前进度
    { code: '_probe', action: 'listTasks', delayMs: GAP.report },
    // ⚠️ **必须先「接受」任务再上报行为**：上游 accept 不产生进度，
    // 但只有已接受的任务才会计分（见 `actions.ts` 的 `acceptPending`）。
    // 本引擎此前从不接受任务 ⇒ 未接受的任务上报了也不点亮。
    // 幂等，重复运行无副作用。
    { code: '_probe', action: 'acceptPending', delayMs: GAP.report },
    // ⚠️ **签到必须在本计划里**。面板与文档都承诺「签到 → 成长任务 → 领奖」
    //（旧版面板任务说明、`src/index.ts:447`），
    // 但早期 `planGrowth` **没有这一步** —— 用户点「执行每日任务」时只跑了成长任务，
    // **从未签到**。实测证据（2026-10-04，线上 `/admin/tasks/status`）：
    // 该按钮对应的一次运行 `done` 里有 23 步、`chat_5`/`first_buddy`/… 全在，
    // 却**没有任何 checkin 步骤**。
    //
    // 签到是**幂等**的（已签到时上游回业务码 10001，见 `upstream/checkin.ts:9-10`），
    // 故与 `daily` 计划重复执行无副作用。
    { code: 'checkin', action: 'checkin', delayMs: GAP.report },
  ]

  const actions = includeRealChat
    ? [...ZERO_COST_ACTIONS, ...REAL_CHAT_ACTIONS]
    : ZERO_COST_ACTIONS

  // ⚠️ **活动类动作放在成长任务之前**。理由：旅行/连登/抽奖是**直接发积分**的，
  // 而成长任务要靠回读确认、耗时更长。先做「确定性收益」再去做「需要回读的」，
  // 万一后面某步超时或中断，用户至少已经拿到活动的积分。
  for (const { code, action } of DAILY_ACTIVITY_ACTIONS) {
    steps.push({ code, action, delayMs: GAP.report })
  }

  // 在日常活动领奖后、真实对话任务前补一次余额采样，隔离「活动增分」与「对话扣分」。
  if (includeRealChat) {
    steps.push({ code: '_probe', action: 'balance', delayMs: GAP.report })
  }

  for (const { code, action } of actions) {
    // 双保险：零消耗计划里绝不出现需要真实对话的任务
    if (!includeRealChat && NEEDS_REAL_CHAT.has(code)) continue
    steps.push({ code, action, delayMs: GAP.report })
    // 回读 + 领奖（内部有界轮询 ~12s；步间再留一次间隔）
    //
    // ⚠️ 真实对话类任务的间隔要更长：它们前面刚发过真实 chat，
    // 紧接着回读很可能还没落定（上游异步计分 5–8s）。
    steps.push({ code, action: 'verifyAndClaim', delayMs: includeRealChat ? GAP.claimPoll : GAP.report })
  }

  // 🔴 最终收尾：全部任务做完并领奖后，查一次最新余额并自动回写账号池
  // （2026-11-05 修复：原来 growth 计划末尾没有这一步，导致跑完任务后面板积分不刷新）
  steps.push({ code: '_probe', action: 'balance', delayMs: 0 })

  return steps
}

/**
 * 国际版（workbuddy.ai）每日计划：只有一步「网页端活跃对话」。
 *
 * ⚠️ 国际版**没有**签到/成长任务接口，`daily`/`growth` 里的动作全是国内版协议，
 * 对国际版账号只会白跑一轮失败 —— 故单独一个计划。
 * ⚠️ 这一步会消耗极少量配额（钉到免费模型，见 `upstream/webagent.ts`）。
 */
export function planIntlDaily(): TaskStep[] {
  return [
    { code: 'web_daily_chat', action: 'webDailyChat', delayMs: GAP.report },
    // 打卡完成后刷新一次余额并回写账号池，便于面板与账本及时体现增分
    { code: '_probe', action: 'balance', delayMs: 0 },
  ]
}

/** 计划名。 */
export type PlanName = 'daily' | 'growth' | 'intlDaily'

/** 按名称取计划。`includeRealChat` 只对 `growth` 有意义。 */
export function planByName(
  name: PlanName,
  options?: { includeRealChat?: boolean },
): TaskStep[] {
  switch (name) {
    case 'intlDaily':
      return planIntlDaily()
    case 'daily':
      // ⚠️ daily 计划**永远**不含真实对话任务（它挂在 cron 上，不能让用户无感知花配额）
      return planDaily()
    case 'growth':
      return planGrowth(options)
  }
}

/** 导出零消耗动作表（供面板展示与单测核对）。 */
export function zeroCostActions(): ReadonlyArray<{ code: string; action: string }> {
  return ZERO_COST_ACTIONS
}

/** 成长任务码集合（受上游任务列表控制；不包含每日签到与旅行/盲盒/连登/抽奖等独立日常活动）。 */
export const GROWTH_TASK_CODES: ReadonlySet<string> = new Set([
  ...ZERO_COST_ACTIONS.map((a) => a.code),
  ...REAL_CHAT_ACTIONS.map((a) => a.code),
])

/**
 * 根据 `listTasks` 返回的真实上游任务快照动态剪枝后续队列（纯函数）。
 *
 * 规则：
 * 1. 核心日常步骤（`checkin` / `makeup` / `buddy_box` / `travel` / `redeem_streak` / `lottery` /
 *    `balance` / `web_daily_chat`）**永远保留**，绝不误剪；
 * 2. 若没有任何 `not_accepted` 的未领未锁任务，剪掉紧跟的 `acceptPending`（省 1 次重复查列表）；
 * 3. 属于 `GROWTH_TASK_CODES` 的成长任务步骤：
 *    - 未在快照中出现（活动已下线或未对该号下发）或已领取（`claimed`）→ 动作与 `verifyAndClaim` 全部移除；
 *    - 已锁定（`locked`）→ 除非是 `Sequential_Tasks_2` 且前置 `Sequential_Tasks_1` 待完成，否则全部移除；
 *    - 已达标未领奖（`claimable`）→ 移除重复上报动作，仅保留 `verifyAndClaim` 直接领奖；
 *    - 待完成 → 动作与 `verifyAndClaim` 全部保留。
 */
export function pruneQueueByTaskSnapshot(
  queue: readonly TaskStep[],
  snapshot: readonly TaskSnapshotItem[],
): { queue: TaskStep[]; skippedSteps: number; skippedTasks: number } {
  const byCode = new Map<string, TaskSnapshotItem>()
  for (const item of snapshot) {
    byCode.set(item.taskCode, item)
  }

  const hasNeedAccept = snapshot.some(
    (t) => !t.claimed && !t.locked && t.acceptStatus === 'not_accepted',
  )
  const seq1 = byCode.get('Sequential_Tasks_1')
  const seq1Pending = seq1 !== undefined && !seq1.claimed && !seq1.locked

  const kept: TaskStep[] = []
  const skippedTaskCodes = new Set<string>()
  let skippedSteps = 0

  for (const step of queue) {
    if (step.action === 'acceptPending' && !hasNeedAccept) {
      skippedSteps += 1
      continue
    }

    if (!GROWTH_TASK_CODES.has(step.code)) {
      kept.push(step)
      continue
    }

    const task = byCode.get(step.code)
    if (task === undefined || task.claimed) {
      skippedSteps += 1
      skippedTaskCodes.add(step.code)
      continue
    }

    if (task.locked) {
      if (step.code === 'Sequential_Tasks_2' && seq1Pending) {
        kept.push(step)
      } else {
        skippedSteps += 1
        skippedTaskCodes.add(step.code)
      }
      continue
    }

    if (task.claimable && step.action !== 'verifyAndClaim') {
      // 进度已达标，跳过重复上报/真实对话，只留 verifyAndClaim 领奖
      skippedSteps += 1
      continue
    }

    kept.push(step)
  }

  // 折叠连续的 `_probe:balance`（例如剪枝去掉全部成长任务后，中段采样与末尾采样相邻，无需重复打两次余额接口）
  const deduped: TaskStep[] = []
  for (const step of kept) {
    const prev = deduped[deduped.length - 1]
    if (prev !== undefined && prev.action === 'balance' && step.action === 'balance') {
      skippedSteps += 1
      deduped[deduped.length - 1] = step
      continue
    }
    deduped.push(step)
  }

  return { queue: deduped, skippedSteps, skippedTasks: skippedTaskCodes.size }
}
