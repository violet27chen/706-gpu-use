import { useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { Field, inputClass, monoInputClass } from './ui'

export interface LlmModelOption {
  id: string
  note: string
}

export interface LlmProviderPreset {
  id: string
  label: string
  baseUrl: string
  defaultModel: string
  models: LlmModelOption[]
  apiKeyPlaceholder: string
}

export const LLM_PROVIDER_PRESETS: LlmProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.2-sol',
    apiKeyPlaceholder: 'sk-proj-...',
    models: [
      { id: 'gpt-6.2-sol', note: '推荐 · 均衡主力与编程' },
      { id: 'gpt-6.3-astra', note: '旗舰 · 复杂推理与高难任务' },
      { id: 'gpt-6.1-terra', note: '视觉推理与自然写作' },
      { id: 'gpt-6-luna', note: '高速低成本' },
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-5-5',
    apiKeyPlaceholder: 'sk-ant-...',
    models: [
      { id: 'claude-sonnet-5-5', note: '推荐 · 速度与智能均衡' },
      { id: 'claude-opus-5-5', note: '旗舰 · 长程编程与 Agent' },
      { id: 'claude-fable-5-2', note: '深度复杂推理' },
      { id: 'claude-haiku-5-5', note: '极速低延迟' },
    ],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    defaultModel: 'gemini-4-hydrogen',
    apiKeyPlaceholder: 'AIza...',
    models: [
      { id: 'gemini-4-hydrogen', note: '推荐 · 日常编程与 Agent' },
      { id: 'gemini-4-carbon', note: '旗舰 · 最强深度推理' },
      { id: 'gemini-4-neon', note: '前沿推理与工程任务' },
      { id: 'gemini-3.5-flash-lite', note: '超低成本高吞吐' },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-flash',
    apiKeyPlaceholder: 'sk-...',
    models: [
      { id: 'deepseek-flash', note: '推荐 · DeepSeek V4.1 Flash 最新版' },
      { id: 'deepseek-v4-pro', note: 'DeepSeek V4 Pro 旗舰推理' },
    ],
  },
  {
    id: 'qwen',
    label: '阿里云百炼 / 通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.8-max',
    apiKeyPlaceholder: 'sk-...',
    models: [
      { id: 'qwen3.8-max', note: '推荐 · 旗舰多模态与 Agent' },
      { id: 'qwen4-max', note: '新一代旗舰' },
      { id: 'qwen3.7-plus', note: '高性价比均衡' },
      { id: 'qwen3.7-flash', note: '高速低成本' },
      { id: 'qwen3-coder-plus', note: '代码专用' },
    ],
  },
  {
    id: 'zhipu',
    label: '智谱 AI',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-5.3',
    apiKeyPlaceholder: '输入 BigModel API Key',
    models: [
      { id: 'glm-5.3', note: '推荐 · 旗舰编程与 Agent' },
      { id: 'glm-5.3-flashx', note: '快速推理版' },
      { id: 'glm-5.3-flash', note: '极速低成本' },
    ],
  },
  {
    id: 'moonshot',
    label: '月之暗面 / Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3.1-pro',
    apiKeyPlaceholder: 'sk-...',
    models: [
      { id: 'kimi-k3.1-pro', note: '推荐 · 最新旗舰' },
      { id: 'kimi-k3', note: '通用主力' },
    ],
  },
  {
    id: 'volcengine',
    label: '火山方舟 / 豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-2.2-turbo-261215',
    apiKeyPlaceholder: '输入 Ark API Key',
    models: [
      { id: 'doubao-seed-2.2-turbo-261215', note: '推荐 · 豆包 Seed 2.2 最新版' },
      { id: 'doubao-seed-2-0-pro-260215', note: '旗舰深度思考' },
      { id: 'doubao-seed-2.0-lite-260215', note: '轻量高速' },
      { id: 'doubao-seed-2.0-code', note: '编程 Agent 专用' },
    ],
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    baseUrl: 'https://api.minimax.io/v1',
    defaultModel: 'MiniMax-M4',
    apiKeyPlaceholder: '输入 MiniMax API Key',
    models: [
      { id: 'MiniMax-M4', note: '推荐 · 1M 上下文旗舰' },
      { id: 'MiniMax-M4-Highspeed', note: '高速版' },
      { id: 'MiniMax-M3.1-Flash', note: '轻量多模态编程' },
    ],
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4.1-Flash',
    apiKeyPlaceholder: 'sk-...',
    models: [
      { id: 'deepseek-ai/DeepSeek-V4.1-Flash', note: 'DeepSeek V4.1 Flash' },
      { id: 'Qwen/Qwen3.8-27B', note: 'Qwen 3.8 27B' },
      { id: 'zai-org/GLM-5.3', note: '智谱 GLM-5.3' },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-6.2-sol',
    apiKeyPlaceholder: 'sk-or-...',
    models: [
      { id: 'openai/gpt-6.2-sol', note: 'OpenAI GPT-6.2 Sol' },
      { id: 'anthropic/claude-sonnet-5-5', note: 'Claude Sonnet 5.5' },
      { id: 'google/gemini-4-hydrogen', note: 'Gemini 4 Hydrogen' },
      { id: 'deepseek/deepseek-v4.1-flash', note: 'DeepSeek V4.1 Flash' },
    ],
  },
]

const CUSTOM_PROVIDER_ID = '__custom__'

export function findProviderPreset(provider: string): LlmProviderPreset | undefined {
  const key = (provider || '').trim().toLowerCase()
  return LLM_PROVIDER_PRESETS.find((p) => p.id === key)
}

interface LlmProviderFieldsProps {
  provider: string
  baseUrl: string
  model: string
  apiKey: string
  hasExistingKey?: boolean
  providerLabel?: string
  modelLabel?: string
  baseUrlLabel?: string
  apiKeyLabel?: string
  onChange: (patch: {
    provider?: string
    baseUrl?: string
    model?: string
    apiKey?: string
  }) => void
}

export function LlmProviderFields({
  provider,
  baseUrl,
  model,
  apiKey,
  hasExistingKey = false,
  providerLabel = '模型供应商',
  modelLabel = '模型名',
  baseUrlLabel = '接口 Base URL',
  apiKeyLabel,
  onChange,
}: LlmProviderFieldsProps) {
  const matchedPreset = findProviderPreset(provider)
  const [customMode, setCustomMode] = useState<boolean>(() => Boolean(provider && !matchedPreset))
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const comboboxRef = useRef<HTMLDivElement | null>(null)
  const keyStatusId = useId()

  const activePreset = customMode ? undefined : matchedPreset
  const selectValue = customMode || !matchedPreset ? CUSTOM_PROVIDER_ID : matchedPreset.id

  useEffect(() => {
    if (matchedPreset) {
      setCustomMode(false)
    } else if (provider.trim()) {
      setCustomMode(true)
    }
  }, [provider, matchedPreset])

  useEffect(() => {
    if (!modelMenuOpen) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (comboboxRef.current && !comboboxRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [modelMenuOpen])

  function handlePresetSelect(nextId: string) {
    if (nextId === CUSTOM_PROVIDER_ID) {
      setCustomMode(true)
      onChange({
        provider: matchedPreset ? 'custom' : provider || 'custom',
      })
      return
    }
    const preset = findProviderPreset(nextId)
    if (!preset) return
    setCustomMode(false)
    onChange({
      provider: preset.id,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
    })
  }

  const presetModels = activePreset?.models ?? []
  const query = model.trim().toLowerCase()
  const filteredModels =
    query && !presetModels.some((m) => m.id.toLowerCase() === query)
      ? presetModels.filter(
          (m) => m.id.toLowerCase().includes(query) || m.note.toLowerCase().includes(query),
        )
      : presetModels

  const resolvedApiKeyLabel = apiKeyLabel || 'API Key'

  return (
    <>
      <Field label={providerLabel}>
        <div className="space-y-2">
          <select
            value={selectValue}
            onChange={(e) => handlePresetSelect(e.target.value)}
            className={inputClass}
          >
            {LLM_PROVIDER_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
            <option value={CUSTOM_PROVIDER_ID}>自定义供应商</option>
          </select>
          {selectValue === CUSTOM_PROVIDER_ID && (
            <input
              value={provider}
              onChange={(e) => onChange({ provider: e.target.value })}
              placeholder="输入供应商标识，如 my-relay / anthropic-proxy"
              className={monoInputClass}
            />
          )}
        </div>
      </Field>

      <Field label={modelLabel}>
        <div ref={comboboxRef} className="relative">
          <input
            value={model}
            onFocus={() => {
              if (presetModels.length > 0) setModelMenuOpen(true)
            }}
            onChange={(e) => {
              onChange({ model: e.target.value })
              if (presetModels.length > 0) setModelMenuOpen(true)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setModelMenuOpen(false)
            }}
            placeholder={activePreset?.defaultModel || '输入或选择模型 ID'}
            className={`${monoInputClass} pr-8`}
          />
          {presetModels.length > 0 && (
            <button
              type="button"
              tabIndex={-1}
              onClick={() => setModelMenuOpen((v) => !v)}
              aria-label="展开推荐模型列表"
              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted hover:bg-raised hover:text-fg"
            >
              <ChevronDown
                size={14}
                className={`transition-transform ${modelMenuOpen ? 'rotate-180' : ''}`}
              />
            </button>
          )}

          {modelMenuOpen && presetModels.length > 0 && (
            <div className="absolute left-0 right-0 z-30 mt-1 max-h-60 overflow-auto rounded-lg border border-line bg-panel py-1 shadow-lg">
              {(filteredModels.length > 0 ? filteredModels : presetModels).map((opt) => {
                const selected = opt.id === model.trim()
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      onChange({ model: opt.id })
                      setModelMenuOpen(false)
                    }}
                    className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition ${
                      selected ? 'bg-accent-soft/60 text-accent' : 'text-fg hover:bg-raised'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="mono truncate text-[12px] font-medium">{opt.id}</div>
                      <div className="truncate text-[10.5px] text-muted">{opt.note}</div>
                    </div>
                    {selected && <Check size={13} className="shrink-0 text-accent" />}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </Field>

      <Field label={baseUrlLabel}>
        <input
          value={baseUrl}
          onChange={(e) => onChange({ baseUrl: e.target.value })}
          placeholder={activePreset?.baseUrl || 'https://your-api-endpoint/v1'}
          className={monoInputClass}
        />
      </Field>

      <Field label={resolvedApiKeyLabel}>
        <input
          type="password"
          autoComplete="new-password"
          value={apiKey}
          onChange={(e) => onChange({ apiKey: e.target.value })}
          placeholder={hasExistingKey ? '输入新密钥以替换' : activePreset?.apiKeyPlaceholder || '输入 API Key'}
          aria-describedby={keyStatusId}
          className={monoInputClass}
        />
        <span id={keyStatusId} className={`mt-1.5 block text-xs ${hasExistingKey ? 'text-ok' : 'text-muted'}`}>
          {hasExistingKey ? '密钥已保存' : '未设置密钥'}
        </span>
      </Field>
    </>
  )
}
