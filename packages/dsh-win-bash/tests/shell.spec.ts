import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type {
  SubprocessHandle,
  SubprocessOutcome,
  SubprocessSpawnSpec,
  SubprocessRuntime,
} from '@deepseek-ai/dsh-subprocess'
import { startBackgroundJob, type JobHooksLike, type JobRegistryLike } from '../src/background.ts'
import { ShellRegistry, removeShellTempDir, shellArgv, shellEnvironment, shellTempDir } from '../src/shell.ts'
import { binDir, bashPath } from '../src/runtime.ts'

const RUNNABLE = process.platform === 'win32' && process.arch === 'x64'

class Collected {
  private text = ''
  private spilled: string | undefined

  reader(): { readFrom(offset: number): { text: string, nextOffset: number, lossy: boolean } } {
    return {
      readFrom: (offset: number) => ({ text: this.text.slice(offset), nextOffset: this.text.length, lossy: false }),
    }
  }

  push(chunk: string): void {
    this.text += chunk
  }

  spillPath(): string | undefined {
    return this.spilled
  }
}

function provider(): SubprocessRuntime {
  let live: ChildProcess | undefined
  return {
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...spec.env } as NodeJS.ProcessEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      live = child
      const out = new Collected()
      const err = new Collected()
      child.stdout?.on('data', (chunk: Buffer) => { out.push(chunk.toString()) })
      child.stderr?.on('data', (chunk: Buffer) => { err.push(chunk.toString()) })
      const done = new Promise<SubprocessOutcome>(resolve => {
        child.on('close', code => { resolve({ exitCode: code, signal: null }) })
      })
      return {
        stdin: child.stdin ?? undefined,
        stdout: child.stdout ?? undefined,
        stderr: child.stderr ?? undefined,
        control: undefined,
        collected: {
          stdout: { readFrom: (offset: number) => {
            const read = out.reader().readFrom(offset)
            return { ...read, ...(out.spillPath() === undefined ? {} : { spillPath: out.spillPath() }) }
          } },
          stderr: { readFrom: (offset: number) => err.reader().readFrom(offset) },
        },
        done,
        terminate: () => { child.kill() },
        waitForExit: async () => {
          await done
          return true
        },
      } as unknown as SubprocessHandle
    },
    resolveExecutable: async () => bashPath(),
    terminalEnvironment: async () => ({ platform: 'windows' as const }),
    spawnTerminal: () => { throw new Error('win_bash never allocates a terminal') },
    get live(): ChildProcess | undefined { return live },
  } as unknown as SubprocessRuntime
}

/**
 * Read the Windows directory directly because MSYS rewrites $TMP into a POSIX path.
 */
function ownTempDirs(): string[] {
  const stem = 'dsh-win-bash-' + process.pid.toString() + '-'
  return readdirSync(tmpdir())
    .filter(name => name.startsWith(stem))
    .map(name => join(tmpdir(), name))
}

function jobRegistry() {
  const hooks: { current?: JobHooksLike } = {}
  const registry: JobRegistryLike = {
    start(spec): string {
      hooks.current = spec.run({ id: 'win-bash-test', append: () => undefined })
      return 'win-bash-test'
    },
  }
  return { registry, hooks }
}

function nativeChildCommand(pidFile: string): string {
  const child = "require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)"
  const node = '"' + process.execPath.replace(/\\/g, '/') + '"'
  return 'sleep 30 | ' + node + ' -e "' + child + '" "' + pidFile.replace(/\\/g, '/') + '"'
}

async function childGone(pid: number): Promise<void> {
  await vi.waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow()
  }, { timeout: 10_000, interval: 25 })
}

const BUDGET = { stdoutBytes: 64 * 1024, stderrBytes: 16 * 1024, timeoutMs: 30_000 }

