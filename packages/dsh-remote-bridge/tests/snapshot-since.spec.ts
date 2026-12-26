import { describe, expect, it } from 'vitest'
import { MAX_FRAME_BYTES } from '../src/core/envelope.ts'
import type { LiveActivityNotifier } from '../src/core/liveactivity.ts'
import type { PushEvent, PushNotifier } from '../src/core/push.ts'
import { ControllableStream, answerOf, makeConnection, requestFrame, settle, type ConnectionHarness } from './support/harness.ts'

function record(type: string, seq: number, time: number, data: unknown): unknown {
  return { type: 'event', event: { type, seq, time, data } }
}

interface WireEntry {
  readonly seq: number
  readonly type: string
  readonly data: unknown
}

interface WireTurn {
  readonly seq: number
  readonly time: number
  readonly endSeq: number
  readonly endTime: number
  readonly reason: string
  readonly entries: WireEntry[]
}

interface SnapshotAnswer {
  readonly turns: WireTurn[]
  readonly lastSeq: number
  readonly hasMore?: boolean
  readonly mode?: string
  readonly reset?: boolean
}

const SINCE = 'session.snapshot.since.v1'
const TRIM = 'session.snapshot.trim.v1'

async function greet(harness: ConnectionHarness, capabilities: readonly string[]): Promise<void> {
  await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: capabilities }))
}

async function openSession(harness: ConnectionHarness, id: number, records: unknown[], cursor: number, payload: Record<string, unknown> = {}): Promise<void> {
  const follow = new ControllableStream()
  harness.gateway.follow = call => follow.attach(call.signal).iterable()
  const pending = harness.connection.handleText(requestFrame(id, 'session.snapshot', { sessionId: 's-1', ...payload }))
  follow.push({ type: 'snapshot', header: {}, cursor, hasMore: false, projections: {}, records })
  await pending
}

function snapshotOf(harness: ConnectionHarness, id: number): SnapshotAnswer {
  return answerOf(harness, id).r as SnapshotAnswer
}

function rawBytesOf(harness: ConnectionHarness, id: number): number {
  const text = harness.transport.sent.find(entry => {
    const frame = JSON.parse(entry) as { t?: string; id?: number }
    return frame.t === 'res' && frame.id === id
  })
  if (text === undefined) throw new Error(`no response for request ${id}`)
  return Buffer.byteLength(text, 'utf8')
}

function seqsOf(turns: readonly WireTurn[]): number[] {
  return turns.flatMap(turn => turn.entries.map(entry => entry.seq))
}

function entryOf(turns: readonly WireTurn[], seq: number): WireEntry | undefined {
  for (const turn of turns) {
    for (const entry of turn.entries) if (entry.seq === seq) return entry
  }
  return undefined
}

const PROMPT_TEXT = 'The follow stream dropped its opening frame again on the relay. Can you find out why the bridge does not reopen the subscription?'
const ANSWER_TEXT = 'The opening frame is the subscription baseline, so a dropped frame leaves the connection with no window at all. '.repeat(120)
const TOOL_OUTPUT = 'Test Files  41 passed (41)\n     Tests  375 passed (375)\n  Duration  18.42s\n'.repeat(120)

const TURN_ENTRIES = 8

