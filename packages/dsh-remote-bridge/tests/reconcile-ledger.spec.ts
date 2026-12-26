import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import {
  LEDGER_MAX_ENTRIES,
  RowLedger,
  VANISH_GUARD_TELEMETRY_EVENT,
  VANISH_GUARD_WINDOW_MS,
  applyCacheMetadata,
  applyVanishGuard,
  decideSnapshotApplication,
  findIllegitimatelyLost,
  isGenuineFetch,
  mergeLiveRow,
  reconcileResetBaseline,
  reconcileSnapshot,
  remoteReconcileSeat,
  shouldAnnounceTurnEnd,
  uiRowKey,
  type LedgerRow,
  type VanishGuardTelemetry,
} from '../src/core/reconcile.ts'

interface TruthRow extends LedgerRow {
  readonly text?: string
}

interface TruthTable {
  snapshotApplication: { isGenuineFetch: boolean; hasLiveState: boolean; isHandshake: boolean; expect: string }[]
  genuineFetch: { name: string; requestedAt: number | null; entryFence: number; lastAppliedRequestedAt: number | null; scopeMatches: boolean; expect: boolean }[]
  reconcileSnapshot: {
    name: string; prev: TruthRow[] | null; snapshot: TruthRow[]; requestedAt: number
    liveWrites: Record<string, number>; tombstones: string[]
    expectIds: string[]; expectDropped: string[]; expectTexts: string[] | null
  }[]
  cacheMetadata: { name: string; prev: TruthRow[] | null; cached: TruthRow[]; tombstones: string[]; expectIds: string[]; expectSameArray: boolean }[]
  optimisticMerge: { name: string; prev: TruthRow[]; incoming: TruthRow; expectIds: string[]; expectKeys: string[]; expectSlots: (string | null)[]; expectDropped: string[] }[]
  resetBaseline: {
    name: string; baseline: TruthRow[]; baselineWatermark: number; prevWatermark: number
    tombstones: string[]; buffered: { seq: number; row: TruthRow; tombstone: boolean }[]
    expectWatermark: number; expectIds: string[]
  }[]
  turnEnd: { name: string; kind: string; isSync: boolean; eventSeq: number | null; watermark: number | null; expect: boolean }[]
  vanishGuard: {
    name: string; now: number; prev: TruthRow[]; next: TruthRow[]
    liveWrites: Record<string, number>; tombstones: string[]; pathDropped: string[]; pendingReplacements: Record<string, number>
    expectIds: string[]; expectRestored: string[]; expectTelemetry: boolean; expectEvent: string
  }[]
}

const table = JSON.parse(readFileSync(new URL('../../../team-hub/contract/reconcile-truth-table.json', import.meta.url), 'utf8')) as TruthTable

function mapOf(entries: Record<string, number>): ReadonlyMap<string, number> {
  return new Map(Object.entries(entries))
}

function ids(rows: readonly LedgerRow[]): string[] {
  return rows.map(row => row.id)
}

