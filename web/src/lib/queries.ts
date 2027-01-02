import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ApiError, api, auth } from './api'
import { effectiveAvailableCredits, effectiveExpiringCredits } from './status'
import { fmtInt } from './utils'
import type {
  Account,
  AccountPin,
  ApiKey,
  ApiKeyLimits,
  CreditCrossRow,
  CreditPeriodAccountDelta,
  CreditPeriodTrendPoint,
  CreditsPeriodAccountRow,
  CreditsPeriodModelRow,
  CreditsPeriodMode,
  CreditsPeriodSummary,
  CreditsWindowKind,
  ExpiryScheduleResponse,
  LogEntry,
  PinMode,
  PoolCounts,
  Provider,
  Realm,
  Usage,
  UsageRow,
} from './types'

// 账号按凭据 realm 分片：WorkBuddy 国际版在 global，其余在 cn —— 两边都要查再合并
const REALMS: Realm[] = ['cn', 'global']

/** 按面板保存的顺序排列；没排过的家按注册表原顺序跟在后面（只影响展示，不影响默认供应商）。 */
export function sortByOrder<T extends { id: string }>(list: T[], order: string[] = []): T[] {
  const rank = new Map(order.map((id, i) => [id, i]))
  return list
    .map((p, i) => ({ p, k: rank.get(p.id) ?? order.length + i }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.p)
}

export function useProviders() {
  return useQuery({
    queryKey: ['providers'],
    queryFn: async ({ signal }) => {
      const r = await api<{
        default: string
        providers: Provider[]
        order?: string[]
        disabled?: string[]
      }>('/admin/providers', { signal })
      return { ...r, providers: sortByOrder(r.providers, r.order) }
    },
    staleTime: 5 * 60_000,
  })
}

export function useAccounts() {
  return useQuery({
    queryKey: ['accounts'],
    queryFn: async ({ signal }) => {
      const parts = await Promise.all(
        REALMS.map(async (realm) => {
          const r = await api<{ accounts: Omit<Account, 'realm'>[] }>(`/admin/accounts?realm=${realm}`, { signal })
          return r.accounts.map((a) => ({ ...a, realm }))
        }),
      )
      return parts.flat()
    },
  })
}

export function usePool() {
  return useQuery({
    queryKey: ['pool'],
    queryFn: async ({ signal }) => {
      const parts = await Promise.all(
        REALMS.map((realm) => api<{ counts: PoolCounts }>(`/admin/pool?realm=${realm}`, { signal })),
      )
      const sum: PoolCounts = {
        total: 0,
        healthy: 0,
        disabled: 0,
        cooling: 0,
        modelExempt: 0,
      }
      for (const r of parts) {
        for (const k of Object.keys(sum) as (keyof PoolCounts)[]) sum[k] += r.counts[k] ?? 0
      }
      return sum
    },
  })
}

function mergeRows<K extends string>(key: K, lists: (UsageRow & Record<K, string>)[][]) {
  const map = new Map<string, UsageRow & Record<K, string>>()
  for (const list of lists)
    for (const r of list) {
      const hit = map.get(r[key])
      if (!hit) map.set(r[key], { ...r })
      else {
        hit.count += r.count
        hit.failed += r.failed
        hit.input += r.input
        if (r.cached !== undefined) hit.cached = (hit.cached ?? 0) + r.cached
        hit.output += r.output
      }
    }
  return [...map.values()]
}

function roundCredit(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

/** 归一化小时桶键为 0-23 整数；无法识别时返回 -1。 */
function parseHourBucket(bucket: string): number {
  const m = /(?:^|\s|T)(\d{1,2})(?::\d{2})?$/.exec(bucket.trim())
  if (!m) return -1
  const h = Number(m[1])
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : -1
}

/** 枚举 UTC+8 自然日区间内的全部日期 YYYY-MM-DD（含首尾）。 */
function listCstDays(startDay: string, endDay: string): string[] {
  const s = Date.parse(`${startDay}T00:00:00+08:00`)
  const e = Date.parse(`${endDay}T00:00:00+08:00`)
  if (!Number.isFinite(s) || !Number.isFinite(e) || s > e) return []
  const count = Math.floor((e - s) / 86_400_000) + 1
  if (count > 400) return []
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    out.push(new Date(s + i * 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10))
  }
  return out
}

export function currentCstDate(offsetDays = 0): string {
  return new Date(Date.now() + 8 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10)
}

export function currentCstMonth(): string {
  return currentCstDate().slice(0, 7)
}

export function shiftCstDate(day: string, offsetDays: number): string {
  const base = Date.parse(`${day}T00:00:00+08:00`)
  if (!Number.isFinite(base)) return currentCstDate(offsetDays)
  return new Date(base + offsetDays * 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10)
}

export function shiftCstMonth(month: string, offsetMonths: number): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month)
  if (!m) return currentCstMonth()
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + offsetMonths
  const y = Math.floor(total / 12)
  const mo = ((total % 12) + 12) % 12 + 1
  return `${y}-${String(mo).padStart(2, '0')}`
}

/** 按天过期积分日历（默认 30 天，支持 7 天 / 30 天 / 全部限时包）。 */
export function useExpirySchedule(days: '7' | '30' | 'all' = '30') {
  return useQuery({
    queryKey: ['credits-expiry-schedule', days],
    queryFn: ({ signal }) => api<ExpiryScheduleResponse>(`/admin/credits/expiry-schedule?days=${days}`, { signal }),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  })
}

