import semver from 'semver'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { compareVersions, parseDshVersion } from '../src/core/version.ts'

const versionArb = arb.map(
  arb.record({
    major: arb.integer(0, 5),
    minor: arb.integer(0, 9),
    patch: arb.integer(0, 9),
    pre: arb.constantFrom('', '-alpha.1', '-alpha.2', '-alpha.10', '-beta.1', '-rc.1', '-rc.5', '-0', '-1'),
  }),
  ({ major, minor, patch, pre }) => `${major}.${minor}.${patch}${pre}`,
)

describe('plugin-manager semver ordering properties (F16)', () => {
  it('operator sees compareVersions satisfy total-order axioms and match semver oracle', () => {
    // Given arbitrary triples of release and prerelease DSH versions
    const gen = arb.record({ a: versionArb, b: versionArb, c: versionArb })

    // When comparing all pairs and checking against the standard semver comparator
    const report = forAll(gen, ({ a, b, c }) => {
      expect(parseDshVersion(a)?.major).toBeGreaterThanOrEqual(0)
      expect(compareVersions(a, a)).toBe(0)
      const ab = compareVersions(a, b)!
      const ba = compareVersions(b, a)!
      expect(ab + ba).toBe(0)
      expect(ab).toBe(semver.compare(a, b))
      const bc = compareVersions(b, c)!
      const ac = compareVersions(a, c)!
      if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0)
      if (ab >= 0 && bc >= 0) expect(ac).toBeGreaterThanOrEqual(0)
    }, { seed: 9201, runs: 400 })

    // Then reflexivity, antisymmetry, transitivity, and semver equivalence hold everywhere
    expect(report.passed).toBe(400)
  })
})
