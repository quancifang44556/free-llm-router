import { Activity, AlertCircle, ArrowDownToLine, ArrowUpFromLine, BarChart3, CircleAlert, Clock, Coins, RefreshCw } from 'lucide-react'
import { startTransition, useMemo, useState, ViewTransition } from 'react'
import { PageHeader } from '@/components/layout/PageHeader'
import { OfficialCostHero } from '@/components/OfficialCostHero'
import { StatCard } from '@/components/StatCard'
import { UsageAreaChart, UsageBarChart } from '@/components/UsageCharts'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, Progress, Segmented, Skeleton } from '@/components/ui/misc'
import { Table, TableSkeleton, TD, TH, THead, TR } from '@/components/ui/table'
import { readLocal, writeLocal } from '@/lib/local-storage'
import { useAccounts, useUsage } from '@/lib/queries'
import type { UsageRow } from '@/lib/types'
import { useOfficialCostPreferences } from '@/lib/useOfficialCostPreferences'
import { cn, fmtCompact, fmtInt, fmtMs, pct } from '@/lib/utils'
import { CreditsDailyPanel } from './CreditsDailyPanel'
import { ExpirySchedulePanel } from './ExpirySchedulePanel'

const RANGES = [
  { value: '1', label: '今日' },
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: '0', label: '全部' },
] as const
type RangeValue = (typeof RANGES)[number]['value']
type ViewMode = 'tokens' | 'credits' | 'expiry'

