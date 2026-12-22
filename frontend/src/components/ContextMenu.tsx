'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { AnimatePresence, useIsPresent } from 'motion/react'
import * as m from 'motion/react-m'
import { RefreshCw, Scissors, Copy, ClipboardPaste, TextSelect } from 'lucide-react'
import { menuScale, menuTransition } from './motion'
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
  trigger?: HTMLButtonElement
}

const ContextMenuContext = createContext<{
  openMenu: (event: MenuEvent, items: MenuItem[]) => void
  openButtonMenu: (trigger: HTMLButtonElement, items: MenuItem[]) => void
  trigger?: HTMLButtonElement
} | null>(null)

export function useContextMenu() {
  const ctx = useContext(ContextMenuContext)
  if (!ctx) throw new Error('ContextMenuProvider missing')
  return ctx
}

export function MenuButton({ label, items, className, children }: {
  label: string
  items: MenuItem[]
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const { openButtonMenu, trigger } = useContextMenu()
  return (
    <button
      ref={ref}
      type="button"
      title={label}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={!!trigger && trigger === ref.current}
      onClick={(event) => openButtonMenu(event.currentTarget, items)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown') return
        event.preventDefault()
        openButtonMenu(event.currentTarget, items)
      }}
      className={className}
    >
      {children}
    </button>
  )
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

  const openButtonMenu = useCallback((trigger: HTMLButtonElement, items: MenuItem[]) => {
    if (!items.length) return
    const anchor = trigger.getBoundingClientRect()
    setMenu((current) => current?.trigger === trigger ? null : {
      x: anchor.right,
      y: anchor.bottom + 6,
      items,
      trigger,
    })
  }, [])

  const closeMenu = useCallback((restoreFocus = false) => {
    if (restoreFocus && menu?.trigger?.isConnected) menu.trigger.focus({ preventScroll: true })
    setMenu(null)
  }, [menu])

  useEffect(() => {
    const onContext = (event: MouseEvent) => {
      event.preventDefault()
      if (menuRef.current?.contains(event.target as Node)) return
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
    const close = () => closeMenu()
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || menu.trigger?.contains(target)) return
      closeMenu(menuRef.current?.contains(document.activeElement) ?? false)
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      close()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) closeMenu(true)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu, closeMenu])

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el || !menu) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    const anchor = menu.trigger?.getBoundingClientRect()
    const opensUp = anchor && menu.y + height > window.innerHeight - 8
    const x = anchor ? anchor.right - width : menu.x
    const y = opensUp ? anchor.top - height - 6 : menu.y
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - height - 8))
    el.style.left = `${left}px`
    el.style.top = `${top}px`
    el.style.transformOrigin = `${anchor ? 'right' : 'left'} ${opensUp || top < menu.y ? 'bottom' : 'top'}`
    if (menu.trigger) el.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [menu])

  return (
    <ContextMenuContext.Provider value={{ openMenu, openButtonMenu, trigger: menu?.trigger }}>
      {children}
      <AnimatePresence>
        {menu && <MenuSurface key="action-menu" menu={menu} menuRef={menuRef} closeMenu={closeMenu} />}
      </AnimatePresence>
    </ContextMenuContext.Provider>
  )
}

function MenuSurface({ menu, menuRef, closeMenu }: {
  menu: MenuState
  menuRef: RefObject<HTMLDivElement>
  closeMenu: (restoreFocus?: boolean) => void
}) {
  const present = useIsPresent()
  useLayoutEffect(() => {
    if (menuRef.current) menuRef.current.inert = !present
  }, [present, menuRef])

  return (
    <m.div
      ref={menuRef}
      role="menu"
      aria-label={menu.trigger?.getAttribute('aria-label') || '快捷菜单'}
      aria-hidden={!present || undefined}
      initial={{ opacity: 0, scale: menuScale }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: menuScale, transition: menuTransition }}
      transition={menuTransition}
      className="action-menu fixed z-[500] max-h-[min(70dvh,420px)] w-max min-w-[168px] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-line bg-panel p-1.5"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
          }
          closeMenu(true)
          return
        }
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        if (!options.length) return
        const index = options.indexOf(document.activeElement as HTMLButtonElement)
        let next: number
        if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = options.length - 1
        else if (event.key === 'ArrowDown') next = (index + 1) % options.length
        else if (event.key === 'ArrowUp') next = (index <= 0 ? options.length : index) - 1
        else return
        event.preventDefault()
        options[next].focus()
      }}
    >
      {menu.items.map((item, index) =>
        item.divider ? (
          <div key={`divider-${index}`} role="separator" className="my-1 border-t border-line" />
        ) : (
          <button
            key={`${item.label}-${index}`}
            type="button"
            role="menuitem"
            tabIndex={menu.trigger ? -1 : undefined}
            disabled={item.disabled}
            onClick={() => {
              closeMenu(true)
              item.onClick?.()
            }}
            className={`flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[12px] focus-visible:outline-offset-[-2px] disabled:cursor-not-allowed disabled:opacity-45 ${
              item.danger ? 'text-danger hover:bg-danger/10' : 'text-fg hover:bg-raised'
            }`}
          >
            <span aria-hidden="true" className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center ${item.danger ? 'text-danger' : 'text-faint'}`}>{item.icon}</span>
            <span className="truncate">{item.label}</span>
          </button>
        ),
      )}
    </m.div>
  )
}
