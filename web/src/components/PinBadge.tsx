import { Pin, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import type { PinMode } from '@/lib/types'
import { cn } from '@/lib/utils'

export const PIN_META: Record<PinMode, { label: string; short: string; hint: string }> = {
  only: {
    label: '只用它',
    short: '只用它',
    hint: '该供应商的请求只走这个账号；它不可用时直接报错，不换号',
  },
  prefer: {
    label: '优先用它',
    short: '优先',
    hint: '该供应商的请求优先走这个账号；它不可用时自动换号',
  },
}

/** 「已指定」小徽章（账号名旁边），支持可选的一键 × 取消指定。 */
export function PinBadge({
  mode,
  className,
  onClear,
  clearing,
}: {
  mode: PinMode
  className?: string
  onClear?: () => void
  clearing?: boolean
}) {
  return (
    <Badge
      tone="info"
      className={cn('h-[18px] gap-1 px-1.5 text-[11px]', onClear && 'pr-1', className)}
      title={PIN_META[mode].hint}
    >
      <Pin className="size-3.5 shrink-0" strokeWidth={1.75} />
      <span>{PIN_META[mode].short}</span>
      {onClear && (
        <button
          type="button"
          disabled={clearing}
          onClick={(e) => {
            e.stopPropagation()
            onClear()
          }}
          aria-label="取消指定"
          title="点击取消指定，恢复自动选号"
          className="ml-0.5 -mr-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full p-0.5 transition hover:bg-black/10 disabled:opacity-50 dark:hover:bg-white/15"
        >
          <X className="size-2.5" strokeWidth={2} />
        </button>
      )}
    </Badge>
  )
}
