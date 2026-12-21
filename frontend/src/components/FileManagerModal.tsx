import { useCallback, useEffect, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from 'react'
import {
  ArrowUp,
  Download,
  File as FileIcon,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { api } from '../api'
import type { FileEntry, Instance } from '../types'
import { Button, ErrorLine, Modal, ProgressBar, inputClass, monoInputClass } from './ui'
import { useContextMenu } from './ContextMenu'

interface UploadItem {
  file: File
  rel: string
}

interface Transfer {
  id: number
  name: string
  kind: 'upload' | 'download'
  loaded: number
  total: number
  status: 'running' | 'done' | 'error'
  error?: string
}

interface FsEntry {
  isFile: boolean
  isDirectory: boolean
  name: string
  file?: (success: (file: File) => void, error: (err: unknown) => void) => void
  createReader?: () => {
    readEntries: (success: (entries: FsEntry[]) => void, error: (err: unknown) => void) => void
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}

function formatTime(epoch: number): string {
  if (!epoch) return '—'
  const date = new Date(epoch * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function joinPath(base: string, name: string): string {
  const cleanBase = base === '/' ? '' : base.replace(/\/+$/, '')
  return `${cleanBase}/${name}`.replace(/\/+/g, '/')
}

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

function dirName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  return index <= 0 ? '/' : trimmed.slice(0, index)
}

function crumbs(path: string): Array<{ name: string; path: string }> {
  const result = [{ name: '/', path: '/' }]
  let current = ''
  for (const part of path.split('/').filter(Boolean)) {
    current += `/${part}`
    result.push({ name: part, path: current })
  }
  return result
}

function hasFilePayload(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  const types = Array.from(dataTransfer.types || [])
  return types.includes('Files') || types.includes('application/x-moz-file')
}

async function collectDrop(dataTransfer: DataTransfer): Promise<{ files: UploadItem[]; dirs: string[] }> {
  const files: UploadItem[] = []
  const dirs: string[] = []
  const items = Array.from(dataTransfer.items || []).filter((item) => item.kind === 'file')
  const rawEntries: Array<FsEntry | null> = items.map(
    (item) => (item as unknown as { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry?.() ?? null,
  )
  const entries = rawEntries.filter((entry): entry is FsEntry => entry !== null)

  if (entries.length) {
    const walk = async (entry: FsEntry, prefix: string): Promise<void> => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory) {
        dirs.push(rel)
        const reader = entry.createReader?.()
        if (!reader) return
        while (true) {
          const batch = await new Promise<FsEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
          if (!batch.length) break
          for (const child of batch) await walk(child, rel)
        }
        return
      }
      if (entry.isFile && entry.file) {
        const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject))
        files.push({ file, rel })
      }
    }
    for (const entry of entries) {
      try {
        await walk(entry, '')
      } catch {
        /* ignore unreadable entries */
      }
    }
    return { files, dirs }
  }

  for (const file of Array.from(dataTransfer.files || [])) {
    files.push({ file, rel: file.name })
  }
  return { files, dirs }
}

export function FileManagerModal({ instance, onClose }: { instance: Instance; onClose: () => void }) {
  const { openMenu } = useContextMenu()
  const [path, setPath] = useState('/')
  const [entries, setEntries] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [dragActive, setDragActive] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newDirName, setNewDirName] = useState('')
  const [renaming, setRenaming] = useState<FileEntry | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [deleting, setDeleting] = useState<FileEntry | null>(null)
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const transferIdRef = useRef(0)
  const dragDepthRef = useRef(0)
  const pathRef = useRef(path)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)
  const progressTickRef = useRef<Record<number, number>>({})

  useEffect(() => {
    pathRef.current = path
  }, [path])

  useEffect(() => {
    dirInputRef.current?.setAttribute('webkitdirectory', '')
    dirInputRef.current?.setAttribute('directory', '')
  }, [])

  // 文件管理器打开期间，阻止把文件拖到区域外时浏览器直接打开文件；拖出窗口时收起遮罩
  useEffect(() => {
    const prevent = (event: globalThis.DragEvent) => {
      if (hasFilePayload(event.dataTransfer)) event.preventDefault()
    }
    const reset = () => {
      dragDepthRef.current = 0
      setDragActive(false)
    }
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    window.addEventListener('dragend', reset)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
      window.removeEventListener('dragend', reset)
      window.removeEventListener('blur', reset)
    }
  }, [])

  const load = useCallback(
    async (target: string) => {
      setLoading(true)
      try {
        const result = await api.files(instance.id, target)
        setEntries(result.entries)
        setPath(result.path)
        setError('')
      } catch (err) {
        setError(err instanceof Error ? err.message : '读取目录失败')
      } finally {
        setLoading(false)
      }
    },
    [instance.id],
  )

  useEffect(() => {
    void load('/')
  }, [load])

  function addTransfer(item: Omit<Transfer, 'id'>): number {
    transferIdRef.current += 1
    const id = transferIdRef.current
    setTransfers((rows) => [...rows, { ...item, id }])
    return id
  }

  function patchTransfer(id: number, patch: Partial<Transfer>) {
    setTransfers((rows) => rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }

  function reportProgress(id: number, loaded: number, total: number) {
    const now = performance.now()
    if (wrongProgressTime(id, now)) return
    patchTransfer(id, { loaded, total: total || 0 })
  }

  function wrongProgressTime(id: number, now: number): boolean {
    const last = progressTickRef.current[id] || 0
    if (now - last < 80) return true
    progressTickRef.current[id] = now
    return false
  }

  async function uploadBatch(targetDir: string, files: UploadItem[], dirs: string[]) {
    if (!files.length && !dirs.length) return
    setError('')
    // 先创建目录（空目录也能保留）；上传接口会自动补建父目录，所以这里的失败可以忽略
    for (const dir of dirs) {
      try {
        await api.mkdir(instance.id, joinPath(targetDir, dir))
      } catch {
        /* already exists or parent will be created by upload */
      }
    }
    if (!files.length) {
      await load(pathRef.current)
      return
    }
    let cursor = 0
    const concurrency = Math.min(3, files.length)
    const worker = async () => {
      while (cursor < files.length) {
        const index = cursor
        cursor += 1
        const item = files[index]
        const rel = item.rel.replace(/^\/+/, '')
        const id = addTransfer({
          name: rel,
          kind: 'upload',
          loaded: 0,
          total: item.file.size,
          status: 'running',
        })
        try {
          await api.uploadFile(instance.id, targetDir, rel, item.file, (loaded, total) =>
            reportProgress(id, loaded, total || item.file.size),
          )
          patchTransfer(id, { loaded: item.file.size, total: item.file.size, status: 'done' })
        } catch (err) {
          const message = err instanceof Error ? err.message : '上传失败'
          patchTransfer(id, { status: 'error', error: message })
          setError(message)
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    await load(pathRef.current)
  }

  async function startDownload(entry: FileEntry) {
    if (entry.is_dir) return
    const id = addTransfer({
      name: entry.name,
      kind: 'download',
      loaded: 0,
      total: entry.size,
      status: 'running',
    })
    try {
      const result = await api.downloadFile(instance.id, entry.path, (loaded, total) =>
        reportProgress(id, loaded, total || entry.size),
      )
      patchTransfer(id, { loaded: result.blob.size, total: result.blob.size, status: 'done' })
      const url = URL.createObjectURL(result.blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = result.filename
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 15000)
    } catch (err) {
      const message = err instanceof Error ? err.message : '下载失败'
      patchTransfer(id, { status: 'error', error: message })
      setError(message)
    }
  }

  async function submitNewDir() {
    const name = newDirName.trim()
    if (!name) {
      setCreating(false)
      return
    }
    if (name.includes('/')) {
      setError('目录名不能包含 /')
      return
    }
    try {
      await api.mkdir(instance.id, joinPath(path, name))
      setCreating(false)
      setNewDirName('')
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建失败')
    }
  }

  function startRename(entry: FileEntry) {
    setRenaming(entry)
    setRenameValue(entry.name)
  }

  async function submitRename() {
    if (!renaming) return
    const name = renameValue.trim()
    if (!name || name === renaming.name) {
      setRenaming(null)
      return
    }
    if (name.includes('/')) {
      setError('名称不能包含 /')
      return
    }
    try {
      await api.renameFile(instance.id, renaming.path, joinPath(dirName(renaming.path), name))
      setRenaming(null)
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败')
    }
  }

  async function confirmDelete() {
    if (!deleting) return
    try {
      await api.deleteFile(instance.id, deleting.path)
      setDeleting(null)
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败')
      setDeleting(null)
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasFilePayload(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setDragActive(false)
    if (!event.dataTransfer) return
    void collectDrop(event.dataTransfer).then(({ files, dirs }) => {
      if (files.length || dirs.length) void uploadBatch(path, files, dirs)
    })
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!hasFilePayload(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDragActive(true)
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!hasFilePayload(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (!dragDepthRef.current) setDragActive(false)
  }

  function openRowMenu(event: ReactMouseEvent, entry: FileEntry) {
    openMenu(event, [
      ...(entry.is_dir
        ? [{ label: '打开', icon: <FolderOpen size={13} />, onClick: () => void load(entry.path) }]
        : [{ label: '下载', icon: <Download size={13} />, onClick: () => void startDownload(entry) }]),
      { label: '重命名', icon: <Pencil size={13} />, onClick: () => startRename(entry) },
      { divider: true },
      { label: '删除', icon: <Trash2 size={13} />, danger: true, onClick: () => setDeleting(entry) },
    ])
  }

  function openBlankMenu(event: ReactMouseEvent) {
    const target = event.target as HTMLElement
    if (target.closest('[data-file-row]')) return
    openMenu(event, [
      {
        label: '新建文件夹',
        icon: <FolderPlus size={13} />,
        onClick: () => {
          setNewDirName('')
          setCreating(true)
        },
      },
      { label: '上传文件', icon: <Upload size={13} />, onClick: () => fileInputRef.current?.click() },
      { label: '上传文件夹', icon: <FolderPlus size={13} />, onClick: () => dirInputRef.current?.click() },
      { divider: true },
      { label: '刷新', icon: <RefreshCw size={13} />, onClick: () => void load(path) },
    ])
  }

  const parentPath = path === '/' ? '' : dirName(path)
  const activeTransfers = transfers.filter((item) => item.status === 'running')
  const anyTransfer = transfers.length > 0

  return (
    <Modal title={`文件 · ${instance.name}`} onClose={onClose} width="max-w-5xl">
      <div
        className="relative space-y-3"
        onDragEnter={handleDragEnter}
        onDragOver={(event) => {
          if (hasFilePayload(event.dataTransfer)) {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          }
        }}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            title="上级目录"
            disabled={path === '/'}
            onClick={() => parentPath && void load(parentPath)}
            className="flex h-8 w-8 shrink-0 items-center justify-center border border-line text-muted hover:border-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ArrowUp size={14} />
          </button>
          <div className="mono flex min-w-0 flex-1 flex-wrap items-center gap-0.5 overflow-x-auto border border-line bg-canvas px-2 py-1.5 text-[11px]">
            {crumbs(path).map((crumb, index) => (
              <span key={crumb.path} className="flex shrink-0 items-center">
                {index > 0 && <span className="px-1 text-faint">/</span>}
                <button
                  type="button"
                  onClick={() => void load(crumb.path)}
                  className={`px-1 hover:text-accent ${crumb.path === path ? 'text-fg' : 'text-muted'}`}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </div>
          <button
            type="button"
            title="刷新"
            onClick={() => void load(path)}
            className="flex h-8 w-8 shrink-0 items-center justify-center border border-line text-muted hover:border-strong hover:text-fg"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => {
              setNewDirName('')
              setCreating(true)
            }}
          >
            <FolderPlus size={14} />
            新建文件夹
          </Button>
          <Button onClick={() => fileInputRef.current?.click()}>
            <Upload size={14} />
            上传文件
          </Button>
          <Button onClick={() => dirInputRef.current?.click()}>
            <Folder size={14} />
            上传文件夹
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const list = Array.from(event.target.files || [])
              event.target.value = ''
              if (list.length) void uploadBatch(path, list.map((file) => ({ file, rel: file.name })), [])
            }}
          />
          <input
            ref={dirInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const list = Array.from(event.target.files || [])
              event.target.value = ''
              if (!list.length) return
              const items = list.map((file) => ({
                file,
                rel:
                  (file as File & { webkitRelativePath?: string }).webkitRelativePath?.replace(/^\/+/, '') || file.name,
              }))
              void uploadBatch(path, items, [])
            }}
          />
        </div>

        <ErrorLine message={error} />

        <div className="relative overflow-hidden border border-line" onContextMenu={openBlankMenu}>
          <div className="max-h-[46dvh] min-h-[160px] overflow-auto">
            <table className="w-full min-w-[520px] border-collapse text-left">
              <thead className="sticky top-0 z-10 bg-raised">
                <tr>
                  {['名称', '大小', '修改时间', ''].map((title) => (
                    <th
                      key={title}
                      className="mono border-b border-line px-3 py-2 text-[9px] font-normal tracking-[0.1em] text-faint"
                    >
                      {title}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {creating && (
                  <tr data-file-row className="border-b border-line">
                    <td className="px-3 py-1.5" colSpan={4}>
                      <div className="flex items-center gap-2">
                        <FolderPlus size={14} className="shrink-0 text-muted" />
                        <input
                          autoFocus
                          value={newDirName}
                          onChange={(event) => setNewDirName(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void submitNewDir()
                            if (event.key === 'Escape') setCreating(false)
                          }}
                          className={`${monoInputClass} h-7 flex-1`}
                        />
                        <Button className="h-7" onClick={() => void submitNewDir()}>
                          确定
                        </Button>
                        <Button className="h-7" onClick={() => setCreating(false)}>
                          取消
                        </Button>
                      </div>
                    </td>
                  </tr>
                )}
                {entries.map((entry) => (
                  <tr
                    key={entry.path}
                    data-file-row
                    className="border-b border-line last:border-b-0 hover:bg-raised"
                    onDoubleClick={() => {
                      if (entry.is_dir) void load(entry.path)
                      else void startDownload(entry)
                    }}
                    onContextMenu={(event) => openRowMenu(event, entry)}
                  >
                    <td className="px-3 py-2">
                      {renaming?.path === entry.path ? (
                        <div className="flex items-center gap-2">
                          {entry.is_dir ? (
                            <Folder size={14} className="shrink-0 text-accent" />
                          ) : (
                            <FileIcon size={14} className="shrink-0 text-muted" />
                          )}
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(event) => setRenameValue(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') event.currentTarget.blur()
                              if (event.key === 'Escape') setRenaming(null)
                            }}
                            onBlur={() => void submitRename()}
                            className={`${monoInputClass} h-7 min-w-0 flex-1`}
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => entry.is_dir && void load(entry.path)}
                          className="flex min-w-0 max-w-full items-center gap-2 text-left"
                        >
                          {entry.is_dir ? (
                            <Folder size={14} className="shrink-0 text-accent" />
                          ) : (
                            <FileIcon size={14} className="shrink-0 text-muted" />
                          )}
                          <span className="mono truncate text-[12px] text-fg">{entry.name}</span>
                          {entry.is_link && <span className="shrink-0 text-[9px] text-faint">link</span>}
                        </button>
                      )}
                    </td>
                    <td className="mono whitespace-nowrap px-3 py-2 text-[10px] text-muted">
                      {entry.is_dir ? '—' : formatSize(entry.size)}
                    </td>
                    <td className="mono hidden whitespace-nowrap px-3 py-2 text-[10px] text-muted sm:table-cell">
                      {formatTime(entry.mtime)}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center justify-end gap-1">
                        {!entry.is_dir && (
                          <button
                            type="button"
                            title="下载"
                            onClick={() => void startDownload(entry)}
                            className="flex h-6 w-6 items-center justify-center border border-line text-muted hover:border-accent hover:text-accent"
                          >
                            <Download size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          title="重命名"
                          onClick={() => startRename(entry)}
                          className="flex h-6 w-6 items-center justify-center border border-line text-muted hover:border-accent hover:text-accent"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          title="删除"
                          onClick={() => setDeleting(entry)}
                          className="flex h-6 w-6 items-center justify-center border border-line text-muted hover:border-fg hover:text-fg"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!entries.length && !creating && !loading && (
              <div className="px-4 py-10 text-center text-[11px] text-faint">空目录</div>
            )}
            {loading && !entries.length && (
              <div className="px-4 py-10 text-center text-[11px] text-faint">加载中</div>
            )}
          </div>
        </div>

        {anyTransfer && (
          <div className="border border-line bg-panel">
            <div className="flex items-center justify-between border-b border-line px-3 py-2">
              <span className="text-[11px] text-muted">
                传输{activeTransfers.length ? ` · ${activeTransfers.length}` : ''}
              </span>
              {!activeTransfers.length && (
                <button
                  type="button"
                  onClick={() => {
                    progressTickRef.current = {}
                    setTransfers([])
                  }}
                  className="text-[11px] text-faint hover:text-fg"
                >
                  清除
                </button>
              )}
            </div>
            <div className="max-h-[180px] divide-y divide-line overflow-y-auto">
              {transfers.map((item) => {
                const percent = item.total > 0 ? Math.min(100, (item.loaded / item.total) * 100) : 0
                return (
                  <div key={item.id} className="px-3 py-2">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="mono min-w-0 flex-1 truncate text-[11px] text-fg">
                        {item.kind === 'upload' ? '↑ ' : '↓ '}
                        {item.name}
                      </span>
                      <span className="mono shrink-0 text-[10px] text-faint">
                        {item.status === 'error'
                          ? '失败'
                          : item.status === 'done'
                            ? '完成'
                            : `${formatSize(item.loaded)} / ${item.total ? formatSize(item.total) : '—'}`}
                      </span>
                    </div>
                    <ProgressBar
                      value={item.status === 'done' ? 100 : item.status === 'error' ? percent : percent}
                      label={undefined}
                    />
                    {item.status === 'running' && item.total > 0 && (
                      <div className="mono mt-0.5 text-right text-[9px] text-faint">{Math.round(percent)}%</div>
                    )}
                    {item.error && <div className="mt-1 text-[10px] text-accent">{item.error}</div>}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {dragActive && (
          <div className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 border-2 border-dashed border-accent bg-canvas/85">
            <div className="flex h-12 w-12 items-center justify-center border border-accent bg-accent/10 text-accent">
              <Upload size={22} />
            </div>
            <div className="text-[13px] font-semibold text-fg">松开上传</div>
            <div className="mono max-w-[85%] truncate text-[11px] text-muted">文件与文件夹将上传到 {path}</div>
          </div>
        )}
      </div>

      {deleting && (
        <Modal title="删除" onClose={() => setDeleting(null)}>
          <div className="border border-line bg-raised px-3 py-3 text-[12px] leading-relaxed">
            删除 <span className="mono text-fg">{deleting.name}</span>？
            {deleting.is_dir && <div className="mt-1 text-muted">目录内的文件会一并删除。</div>}
          </div>
          <div className="mt-5 flex justify-end gap-2 border-t border-line pt-4">
            <Button onClick={() => setDeleting(null)}>取消</Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              删除
            </Button>
          </div>
        </Modal>
      )}
    </Modal>
  )
}
