import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Cpu,
  Folder,
  FolderOpen,
  Globe,
  HardDrive,
  Lock,
  MemoryStick,
  Monitor,
  Plus,
  Search,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { Gpu, GpuResponse, HostDevice, ImageResource, Instance, InstanceMount, User } from '../types'
import {
  Button,
  CopyButton,
  ErrorLine,
  Field,
  Modal,
  ProgressBar,
  StatusBadge,
  monoInputClass,
  inputClass,
} from './ui'
import { ICON_OPTIONS, ImageLogo, inferIconKey } from './ImageLogo'
import {
  IMAGE_CATEGORIES,
  type ImageCategoryKey,
  getImageCategory,
  groupImagesByCategory,
} from '../utils/imageCategories'

function ImagePicker({
  images,
  value,
  onChange,
  matchDesktop = false,
  maxHeightClass = 'max-h-[240px]',
}: {
  images: ImageResource[]
  value: string
  onChange: (image: string) => void
  matchDesktop?: boolean
  maxHeightClass?: string
}) {
  const [category, setCategory] = useState<'all' | ImageCategoryKey>('all')
  const [query, setQuery] = useState('')

  const selectedPreset = images.find(
    (item) => item.image === value || (matchDesktop && item.desktop_image === value),
  )

  const categoryCounts = new Map<ImageCategoryKey, number>()
  for (const item of images) {
    const key = getImageCategory(item)
    categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1)
  }

  const trimmed = query.trim().toLowerCase()
  const filtered = images.filter((item) => {
    if (category !== 'all' && getImageCategory(item) !== category) return false
    if (trimmed) {
      return (
        item.name.toLowerCase().includes(trimmed) ||
        item.image_ref.toLowerCase().includes(trimmed) ||
        item.description.toLowerCase().includes(trimmed)
      )
    }
    return true
  })

  const grouped = category === 'all' && !trimmed ? groupImagesByCategory(filtered) : null

  const renderItem = (item: ImageResource) => {
    const active = value === item.image || (matchDesktop && value === item.desktop_image)
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onChange(item.image)}
        className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
          active
            ? 'border-accent bg-raised text-fg'
            : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
        }`}
      >
        <ImageLogo iconKey={item.icon_key} imageRef={item.image_ref} size={18} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[11px] font-medium text-fg">{item.name}</span>
            {item.desktop_image && (
              <span title="支持 GNOME Web 桌面" className="shrink-0 text-accent">
                <Monitor size={10} />
              </span>
            )}
            {item.visibility === 'private' ? (
              <Lock size={10} className="shrink-0 text-accent" />
            ) : (
              item.source !== 'preset' && <Globe size={10} className="shrink-0 text-ok" />
            )}
          </div>
          <div className="mono truncate text-[9px] text-faint">
            {item.local_exists ? '已缓存' : '首次拉取'}
            {item.desktop_image ? ' · 可选桌面' : ''}
            {item.owner ? ` · ${item.owner_display_name || item.owner}` : ''}
          </div>
        </div>
      </button>
    )
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索镜像名称、框架或版本…"
            className="h-8 w-full rounded-lg border border-line bg-canvas pl-8 pr-7 text-[11px] text-fg placeholder:text-faint focus:border-accent focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:text-fg"
            >
              <X size={12} />
            </button>
          )}
        </div>
        {selectedPreset && (
          <div className="flex max-w-[230px] items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft/40 px-2.5 py-1 text-[10px] text-fg">
            <ImageLogo iconKey={selectedPreset.icon_key} imageRef={selectedPreset.image_ref} size={13} />
            <span className="truncate font-medium">{selectedPreset.name}</span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={() => setCategory('all')}
          className={`h-6 rounded-md border px-2 text-[10px] transition-colors ${
            category === 'all'
              ? 'border-accent bg-raised text-fg font-medium'
              : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
          }`}
        >
          全部 ({images.length})
        </button>
        {IMAGE_CATEGORIES.filter((c) => (categoryCounts.get(c.key) ?? 0) > 0).map((cat) => (
          <button
            key={cat.key}
            type="button"
            onClick={() => setCategory(cat.key)}
            className={`h-6 rounded-md border px-2 text-[10px] transition-colors ${
              category === cat.key
                ? 'border-accent bg-raised text-fg font-medium'
                : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
            }`}
          >
            {cat.shortLabel} ({categoryCounts.get(cat.key)})
          </button>
        ))}
      </div>

      <div className={`${maxHeightClass} overflow-y-auto rounded-lg border border-line bg-canvas p-2`}>
        {filtered.length === 0 ? (
          <div className="py-5 text-center text-[11px] text-faint">无匹配镜像</div>
        ) : grouped ? (
          <div className="space-y-3">
            {grouped.map((group) => (
              <div key={group.meta.key}>
                <div className="mb-1.5 flex items-center justify-between px-0.5 text-[10px] font-medium text-muted">
                  <span>{group.meta.label}</span>
                  <span className="mono text-faint">{group.items.length}</span>
                </div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {group.items.map(renderItem)}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {filtered.map(renderItem)}
          </div>
        )}
      </div>
    </div>
  )
}

const gpuButtonClass = (active: boolean) =>
  `mono h-8 rounded-lg border px-3 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-40 ${
    active
      ? 'border-accent bg-accent text-white shadow-sm'
      : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
  }`

export function CreateInstanceModal({
  initialImage,
  onClose,
  onCreated,
}: {
  initialImage?: string | null
  onClose: () => void
  onCreated: (instance: Instance) => void
}) {
  const [images, setImages] = useState<ImageResource[]>([])
  const [gpus, setGpus] = useState<GpuResponse | null>(null)
  const [hostDevices, setHostDevices] = useState<HostDevice[]>([])
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [image, setImage] = useState(initialImage || '')
  const [gpuMode, setGpuMode] = useState<'vgpu' | 'manual'>('vgpu')
  const [vgpuCounts, setVgpuCounts] = useState<Record<string, number>>({})
  const [gpuIds, setGpuIds] = useState<number[]>([])
  const [gpuShared, setGpuShared] = useState(true)
  const [cpuLimit, setCpuLimit] = useState(0)
  const [memoryLimitGb, setMemoryLimitGb] = useState(0)
  const [shmSizeGb, setShmSizeGb] = useState(0)
  const [selectedDevices, setSelectedDevices] = useState<string[]>([])
  const [mounts, setMounts] = useState<InstanceMount[]>([])
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [sshUser, setSshUser] = useState('root')
  const [sshPassword, setSshPassword] = useState('')
  const [desktopEnabled, setDesktopEnabled] = useState(false)
  const [durationDays, setDurationDays] = useState(7)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    api
      .images('all', true)
      .then((items) => {
        if (!active) return
        const readyItems = items.filter((item) => item.status === 'ready')
        setImages(readyItems)
        if (initialImage) {
          const matched = readyItems.find((item) => item.image === initialImage)
          if (matched) {
            setImage(matched.image)
          } else if (readyItems.length) {
            setImage(readyItems[0].image)
          }
        } else if (readyItems.length) {
          setImage(readyItems[0].image)
        }
      })
      .catch(() => undefined)
    api
      .gpus(true)
      .then((data) => active && setGpus(data))
      .catch(() => undefined)
    api
      .hostDevices(true)
      .then((res) => active && setHostDevices(res.devices ?? []))
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [initialImage])

  function toggleGpu(index: number) {
    setGpuIds((current) =>
      current.includes(index) ? current.filter((id) => id !== index) : [...current, index].sort((a, b) => a - b),
    )
  }

  const vgpuProfiles = gpus?.vgpu_profiles ?? []

  // 前端镜像后端 Best-Fit Decreasing 校验，实时判断再加一张该型号是否超过宿主机剩余物理容量
  function canFitVgpuCounts(counts: Record<string, number>): boolean {
    const hostGpus = gpus?.gpus ?? []
    const wanted: number[] = []
    for (const p of vgpuProfiles) {
      const c = counts[p.id] ?? 0
      for (let i = 0; i < c; i++) wanted.push(p.memory_gb)
    }
    if (wanted.length === 0) return true
    if (wanted.length > hostGpus.length) return false
    wanted.sort((a, b) => b - a)
    const freeSlots = hostGpus
      .filter((g) => !g.exclusive)
      .map((g) => ({
        index: g.index,
        free: g.free_gb ?? Math.max(1, Math.round(g.memory_total / 1024)),
      }))
    const used = new Set<number>()
    for (const mem of wanted) {
      const candidates = freeSlots
        .filter((s) => !used.has(s.index) && s.free >= mem)
        .sort((a, b) => a.free - b.free || a.index - b.index)
      if (candidates.length === 0) return false
      used.add(candidates[0].index)
    }
    return true
  }

  function adjustVgpuCount(profileId: string, delta: number) {
    setVgpuCounts((curr) => {
      const nextVal = Math.max(0, (curr[profileId] ?? 0) + delta)
      const next = { ...curr }
      if (nextVal === 0) delete next[profileId]
      else next[profileId] = nextVal
      if (delta > 0 && !canFitVgpuCounts(next)) return curr
      return next
    })
  }

  const selectedVgpuTotalCount = Object.values(vgpuCounts).reduce((a, b) => a + b, 0)
  const selectedVgpuTotalGb = vgpuProfiles.reduce((sum, p) => sum + (vgpuCounts[p.id] ?? 0) * p.memory_gb, 0)
  const hostTotalGb = (gpus?.gpus ?? []).reduce(
    (sum, g) => sum + (g.total_gb ?? Math.max(0, Math.round(g.memory_total / 1024))),
    0,
  )
  const hostFreeGb = (gpus?.gpus ?? []).reduce(
    (sum, g) => sum + (g.exclusive ? 0 : (g.free_gb ?? Math.max(0, Math.round(g.memory_total / 1024)))),
    0,
  )


  function toggleDevice(path: string) {
    setSelectedDevices((curr) =>
      curr.includes(path) ? curr.filter((d) => d !== path) : [...curr, path],
    )
  }

  const selectedPreset = images.find((item) => item.image === image)
  const canUseDesktop = Boolean(selectedPreset?.desktop_image) || /ubuntu/i.test(image)
  const resolvedImage =
    desktopEnabled && canUseDesktop && selectedPreset?.desktop_image
      ? selectedPreset.desktop_image
      : image

  useEffect(() => {
    if (!canUseDesktop) setDesktopEnabled(false)
  }, [canUseDesktop])

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    const chosen = resolvedImage
    if (!chosen) {
      setError('请选择镜像')
      return
    }
    if (!sshUser.trim()) {
      setError('请填写 SSH 用户名')
      return
    }
    if (!sshPassword) {
      setError('请填写 SSH 密码')
      return
    }
    setBusy(true)
    try {
      const gpuRequests = Object.entries(vgpuCounts)
        .filter(([, count]) => count > 0)
        .map(([profile_id, count]) => ({ profile_id, count }))
      const useVgpu = gpuMode === 'vgpu' && vgpuProfiles.length > 0
      const created = await api.createInstance({
        name,
        note,
        image: chosen,
        gpu_ids: useVgpu ? [] : gpuIds,
        gpu_requests: useVgpu ? gpuRequests : [],
        gpu_shared: useVgpu ? true : (gpuIds.length > 0 ? gpuShared : false),
        cpu_limit: cpuLimit,
        memory_limit_gb: memoryLimitGb,
        shm_size_gb: shmSizeGb,
        devices: selectedDevices,
        mounts: mounts.filter((m) => m.target.trim().startsWith('/')),
        ssh_user: sshUser.trim(),
        ssh_password: sshPassword,
        desktop_enabled: desktopEnabled && canUseDesktop,
        duration_days: durationDays,
      })
      onCreated(created)
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="新建实例" onClose={onClose} width="max-w-2xl">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="名称">
            <input
              autoFocus
              required
              pattern="[A-Za-z0-9\-]+"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={monoInputClass}
            />
          </Field>
          <Field label="备注">
            <input value={note} onChange={(event) => setNote(event.target.value)} className={inputClass} />
          </Field>
        </div>

        <Field label="镜像">
          <ImagePicker images={images} value={image} onChange={setImage} />
        </Field>

        <Field
          label={
            gpuMode === 'vgpu' && vgpuProfiles.length > 0
              ? `GPU 规格选择${selectedVgpuTotalCount ? ` · 已选 ${selectedVgpuTotalCount} 张（${selectedVgpuTotalGb} GB）` : ' · 纯 CPU'}`
              : `GPU${gpuIds.length ? ` · ${gpuIds.length}` : ''}`
          }
        >
          <div className="space-y-2.5">
            {(gpus?.gpus.length ?? 0) > 0 && vgpuProfiles.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
                <span>
                  宿主机 {gpus?.gpus.length} 卡 · 总显存 <span className="mono text-fg">{hostTotalGb} GB</span> · 当前剩余可分配{' '}
                  <span className="mono text-ok">{hostFreeGb} GB</span>
                </span>
                <button
                  type="button"
                  onClick={() => setGpuMode((m) => (m === 'vgpu' ? 'manual' : 'vgpu'))}
                  className="text-[10.5px] text-accent hover:underline"
                >
                  {gpuMode === 'vgpu' ? '切换为手动指定物理卡号' : '返回按 GPU 型号选择'}
                </button>
              </div>
            )}

            {gpuMode === 'vgpu' && vgpuProfiles.length > 0 ? (
              <div className="space-y-2">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {vgpuProfiles.map((p) => {
                    const count = vgpuCounts[p.id] ?? 0
                    const canAdd = canFitVgpuCounts({ ...vgpuCounts, [p.id]: count + 1 })
                    return (
                      <div
                        key={p.id}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 transition-colors ${
                          count > 0
                            ? 'border-accent bg-raised'
                            : 'border-line bg-panel hover:border-strong'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[12px] font-medium text-fg">
                            {p.short_name}{' '}
                            <span className="mono text-[11px] text-accent">{p.memory_gb}GB</span>
                            {p.is_full_card && (
                              <span className="ml-1.5 rounded bg-canvas px-1 py-0.5 text-[9.5px] text-muted">整卡</span>
                            )}
                          </div>
                          <div className="mt-0.5 text-[10px] text-faint">
                            单实例最多 {p.max_count_for_instance} 张 · 全机可切 {p.total_slices_available} 张
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={count <= 0}
                            onClick={() => adjustVgpuCount(p.id, -1)}
                            className="mono flex h-6 w-6 items-center justify-center rounded border border-line bg-canvas text-[13px] text-fg hover:border-strong disabled:cursor-not-allowed disabled:opacity-35"
                            aria-label={`减少 ${p.label}`}
                          >
                            -
                          </button>
                          <span className="mono w-5 text-center text-[12px] font-medium text-fg">{count}</span>
                          <button
                            type="button"
                            disabled={!canAdd}
                            onClick={() => adjustVgpuCount(p.id, 1)}
                            className="mono flex h-6 w-6 items-center justify-center rounded border border-line bg-canvas text-[13px] text-fg hover:border-strong disabled:cursor-not-allowed disabled:opacity-35"
                            aria-label={`增加 ${p.label}`}
                          >
                            +
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 py-1.5 text-[10.5px] text-muted">
                  <span>
                    {selectedVgpuTotalCount > 0
                      ? `已选：${vgpuProfiles
                          .filter((p) => (vgpuCounts[p.id] ?? 0) > 0)
                          .map((p) => `${vgpuCounts[p.id]}× ${p.short_name} (${p.memory_gb}GB)`)
                          .join(' + ')}（容器内 nvidia-smi / PyTorch 将显示对应型号与显存）`
                      : '未选择 GPU（将创建纯 CPU 实例）；单张物理卡可切分给多个实例共享，自动校验不超过宿主机容量'}
                  </span>
                  {selectedVgpuTotalCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setVgpuCounts({})}
                      className="shrink-0 text-faint hover:text-fg"
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  {(gpus?.gpus ?? []).map((gpu) => {
                    const blocked = gpu.exclusive || (!gpuShared && gpu.occupied)
                    return (
                      <button
                        key={gpu.index}
                        type="button"
                        disabled={blocked}
                        onClick={() => toggleGpu(gpu.index)}
                        className={gpuButtonClass(gpuIds.includes(gpu.index))}
                        title={`${gpu.name}（剩余 ${gpu.free_gb ?? Math.round(gpu.memory_total / 1024)} GB）`}
                      >
                        GPU {gpu.index}
                        {gpu.free_gb !== undefined ? ` · 剩${gpu.free_gb}G` : gpu.shared_only ? ' · 共享' : ''}
                      </button>
                    )
                  })}
                  {gpus && !gpus.gpus.length && <span className="text-[11px] text-faint">无可用 GPU</span>}
                </div>
                {(gpus?.gpus.length ?? 0) > 0 && (
                  <label className="inline-flex items-center gap-2 text-[11px] text-muted">
                    <input
                      type="checkbox"
                      checked={gpuShared}
                      onChange={(e) => {
                        setGpuShared(e.target.checked)
                        if (!e.target.checked) {
                          setGpuIds((curr) => curr.filter((id) => !gpus?.gpus.find((g) => g.index === id)?.occupied))
                        }
                      }}
                      className="accent-accent"
                    />
                    <span>共享显卡</span>
                  </label>
                )}
              </div>
            )}
          </div>
        </Field>

        <Field label="使用时长">
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {DURATION_PRESETS.map((opt) => (
                <button
                  key={opt.days}
                  type="button"
                  onClick={() => setDurationDays(opt.days)}
                  className={`h-7 rounded-md border px-2.5 text-[11px] transition-colors ${
                    durationDays === opt.days
                      ? 'border-accent bg-raised font-medium text-fg'
                      : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={3650}
                required
                value={durationDays}
                onChange={(e) =>
                  setDurationDays(Math.max(1, Math.min(3650, parseInt(e.target.value, 10) || 1)))
                }
                className={`${monoInputClass} max-w-[140px]`}
              />
              <span className="text-[11px] text-muted">天</span>
            </div>
          </div>
        </Field>

        <div className="grid gap-4 md:grid-cols-2">
          <Field label="SSH 用户名">
            <input
              required
              pattern="[a-z_][a-z0-9_\-]{0,31}"
              value={sshUser}
              onChange={(event) => setSshUser(event.target.value)}
              className={monoInputClass}
            />
          </Field>
          <Field label="SSH 密码">
            <input
              required
              value={sshPassword}
              onChange={(event) => setSshPassword(event.target.value)}
              className={monoInputClass}
              autoComplete="new-password"
            />
          </Field>
        </div>

        {canUseDesktop && (
          <label className="flex h-9 items-center gap-2 rounded-lg border border-line bg-canvas px-3 text-[12px]">
            <input
              type="checkbox"
              checked={desktopEnabled}
              onChange={(event) => setDesktopEnabled(event.target.checked)}
              className="accent-accent"
            />
            <span>桌面环境</span>
          </label>
        )}

        <InstanceMountsEditor mounts={mounts} onChange={setMounts} />

        <div className="rounded-xl border border-line bg-canvas">
          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="flex w-full items-center justify-between px-3.5 py-2.5 text-[11px] text-muted hover:text-fg"
          >
            <span>高级配置</span>
            {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          {showAdvanced && (
            <div className="space-y-4 border-t border-line p-3.5">
              <div className="grid grid-cols-3 gap-3">
                <Field label="CPU 核数">
                  <input
                    type="number"
                    min={0}
                    max={256}
                    value={cpuLimit}
                    onChange={(e) => setCpuLimit(Math.max(0, Number(e.target.value) || 0))}
                    className={monoInputClass}
                  />
                </Field>
                <Field label="内存 GB">
                  <input
                    type="number"
                    min={0}
                    max={2048}
                    value={memoryLimitGb}
                    onChange={(e) => setMemoryLimitGb(Math.max(0, Number(e.target.value) || 0))}
                    className={monoInputClass}
                  />
                </Field>
                <Field label="/dev/shm GB">
                  <input
                    type="number"
                    min={0}
                    max={512}
                    value={shmSizeGb}
                    onChange={(e) => setShmSizeGb(Math.max(0, Number(e.target.value) || 0))}
                    className={monoInputClass}
                  />
                </Field>
              </div>

              <Field label="外设透传">
                {hostDevices.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {hostDevices.map((dev) => {
                      const on = selectedDevices.includes(dev.path)
                      return (
                        <button
                          key={dev.path}
                          type="button"
                          onClick={() => toggleDevice(dev.path)}
                          title={dev.category}
                          className={`mono rounded-lg border px-2 py-1 text-[10px] ${
                            on ? 'border-accent bg-raised text-accent' : 'border-line bg-panel text-muted hover:border-strong'
                          }`}
                        >
                          {dev.path}
                        </button>
                      )
                    })}
                  </div>
                ) : (
                  <div className="text-[11px] text-faint">无可用外设</div>
                )}
              </Field>
            </div>
          )}
        </div>

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '提交中…' : '创建'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function CommitInstanceModal({
  instance,
  onClose,
  onCommitted,
}: {
  instance: Instance
  onClose: () => void
  onCommitted: (image: ImageResource) => void
}) {
  const [name, setName] = useState(`${instance.name}-镜像`)
  const [tag, setTag] = useState('')
  const [iconKey, setIconKey] = useState<string>(instance.icon_key || inferIconKey(instance.image))
  const [description, setDescription] = useState(instance.note || '')
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const created = await api.commitInstance(instance.id, {
        name: name.trim(),
        tag: tag.trim(),
        icon_key: iconKey,
        description: description.trim(),
        visibility,
      })
      onCommitted(created)
    } catch (err) {
      setError(err instanceof Error ? err.message : '打包提交失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="打包为镜像" onClose={onClose} width="max-w-xl">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="镜像名称">
            <input
              autoFocus
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="标签">
            <input
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              className={monoInputClass}
            />
          </Field>
        </div>

        <Field label="可见性">
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setVisibility('private')}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border text-[12px] ${
                visibility === 'private'
                  ? 'border-accent bg-raised text-fg'
                  : 'border-line bg-canvas text-muted hover:border-strong'
              }`}
            >
              <Lock size={13} />
              私有
            </button>
            <button
              type="button"
              onClick={() => setVisibility('public')}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border text-[12px] ${
                visibility === 'public'
                  ? 'border-accent bg-raised text-fg'
                  : 'border-line bg-canvas text-muted hover:border-strong'
              }`}
            >
              <Globe size={13} />
              公开
            </button>
          </div>
        </Field>

        <Field label="图标">
          <div className="grid grid-cols-5 gap-1.5">
            {ICON_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => setIconKey(opt.key)}
                title={opt.label}
                className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border px-1.5 text-[10px] ${
                  iconKey === opt.key
                    ? 'border-accent bg-raised text-fg'
                    : 'border-line bg-canvas text-muted hover:border-strong hover:text-fg'
                }`}
              >
                <ImageLogo iconKey={opt.key} size={16} />
                <span className="hidden truncate sm:inline">{opt.label.split(' ')[0]}</span>
              </button>
            ))}
          </div>
        </Field>

        <Field label="说明">
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className={inputClass}
          />
        </Field>

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '提交打包…' : '开始打包'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function EditInstanceModal({
  instance,
  onClose,
  onUpdated,
}: {
  instance: Instance
  onClose: () => void
  onUpdated: (instance: Instance) => void
}) {
  const stopped = instance.status === 'stopped'
  const [images, setImages] = useState<ImageResource[]>([])
  const [gpus, setGpus] = useState<GpuResponse | null>(null)
  const [hostDevices, setHostDevices] = useState<HostDevice[]>([])
  const [name, setName] = useState(instance.name)
  const [note, setNote] = useState(instance.note)
  const [image, setImage] = useState(instance.image)
  const [desktopEnabled, setDesktopEnabled] = useState<boolean>(Boolean(instance.desktop_enabled))
  const [sshUser, setSshUser] = useState(instance.ssh_user)
  const [sshPassword, setSshPassword] = useState('')
  const [gpuIds, setGpuIds] = useState<number[]>(instance.gpu_ids ?? [])
  const [gpuShared, setGpuShared] = useState<boolean>(
    instance.gpu_ids?.length ? Boolean(instance.gpu_shared) : true,
  )
  const [cpuLimit, setCpuLimit] = useState<number>(instance.cpu_limit ?? 0)
  const [memoryLimitGb, setMemoryLimitGb] = useState<number>(instance.memory_limit_gb ?? 0)
  const [shmSizeGb, setShmSizeGb] = useState<number>(instance.shm_size_gb ?? 0)
  const [selectedDevices, setSelectedDevices] = useState<string[]>(instance.devices ?? [])
  const [mounts, setMounts] = useState<InstanceMount[]>(instance.mounts ?? [])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    api
      .images('all', true)
      .then((items) => {
        if (!active) return
        const ready = items.filter((item) => item.status === 'ready')
        setImages(ready)
        // 如果当前实例是桌面版镜像，回显对应基础镜像卡片
        const desktopMatch = ready.find((item) => item.desktop_image === instance.image)
        if (desktopMatch) setImage(desktopMatch.image)
      })
      .catch(() => undefined)
    api.gpus(true).then((d) => active && setGpus(d)).catch(() => undefined)
    api.hostDevices(true).then((res) => active && setHostDevices(res.devices ?? [])).catch(() => undefined)
    return () => {
      active = false
    }
  }, [instance.image])

  function toggleGpu(index: number) {
    setGpuIds((curr) =>
      curr.includes(index) ? curr.filter((id) => id !== index) : [...curr, index].sort((a, b) => a - b),
    )
  }

  const selectedPreset = images.find((item) => item.image === image || item.desktop_image === image)
  const canUseDesktop = Boolean(selectedPreset?.desktop_image) || /ubuntu/i.test(image)
  const resolvedImage =
    desktopEnabled && canUseDesktop && selectedPreset?.desktop_image
      ? selectedPreset.desktop_image
      : image

  useEffect(() => {
    if (!canUseDesktop) setDesktopEnabled(false)
  }, [canUseDesktop])

  const cleanMounts = mounts.filter((m) => m.target.trim().startsWith('/'))
  const origGpuIds = [...(instance.gpu_ids ?? [])].sort((a, b) => a - b)
  const curGpuIds = [...gpuIds].sort((a, b) => a - b)
  const hardwareChanged =
    JSON.stringify(curGpuIds) !== JSON.stringify(origGpuIds) ||
    (curGpuIds.length > 0 ? gpuShared : false) !== Boolean(instance.gpu_shared) ||
    cpuLimit !== (instance.cpu_limit ?? 0) ||
    memoryLimitGb !== (instance.memory_limit_gb ?? 0) ||
    shmSizeGb !== (instance.shm_size_gb ?? 0) ||
    JSON.stringify(selectedDevices) !== JSON.stringify(instance.devices ?? []) ||
    JSON.stringify(cleanMounts) !== JSON.stringify(instance.mounts ?? []) ||
    resolvedImage !== instance.image ||
    desktopEnabled !== Boolean(instance.desktop_enabled)

  const willRestart = !stopped && hardwareChanged

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    if (!sshUser.trim()) {
      setError('请填写 SSH 用户名')
      return
    }
    setBusy(true)
    try {
      const updated = await api.updateInstance(instance.id, {
        name,
        note,
        image: resolvedImage,
        desktop_enabled: desktopEnabled && canUseDesktop,
        ssh_user: sshUser.trim(),
        ...(sshPassword ? { ssh_password: sshPassword } : {}),
        gpu_ids: gpuIds,
        gpu_shared: gpuIds.length > 0 ? gpuShared : false,
        cpu_limit: cpuLimit,
        memory_limit_gb: memoryLimitGb,
        shm_size_gb: shmSizeGb,
        devices: selectedDevices,
        mounts: cleanMounts,
        apply_restart: willRestart,
      })
      onUpdated(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const origGpuSet = new Set(instance.gpu_ids ?? [])

  return (
    <Modal title="编辑实例" onClose={onClose} width="max-w-2xl">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="名称">
            <input
              autoFocus
              required
              pattern="[A-Za-z0-9\-]+"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={monoInputClass}
            />
          </Field>
          <Field label="备注">
            <input value={note} onChange={(event) => setNote(event.target.value)} className={inputClass} />
          </Field>
        </div>

        <Field label="镜像">
          <div className="space-y-2">
            <ImagePicker
              images={images}
              value={image}
              onChange={setImage}
              matchDesktop
              maxHeightClass="max-h-[210px]"
            />
            {canUseDesktop && (
              <label className="inline-flex items-center gap-2 text-[11px] text-muted">
                <input
                  type="checkbox"
                  checked={desktopEnabled}
                  onChange={(e) => setDesktopEnabled(e.target.checked)}
                  className="accent-accent"
                />
                <span>启用远程桌面</span>
              </label>
            )}
          </div>
        </Field>

        <div className="space-y-3 rounded-xl border border-line bg-canvas p-3.5">
          <Field label={`GPU${gpuIds.length ? ` · ${gpuIds.length}` : ''}`}>
            <div className="flex flex-wrap items-center gap-2">
              {(gpus?.gpus ?? []).map((gpu) => {
                const mine = origGpuSet.has(gpu.index)
                const blocked = !mine && (gpu.exclusive || (!gpuShared && gpu.occupied))
                return (
                  <button
                    key={gpu.index}
                    type="button"
                    disabled={blocked}
                    onClick={() => toggleGpu(gpu.index)}
                    className={gpuButtonClass(gpuIds.includes(gpu.index))}
                    title={gpu.name}
                  >
                    GPU {gpu.index}
                    {gpu.shared_only ? ' · 共享' : !mine && gpu.occupied ? ' · 占' : ''}
                  </button>
                )
              })}
              {gpus && !gpus.gpus.length && <span className="text-[11px] text-faint">无可用 GPU</span>}
            </div>
            {(gpus?.gpus.length ?? 0) > 0 && (
              <label className="mt-2 inline-flex items-center gap-2 text-[11px] text-muted">
                <input
                  type="checkbox"
                  checked={gpuShared}
                  onChange={(e) => setGpuShared(e.target.checked)}
                  className="accent-accent"
                />
                <span>共享显卡</span>
              </label>
            )}
          </Field>

          <div className="grid grid-cols-3 gap-3">
            <Field label="CPU 核数">
              <input
                type="number"
                min={0}
                max={256}
                value={cpuLimit}
                onChange={(e) => setCpuLimit(Math.max(0, Number(e.target.value) || 0))}
                className={monoInputClass}
              />
            </Field>
            <Field label="内存 GB">
              <input
                type="number"
                min={0}
                max={2048}
                value={memoryLimitGb}
                onChange={(e) => setMemoryLimitGb(Math.max(0, Number(e.target.value) || 0))}
                className={monoInputClass}
              />
            </Field>
            <Field label="/dev/shm GB">
              <input
                type="number"
                min={0}
                max={512}
                value={shmSizeGb}
                onChange={(e) => setShmSizeGb(Math.max(0, Number(e.target.value) || 0))}
                className={monoInputClass}
              />
            </Field>
          </div>

          {hostDevices.length > 0 && (
            <Field label="外设透传">
              <div className="flex flex-wrap gap-1.5">
                {hostDevices.map((dev) => {
                  const on = selectedDevices.includes(dev.path)
                  return (
                    <button
                      key={dev.path}
                      type="button"
                      onClick={() =>
                        setSelectedDevices((curr) =>
                          curr.includes(dev.path) ? curr.filter((d) => d !== dev.path) : [...curr, dev.path],
                        )
                      }
                      className={`mono rounded-lg border px-2 py-1 text-[10px] ${
                        on ? 'border-accent bg-raised text-accent' : 'border-line bg-panel text-muted'
                      }`}
                    >
                      {dev.path}
                    </button>
                  )
                })}
              </div>
            </Field>
          )}

          <InstanceMountsEditor mounts={mounts} onChange={setMounts} />
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <Field label="SSH 用户名">
            <input
              required
              pattern="[a-z_][a-z0-9_\-]{0,31}"
              value={sshUser}
              onChange={(event) => setSshUser(event.target.value)}
              className={monoInputClass}
            />
          </Field>
          <Field label="SSH 密码">
            <input
              value={sshPassword}
              onChange={(event) => setSshPassword(event.target.value)}
              className={monoInputClass}
              autoComplete="new-password"
            />
          </Field>
        </div>

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '保存中…' : willRestart ? '保存并重启生效' : '保存'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function ConfirmDestroyModal({
  instance,
  onClose,
  onConfirm,
}: {
  instance: Instance
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <Modal title="销毁实例" onClose={onClose}>
      <div className="flex items-center gap-3 rounded-lg border border-line bg-raised px-3.5 py-3 text-[12px]">
        <AlertTriangle size={16} className="shrink-0 text-accent" />
        <span>
          确认销毁 <span className="mono text-fg">{instance.name}</span>？容器与实例数据将一并删除。
        </span>
      </div>
      <div className="mt-5 flex justify-end gap-2 border-t border-line pt-4">
        <Button onClick={onClose}>取消</Button>
        <Button variant="danger" onClick={onConfirm}>
          销毁
        </Button>
      </div>
    </Modal>
  )
}

// 通用二次确认弹窗：用于停止 / 重启等有副作用的操作
export function ConfirmActionModal({
  title,
  confirmLabel = '确认',
  danger = false,
  children,
  onClose,
  onConfirm,
}: {
  title: string
  confirmLabel?: string
  danger?: boolean
  children: ReactNode
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <Modal title={title} onClose={onClose}>
      <div
        className={`flex items-start gap-3 rounded-lg border px-3.5 py-3 text-[12px] leading-relaxed ${
          danger ? 'border-danger/30 bg-danger/5' : 'border-line bg-raised'
        }`}
      >
        <AlertTriangle size={16} className={`mt-0.5 shrink-0 ${danger ? 'text-danger' : 'text-accent'}`} />
        <div className="text-muted">{children}</div>
      </div>
      <div className="mt-5 flex justify-end gap-2 border-t border-line pt-4">
        <Button onClick={onClose}>取消</Button>
        <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  )
}

// 实例详情：集中展示 CPU / 内存 / GPU 等资源信息
export function InstanceDetailModal({
  instance,
  gpuMap,
  onClose,
}: {
  instance: Instance
  gpuMap: Map<number, Gpu>
  onClose: () => void
}) {
  const running = instance.status === 'running'
  const gpuMetrics = instance.gpu_ids
    .map((id) => gpuMap.get(id))
    .filter((g): g is Gpu => Boolean(g))

  const barColor = (pct: number, base: string) => (pct >= 90 ? 'bg-danger' : pct >= 75 ? 'bg-warn' : base)
  const tempColor = (temp: number) => (temp >= 85 ? 'text-danger' : temp >= 75 ? 'text-warn' : 'text-muted')

  const InfoRow = ({ label, children }: { label: string; children: ReactNode }) => (
    <div className="flex items-start justify-between gap-4 border-b border-line py-2 last:border-b-0">
      <span className="shrink-0 text-[11px] text-muted">{label}</span>
      <span className="mono min-w-0 break-all text-right text-[11px] text-fg">{children}</span>
    </div>
  )

  return (
    <Modal title="实例详情" onClose={onClose} width="max-w-2xl">
      <div className="space-y-4">
        {/* 概览 */}
        <div className="flex items-start gap-3 rounded-xl border border-line bg-raised px-3.5 py-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas p-1">
            <ImageLogo iconKey={instance.icon_key} imageRef={instance.image} size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="mono truncate text-[13px] text-fg">{instance.name}</div>
            <div className="mt-0.5 truncate text-[10px] text-faint" title={instance.image}>
              {instance.image}
            </div>
            {instance.note && <div className="mt-1 text-[11px] text-muted">{instance.note}</div>}
          </div>
          <StatusBadge status={instance.status} />
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {/* 资源配置 */}
          <section className="rounded-xl border border-line">
            <div className="flex items-center gap-1.5 border-b border-line px-3.5 py-2 text-[11px] font-medium text-fg">
              <Cpu size={13} className="text-accent" />
              资源配置
            </div>
            <div className="px-3.5 py-1">
              <InfoRow label="CPU 核数">
                {(instance.cpu_limit ?? 0) > 0 ? `${instance.cpu_limit} 核` : '不限制'}
              </InfoRow>
              <InfoRow label="内存">
                {(instance.memory_limit_gb ?? 0) > 0 ? `${instance.memory_limit_gb} GB` : '不限制'}
              </InfoRow>
              <InfoRow label="/dev/shm">
                {(instance.shm_size_gb ?? 0) > 0 ? `${instance.shm_size_gb} GB` : '默认 64M'}
              </InfoRow>
              <InfoRow label="GPU 数量">
                {instance.gpu_ids.length ? `${instance.gpu_ids.length} 张${instance.gpu_shared ? ' · 共享' : ''}` : '纯 CPU'}
              </InfoRow>
              <InfoRow label="GPU 编号">
                {instance.gpu_ids.length ? instance.gpu_ids.map((g) => `GPU ${g}`).join(' · ') : '—'}
              </InfoRow>
            </div>
          </section>

          {/* 基础信息 */}
          <section className="rounded-xl border border-line">
            <div className="border-b border-line px-3.5 py-2 text-[11px] font-medium text-fg">基础信息</div>
            <div className="px-3.5 py-1">
              <InfoRow label="实例 ID">{instance.id}</InfoRow>
              <InfoRow label="状态">{instance.status}</InfoRow>
              {instance.owner && (
                <InfoRow label="所属用户">
                  {instance.owner_display_name ? `${instance.owner_display_name} (${instance.owner})` : instance.owner}
                </InfoRow>
              )}
              <InfoRow label="创建时间">{instance.created_at}</InfoRow>
              <InfoRow label="SSH 用户">{instance.ssh_user}</InfoRow>
              <InfoRow label="SSH 地址">
                {instance.ssh_host}:{instance.ssh_port}
              </InfoRow>
              {instance.desktop_enabled && (
                <InfoRow label="桌面端口">
                  <span className="inline-flex items-center gap-1">
                    <Monitor size={11} className="inline text-accent" />
                    :{instance.desktop_port}
                  </span>
                </InfoRow>
              )}
            </div>
          </section>
        </div>

        <section className="rounded-xl border border-line">
          <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2">
            <span className="text-[11px] font-medium text-fg">连接命令</span>
            <CopyButton text={instance.ssh_command} label="复制 SSH 命令" />
          </div>
          <div className="mono break-all px-3.5 py-2.5 text-[11px] text-fg">{instance.ssh_command}</div>
        </section>

        {/* GPU 实时状态 */}
        <section className="rounded-xl border border-line">
          <div className="flex items-center gap-1.5 border-b border-line px-3.5 py-2 text-[11px] font-medium text-fg">
            <MemoryStick size={13} className="text-accent" />
            GPU 实时状态
            {!running && <span className="ml-auto text-[10px] font-normal text-faint">实例未运行，暂无实时数据</span>}
          </div>
          {running && gpuMetrics.length > 0 ? (
            <div className="space-y-3 p-3.5">
              {gpuMetrics.map((gpu) => {
                const util = Math.max(0, Math.min(100, Math.round(gpu.utilization || 0)))
                const memPct =
                  gpu.memory_total > 0
                    ? Math.max(0, Math.min(100, (gpu.memory_used / gpu.memory_total) * 100))
                    : 0
                const usedGiB = (gpu.memory_used / 1024).toFixed(1)
                const totalGiB = (gpu.memory_total / 1024).toFixed(0)
                const powerText = gpu.power_draw ? `${Math.round(gpu.power_draw)}W` : ''
                return (
                  <div key={gpu.index} className="rounded-lg border border-line bg-canvas p-3">
                    <div className="mono mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-fg">GPU {gpu.index}</span>
                        {instance.gpu_shared && (
                          <span className="rounded-full border border-ok/40 px-1.5 text-[9.5px] text-ok">共享</span>
                        )}
                        <span className="text-faint">{gpu.name}</span>
                      </div>
                      <div className="flex items-center gap-2.5 text-muted">
                        {gpu.temperature > 0 && (
                          <span className={tempColor(gpu.temperature)}>{gpu.temperature}°C</span>
                        )}
                        {powerText && <span>{powerText}</span>}
                        {gpu.pstate && <span>{gpu.pstate}</span>}
                      </div>
                    </div>
                    <div className="space-y-2">
                      <div className="flex items-center gap-2.5">
                        <span className="w-12 shrink-0 text-[10px] text-muted">算力</span>
                        <ProgressBar value={util} className="flex-1" />
                      </div>
                      <div className="flex items-center gap-2.5">
                        <span className="w-12 shrink-0 text-[10px] text-muted">显存</span>
                        <div className="flex-1">
                          <ProgressBar value={memPct} className="w-full" />
                          <div className="mono mt-0.5 text-right text-[9px] text-faint">
                            {usedGiB} / {totalGiB} GiB
                          </div>
                        </div>
                      </div>
                    </div>
                    {Boolean(gpu.processes?.length) && (
                      <div className="mt-2 border-t border-line pt-2">
                        <div className="mb-1 text-[10px] text-muted">占用进程</div>
                        <div className="space-y-0.5">
                          {gpu.processes!.slice(0, 5).map((proc) => (
                            <div
                              key={proc.pid}
                              className="mono flex items-center justify-between gap-2 text-[10px] text-muted"
                            >
                              <span className="truncate" title={proc.full_name || proc.name}>
                                {proc.name}
                              </span>
                              <span className="shrink-0 text-faint">{(proc.memory_used / 1024).toFixed(1)}G</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="px-3.5 py-8 text-center text-[11px] text-faint">
              {running ? '暂无 GPU 监控数据' : '实例运行后可查看 GPU 实时状态'}
            </div>
          )}
        </section>

        {/* 挂载与外设 */}
        {(Boolean(instance.mounts?.length) || Boolean(instance.devices?.length)) && (
          <section className="rounded-xl border border-line">
            <div className="border-b border-line px-3.5 py-2 text-[11px] font-medium text-fg">挂载与外设</div>
            <div className="px-3.5 py-1">
              {instance.mounts?.map((mount, idx) => (
                <InfoRow key={`mount-${idx}`} label={`挂载 ${idx + 1}`}>
                  /{mount.source} → {mount.target}
                  {mount.readonly ? ' · 只读' : ''}
                </InfoRow>
              ))}
              {Boolean(instance.devices?.length) && (
                <InfoRow label="外设透传">{instance.devices!.join(' · ')}</InfoRow>
              )}
            </div>
          </section>
        )}

        {(instance.error || instance.exit_reason) && (
          <div className="rounded-lg border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-[11px] leading-relaxed text-danger">
            {instance.error || instance.exit_reason}
          </div>
        )}

        <div className="flex justify-end border-t border-line pt-4">
          <Button variant="primary" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
    </Modal>
  )
}

const DURATION_PRESETS: Array<{ label: string; days: number }> = [
  { label: '1 天', days: 1 },
  { label: '3 天', days: 3 },
  { label: '7 天', days: 7 },
  { label: '15 天', days: 15 },
  { label: '30 天', days: 30 },
  { label: '90 天', days: 90 },
  { label: '1 年', days: 365 },
  { label: '10 年', days: 3650 },
]

export function RenewInstanceModal({
  instance,
  defaultStartAfter = false,
  onClose,
  onRenewed,
}: {
  instance: Instance
  defaultStartAfter?: boolean
  onClose: () => void
  onRenewed: (instance: Instance) => void
}) {
  const isExpired = instance.status === 'expired'
  const [days, setDays] = useState(7)
  const [startAfter, setStartAfter] = useState(isExpired ? true : defaultStartAfter)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    const parsed = Math.floor(Number(days))
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 3650) {
      setError('续期天数需在 1～3650 天之间')
      return
    }
    setBusy(true)
    try {
      const updated = await api.renewInstance(
        instance.id,
        parsed,
        instance.status !== 'running' && startAfter,
      )
      onRenewed(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : '续期失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title={isExpired ? '复原并续期' : '续期实例'} onClose={onClose} width="max-w-md">
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center justify-between rounded-lg border border-line bg-canvas px-3 py-2 text-[11px]">
          <span className="mono font-medium text-fg">{instance.name}</span>
          {isExpired ? (
            <span className="text-warn">到期保留中</span>
          ) : instance.expires_at ? (
            <span className="mono text-muted">到期 {instance.expires_at}</span>
          ) : null}
        </div>

        <Field label="续期时长">
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {DURATION_PRESETS.map((opt) => (
                <button
                  key={opt.days}
                  type="button"
                  onClick={() => setDays(opt.days)}
                  className={`h-7 rounded-md border px-2.5 text-[11px] transition-colors ${
                    days === opt.days
                      ? 'border-accent bg-raised font-medium text-fg'
                      : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
                  }`}
                >
                  +{opt.label}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={3650}
                required
                value={days}
                onChange={(e) => setDays(Math.max(1, Math.min(3650, parseInt(e.target.value, 10) || 1)))}
                className={`${monoInputClass} max-w-[140px]`}
              />
              <span className="shrink-0 text-[11px] text-muted">天</span>
            </div>
          </div>
        </Field>

        {instance.status !== 'running' && (
          <label className="flex h-9 items-center gap-2 rounded-lg border border-line bg-canvas px-3 text-[12px]">
            <input
              type="checkbox"
              checked={startAfter}
              onChange={(e) => setStartAfter(e.target.checked)}
              className="accent-accent"
            />
            <span>续期后立即启动</span>
          </label>
        )}

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '处理中…' : isExpired && startAfter ? '复原并启动' : '确认续期'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function TransferInstanceModal({
  instance,
  onClose,
  onTransferred,
}: {
  instance: Instance
  onClose: () => void
  onTransferred: (instance: Instance) => void
}) {
  const [users, setUsers] = useState<Array<{ id: number; username: string; display_name: string; role: string }>>([])
  const [loading, setLoading] = useState(true)
  const [targetUserId, setTargetUserId] = useState<number>(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    api
      .userChoices()
      .then((rows) => {
        if (!alive) return
        const candidates = rows.filter((u) => u.id !== instance.owner_id)
        setUsers(candidates)
        if (candidates.length > 0) setTargetUserId(candidates[0].id)
      })
      .catch((err) => {
        if (!alive) return
        setError(err instanceof Error ? err.message : '加载成员列表失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [instance.owner_id])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!targetUserId) {
      setError('请选择目标成员')
      return
    }
    setError('')
    setBusy(true)
    try {
      const updated = await api.transferInstance(instance.id, targetUserId)
      onTransferred(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : '转移失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="转移实例" onClose={onClose} width="max-w-md">
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center justify-between rounded-lg border border-line bg-canvas px-3 py-2 text-[11px]">
          <span className="mono font-medium text-fg">{instance.name}</span>
          <span className="text-muted">
            当前归属 <span className="mono text-fg">{instance.owner}</span>
          </span>
        </div>

        <Field label="转移给成员">
          {loading ? (
            <div className="flex h-9 items-center rounded-lg border border-line bg-canvas px-3 text-[12px] text-muted">
              正在加载成员列表…
            </div>
          ) : users.length === 0 ? (
            <div className="flex h-9 items-center rounded-lg border border-line bg-canvas px-3 text-[12px] text-muted">
              暂无可转移的其他成员
            </div>
          ) : (
            <select
              value={targetUserId}
              onChange={(e) => setTargetUserId(Number(e.target.value))}
              className={inputClass}
              disabled={busy}
            >
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.display_name ? `${u.display_name} · ${u.username}` : u.username}
                </option>
              ))}
            </select>
          )}
        </Field>

        <div className="rounded-lg border border-line bg-canvas px-3 py-2 text-[11px] leading-relaxed text-muted">
          转移后容器不中断运行，数据盘、SSH、文件管理与训练 Loss 权限将立即归属目标成员。
        </div>

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy || loading || users.length === 0}>
            {busy ? '转移中…' : '确认转移'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function CollaboratorsModal({
  instance,
  currentUser,
  canAdmin,
  onClose,
  onUpdated,
}: {
  instance: Instance
  currentUser: User
  canAdmin: boolean
  onClose: () => void
  onUpdated: (instance: Instance, message: string) => void
}) {
  const [users, setUsers] = useState<Array<{ id: number; username: string; display_name: string; role: string }>>([])
  const [loading, setLoading] = useState(canAdmin)
  const [selectedUserId, setSelectedUserId] = useState<number>(0)
  const [busyKey, setBusyKey] = useState('')
  const [error, setError] = useState('')

  const collaborators = instance.collaborators ?? []
  const pendingRequests = instance.pending_requests ?? []
  const existingIds = new Set<number>([
    ...(instance.owner_id ? [instance.owner_id] : []),
    ...collaborators.map((c) => c.id),
  ])
  const candidates = users.filter((u) => !existingIds.has(u.id))

  useEffect(() => {
    if (!canAdmin) return
    let alive = true
    api
      .userChoices()
      .then((rows) => {
        if (!alive) return
        setUsers(rows)
      })
      .catch((err) => {
        if (!alive) return
        setError(err instanceof Error ? err.message : '加载成员列表失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [canAdmin])

  useEffect(() => {
    if (candidates.length === 0) {
      setSelectedUserId(0)
    } else if (!candidates.some((u) => u.id === selectedUserId)) {
      setSelectedUserId(candidates[0].id)
    }
  }, [candidates, selectedUserId])

  async function handleAdd(event: FormEvent) {
    event.preventDefault()
    if (!selectedUserId) return
    setError('')
    setBusyKey('add')
    try {
      const updated = await api.addCollaborator(instance.id, selectedUserId)
      const picked = users.find((u) => u.id === selectedUserId)
      onUpdated(updated, `已添加 ${picked?.username ?? '成员'} 加入实例共创`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加失败')
    } finally {
      setBusyKey('')
    }
  }

  async function handleApprove(userId: number, username: string) {
    setError('')
    setBusyKey(`approve-${userId}`)
    try {
      const updated = await api.approveCollaborator(instance.id, userId)
      onUpdated(updated, `已同意 ${username} 加入实例共创`)
    } catch (err) {
      setError(err instanceof Error ? err.message : '审批失败')
    } finally {
      setBusyKey('')
    }
  }

  async function handleRemove(userId: number, username: string, label: string) {
    setError('')
    setBusyKey(`remove-${userId}`)
    try {
      const updated = await api.removeCollaborator(instance.id, userId)
      onUpdated(updated, label)
      if (userId === currentUser.id) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败')
    } finally {
      setBusyKey('')
    }
  }

  return (
    <Modal title="实例共创" onClose={onClose} width="max-w-lg">
      <div className="space-y-4">
        <div className="flex items-center justify-between rounded-lg border border-line bg-canvas px-3 py-2 text-[11px]">
          <span className="mono font-medium text-fg">{instance.name}</span>
          <span className="text-muted">
            创建者 <span className="mono text-fg">{instance.owner}</span>
          </span>
        </div>

        {canAdmin && (
          <form onSubmit={handleAdd} className="space-y-2">
            <Field label="添加共创成员">
              <div className="flex gap-2">
                <select
                  value={selectedUserId}
                  onChange={(e) => setSelectedUserId(Number(e.target.value))}
                  className={inputClass}
                  disabled={loading || candidates.length === 0 || busyKey !== ''}
                >
                  {loading ? (
                    <option value={0}>正在加载成员…</option>
                  ) : candidates.length === 0 ? (
                    <option value={0}>暂无可添加的其他成员</option>
                  ) : (
                    candidates.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.display_name ? `${u.display_name} · ${u.username}` : u.username}
                      </option>
                    ))
                  )}
                </select>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={loading || !selectedUserId || busyKey !== ''}
                >
                  {busyKey === 'add' ? '添加中…' : '添加'}
                </Button>
              </div>
            </Field>
          </form>
        )}

        {canAdmin && pendingRequests.length > 0 && (
          <div className="space-y-2">
            <div className="text-[11px] font-medium text-accent">
              待审批的合作申请 · {pendingRequests.length}
            </div>
            <div className="divide-y divide-line rounded-lg border border-accent/40 bg-canvas">
              {pendingRequests.map((req) => (
                <div key={req.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-fg">
                      {req.display_name || req.username}
                      <span className="mono ml-1.5 text-[11px] font-normal text-faint">
                        {req.username}
                      </span>
                    </div>
                    {req.note && (
                      <div className="mt-0.5 truncate text-[11px] text-muted" title={req.note}>
                        {req.note}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="primary"
                      disabled={busyKey !== ''}
                      onClick={() => void handleApprove(req.id, req.username)}
                    >
                      同意
                    </Button>
                    <Button
                      disabled={busyKey !== ''}
                      onClick={() =>
                        void handleRemove(req.id, req.username, `已拒绝 ${req.username} 的合作申请`)
                      }
                    >
                      拒绝
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-2">
          <div className="text-[11px] font-medium text-muted">
            当前共创成员 · {collaborators.length}
          </div>
          {collaborators.length === 0 ? (
            <div className="rounded-lg border border-line bg-canvas px-3 py-3 text-center text-[11px] text-faint">
              暂无其他共创成员
            </div>
          ) : (
            <div className="divide-y divide-line rounded-lg border border-line bg-canvas">
              {collaborators.map((member) => (
                <div key={member.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="min-w-0 text-[12px] text-fg">
                    <span>{member.display_name || member.username}</span>
                    <span className="mono ml-1.5 text-[11px] text-faint">{member.username}</span>
                  </div>
                  {(canAdmin || member.id === currentUser.id) && (
                    <button
                      type="button"
                      disabled={busyKey !== ''}
                      onClick={() =>
                        void handleRemove(
                          member.id,
                          member.username,
                          member.id === currentUser.id
                            ? `已退出实例 ${instance.name} 共创`
                            : `已将 ${member.username} 移出共创`,
                        )
                      }
                      className="text-[11px] text-muted hover:text-danger disabled:opacity-40"
                    >
                      {member.id === currentUser.id ? '退出共创' : '移除'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border border-line bg-canvas px-3 py-2 text-[11px] leading-relaxed text-muted">
          共创成员可使用该实例的终端、SSH、文件管理、桌面、训练 Loss 与启停续期；销毁、转移与共创管理仅限创建者和管理员。
        </div>

        <ErrorLine message={error} />

        <div className="flex justify-end border-t border-line pt-4">
          <Button onClick={onClose}>关闭</Button>
        </div>
      </div>
    </Modal>
  )
}

export function RequestCollabModal({
  instance,
  onClose,
  onRequested,
}: {
  instance: Instance
  onClose: () => void
  onRequested: (instance: Instance) => void
}) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const updated = await api.requestCollaboration(instance.id, note.trim())
      onRequested(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : '申请失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="申请实例合作" onClose={onClose} width="max-w-md">
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center justify-between rounded-lg border border-line bg-canvas px-3 py-2 text-[11px]">
          <span className="mono font-medium text-fg">{instance.name}</span>
          <span className="text-muted">
            创建者 <span className="mono text-fg">{instance.owner}</span>
          </span>
        </div>

        <Field label="申请说明">
          <input
            type="text"
            maxLength={255}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：一起调试训练脚本或查看实验数据"
            className={inputClass}
            disabled={busy}
          />
        </Field>

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '提交中…' : '提交申请'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function CreateUserModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('user')
  const [maxInstances, setMaxInstances] = useState(3)
  const [maxGpus, setMaxGpus] = useState(2)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await api.createUser({
        username: username.trim(),
        display_name: displayName.trim(),
        password,
        role,
        max_instances: maxInstances,
        max_gpus: maxGpus,
      })
      onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="新建成员" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="用户名">
            <input
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className={monoInputClass}
            />
          </Field>
          <Field label="昵称">
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className={inputClass}
            />
          </Field>
        </div>
        <div className="grid gap-4 md:grid-cols-4">
          <Field label="密码">
            <input
              required
              minLength={4}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={monoInputClass}
              autoComplete="new-password"
            />
          </Field>
          <Field label="角色">
            <select value={role} onChange={(e) => setRole(e.target.value)} className={inputClass}>
              <option value="user">成员</option>
              <option value="admin">管理员</option>
            </select>
          </Field>
          <Field label="最大实例数">
            <input
              type="number"
              min={1}
              max={50}
              value={maxInstances}
              onChange={(e) => setMaxInstances(Number(e.target.value))}
              className={monoInputClass}
            />
          </Field>
          <Field label="GPU 配额">
            <input
              type="number"
              min={0}
              max={32}
              value={maxGpus}
              onChange={(e) => setMaxGpus(Number(e.target.value))}
              className={monoInputClass}
            />
          </Field>
        </div>
        <ErrorLine message={error} />
        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '提交中…' : '创建'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function ResetPasswordModal({ target, onClose }: { target: User; onClose: () => void }) {
  const [password, setPassword] = useState('')
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const res = await api.resetPassword(target.id, password || undefined)
      setResult(res.new_password)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重置失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="重置密码" onClose={onClose}>
      {result ? (
        <div>
          <div className="flex items-center gap-2">
            <div className="mono flex-1 break-all rounded-lg border border-line bg-canvas px-3 py-2 text-[12px]">{result}</div>
            <CopyButton text={result} />
          </div>
          <div className="mt-5 flex justify-end border-t border-line pt-4">
            <Button variant="primary" onClick={onClose}>
              关闭
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label="新密码">
            <input
              minLength={4}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className={monoInputClass}
              autoComplete="new-password"
            />
          </Field>
          <ErrorLine message={error} />
          <div className="flex justify-end gap-2 border-t border-line pt-4">
            <Button onClick={onClose}>取消</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? '提交中…' : '重置'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  )
}

export function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await api.changePassword(oldPassword, newPassword)
      setDone(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="修改密码" onClose={onClose}>
      {done ? (
        <div>
          <div className="rounded-lg border border-line bg-raised px-3.5 py-3 text-[12px]">密码已更新</div>
          <div className="mt-5 flex justify-end border-t border-line pt-4">
            <Button variant="primary" onClick={onClose}>
              关闭
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <Field label="原密码">
            <input
              required
              type="password"
              value={oldPassword}
              onChange={(e) => setOldPassword(e.target.value)}
              className={monoInputClass}
              autoComplete="current-password"
            />
          </Field>
          <Field label="新密码">
            <input
              required
              minLength={4}
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className={monoInputClass}
              autoComplete="new-password"
            />
          </Field>
          <ErrorLine message={error} />
          <div className="flex justify-end gap-2 border-t border-line pt-4">
            <Button onClick={onClose}>取消</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? '提交中…' : '保存'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  )
}

export function DesktopModal({
  instances,
  initialId,
  onClose,
}: {
  instances: Instance[]
  initialId: number | null
  onClose: () => void
}) {
  const desktops = instances.filter((item) => item.desktop_enabled && item.desktop_url)
  const [selectedId, setSelectedId] = useState<number | null>(initialId ?? desktops[0]?.id ?? null)
  const selected = desktops.find((item) => item.id === selectedId)

  return (
    <Modal title="桌面" onClose={onClose} width="max-w-6xl">
      {selected ? (
        <div>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-raised px-3.5 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <select
                value={selected.id}
                onChange={(event) => setSelectedId(Number(event.target.value))}
                className={`${monoInputClass} h-7 w-auto max-w-[180px]`}
              >
                {desktops.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <span className="mono text-[10px] text-muted">:{selected.desktop_port}</span>
            </div>
            <a
              href={selected.desktop_url}
              target="_blank"
              rel="noreferrer"
              className="mono inline-flex items-center gap-1 text-[10px] text-accent hover:underline"
            >
              新窗口
            </a>
          </div>
          <iframe
            key={selected.id}
            src={selected.desktop_url}
            title={`${selected.name} 桌面`}
            className="h-[62dvh] min-h-[300px] w-full rounded-lg border border-line bg-canvas sm:h-[520px]"
          />
        </div>
      ) : (
        <div className="rounded-xl border border-line px-4 py-12 text-center text-[12px] text-faint">暂无桌面实例</div>
      )}
    </Modal>
  )
}

function InstanceMountsEditor({
  mounts,
  onChange,
}: {
  mounts: InstanceMount[]
  onChange: (next: InstanceMount[]) => void
}) {
  const [pickingIdx, setPickingIdx] = useState<number | null>(null)
  const [pendingTarget, setPendingTarget] = useState<string | null>(null)

  function addMount(defaultTarget: string) {
    let target = defaultTarget
    if (mounts.some((m) => m.target === target)) {
      let n = 1
      while (mounts.some((m) => m.target === `/mnt/disk${n}`)) n += 1
      target = `/mnt/disk${n}`
    }
    setPickingIdx(null)
    setPendingTarget(target)
  }

  function updateRow(idx: number, patch: Partial<InstanceMount>) {
    onChange(mounts.map((m, i) => (i === idx ? { ...m, ...patch } : m)))
  }

  function removeRow(idx: number) {
    onChange(mounts.filter((_, i) => i !== idx))
  }

  const hasDataMount = mounts.some((m) => m.target.trim().replace(/\/+$/, '') === '/data')

  return (
    <Field label="挂载目录">
      <div className="space-y-2 rounded-xl border border-line bg-canvas p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {!hasDataMount && (
            <Button type="button" onClick={() => addMount('/data')} className="h-7 px-2.5 text-[11px]">
              <HardDrive size={12} />
              挂载到 /data
            </Button>
          )}
          <Button type="button" onClick={() => addMount('/mnt/disk1')} className="h-7 px-2.5 text-[11px]">
            <Plus size={12} />
            添加挂载盘
          </Button>
        </div>

        {mounts.length > 0 && (
          <div className="space-y-2 pt-1">
            {mounts.map((item, idx) => (
              <div
                key={idx}
                className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel px-2.5 py-2"
              >
                <button
                  type="button"
                  onClick={() => {
                    setPendingTarget(null)
                    setPickingIdx(idx)
                  }}
                  className="mono inline-flex h-7 max-w-[190px] items-center gap-1.5 rounded-md border border-line bg-canvas px-2 text-[11px] text-fg hover:border-accent"
                  title={`文件管理：/${item.source}`}
                >
                  <FolderOpen size={12} className="shrink-0 text-accent" />
                  <span className="truncate">{item.source ? `/${item.source}` : '/'}</span>
                </button>
                <span className="mono text-[11px] text-faint">→</span>
                <input
                  value={item.target}
                  onChange={(e) => updateRow(idx, { target: e.target.value })}
                  aria-label="容器挂载路径"
                  className="mono h-7 min-w-[120px] flex-1 rounded-md border border-line bg-canvas px-2 text-[11px] text-fg focus:border-accent focus:outline-none"
                />
                <label className="inline-flex items-center gap-1 text-[10px] text-muted">
                  <input
                    type="checkbox"
                    checked={Boolean(item.readonly)}
                    onChange={(e) => updateRow(idx, { readonly: e.target.checked })}
                    className="accent-accent"
                  />
                  只读
                </label>
                <button
                  type="button"
                  onClick={() => removeRow(idx)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-faint hover:text-danger"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {(pendingTarget !== null || (pickingIdx !== null && mounts[pickingIdx])) && (
        <StorageDirPickerModal
          initialPath={pickingIdx !== null && mounts[pickingIdx] ? mounts[pickingIdx].source : ''}
          onClose={() => {
            setPendingTarget(null)
            setPickingIdx(null)
          }}
          onSelect={(rel) => {
            if (pendingTarget !== null) {
              onChange([...mounts, { source: rel, target: pendingTarget, readonly: false }])
              setPendingTarget(null)
            } else if (pickingIdx !== null) {
              updateRow(pickingIdx, { source: rel })
              setPickingIdx(null)
            }
          }}
        />
      )}
    </Field>
  )
}

function StorageDirPickerModal({
  initialPath,
  onClose,
  onSelect,
}: {
  initialPath: string
  onClose: () => void
  onSelect: (path: string) => void
}) {
  const [path, setPath] = useState('')
  const [parent, setParent] = useState('')
  const [entries, setEntries] = useState<{ name: string; path: string; is_dir: boolean }[]>([])
  const [error, setError] = useState('')

  async function load(nextPath: string) {
    setError('')
    try {
      const res = await api.storageList(nextPath)
      setPath(res.path)
      setParent(res.parent)
      setEntries(res.entries)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取失败')
    }
  }

  useEffect(() => {
    void load(initialPath || '')
  }, [initialPath])

  const dirs = entries.filter((e) => e.is_dir)

  return (
    <Modal title="选择挂载目录" onClose={onClose} width="max-w-lg">
      <div className="space-y-3">
        <div className="mono flex items-center justify-between text-[11px] text-muted">
          <div className="flex items-center gap-2">
            <span>/{path}</span>
            {path && (
              <button
                type="button"
                onClick={() => void load(parent)}
                className="rounded-md border border-line px-2 py-0.5 text-[10px] text-fg hover:border-accent"
              >
                返回上级
              </button>
            )}
          </div>
        </div>

        <ErrorLine message={error} />

        <div className="max-h-[260px] min-h-[120px] overflow-y-auto rounded-xl border border-line bg-canvas">
          {dirs.length === 0 ? (
            <div className="py-10 text-center text-[11px] text-faint">无子目录</div>
          ) : (
            dirs.map((entry) => (
              <div
                key={entry.path}
                className="flex items-center justify-between gap-2 border-b border-line px-3 py-2 text-[11px] last:border-b-0 hover:bg-raised"
              >
                <button
                  type="button"
                  onClick={() => void load(entry.path)}
                  className="mono flex min-w-0 flex-1 items-center gap-2 text-left text-fg hover:text-accent"
                >
                  <Folder size={13} className="shrink-0 text-accent" />
                  <span className="truncate">{entry.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSelect(entry.path)}
                  className="rounded-md border border-line px-2 py-0.5 text-[10px] text-muted hover:border-accent hover:text-accent"
                >
                  选择
                </button>
              </div>
            ))
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-line pt-3">
          <Button type="button" onClick={onClose}>
            取消
          </Button>
          <Button type="button" variant="primary" onClick={() => onSelect(path)}>
            挂载当前目录 (/{path})
          </Button>
        </div>
      </div>
    </Modal>
  )
}
