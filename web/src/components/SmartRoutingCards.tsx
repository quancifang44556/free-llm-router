import {
  Activity,
  CalendarClock,
  Eye,
  EyeOff,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Switch } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  type IntentCategory,
  type IntentRoutingConfig,
  type OtelConfig,
  type OtelTestResult,
  type WindowWarmupConfig,
  useClearIntentDecisions,
  useIntentDecisions,
  useIntentRoutingConfig,
  useOtelConfig,
  useRunWindowWarmup,
  useSaveIntentRouting,
  useSaveOtelConfig,
  useSaveWindowWarmup,
  useTestOtel,
  useWindowWarmup,
} from '@/lib/config'
import { cn, fmtDateTime, fmtInt } from '@/lib/utils'

function CardHead({
  id,
  icon,
  title,
  desc,
  action,
}: {
  id: string
  icon: ReactNode
  title: string
  desc: string
  action?: ReactNode
}) {
  return (
    <CardHeader className="flex min-w-0 flex-col items-stretch gap-3 sm:flex-row sm:items-start">
      <div className="flex w-full min-w-0 flex-1 items-start gap-3 sm:w-auto">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-black/[0.04] text-muted-foreground dark:bg-white/[0.06] [&_svg]:size-4">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <CardTitle id={id} className="break-words [overflow-wrap:anywhere]">
            {title}
          </CardTitle>
          <CardDescription className="mt-1 leading-relaxed break-words [overflow-wrap:anywhere]">
            {desc}
          </CardDescription>
        </div>
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 sm:justify-start">{action}</div>}
    </CardHeader>
  )
}

