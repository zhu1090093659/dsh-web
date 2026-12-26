import { describe, expect, it } from 'vitest'
import { ROSTER_DELTA_MAX_ROWS, RemoteBridgeDeltas } from '../src/core/delta.ts'
import { mergeLiveRow, remoteReconcileSeat, uiRowKey } from '../src/core/reconcile.ts'
import { SessionMeta } from '../src/core/session-meta.ts'
import { ControllableStream, answerOf, makeConnection, requestFrame, settle, type ConnectionHarness } from './support/harness.ts'

const DECLARES_DELTA = 'delta.v1'

function summary(sessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId, updatedAt: 5, running: false, blank: false, agentAvailable: true, ...extra }
}

function roster(ids: readonly string[], extra: (id: string) => Record<string, unknown> = () => ({})): { items: Record<string, unknown>[] } {
  return { items: ids.map(id => summary(id, extra(id))) }
}

interface RosterAnswer {
  readonly mode: string
  readonly token: string
  readonly sessions?: readonly { readonly id: string; readonly agentRunning?: boolean }[]
  readonly changed?: readonly { readonly id: string; readonly archived?: boolean }[]
  readonly removed?: readonly string[]
}

async function archiveConnection(): Promise<{ readonly harness: ConnectionHarness; readonly set: (ids: readonly string[]) => void }> {
  let archived: readonly string[] = []
  const meta = new SessionMeta(() => ({ archive: { archivedSessionIds: archived } }), () => 1_792_000_000_000, () => {})
  const harness = makeConnection({ paired: true, sessionMeta: meta })
  await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [DECLARES_DELTA] }))
  return { harness, set: ids => { archived = ids } }
}

async function deltaConnection(): Promise<ConnectionHarness> {
  const harness = makeConnection({ paired: true })
  await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [DECLARES_DELTA] }))
  return harness
}

async function list(harness: ConnectionHarness, id: number, items: readonly string[], since?: string): Promise<RosterAnswer> {
  harness.gateway.handler = async () => roster(items)
  await harness.connection.handleText(requestFrame(id, 'session.list', since === undefined ? {} : { since }))
  return answerOf(harness, id).r as RosterAnswer
}

function idsOf(answer: RosterAnswer): string[] {
  const rows = answer.mode === 'reset' ? answer.sessions ?? [] : answer.changed ?? []
  return rows.map(row => row.id)
}

