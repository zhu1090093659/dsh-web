/**
 * The pinned MSYS2 payload dies before main under a restricted token (`0xC0000022`), so restricted sessions must be refused rather than falsely confined.
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessHandle, SubprocessRuntime, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { resolveConfig } from '../src/config.ts'
import { ShellRegistry } from '../src/shell.ts'
import { buildWinBashTool } from '../src/tool.ts'

const RUNTIME = { bash: 'C:/payload/bash.exe', bin: 'C:/payload/usr/bin' }
const INERT_JOB = () => ({ assign: () => undefined, close: () => undefined })

function recordingSubprocess() {
  const argv: string[][] = []
  return {
    argv,
    runtime: {
      spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
        argv.push([...spec.argv])
        return {
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          control: undefined,
          collected: {},
          // A spawn must be cancelled rather than awaited because these cases assert that none occurs.
          done: new Promise(() => {}),
          terminate: () => {},
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime,
  }
}

function recordingJobs() {
  const started: unknown[] = []
  return {
    started,
    registry: {
      start: (spec: unknown) => {
        started.push(spec)
        return 'win-bash-1'
      },
    },
  }
}

function context(services: {
  mode?: string
  sessionOverride?: string
  subprocess?: unknown
  jobs?: unknown
}): Context {
  const requests: unknown[] = []
  const policyFor = (session: unknown): SandboxExecutionPolicy => {
    const mode = session !== undefined && services.sessionOverride !== undefined
      ? services.sessionOverride
      : services.mode ?? 'danger-full-access'
    return { mode, workspaceRoot: process.cwd() } as unknown as SandboxExecutionPolicy
  }
  return {
    requests,
    get: (name: string) => {
      if (name === 'sandboxPolicy') {
        return {
          resolve: (request?: { session?: unknown }) => {
            requests.push(request)
            return policyFor(request?.session)
          },
        }
      }
      if (name === 'jobs') return services.jobs
      return undefined
    },
    subprocess: services.subprocess,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as Context
}

const EXEC = () => ({
  agent: { id: 'session-1', session: { header: { cwd: process.cwd() } } },
  signal: undefined,
})

function settleTurn(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve) })
}

async function foregroundOutcome(
  tool: { execute(args: unknown, exec: never): Promise<unknown> },
  shells: ShellRegistry,
): Promise<string | undefined> {
  const controller = new AbortController()
  let message: string | undefined
  const call = tool.execute({ command: 'echo hi' }, {
    agent: { id: 'session-1', session: { header: { cwd: process.cwd() } } },
    signal: controller.signal,
  } as never)
  const contained = call.then(() => undefined, (error: unknown) => {
    message = error instanceof Error ? error.message : String(error)
  })
  await settleTurn()
  controller.abort()
  await contained
  await shells.disposeAll('test teardown')
  return message
}

describe('the sandbox mode declaration', () => {
  it('operator on a read-only session is refused before any shell is spawned', async () => {
    // Given a session the user restricted to read-only,
    const subprocess = recordingSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, undefined, { createJob: INERT_JOB })
    const tool = buildWinBashTool(
      context({ mode: 'read-only', subprocess: subprocess.runtime }),
      resolveConfig(undefined),
      RUNTIME,
      shells,
    )
    // When the model runs a foreground command,
    const message = await foregroundOutcome(tool, shells)
    // Then it is refused by name, the measured cause is stated, and no process
    expect(message).toContain('SANDBOX_UNSUPPORTED')
    expect(message).toContain('read-only')
    expect(message).toContain('0xC0000022')
    expect(subprocess.argv).toEqual([])
  })

  it('operator on a workspace-write session is refused by the same rule', async () => {
    // Given a session in the other restricted mode,
    const subprocess = recordingSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, undefined, { createJob: INERT_JOB })
    const tool = buildWinBashTool(
      context({ mode: 'workspace-write', subprocess: subprocess.runtime }),
      resolveConfig(undefined),
      RUNTIME,
      shells,
    )
    // When the model runs a foreground command,
    const message = await foregroundOutcome(tool, shells)
    // Then the same declaration refuses it, and the refusal points at the
    expect(message).toContain('SANDBOX_UNSUPPORTED')
    expect(message).toContain('pwsh')
    expect(message).toContain('native shell')
    expect(subprocess.argv).toEqual([])
  })

  it('operator on a danger-full-access session gets the payload shell spawned unwrapped', async () => {
    // Given the one mode this tool supports,
    const subprocess = recordingSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, undefined, { createJob: INERT_JOB })
    const tool = buildWinBashTool(
      context({ mode: 'danger-full-access', subprocess: subprocess.runtime }),
      resolveConfig(undefined),
      RUNTIME,
      shells,
    )
    // When the model runs a foreground command,
    await foregroundOutcome(tool, shells)
    // Then the payload's own bash by absolute path is what starts: no wrapper,
    expect(subprocess.argv[0]).toEqual(['C:/payload/bash.exe', '--norc', '--noprofile', '-s'])
  })

  it('operator restricting one session cannot have it run on the deployment default', async () => {
    // Given a deployment whose default is full access but whose CALLING session
    const subprocess = recordingSubprocess()
    const shells = new ShellRegistry(subprocess.runtime, undefined, { createJob: INERT_JOB })
    const contextUnderTest = context({
      mode: 'danger-full-access',
      sessionOverride: 'read-only',
      subprocess: subprocess.runtime,
    })
    const tool = buildWinBashTool(contextUnderTest, resolveConfig(undefined), RUNTIME, shells)
    // When the model runs a foreground command,
    const message = await foregroundOutcome(tool, shells)
    // Then the session's own mode decided, so a session the user restricted
    expect(message).toContain('SANDBOX_UNSUPPORTED')
    expect(message).toContain('read-only')
    expect(subprocess.argv).toEqual([])
    const requests = (contextUnderTest as unknown as { requests: { session?: unknown }[] }).requests
    expect(requests.some(request => request?.session !== undefined)).toBe(true)
  })

  it('operator whose payload cannot start is told which shell to use instead', async () => {
    // Given a subprocess whose process never answers the startup handshake,
    const subprocess = recordingSubprocess()
    let ticks = 0
    const shells = new ShellRegistry(subprocess.runtime, () => (ticks += 20_000), { createJob: INERT_JOB })
    const tool = buildWinBashTool(
      context({ mode: 'danger-full-access', subprocess: subprocess.runtime }),
      resolveConfig(undefined),
      RUNTIME,
      shells,
    )
    // When the model runs a command and the shell never becomes usable,
    let message: string | undefined
    try {
      await tool.execute({ command: 'echo hi' }, EXEC() as never)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    await shells.disposeAll('test teardown')
    // Then the failure names the native shell to fall back to, so a model does
    expect(message).toContain('handshake')
    expect(message).toContain('pwsh')
  })

  it('operator asking for a background command in a restricted session gets no process and no job', async () => {
    // Given a registered job registry and a restricted session,
    const subprocess = recordingSubprocess()
    const jobs = recordingJobs()
    const tool = buildWinBashTool(
      context({ mode: 'read-only', subprocess: subprocess.runtime, jobs: jobs.registry }),
      resolveConfig(undefined),
      RUNTIME,
      { run: async () => { throw new Error('the background path must not touch the persistent shell') } } as unknown as ShellRegistry,
    )
    // When the model asks for a background command,
    let message: string | undefined
    try {
      await tool.execute({ command: 'echo bg', run_in_background: true }, EXEC() as never)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    // Then the mode declaration refuses it before anything is started or
    expect(message).toContain('SANDBOX_UNSUPPORTED')
    expect(subprocess.argv).toEqual([])
    expect(jobs.started).toEqual([])
  })
})
