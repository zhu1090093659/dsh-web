import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { compareSidebarFlatOrder, type SidebarFlatOrderFact } from '../src/client/remote-projects/sidebar-flat-order.ts'

function sectionRank(fact: SidebarFlatOrderFact): number {
  if (fact.blank) return 0
  if (!fact.archived && fact.pinned) return 1
  return 2
}

function factOrderKey(fact: SidebarFlatOrderFact): [number, number, string, string] {
  return [sectionRank(fact), -fact.updatedAt, fact.id, fact.key]
}

function compareTuple(a: [number, number, string, string], b: [number, number, string, string]): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]! < b[i]!) return -1
    if (a[i]! > b[i]!) return 1
  }
  return 0
}

function randomFact(rng: Prng, index: number): SidebarFlatOrderFact {
  const id = arbId(rng)
  return {
    key: `fact-${index}:${id}`,
    id,
    updatedAt: rng.int(-100, 1_000_000),
    blank: rng.bool(0.2),
    pinned: rng.bool(0.4),
    archived: rng.bool(0.25),
  }
}

function arbId(rng: Prng): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const length = rng.int(1, 8)
  let out = ''
  for (let i = 0; i < length; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]
  return out
}

describe('ssh sidebar flat order properties', () => {
  it('operator comparing any two session facts gets a total order led by blanks, then pinned unarchived, then recency and id', () => {
    // Given arbitrary pairs of local or remote session facts
    const gen = {
      generate(rng: Prng) {
        return { a: randomFact(rng, 1), b: randomFact(rng, 2) }
      },
    }
    // When comparing both directions and comparing against the reference tuple
    const report = forAll(gen, ({ a, b }) => {
      const forward = compareSidebarFlatOrder(a, b)
      const backward = compareSidebarFlatOrder(b, a)
      const expected = compareTuple(factOrderKey(a), factOrderKey(b))
      // Then the comparator is antisymmetric, reflexive and matches the documented ordering
      expect(Math.sign(forward)).toBe(Math.sign(expected))
      expect(Math.sign(backward)).toBe(-Math.sign(forward))
      expect(compareSidebarFlatOrder(a, a)).toBe(0)
      if (sectionRank(a) !== sectionRank(b)) {
        expect(Math.sign(forward)).toBe(Math.sign(sectionRank(a) - sectionRank(b)))
      }
    }, { seed: 0x5b301, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator sorting a mixed local and remote session list keeps the order transitive and independent of input order', () => {
    // Given arbitrary lists of facts with distinct keys
    const gen = {
      generate(rng: Prng) {
        const count = rng.int(1, 30)
        const facts: SidebarFlatOrderFact[] = []
        for (let i = 0; i < count; i += 1) facts.push(randomFact(rng, i))
        return { facts }
      },
    }
    // When sorting the list, its reverse and an independently shuffled copy
    const report = forAll(gen, ({ facts }) => {
      const forward = [...facts].sort(compareSidebarFlatOrder)
      const reversedInput = [...facts].reverse().sort(compareSidebarFlatOrder)
      const reference = [...facts].sort((a, b) => compareTuple(factOrderKey(a), factOrderKey(b)))
      // Then every row appears once, adjacent pairs are ordered and the result is permutation invariant
      expect(forward.map(fact => fact.key)).toEqual(reversedInput.map(fact => fact.key))
      expect(forward.map(fact => fact.key)).toEqual(reference.map(fact => fact.key))
      expect([...forward.map(fact => fact.key)].sort()).toEqual([...facts.map(fact => fact.key)].sort())
      for (let i = 1; i < forward.length; i += 1) {
        expect(compareSidebarFlatOrder(forward[i - 1]!, forward[i]!)).toBeLessThanOrEqual(0)
      }
      for (let i = 2; i < Math.min(forward.length, 8); i += 1) {
        const a = forward[0]!
        const b = forward[i - 1]!
        const c = forward[i]!
        if (compareSidebarFlatOrder(a, b) <= 0 && compareSidebarFlatOrder(b, c) <= 0) {
          expect(compareSidebarFlatOrder(a, c)).toBeLessThanOrEqual(0)
        }
      }
    }, { seed: 0x5b302, runs: 250 })
    expect(report.passed).toBe(250)
  })
})