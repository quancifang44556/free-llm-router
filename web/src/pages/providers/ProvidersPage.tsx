import {
  AlertCircle,
  ArrowUpDown,
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  GripVertical,
  HelpCircle,
  Layers,
  List,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Power,
  RefreshCw,
  Search,
  Shield,
  Snowflake,
  Sparkles,
  Star,
  Timer,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { PageHeader } from '@/components/layout/PageHeader'
import { PIN_META, PinBadge } from '@/components/PinBadge'
import { StatCardCompact as StatCard } from '@/components/StatCard'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Input, Switch } from '@/components/ui/input'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/menu'
import { Empty, ProviderAvatar, Segmented, Skeleton } from '@/components/ui/misc'
import { Table, TableSkeleton, TD, TH, THead, TR } from '@/components/ui/table'
import {
  useAccountSafety,
  useClearCooldowns,
  useProbeAccount,
  useSaveAccountSafety,
  useSetProviderOrder,
} from '@/lib/config'
import {
  fetchAccountInventorySnapshot,
  pinModeOf,
  useAccounts,
  useBatchRefreshBalance,
  useBatchToggleAccounts,
  usePins,
  usePool,
  useProviders,
  useRefreshBalance,
  useRemoveAccount,
  useSetAccountNote,
  useSetPin,
  useToggleAccount,
} from '@/lib/queries'
import { toast } from 'sonner'
import {
  accountStatus,
  effectiveAvailableCredits,
  effectiveExpiringCredits,
  fmtRemaining,
  isExpiringAlreadyExpired,
  isStandardCreditAccount,
  recoveryText,
  STATUS_META,
  type AccountStatus,
} from '@/lib/status'
import type { Account, PinMode, Provider, Realm } from '@/lib/types'
import { cn, fmtInt, fmtRelative } from '@/lib/utils'
import { AddAccountDialog } from './AddAccountDialog'
import { DeviceTokenBanner } from './DeviceTokenSection'
import type { SheetTab } from './ProviderSheet'

const ProviderSheet = lazy(() => import('./ProviderSheet').then((m) => ({ default: m.ProviderSheet })))

/** 按供应商给出易懂的余额口径说明，避免用户看到 0 积分或 — 时误以为登录失败。 */
export function providerBalanceHint(provider: Provider | undefined): string {
  if (provider && !provider.capabilities.balance) {
    return (provider.capabilities.balanceBlockedReason || '该供应商未提供在线余额查询接口，不影响正常调用对话。').replace(/\*\*/g, '')
  }
  const id = provider?.id ?? ''
  if (id === 'zcode') {
    return 'ZCode 余额按可用 Token 额度统计；生效套餐与活动免费额度卡明细可点进供应商抽屉查看。'
  }
  if (id === 'qoder' || id === 'qodercn') {
    return 'Qoder 按套餐与赠送积分计费：未开通对应套餐或赠送积分用完时会显示 0（部分模型可能触发 112 套餐限制），登录本身仍是有效的；可点「刷新余额」同步最新数值。'
  }
  if (id === 'minimax') {
    return 'MiniMax 余额统计来自可用积分包：当前无生效积分包或刚登录尚未同步时会显示 0，可点「刷新余额」立即查询。'
  }
  if (id === 'buddy' || id === 'workbuddy') {
    return 'Buddy 余额包含签到/任务赠送的周期积分与永久积分；刚登录或刚领奖后可点「刷新余额」立即同步。'
  }
  if (id === 'gemini') {
    return 'Gemini 静态 API Key 模式不提供在线余额接口，仅 OAuth 模式支持查询余额；0 或未刷新不影响正常调用。'
  }
  if (id === 'opencode' || id === 'modelscope') {
    return '该供应商免费或按速率限额提供服务，余额显示 0 或未查询属正常现象，不影响正常调用。'
  }
  if (id === 'qwenwork' || id === 'qwenwork-intl') {
    return 'QwenWork 余额来自 account-context 与 wallets（每日/月度/长期积分池），点击「刷新余额」同步最新数值与到期时间。'
  }
  if (id === 'comate') {
    return 'Baidu Comate 对话仅需 License；查余额需在凭据 JSON 中附带百度网页 Cookie（含 BDUSS），不影响正常对话。'
  }
  if (id === 'catpaw') {
    return '妙手 CatPaw 余额为当前可用积分（含下期刷新时间），可点「刷新余额」同步最新积分。'
  }
  if (id === 'astudio') {
    return 'AStudio 包含通用积分与星火积分双池；仅导入 modelBearerToken 时无法查余额，粘贴完整 astron-session.json 即可查余额并每日签到。'
  }
  if (id === 'bailucode') {
    return 'BAILU 网关无按 Key 查余额接口；附带白鹿通行证 Cookie（session）后可查询白鹿编码 Credits / API 平台额度并执行每日签到。'
  }
  return '显示 0 可能表示该账号当前暂无可用积分，或刚登录尚未刷新余额；不同供应商余额口径不同，0 积分不代表登录失败，可点「刷新余额」立即同步。'
}

const GENERAL_CREDITS_GUIDE =
  '0 可能表示该账号当前无可用积分，或刚登录尚未刷新余额；不支持查余额的供应商会显示「—」。各供应商余额口径不同（例如 Qoder 套餐/112 限制、MiniMax 积分包等），0 积分不代表登录失败。'

type Filter = 'all' | 'ok' | 'issue' | 'disabled'
type ViewMode = 'grouped' | 'flat'

