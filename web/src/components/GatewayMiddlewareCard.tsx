import { AlertTriangle, ArrowLeftRight, Plus, RefreshCw, ShieldAlert, SlidersHorizontal, Trash2 } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Switch, Textarea } from '@/components/ui/input'
import { Empty, Segmented, Skeleton } from '@/components/ui/misc'
import {
  type GatewayMiddlewareConfig,
  type ParamOverrideRule,
  type SystemPromptRule,
  useClearSwapStats,
  useGatewayMiddlewareConfig,
  useSaveGatewayMiddleware,
} from '@/lib/config'
import { cn, fmtDateTime, fmtInt } from '@/lib/utils'

interface ParamRuleDraft {
  provider: string
  model: string
  setJson: string
  deleteCsv: string
  enabled: boolean
}

interface MiddlewareFormDraft {
  enabled: boolean
  historyTrim: {
    enabled: boolean
    maxToolLengthText: string
    compressToolResults: boolean
    truncationMode: 'head' | 'head-tail'
    preserveSystemPrompt: boolean
    preserveToolErrors: boolean
    foldContentBlocks: boolean
  }
  paramOverride: {
    enabled: boolean
    rules: ParamRuleDraft[]
  }
  systemPrompt: {
    enabled: boolean
    rules: SystemPromptRule[]
  }
  thinkTags: {
    enabled: boolean
    mode: 'extract' | 'merge'
    providersCsv: string
    modelsCsv: string
  }
  swapDetect: {
    enabled: boolean
    extraWhitelistText: string
  }
}

