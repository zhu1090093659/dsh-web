// Usage: node benchmarks/agents/interleaved.mjs --baseline=/path/to/base --current=/path/to/current [--filter=reader] [--rounds=5] [--iterations=11] [--out=after.json]

import { execFile } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function parseArgs(argv) {
  const out = { baseline: null, current: process.cwd(), filter: null, rounds: 5, iterations: null, warmup: 2, out: null }
  for (const arg of argv) {
    if (arg.startsWith('--baseline=')) out.baseline = resolve(arg.slice('--baseline='.length))
    else if (arg.startsWith('--current=')) out.current = resolve(arg.slice('--current='.length))
    else if (arg.startsWith('--filter=')) out.filter = arg.slice('--filter='.length)
    else if (arg.startsWith('--rounds=')) out.rounds = Math.max(1, Math.min(20, Number(arg.slice('--rounds='.length)) || 1))
    else if (arg.startsWith('--iterations=')) out.iterations = Math.max(3, Math.min(201, Number(arg.slice('--iterations='.length)) || 3))
    else if (arg.startsWith('--warmup=')) out.warmup = Math.max(0, Math.min(50, Number(arg.slice('--warmup='.length)) || 0))
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length)
    else throw new Error('unknown argument: ' + arg)
  }
  if (out.baseline === null) throw new Error('--baseline is required')
  return out
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
}

async function measure(root, args) {
  const argv = [join(root, 'benchmarks/agents/run.mjs'), '--json', '--warmup=' + args.warmup]
  if (args.filter !== null) argv.push('--filter=' + args.filter)
  if (args.iterations !== null) argv.push('--iterations=' + args.iterations)
  const { stdout } = await execFileAsync(process.execPath, argv, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(stdout)
}

function blankSamples() { return { wall: [], cpu: [], checksums: new Set() } }

function addDocument(samples, document) {
  for (const result of document.results) {
    const current = samples.get(result.id) ?? { baseline: blankSamples(), current: blankSamples() }
    samples.set(result.id, current)
  }
}

function append(samples, side, document) {
  for (const result of document.results) {
    const target = samples.get(result.id)[side]
    target.wall.push(...result.runsMs)
    target.cpu.push(...result.cpuRunsMs)
    if (result.checksum !== null) target.checksums.add(result.checksum)
  }
}

function summarize(samples) {
  return {
    samples: samples.wall.length,
    wallMedianMs: median(samples.wall),
    wallP95Ms: p95(samples.wall),
    cpuMedianMs: median(samples.cpu),
    cpuP95Ms: p95(samples.cpu),
    wallRunsMs: samples.wall,
    cpuRunsMs: samples.cpu,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const samples = new Map()
  const commits = { baseline: new Set(), current: new Set() }
  for (let round = 0; round < args.rounds; round += 1) {
    const order = round % 2 === 0 ? ['baseline', 'current'] : ['current', 'baseline']
    for (const side of order) {
      const root = side === 'baseline' ? args.baseline : args.current
      const document = await measure(root, args)
      commits[side].add(document.environment.gitCommit)
      addDocument(samples, document)
      append(samples, side, document)
    }
  }
  const results = []
  for (const [id, pair] of samples) {
    if (pair.baseline.wall.length === 0 || pair.current.wall.length === 0) continue
    const baselineChecksums = [...pair.baseline.checksums]
    const currentChecksums = [...pair.current.checksums]
    if (baselineChecksums.length !== 1 || currentChecksums.length !== 1 || baselineChecksums[0] !== currentChecksums[0]) {
      throw new Error('checksum mismatch for ' + id)
    }
    const baseline = summarize(pair.baseline)
    const current = summarize(pair.current)
    results.push({
      id,
      checksum: baselineChecksums[0] ?? null,
      baseline,
      current,
      speedup: {
        wallMedian: baseline.wallMedianMs / current.wallMedianMs,
        wallP95: baseline.wallP95Ms / current.wallP95Ms,
        cpuMedian: baseline.cpuMedianMs / current.cpuMedianMs,
        cpuP95: baseline.cpuP95Ms / current.cpuP95Ms,
      },
    })
  }
  if (results.length === 0) throw new Error('no shared scenarios produced samples')
  const document = {
    method: 'ABBA-interleaved-processes',
    timestamp: new Date().toISOString(),
    rounds: args.rounds,
    warmup: args.warmup,
    iterations: args.iterations ?? 'scenario-default',
    baselineCommit: [...commits.baseline],
    currentCommit: [...commits.current],
    results,
  }
  const serialized = JSON.stringify(document, null, 2) + '\n'
  if (args.out !== null) writeFileSync(args.out, serialized)
  for (const result of results) {
    process.stdout.write(result.id.padEnd(42)
      + ' wall median ' + result.speedup.wallMedian.toFixed(2) + 'x'
      + ' wall p95 ' + result.speedup.wallP95.toFixed(2) + 'x'
      + ' CPU median ' + result.speedup.cpuMedian.toFixed(2) + 'x'
      + ' CPU p95 ' + result.speedup.cpuP95.toFixed(2) + 'x\n')
  }
}

await main()
