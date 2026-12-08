/**
 * Real child processes and a throwaway DSH home pin crash recovery without
 * mocking child_process or touching the installed host state.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  clearTunnelChildRecord,
  createTunnelChildGuard,
  parseProcCommandLine,
  processAlive,
  processCommandLine,
  reapRecordedTunnelChild,
  readTunnelChildRecord,
  recordTunnelChild,
  tunnelChildRecordFile,
  type TunnelChildRecord,
} from '../src/host/tunnel-orphan.ts'
import { TunnelManager, type TunnelHandle } from '../src/host/tunnel.ts'

const ABSENT_PID = 9_999_999

/**
 * Windows cannot inspect another pid's command line, so reap assertions skip;
 * its documented fail-safe settles every record as stale.
 */
const canReadCommandLines = process.platform !== 'win32'

let home = ''
const spawned: ChildProcess[] = []

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-tunnel-orphan-'))
  process.env.DSH_HOME = home
})

afterAll(() => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  delete process.env.DSH_HOME
  rmSync(home, { recursive: true, force: true })
})

const READY = 'process.stdout.write("ready\\n"); process.stdin.resume()'

const STUBBORN = 'process.on("SIGTERM", () => {}); ' + READY

/**
 * The marker makes a recorded command line unique, and stdin keeps the child
 * alive without a timer.
 */
function spawnProbe(marker: string, script: string = READY): ChildProcess {
  const child = spawn(process.execPath, ['-e', script, '--', marker], { stdio: ['pipe', 'pipe', 'ignore'] })
  spawned.push(child)
  return child
}

/**
 * Wait for readiness so signals cannot race the child's handler installation.
 */
async function spawnChild(marker: string, script: string = READY): Promise<ChildProcess> {
  const child = spawnProbe(marker, script)
  const stdout = child.stdout
  if (stdout === null) throw new Error('the probe child did not get a stdout pipe')
  await once(stdout, 'data')
  return child
}

async function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await once(child, 'exit')
}

function recordOf(child: ChildProcess, ownerPid = ABSENT_PID): TunnelChildRecord {
  return {
    pid: child.pid ?? 0,
    command: child.spawnargs.join(' '),
    ownerPid,
    recordedAt: new Date().toISOString(),
  }
}

function recordFile(): string {
  return tunnelChildRecordFile(home)
}

const idleTimer = {
  setTimeout: (): number => 1,
  clearTimeout: (): void => {},
}

class ChildHandle extends EventEmitter implements TunnelHandle {
  constructor(readonly process: ChildProcess) {
    super()
  }

  stop = (): boolean => {
    this.process.kill('SIGTERM')
    return true
  }
}

class ProcesslessHandle extends EventEmitter implements TunnelHandle {
  stop(): boolean {
    return true
  }
}

function makeManager(graceMs = 50): { manager: TunnelManager; children: ChildProcess[] } {
  const children: ChildProcess[] = []
  const manager = new TunnelManager({
    factory: () => {
      const child = spawnProbe('dsh-tunnel-fresh-probe')
      children.push(child)
      return new ChildHandle(child)
    },
    ensureBinary: async () => {},
    orphan: createTunnelChildGuard({ graceMs }),
    timer: idleTimer,
    urlTimeoutMs: 30_000,
    healthCheckIntervalMs: 0,
  })
  return { manager, children }
}

