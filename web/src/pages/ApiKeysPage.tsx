import { AlertCircle, Check, Copy, Eraser, KeyRound, MoreHorizontal, Pencil, Plus, Power, RefreshCw, RotateCcw, ShieldCheck, Terminal, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { useCopyFeedback } from '@/lib/useCopyFeedback'
import { PageHeader } from '@/components/layout/PageHeader'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Input, Label } from '@/components/ui/input'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu'
import { Empty, Progress } from '@/components/ui/misc'
import { Table, TableSkeleton, TD, TH, THead, TR } from '@/components/ui/table'
import { useApiKeys, useCreateApiKey, useRemoveApiKey, useResetApiKey, useResetApiKeyUsage, useToggleApiKey, useUpdateApiKey } from '@/lib/queries'
import type { ApiKey } from '@/lib/types'
import { cn, fmtCompact, fmtDateTime, fmtInt, fmtRelative, pct } from '@/lib/utils'

export function ApiKeysPage() {
  const keys = useApiKeys()
  const toggle = useToggleApiKey()
  const remove = useRemoveApiKey()
  const resetUsage = useResetApiKeyUsage()
  const resetKey = useResetApiKey()
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<ApiKey | null>(null)
  const [confirm, setConfirm] = useState<ApiKey | null>(null)
  const [rotate, setRotate] = useState<ApiKey | null>(null)
  const [secret, setSecret] = useState('')
  const [copiedId, markCopied] = useCopyFeedback('')

  const copyWithFeedback = async (id: string, text: string, okMsg: string) => {
    try {
      await navigator.clipboard.writeText(text)
      markCopied(id)
      toast.success(okMsg)
    } catch {
      toast.error('复制失败，请手动选择复制')
    }
  }

  const chatEndpoint = `${location.origin}/v1/chat/completions`
  const messagesEndpoint = `${location.origin}/v1/messages`

  return (
    <>
      <PageHeader
        title="API Key"
        description="给不同客户端签发子密钥。子密钥只能调用 /v1/*，不能登录控制台。"
        actions={
          <Button onClick={() => setCreating(true)}>
            <Plus strokeWidth={1.75} /> 新建密钥
          </Button>
        }
      />

      <Card className="min-w-0 overflow-hidden">
        {/* 一体化网关接入地址顶栏：长英文路径自适应折行防撑破卡片 */}
        <div className="flex min-w-0 flex-col gap-2 border-b bg-black/[0.015] px-4 py-3 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:justify-between dark:bg-white/[0.02]">
          <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <Terminal className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="font-medium text-foreground">子密钥接入端点</span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => copyWithFeedback('ep-chat', chatEndpoint, '已复制 OpenAI Chat 接入地址')}
              className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md bg-zinc-100 px-2 py-0.5 text-left font-mono text-[11px] text-foreground/90 transition-colors hover:bg-zinc-200/75 active:scale-[0.98] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
              title="点击复制 OpenAI 兼容端点"
            >
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">{chatEndpoint}</span>
              {copiedId === 'ep-chat' ? (
                <Check className="size-3.5 shrink-0 text-[#30D158]" strokeWidth={1.75} />
              ) : (
                <Copy className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.75} />
              )}
            </button>
            <button
              type="button"
              onClick={() => copyWithFeedback('ep-msg', messagesEndpoint, '已复制 Anthropic Messages 接入地址')}
              className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md bg-zinc-100 px-2 py-0.5 text-left font-mono text-[11px] text-foreground/90 transition-colors hover:bg-zinc-200/75 active:scale-[0.98] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
              title="点击复制 Anthropic 兼容端点"
            >
              <span className="min-w-0 break-words [overflow-wrap:anywhere]">{messagesEndpoint}</span>
              {copiedId === 'ep-msg' ? (
                <Check className="size-3.5 shrink-0 text-[#30D158]" strokeWidth={1.75} />
              ) : (
                <Copy className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.75} />
              )}
            </button>
          </div>
        </div>

        {keys.isLoading ? (
          <TableSkeleton
            headerClassName="border-t-0"
            rows={4}
            columns={[
              { header: '名称', lines: 2, skeletonWidth: 'w-28', secondaryWidth: 'w-32' },
              { header: '状态', skeletonWidth: 'w-14', barClassName: 'h-5 rounded-full' },
              { header: '限制', className: 'hidden md:table-cell', lines: 2, skeletonWidth: 'w-28', secondaryWidth: 'w-20' },
              { header: '窗口用量', lines: 2, skeletonWidth: 'w-24', secondaryWidth: 'w-36' },
              { header: '最近使用', className: 'hidden sm:table-cell', skeletonWidth: 'w-16' },
              { header: '创建于', className: 'hidden lg:table-cell', skeletonWidth: 'w-24' },
              { header: '', className: 'w-10', skeletonWidth: 'w-6' },
            ]}
          />
        ) : keys.isError ? (
          <Empty
            icon={<AlertCircle className="text-danger" strokeWidth={1.75} />}
            title="子密钥列表加载失败"
            action={
              <Button variant="outline" size="sm" onClick={() => keys.refetch()} disabled={keys.isFetching}>
                <RefreshCw className={cn(keys.isFetching && 'animate-spin')} strokeWidth={1.75} />
                重试加载
              </Button>
            }
          >
            {keys.error instanceof Error ? keys.error.message : '无法获取子密钥列表，请检查网关状态后重试。'}
          </Empty>
        ) : !keys.data?.length ? (
          <Empty
            icon={<KeyRound strokeWidth={1.75} />}
            title="还没有子密钥"
            action={
              <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
                <Plus strokeWidth={1.75} />
                新建子密钥
              </Button>
            }
          >
            客户端也可以直接用主密钥，但单独签发子密钥能限额、限模型，泄露时单独吊销。
          </Empty>
        ) : (
          <Table>
            <THead className="border-t-0">
              <tr>
                <TH>名称</TH>
                <TH>状态</TH>
                <TH className="hidden md:table-cell">限制</TH>
                <TH>窗口用量</TH>
                <TH className="hidden sm:table-cell">最近使用</TH>
                <TH className="hidden lg:table-cell">创建于</TH>
                <TH className="w-10" />
              </tr>
            </THead>
            <tbody>
              {keys.data.map((k) => {
                const expired = k.limits.expiresAt > 0 && k.limits.expiresAt < Date.now()
                const limits = [
                  k.limits.models.length ? `${k.limits.models.length} 个模型` : null,
                  k.limits.allowedIps.length ? `${k.limits.allowedIps.length} 条 IP 规则` : null,
                  k.limits.expiresAt ? `${fmtDateTime(k.limits.expiresAt)} 过期` : null,
                ].filter(Boolean)
                limits.push(`每 ${k.limits.windowHours} 小时重置`)
                return (
                  <TR key={k.id}>
                    <TD>
                      <div className="max-w-[160px] truncate font-medium sm:max-w-xs" title={k.name}>
                        {k.name}
                      </div>
                      <button
                        type="button"
                        onClick={() => copyWithFeedback(`key-${k.id}`, k.prefix, '已复制密钥前缀（完整明文仅创建或重置时展示一次）')}
                        title="子密钥仅存 SHA-256 哈希；点击复制密钥前缀便于核对客户端配置"
                        className="mt-1 inline-flex max-w-48 min-w-0 cursor-pointer items-center gap-1.5 rounded-md bg-zinc-100 px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-zinc-200/75 hover:text-foreground active:scale-[0.98] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]"
                      >
                        <span className="min-w-0 truncate" title={k.prefix}>{k.prefix}••••</span>
                        {copiedId === `key-${k.id}` ? (
                          <Check className="size-3.5 shrink-0 text-[#30D158]" strokeWidth={1.75} />
                        ) : (
                          <Copy className="size-3.5 shrink-0 opacity-75" strokeWidth={1.75} />
                        )}
                      </button>
                    </TD>
                    <TD>
                      {expired ? (
                        <Badge tone="warning" dot>
                          已过期
                        </Badge>
                      ) : k.enabled ? (
                        <Badge tone="success" dot>
                          启用
                        </Badge>
                      ) : (
                        <Badge dot>已停用</Badge>
                      )}
                    </TD>
                    <TD className="text-muted-foreground hidden md:table-cell">
                      <div className="flex items-center gap-1.5">
                        <ShieldCheck className="size-3.5 shrink-0" strokeWidth={1.75} />
                        {limits.length > 1 ? limits.slice(0, -1).join(' · ') : '不限模型与来源'}
                      </div>
                      <div className="mt-0.5 pl-5 text-[11.5px]">{limits[limits.length - 1]}</div>
                    </TD>
                    <TD className="min-w-44 py-3">
                      <Quota used={k.usage.requests} max={k.limits.maxRequests} unit="次" />
                      <Quota used={k.usage.inputTokens + k.usage.outputTokens} max={k.limits.maxTokens} unit="token" compact />
                    </TD>
                    <TD className="text-muted-foreground hidden font-sans whitespace-nowrap tabular-nums sm:table-cell">{fmtRelative(k.lastUsedAt)}</TD>
                    <TD className="text-muted-foreground hidden font-sans whitespace-nowrap tabular-nums lg:table-cell">{fmtDateTime(k.createdAt)}</TD>
                    <TD>
                      <Menu>
                        <MenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" aria-label={`更多操作：${k.name}`} title="更多操作">
                            <MoreHorizontal strokeWidth={1.75} />
                          </Button>
                        </MenuTrigger>
                        <MenuContent>
                          <MenuItem onSelect={() => setEditing(k)}>
                            <Pencil strokeWidth={1.75} /> 编辑名称与限额
                          </MenuItem>
                          <MenuItem onSelect={() => resetUsage.mutate(k)}>
                            <Eraser strokeWidth={1.75} /> 清零窗口用量
                          </MenuItem>
                          <MenuItem onSelect={() => toggle.mutate(k)}>
                            <Power strokeWidth={1.75} /> {k.enabled ? '停用' : '启用'}
                          </MenuItem>
                          <MenuSeparator />
                          <MenuItem onSelect={() => setRotate(k)}>
                            <RotateCcw strokeWidth={1.75} /> 重新生成密钥
                          </MenuItem>
                          <MenuItem danger onSelect={() => setConfirm(k)}>
                            <Trash2 strokeWidth={1.75} /> 吊销并删除
                          </MenuItem>
                        </MenuContent>
                      </Menu>
                    </TD>
                  </TR>
                )
              })}
            </tbody>
          </Table>
        )}
      </Card>

      <KeyDialog key={creating ? 'create' : 'create-closed'} open={creating} onOpenChange={setCreating} />
      <KeyDialog
        key={editing ? `edit-${editing.id}` : 'edit-closed'}
        open={!!editing}
        onOpenChange={(o) => !o && setEditing(null)}
        editing={editing ?? undefined}
      />
      <SecretDialog secret={secret} onClose={() => setSecret('')} />
      <Dialog
        open={!!rotate}
        onOpenChange={(o) => !o && setRotate(null)}
        title={`重新生成「${rotate?.name ?? ''}」？`}
        description="旧密钥立即失效，限额设置保留、窗口用量清零。新密钥只显示一次。"
        footer={
          <>
            <Button variant="outline" onClick={() => setRotate(null)}>
              取消
            </Button>
            <Button
              disabled={resetKey.isPending}
              onClick={() =>
                rotate &&
                resetKey.mutate(rotate, {
                  onSuccess: (r) => {
                    setRotate(null)
                    setSecret(r.key)
                  },
                })
              }
            >
              重新生成
            </Button>
          </>
        }
      />
      <Dialog
        open={!!confirm}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`吊销「${confirm?.name ?? ''}」？`}
        description="用这把密钥的客户端会立即失败，且不可恢复。只想暂停的话请用「停用」。"
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirm(null)}>
              取消
            </Button>
            <Button variant="destructive" onClick={() => confirm && remove.mutate(confirm, { onSuccess: () => setConfirm(null) })}>
              吊销
            </Button>
          </>
        }
      />
    </>
  )
}

