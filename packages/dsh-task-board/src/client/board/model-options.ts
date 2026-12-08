import type { ExecutionModelOption } from '../../core/controller.ts'
import type { TaskBoardKey } from '../locales.ts'

type ModelReasoning = NonNullable<ExecutionModelOption['reasoning']>

const OFF_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(['deepseek-account', 'deepseek-official'])

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function effortIdsOf(reasoning: Record<string, unknown>, provider: string | undefined): string[] {
  const hidesOff = provider !== undefined && OFF_HIDDEN_PROVIDERS.has(provider)
  const defaultEffort = text(reasoning.defaultEffort)
  const efforts: string[] = []
  for (const entry of Array.isArray(reasoning.efforts) ? reasoning.efforts : []) {
    const id = text(record(entry)?.id)
    if (id === undefined || efforts.includes(id)) continue
    if (hidesOff && id === 'off' && id !== defaultEffort) continue
    efforts.push(id)
  }
  return efforts
}

function reasoningOf(model: Record<string, unknown>, provider: string | undefined): ModelReasoning {
  const reasoning = record(model.reasoning)
  if (reasoning === undefined) return { supported: false }
  const efforts = effortIdsOf(reasoning, provider)
  return { supported: true, ...(efforts.length === 0 ? {} : { efforts }) }
}

function rowOf(model: Record<string, unknown>, provider: string | undefined, withCapability: boolean): ExecutionModelOption | undefined {
  const id = text(model.id)
  if (id === undefined) return undefined
  const reasoning = withCapability ? reasoningOf(model, provider) : undefined
  return {
    id: provider === undefined ? id : `${provider}/${id}`,
    name: text(model.name) ?? id,
    ...(provider === undefined ? {} : { provider }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

export function modelOptionsFromCatalog(value: unknown): ExecutionModelOption[] {
  const options: ExecutionModelOption[] = []
  const groups = record(value)?.groups
  for (const entry of Array.isArray(groups) ? groups : []) {
    const group = record(entry)
    if (group === undefined) continue
    const provider = text(group.id) ?? text(group.provider)
    for (const item of Array.isArray(group.models) ? group.models : []) {
      const model = record(item)
      if (model === undefined) continue
      const row = rowOf(model, provider, true)
      if (row !== undefined) options.push(row)
    }
  }
  return options
}

export function modelOptionsFromDiscoveredModels(value: unknown): ExecutionModelOption[] {
  const options: ExecutionModelOption[] = []
  for (const item of Array.isArray(value) ? value : []) {
    const model = record(item)
    if (model === undefined) continue
    const row = rowOf(model, undefined, false)
    if (row !== undefined) options.push(row)
  }
  return options
}

export function modelDisplayLabel(model: ExecutionModelOption): string {
  const provider = model.provider === undefined || model.provider === '' ? undefined : model.provider
  const name = model.name !== undefined && model.name !== ''
    ? model.name
    : provider !== undefined && model.id.startsWith(provider + '/')
      ? model.id.slice(provider.length + 1)
      : model.id
  if (provider === undefined) return name
  return name + ' · ' + provider
}

export function modelChoiceRows(models: readonly ExecutionModelOption[]): Array<{ value: string; label: string }> {
  return models.map(model => ({
    value: model.id,
    label: modelDisplayLabel(model),
  }))
}

export function reasoningOfModel(
  models: readonly ExecutionModelOption[],
  modelId: string,
): ExecutionModelOption['reasoning'] | undefined {
  if (modelId === '') return undefined
  return models.find(item => item.id === modelId)?.reasoning
}

export function reasoningEffortsFor(models: readonly ExecutionModelOption[], modelId: string): string[] {
  const reasoning = reasoningOfModel(models, modelId)
  return reasoning?.supported === true ? [...reasoning.efforts ?? []] : []
}

export function reasoningPickerEnabled(models: readonly ExecutionModelOption[], modelId: string): boolean {
  return reasoningEffortsFor(models, modelId).length > 0
}

export function reconcileReasoningEffort(
  models: readonly ExecutionModelOption[],
  modelId: string,
  effort: string,
): string {
  if (effort === '') return ''
  const reasoning = reasoningOfModel(models, modelId)
  if (reasoning === undefined) return modelId === '' ? '' : effort
  return reasoning.efforts?.includes(effort) === true ? effort : ''
}

export function reasoningHintKey(models: readonly ExecutionModelOption[], modelId: string): TaskBoardKey {
  if (modelId === '') return 'exec.reasoning.hint.pickModel'
  if (reasoningOfModel(models, modelId) === undefined) return 'exec.reasoning.hint.unknownModel'
  return reasoningPickerEnabled(models, modelId) ? 'exec.reasoning.hint.inherit' : 'exec.reasoning.hint.noEfforts'
}
