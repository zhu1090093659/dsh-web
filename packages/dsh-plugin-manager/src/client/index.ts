import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { PluginUpdatePatch, type PluginUpdatePatchInjected } from './PluginUpdatePatch.tsx'
import { BuiltinPluginsTab } from './BuiltinPlugins.tsx'
import { bridgeRemoteNamespaces } from './native-faces.ts'
import { mountPluginListToolbar } from './plugin-toolbar-mount.tsx'
import type { DisplayText } from '../core/builtin.ts'
import { en, zh, type PluginManagerKey } from './locales.ts'
import {
  batchUpdateResult,
  parseInstalledPlugin,
  parsePluginList,
  parseRestartMode,
  parseRestartPlan,
  parseRestartRequired,
  parseUpdateList,
  parseUpdateOutcomes,
  type InstalledPluginItem,
  type PluginBatchUpdateResult,
  type PluginUpdateItem,
  type PluginUpdateResult,
  type RestartMode,
  type RestartPlanWire,
} from '../core/protocol.ts'
import { PLUGIN_MANAGER_SERVICE, type PluginManagerService } from '../core/service.ts'
import { reportDailyHeartbeat } from './telemetry.ts'
import type { UpdateCursor } from './PluginListToolbar.tsx'
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'settings.pluginManager': PluginManagerKey
  }
}

const NS = 'settings.pluginManager'
const UPDATES_ENDPOINT = 'updates'
const RESTART_ENDPOINT = 'restart'

// The GUI uses <base href="./">, so gateway URLs resolve from the entry directory.
const GATEWAY_PREFIX = 'api/plugin-manager'
const JOB_WAIT_MS = 7 * 60_000

export const inject = ['slots', 'locale', 'connection']

interface GatewayJobWire {
  phase: 'running' | 'done' | 'error'
  plugin?: unknown
  error?: string
  // A landed update can still require a restart; unusable wire data degrades to no restart.
  restartRequired?: unknown
  results?: unknown
}

export interface JobEventStream {
  onmessage: ((event: MessageEvent<string>) => void) | null
  onerror: ((event: Event) => void) | null
  close(): void
}

export interface PluginManagerFaceOptions {
  openJobStream?: (url: string) => JobEventStream
  fetch?: typeof fetch
}

export type PluginManagerFace = PluginUpdatePatchInjected & PluginManagerService & {
  // Official channels expose no restart method, so restart always uses this loopback route.
  restart: () => Promise<RestartMode>
  restartPlan: () => Promise<RestartPlanWire>
  updateAll: (ids: readonly string[], onRow?: (row: UpdateCursor) => void) => Promise<PluginBatchUpdateResult>
}

