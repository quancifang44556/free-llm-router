import { useQueryClient } from '@tanstack/react-query'
import { lazy, startTransition, Suspense, useEffect, useState, ViewTransition } from 'react'
import { Toaster } from 'sonner'
import { NAV_ITEMS } from '@/components/layout/nav'
import { Sidebar } from '@/components/layout/Sidebar'
import { Topbar } from '@/components/layout/Topbar'
import { Sheet } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/misc'
import { auth } from '@/lib/api'
import { useView, type ViewTarget } from '@/lib/router'
import { useTheme } from '@/lib/theme'
import { LoginPage } from '@/pages/LoginPage'
import { ProvidersPage } from '@/pages/providers/ProvidersPage'
// 按需分包加载组件与页面（确保 models 模块不打入主包）
const CommandPalette = lazy(() => import('@/components/CommandPalette').then((m) => ({ default: m.CommandPalette })))
const ApiKeysPage = lazy(() => import('@/pages/ApiKeysPage').then((m) => ({ default: m.ApiKeysPage })))
const LogsPage = lazy(() => import('@/pages/LogsPage').then((m) => ({ default: m.LogsPage })))
const UsagePage = lazy(() => import('@/pages/UsagePage').then((m) => ({ default: m.UsagePage })))
const TasksPage = lazy(() => import('@/pages/TasksPage').then((m) => ({ default: m.TasksPage })))
const ModelsPage = lazy(() => import('@/pages/ModelsPage').then((m) => ({ default: m.ModelsPage })))
const ConfigPage = lazy(() => import('@/pages/ConfigPage').then((m) => ({ default: m.ConfigPage })))
const MediaPage = lazy(() => import('@/pages/MediaPage').then((m) => ({ default: m.MediaPage })))
const PlaygroundPage = lazy(() => import('@/pages/PlaygroundPage').then((m) => ({ default: m.PlaygroundPage })))

function PageTransitionFallback() {
  return (
    <div className="min-w-0 space-y-5" aria-busy="true" aria-label="页面加载中…">
      <div className="space-y-2">
        <Skeleton className="h-7 w-40 rounded-lg" />
        <Skeleton className="h-4 w-72 max-w-full rounded-md" />
      </div>
      <div className="rounded-xl border border-black/[0.06] bg-white p-5 dark:border-white/[0.07] dark:bg-[#121215]">
        <div className="space-y-3">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full rounded-lg" />
          ))}
        </div>
      </div>
    </div>
  )
}

export function App() {
  const [authed, setAuthed] = useState(() => !!auth.get())
  const { resolved } = useTheme()
  const qc = useQueryClient()

  useEffect(() => {
    const on = () => {
      auth.clear()
      qc.clear()
      startTransition(() => setAuthed(false))
    }
    window.addEventListener('auth:expired', on)
    return () => window.removeEventListener('auth:expired', on)
  }, [qc])

  const logout = () => {
    auth.clear()
    qc.clear()
    startTransition(() => setAuthed(false))
  }

  return (
    <>
      <ViewTransition enter="vt-fade" exit="vt-fade" default="none">
        {authed ? (
          <Shell onLogout={logout} />
        ) : (
          <LoginPage onLogin={() => startTransition(() => setAuthed(true))} />
        )}
      </ViewTransition>
      <Toaster
        theme={resolved}
        position="top-center"
        richColors
        closeButton
        toastOptions={{
          className: 'rounded-2xl shadow-lg',
        }}
      />
    </>
  )
}

function Shell({ onLogout }: { onLogout: () => void }) {
  const [view, setView] = useView()
  const [navOpen, setNavOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const item = NAV_ITEMS.find((i) => i.view === view) ?? NAV_ITEMS[0]!

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const go = (target: ViewTarget) => {
    setView(target)
    setNavOpen(false)
    window.scrollTo({ top: 0 })
  }

  return (
    <div className="min-h-dvh w-full min-w-0 lg:pl-60">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[60] focus:rounded-lg focus:bg-[#0071E3] focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-white focus:shadow-lg focus:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        跳至主内容
      </a>
      <aside className="bg-sidebar fixed inset-y-0 left-0 z-40 hidden w-60 border-r border-black/[0.06] lg:block dark:border-white/[0.07]">
        <Sidebar view={view} onNavigate={go} onLogout={onLogout} />
      </aside>
      <Sheet open={navOpen} onOpenChange={setNavOpen} title="导航" side="left" className="bg-sidebar">
        <Sidebar view={view} onNavigate={go} onLogout={onLogout} />
      </Sheet>

      <Suspense fallback={null}>
        {paletteOpen && <CommandPalette onOpenChange={setPaletteOpen} currentView={view} onNavigate={go} />}
      </Suspense>

      <Topbar item={item} onOpenNav={() => setNavOpen(true)} onOpenCommandPalette={() => setPaletteOpen(true)} />
      <main
        id="main-content"
        className="mx-auto w-full min-w-0 max-w-[1400px] px-3.5 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-5 sm:pt-6 sm:pb-6 lg:px-8 lg:py-8"
      >
        <ViewTransition key={view} enter="vt-fade" exit="vt-fade" default="none">
          <div className="min-w-0">
            {view === 'providers' && <ProvidersPage />}
            <Suspense fallback={<PageTransitionFallback />}>
              {view === 'apikeys' && <ApiKeysPage />}
              {view === 'logs' && <LogsPage />}
              {view === 'playground' && <PlaygroundPage />}
              {view === 'usage' && <UsagePage />}
              {view === 'tasks' && <TasksPage />}
              {view === 'models' && <ModelsPage />}
              {view === 'media' && <MediaPage />}
              {view === 'config' && <ConfigPage />}
            </Suspense>
          </div>
        </ViewTransition>
      </main>
    </div>
  )
}
