import { derivedHarnessToolName } from '../protocol.ts'
import type { AgentsStateView, HarnessAdapterInfo, HarnessProfile } from '../protocol.ts'
import type { AgentsTransport } from './host-api.ts'
import { HarnessToolView } from './HarnessToolView.tsx'

export const HARNESS_TOOLVIEW_SLOT = 'tool.call.toolview'

export interface HarnessToolSlotOptions {
  readonly name: 'tool.call.toolview'
  readonly key: string
  readonly inject?: () => { readonly transport: AgentsTransport }
}

export interface HarnessToolSlotsPort {
  inject(name: string, callback: () => (() => void) | void): (() => void) | void
  register(options: HarnessToolSlotOptions, component: unknown): (() => void) | void
}

export interface HarnessToolViewRegistry {
  sync(profiles: readonly HarnessProfile[], harnessAdapters: readonly HarnessAdapterInfo[]): void
  dispose(): void
}

function slotsOf(source: unknown): HarnessToolSlotsPort | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const candidate = source as { slots?: unknown }
  const slots = candidate.slots ?? source
  if (typeof slots !== 'object' || slots === null) return undefined
  const port = slots as Partial<HarnessToolSlotsPort>
  if (typeof port.inject !== 'function' || typeof port.register !== 'function') return undefined
  return port as HarnessToolSlotsPort
}

/** Keeps one keyed toolview registration per enabled profile whose adapter is installed. */
export function createHarnessToolViewRegistry(source: unknown, transport: AgentsTransport): HarnessToolViewRegistry {
  const disposers = new Map<string, () => void>()

  const disposeTool = (toolName: string): void => {
    const dispose = disposers.get(toolName)
    if (dispose === undefined) return
    disposers.delete(toolName)
    try { dispose() } catch {
      // A disposed slot seat must not block the remaining tools from syncing.
    }
  }

  return {
    sync(profiles, harnessAdapters) {
      const adapterIds = new Set(harnessAdapters.map(adapter => adapter.id))
      const desired = new Set<string>()
      for (const profile of profiles) {
        if (!profile.enabled || !adapterIds.has(profile.adapter)) continue
        desired.add(derivedHarnessToolName(profile.id))
      }
      for (const toolName of [...disposers.keys()]) {
        if (!desired.has(toolName)) disposeTool(toolName)
      }
      if (desired.size === 0) return
      const slots = slotsOf(source)
      if (slots === undefined) return
      for (const toolName of desired) {
        if (disposers.has(toolName)) continue
        try {
          const dispose = slots.inject(HARNESS_TOOLVIEW_SLOT, () => {
            try {
              const released = slots.register({
                name: HARNESS_TOOLVIEW_SLOT,
                key: toolName,
                inject: () => ({ transport }),
              }, HarnessToolView)
              return typeof released === 'function' ? released : () => {}
            } catch {
              return () => {}
            }
          })
          disposers.set(toolName, typeof dispose === 'function' ? dispose : () => {})
        } catch {
          // Seat not ready yet; the next state sync retries this tool.
        }
      }
    },
    dispose() {
      for (const toolName of [...disposers.keys()]) disposeTool(toolName)
    },
  }
}

export function registerHarnessToolViews(
  ctx: unknown,
  profiles: readonly HarnessProfile[],
  harnessAdapters: readonly HarnessAdapterInfo[],
  transport: AgentsTransport,
  existing?: HarnessToolViewRegistry,
): HarnessToolViewRegistry {
  const registry = existing ?? createHarnessToolViewRegistry(ctx, transport)
  registry.sync(profiles, harnessAdapters)
  return registry
}

export interface HarnessStateSnapshot {
  readonly profiles: readonly HarnessProfile[]
  readonly adapters: readonly HarnessAdapterInfo[]
}

export interface HarnessStateMirror {
  getSnapshot(): HarnessStateSnapshot
  setState(state: AgentsStateView): HarnessStateSnapshot
}

/** Mirrors the last Host state read so later state polls and the initial apply agree. */
export function createHarnessStateMirror(): HarnessStateMirror {
  let snapshot: HarnessStateSnapshot = { profiles: [], adapters: [] }
  return {
    getSnapshot: () => snapshot,
    setState(state) {
      snapshot = {
        profiles: Array.isArray(state.harnesses) ? state.harnesses : [],
        adapters: Array.isArray(state.harnessAdapters) ? state.harnessAdapters : [],
      }
      return snapshot
    },
  }
}