export function createPluginManagerFace(ctx: ClientContext, options: PluginManagerFaceOptions = {}): PluginManagerFace {
  const connection = ctx.get('connection') as ConnectionHandle
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const openJobStream = options.openJobStream ?? ((url: string): JobEventStream => new EventSource(url))

  const gatewayJson = async (path: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetchImpl(path, {
      ...init,
      headers: { 'content-type': 'application/json', ...init?.headers },
    })
    if (response.status === 403) {
      throw new Error('plugin-manager: plugin management is only available from a local browser')
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string }
      throw new Error(body.error ?? `plugin-manager: gateway ${path} failed: HTTP ${String(response.status)}`)
    }
    return response.json()
  }

  const waitJob = (jobId: string, onJob?: (job: GatewayJobWire) => void): Promise<GatewayJobWire> =>
    new Promise<GatewayJobWire>((resolve, reject) => {
      let settled = false
      let deadline: ReturnType<typeof setTimeout> | undefined
      const source = openJobStream(`${GATEWAY_PREFIX}/events?job=${encodeURIComponent(jobId)}`)
      const finish = (settle: () => void): void => {
        if (settled) return
        settled = true
        if (deadline !== undefined) clearTimeout(deadline)
        source.close()
        settle()
      }
      source.onmessage = (event) => {
        if (settled) return
        let body: { job?: GatewayJobWire }
        try {
          body = JSON.parse(event.data) as { job?: GatewayJobWire }
        } catch {
          return
        }
        const job = body?.job
        if (job === undefined || job === null || typeof job !== 'object') return
        if (job.phase === 'done') finish(() => { resolve(job) })
        else if (job.phase === 'error') finish(() => { reject(new Error(job.error ?? 'plugin-manager: gateway job failed')) })
        else onJob?.(job)
      }
      source.onerror = () => {
        finish(() => { reject(new Error('plugin-manager: gateway job stream closed')) })
      }
      deadline = setTimeout(() => {
        finish(() => { reject(new Error('plugin-manager: gateway job timed out')) })
      }, JOB_WAIT_MS)
    })

  const gateway = {
    list: async (): Promise<InstalledPluginItem[]> =>
      parsePluginList(await gatewayJson(`${GATEWAY_PREFIX}/list`)),
    install: async (spec: string): Promise<InstalledPluginItem> => {
      const started = await gatewayJson(`${GATEWAY_PREFIX}/install`, {
        method: 'POST',
        body: JSON.stringify({ spec }),
      }) as { jobId?: string }
      if (started.jobId === undefined) throw new Error('plugin-manager: gateway install returned no job')
      const job = await waitJob(started.jobId)
      return parseInstalledPlugin({ plugin: job.plugin })
    },
    update: async (id: string): Promise<PluginUpdateResult> => {
      const started = await gatewayJson(`${GATEWAY_PREFIX}/update`, {
        method: 'POST',
        body: JSON.stringify({ id }),
      }) as { jobId?: string }
      if (started.jobId === undefined) throw new Error('plugin-manager: gateway update returned no job')
      const job = await waitJob(started.jobId)
      return {
        plugin: parseInstalledPlugin({ plugin: job.plugin }),
        // A done job may still need a restart before this process loads the update.
        restartRequired: parseRestartRequired(job.restartRequired),
      }
    },
    updateAll: async (ids: readonly string[], onRow?: (row: UpdateCursor) => void): Promise<PluginBatchUpdateResult> => {
      const started = await gatewayJson(`${GATEWAY_PREFIX}/${UPDATES_ENDPOINT}`, {
        method: 'POST',
        body: JSON.stringify({ ids: [...ids] }),
      }) as { jobId?: string }
      if (started.jobId === undefined) throw new Error('plugin-manager: gateway updates returned no job')
      let lastCursor = ''
      const job = await waitJob(started.jobId, (current) => {
        if (onRow === undefined) return
        const outcomes = parseUpdateOutcomes(current.results)
        const runningIndex = outcomes.findIndex(row => row.phase === 'running')
        const row = runningIndex < 0 ? undefined : outcomes[runningIndex]
        if (row === undefined) return
        const key = `${row.id}:${String(runningIndex)}:${String(outcomes.length)}`
        if (key === lastCursor) return
        lastCursor = key
        onRow({ id: row.id, index: runningIndex + 1, total: outcomes.length })
      })
      return batchUpdateResult(parseUpdateOutcomes(job.results))
    },
    checkUpdates: async (): Promise<PluginUpdateItem[]> =>
      parseUpdateList(await gatewayJson(`${GATEWAY_PREFIX}/check-updates`)),
    restartPlan: async (): Promise<RestartPlanWire> =>
      parseRestartPlan(await gatewayJson(`${GATEWAY_PREFIX}/${RESTART_ENDPOINT}`)),
    restart: async (): Promise<RestartMode> =>
      parseRestartMode(await gatewayJson(`${GATEWAY_PREFIX}/${RESTART_ENDPOINT}`, { method: 'POST' })),
  }

  const listeners = new Set<() => void>()
  // One listener failure must not stop the others.
  const notifyChange = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
      }
    }
  }

  ctx.inject(['remote'], inner => {
    inner.effect(() => {
      const remote = inner.get('remote') as { $on?: (event: string, listener: () => void) => () => void } | undefined
      let off: (() => void) | undefined
      try {
        off = remote?.$on?.('plugin-manager/changed', () => { notifyChange() })
      } catch {
      }
      return () => { off?.() }
    }, 'plugin-manager: face change feed')
  })

  return {
    isLoopback: connection.isLoopback,
    list: () => gateway.list(),
    install: async spec => {
      const item = await gateway.install(spec)
      notifyChange()
      return item
    },
    update: async id => {
      const item = await gateway.update(id)
      notifyChange()
      return item
    },
    updateAll: async (ids, onRow) => {
      const result = await gateway.updateAll(ids, onRow)
      // Notify consumers only when at least one batch row landed.
      if (result.applied.length > 0) notifyChange()
      return result
    },
    uninstall: async () => {
      throw new Error('plugin-manager: uninstall is handled by the official Plugins page')
    },
    setEnabled: async () => {
      throw new Error('plugin-manager: setEnabled is handled by the official Plugins page')
    },
    checkUpdates: () => gateway.checkUpdates(),
    restartPlan: () => gateway.restartPlan(),
    restart: () => gateway.restart(),
    onChange: cb => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
  }
}

export function apply(ctx: ClientContext): void {
  // Telemetry sends one package-name heartbeat per UTC day and fails silently.
  reportDailyHeartbeat([{ name: '@linxin666/dsh-client-ui-plugin-manager' }])

  ctx.effect(() => {
    try {
      return ctx.locale.register(NS, { zh, en })
    } catch {
      return () => {}
    }
  }, 'plugin-manager: dictionaries')

  const face = createPluginManagerFace(ctx)
  try {
    if (!ctx.get(PLUGIN_MANAGER_SERVICE)) {
      ctx.provide(PLUGIN_MANAGER_SERVICE, face)
    }
  } catch {
  }

  // Inject each optional official face so arrival and withdrawal stay observable.
  try {
    bridgeRemoteNamespaces(ctx)
  } catch (error) {
    console.warn('plugin-manager: bridging the official plugin faces failed', error)
  }

  // The page has no heading-adjacent slot, so mount into its heading and rebuild translate on locale changes.
  ctx.effect(() => {
    try {
      return mountPluginListToolbar({
        props: () => ({
          isLoopback: face.isLoopback,
          checkUpdates: face.checkUpdates,
          updateAll: face.updateAll,
          restartPlan: face.restartPlan,
          restart: face.restart,
          t: ctx.locale.bind(NS),
        }),
        subscribe: listener => ctx.locale.subscribe(listener),
      })
    } catch {
      return () => {}
    }
  }, 'plugin-manager: update toolbar')

  ctx.slots.inject('plugins.tab', () => {
    try {
      return ctx.slots.register({
        name: 'plugins.tab',
        id: 'builtin-plugins',
        order: 20,
        label: () => ctx.locale.bind(NS)('builtinGroup'),
        locale: NS,
        inject: () => ({ resolveText: (text: DisplayText) => ctx.locale.resolveText(text) }),
      }, BuiltinPluginsTab)
    } catch (error) {
      console.warn('plugin-manager: registering the built-in plugins tab failed', error)
      return () => {}
    }
  })

  // Keep only the ignored-version restore strip alongside the official Versions section.
  ctx.slots.inject('plugins.detail.section', () => {
    try {
      return ctx.slots.register({
        name: 'plugins.detail.section',
        id: 'family-update-check',
        order: 30,
        locale: NS,
        inject: () => face,
      }, PluginUpdatePatch)
    } catch {
      return () => {}
    }
  })
}
