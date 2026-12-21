// Benchmark for P4.3: SSH RTT convergence of SshHarnessRunner finish log fetch and cleanup.
// Uses a local /bin/sh face wrapped with fixed simulated RTT per exec; no network or real SSH host.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { SshHarnessRunner } from '../../packages/dsh-agents/src/host/harness-ssh.ts'
import { harnessShellQuote } from '../../packages/dsh-agents/src/host/harness-shell.ts'

const RTT_MS = 20
const ITERATIONS = 4
const LOG_CHUNK_RAW_BYTES = 1_000_000
const STDOUT_MAX_BYTES = 16 * 1024 * 1024
const STDERR_MAX_BYTES = 256 * 1024

const root = mkdtempSync(join(tmpdir(), 'dsh-perf-agents-log-'))
const activeChildren = new Set()

function sleepMs(ms) {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

function runLocalShell(command, home, timeoutMs, rttMs) {
  return (async () => {
    await sleepMs(rttMs / 2)
    const result = await new Promise((resolve) => {
      const child = spawn('/bin/sh', ['-c', command], {
        env: { ...process.env, HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      activeChildren.add(child)
      const out = []
      const err = []
      let timedOut = false
      let settled = false
      const timer = setTimeout(() => {
        timedOut = true
        try { child.kill('SIGKILL') } catch { /* Already gone. */ }
      }, Math.max(100, timeoutMs))
      const finish = (exitCode, failure) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeChildren.delete(child)
        resolve({
          success: exitCode === 0 && !timedOut,
          exitCode,
          timedOut,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          ...(failure === undefined ? {} : { error: failure }),
        })
      }
      child.stdout.on('data', chunk => out.push(chunk))
      child.stderr.on('data', chunk => err.push(chunk))
      child.on('error', error => finish(null, error.message))
      child.on('close', code => finish(code))
    })
    await sleepMs(rttMs / 2)
    return result
  })()
}

function makeFace(home, rttMs, onExec) {
  return {
    hosts: {
      list: () => [{ alias: 'dev' }],
      find: alias => (alias === 'dev' ? { alias } : undefined),
    },
    exec: async (_alias, command, options) => {
      if (onExec !== undefined) onExec(command)
      return await runLocalShell(command, home, options?.timeoutMs ?? 15_000, rttMs)
    },
    upload: async (_alias, localPath, remotePath) => {
      mkdirSync(dirname(remotePath), { recursive: true })
      writeFileSync(remotePath, readFileSync(localPath))
      return { bytes: readFileSync(localPath).length }
    },
  }
}

function makeLogBuffer(size, seed) {
  const units = [
    Buffer.from('ascii log line 0123456789 abcdefghij\n', 'utf8'),
    Buffer.from('中文混排日志éàü测试内容\n', 'utf8'),
    Buffer.from('€三字节内容\n', 'utf8'),
  ]
  const parts = []
  let total = 0
  let state = seed >>> 0
  while (total < size) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const unit = units[state % units.length]
    parts.push(unit)
    total += unit.length
  }
  return Buffer.concat(parts).subarray(0, size)
}

const GEN_SCRIPT = [
  "const fs = require('node:fs')",
  'const makeLogBuffer = ' + makeLogBuffer.toString(),
  'const [os, es, seed] = process.argv.slice(-3).map(Number)',
  'fs.writeSync(1, makeLogBuffer(os, seed))',
  'fs.writeSync(2, makeLogBuffer(es, (seed + 7919) >>> 0))',
  'process.exit(0)',
].join('\n')

// Pre-P4.3 baseline: verbatim old fetchLog loop (wc -c + tail -c +offset | head -c len | base64).
async function legacyFetchLog(face, alias, path, maxBytes) {
  const quoted = harnessShellQuote(path)
  const sizeResult = await face.exec(alias, 'wc -c < ' + quoted + ' 2>/dev/null || printf 0', { timeoutMs: 15_000 })
  if (!sizeResult.success || sizeResult.exitCode !== 0) throw new Error('baseline wc failed')
  const size = Number(sizeResult.stdout.trim())
  const chunks = []
  let offset = Math.max(0, size - maxBytes)
  while (offset < size) {
    const length = Math.min(LOG_CHUNK_RAW_BYTES, size - offset)
    const chunk = await face.exec(alias, 'tail -c +' + String(offset + 1) + ' ' + quoted + ' | head -c ' + String(length) + ' | base64', { timeoutMs: 30_000 })
    if (!chunk.success || chunk.exitCode !== 0) throw new Error('baseline tail failed')
    chunks.push(Buffer.from(chunk.stdout.replace(/\s+/g, ''), 'base64'))
    offset += length
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function legacyFinish(face, alias, directory) {
  const out = await legacyFetchLog(face, alias, directory + '/stdout.log', STDOUT_MAX_BYTES)
  const err = await legacyFetchLog(face, alias, directory + '/stderr.log', STDERR_MAX_BYTES)
  await face.exec(alias, 'rm -rf ' + harnessShellQuote(directory), { timeoutMs: 10_000 })
  return { stdout: out, stderr: err }
}

async function measureBefore(home, outBuf, errBuf, rttMs) {
  const dir = mkdtempSync(join(root, 'legacy-run-'))
  writeFileSync(join(dir, 'stdout.log'), outBuf)
  writeFileSync(join(dir, 'stderr.log'), errBuf)
  let execCount = 0
  const face = makeFace(home, rttMs, () => { execCount += 1 })
  const start = performance.now()
  const text = await legacyFinish(face, 'dev', dir)
  const ms = performance.now() - start
  if (existsSync(dir)) throw new Error('legacy cleanup left directory behind')
  return { ms, execCount, text }
}

function measureAfter(home, outSize, errSize, seed, rttMs) {
  const baseFace = makeFace(home, rttMs)
  let exitedSeen = false
  let finishExecs = 0
  let finishStartMs = 0
  const inFlight = new Set()
  const face = {
    ...baseFace,
    exec: (alias, command, options) => {
      const isStatus = command.includes('state=')
      if (!isStatus && exitedSeen) finishExecs += 1
      const p = baseFace.exec(alias, command, options).then((res) => {
        if (isStatus && !exitedSeen && res.stdout.startsWith('state=exited')) {
          exitedSeen = true
          finishStartMs = performance.now()
        }
        return res
      })
      inFlight.add(p)
      p.then(() => inFlight.delete(p), () => inFlight.delete(p))
      return p
    },
  }
  const seen = []
  const adapter = {
    id: 'bench-log', label: 'Bench', description: 'bench', defaultCommand: process.execPath,
    invocation: () => ({ argv: [process.execPath, '-e', GEN_SCRIPT, String(outSize), String(errSize), String(seed)] }),
    interpret: (input) => { seen.push(input); return { ok: input.exitCode === 0, text: input.stdout } },
  }
  const runner = new SshHarnessRunner({ ssh: () => face, pollIntervalMs: 5 })
  return (async () => {
    const runStart = performance.now()
    const handle = await runner.start({ id: 'b', name: 'b', adapter: 'b', enabled: true, transport: 'ssh', sshHost: 'dev', createdAt: 1, updatedAt: 1 }, adapter, { prompt: 'x', cwd: '/' })
    const outcome = await handle.result
    while (inFlight.size > 0) await Promise.all([...inFlight])
    const runMs = performance.now() - runStart
    const finishMs = finishStartMs > 0 ? performance.now() - finishStartMs : Number.NaN
    return { finishMs, runMs, execCount: finishExecs, text: { stdout: seen[0]?.stdout, stderr: seen[0]?.stderr }, outcome }
  })()
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function runScenario(label, outSize, errSize, seed) {
  const home = join(root, 'home-' + label)
  mkdirSync(home, { recursive: true })
  const outBuf = makeLogBuffer(outSize, seed)
  const errBuf = makeLogBuffer(errSize, (seed + 7919) >>> 0)
  const expected = { stdout: outBuf.toString('utf8'), stderr: errBuf.toString('utf8') }

  const baselineCheck = await measureBefore(home, outBuf, errBuf, 0)
  assert.deepStrictEqual(baselineCheck.text, expected, label + ': legacy baseline text mismatch')
  const afterCheck = await measureAfter(home, outSize, errSize, seed, RTT_MS)
  assert.equal(afterCheck.outcome.ok, true, label + ': runner outcome not ok: ' + String(afterCheck.outcome.error))
  assert.deepStrictEqual(afterCheck.text, baselineCheck.text, label + ': new SshHarnessRunner output differs from legacy baseline')

  await measureBefore(home, outBuf, errBuf, RTT_MS)
  await measureAfter(home, outSize, errSize, seed, RTT_MS)

  const beforeRuns = []
  const afterRuns = []
  for (let i = 0; i < ITERATIONS; i += 1) {
    const b = await measureBefore(home, outBuf, errBuf, RTT_MS)
    assert.deepStrictEqual(b.text, baselineCheck.text)
    beforeRuns.push(b)
    const a = await measureAfter(home, outSize, errSize, seed, RTT_MS)
    assert.deepStrictEqual(a.text, baselineCheck.text)
    assert.equal(a.outcome.ok, true)
    afterRuns.push(a)
  }
  const beforeMs = median(beforeRuns.map(r => r.ms))
  const afterMs = median(afterRuns.map(r => r.finishMs))
  const beforeExecs = Math.round(median(beforeRuns.map(r => r.execCount)))
  const afterExecs = Math.round(median(afterRuns.map(r => r.execCount)))
  return {
    scenario: label,
    stdoutBytes: outSize,
    stderrBytes: errSize,
    rttMs: RTT_MS,
    beforeFinishMs: Number(beforeMs.toFixed(2)),
    afterFinishMs: Number(afterMs.toFixed(2)),
    speedup: Number((beforeMs / afterMs).toFixed(2)),
    beforeExecs,
    afterExecs,
    rttFloorBeforeMs: beforeExecs * RTT_MS,
    rttFloorAfterMs: afterExecs * RTT_MS,
  }
}

const keepAlive = setInterval(() => {}, 1000)
try {
  const results = [
    await runScenario('small-200KB-out-20KB-err', 200 * 1024, 20 * 1024, 4242),
    await runScenario('large-4MiB-out-20KB-err', 4 * 1024 * 1024, 20 * 1024, 7777),
  ]
  console.log('scenario                         | before ms | after ms | speedup | execs before->after')
  console.log('---------------------------------+-----------+----------+---------+--------------------')
  for (const r of results) {
    const cols = [
      r.scenario.padEnd(32),
      r.beforeFinishMs.toFixed(1).padStart(9),
      r.afterFinishMs.toFixed(1).padStart(8),
      (r.speedup.toFixed(2) + 'x').padStart(7),
      String(r.beforeExecs + ' -> ' + r.afterExecs).padStart(18),
    ]
    console.log(cols.join(' | '))
  }
  console.log('JSON ' + JSON.stringify({ rttMsPerExec: RTT_MS, iterations: ITERATIONS, equivalence: 'assert.deepStrictEqual passed', results }))
} finally {
  clearInterval(keepAlive)
  for (const child of activeChildren) {
    try { child.kill('SIGKILL') } catch { /* Already gone. */ }
  }
  rmSync(root, { recursive: true, force: true })
}