describe.skipIf(!RUNNABLE)('the persistent shell over the real payload', () => {
  it('user running two commands gets the first command\'s directory and variables in the second', async () => {
    // Given one session's shell with a command that changes both its
    const shells = new ShellRegistry(provider())
    const owner = {}
    const first = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'export WIN_BASH_MARK=kept; cd /usr/bin; pwd -W', BUDGET)
    // When the next call in the same session reads them back,
    const second = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'echo "mark=$WIN_BASH_MARK"; pwd -W', BUDGET)
    // Then both survived, which proves the two calls shared one process.
    expect(first.exitCode).toBe(0)
    expect(second.exitCode).toBe(0)
    expect(second.stdout).toContain('mark=kept')
    expect(second.stdout.toLowerCase()).toContain(binDir().replace(/\\/g, '/').toLowerCase())
    await shells.disposeAll('test teardown')
  })

  it('user running many commands gets each command\'s own exit code', async () => {
    // Given one shell running a command that succeeds, one that just fails,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const ok = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo one', BUDGET)
    const bad = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'false', BUDGET)
    const again = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo two', BUDGET)
    // When their statuses are compared,
    // Then each call reported its own and a failing command did not poison the
    expect([ok.exitCode, bad.exitCode, again.exitCode]).toEqual([0, 1, 0])
    expect(ok.stdout.trim()).toBe('one')
    expect(again.stdout.trim()).toBe('two')
    await shells.disposeAll('test teardown')
  })

  it('user running a command that ends the shell gets that command\'s status and a fresh shell next time', async () => {
    // Given a command that ends the persistent shell with an explicit status,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const exiting = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'echo before-exit; exit 42', BUDGET)
    // When the next call runs,
    const fresh = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo fresh', BUDGET)
    // Then the exiting command reported its own status and said the shell was
    expect(exiting.exitCode).toBe(42)
    expect(exiting.stdout).toContain('before-exit')
    expect(exiting.stderr).toContain('starts a fresh shell')
    expect(fresh.exitCode).toBe(0)
    expect(fresh.stdout.trim()).toBe('fresh')
    await shells.disposeAll('test teardown')
  })

  it('user submitting a command with an unterminated quote keeps its shell usable', async () => {
    // Given a shell and a command whose quoting never closes,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const broken = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo "oops', BUDGET)
    // When the next command runs on the same shell,
    const recovered = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo recovered', BUDGET)
    // Then the syntax error was reported by the FIRST call and the shell moved
    expect(broken.exitCode).not.toBe(0)
    expect(broken.stderr).toContain('unexpected EOF')
    expect(recovered.exitCode).toBe(0)
    expect(recovered.stdout.trim()).toBe('recovered')
    await shells.disposeAll('test teardown')
  })

  it('user reading stderr gets it separately from stdout', async () => {
    // Given a command that writes to both streams,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const result = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'echo to-stdout; echo to-stderr 1>&2', BUDGET)
    // When the result is read,
    // Then the streams were kept apart.
    expect(result.stdout).toContain('to-stdout')
    expect(result.stdout).not.toContain('to-stderr')
    expect(result.stderr).toContain('to-stderr')
    await shells.disposeAll('test teardown')
  })

  it('user running a command that prints past the visible budget gets the tail and a truncation flag', async () => {
    // Given a command printing well past this call's visible stdout budget,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const tight = { ...BUDGET, stdoutBytes: 4096 }
    const result = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'i=0; while [ $i -lt 4000 ]; do echo "line-$i"; i=$((i+1)); done', tight)
    // When the result is read,
    // Then the call settled with the command's exit status, the retained
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('line-3999')
    expect(result.stdout).not.toContain('line-0\n')
    expect(result.stdoutTruncated).toBe(true)
    await shells.disposeAll('test teardown')
  })

  it('user running a command whose output overflows the watch window still gets its exit status', async () => {
    // Given a command printing far past the frame watch window (the parser
    const shells = new ShellRegistry(provider())
    const owner = {}
    const flood = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'i=0; while [ $i -lt 200000 ]; do echo "flood-$i"; i=$((i+1)); done', { ...BUDGET, timeoutMs: 120_000 })
    const after = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo after-flood', BUDGET)
    // When the two calls settle,
    // Then the flooding call still reported a real status rather than hanging,
    expect(flood.exitCode).toBe(0)
    expect(flood.stdout).toContain('flood-199999')
    expect(after.exitCode).toBe(0)
    expect(after.stdout.trim()).toBe('after-flood')
    await shells.disposeAll('test teardown')
  })

  it('user running a command that prints within the budget gets no truncation flag', async () => {
    // Given a command whose output fits the visible budget,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const result = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'echo short-output', BUDGET)
    // When the result is read,
    // Then the output is complete and nothing claims it was cut.
    expect(result.stdout.trim()).toBe('short-output')
    expect(result.stdoutTruncated).toBe(false)
    expect(result.stderrTruncated).toBe(false)
    await shells.disposeAll('test teardown')
  })

  it('operator disposing a session gets the shell process reclaimed', async () => {
    // Given a session's shell that has run a command,
    const providerInstance = provider()
    const shells = new ShellRegistry(providerInstance)
    const owner = {}
    await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo alive', BUDGET)
    // When that agent is disposed,
    await shells.dispose(owner, 'the test disposed the session')
    // Then the registry holds nothing and the process range is gone.
    expect(shells.size).toBe(0)
    expect(shells.has(owner)).toBe(false)
  })

  it('user leaving the real shell idle gets its process reclaimed and a fresh-state notice', async () => {
    // Given a real persistent bash with a one-second idle budget,
    const providerInstance = provider()
    const shells = new ShellRegistry(providerInstance, () => Date.now(), { idleTimeoutMs: 1000 })
    const owner = {}
    await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo before-idle', BUDGET)
    const first = (providerInstance as SubprocessRuntime & { readonly live?: ChildProcess }).live
    if (first === undefined) throw new Error('the real payload fixture did not retain its child handle')

    // When no command uses the shell before its deadline,
    await vi.waitFor(() => {
      expect(shells.size).toBe(0)
      expect(first.exitCode !== null || first.signalCode !== null).toBe(true)
    }, { timeout: 5000, interval: 25 })

    // Then the process is gone and the next real call reports the fresh state.
    const next = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo after-idle', BUDGET)
    expect(next.stdout.trim()).toBe('after-idle')
    expect(next.stderr).toContain('1000 ms of inactivity')
    expect(next.stderr).toContain('fresh state')
    await shells.disposeAll('test teardown')
  })

  it('user ending the shell with exit gets its private temp directory removed', async () => {
    // Given a shell that owns a private temp directory and has written to it,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const before = ownTempDirs()
    await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'echo "$TMP"; echo alive', BUDGET)
    const added = ownTempDirs().filter(dir => !before.includes(dir))
    expect(added).toHaveLength(1)
    // When a command ends the shell the way a user's 'exit' does, without any
    const exiting = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(), 'exit 0', BUDGET)
    // Then the shell is gone AND the directory it owned is gone with it, so a
    expect(exiting.exitCode).toBe(0)
    expect(existsSync(added[0] ?? '')).toBe(false)
  })

  it('operator disposing a session gets its shell\'s private temp directory removed', async () => {
    // Given a session's shell holding what a command wrote under its TMP,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const before = ownTempDirs()
    await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      'echo payload > "$TMP/left-behind.bin"', BUDGET)
    const added = ownTempDirs().filter(dir => !before.includes(dir))
    expect(added).toHaveLength(1)
    // When that session is disposed, as an ended or archived session is,
    await shells.dispose(owner, 'the test disposed the session')
    // Then the shell's private directory and the payload in it are reclaimed
    expect(existsSync(added[0] ?? '')).toBe(false)
  })

  it('user running a command in a per-call workdir gets it resolved before the command', async () => {
    // Given a workdir argument pointing at the payload's own etc directory,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const target = join(binDir(), '..', '..', 'etc')
    const result = await shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      "cd '" + target.replace(/\\/g, '/') + "' && pwd -W && ls fstab", BUDGET)
    // When the command runs,
    // Then it resolved inside the payload, so a Windows path with backslashes
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toLowerCase()).toContain('/etc')
    expect(result.stdout).toContain('fstab')
    await shells.disposeAll('test teardown')
  })

  it('operator disposing a session kills the native child its command started', async () => {
    // Given a real shell running a pipeline whose native child records its Windows pid,
    const shells = new ShellRegistry(provider())
    const owner = {}
    const pidFile = join(tmpdir(), 'dsh-win-bash-child-' + process.pid.toString() + '-' + randomUUID().slice(0, 8) + '.pid')
    const pending = shells.run(owner, { bash: bashPath(), bin: binDir() }, process.cwd(),
      nativeChildCommand(pidFile), BUDGET)
    let childPid: number | undefined
    try {
      await vi.waitFor(() => { expect(existsSync(pidFile)).toBe(true) }, { timeout: 10_000, interval: 25 })
      childPid = Number(readFileSync(pidFile, 'utf8'))
      // When the session is disposed while that child is still running,
      await shells.dispose(owner, 'the test disposed the session')
      await pending.catch(() => undefined)
      // Then the native child is gone with the shell instead of surviving as an orphan.
      await childGone(childPid)
    } finally {
      if (childPid !== undefined) {
        try { process.kill(childPid, 9) } catch {
        }
      }
      rmSync(pidFile, { force: true })
    }
  })
})

