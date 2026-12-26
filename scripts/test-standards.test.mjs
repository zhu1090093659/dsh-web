/**
 * Unit tests for the test-standards gate core: the three-view scanner, test
 * extraction, every rule detector, the waiver markers, lane scoping and the
 * baseline ratchet. The end-to-end gate itself is pnpm test:standards.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RULES,
  assertBaselineWriteAllowed,
  diffAgainstBaseline,
  extractTests,
  fileWaived,
  isBusinessLane,
  lineOf,
  lineStarts,
  matchPair,
  matchersIn,
  normalizeCounts,
  scanFile,
  scanSource,
  serializeBaseline,
  writeBaseline,
} from './test-standards.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url).replace(/\.test\.mjs$/, '.mjs')
const REAL_BASELINE_PATH = join(dirname(SCRIPT_PATH), 'test-standards-baseline.json')

const SCRIPT_RULES = RULES.filter((rule) => rule !== 'bdd-title' && rule !== 'given-when-then')

function violations(source, options) {
  const found = scanFile(source, options).violations
  const counts = {}
  for (const [rule, list] of Object.entries(found)) counts[rule] = list.length
  return counts
}

describe('scanSource', () => {
  it('blanks comments without moving offsets or line numbers', () => {
    const source = ['const a = 1 // trailing', '/* block', '   still block */', 'const b = 2'].join('\n')
    const views = scanSource(source)
    assert.equal(views.code.length, source.length)
    assert.equal(views.code.split('\n').length, source.split('\n').length)
    assert.ok(!views.code.includes('trailing'))
    assert.ok(!views.code.includes('still block'))
    assert.ok(views.code.includes('const b = 2'))
  })

  it('keeps string contents in code and blanks them in masked', () => {
    const views = scanSource("const s = 'setTimeout(boom)'")
    assert.ok(views.code.includes('setTimeout(boom)'))
    assert.ok(!views.masked.includes('setTimeout'))
  })

  it('does not read a slash inside a regex literal as a comment', () => {
    const views = scanSource('const re = /a\\/\\/b/g\nconst after = 1')
    assert.ok(views.code.includes('const after = 1'))
    assert.ok(views.masked.includes('const after = 1'))
  })

  it('does not read division as a regex literal', () => {
    const views = scanSource('const half = total / 2\nconst next = 1')
    assert.ok(views.code.includes('const next = 1'))
    assert.ok(views.masked.includes('const next = 1'))
  })

  it('keeps a template interpolation as code', () => {
    const views = scanSource('const m = `v=${value`')
    assert.ok(views.masked.includes('value'))
    assert.ok(!views.masked.includes('v='))
  })
})

describe('extractTests', () => {
  it('reads the title, the first line and the argument span', () => {
    const tests = extractTests(scanSource("it('rejects a bad token', () => {\n  expect(1).toBe(1)\n})"))
    assert.equal(tests.length, 1)
    assert.equal(tests[0].title, 'rejects a bad token')
    assert.equal(tests[0].line, 1)
    assert.equal(tests[0].endLine, 3)
    assert.ok(tests[0].bodyMasked.includes('toBe'))
  })

  it('is not desynced by parentheses inside a title', () => {
    const tests = extractTests(scanSource("it('user (admin) sees it', () => { expect(1).toBe(1) })"))
    assert.equal(tests.length, 1)
    assert.equal(tests[0].title, 'user (admin) sees it')
    assert.ok(tests[0].bodyMasked.includes('toBe'))
  })

  it('skips suite and hook heads', () => {
    const tests = extractTests(scanSource("test.describe('suite', () => { test.beforeEach(() => {}) })\nit('x', () => {})"))
    assert.equal(tests.length, 1)
    assert.equal(tests[0].title, 'x')
  })

  it('reads the title of an each table head', () => {
    const tests = extractTests(scanSource('it.each([[1]])("user sees %i", () => {})'))
    assert.equal(tests.length, 1)
    assert.equal(tests[0].title, 'user sees %i')
  })

  it('leaves a computed title unset', () => {
    const tests = extractTests(scanSource('it(someName, () => {})'))
    assert.equal(tests[0].title, null)
  })
})

