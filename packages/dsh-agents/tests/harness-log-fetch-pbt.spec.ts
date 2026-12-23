import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import type { HarnessAdapter, HarnessOutputInput } from '../src/host/harness-adapter.ts'
import { SshHarnessRunner, type HarnessSshExecOptions, type HarnessSshExecResult, type HarnessSshFace } from '../src/host/harness-ssh.ts'
import { HARNESS_STDERR_MAX_BYTES, HARNESS_STDOUT_MAX_BYTES } from '../src/host/harness-runner.ts'
import { fakeProfile, makeFakeSshFace } from './harness-helpers.ts'

const FAST_OUT_CAP = 800_000
const FAST_ERR_CAP = 200_000
const FAST_MARKER = '__DSH_SSH_LOG_SPLIT_A__'
const TAIL_RE = /^tail -c \+(\d+) .* \| head -c (\d+) \| base64$/

const roots: string[] = []
const runnerPids: number[] = []

afterEach(() => {
  for (const pid of runnerPids.splice(0)) killOwnGroup(pid)
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function killOwnGroup(pid: number): void {
  // MSYS shell PID files carry pseudo PIDs and stale numbers can alias live Win32 processes.
  if (process.platform === 'win32') return
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  try {
    const raw = readFileSync('/proc/' + String(pid) + '/stat', 'utf8')
    const words = raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/)
    if (words[2] === String(pid)) process.kill(-pid, 'SIGKILL')
  } catch { /* Already gone. */ }
  try { process.kill(pid, 'SIGKILL') } catch { /* Already gone. */ }
}

function makeLogBuffer(size: number, seed: number): Buffer {
  const units = [
    Buffer.from('ascii line 0123456789 abcdefghij\n', 'utf8'),
    Buffer.from('中文混排éàü测试行\n', 'utf8'),
    Buffer.from('€三字节\n', 'utf8'),
    Buffer.from('x\n', 'utf8'),
  ]
  const parts: Buffer[] = []
  let total = 0
  let state = seed >>> 0
  while (total < size) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const unit = units[state % units.length]!
    parts.push(unit)
    total += unit.length
  }
  return Buffer.concat(parts).subarray(0, size)
}

function tailWindow(buf: Buffer, maxBytes: number): string {
  return buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8')
}

const GEN_SCRIPT = [
  "const fs = require('node:fs')",
  'const makeLogBuffer = ' + makeLogBuffer.toString(),
  'const [os, es, seed, code] = process.argv.slice(-4).map(Number)',
  'fs.writeSync(1, makeLogBuffer(os, seed))',
  'fs.writeSync(2, makeLogBuffer(es, (seed + 7919) >>> 0))',
  'process.exit(code)',
].join('\n')

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function makeLogAdapter(argv: string[], seen: HarnessOutputInput[]): HarnessAdapter {
  return {
    id: 'fake-log-pbt',
    label: 'Fake Log PBT',
    description: 'Captures raw harness output for byte-exact comparison',
    defaultCommand: process.execPath,
    invocation: () => ({ argv }),
    interpret: (input) => {
      seen.push(input)
      return input.exitCode === 0
        ? { ok: true, text: input.stdout }
        : { ok: false, text: input.stdout, error: 'exit-' + String(input.exitCode) }
    },
  }
}

function expectedOutcome(outBuf: Buffer, errBuf: Buffer, exitCode: number) {
  const stdout = tailWindow(outBuf, HARNESS_STDOUT_MAX_BYTES)
  const stderr = tailWindow(errBuf, HARNESS_STDERR_MAX_BYTES)
  return {
    input: { stdout, stderr, exitCode },
    outcome: exitCode === 0 ? { ok: true, text: stdout } : { ok: false, text: stdout, error: 'exit-' + String(exitCode) },
  }
}

type ExecWrap = (
  command: string,
  options: HarnessSshExecOptions | undefined,
  runBase: () => Promise<HarnessSshExecResult>,
) => Promise<HarnessSshExecResult>

