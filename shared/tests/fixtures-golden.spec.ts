import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertGolden, formatGoldenDiff, GOLDEN_UPDATE_ENV } from '../testing/golden.ts'
import { loadFixtureCases } from '../testing/fixtures.ts'

function withEnv(patch: Record<string, string | undefined>, run: () => void): void {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key]
  }
  try {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    run()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function inTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fixtures-golden-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('loadFixtureCases', () => {
  it('loads the checked-in cross-language fixtures above their explicit floors', () => {
    // Given the fixtures directory shipped under shared/testing/fixtures
    const options = { minimum: 1 }

    // When the named fixture envelopes are loaded
    const errors = loadFixtureCases('team-hub-errors', { ...options, minimum: 29 })
    const frames = loadFixtureCases('team-hub-server-frames', { ...options, minimum: 16 })

    // Then both are non-empty and satisfy their declared and caller floors
    expect(errors.cases.length).toBeGreaterThan(0)
    expect(errors.cases.length).toBeGreaterThanOrEqual(29)
    expect(frames.cases.length).toBeGreaterThan(0)
    expect(frames.cases.length).toBeGreaterThanOrEqual(16)
  })

  it('rejects empty tables, undersized tables and malformed envelopes', () => {
    // Given a scratch fixture directory
    inTempDir(dir => {
      const write = (name: string, value: unknown): void => {
        writeFileSync(join(dir, name + '.cases.json'), JSON.stringify(value), 'utf8')
      }
      write('empty-table', { minCases: 2, cases: [] })
      write('zero-floor', { minCases: 0, cases: [{ id: 'a' }, { id: 'b' }] })
      write('below-min-cases', { minCases: 4, cases: [{ id: 'a' }, { id: 'b' }] })
      write('duplicate-ids', { minCases: 2, cases: [{ id: 'a' }, { id: 'a' }] })
      write('missing-id', { minCases: 2, cases: [{ id: 'a' }, {}] })
      write('non-object-entry', { minCases: 2, cases: [{ id: 'a' }, 7] })

      // When each invalid fixture is loaded against a caller floor
      const load = (name: string, minimum = 2): (() => unknown) => () => loadFixtureCases(name, { dir, minimum })

      // Then every fail-open shape is refused with its reason
      expect(load('empty-table')).toThrow(/must not be empty/)
      expect(load('zero-floor')).toThrow(/minCases must be an integer >= 2/)
      expect(load('below-min-cases')).toThrow(/below required floor 4/)
      expect(load('duplicate-ids')).toThrow(/repeats case id a/)
      expect(load('missing-id')).toThrow(/non-empty string id/)
      expect(load('non-object-entry')).toThrow(/entries must be objects/)
      write('valid-pair', { minCases: 2, cases: [{ id: 'a' }, { id: 'b' }] })
      expect(load('valid-pair', 3)).toThrow(/below required floor 3/)
      expect(load('Not Kebab')).toThrow(/kebab-case/)
    })
  })
})

describe('assertGolden', () => {
  it('compares byte-for-byte without updating when the update env is unset or non-boolean', () => {
    // Given an existing golden file and no enabled update flag
    inTempDir(dir => {
      const goldenPath = join(dir, 'sample.golden.json')
      writeFileSync(goldenPath, '{"a":1}\n', 'utf8')

      // When matching and mismatching payloads are asserted under non-update flags
      withEnv({ [GOLDEN_UPDATE_ENV]: undefined, CI: undefined }, () => {
        assertGolden({ name: 'sample', actual: '{"a":1}\n', goldenPath })
      })
      withEnv({ [GOLDEN_UPDATE_ENV]: '0', CI: undefined }, () => {
        expect(() => assertGolden({ name: 'sample', actual: '{"a":2}\n', goldenPath })).toThrow(/differential mismatch/)
      })
      withEnv({ [GOLDEN_UPDATE_ENV]: 'yes', CI: undefined }, () => {
        expect(() => assertGolden({ name: 'sample', actual: '{"a":2}\n', goldenPath })).toThrow(/differential mismatch/)
      })

      // Then the committed bytes are untouched and the mismatch carried a diff
      expect(readFileSync(goldenPath, 'utf8')).toBe('{"a":1}\n')
    })
  })

  it('refuses missing goldens and CI updates and only writes locally on explicit opt-in', () => {
    // Given a path with no golden file yet
    inTempDir(dir => {
      const goldenPath = join(dir, 'nested', 'sample.golden.json')

      // When an update is attempted in CI and then locally with the explicit flag
      withEnv({ [GOLDEN_UPDATE_ENV]: '1', CI: 'true' }, () => {
        expect(() => assertGolden({ name: 'sample', actual: 'first\n', goldenPath })).toThrow(/refusing to update .* in CI/)
      })
      expect(() => assertGolden({ name: 'sample', actual: 'first\n', goldenPath })).toThrow(/missing golden file/)
      withEnv({ [GOLDEN_UPDATE_ENV]: 'true', CI: '' }, () => {
        assertGolden({ name: 'sample', actual: 'first\n', goldenPath })
      })
      withEnv({ [GOLDEN_UPDATE_ENV]: '1', CI: 'false' }, () => {
        assertGolden({ name: 'sample', actual: 'second\n', goldenPath })
      })

      // Then CI never wrote anything and only local explicit updates landed on disk
      expect(readFileSync(goldenPath, 'utf8')).toBe('second\n')
    })
  })

  it('supports a per-suite explicit update variable and reports changed line diffs', () => {
    // Given a custom update variable and an existing golden
    inTempDir(dir => {
      const goldenPath = join(dir, 'custom.golden.txt')
      writeFileSync(goldenPath, 'one\ntwo\nthree\n', 'utf8')

      // When the custom variable opts in and the output changes one line
      withEnv({ GOLDEN_UPDATE_SAMPLE: '1', CI: undefined }, () => {
        assertGolden({ name: 'custom', actual: 'one\nTWO\nthree\n', goldenPath, updateEnv: 'GOLDEN_UPDATE_SAMPLE' })
      })

      // Then the custom golden holds the new bytes and the diff names removed and added lines
      expect(readFileSync(goldenPath, 'utf8')).toBe('one\nTWO\nthree\n')
      const diff = formatGoldenDiff('one\ntwo\nthree\n', 'one\nTWO\nthree\n')
      expect(diff).toContain('- two')
      expect(diff).toContain('+ TWO')
      expect(formatGoldenDiff('same', 'same')).toBe('(identical)')
    })
  })
})
