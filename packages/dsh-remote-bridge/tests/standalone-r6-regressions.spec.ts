import { mkdtempSync, readdirSync, lstatSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  StandaloneRelayManager, type StandaloneConnectorHandle, type StandaloneRelayManagerOptions,
} from '../src/host/standalone-relay.ts'
import type { StandaloneJsonResponse } from '../src/host/standalone-tls.ts'
import type { RelayBridgeConnectorOptions, RelayBridgeState } from '../src/host/relay-bridge-connector.ts'
import {
  CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE, FRAME_PACKET_PREFIX, FramePacketAssembler, FramePacketScheduler, encodeFramePackets,
} from '../src/core/frame-packet.ts'
import { MAX_FRAME_BYTES } from '../src/core/envelope.ts'
import { CAP_SESSION_ADMIN } from '../src/core/protocol.ts'
import { makeConnection, requestFrame } from './support/harness.ts'

function alnumNoise(chars: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
  let s = 987654321
  let out = ''
  for (let i = 0; i < chars; i += 1) {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0
    out += alphabet[(s >>> 16) & 63]
  }
  return out
}

const cleanups: Array<() => void> = []
afterEach(() => { while (cleanups.length > 0) cleanups.pop()!(); vi.useRealTimers() })

function removeLeafTree(target: string): void {
  const st = lstatSync(target, { throwIfNoEntry: false })
  if (st === undefined) return
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of readdirSync(target)) removeLeafTree(join(target, entry))
    rmdirSync(target)
    return
  }
  unlinkSync(target)
}

class FakeConn implements StandaloneConnectorHandle {
  state: RelayBridgeState = { state: 'idle' }
  stopped = false
  constructor(readonly opts: RelayBridgeConnectorOptions) {}
  start(): void { this.emit({ state: 'connected', instance: this.opts.id }) }
  stop(): void { this.stopped = true; this.state = { state: 'idle' } }
  emit(s: RelayBridgeState): void { this.state = s; this.opts.onState?.(s) }
}

interface ManagerRig {
  readonly manager: StandaloneRelayManager
  readonly home: string
  readonly connectors: FakeConn[]
  readonly calls: Array<{ origin: string; path: string; body?: Record<string, unknown> }>
  override(c: { origin: string; path: string; body?: Record<string, unknown> }): StandaloneJsonResponse | undefined
  reopen(): StandaloneRelayManager
  readonly stateFile: string
}

function rig(origins: readonly string[], extra: Partial<StandaloneRelayManagerOptions> = {}): ManagerRig {
  const home = mkdtempSync(join(tmpdir(), 'whale-r6-reg-'))
  const connectors: FakeConn[] = []
  const calls: ManagerRig['calls'] = []
  const instances: Record<string, string> = { [origins[0]!]: 'a'.repeat(32) }
  for (const o of origins.slice(1)) instances[o] = 'b'.repeat(32)
  const stateFile = join(home, 'remote-web-ui-standalone', 'default.json')
  const requestJson: NonNullable<StandaloneRelayManagerOptions['requestJson']> = async (req) => {
    const body = req.body === undefined ? undefined : JSON.parse(req.body) as Record<string, unknown>
    calls.push({ origin: req.publicOrigin, path: req.path, ...(body ? { body } : {}) })
    const o = rigObj.override({ origin: req.publicOrigin, path: req.path, ...(body ? { body } : {}) })
    if (o !== undefined) return o
    const inst = instances[req.publicOrigin] ?? 'c'.repeat(32)
    if (req.path === '/healthz') return { ok: true, status: 200, body: { ok: true, relay: 'standalone-v1', instanceId: inst, publicOrigin: req.publicOrigin } }
    if (req.path === '/v1/relay/claim') {
      const routeId = req.publicOrigin.includes('b.example') ? 'B'.repeat(22) : 'A'.repeat(22)
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: inst, publicOrigin: req.publicOrigin, routeId,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          bridge: { endpoint: req.publicOrigin + '/__relay/connector', instance: String(body?.id), credential: 'lease-secret' },
        },
      }
    }
    return { ok: true, status: 200, body: { ok: true } }
  }
  const managerOpts: StandaloneRelayManagerOptions = {
    profile: 'default', home, now: () => Date.now(), requestJson, gatePort: () => 43999,
    attachTimeoutMs: 100, refreshMs: 10_000,
    connectorFactory: (co) => { const c = new FakeConn(co); connectors.push(c); return c },
    ...extra,
  }
  const manager = new StandaloneRelayManager(managerOpts)
  const rigObj: ManagerRig = {
    manager, home, connectors, calls, stateFile,
    override: () => undefined,
    reopen: () => {
      const m = new StandaloneRelayManager({ ...managerOpts, connectorFactory: () => { throw new Error('do not start connectors during conflict reopen check') } })
      cleanups.push(() => m.dispose())
      return m
    },
  }
  cleanups.push(() => { manager.dispose(); removeLeafTree(home) })
  return rigObj
}

