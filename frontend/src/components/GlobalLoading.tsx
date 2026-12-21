import { useEffect, useState } from 'react'
import { subscribeLoading } from '../api'

export function GlobalLoading() {
  const [active, setActive] = useState(false)
  const [visible, setVisible] = useState(false)

  useEffect(() => subscribeLoading(setActive), [])

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(active), active ? 120 : 180)
    return () => window.clearTimeout(timer)
  }, [active])

  if (!visible) return null

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="加载中"
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/55 backdrop-blur-[1px]"
    >
      <div className="relative flex min-w-[140px] items-center gap-3 overflow-hidden rounded-xl border border-strong bg-panel px-5 py-4 shadow-2xl">
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-line border-t-accent" />
        <div className="mono text-[11px] tracking-[0.08em] text-fg">加载中</div>
      </div>
    </div>
  )
}
