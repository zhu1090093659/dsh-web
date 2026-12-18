/**
 * Invariant register proofs for SSH pool sweeping, retry policy, lifecycle and
 * tunnel teardown. Fake collaborators are plain objects: no module patching.
 */
import { describe, expect, it } from 'vitest'
import type { Socket } from 'node:net'
import type { Server as NetServer } from 'node:net'
import {
  DEFAULTS,
  acquire,
  disposeRecord,
  invalidateAlias,
  markPoolDisposed,
  sweepPool,
  withClient,
  type EngineOptions,
  type PoolEngine,
  type PoolRecord,
} from '../src/engine/connection-pool.ts'
import { startTunnel, stopTunnel, type TunnelEngine, type TunnelRecord } from '../src/engine/tunnel.ts'

interface FakeRecord {
  record: PoolRecord
  ended: { count: number }
}

function makeRecord(fields: Partial<PoolRecord> = {}): FakeRecord {
  const ended = { count: 0 }
  const client = { end: () => { ended.count += 1 } } as unknown as PoolRecord['client']
  const record: PoolRecord = {
    client,
    hops: [],
    idleAt: Date.now(),
    pinned: false,
    broken: false,
    inFlight: 0,
    ...fields,
  }
  return { record, ended }
}

function makeEngine(opts: Partial<EngineOptions> = {}): { engine: PoolEngine; pool: Map<string, PoolRecord>; acquireQueue: Map<string, Promise<PoolRecord>> } {
  const pool = new Map<string, PoolRecord>()
  const acquireQueue = new Map<string, Promise<PoolRecord>>()
  const engine = {
    store: {},
    opts: { ...DEFAULTS, ...opts },
    pool,
    acquireQueue,
  } as unknown as PoolEngine
  return { engine, pool, acquireQueue }
}

describe('pool sweep invariants', () => {
  it('operator sweeping idle connections disposes exactly the unpinned idle records past the cutoff', () => {
    // Given every combination of pinned, in-flight and idle-at age
    const cases: Array<{ pinned: boolean; inFlight: number; expired: boolean }> = []
    for (const pinned of [false, true]) {
      for (const inFlight of [0, 1, 2]) {
        for (const expired of [false, true]) cases.push({ pinned, inFlight, expired })
      }
    }

    // When the pool is swept for each state with a one-second idle window
    for (const state of cases) {
      const { engine, pool } = makeEngine({ idleTimeoutMs: 1000 })
      const expiredAt = Date.now() - 10_000
      const freshAt = Date.now() + 60_000
      const target = makeRecord({ pinned: state.pinned, inFlight: state.inFlight, idleAt: state.expired ? expiredAt : freshAt })
      const bystander = makeRecord({ pinned: false, inFlight: 0, idleAt: freshAt })
      pool.set('h', target.record)
      pool.set('b', bystander.record)

      sweepPool(engine)

      // Then only the unpinned, unbusy, expired record is disposed and ended
      const expectedDisposed = !state.pinned && state.inFlight === 0 && state.expired
      expect(pool.has('h')).toBe(!expectedDisposed)
      expect(target.ended.count).toBe(expectedDisposed ? 1 : 0)
      expect(pool.get('b')).toBe(bystander.record)
      expect(bystander.ended.count).toBe(0)
    }
  })
})

describe('pool ownership invariants', () => {
  it('operator disposing a record that lost its alias leaves both the pool and that record untouched', () => {
    // Given a pool slot already owned by a newer record
    const { engine, pool } = makeEngine()
    const older = makeRecord()
    const newer = makeRecord()
    pool.set('h', newer.record)

    // When the stale record is disposed and then the current one is disposed
    disposeRecord(engine, 'h', older.record)
    const afterStale = { poolHas: pool.has('h'), olderEnded: older.ended.count, newerEnded: newer.ended.count }
    disposeRecord(engine, 'h', newer.record)
    const afterCurrent = { poolHas: pool.has('h'), olderEnded: older.ended.count, newerEnded: newer.ended.count }

    // Then the stale disposal is a no-op and only the current owner is torn down
    expect(afterStale).toEqual({ poolHas: true, olderEnded: 0, newerEnded: 0 })
    expect(afterCurrent).toEqual({ poolHas: false, olderEnded: 0, newerEnded: 1 })
  })
})

