import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import {
  Archive,
  Clipboard,
  Copy,
  Download,
  FileText,
  Folder,
  FolderPlus,
  Pencil,
  RefreshCw,
  Scissors,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { api } from '../api'
import {
  Button,
  CopyButton,
  ErrorLine,
  Modal,
  PageHeader,
  ProgressBar,
  monoInputClass,
} from '../components/ui'

interface StorageEntry {
  name: string
  path: string
  is_dir: boolean
  size: number
  mtime: number
}

interface UploadItem {
  file: File
  rel: string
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

interface ClipboardState {
  mode: 'copy' | 'move'
  paths: string[]
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function formatTime(epoch: number): string {
  if (!epoch) return '—'
  const d = new Date(epoch * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function isArchiveName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.zip') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar')
}

async function collectDrop(dataTransfer: DataTransfer): Promise<UploadItem[]> {
  const files: UploadItem[] = []
  const items = Array.from(dataTransfer.items || []).filter((item) => item.kind === 'file')
  const rawEntries: Array<FsEntry | null> = items.map(
    (item) => (item as unknown as { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry?.() ?? null,
  )
  const entries = rawEntries.filter((entry): entry is FsEntry => entry !== null)

  if (entries.length) {
    const walk = async (entry: FsEntry, prefix: string): Promise<void> => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory) {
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
        /* ignore unreadable */
      }
    }
    return files
  }

  for (const file of Array.from(dataTransfer.files || [])) {
    files.push({ file, rel: file.name })
  }
  return files
}

function fromFileList(fileList: FileList | null): UploadItem[] {
  if (!fileList) return []
  return Array.from(fileList).map((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    return { file, rel }
  })
}

export function StoragePage() {
  const [info, setInfo] = useState<{
    sftp_host: string
    sftp_port: number
    sftp_user: string
    sftp_command: string
  } | null>(null)
  const [path, setPath] = useState('')
  const [parent, setParent] = useState('')
  const [entries, setEntries] = useState<StorageEntry[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
  const [uploadLabel, setUploadLabel] = useState('')
  const [creatingDir, setCreatingDir] = useState(false)
  const [newDirName, setNewDirName] = useState('')
  const [renaming, setRenaming] = useState<StorageEntry | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dirInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)

  useEffect(() => {
    dirInputRef.current?.setAttribute('webkitdirectory', '')
    dirInputRef.current?.setAttribute('directory', '')
  }, [])

  const load = useCallback(async (nextPath: string) => {
    setError('')
    try {
      const res = await api.storageList(nextPath)
      setPath(res.path)
      setParent(res.parent)
      setEntries(res.entries)
      setSelected([])
    } catch (err) {
      setError(err instanceof Error ? err.message : '目录读取失败')
    }
  }, [])

  useEffect(() => {
    api.storageInfo().then(setInfo).catch(() => undefined)
    void load('')
  }, [load])

  const handlePaste = useCallback(async () => {
    if (!clipboard || !clipboard.paths.length) return
    setBusy(true)
    setError('')
    try {
      if (clipboard.mode === 'copy') {
        await api.copyStorage(clipboard.paths, path)
      } else {
        await api.moveStorage(clipboard.paths, path)
        setClipboard(null)
      }
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '粘贴失败')
    } finally {
      setBusy(false)
    }
  }, [clipboard, load, path])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (!(e.ctrlKey || e.metaKey)) return
      const key = e.key.toLowerCase()
      if (key === 'c' && selected.length) {
        e.preventDefault()
        setClipboard({ mode: 'copy', paths: [...selected] })
      } else if (key === 'x' && selected.length) {
        e.preventDefault()
        setClipboard({ mode: 'move', paths: [...selected] })
      } else if (key === 'v' && clipboard?.paths.length) {
        e.preventDefault()
        void handlePaste()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [clipboard, handlePaste, selected])

  async function uploadItems(items: UploadItem[]) {
    if (!items.length) return
    setUploading(true)
    setError('')
    const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0) || 1
    let completedBytes = 0
    try {
      for (let i = 0; i < items.length; i += 1) {
        const { file, rel } = items[i]
        setUploadLabel(`${i + 1}/${items.length} · ${rel}`)
        await api.uploadStorageFile(path, rel, file, (loaded) => {
          setUploadPct(Math.min(100, Math.round(((completedBytes + loaded) / totalBytes) * 100)))
        })
        completedBytes += file.size
        setUploadPct(Math.min(100, Math.round((completedBytes / totalBytes) * 100)))
      }
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '上传失败')
    } finally {
      setUploading(false)
      setUploadPct(0)
      setUploadLabel('')
      if (fileInputRef.current) fileInputRef.current.value = ''
      if (dirInputRef.current) dirInputRef.current.value = ''
    }
  }

  async function handleDrop(e: DragEvent) {
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current = 0
    setDragActive(false)
    const items = await collectDrop(e.dataTransfer)
    await uploadItems(items)
  }

  async function createDir(e: FormEvent) {
    e.preventDefault()
    const clean = newDirName.trim()
    if (!clean) return
    setError('')
    try {
      const target = path ? `${path}/${clean}` : clean
      await api.mkdirStorage(target)
      setCreatingDir(false)
      setNewDirName('')
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '新建目录失败')
    }
  }

  async function submitRename(e: FormEvent) {
    e.preventDefault()
    if (!renaming) return
    const clean = renameValue.trim()
    if (!clean || clean === renaming.name) {
      setRenaming(null)
      return
    }
    setBusy(true)
    setError('')
    try {
      const parentDir = renaming.path.includes('/') ? renaming.path.slice(0, renaming.path.lastIndexOf('/')) : ''
      const nextPath = parentDir ? `${parentDir}/${clean}` : clean
      await api.renameStorage(renaming.path, nextPath)
      setRenaming(null)
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '重命名失败')
    } finally {
      setBusy(false)
    }
  }

  async function deletePaths(paths: string[]) {
    if (!paths.length) return
    setBusy(true)
    setError('')
    try {
      await api.deleteStorage(paths)
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败')
    } finally {
      setBusy(false)
    }
  }

  async function extractEntry(entryPath: string) {
    setBusy(true)
    setError('')
    try {
      await api.extractStorage(entryPath)
      await load(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : '解压失败')
    } finally {
      setBusy(false)
    }
  }

  function toggleSelect(entryPath: string) {
    setSelected((curr) => (curr.includes(entryPath) ? curr.filter((p) => p !== entryPath) : [...curr, entryPath]))
  }

  const allSelected = entries.length > 0 && selected.length === entries.length
  const crumbs = path ? path.split('/').filter(Boolean) : []

  return (
    <div
      className="relative min-w-0 space-y-4"
      onDragEnter={(e) => {
        e.preventDefault()
        dragDepthRef.current += 1
        setDragActive(true)
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={(e) => {
        e.preventDefault()
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
        if (dragDepthRef.current === 0) setDragActive(false)
      }}
      onDrop={(e) => void handleDrop(e)}
    >
      {dragActive && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-canvas/85">
          <div className="rounded-2xl border-2 border-dashed border-accent bg-panel px-10 py-8 text-[14px] text-accent">
            松开上传到 /{path}
          </div>
        </div>
      )}

      <PageHeader
        title="文件管理"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => void uploadItems(fromFileList(e.target.files))}
            />
            <input
              ref={dirInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => void uploadItems(fromFileList(e.target.files))}
            />
            <Button disabled={uploading} onClick={() => setCreatingDir((v) => !v)}>
              <FolderPlus size={14} />
              新建目录
            </Button>
            <Button disabled={uploading} onClick={() => dirInputRef.current?.click()}>
              <Folder size={14} />
              上传文件夹
            </Button>
            <Button variant="primary" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
              <Upload size={14} />
              上传文件
            </Button>
          </div>
        }
      />

      {info && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-panel px-4 py-2.5">
          <div className="mono flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted">
            <span className="text-accent">SFTP</span>
            <span>
              主机 <span className="text-fg">{info.sftp_host}</span>
            </span>
            <span>
              端口 <span className="text-fg">{info.sftp_port}</span>
            </span>
            <span>
              用户 <span className="text-fg">{info.sftp_user}</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="mono hidden text-[11px] text-faint sm:inline">{info.sftp_command}</span>
            <CopyButton text={info.sftp_command} />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-panel px-3.5 py-2.5">
        <div className="mono flex flex-wrap items-center gap-1 text-[11px] text-muted">
          <button
            type="button"
            onClick={() => void load('')}
            className="rounded-md px-1.5 py-0.5 text-fg hover:bg-raised hover:text-accent"
          >
            /
          </button>
          {crumbs.map((seg, idx) => {
            const target = crumbs.slice(0, idx + 1).join('/')
            return (
              <span key={target} className="inline-flex items-center gap-1">
                <span className="text-faint">/</span>
                <button
                  type="button"
                  onClick={() => void load(target)}
                  className="rounded-md px-1.5 py-0.5 text-fg hover:bg-raised hover:text-accent"
                >
                  {seg}
                </button>
              </span>
            )
          })}
          {path && (
            <button
              type="button"
              onClick={() => void load(parent)}
              className="ml-2 rounded-md border border-line px-2 py-0.5 text-[10px] text-muted hover:border-accent hover:text-accent"
            >
              返回上级
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {selected.length > 0 && (
            <>
              <Button
                className="h-7 px-2.5 text-[11px]"
                onClick={() => setClipboard({ mode: 'copy', paths: [...selected] })}
              >
                <Copy size={12} />
                复制 ({selected.length})
              </Button>
              <Button
                className="h-7 px-2.5 text-[11px]"
                onClick={() => setClipboard({ mode: 'move', paths: [...selected] })}
              >
                <Scissors size={12} />
                剪切 ({selected.length})
              </Button>
              <Button
                variant="danger"
                disabled={busy}
                className="h-7 px-2.5 text-[11px]"
                onClick={() => void deletePaths(selected)}
              >
                <Trash2 size={12} />
                删除
              </Button>
            </>
          )}
          {clipboard && clipboard.paths.length > 0 && (
            <div className="inline-flex items-center gap-1 rounded-lg border border-accent/60 bg-raised px-2 py-1 text-[11px]">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePaste()}
                className="inline-flex items-center gap-1 text-accent hover:underline disabled:opacity-40"
              >
                <Clipboard size={12} />
                粘贴 ({clipboard.mode === 'copy' ? '复制' : '移动'} {clipboard.paths.length} 项)
              </button>
              <button
                type="button"
                onClick={() => setClipboard(null)}
                className="ml-1 text-faint hover:text-fg"
              >
                <X size={11} />
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={() => void load(path)}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-line text-muted hover:border-accent hover:text-accent"
            title="刷新"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {creatingDir && (
        <form onSubmit={createDir} className="flex items-center gap-2 rounded-xl border border-line bg-panel p-3">
          <input
            autoFocus
            value={newDirName}
            onChange={(e) => setNewDirName(e.target.value)}
            className={`${monoInputClass} h-8 flex-1`}
          />
          <Button type="submit" variant="primary" className="h-8 px-3 text-[11px]">
            确定
          </Button>
          <Button type="button" onClick={() => setCreatingDir(false)} className="h-8 px-2.5 text-[11px]">
            取消
          </Button>
        </form>
      )}

      {uploading && (
        <div className="space-y-1 rounded-xl border border-line bg-panel p-3">
          <div className="mono flex items-center justify-between text-[11px] text-muted">
            <span className="truncate">{uploadLabel}</span>
            <span>{uploadPct}%</span>
          </div>
          <ProgressBar value={uploadPct} />
        </div>
      )}

      <ErrorLine message={error} />

      <div className="overflow-x-auto rounded-xl border border-line bg-panel">
        <table className="w-full min-w-[700px] border-collapse text-left">
          <thead className="bg-raised">
            <tr>
              <th className="w-10 border-b border-line px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={(e) => setSelected(e.target.checked ? entries.map((x) => x.path) : [])}
                  className="accent-accent"
                />
              </th>
              <th className="mono border-b border-line px-3 py-2.5 text-[9px] font-normal tracking-[0.1em] text-faint">
                名称
              </th>
              <th className="mono border-b border-line px-3 py-2.5 text-[9px] font-normal tracking-[0.1em] text-faint">
                大小
              </th>
              <th className="mono border-b border-line px-3 py-2.5 text-[9px] font-normal tracking-[0.1em] text-faint">
                修改时间
              </th>
              <th className="mono border-b border-line px-3 py-2.5 text-[9px] font-normal tracking-[0.1em] text-faint">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => {
              const checked = selected.includes(entry.path)
              return (
                <tr
                  key={entry.path}
                  className={`border-b border-line last:border-b-0 ${checked ? 'bg-raised/70' : 'hover:bg-raised'}`}
                >
                  <td className="px-3 py-2.5">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSelect(entry.path)}
                      className="accent-accent"
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    {entry.is_dir ? (
                      <button
                        type="button"
                        onClick={() => void load(entry.path)}
                        className="mono flex items-center gap-2 text-left text-[12px] text-fg hover:text-accent"
                      >
                        <Folder size={14} className="shrink-0 text-accent" />
                        <span className="truncate">{entry.name}</span>
                      </button>
                    ) : (
                      <div className="mono flex items-center gap-2 text-[12px] text-fg">
                        <FileText size={14} className="shrink-0 text-muted" />
                        <span className="truncate">{entry.name}</span>
                      </div>
                    )}
                  </td>
                  <td className="mono whitespace-nowrap px-3 py-2.5 text-[11px] text-muted">
                    {entry.is_dir ? '—' : formatSize(entry.size)}
                  </td>
                  <td className="mono whitespace-nowrap px-3 py-2.5 text-[10px] text-faint">
                    {formatTime(entry.mtime)}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setClipboard({ mode: 'copy', paths: [entry.path] })}
                        title="复制"
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-[10px] text-muted hover:border-accent hover:text-accent"
                      >
                        <Copy size={11} />
                        复制
                      </button>
                      <button
                        type="button"
                        onClick={() => setClipboard({ mode: 'move', paths: [entry.path] })}
                        title="剪切"
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-[10px] text-muted hover:border-accent hover:text-accent"
                      >
                        <Scissors size={11} />
                        剪切
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setRenaming(entry)
                          setRenameValue(entry.name)
                        }}
                        title="重命名"
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-[10px] text-muted hover:border-accent hover:text-accent"
                      >
                        <Pencil size={11} />
                        重命名
                      </button>
                      {!entry.is_dir && isArchiveName(entry.name) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void extractEntry(entry.path)}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-[10px] text-muted hover:border-accent hover:text-accent disabled:opacity-40"
                        >
                          <Archive size={11} />
                          解压
                        </button>
                      )}
                      {!entry.is_dir && (
                        <button
                          type="button"
                          onClick={() => void api.downloadStorageFile(entry.path, entry.name)}
                          className="inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-[10px] text-muted hover:border-accent hover:text-accent"
                        >
                          <Download size={11} />
                          下载
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void deletePaths([entry.path])}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-[10px] text-muted hover:border-danger hover:text-danger disabled:opacity-40"
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {entries.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-14 text-[12px] text-faint">
            <Upload size={20} />
            <span>拖拽文件或文件夹到此处上传</span>
          </div>
        )}
      </div>

      {renaming && (
        <Modal title="重命名" onClose={() => setRenaming(null)}>
          <form onSubmit={submitRename} className="space-y-4">
            <input
              autoFocus
              required
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className={monoInputClass}
            />
            <div className="flex justify-end gap-2 border-t border-line pt-4">
              <Button type="button" onClick={() => setRenaming(null)}>
                取消
              </Button>
              <Button type="submit" variant="primary" disabled={busy}>
                确定
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}