export function ProvidersPage() {
  const providers = useProviders()
  const accounts = useAccounts()
  const pool = usePool()
  const pins = usePins()
  const batchBalance = useBatchRefreshBalance()
  const [filter, setFilter] = useState<Filter>('all')
  const [selectedProvider, setSelectedProvider] = useState('')
  const [viewMode, setViewMode] = useState<ViewMode>('grouped')
  const [q, setQ] = useState('')
  const [openProvider, setOpenProvider] = useState<Provider | null>(null)
  const [sheetTab, setSheetTab] = useState<SheetTab>('accounts')
  const openSheet = (p: Provider, tab: SheetTab = 'accounts') => {
    setSheetTab(tab)
    setOpenProvider(p)
  }
  const [adding, setAdding] = useState(false)
  const [showEmpty, setShowEmpty] = useState(false)
  const [exporting, setExporting] = useState(false)

  const handleExportInventory = async () => {
    setExporting(true)
    try {
      const snapshot = await fetchAccountInventorySnapshot()
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json; charset=utf-8' })
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      const day = new Date().toISOString().slice(0, 10)
      a.href = objectUrl
      a.download = `flr-accounts-inventory-${day}.json`
      a.click()
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)
      toast.success(`已导出 ${snapshot.totalAccounts} 个账号清单`, {
        description: '出于安全设计不含明文令牌；完整迁移请同步备份 data/ 与 CREDENTIAL_KEY。',
      })
    } catch (e) {
      toast.error('导出账号清单失败', { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setExporting(false)
    }
  }

  const byProvider = useMemo(() => {
    const m = new Map<string, Account[]>()
    for (const a of accounts.data ?? []) {
      const list = m.get(a.provider)
      if (list) list.push(a)
      else m.set(a.provider, [a])
    }
    return m
  }, [accounts.data])

  const providerMap = useMemo(
    () => new Map((providers.data?.providers ?? []).map((p) => [p.id, p])),
    [providers.data],
  )
  const providerName = useCallback((id: string) => providerMap.get(id)?.name ?? id, [providerMap])

  const customOrder = (providers.data?.order?.length ?? 0) > 0
  const providerOrderIndex = useMemo(() => {
    const m = new Map<string, number>()
    ;(providers.data?.providers ?? []).forEach((p, idx) => m.set(p.id, idx))
    return m
  }, [providers.data])

  const matchesStatusAndQuery = useCallback((a: Account, kw: string, s: AccountStatus): boolean => {
    if (filter === 'ok' && s !== 'ok') return false
    // 注意：「有问题」必须覆盖全部非正常态（含需重登与额度耗尽），且不混同于手动停用
    if (
      filter === 'issue' &&
      !(
        s === 'cooling' ||
        s === 'credit_exhausted' ||
        s === 'breaker' ||
        s === 'model' ||
        s === 'degraded' ||
        s === 'restricted' ||
        s === 'relogin'
      )
    )
      return false
    if (filter === 'disabled' && s !== 'disabled') return false
    return !kw || `${a.note ?? ''} ${a.nickname} ${a.uid} ${a.provider} ${providerName(a.provider)}`.toLowerCase().includes(kw)
  }, [filter, providerName])

  /** 按当前状态与搜索词统计每个供应商的账号分布（供分类胶囊展示）。 */
  const { providerTabs, filteredAccounts } = useMemo(() => {
    const filteredAccounts: Account[] = []
    const now = Date.now()
    const kw = q.trim().toLowerCase()
    const stats = new Map<string, { id: string; name: string; total: number; filtered: number; ok: number }>()
    for (const a of accounts.data ?? []) {
      const cur = stats.get(a.provider) ?? {
        id: a.provider,
        name: providerName(a.provider),
        total: 0,
        filtered: 0,
        ok: 0,
      }
      cur.total += 1
      const status = accountStatus(a, now)
      if (status === 'ok') cur.ok += 1
      if (matchesStatusAndQuery(a, kw, status)) {
        cur.filtered += 1
        filteredAccounts.push(a)
      }
      stats.set(a.provider, cur)
    }
    const providerTabs = [...stats.values()].sort((a, b) => {
      if (customOrder) {
        const ia = providerOrderIndex.get(a.id) ?? 999
        const ib = providerOrderIndex.get(b.id) ?? 999
        if (ia !== ib) return ia - ib
      }
      if (b.total !== a.total) return b.total - a.total
      return a.name.localeCompare(b.name)
    })
    return { providerTabs, filteredAccounts }
  }, [accounts.data, customOrder, providerOrderIndex, matchesStatusAndQuery, providerName, q])

  const providerOrder = useMemo(() => providerTabs.map((t) => t.id), [providerTabs])

  // 若当前选中的供应商已无账号，自动回到「全部」
  useEffect(() => {
    if (selectedProvider && !byProvider.has(selectedProvider)) {
      setSelectedProvider('')
    }
  }, [selectedProvider, byProvider])

  const rows = useMemo(
    () => (selectedProvider ? filteredAccounts.filter((a) => a.provider === selectedProvider) : filteredAccounts),
    [filteredAccounts, selectedProvider],
  )

  const refreshableRows = useMemo(
    () => rows.filter((a) => !a.disabled && providerMap.get(a.provider)?.capabilities.balance !== false),
    [rows, providerMap],
  )

  const c = pool.data
  const [sorting, setSorting] = useState(false)
  const setOrder = useSetProviderOrder()
  // 排过序就按保存的顺序（useProviders 已排好）；从没排过时，账号多的在前
  // 排序模式下列出全部供应商（顺序要完整保存），初始顺序与当前展示一致
  const sortSeed = useMemo(() => {
    const all = providers.data?.providers ?? []
    return customOrder ? all : [...all].sort((a, b) => (byProvider.get(b.id)?.length ?? 0) - (byProvider.get(a.id)?.length ?? 0))
  }, [providers.data, customOrder, byProvider])

  const activeProviders = useMemo(() => sortSeed.filter((p) => byProvider.has(p.id)), [byProvider, sortSeed])
  const withAccounts = activeProviders.length
  const providerList = showEmpty ? sortSeed : activeProviders

  const { totalExpiring, earliestExpiryTs } = useMemo(() => {
    const now = Date.now()
    let total = 0
    let earliest = 0
    for (const a of accounts.data ?? []) {
      // 停用、待重登、非标准 credit 单位及已过期的临时额度不计入「临期积分总计」
      if (a.disabled || a.needsRelogin || !isStandardCreditAccount(a)) continue
      const exp = effectiveExpiringCredits(a, now)
      if (exp <= 0) continue
      total += exp
      const ts = a.creditsEarliestExpiry ?? 0
      if (ts > now) earliest = earliest === 0 ? ts : Math.min(earliest, ts)
    }
    return { totalExpiring: total, earliestExpiryTs: earliest }
  }, [accounts.data])

  return (
    <>
      <PageHeader
        title="供应商与账号"
        description="账号池总览。网关会在这些账号之间自动选号、冷却与容灾。"
        actions={
          <Button onClick={() => setAdding(true)}>
            <Plus strokeWidth={1.75} /> 添加账号
          </Button>
        }
      />

      {/*
        KPI 卡片栅格（2026-11-07 手机端优化）。

        ## 改前的问题
        手机上一行两张卡片、每张带 `sub` 副标题，6 张卡片要滚 **两屏** 才看到账号列表。
        用户打开面板最想看的是「我的账号现在怎么样」，结果全被指标卡挡在下面。

        ## 为什么是 2 列而不是 3 列
        试过 `grid-cols-3`：390px 下每张只有 ~118px，「冷却 / 限流」「临期积分总计」
        这类四字以上标签会被挤成两行，加上大数字反而比 2 列更乱、更高。
        ⇒ 回到 2 列（每张 ~171px，标签单行），靠 **隐藏副标题** 和 **收紧内边距** 省高度。
      */}
      <div className="grid grid-cols-2 gap-2 sm:gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="总账号" value={c?.total ?? 0} icon={Users} tone="primary" loading={!c} sub={`分布在 ${withAccounts} 家供应商`} />
        <StatCard
          label="可用"
          value={c?.healthy ?? 0}
          icon={CheckCircle2}
          tone="success"
          loading={!c}
          sub={c && c.total ? `可用率 ${Math.round((c.healthy / c.total) * 100)}%` : '—'}
          onClick={() => setFilter('ok')}
        />
        <StatCard
          label="冷却 / 限流"
          value={(c?.cooling ?? 0) + (c?.modelExempt ?? 0)}
          icon={Timer}
          tone="warning"
          loading={!c}
          sub="到期后自动恢复"
          onClick={() => setFilter('issue')}
        />
        <StatCard
          label="已停用"
          value={c?.disabled ?? 0}
          icon={Ban}
          tone="danger"
          loading={!c}
          sub="需要手动处理"
          onClick={() => setFilter('disabled')}
        />
        <StatCard
          label="临期积分总计"
          value={fmtInt(totalExpiring)}
          icon={Sparkles}
          tone={totalExpiring > 0 ? 'warning' : 'primary'}
          loading={!accounts.data}
          sub={totalExpiring > 0 && earliestExpiryTs > 0 ? `最早 ${fmtRelative(earliestExpiryTs)}到期` : '无即将过期积分'}
        />
        <StatCard
          className="md:col-span-1 xl:col-span-1"
          label="供应商"
          value={providers.data?.providers.length ?? 0}
          icon={Layers}
          loading={!providers.data}
          sub={`默认：${providerName(providers.data?.default ?? '')}`}
        />
      </div>

      <DeviceTokenBanner
        visible={Boolean(providerMap.has('buddy'))}
        onOpenDetail={() => {
          const buddy = providerMap.get('buddy')
          if (buddy) openSheet(buddy, 'accounts')
        }}
      />

      {(accounts.isError || providers.isError) && (
        <div
          role="alert"
          className="border-danger/25 bg-danger/[0.06] mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-4 py-3 text-[13px]"
        >
          <span className="text-danger flex min-w-0 items-center gap-2 break-words">
            <AlertCircle className="size-4 shrink-0" strokeWidth={1.75} />
            <span>
              {accounts.isError ? '账号列表读取失败' : '供应商配置读取失败'}：
              {((accounts.error ?? providers.error) as Error | null)?.message ?? '请检查网关连接'}
            </span>
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void accounts.refetch()
              void providers.refetch()
              void pool.refetch()
            }}
          >
            <RefreshCw className={cn((accounts.isFetching || providers.isFetching) && 'animate-spin')} strokeWidth={1.75} />
            重试
          </Button>
        </div>
      )}

      {/*
        栅格：账号表占满宽度，供应商卡放到下面一行（2026-11-07 桌面端修复）。

        ## 改前
        `xl:grid-cols-3` + 账号卡 `xl:col-span-2` ⇒ 账号卡只有 742px，
        却要装 7 列表格（账号/供应商/状态/积分/成功失败/最近成功/操作），
        最小内容宽度 969px ⇒ **桌面端必须横向拖动**才能看到「积分」和操作按钮。

        ## 改后
        账号表是这一页的主体，给它整行宽度；供应商卡是导航性质的次要信息，
        在 `xl` 以下本来就排在下面，现在桌面端也一致。
      */}
      <div className="mt-4 grid gap-4">
        {/*
          注意：`min-w-0` 不可省（2026-11-07 手机端横向溢出修复）。

          ## 实测故障
          390px 视口下 `document.scrollWidth` 是 **630px** —— 整页横向可滚 240px。
          逐元素量宽度后定位到：这个 Card 被撑到了 **613px**。

          ## 为什么
          它是 `grid` 的直接子项。CSS Grid 的隐式列默认是 `auto`，
          即 **min-content = 表格最宽内容**（表格 612px）。而子项默认 `min-width:auto`，
          于是 Card 拒绝收缩到比表格窄，`overflow-x-auto` 就没有机会生效
          —— 溢出被推到了最外层，变成整页横向滚动。

          ⇒ `min-w-0` 让子项允许收缩，表格的 `overflow-x-auto` 才真正接管横向滚动
          （用户只在表格区域内横滑，页面本身不横移）。这是 Grid/Flex 的经典陷阱。
        */}
        <Card className="min-w-0 overflow-hidden">
          <CardHeader className="flex-col gap-3 sm:flex-row sm:items-center">
            <div className="min-w-0">
              <CardTitle>账号</CardTitle>
              <CardDescription className="font-sans tabular-nums break-words">
                共 {accounts.data?.length ?? 0} 个
                {selectedProvider ? ` · 当前筛选 ${providerName(selectedProvider)}（${rows.length} 个）` : ` · 分布于 ${providerTabs.length} 家供应商`}
              </CardDescription>
            </div>
            <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
              <div className="relative w-full min-w-0 sm:w-56">
                <Search className="text-muted-foreground absolute top-1/2 left-2.5 size-4 -translate-y-1/2" strokeWidth={1.75} />
                {/*
                  注意：`type="search"` + `autoComplete="off"` 是为了**挡住浏览器自动填充**
                  （2026-11-07 实测故障）。
                */}
                <Input
                  type="search"
                  autoComplete="off"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  aria-label="搜索备注、昵称、UID 或供应商"
                  placeholder="备注 / 昵称 / UID / 供应商"
                  className="h-8 pl-8 text-[16px] sm:text-[13px]"
                />
              </div>
              <Segmented<Filter>
                value={filter}
                onChange={setFilter}
                className="h-auto min-h-8 max-w-full flex-wrap [&_button]:h-6 [&_button]:px-2.5 [&_button]:text-xs"
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'ok', label: '正常' },
                  { value: 'issue', label: '有问题' },
                  { value: 'disabled', label: '停用' },
                ]}
              />
              {providerTabs.length > 1 && !selectedProvider && (
                <Segmented<ViewMode>
                  value={viewMode}
                  onChange={setViewMode}
                  className="h-auto min-h-8 max-w-full flex-wrap [&_button]:h-6 [&_button]:px-2 [&_button]:text-xs"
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
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                disabled={batchBalance.isPending || refreshableRows.length === 0}
                onClick={() => batchBalance.mutate(refreshableRows)}
                title={
                  refreshableRows.length > 0
                    ? `同步当前列表中 ${fmtInt(refreshableRows.length)} 个支持查余额账号的最新积分（不消耗对话配额）`
                    : '当前列表中没有可刷新余额的启用账号'
                }
              >
                <RefreshCw className={cn(batchBalance.isPending && 'animate-spin')} strokeWidth={1.75} />
                {batchBalance.isPending ? '刷新中…' : '刷新余额'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                disabled={exporting || !(accounts.data?.length)}
                onClick={() => void handleExportInventory()}
                title="导出全部账号元数据与凭据状态清单（不含明文访问令牌）"
              >
                {exporting ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Download strokeWidth={1.75} />}
                导出清单
              </Button>
            </div>
          </CardHeader>

          {/* 供应商分类胶囊栏（自然换行，无横向滚动条） */}
          {providerTabs.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-1.5 border-t border-black/[0.05] bg-black/[0.015] px-4 py-2.5 dark:border-white/[0.06] dark:bg-white/[0.015]"
              role="tablist"
              aria-label="按供应商筛选账号"
            >
              <button
                type="button"
                role="tab"
                aria-selected={selectedProvider === ''}
                onClick={() => setSelectedProvider('')}
                className={cn(
                  'focus-visible:ring-ring/40 inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,color,border-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none focus-visible:ring-[3px] active:scale-[0.98]',
                  selectedProvider === ''
                    ? 'border-black/[0.12] bg-[#1D1D1F] text-white shadow-xs dark:border-white/[0.16] dark:bg-zinc-100 dark:text-[#09090B]'
                    : 'border-transparent bg-black/[0.04] text-muted-foreground hover:bg-black/[0.07] hover:text-foreground dark:bg-white/[0.05] dark:hover:bg-white/[0.09]',
                )}
              >
                <span>全部供应商</span>
                <span
                  className={cn(
                    'font-sans text-[11px] tabular-nums',
                    selectedProvider === '' ? 'opacity-80' : 'text-muted-foreground',
                  )}
                >
                  {providerTabs.reduce((s, t) => s + t.filtered, 0)}
                </span>
              </button>
              {providerTabs.map((tab) => {
                const active = selectedProvider === tab.id
                const dotColor = tab.ok === tab.total ? 'bg-[#30D158]' : tab.ok > 0 ? 'bg-[#FF9F0A]' : 'bg-[#FF453A]'
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSelectedProvider(active ? '' : tab.id)}
                    className={cn(
                      'focus-visible:ring-ring/40 inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,color,border-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] outline-none focus-visible:ring-[3px] active:scale-[0.98]',
                      active
                        ? 'border-black/[0.12] bg-[#1D1D1F] text-white shadow-xs dark:border-white/[0.16] dark:bg-zinc-100 dark:text-[#09090B]'
                        : 'border-transparent bg-black/[0.04] text-foreground/85 hover:bg-black/[0.07] hover:text-foreground dark:bg-white/[0.05] dark:hover:bg-white/[0.09]',
                      !active && tab.filtered === 0 && 'opacity-50',
                    )}
                    title={`${tab.name}：${tab.ok}/${tab.total} 可用`}
                  >
                    <span className={cn('w-1.5 h-1.5 shrink-0 rounded-full', dotColor)} />
                    <span className="truncate">{tab.name}</span>
                    <span
                      className={cn(
                        'font-sans text-[11px] tabular-nums',
                        active ? 'opacity-80' : 'text-muted-foreground',
                      )}
                    >
                      {tab.filtered}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          <AccountsTable
            rows={rows}
            loading={accounts.isLoading}
            providerName={providerName}
            query={q}
            hasActiveFilter={Boolean(q.trim() || filter !== 'all' || selectedProvider)}
            onClearFilter={() => {
              setQ('')
              setFilter('all')
              setSelectedProvider('')
            }}
            onAddAccount={() => setAdding(true)}
            groupByProvider={viewMode === 'grouped' && !selectedProvider}
            providerOrder={providerOrder}
            onOpenProvider={(pid) => {
              const p = providers.data?.providers.find((x) => x.id === pid)
              if (p) openSheet(p)
            }}
          />
        </Card>

        {/*
          `self-start` 让供应商卡**贴顶**（2026-11-07 桌面端修留白）。

          改前它是 grid 的标准拉伸项，高度被左侧 741px 的账号表撑着，
          而内容只有两行供应商 ⇒ 卡片下半部分 400px 全是空白。
          改成贴顶后卡片只占自身内容高度，视觉上不再是「未加载完」的样子。
        */}
        <Card className="flex min-w-0 flex-col self-start">
          <CardHeader className="flex-wrap gap-2">
            <div className="min-w-0">
              <CardTitle>供应商</CardTitle>
              <CardDescription className="font-sans tabular-nums">
                {withAccounts} 家有账号 · 共 {providers.data?.providers.length ?? 0} 家
              </CardDescription>
            </div>
            <div className="flex items-center gap-3">
              {!sorting && (
                <button className="text-primary cursor-pointer text-xs font-medium hover:underline" onClick={() => setShowEmpty((v) => !v)}>
                  {showEmpty ? '只看有账号的' : '显示全部'}
                </button>
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={!providers.data}
                onClick={() => setSorting((v) => !v)}
                title="拖动调整供应商的展示顺序（不影响默认供应商与路由）"
              >
                {sorting ? (
                  <>
                    <Check strokeWidth={1.75} /> 完成
                  </>
                ) : (
                  <>
                    <ArrowUpDown strokeWidth={1.75} /> 排序
                  </>
                )}
              </Button>
            </div>
          </CardHeader>
          <div className="min-w-0 flex-1 px-2 pb-2 md:grid md:grid-cols-2 md:content-start xl:grid-cols-3">
            {sorting && providers.data ? (
              <SortableProviders
                items={sortSeed}
                counts={byProvider}
                onCommit={(order) => setOrder.mutate({ order, disabled: providers.data?.disabled ?? [] })}
              />
            ) : providers.isLoading ? (
              Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="flex items-center gap-3 px-3 py-2.5">
                  <Skeleton className="size-9 shrink-0 rounded-lg" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <Skeleton className="h-3.5 w-28" />
                    <Skeleton className="h-3 w-36 max-w-full" />
                  </div>
                </div>
              ))
            ) : (
              providerList.map((p) => {
                const list = byProvider.get(p.id) ?? []
                const ok = list.filter((a) => accountStatus(a) === 'ok').length
                const now = Date.now()
                const sumCredits = list.reduce((s, a) => s + effectiveAvailableCredits(a, now), 0)
                const pin = pins.data?.find((x) => x.provider === p.id)
                const balanceTip = providerBalanceHint(p)
                return (
                  <button
                    key={p.id}
                    onClick={() => openSheet(p)}
                    className="hover:bg-muted/70 group flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-left"
                  >
                    <ProviderAvatar id={p.id} name={p.name} />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-[13.5px] font-medium">{p.name}</span>
                        {providers.data?.disabled?.includes(p.id) && (
                          <Badge tone="danger" className="shrink-0">
                            已停用
                          </Badge>
                        )}
                        {pin && (
                          <span title={`已指定账号：${pin.nickname || pin.uid}（${PIN_META[pin.mode].label}）`} className="text-primary shrink-0">
                            <Pin className="size-3.5" strokeWidth={1.75} />
                          </span>
                        )}
                      </div>
                      <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                        {list.length ? (
                          <>
                            <span className="inline-flex items-center gap-1.5">
                              <span className={cn('w-1.5 h-1.5 shrink-0 rounded-full', ok === list.length ? 'bg-success' : ok ? 'bg-warning' : 'bg-danger')} />
                              <span className="font-sans tabular-nums">
                                {ok}/{list.length} 可用
                              </span>
                            </span>
                            <span className="text-muted-foreground/50">·</span>
                            <span className="font-sans tabular-nums" title={balanceTip}>
                              {!p.capabilities.balance ? '不支持查余额' : sumCredits > 0 ? `${fmtInt(sumCredits)} 积分` : '0 积分'}
                            </span>
                          </>
                        ) : (
                          '暂无账号'
                        )}
                      </div>
                    </div>
                    <HealthBar list={list} />
                    <ChevronRight className="text-muted-foreground/50 group-hover:text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                  </button>
                )
              })
            )}
          </div>
        </Card>
      </div>

      {openProvider && (
        <Suspense fallback={null}>
          <ProviderSheet
            provider={openProvider}
            initialTab={sheetTab}
            accounts={byProvider.get(openProvider.id) ?? []}
            onClose={() => setOpenProvider(null)}
          />
        </Suspense>
      )}
      <AddAccountDialog open={adding} onOpenChange={setAdding} providers={providers.data?.providers ?? []} onLogin={(p) => openSheet(p, 'add')} />
    </>
  )
}

/**
 * 拖动排序（只拖手柄，不拖整行）。
 *
 * 注意：用 Pointer Events 而不是 HTML5 拖放：iOS Safari 不支持普通元素的 HTML5 拖放，
 * 手柄加 `touch-none` 防止手指拖动时页面跟着滚。键盘上用 ↑ / ↓ 调整。
 * 松手（或按键）即保存；排序只影响面板展示，不改默认供应商与路由。
 */
function SortableProviders({ items, counts, onCommit }: { items: Provider[]; counts: Map<string, Account[]>; onCommit: (order: string[]) => void }) {
  const [ids, setIds] = useState(() => items.map((p) => p.id))
  const [drag, setDrag] = useState<string | null>(null)
  const latest = useRef(ids)
  const start = useRef<string[]>(ids)
  const byId = new Map(items.map((p) => [p.id, p]))

  const update = (next: string[]) => {
    latest.current = next
    setIds(next)
  }
  const move = (id: string, to: number) => {
    const cur = latest.current
    const from = cur.indexOf(id)
    if (from < 0 || to < 0 || to >= cur.length || from === to) return false
    const next = [...cur]
    next.splice(from, 1)
    next.splice(to, 0, id)
    update(next)
    return true
  }
  const commitIfChanged = () => {
    if (latest.current.join() !== start.current.join()) onCommit(latest.current)
    start.current = latest.current
  }

  const onDown = (id: string) => (e: PointerEvent<HTMLButtonElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    start.current = latest.current
    setDrag(id)
  }
  const onMove = (e: PointerEvent<HTMLButtonElement>) => {
    if (!drag) return
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-pid]')?.dataset.pid
    if (over && over !== drag) move(drag, latest.current.indexOf(over))
  }
  const onUp = () => {
    if (!drag) return
    setDrag(null)
    commitIfChanged()
  }
  const onKey = (id: string) => (e: KeyboardEvent<HTMLButtonElement>) => {
    const d = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0
    if (!d) return
    e.preventDefault()
    if (move(id, latest.current.indexOf(id) + d)) commitIfChanged()
  }

  return (
    <div>
      <p className="text-muted-foreground px-3 pb-2 text-xs">按住左侧手柄拖动（或聚焦后按 ↑ / ↓），松手即保存。只影响面板展示顺序。</p>
      {ids.map((id) => {
        const p = byId.get(id)
        if (!p) return null
        const n = counts.get(id)?.length ?? 0
        return (
          <div
            key={id}
            data-pid={id}
            className={cn('flex items-center gap-3 rounded-lg px-2 py-2', drag === id ? 'bg-muted ring-primary/40 ring-1' : 'hover:bg-muted/50')}
          >
            <button
              aria-label={`调整「${p.name}」的位置`}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring cursor-grab touch-none rounded p-1 outline-none focus-visible:ring-2 active:cursor-grabbing"
              onPointerDown={onDown(id)}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              onKeyDown={onKey(id)}
            >
              <GripVertical className="size-4" strokeWidth={1.75} />
            </button>
            <ProviderAvatar id={p.id} name={p.name} />
            <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">{p.name}</span>
            <span className="text-muted-foreground shrink-0 font-sans text-xs tabular-nums">{n ? `${n} 个账号` : '暂无账号'}</span>
          </div>
        )
      })}
    </div>
  )
}

/** 迷你健康条：每个账号一格，绿=正常、黄=冷却/限流、红=熔断、灰=停用。 */
function HealthBar({ list }: { list: Account[] }) {
  if (!list.length) return null
  const color: Record<AccountStatus, string> = {
    ok: 'bg-success',
    cooling: 'bg-warning',
    credit_exhausted: 'bg-warning',
    model: 'bg-warning',
    degraded: 'bg-warning',
    relogin: 'bg-warning',
    breaker: 'bg-danger',
    restricted: 'bg-danger',
    disabled: 'bg-muted-foreground/30',
  }
  return (
    <div className="hidden gap-0.5 sm:flex">
      {list.slice(0, 8).map((a) => (
        <span
          key={a.uid}
          className={cn('h-4 w-1.5 rounded-sm', color[accountStatus(a)])}
          title={`${a.nickname}：${STATUS_META[accountStatus(a)].label}`}
        />
      ))}
    </div>
  )
}

export function AccountsTable({
  rows,
  loading,
  providerName,
  compact,
  query,
  hasActiveFilter,
  onClearFilter,
  onAddAccount,
  groupByProvider,
  providerOrder,
  onOpenProvider,
}: {
  rows: Account[]
  loading?: boolean
  providerName?: (id: string) => string
  compact?: boolean
  /**
   * 当前搜索词。
   * 只用于空态提示：浏览器自动填充曾把主密钥塞进搜索框，
   * 空列表时看不出是「搜索词是密钥」还是「账号真没了」。
   */
  query?: string
  hasActiveFilter?: boolean
  onClearFilter?: () => void
  onAddAccount?: () => void
  /** 是否按供应商分组并支持折叠/展开（主账号页默认开启）。 */
  groupByProvider?: boolean
  /** 分组展示顺序（优先按主列表的供应商顺序排列）。 */
  providerOrder?: string[]
  /** 点击分组头右侧「管理」快捷打开该供应商抽屉。 */
  onOpenProvider?: (providerId: string) => void
}) {
  const toggle = useToggleAccount()
  const remove = useRemoveAccount()
  const balance = useRefreshBalance()
  const batchToggle = useBatchToggleAccounts()
  const batchBalance = useBatchRefreshBalance()
  const clearCd = useClearCooldowns()
  const probe = useProbeAccount()
  const pins = usePins()
  const setPin = useSetPin()
  const providers = useProviders()
  const [confirm, setConfirm] = useState<Account | null>(null)
  /** 正在编辑防封设置的账号（null = 弹窗关闭）。 */
  const [safetyFor, setSafetyFor] = useState<Account | null>(null)
  /** 正在查看逐日过期积分明细的账号（null = 弹窗关闭）。 */
  const [expiryFor, setExpiryFor] = useState<Account | null>(null)
  /** 正在编辑持久化备注的账号（null = 弹窗关闭）。 */
  const [noteFor, setNoteFor] = useState<Account | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  /** 点击积分表头 `?` 展开/收起余额口径说明（照顾移动端无法 hover title 的场景）。 */
  const [showCreditsGuide, setShowCreditsGuide] = useState(false)

  const providerMap = useMemo(
    () => new Map((providers.data?.providers ?? []).map((p) => [p.id, p])),
    [providers.data],
  )
  const refreshableRows = useMemo(
    () => rows.filter((a) => !a.disabled && providerMap.get(a.provider)?.capabilities.balance !== false),
    [rows, providerMap],
  )

  const selectable = !compact
  const selectedAccounts = useMemo(
    () => (selectable ? rows.filter((a) => selected.has(`${a.realm}:${a.uid}`)) : []),
    [rows, selectable, selected],
  )
  const allSelected = selectable && rows.length > 0 && selectedAccounts.length === rows.length
  const someSelected = selectable && selectedAccounts.length > 0 && !allSelected

  const grouped = useMemo(() => {
    if (!groupByProvider) return null
    const buckets = new Map<string, Account[]>()
    for (const a of rows) {
      const list = buckets.get(a.provider)
      if (list) list.push(a)
      else buckets.set(a.provider, [a])
    }
    const orderIdx = new Map<string, number>()
    ;(providerOrder ?? []).forEach((id, i) => orderIdx.set(id, i))
    return [...buckets.entries()]
      .sort(([ka, la], [kb, lb]) => {
        const ia = orderIdx.get(ka) ?? 999
        const ib = orderIdx.get(kb) ?? 999
        if (ia !== ib) return ia - ib
        if (lb.length !== la.length) return lb.length - la.length
        return ka.localeCompare(kb)
      })
      .map(([id, items]) => {
        const now = Date.now()
        return {
          id,
          name: providerName ? providerName(id) : id,
          items,
          ok: items.filter((a) => accountStatus(a) === 'ok').length,
          credits: items.reduce((sum, a) => sum + effectiveAvailableCredits(a, now), 0),
        }
      })
  }, [groupByProvider, rows, providerOrder, providerName])

  // 分组视图下已由分组头明确标出供应商，不再重复渲染供应商列，省出横向空间
  const showProviderCol = Boolean(providerName) && !grouped
  const totalCols = (selectable ? 1 : 0) + 1 + (showProviderCol ? 1 : 0) + 1 + 1 + (!compact ? 1 : 0) + 1 + 1

  const toggleGroup = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectGroup = (items: Account[]) => {
    const keys = items.map((a) => `${a.realm}:${a.uid}`)
    const groupAllChecked = keys.length > 0 && keys.every((k) => selected.has(k))
    setSelected((prev) => {
      const next = new Set(prev)
      if (groupAllChecked) {
        for (const k of keys) next.delete(k)
      } else {
        for (const k of keys) next.add(k)
      }
      return next
    })
  }

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelected(new Set())
    } else {
      setSelected(new Set(rows.map((a) => `${a.realm}:${a.uid}`)))
    }
  }

  const toggleSelectOne = (rowKey: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(rowKey)) next.delete(rowKey)
      else next.add(rowKey)
      return next
    })
  }

  const pinTo = (a: Account, mode: PinMode | null) => {
    const s = accountStatus(a)
    const name = providers.data?.providers.find((p) => p.id === a.provider)?.name ?? a.provider
    setPin.mutate({
      account: a,
      mode,
      providerName: name,
      // 指定一个当前不可用的号为「只用它」⇒ 提醒用户：恢复前请求都会报错
      ...(mode === 'only' && s !== 'ok'
        ? {
            warn: `它当前「${STATUS_META[s].label}」，恢复之前 ${name} 的请求都会报错。`,
          }
        : {}),
    })
  }

  if (loading)
    return (
      <TableSkeleton
        sticky={!compact}
        rows={compact ? 4 : 6}
        columns={[
          ...(selectable ? [{ header: '', className: 'w-9 pr-0', skeletonWidth: 'w-4', barClassName: 'h-4 rounded' }] : []),
          { header: '账号', lines: 2, skeletonWidth: 'w-32', secondaryWidth: 'w-40' },
          ...(showProviderCol ? [{ header: '供应商', className: 'hidden md:table-cell', skeletonWidth: 'w-24' }] : []),
          { header: '状态', skeletonWidth: 'w-16', barClassName: 'h-5 rounded-full' },
          { header: '积分', align: 'right', lines: 2, skeletonWidth: 'w-16', secondaryWidth: 'w-20' },
          ...(!compact ? [{ header: '成功 / 失败', align: 'right' as const, className: 'hidden lg:table-cell', skeletonWidth: 'w-14' }] : []),
          { header: '最近成功', className: compact ? 'hidden 2xl:table-cell' : 'hidden sm:table-cell', skeletonWidth: 'w-16' },
          { header: '', className: 'w-10', skeletonWidth: 'w-6' },
        ]}
      />
    )
  if (!rows.length) {
    const term = (query ?? '').trim()
    // 密钥形态：`sk-` 开头，或一长串无空格字符 —— 都不可能匹配昵称/UID。
    const looksLikeKey = term.startsWith('sk-') || term.length >= 24
    return (
      <Empty
        icon={<Users strokeWidth={1.75} />}
        title={looksLikeKey ? '搜索内容看起来像密钥，不是账号' : '没有符合条件的账号'}
        action={
          hasActiveFilter && onClearFilter ? (
            <Button variant="outline" size="sm" onClick={onClearFilter}>
              清空筛选条件
            </Button>
          ) : onAddAccount ? (
            <Button variant="outline" size="sm" onClick={onAddAccount}>
              <Plus strokeWidth={1.75} />
              添加账号
            </Button>
          ) : undefined
        }
      >
        {looksLikeKey
          ? `搜索词是 ${term.slice(0, 6)}…（${term.length} 字符），这更像 API 密钥。清空搜索框即可看到全部账号。`
          : '换个筛选条件，或点右上角「添加账号」。'}
      </Empty>
    )
  }

  return (
    <>
      {selectable && selectedAccounts.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-black/[0.02] px-4 py-2.5 dark:bg-white/[0.03]">
          <div className="flex items-center gap-2 text-xs">
            <span className="bg-primary/10 text-primary tabular inline-flex h-6 items-center rounded-md px-2 font-sans font-semibold tabular-nums">
              已选 {fmtInt(selectedAccounts.length)} 个账号
            </span>
            <span className="text-muted-foreground hidden md:inline">可一键同步余额或批量变更启用状态</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={batchBalance.isPending || batchToggle.isPending}
              onClick={() => batchBalance.mutate(selectedAccounts)}
            >
              {batchBalance.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <RefreshCw strokeWidth={1.75} />}
              批量刷余额
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={batchToggle.isPending || batchBalance.isPending}
              onClick={() => batchToggle.mutate({ accounts: selectedAccounts, disabled: false }, { onSuccess: () => setSelected(new Set()) })}
            >
              <CheckCircle2 strokeWidth={1.75} />
              批量启用
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={batchToggle.isPending || batchBalance.isPending}
              onClick={() => batchToggle.mutate({ accounts: selectedAccounts, disabled: true }, { onSuccess: () => setSelected(new Set()) })}
            >
              <Ban strokeWidth={1.75} />
              批量停用
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => setSelected(new Set())}
            >
              <X strokeWidth={1.75} />
              取消选择
            </Button>
          </div>
        </div>
      )}

      {grouped && grouped.length > 1 && (
        <div className="flex items-center justify-between gap-2 border-t border-black/[0.05] px-4 py-1.5 text-xs dark:border-white/[0.06]">
          <span className="text-muted-foreground font-sans tabular-nums">
            已按 {grouped.length} 家供应商分组
          </span>
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground cursor-pointer font-medium transition-colors"
            onClick={() => {
              const allCollapsed = grouped.every((g) => collapsed.has(g.id))
              setCollapsed(allCollapsed ? new Set() : new Set(grouped.map((g) => g.id)))
            }}
          >
            {grouped.every((g) => collapsed.has(g.id)) ? '全部展开' : '全部折叠'}
          </button>
        </div>
      )}

      {showCreditsGuide && (
        <div className="flex items-start justify-between gap-3 border-t border-black/[0.05] bg-[#0071E3]/[0.04] px-4 py-2.5 text-xs leading-relaxed dark:border-white/[0.06] dark:bg-[#0A84FF]/[0.07]">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="font-medium text-foreground">积分列说明</div>
            <p className="text-muted-foreground">{GENERAL_CREDITS_GUIDE}</p>
          </div>
          <button
            type="button"
            aria-label="收起积分说明"
            onClick={() => setShowCreditsGuide(false)}
            className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer rounded p-1"
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}

      <Table>
        <THead sticky={!compact}>
          <tr>
            {selectable && (
              <TH className="w-9 pr-0">
                <input
                  type="checkbox"
                  aria-label="全选当前列表账号"
                  checked={allSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = someSelected
                  }}
                  onChange={toggleSelectAll}
                  className="accent-primary size-4 cursor-pointer rounded align-middle"
                />
              </TH>
            )}
            <TH>账号</TH>
            {showProviderCol && <TH className="hidden md:table-cell">供应商</TH>}
            <TH>状态</TH>
            <TH className="text-right">
              <span className="inline-flex items-center justify-end gap-1">
                <span>积分</span>
                <button
                  type="button"
                  aria-label="查看积分口径说明"
                  aria-expanded={showCreditsGuide}
                  title={GENERAL_CREDITS_GUIDE}
                  onClick={() => setShowCreditsGuide((v) => !v)}
                  className="text-muted-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center rounded p-0.5 transition-colors"
                >
                  <HelpCircle className="size-3.5" strokeWidth={1.75} />
                </button>
                {refreshableRows.length > 0 && (
                  <button
                    type="button"
                    aria-label="刷新全部余额"
                    title={`刷新当前列表 ${fmtInt(refreshableRows.length)} 个支持查余额账号的积分`}
                    disabled={batchBalance.isPending}
                    onClick={() => batchBalance.mutate(refreshableRows)}
                    className="text-muted-foreground/80 hover:text-primary inline-flex cursor-pointer items-center rounded p-0.5 transition-colors disabled:opacity-40"
                  >
                    <RefreshCw className={cn('size-3.5', batchBalance.isPending && 'animate-spin')} strokeWidth={1.75} />
                  </button>
                )}
              </span>
            </TH>
            {!compact && <TH className="hidden text-right lg:table-cell">成功 / 失败</TH>}
            <TH className={compact ? 'hidden 2xl:table-cell' : 'hidden sm:table-cell'}>最近成功</TH>
            <TH className="w-10" />
          </tr>
        </THead>
        <tbody>
          {(() => {
            const renderRow = (a: Account) => {
            const s = accountStatus(a)
            const meta = STATUS_META[s]
            const recovery = recoveryText(a, s)
            const hint =
              s === 'disabled'
                ? a.reason
                : s === 'relogin'
                  ? a.reloginReason || a.reason || '登录凭据已失效，请重新登录'
                  : s === 'credit_exhausted'
                    ? `额度耗尽（次日 04:00 恢复）${recovery ? ` · ${recovery}` : ''}`
                    : s === 'restricted'
                      ? `上游封号，${recovery}`
                      : s === 'degraded'
                        ? `降权中，${recovery}`
                        : s === 'model'
                          ? `模型限流，${recovery}`
                          : s === 'cooling' || s === 'breaker'
                            ? recovery
                            : ''
            const mode = pinModeOf(a, pins.data)
            const rowKey = `${a.realm}:${a.uid}`
            const isChecked = selectable && selected.has(rowKey)
            return (
              <TR key={a.realm + a.uid} className={cn('group', isChecked && 'bg-primary/[0.04]')}>
                {selectable && (
                  <TD className="w-9 pr-0">
                    <input
                      type="checkbox"
                      aria-label={`选择账号 ${a.nickname || a.uid}`}
                      checked={isChecked}
                      onChange={() => toggleSelectOne(rowKey)}
                      className="accent-primary size-4 cursor-pointer rounded align-middle"
                    />
                  </TD>
                )}
                <TD>
                  <div className="flex max-w-60 min-w-0 items-center gap-1.5 font-medium">
                    {a.note ? (
                      <>
                        <span className="min-w-0 truncate text-foreground" title={`备注：${a.note}`}>
                          {a.note}
                        </span>
                        <span className="text-muted-foreground max-w-20 min-w-0 shrink truncate text-[12px] font-normal" title={`原昵称：${a.nickname || '未命名'}`}>
                          {a.nickname || '未命名'}
                        </span>
                      </>
                    ) : (
                      <span className="min-w-0 truncate" title={a.nickname}>
                        {a.nickname || '未命名'}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setNoteFor(a)}
                      aria-label={a.note ? `编辑备注：${a.note}` : `添加备注：${a.nickname || a.uid}`}
                      title={a.note ? '编辑备注' : '添加备注（删号重登不丢）'}
                      className="text-muted-foreground hover:text-foreground inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded transition hover:bg-black/[0.05] sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 dark:hover:bg-white/[0.08]"
                    >
                      <Pencil className="size-3.5" strokeWidth={1.75} />
                    </button>
                    {mode && (
                      <PinBadge
                        mode={mode}
                        onClear={() => pinTo(a, null)}
                        clearing={
                          setPin.isPending &&
                          setPin.variables?.account.uid === a.uid &&
                          setPin.variables?.account.realm === a.realm
                        }
                      />
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <div
                      className={`text-muted-foreground truncate font-mono text-[11.5px] ${
                        compact ? 'max-w-[150px] sm:max-w-[180px]' : 'max-w-[150px] sm:max-w-[220px]'
                      }`}
                      title={a.uid}
                    >
                      {a.uid}
                    </div>
                    <button
                      type="button"
                      aria-label="探测该账号当前是否可用"
                      title="探测该账号当前是否可用（会真实打一次上游，消耗极少配额）"
                      className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer text-[11px] underline decoration-dotted transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                      onClick={() => probe.mutate({ uid: a.uid, realm: a.realm })}
                      disabled={probe.isPending && probe.variables?.uid === a.uid && probe.variables?.realm === a.realm}
                    >
                      {probe.isPending && probe.variables?.uid === a.uid && probe.variables?.realm === a.realm
                        ? '探测中…'
                        : '探测'}
                    </button>
                  </div>
                </TD>
                {showProviderCol && providerName && (
                  <TD className="hidden md:table-cell md:px-2">
                    <div className="flex items-center gap-1.5">
                      <ProviderAvatar id={a.provider} name={providerName(a.provider)} size="sm" />
                      <span className="max-w-40 truncate" title={providerName(a.provider)}>{providerName(a.provider)}</span>
                    </div>
                  </TD>
                )}
                <TD className="whitespace-nowrap md:px-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge
                      tone={meta.tone}
                      dot
                      title={s === 'credit_exhausted' ? '额度耗尽（次日 04:00 恢复）' : hint || undefined}
                    >
                      {meta.label}
                    </Badge>
                    {(a.nonRenewable || a.refreshRevoked) && (
                      <Badge
                        tone="danger"
                        title={
                          a.refreshRevoked
                            ? 'refreshToken 已被吊销（通常由多端并发刷新或异地登录引起），后台保活已跳过，请重新登录'
                            : '当前凭据不可自动续期，请重新登录'
                        }
                      >
                        不可续期
                      </Badge>
                    )}
                  </div>
                  {(() => {
                    const now = Date.now()
                    const active = (a.modelCooldowns ?? []).filter((m) => m.until > now)
                    if (active.length === 0) {
                      return hint ? (
                        <div className="text-muted-foreground mt-1 max-w-52 truncate whitespace-nowrap text-[11.5px]" title={hint}>
                          {hint}
                        </div>
                      ) : null
                    }
                    return (
                      <ul className="mt-1 space-y-0.5">
                        {active.slice(0, 3).map((m) => (
                          <li
                            key={m.model}
                            className="flex max-w-[170px] items-center gap-2 text-[11px] leading-tight text-amber-600 dark:text-amber-500"
                            title={`${m.model} 冷却至 ${new Date(m.until).toLocaleString()}`}
                          >
                            <span className="min-w-0 flex-1 truncate font-mono" title={m.model}>{m.model}</span>
                            <span className="text-muted-foreground shrink-0 whitespace-nowrap tabular">
                              {fmtRemaining(m.until, now)}
                            </span>
                          </li>
                        ))}
                        {active.length > 3 && (
                          <li
                            className="text-muted-foreground text-[11px] leading-tight whitespace-nowrap"
                            title={active.slice(3).map((m) => `${m.model}（${fmtRemaining(m.until, now)}）`).join('\n')}
                          >
                            +{active.length - 3} 个模型…
                          </li>
                        )}
                      </ul>
                    )
                  })()}
                </TD>
                {(() => {
                  const prov = providerMap.get(a.provider)
                  const canBalance = prov ? prov.capabilities.balance : true
                  const tip = providerBalanceHint(prov)
                  const now = Date.now()
                  const expiredTemp = isExpiringAlreadyExpired(a, now)
                  const availCredits = effectiveAvailableCredits(a, now)
                  const effExpiring = effectiveExpiringCredits(a, now)
                  const isRefreshingRow =
                    balance.isPending &&
                    balance.variables?.uid === a.uid &&
                    balance.variables?.realm === a.realm
                  if (!canBalance) {
                    return (
                      <TD className="text-right whitespace-nowrap" title={tip}>
                        <div className="text-muted-foreground font-sans font-medium tabular-nums">—</div>
                        <div className="text-muted-foreground mt-0.5 text-[10.5px] font-normal whitespace-nowrap">不支持查余额</div>
                      </TD>
                    )
                  }
                  if (availCredits <= 0) {
                    return (
                      <TD className="text-right whitespace-nowrap" title={tip}>
                        <div className="text-muted-foreground font-sans font-medium tabular-nums">0</div>
                        <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[10.5px] font-normal whitespace-nowrap">
                          <span className="text-muted-foreground">
                            {expiredTemp ? '已忽略过期临时额度' : '无额度或未刷新'}
                          </span>
                          {!a.disabled && (
                            <button
                              type="button"
                              disabled={isRefreshingRow}
                              onClick={() => balance.mutate(a)}
                              className="text-primary hover:underline cursor-pointer disabled:opacity-50"
                              title="立即从上游刷新该账号余额"
                            >
                              {isRefreshingRow ? '刷新中…' : '刷新'}
                            </button>
                          )}
                        </div>
                      </TD>
                    )
                  }
                  return (
                    <TD className="tabular text-right whitespace-nowrap" title={tip}>
                      <div className="font-sans font-medium text-foreground tabular-nums">{fmtInt(availCredits)}</div>
                      {expiredTemp ? (
                        <div
                          className="text-muted-foreground mt-0.5 text-[10.5px] font-normal whitespace-nowrap"
                          title={a.creditsEarliestExpiry ? `原临时额度 ${fmtInt(a.creditsExpiring ?? 0)} 已于 ${new Date(a.creditsEarliestExpiry).toLocaleString()} 过期，已实时剔除` : '已实时剔除过期临时额度'}
                        >
                          已忽略过期临时额度
                        </div>
                      ) : (() => {
                        const futureTimed = Math.min(
                          availCredits,
                          (a.timedBuckets ?? []).reduce((s, b) => s + (b.expiry > now && b.amount > 0 ? b.amount : 0), 0),
                        )
                        if (effExpiring > 0 || futureTimed > 0) {
                          return (
                            <button
                              type="button"
                              onClick={() => setExpiryFor(a)}
                              className="ml-auto mt-0.5 flex cursor-pointer items-center justify-end gap-1 text-[11px] font-normal whitespace-nowrap text-amber-600 transition hover:underline dark:text-amber-500"
                              title="点击查看该账号全部限时包的逐日到期明细"
                            >
                              {effExpiring > 0 ? (
                                <>
                                  <span className="font-sans tabular-nums">临期 {fmtInt(effExpiring)}</span>
                                  {a.creditsEarliestExpiry && a.creditsEarliestExpiry > now && (
                                    <span className="text-muted-foreground text-[10px] whitespace-nowrap">
                                      · {fmtRelative(a.creditsEarliestExpiry, now)}到期
                                    </span>
                                  )}
                                </>
                              ) : (
                                <span className="font-sans tabular-nums">
                                  限时 {fmtInt(futureTimed)} · 明细
                                </span>
                              )}
                            </button>
                          )
                        }
                        return <div className="mt-0.5 text-[10.5px] font-normal whitespace-nowrap text-muted-foreground">常规额度</div>
                      })()}
                    </TD>
                  )
                })()}
                {!compact && (
                  <TD className="tabular text-muted-foreground hidden text-right font-sans tabular-nums lg:table-cell">
                    <span className="text-foreground">{fmtInt(a.successCount)}</span> / {fmtInt(a.errTotal)}
                  </TD>
                )}
                <TD className={`text-muted-foreground hidden whitespace-nowrap ${compact ? '2xl:table-cell' : 'sm:table-cell'}`}>{fmtRelative(a.lastSuccess)}</TD>
                <TD>
                  <Menu>
                    <MenuTrigger asChild>
                      <Button variant="ghost" size="icon-sm" aria-label={`更多操作：${a.nickname || a.uid}`} title="更多操作">
                        <MoreHorizontal strokeWidth={1.75} />
                      </Button>
                    </MenuTrigger>
                    <MenuContent className="min-w-56">
                      <MenuItem onSelect={() => setNoteFor(a)}>
                        <Pencil strokeWidth={1.75} /> {a.note ? '编辑备注' : '添加备注'}
                      </MenuItem>
                      <MenuSeparator />
                      <MenuLabel>指定账号</MenuLabel>
                      <MenuItem active={mode === 'only'} onSelect={() => pinTo(a, mode === 'only' ? null : 'only')}>
                        <Pin strokeWidth={1.75} />
                        <PinOption
                          title="只用这个账号"
                          desc={mode === 'only' ? '再次点击取消，恢复自动选号' : '不可用时直接报错，不换号'}
                          checked={mode === 'only'}
                        />
                      </MenuItem>
                      <MenuItem active={mode === 'prefer'} onSelect={() => pinTo(a, mode === 'prefer' ? null : 'prefer')}>
                        <Star strokeWidth={1.75} />
                        <PinOption
                          title="优先用这个账号"
                          desc={mode === 'prefer' ? '再次点击取消，恢复自动选号' : '不可用时自动换号'}
                          checked={mode === 'prefer'}
                        />
                      </MenuItem>
                      {mode && (
                        <MenuItem onSelect={() => pinTo(a, null)}>
                          <PinOff strokeWidth={1.75} /> 取消指定（自动选号）
                        </MenuItem>
                      )}
                      <MenuSeparator />
                      {providers.data?.providers.find((p) => p.id === a.provider)?.capabilities.balance && (
                        <MenuItem onSelect={() => balance.mutate(a)}>
                          <RefreshCw strokeWidth={1.75} /> 刷新余额
                        </MenuItem>
                      )}
                      {(s === 'cooling' || s === 'credit_exhausted' || s === 'breaker' || s === 'model' || s === 'degraded' || s === 'restricted') && (
                        <MenuItem onSelect={() => clearCd.mutate({ uid: a.uid, realm: a.realm })}>
                          <Snowflake strokeWidth={1.75} /> 清除冷却
                        </MenuItem>
                      )}
                      <MenuItem onSelect={() => setSafetyFor(a)}>
                        <Shield strokeWidth={1.75} /> 防封设置（本账号）
                      </MenuItem>
                      <MenuItem onSelect={() => toggle.mutate(a)}>
                        <Power strokeWidth={1.75} /> {a.disabled ? '启用（同时清除冷却）' : '停用'}
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem danger onSelect={() => setConfirm(a)}>
                        <Trash2 strokeWidth={1.75} /> 删除账号
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </TD>
              </TR>
            )
            }

            if (!grouped) return rows.map(renderRow)

            return grouped.map((g) => {
              const isCollapsed = collapsed.has(g.id)
              const groupKeys = g.items.map((a) => `${a.realm}:${a.uid}`)
              const groupCheckedCount = selectable ? groupKeys.filter((k) => selected.has(k)).length : 0
              const groupAll = selectable && g.items.length > 0 && groupCheckedCount === g.items.length
              const groupSome = selectable && groupCheckedCount > 0 && !groupAll
              const dotColor = g.ok === g.items.length ? 'bg-[#30D158]' : g.ok > 0 ? 'bg-[#FF9F0A]' : 'bg-[#FF453A]'
              return (
                <Fragment key={`grp:${g.id}`}>
                  <tr className="border-b border-black/[0.06] bg-black/[0.025] dark:border-white/[0.07] dark:bg-white/[0.03]">
                    {selectable && (
                      <td className="w-9 py-2 pr-0 pl-4 align-middle whitespace-nowrap">
                        <input
                          type="checkbox"
                          aria-label={`全选 ${g.name} 账号`}
                          checked={groupAll}
                          ref={(el) => {
                            if (el) el.indeterminate = groupSome
                          }}
                          onChange={() => toggleSelectGroup(g.items)}
                          className="accent-primary size-4 cursor-pointer rounded align-middle"
                        />
                      </td>
                    )}
                    <td colSpan={selectable ? totalCols - 1 : totalCols} className="px-3 py-2 align-middle whitespace-nowrap sm:px-4">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => toggleGroup(g.id)}
                          className="group/grp flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                          aria-expanded={!isCollapsed}
                        >
                          {isCollapsed ? (
                            <ChevronRight className="text-muted-foreground size-4 shrink-0 transition-transform" strokeWidth={1.75} />
                          ) : (
                            <ChevronDown className="text-muted-foreground size-4 shrink-0 transition-transform" strokeWidth={1.75} />
                          )}
                          <ProviderAvatar id={g.id} name={g.name} size="sm" />
                          <span className="max-w-56 truncate text-[13px] font-semibold group-hover/grp:underline" title={g.name}>{g.name}</span>
                          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-black/[0.06] bg-white/80 px-2 py-0.5 font-sans text-[11px] font-medium whitespace-nowrap tabular-nums dark:border-white/[0.08] dark:bg-white/[0.06]">
                            <span className={cn('w-1.5 h-1.5 shrink-0 rounded-full', dotColor)} />
                            {g.ok}/{g.items.length} 可用
                          </span>
                          {(() => {
                            const prov = providerMap.get(g.id)
                            const tip = providerBalanceHint(prov)
                            if (prov && !prov.capabilities.balance) {
                              return (
                                <span className="text-muted-foreground hidden shrink-0 text-xs whitespace-nowrap sm:inline" title={tip}>
                                  不支持查余额
                                </span>
                              )
                            }
                            return (
                              <span className="text-muted-foreground hidden shrink-0 font-sans text-xs whitespace-nowrap tabular-nums sm:inline" title={tip}>
                                {g.credits > 0 ? `合计 ${fmtInt(g.credits)} 积分` : '0 积分（无额度或未刷新）'}
                              </span>
                            )
                          })()}
                        </button>
                        {onOpenProvider && (
                          <button
                            type="button"
                            onClick={() => onOpenProvider(g.id)}
                            className="text-muted-foreground hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                          >
                            <span>管理</span>
                            <ChevronRight className="size-3.5" strokeWidth={1.75} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                  {!isCollapsed && g.items.map(renderRow)}
                </Fragment>
              )
            })
          })()}
        </tbody>
      </Table>
      <Dialog
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        title="删除这个账号？"
        description="凭据和积分记录会一并删除，且不可恢复。只是暂时不用的话，选「停用」即可。"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirm(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={remove.isPending}
              onClick={() => confirm && remove.mutate(confirm, { onSuccess: () => setConfirm(null) })}
            >
              确认删除
            </Button>
          </>
        }
      >
        {confirm && (
          <div className="bg-muted/60 rounded-lg px-4 py-3">
            <div className="font-medium break-words">{confirm.nickname}</div>
            <div className="text-muted-foreground truncate font-mono text-xs" title={confirm.uid}>{confirm.uid}</div>
          </div>
        )}
      </Dialog>

      <AccountSafetyDialog account={safetyFor} onClose={() => setSafetyFor(null)} />
      <AccountExpiryDialog account={expiryFor} onClose={() => setExpiryFor(null)} />
      <AccountNoteDialog account={noteFor} onClose={() => setNoteFor(null)} />
    </>
  )
}

/** 轻量账号备注编辑弹窗（按 realm+uid 独立保存，删号重登自动保留）。 */
function AccountNoteDialog({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const [value, setValue] = useState('')
  const saveNote = useSetAccountNote()

  useEffect(() => {
    setValue(account?.note ?? '')
  }, [account?.uid, account?.realm, account?.note])

  const trimmedLen = Array.from(value.trim()).length
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!account) return
    saveNote.mutate(
      { uid: account.uid, realm: account.realm, note: value },
      { onSuccess: () => onClose() },
    )
  }

  return (
    <Dialog
      open={account !== null}
      onOpenChange={(o) => !o && onClose()}
      title={account ? `备注 · ${account.nickname || account.uid}` : '编辑账号备注'}
      description="备注按分片与 UID 独立保存，删除账号后重新登录同一账号仍会自动保留。"
    >
      {account && (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Input
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="例如：开发主号、测试备用、手机 A"
              aria-label="账号备注"
              className="text-[16px] sm:text-sm"
            />
            <div className="text-muted-foreground flex items-center justify-between gap-2 text-[11.5px]">
              <span className="truncate font-mono" title={account.uid}>
                UID：{account.uid}
              </span>
              <span className={cn('shrink-0 font-sans tabular-nums', trimmedLen > 64 && 'text-warning')}>
                {trimmedLen > 64 ? `${trimmedLen} / 64（保存时自动截取）` : `${trimmedLen} / 64`}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {account.note ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saveNote.isPending}
                onClick={() =>
                  saveNote.mutate(
                    { uid: account.uid, realm: account.realm, note: '' },
                    { onSuccess: () => onClose() },
                  )
                }
              >
                清除备注
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={saveNote.isPending}>
                取消
              </Button>
              <Button type="submit" size="sm" disabled={saveNote.isPending}>
                {saveNote.isPending ? '保存中…' : '保存'}
              </Button>
            </div>
          </div>
        </form>
      )}
    </Dialog>
  )
}

/** 单个账号全部限时包的逐日到期明细弹窗（按 UTC+8 自然日汇总）。 */
function AccountExpiryDialog({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const rows = useMemo(() => {
    if (!account) return []
    const now = Date.now()
    const CST_OFFSET = 8 * 3_600_000
    const DAY_MS = 86_400_000
    const fmtDay = (ms: number) => new Date(ms + CST_OFFSET).toISOString().slice(0, 10)
    const today = fmtDay(now)
    const todayStartMs = Date.parse(`${today}T00:00:00+08:00`)
    const source =
      Array.isArray(account.timedBuckets) && account.timedBuckets.length > 0
        ? account.timedBuckets
        : account.expiryBuckets ?? []
    const sorted = [...source]
      .filter((b) => Number.isFinite(b.expiry) && b.expiry > now && Number.isFinite(b.amount) && b.amount > 0)
      .sort((a, b) => a.expiry - b.expiry)
    let cap = effectiveAvailableCredits(account, now)
    const byDay = new Map<string, number>()
    for (const b of sorted) {
      if (cap <= 0) break
      const take = Math.min(b.amount, cap)
      cap = Math.round((cap - take) * 1e6) / 1e6
      const day = fmtDay(b.expiry)
      byDay.set(day, Math.round(((byDay.get(day) ?? 0) + take) * 1e6) / 1e6)
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, amount]) => {
        const daysLeft = Math.max(0, Math.round((Date.parse(`${day}T00:00:00+08:00`) - todayStartMs) / DAY_MS))
        return { day, daysLeft, amount }
      })
  }, [account])

  const total = rows.reduce((s, r) => s + r.amount, 0)

  return (
    <Dialog
      open={account !== null}
      onOpenChange={(o) => !o && onClose()}
      title={account ? `${account.nickname || account.uid} · 限时积分到期明细` : '限时积分到期明细'}
      description="按 UTC+8 自然日汇总该账号全部未过期限时包（已排除 >366 天永久包，受当前有效余额封顶）。"
    >
      <div className="space-y-2">
        {rows.length === 0 ? (
          <div className="text-muted-foreground py-6 text-center text-xs">
            当前没有可显示的未过期限时包明细
          </div>
        ) : (
          <div className="divide-y rounded-lg border">
            {rows.map((r) => (
              <div key={r.day} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-sans font-medium tabular-nums">{r.day}</span>
                  <Badge tone={r.daysLeft <= 1 ? 'danger' : r.daysLeft <= 7 ? 'warning' : 'neutral'} className="h-[18px] px-1.5 text-[10.5px]">
                    {r.daysLeft <= 0 ? '今天到期' : r.daysLeft === 1 ? '明天到期' : `${r.daysLeft} 天后`}
                  </Badge>
                </div>
                <span className="font-sans text-[13px] font-semibold tabular-nums">{fmtInt(r.amount)}</span>
              </div>
            ))}
          </div>
        )}
        {rows.length > 0 && (
          <div className="text-muted-foreground flex items-center justify-between px-1 pt-1 text-xs">
            <span>共 {fmtInt(rows.length)} 个到期日</span>
            <span className="text-foreground font-sans font-semibold tabular-nums">合计 {fmtInt(total)}</span>
          </div>
        )}
      </div>
    </Dialog>
  )
}

