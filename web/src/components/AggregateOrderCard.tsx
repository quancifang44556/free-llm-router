import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Check,
  Copy,
  GripVertical,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Switch } from '@/components/ui/input'
import { Empty, ProviderAvatar, Skeleton } from '@/components/ui/misc'
import {
  type AggregateAvailableModel,
  type AggregateCandidateInfo,
  type CustomAggregateGroup,
  useAggregateOverview,
  useRoutingConfig,
  useSaveRouting,
} from '@/lib/config'
import {
  buildProviderUnitRates,
  estimatePer100M,
  useModelCatalog,
  useModelCostEstimates,
} from '@/lib/models'
import { useProviders } from '@/lib/queries'
import { cn } from '@/lib/utils'

interface AggregateOrderCardProps {
  /** 嵌入弹窗时去掉外层 Card 框与大标题，保持视觉克制。 */
  embedded?: boolean
  /** 保存成功后的回调（例如关闭弹窗）。 */
  onSaved?: () => void
}

const GROUP_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const candidateKey = (c: Pick<AggregateCandidateInfo, 'provider' | 'realId'>) =>
  `${c.provider}/${c.realId}`

function normalizeGroupKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

interface DraftGroupView {
  key: string
  name: string
  isBuiltin: boolean
  isCustomized: boolean
  candidates: AggregateCandidateInfo[]
}

