/**
 * 任务步骤的**协议类型与节奏常量**。
 *
 * ## 为什么单独一个文件（而不是放在 TaskRunnerDO.ts 里）
 *
 * 这些是纯数据，被 `plans.ts` / `actions.ts` / `verify.ts` 共用。
 * 若定义在 `TaskRunnerDO.ts` 里，那三个模块 import 它就会把
 * `import { DurableObject } from 'cloudflare:workers'` **一起拽进来** ——
 * 而 `cloudflare:workers` 是 Workers 运行时内置模块，**Node 下无法解析**，
 * 导致单测（在 Node 里跑）直接崩在加载阶段。
 *
 * ⇒ 把纯数据与 DO 实现分开，依赖方向就干净了：
 * `步骤定义 → 计划/动作`，`DO → 动作`，而**动作不再依赖 DO**。
 */

/**
 * 单个任务步骤。
 *
 * `action` 是**字符串**而不是函数 —— DO 的 RPC 只传可结构化克隆的值，
 * 函数无法跨 isolate 传递（见 `TaskRunnerDO` 的文件头说明）。
 */
export interface TaskStep {
  /** 任务码（如 `chat_5` / `first_buddy`）。 */
  code: string
  /** 该步骤的动作标识 —— 字符串，由 `actions.ts` 解释。 */
  action: string
  /** 进入下一步前等待的毫秒数。 */
  delayMs: number
}

/**
 * `listTasks` 拉回的单条任务精简快照。
 *
 * 用于在 `growth` 计划开头的 `listTasks` 之后动态剪枝后续队列：
 * 上游未下发、已领取或未解锁的成长任务直接 0 请求跳过，避免老号每天白跑几十步无效埋点与真实对话。
 */
export interface TaskSnapshotItem {
  taskCode: string
  claimed: boolean
  claimable: boolean
  locked: boolean
  acceptStatus: string
}

/** 一次任务运行的持久化状态。 */
export interface RunState {
  uid: string
  /** 任务计划名称（如 daily, growth, checkin）。 */
  plan?: string
  /** 待执行的步骤队列（先进先出）。 */
  queue: TaskStep[]
  /** 已完成步骤的摘要（用于回报与去重）。 */
  done: Array<{ code: string; action: string; ok: boolean; detail: string }>
  /** 运行是否已结束。 */
  finished: boolean
  /** 最后一步的失败原因（空 = 无失败）。 */
  lastError: string
  /**
   * 用户**已请求取消**（2026-10-21 审查补，并发专项）。
   *
   * ⚠️ 与 `finished` 是两件事，不能合并：`cancel()` 会把 `finished` 置真，
   * 但**正在执行的那一步**结束时会把进入本步之前的旧快照整体回写
   *（`save(state)`），于是 `finished` 又被改回 `false`、`queue` 也回来了，
   * 接着还会重排 alarm —— 用户看到「已取消」自己翻回「运行中」，
   * 剩下的步骤（可能含 5 个真实对话）照跑。
   *
   * 有了这个标记，回写前就能发现「期间有人取消过」，改为只并入本步结果。
   */
  cancelRequested?: boolean
  /** 下步最早执行时刻（毫秒）。旧版进度缺省时按原调度唤醒。 */
  nextRunAt?: number
  startedAt: number
  updatedAt: number
}

/** 执行一步所需的账号上下文（由调用方在 `start` 时一并给出并持久化）。 */
export interface RunContext {
  /** 访问令牌（**不要在日志里打印**）。 */
  accessToken: string
  /** 上游 uid。 */
  uid: string
  /** 昵称（事件里要用）。 */
  nickname: string
  /** 日志分组用的 realm。 */
  realm: string
  /** 触发来源（`'cron'` 表示自动定时任务，`'manual'` 表示人工手动触发；缺省按 `'manual'` 处理）。 */
  triggeredBy?: 'cron' | 'manual'
}

/**
 * 各步骤之间的默认安全间隔（Go 侧**实测**值，见 AGENTS.md §2.4）。
 *
 * ⚠️ **不要为了「跑快」调小它们。** 这些是反风控间隔，不是性能参数：
 * `mpChatEvent`（45s）是服务端**回滚进度**的下限；
 * `report`（1050ms）是连续上报的最小间隔。
 */
export const GAP = {
  /** `reportGap`：事件上报之间的间隔。 */
  report: 1050,
  /** `claimPollGap`：进度回读之间的间隔。 */
  claimPoll: 3000,
  /** `mpActionGap`：mp 任务动作间隔。 */
  mpAction: 2000,
  /** `mpChatEventGap`：mp 对话事件间隔（**必须**够长，否则服务端回滚进度）。 */
  mpChatEvent: 45_000,
} as const

/**
 * Cron 扇出会不会给出**空令牌**（即 DO 侧需要自己去账号池补取凭据）。
 *
 * ## ⚠️ 为什么这个判据必须存在（实测踩到的静默故障）
 *
 * `src/index.ts` 的 `scheduled()` 只做廉价扇出（Cron 只有 10ms CPU，
 * 见 AGENTS.md §8.2.1），因此**刻意传 `accessToken: ''`**。
 * 而 DO 若直接把空串当 Bearer 发出去，上游对**所有**请求都回 401。
 *
 * 实测证据（2026-10-04，线上 `/admin/tasks/status`）：10:00 UTC+8 那次 cron
 * 运行的 `done[]` 里 `listTasks` / `first_buddy` 的原因清一色是 `upstream 401`
 * —— 也就是说**自动任务从未真正执行过**，「自动签到」自然也从未生效。
 * 用户报的「每日任务/签到不工作」正对应这个状态。
 *
 * 抽成纯函数是为了能被单测钉住：判据只有「是否为空串」，
 * 不依赖网络、DO 或时间。
 */
export function needsCredentialFetch(contextAccessToken: string): boolean {
  return contextAccessToken === ''
}

/**
 * 取本次动作真正该用的令牌。
 *
 * 调用方在 `needsCredentialFetch` 为真时先去账号池取凭据，
 * 取到就用它，取不到（账号无凭据）**保持空串** —— 让上游如实回 401，
 * 而不是拿一个编造的令牌掩盖真实原因。
 */
export function effectiveAccessToken(contextAccessToken: string, fetchedAccessToken: string): string {
  return needsCredentialFetch(contextAccessToken) ? fetchedAccessToken : contextAccessToken
}
