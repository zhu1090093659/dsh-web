/** One active Harness live session surfaced in the frame-wide wake overlay. */
import type { HarnessLiveQuery } from '../protocol.ts'

export interface HarnessWakeTarget {
  readonly key: string
  readonly profileName: string
  readonly query: HarnessLiveQuery
}

export interface HarnessWakeStore {
  getSnapshot(): HarnessWakeTarget | undefined
  subscribe(listener: () => void): () => void
  open(target: HarnessWakeTarget): void
  dismiss(key?: string): void
}

export function createHarnessWakeStore(): HarnessWakeStore {
  let current: HarnessWakeTarget | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    open(target) {
      current = target
      notify()
    },
    dismiss(key) {
      if (current === undefined) return
      if (key !== undefined && current.key !== key) return
      current = undefined
      notify()
    },
  }
}
