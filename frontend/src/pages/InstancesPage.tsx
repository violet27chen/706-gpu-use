import { Fragment, useEffect, useState, type ReactNode } from 'react'
import {
  ArrowRightLeft,
  Clock,
  Copy,
  FolderOpen,
  Info,
  LogOut,
  Monitor,
  PackagePlus,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Square,
  TerminalSquare,
  Trash2,
  TrendingDown,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { Gpu, Instance, User } from '../types'
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorLine,
  PageHeader,
  ProgressBar,
  StatusBadge,
  UserAvatar,
  copyText,
} from '../components/ui'
import {
  CollaboratorsModal,
  CommitInstanceModal,
  ConfirmActionModal,
  ConfirmDestroyModal,
  CreateInstanceModal,
  DesktopModal,
  EditInstanceModal,
  InstanceDetailModal,
  RenewInstanceModal,
  RequestCollabModal,
  TransferInstanceModal,
} from '../components/Modals'
import { ImageLogo } from '../components/ImageLogo'
import { FileManagerModal } from '../components/FileManagerModal'
import { LossChartModal } from '../components/LossChartModal'
import { useContextMenu, type MenuItem } from '../components/ContextMenu'

function formatRemaining(seconds: number): string {
  if (seconds <= 0) return '即将到期'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  if (days >= 365) {
    const years = Math.floor(days / 365)
    const remDays = days % 365
    return remDays > 0 ? `${years}年${remDays}天` : `${years}年`
  }
  if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`
  if (hours > 0) return `${hours}小时`
  const mins = Math.max(1, Math.floor(seconds / 60))
  return `${mins}分钟`
}

function IconButton({
  title,
  onClick,
  disabled,
  children,
  danger,
}: {
  title: string
  onClick: () => void
  disabled?: boolean
  children: ReactNode
  danger?: boolean
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-7 w-7 items-center justify-center rounded-md border border-line disabled:cursor-not-allowed disabled:opacity-30 sm:h-6 sm:w-6 ${
        danger ? 'text-muted hover:border-fg hover:text-fg' : 'text-muted hover:border-accent hover:text-accent'
      }`}
    >
      {children}
    </button>
  )
}

function InstanceProgress({ instance }: { instance: Instance }) {
  if (instance.status !== 'initializing') return null
  return (
    <ProgressBar
      className="mt-1.5 w-[128px] max-w-full"
      value={instance.progress}
      label={instance.progress_stage || '初始化中'}
    />
  )
}

function tempTextColor(temp: number): string {
  if (temp >= 85) return 'text-danger'
  if (temp >= 75) return 'text-warn'
  return 'text-faint'
}

function utilDotColor(util: number): string {
  if (util >= 90) return 'bg-danger'
  if (util >= 75) return 'bg-warn'
  return 'bg-ok'
}

