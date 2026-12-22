import type {
  AdminSettings,
  AuthConfig,
  FileListResponse,
  GpuHistorySample,
  GpuResponse,
  HostDevice,
  ImageResource,
  Instance,
  InstanceMount,
  OpenClawAdminSettings,
  OpenClawDefaults,
  OpenClawInstance,
  OpenClawModelTestEvent,
  OpenClawPoolModelUpdate,
  OpenClawTestMessage,
  OpenClawWechatStatus,
  OperationLog,
  SystemAlert,
  SystemMetrics,
  User,
} from './types'

const TOKEN_KEY = 'workshop706_token'

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function setToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token)
}

export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY)
}

export interface LoadingState {
  active: boolean
  blocking: boolean
}

// 后台轮询和自带进度的操作使用 silent。
let pendingRequests = 0
let pendingWrites = 0
const loadingListeners = new Set<(loading: LoadingState) => void>()

function loadingState(): LoadingState {
  return { active: pendingRequests > 0, blocking: pendingWrites > 0 }
}

export function subscribeLoading(listener: (loading: LoadingState) => void): () => void {
  loadingListeners.add(listener)
  listener(loadingState())
  return () => {
    loadingListeners.delete(listener)
  }
}

function emitLoading() {
  const loading = loadingState()
  loadingListeners.forEach((listener) => listener(loading))
}

async function request<T>(path: string, options: RequestInit = {}, meta: { silent?: boolean } = {}): Promise<T> {
  const silent = meta.silent === true
  const method = (options.method ?? 'GET').toUpperCase()
  const writes = method !== 'GET' && method !== 'HEAD'
  if (!silent) {
    pendingRequests += 1
    if (writes) pendingWrites += 1
    emitLoading()
  }
  try {
    const token = getToken()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...((options.headers as Record<string, string>) || {}),
    }
    const response = await fetch(path, { ...options, headers })
    let body: any = {}
    try {
      body = await response.json()
    } catch {
      body = {}
    }
    if (!response.ok) {
      if (response.status === 401 && path !== '/api/auth/login') {
        clearToken()
        window.dispatchEvent(new Event('auth:expired'))
      }
      throw new Error(body.detail || `请求失败 (${response.status})`)
    }
    return body as T
  } finally {
    if (!silent) {
      pendingRequests -= 1
      if (writes) pendingWrites -= 1
      emitLoading()
    }
  }
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  body: body === undefined ? undefined : JSON.stringify(body),
})

async function streamOpenClawTestModel(
  messages: OpenClawTestMessage[],
  onEvent: (event: OpenClawModelTestEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const token = getToken()
  const response = await fetch('/api/openclaw/admin/model-test/stream', {
    ...json('POST', { messages }),
    signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  if (response.status === 401) {
    clearToken()
    window.dispatchEvent(new Event('auth:expired'))
  }
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('无法建立模型测试连接。')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('模型连接在回复完成前中断。')
      pending += decoder.decode(chunk.value, { stream: true })
      const frames = pending.split(/\r?\n\r?\n/)
      pending = frames.pop() ?? ''
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const event = JSON.parse(data) as OpenClawModelTestEvent
        onEvent(event)
        if (event.type === 'done' || event.type === 'error') return
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export interface UpdateInstancePayload {
  name?: string
  note?: string
  image?: string
  gpu_ids?: number[]
  gpu_requests?: { profile_id: string; count: number }[]
  gpu_shared?: boolean
  cpu_limit?: number
  memory_limit_gb?: number
  shm_size_gb?: number
  devices?: string[]
  mounts?: InstanceMount[]
  ssh_user?: string
  ssh_password?: string
  desktop_enabled?: boolean
  apply_restart?: boolean
}

function uploadFileRequest(
  instanceId: number,
  dir: string,
  rel: string,
  file: File,
  onProgress: (loaded: number, total: number) => void,
): Promise<{ ok: boolean; path: string; size: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(
      'POST',
      `/api/instances/${instanceId}/files/upload?dir=${encodeURIComponent(dir)}&rel=${encodeURIComponent(rel)}`,
    )
    const token = getToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (event) => {
      onProgress(event.loaded, event.lengthComputable ? event.total : file.size)
    }
    xhr.onload = () => {
      let body: any = {}
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        body = {}
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body)
      else reject(new Error(body.detail || `上传失败 (${xhr.status})`))
    }
    xhr.onerror = () => reject(new Error('上传失败：网络错误'))
    xhr.onabort = () => reject(new Error('已取消'))
    xhr.send(file)
  })
}

function downloadFileRequest(
  instanceId: number,
  path: string,
  onProgress: (loaded: number, total: number) => void,
): Promise<{ blob: Blob; filename: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', `/api/instances/${instanceId}/files/download?path=${encodeURIComponent(path)}`)
    const token = getToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.responseType = 'blob'
    xhr.onprogress = (event) => {
      onProgress(event.loaded, event.lengthComputable ? event.total : 0)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        let filename = path.split('/').pop() || 'download'
        const disposition = xhr.getResponseHeader('Content-Disposition') || ''
        const match = disposition.match(/filename\*=UTF-8''([^;]+)/i)
        if (match) {
          try {
            filename = decodeURIComponent(match[1])
          } catch {
            /* keep basename */
          }
        }
        resolve({ blob: xhr.response as Blob, filename })
        return
      }
      const blob = xhr.response as Blob | null
      if (blob && typeof blob.text === 'function') {
        blob
          .text()
          .then((text) => {
            let message = `下载失败 (${xhr.status})`
            try {
              message = JSON.parse(text).detail || message
            } catch {
              /* ignore */
            }
            reject(new Error(message))
          })
          .catch(() => reject(new Error(`下载失败 (${xhr.status})`)))
      } else {
        reject(new Error(`下载失败 (${xhr.status})`))
      }
    }
    xhr.onerror = () => reject(new Error('下载失败：网络错误'))
    xhr.onabort = () => reject(new Error('已取消'))
    xhr.send()
  })
}

