'use client'

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, X } from 'lucide-react'
import { LayoutGroup, useReducedMotion } from 'motion/react'
import * as m from 'motion/react-m'
import { pressScale, pressSpring, SelectionHighlight } from './motion'

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through */
  }
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  document.body.removeChild(area)
  return ok
}

export function CopyButton({ text, label = '复制' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const timer = window.setTimeout(() => setDone(false), 1500)
    return () => window.clearTimeout(timer)
  }, [done])
  return (
    <button
      type="button"
      title={label}
      aria-label={done ? `${label}（已复制）` : label}
      onClick={async () => setDone(await copyText(text))}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-panel text-muted hover:border-strong hover:text-fg"
    >
      {done ? <Check size={12} className="text-ok" /> : <Copy size={12} />}
    </button>
  )
}

export function Button({
  children,
  onClick,
  variant = 'secondary',
  type = 'button',
  disabled = false,
  className = '',
  title,
}: {
  children: ReactNode
  onClick?: () => void
  variant?: 'primary' | 'secondary' | 'danger'
  type?: 'button' | 'submit'
  disabled?: boolean
  className?: string
  title?: string
}) {
  const reduced = useReducedMotion()
  const style =
    variant === 'primary'
      ? 'border-transparent bg-accent text-accent-ink shadow-sm hover:bg-accent-hover'
      : variant === 'danger'
        ? 'border-danger/40 bg-panel text-danger hover:border-danger hover:bg-danger hover:text-danger-ink'
        : 'border-line bg-panel text-fg shadow-[0_1px_1px_rgba(15,23,42,0.03)] hover:border-strong hover:bg-raised'
  return (
    <m.button
      type={type}
      title={title}
      disabled={disabled}
      onClick={onClick}
      initial={{ transform: 'scale(1)' }}
      whileTap={reduced || disabled ? undefined : { transform: `scale(${pressScale})` }}
      transition={pressSpring}
      className={`inline-flex min-h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 ${style} ${className}`}
    >
      {children}
    </m.button>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-fg">{label}</span>
      {children}
    </label>
  )
}

export function SegmentedControl<Value extends string>({ label, value, options, onChange }: {
  label: string
  value: Value
  options: { id: Value; label: string; count?: number }[]
  onChange: (value: Value) => void
}) {
  const group = useId()
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-grid grid-flow-col auto-cols-fr rounded-xl border border-line bg-raised/70 p-1"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
        const current = buttons.indexOf(event.target as HTMLButtonElement)
        if (current < 0) return
        event.preventDefault()
        const delta = event.key === 'ArrowRight' ? 1 : buttons.length - 1
        const index = (current + delta) % buttons.length
        buttons[index].focus()
        onChange(options[index].id)
      }}
    >
      <LayoutGroup id={group}>
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={value === option.id}
            onClick={() => onChange(option.id)}
            className={`relative isolate inline-flex min-h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium transition-colors sm:px-3 ${value === option.id ? 'text-accent' : 'text-muted hover:text-fg'}`}
          >
            {value === option.id && <SelectionHighlight id="selection" className="rounded-lg border border-line bg-panel shadow-card" />}
            <span className="relative z-10">{option.label}</span>
            {option.count != null && <span className="mono relative z-10 text-[10px] opacity-80">{option.count}</span>}
          </button>
        ))}
      </LayoutGroup>
    </div>
  )
}

export const inputClass =
  'h-10 w-full min-w-0 rounded-lg border border-line bg-panel px-3 text-base text-fg placeholder:text-faint hover:border-strong sm:text-sm'

export const monoInputClass = `mono ${inputClass}`

export function ProgressBar({
  value,
  label,
  className = '',
}: {
  value: number
  label?: string
  className?: string
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0))
  return (
    <div className={className}>
      {label && (
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted">{label}</span>
          <span className="mono shrink-0 text-[11px] font-medium text-muted">{clamped}%</span>
        </div>
      )}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
        <div className="h-full w-full origin-left rounded-full bg-accent motion-safe:transition-transform" style={{ transform: `scaleX(${clamped / 100})` }} />
      </div>
    </div>
  )
}

