import { useEffect, useState } from 'react'
import { subscribeLoading, type LoadingState } from '../api'

export function PageLoading({ label }: { label: string }) {
  return (
    <div role="status" className="flex items-center gap-2.5 px-4 py-5 text-sm text-muted">
      <span aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent motion-reduce:animate-none" />
      {label}
    </div>
  )
}

export function GlobalLoading() {
  const [{ active, blocking }, setLoading] = useState<LoadingState>({ active: false, blocking: false })
  const [visible, setVisible] = useState(false)

  useEffect(() => subscribeLoading(setLoading), [])

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(active), active ? 120 : 180)
    return () => window.clearTimeout(timer)
  }, [active])

  if (!visible) return null

  if (!blocking) {
    return (
      <div role="status" aria-label="正在读取数据" className="pointer-events-none fixed inset-x-0 top-0 z-[200] h-0.5 overflow-hidden bg-accent-soft">
        <div className="request-progress h-full w-1/3 bg-accent" />
      </div>
    )
  }

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/25"
    >
      <div className="rounded-xl border border-line bg-panel px-1 shadow-card">
        <PageLoading label="正在处理…" />
      </div>
    </div>
  )
}
