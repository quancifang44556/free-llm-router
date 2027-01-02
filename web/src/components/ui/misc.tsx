import { useCallback, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react'
import { cn, providerHue } from '@/lib/utils'

export const Skeleton = ({ className, ...p }: HTMLAttributes<HTMLDivElement>) => (
  <div aria-hidden="true" className={cn('skeleton-shimmer rounded-lg', className)} {...p} />
)

/** 分段控制器（Apple HIG / Linear 内凹槽 + 平滑物理滑块）。 */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  disabled,
  className,
  ariaLabel,
}: {
  value: T
  onChange: (v: T) => void
  options: { value: T; label: ReactNode; title?: string }[]
  disabled?: boolean
  className?: string
  ariaLabel?: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const [thumb, setThumb] = useState<{ x: number; y: number; w: number; h: number; ready: boolean; animated: boolean }>({
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    ready: false,
    animated: false,
  })
  const readyRef = useRef(false)

  const measure = useCallback(
    (animate: boolean) => {
      const btn = btnRefs.current.get(value)
      if (!btn || !btn.offsetWidth) {
        setThumb((prev) => (prev.ready ? { ...prev, ready: false } : prev))
        readyRef.current = false
        return
      }
      const next = {
        x: btn.offsetLeft,
        y: btn.offsetTop,
        w: btn.offsetWidth,
        h: btn.offsetHeight,
      }
      setThumb((prev) => {
        if (prev.ready && prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h) {
          return prev
        }
        return { ...next, ready: true, animated: animate && readyRef.current }
      })
      readyRef.current = true
    },
    [value],
  )

  const optionsKey = options.map((o) => o.value).join('\0')

  useLayoutEffect(() => {
    measure(true)
  }, [measure, optionsKey])

  useLayoutEffect(() => {
    const el = wrapRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measure(false))
    ro.observe(el)
    for (const btn of btnRefs.current.values()) ro.observe(btn)
    return () => ro.disconnect()
  }, [measure, optionsKey])

  return (
    <div
      ref={wrapRef}
      aria-label={ariaLabel}
      className={cn(
        'no-scrollbar relative inline-flex h-9 max-w-full min-w-0 items-center overflow-x-auto rounded-xl bg-black/[0.05] p-1 dark:bg-white/[0.06]',
        disabled && 'opacity-70',
        className,
      )}
      role="group"
    >
      {thumb.ready && (
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute top-0 left-0 rounded-lg bg-white shadow-[0_1px_2px_rgba(0,0,0,0.07)] dark:bg-zinc-800 dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.09)]',
            thumb.animated && 'transition-[transform,width,height] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
          )}
          style={{
            width: `${thumb.w}px`,
            height: `${thumb.h}px`,
            transform: `translate3d(${thumb.x}px, ${thumb.y}px, 0)`,
          }}
        />
      )}
      {options.map((o) => {
        const active = o.value === value
        return (
          <button
            key={o.value}
            ref={(node) => {
              if (node) btnRefs.current.set(o.value, node)
              else btnRefs.current.delete(o.value)
            }}
            type="button"
            disabled={disabled}
            title={o.title}
            data-seg-active={active ? 'true' : undefined}
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={cn(
              'focus-visible:ring-ring/40 relative z-10 inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium whitespace-nowrap outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed',
              'transition-[color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.98] motion-reduce:active:scale-100',
              '[&_svg]:size-[14px] [&_svg]:shrink-0',
              active
                ? cn(
                    'text-[#1D1D1F] dark:text-[#EDEDEF]',
                    !thumb.ready && 'bg-white shadow-[0_1px_2px_rgba(0,0,0,0.06)] dark:bg-zinc-800 dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.08)]',
                  )
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

export function ProviderAvatar({ id, name, size = 'md' }: { id: string; name: string; size?: 'sm' | 'md' }) {
  const h = providerHue(id)
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-lg font-semibold select-none',
        size === 'sm' ? 'size-6 text-[11px]' : 'size-9 text-sm',
      )}
      style={{
        background: `oklch(0.62 0.14 ${h} / 0.14)`,
        color: `oklch(0.54 0.16 ${h})`,
      }}
    >
      {name
        .replace(/[^A-Za-z\u4e00-\u9fa5]/g, '')
        .slice(0, 1)
        .toUpperCase()}
    </span>
  )
}

export function Progress({
  value,
  tone = 'primary',
  className,
}: {
  value: number
  tone?: 'primary' | 'success' | 'warning' | 'danger'
  className?: string
}) {
  const bg = {
    primary: 'bg-[#0071E3] dark:bg-[#0A84FF]',
    success: 'bg-[#30D158]',
    warning: 'bg-[#FF9F0A]',
    danger: 'bg-[#FF453A]',
  }[tone]
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]', className)}>
      <div
        className={cn('h-full rounded-full transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]', bg)}
        style={{ width: `${Math.min(100, Math.max(0, value))}%` }}
      />
    </div>
  )
}

export function Empty({
  icon,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode
  title: string
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex min-w-0 flex-col items-center justify-center px-6 py-12 text-center sm:py-14', className)}>
      {icon && (
        <div className="text-muted-foreground mb-3.5 flex size-10 items-center justify-center rounded-xl border border-black/[0.06] bg-black/[0.025] shadow-[inset_0_1px_0_rgba(255,255,255,0.6)] dark:border-white/[0.08] dark:bg-white/[0.04] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] [&_svg]:size-[18px]">
          {icon}
        </div>
      )}
      <div className="text-[14px] font-medium tracking-[-0.01em]">{title}</div>
      {children && (
        <div className="text-muted-foreground mt-1 max-w-[min(100%,26rem)] min-w-0 text-[13px] leading-relaxed break-words">
          {children}
        </div>
      )}
      {action && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  )
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'text-muted-foreground inline-flex h-5 items-center justify-center rounded-[5px] border border-black/[0.08] bg-white/90 px-1.5 font-sans text-[11px] font-medium shadow-[0_1px_0_rgba(0,0,0,0.04)] dark:border-white/[0.1] dark:bg-white/[0.06]',
        className,
      )}
    >
      {children}
    </kbd>
  )
}
