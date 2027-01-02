import { ChevronDown, ChevronRight, CalendarClock, Coins, RefreshCw, Users } from 'lucide-react'
import { useMemo, useState } from 'react'
import { StatCardCompact as StatCard } from '@/components/StatCard'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, Segmented, Skeleton } from '@/components/ui/misc'
import { useExpirySchedule, useProviders } from '@/lib/queries'
import { cn, fmtInt } from '@/lib/utils'

type ExpiryRange = '7' | '30' | 'all'

const RANGE_OPTIONS: Array<{ value: ExpiryRange; label: string }> = [
  { value: '7', label: '7 天内' },
  { value: '30', label: '30 天内' },
  { value: 'all', label: '全部限时包' },
]

function daysLeftBadge(daysLeft: number): { label: string; tone: 'danger' | 'warning' | 'neutral' } {
  if (daysLeft <= 0) return { label: '今天到期', tone: 'danger' }
  if (daysLeft === 1) return { label: '明天到期', tone: 'danger' }
  if (daysLeft <= 7) return { label: `${daysLeft} 天后`, tone: 'warning' }
  return { label: `${daysLeft} 天后`, tone: 'neutral' }
}

/** 按天过期积分日历（UTC+8 自然日，支持 7 天 / 30 天 / 全部限时包下钻至单账号明细）。 */
export function ExpirySchedulePanel() {
  const [range, setRange] = useState<ExpiryRange>('30')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const query = useExpirySchedule(range)
  const providers = useProviders()

  const providerName = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of providers.data?.providers ?? []) map.set(p.id, p.name)
    return (id: string) => map.get(id) ?? id
  }, [providers.data])

  const data = query.data
  const days = data?.days ?? []
  const maxDayTotal = useMemo(() => Math.max(1, ...days.map((d) => d.total)), [days])

  const isExpanded = (day: string, index: number): boolean => {
    const explicit = expanded[day]
    if (explicit !== undefined) return explicit
    return index < 3
  }

  const toggleDay = (day: string, index: number) => {
    setExpanded((prev) => ({
      ...prev,
      [day]: !isExpanded(day, index),
    }))
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <Segmented<ExpiryRange> value={range} onChange={setRange} options={RANGE_OPTIONS} />
        <div className="flex items-center gap-2">
          {data?.summary.today && (
            <span className="text-muted-foreground hidden text-xs sm:inline">
              基准日：{data.summary.today}（UTC+8）
            </span>
          )}
          <Button
            size="sm"
            variant="outline"
            className="h-8 px-2.5 text-xs"
            disabled={query.isFetching}
            onClick={() => query.refetch()}
          >
            <RefreshCw className={cn('size-3.5', query.isFetching && 'animate-spin')} strokeWidth={1.75} />
            刷新
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
        <StatCard
          label="7 天内临期"
          value={fmtInt(data?.summary.within7d ?? 0)}
          icon={CalendarClock}
          tone={(data?.summary.within7d ?? 0) > 0 ? 'warning' : 'neutral'}
          loading={!data}
          sub="按 UTC+8 自然日（0~7 天）"
        />
        <StatCard
          label="30 天内到期"
          value={fmtInt(data?.summary.within30d ?? 0)}
          icon={Coins}
          tone="primary"
          loading={!data}
          sub="含 8~30 天限时包"
        />
        <StatCard
          label="全部限时包"
          value={fmtInt(data?.summary.totalTimed ?? 0)}
          icon={Coins}
          tone="success"
          loading={!data}
          sub="已剔除 >366 天永久包"
        />
        <StatCard
          label="涉及账号数"
          value={fmtInt(data?.summary.accountCount ?? 0)}
          icon={Users}
          tone="neutral"
          loading={!data}
          sub={data ? `${fmtInt(data.summary.bucketDays)} 个到期日` : ''}
        />
      </div>

      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex-wrap gap-2">
          <div className="min-w-0">
            <CardTitle>按天到期时间线</CardTitle>
            <CardDescription className="break-words">
              仅统计启用且单位为 credit 的账号（已排除 zcode token、gemini %、cline usd），按 UTC+8 自然日汇总并受各账号当前有效余额封顶。点击任意日期展开对应账号明细。
            </CardDescription>
          </div>
          {data && (
            <div className="text-right font-sans text-sm font-semibold tracking-tight tabular-nums">
              窗口合计：{fmtInt(data.summary.windowTotal)}
            </div>
          )}
        </CardHeader>

        {query.isError ? (
          <Empty
            title="到期日历加载失败"
            icon={<CalendarClock className="text-danger" strokeWidth={1.75} />}
            action={
              <Button variant="outline" size="sm" onClick={() => query.refetch()} disabled={query.isFetching}>
                <RefreshCw className={cn(query.isFetching && 'animate-spin')} strokeWidth={1.75} />
                重试加载
              </Button>
            }
          >
            {query.error instanceof Error ? query.error.message : String(query.error)}
          </Empty>
        ) : !data ? (
          <div className="space-y-2 px-4 pb-5 sm:px-5">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </div>
        ) : days.length === 0 ? (
          <Empty
            icon={<CalendarClock strokeWidth={1.75} />}
            title="当前时间窗口内没有即将到期的限时积分"
          >
            若刚完成余额刷新，请稍候；超过 366 天的永久/长期积分包不计入到期日历。
          </Empty>
        ) : (
          <div className="divide-y border-t">
            {days.map((d, idx) => {
              const open = isExpanded(d.day, idx)
              const badge = daysLeftBadge(d.daysLeft)
              const barPct = Math.max(4, Math.round((d.total / maxDayTotal) * 100))
              return (
                <div key={d.day} className="min-w-0">
                  <button
                    type="button"
                    onClick={() => toggleDay(d.day, idx)}
                    className="hover:bg-muted/40 flex w-full min-w-0 cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors sm:px-5"
                  >
                    <span className="text-muted-foreground shrink-0">
                      {open ? (
                        <ChevronDown className="size-4" strokeWidth={1.75} />
                      ) : (
                        <ChevronRight className="size-4" strokeWidth={1.75} />
                      )}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-sans text-[13.5px] font-semibold tracking-tight tabular-nums">
                          {d.day}
                        </span>
                        <Badge tone={badge.tone} className="h-[18px] px-1.5 text-[10.5px]">
                          {badge.label}
                        </Badge>
                        <span className="text-muted-foreground text-xs whitespace-nowrap">
                          {fmtInt(d.accounts.length)} 个账号
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]">
                        <div
                          className={cn(
                            'h-full rounded-full transition-[width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
                            d.daysLeft <= 1
                              ? 'bg-[#FF453A]'
                              : d.daysLeft <= 7
                                ? 'bg-[#FF9F0A]'
                                : 'bg-[#0071E3] dark:bg-[#0A84FF]',
                          )}
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-sans text-[15px] font-semibold tracking-tight tabular-nums">
                      {fmtInt(d.total)}
                    </div>
                  </button>

                  {open && (
                    <div className="bg-muted/25 border-t px-4 py-2.5 sm:px-5">
                      <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                        {d.accounts.map((acc) => (
                          <div
                            key={`${acc.realm}:${acc.uid}`}
                            className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-black/[0.05] bg-white px-3 py-2 text-xs dark:border-white/[0.06] dark:bg-[#141418]"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex min-w-0 items-baseline gap-1.5" title={acc.note ? `${acc.note} (${acc.nickname})` : acc.nickname}>
                                <span className="truncate font-medium">{acc.note || acc.nickname}</span>
                                {acc.note && acc.nickname && acc.note !== acc.nickname && (
                                  <span className="text-muted-foreground max-w-20 shrink-0 truncate text-[11px] font-normal">
                                    {acc.nickname}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                                <span className="truncate">{providerName(acc.provider)}</span>
                                <span className="shrink-0">·</span>
                                <span className="shrink-0">{acc.realm === 'global' ? '国际版' : '国内版'}</span>
                              </div>
                              <div className="text-muted-foreground truncate font-mono text-[10.5px]" title={acc.uid}>
                                {acc.uid}
                              </div>
                            </div>
                            <div className="shrink-0 text-right font-sans text-[13px] font-semibold tabular-nums">
                              {fmtInt(acc.amount)}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>
    </div>
  )
}
