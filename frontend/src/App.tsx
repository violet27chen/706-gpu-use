import { useEffect, useState } from 'react'
import { AlertTriangle, HelpCircle, Menu, Moon, Sun } from 'lucide-react'
import { api, clearToken, getToken } from './api'
import { getTheme, setTheme, type ThemeChoice } from './theme'
import type { Instance, SystemAlert, User } from './types'
import { isPathForPage, PAGE_PATHS, pathToPage, Sidebar, type PageId } from './components/Sidebar'
import { TerminalPanel } from './components/TerminalPanel'
import { LoginPage } from './pages/LoginPage'
import { DashboardPage } from './pages/DashboardPage'
import { InstancesPage } from './pages/InstancesPage'
import { StoragePage } from './pages/StoragePage'
import { ImagesPage } from './pages/ImagesPage'
import { UsersPage } from './pages/UsersPage'
import { LogsPage } from './pages/LogsPage'
import { SettingsPage } from './pages/SettingsPage'
import { OpenClawPage } from './pages/OpenClawPage'
import { GuidePage } from './pages/GuidePage'
import { GlobalLoading } from './components/GlobalLoading'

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

  function navigateTo(next: PageId, replace = false) {
    setPage(next)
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
    setTerminalInstance(instance)
    const targetPath = `/instances/${instance.id}/terminal`
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ page: 'instances', terminalId: instance.id }, '', targetPath)
    }
  }

  function closeTerminal() {
    setTerminalInstance(null)
    if (parseTerminalInstanceId(window.location.pathname) !== null) {
      window.history.replaceState({ page: 'instances' }, '', '/instances')
    }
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
      setPage(pathToPage(nextPath))
      if (parseTerminalInstanceId(nextPath) === null) {
        setTerminalInstance(null)
      }
      setNavOpen(false)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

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
    const termId = parseTerminalInstanceId(window.location.pathname)
    if (resolved === 'instances' && termId !== null && terminalInstance?.id !== termId) {
      api
        .instances(true)
        .then((rows) => {
          const found = rows.find((item) => item.id === termId && item.status === 'running' && item.can_manage)
          if (found) setTerminalInstance(found)
          else window.history.replaceState({ page: 'instances' }, '', '/instances')
        })
        .catch(() => undefined)
    }
    const pageTitle = resolved === 'dashboard' && !isAdminUser ? '我的概览' : PAGE_TITLES[resolved]
    document.title = `${pageTitle} · 706 工坊算力平台`
  }, [ready, user, page, terminalInstance?.id])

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
        <div className="mono flex h-full items-center justify-center bg-canvas px-4 text-center text-[10px] tracking-[0.14em] text-faint">
          706 WORKSHOP
        </div>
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

  return (
    <div className="app-shell flex overflow-hidden bg-canvas">
      <Sidebar
        user={user}
        page={visiblePage}
        open={navOpen}
        onClose={() => setNavOpen(false)}
        onPage={(next) => {
          navigateTo(next)
          setTerminalInstance(null)
          setNavOpen(false)
        }}
        onLogout={logout}
      />
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-panel px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setNavOpen(true)}
              title="导航"
              aria-label="导航"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line text-muted hover:border-strong hover:text-fg lg:hidden"
            >
              <Menu size={16} />
            </button>
            <span className="hidden text-[13px] font-medium text-muted lg:inline">
              {{
                dashboard: isAdmin ? '算力计算 / 系统概览' : '算力计算 / 我的概览',
                instances: '算力计算 / 实例管理',
                openclaw: '算力计算 / 我的助手',
                storage: '数据与镜像 / 文件管理',
                images: '数据与镜像 / 镜像管理',
                users: '平台管理 / 成员管理',
                logs: '平台管理 / 操作日志',
                settings: '个人中心 / 账户设置',
                guide: '个人中心 / 使用文档',
              }[visiblePage]}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2.5">
            {alerts.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  navigateTo('dashboard')
                  setTerminalInstance(null)
                  setNavOpen(false)
                }}
                title={alerts.map((item) => `${item.title}：${item.message}`).join('\n')}
                className={`flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium ${
                  alerts.some((item) => item.level === 'critical')
                    ? 'border-danger/30 bg-danger/10 text-danger'
                    : 'border-warn/30 bg-warn/10 text-warn'
                }`}
              >
                <AlertTriangle size={12} />
                <span>{alerts.length} 项预警</span>
              </button>
            )}
            <span className="mono hidden rounded-md bg-raised px-2 py-1 text-[11px] text-faint sm:inline">
              {window.location.host}
            </span>
            <button
              type="button"
              onClick={() => {
                navigateTo('guide')
                setTerminalInstance(null)
                setNavOpen(false)
              }}
              title="使用文档"
              aria-label="使用文档"
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition ${
                visiblePage === 'guide'
                  ? 'border-accent/40 bg-accent-soft text-accent'
                  : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
              }`}
            >
              <HelpCircle size={14} />
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              title="切换浅色/深色主题"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-panel text-muted hover:border-strong hover:text-fg"
            >
              {themeChoice === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          </div>
        </header>
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-6">
          <div className="mx-auto max-w-[1440px]">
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
          {visiblePage === 'images' && (
            <ImagesPage user={user} onLaunchImage={handleLaunchFromImage} />
          )}
          {visiblePage === 'users' && <UsersPage currentUserId={user.id} />}
          {visiblePage === 'logs' && <LogsPage />}
          {visiblePage === 'settings' && <SettingsPage user={user} onUserUpdated={setUser} />}
          {visiblePage === 'guide' && <GuidePage onNavigate={(next) => navigateTo(next)} />}
          </div>
        </div>
      </main>
      {terminalInstance && (
        <TerminalPanel
          instance={terminalInstance}
          onClose={closeTerminal}
        />
      )}
      <GlobalLoading />
    </div>
  )
}
