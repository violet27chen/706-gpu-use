import { useEffect, useState, type FormEvent } from 'react'
import {
  Download,
  Globe,
  HardDrive,
  Lock,
  Monitor,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import { api } from '../api'
import type { ImageResource, User } from '../types'
import {
  Button,
  CopyButton,
  EmptyState,
  ErrorLine,
  Field,
  Modal,
  PageHeader,
  ProgressBar,
  inputClass,
  monoInputClass,
} from '../components/ui'
import { ICON_OPTIONS, ImageLogo, inferIconKey } from '../components/ImageLogo'
import {
  IMAGE_CATEGORIES,
  type ImageCategoryKey,
  getImageCategory,
  groupImagesByCategory,
} from '../utils/imageCategories'

type FilterTab = 'all' | 'public' | 'private'

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1000 && idx < units.length - 1) {
    val /= 1000
    idx += 1
  }
  return `${idx >= 3 ? val.toFixed(1) : val >= 10 || idx < 2 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

function sourceLabel(source: ImageResource['source']): string {
  if (source === 'preset') return '平台预设'
  if (source === 'committed') return '实例打包'
  return '外部登记'
}

function IconPicker({
  value,
  onChange,
}: {
  value: string
  onChange: (key: string) => void
}) {
  return (
    <div className="grid grid-cols-5 gap-1.5">
      {ICON_OPTIONS.map((opt) => {
        const active = value === opt.key
        return (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key)}
            title={opt.label}
            className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border px-1.5 text-[10px] ${
              active
                ? 'border-accent bg-raised text-fg'
                : 'border-line bg-canvas text-muted hover:border-strong hover:text-fg'
            }`}
          >
            <ImageLogo iconKey={opt.key} size={16} />
            <span className="hidden truncate sm:inline">{opt.label.split(' ')[0]}</span>
          </button>
        )
      })}
    </div>
  )
}

