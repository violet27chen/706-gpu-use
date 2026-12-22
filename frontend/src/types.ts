export interface User {
  id: number
  username: string
  display_name: string
  avatar?: string
  role: 'admin' | 'user'
  is_active: boolean
  max_instances: number
  max_gpus: number
  instance_count?: number
  gpu_count?: number
  created_at: string
}

export interface AuthConfig {
  allow_registration: boolean
  require_code: boolean
  default_max_instances: number
}

export interface AdminSettings {
  allow_registration: boolean
  register_max_instances: number
  register_max_gpus: number
  idle_stop_hours: number
  register_code: string
}

export interface GpuOccupant {
  username: string
  display_name?: string
  avatar?: string
  instance: string
  shared?: boolean
  idle_minutes?: number
  kind?: 'instance' | 'job'
  memory_gb?: number
  model_name?: string
}

export interface GpuSliceInfo {
  instance_id: number
  instance: string
  username: string
  display_name?: string
  profile_id: string
  model_name: string
  memory_gb: number
}

export interface VgpuProfile {
  id: string
  label: string
  short_name: string
  model_name: string
  memory_gb: number
  memory_mb: number
  is_full_card: boolean
  max_count_for_instance: number
  total_slices_available: number
}

export interface GpuAllocation {
  physical_gpu_id: number
  profile_id: string
  model_name: string
  memory_gb: number
  memory_mb: number
}

export interface GpuRequestItem {
  profile_id: string
  count: number
}

export interface GpuProcess {
  pid: number
  name: string
  full_name?: string
  memory_used: number
}

export interface Gpu {
  index: number
  uuid?: string
  name: string
  utilization: number
  memory_used: number
  memory_total: number
  temperature: number
  power_draw?: number
  power_limit?: number
  pstate?: string
  processes?: GpuProcess[]
  occupied: boolean
  exclusive?: boolean
  shared_only?: boolean
  occupants: GpuOccupant[]
  total_gb?: number
  allocated_gb?: number
  free_gb?: number
  slices?: GpuSliceInfo[]
}

export interface GpuHistorySample {
  time: string
  gpus: {
    index: number
    utilization: number
    memory_percent: number
    temperature: number
    power_draw: number
  }[]
}

export interface HostDevice {
  path: string
  name: string
  category: string
}

export interface SystemMetrics {
  cpu: {
    percent: number
    cores: number
    load: number[]
  }
  memory: {
    total: number
    used: number
    available: number
    percent: number
    swap_total: number
    swap_used: number
  }
  disk: {
    path: string
    total: number
    used: number
    free: number
    percent: number
  }
  uptime: number
  kernel: string
}

export interface SystemAlert {
  key: string
  level: 'warning' | 'critical'
  title: string
  message: string
  value: number
  threshold: number
}

export interface GpuResponse {
  available: boolean
  docker_available: boolean
  vgpu_enabled?: boolean
  vgpu_profiles?: VgpuProfile[]
  gpus: Gpu[]
  system?: SystemMetrics
  alerts?: SystemAlert[]
}

export interface InstanceMount {
  source: string
  target: string
  readonly?: boolean
}

export interface InstanceCollaborator {
  id: number
  username: string
  display_name: string
  avatar?: string
}

export interface CollaborationRequest extends InstanceCollaborator {
  note: string
  created_at: string
}

export interface Instance {
  id: number
  name: string
  note: string
  image: string
  runtime?: 'linux' | 'windows'
  icon_key?: string
  gpu_ids: number[]
  gpu_allocations?: GpuAllocation[]
  gpu_summary?: string
  gpu_shared?: boolean
  cpu_limit?: number
  memory_limit_gb?: number
  shm_size_gb?: number
  devices?: string[]
  mounts?: InstanceMount[]
  ip_address?: string
  ssh_port: number
  ssh_host: string
  ssh_user: string
  desktop_enabled: boolean
  desktop_port: number
  desktop_url: string
  ssh_command: string
  status: 'running' | 'stopped' | 'initializing' | 'error' | 'expired'
  error: string
  oom_killed?: boolean
  exit_reason?: string
  idle_minutes?: number
  expires_at?: string
  retain_until?: string
  expires_in_seconds?: number | null
  retain_in_seconds?: number | null
  needs_recreate?: boolean
  progress: number
  progress_stage: string
  host_dir: string
  created_at: string
  owner_id?: number
  owner?: string
  owner_display_name?: string
  owner_avatar?: string
  is_owner?: boolean
  can_manage?: boolean
  can_admin_instance?: boolean
  is_collaborator?: boolean
  my_collab_status?: '' | 'approved' | 'pending'
  my_collab_request?: CollaborationRequest | null
  collaborators?: InstanceCollaborator[]
  pending_requests?: CollaborationRequest[]
}

