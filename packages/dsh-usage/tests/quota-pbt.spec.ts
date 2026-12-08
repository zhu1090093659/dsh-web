import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { quotaUsedPercent } from '../src/core/adapters.ts'

describe('usage quota percentage properties', () => {
  it('user querying quotaUsedPercent with any finite positive limit receives a finite value in [0, 100]', () => {
    // Given arbitrary numeric or stringified used/remaining values and positive limits
    const arbCase = {
      generate(rng: Prng) {
        const limit = rng.int(1, 10_000_000) / rng.pick([1, 10, 100])
        const used = rng.bool(0.7) ? (rng.int(-500_000, 15_000_000) / 100) : undefined
        const remaining = rng.bool(0.7) ? (rng.int(-500_000, 15_000_000) / 100) : undefined
        return {
          used: rng.bool(0.3) && used !== undefined ? String(used) : used,
          remaining: rng.bool(0.3) && remaining !== undefined ? String(remaining) : remaining,
          limit: rng.bool(0.3) ? String(limit) : limit,
        }
      },
    }
    // When quotaUsedPercent computes the percentage
    const report = forAll(arbCase, ({ used, remaining, limit }) => {
      const pct = quotaUsedPercent(used, remaining, limit)
      // Then either both inputs were absent (undefined) or the result lies inside [0, 100]
      if (used === undefined && remaining === undefined) {
        expect(pct).toBeUndefined()
      } else {
        expect(typeof pct).toBe('number')
        expect(Number.isFinite(pct)).toBe(true)
        expect(pct!).toBeGreaterThanOrEqual(0)
        expect(pct!).toBeLessThanOrEqual(100)
      }
    }, { seed: 0x0a9e01, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('user sees quotaUsedPercent increase monotonically with usage and agree with complementary remaining', () => {
    // Given ordered usage values u1 <= u2 and a positive limit
    const arbPair = {
      generate(rng: Prng) {
        const limit = rng.int(1, 1_000_000)
        const a = rng.int(-100_000, 1_200_000)
        const b = rng.int(-100_000, 1_200_000)
        return { limit, u1: Math.min(a, b), u2: Math.max(a, b) }
      },
    }
    // When quotaUsedPercent is evaluated for u1, u2 and remaining = limit - u1
    const report = forAll(arbPair, ({ limit, u1, u2 }) => {
      const p1 = quotaUsedPercent(u1, undefined, limit)!
      const p2 = quotaUsedPercent(u2, undefined, limit)!
      const pRem = quotaUsedPercent(undefined, limit - u1, limit)!
      // Then p1 <= p2 and p1 agrees with the remaining-based formula within rounding tolerance
      expect(p1).toBeLessThanOrEqual(p2)
      expect(Math.abs(p1 - pRem)).toBeLessThanOrEqual(0.2)
    }, { seed: 0x0a9e02, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('user querying quotaUsedPercent with zero, negative, NaN or non-finite limits receives undefined', () => {
    // Given invalid limits including zero, negative numbers, NaN, Infinity and arbitrary text
    const badLimits: readonly unknown[] = [0, -0, -1, -1e9, Number.NaN, Infinity, -Infinity, null, undefined, '', 'abc', {}]
    const arbBad = {
      generate(rng: Prng) {
        return {
          used: rng.int(0, 1000),
          remaining: rng.int(0, 1000),
          limit: rng.pick(badLimits),
        }
      },
    }
    // When quotaUsedPercent is called
    const report = forAll(arbBad, ({ used, remaining, limit }) => {
      // Then it always returns undefined
      expect(quotaUsedPercent(used, remaining, limit)).toBeUndefined()
    }, { seed: 0x0a9e03, runs: 150 })
    expect(report.passed).toBe(150)
  })
})
