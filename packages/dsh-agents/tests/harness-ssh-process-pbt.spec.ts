import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng } from '../../../shared/testing/pbt.ts'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import { SshHarnessRunner, type HarnessSshFace } from '../src/host/harness-ssh.ts'
import { fakeProfile, makeFakeSshFace } from './harness-helpers.ts'

const BLOCK_SCRIPT = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'
const VICTIM_SCRIPT = 'process.stdout.write("ready\\n"); process.stdin.resume()'
const LOST_ERROR = 'the remote harness process disappeared without an exit record'
const ABORTED_OUTCOME = { ok: false, aborted: true, text: '', error: 'the harness run was cancelled' }

const roots: string[] = []
const spawned: ChildProcess[] = []
const runnerPids: number[] = []

function isGone(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (isGone(child)) {
      resolve()
      return
    }
    child.once('exit', () => { resolve() })
    try { child.kill('SIGKILL') } catch { resolve() }
  })
}

afterEach(async () => {
  for (const pid of runnerPids.splice(0)) killOwnGroup(pid)
  await Promise.all(spawned.splice(0).map(child => stopChild(child)))
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function spawnVictim(detached = false): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', VICTIM_SCRIPT], {
      stdio: ['pipe', 'pipe', 'ignore'],
      detached,
    })
    spawned.push(child)
    let out = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
      if (out.includes('ready')) resolve(child)
    })
    child.once('error', reject)
    child.once('exit', () => { if (!out.includes('ready')) reject(new Error('victim exited before ready')) })
  })
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readStartId(pid: number): string {
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync('/proc/' + String(pid) + '/stat', 'utf8')
      const rest = raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/)
      return rest[19] ?? ''
    } catch {
      // Fall through to ps when /proc entry is already gone.
    }
  }
  return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 10_000,
  }).replace(/\n+$/, '')
}

function readPgid(pid: number): string {
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync('/proc/' + String(pid) + '/stat', 'utf8')
      const rest = raw.slice(raw.lastIndexOf(')') + 1).trim().split(/\s+/)
      return rest[2] ?? ''
    } catch {
      return ''
    }
  }
  return execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 }).trim()
}

function makeAdapter(argv: string[], transform?: (stdout: string, stderr: string, exitCode: number | null) => { ok: boolean; text: string }): HarnessAdapter {
  return {
    id: 'fake-ssh-process',
    label: 'Fake SSH Process',
    description: 'process identity test adapter',
    defaultCommand: argv[0] ?? process.execPath,
    invocation: () => ({ argv }),
    interpret: ({ stdout, stderr, exitCode }) => transform !== undefined
      ? transform(stdout, stderr, exitCode)
      : { ok: exitCode === 0, text: stdout.trim() },
  }
}

function hangingAdapter(): HarnessAdapter {
  return makeAdapter([process.execPath, '-e', BLOCK_SCRIPT])
}

function sshProfileFor(overrides: Record<string, unknown> = {}) {
  return fakeProfile({ transport: 'ssh', sshHost: 'dev', ...overrides })
}

function killOwnGroup(pid: number): void {
  if (process.platform === 'win32') return
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  if (readPgid(pid) === String(pid)) {
    try { process.kill(-pid, 'SIGKILL') } catch { /* Already gone. */ }
  }
  try { process.kill(pid, 'SIGKILL') } catch { /* Already gone. */ }
}

interface TrackedFace {
  face: HarnessSshFace
  commands: string[]
  uploads: string[]
  cleanups: Array<Promise<unknown>>
  runDir: () => string
  precheckCommand: () => string
}

function trackFace(home: string): TrackedFace {
  const calls: string[] = []
  const commands: string[] = []
  const uploads: string[] = []
  const cleanups: Array<Promise<unknown>> = []
  const base = makeFakeSshFace({ home, hosts: ['dev'], calls })
  const face: HarnessSshFace = {
    ...base,
    exec: (alias, command, options) => {
      commands.push(command)
      const pending = base.exec(alias, command, options).then((result) => {
        if (command.includes('cat pid')) {
          const pid = Number(result.stdout.trim().split(/\r?\n/).pop()?.trim())
          if (Number.isSafeInteger(pid) && pid > 1) runnerPids.push(pid)
        }
        return result
      })
      if (command.startsWith('rm -rf ')) cleanups.push(pending)
      return pending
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
  return {
    face,
    commands,
    uploads,
    cleanups,
    runDir,
    precheckCommand: () => commands.slice().reverse().find(command => command.includes('p_pgid()')) ?? '',
  }
}

async function startHanging(tracked: TrackedFace) {
  const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs: 20 })
  return await runner.start(sshProfileFor(), hangingAdapter(), { prompt: 'x', cwd: '/' })
}