export function useCreditsSummary(params: {
  period: CreditsPeriodMode
  window: CreditsWindowKind
  anchor: string
}) {
  const { period, window: winKind, anchor } = params
  const today = currentCstDate()
  const thisMonth = today.slice(0, 7)
  const isCurrent =
    period === 'all' ||
    (period === 'day' && anchor === today) ||
    (period === 'week' && (winKind === 'rolling' ? anchor >= today : anchor >= shiftCstDate(today, -6))) ||
    (period === 'month' && (winKind === 'rolling' ? anchor >= today : anchor === thisMonth))

  return useQuery({
    queryKey: ['credits-summary', period, winKind, anchor],
    enabled:
      period === 'all' ||
      (period === 'month' && winKind === 'calendar'
        ? /^\d{4}-\d{2}$/.test(anchor)
        : /^\d{4}-\d{2}-\d{2}$/.test(anchor)),
    placeholderData: keepPreviousData,
    refetchInterval: isCurrent ? 60_000 : false,
    queryFn: async ({ signal }): Promise<CreditsPeriodSummary> => {
      const qs = new URLSearchParams({ period, window: winKind })
      if (anchor) qs.set('anchor', anchor)
      const parts = await Promise.all(
        REALMS.map((realm) =>
          api<CreditsPeriodSummary>(`/admin/credits/summary?realm=${realm}&${qs.toString()}`, { signal }),
        ),
      )

      // 合并二维交叉明细（model + '\0' + uid）
      const rowMap = new Map<string, CreditCrossRow>()
      for (const p of parts) {
        for (const r of p.rows ?? []) {
          const k = `${r.model}\0${r.uid}`
          const hit = rowMap.get(k)
          if (hit) {
            hit.credits = roundCredit(hit.credits + (r.credits || 0))
            hit.creditRequests += r.creditRequests || 0
            hit.requests += r.requests || 0
            hit.inputTokens += r.inputTokens || 0
            hit.cachedTokens = (hit.cachedTokens ?? 0) + (r.cachedTokens ?? 0)
            hit.outputTokens += r.outputTokens || 0
            if (!hit.provider && r.provider) hit.provider = r.provider
          } else {
            rowMap.set(k, {
              model: r.model,
              uid: r.uid,
              provider: r.provider || '',
              credits: roundCredit(r.credits || 0),
              creditRequests: r.creditRequests || 0,
              requests: r.requests || 0,
              inputTokens: r.inputTokens || 0,
              cachedTokens: r.cachedTokens,
              outputTokens: r.outputTokens || 0,
            })
          }
        }
      }

      // 合并按模型汇总
      const modelMap = new Map<string, CreditsPeriodModelRow>()
      for (const p of parts) {
        for (const r of p.byModel ?? []) {
          const hit = modelMap.get(r.model)
          if (hit) {
            hit.credits = roundCredit(hit.credits + (r.credits || 0))
            hit.creditRequests += r.creditRequests || 0
            hit.requests += r.requests || 0
            hit.inputTokens += r.inputTokens || 0
            hit.cachedTokens = (hit.cachedTokens ?? 0) + (r.cachedTokens ?? 0)
            hit.outputTokens += r.outputTokens || 0
          } else {
            modelMap.set(r.model, {
              model: r.model,
              credits: roundCredit(r.credits || 0),
              creditRequests: r.creditRequests || 0,
              requests: r.requests || 0,
              inputTokens: r.inputTokens || 0,
              cachedTokens: r.cachedTokens,
              outputTokens: r.outputTokens || 0,
            })
          }
        }
      }

      // 合并按账号汇总
      const accMap = new Map<string, CreditsPeriodAccountRow>()
      for (const p of parts) {
        for (const r of p.byAccount ?? []) {
          const hit = accMap.get(r.uid)
          if (hit) {
            hit.credits = roundCredit(hit.credits + (r.credits || 0))
            hit.creditRequests += r.creditRequests || 0
            hit.requests += r.requests || 0
            hit.inputTokens += r.inputTokens || 0
            hit.cachedTokens = (hit.cachedTokens ?? 0) + (r.cachedTokens ?? 0)
            hit.outputTokens += r.outputTokens || 0
            if (!hit.provider && r.provider) hit.provider = r.provider
          } else {
            accMap.set(r.uid, {
              uid: r.uid,
              provider: r.provider || '',
              credits: roundCredit(r.credits || 0),
              creditRequests: r.creditRequests || 0,
              requests: r.requests || 0,
              inputTokens: r.inputTokens || 0,
              cachedTokens: r.cachedTokens,
              outputTokens: r.outputTokens || 0,
            })
          }
        }
      }

      // 合并账号余额差分快照（总计仅累加 unit === 'credit' 标准积分渠道）
      const deltaMap = new Map<string, CreditPeriodAccountDelta>()
      for (const p of parts) {
        for (const d of p.deltas?.accounts ?? []) {
          const hit = deltaMap.get(d.uid)
          if (hit) {
            hit.startCredits = roundCredit(hit.startCredits + (d.startCredits || 0))
            hit.endCredits = roundCredit(hit.endCredits + (d.endCredits || 0))
            hit.burned = roundCredit(hit.burned + (d.burned || 0))
            hit.gained = roundCredit(hit.gained + (d.gained || 0))
            hit.expired = roundCredit(hit.expired + (d.expired || 0))
            hit.netDelta = roundCredit(hit.netDelta + (d.netDelta || 0))
            hit.samples += d.samples || 0
            if (!hit.provider && d.provider) hit.provider = d.provider
            if (hit.unit !== 'credit' && d.unit === 'credit') hit.unit = 'credit'
          } else {
            deltaMap.set(d.uid, {
              uid: d.uid,
              provider: d.provider || '',
              unit: d.unit || 'credit',
              startCredits: roundCredit(d.startCredits || 0),
              endCredits: roundCredit(d.endCredits || 0),
              burned: roundCredit(d.burned || 0),
              gained: roundCredit(d.gained || 0),
              expired: roundCredit(d.expired || 0),
              netDelta: roundCredit(d.netDelta || 0),
              samples: d.samples || 0,
            })
          }
        }
      }
      const deltaAccounts = [...deltaMap.values()]
      let totalBurned = 0
      let totalGained = 0
      let totalExpired = 0
      let totalNetDelta = 0
      for (const d of deltaAccounts) {
        if (d.unit === 'credit') {
          totalBurned = roundCredit(totalBurned + d.burned)
          totalGained = roundCredit(totalGained + d.gained)
          totalExpired = roundCredit(totalExpired + d.expired)
          totalNetDelta = roundCredit(totalNetDelta + d.netDelta)
        }
      }

      const base = parts[0]
      // 仅当全部返回分片均为 'hour' 时才按小时合并；若任一分片已退化为 'day'，统一按日聚合防止小时桶混加或丢弃
      const trendGranularity: 'hour' | 'day' =
        parts.length > 0 && parts.every((p) => p.trendGranularity === 'hour') ? 'hour' : 'day'
      const sinceDays = parts.map((p) => p.sinceDay).filter((v): v is string => !!v)
      const earliestDays = parts.map((p) => p.earliestDay).filter((v): v is string => !!v)
      const untilDays = parts.map((p) => p.untilDay).filter((v): v is string => !!v)
      const sinceDay = sinceDays.length > 0 ? sinceDays.sort()[0]! : null
      const earliestDay = earliestDays.length > 0 ? earliestDays.sort()[0]! : null
      const untilDay = untilDays.length > 0 ? untilDays.sort()[untilDays.length - 1]! : (anchor.length === 10 ? anchor : currentCstDate())

      // 合并趋势并补齐连续 24 小时或连续自然日零值桶，防止时间轴断层
      const trend: CreditPeriodTrendPoint[] = []
      if (trendGranularity === 'hour') {
        const hourMap = new Map<number, CreditPeriodTrendPoint>()
        for (const p of parts) {
          for (const t of p.trend ?? []) {
            const h = parseHourBucket(t.bucket || t.day || '')
            if (h < 0) continue
            const hit = hourMap.get(h)
            if (hit) {
              hit.credits = roundCredit(hit.credits + (t.credits || 0))
              hit.snapshotBurned = roundCredit(hit.snapshotBurned + (t.snapshotBurned || 0))
              hit.requests += t.requests || 0
              hit.inputTokens += t.inputTokens || 0
              hit.outputTokens += t.outputTokens || 0
            } else {
              const label = `${String(h).padStart(2, '0')}:00`
              hourMap.set(h, {
                bucket: label,
                day: t.day || untilDay,
                credits: roundCredit(t.credits || 0),
                snapshotBurned: roundCredit(t.snapshotBurned || 0),
                requests: t.requests || 0,
                inputTokens: t.inputTokens || 0,
                outputTokens: t.outputTokens || 0,
              })
            }
          }
        }
        for (let h = 0; h < 24; h++) {
          const label = `${String(h).padStart(2, '0')}:00`
          trend.push(
            hourMap.get(h) ?? {
              bucket: label,
              day: untilDay,
              credits: 0,
              snapshotBurned: 0,
              requests: 0,
              inputTokens: 0,
              outputTokens: 0,
            },
          )
        }
      } else {
        const dayMap = new Map<string, CreditPeriodTrendPoint>()
        for (const p of parts) {
          for (const t of p.trend ?? []) {
            const key = (t.day || t.bucket || '').slice(0, 10)
            if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue
            const hit = dayMap.get(key)
            if (hit) {
              hit.credits = roundCredit(hit.credits + (t.credits || 0))
              hit.snapshotBurned = roundCredit(hit.snapshotBurned + (t.snapshotBurned || 0))
              hit.requests += t.requests || 0
              hit.inputTokens += t.inputTokens || 0
              hit.outputTokens += t.outputTokens || 0
            } else {
              dayMap.set(key, {
                bucket: key,
                day: key,
                credits: roundCredit(t.credits || 0),
                snapshotBurned: roundCredit(t.snapshotBurned || 0),
                requests: t.requests || 0,
                inputTokens: t.inputTokens || 0,
                outputTokens: t.outputTokens || 0,
              })
            }
          }
        }
        const sortedKeys = [...dayMap.keys()].sort()
        const fillStart = sinceDay ?? earliestDay ?? sortedKeys[0]
        const fillDays = fillStart ? listCstDays(fillStart, untilDay) : []
        if (fillDays.length > 0) {
          for (const day of fillDays) {
            trend.push(
              dayMap.get(day) ?? {
                bucket: day,
                day,
                credits: 0,
                snapshotBurned: 0,
                requests: 0,
                inputTokens: 0,
                outputTokens: 0,
              },
            )
          }
        } else {
          for (const day of sortedKeys) trend.push(dayMap.get(day)!)
        }
      }

      const activeDayCount =
        trendGranularity === 'day'
          ? trend.filter(
              (t) =>
                t.credits > 0 ||
                t.snapshotBurned > 0 ||
                t.requests > 0 ||
                t.inputTokens > 0 ||
                t.outputTokens > 0,
            ).length
          : 0
      const activeDays =
        period === 'day'
          ? Math.max(0, ...parts.map((p) => p.activeDays ?? 0))
          : activeDayCount > 0
            ? activeDayCount
            : Math.max(0, ...parts.map((p) => p.activeDays ?? 0))

      const byModel = [...modelMap.values()].sort(
        (a, b) =>
          b.credits - a.credits ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
          b.requests - a.requests ||
          a.model.localeCompare(b.model),
      )
      const byAccount = [...accMap.values()].sort(
        (a, b) =>
          b.credits - a.credits ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
          b.requests - a.requests ||
          a.uid.localeCompare(b.uid),
      )
      const rows = [...rowMap.values()].sort(
        (a, b) =>
          b.credits - a.credits ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
          b.requests - a.requests,
      )

      const validSince = parts.map((p) => p.since || 0).filter((v) => v > 0)
      return {
        ok: true,
        realm: 'all',
        period,
        window: winKind,
        anchor: base?.anchor ?? anchor,
        sinceDay,
        untilDay,
        timezone: 'UTC+8',
        since: validSince.length ? Math.min(...validSince) : 0,
        until: Math.max(0, ...parts.map((p) => p.until || 0)),
        rows,
        byModel,
        byAccount,
        deltas: {
          accounts: deltaAccounts,
          totalBurned,
          totalGained,
          totalExpired,
          totalNetDelta,
        },
        trendGranularity,
        trend,
        activeDays,
        earliestDay,
      }
    },
  })
}

