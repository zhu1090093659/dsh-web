/**
 * Normalize session targets, subagent addresses, and environment panel streams
 * for mirrored remote sessions so the native client talks to local mirror ids
 * while never probing remote working directories on the local filesystem.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteProjectsApi } from './controller.ts'

export interface MirrorRoutingBridge {
  isMirrorSessionId(sessionId: string): boolean
  mirrorParentLocalId?(sessionId: string): string | undefined
  mirrorModeOf?(sessionId: string): string | undefined
  remoteTargetForLocal?(sessionId: string): { alias: string; remoteId: string } | undefined
  acceptMirrorMeta?(meta: { mirrors?: unknown; mirrorTargets?: unknown; mirrorParents?: unknown; mirrorModes?: unknown }): void
}

type MethodPatch = (thisArg: unknown, original: (...args: never[]) => unknown, args: unknown[]) => unknown

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function patchMethods(target: Record<string, unknown>, patches: Record<string, MethodPatch>): () => void {
  const restores: Array<() => void> = []
  for (const [method, handler] of Object.entries(patches)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, method)
    const original = target[method]
    if (typeof original !== 'function') continue
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      return handler(this, original as (...a: never[]) => unknown, args)
    }
    try {
      Object.defineProperty(target, method, { configurable: true, enumerable: true, writable: true, value: wrapped })
    } catch {
      continue
    }
    restores.push(() => {
      try {
        if (descriptor !== undefined) Object.defineProperty(target, method, descriptor)
        else delete target[method]
      } catch { /* service already disposed */ }
    })
  }
  return () => { for (const restore of restores.splice(0)) restore() }
}

function mirrorModeForChild(localId: string, bridge: MirrorRoutingBridge): string {
  const mode = bridge.mirrorModeOf?.(localId)
  return mode === 'continuable' || mode === 'one-shot' ? mode : 'unknown'
}

function normalizeMirrorTarget(target: unknown, bridge: MirrorRoutingBridge): unknown {
  if (typeof target === 'string') {
    if (!bridge.isMirrorSessionId(target)) return target
    const parentLocalId = bridge.mirrorParentLocalId?.(target)
    if (parentLocalId === undefined || parentLocalId === '' || parentLocalId === target) return target
    return { parentSessionId: parentLocalId, childSessionId: target, mode: mirrorModeForChild(target, bridge) }
  }
  if (!isRecord(target) || typeof target.childSessionId !== 'string' || target.childSessionId === '') return target
  const parentLocalId = bridge.mirrorParentLocalId?.(target.childSessionId)
  const mode = typeof target.mode === 'string' && target.mode !== 'unknown'
    ? target.mode
    : mirrorModeForChild(target.childSessionId, bridge)
  if ((parentLocalId === undefined || parentLocalId === '' || parentLocalId === target.parentSessionId) && mode === target.mode) {
    return target
  }
  if (parentLocalId === undefined || parentLocalId === '' || parentLocalId === target.parentSessionId) {
    return mode === target.mode ? target : { ...target, mode }
  }
  return { ...target, parentSessionId: parentLocalId, mode }
}

function localIdOfTarget(target: unknown): string {
  if (typeof target === 'string') return target
  if (isRecord(target) && typeof target.childSessionId === 'string') return target.childSessionId
  return ''
}

interface AbortLike {
  readonly aborted?: boolean
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

function abortSignalOf(value: unknown): AbortLike | undefined {
  if (!isRecord(value) && (typeof value !== 'object' || value === null)) return undefined
  const candidate = value as { addEventListener?: unknown; removeEventListener?: unknown }
  return typeof candidate.addEventListener === 'function' && typeof candidate.removeEventListener === 'function'
    ? value as unknown as AbortLike
    : undefined
}

function createIdleForgeStream(signal: AbortLike | undefined): AsyncIterable<unknown> & { dispose(): void } {
  const waiters = new Set<() => void>()
  let done = signal?.aborted === true
  const finish = (): void => {
    if (done) return
    done = true
    signal?.removeEventListener('abort', finish)
    for (const wake of [...waiters]) wake()
    waiters.clear()
  }
  if (signal !== undefined && !done) signal.addEventListener('abort', finish, { once: true })
  return {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (done) return Promise.resolve({ done: true, value: undefined })
          return new Promise<IteratorResult<unknown>>(resolve => {
            const wake = (): void => {
              waiters.delete(wake)
              resolve({ done: true, value: undefined })
            }
            waiters.add(wake)
          })
        },
        return(): Promise<IteratorResult<unknown>> {
          finish()
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
    dispose(): void { finish() },
  }
}

export function installMirrorRoutingInterception(
  ctx: ClientContext,
  bridge: MirrorRoutingBridge,
  api: RemoteProjectsApi,
): () => void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  if (typeof inject !== 'function') return () => {}
  const feeds: Array<{ dispose?: () => unknown }> = []
  const pendingEnsure = new Map<string, Promise<unknown>>()
  const ensuredSessions = new Set<string>()
  const disposers: Array<() => void> = []

