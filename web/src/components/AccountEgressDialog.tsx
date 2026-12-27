import { AlertTriangle, CheckCircle2, Globe, ShieldCheck, Wifi } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Switch } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/misc'
import {
  useBatchSetAccountEgress,
  useEgressStatus,
  useSetAccountEgress,
  type EgressProbeStatus,
} from '@/lib/egress'
import type { Account } from '@/lib/types'
import { cn } from '@/lib/utils'

function probeLoc(p?: EgressProbeStatus): string {
  if (!p) return ''
  return [p.country, p.city].filter((s) => s && s.trim()).join(' · ')
}

/**
 * 账号出口 IP 选择弹窗（同时支持单账号编辑与多账号批量绑定）。
 */
export function AccountEgressDialog({
  account,
  batchAccounts,
  onClose,
}: {
  account: Account | null
  batchAccounts?: Account[]
  onClose: () => void
}) {
  const isBatch = Boolean(batchAccounts && batchAccounts.length > 0)
  const open = Boolean(account) || isBatch
  const statusQ = useEgressStatus(open)
  const setOne = useSetAccountEgress()
  const setBatch = useBatchSetAccountEgress()

  const [target, setTarget] = useState<string>('inherit')
  const [fallbackDirect, setFallbackDirect] = useState(false)
  const [seedKey, setSeedKey] = useState('')

  const curSeed = open
    ? isBatch
      ? `batch:${batchAccounts!.map((a) => `${a.realm}:${a.uid}`).join(',')}`
      : `one:${account!.realm}:${account!.uid}:${account!.egress?.target ?? 'inherit'}:${account!.egress?.fallbackDirect ? '1' : '0'}`
    : ''

  if (curSeed && curSeed !== seedKey) {
    setSeedKey(curSeed)
    if (isBatch) {
      setTarget('inherit')
      setFallbackDirect(false)
    } else if (account) {
      setTarget(account.egress?.target || 'inherit')
      setFallbackDirect(Boolean(account.egress?.fallbackDirect))
    }
  }

  const st = statusQ.data
  const nodes = st?.nodes ?? []
  const saving = setOne.isPending || setBatch.isPending

  const handleSave = () => {
    if (isBatch && batchAccounts) {
      setBatch.mutate(
        {
          accounts: batchAccounts.map((a) => ({ uid: a.uid, realm: a.realm })),
          target,
          fallbackDirect: target !== 'inherit' && target !== 'direct' ? fallbackDirect : false,
        },
        {
          onSuccess: (res) => {
            toast.success(`已为 ${res.updated ?? batchAccounts.length} 个账号更新出口配置`)
            onClose()
          },
          onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
        },
      )
      return
    }
    if (!account) return
    setOne.mutate(
      {
        uid: account.uid,
        realm: account.realm,
        target,
        fallbackDirect: target !== 'inherit' && target !== 'direct' ? fallbackDirect : false,
      },
      {
        onSuccess: () => {
          toast.success('该账号的出口 IP 设置已即时生效')
          onClose()
        },
        onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
      },
    )
  }

  const jumpToPool = () => {
    onClose()
    window.location.hash = '/config?group=routing'
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
      title={isBatch ? `批量设置出口 IP（${batchAccounts?.length ?? 0} 个账号）` : '出口 IP 设置（本账号）'}
      description="绑定后该账号的推理、媒体、签到、余额刷新与续期请求均固定走指定出口，修改立即生效无需重启。"
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" onClick={jumpToPool} className="mr-auto text-xs">
            管理代理节点池 →
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving || st?.supported === false}
            onClick={handleSave}
          >
            {saving ? '保存中…' : '保存并生效'}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {!isBatch && account && (
          <div className="bg-muted/60 rounded-lg px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-[13px] font-medium">{account.nickname || '未命名'}</div>
                <div className="text-muted-foreground truncate font-mono text-[11px]">{account.uid}</div>
              </div>
              {account.egress && (
                <Badge tone={account.egress.unavailable ? 'danger' : account.egress.effectiveSource === 'direct' ? 'neutral' : 'info'}>
                  当前生效：{account.egress.effectiveLabel}
                  {account.egress.effectiveIp ? ` (${account.egress.effectiveIp})` : ''}
                </Badge>
              )}
            </div>
          </div>
        )}

        {statusQ.isLoading && <Skeleton className="h-32 w-full" />}

        {st && !st.supported && (
          <div className="flex items-start gap-2 rounded-lg border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.07] px-3 py-2.5 text-xs text-[#8C4A00] dark:text-[#FFD60A]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>{st.readonlyReason}</span>
          </div>
        )}

        {st && st.supported && (
          <fieldset className="space-y-2">
            <legend className="text-muted-foreground mb-1 text-xs font-medium">选择该账号使用的出口</legend>

            <label
              className={cn(
                'flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 transition-colors',
                target === 'inherit'
                  ? 'border-[#0071E3] bg-[#0071E3]/[0.05] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.1]'
                  : 'border-black/[0.07] hover:bg-black/[0.02] dark:border-white/[0.08] dark:hover:bg-white/[0.03]',
              )}
            >
              <input
                type="radio"
                name="egress_target"
                value="inherit"
                checked={target === 'inherit'}
                onChange={() => setTarget('inherit')}
                className="accent-primary mt-0.5 size-4 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium">沿用默认规则</div>
                <div className="text-muted-foreground text-[11.5px]">
                  按供应商默认出口策略、环境变量规则或本机直连执行。
                </div>
              </div>
            </label>

            <label
              className={cn(
                'flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 transition-colors',
                target === 'direct'
                  ? 'border-[#0071E3] bg-[#0071E3]/[0.05] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.1]'
                  : 'border-black/[0.07] hover:bg-black/[0.02] dark:border-white/[0.08] dark:hover:bg-white/[0.03]',
              )}
            >
              <input
                type="radio"
                name="egress_target"
                value="direct"
                checked={target === 'direct'}
                onChange={() => setTarget('direct')}
                className="accent-primary mt-0.5 size-4 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[13px] font-medium">
                  <Wifi className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
                  强制本机直连
                </div>
                <div className="text-muted-foreground text-[11.5px]">
                  跳过供应商默认代理与 .env 代理规则，始终直接从当前服务器出口发起请求。
                </div>
              </div>
            </label>

            {nodes.length > 0 ? (
              <div className="max-h-60 space-y-2 overflow-y-auto pr-0.5">
                {nodes.map((n) => {
                  const selected = target === n.id
                  const loc = probeLoc(n.lastProbe)
                  return (
                    <label
                      key={n.id}
                      className={cn(
                        'flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 transition-colors',
                        selected
                          ? 'border-[#0071E3] bg-[#0071E3]/[0.05] dark:border-[#0A84FF] dark:bg-[#0A84FF]/[0.1]'
                          : 'border-black/[0.07] hover:bg-black/[0.02] dark:border-white/[0.08] dark:hover:bg-white/[0.03]',
                        !n.enabled && 'opacity-70',
                      )}
                    >
                      <input
                        type="radio"
                        name="egress_target"
                        value={n.id}
                        checked={selected}
                        onChange={() => setTarget(n.id)}
                        className="accent-primary mt-0.5 size-4 shrink-0"
                      />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Globe className="text-primary size-3.5 shrink-0" strokeWidth={1.75} />
                          <span className="truncate text-[13px] font-medium">{n.label}</span>
                          <Badge tone="neutral" className="font-mono text-[10px] uppercase">
                            {n.protocol}
                          </Badge>
                          {!n.enabled && <Badge tone="warning">已停用</Badge>}
                          {n.boundCount > 0 && (
                            <span className="text-muted-foreground font-sans text-[11px] tabular-nums">
                              已绑 {n.boundCount} 号
                            </span>
                          )}
                        </div>
                        <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-[11.5px]">
                          <span className="truncate font-mono">{n.maskedUrl}</span>
                          {n.lastProbe?.ok && n.lastProbe.ip && (
                            <span className="inline-flex items-center gap-1 text-[#1B873F] dark:text-[#30D158]">
                              <CheckCircle2 className="size-3 shrink-0" />
                              <span className="font-mono">{n.lastProbe.ip}</span>
                              {loc ? ` · ${loc}` : ''} · {n.lastProbe.latencyMs}ms
                            </span>
                          )}
                        </div>
                      </div>
                    </label>
                  )
                })}
              </div>
            ) : (
              <div className="text-muted-foreground rounded-xl border border-dashed px-3.5 py-4 text-center text-xs">
                代理池中暂无节点，可先点左下角「管理代理节点池」添加 HTTP / SOCKS5 代理。
              </div>
            )}
          </fieldset>
        )}

        {st && st.supported && target !== 'inherit' && target !== 'direct' && (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-black/[0.06] bg-black/[0.02] px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.03]">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                <ShieldCheck className="text-primary size-3.5 shrink-0" strokeWidth={1.75} />
                代理故障或停用时回退本机直连
              </div>
              <div className="text-muted-foreground mt-0.5 text-[11.5px] leading-relaxed">
                默认关闭（Fail-Closed）：代理不可用时直接报错并交给网关换健康账号，绝不静默漂移到本机 IP 引发跨区风控。
              </div>
            </div>
            <Switch
              label="代理故障或停用时回退本机直连"
              checked={fallbackDirect}
              onCheckedChange={setFallbackDirect}
            />
          </div>
        )}
      </div>
    </Dialog>
  )
}
