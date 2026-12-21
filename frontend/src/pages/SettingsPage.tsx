import { useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { Camera, Monitor, Moon, Sun, Trash2 } from 'lucide-react'
import { api } from '../api'
import type { User } from '../types'
import { Button, ErrorLine, PageHeader, UserAvatar, inputClass } from '../components/ui'
import { ChangePasswordModal } from '../components/Modals'
import { getTheme, setTheme, type ThemeChoice } from '../theme'

const THEMES: Array<{ id: ThemeChoice; label: string; icon: typeof Monitor }> = [
  { id: 'auto', label: '跟随系统', icon: Monitor },
  { id: 'light', label: '亮色', icon: Sun },
  { id: 'dark', label: '深色', icon: Moon },
]

function resizeImageToDataUrl(file: File, maxSize = 128): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error('图片格式不支持'))
      img.onload = () => {
        const side = Math.min(img.width, img.height)
        const sx = Math.max(0, (img.width - side) / 2)
        const sy = Math.max(0, (img.height - side) / 2)
        const canvas = document.createElement('canvas')
        canvas.width = maxSize
        canvas.height = maxSize
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          reject(new Error('浏览器不支持图片处理'))
          return
        }
        ctx.drawImage(img, sx, sy, side, side, 0, 0, maxSize, maxSize)
        resolve(canvas.toDataURL('image/jpeg', 0.85))
      }
      img.src = String(reader.result || '')
    }
    reader.readAsDataURL(file)
  })
}

export function SettingsPage({
  user,
  onUserUpdated,
}: {
  user: User
  onUserUpdated: (user: User) => void
}) {
  const fileRef = useRef<HTMLInputElement | null>(null)
  const [changing, setChanging] = useState(false)
  const [theme, setThemeState] = useState<ThemeChoice>(getTheme)
  const [username, setUsername] = useState(user.username || '')
  const [displayName, setDisplayName] = useState(user.display_name || '')
  const [savingProfile, setSavingProfile] = useState(false)
  const [profileMsg, setProfileMsg] = useState('')
  const [profileError, setProfileError] = useState('')
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState('')
  const [avatarMsg, setAvatarMsg] = useState('')

  function chooseTheme(choice: ThemeChoice) {
    setTheme(choice)
    setThemeState(choice)
  }

  async function saveProfile(event: FormEvent) {
    event.preventDefault()
    setProfileError('')
    setProfileMsg('')
    const nextUsername = username.trim()
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(nextUsername)) {
      setProfileError('用户名仅支持 2-64 位字母、数字、下划线或短横线')
      return
    }
    setSavingProfile(true)
    try {
      const updated = await api.updateProfile({
        username: nextUsername,
        display_name: displayName.trim(),
      })
      onUserUpdated(updated)
      setUsername(updated.username)
      setDisplayName(updated.display_name || '')
      setProfileMsg('已保存')
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : '保存失败')
    } finally {
      setSavingProfile(false)
    }
  }

  async function onPickAvatar(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setAvatarError('请选择图片文件')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setAvatarError('图片大小不能超过 5MB')
      return
    }
    setAvatarError('')
    setAvatarMsg('')
    setAvatarBusy(true)
    try {
      const dataUrl = await resizeImageToDataUrl(file, 128)
      const updated = await api.updateProfile({ avatar: dataUrl })
      onUserUpdated(updated)
      setAvatarMsg('头像已更新')
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : '上传头像失败')
    } finally {
      setAvatarBusy(false)
    }
  }

  async function clearAvatar() {
    setAvatarError('')
    setAvatarMsg('')
    setAvatarBusy(true)
    try {
      const updated = await api.updateProfile({ avatar: '' })
      onUserUpdated(updated)
      setAvatarMsg('已恢复默认头像')
    } catch (err) {
      setAvatarError(err instanceof Error ? err.message : '操作失败')
    } finally {
      setAvatarBusy(false)
    }
  }

  return (
    <div>
      <PageHeader title="账户设置" />

      <div className="max-w-3xl rounded-xl border border-line bg-panel px-4 py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <UserAvatar src={user.avatar} name={user.display_name || user.username} size={52} />
            <div>
              <div className="text-[13px] font-medium text-fg">头像</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => void onPickAvatar(e)}
            />
            <Button disabled={avatarBusy} onClick={() => fileRef.current?.click()}>
              <Camera size={13} />
              {avatarBusy ? '上传中…' : '更换头像'}
            </Button>
            {user.avatar && (
              <Button disabled={avatarBusy} onClick={() => void clearAvatar()}>
                <Trash2 size={13} />
                恢复默认
              </Button>
            )}
          </div>
        </div>
        {avatarMsg && <div className="mt-2 text-[11px] text-ok">{avatarMsg}</div>}
        <div className="mt-2">
          <ErrorLine message={avatarError} />
        </div>
      </div>

      <form onSubmit={saveProfile} className="mt-5 max-w-3xl rounded-xl border border-line bg-panel px-4 py-4">
        <div className="mb-3 text-[12px] font-medium text-fg">基本资料</div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1.5 block text-[11px] text-muted">用户名</span>
            <input
              value={username}
              onChange={(e) => {
                setUsername(e.target.value)
                setProfileMsg('')
              }}
              minLength={2}
              maxLength={64}
              className={`${inputClass} mono`}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[11px] text-muted">昵称 / 姓名</span>
            <input
              value={displayName}
              onChange={(e) => {
                setDisplayName(e.target.value)
                setProfileMsg('')
              }}
              maxLength={64}
              className={inputClass}
            />
          </label>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={savingProfile}>
            {savingProfile ? '保存中…' : '保存资料'}
          </Button>
          {profileMsg && <span className="text-[11px] text-ok">{profileMsg}</span>}
        </div>
        <div className="mt-2">
          <ErrorLine message={profileError} />
        </div>
      </form>

      <div className="mt-5 grid max-w-3xl grid-cols-1 gap-px overflow-hidden rounded-xl border border-line bg-line md:grid-cols-2">
        {[
          ['角色', user.role === 'admin' ? '管理员' : '成员'],
          ['最大实例数', !user.max_instances ? '不限制' : String(user.max_instances)],
          ['GPU 配额', !user.max_gpus ? '不限制' : `${user.max_gpus} 张`],
          ['状态', user.is_active ? '启用' : '禁用'],
          ['创建时间', user.created_at],
        ].map(([label, value]) => (
          <div key={label} className="bg-canvas px-4 py-3">
            <div className="text-[10px] text-muted">{label}</div>
            <div className="mono mt-1.5 text-[13px]">{value}</div>
          </div>
        ))}
      </div>

      <div className="mt-5 max-w-3xl rounded-xl border border-line bg-panel px-4 py-3.5">
        <div className="mb-3 text-[12px]">主题</div>
        <div className="flex flex-wrap gap-2">
          {THEMES.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => chooseTheme(id)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[12px] ${
                theme === id
                  ? 'border-accent bg-raised text-fg'
                  : 'border-line text-muted hover:border-strong hover:text-fg'
              }`}
            >
              <Icon size={14} strokeWidth={1.7} />
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-5 flex max-w-3xl items-center justify-between rounded-xl border border-line bg-panel px-4 py-3.5">
        <div className="text-[12px]">登录密码</div>
        <Button variant="primary" onClick={() => setChanging(true)}>
          修改密码
        </Button>
      </div>

      {changing && <ChangePasswordModal onClose={() => setChanging(false)} />}
    </div>
  )
}
