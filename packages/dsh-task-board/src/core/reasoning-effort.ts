import type { CatalogModel, ModelCatalogView } from './model-catalog.ts'

export interface ReasoningRoute {
  provider?: string
  model: string
}

export interface DeclaredReasoningRoute {
  provider: string
  model: string
  reasoning?: CatalogModel['reasoning']
}

export interface ReasoningEffortDecision {
  effort?: string
  dropped?: string
}

export function normalizeReasoningEffort(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}

export function declaredRoute(
  catalog: ModelCatalogView | undefined,
  route: ReasoningRoute,
): DeclaredReasoningRoute | undefined {
  const groups = catalog?.groups ?? []
  const matched = route.provider === undefined || route.provider === ''
    ? groups.find(group => group.models.some(model => model.id === route.model))
    : groups.find(group => group.id === route.provider)
  const model = matched?.models.find(candidate => candidate.id === route.model)
  if (matched === undefined || model === undefined) return undefined
  return {
    provider: matched.id,
    model: model.id,
    ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
  }
}

export function resolveReasoningEffort(
  requested: string | undefined,
  catalog: ModelCatalogView | undefined,
  route: ReasoningRoute | undefined,
): ReasoningEffortDecision {
  const effort = normalizeReasoningEffort(requested)
  if (effort === undefined) return {}
  if (route === undefined) return { dropped: effort }
  const declared = declaredRoute(catalog, route)
  const supported = declared?.reasoning?.efforts.some(option => option.id === effort) === true
  return supported ? { effort } : { dropped: effort }
}
