import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { claimAppliedBoardRow } from '../src/core/changes.ts'
import { createBoardMethods } from '../src/core/methods.ts'
import { remoteReconcileSeat } from '../../dsh-remote-bridge/src/core/reconcile.ts'

describe('task-board-remote replay idempotency properties (F05/F10)', () => {
  it('operator sees identical requestId replays stay idempotent while mismatched actions are refused', async () => {
    // Given arbitrary request IDs and distinct action payloads on one connection
    const samples: Array<{ reqId: string; titleA: string; titleB: string }> = []
    forAll(
      arb.record({
        reqId: arb.string('abcdef0123456789-', 4, 16),
        titleA: arb.string('abcdefgh', 1, 12),
        titleB: arb.string('ijklmnop', 1, 12),
      }),
      (v) => { samples.push(v) },
      { seed: 9101, runs: 80 },
    )

    let applyCalls = 0
    const methods = createBoardMethods({
      board: () => ({
        snapshot: () => ({ revision: applyCalls, tasks: [] }),
        options: () => ({}),
        modelCatalogOptions: async () => undefined,
        subscribe: () => () => {},
        apply: (_reqId, _action) => {
          applyCalls += 1
          return { revision: applyCalls, tasks: [] }
        },
      }),
    })
    const apply = methods['board.apply']!

    // When issuing the first action, replaying the exact same action, and mutating the action under the same requestId
    let checked = 0
    for (let i = 0; i < samples.length; i += 1) {
      const s = samples[i]!
      const call = { connectionId: `conn-${i}` }
      const first = await apply({ requestId: s.reqId, action: { type: 'create', title: s.titleA } }, call)
      const callsAfterFirst = applyCalls
      const replay = await apply({ requestId: s.reqId, action: { type: 'create', title: s.titleA } }, call)
      const conflict = await apply({ requestId: s.reqId, action: { type: 'create', title: s.titleB } }, call)
      expect(first.ok).toBe(true)
      expect(replay).toEqual(first)
      expect(applyCalls).toBe(callsAfterFirst)
      expect(conflict.ok).toBe(false)
      checked += 1
    }

    // Then all 80 trials enforce exact idempotency and reject action hijacking
    expect(checked).toBe(80)
  })
})

describe('task-board-remote optimistic replay correlation properties', () => {
  it('operator replaying actions with optimisticId receives deterministic correlation keys and stable row UI keys', async () => {
    // Given random request ids, optimistic ids and card ids on isolated connections
    const samples: { reqId: string; optimisticId: string; cardId: string }[] = []
    forAll(
      arb.record({ reqId: arb.string('abcdef0123456789-', 4, 14), optimisticId: arb.string('opt-0123456789', 4, 12), cardId: arb.string('card-012345', 6, 12) }),
      value => { samples.push(value) },
      { seed: 77_311, runs: 60 },
    )
    let appliedCount = 0
    const methods = createBoardMethods({
      board: () => ({
        snapshot: () => ({ revision: appliedCount, tasks: [{ id: lastCardId }] }),
        modelCatalogOptions: async () => ({}),
        subscribe: () => () => {},
        apply: (_requestId, action) => {
          appliedCount += 1
          lastCardId = typeof action.id === 'string' ? action.id : lastCardId
          return { revision: appliedCount, tasks: [{ id: lastCardId, title: 'persisted' }] }
        },
      }),
    })
    let lastCardId = 'none'
    const apply = methods['board.apply']!
    // When each sample applies, replays and reuses its requestId with another action
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index] as { reqId: string; optimisticId: string; cardId: string }
      const call = { connectionId: `conn-opt-${index}` }
      const payload = { requestId: sample.reqId, optimisticId: sample.optimisticId, action: { kind: 'create', id: sample.cardId } }
      const first = await apply(payload, call)
      const beforeReplayCount = appliedCount
      const replay = await apply(payload, call)
      const conflict = await apply({ ...payload, action: { kind: 'create', id: `${sample.cardId}-other` } }, call)
      // Then replay is byte-identical with same correlation keys, conflict refused and apply not repeated
      expect(replay).toEqual(first)
      expect(appliedCount).toBe(beforeReplayCount)
      expect(conflict.ok).toBe(false)
      const body = (first as { ok: true; r: { requestId: string; optimisticId: string; rowId: string; snapshot: { tasks: { id: string; optimisticId?: string }[] } } }).r
      expect(body.requestId).toBe(sample.reqId)
      expect(body.optimisticId).toBe(sample.optimisticId)
      expect(body.rowId).toBe(sample.cardId)
      const placeholder = { id: `optimistic-${sample.optimisticId}`, optimisticId: sample.optimisticId }
      const merged = claimAppliedBoardRow([placeholder], body.snapshot.tasks, { rowId: body.rowId, optimisticId: body.optimisticId }, remoteReconcileSeat)
      expect(merged).toHaveLength(1)
      expect(merged[0]?.id).toBe(sample.cardId)
      expect(remoteReconcileSeat.uiRowKey(placeholder)).toBe(sample.optimisticId)
    }
    // Then exactly one host apply ran per distinct sample key
    expect(appliedCount).toBe(samples.length)
  })
})