export function UsagePage() {
  const prefs = useOfficialCostPreferences()
  const [view, setView] = useState<ViewMode>(() => {
    const saved = readLocal('wb_usage_view')
    return saved === 'tokens' || saved === 'expiry' ? saved : 'credits'
  })
  const [range, setRange] = useState<RangeValue>(() => {
    const saved = readLocal('wb_usage_range')
    return RANGES.find(r => r.value === saved)?.value ?? '7'
  })
  const days = Number(range)
  const usage = useUsage(days)
  const accounts = useAccounts()
  const u = usage.data
  const costRows = useMemo(() => u?.byModel.map(({ model, input, cached, output }) => ({
    model, inputTokens: input, cachedTokens: cached, outputTokens: output,
  })), [u])
  const nick = (uid: string) => {
    const a = accounts.data?.find((x) => x.uid === uid)
    if (!a) return undefined
    if (a.note) return a.nickname ? `${a.note} (${a.nickname})` : a.note
    return a.nickname
  }

  const series =
    days === 1
      ? (u?.byHour ?? []).map((r) => ({
          label: r.hour.slice(0, 5),
          ok: r.count - r.failed,
          failed: r.failed,
          tokens: r.input + r.output,
        }))
      : (u?.byDay ?? []).map((r) => ({
          label: r.day.slice(5).replace('-', '/'),
          ok: r.count - r.failed,
          failed: r.failed,
          tokens: r.input + r.output,
        }))

  const totalTokens = (u?.inputTokens ?? 0) + (u?.outputTokens ?? 0)

  return (
    <>
      <PageHeader
        title="用量与积分"
        description={
          view === 'credits'
            ? '多周期积分与模型账本（UTC+8）：支持按日/周/月/全部下钻查看实测扣费、快照差分、Token 与请求明细。'
            : view === 'expiry'
              ? '按 UTC+8 自然日展示未来 7 天 / 30 天 / 全部限时积分包的到期分布与对应账号明细。'
              : '经网关转发的全部请求可靠性指标。汇总按天保留 90 天，明细保留最近 500 条。'
        }
        actions={
          <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
            <Segmented<ViewMode>
              value={view}
              onChange={(v) => {
                writeLocal('wb_usage_view', v)
                startTransition(() => setView(v))
              }}
              options={[
                { value: 'credits', label: '积分与模型账本' },
                { value: 'expiry', label: '过期日历' },
                { value: 'tokens', label: '请求可靠性' },
              ]}
            />
            {view === 'tokens' && (
              <Segmented<RangeValue>
                value={range}
                onChange={(v) => {
                  writeLocal('wb_usage_range', v)
                  setRange(v)
                }}
                className="h-auto min-h-8 max-w-full flex-wrap"
                options={[...RANGES]}
              />
            )}
          </div>
        }
      />

      <ViewTransition key={view} enter="vt-fade" exit="vt-fade" default="none">
        <div className="min-w-0">
          {view === 'credits' ? (
            <CreditsDailyPanel prefs={prefs} />
          ) : view === 'expiry' ? (
            <ExpirySchedulePanel />
          ) : usage.isError ? (
            <Card className="min-w-0 overflow-hidden">
              <Empty
                icon={<AlertCircle className="text-danger" strokeWidth={1.75} />}
                title="用量数据加载失败"
                action={
                  <Button variant="outline" size="sm" onClick={() => usage.refetch()} disabled={usage.isFetching}>
                    <RefreshCw className={cn(usage.isFetching && 'animate-spin')} strokeWidth={1.75} />
                    重试加载
                  </Button>
                }
              >
                {usage.error instanceof Error ? usage.error.message : '无法读取请求可靠性统计，请稍后重试。'}
              </Empty>
            </Card>
          ) : (
            <>

      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard
          label="请求数"
          value={fmtInt(u?.total ?? 0)}
          icon={Activity}
          tone="primary"
          loading={!u}
          sub={u ? `成功率 ${pct(u.ok, u.total).toFixed(1)}%` : ''}
        />
        <StatCard
          label="失败"
          value={fmtInt(u?.failed ?? 0)}
          icon={CircleAlert}
          tone={u?.failed ? 'danger' : 'neutral'}
          loading={!u}
          sub="含上游报错与超时"
        />
        <StatCard
          label="输入 Token"
          value={fmtCompact(u?.inputTokens ?? 0)}
          icon={ArrowDownToLine}
          loading={!u}
          sub={u ? fmtInt(u.inputTokens) : ''}
        />
        <StatCard
          label="输出 Token"
          value={fmtCompact(u?.outputTokens ?? 0)}
          icon={ArrowUpFromLine}
          loading={!u}
          sub={u ? fmtInt(u.outputTokens) : ''}
        />
        <StatCard
          label="合计 Token"
          value={fmtCompact(totalTokens)}
          icon={Coins}
          tone="success"
          loading={!u}
          sub={u ? fmtInt(totalTokens) : ''}
        />
        <StatCard
          label="平均耗时"
          value={fmtMs(u?.avgMs ?? 0)}
          icon={Clock}
          loading={!u}
          sub="首包到结束"
        />
      </div>

      <div className="mt-4">
        <OfficialCostHero rows={costRows} prefs={prefs} />
      </div>

      {/* `min-w-0`：Grid 子项默认 min-width:auto，内部宽内容（图表/表格）会把整页顶出视口。 */}
      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Card className="min-w-0 overflow-hidden xl:col-span-2">
          <CardHeader className="flex-wrap gap-2">
            <div className="min-w-0">
              <CardTitle>请求趋势</CardTitle>
              <CardDescription>{days === 1 ? '今日按小时' : '按天'}，成功与失败分开堆叠</CardDescription>
            </div>
            <div className="text-muted-foreground flex flex-wrap items-center gap-3 text-xs">
              <span className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="bg-chart-1 size-2 shrink-0 rounded-sm" />
                成功
              </span>
              <span className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="bg-danger size-2 shrink-0 rounded-sm" />
                失败
              </span>
            </div>
          </CardHeader>
          <div className="h-64 px-2 pb-4 sm:h-72">
            {!u ? (
              <Skeleton className="mx-3 h-full" />
            ) : series.length === 0 ? (
              <Empty icon={<BarChart3 strokeWidth={1.75} />} title="这个时间段还没有请求">
                发起调用或切换更长的时间范围查看趋势分布。
              </Empty>
            ) : (
              <UsageBarChart data={series} />
            )}
          </div>
        </Card>

        <Card className="min-w-0 overflow-hidden">
          <CardHeader className="flex-wrap gap-2">
            <div className="min-w-0">
              <CardTitle>Token 消耗</CardTitle>
              <CardDescription>输入 + 输出</CardDescription>
            </div>
            <div className="tabular text-right font-sans text-lg font-semibold tracking-tight tabular-nums">
              {u ? fmtCompact(totalTokens) : '—'}
            </div>
          </CardHeader>
          <div className="h-40 px-2">
            {!u ? (
              <Skeleton className="mx-3 h-full" />
            ) : series.length > 0 ? (
              <UsageAreaChart data={series} />
            ) : (
              <div className="text-muted-foreground flex h-full items-center justify-center text-xs">暂无趋势数据</div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3 px-4 pt-2 pb-5 sm:px-5">
            <Split label="输入" value={u?.inputTokens ?? 0} total={totalTokens} />
            <Split label="输出" value={u?.outputTokens ?? 0} total={totalTokens} />
          </div>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <RankCard
          title="按模型"
          rows={u?.byModel.map((r) => ({ ...r, key: r.model, name: r.model })) ?? []}
          total={u?.total ?? 0}
          loading={!u}
          mono
        />
        <RankCard
          title="按账号"
          rows={
            u?.byAccount.map((r) => ({
              ...r,
              key: r.uid,
              name: nick(r.uid) ?? r.uid,
              sub: r.uid,
            })) ?? []
          }
          total={u?.total ?? 0}
          loading={!u}
        />
      </div>
            </>
          )}
        </div>
      </ViewTransition>
    </>
  )
}

function Split({ label, value, total }: { label: number | string; value: number; total: number }) {
  return (
    <div className="bg-muted/60 min-w-0 rounded-lg px-3 py-2.5">
      <div className="text-muted-foreground truncate text-xs">{label}</div>
      <div className="tabular mt-0.5 truncate font-sans font-semibold tracking-tight tabular-nums">
        {fmtCompact(value)}{' '}
        <span className="text-muted-foreground font-sans text-xs font-normal tabular-nums">
          {pct(value, total).toFixed(0)}%
        </span>
      </div>
    </div>
  )
}

function RankCard({
  title,
  rows,
  total,
  loading,
  mono,
  className,
}: {
  title: string
  rows: (UsageRow & { key: string; name: string; sub?: string })[]
  total: number
  loading?: boolean
  mono?: boolean
  className?: string
}) {
  return (
    /*
      `overflow-hidden` 让卡片自己成为溢出边界的最后一道墙（2026-11-07）。

      手机上这张卡 `width=390` 但 `right=406` —— 表格的 min-content（610px）
      虽然被外层 `overflow-x-auto` 接住，卡片却仍按表格宽度撑开了 16px。
      加上 `overflow-hidden` 后卡片严格等于栅格列宽，横向滚动只发生在表格内部。
    */
    <Card className={`min-w-0 overflow-hidden ${className ?? ''}`}>
      <CardHeader>
        <div>
          <CardTitle>{title}</CardTitle>
          <CardDescription>按请求数排序，前 8 名</CardDescription>
        </div>
      </CardHeader>
      {loading ? (
        <TableSkeleton
          rows={5}
          columns={[
            { header: title.replace('按', ''), lines: mono ? 1 : 2, skeletonWidth: 'w-32', secondaryWidth: 'w-24' },
            { header: '占比', className: 'w-[38%]', skeletonWidth: 'w-full' },
            { header: '请求', align: 'right', skeletonWidth: 'w-10' },
            { header: 'Token', align: 'right', className: 'hidden sm:table-cell', skeletonWidth: 'w-14' },
            { header: '失败', align: 'right', skeletonWidth: 'w-8' },
          ]}
        />
      ) : rows.length === 0 ? (
        <Empty icon={<Activity strokeWidth={1.75} />} title="暂无排行数据" className="py-10">
          当前时间段内还没有可统计的调用记录。
        </Empty>
      ) : (
        <Table>
          <THead>
            <tr>
              <TH>{title.replace('按', '')}</TH>
              <TH className="w-[38%]">占比</TH>
              <TH className="text-right">请求</TH>
              <TH className="hidden text-right sm:table-cell">Token</TH>
              <TH className="text-right">失败</TH>
            </tr>
          </THead>
          <tbody>
            {rows.slice(0, 8).map((r) => (
              <TR key={r.key}>
                <TD className="max-w-48">
                  <div className={mono ? 'truncate font-mono text-[12.5px]' : 'truncate font-medium'} title={r.name}>{r.name}</div>
                  {r.sub && <div className="text-muted-foreground truncate font-mono text-[11px]" title={r.sub}>{r.sub}</div>}
                </TD>
                <TD>
                  <div className="flex items-center gap-2">
                    <Progress value={pct(r.count, total)} />
                    <span className="tabular text-muted-foreground w-10 text-right font-sans text-xs tabular-nums">
                      {pct(r.count, total).toFixed(0)}%
                    </span>
                  </div>
                </TD>
                <TD className="tabular text-right font-sans font-medium tabular-nums">{fmtInt(r.count)}</TD>
                <TD className="tabular text-muted-foreground hidden text-right font-sans tabular-nums sm:table-cell">
                  {fmtCompact(r.input + r.output)}
                </TD>
                <TD
                  className={
                    r.failed
                      ? 'tabular text-danger text-right font-sans tabular-nums'
                      : 'tabular text-muted-foreground text-right font-sans tabular-nums'
                  }
                >
                  {r.failed}
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  )
}