export function useUsage(days: number) {
  return useQuery({
    queryKey: ['usage', days],
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<Usage> => {
      const parts = await Promise.all(
        REALMS.map((realm) => api<Usage>(`/admin/usage?realm=${realm}&days=${days}`, { signal })),
      )
      const total = parts.reduce((s, p) => s + p.total, 0)
      const mergedByDay = mergeRows(
        'day',
        parts.map((p) => p.byDay ?? []),
      ).sort((a, b) => a.day.localeCompare(b.day))
      return {
        total,
        ok: parts.reduce((s, p) => s + p.ok, 0),
        failed: parts.reduce((s, p) => s + p.failed, 0),
        inputTokens: parts.reduce((s, p) => s + p.inputTokens, 0),
        outputTokens: parts.reduce((s, p) => s + p.outputTokens, 0),
        avgMs: total ? parts.reduce((s, p) => s + p.avgMs * p.total, 0) / total : 0,
        byHour: mergeRows(
          'hour',
          parts.map((p) => p.byHour ?? []),
        ).sort((a, b) => a.hour.localeCompare(b.hour)),
        byDay: mergedByDay,
        byModel: mergeRows(
          'model',
          parts.map((p) => p.byModel ?? []),
        ).sort((a, b) => b.count - a.count),
        byAccount: mergeRows(
          'uid',
          parts.map((p) => p.byAccount ?? []),
        ).sort((a, b) => b.count - a.count),
        // 跨分片活跃天数取合并后唯一日期数，避免单分片取最大值低估
        activeDays: mergedByDay.length,
        detailCount: parts.reduce((s, p) => s + (p.detailCount ?? 0), 0),
        detailCapped: parts.some((p) => p.detailCapped),
      }
    },
  })
}

