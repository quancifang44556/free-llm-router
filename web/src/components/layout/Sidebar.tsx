import { BookOpen, Coins, LogOut, Route } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Skeleton } from '@/components/ui/misc'
import { useAccounts, usePool } from '@/lib/queries'
import { effectiveAvailableCredits, effectiveExpiringCredits, isStandardCreditAccount } from '@/lib/status'
import { useUpdateStatus } from '@/lib/update'
import type { View, ViewTarget } from '@/lib/router'
import { cn, fmtCompact, fmtInt } from '@/lib/utils'
import { NAV } from './nav'

export function Sidebar({ view, onNavigate, onLogout }: { view: View; onNavigate: (target: ViewTarget) => void; onLogout: () => void }) {
  const pool = usePool()
  const accounts = useAccounts()
  const updateQ = useUpdateStatus(true)
  const c = pool.data

  const navRef = useRef<HTMLElement>(null)
  const itemRefs = useRef<Map<View, HTMLButtonElement>>(new Map())
  const readyRef = useRef(false)
  const [indicator, setIndicator] = useState<{ y: number; h: number; x: number; w: number; ready: boolean; animated: boolean }>({
    y: 0,
    h: 0,
    x: 0,
    w: 0,
    ready: false,
    animated: false,
  })

  const measureIndicator = useCallback(
    (animate: boolean) => {
      const nav = navRef.current
      const btn = itemRefs.current.get(view)
      if (!nav || !btn || !btn.offsetHeight) {
        readyRef.current = false
        setIndicator((prev) => (prev.ready ? { ...prev, ready: false } : prev))
        return
      }
      const next = {
        y: btn.offsetTop,
        h: btn.offsetHeight,
        x: btn.offsetLeft,
        w: btn.offsetWidth,
      }
      setIndicator((prev) => {
        if (prev.ready && prev.y === next.y && prev.h === next.h && prev.x === next.x && prev.w === next.w) {
          return prev
        }
        return { ...next, ready: true, animated: animate && readyRef.current }
      })
      readyRef.current = true
    },
    [view],
  )

  useLayoutEffect(() => {
    measureIndicator(true)
  }, [measureIndicator])

  useLayoutEffect(() => {
    const nav = navRef.current
    if (!nav || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measureIndicator(false))
    ro.observe(nav)
    return () => ro.disconnect()
  }, [measureIndicator])

  const activeAccounts = (accounts.data ?? []).filter(
    (a) => !a.disabled && !a.needsRelogin && isStandardCreditAccount(a),
  )
  const now = Date.now()
  const totalCredits = activeAccounts.reduce((s, a) => s + effectiveAvailableCredits(a, now), 0)
  const expiringCredits = activeAccounts.reduce((s, a) => s + effectiveExpiringCredits(a, now), 0)

  const statusDot =
    !c || c.total === 0
      ? 'bg-muted-foreground/60'
      : c.healthy > 0
        ? 'bg-[#30D158]'
        : 'bg-[#FF9F0A]'

  const issueCount = c ? c.cooling + c.disabled : 0

  return (
    <div className="flex h-full min-w-0 flex-col select-none">
      <div className="flex h-14 shrink-0 items-center gap-2.5 border-b border-black/[0.05] pl-4 pr-12 lg:pr-4 dark:border-white/[0.06]">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-[#0071E3] text-white shadow-[0_2px_6px_rgba(0,113,227,0.28),inset_0_1px_0_rgba(255,255,255,0.22)] dark:bg-[#0A84FF]">
          <Route className="size-4" strokeWidth={1.75} />
        </div>
        <div className="min-w-0 leading-tight">
          <div className="truncate text-[13.5px] font-semibold tracking-[-0.01em]">free-llm-router</div>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground truncate font-sans text-[11px] tabular-nums">控制台 · v{__APP_VERSION__}</span>
            {updateQ.data?.updateAvailable && (
              <button
                type="button"
                onClick={() => onNavigate('config?group=status')}
                className="focus-visible:ring-ring/40 shrink-0 cursor-pointer rounded-full bg-[#0071E3]/12 px-1.5 py-px text-[10px] font-medium text-[#0071E3] transition-colors outline-none hover:bg-[#0071E3]/20 focus-visible:ring-[3px] dark:bg-[#0A84FF]/20 dark:text-[#409CFF]"
                title={updateQ.data.latest ? `发现新版本 v${updateQ.data.latest.version}` : '发现新版本'}
              >
                有新版
              </button>
            )}
          </div>
        </div>
      </div>

      <nav ref={navRef} className="no-scrollbar relative flex-1 space-y-5 overflow-y-auto px-3 py-4" aria-label="主导航">
        {indicator.ready && (
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute top-0 left-0 rounded-lg bg-[#0071E3]/[0.09] dark:bg-[#0A84FF]/[0.15]',
              indicator.animated && 'transition-[transform,height,width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
            )}
            style={{
              width: `${indicator.w}px`,
              height: `${indicator.h}px`,
              transform: `translate3d(${indicator.x}px, ${indicator.y}px, 0)`,
            }}
          >
            <span className="absolute top-1/2 left-0 h-4 w-[2.5px] -translate-y-1/2 rounded-full bg-[#0071E3] dark:bg-[#0A84FF]" />
          </div>
        )}
        {NAV.map((g) => (
          <div key={g.group}>
            <div className="text-muted-foreground/75 mb-1.5 px-2.5 text-[11px] font-medium tracking-wider">{g.group}</div>
            <div className="space-y-0.5">
              {g.items.map((it) => {
                const active = it.view === view
                return (
                  <button
                    key={it.view}
                    ref={(node) => {
                      if (node) itemRefs.current.set(it.view, node)
                      else itemRefs.current.delete(it.view)
                    }}
                    type="button"
                    onClick={() => onNavigate(it.view)}
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'focus-visible:ring-ring/40 relative z-10 flex h-9.5 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[13.5px] outline-none focus-visible:ring-[3px] lg:h-8.5 lg:text-[13px]',
                      'transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.98] motion-reduce:active:scale-100',
                      active
                        ? cn(
                            'text-[#0071E3] font-medium dark:text-[#409CFF]',
                            !indicator.ready && 'bg-[#0071E3]/[0.09] dark:bg-[#0A84FF]/[0.15]',
                          )
                        : 'text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.05]',
                    )}
                  >
                    <it.icon className="size-[15px] shrink-0" strokeWidth={1.75} />
                    <span className="truncate">{it.label}</span>
                    {it.view === 'providers' && issueCount > 0 && (
                      <span className="ml-auto shrink-0 rounded-full bg-[#FF9F0A]/15 px-1.5 font-sans text-[11px] font-medium text-[#B25E00] tabular-nums dark:bg-[#FF9F0A]/18 dark:text-[#FF9F0A]">
                        {issueCount}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="shrink-0 space-y-2 border-t border-black/[0.05] p-3 dark:border-white/[0.06]">
        <div className="min-w-0 rounded-xl border border-black/[0.06] bg-white p-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.02)] dark:border-white/[0.07] dark:bg-[#121215] dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)]">
          <div className="flex min-w-0 items-center justify-between gap-2 text-[12px]">
            <span className="flex min-w-0 items-center gap-2 font-medium">
              <span className="relative flex size-1.5 shrink-0">
                {c && c.healthy > 0 && (
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-[#30D158] opacity-45 motion-reduce:hidden" />
                )}
                <span className={cn('relative inline-flex w-1.5 h-1.5 rounded-full', statusDot)} />
              </span>
              <span className="truncate">网关运行中</span>
            </span>
            {c ? (
              <span className="text-muted-foreground shrink-0 font-sans text-[11.5px] font-medium tabular-nums">
                {c.healthy}/{c.total} 可用
              </span>
            ) : (
              <Skeleton className="h-3.5 w-14 rounded-md" />
            )}
          </div>

          <div className="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-black/[0.05] pt-2 text-[11.5px] dark:border-white/[0.06]">
            <span className="text-muted-foreground inline-flex min-w-0 items-center gap-1.5">
              <Coins className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="truncate">可用积分</span>
            </span>
            {accounts.data ? (
              <span
                className="font-sans font-semibold tracking-tight tabular-nums"
                title={`合计 ${fmtInt(totalCredits)} 积分`}
              >
                {fmtCompact(totalCredits)}
                {expiringCredits > 0 && (
                  <span className="ml-1 font-normal text-[#B25E00] dark:text-[#FF9F0A]" title={`含临期 ${fmtInt(expiringCredits)} 积分`}>
                    (临期 {fmtCompact(expiringCredits)})
                  </span>
                )}
              </span>
            ) : (
              <Skeleton className="h-3.5 w-12 rounded-md" />
            )}
          </div>
        </div>

        <div className="space-y-0.5">
          <a
            href="https://github.com/NandaNg314/free-llm-router#readme"
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground focus-visible:ring-ring/40 flex h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[12.5px] transition-colors outline-none hover:bg-black/[0.04] hover:text-foreground focus-visible:ring-[3px] sm:hidden dark:hover:bg-white/[0.06]"
          >
            <BookOpen className="size-[15px] shrink-0" strokeWidth={1.75} />
            <span className="truncate">项目文档</span>
          </a>
          <button
            type="button"
            onClick={onLogout}
            className="text-muted-foreground focus-visible:ring-ring/40 flex h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[12.5px] transition-colors outline-none hover:bg-black/[0.04] hover:text-foreground focus-visible:ring-[3px] lg:h-8.5 dark:hover:bg-white/[0.06]"
          >
            <LogOut className="size-[15px] shrink-0" strokeWidth={1.75} />
            <span className="truncate">退出登录</span>
          </button>
        </div>
      </div>
    </div>
  )
}
