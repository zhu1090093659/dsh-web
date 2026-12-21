import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { parseLauncherStatus, runDirectory } from '../src/core/launcher.ts'
import { shellQuote } from '../src/core/shell.ts'
import { LAUNCHER_SCRIPT } from '../src/core/launcher-script.ts'
import { SSH_LEDGER_LIMIT_BYTES, SSH_LEDGER_VERSION, trimSshLedgerPayload, type SshLedgerPayload } from '../src/core/ledger.ts'
import { noPosixHost } from './support/posix-host.ts'

interface ActiveRun {
  script: string
  env: NodeJS.ProcessEnv
  runId: string
}

const roots: string[] = []
const directChildren: ChildProcess[] = []
const trackedPids: number[] = []
const activeRuns: ActiveRun[] = []
const syncBuffer = new SharedArrayBuffer(4)
const syncInts = new Int32Array(syncBuffer)

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function isRunning(pid: number): boolean {
  if (!isAlive(pid)) return false
  if (process.platform !== 'linux') return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const rest = stat.slice(stat.lastIndexOf(')') + 1).trim()
    return !rest.startsWith('Z') && !rest.startsWith('X')
  } catch {
    return false
  }
}

function waitSync(predicate: () => boolean, timeoutMs = 5_000): boolean {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return predicate()
    Atomics.wait(syncInts, 0, 0, 20)
  }
  return true
}

function procStartTime(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)
  return fields[19] ?? ''
}

function installRunner(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true })
  const script = join(stateDir, 'runner.sh')
  writeFileSync(script, LAUNCHER_SCRIPT, { mode: 0o755 })
  return script
}

