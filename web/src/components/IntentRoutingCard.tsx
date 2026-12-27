import { Eye, EyeOff, Sparkles, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Switch } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  type IntentCategory,
  type IntentRoutingConfig,
  useClearIntentDecisions,
  useIntentDecisions,
  useIntentRoutingConfig,
  useSaveIntentRouting,
} from '@/lib/config'
import { cn, fmtDateTime } from '@/lib/utils'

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

/**
 * 意图路由配置与最近决策追踪卡（严格默认关闭；遵循 Modern Web Guidance 表单与可访问性规范）。
 */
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
  const modelRef = useRef<HTMLInputElement>(null)
  const timeoutRef = useRef<HTMLInputElement>(null)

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
        ? '端点地址必须是合法的 http 或 https 地址（不可含内嵌账号密码）'
        : ''

  const clsModelVal = form?.classifier.model.trim() ?? ''
  const clsModelErr =
    form?.classifier.enabled && clsModelVal === '' ? '启用分类小模型时必须填写分类模型名' : ''

  const timeoutVal = form?.classifier.timeoutMs ?? 2500
  const timeoutErr =
    !Number.isFinite(timeoutVal) || timeoutVal < 300 || timeoutVal > 15_000
      ? '超时范围需在 300 至 15000 毫秒之间'
      : ''

  const hasAnyRoute =
    form !== null &&
    INTENT_LABELS.some((item) => (form.routes[item.key] ?? '').trim() !== '')
  const hasDefaultRoute = form !== null && (form.routes.default ?? '').trim() !== ''

  const showVmErr = (submitted || touched.vm) && vmErr !== ''
  const showEpErr = (submitted || touched.ep) && epErr !== ''
  const showClsModelErr = (submitted || touched.clsModel) && clsModelErr !== ''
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
    if (clsModelErr) {
      setLiveMsg(clsModelErr)
      modelRef.current?.focus()
      return
    }
    if (timeoutErr) {
      setLiveMsg(timeoutErr)
      timeoutRef.current?.focus()
      return
    }
    setLiveMsg('')
    save.mutate(
      {
        enabled: form.enabled,
        virtualModel: form.virtualModel.trim(),
        routes: {
          simple: form.routes.simple.trim(),
          coding: form.routes.coding.trim(),
          reasoning: form.routes.reasoning.trim(),
          default: form.routes.default.trim(),
        },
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
        onError: (err) => {
          setLiveMsg(`保存失败：${err.message}`)
        },
      },
    )
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} noValidate aria-labelledby={headingId}>
        <CardHeader className="flex min-w-0 flex-col items-stretch gap-3 sm:flex-row sm:items-start">
          <div className="flex w-full min-w-0 flex-1 items-start gap-3 sm:w-auto">
            <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-black/[0.04] text-muted-foreground dark:bg-white/[0.06] [&_svg]:size-4">
              <Sparkles strokeWidth={1.75} />
            </span>
            <div className="min-w-0 flex-1">
              <CardTitle id={headingId} className="break-words [overflow-wrap:anywhere]">
                意图路由（Intent Routing）
              </CardTitle>
              <CardDescription className="mt-1 leading-relaxed break-words [overflow-wrap:anywhere]">
                请求命中虚拟模型名时按对话意图自动分流到不同目标模型；严格默认关闭，启用后默认使用零延迟启发式规则，也可按需接入外部 OpenAI 兼容小模型并在超时或报错时静默回落 default 路由。
              </CardDescription>
            </div>
          </div>
          {form && (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 sm:justify-start">
              {dirty && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (q.data) setForm(q.data)
                    setApiKeyDraft('')
                    setClearApiKey(false)
                    setTouched({})
                    setSubmitted(false)
                    setLiveMsg('已还原未保存的更改')
                  }}
                >
                  还原
                </Button>
              )}
              <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                {save.isPending ? '保存中…' : '保存'}
              </Button>
            </div>
          )}
        </CardHeader>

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
                  开启后客户端请求触发虚拟模型名时自动分流，并在响应头返回实际命中意图与目标模型；受限子密钥严格执行目标模型防越权校验。
                </div>
              </div>
              <Switch
                label="启用意图路由"
                checked={form.enabled}
                onCheckedChange={(enabled) => setForm((f) => (f ? { ...f, enabled } : f))}
              />
            </div>

            {form.enabled && !hasAnyRoute && (
              <div
                role="note"
                className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-relaxed text-amber-700 dark:text-amber-300"
              >
                当前尚未配置任何分类目标模型：请至少填写默认兜底（default）模型，否则请求该虚拟模型将返回 503 提示且不会出现在 /v1/models 目录中。
              </div>
            )}

            {form.enabled && hasAnyRoute && !hasDefaultRoute && (
              <div
                role="note"
                className="text-muted-foreground rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed"
              >
                建议同时填写默认兜底（default）模型，以便未命中特定分类或分类小模型超时/异常时能确定性回落。
              </div>
            )}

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
                    关闭时使用零延迟本地启发式规则；开启后超时或失败自动静默安全回落默认路由，绝不中断主请求。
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
                      ref={modelRef}
                      id={`${baseId}-cm`}
                      name="classifierModel"
                      value={form.classifier.model}
                      onChange={(e) =>
                        setForm((f) =>
                          f ? { ...f, classifier: { ...f.classifier, model: e.target.value } } : f,
                        )
                      }
                      onBlur={() => setTouched((t) => ({ ...t, clsModel: true }))}
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={showClsModelErr ? 'true' : 'false'}
                      aria-describedby={showClsModelErr ? `${baseId}-cm-err` : undefined}
                      placeholder="如 gpt-4o-mini 或 qwen-turbo"
                      className={cn('h-8 font-mono text-xs', showClsModelErr && 'border-danger')}
                    />
                    {showClsModelErr && (
                      <div id={`${baseId}-cm-err`} className="text-danger mt-1 text-xs">
                        {clsModelErr}
                      </div>
                    )}
                  </div>

                  <div className="min-w-0">
                    <label htmlFor={`${baseId}-to`} className="text-muted-foreground mb-1 block text-[11.5px]">
                      超时上限（毫秒，300–15000）
                    </label>
                    <Input
                      ref={timeoutRef}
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
                        分类端点 API Key（AES-GCM 加密落库，保存后绝不回显明文）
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
                      {clearApiKey && (
                        <Badge tone="warning">保存后将清除已存密钥</Badge>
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

            {/* 最近决策追踪（仅元数据，绝不存对话原文） */}
            <div className="space-y-2 rounded-xl border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium">
                  最近意图决策追踪（仅保留内存元数据，绝不记录对话原文）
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
                        {d.latencyMs}ms · {d.promptChars}字 · {fmtDateTime(d.at)}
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