  const ensureMirrorLive = (target: unknown): void => {
    const localId = localIdOfTarget(target)
    if (localId === '' || !bridge.isMirrorSessionId(localId)) return
    if (ensuredSessions.has(localId) || pendingEnsure.has(localId) || typeof api.mirrorRemoteSession !== 'function' || typeof bridge.remoteTargetForLocal !== 'function') return
    const remote = bridge.remoteTargetForLocal(localId)
    if (remote === undefined) return
    const run: Promise<unknown> = api.mirrorRemoteSession({ alias: remote.alias, sessionId: remote.remoteId })
      .then(result => {
        ensuredSessions.add(localId)
        if (result !== null && typeof result === 'object') bridge.acceptMirrorMeta?.(result as Record<string, unknown>)
      })
      .catch(() => {})
      .finally(() => { pendingEnsure.delete(localId) })
    pendingEnsure.set(localId, run)
  }

  const getService = (inner: ClientContext, name: string): Record<string, unknown> | undefined => {
    const service = (inner as unknown as { get?(name: string): unknown }).get?.(name)
    return service !== null && typeof service === 'object' ? service as Record<string, unknown> : undefined
  }

  try {
    feeds.push(inject.call(ctx, ['sessions'], (inner) => {
      const service = getService(inner, 'sessions')
      if (service === undefined) return undefined
      return patchMethods(service, {
        subagentAddress: (thisArg, original, args) => {
          const result = original.apply(thisArg, args as never[])
          if (result !== undefined) {
            if (isRecord(result) && result.mode === 'unknown' && typeof result.childSessionId === 'string') {
              const knownMode = bridge.mirrorModeOf?.(result.childSessionId)
              if (knownMode === 'continuable' || knownMode === 'one-shot') return { ...result, mode: knownMode }
            }
            return normalizeMirrorTarget(result, bridge)
          }
          const sessionId = typeof args[0] === 'string' ? args[0] : ''
          if (sessionId === '') return undefined
          const parentLocalId = bridge.mirrorParentLocalId?.(sessionId)
          if (parentLocalId === undefined || parentLocalId === '' || parentLocalId === sessionId) return undefined
          return { parentSessionId: parentLocalId, childSessionId: sessionId, mode: mirrorModeForChild(sessionId, bridge) }
        },
        retain: (thisArg, original, args) => {
          ensureMirrorLive(args[0])
          const next = normalizeMirrorTarget(args[0], bridge)
          const nextArgs = next === args[0] ? args : [next, ...args.slice(1)]
          return original.apply(thisArg, nextArgs as never[])
        },
      })
    }))
    feeds.push(inject.call(ctx, ['uiWorkspace'], (inner) => {
      const service = getService(inner, 'uiWorkspace')
      if (service === undefined) return undefined
      return patchMethods(service, {
        openSession: (thisArg, original, args) => {
          ensureMirrorLive(args[0])
          const next = normalizeMirrorTarget(args[0], bridge)
          const nextArgs = next === args[0] ? args : [next, ...args.slice(1)]
          return original.apply(thisArg, nextArgs as never[])
        },
      })
    }))
    feeds.push(inject.call(ctx, ['remote.forgePanel'], (inner) => {
      const service = getService(inner, 'remote.forgePanel')
      if (service === undefined) return undefined
      return patchMethods(service, {
        follow: (thisArg, original, args) => {
          const sessionId = typeof args[0] === 'string' ? args[0] : ''
          if (!bridge.isMirrorSessionId(sessionId)) return original.apply(thisArg, args as never[])
          return createIdleForgeStream(abortSignalOf(args[1]))
        },
        revisit: (thisArg, original, args) => {
          const sessionId = typeof args[0] === 'string' ? args[0] : ''
          if (!bridge.isMirrorSessionId(sessionId)) return original.apply(thisArg, args as never[])
          return Promise.resolve({ ok: true, value: null })
        },
        refresh: (thisArg, original, args) => {
          const sessionId = typeof args[0] === 'string' ? args[0] : ''
          if (!bridge.isMirrorSessionId(sessionId)) return original.apply(thisArg, args as never[])
          return Promise.resolve({ ok: true, value: null })
        },
      })
    }))
  } catch {
    // Service injection may be unavailable in minimal client harnesses.
  }
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
    for (const feed of feeds.splice(0)) {
      try { void feed.dispose?.() } catch { /* feed already disposed */ }
    }
  }
}