describe('pool lifecycle invariants', () => {
  it('operator sharing one in-flight acquire gets the pending promise instead of starting a second connect', async () => {
    // Given an alias with an acquire already in flight and a store that would throw if consulted
    const { engine, acquireQueue } = makeEngine()
    ;(engine as unknown as { store: { find: () => never } }).store = {
      find: () => { throw new Error('store must not be consulted') },
    }
    const pending = makeRecord()
    const promise = Promise.resolve(pending.record)
    acquireQueue.set('h', promise)

    // When two acquires for the same alias run concurrently
    const [first, second] = await Promise.all([acquire(engine, 'h'), acquire(engine, 'h')])

    // Then both receive the same pending record and no new connect reached the store
    expect(first).toBe(pending.record)
    expect(second).toBe(pending.record)
  })

  it('operator acquiring after the pool is marked disposed or after an alias invalidation is refused or requeued', async () => {
    // Given a disposed engine and an engine whose alias entry is invalidated
    const disposedEngine = makeEngine().engine
    markPoolDisposed(disposedEngine)
    const invalidated = makeEngine()
    const record = makeRecord()
    invalidated.acquireQueue.set('h', Promise.resolve(record.record))

    // When acquire runs on the disposed engine and invalidateAlias runs on the other
    const disposedVerdict = await acquire(disposedEngine, 'h').then(() => 'resolved', (error: Error) => error.message)
    invalidateAlias(invalidated.engine, 'h')

    // Then disposal refuses new work and invalidation drops the pending acquire
    expect(disposedVerdict).toBe('ssh engine has been disposed')
    expect(invalidated.acquireQueue.has('h')).toBe(false)
  })
})

