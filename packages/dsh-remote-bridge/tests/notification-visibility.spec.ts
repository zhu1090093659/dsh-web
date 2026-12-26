import { EventEmitter } from 'node:events'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOwnerPeer } from '../src/core/owner-peer.ts'
import {
  PUSH_SESSION_INTERVAL_MS,
  PUSH_STARTUP_QUIET_MS,
  PushNotifier,
  pushSignalKey,
  type PushAddress,
  type PushNotification,
  type PushSender,
} from '../src/core/push.ts'
import {
  applyReadingFrameToMap,
  isSessionViewedInFocusedWindow,
  noteSessionTurnEndInMap,
  turnNumberOfEventFrame,
  type SessionViewState,
} from '../src/core/session-view.ts'
import { TurnEndQuietGate } from '../src/core/turn-end-quiet.ts'
import { ApnsSender, apnsCollapseIdOf, apnsRequestSpec } from '../src/host/apns.ts'
import { SessionFocusTracker } from '../src/host/session-focus.ts'
import { StandingWatchers } from '../src/host/watchers.ts'
import { ControllableStream, FakeGateway, settle } from './support/harness.ts'

const PHONE: PushAddress = { deviceToken: 'aabbccdd', environment: 'sandbox', bundle: 'dev.dsh.Whale' }

interface Sink {
  readonly sent: PushNotification[]
  readonly sender: PushSender
}

function sink(): Sink {
  const sent: PushNotification[] = []
  return {
    sent,
    sender: {
      async send(_target, notification) {
        sent.push(notification)
        return { ok: true, status: 200 }
      },
    },
  }
}

function record(type: string, seq: number, data: unknown): unknown {
  return { type: 'event', event: { type, seq, time: 1000 + seq, data } }
}

const cleanup: Array<() => void> = []
afterEach(() => {
  vi.useRealTimers()
  for (const fn of cleanup.splice(0).reverse()) fn()
})

