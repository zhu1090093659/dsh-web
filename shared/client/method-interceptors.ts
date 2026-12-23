/**
 * Cooperative method interceptor chain shared by browser plugins that wrap
 * the same namespace methods (for example remote.session.prompt). State
 * lives on the unwrapped target object under global symbols, so separately
 * bundled copies of this module compose into one chain per service instance.
 */

export type MethodInterceptorHandler = (args: unknown[]) => unknown

interface ContextLike {
  get?: (name: string) => unknown
  inject?: (deps: readonly string[], callback: (inner: ContextLike) => (() => void) | void) => { dispose?: () => unknown } | void
}

interface ChainEntry {
  active: boolean
  handler: MethodInterceptorHandler
}

interface ChainState {
  readonly method: string
  readonly entries: ChainEntry[]
  baseDescriptor: PropertyDescriptor | undefined
  baseMethod: unknown
  dispatcher: (this: unknown, ...args: unknown[]) => unknown
  tornDown: boolean
}

type ChainMap = Map<string, ChainState>

const ORIGINAL_SERVICE = Symbol.for("cordis.original")
const CHAIN_MAP_KEY = Symbol.for("dsh-web:method-interceptor-chains:v1")

function unwrapService(service: unknown): Record<string, unknown> | undefined {
  if (service === null || (typeof service !== "object" && typeof service !== "function")) return undefined
  let target = service as Record<string, unknown>
  for (let depth = 0; depth < 3; depth++) {
    let next: unknown
    try {
      next = Reflect.get(target, ORIGINAL_SERVICE)
    } catch {
      break
    }
    if (next === null || (typeof next !== "object" && typeof next !== "function") || next === target) break
    target = next as Record<string, unknown>
  }
  return target
}

function chainMapFor(raw: Record<string, unknown>): ChainMap {
  const existing = (raw as Record<symbol, unknown>)[CHAIN_MAP_KEY]
  if (existing instanceof Map) return existing as ChainMap
  const created: ChainMap = new Map()
  Object.defineProperty(raw, CHAIN_MAP_KEY, { configurable: true, value: created })
  return created
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function")
    && typeof (value as PromiseLike<unknown>).then === "function"
}

function createDispatcher(raw: Record<string, unknown>, state: ChainState): (this: unknown, ...args: unknown[]) => unknown {
  const callBase = (thisArg: unknown, callArgs: unknown[]): unknown => {
    const desc = state.baseDescriptor
    if (desc === undefined) {
      return typeof state.baseMethod === "function" ? Reflect.apply(state.baseMethod, thisArg ?? raw, callArgs) : undefined
    }
    const fn = typeof desc.get === "function" ? desc.get.call(thisArg ?? raw) : desc.value
    return typeof fn === "function" ? Reflect.apply(fn, thisArg ?? raw, callArgs) : undefined
  }
  return function (this: unknown, ...args: unknown[]): unknown {
    // oxlint-disable-next-line typescript/no-this-alias -- the dispatcher must capture its dynamic this for the eventual base call.
    const thisArg = this
    const snapshot = state.entries.filter(entry => entry.active)
    const runFrom = (start: number): unknown => {
      for (let i = start; i < snapshot.length; i++) {
        const entry = snapshot[i]!
        if (!entry.active) continue
        const result = entry.handler(args)
        if (isThenable(result)) {
          return Promise.resolve(result).then(value => value !== undefined ? value : runFrom(i + 1))
        }
        if (result !== undefined) return result
      }
      return callBase(thisArg, args)
    }
    return runFrom(0)
  }
}

function installDispatcher(raw: Record<string, unknown>, state: ChainState): void {
  Object.defineProperty(raw, state.method, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: state.dispatcher,
  })
  if (Object.getOwnPropertyDescriptor(raw, state.method)?.value !== state.dispatcher) {
    throw new Error("method interceptor dispatcher could not be installed on " + state.method)
  }
}

