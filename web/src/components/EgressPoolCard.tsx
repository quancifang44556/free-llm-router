import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { useId, useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Input, Switch } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  EgressNodeInUseError,
  useCreateEgressNode,
  useDeleteEgressNode,
  useEgressStatus,
  useSetProviderEgressDefault,
  useTestEgressNodes,
  useUpdateEgressNode,
  type EgressNodePublic,
  type EgressProbeStatus,
  type EgressProtocol,
  type ProviderEgressDefault,
} from '@/lib/egress'
import { useProviders } from '@/lib/queries'
import { cn } from '@/lib/utils'

const PROTOCOLS: Array<{ value: EgressProtocol; label: string; defaultPort: number }> = [
  { value: 'http', label: 'HTTP', defaultPort: 8080 },
  { value: 'https', label: 'HTTPS', defaultPort: 443 },
  { value: 'socks5', label: 'SOCKS5', defaultPort: 1080 },
  { value: 'socks5h', label: 'SOCKS5H（远程 DNS）', defaultPort: 1080 },
]

function probeLocationText(p?: EgressProbeStatus): string {
  if (!p) return ''
  return [p.country, p.region && p.region !== p.country ? p.region : '', p.city]
    .map((s) => (s ?? '').trim())
    .filter((s, i, arr) => s !== '' && arr.indexOf(s) === i)
    .slice(0, 2)
    .join(' · ')
}

function fmtRelativeTime(ts?: number): string {
  if (!ts || ts <= 0) return ''
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (sec < 10) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  return `${Math.floor(min / 60)} 小时前`
}

/**
 * 通用出口代理节点池卡片：支持 HTTP / HTTPS / SOCKS5(socks5h) 节点管理、
 * 实时出口 IP 测速、供应商级默认出口策略与 `.env` 兼容提示。
 */
