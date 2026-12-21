import { useEffect, useState } from 'react'
import { AlertTriangle, ArrowRight, CheckCircle2, Cpu, Monitor, Terminal } from 'lucide-react'
import type { Gpu, GpuHistorySample, GpuResponse, Instance, SystemAlert, User, VgpuProfile } from '../types'
import { api } from '../api'
import { NvidiaLogo } from '../components/NvidiaLogo'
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
    <div className="min-w-0 bg-panel px-4 py-3.5">
      <div className="truncate text-[12px] text-muted">{label}</div>
      <div className="mono mt-1.5 text-[18px] font-semibold leading-none text-fg sm:text-[20px]">{value}</div>
      {sub && <div className="mt-1 truncate text-[11px] text-faint">{sub}</div>}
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
  alerts,
  history,
}: {
  gpu: Gpu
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

      <div className="mt-2 flex items-center gap-1.5 text-[13.5px] font-medium text-fg" title={gpu.name}>
        <NvidiaLogo size={16} />
        <span className="truncate">{gpu.name}</span>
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
                  {occ.memory_gb ? (
                    <span className="rounded-full border border-accent/40 px-1.5 text-[9px] text-accent">
                      {occ.memory_gb}GB
                    </span>
                  ) : null}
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

const STATUS_META: Record<Instance['status'], { label: string; cls: string }> = {
  running: { label: '运行中', cls: 'bg-ok/10 text-ok' },
  stopped: { label: '已停止', cls: 'bg-raised text-muted' },
  initializing: { label: '初始化中', cls: 'bg-accent-soft text-accent' },
  expired: { label: '到期保留', cls: 'bg-warn/10 text-warn' },
  error: { label: '异常', cls: 'bg-danger/10 text-danger' },
}

function MyInstanceCard({
  instance,
  onOpenTerminal,
  onNavigateInstances,
}: {
  instance: Instance
  onOpenTerminal: (inst: Instance) => void
  onNavigateInstances: () => void
}) {
  const statusInfo = STATUS_META[instance.status] ?? { label: instance.status, cls: 'bg-raised text-muted' }
  const gpuLabel = instance.gpu_summary || (instance.gpu_ids?.length ? `${instance.gpu_ids.length}× GPU` : '纯 CPU')
  const host = instance.ssh_host || instance.ip_address || window.location.hostname
  const countdown =
    instance.status === 'expired'
      ? `保留期 ${formatCountdown(instance.retain_in_seconds)}`
      : instance.expires_in_seconds !== undefined && instance.expires_in_seconds !== null
        ? formatCountdown(instance.expires_in_seconds)
        : ''
  const expiringSoon =
    instance.status === 'expired' ||
    (typeof instance.expires_in_seconds === 'number' && instance.expires_in_seconds > 0 && instance.expires_in_seconds <= 3 * 86400)

  return (
    <div className="flex min-w-0 flex-col justify-between rounded-xl border border-line bg-panel p-4 shadow-card">
      <div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[14px] font-semibold text-fg" title={instance.name}>
                {instance.name}
              </span>
              {instance.is_collaborator && !instance.is_owner && (
                <span className="shrink-0 rounded-full border border-accent/40 bg-accent-soft px-1.5 py-0.5 text-[10px] text-accent">
                  共创
                </span>
              )}
            </div>
            <div className="mono mt-0.5 truncate text-[11px] text-faint" title={instance.image}>
              {instance.image}
            </div>
          </div>
          <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${statusInfo.cls}`}>
            {statusInfo.label}
          </span>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-md bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent">
            <Cpu size={11} />
            {gpuLabel}
          </span>
          {instance.cpu_limit ? (
            <span className="mono rounded-md bg-raised px-2 py-0.5 text-[11px] text-muted">
              {instance.cpu_limit} 核
            </span>
          ) : null}
          {instance.memory_limit_gb ? (
            <span className="mono rounded-md bg-raised px-2 py-0.5 text-[11px] text-muted">
              {instance.memory_limit_gb} GB 内存
            </span>
          ) : null}
        </div>

        <div className="mt-3 space-y-1 text-[11.5px] text-muted">
          <div className="mono truncate" title={`${instance.ssh_user || 'root'}@${host}:${instance.ssh_port}`}>
            SSH：{instance.ssh_user || 'root'}@{host}:{instance.ssh_port}
          </div>
          {countdown && (
            <div className={`text-[11px] ${expiringSoon ? 'font-medium text-warn' : 'text-faint'}`}>
              {countdown}
            </div>
          )}
          {instance.error && (
            <div className="truncate text-[11px] text-danger" title={instance.error}>
              {instance.error}
            </div>
          )}
        </div>
      </div>

      <div className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-line pt-3">
        {instance.status === 'running' && (
          <button
            type="button"
            onClick={() => onOpenTerminal(instance)}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-accent/40 bg-accent-soft px-2.5 text-[11.5px] font-medium text-accent hover:border-accent"
          >
            <Terminal size={12} />
            终端
          </button>
        )}
        {instance.status === 'running' && instance.desktop_enabled && instance.desktop_url && (
          <a
            href={instance.desktop_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-raised px-2.5 text-[11.5px] text-fg hover:border-strong"
          >
            <Monitor size={12} />
            桌面
          </a>
        )}
        <button
          type="button"
          onClick={onNavigateInstances}
          className="ml-auto inline-flex h-7 items-center gap-1 text-[11.5px] text-muted hover:text-fg"
        >
          管理
          <ArrowRight size={12} />
        </button>
      </div>
    </div>
  )
}

function ProfileStockCard({
  profile,
  onNavigateInstances,
}: {
  profile: VgpuProfile
  onNavigateInstances: () => void
}) {
  const avail = profile.total_slices_available
  return (
    <div className="min-w-0 rounded-xl border border-line bg-panel p-4 shadow-card">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-raised">
            <NvidiaLogo size={18} />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[13.5px] font-semibold text-fg" title={profile.model_name}>
              {profile.short_name || profile.label}
            </div>
            <div className="mt-0.5 text-[11px] text-faint">
              {profile.memory_gb} GB 显存 · 弹性共享调度
            </div>
          </div>
        </div>
        <span
          className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            profile.max_count_for_instance > 0 ? 'bg-ok/10 text-ok' : 'bg-raised text-faint'
          }`}
        >
          {profile.max_count_for_instance > 0 ? '可申请' : '暂不可用'}
        </span>
      </div>
      <div className="mt-3 flex items-center justify-between border-t border-line pt-2.5 text-[11px] text-muted">
        <span>单实例最多配 {profile.max_count_for_instance} 张</span>
        {avail > 0 && (
          <button
            type="button"
            onClick={onNavigateInstances}
            className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
          >
            去创建
            <ArrowRight size={11} />
          </button>
        )}
      </div>
    </div>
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
  const expiringList = myInstances.filter(
    (inst) =>
      inst.status === 'expired' ||
      (typeof inst.expires_in_seconds === 'number' && inst.expires_in_seconds > 0 && inst.expires_in_seconds <= 3 * 86400),
  )

  const instQuotaValue = user.max_instances > 0 ? `${ownInstances.length} / ${user.max_instances}` : `${ownInstances.length} 个`

  return (
    <>
      {expiringList.length > 0 && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-warn/50 bg-warn/10 px-3.5 py-2.5 text-[12px] text-warn">
          <div className="flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            <span>
              你有 {expiringList.length} 个实例已到期或将在 3 天内到期，请及时前往实例管理续期。
            </span>
          </div>
          <button
            type="button"
            onClick={onNavigateInstances}
            className="shrink-0 rounded-md border border-warn/40 px-2.5 py-1 text-[11px] font-medium hover:bg-warn/10"
          >
            去处理
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-4">
        <Stat label="运行中实例" value={`${runningCount} / ${myInstances.length}`} sub="含本人及共创实例" />
        <Stat label="已用 GPU" value={`${usedGpus} 张`} sub="全规格无限制" />
        <Stat label="个人实例配额" value={instQuotaValue} sub={user.max_instances > 0 ? '名下实例上限' : '配额不限'} />
        <Stat
          label="到期提醒"
          value={expiringList.length > 0 ? `${expiringList.length} 个` : '正常'}
          sub={expiringList.length > 0 ? '3 天内到期或保留中' : '暂无临期实例'}
        />
      </div>

      <section className="mt-6">
        <div className="mb-2.5 flex items-center justify-between">
          <div className="mono text-[10px] tracking-[0.12em] text-faint">我的实例</div>
          <button
            type="button"
            onClick={onNavigateInstances}
            className="inline-flex items-center gap-1 text-[12px] font-medium text-accent hover:underline"
          >
            全部实例管理
            <ArrowRight size={13} />
          </button>
        </div>
        {myInstances.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {myInstances.map((inst) => (
              <MyInstanceCard
                key={inst.id}
                instance={inst}
                onOpenTerminal={onOpenTerminal}
                onNavigateInstances={onNavigateInstances}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-xl border border-line bg-panel px-4 py-10 text-center">
            <div className="text-[13px] text-muted">
              {loaded ? '你还没有创建或加入任何算力实例' : '正在加载实例...'}
            </div>
            {loaded && (
              <button
                type="button"
                onClick={onNavigateInstances}
                className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-[12px] font-medium text-white hover:opacity-90"
              >
                前往创建实例
                <ArrowRight size={13} />
              </button>
            )}
          </div>
        )}
      </section>

      <section className="mt-6">
        <div className="mono mb-2.5 text-[10px] tracking-[0.12em] text-faint">可申请 GPU 规格</div>
        {profiles.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {profiles.map((profile) => (
              <ProfileStockCard
                key={profile.id}
                profile={profile}
                onNavigateInstances={onNavigateInstances}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-xl border border-line bg-panel px-4 py-8 text-center text-[12px] text-faint">
            {loaded ? '当前暂无可用 GPU 规格' : '加载中...'}
          </div>
        )}
      </section>
    </>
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
  const levelOf = (key: string) => alerts.find((item) => item.key === key)?.level ?? ''

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageHeader title={admin ? '系统概览' : '我的概览'} />
        {admin && (
          <div className="mb-4 inline-flex rounded-lg border border-line bg-panel p-0.5 text-[12px]">
            <button
              type="button"
              onClick={() => setView('host')}
              className={`rounded-md px-3 py-1 font-medium transition ${
                view === 'host' ? 'bg-accent text-white' : 'text-muted hover:text-fg'
              }`}
            >
              主机监控
            </button>
            <button
              type="button"
              onClick={() => setView('mine')}
              className={`rounded-md px-3 py-1 font-medium transition ${
                view === 'mine' ? 'bg-accent text-white' : 'text-muted hover:text-fg'
              }`}
            >
              我的实例
            </button>
          </div>
        )}
      </div>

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
        <>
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
                  <GpuCard key={gpu.index} gpu={gpu} alerts={alerts} history={history} />
                ))
              ) : (
                <div className="col-span-full rounded-xl border border-line px-4 py-12 text-center text-[12px] text-faint">
                  {data ? '无 GPU' : '加载中'}
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  )
}
