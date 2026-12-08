
import type { InstallProgressItem, InstalledPluginItem, PluginFailuresSnapshot } from './protocol.ts'

export const PLUGIN_MANAGER_SERVICE = 'pluginManager'

export interface PluginManagerService {
  readonly isLoopback: boolean
  list(): Promise<InstalledPluginItem[]>
  install(spec: string): Promise<InstalledPluginItem>
  uninstall(id: string): Promise<InstalledPluginItem[]>
  status(): Promise<InstallProgressItem>
  failures(): Promise<PluginFailuresSnapshot>
  // Enablement changes the next start; it does not stop a running plugin.
  setEnabled(id: string, enabled: boolean): Promise<InstalledPluginItem>
  // One listener failure must not stop the others.
  onChange(cb: () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    pluginManager: PluginManagerService
  }
}
