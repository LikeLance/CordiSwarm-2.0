/** 三栏模型选择器的取值逻辑：供应商 → 模型 → 思考强度。 */
import type { ProviderModel, ProviderPreset, ThinkingEffort } from './llm-types'

export interface EffortOption {
  value: ThinkingEffort
  label: string
}

/**
 * 思考强度选项：模型声明了 reasoningEfforts 时只列出它支持的档位（按规范顺序），
 * 未声明时回落到规范档位全集。
 */
export function effortOptionsFor(
  efforts: Record<string, string | null> | undefined,
  labels: Record<string, string>,
  order: readonly string[],
): EffortOption[] {
  const declared = efforts ? Object.keys(efforts) : []
  const values = declared.length > 0 ? order.filter((value) => declared.includes(value)) : [...order]
  return values.map((value) => ({ value: value as ThinkingEffort, label: labels[value] ?? value }))
}

/**
 * 返回模型可验证的档位。缺少模型能力元数据时，仅展示关闭，避免把未知能力误报成完整支持。
 * 供应商明确声明 supportsReasoningEffort 时，才允许回退到规范全集。
 */
export function effortOptionsForModel(
  model: ProviderModel | undefined,
  provider: Pick<ProviderPreset, 'compat'> | undefined,
  labels: Record<string, string>,
  order: readonly string[],
): EffortOption[] {
  if (model?.reasoningEfforts && Object.keys(model.reasoningEfforts).length > 0) {
    return effortOptionsFor(model.reasoningEfforts, labels, order)
  }
  if (provider?.compat?.supportsReasoningEffort === true) return effortOptionsFor(undefined, labels, order)
  return [{ value: 'off' as ThinkingEffort, label: labels.off ?? 'off' }]
}

/** 中间栏模型列表：只列当前供应商的模型；ollama 使用本地服务返回的实时列表。 */
export function modelsForProvider(
  provider: Pick<ProviderPreset, 'id' | 'models' | 'defaultModel' | 'enabledModels'>,
  ollamaModels: readonly string[],
): string[] {
  if (provider.id === 'ollama' && ollamaModels.length > 0) {
    if (!provider.enabledModels?.length) return [...ollamaModels]
    const enabled = new Set(provider.enabledModels)
    return ollamaModels.filter((model) => enabled.has(model))
  }
  const models = provider.models.length > 0 ? [...provider.models] : [provider.defaultModel]
  if (!provider.enabledModels?.length) return models
  const enabled = new Set(provider.enabledModels)
  return models.filter((model) => enabled.has(model))
}
