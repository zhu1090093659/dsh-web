import type { Context } from '@deepseek-ai/cordis'
import type {
  BoardFace,
  BoardMethodHandler,
  BoardSnapshotFace,
  RemoteBridgeSeat,
} from '../../src/core/seam.ts'

export interface AppliedAction {
  readonly requestId: string
  readonly action: Readonly<Record<string, unknown>>
  readonly initiator: string | undefined
}

export class FakeBoard implements BoardFace {
  revision = 4
  applyAnswer: unknown = undefined
  snapshotError: Error | undefined
  optionsError: Error | undefined
  applyError: Error | undefined
  oversize = false
  readonly applied: AppliedAction[] = []
  readonly listeners = new Set<() => void>()
  // Keep cardDefaults absent so tests distinguish an unset option from a blank value.
  readonly meta = {
    sessionDefaultPermission: 'read-only',
    maxSubtaskDepth: 1,
  }
  catalog: Record<string, unknown> = { groups: [] }

  tasks: readonly Record<string, unknown>[] = [{ id: 't-1', title: 'Plan the trip' }]

  snapshot(): BoardSnapshotFace {
    if (this.snapshotError !== undefined) throw this.snapshotError
    return {
      schemaVersion: 6,
      revision: this.revision,
      tasks: this.oversize ? [{ id: 't-1', title: 'x'.repeat(10 * 1024 * 1024) }] : this.tasks,
      scheduler: { timeZone: 'Asia/Shanghai' },
      power: { platform: 'darwin', phase: 'idle' },
      ...this.meta,
    }
  }

  apply(requestId: string, action: Readonly<Record<string, unknown>>, initiator?: string): unknown {
    this.applied.push({ requestId, action, initiator })
    if (this.applyError !== undefined) throw this.applyError
    if (this.applyAnswer !== undefined) return this.applyAnswer
    this.revision += 1
    return this.snapshot()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async modelCatalogOptions(): Promise<unknown> {
    if (this.optionsError !== undefined) throw this.optionsError
    return { catalog: this.catalog }
  }

  changed(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

export class FakeBridge implements RemoteBridgeSeat {
  readonly tables: { capability?: string; methods: Readonly<Record<string, BoardMethodHandler>> }[] = []
  readonly broadcasts: { topic: string; payload: unknown; capability: string | undefined }[] = []
  readonly withdrawn: string[] = []

  registerMethods(table: { capability?: string; methods: Readonly<Record<string, BoardMethodHandler>> }): () => void {
    this.tables.push(table)
    let live = true
    return () => {
      if (!live) return
      live = false
      this.withdrawn.push(...Object.keys(table.methods))
    }
  }

  broadcast(topic: string, payload: unknown, capability?: string): number {
    this.broadcasts.push({ topic, payload, capability })
    return 1
  }

  handler(name: string): BoardMethodHandler {
    for (let index = this.tables.length - 1; index >= 0; index -= 1) {
      const handler = this.tables[index]?.methods[name]
      if (handler !== undefined) return handler
    }
    throw new Error(`no handler was registered for ${name}`)
  }
}

export interface FakeHost {
  readonly ctx: Context
  unmount(): void
  readonly effectCount: number
}

export function makeHost(services: Record<string, unknown>): FakeHost {
  const teardowns: (() => void)[] = []
  let effects = 0
  const ctx = {
    get: (name: string) => services[name],
    inject: (names: readonly string[], callback: (scope: Context) => void) => {
      if (!names.every(name => services[name] !== undefined)) return { dispose: async () => undefined }
      const scope = {
        get: (name: string) => services[name],
        effect: (body: () => (() => void) | undefined) => {
          effects += 1
          const dispose = body()
          if (typeof dispose === 'function') teardowns.push(dispose)
          return { dispose: async () => undefined }
        },
      } as unknown as Context
      callback(scope)
      return { dispose: async () => undefined }
    },
  } as unknown as Context
  return {
    ctx,
    get effectCount() { return effects },
    unmount() {
      for (const teardown of teardowns.splice(0).reverse()) teardown()
    },
  }
}

export async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}