function makeTrackedFace(home: string, wrapExec?: ExecWrap) {
  mkdirSync(home, { recursive: true })
  const base = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
  const commands: string[] = []
  const finishExecs: string[] = []
  const uploads: string[] = []
  const cleanups: Array<Promise<unknown>> = []
  let exitedSeen = false
  const face: HarnessSshFace = {
    ...base,
    exec: (alias, command, options) => {
      commands.push(command)
      const isStatus = command.includes('state=')
      if (!isStatus && exitedSeen) finishExecs.push(command)
      const runBase = (): Promise<HarnessSshExecResult> => base.exec(alias, command, options)
      const pending = Promise.resolve().then(() => (wrapExec === undefined ? runBase() : wrapExec(command, options, runBase)))
      const tracked = pending.then((res) => {
        if (isStatus && res.stdout.startsWith('state=exited')) exitedSeen = true
        if (command.includes('cat pid')) {
          const pid = Number(res.stdout.trim().split(/\r?\n/).pop()?.trim())
          if (Number.isSafeInteger(pid) && pid > 1) runnerPids.push(pid)
        }
        return res
      })
      if (command.startsWith('rm -rf ')) cleanups.push(tracked)
      return tracked
    },
    upload: async (alias, localPath, remotePath) => {
      uploads.push(remotePath)
      return await base.upload!(alias, localPath, remotePath)
    },
  }
  const runDir = (): string => {
    const cmdSh = uploads.slice().reverse().find(path => path.endsWith('/cmd.sh')) ?? ''
    return cmdSh.slice(0, -'/cmd.sh'.length)
  }
  const runsRoot = join(home, '.dsh', 'dsh-agents', 'harness-runs')
  const leftoverRuns = (): string[] => (existsSync(runsRoot) ? readdirSync(runsRoot) : [])
  return { face, commands, finishExecs, cleanups, runDir, leftoverRuns }
}

function genArgv(outSize: number, errSize: number, seed: number, exitCode: number): string[] {
  return [process.execPath, '-e', GEN_SCRIPT, String(outSize), String(errSize), String(seed), String(exitCode)]
}

function sshProfileFor() {
  return fakeProfile({ transport: 'ssh', sshHost: 'dev' })
}

function expectedBuffers(outSize: number, errSize: number, seed: number): { outBuf: Buffer; errBuf: Buffer } {
  return { outBuf: makeLogBuffer(outSize, seed), errBuf: makeLogBuffer(errSize, (seed + 7919) >>> 0) }
}

