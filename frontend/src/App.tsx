import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AlertTriangle, HelpCircle, Menu, Moon, Sun } from 'lucide-react'
import { api, clearToken, getToken } from './api'
import { getTheme, setTheme, type ThemeChoice } from './theme'
import type { Instance, SystemAlert, User } from './types'
import { isPathForPage, PAGE_PATHS, pathToPage, Sidebar, type PageId } from './components/Sidebar'
import { LoginPage } from './pages/LoginPage'
import { GlobalLoading, PageLoading } from './components/GlobalLoading'
import { PageBoundary } from './components/PageBoundary'

const DashboardPage = lazy(() => import('./pages/DashboardPage').then((page) => ({ default: page.DashboardPage })))
const InstancesPage = lazy(() => import('./pages/InstancesPage').then((page) => ({ default: page.InstancesPage })))
const StoragePage = lazy(() => import('./pages/StoragePage').then((page) => ({ default: page.StoragePage })))
const ImagesPage = lazy(() => import('./pages/ImagesPage').then((page) => ({ default: page.ImagesPage })))
const UsersPage = lazy(() => import('./pages/UsersPage').then((page) => ({ default: page.UsersPage })))
const LogsPage = lazy(() => import('./pages/LogsPage').then((page) => ({ default: page.LogsPage })))
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((page) => ({ default: page.SettingsPage })))
const OpenClawPage = lazy(() => import('./pages/OpenClawPage').then((page) => ({ default: page.OpenClawPage })))
const GuidePage = lazy(() => import('./pages/GuidePage').then((page) => ({ default: page.GuidePage })))
const TerminalPanel = lazy(() => import('./components/TerminalPanel').then((panel) => ({ default: panel.TerminalPanel })))

const PAGE_TITLES: Record<PageId, string> = {
  dashboard: '系统概览',
  instances: '实例管理',
  openclaw: '我的助手',
  storage: '文件管理',
  images: '镜像管理',
  users: '成员管理',
  logs: '操作日志',
  settings: '账户设置',
  guide: '使用文档',
}

