/**
 * 签到与余额（billing 域）。
 *
 * ## 两个实测要点
 *
 * 1. **必须用 `checkin-activity-status` 查签到状态**，不能用 `checkin-status`。
 *    后者返回占位数据（`active:false`、`checkin_dates:null`），会被误判成
 *    「活动未开启」而放弃签到（Go 侧 `credits.ts:11-13` 记录）。
 * 2. **幂等判据是服务端业务码** `10001`/`1001`（`credits.ts:57-59`），
 *    **不是 HTTP 状态码** —— 重复签到同样返回 200，但 code 非 0。
 *
 * ## 与 DSH 插件的差异（已实测）
 *
 * `deepseek-harness-codearts` 的 `credits.ts:15-17` 记录：**不需要 `X-Device-Token`**（图灵盾）。
 * 三种头组合实测都 200。本项目沿用其请求头形状，不注入 device token。
 */

import { resolveUpstream, type Env } from '../env.js'
import { callUpstream, classify, UpstreamError } from './client.js'
import { billingHeaders, type UpstreamRealm } from './headers.js'

/** 签到结果。 */
export interface CheckinResult {
  /** 是否本次真的签到成功（false 表示之前已签）。 */
  claimed: boolean
  /** 幂等命中（今天已签过）。 */
  alreadyDone: boolean
  /** 服务端返回的本次到账积分（可能为 0）。 */
  credit: number
}

/** 余额包（billing 域的 `get-user-resource` 是**双层嵌套**响应）。 */
export interface BalancePackage {
  /** 本周期剩余额度（上游 `CycleCapacityRemain`）。 */
  cycleRemain: number
  /** 终身剩余额度（上游 `CapacityRemain`）。 */
  totalRemain: number
  /** 到期时刻（epoch ms；0 = 无/永久）。 */
  expiresAt: number
  /** 该包是否已失效。 */
  expired: boolean
}

/**
 * 解析 `get-user-resource` 的双层嵌套响应。
 *
 * 结构：`data.Response.Data.Accounts[]`
 *
 * ⚠️ 余额取 **`CycleCapacityRemain`**（本周期口径）而不是 `CapacityRemain`（终身口径）。
 * 实测同一响应里两者差异巨大（`TotalDosage=655` 而 IDE 显示 `155.67`），
 * 取错会让人以为余额比实际多。
 */
/**
 * 解析余额响应。
 *
 * 🔴 **必须区分「没有包」与「看不懂」**（2026-10-22 事故复盘）。
 *
 * 原来这两件事都返回 `[]`，而调用方把 `[]` 当成「余额 0」写进账号状态。
 * 于是一次解析失败（当时是响应被 4 KiB 截断）就把真实积分 1976 **覆盖成 0**，
 * 面板上「积分全变 0」，日志却写「余额刷新完成：成功 8 / 失败 0」。
 *
 * ⇒ 返回 `null` 表示**形状不认识**（调用方必须当成错误、保留上次数值）；
 *   返回 `[]` 才表示「确实一个包都没有」。
 */
export function parseBalance(data: unknown, now: number): BalancePackage[] | null {
  if (data === null || typeof data !== 'object') return null
  const outer = data as Record<string, unknown>
  // 双层信封：data.Response.Data.Accounts
  const response = outer.Response
  if (response === null || typeof response !== 'object') return null
  const inner = (response as Record<string, unknown>).Data
  if (inner === null || typeof inner !== 'object') return null
  const accounts = (inner as Record<string, unknown>).Accounts
  // ⚠️ 不是数组 ⇒ 形状不认识（不是「空」）。空数组才是真的没有包。
  if (!Array.isArray(accounts)) return null

  const out: BalancePackage[] = []
  for (const raw of accounts) {
    if (raw === null || typeof raw !== 'object') continue
    const a = raw as Record<string, unknown>

    const cycleRemain = typeof a.CycleCapacityRemain === 'number' ? a.CycleCapacityRemain : 0
    const totalRemain = typeof a.CapacityRemain === 'number' ? a.CapacityRemain : 0

    // 到期时刻：优先 DeductionEndTime，回落 ExpiredTime
    const expiryRaw = a.DeductionEndTime ?? a.ExpiredTime
    const expiresAt = parseTimeToMs(expiryRaw)

    // 失效判定：Status === 3 或 已过期
    const status = typeof a.Status === 'number' ? a.Status : 0
    const expired = status === 3 || (expiresAt > 0 && expiresAt <= now)

    out.push({ cycleRemain, totalRemain, expiresAt, expired })
  }
  return out
}