export const api = {
  login: (username: string, password: string) =>
    request<{ access_token: string; token_type: string; user: User }>(
      '/api/auth/login',
      json('POST', { username, password }),
    ),
  authConfig: () => request<AuthConfig>('/api/auth/config', {}, { silent: true }),
  register: (payload: { username: string; display_name?: string; password: string; register_code?: string }) =>
    request<{ access_token: string; token_type: string; user: User }>(
      '/api/auth/register',
      json('POST', payload),
    ),
  me: () => request<User>('/api/auth/me'),
  updateProfile: (payload: { username?: string; display_name?: string; avatar?: string }) =>
    request<User>('/api/auth/me', json('PATCH', payload)),
  changePassword: (old_password: string, new_password: string) =>
    request<{ ok: boolean }>('/api/auth/change-password', json('POST', { old_password, new_password })),

  gpus: (silent = false, excludeInstanceId?: number) =>
    request<GpuResponse>(
      excludeInstanceId ? `/api/gpus?exclude_instance_id=${excludeInstanceId}` : '/api/gpus',
      {},
      { silent },
    ),
  gpuHistory: (silent = true) =>
    request<{ history: GpuHistorySample[] }>('/api/gpus/history', {}, { silent }),
  hostDevices: (silent = true) =>
    request<{ devices: HostDevice[] }>('/api/gpus/devices', {}, { silent }),
  instances: (silent = false) => request<Instance[]>('/api/instances', {}, { silent }),
  systemMetrics: (silent = false) =>
    request<{ system: SystemMetrics; alerts: SystemAlert[] }>('/api/system/metrics', {}, { silent }),
  createInstance: (payload: {
    name: string
    note: string
    image: string
    gpu_ids: number[]
    gpu_requests?: { profile_id: string; count: number }[]
    gpu_shared?: boolean
    cpu_limit?: number
    memory_limit_gb?: number
    shm_size_gb?: number
    devices?: string[]
    mounts?: InstanceMount[]
    ssh_user: string
    ssh_password: string
    desktop_enabled: boolean
    duration_days?: number
  }) => request<Instance>('/api/instances', json('POST', payload)),
  updateInstance: (id: number, payload: UpdateInstancePayload) =>
    request<Instance>(`/api/instances/${id}`, json('PATCH', payload)),
  renewInstance: (id: number, days: number, start_after = false) =>
    request<Instance>(`/api/instances/${id}/renew`, json('POST', { days, start_after })),
  transferInstance: (id: number, target_user_id: number) =>
    request<Instance>(`/api/instances/${id}/transfer`, json('POST', { target_user_id })),
  addCollaborator: (id: number, user_id: number) =>
    request<Instance>(`/api/instances/${id}/collaborators`, json('POST', { user_id })),
  requestCollaboration: (id: number, note = '') =>
    request<Instance>(`/api/instances/${id}/collaborators/request`, json('POST', { note })),
  approveCollaborator: (id: number, target_user_id: number) =>
    request<Instance>(`/api/instances/${id}/collaborators/${target_user_id}/approve`, json('POST')),
  removeCollaborator: (id: number, target_user_id: number) =>
    request<Instance>(`/api/instances/${id}/collaborators/${target_user_id}`, { method: 'DELETE' }),
  cancelCollaborationRequest: (id: number) =>
    request<Instance>(`/api/instances/${id}/collaborators/request`, { method: 'DELETE' }),
  userChoices: () =>
    request<Array<{ id: number; username: string; display_name: string; role: string }>>(
      '/api/users/choices',
      {},
      { silent: true },
    ),
  instanceAction: (id: number, action: 'start' | 'stop' | 'restart') =>
    request<Instance>(`/api/instances/${id}/${action}`, json('POST')),
  destroyInstance: (id: number) =>
    request<{ ok: boolean; preserved_dir: string }>(`/api/instances/${id}`, { method: 'DELETE' }),
  instanceLoss: (id: number, source = '', silent = true) =>
    request<import('./types').InstanceLossResponse>(
      `/api/instances/${id}/loss${source ? `?source=${encodeURIComponent(source)}` : ''}`,
      {},
      { silent },
    ),

  images: (scope: 'all' | 'public' | 'private' | 'mine' = 'all', silent = false) =>
    request<ImageResource[]>(`/api/images?scope=${scope}`, {}, { silent }),
  createImage: (payload: {
    name: string
    image_ref: string
    icon_key?: string
    description?: string
    visibility?: 'public' | 'private'
    pull_now?: boolean
  }) => request<ImageResource>('/api/images', json('POST', payload)),
  updateImage: (
    id: number,
    payload: {
      name?: string
      icon_key?: string
      description?: string
      visibility?: 'public' | 'private'
    },
  ) => request<ImageResource>(`/api/images/${id}`, json('PATCH', payload)),
  pullImage: (id: number) => request<ImageResource>(`/api/images/${id}/pull`, json('POST')),
  deleteImage: (id: number, removeLocal = false) =>
    request<{ ok: boolean }>(`/api/images/${id}?remove_local=${removeLocal ? 'true' : 'false'}`, {
      method: 'DELETE',
    }),
  commitInstance: (
    instanceId: number,
    payload: {
      name: string
      tag?: string
      icon_key?: string
      description?: string
      visibility?: 'public' | 'private'
    },
  ) => request<ImageResource>(`/api/images/commit/${instanceId}`, json('POST', payload)),

  files: (id: number, path: string) =>
    request<FileListResponse>(`/api/instances/${id}/files?path=${encodeURIComponent(path)}`, {}, { silent: true }),
  mkdir: (id: number, path: string) =>
    request<{ ok: boolean; path: string }>(`/api/instances/${id}/files/mkdir`, json('POST', { path }), { silent: true }),
  renameFile: (id: number, path: string, new_path: string) =>
    request<{ ok: boolean; path: string }>(
      `/api/instances/${id}/files/rename`,
      json('POST', { path, new_path }),
      { silent: true },
    ),
  deleteFile: (id: number, path: string) =>
    request<{ ok: boolean; path: string }>(
      `/api/instances/${id}/files?path=${encodeURIComponent(path)}`,
      { method: 'DELETE' },
      { silent: true },
    ),
  uploadFile: uploadFileRequest,
  downloadFile: downloadFileRequest,


  storageInfo: () =>
    request<{ sftp_host: string; sftp_port: number; sftp_user: string; sftp_command: string }>(
      '/api/storage/info',
      {},
      { silent: true },
    ),
  storageList: (path = '') =>
    request<{ path: string; parent: string; entries: { name: string; path: string; is_dir: boolean; size: number; mtime: number }[] }>(
      `/api/storage/list?path=${encodeURIComponent(path)}`,
      {},
      { silent: true },
    ),
  uploadStorageFile: (
    dir: string,
    rel: string,
    file: File,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<{ ok: boolean; path: string; size: number }> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open(
        'POST',
        `/api/storage/upload?dir=${encodeURIComponent(dir)}&rel=${encodeURIComponent(rel)}`,
      )
      const token = getToken()
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      if (onProgress) {
        xhr.upload.onprogress = (event) => {
          onProgress(event.loaded, event.lengthComputable ? event.total : file.size)
        }
      }
      xhr.onload = () => {
        let body: any = {}
        try {
          body = JSON.parse(xhr.responseText)
        } catch {
          body = {}
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(body)
        else reject(new Error(body.detail || `上传失败 (${xhr.status})`))
      }
      xhr.onerror = () => reject(new Error('上传失败：网络错误'))
      xhr.onabort = () => reject(new Error('已取消'))
      xhr.send(file)
    }),
  downloadStorageFile: async (path: string, filename: string) => {
    const token = getToken()
    const res = await fetch(`/api/storage/download?path=${encodeURIComponent(path)}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
    if (!res.ok) throw new Error(`下载失败 (${res.status})`)
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  },
  mkdirStorage: (path: string) =>
    request<{ ok: boolean }>('/api/storage/mkdir', json('POST', { path }), { silent: true }),
  renameStorage: (path: string, new_path: string) =>
    request<{ ok: boolean }>('/api/storage/rename', json('POST', { path, new_path }), { silent: true }),
  copyStorage: (sources: string[], dest_dir: string) =>
    request<{ ok: boolean; count: number }>('/api/storage/copy', json('POST', { sources, dest_dir }), { silent: true }),
  moveStorage: (sources: string[], dest_dir: string) =>
    request<{ ok: boolean; count: number }>('/api/storage/move', json('POST', { sources, dest_dir }), { silent: true }),
  deleteStorage: (paths: string[]) =>
    request<{ ok: boolean; count: number }>('/api/storage/delete', json('POST', { paths }), { silent: true }),
  extractStorage: (path: string) =>
    request<{ ok: boolean }>(`/api/storage/extract?path=${encodeURIComponent(path)}`, json('POST'), { silent: true }),

  users: () => request<User[]>('/api/users'),
  createUser: (payload: {
    username: string
    display_name?: string
    password: string
    role: string
    max_instances: number
    max_gpus: number
  }) => request<User>('/api/users', json('POST', payload)),
  updateUser: (
    id: number,
    payload: Partial<Pick<User, 'display_name' | 'is_active' | 'role' | 'max_instances' | 'max_gpus'>>,
  ) => request<User>(`/api/users/${id}`, json('PATCH', payload)),
  resetPassword: (id: number, new_password?: string) =>
    request<{ ok: boolean; new_password: string }>(`/api/users/${id}/reset-password`, json('POST', { new_password })),
  deleteUser: (id: number, force = false) =>
    request<{ ok: boolean; username: string; destroyed_instances?: number }>(
      `/api/users/${id}?force=${force ? 'true' : 'false'}`,
      { method: 'DELETE' },
    ),
  adminSettings: () => request<AdminSettings>('/api/users/settings'),
  updateAdminSettings: (payload: Partial<AdminSettings>) =>
    request<AdminSettings>('/api/users/settings', json('PATCH', payload)),

  logs: () => request<OperationLog[]>('/api/logs'),

  openclawMe: (silent = false) =>
    request<{ instance: OpenClawInstance | null; defaults: OpenClawDefaults }>('/api/openclaw/me', undefined, { silent }),
  openclawClaim: (payload: {
    use_admin_llm: boolean
    llm_provider?: string
    llm_base_url?: string
    llm_model?: string
    llm_api_key?: string
  }) => request<OpenClawInstance>('/api/openclaw/claim', json('POST', payload), { silent: true }),
  openclawConfig: (payload: {
    use_admin_llm?: boolean
    llm_provider?: string
    llm_base_url?: string
    llm_model?: string
    llm_api_key?: string
    avatar?: string
  }) => request<OpenClawInstance>('/api/openclaw/config', json('PATCH', payload), { silent: true }),
  openclawAction: (action: 'start' | 'stop' | 'restart') =>
    request<OpenClawInstance>(`/api/openclaw/action/${action}`, json('POST'), { silent: true }),
  openclawWechatLogin: () =>
    request<{ ok: boolean; state: string }>('/api/openclaw/wechat/login', json('POST'), { silent: true }),
  openclawWechatStatus: (silent = true) =>
    request<OpenClawWechatStatus>('/api/openclaw/wechat/status', undefined, { silent }),
  openclawLogs: () => request<{ logs: string }>('/api/openclaw/logs', undefined, { silent: true }),
  openclawRelease: () => request<{ ok: boolean }>('/api/openclaw', { method: 'DELETE' }, { silent: true }),
  openclawAdminSettings: () =>
    request<OpenClawAdminSettings>('/api/openclaw/admin/settings', undefined, { silent: true }),
  openclawTestModel: streamOpenClawTestModel,
  openclawPrepull: () =>
    request<{ ok: boolean; cached: boolean; already_cached: boolean; image: string }>(
      '/api/openclaw/admin/prepull',
      json('POST'),
      { silent: true },
    ),
  openclawUpdateAdminSettings: (payload: {
    image?: string
    memory_limit_mb?: number
    default_provider?: string
    default_base_url?: string
    default_model?: string
    default_api_key?: string
    pool_models?: OpenClawPoolModelUpdate[]
  }) => request<OpenClawAdminSettings>('/api/openclaw/admin/settings', json('PUT', payload), { silent: true }),
  openclawAdminInstances: () =>
    request<OpenClawInstance[]>('/api/openclaw/admin/instances', undefined, { silent: true }),
  openclawExternalToken: (expires_days = 30) =>
    request<{
      token: string
      expires_days: number
      username: string
      role: 'admin' | 'user'
      instructions: string
      api_guide: string
      mcp_version: string
      tools: string[]
    }>(
      '/api/openclaw/external-token',
      json('POST', { expires_days }),
      { silent: true },
    ),
}
