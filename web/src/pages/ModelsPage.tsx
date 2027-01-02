import {
  AlertCircle,
  ArrowUpDown,
  Boxes,
  ChevronDown,
  ChevronRight,
  Copy,
  FlaskConical,
  Info,
  Layers,
  List,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { Fragment, useCallback, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AggregateOrderCard } from '@/components/AggregateOrderCard'
import { PageHeader } from '@/components/layout/PageHeader'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Empty, Progress, ProviderAvatar, Segmented, Skeleton } from '@/components/ui/misc'
import { Table, TableSkeleton, TD, TH, THead, TR } from '@/components/ui/table'
import {
  type GatewayModel,
  buildProviderUnitRates,
  estimatePer100M,
  isAggregate,
  isFreeModel,
  priceOf,
  probeModel,
  useModelCatalog,
  useModelCostEstimates,
  useProbeCache,
} from '@/lib/models'
import { useProviders } from '@/lib/queries'
import { navigateToPlayground } from '@/lib/router'
import { cn, fmtInt } from '@/lib/utils'

type Price = 'all' | 'free'
type ViewMode = 'grouped' | 'flat'

export async function copyText(text: string, ok = '已复制') {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(ok)
  } catch {
    toast.error('复制失败，请手动选择复制')
  }
}

function OwnerIcon({ id, name }: { id: string; name: string }) {
  if (id === 'aggregate') {
    return (
      <span className="bg-primary/12 text-primary inline-flex size-6 shrink-0 items-center justify-center rounded-lg">
        <Sparkles className="size-3.5" strokeWidth={1.75} />
      </span>
    )
  }
  if (id === 'unified') {
    return (
      <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-lg bg-black/[0.06] text-foreground dark:bg-white/[0.1]">
        <Layers className="size-3.5" strokeWidth={1.75} />
      </span>
    )
  }
  return <ProviderAvatar id={id} name={name} size="sm" />
}

