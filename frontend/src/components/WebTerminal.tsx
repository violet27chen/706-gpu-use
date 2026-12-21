import { useEffect, useRef, useState } from 'react'
import { Terminal, type IDecoration, type IMarker } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { api, getToken } from '../api'
import { useContextMenu } from './ContextMenu'
import { copyText } from './ui'

const DARK_THEME = {
  background: '#0b0c0e',
  foreground: '#e7e9ec',
  cursor: '#3c7eff',
  selectionBackground: '#3b4149',
  black: '#282c32',
  brightBlack: '#626973',
  red: '#c97070',
  green: '#63a98b',
  yellow: '#3c7eff',
  blue: '#7fb3d5',
  magenta: '#c586c0',
  cyan: '#79b8b0',
  white: '#e7e9ec',
}

const COLOR: Record<string, string> = {
  cmd: '#3c7eff',
  opt: '#7fb3d5',
  path: '#79b8b0',
  string: '#8fbc8f',
  variable: '#c586c0',
  operator: '#c97070',
  comment: '#626973',
}

type Piece = { text: string; kind: string }
type CompletionState = { head: string; token: string; items: string[] }

function tokenize(line: string): Piece[] {
  const pieces: Piece[] = []
  let i = 0
  let sawCommand = false
  const push = (text: string, kind: string) => {
    if (text) pieces.push({ text, kind })
  }
  while (i < line.length) {
    const ch = line[i]
    if (ch === ' ' || ch === '\t') {
      let j = i + 1
      while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1
      push(line.slice(i, j), 'space')
      i = j
      continue
    }
    if (ch === '#' && !sawCommand) {
      push(line.slice(i), 'comment')
      break
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2
          continue
        }
        if (line[j] === quote) {
          j += 1
          break
        }
        j += 1
      }
      push(line.slice(i, j), 'string')
      i = j
      sawCommand = true
      continue
    }
    if (ch === '$') {
      let j = i + 1
      if (line[j] === '{') {
        while (j < line.length && line[j] !== '}') j += 1
        if (j < line.length) j += 1
      } else {
        while (j < line.length && /[A-Za-z0-9_]/.test(line[j])) j += 1
      }
      push(line.slice(i, j), 'variable')
      i = j
      sawCommand = true
      continue
    }
    if ('|&;<>()'.includes(ch)) {
      let j = i + 1
      while (j < line.length && '|&;<>()'.includes(line[j])) j += 1
      push(line.slice(i, j), 'operator')
      i = j
      continue
    }
    let j = i
    while (j < line.length && /[A-Za-z0-9_./~:=,+@-]/.test(line[j])) j += 1
    if (j === i) j = i + 1
    const word = line.slice(i, j)
    let kind = 'plain'
    if (!sawCommand) {
      kind = 'cmd'
      sawCommand = true
    } else if (word.startsWith('--') || (word.startsWith('-') && word.length > 1)) {
      kind = 'opt'
    } else if (word.includes('/') || word.startsWith('.')) {
      kind = 'path'
    }
    push(word, kind)
    i = j
  }
  return pieces
}

function longestCommonPrefix(items: string[]): string {
  if (!items.length) return ''
  let prefix = items[0]
  for (const item of items.slice(1)) {
    let i = 0
    while (i < prefix.length && i < item.length && prefix[i] === item[i]) i += 1
    prefix = prefix.slice(0, i)
    if (!prefix) break
  }
  return prefix
}

// 真实 bash 提示符通常以 "$ " / "# " 结尾，个别镜像用 "> "。
// 取当前行最先出现的提示符结束位置，其后才是用户输入的命令，
// 不依赖某个写死的前缀（例如以前的 706> ）。
function commandStart(before: string): number {
  let start = before.length
  for (const marker of ['$ ', '# ', '> ']) {
    const idx = before.indexOf(marker)
    if (idx >= 0 && idx + marker.length < start) start = idx + marker.length
  }
  return start === before.length ? 0 : start
}