function Quota({ used, max, unit, compact }: { used: number; max: number; unit: string; compact?: boolean }) {
  const fmt = compact ? fmtCompact : fmtInt
  if (!max)
    return (
      <div className="tabular font-sans text-[12.5px] leading-5 tabular-nums">
        {fmt(used)} {unit} <span className="text-muted-foreground">/ 不限</span>
      </div>
    )
  const p = pct(used, max)
  return (
    <div className="mb-1">
      <div className="tabular flex justify-between font-sans text-[12.5px] tabular-nums">
        <span>
          {fmt(used)} / {fmt(max)} {unit}
        </span>
      </div>
      <Progress value={p} tone={p >= 90 ? 'danger' : p >= 70 ? 'warning' : 'primary'} className="mt-1" />
    </div>
  )
}

function SecretDialog({ secret, onClose }: { secret: string; onClose: () => void }) {
  const [copied, setCopied] = useCopyFeedback(false)
  return (
    <Dialog
      open={!!secret}
      onOpenChange={(o) => !o && onClose()}
      title="密钥已生成"
      description="明文只显示这一次，关闭后无法再查看，请立即复制保存。"
      footer={<Button onClick={onClose}>我已保存</Button>}
    >
      <div className="bg-muted flex min-w-0 flex-wrap items-center gap-2 rounded-lg border px-3 py-2.5">
        <code className="min-w-0 flex-1 truncate font-mono text-[12.5px] select-all" title={secret}>{secret}</code>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(secret)
              setCopied(true)
              toast.success('已复制完整密钥')
            } catch {
              toast.error('复制失败，请手动选择复制')
            }
          }}
        >
          {copied ? <Check className="text-[#30D158]" strokeWidth={1.75} /> : <Copy strokeWidth={1.75} />}
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
    </Dialog>
  )
}