describe('session.list byte-level increments over protocol v1', () => {
  it('user asking for the roster for the first time receives the whole roster and a token', async () => {
    // Given a paired connection that declared delta.v1
    const harness = await deltaConnection()
    // When it lists sessions without a token
    const answer = await list(harness, 2, ['s-1', 's-2'])
    // Then the whole roster crosses, with the mode and the opaque token beside it
    expect(answer.mode).toBe('reset')
    expect(idsOf(answer)).toEqual(['s-1', 's-2'])
    expect(answer.token).not.toBe('')
    expect(answer.token).toMatch(/^d1\.[0-9a-f]{16}\.[0-9a-f]{16}\.\d+$/)
  })

  it('user sending the token back with nothing changed receives an empty delta', async () => {
    // Given a connection holding the whole roster
    const harness = await deltaConnection()
    const first = await list(harness, 2, ['s-1', 's-2'])
    // When it sends that token and the host still answers the same rows
    const second = await list(harness, 3, ['s-1', 's-2'], first.token)
    // Then the answer is a delta carrying no row at all
    expect(second.mode).toBe('delta')
    expect(second.changed).toEqual([])
    expect(second.removed).toEqual([])
    expect(second.token).not.toBe(first.token)
  })

  it('user is sent exactly the row whose body changed, even when its timestamp did not', async () => {
    // Given a connection holding two rows at one timestamp
    const harness = await deltaConnection()
    const first = await list(harness, 2, ['s-1', 's-2'])
    // When one row's running flag changes and its updatedAt stays the same
    harness.gateway.handler = async () => ({
      items: [summary('s-1'), summary('s-2', { running: true })],
    })
    await harness.connection.handleText(requestFrame(3, 'session.list', { since: first.token }))
    // Then exactly that row is the increment: the comparison is of the row, not
    const answer = answerOf(harness, 3).r as RosterAnswer
    expect(answer.mode).toBe('delta')
    expect(idsOf(answer)).toEqual(['s-2'])
    expect(answer.removed).toEqual([])
    expect((answer.changed?.[0] as { agentRunning?: boolean } | undefined)?.agentRunning).toBe(true)
  })

  it('user is told which id was removed instead of having it silently dropped', async () => {
    // Given a connection holding three rows
    const harness = await deltaConnection()
    const first = await list(harness, 2, ['s-1', 's-2', 's-3'])
    // When the host stops naming one of them
    const second = await list(harness, 3, ['s-1', 's-3'], first.token)
    // Then its id is in `removed` and the surviving rows are not resent
    expect(second.mode).toBe('delta')
    expect(second.removed).toEqual(['s-2'])
    expect(second.changed).toEqual([])
  })

  it('user sees a session archived between two listings come back as removed, not as a silent gap', async () => {
    // Given a connection holding three live sessions
    const { harness, set } = await archiveConnection()
    const first = await list(harness, 2, ['s-1', 's-2', 's-3'])
    expect(idsOf(first)).toEqual(['s-1', 's-2', 's-3'])
    // When one of them is archived while the connection stays open
    set(['s-2'])
    const second = await list(harness, 3, ['s-1', 's-2', 's-3'], first.token)
    // Then the increment names that id as a removal: the row is neither sent nor
    expect(second.mode).toBe('delta')
    expect(second.removed).toEqual(['s-2'])
    expect(second.changed).toEqual([])
  })

  it('user sees an archived session restored between two listings come back as changed', async () => {
    // Given a connection whose roster already lost an archived session
    const { harness, set } = await archiveConnection()
    set(['s-2'])
    const first = await list(harness, 2, ['s-1', 's-2', 's-3'])
    expect(idsOf(first)).toEqual(['s-1', 's-3'])
    // When it is restored
    set([])
    const second = await list(harness, 3, ['s-1', 's-2', 's-3'], first.token)
    // Then it comes back as a changed row, one that is not flagged archived
    expect(second.mode).toBe('delta')
    expect(idsOf(second)).toEqual(['s-2'])
    expect(second.removed).toEqual([])
    expect(second.changed?.[0]?.archived).toBe(false)
  })

  it('user replaying another connection\'s token is answered a reset', async () => {
    // Given two paired connections on one bridge process
    const first = await deltaConnection()
    const second = await deltaConnection()
    const issued = await list(first, 2, ['s-1'])
    // When the second one sends the first one's token
    const answer = await list(second, 2, ['s-1'], issued.token)
    // Then it is answered the whole roster: a base is never borrowed
    expect(answer.mode).toBe('reset')
    expect(idsOf(answer)).toEqual(['s-1'])
    expect(answer.token).not.toBe(issued.token)
    const again = await list(first, 3, ['s-1'], issued.token)
    expect(again.mode).toBe('delta')
  })

  it('user sending an unknown or garbage token is answered a reset', async () => {
    // Given a connection that already holds a roster
    const harness = await deltaConnection()
    await list(harness, 2, ['s-1'])
    // When it sends three tokens this connection never issued
    const garbage = await list(harness, 10, ['s-1'], 'not-a-token')
    const foreign = await list(harness, 11, ['s-1'], 'd1.0000000000000000.0000000000000000.1')
    const empty = await list(harness, 12, ['s-1'], '')
    // Then every one of them answers the whole roster
    for (const answer of [garbage, foreign, empty]) {
      expect(answer.mode).toBe('reset')
      expect(idsOf(answer)).toEqual(['s-1'])
    }
  })

  it('user is answered a reset past the roster cap and no copy of it is retained', async () => {
    // Given a host whose roster is one row past what a window may retain
    const harness = await deltaConnection()
    const ids = Array.from({ length: ROSTER_DELTA_MAX_ROWS + 1 }, (_, index) => `s-${index}`)
    // When it lists that roster
    const first = await list(harness, 2, ids)
    // Then the whole roster crosses and the empty token says nothing was kept
    expect(first.mode).toBe('reset')
    expect(idsOf(first)).toHaveLength(ROSTER_DELTA_MAX_ROWS + 1)
    expect(first.token).toBe('')
    const second = await list(harness, 3, ids, first.token)
    expect(second.mode).toBe('reset')
    expect(second.token).toBe('')
  })

  it('user whose roster mostly changed is answered a reset instead of a bigger delta', async () => {
    // Given a connection holding ten rows
    const harness = await deltaConnection()
    const ids = Array.from({ length: 10 }, (_, index) => `s-${index}`)
    const first = await list(harness, 2, ids)
    // When six of them change, the delta is still the smaller body
    harness.gateway.handler = async () => ({
      items: ids.map(id => summary(id, id < 's-6' ? { running: true } : {})),
    })
    await harness.connection.handleText(requestFrame(3, 'session.list', { since: first.token }))
    const boundary = answerOf(harness, 3).r as RosterAnswer
    // Then the answer is still an increment carrying those six rows
    expect(boundary.mode).toBe('delta')
    expect(boundary.changed).toHaveLength(6)
    const other = await deltaConnection()
    const base = await list(other, 2, ids)
    other.gateway.handler = async () => ({
      items: ids.map(id => summary(id, id < 's-7' ? { running: true } : {})),
    })
    await other.connection.handleText(requestFrame(3, 'session.list', { since: base.token }))
    const answer = answerOf(other, 3).r as RosterAnswer
    expect(answer.mode).toBe('reset')
    expect(answer.sessions).toHaveLength(10)
  })

  it('user who never declared delta.v1 is answered today\'s roster with an empty token and keeps no base', async () => {
    // Given a paired connection that declared no capability at all
    const harness = makeConnection({ paired: true })
    // When it lists sessions twice
    const first = await list(harness, 2, ['s-1'])
    const second = await list(harness, 3, ['s-1'], first.token)
    // Then both answers are resets carrying nothing to continue from: the keys
    expect(first.mode).toBe('reset')
    expect(first.token).toBe('')
    expect(second.mode).toBe('reset')
    expect(second.token).toBe('')
  })

  it('operator dropping a connection sees its incremental base released with it', async () => {
    // Given a connection that holds a roster
    const harness = await deltaConnection()
    const first = await list(harness, 2, ['s-1'])
    // When the connection is torn down
    harness.connection.dispose()
    // Then the token it was given names nothing: a fresh connection is answered
    const fresh = await deltaConnection()
    const answer = await list(fresh, 2, ['s-1'], first.token)
    expect(answer.mode).toBe('reset')
  })

  it('operator changing one row of a 900-row roster receives a body a fraction of the whole', async () => {
    // Given a roster of the size a real deployment reaches
    const ids = Array.from({ length: 900 }, (_, index) => `session-${index.toString().padStart(4, '0')}`)
    const harness = await deltaConnection()
    harness.gateway.handler = async () => ({
      items: ids.map(id => summary(id, { updatedAt: 1_792_000_000_000, cwd: '/Users/zcl/code/dsh-web', agentAvailable: true })),
    })
    await harness.connection.handleText(requestFrame(2, 'session.list'))
    const resetBody = JSON.stringify(harness.transport.responseTo(2)?.r)
    const token = (answerOf(harness, 2).r as RosterAnswer).token
    // When exactly one row changes
    harness.gateway.handler = async () => ({
      items: ids.map(id => summary(id, {
        updatedAt: 1_792_000_000_000,
        cwd: '/Users/zcl/code/dsh-web',
        agentAvailable: true,
        ...(id === 'session-0450' ? { running: true } : {}),
      })),
    })
    await harness.connection.handleText(requestFrame(3, 'session.list', { since: token }))
    const answer = answerOf(harness, 3).r as RosterAnswer
    const deltaBody = JSON.stringify(answer)
    // Then the delta names that one row and is an order of magnitude smaller
    expect(answer.mode).toBe('delta')
    expect(idsOf(answer)).toEqual(['session-0450'])
    expect(new TextEncoder().encode(deltaBody).length).toBeLessThan(new TextEncoder().encode(resetBody).length / 10)
  })
})

