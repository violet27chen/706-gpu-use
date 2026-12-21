import { useEffect, useState, type FormEvent } from 'react'
import { KeyRound, Plus, Trash2 } from 'lucide-react'
import { api } from '../api'
import type { AdminSettings, User } from '../types'
import { Button, EmptyState, ErrorLine, Modal, PageHeader, inputClass } from '../components/ui'
import { CreateUserModal, ResetPasswordModal } from '../components/Modals'

export function UsersPage({ currentUserId }: { currentUserId: number }) {
  const [users, setUsers] = useState<User[]>([])
  const [settings, setSettings] = useState<AdminSettings | null>(null)
  const [settingsSaved, setSettingsSaved] = useState('')
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const [resetting, setResetting] = useState<User | null>(null)
  const [deleting, setDeleting] = useState<User | null>(null)
  const [forceDelete, setForceDelete] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [deleteBusy, setDeleteBusy] = useState(false)

  useEffect(() => {
    let active = true
    api
      .users()
      .then((rows) => active && setUsers(rows))
      .catch((err) => active && setError(err instanceof Error ? err.message : '成员列表读取失败'))
    api
      .adminSettings()
      .then((cfg) => active && setSettings(cfg))
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  async function saveSettings(event: FormEvent) {
    event.preventDefault()
    if (!settings) return
    setSettingsBusy(true)
    setSettingsSaved('')
    setError('')
    try {
      const updated = await api.updateAdminSettings(settings)
      setSettings(updated)
      setSettingsSaved('已保存')
    } catch (err) {
      setError(err instanceof Error ? err.message : '设置保存失败')
    } finally {
      setSettingsBusy(false)
    }
  }

  async function patch(
    user: User,
    payload: Partial<Pick<User, 'display_name' | 'is_active' | 'role' | 'max_instances' | 'max_gpus'>>,
  ) {
    setError('')
    try {
      const updated = await api.updateUser(user.id, payload)
      setUsers((rows) => rows.map((row) => (row.id === updated.id ? updated : row)))
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新失败')
    }
  }

  async function reload() {
    try {
      setUsers(await api.users())
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新失败')
    }
  }

  async function confirmDelete() {
    if (!deleting) return
    setDeleteError('')
    setDeleteBusy(true)
    try {
      await api.deleteUser(deleting.id, forceDelete)
      setUsers((rows) => rows.filter((row) => row.id !== deleting.id))
      setDeleting(null)
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '删除失败')
    } finally {
      setDeleteBusy(false)
    }
  }

  function renderRoleSelect(user: User) {
    return (
      <select
        value={user.role}
        disabled={user.id === currentUserId}
        onChange={(event) => void patch(user, { role: event.target.value as User['role'] })}
        className="h-7 rounded-md border border-line bg-canvas px-2 text-[11px] disabled:opacity-40"
      >
        <option value="user">成员</option>
        <option value="admin">管理员</option>
      </select>
    )
  }

  function renderActiveToggle(user: User) {
    return (
      <button
        type="button"
        onClick={() => void patch(user, { is_active: !user.is_active })}
        disabled={user.id === currentUserId}
        className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] disabled:opacity-40 ${
          user.is_active ? 'border-ok bg-ok text-canvas' : 'border-line bg-raised text-muted'
        }`}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-current" />
        {user.is_active ? '启用' : '禁用'}
      </button>
    )
  }

  function renderInstancesInput(user: User) {
    return (
      <div className="flex items-center gap-1.5">
        <input
          key={`${user.id}-${user.max_instances}`}
          type="number"
          min={0}
          max={50}
          title="0 表示不限制"
          defaultValue={user.max_instances ?? 0}
          aria-label="最大实例数"
          onBlur={(event) => {
            const value = Math.min(50, Math.max(0, Number(event.target.value) || 0))
            if (value !== user.max_instances) void patch(user, { max_instances: value })
          }}
          className="mono h-7 w-16 rounded-md border border-line bg-canvas px-2 text-[11px]"
        />
        {!user.max_instances && <span className="text-[10px] text-faint">不限</span>}
      </div>
    )
  }

  function renderGpusInput(user: User) {
    return (
      <div className="flex items-center gap-1.5">
        <input
          key={`${user.id}-gpu-${user.max_gpus}`}
          type="number"
          min={0}
          max={32}
          title="0 表示不限制"
          defaultValue={user.max_gpus ?? 0}
          aria-label="GPU 配额"
          onBlur={(event) => {
            const value = Math.min(32, Math.max(0, Number(event.target.value) || 0))
            if (value !== user.max_gpus) void patch(user, { max_gpus: value })
          }}
          className="mono h-7 w-16 rounded-md border border-line bg-canvas px-2 text-[11px]"
        />
        {!user.max_gpus && <span className="text-[10px] text-faint">不限</span>}
      </div>
    )
  }

  function renderRowActions(user: User) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setResetting(user)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line px-2.5 text-[11px] text-muted hover:border-accent hover:text-accent"
        >
          <KeyRound size={12} />
          重置密码
        </button>
        <button
          type="button"
          title={user.id === currentUserId ? '不能删除当前账号' : '删除'}
          disabled={user.id === currentUserId}
          onClick={() => {
            setDeleteError('')
            setForceDelete(false)
            setDeleting(user)
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line px-2.5 text-[11px] text-muted hover:border-accent hover:text-accent disabled:cursor-not-allowed disabled:opacity-30"
        >
          <Trash2 size={12} />
          删除
        </button>
      </div>
    )
  }

  return (
    <div className="min-w-0">
      <PageHeader
        title="成员管理"
        action={
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus size={14} />
            新建成员
          </Button>
        }
      />

      {settings && (
        <form
          onSubmit={saveSettings}
          className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2.5 rounded-xl border border-line bg-panel px-4 py-3 text-[11px]"
        >
          <label className="flex items-center gap-2 text-fg">
            <input
              type="checkbox"
              checked={settings.allow_registration}
              onChange={(e) => {
                setSettings({ ...settings, allow_registration: e.target.checked })
                setSettingsSaved('')
              }}
              className="accent-accent"
            />
            <span>开放自助注册</span>
          </label>

          <label className="flex items-center gap-2 whitespace-nowrap text-muted" title="0 表示不限制">
            <span>默认实例上限</span>
            <input
              type="number"
              min={0}
              max={50}
              value={settings.register_max_instances ?? 0}
              onChange={(e) => {
                setSettings({ ...settings, register_max_instances: Math.max(0, Number(e.target.value) || 0) })
                setSettingsSaved('')
              }}
              className="mono h-7 w-14 rounded-md border border-line bg-canvas px-2 text-[11px] text-fg"
            />
            {!(settings.register_max_instances ?? 0) && <span className="text-[10px] text-faint">不限</span>}
          </label>

          <label className="flex items-center gap-2 whitespace-nowrap text-muted" title="0 表示不限制">
            <span>默认 GPU 配额</span>
            <input
              type="number"
              min={0}
              max={32}
              value={settings.register_max_gpus ?? 0}
              onChange={(e) => {
                setSettings({ ...settings, register_max_gpus: Math.max(0, Number(e.target.value) || 0) })
                setSettingsSaved('')
              }}
              className="mono h-7 w-14 rounded-md border border-line bg-canvas px-2 text-[11px] text-fg"
            />
            {!(settings.register_max_gpus ?? 0) && <span className="text-[10px] text-faint">不限</span>}
          </label>

          <label className="flex items-center gap-2 whitespace-nowrap text-muted" title="0 表示不自动停机">
            <span>闲置停机 / 小时</span>
            <input
              type="number"
              min={0}
              max={168}
              value={settings.idle_stop_hours ?? 0}
              onChange={(e) => {
                setSettings({ ...settings, idle_stop_hours: Math.max(0, Number(e.target.value) || 0) })
                setSettingsSaved('')
              }}
              className="mono h-7 w-14 rounded-md border border-line bg-canvas px-2 text-[11px] text-fg"
            />
            {!(settings.idle_stop_hours ?? 0) && <span className="text-[10px] text-faint">不停机</span>}
          </label>

          <label className="flex items-center gap-2 whitespace-nowrap text-muted" title="留空表示自助注册无需工坊密码">
            <span>工坊密码</span>
            <input
              value={settings.register_code}
              onChange={(e) => {
                setSettings({ ...settings, register_code: e.target.value })
                setSettingsSaved('')
              }}
              maxLength={64}
              placeholder="留空不限制"
              className={`${inputClass} mono h-7 w-32 text-[11px]`}
            />
          </label>

          <div className="flex items-center gap-2">
            <Button type="submit" disabled={settingsBusy} className="h-7 px-3 text-[11px]">
              {settingsBusy ? '保存中…' : '保存策略'}
            </Button>
            {settingsSaved && <span className="text-ok">{settingsSaved}</span>}
          </div>
        </form>
      )}

      <div className="mb-3">
        <ErrorLine message={error} />
      </div>

      <div className="hidden overflow-x-auto rounded-xl border border-line md:block">
        <table className="w-full min-w-[820px] border-collapse text-left">
          <thead className="bg-raised">
            <tr>
              {['成员', '角色', '状态', '已用资源', '最大实例数', 'GPU 配额', '创建时间', '操作'].map((title) => (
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
            {users.map((user) => (
              <tr key={user.id} className="border-b border-line last:border-b-0 hover:bg-raised">
                <td className="px-3 py-2.5">
                  <div className="mono text-[12px] text-fg">{user.username}</div>
                  {user.display_name && <div className="mt-0.5 text-[10px] text-muted">{user.display_name}</div>}
                </td>
                <td className="px-3 py-2.5">{renderRoleSelect(user)}</td>
                <td className="px-3 py-2.5">{renderActiveToggle(user)}</td>
                <td className="mono px-3 py-2.5 text-[11px] text-muted">
                  <span>{user.instance_count ?? 0} 实例</span>
                  <span className="mx-1.5 text-faint">/</span>
                  <span className={(user.gpu_count ?? 0) > 0 ? 'text-accent' : ''}>
                    {user.gpu_count ?? 0} GPU
                  </span>
                </td>
                <td className="px-3 py-2.5">{renderInstancesInput(user)}</td>
                <td className="px-3 py-2.5">{renderGpusInput(user)}</td>
                <td className="mono px-3 py-2.5 text-[10px] text-muted">{user.created_at}</td>
                <td className="px-3 py-2.5">{renderRowActions(user)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!users.length && <EmptyState>暂无成员</EmptyState>}
      </div>

      <div className="space-y-3 md:hidden">
        {users.map((user) => (
          <div key={user.id} className="rounded-xl border border-line bg-panel p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="mono truncate text-[13px] text-fg">{user.username}</div>
                {user.display_name && <div className="text-[10px] text-muted">{user.display_name}</div>}
              </div>
              {renderActiveToggle(user)}
            </div>
            <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
              <div>
                <div className="mb-1 text-muted">角色</div>
                {renderRoleSelect(user)}
              </div>
              <div>
                <div className="mb-1 text-muted">最大实例数</div>
                {renderInstancesInput(user)}
              </div>
              <div>
                <div className="mb-1 text-muted">已用资源</div>
                <div className="mono pt-1 text-[11px] text-fg">
                  {user.instance_count ?? 0} 实例 / {user.gpu_count ?? 0} 卡
                </div>
              </div>
            </div>
            <div className="mt-2.5 flex items-center justify-between gap-3 text-[11px]">
              <span className="text-muted">创建时间</span>
              <span className="mono text-[10px] text-muted">{user.created_at}</span>
            </div>
            <div className="mt-3 flex justify-end border-t border-line pt-2.5">{renderRowActions(user)}</div>
          </div>
        ))}
        {!users.length && <EmptyState>暂无成员</EmptyState>}
      </div>

      {creating && (
        <CreateUserModal
          onClose={() => setCreating(false)}
          onCreated={() => {
            setCreating(false)
            void reload()
          }}
        />
      )}
      {resetting && <ResetPasswordModal target={resetting} onClose={() => setResetting(null)} />}
      {deleting && (
        <Modal title="删除成员" onClose={() => !deleteBusy && setDeleting(null)}>
          <div className="space-y-4">
            <div className="rounded-lg border border-line bg-raised px-3.5 py-3 text-[12px]">
              确认删除成员 <span className="mono text-fg">{deleting.username}</span>？
            </div>
            {(deleting.instance_count ?? 0) > 0 && (
              <label className="flex items-center gap-2 rounded-lg border border-line bg-canvas px-3 py-2 text-[11px]">
                <input
                  type="checkbox"
                  checked={forceDelete}
                  onChange={(e) => setForceDelete(e.target.checked)}
                  className="accent-accent"
                />
                <span>同时销毁其名下 {deleting.instance_count} 个实例</span>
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
