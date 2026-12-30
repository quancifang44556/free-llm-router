/**
 * TaskRunner Durable Object：**每账号一个**，把长任务拆成 alarm 步进的状态机。
 *
 * ## 为什么必须是状态机 + alarm，而不能「一个请求里 sleep 到底」
 *
 * AGENTS.md §2.4 记录了实测数据：Go 侧单账号跑完全部任务要**数分钟**
 * （`mpChatEventGap = 45s`，`Sequential_Tasks_6` 约 8 分钟）。
 * 而 Workers 的普通请求 handler **没有跨请求的后台执行**：
 * `setInterval` 只在请求上下文内有效，请求结束即冻结；`ctx.waitUntil()` 只延长 30 秒。
 *
 * ⇒ 唯一可行形态是：**每次 alarm 只执行一步**，存进度，再 `setAlarm()` 排下一步。
 *
 * ## 这个设计顺带解决了两个 Go 侧的痛点
 *
 * 1. **per-account 串行**：DO 天然单线程，**语义完全等价**于 Go 侧的
 *    `sync.Mutex TryLock`（`panel.go:96`），但不需要自己写锁。
 *    Go 侧要靠这把锁防「expert 系任务重复消耗真实对话」，这里由运行时保证。
 * 2. **可恢复**：进度存 DO storage，实例被回收后 alarm 仍会重新唤起 ——
 *    比 Go 侧「进程重启即丢队列」更强。
 *
 * ## 10ms CPU 纪律（Free 计划，AGENTS.md §8.2.2）
 *
 * 每一步只做：**发一个上游请求 → 解析小 JSON → 写一次状态 → 排下一步**。
 * 绝不在这里做批量循环。等待时间用 `setAlarm(now + delay)` 表达，**不用 sleep** ——
 * 因为 CPU 只计「实际执行代码」的时间，等待网络 I/O 不计入。
 *
 * ## ⚠️ 一个必须记住的约束：DO 不能接收函数
 *
 * DO 的 RPC 只传**可结构化克隆**的值，**函数无法跨 isolate 传递**。
 * 因此执行器**不能**由调用方注入，必须在 DO 内部按 `action` 名解析
 * （见 `resolveAction`）。这也是 `TaskStep.action` 是**字符串**而不是函数的原因。
 */

import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env.js'
import { migrate, readProgress, writeProgress } from '../store/db.js'
import { cstDay } from '../upstream/travel.js'
import { executeAction, type ActionContext, type ActionResult } from './actions.js'
import { pruneQueueByTaskSnapshot } from './plans.js'
import { GAP, needsCredentialFetch, effectiveAccessToken, type RunContext, type RunState, type TaskStep } from './steps.js'

/** 「多久没动过」即判上次运行已被打断（见 `start()` 里的说明）。 */
const STALE_RUN_MS = 30 * 60_000

/** 同一实例内尚未落库的步骤结果。只保留进度和日志所需的分区，不保留凭据。 */
interface PendingCommit {
  generation: number
  snapshot: RunState
  head: TaskStep
  state: RunState
  entry: RunState['done'][number]
  realm: string
}

