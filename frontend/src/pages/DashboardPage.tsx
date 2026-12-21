import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2 } from 'lucide-react'
import type { Gpu, GpuHistorySample, GpuResponse, SystemAlert } from '../types'
import { api } from '../api'
import { PageHeader, UserAvatar } from '../components/ui'

const GIB = 1024 ** 3
const fmtBytes = (value: number) => `${(value / GIB).toFixed(1)} GB`

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 时`
  if (hours > 0) return `${hours} 时 ${minutes} 分`
  return `${minutes} 分钟`
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 bg-panel px-4 py-3.5">
      <div className="truncate text-[12px] text-muted">{label}</div>
      <div className="mono mt-1.5 text-[18px] font-semibold leading-none text-fg sm:text-[20px]">{value}</div>
    </div>
  )
}

function MetricCard({
  label,
  value,
  percent,
  detail,
  level = '',
}: {
  label: string
  value: string
  percent?: number
  detail: string
  level?: 'warning' | 'critical' | ''
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent ?? 0) ? (percent ?? 0) : 0))
  const barClass =
    level === 'critical' ? 'bg-danger' : level === 'warning' ? 'bg-warn' : 'bg-accent'
  return (
    <div
      className={`min-w-0 rounded-xl border bg-panel p-4 shadow-card ${
        level === 'critical' ? 'border-danger/50' : level === 'warning' ? 'border-warn/50' : 'border-line'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[12px] font-medium text-muted">{label}</span>
        {level && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
              level === 'critical' ? 'bg-danger/10 text-danger' : 'bg-warn/10 text-warn'
            }`}
          >
            {level === 'critical' ? '严重' : '预警'}
          </span>
        )}
      </div>

      <div className="mono mt-2.5 text-[22px] font-semibold leading-none text-fg sm:text-[24px]">{value}</div>

      {percent !== undefined && (
        <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-raised">
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${barClass}`}
            style={{ width: `${clamped}%` }}
          />
        </div>
      )}

      <div className="mt-2.5 truncate text-[11.5px] text-faint" title={detail}>
        {detail}
      </div>
    </div>
  )
}

function AlertRow({ alert }: { alert: SystemAlert }) {
  const critical = alert.level === 'critical'
  return (
    <div
      className={`flex items-start gap-2.5 rounded-lg border bg-raised px-3.5 py-2.5 ${
        critical ? 'border-danger' : 'border-warn'
      }`}
    >
      <AlertTriangle
        size={15}
        className={`mt-0.5 shrink-0 ${critical ? 'text-danger' : 'text-warn'}`}
      />
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-fg">{alert.title}</span>
          <span
            className={`mono text-[9px] tracking-[0.08em] ${critical ? 'text-danger' : 'text-warn'}`}
          >
            {critical ? '严重' : '预警'}
          </span>
        </div>
        <div className="mt-0.5 break-words text-[11px] text-muted">{alert.message}</div>
      </div>
    </div>
  )
}