function PinOption({ title, desc, checked }: { title: string; desc: string; checked: boolean }) {
  return (
    <>
      <span className="min-w-0 flex-1 break-words">
        <span className="block leading-5">{title}</span>
        <span className="text-muted-foreground block text-[11.5px] leading-4 font-normal">{desc}</span>
      </span>
      {checked && <Check className="text-primary" strokeWidth={1.75} />}
    </>
  )
}

/**
 * 单账号的防封设置弹窗。
 *
 * ## 为什么是「三态」而不是「开关」
 *
 * 每个字段有三种状态：**沿用全局** / **显式开** / **显式关**。
 * 只给两态（开关）就无法表达「这个号跟随全局」——
 * 用户关掉全局后，所有账号都变成"显式关"，从此全局默认再也管不到它们。
 *
 * 注意：故每个字段都有「跟随全局」这个第三选项，且**默认就是它**。
 * 这也是后端 `patch` 里用 `null` 表示删除覆盖的原因（见 `useSaveAccountSafety`）。
 */
function AccountSafetyDialog({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const uid = account?.uid ?? null
  const realm = (account?.realm ?? 'cn') as Realm
  const q = useAccountSafety(uid, realm)
  const save = useSaveAccountSafety()

  // 本地待提交的 patch：只放**用户真的改过**的字段。
  // `undefined` = 没动（保持服务端原值）；`null` = 恢复跟随全局。
  const [patch, setPatch] = useState<Record<string, unknown>>({})

  // 关闭 / 切换账号时清空草稿，避免把上一个号的修改带到下一个号。
  useEffect(() => {
    if (account === null) setPatch({})
  }, [account])

  const override = q.data?.override ?? {}
  const global = q.data?.global

  /**
   * 某个字段当前是否「显式覆盖」。
   * 注意：判据必须查 `patch` 优先（含 `null`）、其次查服务端 `override` ——
   * 否则用户点了「恢复跟随全局」之后界面不会立刻变。
   */
  const hasOverride = (key: string): boolean => {
    if (key in patch) return patch[key] !== null
    return override[key as keyof typeof override] !== undefined
  }

  /** 该字段当前显示的值：本地草稿 > 服务端覆盖 > 全局值。 */
  const valueOf = <T,>(key: string, fallback: T): T => {
    if (key in patch) {
      const v = patch[key]
      return (v === null ? fallback : (v as T))
    }
    const o = override[key as keyof typeof override]
    return (o === undefined ? fallback : (o as T))
  }

  const setField = (key: string, v: unknown) => setPatch((p) => ({ ...p, [key]: v }))
  const clearField = (key: string) => setPatch((p) => ({ ...p, [key]: null }))

  const submit = () => {
    if (account === null) return
    save.mutate(
      { uid: account.uid, realm, patch },
      { onSuccess: () => { setPatch({}); onClose() } },
    )
  }

  return (
    <Dialog
      open={account !== null}
      onOpenChange={(o) => !o && onClose()}
      title="这个账号的防封设置"
      description="只影响这一个账号。没单独设置的项一律跟随「配置 → 防封」里的全局值。"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
          <Button onClick={submit} disabled={save.isPending || Object.keys(patch).length === 0}>
            {save.isPending ? '保存中…' : '保存'}
          </Button>
        </>
      }
    >
      {account && (
        <div className="space-y-3">
          <div className="bg-muted/60 rounded-lg px-4 py-2.5">
            <div className="font-medium break-words">{account.nickname || '未命名'}</div>
            <div className="text-muted-foreground truncate font-mono text-[11.5px]" title={account.uid}>{account.uid}</div>
          </div>

          {q.isLoading && <Skeleton className="h-24 w-full" />}
          {q.isError && (
            <div className="text-danger bg-danger/5 rounded-md px-3 py-2 text-xs">
              读不到该账号的设置（{q.error.message}）
            </div>
          )}

          {q.data && (
            <>
              <SafetyField
          k="modelCooldownEnabled"
          title="模型级冷却"
          desc="关掉后：这个号的请求失败照样报错、照样换号，但不再把「这个账号 + 这个模型」锁起来。实测上游 429 / 排队多为瞬时，锁起来经常变成「明明还能用却选不到号」。"
          kind="bool"
          overridden={hasOverride('modelCooldownEnabled')}
          current={valueOf('modelCooldownEnabled', false)}
          globalValue={global === undefined ? undefined : (global as unknown as Record<string, unknown>)['modelCooldownEnabled']}
          onValue={(v) => setField('modelCooldownEnabled', v)}
          onReset={() => clearField('modelCooldownEnabled')}
        />
              <SafetyField
          k="sessionTrace"
          title="会话链（b3 三件套）"
          desc="关掉 = 不再发 b3 追踪头。注意：只有国际版会发 b3，国内版本来就强制不发（发了会 11-128）。"
          kind="bool"
          overridden={hasOverride('sessionTrace')}
          current={valueOf('sessionTrace', false)}
          globalValue={global === undefined ? undefined : (global as unknown as Record<string, unknown>)['sessionTrace']}
          onValue={(v) => setField('sessionTrace', v)}
          onReset={() => clearField('sessionTrace')}
        />
              <SafetyField
          k="rateLimitQps"
          title="每账号 QPS 上限"
          desc="0 = 不限速。限速的本意是让它「像真人操作有停顿」，只对需要伪装的上游有意义。"
          kind="num"
          overridden={hasOverride('rateLimitQps')}
          current={valueOf('rateLimitQps', 0)}
          globalValue={global === undefined ? undefined : (global as unknown as Record<string, unknown>)['rateLimitQps']}
          onValue={(v) => setField('rateLimitQps', v)}
          onReset={() => clearField('rateLimitQps')}
        />
              <SafetyField
          k="rateJitterMs"
          title="抖动上限（毫秒）"
          desc="0 = 不抖动。把等距的请求打散，避免出现精确等距的机器特征。"
          kind="num"
          overridden={hasOverride('rateJitterMs')}
          current={valueOf('rateJitterMs', 0)}
          globalValue={global === undefined ? undefined : (global as unknown as Record<string, unknown>)['rateJitterMs']}
          onValue={(v) => setField('rateJitterMs', v)}
          onReset={() => clearField('rateJitterMs')}
        />
              <SafetyField
          k="maxContextMessages"
          title="上下文消息数上限"
          desc="0 = 不裁剪。只对国际版生效；裁剪是有损的，会把早期消息与工具结果丢掉。"
          kind="num"
          overridden={hasOverride('maxContextMessages')}
          current={valueOf('maxContextMessages', 0)}
          globalValue={global === undefined ? undefined : (global as unknown as Record<string, unknown>)['maxContextMessages']}
          onValue={(v) => setField('maxContextMessages', v)}
          onReset={() => clearField('maxContextMessages')}
        />
            </>
          )}
        </div>
      )}
    </Dialog>
  )
}