describe('leftover tunnel child recovery', () => {
  it.skipIf(!canReadCommandLines)('operator gets the leftover child of a crashed host reaped on the next start', async () => {
    const orphan = await spawnChild('dsh-tunnel-orphan-crash-probe')
    const file = recordFile()
    recordTunnelChild(file, recordOf(orphan))
    expect(processAlive(orphan.pid ?? 0)).toBe(true)
    const { manager, children } = makeManager()
    const orphanGone = exited(orphan)
    manager.start('http://127.0.0.1:19387')
    await orphanGone
    expect(orphan.signalCode).toBe('SIGTERM')
    await vi.waitFor(() => { expect(children).toHaveLength(1) })
    await vi.waitFor(() => { expect(readTunnelChildRecord(file)?.pid).toBe(children[0].pid) })
    const freshGone = exited(children[0])
    manager.stop()
    await freshGone
    expect(existsSync(file)).toBe(false)
  })

  it('operator gets no signal when the recorded pid is already gone', async () => {
    // Given a record whose pid is not in the process table any more.
    const file = recordFile()
    recordTunnelChild(file, {
      pid: ABSENT_PID,
      command: 'node -e process.stdin.resume() -- dsh-tunnel-orphan-gone-probe',
      ownerPid: ABSENT_PID,
      recordedAt: new Date().toISOString(),
    })
    const signals: Array<[number, NodeJS.Signals]> = []
    // When the next start reaps the record,
    const verdict = await reapRecordedTunnelChild(file, {
      signal: (pid, signal) => { signals.push([pid, signal]) },
    })
    // Then no pid was signalled and only the record was dropped.
    expect(verdict).toBe('stale')
    expect(signals).toEqual([])
    expect(existsSync(file)).toBe(false)
  })

  it.skipIf(!canReadCommandLines)('operator keeps a live child whose command line no longer matches the record', async () => {
    const child = await spawnChild('dsh-tunnel-orphan-mismatch-probe')
    const recorded = recordOf(child)
    const file = recordFile()
    recordTunnelChild(file, { ...recorded, command: `${recorded.command} --tampered` })
    expect(await processCommandLine(child.pid ?? 0)).toBe(recorded.command)
    const signals: number[] = []
    const verdict = await reapRecordedTunnelChild(file, {
      signal: (pid) => { signals.push(pid) },
    })
    expect(verdict).toBe('stale')
    expect(signals).toEqual([])
    expect(processAlive(child.pid ?? 0)).toBe(true)
    expect(existsSync(file)).toBe(false)
    child.kill('SIGKILL')
    await exited(child)
  })

  it.skipIf(!canReadCommandLines)('operator keeps the child a live sibling host owns and its record', async () => {
    const child = await spawnChild('dsh-tunnel-orphan-sibling-probe')
    const file = recordFile()
    recordTunnelChild(file, recordOf(child, process.pid))
    const signals: number[] = []
    const verdict = await reapRecordedTunnelChild(file, {
      signal: (pid) => { signals.push(pid) },
    })
    expect(verdict).toBe('owned')
    expect(signals).toEqual([])
    expect(processAlive(child.pid ?? 0)).toBe(true)
    expect(readTunnelChildRecord(file)?.pid).toBe(child.pid)
    clearTunnelChildRecord(file)
    child.kill('SIGKILL')
    await exited(child)
  })

  it('operator gets the same command line from the Linux proc file as from ps', () => {
    // Given one argv as the kernel stores it (NUL separated, trailing NUL),
    // when it is read, then it joins into the line ps prints and a recorded
    // when it is read, then it joins into the line ps prints and a recorded
    expect(parseProcCommandLine('cloudflared\0tunnel\0--url\0http://127.0.0.1:19387\0--no-autoupdate\0'))
      .toBe('cloudflared tunnel --url http://127.0.0.1:19387 --no-autoupdate')
    expect(parseProcCommandLine('')).toBeUndefined()
  })

  it.skipIf(!canReadCommandLines)('operator gets a child that ignores SIGTERM killed after the bounded wait', async () => {
    const stubborn = await spawnChild('dsh-tunnel-orphan-stubborn-probe', STUBBORN)
    const file = recordFile()
    recordTunnelChild(file, recordOf(stubborn))
    const verdict = await reapRecordedTunnelChild(file, { graceMs: 150 })
    await exited(stubborn)
    expect(verdict).toBe('reaped')
    expect(stubborn.signalCode).toBe('SIGKILL')
    expect(existsSync(file)).toBe(false)
  })
})

describe('tunnel child record ownership', () => {
  it.skipIf(!canReadCommandLines)('operator keeps another host record when the handle exposes no process to record', async () => {
    const sibling = await spawnChild('dsh-tunnel-orphan-processless-probe')
    const file = recordFile()
    recordTunnelChild(file, recordOf(sibling, process.pid))
    let spawned = 0
    const manager = new TunnelManager({
      factory: () => {
        spawned += 1
        return new ProcesslessHandle()
      },
      ensureBinary: async () => {},
      orphan: createTunnelChildGuard({ graceMs: 50 }),
      timer: idleTimer,
      urlTimeoutMs: 30_000,
      healthCheckIntervalMs: 0,
    })
    manager.start('http://127.0.0.1:19387')
    await vi.waitFor(() => { expect(spawned).toBe(1) })
    manager.dispose()
    expect(processAlive(sibling.pid ?? 0)).toBe(true)
    expect(readTunnelChildRecord(file)?.pid).toBe(sibling.pid)
    clearTunnelChildRecord(file)
    sibling.kill('SIGKILL')
    await exited(sibling)
  })
})

describe('tunnel child record on the ordinary stop path', () => {
  it('operator leaves no residue when the tunnel is disposed: the child dies and the record is gone', async () => {
    // Given a running manager whose spawned child is recorded for recovery.
    const { manager, children } = makeManager()
    const file = recordFile()
    manager.start('http://127.0.0.1:19387')
    await vi.waitFor(() => { expect(children).toHaveLength(1) })
    await vi.waitFor(() => { expect(readTunnelChildRecord(file)?.pid).toBe(children[0].pid) })
    // When the host disposes the tunnel through the ordinary path,
    const gone = exited(children[0])
    manager.dispose()
    await gone
    // Then the child is stopped and nothing is left for a later start to reap.
    expect(children[0].signalCode).toBe('SIGTERM')
    expect(existsSync(file)).toBe(false)
    expect(manager.info.phase).toBe('stopped')
  })
})