export function useApiKeys() {
  return useQuery({
    queryKey: ['apikeys'],
    queryFn: ({ signal }) => api<{ keys: ApiKey[] }>('/admin/apikeys', { signal }).then((r) => r.keys),
  })
}

/** 日志按分片写（国际版在 global），并行读取双分片再按时间合并。支持可选定时轮询（Live Tail）。 */
export function useLogs(options?: { refetchInterval?: number | false }) {
  return useQuery({
    queryKey: ['logs'],
    queryFn: async ({ signal }) => {
      const parts = await Promise.all(
        REALMS.map((realm) => api<{ logs: LogEntry[] }>(`/admin/logs?realm=${realm}&limit=500`, { signal })),
      )
      const all = parts.flatMap((p) => p.logs ?? [])
      return all.sort((x, y) => y.time - x.time).slice(0, 1000)
    },
    refetchInterval: options?.refetchInterval ?? false,
  })
}

export const useClearLogs = () =>
  useAction(
    async () => {
      for (const realm of REALMS) await api('/admin/logs/clear', { json: { realm } })
    },
    ['logs'],
    '日志已清空',
  )

/** 写操作：成功后刷新相关查询并 toast，失败 toast 出上游原因。 */
function useAction<V, R = unknown>(fn: (v: V) => Promise<R>, invalidate: string[], ok?: string) {
  const qc = useQueryClient()
  return useMutation<R, Error, V>({
    mutationFn: fn,
    onSuccess: () => {
      for (const k of invalidate) qc.invalidateQueries({ queryKey: [k] })
      if (ok) toast.success(ok)
    },
    onError: (e) => toast.error('操作失败', { description: e.message }),
  })
}

export const useToggleAccount = () =>
  useAction(
    (a: Pick<Account, 'uid' | 'realm' | 'disabled'>) =>
      api('/admin/accounts/toggle', {
        json: { uid: a.uid, realm: a.realm, disabled: !a.disabled },
      }),
    ['accounts', 'pool'],
    '账号状态已更新',
  )

