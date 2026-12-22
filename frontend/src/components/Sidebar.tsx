'use client'

import { useEffect, useRef } from 'react'
import { LayoutGroup } from 'motion/react'
import * as m from 'motion/react-m'
import { BookOpen, Bot, Box, Cpu, FolderOpen, KeyRound, Layers3, LogOut, ScrollText, Users, X } from 'lucide-react'
import type { User } from '../types'
import { Brand } from './Brand'
import { SelectionHighlight } from './motion'
import { UserAvatar } from './ui'

export type PageId = 'dashboard' | 'instances' | 'openclaw' | 'storage' | 'images' | 'users' | 'logs' | 'settings' | 'guide'

export const PAGE_PATHS: Record<PageId, string> = {
  dashboard: '/dashboard',
  instances: '/instances',
  openclaw: '/assistant',
  storage: '/storage',
  images: '/images',
  users: '/users',
  logs: '/logs',
  settings: '/settings',
  guide: '/guide',
}

export function pathToPage(pathname: string): PageId {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/' || clean === '/dashboard' || clean.startsWith('/dashboard/')) return 'dashboard'
  if (clean === '/openclaw' || clean.startsWith('/openclaw/') || clean === '/assistant' || clean.startsWith('/assistant/')) {
    return 'openclaw'
  }
  if (clean === '/docs' || clean.startsWith('/docs/') || clean === '/guide' || clean.startsWith('/guide/')) {
    return 'guide'
  }
  const found = (Object.entries(PAGE_PATHS) as [PageId, string][]).find(
    ([, p]) => clean === p || clean.startsWith(`${p}/`),
  )
  return found ? found[0] : 'dashboard'
}

export function isPathForPage(pathname: string, page: PageId): boolean {
  const clean = pathname.replace(/\/+$/, '') || '/'
  if (clean === '/') return false
  if (page === 'openclaw') {
    return (
      clean === '/assistant' ||
      clean.startsWith('/assistant/') ||
      clean === '/openclaw' ||
      clean.startsWith('/openclaw/')
    )
  }
  if (page === 'guide') {
    return clean === '/guide' || clean.startsWith('/guide/') || clean === '/docs' || clean.startsWith('/docs/')
  }
  const base = PAGE_PATHS[page]
  return clean === base || clean.startsWith(`${base}/`)
}

interface SidebarProps {
  user: User
  page: PageId
  open: boolean
  onClose: () => void
  onPage: (page: PageId) => void
  onLogout: () => void
}

export function Sidebar({ user, page, open, onClose, onPage, onLogout }: SidebarProps) {
  const closeButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (open) closeButton.current?.focus()
  }, [open])

  const groups = [
    {
      title: '算力计算',
      items: [
        { id: 'dashboard' as const, label: user.role === 'admin' ? '系统概览' : '我的概览', icon: Cpu },
        { id: 'instances' as const, label: '实例管理', icon: Layers3 },
        { id: 'openclaw' as const, label: '我的助手', icon: Bot },
      ],
    },
    {
      title: '数据与镜像',
      items: [
        { id: 'storage' as const, label: '文件管理', icon: FolderOpen },
        { id: 'images' as const, label: '镜像管理', icon: Box },
      ],
    },
    ...(user.role === 'admin'
      ? [
          {
            title: '平台管理',
            items: [
              { id: 'users' as const, label: '成员管理', icon: Users },
              { id: 'logs' as const, label: '操作日志', icon: ScrollText },
            ],
          },
        ]
      : []),
    {
      title: '个人中心',
      items: [
        { id: 'settings' as const, label: '账户设置', icon: KeyRound },
        { id: 'guide' as const, label: '使用文档', icon: BookOpen },
      ],
    },
  ]

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label="关闭导航"
          onClick={onClose}
          className="fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-[1px] lg:hidden"
        />
      )}
      <aside
        id="platform-navigation"
        onKeyDown={(event) => {
          if (open && event.key === 'Escape') {
            event.stopPropagation()
            onClose()
          }
        }}
        className={`platform-sidebar fixed inset-y-0 left-0 z-50 flex h-full w-[min(18rem,calc(100%-2rem))] shrink-0 flex-col overflow-hidden border-r border-line bg-panel transition-transform duration-200 motion-reduce:transition-none lg:visible lg:static lg:z-auto lg:w-[224px] lg:translate-x-0 ${
          open ? 'visible translate-x-0' : 'invisible -translate-x-full'
        }`}
      >
        <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
          <div className="min-w-0 flex-1">
            <Brand />
          </div>
          <button
            type="button"
            ref={closeButton}
            title="收起导航"
            aria-label="收起导航"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-raised hover:text-fg lg:hidden"
          >
            <X size={15} />
          </button>
        </div>

        <m.nav layoutScroll aria-label="主导航" className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-3 py-5">
          <LayoutGroup id="workspace-navigation">
          {groups.map((group) => (
            <div key={group.title}>
              <div className="mb-1.5 px-2.5 text-[11px] font-medium text-faint">{group.title}</div>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon
                  const active = page === item.id
                  const href = PAGE_PATHS[item.id]
                  return (
                    <a
                      key={item.id}
                      href={href}
                      aria-current={active ? 'page' : undefined}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                          return
                        }
                        event.preventDefault()
                        onPage(item.id)
                      }}
                      className={`relative isolate flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm transition-colors ${
                        active
                          ? 'font-semibold text-accent'
                          : 'text-muted hover:bg-raised hover:text-fg'
                      }`}
                    >
                      {active && <SelectionHighlight id="current-page" className="sidebar-selection rounded-lg" />}
                      <Icon aria-hidden="true" className="relative z-10" size={17} strokeWidth={active ? 2 : 1.75} />
                      <span className="relative z-10">{item.label}</span>
                    </a>
                  )
                })}
              </div>
            </div>
          ))}
          </LayoutGroup>
        </m.nav>

        <div className="border-t border-line p-3">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-line bg-panel px-2.5 py-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <UserAvatar src={user.avatar} name={user.display_name || user.username} size={28} />
              <div className="min-w-0">
                <div className="truncate text-[12.5px] font-medium text-fg">
                  {user.display_name || user.username}
                </div>
                <div className="truncate text-[11px] text-faint">
                  {user.role === 'admin' ? '管理员' : '成员'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onLogout}
              title="退出登录"
              aria-label="退出登录"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-panel hover:text-danger"
            >
              <LogOut size={14} />
            </button>
          </div>
        </div>
      </aside>
    </>
  )
}