function turnFrom(base: number, turn: number): unknown[] {
  const time = 1_760_000_000_000 + base * 1000
  return [
    record('turn/start', base, time, { turn }),
    record('request/header', base + 1, time, { turn, step: 0, model: 'deepseek-chat', stream: true }),
    record('system/message', base + 2, time, { turn, text: 'Harness bookkeeping for this turn.' }),
    record('user/message', base + 3, time, { id: `msg-${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text: PROMPT_TEXT }] }),
    record('assistant/message', base + 4, time, { turn, usage: { inputTokens: 1840, outputTokens: 620, totalTokens: 2460 }, content: [{ type: 'text', text: ANSWER_TEXT }] }),
    record('tool/call', base + 5, time, { turn, callId: `call-${turn}`, name: 'bash', arguments: '{"command":"pnpm --filter @linxin666/dsh-remote-bridge test"}' }),
    record('tool/result', base + 6, time, { turn, message: { toolCallId: `call-${turn}`, isError: false, content: [{ type: 'text', text: TOOL_OUTPUT }] } }),
    record('turn/end', base + 7, time, { turn, reason: { kind: 'completed' } }),
  ]
}

function windowOf(count: number, firstTurn = 1): unknown[] {
  const records: unknown[] = []
  for (let index = 0; index < count; index += 1) {
    records.push(...turnFrom((firstTurn - 1 + index) * TURN_ENTRIES + 1, firstTurn + index))
  }
  return records
}

const THREE_TURNS = windowOf(3)
const SCROLLED_TURNS = windowOf(3, 4)

describe('incremental snapshots behind session.snapshot.since.v1', () => {
  it('user not declaring the capability is answered the whole window and its watermark is ignored', async () => {
    // Given one client that declared nothing, and one that declared an unrelated name
    const plain = makeConnection({ paired: true })
    const unrelated = makeConnection({ paired: true })
    await greet(unrelated, ['session.stream.v1'])
    // When both open the same session, the second naming a watermark it holds
    await openSession(plain, 2, THREE_TURNS, 40)
    await openSession(unrelated, 2, THREE_TURNS, 40, { sinceSeq: 18 })
    // Then the parameter changed nothing: the same bytes cross, no incremental
    expect(rawBytesOf(unrelated, 2)).toBe(rawBytesOf(plain, 2))
    expect(seqsOf(snapshotOf(unrelated, 2).turns)).toEqual(Array.from({ length: 24 }, (_, index) => index + 1))
    expect('mode' in snapshotOf(unrelated, 2)).toBe(false)
    expect('reset' in snapshotOf(unrelated, 2)).toBe(false)
  })

  it('user declaring the capability without a watermark is answered the same bytes as before it existed', async () => {
    // Given one client that declared the capability and one that declared nothing
    const declared = makeConnection({ paired: true })
    const plain = makeConnection({ paired: true })
    await greet(declared, [SINCE])
    // When both open the same session with no watermark
    await openSession(declared, 2, THREE_TURNS, 40)
    await openSession(plain, 2, THREE_TURNS, 40)
    // Then the declaration alone bought nothing: same bytes, no incremental field
    expect(rawBytesOf(declared, 2)).toBe(rawBytesOf(plain, 2))
    expect(snapshotOf(declared, 2)).toEqual(snapshotOf(plain, 2))
    expect('mode' in snapshotOf(declared, 2)).toBe(false)
  })

  it('user declaring the capability with a watermark inside the window receives only the entries above it', async () => {
    // Given the same session opened whole by a client that declared nothing
    const plain = makeConnection({ paired: true })
    await openSession(plain, 2, THREE_TURNS, 40)
    const harness = makeConnection({ paired: true })
    await greet(harness, [SINCE])
    // When that client reconnects and names the watermark it holds
    await openSession(harness, 2, THREE_TURNS, 40, { sinceSeq: 18 })
    // Then the answer is the delta: no entry at or below the watermark, the same
    const answer = snapshotOf(harness, 2)
    expect(answer.mode).toBe('since')
    expect(answer.reset).toBe(false)
    expect(answer.lastSeq).toBe(40)
    expect(answer.turns).toHaveLength(1)
    expect(seqsOf(answer.turns)).toEqual([19, 20, 21, 22, 23, 24])
    expect(entryOf(answer.turns, 18)).toBeUndefined()
    const fullTurn = snapshotOf(plain, 2).turns[2]
    expect(answer.turns[0]).toMatchObject({ seq: 17, endSeq: 24, reason: 'completed', time: fullTurn?.time })
    expect(answer.turns[0]?.entries).toEqual(fullTurn?.entries.slice(2))
  })

  it('user declaring the capability with a watermark the window rolled past receives the whole baseline and a reset', async () => {
    // Given the same window as a client that declared nothing receives it
    const plain = makeConnection({ paired: true })
    await openSession(plain, 2, SCROLLED_TURNS, 48)
    const harness = makeConnection({ paired: true })
    await greet(harness, [SINCE])
    // When that client reconnects into a window that now starts at seq 25
    await openSession(harness, 2, SCROLLED_TURNS, 48, { sinceSeq: 18 })
    // Then continuity cannot be proven, so the answer is today's baseline plus
    const answer = snapshotOf(harness, 2)
    expect(answer.mode).toBe('full')
    expect(answer.reset).toBe(true)
    expect(answer.turns).toEqual(snapshotOf(plain, 2).turns)
    expect(answer.lastSeq).toBe(48)
    expect(rawBytesOf(harness, 2) - rawBytesOf(plain, 2)).toBe(',"mode":"full","reset":true'.length)
  })

  it('user reconnecting right after a finished turn receives a delta far smaller than the baseline it replaces', async () => {
    // Given a session of 24 realistic turns, 192 durable entries in all, and two
    const TURNS = 24
    const records = windowOf(TURNS)
    const full = makeConnection({ paired: true })
    await greet(full, [TRIM, SINCE])
    const reconnect = makeConnection({ paired: true })
    await greet(reconnect, [TRIM, SINCE])
    // When one takes the whole opening window and the other holds everything
    await openSession(full, 2, records, TURNS * TURN_ENTRIES)
    await openSession(reconnect, 2, records, TURNS * TURN_ENTRIES, { sinceSeq: (TURNS - 1) * TURN_ENTRIES })
    // Then both are the same session at the same cursor, told in very different
    const whole = snapshotOf(full, 2)
    const delta = snapshotOf(reconnect, 2)
    expect(seqsOf(whole.turns)).toHaveLength(TURNS * 4)
    expect(seqsOf(delta.turns)).toEqual([188, 189, 190, 191])
    expect(delta.mode).toBe('since')
    expect(delta.reset).toBe(false)
    expect(delta.lastSeq).toBe(whole.lastSeq)
    expect(rawBytesOf(full, 2)).toBe(569876)
    expect(rawBytesOf(reconnect, 2)).toBe(23835)
    expect(rawBytesOf(reconnect, 2) * 20).toBeLessThan(rawBytesOf(full, 2))
  })

  it('user whose delta cannot cross one frame receives the baseline and a reset instead of a refusal', async () => {
    // Given a window of three turns of 3.5 MiB each, so the delta above seq 3 is
    const MB = 1024 * 1024
    const turns = windowOf(3).map((entry, index) => {
      const chunk = (entry as { event: { type: string; seq: number; time: number } }).event
      if (chunk.type !== 'assistant/message') return entry
      return record(chunk.type, chunk.seq, chunk.time, { turn: index, content: [{ type: 'text', text: 'z'.repeat(3.5 * MB) }] })
    })
    const harness = makeConnection({ paired: true })
    await greet(harness, [SINCE])
    // When it names a watermark below the whole window
    await openSession(harness, 2, turns, 24, { sinceSeq: 3 })
    // Then the delta is dropped for the baseline, which is trimmed by whole
    const answer = snapshotOf(harness, 2)
    expect(answer.mode).toBe('full')
    expect(answer.reset).toBe(true)
    expect(answer.turns.length).toBeLessThan(3)
    expect(rawBytesOf(harness, 2)).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    expect(MAX_FRAME_BYTES).toBe(10 * MB)
  })

  it('user declaring the capability against an empty window receives an empty delta and its cursor', async () => {
    // Given a client that declared the capability and a session whose opening
    const harness = makeConnection({ paired: true })
    await greet(harness, [SINCE])
    // When it names a watermark it holds
    await openSession(harness, 2, [], 7, { sinceSeq: 7 })
    // Then there is nothing to lose, so nothing is proven wrong: an empty delta
    expect(snapshotOf(harness, 2)).toEqual({ turns: [], lastSeq: 7, mode: 'since', reset: false })
  })
})

describe('reset baseline and turn-completion separation over protocol v1', () => {
  it('user receiving a reset baseline and replayed sync frames never gets historical turn-end side effects', async () => {
    // Given a phone declaring session.snapshot.since.v1 with recording push and live-activity sinks
    const pushed: [PushEvent, string][] = []
    const activityEnds: [string, string][] = []
    const push = { enabled: true, notify: (event: PushEvent, sessionId: string) => { pushed.push([event, sessionId]) } } as unknown as PushNotifier
    const liveActivity = { noteTurnEnd: (sessionId: string, reason: string) => { activityEnds.push([sessionId, reason]) } } as unknown as LiveActivityNotifier
    const harness = makeConnection({ paired: true, push, liveActivity })
    await greet(harness, [SINCE])
    const follow = new ControllableStream()
    harness.gateway.follow = call => follow.attach(call.signal).iterable()

    // When the phone reconnects below the scrolled window and receives a reset baseline at cursor 48
    const pending = harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 's-1', sinceSeq: 18 }))
    follow.push({ type: 'snapshot', header: {}, cursor: 48, hasMore: false, projections: {}, records: SCROLLED_TURNS })
    await pending
    await settle()
    const resetAnswer = snapshotOf(harness, 2)

    // Then history carries completed turns but no session.delta turn-end or turn-end notification fired
    expect(resetAnswer.mode).toBe('full')
    expect(resetAnswer.reset).toBe(true)
    expect(resetAnswer.lastSeq).toBe(48)
    const turnDeltas = () => harness.transport.ofType('ev').filter(frame => frame.m === 'session.delta' && (frame.p as { kind?: string }).kind === 'turn-end')
    expect(turnDeltas()).toEqual([])
    expect(pushed).toEqual([])
    expect(activityEnds).toEqual([])

    // When follow replays turn/end at and below the baseline watermark, plus a sync-flagged higher turn/end
    follow.push(record('turn/end', 40, 1_760_000_040_000, { turn: 5, reason: { kind: 'completed' } }))
    follow.push(record('turn/end', 48, 1_760_000_048_000, { turn: 6, reason: { kind: 'completed' } }))
    follow.push({ type: 'event', sync: true, event: { type: 'turn/end', seq: 49, time: 1_760_000_049_000, data: { turn: 7, reason: { kind: 'completed' } } } })
    await settle()
    // Then none of those replay/sync frames cross as live turn-end or trigger push/activity completion
    expect(turnDeltas()).toEqual([])
    expect(pushed).toEqual([])
    expect(activityEnds).toEqual([])

    // When a genuinely live turn/end arrives above the baseline watermark (49 was sync so watermark is still 48)
    follow.push(record('turn/end', 50, 1_760_000_050_000, { turn: 7, reason: { kind: 'completed' } }))
    follow.push(record('turn/end', 50, 1_760_000_050_000, { turn: 7, reason: { kind: 'completed' } }))
    await settle()
    // Then exactly one live turn-end delta and one pair of notifications cross and connection disposes cleanly
    expect(turnDeltas()).toHaveLength(1)
    expect(turnDeltas()[0]?.p).toMatchObject({ sessionId: 's-1', kind: 'turn-end', reason: 'completed' })
    expect(pushed).toEqual([['turn-end', 's-1']])
    expect(activityEnds).toEqual([['s-1', 'completed']])
    harness.connection.dispose()
  })

  it('user receiving an incremental since answer without continuity loss also suppresses baseline-overlapped turn/end frames', async () => {
    // Given a phone declaring session.snapshot.since.v1 whose watermark sits inside the window
    const harness = makeConnection({ paired: true })
    await greet(harness, [SINCE])
    const follow = new ControllableStream()
    harness.gateway.follow = call => follow.attach(call.signal).iterable()
    const pending = harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 's-1', sinceSeq: 18 }))
    follow.push({ type: 'snapshot', header: {}, cursor: 40, hasMore: false, projections: {}, records: THREE_TURNS })
    await pending
    const answer = snapshotOf(harness, 2)

    // When the reopened stream redelivers baseline-overlapped events (seq 20) before a new turn/end (seq 41)
    follow.push(record('turn/end', 24, 1_760_000_024_000, { turn: 3, reason: { kind: 'completed' } }))
    follow.push(record('turn/end', 41, 1_760_000_041_000, { turn: 4, reason: { kind: 'completed' } }))
    await settle()
    // Then the since answer stays non-reset and only seq 41 crosses as a live turn-end increment
    expect(answer.mode).toBe('since')
    expect(answer.reset).toBe(false)
    const turnDeltas = harness.transport.ofType('ev').filter(frame => frame.m === 'session.delta').map(frame => frame.p as Record<string, unknown>)
    expect(turnDeltas).toEqual([{ sessionId: 's-1', kind: 'turn-end', reason: 'completed' }])
    harness.connection.dispose()
  })
})
