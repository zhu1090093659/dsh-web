import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { apply, createPluginManagerFace, type JobEventStream, type PluginManagerFace } from '../src/client/index.ts'
import type { InstalledPluginItem } from '../src/core/protocol.ts'

const plugin: InstalledPluginItem = {
  id: 'p1', name: 'p1', version: '1.0.0', source: { kind: 'npm', spec: '@scope/p1' }, installedAt: '2026-08-18T00:00:00.000Z', enabled: true,
}

interface Setup {
  face: PluginManagerFace
  slotFace: () => unknown
  slotName: () => string | undefined
  slotNames: () => string[]
  slotOptions: () => Array<{ name: string; id?: string; order?: number }>
  injectedDeps: () => string[][]
  sectionRegistrations: () => string[]
}

function setup(): Setup {
  const connection = { isLoopback: true, rpc: { call: vi.fn() } } as unknown as ConnectionHandle
  const provided = new Map<string, unknown>()
  let slotName: string | undefined
  const slotNames: string[] = []
  const slotOptions: Array<{ name: string; id?: string; order?: number }> = []
  const injectedDeps: string[][] = []
  const sectionRegistrations: string[] = []
  let slotFace: () => unknown = () => undefined
  const pluginSections = {
    register: vi.fn((registration: { id: string }) => {
      sectionRegistrations.push(registration.id)
      return () => {}
    }),
  }
  const ctx = {
    effect: (fn: () => unknown) => { fn(); return () => {} },
    locale: { register: vi.fn(), bind: vi.fn(() => (key: string) => key) },
    get: (name: string) => name === 'connection' ? connection : name === 'pluginSections' ? pluginSections : undefined,
    inject: vi.fn((deps: string[]) => { injectedDeps.push([...deps]) }),
    provide: vi.fn((name: string, value: unknown) => { provided.set(name, value); return () => {} }),
    slots: {
      inject: vi.fn((_name: string, cb: () => unknown) => { cb() }),
      register: vi.fn((options: { name: string; id?: string; order?: number; inject: () => unknown }) => {
        slotName = options.name
        slotNames.push(options.name)
        slotOptions.push({ name: options.name, id: options.id, order: options.order })
        slotFace = options.inject
        return () => {}
      }),
    },
  }
  apply(ctx as unknown as ClientContext)

  const face = provided.get('pluginManager') as PluginManagerFace | undefined
  if (face === undefined) throw new Error('apply() did not provide the pluginManager service')
  return {
    face,
    slotFace,
    slotName: () => slotName,
    slotNames: () => slotNames,
    slotOptions: () => slotOptions,
    injectedDeps: () => injectedDeps,
    sectionRegistrations: () => sectionRegistrations,
  }
}

class FakeJobStream implements JobEventStream {
  onmessage: ((event: MessageEvent<string>) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  closed = false

  close(): void {
    this.closed = true
  }

  push(job: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ job }) }))
  }

  fail(): void {
    this.onerror?.(new Event('error'))
  }
}

interface OpenedStream {
  url: string
  stream: FakeJobStream
}