type Form = {
  name: string
  maxRequests: string
  maxTokens: string
  windowHours: string
  models: string
  ips: string
  expires: string
}
const EMPTY: Form = {
  name: '',
  maxRequests: '',
  maxTokens: '',
  windowHours: '24',
  models: '',
  ips: '',
  expires: '',
}

/** 时间戳 ⇄ datetime-local 的值（本地时区）。 */
function toLocalInput(ts: number) {
  if (!ts) return ''
  const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60_000)
  return d.toISOString().slice(0, 16)
}

function formOf(k?: ApiKey): Form {
  if (!k) return EMPTY
  return {
    name: k.name,
    maxRequests: k.limits.maxRequests ? String(k.limits.maxRequests) : '',
    maxTokens: k.limits.maxTokens ? String(k.limits.maxTokens) : '',
    windowHours: String(k.limits.windowHours || 24),
    models: k.limits.models.join(', '),
    ips: k.limits.allowedIps.join(', '),
    expires: toLocalInput(k.limits.expiresAt),
  }
}

/** 新建（无 editing）或编辑子密钥。由父组件通过 `key` 切换实例，避免渲染期 `setState`。 */
function KeyDialog({ open, onOpenChange, editing }: { open: boolean; onOpenChange: (o: boolean) => void; editing?: ApiKey }) {
  const create = useCreateApiKey()
  const update = useUpdateApiKey()
  const [form, setForm] = useState<Form>(() => formOf(editing))
  const [secret, setSecret] = useState('')
  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value })
  const list = (s: string) => s.split(/[\s,，]+/).filter(Boolean)
  const busy = create.isPending || update.isPending

  const close = (o: boolean) => {
    if (!o) {
      setSecret('')
      setForm(formOf(editing))
    }
    onOpenChange(o)
  }

  const submit = () => {
    const limits = {
      maxRequests: Number(form.maxRequests) || 0,
      maxTokens: Number(form.maxTokens) || 0,
      windowHours: Number(form.windowHours) || 24,
      models: list(form.models),
      allowedIps: list(form.ips),
      expiresAt: form.expires ? new Date(form.expires).getTime() : 0,
    }
    const name = form.name.trim() || '未命名'
    if (editing) update.mutate({ id: editing.id, name, limits }, { onSuccess: () => close(false) })
    else create.mutate({ name, limits }, { onSuccess: (r) => setSecret(r.key) })
  }

  if (secret) return <SecretDialog secret={secret} onClose={() => close(false)} />

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={editing ? `编辑「${editing.name}」` : '新建子密钥'}
      description={editing ? '修改后立即生效，不影响已有用量统计。' : '留空即不限制。限额按统计窗口滚动重置。'}
      footer={
        <>
          <Button variant="outline" onClick={() => close(false)}>
            取消
          </Button>
          <Button onClick={submit} disabled={busy}>
            {busy ? '保存中…' : editing ? '保存' : '生成密钥'}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="min-w-0 sm:col-span-2">
          <Label htmlFor="k-name">名称</Label>
          <Input id="k-name" value={form.name} onChange={set('name')} placeholder="例如：cursor-laptop" className="text-base sm:text-[13px]" autoFocus />
        </div>
        <div className="min-w-0">
          <Label htmlFor="k-req" hint="次">
            请求上限
          </Label>
          <Input id="k-req" inputMode="numeric" value={form.maxRequests} onChange={set('maxRequests')} placeholder="不限" className="text-base sm:text-[13px]" />
        </div>
        <div className="min-w-0">
          <Label htmlFor="k-tok" hint="token">
            Token 上限
          </Label>
          <Input id="k-tok" inputMode="numeric" value={form.maxTokens} onChange={set('maxTokens')} placeholder="不限" className="text-base sm:text-[13px]" />
        </div>
        <div className="min-w-0">
          <Label htmlFor="k-win" hint="小时">
            统计窗口
          </Label>
          <Input id="k-win" inputMode="numeric" value={form.windowHours} onChange={set('windowHours')} className="text-base sm:text-[13px]" />
        </div>
        <div className="min-w-0">
          <Label htmlFor="k-exp" hint="留空 = 永不过期">
            过期时间
          </Label>
          <Input id="k-exp" type="datetime-local" value={form.expires} onChange={set('expires')} className="text-base sm:text-[13px]" />
        </div>
        <div className="min-w-0 sm:col-span-2">
          <Label htmlFor="k-ip" hint="逗号分隔，支持 CIDR">
            来源 IP
          </Label>
          <Input id="k-ip" value={form.ips} onChange={set('ips')} placeholder="不限，例如 203.0.113.7, 10.0.0.0/8" className="text-base sm:text-[13px]" />
        </div>
        <div className="min-w-0 sm:col-span-2">
          <Label htmlFor="k-models" hint="逗号或空格分隔">
            允许的模型
          </Label>
          <Input id="k-models" value={form.models} onChange={set('models')} placeholder="不限，例如 aggregate/auto, buddy/deepseek-v4.1-flash" className="text-base sm:text-[13px]" />
        </div>
      </div>
    </Dialog>
  )
}
