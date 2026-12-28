import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { deltaOfFollowFrame, MessageIndex, turnsAbove, turnsOfRecords, ToolCallIndex } from '../src/core/dsh-frames.ts'
import { sameSessionAddress } from '../src/core/connection.ts'
import { ModelEffortPreferences } from '../src/core/model-efforts.ts'
import { sessionAddress, subagentAddress, wireArgs } from '../src/core/wire.ts'
import { endpointMounted, sessionLineageOf } from '../src/index.ts'
import { answerOf, ControllableStream, makeConnection, requestFrame, settle, type ConnectionHarness } from './support/harness.ts'

function record(type: string, seq: number, time: number, data: unknown): unknown {
  return { type: 'event', event: { type, seq, time, data } }
}

function baseline(records: unknown[], cursor: number): unknown {
  return { type: 'snapshot', header: {}, cursor, hasMore: false, projections: {}, records }
}

async function hello(harness: ConnectionHarness, cap: string[] = []): Promise<void> {
  await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap }))
  harness.transport.sent.length = 0
}

describe('subagent cold/archived/nested addressing and stale subscription isolation', () => {
  it('operator resolves a cold subagent missing from session.list through host lineageOf header lookup', async () => {
    // Given the host and client fixtures for: resolves a cold subagent missing from session.list through host lineageOf header lookup
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true, lineageOf: async id => id === 'child-cold' ? { origin: 'subagent', parentSessionId: 'root-parent' } : { origin: undefined } })
    harness.gateway.handler = async () => ({ items: [] })
    const streams: Array<{ address: unknown; stream: ControllableStream }> = []
    harness.gateway.follow = call => {
      const stream = new ControllableStream()
      const address = (call.args.request as { address?: unknown }).address
      streams.push({ address, stream })
      queueMicrotask(() => stream.push(baseline([record('turn/start', 1, 10, { turn: 1 }), record('user/message', 2, 11, { id: 'm1', content: [{ type: 'text', text: 'cold child says hi' }] }), record('turn/end', 3, 12, { turn: 1, reason: { kind: 'completed' } })], 3)))
      return stream.attach(call.signal).iterable()
    }
    await hello(harness)
    await harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 'child-cold' }))
    expect(answerOf(harness, 2).ok).toBe(true)
    const lastAddress = streams[streams.length - 1]?.address as { kind: string; parentSessionId?: string; childSessionId?: string }
    expect(lastAddress).toEqual({ kind: 'subagent', parentSessionId: 'root-parent', childSessionId: 'child-cold', mode: 'unknown' })
  })

  it('operator learns lineage for archived subagent children omitted from display rows', async () => {

    // Given the host and client fixtures for: learns lineage for archived subagent children omitted from display rows

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({
      paired: true,
      sessionMeta: { archiveSet: () => new Set(['child-arch']), title: () => undefined, cachedTitle: () => undefined } as never,
    })
    harness.gateway.handler = async () => ({
      items: [
        { sessionId: 'root-p', title: 'Parent', updatedAt: 2, running: false, blank: false },
        { sessionId: 'child-arch', title: 'Archived child', updatedAt: 1, running: false, blank: false, origin: 'subagent', parentSessionId: 'root-p' },
      ],
    })
    const follow = new ControllableStream()
    harness.gateway.follow = () => follow.iterable()
    await hello(harness)
    const pending = harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 'child-arch' }))
    await settle()
    expect(harness.gateway.streamRequests[0]?.args).toEqual({
      request: { address: { kind: 'subagent', parentSessionId: 'root-p', childSessionId: 'child-arch', mode: 'unknown' }, assistantStream: true, maxMessages: 200 },
    })
    follow.push(baseline([], 0))
    await pending
    expect(answerOf(harness, 2).ok).toBe(true)
  })

  it('operator allows nested subagents once a root ancestor is authorized instead of refusing session-not-followable', async () => {

    // Given the host and client fixtures for: allows nested subagents once a root ancestor is authorized instead of refusing session-not-followable

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    harness.gateway.handler = async call => call.method === 'list'
      ? { items: [
          { sessionId: 'root', title: 'R', updatedAt: 3, running: false, blank: false },
          { sessionId: 'mid-sub', title: 'M', updatedAt: 2, running: false, blank: false, origin: 'subagent', parentSessionId: 'root' },
          { sessionId: 'leaf-sub', title: 'L', updatedAt: 1, running: false, blank: false, origin: 'subagent', parentSessionId: 'mid-sub' },
        ] }
      : { accepted: true }
    harness.gateway.follow = call => {
      const s = new ControllableStream()
      const addr = (call.args.request as { address: { sessionId?: string; childSessionId?: string } }).address
      const id = addr.sessionId ?? addr.childSessionId
      queueMicrotask(() => s.push(baseline([], id === 'root' ? 1 : 2)))
      return s.iterable()
    }
    await hello(harness)
    // Authorize root session.
    await harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 'root' }))
    expect(answerOf(harness, 2).ok).toBe(true)
    // Now open nested grandchild without opening mid-sub snapshot first.
    await harness.connection.handleText(requestFrame(3, 'session.snapshot', { sessionId: 'leaf-sub' }))
    expect(answerOf(harness, 3).ok).toBe(true)
    const leafReq = harness.gateway.streamRequests[harness.gateway.streamRequests.length - 1]?.args as { request: { address: unknown } }
    expect(leafReq.request.address).toEqual(subagentAddress('mid-sub', 'leaf-sub'))
  })

  it('operator retries stale subagent parent on subagent/unauthorized only when fresh host parent differs, and never blind-loops', async () => {

    // Given the host and client fixtures for: retries stale subagent parent on subagent/unauthorized only when fresh host parent differs, and never blind-loops

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({
      paired: true,
      lineageOf: async id => {
        if (id === 'kid') return { origin: 'subagent', parentSessionId: 'real-parent' }
        if (id === 'stale-parent') return { origin: undefined }
        return undefined
      },
    })
    // Prime stale lineage via roster naming wrong-parent.
    harness.gateway.handler = async call => call.method === 'list'
      ? { items: [{ sessionId: 'kid', title: 'K', origin: 'subagent', parentSessionId: 'stale-parent' }] }
      : { accepted: true }
    let attempts = 0
    harness.gateway.follow = call => {
      attempts += 1
      const addr = (call.args.request as { address: { parentSessionId?: string } }).address
      const s = new ControllableStream()
      if (addr.parentSessionId === 'stale-parent') {
        queueMicrotask(() => {
          s.push(undefined as never) // placeholder replaced below
        })
        return { [Symbol.asyncIterator]: () => ({
          next: async () => { throw Object.assign(new Error('parent mismatch'), { code: 'subagent/unauthorized' }) },
        }) }
      }
      queueMicrotask(() => s.push(baseline([], 4)))
      return s.iterable()
    }
    await hello(harness)
    await harness.connection.handleText(requestFrame(2, 'session.list', {}))
    await harness.connection.handleText(requestFrame(3, 'session.snapshot', { sessionId: 'kid' }))
    expect(answerOf(harness, 3).ok).toBe(true)
    expect(attempts).toBe(2)
    const secondReq = harness.gateway.streamRequests[1]?.args as { request: { address: { parentSessionId: string } } } | undefined
    expect(secondReq?.request.address.parentSessionId).toBe('real-parent')

    // Case where fresh lookup still returns the same wrong parent -> no extra blind retry beyond the single attempt.
    const stubborn = makeConnection({ paired: true, lineageOf: async id => id === 'kid' ? { origin: 'subagent', parentSessionId: 'same-parent' } : { origin: undefined } })
    stubborn.gateway.handler = async () => ({ items: [{ sessionId: 'kid', origin: 'subagent', parentSessionId: 'same-parent' }] })
    let stubbornCalls = 0
    stubborn.gateway.follow = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => { stubbornCalls += 1; throw Object.assign(new Error('unauthorized'), { code: 'subagent/unauthorized' }) },
      }),
    })
    await hello(stubborn)
    await stubborn.connection.handleText(requestFrame(2, 'session.list', {}))
    await stubborn.connection.handleText(requestFrame(3, 'session.snapshot', { sessionId: 'kid' }))
    expect(answerOf(stubborn, 3).ok).toBe(false)
    expect(answerOf(stubborn, 3).e?.code).toBe('subagent/unauthorized')
    expect(stubbornCalls).toBe(1)
  })

  it('operator retires a subscription whose address no longer matches lineage and drops late frames from retired streams', async () => {

    // Given the host and client fixtures for: retires a subscription whose address no longer matches lineage and drops late frames from retired streams

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    let childKnown = false
    const harness = makeConnection({
      paired: true,
      lineageOf: async id => childKnown && id === 's-sub' ? { origin: 'subagent', parentSessionId: 'p-new' } : childKnown && id === 'p-new' ? { origin: undefined } : undefined,
    })
    harness.gateway.handler = async () => ({ items: childKnown ? [{ sessionId: 's-sub', origin: 'subagent', parentSessionId: 'p-new', title: 'Sub' }] : [] })
    // Initial subscription opened before roster read as kind: session; later lineage learns subagent address.
    let deferredResolve: ((value: IteratorResult<unknown>) => void) | undefined
    let openedSent = false
    const firstStream: AsyncIterable<unknown> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          if (!openedSent) {
            openedSent = true
            return Promise.resolve({ done: false, value: baseline([], 1) })
          }
          return new Promise(resolve => { deferredResolve = resolve })
        },
      }),
    }
    harness.gateway.follow = call => {
      const addr = (call.args.request as { address: { kind: string } }).address
      if (addr.kind === 'session') return firstStream
      const s = new ControllableStream()
      queueMicrotask(() => s.push(baseline([], 2)))
      return s.iterable()
    }
    await hello(harness)
    await harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 's-sub' }))
    expect(answerOf(harness, 2).ok).toBe(true)

    // Learn child lineage then snapshot again: address changed -> old subscription retired.
    childKnown = true
    await harness.connection.handleText(requestFrame(3, 'session.list', {}))
    const second = harness.connection.handleText(requestFrame(4, 'session.snapshot', { sessionId: 's-sub' }))
    await settle()
    const lastReq = harness.gateway.streamRequests[harness.gateway.streamRequests.length - 1]
    expect(lastReq?.args.request).toHaveProperty('address')
    const lastAddress = (lastReq?.args.request as { address?: { kind?: string } } | undefined)?.address
    expect(lastAddress?.kind).toBe('subagent')
    expect(harness.gateway.streamRequests[0]?.signal?.aborted).toBe(true)
    await second
    expect(answerOf(harness, 4).ok).toBe(true)

    // Late event arriving from retired stream must NOT be emitted as session.delta.
    const before = harness.transport.ofType('ev').filter(f => f.m === 'session.delta').length
    if (deferredResolve !== undefined) {
      deferredResolve({ done: false, value: record('user/message', 99, 500, { id: 'stale-m', content: [{ type: 'text', text: 'from retired stream' }] }) })
    }
    await settle()
    const after = harness.transport.ofType('ev').filter(f => f.m === 'session.delta').length
    expect(after).toBe(before)
  })
})