export function useBatchToggleAccounts() {
  const qc = useQueryClient()
  return useMutation<
    { okCount: number; failCount: number },
    Error,
    { accounts: Pick<Account, 'uid' | 'realm'>[]; disabled: boolean }
  >({
    mutationFn: async ({ accounts, disabled }) => {
      let okCount = 0
      let failCount = 0
      for (const a of accounts) {
        try {
          await api('/admin/accounts/toggle', {
            json: { uid: a.uid, realm: a.realm, disabled },
          })
          okCount++
        } catch {
          failCount++
        }
      }
      return { okCount, failCount }
    },
    onSuccess: ({ okCount, failCount }, { disabled }) => {
      qc.invalidateQueries({ queryKey: ['accounts'] })
      qc.invalidateQueries({ queryKey: ['pool'] })
      const actionText = disabled ? '停用' : '启用'
      if (failCount === 0) {
        toast.success(`已批量${actionText} ${fmtInt(okCount)} 个账号`)
      } else {
        toast.warning(`批量${actionText}完成：成功 ${fmtInt(okCount)} 个，失败 ${fmtInt(failCount)} 个`)
      }
    },
    onError: (e) => toast.error('批量操作失败', { description: e.message }),
  })
}

export function useBatchRefreshBalance() {
  const qc = useQueryClient()
  return useMutation<
    { okCount: number; failCount: number },
    Error,
    Pick<Account, 'uid' | 'realm' | 'nickname'>[]
  >({
    mutationFn: async (list) => {
      let okCount = 0
      let failCount = 0
      for (const a of list) {
        try {
          const r = await api<{ results: { uid: string; ok: boolean }[] }>('/admin/accounts/balance', {
            json: { realm: a.realm, uid: a.uid },
            timeoutMs: 60_000,
          })
          const hit = r.results.find((x) => x.uid === a.uid)
          if (hit?.ok) okCount++
          else failCount++
        } catch {
          failCount++
        }
      }
      return { okCount, failCount }
    },
    onSuccess: ({ okCount, failCount }, list) => {
      for (const k of ['accounts', 'pool', 'credits-summary', 'credits-daily', 'model-cost-estimates']) {
        qc.invalidateQueries({ queryKey: [k] })
      }
      if (failCount === 0) {
        toast.success(`已刷新 ${fmtInt(okCount)} 个账号的余额`)
      } else {
        toast.warning(`余额刷新完成：成功 ${fmtInt(okCount)} / ${fmtInt(list.length)} 个`)
      }
    },
    onError: (e) => toast.error('批量刷新余额失败', { description: e.message }),
  })
}

export const useRemoveAccount = () =>
  useAction(
    (a: Pick<Account, 'uid' | 'realm'>) =>
      api('/admin/accounts/remove', {
        json: { uid: a.uid, realm: a.realm, confirm: true },
      }),
    // 删除账号会连带清掉指向它的指定
    ['accounts', 'pool', 'pins'],
    '账号已删除',
  )

export const useImportAccount = () => useAction((payload: unknown) => api('/admin/import', { json: payload }), ['accounts', 'pool'], '账号已导入')

export const useCreateApiKey = () =>
  useAction((v: { name: string; limits: ApiKeyLimits }) => api<{ key: string }>('/admin/apikeys', { json: v }), ['apikeys'])

export const useToggleApiKey = () =>
  useAction((k: ApiKey) => api('/admin/apikeys/update', { json: { id: k.id, enabled: !k.enabled } }), ['apikeys'], '已更新')

export const useRemoveApiKey = () => useAction((k: ApiKey) => api('/admin/apikeys/remove', { json: { id: k.id } }), ['apikeys'], '密钥已删除')
// ── 指定账号 ──

export function usePins() {
  return useQuery({
    queryKey: ['pins'],
    queryFn: ({ signal }) => api<{ pins: AccountPin[] }>('/admin/pins', { signal }).then((r) => r.pins),
  })
}

/** 账号显示名称：有备注优先显示备注，否则回退原昵称，最后 UID。 */
export function formatAccountLabel(a: { note?: string; nickname?: string; uid: string }): string {
  const note = a.note?.trim()
  if (note) return note
  const nick = a.nickname?.trim()
  if (nick) return nick
  return a.uid
}

/** 保存或清空（note=''）账号持久化备注（按 realm+uid 独立保存，删号重登不丢）。 */
export function useSetAccountNote() {
  const qc = useQueryClient()
  return useMutation<
    { ok: boolean; realm: Realm; uid: string; note: string },
    Error,
    { uid: string; realm: Realm; note: string }
  >({
    mutationFn: ({ uid, realm, note }) =>
      api('/admin/accounts/note', { json: { uid, realm, note } }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['accounts'] })
      qc.invalidateQueries({ queryKey: ['pins'] })
      qc.invalidateQueries({ queryKey: ['credits-expiry-schedule'] })
      toast.success(res.note ? '已保存备注' : '已清除备注')
    },
    onError: (e) => toast.error('保存备注失败', { description: e.message }),
  })
}

/** 账号当前的指定模式（未被指定时为 undefined）。 */
export function pinModeOf(a: Pick<Account, 'uid' | 'realm' | 'provider'>, pins: AccountPin[] | undefined): PinMode | undefined {
  return pins?.find((p) => p.realm === a.realm && p.provider === a.provider && p.uid === a.uid)?.mode
}