describe('delta reconciliation seats and optimistic identity on protocol v1', () => {
  it('user receiving a prompt echo gets optimisticId from the host rpcId so its placeholder keeps its UI key', async () => {
    // Given a paired connection following one session with an optimistic placeholder keyed by requestId
    const harness = makeConnection({ paired: true })
    const follow = new ControllableStream()
    harness.gateway.follow = call => follow.attach(call.signal).iterable()
    const placeholder = { id: 'optimistic-req-42', optimisticId: 'req-42' }
    const pending = harness.connection.handleText(requestFrame(2, 'session.snapshot', { sessionId: 's-1' }))
    follow.push({ type: 'snapshot', header: {}, cursor: 1, hasMore: false, projections: {}, records: [] })
    await pending

    // When the host publishes the persisted user message carrying source.rpcId and a later one without rpcId
    follow.push({ type: 'event', event: { type: 'user/message', seq: 2, time: 100, data: { id: 'msg-42', role: 'user', source: { kind: 'user', rpcId: 'req-42' }, content: [{ type: 'text', text: 'hello from phone' }] } } })
    follow.push({ type: 'event', event: { type: 'user/message', seq: 3, time: 101, data: { id: 'msg-43', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'typed on desktop' }] } } })
    await settle()

    // Then only the rpcId-backed increment carries optimisticId and claiming it keeps uiRowKey unchanged
    const userDeltas = harness.transport.ofType('ev').filter(frame => frame.m === 'session.delta').map(frame => frame.p as Record<string, unknown>)
    expect(userDeltas).toHaveLength(2)
    expect(userDeltas[0]).toMatchObject({ kind: 'user-message', messageId: 'msg-42', optimisticId: 'req-42' })
    expect('optimisticId' in (userDeltas[1] as Record<string, unknown>)).toBe(false)
    const serverRow = { id: String(userDeltas[0]?.messageId), optimisticId: String(userDeltas[0]?.optimisticId) }
    const claimed = mergeLiveRow([placeholder], serverRow)
    expect(claimed.rows).toHaveLength(1)
    expect(uiRowKey(claimed.rows[0] as { id: string; optimisticId?: string })).toBe('req-42')
    expect(uiRowKey(placeholder)).toBe('req-42')
    harness.connection.dispose()
  })

  it('operator invoking an extension method receives the bridge reconcile seat beside the delta seat', async () => {
    // Given an extension method that inspects its call context reconcile seat
    const harness = makeConnection({ paired: true })
    harness.extensions.registerMethods({
      methods: {
        'demo.reconcile-key': (_payload, call) => ({
          ok: true,
          r: {
            hasReconcile: call.reconcile !== undefined,
            claimedKey: call.reconcile?.uiRowKey({ id: 'srv-9', optimisticId: 'req-9' }),
            fallbackKey: call.reconcile?.uiRowKey({ id: 'srv-10' }),
          },
        }),
      },
    })
    // When a client without any special capability invokes it
    await harness.connection.handleText(requestFrame(2, 'demo.reconcile-key', {}))
    // Then the bridge-owned reconcile seat is present and computes uiRowKey semantics
    expect(answerOf(harness, 2).r).toEqual({ hasReconcile: true, claimedKey: 'req-9', fallbackKey: 'srv-10' })
    expect(remoteReconcileSeat.uiRowKey({ id: 'srv-1', optimisticId: 'opt-1' })).toBe('opt-1')
    expect(new RemoteBridgeDeltas().reconcile.uiRowKey({ id: 'x', optimisticId: 'y' })).toBe('y')
    harness.connection.dispose()
  })
})