describe('snapshot response precedes post-baseline deltas and since/reset entries stay ordered & deduped', () => {
  it('operator writes snapshot response frame before live deltas buffered during baseline read, dropping overlap <= lastSeq', async () => {
    // Given the host and client fixtures for: writes snapshot response frame before live deltas buffered during baseline read, dropping overlap <= lastSeq
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    const follow = new ControllableStream()
    harness.gateway.follow = call => follow.attach(call.signal).iterable()
    await hello(harness)
    const first = harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 's-order' }))
    follow.push(baseline([], 1))
    await first
    harness.transport.sent.length = 0

    // Second snapshot after stream advanced: bridge retires stream 1 and opens stream 2.
    follow.push(record('user/message', 5, 50, { id: 'u-old', content: [{ type: 'text', text: 'live5' }] }))
    await settle()
    harness.transport.sent.length = 0
    const nextStream = new ControllableStream()
    harness.gateway.follow = call => nextStream.attach(call.signal).iterable()
    const second = harness.connection.handleText(requestFrame(3, 'session.snapshot', { sessionId: 's-order' }))
    await settle()
    nextStream.push(baseline([record('turn/start', 8, 80, { turn: 1 }), record('user/message', 9, 81, { id: 'u9', content: [{ type: 'text', text: 'msg9' }] })], 10))
    // Push an already-covered event seq 9 and a newer event seq 11 while snapshot response is still pending.
    nextStream.push(record('user/message', 9, 82, { id: 'u9', content: [{ type: 'text', text: 'msg9' }] }))
    nextStream.push(record('user/message', 11, 83, { id: 'u11', content: [{ type: 'text', text: 'msg11' }] }))
    await second
    const frames = harness.transport.frames()
    const resIndex = frames.findIndex(f => f.t === 'res' && f.id === 3)
    expect(resIndex).toBeGreaterThanOrEqual(0)
    const deltaFrames = frames.map((f, idx) => ({ f, idx })).filter(x => x.f.t === 'ev' && x.f.m === 'session.delta')
    // Deltas emitted after snapshot response only; seq 11 must be present and none before resIndex.
    expect(deltaFrames.every(x => x.idx > resIndex)).toBe(true)
    const texts = deltaFrames.map(x => (x.f.p as { text?: string }).text)
    expect(texts).toContain('msg11')
    expect(texts).not.toContain('msg9')
  })

  it('operator turnsOfRecords sorts by seq, drops duplicate seqs, and gives partial mid-turn windows a non-zero first-entry seq', () => {

    // Given the host and client fixtures for: turnsOfRecords sorts by seq, drops duplicate seqs, and gives partial mid-turn windows a non-zero first-entry seq

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const turns = turnsOfRecords([
      record('user/message', 52, 105, { id: 'm52', content: 'late' }),
      record('turn/start', 50, 100, { turn: 5 }),
      record('user/message', 52, 105, { id: 'm52-dup', content: 'dup' }),
      record('user/message', 51, 101, { id: 'm51', content: 'early' }),
      record('turn/end', 53, 106, { turn: 5, reason: { kind: 'completed' } }),
    ])
    expect(turns).toHaveLength(1)
    expect(turns[0]?.seq).toBe(50)
    expect(turns[0]?.entries.map(e => e.seq)).toEqual([50, 51, 52, 53])

    const partial = turnsOfRecords([
      record('assistant/message', 70, 170, { content: [] }),
      record('tool/call', 71, 171, { callId: 'c1', name: 'read' }),
    ])
    expect(partial[0]?.seq).toBe(70)

    const above = turnsAbove([...turns, ...turns], 50)
    expect(above.flatMap(t => t.entries.map(e => e.seq))).toEqual([51, 52, 53])
  })

  it('user-message delta carries optimisticId=requestId (source.rpcId) for Outbox echo correlation', () => {

    // Given the host and client fixtures for: user-message delta carries optimisticId=requestId (source.rpcId) for Outbox echo correlation

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const delta = deltaOfFollowFrame({
      type: 'event',
      event: { type: 'user/message', seq: 21, time: 10, data: {
        id: 'm-req',
        content: [{ type: 'text', text: 'queued prompt' }],
        source: { kind: 'user', rpcId: 'request-xyz-1' },
      } },
    }, new ToolCallIndex(), new MessageIndex())
    expect(delta).toMatchObject({ kind: 'user-message', messageId: 'm-req', optimisticId: 'request-xyz-1', text: 'queued prompt' })
  })
})

