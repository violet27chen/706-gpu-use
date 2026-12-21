import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { getToken } from '../api'
import { useContextMenu } from './ContextMenu'
import { copyText } from './ui'

const PROTOCOL = '706.terminal.v1'
const THEME = {
  background: '#0d1117',
  foreground: '#e6edf3',
  cursor: '#e6edf3',
  selectionBackground: '#264f78',
  black: '#21262d',
  red: '#ff7b72',
  green: '#7ee787',
  yellow: '#e3b341',
  blue: '#79c0ff',
  magenta: '#d2a8ff',
  cyan: '#56d4dd',
  white: '#b1bac4',
  brightBlack: '#8b949e',
  brightRed: '#ffa198',
  brightGreen: '#aff5b4',
  brightYellow: '#f8e3a1',
  brightBlue: '#a5d6ff',
  brightMagenta: '#e2c5ff',
  brightCyan: '#b3f0ff',
  brightWhite: '#f0f6fc',
}

type Connection =
  | { phase: 'connecting' | 'ready' }
  | { phase: 'closed'; message: string }

export function WebTerminal({ instanceId }: { instanceId: number }) {
  const { openMenu } = useContextMenu()
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [connection, setConnection] = useState<Connection>({ phase: 'connecting' })

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    setConnection({ phase: 'connecting' })

    const terminal = new Terminal({
      cursorBlink: true,
      disableStdin: true,
      fontFamily: "'JetBrains Mono', 'IBM Plex Mono', Menlo, Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.2,
      scrollback: 10000,
      theme: THEME,
    })
    const fit = new FitAddon()
    terminalRef.current = terminal
    terminal.loadAddon(fit)
    terminal.open(host)
    terminal.textarea?.setAttribute('aria-label', 'SSH 终端')
    fit.fit()

    const initialSize = { cols: terminal.cols, rows: terminal.rows }
    const url = new URL(`/api/instances/${instanceId}/ws/ssh`, window.location.href)
    url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.search = new URLSearchParams({
      token: getToken() || '',
      cols: String(initialSize.cols),
      rows: String(initialSize.rows),
    }).toString()
    const socket = new WebSocket(url, PROTOCOL)
    socket.binaryType = 'arraybuffer'

    let disposed = false
    let ready = false
    let resizeFrame = 0
    const send = (data: string | Uint8Array<ArrayBuffer>) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data)
    }
    const resize = ({ cols, rows }: { cols: number; rows: number }) => {
      if (ready) send(JSON.stringify({ type: 'resize', cols, rows }))
    }

    const encoder = new TextEncoder()
    const input = terminal.onData((data) => {
      if (ready) send(encoder.encode(data))
    })
    const binaryInput = terminal.onBinary((data) => {
      if (ready) send(Uint8Array.from(data, (character) => character.charCodeAt(0)))
    })
    const resized = terminal.onResize(resize)
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || !event.shiftKey || !event.ctrlKey || event.code !== 'KeyC') return true
      event.preventDefault()
      if (terminal.hasSelection()) void copyText(terminal.getSelection())
      return false
    })

    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(event.data)
        terminal.write(bytes, () => send(JSON.stringify({ type: 'ack', bytes: bytes.byteLength })))
        return
      }
      const message = JSON.parse(event.data) as { type: string }
      if (message.type === 'ready') {
        ready = true
        terminal.options.disableStdin = false
        setConnection({ phase: 'ready' })
        if (terminal.cols !== initialSize.cols || terminal.rows !== initialSize.rows) resize(terminal)
      }
    }
    socket.onclose = (event) => {
      ready = false
      terminal.options.disableStdin = true
      setConnection({
        phase: 'closed',
        message: event.reason || (event.wasClean ? '会话已结束' : 'SSH 连接已断开'),
      })
    }

    const scheduleFit = () => {
      if (disposed || resizeFrame) return
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = 0
        fit.fit()
      })
    }
    const observer = new ResizeObserver(scheduleFit)
    observer.observe(host)
    window.addEventListener('resize', scheduleFit)
    void document.fonts.ready.then(scheduleFit)
    terminal.focus()

    return () => {
      disposed = true
      socket.onmessage = null
      socket.onclose = null
      socket.close()
      observer.disconnect()
      window.removeEventListener('resize', scheduleFit)
      window.cancelAnimationFrame(resizeFrame)
      input.dispose()
      binaryInput.dispose()
      resized.dispose()
      terminal.dispose()
      terminalRef.current = null
    }
  }, [attempt, instanceId])

  async function pasteFromClipboard() {
    const terminal = terminalRef.current
    terminal?.focus()
    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText()
        if (terminal === terminalRef.current) terminal?.paste(text)
        return
      }
      document.execCommand('paste')
    } catch {
      terminal?.focus()
    }
  }

  return (
    <div className="shell-dark relative flex h-full w-full flex-col bg-canvas">
      <div
        ref={hostRef}
        onContextMenu={(event) => {
          const terminal = terminalRef.current
          if (terminal && terminal.modes.mouseTrackingMode !== 'none' && !event.shiftKey) {
            event.preventDefault()
            return
          }
          openMenu(event, [
            {
              label: '复制',
              disabled: !terminal?.hasSelection(),
              onClick: () => {
                const selected = terminal?.getSelection()
                if (selected) void copyText(selected)
              },
            },
            { label: '粘贴', disabled: connection.phase !== 'ready', onClick: () => void pasteFromClipboard() },
            { label: '全选', onClick: () => terminal?.selectAll() },
          ])
        }}
        className="min-h-0 w-full flex-1 overflow-hidden px-2 py-1"
      />
      {connection.phase === 'connecting' && (
        <div role="status" className="pointer-events-none absolute inset-0 grid place-items-center text-xs text-muted">
          正在连接 SSH
        </div>
      )}
      {connection.phase === 'closed' && (
        <div className="flex items-center justify-between gap-3 border-t border-line px-3 py-2 text-xs text-muted">
          <span role="status">{connection.message}</span>
          <button
            type="button"
            className="shrink-0 rounded-md border border-line px-2.5 py-1 hover:border-accent hover:text-accent"
            onClick={() => setAttempt((value) => value + 1)}
          >
            重新连接
          </button>
        </div>
      )}
    </div>
  )
}
