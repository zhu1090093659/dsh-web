import test from 'node:test'
import assert from 'node:assert/strict'
import { auditFixtureSet, auditRepository, auditTestSource } from './golden-discipline.mjs'

const GOOD_TS = [{ path: 'packages/x/tests/a.spec.ts', content: "loadFixtureCases('alpha-beta', { minimum: 3 })" }]
const GOOD_GO = [{ path: 'team-hub/go/internal/hub/a_test.go', content: 'os.ReadFile("alpha-beta.cases.json")' }]

function fixtureFile(overrides = {}) {
  const body = {
    minCases: 3,
    cases: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    ...overrides,
  }
  return [{ name: 'alpha-beta.cases.json', content: JSON.stringify(body) }]
}

function rulesOf(violations) {
  return violations.map(item => item.rule).sort()
}

test('repository passes golden and shared-fixture discipline gate', () => {
  const report = auditRepository()
  assert.deepEqual(report.violations, [])
  assert.equal(report.fixtureCount >= 2, true)
  assert.equal(report.testCount > 100, true)
})

test('fixture set accepts a well-formed fixture co-read by TS and Go', () => {
  assert.deepEqual(auditFixtureSet(fixtureFile(), GOOD_TS, GOOD_GO, { requireNonEmpty: true }), [])
})

test('fixture set rejects missing directory, bad names and invalid envelopes', () => {
  assert.deepEqual(rulesOf(auditFixtureSet([], [], [], { requireNonEmpty: true })), ['fixture-directory-empty'])
  const badName = auditFixtureSet([{ name: 'Bad_Name.json', content: '{}' }], GOOD_TS, GOOD_GO)
  assert.deepEqual(rulesOf(badName), ['fixture-naming'])

  assert.deepEqual(rulesOf(auditFixtureSet([{ name: 'alpha-beta.cases.json', content: '{' }], GOOD_TS, GOOD_GO)), ['fixture-invalid-json'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile({ minCases: 1 }), GOOD_TS, GOOD_GO)), ['fixture-min-cases-floor'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile({ cases: [] }), GOOD_TS, GOOD_GO)), ['fixture-cases-empty'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile({ cases: [{ id: 'a' }, { id: 'b' }] }), GOOD_TS, GOOD_GO)), ['fixture-below-min-cases'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile({ cases: [{ id: 'a' }, { id: 'a' }, { id: 'c' }] }), GOOD_TS, GOOD_GO)), ['fixture-case-id'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile({ cases: [{ id: '' }, { id: 'b' }, { id: 'c' }] }), GOOD_TS, GOOD_GO)), ['fixture-case-id'])
})

test('fixture set requires both TS and Go readers so co-reading cannot silently drop', () => {
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile(), [], GOOD_GO)), ['fixture-not-read-by-ts'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile(), GOOD_TS, [])), ['fixture-not-read-by-go'])
  assert.deepEqual(rulesOf(auditFixtureSet(fixtureFile(), [], [])), ['fixture-not-read-by-go', 'fixture-not-read-by-ts'])
})

test('test source audit bans vitest snapshots and direct golden writes', () => {
  assert.deepEqual(rulesOf(auditTestSource('packages/x/tests/a.spec.ts', 'expect(render()).toMatchSnapshot()')), ['no-implicit-snapshot'])
  assert.deepEqual(rulesOf(auditTestSource('packages/x/tests/a.spec.ts', 'expect(render()).toMatchInlineSnapshot("x")')), ['no-implicit-snapshot'])
  assert.deepEqual(rulesOf(auditTestSource('packages/x/tests/a.spec.ts', '// toMatchSnapshot() is banned here')), [])
  assert.deepEqual(rulesOf(auditTestSource('packages/x/tests/a.spec.ts', "writeFileSync('tests/golden/a.golden.json', text)")), ['direct-golden-write'])
  const insideString = auditTestSource('packages/x/tests/a.spec.ts', 'const doc = "writeFileSync(\\\'a.golden.json\\\', x)"')
  assert.deepEqual(insideString, [])
})

test('test source audit requires PBT and an independent oracle for committed goldens only', () => {
  const goldenCall = 'assertGolden({ name: "a", actual, goldenPath: "tests/golden/a.golden.json" })'
  const onlyGolden = auditTestSource('packages/x/tests/g.spec.ts', goldenCall)
  assert.deepEqual(rulesOf(onlyGolden), ['golden-without-oracle', 'golden-without-pbt'])

  const goldenAndPbt = auditTestSource('packages/x/tests/g.spec.ts', 'forAll(arbInt, x => x === x); ' + goldenCall)
  assert.deepEqual(rulesOf(goldenAndPbt), ['golden-without-oracle'])

  const complete = auditTestSource(
    'packages/x/tests/g.spec.ts',
    'function oracleValue(x) { return x } forAll(arbInt, x => oracleValue(x) === x); ' + goldenCall,
  )
  assert.deepEqual(complete, [])

  const helperUnitTest = auditTestSource('shared/tests/fixtures-golden.spec.ts', 'const dir = tmpdir(); assertGolden({ goldenPath: dir + "/a.golden.json" })')
  assert.deepEqual(helperUnitTest, [])
})

test('fixture co-read ignores fixture names mentioned only in comments', () => {
  const tsCommentOnly = [{ path: 'packages/x/tests/a.spec.ts', content: ["// loadFixtureCases('alpha-beta')", '/* alpha-beta.cases.json */', 'const ok = true'].join('\n') }]
  const onlyTsComment = auditFixtureSet(fixtureFile(), tsCommentOnly, GOOD_GO, { requireNonEmpty: true })
  assert.deepEqual(rulesOf(onlyTsComment), ['fixture-not-read-by-ts'])

  const goCommentOnly = [{ path: 'team-hub/go/internal/hub/a_test.go', content: 'package hub\n// os.ReadFile("alpha-beta.cases.json")\n/* alpha-beta */\nvar x = 1' }]
  const onlyGoComment = auditFixtureSet(fixtureFile(), GOOD_TS, goCommentOnly, { requireNonEmpty: true })
  assert.deepEqual(rulesOf(onlyGoComment), ['fixture-not-read-by-go'])
})

test('an unrelated tmpdir call in the same file does not exempt a committed golden', () => {
  const source = [
    'const scratch = join(tmpdir(), "scratch.golden.json")',
    'assertGolden({ goldenPath: join(scratch, "local.golden.json") })',
    'assertGolden({ name: "committed", actual, goldenPath: "tests/golden/committed.golden.json" })',
  ].join('\n')
  const rules = rulesOf(auditTestSource('packages/x/tests/mixed.spec.ts', source))
  assert.deepEqual(rules, ['golden-without-oracle', 'golden-without-pbt'])

  const distantTmp = [
    'const dir = tmpdir()',
    ...Array.from({ length: 12 }, (_, i) => 'const value' + i + ' = ' + i),
    'assertGolden({ name: "a", actual, goldenPath: "tests/golden/a.golden.json" })',
  ].join('\n')
  assert.deepEqual(rulesOf(auditTestSource('packages/x/tests/distant.spec.ts', distantTmp)), ['golden-without-oracle', 'golden-without-pbt'])

  const onlyTempLiteral = auditTestSource('packages/x/tests/temp.spec.ts', 'assertGolden({ goldenPath: join(tmpdir(), "direct.golden.json") })')
  assert.deepEqual(onlyTempLiteral, [])
})