describe.skipIf(!RUNNABLE)('background shell containment over the real payload', () => {
  it('operator cancelling a background job kills the native child its script started', async () => {
    // Given a real background job whose native child records its Windows pid,
    const { registry, hooks } = jobRegistry()
    const temp = shellTempDir()
    const pidFile = join(temp, 'child.pid')
    const id = startBackgroundJob({
      subprocess: provider(),
      jobs: registry,
      owner: 'session-1',
      script: nativeChildCommand(pidFile),
      argv: shellArgv({ bash: bashPath() }),
      cwd: process.cwd(),
      env: shellEnvironment({ bin: binDir() }, temp),
      temp,
      label: 'native child containment',
      stdoutBytes: 64 * 1024,
      stderrBytes: 16 * 1024,
    })
    const jobHooks = hooks.current
    if (jobHooks === undefined) throw new Error('the job registry did not start the background job')
    let childPid: number | undefined
    try {
      expect(id).toBe('win-bash-test')
      await vi.waitFor(() => { expect(existsSync(pidFile)).toBe(true) }, { timeout: 10_000, interval: 25 })
      childPid = Number(readFileSync(pidFile, 'utf8'))
      // When the job is cancelled while that child is still running,
      jobHooks.cancel('the test stopped the job')
      const outcome = await jobHooks.done
      // Then the job settles as killed, the native child is gone, and its temp directory is reclaimed.
      expect(outcome.status).toBe('killed')
      await childGone(childPid)
      expect(existsSync(temp)).toBe(false)
    } finally {
      if (childPid !== undefined) {
        try { process.kill(childPid, 9) } catch {
        }
      }
      await removeShellTempDir(temp)
    }
  })
})
