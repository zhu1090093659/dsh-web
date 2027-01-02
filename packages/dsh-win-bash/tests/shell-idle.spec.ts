import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { ShellRegistry, ShellUnavailableError } from '../src/shell.ts'

const RUNTIME = { bash: 'C:/payload/bash.exe', bin: 'C:/payload/usr/bin' }
const BUDGET = { stdoutBytes: 4096, stderrBytes: 4096, timeoutMs: 30_000 }

interface FakeProcess {
  readonly writes: string[]
  readonly pending: string[]
  terminated: boolean
  respond(script: string): void
}

function fakeSubprocess() {
  const processes: FakeProcess[] = []
  const jobs: { assigned: number[], closed: boolean }[] = []
  const createJob = () => {
    const record = { assigned: [] as number[], closed: false }
    jobs.push(record)
    return {
      assign(pid: number): void { record.assigned.push(pid) },
      close(): void { record.closed = true },
    }
  }
  let holdCommands = false
  let failNextHandshake = false
  const runtime = {
    spawn(_spec: SubprocessSpawnSpec): SubprocessHandle {
      let stdout = ''
      let settle: (outcome: SubprocessOutcome) => void = () => undefined
      const done = new Promise<SubprocessOutcome>((resolve) => { settle = resolve })
      const record: FakeProcess = {
        writes: [],
        pending: [],
        terminated: false,
        respond(script: string): void {
          const begin = /__DSH_WIN_BASH_[A-Za-z0-9]+__BEGIN/.exec(script)?.[0]
          const end = /__DSH_WIN_BASH_[A-Za-z0-9]+__END/.exec(script)?.[0]
          if (begin === undefined || end === undefined) throw new Error('the fixture received an unframed command')
          const handshake = script.includes('"$BASH_VERSION"')
          const failed = handshake && failNextHandshake
          if (failed) failNextHandshake = false
          const body = failed ? 'not-a-version' : handshake ? '5.2.0 12345' : 'command-ok'
          stdout += '\n' + begin + '\n' + body + '\n' + end + (failed ? '1' : '0') + '\n'
        },
      }
      const handle = {
        stdin: {
          write(script: string): void {
            record.writes.push(script)
            if (holdCommands && !script.includes('"$BASH_VERSION"')) record.pending.push(script)
            else record.respond(script)
          },
        },
        stdout: undefined,
        stderr: undefined,
        control: undefined,
        collected: {
          stdout: {
            readFrom: (offset: number) => ({ text: stdout.slice(offset), nextOffset: stdout.length, lossy: false }),
          },
          stderr: {
            readFrom: (offset: number) => ({ text: '', nextOffset: offset, lossy: false }),
          },
        },
        done,
        terminate: () => {
          record.terminated = true
          settle({ exitCode: 0, signal: null })
        },
        waitForExit: async () => {
          await done
          return true
        },
      } as unknown as SubprocessHandle
      processes.push(record)
      return handle
    },
  } as unknown as SubprocessRuntime
  return {
    processes,
    jobs,
    createJob,
    runtime,
    holdCommands(): void { holdCommands = true },
    failHandshakeOnNextSpawn(): void { failNextHandshake = true },
    releaseCommands(): void {
      holdCommands = false
      for (const process of processes) {
        for (const script of process.pending.splice(0)) process.respond(script)
      }
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('persistent shell idle reclamation', () => {
  it('user leaving a shell idle gets it reclaimed at the deadline and sees the fresh-state notice', async () => {
    // Given a session shell with a one-minute idle budget,
    vi.useFakeTimers()
    const subprocess = fakeSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, () => Date.now(), {
      idleTimeoutMs: 60_000,
      createJob: subprocess.createJob,
    })
    const owner = {}
    await shells.run(owner, RUNTIME, process.cwd(), 'first', BUDGET)
    expect(subprocess.jobs[0]?.assigned).toEqual([12345])
    expect(vi.getTimerCount()).toBe(1)

    // When the deadline arrives, but not one millisecond before,
    await vi.advanceTimersByTimeAsync(59_999)
    expect(shells.size).toBe(1)
    await vi.advanceTimersByTimeAsync(1)

    // Then the managed range is gone and the next call starts one fresh process with a visible notice.
    expect(shells.size).toBe(0)
    expect(subprocess.processes[0]?.terminated).toBe(true)
    expect(subprocess.jobs[0]?.closed).toBe(true)
    const next = await shells.run(owner, RUNTIME, process.cwd(), 'second', BUDGET)
    expect(subprocess.processes).toHaveLength(2)
    expect(next.stderr).toContain('60000 ms of inactivity')
    expect(next.stderr).toContain('fresh state')
    expect(next.stdout).toBe('command-ok')
    await shells.disposeAll('test teardown')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('user running another command before the deadline gets a full new idle interval on the same shell', async () => {
    // Given a shell halfway through its idle interval,
    vi.useFakeTimers()
    const subprocess = fakeSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, () => Date.now(), {
      idleTimeoutMs: 60_000,
      createJob: subprocess.createJob,
    })
    const owner = {}
    await shells.run(owner, RUNTIME, process.cwd(), 'first', BUDGET)
    await vi.advanceTimersByTimeAsync(30_000)

    // When another command reuses it and the old deadline passes,
    await shells.run(owner, RUNTIME, process.cwd(), 'second', BUDGET)
    await vi.advanceTimersByTimeAsync(30_000)

    // Then the stale timer cannot kill it; only the renewed deadline can.
    expect(subprocess.processes).toHaveLength(1)
    expect(subprocess.processes[0]?.terminated).toBe(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(subprocess.processes[0]?.terminated).toBe(true)
    expect(shells.size).toBe(0)
  })

  it('user running a command longer than the idle budget keeps the busy shell alive', async () => {
    // Given an existing shell whose next command remains in flight,
    vi.useFakeTimers()
    const subprocess = fakeSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, () => Date.now(), {
      idleTimeoutMs: 1000,
      createJob: subprocess.createJob,
    })
    const owner = {}
    await shells.run(owner, RUNTIME, process.cwd(), 'first', BUDGET)
    subprocess.holdCommands()
    const running = shells.run(owner, RUNTIME, process.cwd(), 'long-command', BUDGET)

    // When five idle budgets elapse while that command is busy,
    await vi.advanceTimersByTimeAsync(5000)
    expect(shells.stateOf(owner)).toBe('busy')
    expect(subprocess.processes[0]?.terminated).toBe(false)

    // Then completing the command arms the idle timer only afterwards.
    subprocess.releaseCommands()
    await vi.advanceTimersByTimeAsync(15)
    expect((await running).exitCode).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(subprocess.processes[0]?.terminated).toBe(true)
  })

  it('operator disabling idle reclamation keeps the shell without a timer', async () => {
    // Given a registry whose idle timeout is disabled,
    vi.useFakeTimers()
    const subprocess = fakeSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, () => Date.now(), {
      idleTimeoutMs: 0,
      createJob: subprocess.createJob,
    })
    const owner = {}
    await shells.run(owner, RUNTIME, process.cwd(), 'first', BUDGET)

    // When substantial time passes,
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000)

    // Then the original shell remains until explicit disposal.
    expect(vi.getTimerCount()).toBe(0)
    expect(shells.size).toBe(1)
    expect(subprocess.processes[0]?.terminated).toBe(false)
    await shells.dispose(owner, 'test teardown')
    expect(subprocess.processes[0]?.terminated).toBe(true)
  })

  it('user whose replacement shell cannot start gets the reclamation notice on that error', async () => {
    // Given a shell already reclaimed after idling,
    vi.useFakeTimers()
    const subprocess = fakeSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, () => Date.now(), {
      idleTimeoutMs: 1000,
      createJob: subprocess.createJob,
    })
    const owner = {}
    await shells.run(owner, RUNTIME, process.cwd(), 'first', BUDGET)
    await vi.advanceTimersByTimeAsync(1000)
    subprocess.failHandshakeOnNextSpawn()

    // When the next process fails its handshake,
    const pending = shells.run(owner, RUNTIME, process.cwd(), 'second', BUDGET)
    let failure: unknown
    try {
      await pending
    } catch (error) {
      failure = error
    }

    // Then the startup failure still carries the previous state-loss fact.
    expect(failure).toBeInstanceOf(ShellUnavailableError)
    expect((failure as Error).message).toContain('1000 ms of inactivity')
    expect((failure as Error).message).toContain('fresh state')
    await shells.disposeAll('test teardown')
  })
})
