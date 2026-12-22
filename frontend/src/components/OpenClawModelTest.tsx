import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Bot, CheckCircle2, LoaderCircle, RotateCcw, Send, Settings2 } from 'lucide-react'
import { api } from '../api'
import type { OpenClawAdminSettings, OpenClawTestMessage } from '../types'
import { findProviderPreset } from './LlmProviderFields'
import { Button, ErrorLine, inputClass } from './ui'

const MAX_MESSAGE_LENGTH = 4096
const HISTORY_LENGTH = 18

export function OpenClawModelTest({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [settings, setSettings] = useState<OpenClawAdminSettings | null>(null)
  const [messages, setMessages] = useState<OpenClawTestMessage[]>([])
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ model: string; elapsed_ms: number } | null>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const ready = Boolean(settings?.default_base_url && settings.default_model)

  useEffect(() => {
    let active = true
    api.openclawAdminSettings().then((saved) => {
      if (active) setSettings(saved)
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : '读取默认配置失败。')
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [messages, pending])

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const content = draft.trim()
    if (!ready || pending || !content) return

    const userMessage: OpenClawTestMessage = { role: 'user', content }
    const context = messages.slice(-HISTORY_LENGTH).map((message) => ({
      ...message,
      content: message.content.slice(0, MAX_MESSAGE_LENGTH),
    }))
    setPending(true)
    setError('')
    setResult(null)
    try {
      const reply = await api.openclawTestModel([...context, userMessage])
      setMessages([...messages, userMessage, { role: 'assistant', content: reply.reply }])
      setResult(reply)
      setDraft('')
    } catch (err) {
      setError(err instanceof Error ? err.message : '模型请求失败。')
    } finally {
      setPending(false)
    }
  }

  function clearConversation() {
    setMessages([])
    setDraft('')
    setResult(null)
    setError('')
  }

  return (
    <section className="mx-auto max-w-5xl overflow-hidden rounded-xl border border-line bg-panel shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-fg">默认模型对话</h2>
          <p className="mt-1 break-all text-sm text-muted">
            {settings ? (
              ready
                ? `${findProviderPreset(settings.default_provider)?.label ?? settings.default_provider} · ${settings.default_model}`
                : '请先保存默认接口地址和模型 ID。'
            ) : error || '正在读取全局默认配置…'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onOpenSettings}><Settings2 size={15} />默认配置</Button>
          <Button onClick={clearConversation} disabled={pending || !messages.length}>
            <RotateCcw size={15} />新对话
          </Button>
        </div>
      </div>

      <div ref={logRef} role="log" aria-label="测试对话" className="max-h-[55vh] min-h-64 space-y-4 overflow-y-auto px-4 py-5 sm:px-5">
        {messages.length === 0 && !pending && (
          <div className="grid min-h-52 place-content-center justify-items-center gap-3 text-sm text-muted">
            <Bot size={24} className="text-accent" />
            发送一条消息检查模型是否可用
          </div>
        )}
        {messages.map((message, index) => (
          <div key={index} className={message.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
            <div className={`max-w-[90%] rounded-xl px-4 py-3 sm:max-w-[82%] ${message.role === 'user' ? 'bg-accent-soft text-fg' : 'bg-raised text-fg'}`}>
              <div className="mb-1 text-xs font-medium text-muted">{message.role === 'user' ? '你' : '模型'}</div>
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{message.content}</p>
            </div>
          </div>
        ))}
        {pending && <div className="flex items-center gap-2 text-sm text-muted"><LoaderCircle size={15} className="motion-safe:animate-spin" />等待模型回复…</div>}
      </div>

      <form onSubmit={sendMessage} className="space-y-3 border-t border-line px-4 py-4 sm:px-5">
        {settings && <ErrorLine message={error} />}
        <textarea
          aria-label="测试消息"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={MAX_MESSAGE_LENGTH}
          placeholder="输入测试消息"
          rows={3}
          disabled={!ready || pending}
          className={`${inputClass} min-h-20 resize-y py-2 disabled:opacity-60`}
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="flex min-w-0 items-center gap-1.5 text-xs text-muted">
            {result ? (
              <><CheckCircle2 size={14} className="shrink-0 text-ok" />{result.model} 回复成功 · {(result.elapsed_ms / 1000).toFixed(2)} 秒</>
            ) : settings ? (settings.has_default_api_key ? '密钥已保存' : '未设置密钥') : null}
          </p>
          <Button type="submit" variant="primary" disabled={!ready || pending || !draft.trim()}>
            <Send size={14} />发送
          </Button>
        </div>
      </form>
    </section>
  )
}