/** 指定（mode）或取消指定（mode = null）。 */
export function useSetPin() {
  const qc = useQueryClient()
  return useMutation<
    unknown,
    Error,
    {
      account: Pick<Account, 'uid' | 'realm' | 'provider' | 'nickname' | 'note'>
      mode: PinMode | null
      providerName: string
      warn?: string
    }
  >({
    mutationFn: ({ account: a, mode }) =>
      api('/admin/pins', {
        json: mode === null ? { realm: a.realm, provider: a.provider, uid: '' } : { realm: a.realm, uid: a.uid, mode },
      }),
    onSuccess: (_r, { account: a, mode, providerName, warn }) => {
      qc.invalidateQueries({ queryKey: ['pins'] })
      const who = formatAccountLabel(a)
      if (mode === null) toast.success(`已取消指定，${providerName} 恢复自动选号`)
      else if (mode === 'only')
        toast[warn ? 'warning' : 'success'](`${providerName} 的请求只用「${who}」`, {
          description: warn ?? '它不可用时请求会直接报错，不会换号。',
        })
      else
        toast.success(`${providerName} 优先用「${who}」`, {
          description: '它不可用时自动换到其他账号。',
        })
    },
    onError: (e) => toast.error('操作失败', { description: e.message }),
  })
}

// ── 账号余额刷新 ──

export function useRefreshBalance() {
  const qc = useQueryClient()
  return useMutation<
    {
      refreshed: number
      results: { uid: string; ok: boolean; credits?: number; error?: string }[]
    },
    Error,
    Pick<Account, 'uid' | 'realm' | 'nickname'>
  >({
    mutationFn: (a) =>
      api('/admin/accounts/balance', {
        json: { realm: a.realm, uid: a.uid },
        timeoutMs: 60_000,
      }),
    onSuccess: (r, a) => {
      for (const k of ['accounts', 'pool', 'credits-summary', 'credits-daily', 'model-cost-estimates']) {
        qc.invalidateQueries({ queryKey: [k] })
      }
      const hit = r.results.find((x) => x.uid === a.uid)
      if (hit?.ok)
        toast.success(`「${a.nickname || a.uid}」余额已刷新`, {
          description: `当前 ${fmtInt(hit.credits ?? 0)} 积分`,
        })
      else
        toast.error('余额刷新失败', {
          description: hit?.error ?? '没有返回结果',
        })
    },
    onError: (e) => toast.error('余额刷新失败', { description: e.message }),
  })
}

// ── 供应商模型开关 ──

export interface ProviderModelRow {
  id: string
  name?: string
  disabled: boolean
}

export function useProviderModels(provider: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['provider-models', provider],
    enabled: !!provider && enabled,
    retry: false,
    queryFn: ({ signal }) =>
      api<{
        models: ProviderModelRow[]
        disabledCount?: number
        note?: string
      }>(`/admin/providers/models?provider=${encodeURIComponent(provider!)}`, {
        timeoutMs: 60_000,
        signal,
      }),
  })
}

export function useToggleProviderModels() {
  const qc = useQueryClient()
  return useMutation<unknown, Error, { provider: string; models: string[]; enabled: boolean }>({
    mutationFn: ({ provider, models, enabled }) =>
      models.length === 1
        ? api('/admin/providers/models/toggle', {
            json: { provider, model: models[0], enabled },
          })
        : api('/admin/providers/models/bulk', {
            json: { provider, models, enabled },
          }),
    onSuccess: (_r, v) => {
      qc.invalidateQueries({ queryKey: ['provider-models', v.provider] })
      qc.invalidateQueries({ queryKey: ['models'] })
      if (v.models.length > 1) toast.success(`已${v.enabled ? '开启' : '关闭'} ${v.models.length} 个模型`)
    },
    onError: (e) => toast.error('操作失败', { description: e.message }),
  })
}

export const useUpdateApiKey = () =>
  useAction((v: { id: string; name: string; limits: ApiKeyLimits }) => api('/admin/apikeys/update', { json: v }), ['apikeys'], '密钥设置已保存')

export const useResetApiKey = () => useAction((k: ApiKey) => api<{ key: string }>('/admin/apikeys/reset', { json: { id: k.id } }), ['apikeys'])

export const useResetApiKeyUsage = () =>
  useAction((k: ApiKey) => api('/admin/apikeys/reset-usage', { json: { id: k.id } }), ['apikeys'], '窗口用量已清零')

// ── 媒体能力（生图 / 视频 / 语音 / 混元 3D / 联网检索 / 抓网页） ──
//
// 2026-12 起上述能力均已支持国内版（cn）与国际版（global）双域路由。
// 默认 `realm: 'auto'` 时省略参数，交由服务端按模型与可用账号池自动选号与容灾；
// 显式选择 `cn` 或 `global` 时透传给服务端固定线路。

export type MediaRealmChoice = 'auto' | 'cn' | 'global'
export type MediaRealm = 'cn' | 'global'

function optionalRealm(realm?: MediaRealmChoice): { realm?: MediaRealm } {
  return realm === 'cn' || realm === 'global' ? { realm } : {}
}

export interface GeneratedImage {
  url?: string
  b64_json?: string
  size?: string
  revised_prompt?: string
}

export function useGenerateImage() {
  return useMutation<
    { created: number; realm?: MediaRealm; data: GeneratedImage[]; usage?: { credit?: number } },
    Error,
    { prompt: string; size?: string; model?: string; quality?: string; response_format?: string; realm?: MediaRealmChoice }
  >({
    mutationFn: ({ realm, ...rest }) =>
      api('/v1/images/generations', {
        json: { ...rest, ...optionalRealm(realm) },
        // 上游出图实测 10~15 秒，慢时可能 30 秒+，给到 180 秒避免假超时
        timeoutMs: 180_000,
      }),
    onError: (e) => toast.error('生成失败', { description: e.message }),
  })
}

export interface SearchHit {
  title: string
  url: string
  snippet: string
  date?: string
}

