import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { createBoardMethods } from '../src/core/methods.ts'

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