describe('rule detection', () => {
  it('flags a wait but not the same text inside a fixture string', () => {
    assert.deepEqual(violations("it('x', () => { setTimeout(f, 10) })", { rules: SCRIPT_RULES }), { 'no-arbitrary-sleep': 1 })
    assert.deepEqual(violations('it("x", () => { const s = "setTimeout(f, 10)" })', { rules: SCRIPT_RULES }), {})
  })

  it('flags module and method mocking', () => {
    const counts = violations("vi.mock('./db')\nvi.spyOn(service, 'save')", { rules: SCRIPT_RULES })
    assert.deepEqual(counts, { 'no-ad-hoc-mock': 2 })
  })

  it('flags tautological assertions', () => {
    const counts = violations("it('user loads', () => { expect(result).toBeDefined() })")
    assert.equal(counts['tautological-assertion'], 1)
  })

  it('flags direct local shell spawns but not Node fixtures, remote strings or comments', () => {
    const rules = ['no-hardcoded-sh-spawn']
    const direct = [
      "execFileSync('/bin/sh', ['-c', script])",
      "spawn('sh', ['-c', script])",
      "spawnSync(\"/bin/bash\", args)",
      "execSync('/bin/sh -c ls')",
    ].join('\n')
    assert.deepEqual(violations(direct, { rules }), { 'no-hardcoded-sh-spawn': 4 })
    const portable = [
      "execFileSync(process.execPath, ['fixture.mjs'])",
      "spawn(posixShellPath(), ['-s'])",
      "const remote = 'ssh host sh -c ok'",
      "// execFileSync('/bin/sh') in prose comment",
      '/* spawn("sh") inside block comment */',
      'const fixtureText = "execFileSync(\'/bin/sh\', [\'-c\', x])"',
    ].join('\n')
    assert.deepEqual(violations(portable, { rules }), {})
    assert.ok(RULES.includes('no-hardcoded-sh-spawn'))
  })

  it('applies line waivers to direct shell spawns in platform-guarded fixtures', () => {
    const source = "execFileSync('/bin/sh', ['-c', cmd]) // test-standards-allow: POSIX sshd harness guarded on win32"
    assert.deepEqual(violations(source, { rules: ['no-hardcoded-sh-spawn'] }), {})
  })

  it('requires a role-prefixed title in the business lane', () => {
    assert.equal(violations("it('rejects a bad token', () => {})")['bdd-title'], 1)
    assert.equal(violations("it('user with a bad token is rejected', () => {})")['bdd-title'], undefined)
  })

  it('requires Given, When and Then in the body', () => {
    const structured = "it('user retrying pays once', () => {\n  // Given a stored order\n  // When the user retries\n  // Then one order exists\n})"
    assert.equal(violations(structured)['given-when-then'], undefined)
    assert.equal(violations("it('user retrying pays once', () => {})")['given-when-then'], 1)
  })

  it('flags a call-count-only test but not one asserting state or payload', () => {
    assert.equal(violations("it('user saves', () => { expect(db.save).toHaveBeenCalledTimes(1) })")['call-count-only-assertion'], 1)
    const state = "it('user saves', () => { expect(db.save).toHaveBeenCalledTimes(1); expect(row.count).toBe(1) })"
    assert.equal(violations(state)['call-count-only-assertion'], undefined)
    const payload = "it('user saves', () => { expect(db.save).toHaveBeenCalledWith({ id: 1 }) })"
    assert.equal(violations(payload)['call-count-only-assertion'], undefined)
  })
})

