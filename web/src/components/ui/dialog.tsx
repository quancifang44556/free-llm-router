import * as D from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

const overlay = 'radix-overlay fixed inset-0 z-50 bg-black/35 backdrop-blur-[3px]'

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  footer?: ReactNode
  className?: string
}

/** 居中对话框（表单、确认，毛玻璃浮层，兼容手机软键盘动态视口与安全区）。 */
export function Dialog({ open, onOpenChange, title, description, children, footer, className }: Props) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className={overlay} />
        <D.Content
          className={cn(
            'radix-dialog glass-surface fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-1.5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-[calc(100vw-1.25rem)] max-w-lg min-w-0 -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white/88 shadow-[0_24px_48px_rgba(0,0,0,0.16)] outline-none sm:max-h-[calc(100dvh-2.5rem)] sm:w-[calc(100vw-2rem)] dark:border-white/[0.09] dark:bg-[#121215]/88 dark:shadow-[0_24px_56px_rgba(0,0,0,0.6),inset_0_1px_0_0_rgba(255,255,255,0.08)]',
            className,
          )}
        >
          <div className="flex min-w-0 shrink-0 items-start justify-between gap-3 px-4 pt-4 sm:gap-4 sm:px-6 sm:pt-5">
            <div className="min-w-0 flex-1">
              <D.Title className="text-[15.5px] font-semibold tracking-[-0.01em] break-words sm:text-[16px]">
                {title}
              </D.Title>
              {description ? (
                <D.Description className="text-muted-foreground mt-1 text-[12.5px] leading-relaxed break-words sm:text-[13px]">
                  {description}
                </D.Description>
              ) : (
                <D.Description className="sr-only">{String(title)}</D.Description>
              )}
            </div>
            <D.Close
              className="text-muted-foreground focus-visible:ring-ring/40 -mt-0.5 -mr-1.5 inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors outline-none hover:bg-black/[0.05] hover:text-foreground focus-visible:ring-[3px] dark:hover:bg-white/[0.08]"
              aria-label="关闭"
            >
              <X className="size-4" strokeWidth={1.75} />
            </D.Close>
          </div>
          {children ? (
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3.5 sm:px-6 sm:py-4">
              {children}
            </div>
          ) : (
            <div className="h-4 shrink-0" />
          )}
          {footer && (
            <div className="flex min-w-0 shrink-0 flex-wrap justify-end gap-2 border-t border-black/[0.06] bg-black/[0.025] px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-3 dark:border-white/[0.07] dark:bg-white/[0.03]">
              {footer}
            </div>
          )}
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

/** 抽屉浮层（供应商详情、日志诊断、手机端导航，严格贴合 100vw 与安全区内边距）。 */
export function Sheet({
  open,
  onOpenChange,
  title,
  description,
  children,
  side = 'right',
  className,
}: Omit<Props, 'footer'> & { side?: 'left' | 'right' }) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className={overlay} />
        <D.Content
          className={cn(
            'glass-surface fixed inset-y-0 z-50 flex h-dvh max-h-dvh max-w-[100vw] min-w-0 flex-col overflow-hidden bg-white/88 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-[0_24px_56px_rgba(0,0,0,0.2)] outline-none dark:bg-[#121215]/88 dark:shadow-[0_24px_64px_rgba(0,0,0,0.65),inset_0_1px_0_0_rgba(255,255,255,0.07)]',
            side === 'right'
              ? 'radix-sheet-right right-0 w-full border-l border-black/[0.07] pr-[env(safe-area-inset-right)] sm:w-[min(92vw,560px)] lg:w-[min(56vw,760px)] xl:max-w-[860px] dark:border-white/[0.08]'
              : 'radix-sheet-left left-0 w-[min(18rem,calc(100vw-3rem))] border-r border-black/[0.07] pl-[env(safe-area-inset-left)] sm:w-72 dark:border-white/[0.08]',
            className,
          )}
        >
          <D.Title className="sr-only">{typeof title === 'string' ? title : '面板'}</D.Title>
          <D.Description className="sr-only">{typeof description === 'string' ? description : ''}</D.Description>
          <D.Close
            className="text-muted-foreground focus-visible:ring-ring/40 absolute top-[max(0.75rem,env(safe-area-inset-top))] right-[max(0.75rem,env(safe-area-inset-right))] z-10 inline-flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors outline-none hover:bg-black/[0.05] hover:text-foreground focus-visible:ring-[3px] dark:hover:bg-white/[0.08]"
            aria-label="关闭"
          >
            <X className="size-4" strokeWidth={1.75} />
          </D.Close>
          {children}
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}