export class TaskRunnerDO extends DurableObject<Env> {
  /** 当前运行状态（内存镜像；权威副本在 SQLite）。 */
  private run: RunState | undefined
  // 同一实例内取消后可能在同一毫秒重开。用代次隔离仍在等待 I/O 的旧步骤。
  private generation = 0
  private activeGeneration: number | undefined
  private pendingCommit: PendingCommit | undefined
  private reopening?: { state: RunState; next: Promise<RunState> }
  private writes = Promise.resolve()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage.sql, ctx.storage)
    })
  }

  // Node 等待存储时允许其他调用插入。只串行化状态提交和调度，外部 I/O 期间仍允许取消。
  private mutate<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.writes.then(operation)
    this.writes = result.then(() => undefined, () => undefined)
    return result
  }

  /**
   * 启动（或续跑）一次任务运行。
   *
   * 幂等：若已有未完成的运行，**不覆盖**，直接返回当前状态 ——
   * 避免 Cron 重复触发把队列重置成初始态（Go 侧靠 `q.running` 防重入）。
   */
  async start(
    uid: string,
    steps: TaskStep[],
    context: RunContext,
    now: number,
    /**
     * 计划名（`daily` / `growth` / `intlDaily` …）。
     *
     * 🔴 **必须传**（2026-10-21 审查补，M6 #8）：`RunState.plan` 此前**从未被写入**，
     * 于是任务日志里每一行的计划名都恒为 `daily` —— 用户分不清「这次跑的是签到
     * 还是含 5 个真实对话的 growth」，也就无法判断配额被谁烧掉。
     *
     * 它同时是**按日去重**的键：cron 扇出要跳过「今天已经跑完同一计划」的账号，
     * 没有 plan 就无法区分「今天跑过 growth」和「今天只跑过签到」。
     */
    plan?: string,
    /** 首步预约时间。判定旧运行是否超时仍使用调用方传入的当前时间。 */
    scheduledAt = now,
  ): Promise<RunState> {
    // 末步提交可能已经排在本次启动前面。入队前记下同名在途运行的代次，区分重复请求和完成后重开。
    const current = this.run
    const generation = this.generation
    const inFlightGeneration =
      current?.uid === uid && current.plan === plan && !current.finished && current.queue.length > 0 &&
      now - current.updatedAt < STALE_RUN_MS &&
      (this.activeGeneration === generation || this.pendingCommit?.generation === generation)
        ? generation
        : undefined
    const begin = () => this.begin(uid, steps, context, now, plan, scheduledAt, inFlightGeneration)
    const opening = await this.mutate(async () => {
      if (this.reopening && this.reopening.state === this.run) return this.reopening
      const result = await begin()
      const { state, completed } = result
      if (!completed) return result

      // 超时末步已经落库，撤销旧唤醒失败也要记录完成日志。并发启动共用同一个 next，
      // 在写队列外等待日志，避免阻塞取消。
      const cleanupFailure = await this.ctx.storage.deleteAlarm().then(() => undefined, (error) => ({ error }))
      const next = this.logCompletion(completed).then(() => this.mutate(async () => {
        if (this.reopening?.state === state) this.reopening = undefined
        if (cleanupFailure) throw cleanupFailure.error
        // 写日志期间可能已取消或重开。仅原完成态仍在时才继续本次启动。
        if (this.run !== state) return this.run ?? state
        return (await begin()).state
      }))
      this.reopening = { state, next }
      return this.reopening
    })
    if ('next' in opening) return opening.next
    const { state, probe } = opening
    // 执行中的 alarm 也会返回 null。查询期间若已有步骤提交或新的唤醒开始，旧结果作废。
    if (probe && (await this.ctx.storage.getAlarm()) === null) {
      await this.mutate(async () => {
        if (this.run !== probe.snapshot || this.activeGeneration === this.generation) return
        await this.ctx.storage.setAlarm(Math.max(now, state.nextRunAt ?? state.startedAt))
      })
    }
    return state
  }

  private async begin(
    uid: string, steps: TaskStep[], context: RunContext, now: number, plan: string | undefined, scheduledAt: number,
    inFlightGeneration: number | undefined,
  ): Promise<{ state: RunState; probe?: { snapshot: RunState | undefined }; completed?: PendingCommit }> {
    const existing = await this.load(uid)
    if (inFlightGeneration === this.generation && existing?.finished && !existing.cancelRequested && existing.plan === plan) {
      return { state: existing }
    }
    const active = this.activeGeneration === this.generation
    const pending = this.pendingForCurrentStep()
    /** 判死时记下的原因，要带进**新一轮**（否则面板只看到「凭空重来」）。 */
    let staleNote = ''
    // 队列和待提交结果都为空时，旧记录的 finished=false 不能阻塞下一轮。
    if (existing !== undefined && !existing.finished && (existing.queue.length > 0 || pending?.state.uid === uid)) {
      // 活动 alarm 独占本步提交与后继调度。此时 getAlarm() 返回空也不能替换或回滚。
      if (active) return { state: existing }
      /**
       * 🔴 **陈旧运行必须判死，否则永久卡死**（2026-10-21 审查补，M6 指出高危）。
       *
       * ## 缺陷链（三步一起才致命）
       * 1. 旧版 Node 适配层在**执行前**就 `DELETE system_alarms`；
       * 2. 进程在执行中被**重启/被杀**（不是抛异常，走不到兜底重排）
       *    ⇒ `restorePendingAlarms` **扫不到记录**，任务不会续跑；
       * 3. 本函数看到「未完成且有队列」就**直接 return**，且**不重排 alarm**。
       *
       * ⇒ 该账号的任务**永久停在「进行中」**：面板一直转圈，
       *   点「手动执行」返回 ok:true 却什么都不做，只能手改 SQLite 才能恢复。
       *
       * ## 修法
       * 用 `updatedAt` 判「多久没动过」。超过阈值即认定那次运行已被打断，
       * 只在新计划提交时替换旧进度，保留超时说明。启动失败时原计划仍可恢复。
       * 阈值给足（30 分钟）：正常单步远小于它，只有真被打断才会命中。
       */
      const age = now - existing.updatedAt
      if (age < STALE_RUN_MS) {
        // 重试间隙仍属于本轮，抢先补交末步会把重复启动变成新一轮。只修复缺失的唤醒。
        const probe = existing.queue.length > 0 ? { snapshot: this.run } : undefined
        return { state: existing, probe }
      }
      staleNote =
        `上次运行停在整个 ${Math.round(age / 1000)} 秒无进展（多半是重启打断），已判超时并重开`
    }

    // 仅非活跃的超时运行需要补交。已取消的运行沿用独立的补录语义，不恢复业务队列。
    if (!active && pending?.state.uid === uid) {
      const saved = this.saveStep(pending, existing, now)
      if (saved.nextRunAt !== undefined) {
        try {
          await this.ctx.storage.setAlarm(saved.nextRunAt)
        } catch (error) {
          // 进度已提交，当前没有 alarm 处理器代为重试。保留旧恢复记录并兜底唤醒。
          this.retryAlarmInMemory(Math.max(saved.nextRunAt, Date.now() + 30_000))
          throw error
        }
        return { state: saved }
      }
      if (!saved.cancelRequested) return { state: saved, completed: pending }
      await this.ctx.storage.deleteAlarm()
    }

    const state: RunState = {
      uid,
      plan,
      queue: steps,
      done: [],
      finished: steps.length === 0,
      // 判死重开时把原因带过来，面板能看到「为什么重来」，而不是凭空重置。
      lastError: staleNote,
      startedAt: scheduledAt,
      updatedAt: scheduledAt,
      ...(steps.length > 0 && scheduledAt > now ? { nextRunAt: scheduledAt } : {}),
    }
    const storage = this.ctx.storage
    const [prevContext, prevUid, prevAlarm] = await Promise.all([
      storage.get<RunContext>('context'), storage.get<string>('currentUid'), storage.getAlarm(),
    ])
    // 先确认首次唤醒，再发布新队列。调度失败时无需依赖第二次进度写入来撤销启动。
    try {
      if (steps.length > 0) await storage.setAlarm(scheduledAt)
      await storage.put('context', context)
      await storage.put('currentUid', uid)
      this.save(state)
      this.generation += 1
    } catch (error) {
      // 写入可能已经生效但确认失败。逐项回滚，任何一次恢复失败都不能掩盖启动错误。
      for (const [key, previous] of [['context', prevContext], ['currentUid', prevUid]] as const) {
        try {
          if (previous === undefined) await storage.delete(key)
          else await storage.put(key, previous)
        } catch {
          console.warn('[taskrunner] 启动失败，恢复上下文失败', key)
        }
      }
      if (steps.length > 0) {
        try {
          if (prevAlarm === null) await storage.deleteAlarm()
          else await storage.setAlarm(prevAlarm)
        } catch {
          console.warn('[taskrunner] 启动失败，恢复原调度失败')
        }
      }
      throw error
    }
    return { state }
  }

  /** 查询当前运行状态（供面板轮询）。 */
  async status(uid: string): Promise<RunState | undefined> {
    return await this.load(uid)
  }

  /** 取消当前运行（人工干预）。 */
  async cancel(uid: string): Promise<void> {
    await this.mutate(async () => {
      const state = await this.load(uid)
      if (state === undefined) return
      const pending = this.pendingForCurrentStep()
      state.queue = []
      state.finished = true
      state.cancelRequested = true
      state.lastError = 'cancelled'
      delete state.nextRunAt
      // 取消不换代，已开始的步骤仍可提交结果。只有新计划才隔离整轮旧结果。
      if (pending?.state.uid === uid) this.saveStep(pending, state, Date.now())
      else this.save(state)
      await this.ctx.storage.deleteAlarm()
    })
  }

  /**
   * alarm 处理器：**每次只执行一步**。
   *
   * ## 为什么严格只做一步
   *
   * Free 计划 CPU 预算是 10ms/次调用。一步 = 一个上游请求 + 一次状态写，
   * CPU 消耗约数毫秒，稳在预算内。若在这里循环多步，上游 I/O 的排队等待会累积，
   * 且失败重试逻辑会变得难以推理。
   *
   * ## 为什么用 setAlarm 而不是 setTimeout 续期
   *
   * `setAlarm` 是**持久化**的：即使 DO 被回收，alarm 仍会触发。
   * 这是本设计能「比 Go 侧更强地抗重启」的根本原因。
   */
  override async alarm(): Promise<void> {
    // 首次立即唤醒也要等启动提交完成，不能提前消费尚无进度的 alarm。
    await this.writes
    const generation = this.generation
    if (this.activeGeneration === generation) return
    this.activeGeneration = generation
    try {
      await this.advance(generation)
    } finally {
      if (this.activeGeneration === generation) this.activeGeneration = undefined
    }
  }

  private pendingForCurrentStep(): PendingCommit | undefined {
    const pending = this.pendingCommit
    if (pending?.generation !== this.generation) return undefined
    // 执行中取消会替换快照并清空队列。同一代次稍后产出的结果仍要补入取消态。
    if (this.run?.cancelRequested && this.run.uid === pending.snapshot.uid) return pending
    // 同一计划可能连续出现相同动作，用已提交快照及队首对象区分具体步骤。
    return pending.snapshot === this.run && pending.head === this.run.queue[0] ? pending : undefined
  }

  private async advance(generation: number): Promise<void> {
    const snapshot = await this.loadCurrent()
    if (snapshot === undefined || snapshot !== this.run || generation !== this.generation) return
    const pending = this.pendingForCurrentStep()
    if (pending) return this.commitStep(pending)
    const head = snapshot.queue[0]
    if (snapshot.finished || head === undefined) {
      // 无事可做：不排下一次 alarm，让对象进入 idle（Free 计划下不计 Duration）。
      return
    }

    const now = Date.now()
    const due = snapshot.nextRunAt
    if (due !== undefined && due > now) {
      // 进度先于后继 alarm 落库，重启可能投递上一步的旧唤醒。
      return this.mutate(async () => {
        if (this.run === snapshot) await this.ctx.storage.setAlarm(due)
      })
    }
    // 只修改待提交副本。进度写入失败时，重试仍从最后一次成功落库的队列开始。
    const state = structuredClone(snapshot)
    delete state.nextRunAt
    const step = state.queue[0]
    if (step === undefined) return

    const context = await this.ctx.storage.get<RunContext>('context')
    if (this.run !== snapshot) return

    if (context === undefined) {
      // 上下文缺失是**状态损坏**，不能静默跳过 —— 那会让任务永远卡在队列头部。
      state.finished = true
      state.lastError = '运行上下文缺失（状态损坏）'
      return this.mutate(() => {
        if (this.run === snapshot) this.save(state)
      })
    }

    const pool = this.env.ACCOUNT_POOL.get(this.env.ACCOUNT_POOL.idFromName(context.realm))
    let accountState
    try {
      const accounts = await pool.listAccounts(context.realm, now)
      accountState = accounts.find((a) => a.uid === context.uid)
    } catch (error) {
      if (this.run !== snapshot) return
      // 国际版依赖当日标记防止重放。预检失败要保留队首交给 alarm 重试，不能记成业务失败。
      if (step.action === 'webDailyChat') throw error
      console.warn('[taskrunner] 账号预检失败，继续执行普通步骤', error instanceof Error ? error.name : '')
    }
    if (this.run !== snapshot) return

    // 不消费队首，也不把预检异常记为业务失败。等待池返回期间可能已取消或替换运行。
    if (context.realm === 'cn' && (accountState?.provider ?? 'buddy') === 'buddy') {
      let until = await pool.buddyPausedUntil?.(now)
      if (this.run !== snapshot) return
      if (!until && context.triggeredBy === 'cron' && snapshot.done.length === 0) {
        until = await pool.reserveBuddyTaskStart?.(now)
        if (this.run !== snapshot) return
      }
      if (until) {
        return this.mutate(async () => {
          if (this.run === snapshot) await this.ctx.storage.setAlarm(until)
        })
      }
    }

    let result: ActionResult
    try {
      // ⚠️ Cron 扇出时刻意**不读凭据**（`src/index.ts` 的 scheduled() 传
      // `accessToken: ''`），因为 Cron 只有 10ms CPU（AGENTS.md §8.2.1），
      // 在那里解密凭据会超预算。代价是 DO 侧拿到的令牌是空串 ——
      // 而空串会让**所有**上游请求 401。
      //
      // 实测证据（2026-10-04，线上 `/admin/tasks/status`）：10:00 UTC+8 那次
      // cron growth 运行的 `done[]` 里 `listTasks` / `first_buddy` 全是
      // `upstream 401` —— 即**自动任务从未真正跑通**，自动签到自然也从未生效。
      //
      // 故在这里惰性补取：只有令牌为空时才问账号池要凭据（DO 间串行调用，
      // 且只在必要时发生）。放在 try 内是为了让取凭据失败也如实落到该步的
      // error 里，不静默。
      let accessToken = effectiveAccessToken(context.accessToken, '')
      if (accountState?.disabled === true || accountState?.needsRelogin === true) {
        const stopReason = accountState.disabled ? '账号已禁用，中止剩余步骤' : '账号需重新登录，中止剩余步骤'
        state.queue = []
        state.done.push({ code: step.code, action: step.action, ok: false, detail: stopReason })
        state.lastError = stopReason
        state.finished = true
        state.updatedAt = Date.now()
        return this.mutate(() => {
          if (this.run === snapshot) this.save(state)
        })
      }
      // 冷恢复已无内存结果，复用账号池中按北京时间记录的成功标记，避免重复消耗对话配额。
      if (step.action === 'webDailyChat' && accountState?.lastIntlChatDay === cstDay(now)) {
        result = { ok: true, detail: '今日国际版网页端打卡已完成，跳过重复对话' }
      } else if (
        step.action === 'checkin' &&
        context.triggeredBy === 'cron' &&
        typeof accountState?.checkinBlockedUntil === 'number' &&
        accountState.checkinBlockedUntil > now
      ) {
        result = {
          ok: true,
          detail: '今日签到已触发风控安全拦截，自动签到已锁定至北京时间次日 00:00（手动触发仍允许）',
        }
      } else {
        if (needsCredentialFetch(context.accessToken)) {
          const credential = (await pool.getCredential(context.uid)) as { accessToken?: unknown } | undefined
          if (this.run !== snapshot) return
          accessToken = effectiveAccessToken(
            context.accessToken,
            typeof credential?.accessToken === 'string' ? credential.accessToken : '',
          )
        }

        const actionContext: ActionContext = {
          uid: context.uid,
          nickname: context.nickname,
          realm: context.realm,
          accessToken,
          now,
        }
        result = await executeAction(step, actionContext, this.env)
      }
    } catch (error) {
      // ⚠️ 不吞异常：把原文写进 lastError，便于面板看到真实原因（AGENTS.md §7.2）。
      result = { ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
    }

    // 新运行没有旧的 cancelRequested 标记，不能把上一轮结果并入新队列。
    if (generation !== this.generation) return
    // 该步完成：出队并记录
    state.queue.shift()

    // 若本步是 `listTasks` 且拉取成功，立即按上游真实下发列表剪枝后续队列：
    // 老号未下发/已领完的一次性成长任务与已下线活动 0 请求跳过，核心日常动作（签到/旅行/盲盒/连登/抽奖）不受影响。
    let stepDetail = result.detail
    if (step.action === 'listTasks' && result.ok && result.tasksSnapshot !== undefined && state.queue.length > 0) {
      const pruned = pruneQueueByTaskSnapshot(state.queue, result.tasksSnapshot)
      state.queue = pruned.queue
      if (pruned.skippedSteps > 0) {
        stepDetail += `｜已跳过 ${pruned.skippedSteps} 步未下发/已领任务`
      }
    }

    const entry = { code: step.code, action: step.action, ok: result.ok, detail: stepDetail }
    state.done.push(entry)
    state.updatedAt = Date.now()
    if (!result.ok) state.lastError = result.detail
    state.finished = state.queue.length === 0
    // 间隔从业务结束时算起，重试落库时不能重新延后。
    if (!state.finished) state.nextRunAt = state.updatedAt + Math.max(0, step.delayMs)

    // 从这里开始，重读或写入进度失败都只重试提交，不能再次执行已完成的业务。
    this.pendingCommit = { generation, snapshot, head, state, entry, realm: context.realm }
    await this.commitStep(this.pendingCommit)
  }

  /** 仅在写队列内提交。刷新进度时间，保留动作结束时算好的最早执行时刻。 */
  private saveStep(pending: PendingCommit, current: RunState | undefined, now: number): RunState {
    const updatedAt = Math.max(now, pending.state.updatedAt)
    const state = current?.cancelRequested
      ? { ...current, updatedAt, done: [...current.done, pending.entry] }
      : { ...pending.state, updatedAt }
    this.save(state)
    return state
  }

  private async commitStep(pending: PendingCommit): Promise<void> {
    try {
      const fresh = await this.loadFresh(pending.state.uid)
      const completed = await this.mutate(async () => {
        // 取消可能已经合并本步结果，新运行也可能已接管队列。
        if (this.pendingForCurrentStep() !== pending) return false
        const current = this.run === pending.snapshot ? fresh : this.run
        const state = this.saveStep(pending, current, Date.now())
        if (state.nextRunAt !== undefined) await this.ctx.storage.setAlarm(state.nextRunAt)
        return state.finished && !state.cancelRequested
      })
      if (completed) await this.logCompletion(pending)
    } catch (error) {
      // 取消已经撤销普通重试。仅当本代次仍有未合并结果时，单独安排补录唤醒。
      await this.mutate(async () => {
        if (!this.run?.cancelRequested || this.pendingForCurrentStep() !== pending) return
        const retryAt = Date.now() + 30_000
        try {
          await this.ctx.storage.setAlarm(retryAt)
        } catch {
          // 本地存储只读时没有可恢复的旧行，保留一次内存唤醒。Workers 由原生 alarm 重试。
          this.retryAlarmInMemory(retryAt)
        }
      })
      throw error
    }
  }

  private retryAlarmInMemory(at: number): void {
    const ctx = this.ctx as DurableObjectState & { __retryAlarmInMemory?: (at: number) => void }
    ctx.__retryAlarmInMemory?.(at)
  }

  private async logCompletion({ state, realm }: PendingCommit): Promise<void> {
    // 仅在末步成功落库后写一次日志。日志失败不影响已提交的进度。
    try {
      const pool = this.env.ACCOUNT_POOL.get(this.env.ACCOUNT_POOL.idFromName(realm))
      const okCount = state.done.filter((d) => d.ok).length
      const planName = state.plan ?? 'daily'
      await pool.appendLog({
        id: Math.random().toString(36).slice(2, 10),
        time: state.updatedAt,
        type: 'task',
        model: `TaskRunner/${planName}`,
        provider: 'task',
        uid: state.uid,
        status: state.lastError ? 500 : 200,
        durationMs: state.updatedAt - state.startedAt,
        tokens: { input: 0, output: 0, total: 0 },
        stream: false,
        error: state.lastError
          ? `计划执行完成（${okCount}/${state.done.length} 成功）：${state.lastError.slice(0, 120)}`
          : `任务计划「${planName}」执行完毕，全部 ${state.done.length} 步执行成功`,
      })
    } catch (error) {
      console.warn('[taskrunner] 任务进度已提交，写入完成日志失败', error instanceof Error ? error.name : '')
    }
  }

  /** 读当前运行状态（从 storage，权威）。 */
  private async loadCurrent(): Promise<RunState | undefined> {
    if (this.run !== undefined) return this.run
    const uid = await this.ctx.storage.get<string>('currentUid')
    if (uid === undefined) return undefined
    const stored = await this.load(uid)
    // 冷加载期间可能已完成取消或重开。不能让迟到的读取覆盖已提交的状态。
    if (this.run !== undefined) return undefined
    this.run = stored
    return stored
  }

  /**
   * 从 **storage 强制重读**（不使用 `this.run` 缓存）。
   *
   * ⚠️ 只用于「检查期间是否有人改过状态」这类并发判定 ——
   * 常规读路径仍走 `loadCurrent()` 的缓存，否则每步都多一次 SQLite 往返。
   */
  private async loadFresh(uid: string): Promise<RunState | undefined> {
    return await this.load(uid)
  }

  private async load(uid: string): Promise<RunState | undefined> {
    const raw = readProgress(this.ctx.storage.sql, uid)
    return raw === undefined ? undefined : (JSON.parse(raw) as RunState)
  }

  private save(state: RunState): void {
    writeProgress(this.ctx.storage.sql, state.uid, JSON.stringify(state), state.updatedAt)
    this.run = state
    // 仅在写入成功后清除。取消与新启动同样会替换旧快照。
    this.pendingCommit = undefined
  }
}

// 保持既有 import 路径可用（类型定义已移到 steps.ts，见那里的说明）。
export { GAP } from './steps.js'
export type { RunContext, RunState, TaskStep } from './steps.js'
