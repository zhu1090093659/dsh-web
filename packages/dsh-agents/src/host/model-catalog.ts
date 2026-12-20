import type { AgentsModelOption } from '../protocol.ts'
import type { DiscoveryResult } from './discovery-cache.ts'
import type { MemberRunGateway } from './run-gateway.ts'

export interface AgentsModelRoute {
  provider: string
  model: string
}

export interface AgentsModelCatalog {
  models: readonly AgentsModelOption[]
  efforts: readonly string[]
  defaultRoute?: AgentsModelRoute
}

export function preferredModelRoute(catalog: AgentsModelCatalog | undefined): AgentsModelRoute | undefined {
  if (catalog === undefined) return undefined
  if (catalog.defaultRoute !== undefined) return catalog.defaultRoute
  const first = catalog.models[0]
  return first === undefined ? undefined : { provider: first.provider, model: first.model }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** These providers accept off but hide it unless the model defaults to off. */
const OFF_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(['deepseek-account', 'deepseek-official'])

function effortIds(reasoning: Record<string, unknown>, provider: string): string[] {
  const hidesOff = OFF_HIDDEN_PROVIDERS.has(provider)
  const defaultEffort = text(reasoning.defaultEffort)
  const ids: string[] = []
  for (const entry of Array.isArray(reasoning.efforts) ? reasoning.efforts : []) {
    const id = text(record(entry)?.id)
    if (id === undefined || ids.includes(id)) continue
    if (hidesOff && id === 'off' && id !== defaultEffort) continue
    ids.push(id)
  }
  return ids
}

/** Preserve the distinction between no reasoning metadata and an empty level list. */
export function readModelCatalog(value: unknown): AgentsModelCatalog | undefined {
  const groups = record(value)?.groups
  const models: AgentsModelOption[] = []
  const efforts: string[] = []
  const offered = new Set<string>()
  for (const entry of Array.isArray(groups) ? groups : []) {
    const group = record(entry)
    if (group === undefined) continue
    // Accept both provider spellings so qualified and id-based replies normalize alike.
    const provider = text(group.id) ?? text(group.provider)
    if (provider === undefined) continue
    for (const item of Array.isArray(group.models) ? group.models : []) {
      const model = record(item)
      const id = text(model?.id)
      if (model === undefined || id === undefined) continue
      const route = provider + '/' + id
      if (offered.has(route)) continue
      offered.add(route)
      const reasoning = record(model.reasoning)
      const declared = reasoning === undefined ? undefined : effortIds(reasoning, provider)
      for (const level of declared ?? []) {
        if (!efforts.includes(level)) efforts.push(level)
      }
      const label = text(model.name)
      models.push({
        provider,
        model: id,
        ...(label === undefined ? {} : { label }),
        ...(declared === undefined ? {} : { efforts: declared }),
      })
    }
  }
  const fallback = record(record(value)?.default)
  const defaultProvider = text(fallback?.provider)
  const defaultModel = text(fallback?.model)
  if (models.length === 0) return undefined
  return {
    models,
    efforts,
    ...(defaultProvider === undefined || defaultModel === undefined ? {} : { defaultRoute: { provider: defaultProvider, model: defaultModel } }),
  }
}

export async function loadOfferedModelCatalog(gateway: Pick<MemberRunGateway, 'modelCatalog'>): Promise<DiscoveryResult<AgentsModelCatalog | undefined>> {
  const read = gateway.modelCatalog
  if (read === undefined) return { ok: true, value: undefined }
  try {
    return { ok: true, value: readModelCatalog(await read.call(gateway)) }
  } catch {
    return { ok: false }
  }
}

/** A missing, failing, or unusable catalog is reported as absent. */
export async function listOfferedModelCatalog(gateway: Pick<MemberRunGateway, 'modelCatalog'>): Promise<AgentsModelCatalog | undefined> {
  const result = await loadOfferedModelCatalog(gateway)
  return result.ok ? result.value : undefined
}