function prepareRun(stateDir: string, runId: string, body: string, cwd: string): string {
  const dir = runDirectory(stateDir, runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cmd.sh'), body)
  writeFileSync(join(dir, 'cwd'), cwd)
  return dir
}

function makeNoSetsidBin(root: string): string {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  const names = ['sh', 'cat', 'mkdir', 'rm', 'rmdir', 'sleep', 'tr', 'wc', 'tail', 'head', 'printf', 'nohup', 'ps', 'mv', 'chmod']
  for (const name of names) {
    const target = execFileSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' }).trim()
    if (target.startsWith('/')) symlinkSync(realpathSync(target), join(bin, name))
  }
  symlinkSync(process.execPath, join(bin, 'node'))
  return bin
}

function runVerb(script: string, env: NodeJS.ProcessEnv, args: readonly string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync('/bin/sh', [script, ...args], { env, encoding: 'utf8', timeout: 10_000 })
  return { code: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function tailText(script: string, env: NodeJS.ProcessEnv, runId: string, offset: number): string {
  const result = spawnSync('/bin/sh', [script, 'tail', runId, String(offset)], { env, encoding: 'utf8', timeout: 10_000 })
  return result.stdout ?? ''
}

afterEach(async () => {
  for (const run of activeRuns.splice(0)) {
    spawnSync('/bin/sh', [run.script, 'cancel', run.runId], { env: run.env, stdio: 'ignore', timeout: 10_000 })
  }
  for (const child of directChildren.splice(0)) {
    const done = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('exit', () => resolve())
    })
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await done
  }
  for (const pid of trackedPids) {
    if (isAlive(pid)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
    }
  }
  waitSync(() => trackedPids.every(pid => !isAlive(pid)), 3_000)
  trackedPids.length = 0
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(noPosixHost)('launcher process identity and no-setsid lifecycle', () => {
  it('operator cancelling without setsid kills wrapper and deep worker descendants without touching the caller group', () => {
    // Given a PATH without setsid and a run whose worker spawns a stdin-held grandchild node process
    const root = makeRoot('dsh-ssh-nosetsid-')
    const bin = makeNoSetsidBin(root)
    expect(spawnSync('/bin/sh', ['-c', 'command -v setsid'], { env: { PATH: bin } }).status).toBeGreaterThan(0)
    const stateDir = join(root, 'state')
    const script = installRunner(stateDir)
    const env = { ...process.env, PATH: bin, TASK_BOARD_SSH_STATE: stateDir }
    const witness = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })
    directChildren.push(witness)
    const witnessPid = witness.pid as number
    const dir = runDirectory(stateDir, 'run-tree')
    const pidFile = join(dir, 'tree-pids')
    const workerCode = [
      'const fs=require("node:fs")',
      'const cp=require("node:child_process")',
      'const g=cp.spawn(process.execPath,["-e","process.stdin.resume()"],{stdio:["pipe","ignore","ignore"]})',
      'fs.writeFileSync(process.argv[1],process.pid+" "+g.pid)',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)',
    ].join(';')
    prepareRun(stateDir, 'run-tree', `node -e ${shellQuote(workerCode)} ${shellQuote(pidFile)}\n`, root)

    // When the run is started and then cancelled
    const started = parseLauncherStatus(runVerb(script, env, ['start', 'run-tree']).stdout)
    activeRuns.push({ script, env, runId: 'run-tree' })
    const ready = waitSync(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().split(' ').length === 2)
    expect(ready).toBe(true)
    const [workerPid, grandPid] = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number) as [number, number]
    const wrapperPid = started.pid as number
    trackedPids.push(wrapperPid, workerPid, grandPid)
    expect(started.state).toBe('running')
    expect(isRunning(workerPid) && isRunning(grandPid)).toBe(true)
    const before = parseLauncherStatus(runVerb(script, env, ['status', 'run-tree']).stdout)
    expect(before.state).toBe('running')
    expect(before.pid).toBe(wrapperPid)
    expect(readFileSync(join(dir, 'pid.start'), 'utf8').trim()).toBe(procStartTime(wrapperPid))

    const cancelled = parseLauncherStatus(runVerb(script, env, ['cancel', 'run-tree']).stdout)

    // Then wrapper and every descendant node are gone while same-group witnesses stay alive
    expect(cancelled).toEqual({ state: 'cancelled', pid: wrapperPid })
    expect(waitSync(() => !isAlive(wrapperPid) && !isAlive(workerPid) && !isAlive(grandPid))).toBe(true)
    expect([wrapperPid, workerPid, grandPid].map(isAlive)).toEqual([false, false, false])
    const after = parseLauncherStatus(runVerb(script, env, ['status', 'run-tree']).stdout)
    expect(after.state).toBe('cancelled')
    expect(after.exitCode).toBe(143)
    expect(isRunning(witnessPid)).toBe(true)
    expect(isRunning(process.pid)).toBe(true)
  })

  it('operator reading status or cancelling a reused pid with mismatched pid.start never touches the victim', () => {
    // Given a live unrelated victim process and a run dir whose pid points at it with a forged pid.start
    const root = makeRoot('dsh-ssh-reuse-')
    const bin = makeNoSetsidBin(root)
    const stateDir = join(root, 'state')
    const script = installRunner(stateDir)
    const env = { ...process.env, PATH: bin, TASK_BOARD_SSH_STATE: stateDir }
    const victim = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })
    directChildren.push(victim)
    const victimPid = victim.pid as number
    const runId = 'run-reused'
    const dir = runDirectory(stateDir, runId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'pid'), `${victimPid}\n`)
    writeFileSync(join(dir, 'pid.start'), '999999999999999999\n')
    writeFileSync(join(dir, 'stdout.log'), '')

    // When status and cancel run against that run dir
    const statusRaw = runVerb(script, env, ['status', runId]).stdout.trim()
    const status = parseLauncherStatus(statusRaw)
    const cancelRaw = runVerb(script, env, ['cancel', runId]).stdout.trim()
    const cancelled = parseLauncherStatus(cancelRaw)
    const afterRaw = runVerb(script, env, ['status', runId]).stdout.trim()

    // Then victim is never signaled and never reported as the live runner
    expect(statusRaw).toBe('state=lost bytes=0')
    expect(status).toEqual({ state: 'lost', bytes: 0 })
    expect(cancelRaw).toBe('state=not-running')
    expect(cancelled).toEqual({ state: 'not-running' })
    expect(afterRaw).toBe('state=lost bytes=0')
    expect(isRunning(victimPid)).toBe(true)
  })

  it('operator using a legacy run directory without pid.start keeps the plain kill -0 liveness behavior', () => {
    // Given a real started run whose pid.start companion file is removed like a pre-upgrade directory
    const root = makeRoot('dsh-ssh-legacy-')
    const bin = makeNoSetsidBin(root)
    const stateDir = join(root, 'state')
    const script = installRunner(stateDir)
    const env = { ...process.env, PATH: bin, TASK_BOARD_SSH_STATE: stateDir }
    prepareRun(stateDir, 'run-legacy', `printf 'legacy-up\\n'\nnode -e ${shellQuote('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)')}\n`, root)

    // When pid.start is deleted and status then cancel run
    const started = parseLauncherStatus(runVerb(script, env, ['start', 'run-legacy']).stdout)
    activeRuns.push({ script, env, runId: 'run-legacy' })
    const wrapperPid = started.pid as number
    trackedPids.push(wrapperPid)
    rmSync(join(runDirectory(stateDir, 'run-legacy'), 'pid.start'))
    const status = parseLauncherStatus(runVerb(script, env, ['status', 'run-legacy']).stdout)
    const cancelled = parseLauncherStatus(runVerb(script, env, ['cancel', 'run-legacy']).stdout)

    // Then status still sees the live pid and cancel still terminates the legacy run
    expect(started.state).toBe('running')
    expect(status).toEqual({ state: 'running', pid: wrapperPid, bytes: 10 })
    expect(cancelled).toEqual({ state: 'cancelled', pid: wrapperPid })
    expect(waitSync(() => !isAlive(wrapperPid))).toBe(true)
  })

  it('operator starting twice without setsid stays idempotent and tail status exit and cancel agree', () => {
    // Given a long-lived run and a short failing run under a PATH without setsid
    const root = makeRoot('dsh-ssh-flow-')
    const bin = makeNoSetsidBin(root)
    const stateDir = join(root, 'state')
    const script = installRunner(stateDir)
    const env = { ...process.env, PATH: bin, TASK_BOARD_SSH_STATE: stateDir }
    const hold = `node -e ${shellQuote('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)')}\n`
    prepareRun(stateDir, 'run-live-c', "printf 'alpha\\nbeta\\n'\n" + hold, root)
    const shortDir = prepareRun(stateDir, 'run-short-c', "printf 'short-done\\n'\nexit 7\n", root)

    // When start runs twice on the live run and the short run finishes and is queried
    const first = parseLauncherStatus(runVerb(script, env, ['start', 'run-live-c']).stdout)
    activeRuns.push({ script, env, runId: 'run-live-c' })
    const second = parseLauncherStatus(runVerb(script, env, ['start', 'run-live-c']).stdout)
    const wrapperPid = first.pid as number
    trackedPids.push(wrapperPid)
    runVerb(script, env, ['start', 'run-short-c'])
    const shortDone = waitSync(() => existsSync(join(shortDir, 'exit')))
    const shortStatus = parseLauncherStatus(runVerb(script, env, ['status', 'run-short-c']).stdout)
    const shortStartAgain = parseLauncherStatus(runVerb(script, env, ['start', 'run-short-c']).stdout)

    // Then both starts share one pid, tail offsets are exact, and exit/status/tail stay readable
    expect(first.state).toBe('running')
    expect(first.started).toBe(true)
    expect(second).toEqual({ state: 'running', pid: wrapperPid, bytes: second.bytes, started: false })
    expect(waitSync(() => tailText(script, env, 'run-live-c', 0) === 'alpha\nbeta\n')).toBe(true)
    expect(tailText(script, env, 'run-live-c', 6)).toBe('beta\n')
    expect(runVerb(script, env, ['tail', 'run-live-c', '0', '5']).stdout).toBe('alpha')
    expect(readFileSync(join(runDirectory(stateDir, 'run-live-c'), 'pid.start'), 'utf8').trim()).toBe(procStartTime(wrapperPid))
    expect(shortDone).toBe(true)
    expect(readFileSync(join(shortDir, 'exit'), 'utf8')).toBe('7\n')
    expect(shortStatus).toEqual({ state: 'exited', exitCode: 7, bytes: 11 })
    expect(shortStartAgain).toEqual({ state: 'exited', exitCode: 7, bytes: 11 })
    expect(tailText(script, env, 'run-short-c', 0)).toBe('short-done\n')

    const cancelled = parseLauncherStatus(runVerb(script, env, ['cancel', 'run-live-c']).stdout)
    expect(cancelled).toEqual({ state: 'cancelled', pid: wrapperPid })
    expect(waitSync(() => !isAlive(wrapperPid))).toBe(true)
    expect(parseLauncherStatus(runVerb(script, env, ['status', 'run-live-c']).stdout).state).toBe('cancelled')
  })
})

