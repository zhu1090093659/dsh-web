import type { Context } from '@deepseek-ai/cordis'
import type { InstalledPluginItem } from './plugin-manager-bridge.ts'

export type NativeRemoteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code?: string; message?: string } }

export interface NativePluginManagerService {
  installBundle(spec: string, options?: { enabled?: boolean; requestId?: string }): Promise<NativeRemoteResult<unknown>>
  // Typert's pluginManager/listBundles enforces 1-arg arity at invocation time.
  listBundles?(options: Record<string, unknown>): Promise<NativeRemoteResult<unknown>>
}

export interface PluginNavigationService {
  openBundle(packageName: string): void
}

interface RemoteEventFace {
  $on?(event: string, listener: (payload: unknown) => void): () => void
}

export interface NativePluginFacesSnapshot {
  readonly manager: NativePluginManagerService | null
  readonly navigation: PluginNavigationService | null
  readonly version: number
}

let snapshot: NativePluginFacesSnapshot = { manager: null, navigation: null, version: 0 }
const listeners = new Set<() => void>()

function patchFaces(patch: { manager?: NativePluginManagerService | null; navigation?: PluginNavigationService | null }): void {
  snapshot = {
    manager: patch.manager === undefined ? snapshot.manager : patch.manager,
    navigation: patch.navigation === undefined ? snapshot.navigation : patch.navigation,
    version: snapshot.version + 1,
  }
  for (const listener of listeners) listener()
}

export function getNativePluginFaces(): NativePluginFacesSnapshot {
  return snapshot
}

export function subscribeNativePluginFaces(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Bridge both official faces into the module store. Uses ctx.inject (NOT the
 * plugin's module-level inject array) so each face stays optional: the inner
 * callback runs when the official plugin provides it and is disposed when it
 * goes away, which clears the store.
 * @param ctx - the client root context.
 */
export function bridgeNativePluginFaces(ctx: Context): void {
  ctx.inject(['remote.pluginManager'], (inner) => {
    inner.effect(() => {
      patchFaces({ manager: (inner.get('remote.pluginManager') as NativePluginManagerService | undefined) ?? null })
      return () => { patchFaces({ manager: null }) }
    }, 'dsh-web-ui-market: official pluginManager bridge')
  })
  ctx.inject(['pluginNavigation'], (inner) => {
    inner.effect(() => {
      patchFaces({ navigation: (inner.get('pluginNavigation') as PluginNavigationService | undefined) ?? null })
      return () => { patchFaces({ navigation: null }) }
    }, 'dsh-web-ui-market: official pluginNavigation bridge')
  })
  ctx.inject(['remote'], (inner) => {
    inner.effect(() => {
      const remote = inner.get('remote') as RemoteEventFace | undefined
      let off: (() => void) | undefined
      try {
        off = remote?.$on?.('plugin-manager/changed', () => { patchFaces({}) })
      } catch {
        // Forwarded events require an answer-capable Connection; otherwise keep local refresh after writes.
      }
      return () => { off?.() }
    }, 'dsh-web-ui-market: official pluginManager change feed')
  })
}

function asBundleRecord(value: unknown): InstalledPluginItem | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const name = typeof record.name === 'string' && record.name !== '' ? record.name
    : typeof record.id === 'string' && record.id !== '' ? record.id
    : undefined
  if (name === undefined) return null
  const version = typeof record.version === 'string' ? record.version : ''
  const rawSpec = typeof record.spec === 'string' && record.spec !== '' ? record.spec
    : typeof (record.source as { spec?: unknown } | undefined)?.spec === 'string'
      ? (record.source as { spec: string }).spec
    : name
  const isGit = /^(?:git\+|github:|https?:\/\/)/.test(rawSpec)
  return {
    id: name,
    name,
    version,
    source: { kind: isGit ? 'git' : 'npm', spec: rawSpec },
    installedAt: typeof record.installedAt === 'string' ? record.installedAt : '',
    enabled: typeof record.enabled === 'boolean' ? record.enabled : true,
  }
}

/**
 * List installed bundles through the official manager when its host exposes
 * `listBundles`. Returns `null` when the method is unavailable or fails so
 * callers can fall back to the sibling plugin-manager service.
 */
export async function listViaOfficialManager(
  manager: NativePluginManagerService | null | undefined,
): Promise<InstalledPluginItem[] | null> {
  if (manager === null || manager === undefined || typeof manager.listBundles !== 'function') return null
  try {
    const answer = await manager.listBundles({})
    const payload = answer !== null && typeof answer === 'object' && 'ok' in answer
      ? (answer.ok ? answer.value : null)
      : answer
    if (payload === null) return null
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { bundles?: unknown }).bundles)
        ? (payload as { bundles: unknown[] }).bundles
        : Array.isArray((payload as { items?: unknown }).items)
          ? (payload as { items: unknown[] }).items
          : null
    if (rawList === null) return null
    return rawList.map(asBundleRecord).filter((item): item is InstalledPluginItem => item !== null)
  } catch {
    return null
  }
}

/**
 * Install one spec through the official manager, surfacing a refusal as a
 * thrown error. The manager owns registry resolution, the profile lock and
 * bundle activation; this store only reports what it answered.
 * @param manager - the official remote face.
 * @param spec - validated install spec.
 * @param requestId - id the run is tracked under (also the UI's install key).
 */
export async function installViaOfficialManager(
  manager: NativePluginManagerService,
  spec: string,
  requestId: string,
): Promise<void> {
  const result = await manager.installBundle(spec, { enabled: true, requestId })
  if (result !== null && typeof result === 'object' && result.ok === false) {
    const error = (result as { error?: { code?: string; message?: string } }).error
    throw new Error(error?.message ?? error?.code ?? 'plugin-manager: official install failed')
  }
}
