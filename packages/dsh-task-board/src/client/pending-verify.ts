
export const PENDING_VERIFICATION_MS = 15_000

export interface PendingVerificationFace {
  pending(): boolean
  refresh(): void
  subscribe(listener: () => void): () => void
  visible?(): boolean
  schedule?(run: () => void): unknown
  cancel?(handle: unknown): void
}

export function startPendingVerification(
  face: PendingVerificationFace,
  intervalMs: number = PENDING_VERIFICATION_MS,
): () => void {
  const schedule = face.schedule ?? ((run: () => void): unknown => globalThis.setInterval(run, intervalMs))
  const cancel = face.cancel ?? ((handle: unknown): void => {
    globalThis.clearInterval(handle as ReturnType<typeof setInterval>)
  })
  const visible = face.visible ?? pageVisible
  let handle: unknown
  const stop = (): void => {
    if (handle === undefined) return
    const current = handle
    handle = undefined
    cancel(current)
  }
  const tick = (): void => {
    if (!face.pending()) {
      stop()
      return
    }
    if (!visible()) return
    face.refresh()
  }
  const arm = (): void => {
    if (handle !== undefined || !face.pending()) return
    handle = schedule(tick)
  }
  const unsubscribe = face.subscribe(arm)
  arm()
  return () => {
    unsubscribe()
    stop()
  }
}

function pageVisible(): boolean {
  const state = (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState
  return state === undefined || state === 'visible'
}
