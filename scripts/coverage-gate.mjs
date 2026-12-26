#!/usr/bin/env node
/**
 * Coverage ratchet for the dsh-web monorepo.
 *
 * The fleet runs with a bounded number of packages in flight. Seventeen serial
 * vitest launches spend most of their wall clock in process start-up and
 * collection rather than in the CPU work of any one suite, so the runs overlap
 * without changing what any of them measures. On a ten-core machine the
 * interleaved comparison measured 56.8 s at one run in flight against 38.8 s at
 * two, with two, three and four indistinguishable from each other (38.8 / 37.1
 * / 38.5 s best-case samples) - the whole win is in the first overlap.
 *
 * The ceiling is two because each package run parallelizes internally. Package
 * vitest configs cap maxWorkers at 2 on CI and 4 locally (an uncapped forks pool
 * defaults to availableParallelism - 1 workers; at the time of the ten-core
 * measurement below one package already held about ten processes, and the
 * measured peaks for the whole fleet were 11 / 20 / 36 worker processes at one /
 * two / four runs in flight). Two runs is already about twice the core count;
 * four is nearly four
 * times it, and that cost is not hypothetical: across every run observed here
 * and by the reviewer, four in flight failed 4 of 12 times while one to three in
 * flight failed 0 of 17 (Fisher two-tailed p = 0.021). Both failure modes are
 * load-shaped rather than semantic - a 2 s abort-propagation budget in
 * dsh-remote-web-ui and one live benchmark case in dsh-liangshen - so the gate
 * buys its stability by not oversubscribing the machine, and a nightly ratchet
 * that goes red on contention costs more than the seconds four runs would save.
 * On a machine with fewer than three cores the plan degrades to one run at a
 * time - exactly the serial behavior this replaced - so no small runner can be
 * made slower.
 *
 * The fleet covers the 25 vitest packages under packages/ plus the shared
 * workspace package (directory key shared, measured from shared/ itself so
 * shared sources carry a floor instead of only being excluded from consumers).
 * Every target resolves vitest 4.x. Five packages and the root declare
 * @vitest/coverage-v8 at 4.x; the root devDependency also serves the remaining
 * packages through Node resolution. Bumping a package's vitest major therefore
 * means bumping its provider too; a missing or mismatched provider fails this
 * gate loudly instead of silently reporting nothing.
 *
 * This is a Tier-2 gate: it runs in the nightly workflow and on demand, not on
 * every pull request, because instrumenting ~4,400 tests costs minutes and the
 * pull-request lane already runs the full suite. The ratchet is what makes it
 * useful: scripts/coverage-baseline.json records the measured percentage of
 * every package and metric, and a change may not lower any of them. Branch
 * coverage is the metric worth reading, because it is the one that exposes an
 * untested failure path.
 *
 * A package's percentage covers only the code the package owns. The family
 * settings card trio and the shared host modules live once under shared/ and
 * are mirrored into consumers by scripts/sync-shared.mjs; every copy is byte
 * identical, materialized and git-ignored rather than committed, and tested
 * where the source lives under shared/ (shared/tests carries
 * settings-form.spec.ts, mount-once.spec.ts and the rest), so counting a copy in
 * its consumer measures one source once per consumer instead of once for the
 * fleet - the newest copy landing moved 28 metrics across 8 packages at once,
 * with no test change anywhere. A generated copy is therefore not the package's
 * own code and does not enter that package's coverage, uniformly: every manifest
 * target inside packages/<pkg>/ is excluded for that package, whether or not the
 * copy happens to be well covered, with no per-file or per-package exception.
 * The MANIFEST in scripts/sync-shared.mjs is the authority for which files those
 * are; this gate derives the list through its copyEntries() export and repeats
 * no file name and no package list of its own, so a copy added to the manifest is
 * excluded from its consumer without touching this file.
 *
 * Usage:
 *   node scripts/coverage-gate.mjs                     # compare against the baseline
 *   node scripts/coverage-gate.mjs --report            # print the current table, exit 0
 *   node scripts/coverage-gate.mjs --check-inventory   # baseline keys vs discovered packages (spawns no vitest)
 *   node scripts/coverage-gate.mjs --write-baseline    # re-record the baseline (no filters; regressions or
 *                                                      # dropped packages require --allow-regression)
 *   node scripts/coverage-gate.mjs [names...]          # scope gate/report to packages by name
 *
 * Per-package runs are bounded by a wall timeout (default 300s, env
 * DSH_COVERAGE_PACKAGE_TIMEOUT_MS) and a no-output stall timeout (default 120s,
 * env DSH_COVERAGE_STALL_TIMEOUT_MS). On timeout or output cap the child process
 * group is terminated with SIGTERM, then SIGKILL after a grace period, with a
 * hard settle fallback that destroys stdio streams so a grandchild holding a
 * pipe descriptor open cannot hang the gate forever.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyEntries } from './sync-shared.mjs'
import { parseWorkspaceGlobs } from './test-shard.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const ROOT = join(dirname(SCRIPT_PATH), '..')
const BASELINE_PATH = join(dirname(SCRIPT_PATH), 'coverage-baseline.json')

/** Metrics recorded per package, in report order. */
export const METRICS = ['lines', 'statements', 'functions', 'branches']