// 紧凑的 GPU 实时状态：每张卡只占一个小 chip，避免撑高实例行
// 完整的算力/显存/温度/功耗信息移到「实例详情」弹窗中展示
function GpuChips({ instance, gpuMap }: { instance: Instance; gpuMap: Map<number, Gpu> }) {
  if (instance.status !== 'running' || !instance.gpu_ids.length) return null
  const allocs = instance.gpu_allocations ?? []
  const allocByPhys = new Map(allocs.map((a) => [a.physical_gpu_id, a]))
  const metrics = instance.gpu_ids
    .map((id) => gpuMap.get(id))
    .filter((g): g is Gpu => Boolean(g))
  if (!metrics.length) return null

  return (
    <div
      className="mt-1 flex flex-wrap gap-1"
      title={instance.gpu_shared ? '显示对应虚拟 GPU 切片的显存上限与物理卡实时利用率' : 'GPU 实时状态'}
    >
      {metrics.map((gpu) => {
        const alloc = allocByPhys.get(gpu.index)
        const util = Math.max(0, Math.min(100, Math.round(gpu.utilization || 0)))
        const limitGb = alloc ? alloc.memory_gb : Math.round(gpu.memory_total / 1024)
        const usedGiB = Math.min(limitGb, gpu.memory_used / 1024).toFixed(1)
        const label = alloc
          ? `${alloc.model_name.replace('NVIDIA GeForce ', '').replace('NVIDIA ', '').replace(/\s+\d+GB$/i, '')}`
          : `${limitGb}G`
        return (
          <span
            key={gpu.index}
            className="mono inline-flex items-center gap-1 rounded border border-line bg-raised px-1.5 py-0.5 text-[9px] leading-tight text-fg"
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${utilDotColor(util)}`} />
            {label}
            <span className="text-muted">{util}%</span>
            <span className="text-faint">
              {usedGiB}/{limitGb}G
            </span>
            {gpu.temperature > 0 && (
              <span className={tempTextColor(gpu.temperature)}>{gpu.temperature}°</span>
            )}
          </span>
        )
      })}
    </div>
  )
}

export function InstancesPage({
  user,
  onOpenTerminal,
  initialImage,
  onConsumeInitialImage,
  onNavigateImages,
}: {
  user: User
  onOpenTerminal: (instance: Instance) => void
  initialImage?: string | null
  onConsumeInitialImage?: () => void
  onNavigateImages?: () => void
}) {
  const admin = user.role === 'admin'
  const { openMenu } = useContextMenu()
  const [instances, setInstances] = useState<Instance[]>([])
  const [gpuMap, setGpuMap] = useState<Map<number, Gpu>>(() => new Map())
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [creating, setCreating] = useState(false)
  const [createPresetImage, setCreatePresetImage] = useState<string | null>(null)
  const [editing, setEditing] = useState<Instance | null>(null)
  const [committing, setCommitting] = useState<Instance | null>(null)
  const [destroying, setDestroying] = useState<Instance | null>(null)
  const [desktopOpen, setDesktopOpen] = useState(false)
  const [desktopInitial, setDesktopInitial] = useState<number | null>(null)
  const [fileInstance, setFileInstance] = useState<Instance | null>(null)
  const [detailInstance, setDetailInstance] = useState<Instance | null>(null)
  const [lossInstance, setLossInstance] = useState<Instance | null>(null)
  const [renewing, setRenewing] = useState<{ instance: Instance; startAfter: boolean } | null>(null)
  const [transferring, setTransferring] = useState<Instance | null>(null)
  const [collabInstanceId, setCollabInstanceId] = useState<number | null>(null)
  const [requestingCollab, setRequestingCollab] = useState<Instance | null>(null)
  const [pendingAction, setPendingAction] = useState<{
    instance: Instance
    action: 'start' | 'stop' | 'restart'
  } | null>(null)
  const [ownerFilter, setOwnerFilter] = useState<string>('all')
  const readScopeFromPath = (): 'all' | 'mine' | 'others' => {
    const p = window.location.pathname.replace(/\/+$/, '') || '/'
    if (p === '/instances/mine') return 'mine'
    if (p === '/instances/others') return 'others'
    return 'all'
  }
  const [scopeTab, setScopeTab] = useState<'all' | 'mine' | 'others'>(readScopeFromPath)
  const [busyId, setBusyId] = useState<number | null>(null)

  const selectScopeTab = (next: 'all' | 'mine' | 'others') => {
    setScopeTab(next)
    if (next !== 'all') setOwnerFilter('all')
    const target = next === 'all' ? '/instances' : `/instances/${next}`
    if (window.location.pathname !== target) {
      window.history.pushState(null, '', target)
    }
  }

  useEffect(() => {
    const onPop = () => {
      const p = window.location.pathname.replace(/\/+$/, '') || '/'
      if (/^\/instances\/\d+\/terminal$/.test(p)) return
      if (p === '/instances' || p === '/instances/mine' || p === '/instances/others') {
        setScopeTab(readScopeFromPath())
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  useEffect(() => {
    if (initialImage) {
      setCreatePresetImage(initialImage)
      setCreating(true)
      onConsumeInitialImage?.()
    }
  }, [initialImage, onConsumeInitialImage])

  useEffect(() => {
    let active = true
    let timer = 0
    let lastGpuFetch = 0
    const load = async (silent: boolean) => {
      try {
        const now = Date.now()
        const shouldFetchGpus = now - lastGpuFetch >= 3000
        if (shouldFetchGpus) lastGpuFetch = now
        const [rows, gpuRes] = await Promise.all([
          api.instances(silent),
          shouldFetchGpus ? api.gpus(true).catch(() => null) : Promise.resolve(null),
        ])
        if (!active) return
        setInstances(rows)
        if (gpuRes) {
          const next = new Map<number, Gpu>()
          for (const g of gpuRes.gpus) next.set(g.index, g)
          setGpuMap(next)
        }
        setError('')
        const busy = rows.some((row) => row.status === 'initializing')
        timer = window.setTimeout(() => void load(true), busy ? 800 : 5000)
      } catch (err) {
        if (!active) return
        setError(err instanceof Error ? err.message : '实例列表读取失败')
        timer = window.setTimeout(() => void load(true), 5000)
      }
    }
    void load(false)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [])

  async function action(instance: Instance, actionName: 'start' | 'stop' | 'restart') {
    setBusyId(instance.id)
    setError('')
    try {
      const updated = await api.instanceAction(instance.id, actionName)
      setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败')
    } finally {
      setBusyId(null)
    }
  }

  const ACTION_META: Record<
    'start' | 'stop' | 'restart',
    { title: string; verb: string; description: string; danger: boolean }
  > = {
    start: {
      title: '启动实例',
      verb: '启动',
      description: '启动后实例将开始运行并占用对应的 GPU 与计算资源。',
      danger: false,
    },
    stop: {
      title: '停止实例',
      verb: '停止',
      description: '停止后容器内正在运行的任务会被终止，未保存的进程状态将丢失（挂载目录中的文件不受影响）。',
      danger: true,
    },
    restart: {
      title: '重启实例',
      verb: '重启',
      description: '重启会先停止再启动实例，正在运行的任务会被中断，请确认已保存工作内容。',
      danger: true,
    },
  }

  function requestAction(instance: Instance, name: 'start' | 'stop' | 'restart') {
    // 启动是安全操作，直接执行；停止/重启需要二次确认
    if (name === 'start') {
      void action(instance, 'start')
      return
    }
    setPendingAction({ instance, action: name })
  }

  function confirmPendingAction() {
    if (!pendingAction) return
    const { instance, action: name } = pendingAction
    setPendingAction(null)
    void action(instance, name)
  }

  async function destroy() {
    if (!destroying) return
    setBusyId(destroying.id)
    setError('')
    try {
      await api.destroyInstance(destroying.id)
      setInstances((rows) => rows.filter((row) => row.id !== destroying.id))
      setDestroying(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : '销毁失败')
      setDestroying(null)
    } finally {
      setBusyId(null)
    }
  }

  function canManageInstance(instance: Instance): boolean {
    if (admin) return true
    if (typeof instance.can_manage === 'boolean') return instance.can_manage
    return instance.owner === user.username
  }

  function canAdminInstance(instance: Instance): boolean {
    if (admin) return true
    if (typeof instance.can_admin_instance === 'boolean') return instance.can_admin_instance
    return instance.owner === user.username
  }

  const owners = Array.from(
    new Map(
      instances
        .filter((i) => i.owner)
        .map((i) => [i.owner!, i.owner_display_name ? `${i.owner_display_name} (${i.owner})` : i.owner!]),
    ).entries(),
  )

  const isMine = (instance: Instance) =>
    instance.owner === user.username || Boolean(instance.is_collaborator)
  const myAllInstances = instances.filter(isMine)
  const otherAllInstances = instances.filter((i) => !isMine(i))

  const visibleInstances = instances.filter((i) => {
    if (scopeTab === 'mine' && !isMine(i)) return false
    if (scopeTab === 'others' && isMine(i)) return false
    if (ownerFilter !== 'all' && i.owner !== ownerFilter) return false
    return true
  })

  const myInstances = visibleInstances.filter(isMine)
  const otherInstances = visibleInstances.filter((i) => !isMine(i))

  const desktopInstances = visibleInstances.filter(
    (item) => canManageInstance(item) && item.desktop_enabled && item.desktop_url && item.status === 'running',
  )

  function openDesktop(instance: Instance) {
    setDesktopInitial(instance.id)
    setDesktopOpen(true)
  }

  async function quickApproveCollab(instance: Instance, targetUserId: number, username: string) {
    setBusyId(instance.id)
    setError('')
    try {
      const updated = await api.approveCollaborator(instance.id, targetUserId)
      setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
      setNotice(`已同意 ${username} 加入实例 ${instance.name} 共创`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '审批失败')
    } finally {
      setBusyId(null)
    }
  }

  async function quickRejectCollab(instance: Instance, targetUserId: number, username: string) {
    setBusyId(instance.id)
    setError('')
    try {
      const updated = await api.removeCollaborator(instance.id, targetUserId)
      setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
      setNotice(`已拒绝 ${username} 对实例 ${instance.name} 的合作申请`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '拒绝失败')
    } finally {
      setBusyId(null)
    }
  }

  async function leaveCollaboration(instance: Instance) {
    setBusyId(instance.id)
    setError('')
    try {
      const updated = await api.removeCollaborator(instance.id, user.id)
      setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
      setNotice(`已退出实例 ${instance.name} 共创`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '退出失败')
    } finally {
      setBusyId(null)
    }
  }

  const pendingCollabItems = instances.flatMap((inst) =>
    canAdminInstance(inst)
      ? (inst.pending_requests ?? []).filter((req) => req.id !== user.id).map((req) => ({ instance: inst, request: req }))
      : [],
  )
  const outgoingCollabItems = instances.filter((instance) => instance.my_collab_status === 'pending')

  function buildMenu(instance: Instance): MenuItem[] {
    if (!canManageInstance(instance)) {
      const pending = instance.my_collab_status === 'pending'
      return [
        {
          label: '训练 Loss',
          icon: <TrendingDown size={13} />,
          onClick: () => setLossInstance(instance),
        },
        { divider: true },
        pending
          ? {
              label: '取消合作申请',
              icon: <X size={13} />,
              disabled: busyId === instance.id,
              onClick: () => void cancelCollabRequest(instance),
            }
          : {
              label: '申请合作',
              icon: <UserPlus size={13} />,
              onClick: () => setRequestingCollab(instance),
            },
      ]
    }
    const running = instance.status === 'running'
    const expired = instance.status === 'expired'
    const initializing = instance.status === 'initializing'
    const windows = instance.runtime === 'windows'
    const canCommit = !windows && (running || instance.status === 'stopped' || expired)
    const pendingCount = canAdminInstance(instance) ? (instance.pending_requests?.length ?? 0) : 0
    return [
      {
        label: expired ? '复原并启动' : '启动',
        icon: <Play size={13} />,
        disabled: (instance.status !== 'stopped' && !expired) || busyId === instance.id,
        onClick: () =>
          expired ? setRenewing({ instance, startAfter: true }) : requestAction(instance, 'start'),
      },
      {
        label: expired ? '仅续期' : '续期',
        icon: <Clock size={13} />,
        disabled: initializing || busyId === instance.id,
        onClick: () => setRenewing({ instance, startAfter: expired }),
      },
      {
        label: '查看详情',
        icon: <Info size={13} />,
        onClick: () => setDetailInstance(instance),
      },
      {
        label: '训练 Loss',
        icon: <TrendingDown size={13} />,
        onClick: () => setLossInstance(instance),
      },
      {
        label: '停止',
        icon: <Square size={13} />,
        disabled: !running || busyId === instance.id,
        onClick: () => requestAction(instance, 'stop'),
      },
      {
        label: '重启',
        icon: <RotateCw size={13} />,
        disabled: !running || busyId === instance.id,
        onClick: () => requestAction(instance, 'restart'),
      },
      { divider: true },
      {
        label: '终端',
        icon: <TerminalSquare size={13} />,
        disabled: !running || windows,
        onClick: () => onOpenTerminal(instance),
      },
      {
        label: '桌面',
        icon: <Monitor size={13} />,
        disabled: !instance.desktop_enabled || !running,
        onClick: () => openDesktop(instance),
      },
      {
        label: '文件',
        icon: <FolderOpen size={13} />,
        disabled: !running || windows,
        onClick: () => setFileInstance(instance),
      },
      {
        label: '打包为镜像',
        icon: <PackagePlus size={13} />,
        disabled: !canCommit,
        onClick: () => setCommitting(instance),
      },
      {
        label: pendingCount > 0 ? `共创成员（${pendingCount} 条待审批）` : '共创成员',
        icon: <Users size={13} />,
        onClick: () => setCollabInstanceId(instance.id),
      },
      {
        label: '编辑',
        icon: <Pencil size={13} />,
        disabled: initializing || windows,
        onClick: () => setEditing(instance),
      },
      ...(canAdminInstance(instance)
        ? [
            {
              label: '转移',
              icon: <ArrowRightLeft size={13} />,
              disabled: initializing || busyId === instance.id,
              onClick: () => setTransferring(instance),
            },
          ]
        : []),
      {
        label: '复制 SSH 命令',
        icon: <Copy size={13} />,
        disabled: !instance.ssh_command,
        onClick: () => void copyText(instance.ssh_command),
      },
      ...(instance.is_collaborator && !canAdminInstance(instance)
        ? [
            { divider: true as const },
            {
              label: '退出共创',
              icon: <LogOut size={13} />,
              danger: true,
              disabled: busyId === instance.id,
              onClick: () => void leaveCollaboration(instance),
            },
          ]
        : []),
      ...(canAdminInstance(instance)
        ? [
            { divider: true as const },
            {
              label: '销毁',
              icon: <Trash2 size={13} />,
              danger: true,
              disabled: initializing || busyId === instance.id,
              onClick: () => setDestroying(instance),
            },
          ]
        : []),
    ]
  }

  async function cancelCollabRequest(instance: Instance) {
    setBusyId(instance.id)
    setError('')
    try {
      const updated = await api.cancelCollaborationRequest(instance.id)
      setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
      setNotice(`已取消对实例 ${instance.name} 的合作申请`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '取消申请失败')
    } finally {
      setBusyId(null)
    }
  }

  function renderActions(instance: Instance) {
    if (!canManageInstance(instance)) {
      const pending = instance.my_collab_status === 'pending'
      return (
        <div className="flex items-center gap-1.5">
          <IconButton title="训练 Loss" onClick={() => setLossInstance(instance)}>
            <TrendingDown size={12} />
          </IconButton>
          {pending ? (
            <button
              type="button"
              onClick={() => document.getElementById('outgoing-collaboration')?.scrollIntoView({ block: 'nearest' })}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-accent/40 bg-accent-soft px-2 text-[10.5px] text-accent hover:border-accent disabled:opacity-40"
            >
              查看申请
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setRequestingCollab(instance)}
              className="inline-flex h-6 items-center gap-1 rounded-md border border-line bg-panel px-2 text-[10.5px] text-fg hover:border-accent hover:text-accent"
            >
              <UserPlus size={11} />
              申请合作
            </button>
          )}
        </div>
      )
    }
    const running = instance.status === 'running'
    const expired = instance.status === 'expired'
    const initializing = instance.status === 'initializing'
    const windows = instance.runtime === 'windows'
    const canCommit = !windows && (running || instance.status === 'stopped' || expired)
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <IconButton title="查看详情" onClick={() => setDetailInstance(instance)}>
          <Info size={12} />
        </IconButton>
        <IconButton title="训练 Loss" onClick={() => setLossInstance(instance)}>
          <TrendingDown size={12} />
        </IconButton>
        <IconButton
          title={expired ? '复原并启动' : '启动'}
          disabled={(instance.status !== 'stopped' && !expired) || busyId === instance.id}
          onClick={() =>
            expired ? setRenewing({ instance, startAfter: true }) : requestAction(instance, 'start')
          }
        >
          <Play size={12} />
        </IconButton>
        <IconButton
          title="续期"
          disabled={initializing || busyId === instance.id}
          onClick={() => setRenewing({ instance, startAfter: expired })}
        >
          <Clock size={12} />
        </IconButton>
        <IconButton
          title="停止"
          disabled={!running || busyId === instance.id}
          onClick={() => requestAction(instance, 'stop')}
        >
          <Square size={12} />
        </IconButton>
        <IconButton
          title="重启"
          disabled={!running || busyId === instance.id}
          onClick={() => requestAction(instance, 'restart')}
        >
          <RotateCw size={12} />
        </IconButton>
        <IconButton title="终端" disabled={!running || windows} onClick={() => onOpenTerminal(instance)}>
          <TerminalSquare size={12} />
        </IconButton>
        <IconButton title="文件" disabled={!running || windows} onClick={() => setFileInstance(instance)}>
          <FolderOpen size={12} />
        </IconButton>
        <IconButton
          title="打包为镜像"
          disabled={!canCommit}
          onClick={() => setCommitting(instance)}
        >
          <PackagePlus size={12} />
        </IconButton>
        <div className="relative">
          <IconButton
            title={
              (instance.pending_requests?.length ?? 0) > 0
                ? `共创成员（${instance.pending_requests!.length} 条待审批）`
                : '共创成员'
            }
            onClick={() => setCollabInstanceId(instance.id)}
          >
            <Users size={12} />
          </IconButton>
          {(instance.pending_requests?.length ?? 0) > 0 && canAdminInstance(instance) && (
            <span className="pointer-events-none absolute -right-1 -top-1 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-accent px-1 text-[9px] font-medium text-canvas">
              {instance.pending_requests!.length}
            </span>
          )}
        </div>
        <IconButton title="编辑" disabled={initializing || windows} onClick={() => setEditing(instance)}>
          <Pencil size={12} />
        </IconButton>
        {canAdminInstance(instance) && (
          <IconButton
            title="转移"
            disabled={initializing || busyId === instance.id}
            onClick={() => setTransferring(instance)}
          >
            <ArrowRightLeft size={12} />
          </IconButton>
        )}
        {canAdminInstance(instance) && (
          <IconButton
            title="销毁"
            danger
            disabled={initializing || busyId === instance.id}
            onClick={() => setDestroying(instance)}
          >
            <Trash2 size={12} />
          </IconButton>
        )}
      </div>
    )
  }

  return (
    <div className="min-w-0">
      <PageHeader
        title="实例管理"
        action={
          <div className="flex flex-wrap items-center gap-2">
            {desktopInstances.length > 0 && (
              <Button onClick={() => { setDesktopInitial(null); setDesktopOpen(true) }}>
                <Monitor aria-hidden="true" size={14} />
                桌面
              </Button>
            )}
            <Button variant="primary" onClick={() => { setCreatePresetImage(null); setCreating(true) }}>
              <Plus aria-hidden="true" size={14} />
              新建实例
            </Button>
          </div>
        }
      />

      {(otherAllInstances.length > 0 || (owners.length > 1 && scopeTab !== 'mine')) && (
          <div className="mb-4 flex flex-wrap items-center gap-2.5">
            {otherAllInstances.length > 0 && (
              <div role="group" aria-label="实例范围" className="flex flex-wrap items-center rounded-lg border border-line bg-panel p-1 text-xs sm:text-sm">
                {(
                  [
                    ['all', `全部 (${instances.length})`],
                    ['mine', `我的 (${myAllInstances.length})`],
                    ['others', `其他成员 (${otherAllInstances.length})`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={scopeTab === id}
                    onClick={() => selectScopeTab(id)}
                    className={`min-h-8 rounded-md px-2.5 transition-colors ${
                      scopeTab === id
                        ? 'bg-accent-soft font-medium text-accent'
                        : 'text-muted hover:text-fg'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {owners.length > 1 && scopeTab !== 'mine' && (
              <select
                value={ownerFilter}
                onChange={(e) => setOwnerFilter(e.target.value)}
                aria-label="按成员筛选"
                className="h-10 max-w-full rounded-lg border border-line bg-panel px-2.5 text-sm text-fg"
              >
                <option value="all">全部成员 ({instances.length})</option>
                {owners.map(([username, label]) => (
                  <option key={username} value={username}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </div>
      )}

      {notice && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-ok/60 bg-raised px-3.5 py-2 text-[11px] text-fg">
          <span>{notice}</span>
          <div className="flex items-center gap-2">
            {onNavigateImages && (
              <button
                type="button"
                onClick={onNavigateImages}
                className="text-accent hover:underline"
              >
                前往镜像管理查看
              </button>
            )}
            <button
              type="button"
              onClick={() => setNotice('')}
              className="text-muted hover:text-fg"
            >
              关闭
            </button>
          </div>
        </div>
      )}

      {pendingCollabItems.length > 0 && (
        <section aria-labelledby="incoming-collaboration-title" className="mb-4 rounded-xl border border-line bg-panel px-4 py-3.5">
          <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-medium text-accent">
            <Users size={13} />
            <h2 id="incoming-collaboration-title" className="text-sm font-semibold">待审批申请 · {pendingCollabItems.length}</h2>
          </div>
          <div className="space-y-1.5">
            {pendingCollabItems.map(({ instance, request }) => (
              <div
                key={`${instance.id}-${request.id}`}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-line bg-canvas px-3 py-2.5 text-sm"
              >
                <div className="min-w-0">
                  <span className="font-medium text-fg">
                    {request.display_name || request.username}
                  </span>
                  <span className="mx-1.5 text-muted">申请加入</span>
                  <span className="mono font-medium text-fg">{instance.name}</span>
                  {request.created_at && <span className="ml-2 text-xs text-muted">{request.created_at}</span>}
                  {request.note && <p className="mt-1 break-words text-sm text-muted">{request.note}</p>}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyId === instance.id}
                    onClick={() => void quickApproveCollab(instance, request.id, request.username)}
                    className="min-h-8 rounded-md bg-accent px-2.5 text-xs font-medium text-accent-ink hover:opacity-90 disabled:opacity-40"
                  >
                    同意
                  </button>
                  <button
                    type="button"
                    disabled={busyId === instance.id}
                    onClick={() => void quickRejectCollab(instance, request.id, request.username)}
                    className="h-6 rounded-md border border-line bg-canvas px-2.5 text-[11px] text-muted hover:border-fg hover:text-fg disabled:opacity-40"
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    onClick={() => setCollabInstanceId(instance.id)}
                    className="h-6 rounded-md border border-line bg-canvas px-2 text-[11px] text-muted hover:border-accent hover:text-accent"
                  >
                    管理
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {outgoingCollabItems.length > 0 && (
        <section id="outgoing-collaboration" aria-labelledby="outgoing-collaboration-title" className="mb-4 rounded-xl border border-line bg-panel px-4 py-3.5">
          <h2 id="outgoing-collaboration-title" className="mb-2 text-sm font-semibold text-fg">我的合作申请 · {outgoingCollabItems.length}</h2>
          <ul className="divide-y divide-line">
            {outgoingCollabItems.map((instance) => (
              <li key={instance.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-2.5 text-sm">
                <div className="min-w-0 flex-1 basis-44">
                  <div className="flex flex-wrap items-center gap-x-2">
                    <span className="break-words font-medium text-fg">{instance.name}</span>
                    <span className="text-xs text-warn">待审批</span>
                  </div>
                  <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted">
                    {instance.owner && <span>创建者 {instance.owner_display_name || instance.owner}</span>}
                    {instance.my_collab_request?.created_at && <span>{instance.my_collab_request.created_at}</span>}
                  </p>
                  {instance.my_collab_request?.note && <p className="mt-1 break-words text-sm text-fg">{instance.my_collab_request.note}</p>}
                </div>
                <Button disabled={busyId === instance.id} onClick={() => void cancelCollabRequest(instance)}>撤回申请</Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="mb-3">
        <ErrorLine message={error} />
      </div>

      <div className="hidden overflow-x-auto rounded-xl border border-line lg:block">
        <table className="w-full min-w-[1060px] border-collapse text-left">
          <thead className="bg-raised">
            <tr>
              {[
                '实例名',
                '所属用户',
                '状态',
                'GPU',
                'SSH',
                '桌面',
                '创建时间',
                '操作',
              ].map((title) => (
                <th
                  key={title}
                  className="mono border-b border-line px-3 py-2.5 text-[9px] font-normal tracking-[0.1em] text-faint"
                >
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...myInstances, ...otherInstances].map((instance, idx) => {
              const mine = isMine(instance)
              const showMineHeader = mine && idx === 0 && otherInstances.length > 0
              const showOtherHeader = !mine && idx === myInstances.length && myInstances.length > 0
              return (
                <Fragment key={instance.id}>
                  {showMineHeader && (
                    <tr className="border-b border-line bg-accent-soft/30">
                      <td colSpan={8} className="px-3 py-1.5 text-[10.5px] font-medium text-accent">
                        我的实例 · {myInstances.length}
                      </td>
                    </tr>
                  )}
                  {showOtherHeader && (
                    <tr className="border-y border-line bg-raised/70">
                      <td colSpan={8} className="px-3 py-1.5 text-[10.5px] text-muted">
                        其他成员实例 · {otherInstances.length}
                      </td>
                    </tr>
                  )}
                  <tr
                    key={instance.id}
                    onContextMenu={(event) => {
                      const menu = buildMenu(instance)
                      if (menu.length) openMenu(event, menu)
                    }}
                    className={`border-b border-line last:border-b-0 transition-colors ${
                      mine
                        ? 'border-l-2 border-l-accent bg-panel hover:bg-raised'
                        : 'border-l-2 border-l-transparent bg-canvas/50 opacity-80 hover:bg-raised hover:opacity-100'
                    }`}
                  >
                <td className="px-3 py-2.5 align-middle">
                  <div className="flex items-center gap-2.5">
                    <div
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-canvas p-1"
                      title={instance.image}
                    >
                      <ImageLogo iconKey={instance.icon_key} imageRef={instance.image} size={18} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="mono text-[12px] text-fg">{instance.name}</span>
                        {instance.owner === user.username ? (
                          <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[9px] font-medium text-accent">
                            我
                          </span>
                        ) : instance.is_collaborator ? (
                          <span className="rounded border border-accent/40 bg-accent-soft px-1.5 py-0.5 text-[9px] font-medium text-accent">
                            共创
                          </span>
                        ) : null}
                        {canAdminInstance(instance) && (instance.pending_requests?.length ?? 0) > 0 && (
                          <button
                            type="button"
                            onClick={() => setCollabInstanceId(instance.id)}
                            className="rounded bg-accent px-1.5 py-0.5 text-[9px] font-medium text-canvas hover:opacity-90"
                          >
                            {instance.pending_requests!.length} 条合作申请
                          </button>
                        )}
                      </div>
                      {instance.note && (
                        <div className="mt-0.5 max-w-[180px] truncate text-[10px] text-faint">{instance.note}</div>
                      )}
                      {instance.status === 'error' && instance.error && (
                        <div
                          className="mt-0.5 max-w-[220px] truncate text-[10px] text-accent"
                          title={instance.error}
                        >
                          {instance.error}
                        </div>
                      )}
                    </div>
                  </div>
                </td>
                <td className="px-3 py-2.5 text-[11px] text-muted">
                  <div className="flex items-center gap-2">
                    <UserAvatar
                      src={instance.owner_avatar}
                      name={instance.owner_display_name || instance.owner || '?'}
                      size={22}
                    />
                    <div>
                      {instance.owner_display_name ? (
                        <div>
                          <div className={mine ? 'font-medium text-fg' : 'text-muted'}>
                            {instance.owner_display_name}
                          </div>
                          <div className="mono text-[9px] text-faint">{instance.owner}</div>
                        </div>
                      ) : (
                        <span className={mine ? 'mono font-medium text-fg' : 'mono text-muted'}>
                          {instance.owner ?? '—'}
                        </span>
                      )}
                      {(instance.collaborators?.length ?? 0) > 0 && (
                        <div
                          className="mt-0.5 text-[9.5px] text-accent"
                          title={`共创成员：${instance.collaborators!.map((c) => c.display_name || c.username).join('、')}`}
                        >
                          +{instance.collaborators!.length} 共创
                        </div>
                      )}
                    </div>
                  </div>
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge status={instance.status} />
                    {instance.oom_killed && (
                      <span
                        className="mono rounded-full border border-danger px-1.5 py-0.5 text-[9px] text-danger"
                        title={instance.exit_reason || 'OOMKilled'}
                      >
                        OOM
                      </span>
                    )}
                    {instance.needs_recreate && instance.status === 'stopped' && (
                      <span className="mono rounded-full border border-accent/60 px-1.5 py-0.5 text-[9px] text-accent">
                        换卡待启动
                      </span>
                    )}
                    {(instance.idle_minutes ?? 0) >= 15 && instance.status === 'running' && (
                      <span className="mono rounded-full border border-warn/60 px-1.5 py-0.5 text-[9px] text-warn">
                        闲置 {instance.idle_minutes}m
                      </span>
                    )}
                  </div>
                  {instance.exit_reason && instance.status === 'stopped' && (
                    <div className="mt-0.5 max-w-[180px] truncate text-[10px] text-danger" title={instance.exit_reason}>
                      {instance.exit_reason}
                    </div>
                  )}
                  <InstanceProgress instance={instance} />
                </td>
                <td
                  className="mono whitespace-nowrap px-4 py-3 text-[11px]"
                  title={
                    instance.gpu_allocations && instance.gpu_allocations.length > 0
                      ? instance.gpu_allocations
                          .map((a) => `${a.model_name} (${a.memory_gb}GB) → 物理 GPU ${a.physical_gpu_id}`)
                          .join('\n')
                      : instance.gpu_ids.length
                        ? instance.gpu_ids.map((g) => `GPU ${g}`).join(' · ')
                        : '纯 CPU 实例'
                  }
                >
                  {instance.gpu_summary ? (
                    <div className="mb-1 text-[11px] font-medium text-fg">
                      {instance.gpu_summary}
                    </div>
                  ) : (
                    (instance.status !== 'running' || !instance.gpu_ids.some((id) => gpuMap.has(id))) && (
                      <div>
                        {instance.gpu_ids.length ? `GPU ${instance.gpu_ids.join(',')}` : '纯 CPU'}
                        {instance.gpu_shared && instance.gpu_ids.length > 0 && (
                          <span className="ml-1 rounded-full border border-ok/50 px-1 text-[9px] text-ok">共享</span>
                        )}
                      </div>
                    )
                  )}
                  <GpuChips instance={instance} gpuMap={gpuMap} />
                  {((instance.cpu_limit ?? 0) > 0 || (instance.memory_limit_gb ?? 0) > 0 || (instance.shm_size_gb ?? 0) > 0) && (
                    <div className="mt-1 text-[9.5px] text-faint">
                      {(instance.cpu_limit ?? 0) > 0 ? `${instance.cpu_limit}C ` : ''}
                      {(instance.memory_limit_gb ?? 0) > 0 ? `${instance.memory_limit_gb}G ` : ''}
                      {(instance.shm_size_gb ?? 0) > 0 ? `shm ${instance.shm_size_gb}G` : ''}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5">
                  {canManageInstance(instance) && instance.ssh_command ? (
                    <div className="flex items-center gap-2">
                      <span className="mono whitespace-nowrap text-[10px] text-muted">{instance.ssh_command}</span>
                      <CopyButton text={instance.ssh_command} label="复制 SSH 命令" />
                    </div>
                  ) : (
                    <span className="mono text-[10px] text-faint">—</span>
                  )}
                </td>
                <td className="px-3 py-2.5">
                  {canManageInstance(instance) && instance.desktop_enabled ? (
                    instance.status === 'running' ? (
                      <button
                        type="button"
                        onClick={() => openDesktop(instance)}
                        className="mono inline-flex items-center gap-1 text-[10px] text-accent hover:underline"
                        title="打开桌面"
                      >
                        :{instance.desktop_port}
                        <Monitor size={11} />
                      </button>
                    ) : (
                      <span className="mono text-[10px] text-faint">:{instance.desktop_port}</span>
                    )
                  ) : (
                    <span className="mono text-[10px] text-faint">—</span>
                  )}
                </td>
                <td className="mono px-3 py-2.5 text-[10px] text-muted">
                  <div>{instance.created_at}</div>
                  {instance.status === 'expired' && instance.retain_in_seconds != null ? (
                    <div className="mt-0.5 text-warn" title={`保留至 ${instance.retain_until} (UTC)，超期连同 /data 删除`}>
                      保留剩余 {formatRemaining(instance.retain_in_seconds)}
                    </div>
                  ) : instance.expires_in_seconds != null ? (
                    <div
                      className={`mt-0.5 ${instance.expires_in_seconds < 86400 ? 'text-warn' : 'text-faint'}`}
                      title={`到期时间 ${instance.expires_at} (UTC)`}
                    >
                      剩余 {formatRemaining(instance.expires_in_seconds)}
                    </div>
                  ) : null}
                </td>
                <td className="px-3 py-2.5">{renderActions(instance)}</td>
              </tr>
                </Fragment>
              )
            })}
          </tbody>
        </table>
        {!visibleInstances.length && <EmptyState>暂无实例</EmptyState>}
      </div>

      <div className="space-y-3 lg:hidden">
        {[...myInstances, ...otherInstances].map((instance, idx) => {
          const mine = isMine(instance)
          const showMineHeader = mine && idx === 0 && otherInstances.length > 0
          const showOtherHeader = !mine && idx === myInstances.length && myInstances.length > 0
          return (
            <Fragment key={instance.id}>
              {showMineHeader && (
                <div className="px-1 text-[11px] font-medium text-accent">
                  我的实例（{myInstances.length}）
                </div>
              )}
              {showOtherHeader && (
                <div className="px-1 pt-2 text-[11px] text-muted">
                  其他成员实例（{otherInstances.length}）· {admin ? '管理员可管理' : '只读查看'}
                </div>
              )}
              <div
                onContextMenu={(event) => {
                  const items = buildMenu(instance);
                  if (items.length) openMenu(event, items);
                }}
                className={`rounded-xl border p-3.5 ${
                  mine
                    ? 'border-accent/40 border-l-2 border-l-accent bg-panel'
                    : 'border-line bg-canvas/50 opacity-85'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-canvas p-1">
                      <ImageLogo iconKey={instance.icon_key} imageRef={instance.image} size={18} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="mono truncate text-[13px] text-fg">{instance.name}</span>
                        {mine && (
                          <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[9px] font-medium text-accent">
                            我
                          </span>
                        )}
                      </div>
                      {instance.note && <div className="mt-0.5 truncate text-[10px] text-faint">{instance.note}</div>}
                      <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-muted">
                        <UserAvatar
                          src={instance.owner_avatar}
                          name={instance.owner_display_name || instance.owner || '?'}
                          size={16}
                        />
                        <span className="truncate">
                          {instance.owner_display_name
                            ? `${instance.owner_display_name} (${instance.owner})`
                            : instance.owner ?? '—'}
                        </span>
                      </div>
                </div>
              </div>
              <StatusBadge status={instance.status} />
            </div>

            <InstanceProgress instance={instance} />

            {instance.status === 'error' && instance.error && (
              <div className="mt-2 break-words rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[10px] leading-relaxed text-accent">
                {instance.error}
              </div>
            )}

            <div className="mt-3 space-y-2 text-[11px]">
              <div>
                <div className="flex items-center justify-between gap-3">
                  <span className="shrink-0 text-muted">GPU</span>
                  <span
                    className="mono whitespace-nowrap text-right text-fg"
                    title={
                      instance.gpu_allocations && instance.gpu_allocations.length > 0
                        ? instance.gpu_allocations
                            .map((a) => `${a.model_name} (${a.memory_gb}GB) → GPU ${a.physical_gpu_id}`)
                            .join(' · ')
                        : instance.gpu_ids.length
                          ? instance.gpu_ids.map((g) => `GPU ${g}`).join(' · ')
                          : undefined
                    }
                  >
                    {instance.gpu_summary || (instance.gpu_ids.length ? `GPU ${instance.gpu_ids.join(',')}` : '纯 CPU')}
                    {!instance.gpu_summary && instance.gpu_shared && instance.gpu_ids.length > 0 && (
                      <span className="ml-1 rounded-full border border-ok/50 px-1 text-[9px] text-ok">共享</span>
                    )}
                  </span>
                </div>
                <GpuChips instance={instance} gpuMap={gpuMap} />
              </div>
              {canManageInstance(instance) && instance.ssh_command && (
                <div>
                  <div className="mb-1 text-muted">SSH</div>
                  <div className="flex items-center gap-2">
                    <code className="mono min-w-0 flex-1 break-all border border-line bg-canvas px-2 py-1.5 text-[10px] text-fg">
                      {instance.ssh_command}
                    </code>
                    <CopyButton text={instance.ssh_command} label="复制 SSH 命令" />
                  </div>
                </div>
              )}
              {canManageInstance(instance) && instance.desktop_enabled && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted">桌面</span>
                  {instance.status === 'running' ? (
                    <button
                      type="button"
                      onClick={() => openDesktop(instance)}
                      className="mono inline-flex items-center gap-1 text-[10px] text-accent hover:underline"
                    >
                      :{instance.desktop_port}
                      <Monitor size={11} />
                    </button>
                  ) : (
                    <span className="mono text-[10px] text-faint">:{instance.desktop_port}</span>
                  )}
                </div>
              )}
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted">创建时间</span>
                <span className="mono text-[10px] text-muted">{instance.created_at}</span>
              </div>
            </div>

            <div className="mt-3 border-t border-line pt-2.5">{renderActions(instance)}</div>
              </div>
            </Fragment>
          )
        })}
        {!visibleInstances.length && <EmptyState>暂无实例</EmptyState>}
      </div>

      {creating && (
        <CreateInstanceModal
          initialImage={createPresetImage}
          onClose={() => {
            setCreating(false)
            setCreatePresetImage(null)
          }}
          onCreated={(created) => {
            setInstances((rows) => [created, ...rows])
            setCreating(false)
            setCreatePresetImage(null)
          }}
        />
      )}
      {editing && (
        <EditInstanceModal
          instance={editing}
          onClose={() => setEditing(null)}
          onUpdated={(updated) => {
            setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
            setEditing(null)
          }}
        />
      )}
      {committing && (
        <CommitInstanceModal
          instance={committing}
          onClose={() => setCommitting(null)}
          onCommitted={(img) => {
            setCommitting(null)
            setNotice(`已提交打包任务「${img.name}」`)
          }}
        />
      )}
      {destroying && (
        <ConfirmDestroyModal
          instance={destroying}
          onClose={() => setDestroying(null)}
          onConfirm={() => void destroy()}
        />
      )}
      {desktopOpen && (
        <DesktopModal
          instances={instances}
          initialId={desktopInitial}
          onClose={() => setDesktopOpen(false)}
        />
      )}
      {fileInstance && (
        <FileManagerModal instance={fileInstance} onClose={() => setFileInstance(null)} />
      )}
      {detailInstance && (
        <InstanceDetailModal
          instance={detailInstance}
          gpuMap={gpuMap}
          onClose={() => setDetailInstance(null)}
        />
      )}
      {lossInstance && (
        <LossChartModal instance={lossInstance} onClose={() => setLossInstance(null)} />
      )}
      {renewing && (
        <RenewInstanceModal
          instance={renewing.instance}
          defaultStartAfter={renewing.startAfter}
          onClose={() => setRenewing(null)}
          onRenewed={(updated) => {
            setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
            setNotice(
              renewing.instance.status === 'expired'
                ? `实例 ${updated.name} 已复原并续期`
                : `实例 ${updated.name} 续期成功`,
            )
            setRenewing(null)
          }}
        />
      )}
      {transferring && (
        <TransferInstanceModal
          instance={transferring}
          onClose={() => setTransferring(null)}
          onTransferred={(updated) => {
            setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
            setNotice(`实例 ${updated.name} 已转移给 ${updated.owner}`)
            setTransferring(null)
          }}
        />
      )}
      {collabInstanceId !== null && (() => {
        const target = instances.find((item) => item.id === collabInstanceId)
        if (!target) return null
        return (
          <CollaboratorsModal
            instance={target}
            currentUser={user}
            canAdmin={canAdminInstance(target)}
            onClose={() => setCollabInstanceId(null)}
            onUpdated={(updated, message) => {
              setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
              setNotice(message)
            }}
          />
        )
      })()}
      {requestingCollab && (
        <RequestCollabModal
          instance={requestingCollab}
          onClose={() => setRequestingCollab(null)}
          onRequested={(updated) => {
            setInstances((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
            setNotice(`已向 ${updated.owner} 发送实例 ${updated.name} 的合作申请`)
            setRequestingCollab(null)
          }}
        />
      )}
      {pendingAction && (
        <ConfirmActionModal
          title={ACTION_META[pendingAction.action].title}
          confirmLabel={`确认${ACTION_META[pendingAction.action].verb}`}
          danger={ACTION_META[pendingAction.action].danger}
          onClose={() => setPendingAction(null)}
          onConfirm={confirmPendingAction}
        >
          <span className="mono text-fg">{pendingAction.instance.name}</span>
          <span className="mx-1 text-faint">·</span>
          {ACTION_META[pendingAction.action].description}
        </ConfirmActionModal>
      )}
    </div>
  )
}