describe('waivers', () => {
  it('honors a trailing marker on the physical line', () => {
    const source = "it('x', () => { setTimeout(f, 10) }) // test-standards-allow: legacy poll interval"
    assert.deepEqual(violations(source, { rules: SCRIPT_RULES }), {})
  })

  it('honors a leading block marker for the whole file', () => {
    const source = "// test-standards-allow: vendored compatibility fixture\nit('x', () => { setTimeout(f, 10) })"
    assert.deepEqual(violations(source, { rules: SCRIPT_RULES }), {})
  })

  it('does not waive a file when the marker is not in the leading block', () => {
    const source = "import x from 'y'\n// test-standards-allow: too late\nit('x', () => { setTimeout(f, 10) })"
    assert.deepEqual(violations(source, { rules: SCRIPT_RULES }), { 'no-arbitrary-sleep': 1 })
    assert.equal(fileWaived(source.split('\n')), false)
  })
})

describe('lane scoping', () => {
  it('splits business lanes from repository tooling', () => {
    assert.equal(isBusinessLane('packages/dsh-market/tests/routes.spec.ts'), true)
    assert.equal(isBusinessLane('tests/e2e/mount.e2e.ts'), true)
    assert.equal(isBusinessLane('scripts/market-worker.test.mjs'), false)
    assert.equal(isBusinessLane('shared/tests/fixtures-golden.spec.ts'), false)
  })
})

describe('diffAgainstBaseline', () => {
  const baseline = { version: 1, rules: RULES, files: { 'a.spec.ts': { 'no-arbitrary-sleep': 2 } } }

  it('reports a grown count as a regression', () => {
    const { regressions, improvements } = diffAgainstBaseline({ 'a.spec.ts': { 'no-arbitrary-sleep': 3 } }, baseline)
    assert.deepEqual(regressions, [{ file: 'a.spec.ts', rule: 'no-arbitrary-sleep', before: 2, after: 3 }])
    assert.deepEqual(improvements, [])
  })

  it('reports an unrecorded file as new debt', () => {
    const { regressions } = diffAgainstBaseline({ 'new.spec.ts': { 'bdd-title': 1 } }, baseline)
    assert.deepEqual(regressions, [{ file: 'new.spec.ts', rule: 'bdd-title', before: 0, after: 1 }])
  })

  it('reports a shrunken count as ratchet-down', () => {
    const { improvements } = diffAgainstBaseline({ 'a.spec.ts': { 'no-arbitrary-sleep': 1 } }, baseline)
    assert.deepEqual(improvements, [{ file: 'a.spec.ts', rule: 'no-arbitrary-sleep', before: 2, after: 1 }])
  })

  it('accepts an unchanged baseline', () => {
    const { regressions, improvements } = diffAgainstBaseline({ 'a.spec.ts': { 'no-arbitrary-sleep': 2 } }, baseline)
    assert.deepEqual([regressions, improvements], [[], []])
  })
})

describe('helpers', () => {
  it('matches nested bracket pairs', () => {
    assert.equal(matchPair('(a(b)c)', 0), 6)
    assert.equal(matchPair('(a(b)c)', 2), 4)
    assert.equal(matchPair('(unclosed', 0), -1)
  })

  it('maps offsets to 1-based line numbers', () => {
    const starts = lineStarts('a\nbb\nccc')
    assert.equal(lineOf(starts, 0), 1)
    assert.equal(lineOf(starts, 2), 2)
    assert.equal(lineOf(starts, 5), 3)
  })

  it('collects only assertion matchers from a body', () => {
    const found = matchersIn('expect(x).toHaveBeenCalledTimes(2); rows.map((y) => y)')
    assert.deepEqual([...found], ['toHaveBeenCalledTimes'])
  })
})

