import {
  Activity,
  ChevronRight,
  Cpu,
  Eye,
  EyeOff,
  FlaskConical,
  PauseCircle,
  PlayCircle,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react'
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Label, Switch, Textarea } from '@/components/ui/input'
import { Segmented, Skeleton } from '@/components/ui/misc'
import {
  type PrivacyCustomRegex,
  type PrivacyModelDetectorKind,
  type PrivacyModelOnError,
  type PrivacyProviderScope,
  type PrivacyRedactAction,
  type PrivacyRedactConfig,
  type PrivacyRedactUpdatePatch,
  useClearPrivacyStats,
  usePrivacyRedactConfig,
  useSavePrivacyRedactConfig,
  useTestPrivacyModel,
  useTestPrivacyRedact,
} from '@/lib/privacy-redact'
import { useProviders } from '@/lib/queries'
import { cn, fmtDateTime, fmtInt } from '@/lib/utils'

function linesToList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function listToLines(list: string[]): string {
  return list.join('\n')
}

const DEFAULT_SAMPLE_TEXT = [
  '请帮我检查这段配置是否有问题：',
  'OPENAI_API_KEY=sk-proj-9k2mN7xQ4vL8pR1wT6yB3cF5hJ0dS2aE',
  'DATABASE_URL=postgres://admin:SuperSecretPass99!@db.internal:5432/prod',
  '联系人：zhangsan@corp-real.com，手机 13800138000，测试邮箱 demo@example.com。',
].join('\n')

