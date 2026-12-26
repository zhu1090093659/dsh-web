export interface FiberLike {
  readonly signal?: AbortSignal
  task?<T>(callback: () => Promise<T> | T): Promise<T>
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

function isInactiveEffectError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  return (error as { readonly code?: unknown }).code === 'INACTIVE_EFFECT'
}

export function runAsFiberTask<T>(ctx: unknown, callback: () => Promise<T>): Promise<T> {
  const fiber = fiberOf(ctx)
  if (typeof fiber?.task !== 'function') return callback()
  return fiber.task(callback)
}

export async function tryRunAsFiberTask<T>(ctx: unknown, callback: () => Promise<T>): Promise<T | undefined> {
  if (readFiberSignal(ctx)?.aborted === true) return undefined
  const fiber = fiberOf(ctx)
  if (typeof fiber?.task !== 'function') return await callback()
  try {
    return await fiber.task(callback)
  } catch (error) {
    // Skip work once the owning fiber begins unloading; real task faults still propagate.
    if (isInactiveEffectError(error)) return undefined
    throw error
  }
}
