import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { RefreshCw, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { cn, fmtInt } from '@/lib/utils'

interface DeviceTokenAutoStatus {
  enabled: boolean
  mode: 'win-local' | 'wine' | 'custom-node' | 'off'
  sdkDir?: string
  lastAttemptAt: number
  lastSuccessAt: number
  nextAttemptAt: number
  lastError: string
}

interface DeviceTokenStatus {
  ready: boolean
  stale: boolean
  mode: 'account_push' | 'file' | 'auto' | 'push' | 'static' | 'none'
  source: 'account_push' | 'file' | 'push' | 'auto' | 'credential' | 'static' | 'none'
  tokenPrefix: string
  tokenLen: number
  updatedAt: number
  expiresAt: number
  intlEnabled: boolean
  pushedAccountCount: number
  fileConfigured: boolean
  fileError: string
  auto: DeviceTokenAutoStatus
}

const SOURCE_LABELS: Record<DeviceTokenStatus['source'], string> = {
  account_push: '按号推送',
  file: '文件热读',
  auto: '本机自动',
  push: '内存推送',
  credential: '凭据自带',
  static: '静态配置',
  none: '未配置',
}

function fmtRelativeTime(ts: number): string {
  if (!ts || ts <= 0) return '—'
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (sec < 10) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  return `${Math.floor(min / 60)} 小时前`
}

/**
 * 国内版 Buddy 设备令牌（`X-Device-Token`）脱敏状态卡片。
 *
 * 仅展示状态、来源、前缀（如 `v3:`）、长度与新鲜度，绝不回显令牌正文。
 */
export function DeviceTokenSection() {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: ['device-token-status'],
    queryFn: () => api<{ ok: boolean; status: DeviceTokenStatus }>('/admin/device-token'),
    staleTime: 10_000,
  })
  const refresh = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; refreshed: boolean; status: DeviceTokenStatus }>('/admin/device-token/refresh', {
        method: 'POST',
      }),
    onSuccess: (res) => {
      qc.setQueryData(['device-token-status'], { ok: true, status: res.status })
      if (res.status.ready) toast.success('设备令牌状态已刷新')
      else toast.info('已重新检查，当前暂无可用设备令牌')
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  })

  const status = q.data?.status
  const dotClass = !status
    ? 'bg-zinc-400'
    : status.ready && !status.stale
      ? 'bg-[#30D158]'
      : status.ready && status.stale
        ? 'bg-[#FF9F0A]'
        : 'bg-zinc-400'

  const stateLabel = !status
    ? '检测中…'
    : status.ready && !status.stale
      ? '已就绪'
      : status.ready && status.stale
        ? '已陈旧'
        : '未就绪'

  return (
    <div className="min-w-0 px-4 pt-4 sm:px-6">
      <div className="min-w-0 rounded-xl border border-black/[0.06] bg-black/[0.02] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.03]">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
            <ShieldCheck className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
            <span className="truncate">设备令牌（X-Device-Token）</span>
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-black/[0.06] bg-white px-2 py-0.5 text-[11px] font-medium dark:border-white/[0.08] dark:bg-[#18181C]">
              <span className={cn('size-1.5 rounded-full', dotClass)} />
              {stateLabel}
            </span>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={refresh.isPending || q.isLoading}
            onClick={() => refresh.mutate()}
          >
            <RefreshCw className={cn('size-3.5', refresh.isPending && 'animate-spin')} strokeWidth={1.75} />
            {refresh.isPending ? '刷新中…' : '立即刷新'}
          </Button>
        </div>

        {status && (
          <div className="text-muted-foreground mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span>
              来源：<span className="text-foreground font-medium">{SOURCE_LABELS[status.source]}</span>
            </span>
            {status.tokenLen > 0 && (
              <span className="font-sans tabular-nums">
                摘要：<span className="text-foreground font-mono text-[11.5px]">{status.tokenPrefix || '***'}</span> ·{' '}
                {fmtInt(status.tokenLen)} B
              </span>
            )}
            {status.updatedAt > 0 && (
              <span className="font-sans tabular-nums">更新：{fmtRelativeTime(status.updatedAt)}</span>
            )}
            {status.pushedAccountCount > 0 && (
              <span className="font-sans tabular-nums">按号推送：{status.pushedAccountCount}</span>
            )}
          </div>
        )}

        {status?.fileError && (
          <div className="mt-2 rounded-lg border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.08] px-2.5 py-1.5 text-[11.5px] text-[#B25000] break-words [overflow-wrap:anywhere] dark:text-[#FFD60A]">
            文件读取异常：{status.fileError}
          </div>
        )}
        {!status?.ready && status?.auto?.lastError && (
          <div className="mt-2 rounded-lg border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.08] px-2.5 py-1.5 text-[11.5px] text-[#B25000] break-words [overflow-wrap:anywhere] dark:text-[#FFD60A]">
            自动供给异常：{status.auto.lastError}
          </div>
        )}
        {status?.ready && status.stale && (
          <div className="mt-2 rounded-lg border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.08] px-2.5 py-1.5 text-[11.5px] text-[#B25000] break-words [overflow-wrap:anywhere] dark:text-[#FFD60A]">
            令牌已超过 15 分钟未刷新。请检查刷票来源是否在线（官方 WorkBuddy 是否已安装、定时推送脚本或 systemd timer 是否每 3–4 分钟正常运行）。
          </div>
        )}
        <p className="text-muted-foreground mt-2 text-[11.5px] leading-relaxed break-words">
          {status?.ready
            ? '仅对国内版 Buddy 生效（登录 / 续期 / 对话 / 计费全链路注入）。设备令牌需每 3–4 分钟定时刷新（非一次即可）；首次启用后请重新微信扫码登录一次。'
            : '国内版 Buddy 需持续刷新的官方设备令牌（官方无 Linux 原生 SDK）。Windows 安装官方 WorkBuddy 客户端可本机零配置自动探测；Linux / Docker / ARM 部署可在任意装有官方 WorkBuddy 的 Windows 电脑用本地包 scripts/device-token/generate.cjs 加 --push 与 --ttl 900 每 3–4 分钟定时远程推送（或用 wine 写 DEVICE_TOKEN_FILE）。国际版与其他渠道无需安装。'}
        </p>
      </div>
    </div>
  )
}
