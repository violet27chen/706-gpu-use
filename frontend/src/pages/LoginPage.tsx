import { useEffect, useState, type FormEvent } from 'react'
import { ArrowRight } from 'lucide-react'
import { api, setToken } from '../api'
import type { AuthConfig, User } from '../types'
import { Brand } from '../components/Brand'
import { Button, ErrorLine, inputClass } from '../components/ui'

type Mode = 'login' | 'register'

function modeFromPath(pathname: string): Mode {
  return pathname.replace(/\/+$/, '') === '/register' ? 'register' : 'login'
}

export function LoginPage({ onLogin }: { onLogin: (user: User) => void }) {
  const [mode, setMode] = useState<Mode>(() => modeFromPath(window.location.pathname))
  const [authCfg, setAuthCfg] = useState<AuthConfig>({
    allow_registration: false,
    require_code: false,
    default_max_instances: 0,
  })
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [registerCode, setRegisterCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api
      .authConfig()
      .then((cfg) => {
        setAuthCfg(cfg)
        if (!cfg.allow_registration && modeFromPath(window.location.pathname) === 'register') {
          setMode('login')
          window.history.replaceState(null, '', '/login')
          document.title = '登录 · 706 工坊算力平台'
        }
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    const onPopState = () => {
      const next = modeFromPath(window.location.pathname)
      setMode(next)
      setError('')
      document.title = next === 'register' ? '注册 · 706 工坊算力平台' : '登录 · 706 工坊算力平台'
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  function switchMode(next: Mode) {
    setMode(next)
    setError('')
    setConfirm('')
    setRegisterCode('')
    const targetPath = next === 'register' ? '/register' : '/login'
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ mode: next }, '', targetPath)
    }
    document.title = next === 'register' ? '注册 · 706 工坊算力平台' : '登录 · 706 工坊算力平台'
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    if (mode === 'register') {
      if (password.length < 4) {
        setError('密码至少需要 4 位')
        return
      }
      if (password !== confirm) {
        setError('两次密码不一致')
        return
      }
      if (authCfg.require_code && !registerCode.trim()) {
        setError('请输入工坊密码')
        return
      }
    }
    setBusy(true)
    try {
      const result =
        mode === 'login'
          ? await api.login(username.trim(), password)
          : await api.register({
              username: username.trim(),
              password,
              register_code: registerCode.trim(),
            })
      setToken(result.access_token)
      onLogin(result.user)
    } catch (err) {
      setError(err instanceof Error ? err.message : '请求失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="flex h-dvh items-start justify-center overflow-y-auto bg-canvas p-4 sm:p-6"
      style={{
        backgroundImage:
          'radial-gradient(circle at 20% 20%, var(--accent-soft), transparent 45%), radial-gradient(circle at 80% 80%, var(--accent-soft), transparent 45%)',
      }}
    >
      <div className="my-auto w-full max-w-[420px] shrink-0 overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
        <div className="border-b border-line px-6 py-6 sm:px-8">
          <Brand large />
        </div>

        <form onSubmit={submit} className="px-6 py-6 sm:px-8 sm:py-7">
          <div className="mb-5 flex flex-wrap items-baseline justify-between gap-2">
            <h1 className="text-xl font-semibold text-fg">{mode === 'login' ? '账号登录' : '成员注册'}</h1>
            {mode === 'register' && (
              <span className="text-[11px] text-faint">
                {authCfg.default_max_instances > 0
                  ? `默认配额 ${authCfg.default_max_instances} 实例`
                  : '默认不限实例'}
              </span>
            )}
          </div>

          <div className="space-y-4">
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-fg">用户名</span>
              <input
                autoFocus
                autoComplete="username"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                className={`mono ${inputClass}`}
                required
                minLength={2}
                maxLength={64}
                pattern="[A-Za-z0-9_\-]+"
              />
            </label>

            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-fg">密码</span>
              <input
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className={`mono ${inputClass}`}
                required
                minLength={mode === 'register' ? 4 : undefined}
              />
            </label>

            {mode === 'register' && (
              <label className="block">
                <span className="mb-1.5 block text-sm font-medium text-fg">确认密码</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                  className={`mono ${inputClass}`}
                  required
                  minLength={4}
                />
              </label>
            )}

            {mode === 'register' && authCfg.require_code && (
              <label className="block">
                <span className="mb-1.5 block text-sm font-medium text-fg">工坊密码</span>
                <input
                  value={registerCode}
                  onChange={(event) => setRegisterCode(event.target.value)}
                  className={`mono ${inputClass}`}
                  required
                />
              </label>
            )}
          </div>

          <div className="mt-4">
            <ErrorLine message={error} />
          </div>

          <Button type="submit" variant="primary" disabled={busy} className="mt-5 w-full">
            {busy ? '请稍候…' : mode === 'login' ? '登录' : '注册并登录'}
            <ArrowRight size={14} />
          </Button>

          {authCfg.allow_registration && (
            <a
              href={mode === 'login' ? '/register' : '/login'}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                  return
                }
                event.preventDefault()
                switchMode(mode === 'login' ? 'register' : 'login')
              }}
              className="mt-4 block w-full rounded py-1.5 text-center text-sm text-muted hover:text-accent"
            >
              {mode === 'login' ? '还没有账号？自助注册' : '已有账号？返回登录'}
            </a>
          )}
        </form>
      </div>
    </div>
  )
}