describe('session view focus state: reading acknowledgement and turn boundaries', () => {
  it('operator treats a session as viewed only after baseline and acknowledgement of the latest completed turn', () => {
    // Given a reading map and frames from sessionStatus.follow
    const map = new Map<string, SessionViewState>()
    // When applying baseline and checking view state across transitions
    applyReadingFrameToMap(map, { type: 'baseline', items: [{ sessionId: 's-1', completedTurn: 3, readTurn: 2, failed: false, manualUnread: true }] })
    const unacked = isSessionViewedInFocusedWindow(map.get('s-1'), true)
    applyReadingFrameToMap(map, { type: 'changed', state: { sessionId: 's-1', completedTurn: 3, readTurn: 3, failed: false, manualUnread: false } })
    const acked = isSessionViewedInFocusedWindow(map.get('s-1'), true)
    // Then unacknowledged completion is not viewed while acknowledged completion is viewed
    expect(unacked).toBe(false)
    expect(acked).toBe(true)
    expect(isSessionViewedInFocusedWindow(map.get('s-1'), false)).toBe(false)
    expect(isSessionViewedInFocusedWindow(undefined, true)).toBe(false)
    expect(isSessionViewedInFocusedWindow({ completedTurn: 0, readTurn: 0 }, true)).toBe(false)
  })

  it('operator tracks a new local turn end before sessionStatus publishes it so stale readTurn never suppresses the new turn', () => {
    // Given session s-1 already acknowledged through turn 1
    const map = new Map<string, SessionViewState>()
    applyReadingFrameToMap(map, { type: 'baseline', items: [{ sessionId: 's-1', completedTurn: 1, readTurn: 1 }] })
    // When turn 2 ends locally via session/event and sessionStatus later publishes completion and ack
    noteSessionTurnEndInMap(map, 's-1', 2)
    const duringNewTurn = isSessionViewedInFocusedWindow(map.get('s-1'), true)
    applyReadingFrameToMap(map, { type: 'baseline', items: [{ sessionId: 's-1', completedTurn: 2, readTurn: 1 }] })
    applyReadingFrameToMap(map, { type: 'changed', state: { sessionId: 's-1', completedTurn: 2, readTurn: 2 } })
    // Then turn 2 is not treated as viewed until its own acknowledgement arrives, and stale baseline cannot rewind turns
    expect(duringNewTurn).toBe(false)
    expect(map.get('s-1')?.completedTurn).toBe(2)
    expect(isSessionViewedInFocusedWindow(map.get('s-1'), true)).toBe(true)
  })

  it('operator extracts turn numbers only from event frames carrying a finite data.turn', () => {
    // Given event frames and non-event shapes
    // When reading turn numbers
    const turn = turnNumberOfEventFrame(record('turn/end', 9, { turn: 4, reason: { kind: 'completed' } }))
    // Then only the numeric data.turn on event frames is returned
    expect(turn).toBe(4)
    expect(turnNumberOfEventFrame({ type: 'snapshot', cursor: 5 })).toBeUndefined()
    expect(turnNumberOfEventFrame(record('turn/end', 10, { turn: '4' }))).toBeUndefined()
  })

  it('operator keeps SessionFocusTracker in sync with sessionStatus.follow and session/event and cleans up on dispose', async () => {
    // Given a fake sessionStatus service and an event bus with one listening listener
    const frameQueue: unknown[] = [{ type: 'baseline', items: [{ sessionId: 's-1', completedTurn: 1, readTurn: 1 }] }]
    const wakes: Array<() => void> = []
    const fakeService = {
      follow(signal: AbortSignal): AsyncIterable<unknown> {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<unknown>> {
                while (frameQueue.length === 0) {
                  if (signal.aborted) return { done: true, value: undefined }
                  await new Promise<void>((resolve) => {
                    wakes.push(resolve)
                    signal.addEventListener('abort', () => { resolve() }, { once: true })
                  })
                }
                return { done: false, value: frameQueue.shift() }
              },
            }
          },
        }
      },
    }
    let sessionListener: ((session: unknown, event: unknown) => void) | undefined
    let offCalled = false
    const ctx = {
      get: (name: string) => (name === 'sessionStatus' ? fakeService : undefined),
      on: (_name: string, listener: (session: unknown, event: unknown) => void) => {
        sessionListener = listener
        return () => { offCalled = true }
      },
    }
    const tracker = new SessionFocusTracker(ctx)
    await settle()
    // When turn 2 completes and is later acknowledged through the follow stream
    sessionListener?.({ id: 's-1' }, { type: 'turn/end', data: { turn: 2 } })
    const duringTurn2 = tracker.isViewed('s-1')
    frameQueue.push({ type: 'changed', state: { sessionId: 's-1', completedTurn: 2, readTurn: 2 } })
    for (const wake of wakes.splice(0)) wake()
    await settle()
    await new Promise<void>(resolve => { setImmediate(resolve) })
    const afterAck = tracker.isViewed('s-1')
    tracker.dispose()
    // Then viewed is false during unacknowledged turn 2, true after ack, and false after dispose with listener detached
    expect(duringTurn2).toBe(false)
    expect(afterAck).toBe(true)
    expect(tracker.isViewed('s-1')).toBe(false)
    expect(offCalled).toBe(true)
  })
})