/** 不含时区后缀的本地日期时间格式（上游计费域固定输出北京时间 UTC+8）。 */
const NAIVE_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/

/**
 * 把上游的时间字段（可能是 ISO 字符串、无时区北京时间串、秒、毫秒）统一成 epoch ms。
 *
 * ## 为什么必须为无时区字符串补 `+08:00`
 * 上游计费接口的 `DeductionEndTime` / `ExpiredTime` 常为不含 `Z` 或 `±HH:MM` 后缀的
 * `YYYY-MM-DD HH:MM:SS`（北京时间 UTC+8）。在 UTC 容器或 Cloudflare Workers 环境中，
 * 直接 `Date.parse` 会按 UTC 解释，导致到期时间整体偏移 8 小时；补齐 `+08:00` 后，
 * 无论运行在哪个时区都稳定得到准确的北京时刻。已带 `Z` 或 `±HH:MM` 后缀的时间按原时区解析。
 */
export function parseTimeToMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // 秒级时间戳（< 1e12）→ 毫秒
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return 0
    const normalized = NAIVE_DATETIME_RE.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}+08:00`
      : trimmed
    const parsed = Date.parse(normalized)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

/** 查签到状态（**权威状态端点**）。 */
export async function checkinStatus(
  ctx: { uid: string; accessToken: string; realm?: UpstreamRealm },
  env: Env,
): Promise<boolean> {
  const bases = resolveUpstream(env)
  const res = await callUpstream<{ today_checked_in?: unknown }>({
    method: 'POST',
    // ⚠️ 必须是 checkin-activity-status，不是 checkin-status
    url: `${bases.billing}/v2/billing/meter/checkin-activity-status`,
    headers: billingHeaders({
      uid: ctx.uid,
      accessToken: ctx.accessToken,
      realm: ctx.realm,
      path: '/v2/billing/meter/checkin-activity-status',
    }),
    body: '{}',
  })
  if (!res.ok) return false
  return res.envelope?.data?.today_checked_in === true
}

/** 签到活动状态（含今日/每日积分与连签天数，供面板与巡检展示）。 */
export interface CheckinActivity {
  checkedIn: boolean
  dailyCredit: number
  todayCredit: number
  streakDays: number
}

export async function checkinActivity(
  ctx: { uid: string; accessToken: string; realm?: UpstreamRealm },
  env: Env,
): Promise<CheckinActivity> {
  const bases = resolveUpstream(env)
  const res = await callUpstream<Record<string, unknown>>({
    method: 'POST',
    url: `${bases.billing}/v2/billing/meter/checkin-activity-status`,
    headers: billingHeaders({
      uid: ctx.uid,
      accessToken: ctx.accessToken,
      realm: ctx.realm,
      path: '/v2/billing/meter/checkin-activity-status',
    }),
    body: '{}',
  })
  const data = res.envelope?.data
  const num = (...keys: string[]): number => {
    for (const key of keys) {
      const value = data?.[key]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return 0
  }
  return {
    checkedIn: data?.today_checked_in === true,
    dailyCredit: num('daily_credit', 'dailyCredit'),
    todayCredit: num('today_credit', 'todayCredit', 'credit'),
    streakDays: num('streak_days', 'streakDays'),
  }
}

/** 签到风控安全拦截匹配规则（如 WorkBuddy AI 2026-12-22 实测 `This check-in was blocked for security reasons.`，plugins#2845）。 */
export const CHECKIN_SECURITY_BLOCKED_RE =
  /blocked\s+for\s+security(?:\s+reasons)?|security\s+reasons|安全原因.{0,8}拦截|签到.{0,8}风控拦截/i

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000
const ONE_DAY_MS = 24 * 60 * 60 * 1000

/**
 * 计算下一个北京时间次日 `00:00:00.000`（UTC+8）对应的 epoch ms。
 *
 * 边界行为与 Magpie `checkinRefused` 一致：
 * - `2026-12-22T14:31:00+08:00` → `2026-12-22T16:00:00.000Z`（12-23 00:00+08）
 * - `2026-12-22T23:59:59+08:00` → `2026-12-22T16:00:00.000Z`
 * - `2026-12-23T00:00:00+08:00` → `2026-12-23T16:00:00.000Z`（12-24 00:00+08）
 */
export function nextBeijingMidnightMs(now = Date.now()): number {
  return (Math.floor((now + BEIJING_OFFSET_MS) / ONE_DAY_MS) + 1) * ONE_DAY_MS - BEIJING_OFFSET_MS
}

/**
 * 判断签到报错是否命中上游风控安全拦截（`blocked for security reasons` 等）。
 *
 * 命中后当日自动签到应熔断锁定至北京时间次日 00:00，避免每小时 cron 持续撞枪口；
 * 手动触发仍允许显式重试。
 */
export function isCheckinSecurityBlockedError(errorOrText: unknown): boolean {
  if (typeof errorOrText === 'string') {
    return CHECKIN_SECURITY_BLOCKED_RE.test(errorOrText)
  }
  if (errorOrText instanceof UpstreamError) {
    return CHECKIN_SECURITY_BLOCKED_RE.test(`${errorOrText.message}\n${errorOrText.detail}`)
  }
  if (errorOrText instanceof Error) {
    const detail = (errorOrText as { detail?: unknown }).detail
    const text = typeof detail === 'string' ? `${errorOrText.message}\n${detail}` : errorOrText.message
    return CHECKIN_SECURITY_BLOCKED_RE.test(text)
  }
  if (errorOrText !== null && typeof errorOrText === 'object') {
    const o = errorOrText as Record<string, unknown>
    const parts = [o.text, o.message, o.msg, o.detail].filter((v): v is string => typeof v === 'string')
    return parts.some((p) => CHECKIN_SECURITY_BLOCKED_RE.test(p))
  }
  return false
}

/** 国内版签到允许单次重试的瞬时错误匹配规则（排除 11140 账号封禁与安全风控拦截）。 */
export const TRANSIENT_CHECKIN_ERROR_RE =
  /请求处理中|稍后重试|Temporary failure|HTTP 429|\b429\b|timeout|超时/i

/** 每日签到可选控制参数（`retryDelayMs` 与 `sleep` 主要用于单测注入 0ms 快速验证）。 */
export interface DailyCheckinOptions {
  /** 瞬时错误触发单次重试前的退避毫秒数（不传时随机 `5000 + floor(random * 5000)` ms）。 */
  retryDelayMs?: number
  /** 自定义等待函数（默认 `setTimeout`）。 */
  sleep?: (ms: number) => Promise<void>
}

/**
 * 判断签到错误是否为可安全单次重试的瞬时故障。
 *
 * ⚠️ 严格排除 `11140`（账号风控限制）与 `blocked for security`（安全风控拒签，即使包在 503/10000 里）：
 * 风控拒签时重试只会加深异常特征，必须立刻停手并锁定至次日北京时间 00:00。
 */
export function isTransientCheckinError(input: {
  httpStatus?: number
  code?: number
  kind?: string
  text?: string
}): boolean {
  if (input.code === 11140 || input.kind === 'request_illegal') return false
  if (typeof input.text === 'string' && CHECKIN_SECURITY_BLOCKED_RE.test(input.text)) return false
  if (input.httpStatus === 429) return true
  return typeof input.text === 'string' && TRANSIENT_CHECKIN_ERROR_RE.test(input.text)
}

/**
 * 执行每日签到。
 *
 * - 幂等：已签到时上游返回业务码 `10001`/`1001`/`14001` 或「已签到」文案，映射为
 *   `{claimed:false, alreadyDone:true}` —— **不算失败**；
 * - 瞬时重试：国内版签到在整点高峰常遇「请求处理中/稍后重试/429/超时」等短暂抖动，
 *   对非 `11140` 封禁的瞬时错误随机退避 5–10 秒后自动单次重试，避免当天误漏签。
 */
export async function dailyCheckin(
  ctx: { uid: string; accessToken: string; realm?: UpstreamRealm },
  env: Env,
  options?: DailyCheckinOptions,
): Promise<CheckinResult> {
  const bases = resolveUpstream(env)
  const waitBeforeRetry = async (): Promise<void> => {
    const delayMs =
      options?.retryDelayMs !== undefined
        ? Math.max(0, options.retryDelayMs)
        : 5000 + Math.floor(Math.random() * 5000)
    if (options?.sleep !== undefined) {
      await options.sleep(delayMs)
    } else if (delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
    }
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res
    try {
      res = await callUpstream<{ credit?: unknown }>({
        method: 'POST',
        url: `${bases.billing}/v2/billing/meter/daily-checkin`,
        headers: billingHeaders({
          uid: ctx.uid,
          accessToken: ctx.accessToken,
          realm: ctx.realm,
          path: '/v2/billing/meter/daily-checkin',
        }),
        body: '{}',
      })
    } catch (error) {
      const errCode = error instanceof UpstreamError ? error.code : undefined
      const errKind = error instanceof UpstreamError ? error.kind : undefined
      const errStatus = error instanceof UpstreamError ? error.httpStatus : undefined
      const errText =
        error instanceof UpstreamError
          ? `${error.message}\n${error.detail}`
          : error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error)
      if (
        attempt === 0 &&
        isTransientCheckinError({
          httpStatus: errStatus,
          code: errCode,
          kind: errKind,
          text: errText,
        })
      ) {
        await waitBeforeRetry()
        continue
      }
      throw error
    }

    const code = res.envelope?.code

    // 幂等命中：已签到。
    //
    // ⚠️ 判据比初版**多两路**，两条都来自协议权威（Go 侧），不是我方猜测：
    // 1. **`14001` 也是「今日已签到」** —— Go 侧 `IsAlreadyCheckin` 把
    //    `code=14001` + msg「今日已签到」当作幂等成功
    //    （`internal/upstream/client.go:199-201`，用例
    //    `internal/upstream/checkin_retry_test.go:67`）。初版只认 10001/1001，
    //    于是上游若改用 14001，我们会对「其实已签」判**失败** ——
    //    报错文案还会误导用户以为签到坏了。
    // 2. **文案兜底**（`已签到` / `already checked in`）：Go 的
    //    `alreadyCheckinMarkers`（`client.go:201,2071-2075`）就是按文案匹配的，
    //    因为**码值由服务端下发**（`110` 那种「本地产物里没有硬编码」的情况已出现过），
    //    上游改码是已知风险，只认码会在改码当天集体失灵。
    //
    //    ⚠️ 但英文侧**刻意收窄**成 `already checked/signed in`，不照抄 Go 的裸
    //    `already`：裸词会命中 `activity already ended` 这类文案，而误报
    //    「今天已签」的方向是**有害**的 —— 用户以为签过了、当天积分就真的错过
    //    （与本项目 qoder 那条「把『服务端没下发数据』误报成『今天已领』」同因，
    //    见 `upstream/checkin.ts` 头部第 2 条的同类教训）。
    //    误报「未签」最多让用户多点一次（上游幂等，回业务码，无害）。
    const msg = res.envelope?.msg ?? ''
    const alreadyByCode = code === 10001 || code === 1001 || code === 14001
    const alreadyByMsg = /已签到|already\s+(?:checked|signed)\s*in/i.test(msg)
    if (alreadyByCode || alreadyByMsg) {
      return { claimed: false, alreadyDone: true, credit: 0 }
    }

    if (!res.ok) {
      const c = classify(res.httpStatus, res.raw)
      const effectiveCode = c.code ?? code
      const fullText = `${msg}\n${c.msg}\n${res.raw}`
      if (isCheckinSecurityBlockedError(fullText)) {
        throw new UpstreamError({
          kind: c.kind,
          httpStatus: res.httpStatus,
          code: effectiveCode,
          message: `签到触发风控安全拦截（当日锁至北京时间次日 00:00）：${msg || c.msg || res.raw.slice(0, 120)}`,
          detail: res.raw.slice(0, 400),
        })
      }
      if (
        attempt === 0 &&
        isTransientCheckinError({
          httpStatus: res.httpStatus,
          code: effectiveCode,
          kind: c.kind,
          text: fullText,
        })
      ) {
        await waitBeforeRetry()
        continue
      }
      throw new UpstreamError({
        kind: c.kind,
        httpStatus: res.httpStatus,
        code: effectiveCode,
        message: `签到失败（${c.kind}）：${c.msg || res.raw.slice(0, 120)}`,
        detail: res.raw.slice(0, 400),
      })
    }

    const credit = typeof res.envelope?.data?.credit === 'number' ? res.envelope.data.credit : 0
    return { claimed: true, alreadyDone: false, credit }
  }

  // 理论上循环两次必返回或抛错，此处仅满足类型收窄
  throw new UpstreamError({
    kind: 'unknown',
    httpStatus: 0,
    message: '签到失败：重试流程异常结束',
    detail: '',
  })
}

/** 查余额（只读）。返回所有包 + 汇总。 */
export async function fetchBalance(
  ctx: { uid: string; accessToken: string; realm?: UpstreamRealm },
  env: Env,
  now: number,
): Promise<{ packages: BalancePackage[]; total: number; expiring: number; earliestExpiry: number }> {
  const bases = resolveUpstream(env)
  const effectiveRealm: UpstreamRealm | undefined =
    ctx.realm ?? (bases.billing.includes('workbuddy.ai') ? 'global' : undefined)
  const res = await callUpstream({
    method: 'POST',
    url: `${bases.billing}/v2/billing/meter/get-user-resource`,
    headers: billingHeaders({
      uid: ctx.uid,
      accessToken: ctx.accessToken,
      path: '/v2/billing/meter/get-user-resource',
      ...(effectiveRealm !== undefined ? { realm: effectiveRealm } : {}),
    }),
    body: '{}',
  })

  if (!res.ok) {
    const c = classify(res.httpStatus, res.raw)
    throw new UpstreamError({
      kind: c.kind,
      httpStatus: res.httpStatus,
      code: c.code,
      message: `余额查询失败（${c.kind}）：${c.msg || res.raw.slice(0, 120)}`,
      detail: res.raw.slice(0, 400),
    })
  }

  const packages = parseBalance(res.envelope?.data, now)
  // ⚠️ 形状不认识 ⇒ 抛错，绝不返回 0（否则会把真实余额覆盖成 0）
  if (packages === null) {
    throw new UpstreamError({
      kind: 'unknown',
      httpStatus: res.httpStatus,
      message: '余额响应形状不认识（缺 Response.Data.Accounts），保留上次数值',
      detail: res.raw.slice(0, 300),
    })
  }
  const live = packages.filter((p) => !p.expired)
  const total = live.reduce((sum, p) => sum + p.cycleRemain, 0)

  // 快过期窗口：7 天（Go 侧 pool.expiring_soon 默认 168h）
  const EXPIRING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
  const expiringPackages = live.filter(
    (p) => p.cycleRemain > 0 && p.expiresAt > now && p.expiresAt - now <= EXPIRING_WINDOW_MS,
  )
  const expiring = expiringPackages.reduce((sum, p) => sum + p.cycleRemain, 0)
  const earliestExpiry =
    expiring > 0 ? Math.min(...expiringPackages.map((p) => p.expiresAt)) : 0

  return { packages: live, total, expiring, earliestExpiry }
}