export function ModelsPage() {
  const catalog = useModelCatalog()
  const costEst = useModelCostEstimates()
  const providers = useProviders()
  const { cache, clear } = useProbeCache()
  const [q, setQ] = useState('')
  const [price, setPrice] = useState<Price>('all')
  const [owner, setOwner] = useState('')
  const [viewMode, setViewMode] = useState<ViewMode>('grouped')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [probing, setProbing] = useState<Set<string>>(new Set())
  const [batch, setBatch] = useState<{ done: number; total: number } | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [orderOpen, setOrderOpen] = useState(false)
  const stop = useRef(false)

  const names = useMemo(() => {
    const m = new Map<string, string>([
      ['aggregate', '聚合路由'],
      ['unified', '统一别名'],
      ['web', '联网工具'],
      ['audio', '混元语音'],
    ])
    for (const p of providers.data?.providers ?? []) m.set(p.id, p.name)
    return m
  }, [providers.data])
  const nameOf = useCallback((id: string) => names.get(id) ?? id, [names])

  const providerRank = useMemo(() => {
    const m = new Map<string, number>([
      ['aggregate', -2],
      ['unified', -1],
    ])
    ;(providers.data?.providers ?? []).forEach((p, idx) => m.set(p.id, idx))
    return m
  }, [providers.data])

  const all = useMemo(() => catalog.data?.models ?? [], [catalog.data])
  const providerUnitRates = useMemo(
    () => buildProviderUnitRates(all, costEst.data?.models),
    [all, costEst.data],
  )

  /** 按当前关键词与资费筛选统计每个供应商的模型数（供顶部供应商分类胶囊展示）。 */
  const ownerTabs = useMemo(() => {
    const kw = q.trim().toLowerCase()
    const stats = new Map<string, { id: string; name: string; total: number; filtered: number; free: number }>()
    for (const m of all) {
      const id = m.owned_by || 'unknown'
      const cur = stats.get(id) ?? {
        id,
        name: nameOf(id),
        total: 0,
        filtered: 0,
        free: 0,
      }
      const free = isFreeModel(m, cache[m.id])
      cur.total += 1
      if (free) cur.free += 1
      const matchPrice = price === 'all' || free
      const matchQuery =
        !kw ||
        m.id.toLowerCase().includes(kw) ||
        (m.name ?? '').toLowerCase().includes(kw) ||
        cur.name.toLowerCase().includes(kw)
      if (matchPrice && matchQuery) cur.filtered += 1
      stats.set(id, cur)
    }
    return [...stats.values()].sort((a, b) => {
      const ra = providerRank.get(a.id) ?? 999
      const rb = providerRank.get(b.id) ?? 999
      if (ra !== rb) return ra - rb
      if (b.total !== a.total) return b.total - a.total
      return a.name.localeCompare(b.name)
    })
  }, [all, nameOf, providerRank, price, q, cache])

  const rows = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return all.filter((m) => {
      if (owner && m.owned_by !== owner) return false
      if (price !== 'all' && !isFreeModel(m, cache[m.id])) return false
      if (!kw) return true
      return (
        m.id.toLowerCase().includes(kw) ||
        (m.name ?? '').toLowerCase().includes(kw) ||
        nameOf(m.owned_by).toLowerCase().includes(kw)
      )
    })
  }, [all, owner, price, q, cache, nameOf])

  const grouped = useMemo(() => {
    if (viewMode !== 'grouped' || owner !== '') return null
    const buckets = new Map<string, GatewayModel[]>()
    for (const m of rows) {
      const id = m.owned_by || 'unknown'
      const list = buckets.get(id)
      if (list) list.push(m)
      else buckets.set(id, [m])
    }
    return [...buckets.entries()]
      .sort(([ka, la], [kb, lb]) => {
        const ra = providerRank.get(ka) ?? 999
        const rb = providerRank.get(kb) ?? 999
        if (ra !== rb) return ra - rb
        if (lb.length !== la.length) return lb.length - la.length
        return ka.localeCompare(kb)
      })
      .map(([id, items]) => ({
        id,
        name: nameOf(id),
        items,
        freeCount: items.filter((m) => isFreeModel(m, cache[m.id])).length,
      }))
  }, [viewMode, owner, rows, providerRank, nameOf, cache])

  const showOwnerCol = !grouped
  const totalCols = showOwnerCol ? 5 : 4

  const toggleGroup = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const freeCount = all.filter((m) => isFreeModel(m, cache[m.id])).length
  const probeTargets = rows.filter((m) => !isAggregate(m.id))
  const cachedCount = Object.keys(cache).length

  const probeOne = async (m: GatewayModel) => {
    setProbing((s) => new Set(s).add(m.id))
    const r = await probeModel(m)
    setProbing((s) => {
      const n = new Set(s)
      n.delete(m.id)
      return n
    })
    return r
  }

  const runBatch = async () => {
    setConfirm(false)
    stop.current = false
    const list = probeTargets
    setBatch({ done: 0, total: list.length })
    let free = 0
    let failed = 0
    let i = 0
    for (const m of list) {
      if (stop.current) break
      const r = await probeOne(m)
      if (!r.ok) failed++
      else if (r.isFree) free++
      setBatch({ done: ++i, total: list.length })
    }
    setBatch(null)
    toast.success(stop.current ? `已停止，检测了 ${i} 个` : `检测完成：${i} 个模型`, { description: `免费 ${free} 个 · 不可用 ${failed} 个` })
  }

  const getModelRowMeta = (m: GatewayModel) => {
    const p = priceOf(m, cache[m.id])
    const agg = isAggregate(m.id)
    const est = agg
      ? undefined
      : estimatePer100M(
          {
            provider: m.owned_by,
            modelId: m.id.includes('/') ? m.id.slice(m.id.indexOf('/') + 1) : m.id,
            isFree: m.isFree,
            priceFactor: m.priceFactor,
          },
          cache[m.id],
          costEst.data?.models,
          providerUnitRates,
        )
    const busy = probing.has(m.id)
    return { p, agg, est, busy }
  }

  /** 手机端 (<640px) 紧凑双层行：上方显示模型 ID 与渠道名，下方展示资费预估与顺手连体操作组。 */
  const renderMobileModelItem = (m: GatewayModel) => {
    const { p, agg, est, busy } = getModelRowMeta(m)
    return (
      <div
        key={m.id}
        className="min-w-0 space-y-2 px-3.5 py-3 transition-colors hover:bg-black/[0.015] dark:hover:bg-white/[0.02]"
      >
        <button
          type="button"
          className="group block w-full min-w-0 cursor-pointer text-left"
          onClick={() => copyText(m.id, `已复制 ${m.id}`)}
          title="点击复制模型 ID"
        >
          <div className="min-w-0 truncate font-mono text-[12.5px] leading-snug font-medium group-hover:underline" title={m.id}>
            {m.id}
          </div>
          {m.name && m.name !== m.id && (
            <div className="text-muted-foreground mt-0.5 text-xs leading-snug break-words">{m.name}</div>
          )}
        </button>

        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {showOwnerCol && (
              <span className="inline-flex max-w-[150px] items-center gap-1 rounded-md border border-black/[0.06] bg-black/[0.03] px-1.5 py-0.5 text-[11px] font-medium text-foreground/85 dark:border-white/[0.08] dark:bg-white/[0.05]">
                <span className="min-w-0 truncate" title={nameOf(m.owned_by)}>{nameOf(m.owned_by)}</span>
              </span>
            )}
            {p ? (
              <Badge tone={p.tone} title={p.title} className="h-5 px-2 text-[11px]">
                {p.label}
              </Badge>
            ) : (
              <span className="text-muted-foreground text-xs">—</span>
            )}
            {m.pricing_period && (
              <Badge
                tone={m.pricing_period.period === 'offpeak' ? 'success' : 'warning'}
                title={`${m.pricing_period.label} · ${m.pricing_period.schedule}`}
                className="h-5 px-1.5 text-[10px]"
              >
                {m.pricing_period.badge}
              </Badge>
            )}
            {m.free_window && (
              <Badge tone="neutral" title={m.free_window.hint} className="h-5 px-1.5 text-[10px]">
                {m.free_window.label}
              </Badge>
            )}
            {agg ? (
              <span className="text-muted-foreground text-[11px]">随渠道</span>
            ) : est ? (
              <span
                className={cn(
                  'font-sans text-[11px] tabular-nums',
                  est.source === 'free' ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground',
                )}
                title={est.title}
              >
                1亿: {est.label}
                {est.sublabel ? ` · ${est.sublabel}` : ''}
              </span>
            ) : null}
          </div>

          <div className="ml-auto inline-flex shrink-0 divide-x divide-black/[0.08] overflow-hidden rounded-lg border border-black/[0.08] bg-white shadow-2xs dark:divide-white/[0.1] dark:border-white/[0.1] dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => navigateToPlayground(m.id)}
              aria-label={`试聊 ${m.id}`}
              title="在对话试炼场测试该模型"
              className="text-foreground/90 inline-flex h-8 cursor-pointer items-center gap-1 px-2.5 text-xs font-medium transition-colors hover:bg-black/[0.04] active:scale-[0.98] dark:hover:bg-white/[0.06]"
            >
              <MessageSquare className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>试聊</span>
            </button>
            {!agg && !catalog.data?.fallback && (
              <button
                type="button"
                disabled={busy || !!batch}
                onClick={() => probeOne(m)}
                aria-label={`检测 ${m.id} 资费`}
                title="发一次 1 token 请求，看实际扣多少积分"
                className="text-muted-foreground hover:text-foreground inline-flex h-8 cursor-pointer items-center gap-1 px-2 text-xs font-medium transition-colors hover:bg-black/[0.04] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 dark:hover:bg-white/[0.06]"
              >
                {busy ? (
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.75} />
                ) : (
                  <FlaskConical className="size-3.5 shrink-0" strokeWidth={1.75} />
                )}
                <span>测费</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => copyText(m.id, `已复制 ${m.id}`)}
              aria-label={`复制模型 ID ${m.id}`}
              title="复制模型 ID"
              className="text-muted-foreground hover:text-foreground inline-flex size-8 cursor-pointer items-center justify-center transition-colors hover:bg-black/[0.04] active:scale-[0.98] dark:hover:bg-white/[0.06]"
            >
              <Copy className="size-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>
      </div>
    )
  }

  /** 平板/桌面端 (>=640px) 高密度表格行：长模型 ID 悬停可查看全文，窄平板模式同步附带渠道标签。 */
  const renderModelRow = (m: GatewayModel) => {
    const { p, agg, est, busy } = getModelRowMeta(m)
    return (
      <TR key={m.id}>
        <TD className="min-w-[220px] max-w-sm">
          <button
            type="button"
            className="group block max-w-full min-w-0 cursor-pointer text-left"
            onClick={() => copyText(m.id, `已复制 ${m.id}`)}
            title="点击复制模型 ID"
          >
            <div className="min-w-0 truncate font-mono text-[12.5px] leading-snug font-medium group-hover:underline" title={m.id}>
              {m.id}
            </div>
            {((m.name && m.name !== m.id) || showOwnerCol) && (
              <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-1.5 text-xs">
                {showOwnerCol && (
                  <span className="rounded bg-black/[0.04] px-1.5 py-0.5 text-[11px] font-medium text-foreground/80 md:hidden dark:bg-white/[0.06]">
                    {nameOf(m.owned_by)}
                  </span>
                )}
                {m.name && m.name !== m.id && <span className="min-w-0 whitespace-normal break-words">{m.name}</span>}
              </div>
            )}
          </button>
        </TD>
        {showOwnerCol && (
          <TD className="text-muted-foreground hidden max-w-48 truncate whitespace-nowrap md:table-cell" title={nameOf(m.owned_by)}>{nameOf(m.owned_by)}</TD>
        )}
        <TD className="whitespace-nowrap">
          <div className="flex flex-wrap items-center gap-1">
            {p ? (
              <Badge tone={p.tone} title={p.title}>
                {p.label}
              </Badge>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
            {m.pricing_period && (
              <Badge
                tone={m.pricing_period.period === 'offpeak' ? 'success' : 'warning'}
                title={`${m.pricing_period.label} · ${m.pricing_period.schedule}`}
              >
                {m.pricing_period.badge}
              </Badge>
            )}
            {m.free_window && (
              <Badge tone="neutral" title={m.free_window.hint}>
                {m.free_window.label}
              </Badge>
            )}
          </div>
        </TD>
        <TD className="whitespace-nowrap">
          {agg ? (
            <span className="text-muted-foreground text-xs">随渠道</span>
          ) : est ? (
            <div className="flex items-center gap-1.5" title={est.title}>
              <span
                className={cn(
                  'font-sans text-xs font-medium tabular-nums',
                  est.tone === 'success'
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : est.tone === 'warning'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-foreground/85',
                )}
              >
                {est.label}
              </span>
              {est.sublabel && (
                <span className="text-muted-foreground inline-flex items-center gap-1 rounded bg-black/[0.04] px-1.5 py-0.5 text-[10px] dark:bg-white/[0.06]">
                  {est.source === 'measured' && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#30D158]" aria-hidden />
                  )}
                  {est.sublabel}
                </span>
              )}
            </div>
          ) : (
            <span
              className="text-muted-foreground cursor-help"
              title="上游未下发倍率且暂无单模型扣分记录，产生真实扣分后会自动校准"
            >
              —
            </span>
          )}
        </TD>
        <TD className="whitespace-nowrap">
          <div className="flex items-center justify-end gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => navigateToPlayground(m.id)}
              aria-label={`试聊 ${m.id}`}
              title="在对话试炼场测试该模型"
            >
              <MessageSquare strokeWidth={1.75} />
              <span>试聊</span>
            </Button>
            {!agg && !catalog.data?.fallback && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                disabled={busy || !!batch}
                onClick={() => probeOne(m)}
                aria-label={`检测 ${m.id} 资费`}
                title="发一次 1 token 请求，看实际扣多少积分"
              >
                {busy ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <FlaskConical strokeWidth={1.75} />}
                <span className="hidden lg:inline">测资费</span>
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => copyText(m.id, `已复制 ${m.id}`)}
              aria-label={`复制模型 ID ${m.id}`}
              title="复制模型 ID"
            >
              <Copy strokeWidth={1.75} />
            </Button>
          </div>
        </TD>
      </TR>
    )
  }

  return (
    <>
      <PageHeader
        title="模型"
        description="网关对外提供的模型目录，按供应商分类展示；点击模型 ID 即可复制，或点击「试聊」在试炼场验证。"
        actions={
          <>
            {cachedCount > 0 && !batch && (
              <Button variant="ghost" size="sm" className="sm:h-9 sm:px-3.5" onClick={() => (clear(), toast.success('已清除检测结果'))}>
                <Trash2 strokeWidth={1.75} /> 清除检测结果
              </Button>
            )}
            {batch ? (
              <Button variant="outline" size="sm" className="sm:h-9 sm:px-3.5" onClick={() => (stop.current = true)}>
                <Square strokeWidth={1.75} /> 停止（{batch.done}/{batch.total}）
              </Button>
            ) : (
              <Button size="sm" className="sm:h-9 sm:px-4" onClick={() => setConfirm(true)} disabled={!probeTargets.length || catalog.data?.fallback}>
                <FlaskConical strokeWidth={1.75} /> 检测资费
              </Button>
            )}
          </>
        }
      />

      {catalog.data?.fallback && (
        <div className="border-primary/25 bg-primary/[0.05] mb-4 flex min-w-0 items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px] leading-relaxed break-words">
          <Info className="text-primary mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0">网关还没拉到任何上游模型（账号未就绪，或上游暂时不可达），下面是内置的已知模型清单，仅供参考。添加可用账号后会显示真实列表。</span>
        </div>
      )}
      {!!catalog.data?.errors.length && !catalog.data.fallback && (
        <div className="bg-warning/10 text-warning mb-4 min-w-0 rounded-xl px-4 py-3 text-[13px] leading-relaxed break-words">
          有 {catalog.data.errors.length} 家拉取模型失败：
          {catalog.data.errors.map((e) => `${nameOf(e.provider)}（${e.error}）`).join('；')}
        </div>
      )}
      {batch && (
        <div className="mb-4 min-w-0 rounded-xl border px-4 py-3">
          <div className="mb-2 flex items-center justify-between gap-2 text-[13px]">
            <span className="flex min-w-0 items-center gap-2 font-medium">
              <Loader2 className="size-4 shrink-0 animate-spin" strokeWidth={1.75} />
              <span className="truncate">正在逐个检测资费…</span>
            </span>
            <span className="text-muted-foreground tabular shrink-0 font-sans tabular-nums">
              {batch.done} / {batch.total}
            </span>
          </div>
          <Progress value={(batch.done / Math.max(batch.total, 1)) * 100} />
        </div>
      )}

      <Card className="min-w-0 overflow-hidden">
        {/* 第一层：搜索 + 免费/全部 + 分组/列表视图切换 */}
        <div className="flex min-w-0 flex-col gap-2.5 border-b px-3.5 py-3 sm:flex-row sm:items-center sm:gap-2 sm:px-4">
          <div className="relative min-w-0 flex-1">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" strokeWidth={1.75} />
            <Input
              type="search"
              autoComplete="off"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="搜索模型 ID / 名称 / 供应商"
              aria-label="搜索模型"
              className="h-9 pr-7 pl-8 text-[16px] sm:h-8 sm:text-[13px]"
            />
            {q && (
              <button
                type="button"
                onClick={() => setQ('')}
                aria-label="清空模型搜索词"
                className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-1"
              >
                <X className="size-3.5" strokeWidth={1.75} />
              </button>
            )}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Segmented<Price>
              value={price}
              onChange={setPrice}
              className="h-8 [&_button]:h-6 [&_button]:text-xs"
              options={[
                { value: 'all', label: '全部' },
                { value: 'free', label: `免费 ${freeCount}` },
              ]}
            />
            {ownerTabs.length > 1 && !owner && (
              <Segmented<ViewMode>
                value={viewMode}
                onChange={setViewMode}
                className="h-8 [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
                options={[
                  {
                    value: 'grouped',
                    label: (
                      <>
                        <Layers strokeWidth={1.75} />
                        <span>分组</span>
                      </>
                    ),
                  },
                  {
                    value: 'flat',
                    label: (
                      <>
                        <List strokeWidth={1.75} />
                        <span>列表</span>
                      </>
                    ),
                  },
                ]}
              />
            )}
          </div>
        </div>

        {/* 第二层：供应商分类胶囊栏（flex-wrap 自然换行 + no-scrollbar，严禁在 Windows 露出原生灰滚动条） */}
        {ownerTabs.length > 0 && (
          <div
            className="no-scrollbar flex min-w-0 flex-wrap items-center gap-1.5 border-b border-black/[0.05] bg-black/[0.015] px-3.5 py-2.5 sm:px-4 dark:border-white/[0.06] dark:bg-white/[0.015]"
            role="tablist"
            aria-label="按供应商筛选模型"
          >
            <button
              type="button"
              role="tab"
              aria-selected={owner === ''}
              onClick={() => setOwner('')}
              className={cn(
                'focus-visible:ring-ring/40 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,color,border-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none focus-visible:ring-[3px] active:scale-[0.98]',
                owner === ''
                  ? 'border-black/[0.12] bg-[#1D1D1F] text-white shadow-xs dark:border-white/[0.16] dark:bg-zinc-100 dark:text-[#09090B]'
                  : 'border-transparent bg-black/[0.04] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground dark:bg-white/[0.05] dark:hover:bg-white/[0.09]',
              )}
            >
              <span>全部供应商</span>
              <span className={cn('font-sans text-[11px] tabular-nums', owner === '' ? 'opacity-80' : 'text-muted-foreground')}>
                {ownerTabs.reduce((s, t) => s + t.filtered, 0)}
              </span>
            </button>
            {ownerTabs.map((tab) => {
              const active = owner === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setOwner(active ? '' : tab.id)}
                  className={cn(
                    'focus-visible:ring-ring/40 inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,color,border-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none focus-visible:ring-[3px] active:scale-[0.98]',
                    active
                      ? 'border-black/[0.12] bg-[#1D1D1F] text-white shadow-xs dark:border-white/[0.16] dark:bg-zinc-100 dark:text-[#09090B]'
                      : 'border-transparent bg-black/[0.04] text-foreground/85 hover:bg-black/[0.07] hover:text-foreground dark:bg-white/[0.05] dark:hover:bg-white/[0.09]',
                    !active && tab.filtered === 0 && 'opacity-45',
                  )}
                  title={`${tab.name}：共 ${tab.total} 个模型${tab.free > 0 ? `，免费 ${tab.free} 个` : ''}`}
                >
                  <span className="truncate">{tab.name}</span>
                  <span className={cn('font-sans text-[11px] tabular-nums', active ? 'opacity-80' : 'text-muted-foreground')}>
                    {tab.filtered}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* 分组模式下提供快捷全部展开/折叠栏 */}
        {grouped && grouped.length > 1 && (
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-black/[0.05] px-3.5 py-1.5 text-xs sm:px-4 dark:border-white/[0.06]">
            <span className="text-muted-foreground font-sans tabular-nums">已按 {grouped.length} 个供应商分类展示</span>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer py-0.5 font-medium transition-colors"
              onClick={() => {
                const allCollapsed = grouped.every((g) => collapsed.has(g.id))
                setCollapsed(allCollapsed ? new Set() : new Set(grouped.map((g) => g.id)))
              }}
            >
              {grouped.every((g) => collapsed.has(g.id)) ? '全部展开' : '全部折叠'}
            </button>
          </div>
        )}

        {catalog.isLoading ? (
          <>
            <div className="divide-y divide-black/[0.06] sm:hidden dark:divide-white/[0.07]" aria-busy="true" aria-label="模型列表加载中…">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="space-y-2 px-3.5 py-3">
                  <Skeleton className="h-4 w-48 max-w-full" />
                  <div className="flex items-center justify-between gap-2">
                    <Skeleton className="h-5 w-20 rounded-full" />
                    <Skeleton className="h-7 w-28 rounded-lg" />
                  </div>
                </div>
              ))}
            </div>
            <div className="hidden sm:block">
              <TableSkeleton
                sticky
                headerClassName="border-t-0"
                rows={8}
                columns={[
                  { header: '模型', className: 'w-full', lines: 2, skeletonWidth: 'w-56', secondaryWidth: 'w-32' },
                  { header: '资费', skeletonWidth: 'w-14', barClassName: 'h-5 rounded-full' },
                  { header: '1亿 Token 预估', skeletonWidth: 'w-20' },
                  { header: '操作', align: 'right', className: 'w-px', skeletonWidth: 'w-28' },
                ]}
              />
            </div>
          </>
        ) : catalog.isError ? (
          <Empty
            icon={<AlertCircle className="text-danger" strokeWidth={1.75} />}
            title="模型目录加载失败"
            action={
              <Button variant="outline" size="sm" onClick={() => catalog.refetch()} disabled={catalog.isFetching}>
                <RefreshCw className={cn(catalog.isFetching && 'animate-spin')} strokeWidth={1.75} />
                重试加载
              </Button>
            }
          >
            {catalog.error instanceof Error ? catalog.error.message : '无法获取模型目录，请检查网关与上游状态后重试。'}
          </Empty>
        ) : !rows.length ? (
          <Empty
            icon={<Boxes strokeWidth={1.75} />}
            title={all.length ? '没有匹配的模型' : '暂无模型'}
            action={
              all.length ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setQ('')
                    setPrice('all')
                    setOwner('')
                  }}
                >
                  重置筛选条件
                </Button>
              ) : undefined
            }
          >
            {all.length ? '换个关键词或筛选条件试试。' : '添加账号后，各家可用模型会出现在这里。'}
          </Empty>
        ) : (
          <>
            {/* 移动端 (<640px) 专属双层卡片行列表：长模型 ID 100% 完整可读，操作按钮触控顺手 */}
            <div className="min-w-0 sm:hidden">
              {grouped ? (
                <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                  {grouped.map((g) => {
                    const isCollapsed = collapsed.has(g.id)
                    return (
                      <div key={`mgrp-mob:${g.id}`} className="min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 bg-black/[0.025] px-3.5 py-2.5 dark:bg-white/[0.03]">
                          <button
                            type="button"
                            onClick={() => toggleGroup(g.id)}
                            className="group/mgrp flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                            aria-expanded={!isCollapsed}
                          >
                            {isCollapsed ? (
                              <ChevronRight className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                            ) : (
                              <ChevronDown className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                            )}
                            <OwnerIcon id={g.id} name={g.name} />
                            <span className="min-w-0 truncate text-[13px] font-semibold group-hover/mgrp:underline">
                              {g.name}
                            </span>
                            <span className="shrink-0 rounded-full border border-black/[0.06] bg-white/80 px-2 py-0.5 font-sans text-[11px] font-medium tabular-nums dark:border-white/[0.08] dark:bg-white/[0.06]">
                              {fmtInt(g.items.length)}
                            </span>
                            {g.freeCount > 0 && (
                              <Badge tone="success" className="h-5 px-2 font-sans text-[10.5px] tabular-nums">
                                免费 {fmtInt(g.freeCount)}
                              </Badge>
                            )}
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            {g.id === 'aggregate' && (
                              <button
                                type="button"
                                onClick={() => setOrderOpen(true)}
                                className="text-foreground/85 hover:text-foreground focus-visible:ring-ring/40 inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-black/[0.08] bg-white px-2 text-xs font-medium shadow-xs transition-[background-color,color,transform] duration-150 outline-none hover:bg-black/[0.02] focus-visible:ring-[2px] active:scale-[0.98] dark:border-white/[0.1] dark:bg-zinc-900 dark:hover:bg-white/[0.06]"
                              >
                                <ArrowUpDown className="size-3.5" strokeWidth={1.75} />
                                <span>排序</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setOwner(g.id)}
                              className="text-muted-foreground hover:text-foreground inline-flex h-7 shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 text-xs font-medium transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                            >
                              <span>仅看</span>
                              <ChevronRight className="size-3.5" strokeWidth={1.75} />
                            </button>
                          </div>
                        </div>
                        {!isCollapsed && (
                          <div className="divide-y divide-black/[0.05] border-t border-black/[0.05] dark:divide-white/[0.06] dark:border-white/[0.06]">
                            {g.items.map(renderMobileModelItem)}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="divide-y divide-black/[0.06] dark:divide-white/[0.07]">
                  {rows.map(renderMobileModelItem)}
                </div>
              )}
            </div>

            {/* 平板/桌面端 (>=640px) 一体化高密度表格 */}
            <Table containerClassName="hidden max-h-[calc(100dvh-260px)] overflow-y-auto sm:block">
              <THead sticky className="border-t-0">
                <tr>
                  <TH className="w-full">模型</TH>
                  {showOwnerCol && <TH className="hidden md:table-cell">供应商</TH>}
                  <TH>资费</TH>
                  <TH className="whitespace-nowrap">1亿 Token 预估</TH>
                  <TH className="w-px text-right">操作</TH>
                </tr>
              </THead>
              <tbody>
                {grouped
                  ? grouped.map((g) => {
                      const isCollapsed = collapsed.has(g.id)
                      return (
                        <Fragment key={`mgrp:${g.id}`}>
                          <tr className="border-b border-black/[0.06] bg-black/[0.025] dark:border-white/[0.07] dark:bg-white/[0.03]">
                            <td colSpan={totalCols} className="px-4 py-2 align-middle whitespace-nowrap">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => toggleGroup(g.id)}
                                  className="group/mgrp flex min-w-0 cursor-pointer items-center gap-2 text-left"
                                  aria-expanded={!isCollapsed}
                                >
                                  {isCollapsed ? (
                                    <ChevronRight className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                                  ) : (
                                    <ChevronDown className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                                  )}
                                  <OwnerIcon id={g.id} name={g.name} />
                                  <span className="max-w-56 truncate text-[13px] font-semibold group-hover/mgrp:underline" title={g.name}>{g.name}</span>
                                  <span className="rounded-full border border-black/[0.06] bg-white/80 px-2 py-0.5 font-sans text-[11px] font-medium tabular-nums dark:border-white/[0.08] dark:bg-white/[0.06]">
                                    {fmtInt(g.items.length)} 个模型
                                  </span>
                                  {g.freeCount > 0 && (
                                    <Badge tone="success" className="font-sans tabular-nums">
                                      免费 {fmtInt(g.freeCount)}
                                    </Badge>
                                  )}
                                </button>
                                <div className="flex items-center gap-1">
                                  {g.id === 'aggregate' && (
                                    <button
                                      type="button"
                                      onClick={() => setOrderOpen(true)}
                                      className="text-foreground/85 hover:text-foreground focus-visible:ring-ring/40 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-black/[0.08] bg-white px-2 py-1 text-xs font-medium shadow-xs transition-[background-color,color,transform] duration-150 outline-none hover:bg-black/[0.02] focus-visible:ring-[2px] active:scale-[0.98] dark:border-white/[0.1] dark:bg-zinc-900 dark:hover:bg-white/[0.06]"
                                    >
                                      <ArrowUpDown className="size-3.5" strokeWidth={1.75} />
                                      <span>自定义排序</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => setOwner(g.id)}
                                    className="text-muted-foreground hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                                  >
                                    <span>仅看此家</span>
                                    <ChevronRight className="size-3.5" strokeWidth={1.75} />
                                  </button>
                                </div>
                              </div>
                            </td>
                          </tr>
                          {!isCollapsed && g.items.map(renderModelRow)}
                        </Fragment>
                      )
                    })
                  : rows.map(renderModelRow)}
              </tbody>
            </Table>
          </>
        )}
        {!!all.length && (
          <div className="text-muted-foreground border-t px-4 py-3 font-sans text-xs leading-relaxed break-words tabular-nums sm:px-5">
            共 {fmtInt(all.length)} 个模型（{fmtInt(ownerTabs.length)} 个分类），当前显示 {fmtInt(rows.length)} 个
            {catalog.data?.disabledCount ? `；另有 ${fmtInt(catalog.data.disabledCount)} 个已在供应商详情里关闭` : ''}
            {cachedCount ? `；已检测 ${fmtInt(cachedCount)} 个` : ''}
          </div>
        )}
      </Card>

      <Dialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`检测 ${probeTargets.length} 个模型的资费？`}
        description="会对每个模型真实发送一次 1 token 的请求，根据上游返回的扣费判断是否免费。"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              取消
            </Button>
            <Button onClick={runBatch}>开始检测</Button>
          </>
        }
      >
        <ul className="text-muted-foreground list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed">
          <li>只检测当前筛选出的模型（聚合条目跳过），逐个进行，可随时停止。</li>
          <li>计费模型会消耗极少量积分；结果保存在本浏览器，可随时清除。</li>
        </ul>
      </Dialog>

      <Dialog
        open={orderOpen}
        onOpenChange={setOrderOpen}
        className="max-w-2xl"
        title="自定义聚合路由排序"
        description="调整 aggregate 模型在各渠道间的调用优先级，支持免费优先、拖拽与置顶，保存后双分片即时生效。"
      >
        <AggregateOrderCard embedded onSaved={() => setOrderOpen(false)} />
      </Dialog>
    </>
  )
}
