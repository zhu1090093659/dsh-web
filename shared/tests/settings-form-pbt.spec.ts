import { describe, expect, it } from 'vitest'
import { numberField } from '../client/settings/settings-form.ts'
import { arb, forAll } from '../testing/pbt.ts'

describe('settings-form numberField properties (F08)', () => {
  it('user sees valid bounded integers round-trip through format and parse while out-of-range drafts are rejected', () => {
    // Given arbitrary integer bounds [lo, hi] and candidate values inside and outside [lo, hi]
    const gen = arb.record({
      lo: arb.integer(-1000, 0),
      span: arb.integer(0, 1000),
      offset: arb.integer(-500, 1500),
    })

    // When formatting and parsing values with integer numberField
    const report = forAll(gen, ({ lo, span, offset }) => {
      const hi = lo + span
      const spec = numberField('count', { integer: true, min: lo, max: hi })
      expect(spec.parse('')).toEqual({ kind: 'clear' })
      const candidate = lo + offset
      const parsed = spec.parse(spec.format(candidate))
      if (candidate >= lo && candidate <= hi) {
        expect(parsed).toEqual({ kind: 'set', value: candidate })
      } else {
        expect(parsed).toBeUndefined()
      }
      expect(spec.parse('NaN')).toBeUndefined()
      expect(spec.parse('Infinity')).toBeUndefined()
      expect(spec.parse(`${lo}.5`)).toBeUndefined()
    }, { seed: 9401, runs: 300 })

    // Then in-range integers round-trip cleanly and non-integers/out-of-bounds stay rejected
    expect(report.passed).toBe(300)
  })
})