function referenceBound(text: string, max: number): string {
  return Array.from(text).slice(0, max).join('')
}

const TEXT_POINTS = [
  0x20, 0x41, 0x7a, 0x0a, 0x00a2, 0x2500, 0x4e2d, 0x6587, 0x0301, 0x0300,
  0x200d, 0xfe0f, 0x1f600, 0x1f680, 0x1d400, 0x10ffff, 0xd800, 0xdbff, 0xdc00, 0xdfff,
]

function unicodeSample(rng: Prng): string {
  const len = rng.int(0, 170)
  let out = ''
  for (let i = 0; i < len; i += 1) out += String.fromCodePoint(rng.pick(TEXT_POINTS))
  return out
}

function randomMax(rng: Prng): number {
  if (rng.bool(0.4)) {
    return rng.pick([0, 1, -1, -2, 2, 0.5, -0.5, 1.5, -1.5, Number.NaN, Infinity, -Infinity, 64, 128, 512])
  }
  const base = rng.int(-40, 600)
  return rng.bool(0.35) ? base + rng.pick([0.25, 0.75, -0.25, -0.75]) : base
}

describe('ledger boundText code point equivalence', () => {
  it('operator bounding text with arbitrary max values matches Array.from slice semantics byte for byte', () => {
    // Given the shipped boundText body and arbitrary Unicode strings plus positive negative and non-integer maxima
    const ledgerSource = readFileSync(new URL('../src/core/ledger.ts', import.meta.url), 'utf8')
    const match = /function boundText\(text: string, max: number\): string \{\n([\s\S]*?)\n\}/.exec(ledgerSource)
    expect(typeof match?.[1]).toBe('string')
    const bound = new Function('text', 'max', match?.[1] ?? '') as (text: string, max: number) => string

    // When each pair is bounded and compared with an independent Array.from slice reference
    const report = forAll(
      { generate: (rng: Prng) => ({ text: unicodeSample(rng), max: randomMax(rng) }) },
      ({ text, max }) => {
        // Then the bounded result is strictly equal to slicing code points by max
        expect(bound(text, max)).toBe(referenceBound(text, max))
        return undefined
      },
      { seed: 0x4b1d77, runs: 400 },
    )

    expect(report.passed).toBe(400)
    expect(bound('\u{1f600}a', 1)).toBe('\u{1f600}')
    expect(bound('abc', 0)).toBe('')
    expect(bound('', -3)).toBe('')
  })

  it('operator trimming ledger payloads cuts bounded fields at exact code point budgets', () => {
    // Given random Unicode records carrying surrogate pairs CJK combining marks and lone surrogates
    const optionalBound = (text: string | undefined, max: number): string | undefined => {
      if (text === undefined || text.length === 0) return undefined
      return referenceBound(text, max)
    }

    // When trimSshLedgerPayload bounds each field under its configured character budget
    const report = forAll(
      { generate: (rng: Prng) => unicodeSample(rng) },
      (text) => {
        const record = {
          runId: text,
          phase: 'succeeded' as const,
          startedAt: 1,
          summary: text,
          branch: text,
          sessionId: text,
          executionId: text,
          errorCode: text,
        }
        const payload: SshLedgerPayload = { version: SSH_LEDGER_VERSION, updatedAt: 1, history: [record] }
        // Then every bounded field equals an independent code point slice of the original text
        const trimmed = trimSshLedgerPayload(payload, { maxBytes: SSH_LEDGER_LIMIT_BYTES, maxHistory: 1 })
        expect(trimmed.history).toHaveLength(1)
        const entry = trimmed.history[0]
        expect(entry?.runId).toBe(referenceBound(text, 128))
        expect(entry?.executionId).toBe(referenceBound(text, 128))
        expect(entry?.errorCode).toBe(referenceBound(text, 64))
        expect(entry?.summary).toBe(optionalBound(text, 512))
        expect(entry?.branch).toBe(optionalBound(text, 200))
        expect(entry?.sessionId).toBe(optionalBound(text, 200))
        return undefined
      },
      { seed: 0x4b1d78, runs: 400 },
    )

    // Then all 400 generated ledger payloads satisfy every field budget invariant
    expect(report.passed).toBe(400)
  })
})