/**
 * A metric more than this many percentage points below its recorded value is a
 * regression. Coverage instrumentation is not bit-stable: two identical runs
 * of the fleet differed by 0.04 points on dsh-ssh branches, so a zero-tolerance
 * ratchet would go red on noise. Half a point absorbs that while still catching
 * a deleted test, whose cost is far larger.
 */
const EPSILON = 0.5

export function listPackageDirs(base) {
  try {
    return readdirSync(base, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

const readManifest = (path) => JSON.parse(readFileSync(path, 'utf8'))

export function workspacePackageRels(root = ROOT, listDirs = listPackageDirs) {
  const workspaceFile = join(root, 'pnpm-workspace.yaml')
  const globs = existsSync(workspaceFile)
    ? parseWorkspaceGlobs(readFileSync(workspaceFile, 'utf8'))
    : ['packages/*']
  const rels = new Set()
  for (const raw of globs) {
    const pattern = raw.trim().replace(/^['"]|['"]$/g, '')
    if (pattern === '' || pattern.startsWith('!') || pattern.includes('**')) continue
    if (pattern.endsWith('/*') && !pattern.slice(0, -2).includes('*')) {
      const baseRel = pattern.slice(0, -2)
      for (const name of listDirs(join(root, baseRel))) rels.add(baseRel + '/' + name)
    } else if (!pattern.includes('*')) {
      rels.add(pattern.replace(/\/+$/, ''))
    }
  }
  return [...rels].sort()
}

export function discoverPackages(readManifestFn = readManifest, listDirs = listPackageDirs, root = ROOT) {
  const packages = []
  for (const relDir of workspacePackageRels(root, listDirs)) {
    const dir = join(root, relDir)
    const manifestPath = join(dir, 'package.json')
    if (!existsSync(manifestPath)) continue
    let manifest
    try {
      manifest = readManifestFn(manifestPath)
    } catch {
      continue
    }
    if (!/vitest/.test(manifest.scripts?.test ?? '')) continue
    const name = relDir.startsWith('packages/') ? relDir.slice('packages/'.length) : relDir
    packages.push({ name, dir, rel: relative(root, dir).split('\\').join('/') })
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name))
}

/** Istanbul summary -> the four percentages this gate records. */
export function metricsFromSummary(summary) {
  const out = {}
  for (const metric of METRICS) out[metric] = round(summary?.total?.[metric]?.pct)
  return out
}

function round(value) {
  return typeof value === 'number' ? Math.round(value * 100) / 100 : 0
}

/**
 * The coverage exclusions a package carries: every scripts/sync-shared.mjs
 * MANIFEST target written inside `packages/<packageName>/`, relative to the
 * package directory.
 *
 * The list is read from copyEntries() rather than repeated here, so the manifest
 * stays the single place a generated copy is declared. Paths are package
 * relative because the gate runs vitest with the package as its working
 * directory, and vitest matches a coverage exclusion against the instrumented
 * path with contains semantics, so `src/client/settings-form.ts` removes
 * `<root>/packages/<pkg>/src/client/settings-form.ts` without an absolute path
 * (measured on vitest 4.1, see coverageArgs).
 * @param packageName - package directory name under packages/ (or 'shared', which has
 * no copy targets and therefore yields [] so shared/ own sources stay included).
 * @param entries - copyEntries() output; injected only by tests.
 * @returns package-relative paths, sorted; empty when the package has no copies.
 */
export function sharedCopyExcludes(packageName, entries = copyEntries()) {
  const marker = '/packages/' + packageName + '/'
  const excludes = []
  for (const entry of entries) {
    const target = String(entry.target).split('\\').join('/')
    const at = target.lastIndexOf(marker)
    if (at < 0) continue
    const rel = target.slice(at + marker.length)
    if (rel.length > 0) excludes.push(rel)
  }
  return excludes.sort()
}

/**
 * The vitest argv this gate runs for one package.
 *
 * `excludes` are package-relative paths carrying the same rule as
 * {@link sharedCopyExcludes}: a copied shared source is not this package's own
 * code. Repeated --coverage.exclude flags accumulate in vitest rather than
 * overriding each other, which is what lets every copy keep its literal path
 * instead of being folded into one brace glob.
 *
 * excludeAfterRemap re-applies the exclusions after coverage is remapped to
 * original sources. Without it a package whose built bundle inlines a
 * third-party dependency also reports that dependency's own unmapped files:
 * the aggregate's shell bundle carries @deepseek-ai/schemastery and cosmokit,
 * and their 562 lines at about 23% pulled dsh-web-all from roughly 92% down to
 * roughly 51% with no test change at all. Both files sit under the workspace's
 * node_modules, which the default exclusions already cover, so turning the flag
 * on cannot drop a file the default rules keep — it is a no-op for every
 * package that only instruments files inside its own directory.
 */
export function coverageArgs(outDir, excludes = []) {
  return [
    'run',
    '--coverage',
    '--coverage.reporter=json-summary',
    '--coverage.reportsDirectory=' + outDir,
    ...excludes.map((exclude) => '--coverage.exclude=' + exclude),
    '--coverage.excludeAfterRemap=true',
  ]
}

const MAX_OUTPUT_BYTES = 128 * 1024 * 1024

export const PACKAGE_TIMEOUT_MS = 300_000
export const STALL_TIMEOUT_MS = 120_000

/**
 * Most package runs this gate will keep in flight at once.
 *
 * Two, not four: a run parallelizes its own suite across `availableParallelism
 * - 1` workers, so two runs already hold about twice the core count on a ten-core
 * machine, and the interleaved measurement put two, three and four in flight
 * within noise of each other while four was the only setting that failed. Raise
 * this only with a fresh measurement that shows the extra runs buying wall clock
 * without buying failures.
 */
export const MAX_CONCURRENCY = 2

/**
 * How many package runs may be in flight at once on a machine with this many
 * cores.
 *
 * One core is left to the parent process and the operating system, and the
 * result is capped at {@link MAX_CONCURRENCY}. The floor is one, which is what
 * matters for the small runners: on one or two cores the plan is a single run
 * at a time, i.e. the serial behavior this gate used before, so a small CI
 * machine can never be made slower by the change.
 * @param cpuCount - core count; a non-finite or non-positive value plans serial.
 * @returns the number of package runs to keep in flight, at least one.
 */
export function planConcurrency(cpuCount) {
  const cores = Number.isFinite(cpuCount) && cpuCount >= 1 ? Math.floor(cpuCount) : 1
  return Math.max(1, Math.min(cores - 1, MAX_CONCURRENCY))
}

function resolveTimeoutMs(optionValue, envValue, defaultValue) {
  const candidate = optionValue ?? (envValue !== undefined ? Number(envValue) : defaultValue)
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate < 0) return defaultValue
  return candidate
}

export function terminateChild(child, signal = 'SIGTERM') {
  if (!child || child.pid == null) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 5000, stdio: 'ignore', windowsHide: true })
    } catch {
      try { child.kill(signal) } catch {}
    }
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch {
    try { child.kill(signal) } catch {}
  }
}

