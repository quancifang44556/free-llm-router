import { AlertCircle, ArrowRight, Eye, EyeOff, Loader2, Moon, Route, ShieldCheck, Sun } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input, Label } from '@/components/ui/input'
import { api, ApiError, auth } from '@/lib/api'
import { useTheme } from '@/lib/theme'
import { cn } from '@/lib/utils'

export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [key, setKey] = useState('')
  const [show, setShow] = useState(false)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [shakeTick, setShakeTick] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const fieldBoxRef = useRef<HTMLDivElement>(null)
  const { resolved, setTheme } = useTheme()

  const hasEdgeSpaces = key.length > 0 && key.trim() !== key && key.trim().length > 0

  useEffect(() => {
    // 仅在精准指针桌面端温和聚焦，避免移动端自动弹出软键盘遮挡门面
    if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches) {
      inputRef.current?.focus()
    }
  }, [])

  const triggerError = (message: string) => {
    setErr(message)
    setShakeTick((n) => n + 1)
  }

  // 通过 ref 重启 CSS 动画而不销毁重建 input：避免移动端键盘因输入框失焦卸载而收起
  useEffect(() => {
    if (shakeTick === 0) return
    const box = fieldBoxRef.current
    if (box) {
      box.classList.remove('field-shake')
      void box.offsetWidth
      box.classList.add('field-shake')
    }
    inputRef.current?.focus()
  }, [shakeTick])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const trimmed = key.trim()
    if (!trimmed) {
      triggerError('请输入部署时配置的 API_KEY 主密钥')
      return
    }
    setBusy(true)
    setErr('')
    try {
      await api('/admin/pool?realm=cn', { key: trimmed })
      auth.set(trimmed)
      onLogin()
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        triggerError('口令不正确，请核对部署环境中的 API_KEY 后重试')
      } else {
        const msg = e instanceof Error ? e.message : String(e)
        triggerError(`无法连接网关：${msg}。请检查服务运行状态与网络连接`)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="relative flex min-h-dvh w-full flex-col items-center justify-center overflow-hidden bg-[#F5F5F7] px-4 py-6 text-[#1D1D1F] sm:py-10 dark:bg-[#09090B] dark:text-[#EDEDEF]">
      {/* Vercel / Linear 风格精密点阵底纹（随径向遮罩边缘自然消散） */}
      <div aria-hidden="true" className="login-dot-grid pointer-events-none absolute inset-0" />
      {/* 克制顶部环境光晕（纯装饰，不响应指针） */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-[440px] bg-[radial-gradient(ellipse_58%_50%_at_50%_-8%,rgba(0,113,227,0.11),transparent)] dark:bg-[radial-gradient(ellipse_58%_50%_at_50%_-8%,rgba(10,132,255,0.18),transparent)]"
      />

      {/* 右上角轻量主题切换，方便未登录态预览浅/深色 */}
      <button
        type="button"
        onClick={() => setTheme(resolved === 'dark' ? 'light' : 'dark')}
        aria-label={resolved === 'dark' ? '切换为浅色主题' : '切换为深色主题'}
        title={resolved === 'dark' ? '切换为浅色主题' : '切换为深色主题'}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 fixed top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] z-20 inline-flex size-9 cursor-pointer items-center justify-center rounded-lg border border-black/[0.06] bg-white/75 backdrop-blur-md transition-[background-color,color,border-color,transform] duration-150 outline-none hover:bg-white focus-visible:ring-[3px] active:scale-[0.98] dark:border-white/[0.08] dark:bg-[#141418]/75 dark:hover:bg-[#1C1C22]"
      >
        {resolved === 'dark' ? <Sun className="size-4" strokeWidth={1.75} /> : <Moon className="size-4" strokeWidth={1.75} />}
      </button>

      <div className="relative z-10 w-full max-w-[424px] min-w-0">
        <div className="relative min-w-0 overflow-hidden rounded-2xl border border-black/[0.07] bg-white/92 p-5 shadow-[0_12px_36px_rgba(0,0,0,0.055),0_1px_2px_rgba(0,0,0,0.03)] backdrop-blur-xl sm:p-8 dark:border-white/[0.09] dark:bg-[#121215]/92 dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.08),0_22px_52px_rgba(0,0,0,0.62)]">
          {/* 顶部 1px 极细水平微光高光线 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-[linear-gradient(90deg,transparent,rgba(0,113,227,0.35),transparent)] dark:bg-[linear-gradient(90deg,transparent,rgba(10,132,255,0.5),transparent)]"
          />

          <div className="flex min-w-0 items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[#0071E3] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_2px_8px_rgba(0,113,227,0.28)] dark:bg-[#0A84FF]">
                <Route className="size-[18px]" strokeWidth={1.75} />
              </div>
              <div className="min-w-0">
                <div className="truncate text-[14.5px] font-semibold tracking-[-0.015em]">free-llm-router</div>
                <div className="text-muted-foreground truncate text-xs">多供应商账号池智能路由网关</div>
              </div>
            </div>
            <Badge tone="neutral" className="shrink-0 font-sans tabular-nums">
              v{__APP_VERSION__}
            </Badge>
          </div>

          <div className="mt-6">
            <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.02em]">登录管理控制台</h1>
            <p className="text-muted-foreground mt-1.5 text-[13px] leading-relaxed break-words">
              输入部署时配置的 <code className="bg-muted rounded px-1 py-0.5 font-mono text-xs">API_KEY</code> 主密钥以管理账号池与路由规则。
            </p>
          </div>

          <form onSubmit={submit} className="mt-5 sm:mt-6" noValidate>
            <div>
              <Label htmlFor="key" hint="管理面鉴权口令">
                主密钥
              </Label>
              <div ref={fieldBoxRef} className="relative">
                {/* 移动端字号 >= 16px (text-base) 防止 iOS Safari 点击聚焦时强制放大视口 */}
                <Input
                  ref={inputRef}
                  id="key"
                  name="password"
                  type={show ? 'text' : 'password'}
                  autoComplete="current-password"
                  spellCheck={false}
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value)
                    if (err) setErr('')
                  }}
                  className={cn(
                    'h-11 pr-10 font-mono text-base transition-[border-color,box-shadow] sm:h-10 sm:text-[13px]',
                    err && 'border-danger/60 focus-visible:border-danger focus-visible:ring-danger/25',
                  )}
                  placeholder="输入 API_KEY…"
                  aria-required="true"
                  aria-invalid={err ? true : undefined}
                  aria-describedby={err ? 'login-key-error' : hasEdgeSpaces ? 'login-key-trim' : 'login-key-hint'}
                />
                <button
                  type="button"
                  onClick={() => setShow((v) => !v)}
                  className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/40 absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-md p-1.5 transition-colors outline-none focus-visible:ring-[3px]"
                  aria-label={show ? '隐藏主密钥' : '显示主密钥'}
                >
                  {show ? <EyeOff className="size-4" strokeWidth={1.75} /> : <Eye className="size-4" strokeWidth={1.75} />}
                </button>
              </div>

              {err ? (
                <div
                  id="login-key-error"
                  role="alert"
                  aria-live="polite"
                  className="border-danger/25 bg-danger/[0.06] text-danger mt-2.5 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed"
                >
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{err}</span>
                </div>
              ) : hasEdgeSpaces ? (
                <p id="login-key-trim" aria-live="polite" className="mt-2 text-xs leading-relaxed text-[#9A4E00] dark:text-[#FF9F0A]">
                  检测到首尾空白字符，提交时将自动清理。
                </p>
              ) : (
                <p id="login-key-hint" className="text-muted-foreground mt-2 text-xs leading-relaxed">
                  支持 OpenAI 与 Anthropic 双协议统一调度、冷却熔断与每日任务自动化。
                </p>
              )}
            </div>

            <Button type="submit" className="mt-5 h-11 w-full sm:h-10" disabled={busy}>
              {busy ? (
                <>
                  <Loader2 className="animate-spin" strokeWidth={1.75} /> 验证中…
                </>
              ) : (
                <>
                  进入控制台 <ArrowRight strokeWidth={1.75} />
                </>
              )}
            </Button>
          </form>

          <div className="text-muted-foreground mt-5 space-y-2 border-t pt-4 text-xs leading-relaxed sm:mt-6">
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span>Cloudflare 部署</span>
              <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-[11px] break-all">wrangler secret put API_KEY</code>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span>Node / 本地版</span>
              <code className="bg-muted rounded px-1.5 py-0.5 font-mono text-[11px] break-all">环境变量 API_KEY</code>
            </div>
            <div className="text-muted-foreground flex items-start gap-1.5 pt-1 text-xs">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-[#30D158]" strokeWidth={1.75} />
              <span>口令仅保存在当前浏览器本地存储，不使用 Cookie。</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
