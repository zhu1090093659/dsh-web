#!/usr/bin/env node
/**
 * Golden and cross-language shared-fixture discipline gate.
 *
 * Goldens are differential supplements, never a substitute for an independent
 * oracle and PBT. They update only through shared/testing/golden.ts under an
 * explicit environment variable (never in CI), never through vitest -u snapshots
 * or ad-hoc writes. JSON vectors in shared/testing/fixtures use the uniform
 * <kebab-name>.cases.json envelope and are co-read by at least one TS test and at
 * least one Go test, with non-empty tables meeting their declared minCases floor.
 * Committed goldens (outside tmpdir) must be paired with PBT and an oracle.
 *
 * Usage:
 *   node scripts/golden-discipline.mjs [--help]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { matchPair, scanSource } from './test-standards.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
export const ROOT = join(dirname(SCRIPT_PATH), '..')
export const FIXTURES_REL_DIR = 'shared/testing/fixtures'
export const FIXTURE_FILE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.cases\.json$/
export const MIN_CASES_FLOOR = 2

const TEST_FILE_RE = /\.(?:spec|test)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'lib', 'dist', 'coverage', 'playwright-report',
  'test-results', '.codegraph', '.zcode', '.pnpm-store', '.dsh', '.wrangler',
  'gui-test-screenshots', 'marketing', '.market-inputs', 'satellites',
])
const SKIP_PREFIXES = ['market/shell/']

function sortViolations(violations) {
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) || (a.line ?? 0) - (b.line ?? 0))
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function auditFixtureSet(fixtureFiles, tsTestSources, goTestSources, options = {}) {
  const violations = []
  const add = (rule, file, detail) => violations.push({ rule, file, detail })

  const jsonFiles = fixtureFiles.filter(entry => entry.name.endsWith('.json'))
  if (options.requireNonEmpty && jsonFiles.length === 0) {
    add('fixture-directory-empty', FIXTURES_REL_DIR, 'shared fixtures directory holds no .json case files')
  }

  for (const entry of jsonFiles) {
    const file = FIXTURES_REL_DIR + '/' + entry.name
    if (!FIXTURE_FILE_RE.test(entry.name)) {
      add('fixture-naming', file, 'fixture filename must match <kebab-name>.cases.json')
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(entry.content)
    } catch {
      add('fixture-invalid-json', file, 'fixture is not valid JSON')
      continue
    }
    if (!isPlainObject(parsed)) {
      add('fixture-envelope', file, 'fixture root must be a JSON object')
      continue
    }
    if (!Number.isInteger(parsed.minCases) || parsed.minCases < MIN_CASES_FLOOR) {
      add('fixture-min-cases-floor', file, 'minCases must be an integer >= ' + String(MIN_CASES_FLOOR))
    }
    if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) {
      add('fixture-cases-empty', file, 'cases must be a non-empty array')
      continue
    }
    if (typeof parsed.minCases === 'number' && parsed.cases.length < parsed.minCases) {
      add('fixture-below-min-cases', file, 'cases.length ' + String(parsed.cases.length) + ' < minCases ' + String(parsed.minCases))
    }
    const ids = new Set()
    for (const item of parsed.cases) {
      if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '' || ids.has(item.id)) {
        add('fixture-case-id', file, 'every case needs a unique non-empty string id')
        break
      }
      ids.add(item.id)
    }

    const baseName = entry.name.slice(0, -'.cases.json'.length)
    if (!tsTestSources.some(source => scanSource(source.content).code.includes(baseName))) {
      add('fixture-not-read-by-ts', file, 'no TS test references fixture ' + baseName)
    }
    if (!goTestSources.some(source => scanSource(source.content).code.includes(baseName))) {
      add('fixture-not-read-by-go', file, 'no Go test references fixture ' + baseName)
    }
  }

  return sortViolations(violations)
}

function statementWindow(code, masked, index) {
  let start = code.lastIndexOf('\n', index) + 1
  let end = code.indexOf('\n', index)
  if (end === -1) end = code.length
  for (let step = 0; step < 5; step++) {
    const segment = masked.slice(start, end)
    const openers = (segment.match(/[([{]/g) ?? []).length
    const closers = (segment.match(/[)\]}]/g) ?? []).length
    if (openers <= closers) break
    const next = code.indexOf('\n', end + 1)
    end = next === -1 ? code.length : next
  }
  for (let step = 0; step < 4 && start > 0; step++) {
    const prevEnd = start - 1
    const prevStart = code.lastIndexOf('\n', prevEnd - 1) + 1
    const prevText = masked.slice(prevStart, prevEnd).trim()
    if (!/(?:[([{,+=:]|=>)\s*$/.test(prevText)) break
    start = prevStart
  }
  return code.slice(start, end)
}

function isTempGoldenWindow(windowText, tempNames) {
  if (/\b(?:tmpdir|mkdtempSync)\s*\(/.test(windowText)) return true
  if (/\/tmp\/|\.tmp\b/.test(windowText)) return true
  return tempNames.some((name) => new RegExp('\\b' + name + '\\b').test(windowText))
}

function hasCommittedGolden(code, masked) {
  const tempNames = new Set()
  const declRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*[^\n;]*(?:\btmpdir|\bmkdtempSync)\s*\(/g
  let dm
  while ((dm = declRe.exec(masked))) tempNames.add(dm[1])
  const cbRe = /\b(?:inTempDir|withTempDir|usingTempDir)\s*\(\s*\(?\s*([A-Za-z_$][A-Za-z0-9_$]*)/g
  let cb
  while ((cb = cbRe.exec(masked))) tempNames.add(cb[1])
  const names = [...tempNames]

  const calls = []
  const callRe = /\bassertGolden\s*\(/g
  let cm
  while ((cm = callRe.exec(masked))) {
    const open = cm.index + cm[0].length - 1
    const close = matchPair(masked, open)
    if (close >= open) calls.push({ start: masked.lastIndexOf('\n', cm.index) + 1, end: close + 1 })
  }

  const goldenRe = /\.golden\.[a-z0-9]+/g
  let gm
  while ((gm = goldenRe.exec(code))) {
    const call = calls.find(c => c.start <= gm.index && gm.index < c.end)
    const windowText = call
      ? code.slice(call.start, call.end)
      : statementWindow(code, masked, gm.index)
    if (!isTempGoldenWindow(windowText, names)) return true
  }
  return false
}

export function auditTestSource(relPath, source) {
  const violations = []
  const add = (rule, line, detail) => violations.push({ rule, file: relPath, line, detail })
  const { code, masked } = scanSource(source)
  const maskedLines = masked.split('\n')
  const codeLines = code.split('\n')

  for (let i = 0; i < maskedLines.length; i++) {
    const line = maskedLines[i]
    if (/\.(?:toMatchSnapshot|toMatchInlineSnapshot)\s*\(/.test(line)) {
      add('no-implicit-snapshot', i + 1, 'use shared/testing/golden.ts assertGolden with explicit env update instead of vitest snapshots')
    }
    if (/\b(?:writeFileSync|writeFile|appendFileSync)\s*\(/.test(line)) {
      const windowText = codeLines.slice(i, i + 3).join(' ')
      if (windowText.includes('.golden.')) {
        add('direct-golden-write', i + 1, 'golden files may only be written by shared/testing/golden.ts')
      }
    }
  }

  const committedGolden = hasCommittedGolden(code, masked)
  if (committedGolden && /\bassertGolden\s*\(/.test(masked)) {
    if (!/\b(?:forAll|createPrng)\s*\(/.test(masked)) {
      add('golden-without-pbt', undefined, 'a golden test file must also run PBT (forAll or createPrng from pbt.ts)')
    }
    if (!/\boracle[A-Za-z0-9_]*/.test(masked)) {
      add('golden-without-oracle', undefined, 'a golden test file must also define and check an independent oracle')
    }
  }

  return sortViolations(violations)
}

