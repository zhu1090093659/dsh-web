// Usage: node benchmarks/agents/run.mjs [--filter=reader] [--iterations=N] [--warmup=N] [--json] [--out=file] [--compare=baseline.json]

import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { cpus, loadavg } from 'node:os'
import { performance } from 'node:perf_hooks'
import { registerHooks } from 'node:module'
import { load as tsLoad } from './ts-loader.mjs'

registerHooks({ load: tsLoad })
const { cleanupBenchFixtures, scenarios } = await import('./scenarios.mjs')

const REGRESSION_TOLERANCE = 1.05

function parseArgs(argv) {
  const out = { filter: null, iterations: null, warmup: null, json: false, out: null, compare: null, list: false }
  for (const arg of argv) {
    if (arg === '--json') out.json = true
    else if (arg === '--list') out.list = true
    else if (arg.startsWith('--filter=')) out.filter = arg.slice('--filter='.length).split(',').filter(Boolean)
    else if (arg.startsWith('--iterations=')) out.iterations = Math.max(3, Number(arg.slice('--iterations='.length)) || 3)
    else if (arg.startsWith('--warmup=')) out.warmup = Math.max(0, Number(arg.slice('--warmup='.length)) || 0)
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length)
    else if (arg.startsWith('--compare=')) out.compare = arg.slice('--compare='.length)
    else throw new Error('unknown argument: ' + arg)
  }
  return out
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function percentile95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
}

function fmt(value, digits = 3) {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value)
}

function environment() {
  return {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform + '-' + process.arch,
    cpu: cpus()[0]?.model ?? 'unknown',
    cpuCount: cpus().length,
    loadavg: loadavg(),
    gitCommit: gitHead(),
  }
}

function checksumOf(scenario, value) {
  return scenario.checksum === undefined ? null : scenario.checksum(value)
}

function compareResults(results, path) {
  if (path === null) return []
  const baseline = JSON.parse(readFileSync(path, 'utf8'))
  const before = new Map(baseline.results.map(result => [result.id, result]))
  const regressions = []
  for (const result of results) {
    const prior = before.get(result.id)
    if (prior === undefined) continue
    result.baselineMedianMs = prior.medianMs
    result.baselineP95Ms = prior.p95Ms
    result.baselineCpuMedianMs = prior.cpuMedianMs
    result.baselineCpuP95Ms = prior.cpuP95Ms
    result.wallMedianSpeedup = prior.medianMs / result.medianMs
    result.wallP95Speedup = prior.p95Ms / result.p95Ms
    result.medianSpeedup = prior.cpuMedianMs / result.cpuMedianMs
    result.p95Speedup = prior.cpuP95Ms / result.cpuP95Ms
    result.checksumMatch = prior.checksum === result.checksum
    const reasons = []
    if (!result.checksumMatch) reasons.push('checksum changed')
    if (result.cpuMedianMs > prior.cpuMedianMs * REGRESSION_TOLERANCE) reasons.push('CPU median regression')
    if (result.cpuP95Ms > prior.cpuP95Ms * REGRESSION_TOLERANCE) reasons.push('CPU p95 regression')
    if (reasons.length > 0) {
      result.regression = reasons.join(', ')
      regressions.push(result.id + ': ' + result.regression)
    }
  }
  return regressions
}

