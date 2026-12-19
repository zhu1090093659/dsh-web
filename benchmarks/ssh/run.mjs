// SSH plugin benchmark runner. Usage: node benchmarks/ssh/run.mjs [--filter=parse] [--iterations=N] [--warmup=N] [--json] [--out=file]

import { writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { cpus } from 'node:os'
import { performance } from 'node:perf_hooks'
import { registerHooks } from 'node:module'
import { load as tsLoad } from './ts-loader.mjs'

registerHooks({ load: tsLoad })
const { cleanupBenchFixtures, scenarios } = await import('./scenarios.mjs')
const { agentsScenarios } = await import('./agents-scenarios.mjs')

function parseArgs(argv) {
  const out = { filter: null, iterations: null, warmup: 2, json: false, out: null, list: false }
  for (const arg of argv) {
    if (arg === '--json') out.json = true
    else if (arg === '--list') out.list = true
    else if (arg.startsWith('--filter=')) out.filter = arg.slice('--filter='.length).split(',').filter(Boolean)
    else if (arg.startsWith('--iterations=')) out.iterations = Math.max(1, Number(arg.slice('--iterations='.length)) || 1)
    else if (arg.startsWith('--warmup=')) out.warmup = Math.max(0, Number(arg.slice('--warmup='.length)) || 0)
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length)
    else throw new Error('unknown argument: ' + arg)
  }
  return out
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch { return null }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function fmt(value, digits = 2) {
  return Number.isFinite(value) ? value.toFixed(digits) : String(value)
}

function environment() {
  return {
    timestamp: new Date().toISOString(),
    node: process.version,
    platform: process.platform + '-' + process.arch,
    cpu: cpus()[0]?.model ?? 'unknown',
    cpuCount: cpus().length,
    gitCommit: gitHead(),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const selected = [...scenarios, ...agentsScenarios].filter(s => args.filter === null || args.filter.some(f => s.id.includes(f)))
  if (args.list) {
    for (const s of selected) process.stdout.write(s.id + '\t' + s.description + '\n')
    return
  }
  const env = environment()
  if (!args.json) {
    process.stdout.write('SSH benchmarks | node ' + env.node + ' | ' + env.platform + ' | ' + env.cpu + '\n')
    process.stdout.write('commit ' + (env.gitCommit ?? 'unknown') + ' | ' + env.timestamp + '\n\n')
    process.stdout.write('scenario'.padEnd(28) + 'median ms'.padStart(11) + 'min ms'.padStart(10) + 'ops/s'.padStart(12) + '  units/run  notes\n')
  }
  const results = []
  try {
    for (const scenario of selected) {
      if (scenario.setup !== undefined) await scenario.setup()
      const iterations = args.iterations ?? scenario.iterations ?? 5
      for (let i = 0; i < args.warmup; i += 1) await scenario.run()
      const runs = []
      for (let i = 0; i < iterations; i += 1) {
        const started = performance.now()
        const value = await scenario.run()
        const elapsed = performance.now() - started
        if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
          throw new Error('scenario returned an invalid value: ' + String(value))
        }
        runs.push(elapsed)
      }
      const med = median(runs)
      if (scenario.teardown !== undefined) await scenario.teardown()
      const min = Math.min(...runs)
      const mean = runs.reduce((a, b) => a + b, 0) / runs.length
      const result = {
        id: scenario.id,
        description: scenario.description,
        units: scenario.units,
        iterations,
        runsMs: runs,
        minMs: min,
        medianMs: med,
        meanMs: mean,
        opsPerSec: scenario.units / (med / 1000),
      }
      results.push(result)
      if (!args.json) {
        process.stdout.write(
          scenario.id.padEnd(28)
          + fmt(med).padStart(11)
          + fmt(min).padStart(10)
          + fmt(result.opsPerSec, 0).padStart(12)
          + String(scenario.units).padStart(11)
          + '  ' + scenario.description + '\n',
        )
      }
    }
  } finally {
    cleanupBenchFixtures()
  }
  const document = { environment: env, results }
  const serialized = JSON.stringify(document, null, 2) + '\n'
  if (args.out !== null) writeFileSync(args.out, serialized)
  if (args.json) process.stdout.write(serialized)
}

await main()
