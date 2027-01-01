import { Context } from '@deepseek-ai/cordis'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetDegradedForTest, listDegraded } from '../src/degraded.ts'
import { apply, _resetDegradedRouteForTest } from '../src/shell.ts'

const ASYNC_THROWING_ROW = fileURLToPath(new URL('./fixtures/async-throwing-row.ts', import.meta.url))
const DEFERRED_THROWING_ROW = fileURLToPath(new URL('./fixtures/deferred-throwing-row.ts', import.meta.url))
const OWNED_LOCK_REASON = 'task-board ledger is already owned by process 4242'

function resetAll(): void {
  _resetDegradedRouteForTest()
  _resetDegradedForTest()
}

function liveHost(): { root: Context; routes: Map<string, (req: unknown, res: unknown) => Promise<void> | void> } {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void> | void>()
  const root = new Context()
  root.provide('webServer', {
    register(route: { path: string; handler: (req: unknown, res: unknown) => Promise<void> | void }) {
      routes.set(route.path, route.handler)
      return () => { routes.delete(route.path) }
    },
  } as never)
  return { root, routes }
}

async function drainMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 32; turn += 1) await Promise.resolve()
}

function fakeRes() {
  const res = {
    status: undefined as number | undefined,
    body: undefined as string | undefined,
    writeHead(status: number) { res.status = status },
    end(body: string) { res.body = body },
  }
  return res
}

describe('a family row that fails asynchronously during apply is recorded as degraded (#1850)', () => {
  beforeEach(resetAll)
  afterEach(resetAll)

  it('operator whose plugin rejects after an await still sees the row and its reason in the ledger', async () => {
    // Given a live host whose family row mounts a plugin that awaits, then fails
    // (the second-DSH-instance shape: the ledger lock belongs to the other process)
    vi.spyOn(console, 'error').mockImplementation(() => {}) // test-standards-allow: console is the shell's own log sink, not a collaborator; this case asserts the ledger and the health payload
    const { root, routes } = liveHost()

    // When the row applies and the plugin body rejects
    await root.plugin(apply as never, { plugin: ASYNC_THROWING_ROW } as never)

    // Then the ledger names the failure…
    const [record] = listDegraded()
    expect(record.plugin).toBe(ASYNC_THROWING_ROW)
    expect(record.stage).toBe('start')
    expect(record.reason).toBe(OWNED_LOCK_REASON)
    const handler = routes.get('/api/dsh-web-all/degraded')
    expect(typeof handler).toBe('function')
    const res = fakeRes()
    await handler?.({ socket: { remoteAddress: '127.0.0.1' } }, res)
    expect(res.status).toBe(200)
    const payload = JSON.parse(res.body ?? '{}') as { ok: boolean; degraded: Array<{ plugin: string; reason: string }> }
    expect(payload.ok).toBe(true)
    expect(payload.degraded).toEqual([
      expect.objectContaining({ plugin: ASYNC_THROWING_ROW, stage: 'start', reason: OWNED_LOCK_REASON }),
    ])
    vi.mocked(console.error).mockRestore()
  })

  it('operator whose deferred plugin throws when its injected service appears sees it in the ledger', async () => {
    // Given a live host whose family row names a plugin that INJECTS a service
    // (every real family plugin does: the task board injects systemPrompt,
    // typertGateway, workspaceRegistry, webServer, agents and commands), so
    // cordis defers its apply until that service exists and the shell's mount
    // call returns on a fiber that is still PENDING — long before the failure
    vi.spyOn(console, 'error').mockImplementation(() => {}) // test-standards-allow: console is the shell's own log sink, not a collaborator; this case asserts the ledger
    const { root } = liveHost()
    await root.plugin(apply as never, { plugin: DEFERRED_THROWING_ROW } as never)
    expect(listDegraded()).toEqual([])

    // When the injected service finally appears and the deferred apply throws
    root.provide('lateSvc', {} as never)
    await drainMicrotasks()

    // Then the row is recorded with its reason, not silently lost
    expect(listDegraded()).toEqual([
      expect.objectContaining({ plugin: DEFERRED_THROWING_ROW, stage: 'start', reason: OWNED_LOCK_REASON }),
    ])
    vi.mocked(console.error).mockRestore()
  })

  it('operator sees Cordis 4.3.1 settle() snapshots recorded, cleared on ACTIVE recovery, and cross-copy FiberError ignored', async () => {
    // Given a host fiber exposing settle() + snapshot without await()
    vi.spyOn(console, 'error').mockImplementation(() => {}) // test-standards-allow: console is the shell's own log sink, not a collaborator
    const { root } = liveHost()
    const failedReason = new Error('transient config error')
    let nextSnapshot: { state: number; reason?: unknown; inject?: string[] } = { state: 0, inject: ['late'] }
    const fiberProto = {
      get snapshot() { return nextSnapshot },
      settle: () => Promise.resolve(nextSnapshot),
    }
    const mountedFiber = Object.assign(Object.create(fiberProto), {
      dispose: async () => undefined,
    })

    // Simulate ctx.use returning a 4.3.1 fiber directly for the nested row.
    const originalUse = (root as unknown as { use: (plugin: unknown, ...args: unknown[]) => unknown }).use
    const originalUseBound = originalUse.bind(root)
    const interceptNested = (nested: unknown): void => {
      ;(root as unknown as { use: unknown }).use = (plugin: unknown, ...args: unknown[]) => {
        const isFixtureRow = plugin !== null && typeof plugin === 'object'
          && Array.isArray((plugin as { inject?: unknown }).inject)
          && (plugin as { inject: unknown[] }).inject.includes('lateSvc')
        if (!isFixtureRow) return originalUseBound(plugin, ...args)
        return typeof nested === 'function' ? (nested as () => unknown)() : nested
      }
    }
    interceptNested(mountedFiber)
    try {
      // When the plugin mounts PENDING
      await root.plugin(apply as never, { plugin: DEFERRED_THROWING_ROW } as never)
      // Then the ledger remains empty
      expect(listDegraded()).toEqual([])

      // When internal/status reports FAILED snapshot, the ledger records it synchronously
      nextSnapshot = { state: 3, reason: failedReason }
      root.emit('internal/status', mountedFiber)
      expect(listDegraded()).toEqual([
        expect.objectContaining({ plugin: DEFERRED_THROWING_ROW, stage: 'start', reason: 'transient config error' }),
      ])

      // When the fiber recovers to ACTIVE, the ledger clears the stale failure
      nextSnapshot = { state: 2 }
      root.emit('internal/status', mountedFiber)
      expect(listDegraded()).toEqual([])

      // When a cross-copy Symbol.for('FiberError') rejects at mount, the ledger stays clean
      const brand = Symbol.for('FiberError')
      for (const code of ['NOT_LIVE', 'DISPOSED', 'PENDING']) {
        const fiberError = Object.assign(new Error(code), { code, [brand]: true })
        interceptNested(() => { throw fiberError })
        await root.plugin(apply as never, { plugin: DEFERRED_THROWING_ROW } as never)
      }
      expect(listDegraded()).toEqual([])

      // When a plain business error rejects with a code, the ledger still records it
      interceptNested(() => { throw Object.assign(new Error('real failure'), { code: 'EBUSY' }) })
      await root.plugin(apply as never, { plugin: DEFERRED_THROWING_ROW } as never)
      expect(listDegraded()).toEqual([
        expect.objectContaining({ plugin: DEFERRED_THROWING_ROW, stage: 'start', reason: 'real failure' }),
      ])
    } finally {
      ;(root as unknown as { use?: unknown }).use = originalUse
      vi.mocked(console.error).mockRestore()
    }
  })
})
