import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog } from '@/components/ui/dialog'
import { Switch } from '@/components/ui/input'
import { Segmented } from '@/components/ui/misc'
import {
  BusyRequestsError,
  useApplyUpdate,
  useCheckUpdate,
  useRollbackUpdate,
  useSaveUpdateConfig,
  useUpdateStatus,
  type SelfUpdateBackupInfo,
  type SelfUpdateMode,
  type SelfUpdateRuntime,
} from '@/lib/update'
import { cn, fmtDateTime } from '@/lib/utils'

const RUNTIME_LABELS: Record<SelfUpdateRuntime, string> = {
  local: '本地直跑',
  linux: 'Linux 裸机',
  docker: 'Docker 目录挂载',
  workers: 'Cloudflare Workers',
  readonly: '只读环境',
}

const MODE_OPTIONS: Array<{ value: SelfUpdateMode; label: string }> = [
  { value: 'off', label: '关闭' },
  { value: 'manual', label: '手动更新' },
  { value: 'auto', label: '自动更新' },
]

const INTERVAL_OPTIONS = [6, 12, 24]
const HOURS = Array.from({ length: 24 }, (_, i) => i)

function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function fmtRelative(ts: number): string {
  if (!ts || ts <= 0) return '尚未检查'
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (sec < 10) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  return `${Math.floor(min / 60)} 小时前`
}

/**
 * 系统自带更新卡片（支持关闭 / 手动更新 / 自动更新、SHA-256 校验、备份与回滚）。
 */