describe('reconciliation truth table shared with team-hub Go (positive and negative cases)', () => {
  it('user folding cache snapshots follows the exhaustive three-way decision precedence', () => {
    // Given all eight combinations of genuine fetch, live state and handshake ownership
    const cases = table.snapshotApplication
    // When deciding how to fold each incoming object
    const outcomes = cases.map(c => decideSnapshotApplication(c))
    // Then each combination lands on the exact pinned branch and only unowned stale cache blocks
    expect(cases).toHaveLength(8)
    expect(outcomes).toEqual(cases.map(c => c.expect))
  })

  it('user relying on entry fences only reconciles genuine post-fence unapplied fetches', () => {
    // Given stamped and unstamped fetch candidates around an entry fence
    // When checking each candidate against its entry fence and last applied stamp
    const results = table.genuineFetch.map(tc => isGenuineFetch({
      requestedAt: tc.requestedAt ?? undefined,
      entryFence: tc.entryFence,
      lastAppliedRequestedAt: tc.lastAppliedRequestedAt ?? undefined,
      scopeMatches: tc.scopeMatches,
    }))
    // Then pre-fence, missing, cross-scope and already-applied stamps are all rejected
    expect(results).toEqual(table.genuineFetch.map(tc => tc.expect))
  })

  it('user reconciling snapshots deletes only tombstones or rows older than requestedAt', () => {
    // Given positive and negative snapshot reconciliation cases
    // When reconciling each snapshot against live rows with pure and stateful ledgers
    for (const tc of table.reconcileSnapshot) {
      const prev = tc.prev ?? undefined
      const pure = reconcileSnapshot(prev, tc.snapshot, {
        requestedAt: tc.requestedAt,
        liveWrites: mapOf(tc.liveWrites),
        tombstones: new Set(tc.tombstones),
      })
      const ledger = new RowLedger<TruthRow>({ now: () => tc.requestedAt + 1 })
      for (const [id, at] of Object.entries(tc.liveWrites)) ledger.markLiveWrite(id, at)
      for (const id of tc.tombstones) ledger.addTombstone(id, tc.requestedAt)
      const stateful = ledger.reconcileSnapshot(prev, tc.snapshot, tc.requestedAt)
      // Then both paths return identical kept ids, positions, dropped ids and chosen bodies
      expect(ids(pure.rows), tc.name).toEqual(tc.expectIds)
      expect(pure.dropped, tc.name).toEqual(tc.expectDropped)
      expect(ids(stateful.rows), tc.name).toEqual(tc.expectIds)
      expect(stateful.dropped, tc.name).toEqual(tc.expectDropped)
      if (tc.expectTexts !== null) {
        expect(pure.rows.map(row => row.text)).toEqual(tc.expectTexts)
      }
    }
  })

  it('user applying metadata-only cache patches never touches the live message array', () => {
    // Given cache patches with and without existing live state
    // When folding cache metadata with tombstones
    for (const tc of table.cacheMetadata) {
      const prev = tc.prev ?? undefined
      const cachedSnapshot = JSON.stringify(tc.cached)
      const result = applyCacheMetadata(prev, tc.cached, new Set(tc.tombstones))
      // Then live arrays keep identical reference, cold caches adopt minus tombstones and inputs are untouched
      expect(ids(result), tc.name).toEqual(tc.expectIds)
      if (tc.expectSameArray) expect(result).toBe(prev)
      else expect(result === prev).toBe(false)
      expect(JSON.stringify(tc.cached)).toBe(cachedSnapshot)
    }
  })

  it('user claiming optimistic rows keeps optimisticId fallback keys and inserts displaced rows in place', () => {
    // Given optimistic placeholders and server rows that claim them by id, optimisticId, position or slot
    // When merging each incoming server row
    for (const tc of table.optimisticMerge) {
      const result = mergeLiveRow(tc.prev, tc.incoming)
      // Then server replacement keeps the row UI key stable and reports any slot-truncated tail
      expect(ids(result.rows), tc.name).toEqual(tc.expectIds)
      expect(result.rows.map(uiRowKey), tc.name).toEqual(tc.expectKeys)
      expect(result.rows.map(row => row.slotId ?? null), tc.name).toEqual(tc.expectSlots)
      expect(result.dropped, tc.name).toEqual(tc.expectDropped)
    }
  })

  it('user applying a reset baseline reconciles watermark and tombstones before buffered live deltas', () => {
    // Given reset baselines with tombstones and out-of-order or stale buffered live items
    // When reconciling each reset baseline
    for (const tc of table.resetBaseline) {
      const result = reconcileResetBaseline({
        baseline: tc.baseline,
        baselineWatermark: tc.baselineWatermark,
        prevWatermark: tc.prevWatermark,
        tombstones: new Set(tc.tombstones),
        buffered: tc.buffered,
      })
      // Then watermark never rewinds, tombstones win and surviving post-baseline deltas apply in seq order
      expect(result.watermark, tc.name).toEqual(tc.expectWatermark)
      expect(ids(result.rows), tc.name).toEqual(tc.expectIds)
    }
  })

  it('user receiving sync or replayed frames never fires turn-completion side effects', () => {
    // Given live and sync turn-end and non-turn-end frames at or around the watermark
    // When deciding whether a turn-end announcement is allowed
    const decisions = table.turnEnd.map(tc => shouldAnnounceTurnEnd({
      kind: tc.kind, isSync: tc.isSync, eventSeq: tc.eventSeq, watermark: tc.watermark,
    }))
    // Then only non-sync turn-end frames above the watermark announce completion
    expect(decisions).toEqual(table.turnEnd.map(tc => tc.expect))
  })

  it('user running the vanish guard restores recent live rows in place and reports telemetry unless exempt', () => {
    // Given vanish guard cases across window boundaries and every exemption kind
    // When applying both pure and reporting ledgers
    for (const tc of table.vanishGuard) {
      const reported: VanishGuardTelemetry[] = []
      const result = applyVanishGuard(tc.prev, tc.next, {
        now: tc.now,
        liveWrites: mapOf(tc.liveWrites),
        tombstones: new Set(tc.tombstones),
        pathDropped: new Set(tc.pathDropped),
        pendingReplacements: mapOf(tc.pendingReplacements),
        report: event => { reported.push(event) },
      })
      const ledgerEvents: VanishGuardTelemetry[] = []
      const statefulLedger = new RowLedger<TruthRow>({ now: () => tc.now, report: event => { ledgerEvents.push(event) } })
      for (const [id, at] of Object.entries(tc.liveWrites)) statefulLedger.markLiveWrite(id, at)
      for (const id of tc.tombstones) statefulLedger.addTombstone(id, tc.now)
      for (const id of tc.pathDropped) statefulLedger.markPathDropped(id, tc.now)
      for (const [id, at] of Object.entries(tc.pendingReplacements)) statefulLedger.markPendingReplacement(id, at)
      const stateful = statefulLedger.applyVanishGuard(tc.prev, tc.next)
      // Then lost live rows return to their original positions and telemetry carries event name, ids and count
      expect(ids(result.rows), tc.name).toEqual(tc.expectIds)
      expect(result.restored, tc.name).toEqual(tc.expectRestored)
      expect(ids(stateful.rows), tc.name).toEqual(tc.expectIds)
      expect(stateful.restored, tc.name).toEqual(tc.expectRestored)
      if (tc.expectTelemetry) {
        expect(reported).toEqual([{ event: VANISH_GUARD_TELEMETRY_EVENT, ids: tc.expectRestored, count: tc.expectRestored.length, at: tc.now }])
        expect(result.telemetry?.event).toBe(tc.expectEvent)
        expect(ledgerEvents).toEqual(reported)
      } else {
        expect(reported).toEqual([])
        expect(result.telemetry).toBeUndefined()
        expect(ledgerEvents).toEqual([])
      }
    }
  })
})