/** 双向隐私脱敏与可选语义推理增强配置卡片（位于「配置 → 安全与跨域」）。 */
export function PrivacyRedactCard() {
  const headingId = useId()
  const baseUrlId = useId()
  const modelNameId = useId()
  const apiKeyId = useId()
  const minScoreId = useId()
  const timeoutId = useId()
  const customTermsId = useId()
  const allowlistId = useId()
  const sampleId = useId()

  const q = usePrivacyRedactConfig()
  const providersQ = useProviders()
  const save = useSavePrivacyRedactConfig()
  const previewMut = useTestPrivacyRedact()
  const modelTestMut = useTestPrivacyModel()
  const clearStats = useClearPrivacyStats()

  const [form, setForm] = useState<PrivacyRedactConfig | null>(null)
  const [customTermsText, setCustomTermsText] = useState('')
  const [allowlistText, setAllowlistText] = useState('')
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [showApiKey, setShowApiKey] = useState(false)
  const [touchedUrl, setTouchedUrl] = useState(false)
  const [touchedModel, setTouchedModel] = useState(false)
  const [sampleText, setSampleText] = useState(DEFAULT_SAMPLE_TEXT)
  const [previewWithModel, setPreviewWithModel] = useState(false)

  useEffect(() => {
    if (!q.data?.config) return
    const c = q.data.config
    setForm(c)
    setCustomTermsText(listToLines(c.customTerms))
    setAllowlistText(listToLines(c.allowlist))
    setApiKeyDraft('')
    setClearApiKey(false)
    setTouchedUrl(false)
    setTouchedModel(false)
  }, [q.data?.config])

  const buildPatch = (f: PrivacyRedactConfig): PrivacyRedactUpdatePatch => ({
    enabled: f.enabled,
    paused: f.paused,
    action: f.action,
    categories: { ...f.categories },
    providerScope: f.providerScope,
    providers: f.providers,
    customTerms: linesToList(customTermsText),
    customRegexes: f.customRegexes.filter((r) => r.pattern.trim() !== ''),
    allowlist: linesToList(allowlistText),
    modelDetector: {
      enabled: f.modelDetector.enabled,
      kind: f.modelDetector.kind,
      baseUrl: f.modelDetector.baseUrl.trim(),
      model: f.modelDetector.model.trim(),
      minScore: f.modelDetector.minScore,
      timeoutMs: f.modelDetector.timeoutMs,
      onError: f.modelDetector.onError,
      ...(clearApiKey
        ? { clearApiKey: true }
        : apiKeyDraft.trim() !== ''
          ? { apiKey: apiKeyDraft.trim() }
          : {}),
    },
  })

  const dirty = useMemo(() => {
    if (!form || !q.data?.config) return false
    const base = q.data.config
    if (apiKeyDraft.trim() !== '' || clearApiKey) return true
    const normalizedCurrent: PrivacyRedactConfig = {
      ...form,
      customTerms: linesToList(customTermsText),
      allowlist: linesToList(allowlistText),
      modelDetector: {
        ...form.modelDetector,
        baseUrl: form.modelDetector.baseUrl.trim(),
        model: form.modelDetector.model.trim(),
      },
    }
    return JSON.stringify(normalizedCurrent) !== JSON.stringify(base)
  }, [form, q.data?.config, customTermsText, allowlistText, apiKeyDraft, clearApiKey])

  const urlError = useMemo(() => {
    if (!form?.modelDetector.enabled) return ''
    const v = form.modelDetector.baseUrl.trim()
    if (v === '') return '已启用语义推理模型时必须填写 http:// 或 https:// 端点地址。'
    if (!/^https?:\/\/\S+$/i.test(v)) return '请输入完整的 http:// 或 https:// 地址。'
    return ''
  }, [form?.modelDetector.enabled, form?.modelDetector.baseUrl])

  const modelError = useMemo(() => {
    if (!form?.modelDetector.enabled || form.modelDetector.kind !== 'openai') return ''
    if (form.modelDetector.model.trim() === '') return 'OpenAI 兼容模式必须填写模型名称（例如 qwen2.5:3b）。'
    return ''
  }, [form?.modelDetector.enabled, form?.modelDetector.kind, form?.modelDetector.model])

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    if (!form) return
    setTouchedUrl(true)
    setTouchedModel(true)
    if (urlError || modelError) return
    save.mutate(buildPatch(form))
  }

  const togglePauseQuick = () => {
    if (!form) return
    const nextPaused = !form.paused
    setForm({ ...form, paused: nextPaused })
    save.mutate({ paused: nextPaused })
  }

  const toggleProvider = (pid: string) => {
    if (!form) return
    const has = form.providers.includes(pid)
    setForm({
      ...form,
      providers: has ? form.providers.filter((x) => x !== pid) : [...form.providers, pid],
    })
  }

  const updateRegex = (idx: number, patch: Partial<PrivacyCustomRegex>) => {
    if (!form) return
    const next = form.customRegexes.map((r, i) => (i === idx ? { ...r, ...patch } : r))
    setForm({ ...form, customRegexes: next })
  }

  const removeRegex = (idx: number) => {
    if (!form) return
    setForm({ ...form, customRegexes: form.customRegexes.filter((_, i) => i !== idx) })
  }

  const addRegex = () => {
    if (!form) return
    setForm({
      ...form,
      customRegexes: [...form.customRegexes, { label: 'CUSTOM', pattern: '' }],
    })
  }

  const stats = q.data?.stats
  const providerList = providersQ.data?.providers ?? []

  const statusBadge = !form ? null : !form.enabled ? (
    <Badge tone="neutral" dot>
      未启用
    </Badge>
  ) : form.paused ? (
    <Badge tone="warning" dot>
      已暂停
    </Badge>
  ) : (
    <Badge tone="success" dot>
      运行中 · {form.action === 'mask' ? '自动脱敏还原' : form.action === 'block' ? '命中拦截' : '仅提醒'}
    </Badge>
  )

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} aria-labelledby={headingId} noValidate>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="text-muted-foreground mt-0.5 shrink-0 [&>svg]:size-4">
              <ShieldCheck strokeWidth={1.75} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle id={headingId}>双向隐私脱敏（Privacy Redaction）</CardTitle>
                {statusBadge}
              </div>
              <CardDescription className="mt-1">
                在发往外部免费/第三方模型前，自动将密钥与个人隐私替换为确定性占位符，并在流式与工具调用返回时无损还原。所有映射仅驻留内存，绝不落盘。
              </CardDescription>
            </div>
          </div>
          {form && (
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {form.enabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={save.isPending}
                  onClick={togglePauseQuick}
                >
                  {form.paused ? (
                    <>
                      <PlayCircle strokeWidth={1.75} /> 恢复脱敏
                    </>
                  ) : (
                    <>
                      <PauseCircle strokeWidth={1.75} /> 一键暂停
                    </>
                  )}
                </Button>
              )}
              {dirty && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    if (!q.data?.config) return
                    setForm(q.data.config)
                    setCustomTermsText(listToLines(q.data.config.customTerms))
                    setAllowlistText(listToLines(q.data.config.allowlist))
                    setApiKeyDraft('')
                    setClearApiKey(false)
                  }}
                >
                  还原
                </Button>
              )}
              <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                {save.isPending ? '保存中…' : '保存配置'}
              </Button>
            </div>
          )}
        </CardHeader>

        {!form ? (
          <div className="space-y-3 px-5 pb-5">
            {q.isError ? (
              <div className="border-danger/30 bg-danger/[0.06] rounded-lg border px-3.5 py-3">
                <div className="text-danger flex items-center gap-2 text-[13px] font-medium">
                  <ShieldAlert className="size-4" strokeWidth={1.75} /> 读取隐私脱敏配置失败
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
                  {q.isFetching ? '重试中…' : '重试'}
                </Button>
              </div>
            ) : (
              <>
                <Skeleton className="h-14" />
                <Skeleton className="h-24" />
              </>
            )}
          </div>
        ) : (
          <div className="space-y-5 px-5 pb-5">
            {/* 1. 总开关与处置策略 */}
            <div className="divide-y rounded-xl border">
              <div className="flex items-start justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium">启用双向隐私脱敏</div>
                  <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                    覆盖 OpenAI Chat、Responses API 与 Anthropic Messages 三大入口；默认关闭，开启后仅对生效范围内的供应商执行。
                  </div>
                </div>
                <Switch
                  checked={form.enabled}
                  onCheckedChange={(v) => setForm({ ...form, enabled: v, ...(v ? {} : { paused: false }) })}
                  label="启用双向隐私脱敏"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium">命中处置模式</div>
                  <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                    {form.action === 'mask'
                      ? '脱敏并还原：将敏感信息替换为 {{KIND_xxxx}} 占位符，模型返回时自动无损还原（含跨 chunk SSE 与 Tool Call 参数）。'
                      : form.action === 'warn'
                        ? '仅提醒记录：不改写请求内容，只在内存统计中记录命中类别与次数，适合上线前评估误报。'
                        : '命中即拦截：检测到敏感信息立即返回 HTTP 422 阻止外发，适合高敏感零外泄场景。'}
                  </div>
                </div>
                <Segmented<PrivacyRedactAction>
                  value={form.action}
                  onChange={(v) => setForm({ ...form, action: v })}
                  options={[
                    { value: 'mask', label: '脱敏还原' },
                    { value: 'warn', label: '仅提醒' },
                    { value: 'block', label: '命中拦截' },
                  ]}
                />
              </div>
            </div>

            {/* 2. 内置确定性检测类别 */}
            <fieldset className="space-y-2.5">
              <legend className="text-[13px] font-medium">内置零依赖规则（本地毫秒级检测）</legend>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {(
                  [
                    ['secrets', '高置信密钥与凭据', 'PEM 私钥、sk-/ghp_/AKIA、JWT、Bearer、URL 密码、.env 敏感赋值'],
                    ['email', '电子邮箱地址', '自动排除 example.com / .test 与 @2x.png 等资源名'],
                    ['phone', '中国大陆手机号', '带边界防护的 11 位号段，避免误伤长数字串'],
                    ['idCard', '18 位身份证号', '严格 GB 11643 校验位 + 合法出生日期校验'],
                    ['bankCard', '银行卡号', '13–19 位 + Luhn 校验位与发卡组织首段校验'],
                    ['publicIp', '公网 IPv4 地址', '排除私网/回环段与版本号前缀（默认关闭）'],
                  ] as const
                ).map(([key, title, desc]) => (
                  <div
                    key={key}
                    className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium">{title}</div>
                      <div className="text-muted-foreground mt-0.5 text-[11.5px] leading-relaxed">{desc}</div>
                    </div>
                    <Switch
                      checked={form.categories[key]}
                      onCheckedChange={(v) =>
                        setForm({ ...form, categories: { ...form.categories, [key]: v } })
                      }
                      label={title}
                    />
                  </div>
                ))}
              </div>
            </fieldset>

            {/* 3. 按供应商生效范围 */}
            <div className="space-y-2.5 rounded-xl border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] font-medium">按供应商生效范围</div>
                  <div className="text-muted-foreground text-xs">
                    可设为仅对免费/第三方渠道脱敏，或豁免你高度信任的自建/官渠供应商。
                  </div>
                </div>
                <Segmented<PrivacyProviderScope>
                  value={form.providerScope}
                  onChange={(v) => setForm({ ...form, providerScope: v })}
                  options={[
                    { value: 'all', label: '全部供应商' },
                    { value: 'include', label: '仅指定供应商' },
                    { value: 'exclude', label: '豁免信任供应商' },
                  ]}
                />
              </div>

              {form.providerScope !== 'all' && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {providerList.map((p) => {
                    const selected = form.providers.includes(p.id)
                    return (
                      <button
                        key={p.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => toggleProvider(p.id)}
                        className={cn(
                          'inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors',
                          selected
                            ? 'border-[#0071E3] bg-[#0071E3]/10 text-[#0071E3] dark:border-[#0A84FF] dark:bg-[#0A84FF]/15 dark:text-[#409CFF]'
                            : 'border-black/[0.08] text-muted-foreground hover:text-foreground dark:border-white/[0.1]',
                        )}
                      >
                        <span>{p.name}</span>
                        <span className="opacity-60">({p.id})</span>
                      </button>
                    )
                  })}
                  {providerList.length === 0 && (
                    <span className="text-muted-foreground text-xs">暂无可选供应商列表</span>
                  )}
                </div>
              )}
            </div>

            {/* 4. 折叠区：自定义词 / 正则 / 白名单（原生 <details>，支持 Ctrl+F 查找且互不排斥） */}
            <details className="group rounded-xl border">
              <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-[13.5px] font-medium select-none">
                <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
                <span>自定义敏感词、正则与「从不脱敏」白名单</span>
                <Badge tone="neutral" className="ml-auto">
                  {linesToList(customTermsText).length} 词 · {form.customRegexes.length} 正则 ·{' '}
                  {linesToList(allowlistText).length} 白名单
                </Badge>
              </summary>
              <div className="space-y-4 border-t px-4 py-3.5">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={customTermsId} hint="每行一条（≥2字符），精确匹配">
                      自定义敏感词
                    </Label>
                    <Textarea
                      id={customTermsId}
                      name="customTerms"
                      value={customTermsText}
                      onChange={(e) => setCustomTermsText(e.target.value)}
                      placeholder={'例如：内部项目代号\n客户公司全称'}
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="none"
                      className="min-h-24"
                    />
                  </div>
                  <div>
                    <Label htmlFor={allowlistId} hint="每行一条，支持 * 通配符，命中后永不脱敏">
                      「从不脱敏」白名单
                    </Label>
                    <Textarea
                      id={allowlistId}
                      name="allowlist"
                      value={allowlistText}
                      onChange={(e) => setAllowlistText(e.target.value)}
                      placeholder={'例如：*@my-demo.local\ntest_sk_*\n13800138000'}
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="none"
                      className="min-h-24"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[13px] font-medium">自定义正则规则</div>
                    <Button type="button" size="sm" variant="outline" onClick={addRegex}>
                      <Plus strokeWidth={1.75} /> 添加正则
                    </Button>
                  </div>
                  {form.customRegexes.length === 0 ? (
                    <div className="text-muted-foreground text-xs">暂无自定义正则规则。</div>
                  ) : (
                    <div className="space-y-2">
                      {form.customRegexes.map((r, idx) => (
                        <div key={idx} className="flex flex-wrap items-center gap-2">
                          <Input
                            aria-label={`自定义正则 #${idx + 1} 类别标签`}
                            value={r.label}
                            onChange={(e) => updateRegex(idx, { label: e.target.value })}
                            placeholder="标签如 EMP_ID"
                            spellCheck={false}
                            autoCorrect="off"
                            autoCapitalize="none"
                            className="w-36 font-mono text-xs"
                          />
                          <Input
                            aria-label={`自定义正则 #${idx + 1} 表达式`}
                            value={r.pattern}
                            onChange={(e) => updateRegex(idx, { pattern: e.target.value })}
                            placeholder="正则如 EMP-[0-9]{6}"
                            spellCheck={false}
                            autoCorrect="off"
                            autoCapitalize="none"
                            className="min-w-[200px] flex-1 font-mono text-xs"
                          />
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`删除自定义正则 #${idx + 1}`}
                            onClick={() => removeRegex(idx)}
                          >
                            <Trash2 strokeWidth={1.75} />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </details>

            {/* 5. 折叠区：可选「语义推理模型」增强（默认关闭） */}
            <details className="group rounded-xl border" open={form.modelDetector.enabled}>
              <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-[13.5px] font-medium select-none">
                <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
                <Cpu className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                <span>可选：语义推理模型增强（识别自然语言人名、地址、无前缀密码）</span>
                <Badge tone={form.modelDetector.enabled ? 'info' : 'neutral'} className="ml-auto">
                  {form.modelDetector.enabled
                    ? form.modelDetector.kind === 'openai'
                      ? 'OpenAI 兼容端点'
                      : 'PII HTTP Sidecar'
                    : '未启用（纯规则）'}
                </Badge>
              </summary>
              <div className="space-y-4 border-t px-4 py-3.5">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">启用语义推理模型检测</div>
                    <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                      不内嵌任何本地大模型权重（零额外内存与镜像膨胀）。可对接本机 Ollama / LM Studio / llama.cpp，或独立部署的 GLiNER / Presidio HTTP Sidecar，且自带增量段落哈希缓存。
                    </div>
                  </div>
                  <Switch
                    checked={form.modelDetector.enabled}
                    onCheckedChange={(v) =>
                      setForm({ ...form, modelDetector: { ...form.modelDetector, enabled: v } })
                    }
                    label="启用语义推理模型检测"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[13px] font-medium">推理后端类型</div>
                  <Segmented<PrivacyModelDetectorKind>
                    value={form.modelDetector.kind}
                    onChange={(v) => setForm({ ...form, modelDetector: { ...form.modelDetector, kind: v } })}
                    options={[
                      { value: 'openai', label: '本地 OpenAI 兼容小模型' },
                      { value: 'sidecar', label: '标准 PII Sidecar (POST /detect)' },
                    ]}
                  />
                </div>

                <div className="grid gap-3.5 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={baseUrlId} hint="仅支持 http:// 或 https://">
                      推理端点 Base URL
                    </Label>
                    <Input
                      id={baseUrlId}
                      name="modelBaseUrl"
                      type="url"
                      value={form.modelDetector.baseUrl}
                      onBlur={() => setTouchedUrl(true)}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          modelDetector: { ...form.modelDetector, baseUrl: e.target.value },
                        })
                      }
                      aria-invalid={touchedUrl && urlError !== '' ? 'true' : 'false'}
                      aria-describedby={touchedUrl && urlError !== '' ? `${baseUrlId}-err` : undefined}
                      placeholder={
                        form.modelDetector.kind === 'openai'
                          ? 'http://127.0.0.1:11434/v1'
                          : 'http://127.0.0.1:8788/detect'
                      }
                      spellCheck={false}
                      autoCorrect="off"
                      autoCapitalize="none"
                      className="font-mono text-xs"
                    />
                    {touchedUrl && urlError !== '' && (
                      <div id={`${baseUrlId}-err`} className="text-danger mt-1 text-xs">
                        错误：{urlError}
                      </div>
                    )}
                  </div>

                  {form.modelDetector.kind === 'openai' ? (
                    <div>
                      <Label htmlFor={modelNameId} hint="建议 1.5B–7B 轻量本地模型">
                        模型名称
                      </Label>
                      <Input
                        id={modelNameId}
                        name="modelName"
                        value={form.modelDetector.model}
                        onBlur={() => setTouchedModel(true)}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            modelDetector: { ...form.modelDetector, model: e.target.value },
                          })
                        }
                        aria-invalid={touchedModel && modelError !== '' ? 'true' : 'false'}
                        aria-describedby={touchedModel && modelError !== '' ? `${modelNameId}-err` : undefined}
                        placeholder="qwen2.5:3b"
                        spellCheck={false}
                        autoCorrect="off"
                        autoCapitalize="none"
                        className="font-mono text-xs"
                      />
                      {touchedModel && modelError !== '' && (
                        <div id={`${modelNameId}-err`} className="text-danger mt-1 text-xs">
                          错误：{modelError}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-muted-foreground rounded-lg border border-dashed px-3 py-2 text-xs leading-relaxed">
                      协议约定：<code className="font-mono">POST /detect</code>，入参{' '}
                      <code className="font-mono">{'{"texts":[...]}'}</code>，出参{' '}
                      <code className="font-mono">{'{"results":[[{"start":0,"end":2,"label":"PERSON","score":0.95}]]}'}</code>。
                    </div>
                  )}

                  <div>
                    <Label
                      htmlFor={apiKeyId}
                      hint={
                        form.modelDetector.hasApiKey && !clearApiKey
                          ? '已加密保存（留空则保持不变）'
                          : '可选，AES-GCM 加密存库'
                      }
                    >
                      端点 API Key
                    </Label>
                    <div className="flex items-center gap-1.5">
                      <Input
                        id={apiKeyId}
                        name="modelApiKey"
                        type={showApiKey ? 'text' : 'password'}
                        autoComplete="new-password"
                        value={apiKeyDraft}
                        onChange={(e) => {
                          setApiKeyDraft(e.target.value)
                          if (e.target.value !== '') setClearApiKey(false)
                        }}
                        placeholder={
                          form.modelDetector.hasApiKey && !clearApiKey
                            ? '••••••••（输入新值覆盖）'
                            : '本地 Ollama 通常无需填写'
                        }
                        className="font-mono text-xs"
                      />
                      <Button
                        type="button"
                        size="icon"
                        variant="outline"
                        aria-pressed={showApiKey}
                        aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                        onClick={() => setShowApiKey((v) => !v)}
                      >
                        {showApiKey ? <EyeOff strokeWidth={1.75} /> : <Eye strokeWidth={1.75} />}
                      </Button>
                      {form.modelDetector.hasApiKey && !clearApiKey && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setClearApiKey(true)
                            setApiKeyDraft('')
                          }}
                        >
                          清除
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <Label htmlFor={minScoreId} hint={`当前 ${form.modelDetector.minScore.toFixed(2)}`}>
                        置信度阈值
                      </Label>
                      <input
                        id={minScoreId}
                        type="range"
                        min={0.1}
                        max={0.99}
                        step={0.05}
                        value={form.modelDetector.minScore}
                        onChange={(e) =>
                          setForm({
                            ...form,
                            modelDetector: {
                              ...form.modelDetector,
                              minScore: Number.parseFloat(e.target.value),
                            },
                          })
                        }
                        className="mt-2 w-full accent-[#0071E3]"
                      />
                    </div>
                    <div>
                      <Label htmlFor={timeoutId} hint="500–30000 ms">
                        单次超时 (ms)
                      </Label>
                      <Input
                        id={timeoutId}
                        type="number"
                        min={500}
                        max={30000}
                        step={500}
                        value={form.modelDetector.timeoutMs}
                        onChange={(e) => {
                          const n = Number.parseInt(e.target.value, 10)
                          if (Number.isFinite(n)) {
                            setForm({
                              ...form,
                              modelDetector: { ...form.modelDetector, timeoutMs: n },
                            })
                          }
                        }}
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">推理模型异常时的故障策略</div>
                    <div className="text-muted-foreground text-xs">
                      {form.modelDetector.onError === 'fail_closed'
                        ? '严格 Fail-Closed（推荐）：推理端点超时或离线时返回 HTTP 503 拦截，绝不裸奔外发原文。'
                        : '降级仅规则继续：推理端点不可用时自动记告警并仅凭确定性规则脱敏后继续发送。'}
                    </div>
                  </div>
                  <Segmented<PrivacyModelOnError>
                    value={form.modelDetector.onError}
                    onChange={(v) => setForm({ ...form, modelDetector: { ...form.modelDetector, onError: v } })}
                    options={[
                      { value: 'fail_closed', label: '严格拦下 (503)' },
                      { value: 'rules_only', label: '降级仅规则' },
                    ]}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={modelTestMut.isPending || form.modelDetector.baseUrl.trim() === ''}
                    onClick={() => modelTestMut.mutate({ draftConfig: buildPatch(form) })}
                  >
                    {modelTestMut.isPending ? '测试连通中…' : '测试推理端点连通性'}
                  </Button>
                  <div role="status" aria-live="polite" className="text-xs">
                    {modelTestMut.data && (
                      <span className={modelTestMut.data.ok ? 'text-[#1D8338] dark:text-[#30D158]' : 'text-danger'}>
                        {modelTestMut.data.ok
                          ? `连通成功（${modelTestMut.data.latencyMs} ms，样本识别 ${modelTestMut.data.detectedCount} 处：${modelTestMut.data.detectedKinds.join('、') || '无'}）`
                          : `连通失败：${modelTestMut.data.error ?? '未知错误'}`}
                      </span>
                    )}
                    {modelTestMut.isError && (
                      <span className="text-danger">测试失败：{modelTestMut.error.message}</span>
                    )}
                  </div>
                </div>
              </div>
            </details>

            {/* 6. 折叠区：实时「试一试」脱敏与还原预览 */}
            <details className="group rounded-xl border">
              <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-[13.5px] font-medium select-none">
                <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
                <FlaskConical className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                <span>实时「试一试」：预览脱敏效果与往返无损还原</span>
              </summary>
              <div className="space-y-3 border-t px-4 py-3.5">
                <div>
                  <Label htmlFor={sampleId} hint="使用当前表单草稿实时预览，不会计入统计或外发">
                    测试样本文本
                  </Label>
                  <Textarea
                    id={sampleId}
                    value={sampleText}
                    onChange={(e) => setSampleText(e.target.value)}
                    className="min-h-24"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <Switch
                      checked={previewWithModel}
                      disabled={!form.modelDetector.enabled}
                      onCheckedChange={setPreviewWithModel}
                      label="测试时调用语义推理模型"
                    />
                    <span className="text-muted-foreground">
                      同时测试语义推理模型{!form.modelDetector.enabled ? '（需先在上方开启）' : ''}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={previewMut.isPending || sampleText.trim() === ''}
                    onClick={() =>
                      previewMut.mutate({
                        text: sampleText,
                        useModel: previewWithModel && form.modelDetector.enabled,
                        draftConfig: buildPatch(form),
                      })
                    }
                  >
                    {previewMut.isPending ? '分析中…' : '运行脱敏预览'}
                  </Button>
                </div>

                <div role="status" aria-live="polite">
                  {previewMut.data && (
                    <div className="space-y-2.5 rounded-lg border bg-black/[0.02] p-3 dark:bg-white/[0.02]">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge tone={previewMut.data.hitCount > 0 ? 'info' : 'neutral'}>
                          命中 {previewMut.data.hitCount} 处
                        </Badge>
                        <Badge tone={previewMut.data.roundtripOk ? 'success' : 'danger'}>
                          {previewMut.data.roundtripOk ? '往返还原 100% 一致' : '还原存在差异'}
                        </Badge>
                        {previewMut.data.modelDegraded && (
                          <Badge tone="warning">推理模型已降级：{previewMut.data.modelError}</Badge>
                        )}
                      </div>
                      <pre className="overflow-x-auto rounded-md border bg-card p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all">
                        {previewMut.data.redactedText}
                      </pre>
                      {previewMut.data.hits.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {previewMut.data.hits.map((h, i) => (
                            <span
                              key={`${h.placeholder}-${i}`}
                              className="inline-flex items-center gap-1 rounded-md border bg-card px-2 py-0.5 font-mono text-[11px]"
                            >
                              <span className="font-semibold">{h.kind}</span>
                              <span className="text-muted-foreground">→ {h.placeholder}</span>
                              <span className="text-muted-foreground">({h.preview})</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </details>

            {/* 7. 折叠区：内存观测统计（零敏感原文） */}
            {stats && (
              <details className="group rounded-xl border">
                <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-[13.5px] font-medium select-none">
                  <ChevronRight className="size-4 shrink-0 transition-transform group-open:rotate-90" />
                  <Activity className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
                  <span>内存观测统计（重启归零，绝不记录原值）</span>
                  <Badge tone="neutral" className="ml-auto">
                    扫描 {fmtInt(stats.totalScanned)} · 脱敏 {fmtInt(stats.totalMasked)} · 拦截{' '}
                    {fmtInt(stats.totalBlocked)}
                  </Badge>
                </summary>
                <div className="space-y-3 border-t px-4 py-3.5">
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {[
                      ['扫描请求', stats.totalScanned],
                      ['脱敏改写', stats.totalMasked],
                      ['响应还原次数', stats.totalRestoredPlaceholders],
                      ['拦截 / 503 保护', stats.totalBlocked + stats.totalFailClosed],
                    ].map(([label, val]) => (
                      <div key={String(label)} className="rounded-lg border px-3 py-2">
                        <div className="text-muted-foreground text-[11.5px]">{label}</div>
                        <div className="mt-0.5 text-base font-semibold tabular-nums">{fmtInt(Number(val))}</div>
                      </div>
                    ))}
                  </div>

                  {Object.keys(stats.byKind).length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {Object.entries(stats.byKind)
                        .sort((a, b) => b[1] - a[1])
                        .map(([k, count]) => (
                          <Badge key={k} tone="outline">
                            {k}: {fmtInt(count)}
                          </Badge>
                        ))}
                    </div>
                  )}

                  {stats.recentEvents.length > 0 && (
                    <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border p-2 text-xs">
                      {stats.recentEvents.slice(0, 10).map((ev) => (
                        <div
                          key={ev.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                        >
                          <div className="flex items-center gap-1.5">
                            <Badge
                              tone={ev.blocked ? 'danger' : ev.action === 'warn' ? 'warning' : 'info'}
                            >
                              {ev.action}
                            </Badge>
                            <span className="font-mono">{ev.provider}/{ev.model}</span>
                            <span className="text-muted-foreground">
                              命中 {ev.hitCount} 处（{ev.kinds.join('、')}）
                            </span>
                          </div>
                          <span className="text-muted-foreground tabular-nums">{fmtDateTime(ev.time)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={clearStats.isPending}
                      onClick={() => clearStats.mutate(false)}
                    >
                      清空计数
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={clearStats.isPending}
                      onClick={() => clearStats.mutate(true)}
                    >
                      清空计数并重置内存映射表
                    </Button>
                  </div>
                </div>
              </details>
            )}
          </div>
        )}
      </form>
    </Card>
  )
}
