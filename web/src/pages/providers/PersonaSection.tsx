import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Fingerprint, RefreshCw, Shield } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/misc'
import { api } from '@/lib/api'
import { cn, fmtInt } from '@/lib/utils'

interface PersonaAccountItem {
  uid: string
  hasToken: boolean
  tokenLen: number
  issuedAt: number
  updatedAt: number
  stale: boolean
  expired: boolean
  lastAction: 'renewed' | 'reminted' | 'error' | 'pending'
  lastError: string
  k28Prefix: string
  k28ExpiresAt: number
}

interface PersonaStatusResponse {
  ok: boolean
  status: {
    supported: boolean
    enabled: boolean
    configSource: 'storage' | 'env' | 'default'
    strictAccountIsolation: boolean
    refreshIntervalMs: number
    proxyMode: 'custom' | 'cn_proxy' | 'direct' | 'incompatible_fallback'
    proxyLabel: string
    uidFilterMode: 'auto' | 'whitelist'
    configuredUids: string[]
    fileCoexistence: 'standalone' | 'composite_with_env_file'
    fileCoexistenceNote: string
    running: boolean
    lastRoundAt: number
    nextRoundAt: number
    managedCount: number
    readyCount: number
    accounts: PersonaAccountItem[]
  }
}

const SOURCE_LABELS = {
  storage: '面板持久化',
  env: '环境变量',
  default: '默认关闭',
} as const

const ACTION_LABELS = {
  renewed: '重换会话',
  reminted: '本地重签',
  error: '失败',
  pending: '待首轮',
} as const

function fmtRel(ts: number): string {
  if (!ts || ts <= 0) return '—'
  const diff = Math.round((Date.now() - ts) / 1000)
  if (diff < 0) {
    const abs = Math.abs(diff)
    if (abs < 60) return `${abs} 秒后`
    return `${Math.floor(abs / 60)} 分钟后`
  }
  if (diff < 10) return '刚刚'
  if (diff < 60) return `${diff} 秒前`
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  return `${Math.floor(diff / 3600)} 小时前`
}

function accountStateBadge(acc: PersonaAccountItem): { dot: string; label: string } {
  if (acc.lastAction === 'error' && !acc.hasToken) return { dot: 'bg-[#FF453A]', label: '异常' }
  if (acc.expired) return { dot: 'bg-[#FF453A]', label: 'K28 已到期' }
  if (acc.lastAction === 'error') return { dot: 'bg-[#FF9F0A]', label: '续期失败' }
  if (acc.hasToken && acc.stale) return { dot: 'bg-[#FF9F0A]', label: '已陈旧' }
  if (acc.hasToken) return { dot: 'bg-[#30D158]', label: '已就绪' }
  return { dot: 'bg-zinc-400', label: '待生成' }
}

/**
 * 紧凑型「按账号独立令牌（纯协议 Persona）」状态与控制区块。
 * 仅展示脱敏前缀（K28 前 10 位）、长度与时间元数据，绝不回显任何令牌明文。
 */