describe('PushNotifier visibility, startup jitter and duplicate done gates', () => {
  it('user viewing a session in a focused window gets no turn banner for it while other sessions and approvals still notify', async () => {
    // Given a notifier with isViewed marking session viewed-s as focused-viewed
    const clock = { now: 100_000 }
    const out = sink()
    const viewed = new Set(['viewed-s'])
    const push = new PushNotifier({
      targets: () => [PHONE],
      sender: out.sender,
      now: () => clock.now,
      isViewed: id => viewed.has(id),
    })
    // When turn-end and turn-error fire on the viewed session and turn-end on another session, then approvals/questions follow after interval
    push.notify('turn-end', 'viewed-s')
    push.notify('turn-error', 'viewed-s')
    push.notify('turn-end', 'other-s')
    clock.now += PUSH_SESSION_INTERVAL_MS + 1
    push.notify('approval', 'viewed-s')
    await settle()
    // Then the viewed session's banners were dropped without rate-limit stamps, other-s was notified and approval for viewed-s passed
    expect(out.sent.map(n => [n.s, n.st])).toEqual([['other-s', 'turn-end'], ['viewed-s', 'approval']])
  })

  it('operator recovers immediate delivery once focus leaves because visibility suppression books no rate-limit stamps', async () => {
    // Given a notifier whose isViewed answer flips from true to false
    const clock = { now: 50_000 }
    const out = sink()
    let focused = true
    const push = new PushNotifier({
      targets: () => [PHONE],
      sender: out.sender,
      now: () => clock.now,
      isViewed: () => focused,
    })
    // When suppressed while focused and retried at the exact same millisecond after unfocus
    push.notify('turn-end', 's-1')
    focused = false
    push.notify('turn-end', 's-1')
    await settle()
    // Then the second call delivers immediately because no rate window was booked by the suppressed one
    expect(out.sent).toHaveLength(1)
    expect(out.sent[0]?.st).toBe('turn-end')
  })

  it('operator filters turn-end startup jitter inside PUSH_STARTUP_QUIET_MS without swallowing approval or later done alerts', async () => {
    // Given a notifier whose clock starts at boot time with explicit startedAt
    const clock = { now: 10_000 }
    const out = sink()
    const push = new PushNotifier({
      targets: () => [PHONE],
      sender: out.sender,
      now: () => clock.now,
      startedAt: 10_000,
      startupQuietMs: PUSH_STARTUP_QUIET_MS,
    })
    // When done events arrive during startup and an approval arrives alongside, then time passes beyond the startup window
    clock.now += 500
    push.notify('turn-end', 's-boot')
    push.notify('turn-error', 's-boot-2')
    push.notify('approval', 's-ask')
    clock.now = 10_000 + PUSH_STARTUP_QUIET_MS + 1
    push.notify('turn-end', 's-late')
    await settle()
    // Then only startup done alerts were filtered while approval and post-window done were delivered
    expect(out.sent.map(n => [n.s, n.st])).toEqual([['s-ask', 'approval'], ['s-late', 'turn-end']])
  })

  it('operator leaves primitive startup filtering opt-in while PUSH_STARTUP_QUIET_MS names the composition policy', async () => {
    // Given a low-level notifier with no startupQuietMs configured
    const clock = { now: 1_000 }
    const out = sink()
    const push = new PushNotifier({ targets: () => [PHONE], sender: out.sender, now: () => clock.now, startedAt: 1_000 })
    // When a turn ends immediately
    push.notify('turn-end', 's-1')
    await settle()
    // Then primitive sends directly and the composition constant is 20 seconds
    expect(out.sent).toHaveLength(1)
    expect(PUSH_STARTUP_QUIET_MS).toBe(20_000)
  })

  it('operator dedupes repeated done for the same logical turn across windows while admitting distinct turn identities', async () => {
    // Given a notifier with time-window rate limits disabled so identity dedupe is isolated
    const clock = { now: 1_000 }
    const out = sink()
    const push = new PushNotifier({
      targets: () => [PHONE],
      sender: out.sender,
      now: () => clock.now,
      dedupeMs: 0,
      sessionIntervalMs: 0,
    })
    // When the same turn 1 is reported under different event seqs and later turn 2 arrives and repeats
    push.notify('turn-end', 's-1', undefined, { turn: 1, eventSeq: 10 })
    clock.now += 60_000
    push.notify('turn-end', 's-1', undefined, { turn: 1, eventSeq: 11 })
    push.notify('turn-end', 's-1', undefined, { turn: 2, eventSeq: 12 })
    clock.now += 60_000
    push.notify('turn-end', 's-1', undefined, { turn: 2, eventSeq: 13 })
    await settle()
    // Then only one notification per distinct turn was delivered regardless of time gap
    expect(out.sent).toHaveLength(2)
    expect(pushSignalKey('s-1', { turn: 1, eventSeq: 11 })).toBe('turn:s-1:1')
    expect(pushSignalKey('s-1', { eventSeq: 11 })).toBe('seq:s-1:11')
    expect(pushSignalKey('s-1')).toBeUndefined()
  })

  it('operator falls back to eventSeq identity when turn is absent and bounds remembered done signals', async () => {
    // Given a notifier with rate windows off
    const clock = { now: 1_000 }
    const out = sink()
    const push = new PushNotifier({ targets: () => [PHONE], sender: out.sender, now: () => clock.now, dedupeMs: 0, sessionIntervalMs: 0, globalPerMinute: 100_000 })
    // When duplicate eventSeq is repeated and more than 512 distinct turns follow
    push.notify('turn-end', 's-seq', undefined, { eventSeq: 99 })
    push.notify('turn-end', 's-seq', undefined, { eventSeq: 99 })
    for (let turn = 1; turn <= 600; turn += 1) push.notify('turn-end', 's-many-' + turn, undefined, { turn })
    await settle()
    // Then the seq duplicate was dropped once and all 600 distinct turns flowed without throwing
    expect(out.sent.filter(n => n.s === 's-seq')).toHaveLength(1)
    expect(out.sent).toHaveLength(601)
  })

  it('operator fails toward delivering when isViewed throws instead of dropping a notification on tracker faults', async () => {
    // Given an isViewed hook that throws
    const clock = { now: 100_000 }
    const out = sink()
    const push = new PushNotifier({ targets: () => [PHONE], sender: out.sender, now: () => clock.now, isViewed: () => { throw new Error('tracker down') } })
    // When notifying
    push.notify('turn-end', 's-1')
    await settle()
    // Then the notification is still delivered
    expect(out.sent).toHaveLength(1)
  })
})

