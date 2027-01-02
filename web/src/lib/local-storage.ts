/** 浏览器禁止存储或配额耗尽时，仅在当前页面保留未写入的选择。null 表示已清除。 */
const unsaved = new Map<string, string | null>()

export function readLocal(key: string): string | null {
  if (unsaved.has(key)) return unsaved.get(key) ?? null
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    unsaved.delete(key)
  } catch {
    // 即使原值仍可读取，也不能覆盖当前选择或恢复已清除的登录状态。
    unsaved.set(key, value)
  }
}