/**
 * Spawn one child in its own process group with wall and stall timeouts, an
 * output cap and arrival-ordered output capture. Always resolves: timeout,
 * stall or overflow sends SIGTERM to the group, SIGKILL after killGraceMs, and
 * destroys stdio + resolves manually after settleFallbackMs if close has not
 * fired (for example when a detached grandchild still holds a pipe open).
 */
export function runCoverageChild(command, args, options = {}) {
  const wallTimeoutMs = resolveTimeoutMs(options.wallTimeoutMs, process.env.DSH_COVERAGE_PACKAGE_TIMEOUT_MS, PACKAGE_TIMEOUT_MS)
  const stallTimeoutMs = resolveTimeoutMs(options.stallTimeoutMs, process.env.DSH_COVERAGE_STALL_TIMEOUT_MS, STALL_TIMEOUT_MS)
  const killGraceMs = resolveTimeoutMs(options.killGraceMs, undefined, 3000)
  const settleFallbackMs = resolveTimeoutMs(options.settleFallbackMs, undefined, 5000)
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES
  const label = options.label ?? 'process'

  return new Promise((resolvePromise) => {
    let child
    try {
      const spawnFn = options.spawnImpl ?? spawn
      child = spawnFn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        shell: options.shell ?? false,
      })
    } catch (error) {
      resolvePromise({ ok: false, status: null, signal: null, output: '', timedOut: false, reason: 'spawn-error', error: label + ' could not be started: ' + error.message })
      return
    }

    const chunks = []
    let bytes = 0
    let settled = false
    let reason = null
    let timedOut = false
    let abortMessage = null
    let wallTimer = null
    let stallTimer = null
    let graceTimer = null
    let fallbackTimer = null

    const clearAllTimers = () => {
      for (const timer of [wallTimer, stallTimer, graceTimer, fallbackTimer]) {
        if (timer) clearTimeout(timer)
      }
      wallTimer = stallTimer = graceTimer = fallbackTimer = null
    }
    const later = (fn, ms) => {
      const timer = setTimeout(fn, ms)
      if (typeof timer.unref === 'function') timer.unref()
      return timer
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearAllTimers()
      resolvePromise({ output: Buffer.concat(chunks).toString('utf8'), timedOut, reason, ...result })
    }
    const destroyStreams = () => {
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
    }
    const abortRun = (why, isTimeout, message) => {
      if (settled || reason !== null) return
      reason = why
      timedOut = isTimeout
      abortMessage = message
      terminateChild(child, 'SIGTERM')
      graceTimer = later(() => {
        terminateChild(child, 'SIGKILL')
        fallbackTimer = later(() => {
          destroyStreams()
          finish({ ok: false, status: null, signal: 'SIGKILL', error: message })
        }, settleFallbackMs)
      }, killGraceMs)
    }
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = null
      if (stallTimeoutMs > 0 && reason === null) {
        stallTimer = later(() => abortRun('stall-timeout', true, label + ' stalled without output for ' + stallTimeoutMs + ' ms'), stallTimeoutMs)
      }
    }
    const onData = (chunk) => {
      armStall()
      if (reason !== null) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buf.length
      if (bytes > maxOutputBytes) {
        abortRun('output-cap', false, label + ' output exceeded the capture cap (' + maxOutputBytes + ' bytes)')
        return
      }
      chunks.push(buf)
    }

    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (error) => {
      finish({ ok: false, status: null, signal: null, reason: reason ?? 'spawn-error', error: reason === null ? label + ' could not be started: ' + error.message : abortMessage })
    })
    child.on('close', (status, signal) => {
      if (reason !== null) {
        finish({ ok: false, status, signal, error: abortMessage })
        return
      }
      const ok = status === 0 && !signal
      finish({ ok, status, signal, error: ok ? null : label + ' exited ' + (status ?? signal) })
    })

    if (wallTimeoutMs > 0) {
      wallTimer = later(() => abortRun('wall-timeout', true, label + ' exceeded wall timeout of ' + wallTimeoutMs + ' ms'), wallTimeoutMs)
    }
    armStall()
  })
}