export interface InstanceLossSource {
  id: string
  label: string
  format: string
  updated_at: string
  size: number
}

export interface InstanceLossPoint {
  x: number
  train_loss: number | null
  val_loss: number | null
  sub?: Record<string, [number | null, number | null]>
}

export interface InstanceLossSummary {
  latest_x: number | null
  latest_train: number | null
  latest_val: number | null
  best_val: number | null
  best_val_x: number | null
  total_points: number
  updated_at: string
}

export interface InstanceLossResponse {
  instance_id: number
  instance_name: string
  sources: InstanceLossSource[]
  active_source: string | null
  x_label: string
  sub_series: string[]
  points: InstanceLossPoint[]
  summary: InstanceLossSummary | null
}

export interface TrainingJob {
  id: number
  name: string
  image: string
  icon_key?: string
  command: string
  gpu_count: number
  gpu_shared: boolean
  cpu_limit: number
  memory_limit_gb: number
  shm_size_gb: number
  assigned_gpu_ids: number[]
  status: 'ready' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  exit_code: number | null
  oom_killed: boolean
  error: string
  host_dir: string
  sftp_host: string
  sftp_port: number
  sftp_user: string
  sftp_command: string
  created_at: string
  started_at: string
  finished_at: string
  owner?: string
  owner_display_name?: string
}

export interface OperationLog {
  id: number
  actor_name: string
  action: string
  target: string
  detail: string
  created_at: string
}

export interface ImageResource {
  runtime?: 'linux' | 'windows'
  unavailable_reason?: string
  software_emulation?: boolean
  id: number
  name: string
  label: string
  image: string
  image_ref: string
  icon_key: string
  description: string
  desktop_image: string
  visibility: 'public' | 'private'
  source: 'preset' | 'custom' | 'committed'
  owner_id: number | null
  owner: string
  owner_display_name: string
  source_instance_name: string
  status: 'ready' | 'pulling' | 'building' | 'error'
  error: string
  progress?: number
  progress_stage?: string
  local_exists: boolean
  size_bytes: number
  created_at: string
}

export type PresetImage = ImageResource

export interface FileEntry {
  name: string
  path: string
  is_dir: boolean
  is_link: boolean
  size: number
  mtime: number
}

export interface FileListResponse {
  path: string
  parent: string
  entries: FileEntry[]
}

export interface OpenClawDefaults {
  image: string
  memory_limit_mb: number
  default_provider: string
  default_base_url: string
  default_model: string
  has_admin_key: boolean
  model_pool_size: number
}

export interface OpenClawInstance {
  id: number
  owner_id: number
  owner: string
  owner_display_name: string
  owner_avatar?: string
  name: string
  avatar?: string
  container_name: string
  image: string
  gateway_port: number
  status: 'creating' | 'starting' | 'running' | 'stopped' | 'error'
  wechat_bound: boolean
  wechat_account: string
  use_admin_llm: boolean
  llm_provider: string
  llm_base_url: string
  llm_model: string
  has_custom_key: boolean
  memory_limit_mb: number
  error: string
  created_at: string
  updated_at: string
}

export interface OpenClawWechatStatus {
  state: 'idle' | 'installing' | 'waiting_scan' | 'bound' | 'error'
  message: string
  qr_text: string
  qr_url: string
  progress?: number
}

export interface OpenClawAdminSettings {
  image: string
  image_cached?: boolean
  memory_limit_mb: number
  default_provider: string
  default_base_url: string
  default_model: string
  has_default_api_key: boolean
  pool_models: OpenClawPoolModel[]
}

export interface OpenClawPoolModel {
  id: string
  model: string
  provider: string
  base_url: string
  use_default_connection: boolean
  has_api_key: boolean
}

export type OpenClawPoolModelUpdate = Omit<OpenClawPoolModel, 'id' | 'has_api_key'> & {
  id?: string
  api_key?: string
}

export interface OpenClawTestMessage {
  role: 'user' | 'assistant'
  content: string
}

export type OpenClawModelTestEvent =
  | { type: 'model'; model: string; attempt: number }
  | { type: 'reasoning' | 'answer'; delta: string }
  | { type: 'done'; model: string; elapsed_ms: number }
  | { type: 'error'; model: string; attempt: number; elapsed_ms: number; message: string; upstream_status: number | null }