describe('RowLedger invariants beyond single-shot truth table', () => {
  it('user running reconcile then guard never resurrects authoritative drops or tombstones across chains', () => {
    // Given a ledger holding live writes for four rows
    let now = 10_000
    const events: VanishGuardTelemetry[] = []
    const ledger = new RowLedger<TruthRow>({ now: () => now, report: event => { events.push(event) } })
    const prev: TruthRow[] = [{ id: "m1" }, { id: "gone" }, { id: "dropped" }, { id: "live" }]
    for (const row of prev) ledger.markLiveWrite(row.id, now)
    ledger.addTombstone("gone", now + 10)
    // When a later snapshot omits two rows and guard runs against the reconciled list
    now = 20_000
    const rec = ledger.reconcileSnapshot(prev, [{ id: "m1" }, { id: "gone" }], now)
    const guarded = ledger.applyVanishGuard(prev, rec.rows)
    // Then tombstoned and authoritatively dropped rows stay gone without telemetry
    expect(ids(rec.rows)).toEqual(["m1"])
    expect(rec.dropped).toEqual(["dropped", "live"])
    expect(ids(guarded.rows)).toEqual(["m1"])
    expect(events).toEqual([])
    // When one of those rows is live-written again and then vanishes without tombstone
    ledger.markLiveWrite("live", now + 100)
    const vanished = ledger.applyVanishGuard(prev, [{ id: "m1" }])
    // Then only the re-written live row is restored in its original slot and one telemetry event reports it
    expect(ids(vanished.rows)).toEqual(["m1", "live"])
    expect(events).toEqual([{ event: VANISH_GUARD_TELEMETRY_EVENT, ids: ["live"], count: 1, at: 20_000 }])
  })

  it('user keeping a long-lived ledger never resurrects entries evicted past the bounded memory cap', () => {
    // Given a ledger whose live-write map has overflowed LEDGER_MAX_ENTRIES oldest entries
    const now = VANISH_GUARD_WINDOW_MS
    const ledger = new RowLedger<TruthRow>({ now: () => now })
    const rows: TruthRow[] = []
    for (let index = 0; index < LEDGER_MAX_ENTRIES + 5; index += 1) {
      const row = { id: `r-${index}` }
      rows.push(row)
      ledger.markLiveWrite(row.id, now - 10 + index)
    }
    const evicted = rows[0] as TruthRow
    const retained = rows[rows.length - 1] as TruthRow
    // When both the evicted-oldest row and a retained recent row vanish
    const guarded = ledger.applyVanishGuard(rows, [])
    const restoredSet = new Set(guarded.restored)
    // Then only still-tracked recent rows are restored while all evicted oldest rows stay out
    expect(guarded.restored).toHaveLength(LEDGER_MAX_ENTRIES)
    expect(restoredSet.has(retained.id)).toBe(true)
    expect(restoredSet.has(evicted.id)).toBe(false)
    expect(findIllegitimatelyLost([evicted], [], { now, liveWrites: new Map() })).toEqual([])
  })

  it('user inspecting frozen inputs never sees reconcile or merge mutate caller arrays or rows', () => {
    // Given deeply frozen prev and snapshot arrays and row objects
    const freezeRows = (rows: TruthRow[]): readonly TruthRow[] => Object.freeze(rows.map(row => Object.freeze({ ...row })))
    const prev = freezeRows([{ id: "a", slotId: "s-a" }, { id: "optimistic-1", depth: 0, role: "user" }, { id: "b" }])
    const snapshot = freezeRows([{ id: "a", slotId: "s-a", text: "server" }, { id: "c", optimisticId: "optimistic-1" }])
    const before = JSON.stringify([prev, snapshot])
    // When running reconcile, merge and reset baseline over frozen inputs
    const rec = reconcileSnapshot(prev, snapshot, { requestedAt: 10, liveWrites: new Map([["b", 20]]) })
    const merged = mergeLiveRow(rec.rows, { id: "d", text: "new" })
    const reset = reconcileResetBaseline({ baseline: snapshot, baselineWatermark: 30, buffered: [{ seq: 31, row: { id: "e" } }] })
    // Then inputs remain byte-identical and outputs contain the expected rows
    expect(JSON.stringify([prev, snapshot])).toBe(before)
    expect(ids(rec.rows)).toEqual(["a", "c", "b"])
    expect(ids(merged.rows)).toEqual(["a", "c", "b", "d"])
    expect(reset.watermark).toBe(31)
  })

  it('user keying rows always gets optimisticId when present and falls back to id otherwise', () => {
    // Given a row with an explicit optimisticId and a row without one
    const optimistic = { id: "srv-1", optimisticId: "optimistic-1" }
    const plain = { id: "srv-2" }
    // When computing row UI keys
    const first = uiRowKey(optimistic)
    const second = uiRowKey(plain)
    // Then optimisticId takes precedence and id is the fallback
    expect(first).toBe("optimistic-1")
    expect(second).toBe("srv-2")
    expect(remoteReconcileSeat.uiRowKey(optimistic)).toBe("optimistic-1")
  })
})