function inviteFor(publicOrigin: string, instanceId: string): string {
  return JSON.stringify({ relay: 'standalone-v1', publicOrigin, instanceId, invite: 'I'.repeat(43), expiresAt: Math.floor(Date.now() / 1000) + 600 })
}

describe('R6 lease draft conflict renewal isolation and old release reporting', () => {
  it('user refuses staging B while staged A or foreign pending exists without corrupting persisted file', async () => {
    // Given an attached staged lease A already persisted
    const A = 'wss://a.example.org:8848'
    const B = 'wss://b.example.org:8848'
    const f = rig([A, B])
    const stagedA = await f.manager.stage({ publicOrigin: A, invite: inviteFor(A, 'a'.repeat(32)) })
    expect(stagedA.ok).toBe(true)
    const beforeFile = await import('node:fs').then(m => m.readFileSync(f.stateFile, 'utf8'))
    const callsBefore = f.calls.length
    // When attempting to stage B on top of staged A
    const conflict = await f.manager.stage({ publicOrigin: B, invite: inviteFor(B, 'b'.repeat(32)) })
    const reopened = f.reopen()
    // Then stage rejects draft-conflict, makes zero network calls, keeps staged A intact and file non-corrupt on restart
    expect(conflict.ok).toBe(false)
    expect(conflict.code).toBe('draft-conflict')
    expect(f.calls.length).toBe(callsBefore)
    expect(f.manager.status().staged?.publicOrigin).toBe(A)
    expect(f.manager.status().pending).toBeUndefined()
    expect(reopened.corrupt).toBe(false)
    const afterJson = JSON.parse(await import('node:fs').then(m => m.readFileSync(f.stateFile, 'utf8'))) as Record<string, unknown>
    expect(afterJson.staged !== undefined).toBe(true)
    expect(afterJson.pending).toBeUndefined()
    void beforeFile

    // And cancelling staged A then staging B succeeds cleanly
    await f.manager.cancel()
    const afterCancelStageB = await f.manager.stage({ publicOrigin: B, invite: inviteFor(B, 'b'.repeat(32)) })
    expect(afterCancelStageB.ok).toBe(true)
  })

  it('user refuses stage for a different instance while pending belongs to another instance without overwriting pending', async () => {
    // Given ambiguous claim network failure left pending for A on disk
    const A = 'wss://a.example.org:8848'
    const B = 'wss://b.example.org:8848'
    const f = rig([A, B])
    f.override = (c) => c.path === '/v1/relay/claim' ? { ok: false, status: 0, error: 'network-error' } : undefined
    await f.manager.stage({ publicOrigin: A, invite: inviteFor(A, 'a'.repeat(32)) })
    f.override = () => undefined
    const pendingBefore = f.manager.status().pending
    const claimCountBefore = f.calls.filter(c => c.path === '/v1/relay/claim').length
    // When staging B while A pending exists and reopening persisted file
    const res = await f.manager.stage({ publicOrigin: B, invite: inviteFor(B, 'b'.repeat(32)) })
    const reopened = f.reopen()
    // Then conflict rejected without touching A pending or sending B secrets, and disk file remains valid non-corrupt
    expect(res.code).toBe('draft-conflict')
    expect(f.manager.status().pending?.publicOrigin).toBe(pendingBefore?.publicOrigin)
    expect(f.manager.status().pending?.instanceId).toBe(pendingBefore?.instanceId)
    expect(f.calls.filter(c => c.path === '/v1/relay/claim')).toHaveLength(claimCountBefore)
    expect(reopened.corrupt).toBe(false)
  })

  it('user staged B renewal identity failure or 403 does not halt active A renewal timers or forwarding', async () => {
    // Given active connected A and attached staged B with 10s refresh timers and fake clock
    vi.useFakeTimers({ now: Date.now() })
    const A = 'wss://a.example.org:8848'
    const B = 'wss://b.example.org:8848'
    const f = rig([A, B])
    await f.manager.stage({ publicOrigin: A, invite: inviteFor(A, 'a'.repeat(32)) })
    await f.manager.confirm()
    await f.manager.stage({ publicOrigin: B, invite: inviteFor(B, 'b'.repeat(32)) })
    const bId = String(f.calls.filter(c => c.origin === B && c.path === '/v1/relay/claim').slice(-1)[0]?.body?.id)
    const aCallsInitial = f.calls.filter(c => c.origin === A && c.path === '/v1/relay/claim').length
    // Configure B renewal without invite to fail routeId verification first
    f.override = (c) => {
      if (c.origin !== B || c.path !== '/v1/relay/claim' || c.body?.id !== bId || c.body?.invite !== undefined) return undefined
      return {
        ok: true, status: 200,
        body: {
          mode: 'bridge', instanceId: 'b'.repeat(32), publicOrigin: B, routeId: 'Z'.repeat(22),
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          bridge: { endpoint: B + '/__relay/connector', instance: bId, credential: 'lease-secret' },
        },
      }
    }
    // When 10.2 seconds elapse so staged B refresh fires and fails while A refreshes too
    const flush = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 10; i += 1) await Promise.resolve() }
    await flush(10_200)
    // Then active A remains attached and renewing, staged B stopped its slot
    expect(f.manager.pairFacts()).toMatchObject({ active: true, ready: true, publicOrigin: A, routeId: 'A'.repeat(22) })
    expect(f.manager.status().staged?.attached).toBe(false)
    // Clear B override to also test B 403 path on a re-staged B? Staged B timers were cleared so count A renewals over another 20s
    f.override = (c) => c.origin === B && c.path === '/v1/relay/claim' && c.body?.id === bId && c.body?.invite === undefined
      ? { ok: false, status: 403, error: 'auth-failed' } : undefined
    await flush(20_000)
    const aCallsAfter = f.calls.filter(c => c.origin === A && c.path === '/v1/relay/claim').length
    // Then A performed subsequent renewals (was NOT halted by staged B's failures) and stays ready
    expect(aCallsAfter).toBeGreaterThan(aCallsInitial + 1)
    expect(f.manager.pairFacts().ready).toBe(true)
  })

  it('user confirm switching from active A to B reports released:false and detail when old A release fails', async () => {
    // Given confirmed active A and staged B ready to promote
    const A = 'wss://a.example.org:8848'
    const B = 'wss://b.example.org:8848'
    const f = rig([A, B])
    await f.manager.stage({ publicOrigin: A, invite: inviteFor(A, 'a'.repeat(32)) })
    await f.manager.confirm()
    await f.manager.stage({ publicOrigin: B, invite: inviteFor(B, 'b'.repeat(32)) })
    // Configure release of old A to fail with 500 while B release succeeds
    f.override = c => c.path === '/v1/relay/release' && c.origin === A ? { ok: false, status: 500, error: 'connector-offline' } : undefined
    // When confirming switch to B
    const confirmed = await f.manager.confirm()
    // Then switch succeeded and returned released:false with detail release-unconfirmed
    expect(confirmed.ok).toBe(true)
    expect(confirmed.released).toBe(false)
    expect(confirmed.detail).toBe('release-unconfirmed')
    expect(confirmed.status.provider).toBe('standalone-v1')
    expect(f.manager.pairFacts()).toMatchObject({ active: true, ready: true, publicOrigin: B })

    // And when release succeeds on subsequent switch, confirm returns released:true
    const C = 'wss://a.example.org:8848' // switch back to A as a third switch
    await f.manager.stage({ publicOrigin: A, invite: inviteFor(A, 'a'.repeat(32)) })
    f.override = () => undefined
    const confirmedBack = await f.manager.confirm()
    expect(confirmedBack.ok).toBe(true)
    expect(confirmedBack.released).toBe(true)
    void C
  })
})

