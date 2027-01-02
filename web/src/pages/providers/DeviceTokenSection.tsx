import { useEffect, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Monitor,
  RefreshCw,
  Server,
  ShieldCheck,
  Smartphone,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Segmented } from '@/components/ui/misc'
import { api } from '@/lib/api'
import { cn, fmtInt } from '@/lib/utils'
import { PersonaSection } from './PersonaSection'

type DeviceTokenHostRuntime = 'windows' | 'macos' | 'linux' | 'docker' | 'android-chroot' | 'workers'
type DeviceTokenWinSdkIssue =
  | ''
  | 'not_found'
  | 'overseas_only'
  | 'arch_unsupported'
  | 'disabled_by_file'
  | 'disabled_by_auto'
type GuideTab = 'windows' | 'linux' | 'android'

interface DeviceTokenAutoStatus {
  enabled: boolean
  mode: 'win-local' | 'wine' | 'custom-node' | 'off'
  lastAttemptAt: number
  lastSuccessAt: number
  nextAttemptAt: number
  lastError: string
}

interface DeviceTokenHostInfo {
  runtime: DeviceTokenHostRuntime
  canAutoDetectWin: boolean
  sdkDetected: boolean
  sdkIssue?: DeviceTokenWinSdkIssue
}

interface DeviceTokenStatus {
  ready: boolean
  stale: boolean
  platform?: string
  issuedAt?: number
  downgraded?: boolean
  expired?: boolean
  maxAgeSeconds?: number | null
  mode: 'account_push' | 'persona' | 'file' | 'auto' | 'push' | 'static' | 'none'
  source: 'account_push' | 'persona' | 'file' | 'push' | 'auto' | 'credential' | 'static' | 'none'
  tokenPrefix: string
  tokenLen: number
  updatedAt: number
  expiresAt: number
  intlEnabled: boolean
  pushedAccountCount: number
  fileConfigured: boolean
  fileError: string
  auto: DeviceTokenAutoStatus
  host?: DeviceTokenHostInfo
  persona?: {
    enabled: boolean
    readyCount: number
    managedCount: number
    strictAccountIsolation: boolean
    refreshIntervalMs: number
  }
}

const SOURCE_LABELS: Record<DeviceTokenStatus['source'], string> = {
  account_push: '按号独立推送',
  persona: '服务器自生成 (Persona)',
  file: '文件热读',
  auto: 'Windows 本机自动',
  push: '手机 / 远程推送',
  credential: '凭据自带',
  static: '静态环境变量',
  none: '未配置',
}

const HOST_LABELS: Record<DeviceTokenHostRuntime, string> = {
  windows: 'Windows 本地',
  macos: 'macOS 本地',
  linux: 'Linux',
  docker: 'Linux · Docker',
  'android-chroot': '安卓 chroot',
  workers: 'Cloudflare Workers',
}

const STALE_WINDOW_MS = 15 * 60 * 1000
const SOON_THRESHOLD_MS = 3 * 60 * 1000

const ANDROID_HELPER_DESC =
  '手机上必须已安装官方 WorkBuddy App（助手运行时直接调用其内置的国内图灵盾库 libturingbase.so；官方 App 无需打开、内部也无需登录，但不可卸载）。助手自身只有约 65 KB 且完全开源（tools/android-token-helper）。下载安装后，既可填 http://127.0.0.1:11451 推给本机 chroot 网关，也可填电脑局域网 IP（如 http://192.168.x.x:11451）或公网域名，推给电脑或远程网关使用。'