export function WebTerminal({ instanceId }: { instanceId: number }) {
  const { openMenu } = useContextMenu()
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const decorationsRef = useRef<IDecoration[]>([])
  const highlightTimerRef = useRef<number | null>(null)
  const [completion, setCompletion] = useState<CompletionState | null>(null)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    setCompletion(null)

    const terminal = new Terminal({
      cursorBlink: true,
      convertEol: true,
      fontFamily: "'JetBrains Mono', 'IBM Plex Mono', Menlo, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: DARK_THEME,
    })
    terminalRef.current = terminal
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    fit.fit()

    const scheduleHighlight = () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null
        for (const decoration of decorationsRef.current) decoration.dispose()
        decorationsRef.current = []
        const buffer = terminal.buffer.active
        const line = buffer.getLine(buffer.cursorY)
        if (!line) return
        const text = line.translateToString(true)
        const start = commandStart(text)
        const cursor = Math.max(start, buffer.cursorX)
        const marker: IMarker | undefined = terminal.registerMarker(0)
        if (!marker) return
        let x = start
        for (const piece of tokenize(text.slice(start, cursor))) {
          const color = COLOR[piece.kind]
          if (color) {
            const decoration = terminal.registerDecoration({
              marker,
              x,
              width: Math.max(1, piece.text.length),
              height: 1,
              foregroundColor: color,
              layer: 'top',
            })
            if (decoration) decorationsRef.current.push(decoration)
          }
          x += piece.text.length
        }
      }, 40)
    }

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
    const token = getToken() || ''
    const query = new URLSearchParams({
      token,
      cols: String(terminal.cols),
      rows: String(terminal.rows),
    })
    const socket = new WebSocket(
      `${protocol}://${window.location.host}/api/instances/${instanceId}/ws/ssh?${query.toString()}`,
    )
    socketRef.current = socket
    socket.binaryType = 'arraybuffer'

    const onData = terminal.onData((data) => {
      setCompletion(null)
      if (socket.readyState !== WebSocket.OPEN) return
      if (data === '\t') {
        void complete()
        return
      }
      socket.send(data)
      scheduleHighlight()
    })

    async function complete() {
      const buffer = terminal.buffer.active
      const line = buffer.getLine(buffer.cursorY)
      if (!line) return
      const before = line.translateToString(true).slice(0, buffer.cursorX)
      const command = before.slice(commandStart(before))
      const tokenMatch = command.match(/(?:^|\s)([^\s]*)$/)
      const token = tokenMatch ? tokenMatch[1] : ''
      const head = command.slice(0, command.length - token.length)
      const previous = head.trim().split(/\s+/).filter(Boolean).slice(-1)[0] || ''
      const kind = !head.trim() ? 'cmd' : previous === 'cd' ? 'dir' : 'file'
      try {
        const result = await api.shellComplete(instanceId, token, kind)
        const items = result.suggestions.filter((item) => item.startsWith(token) && item !== token)
        if (!items.length) return
        if (items.length === 1) {
          socket.send(items[0].slice(token.length))
          scheduleHighlight()
          return
        }
        const common = longestCommonPrefix(items)
        const filled = common.length > token.length ? common : token
        // 先清掉当前输入并回填公共前缀，让 bash 在自己的光标位置重绘输入行；
        // 候选列表不写进终端缓冲区，避免本地光标与 pty 光标失步导致文字错位。
        socket.send('\x15')
        socket.send(head + filled)
        setCompletion({ head, token, items: items.slice(0, 60) })
        scheduleHighlight()
      } catch {
        // 补全失败时保持当前输入不变
      }
    }

    socket.onmessage = (event) => {
      if (typeof event.data === 'string') terminal.write(event.data)
      else if (event.data instanceof ArrayBuffer) terminal.write(new Uint8Array(event.data))
      scheduleHighlight()
    }
    socket.onerror = () => {
      setCompletion(null)
      terminal.write('\r\n[706] WebSocket 连接失败\r\n')
    }
    socket.onclose = (event) => {
      setCompletion(null)
      terminal.write(`\r\n[706] 会话结束 (${event.code})\r\n`)
    }

    const onResize = () => {
      fit.fit()
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }))
      }
      scheduleHighlight()
    }
    window.addEventListener('resize', onResize)
    const observer = new ResizeObserver(onResize)
    observer.observe(host)
    terminal.focus()

    return () => {
      window.removeEventListener('resize', onResize)
      observer.disconnect()
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
      for (const decoration of decorationsRef.current) decoration.dispose()
      decorationsRef.current = []
      onData.dispose()
      socket.close()
      terminal.dispose()
      socketRef.current = null
      terminalRef.current = null
    }
  }, [instanceId])

  function fillCompletion(item: string) {
    if (!completion) return
    const socket = socketRef.current
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send('\x15')
      socket.send(completion.head + item)
    }
    setCompletion(null)
    terminalRef.current?.focus()
  }

  async function pasteFromClipboard() {
    let text = ''
    try {
      if (navigator.clipboard?.readText) {
        text = await navigator.clipboard.readText()
      } else {
        document.execCommand('paste')
        return
      }
    } catch {
      return
    }
    if (text) terminalRef.current?.paste(text)
  }

  return (
    <div className="relative h-full w-full">
      <div
        ref={hostRef}
        onContextMenu={(event) => {
          const terminal = terminalRef.current
          openMenu(event, [
            {
              label: '复制',
              disabled: !terminal?.hasSelection(),
              onClick: () => {
                const selected = terminalRef.current?.getSelection()
                if (selected) void copyText(selected)
              },
            },
            { label: '粘贴', onClick: () => void pasteFromClipboard() },
            { label: '全选', onClick: () => terminalRef.current?.selectAll() },
          ])
        }}
        className="shell-dark h-full w-full overflow-hidden px-2 py-1"
      />
      {completion && (
        <div
          className="absolute left-2 right-2 top-2 z-10 max-h-[45%] overflow-hidden rounded-lg border border-line bg-canvas/95 shadow-xl backdrop-blur-sm"
          onMouseDown={(event) => event.preventDefault()}
        >
          <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-[10px] text-faint">
            <span>Tab 补全 · {completion.items.length} 个候选</span>
            <span>点击填入 / 继续输入关闭</span>
          </div>
          <div className="mono grid max-h-[36vh] grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-x-3 gap-y-0.5 overflow-y-auto p-2 text-[11px]">
            {completion.items.map((item) => (
              <button
                key={item}
                type="button"
                title={item}
                onClick={() => fillCompletion(item)}
                className="truncate rounded px-1.5 py-0.5 text-left text-muted hover:bg-accent/15 hover:text-accent"
              >
                {item}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