describe('subagent prompt/interrupt routing and requestId idempotency', () => {
  it('operator routes known subagent session.prompt to subagents/prompt with same requestId and dedupes repeat receipt', async () => {
    // Given the host and client fixtures for: routes known subagent session.prompt to subagents/prompt with same requestId and dedupes repeat receipt
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({ paired: true })
    harness.gateway.handler = async call => {
      if (call.method === 'list') return { items: [{ sessionId: 'kid', origin: 'subagent', parentSessionId: 'p1', title: 'K' }] }
      if (call.namespace === 'subagents' && call.method === 'prompt') return { messageId: 'msg-sub-1' }
      return { accepted: true }
    }
    await hello(harness)
    await harness.connection.handleText(requestFrame(2, 'session.list', {}))
    await harness.connection.handleText(requestFrame(3, 'session.prompt', { sessionId: 'kid', requestId: 'req-42', text: 'continue please' }))
    expect(answerOf(harness, 3).r).toEqual({ accepted: true, messageId: 'msg-sub-1' })
    expect(harness.gateway.countOf('session', 'prompt')).toBe(0)
    expect(harness.gateway.lastArgs('subagents', 'prompt')).toEqual({
      request: { requestId: 'req-42', childSessionId: 'kid', delivery: 'queue', content: [{ type: 'text', text: 'continue please' }], clientTimeZone: 'Asia/Shanghai' },
    })
    // Repeat with same requestId within connection is receipt-deduped (Outbox retry).
    await harness.connection.handleText(requestFrame(4, 'session.prompt', { sessionId: 'kid', requestId: 'req-42', text: 'continue please' }))
    expect(answerOf(harness, 4).r).toEqual({ accepted: true })
    expect(harness.gateway.countOf('subagents', 'prompt')).toBe(1)

    await harness.connection.handleText(requestFrame(5, 'session.interrupt', { sessionId: 'kid' }))
    expect(answerOf(harness, 5).r).toEqual({ ok: true })
    expect(harness.gateway.lastArgs('subagents', 'interruptByUser')).toEqual({ childSessionId: 'kid' })
  })

  it('operator falls back from session/prompt session/agent-busy to subagents/prompt once and never blind-retries subagent write failures', async () => {

    // Given the host and client fixtures for: falls back from session/prompt session/agent-busy to subagents/prompt once and never blind-retries subagent write failures

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({
      paired: true,
      lineageOf: async id => id === 'kid-x' ? { origin: 'subagent', parentSessionId: 'p-x' } : undefined,
    })
    let failSubagentWithBusy = false
    harness.gateway.handler = async call => {
      if (call.namespace === 'session' && call.method === 'prompt') throw Object.assign(new Error('owned by subagent routing'), { code: 'session/agent-busy' })
      if (call.namespace === 'subagents' && call.method === 'prompt') {
        if (failSubagentWithBusy) throw Object.assign(new Error('provider down'), { code: 'gateway/service-unavailable' })
        return { messageId: 'sub-msg-9' }
      }
      return { items: [] }
    }
    await hello(harness)
    await harness.connection.handleText(requestFrame(2, 'session.prompt', { sessionId: 'kid-x', requestId: 'req-sub-9', text: 'go' }))
    expect(answerOf(harness, 2).r).toEqual({ accepted: true, messageId: 'sub-msg-9' })
    expect(harness.gateway.countOf('session', 'prompt')).toBe(1)
    expect(harness.gateway.countOf('subagents', 'prompt')).toBe(1)

    failSubagentWithBusy = true
    await harness.connection.handleText(requestFrame(3, 'session.prompt', { sessionId: 'kid-x', requestId: 'req-sub-10', text: 'again' }))
    expect(answerOf(harness, 3).e?.code).toBe('gateway/service-unavailable')
    // Exactly one additional subagents/prompt attempt (no service-unavailable retry storm); requestId not receipt-cached on failure.
    expect(harness.gateway.countOf('subagents', 'prompt')).toBe(2)
    expect(wireArgs('subagents', 'interruptByUser', { childSessionId: 'kid-x' })).toEqual({ childSessionId: 'kid-x' })
  })

  it('operator falls back from session/cancel session/not-found to subagents/interruptByUser only for verified subagent lineage', async () => {

    // Given the host and client fixtures for: falls back from session/cancel session/not-found to subagents/interruptByUser only for verified subagent lineage

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const harness = makeConnection({
      paired: true,
      lineageOf: async id => id === 'kid-cold' ? { origin: 'subagent', parentSessionId: 'p-cold' } : { origin: undefined },
    })
    harness.gateway.handler = async call => {
      if (call.namespace === 'session' && call.method === 'cancel') {
        throw Object.assign(new Error('session not attached'), { code: 'session/not-found' })
      }
      if (call.namespace === 'subagents' && call.method === 'interruptByUser') return { accepted: true }
      return { items: [] }
    }
    await hello(harness)

    await harness.connection.handleText(requestFrame(10, 'session.interrupt', { sessionId: 'kid-cold' }))
    expect(answerOf(harness, 10).r).toEqual({ ok: true })
    expect(harness.gateway.countOf('session', 'cancel')).toBe(1)
    expect(harness.gateway.countOf('subagents', 'interruptByUser')).toBe(1)
    expect(harness.gateway.lastArgs('subagents', 'interruptByUser')).toEqual({ childSessionId: 'kid-cold' })

    await harness.connection.handleText(requestFrame(11, 'session.interrupt', { sessionId: 'ordinary-gone' }))
    expect(answerOf(harness, 11).e?.code).toBe('session/not-found')
    expect(harness.gateway.countOf('session', 'cancel')).toBe(2)
    expect(harness.gateway.countOf('subagents', 'interruptByUser')).toBe(1)
  })

  it('operator routes roster-known subagent model selection with exact selectModelByUser wire args and no service-unavailable retry', async () => {

    // Given the host and client fixtures for: routes roster-known subagent model selection with exact selectModelByUser wire args and no service-unavailable retry

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const dir = await mkdtemp(join(tmpdir(), 'dsh-bridge-subagent-model-'))
    const file = join(dir, 'efforts.json')
    try {
      const table = new ModelEffortPreferences({ file })
      const harness = makeConnection({ paired: true, modelEfforts: table })
      harness.gateway.handler = async call => {
        if (call.namespace === 'session' && call.method === 'list') {
          return { items: [{ sessionId: 'kid-m', origin: 'subagent', parentSessionId: 'p-m', title: 'Kid M' }] }
        }
        if (call.namespace === 'subagents' && call.method === 'selectModelByUser') {
          throw Object.assign(new Error('provider unavailable'), { code: 'gateway/service-unavailable' })
        }
        return { items: [] }
      }
      await hello(harness)
      await harness.connection.handleText(requestFrame(12, 'session.list', {}))
      await harness.connection.handleText(requestFrame(13, 'session.setModel', { sessionId: 'kid-m', provider: 'p', model: 'm2', effort: 'high' }))
      expect(answerOf(harness, 13).e?.code).toBe('gateway/service-unavailable')
      expect(harness.gateway.countOf('subagents', 'selectModelByUser')).toBe(1)
      expect(harness.gateway.countOf('session', 'selectModel')).toBe(0)
      expect(wireArgs('subagents', 'selectModelByUser', { childSessionId: 'kid-m', provider: 'p', model: 'm2', reasoningEffort: 'high' })).toEqual({
        request: { childSessionId: 'kid-m', provider: 'p', model: 'm2', reasoningEffort: 'high' },
      })
    } finally {
      await rm(file, { force: true })
      await rmdir(dir)
    }
  })
})

