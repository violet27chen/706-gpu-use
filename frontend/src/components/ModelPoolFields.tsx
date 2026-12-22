import { Layers, Plus, Trash2 } from 'lucide-react'
import type { OpenClawPoolModel, OpenClawPoolModelUpdate } from '../types'
import { LlmProviderFields } from './LlmProviderFields'
import { Button, Field, monoInputClass } from './ui'

export interface PoolModelDraft extends OpenClawPoolModel {
  draftId: string
  apiKey: string
}

export function poolModelDrafts(models: OpenClawPoolModel[]): PoolModelDraft[] {
  return models.map((model) => ({ ...model, draftId: model.id, apiKey: '' }))
}

export function poolModelUpdates(drafts: PoolModelDraft[]): OpenClawPoolModelUpdate[] {
  return drafts.map((entry) => ({
    id: entry.id || undefined,
    model: entry.model.trim(),
    provider: entry.provider,
    base_url: entry.base_url,
    use_default_connection: entry.use_default_connection,
    api_key: entry.apiKey.trim() || undefined,
  }))
}

export function ModelPoolFields({ models, onModelsChange, onAdd, disabled }: {
  models: PoolModelDraft[]
  onModelsChange: (models: PoolModelDraft[]) => void
  onAdd: () => void
  disabled: boolean
}) {
  function patchModel(draftId: string, patch: Partial<PoolModelDraft>) {
    onModelsChange(models.map((model) => model.draftId === draftId ? { ...model, ...patch } : model))
  }

  return (
    <fieldset disabled={disabled} className="mt-4 space-y-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-fg"><Layers size={15} aria-hidden="true" />模型池</h3>
        <Button onClick={onAdd} disabled={disabled || models.length >= 7}><Plus size={14} aria-hidden="true" />添加模型</Button>
      </div>
      {models.length === 0 && <p className="text-xs text-muted">添加模型后可分摊请求，并在模型限额时自动切换。</p>}
      {models.map((entry, index) => (
        <div key={entry.draftId} className="space-y-3 rounded-xl border border-line bg-canvas p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium text-fg">模型 {index + 2}</p>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={entry.use_default_connection}
                  onChange={(event) => patchModel(entry.draftId, { use_default_connection: event.target.checked })}
                  className="accent-accent"
                />
                沿用默认接口和密钥
              </label>
              <button
                type="button"
                aria-label={`移除模型 ${index + 2}`}
                onClick={() => onModelsChange(models.filter((model) => model.draftId !== entry.draftId))}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-panel text-muted hover:text-danger"
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          {entry.use_default_connection ? (
            <div className="max-w-xl">
              <Field label="模型 ID">
                <input
                  required
                  maxLength={128}
                  value={entry.model}
                  onChange={(event) => patchModel(entry.draftId, { model: event.target.value })}
                  className={monoInputClass}
                  placeholder="输入供应商的模型 ID"
                />
              </Field>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <LlmProviderFields
                provider={entry.provider}
                baseUrl={entry.base_url}
                model={entry.model}
                apiKey={entry.apiKey}
                hasExistingKey={entry.has_api_key}
                modelLabel="模型 ID"
                onChange={({ provider, baseUrl, model, apiKey }) => patchModel(entry.draftId, {
                  provider: provider ?? entry.provider,
                  base_url: baseUrl ?? entry.base_url,
                  model: model ?? entry.model,
                  apiKey: apiKey ?? entry.apiKey,
                })}
              />
            </div>
          )}
        </div>
      ))}
    </fieldset>
  )
}