export function useWebSearch() {
  return useMutation<
    { query: string; realm?: MediaRealm; results: SearchHit[]; total_results?: number },
    Error,
    { query: string; realm?: MediaRealmChoice }
  >({
    mutationFn: (v) =>
      api('/v1/search', {
        json: { query: v.query, max_results: 6, ...optionalRealm(v.realm) },
        timeoutMs: 90_000,
      }),
    onError: (e) => toast.error('搜索失败', { description: e.message }),
  })
}

export function useWebFetch() {
  return useMutation<
    { url: string; title: string; content: string; realm?: MediaRealm },
    Error,
    { url: string; realm?: MediaRealmChoice }
  >({
    mutationFn: ({ realm, ...rest }) =>
      api('/v1/fetch', { json: { ...rest, ...optionalRealm(realm) }, timeoutMs: 90_000 }),
    onError: (e) => toast.error('抓取失败', { description: e.message }),
  })
}

/** 把本地图片文件读成 `data:` URL（上游要求 data URL 或公网 URL）。 */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(new Error('读取图片失败'))
    r.readAsDataURL(file)
  })
}

/** 图生图（`/v1/images/edits`）。 */
export function useEditImage() {
  return useMutation<
    { created: number; realm?: MediaRealm; data: GeneratedImage[]; usage?: { credit?: number } },
    Error,
    { prompt: string; image: string[]; size?: string; model?: string; quality?: string; response_format?: string; realm?: MediaRealmChoice }
  >({
    mutationFn: ({ realm, ...rest }) =>
      api('/v1/images/edits', { json: { ...rest, ...optionalRealm(realm) }, timeoutMs: 180_000 }),
    onError: (e) => toast.error('生成失败', { description: e.message }),
  })
}

// ── 视频（异步：提交 → 轮询） ──

export interface VideoTask {
  id: string
  realm?: MediaRealm
  status: string
  data?: Array<{ url: string }>
  seconds?: number
  usage?: { credit?: number }
  error?: { message: string }
  hint?: string
}

export interface VideoSubmitPayload {
  prompt: string
  seconds?: number
  aspect_ratio?: string
  resolution?: string
  enable_audio?: boolean
  image?: string
  last_image?: string
  model?: string
  realm?: MediaRealmChoice
}

export function useSubmitVideo() {
  return useMutation<{ id: string; realm?: MediaRealm; status: string; hint?: string }, Error, VideoSubmitPayload>({
    mutationFn: ({ realm, ...rest }) =>
      api('/v1/videos/generations', { json: { ...rest, ...optionalRealm(realm) }, timeoutMs: 120_000 }),
    onError: (e) => toast.error('提交失败', { description: e.message }),
  })
}

/** 查视频任务（**POST**，不是 GET —— 上游那样写会 404）。 */
export const checkVideoTask = (taskId: string, signal: AbortSignal, realm?: MediaRealmChoice) =>
  api<VideoTask>('/v1/videos/tasks', {
    json: { task_id: taskId, ...optionalRealm(realm) },
    signal,
    timeoutMs: 60_000,
  })

// ── 混元 3D（异步：提交 → 轮询） ──

export interface ThreeDResultFile {
  Type?: string
  Url?: string
  PreviewImageUrl?: string
}

export interface ThreeDTask {
  id: string
  job_id: string
  realm?: MediaRealm
  object?: string
  status: string
  model?: string
  result_url?: string
  result_files?: ThreeDResultFile[]
  usage?: { credit?: number }
  error?: { message: string }
  hint?: string
}

export interface ThreeDSubmitPayload {
  prompt?: string
  image_base64?: string
  image_url?: string
  model?: string
  result_format?: string
  generate_type?: string
  enable_pbr?: boolean
  realm?: MediaRealmChoice
}

export function useSubmitThreeD() {
  return useMutation<ThreeDTask, Error, ThreeDSubmitPayload>({
    mutationFn: ({ realm, ...rest }) =>
      api<ThreeDTask>('/v1/3d/generations', { json: { ...rest, ...optionalRealm(realm) }, timeoutMs: 120_000 }),
    onError: (e) => toast.error('3D 任务提交失败', { description: e.message }),
  })
}

/** 查询混元 3D 异步任务进度（`POST /v1/3d/tasks`）。 */
export const checkThreeDTask = (jobId: string, signal: AbortSignal, realm?: MediaRealmChoice) =>
  api<ThreeDTask>('/v1/3d/tasks', {
    json: { job_id: jobId, ...optionalRealm(realm) },
    signal,
    timeoutMs: 60_000,
  })

// ── 语音合成（TTS）与语音转写（ASR） ──

export interface SpeechSynthesisInput {
  input: string
  voice?: string
  response_format?: 'wav' | 'pcm'
  realm?: MediaRealmChoice
}

export interface SpeechSynthesisOutput {
  blob: Blob
  byteLength: number
  format: 'wav' | 'pcm'
  realm?: MediaRealm
}

function readRealmHeader(value: string | null): MediaRealm | undefined {
  return value === 'cn' || value === 'global' ? value : undefined
}