describe('withClient retry invariants', () => {
  function model(initial: FakeRecord, replacements: FakeRecord[]) {
    const { engine, pool } = makeEngine()
    pool.set('h', initial.record)
    let next = 0
    const queue = {
      get: (): Promise<PoolRecord> | undefined => {
        const item = replacements[next]
        if (item === undefined) return undefined
        next += 1
        return Promise.resolve(item.record)
      },
      set: () => queue,
      delete: () => true,
      clear: () => undefined,
    }
    ;(engine as unknown as { acquireQueue: unknown }).acquireQueue = queue
    const byClient = new Map<PoolRecord['client'], FakeRecord>()
    for (const item of [initial, ...replacements]) byClient.set(item.record.client, item)
    return { engine, pool, byClient, queue }
  }

  it('operator seeing a non-broken failure gets it propagated without a reconnect or a second attempt', async () => {
    // Given a healthy pooled record whose command fails
    const first = makeRecord()
    const replacement = makeRecord()
    const { engine, pool, byClient } = model(first, [replacement])
    const calls: Array<PoolRecord['client']> = []
    const run = withClient(engine, 'h', async (client) => {
      calls.push(client)
      expect(byClient.get(client)?.record.broken).toBe(false)
      throw new Error('remote command failed')
    })

    // When the command rejects
    const message = await run.then(() => 'resolved', (error: Error) => error.message)

    // Then the failure is returned as-is, no retry ran, and the pooled record survives with inFlight reset
    expect(message).toBe('remote command failed')
    expect(calls).toHaveLength(1)
    expect(pool.get('h')).toBe(first.record)
    expect(first.record.inFlight).toBe(0)
    expect(first.ended.count).toBe(0)
  })

  it('operator losing a broken link mid-flight gets reconnected to a fresh record and succeeds on the retry', async () => {
    // Given a pooled record that reports a broken link while its command fails
    const first = makeRecord()
    const second = makeRecord()
    const { engine, pool, byClient } = model(first, [second])
    const calls: Array<PoolRecord['client']> = []
    // When the command runs through withClient
    const result = await withClient(engine, 'h', async (client) => {
      calls.push(client)
      const record = byClient.get(client)!.record
      if (record === first.record) {
        record.broken = true
        throw new Error('channel closed')
      }
      return 'recovered'
    })

    // Then the first record was disposed and ended, and the second attempt used the replacement
    expect(result).toBe('recovered')
    expect(calls).toEqual([first.record.client, second.record.client])
    expect(first.ended.count).toBe(1)
    expect(pool.has('h')).toBe(false)
    expect(first.record.inFlight).toBe(0)
    expect(second.record.inFlight).toBe(0)
  })

  it('operator retrying broken links gets at most attempts invocations and reports the last error', async () => {
    // Given three fresh records that all break and fail

    // When each attempts setting runs against the records
    const verdicts: Array<{ attempts: number | undefined; calls: number; message: string; ended: number }> = []
    for (const attempts of [1, 2, 3, undefined]) {
      const records = [makeRecord(), makeRecord(), makeRecord()]
      const { engine, byClient } = model(records[0]!, records.slice(1))
      const calls: Array<PoolRecord['client']> = []
      const message = await withClient(engine, 'h', async (client) => {
        calls.push(client)
        const record = byClient.get(client)!.record
        record.broken = true
        throw new Error('lost-' + String(calls.length))
      }, attempts).then(() => 'resolved', (error: Error) => error.message)
      verdicts.push({ attempts, calls: calls.length, message, ended: records[0]!.ended.count })
    }

    // Then the default cap is three and every run stops at its cap reporting the last failure
    expect(verdicts).toEqual([
      { attempts: 1, calls: 1, message: 'lost-1', ended: 1 },
      { attempts: 2, calls: 2, message: 'lost-2', ended: 1 },
      { attempts: 3, calls: 3, message: 'lost-3', ended: 1 },
      { attempts: undefined, calls: 3, message: 'lost-3', ended: 1 },
    ])
  })

  it('operator cancelling before or during a command gets cancellation without any reconnect or replay', async () => {
    // Given a pre-aborted signal and a signal aborted while a broken command is in flight
    const first = makeRecord()
    const second = makeRecord()
    const before = model(first, [second])

    // When each cancellation arrives
    const preAborted = new AbortController()
    preAborted.abort()
    const beforeCalls: Array<PoolRecord['client']> = []
    const beforeMessage = await withClient(before.engine, 'h', async (client) => {
      beforeCalls.push(client)
      return 'unexpected'
    }, undefined, preAborted.signal).then(() => 'resolved', (error: Error) => error.message)

    const during = model(makeRecord(), [second])
    const controller = new AbortController()
    const duringCalls: Array<PoolRecord['client']> = []
    const duringMessage = await withClient(during.engine, 'h', async (client) => {
      duringCalls.push(client)
      const record = during.byClient.get(client)!.record
      record.broken = true
      controller.abort()
      throw new Error('stopped by caller')
    }, undefined, controller.signal).then(() => 'resolved', (error: Error) => error.message)

    // Then neither path retried, and cancellation kept the broken record in the pool instead of reconnecting
    expect(beforeCalls).toHaveLength(0)
    expect(beforeMessage).toBe('command cancelled by the caller')
    expect(duringCalls).toHaveLength(1)
    expect(duringMessage).toBe('stopped by caller')
    expect(during.pool.size).toBe(1)
  })
})