function AddImageModal({
  isAdmin,
  onClose,
  onCreated,
}: {
  isAdmin: boolean
  onClose: () => void
  onCreated: (img: ImageResource) => void
}) {
  const [name, setName] = useState('')
  const [imageRef, setImageRef] = useState('')
  const [iconKey, setIconKey] = useState('docker')
  const [iconTouched, setIconTouched] = useState(false)
  const [description, setDescription] = useState('')
  const [visibility, setVisibility] = useState<'private' | 'public'>('private')
  const [pullNow, setPullNow] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  function handleRefChange(next: string) {
    setImageRef(next)
    if (!iconTouched) setIconKey(inferIconKey(next))
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const created = await api.createImage({
        name: name.trim(),
        image_ref: imageRef.trim(),
        icon_key: iconKey,
        description: description.trim(),
        visibility,
        pull_now: pullNow,
      })
      onCreated(created)
    } catch (err) {
      setError(err instanceof Error ? err.message : '登记失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="登记镜像" onClose={onClose} width="max-w-xl">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="显示名称">
            <input
              autoFocus
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="可见性">
            <select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as 'private' | 'public')}
              className={inputClass}
            >
              <option value="private">私有</option>
              <option value="public">公开</option>
            </select>
          </Field>
        </div>

        <Field label="Docker 镜像地址">
          <input
            required
            value={imageRef}
            onChange={(e) => handleRefChange(e.target.value)}
            className={monoInputClass}
          />
        </Field>

        <Field label="官方图标">
          <IconPicker
            value={iconKey}
            onChange={(k) => {
              setIconKey(k)
              setIconTouched(true)
            }}
          />
        </Field>

        <Field label="说明">
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className={inputClass}
          />
        </Field>

        <label className="flex h-9 items-center gap-2 rounded-lg border border-line bg-canvas px-3 text-[12px]">
          <input
            type="checkbox"
            checked={pullNow}
            onChange={(e) => setPullNow(e.target.checked)}
            className="accent-accent"
          />
          <span>登记后预拉取到本地</span>
        </label>

        <ErrorLine message={error} />

        <div className="flex justify-end gap-2 border-t border-line pt-4">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? '提交中…' : '登记'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

function EditImageModal({
  image,
  onClose,
  onUpdated,
}: {
  image: ImageResource
  onClose: () => void
  onUpdated: (img: ImageResource) => void
}) {
  const [name, setName] = useState(image.name)
  const [iconKey, setIconKey] = useState(image.icon_key)
  const [description, setDescription] = useState(image.description)
  const [visibility, setVisibility] = useState<'private' | 'public'>(image.visibility)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const updated = await api.updateImage(image.id, {
        name: name.trim(),
        icon_key: iconKey,
        description: description.trim(),
        visibility,
      })
      onUpdated(updated)
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="编辑镜像" onClose={onClose} width="max-w-xl">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="显示名称">
            <input
              autoFocus
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={inputClass}
            />
          </Field>
          <Field label="可见性">
            <select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as 'private' | 'public')}
              className={inputClass}
            >
              <option value="private">私有</option>
              <option value="public">公开</option>
            </select>
          </Field>
        </div>

        <Field label="镜像地址">
          <div className="mono truncate rounded-lg border border-line bg-raised px-3 py-2 text-[11px] text-muted">
            {image.image_ref}
          </div>
        </Field>

        <Field label="官方图标">
          <IconPicker value={iconKey} onChange={setIconKey} />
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
            {busy ? '保存中…' : '保存'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function ImagesPage({
  user,
  onLaunchImage,
}: {
  user: User
  onLaunchImage: (imageRef: string) => void
}) {
  const isAdmin = user.role === 'admin'
  const [images, setImages] = useState<ImageResource[]>([])
  const [tab, setTab] = useState<FilterTab>('all')
  const [category, setCategory] = useState<'all' | ImageCategoryKey>('all')
  const [keyword, setKeyword] = useState('')
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<ImageResource | null>(null)
  const [deleting, setDeleting] = useState<ImageResource | null>(null)
  const [removeLocal, setRemoveLocal] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [busyId, setBusyId] = useState<number | null>(null)

  useEffect(() => {
    let active = true
    let timer = 0
    const load = async (silent: boolean) => {
      try {
        const rows = await api.images('all', silent)
        if (!active) return
        setImages(rows)
        setError('')
        const working = rows.some((r) => r.status === 'building' || r.status === 'pulling')
        timer = window.setTimeout(() => void load(true), working ? 1000 : 10000)
      } catch (err) {
        if (!active) return
        setError(err instanceof Error ? err.message : '镜像列表读取失败')
        timer = window.setTimeout(() => void load(true), 10000)
      }
    }
    void load(false)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [])

  function canManage(img: ImageResource): boolean {
    return isAdmin || (img.owner_id !== null && img.owner_id === user.id)
  }

  async function toggleVisibility(img: ImageResource) {
    setBusyId(img.id)
    setError('')
    try {
      const next = img.visibility === 'public' ? 'private' : 'public'
      const updated = await api.updateImage(img.id, { visibility: next })
      setImages((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换失败')
    } finally {
      setBusyId(null)
    }
  }

  async function triggerPull(img: ImageResource) {
    setBusyId(img.id)
    setError('')
    try {
      const updated = await api.pullImage(img.id)
      setImages((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
    } catch (err) {
      setError(err instanceof Error ? err.message : '拉取失败')
    } finally {
      setBusyId(null)
    }
  }

  async function confirmDelete() {
    if (!deleting) return
    setDeleteBusy(true)
    setDeleteError('')
    try {
      await api.deleteImage(deleting.id, removeLocal)
      setImages((rows) => rows.filter((row) => row.id !== deleting.id))
      setDeleting(null)
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '删除失败')
    } finally {
      setDeleteBusy(false)
    }
  }

  const publicCount = images.filter((i) => i.visibility === 'public').length
  const privateCount = images.filter((i) => i.visibility === 'private').length

  const tabImages = images.filter((item) => {
    if (tab === 'public' && item.visibility !== 'public') return false
    if (tab === 'private' && item.visibility !== 'private') return false
    return true
  })

  const categoryCounts = new Map<ImageCategoryKey, number>()
  for (const item of tabImages) {
    const key = getImageCategory(item)
    categoryCounts.set(key, (categoryCounts.get(key) ?? 0) + 1)
  }

  const trimmedKeyword = keyword.trim().toLowerCase()
  const filtered = tabImages.filter((item) => {
    if (category !== 'all' && getImageCategory(item) !== category) return false
    if (trimmedKeyword) {
      return (
        item.name.toLowerCase().includes(trimmedKeyword) ||
        item.image_ref.toLowerCase().includes(trimmedKeyword) ||
        item.description.toLowerCase().includes(trimmedKeyword) ||
        item.owner.toLowerCase().includes(trimmedKeyword) ||
        item.owner_display_name.toLowerCase().includes(trimmedKeyword)
      )
    }
    return true
  })

  const grouped = category === 'all' && !trimmedKeyword ? groupImagesByCategory(filtered) : null

  function renderCard(img: ImageResource) {
    const manageable = canManage(img)
    const working = img.status === 'building' || img.status === 'pulling'
    const ownerLabel = img.owner
      ? img.owner_display_name
        ? `${img.owner_display_name} (${img.owner})`
        : img.owner
      : '平台内置'

    return (
      <div
        key={img.id}
        className="flex flex-col justify-between rounded-xl border border-line bg-panel p-4 hover:border-strong"
      >
        <div>
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas p-1.5">
                <ImageLogo iconKey={img.icon_key} imageRef={img.image_ref} size={22} />
              </div>
              <div className="min-w-0">
                <div className="truncate text-[13px] font-medium text-fg" title={img.name}>
                  {img.name}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${
                      img.visibility === 'public'
                        ? 'border-ok/60 text-ok'
                        : 'border-accent/60 text-accent'
                    }`}
                  >
                    {img.visibility === 'public' ? <Globe size={10} /> : <Lock size={10} />}
                    {img.visibility === 'public' ? '公开' : '私有'}
                  </span>
                  <span className="rounded-full border border-line px-2 py-0.5 text-muted">
                    {sourceLabel(img.source)}
                  </span>
                  {img.desktop_image && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-accent/50 bg-accent-soft/40 px-2 py-0.5 text-accent">
                      <Monitor size={10} />
                      Web 桌面
                    </span>
                  )}
                  {img.status === 'building' && (
                    <span className="rounded-full border border-accent px-2 py-0.5 text-accent">打包中…</span>
                  )}
                  {img.status === 'pulling' && (
                    <span className="rounded-full border border-accent px-2 py-0.5 text-accent">拉取中…</span>
                  )}
                  {img.status === 'error' && (
                    <span className="rounded-full border border-danger px-2 py-0.5 text-danger">异常</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="mt-3 flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 py-1.5">
            <code className="mono min-w-0 flex-1 truncate text-[10px] text-muted" title={img.image_ref}>
              {img.image_ref}
            </code>
            <CopyButton text={img.image_ref} label="复制镜像地址" />
          </div>

          {img.description && (
            <div className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-muted">
              {img.description}
            </div>
          )}

          {img.status === 'pulling' && (
            <ProgressBar
              className="mt-3 rounded-lg border border-accent/25 bg-accent-soft/40 px-2.5 py-2"
              value={img.progress ?? 0}
              label={img.progress_stage || '拉取中…'}
            />
          )}

          {img.status === 'error' && img.error && (
            <div className="mt-2 break-words rounded-lg border border-danger/50 bg-raised px-2.5 py-1.5 text-[10px] text-danger">
              {img.error}
            </div>
          )}
          {img.unavailable_reason && (
            <p className="mt-3 rounded-lg border border-warn/25 bg-warn/10 px-3 py-2 text-xs text-warn">{img.unavailable_reason}</p>
          )}
          {img.software_emulation && !img.unavailable_reason && (
            <p className="mt-3 text-xs text-muted">软件模拟 · 首次安装较慢</p>
          )}

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[10px] text-faint">
            <span className="truncate">
              作者：{ownerLabel}
              {img.source_instance_name ? ` · 来自 ${img.source_instance_name}` : ''}
            </span>
            <span className="mono inline-flex items-center gap-1">
              <HardDrive size={10} />
              {img.local_exists ? (
                <span className="text-ok">已缓存{img.size_bytes ? ` · ${formatSize(img.size_bytes)}` : ''}</span>
              ) : (
                <span>未缓存</span>
              )}
            </span>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
          <button
            type="button"
            disabled={working || img.status === 'error' || Boolean(img.unavailable_reason)}
            onClick={() => onLaunchImage(img.image_ref)}
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-accent/35 px-3 text-xs font-medium text-accent hover:bg-accent hover:text-accent-ink disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Play size={11} />
            以此新建实例
          </button>

          <div className="flex items-center gap-1">
            {!img.local_exists && img.source !== 'committed' && (
              <button
                type="button"
                title="预拉取到本地"
                disabled={working || busyId === img.id}
                onClick={() => void triggerPull(img)}
                className="flex h-7 w-7 items-center justify-center rounded-md border border-line text-muted hover:border-accent hover:text-accent disabled:opacity-35"
              >
                <Download size={12} />
              </button>
            )}
            {manageable && (
              <>
                <button
                  type="button"
                  title={img.visibility === 'public' ? '设为私有' : '公开给全平台'}
                  disabled={working || busyId === img.id}
                  onClick={() => void toggleVisibility(img)}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-line text-muted hover:border-accent hover:text-accent disabled:opacity-35"
                >
                  {img.visibility === 'public' ? <Lock size={12} /> : <Globe size={12} />}
                </button>
                <button
                  type="button"
                  title="编辑"
                  disabled={working}
                  onClick={() => setEditing(img)}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-line text-muted hover:border-accent hover:text-accent disabled:opacity-35"
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  title="删除"
                  disabled={working}
                  onClick={() => {
                    setRemoveLocal(false)
                    setDeleteError('')
                    setDeleting(img)
                  }}
                  className="flex h-7 w-7 items-center justify-center rounded-md border border-line text-muted hover:border-fg hover:text-fg disabled:opacity-35"
                >
                  <Trash2 size={12} />
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="min-w-0">
      <PageHeader
        title="镜像管理"
        action={
          <Button variant="primary" onClick={() => setAdding(true)}>
            <Plus size={14} />
            登记镜像
          </Button>
        }
      />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="镜像可见范围" className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['all', `全部 (${images.length})`],
              ['public', `公开镜像 (${publicCount})`],
              ['private', `私有镜像 (${privateCount})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={tab === key}
              onClick={() => {
                setTab(key)
                setCategory('all')
              }}
              className={`h-8 rounded-lg border px-3 text-[11px] ${
                tab === key
                  ? 'border-accent bg-raised text-fg'
                  : 'border-line bg-panel text-muted hover:border-strong hover:text-fg'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
          <input
            type="search"
            aria-label="搜索镜像"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索镜像名称、框架或地址…"
            className="h-10 w-full rounded-lg border border-line bg-panel pl-8 pr-3 text-base text-fg placeholder:text-faint sm:text-sm"
          />
        </div>
      </div>

      <div role="group" aria-label="镜像分类" className="mb-4 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          aria-pressed={category === 'all'}
          onClick={() => setCategory('all')}
          className={`h-7 rounded-full border px-2.5 text-[11px] transition-colors ${
            category === 'all'
              ? 'border-accent bg-accent-soft/50 text-accent font-medium'
              : 'border-line bg-canvas text-muted hover:border-strong hover:text-fg'
          }`}
        >
          全部分类 ({tabImages.length})
        </button>
        {IMAGE_CATEGORIES.filter((c) => (categoryCounts.get(c.key) ?? 0) > 0).map((cat) => (
          <button
            key={cat.key}
            type="button"
            aria-pressed={category === cat.key}
            onClick={() => setCategory(cat.key)}
            className={`h-7 rounded-full border px-2.5 text-[11px] transition-colors ${
              category === cat.key
                ? 'border-accent bg-accent-soft/50 text-accent font-medium'
                : 'border-line bg-canvas text-muted hover:border-strong hover:text-fg'
            }`}
          >
            {cat.label} ({categoryCounts.get(cat.key)})
          </button>
        ))}
      </div>

      <div className="mb-3">
        <ErrorLine message={error} />
      </div>

      {filtered.length === 0 ? (
        <EmptyState>暂无符合条件的镜像</EmptyState>
      ) : grouped ? (
        <div className="space-y-6">
          {grouped.map((group) => (
            <section key={group.meta.key}>
              <div className="mb-2.5 flex items-center gap-2 border-b border-line pb-1.5">
                <h2 className="text-[12px] font-semibold text-fg">{group.meta.label}</h2>
                <span className="mono rounded-full border border-line bg-panel px-2 py-0.5 text-[10px] text-muted">
                  {group.items.length}
                </span>
              </div>
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {group.items.map(renderCard)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map(renderCard)}
        </div>
      )}

      {adding && (
        <AddImageModal
          isAdmin={isAdmin}
          onClose={() => setAdding(false)}
          onCreated={(created) => {
            setImages((rows) => [...rows, created])
            setAdding(false)
          }}
        />
      )}

      {editing && (
        <EditImageModal
          image={editing}
          onClose={() => setEditing(null)}
          onUpdated={(updated) => {
            setImages((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
            setEditing(null)
          }}
        />
      )}

      {deleting && (
        <Modal title="删除镜像" onClose={() => !deleteBusy && setDeleting(null)}>
          <div className="space-y-4">
            <div className="rounded-lg border border-line bg-raised px-3.5 py-3 text-[12px] leading-relaxed">
              确认从镜像库删除 <span className="font-medium text-fg">{deleting.name}</span>？
              <div className="mono mt-1 break-all text-[10px] text-muted">{deleting.image_ref}</div>
            </div>
            {deleting.local_exists && (
              <label className="flex items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-[11px]">
                <input
                  type="checkbox"
                  checked={removeLocal}
                  onChange={(e) => setRemoveLocal(e.target.checked)}
                  className="accent-accent"
                />
                <span>同时删除宿主机本地 Docker 镜像缓存以释放磁盘空间</span>
              </label>
            )}
            <ErrorLine message={deleteError} />
            <div className="flex justify-end gap-2 border-t border-line pt-4">
              <Button disabled={deleteBusy} onClick={() => setDeleting(null)}>
                取消
              </Button>
              <Button variant="danger" disabled={deleteBusy} onClick={() => void confirmDelete()}>
                {deleteBusy ? '删除中…' : '删除'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
