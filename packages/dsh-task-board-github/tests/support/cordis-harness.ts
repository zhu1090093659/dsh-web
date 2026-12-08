import { Context } from '@deepseek-ai/cordis'
import type {
  TaskBoardClientFace,
  TaskBoardClientMirror,
  TaskBoardVisibilityPredicate,
} from '../../src/core/contract.ts'

/** Yield enough microtasks for cordis fiber loads, unloads, and nested awaits to settle. */
export async function settle(turns = 16): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve()
}

export async function mountPlugin(
  root: Context,
  mount: (ctx: Context) => void,
): Promise<{ ctx: Context; dispose(): Promise<void> }> {
  let mounted: Context | undefined
  const fiber = root.plugin((ctx: Context) => {
    mounted = ctx
    mount(ctx)
  })
  await settle()
  if (mounted === undefined) throw new Error('the mount did not run')
  return {
    ctx: mounted,
    dispose: async () => {
      await fiber.dispose()
      await settle()
    },
  }
}

export interface RecordingClientFace {
  face: TaskBoardClientFace
  visibility: TaskBoardVisibilityPredicate[]
  isEnabled(): boolean
  setEnabled(next: boolean): void
  publish(summary: Record<string, unknown>): void
}

export function recordingClientFace(): RecordingClientFace {
  const visibility: TaskBoardVisibilityPredicate[] = []
  const listeners = new Set<(mirror: TaskBoardClientMirror) => void>()
  let enabled = true
  let extensions: Record<string, unknown> = {}
  const face: TaskBoardClientFace = {
    dispatch: async () => true,
    registerVisibility(predicate) {
      visibility.push(predicate)
      return () => {
        const index = visibility.indexOf(predicate)
        if (index !== -1) visibility.splice(index, 1)
      }
    },
    subscribe(callback) {
      listeners.add(callback)
      return () => { listeners.delete(callback) }
    },
    snapshot: () => ({ enabled, tasks: [], extensions }),
  }
  const notify = (): void => {
    for (const listener of [...listeners]) listener(face.snapshot())
  }
  return {
    face,
    visibility,
    isEnabled: () => enabled,
    setEnabled: (next) => { enabled = next; notify() },
    publish: (summary) => { extensions = { ...extensions, github: summary }; notify() },
  }
}

export interface RecordingSlots {
  service: { register(options: Record<string, unknown>, component: unknown): () => void }
  seats: Array<Record<string, unknown>>
}

export function recordingSlots(): RecordingSlots {
  const seats: Array<Record<string, unknown>> = []
  return {
    seats,
    service: {
      register(options: Record<string, unknown>) {
        seats.push(options)
        return () => {
          const index = seats.indexOf(options)
          if (index !== -1) seats.splice(index, 1)
        }
      },
    },
  }
}
