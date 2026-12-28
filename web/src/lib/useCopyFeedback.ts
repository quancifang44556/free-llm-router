import { useEffect, useState } from 'react'

/** 重复复制同一项也重新计时。仅在复制成功、组件仍挂载时启动计时器。 */
export function useCopyFeedback<T>(idle: T, duration = 1800) {
  const [last, setLast] = useState<{ value: T } | null>(null)
  useEffect(() => {
    if (!last) return
    const timer = window.setTimeout(() => setLast(null), duration)
    return () => window.clearTimeout(timer)
  }, [last, duration])

  return [last ? last.value : idle, (value: T) => setLast({ value })] as const
}
