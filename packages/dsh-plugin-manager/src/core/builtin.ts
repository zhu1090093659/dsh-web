// Built-in rows are a subtraction from the Loader inventory; the official manager remains the writability authority.
export type DisplayText = string | { readonly en: string; readonly [locale: string]: string }

export interface EntryMeta {
  readonly title?: DisplayText
  readonly description?: DisplayText
  readonly icon?: string
  readonly error?: string
}

export type FiberPhase = null | 'failed' | 'pending' | 'active' | 'loading' | 'unloading'

export interface LoaderEntry {
  readonly entryId: string
  readonly moduleName: string
  readonly meta?: EntryMeta
  readonly enabled: boolean
  readonly fiberPhase: FiberPhase
}

export interface AgentPresetRow {
  readonly entryId: string | null
  readonly moduleName: string
  readonly meta?: EntryMeta
  readonly enabled: boolean | 'conditional'
  readonly condition?: string
  readonly fiberPhase: FiberPhase
}

export interface AgentPreset {
  readonly id: string
  readonly name?: string
  readonly isDefault: boolean
  readonly broken?: string
  readonly rows: readonly AgentPresetRow[]
}

export interface PluginInventory {
  readonly managementAvailable?: boolean
  readonly entries: readonly LoaderEntry[]
  readonly agentPresets?: readonly AgentPreset[]
}

export interface BundleFacts {
  readonly name?: string
  readonly enabled?: boolean
  readonly official?: boolean
  readonly version?: string
  readonly meta?: EntryMeta
  readonly description?: string
  readonly source?: string
  // Available-but-uninstalled bundles contribute no mounted rows; absent keeps older manager answers in play.
  readonly installed?: boolean
  readonly rows?: readonly { readonly entryId?: string }[]
}

export type InstalledBundleSource = 'official' | 'local' | 'third-party'

/** A local path/link spec or @local scope wins; shipped and @deepseek-ai packages are official, the rest third-party. */
export function installedBundleSource(bundle: Pick<BundleFacts, 'name' | 'source' | 'official'>): InstalledBundleSource {
  const name = bundle.name ?? ''
  const source = bundle.source ?? ''
  if (/^@local\//i.test(name) || /^(?:file|link):/i.test(source) || /@(?:file|link):/i.test(source)) return 'local'
  if (bundle.official === true || /^@deepseek-ai\//i.test(name)) return 'official'
  return 'third-party'
}

export interface PluginFacts {
  readonly entryId: string
  readonly readOnlyReason?: 'management-required' | 'unaddressable'
}

export type WriteState = 'writable' | 'management-required' | 'unaddressable' | 'unknown'

export interface BuiltinRow {
  readonly entryId: string
  readonly moduleName: string
  readonly meta?: EntryMeta
  readonly enabled: boolean
  readonly write: WriteState
  readonly ownedBy?: string
}

export interface BuiltinSelection {
  readonly rows: readonly BuiltinRow[]
  readonly allRows: readonly BuiltinRow[]
  readonly owners: ReadonlyMap<string, string>
  // A failed bundle read lists every entry and marks the roster unconfirmed.
  readonly bundles: 'confirmed' | 'unconfirmed'
}

export function selectBuiltinEntries(
  inventory: PluginInventory,
  bundles: readonly BundleFacts[] | undefined,
  plugins: readonly PluginFacts[] | undefined,
): BuiltinSelection {
  const owners = new Map<string, string>()
  for (const bundle of bundles ?? []) {
    if (bundle.installed === false) continue
    for (const row of bundle.rows ?? []) {
      // First writer owns the row; an unnamed bundle still removes it from the default scope.
      if (row.entryId !== undefined && !owners.has(row.entryId)) owners.set(row.entryId, bundle.name ?? '')
    }
  }
  const writability = new Map<string, WriteState>()
  for (const plugin of plugins ?? []) {
    writability.set(plugin.entryId, plugin.readOnlyReason ?? 'writable')
  }
  const allRows = inventory.entries.map((entry): BuiltinRow => {
    const shared = {
      entryId: entry.entryId,
      moduleName: entry.moduleName,
      meta: entry.meta,
      enabled: entry.enabled,
      write: writability.get(entry.entryId) ?? 'unknown',
    }
    const ownedBy = owners.get(entry.entryId)
    return ownedBy === undefined ? shared : { ...shared, ownedBy }
  })
  return {
    rows: allRows.filter(row => row.ownedBy === undefined),
    allRows,
    owners,
    bundles: bundles === undefined ? 'unconfirmed' : 'confirmed',
  }
}

export type RemoteAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code?: string }

// Treat an object as an RPC envelope only when ok is boolean; bare values are successful answers.
export function readRemoteAnswer<T>(raw: unknown): RemoteAnswer<T> {
  if (typeof raw === 'object' && raw !== null && typeof (raw as { ok?: unknown }).ok === 'boolean') {
    const envelope = raw as { ok: boolean; value?: T; error?: { code?: string } }
    if (envelope.ok) return { ok: true, value: envelope.value as T }
    return { ok: false, code: envelope.error?.code }
  }
  return { ok: true, value: raw as T }
}

export type ChangeApplication = 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'

// Overridden means the manager accepted the write but a higher profile layer wins.
export type ChangeOutcome =
  | {
    readonly ok: true
    readonly application: 'applied' | 'overridden' | 'restart-required'
    readonly restartReason?: string
  }
  | { readonly ok: false; readonly code: string }

interface ChangeResultFields {
  readonly application?: ChangeApplication
  readonly restartReason?: string
  readonly error?: { readonly code?: string }
}

// The official manager folds refusals into resolved answers, so resolution alone is not success.
export function readChangeResult(raw: unknown): ChangeOutcome {
  const answer = readRemoteAnswer<ChangeResultFields>(raw)
  if (!answer.ok) return { ok: false, code: answer.code ?? 'operation-error' }
  const result = answer.value
  const application = result?.application
  if (application === undefined) return { ok: false, code: 'operation-error' }
  if (application === 'failed' || application === 'cancelled') {
    return { ok: false, code: result.error?.code ?? application }
  }
  return { ok: true, application, restartReason: result.restartReason }
}