export function EgressPoolCard() {
  const statusQ = useEgressStatus(true)
  const providersQ = useProviders()
  const createMut = useCreateEgressNode()
  const updateMut = useUpdateEgressNode()
  const deleteMut = useDeleteEgressNode()
  const testMut = useTestEgressNodes()
  const setDefaultMut = useSetProviderEgressDefault()

  const [editorOpen, setEditorOpen] = useState(false)
  const [editingNode, setEditingNode] = useState<EgressNodePublic | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ node: EgressNodePublic; needForce: boolean; msg?: string } | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [defaultsOpen, setDefaultsOpen] = useState(false)

  const st = statusQ.data
  const supported = st?.supported !== false
  const nodes = st?.nodes ?? []
  const panelNodes = nodes.filter((n) => n.source === 'panel')
  const enabledNodes = nodes.filter((n) => n.enabled)
  const providerList = providersQ.data?.providers ?? []

  const openCreate = () => {
    setEditingNode(null)
    setEditorOpen(true)
  }

  const openEdit = (node: EgressNodePublic) => {
    setEditingNode(node)
    setEditorOpen(true)
  }

  const handleTestOne = (id: string) => {
    setTestingId(id)
    testMut.mutate(
      { id },
      {
        onSuccess: (res) => {
          const r = res.results?.[id]
          if (r?.ok) {
            const loc = probeLocationText(r)
            toast.success(`测速通过：${r.ip}${loc ? ` (${loc})` : ''} · ${r.latencyMs}ms`)
          } else {
            toast.error(`测速失败：${r?.error ?? '节点不可达'}`)
          }
        },
        onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
        onSettled: () => setTestingId(null),
      },
    )
  }

  const handleTestAll = () => {
    setTestingId('__all__')
    testMut.mutate(
      {},
      {
        onSuccess: (res) => {
          const entries = Object.values(res.results ?? {})
          const okCount = entries.filter((x) => x.ok).length
          toast.success(`全部测速完成：${okCount}/${entries.length} 个节点可用`)
        },
        onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
        onSettled: () => setTestingId(null),
      },
    )
  }

  const handleToggleEnabled = (node: EgressNodePublic, enabled: boolean) => {
    updateMut.mutate(
      { id: node.id, input: { enabled } },
      {
        onSuccess: () => toast.success(`已${enabled ? '启用' : '停用'}节点「${node.label}」`),
        onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
      },
    )
  }

  const handleDeleteConfirm = () => {
    if (!deleteTarget) return
    deleteMut.mutate(
      { id: deleteTarget.node.id, forceUnbind: deleteTarget.needForce },
      {
        onSuccess: () => {
          toast.success(`已删除代理节点「${deleteTarget.node.label}」`)
          setDeleteTarget(null)
        },
        onError: (err) => {
          if (err instanceof EgressNodeInUseError) {
            setDeleteTarget({ node: deleteTarget.node, needForce: true, msg: err.message })
            return
          }
          toast.error(err instanceof Error ? err.message : String(err))
        },
      },
    )
  }

  const handleProviderRuleChange = (
    providerId: string,
    mode: 'inherit' | 'direct' | 'hash' | 'node',
    nodeId?: string,
    fallbackDirect?: boolean,
  ) => {
    if (mode === 'inherit') {
      setDefaultMut.mutate(
        { provider: providerId, reset: true },
        {
          onSuccess: () => toast.success('已恢复该供应商为默认直连 / 环境变量规则'),
          onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
        },
      )
      return
    }
    const targetNodeId = mode === 'node' ? (nodeId || enabledNodes[0]?.id || nodes[0]?.id) : undefined
    if (mode === 'node' && !targetNodeId) {
      toast.error('请先添加一个代理节点')
      return
    }
    setDefaultMut.mutate(
      {
        provider: providerId,
        mode,
        ...(targetNodeId ? { nodeId: targetNodeId } : {}),
        ...(fallbackDirect ? { fallbackDirect: true } : {}),
      },
      {
        onSuccess: () => toast.success('供应商默认出口策略已保存并即时生效'),
        onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
      },
    )
  }

  const configuredRuleCount = Object.keys(st?.providerDefaults ?? {}).length

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="flex items-center gap-2 text-[15px]">
              <Globe className="text-primary size-4 shrink-0" strokeWidth={1.75} />
              出口代理池（按账号选出口 IP）
            </CardTitle>
            {st && (
              <Badge tone={supported ? (nodes.length > 0 ? 'info' : 'neutral') : 'warning'}>
                {supported ? (nodes.length > 0 ? `${nodes.length} 个节点` : '未配置节点') : '仅 Node 版支持'}
              </Badge>
            )}
          </div>
          <CardDescription className="text-xs leading-relaxed">
            支持 HTTP / HTTPS / SOCKS5 节点池，代理密码经 AES-GCM 加密存储且修改实时热生效；默认 Fail-Closed，防止代理故障时静默漂移到本机 IP。
          </CardDescription>
        </div>

        {supported && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {nodes.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={testMut.isPending}
                onClick={handleTestAll}
              >
                <RefreshCw className={cn('size-3.5', testingId === '__all__' && 'animate-spin')} strokeWidth={1.75} />
                {testingId === '__all__' ? '测速中…' : '全部测速'}
              </Button>
            )}
            <Button size="sm" onClick={openCreate}>
              <Plus className="size-3.5" strokeWidth={1.75} />
              添加代理节点
            </Button>
          </div>
        )}
      </CardHeader>

      <div className="space-y-4 px-5 pb-5">
        {statusQ.isLoading && <Skeleton className="h-24 w-full" />}

        {st && !st.supported && (
          <div className="flex min-w-0 items-start gap-2.5 rounded-xl border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-[#8C4A00] dark:text-[#FFD60A]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 break-words">{st.readonlyReason}</span>
          </div>
        )}

        {st && st.supported && (st.envCompat.cnProxy || st.envCompat.globalPoolCount > 0 || st.envCompat.globalPinnedCount > 0) && (
          <div className="text-muted-foreground rounded-xl border border-black/[0.06] bg-black/[0.02] px-3.5 py-2.5 text-xs leading-relaxed dark:border-white/[0.07] dark:bg-white/[0.03]">
            检测到环境变量代理兼容规则：
            {st.envCompat.cnProxy ? ` 国内分流 ${st.envCompat.cnProxy}` : ''}
            {st.envCompat.globalPoolCount > 0 ? ` · 国际出口池 ${st.envCompat.globalPoolCount} 个` : ''}
            {st.envCompat.globalPinnedCount > 0 ? ` · 显式绑定 ${st.envCompat.globalPinnedCount} 号` : ''}
            。面板内单账号绑定与供应商默认策略优先级高于环境变量规则。
          </div>
        )}

        {st && st.supported && nodes.length === 0 && (
          <div className="text-muted-foreground rounded-xl border border-dashed border-black/[0.1] px-4 py-6 text-center text-xs leading-relaxed dark:border-white/[0.12]">
            尚未添加代理节点。添加后可在「供应商与账号」页为单个或批量账号分配独立出口 IP（支持住宅代理、VPS 转发或本地 Clash/Mihomo）。
          </div>
        )}

        {st && st.supported && nodes.length > 0 && (
          <div className="divide-y divide-black/[0.05] rounded-xl border border-black/[0.06] dark:divide-white/[0.06] dark:border-white/[0.07]">
            {nodes.map((node) => {
              const probe = node.lastProbe
              const loc = probeLocationText(probe)
              const isTesting = testingId === node.id || testingId === '__all__'
              return (
                <div
                  key={node.id}
                  className={cn(
                    'flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between',
                    !node.enabled && 'opacity-65',
                  )}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13.5px] font-semibold">{node.label}</span>
                      <Badge tone="neutral" className="font-mono text-[10.5px] uppercase">
                        {node.protocol}
                      </Badge>
                      {node.source === 'env' && <Badge tone="info">ENV 只读</Badge>}
                      {node.hasAuth && (
                        <span
                          className="text-muted-foreground inline-flex items-center gap-0.5 text-[11px]"
                          title="包含认证凭据（已加密存储）"
                        >
                          <Lock className="size-3" strokeWidth={1.75} />
                        </span>
                      )}
                      {node.boundCount > 0 && (
                        <Badge tone="info" className="font-sans tabular-nums">
                          已绑 {node.boundCount} 号
                        </Badge>
                      )}
                      {!node.enabled && <Badge tone="warning">已停用</Badge>}
                    </div>

                    <div className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11.5px]">
                      <span className="truncate break-all">{node.maskedUrl}</span>
                      {node.note && <span className="font-sans text-[11.5px]">· {node.note}</span>}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px]">
                      {probe ? (
                        probe.ok ? (
                          <>
                            <span className="inline-flex items-center gap-1 text-[#1B873F] dark:text-[#30D158]">
                              <CheckCircle2 className="size-3.5 shrink-0" strokeWidth={2} />
                              <span className="font-mono font-medium">{probe.ip}</span>
                            </span>
                            {loc && <span className="text-muted-foreground">{loc}</span>}
                            <span className="text-muted-foreground font-sans tabular-nums">{probe.latencyMs} ms</span>
                            <span className="text-muted-foreground/75">· {fmtRelativeTime(probe.testedAt)}</span>
                          </>
                        ) : (
                          <span className="text-danger inline-flex items-center gap-1 break-all">
                            <AlertTriangle className="size-3.5 shrink-0" strokeWidth={2} />
                            测速失败：{probe.error || '不可达'}
                          </span>
                        )
                      ) : (
                        <span className="text-muted-foreground/80 inline-flex items-center gap-1">
                          <Activity className="size-3 shrink-0" strokeWidth={1.75} />
                          尚未测速（点击右侧「测速」查看真实出口 IP）
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:justify-end">
                    {node.source === 'panel' && (
                      <Switch
                        label={`启用节点 ${node.label}`}
                        checked={node.enabled}
                        disabled={updateMut.isPending}
                        onCheckedChange={(v) => handleToggleEnabled(node, v)}
                      />
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      disabled={isTesting}
                      onClick={() => handleTestOne(node.id)}
                    >
                      {isTesting ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" strokeWidth={1.75} />}
                      测速
                    </Button>
                    {node.source === 'panel' && (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          aria-label={`编辑节点 ${node.label}`}
                          onClick={() => openEdit(node)}
                        >
                          <Pencil className="size-3.5" strokeWidth={1.75} />
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-danger hover:text-danger h-7 px-2 text-xs"
                          aria-label={`删除节点 ${node.label}`}
                          onClick={() =>
                            setDeleteTarget({
                              node,
                              needForce: node.boundCount > 0,
                              msg:
                                node.boundCount > 0
                                  ? `节点「${node.label}」当前绑定了 ${node.boundCount} 个账号，确认删除并将这些账号恢复为默认出口吗？`
                                  : undefined,
                            })
                          }
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.75} />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {st && st.supported && providerList.length > 0 && (
          <div className="rounded-xl border border-black/[0.06] dark:border-white/[0.07]">
            <button
              type="button"
              onClick={() => setDefaultsOpen((v) => !v)}
              aria-expanded={defaultsOpen}
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left text-[13px] font-medium"
            >
              <span className="flex flex-wrap items-center gap-2">
                <span>按供应商默认出口策略</span>
                {configuredRuleCount > 0 && <Badge tone="info">已配 {configuredRuleCount} 家</Badge>}
              </span>
              {defaultsOpen ? <ChevronUp className="text-muted-foreground size-4" /> : <ChevronDown className="text-muted-foreground size-4" />}
            </button>

            {defaultsOpen && (
              <div className="divide-y divide-black/[0.05] border-t border-black/[0.05] px-4 dark:divide-white/[0.06] dark:border-white/[0.06]">
                {providerList.map((prov) => {
                  const rule: ProviderEgressDefault | undefined = st.providerDefaults[prov.id]
                  const mode = rule?.mode ?? 'inherit'
                  return (
                    <div key={prov.id} className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-medium">{prov.name}</div>
                        <div className="text-muted-foreground font-mono text-[11px]">{prov.id}</div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          aria-label={`${prov.name} 默认出口模式`}
                          value={mode}
                          disabled={setDefaultMut.isPending}
                          onChange={(e) => {
                            const nextMode = e.target.value as 'inherit' | 'direct' | 'hash' | 'node'
                            handleProviderRuleChange(prov.id, nextMode, rule?.nodeId, rule?.fallbackDirect)
                          }}
                          className="border-input bg-background h-8 rounded-lg border px-2 text-xs outline-none"
                        >
                          <option value="inherit">沿用默认 / .env</option>
                          <option value="direct">强制本机直连</option>
                          <option value="hash" disabled={panelNodes.length === 0}>
                            面板代理池按号固定分流
                          </option>
                          <option value="node" disabled={nodes.length === 0}>
                            指定单个节点
                          </option>
                        </select>

                        {mode === 'node' && (
                          <select
                            aria-label={`${prov.name} 指定代理节点`}
                            value={rule?.nodeId ?? ''}
                            disabled={setDefaultMut.isPending}
                            onChange={(e) =>
                              handleProviderRuleChange(prov.id, 'node', e.target.value, rule?.fallbackDirect)
                            }
                            className="border-input bg-background h-8 max-w-44 rounded-lg border px-2 text-xs outline-none"
                          >
                            {nodes.map((n) => (
                              <option key={n.id} value={n.id}>
                                {n.label}
                                {n.lastProbe?.ip ? ` (${n.lastProbe.ip})` : ''}
                                {!n.enabled ? ' [已停用]' : ''}
                              </option>
                            ))}
                          </select>
                        )}

                        {(mode === 'node' || mode === 'hash') && (
                          <label className="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-[11.5px]">
                            <input
                              type="checkbox"
                              checked={Boolean(rule?.fallbackDirect)}
                              disabled={setDefaultMut.isPending}
                              onChange={(e) =>
                                handleProviderRuleChange(prov.id, mode, rule?.nodeId, e.target.checked)
                              }
                              className="accent-primary size-3.5 cursor-pointer rounded"
                            />
                            故障回退直连
                          </label>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      <EgressNodeEditorDialog
        open={editorOpen}
        node={editingNode}
        saving={createMut.isPending || updateMut.isPending}
        testing={testMut.isPending}
        onOpenChange={setEditorOpen}
        onTestUrl={async (url) => {
          const res = await testMut.mutateAsync({ url })
          return res.results?.preview
        }}
        onSave={(input) => {
          if (editingNode) {
            updateMut.mutate(
              { id: editingNode.id, input },
              {
                onSuccess: () => {
                  toast.success(`已保存节点「${input.label || editingNode.label}」`)
                  setEditorOpen(false)
                },
                onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
              },
            )
          } else {
            createMut.mutate(input, {
              onSuccess: (res) => {
                toast.success(`已添加节点「${res.node?.label ?? input.label ?? ''}」`)
                setEditorOpen(false)
              },
              onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
            })
          }
        }}
      />

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
        title="确认删除代理节点？"
        description={
          deleteTarget?.msg ||
          `删除「${deleteTarget?.node.label ?? ''}」后不可恢复。若无账号绑定，不会影响任何现有服务。`
        }
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setDeleteTarget(null)}>
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteMut.isPending}
              onClick={handleDeleteConfirm}
            >
              {deleteTarget?.needForce ? '强制删除并解绑' : '确认删除'}
            </Button>
          </>
        }
      />
    </Card>
  )
}

function EgressNodeEditorDialog({
  open,
  node,
  saving,
  testing,
  onOpenChange,
  onTestUrl,
  onSave,
}: {
  open: boolean
  node: EgressNodePublic | null
  saving: boolean
  testing: boolean
  onOpenChange: (open: boolean) => void
  onTestUrl: (url: string) => Promise<EgressProbeStatus | undefined>
  onSave: (input: {
    label: string
    protocol: EgressProtocol
    host: string
    port: number
    username: string
    password: string
    keepPassword: boolean
    note: string
    enabled: boolean
  }) => void
}) {
  const baseId = useId()
  const [label, setLabel] = useState('')
  const [quickUrl, setQuickUrl] = useState('')
  const [protocol, setProtocol] = useState<EgressProtocol>('http')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('8080')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPwd, setShowPwd] = useState(false)
  const [note, setNote] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [probePreview, setProbePreview] = useState<EgressProbeStatus | null>(null)
  const [formError, setFormError] = useState('')

  // 每次打开或切换编辑目标时重置表单状态
  const [lastKey, setLastKey] = useState('')
  const curKey = `${open ? '1' : '0'}:${node?.id ?? 'new'}`
  if (curKey !== lastKey) {
    setLastKey(curKey)
    setFormError('')
    setProbePreview(null)
    setShowPwd(false)
    setQuickUrl('')
    if (node) {
      setLabel(node.label)
      setProtocol(node.protocol === 'direct' ? 'http' : node.protocol)
      setHost(node.host)
      setPort(String(node.port))
      const userMatch = /^[a-z0-9]+:\/\/([^:@/]+):/i.exec(node.maskedUrl)
      setUsername(userMatch?.[1] && userMatch[1] !== 'user' ? userMatch[1] : '')
      setPassword('')
      setNote(node.note)
      setEnabled(node.enabled)
    } else {
      setLabel('')
      setProtocol('http')
      setHost('')
      setPort('7890')
      setUsername('')
      setPassword('')
      setNote('')
      setEnabled(true)
    }
  }

  const applyQuickUrl = (raw: string) => {
    setQuickUrl(raw)
    setFormError('')
    const trimmed = raw.trim()
    if (!trimmed) return
    try {
      const u = new URL(trimmed)
      const proto = u.protocol.replace(/:$/, '').toLowerCase()
      if (proto === 'http' || proto === 'https' || proto === 'socks5' || proto === 'socks5h') {
        setProtocol(proto)
        setHost(u.hostname.replace(/^\[|\]$/g, ''))
        setPort(u.port || String(PROTOCOLS.find((p) => p.value === proto)?.defaultPort ?? 8080))
        if (u.username) setUsername(decodeURIComponent(u.username))
        if (u.password) setPassword(decodeURIComponent(u.password))
        if (!label.trim() && u.hostname) setLabel(`${u.hostname}:${u.port || ''}`.replace(/:$/, ''))
      }
    } catch {
      // 用户仍在输入过程中，不打断输入
    }
  }

  const buildCandidateUrl = (): string | null => {
    const cleanHost = host.trim().replace(/^\[|\]$/g, '')
    const portNum = Number(port.trim())
    if (!cleanHost) {
      setFormError('请填写代理主机地址（IP 或域名）')
      return null
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setFormError('代理端口须为 1–65535 之间的整数')
      return null
    }
    const hostFmt = cleanHost.includes(':') ? `[${cleanHost}]` : cleanHost
    const u = username.trim()
    const auth = u || password ? `${encodeURIComponent(u)}:${encodeURIComponent(password)}@` : ''
    return `${protocol}://${auth}${hostFmt}:${portNum}`
  }

  const handleTestPreview = async () => {
    setFormError('')
    setProbePreview(null)
    if (node && node.hasAuth && !password) {
      setFormError('编辑已有带密码节点时，请直接点击列表行右侧「测速」，或重新填写密码后再预览测速')
      return
    }
    const candidate = buildCandidateUrl()
    if (!candidate) return
    try {
      const res = await onTestUrl(candidate)
      if (res) setProbePreview(res)
    } catch (err) {
      setProbePreview({
        ok: false,
        testedAt: Date.now(),
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault()
    setFormError('')
    const cleanHost = host.trim()
    const portNum = Number(port.trim())
    if (!cleanHost) {
      setFormError('请填写代理主机地址')
      return
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setFormError('代理端口须为 1–65535 之间的整数')
      return
    }
    onSave({
      label: label.trim() || `${cleanHost}:${portNum}`,
      protocol,
      host: cleanHost,
      port: portNum,
      username: username.trim(),
      password,
      keepPassword: Boolean(node && password === ''),
      note: note.trim(),
      enabled,
    })
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={node ? `编辑代理节点 · ${node.label}` : '添加出口代理节点'}
      description="支持粘贴完整代理 URL 自动拆解，或分项填写。认证密码保存后会经 AES-GCM 加密，不会明文回显。"
    >
      <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
        <div className="space-y-1">
          <label htmlFor={`${baseId}-quick`} className="block text-xs font-medium">
            快速粘贴代理 URL（可选）
          </label>
          <Input
            id={`${baseId}-quick`}
            name="quick_proxy_url"
            value={quickUrl}
            onChange={(e) => applyQuickUrl(e.target.value)}
            placeholder="例如：socks5://user:pass@1.2.3.4:1080 或 http://127.0.0.1:7890"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            className="font-mono text-xs"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={`${baseId}-label`} className="block text-xs font-medium">
              节点名称 <span aria-hidden="true" className="text-danger">*</span>
            </label>
            <Input
              id={`${baseId}-label`}
              name="node_label"
              required
              value={label}
              onChange={(e) => {
                setLabel(e.target.value)
                setFormError('')
              }}
              placeholder="如：香港住宅-1 / 日本东京"
              autoComplete="off"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor={`${baseId}-proto`} className="block text-xs font-medium">
              协议类型
            </label>
            <select
              id={`${baseId}-proto`}
              name="proxy_protocol"
              value={protocol}
              onChange={(e) => {
                const p = e.target.value as EgressProtocol
                setProtocol(p)
                if (!node && (!port || port === '8080' || port === '443' || port === '1080' || port === '7890')) {
                  setPort(String(PROTOCOLS.find((x) => x.value === p)?.defaultPort ?? 8080))
                }
              }}
              className="border-input bg-background h-9 w-full rounded-lg border px-2.5 text-[13px] outline-none"
            >
              {PROTOCOLS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1 sm:col-span-2">
            <label htmlFor={`${baseId}-host`} className="block text-xs font-medium">
              主机 / IP <span aria-hidden="true" className="text-danger">*</span>
            </label>
            <Input
              id={`${baseId}-host`}
              name="proxy_host"
              required
              value={host}
              onChange={(e) => {
                setHost(e.target.value)
                setFormError('')
              }}
              placeholder="127.0.0.1 或 proxy.example.com"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${baseId}-port`} className="block text-xs font-medium">
              端口 <span aria-hidden="true" className="text-danger">*</span>
            </label>
            <Input
              id={`${baseId}-port`}
              name="proxy_port"
              inputMode="numeric"
              required
              value={port}
              onChange={(e) => {
                setPort(e.target.value.replace(/[^0-9]/g, ''))
                setFormError('')
              }}
              placeholder="7890"
              autoComplete="off"
              className="font-mono text-xs tabular-nums"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={`${baseId}-user`} className="block text-xs font-medium">
              认证用户名（可选）
            </label>
            <Input
              id={`${baseId}-user`}
              name="proxy_username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="无认证可留空"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={`${baseId}-pwd`} className="block text-xs font-medium">
              认证密码（可选）
            </label>
            <div className="relative">
              <Input
                id={`${baseId}-pwd`}
                name="proxy_password"
                type={showPwd ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={node?.hasAuth ? '留空则保留原密码' : '无认证可留空'}
                autoComplete="new-password"
                className="pr-9 font-mono text-xs"
              />
              <button
                type="button"
                aria-pressed={showPwd}
                aria-label={showPwd ? '隐藏密码' : '显示密码'}
                onClick={() => setShowPwd((v) => !v)}
                className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-1"
              >
                {showPwd ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
              </button>
            </div>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor={`${baseId}-note`} className="block text-xs font-medium">
            备注（可选）
          </label>
          <Input
            id={`${baseId}-note`}
            name="proxy_note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：仅绑国际服大号 / 东京家庭宽带"
            autoComplete="off"
          />
        </div>

        {formError && (
          <div role="alert" className="border-danger/30 bg-danger/[0.06] text-danger rounded-lg border px-3 py-2 text-xs">
            {formError}
          </div>
        )}

        {probePreview && (
          <div
            role="status"
            className={cn(
              'rounded-lg border px-3 py-2 text-xs',
              probePreview.ok
                ? 'border-[#30D158]/30 bg-[#30D158]/[0.07] text-[#1B873F] dark:text-[#30D158]'
                : 'border-danger/30 bg-danger/[0.06] text-danger',
            )}
          >
            {probePreview.ok
              ? `连通正常 · 出口 IP：${probePreview.ip}${probeLocationText(probePreview) ? ` (${probeLocationText(probePreview)})` : ''} · ${probePreview.latencyMs}ms`
              : `连通性测试失败：${probePreview.error || '连接超时或被拒绝'}`}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <Button type="button" variant="outline" size="sm" disabled={testing || saving} onClick={handleTestPreview}>
            {testing ? <Loader2 className="size-3.5 animate-spin" /> : <Activity className="size-3.5" strokeWidth={1.75} />}
            测试连通性
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={saving}>
              {saving ? '保存中…' : node ? '保存修改' : '添加节点'}
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  )
}