export function AggregateOrderCard({ embedded = false, onSaved }: AggregateOrderCardProps) {
  const overview = useAggregateOverview()
  const routing = useRoutingConfig()
  const save = useSaveRouting()
  const catalog = useModelCatalog()
  const costEst = useModelCostEstimates()
  const providers = useProviders()

  const [preferFree, setPreferFree] = useState(true)
  const [priorityDraft, setPriorityDraft] = useState<Record<string, string[]>>({})
  const [customGroupsDraft, setCustomGroupsDraft] = useState<CustomAggregateGroup[]>([])
  const [hiddenGroupsDraft, setHiddenGroupsDraft] = useState<string[]>([])
  const [activeKey, setActiveKey] = useState('')

  // 新建分组面板
  const [createOpen, setCreateOpen] = useState(false)
  const [newKeyInput, setNewKeyInput] = useState('')
  const [newNameInput, setNewNameInput] = useState('')

  // 添加渠道模型面板
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerProvider, setPickerProvider] = useState('')

  // 拖拽状态（仅在 >=640px 桌面端启用，避免干扰移动端触屏滚动）
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(min-width: 640px)').matches : true,
  )

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 640px)')
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches)
    setIsDesktop(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    if (routing.data) {
      setPreferFree(routing.data.aggregatePreferFree !== false)
      setPriorityDraft(routing.data.aggregatePriority ?? {})
      setCustomGroupsDraft(routing.data.aggregateCustomGroups ?? [])
      setHiddenGroupsDraft(routing.data.aggregateHiddenGroups ?? [])
    }
  }, [routing.data])

  const providerName = useMemo(() => {
    const m = new Map<string, string>()
    for (const p of providers.data?.providers ?? []) m.set(p.id, p.name)
    return (id: string) => m.get(id) ?? id
  }, [providers.data])

  const unitRates = useMemo(
    () => buildProviderUnitRates(catalog.data?.models ?? [], costEst.data?.models),
    [catalog.data, costEst.data],
  )

  const availableMap = useMemo(() => {
    const map = new Map<string, AggregateAvailableModel>()
    for (const m of overview.data?.availableModels ?? []) {
      map.set(`${m.provider}/${m.realId}`.toLowerCase(), m)
    }
    return map
  }, [overview.data])

  const overviewMap = useMemo(() => {
    const map = new Map<string, (typeof overview.data extends { models: infer T } | undefined ? T extends (infer U)[] ? U : never : never)>()
    for (const m of overview.data?.models ?? []) map.set(m.key, m)
    return map
  }, [overview.data])

  const builtinKeySet = useMemo(() => {
    const set = new Set<string>(overview.data?.builtinKeys ?? [])
    for (const m of overview.data?.models ?? []) {
      if (m.isBuiltin) set.add(m.key)
    }
    return set
  }, [overview.data])

  /** 基于服务端返回与当前未保存草稿合并计算出全部可见分组。 */
  const groups = useMemo<DraftGroupView[]>(() => {
    const hiddenSet = new Set(hiddenGroupsDraft.map((k) => k.toLowerCase()))
    const customMap = new Map(customGroupsDraft.map((g) => [g.key.toLowerCase(), g]))
    const out: DraftGroupView[] = []
    const emitted = new Set<string>()

    const buildCandidatesFromIds = (ids: string[], fallback?: AggregateCandidateInfo[]): AggregateCandidateInfo[] => {
      const fbMap = new Map<string, AggregateCandidateInfo>()
      for (const c of fallback ?? []) fbMap.set(candidateKey(c).toLowerCase(), c)
      return ids.map((item) => {
        const lk = item.toLowerCase()
        const av = availableMap.get(lk)
        if (av) {
          return {
            provider: av.provider,
            realId: av.realId,
            realName: av.realName,
            isFree: av.isFree,
            price: av.price,
            supportsImage: fbMap.get(lk)?.supportsImage ?? false,
            disabled: av.disabled,
            online: true,
          }
        }
        const fb = fbMap.get(lk)
        if (fb) return fb
        const slash = item.indexOf('/')
        return {
          provider: slash > 0 ? item.slice(0, slash) : item,
          realId: slash > 0 ? item.slice(slash + 1) : item,
          realName: slash > 0 ? item.slice(slash + 1) : item,
          isFree: false,
          price: -1,
          supportsImage: false,
          disabled: false,
          online: false,
        }
      })
    }

    for (const m of overview.data?.models ?? []) {
      const lk = m.key.toLowerCase()
      if (!m.isBuiltin || hiddenSet.has(lk)) continue
      emitted.add(lk)
      const override = customMap.get(lk)
      if (override) {
        out.push({
          key: m.key,
          name: override.name || m.name,
          isBuiltin: true,
          isCustomized: true,
          candidates: buildCandidatesFromIds(override.models, m.candidates),
        })
      } else {
        const customPrio = priorityDraft[m.key]
        let ordered = m.candidates
        if (customPrio && customPrio.length > 0) {
          const idxMap = new Map<string, number>()
          customPrio.forEach((raw, i) => idxMap.set(raw.toLowerCase(), i))
          ordered = [...m.candidates].sort((a, b) => {
            const ia = idxMap.get(candidateKey(a).toLowerCase())
            const ib = idxMap.get(candidateKey(b).toLowerCase())
            if (ia !== undefined && ib !== undefined) return ia - ib
            if (ia !== undefined) return -1
            if (ib !== undefined) return 1
            return 0
          })
        }
        out.push({
          key: m.key,
          name: m.name,
          isBuiltin: true,
          isCustomized: false,
          candidates: ordered,
        })
      }
    }

    for (const g of customGroupsDraft) {
      const lk = g.key.toLowerCase()
      if (emitted.has(lk) || hiddenSet.has(lk)) continue
      emitted.add(lk)
      const prev = overviewMap.get(g.key)
      out.push({
        key: g.key,
        name: g.name || g.key,
        isBuiltin: builtinKeySet.has(g.key),
        isCustomized: true,
        candidates: buildCandidatesFromIds(g.models, prev?.candidates),
      })
    }

    return out
  }, [overview.data, customGroupsDraft, hiddenGroupsDraft, priorityDraft, availableMap, overviewMap, builtinKeySet])

  useEffect(() => {
    if (groups.length > 0 && !groups.some((g) => g.key === activeKey)) {
      setActiveKey(groups[0]!.key)
    } else if (groups.length === 0 && activeKey !== '') {
      setActiveKey('')
    }
  }, [groups, activeKey])

  const currentGroup = groups.find((g) => g.key === activeKey) ?? groups[0]
  const orderedCandidates = currentGroup?.candidates ?? []

  const existingInCurrent = useMemo(() => {
    return new Set(orderedCandidates.map((c) => candidateKey(c).toLowerCase()))
  }, [orderedCandidates])

  const hiddenBuiltins = useMemo(
    () => hiddenGroupsDraft.filter((k) => builtinKeySet.has(k)),
    [hiddenGroupsDraft, builtinKeySet],
  )

  const dirty = useMemo(() => {
    const basePrefer = routing.data?.aggregatePreferFree !== false
    const basePrio = routing.data?.aggregatePriority ?? {}
    const baseCustom = routing.data?.aggregateCustomGroups ?? []
    const baseHidden = routing.data?.aggregateHiddenGroups ?? []
    return (
      preferFree !== basePrefer ||
      JSON.stringify(priorityDraft) !== JSON.stringify(basePrio) ||
      JSON.stringify(customGroupsDraft) !== JSON.stringify(baseCustom) ||
      JSON.stringify(hiddenGroupsDraft) !== JSON.stringify(baseHidden)
    )
  }, [preferFree, priorityDraft, customGroupsDraft, hiddenGroupsDraft, routing.data])

  /** 更新或创建当前分组的 customGroup 记录（保存成员增删与排序）。 */
  const upsertCurrentGroupModels = (nextModels: string[], nextName?: string) => {
    if (!currentGroup) return
    const key = currentGroup.key
    setCustomGroupsDraft((prev) => {
      const idx = prev.findIndex((g) => g.key.toLowerCase() === key.toLowerCase())
      const nextEntry: CustomAggregateGroup = {
        key,
        name: (nextName ?? currentGroup.name).trim() || key,
        models: nextModels,
      }
      if (idx >= 0) {
        const copy = [...prev]
        copy[idx] = nextEntry
        return copy
      }
      return [...prev, nextEntry]
    })
    // 同步维护优先级表，避免旧优先级覆盖新顺序
    setPriorityDraft((prev) => {
      const copy = { ...prev }
      if (nextModels.length > 0) copy[key] = nextModels
      else delete copy[key]
      return copy
    })
  }

  const moveItem = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= orderedCandidates.length || to >= orderedCandidates.length) return
    const next = [...orderedCandidates]
    const [picked] = next.splice(from, 1)
    if (!picked) return
    next.splice(to, 0, picked)
    const ids = next.map(candidateKey)
    if (currentGroup?.isCustomized) {
      upsertCurrentGroupModels(ids)
    } else if (currentGroup) {
      setPriorityDraft((prev) => ({ ...prev, [currentGroup.key]: ids }))
    }
  }

  const removeCandidate = (idx: number) => {
    if (!currentGroup) return
    const target = orderedCandidates[idx]
    if (!target) return
    const nextIds = orderedCandidates.filter((_, i) => i !== idx).map(candidateKey)
    upsertCurrentGroupModels(nextIds)
    toast.success(`已从「${currentGroup.name}」移除 ${candidateKey(target)}`, {
      description: '记得点击「保存配置」后生效。',
    })
  }

  const addCandidate = (m: AggregateAvailableModel) => {
    if (!currentGroup) return
    const id = `${m.provider}/${m.realId}`
    if (existingInCurrent.has(id.toLowerCase())) return
    const nextIds = [...orderedCandidates.map(candidateKey), id]
    upsertCurrentGroupModels(nextIds)
  }

  const handleRenameCurrent = (name: string) => {
    if (!currentGroup) return
    upsertCurrentGroupModels(orderedCandidates.map(candidateKey), name)
  }

  const handleCreateGroup = () => {
    const key = normalizeGroupKey(newKeyInput)
    if (!key || !GROUP_KEY_RE.test(key)) {
      toast.error('分组 ID 仅支持小写字母、数字与连字符')
      return
    }
    if (key === 'auto') {
      toast.error('auto 为系统保留名称，请换一个 ID')
      return
    }
    if (groups.some((g) => g.key.toLowerCase() === key)) {
      toast.error(`分组「${key}」已存在`)
      return
    }
    const displayName = newNameInput.trim() || key
    setHiddenGroupsDraft((prev) => prev.filter((k) => k.toLowerCase() !== key))
    setCustomGroupsDraft((prev) => [
      ...prev.filter((g) => g.key.toLowerCase() !== key),
      { key, name: displayName, models: [] },
    ])
    setActiveKey(key)
    setNewKeyInput('')
    setNewNameInput('')
    setCreateOpen(false)
    setPickerOpen(true)
    toast.success(`已新建分组 aggregate/${key}`, { description: '请从下方添加至少 1 个渠道模型并保存。' })
  }

  const handleDeleteCurrent = () => {
    if (!currentGroup) return
    const key = currentGroup.key
    const name = currentGroup.name
    if (currentGroup.isBuiltin) {
      setHiddenGroupsDraft((prev) => (prev.includes(key) ? prev : [...prev, key]))
      setCustomGroupsDraft((prev) => prev.filter((g) => g.key.toLowerCase() !== key.toLowerCase()))
      setPriorityDraft((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      toast.success(`已移除内置分组「${name}」`, { description: '点击「保存配置」生效，可随时一键恢复。' })
    } else {
      setCustomGroupsDraft((prev) => prev.filter((g) => g.key.toLowerCase() !== key.toLowerCase()))
      setPriorityDraft((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      toast.success(`已删除分组「${name}」`, { description: '点击「保存配置」后生效。' })
    }
  }

  const handleResetCurrent = () => {
    if (!currentGroup) return
    const key = currentGroup.key
    setCustomGroupsDraft((prev) => prev.filter((g) => g.key.toLowerCase() !== key.toLowerCase()))
    setPriorityDraft((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
    toast.success(`已恢复「${currentGroup.name}」默认成员与排序`)
  }

  const handleRestoreHiddenBuiltins = () => {
    setHiddenGroupsDraft((prev) => prev.filter((k) => !builtinKeySet.has(k)))
    toast.success('已恢复隐藏的内置分组，点击「保存配置」生效')
  }

  const handleSave = () => {
    save.mutate(
      {
        aggregatePreferFree: preferFree,
        aggregatePriority: priorityDraft,
        aggregateCustomGroups: customGroupsDraft,
        aggregateHiddenGroups: hiddenGroupsDraft,
      },
      {
        onSuccess: () => {
          onSaved?.()
        },
      },
    )
  }

  // 添加模型面板筛选
  const availableProviders = useMemo(() => {
    const counts = new Map<string, number>()
    for (const m of overview.data?.availableModels ?? []) {
      counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [overview.data])

  const filteredAvailable = useMemo(() => {
    const kw = pickerQuery.trim().toLowerCase()
    return (overview.data?.availableModels ?? []).filter((m) => {
      if (pickerProvider && m.provider !== pickerProvider) return false
      if (!kw) return true
      return (
        m.realId.toLowerCase().includes(kw) ||
        m.realName.toLowerCase().includes(kw) ||
        m.provider.toLowerCase().includes(kw) ||
        providerName(m.provider).toLowerCase().includes(kw)
      )
    })
  }, [overview.data, pickerProvider, pickerQuery, providerName])

  const copyGroupId = async (key: string) => {
    try {
      await navigator.clipboard.writeText(`aggregate/${key}`)
      toast.success(`已复制 aggregate/${key}`)
    } catch {
      toast.error('复制失败')
    }
  }

  const hasCustomOverrideForCurrent = Boolean(
    currentGroup &&
      (currentGroup.isCustomized || (priorityDraft[currentGroup.key]?.length ?? 0) > 0),
  )

  const normalizedPreview = normalizeGroupKey(newKeyInput)

  const body = (
    <div className={cn('min-w-0 space-y-4', embedded ? 'pt-1' : 'px-4 pb-4 sm:px-5 sm:pb-5')}>
      {/* 免费优先开关 */}
      <div className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-black/[0.06] bg-black/[0.015] px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
        <div className="min-w-0">
          <div className="text-[13px] font-medium">免费模型优先</div>
          <div className="text-muted-foreground text-xs leading-relaxed break-words">
            开启后未手动排序的免费（x0）渠道排在付费渠道前；自定义顺序列表严格按下方顺序优先。
          </div>
        </div>
        <Switch checked={preferFree} onCheckedChange={setPreferFree} label="免费模型优先" />
      </div>

      {overview.isLoading || routing.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-9 w-56 max-w-full" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      ) : (
        <>
          {/* 分组切换标签栏 + 新建分组 */}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {groups.map((g) => {
                const active = g.key === currentGroup?.key
                return (
                  <button
                    key={g.key}
                    type="button"
                    onClick={() => setActiveKey(g.key)}
                    className={cn(
                      'inline-flex h-8 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium whitespace-nowrap transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.98]',
                      active
                        ? 'border-black/[0.12] bg-[#1D1D1F] text-white shadow-xs dark:border-white/[0.16] dark:bg-zinc-100 dark:text-[#09090B]'
                        : 'border-black/[0.06] bg-black/[0.03] text-foreground/85 hover:bg-black/[0.06] dark:border-white/[0.08] dark:bg-white/[0.04] dark:hover:bg-white/[0.08]',
                    )}
                    title={`aggregate/${g.key}${g.isBuiltin ? '（内置分组）' : '（自定义分组）'}`}
                  >
                    <span className="max-w-[180px] min-w-0 truncate sm:max-w-[220px]" title={g.name}>{g.name}</span>
                    <span
                      className={cn(
                        'shrink-0 font-sans text-[10.5px] tabular-nums',
                        active ? 'opacity-75' : 'text-muted-foreground',
                      )}
                    >
                      {g.candidates.length}
                    </span>
                  </button>
                )
              })}
            </div>
            <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
              {hiddenBuiltins.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2.5 text-xs active:scale-[0.98]"
                  onClick={handleRestoreHiddenBuiltins}
                >
                  <RotateCcw className="size-3.5" strokeWidth={1.75} />
                  恢复内置（{hiddenBuiltins.length}）
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs active:scale-[0.98]"
                onClick={() => setCreateOpen((v) => !v)}
              >
                {createOpen ? <X className="size-3.5" strokeWidth={1.75} /> : <Plus className="size-3.5" strokeWidth={1.75} />}
                新建分组
              </Button>
            </div>
          </div>

          {/* 内联新建分组表单 */}
          {createOpen && (
            <div className="min-w-0 space-y-3 rounded-xl border border-black/[0.08] bg-black/[0.02] p-3.5 dark:border-white/[0.1] dark:bg-white/[0.03]">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="min-w-0 space-y-1">
                  <label className="text-muted-foreground text-[11px] font-medium">
                    分组 ID（英文/数字/连字符）
                  </label>
                  <Input
                    value={newKeyInput}
                    onChange={(e) => setNewKeyInput(e.target.value)}
                    aria-label="分组 ID"
                    placeholder="例如：coding-ds"
                    className="h-9 font-mono text-[16px] sm:h-8 sm:text-xs"
                  />
                  <div className="text-muted-foreground truncate font-mono text-[10.5px]" title={`aggregate/${normalizedPreview}`}>
                    调用名：aggregate/{normalizedPreview || '...'}
                  </div>
                </div>
                <div className="min-w-0 space-y-1">
                  <label className="text-muted-foreground text-[11px] font-medium">展示名称</label>
                  <Input
                    value={newNameInput}
                    onChange={(e) => setNewNameInput(e.target.value)}
                    aria-label="展示名称"
                    placeholder="例如：编码主力 DeepSeek"
                    className="h-9 text-[16px] sm:h-8 sm:text-xs"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 px-2.5 text-xs sm:h-7"
                  onClick={() => {
                    setCreateOpen(false)
                    setNewKeyInput('')
                    setNewNameInput('')
                  }}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 px-3 text-xs active:scale-[0.98] sm:h-7"
                  disabled={!normalizedPreview}
                  onClick={handleCreateGroup}
                >
                  <Plus className="size-3.5" strokeWidth={1.75} />
                  创建并添加模型
                </Button>
              </div>
            </div>
          )}

          {!currentGroup ? (
            <Empty icon={<Sparkles strokeWidth={1.75} />} title="暂无可见聚合分组">
              点击上方「新建分组」创建一个自定义聚合路由，或恢复已隐藏的内置分组。
            </Empty>
          ) : (
            <div className="min-w-0 space-y-3">
              {/* 当前分组信息栏（移动端双行舒展、桌面端紧凑对齐） */}
              <div className="min-w-0 space-y-2 rounded-xl border border-black/[0.06] bg-black/[0.015] p-3 dark:border-white/[0.07] dark:bg-white/[0.02]">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => copyGroupId(currentGroup.key)}
                      className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md bg-zinc-100 px-2 py-1 text-left font-mono text-[11.5px] font-medium text-foreground/90 transition-colors hover:bg-zinc-200/80 dark:bg-white/[0.07] dark:hover:bg-white/[0.12]"
                      title="点击复制对外调用模型 ID"
                    >
                      <span className="min-w-0 truncate" title={`aggregate/${currentGroup.key}`}>aggregate/{currentGroup.key}</span>
                      <Copy className="size-3.5 shrink-0 opacity-70" strokeWidth={1.75} />
                    </button>
                    <Badge tone={currentGroup.isBuiltin ? 'neutral' : 'info'} className="px-2 py-0 text-[10.5px]">
                      {currentGroup.isBuiltin ? (currentGroup.isCustomized ? '内置 · 已改' : '内置') : '自定义'}
                    </Badge>
                  </div>
                  <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1">
                    {currentGroup.isBuiltin && hasCustomOverrideForCurrent && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs active:scale-[0.98]"
                        onClick={handleResetCurrent}
                      >
                        <RotateCcw className="size-3.5" strokeWidth={1.75} />
                        恢复默认
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs text-red-600 hover:bg-red-500/10 hover:text-red-600 active:scale-[0.98] dark:text-red-400 dark:hover:text-red-400"
                      onClick={handleDeleteCurrent}
                    >
                      <Trash2 className="size-3.5" strokeWidth={1.75} />
                      {currentGroup.isBuiltin ? '隐藏分组' : '删除分组'}
                    </Button>
                  </div>
                </div>

                <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
                  <span className="text-muted-foreground shrink-0 text-xs">显示名称</span>
                  <Input
                    value={currentGroup.name}
                    onChange={(e) => handleRenameCurrent(e.target.value)}
                    aria-label="分组显示名称"
                    placeholder="输入分组显示名称"
                    className="h-9 w-full min-w-0 text-[16px] sm:h-7 sm:max-w-60 sm:text-xs"
                  />
                </div>
              </div>

              {/* 组内候选排序列表（<640px 响应式双层排布：长模型 ID 100% 完整可见，排序/删除按钮组在右下方对齐） */}
              {orderedCandidates.length === 0 ? (
                <div className="rounded-xl border border-dashed border-black/[0.12] px-4 py-6 text-center dark:border-white/[0.14]">
                  <div className="text-muted-foreground text-xs leading-relaxed break-words">
                    此分组还没有渠道模型，点击下方「添加渠道模型」从各家挑入；空分组不会暴露到 <code className="font-mono">/v1/models</code>。
                  </div>
                </div>
              ) : (
                <div className="divide-y divide-black/[0.06] overflow-hidden rounded-xl border border-black/[0.06] bg-white dark:divide-white/[0.07] dark:border-white/[0.07] dark:bg-[#121215]">
                  {orderedCandidates.map((c, idx) => {
                    const est = estimatePer100M(
                      {
                        provider: c.provider,
                        modelId: c.realId,
                        isFree: c.isFree,
                        priceFactor: c.price >= 0 ? c.price : undefined,
                      },
                      undefined,
                      costEst.data?.models,
                      unitRates,
                    )
                    const isOver = overIdx === idx && dragIdx !== null && dragIdx !== idx
                    const fullKey = candidateKey(c)
                    return (
                      <div
                        key={fullKey}
                        draggable={isDesktop}
                        onDragStart={(e) => {
                          if (!isDesktop) return
                          setDragIdx(idx)
                          e.dataTransfer.effectAllowed = 'move'
                        }}
                        onDragOver={(e) => {
                          e.preventDefault()
                          e.dataTransfer.dropEffect = 'move'
                          if (overIdx !== idx) setOverIdx(idx)
                        }}
                        onDragLeave={() => {
                          if (overIdx === idx) setOverIdx(null)
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          if (dragIdx !== null) moveItem(dragIdx, idx)
                          setDragIdx(null)
                          setOverIdx(null)
                        }}
                        onDragEnd={() => {
                          setDragIdx(null)
                          setOverIdx(null)
                        }}
                        className={cn(
                          'flex min-w-0 flex-col gap-2 px-3 py-2.5 transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] sm:flex-row sm:items-center sm:justify-between sm:gap-3',
                          dragIdx === idx && 'opacity-50',
                          isOver && 'bg-primary/[0.06]',
                          (c.disabled || c.online === false) && 'opacity-55',
                        )}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
                          <span
                            className="text-muted-foreground hidden shrink-0 cursor-grab sm:inline-flex"
                            title="拖拽调整优先级"
                          >
                            <GripVertical className="size-4" strokeWidth={1.75} />
                          </span>
                          <span className="bg-black/[0.05] text-foreground/80 mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-md font-sans text-[11px] font-semibold tabular-nums sm:mt-0 dark:bg-white/[0.08]">
                            {idx + 1}
                          </span>
                          <div className="mt-0.5 shrink-0 sm:mt-0">
                            <ProviderAvatar id={c.provider} name={providerName(c.provider)} size="sm" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="min-w-0 truncate font-mono text-[12px] leading-snug font-medium sm:text-[12.5px]" title={fullKey}>
                              {fullKey}
                            </div>
                            <div className="text-muted-foreground mt-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                              <span className="text-foreground/75 font-medium">{providerName(c.provider)}</span>
                              {c.isFree ? (
                                <Badge tone="success" className="h-[18px] px-1.5 py-0 text-[10px]">
                                  免费
                                </Badge>
                              ) : c.price > 0 ? (
                                <Badge tone="warning" className="h-[18px] px-1.5 py-0 font-sans text-[10px] tabular-nums">
                                  x{c.price.toLocaleString('zh-CN')}
                                </Badge>
                              ) : null}
                              {c.disabled && (
                                <Badge tone="neutral" className="h-[18px] px-1.5 py-0 text-[10px]">
                                  已停用
                                </Badge>
                              )}
                              {c.online === false && (
                                <Badge tone="neutral" className="h-[18px] px-1.5 py-0 text-[10px]">
                                  离线
                                </Badge>
                              )}
                              {est && (
                                <span className="font-sans tabular-nums" title={est.title}>
                                  1亿 Token：{est.label}
                                  {est.sublabel ? `（${est.sublabel}）` : ''}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center justify-end pl-7 sm:pl-0">
                          <div className="inline-flex shrink-0 divide-x divide-black/[0.08] overflow-hidden rounded-lg border border-black/[0.08] bg-white shadow-2xs sm:rounded-md dark:divide-white/[0.1] dark:border-white/[0.1] dark:bg-zinc-900">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveItem(idx, 0)}
                              title="置顶"
                              aria-label={`置顶 ${fullKey}`}
                              className="text-muted-foreground hover:text-foreground inline-flex h-8 w-9 cursor-pointer items-center justify-center transition-colors hover:bg-black/[0.04] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30 sm:size-7 dark:hover:bg-white/[0.06]"
                            >
                              <ArrowUpToLine className="size-3.5" strokeWidth={1.75} />
                            </button>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveItem(idx, idx - 1)}
                              title="上移"
                              aria-label={`上移 ${fullKey}`}
                              className="text-muted-foreground hover:text-foreground inline-flex h-8 w-9 cursor-pointer items-center justify-center transition-colors hover:bg-black/[0.04] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30 sm:size-7 dark:hover:bg-white/[0.06]"
                            >
                              <ArrowUp className="size-3.5" strokeWidth={1.75} />
                            </button>
                            <button
                              type="button"
                              disabled={idx === orderedCandidates.length - 1}
                              onClick={() => moveItem(idx, idx + 1)}
                              title="下移"
                              aria-label={`下移 ${fullKey}`}
                              className="text-muted-foreground hover:text-foreground inline-flex h-8 w-9 cursor-pointer items-center justify-center transition-colors hover:bg-black/[0.04] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-30 sm:size-7 dark:hover:bg-white/[0.06]"
                            >
                              <ArrowDown className="size-3.5" strokeWidth={1.75} />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeCandidate(idx)}
                              title="从分组移除"
                              aria-label={`移除 ${fullKey}`}
                              className="text-muted-foreground inline-flex h-8 w-9 cursor-pointer items-center justify-center transition-colors hover:bg-red-500/10 hover:text-red-600 active:scale-[0.98] sm:size-7 dark:hover:text-red-400"
                            >
                              <X className="size-3.5" strokeWidth={1.75} />
                            </button>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* 添加渠道模型选择器 */}
              <div className="min-w-0 space-y-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-9 w-full justify-center text-xs active:scale-[0.98] sm:h-8"
                  onClick={() => setPickerOpen((v) => !v)}
                >
                  {pickerOpen ? <X className="size-3.5" strokeWidth={1.75} /> : <Plus className="size-3.5" strokeWidth={1.75} />}
                  {pickerOpen ? '收起模型选择' : '添加渠道模型'}
                </Button>

                {pickerOpen && (
                  <div className="min-w-0 space-y-2.5 rounded-xl border border-black/[0.08] bg-black/[0.015] p-3 dark:border-white/[0.1] dark:bg-white/[0.02]">
                    <div className="relative min-w-0">
                      <Search
                        className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                        strokeWidth={1.75}
                      />
                      <Input
                        value={pickerQuery}
                        onChange={(e) => setPickerQuery(e.target.value)}
                        aria-label="搜索任意渠道模型"
                        placeholder="搜索任意渠道模型（如 deepseek / kimi / glm）"
                        className="h-9 pr-7 pl-8 text-[16px] sm:h-8 sm:text-xs"
                      />
                      {pickerQuery && (
                        <button
                          type="button"
                          onClick={() => setPickerQuery('')}
                          aria-label="清空搜索"
                          className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer p-1"
                        >
                          <X className="size-3.5" strokeWidth={1.75} />
                        </button>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPickerProvider('')}
                        aria-pressed={pickerProvider === ''}
                        className={cn(
                          'h-7 cursor-pointer rounded-md px-2.5 text-[11px] font-medium transition-colors sm:h-6 sm:px-2',
                          pickerProvider === ''
                            ? 'bg-[#1D1D1F] text-white dark:bg-zinc-100 dark:text-[#09090B]'
                            : 'bg-black/[0.05] text-muted-foreground hover:text-foreground dark:bg-white/[0.06]',
                        )}
                      >
                        全部
                      </button>
                      {availableProviders.map(([pid, cnt]) => (
                        <button
                          key={pid}
                          type="button"
                          onClick={() => setPickerProvider(pickerProvider === pid ? '' : pid)}
                          aria-pressed={pickerProvider === pid}
                          title={providerName(pid)}
                          className={cn(
                            'inline-flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-md px-2.5 text-[11px] font-medium transition-colors sm:h-6 sm:px-2',
                            pickerProvider === pid
                              ? 'bg-[#1D1D1F] text-white dark:bg-zinc-100 dark:text-[#09090B]'
                              : 'bg-black/[0.05] text-foreground/80 hover:bg-black/[0.09] dark:bg-white/[0.06]',
                          )}
                        >
                          <span className="min-w-0 truncate">{providerName(pid)}</span>
                          <span className="font-sans opacity-70 tabular-nums">{cnt}</span>
                        </button>
                      ))}
                    </div>

                    <div className="max-h-64 divide-y divide-black/[0.05] overflow-y-auto overscroll-contain rounded-lg border border-black/[0.06] bg-white dark:divide-white/[0.06] dark:border-white/[0.07] dark:bg-[#121215]">
                      {filteredAvailable.length === 0 ? (
                        <div className="text-muted-foreground px-3 py-4 text-center text-xs">
                          没有匹配的可用渠道模型
                        </div>
                      ) : (
                        filteredAvailable.map((m) => {
                          const id = `${m.provider}/${m.realId}`
                          const added = existingInCurrent.has(id.toLowerCase())
                          const est = estimatePer100M(
                            {
                              provider: m.provider,
                              modelId: m.realId,
                              isFree: m.isFree,
                              priceFactor: m.price >= 0 ? m.price : undefined,
                            },
                            undefined,
                            costEst.data?.models,
                            unitRates,
                          )
                          return (
                            <button
                              key={id}
                              type="button"
                              disabled={added}
                              onClick={() => addCandidate(m)}
                              className={cn(
                                'flex w-full min-w-0 cursor-pointer items-start justify-between gap-2 px-3 py-2.5 text-left transition-colors sm:items-center sm:py-2',
                                added
                                  ? 'cursor-default opacity-50'
                                  : 'hover:bg-black/[0.03] dark:hover:bg-white/[0.04]',
                              )}
                            >
                              <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
                                <div className="mt-0.5 shrink-0 sm:mt-0">
                                  <ProviderAvatar id={m.provider} name={providerName(m.provider)} size="sm" />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className="min-w-0 truncate font-mono text-[12px] leading-snug font-medium" title={id}>
                                    {id}
                                  </div>
                                  <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]">
                                    <span>{providerName(m.provider)}</span>
                                    {m.isFree ? (
                                      <Badge tone="success" className="h-[18px] px-1.5 py-0 text-[10px]">
                                        免费
                                      </Badge>
                                    ) : m.price > 0 ? (
                                      <Badge tone="warning" className="h-[18px] px-1.5 py-0 font-sans text-[10px] tabular-nums">
                                        x{m.price.toLocaleString('zh-CN')}
                                      </Badge>
                                    ) : null}
                                    {est && (
                                      <span className="font-sans tabular-nums">
                                        1亿 Token：{est.label}
                                        {est.sublabel ? `（${est.sublabel}）` : ''}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>
                              <span className="text-muted-foreground mt-0.5 inline-flex shrink-0 items-center gap-1 text-[11px] font-medium sm:mt-0">
                                {added ? (
                                  <>
                                    <Check className="size-3.5 text-[#30D158]" strokeWidth={1.75} />
                                    已添加
                                  </>
                                ) : (
                                  <>
                                    <Plus className="size-3.5" strokeWidth={1.75} />
                                    添加
                                  </>
                                )}
                              </span>
                            </button>
                          )
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div
            className={cn(
              'flex min-w-0 flex-wrap items-center justify-between gap-2 pt-1',
              embedded &&
                'sticky bottom-0 z-10 border-t border-black/[0.06] bg-white/92 pt-2.5 pb-1 backdrop-blur-md dark:border-white/[0.07] dark:bg-[#121215]/92',
            )}
          >
            <span className="text-muted-foreground min-w-0 flex-1 text-xs leading-relaxed break-words">
              支持新建/删除分组及任意渠道模型的增删与拖拽排序，保存后双分片即时生效。
            </span>
            {embedded && (
              <Button
                type="button"
                size="sm"
                disabled={!dirty || save.isPending}
                onClick={handleSave}
              >
                {save.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Save strokeWidth={1.75} />}
                保存配置
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  )

  if (embedded) return body

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-start">
        <div className="flex min-w-0 items-start gap-3">
          <span className="bg-primary/10 text-primary inline-flex size-9 shrink-0 items-center justify-center rounded-xl">
            <Sparkles className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <CardTitle className="text-[15px]">聚合路由管理（Aggregate）</CardTitle>
            <CardDescription className="mt-1">
              新建/删除聚合分组、增删各渠道模型并自定义调用优先级，默认开启免费优先与新版 -1214 优先。
            </CardDescription>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          disabled={!dirty || save.isPending}
          onClick={handleSave}
          variant="outline"
          className="self-end sm:self-auto"
        >
          {save.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Save strokeWidth={1.75} />}
          保存配置
        </Button>
      </CardHeader>
      {body}
    </Card>
  )
}
