import { RefreshCw, ShieldAlert, Trash2 } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Switch, Textarea } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  previewSecretAlert,
  type SecretAlertKind,
  type SecretAlertPatch,
  type SecretAlertPreview,
  useClearSecretAlertStats,
  useSaveSecretAlertConfig,
  useSecretAlertConfig,
} from '@/lib/config'
import { normalizeSecretAlertAllowlist, secretAlertForm, type SecretAlertDraft } from '@/lib/secret-alert-form'
import { fmtDateTime, fmtInt } from '@/lib/utils'

const labels: Record<SecretAlertKind, string> = {
  pemPrivateKey: 'PEM 私钥',
  providerKey: '厂商密钥',
  jwt: 'JWT 令牌',
  urlCredentials: 'URL 内嵌密码',
}
const kinds = Object.keys(labels) as SecretAlertKind[]

export function SecretAlertCard() {
  const id = useId()
  const query = useSecretAlertConfig()
  const save = useSaveSecretAlertConfig()
  const clear = useClearSecretAlertStats()
  const [draft, setDraft] = useState<SecretAlertDraft>()
  const [confirm, setConfirm] = useState<'reset' | 'clear'>()
  const [testing, setTesting] = useState(false)
  const [preview, setPreview] = useState<SecretAlertPreview>()
  const [error, setError] = useState('')
  const sample = useRef<HTMLTextAreaElement>(null)
  const stored = query.data?.config
  const { config, patch } = stored ? secretAlertForm(stored, draft) : {}
  const stats = query.data?.stats
  const busy = save.isPending || clear.isPending || testing

  function edit(change?: SecretAlertPatch) {
    setDraft(stored && config && change && {
      base: stored,
      value: { ...config, ...change, rules: { ...config.rules, ...change.rules } },
    })
    setPreview(undefined)
    setError('')
  }

  async function testSample() {
    if (!config || !sample.current) return
    const text = sample.current.value
    if (!text.trim()) {
      setError('请先输入测试文本')
      sample.current.focus()
      return
    }
    sample.current.value = ''
    setTesting(true)
    setPreview(undefined)
    setError('')
    try {
      setPreview(await previewSecretAlert(text, { ...config, allowlist: normalizeSecretAlertAllowlist(config.allowlist) }))
    } catch (e) {
      setError(e instanceof Error ? e.message : '检测失败，请重试')
    } finally {
      setTesting(false)
    }
  }

  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader>
        <div className="flex min-w-0 gap-3">
          <div className="text-muted-foreground mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border bg-black/[0.03] dark:bg-white/[0.04]">
            <ShieldAlert className="size-4" strokeWidth={1.75} aria-hidden />
          </div>
          <div className="min-w-0">
            <CardTitle id={id}>高置信机密告警</CardTitle>
            <CardDescription>默认关闭 · 纯只读观测 · 绝不改写对话正文/工具参数</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-[13px]">
        {!config || !stats ? (
          query.isError ? (
            <div role="alert">读取机密告警配置失败 <Button size="sm" variant="outline" onClick={() => query.refetch()}>重试</Button></div>
          ) : <Skeleton className="h-28" />
        ) : (
          <>
            {query.data?.syncPending && <p role="status" className="text-warning">{query.data.warning}</p>}
            <form aria-labelledby={id} onSubmit={(event) => {
              event.preventDefault()
              if (patch && !busy) save.mutate(patch, { onSuccess: () => edit() })
            }}>
              <fieldset disabled={busy} className="min-w-0 space-y-3">
                <div className="grid gap-3 rounded-xl border px-3.5 py-3 sm:grid-cols-2 sm:gap-6">
                  {(['enabled', 'responseHeader'] as const).map((field) => {
                    const title = field === 'enabled' ? '启用机密检测' : '返回告警响应头'
                    return (
                      <div key={field} className="flex min-w-0 items-center justify-between gap-2">
                        <label htmlFor={id + field} className="min-w-0 cursor-pointer font-medium">
                          {title}
                          <span className="text-muted-foreground mt-0.5 block text-xs font-normal wrap-anywhere">
                            {field === 'enabled' ? '检查发往上游的请求' : 'X-FLR-Secret-Alert · 仅含类型'}
                          </span>
                        </label>
                        <Switch id={id + field} name={field} label={title} checked={config[field]}
                          onCheckedChange={(checked) => edit({ [field]: checked })} />
                      </div>
                    )
                  })}
                </div>
                <fieldset className="min-w-0">
                  <legend className="mb-1.5 font-medium">检测规则</legend>
                  <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:gap-x-5">
                    {kinds.map((kind) => (
                      <label key={kind} htmlFor={id + kind} className="flex min-w-0 cursor-pointer items-center gap-2 py-1">
                        <input id={id + kind} name={'rules.' + kind} type="checkbox" className="accent-primary size-4 shrink-0"
                          checked={config.rules[kind]} onChange={(e) => edit({ rules: { [kind]: e.target.checked } })} />
                        {labels[kind]}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div>
                  <label htmlFor={id + 'allowlist'} className="font-medium">白名单（可选）</label>
                  <p id={id + 'hint'} className="text-muted-foreground mt-1 mb-2 text-xs leading-relaxed">
                    每行一条，支持 * 通配符。最多 32 条，每条 128 个字符。配置会保存，请勿填写完整密钥。
                  </p>
                  <Textarea id={id + 'allowlist'} name="allowlist" aria-describedby={id + 'hint'} rows={2}
                    className="min-h-16" placeholder="例如 sk-proj-demo-*" autoComplete="off" spellCheck={false}
                    value={config.allowlist.join('\n')} onChange={(e) => edit({ allowlist: e.target.value.split('\n') })} />
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setConfirm('reset')}>恢复默认</Button>
                  <Button size="sm" variant="outline" type="submit" disabled={!patch}>{save.isPending ? '保存中…' : '保存更改'}</Button>
                </div>
              </fieldset>
            </form>

            <section className="space-y-2 border-t pt-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={id + 'text'} className="font-medium">只读预览</label>
                <Button size="sm" variant="secondary" disabled={busy} onClick={testSample}>{testing ? '检测中…' : '检测'}</Button>
              </div>
              <Textarea id={id + 'text'} name="text" ref={sample} rows={2} className="min-h-16" maxLength={262144}
                disabled={testing} spellCheck={false} autoComplete="off" aria-describedby={id + 'notice'}
                placeholder="请输入虚构的测试文本，提交后自动清空" onChange={() => { setError(''); setPreview(undefined) }} />
              <p id={id + 'notice'} className="text-muted-foreground text-xs leading-relaxed">
                按当前勾选的规则和白名单检测，无需启用或保存，不计入统计。
              </p>
              <div aria-live="polite">
                {error && <p className="text-danger text-xs">{error}</p>}
                {preview && (
                  <>
                    <p className="font-medium">
                      命中 {fmtInt(preview.count)} 处，白名单忽略 {fmtInt(preview.matches.length - preview.count)} 处
                      {preview.truncated && '（已达到扫描上限）'}
                    </p>
                    <ul className="mt-1 max-h-40 overflow-y-auto">
                      {preview.matches.map((m, i) => (
                        <li key={i} className="flex flex-wrap items-center gap-2 py-1 text-xs">
                          <Badge tone={m.ignored ? 'neutral' : 'warning'}>{m.ignored ? '已忽略' : '命中'}</Badge>
                          {labels[m.kind]} <code>{m.preview}</code> {m.length} 个字符
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            </section>

            <section className="space-y-2 border-t pt-3">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h3 className="font-medium">当前实例 · 已命中 {fmtInt(stats.total)} 次</h3>
                <div className="flex items-center">
                  <Button variant="ghost" size="icon-sm" aria-label="刷新告警统计" disabled={busy || query.isFetching} onClick={() => query.refetch()}>
                    <RefreshCw aria-hidden />
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy || !stats.total} onClick={() => setConfirm('clear')}>
                    <Trash2 aria-hidden />清空统计
                  </Button>
                </div>
              </div>
              <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {kinds.map((kind) => <span key={kind}>{labels[kind]} <b className="text-foreground tabular font-medium">{fmtInt(stats.byKind[kind])}</b></span>)}
              </div>
              <p className="text-muted-foreground text-xs leading-relaxed">
                统计与最近告警仅保存在当前实例内存（绝不存储敏感原文），脱敏运行日志由部署环境管理。
                {!stats.recentAlerts.length ? '暂无告警。' : '最多保留最近 50 条摘要。'}
              </p>
              <ul className="max-h-52 divide-y overflow-y-auto text-xs" aria-label="最近脱敏告警">
                {stats.recentAlerts.map((item, i) => (
                  <li key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 wrap-anywhere">
                    <time className="text-muted-foreground">{fmtDateTime(item.timestamp)}</time>
                    <span>{labels[item.kind]}</span>
                    <code>{item.preview}</code>
                    <span>{item.length} 个字符</span>
                    <span className="text-muted-foreground min-w-0">{item.provider}/{item.model} · {item.path}</span>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
      </CardContent>
      <Dialog open={!!confirm} onOpenChange={() => setConfirm(undefined)}
        title={confirm === 'reset' ? '恢复默认设置？' : '清空告警统计？'}
        description={confirm === 'reset' ? '将关闭检测、重置规则并移除白名单。已有告警统计会保留。' : '将清空当前实例的计数和最近告警，无法撤销。'}
        footer={<>
          <Button variant="outline" onClick={() => setConfirm(undefined)}>取消</Button>
          <Button variant="destructive" onClick={() => {
            if (confirm === 'reset') save.mutate(null, { onSuccess: () => edit() })
            else clear.mutate()
            setConfirm(undefined)
          }}>确认</Button>
        </>} />
    </Card>
  )
}