// Real runner whose launch-time pid is reported as targetPid, simulating OS PID reuse on that exact PID.
async function startWithReportedPid(
  tracked: TrackedFace,
  targetPid: number,
  sidecarValue: string,
  profileOverrides: Record<string, unknown> = {},
  pollIntervalMs = 20,
) {
  const baseExec = tracked.face.exec
  tracked.face.exec = async (alias, command, options) => {
    if (!command.includes('cat pid')) return await baseExec(alias, command, options)
    const real = await baseExec(alias, command, options)
    const runDir = tracked.runDir()
    const realPid = Number(real.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '0')
    killOwnGroup(realPid)
    writeFileSync(join(runDir, 'pid'), String(targetPid) + '\n', 'utf8')
    writeFileSync(join(runDir, 'pid.start'), sidecarValue, 'utf8')
    return { ...real, stdout: String(targetPid) + '\n' }
  }
  const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs })
  return await runner.start(sshProfileFor(profileOverrides), hangingAdapter(), { prompt: 'x', cwd: '/' })
}

async function captureRunnerCommands(home: string, targetPid: number): Promise<{ statusCommand: string; precheckCommand: string; runDir: string }> {
  const tracked = trackFace(home)
  let resolveStatus!: (command: string) => void
  const statusSeen = new Promise<string>((resolve) => { resolveStatus = resolve })
  const baseExec = tracked.face.exec
  let notified = false
  tracked.face.exec = async (alias, command, options) => {
    if (!notified && command.includes('state=')) {
      notified = true
      resolveStatus(command)
    }
    return await baseExec(alias, command, options)
  }
  const handle = await startWithReportedPid(tracked, targetPid, 'capture-mismatch-sidecar')
  const statusCommand = await statusSeen
  const cancelDone = handle.cancel()
  await handle.result
  await cancelDone
  await Promise.all(tracked.cleanups)
  const precheckCommand = tracked.precheckCommand()
  mkdirSync(tracked.runDir(), { recursive: true, mode: 0o700 })
  const freshDir = tracked.runDir()
  return { statusCommand, precheckCommand, runDir: freshDir }
}

