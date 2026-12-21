import { Component, type ReactNode } from 'react'
import { Button } from './ui'

export class PageBoundary extends Component<
  { children: ReactNode; onDismiss?: () => void },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    const { onDismiss } = this.props
    return (
      <div className={onDismiss ? 'fixed inset-x-4 bottom-5 z-50 mx-auto max-w-md' : ''}>
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-panel px-5 py-4 text-sm text-fg shadow-card">
          <p>{onDismiss ? '终端暂时无法加载' : '此页面暂时无法加载'}</p>
          <Button onClick={onDismiss ?? (() => window.location.reload())}>
            {onDismiss ? '关闭' : '重新加载'}
          </Button>
        </div>
      </div>
    )
  }
}