function faceHarness(options: {
  onFetch?: (url: string, init?: RequestInit) => Promise<Response>
  onRemoteSubscribe?: (event: string, listener: () => void) => () => void
} = {}) {
  const fetchUrls: string[] = []
  const opened: OpenedStream[] = []
  const queue: OpenedStream[] = []
  const waiters: Array<(entry: OpenedStream) => void> = []
  const effectDisposers: Array<() => void> = []

  const defaultFetch = async (url: string): Promise<Response> => {
    if (url.includes('/status')) throw new Error('HTTP status polling is forbidden: ' + url)
    if (url.endsWith('/install')) return new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
    if (url.endsWith('/update')) return new Response(JSON.stringify({ jobId: 'job-up-1' }), { status: 200 })
    if (url.endsWith('/updates')) return new Response(JSON.stringify({ jobId: 'job-batch' }), { status: 200 })
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    fetchUrls.push(url)
    return options.onFetch !== undefined ? options.onFetch(url, init) : defaultFetch(url)
  }) as typeof fetch

  const ctx = {
    get: (name: string) => name === 'connection' ? { isLoopback: true } : undefined,
    inject: (deps: string[], callback: (inner: unknown) => unknown) => {
      if (!deps.includes('remote') || options.onRemoteSubscribe === undefined) return
      const inner = {
        get: (name: string) => name === 'remote' ? { $on: options.onRemoteSubscribe } : undefined,
        effect: (fn: () => unknown) => {
          const disposer = fn()
          if (typeof disposer === 'function') effectDisposers.push(disposer as () => void)
          return disposer
        },
      }
      callback(inner)
    },
  } as unknown as ClientContext

  const face = createPluginManagerFace(ctx, {
    fetch: fetchImpl,
    openJobStream: (url: string) => {
      const entry = { url, stream: new FakeJobStream() }
      opened.push(entry)
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter(entry)
      else queue.push(entry)
      return entry.stream
    },
  })

  return {
    face,
    fetchUrls,
    opened,
    nextStream: (): Promise<OpenedStream> => {
      const ready = queue.shift()
      if (ready !== undefined) return Promise.resolve(ready)
      return new Promise<OpenedStream>(resolve => { waiters.push(resolve) })
    },
    dispose: (): void => {
      for (const dispose of effectDisposers.splice(0).reverse()) dispose()
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('pluginManager cordis service', () => {
  it('user gets the narrowed pluginManager service without placeholder status or failures methods', () => {
    // Given the plugin applies against a client context
    const { face, slotFace, slotName, slotNames } = setup()

    // When the service keys and its slot contribution are read back
    const shape = {
      isLoopback: typeof face.isLoopback,
      list: typeof face.list,
      install: typeof face.install,
      uninstall: typeof face.uninstall,
      checkUpdates: typeof face.checkUpdates,
      update: typeof face.update,
      updateAll: typeof face.updateAll,
      restartPlan: typeof face.restartPlan,
      restart: typeof face.restart,
      onChange: typeof face.onChange,
    }

    // Then the real face methods are present and status/failures placeholders are gone
    expect(shape).toEqual({
      isLoopback: 'boolean', list: 'function', install: 'function', uninstall: 'function',
      checkUpdates: 'function', update: 'function', updateAll: 'function',
      restartPlan: 'function', restart: 'function', onChange: 'function',
    })
    expect(Object.keys(face).sort()).toEqual([
      'checkUpdates', 'install', 'isLoopback', 'list', 'onChange', 'restart',
      'restartPlan', 'setEnabled', 'uninstall', 'update', 'updateAll',
    ])
    expect(slotFace()).toBe(face)
    expect(slotName()).toBe('plugins.detail.section')
    expect(slotNames()).toEqual(['plugins.tab', 'plugins.detail.section'])
  })

  it('user gets only the built-in plugins tab without read-only agent presets or duplicate groups', () => {
    // Given the plugin applies on a host that publishes pluginSections
    const { slotOptions, injectedDeps, sectionRegistrations } = setup()

    // When the registered slots and service injections are read back
    const tabs = slotOptions().filter(slot => slot.name === 'plugins.tab').map(({ id, order }) => ({ id, order }))

    // Then only the built-in plugins tab remains
    expect(tabs).toEqual([{ id: 'builtin-plugins', order: 20 }])
    expect(slotOptions().some(slot => slot.name === 'plugins.section.detail')).toBe(false)
    expect(injectedDeps().some(deps => deps.includes('pluginSections'))).toBe(false)
    expect(sectionRegistrations()).toEqual([])
  })

  it('user install settles from the pushed job stream without HTTP status polling', async () => {
    // Given a loopback face backed by an injected event stream factory
    const h = faceHarness()
    const seen: string[] = []
    h.face.onChange(() => { seen.push('changed') })

    // When an install starts, a running frame arrives, and then a done frame arrives
    const pending = h.face.install('@scope/p1')
    const opened = await h.nextStream()
    opened.stream.push({ phase: 'running' })
    const beforeDone = [...seen]
    opened.stream.push({ phase: 'done', plugin })
    const result = await pending

    // Then completion comes from the pushed frame and never from /status HTTP requests
    expect(opened.url).toBe('api/plugin-manager/events?job=job-1')
    expect(beforeDone).toEqual([])
    expect(result).toEqual(plugin)
    expect(seen).toEqual(['changed'])
    expect(h.fetchUrls).toEqual(['api/plugin-manager/install'])
    expect(opened.stream.closed).toBe(true)
  })

  it('user update resolves the pushed plugin and restartRequired facts', async () => {
    // Given an update job that finishes with a restart-required payload
    const h = faceHarness()

    // When the update completes over the pushed stream
    const pending = h.face.update('p1')
    const opened = await h.nextStream()
    opened.stream.push({ phase: 'done', plugin: { ...plugin, version: '1.1.0' }, restartRequired: ['p1'] })
    const result = await pending

    // Then the update result carries the new plugin row and restart fact
    expect(result.plugin.version).toBe('1.1.0')
    expect(result.restartRequired).toEqual(['p1'])
    expect(opened.url).toBe('api/plugin-manager/events?job=job-up-1')
    expect(h.fetchUrls).toEqual(['api/plugin-manager/update'])
  })

  it('user batch update reports pushed per-row cursors and resolves applied and failed rows', async () => {
    // Given a batch face with a subscribed change listener and row cursor collector
    const h = faceHarness()
    const cursors: Array<{ id: string; index: number; total: number }> = []
    const seen: string[] = []
    h.face.onChange(() => { seen.push('changed') })

    // When running frames repeat and then the batch settles with one landed and one refused row
    const pending = h.face.updateAll(['pkg-a', 'pkg-b'], row => { cursors.push(row) })
    const opened = await h.nextStream()
    const running = {
      phase: 'running',
      results: [
        { id: 'pkg-a', phase: 'running', targetVersion: '1.1.0' },
        { id: 'pkg-b', phase: 'pending', targetVersion: '2.0.0' },
      ],
    }
    opened.stream.push(running)
    opened.stream.push(running)
    opened.stream.push({
      phase: 'done',
      results: [
        { id: 'pkg-a', phase: 'done', landed: '1.1.0', restartRequired: true },
        { id: 'pkg-b', phase: 'error', error: 'pnpm refused pkg-b' },
      ],
    })
    const result = await pending

    // Then onRow saw each distinct cursor once and the batch result keeps per-row outcomes
    expect(cursors).toEqual([{ id: 'pkg-a', index: 1, total: 2 }])
    expect(result).toEqual({
      applied: [{ id: 'pkg-a', phase: 'done', landed: '1.1.0', restartRequired: true }],
      failed: [{ id: 'pkg-b', phase: 'error', error: 'pnpm refused pkg-b' }],
    })
    expect(seen).toEqual(['changed'])
    expect(h.fetchUrls).toEqual(['api/plugin-manager/updates'])
    expect(opened.stream.closed).toBe(true)
  })

  it('user failed job rejects with the pushed error and does not notify onChange', async () => {
    // Given a subscribed listener on an install face
    const h = faceHarness()
    const seen: string[] = []
    h.face.onChange(() => { seen.push('changed') })

    // When the gateway pushes a terminal error job
    const pending = h.face.install('@scope/p1')
    const opened = await h.nextStream()
    opened.stream.push({ phase: 'error', error: 'pnpm refused the install' })

    // Then the install rejects with that reason and closes the stream without notifying
    await expect(pending).rejects.toThrow('pnpm refused the install')
    expect(seen).toEqual([])
    expect(opened.stream.closed).toBe(true)
    expect(h.fetchUrls).toEqual(['api/plugin-manager/install'])
  })

  it('operator delegates uninstall and setEnabled to the official Plugins page', async () => {
    // Given the narrowed face without uninstall/setEnabled gateway routes
    const { face } = setup()

    // When a legacy consumer calls uninstall or setEnabled
    const uninstallRejects = face.uninstall('p1').catch((error: unknown) => error instanceof Error ? error.message : String(error))
    const setEnabledRejects = face.setEnabled('p1', false).catch((error: unknown) => error instanceof Error ? error.message : String(error))

    // Then both reject with guidance to the official Plugins page and no failures/status method exists
    await expect(uninstallRejects).resolves.toContain('official Plugins page')
    await expect(setEnabledRejects).resolves.toContain('official Plugins page')
    expect('uninstall' in face && 'setEnabled' in face && !('failures' in face) && !('status' in face)).toBe(true)
  })

  it('user listeners stay independent: a throwing one does not block the rest or a failed mutation', async () => {
    // Given one listener throws and another records, and the first POST is refused before a job starts
    let fail = true
    const h = faceHarness({
      onFetch: async (url) => {
        if (url.endsWith('/install')) {
          return fail
            ? new Response(JSON.stringify({ error: 'install failed' }), { status: 500 })
            : new Response(JSON.stringify({ jobId: 'job-1' }), { status: 200 })
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
      },
    })
    const seen: string[] = []
    h.face.onChange(() => { throw new Error('consumer listener failure') })
    h.face.onChange(() => { seen.push('changed') })

    // When an install fails at POST and then a later one succeeds over the stream
    await expect(h.face.install('@scope/p1')).rejects.toThrow('install failed')
    const afterFailure = [...seen]
    fail = false
    const pending = h.face.install('@scope/p1')
    const opened = await h.nextStream()
    opened.stream.push({ phase: 'done', plugin })
    await pending

    // Then the failure did not open a stream or notify and the throwing listener did not stop the sibling
    expect(afterFailure).toEqual([])
    expect(seen).toEqual(['changed'])
    expect(h.opened).toHaveLength(1)
  })

  it('user who unsubscribes stops receiving mutation notifications', async () => {
    // Given a subscribed listener that then unsubscribes
    const h = faceHarness()
    const seen: string[] = []
    const off = h.face.onChange(() => { seen.push('changed') })
    off()

    // When a mutation succeeds afterwards
    const pending = h.face.install('@scope/p1')
    const opened = await h.nextStream()
    opened.stream.push({ phase: 'done', plugin })
    const result = await pending

    // Then no notification arrives while the install still resolves
    expect(seen).toEqual([])
    expect(result).toEqual(plugin)
  })

  it('operator job stream failure rejects once and never polls or reconnects after the deadline', async () => {
    // Given fake timers and an open install job stream
    vi.useFakeTimers()
    const h = faceHarness()
    const pending = h.face.install('@scope/p1').then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    const opened = await h.nextStream()

    // When the stream errors and time advances well past the job deadline
    opened.stream.fail()
    await vi.advanceTimersByTimeAsync(8 * 60_000)

    // Then it settled once with the stream error, closed the stream and issued no further requests
    await expect(pending).resolves.toBe('plugin-manager: gateway job stream closed')
    expect(opened.stream.closed).toBe(true)
    expect(h.fetchUrls).toEqual(['api/plugin-manager/install'])
  })

  it('operator an unsettled job times out once on the bounded deadline and closes the stream', async () => {
    // Given fake timers and an install job whose stream stays silent
    vi.useFakeTimers()
    const h = faceHarness()
    let outcome: string | undefined
    const pending = h.face.install('@scope/p1').then(
      () => { outcome = 'resolved' },
      (error: unknown) => { outcome = error instanceof Error ? error.message : String(error) },
    )
    const opened = await h.nextStream()

    // When time advances to just before and then past the 7-minute bound
    await vi.advanceTimersByTimeAsync(7 * 60_000 - 1)
    const beforeDeadline = outcome
    await vi.advanceTimersByTimeAsync(2)
    await pending

    // Then it was still pending before the bound and rejected with timeout at the bound
    expect(beforeDeadline).toBeUndefined()
    expect(outcome).toBe('plugin-manager: gateway job timed out')
    expect(opened.stream.closed).toBe(true)
    expect(h.fetchUrls).toEqual(['api/plugin-manager/install'])
  })

  it('user official plugin-manager changed events notify face subscribers until disposed', () => {
    // Given a remote $on bridge and a subscribed face listener
    const remoteListeners = new Map<string, () => void>()
    let unsubscribedEvents: string[] = []
    const h = faceHarness({
      onRemoteSubscribe: (event, listener) => {
        remoteListeners.set(event, listener)
        return () => {
          remoteListeners.delete(event)
          unsubscribedEvents = [...unsubscribedEvents, event]
        }
      },
    })
    const seen: string[] = []
    h.face.onChange(() => { seen.push('changed') })

    // When the host emits plugin-manager/changed and then the inner effect disposes
    remoteListeners.get('plugin-manager/changed')?.()
    h.dispose()

    // Then the subscriber was notified once and the remote subscription was released
    expect(seen).toEqual(['changed'])
    expect([...remoteListeners.keys()]).toEqual([])
    expect(unsubscribedEvents).toEqual(['plugin-manager/changed'])
  })
})
