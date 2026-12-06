
export interface InstalledPluginItem {
  id: string
  name: string
  version: string
  source: { kind: 'npm' | 'git'; spec: string }
  installedAt: string
  enabled: boolean
  commit?: string
}

export interface InstallProgressItem {
  kind: 'idle' | 'install' | 'update'
  stage: 'fetch' | 'download' | 'extract' | 'write'
  percent?: number
}

/**
 * The frozen cross-plugin service contract (cordis service name
 * 'pluginManager'). Kept intentionally narrow: observe and drive the
 * installed-plugin set.
 */
export interface PluginManagerService {
  /** Whether this browser has loopback authority over the host routes. */
  readonly isLoopback: boolean
  list(): Promise<InstalledPluginItem[]>
  install(spec: string): Promise<InstalledPluginItem>
  uninstall(id: string): Promise<InstalledPluginItem[]>
  status(): Promise<InstallProgressItem>
  onChange(cb: () => void): () => void
}

import type { Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * The plugin-manager face, present only when the sibling
     * dsh-plugin-manager client plugin is installed and active.
     */
    pluginManager?: PluginManagerService
  }
}

export interface PluginManagerBridgeSnapshot {
  readonly face: PluginManagerService | null
  readonly version: number
}

let snapshot: PluginManagerBridgeSnapshot = { face: null, version: 0 }
const listeners = new Set<() => void>()

function setFace(face: PluginManagerService | null): void {
  snapshot = { face, version: snapshot.version + 1 }
  for (const listener of listeners) listener()
}

export function getPluginManagerSnapshot(): PluginManagerBridgeSnapshot {
  return snapshot
}

export function subscribePluginManager(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Bridge the optional 'pluginManager' service into the module store. Uses
 * ctx.inject (NOT the plugin's module-level inject array) so the service
 * stays optional: the inner callback runs when the sibling plugin provides
 * the face and is disposed when it goes away, which clears the store.
 * @param ctx - the client root context.
 */
export function bridgePluginManager(ctx: Context): void {
  ctx.inject(['pluginManager'], (inner) => {
    inner.effect(() => {
      setFace(inner.pluginManager ?? null)
      return () => { setFace(null) }
    }, 'dsh-web-ui-market: pluginManager bridge')
  })
}