export function Modal({
  title,
  onClose,
  children,
  width = 'max-w-lg',
}: {
  title: string
  onClose: () => void
  children: ReactNode
  width?: string
}) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    const previous = document.activeElement
    if (!dialog || dialog.contains(previous)) return
    dialog.focus()
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/45 sm:items-center sm:p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={(event) => {
          const dialog = event.currentTarget
          if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== dialog) return
          if (event.key === 'Escape' && !event.defaultPrevented) {
            event.stopPropagation()
            onClose()
          }
          if (event.key !== 'Tab') return
          const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
            'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
          )).filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0)
          const edge = event.shiftKey ? controls[0] : controls[controls.length - 1]
          if (event.target !== dialog && event.target !== edge) return
          event.preventDefault()
          const destination = event.shiftKey ? controls[controls.length - 1] : controls[0]
          destination?.focus()
        }}
        className={`flex max-h-[calc(100dvh-0.5rem)] w-full ${width} flex-col overflow-hidden rounded-t-2xl border border-line bg-panel shadow-2xl outline-none sm:max-h-[calc(100dvh-2rem)] sm:rounded-2xl`}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
          <h2 id={titleId} className="min-w-0 break-words text-base font-semibold text-fg">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-raised hover:text-fg"
            title="关闭"
            aria-label="关闭弹窗"
          >
            <X aria-hidden="true" size={17} />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">{children}</div>
      </div>
    </div>
  )
}

export function StatusBadge({
  status,
}: {
  status: 'running' | 'stopped' | 'initializing' | 'error' | 'expired'
}) {
  const map = {
    running: { label: '运行中', cls: 'border-ok/25 bg-ok/10 text-ok', dot: 'bg-ok' },
    stopped: { label: '已停止', cls: 'border-line bg-raised text-muted', dot: 'bg-faint' },
    expired: { label: '已到期', cls: 'border-warn/35 bg-warn/10 text-warn', dot: 'bg-warn' },
    initializing: { label: '初始化中', cls: 'border-accent/25 bg-accent-soft text-accent', dot: 'bg-accent animate-pulse' },
    error: { label: '异常', cls: 'border-danger/25 bg-danger/10 text-danger', dot: 'bg-danger' },
  }[status]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium ${map.cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${map.dot}`} />
      {map.label}
    </span>
  )
}

export function ErrorLine({ message }: { message: string }) {
  if (!message) return null
  return (
    <div role="alert" className="break-words rounded-lg border border-danger/25 bg-danger/10 px-3.5 py-2.5 text-sm text-danger">
      {message}
    </div>
  )
}

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-line bg-panel px-4 py-9 text-center text-sm text-muted sm:py-12">
      {children}
    </div>
  )
}

export function PageHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 sm:mb-6">
      <h1 className="min-w-0 break-words text-2xl font-semibold leading-tight tracking-[-0.035em] text-fg sm:text-[28px]">{title}</h1>
      {action}
    </div>
  )
}

export function UserAvatar({
  src,
  name,
  size = 28,
  className = '',
}: {
  src?: string
  name: string
  size?: number
  className?: string
}) {
  const ch = (name || '?').slice(0, 1).toUpperCase()
  const style = { width: size, height: size }
  if (src) {
    return (
      <img
        src={src}
        alt={name}
        style={style}
        className={`shrink-0 rounded-full border border-line object-cover ${className}`}
      />
    )
  }
  return (
    <div
      style={{ ...style, fontSize: Math.max(10, Math.round(size * 0.43)) }}
      className={`flex shrink-0 items-center justify-center rounded-full bg-accent-soft font-semibold text-accent ${className}`}
    >
      {ch}
    </div>
  )
}
