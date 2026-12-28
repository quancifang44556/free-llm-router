import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Check, ChevronDown, Menu as MenuIcon, Monitor, Moon, RefreshCw, Route, Search, Sun } from 'lucide-react'
import { Button, buttonClass } from '@/components/ui/button'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/menu'
import { Kbd } from '@/components/ui/misc'
import { useRoutingConfig, useSaveRouting, type Strategy } from '@/lib/config'
import { useTheme, type Theme } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { NavItem } from './nav'

const THEMES: { value: Theme; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
]

const STRATEGIES: { value: Strategy; label: string; shortLabel: string; hint: string }[] = [
  { value: 'expiry', label: '临期优先', shortLabel: '临期', hint: '最早过期积分先消耗' },
  { value: 'roundrobin', label: '轮询', shortLabel: '轮询', hint: '按最久未用依次轮换' },
  { value: 'random', label: '均衡', shortLabel: '均衡', hint: '按积分权重均衡分流' },
  { value: 'pace', label: '速率平滑', shortLabel: '速率', hint: '按剩余小时数均匀消化额度' },
  { value: 'ceiling', label: '上限保留', shortLabel: '上限', hint: '单号消耗达上限时排后留余量' },
]

export function Topbar({
  item,
  onOpenNav,
  onOpenCommandPalette,
}: {
  item: NavItem
  onOpenNav: () => void
  onOpenCommandPalette: () => void
}) {
  const qc = useQueryClient()
  const fetching = useIsFetching() > 0
  const { theme, resolved, setTheme } = useTheme()
  const routing = useRoutingConfig()
  const saveRouting = useSaveRouting()

  const currentStrategy: Strategy = routing.data?.strategy ?? 'expiry'
  const currentStrategyMeta = STRATEGIES.find((s) => s.value === currentStrategy) ?? STRATEGIES[0]!

  const switchStrategy = (next: Strategy) => {
    if (next === currentStrategy || saveRouting.isPending) return
    saveRouting.mutate(routing.data ? { ...routing.data, strategy: next } : { strategy: next })
  }

  return (
    <header className="glass-surface sticky top-0 z-30 w-full min-w-0 border-b border-black/[0.06] bg-white/80 pt-[env(safe-area-inset-top)] dark:border-white/[0.07] dark:bg-[#121215]/82">
      <div className="flex h-14 min-w-0 items-center gap-1.5 px-3 sm:gap-3 sm:px-5 lg:px-8">
        <Button
          variant="ghost"
          size="icon"
          className="-ml-1.5 size-9 shrink-0 lg:hidden"
          onClick={onOpenNav}
          aria-label="打开导航"
        >
          <MenuIcon strokeWidth={1.75} />
        </Button>

        <div className="flex min-w-0 flex-1 items-center gap-2 text-[13.5px]">
          <span className="text-muted-foreground hidden shrink-0 md:inline">控制台</span>
          <span className="text-muted-foreground/50 hidden shrink-0 md:inline">/</span>
          <span className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.01em] sm:text-[13.5px]">
            {item.label}
          </span>
        </div>

        <div className="flex min-w-0 shrink-0 items-center gap-1 sm:gap-2">
          {/* 平板/桌面端 ⌘K 搜索胶囊 */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label="打开全局命令面板 (Ctrl+K)"
            className="text-muted-foreground hidden h-8 w-40 min-w-0 cursor-pointer items-center gap-2 rounded-lg border border-black/[0.07] bg-black/[0.03] px-2.5 text-xs transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-black/[0.12] hover:bg-black/[0.05] hover:text-foreground active:scale-[0.98] motion-reduce:active:scale-100 sm:inline-flex md:w-48 lg:w-60 dark:border-white/[0.08] dark:bg-white/[0.04] dark:hover:border-white/[0.14] dark:hover:bg-white/[0.07]"
          >
            <Search className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 flex-1 truncate text-left">搜索跳转或模型…</span>
            <Kbd className="h-[18px] shrink-0 px-1 text-[10.5px]">⌘K</Kbd>
          </button>

          {/* 手机端放大镜触发按钮（36px 舒适触控热区） */}
          <Button
            variant="ghost"
            size="icon"
            className="size-9 sm:hidden"
            onClick={onOpenCommandPalette}
            aria-label="打开全局命令面板"
            title="搜索跳转或模型 (Ctrl+K)"
          >
            <Search strokeWidth={1.75} />
          </Button>

          {/* 宽屏桌面端路由策略快捷切换分段控制器 */}
          <div
            className="hidden h-8 items-center rounded-xl bg-black/[0.05] p-1 xl:inline-flex dark:bg-white/[0.06]"
            role="group"
            aria-label="路由策略快捷切换"
          >
            {STRATEGIES.map((s) => {
              const active = s.value === currentStrategy
              return (
                <button
                  key={s.value}
                  type="button"
                  disabled={!routing.data || saveRouting.isPending}
                  onClick={() => switchStrategy(s.value)}
                  aria-pressed={active}
                  title={`路由策略：${s.label}（${s.hint}）`}
                  className={cn(
                    'h-6 cursor-pointer rounded-lg px-2.5 text-xs font-medium whitespace-nowrap transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.98] motion-reduce:active:scale-100 disabled:opacity-60',
                    active
                      ? 'bg-white text-[#1D1D1F] shadow-[0_1px_2px_rgba(0,0,0,0.06)] dark:bg-zinc-800 dark:text-[#EDEDEF] dark:shadow-[inset_0_1px_0_0_rgba(255,255,255,0.08)]'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {s.label}
                </button>
              )
            })}
          </div>

          {/* 窄屏/中屏紧凑路由策略下拉胶囊（390px 舒适热区且零横向溢出） */}
          <Menu>
            <MenuTrigger asChild>
              <button
                type="button"
                aria-label="切换路由策略"
                title={`当前路由策略：${currentStrategyMeta.label}`}
                className="text-muted-foreground inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-black/[0.07] bg-black/[0.03] px-2.5 text-xs font-medium transition-all duration-150 hover:bg-black/[0.06] hover:text-foreground active:scale-[0.98] motion-reduce:active:scale-100 sm:h-8 sm:px-2 xl:hidden dark:border-white/[0.08] dark:bg-white/[0.04] dark:hover:bg-white/[0.08]"
              >
                <Route className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span>{currentStrategyMeta.shortLabel}</span>
                <ChevronDown className="size-3.5 shrink-0 opacity-60" strokeWidth={1.75} />
              </button>
            </MenuTrigger>
            <MenuContent align="end" className="w-52">
              <MenuLabel>路由策略快捷切换</MenuLabel>
              <MenuSeparator />
              {STRATEGIES.map((s) => (
                <MenuItem key={s.value} active={s.value === currentStrategy} onSelect={() => switchStrategy(s.value)}>
                  <div className="min-w-0 flex-1 py-0.5">
                    <div className="text-[13px] leading-tight">{s.label}</div>
                    <div className="text-muted-foreground mt-0.5 text-[11px] font-normal">{s.hint}</div>
                  </div>
                  {s.value === currentStrategy && <Check className="ml-auto shrink-0" strokeWidth={1.75} />}
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-9 sm:size-8"
              aria-label="刷新数据"
              title="刷新数据"
              onClick={() => qc.invalidateQueries()}
            >
              <RefreshCw className={cn(fetching && 'animate-spin')} strokeWidth={1.75} />
            </Button>
            <Menu>
              <MenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" className="size-9 sm:size-8" aria-label="切换主题" title="切换主题">
                  {resolved === 'dark' ? <Moon strokeWidth={1.75} /> : <Sun strokeWidth={1.75} />}
                </Button>
              </MenuTrigger>
              <MenuContent>
                {THEMES.map((t) => (
                  <MenuItem key={t.value} onSelect={() => setTheme(t.value)} active={theme === t.value}>
                    <t.icon strokeWidth={1.75} /> {t.label}
                    {theme === t.value && <Check className="ml-auto" strokeWidth={1.75} />}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
            <a
              href="https://github.com/NandaNg314/free-llm-router#readme"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="项目文档"
              title="项目文档"
              className={buttonClass('ghost', 'icon-sm', 'hidden sm:inline-flex')}
            >
              <BookOpen strokeWidth={1.75} />
            </a>
          </div>
        </div>
      </div>
    </header>
  )
}