function walkFiles(dir, root, out) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const rel = relative(root, full).split(sep).join('/')
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (SKIP_PREFIXES.some(prefix => (rel + '/').startsWith(prefix))) continue
      walkFiles(full, root, out)
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
}

export function auditRepository(root = ROOT) {
  const allFiles = []
  walkFiles(root, root, allFiles)
  const testFiles = allFiles.filter(rel => TEST_FILE_RE.test(rel))
  const goTestFiles = allFiles.filter(rel => rel.startsWith('team-hub/go/') && rel.endsWith('_test.go'))

  const tsTestSources = testFiles
    .filter(rel => /\.(?:ts|tsx|mts|cts)$/.test(rel))
    .map(rel => ({ path: rel, content: readFileSync(join(root, rel), 'utf8') }))
  const goTestSources = goTestFiles.map(rel => ({ path: rel, content: readFileSync(join(root, rel), 'utf8') }))

  const fixtureDir = join(root, FIXTURES_REL_DIR)
  const fixtureFiles = existsSync(fixtureDir)
    ? readdirSync(fixtureDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => ({ name: entry.name, content: readFileSync(join(fixtureDir, entry.name), 'utf8') }))
      .sort((a, b) => a.name.localeCompare(b.name))
    : []

  const violations = []
  for (const rel of testFiles) {
    violations.push(...auditTestSource(rel, readFileSync(join(root, rel), 'utf8')))
  }
  violations.push(...auditFixtureSet(fixtureFiles, tsTestSources, goTestSources, { requireNonEmpty: true }))
  return { testCount: testFiles.length, fixtureCount: fixtureFiles.length, violations: sortViolations(violations) }
}

function main() {
  const args = process.argv.slice(2)
  if (args.some(arg => arg === '--help' || arg === '-h')) {
    process.stdout.write('Usage: node scripts/golden-discipline.mjs\n\nChecks shared fixture TS/Go co-reading, minCases envelopes and golden update discipline.\n')
    return 0
  }
  const report = auditRepository(ROOT)
  process.stdout.write('[golden-discipline] scanned ' + String(report.testCount) + ' test file(s), ' + String(report.fixtureCount) + ' shared fixture(s)\n')
  if (report.violations.length === 0) {
    process.stdout.write('[golden-discipline] OK\n')
    return 0
  }
  process.stderr.write('[golden-discipline] FAIL (' + String(report.violations.length) + '):\n')
  for (const item of report.violations) {
    const loc = item.line ? ':' + String(item.line) : ''
    process.stderr.write('  ' + item.file + loc + ' [' + item.rule + '] ' + item.detail + '\n')
  }
  return 1
}

const invokedDirectly = process.argv[1] ? resolve(process.argv[1]) === SCRIPT_PATH : false
if (invokedDirectly) process.exit(main())
