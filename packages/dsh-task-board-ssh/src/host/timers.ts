/**
 * The injected timer face keeps polling observable and cancellable; process timers
 * are unref'd so an idle board does not hold the process open.
 */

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