export function PersonaSection() {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: ['persona-broker-status'],
    queryFn: () => api<PersonaStatusResponse>('/admin/device-token/persona'),
    staleTime: 10_000,
    refetchInterval: (query) => (query.state.data?.status.enabled ? 30_000 : false),
  })

  const refresh = useMutation({
    mutationFn: () => api<PersonaStatusResponse>('/admin/device-token/persona/refresh', { method: 'POST' }),
    onSuccess: (res) => {
      qc.setQueryData(['persona-broker-status'], res)
      void qc.invalidateQueries({ queryKey: ['device-token-status'] })
      toast.success(`本轮刷新完成：就绪 ${res.status.readyCount}/${res.status.managedCount}`)
    },
    onError: (err) => {
      toast.info(err instanceof Error ? err.message : String(err))
      void qc.invalidateQueries({ queryKey: ['persona-broker-status'] })
      void qc.invalidateQueries({ queryKey: ['device-token-status'] })
    },
  })

  const updateCfg = useMutation({
    mutationFn: (patch: { enabled?: boolean; strictAccountIsolation?: boolean }) =>
      api<PersonaStatusResponse>('/admin/device-token/persona/config', {
        method: 'POST',
        json: patch,
      }),
    onSuccess: (res) => {
      qc.setQueryData(['persona-broker-status'], res)
      toast.success('按账号独立令牌配置已保存并生效')
      void qc.invalidateQueries({ queryKey: ['device-token-status'] })
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  })

  const st = q.data?.status
  if (q.isLoading) {
    return (
      <div
        aria-busy="true"
        aria-label="正在加载按账号独立令牌状态…"
        className="mt-2.5 min-w-0 space-y-2 rounded-lg border border-black/[0.06] bg-white/80 p-3 dark:border-white/[0.08] dark:bg-[#141418]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Skeleton className="h-4 w-40 rounded-md" />
            <Skeleton className="h-5 w-14 rounded-full" />
          </div>
          <div className="flex items-center gap-1.5">
            <Skeleton className="h-7 w-20 rounded-lg" />
            <Skeleton className="h-7 w-14 rounded-lg" />
            <Skeleton className="h-7 w-24 rounded-lg" />
          </div>
        </div>
        <Skeleton className="h-3.5 w-72 max-w-full rounded-md" />
      </div>
    )
  }
  if (!st) {
    if (q.isError) {
      return (
        <div className="mt-2.5 min-w-0 rounded-lg border border-[#FF9F0A]/25 bg-[#FF9F0A]/[0.05] p-3 text-[11.5px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words [overflow-wrap:anywhere] text-[#B25000] dark:text-[#FFD60A]">
              读取按账号独立令牌状态失败：{q.error instanceof Error ? q.error.message : String(q.error)}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              disabled={q.isFetching}
              onClick={() => void q.refetch()}
            >
              重试
            </Button>
          </div>
        </div>
      )
    }
    return null
  }

  return (
    <div className="mt-2.5 min-w-0 rounded-lg border border-black/[0.06] bg-white/80 p-3 dark:border-white/[0.08] dark:bg-[#141418]">
      {/* 标题与快捷开关 */}
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] font-medium">
          <Fingerprint className="text-muted-foreground size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="truncate">服务器自生成（按账号独立 Persona）</span>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-black/[0.06] bg-black/[0.025] px-2 py-0.5 text-[10.5px] font-normal dark:border-white/[0.08] dark:bg-white/[0.05]">
            <span className={cn('size-1.5 rounded-full', st.enabled ? 'bg-[#30D158]' : 'bg-zinc-400')} />
            {st.supported ? (st.enabled ? '已启用' : '未启用') : '仅 Node 网关支持'}
          </span>
          {st.supported && (
            <>
              <span className="text-muted-foreground inline-flex shrink-0 items-center rounded-full border border-black/[0.06] bg-black/[0.02] px-2 py-0.5 text-[10.5px] font-normal dark:border-white/[0.08] dark:bg-white/[0.04]">
                {SOURCE_LABELS[st.configSource]}
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-black/[0.06] bg-black/[0.02] px-2 py-0.5 text-[10.5px] font-normal dark:border-white/[0.08] dark:bg-white/[0.04]">
                <Shield className="text-muted-foreground size-3 shrink-0" strokeWidth={1.75} />
                {st.strictAccountIsolation ? '严格隔离' : '允许回落'}
              </span>
            </>
          )}
        </div>

        {st.supported && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              title="仅对已生成专属令牌的账号强制按号隔离；尚未生成专属令牌的账号继续沿用原有令牌来源，避免裸奔"
              disabled={updateCfg.isPending || !st.enabled}
              onClick={() => updateCfg.mutate({ strictAccountIsolation: !st.strictAccountIsolation })}
            >
              {st.strictAccountIsolation ? '关闭严格隔离' : '开启严格隔离'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              disabled={updateCfg.isPending}
              onClick={() => updateCfg.mutate({ enabled: !st.enabled })}
            >
              {st.enabled ? '停用' : '启用'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-[11px]"
              disabled={!st.enabled || refresh.isPending || st.running}
              onClick={() => refresh.mutate()}
            >
              <RefreshCw
                className={cn('size-3 shrink-0', (refresh.isPending || st.running) && 'animate-spin')}
                strokeWidth={1.75}
              />
              <span>{refresh.isPending || st.running ? '刷新中…' : '立即刷新一轮'}</span>
            </Button>
          </div>
        )}
      </div>

      {/* 状态元信息行 */}
      <div className="text-muted-foreground mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-sans tabular-nums break-words">
        {st.supported ? (
          <>
            <span className="w-full text-[10.5px] leading-relaxed">
              默认关闭，不改变原有手机推送或本机自动刷票方式；开启后由服务器直接为每个国内账号独立生成专属 X-Device-Token。
            </span>
            <span>
              就绪 <strong className="text-foreground font-semibold">{st.readyCount}</strong> / 纳管{' '}
              <strong className="text-foreground font-semibold">{st.managedCount}</strong>
            </span>
            <span>周期 {Math.round(st.refreshIntervalMs / 1000)}s</span>
            <span className="min-w-0 break-all [overflow-wrap:anywhere]">出口：{st.proxyLabel || '直连'}</span>
            {st.lastRoundAt > 0 && <span>上次 {fmtRel(st.lastRoundAt)}</span>}
            {st.enabled && st.nextRoundAt > 0 && <span>下次 {fmtRel(st.nextRoundAt)}</span>}
            <span className="min-w-0 break-words">{st.uidFilterMode === 'whitelist' ? '白名单模式' : '自动纳管国内活跃号'}</span>
          </>
        ) : (
          <span>Cloudflare Workers 不支持内置纯协议 Persona 供给；Node 网关（Linux / 安卓 chroot / Windows）可开启按账号独立申领 K28 并每 180 秒本地重签。</span>
        )}
      </div>

      {st.supported && st.proxyMode === 'incompatible_fallback' && (
        <div className="mt-2 rounded-md border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.06] px-2.5 py-1.5 text-[10.5px] leading-relaxed text-[#B25000] break-words [overflow-wrap:anywhere] dark:text-[#FFD60A]">
          代理不可用：已按 Fail-Closed 暂停图灵申领（绝不回退直连导致令牌签发 IP 与聊天出口 IP 漂移）。请改为 HTTP 或 HTTPS 代理，或清空自定义代理后重试。
        </div>
      )}

      {st.supported && st.fileCoexistence === 'composite_with_env_file' && (
        <div className="text-muted-foreground mt-1.5 text-[10.5px] leading-relaxed break-words">
          {st.fileCoexistenceNote}
        </div>
      )}

      {/* 纳管账号紧凑列表（手机 390px 零横向溢出） */}
      {st.supported && st.enabled && st.accounts.length === 0 && (
        <div className="text-muted-foreground mt-2 rounded-md border border-dashed border-black/[0.08] px-2.5 py-2 text-[11px] dark:border-white/[0.1]">
          {st.uidFilterMode === 'whitelist'
            ? '白名单内暂无匹配的国内活跃 Buddy 账号，请检查 DEVICE_TOKEN_PERSONA_UIDS。'
            : '当前暂无可纳管的国内活跃 Buddy 账号；添加或启用账号后将自动纳入下一轮供给。'}
        </div>
      )}
      {st.supported && st.accounts.length > 0 && (
        <div className="mt-2.5 min-w-0 overflow-hidden rounded-md border border-black/[0.06] dark:border-white/[0.07]">
          <div className="text-muted-foreground hidden grid-cols-[minmax(0,1.4fr)_82px_92px_70px_76px_74px] items-center gap-2 border-b border-black/[0.05] bg-black/[0.02] px-2.5 py-1.5 text-[10.5px] font-medium sm:grid dark:border-white/[0.06] dark:bg-white/[0.03]">
            <span>账号 UID</span>
            <span>状态</span>
            <span>K28 前缀</span>
            <span className="text-right">令牌长度</span>
            <span>最近动作</span>
            <span className="text-right">更新时间</span>
          </div>
          <div className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
            {st.accounts.map((acc) => {
              const badge = accountStateBadge(acc)
              return (
                <div key={acc.uid} className="min-w-0 px-2.5 py-1.5 text-[11px]">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 sm:grid sm:grid-cols-[minmax(0,1.4fr)_82px_92px_70px_76px_74px]">
                    <span className="min-w-0 truncate font-mono text-[11px]" title={acc.uid}>
                      {acc.uid}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
                      <span className={cn('size-1.5 rounded-full', badge.dot)} />
                      {badge.label}
                    </span>
                    <span
                      className="text-muted-foreground truncate font-mono text-[10.5px]"
                      title={
                        acc.k28ExpiresAt > 0
                          ? `K28 到期：${new Date(acc.k28ExpiresAt).toLocaleString()}`
                          : '尚未申领专属 K28'
                      }
                    >
                      {acc.k28Prefix ? `${acc.k28Prefix}…` : '—'}
                    </span>
                    <span className="text-muted-foreground font-sans tabular-nums sm:text-right">
                      {acc.tokenLen > 0 ? `${fmtInt(acc.tokenLen)} B` : '—'}
                    </span>
                    <span className="text-muted-foreground truncate">{ACTION_LABELS[acc.lastAction]}</span>
                    <span
                      className="text-muted-foreground font-sans tabular-nums sm:text-right"
                      title={acc.updatedAt > 0 ? new Date(acc.updatedAt).toLocaleString() : undefined}
                    >
                      {fmtRel(acc.updatedAt)}
                    </span>
                  </div>
                  {acc.lastError && (
                    <div className="mt-1 text-[10.5px] text-[#B25000] break-words [overflow-wrap:anywhere] dark:text-[#FFD60A]">
                      {acc.lastError}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
