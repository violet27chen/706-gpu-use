import { useEffect, useRef, useState } from 'react'
import { Maximize2, Minimize2, X } from 'lucide-react'
import type { Instance } from '../types'
import { WebTerminal } from './WebTerminal'

const WIDTH_KEY = 'workshop706_terminal_width'

export function TerminalPanel({
  instance,
  onClose,
}: {
  instance: Instance
  onClose: () => void
}) {
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WIDTH_KEY))
    return saved >= 360 && saved <= 1400 ? saved : 560
  })
  const [isWide, setIsWide] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches,
  )
  const [expanded, setExpanded] = useState(false)
  const widthRef = useRef(width)
  const draggingRef = useRef(false)

  useEffect(() => {
    widthRef.current = width
  }, [width])

  useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)')
    const onChange = () => setIsWide(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      if (!draggingRef.current) return
      const available = Math.max(360, window.innerWidth - 420)
      const next = Math.max(360, Math.min(available, window.innerWidth - event.clientX))
      setWidth(next)
    }
    const onUp = () => {
      if (!draggingRef.current) return
      draggingRef.current = false
      localStorage.setItem(WIDTH_KEY, String(widthRef.current))
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [])

  // 小屏（<1024px）下终端全屏覆盖；桌面端保持右侧可拖拽分栏
  return (
    <>
      <div
        title="拖动调整终端宽度"
        onMouseDown={(event) => {
          event.preventDefault()
          draggingRef.current = true
          document.body.style.cursor = 'col-resize'
          document.body.style.userSelect = 'none'
        }}
        className={`hidden w-1 shrink-0 cursor-col-resize bg-line hover:bg-accent ${expanded ? '' : 'lg:block'}`}
      />
      <aside
        className={`shell-dark fixed inset-0 z-40 flex h-full w-full shrink-0 flex-col border-l border-line bg-canvas ${expanded ? '' : 'lg:static lg:z-auto lg:w-auto'}`}
        style={isWide && !expanded ? { width: `min(${width}px, calc(100vw - 420px))` } : undefined}
      >
        <div className="flex h-[48px] shrink-0 items-center justify-between gap-2 border-b border-line px-3">
          <div className="mono min-w-0 truncate text-[11px] text-fg">
            <span className="text-faint">SSH / </span>
            {instance.name}
            <span className="ml-2 text-[10px] text-faint">:{instance.ssh_port}</span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              title={expanded ? '恢复分栏' : '全屏终端'}
              aria-label={expanded ? '恢复分栏' : '全屏终端'}
              aria-pressed={expanded}
              onClick={() => setExpanded((value) => !value)}
              className="hidden h-8 w-8 items-center justify-center rounded-md border border-line text-muted hover:border-accent hover:text-accent lg:flex"
            >
              {expanded ? <Minimize2 aria-hidden="true" size={15} /> : <Maximize2 aria-hidden="true" size={15} />}
            </button>
            <button
              type="button"
              title="关闭终端"
              aria-label="关闭终端"
              onClick={onClose}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line text-muted hover:border-accent hover:text-accent"
            >
              <X aria-hidden="true" size={13} />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1">
          <WebTerminal instanceId={instance.id} />
        </div>
      </aside>
    </>
  )
}
