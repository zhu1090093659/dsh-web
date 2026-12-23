import { useCallback, useEffect, useRef, useState, type RefCallback } from 'react'


// Only identical in-flight GETs share a promise; a settled response is never cached.
export function singleFlight<T>(load: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | undefined
  return () => {
    if (inFlight !== undefined) return inFlight
    const request = Promise.resolve().then(load).finally(() => {
      inFlight = undefined
    })
    inFlight = request
    return request
  }
}


// Poll only while enabled, the document is visible, and the observed element intersects the viewport.
export function useVisiblePolling<T extends Element>(
  enabled: boolean,
  intervalMs: number,
  poll: () => void,
): RefCallback<T> {
  const [target, setTarget] = useState<T | null>(null)
  const pollRef = useRef(poll)
  pollRef.current = poll
  const lastPollAtRef = useRef<number | undefined>(undefined)
  const targetRef = useCallback<RefCallback<T>>((node) => { setTarget(node) }, [])

  useEffect(() => {
    if (!enabled || target === null) {
      lastPollAtRef.current = undefined
      return undefined
    }
    let disposed = false
    let documentVisible = document.visibilityState === 'visible'
    let inViewport = typeof window.IntersectionObserver === 'undefined'
    let timer: number | undefined

    function isActive(): boolean {
      return !disposed && documentVisible && inViewport
    }

    function clearTimer(): void {
      if (timer === undefined) return
      window.clearTimeout(timer)
      timer = undefined
    }

    function schedule(delay: number): void {
      clearTimer()
      if (!isActive()) return
      timer = window.setTimeout(tick, delay)
    }

    function tick(): void {
      timer = undefined
      if (!isActive()) return
      lastPollAtRef.current = Date.now()
      try {
        pollRef.current()
      } finally {
        schedule(intervalMs)
      }
    }

    function resume(): void {
      if (!isActive() || timer !== undefined) return
      const last = lastPollAtRef.current
      const elapsed = last === undefined ? Number.POSITIVE_INFINITY : Date.now() - last
      if (elapsed >= intervalMs) tick()
      else schedule(intervalMs - elapsed)
    }

    function pause(): void {
      clearTimer()
    }

    const observer = typeof window.IntersectionObserver === 'undefined'
      ? undefined
      : new window.IntersectionObserver((entries) => {
          if (disposed) return
          const entry = entries[entries.length - 1]
          if (entry === undefined) return
          const next = entry.isIntersecting
          if (next === inViewport) return
          inViewport = next
          if (next) resume()
          else pause()
        }, { threshold: 0 })
    observer?.observe(target)

    const onVisibility = (): void => {
      const next = document.visibilityState === 'visible'
      if (next === documentVisible) return
      documentVisible = next
      if (next) resume()
      else pause()
    }
    document.addEventListener('visibilitychange', onVisibility)
    resume()

    return () => {
      disposed = true
      pause()
      observer?.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, intervalMs, target])

  return targetRef
}
