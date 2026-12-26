import { describe, expect, it } from 'vitest'
import { createActiveRouteSource, type ActiveRouteContext } from '../src/client/active-route.ts'

function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    emit(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

function fakeCtx(options: {
  byId?: Record<string, { id: string; retainedBy?: Record<string, number> }>
  directories?: Record<string, ReturnType<typeof directoryFixture>>
  throwFor?: string
}) {
  const sessionsList = observable({
    byId: options.byId ?? {},
  })
  const directories = options.directories ?? {}
  const requested: string[] = []
  const ctx: ActiveRouteContext = {
    get(name: string) {
      if (name === 'sessions') return { list: sessionsList }
      if (name === 'modelDirectories') {
        return {
          directoryFor(id: string) {
            requested.push(id)
            if (id === options.throwFor) throw new Error('no binding')
            return directories[id]
          },
        }
      }
      return undefined
    },
  }
  return { ctx, sessionsList, directories, requested }
}

function directoryFixture(current: { provider: string; model?: string } | null, groups: Array<{ id: string; name: string }> = []) {
  const store = observable({ current, pending: null as { provider: string; model?: string } | null, groups })
  let loads = 0
  return {
    store,
    load: () => {
      loads += 1
      return Promise.resolve(store.getSnapshot())
    },
    loads: () => loads,
  }
}

describe('active route source', () => {
  it('user sees the main-view session model provider and its catalog display name', async () => {
    // Given a main-view session whose model directory selects kimi-code
    const dir = directoryFixture({ provider: 'kimi-code', model: 'k3.2-flash' }, [{ id: 'kimi-code', name: 'Kimi Code' }])
    const { ctx } = fakeCtx({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } }, directories: { s1: dir } })

    // When the source starts reading
    const source = createActiveRouteSource(ctx)

    // Then the snapshot carries the provider, model and friendly provider name
    expect(source.getSnapshot()).toEqual({ provider: 'kimi-code', model: 'k3.2-flash', displayName: 'Kimi Code' })
    await Promise.resolve()
    expect(dir.loads()).toBe(1)
    source.dispose()
  })

  it('user sees model selector changes including pending selections without reattaching', () => {
    // Given a running source on a kimi-code session
    const dir = directoryFixture({ provider: 'kimi-code', model: 'k3.2-flash' }, [{ id: 'deepseek-official', name: 'DeepSeek API' }])
    const { ctx } = fakeCtx({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } }, directories: { s1: dir } })
    const source = createActiveRouteSource(ctx)
    let notifications = 0
    source.subscribe(() => { notifications += 1 })

    // When the user picks a DeepSeek model and selection settles
    dir.store.emit({ ...dir.store.getSnapshot(), pending: { provider: 'deepseek-official', model: 'deepseek-flash' } })
    const duringPending = source.getSnapshot()
    dir.store.emit({
      ...dir.store.getSnapshot(),
      current: { provider: 'deepseek-official', model: 'deepseek-flash' },
      pending: null,
    })

    // Then the pending choice applies immediately and settling to it does not re-emit
    expect(duringPending).toEqual({ provider: 'deepseek-official', model: 'deepseek-flash', displayName: 'DeepSeek API' })
    expect(source.getSnapshot()).toEqual(duringPending)
    expect(notifications).toBe(1)
    source.dispose()
  })

  it('user switching the open conversation switches the tracked model directory and cleans up the old one', () => {
    // Given two sessions with different model selections
    const first = directoryFixture({ provider: 'kimi-code', model: 'k3.2-flash' })
    const second = directoryFixture({ provider: 'deepseek-official', model: 'deepseek-flash' })
    const { ctx, sessionsList } = fakeCtx({
      byId: { s1: { id: 's1', retainedBy: { mainView: 1 } }, s2: { id: 's2' } },
      directories: { s1: first, s2: second },
    })
    const source = createActiveRouteSource(ctx)
    expect(source.getSnapshot()?.provider).toBe('kimi-code')

    // When the user opens the second conversation and later changes its model
    sessionsList.emit({ byId: { s1: { id: 's1' }, s2: { id: 's2', retainedBy: { mainView: 1 } } } })
    const afterSwitch = source.getSnapshot()
    first.store.emit({ ...first.store.getSnapshot(), current: { provider: 'zenmux' } })
    expect(source.getSnapshot()).toEqual(afterSwitch)
    expect(first.store.listenerCount()).toBe(0)
    expect(second.store.listenerCount()).toBe(1)
    second.store.emit({ ...second.store.getSnapshot(), current: { provider: 'openrouter' } })

    // Then the old directory no longer drives the source and the new one does
    expect(afterSwitch?.provider).toBe('deepseek-official')
    expect(source.getSnapshot()).toEqual({ provider: 'openrouter' })
    source.dispose()
  })

  it('user gets an undefined route fallback when selection is absent, scope fails or services are missing', () => {
    // Given one unbound session, one session with no directory binding and no modelDirectories service
    const dir = directoryFixture(null)
    const unbound = fakeCtx({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } }, directories: { s1: dir } })
    const broken = fakeCtx({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } }, throwFor: 's1' })
    const bare: ActiveRouteContext = { get: () => undefined }

    // When each source is created and disposed
    const sourceA = createActiveRouteSource(unbound.ctx)
    const sourceB = createActiveRouteSource(broken.ctx)
    const sourceC = createActiveRouteSource(bare)
    sourceA.dispose()
    sourceB.dispose()
    sourceC.dispose()
    sourceA.dispose()
    dir.store.emit({ ...dir.store.getSnapshot(), current: { provider: 'kimi-code' } })

    // Then every source reports undefined and late store events are ignored
    expect(sourceA.getSnapshot()).toBeUndefined()
    expect(sourceB.getSnapshot()).toBeUndefined()
    expect(sourceC.getSnapshot()).toBeUndefined()
  })

  it('user sees tracking recover once the session binding becomes ready after an early failure', () => {
    // Given a main-view session whose binding is not ready on first lookup
    const dir = directoryFixture({ provider: 'kimi-code', model: 'k3.2-flash' })
    let ready = false
    const sessionsList = observable({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } })
    const ctx: ActiveRouteContext = {
      get(name: string) {
        if (name === 'sessions') return { list: sessionsList }
        if (name === 'modelDirectories') {
          return {
            directoryFor() {
              if (!ready) throw new Error('session binding not ready')
              return dir
            },
          }
        }
        return undefined
      },
    }
    const source = createActiveRouteSource(ctx)
    expect(source.getSnapshot()).toBeUndefined()

    // When the session binding becomes ready and the session list emits again
    ready = true
    sessionsList.emit({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } })

    // Then the directory attaches and reports the session model
    expect(source.getSnapshot()).toEqual({ provider: 'kimi-code', model: 'k3.2-flash' })
    source.dispose()
  })

  it('user gets live tracking when cordis inject defers startup until model services exist', () => {
    // Given a cordis context whose modelDirectories service is not ready at apply time
    const dir = directoryFixture({ provider: 'kimi-code', model: 'k3.2-flash' })
    let runScope: (() => (() => void) | void) | undefined
    const scope: ActiveRouteContext = {
      get(name: string) {
        if (name === 'sessions') return { list: observable({ byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } }) }
        if (name === 'modelDirectories') return { directoryFor: () => dir }
        return undefined
      },
    }
    const ctx: ActiveRouteContext = {
      get: () => undefined,
      inject: (deps, callback) => {
        expect(deps).toEqual(['sessions', 'modelDirectories'])
        runScope = () => callback(scope)
        return {}
      },
    }
    const source = createActiveRouteSource(ctx)
    let notifications = 0
    source.subscribe(() => { notifications += 1 })
    expect(source.getSnapshot()).toBeUndefined()

    // When cordis starts the injected scope once services arrive
    const cleanup = runScope?.()

    // Then the facade exposes the live selection and notifies subscribers, then disposes cleanly
    expect(source.getSnapshot()).toEqual({ provider: 'kimi-code', model: 'k3.2-flash' })
    expect(notifications).toBe(1)
    cleanup?.()
    expect(source.getSnapshot()).toBeUndefined()
    source.dispose()
  })
})
