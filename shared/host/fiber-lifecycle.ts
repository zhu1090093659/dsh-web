export const FIBER_STATE = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
} as const

export interface FiberSnapshotLike {
  readonly state: number
  readonly reason?: unknown
  readonly value?: unknown
  readonly inject?: readonly string[]
}

export interface FiberLike {
  readonly state?: number
  readonly snapshot?: FiberSnapshotLike
  readonly signal?: AbortSignal
  readonly isLive?: boolean
  readonly isReady?: boolean
  readonly isDisposed?: boolean
  task?<T>(callback: () => Promise<T> | T): Promise<T>
  settle?(): Promise<FiberSnapshotLike>
  await?(): Promise<unknown>
}

const FIBER_ERROR_BRAND = Symbol.for('FiberError')

export function isFiberError(error: unknown): error is Error & { readonly code?: unknown; readonly inject?: readonly string[] } {
  if (error === null || typeof error !== 'object') return false
  return Boolean((error as Record<symbol, unknown>)[FIBER_ERROR_BRAND])
}

export function fiberSnapshotOf(fiber: unknown): FiberSnapshotLike | undefined {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const snapshot = (fiber as { readonly snapshot?: unknown }).snapshot
  if (snapshot === null || typeof snapshot !== 'object') return undefined
  return typeof (snapshot as { readonly state?: unknown }).state === 'number'
    ? snapshot as FiberSnapshotLike
    : undefined
}

export function isFiberReady(fiber: unknown): boolean | undefined {
  if (fiber === null || typeof fiber !== 'object') return undefined
  const snapshot = fiberSnapshotOf(fiber)
  if (snapshot !== undefined) return snapshot.state === FIBER_STATE.ACTIVE
  const candidate = fiber as FiberLike
  if (typeof candidate.isReady === 'boolean') return candidate.isReady
  if (typeof candidate.state === 'number') return candidate.state === FIBER_STATE.ACTIVE
  if (candidate.isDisposed === true) return false
  return undefined
}

function fiberOf(ctx: unknown): FiberLike | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const fiber = (ctx as { readonly fiber?: unknown }).fiber
  if (fiber === null || typeof fiber !== 'object') return undefined
  return fiber as FiberLike
}

export function readFiberSignal(ctx: unknown): AbortSignal | undefined {
  const signal = fiberOf(ctx)?.signal
  if (signal === null || typeof signal !== 'object') return undefined
  if (typeof signal.aborted !== 'boolean') return undefined
  return signal
}

export function bindFiberAbort(ctx: unknown, controller: AbortController): () => void {
  const signal = readFiberSignal(ctx)
  if (signal === undefined) return () => {}
  if (signal.aborted) {
    controller.abort(signal.reason)
    return () => {}
  }
  const onAbort = (): void => {
    controller.abort(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return () => {
    signal.removeEventListener('abort', onAbort)
  }
}

export function combineAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

export function isInactiveEffectError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { readonly code?: unknown }).code
  if (isFiberError(error)) return code === 'NOT_LIVE' || code === 'DISPOSED'
  return code === 'INACTIVE_EFFECT' || code === 'NOT_LIVE' || code === 'DISPOSED'
}

export function runAsFiberTask<T>(ctx: unknown, callback: () => Promise<T>): Promise<T> {
  const fiber = fiberOf(ctx)
  if (typeof fiber?.task !== 'function') return callback()
  return fiber.task(callback)
}

export async function tryRunAsFiberTask<T>(ctx: unknown, callback: () => Promise<T>): Promise<T | undefined> {
  if (readFiberSignal(ctx)?.aborted === true) return undefined
  const fiber = fiberOf(ctx)
  const snapshot = fiberSnapshotOf(fiber)
  if (snapshot !== undefined && (snapshot.state === FIBER_STATE.DISPOSED || snapshot.state === FIBER_STATE.UNLOADING)) {
    return undefined
  }
  if (fiber?.isLive === false || fiber?.isDisposed === true) return undefined
  if (typeof fiber?.task !== 'function') return await callback()
  try {
    return await fiber.task(callback)
  } catch (error) {
    // Skip work once the owning fiber begins unloading; real task faults still propagate.
    if (isInactiveEffectError(error)) return undefined
    throw error
  }
}
