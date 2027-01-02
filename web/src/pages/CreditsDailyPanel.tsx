import {
  Activity,
  AlertCircle,
  ArrowLeftRight,
  Banknote,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Coins,
  Flame,
  Layers,
  RefreshCw,
  Search,
  TrendingUp,
  Users,
  X,
} from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { StatCard } from '@/components/StatCard'
import { CreditsTrendChart, type CreditsMetric, type CreditsTrendDatum } from '@/components/UsageCharts'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Empty, Progress, Segmented, Skeleton } from '@/components/ui/misc'
import { Table, TableSkeleton, TD, TH, THead, TR } from '@/components/ui/table'
import {
  currentCstDate,
  currentCstMonth,
  shiftCstDate,
  shiftCstMonth,
  useAccounts,
  useCreditsSummary,
} from '@/lib/queries'
import {
  PRICING_UPDATED_AT,
  USD_TO_CNY,
  estimateModelOfficialCostUsd,
  fmtOfficialMoney,
  lookupOfficialPrice,
  summarizeOfficialCost,
  type OfficialCostCurrency,
} from '@/lib/official-pricing'
import { effectiveAvailableCredits, isStandardCreditAccount } from '@/lib/status'
import type {
  BalanceUnit,
  CreditCrossRow,
  CreditsPeriodMode,
  CreditsWindowKind,
} from '@/lib/types'
import { cn, fmtCompact, fmtInt, pct } from '@/lib/utils'

/** 积分格式化：保留最多 2 位小数，避免将 0.11 这类小额扣费抹成 0。 */
function fmtCredits(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
}

/** 格式化非标准积分单位徽标文案。 */
function unitShortTag(unit: BalanceUnit): string | null {
  if (unit === 'token') return 'Token'
  if (unit === 'percent') return '%'
  if (unit === 'usd') return 'USD'
  return null
}

/** 格式化周区间紧凑展示（如 12/23 – 12/29）。 */
function fmtShortRange(sinceDay: string | null, untilDay: string): string {
  const fmt = (d: string) => d.slice(5).replace('-', '/')
  if (!sinceDay || sinceDay === untilDay) return fmt(untilDay)
  return `${fmt(sinceDay)} – ${fmt(untilDay)}`
}

/** 计算给定 UTC+8 日期所在自然周的周一（YYYY-MM-DD）。 */
function cstMondayOf(day: string): string {
  const ms = Date.parse(`${day}T00:00:00+08:00`)
  if (!Number.isFinite(ms)) return day
  const weekday = new Date(ms + 8 * 3_600_000).getUTCDay() // 0=周日, 1=周一
  const offset = weekday === 0 ? -6 : 1 - weekday
  return shiftCstDate(day, offset)
}

interface MergedAccountView {
  uid: string
  provider: string
  nickname: string
  credits: number
  creditRequests: number
  requests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  burned: number
  gained: number
  expired: number
  netDelta: number
  unit: BalanceUnit
  hasDelta: boolean
  models: CreditCrossRow[]
}