describe('host lineageOf and address helpers', () => {
  it('operator sessionLineageOf reads live session header first, then sessionPersistence.stat, and only treats origin=subagent as subagent', async () => {
    // Given the host and client fixtures for: sessionLineageOf reads live session header first, then sessionPersistence.stat, and only treats origin=subagent as subagent
    // When the operator performs this scenario
    // Then the asserted protocol and client outcomes are verified
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { get: (id: string) => id === 'live-kid' ? { header: { origin: 'subagent', parentSession: 'p-live' } } : id === 'ordinary' ? { header: { id: 'ordinary' } } : undefined }
        if (name === 'sessionPersistence') return { stat: async (id: string) => ({ header: { id, origin: id === 'cold-rewind' ? 'rewind' : 'subagent', parentSession: 'p-cold' } }) }
        return undefined
      },
    } as unknown as Context
    const lookup = sessionLineageOf(ctx)
    expect(await lookup('live-kid')).toEqual({ origin: 'subagent', parentSessionId: 'p-live' })
    expect(await lookup('ordinary')).toEqual({})
    expect(await lookup('cold-kid')).toEqual({ origin: 'subagent', parentSessionId: 'p-cold' })
    expect(await lookup('cold-rewind')).toEqual({ origin: 'rewind' })
  })

  it('operator endpointMounted queries ctx.typert.local.get without invoking and defaults to true when registry unavailable', () => {

    // Given the host and client fixtures for: endpointMounted queries ctx.typert.local.get without invoking and defaults to true when registry unavailable

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    const present = new Set(['schedule/catalog'])
    const ctx = { typert: { local: { get: (key: string) => present.has(key) ? { endpoint: key } : undefined } } } as unknown as Context
    expect(endpointMounted(ctx, 'schedule/catalog')).toBe(true)
    expect(endpointMounted(ctx, 'session/state')).toBe(false)
    expect(endpointMounted({} as unknown as Context, 'anything')).toBe(true)
  })

  it('operator sameSessionAddress compares exact session or parent/child identity', () => {

    // Given the host and client fixtures for: sameSessionAddress compares exact session or parent/child identity

    // When the operator performs this scenario

    // Then the asserted protocol and client outcomes are verified
    expect(sameSessionAddress(sessionAddress('a'), sessionAddress('a'))).toBe(true)
    expect(sameSessionAddress(subagentAddress('p', 'c'), subagentAddress('p', 'c'))).toBe(true)
    expect(sameSessionAddress(subagentAddress('p1', 'c'), subagentAddress('p2', 'c'))).toBe(false)
    expect(sameSessionAddress(sessionAddress('c'), subagentAddress('p', 'c'))).toBe(false)
  })
})
