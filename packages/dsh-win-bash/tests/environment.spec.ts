import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { EnvironmentUnavailableError, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { resolveConfig } from '../src/config.ts'
import { buildWinBashTool } from '../src/tool.ts'
import {
  remoteBashOutcomeValidator,
  remoteEnvironmentBash,
  type EnvironmentRegistryLike,
  type RemoteEnvironmentContextLike,
} from '../src/environment.ts'
import type { JobHandleLike, JobHooksLike, JobRegistryLike, JobSpecLike } from '../src/background.ts'
import type { ShellRegistry } from '../src/shell.ts'

function makeEnvContext(overrides: Partial<RemoteEnvironmentContextLike> = {}): RemoteEnvironmentContextLike {
  return {
    platform: 'linux',
    cwd: '/srv/default',
    limits: { maxMessageBytes: 1024 * 1024 },
    path: { resolve: (base, target) => (target.startsWith('/') ? target : `${base.replace(/\/$/, '')}/${target}`) },
    fs: { stat: async () => ({ isDirectory: () => true }) },
    exec: async () => ({
      exitCode: 0,
      signal: null,
      stdout: 'remote-ok\n',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    }),
    ...overrides,
  }
}

function makeRegistry(envCtx: RemoteEnvironmentContextLike): {
  registry: EnvironmentRegistryLike
  capturedSandboxes: unknown[]
  capturedArgvs: Array<readonly string[]>
} {
  const capturedSandboxes: unknown[] = []
  const capturedArgvs: Array<readonly string[]> = []
  const wrappedCtx: RemoteEnvironmentContextLike = {
    ...envCtx,
    exec: async (argv, opts) => {
      capturedArgvs.push(argv)
      return envCtx.exec(argv, opts)
    },
  }
  const registry: EnvironmentRegistryLike = {
    handle: value => ({ id: value }),
    capabilities: async () => ({ cwd: envCtx.cwd }),
    define: (fn, { result }) => {
      // Compile from source text exactly as the real remote daemon does so any accidental host closure fails loudly.
      const compiled = new Function(`return (${fn.toString()})`)() as typeof fn
      return async (_handle, args, options) => {
        capturedSandboxes.push(options.sandbox)
        options.signal.throwIfAborted()
        const raw = await compiled(args, wrappedCtx)
        const parsed = result.safeParse(raw)
        if (!parsed.success) throw new Error(`invalid outcome: ${parsed.error.message}`)
        return parsed.data
      }
    },
  }
  return { registry, capturedSandboxes, capturedArgvs }
}

describe('win_bash remote execution environment forwarding', () => {
  it('user runs a foreground command in a confined remote POSIX environment without hitting local MSYS refusal', async () => {
    // Given a workspace-write session and a registered remote Linux environment
    const root = new Context()
    const envCtx = makeEnvContext()
    const { registry, capturedSandboxes, capturedArgvs } = makeRegistry(envCtx)
    class StubSandboxPolicy extends Service {
      constructor(ctx: Context) { super(ctx, 'sandboxPolicy') }
      resolve() {
        return { mode: 'workspace-write', workspaceRoot: 'C:\\local\\repo', networkAccess: 'none' }
      }
    }
    class StubEnvironments extends Service {
      constructor(ctx: Context) { super(ctx, 'environments') }
      handle = registry.handle
      capabilities = registry.capabilities
      define = registry.define
    }
    await root.plugin(StubSandboxPolicy)
    await root.plugin(StubEnvironments)

    const localRun = vi.fn()
    const shells = { run: localRun } as unknown as ShellRegistry
    const tool = buildWinBashTool(root, resolveConfig(undefined), { bash: 'C:\\fake\\bash.exe', bin: 'C:\\fake' }, shells)

    try {
      expect(tool.environment).toBe('bound')

      // When calling win_bash with exec.environment targeting the remote Linux host
      const result = await tool.execute(
        { command: 'uname -s', workdir: 'sub' },
        {
          agent: { id: 'a-1', session: { header: {} } } as never,
          environment: { id: 'linux-dev', cwd: '/srv/app' },
          signal: new AbortController().signal,
        } as never,
      ) as { stdout: string; stderr: string; exitCode: number }

      // Then the local MSYS shell is never called and the remote daemon ran bash -c with the remote sandbox policy
      expect(localRun).not.toHaveBeenCalled()
      expect(result).toMatchObject({ stdout: 'remote-ok\n', stderr: '', exitCode: 0 })
      expect(capturedArgvs).toEqual([['/usr/bin/env', 'bash', '-c', 'uname -s']])
      expect(capturedSandboxes[0]).toMatchObject({ mode: 'workspace-write', workspaceRoot: '/srv/app' })

      // And a local call under workspace-write still refuses fail-closed as before
      await expect(tool.execute(
        { command: 'echo hi' },
        {
          agent: { id: 'a-1', session: { header: { cwd: 'C:\\local\\repo' } } } as never,
          signal: new AbortController().signal,
        } as never,
      )).rejects.toThrow(/SANDBOX_UNSUPPORTED/)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('user receives EnvironmentUnavailableError when calling win_bash remotely without ctx.environments', async () => {
    // Given a host with sandboxPolicy but no environments service
    const root = new Context()
    class StubSandboxPolicy extends Service {
      constructor(ctx: Context) { super(ctx, 'sandboxPolicy') }
      resolve() {
        return { mode: 'danger-full-access', workspaceRoot: 'C:\\local\\repo', networkAccess: 'full' }
      }
    }
    await root.plugin(StubSandboxPolicy)
    const tool = buildWinBashTool(root, resolveConfig(undefined), { bash: 'C:\\fake\\bash.exe', bin: 'C:\\fake' }, {} as ShellRegistry)

    try {
      // When calling win_bash with a remote target
      // Then EnvironmentUnavailableError is thrown naming the target environment
      await expect(tool.execute(
        { command: 'pwd' },
        {
          agent: { id: 'a-1', session: { header: { cwd: 'C:\\local\\repo' } } } as never,
          environment: { id: 'missing-box', cwd: '/srv/app' },
          signal: new AbortController().signal,
        } as never,
      )).rejects.toBeInstanceOf(EnvironmentUnavailableError)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('operator rejects remote Windows hosts and non-existent remote workdirs with structured errors', async () => {
    // Given a remote Windows target and a missing-workdir Linux target
    const root = new Context()
    class StubSandboxPolicy extends Service {
      constructor(ctx: Context) { super(ctx, 'sandboxPolicy') }
      resolve() { return { mode: 'read-only', workspaceRoot: 'C:\\local\\repo', networkAccess: 'none' } }
    }
    await root.plugin(StubSandboxPolicy)

    const winOutcome = await remoteEnvironmentBash(
      { command: 'pwd', cwd: 'C:\\x', workdir: undefined, maxStdoutBytes: 1024, maxStderrBytes: 1024 },
      makeEnvContext({ platform: 'win32' }),
    )
    expect(remoteBashOutcomeValidator.safeParse(winOutcome)).toEqual({
      success: true,
      data: { kind: 'platform', platform: 'win32' },
    })

    const { registry } = makeRegistry(makeEnvContext({
      fs: { stat: async () => { throw new Error('ENOENT') } },
    }))
    class StubEnvironments extends Service {
      constructor(ctx: Context) { super(ctx, 'environments') }
      handle = registry.handle
      capabilities = registry.capabilities
      define = registry.define
    }
    await root.plugin(StubEnvironments)
    const tool = buildWinBashTool(root, resolveConfig(undefined), { bash: 'C:\\fake\\bash.exe', bin: 'C:\\fake' }, {} as ShellRegistry)

    try {
      // When targeting a missing directory in a remote POSIX environment
      // Then ToolArgsError is thrown
      await expect(tool.execute(
        { command: 'ls', workdir: '/does/not/exist' },
        {
          agent: { id: 'a-1', session: { header: {} } } as never,
          environment: { id: 'linux-dev', cwd: '/srv/app' },
          signal: new AbortController().signal,
        } as never,
      )).rejects.toBeInstanceOf(ToolArgsError)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('user starts a background remote win_bash job and receives appended stdout on completion', async () => {
    // Given a host with sandboxPolicy, jobs registry, and environments service
    const root = new Context()
    const appended: Array<{ text: string; channel?: string }> = []
    let hooks: JobHooksLike | undefined
    const jobs: JobRegistryLike = {
      start(spec: JobSpecLike) {
        const handle: JobHandleLike = {
          id: 'win-bash-1',
          append: (text, opts) => { appended.push({ text, channel: opts?.channel }) },
        }
        hooks = spec.run(handle)
        return handle.id
      },
    }
    const { registry } = makeRegistry(makeEnvContext({
      exec: async () => ({
        exitCode: 0,
        signal: null,
        stdout: 'bg-done\n',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      }),
    }))
    class StubSandboxPolicy extends Service {
      constructor(ctx: Context) { super(ctx, 'sandboxPolicy') }
      resolve() { return { mode: 'workspace-write', workspaceRoot: 'C:\\local\\repo', networkAccess: 'none' } }
    }
    class StubJobs extends Service {
      constructor(ctx: Context) { super(ctx, 'jobs') }
      start = jobs.start
    }
    class StubEnvironments extends Service {
      constructor(ctx: Context) { super(ctx, 'environments') }
      handle = registry.handle
      capabilities = registry.capabilities
      define = registry.define
    }
    await root.plugin(StubSandboxPolicy)
    await root.plugin(StubJobs)
    await root.plugin(StubEnvironments)
    const tool = buildWinBashTool(root, resolveConfig(undefined), { bash: 'C:\\fake\\bash.exe', bin: 'C:\\fake' }, {} as ShellRegistry)

    try {
      // When launching with run_in_background: true against a remote environment
      const started = await tool.execute(
        { command: 'sleep 0 && echo bg-done', run_in_background: true },
        {
          agent: { id: 'a-1', session: { header: {} } } as never,
          environment: { id: 'linux-dev', cwd: '/srv/app' },
          signal: new AbortController().signal,
        } as never,
      ) as { jobId?: string }

      // Then a job id is returned and completing the run appends stdout and settles completed
      expect(started.jobId).toBe('win-bash-1')
      expect(typeof hooks?.cancel).toBe('function')
      const outcome = await hooks!.done
      expect(outcome).toEqual({ status: 'completed' })
      expect(appended).toEqual([{ text: 'bg-done\n', channel: 'stdout' }])
    } finally {
      await root.fiber.dispose()
    }
  })
})
