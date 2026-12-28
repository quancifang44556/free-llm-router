import { Calendar, ChevronLeft, ChevronRight, Coins, Flame, RefreshCw, TrendingUp } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { StatCard } from '@/components/StatCard'
import { UsageAreaChart } from '@/components/UsageCharts'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Empty, Progress, Segmented, Skeleton } from '@/components/ui/misc'
import { Table, TD, TH, THead, TR } from '@/components/ui/table'
import { currentCstDate, useAccounts, useDailyCredits } from '@/lib/queries'
import { pct } from '@/lib/utils'

/** 积分格式化：保留最多 2 位小数，避免把 0.11 这类小额扣费四舍五入成 0。 */
function fmtCredits(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
}

const QUICK_DATES = [
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
] as const

export function CreditsDailyPanel() {
  const [date, setDate] = useState<string>(() => currentCstDate())
  const [today, setToday] = useState(() => currentCstDate())
  const prevTodayRef = useRef(today)
  const [groupBy, setGroupBy] = useState<'model' | 'account'>('model')
  const yesterday = useMemo(() => {
    const base = Date.parse(`${today}T00:00:00+08:00`)
    return Number.isFinite(base)
      ? new Date(base - 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10)
      : currentCstDate(-1)
  }, [today])

  // 每 60 秒检测 UTC+8 是否跨午夜；跨日后若用户正停留在旧的「今天」，自动推进到新的一天
  useEffect(() => {
    const timer = window.setInterval(() => {
      const next = currentCstDate()
      setToday((prev) => (next === prev ? prev : next))
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [])
  useEffect(() => {
    const prev = prevTodayRef.current
    if (prev === today) return
    prevTodayRef.current = today
    setDate((d) => (d === prev ? today : d))
  }, [today])

  const data = useDailyCredits(date)
  const accounts = useAccounts()
  const d = data.data
  const isToday = date === today
  const isYesterday = date === yesterday

  const nickOf = (uid: string) => accounts.data?.find((a) => a.uid === uid)?.nickname

  const accountProvider = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of accounts.data ?? []) m.set(a.uid, a.provider)
    return m
  }, [accounts.data])

  const shiftDay = (delta: number) => {
    const base = Date.parse(`${date}T00:00:00+08:00`)
    if (!Number.isFinite(base)) return
    const next = new Date(base + delta * 86_400_000 + 8 * 3_600_000).toISOString().slice(0, 10)
    setDate(next > today ? today : next)
  }

  const loggedTotal = useMemo(
    () => (d ? Math.round(d.byModel.reduce((s, r) => s + r.credits, 0) * 1e6) / 1e6 : 0),
    [d],
  )
  const totalRequests = useMemo(() => (d ? d.byModel.reduce((s, r) => s + r.requests, 0) : 0), [d])
  const trendTotal = useMemo(
    () => (d ? Math.round(d.trend.reduce((s, t) => s + t.credits, 0) * 1e6) / 1e6 : 0),
    [d],
  )

  const trendSeries = useMemo(
    () =>
      (d?.trend ?? []).map((t) => ({
        label: t.day.slice(5).replace('-', '/'),
        tokens: t.credits,
      })),
    [d],
  )

  const accountMax = d ? Math.max(0, ...d.byAccount.map((r) => Math.max(r.credits, r.snapshotBurned ?? 0))) : 0

  return (
    <div className="min-w-0 space-y-4">
      {/* 日期与分组控制栏 */}
      <Card className="p-3.5 sm:p-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Segmented<'today' | 'yesterday' | 'custom'>
              value={isToday ? 'today' : isYesterday ? 'yesterday' : 'custom'}
              onChange={(v) => {
                if (v === 'today') setDate(today)
                else if (v === 'yesterday') setDate(yesterday)
              }}
              options={QUICK_DATES.map((q) => ({ value: q.value as 'today' | 'yesterday', label: q.label }))}
            />
            <div className="flex min-w-0 items-center gap-1">
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="前一天"
                onClick={() => shiftDay(-1)}
                title="查看前一天"
              >
                <ChevronLeft className="size-4" strokeWidth={1.75} />
              </Button>
              <div className="relative flex min-w-0 items-center">
                <Calendar className="text-muted-foreground pointer-events-none absolute left-2.5 size-3.5" strokeWidth={1.75} />
                <Input
                  type="date"
                  aria-label="统计日期（北京时间 UTC+8）"
                  value={date}
                  max={today}
                  onChange={(e) => {
                    const v = e.target.value
                    if (/^\d{4}-\d{2}-\d{2}$/.test(v) && v <= today) setDate(v)
                  }}
                  className="h-8 w-[152px] pl-8 text-xs font-medium tabular-nums"
                />
              </div>
              <Button
                variant="outline"
                size="icon-sm"
                aria-label="后一天"
                disabled={date >= today}
                onClick={() => shiftDay(1)}
                title="查看后一天"
              >
                <ChevronRight className="size-4" strokeWidth={1.75} />
              </Button>
            </div>
          </div>

          <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
            <span>时区 UTC+8（北京时间）· 数据近 1 分钟自动刷新</span>
            <Button
              size="sm"
              onClick={() => void data.refetch()}
              disabled={data.isFetching}
              aria-label="刷新积分数据"
            >
              <RefreshCw className={data.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} strokeWidth={1.75} />
              <span>刷新</span>
            </Button>
          </div>
        </div>
      </Card>

      {/* 4 张核心指标卡 */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 sm:gap-3 lg:grid-cols-4">
        <StatCard
          label={`当日实测扣费${isToday ? '（今日至今）' : ''}`}
          value={d ? fmtCredits(loggedTotal) : '--'}
          sub={d ? `${totalRequests.toLocaleString('zh-CN')} 笔已回传扣费记录` : '逐笔上游 usage.credit 汇总'}
          icon={Coins}
          tone="primary"
          loading={!d}
        />
        <StatCard
          label="余额快照观测消耗"
          value={d ? fmtCredits(d.deltas.totalBurned) : '--'}
          sub="余额下降段累计（已排除过期清零）"
          icon={Flame}
          tone="warning"
          loading={!d}
        />
        <StatCard
          label="签到与入账观测"
          value={d ? fmtCredits(d.deltas.totalGained) : '--'}
          sub="余额上升段累计（未与扣分混算）"
          icon={TrendingUp}
          tone="success"
          loading={!d}
        />
        <StatCard
          label="账户积分净变动"
          value={d ? `${d.deltas.totalNetDelta > 0 ? '+' : ''}${fmtCredits(d.deltas.totalNetDelta)}` : '--'}
          sub="入账观测 − 余额下降观测"
          icon={Coins}
          tone="neutral"
          loading={!d}
        />
      </div>

      {/* 近 7 日积分消耗趋势 */}
      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex-wrap gap-2">
          <div className="min-w-0">
            <CardTitle>近 7 日实测积分消耗趋势</CardTitle>
            <CardDescription>截至所选日期的近 7 个自然日逐笔扣分汇总（UTC+8）</CardDescription>
          </div>
          <div className="text-right">
            <div className="font-sans text-lg font-semibold tracking-tight tabular-nums">{fmtCredits(trendTotal)} 分</div>
            <div className="text-muted-foreground text-[11px] tabular-nums">当日 {fmtCredits(loggedTotal)}</div>
          </div>
        </CardHeader>
        <div className="h-44 px-2 pb-3">
          {!d ? (
            <Skeleton className="mx-3 h-full" />
          ) : (
            <UsageAreaChart
              data={trendSeries}
              valueLabel="消耗积分"
              ariaLabel="近 7 日积分消耗面积图"
              formatValue={fmtCredits}
            />
          )}
        </div>
      </Card>

      {/* 按模型 / 按账号一体化数据表 */}
      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex-wrap gap-2">
          <div className="min-w-0">
            <CardTitle>{date} 积分消耗明细</CardTitle>
            <CardDescription>
              {groupBy === 'model'
                ? '按模型聚合上游返回的真实扣费（上游未回传扣费字段的渠道不会虚报）'
                : '左侧实测扣费来自逐笔请求，右侧快照消耗/入账来自账户余额差分，两者口径互补'}
            </CardDescription>
          </div>
          <Segmented<'model' | 'account'>
            value={groupBy}
            onChange={setGroupBy}
            options={[
              { value: 'model', label: '按模型' },
              { value: 'account', label: '按账号' },
            ]}
          />
        </CardHeader>

        {!d ? (
          <div className="space-y-2 px-5 pb-5">
            {Array.from({ length: 5 }, (_, i) => (
              <Skeleton key={i} className="h-9" />
            ))}
          </div>
        ) : groupBy === 'model' ? (
          d.byModel.length === 0 ? (
            <Empty title="这一天还没有实测积分扣费记录">
              可能当天未调用模型，或所调用渠道未在响应中回传 usage.credit。可切到「按账号」查看余额快照变动。
            </Empty>
          ) : (
            <Table>
              <THead>
                <tr>
                  <TH>模型</TH>
                  <TH className="w-[24%]">占比</TH>
                  <TH className="text-right">消耗积分</TH>
                  <TH className="text-right">请求数</TH>
                  <TH className="hidden text-right sm:table-cell">Token 数</TH>
                </tr>
              </THead>
              <tbody>
                {d.byModel.map((r) => (
                  <TR key={r.model}>
                    <TD className="max-w-[240px]">
                      <div className="truncate font-mono text-[12.5px]" title={r.model}>
                        {r.model}
                      </div>
                    </TD>
                    <TD>
                      <div className="flex items-center gap-2">
                        <Progress value={loggedTotal > 0 ? pct(r.credits, loggedTotal) : 0} />
                        <span className="text-muted-foreground w-10 text-right font-sans text-xs tabular-nums">
                          {loggedTotal > 0 ? pct(r.credits, loggedTotal).toFixed(0) : '0'}%
                        </span>
                      </div>
                    </TD>
                    <TD className="text-right font-sans font-semibold tabular-nums">{fmtCredits(r.credits)}</TD>
                    <TD className="text-muted-foreground text-right font-sans tabular-nums">{r.requests}</TD>
                    <TD className="text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                      {(r.inputTokens + r.outputTokens).toLocaleString('zh-CN')}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )
        ) : d.byAccount.length === 0 ? (
          <Empty title="这一天没有账号积分变动记录">产生对话或余额刷新后，这里会展示每个账号的扣分与签到入账情况。</Empty>
        ) : (
          <Table>
            <THead>
              <tr>
                <TH>账号</TH>
                <TH className="w-[18%]">对比</TH>
                <TH className="text-right">实测扣费</TH>
                <TH className="text-right">快照消耗</TH>
                <TH className="hidden text-right sm:table-cell">入账/返还</TH>
                <TH className="text-right">净变动</TH>
              </tr>
            </THead>
            <tbody>
              {d.byAccount.map((r) => {
                const burned = r.snapshotBurned ?? 0
                const gained = r.snapshotGained ?? 0
                const net = r.snapshotNetDelta ?? 0
                return (
                  <TR key={r.uid}>
                    <TD className="max-w-[200px]">
                      <div className="truncate font-medium" title={nickOf(r.uid) ?? r.uid}>
                        {nickOf(r.uid) ?? r.uid}
                      </div>
                      <div className="text-muted-foreground truncate font-mono text-[11px]" title={r.uid}>
                        {accountProvider.get(r.uid) ? `${accountProvider.get(r.uid)} · ` : ''}
                        {r.uid}
                      </div>
                    </TD>
                    <TD>
                      <Progress value={accountMax > 0 ? (Math.max(r.credits, burned) / accountMax) * 100 : 0} />
                    </TD>
                    <TD className="text-right font-sans font-semibold tabular-nums">{fmtCredits(r.credits)}</TD>
                    <TD className="text-right font-sans tabular-nums">{fmtCredits(burned)}</TD>
                    <TD className="text-[#1D8338] hidden text-right font-sans tabular-nums sm:table-cell dark:text-[#30D158]">
                      {gained > 0 ? `+${fmtCredits(gained)}` : '0'}
                    </TD>
                    <TD className="text-muted-foreground text-right font-sans tabular-nums">
                      {net > 0 ? `+${fmtCredits(net)}` : fmtCredits(net)}
                    </TD>
                  </TR>
                )
              })}
            </tbody>
          </Table>
        )}

        <div className="text-muted-foreground border-t border-black/[0.05] px-4 py-3 text-xs leading-relaxed break-words dark:border-white/[0.06]">
          <p>
            <strong>口径说明：</strong>
            「实测扣费」按每笔请求上游返回的 <code className="font-mono text-[11px]">usage.credit</code>（兼容{' '}
            <code className="font-mono text-[11px]">credits</code>）实时累加，精确到模型且<strong>不会被签到加分抵消</strong>，自本功能上线后产生的请求开始记录并保留 30 天；部分不回传该字段的渠道此处为 0 属正常。
          </p>
          <p className="mt-1">
            「快照消耗 / 入账」来自系统每小时整点（及手动/签到后）查询的真实账户余额差分，覆盖你在其它客户端产生的消耗；跨到期时间的限时积分包自然过期清零不计入消耗。若同一采样间隔内同时发生聊天扣分与签到入账，余额净变化会互相抵消，因此「入账」代表观测到的余额上升段合计，不等同于签到任务面值总额。
          </p>
        </div>
      </Card>
    </div>
  )
}
