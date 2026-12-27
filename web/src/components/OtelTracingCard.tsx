/**
 * 可选 OTLP/HTTP JSON 追踪导出配置卡片（独立精炼组件）。
 *
 * 严格默认关闭（opt-in），仅上报白名单聚合元数据（账号 UID 经不可逆 SHA-256 前 8 位匿名哈希），
 * 认证令牌由服务端 AES-GCM 加密存库并同步至 cn/global 双分片，永不回显明文。
 */
import { Activity, Eye, EyeOff, ShieldCheck } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input, Switch } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  type OtelConfig,
  type OtelTestResult,
  useOtelConfig,
  useSaveOtelConfig,
  useTestOtel,
} from '@/lib/config'
import { cn } from '@/lib/utils'

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-type',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
])

function isValidHttpUrl(raw: string): boolean {
  const s = raw.trim()
  if (s === '') return true
  if (s.length > 512 || /[\x00-\x1f\x7f\s]/.test(s)) return false
  try {
    const u = new URL(s)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.username === '' && u.password === ''
  } catch {
    return false
  }
}

export function OtelTracingCard() {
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
  const rateRef = useRef<HTMLInputElement>(null)
  const toRef = useRef<HTMLInputElement>(null)
  const hnRef = useRef<HTMLInputElement>(null)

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
        ? 'OTLP 端点必须是合法的 http:// 或 https:// 地址，且不含内嵌账密'
        : ''

  const rateVal = form?.sampleRate ?? 1
  const rateErr = !Number.isFinite(rateVal) || rateVal < 0 || rateVal > 1 ? '采样率需在 0 至 1 之间' : ''

  const toVal = form?.timeoutMs ?? 3000
  const toErr =
    !Number.isFinite(toVal) || toVal < 500 || toVal > 15_000 ? '超时需在 500 至 15000 毫秒之间' : ''

  const hnVal = form?.headerName.trim() ?? ''
  const hnErr =
    hnVal !== '' && (!HEADER_NAME_RE.test(hnVal) || FORBIDDEN_HEADERS.has(hnVal.toLowerCase()))
      ? '请求头名仅支持字母、数字与连字符，且不得覆盖保留 HTTP 头'
      : ''

  const showEpErr = (submitted || touched.ep) && epErr !== ''
  const showRateErr = (submitted || touched.rate) && rateErr !== ''
  const showToErr = (submitted || touched.to) && toErr !== ''
  const showHnErr = (submitted || touched.hn) && hnErr !== ''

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
    if (rateErr) {
      setLiveMsg(rateErr)
      rateRef.current?.focus()
      return
    }
    if (toErr) {
      setLiveMsg(toErr)
      toRef.current?.focus()
      return
    }
    if (hnErr) {
      setLiveMsg(hnErr)
      hnRef.current?.focus()
      return
    }
    setLiveMsg('')
    save.mutate(
      {
        enabled: form.enabled,
        endpoint: epVal,
        serviceName: form.serviceName.trim() || 'free-llm-router',
        headerName: hnVal || 'Authorization',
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
          setLiveMsg('OTLP 追踪配置已保存并同步至双分片')
        },
        onError: (err) => {
          setLiveMsg(`保存失败：${err.message}`)
        },
      },
    )
  }

  const handleTest = () => {
    if (!form) return
    setTouched((t) => ({ ...t, ep: true, hn: true, to: true }))
    if (epVal === '' || !isValidHttpUrl(epVal)) {
      const msg = epVal === '' ? '请先填写 OTLP 端点地址后再测通' : 'OTLP 端点格式不合法'
      setLiveMsg(msg)
      epRef.current?.focus()
      return
    }
    if (hnErr) {
      setLiveMsg(hnErr)
      hnRef.current?.focus()
      return
    }
    setTestResult(null)
    setLiveMsg('正在发送 OTLP 连通性测试 Span…')
    testMut.mutate(
      {
        endpoint: epVal,
        serviceName: form.serviceName.trim() || 'free-llm-router',
        headerName: hnVal || 'Authorization',
        headerPrefix: form.headerPrefix,
        timeoutMs: Number.isFinite(form.timeoutMs) ? Math.round(form.timeoutMs) : 3000,
        ...(tokenDraft.trim() !== '' ? { token: tokenDraft.trim() } : {}),
        ...(clearToken ? { clearToken: true } : {}),
      },
      {
        onSuccess: (r) => {
          setTestResult(r.result)
          setLiveMsg(
            r.ok
              ? `测通成功，HTTP ${r.result.status}，耗时 ${r.result.latencyMs}ms`
              : `测通失败：${r.result.error ?? `HTTP ${r.result.status}`}`,
          )
        },
        onError: (err) => {
          setTestResult({
            ok: false,
            status: 0,
            latencyMs: 0,
            endpoint: epVal,
            error: err.message,
          })
          setLiveMsg(`测通失败：${err.message}`)
        },
      },
    )
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <form onSubmit={handleSubmit} noValidate aria-labelledby={headingId}>
        <CardHeader className="flex min-w-0 flex-col items-stretch gap-3 sm:flex-row sm:items-start">
          <div className="flex w-full min-w-0 flex-1 items-start gap-3 sm:w-auto">
            <div className="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-lg [&>svg]:size-4">
              <Activity strokeWidth={1.75} aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <CardTitle id={headingId} className="break-words [overflow-wrap:anywhere]">
                OTLP 追踪导出（OpenTelemetry）
              </CardTitle>
              <CardDescription className="mt-1 leading-relaxed break-words [overflow-wrap:anywhere]">
                可选异步上报标准 OTLP/HTTP JSON 追踪数据，严格默认关闭；经后台 waitUntil 发送并带短超时隔离，失败绝不影响主对话响应。
              </CardDescription>
            </div>
          </div>
          {form && (
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 sm:justify-start">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={testMut.isPending || epVal === '' || !isValidHttpUrl(epVal) || hnErr !== ''}
                onClick={handleTest}
              >
                {testMut.isPending ? '测通中…' : '一键测通'}
              </Button>
              <Button type="submit" size="sm" disabled={!dirty || save.isPending}>
                {save.isPending ? '保存中…' : '保存'}
              </Button>
            </div>
          )}
        </CardHeader>

        {!form ? (
          <div className="px-4 pb-5 sm:px-5">
            <Skeleton className="h-28" />
          </div>
        ) : (
          <div className="space-y-4 px-4 pb-5 sm:px-5">
            <div className="flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 sm:items-center">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                  <span>启用 OTLP 异步追踪上报</span>
                  <Badge tone={form.enabled ? 'success' : 'neutral'} dot>
                    {form.enabled ? '已开启' : '默认关闭'}
                  </Badge>
                </div>
                <div className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                  关闭或未填端点时零外发、零额外开销；开启后自动同步至 cn 与 global 双分片。
                </div>
              </div>
              <Switch
                label="启用 OTLP 异步追踪上报"
                checked={form.enabled}
                onCheckedChange={(enabled) => setForm((f) => (f ? { ...f, enabled } : f))}
              />
            </div>

            <div className="bg-muted/40 flex items-start gap-2 rounded-lg border border-black/[0.05] px-3 py-2 text-xs leading-relaxed dark:border-white/[0.06]">
              <ShieldCheck className="text-primary mt-0.5 size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <div className="text-muted-foreground min-w-0">
                <span className="text-foreground font-medium">严格脱敏白名单：</span>
                仅导出模型名、供应商、不可逆账号哈希（SHA-256 前 8 位）、Token 用量、耗时、状态码、流式标记与工具数；
                <span className="text-foreground">绝不外发</span>完整账号 UID、凭据、API Key 或用户对话/响应正文。
              </div>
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
                  <p id={`${baseId}-ep-err`} className="text-danger mt-1 text-xs">
                    {epErr}
                  </p>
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
                    ref={rateRef}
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
                    aria-describedby={showRateErr ? `${baseId}-rate-err` : undefined}
                    className={cn('h-9 tabular-nums text-xs', showRateErr && 'border-danger')}
                  />
                  {showRateErr && (
                    <p id={`${baseId}-rate-err`} className="text-danger mt-1 text-[11px]">
                      {rateErr}
                    </p>
                  )}
                </div>

                <div className="min-w-0">
                  <label htmlFor={`${baseId}-to`} className="mb-1 block text-xs font-medium">
                    超时（毫秒）
                  </label>
                  <Input
                    ref={toRef}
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
                    aria-describedby={showToErr ? `${baseId}-to-err` : undefined}
                    className={cn('h-9 tabular-nums text-xs', showToErr && 'border-danger')}
                  />
                  {showToErr && (
                    <p id={`${baseId}-to-err`} className="text-danger mt-1 text-[11px]">
                      {toErr}
                    </p>
                  )}
                </div>
              </div>

              <div className="min-w-0">
                <label htmlFor={`${baseId}-hn`} className="mb-1 block text-xs font-medium">
                  认证请求头名
                </label>
                <Input
                  ref={hnRef}
                  id={`${baseId}-hn`}
                  name="headerName"
                  value={form.headerName}
                  onChange={(e) => setForm((f) => (f ? { ...f, headerName: e.target.value } : f))}
                  onBlur={() => setTouched((t) => ({ ...t, hn: true }))}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  aria-invalid={showHnErr ? 'true' : 'false'}
                  aria-describedby={showHnErr ? `${baseId}-hn-err` : undefined}
                  placeholder="Authorization"
                  className={cn('h-9 font-mono text-xs', showHnErr && 'border-danger')}
                />
                {showHnErr && (
                  <p id={`${baseId}-hn-err`} className="text-danger mt-1 text-[11px]">
                    {hnErr}
                  </p>
                )}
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
                    认证令牌 Token（AES-GCM 加密存库，永不回显明文）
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
                          setLiveMsg('已标记清除认证令牌，保存后生效')
                        }}
                      >
                        清除令牌
                      </Button>
                    </div>
                  )}
                  {form.hasToken && clearToken && (
                    <div className="flex items-center gap-2">
                      <Badge tone="warning">待清除</Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => {
                          setClearToken(false)
                          setLiveMsg('已取消清除认证令牌')
                        }}
                      >
                        撤销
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
                        : '可选，输入认证令牌或 API Key'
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
                  'rounded-lg border px-3 py-2 text-xs leading-relaxed break-words',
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