describe('R6 scheduler fairness peer budget and connection bounded queues', () => {
  it('operator rotates short-only lanes fairly so continuous interactive short frames cannot starve background shorts', () => {
    // Given manual pump scheduler with continuous interactive short arrivals and finite background shorts
    const tasks: Array<() => void> = []
    const sent: string[] = []
    const scheduler = new FramePacketScheduler({
      send: (p) => { sent.push(p); return true },
      scheduleTask: fn => { tasks.push(fn) },
      encode: text => [text],
      batchSlices: 4,
    })
    // Seed initial background and interactive shorts
    for (let i = 0; i < 20; i += 1) scheduler.push(JSON.stringify({ lane: 'bg', i }), 'background')
    // When running pump steps while also injecting fresh interactive shorts before each step so interactive never empties
    for (let step = 0; step < 30 && tasks.length > 0; step += 1) {
      scheduler.push(JSON.stringify({ lane: 'ui', step }), 'interactive')
      scheduler.push(JSON.stringify({ lane: 'ui', step, extra: true }), 'interactive')
      tasks.shift()!()
    }
    // Then background shorts were emitted repeatedly via independent short cursor instead of starved behind lane 0
    const bgSent = sent.filter(s => JSON.parse(s).lane === 'bg')
    const uiSent = sent.filter(s => JSON.parse(s).lane === 'ui')
    expect(bgSent.length).toBeGreaterThan(5)
    expect(uiSent.length).toBeGreaterThan(5)
    expect(Math.min(bgSent.length, uiSent.length)).toBeGreaterThan(3)
    const bgIndexes = bgSent.map(s => sent.indexOf(s))
    const isSorted = bgIndexes.every((v, i) => i === 0 || v >= bgIndexes[i - 1]!)
    expect(isSorted).toBe(true)
  })

  it('user interleaves only non-pkt short frames while bulk fragmenting so peer unfinished pkt ids <=1 and retained <=10 MiB', () => {
    // Given a large raw multi-slice message, a compressible message that encodes to ONE deflate pkt, and plain short commands
    const tasks: Array<() => void> = []
    const sent: string[] = []
    const bulkRaw = JSON.stringify({ t: 'ev', seq: 1, m: 'x', p: { v: alnumNoise(700_000) } })
    const compressOne = JSON.stringify({ t: 'ev', seq: 2, m: 'x', p: { v: 'ab'.repeat(120_000) } })
    expect(encodeFramePackets(compressOne)[0]?.startsWith(FRAME_PACKET_PREFIX)).toBe(true)
    expect(encodeFramePackets(compressOne)).toHaveLength(1)

    // Peer-side retention simulator measuring peak unfinished ids and retained d characters before completion frees
    const open = new Map<string, { chars: number; got: number }>()
    let maxOpenIds = 0
    let maxRetained = 0
    const peer = new FramePacketAssembler()
    const scheduler = new FramePacketScheduler({
      send: (part) => {
        sent.push(part)
        if (part.startsWith(FRAME_PACKET_PREFIX)) {
          const row = JSON.parse(part) as { id: string; n: number; d: string }
          const entry = open.get(row.id) ?? { chars: 0, got: 0 }
          entry.chars += row.d.length
          entry.got += 1
          open.set(row.id, entry)
          maxOpenIds = Math.max(maxOpenIds, open.size)
          let retained = 0
          for (const e of open.values()) retained += e.chars
          maxRetained = Math.max(maxRetained, retained)
          if (entry.got === row.n) open.delete(row.id)
        }
        expect(peer.accept(part).kind !== 'invalid').toBe(true)
        return true
      },
      scheduleTask: fn => { tasks.push(fn) },
      batchSlices: 2,
    })
    // When starting bulkRaw first so it begins fragmenting, then pushing compressOne and plain shorts mid-bulk
    scheduler.push(bulkRaw, 'events')
    expect(tasks.length).toBe(1)
    tasks.shift()!()
    scheduler.push(compressOne, 'history')
    for (let i = 0; i < 12; i += 1) scheduler.push(JSON.stringify({ t: 'res', id: 500 + i, ok: true, r: { s: i } }), 'interactive')
    let guard = 0
    while (tasks.length > 0 && guard < 1_000) { tasks.shift()!(); guard += 1 }

    // Then peer never saw >1 unfinished pkt id or retained > bulk budget, and compressOne pkt never interleaved inside bulkRaw slices
    expect(maxOpenIds).toBe(1)
    expect(maxRetained).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    expect(peer.pendingCount).toBe(0)
    expect(open.size).toBe(0)
    const pktIds = sent.filter(s => s.startsWith(FRAME_PACKET_PREFIX)).map(s => (JSON.parse(s) as { id: string }).id)
    const multiPkt = sent.find(s => s.startsWith(FRAME_PACKET_PREFIX) && (JSON.parse(s) as { n: number }).n > 1)!
    const bulkId = (JSON.parse(multiPkt) as { id: string }).id
    const bulkIndexes = sent.map((s, idx) => ({ s, idx })).filter(x => x.s.startsWith(FRAME_PACKET_PREFIX) && (JSON.parse(x.s) as { id: string }).id === bulkId).map(x => x.idx)
    const firstBulk = Math.min(...bulkIndexes)
    const lastBulk = Math.max(...bulkIndexes)
    const insideWindowForeignPkt = sent.slice(firstBulk, lastBulk + 1).filter(s => s.startsWith(FRAME_PACKET_PREFIX) && (JSON.parse(s) as { id: string }).id !== bulkId)
    expect(insideWindowForeignPkt).toHaveLength(0)
    expect(encodeFramePackets(bulkRaw).length).toBeGreaterThan(5)
    expect(bulkIndexes.length).toBeGreaterThan(5)
    expect(interleavedPlainShortsCount(sent, bulkId)).toBeGreaterThan(0)
    expect(pktIds.filter(id => id !== bulkId).length).toBe(1)
  })

  it('user tracks queuedOrderedWrites until last slice emitted and resets cleanly', () => {
    // Given scheduler with manual pump
    const tasks: Array<() => void> = []
    const scheduler = new FramePacketScheduler({
      send: () => true, scheduleTask: fn => { tasks.push(fn) },
      encode: text => encodeFramePackets(text, { compress: false }), batchSlices: 2,
    })
    const writeFrame = JSON.stringify({ t: 'res', id: 9, ok: true, r: { body: 'w'.repeat(300_000) } })
    // When pushing an ordered write response and stepping partially then to completion
    expect(scheduler.push(writeFrame, 'events', true)).toBe(true)
    expect(scheduler.queuedOrderedWrites).toBe(1)
    tasks.shift()!()
    expect(scheduler.queuedOrderedWrites).toBe(1)
    scheduler.reset()
    expect(scheduler.queuedOrderedWrites).toBe(0)
    scheduler.push(writeFrame, 'events', true)
    let guard = 0
    while (tasks.length > 0 && guard < 100) { tasks.shift()!(); guard += 1 }
    // Then queuedOrderedWrites returns to 0 after last slice
    expect(scheduler.queuedOrderedWrites).toBe(0)
    expect(scheduler.pendingTasks).toBe(0)
  })

  it('user connection without schedule uses bounded non-pkt queue or exact synchronous legacy writes and counts queued write replies', async () => {
    // Then the assertions verify observable results
    // Given legacy connection without frame.packet and non-standalone packet-only connection
    const legacy = makeConnection({ paired: true })
    const pktOnly = makeConnection({ paired: true })
    await legacy.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [] }))
    await pktOnly.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET] }))
    const legacyBaseline = legacy.transport.sent.length
    // When emitting 5 large events on legacy, every frame is written synchronously without any async queue
    for (let i = 0; i < 5; i += 1) legacy.connection.emit('session.delta', { kind: 'reasoning', text: 'z'.repeat(90_000) })
    expect(legacy.transport.sent.length - legacyBaseline).toBe(5)
    expect(legacy.transport.sent.slice(-5).every(s => !s.startsWith(FRAME_PACKET_PREFIX))).toBe(true)

    // And packet-only non-schedule connection uses bounded FIFO: overflowing the 160-part cap refuses later frames cleanly
    const bigNoise = alnumNoise(700_000)
    const payloadBig = { kind: 'reasoning', text: bigNoise }
    expect(encodeFramePackets(JSON.stringify({ t: 'ev', m: 'x', p: payloadBig })).length).toBeGreaterThan(5)
    let acceptedCount = 0
    let refusedCount = 0
    for (let i = 0; i < 20; i += 1) {
      if (pktOnly.connection.emit('session.delta', payloadBig)) acceptedCount += 1
      else refusedCount += 1
    }
    // Queue accepted far fewer than 30 (160 parts cap) and logged budget exceeded without unbounded queue growth
    expect(refusedCount).toBeGreaterThan(0)
    expect(acceptedCount).toBeLessThan(30)
    expect(pktOnly.logs.some(l => l.includes('packet frame queue budget exceeded'))).toBe(true)

    // And on standalone schedule session a completed gateway write whose response is still queued counts in unconfirmedWrites
    const sched = makeConnection({ paired: true, standaloneProviderActive: () => true })
    await sched.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE, CAP_SESSION_ADMIN] }))
    sched.gateway.handler = async () => ({ ok: true })
    // Fill scheduler with a large bulk event first so subsequent write response stays queued
    sched.connection.emit('session.delta', { kind: 'reasoning', text: alnumNoise(4_000_000) })
    await sched.connection.handleText(requestFrame(42, 'session.pin', { sessionId: 's1' }))
    // Gateway already answered (invocations count 1), response not yet on transport wire, yet unconfirmedWrites is > 0
    expect(sched.gateway.invocations.some(c => c.method === 'pinSession')).toBe(true)
    const wireAsm = new FramePacketAssembler()
    let wireHas42 = false
    for (const rawFrame of sched.transport.sent) { const rr = wireAsm.accept(rawFrame); if (rr.kind === 'frame' && (JSON.parse(rr.text) as { id?: number }).id === 42) wireHas42 = true }
    expect(wireHas42).toBe(false)
    expect(sched.connection.unconfirmedWrites).toBeGreaterThan(0)
    await vi.waitFor(() => { expect(sched.connection.unconfirmedWrites).toBe(0) }, { timeout: 3_000, interval: 10 })
    expect(sched.connection.unconfirmedWrites).toBe(0)
  })
})

function interleavedPlainShortsCount(sent: readonly string[], bulkId: string): number {
  const isBulk = (s: string) => s.startsWith(FRAME_PACKET_PREFIX) && (JSON.parse(s) as { id: string }).id === bulkId
  const indexes = sent.map((s, i) => isBulk(s) ? i : -1).filter(i => i >= 0)
  return sent.slice(indexes[0]!, indexes[indexes.length - 1]! + 1).filter(s => !s.startsWith(FRAME_PACKET_PREFIX)).length
}