describe('baseline write guards', () => {
  const previous = {
    'packages/a/tests/a.spec.ts': { 'no-arbitrary-sleep': 3, 'no-ad-hoc-mock': 1 },
  }

  it('allows decreases, removals and unchanged counts by default', () => {
    const next = { 'packages/a/tests/a.spec.ts': { 'no-arbitrary-sleep': 2, 'no-ad-hoc-mock': 1 } }
    assert.doesNotThrow(() => assertBaselineWriteAllowed(previous, next))
    assert.doesNotThrow(() => assertBaselineWriteAllowed(previous, {}))
    assert.doesNotThrow(() => assertBaselineWriteAllowed(previous, next, { allowIncrease: false }))
  })

  it('rejects increases on existing files and on unrecorded files without allowIncrease', () => {
    assert.throws(
      () => assertBaselineWriteAllowed(previous, { 'packages/a/tests/a.spec.ts': { 'no-arbitrary-sleep': 4 } }),
      /no-arbitrary-sleep 3 -> 4/,
    )
    assert.throws(
      () => assertBaselineWriteAllowed(previous, { 'packages/b/tests/b.spec.ts': { 'bdd-title': 1 } }),
      /packages\/b\/tests\/b\.spec\.ts bdd-title 0 -> 1/,
    )
  })

  it('allows increases only when allowIncrease is set', () => {
    const next = {
      'packages/a/tests/a.spec.ts': { 'no-arbitrary-sleep': 5 },
      'packages/b/tests/b.spec.ts': { 'bdd-title': 2 },
    }
    assert.doesNotThrow(() => assertBaselineWriteAllowed(previous, next, { allowIncrease: true }))
  })

  it('prunes zero-count entries, round-trips byte-identically and never writes on rejected increase', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-test-standards-base-'))
    try {
      const baselinePath = join(dir, 'baseline.json')
      const initialCounts = {
        'b.spec.ts': { 'no-arbitrary-sleep': 2, 'tautological-assertion': 0 },
        'a.spec.ts': { 'bdd-title': 1 },
        'zero.spec.ts': { 'bdd-title': 0 },
      }
      writeBaseline(initialCounts, baselinePath)
      const initialText = readFileSync(baselinePath, 'utf8')
      const parsed = JSON.parse(initialText)
      assert.deepEqual(Object.keys(parsed.files), ['a.spec.ts', 'b.spec.ts'])
      assert.equal(serializeBaseline(normalizeCounts(parsed.files)), initialText)

      const increased = { ...initialCounts, 'a.spec.ts': { 'bdd-title': 2 } }
      assert.throws(() => {
        assertBaselineWriteAllowed(parsed.files, increased)
        writeBaseline(increased, baselinePath)
      })
      assert.equal(readFileSync(baselinePath, 'utf8'), initialText)

      const decreased = { 'b.spec.ts': { 'no-arbitrary-sleep': 1, 'tautological-assertion': 0 } }
      assert.doesNotThrow(() => assertBaselineWriteAllowed(parsed.files, decreased))
      writeBaseline(decreased, baselinePath)
      assert.deepEqual(JSON.parse(readFileSync(baselinePath, 'utf8')).files, {
        'b.spec.ts': { 'no-arbitrary-sleep': 1 },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects --write-baseline with path filters and --allow-increase without write before touching baseline', () => {
    const before = readFileSync(REAL_BASELINE_PATH, 'utf8')
    const filtered = spawnSync(process.execPath, [SCRIPT_PATH, '--write-baseline', 'dsh-usage'], { encoding: 'utf8' })
    assert.equal(filtered.status, 1)
    assert.ok((filtered.stdout + filtered.stderr).includes('refuse --write-baseline with path filters: it would drop unfiltered baseline entries; run without filters'))

    const misuse = spawnSync(process.execPath, [SCRIPT_PATH, '--allow-increase'], { encoding: 'utf8' })
    assert.equal(misuse.status, 1)
    assert.ok((misuse.stdout + misuse.stderr).includes('--allow-increase is only valid together with --write-baseline'))

    const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' })
    assert.equal(help.status, 0)
    assert.ok(help.stdout.includes('--allow-increase'))
    assert.equal(readFileSync(REAL_BASELINE_PATH, 'utf8'), before)
  })
})
