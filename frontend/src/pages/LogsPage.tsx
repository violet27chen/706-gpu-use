import { useEffect, useState } from 'react'
import { api } from '../api'
import type { OperationLog } from '../types'
import { EmptyState, ErrorLine, PageHeader } from '../components/ui'

export function LogsPage() {
  const [logs, setLogs] = useState<OperationLog[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    api
      .logs()
      .then((rows) => active && setLogs(rows))
      .catch((err) => active && setError(err instanceof Error ? err.message : '日志读取失败'))
    return () => {
      active = false
    }
  }, [])

  return (
    <div className="min-w-0">
      <PageHeader title="操作日志" />
      <div className="mb-3"><ErrorLine message={error} /></div>

      <div className="hidden overflow-x-auto rounded-xl border border-line md:block">
        <table className="w-full min-w-[760px] border-collapse text-left">
          <thead className="bg-raised">
            <tr>
              {['时间', '操作者', '动作', '对象', '详情'].map((title) => (
                <th key={title} className="mono border-b border-line px-3 py-2.5 text-[9px] font-normal tracking-[0.1em] text-faint">
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {logs.map((log) => (
              <tr key={log.id} className="border-b border-line last:border-b-0 hover:bg-raised">
                <td className="mono whitespace-nowrap px-3 py-2.5 text-[10px] text-muted">{log.created_at}</td>
                <td className="mono px-3 py-2.5 text-[11px]">{log.actor_name}</td>
                <td className="px-3 py-2.5 text-[11px] text-accent">{log.action}</td>
                <td className="mono px-3 py-2.5 text-[11px]">{log.target}</td>
                <td className="mono px-3 py-2.5 text-[10px] text-muted">{log.detail || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!logs.length && <EmptyState>暂无记录</EmptyState>}
      </div>

      <div className="space-y-2.5 md:hidden">
        {logs.map((log) => (
          <div key={log.id} className="rounded-xl border border-line bg-panel px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-accent">{log.action}</span>
              <span className="mono shrink-0 text-[9px] text-faint">{log.created_at}</span>
            </div>
            <div className="mono mt-1.5 text-[11px] text-fg">
              {log.actor_name} <span className="text-faint">→</span> {log.target}
            </div>
            {log.detail && <div className="mono mt-1 break-words text-[10px] leading-relaxed text-muted">{log.detail}</div>}
          </div>
        ))}
        {!logs.length && <EmptyState>暂无记录</EmptyState>}
      </div>
    </div>
  )
}