function runtimeToGuideTab(runtime: DeviceTokenHostRuntime | undefined): GuideTab {
  if (runtime === 'windows') return 'windows'
  if (runtime === 'android-chroot') return 'android'
  return 'linux'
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

function fmtCountdown(ms: number): string {
  if (ms <= 0) return '已到期'
  const totalSec = Math.ceil(ms / 1000)
  if (totalSec < 60) return `${totalSec} 秒`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec > 0 ? `${min} 分 ${sec} 秒` : `${min} 分钟`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`
}

function tokenFormDesc(status: DeviceTokenStatus): string {
  if (status.tokenLen <= 0) return '暂无令牌'
  if (status.downgraded) return '离线降级票'
  if (status.tokenLen >= 8000) return '完整桌面票'
  return '真机紧凑票'
}

function computeHealthMeter(status: DeviceTokenStatus | undefined, now: number): {
  pct: number
  barClass: string
  leftText: string
  rightText: string
  dotClass: string
  stateLabel: string
  isSoon: boolean
} {
  if (!status) {
    return {
      pct: 0,
      barClass: 'bg-zinc-300 dark:bg-zinc-700',
      leftText: '正在检测设备令牌状态…',
      rightText: '—',
      dotClass: 'bg-zinc-400',
      stateLabel: '检测中…',
      isSoon: false,
    }
  }
  if (status.expired) {
    return {
      pct: 0,
      barClass: 'bg-[#FF453A]',
      leftText: '令牌已过期停发，请刷新或检查推送来源',
      rightText: '已超期',
      dotClass: 'bg-[#FF453A]',
      stateLabel: '已超期停发',
      isSoon: false,
    }
  }
  if (!status.ready) {
    if (status.mode === 'persona' || status.persona?.enabled) {
      return {
        pct: 0,
        barClass: 'bg-[#0071E3]/40 dark:bg-[#0A84FF]/40',
        leftText: `已开启服务器自生成（Persona），当前就绪 ${status.persona?.readyCount ?? 0}/${status.persona?.managedCount ?? 0}，正在等待出票…`,
        rightText: '生成中',
        dotClass: 'bg-[#0071E3] dark:bg-[#0A84FF]',
        stateLabel: '待出票',
        isSoon: false,
      }
    }
    const issue = status.host?.sdkIssue
    const leftText =
      status.host?.runtime === 'windows' && (issue === 'overseas_only' || issue === 'arch_unsupported' || !status.host.sdkDetected)
        ? issue === 'overseas_only'
          ? '检测到本机仅安装了国际版 WorkBuddy（workbuddy.ai），无法用于国内版；请改安装国服官网版 www.workbuddy.cn'
          : issue === 'arch_unsupported'
            ? '当前 Node.js 架构非 x64，无法加载原生图灵盾 SDK，请改用 x64 版 Node.js'
            : issue === 'disabled_by_file'
              ? '已配置 DEVICE_TOKEN_FILE，已跳过 Windows 本机自动探测'
              : issue === 'disabled_by_auto'
                ? '已设置 DEVICE_TOKEN_AUTO=0，已关闭本机自动探测'
                : '未检测到国服 WorkBuddy（已扫描默认路径与注册表），安装后点「立即刷新」即可自动出票'
        : '当前未收到可用设备令牌，请展开下方渠道说明配置'
    return {
      pct: 0,
      barClass: issue === 'overseas_only' || issue === 'arch_unsupported' ? 'bg-[#FF9F0A]' : 'bg-zinc-300 dark:bg-zinc-700',
      leftText,
      rightText: '0%',
      dotClass: issue === 'overseas_only' || issue === 'arch_unsupported' ? 'bg-[#FF9F0A]' : 'bg-zinc-400',
      stateLabel: issue === 'overseas_only' ? '误装国际版' : '未就绪',
      isSoon: false,
    }
  }

  // 有显式 expiresAt：按 [base, expiresAt] 计算剩余比例；否则按 15 分钟陈旧窗计算新鲜度。
  const baseTs =
    status.updatedAt > 0 && status.issuedAt
      ? Math.min(status.updatedAt, status.issuedAt)
      : status.updatedAt || status.issuedAt || 0

  if (status.expiresAt > 0) {
    const remaining = status.expiresAt - now
    if (remaining <= 0) {
      return {
        pct: 0,
        barClass: 'bg-[#FF453A]',
        leftText: '已到期，等待下一轮刷新',
        rightText: '已到期',
        dotClass: 'bg-[#FF453A]',
        stateLabel: '已到期',
        isSoon: false,
      }
    }
    // 优先用本轮更新窗口计算进度百分比，避免缓存票 issuedAt 远早于 updatedAt 导致进度条虚低
    const span =
      status.updatedAt > 0 && status.expiresAt > status.updatedAt
        ? status.expiresAt - status.updatedAt
        : baseTs > 0 && status.expiresAt > baseTs
          ? status.expiresAt - baseTs
          : Math.max(remaining, STALE_WINDOW_MS)
    const pct = Math.max(0, Math.min(100, Math.round((remaining / span) * 100)))
    const isSoon = remaining <= SOON_THRESHOLD_MS
    const warn = Boolean(status.stale || status.downgraded || isSoon)
    return {
      pct,
      barClass: warn ? 'bg-[#FF9F0A]' : 'bg-[#30D158]',
      leftText: `有效剩余约 ${fmtCountdown(remaining)}`,
      rightText: `${pct}%`,
      dotClass: warn ? 'bg-[#FF9F0A]' : 'bg-[#30D158]',
      stateLabel: status.downgraded
        ? '离线降级'
        : status.stale
          ? '已陈旧'
          : isSoon
            ? '即将到期'
            : '已就绪',
      isSoon,
    }
  }

  const age = baseTs > 0 ? Math.max(0, now - baseTs) : 0
  const remaining = Math.max(0, STALE_WINDOW_MS - age)
  const pct = baseTs > 0 ? Math.max(0, Math.min(100, Math.round((remaining / STALE_WINDOW_MS) * 100))) : 100
  const isSoon = baseTs > 0 && remaining > 0 && remaining <= SOON_THRESHOLD_MS
  const warn = Boolean(status.stale || status.downgraded || isSoon)
  return {
    pct: status.stale ? 0 : pct,
    barClass: warn ? 'bg-[#FF9F0A]' : 'bg-[#30D158]',
    leftText: status.stale
      ? '已超过 15 分钟未更新，请检查刷新任务'
      : baseTs > 0
        ? `新鲜度窗口剩余约 ${fmtCountdown(remaining)}`
        : '当前令牌有效（无固定到期时间）',
    rightText: status.stale ? '已陈旧' : `${pct}%`,
    dotClass: warn ? 'bg-[#FF9F0A]' : 'bg-[#30D158]',
    stateLabel: status.downgraded ? '离线降级' : status.stale ? '已陈旧' : isSoon ? '即将陈旧' : '已就绪',
    isSoon,
  }
}

/**
 * 「供应商与账号」主页面顶部的 `X-Device-Token` 单行紧凑摘要条。
 * 与抽屉内 `DeviceTokenSection` 共用 `['device-token-status']` 查询缓存（零重复请求）。
 */
export function DeviceTokenBanner({
  visible,
  onOpenDetail,
}: {
  visible: boolean
  onOpenDetail: () => void
}) {
  const [now, setNow] = useState(() => Date.now())
  const q = useQuery({
    queryKey: ['device-token-status'],
    queryFn: () => api<{ ok: boolean; status: DeviceTokenStatus }>('/admin/device-token'),
    enabled: visible,
    staleTime: 10_000,
    refetchInterval: (q) => {
      const current = q.state.data?.status
      if (!current) return false
      if (!current.ready || !current.expiresAt) {
        return current.updatedAt || current.issuedAt || current.pushedAccountCount || current.fileConfigured || current.auto.enabled ? 60_000 : false
      }
      return Math.max(1000, Math.min(60_000, current.expiresAt - Date.now()))
    },
  })

  useEffect(() => {
    if (!visible) return
    const id = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(id)
  }, [visible])

  if (!visible) return null
  const status = q.data?.status
  const meter = computeHealthMeter(status, now)
  const [dotClass, stateLabel] = q.isError ? ['bg-zinc-400', '读取失败'] : [meter.dotClass, meter.stateLabel]

  const metaParts: string[] = []
  if (status) {
    if (status.ready) {
      metaParts.push(SOURCE_LABELS[status.source])
      if (status.source === 'persona' && status.persona) {
        metaParts.push(`按号就绪 ${status.persona.readyCount}/${status.persona.managedCount}`)
      }
      if (status.updatedAt > 0) metaParts.push(`${fmtRelativeTime(status.updatedAt)}更新`)
      if (status.expiresAt > now) metaParts.push(`剩余 ${fmtCountdown(status.expiresAt - now)}`)
      else if (status.source === 'persona' && status.persona) {
        metaParts.push(`每 ${Math.round(status.persona.refreshIntervalMs / 1000)}s 重签`)
      } else if (status.auto.enabled && status.auto.nextAttemptAt > now) {
        metaParts.push(`下次刷新 ${fmtCountdown(status.auto.nextAttemptAt - now)}后`)
      }
    } else if (status.mode === 'persona' || status.persona?.enabled) {
      metaParts.push(`服务器自生成已开启 · 就绪 ${status.persona?.readyCount ?? 0}/${status.persona?.managedCount ?? 0}`)
    } else if (status.host?.runtime === 'windows') {
      const issue = status.host.sdkIssue
      if (issue === 'overseas_only') metaParts.push('仅检测到国际版 SDK，请改安装国服 www.workbuddy.cn')
      else if (issue === 'arch_unsupported') metaParts.push('Node.js 架构非 x64，无法加载原生库')
      else if (issue === 'disabled_by_file') metaParts.push('已配置 DEVICE_TOKEN_FILE 跳过自动探测')
      else if (issue === 'disabled_by_auto') metaParts.push('已设 DEVICE_TOKEN_AUTO=0 关闭探测')
      else if (!status.host.sdkDetected) metaParts.push('安装国服 WorkBuddy（www.workbuddy.cn）即可免配置自动刷票')
      else metaParts.push('已检测到国服 SDK，等待刷新或点详情排查')
    } else if (status.host?.runtime === 'android-chroot') {
      metaParts.push('使用手机 Token 助手 / Root 模块推送至 127.0.0.1:11451')
    } else {
      metaParts.push('建议通过手机 Token 助手 / Root 模块或 Windows 电脑定时推票')
    }
  }

  return (
    <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-black/[0.06] bg-white px-3.5 py-2.5 shadow-xs dark:border-white/[0.07] dark:bg-[#121215]">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground">
          <ShieldCheck className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
          <span>X-Device-Token</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-black/[0.06] bg-black/[0.02] px-2 py-0.5 text-[11px] font-medium dark:border-white/[0.08] dark:bg-white/[0.05]">
          <span className={cn('size-1.5 rounded-full', dotClass)} />
          {stateLabel}
        </span>
        {metaParts.length > 0 && (
          <span className="text-muted-foreground min-w-0 font-sans tabular-nums break-words">
            {metaParts.join(' · ')}
          </span>
        )}
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 shrink-0 px-2.5 text-xs"
        onClick={onOpenDetail}
      >
        <span>详情</span>
        <ChevronRight className="size-3.5 shrink-0" strokeWidth={1.75} />
      </Button>
    </div>
  )
}

/**
 * 国内版 Buddy 设备令牌（`X-Device-Token`）可视化状态与全平台适配引导卡片。
 *
 * 仅展示状态、来源、前缀（如 `v3:`）、长度、新鲜度进度与宿主机形态，绝不回显令牌正文。
 */
export function DeviceTokenSection() {
  const qc = useQueryClient()
  const [guideOpen, setGuideOpen] = useState<boolean | null>(null)
  const [guideTab, setGuideTab] = useState<GuideTab | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const q = useQuery({
    queryKey: ['device-token-status'],
    queryFn: () => api<{ ok: boolean; status: DeviceTokenStatus }>('/admin/device-token'),
    staleTime: 10_000,
    refetchInterval: (q) => {
      const current = q.state.data?.status
      if (!current) return false
      if (!current.ready || !current.expiresAt) {
        return current.updatedAt || current.issuedAt || current.pushedAccountCount || current.fileConfigured || current.auto.enabled ? 60_000 : false
      }
      return Math.max(1000, Math.min(60_000, current.expiresAt - Date.now()))
    },
  })

  // 每 15 秒轻量更新本地倒计时与进度条
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(id)
  }, [])

  const refresh = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; refreshed: boolean; status: DeviceTokenStatus }>('/admin/device-token/refresh', {
        method: 'POST',
      }),
    onSuccess: (res) => {
      qc.setQueryData(['device-token-status'], { ok: true, status: res.status })
      setNow(Date.now())
      if (res.status.ready) toast.success('设备令牌状态已刷新')
      else toast.info('已重新检查，当前暂无可用设备令牌')
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
  })

  const status = q.data?.status
  const hostRuntime = status?.host?.runtime
  const healthy = Boolean(status && status.ready && !status.stale && !status.expired && !status.downgraded)
  const resolvedGuideOpen = guideOpen !== null ? guideOpen : !healthy
  const resolvedGuideTab: GuideTab = guideTab ?? runtimeToGuideTab(hostRuntime)
  const meter = computeHealthMeter(status, now)
  const [dotClass, stateLabel] = q.isError ? ['bg-zinc-400', '读取失败'] : [meter.dotClass, meter.stateLabel]

  const nextAutoText =
    status?.auto.enabled && status.auto.nextAttemptAt > now
      ? `下次自动刷新：约 ${fmtCountdown(status.auto.nextAttemptAt - now)}后`
      : status?.auto.enabled
        ? '每 4 分钟自动刷新'
        : ''

  return (
    <div className="min-w-0 px-4 pt-4 sm:px-6">
      <div className="min-w-0 rounded-xl border border-black/[0.06] bg-black/[0.02] p-3.5 dark:border-white/[0.07] dark:bg-white/[0.03]">
        {/* 顶部：标题 + 宿主机运行态徽标 + 状态胶囊 + 刷新按钮 */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px] font-medium">
            <ShieldCheck className="text-muted-foreground size-4 shrink-0" strokeWidth={1.75} />
            <span className="truncate">设备令牌（X-Device-Token）</span>
            {hostRuntime && (
              <span className="text-muted-foreground inline-flex shrink-0 items-center rounded-full border border-black/[0.06] bg-black/[0.03] px-2 py-0.5 text-[10.5px] font-normal dark:border-white/[0.08] dark:bg-white/[0.05]">
                {HOST_LABELS[hostRuntime]}
              </span>
            )}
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

        {/* 可视化有效期 / 新鲜度进度条 */}
        <div className="mt-3 space-y-1.5">
          <div className="h-2 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.09]">
            <div
              className={cn('h-full rounded-full transition-all duration-500 ease-out', meter.barClass)}
              style={{ width: `${meter.pct}%` }}
            />
          </div>
          <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px]">
            <span className="min-w-0 break-words">{meter.leftText}</span>
            <div className="flex shrink-0 items-center gap-2 font-sans tabular-nums">
              {nextAutoText && <span>{nextAutoText}</span>}
              <span className="text-foreground font-medium">{meter.rightText}</span>
            </div>
          </div>
        </div>

        {/* 4 格紧凑 Bento 状态微卡 */}
        {status && (
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="min-w-0 rounded-lg border border-black/[0.05] bg-white px-2.5 py-2 dark:border-white/[0.06] dark:bg-[#141418]">
              <div className="text-muted-foreground truncate text-[10.5px]">当前供给渠道</div>
              <div className="mt-0.5 truncate text-[12px] font-medium" title={SOURCE_LABELS[status.source]}>
                {SOURCE_LABELS[status.source]}
              </div>
              <div className="text-muted-foreground truncate text-[10.5px]">
                {status.source === 'persona' && status.persona
                  ? `按号就绪 ${status.persona.readyCount}/${status.persona.managedCount}`
                  : status.platform
                    ? `声明平台：${status.platform}`
                    : status.pushedAccountCount > 0
                      ? `按号有效 ${status.pushedAccountCount}`
                      : '—'}
              </div>
            </div>
            <div className="min-w-0 rounded-lg border border-black/[0.05] bg-white px-2.5 py-2 dark:border-white/[0.06] dark:bg-[#141418]">
              <div className="text-muted-foreground truncate text-[10.5px]">令牌形态</div>
              <div className="mt-0.5 truncate font-sans text-[12px] font-medium tabular-nums">
                {status.tokenLen > 0 ? `${fmtInt(status.tokenLen)} B` : '—'}
              </div>
              <div className="text-muted-foreground truncate text-[10.5px]">
                {status.tokenPrefix ? `${status.tokenPrefix} · ` : ''}
                {tokenFormDesc(status)}
              </div>
            </div>
            <div className="min-w-0 rounded-lg border border-black/[0.05] bg-white px-2.5 py-2 dark:border-white/[0.06] dark:bg-[#141418]">
              <div className="text-muted-foreground truncate text-[10.5px]">最近签发 / 更新</div>
              <div
                className="mt-0.5 truncate font-sans text-[12px] font-medium tabular-nums"
                title={status.updatedAt > 0 ? new Date(status.updatedAt).toLocaleString() : undefined}
              >
                {status.updatedAt > 0 ? fmtRelativeTime(status.updatedAt) : status.issuedAt ? fmtRelativeTime(status.issuedAt) : '—'}
              </div>
              <div
                className="text-muted-foreground truncate text-[10.5px]"
                title={status.issuedAt ? new Date(status.issuedAt).toLocaleString() : undefined}
              >
                {status.issuedAt ? `签发 ${fmtRelativeTime(status.issuedAt)}` : '无外层时间戳'}
              </div>
            </div>
            <div className="min-w-0 rounded-lg border border-black/[0.05] bg-white px-2.5 py-2 dark:border-white/[0.06] dark:bg-[#141418]">
              <div className="text-muted-foreground truncate text-[10.5px]">刷新节奏 / 上限</div>
              <div className="mt-0.5 truncate font-sans text-[12px] font-medium tabular-nums">
                {status.source === 'persona' && status.persona
                  ? `每 ${Math.round(status.persona.refreshIntervalMs / 1000)}s 重签`
                  : status.auto.enabled
                    ? '每 4 分钟自动'
                    : status.expiresAt > now
                      ? `剩 ${fmtCountdown(status.expiresAt - now)}`
                      : status.fileConfigured
                        ? '文件 5s 热读'
                        : '待配置'}
              </div>
              <div className="text-muted-foreground truncate text-[10.5px] font-sans tabular-nums">
                {status.maxAgeSeconds != null && status.maxAgeSeconds > 0
                  ? `硬上限 ${status.maxAgeSeconds}s`
                  : '建议 3–4 分钟刷新'}
              </div>
            </div>
          </div>
        )}

        {/* 异常与告警区 */}
        {status?.maxAgeSeconds === null && (
          <p role="alert" className="text-danger mt-2 text-xs">
            DEVICE_TOKEN_MAX_AGE_SECONDS 配置无效，已停用动态记录。请填写 0 到 86400 的整数。
          </p>
        )}
        {status?.expired && status.maxAgeSeconds !== null && (
          <div className="mt-2 rounded-lg border border-[#FF453A]/30 bg-[#FF453A]/[0.08] px-2.5 py-1.5 text-[11.5px] text-[#C92A2A] break-words [overflow-wrap:anywhere] dark:text-[#FF6961]">
            令牌已达到推送有效期或 DEVICE_TOKEN_MAX_AGE_SECONDS 上限，已停发。
          </div>
        )}
        {!status?.ready && status?.host?.runtime === 'windows' && status.host.sdkIssue === 'overseas_only' && (
          <div className="mt-2 rounded-lg border border-[#FF9F0A]/35 bg-[#FF9F0A]/[0.1] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#9A4A00] break-words dark:text-[#FFD60A]">
            检测到本机安装的是 <span className="font-medium">国际版 WorkBuddy（workbuddy.ai）</span>，其内置海外 SDK（overseas）无法用于国内版 Buddy。请改安装国服官网版（www.workbuddy.cn）后点击右上角「立即刷新」（无需卸载国际版或重启网关）。
          </div>
        )}
        {!status?.ready && status?.host?.runtime === 'windows' && status.host.sdkIssue === 'arch_unsupported' && (
          <div className="mt-2 rounded-lg border border-[#FF9F0A]/35 bg-[#FF9F0A]/[0.1] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#9A4A00] break-words dark:text-[#FFD60A]">
            当前 Node.js 进程架构非 x64，无法加载 WorkBuddy 原生 x64 图灵盾库，请改用 64 位（x64）版 Node.js。
          </div>
        )}
        {!status?.ready && status?.host?.runtime === 'windows' && status.host.sdkIssue === 'disabled_by_file' && (
          <div className="mt-2 rounded-lg border border-black/[0.08] bg-black/[0.03] px-2.5 py-1.5 text-[11.5px] text-muted-foreground break-words [overflow-wrap:anywhere] dark:border-white/[0.1] dark:bg-white/[0.04]">
            当前已配置 <code className="font-mono text-[11px] break-all">DEVICE_TOKEN_FILE</code>，已关闭 Windows 自动探测。如需改用本机自动探测，请从 .env 移除该变量后重启。
          </div>
        )}
        {!status?.ready && status?.host?.runtime === 'windows' && status.host.sdkIssue === 'disabled_by_auto' && (
          <div className="mt-2 rounded-lg border border-black/[0.08] bg-black/[0.03] px-2.5 py-1.5 text-[11.5px] text-muted-foreground break-words [overflow-wrap:anywhere] dark:border-white/[0.1] dark:bg-white/[0.04]">
            当前已在 .env 设置 <code className="font-mono text-[11px] break-all">DEVICE_TOKEN_AUTO=0</code> 关闭本机自动探测。
          </div>
        )}
        {status &&
          [
            status.fileError && `文件读取异常：${status.fileError}`,
            status.auto.lastError && `自动供给异常：${status.auto.lastError}`,
            status.ready && status.stale && '距签发或更新已超过 15 分钟，请检查刷新来源。',
          ].map(
            (message) =>
              message && (
                <div
                  key={message}
                  className="mt-2 rounded-lg border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.08] px-2.5 py-1.5 text-[11.5px] text-[#B25000] break-words [overflow-wrap:anywhere] dark:text-[#FFD60A]"
                >
                  {message}
                </div>
              ),
          )}

        <div className="mt-2 rounded-lg border border-[#FF9F0A]/25 bg-[#FF9F0A]/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-[#9A4A00] break-words dark:text-[#FFD60A]">
          仅对国内版 Buddy 生效（国际版与其他渠道无需此令牌）。如遇 401/12153，网关在 5 分钟内连掉 2 个健康号后会自动触发 2 分钟止损熔断；切勿短时间批量反复重登多个账号，否则容易升级为 11140 限制。
        </div>

        {/* 内置按账号独立令牌供给（纯协议 Persona，默认关闭，三端 Node 网关通用） */}
        <PersonaSection />

        {/* 渠道引导区：健康时默认折叠，异常/未就绪时默认展开 */}
        <div className="mt-2.5">
          {healthy && (
            <button
              type="button"
              onClick={() => setGuideOpen(!resolvedGuideOpen)}
              className="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium transition-colors"
            >
              {resolvedGuideOpen ? (
                <ChevronUp className="size-3.5" strokeWidth={1.75} />
              ) : (
                <ChevronDown className="size-3.5" strokeWidth={1.75} />
              )}
              {resolvedGuideOpen ? '收起刷票接入与切换说明' : '查看刷票接入与切换说明'}
            </button>
          )}

          {resolvedGuideOpen && (
            <div className={cn('space-y-2.5', healthy && 'mt-2')}>
              <Segmented<GuideTab>
                value={resolvedGuideTab}
                onChange={setGuideTab}
                className="h-auto w-full flex-wrap [&_button]:min-w-0 [&_button]:flex-1 [&_button]:px-2 [&_button]:text-xs"
                options={[
                  {
                    value: 'windows',
                    label: (
                      <span className="inline-flex items-center gap-1 whitespace-nowrap">
                        <Monitor className="size-3.5 shrink-0" strokeWidth={1.75} />
                        Windows
                      </span>
                    ),
                  },
                  {
                    value: 'linux',
                    label: (
                      <span className="inline-flex items-center gap-1 whitespace-nowrap">
                        <Server className="size-3.5 shrink-0" strokeWidth={1.75} />
                        Linux/Docker
                      </span>
                    ),
                  },
                  {
                    value: 'android',
                    label: (
                      <span className="inline-flex items-center gap-1 whitespace-nowrap">
                        <Smartphone className="size-3.5 shrink-0" strokeWidth={1.75} />
                        安卓手机
                      </span>
                    ),
                  },
                ]}
              />

              {resolvedGuideTab === 'windows' && (
                <div
                  className={cn(
                    'rounded-lg border p-2.5 text-[11.5px] leading-relaxed break-words',
                    !status?.ready
                      ? 'border-[#0071E3]/25 bg-[#0071E3]/[0.05] dark:border-[#0A84FF]/30 dark:bg-[#0A84FF]/[0.08]'
                      : 'border-black/[0.06] bg-white/70 dark:border-white/[0.07] dark:bg-white/[0.02]',
                  )}
                >
                  <div className="text-foreground flex flex-wrap items-center justify-between gap-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <Monitor className="size-3.5 shrink-0" strokeWidth={1.75} />
                      Windows 用户：安装「国服」WorkBuddy 即可零配置自动刷票
                    </span>
                    {hostRuntime === 'windows' && (
                      <span
                        className={cn(
                          'rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                          status?.host?.sdkDetected
                            ? 'bg-[#30D158]/15 text-[#1B7A34] dark:text-[#30D158]'
                            : status?.host?.sdkIssue === 'overseas_only' || status?.host?.sdkIssue === 'arch_unsupported'
                              ? 'bg-[#FF9F0A]/15 text-[#9A4A00] dark:text-[#FFD60A]'
                              : 'bg-black/[0.06] text-muted-foreground dark:bg-white/[0.08]',
                        )}
                      >
                        {status?.host?.sdkIssue === 'overseas_only'
                          ? '仅检测到国际版 SDK'
                          : status?.host?.sdkIssue === 'arch_unsupported'
                            ? 'Node 非 x64 架构'
                            : status?.host?.sdkDetected
                              ? '已检测到国服 SDK'
                              : status?.host?.sdkIssue === 'disabled_by_file'
                                ? '已被文件热读接管'
                                : status?.host?.sdkIssue === 'disabled_by_auto'
                                  ? '已手动关闭探测'
                                  : '未检测到国服 SDK'}
                      </span>
                    )}
                  </div>
                  <ul className="text-muted-foreground mt-1.5 list-disc space-y-1 pl-4">
                    <li>
                      <span className="text-foreground font-medium">必须安装国服版（www.workbuddy.cn）：</span>
                      请勿下载成国际版（workbuddy.ai），国际版内置的是海外 SDK，网关会自动跳过且无法用于国内版 Buddy。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">只需安装，无需打开、无需登录：</span>
                      本机网关会自动探测其内置的 <code className="font-mono text-[11px]">native/turing-sdk</code>，每 4 分钟自动刷新一次令牌，不占用登录态、不会互踢账号，请勿卸载。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">先启动网关后安装 / 自定义路径？</span>
                      已支持自动扫描 Windows 注册表与常见盘符目录；装完国服 WorkBuddy 后直接点右上角「立即刷新」（无需重启）即可生效。若是绿色解压/便携版，可在 <code className="font-mono text-[11px]">.env</code> 指定 <code className="font-mono text-[11px] break-all [overflow-wrap:anywhere]">DEVICE_TOKEN_SDK_DIR=&lt;安装目录&gt;\resources\app.asar.unpacked\native\turing-sdk</code>。
                    </li>
                  </ul>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <a
                      href="https://www.workbuddy.cn/"
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.08] bg-white px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-black/[0.03] dark:border-white/[0.1] dark:bg-[#18181C] dark:hover:bg-white/[0.06]"
                    >
                      前往国服官网下载 WorkBuddy
                      <ExternalLink className="size-3 shrink-0" strokeWidth={1.75} />
                    </a>
                  </div>
                </div>
              )}

              {resolvedGuideTab === 'linux' && (
                <div className="rounded-lg border border-black/[0.06] bg-white/70 p-2.5 text-[11.5px] leading-relaxed break-words dark:border-white/[0.07] dark:bg-white/[0.02]">
                  <div className="text-foreground flex items-center gap-1.5 font-medium">
                    <Server className="size-3.5 shrink-0" strokeWidth={1.75} />
                    Linux / Docker 部署：三种外部供票渠道
                  </div>
                  <p className="text-muted-foreground mt-1">
                    官方 WorkBuddy 不提供 Linux 原生图灵盾库，网关本身无需安装 WorkBuddy，可按以下优先级任选一种持续推送（建议每 3–4 分钟刷新）：
                  </p>
                  <ol className="text-muted-foreground mt-1.5 list-decimal space-y-1 pl-4">
                    <li>
                      <span className="text-foreground font-medium">内置 · 按账号独立令牌（Persona）：</span>
                      上方区块支持一键开启（或设 <code className="font-mono text-[11px]">DEVICE_TOKEN_PERSONA_BROKER=1</code>），Linux / Docker / 安卓 chroot / Windows 三端通用，免装官方客户端与手机，默认每 180s 本地重签；专属令牌生成前沿用原有令牌来源，生成后默认严格按号隔离。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">安卓手机远程推送：</span>
                      使用免 Root「Token 助手」APK 或 Root 模块版，调真机 <code className="font-mono text-[11px]">libturingbase.so</code> 定时 <code className="font-mono text-[11px]">PUT /admin/device-token</code> 推给本网关，真机指纹最稳。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">Windows 电脑定时远程推票：</span>
                      在任意装有国服 WorkBuddy（<code className="font-mono text-[11px]">www.workbuddy.cn</code>）的 Windows 电脑运行本地包 <code className="font-mono text-[11px]">scripts/device-token/generate.cjs --push &lt;网关地址&gt; --api-key &lt;主密钥&gt; --ttl 900</code>。
                    </li>
                    <li>
                      <span className="text-muted-foreground font-medium">不推荐 · 文件热读（DEVICE_TOKEN_FILE）：</span>
                      支持单文件或按号目录 5s 热读，但 Linux 下通过 Wine 模拟硬件生成的令牌易被腾讯风控异步吊销（12153），仅作历史兼容。
                    </li>
                  </ol>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <a
                      href="https://github.com/NandaNg314/free-llm-router/releases/latest"
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.08] bg-white px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-black/[0.03] dark:border-white/[0.1] dark:bg-[#18181C] dark:hover:bg-white/[0.06]"
                    >
                      前往 Releases 获取推送工具
                      <ExternalLink className="size-3 shrink-0" strokeWidth={1.75} />
                    </a>
                  </div>
                </div>
              )}

              {resolvedGuideTab === 'android' && (
                <div className="rounded-lg border border-black/[0.06] bg-white/70 p-2.5 text-[11.5px] leading-relaxed break-words dark:border-white/[0.07] dark:bg-white/[0.02]">
                  <div className="text-foreground flex items-center gap-1.5 font-medium">
                    <Smartphone className="size-3.5 shrink-0" strokeWidth={1.75} />
                    安卓 chroot / 纯手机用户：免 Root APK 或 Root 模块版
                  </div>
                  <p className="text-muted-foreground mt-1">{ANDROID_HELPER_DESC}</p>
                  <ul className="text-muted-foreground mt-1.5 list-disc space-y-1 pl-4">
                    <li>
                      <span className="text-foreground font-medium">免 Root Token 助手 APK（约 65 KB，MIT 开源）：</span>
                      开启自动续期（默认 180 秒）、点「忽略电池优化」，并在小米 / vivo / OPPO / 华为等系统手动允许「自启动」并锁定最近任务卡片，切勿强行停止。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">Root 模块版（作者酷安 @Enki_Ng，内置 WebUI）：</span>
                      KernelSU / SukiSU / Magisk 刷入后自动加 Doze 白名单与硬件 RTC 唤醒，无需手动设置自启动与锁卡片。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">无需登录：</span>
                      官方 WorkBuddy 只需保持安装（无需打开、无需登录），Token 助手本身也不需登录。首次推送成功后，如网关内国内号已失效请重新微信扫码登录一次。
                    </li>
                    <li>
                      <span className="text-foreground font-medium">推给本地电脑网关：</span>
                      桌面版默认仅监听 <code className="font-mono text-[11px]">127.0.0.1</code>。请用 <code className="font-mono text-[11px]">node start-local.mjs --lan</code> 启动（或在 <code className="font-mono text-[11px]">.env</code> 设置 <code className="font-mono text-[11px]">HOST=0.0.0.0</code> 与 <code className="font-mono text-[11px]">LAN_ALLOW_CIDR=private</code>），手机端填写窗口打印的电脑局域网 IP（如 <code className="font-mono text-[11px]">http://192.168.x.x:11451</code>）。
                    </li>
                  </ul>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <a
                      href="https://github.com/NandaNg314/free-llm-router/releases/latest"
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground inline-flex items-center gap-1 rounded-md border border-black/[0.08] bg-white px-2.5 py-1 text-[11.5px] font-medium transition hover:bg-black/[0.03] dark:border-white/[0.1] dark:bg-[#18181C] dark:hover:bg-white/[0.06]"
                    >
                      前往 Releases 下载 APK / Root 模块
                      <ExternalLink className="size-3 shrink-0" strokeWidth={1.75} />
                    </a>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