export function SystemUpdateCard({ actionVariant }: { actionVariant: 'default' | 'outline' }) {
  const statusQ = useUpdateStatus(true)
  const checkMut = useCheckUpdate()
  const saveMut = useSaveUpdateConfig()
  const applyMut = useApplyUpdate()
  const rollbackMut = useRollbackUpdate()

  const [notesOpen, setNotesOpen] = useState(false)
  const [busyPrompt, setBusyPrompt] = useState<number | null>(null)
  const [rollbackTarget, setRollbackTarget] = useState<SelfUpdateBackupInfo | null>(null)
  const [reconnect, setReconnect] = useState<{ version?: string } | null>(null)
  const reconnecting = reconnect !== null

  useEffect(() => {
    if (!reconnect) return
    const controller = new AbortController()
    const { signal } = controller
    const deadline = window.setTimeout(() => {
      controller.abort()
      setReconnect(null)
      toast.info('等待重启超时，请稍后手动刷新页面确认版本')
    }, 60_000)
    const tick = async () => {
      try {
        const res = await fetch('/version', { cache: 'no-store', signal })
        if (res.ok) {
          const { version } = (await res.json()) as { version?: string }
          if (signal.aborted) return
          if (version && (!reconnect.version || version === reconnect.version)) {
            window.clearTimeout(deadline)
            toast.success(`已切换至 v${version}，即将刷新控制台`)
            timer = window.setTimeout(() => window.location.reload(), 600)
            return
          }
        }
      } catch (error) {
        // 重启时连接会短暂中断，其他错误交给用户处理。
        if (signal.aborted) return
        if (!(error instanceof TypeError)) {
          setReconnect(null)
          toast.error('检查重启版本失败', { description: String(error) })
          return
        }
      }
      timer = window.setTimeout(tick, 1500)
    }
    let timer = window.setTimeout(tick, 1500)
    return () => {
      controller.abort()
      window.clearTimeout(deadline)
      window.clearTimeout(timer)
    }
  }, [reconnect])

  const st = statusQ.data
  const canEdit = Boolean(st?.supported && !st.disabledByEnv)
  const isBusy =
    checkMut.isPending ||
    applyMut.isPending ||
    rollbackMut.isPending ||
    reconnecting ||
    st?.stage === 'downloading' ||
    st?.stage === 'verifying' ||
    st?.stage === 'applying' ||
    st?.stage === 'restarting'

  const handleCheck = () => {
    checkMut.mutate(undefined, {
      onSuccess: (next) => {
        if (next.updateAvailable && next.latest) {
          toast.success(`发现新版本 v${next.latest.version}`)
        } else {
          toast.success(`当前已是最新版本 v${next.currentVersion}`)
        }
      },
      onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
    })
  }

  const handleModeChange = (mode: SelfUpdateMode) => {
    if (!canEdit || mode === st?.config.mode) return
    saveMut.mutate(
      { mode },
      {
        onSuccess: () => toast.success(`更新模式已设为「${MODE_OPTIONS.find((o) => o.value === mode)?.label}」`),
        onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
      },
    )
  }

  const handleSavePatch = (patch: Partial<NonNullable<typeof st>['config']>) => {
    saveMut.mutate(patch, {
      onSuccess: () => toast.success('自动更新设置已保存'),
      onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
    })
  }

  const handleApply = (force = false) => {
    applyMut.mutate(
      { force },
      {
        onSuccess: (res) => {
          setBusyPrompt(null)
          if (res.restarting) {
            toast.success('校验通过，正在重启以应用新版本')
            setReconnect({ version: res.status.latest?.version })
          }
        },
        onError: (err) => {
          if (err instanceof BusyRequestsError) {
            setBusyPrompt(err.activeRequests)
            return
          }
          toast.error(err instanceof Error ? err.message : String(err))
        },
      },
    )
  }

  const handleRollback = (target: SelfUpdateBackupInfo) => {
    rollbackMut.mutate(target.name, {
      onSuccess: (res) => {
        setRollbackTarget(null)
        if (res.restarting) {
          toast.success('已切换至历史备份，正在重启')
          setReconnect({ version: target.version })
        }
      },
      onError: (err) => toast.error(err instanceof Error ? err.message : String(err)),
    })
  }

  const badgeDot = !st
    ? 'bg-zinc-400'
    : reconnecting || st.stage === 'restarting'
      ? 'bg-[#0071E3] animate-pulse'
      : st.stage === 'error' || st.stage === 'rolled_back'
        ? 'bg-[#FF9F0A]'
        : st.updateAvailable
          ? 'bg-[#0071E3]'
          : st.lastCheckAt === 0 && !st.latest
            ? 'bg-zinc-400'
            : 'bg-[#30D158]'

  const badgeLabel = !st
    ? '读取中…'
    : reconnecting || st.stage === 'restarting'
      ? '重启重连中'
      : st.stage === 'downloading'
        ? `下载中 ${st.progressPct}%`
        : st.stage === 'verifying'
          ? '校验中'
          : st.stage === 'applying'
            ? '应用中'
            : st.stage === 'rolled_back'
              ? '已回滚'
              : st.stage === 'error'
                ? st.lastError
                  ? '更新失败'
                  : '检查失败'
                : st.updateAvailable && st.latest
                  ? `有新版 v${st.latest.version}`
                  : st.lastCheckAt === 0 && !st.latest
                    ? '待检查'
                    : '已是最新'

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-[15px]">系统更新</CardTitle>
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-black/[0.06] bg-black/[0.03] px-2 py-0.5 font-sans text-[11px] font-medium tabular-nums dark:border-white/[0.08] dark:bg-white/[0.05]">
              <span className={cn('w-1.5 h-1.5 rounded-full', badgeDot)} />
              {badgeLabel}
            </span>
          </div>
          <CardDescription className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-sans text-xs tabular-nums">
            <span>当前版本 v{st?.currentVersion ?? __APP_VERSION__}</span>
            {st && <span>· {RUNTIME_LABELS[st.runtime]}</span>}
            {st && <span>· 上次检查：{fmtRelative(st.lastCheckAt)}</span>}
          </CardDescription>
        </div>
        <Button
          size="sm"
          variant={st?.updateAvailable && st.latest && st.canApply ? 'outline' : actionVariant}
          disabled={isBusy || statusQ.isLoading}
          onClick={handleCheck}
          className="w-full shrink-0 sm:w-auto"
        >
          <RefreshCw className={cn('size-3.5', (checkMut.isPending || st?.stage === 'checking') && 'animate-spin')} strokeWidth={1.75} />
          {checkMut.isPending ? '检查中…' : '检查更新'}
        </Button>
      </CardHeader>

      <div className="space-y-4 px-5 pb-5">
        {st?.readonlyReason && (
          <div className="flex min-w-0 items-start gap-2.5 rounded-xl border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-[#8C4A00] dark:text-[#FFD60A]">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">{st.readonlyReason}</span>
          </div>
        )}

        {st?.lastRollback && (
          <div className="flex min-w-0 items-start gap-2.5 rounded-xl border border-[#FF9F0A]/30 bg-[#FF9F0A]/[0.07] px-3.5 py-2.5 text-xs leading-relaxed text-[#8C4A00] dark:text-[#FFD60A]">
            <RotateCcw className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
            <div className="min-w-0 space-y-0.5 break-words [overflow-wrap:anywhere]">
              <div>{st.lastRollback.reason}</div>
              <div className="opacity-80">
                时间：{fmtDateTime(st.lastRollback.at)}
                {st.skippedVersion ? ` · 已自动跳过异常版本 v${st.skippedVersion}` : ''}
              </div>
            </div>
          </div>
        )}

        {st && (st.lastCheckError || st.lastError) && (
          <div className="border-danger/30 bg-danger/[0.06] text-danger min-w-0 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed break-words [overflow-wrap:anywhere]">
            {st.lastError || st.lastCheckError}
          </div>
        )}

        {st && (st.stage === 'downloading' || st.stage === 'verifying' || st.stage === 'applying' || reconnecting) && (
          <div className="space-y-1.5 rounded-xl border border-black/[0.06] bg-black/[0.02] p-3 dark:border-white/[0.07] dark:bg-white/[0.03]">
            <div className="flex items-center justify-between text-xs font-medium">
              <span>
                {st.stage === 'downloading'
                  ? '正在下载安装包…'
                  : st.stage === 'verifying'
                    ? '正在校验 SHA-256 与签名…'
                    : st.stage === 'applying'
                      ? '正在备份数据库并执行语法预检…'
                      : '正在重启服务并等待恢复…'}
              </span>
              <span className="font-sans tabular-nums">{st.stage === 'downloading' ? `${st.progressPct}%` : ''}</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.1]">
              <div
                className="h-full rounded-full bg-[#0071E3] transition-[width] duration-300 dark:bg-[#0A84FF]"
                style={{ width: `${st.stage === 'downloading' ? Math.max(8, st.progressPct) : 100}%` }}
              />
            </div>
          </div>
        )}

        {st?.updateAvailable && st.latest && (
          <div className="min-w-0 space-y-3 rounded-xl border border-[#0071E3]/25 bg-[#0071E3]/[0.04] p-4 dark:border-[#0A84FF]/30 dark:bg-[#0A84FF]/[0.08]">
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold">
                  <CheckCircle2 className="size-4 shrink-0 text-[#0071E3] dark:text-[#409CFF]" strokeWidth={1.75} />
                  <span>发现新版本 v{st.latest.version}</span>
                </div>
                <div className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
                  {st.latest.assetName && (
                    <span className="min-w-0 font-mono text-[11.5px] break-words">{st.latest.assetName}</span>
                  )}
                  {st.latest.assetSize > 0 && (
                    <span className="font-sans tabular-nums">{fmtBytes(st.latest.assetSize)}</span>
                  )}
                  {st.latest.sha256 && (
                    <span className="font-mono text-[11px]" title={`SHA-256: ${st.latest.sha256}`}>
                      SHA-256: {st.latest.sha256.slice(0, 12)}…
                    </span>
                  )}
                </div>
              </div>
              <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                <a
                  href={st.latest.htmlUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground hover:text-foreground inline-flex h-8 items-center gap-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-xs font-medium transition-colors dark:border-white/[0.1] dark:bg-[#18181C]"
                >
                  <ExternalLink className="size-3.5" strokeWidth={1.75} />
                  详情
                </a>
                {st.canApply && (
                  <Button
                    size="sm"
                    disabled={isBusy}
                    variant={actionVariant}
                    onClick={() => handleApply(false)}
                  >
                    <Download className="size-3.5" strokeWidth={1.75} />
                    {applyMut.isPending ? '更新中…' : '立即更新'}
                  </Button>
                )}
              </div>
            </div>

            {st.latest.notes && (
              <div className="border-t border-black/[0.06] pt-2 dark:border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => setNotesOpen((v) => !v)}
                  className="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-1 text-xs font-medium transition-colors"
                >
                  {notesOpen ? <ChevronUp className="size-3.5" strokeWidth={1.75} /> : <ChevronDown className="size-3.5" strokeWidth={1.75} />}
                  {notesOpen ? '收起更新日志' : '展开更新日志'}
                </button>
                {notesOpen && (
                  <pre className="text-foreground/85 mt-2 max-h-56 overflow-y-auto rounded-lg bg-white/80 p-3 font-sans text-xs leading-relaxed whitespace-pre-wrap break-words dark:bg-[#121215]/90">
                    {st.latest.notes}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}

        <div className="space-y-3 rounded-xl border border-black/[0.06] p-3.5 dark:border-white/[0.07]">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-[13px] font-medium">更新模式</div>
              <div className="text-muted-foreground mt-0.5 text-xs">
                默认仅提示并由你确认更新；开启自动更新后会在维护窗口且空闲时无感升级。
              </div>
            </div>
            <div className={cn(!canEdit && 'pointer-events-none opacity-60')}>
              <Segmented
                value={st?.config.mode ?? 'manual'}
                onChange={handleModeChange}
                options={MODE_OPTIONS}
              />
            </div>
          </div>

          {st?.config.mode === 'auto' && canEdit && (
            <div className="space-y-3 border-t border-black/[0.05] pt-3 dark:border-white/[0.06]">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <div className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
                    <Clock className="size-3.5" strokeWidth={1.75} />
                    维护窗口（UTC+8）
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={st.config.windowStartHour}
                      onChange={(e) => handleSavePatch({ windowStartHour: Number(e.target.value) })}
                      disabled={saveMut.isPending}
                      className="border-input bg-background h-8 rounded-lg border px-2 text-base outline-none sm:text-xs"
                    >
                      <option value={-1}>随时允许</option>
                      {HOURS.map((h) => (
                        <option key={h} value={h}>
                          {String(h).padStart(2, '0')}:00
                        </option>
                      ))}
                    </select>
                    {st.config.windowStartHour >= 0 && (
                      <>
                        <span className="text-muted-foreground text-xs">至</span>
                        <select
                          value={st.config.windowEndHour}
                          onChange={(e) => handleSavePatch({ windowEndHour: Number(e.target.value) })}
                          disabled={saveMut.isPending}
                          className="border-input bg-background h-8 rounded-lg border px-2 text-base outline-none sm:text-xs"
                        >
                          {HOURS.map((h) => (
                            <option key={h} value={h}>
                              {String(h).padStart(2, '0')}:00
                            </option>
                          ))}
                        </select>
                      </>
                    )}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-muted-foreground text-xs font-medium">检查频率</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {INTERVAL_OPTIONS.map((hrs) => {
                      const active = st.config.checkIntervalHours === hrs
                      return (
                        <button
                          key={hrs}
                          type="button"
                          disabled={saveMut.isPending}
                          onClick={() => handleSavePatch({ checkIntervalHours: hrs })}
                          className={cn(
                            'h-8 cursor-pointer rounded-lg border px-2.5 font-sans text-xs font-medium tabular-nums transition-all',
                            active
                              ? 'border-black/15 bg-black/[0.06] text-foreground dark:border-white/20 dark:bg-white/[0.1]'
                              : 'border-black/[0.06] bg-transparent text-muted-foreground hover:bg-black/[0.03] dark:border-white/[0.08] dark:hover:bg-white/[0.04]',
                          )}
                        >
                          每 {hrs} 小时
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium">仅在无在途请求时自动重启</div>
                  <div className="text-muted-foreground text-[11.5px]">避免打断正在进行中的 SSE 对话或媒体生成请求。</div>
                </div>
                <Switch
                  checked={st.config.requireIdle}
                  onCheckedChange={(v) => handleSavePatch({ requireIdle: v })}
                  disabled={saveMut.isPending}
                  label="仅在无在途请求时自动重启"
                />
              </div>
            </div>
          )}
        </div>

        {st?.backups && st.backups.length > 0 && (
          <div className="space-y-2 rounded-xl border border-black/[0.06] p-3.5 dark:border-white/[0.07]">
            <div className="flex items-center justify-between">
              <div className="text-[13px] font-medium">历史版本备份</div>
              <span className="text-muted-foreground font-sans text-[11.5px] tabular-nums">保留最近 {st.backups.length} 份</span>
            </div>
            <div className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
              {st.backups.slice(0, 3).map((b) => (
                <div key={b.name} className="flex flex-col gap-2 py-2.5 first:pt-1 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[12px]" title={b.name}>
                      {b.name}
                    </div>
                    <div className="text-muted-foreground mt-0.5 font-sans text-[11.5px] tabular-nums">
                      {b.version ? `v${b.version} · ` : ''}
                      {fmtBytes(b.size)} · {fmtDateTime(b.mtimeMs)}
                    </div>
                  </div>
                  {st.canApply && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => setRollbackTarget(b)}
                      className="h-7 shrink-0 self-end px-2.5 text-xs sm:self-auto"
                    >
                      <RotateCcw className="size-3.5" strokeWidth={1.75} />
                      回滚
                    </Button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <Dialog
        open={busyPrompt !== null}
        onOpenChange={(open) => {
          if (!open) setBusyPrompt(null)
        }}
        title="当前有进行中的请求"
        description={`检测到仍有 ${busyPrompt ?? 0} 个在途 API / MCP 请求，立即重启会中断这些连接。确认强制更新并重启吗？`}
        footer={
          <>
            <Button variant="outline" onClick={() => setBusyPrompt(null)}>
              稍后再试
            </Button>
            <Button disabled={applyMut.isPending} onClick={() => handleApply(true)}>
              强制重启更新
            </Button>
          </>
        }
      />

      <Dialog
        open={rollbackTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRollbackTarget(null)
        }}
        title="确认回滚到此备份？"
        description={`将使用 ${rollbackTarget?.name ?? ''} 替换当前 dist/server.mjs 并立即重启服务。你的 .env 与 data/ 账号数据不会受影响。`}
        footer={
          <>
            <Button variant="outline" onClick={() => setRollbackTarget(null)}>
              取消
            </Button>
            <Button
              disabled={rollbackMut.isPending || !rollbackTarget}
              onClick={() => {
                if (rollbackTarget) handleRollback(rollbackTarget)
              }}
            >
              确认回滚
            </Button>
          </>
        }
      />
    </Card>
  )
}