function GpuSparkline({
  gpuIndex,
  history,
}: {
  gpuIndex: number
  history: GpuHistorySample[]
}) {
  const points = history
    .map((sample) => sample.gpus.find((g) => g.index === gpuIndex))
    .filter((v): v is NonNullable<typeof v> => Boolean(v))
  if (points.length < 2) return null

  const w = 220
  const h = 44
  const toPath = (values: number[]) =>
    values
      .map((val, i) => {
        const x = (i / (values.length - 1)) * w
        const y = h - (Math.max(0, Math.min(100, val)) / 100) * (h - 6) - 3
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`
      })
      .join(' ')

  return (
    <div className="mt-3 rounded-lg border border-line bg-canvas px-2.5 py-2">
      <div className="mb-1 flex items-center justify-between text-[9px] text-faint">
        <span className="mono">近 {Math.max(1, Math.round((points.length * 15) / 60))} 分钟趋势</span>
        <span className="mono flex items-center gap-2">
          <span className="text-accent">■ 利用率</span>
          <span className="text-ok">■ 显存</span>
        </span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="h-[44px] w-full overflow-visible">
        <path d={toPath(points.map((p) => p.memory_percent))} fill="none" stroke="currentColor" strokeWidth="1.5" className="text-ok opacity-75" />
        <path d={toPath(points.map((p) => p.utilization))} fill="none" stroke="currentColor" strokeWidth="1.8" className="text-accent" />
      </svg>
    </div>
  )
}

function GpuCard({
  gpu,
  admin,
  alerts,
  history,
}: {
  gpu: Gpu
  admin: boolean
  alerts: SystemAlert[]
  history: GpuHistorySample[]
}) {
  const usedGiB = (gpu.memory_used / 1024).toFixed(1)
  const totalGiB = (gpu.memory_total / 1024).toFixed(1)
  const percent = gpu.memory_total > 0 ? Math.min(100, (gpu.memory_used / gpu.memory_total) * 100) : 0
  const tempAlert = alerts.find((item) => item.key === `gpu-temp-${gpu.index}`)
  const memAlert = alerts.find((item) => item.key === `gpu-mem-${gpu.index}`)
  const processes = gpu.processes ?? []

  return (
    <div className="min-w-0 rounded-xl border border-line bg-panel p-4 shadow-card">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="mono rounded-md bg-accent-soft px-2 py-0.5 text-[11.5px] font-semibold text-accent">
            GPU {String(gpu.index).padStart(2, '0')}
          </span>
          {gpu.pstate && <span className="mono text-[11px] text-faint">{gpu.pstate}</span>}
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            gpu.shared_only
              ? 'bg-ok/10 text-ok'
              : gpu.occupied
                ? 'bg-accent-soft text-accent'
                : 'bg-raised text-faint'
          }`}
        >
          {gpu.shared_only ? '共享中' : gpu.occupied ? '独占中' : '空闲'}
        </span>
      </div>

      <div className="mt-2 truncate text-[13.5px] font-medium text-fg" title={gpu.name}>
        {gpu.name}
      </div>

      <div className="mt-4 flex items-baseline justify-between gap-2">
        <span className="text-[12px] text-muted">显存使用</span>
        <span className="mono text-[12px] font-medium text-fg">
          {usedGiB} / {totalGiB} GiB
        </span>
      </div>
      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-raised">
        <div
          className={`h-full rounded-full ${
            memAlert?.level === 'critical'
              ? 'bg-danger'
              : memAlert?.level === 'warning'
                ? 'bg-warn'
                : 'bg-accent'
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="mt-3.5 grid grid-cols-3 gap-2">
        <div className="rounded-lg bg-raised px-2.5 py-2">
          <div className="text-[11px] text-muted">利用率</div>
          <div className="mono mt-1 text-[14px] font-semibold text-fg">{gpu.utilization}%</div>
        </div>
        <div className="rounded-lg bg-raised px-2.5 py-2">
          <div className="text-[11px] text-muted">温度</div>
          <div
            className={`mono mt-1 text-[14px] font-semibold ${
              tempAlert?.level === 'critical'
                ? 'text-danger'
                : tempAlert?.level === 'warning'
                  ? 'text-warn'
                  : 'text-fg'
            }`}
          >
            {gpu.temperature}°C
          </div>
        </div>
        <div className="rounded-lg bg-raised px-2.5 py-2">
          <div className="text-[11px] text-muted">功耗</div>
          <div className="mono mt-1 text-[14px] font-semibold text-fg">
            {gpu.power_draw ? `${Math.round(gpu.power_draw)}W` : '—'}
          </div>
        </div>
      </div>

      <GpuSparkline gpuIndex={gpu.index} history={history} />

      {processes.length > 0 && (
        <div className="mt-3 rounded-lg border border-line bg-canvas px-2.5 py-2">
          <div className="mono mb-1 text-[9px] text-faint">活跃进程 ({processes.length})</div>
          <div className="space-y-1">
            {processes.slice(0, 4).map((proc) => (
              <div key={proc.pid} className="mono flex items-center justify-between gap-2 text-[10px]">
                <span className="truncate text-fg" title={proc.full_name || proc.name}>
                  {proc.name} <span className="text-faint">#{proc.pid}</span>
                </span>
                <span className="shrink-0 text-accent">{proc.memory_used} MiB</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="mt-3 border-t border-line pt-2.5 text-[10px]">
        <span className="text-muted">占用&nbsp;</span>
        {gpu.occupants.length > 0 ? (
          <div className="mt-1 space-y-1">
            {gpu.occupants.map((occ, idx) => {
              const displayOwner = occ.display_name || occ.username
              return (
                <div key={idx} className="mono flex flex-wrap items-center gap-1.5 text-fg">
                  {displayOwner && <UserAvatar src={occ.avatar} name={displayOwner} size={18} />}
                  <span>{displayOwner ? `${displayOwner} / ${occ.instance}` : occ.instance}</span>
                  {occ.shared && (
                    <span className="rounded-full border border-ok/50 px-1.5 text-[9px] text-ok">共享</span>
                  )}
                  {(occ.idle_minutes ?? 0) >= 15 && (
                    <span className="rounded-full border border-warn/60 px-1.5 text-[9px] text-warn">
                      闲置 {occ.idle_minutes}m
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <span className="mono text-faint">—</span>
        )}
      </div>
    </div>
  )
}

export function DashboardPage({ admin }: { admin: boolean }) {
  const [data, setData] = useState<GpuResponse | null>(null)
  const [history, setHistory] = useState<GpuHistorySample[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    const load = async (silent = false) => {
      try {
        const [result, hist] = await Promise.all([
          api.gpus(silent),
          api.gpuHistory(true).catch(() => ({ history: [] })),
        ])
        if (active) {
          setData(result)
          setHistory(hist.history ?? [])
          setError('')
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : '系统状态读取失败')
      }
    }
    void load()
    const timer = window.setInterval(() => void load(true), 3000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [])

  const gpus = data?.gpus ?? []
  const busy = gpus.filter((gpu) => gpu.occupied).length
  const free = gpus.length - busy
  const system = data?.system
  const alerts = data?.alerts ?? []
  const levelOf = (key: string) => alerts.find((item) => item.key === key)?.level ?? ''

  return (
    <div className="min-w-0">
      <PageHeader title="系统概览" />

      {error && (
        <div className="mb-4 rounded-lg border border-line bg-raised px-3.5 py-2 text-[11px] text-accent">{error}</div>
      )}
      {data && !data.available && (
        <div className="mb-4 rounded-lg border border-line bg-raised px-3.5 py-2 text-[11px] text-muted">未读取到 GPU</div>
      )}

      {alerts.length > 0 ? (
        <div className="mb-4 space-y-2">
          {alerts.map((alert) => (
            <AlertRow key={alert.key} alert={alert} />
          ))}
        </div>
      ) : (
        data && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-line bg-panel px-3.5 py-2 text-[11px] text-muted">
            <CheckCircle2 size={13} className="shrink-0 text-ok" />
            <span>系统指标正常</span>
          </div>
        )
      )}

      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
        <Stat label="物理 GPU" value={`${gpus.length} 张`} />
        <Stat label="已占用" value={`${busy}/${gpus.length}`} />
        <Stat label="可用" value={`${free} 张`} />
        <Stat label="DOCKER" value={data ? (data.docker_available ? 'ONLINE' : 'OFFLINE') : '—'} />
      </div>

      {system && (
        <section className="mt-6">
          <div className="mono mb-2.5 text-[9px] tracking-[0.14em] text-faint">主机系统</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard
              label="CPU"
              value={`${system.cpu.percent.toFixed(1)}%`}
              percent={system.cpu.percent}
              level={levelOf('cpu')}
              detail={`${system.cpu.cores} 核 · 负载 ${system.cpu.load
                .map((item) => item.toFixed(2))
                .join(' / ')}`}
            />
            <MetricCard
              label="内存"
              value={`${system.memory.percent.toFixed(1)}%`}
              percent={system.memory.percent}
              level={levelOf('memory')}
              detail={`已用 ${fmtBytes(system.memory.used)} / ${fmtBytes(
                system.memory.total,
              )} · 可用 ${fmtBytes(system.memory.available)}`}
            />
            <MetricCard
              label="磁盘"
              value={`${system.disk.percent.toFixed(1)}%`}
              percent={system.disk.percent}
              level={levelOf('disk')}
              detail={`已用 ${fmtBytes(system.disk.used)} / ${fmtBytes(
                system.disk.total,
              )} · 剩余 ${fmtBytes(system.disk.free)}`}
            />
            <MetricCard
              label="系统负载"
              value={(system.cpu.load[0] ?? 0).toFixed(2)}
              percent={system.cpu.cores ? ((system.cpu.load[0] ?? 0) / system.cpu.cores) * 100 : 0}
              level={levelOf('load')}
              detail={`5 分钟 ${(system.cpu.load[1] ?? 0).toFixed(2)} · 15 分钟 ${(
                system.cpu.load[2] ?? 0
              ).toFixed(2)} · 运行 ${formatUptime(system.uptime)}`}
            />
          </div>
        </section>
      )}

      <section className="mt-6">
        <div className="mono mb-2.5 text-[9px] tracking-[0.14em] text-faint">GPU</div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {gpus.length ? (
            gpus.map((gpu) => (
              <GpuCard key={gpu.index} gpu={gpu} admin={admin} alerts={alerts} history={history} />
            ))
          ) : (
            <div className="col-span-full rounded-xl border border-line px-4 py-12 text-center text-[12px] text-faint">
              {data ? '无 GPU' : '加载中'}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