describe('quiet gate and standing watcher integration', () => {
  it('user gets no push from TurnEndQuietGate when viewing the session once quiet, and gets one push otherwise', async () => {
    // Given a quiet gate over a PushNotifier with controllable visibility and fake timers
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = { now: 1_000_000 }
    const out = sink()
    let viewed = true
    const push = new PushNotifier({ targets: () => [PHONE], sender: out.sender, now: () => clock.now, isViewed: () => viewed })
    const gate = new TurnEndQuietGate({ push, probe: async () => ({ quiet: true }), now: () => clock.now, intervalMs: 1_000 })
    // When a viewed session ends and later an unviewed session ends
    gate.noteTurnEnd('s-view', 'completed', { turn: 1 })
    clock.now += 1_000
    vi.advanceTimersByTime(1_000)
    await settle()
    viewed = false
    gate.noteTurnEnd('s-unseen', 'completed', { turn: 1 })
    clock.now += 1_000
    vi.advanceTimersByTime(1_000)
    await settle()
    gate.dispose()
    // Then the viewed session delivered no push and the unviewed session delivered one
    expect(out.sent.map(n => n.s)).toEqual(['s-unseen'])
  })

  it('operator ignores sync and replayed turn/end frames in StandingWatchers and announces live turn/end with metadata once', async () => {
    // Given a standing watcher whose follow baseline cursor is 100
    const clock = { now: 100_000 }
    const out = sink()
    const push = new PushNotifier({ targets: () => [PHONE], sender: out.sender, now: () => clock.now, dedupeMs: 0, sessionIntervalMs: 0 })
    const gateway = new FakeGateway()
    const streams: ControllableStream[] = []
    gateway.follow = (call) => {
      const stream = new ControllableStream()
      streams.push(stream)
      return stream.attach(call.signal).iterable()
    }
    const watchers = new StandingWatchers({
      gateway,
      peer: createOwnerPeer(new Context()),
      sessions: () => ['s-1'],
      push,
      log: () => undefined,
    })
    watchers.sync()
    streams[0]?.push({ type: 'snapshot', header: {}, cursor: 100, hasMore: false, projections: {}, records: [] })
    // When sync, replayed (seq <= 100) and live turn/end frames arrive
    streams[0]?.push({ ...record('turn/end', 50, { turn: 1, reason: { kind: 'completed' } }) as Record<string, unknown>, sync: true })
    streams[0]?.push(record('turn/end', 99, { turn: 1, reason: { kind: 'completed' } }))
    streams[0]?.push(record('turn/end', 101, { turn: 2, reason: { kind: 'completed' } }))
    streams[0]?.push(record('turn/end', 102, { turn: 2, reason: { kind: 'completed' } }))
    await settle()
    await new Promise<void>(resolve => { setImmediate(resolve) })
    watchers.dispose()
    // Then only live turn 2 announced once (turn 2's two seqs deduped by turn identity)
    expect(out.sent).toHaveLength(1)
    expect(out.sent[0]?.st).toBe('turn-end')
  })
})