/** Run one package's suite with coverage and return its metrics. */
export function coverPackage(pkg, options = {}) {
  const outDir = options.outDir ?? join(tmpdir(), 'dsh-coverage', pkg.name)
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const vitestEntry = join(pkg.dir, 'node_modules', 'vitest', 'vitest.mjs')
  const bin = join(pkg.dir, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest')
  const useNodeEntry = existsSync(vitestEntry)
  if (!useNodeEntry && !existsSync(bin)) return Promise.resolve({ ok: false, error: 'vitest is not installed in ' + pkg.rel, timedOut: false, reason: null })
  const args = coverageArgs(outDir, sharedCopyExcludes(pkg.name))
  const command = useNodeEntry ? process.execPath : bin
  const argv = useNodeEntry ? [vitestEntry, ...args] : args
  return runCoverageChild(command, argv, {
    label: 'vitest',
    cwd: pkg.dir,
    shell: !useNodeEntry && process.platform === 'win32',
    wallTimeoutMs: options.wallTimeoutMs,
    stallTimeoutMs: options.stallTimeoutMs,
    killGraceMs: options.killGraceMs,
    settleFallbackMs: options.settleFallbackMs,
    maxOutputBytes: options.maxOutputBytes,
  }).then((res) => {
    if (!res.ok) {
      return {
        ok: false,
        error: res.error ?? 'vitest failed',
        output: tail(res.output),
        timedOut: res.timedOut,
        reason: res.reason,
      }
    }
    const summaryPath = join(outDir, 'coverage-summary.json')
    if (!existsSync(summaryPath)) return { ok: false, error: 'no coverage summary was written', output: tail(res.output), timedOut: false, reason: null }
    let summary
    try {
      summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
    } catch (error) {
      return { ok: false, error: 'unreadable coverage summary: ' + error.message, timedOut: false, reason: null }
    }
    return { ok: true, metrics: metricsFromSummary(summary), total: summary.total }
  })
}

/**
 * Run every package's coverage and collect the results, with at most
 * `options.limit` runs in flight.
 *
 * Determinism is the point of this function's shape. A result is stored at its
 * package's own index, never in arrival order, and `onProgress` is called in
 * package order as the completed prefix becomes contiguous. Two runs that
 * complete in different orders therefore produce the same `measured`, `totals`,
 * `failures` and the same progress sequence; only the wall clock differs.
 *
 * A runner that throws is recorded as that package's failure rather than
 * rejecting the fleet, so one broken runner can never leave the other packages
 * unmeasured.
 * @param packages - packages in report order.
 * @param cover - one package's runner; injected so tests can control completion order.
 * Start notifications (`onStart`) fire immediately as each run starts so a stuck
 * package is visible in CI logs, while `onProgress` stays in package order.
 * @param options - `limit` (in flight), `cpuCount` (used to plan `limit`), `onStart(pkg)`, `onProgress(pkg, result)`, `coverOptions` (passed to `cover(pkg, coverOptions)`).
 * @returns measured metrics by name, raw totals by name, and failures in package order.
 */
export async function runPackages(packages, cover, options = {}) {
  const limit = Math.max(1, options.limit ?? planConcurrency(options.cpuCount ?? cpus().length))
  const onStart = options.onStart ?? (() => {})
  const onProgress = options.onProgress ?? (() => {})
  const results = Array(packages.length)
  const done = Array(packages.length).fill(false)
  let next = 0
  let reported = 0
  const flush = () => {
    while (reported < packages.length && done[reported]) {
      onProgress(packages[reported], results[reported])
      reported += 1
    }
  }
  const worker = async () => {
    while (next < packages.length) {
      const index = next
      next += 1
      try {
        onStart(packages[index])
      } catch {
        // A logging callback must never drop a package run.
      }
      try {
        results[index] = await cover(packages[index], options.coverOptions)
      } catch (error) {
        results[index] = { ok: false, error: 'coverage run threw: ' + (error?.message ?? String(error)) }
      }
      done[index] = true
      flush()
    }
  }
  const workers = []
  for (let i = 0; i < Math.min(limit, packages.length); i += 1) workers.push(worker())
  await Promise.all(workers)

  const measured = {}
  const totals = {}
  const failures = []
  for (let i = 0; i < packages.length; i += 1) {
    const pkg = packages[i]
    const result = results[i]
    if (!result.ok) {
      failures.push({ pkg, result })
      continue
    }
    measured[pkg.name] = result.metrics
    totals[pkg.name] = result.total
  }
  return { measured, totals, failures }
}

function tail(text, lines = 25) {
  const all = String(text).trimEnd().split('\n')
  return all.slice(Math.max(0, all.length - lines)).join('\n')
}

/** Compare measured metrics against a recorded baseline. */
export function compare(baseline, measured) {
  const regressions = []
  const improvements = []
  const missing = []
  for (const [name, metrics] of Object.entries(measured)) {
    const base = baseline.packages?.[name]
    if (!base) {
      missing.push(name)
      continue
    }
    for (const metric of METRICS) {
      const before = base[metric] ?? 0
      const after = metrics[metric] ?? 0
      if (after + EPSILON < before) regressions.push({ name, metric, before, after })
      else if (after > before + EPSILON) improvements.push({ name, metric, before, after })
    }
  }
  return { regressions, improvements, missing }
}

export function aggregate(measured, totals) {
  const sums = {}
  for (const metric of METRICS) sums[metric] = { covered: 0, total: 0 }
  for (const name of Object.keys(measured)) {
    const total = totals[name]
    if (!total) continue
    for (const metric of METRICS) {
      sums[metric].covered += total[metric]?.covered ?? 0
      sums[metric].total += total[metric]?.total ?? 0
    }
  }
  const out = {}
  for (const metric of METRICS) {
    const entry = sums[metric]
    out[metric] = entry.total === 0 ? 0 : round((entry.covered / entry.total) * 100)
  }
  return out
}

/**
 * One package per line: the baseline is reviewed in diffs, and a nested JSON
 * dump would turn a one-package ratchet into a five-line hunk.
 */
export function serializeBaseline(measured) {
  const packages = {}
  for (const name of Object.keys(measured).sort()) packages[name] = measured[name]
  const lines = ['{', '  "version": 1,', '  "metrics": ' + JSON.stringify(METRICS) + ',', '  "packages": {']
  const names = Object.keys(packages)
  names.forEach((name, index) => {
    const metrics = packages[name]
    const body = METRICS.map((metric) => JSON.stringify(metric) + ': ' + metrics[metric]).join(', ')
    lines.push('    ' + JSON.stringify(name) + ': { ' + body + ' }' + (index === names.length - 1 ? '' : ','))
  })
  lines.push('  }', '}')
  return lines.join('\n') + '\n'
}

export function checkInventory(discoveredNames, baselinePackagesOrNames) {
  const toName = (entry) => (typeof entry === 'string' ? entry : entry?.name)
  const discovered = [...new Set((discoveredNames ?? []).map(toName).filter(Boolean))]
  let baselineNames = []
  if (Array.isArray(baselinePackagesOrNames)) {
    baselineNames = baselinePackagesOrNames.map(toName).filter(Boolean)
  } else if (baselinePackagesOrNames && typeof baselinePackagesOrNames === 'object') {
    const source = baselinePackagesOrNames.packages && typeof baselinePackagesOrNames.packages === 'object'
      ? baselinePackagesOrNames.packages
      : baselinePackagesOrNames
    baselineNames = Object.keys(source)
  }
  const baselineSet = new Set(baselineNames)
  const discoveredSet = new Set(discovered)
  const missing = discovered.filter((name) => !baselineSet.has(name)).sort()
  const stale = [...baselineSet].filter((name) => !discoveredSet.has(name)).sort()
  return { ok: missing.length === 0 && stale.length === 0, missing, stale }
}

export function assertCoverageWriteAllowed(previousPackages, nextPackages, { epsilon = EPSILON, allowRegression = false } = {}) {
  if (allowRegression) return
  const previous = previousPackages ?? {}
  const next = nextPackages ?? {}
  const issues = []
  for (const name of Object.keys(previous).sort()) {
    const base = previous[name] ?? {}
    const after = next[name]
    if (!after) {
      issues.push('  ' + name + ' dropped from measured packages (was in baseline)')
      continue
    }
    for (const metric of METRICS) {
      const before = Number(base[metric] ?? 0)
      const value = Number(after[metric] ?? 0)
      if (value + epsilon < before) issues.push('  ' + name + ' ' + metric + ' ' + before + '% -> ' + value + '%')
    }
  }
  if (issues.length === 0) return
  throw new Error([
    'refusing to write coverage baseline with regressions or dropped packages (pass --allow-regression to override):',
    ...issues,
  ].join('\\n'))
}

/** Rewrite the baseline from a fresh measurement; serialized via serializeBaseline. */
export function writeBaseline(measured, baselinePath = BASELINE_PATH) {
  const packages = {}
  for (const name of Object.keys(measured).sort()) packages[name] = measured[name]
  writeFileSync(baselinePath, serializeBaseline(measured))
  return { version: 1, metrics: METRICS, packages }
}

function readBaseline() {
  if (!existsSync(BASELINE_PATH)) return { version: 1, metrics: METRICS, packages: {} }
  return JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
}

function formatTable(measured) {
  const width = Math.max(...Object.keys(measured).map((name) => name.length), 7)
  const header = 'package'.padEnd(width) + METRICS.map((metric) => metric.padStart(11)).join('')
  const rows = [header]
  for (const name of Object.keys(measured)) {
    rows.push(name.padEnd(width) + METRICS.map((metric) => String(measured[name][metric]).padStart(11)).join(''))
  }
  return rows.join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log([
      'Usage: node scripts/coverage-gate.mjs [--report] [--check-inventory] [--write-baseline [--allow-regression]] [names...]',
      '',
      'Runs vitest coverage for every workspace package under packages/ plus shared and',
      'compares the four metrics (lines, statements, functions, branches) against',
      'scripts/coverage-baseline.json.',
      '',
      '  --report            print the current coverage table, exit 0',
      '  --check-inventory   compare baseline package keys against workspace discovery',
      '                      without spawning vitest; exit 1 on missing or stale keys',
      '  --write-baseline    re-record baseline (refuses package name filters; coverage',
      '                      drops beyond epsilon or dropped packages require --allow-regression)',
      '  --allow-regression  with --write-baseline only: permit recording lower coverage',
      '                      or fewer packages',
      '',
      'Env timeouts per package run: DSH_COVERAGE_PACKAGE_TIMEOUT_MS (default 300000),',
      'DSH_COVERAGE_STALL_TIMEOUT_MS (default 120000 without stdout/stderr output).',
    ].join('\\n'))
    return 0
  }
  if (args.includes('--check-inventory')) {
    const discoveredNames = discoverPackages().map((pkg) => pkg.name)
    const { ok, missing, stale } = checkInventory(discoveredNames, readBaseline().packages ?? {})
    if (ok) {
      console.log('[coverage] inventory OK (' + discoveredNames.length + ' packages)')
      return 0
    }
    console.log('[coverage] missing from baseline (' + missing.length + '): ' + missing.join(', '))
    console.log('[coverage] in baseline but not discovered (' + stale.length + '): ' + stale.join(', '))
    return 1
  }
  const writeFlag = args.includes('--write-baseline')
  const allowRegression = args.includes('--allow-regression')
  const filters = args.filter((arg) => !arg.startsWith('-'))
  if (allowRegression && !writeFlag) {
    console.log('[coverage] --allow-regression is only valid together with --write-baseline')
    return 1
  }
  if (writeFlag && filters.length > 0) {
    console.log('[coverage] refuse --write-baseline with package filters: it would drop unfiltered baseline entries; run without filters')
    return 1
  }
  const all = discoverPackages()
  const packages = filters.length === 0 ? all : all.filter((pkg) => filters.some((filter) => pkg.name.includes(filter)))
  if (packages.length === 0) {
    console.log('[coverage] no package matched')
    return 1
  }

  const { measured, totals, failures } = await runPackages(packages, coverPackage, {
    onStart: (pkg) => {
      console.log('[coverage] running ' + pkg.name + '...')
    },
    onProgress: (pkg, result) => {
      if (!result.ok) {
        console.log('[coverage] ' + pkg.name + ' ... FAIL (' + result.error + ')')
        return
      }
      console.log('[coverage] ' + pkg.name + ' ... ' + METRICS.map((metric) => metric + ' ' + result.metrics[metric] + '%').join(' '))
    },
  })

  for (const failure of failures) {
    console.log('')
    console.log('[coverage] ' + failure.pkg.rel + ': ' + failure.result.error)
    if (failure.result.output) console.log(failure.result.output)
  }
  if (failures.length > 0) {
    console.log('[coverage] FAIL: ' + failures.length + ' package(s) could not produce coverage')
    return 1
  }

  const repo = aggregate(measured, totals)
  if (writeFlag) {
    try {
      assertCoverageWriteAllowed(readBaseline().packages ?? {}, measured, { allowRegression })
    } catch (error) {
      console.log('[coverage] ' + error.message)
      return 1
    }
    const payload = writeBaseline(measured)
    console.log('')
    console.log('[coverage] baseline written for ' + Object.keys(payload.packages).length + ' package(s)')
    console.log('[coverage] repository totals: ' + METRICS.map((metric) => metric + ' ' + repo[metric] + '%').join(' '))
    return 0
  }

  if (args.includes('--report')) {
    console.log('')
    console.log(formatTable(measured))
    console.log('')
    console.log('[coverage] repository totals: ' + METRICS.map((metric) => metric + ' ' + repo[metric] + '%').join(' '))
    return 0
  }

  const baseline = readBaseline()
  const { regressions, improvements, missing } = compare(baseline, measured)
  const { stale } = checkInventory(all.map((pkg) => pkg.name), baseline.packages ?? {})
  console.log('')
  console.log('[coverage] repository totals: ' + METRICS.map((metric) => metric + ' ' + repo[metric] + '%').join(' '))

  if (missing.length > 0) {
    console.log('[coverage] not in the baseline (' + missing.length + '); record with --write-baseline: ' + missing.join(', '))
  }
  if (stale.length > 0) {
    console.log('[coverage] in baseline but not discovered (' + stale.length + '): ' + stale.join(', '))
  }
  if (improvements.length > 0) {
    console.log('[coverage] ratchet-up available (' + improvements.length + '); record it with --write-baseline:')
    for (const item of improvements.slice(0, 10)) {
      console.log('  ' + item.name + ' ' + item.metric + ' ' + item.before + '% -> ' + item.after + '%')
    }
    if (improvements.length > 10) console.log('  ... ' + (improvements.length - 10) + ' more')
  }

  if (regressions.length > 0) {
    console.log('[coverage] FAIL: ' + regressions.length + ' metric(s) regressed:')
    for (const item of regressions) {
      console.log('  ' + item.name + ' ' + item.metric + ' ' + item.before + '% -> ' + item.after + '%')
    }
  }
  if (regressions.length > 0 || missing.length > 0 || stale.length > 0) return 1
  console.log('[coverage] OK: no package regressed')
  return 0
}

const invokedDirectly = process.argv[1] ? resolve(process.argv[1]) === SCRIPT_PATH : false
if (invokedDirectly) process.exit(await main())
