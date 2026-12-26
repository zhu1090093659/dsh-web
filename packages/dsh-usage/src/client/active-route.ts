import { mainViewSessionId } from './main-session.ts'

export interface ActiveRouteSelection {
  readonly provider?: string
  readonly model?: string
  readonly displayName?: string
}

export interface ActiveRouteSource {
  getSnapshot(): ActiveRouteSelection | undefined
  subscribe(listener: () => void): () => void
}

interface ObservableLike<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface DirectoryStateLike {
  current?: { provider?: string; model?: string } | null
  pending?: { provider?: string; model?: string } | null
  groups?: ReadonlyArray<{ id: string; name?: string }>
}

interface DirectoryLike {
  store: ObservableLike<DirectoryStateLike>
  load?: () => Promise<unknown>
}

interface SessionsLike {
  list: ObservableLike<{ byId?: Record<string, { id: string; retainedBy?: Readonly<Partial<Record<string, number>>> } | undefined> }>
}

interface ModelDirectoriesLike {
  directoryFor(sessionId: string): DirectoryLike
}

export interface ActiveRouteContext {
  get(name: string): unknown
  inject?: (deps: string[], callback: (scope: ActiveRouteContext) => (() => void) | void) => { dispose?: () => unknown } | unknown
}

function createScopedActiveRouteSource(ctx: ActiveRouteContext): ActiveRouteSource & { dispose(): void } {
  const listeners = new Set<() => void>()
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  let attachedSessionId: string | undefined
  let directory: DirectoryLike | undefined
  let unsubscribeDirectory: (() => void) | undefined
  let current: ActiveRouteSelection | undefined
  let disposed = false

  const computeSelection = (): ActiveRouteSelection | undefined => {
    if (directory === undefined) return undefined
    const state = directory.store.getSnapshot()
    const chosen = state.pending ?? state.current
    const provider = typeof chosen?.provider === 'string' && chosen.provider !== '' ? chosen.provider : undefined
    if (provider === undefined) return undefined
    const model = typeof chosen?.model === 'string' && chosen.model !== '' ? chosen.model : undefined
    const groupName = state.groups?.find((group) => group.id === provider)?.name
    const displayName = typeof groupName === 'string' && groupName !== '' ? groupName : undefined
    return {
      provider,
      ...(model !== undefined ? { model } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
    }
  }

  const publish = (next: ActiveRouteSelection | undefined): void => {
    if (current?.provider === next?.provider && current?.model === next?.model && current?.displayName === next?.displayName) return
    current = next
    for (const listener of [...listeners]) listener()
  }

  const attach = (): void => {
    const byId = sessions?.list?.getSnapshot().byId
    const nextSessionId = byId === undefined ? undefined : mainViewSessionId(byId)
    if (nextSessionId === attachedSessionId) return
    unsubscribeDirectory?.()
    unsubscribeDirectory = undefined
    directory = undefined
    attachedSessionId = undefined
    const models = ctx.get('modelDirectories') as ModelDirectoriesLike | undefined
    if (nextSessionId !== undefined && typeof models?.directoryFor === 'function') {
      try {
        const nextDirectory = models.directoryFor(nextSessionId)
        directory = nextDirectory
        attachedSessionId = nextSessionId
        unsubscribeDirectory = nextDirectory.store.subscribe(() => {
          if (!disposed) publish(computeSelection())
        })
        if (typeof nextDirectory.load === 'function') {
          void Promise.resolve().then(() => nextDirectory.load?.()).catch(() => {})
        }
      } catch {
        directory = undefined
        unsubscribeDirectory = undefined
        attachedSessionId = undefined
      }
    }
    publish(computeSelection())
  }

  attach()
  const unsubscribeSessions = sessions?.list?.subscribe(() => {
    if (!disposed) attach()
  })

  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unsubscribeSessions?.()
      unsubscribeDirectory?.()
      listeners.clear()
    },
  }
}

export function createActiveRouteSource(ctx: ActiveRouteContext): ActiveRouteSource & { dispose(): void } {
  if (typeof ctx.inject !== 'function') return createScopedActiveRouteSource(ctx)
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  let inner: (ActiveRouteSource & { dispose(): void }) | undefined
  let disposed = false
  const fiber = ctx.inject(['sessions', 'modelDirectories'], (scope) => {
    if (disposed) return
    const source = createScopedActiveRouteSource(scope)
    inner = source
    const unsubscribe = source.subscribe(notify)
    notify()
    return () => {
      unsubscribe()
      source.dispose()
      if (inner === source) inner = undefined
      notify()
    }
  })
  return {
    getSnapshot: () => inner?.getSnapshot(),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      inner?.dispose()
      inner = undefined
      listeners.clear()
      const target = fiber as { dispose?: () => unknown } | undefined
      if (typeof target?.dispose === 'function') void target.dispose()
    },
  }
}