describe('ssh harness finish log fetch RTT convergence', () => {
  it('operator finishing small utf8 logs uses one finish exec with exact output exit code and cleanup', async () => {
    // Given a short command emitting 200 KiB multi-byte stdout and 20 KiB stderr with exit code 0
    const home = join(tempDir('dsh-agents-log-fast-'), 'home')
    const seed = 101
    const outSize = 200 * 1024
    const errSize = 20 * 1024
    const { outBuf, errBuf } = expectedBuffers(outSize, errSize, seed)
    const expected = expectedOutcome(outBuf, errBuf, 0)
    const seen: HarnessOutputInput[] = []
    const tracked = makeTrackedFace(home)
    const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs: 5 })

    // When the run completes and finish fetches logs plus cleans the remote directory
    const handle = await runner.start(sshProfileFor(), makeLogAdapter(genArgv(outSize, errSize, seed, 0), seen), { prompt: 'x', cwd: '/' })
    const outcome = await handle.result
    await Promise.all(tracked.cleanups)

    // Then finish issues exactly 1 exec instead of 5 and gets byte-exact logs with directory removed
    expect(tracked.finishExecs).toHaveLength(1)
    expect(tracked.finishExecs[0]!.startsWith('tail -c ' + String(FAST_OUT_CAP) + ' ')).toBe(true)
    expect(tracked.finishExecs.some(c => c.startsWith('wc -c < ') || c.startsWith('tail -c +') || c.startsWith('rm -rf '))).toBe(false)
    expect(tracked.finishExecs.length).toBeLessThan(5)
    expect(seen).toEqual([expected.input])
    expect(outcome).toEqual(expected.outcome)
    expect(existsSync(tracked.runDir())).toBe(false)
    expect(tracked.leftoverRuns()).toEqual([])
  }, 20_000)

  it('operator finishing oversized logs falls back to ordered offset tails with exact windows and cleanup', async () => {
    // Given a 1.7 MB stdout exceeding fast and chunk budgets plus a 300 KiB stderr exceeding 256 KiB maxBytes
    const home = join(tempDir('dsh-agents-log-large-'), 'home')
    const seed = 202
    const outSize = 1_700_001
    const errSize = 300 * 1024
    const { outBuf, errBuf } = expectedBuffers(outSize, errSize, seed)
    const expected = expectedOutcome(outBuf, errBuf, 0)
    const seen: HarnessOutputInput[] = []
    const tracked = makeTrackedFace(home)
    const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs: 5 })

    // When the run finishes and oversized streams fall back to offset chunk loops
    const handle = await runner.start(sshProfileFor(), makeLogAdapter(genArgv(outSize, errSize, seed, 0), seen), { prompt: 'x', cwd: '/' })
    const outcome = await handle.result
    await Promise.all(tracked.cleanups)
    const ranges = tracked.finishExecs
      .filter(command => command.startsWith('tail -c +'))
      .map((command) => {
        const match = TAIL_RE.exec(command)
        return match === null ? null : [Number(match[1]), Number(match[2])]
      })

    // Then every byte in the tail windows arrives in exact offset order and remote directory is removed
    expect(seen).toEqual([expected.input])
    expect(outcome).toEqual(expected.outcome)
    expect(outSize).toBeGreaterThan(FAST_OUT_CAP)
    expect(errSize).toBeGreaterThan(FAST_ERR_CAP)
    expect(ranges).toEqual([
      [1, 1_000_000],
      [1_000_001, outSize - 1_000_000],
      [errSize - HARNESS_STDERR_MAX_BYTES + 1, HARNESS_STDERR_MAX_BYTES],
    ])
    expect(existsSync(tracked.runDir())).toBe(false)
    expect(tracked.leftoverRuns()).toEqual([])
  }, 30_000)

  it('operator seeded random log lengths and exit codes across boundaries match exact bytes in 80 runs', async () => {
    // Given 80 seeded combinations spanning empty, fast caps, chunk boundaries, max windows and random sizes
    const home = join(tempDir('dsh-agents-log-pbt80-'), 'home')
    mkdirSync(home, { recursive: true })
    const rng = createPrng(0x51a7c0de)
    const outBounds = [0, 1, FAST_OUT_CAP - 1, FAST_OUT_CAP, FAST_OUT_CAP + 1, 999_999, 1_000_000, 1_000_001, 2 * 1024 * 1024]
    const errBounds = [0, 1, FAST_ERR_CAP - 1, FAST_ERR_CAP, FAST_ERR_CAP + 1, HARNESS_STDERR_MAX_BYTES, 300 * 1024]
    const codes = [0, 0, 0, 0, 7]
    const cases = Array.from({ length: 80 }, (_unused, i) => {
      const boundary = i < 30
      const small = !boundary && i % 2 === 1
      const outSize = boundary ? outBounds[i % outBounds.length]! : rng.int(0, small ? 40_000 : 2 * 1024 * 1024)
      const errSize = boundary ? errBounds[(i * 3) % errBounds.length]! : rng.int(0, small ? 20_000 : 300 * 1024)
      const exitCode = boundary ? codes[i % codes.length]! : rng.pick(codes)
      return { outSize, errSize, exitCode, seed: rng.int(1, 1_000_000) }
    })
    const failures: string[] = []
    let completed = 0
    let singleExecRuns = 0

    // When each seeded run executes through SshHarnessRunner against a real /bin/sh face
    for (let i = 0; i < cases.length; i += 1) {
      const item = cases[i]!
      const { outBuf, errBuf } = expectedBuffers(item.outSize, item.errSize, item.seed)
      const expected = expectedOutcome(outBuf, errBuf, item.exitCode)
      const seen: HarnessOutputInput[] = []
      const tracked = makeTrackedFace(home)
      const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs: 3 })
      try {
        const handle = await runner.start(sshProfileFor(), makeLogAdapter(genArgv(item.outSize, item.errSize, item.seed, item.exitCode), seen), { prompt: 'p', cwd: '/' })
        const outcome = await handle.result
        await Promise.all(tracked.cleanups)
        if (tracked.finishExecs.length === 1) singleExecRuns += 1
        expect(seen, 'run ' + String(i) + ' seen input').toEqual([expected.input])
        expect(outcome, 'run ' + String(i) + ' outcome').toEqual(expected.outcome)
        expect(existsSync(tracked.runDir()), 'run ' + String(i) + ' dir removed').toBe(false)
        expect(tracked.leftoverRuns()).toEqual([])
        completed += 1
      } catch (error) {
        failures.push('run ' + String(i) + ' ' + JSON.stringify({ out: item.outSize, err: item.errSize, code: item.exitCode }) + ': ' + String(error instanceof Error ? error.message : error).slice(0, 400))
      }
    }

    // Then all 80 runs match original decoded bytes and exit codes, with fast and fallback paths both exercised
    expect(failures).toEqual([])
    expect(completed).toBe(80)
    expect(singleExecRuns).toBeGreaterThan(15)
    expect(singleExecRuns).toBeLessThan(80)
  }, 120_000)

  it('operator malformed half garbage or failed fast replies fall back to legacy fetch with exact logs', async () => {
    // Given five fault modes injected only into the combined fast command on a real /bin/sh face
    const modes = ['garbage', 'half', 'bad-magic', 'extra-trailer', 'throw'] as const
    const summaries: Array<Record<string, unknown>> = []
    const ok = (stdout: string): HarnessSshExecResult => ({ success: true, exitCode: 0, timedOut: false, stdout, stderr: '' })

    // When finish receives an unusable fast reply for each mode
    for (const mode of modes) {
      const home = join(tempDir('dsh-agents-log-fb-'), 'home')
      const rawFace = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
      const outSize = 120_345
      const errSize = 30_777
      const seed = 303
      const { outBuf, errBuf } = expectedBuffers(outSize, errSize, seed)
      const expected = expectedOutcome(outBuf, errBuf, 0)
      const seen: HarnessOutputInput[] = []
      const wrap: ExecWrap = async (command, options, runBase) => {
        if (!command.includes(FAST_MARKER)) return await runBase()
        if (mode === 'garbage') return ok('random shell banner without protocol\n')
        if (mode === 'throw') throw new Error('simulated combined exec transport drop')
        const cut = command.indexOf('\nif [ "$os" -le')
        const safeCmd = cut > 0 ? command.slice(0, cut) : command
        const real = await rawFace.exec('dev', safeCmd, options)
        if (mode === 'half') return ok(real.stdout.slice(0, Math.floor(real.stdout.length / 2)))
        if (mode === 'bad-magic') return ok(real.stdout.replace('DSH_SSH_LOG_V1', 'BAD_MAGIC_V0'))
        return ok(real.stdout + 'DSH_SSH_LOG_CLEANED\nextra-trailer\n')
      }
      const tracked = makeTrackedFace(home, wrap)
      const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs: 5 })
      const handle = await runner.start(sshProfileFor(), makeLogAdapter(genArgv(outSize, errSize, seed, 0), seen), { prompt: 'x', cwd: '/' })
      const outcome = await handle.result
      await Promise.all(tracked.cleanups)
      summaries.push({
        mode,
        seenExact: JSON.stringify(seen) === JSON.stringify([expected.input]),
        outcomeExact: JSON.stringify(outcome) === JSON.stringify(expected.outcome),
        wcCount: tracked.finishExecs.filter(c => c.startsWith('wc -c < ')).length,
        tailCount: tracked.finishExecs.filter(c => c.startsWith('tail -c +')).length,
        rmCount: tracked.finishExecs.filter(c => c.startsWith('rm -rf ')).length,
        dirGone: !existsSync(tracked.runDir()) && tracked.leftoverRuns().length === 0,
      })
    }

    // Then every fault mode falls back to wc/tail/rm and recovers byte-exact logs and cleanup
    expect(summaries).toEqual(modes.map(mode => ({
      mode,
      seenExact: true,
      outcomeExact: true,
      wcCount: 2,
      tailCount: 2,
      rmCount: 1,
      dirGone: true,
    })))
  }, 60_000)
})