export function CreditsDailyPanel() {
  const [today, setToday] = useState(() => currentCstDate())
  const prevTodayRef = useRef(today)
  const thisMonth = today.slice(0, 7)

  const [period, setPeriod] = useState<CreditsPeriodMode>(() => {
    const saved = localStorage.getItem('wb_credits_period')
    return saved === 'day' || saved === 'week' || saved === 'month' || saved === 'all' ? saved : 'day'
  })
  const [winKind, setWinKind] = useState<CreditsWindowKind>(() => {
    const saved = localStorage.getItem('wb_credits_window')
    return saved === 'rolling' || saved === 'calendar' ? saved : 'rolling'
  })
  const [dayAnchor, setDayAnchor] = useState<string>(() => currentCstDate())
  const [weekAnchor, setWeekAnchor] = useState<string>(() => currentCstDate())
  const [monthAnchorDay, setMonthAnchorDay] = useState<string>(() => currentCstDate())
  const [monthAnchorCal, setMonthAnchorCal] = useState<string>(() => currentCstMonth())

  const [metric, setMetric] = useState<CreditsMetric>('credits')
  const [groupBy, setGroupBy] = useState<'account' | 'model'>('account')
  const [currency, setCurrency] = useState<OfficialCostCurrency>(() => {
    const saved = localStorage.getItem('wb_official_price_currency')
    return saved === 'usd' || saved === 'cny' ? saved : 'cny'
  })
  const [search, setSearch] = useState('')
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())

  // 监听跨午夜（60s）与切回前台 visibilitychange，若用户停留在旧的「今天/本月」自动推进
  useEffect(() => {
    const syncToday = () => {
      const next = currentCstDate()
      setToday((prev) => (next === prev ? prev : next))
    }
    const timer = window.setInterval(syncToday, 60_000)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncToday()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  useEffect(() => {
    const prev = prevTodayRef.current
    if (prev === today) return
    prevTodayRef.current = today
    const prevMonth = prev.slice(0, 7)
    const nextMonth = today.slice(0, 7)
    setDayAnchor((d) => (d === prev ? today : d))
    setWeekAnchor((d) => (d === prev ? today : d))
    setMonthAnchorDay((d) => (d === prev ? today : d))
    if (prevMonth !== nextMonth) {
      setMonthAnchorCal((m) => (m === prevMonth ? nextMonth : m))
    }
  }, [today])

  const activeWindow: CreditsWindowKind =
    period === 'day' || period === 'all' ? 'calendar' : winKind

  const activeAnchor =
    period === 'day'
      ? dayAnchor
      : period === 'week'
        ? weekAnchor
        : period === 'month'
          ? winKind === 'calendar'
            ? monthAnchorCal
            : monthAnchorDay
          : today

  const summary = useCreditsSummary({
    period,
    window: activeWindow,
    anchor: activeAnchor,
  })
  const accounts = useAccounts()
  const d = summary.data

  const yesterday = useMemo(() => shiftCstDate(today, -1), [today])
  const currentWeekStart = useMemo(() => cstMondayOf(today), [today])
  const isToday = dayAnchor === today
  const isYesterday = dayAnchor === yesterday

  // 实时计算池内有效可用积分（已剔除停用、需重登、非标准 credit 单位及已过期临时额度）
  const effectivePoolCredits = useMemo(() => {
    const now = Date.now()
    return (accounts.data ?? [])
      .filter((a) => !a.disabled && !a.needsRelogin && isStandardCreditAccount(a))
      .reduce((sum, a) => sum + effectiveAvailableCredits(a, now), 0)
  }, [accounts.data])

  const accountMeta = useMemo(() => {
    const m = new Map<string, { nickname: string; provider: string }>()
    for (const a of accounts.data ?? []) {
      if (m.has(a.uid)) continue
      const label = a.note ? (a.nickname ? `${a.note} · ${a.nickname}` : a.note) : a.nickname || a.uid
      m.set(a.uid, { nickname: label, provider: a.provider })
    }
    return m
  }, [accounts.data])

  const nickOf = (uid: string) => accountMeta.get(uid)?.nickname ?? uid
  const providerOf = (uid: string, fallback = '') => accountMeta.get(uid)?.provider || fallback

  // 切换周期或分组时清空展开项，防止残留旧键
  const switchPeriod = (next: CreditsPeriodMode) => {
    setPeriod(next)
    localStorage.setItem('wb_credits_period', next)
    setExpandedKeys(new Set())
  }
  const switchWindow = (next: CreditsWindowKind) => {
    setWinKind(next)
    localStorage.setItem('wb_credits_window', next)
    setExpandedKeys(new Set())
  }
  const switchCurrency = (next: OfficialCostCurrency) => {
    setCurrency(next)
    localStorage.setItem('wb_official_price_currency', next)
  }
  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // 汇总顶部 6 张核心指标卡数值
  const totals = useMemo(() => {
    if (!d) {
      return {
        credits: 0,
        creditRequests: 0,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }
    }
    let credits = 0
    let creditRequests = 0
    let requests = 0
    let inputTokens = 0
    let outputTokens = 0
    for (const r of d.byModel) {
      credits += r.credits || 0
      creditRequests += r.creditRequests || 0
      requests += r.requests || 0
      inputTokens += r.inputTokens || 0
      outputTokens += r.outputTokens || 0
    }
    credits = Math.round(credits * 1e6) / 1e6
    return {
      credits,
      creditRequests,
      requests,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    }
  }, [d])

  const officialCostSummary = useMemo(() => summarizeOfficialCost(d?.byModel ?? []), [d])
  const officialCoveragePct =
    officialCostSummary.totalTokens > 0
      ? (officialCostSummary.coveredTokens / officialCostSummary.totalTokens) * 100
      : 0

  // 组装趋势图数据
  const trendData = useMemo<CreditsTrendDatum[]>(() => {
    if (!d) return []
    const isHourly = d.trendGranularity === 'hour'
    return d.trend.map((t) => ({
      label: isHourly ? t.bucket : t.day.slice(5).replace('-', '/'),
      day: t.day || t.bucket,
      credits: t.credits || 0,
      snapshotBurned: t.snapshotBurned || 0,
      requests: t.requests || 0,
      inputTokens: t.inputTokens || 0,
      outputTokens: t.outputTokens || 0,
    }))
  }, [d])

  // 组装交叉明细索引：uid -> models[]、model -> accounts[]
  const { modelsByUid, accountsByModel } = useMemo(() => {
    const byUid = new Map<string, CreditCrossRow[]>()
    const byModel = new Map<string, CreditCrossRow[]>()
    for (const r of d?.rows ?? []) {
      const listU = byUid.get(r.uid)
      if (listU) listU.push(r)
      else byUid.set(r.uid, [r])

      const listM = byModel.get(r.model)
      if (listM) listM.push(r)
      else byModel.set(r.model, [r])
    }
    const sortCross = (a: CreditCrossRow, b: CreditCrossRow) =>
      b.credits - a.credits ||
      b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
      b.requests - a.requests
    for (const arr of byUid.values()) arr.sort(sortCross)
    for (const arr of byModel.values()) arr.sort(sortCross)
    return { modelsByUid: byUid, accountsByModel: byModel }
  }, [d])

  // 合并「按账号」全量视图（同时覆盖仅调用与仅快照变动账号）
  const accountRows = useMemo<MergedAccountView[]>(() => {
    if (!d) return []
    const reqMap = new Map(d.byAccount.map((r) => [r.uid, r]))
    const deltaMap = new Map(d.deltas.accounts.map((x) => [x.uid, x]))
    const allUids = new Set<string>([...reqMap.keys(), ...deltaMap.keys(), ...modelsByUid.keys()])
    const out: MergedAccountView[] = []
    for (const uid of allUids) {
      const req = reqMap.get(uid)
      const delta = deltaMap.get(uid)
      const inTok = req?.inputTokens ?? 0
      const outTok = req?.outputTokens ?? 0
      out.push({
        uid,
        provider: providerOf(uid, req?.provider || delta?.provider || ''),
        nickname: nickOf(uid),
        credits: req?.credits ?? 0,
        creditRequests: req?.creditRequests ?? 0,
        requests: req?.requests ?? 0,
        inputTokens: inTok,
        outputTokens: outTok,
        totalTokens: inTok + outTok,
        burned: delta?.burned ?? 0,
        gained: delta?.gained ?? 0,
        expired: delta?.expired ?? 0,
        netDelta: delta?.netDelta ?? 0,
        unit: delta?.unit ?? 'credit',
        hasDelta: Boolean(delta),
        models: modelsByUid.get(uid) ?? [],
      })
    }
    out.sort(
      (a, b) =>
        b.credits - a.credits ||
        (b.unit === 'credit' ? b.burned : 0) - (a.unit === 'credit' ? a.burned : 0) ||
        b.totalTokens - a.totalTokens ||
        b.requests - a.requests ||
        a.uid.localeCompare(b.uid),
    )
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, modelsByUid, accountMeta])

  const kw = search.trim().toLowerCase()

  const filteredAccounts = useMemo(() => {
    if (!kw) return accountRows
    return accountRows.filter((a) => {
      if (`${a.nickname} ${a.uid} ${a.provider}`.toLowerCase().includes(kw)) return true
      return a.models.some((m) => m.model.toLowerCase().includes(kw))
    })
  }, [accountRows, kw])

  const filteredModels = useMemo(() => {
    const list = d?.byModel ?? []
    if (!kw) return list
    return list.filter((m) => {
      if (m.model.toLowerCase().includes(kw)) return true
      const sub = accountsByModel.get(m.model) ?? []
      return sub.some((x) => `${nickOf(x.uid)} ${x.uid} ${x.provider}`.toLowerCase().includes(kw))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, kw, accountsByModel, accountMeta])

  const hasCreditData = totals.credits > 0
  const hasNonCreditUnit = useMemo(
    () => (d?.deltas.accounts ?? []).some((a) => a.unit !== 'credit'),
    [d],
  )

  const accountMaxBar = useMemo(() => {
    let max = 0
    for (const a of filteredAccounts) {
      const creditVal = Math.max(a.credits, a.unit === 'credit' ? a.burned : 0)
      if (hasCreditData || d?.deltas.totalBurned) {
        if (creditVal > max) max = creditVal
      } else if (a.totalTokens > max) {
        max = a.totalTokens
      }
    }
    return max
  }, [filteredAccounts, hasCreditData, d])

  // 计算当前周期展示标题
  const periodLabel = useMemo(() => {
    if (period === 'day') return dayAnchor === today ? `${dayAnchor}（今日）` : dayAnchor
    if (period === 'week') {
      const since = d?.sinceDay ?? shiftCstDate(weekAnchor, -6)
      const until = d?.untilDay ?? weekAnchor
      return fmtShortRange(since, until)
    }
    if (period === 'month') {
      if (winKind === 'calendar') return `${monthAnchorCal} 月度`
      const since = d?.sinceDay ?? shiftCstDate(monthAnchorDay, -29)
      const until = d?.untilDay ?? monthAnchorDay
      return fmtShortRange(since, until)
    }
    return d?.earliestDay ? `全量历史（自 ${d.earliestDay} 起）` : '全量历史'
  }, [period, dayAnchor, today, weekAnchor, winKind, monthAnchorCal, monthAnchorDay, d])

  const weekRangeText = useMemo(() => {
    if (winKind === 'calendar') {
      const start = cstMondayOf(weekAnchor)
      const end = shiftCstDate(start, 6)
      return fmtShortRange(start, end > today ? today : end)
    }
    return fmtShortRange(shiftCstDate(weekAnchor, -6), weekAnchor)
  }, [winKind, weekAnchor, today])

  const shiftWeek = (deltaWeeks: number) => {
    const next = shiftCstDate(weekAnchor, deltaWeeks * 7)
    setWeekAnchor(next > today ? today : next)
  }

  const shiftMonth = (deltaMonths: number) => {
    if (winKind === 'calendar') {
      const next = shiftCstMonth(monthAnchorCal, deltaMonths)
      setMonthAnchorCal(next > thisMonth ? thisMonth : next)
    } else {
      const next = shiftCstDate(monthAnchorDay, deltaMonths * 30)
      setMonthAnchorDay(next > today ? today : next)
    }
  }

  const canGoNextWeek =
    winKind === 'calendar' ? cstMondayOf(weekAnchor) < currentWeekStart : weekAnchor < today
  const canGoNextMonth =
    winKind === 'calendar' ? monthAnchorCal < thisMonth : monthAnchorDay < today

  const metricSummaryText = useMemo(() => {
    if (!d) return '读取中…'
    if (metric === 'credits') return `${fmtCredits(totals.credits)} 分`
    if (metric === 'tokens') return `${fmtCompact(totals.totalTokens)} Token`
    return `${fmtInt(totals.requests)} 次`
  }, [d, metric, totals])

  return (
    <div className="min-w-0 space-y-4">
      {/* 周期控制栏 */}
      <Card className="min-w-0 p-3.5 sm:p-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Segmented<CreditsPeriodMode>
              value={period}
              onChange={switchPeriod}
              className="max-w-full [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
              options={[
                { value: 'day', label: '按日' },
                { value: 'week', label: '按周' },
                { value: 'month', label: '按月' },
                { value: 'all', label: '全部' },
              ]}
            />

            {period === 'day' && (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Segmented<'today' | 'yesterday' | 'custom'>
                  value={isToday ? 'today' : isYesterday ? 'yesterday' : 'custom'}
                  onChange={(v) => {
                    if (v === 'today') setDayAnchor(today)
                    else if (v === 'yesterday') setDayAnchor(yesterday)
                  }}
                  className="h-8 [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
                  options={[
                    { value: 'today', label: '今天' },
                    { value: 'yesterday', label: '昨天' },
                  ]}
                />
                <div className="flex min-w-0 items-center gap-1">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="前一天"
                    onClick={() => setDayAnchor(shiftCstDate(dayAnchor, -1))}
                  >
                    <ChevronLeft className="size-4" strokeWidth={1.75} />
                  </Button>
                  <div className="relative flex min-w-0 items-center">
                    <Calendar
                      className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5"
                      strokeWidth={1.75}
                    />
                    <Input
                      type="date"
                      aria-label="统计日期（北京时间 UTC+8）"
                      value={dayAnchor}
                      max={today}
                      onChange={(e) => {
                        const v = e.target.value
                        if (/^\d{4}-\d{2}-\d{2}$/.test(v) && v <= today) setDayAnchor(v)
                      }}
                      className="h-8 w-[144px] pl-8 text-base font-medium tabular-nums sm:text-xs"
                    />
                  </div>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="后一天"
                    disabled={dayAnchor >= today}
                    onClick={() => {
                      const next = shiftCstDate(dayAnchor, 1)
                      setDayAnchor(next > today ? today : next)
                    }}
                  >
                    <ChevronRight className="size-4" strokeWidth={1.75} />
                  </Button>
                </div>
              </div>
            )}

            {period === 'week' && (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Segmented<CreditsWindowKind>
                  value={winKind}
                  onChange={switchWindow}
                  className="h-8 [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
                  options={[
                    { value: 'rolling', label: '近 7 天' },
                    { value: 'calendar', label: '本周' },
                  ]}
                />
                <div className="flex min-w-0 items-center gap-1">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="上一周"
                    onClick={() => shiftWeek(-1)}
                  >
                    <ChevronLeft className="size-4" strokeWidth={1.75} />
                  </Button>
                  <span className="border-input bg-card inline-flex h-8 min-w-[116px] items-center justify-center rounded-lg border px-2.5 font-sans text-xs font-medium whitespace-nowrap tabular-nums">
                    {weekRangeText}
                  </span>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="下一周"
                    disabled={!canGoNextWeek}
                    onClick={() => shiftWeek(1)}
                  >
                    <ChevronRight className="size-4" strokeWidth={1.75} />
                  </Button>
                </div>
              </div>
            )}

            {period === 'month' && (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Segmented<CreditsWindowKind>
                  value={winKind}
                  onChange={switchWindow}
                  className="h-8 [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
                  options={[
                    { value: 'rolling', label: '近 30 天' },
                    { value: 'calendar', label: '本月' },
                  ]}
                />
                <div className="flex min-w-0 items-center gap-1">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="上一月"
                    onClick={() => shiftMonth(-1)}
                  >
                    <ChevronLeft className="size-4" strokeWidth={1.75} />
                  </Button>
                  {winKind === 'calendar' ? (
                    <div className="relative flex min-w-0 items-center">
                      <Calendar
                        className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5"
                        strokeWidth={1.75}
                      />
                      <Input
                        type="month"
                        aria-label="统计月份（北京时间 UTC+8）"
                        value={monthAnchorCal}
                        max={thisMonth}
                        onChange={(e) => {
                          const v = e.target.value
                          if (/^\d{4}-\d{2}$/.test(v) && v <= thisMonth) setMonthAnchorCal(v)
                        }}
                        className="h-8 w-[136px] pl-8 text-base font-medium tabular-nums sm:text-xs"
                      />
                    </div>
                  ) : (
                    <span className="border-input bg-card inline-flex h-8 min-w-[116px] items-center justify-center rounded-lg border px-2.5 font-sans text-xs font-medium whitespace-nowrap tabular-nums">
                      {fmtShortRange(shiftCstDate(monthAnchorDay, -29), monthAnchorDay)}
                    </span>
                  )}
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label="下一月"
                    disabled={!canGoNextMonth}
                    onClick={() => shiftMonth(1)}
                  >
                    <ChevronRight className="size-4" strokeWidth={1.75} />
                  </Button>
                </div>
              </div>
            )}

            {period === 'all' && (
              <div className="inline-flex h-8 items-center gap-2 rounded-lg border border-black/[0.06] bg-black/[0.025] px-3 font-sans text-xs font-medium tabular-nums dark:border-white/[0.08] dark:bg-white/[0.04]">
                <Calendar className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.75} />
                <span>
                  {d?.earliestDay
                    ? `自 ${d.earliestDay} 起 · 活跃 ${fmtInt(d.activeDays)} 天`
                    : '暂无历史记录'}
                </span>
              </div>
            )}
          </div>

          <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
            <span>UTC+8 · 北京时间</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void summary.refetch()}
              disabled={summary.isFetching}
              aria-label="刷新账本数据"
            >
              <RefreshCw
                className={cn('size-3.5', summary.isFetching && 'animate-spin')}
                strokeWidth={1.75}
              />
              <span>刷新</span>
            </Button>
          </div>
        </div>
      </Card>

      {/* 6 张 Bento 核心指标卡 */}
      {summary.isError && (
        <div
          role="alert"
          className="border-danger/25 bg-danger/[0.06] flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-4 py-3 text-[13px]"
        >
          <span className="text-danger flex min-w-0 items-center gap-2 break-words">
            <AlertCircle className="size-4 shrink-0" strokeWidth={1.75} />
            <span>
              积分账本读取失败：{summary.error instanceof Error ? summary.error.message : '请检查网关连接后重试'}
            </span>
          </span>
          <Button variant="outline" size="sm" onClick={() => void summary.refetch()} disabled={summary.isFetching}>
            <RefreshCw className={cn(summary.isFetching && 'animate-spin')} strokeWidth={1.75} />
            重试加载
          </Button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard
          label="实测消耗积分"
          value={d ? fmtCredits(totals.credits) : '--'}
          sub={d ? `${fmtInt(totals.creditRequests)} 笔已回传扣费记录` : '逐笔上游扣费汇总'}
          icon={Coins}
          tone="primary"
          loading={!d}
        />
        <StatCard
          label="快照观测消耗"
          value={d ? fmtCredits(d.deltas.totalBurned) : '--'}
          sub={
            d && d.deltas.totalExpired > 0
              ? `已忽略过期 ${fmtCredits(d.deltas.totalExpired)} 分`
              : '余额下降累计（已排除过期）'
          }
          icon={Flame}
          tone="warning"
          loading={!d}
        />
        <StatCard
          label="签到与入账"
          value={d ? fmtCredits(d.deltas.totalGained) : '--'}
          sub={
            d
              ? `净变动 ${d.deltas.totalNetDelta > 0 ? '+' : ''}${fmtCredits(d.deltas.totalNetDelta)} 分`
              : '余额上升段累计'
          }
          icon={TrendingUp}
          tone="success"
          loading={!d}
        />
        <StatCard
          label="合计 Token"
          value={d ? fmtCompact(totals.totalTokens) : '--'}
          sub={d ? fmtInt(totals.totalTokens) : '输入与输出之和'}
          icon={Layers}
          tone="neutral"
          loading={!d}
        />
        <StatCard
          label="输入 / 输出 Token"
          value={d ? `${fmtCompact(totals.inputTokens)} / ${fmtCompact(totals.outputTokens)}` : '--'}
          sub={d ? `输入 ${fmtInt(totals.inputTokens)} · 输出 ${fmtInt(totals.outputTokens)}` : ''}
          icon={ArrowLeftRight}
          tone="neutral"
          loading={!d}
        />
        <StatCard
          label="总请求数"
          value={d ? fmtInt(totals.requests) : '--'}
          sub={accounts.data ? `有效可用积分 ${fmtCompact(effectivePoolCredits)}` : '实时剔除已过期临时额度'}
          icon={Activity}
          tone="neutral"
          loading={!d}
        />
      </div>

      {/* 折合官网价（参考）紧凑摘要条 */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 rounded-xl border border-black/[0.06] bg-white px-3.5 py-2.5 shadow-xs dark:border-white/[0.07] dark:bg-[#121215]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <Banknote className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
            <span>折合官网价（参考）</span>
          </span>
          <span
            className="text-foreground font-sans text-base font-semibold tracking-tight tabular-nums"
            title={
              currency === 'cny'
                ? `按固定参考汇率 1 USD = ¥${USD_TO_CNY} 折算（原值 ${fmtOfficialMoney(officialCostSummary.totalUsd, 'usd')}）`
                : `约合人民币 ${fmtOfficialMoney(officialCostSummary.totalUsd, 'cny')}（参考汇率 ${USD_TO_CNY}）`
            }
          >
            {!d ? '--' : fmtOfficialMoney(officialCostSummary.totalUsd, currency)}
          </span>
          {d && (
            <span
              className="text-muted-foreground min-w-0 text-xs font-sans tabular-nums break-words"
              title={
                officialCostSummary.unmatchedModels.length > 0
                  ? `未收录参考价的模型：${officialCostSummary.unmatchedModels.join(', ')}（零 Token 媒体/工具调用未计入）`
                  : '全部有 Token 调用的模型均已收录（零 Token 媒体/工具调用未计入）'
              }
            >
              {officialCostSummary.totalModels === 0
                ? '当前周期暂无有 Token 模型调用'
                : `已覆盖 ${officialCostSummary.matchedModels}/${officialCostSummary.totalModels} 模型 · ${officialCoveragePct.toFixed(1)}% Token`}
              {' · '}
              按官网标准 API 挂牌价估算（{PRICING_UPDATED_AT}），未计缓存折扣
            </span>
          )}
        </div>
        <Segmented<OfficialCostCurrency>
          value={currency}
          onChange={switchCurrency}
          className="h-7 shrink-0 [&_button]:h-5 [&_button]:px-2 [&_button]:text-[11px]"
          options={[
            { value: 'cny', label: 'CNY ¥' },
            { value: 'usd', label: 'USD $' },
          ]}
        />
      </div>

      {/* 多维趋势图卡片 */}
      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex-wrap gap-2">
          <div className="min-w-0">
            <CardTitle>
              {d?.trendGranularity === 'hour' ? `${dayAnchor} 分时趋势` : `${periodLabel} 趋势`}
            </CardTitle>
            <CardDescription className="font-sans tabular-nums">
              {d?.trendGranularity === 'hour'
                ? '按小时展示（UTC+8 00:00–23:00），悬停或滑动查看全维明细'
                : '按自然日连续补齐零值桶，悬停或滑动查看积分 / Token / 请求'}
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-foreground font-sans text-sm font-semibold tracking-tight tabular-nums">
              {metricSummaryText}
            </span>
            <Segmented<CreditsMetric>
              value={metric}
              onChange={setMetric}
              className="h-8 [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
              options={[
                { value: 'credits', label: '积分' },
                { value: 'tokens', label: 'Token' },
                { value: 'requests', label: '请求' },
              ]}
            />
          </div>
        </CardHeader>
        <div className="h-60 px-2 pb-3 sm:h-64">
          {!d ? (
            <Skeleton className="mx-3 h-full" />
          ) : (
            <CreditsTrendChart
              data={trendData}
              metric={metric}
              ariaLabel={`${periodLabel} ${metric === 'credits' ? '积分' : metric === 'tokens' ? 'Token' : '请求'}趋势图`}
            />
          )}
        </div>
      </Card>

      {/* 一体化双向可展开下钻明细表卡片 */}
      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <CardTitle>{periodLabel} 明细账本</CardTitle>
            <CardDescription className="break-words">
              {groupBy === 'account'
                ? `全量展示 ${fmtInt(filteredAccounts.length)} 个账号，点击任意行原地展开该账号调用的模型明细`
                : `全量展示 ${fmtInt(filteredModels.length)} 个模型，点击任意行原地展开分摊账号明细${!hasCreditData ? '（当前周期无积分扣费，占比条已自动切换为 Token 占比）' : ''}`}
            </CardDescription>
          </div>
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <div className="relative min-w-0 flex-1 sm:w-52 sm:flex-initial">
              <Search
                className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                strokeWidth={1.75}
              />
              <Input
                type="search"
                autoComplete="off"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索模型 / 昵称 / UID"
                aria-label="筛选账本明细"
                className="h-8 pr-7 pl-8 text-base sm:text-xs"
              />
              {search && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearch('')}
                  className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-0.5"
                >
                  <X className="size-3.5" strokeWidth={1.75} />
                </button>
              )}
            </div>
            <Segmented<'account' | 'model'>
              value={groupBy}
              onChange={(v) => {
                setGroupBy(v)
                setExpandedKeys(new Set())
              }}
              className="h-8 shrink-0 [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
              options={[
                { value: 'account', label: '按账号' },
                { value: 'model', label: '按模型' },
              ]}
            />
          </div>
        </CardHeader>

        {!d ? (
          <TableSkeleton
            rows={6}
            columns={
              groupBy === 'account'
                ? [
                    { header: '', className: 'w-8 pr-0', skeletonWidth: 'w-4' },
                    { header: '账号', lines: 2, skeletonWidth: 'w-28', secondaryWidth: 'w-24' },
                    { header: '对比', className: 'hidden w-[12%] lg:table-cell', skeletonWidth: 'w-full' },
                    { header: '实测扣费', align: 'right', skeletonWidth: 'w-14' },
                    { header: '快照消耗', align: 'right', skeletonWidth: 'w-14' },
                    { header: '入账', align: 'right', className: 'hidden md:table-cell', skeletonWidth: 'w-12' },
                    { header: '请求数', align: 'right', skeletonWidth: 'w-10' },
                    { header: '输入 Token', align: 'right', className: 'hidden xl:table-cell', skeletonWidth: 'w-16' },
                    { header: '输出 Token', align: 'right', className: 'hidden xl:table-cell', skeletonWidth: 'w-16' },
                    { header: '合计 Token', align: 'right', className: 'hidden sm:table-cell', skeletonWidth: 'w-16' },
                  ]
                : [
                    { header: '', className: 'w-8 pr-0', skeletonWidth: 'w-4' },
                    { header: '模型 ID', skeletonWidth: 'w-40' },
                    { header: hasCreditData ? '积分占比' : 'Token 占比', className: 'hidden w-[18%] md:table-cell', skeletonWidth: 'w-full' },
                    { header: '消耗积分', align: 'right', skeletonWidth: 'w-14' },
                    { header: '官网参考价', align: 'right', className: 'hidden sm:table-cell', skeletonWidth: 'w-14' },
                    { header: '请求数', align: 'right', skeletonWidth: 'w-10' },
                    { header: '输入 Token', align: 'right', className: 'hidden lg:table-cell', skeletonWidth: 'w-16' },
                    { header: '输出 Token', align: 'right', className: 'hidden lg:table-cell', skeletonWidth: 'w-16' },
                    { header: '合计 Token', align: 'right', className: 'hidden sm:table-cell', skeletonWidth: 'w-16' },
                  ]
            }
          />
        ) : groupBy === 'account' ? (
          filteredAccounts.length === 0 ? (
            <Empty
              icon={<Users strokeWidth={1.75} />}
              title={kw ? '没有匹配的账号记录' : '当前周期暂无账号活动记录'}
              action={
                kw ? (
                  <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                    清空搜索
                  </Button>
                ) : undefined
              }
            >
              {kw ? '尝试更换关键词或清空搜索框。' : '产生对话请求或余额快照采样后，这里会展示全量账号账本。'}
            </Empty>
          ) : (
            <Table>
              <THead>
                <tr>
                  <TH className="w-8 pr-0" />
                  <TH>账号</TH>
                  <TH className="hidden w-[12%] lg:table-cell">对比</TH>
                  <TH className="text-right">实测扣费</TH>
                  <TH className="text-right">快照消耗</TH>
                  <TH className="hidden text-right md:table-cell">入账</TH>
                  <TH className="text-right">请求数</TH>
                  <TH className="hidden text-right xl:table-cell">输入 Token</TH>
                  <TH className="hidden text-right xl:table-cell">输出 Token</TH>
                  <TH className="hidden text-right sm:table-cell">合计 Token</TH>
                </tr>
              </THead>
              <tbody>
                {filteredAccounts.map((acc) => {
                  const rowKey = `acc:${acc.uid}`
                  const isOpen = expandedKeys.has(rowKey)
                  const unitTag = unitShortTag(acc.unit)
                  const barValue =
                    hasCreditData || d.deltas.totalBurned
                      ? Math.max(acc.credits, acc.unit === 'credit' ? acc.burned : 0)
                      : acc.totalTokens
                  const barPct = accountMaxBar > 0 ? (barValue / accountMaxBar) * 100 : 0
                  return (
                    <Fragment key={rowKey}>
                      <TR
                        onClick={() => toggleExpand(rowKey)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            toggleExpand(rowKey)
                          }
                        }}
                        tabIndex={0}
                        role="button"
                        aria-expanded={isOpen}
                        aria-label={`${isOpen ? '收起' : '展开'} ${acc.nickname} 的模型明细`}
                        className={cn(
                          'cursor-pointer focus-visible:bg-black/[0.04] focus-visible:outline-none dark:focus-visible:bg-white/[0.05]',
                          isOpen && 'bg-black/[0.02] dark:bg-white/[0.03]',
                        )}
                      >
                        <TD className="w-8 pr-0">
                          {isOpen ? (
                            <ChevronDown className="text-muted-foreground size-4" strokeWidth={1.75} />
                          ) : (
                            <ChevronRight className="text-muted-foreground size-4" strokeWidth={1.75} />
                          )}
                        </TD>
                        <TD className="max-w-[180px] sm:max-w-[220px]">
                          <div className="truncate font-medium" title={acc.nickname}>
                            {acc.nickname}
                          </div>
                          <div className="text-muted-foreground truncate font-mono text-[11px]" title={`${acc.provider ? `${acc.provider} · ` : ''}${acc.uid}`}>
                            {acc.provider ? `${acc.provider} · ` : ''}
                            {acc.uid}
                          </div>
                        </TD>
                        <TD className="hidden lg:table-cell">
                          <Progress value={barPct} />
                        </TD>
                        <TD className="text-right font-sans font-semibold tabular-nums">
                          {fmtCredits(acc.credits)}
                        </TD>
                        <TD className="text-right font-sans tabular-nums">
                          <span className="inline-flex items-center justify-end gap-1">
                            <span>{acc.hasDelta ? fmtCredits(acc.burned) : '—'}</span>
                            {unitTag && (
                              <Badge
                                tone="neutral"
                                className="h-4 px-1.5 text-[10px] font-normal"
                                title="非标准积分单位，已独立列示，未混入总积分"
                              >
                                {unitTag}
                              </Badge>
                            )}
                          </span>
                        </TD>
                        <TD className="hidden text-right font-sans tabular-nums md:table-cell">
                          {acc.gained > 0 ? (
                            <span className="text-[#1D8338] dark:text-[#30D158]">
                              +{fmtCredits(acc.gained)}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">0</span>
                          )}
                        </TD>
                        <TD className="text-right font-sans tabular-nums">
                          {fmtInt(acc.requests)}
                        </TD>
                        <TD className="text-muted-foreground hidden text-right font-sans tabular-nums xl:table-cell">
                          {fmtInt(acc.inputTokens)}
                        </TD>
                        <TD className="text-muted-foreground hidden text-right font-sans tabular-nums xl:table-cell">
                          {fmtInt(acc.outputTokens)}
                        </TD>
                        <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                          {fmtInt(acc.totalTokens)}
                        </TD>
                      </TR>

                      {isOpen && (
                        <tr className="border-b bg-black/[0.018] dark:bg-white/[0.02]">
                          <td colSpan={10} className="p-0">
                            <div className="w-full min-w-0 px-3 py-2.5 sm:pl-10 sm:pr-5">
                              {acc.models.length === 0 ? (
                                <div className="text-muted-foreground py-2 text-xs">
                                  该周期内此账号仅有余额快照变动，暂无逐模型调用记录。
                                </div>
                              ) : (
                                <div className="min-w-0 overflow-hidden rounded-lg border border-black/[0.06] bg-white dark:border-white/[0.07] dark:bg-[#121215]">
                                  <Table>
                                    <THead className="border-t-0">
                                      <tr>
                                        <TH>模型 ID</TH>
                                        <TH className="text-right">消耗积分</TH>
                                        <TH className="hidden text-right md:table-cell">官网参考价</TH>
                                        <TH className="text-right">请求数</TH>
                                        <TH className="hidden text-right sm:table-cell">输入 Token</TH>
                                        <TH className="hidden text-right sm:table-cell">输出 Token</TH>
                                        <TH className="text-right">合计 Token</TH>
                                      </tr>
                                    </THead>
                                    <tbody>
                                      {acc.models.map((m) => {
                                        const estUsd = estimateModelOfficialCostUsd(m.model, m.inputTokens, m.outputTokens)
                                        const price = lookupOfficialPrice(m.model)
                                        return (
                                          <TR key={`${acc.uid}:${m.model}`}>
                                            <TD className="max-w-[200px] sm:max-w-[300px]">
                                              <div className="truncate font-mono text-[12px]" title={m.model}>
                                                {m.model}
                                              </div>
                                            </TD>
                                            <TD className="text-right font-sans font-semibold tabular-nums">
                                              {fmtCredits(m.credits)}
                                            </TD>
                                            <TD
                                              className="text-muted-foreground hidden text-right font-sans tabular-nums md:table-cell"
                                              title={
                                                price
                                                  ? `${price.label} · 输入 $${price.inputPer1M}/1M · 输出 $${price.outputPer1M}/1M`
                                                  : '暂未收录该模型官网挂牌价'
                                              }
                                            >
                                              {estUsd !== null ? fmtOfficialMoney(estUsd, currency) : '—'}
                                            </TD>
                                            <TD className="text-muted-foreground text-right font-sans tabular-nums">
                                              {fmtInt(m.requests)}
                                            </TD>
                                            <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                                              {fmtInt(m.inputTokens)}
                                            </TD>
                                            <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                                              {fmtInt(m.outputTokens)}
                                            </TD>
                                            <TD className="text-right font-sans tabular-nums">
                                              {fmtInt(m.inputTokens + m.outputTokens)}
                                            </TD>
                                          </TR>
                                        )
                                      })}
                                    </tbody>
                                  </Table>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </Table>
          )
        ) : filteredModels.length === 0 ? (
          <Empty
            icon={<Layers strokeWidth={1.75} />}
            title={kw ? '没有匹配的模型记录' : '当前周期暂无模型调用记录'}
            action={
              kw ? (
                <Button variant="outline" size="sm" onClick={() => setSearch('')}>
                  清空搜索
                </Button>
              ) : undefined
            }
          >
            {kw ? '尝试更换关键词或清空搜索框。' : '产生模型调用后，这里会展示全量模型积分与 Token 分摊。'}
          </Empty>
        ) : (
          <Table>
            <THead>
              <tr>
                <TH className="w-8 pr-0" />
                <TH>模型 ID</TH>
                <TH className="hidden w-[18%] md:table-cell">
                  {hasCreditData ? '积分占比' : 'Token 占比'}
                </TH>
                <TH className="text-right">消耗积分</TH>
                <TH className="hidden text-right sm:table-cell">官网参考价</TH>
                <TH className="text-right">请求数</TH>
                <TH className="hidden text-right lg:table-cell">输入 Token</TH>
                <TH className="hidden text-right lg:table-cell">输出 Token</TH>
                <TH className="hidden text-right sm:table-cell">合计 Token</TH>
              </tr>
            </THead>
            <tbody>
              {filteredModels.map((m) => {
                const rowKey = `model:${m.model}`
                const isOpen = expandedKeys.has(rowKey)
                const totalTok = m.inputTokens + m.outputTokens
                const share = hasCreditData
                  ? pct(m.credits, totals.credits)
                  : pct(totalTok, totals.totalTokens)
                const subAccounts = accountsByModel.get(m.model) ?? []
                const estUsd = estimateModelOfficialCostUsd(m.model, m.inputTokens, m.outputTokens)
                const price = lookupOfficialPrice(m.model)
                return (
                  <Fragment key={rowKey}>
                    <TR
                      onClick={() => toggleExpand(rowKey)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          toggleExpand(rowKey)
                        }
                      }}
                      tabIndex={0}
                      role="button"
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? '收起' : '展开'} ${m.model} 的分摊账号`}
                      className={cn(
                        'cursor-pointer focus-visible:bg-black/[0.04] focus-visible:outline-none dark:focus-visible:bg-white/[0.05]',
                        isOpen && 'bg-black/[0.02] dark:bg-white/[0.03]',
                      )}
                    >
                      <TD className="w-8 pr-0">
                        {isOpen ? (
                          <ChevronDown className="text-muted-foreground size-4" strokeWidth={1.75} />
                        ) : (
                          <ChevronRight className="text-muted-foreground size-4" strokeWidth={1.75} />
                        )}
                      </TD>
                      <TD className="max-w-[190px] sm:max-w-[280px]">
                        <div className="truncate font-mono text-[12.5px]" title={m.model}>
                          {m.model}
                        </div>
                      </TD>
                      <TD className="hidden md:table-cell">
                        <div className="flex items-center gap-2">
                          <Progress value={share} tone={hasCreditData ? 'primary' : 'success'} />
                          <span className="text-muted-foreground w-10 text-right font-sans text-xs tabular-nums">
                            {share.toFixed(0)}%
                          </span>
                        </div>
                      </TD>
                      <TD className="text-right font-sans font-semibold tabular-nums">
                        {fmtCredits(m.credits)}
                      </TD>
                      <TD
                        className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell"
                        title={
                          price
                            ? `${price.label} · 输入 $${price.inputPer1M}/1M · 输出 $${price.outputPer1M}/1M`
                            : '暂未收录该模型官网挂牌价'
                        }
                      >
                        {estUsd !== null ? fmtOfficialMoney(estUsd, currency) : '—'}
                      </TD>
                      <TD className="text-right font-sans tabular-nums">
                        {fmtInt(m.requests)}
                      </TD>
                      <TD className="text-muted-foreground hidden text-right font-sans tabular-nums lg:table-cell">
                        {fmtInt(m.inputTokens)}
                      </TD>
                      <TD className="text-muted-foreground hidden text-right font-sans tabular-nums lg:table-cell">
                        {fmtInt(m.outputTokens)}
                      </TD>
                      <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                        {fmtInt(totalTok)}
                      </TD>
                    </TR>

                    {isOpen && (
                      <tr className="border-b bg-black/[0.018] dark:bg-white/[0.02]">
                        <td colSpan={9} className="p-0">
                          <div className="w-full min-w-0 px-3 py-2.5 sm:pl-10 sm:pr-5">
                            {subAccounts.length === 0 ? (
                              <div className="text-muted-foreground py-2 text-xs">
                                暂无分摊账号明细。
                              </div>
                            ) : (
                              <div className="min-w-0 overflow-hidden rounded-lg border border-black/[0.06] bg-white dark:border-white/[0.07] dark:bg-[#121215]">
                                <Table>
                                  <THead className="border-t-0">
                                    <tr>
                                      <TH>账号昵称 / UID</TH>
                                      <TH className="text-right">消耗积分</TH>
                                      <TH className="text-right">请求数</TH>
                                      <TH className="hidden text-right sm:table-cell">输入 Token</TH>
                                      <TH className="hidden text-right sm:table-cell">输出 Token</TH>
                                      <TH className="text-right">合计 Token</TH>
                                    </tr>
                                  </THead>
                                  <tbody>
                                    {subAccounts.map((sa) => (
                                      <TR key={`${m.model}:${sa.uid}`}>
                                        <TD className="max-w-[190px] sm:max-w-[260px]">
                                          <div className="truncate font-medium" title={nickOf(sa.uid)}>
                                            {nickOf(sa.uid)}
                                          </div>
                                          <div className="text-muted-foreground truncate font-mono text-[11px]" title={sa.uid}>
                                            {providerOf(sa.uid, sa.provider) ? `${providerOf(sa.uid, sa.provider)} · ` : ''}
                                            {sa.uid}
                                          </div>
                                        </TD>
                                        <TD className="text-right font-sans font-semibold tabular-nums">
                                          {fmtCredits(sa.credits)}
                                        </TD>
                                        <TD className="text-muted-foreground text-right font-sans tabular-nums">
                                          {fmtInt(sa.requests)}
                                        </TD>
                                        <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                                          {fmtInt(sa.inputTokens)}
                                        </TD>
                                        <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                                          {fmtInt(sa.outputTokens)}
                                        </TD>
                                        <TD className="text-right font-sans tabular-nums">
                                          {fmtInt(sa.inputTokens + sa.outputTokens)}
                                        </TD>
                                      </TR>
                                    ))}
                                  </tbody>
                                </Table>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </Table>
        )}

        <div className="text-muted-foreground border-t border-black/[0.05] px-4 py-3 text-xs leading-relaxed break-words dark:border-white/[0.06]">
          <p>
            <strong>口径说明：</strong>
            「实测扣费」来自每笔请求上游回传的 <code className="font-mono text-[11px]">usage.credit</code>（兼容{' '}
            <code className="font-mono text-[11px]">credits</code>）实时累加，精确到「账号 × 模型」且不会被签到入账抵消；临时 / 限时过期积分包已自动排除，不计入消耗也不计入可用余额。
          </p>
          <p className="mt-1">
            {hasNonCreditUnit
              ? '当前周期包含非标准积分单位渠道（Token / % / USD），已在账号行内附单位徽标独立列示，未混入上方总积分汇总。'
              : '非积分单位渠道（token / % / USD）若出现会自动附徽标独立列示，绝不与标准积分总计混算。'}
          </p>
        </div>
      </Card>
    </div>
  )
}
