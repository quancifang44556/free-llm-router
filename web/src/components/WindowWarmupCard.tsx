import { AlertTriangle, CalendarClock, Play, RotateCcw } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Switch } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  useRunWindowWarmup,
  useSaveWindowWarmup,
  useWindowWarmup,
  type WindowWarmupConfig,
} from '@/lib/config'
import { useProviders } from '@/lib/queries'
import { cn, fmtDateTime, fmtInt } from '@/lib/utils'

const DEFAULT_TIMEOUT_SEC = 25

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * 每日配额窗口预热配置卡（独立组件，最小侵入挂载至 ConfigPage）。
 *
 * - 严格默认关闭（Fail-Safe）：必须显式开启开关并配置目标供应商（或带供应商前缀模型）才触发；
 * - 显式警示主动探针会真实消耗上游配额并增加风控暴露面；
 * - 遵循 Modern Web Guidance 表单规范：原生 form 提交、label/aria 关联、blur/submit 校验、错误聚焦与 live 播报。
 */
export function WindowWarmupCard() {
  const headingId = useId()
  const baseId = useId()
  const q = useWindowWarmup()
  const providersQ = useProviders()
  const save = useSaveWindowWarmup()
  const run = useRunWindowWarmup()

  const [form, setForm] = useState<WindowWarmupConfig | null>(null)
  const [timeoutSec, setTimeoutSec] = useState<number>(DEFAULT_TIMEOUT_SEC)
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [submitted, setSubmitted] = useState(false)
  const [targetWarn, setTargetWarn] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')

  const timeRef = useRef<HTMLInputElement>(null)
  const maxRef = useRef<HTMLInputElement>(null)
  const timeoutRef = useRef<HTMLInputElement>(null)
  const targetRef = useRef<HTMLFieldSetElement>(null)
  const modelRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (q.data?.config) {
      setForm(q.data.config)
      const sec = Math.round((q.data.config.timeoutMs || DEFAULT_TIMEOUT_SEC * 1000) / 1000)
      setTimeoutSec(Number.isFinite(sec) ? Math.min(60, Math.max(3, sec)) : DEFAULT_TIMEOUT_SEC)
      setTouched({})
      setSubmitted(false)
      setTargetWarn(false)
    }
  }, [q.data])

  const providerCatalog = useMemo(() => {
    const list = (providersQ.data?.providers ?? []).filter((p) => p.capabilities.chat)
    const disabledSet = new Set((providersQ.data?.disabled ?? []).map((id) => id.toLowerCase()))
    const knownIds = new Set(list.map((p) => p.id.toLowerCase()))
    return { list, disabledSet, knownIds }
  }, [providersQ.data])

  const modelPrefixProvider = useMemo(() => {
    const clean = (form?.model ?? '').trim()
    const slash = clean.indexOf('/')
    if (slash <= 0) return ''
    const prefix = clean.slice(0, slash).trim().toLowerCase()
    if (providerCatalog.knownIds.size === 0) return prefix
    return providerCatalog.knownIds.has(prefix) ? prefix : ''
  }, [form?.model, providerCatalog.knownIds])

  const selectedProviders = form?.providers ?? []
  const hasExplicitTarget = selectedProviders.length > 0 || modelPrefixProvider !== ''

  const timeOk = !!form && /^([01]?\d|2[0-3]):[0-5]\d$/.test(form.scheduleTime.trim())
  const maxOk = !!form && Number.isInteger(form.maxAccounts) && form.maxAccounts >= 1 && form.maxAccounts <= 50
  const timeoutOk = Number.isInteger(timeoutSec) && timeoutSec >= 3 && timeoutSec <= 60
  const targetOk = !form?.enabled || hasExplicitTarget

  const showTimeErr = (submitted || touched.time) && !timeOk
  const showMaxErr = (submitted || touched.max) && !maxOk
  const showTimeoutErr = (submitted || touched.timeout) && !timeoutOk
  const showTargetErr = (submitted || targetWarn) && !hasExplicitTarget && (Boolean(form?.enabled) || targetWarn)

  const savedTimeoutSec = q.data?.config
    ? Math.min(60, Math.max(3, Math.round((q.data.config.timeoutMs || DEFAULT_TIMEOUT_SEC * 1000) / 1000)))
    : DEFAULT_TIMEOUT_SEC

  const dirty =
    !!form &&
    !!q.data?.config &&
    (form.enabled !== q.data.config.enabled ||
      form.scheduleTime.trim() !== q.data.config.scheduleTime ||
      form.model.trim() !== q.data.config.model ||
      form.maxAccounts !== q.data.config.maxAccounts ||
      timeoutSec !== savedTimeoutSec ||
      !arraysEqual(form.providers, q.data.config.providers))

  const toggleProvider = (id: string) => {
    const normalized = id.toLowerCase()
    setForm((prev) => {
      if (!prev) return prev
      const exists = prev.providers.includes(normalized)
      const next = exists ? prev.providers.filter((p) => p !== normalized) : [...prev.providers, normalized]
      return { ...prev, providers: next }
    })
    setTargetWarn(false)
  }

  const handleReset = () => {
    if (!q.data?.config) return
    setForm(q.data.config)
    setTimeoutSec(savedTimeoutSec)
    setTouched({})
    setSubmitted(false)
    setTargetWarn(false)
    setLiveMsg('已还原未保存的更改')
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    setSubmitted(true)
    if (!form) return
    if (!targetOk) {
      setLiveMsg('开启每日预热前，请至少选择一个目标供应商，或填写带供应商前缀的模型')
      targetRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      modelRef.current?.focus()
      return
    }
    if (!timeOk) {
      setLiveMsg('请填写合法的 24 小时制时刻（如 08:00）')
      timeRef.current?.focus()
      return
    }
    if (!maxOk) {
      setLiveMsg('单次最多预热账号数需为 1 至 50 之间的整数')
      maxRef.current?.focus()
      return
    }
    if (!timeoutOk) {
      setLiveMsg('单次探针超时需为 3 至 60 秒之间的整数')
      timeoutRef.current?.focus()
      return
    }
    setLiveMsg('')
    save.mutate(
      {
        enabled: form.enabled,
        scheduleTime: form.scheduleTime.trim(),
        providers: form.providers,
        model: form.model.trim(),
        maxAccounts: form.maxAccounts,
        timeoutMs: timeoutSec * 1000,
      },
      {
        onSuccess: (res) => {
          setLiveMsg(res.config.enabled ? `已保存并启用，将在每日 ${res.config.scheduleTime}（UTC+8）预热` : '已保存，定时预热处于关闭状态')
        },
      },
    )
  }

  const handleManualRun = () => {
    if (!form) return
    if (!hasExplicitTarget) {
      setTargetWarn(true)
      setLiveMsg('请先选择至少一个目标供应商，或填写带供应商前缀的模型后再手动预热')
      targetRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      modelRef.current?.focus()
      return
    }
    setTargetWarn(false)
    setLiveMsg('正在串行发送预热探针…')
    run.mutate(
      {
        force: true,
        providers: form.providers,
        ...(form.model.trim() !== '' ? { model: form.model.trim() } : {}),
        ...(timeoutOk ? { timeoutMs: timeoutSec * 1000 } : {}),
      },
      {
        onSuccess: (res) => {
          const s = res.summary
          setLiveMsg(`手动预热完成：探测 ${s.total}，成功 ${s.succeeded}，失败 ${s.failed}，跳过 ${s.skipped}`)
        },
      },
    )
  }

  const last = q.data?.state.lastSummary
  const failedItems = useMemo(() => (last?.results ?? []).filter((r) => !r.ok).slice(0, 5), [last])

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} noValidate aria-labelledby={headingId}>
        <CardHeader className="flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="bg-primary/10 text-primary mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg [&>svg]:size-4">
              <CalendarClock strokeWidth={1.75} />
            </div>
            <div className="min-w-0 flex-1">
              <CardTitle id={headingId}>每日配额窗口预热</CardTitle>
              <CardDescription>
                在指定北京时间整点向选定供应商的健康账号串行发送极小 <code className="font-mono text-[12px]">max_tokens: 1</code> 探针，提前激活 5 小时滚动配额窗口；按北京时间自然日幂等去重，默认严格关闭。
              </CardDescription>
            </div>
          </div>
          {form && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {dirty && (
                <Button type="button" variant="ghost" size="sm" onClick={handleReset} disabled={save.isPending}>
                  <RotateCcw className="size-3.5" strokeWidth={1.75} />
                  <span>还原</span>
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={run.isPending}
                onClick={handleManualRun}
              >
                <Play className="size-3.5" strokeWidth={1.75} />
                <span>{run.isPending ? '预热中…' : '立即预热'}</span>
              </Button>
              <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                {save.isPending ? '保存中…' : '保存'}
              </Button>
            </div>
          )}
        </CardHeader>

        {!form ? (
          <div className="px-4 pb-5 sm:px-5">
            <Skeleton className="h-32" />
          </div>
        ) : (
          <div className="space-y-4 px-4 pb-5 sm:px-5">
            {/* 醒目的主动耗额与风控提示 */}
            <div
              role="note"
              className="flex items-start gap-2.5 rounded-xl border border-[#FF9F0A]/35 bg-[#FF9F0A]/10 px-3.5 py-2.5 text-xs leading-relaxed text-[#8A4B00] dark:border-[#FF9F0A]/30 dark:bg-[#FF9F0A]/12 dark:text-[#FFD180]"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[#D97706] dark:text-[#FF9F0A]" strokeWidth={1.9} />
              <div className="min-w-0 flex-1">
                <span className="font-semibold">主动耗额与风控风险提示：</span>
                开启或点击「立即预热」会向所选供应商的账号主动发起真实上游对话请求（锁定 <code className="font-mono">X-FLR-Account</code>、每次 <code className="font-mono">max_tokens: 1</code>），这会<strong>真实消耗账号配额/请求次数并增加上游风控暴露面</strong>。本功能默认严格关闭，须显式选定目标后才触发；已停用、待重登、冷却中、续期退避及风控锁定中的账号会自动跳过。
              </div>
            </div>

            {/* 启用主开关 */}
            <div className="flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  <span>启用每日定时预热</span>
                  <Badge tone={form.enabled ? 'success' : 'neutral'} dot>
                    {form.enabled ? `每日 ${form.scheduleTime}（UTC+8）` : '已关闭（默认）'}
                  </Badge>
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs">
                  整点 Cron 仅在到达设定小时且当日尚未自动运行过时串行探测目标健康账号；配置与去重状态同步写入国内与国际双分片。
                </div>
              </div>
              <Switch
                label="启用每日定时预热"
                checked={form.enabled}
                onCheckedChange={(enabled) => {
                  setForm((f) => (f ? { ...f, enabled } : f))
                  if (!enabled) setTargetWarn(false)
                }}
              />
            </div>

            {/* 目标供应商选择（可视化多选芯片组，避免盲敲拼错 ID） */}
            <fieldset
              ref={targetRef}
              aria-describedby={showTargetErr ? `${baseId}-target-err` : `${baseId}-target-hint`}
              className={cn(
                'min-w-0 rounded-xl border px-3.5 py-3',
                showTargetErr && 'border-[#FF453A]/70',
              )}
            >
              <legend className="px-1 text-xs font-medium">
                目标供应商（必选其一，或在下方模型中填写 <code className="font-mono">供应商/模型</code>）
              </legend>
              <div id={`${baseId}-target-hint`} className="text-muted-foreground mb-2.5 text-xs">
                仅对勾选的供应商账号发送探针；为防止误耗全池配额，留空且未指定带供应商前缀模型时不会触发任何外发请求。
              </div>

              {providersQ.isLoading ? (
                <Skeleton className="h-9" />
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {providerCatalog.list.map((p) => {
                    const pid = p.id.toLowerCase()
                    const active = form.providers.includes(pid)
                    const isDisabledProvider = providerCatalog.disabledSet.has(pid)
                    return (
                      <button
                        key={p.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleProvider(pid)}
                        className={cn(
                          'inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all active:scale-[0.98]',
                          active
                            ? 'border-primary bg-primary/10 text-primary shadow-2xs'
                            : 'border-black/[0.08] bg-transparent text-foreground hover:bg-black/[0.03] dark:border-white/[0.1] dark:hover:bg-white/[0.05]',
                          isDisabledProvider && 'opacity-60',
                        )}
                      >
                        <span className="font-mono">{p.id}</span>
                        <span className="text-muted-foreground font-normal">{p.name}</span>
                        {isDisabledProvider && <span className="text-[11px]">（已禁用）</span>}
                      </button>
                    )
                  })}
                  {form.providers
                    .filter((pid) => !providerCatalog.knownIds.has(pid))
                    .map((pid) => (
                      <button
                        key={pid}
                        type="button"
                        aria-pressed={true}
                        onClick={() => toggleProvider(pid)}
                        className="border-primary bg-primary/10 text-primary inline-flex cursor-pointer items-center gap-1 rounded-lg border px-2.5 py-1.5 font-mono text-xs font-medium"
                      >
                        <span>{pid}</span>
                      </button>
                    ))}
                </div>
              )}

              {showTargetErr && (
                <div id={`${baseId}-target-err`} className="mt-2 text-xs text-[#D70015] dark:text-[#FF453A]">
                  请至少勾选一个目标供应商，或在「预热模型」中填写带供应商前缀的模型（例如 buddy/deepseek-v4.1-flash）。
                </div>
              )}
            </fieldset>

            {/* 参数网格 */}
            <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="min-w-0">
                <label htmlFor={`${baseId}-time`} className="mb-1 block text-xs font-medium">
                  触发时刻（UTC+8）
                </label>
                <Input
                  ref={timeRef}
                  id={`${baseId}-time`}
                  name="scheduleTime"
                  value={form.scheduleTime}
                  onChange={(e) => setForm((f) => (f ? { ...f, scheduleTime: e.target.value } : f))}
                  onBlur={() => setTouched((t) => ({ ...t, time: true }))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-invalid={showTimeErr ? 'true' : 'false'}
                  aria-describedby={showTimeErr ? `${baseId}-time-err` : `${baseId}-time-hint`}
                  placeholder="08:00"
                  className={cn('h-9 font-mono text-xs', showTimeErr && 'border-[#FF453A]')}
                />
                {showTimeErr ? (
                  <div id={`${baseId}-time-err`} className="mt-1 text-xs text-[#D70015] dark:text-[#FF453A]">
                    请输入 24 小时制时刻（如 08:00）
                  </div>
                ) : (
                  <div id={`${baseId}-time-hint`} className="text-muted-foreground mt-1 text-[11.5px]">
                    按整点匹配，如 08:00
                  </div>
                )}
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-max`} className="mb-1 block text-xs font-medium">
                  单次最多账号数（1–50）
                </label>
                <Input
                  ref={maxRef}
                  id={`${baseId}-max`}
                  name="maxAccounts"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={50}
                  value={Number.isNaN(form.maxAccounts) ? '' : form.maxAccounts}
                  onChange={(e) =>
                    setForm((f) =>
                      f
                        ? { ...f, maxAccounts: e.target.value === '' ? Number.NaN : Number(e.target.value) }
                        : f,
                    )
                  }
                  onBlur={() => setTouched((t) => ({ ...t, max: true }))}
                  aria-invalid={showMaxErr ? 'true' : 'false'}
                  aria-describedby={showMaxErr ? `${baseId}-max-err` : undefined}
                  className={cn('h-9 tabular-nums text-xs', showMaxErr && 'border-[#FF453A]')}
                />
                {showMaxErr && (
                  <div id={`${baseId}-max-err`} className="mt-1 text-xs text-[#D70015] dark:text-[#FF453A]">
                    请输入 1 至 50 之间的整数
                  </div>
                )}
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-timeout`} className="mb-1 block text-xs font-medium">
                  单次探针超时（秒，3–60）
                </label>
                <Input
                  ref={timeoutRef}
                  id={`${baseId}-timeout`}
                  name="timeoutSec"
                  type="number"
                  inputMode="numeric"
                  min={3}
                  max={60}
                  value={Number.isNaN(timeoutSec) ? '' : timeoutSec}
                  onChange={(e) => setTimeoutSec(e.target.value === '' ? Number.NaN : Number(e.target.value))}
                  onBlur={() => setTouched((t) => ({ ...t, timeout: true }))}
                  aria-invalid={showTimeoutErr ? 'true' : 'false'}
                  aria-describedby={showTimeoutErr ? `${baseId}-timeout-err` : undefined}
                  className={cn('h-9 tabular-nums text-xs', showTimeoutErr && 'border-[#FF453A]')}
                />
                {showTimeoutErr && (
                  <div id={`${baseId}-timeout-err`} className="mt-1 text-xs text-[#D70015] dark:text-[#FF453A]">
                    请输入 3 至 60 之间的整数
                  </div>
                )}
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-model`} className="mb-1 block text-xs font-medium">
                  预热模型（可选）
                </label>
                <Input
                  ref={modelRef}
                  id={`${baseId}-model`}
                  name="model"
                  value={form.model}
                  onChange={(e) => {
                    setForm((f) => (f ? { ...f, model: e.target.value } : f))
                    setTargetWarn(false)
                  }}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="留空自动选轻量模型"
                  className="h-9 font-mono text-xs"
                />
                <div className="text-muted-foreground mt-1 text-[11.5px]">
                  如 <code className="font-mono">deepseek-v4.1-flash</code>
                </div>
              </div>
            </div>

            {/* 最近一次预热执行记录 */}
            {last && (
              <div className="rounded-xl border bg-black/[0.015] px-3.5 py-2.5 text-xs dark:bg-white/[0.02]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-medium">
                    <span>
                      最近预热：{last.trigger === 'cron' ? '定时触发' : '手动触发'}（{last.day}）
                    </span>
                    <Badge tone={last.failed === 0 ? 'success' : 'warning'}>
                      成功 {fmtInt(last.succeeded)} / {fmtInt(last.total)}
                    </Badge>
                  </div>
                  <span className="text-muted-foreground tabular-nums">{fmtDateTime(last.at)}</span>
                </div>
                <div className="text-muted-foreground mt-1">
                  共探测 {fmtInt(last.total)} 个账号，成功 {fmtInt(last.succeeded)}，失败 {fmtInt(last.failed)}，跳过 {fmtInt(last.skipped)}。
                </div>
                {failedItems.length > 0 && (
                  <ul className="mt-2 space-y-1 border-t border-black/[0.06] pt-2 dark:border-white/[0.08]">
                    {failedItems.map((item) => (
                      <li key={`${item.realm}-${item.uid}`} className="text-muted-foreground flex flex-wrap items-baseline gap-1.5 font-mono text-[11px]">
                        <span className="text-foreground font-medium">
                          {item.provider}/{item.uidPrefix}
                        </span>
                        <span className="text-[#D70015] dark:text-[#FF453A]">
                          {item.timedOut ? '超时' : item.status > 0 ? `HTTP ${item.status}` : '异常'}
                        </span>
                        {item.error && <span className="break-all font-sans">{item.error}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div role="status" aria-live="polite" className="text-muted-foreground min-h-4 text-xs">
              {liveMsg}
            </div>
          </div>
        )}
      </form>
    </Card>
  )
}
