/** Inject the timer face so schedules stay observable and cancellable under fake timers. */

export interface HostTimerFace {
  timeout(callback: () => void, delay: number): () => void
  interval(callback: () => void, delay: number): () => void
}

export const processTimers: HostTimerFace = {
  timeout(callback, delay) {
    const handle = setTimeout(callback, delay)
    handle.unref?.()
    return () => { clearTimeout(handle) }
  },
  interval(callback, delay) {
    const handle = setInterval(callback, delay)
    handle.unref?.()
    return () => { clearInterval(handle) }
  },
}

/** Injectable clock so tests can pin time. */
export type Clock = () => number