function isValidHttpUrl(v: string): boolean {
  const s = v.trim()
  if (s === '') return true
  try {
    const u = new URL(s)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

const INTENT_LABELS: { key: IntentCategory; label: string; placeholder: string }[] = [
  { key: 'simple', label: '简单问答（simple）', placeholder: '如 aggregate/glm-5-3-flash' },
  { key: 'coding', label: '编码与工具（coding）', placeholder: '如 buddy/deepseek-v4.1-flash' },
  { key: 'reasoning', label: '深度推理（reasoning）', placeholder: '如 workbuddy/claude-sonnet-4-5' },
  { key: 'default', label: '默认兜底（default）', placeholder: '如 aggregate/auto' },
]

// ── 1. 意图路由配置与最近决策追踪卡 ──

export function IntentRoutingCard() {
  const headingId = useId()
  const baseId = useId()
  const q = useIntentRoutingConfig()
  const save = useSaveIntentRouting()
  const decisions = useIntentDecisions(true)
  const clearDec = useClearIntentDecisions()

  const [form, setForm] = useState<IntentRoutingConfig | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [submitted, setSubmitted] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')
  const vmRef = useRef<HTMLInputElement>(null)
  const epRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (q.data) {
      setForm(q.data)
      setApiKeyDraft('')
      setClearApiKey(false)
      setTouched({})
      setSubmitted(false)
    }
  }, [q.data])

  const vmVal = form?.virtualModel.trim() ?? ''
  const vmErr = vmVal === '' || /\s/.test(vmVal) ? '虚拟模型名不能为空且不能包含空格' : ''
  const epVal = form?.classifier.endpoint.trim() ?? ''
  const epErr =
    form?.classifier.enabled && epVal === ''
      ? '启用分类小模型时必须填写端点地址'
      : !isValidHttpUrl(epVal)
        ? '端点地址必须是合法的 http 或 https 地址'
        : ''
  const timeoutVal = form?.classifier.timeoutMs ?? 2500
  const timeoutErr =
    !Number.isFinite(timeoutVal) || timeoutVal < 300 || timeoutVal > 15_000
      ? '超时范围需在 300 至 15000 毫秒之间'
      : ''

  const showVmErr = (submitted || touched.vm) && vmErr !== ''
  const showEpErr = (submitted || touched.ep) && epErr !== ''
  const showTimeoutErr = (submitted || touched.timeout) && timeoutErr !== ''

  const dirty =
    !!form &&
    !!q.data &&
    (JSON.stringify(form) !== JSON.stringify(q.data) || apiKeyDraft.trim() !== '' || clearApiKey)

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    setSubmitted(true)
    if (!form) return
    if (vmErr) {
      setLiveMsg(vmErr)
      vmRef.current?.focus()
      return
    }
    if (epErr) {
      setLiveMsg(epErr)
      epRef.current?.focus()
      return
    }
    if (timeoutErr) {
      setLiveMsg(timeoutErr)
      return
    }
    setLiveMsg('')
    save.mutate(
      {
        enabled: form.enabled,
        virtualModel: form.virtualModel.trim(),
        routes: { ...form.routes },
        classifier: {
          enabled: form.classifier.enabled,
          endpoint: form.classifier.endpoint.trim(),
          model: form.classifier.model.trim(),
          timeoutMs: Math.round(form.classifier.timeoutMs),
          ...(apiKeyDraft.trim() !== '' ? { apiKey: apiKeyDraft.trim() } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
        },
      },
      {
        onSuccess: () => {
          setApiKeyDraft('')
          setClearApiKey(false)
          setLiveMsg('意图路由配置已保存')
        },
      },
    )
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} noValidate aria-labelledby={headingId}>
        <CardHead
          id={headingId}
          icon={<Sparkles strokeWidth={1.75} />}
          title="意图路由（Intent Routing）"
          desc="请求命中虚拟模型名时按对话意图自动分流到不同目标模型；默认关闭，启用后默认使用零延迟启发式规则，也可按需接入外部 OpenAI 兼容小模型并带超时安全回落。"
          action={
            form && (
              <>
                {dirty && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (q.data) setForm(q.data)
                      setApiKeyDraft('')
                      setClearApiKey(false)
                      setSubmitted(false)
                    }}
                  >
                    还原
                  </Button>
                )}
                <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                  {save.isPending ? '保存中…' : '保存'}
                </Button>
              </>
            )
          }
        />

        {!form ? (
          <div className="space-y-3 px-5 pb-5">
            <Skeleton className="h-14" />
            <Skeleton className="h-24" />
          </div>
        ) : (
          <div className="space-y-4 px-4 pb-5 sm:px-5">
            <div className="flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  <span>启用意图路由</span>
                  <Badge tone={form.enabled ? 'success' : 'neutral'} dot>
                    {form.enabled ? form.virtualModel : '未启用'}
                  </Badge>
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                  开启后客户端请求触发虚拟模型名时自动分流，并在响应头返回实际命中意图与目标模型。
                </div>
              </div>
              <Switch
                label="启用意图路由"
                checked={form.enabled}
                onCheckedChange={(enabled) => setForm((f) => (f ? { ...f, enabled } : f))}
              />
            </div>

            <div className="min-w-0">
              <label htmlFor={`${baseId}-vm`} className="mb-1 block text-xs font-medium">
                触发虚拟模型名
              </label>
              <Input
                ref={vmRef}
                id={`${baseId}-vm`}
                name="virtualModel"
                value={form.virtualModel}
                onChange={(e) => setForm((f) => (f ? { ...f, virtualModel: e.target.value } : f))}
                onBlur={() => setTouched((t) => ({ ...t, vm: true }))}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={showVmErr ? 'true' : 'false'}
                aria-describedby={showVmErr ? `${baseId}-vm-err` : undefined}
                placeholder="intent/auto"
                className={cn('h-9 font-mono text-[12.5px] sm:max-w-xs', showVmErr && 'border-danger')}
              />
              {showVmErr && (
                <div id={`${baseId}-vm-err`} className="text-danger mt-1 text-xs">
                  {vmErr}
                </div>
              )}
            </div>

            <fieldset className="space-y-2.5 rounded-xl border p-3.5">
              <legend className="px-1 text-xs font-medium">意图分类目标模型</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {INTENT_LABELS.map((item) => {
                  const id = `${baseId}-r-${item.key}`
                  return (
                    <div key={item.key} className="min-w-0">
                      <label htmlFor={id} className="text-muted-foreground mb-1 block text-[11.5px]">
                        {item.label}
                      </label>
                      <Input
                        id={id}
                        name={`route_${item.key}`}
                        value={form.routes[item.key] ?? ''}
                        onChange={(e) =>
                          setForm((f) =>
                            f ? { ...f, routes: { ...f.routes, [item.key]: e.target.value } } : f,
                          )
                        }
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        placeholder={item.placeholder}
                        className="h-8 font-mono text-xs"
                      />
                    </div>
                  )
                })}
              </div>
            </fieldset>

            <fieldset className="space-y-3 rounded-xl border p-3.5">
              <legend className="px-1 text-xs font-medium">可选轻量 OpenAI 兼容分类小模型</legend>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium">启用小模型辅助分类</div>
                  <div className="text-muted-foreground mt-0.5 text-xs">
                    关闭时使用零延迟本地启发式规则；开启后超时或失败自动安全回落默认路由。
                  </div>
                </div>
                <Switch
                  label="启用小模型辅助分类"
                  checked={form.classifier.enabled}
                  onCheckedChange={(enabled) =>
                    setForm((f) => (f ? { ...f, classifier: { ...f.classifier, enabled } } : f))
                  }
                />
              </div>

              {form.classifier.enabled && (
                <div className="grid gap-3 pt-1 sm:grid-cols-2">
                  <div className="min-w-0 sm:col-span-2">
                    <label htmlFor={`${baseId}-ep`} className="text-muted-foreground mb-1 block text-[11.5px]">
                      分类端点 URL（OpenAI 兼容接口）
                    </label>
                    <Input
                      ref={epRef}
                      id={`${baseId}-ep`}
                      name="classifierEndpoint"
                      type="url"
                      value={form.classifier.endpoint}
                      onChange={(e) =>
                        setForm((f) =>
                          f ? { ...f, classifier: { ...f.classifier, endpoint: e.target.value } } : f,
                        )
                      }
                      onBlur={() => setTouched((t) => ({ ...t, ep: true }))}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={showEpErr ? 'true' : 'false'}
                      aria-describedby={showEpErr ? `${baseId}-ep-err` : undefined}
                      placeholder="https://api.example.com/v1/chat/completions"
                      className={cn('h-8 font-mono text-xs', showEpErr && 'border-danger')}
                    />
                    {showEpErr && (
                      <div id={`${baseId}-ep-err`} className="text-danger mt-1 text-xs">
                        {epErr}
                      </div>
                    )}
                  </div>

                  <div className="min-w-0">
                    <label htmlFor={`${baseId}-cm`} className="text-muted-foreground mb-1 block text-[11.5px]">
                      分类模型名
                    </label>
                    <Input
                      id={`${baseId}-cm`}
                      name="classifierModel"
                      value={form.classifier.model}
                      onChange={(e) =>
                        setForm((f) =>
                          f ? { ...f, classifier: { ...f.classifier, model: e.target.value } } : f,
                        )
                      }
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="如 gpt-4o-mini 或 qwen-turbo"
                      className="h-8 font-mono text-xs"
                    />
                  </div>

                  <div className="min-w-0">
                    <label htmlFor={`${baseId}-to`} className="text-muted-foreground mb-1 block text-[11.5px]">
                      超时上限（毫秒，300–15000）
                    </label>
                    <Input
                      id={`${baseId}-to`}
                      name="classifierTimeoutMs"
                      type="number"
                      inputMode="numeric"
                      min={300}
                      max={15000}
                      value={Number.isNaN(form.classifier.timeoutMs) ? '' : form.classifier.timeoutMs}
                      onChange={(e) =>
                        setForm((f) =>
                          f
                            ? {
                                ...f,
                                classifier: {
                                  ...f.classifier,
                                  timeoutMs: e.target.value === '' ? Number.NaN : Number(e.target.value),
                                },
                              }
                            : f,
                        )
                      }
                      onBlur={() => setTouched((t) => ({ ...t, timeout: true }))}
                      aria-invalid={showTimeoutErr ? 'true' : 'false'}
                      aria-describedby={showTimeoutErr ? `${baseId}-to-err` : undefined}
                      className={cn('h-8 tabular-nums text-xs', showTimeoutErr && 'border-danger')}
                    />
                    {showTimeoutErr && (
                      <div id={`${baseId}-to-err`} className="text-danger mt-1 text-xs">
                        {timeoutErr}
                      </div>
                    )}
                  </div>

                  <div className="min-w-0 sm:col-span-2">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor={`${baseId}-ck`} className="text-muted-foreground text-[11.5px]">
                        分类端点 API Key（AES-GCM 加密落库，保存后不回显明文）
                      </label>
                      {form.classifier.hasApiKey && !clearApiKey && (
                        <div className="flex items-center gap-2">
                          <Badge tone="success">已加密保存</Badge>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[11px]"
                            onClick={() => {
                              setClearApiKey(true)
                              setApiKeyDraft('')
                            }}
                          >
                            清除密钥
                          </Button>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Input
                        id={`${baseId}-ck`}
                        name="classifierApiKey"
                        type={showKey ? 'text' : 'password'}
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={apiKeyDraft}
                        onChange={(e) => {
                          setApiKeyDraft(e.target.value)
                          if (e.target.value !== '') setClearApiKey(false)
                        }}
                        placeholder={
                          form.classifier.hasApiKey && !clearApiKey
                            ? '已配置（留空保持不变，输入新值将覆盖）'
                            : '可选，输入 Bearer 密钥'
                        }
                        className="h-8 flex-1 font-mono text-xs"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-pressed={showKey}
                        aria-label={showKey ? '隐藏分类密钥' : '显示分类密钥'}
                        onClick={() => setShowKey((v) => !v)}
                      >
                        {showKey ? <EyeOff strokeWidth={1.75} /> : <Eye strokeWidth={1.75} />}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </fieldset>

            {/* 最近决策追踪 */}
            <div className="space-y-2 rounded-xl border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium">
                  最近意图决策追踪（仅保留内存元数据，不存原文）
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    disabled={decisions.isFetching}
                    onClick={() => decisions.refetch()}
                  >
                    刷新
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={clearDec.isPending || !(decisions.data && decisions.data.length > 0)}
                    onClick={() => clearDec.mutate()}
                  >
                    <Trash2 className="size-3.5" strokeWidth={1.75} /> 清空
                  </Button>
                </div>
              </div>
              {!decisions.data || decisions.data.length === 0 ? (
                <div className="text-muted-foreground py-2 text-xs">暂无决策记录。</div>
              ) : (
                <div className="divide-y rounded-lg border text-xs">
                  {decisions.data.slice(0, 8).map((d) => (
                    <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Badge tone={d.classifier === 'fallback' ? 'warning' : 'neutral'}>{d.intent}</Badge>
                        <span className="font-mono text-[11.5px] break-all">{d.targetModel}</span>
                        <span className="text-muted-foreground">({d.classifier})</span>
                      </div>
                      <div className="text-muted-foreground tabular-nums text-[11px]">
                        {d.latencyMs}ms · {fmtDateTime(d.at)}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div role="status" aria-live="polite" className="text-muted-foreground min-h-4 text-xs">
              {liveMsg}
            </div>
          </div>
        )}
      </form>
    </Card>
  )
}

// ── 2. 每日配额窗口预热配置与手动触发卡 ──

export function WindowWarmupCard() {
  const headingId = useId()
  const baseId = useId()
  const q = useWindowWarmup()
  const save = useSaveWindowWarmup()
  const run = useRunWindowWarmup()

  const [form, setForm] = useState<WindowWarmupConfig | null>(null)
  const [providersText, setProvidersText] = useState('')
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [submitted, setSubmitted] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')
  const timeRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (q.data?.config) {
      setForm(q.data.config)
      setProvidersText(q.data.config.providers.join(', '))
      setTouched({})
      setSubmitted(false)
    }
  }, [q.data])

  const parsedProviders = providersText
    .split(/[,，\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)

  const timeOk = !!form && /^([01]?\d|2[0-3]):[0-5]\d$/.test(form.scheduleTime.trim())
  const maxOk = !!form && Number.isInteger(form.maxAccounts) && form.maxAccounts >= 1 && form.maxAccounts <= 50
  const showTimeErr = (submitted || touched.time) && !timeOk
  const showMaxErr = (submitted || touched.max) && !maxOk

  const dirty =
    !!form &&
    !!q.data?.config &&
    (form.enabled !== q.data.config.enabled ||
      form.scheduleTime.trim() !== q.data.config.scheduleTime ||
      form.model.trim() !== q.data.config.model ||
      form.maxAccounts !== q.data.config.maxAccounts ||
      parsedProviders.join(',') !== q.data.config.providers.join(','))

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    setSubmitted(true)
    if (!form) return
    if (!timeOk) {
      setLiveMsg('请填写合法的 24 小时制时刻（如 08:00）')
      timeRef.current?.focus()
      return
    }
    if (!maxOk) {
      setLiveMsg('单次预热上限需为 1 至 50 之间的整数')
      return
    }
    setLiveMsg('')
    save.mutate(
      {
        enabled: form.enabled,
        scheduleTime: form.scheduleTime.trim(),
        providers: parsedProviders,
        model: form.model.trim(),
        maxAccounts: form.maxAccounts,
      },
      { onSuccess: () => setLiveMsg('窗口预热配置已保存') },
    )
  }

  const last = q.data?.state.lastSummary

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} noValidate aria-labelledby={headingId}>
        <CardHead
          id={headingId}
          icon={<CalendarClock strokeWidth={1.75} />}
          title="每日配额窗口预热"
          desc="在指定北京时间整点发送极小单令牌探针提前激活 5 小时滚动配额窗口，按北京时间自然日幂等去重，默认关闭。"
          action={
            form && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={run.isPending}
                  onClick={() => run.mutate({ force: true })}
                >
                  {run.isPending ? '预热中…' : '立即预热'}
                </Button>
                <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                  {save.isPending ? '保存中…' : '保存'}
                </Button>
              </>
            )
          }
        />

        {!form ? (
          <div className="px-5 pb-5">
            <Skeleton className="h-24" />
          </div>
        ) : (
          <div className="space-y-4 px-4 pb-5 sm:px-5">
            <div className="flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  <span>启用每日定时预热</span>
                  <Badge tone={form.enabled ? 'success' : 'neutral'} dot>
                    {form.enabled ? `每日 ${form.scheduleTime}（UTC+8）` : '未启用'}
                  </Badge>
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs">
                  整点定时任务到点后向目标健康账号串行发送极小探针，同日已预热自动跳过。
                </div>
              </div>
              <Switch
                label="启用每日定时预热"
                checked={form.enabled}
                onCheckedChange={(enabled) => setForm((f) => (f ? { ...f, enabled } : f))}
              />
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <div className="min-w-0">
                <label htmlFor={`${baseId}-time`} className="mb-1 block text-xs font-medium">
                  触发时刻（UTC+8，如 08:00）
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
                  aria-describedby={showTimeErr ? `${baseId}-time-err` : undefined}
                  placeholder="08:00"
                  className={cn('h-9 font-mono text-xs sm:w-36', showTimeErr && 'border-danger')}
                />
                {showTimeErr && (
                  <div id={`${baseId}-time-err`} className="text-danger mt-1 text-xs">
                    请输入合法时刻，例如 08:00
                  </div>
                )}
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-max`} className="mb-1 block text-xs font-medium">
                  单次最多预热账号数（1–50）
                </label>
                <Input
                  id={`${baseId}-max`}
                  name="maxAccounts"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={50}
                  value={Number.isNaN(form.maxAccounts) ? '' : form.maxAccounts}
                  onChange={(e) =>
                    setForm((f) =>
                      f ? { ...f, maxAccounts: e.target.value === '' ? Number.NaN : Number(e.target.value) } : f,
                    )
                  }
                  onBlur={() => setTouched((t) => ({ ...t, max: true }))}
                  aria-invalid={showMaxErr ? 'true' : 'false'}
                  aria-describedby={showMaxErr ? `${baseId}-max-err` : undefined}
                  className={cn('h-9 tabular-nums text-xs sm:w-36', showMaxErr && 'border-danger')}
                />
                {showMaxErr && (
                  <div id={`${baseId}-max-err`} className="text-danger mt-1 text-xs">
                    请输入 1 至 50 之间的整数
                  </div>
                )}
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-prov`} className="mb-1 block text-xs font-medium">
                  目标供应商（逗号分隔，留空按全部健康账号）
                </label>
                <Input
                  id={`${baseId}-prov`}
                  name="providers"
                  value={providersText}
                  onChange={(e) => setProvidersText(e.target.value)}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="如 workbuddy, buddy"
                  className="h-9 font-mono text-xs"
                />
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-model`} className="mb-1 block text-xs font-medium">
                  预热模型（可选，留空自动选轻量模型）
                </label>
                <Input
                  id={`${baseId}-model`}
                  name="model"
                  value={form.model}
                  onChange={(e) => setForm((f) => (f ? { ...f, model: e.target.value } : f))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="如 deepseek-v4.1-flash"
                  className="h-9 font-mono text-xs"
                />
              </div>
            </div>

            {last && (
              <div className="rounded-xl border bg-black/[0.015] px-3.5 py-2.5 text-xs dark:bg-white/[0.02]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    最近预热：{last.trigger === 'cron' ? '定时触发' : '手动触发'}（{last.day}）
                  </span>
                  <span className="text-muted-foreground tabular-nums">{fmtDateTime(last.at)}</span>
                </div>
                <div className="text-muted-foreground mt-1">
                  共探测 {fmtInt(last.total)} 个账号，成功 {fmtInt(last.succeeded)}，失败 {fmtInt(last.failed)}，跳过 {fmtInt(last.skipped)}。
                </div>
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

// ── 3. 可选 OTLP/HTTP JSON 追踪导出配置与一键测通卡 ──

export function OtelCard() {
  const headingId = useId()
  const baseId = useId()
  const q = useOtelConfig()
  const save = useSaveOtelConfig()
  const testMut = useTestOtel()

  const [form, setForm] = useState<OtelConfig | null>(null)
  const [tokenDraft, setTokenDraft] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [submitted, setSubmitted] = useState(false)
  const [testResult, setTestResult] = useState<OtelTestResult | null>(null)
  const [liveMsg, setLiveMsg] = useState('')
  const epRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (q.data) {
      setForm(q.data)
      setTokenDraft('')
      setClearToken(false)
      setTouched({})
      setSubmitted(false)
    }
  }, [q.data])

  const epVal = form?.endpoint.trim() ?? ''
  const epErr =
    form?.enabled && epVal === ''
      ? '启用 OTLP 导出时必须填写端点地址'
      : !isValidHttpUrl(epVal)
        ? 'OTLP 端点必须是合法的 http 或 https 地址'
        : ''
  const rateVal = form?.sampleRate ?? 1
  const rateErr = !Number.isFinite(rateVal) || rateVal < 0 || rateVal > 1 ? '采样率需在 0 至 1 之间' : ''
  const toVal = form?.timeoutMs ?? 3000
  const toErr = !Number.isFinite(toVal) || toVal < 500 || toVal > 15_000 ? '超时需在 500 至 15000 毫秒之间' : ''

  const showEpErr = (submitted || touched.ep) && epErr !== ''
  const showRateErr = (submitted || touched.rate) && rateErr !== ''
  const showToErr = (submitted || touched.to) && toErr !== ''

  const dirty =
    !!form &&
    !!q.data &&
    (JSON.stringify(form) !== JSON.stringify(q.data) || tokenDraft.trim() !== '' || clearToken)

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    setSubmitted(true)
    if (!form) return
    if (epErr) {
      setLiveMsg(epErr)
      epRef.current?.focus()
      return
    }
    if (rateErr || toErr) {
      setLiveMsg(rateErr || toErr)
      return
    }
    setLiveMsg('')
    save.mutate(
      {
        enabled: form.enabled,
        endpoint: form.endpoint.trim(),
        serviceName: form.serviceName.trim() || 'free-llm-router',
        headerName: form.headerName.trim() || 'Authorization',
        headerPrefix: form.headerPrefix,
        sampleRate: form.sampleRate,
        timeoutMs: Math.round(form.timeoutMs),
        ...(tokenDraft.trim() !== '' ? { token: tokenDraft.trim() } : {}),
        ...(clearToken ? { clearToken: true } : {}),
      },
      {
        onSuccess: () => {
          setTokenDraft('')
          setClearToken(false)
          setLiveMsg('OTLP 配置已保存')
        },
      },
    )
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} noValidate aria-labelledby={headingId}>
        <CardHead
          id={headingId}
          icon={<Activity strokeWidth={1.75} />}
          title="OTLP 追踪导出（OpenTelemetry）"
          desc="异步上报标准 OTLP HTTP JSON 追踪数据，默认关闭；仅导出模型、供应商、账号前缀、用量、耗时、状态码与工具数等元数据，绝不外泄对话原文。"
          action={
            form && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={testMut.isPending || epVal === '' || !isValidHttpUrl(epVal)}
                  onClick={() =>
                    testMut.mutate(
                      {
                        endpoint: form.endpoint.trim(),
                        serviceName: form.serviceName.trim(),
                        headerName: form.headerName.trim(),
                        headerPrefix: form.headerPrefix,
                        timeoutMs: Math.round(form.timeoutMs),
                        ...(tokenDraft.trim() !== '' ? { token: tokenDraft.trim() } : {}),
                      },
                      {
                        onSuccess: (r) => {
                          setTestResult(r.result)
                          setLiveMsg(
                            r.ok
                              ? `测通成功，状态 ${r.result.status}`
                              : `测通失败：${r.result.error ?? r.result.status}`,
                          )
                        },
                      },
                    )
                  }
                >
                  {testMut.isPending ? '测通中…' : '一键测通'}
                </Button>
                <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                  {save.isPending ? '保存中…' : '保存'}
                </Button>
              </>
            )
          }
        />

        {!form ? (
          <div className="px-5 pb-5">
            <Skeleton className="h-24" />
          </div>
        ) : (
          <div className="space-y-4 px-4 pb-5 sm:px-5">
            <div className="flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  <span>启用 OTLP 异步追踪上报</span>
                  <Badge tone={form.enabled ? 'success' : 'neutral'} dot>
                    {form.enabled ? '已开启' : '未启用'}
                  </Badge>
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs">
                  请求收尾后在后台异步上报，失败不影响正常对话响应。
                </div>
              </div>
              <Switch
                label="启用 OTLP 异步追踪上报"
                checked={form.enabled}
                onCheckedChange={(enabled) => setForm((f) => (f ? { ...f, enabled } : f))}
              />
            </div>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <div className="min-w-0 sm:col-span-2">
                <label htmlFor={`${baseId}-ep`} className="mb-1 block text-xs font-medium">
                  OTLP 端点 URL（v1/traces）
                </label>
                <Input
                  ref={epRef}
                  id={`${baseId}-ep`}
                  name="otelEndpoint"
                  type="url"
                  value={form.endpoint}
                  onChange={(e) => setForm((f) => (f ? { ...f, endpoint: e.target.value } : f))}
                  onBlur={() => setTouched((t) => ({ ...t, ep: true }))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-invalid={showEpErr ? 'true' : 'false'}
                  aria-describedby={showEpErr ? `${baseId}-ep-err` : undefined}
                  placeholder="https://otel.example.com/v1/traces"
                  className={cn('h-9 font-mono text-xs', showEpErr && 'border-danger')}
                />
                {showEpErr && (
                  <div id={`${baseId}-ep-err`} className="text-danger mt-1 text-xs">
                    {epErr}
                  </div>
                )}
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-svc`} className="mb-1 block text-xs font-medium">
                  服务名（service.name）
                </label>
                <Input
                  id={`${baseId}-svc`}
                  name="serviceName"
                  value={form.serviceName}
                  onChange={(e) => setForm((f) => (f ? { ...f, serviceName: e.target.value } : f))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="free-llm-router"
                  className="h-9 font-mono text-xs"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="min-w-0">
                  <label htmlFor={`${baseId}-rate`} className="mb-1 block text-xs font-medium">
                    采样率（0–1）
                  </label>
                  <Input
                    id={`${baseId}-rate`}
                    name="sampleRate"
                    type="number"
                    inputMode="decimal"
                    step="0.1"
                    min={0}
                    max={1}
                    value={Number.isNaN(form.sampleRate) ? '' : form.sampleRate}
                    onChange={(e) =>
                      setForm((f) =>
                        f ? { ...f, sampleRate: e.target.value === '' ? Number.NaN : Number(e.target.value) } : f,
                      )
                    }
                    onBlur={() => setTouched((t) => ({ ...t, rate: true }))}
                    aria-invalid={showRateErr ? 'true' : 'false'}
                    className={cn('h-9 tabular-nums text-xs', showRateErr && 'border-danger')}
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor={`${baseId}-to`} className="mb-1 block text-xs font-medium">
                    超时（毫秒）
                  </label>
                  <Input
                    id={`${baseId}-to`}
                    name="timeoutMs"
                    type="number"
                    inputMode="numeric"
                    min={500}
                    max={15000}
                    value={Number.isNaN(form.timeoutMs) ? '' : form.timeoutMs}
                    onChange={(e) =>
                      setForm((f) =>
                        f ? { ...f, timeoutMs: e.target.value === '' ? Number.NaN : Number(e.target.value) } : f,
                      )
                    }
                    onBlur={() => setTouched((t) => ({ ...t, to: true }))}
                    aria-invalid={showToErr ? 'true' : 'false'}
                    className={cn('h-9 tabular-nums text-xs', showToErr && 'border-danger')}
                  />
                </div>
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-hn`} className="mb-1 block text-xs font-medium">
                  认证请求头名
                </label>
                <Input
                  id={`${baseId}-hn`}
                  name="headerName"
                  value={form.headerName}
                  onChange={(e) => setForm((f) => (f ? { ...f, headerName: e.target.value } : f))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Authorization"
                  className="h-9 font-mono text-xs"
                />
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-hp`} className="mb-1 block text-xs font-medium">
                  认证值前缀（可留空）
                </label>
                <Input
                  id={`${baseId}-hp`}
                  name="headerPrefix"
                  value={form.headerPrefix}
                  onChange={(e) => setForm((f) => (f ? { ...f, headerPrefix: e.target.value } : f))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="Bearer "
                  className="h-9 font-mono text-xs"
                />
              </div>

              <div className="min-w-0 sm:col-span-2">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor={`${baseId}-tk`} className="text-xs font-medium">
                    认证令牌 Token（AES-GCM 加密落库，永不回显明文）
                  </label>
                  {form.hasToken && !clearToken && (
                    <div className="flex items-center gap-2">
                      <Badge tone="success">已加密保存</Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => {
                          setClearToken(true)
                          setTokenDraft('')
                        }}
                      >
                        清除令牌
                      </Button>
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    id={`${baseId}-tk`}
                    name="otelToken"
                    type={showToken ? 'text' : 'password'}
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={tokenDraft}
                    onChange={(e) => {
                      setTokenDraft(e.target.value)
                      if (e.target.value !== '') setClearToken(false)
                    }}
                    placeholder={
                      form.hasToken && !clearToken
                        ? '已配置（留空保持不变，输入新值将覆盖）'
                        : '可选，输入认证令牌'
                    }
                    className="h-9 flex-1 font-mono text-xs"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-pressed={showToken}
                    aria-label={showToken ? '隐藏认证令牌' : '显示认证令牌'}
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? <EyeOff strokeWidth={1.75} /> : <Eye strokeWidth={1.75} />}
                  </Button>
                </div>
              </div>
            </div>

            {testResult && (
              <div
                className={cn(
                  'rounded-lg border px-3 py-2 text-xs',
                  testResult.ok
                    ? 'border-success/30 bg-success/[0.06] text-foreground'
                    : 'border-danger/30 bg-danger/[0.06] text-danger',
                )}
              >
                {testResult.ok
                  ? `测通成功：HTTP ${testResult.status} · 耗时 ${testResult.latencyMs}ms`
                  : `测通失败：${testResult.error ?? `HTTP ${testResult.status}`}`}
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
