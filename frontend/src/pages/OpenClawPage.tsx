import { lazy, Suspense, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  Bot,
  Camera,
  CheckCircle2,
  ExternalLink,
  MessageSquareText,
  Play,
  QrCode,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react'
import { api } from '../api'
import type {
  OpenClawAdminSettings,
  OpenClawDefaults,
  OpenClawInstance,
  OpenClawWechatStatus,
  User,
} from '../types'
import {
  Button,
  ErrorLine,
  Field,
  Modal,
  PageHeader,
  ProgressBar,
  UserAvatar,
  monoInputClass,
} from '../components/ui'
import { ExternalAssistantPanel } from '../components/ExternalAssistantPanel'
import { ModelPoolFields, poolModelDrafts, poolModelUpdates, type PoolModelDraft } from '../components/ModelPoolFields'
import {
  LLM_PROVIDER_PRESETS,
  LlmProviderFields,
  findProviderPreset,
} from '../components/LlmProviderFields'

const OpenClawModelTest = lazy(() => import('../components/OpenClawModelTest').then((module) => ({ default: module.OpenClawModelTest })))

function resizeAvatarToDataUrl(file: File, maxSize = 160): Promise<string> {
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

function statusBadge(status: OpenClawInstance['status']) {
  const map = {
    running: { label: '已就绪', cls: 'border-ok/25 bg-ok/10 text-ok', pulse: false },
    starting: { label: '初始化中', cls: 'border-warn/30 bg-warn/10 text-warn', pulse: true },
    stopped: { label: '已停止', cls: 'border-line bg-raised text-muted', pulse: false },
    creating: { label: '创建中', cls: 'border-accent/25 bg-accent-soft text-accent', pulse: true },
    error: { label: '异常', cls: 'border-danger/25 bg-danger/10 text-danger', pulse: false },
  }[status]
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${map.cls}`}>
      {map.pulse && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
      {map.label}
    </span>
  )
}

const ASSISTANT_TAB_PATHS = {
  external: '/assistant/prompt',
  builtin: '/assistant/openclaw',
  test: '/assistant/test',
} as const

type AssistantTab = keyof typeof ASSISTANT_TAB_PATHS

function assistantTabFromPath(pathname: string, isAdmin: boolean): AssistantTab {
  const clean = pathname.replace(/\/+$/, '')
  if (clean === ASSISTANT_TAB_PATHS.builtin || clean === '/openclaw') return 'builtin'
  if (clean === ASSISTANT_TAB_PATHS.test && isAdmin) return 'test'
  return 'external'
}

export function OpenClawPage({ user }: { user: User }) {
  const isAdmin = user.role === 'admin'
  const avatarFileRef = useRef<HTMLInputElement | null>(null)
  const [tab, setTab] = useState<AssistantTab>(() => assistantTabFromPath(window.location.pathname, isAdmin))

  function switchTab(next: AssistantTab, openDefaults = false) {
    setTab(next)
    const target = ASSISTANT_TAB_PATHS[next] + (openDefaults ? '#defaults' : '')
    if (window.location.pathname + window.location.hash !== target) {
      window.history.pushState({ tab: next }, '', target)
    }
  }

  useEffect(() => {
    const onPopState = () => setTab(assistantTabFromPath(window.location.pathname, isAdmin))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [isAdmin])
  const [instance, setInstance] = useState<OpenClawInstance | null>(null)
  const [defaults, setDefaults] = useState<OpenClawDefaults | null>(null)
  const modelPoolSize = defaults?.model_pool_size ?? 0
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [savingAvatar, setSavingAvatar] = useState(false)
  const [actionLabel, setActionLabel] = useState('')
  const [actionProgress, setActionProgress] = useState(0)
  const [error, setError] = useState('')
  const [msg, setMsg] = useState('')

  // 认领/个人模型配置
  const defaultPreset = LLM_PROVIDER_PRESETS[0]
  const [useAdminLlm, setUseAdminLlm] = useState(true)
  const [llmProvider, setLlmProvider] = useState(defaultPreset.id)
  const [llmBaseUrl, setLlmBaseUrl] = useState(defaultPreset.baseUrl)
  const [llmModel, setLlmModel] = useState(defaultPreset.defaultModel)
  const [llmApiKey, setLlmApiKey] = useState('')
  const llmSyncedRef = useRef(false)

  // 微信扫码绑定
  const [wx, setWx] = useState<OpenClawWechatStatus>({
    state: 'idle',
    message: '',
    progress: 0,
    qr_text: '',
    qr_url: '',
  })

  // 日志弹窗 & 释放确认弹窗
  const [logsOpen, setLogsOpen] = useState(false)
  const [logsText, setLogsText] = useState('')
  const [releaseOpen, setReleaseOpen] = useState(false)

  // 管理员配置
  const [adminCfg, setAdminCfg] = useState<OpenClawAdminSettings | null>(null)
  const [adminMemInput, setAdminMemInput] = useState('2048')
  const [adminApiKey, setAdminApiKey] = useState('')
  const [adminPool, setAdminPool] = useState<PoolModelDraft[]>([])
  const nextPoolDraft = useRef(0)
  const [adminList, setAdminList] = useState<OpenClawInstance[]>([])
  const [adminMsg, setAdminMsg] = useState('')
  const [adminError, setAdminError] = useState('')
  const [savingAdmin, setSavingAdmin] = useState(false)
  const [prepulling, setPrepulling] = useState(false)
  const [prepullProgress, setPrepullProgress] = useState(0)
  const [prepullLabel, setPrepullLabel] = useState('')

  function applyLlmFromInstance(inst: OpenClawInstance) {
    setUseAdminLlm(inst.use_admin_llm)
    const provider = inst.llm_provider || defaultPreset.id
    const preset = findProviderPreset(provider)
    setLlmProvider(provider)
    setLlmBaseUrl(inst.llm_base_url || preset?.baseUrl || '')
    setLlmModel(inst.llm_model || preset?.defaultModel || '')
    llmSyncedRef.current = true
  }

  function handleSelectCustomLlm() {
    setUseAdminLlm(false)
    const preset = findProviderPreset(llmProvider) || defaultPreset
    if (!llmBaseUrl.trim() && !llmModel.trim()) {
      setLlmProvider(preset.id)
      setLlmBaseUrl(preset.baseUrl)
      setLlmModel(preset.defaultModel)
    }
  }

  async function loadMe(silent = false) {
    try {
      const res = await api.openclawMe(silent)
      setInstance(res.instance)
      setDefaults(res.defaults)
      if (res.instance) {
        if (!silent && !llmSyncedRef.current) {
          applyLlmFromInstance(res.instance)
        }
      } else {
        llmSyncedRef.current = false
      }
      if (!silent) setError('')
    } catch (err) {
      if (!silent) setError(err instanceof Error ? err.message : '读取助手状态失败')
    } finally {
      setLoading(false)
    }
  }

  async function loadAdmin() {
    if (!isAdmin) return
    const [configResult, instanceResult] = await Promise.allSettled([
      api.openclawAdminSettings(),
      api.openclawAdminInstances(),
    ])
    if (configResult.status === 'fulfilled') {
      const cfg = configResult.value
      setAdminCfg(cfg)
      setAdminPool(poolModelDrafts(cfg.pool_models ?? []))
      setAdminMemInput(String(cfg.memory_limit_mb ?? 2048))
    } else {
      setAdminError('读取全局默认配置失败。')
    }
    if (instanceResult.status === 'fulfilled') setAdminList(instanceResult.value)
  }

  useEffect(() => {
    void loadMe(false)
    if (isAdmin) void loadAdmin()
  }, [isAdmin])

  const hasAdminConfig = Boolean(adminCfg)
  useEffect(() => {
    if (tab === 'builtin' && !loading && hasAdminConfig && window.location.hash === '#defaults') {
      const form = document.getElementById('defaults')
      form?.focus({ preventScroll: true })
      form?.scrollIntoView({ block: 'start' })
    }
  }, [tab, loading, hasAdminConfig])

  // 定期静默同步实例真实状态，避免容器退出后界面仍显示运行中
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!busy) void loadMe(true)
    }, 5000)
    return () => window.clearInterval(timer)
  }, [busy])

  // 操作期间平滑推进进度条，提示用户任务仍在进行中
  useEffect(() => {
    if (!busy) {
      setActionProgress(0)
      return
    }
    setActionProgress(12)
    const timer = window.setInterval(() => {
      setActionProgress((prev) => {
        if (prev >= 90) return prev
        const step = prev < 40 ? 10 : prev < 70 ? 6 : 2
        return Math.min(90, prev + step)
      })
    }, 700)
    return () => window.clearInterval(timer)
  }, [busy])

  useEffect(() => {
    if (!prepulling) {
      setPrepullProgress(0)
      return
    }
    setPrepullProgress(10)
    const timer = window.setInterval(() => {
      setPrepullProgress((prev) => {
        if (prev >= 92) return prev
        const step = prev < 45 ? 8 : prev < 75 ? 4 : 2
        return Math.min(92, prev + step)
      })
    }, 900)
    return () => window.clearInterval(timer)
  }, [prepulling])

  useEffect(() => {
    if (wx.state !== 'installing' && wx.state !== 'waiting_scan') return
    let active = true
    const timer = window.setInterval(async () => {
      try {
        const next = await api.openclawWechatStatus(true)
        if (!active) return
        setWx(next)
        if (next.state === 'bound') {
          void loadMe(true)
          if (isAdmin) void loadAdmin()
        }
      } catch {
        /* ignore */
      }
    }, 2000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [wx.state, isAdmin])

  async function handleClaim(event: FormEvent) {
    event.preventDefault()
    if (!useAdminLlm) {
      if (!llmModel.trim()) {
        setError('请选择或输入模型名')
        return
      }
      if (!llmApiKey.trim()) {
        setError('请填写自定义 API Key')
        return
      }
    }
    setBusy(true)
    setActionLabel('正在检查镜像缓存并创建助手容器…')
    setError('')
    setMsg('')
    try {
      const created = await api.openclawClaim({
        use_admin_llm: useAdminLlm,
        llm_provider: llmProvider.trim() || defaultPreset.id,
        llm_base_url: llmBaseUrl.trim(),
        llm_model: llmModel.trim(),
        llm_api_key: llmApiKey.trim(),
      })
      setActionProgress(100)
      setInstance(created)
      applyLlmFromInstance(created)
      setLlmApiKey('')
      setMsg('认领成功！现在可以点击「微信扫码绑定」开始私聊。')
      if (isAdmin) void loadAdmin()
    } catch (err) {
      setError(err instanceof Error ? err.message : '认领失败')
    } finally {
      setBusy(false)
      setActionLabel('')
    }
  }

  async function handleSaveConfig(event: FormEvent) {
    event.preventDefault()
    if (!useAdminLlm) {
      if (!llmModel.trim()) {
        setError('请选择或输入模型名')
        return
      }
      if (!llmApiKey.trim() && !instance?.has_custom_key) {
        setError('请填写自定义 API Key')
        return
      }
    }
    setBusy(true)
    setActionLabel('正在保存并应用模型配置…')
    setError('')
    setMsg('')
    try {
      const updated = await api.openclawConfig({
        use_admin_llm: useAdminLlm,
        llm_provider: llmProvider.trim() || defaultPreset.id,
        llm_base_url: llmBaseUrl.trim(),
        llm_model: llmModel.trim(),
        llm_api_key: llmApiKey.trim() || undefined,
      })
      setActionProgress(100)
      setInstance(updated)
      applyLlmFromInstance(updated)
      setLlmApiKey('')
      setMsg('模型配置已保存并应用。')
      if (isAdmin) void loadAdmin()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败')
    } finally {
      setBusy(false)
      setActionLabel('')
    }
  }

  async function handleAvatarChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setError('请选择图片文件（PNG / JPG / WebP 等）')
      return
    }
    setSavingAvatar(true)
    setError('')
    setMsg('')
    try {
      const dataUrl = await resizeAvatarToDataUrl(file, 160)
      const updated = await api.openclawConfig({ avatar: dataUrl })
      setInstance(updated)
      setMsg('助手头像已更新。')
      if (isAdmin) void loadAdmin()
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新助手头像失败')
    } finally {
      setSavingAvatar(false)
    }
  }

  async function handleResetAvatar() {
    setSavingAvatar(true)
    setError('')
    setMsg('')
    try {
      const updated = await api.openclawConfig({ avatar: '' })
      setInstance(updated)
      setMsg('已恢复默认助手头像。')
      if (isAdmin) void loadAdmin()
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复默认头像失败')
    } finally {
      setSavingAvatar(false)
    }
  }

  async function handleAction(action: 'start' | 'stop' | 'restart') {
    const labels = {
      start: '正在启动助手容器…',
      stop: '正在停止助手容器…',
      restart: '正在重启助手容器…',
    }
    setBusy(true)
    setActionLabel(labels[action])
    setError('')
    setMsg('')
    try {
      const updated = await api.openclawAction(action)
      setActionProgress(100)
      setInstance(updated)
      if (isAdmin) void loadAdmin()
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败')
      void loadMe(true)
    } finally {
      setBusy(false)
      setActionLabel('')
    }
  }

  async function handleStartWechat() {
    setError('')
    setMsg('')
    try {
      setWx({ state: 'installing', message: '正在启动微信扫码登录流程...', progress: 10, qr_text: '', qr_url: '' })
      await api.openclawWechatLogin()
    } catch (err) {
      setWx({ state: 'error', message: err instanceof Error ? err.message : '启动扫码失败', progress: 0, qr_text: '', qr_url: '' })
      void loadMe(true)
    }
  }

  async function handleOpenLogs() {
    setLogsOpen(true)
    setLogsText('加载中…')
    try {
      const res = await api.openclawLogs()
      setLogsText(res.logs || '暂无日志')
    } catch (err) {
      setLogsText(err instanceof Error ? err.message : '读取日志失败')
    }
  }

  async function handleRelease() {
    setReleaseOpen(false)
    setBusy(true)
    setActionLabel('正在停止并移除助手容器…')
    setError('')
    setMsg('')
    try {
      await api.openclawRelease()
      setActionProgress(100)
      setInstance(null)
      llmSyncedRef.current = false
      setWx({ state: 'idle', message: '', progress: 0, qr_text: '', qr_url: '' })
      setMsg('已释放助手实例。')
      if (isAdmin) void loadAdmin()
    } catch (err) {
      setError(err instanceof Error ? err.message : '释放失败')
    } finally {
      setBusy(false)
      setActionLabel('')
    }
  }

  async function handleSaveAdmin(event: FormEvent) {
    event.preventDefault()
    if (!adminCfg || savingAdmin) return
    const parsedMem = parseInt(adminMemInput.trim(), 10)
    if (!Number.isFinite(parsedMem) || parsedMem < 256 || parsedMem > 16384) {
      setAdminError('单实例内存上限需为 256 至 16384 MB。')
      return
    }
    setAdminMsg('')
    setAdminError('')
    setSavingAdmin(true)
    try {
      const updated = await api.openclawUpdateAdminSettings({
        image: adminCfg.image.trim(),
        memory_limit_mb: parsedMem,
        default_provider: adminCfg.default_provider.trim() || 'openai',
        default_base_url: adminCfg.default_base_url.trim(),
        default_model: adminCfg.default_model.trim(),
        default_api_key: adminApiKey.trim() || undefined,
        pool_models: poolModelUpdates(adminPool),
      })
      setAdminCfg(updated)
      setAdminPool(poolModelDrafts(updated.pool_models ?? []))
      setAdminMemInput(String(updated.memory_limit_mb))
      setAdminApiKey('')
      setAdminMsg('全局默认配置已保存，已有实例重启后生效。')
      void loadMe(true)
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : '保存全局配置失败')
    } finally {
      setSavingAdmin(false)
    }
  }

  async function handlePrepull() {
    setPrepulling(true)
    setPrepullLabel('正在拉取并缓存助手镜像到宿主机…')
    setAdminMsg('')
    setError('')
    try {
      const res = await api.openclawPrepull()
      setPrepullProgress(100)
      setAdminMsg(res.already_cached ? '宿主机已有该镜像缓存，无需重复拉取。' : '镜像已拉取并缓存在宿主机，后续认领直接复用。')
      setAdminCfg((prev) => (prev ? { ...prev, image_cached: true } : prev))
    } catch (err) {
      setError(err instanceof Error ? err.message : '预缓存镜像失败')
    } finally {
      setPrepulling(false)
      setPrepullLabel('')
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="我的助手"
        action={
          <div className="inline-flex flex-wrap items-center rounded-lg border border-line bg-canvas p-0.5 text-[12px]">
            <button
              type="button"
              onClick={() => switchTab('external')}
              aria-pressed={tab === 'external'}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 transition ${
                tab === 'external'
                  ? 'bg-panel font-medium text-fg shadow-sm'
                  : 'text-muted hover:text-fg'
              }`}
            >
              <Sparkles size={13} />
              外部 AI 助手接入
            </button>
            <button
              type="button"
              onClick={() => switchTab('builtin')}
              aria-pressed={tab === 'builtin'}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 transition ${
                tab === 'builtin'
                  ? 'bg-panel font-medium text-fg shadow-sm'
                  : 'text-muted hover:text-fg'
              }`}
            >
              <Bot size={13} />
              微信专属助手
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={() => switchTab('test')}
                aria-pressed={tab === 'test'}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 transition ${
                  tab === 'test' ? 'bg-panel font-medium text-fg shadow-sm' : 'text-muted hover:text-fg'
                }`}
              >
                <MessageSquareText size={13} />
                对话测试
              </button>
            )}
          </div>
        }
      />

      {tab === 'external' ? (
        <ExternalAssistantPanel user={user} />
      ) : tab === 'test' && isAdmin ? (
        <Suspense fallback={<p role="status" className="p-4 text-sm text-muted">加载对话测试…</p>}>
          <OpenClawModelTest onOpenSettings={() => switchTab('builtin', true)} />
        </Suspense>
      ) : loading ? (
        <div className="rounded-xl border border-line bg-panel px-4 py-12 text-center text-[12px] text-faint">
          加载中…
        </div>
      ) : (
        <>
          <ErrorLine message={error} />
          {msg && (
            <div className="rounded-lg border border-ok/30 bg-ok/10 px-3.5 py-2 text-[12px] text-ok">
              {msg}
            </div>
          )}

          {!instance ? (
        <form onSubmit={handleClaim} className="max-w-2xl rounded-xl border border-line bg-panel p-5 shadow-card">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <Bot size={20} />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold text-fg">认领专属助手</h2>
            </div>
          </div>

          <div className="mt-5 space-y-3 rounded-lg border border-line bg-canvas p-3.5">
            <div className="text-[12px] font-medium text-fg">模型配置来源</div>
            <div className="flex flex-wrap gap-4 text-[12px]">
              <label className="flex cursor-pointer items-center gap-2 text-fg">
                <input
                  type="radio"
                  checked={useAdminLlm}
                  onChange={() => setUseAdminLlm(true)}
                />
                <span>
                  使用管理员统一配置
                  {modelPoolSize > 1 ? (
                    <span className="ml-1.5 text-[11px] text-ok">· {modelPoolSize} 个模型</span>
                  ) : defaults?.has_admin_key ? (
                    <span className="ml-1.5 text-[11px] text-ok">
                      · {defaults.default_model || defaults.default_provider}
                    </span>
                  ) : (
                    <span className="ml-1.5 text-[11px] text-faint">· 未配置 Key</span>
                  )}
                </span>
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-fg">
                <input
                  type="radio"
                  checked={!useAdminLlm}
                  onChange={handleSelectCustomLlm}
                />
                <span>自行配置模型 API Key</span>
              </label>
            </div>

            {!useAdminLlm && (
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <LlmProviderFields
                  provider={llmProvider}
                  baseUrl={llmBaseUrl}
                  model={llmModel}
                  apiKey={llmApiKey}
                  onChange={(patch) => {
                    if (patch.provider !== undefined) setLlmProvider(patch.provider)
                    if (patch.baseUrl !== undefined) setLlmBaseUrl(patch.baseUrl)
                    if (patch.model !== undefined) setLlmModel(patch.model)
                    if (patch.apiKey !== undefined) setLlmApiKey(patch.apiKey)
                  }}
                />
              </div>
            )}
          </div>

          <div className="mt-4 space-y-3">
            <Button type="submit" variant="primary" disabled={busy}>
              <Bot size={14} />
              {busy ? '正在认领并启动…' : '一键认领我的助手'}
            </Button>
            {busy && (
              <ProgressBar
                value={actionProgress}
                label={actionLabel || '正在创建并启动实例…'}
              />
            )}
          </div>
        </form>
      ) : (
        <div className="grid gap-5 xl:grid-cols-2">
          <div className="space-y-5">
            <div className="rounded-xl border border-line bg-panel p-4 shadow-card">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <input
                    ref={avatarFileRef}
                    type="file"
                    accept="image/*"
                    onChange={(e) => void handleAvatarChange(e)}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={savingAvatar}
                    onClick={() => avatarFileRef.current?.click()}
                    title="点击更换助手头像"
                    className="group relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-line bg-accent-soft text-accent transition hover:border-accent"
                  >
                    {instance.avatar ? (
                      <img
                        src={instance.avatar}
                        alt="助手头像"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <Bot size={22} />
                    )}
                    <span className="absolute inset-0 flex items-center justify-center bg-slate-950/50 text-white opacity-0 transition group-hover:opacity-100">
                      <Camera size={15} />
                    </span>
                  </button>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="mono text-[14px] font-semibold text-fg">{instance.name}</span>
                      {statusBadge(instance.status)}
                      {instance.wechat_bound ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-ok/25 bg-ok/10 px-2 py-0.5 text-[10.5px] font-medium text-ok">
                          <CheckCircle2 size={11} />
                          微信已绑定
                        </span>
                      ) : (
                        <span className="rounded-full border border-warn/30 bg-warn/10 px-2 py-0.5 text-[10.5px] font-medium text-warn">
                          微信未绑定
                        </span>
                      )}
                    </div>
                    <div className="mono mt-1 text-[10.5px] text-faint">
                      端口 :{instance.gateway_port} · 内存上限 {instance.memory_limit_mb} MB
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        disabled={savingAvatar}
                        onClick={() => avatarFileRef.current?.click()}
                        className="inline-flex items-center gap-1 text-accent hover:underline disabled:opacity-50"
                      >
                        <Camera size={11} />
                        {savingAvatar ? '正在保存头像…' : '更换头像'}
                      </button>
                      {instance.avatar && (
                        <button
                          type="button"
                          disabled={savingAvatar}
                          onClick={() => void handleResetAvatar()}
                          className="inline-flex items-center gap-1 text-muted hover:text-fg disabled:opacity-50"
                        >
                          <RotateCcw size={11} />
                          恢复默认
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {instance.status === 'starting' && (
                <div className="mt-3 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
                  网关启动中，就绪后可扫码或发消息。
                </div>
              )}

              {instance.error && (
                <div className="mt-3 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                  {instance.error}
                </div>
              )}

              <div className="mt-4 flex flex-wrap gap-2">
                {instance.status !== 'running' && instance.status !== 'starting' ? (
                  <Button variant="primary" disabled={busy} onClick={() => void handleAction('start')}>
                    <Play size={13} />
                    启动
                  </Button>
                ) : (
                  <Button disabled={busy} onClick={() => void handleAction('stop')}>
                    <Square size={12} />
                    停止
                  </Button>
                )}
                <Button disabled={busy} onClick={() => void handleAction('restart')}>
                  <RefreshCw size={13} />
                  重启
                </Button>
                <Button onClick={() => void handleOpenLogs()}>
                  <ScrollText size={13} />
                  查看日志
                </Button>
                <Button variant="danger" disabled={busy} onClick={() => setReleaseOpen(true)}>
                  <Trash2 size={13} />
                  释放
                </Button>
              </div>
              {busy && (
                <ProgressBar
                  className="mt-3"
                  value={actionProgress}
                  label={actionLabel || '正在处理中…'}
                />
              )}
            </div>

            <form onSubmit={handleSaveConfig} className="rounded-xl border border-line bg-panel p-4 shadow-card">
              <div className="mb-3 text-[13px] font-semibold text-fg">模型配置</div>
              <div className="flex flex-wrap gap-4 text-[12px]">
                <label className="flex cursor-pointer items-center gap-2 text-fg">
                  <input
                    type="radio"
                    checked={useAdminLlm}
                    onChange={() => setUseAdminLlm(true)}
                  />
                  <span>
                    使用管理员统一配置
                    {modelPoolSize > 1 ? (
                      <span className="ml-1 text-[11px] text-ok">· {modelPoolSize} 个模型</span>
                    ) : defaults?.has_admin_key && (
                      <span className="ml-1 text-[11px] text-ok">
                        · {defaults.default_model || defaults.default_provider}
                      </span>
                    )}
                  </span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-fg">
                  <input
                    type="radio"
                    checked={!useAdminLlm}
                    onChange={handleSelectCustomLlm}
                  />
                  <span>自定义 API Key</span>
                </label>
              </div>

              {!useAdminLlm && (
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <LlmProviderFields
                    provider={llmProvider}
                    baseUrl={llmBaseUrl}
                    model={llmModel}
                    apiKey={llmApiKey}
                    hasExistingKey={instance.has_custom_key}
                    onChange={(patch) => {
                      if (patch.provider !== undefined) setLlmProvider(patch.provider)
                      if (patch.baseUrl !== undefined) setLlmBaseUrl(patch.baseUrl)
                      if (patch.model !== undefined) setLlmModel(patch.model)
                      if (patch.apiKey !== undefined) setLlmApiKey(patch.apiKey)
                    }}
                  />
                </div>
              )}

              <div className="mt-4">
                <Button type="submit" disabled={busy}>
                  保存并应用
                </Button>
              </div>
            </form>
          </div>

          <div className="rounded-xl border border-line bg-panel p-4 shadow-card">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <QrCode size={16} className="text-accent" />
                <span className="text-[13px] font-semibold text-fg">微信扫码绑定</span>
              </div>
              <Button
                variant="primary"
                disabled={instance.status !== 'running' || wx.state === 'installing'}
                onClick={() => void handleStartWechat()}
              >
                <QrCode size={13} />
                {instance.wechat_bound ? '重新扫码换绑' : '生成微信二维码'}
              </Button>
            </div>

            <div className="mt-3 rounded-lg border border-line bg-canvas p-3 text-[12px] text-muted">
              {wx.state === 'idle' && (
                <div>
                  {instance.wechat_bound
                    ? '已绑定微信'
                    : '点击右上角生成二维码后扫码绑定'}
                </div>
              )}
              {wx.state !== 'idle' && (
                <div className="space-y-3">
                  {(wx.state === 'installing' || (wx.state === 'waiting_scan' && !wx.qr_text && !wx.qr_url)) && (
                    <ProgressBar
                      value={wx.progress ?? (wx.state === 'waiting_scan' ? 65 : 30)}
                      label={wx.message || '正在生成微信二维码…'}
                    />
                  )}
                  {(wx.state === 'bound' || wx.state === 'error') && (
                    <div className={wx.state === 'bound' ? 'font-medium text-ok' : 'text-danger'}>
                      {wx.message}
                    </div>
                  )}
                  {wx.state === 'waiting_scan' && (wx.qr_text || wx.qr_url) && (
                    <div className="flex flex-col items-center gap-2.5 py-2">
                      <div className="text-[12px] font-medium text-fg">
                        {wx.message || '请使用微信扫一扫确认绑定'}
                      </div>
                      {wx.qr_text && (
                        <pre className="mono inline-block overflow-auto rounded-xl border border-line bg-slate-950 p-4 text-[9px] leading-none text-slate-100">
                          {wx.qr_text}
                        </pre>
                      )}
                      {wx.qr_url && (
                        <a
                          href={wx.qr_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[11.5px] text-accent hover:underline"
                        >
                          打开扫码链接
                          <ExternalLink size={12} />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {isAdmin && !adminCfg && <ErrorLine message={adminError} />}
      {isAdmin && adminCfg && (
        <div className="space-y-4 pt-2">
          <form id="defaults" tabIndex={-1} onSubmit={handleSaveAdmin} className="scroll-mt-4 rounded-xl border border-line bg-panel p-4 shadow-card">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">管理员全局默认配置</span>
                {adminCfg.image_cached ? (
                  <span className="rounded-full border border-ok/30 bg-ok/10 px-2 py-0.5 text-[10.5px] text-ok">
                    镜像已缓存
                  </span>
                ) : (
                  <span className="rounded-full border border-warn/30 bg-warn/10 px-2 py-0.5 text-[10.5px] text-warn">
                    镜像未缓存
                  </span>
                )}
              </div>
              {adminMsg && <span role="status" className="text-[11px] text-ok">{adminMsg}</span>}
            </div>
            <fieldset disabled={savingAdmin} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="默认镜像">
                <input
                  value={adminCfg.image}
                  onChange={(e) => setAdminCfg({ ...adminCfg, image: e.target.value })}
                  className={monoInputClass}
                />
              </Field>
              <Field label="单实例内存上限 MB">
                <input
                  type="text"
                  inputMode="numeric"
                  value={adminMemInput}
                  onChange={(e) => setAdminMemInput(e.target.value.replace(/[^\d]/g, ''))}
                  placeholder="2048"
                  className={monoInputClass}
                />
              </Field>
              <LlmProviderFields
                provider={adminCfg.default_provider}
                baseUrl={adminCfg.default_base_url}
                model={adminCfg.default_model}
                apiKey={adminApiKey}
                hasExistingKey={adminCfg.has_default_api_key}
                providerLabel="默认供应商"
                modelLabel="默认模型"
                baseUrlLabel="默认接口 Base URL"
                apiKeyLabel="默认 API Key"
                onChange={(patch) => {
                  setAdminCfg((prev) =>
                    prev
                      ? {
                          ...prev,
                          ...(patch.provider !== undefined ? { default_provider: patch.provider } : {}),
                          ...(patch.baseUrl !== undefined ? { default_base_url: patch.baseUrl } : {}),
                          ...(patch.model !== undefined ? { default_model: patch.model } : {}),
                        }
                      : prev,
                  )
                  if (patch.apiKey !== undefined) setAdminApiKey(patch.apiKey)
                }}
              />
            </fieldset>
            <ModelPoolFields
              models={adminPool}
              onModelsChange={setAdminPool}
              disabled={savingAdmin}
              onAdd={() => {
                const draftId = `draft-${++nextPoolDraft.current}`
                setAdminPool((models) => [...models, {
                  id: '', draftId, model: '', provider: adminCfg.default_provider, base_url: adminCfg.default_base_url,
                  use_default_connection: Boolean(adminCfg.default_base_url), has_api_key: false, apiKey: '',
                }])
              }}
            />
            <div className="mt-4 space-y-3">
              <ErrorLine message={adminError} />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" variant="primary" disabled={savingAdmin}>
                  {savingAdmin ? '保存中…' : '保存全局默认配置'}
                </Button>
                <Button disabled={savingAdmin || prepulling} onClick={() => void handlePrepull()}>
                  <RefreshCw size={13} className={prepulling ? 'animate-spin' : ''} />
                  {prepulling ? '正在拉取缓存…' : '预缓存镜像'}
                </Button>
              </div>
              {prepulling && (
                <ProgressBar
                  value={prepullProgress}
                  label={prepullLabel || '正在预缓存镜像…'}
                />
              )}
            </div>
          </form>

          <div className="overflow-x-auto rounded-xl border border-line bg-panel shadow-card">
            <div className="border-b border-line px-4 py-3 text-[13px] font-semibold text-fg">
              成员认领总览 · {adminList.length}
            </div>
            <table className="w-full min-w-[760px] border-collapse text-left text-[12px]">
              <thead className="bg-raised text-[10.5px] text-faint">
                <tr>
                  <th className="border-b border-line px-4 py-2 font-normal">成员</th>
                  <th className="border-b border-line px-4 py-2 font-normal">助手实例</th>
                  <th className="border-b border-line px-4 py-2 font-normal">状态</th>
                  <th className="border-b border-line px-4 py-2 font-normal">微信绑定</th>
                  <th className="border-b border-line px-4 py-2 font-normal">模型来源</th>
                  <th className="border-b border-line px-4 py-2 font-normal">端口</th>
                  <th className="border-b border-line px-4 py-2 font-normal">创建时间</th>
                </tr>
              </thead>
              <tbody>
                {adminList.map((row) => (
                  <tr key={row.id} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <UserAvatar src={row.owner_avatar} name={row.owner_display_name || row.owner} size={22} />
                        <span>{row.owner_display_name || row.owner}</span>
                      </div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        {row.avatar ? (
                          <img
                            src={row.avatar}
                            alt={row.name}
                            className="h-5 w-5 shrink-0 rounded-md object-cover"
                          />
                        ) : (
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
                            <Bot size={12} />
                          </span>
                        )}
                        <span className="mono text-[11px]">{row.name}</span>
                      </div>
                    </td>
                    <td className="px-4 py-2.5">{statusBadge(row.status)}</td>
                    <td className="px-4 py-2.5">
                      {row.wechat_bound ? (
                        <span className="text-ok">已绑定</span>
                      ) : (
                        <span className="text-faint">未绑定</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-muted">
                      {row.use_admin_llm ? '管理员默认' : `自定义 · ${row.llm_model || row.llm_provider}`}
                    </td>
                    <td className="mono px-4 py-2.5 text-[11px]">:{row.gateway_port}</td>
                    <td className="mono px-4 py-2.5 text-[11px] text-muted">{row.created_at}</td>
                  </tr>
                ))}
                {!adminList.length && (
                  <tr>
                    <td colSpan={7} className="px-4 py-8 text-center text-[12px] text-faint">
                      暂无成员认领助手
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {logsOpen && (
        <Modal title={`运行日志 · ${instance?.name || ''}`} onClose={() => setLogsOpen(false)} width="max-w-3xl">
          <pre className="mono max-h-[60dvh] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-slate-950 p-3 text-[11px] leading-relaxed text-slate-100">
            {logsText}
          </pre>
        </Modal>
      )}

      {releaseOpen && (
        <Modal title="确认释放助手实例" onClose={() => setReleaseOpen(false)} width="max-w-md">
          <div className="space-y-4">
            <p className="text-[13px] leading-relaxed text-muted">
              确定释放你的助手容器 <span className="mono text-fg">{instance?.name}</span> 吗？
              释放后容器会被移除，数据目录保留在服务器。
            </p>
            <div className="flex justify-end gap-2">
              <Button onClick={() => setReleaseOpen(false)}>取消</Button>
              <Button variant="danger" disabled={busy} onClick={() => void handleRelease()}>
                确认释放
              </Button>
            </div>
          </div>
        </Modal>
      )}
        </>
      )}
    </div>
  )
}
