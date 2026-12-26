export interface LatestCoalescer<T> {
  push(value: T): void
  flush(): Promise<void>
  dispose(): void
  readonly pending: boolean
  readonly hasQueued: boolean
}

export function coalesceLatest<T>(
  deliver: (value: T) => void | Promise<void>,
  schedule: (task: () => void) => void = queueMicrotask,
): LatestCoalescer<T> {
  let latest: T | undefined
  let hasLatest = false
  let running = false
  let scheduled = false
  let disposed = false
  const waiters: Array<() => void> = []

  const settleWaiters = (): void => {
    if (running || hasLatest) return
    const pending = waiters.splice(0)
    for (const resolve of pending) resolve()
  }

  const schedulePump = (): void => {
    if (disposed || running || scheduled) return
    scheduled = true
    schedule(() => {
      scheduled = false
      void pump()
    })
  }

  const pump = async (): Promise<void> => {
    if (disposed || running) return
    running = true
    try {
      while (!disposed && hasLatest) {
        const item = latest as T
        latest = undefined
        hasLatest = false
        try {
          await deliver(item)
        } catch {
          // One failed delivery never stalls later snapshots.
        }
      }
    } finally {
      running = false
      if (!disposed && hasLatest) schedulePump()
      else settleWaiters()
    }
  }

  return {
    push(value: T): void {
      if (disposed) return
      latest = value
      hasLatest = true
      schedulePump()
    },
    flush(): Promise<void> {
      if (disposed || (!running && !hasLatest && !scheduled)) return Promise.resolve()
      return new Promise<void>((resolve) => { waiters.push(resolve) })
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      latest = undefined
      hasLatest = false
      settleWaiters()
    },
    get pending(): boolean {
      return running || hasLatest
    },
    get hasQueued(): boolean {
      return hasLatest
    },
  }
}