describe('reconciliation model properties', () => {
  it('user replaying arbitrary write, tombstone and snapshot interleavings never loses protected live rows without a deletion credential', () => {
    // Given seeded random lists, live-write stamps and tombstones over a small id domain
    const idArb = arb.constantFrom("a", "b", "c", "d", "optimistic-1", "optimistic-2")
    const rowArb = arb.record({
      id: idArb,
      text: arb.string("xyz", 0, 4),
    })
    const scenarioArb = arb.record({
      prevIds: arb.array(rowArb, 0, 8),
      snapIds: arb.array(rowArb, 0, 8),
      requestedAt: arb.integer(50, 150),
      stamps: arb.array(arb.record({ id: idArb, at: arb.integer(0, 200) }), 0, 10),
      tombIds: arb.array(idArb, 0, 3),
    })
    // When reconciling three hundred generated interleavings
    const report = forAll(scenarioArb, scenario => {
      const prev = dedupeById(scenario.prevIds)
      const snapshot = dedupeById(scenario.snapIds)
      const liveWrites = new Map<string, number>()
      for (const s of scenario.stamps) liveWrites.set(s.id, s.at)
      const tombstones = new Set(scenario.tombIds)
      const result = reconcileSnapshot(prev, snapshot, { requestedAt: scenario.requestedAt, liveWrites, tombstones })
      const outIds = new Set(ids(result.rows))
      const keys = new Set(result.rows.map(uiRowKey))
      expect(ids(result.rows).length, "no duplicate ids in reconciled output").toBe(outIds.size)
      for (const id of tombstones) expect(outIds.has(id)).toBe(false)
      for (const row of snapshot) {
        if (!tombstones.has(row.id)) expect(outIds.has(row.id)).toBe(true)
      }
      for (const row of prev) {
        if (tombstones.has(row.id) || row.id.startsWith("optimistic-")) continue
        if ((liveWrites.get(row.id) ?? 0) > scenario.requestedAt) {
          expect(outIds.has(row.id) || keys.has(uiRowKey(row))).toBe(true)
        }
      }
      for (const id of result.dropped) {
        expect(tombstones.has(id) || outIds.has(id)).toBe(false)
        expect((liveWrites.get(id) ?? 0) > scenario.requestedAt).toBe(false)
      }
      const guarded = applyVanishGuard(prev, result.rows, { now: scenario.requestedAt + 10, liveWrites, tombstones })
      const guardedIds = new Set(ids(guarded.rows))
      for (const row of result.rows) expect(guardedIds.has(row.id)).toBe(true)
      for (const id of tombstones) expect(guardedIds.has(id)).toBe(false)
    }, { seed: 42_042, runs: 300 })
    // Then the deterministic property run completes all 300 trials
    expect(report.passed).toBe(300)
  })
})

function dedupeById(rows: readonly TruthRow[]): TruthRow[] {
  const seen = new Set<string>()
  const out: TruthRow[] = []
  for (const row of rows) {
    if (!seen.has(row.id)) {
      seen.add(row.id)
      out.push(row)
    }
  }
  return out
}