function parseTerminalInstanceId(pathname: string): number | null {
  const match = pathname.replace(/\/+$/, '').match(/^\/instances\/(\d+)\/terminal$/)
  return match ? Number(match[1]) : null
}

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  const [ready, setReady] = useState(false)
  const [page, setPage] = useState<PageId>(() => pathToPage(window.location.pathname))
  const [redirectPath, setRedirectPath] = useState<string>(() => {
    const clean = window.location.pathname.replace(/\/+$/, '') || '/'
    return clean === '/' || clean === '/login' || clean === '/register' ? '' : clean
  })
  const [terminalInstance, setTerminalInstance] = useState<Instance | null>(null)
  const [preselectedImage, setPreselectedImage] = useState<string | null>(null)
  const [navOpen, setNavOpen] = useState(false)
  const [alerts, setAlerts] = useState<SystemAlert[]>([])
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => getTheme())
  const [terminalRouteId, setTerminalRouteId] = useState(() => parseTerminalInstanceId(window.location.pathname))
  const menuButton = useRef<HTMLButtonElement>(null)
  const mainContent = useRef<HTMLElement>(null)

  function navigateTo(next: PageId, replace = false) {
    setPage(next)
    setTerminalInstance(null)
    setTerminalRouteId(null)
    const targetPath = PAGE_PATHS[next]
    if (window.location.pathname !== targetPath) {
      if (replace) {
        window.history.replaceState({ page: next }, '', targetPath)
      } else {
        window.history.pushState({ page: next }, '', targetPath)
      }
    }
  }

  function openTerminal(instance: Instance) {
    if (instance.runtime === 'windows') return
    setPage('instances')
    setTerminalRouteId(instance.id)
    setTerminalInstance(instance)
    const targetPath = `/instances/${instance.id}/terminal`
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ page: 'instances', terminalId: instance.id }, '', targetPath)
    }
  }

  function closeTerminal() {
    setTerminalRouteId(null)
    setTerminalInstance(null)
    if (parseTerminalInstanceId(window.location.pathname) !== null) {
      window.history.replaceState({ page: 'instances' }, '', '/instances')
    }
  }

  function closeNavigation() {
    setNavOpen(false)
    menuButton.current?.focus()
  }

  function toggleTheme() {
    const isDark =
      themeChoice === 'dark' ||
      (themeChoice === 'auto' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
    const next: ThemeChoice = isDark ? 'light' : 'dark'
    setTheme(next)
    setThemeChoice(next)
  }

  useEffect(() => {
    const onPopState = () => {
      const nextPath = window.location.pathname
      const nextTerminalId = parseTerminalInstanceId(nextPath)
      setPage(pathToPage(nextPath))
      setTerminalRouteId(nextTerminalId)
      setTerminalInstance((current) => current?.id === nextTerminalId ? current : null)
      setNavOpen(false)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useLayoutEffect(() => {
    if (mainContent.current) mainContent.current.scrollTop = 0
  }, [page])

  useEffect(() => {
    const expired = () => setUser(null)
    window.addEventListener('auth:expired', expired)
    if (getToken()) {
      api
        .me()
        .then(setUser)
        .catch(() => clearToken())
        .finally(() => setReady(true))
    } else {
      setReady(true)
    }
    return () => window.removeEventListener('auth:expired', expired)
  }, [])

  useEffect(() => {
    if (!ready) return
    if (!user) {
      const clean = window.location.pathname.replace(/\/+$/, '') || '/'
      if (clean !== '/login' && clean !== '/register') {
        window.history.replaceState(null, '', '/login')
        document.title = '登录 · 706 工坊算力平台'
      } else {
        document.title = clean === '/register' ? '注册 · 706 工坊算力平台' : '登录 · 706 工坊算力平台'
      }
      return
    }
    const isAdminUser = user.role === 'admin'
    const resolved: PageId =
      !isAdminUser && (page === 'users' || page === 'logs') ? 'dashboard' : page
    const targetPath = PAGE_PATHS[resolved]
    if (resolved !== page) {
      setPage(resolved)
    }
    if (!isPathForPage(window.location.pathname, resolved)) {
      window.history.replaceState({ page: resolved }, '', targetPath)
    }
    const pageTitle = resolved === 'dashboard' && !isAdminUser ? '我的概览' : PAGE_TITLES[resolved]
    document.title = `${pageTitle} · 706 工坊算力平台`
  }, [ready, user, page])

  useEffect(() => {
    if (!user || page !== 'instances' || terminalRouteId === null || terminalInstance?.id === terminalRouteId) return
    let active = true
    api.instances(true).then((rows) => {
      if (!active) return
      const found = rows.find((item) => item.id === terminalRouteId && item.status === 'running' && item.can_manage && item.runtime !== 'windows')
      if (found) setTerminalInstance(found)
      else closeTerminal()
    }).catch(() => {
      if (active) closeTerminal()
    })
    return () => { active = false }
  }, [user, page, terminalRouteId, terminalInstance?.id])

  useEffect(() => {
    if (!user || user.role !== 'admin') {
      setAlerts([])
      return
    }
    let active = true
    const load = async () => {
      try {
        const snapshot = await api.systemMetrics(true)
        if (active) setAlerts(snapshot.alerts ?? [])
      } catch {
        /* 忽略预警轮询失败 */
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 15000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [user])

  function logout() {
    clearToken()
    setUser(null)
    setPage('dashboard')
    window.history.replaceState(null, '', '/login')
    setTerminalInstance(null)
    setTerminalRouteId(null)
    setPreselectedImage(null)
    setNavOpen(false)
  }

  function handleLaunchFromImage(imageRef: string) {
    setPreselectedImage(imageRef)
    setTerminalInstance(null)
    navigateTo('instances')
  }

  if (!ready) {
    return (
      <>
        <div className="flex h-full items-center justify-center bg-canvas px-4"><PageLoading label="正在连接平台…" /></div>
        <GlobalLoading />
      </>
    )
  }

  if (!user) {
    return (
      <>
        <LoginPage
          onLogin={(loggedIn) => {
            const target = redirectPath || PAGE_PATHS[page] || '/dashboard'
            const nextPage = pathToPage(target)
            setPage(nextPage)
            setTerminalRouteId(parseTerminalInstanceId(target))
            setRedirectPath('')
            window.history.replaceState({ page: nextPage }, '', target)
            setUser(loggedIn)
          }}
        />
        <GlobalLoading />
      </>
    )
  }

  const isAdmin = user.role === 'admin'
  const visiblePage: PageId =
    !isAdmin && (page === 'users' || page === 'logs') ? 'dashboard' : page
  const pageTitle = visiblePage === 'dashboard' && !isAdmin ? '我的概览' : PAGE_TITLES[visiblePage]
  const darkTheme = themeChoice === 'dark' || (themeChoice === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)

  return (
    <div className="app-shell flex overflow-hidden bg-canvas">
      <Sidebar
        user={user}
        page={visiblePage}
        open={navOpen}
        onClose={closeNavigation}
        onPage={(next) => {
          navigateTo(next)
          setNavOpen(false)
          mainContent.current?.focus({ preventScroll: true })
        }}
        onLogout={logout}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-panel px-4 shadow-sm sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              ref={menuButton}
              onClick={() => setNavOpen(true)}
              title="打开导航"
              aria-label="打开导航"
              aria-controls="platform-navigation"
              aria-expanded={navOpen}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line text-muted hover:border-strong hover:text-fg lg:hidden"
            >
              <Menu aria-hidden="true" size={17} />
            </button>
            <span className="truncate text-sm font-semibold text-fg">{pageTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2.5">
            {alerts.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  navigateTo('dashboard')
                  setNavOpen(false)
                }}
                title={alerts.map((item) => `${item.title}：${item.message}`).join('\n')}
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium ${
                  alerts.some((item) => item.level === 'critical')
                    ? 'border-danger/30 bg-danger/10 text-danger'
                    : 'border-warn/30 bg-warn/10 text-warn'
                }`}
              >
                <AlertTriangle aria-hidden="true" size={12} />
                <span aria-label={`${alerts.length} 项预警`}>{alerts.length}<span className="hidden sm:inline"> 项预警</span></span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                navigateTo('guide')
                setNavOpen(false)
              }}
              title="使用文档"
              aria-label="使用文档"
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition ${
                visiblePage === 'guide'
                  ? 'border-accent/40 bg-accent-soft text-accent'
                  : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
              }`}
            >
              <HelpCircle aria-hidden="true" size={16} />
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              title={darkTheme ? '切换浅色主题' : '切换深色主题'}
              aria-label={darkTheme ? '切换浅色主题' : '切换深色主题'}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-panel text-muted hover:border-strong hover:text-fg"
            >
              {darkTheme ? <Sun aria-hidden="true" size={16} /> : <Moon aria-hidden="true" size={16} />}
            </button>
          </div>
        </header>
        <main ref={mainContent} id="main-content" tabIndex={-1} className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 outline-none sm:px-6 sm:py-7">
          <div className="mx-auto max-w-[1440px] pb-5">
            <PageBoundary key={visiblePage}>
              <Suspense fallback={<PageLoading label={`正在加载${pageTitle}…`} />}>
                {visiblePage === 'dashboard' && (
                  <DashboardPage
                    user={user}
                    admin={isAdmin}
                    onNavigateInstances={() => navigateTo('instances')}
                    onOpenTerminal={openTerminal}
                  />
                )}
                {visiblePage === 'instances' && (
                  <InstancesPage
                    user={user}
                    onOpenTerminal={openTerminal}
                    initialImage={preselectedImage}
                    onConsumeInitialImage={() => setPreselectedImage(null)}
                    onNavigateImages={() => navigateTo('images')}
                  />
                )}
                {visiblePage === 'openclaw' && <OpenClawPage user={user} />}
                {visiblePage === 'storage' && <StoragePage />}
                {visiblePage === 'images' && <ImagesPage user={user} onLaunchImage={handleLaunchFromImage} />}
                {visiblePage === 'users' && <UsersPage currentUserId={user.id} />}
                {visiblePage === 'logs' && <LogsPage />}
                {visiblePage === 'settings' && <SettingsPage user={user} onUserUpdated={setUser} />}
                {visiblePage === 'guide' && <GuidePage onNavigate={navigateTo} />}
              </Suspense>
            </PageBoundary>
          </div>
        </main>
      </div>
      {terminalInstance && (
        <PageBoundary key={terminalInstance.id} onDismiss={closeTerminal}>
          <Suspense fallback={(
            <div className="fixed inset-x-0 bottom-5 z-50 mx-auto w-fit rounded-xl border border-line bg-panel shadow-card">
              <PageLoading label="正在加载终端…" />
            </div>
          )}>
            <TerminalPanel instance={terminalInstance} onClose={closeTerminal} />
          </Suspense>
        </PageBoundary>
      )}
      <GlobalLoading />
    </div>
  )
}