function splitCsv(raw: string): string[] {
  return raw
    .split(/[,，\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function toDraft(cfg: GatewayMiddlewareConfig): MiddlewareFormDraft {
  return {
    enabled: cfg.enabled,
    historyTrim: {
      enabled: cfg.historyTrim.enabled,
      maxToolLengthText: String(cfg.historyTrim.maxToolLength),
      compressToolResults: cfg.historyTrim.compressToolResults,
      truncationMode: cfg.historyTrim.truncationMode,
      preserveSystemPrompt: cfg.historyTrim.preserveSystemPrompt,
      preserveToolErrors: cfg.historyTrim.preserveToolErrors,
      foldContentBlocks: cfg.historyTrim.foldContentBlocks,
    },
    paramOverride: {
      enabled: cfg.paramOverride.enabled,
      rules: cfg.paramOverride.rules.map((r) => ({
        provider: r.provider ?? '',
        model: r.model ?? '',
        setJson: r.set && Object.keys(r.set).length > 0 ? JSON.stringify(r.set) : '',
        deleteCsv: Array.isArray(r.delete) ? r.delete.join(', ') : '',
        enabled: r.enabled !== false,
      })),
    },
    systemPrompt: {
      enabled: cfg.systemPrompt.enabled,
      rules: cfg.systemPrompt.rules.map((r) => ({
        provider: r.provider ?? '',
        model: r.model ?? '',
        mode: r.mode,
        prompt: r.prompt,
        enabled: r.enabled !== false,
      })),
    },
    thinkTags: {
      enabled: cfg.thinkTags.enabled,
      mode: cfg.thinkTags.mode,
      providersCsv: (cfg.thinkTags.providers ?? []).join(', '),
      modelsCsv: (cfg.thinkTags.models ?? []).join(', '),
    },
    swapDetect: {
      enabled: cfg.swapDetect.enabled,
      extraWhitelistText: cfg.swapDetect.extraWhitelist.join('\n'),
    },
  }
}

interface ValidationResult {
  config: GatewayMiddlewareConfig | null
  fieldErrors: Record<string, string>
  summary: string | null
}

function parseAndValidate(draft: MiddlewareFormDraft): ValidationResult {
  const fieldErrors: Record<string, string> = {}

  const lenRaw = draft.historyTrim.maxToolLengthText.trim()
  const lenNum = /^\d+$/.test(lenRaw) ? Number(lenRaw) : NaN
  if (!Number.isInteger(lenNum) || lenNum < 256 || lenNum > 1_000_000) {
    fieldErrors.maxToolLength = '请输入 256 到 1000000 之间的整数字符上限'
  }

  const poRules: ParamOverrideRule[] = []
  draft.paramOverride.rules.forEach((r, idx) => {
    let setObj: Record<string, unknown> | undefined
    const rawJson = r.setJson.trim()
    if (rawJson !== '') {
      try {
        const parsed = JSON.parse(rawJson) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fieldErrors[`po_${idx}`] = `第 ${idx + 1} 条参数覆写的 set 必须是 JSON 对象（如 {"temperature":0.2}）`
        } else {
          setObj = parsed as Record<string, unknown>
        }
      } catch {
        fieldErrors[`po_${idx}`] = `第 ${idx + 1} 条参数覆写的 set 不是合法 JSON`
      }
    }
    const delList = splitCsv(r.deleteCsv)
    if (!fieldErrors[`po_${idx}`] && (!setObj || Object.keys(setObj).length === 0) && delList.length === 0) {
      fieldErrors[`po_${idx}`] = `第 ${idx + 1} 条参数覆写至少需填写 set JSON 或 delete 字段`
    }
    poRules.push({
      enabled: r.enabled,
      ...(r.provider.trim() ? { provider: r.provider.trim() } : {}),
      ...(r.model.trim() ? { model: r.model.trim() } : {}),
      ...(setObj && Object.keys(setObj).length > 0 ? { set: setObj } : {}),
      ...(delList.length > 0 ? { delete: delList } : {}),
    })
  })

  const spRules: SystemPromptRule[] = []
  draft.systemPrompt.rules.forEach((r, idx) => {
    if (r.prompt.trim() === '') {
      fieldErrors[`sp_${idx}`] = `第 ${idx + 1} 条系统提示词内容不能为空`
    }
    spRules.push({
      enabled: r.enabled !== false,
      ...(r.provider?.trim() ? { provider: r.provider.trim() } : {}),
      ...(r.model?.trim() ? { model: r.model.trim() } : {}),
      mode: r.mode,
      prompt: r.prompt,
    })
  })

  const firstErr = Object.values(fieldErrors)[0] ?? null
  if (firstErr !== null) {
    return { config: null, fieldErrors, summary: firstErr }
  }

  return {
    config: {
      enabled: draft.enabled,
      historyTrim: {
        enabled: draft.historyTrim.enabled,
        maxToolLength: lenNum,
        compressToolResults: draft.historyTrim.compressToolResults,
        truncationMode: draft.historyTrim.truncationMode,
        preserveSystemPrompt: draft.historyTrim.preserveSystemPrompt,
        preserveToolErrors: draft.historyTrim.preserveToolErrors,
        foldContentBlocks: draft.historyTrim.foldContentBlocks,
      },
      paramOverride: {
        enabled: draft.paramOverride.enabled,
        rules: poRules,
      },
      systemPrompt: {
        enabled: draft.systemPrompt.enabled,
        rules: spRules,
      },
      thinkTags: {
        enabled: draft.thinkTags.enabled,
        mode: draft.thinkTags.mode,
        providers: splitCsv(draft.thinkTags.providersCsv),
        models: splitCsv(draft.thinkTags.modelsCsv),
      },
      swapDetect: {
        enabled: draft.swapDetect.enabled,
        extraWhitelist: draft.swapDetect.extraWhitelistText
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      },
    },
    fieldErrors: {},
    summary: null,
  }
}

export function GatewayMiddlewareCard() {
  const uid = useId()
  const headingId = `${uid}-heading`
  const errSummaryRef = useRef<HTMLDivElement>(null)
  const q = useGatewayMiddlewareConfig()
  const save = useSaveGatewayMiddleware()
  const clearStats = useClearSwapStats()

  const [draft, setDraft] = useState<MiddlewareFormDraft | null>(null)
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [submitted, setSubmitted] = useState(false)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const baselineRef = useRef('')

  useEffect(() => {
    const cfg = q.data?.config
    if (!cfg) return
    const next = toDraft(cfg)
    const nextJson = JSON.stringify(next)
    const prevBaseline = baselineRef.current
    baselineRef.current = nextJson
    const cur = draftRef.current
    const curJson = cur ? JSON.stringify(cur) : null
    // 首次初始化、草稿未被修改、或服务端已等于当前草稿（保存成功）时才同步；
    // 窗口切回触发的后台 refetch 不会静默抹掉用户正在编辑的草稿。
    if (cur === null || curJson === prevBaseline || curJson === nextJson) {
      setDraft(next)
      setTouched({})
      setSubmitted(false)
    }
  }, [q.data?.config])

  const parsed = useMemo(() => (draft ? parseAndValidate(draft) : null), [draft])
  const baselineJson = useMemo(() => (q.data?.config ? JSON.stringify(toDraft(q.data.config)) : ''), [q.data?.config])
  const dirty = !!draft && JSON.stringify(draft) !== baselineJson

  const activeCount = useMemo(() => {
    if (!draft || !draft.enabled) return 0
    return [
      draft.historyTrim.enabled,
      draft.paramOverride.enabled,
      draft.systemPrompt.enabled,
      draft.thinkTags.enabled,
      draft.swapDetect.enabled,
    ].filter(Boolean).length
  }, [draft])

  const showError = (key: string): string | undefined =>
    submitted || touched[key] ? parsed?.fieldErrors[key] : undefined

  const markTouched = (key: string) => setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }))

  useEffect(() => {
    if (submitted) errSummaryRef.current?.focus()
  }, [submitted])

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    setSubmitted(true)
    if (!parsed || !parsed.config) {
      if (submitted) errSummaryRef.current?.focus()
      return
    }
    save.mutate(parsed.config)
  }

  const swapStats = q.data?.swapStats

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} aria-labelledby={headingId} noValidate>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 gap-3">
            <div className="text-muted-foreground mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-black/[0.06] bg-black/[0.03] dark:border-white/[0.07] dark:bg-white/[0.04] [&_svg]:size-4">
              <SlidersHorizontal strokeWidth={1.75} />
            </div>
            <div className="min-w-0">
              <CardTitle id={headingId}>网关中间件流水线与暗中偷换模型监测</CardTitle>
              <CardDescription className="mt-0.5 leading-relaxed">
                默认全部关闭（opt-in），由独立 Hook Pipeline 按显式顺序解耦编排：路由解析 → 出站改写（history-trim / system-prompt / param-override）→ 隐私脱敏 → 上游传输与自愈 → 隐私还原 → 入站处理（think-tags / swap-detect）→ 流式输出。
              </CardDescription>
            </div>
          </div>
          {draft && (
            <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2 self-end sm:self-auto">
              {dirty && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (q.data?.config) {
                      setDraft(toDraft(q.data.config))
                      setTouched({})
                      setSubmitted(false)
                    }
                  }}
                >
                  还原
                </Button>
              )}
              <Button variant="outline" type="submit" size="sm" disabled={!dirty || save.isPending}>
                {save.isPending ? '保存中…' : '保存更改'}
              </Button>
            </div>
          )}
        </CardHeader>

        {!draft ? (
          <div className="space-y-3 px-5 pb-5">
            {q.isError ? (
              <div className="border-danger/30 bg-danger/[0.06] rounded-lg border px-3.5 py-3">
                <div className="text-danger flex items-center gap-2 text-[13px] font-medium">
                  <ShieldAlert className="size-4" strokeWidth={1.75} /> 读取网关中间件配置失败
                </div>
                <div className="text-muted-foreground mt-1 text-xs leading-relaxed">{q.error.message}</div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-2.5"
                  disabled={q.isFetching}
                  onClick={() => q.refetch()}
                >
                  重试
                </Button>
              </div>
            ) : (
              <>
                <Skeleton className="h-12" />
                <Skeleton className="h-32" />
              </>
            )}
          </div>
        ) : (
          <div className="min-w-0 space-y-4 px-4 pb-5 sm:px-5">
            {/* 总开关 */}
            <div className="flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 sm:items-center sm:px-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  <span>启用网关中间件总开关</span>
                  <Badge tone={draft.enabled ? 'success' : 'neutral'} dot>
                    {draft.enabled ? `已启用 · ${fmtInt(activeCount)} 项能力生效` : '未启用（旁路零开销）'}
                  </Badge>
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                  关闭总开关时所有规则与监测完全跳过，不改写任何请求或流式响应；配置表会保留以便随时启用。
                </div>
              </div>
              <Switch
                label="启用网关中间件总开关"
                checked={draft.enabled}
                onCheckedChange={(enabled) => setDraft((p) => (p ? { ...p, enabled } : p))}
                className="mt-0.5 sm:mt-0"
              />
            </div>

            {submitted && parsed?.summary && (
              <div
                ref={errSummaryRef}
                tabIndex={-1}
                role="status"
                aria-live="polite"
                className="border-danger/30 bg-danger/[0.07] text-danger rounded-lg border px-3.5 py-2.5 text-xs font-medium outline-none"
              >
                配置校验未通过：{parsed.summary}
              </div>
            )}

            {/* 1. history-trim */}
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-black/[0.06] bg-black/[0.015] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-3">
                <legend className="text-[13px] font-medium">
                  1. 智能上下文瘦身 <span className="text-muted-foreground font-mono text-[11px]">history-trim</span>
                </legend>
                <Switch
                  label="启用智能上下文瘦身"
                  checked={draft.historyTrim.enabled}
                  onCheckedChange={(enabled) =>
                    setDraft((p) => (p ? { ...p, historyTrim: { ...p.historyTrim, enabled } } : p))
                  }
                />
              </div>
              <p className="text-muted-foreground text-xs leading-relaxed">
                折叠历史连续空行、去重重复 system prompt，并按词边界安全截断历史超长 tool result（始终完整保留最近一轮工具结果）。
              </p>

              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor={`${uid}-max-tool`} className="mb-1 block text-xs font-medium">
                    历史工具结果截断阈值（字符）
                  </label>
                  <p id={`${uid}-max-tool-hint`} className="text-muted-foreground mb-1 text-[11px]">
                    允许 256–1000000，默认 2000
                  </p>
                  <Input
                    id={`${uid}-max-tool`}
                    name="maxToolLength"
                    type="text"
                    inputMode="numeric"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={draft.historyTrim.maxToolLengthText}
                    aria-invalid={Boolean(showError('maxToolLength'))}
                    aria-describedby={
                      showError('maxToolLength')
                        ? `${uid}-max-tool-hint ${uid}-max-tool-err`
                        : `${uid}-max-tool-hint`
                    }
                    onBlur={() => markTouched('maxToolLength')}
                    onChange={(e) =>
                      setDraft((p) =>
                        p ? { ...p, historyTrim: { ...p.historyTrim, maxToolLengthText: e.target.value } } : p,
                      )
                    }
                    className={cn('h-8 font-mono text-xs', showError('maxToolLength') && 'border-danger')}
                  />
                  {showError('maxToolLength') && (
                    <p id={`${uid}-max-tool-err`} className="text-danger mt-1 text-[11px]">
                      {showError('maxToolLength')}
                    </p>
                  )}
                </div>

                <div>
                  <span className="mb-1 block text-xs font-medium">工具结果截断方式</span>
                  <p className="text-muted-foreground mb-1 text-[11px]">head-tail 可同时保留首部与尾部报错栈</p>
                  <Segmented
                    className="h-auto min-h-8 max-w-full flex-wrap"
                    value={draft.historyTrim.truncationMode}
                    onChange={(truncationMode) =>
                      setDraft((p) => (p ? { ...p, historyTrim: { ...p.historyTrim, truncationMode } } : p))
                    }
                    options={[
                      { value: 'head', label: '保留头部 (head)' },
                      { value: 'head-tail', label: '首尾保留 (head-tail)' },
                    ]}
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-x-5 gap-y-2 pt-0.5 text-xs">
                {(
                  [
                    ['compressToolResults', '截断历史超长 tool result'],
                    ['preserveSystemPrompt', '保护系统提示词不去重/不折叠'],
                    ['preserveToolErrors', '保留 is_error 工具报错完整'],
                    ['foldContentBlocks', '同时折叠多模态数组文本块空行'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={draft.historyTrim[key]}
                      onChange={(e) =>
                        setDraft((p) =>
                          p ? { ...p, historyTrim: { ...p.historyTrim, [key]: e.target.checked } } : p,
                        )
                      }
                      className="accent-primary size-3.5 rounded"
                    />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            {/* 2. param-override */}
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-black/[0.06] bg-black/[0.015] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-3">
                <legend className="text-[13px] font-medium">
                  2. 参数覆写 <span className="text-muted-foreground font-mono text-[11px]">param-override</span>
                </legend>
                <Switch
                  label="启用参数覆写"
                  checked={draft.paramOverride.enabled}
                  onCheckedChange={(enabled) =>
                    setDraft((p) => (p ? { ...p, paramOverride: { ...p.paramOverride, enabled } } : p))
                  }
                />
              </div>
              <p className="text-muted-foreground text-xs leading-relaxed">
                按供应商/模型通配符（支持 <code className="font-mono">*</code>、<code className="font-mono">?</code>）覆写或删除安全请求字段（自动拦截 <code className="font-mono">messages/model/stream</code> 等受保护键）。
              </p>

              <div className="space-y-2.5">
                {draft.paramOverride.rules.map((rule, idx) => {
                  const errKey = `po_${idx}`
                  const errText = showError(errKey)
                  return (
                    <div key={idx} className="bg-card space-y-2 rounded-lg border p-3">
                      <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
                        <div>
                          <label htmlFor={`${uid}-po-p-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                            供应商通配（空=*）
                          </label>
                          <Input
                            id={`${uid}-po-p-${idx}`}
                            value={rule.provider}
                            placeholder="如 buddy 或 workbuddy"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.paramOverride.rules]
                                next[idx] = { ...next[idx]!, provider: e.target.value }
                                return { ...p, paramOverride: { ...p.paramOverride, rules: next } }
                              })
                            }
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div>
                          <label htmlFor={`${uid}-po-m-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                            模型通配（空=*）
                          </label>
                          <Input
                            id={`${uid}-po-m-${idx}`}
                            value={rule.model}
                            placeholder="如 deepseek-* 或 claude-*"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.paramOverride.rules]
                                next[idx] = { ...next[idx]!, model: e.target.value }
                                return { ...p, paramOverride: { ...p.paramOverride, rules: next } }
                              })
                            }
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <Switch
                            label={`启用第 ${idx + 1} 条参数覆写规则`}
                            checked={rule.enabled}
                            onCheckedChange={(enabled) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.paramOverride.rules]
                                next[idx] = { ...next[idx]!, enabled }
                                return { ...p, paramOverride: { ...p.paramOverride, rules: next } }
                              })
                            }
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`删除第 ${idx + 1} 条参数覆写规则`}
                            onClick={() =>
                              setDraft((p) =>
                                p
                                  ? {
                                      ...p,
                                      paramOverride: {
                                        ...p.paramOverride,
                                        rules: p.paramOverride.rules.filter((_, i) => i !== idx),
                                      },
                                    }
                                  : p,
                              )
                            }
                          >
                            <Trash2 strokeWidth={1.75} />
                          </Button>
                        </div>
                      </div>
                      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
                        <div>
                          <label htmlFor={`${uid}-po-set-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                            set 字段（JSON 对象）
                          </label>
                          <Input
                            id={`${uid}-po-set-${idx}`}
                            value={rule.setJson}
                            placeholder='如 {"temperature": 0.2, "max_tokens": 4096}'
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            aria-invalid={Boolean(errText)}
                            aria-describedby={errText ? `${uid}-po-err-${idx}` : undefined}
                            onBlur={() => markTouched(errKey)}
                            onChange={(e) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.paramOverride.rules]
                                next[idx] = { ...next[idx]!, setJson: e.target.value }
                                return { ...p, paramOverride: { ...p.paramOverride, rules: next } }
                              })
                            }
                            className={cn('h-8 font-mono text-xs', errText && 'border-danger')}
                          />
                        </div>
                        <div>
                          <label htmlFor={`${uid}-po-del-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                            delete 字段（逗号分隔）
                          </label>
                          <Input
                            id={`${uid}-po-del-${idx}`}
                            value={rule.deleteCsv}
                            placeholder="如 presence_penalty, reasoning_effort"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            aria-invalid={Boolean(errText)}
                            onBlur={() => markTouched(errKey)}
                            onChange={(e) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.paramOverride.rules]
                                next[idx] = { ...next[idx]!, deleteCsv: e.target.value }
                                return { ...p, paramOverride: { ...p.paramOverride, rules: next } }
                              })
                            }
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                      </div>
                      {errText && (
                        <p id={`${uid}-po-err-${idx}`} className="text-danger text-[11px]">
                          {errText}
                        </p>
                      )}
                    </div>
                  )
                })}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setDraft((p) =>
                      p
                        ? {
                            ...p,
                            paramOverride: {
                              ...p.paramOverride,
                              rules: [
                                ...p.paramOverride.rules,
                                { provider: '', model: '', setJson: '{"temperature":0.2}', deleteCsv: '', enabled: true },
                              ],
                            },
                          }
                        : p,
                    )
                  }
                >
                  <Plus strokeWidth={1.75} /> 添加参数覆写规则
                </Button>
              </div>
            </fieldset>

            {/* 3. system-prompt */}
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-black/[0.06] bg-black/[0.015] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-3">
                <legend className="text-[13px] font-medium">
                  3. 系统提示词注入 <span className="text-muted-foreground font-mono text-[11px]">system-prompt</span>
                </legend>
                <Switch
                  label="启用系统提示词注入"
                  checked={draft.systemPrompt.enabled}
                  onCheckedChange={(enabled) =>
                    setDraft((p) => (p ? { ...p, systemPrompt: { ...p.systemPrompt, enabled } } : p))
                  }
                />
              </div>

              <div className="space-y-2.5">
                {draft.systemPrompt.rules.map((rule, idx) => {
                  const errKey = `sp_${idx}`
                  const errText = showError(errKey)
                  return (
                    <div key={idx} className="bg-card space-y-2 rounded-lg border p-3">
                      <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] sm:items-end">
                        <div>
                          <label htmlFor={`${uid}-sp-p-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                            供应商通配（空=*）
                          </label>
                          <Input
                            id={`${uid}-sp-p-${idx}`}
                            value={rule.provider ?? ''}
                            placeholder="如 buddy"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.systemPrompt.rules]
                                next[idx] = { ...next[idx]!, provider: e.target.value }
                                return { ...p, systemPrompt: { ...p.systemPrompt, rules: next } }
                              })
                            }
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div>
                          <label htmlFor={`${uid}-sp-m-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                            模型通配（空=*）
                          </label>
                          <Input
                            id={`${uid}-sp-m-${idx}`}
                            value={rule.model ?? ''}
                            placeholder="如 claude-*"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            onChange={(e) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.systemPrompt.rules]
                                next[idx] = { ...next[idx]!, model: e.target.value }
                                return { ...p, systemPrompt: { ...p.systemPrompt, rules: next } }
                              })
                            }
                            className="h-8 font-mono text-xs"
                          />
                        </div>
                        <div>
                          <span className="text-muted-foreground mb-1 block text-[11px]">注入方式</span>
                          <Segmented
                            value={rule.mode}
                            onChange={(mode) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.systemPrompt.rules]
                                next[idx] = { ...next[idx]!, mode }
                                return { ...p, systemPrompt: { ...p.systemPrompt, rules: next } }
                              })
                            }
                            options={[
                              { value: 'prepend', label: '前置' },
                              { value: 'append', label: '追加' },
                              { value: 'replace', label: '替换' },
                            ]}
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2">
                          <Switch
                            label={`启用第 ${idx + 1} 条系统提示词规则`}
                            checked={rule.enabled !== false}
                            onCheckedChange={(enabled) =>
                              setDraft((p) => {
                                if (!p) return p
                                const next = [...p.systemPrompt.rules]
                                next[idx] = { ...next[idx]!, enabled }
                                return { ...p, systemPrompt: { ...p.systemPrompt, rules: next } }
                              })
                            }
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`删除第 ${idx + 1} 条系统提示词规则`}
                            onClick={() =>
                              setDraft((p) =>
                                p
                                  ? {
                                      ...p,
                                      systemPrompt: {
                                        ...p.systemPrompt,
                                        rules: p.systemPrompt.rules.filter((_, i) => i !== idx),
                                      },
                                    }
                                  : p,
                              )
                            }
                          >
                            <Trash2 strokeWidth={1.75} />
                          </Button>
                        </div>
                      </div>
                      <div>
                        <label htmlFor={`${uid}-sp-text-${idx}`} className="text-muted-foreground mb-1 block text-[11px]">
                          注入内容（追加模式更利于保留上游 Prompt Cache）
                        </label>
                        <Textarea
                          id={`${uid}-sp-text-${idx}`}
                          value={rule.prompt}
                          placeholder="例如：请始终使用简洁中文作答。"
                          aria-invalid={Boolean(errText)}
                          aria-describedby={errText ? `${uid}-sp-err-${idx}` : undefined}
                          onBlur={() => markTouched(errKey)}
                          onChange={(e) =>
                            setDraft((p) => {
                              if (!p) return p
                              const next = [...p.systemPrompt.rules]
                              next[idx] = { ...next[idx]!, prompt: e.target.value }
                              return { ...p, systemPrompt: { ...p.systemPrompt, rules: next } }
                            })
                          }
                          className={cn('min-h-16 font-sans text-xs', errText && 'border-danger')}
                        />
                        {errText && (
                          <p id={`${uid}-sp-err-${idx}`} className="text-danger mt-1 text-[11px]">
                            {errText}
                          </p>
                        )}
                      </div>
                    </div>
                  )
                })}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    setDraft((p) =>
                      p
                        ? {
                            ...p,
                            systemPrompt: {
                              ...p.systemPrompt,
                              rules: [
                                ...p.systemPrompt.rules,
                                { provider: '', model: '', mode: 'append', prompt: '', enabled: true },
                              ],
                            },
                          }
                        : p,
                    )
                  }
                >
                  <Plus strokeWidth={1.75} /> 添加系统提示词规则
                </Button>
              </div>
            </fieldset>

            {/* 4. think-tags */}
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-black/[0.06] bg-black/[0.015] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-3">
                <legend className="text-[13px] font-medium">
                  4. 思考标签双向互转 <span className="text-muted-foreground font-mono text-[11px]">think-tags</span>
                </legend>
                <Switch
                  label="启用思考标签双向互转"
                  checked={draft.thinkTags.enabled}
                  onCheckedChange={(enabled) =>
                    setDraft((p) => (p ? { ...p, thinkTags: { ...p.thinkTags, enabled } } : p))
                  }
                />
              </div>

              <div className="space-y-2">
                <Segmented
                  className="h-auto min-h-8 max-w-full flex-wrap"
                  value={draft.thinkTags.mode}
                  onChange={(mode) =>
                    setDraft((p) => (p ? { ...p, thinkTags: { ...p.thinkTags, mode } } : p))
                  }
                  options={[
                    { value: 'extract', label: '抽离至 reasoning_content (extract)' },
                    { value: 'merge', label: '合并为 <think> 正文 (merge)' },
                  ]}
                />
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {draft.thinkTags.mode === 'extract'
                    ? '从流式/非流式正文开头剥离 <think>/<thinking>/<thought> 块并迁入 reasoning_content（支持跨 SSE chunk 边界与 Markdown 代码块保护）。'
                    : '将上游返回的 reasoning_content 包装为 <think>...</think> 合并至正文开头，适配仅展示正文的客户端。'}
                </p>
              </div>

              <div className="grid min-w-0 gap-2.5 sm:grid-cols-2">
                <div>
                  <label htmlFor={`${uid}-tt-p`} className="text-muted-foreground mb-1 block text-[11px]">
                    限定供应商（逗号分隔，空=全部）
                  </label>
                  <Input
                    id={`${uid}-tt-p`}
                    value={draft.thinkTags.providersCsv}
                    placeholder="如 buddy, workbuddy"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) =>
                      setDraft((p) => (p ? { ...p, thinkTags: { ...p.thinkTags, providersCsv: e.target.value } } : p))
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div>
                  <label htmlFor={`${uid}-tt-m`} className="text-muted-foreground mb-1 block text-[11px]">
                    限定模型（通配符逗号分隔，空=全部）
                  </label>
                  <Input
                    id={`${uid}-tt-m`}
                    value={draft.thinkTags.modelsCsv}
                    placeholder="如 deepseek-*, qwen-*"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) =>
                      setDraft((p) => (p ? { ...p, thinkTags: { ...p.thinkTags, modelsCsv: e.target.value } } : p))
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
              </div>
            </fieldset>

            {/* 5. swap-detect */}
            <fieldset className="min-w-0 space-y-3 rounded-xl border border-black/[0.06] bg-black/[0.015] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
              <div className="flex items-center justify-between gap-3">
                <legend className="text-[13px] font-medium">
                  5. 「暗中偷换模型」实时监测 <span className="text-muted-foreground font-mono text-[11px]">swap-detect</span>
                </legend>
                <Switch
                  label="启用暗中偷换模型实时监测"
                  checked={draft.swapDetect.enabled}
                  onCheckedChange={(enabled) =>
                    setDraft((p) => (p ? { ...p, swapDetect: { ...p.swapDetect, enabled } } : p))
                  }
                />
              </div>
              <p className="text-muted-foreground text-xs leading-relaxed">
                仅在<strong>单次成功上游响应确认产出后</strong>（排在 <code className="font-mono">11-128</code> 抢救、<code className="font-mono">zero-output</code> 改道与 <code className="font-mono">6004/14003</code> 模型降级链之后）纯观测比对<strong>最终实际派发模型</strong>与上游回包 <code className="font-mono">model</code> 字段，绝不触发换号风暴或绕过冷却/熔断；已内置白名单排除同源零积分别名（如{' '}
                <code className="font-mono">hy4.1-flash <ArrowLeftRight className="inline size-3.5" strokeWidth={1.75} aria-label="双向映射" /> hy4.1-flash-free</code> 与官方日期快照后缀）。
              </p>

              <div>
                <label htmlFor={`${uid}-swap-wl`} className="text-muted-foreground mb-1 block text-[11px]">
                  额外自定义白名单等价对（每行一条，格式：模型A=模型B）
                </label>
                <Textarea
                  id={`${uid}-swap-wl`}
                  value={draft.swapDetect.extraWhitelistText}
                  placeholder={'例如：\nmy-alias=vendor-internal-model'}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) =>
                    setDraft((p) => (p ? { ...p, swapDetect: { ...p.swapDetect, extraWhitelistText: e.target.value } } : p))
                  }
                  className="min-h-16 font-mono text-xs"
                />
              </div>

              {/* 实时统计面板 */}
              <div className="bg-card space-y-2.5 rounded-lg border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-medium">实时监测统计</span>
                    <Badge tone="neutral">已检测 {fmtInt(swapStats?.totalChecked ?? 0)}</Badge>
                    <Badge tone={(swapStats?.totalSwapped ?? 0) > 0 ? 'warning' : 'success'} dot>
                      检出偷换 {fmtInt(swapStats?.totalSwapped ?? 0)}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={q.isFetching}
                      onClick={() => q.refetch()}
                    >
                      <RefreshCw className={cn('size-3.5', q.isFetching && 'animate-spin')} strokeWidth={1.75} />
                      刷新
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={clearStats.isPending || ((swapStats?.totalChecked ?? 0) === 0 && (swapStats?.totalSwapped ?? 0) === 0)}
                      onClick={() => clearStats.mutate()}
                    >
                      清空统计
                    </Button>
                  </div>
                </div>

                {!swapStats || swapStats.recentAlerts.length === 0 ? (
                  <Empty icon={<AlertTriangle strokeWidth={1.75} />} title="暂无偷换模型告警">
                    开启总开关与监测后，若上游回包模型名与请求模型不一致且不在白名单内，将在此实时记录最近 50 条告警。
                  </Empty>
                ) : (
                  <div className="space-y-2">
                    {swapStats.pairs.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {swapStats.pairs.slice(0, 8).map((p) => (
                          <Badge key={`${p.provider}-${p.requestedModel}-${p.servedModel}`} tone="warning">
                            <span className="min-w-0 truncate" title={`${p.provider}: ${p.requestedModel} → ${p.servedModel}`}>
                              {p.provider}: {p.requestedModel} → {p.servedModel}
                            </span>
                            ×{fmtInt(p.count)}
                          </Badge>
                        ))}
                      </div>
                    )}
                    <div className="max-h-48 max-w-full min-w-0 overflow-auto overscroll-contain rounded-md border">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-muted/40 text-muted-foreground border-b">
                          <tr>
                            <th className="px-2.5 py-1.5 font-medium whitespace-nowrap">时间</th>
                            <th className="px-2.5 py-1.5 font-medium whitespace-nowrap">供应商</th>
                            <th className="px-2.5 py-1.5 font-medium whitespace-nowrap">请求模型 → 实际回包</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y text-[11.5px]">
                          {swapStats.recentAlerts.slice(0, 15).map((a) => (
                            <tr key={a.id}>
                              <td className="text-muted-foreground px-2.5 py-1.5 font-sans whitespace-nowrap tabular-nums">
                                {fmtDateTime(a.at)}
                              </td>
                              <td className="max-w-40 truncate px-2.5 py-1.5 whitespace-nowrap" title={a.provider}>{a.provider}</td>
                              <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">
                                <span className="inline-block max-w-44 truncate align-middle" title={a.requestedModel}>{a.requestedModel}</span>
                                <span className="text-warning mx-1.5">→</span>
                                <span className="text-warning inline-block max-w-44 truncate align-middle font-medium" title={a.servedModel}>{a.servedModel}</span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            </fieldset>
          </div>
        )}
      </form>
    </Card>
  )
}