describe('tunnel teardown invariants', () => {
  interface Harness {
    engine: TunnelEngine
    pool: Map<string, PoolRecord>
    tunnels: Map<string, TunnelRecord>
  }

  function makeTunnelEngine(): Harness {
    const pool = new Map<string, PoolRecord>()
    const tunnels = new Map<string, TunnelRecord>()
    const engine = {
      store: {},
      opts: { ...DEFAULTS },
      pool,
      acquireQueue: new Map(),
      tunnels,
      nextTunnelId: 1,
    } as unknown as TunnelEngine
    return { engine, pool, tunnels }
  }

  function addTunnel(harness: Harness, id: string, alias: string, record: PoolRecord) {
    const stats = { detached: 0, serverClosed: 0, destroyed: 0 }
    const socket = { destroy: () => { stats.destroyed += 1 } } as unknown as Socket
    const server = { close: () => { stats.serverClosed += 1 } } as unknown as NetServer
    const tunnel: TunnelRecord = {
      info: { id, alias, localPort: 0, remoteHost: '127.0.0.1', remotePort: 22, state: 'forwarding', startedAt: 1 },
      server,
      alias,
      record,
      sockets: new Set<Socket>([socket]),
      detachLink: () => { stats.detached += 1 },
    }
    harness.tunnels.set(id, tunnel)
    return { tunnel, stats }
  }

  it('operator stopping one tunnel releases the pinned record exactly when it is the last owner and not busy', () => {
    // Given every combination of sharing, pool ownership, broken state and in-flight work
    const cases: Array<{ shared: boolean; poolState: 'same' | 'other' | 'none'; broken: boolean; inFlight: number }> = []
    for (const shared of [false, true]) {
      for (const poolState of ['same', 'other', 'none'] as const) {
        for (const broken of [false, true]) {
          for (const inFlight of [0, 1]) cases.push({ shared, poolState, broken, inFlight })
        }
      }
    }

    // When the target tunnel is stopped in each state
    for (const state of cases) {
      const harness = makeTunnelEngine()
      const target = makeRecord({ broken: state.broken, inFlight: state.inFlight, pinned: true, idleAt: 0 })
      const other = makeRecord({ pinned: false })
      if (state.poolState === 'same') harness.pool.set('h', target.record)
      if (state.poolState === 'other') harness.pool.set('h', other.record)
      const first = addTunnel(harness, 'tun-1', 'h', target.record)
      if (state.shared) addTunnel(harness, 'tun-2', 'h', target.record)

      const stopped = stopTunnel(harness.engine, 'tun-1')

      // Then the listener, detach hook and sockets are retired, and the record is handled per the ownership rules
      expect(stopped).toBe(true)
      expect(harness.tunnels.has('tun-1')).toBe(false)
      expect(harness.tunnels.has('tun-2')).toBe(state.shared)
      expect(first.stats).toEqual({ detached: 1, serverClosed: 1, destroyed: 1 })
      expect(first.tunnel.sockets.size).toBe(0)
      const keptUnpinned = !state.shared && state.poolState === 'same' && !state.broken && state.inFlight > 0
      if (state.shared) {
        expect(target.record.pinned).toBe(true)
        expect(target.ended.count).toBe(0)
      } else if (keptUnpinned) {
        expect(target.record.pinned).toBe(false)
        expect(harness.pool.get('h')).toBe(target.record)
        expect(target.record.idleAt).toBeGreaterThan(0)
        expect(target.ended.count).toBe(0)
      } else {
        expect(target.ended.count).toBe(1)
        expect(harness.pool.get('h') === target.record).toBe(false)
      }
      if (state.poolState === 'other') {
        expect(harness.pool.get('h')).toBe(other.record)
        expect(other.ended.count).toBe(0)
      }
    }
  })

  it('operator starting a tunnel with an out-of-range port gets the port refusal before any store lookup', async () => {
    // Given a tunnel engine with a store that must not be consulted
    const harness = makeTunnelEngine()
    ;(harness.engine as unknown as { store: { find: () => never } }).store = {
      find: () => { throw new Error('store must not be consulted') },
    }
    const invalidPorts: unknown[] = [0, -1, 1.5, 65536, Number.NaN, Number.POSITIVE_INFINITY]

    // When each invalid remote port and local port is handed to startTunnel
    const remoteVerdicts = await Promise.all(invalidPorts.map(port =>
      startTunnel(harness.engine, 'h', { remotePort: port as number }).then(() => 'resolved', (error: Error) => error.message)))
    const localVerdicts = await Promise.all(invalidPorts.map(port =>
      startTunnel(harness.engine, 'h', { remotePort: 22, localPort: port as number }).then(() => 'resolved', (error: Error) => error.message)))

    // Then every invalid port is refused by validation and no tunnel id or registry entry was created
    expect(remoteVerdicts).toEqual(invalidPorts.map(() => 'remotePort must be an integer in 1..65535'))
    expect(localVerdicts).toEqual(invalidPorts.map(() => 'localPort must be an integer in 1..65535'))
    expect(harness.engine.nextTunnelId).toBe(1)
    expect(harness.tunnels.size).toBe(0)
  })
})
