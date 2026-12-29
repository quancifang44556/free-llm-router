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
  platform?: string
  issuedAt?: number
  downgraded?: boolean
  expired?: boolean
  maxAgeSeconds?: number | null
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

const ANDROID_HELPER_DESC = '手机上必须已安装官方 WorkBuddy App（助手运行时直接调用其内置的国内图灵盾库 libturingbase.so；官方 App 无需打开、内部也无需登录，但不可卸载）。助手自身只有约 62 KB 且完全开源（tools/android-token-helper）。下载安装后，既可填 http://127.0.0.1:11451 推给本机 chroot 网关，也可填电脑局域网 IP（如 http://192.168.x.x:11451）或公网域名，推给电脑或远程网关使用。'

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
    refetchInterval: (q) => {
      const current = q.state.data?.status
      if (!current?.ready) return false
      if (!current.expiresAt) return current.updatedAt || current.issuedAt ? 60_000 : false
      return Math.max(1000, Math.min(60_000, current.expiresAt - Date.now()))
    },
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
  const dotClass = !status || q.isError
    ? 'bg-zinc-400'
    : status.expired
      ? 'bg-[#FF453A]'
      : status.ready && !status.stale
        ? 'bg-[#30D158]'
        : status.ready && status.stale
          ? 'bg-[#FF9F0A]'
          : 'bg-zinc-400'

  const stateLabel = q.isError ? '读取失败' : !status
    ? '检测中…'
    : status.expired
      ? '已超期停发'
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
              <span className={cn('w-1.5 h-1.5 rounded-full', dotClass)} />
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
            {status.platform && <span>来源平台 {status.platform}</span>}
            {status.issuedAt && (
              <span className="font-sans tabular-nums">签发于 {fmtRelativeTime(status.issuedAt)}</span>
            )}
            {status.downgraded && <span className="text-amber-600 dark:text-amber-400">离线降级</span>}
            {status.updatedAt > 0 && (
              <span className="font-sans tabular-nums">更新：{fmtRelativeTime(status.updatedAt)}</span>
            )}
            {status.pushedAccountCount > 0 && (
              <span className="font-sans tabular-nums">有效账号数 {status.pushedAccountCount}</span>
            )}
            {status.maxAgeSeconds != null && status.maxAgeSeconds > 0 && (
              <span className="font-sans tabular-nums">硬过期上限：{status.maxAgeSeconds}s</span>
            )}
          </div>
        )}

        {status?.maxAgeSeconds === null && (
          <p role="alert" className="text-danger mt-2 text-xs">
            DEVICE_TOKEN_MAX_AGE_SECONDS 配置无效，已停用动态记录。请填写 0 到 86400 的整数。
          </p>
        )}
        {status?.expired && status.maxAgeSeconds !== null && (
          <div className="mt-2 rounded-lg border border-[#FF453A]/30 bg-[#FF453A]/[0.08] px-2.5 py-1.5 text-[11.5px] text-[#C92A2A] break-words [overflow-wrap:anywhere] dark:text-[#FF6961]">
            设备令牌已达到推送有效期或 DEVICE_TOKEN_MAX_AGE_SECONDS 上限，网关已停发该头，不回退到旧记录。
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
            距签发或更新已超过 5 分钟。上游是否仍接受该凭据无法从本地状态判断。
          </div>
        )}
        <p className="text-muted-foreground mt-2 text-[11.5px] leading-relaxed break-words">
          未配置时不发送设备头。按号记录仅在当前实例有效，缺号或记录过期时停止发送，不改用全局值。
          {status?.ready
            ? '仅对国内版 Buddy 生效（登录 / 续期 / 对话 / 计费全链路注入，支持最高 64 KiB 完整真机令牌）。设备令牌需每 3–4 分钟定时刷新（非一次即可）；首次启用后请重新微信扫码登录一次。'
            : '国内版 Buddy 需持续刷新的官方设备令牌（官方无 Linux 原生 SDK，支持最高 64 KiB 完整真机令牌）。Windows 安装官方 WorkBuddy 客户端可本机零配置自动探测；Linux / Docker / ARM 部署可在任意装有官方 WorkBuddy 的 Windows 电脑用本地包 scripts/device-token/generate.cjs 加 --push 与 --ttl 900 每 3–4 分钟定时远程推送（或用 wine 写 DEVICE_TOKEN_FILE）。国际版与其他渠道无需安装。'}
        </p>

        <div className="mt-2 rounded-lg border border-[#FF9F0A]/25 bg-[#FF9F0A]/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#9A4A00] break-words dark:text-[#FFD60A]">
          国内版如遇 401/12153，网关在 5 分钟内连掉 2 个健康号后会自动触发 2 分钟止损熔断（配置了国际服时自动容灾）；切勿短时间批量反复重登多个账号，否则容易升级为 11140 限制，建议先单号低频验证。
        </div>

        <div className="mt-2.5 rounded-lg border border-black/[0.06] bg-white/70 p-2.5 text-[11.5px] leading-relaxed dark:border-white/[0.07] dark:bg-white/[0.02]">
          <div className="text-foreground font-medium">只有安卓手机、没有电脑？用免 Root「Token 助手」App</div>
            <p className="text-muted-foreground mt-1">
            {ANDROID_HELPER_DESC}
          </p>
          <p className="text-muted-foreground mt-1">
            <span className="text-foreground font-medium">需要登录吗？</span> Token 助手本身无需登录任何账号（令牌只与手机设备指纹有关）。但若网关里的国内版账号此前已失效/被吊销，首次推送成功后仍需在面板重新微信扫码登录一次以绑定有效令牌。
          </p>
          <p className="text-muted-foreground mt-1">
            <span className="text-foreground font-medium">后台保活与开源：</span> 开启自动续期开关（默认 180 秒）、点「忽略电池优化」，并在小米 / vivo / OPPO / 华为等系统里手动允许「自启动」并锁定最近任务卡片，切勿手动强行停止。Token 助手为 MIT 开源（源码在 tools/android-token-helper），欢迎其他项目参考。
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <a
              href="https://github.com/NandaNg314/free-llm-router/releases/latest"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center rounded-md border border-black/[0.08] bg-white px-2.5 py-1 text-[11.5px] font-medium text-foreground transition hover:bg-black/[0.03] dark:border-white/[0.1] dark:bg-[#18181C] dark:hover:bg-white/[0.06]"
            >
              前往 Releases 下载 Token 助手 APK
            </a>
          </div>
        </div>
      </div>
    </div>
  )
}