/**
 * 单个字段的编辑行（**必须是模块级组件**）。
 *
 * ## 为什么不能定义在 `AccountSafetyDialog` 体内（2026-10-22 修）
 *
 * React 用**函数引用**判断组件类型。在另一个组件体内定义组件，每次渲染都会
 * 产生一个**新的函数对象** ⇒ React 认为类型变了 ⇒ **卸载整棵子树再重建**。
 * 后果：数字输入框每敲一个字符就失焦、光标跳到末尾 —— 根本没法输入。
 *
 * 这是 React 的经典陷阱，而它的表现（"输入框不听话"）极容易被误当成浏览器问题。
 *
 * ## 注意：数字字段的两个边界
 *
 * - `Number(undefined) ?? 0` 得到的是 **`NaN`**（`??` 只挡 null/undefined，
 *   而 `Number(undefined)` 已经是 NaN）—— 直接用会显示 `NaN`。
 *   故这里显式判 `globalValue === undefined` 再用 0 兜底。
 * - 用户清空输入框时**不要**立刻写 0：那会让"想改成 0.5"的人被卡住
 *   （输入过程中出现空串是正常的）。改为「空串不写值，失焦再补 0」。
 */
function SafetyField({
  k: _k, title, desc, kind, overridden, current, globalValue, onValue, onReset,
}: {
  k: string
  title: string
  desc: string
  kind: 'bool' | 'num'
  /** 该字段是否已被本账号覆盖（决定显示"跟随全局"还是"单独设置"）。 */
  overridden: boolean
  /** 当前生效值（本地草稿 > 服务端覆盖 > 全局）。 */
  current: unknown
  /** 全局值（用于 Badge 提示）。`undefined` = 还没加载完。 */
  globalValue: unknown
  onValue: (v: unknown) => void
  onReset: () => void
}) {
  const label = globalValue === undefined
    ? '…'
    : (kind === 'bool' ? (globalValue ? '开' : '关') : String(globalValue))

  return (
    <div className={cn('rounded-lg border px-3.5 py-3', !overridden && 'bg-muted/40')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
            <span>{title}</span>
            <Badge tone={overridden ? 'info' : 'neutral'}>
              {overridden ? '本账号单独设置' : `跟随全局（${label}）`}
            </Badge>
          </div>
          <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{desc}</div>
        </div>
        {overridden && (
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer text-[11.5px] underline decoration-dotted"
            onClick={onReset}
          >
            恢复跟随全局
          </button>
        )}
      </div>
      <div className="mt-2.5">
        {kind === 'bool' ? (
          <Switch label={title} checked={current === true} onCheckedChange={(v) => onValue(v)} />
        ) : (
          <Input
            type="number"
            className="tabular w-32"
            value={current === undefined || current === null || Number.isNaN(current) ? '' : String(current)}
            onChange={(e) => {
              // 注意：空串**不写值**：否则用户想输入 "0.5" 时，第一个字符被抹成 0，
              // 后面接不上（实测过这个体验缺陷）。失焦时再补 0。
              if (e.target.value === '') return
              const n = Number(e.target.value)
              if (!Number.isNaN(n)) onValue(n)
            }}
            onBlur={(e) => {
              if (e.target.value === '') onValue(0)
            }}
          />
        )}
      </div>
    </div>
  )
}
