import { useEffect, useState, type ReactNode } from 'react'
import { AlertTriangle, ArrowRight, ChevronDown, Monitor, Terminal } from 'lucide-react'
import type { Gpu, GpuHistorySample, GpuResponse, Instance, SystemAlert, User, VgpuProfile } from '../types'
import { api } from '../api'
import { NvidiaLogo } from '../components/NvidiaLogo'
import { PageHeader, UserAvatar } from '../components/ui'

const GIB = 1024 ** 3
const formatGiB = (bytes: number) => (bytes / GIB).toFixed(1)

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days} 天 ${hours} 时`
  if (hours > 0) return `${hours} 时 ${minutes} 分`
  return `${minutes} 分钟`
}

function formatCountdown(seconds?: number | null): string {
  if (seconds === undefined || seconds === null) return '—'
  if (seconds <= 0) return '已到期'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  if (days > 0) return `剩余 ${days} 天 ${hours} 时`
  const mins = Math.floor((seconds % 3600) / 60)
  if (hours > 0) return `剩余 ${hours} 时 ${mins} 分`
  return `剩余 ${Math.max(1, mins)} 分钟`
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0 bg-panel px-3 py-4 sm:p-5">
      <dt className="text-xs font-medium text-muted sm:text-sm">{label}</dt>
      <dd className="mono mt-2 text-base font-semibold leading-tight text-fg sm:text-2xl">{value}</dd>
      {sub && <dd className="mt-1.5 text-xs leading-relaxed text-muted">{sub}</dd>}
    </div>
  )
}

function MetricBar({ percent, level = '' }: { percent: number; level?: SystemAlert['level'] | '' }) {
  const width = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
  const color = level === 'critical' ? 'bg-danger' : level === 'warning' ? 'bg-warn' : 'bg-accent'
  return (
    <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-raised">
      <div className={`h-full rounded-full transition-[width] duration-300 ${color}`} style={{ width: `${width}%` }} />
    </div>
  )
}

function HostMetric({
  label,
  value,
  percent,
  detail,
  level = '',
}: {
  label: string
  value: string
  percent: number
  detail: ReactNode
  level?: SystemAlert['level'] | ''
}) {
  return (
    <div className="min-w-0 bg-panel p-4 sm:p-5">
      <dt className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-sm font-medium text-muted">
        {label}
        {level && (
          <span className={`text-xs ${level === 'critical' ? 'text-danger' : 'text-warn'}`}>
            {level === 'critical' ? '严重' : '预警'}
          </span>
        )}
      </dt>
      <dd className="mono mb-3 mt-2 text-[clamp(1.375rem,2vw,1.75rem)] font-semibold leading-none text-fg">
        {value}
      </dd>
      <dd>
        <MetricBar percent={percent} level={level} />
          <p className="mt-3 flex flex-wrap gap-x-2 text-xs leading-relaxed text-muted">{detail}</p>
      </dd>
    </div>
  )
}

function AlertRow({ alert }: { alert: SystemAlert }) {
  const critical = alert.level === 'critical'
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className={`text-xs font-medium ${critical ? 'text-danger' : 'text-warn'}`}>
          {critical ? '严重' : '预警'}
        </span>
        <span className="font-medium text-fg">{alert.title}</span>
      </div>
      <p className="mt-1 break-words text-xs leading-relaxed text-muted">{alert.message}</p>
    </li>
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
  if (points.length < 2) return <p className="text-xs text-muted">趋势数据不足</p>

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
    <div className="rounded-lg bg-canvas px-3 py-2.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
        <span>近 {Math.max(1, Math.round((points.length * 15) / 60))} 分钟趋势</span>
        <span className="flex items-center gap-3">
          <span className="text-accent">利用率</span>
          <span className="text-ok">显存</span>
        </span>
      </div>
      <svg role="img" aria-label="GPU 利用率和显存使用率趋势" viewBox={`0 0 ${w} ${h}`} className="h-12 w-full overflow-visible">
        <path d={toPath(points.map((p) => p.memory_percent))} fill="none" stroke="currentColor" strokeWidth="1.5" className="text-ok opacity-75" />
        <path d={toPath(points.map((p) => p.utilization))} fill="none" stroke="currentColor" strokeWidth="1.8" className="text-accent" />
      </svg>
    </div>
  )
}

function GpuCard({
  gpu,
  alerts,
  history,
}: {
  gpu: Gpu
  alerts: SystemAlert[]
  history: GpuHistorySample[]
}) {
  const usedGiB = (gpu.memory_used / 1024).toFixed(1)
  const totalGiB = (gpu.memory_total / 1024).toFixed(1)
  const percent = gpu.memory_total > 0 ? (gpu.memory_used / gpu.memory_total) * 100 : 0
  const tempLevel = alerts.find((item) => item.key === `gpu-temp-${gpu.index}`)?.level
  const memLevel = alerts.find((item) => item.key === `gpu-mem-${gpu.index}`)?.level
  const processes = gpu.processes ?? []
  const allocationLabel = gpu.shared_only ? '共享中' : gpu.occupied ? '独占中' : '未分配'
  const allocationColor = gpu.shared_only ? 'text-ok' : gpu.occupied ? 'text-accent' : 'text-muted'
  const temperatureColor = tempLevel === 'critical' ? 'text-danger' : tempLevel === 'warning' ? 'text-warn' : 'text-fg'

  return (
    <article className="min-w-0 self-start rounded-xl border border-line bg-panel p-4 shadow-card sm:p-5">
      <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-44">
          <h3 className="flex items-start gap-2 text-sm font-semibold leading-5 text-fg">
            <span aria-hidden="true" className="mt-0.5 shrink-0"><NvidiaLogo size={16} /></span>
            <span className="min-w-0 break-words">{gpu.name}</span>
          </h3>
          <p className="mono mt-1 pl-6 text-xs text-muted">
            GPU {String(gpu.index).padStart(2, '0')}{gpu.pstate && ` · ${gpu.pstate}`}
          </p>
        </div>
        <span className={`flex shrink-0 items-center gap-1.5 text-xs font-medium ${allocationColor}`}>
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current" />
          {allocationLabel}
        </span>
      </header>

      <dl className="mt-5 grid grid-cols-3 gap-x-2 gap-y-4">
        <div>
          <dt className="text-xs text-muted">利用率</dt>
          <dd className="mono mt-1 text-lg font-semibold leading-tight text-fg">{gpu.utilization}%</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">温度</dt>
          <dd className={`mono mt-1 text-lg font-semibold leading-tight ${temperatureColor}`}>{gpu.temperature}°C</dd>
        </div>
        <div>
          <dt className="text-xs text-muted">功耗</dt>
          <dd className="mono mt-1 text-lg font-semibold leading-tight text-fg">
            {gpu.power_draw ? `${Math.round(gpu.power_draw)}W` : '—'}
          </dd>
        </div>
        <div className="col-span-3 grid grid-cols-[auto_1fr] items-baseline gap-x-2 gap-y-2 text-xs">
          <dt className="text-muted">显存使用</dt>
          <dd className="mono text-right font-medium text-fg">
            {usedGiB} / {totalGiB} GiB
          </dd>
          <dd className="col-span-2"><MetricBar percent={percent} level={memLevel} /></dd>
        </div>
      </dl>

      <details className="group mt-4 border-t border-line">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded pt-1.5 text-xs text-muted hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
          <span className="flex-1 font-medium">趋势与占用</span>
          {(gpu.occupants.length > 0 || processes.length > 0) && (
            <span>{gpu.occupants.length} 个实例 · {processes.length} 个进程</span>
          )}
          <ChevronDown aria-hidden="true" size={15} className="shrink-0 transition-transform group-open:rotate-180" />
        </summary>
        <div className="mt-2 space-y-4">
          <GpuSparkline gpuIndex={gpu.index} history={history} />

          {gpu.occupants.length > 0 && (
            <div>
              <h4 className="mb-2 text-xs font-medium text-muted">占用实例</h4>
              <ul className="space-y-2">
                {gpu.occupants.map((occ, idx) => {
                  const displayOwner = occ.display_name || occ.username
                  return (
                    <li key={`${occ.username}/${occ.instance}/${idx}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg">
                      {displayOwner && <UserAvatar src={occ.avatar} name={displayOwner} size={18} />}
                      <span className="min-w-0 break-words">{displayOwner ? `${displayOwner} / ${occ.instance}` : occ.instance}</span>
                      {Boolean(occ.memory_gb) && <span className="mono text-muted">{occ.memory_gb} GB</span>}
                      {occ.shared && <span className="text-ok">共享</span>}
                      {(occ.idle_minutes ?? 0) >= 15 && <span className="text-warn">闲置 {occ.idle_minutes} 分钟</span>}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {processes.length > 0 && (
            <div>
              <h4 className="mb-2 text-xs font-medium text-muted">活跃进程</h4>
              <ul className="max-h-40 space-y-2 overflow-y-auto">
                {processes.map((proc) => (
                  <li key={proc.pid} className="mono flex items-center justify-between gap-2 text-xs">
                    <span className="truncate text-fg" title={proc.full_name || proc.name}>
                      {proc.name} <span className="text-muted">#{proc.pid}</span>
                    </span>
                    <span className="shrink-0 text-muted">{proc.memory_used} MiB</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>
    </article>
  )
}

const STATUS_META: Record<Instance['status'], { label: string; cls: string }> = {
  running: { label: '运行中', cls: 'bg-ok/10 text-ok' },
  stopped: { label: '已停止', cls: 'bg-raised text-muted' },
  initializing: { label: '初始化中', cls: 'bg-accent-soft text-accent' },
  expired: { label: '到期保留', cls: 'bg-warn/10 text-warn' },
  error: { label: '异常', cls: 'bg-danger/10 text-danger' },
}

function MyInstanceRow({
  instance,
  onOpenTerminal,
}: {
  instance: Instance
  onOpenTerminal: (inst: Instance) => void
}) {
  const status = STATUS_META[instance.status] ?? { label: instance.status, cls: 'bg-raised text-muted' }
  const windows = instance.runtime === 'windows'
  const gpuLabel = windows ? 'Windows 11' : instance.gpu_summary || (instance.gpu_ids?.length ? `${instance.gpu_ids.length}× GPU` : '纯 CPU')
  const host = instance.ssh_host || instance.ip_address || window.location.hostname
  const expired = instance.status === 'expired'
  const seconds = expired ? instance.retain_in_seconds : instance.expires_in_seconds
  const expiringSoon = expired || (typeof seconds === 'number' && seconds <= 3 * 86400)
  const countdown = seconds == null ? '' : formatCountdown(seconds)

  return (
    <li className="px-4 py-4 sm:px-5">
      <div className="flex flex-wrap items-start justify-between gap-x-5 gap-y-3">
        <div className="min-w-0 flex-1 basis-44">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 break-words text-sm font-semibold text-fg">{instance.name}</h3>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${status.cls}`}>{status.label}</span>
            {instance.is_collaborator && !instance.is_owner && <span className="text-xs text-muted">共创</span>}
          </div>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs leading-relaxed text-muted">
            <span className="min-w-0 break-words">{gpuLabel}</span>
            {countdown && (
              <span className={expiringSoon ? 'font-medium text-warn' : ''}>
                {expired ? `保留期 ${countdown}` : countdown}
              </span>
            )}
          </p>
          {instance.error && <p className="mt-1 truncate text-xs text-danger" title={instance.error}>{instance.error}</p>}
        </div>

        {instance.status === 'running' && (
          <div className="flex flex-wrap items-center gap-2">
            {!windows && <button
              type="button"
              onClick={() => onOpenTerminal(instance)}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-accent-soft px-3 text-xs font-medium text-accent hover:bg-raised"
            >
              <Terminal aria-hidden="true" size={14} />
              终端
            </button>}
            {instance.desktop_enabled && instance.desktop_url && (
              <a
                href={instance.desktop_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-xs text-fg hover:border-strong"
              >
                <Monitor aria-hidden="true" size={14} />
                桌面
              </a>
            )}
          </div>
        )}
      </div>

      <details className="group mt-2">
        <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded text-xs text-muted hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
          <ChevronDown aria-hidden="true" size={14} className="transition-transform group-open:rotate-180" />
          连接与配置
        </summary>
        <dl className="mt-1 grid gap-x-6 gap-y-2 rounded-lg bg-canvas px-3 py-2.5 text-xs sm:grid-cols-2">
          {!windows && (
            <div className="min-w-0">
              <dt className="text-muted">SSH</dt>
              <dd className="mono mt-1 break-all text-fg">{instance.ssh_user || 'root'}@{host}:{instance.ssh_port}</dd>
            </div>
          )}
          <div className="min-w-0">
            <dt className="text-muted">镜像</dt>
            <dd className="mono mt-1 break-all text-fg">{instance.image}</dd>
          </div>
          {Boolean(instance.cpu_limit) && (
            <div>
              <dt className="text-muted">CPU</dt>
              <dd className="mt-1 text-fg">{instance.cpu_limit} 核</dd>
            </div>
          )}
          {Boolean(instance.memory_limit_gb) && (
            <div>
              <dt className="text-muted">内存</dt>
              <dd className="mt-1 text-fg">{instance.memory_limit_gb} GB</dd>
            </div>
          )}
        </dl>
      </details>
    </li>
  )
}

function PersonalOverview({
  user,
  instances,
  profiles,
  loaded,
  onOpenTerminal,
  onNavigateInstances,
}: {
  user: User
  instances: Instance[]
  profiles: VgpuProfile[]
  loaded: boolean
  onOpenTerminal: (inst: Instance) => void
  onNavigateInstances: () => void
}) {
  const myInstances = instances
    .filter((inst) => inst.is_owner || inst.is_collaborator)
    .sort((a, b) => {
      const rank = (s: Instance['status']) => (s === 'running' ? 0 : s === 'initializing' ? 1 : s === 'expired' ? 2 : 3)
      return rank(a.status) - rank(b.status) || b.id - a.id
    })

  const ownInstances = myInstances.filter((inst) => inst.is_owner)
  const runningCount = myInstances.filter((inst) => inst.status === 'running').length
  const usedGpus = ownInstances
    .filter((inst) => inst.status === 'running' || inst.status === 'initializing')
    .reduce((sum, inst) => sum + (inst.gpu_ids?.length ?? 0), 0)
  const expiringCount = myInstances.filter(
    (inst) =>
      inst.status === 'expired' ||
      (typeof inst.expires_in_seconds === 'number' && inst.expires_in_seconds > 0 && inst.expires_in_seconds <= 3 * 86400),
  ).length
  const countedInstances = ownInstances.filter((inst) => inst.status !== 'error').length
  const instQuotaValue = user.max_instances > 0 ? `${countedInstances} / ${user.max_instances}` : `${countedInstances} 个`

  return (
    <div className="space-y-7 sm:space-y-8">
      <div className="space-y-3">
        <dl aria-label="实例与配额" className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line shadow-card">
          <Stat label="运行中" value={loaded ? `${runningCount} 个` : '—'} sub={loaded ? `共 ${myInstances.length} 个，含共创` : undefined} />
          <Stat label="实例配额" value={loaded ? instQuotaValue : '—'} sub={user.max_instances > 0 ? '名下实例' : '配额不限'} />
          <Stat label="已用 GPU" value={loaded ? `${usedGpus} 张` : '—'} sub="名下运行与初始化" />
        </dl>

        {expiringCount > 0 && (
          <button
            type="button"
            onClick={onNavigateInstances}
            className="flex min-h-12 w-full items-center gap-2.5 rounded-xl border border-line bg-panel px-4 py-3 text-left text-sm text-fg hover:border-warn"
          >
            <AlertTriangle aria-hidden="true" size={16} className="shrink-0 text-warn" />
            <span className="flex-1">{expiringCount} 个实例已到期或将在 3 天内到期</span>
            <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-accent">
              去续期 <ArrowRight aria-hidden="true" size={13} />
            </span>
          </button>
        )}
      </div>

      <section aria-labelledby="my-instances-title">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="my-instances-title" className="text-base font-semibold text-fg">我的实例</h2>
          {myInstances.length > 0 && (
            <button
              type="button"
              onClick={onNavigateInstances}
              className="inline-flex items-center gap-1.5 text-sm font-medium text-accent hover:underline"
            >
              实例管理 <ArrowRight aria-hidden="true" size={14} />
            </button>
          )}
        </div>
        {myInstances.length > 0 ? (
          <ul className="divide-y divide-line rounded-xl border border-line bg-panel shadow-card">
            {myInstances.map((inst) => (
              <MyInstanceRow key={inst.id} instance={inst} onOpenTerminal={onOpenTerminal} />
            ))}
          </ul>
        ) : (
          <div className="rounded-xl border border-line bg-panel px-5 py-7">
            <p className="text-sm text-muted">{loaded ? '暂无个人或共创实例' : '正在读取实例…'}</p>
            {loaded && (
              <button
                type="button"
                onClick={onNavigateInstances}
                className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-sm font-medium text-accent-ink hover:opacity-90"
              >
                前往创建实例
                <ArrowRight aria-hidden="true" size={14} />
              </button>
            )}
          </div>
        )}
      </section>

      <section aria-labelledby="gpu-profiles-title">
        <h2 id="gpu-profiles-title" className="mb-4 text-base font-semibold text-fg">可申请 GPU 规格</h2>
        {profiles.length > 0 ? (
          <details className="group rounded-xl border border-line bg-panel shadow-card">
            <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2 rounded-xl px-4 py-3 text-sm text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent sm:px-5 [&::-webkit-details-marker]:hidden">
              <span className="flex-1 font-medium">规格列表</span>
              <span className="text-xs text-muted">{profiles.length} 种规格</span>
              <ChevronDown aria-hidden="true" size={16} className="shrink-0 text-muted transition-transform group-open:rotate-180" />
            </summary>
            <table className="w-full table-fixed text-left text-xs sm:text-sm" aria-label="可申请 GPU 规格">
              <thead className="border-y border-line bg-canvas text-muted">
                <tr>
                  <th scope="col" className="w-1/2 px-4 py-2.5 font-medium sm:px-5">型号</th>
                  <th scope="col" className="w-1/5 px-2 py-2.5 font-medium">显存</th>
                  <th scope="col" className="px-2 py-2.5 font-medium">单实例上限</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {profiles.map((profile) => (
                  <tr key={profile.id}>
                    <th scope="row" className="break-words px-4 py-3 font-medium text-fg sm:px-5">{profile.short_name || profile.label}</th>
                    <td className="whitespace-nowrap px-2 py-3 text-muted">{profile.memory_gb} GB</td>
                    <td className="px-2 py-3 text-muted">
                      {profile.max_count_for_instance > 0 ? `${profile.max_count_for_instance} 张` : '暂不可用'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        ) : (
          <p className="rounded-xl border border-line bg-panel px-5 py-7 text-sm text-muted">
            {loaded ? '当前暂无可用 GPU 规格' : '正在读取 GPU 规格…'}
          </p>
        )}
      </section>
    </div>
  )
}

export function DashboardPage({
  user,
  admin,
  onNavigateInstances,
  onOpenTerminal,
}: {
  user: User
  admin: boolean
  onNavigateInstances: () => void
  onOpenTerminal: (inst: Instance) => void
}) {
  const [view, setView] = useState<'host' | 'mine'>(admin ? 'host' : 'mine')
  const [data, setData] = useState<GpuResponse | null>(null)
  const [instances, setInstances] = useState<Instance[]>([])
  const [history, setHistory] = useState<GpuHistorySample[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!admin && view !== 'mine') setView('mine')
  }, [admin, view])

  useEffect(() => {
    let active = true
    const load = async (silent = false) => {
      try {
        const [gpuRes, instRes, histRes] = await Promise.all([
          api.gpus(silent),
          api.instances(silent),
          admin ? api.gpuHistory(true).catch(() => ({ history: [] })) : Promise.resolve({ history: [] }),
        ])
        if (active) {
          setData(gpuRes)
          setInstances(instRes)
          setHistory(histRes.history ?? [])
          setLoaded(true)
          setError('')
        }
      } catch (err) {
        if (active) {
          setLoaded(true)
          setError(err instanceof Error ? err.message : '概览数据读取失败')
        }
      }
    }
    void load()
    const timer = window.setInterval(() => void load(true), admin ? 3000 : 5000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [admin])

  const gpus = data?.gpus ?? []
  const profiles = data?.vgpu_profiles ?? []
  const busy = gpus.filter((gpu) => gpu.occupied).length
  const free = gpus.length - busy
  const system = data?.system
  const alerts = data?.alerts ?? []
  const criticalAlert = alerts.find((alert) => alert.level === 'critical')
  const headlineAlert = criticalAlert ?? alerts[0]
  const levelOf = (key: string) => alerts.find((item) => item.key === key)?.level ?? ''

  return (
    <div className="min-w-0">
      <PageHeader
        title={admin ? '系统概览' : '我的概览'}
        action={admin && (
          <div role="group" aria-label="概览视图" className="inline-flex rounded-lg border border-line bg-panel p-1 text-sm">
            <button
              type="button"
              aria-pressed={view === 'host'}
              onClick={() => setView('host')}
              className={`rounded-md px-3 py-1.5 font-medium transition ${
                view === 'host' ? 'bg-accent text-accent-ink' : 'text-muted hover:text-fg'
              }`}
            >
              主机监控
            </button>
            <button
              type="button"
              aria-pressed={view === 'mine'}
              onClick={() => setView('mine')}
              className={`rounded-md px-3 py-1.5 font-medium transition ${
                view === 'mine' ? 'bg-accent text-accent-ink' : 'text-muted hover:text-fg'
              }`}
            >
              我的实例
            </button>
          </div>
        )}
      />

      {error && (
        <div className="mb-4 rounded-lg border border-line bg-raised px-3.5 py-2 text-[11px] text-accent">{error}</div>
      )}

      {!admin || view === 'mine' ? (
        <PersonalOverview
          user={user}
          instances={instances}
          profiles={profiles}
          loaded={loaded}
          onOpenTerminal={onOpenTerminal}
          onNavigateInstances={onNavigateInstances}
        />
      ) : (
        <div className="space-y-7 sm:space-y-8">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm text-muted">
              <span className={`inline-flex items-center gap-2 font-medium ${data?.docker_available === false ? 'text-danger' : ''}`}>
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${data ? (data.docker_available ? 'bg-ok' : 'bg-danger') : 'bg-off'}`} />
                Docker {data ? (data.docker_available ? '在线' : '离线') : '状态未知'}
              </span>
              {system && <span>已运行 {formatUptime(system.uptime)}</span>}
            </div>

            {headlineAlert && (
              <details className={`group rounded-xl border ${criticalAlert ? 'border-danger/50' : 'border-warn/50'} bg-panel`}>
                <summary className="flex min-h-12 cursor-pointer list-none items-center gap-2.5 rounded-xl px-4 py-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
                  <AlertTriangle aria-hidden="true" size={16} className={`shrink-0 ${criticalAlert ? 'text-danger' : 'text-warn'}`} />
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-fg">
                    <span className="font-semibold">{alerts.length} 条告警</span>
                    <span className="text-muted">{headlineAlert.title}</span>
                  </span>
                  <ChevronDown aria-hidden="true" size={16} className="shrink-0 text-muted transition-transform group-open:rotate-180" />
                </summary>
                <ul className="mx-4 divide-y divide-line border-t border-line">
                  {alerts.map((alert) => <AlertRow key={alert.key} alert={alert} />)}
                </ul>
              </details>
            )}
          </div>

          <section aria-labelledby="host-metrics-title">
            <h2 id="host-metrics-title" className="mb-4 text-base font-semibold text-fg">主机资源</h2>
            {system ? (
              <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line shadow-card xl:grid-cols-4">
                <HostMetric
                  label="CPU"
                  value={`${system.cpu.percent.toFixed(1)}%`}
                  percent={system.cpu.percent}
                  level={levelOf('cpu')}
                  detail={`${system.cpu.cores} 核`}
                />
                <HostMetric
                  label="内存"
                  value={`${system.memory.percent.toFixed(1)}%`}
                  percent={system.memory.percent}
                  level={levelOf('memory')}
                  detail={(
                    <>
                      <span>已用 {formatGiB(system.memory.used)} / {formatGiB(system.memory.total)} GiB</span>
                      <span>可用 {formatGiB(system.memory.available)} GiB</span>
                    </>
                  )}
                />
                <HostMetric
                  label="磁盘"
                  value={`${system.disk.percent.toFixed(1)}%`}
                  percent={system.disk.percent}
                  level={levelOf('disk')}
                  detail={(
                    <>
                      <span>已用 {formatGiB(system.disk.used)} / {formatGiB(system.disk.total)} GiB</span>
                      <span>剩余 {formatGiB(system.disk.free)} GiB</span>
                    </>
                  )}
                />
                <HostMetric
                  label="1 分钟负载"
                  value={(system.cpu.load[0] ?? 0).toFixed(2)}
                  percent={system.cpu.cores ? ((system.cpu.load[0] ?? 0) / system.cpu.cores) * 100 : 0}
                  level={levelOf('load')}
                  detail={`5 / 15 分钟 · ${(system.cpu.load[1] ?? 0).toFixed(2)} / ${(system.cpu.load[2] ?? 0).toFixed(2)}`}
                />
              </dl>
            ) : (
              <p className="rounded-xl border border-line bg-panel px-5 py-7 text-sm text-muted">
                {loaded ? '暂未获取主机指标' : '正在读取主机指标…'}
              </p>
            )}
          </section>

          <section aria-labelledby="physical-gpus-title">
            <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 id="physical-gpus-title" className="text-base font-semibold text-fg">物理 GPU</h2>
              {gpus.length > 0 && (
                <p className="text-xs text-muted">{gpus.length} 张 · {busy} 张已分配 · {free} 张未分配</p>
              )}
            </div>
            {gpus.length > 0 ? (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,320px),1fr))] gap-4 sm:gap-5">
                {gpus.map((gpu) => <GpuCard key={gpu.index} gpu={gpu} alerts={alerts} history={history} />)}
              </div>
            ) : (
              <p className="rounded-xl border border-line bg-panel px-5 py-7 text-sm text-muted">
                {loaded ? '未读取到物理 GPU' : '正在读取 GPU…'}
              </p>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
