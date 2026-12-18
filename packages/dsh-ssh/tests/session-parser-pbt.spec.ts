import { describe, expect, it } from 'vitest'
import { forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { parseSessionJsonl } from '../src/remote-projects/session-parser.ts'

type BenchEvent =
  | { type: 'turn/start'; turn: number }
  | { type: 'turn/end'; turn: number }
  | { type: 'llm/retry'; retryId: string; turn?: number }
  | { type: 'llm/retry-started'; retryId: string }
  | { type: 'compact-checkpoint'; text: string }
  | { type: 'compaction/summary'; text: string }
  | { type: 'tool/call'; callId: string; turn: number }

const turns = [1, 2, 3] as const

function generateEvents(rng: Prng): BenchEvent[] {
  const count = rng.int(0, 48)
  const events: BenchEvent[] = []
  const createdRetries: string[] = []
  for (let i = 0; i < count; i += 1) {
    const kind = rng.int(0, 6)
    if (kind === 0) events.push({ type: 'turn/start', turn: rng.pick(turns) })
    else if (kind === 1) events.push({ type: 'turn/end', turn: rng.pick(turns) })
    else if (kind === 2) {
      const retryId = 'r' + i
      createdRetries.push(retryId)
      const useTurn = rng.bool(0.7)
      events.push(useTurn
        ? { type: 'llm/retry', retryId, turn: rng.pick(turns) }
        : { type: 'llm/retry', retryId })
    } else if (kind === 3) {
      if (createdRetries.length > 0) events.push({ type: 'llm/retry-started', retryId: rng.pick(createdRetries) })
    } else if (kind === 4) {
      events.push({ type: 'compact-checkpoint', text: 'checkpoint ' + i })
    } else if (kind === 5) {
      events.push({ type: 'compaction/summary', text: 'summary ' + i })
    } else {
      events.push({ type: 'tool/call', callId: 'call-' + i, turn: rng.pick(turns) })
    }
  }
  return events
}

function eventArb(): Arbitrary<BenchEvent[]> {
  return { generate: (rng) => generateEvents(rng) }
}

function buildLog(events: readonly BenchEvent[]): string {
  let seq = 1
  const lines = [JSON.stringify({ type: 'session', id: 'pbt-session', cwd: '/srv/pbt', createdAt: 1 })]
  for (const event of events) {
    const time = seq * 1000
    if (event.type === 'turn/start') {
      lines.push(JSON.stringify({ type: 'turn/start', seq: seq++, time, data: { turn: event.turn } }))
    } else if (event.type === 'turn/end') {
      lines.push(JSON.stringify({ type: 'turn/end', seq: seq++, time, data: { turn: event.turn, reason: 'done' } }))
    } else if (event.type === 'llm/retry') {
      lines.push(JSON.stringify({
        type: 'llm/retry', seq: seq++, time,
        data: { retryId: event.retryId, retry: 1, ...(event.turn !== undefined ? { turn: event.turn } : {}) },
      }))
    } else if (event.type === 'llm/retry-started') {
      lines.push(JSON.stringify({ type: 'llm/retry-started', seq: seq++, time, data: { retryId: event.retryId } }))
    } else if (event.type === 'compact-checkpoint') {
      lines.push(JSON.stringify({
        type: 'user/message', seq: seq++, time,
        data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: event.text }] },
      }))
    } else if (event.type === 'compaction/summary') {
      lines.push(JSON.stringify({ type: 'compaction/summary', seq: seq++, time, data: { summary: event.text } }))
    } else {
      lines.push(JSON.stringify({
        type: 'tool/call', seq: seq++, time,
        data: { callId: event.callId, name: 'bash', arguments: { command: 'true' }, turn: event.turn },
      }))
    }
  }
  return lines.join('\n')
}

interface OracleRetry {
  state: 'scheduled' | 'started' | 'cancelled'
  turn?: number
}

function oracle(events: readonly BenchEvent[]): {
  retries: Map<string, OracleRetry>
  compactions: string[]
  toolCalls: number
  running: boolean
} {
  const retries = new Map<string, OracleRetry>()
  const compactions: string[] = []
  let hasCompaction = false
  let toolCalls = 0
  let running = false
  for (const event of events) {
    if (event.type === 'turn/start') running = true
    else if (event.type === 'turn/end') {
      running = false
      for (const entry of retries.values()) {
        if (entry.state === 'scheduled' && (entry.turn === undefined || entry.turn === event.turn)) {
          entry.state = 'cancelled'
        }
      }
    } else if (event.type === 'llm/retry') {
      retries.set(event.retryId, { state: 'scheduled', ...(event.turn !== undefined ? { turn: event.turn } : {}) })
    } else if (event.type === 'llm/retry-started') {
      const entry = retries.get(event.retryId)
      if (entry !== undefined) entry.state = 'started'
    } else if (event.type === 'compact-checkpoint') {
      if (!hasCompaction) {
        compactions.push(event.text)
        hasCompaction = true
      }
    } else if (event.type === 'compaction/summary') {
      compactions.push(event.text)
      hasCompaction = true
    } else {
      toolCalls += 1
    }
  }
  return { retries, compactions, toolCalls, running }
}

describe('SSH remote session parser streaming-state properties', () => {
  it('operator sees scheduled retry cancellation match a full-scan oracle across random event streams', () => {
    // Given arbitrary sequences of turn boundaries, retries, retry-started and tool calls
    // When each sequence is parsed by parseSessionJsonl
    // Then every retry item's final state equals the reference full-scan oracle
    const report = forAll(eventArb(), (events) => {
      const parsed = parseSessionJsonl(buildLog(events))
      const expected = oracle(events)
      const actual = new Map<string, string>()
      for (const item of parsed.items) {
        if (item.kind !== 'retry' || item.retry === undefined) continue
        actual.set(item.retry.retryId, item.retry.state)
      }
      expect(actual.size).toBe(expected.retries.size)
      for (const [retryId, entry] of expected.retries) {
        expect(actual.get(retryId)).toBe(entry.state)
      }
      expect(parsed.running).toBe(expected.running)
    }, { seed: 0x5e5501, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator sees compaction checkpoints kept once while summaries always append under random streams', () => {
    // Given arbitrary event streams containing checkpoint and summary compactions
    // When parsed into session items
    // Then compaction items match the ordered oracle list exactly
    const report = forAll(eventArb(), (events) => {
      const parsed = parseSessionJsonl(buildLog(events))
      const expected = oracle(events)
      const actual = parsed.items.filter(item => item.kind === 'compaction').map(item => item.text)
      expect(actual).toEqual(expected.compactions)
    }, { seed: 0x5e5502, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator sees tool call items conserve the number of tool/call events under random streams', () => {
    // Given arbitrary event streams containing tool/call events
    // When parsed into session items
    // Then the total tool call count equals the number of tool/call events
    const report = forAll(eventArb(), (events) => {
      const parsed = parseSessionJsonl(buildLog(events))
      const expected = oracle(events)
      let total = 0
      for (const item of parsed.items) total += item.toolCalls?.length ?? 0
      expect(total).toBe(expected.toolCalls)
    }, { seed: 0x5e5503, runs: 300 })
    expect(report.passed).toBe(300)
  })
})
