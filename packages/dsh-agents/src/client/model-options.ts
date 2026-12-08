import { t } from './locales.ts'
import type { AgentsModelOption, AgentsStateView } from '../protocol.ts'

export interface PickRow {
  value: string
  label: string
}

/** Treat an empty catalog as absent so the UI does not claim that no models exist. */
export function modelsOf(state: AgentsStateView): readonly AgentsModelOption[] | undefined {
  return Array.isArray(state.models) && state.models.length > 0 ? state.models : undefined
}

export function effortsOf(state: AgentsStateView): readonly string[] | undefined {
  return Array.isArray(state.efforts) && state.efforts.length > 0 ? state.efforts : undefined
}

function routeOf(model: AgentsModelOption): string {
  return model.provider + '/' + model.model
}

function pushRow(rows: PickRow[], value: string, label: string): void {
  if (value === '' || rows.some(row => row.value === value)) return
  rows.push({ value, label })
}

/** Keep a stored route the catalog dropped selectable and labelled so saving cannot silently clear it. */
export function modelRows(models: readonly AgentsModelOption[], pinned: string): PickRow[] {
  const rows: PickRow[] = []
  for (const model of models) {
    const route = routeOf(model)
    pushRow(rows, route, model.label ?? route)
  }
  pushRow(rows, pinned, pinned + t('form.modelUnlisted'))
  return rows
}

/** An empty list means the model declares no level; undefined means the catalog did not describe it. */
function declaredLevels(models: readonly AgentsModelOption[] | undefined, pinned: string): readonly string[] | undefined {
  return models?.find(model => routeOf(model) === pinned)?.efforts
}

/** Prefer the route levels; fall back only to the Host deployment-wide list. */
export function effortLevels(
  models: readonly AgentsModelOption[] | undefined,
  efforts: readonly string[] | undefined,
  pinned: string,
): readonly string[] {
  return declaredLevels(models, pinned) ?? efforts ?? []
}

export function modelDeclaresNoLevels(models: readonly AgentsModelOption[] | undefined, pinned: string): boolean {
  const declared = declaredLevels(models, pinned)
  return declared !== undefined && declared.length === 0
}

/** Keep a stored level the current list omits selectable and labelled. */
export function effortRows(levels: readonly string[], pinned: string): PickRow[] {
  const rows: PickRow[] = []
  for (const level of levels) pushRow(rows, level, level)
  pushRow(rows, pinned, pinned + t('form.effortUnlisted'))
  return rows
}
