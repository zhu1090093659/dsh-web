import { afterEach, describe, expect, it } from 'vitest'
import { answerOf, ControllableStream, makeConnection, requestFrame, type ConnectionHarness, type RecordedCall } from './support/harness.ts'

const harnesses: ConnectionHarness[] = []

afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.connection.dispose()
})

function flushAsync(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

interface SnapshotBenchOptions {
  items?: Array<{ sessionId: string; running: boolean }>
  inbox?: { 'next-turn': unknown[]; 'next-step': unknown[] }
  projectionsNull?: boolean
  onResumeQueue?: () => unknown | Promise<unknown>
}

function makeSnapshotBench(options: SnapshotBenchOptions = {}) {
  const harness = makeConnection({ paired: true })
  harnesses.push(harness)
  let items = options.items ?? [{ sessionId: 's-1', running: false }]
  let inbox = options.inbox ?? { 'next-turn': [{ id: 'q1', text: 'already queued' }], 'next-step': [] }
  harness.gateway.handler = async (call: RecordedCall): Promise<unknown> => {
    if (call.namespace !== 'session') throw new Error('unexpected namespace ' + call.namespace)
    if (call.method === 'list') return { items }
    if (call.method === 'projections') return options.projectionsNull === true ? null : { values: { inbox } }
    if (call.method === 'resumeQueue') return options.onResumeQueue === undefined ? { accepted: true } : options.onResumeQueue()
    if (call.method === 'prompt') return { accepted: true }
    if (call.method === 'cancel') return { accepted: true }
    throw new Error('unexpected session method ' + call.method)
  }
  const resumeCalls = (): RecordedCall[] => harness.gateway.invocations.filter(call => call.method === 'resumeQueue')
  const promptCalls = (): RecordedCall[] => harness.gateway.invocations.filter(call => call.method === 'prompt')

  const openSnapshot = async (id: number, sessionId = 's-1'): Promise<ControllableStream> => {
    const follow = new ControllableStream()
    harness.gateway.follow = call => follow.attach(call.signal).iterable()
    const pending = harness.connection.handleText(requestFrame(id, 'session.snapshot', { sessionId }))
    follow.push({ type: 'snapshot', header: {}, cursor: 0, hasMore: false, projections: {}, records: [] })
    await pending
    return follow
  }

  return {
    harness,
    resumeCalls,
    promptCalls,
    openSnapshot,
    setItems: (next: Array<{ sessionId: string; running: boolean }>) => { items = next },
    setInbox: (next: { 'next-turn': unknown[]; 'next-step': unknown[] }) => { inbox = next },
  }
}

describe('dsh-remote-bridge session.snapshot queue recovery wiring', () => {
  it('user opening session.snapshot on an idle session with pending inbox resumes queue and keeps snapshot readable', async () => {
    // Given an idle session with one pending inbox item and an ordinary baseline
    const bench = makeSnapshotBench()

    // When the client dispatches session.snapshot
    await bench.openSnapshot(1)
    await flushAsync()

    // Then snapshot answered readably and session/resumeQueue ran once with no prompt insertion
    expect(answerOf(bench.harness, 1).ok).toBe(true)
    expect(answerOf(bench.harness, 1).r).toEqual({ turns: [], lastSeq: 0 })
    expect(bench.resumeCalls().map(call => call.args)).toEqual([{ request: { sessionId: 's-1' } }])
    expect(bench.promptCalls()).toEqual([])
  })

  it('user concurrent and repeated session.snapshot frames for one stalled episode wake only once', async () => {
    // Given a resumeQueue call held in flight until the test releases it
    let releaseResume!: () => void
    const gate = new Promise<void>(resolve => { releaseResume = () => resolve() })
    const bench = makeSnapshotBench({ onResumeQueue: async () => { await gate; return { accepted: true } } })

    // When two snapshots are opened concurrently on the same session
    const follow = new ControllableStream()
    bench.harness.gateway.follow = call => follow.attach(call.signal).iterable()
    const first = bench.harness.connection.handleText(requestFrame(1, 'session.snapshot', { sessionId: 's-1' }))
    const second = bench.harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 's-1' }))
    follow.push({ type: 'snapshot', header: {}, cursor: 0, hasMore: false, projections: {}, records: [] })
    await Promise.all([first, second])
    await flushAsync()

    // Then both snapshots answered while exactly one resume attempt was in flight
    expect(answerOf(bench.harness, 1).ok).toBe(true)
    expect(answerOf(bench.harness, 2).ok).toBe(true)
    expect(bench.resumeCalls()).toHaveLength(1)

    // When the first resume finishes and a third snapshot is requested for the same stall
    releaseResume()
    await flushAsync()
    await bench.openSnapshot(3)
    await flushAsync()

    // Then no second wake RPC fired for the still-attempted stall, and prompt was never called
    expect(answerOf(bench.harness, 3).ok).toBe(true)
    expect(bench.resumeCalls()).toHaveLength(1)
    expect(bench.promptCalls()).toEqual([])
  })

  it('user follow stream drop and reconnect allows a fresh resume on the next session.snapshot while queue remains stalled', async () => {
    // Given a first snapshot that already attempted a resume on an idle stalled session
    const bench = makeSnapshotBench()
    const firstFollow = await bench.openSnapshot(1)
    await flushAsync()
    expect(bench.resumeCalls()).toHaveLength(1)

    // When the follow stream ends (disconnect/drop) and client reopens session.snapshot
    firstFollow.end()
    await flushAsync()
    await bench.openSnapshot(2)
    await flushAsync()

    // Then reconnect re-armed recovery and issued a second session/resumeQueue without breaking snapshot 2
    expect(answerOf(bench.harness, 2).ok).toBe(true)
    expect(bench.resumeCalls()).toHaveLength(2)
    expect(bench.promptCalls()).toEqual([])
  })

  it('user a new turn starting re-arms future stall recovery and normal session.prompt never calls resumeQueue', async () => {
    // Given a first stall already resumed via session.snapshot
    const bench = makeSnapshotBench()
    const follow = await bench.openSnapshot(1)
    await flushAsync()
    expect(bench.resumeCalls()).toHaveLength(1)

    // When a new turn starts (tool-call delta over follow) and later session goes idle with new pending inbox
    follow.push({ type: 'event', event: { type: 'tool/call', seq: 1, time: 1100, data: { callId: 'c-turn-2', name: 'bash', arguments: '{}' } } })
    await flushAsync()
    bench.setInbox({ 'next-turn': [{ id: 'q2', text: 'second queued task' }], 'next-step': [] })
    await bench.openSnapshot(2)
    await flushAsync()

    // Then the new stall was resumed once more via session/resumeQueue and never via prompt
    expect(answerOf(bench.harness, 2).ok).toBe(true)
    expect(bench.resumeCalls()).toHaveLength(2)
    expect(bench.promptCalls()).toEqual([])

    // When the phone separately sends an ordinary session.prompt with pending inbox
    await bench.harness.connection.handleText(requestFrame(99, 'session.prompt', { sessionId: 's-1', text: 'new prompt body', requestId: 'req-new' }))

    // Then phone prompt rode session/prompt once and added zero session/resumeQueue calls
    expect(answerOf(bench.harness, 99).r).toEqual({ accepted: true })
    expect(bench.resumeCalls()).toHaveLength(2)
    expect(bench.promptCalls()).toHaveLength(1)
  })

  it('operator resume failure after session.snapshot keeps snapshot readable, logs observably, and does not spam retries', async () => {
    // Given a host whose session/resumeQueue rejects with a business refusal
    const bench = makeSnapshotBench({
      onResumeQueue: () => { throw Object.assign(new Error('queue ownership refused'), { code: 'session/agent-busy' }) },
    })

    // When session.snapshot runs and resume fails in the background
    await bench.openSnapshot(1)
    await flushAsync()

    // Then snapshot 1 is still readable, refusal is logged via bridge log, and one resume RPC was tried
    expect(answerOf(bench.harness, 1).ok).toBe(true)
    expect(answerOf(bench.harness, 1).r).toEqual({ turns: [], lastSeq: 0 })
    expect(bench.resumeCalls()).toHaveLength(1)
    expect(bench.harness.logs.some(line => line.includes('queue resume') && line.includes('session/agent-busy'))).toBe(true)

    // When another session.snapshot is requested for the same failed stall
    await bench.openSnapshot(2)
    await flushAsync()

    // Then snapshot 2 is still readable and no repeat wake spam occurred
    expect(answerOf(bench.harness, 2).ok).toBe(true)
    expect(bench.resumeCalls()).toHaveLength(1)
    expect(bench.promptCalls()).toEqual([])
  })

  it('operator session.snapshot on an old host without session/resumeQueue stays readable, never prompts, and caches absence', async () => {
    // Given a host whose session/resumeQueue endpoint is absent (gateway/invocation-unavailable)
    const bench = makeSnapshotBench({
      onResumeQueue: () => {
        throw Object.assign(new Error('no active Remote method exports session/resumeQueue'), { code: 'gateway/invocation-unavailable' })
      },
    })

    // When two sequential session.snapshot frames run with an async flush between them
    await bench.openSnapshot(1)
    await flushAsync()
    await bench.openSnapshot(2)
    await flushAsync()

    // Then both snapshots answer readably, only the first probed resumeQueue once, no prompt ran, and nothing was logged as an error
    expect(answerOf(bench.harness, 1).ok).toBe(true)
    expect(answerOf(bench.harness, 1).r).toEqual({ turns: [], lastSeq: 0 })
    expect(answerOf(bench.harness, 2).ok).toBe(true)
    expect(bench.resumeCalls()).toHaveLength(1)
    expect(bench.promptCalls()).toEqual([])
    expect(bench.harness.logs.filter(line => line.includes('queue resume'))).toEqual([])
  })

  it('operator opening a delegated child session via snapshot never runs queue resume or extra roster reads', async () => {
    // Given a delegated child session whose follow must use the subagent address
    const harness = makeConnection({ paired: true })
    harnesses.push(harness)
    const follow = new ControllableStream()
    harness.gateway.handler = async (call: RecordedCall): Promise<unknown> => {
      if (call.method === 'list') {
        return {
          items: [
            { sessionId: 'session-parent', title: 'Parent', updatedAt: 1, running: false, blank: false },
            { sessionId: 'child-1', parentSessionId: 'session-parent', origin: 'subagent', title: 'Child', updatedAt: 1, running: false, blank: false },
          ],
        }
      }
      return { accepted: true }
    }
    harness.gateway.follow = call => {
      const request = call.args.request as { address?: { kind?: string } } | undefined
      if (request?.address?.kind !== 'subagent') throw Object.assign(new Error('agent busy'), { code: 'session/agent-busy' })
      return follow.attach(call.signal).iterable()
    }

    // When client opens the child session through session.snapshot
    const pending = harness.connection.handleText(requestFrame(21, 'session.snapshot', { sessionId: 'child-1' }))
    follow.push({ type: 'snapshot', header: {}, cursor: 0, hasMore: false, projections: {}, records: [] })
    await pending
    await flushAsync()

    // Then snapshot succeeds with one roster read and zero resumeQueue or prompt calls on the child
    expect(answerOf(harness, 21).ok).toBe(true)
    expect(harness.gateway.countOf('session', 'list')).toBe(1)
    expect(harness.gateway.countOf('session', 'resumeQueue')).toBe(0)
    expect(harness.gateway.countOf('session', 'prompt')).toBe(0)
  })

  it('operator running, drained, or missing sessions keep current snapshot behavior without resumeQueue RPC', async () => {
    // Given three scenarios: running roster, idle with empty inbox, and null projections
    const runningBench = makeSnapshotBench({ items: [{ sessionId: 's-1', running: true }] })
    const drainedBench = makeSnapshotBench({ inbox: { 'next-turn': [], 'next-step': [] } })
    const missingBench = makeSnapshotBench({ projectionsNull: true })

    // When session.snapshot opens on each
    await runningBench.openSnapshot(11)
    await drainedBench.openSnapshot(12)
    await missingBench.openSnapshot(13)
    await flushAsync()

    // Then all three snapshots answer readably and none issued session/resumeQueue or session/prompt RPC
    expect(answerOf(runningBench.harness, 11).ok).toBe(true)
    expect(answerOf(drainedBench.harness, 12).ok).toBe(true)
    expect(answerOf(missingBench.harness, 13).ok).toBe(true)
    expect(runningBench.resumeCalls()).toEqual([])
    expect(drainedBench.resumeCalls()).toEqual([])
    expect(missingBench.resumeCalls()).toEqual([])
    expect(runningBench.promptCalls()).toEqual([])
    expect(drainedBench.promptCalls()).toEqual([])
    expect(missingBench.promptCalls()).toEqual([])
  })
})