async function measure(scenario, args) {
  let initialized = false
  try {
    if (scenario.setup !== undefined) {
      await scenario.setup()
      initialized = true
    }
    const warmup = args.warmup ?? scenario.warmup ?? 2
    const iterations = args.iterations ?? scenario.iterations ?? 11
    for (let i = 0; i < warmup; i += 1) {
      const value = await scenario.run()
      if (scenario.verify !== undefined) scenario.verify(value)
      checksumOf(scenario, value)
    }
    const runsMs = []
    const cpuRunsMs = []
    let checksum = null
    for (let i = 0; i < iterations; i += 1) {
      const started = performance.now()
      const cpuStarted = process.cpuUsage()
      const value = await scenario.run()
      const cpuUsed = process.cpuUsage(cpuStarted)
      const elapsed = performance.now() - started
      if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
        throw new Error('scenario returned an invalid value: ' + String(value))
      }
      runsMs.push(elapsed)
      cpuRunsMs.push((cpuUsed.user + cpuUsed.system) / 1000)
      if (scenario.verify !== undefined) scenario.verify(value)
      const currentChecksum = checksumOf(scenario, value)
      if (i === 0) checksum = currentChecksum
      else if (scenario.stable !== false && currentChecksum !== checksum) throw new Error('scenario checksum changed between unchanged runs: ' + scenario.id)
    }
    const med = median(runsMs)
    return {
      id: scenario.id,
      description: scenario.description,
      units: scenario.units,
      iterations,
      warmup,
      runsMs,
      cpuRunsMs,
      minMs: Math.min(...runsMs),
      medianMs: med,
      p95Ms: percentile95(runsMs),
      cpuMedianMs: median(cpuRunsMs),
      cpuP95Ms: percentile95(cpuRunsMs),
      meanMs: runsMs.reduce((a, b) => a + b, 0) / runsMs.length,
      opsPerSec: scenario.units / (med / 1000),
      checksum,
    }
  } finally {
    if (initialized && scenario.teardown !== undefined) await scenario.teardown()
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const selected = scenarios.filter(s => args.filter === null || args.filter.some(f => s.id.includes(f)))
  if (args.list) {
    for (const s of selected) process.stdout.write(s.id + '\t' + s.description + '\n')
    return
  }
  if (selected.length === 0) throw new Error('no benchmark scenarios matched')
  const env = environment()
  if (!args.json) {
    process.stdout.write('Agents benchmarks | node ' + env.node + ' | ' + env.platform + ' | ' + env.cpu + '\n')
    process.stdout.write('commit ' + (env.gitCommit ?? 'unknown') + ' | ' + env.timestamp + '\n\n')
    process.stdout.write('scenario'.padEnd(42) + 'wall med'.padStart(12) + 'wall p95'.padStart(12) + 'CPU med'.padStart(12) + 'CPU p95'.padStart(12) + '  checksum\n')
  }
  const results = []
  try {
    for (const scenario of selected) {
      const result = await measure(scenario, args)
      results.push(result)
      if (!args.json) {
        process.stdout.write(
          scenario.id.padEnd(42)
          + fmt(result.medianMs).padStart(12)
          + fmt(result.p95Ms).padStart(12)
          + fmt(result.cpuMedianMs).padStart(12)
          + fmt(result.cpuP95Ms).padStart(12)
          + '  ' + (result.checksum === null ? '-' : result.checksum.slice(0, 12)) + '\n',
        )
      }
    }
  } finally {
    cleanupBenchFixtures()
  }
  const regressions = compareResults(results, args.compare)
  const document = { environment: env, regressionTolerance: REGRESSION_TOLERANCE, results, regressions }
  const serialized = JSON.stringify(document, null, 2) + '\n'
  if (args.out !== null) writeFileSync(args.out, serialized)
  if (args.json) process.stdout.write(serialized)
  else if (args.compare !== null) {
    process.stdout.write('\ncomparison\n')
    for (const result of results) {
      if (result.medianSpeedup === undefined) continue
      process.stdout.write(result.id.padEnd(42) + ('CPU median ' + fmt(result.medianSpeedup, 2) + 'x').padStart(24) + ('CPU p95 ' + fmt(result.p95Speedup, 2) + 'x').padStart(22) + ('wall median ' + fmt(result.wallMedianSpeedup, 2) + 'x').padStart(25) + '\n')
    }
  }
  const checksumFailures = results.filter(result => result.checksumMatch === false)
  if (checksumFailures.length > 0) throw new Error('benchmark checksums changed: ' + checksumFailures.map(result => result.id).join(', '))
}

await main()