/** Register one middleware; returning undefined passes to the next middleware (never run side effects and resolve undefined to pass). */
export function registerMethodInterceptor(service: unknown, method: string, handler: MethodInterceptorHandler): () => void {
  const raw = unwrapService(service)
  if (raw === undefined || typeof raw[method] !== "function") return () => {}
  const map = chainMapFor(raw)
  let state = map.get(method)
  if (state !== undefined && !state.tornDown && Object.getOwnPropertyDescriptor(raw, method)?.value !== state.dispatcher) {
    // An external non-cooperative patch replaced the property on top of this chain;
    // absorb it as the base so its behavior is preserved rather than bypassed.
    state.baseDescriptor = Object.getOwnPropertyDescriptor(raw, method)
    installDispatcher(raw, state)
  }
  if (state === undefined || state.tornDown) {
    const baseDescriptor = Object.getOwnPropertyDescriptor(raw, method)
    const created: ChainState = {
      method,
      entries: [],
      baseDescriptor,
      baseMethod: baseDescriptor === undefined ? Reflect.get(raw, method) : undefined,
      dispatcher: () => undefined,
      tornDown: false,
    }
    created.dispatcher = createDispatcher(raw, created)
    state = created
    map.set(method, created)
    installDispatcher(raw, created)
  }
  const chain = state
  const entry: ChainEntry = { active: true, handler }
  chain.entries.push(entry)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    entry.active = false
    const index = chain.entries.indexOf(entry)
    if (index >= 0) chain.entries.splice(index, 1)
    if (chain.tornDown || chain.entries.length > 0) return
    chain.tornDown = true
    if (map.get(method) === chain) map.delete(method)
    if (Object.getOwnPropertyDescriptor(raw, method)?.value === chain.dispatcher) {
      if (chain.baseDescriptor === undefined) Reflect.deleteProperty(raw, method)
      else Object.defineProperty(raw, method, chain.baseDescriptor)
    }
  }
}

/**
 * Bind method interceptors to a service via ctx.inject (or direct get fallback).
 * Disposing synchronously deactivates this installation's entries before touching
 * the Cordis child fiber, whose async unload can otherwise race a newer mount.
 */
export function installMethodInterceptors(
  ctx: unknown,
  serviceName: string,
  handlers: Record<string, MethodInterceptorHandler>,
): () => void {
  const removers = new Set<() => void>()
  let disposed = false

  const applyTo = (host: ContextLike | undefined): (() => void) => {
    let service: unknown
    try {
      service = host !== undefined && typeof host.get === "function" ? host.get(serviceName) : undefined
    } catch {
      service = undefined
    }
    const cleanups: Array<() => void> = []
    for (const [method, handler] of Object.entries(handlers)) {
      cleanups.push(registerMethodInterceptor(service, method, handler))
    }
    let active = true
    const disposeLocal = (): void => {
      if (!active) return
      active = false
      removers.delete(disposeLocal)
      for (const cleanup of cleanups.splice(0)) cleanup()
    }
    removers.add(disposeLocal)
    return disposeLocal
  }

  const context = ctx !== null && typeof ctx === "object" ? ctx as ContextLike : undefined
  let feed: { dispose?: () => unknown } | undefined
  if (context !== undefined && typeof context.inject === "function") {
    try {
      const handle = context.inject([serviceName], (inner) => {
        if (disposed) return () => {}
        return applyTo(inner)
      })
      if (handle !== undefined) feed = handle
    } catch (error) {
      console.error("[method-interceptors] ctx.inject failed for " + serviceName, error)
      if (!disposed && removers.size === 0) applyTo(context)
    }
  } else {
    applyTo(context)
  }

  return () => {
    if (disposed) return
    disposed = true
    for (const remove of [...removers]) remove()
    if (feed !== undefined) {
      try {
        void feed.dispose?.()
      } catch {
        // Child fiber already disposed.
      }
    }
  }
}
