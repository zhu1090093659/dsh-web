import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ConfigForm, ConfigFormSnapshot, ConfigForms, SettingsDescribeView } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { ClientRemote, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'

type WireValue = Extract<SettingsPathOpView, { op: 'set' }>['value']

export interface ConfigFormSpec<T> {
  namespace: string
  /**
   * Narrow one wire section; undefined keeps the last accepted value. The
   * native form already resolves the namespace's own serialized wire schema,
   * so a decoder exists only to narrow beyond that schema.
   */
  decode?: (section: unknown) => T | undefined
}

export interface SettingsBatchOp {
  field: string
  op: 'set' | 'unset'
  value?: unknown
  path?: string[]
}

export interface SettingsBatchFieldResult {
  field: string
  landed: boolean
}

export interface SettingsBatchResult {
  ok: boolean
  fields: SettingsBatchFieldResult[]
  code?: string
  message?: string
}

export interface SettingsBatchRemote {
  settings: {
    mutate: ClientRemote['settings']['mutate']
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPathInLayer(target: unknown, path: readonly string[]): { found: boolean; value?: unknown } {
  let curr: unknown = target
  for (const seg of path) {
    if (!isRecord(curr) || !Object.hasOwn(curr, seg)) {
      return { found: false }
    }
    curr = curr[seg]
  }
  return { found: true, value: curr }
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => jsonValuesEqual(item, right[index]))
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keysA = Object.keys(a).filter(key => a[key] !== undefined)
  const keysB = Object.keys(b).filter(key => b[key] !== undefined)
  if (keysA.length !== keysB.length) return false
  return keysA.every(key => Object.hasOwn(b, key) && jsonValuesEqual(a[key], b[key]))
}

function judgeLandedFields(
  fields: readonly SettingsBatchOp[],
  view: { user?: unknown; secrets?: readonly { path: string[]; set: boolean }[] },
): SettingsBatchFieldResult[] {
  const secretSet = new Map<string, boolean>()
  for (const secret of view.secrets ?? []) secretSet.set(secret.path.join('.'), secret.set)
  const user = view.user
  return fields.map(({ field, op, value, path }) => {
    const keyPath = path ?? [field]
    const secretKey = keyPath.join('.')
    const secretFlag = secretSet.get(secretKey)
    if (secretFlag !== undefined) return { field, landed: op === 'unset' ? !secretFlag : secretFlag }
    const read = readPathInLayer(user, keyPath)
    if (op === 'set') {
      return { field, landed: read.found && jsonValuesEqual(read.value, value) }
    }
    return { field, landed: !read.found }
  })
}

function shortNamespaceName(namespace: string): string {
  for (const prefix of ['dsh-web-ui-', 'dsh-client-ui-', 'web-ui-', 'dsh-web-', 'ui-', 'dsh-'] as const) {
    if (namespace.startsWith(prefix) && namespace.length > prefix.length) return namespace.slice(prefix.length)
  }
  return namespace
}

function candidateEntryIds(namespace: string): string[] {
  const short = shortNamespaceName(namespace)
  return [...new Set([
    namespace,
    'web-ui-' + short,
    'web-ui-' + namespace,
    'ui-' + short,
    'ui-' + namespace,
    short,
    'dsh-' + short,
  ])]
}

/**
 * Resolve a family namespace to a profile entry id in the native describe mirror.
 * Direct entry ids and conventional profile row ids win first; only then may a
 * nested Config section (such as a skin-center sub-namespace) claim the namespace.
 */
function resolveServedEntryId(rows: readonly SettingsNamespaceView[], namespace: string): string | undefined {
  const servedIds = new Set(rows.map(row => row.ns))
  for (const candidate of candidateEntryIds(namespace)) {
    if (servedIds.has(candidate)) return candidate
  }
  for (const row of rows) {
    if (isRecord(row.value) && Object.hasOwn(row.value, namespace) && isRecord(row.value[namespace])) {
      return row.ns
    }
  }
  return undefined
}

const LOADING_SNAPSHOT: ConfigFormSnapshot<never> = Object.freeze({
  status: 'loading',
  value: undefined,
  base: undefined,
  user: undefined,
  revision: undefined,
  writable: false,
})

const UNAVAILABLE_SNAPSHOTS: Readonly<Record<'writable' | 'readonly', ConfigFormSnapshot<never>>> = Object.freeze({
  writable: Object.freeze({ ...LOADING_SNAPSHOT, status: 'unavailable' as const, writable: true }),
  readonly: Object.freeze({ ...LOADING_SNAPSHOT, status: 'unavailable' as const, writable: false }),
})

function loadingSnapshot<T>(): ConfigFormSnapshot<T> {
  return LOADING_SNAPSHOT as ConfigFormSnapshot<T>
}

function unavailableSnapshot<T>(writable: boolean): ConfigFormSnapshot<T> {
  return (writable ? UNAVAILABLE_SNAPSHOTS.writable : UNAVAILABLE_SNAPSHOTS.readonly) as ConfigFormSnapshot<T>
}

function projectDecoded<T>(
  source: ConfigFormSnapshot<T>,
  decode: (section: unknown) => T | undefined,
  previous: ConfigFormSnapshot<T> | undefined,
): ConfigFormSnapshot<T> {
  const value = decode(source.value)
  if (value !== undefined) return { ...source, value }
  if (previous === undefined || previous.status !== 'ready') return { ...source, status: 'loading', value: undefined }
  return { ...source, status: previous.status, value: previous.value }
}

export interface CompatScope<T> extends ConfigForm<T> {
  mutateBatch: (fields: readonly SettingsBatchOp[], expectedRevision?: number) => Promise<SettingsBatchResult>
  dispose(): void
}

export interface CompatScopeOptions<T> {
  namespace: string
  decode?: (section: unknown) => T | undefined
  configForms: ConfigForms
  remote: SettingsBatchRemote
}

/**
 * Family ConfigForm over native ctx.configForms and the authenticated settings Remote.
 * Namespace resolution follows the shared describe mirror without HTTP requests
 * or extra invalidation listeners: the native mirror and form own refreshes.
 */
export function createCompatScope<T>(options: CompatScopeOptions<T>): CompatScope<T> {
  const { namespace, decode, configForms, remote } = options
  const describeFace = configForms.describe()
  const listeners = new Set<() => void>()
  let boundEntryId: string | undefined
  let boundForm: ConfigForm<T> | undefined
  let offBound: (() => void) | undefined
  let offDescribe: (() => void) | undefined
  let decodedCache: { source: ConfigFormSnapshot<T>; projected: ConfigFormSnapshot<T> } | undefined
  let disposed = false
  let snapshot: ConfigFormSnapshot<T> = loadingSnapshot<T>()

  const readView = (): SettingsDescribeView | undefined => {
    try {
      return describeFace.getSnapshot().view
    } catch {
      return undefined
    }
  }

  const projectBound = (form: ConfigForm<T>): ConfigFormSnapshot<T> => {
    const source = form.getSnapshot()
    if (decode === undefined) return source
    if (decodedCache !== undefined && decodedCache.source === source) return decodedCache.projected
    const projected = source.status === 'ready'
      ? projectDecoded(source, decode, decodedCache?.projected)
      : source
    decodedCache = { source, projected }
    return projected
  }

  const publish = (): void => {
    if (disposed) return
    const view = readView()
    const next = boundForm !== undefined
      ? projectBound(boundForm)
      : view === undefined
        ? loadingSnapshot<T>()
        : unavailableSnapshot<T>(view.writable !== false)
    if (Object.is(next, snapshot)) return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  const unbindNative = (): void => {
    offBound?.()
    offBound = undefined
    boundForm = undefined
    boundEntryId = undefined
    decodedCache = undefined
  }

  const syncBinding = (): void => {
    if (disposed) return
    const view = readView()
    if (view === undefined) {
      if (boundForm !== undefined) unbindNative()
      publish()
      return
    }
    const nextId = resolveServedEntryId(view.namespaces, namespace)
    if (nextId === undefined) {
      unbindNative()
      publish()
      return
    }
    if (nextId !== boundEntryId || boundForm === undefined) {
      unbindNative()
      let form: ConfigForm<T>
      try {
        form = configForms.get<T>(nextId)
      } catch {
        publish()
        return
      }
      boundEntryId = nextId
      boundForm = form
      try {
        offBound = form.subscribe(() => { publish() })
      } catch {
        offBound = undefined
      }
    }
    publish()
  }

  snapshot = loadingSnapshot<T>()
  try {
    offDescribe = describeFace.subscribe(() => { syncBinding() })
  } catch {
    offDescribe = undefined
  }
  syncBinding()
  try {
    void describeFace.ensure().catch(() => {})
  } catch {
  }

  const mutateBatch = async (fields: readonly SettingsBatchOp[], expectedRevision?: number): Promise<SettingsBatchResult> => {
    if (disposed) {
      return { ok: false, fields: [], code: 'settings-disposed', message: 'the settings form is disposed' }
    }
    const view = readView()
    const targetId = view === undefined ? undefined : resolveServedEntryId(view.namespaces, namespace)
    if (view === undefined || targetId === undefined) {
      return { ok: false, fields: [], code: 'settings-unavailable', message: 'settings namespace "' + namespace + '" is not served' }
    }
    const ops: SettingsPathOpView[] = fields.map(({ field, op, value, path }) => {
      const targetPath = [...(path ?? [field])]
      return op === 'set'
        ? { op: 'set', path: targetPath, value: value as WireValue }
        : { op: 'unset', path: targetPath }
    })
    const revision = expectedRevision ?? view.namespaces.find(row => row.ns === targetId)?.revision
    let response: Awaited<ReturnType<SettingsBatchRemote['settings']['mutate']>>
    try {
      response = await remote.settings.mutate(targetId, ops, revision)
    } catch (error) {
      return {
        ok: false,
        fields: [],
        code: 'settings-unreachable',
        message: error instanceof Error ? error.message : String(error),
      }
    }
    if (!response.ok) {
      try {
        void describeFace.ensure({ refresh: true }).catch(() => {})
      } catch {
      }
      return { ok: false, fields: [], code: response.error.code, message: response.error.message }
    }
    try {
      describeFace.acceptView(response.value)
    } catch {
    }
    return {
      ok: true,
      fields: judgeLandedFields(fields, { user: response.value.user, secrets: response.value.secrets }),
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (field, value) => boundForm?.set(field, value) ?? Promise.resolve(false),
    unset: field => boundForm?.unset(field) ?? Promise.resolve(false),
    mutate: (ops, expectedRevision) => boundForm?.mutate(ops, expectedRevision) ?? Promise.resolve(false),
    mutateBatch,
    dispose: () => {
      if (disposed) return
      disposed = true
      offDescribe?.()
      offDescribe = undefined
      unbindNative()
      listeners.clear()
    },
  }
}

export interface WebUiSettingsBinderFace {
  bind<T>(spec: ConfigFormSpec<T>): ConfigForm<T>
}

/**
 * The family settings binder, provided as the webUiSettings service. Every form
 * binds through the shared native configForms service; writes go through native
 * forms and the authenticated settings Remote surface.
 */
export class WebUiSettingsBinder extends Service implements WebUiSettingsBinderFace {
  constructor(ctx: Context) {
    super(ctx, 'webUiSettings')
  }

  /**
   * Bind one family settings namespace.
   * @param spec - the namespace and an optional narrowing decoder.
   * @returns the form the caller stages and saves through.
   */
  bind<T>(spec: ConfigFormSpec<T>): ConfigForm<T> {
    const ctx = this.ctx
    const scope = createCompatScope<T>({
      namespace: spec.namespace,
      ...(spec.decode === undefined ? {} : { decode: spec.decode }),
      configForms: ctx.configForms,
      remote: ctx.remote,
    })
    ctx.effect(() => () => { scope.dispose() }, 'web-ui-settings: bound settings form')
    return scope
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    webUiSettings: WebUiSettingsBinder
  }
}