describe('ssh harness process identity hardening', () => {
  it.runIf(process.platform !== 'win32')('operator completing a short ssh command over real sh gets exact exit code and output and writes a matching sidecar', async () => {
    // Given a temp HOME fake ssh face and a short node command printing a JSON result
    const home = join(tempDir('dsh-agents-pid-e2e-'), 'home')
    mkdirSync(home, { recursive: true })
    const script = 'console.log(JSON.stringify({ok:true,text:"short-ok"}))'
    const seen: Array<{ stdout: string; stderr: string; exitCode: number | null }> = []
    const adapter = makeAdapter([process.execPath, '-e', script], (stdout, stderr, exitCode) => {
      seen.push({ stdout, stderr, exitCode })
      const parsed = JSON.parse(stdout.trim()) as { ok: boolean; text: string }
      return { ok: parsed.ok && exitCode === 0, text: parsed.text }
    })
    const tracked = trackFace(home)
    const runner = new SshHarnessRunner({ ssh: () => tracked.face, pollIntervalMs: 5 })

    // When the short run completes and a separate hanging run writes its sidecar
    const shortHandle = await runner.start(sshProfileFor(), adapter, { prompt: 'hi', cwd: '/' })
    const shortOutcome = await shortHandle.result
    await Promise.all(tracked.cleanups)
    const live = await startHanging(tracked)
    const liveDir = tracked.runDir()
    const pidRaw = readFileSync(join(liveDir, 'pid'), 'utf8')
    const startPath = join(liveDir, 'pid.start')
    const startRaw = readFileSync(startPath, 'utf8')
    const livePid = Number(pidRaw.trim())
    const expectedStart = readStartId(livePid)
    const startMode = statSync(startPath).mode & 0o777
    await live.cancel()
    await live.result
    await Promise.all(tracked.cleanups)

    // Then short output and exitCode reach interpret verbatim and pid.start matches /proc starttime with mode 0600
    expect(shortOutcome).toEqual({ ok: true, text: 'short-ok' })
    expect(seen).toEqual([{ stdout: '{"ok":true,"text":"short-ok"}\n', stderr: '', exitCode: 0 }])
    expect(pidRaw).toMatch(/^\d+\n$/)
    expect(livePid).toBeGreaterThan(0)
    expect(startRaw).toBe(expectedStart + '\n')
    expect(startMode).toBe(0o600)
    expect(existsSync(liveDir)).toBe(false)
  }, 20_000)

  it.runIf(process.platform !== 'win32')('operator observing a reused pid with mismatched sidecar reports lost instead of running and leaves the victim alive', async () => {
    // Given a live unrelated victim whose start identifier differs from the recorded pid.start value
    const victim = await spawnVictim()
    const victimPid = victim.pid ?? 0
    let victimExited = false
    victim.once('exit', () => { victimExited = true })
    const wrongStart = String(Number(readStartId(victimPid)) + 7)
    const home = join(tempDir('dsh-agents-pid-lost-'), 'home')
    mkdirSync(home, { recursive: true })
    const tracked = trackFace(home)

    // When status polls a live reused pid with a mismatched sidecar and the run settles
    const handle = await startWithReportedPid(tracked, victimPid, wrongStart, { timeoutMs: 10_000 }, 15)
    const outcome = await handle.result
    await Promise.all(tracked.cleanups)
    const statusCommand = tracked.commands.find(command => command.includes('state=')) ?? ''
    const directStatus = await tracked.face.exec('dev', statusCommand, { timeoutMs: 5_000 })

    // Then status answers state=lost, handle.result settles with the lost error, and victim is untouched
    expect(statusCommand.length).toBeGreaterThan(0)
    expect(directStatus.stdout).toBe('state=lost\n')
    expect(directStatus.exitCode).toBe(0)
    expect(outcome).toEqual({ ok: false, text: '', error: LOST_ERROR })
    expect(isAlive(victimPid)).toBe(true)
    expect(victimExited).toBe(false)
    expect(victim.signalCode).toBeNull()
    expect(tracked.commands.filter(command => command.startsWith('kill -'))).toEqual([])
  }, 20_000)

  it.runIf(process.platform !== 'win32')('operator cancelling or timing out a run whose pid was reused skips signals to the unrelated victim', async () => {
    // Given one long-lived unrelated victim and runs naming it with a bogus sidecar start value
    const victim = await spawnVictim()
    const victimPid = victim.pid ?? 0
    let victimExited = false
    victim.once('exit', () => { victimExited = true })
    const home = join(tempDir('dsh-agents-pid-skip-'), 'home')
    mkdirSync(home, { recursive: true })
    const outcomes: unknown[] = []

    // When cancel and timeout both run remote TERM against the reused pid
    for (const mode of ['cancel', 'timeout'] as const) {
      const tracked = trackFace(home)
      let notifyKill!: () => void
      const killAttempted = new Promise<void>((resolve) => { notifyKill = resolve })
      const innerExec = tracked.face.exec
      tracked.face.exec = async (alias, command, options) => {
        const result = await innerExec(alias, command, options)
        if (command.includes('p_pgid()')) notifyKill()
        return result
      }
      const timeoutMs = mode === 'timeout' ? 40 : 10_000
      const handle = await startWithReportedPid(tracked, victimPid, 'bogus-start-for-reused-pid', { timeoutMs }, 200)
      if (mode === 'cancel') {
        await handle.cancel()
      } else {
        await killAttempted
        writeFileSync(join(tracked.runDir(), 'exit'), '143\n', 'utf8')
      }
      outcomes.push(await handle.result)
      await Promise.all(tracked.cleanups)
      expect(tracked.commands.filter(c => c.startsWith('kill -') && c.includes(String(victimPid)))).toEqual([])
      expect(isAlive(victimPid)).toBe(true)
      expect(victimExited).toBe(false)
    }

    // Then cancel aborts, timeout reports its duration, and process.kill(pid, 0) confirms victim survived both
    expect(outcomes).toEqual([
      ABORTED_OUTCOME,
      { ok: false, text: '', error: 'the harness run timed out after 40 ms' },
    ])
    expect(isAlive(victimPid)).toBe(true)
    expect(victimExited).toBe(false)
    expect(victim.exitCode).toBeNull()
  }, 25000)

  it.runIf(process.platform !== 'win32')('operator cancelling when pid.start matches the current process start kills the matching target in pid or group mode', async () => {
    // Given one non-leader victim and one detached group-leader victim paired with their true start identifiers
    const plainVictim = await spawnVictim(false)
    const groupVictim = await spawnVictim(true)
    const plainPid = plainVictim.pid ?? 0
    const groupPid = groupVictim.pid ?? 0
    expect(readPgid(plainPid)).not.toBe(String(plainPid))
    expect(readPgid(groupPid)).toBe(String(groupPid))
    const plainExit = new Promise<string | null>((resolve) => { plainVictim.once('exit', (_code, signal) => { resolve(signal) }) })
    const groupExit = new Promise<string | null>((resolve) => { groupVictim.once('exit', (_code, signal) => { resolve(signal) }) })
    const home = join(tempDir('dsh-agents-pid-match-'), 'home')
    mkdirSync(home, { recursive: true })

    // When pid and pid.start hold the live victim start identity and cancel runs
    const outcomes: unknown[] = []
    const commandLogs: string[][] = []
    const signals: Array<string | null> = []
    for (const [victimPid, exitSignal] of [[plainPid, plainExit], [groupPid, groupExit]] as const) {
      const tracked = trackFace(home)
      const handle = await startWithReportedPid(tracked, victimPid, readStartId(victimPid) + '\n')
      await handle.cancel()
      outcomes.push(await handle.result)
      await Promise.all(tracked.cleanups)
      commandLogs.push(tracked.commands)
      signals.push(await exitSignal)
    }

    // Then both victims die from SIGTERM, the non-leader gets only PID signals, and the leader group gets -PGID
    expect(outcomes).toEqual([ABORTED_OUTCOME, ABORTED_OUTCOME])
    expect(signals).toEqual(['SIGTERM', 'SIGTERM'])
    expect(commandLogs[0]).toContain('kill -TERM ' + String(plainPid) + ' 2>/dev/null || true')
    expect(commandLogs[0]!.some(command => command.startsWith('kill -TERM -' + String(plainPid) + ' '))).toBe(false)
    expect(commandLogs[1]).toContain('kill -TERM -' + String(groupPid) + ' 2>/dev/null || kill -TERM ' + String(groupPid) + ' 2>/dev/null || true')
  }, 20_000)

  it.runIf(process.platform !== 'win32')('operator querying a legacy pid file without sidecar or with an exit file keeps the original status rules', async () => {
    // Given captured status and pre-check commands on a run directory plus a live non-leader victim
    const home = join(tempDir('dsh-agents-pid-legacy-'), 'home')
    mkdirSync(home, { recursive: true })
    const victim = await spawnVictim(false)
    const victimPid = victim.pid ?? 0
    const { statusCommand, precheckCommand, runDir } = await captureRunnerCommands(home, victimPid)
    const execFace = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })

    // When pid names a live victim without pid.start and then an exit file appears with mismatched sidecar
    writeFileSync(join(runDir, 'pid'), String(victimPid) + '\n', 'utf8')
    const legacyStatus = await execFace.exec('dev', statusCommand)
    const legacyPrecheck = await execFace.exec('dev', precheckCommand)
    writeFileSync(join(runDir, 'pid.start'), 'not-the-victim-start', 'utf8')
    writeFileSync(join(runDir, 'exit'), '7\n', 'utf8')
    const exitStatus = await execFace.exec('dev', statusCommand)
    const exitPrecheck = await execFace.exec('dev', precheckCommand)

    // Then missing sidecar falls back to kill -0 running and pid-only signal, while exit file wins over sidecar
    expect(legacyStatus.stdout).toBe('state=running\n')
    expect(legacyPrecheck.stdout).toBe('pid\n')
    expect(exitStatus.stdout).toBe('state=exited\n7\n')
    expect(exitPrecheck.stdout).toBe('skip\n')
    expect(isAlive(victimPid)).toBe(true)
  }, 20_000)

  it.runIf(process.platform !== 'win32')('operator comparing 30 seeded sidecar values against real sh status and kill pre-checks matches exact start equality', async () => {
    // Given a live victim, its exact start identifier, and 30 sidecar values spanning matches, offsets, empty and garbage
    const home = join(tempDir('dsh-agents-pid-pbt-'), 'home')
    mkdirSync(home, { recursive: true })
    const victim = await spawnVictim(false)
    const victimPid = victim.pid ?? 0
    const { statusCommand, precheckCommand, runDir } = await captureRunnerCommands(home, victimPid)
    const execFace = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
    expect(readPgid(victimPid)).not.toBe(String(victimPid))
    const realStart = readStartId(victimPid)
    const selfStartRaw = readStartId(process.pid)
    const otherStart = selfStartRaw === realStart ? String(Number(selfStartRaw) + 1) : selfStartRaw
    const rng = createPrng(0x51a7c0de)
    const makers: Array<() => string> = [
      () => realStart,
      () => String(Number(realStart) + rng.int(1, 99991)),
      () => '',
      () => ' \t ',
      () => ' ' + realStart + ' ',
      () => otherStart,
      () => rng.pick(['abc', '0', '-1', '+0', 'NaN', '12abc', '0x10', realStart + 'a']),
      () => rng.pick(['; echo state=running', realStart + '$(id)', realStart + '`id`', '*', '[0-9]*']),
      () => rng.pick([realStart + '\n' + realStart, '\n' + realStart, realStart + '\nextra']),
      () => realStart + rng.pick(['0', '00', '9'.repeat(4096)]),
      () => rng.bool() ? 'x'.repeat(65536) : realStart + ' '.repeat(64),
      () => realStart,
    ]
    const values = Array.from({ length: 30 }, (_unused, index) => makers[index % makers.length]!())
    const mismatches: string[] = []

    // When every value runs through real status and kill pre-check commands under /bin/sh
    for (const value of values) {
      const referenceMatch = value !== '' && value === realStart
      writeFileSync(join(runDir, 'pid'), String(victimPid) + '\n', 'utf8')
      writeFileSync(join(runDir, 'pid.start'), value, 'utf8')
      const statusRes = await execFace.exec('dev', statusCommand, { timeoutMs: 10_000 })
      const killRes = await execFace.exec('dev', precheckCommand, { timeoutMs: 10_000 })
      if (statusRes.exitCode !== 0 || statusRes.stdout !== (referenceMatch ? 'state=running\n' : 'state=lost\n')
        || killRes.exitCode !== 0 || killRes.stdout !== (referenceMatch ? 'pid\n' : 'skip\n')) {
        mismatches.push(JSON.stringify(value.slice(0, 80)))
      }
    }

    const deadPid = deadPidCandidate()
    const deadCaptured = await captureRunnerCommands(home, deadPid)
    writeFileSync(join(deadCaptured.runDir, 'pid'), String(deadPid) + '\n', 'utf8')
    writeFileSync(join(deadCaptured.runDir, 'pid.start'), realStart, 'utf8')
    const deadStatus = await execFace.exec('dev', deadCaptured.statusCommand, { timeoutMs: 10_000 })
    const deadKill = await execFace.exec('dev', deadCaptured.precheckCommand, { timeoutMs: 10_000 })

    // Then all 30 verdicts equal the exact start-match reference and garbage never signals or throws
    expect(values.filter(value => value === realStart && value !== '')).toHaveLength(5)
    expect(mismatches).toEqual([])
    expect(isAlive(victimPid)).toBe(true)
    expect(deadStatus.stdout).toBe('state=lost\n')
    expect(deadKill.stdout).toBe('skip\n')
  }, 30_000)
})

function deadPidCandidate(): number {
  if (process.platform === 'linux') {
    const max = Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8').trim())
    if (Number.isSafeInteger(max) && max > 2) return max
  }
  return 99999
}