async function parseErrorBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '')
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export function useSynthesizeSpeech() {
  return useMutation<SpeechSynthesisOutput, Error, SpeechSynthesisInput>({
    mutationFn: async (v) => {
      const format = v.response_format ?? 'wav'
      const ctrl = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        ctrl.abort()
      }, 120_000)
      try {
        const res = await fetch('/v1/audio/speech', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + auth.get(),
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            input: v.input,
            ...(v.voice && v.voice.trim() !== '' ? { voice: v.voice.trim() } : {}),
            response_format: format,
            ...optionalRealm(v.realm),
          }),
          signal: ctrl.signal,
        })
        if (res.status === 401) window.dispatchEvent(new Event('auth:expired'))
        if (!res.ok) throw new ApiError(res.status, await parseErrorBody(res))
        const raw = await res.arrayBuffer()
        const mime = format === 'pcm' ? 'audio/pcm' : 'audio/wav'
        const blob = new Blob([raw], { type: mime })
        const realm = readRealmHeader(res.headers.get('x-router-realm'))
        return { blob, byteLength: raw.byteLength, format, ...(realm ? { realm } : {}) }
      } catch (e) {
        if (timedOut) throw new Error('请求超时（120 秒）')
        throw e
      } finally {
        clearTimeout(timer)
      }
    },
    onError: (e) => toast.error('语音合成失败', { description: e.message }),
  })
}

export interface TranscribeInput {
  file: File
  responseFormat?: 'json' | 'text'
  realm?: MediaRealmChoice
}

export function useTranscribeAudio() {
  return useMutation<{ text: string; realm?: MediaRealm }, Error, TranscribeInput>({
    mutationFn: async ({ file, responseFormat = 'json', realm }) => {
      const form = new FormData()
      form.append('file', file, file.name || 'audio.wav')
      form.append('response_format', responseFormat)
      if (realm === 'cn' || realm === 'global') form.append('realm', realm)
      const ctrl = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        ctrl.abort()
      }, 120_000)
      try {
        const res = await fetch('/v1/audio/transcriptions', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + auth.get(),
          },
          body: form,
          signal: ctrl.signal,
        })
        if (res.status === 401) window.dispatchEvent(new Event('auth:expired'))
        if (!res.ok) throw new ApiError(res.status, await parseErrorBody(res))
        const headerRealm = readRealmHeader(res.headers.get('x-router-realm'))
        if (responseFormat === 'text') {
          return { text: await res.text(), ...(headerRealm ? { realm: headerRealm } : {}) }
        }
        const body = (await res.json()) as { text?: unknown; realm?: unknown }
        const bodyRealm = body?.realm === 'cn' || body?.realm === 'global' ? body.realm : headerRealm
        return {
          text: typeof body?.text === 'string' ? body.text : '',
          ...(bodyRealm ? { realm: bodyRealm } : {}),
        }
      } catch (e) {
        if (timedOut) throw new Error('请求超时（120 秒）')
        throw e
      } finally {
        clearTimeout(timer)
      }
    },
    onError: (e) => toast.error('语音识别失败', { description: e.message }),
  })
}

// ── 账号池清单导出（仅调用已鉴权的 /admin/accounts 与 /admin/credentials，不含明文密钥） ──

export interface ExportedAccountSummary {
  uid: string
  provider: string
  realm: Realm
  nickname: string
  hasCredential: boolean
  credits: number
  creditsExpiring: number
  creditsEarliestExpiry: number | null
  disabled: boolean
  expiresAt: number | null
}

export async function fetchAccountInventorySnapshot(signal?: AbortSignal) {
  const now = Date.now()
  const realmParts = await Promise.all(
    REALMS.map(async (realm) => {
      const [accRes, credRes] = await Promise.all([
        api<{ accounts: Omit<Account, 'realm'>[] }>(`/admin/accounts?realm=${realm}`, { signal }),
        api<{ realm: string; count: number; uids?: string[] }>(`/admin/credentials?realm=${realm}`, { signal }),
      ])
      return { realm, accRes, credRes }
    }),
  )
  const items: ExportedAccountSummary[] = []
  const poolUids = new Set<string>()
  const allCredUids = new Set<string>()
  let hasUidList = false

  for (const { realm, accRes, credRes } of realmParts) {
    const credSet = new Set(credRes.uids ?? [])
    if (Array.isArray(credRes.uids)) {
      hasUidList = true
      for (const uid of credRes.uids) allCredUids.add(uid)
    }
    for (const a of accRes.accounts) {
      poolUids.add(a.uid)
      items.push({
        uid: a.uid,
        provider: a.provider,
        realm,
        nickname: a.nickname,
        hasCredential: credSet.has(a.uid),
        credits: effectiveAvailableCredits(a, now),
        creditsExpiring: effectiveExpiringCredits(a, now),
        creditsEarliestExpiry: a.creditsEarliestExpiry ?? null,
        disabled: a.disabled,
        expiresAt: a.expiresAt,
      })
    }
  }
  let credentialsStored = 0
  if (hasUidList) {
    for (const uid of allCredUids) if (poolUids.has(uid)) credentialsStored++
  } else {
    credentialsStored = Math.max(0, ...realmParts.map((p) => p.credRes.count ?? 0))
  }
  items.sort((a, b) => a.provider.localeCompare(b.provider) || a.realm.localeCompare(b.realm) || a.uid.localeCompare(b.uid))
  return {
    exportedAt: new Date().toISOString(),
    totalAccounts: items.length,
    credentialsStored,
    note: '安全说明：网关凭据采用 AES-GCM 加密落盘，HTTP 接口不回传明文 accessToken/refreshToken。跨机器完整迁移请直接备份并拷贝 data/ 目录与 .env 中的 CREDENTIAL_KEY。',
    accounts: items,
  }
}

/** 媒体直链的**同源代理**（跨域资源浏览器不让 download，必须走它）。 */
export function mediaProxyUrl(url: string): string {
  return `/admin/media/proxy?url=${encodeURIComponent(url)}`
}
