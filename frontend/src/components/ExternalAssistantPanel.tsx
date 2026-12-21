import { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { api } from '../api'
import type { User } from '../types'
import { Button, copyText, ErrorLine, Field, inputClass } from './ui'

const EXPIRY_OPTIONS = [
  { days: 1, label: '1 天' },
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
  { days: 90, label: '90 天' },
  { days: 365, label: '365 天' },
  { days: 0, label: '长期' },
]

type Token = Awaited<ReturnType<typeof api.openclawExternalToken>>
type McpClient = 'auto' | 'codex' | 'claude' | 'cursor'

function modeFromPath(pathname: string) {
  return pathname.replace(/\/+$/, '') === '/assistant/mcp' ? 'mcp' : 'prompt'
}

function promptText(origin: string, access: Token): string {
  return `# 706 工坊算力助手

平台地址 ${origin}
账号 ${access.username} · ${access.role === 'admin' ? '管理员' : '成员'}
请求头 Authorization: Bearer ${access.token}

${access.instructions}

按需调用接口，权限以服务器返回为准。创建前从镜像和 GPU 接口读取当前值。
${access.api_guide}`
}

function mcpText(client: McpClient, url: string, token: string): string {
  if (client === 'codex') {
    return `[mcp_servers.compute706]
url = "${url}"
http_headers = { Authorization = "Bearer ${token}" }`
  }
  if (client === 'claude') {
    return `claude mcp add --transport http compute706 "${url}" --header "Authorization: Bearer ${token}"`
  }
  if (client === 'cursor') {
    return JSON.stringify({ mcpServers: { compute706: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)
  }
  return `把 compute706 加入当前客户端已有的 MCP 配置。
协议 Streamable HTTP
地址 ${url}
请求头 Authorization: Bearer ${token}
配置后调用 initialize 和 tools/list 验证。只汇报结果，不回显令牌。`
}

export function ExternalAssistantPanel({ user }: { user: User }) {
  const [mode, setMode] = useState(() => modeFromPath(window.location.pathname))
  const [client, setClient] = useState<McpClient>('auto')
  const [days, setDays] = useState(30)
  const [generation, setGeneration] = useState(0)
  const [access, setAccess] = useState<Token | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const origin = window.location.origin

  useEffect(() => {
    const onPopState = () => setMode(modeFromPath(window.location.pathname))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    setCopied(false)
    api.openclawExternalToken(days).then(
      (token) => {
        if (active) {
          setAccess(token)
          setBusy(false)
        }
      },
      (failure) => {
        if (active) {
          setAccess(null)
          setError(failure instanceof Error ? failure.message : '生成令牌失败')
          setBusy(false)
        }
      },
    )
    return () => { active = false }
  }, [days, generation])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  function switchMode(next: 'prompt' | 'mcp') {
    setMode(next)
    setCopied(false)
    const path = `/assistant/${next}`
    if (window.location.pathname !== path) window.history.pushState(null, '', path)
  }

  const text = access ? (mode === 'mcp' ? mcpText(client, `${origin}/mcp`, access.token) : promptText(origin, access)) : ''

  return (
    <section className="rounded-xl border border-line bg-panel p-4 shadow-card sm:p-5" aria-labelledby="external-assistant">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="external-assistant" className="text-base font-semibold text-fg">外部 AI 接入</h2>
          <p className="mt-1 text-sm text-muted">{user.username} · {user.role === 'admin' ? '管理员' : '成员'}</p>
        </div>
        <div role="group" aria-label="接入方式" className="flex rounded-lg border border-line bg-canvas p-1">
          {(['prompt', 'mcp'] as const).map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={mode === item}
              onClick={() => switchMode(item)}
              className={`rounded-md px-3 py-1.5 text-sm ${mode === item ? 'bg-panel font-medium text-accent' : 'text-muted hover:text-fg'}`}
            >
              {item === 'prompt' ? '提示词' : 'MCP'}
            </button>
          ))}
        </div>
      </div>

      <div className="my-4 flex flex-wrap items-end justify-between gap-3 border-y border-line py-4">
        <div className="flex flex-wrap gap-3">
          <Field label="有效期">
            <select className={inputClass} value={days} disabled={busy} onChange={(event) => setDays(Number(event.target.value))}>
              {EXPIRY_OPTIONS.map((option) => <option key={option.days} value={option.days}>{option.label}</option>)}
            </select>
          </Field>
          {mode === 'mcp' && (
            <Field label="客户端">
              <select className={inputClass} value={client} onChange={(event) => { setClient(event.target.value as McpClient); setCopied(false) }}>
                <option value="auto">自动配置</option>
                <option value="codex">Codex</option>
                <option value="claude">Claude Code</option>
                <option value="cursor">Cursor</option>
              </select>
            </Field>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => setGeneration((value) => value + 1)}>重新生成</Button>
          <Button variant="primary" disabled={!text || busy} onClick={async () => setCopied(await copyText(text))}>
            {copied ? <Check aria-hidden="true" size={14} /> : <Copy aria-hidden="true" size={14} />}
            {copied ? '已复制' : mode === 'mcp' ? '复制配置' : '复制提示词'}
          </Button>
        </div>
      </div>

      <ErrorLine message={error} />
      {busy ? <p role="status" className="text-sm text-muted">正在生成令牌…</p> : access && (
        <>
          <pre tabIndex={0} className="mono max-h-[48dvh] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-canvas p-4 text-xs leading-relaxed text-fg">
            {text.split(access.token).join('<个人令牌>')}
          </pre>
          <p className="mt-2 text-xs text-muted">令牌随内容复制，请勿公开分享。</p>
          {mode === 'mcp' && (
            <details className="mt-4 rounded-lg border border-line px-3.5 py-2.5">
              <summary className="cursor-pointer text-sm text-fg">MCP {access.mcp_version} · {access.tools.length} 项工具</summary>
              <ul className="mt-2 flex flex-wrap gap-2">
                {access.tools.map((tool) => <li key={tool} className="mono rounded bg-raised px-2 py-1 text-xs text-muted">{tool}</li>)}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  )
}