describe('APNs collapse-id for repeated done notifications', () => {
  it('operator derives stable 64-byte-bounded collapse ids per event kind and session and sends them on APNs requests', async () => {
    // Given two notifications for same and different sessions
    const n1 = { s: 's-1', st: 'turn-end' as const }
    const n2 = { s: 's-1', st: 'turn-error' as const }
    const id1 = apnsCollapseIdOf(n1)
    // When specs and real ApnsSender HTTP/2 request headers are built
    const specDefault = apnsRequestSpec(PHONE, 'jwt', n1)
    const specLegacy = apnsRequestSpec(PHONE, 'jwt')
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const dir = mkdtempSync(join(tmpdir(), 'apns-collapse-test-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const keyFile = join(dir, 'key.p8')
    writeFileSync(keyFile, pair.privateKey.export({ format: 'pem', type: 'pkcs8' }) as Buffer)
    const sentHeaders: Record<string, string>[] = []
    const connect = () => {
      const session = Object.assign(new EventEmitter(), {
        close: (): void => undefined,
        request(headers: Record<string, string>) {
          sentHeaders.push(headers)
          const stream = Object.assign(new EventEmitter(), {
            setEncoding: (): void => undefined,
            end: (): void => {
              queueMicrotask(() => {
                stream.emit('response', { ':status': 200 })
                stream.emit('end')
              })
            },
          })
          return stream
        },
      })
      return session
    }
    const apns = new ApnsSender({ config: { keyFile, keyId: 'ABC123DEFG', teamId: 'TEAM123456' }, connect: connect as unknown as ConstructorParameters<typeof ApnsSender>[0]['connect'] })
    const result = await apns.send(PHONE, { aps: { alert: { title: 'DSH' }, sound: 'default' }, s: 's-1', st: 'turn-end', url: 'whale://session/s-1' })
    // Then collapse ids are deterministic per (st, s), distinct across kind, <= 64 bytes, and sent by ApnsSender
    expect(id1).toBe(apnsCollapseIdOf({ s: 's-1', st: 'turn-end' }))
    expect(id1 === apnsCollapseIdOf(n2)).toBe(false)
    expect(id1 === apnsCollapseIdOf({ s: 's-2', st: 'turn-end' })).toBe(false)
    expect(Buffer.byteLength(id1, 'utf8')).toBeLessThanOrEqual(64)
    expect(specDefault.headers['apns-collapse-id']).toBe(id1)
    expect('apns-collapse-id' in specLegacy.headers).toBe(false)
    expect(result.ok).toBe(true)
    expect(sentHeaders[0]?.['apns-collapse-id']).toBe(id1)
  })
})
