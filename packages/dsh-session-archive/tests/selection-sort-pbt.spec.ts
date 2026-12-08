import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { sortRows, type SortDir, type SortKey } from '../src/core/selection.ts'
import type { ArchiveSessionRow } from '../src/core/types.ts'

const KEYS: readonly SortKey[] = ['lastActivity', 'archivedAt', 'createdAt', 'title', 'size']
const DIRS: readonly SortDir[] = ['asc', 'desc']
const TITLES = [undefined, '', 'Alpha', 'alpha', 'Beta', 'zeta', '中文标题', '01-report']

function genRows(rng: Prng): { rows: ArchiveSessionRow[]; key: SortKey; dir: SortDir } {
  const count = rng.int(0, 24)
  const rows: ArchiveSessionRow[] = []
  for (let i = 0; i < count; i += 1) {
    const id = `s-${rng.int(10, 99)}-${i}`
    const title = rng.pick(TITLES)
    const sizeBytes = rng.bool(0.35) ? undefined : rng.int(0, 50_000)
    const createdAt = rng.bool(0.3) ? undefined : rng.int(1_000, 10_000)
    const archivedAt = rng.bool(0.3) ? undefined : rng.int(1_000, 10_000)
    const lastActivityAt = rng.bool(0.3) ? undefined : rng.int(1_000, 10_000)
    rows.push({
      id,
      ...(title === undefined ? {} : { title }),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(archivedAt === undefined ? {} : { archivedAt }),
      ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      workspaceIds: [],
      archived: rng.bool(0.5),
      lastActivityReliable: true,
      running: false,
      blank: false,
      childIds: [],
      childCount: 0,
      issues: [],
    })
  }
  return { rows, key: rng.pick(KEYS), dir: rng.pick(DIRS) }
}

function numericField(row: ArchiveSessionRow, key: Exclude<SortKey, 'title'>): number | undefined {
  if (key === 'size') return row.sizeBytes
  if (key === 'lastActivity') return row.lastActivityAt
  if (key === 'archivedAt') return row.archivedAt
  return row.createdAt
}

describe('session-archive sortRows strict weak order properties', () => {
  it('user sorting archive rows gets a non-mutating, idempotent permutation with missing values always placed last', () => {
    // Given random session rows with optional sizeBytes and timestamps, across every sort key and direction
    const arbInput = { generate: (rng: Prng) => genRows(rng) }
    // When sortRows runs once and then a second time on its own output
    const report = forAll(arbInput, ({ rows, key, dir }) => {
      const beforeIds = rows.map(r => r.id)
      const sorted = sortRows(rows, key, dir)
      const resorted = sortRows(sorted, key, dir)

      // Then the input array is unchanged, the output is a permutation, and sorting is idempotent
      expect(rows.map(r => r.id)).toEqual(beforeIds)
      expect(sorted.map(r => r.id).sort()).toEqual([...beforeIds].sort())
      expect(resorted.map(r => r.id)).toEqual(sorted.map(r => r.id))

      // And pairwise ordering obeys the declared key, direction, id tie-break and missing-last rule
      const sign = dir === 'asc' ? 1 : -1
      for (let i = 1; i < sorted.length; i += 1) {
        const prev = sorted[i - 1]!
        const curr = sorted[i]!
        if (key === 'title') {
          const pt = prev.title ?? ''
          const ct = curr.title ?? ''
          if (pt !== ct) expect(sign * pt.localeCompare(ct)).toBeLessThanOrEqual(0)
          else expect(prev.id.localeCompare(curr.id)).toBeLessThanOrEqual(0)
          continue
        }
        const pv = numericField(prev, key)
        const cv = numericField(curr, key)
        if (pv === undefined) {
          expect(cv).toBeUndefined()
          expect(prev.id.localeCompare(curr.id)).toBeLessThanOrEqual(0)
        } else if (cv !== undefined) {
          if (pv !== cv) expect(sign * (pv - cv)).toBeLessThanOrEqual(0)
          else expect(prev.id.localeCompare(curr.id)).toBeLessThanOrEqual(0)
        }
      }
    }, { seed: 0x5a7001, runs: 400 })
    expect(report.passed).toBe(400)
  })
})
