'use client'

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ArrowUp, Bot, ChevronDown, Code2, LoaderCircle, MessageSquarePlus, RotateCw, Settings2, Sparkles, TriangleAlert } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import Markdown from 'react-markdown'
import { api } from '../api'
import type { OpenClawAdminSettings, OpenClawModelTestEvent, OpenClawTestMessage } from '../types'
import { findProviderPreset } from './LlmProviderFields'
import { fadeTransition } from './motion'
import { Button, CopyButton } from './ui'

const MAX_MESSAGE_LENGTH = 4096
const HISTORY_LENGTH = 18

const TEST_PROMPTS = [
  { icon: Sparkles, label: '测试基础回复', prompt: '请用一句话介绍你的能力。' },
  { icon: Code2, label: '测试代码回复', prompt: '写一条检查 Linux 磁盘空间的命令，并用代码块给出示例。' },
]

interface Turn {
  prompt: string
  model: string
  attempt: number
  reasoning: string
  answer: string
  elapsedMs: number
  status: 'pending' | 'done' | 'error'
  error?: { message: string; upstreamStatus: number | null }
}

function ModelTestTurn({ turn, onRetry }: { turn: Turn; onRetry?: () => void }) {
  const reducedMotion = useReducedMotion()
  const [thinkingPreference, setThinkingPreference] = useState<boolean | null>(null)
  const thinkingId = useId()
  const { prompt, answer, reasoning, error } = turn
  const pending = turn.status === 'pending'
  const thinkingOpen = thinkingPreference ?? (pending && !answer.trim())

  return (
    <m.div
      initial={reducedMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={fadeTransition}
      className="space-y-4"
    >
      <div className="flex justify-end">
        <div aria-label="你的消息" className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-sm bg-accent-soft px-4 py-2.5 text-sm leading-relaxed text-fg [overflow-wrap:anywhere]">
          {prompt}
        </div>
      </div>
      <div className="flex min-w-0 gap-2.5 sm:gap-3">
        <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-line bg-panel text-accent">
          <Bot size={17} />
        </span>
        <div className="min-w-0 flex-1 rounded-xl border border-line bg-panel">
          {(answer || reasoning) && (
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-1.5 sm:px-4">
              <p className="min-w-0 break-all text-xs font-medium text-muted">
                {turn.model}{turn.attempt > 1 && ` · 已切换 ${turn.attempt - 1} 次`}
                {!pending && ` · ${(turn.elapsedMs / 1000).toFixed(2)} 秒`}
              </p>
              {!pending && answer && <CopyButton text={answer} label="复制回复" />}
            </div>
          )}
          {reasoning && (
            <div className="border-b border-line bg-raised/50 px-3 py-2.5 sm:px-4">
              <button
                type="button"
                aria-expanded={thinkingOpen}
                aria-controls={thinkingId}
                onClick={() => setThinkingPreference(!thinkingOpen)}
                className="flex items-center gap-2 rounded px-1 text-xs font-medium text-muted hover:text-fg"
              >
                <ChevronDown size={14} aria-hidden="true" className={`motion-safe:transition-transform ${thinkingOpen ? '' : '-rotate-90'}`} />
                {pending && !answer.trim() ? '思考中' : '思考过程'}
              </button>
              <div id={thinkingId} hidden={!thinkingOpen} className="ml-2 mt-2 max-h-60 overflow-auto whitespace-pre-wrap border-l border-line pl-3 text-sm leading-relaxed text-muted [overflow-wrap:anywhere]">
                {reasoning}
              </div>
            </div>
          )}
          {answer && (
            <div className="model-test-markdown px-3 py-3 sm:px-4">
              {pending ? <p className="whitespace-pre-wrap">{answer}</p> : <Markdown skipHtml disallowedElements={['img']}>{answer}</Markdown>}
            </div>
          )}
          {error && (
            <div className="space-y-2.5 rounded-xl border border-danger/20 bg-danger/5 px-3 py-3 sm:px-4">
              <div role="alert" className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-danger">
                  <TriangleAlert size={14} aria-hidden="true" />
                  {error.upstreamStatus ? `上游 HTTP ${error.upstreamStatus}` : '测试失败'}
                  {turn.attempt > 1 && ` · 已尝试 ${turn.attempt} 个模型`}
                </div>
                <p className="text-sm leading-relaxed text-fg">{error.message}</p>
              </div>
              {onRetry && <Button onClick={onRetry}><RotateCw size={14} aria-hidden="true" />重试</Button>}
            </div>
          )}
          {pending && !answer && !reasoning && (
            <p role="status" className="flex items-center gap-2.5 px-4 py-3 text-sm text-muted">
              <LoaderCircle size={15} aria-hidden="true" className="text-accent motion-safe:animate-spin" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {turn.attempt > 1 ? `已切换至 ${turn.model}` : turn.model ? `等待 ${turn.model} 回复` : '正在连接模型'}
              </span>
            </p>
          )}
        </div>
      </div>
    </m.div>
  )
}

export function OpenClawModelTest({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [settings, setSettings] = useState<OpenClawAdminSettings | null>(null)
  const [configError, setConfigError] = useState(false)
  const [configAttempt, setConfigAttempt] = useState(0)
  const [turns, setTurns] = useState<Turn[]>([])
  const [draft, setDraft] = useState('')
  const logRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const followRef = useRef(true)
  const requestRef = useRef<AbortController | null>(null)
  const lastTurn = turns[turns.length - 1]
  const pending = lastTurn?.status === 'pending'
  const defaultReady = Boolean(settings?.default_base_url && settings.default_model)
  const extraModels = settings?.pool_models?.filter((model) => model.use_default_connection ? settings.default_base_url : model.base_url) ?? []
  const count = Number(defaultReady) + extraModels.length
  const singleProvider = defaultReady ? settings?.default_provider : extraModels[0]?.provider || settings?.default_provider
  const singleModel = defaultReady ? settings?.default_model : extraModels[0]?.model
  const ready = count > 0

  useEffect(() => {
    let active = true
    api.openclawAdminSettings().then((saved) => {
      if (active) setSettings(saved)
    }).catch(() => {
      if (active) setConfigError(true)
    })
    return () => { active = false }
  }, [configAttempt])

  useEffect(() => () => requestRef.current?.abort(), [])

  useEffect(() => {
    const log = logRef.current
    if (log && followRef.current) log.scrollTop = log.scrollHeight
  }, [turns])

  async function runTurn(prompt: string, previous: Turn[]) {
    if (requestRef.current) return
    const context = previous.flatMap((turn): OpenClawTestMessage[] => turn.status === 'done' ? [
      { role: 'user', content: turn.prompt },
      { role: 'assistant', content: turn.answer.trim().slice(0, MAX_MESSAGE_LENGTH) },
    ] : []).slice(-HISTORY_LENGTH)
    const controller = new AbortController()
    requestRef.current = controller
    let turn: Turn = { prompt, model: '', attempt: 0, reasoning: '', answer: '', elapsedMs: 0, status: 'pending' }
    let frame = 0

    function flush() {
      window.cancelAnimationFrame(frame)
      frame = 0
      setTurns([...previous, turn])
    }

    function accept(event: OpenClawModelTestEvent) {
      switch (event.type) {
        case 'model':
          turn = { ...turn, model: event.model, attempt: event.attempt }
          break
        case 'reasoning':
          turn = { ...turn, reasoning: turn.reasoning + event.delta }
          break
        case 'answer':
          turn = { ...turn, answer: turn.answer + event.delta }
          break
        case 'done':
          turn = { ...turn, model: event.model, elapsedMs: event.elapsed_ms, status: 'done' }
          flush()
          return
        case 'error':
          turn = {
            ...turn, model: event.model, attempt: event.attempt, elapsedMs: event.elapsed_ms, status: 'error',
            error: { message: event.message, upstreamStatus: event.upstream_status },
          }
          flush()
          return
      }
      if (!frame) frame = window.requestAnimationFrame(flush)
    }

    followRef.current = true
    flush()
    try {
      await api.openclawTestModel([...context, { role: 'user', content: prompt }], accept, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) {
        turn = {
          ...turn, status: 'error',
          error: { message: error instanceof Error ? error.message : '对话连接失败，请重试。', upstreamStatus: null },
        }
        flush()
      }
    } finally {
      window.cancelAnimationFrame(frame)
      requestRef.current = null
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const prompt = draft.trim()
    if (!ready || pending || !prompt) return
    setDraft('')
    inputRef.current?.focus()
    void runTurn(prompt, turns)
  }

  function clearConversation() {
    setTurns([])
    setDraft('')
    inputRef.current?.focus()
  }

  return (
    <section aria-labelledby="model-test-title" className="mx-auto flex h-[clamp(28rem,calc(100dvh-11rem),56rem)] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3.5 sm:px-6 sm:py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
            <Bot size={21} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 id="model-test-title" className="font-semibold text-fg">模型对话</h2>
            <p className="mt-0.5 break-all text-xs text-muted">
              {ready && settings
                ? count > 1 ? `${count} 个模型 · 自动轮询与故障切换`
                  : `${findProviderPreset(singleProvider ?? '')?.label ?? singleProvider} · ${singleModel}`
                : settings ? '默认模型未配置' : configError ? '读取配置失败' : '正在读取默认配置'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onOpenSettings}><Settings2 size={15} aria-hidden="true" />默认配置</Button>
          <Button onClick={clearConversation} disabled={pending || (!turns.length && !draft)}>
            <MessageSquarePlus size={15} aria-hidden="true" />新对话
          </Button>
        </div>
      </header>

      <div
        ref={logRef}
        role="log"
        aria-label="测试对话"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-canvas px-4 py-5 sm:px-6"
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
          followRef.current = scrollHeight - scrollTop - clientHeight <= 48
        }}
      >
        {turns.length > 0 ? (
          <div className="mx-auto w-full max-w-3xl space-y-6" aria-live={pending ? 'off' : 'polite'}>
            {turns.map((turn, index) => (
              <ModelTestTurn
                key={index}
                turn={turn}
                onRetry={turn === lastTurn && turn.status === 'error' && ready
                  ? () => void runTurn(turn.prompt, turns.slice(0, -1))
                  : undefined}
              />
            ))}
          </div>
        ) : (
          <div className="flex min-h-full flex-col items-center justify-center gap-3 py-5 text-center">
            <span className="grid h-14 w-14 place-items-center rounded-2xl border border-line bg-panel text-accent shadow-card">
              <Bot size={28} aria-hidden="true" />
            </span>
            {settings && ready ? (
              <>
                <p className="text-base font-semibold text-fg">发送消息测试默认模型</p>
                <div className="flex flex-wrap justify-center gap-2">
                  {TEST_PROMPTS.map(({ icon: Icon, label, prompt }) => (
                    <Button key={label} onClick={() => { setDraft(prompt); inputRef.current?.focus() }}>
                      <Icon size={14} className="text-accent" aria-hidden="true" />{label}
                    </Button>
                  ))}
                </div>
              </>
            ) : configError ? (
              <Button onClick={() => { setConfigError(false); setConfigAttempt((attempt) => attempt + 1) }}>重新读取配置</Button>
            ) : (
              <p role="status" className="text-sm text-muted">
                {settings ? '保存默认接口地址和模型 ID 后即可测试。' : '正在读取默认配置…'}
              </p>
            )}
          </div>
        )}
      </div>

      <form onSubmit={submit} className="shrink-0 border-t border-line px-4 py-3.5 sm:px-6">
        <div className="mx-auto max-w-3xl">
          <div className="model-test-composer flex items-end gap-2 rounded-xl border border-line bg-canvas p-2.5 transition-colors focus-within:border-accent">
            <textarea
              ref={inputRef}
              aria-label="测试消息"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder="输入测试消息"
              rows={2}
              disabled={!ready}
              className="min-w-0 flex-1 resize-none border-0 bg-transparent px-1 py-1 text-sm leading-relaxed text-fg outline-none placeholder:text-faint disabled:opacity-60"
            />
            <Button type="submit" variant="primary" disabled={!ready || pending || !draft.trim()} className="min-w-16">
              <ArrowUp size={15} aria-hidden="true" />发送
            </Button>
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted">
            <span className="hidden sm:inline">Enter 发送 · Shift + Enter 换行</span>
            {settings && <span className="sm:ml-auto">{settings.has_default_api_key ? '密钥已保存' : '未设置密钥'}</span>}
          </div>
        </div>
      </form>
    </section>
  )
}
