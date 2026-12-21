import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { RefreshCw, Scissors, Copy, ClipboardPaste, TextSelect } from 'lucide-react'
import { copyText } from './ui'

export interface MenuItem {
  label?: string
  icon?: ReactNode
  onClick?: () => void
  disabled?: boolean
  danger?: boolean
  divider?: boolean
}

interface MenuEvent {
  preventDefault: () => void
  stopPropagation?: () => void
  clientX: number
  clientY: number
}

interface MenuState {
  x: number
  y: number
  items: MenuItem[]
}

const ContextMenuContext = createContext<{
  openMenu: (event: MenuEvent, items: MenuItem[]) => void
} | null>(null)

export function useContextMenu() {
  const ctx = useContext(ContextMenuContext)
  if (!ctx) throw new Error('ContextMenuProvider missing')
  return ctx
}

function editableTarget(target: EventTarget | null): HTMLInputElement | HTMLTextAreaElement | null {
  const el = target as HTMLElement | null
  if (!el) return null
  if (el instanceof HTMLInputElement) {
    const type = (el.type || 'text').toLowerCase()
    if (['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(type)) return null
    return el
  }
  if (el instanceof HTMLTextAreaElement) return el
  return null
}

function selectedText(el: HTMLInputElement | HTMLTextAreaElement | null): string {
  if (el) return el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
  return window.getSelection()?.toString() ?? ''
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, value)
  else el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function replaceSelection(el: HTMLInputElement | HTMLTextAreaElement, text: string, removeOnly = false) {
  const start = el.selectionStart ?? el.value.length
  const end = el.selectionEnd ?? el.value.length
  const next = el.value.slice(0, start) + (removeOnly ? '' : text) + el.value.slice(end)
  setNativeValue(el, next)
  const pos = removeOnly ? start : start + text.length
  try {
    el.setSelectionRange(pos, pos)
  } catch {
    /* ignore */
  }
}

function defaultMenu(editable: HTMLInputElement | HTMLTextAreaElement | null, selected: string): MenuItem[] {
  const items: MenuItem[] = []
  if (selected) {
    items.push({
      label: '复制',
      icon: <Copy size={13} />,
      onClick: () => void copyText(selected),
    })
  }
  if (editable && selected) {
    items.push({
      label: '剪切',
      icon: <Scissors size={13} />,
      onClick: () => {
        void copyText(selected)
        replaceSelection(editable, '', true)
      },
    })
  }
  if (editable) {
    items.push({
      label: '粘贴',
      icon: <ClipboardPaste size={13} />,
      onClick: () => {
        const paste = async () => {
          try {
            if (navigator.clipboard?.readText) {
              const text = await navigator.clipboard.readText()
              if (text) replaceSelection(editable, text)
              return
            }
          } catch {
            /* fall through */
          }
          try {
            document.execCommand('paste')
          } catch {
            /* browser blocked clipboard read */
          }
        }
        void paste()
      },
    })
  }
  const canSelect = editable || (document.body && document.body.innerText.trim().length > 0)
  if (canSelect) {
    items.push({
      label: '全选',
      icon: <TextSelect size={13} />,
      onClick: () => {
        if (editable) {
          editable.focus()
          editable.select()
        } else {
          window.getSelection()?.selectAllChildren(document.body)
        }
      },
    })
  }
  if (items.length) items.push({ divider: true })
  items.push({
    label: '刷新',
    icon: <RefreshCw size={13} />,
    onClick: () => window.location.reload(),
  })
  return items
}

export function ContextMenuProvider({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState<MenuState | null>(null)
  const openedRef = useRef(false)
  const menuRef = useRef<HTMLDivElement>(null)

  const openMenu = useCallback((event: MenuEvent, items: MenuItem[]) => {
    if (!items.length) return
    event.preventDefault()
    event.stopPropagation?.()
    openedRef.current = true
    setMenu({ x: event.clientX, y: event.clientY, items })
  }, [])

  useEffect(() => {
    const onContext = (event: MouseEvent) => {
      event.preventDefault()
      openedRef.current = false
      const x = event.clientX
      const y = event.clientY
      const target = event.target
      window.setTimeout(() => {
        if (openedRef.current) return
        const editable = editableTarget(target)
        const selected = selectedText(editable)
        setMenu({ x, y, items: defaultMenu(editable, selected) })
      }, 0)
    }
    document.addEventListener('contextmenu', onContext, true)
    return () => document.removeEventListener('contextmenu', onContext, true)
  }, [])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) close()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el || !menu) return
    const rect = el.getBoundingClientRect()
    const left = Math.max(4, Math.min(menu.x, window.innerWidth - rect.width - 4))
    const top = Math.max(4, Math.min(menu.y, window.innerHeight - rect.height - 4))
    el.style.left = `${left}px`
    el.style.top = `${top}px`
  }, [menu])

  return (
    <ContextMenuContext.Provider value={{ openMenu }}>
      {children}
      {menu && (
        <div
          ref={menuRef}
          role="menu"
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-[500] min-w-[156px] rounded-xl border border-strong bg-panel p-1 shadow-2xl"
          onContextMenu={(event) => event.preventDefault()}
        >
          {menu.items.map((item, index) =>
            item.divider ? (
              <div key={`divider-${index}`} className="my-1 border-t border-line" />
            ) : (
              <button
                key={`${item.label}-${index}`}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  if (item.disabled) return
                  setMenu(null)
                  item.onClick?.()
                }}
                className={`flex h-7 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12px] disabled:cursor-not-allowed disabled:opacity-35 ${
                  item.danger ? 'text-accent hover:bg-raised' : 'text-fg hover:bg-raised'
                }`}
              >
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </button>
            ),
          )}
        </div>
      )}
    </ContextMenuContext.Provider>
  )
}
