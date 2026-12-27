import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

export function PageHeader({
  title,
  description,
  actions,
  className,
}: {
  title: string
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'mb-5 flex min-w-0 flex-col gap-3 md:mb-6 md:flex-row md:items-start md:justify-between md:gap-4',
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.02em] break-words sm:text-[22px]">{title}</h1>
        {description && (
          <p className="text-muted-foreground mt-1 text-[13px] leading-relaxed break-words sm:text-[13.5px]">{description}</p>
        )}
      </div>
      {actions && (
        <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2 md:justify-end md:pt-0.5">
          {actions}
        </div>
      )}
    </div>
  )
}
