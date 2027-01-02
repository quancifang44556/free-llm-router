import type { HTMLAttributes, ReactNode, TdHTMLAttributes, ThHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

export const Table = ({
  className,
  containerClassName,
  ...p
}: HTMLAttributes<HTMLTableElement> & { containerClassName?: string }) => (
  <div className={cn('w-full max-w-full min-w-0 overflow-x-auto overscroll-x-contain', containerClassName)}>
    <table className={cn('w-full border-collapse text-[13px]', className)} {...p} />
  </div>
)

export const THead = ({
  className,
  sticky,
  ...p
}: HTMLAttributes<HTMLTableSectionElement> & { sticky?: boolean }) => (
  <thead
    className={cn(
      'bg-black/[0.025] text-muted-foreground border-y text-xs dark:bg-white/[0.03]',
      sticky && 'sticky top-0 z-10 bg-[#FAFAFC]/95 backdrop-blur-md dark:bg-[#141418]/95',
      className,
    )}
    {...p}
  />
)

export const TR = ({ className, ...p }: HTMLAttributes<HTMLTableRowElement>) => (
  <tr className={cn('hover:bg-black/[0.025] border-b transition-colors last:border-b-0 dark:hover:bg-white/[0.03]', className)} {...p} />
)

export const TH = ({ className, ...p }: ThHTMLAttributes<HTMLTableCellElement>) => (
  <th className={cn('h-9 px-4 text-left text-xs font-medium whitespace-nowrap first:pl-5 last:pr-5', className)} {...p} />
)

export const TD = ({ className, ...p }: TdHTMLAttributes<HTMLTableCellElement>) => (
  <td className={cn('h-11 px-4 py-2.5 align-middle whitespace-nowrap first:pl-5 last:pr-5', className)} {...p} />
)

export interface TableSkeletonColumn {
  header?: ReactNode
  align?: 'left' | 'right'
  className?: string
  cellClassName?: string
  lines?: 1 | 2
  skeletonWidth?: string
  secondaryWidth?: string
  barClassName?: string
}

/** 等高列对齐表格骨架屏：保持真实表头与响应式断点显隐一致，消除加载 CLS 跳动。 */
export function TableSkeleton({
  columns,
  rows = 6,
  sticky,
  hideHeader,
  headerClassName,
  containerClassName,
}: {
  columns: TableSkeletonColumn[]
  rows?: number
  sticky?: boolean
  hideHeader?: boolean
  headerClassName?: string
  containerClassName?: string
}) {
  return (
    <div aria-busy="true" aria-label="列表数据加载中…">
      <Table containerClassName={containerClassName}>
        {!hideHeader && (
          <THead sticky={sticky} className={headerClassName}>
            <tr>
              {columns.map((col, idx) => (
                <TH key={idx} className={cn(col.align === 'right' && 'text-right', col.className)}>
                  {col.header ?? null}
                </TH>
              ))}
            </tr>
          </THead>
        )}
        <tbody>
          {Array.from({ length: rows }, (_, rIdx) => (
            <tr key={rIdx} className="border-b last:border-b-0">
              {columns.map((col, cIdx) => {
                const isTwoLine = col.lines === 2
                return (
                  <TD
                    key={cIdx}
                    className={cn(
                      isTwoLine ? 'h-[56px]' : 'h-11',
                      col.align === 'right' && 'text-right',
                      col.className,
                      col.cellClassName,
                    )}
                  >
                    <div
                      className={cn(
                        'flex flex-col gap-1.5',
                        col.align === 'right' ? 'items-end' : 'items-start',
                      )}
                    >
                      <div
                        aria-hidden="true"
                        className={cn(
                          'skeleton-shimmer h-3.5 rounded-md',
                          col.skeletonWidth ?? 'w-20',
                          col.barClassName,
                        )}
                      />
                      {isTwoLine && (
                        <div
                          aria-hidden="true"
                          className={cn(
                            'skeleton-shimmer h-2.5 rounded-md opacity-80',
                            col.secondaryWidth ?? 'w-28',
                          )}
                        />
                      )}
                    </div>
                  </TD>
                )
              })}
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  )
}
