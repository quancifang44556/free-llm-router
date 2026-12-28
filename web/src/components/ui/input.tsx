import { forwardRef, type InputHTMLAttributes, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react'
import { cn } from '@/lib/utils'

const base =
  'border-input bg-card placeholder:text-muted-foreground/70 w-full min-w-0 max-w-full rounded-md border px-3 shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-ring/30 focus-visible:ring-[3px] disabled:opacity-50'

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...p }, ref) => (
  <input ref={ref} className={cn(base, 'h-9', className)} {...p} />
))
Input.displayName = 'Input'

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...p }, ref) => (
  <textarea ref={ref} className={cn(base, 'min-h-28 py-2 font-mono text-xs', className)} {...p} />
))
Textarea.displayName = 'Textarea'

export function Label({ children, hint, htmlFor }: { children: string; hint?: string; htmlFor?: string }) {
  return (
    <label
      htmlFor={htmlFor}
      className="mb-1.5 flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[13px] font-medium"
    >
      <span className="min-w-0 break-words">{children}</span>
      {hint && <span className="text-muted-foreground text-xs font-normal break-words">{hint}</span>}
    </label>
  )
}
/** 原生下拉（可访问性与移动端体验都最好），样式与 Input 对齐。 */
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...p }, ref) => (
  <select ref={ref} className={cn(base, 'h-9 cursor-pointer px-2.5', className)} {...p} />
))
Select.displayName = 'Select'

/** 开关（role=switch）。 */
export function Switch({
  id,
  name,
  checked,
  onCheckedChange,
  disabled,
  label,
  className,
}: {
  id?: string
  name?: string
  checked: boolean
  onCheckedChange: (v: boolean) => void
  disabled?: boolean
  label: string
  className?: string
}) {
  return (
    <button
      id={id}
      name={name}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'focus-visible:ring-ring/40 relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-primary' : 'bg-input',
        className,
      )}
    >
      <span
        className={cn(
          'bg-card pointer-events-none block size-4 rounded-full shadow-sm transition-transform',
          checked ? 'translate-x-[18px]' : 'translate-x-0.5',
        )}
      />
    </button>
  )
}
