/**
 * The distinct name avoids replacing the host's bash or pwsh tools.
 * Sandbox policy is resolved for the calling session because its mode overrides the deployment default.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JobRegistryLike } from './background.ts'
import { BACKGROUND_STDERR_BYTES, BACKGROUND_STDOUT_BYTES, startBackgroundJob } from './background.ts'
import type { WinBashConfig } from './config.ts'
import { createRemoteWinBashRunner } from './environment.ts'
import { removeShellTempDir, shellArgv, shellEnvironment, shellTempDir, type ShellRegistry } from './shell.ts'
import type { ManagedJobFactory } from './win32-job.ts'

export const WIN_BASH_TOOL = 'win_bash'

const SANDBOX_MODES: ReadonlySet<SandboxMode> = new Set(['read-only', 'workspace-write', 'danger-full-access'])

const SUPPORTED_MODE: SandboxMode = 'danger-full-access'

interface PolicyResolver {
  resolve(request?: { session?: unknown, mode?: SandboxMode }): SandboxExecutionPolicy
}

/**
 * The pinned MSYS2 payload dies before main under a restricted token (`NtCreateDirectoryObject ... 0xC0000022`), while native shells remain usable.
 * Refuse instead of claiming a confinement boundary that cannot run any command.
 */
function assertUnconfined(policy: SandboxExecutionPolicy): void {
  if (policy.mode === SUPPORTED_MODE) return
  throw new Error(
    'SANDBOX_UNSUPPORTED: win_bash runs only under ' + SUPPORTED_MODE + ', and this session is in ' + policy.mode
    + ' mode. The pinned MSYS2 bash cannot start under a restricted token (it dies before main with'
    + ' NtCreateDirectoryObject 0xC0000022), so no bash command can run inside that boundary.'
    + ' Run the command with the host pwsh tool instead: it is the native shell for this platform, it IS confined, and it'
    + ' stays on this session surface whenever win_bash cannot serve the session. win_bash is the preferred shell, not the'
    + ' only one. Switching this session to ' + SUPPORTED_MODE + ' brings win_bash back.',
  )
}

function sessionCwd(agent: unknown): string | undefined {
  const session = (agent as { session?: { header?: { cwd?: unknown } } } | undefined)?.session
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

export function shellQuote(value: string): string {
  return "'" + value.split("'").join("'\\''") + "'"
}

/** Backslashes are shell escapes, so MSYS paths use forward slashes before quoting. */
export function normalizeWorkdir(path: string): string {
  return path.split('\\').join('/')
}

export function clampTimeout(requested: number | undefined, configured: number): number {
  if (requested === undefined) return configured
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new Error('win_bash: timeoutMs must be a positive whole number of milliseconds.')
  }
  return Math.min(requested, configured)
}

export interface RenderFacts {
  stdout: string
  stderr: string
  exitCode: number
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  stdoutLostHead?: boolean
  stderrLostHead?: boolean
  frameOverflow?: boolean
  stdoutSpillPath?: string
  stderrSpillPath?: string
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Windows color libraries emit SGR even through pipes and TERM=dumb, so rendered text drops escapes while raw streams and spill files retain them. */
// eslint-disable-next-line no-control-regex -- matching control characters IS the job
const ANSI_SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g

/** Keep the final carriage-return frame, but preserve CRLF line endings. */
function collapseRepaints(text: string): string {
  if (!text.includes('\r')) return text
  const lines = text.split('\n')
  return lines.map((line, index) => {
    const endsLine = index < lines.length - 1 && line.endsWith('\r')
    const body = endsLine ? line.slice(0, -1) : line
    const cut = body.lastIndexOf('\r')
    const kept = cut === -1 ? body : body.slice(cut + 1)
    return endsLine ? kept + '\r' : kept
  }).join('\n')
}

export function stripTerminalEscapes(text: string): string {
  const unescaped = text.includes('\u001b') ? text.replace(ANSI_SEQUENCE, '') : text
  return collapseRepaints(unescaped)
}

/** A tail cut can start mid-line, so the model needs an explicit incomplete-output marker. */
export function truncationNotice(
  stream: 'stdout' | 'stderr',
  visible: string,
  flags: { truncated: boolean, lostHead: boolean, overflow: boolean },
  spillPath?: string,
): string | undefined {
  if (!flags.truncated && !flags.lostHead && !flags.overflow) return undefined
  const parts = [
    '[win_bash: ' + stream + ' was truncated, only the last ' + byteLength(visible).toString() + ' bytes are shown',
  ]
  if (flags.lostHead || flags.truncated) parts.push('; the beginning was dropped')
  if (flags.overflow) parts.push('; a middle window was dropped by the frame watch limit')
  if (spillPath !== undefined) parts.push('. The complete stream is at ' + spillPath)
  parts.push(']')
  return parts.join('')
}

export function renderResult(value: RenderFacts): string {
  let body = stripTerminalEscapes(value.stdout)
  if (value.stderr !== '') {
    if (body !== '' && !body.endsWith('\n')) body += '\n'
    body += '[stderr]\n' + stripTerminalEscapes(value.stderr)
  }
  if (body === '') body = '(no output)'
  const parts = [body]
  // Put truncation notices first so a head-limited reader still sees the unrecoverable fact.
  const outNotice = truncationNotice('stdout', value.stdout, {
    truncated: value.stdoutTruncated === true,
    lostHead: value.stdoutLostHead === true,
    overflow: value.frameOverflow === true,
  }, value.stdoutSpillPath)
  if (outNotice !== undefined) parts.push(outNotice)
  const errNotice = truncationNotice('stderr', value.stderr, {
    truncated: value.stderrTruncated === true,
    lostHead: value.stderrLostHead === true,
    overflow: false,
  }, value.stderrSpillPath)
  if (errNotice !== undefined) parts.push(errNotice)
  if (value.exitCode !== 0) parts.push('[exit code: ' + value.exitCode.toString() + ']')
  return parts.join('\n')
}

/** Cordis proxies throw for absent optional services; absence is a supported deployment state. */
export function readJobRegistry(ctx: Context): JobRegistryLike | undefined {
  let candidate: unknown
  try {
    candidate = ctx.get('jobs')
  } catch {
    return undefined
  }
  if (candidate === null || typeof candidate !== 'object') return undefined
  if (typeof (candidate as { start?: unknown }).start !== 'function') return undefined
  return candidate as JobRegistryLike
}

/** Passing the session is required because its mode log outranks the deployment default. */
function resolvePolicy(ctx: Context, agent: unknown): SandboxExecutionPolicy | undefined {
  const service = ctx.get('sandboxPolicy') as PolicyResolver | undefined
  if (service === undefined || typeof service.resolve !== 'function') return undefined
  const session = (agent as { session?: unknown } | undefined)?.session
  const policy = service.resolve(session === undefined ? {} : { session })
  if (!SANDBOX_MODES.has(policy.mode) || typeof policy.workspaceRoot !== 'string') {
    throw new Error('win_bash: the sandbox policy service returned an invalid policy; no command was started.')
  }
  return policy
}

export interface WinBashToolOptions {
  /** Builds the background shell's nested Job; injectable for tests. */
  readonly createJob?: ManagedJobFactory
}

export function buildWinBashTool(
  ctx: Context,
  config: WinBashConfig,
  runtime: { bash: string, bin: string },
  shells: ShellRegistry,
  options: WinBashToolOptions = {},
): ToolDefinition {
  // Build the tool without run_in_background when no registry can honor it.
  const jobs = config.enableRunInBackground ? readJobRegistry(ctx) : undefined
  const remote = createRemoteWinBashRunner(ctx)
  return defineTool({
    name: WIN_BASH_TOOL,
    host: 'bound',
    description: config.description,
    parameters: {
      command: {
        type: 'string',
        required: true,
        description:
          "The bash command to run in this session's persistent shell. Any number of lines; the working directory and exported variables from earlier win_bash calls remain in effect unless a result announces that the shell was reclaimed or stopped.",
      },
      workdir: {
        type: 'string',
        description:
          "Working directory for this command. Omitted keeps the live shell's current directory, which is the session workspace until a command cds elsewhere. A relative path resolves against that directory; a replacement shell starts in the session workspace.",
      },
      timeoutMs: {
        type: 'integer',
        description:
          'Wall-clock limit for this command in milliseconds (default '
          + config.timeoutMs.toString()
          + '). On expiry the shell is stopped and the next call starts a fresh one.',
      },
      ...jobs === undefined ? {} : {
        run_in_background: {
          type: 'boolean' as const,
          description:
            'Run in a separate pinned bash process and return a job id immediately; collect it with job_output and stop it with job_kill. '
            + 'No timeout applies, the persistent shell is not used, and this process survives this call.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          exitCode: { type: 'integer', required: true },
          // Undeclared members are absent from the canonical value projected for the model.
          stdoutTruncated: { type: 'boolean' },
          stderrTruncated: { type: 'boolean' },
          stdoutLostHead: { type: 'boolean' },
          stderrLostHead: { type: 'boolean' },
          frameOverflow: { type: 'boolean' },
          stdoutSpillPath: { type: 'string' },
          stderrSpillPath: { type: 'string' },
          jobId: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: value.jobId === undefined
          ? renderResult(value)
          : 'started background job ' + value.jobId
            + ' (collect it with job_output, stop it with job_kill)',
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) {
        throw new Error('win_bash needs an owning agent session: the persistent shell belongs to the session that calls it.')
      }
      const policy = resolvePolicy(ctx, agent)
      if (policy === undefined) {
        throw new Error(
          'win_bash: the deployment serves no sandbox policy service, so this command has no authoritative permission mode'
          + ' and will not run. Use the host pwsh tool instead: it is the native shell for this platform and remains available'
          + ' whenever win_bash cannot serve a call.',
        )
      }
      const timeoutMs = clampTimeout(args.timeoutMs, config.timeoutMs)

      // Remote POSIX execution hosts enforce their own sandbox policy, unlike the Windows MSYS2 payload.
      if (exec.host !== undefined) {
        const workdir = args.workdir === undefined || args.workdir === '' ? undefined : args.workdir
        if (args.run_in_background === true) {
          if (!config.enableRunInBackground) {
            throw new Error(
              'win_bash: run_in_background is disabled for this deployment (enableRunInBackground: false),'
              + ' so this call was not started.',
            )
          }
          const registry = readJobRegistry(ctx)
          if (registry === undefined) {
            throw new Error(
              'BACKGROUND_UNAVAILABLE: this deployment composes no background job registry (ctx.jobs), so win_bash cannot'
              + ' register a background command. This call was not run in the foreground instead. Run it without'
              + ' run_in_background, or start it in the background with the host pwsh tool, which is the native shell for'
              + ' this platform and stays available whenever win_bash cannot serve a call.',
            )
          }
          const jobId = remote.startBackground({
            jobs: registry,
            owner: agent.id,
            target: exec.host,
            command: args.command,
            workdir,
            maxStdoutBytes: BACKGROUND_STDOUT_BYTES,
            maxStderrBytes: BACKGROUND_STDERR_BYTES,
            policy,
          })
          return { stdout: '', stderr: '', exitCode: 0, jobId }
        }
        return await remote.runForeground({
          target: exec.host,
          signal: exec.signal,
          command: args.command,
          workdir,
          timeoutMs,
          maxStdoutBytes: config.maxStdoutBytes,
          maxStderrBytes: config.maxStderrBytes,
          policy,
        })
      }

      const cwd = sessionCwd(agent)
      if (cwd === undefined) {
        throw new Error('win_bash needs a calling session with a working directory.')
      }
      // Refuse before spawning or registering anything.
      assertUnconfined(policy)
      const command = args.workdir === undefined || args.workdir === ''
        ? args.command
        : 'cd -- ' + shellQuote(normalizeWorkdir(args.workdir)) + (args.run_in_background === true ? ' || exit $?\n' : ' || return $?\n') + args.command

      // Refuse before foreground fallback, which would block for the command lifetime and die with the session shell.
      if (args.run_in_background === true) {
        if (!config.enableRunInBackground) {
          throw new Error(
            'win_bash: run_in_background is disabled for this deployment (enableRunInBackground: false),'
            + ' so this call was not started.',
          )
        }
        const registry = readJobRegistry(ctx)
        if (registry === undefined) {
          throw new Error(
            'BACKGROUND_UNAVAILABLE: this deployment composes no background job registry (ctx.jobs), so win_bash cannot'
            + ' register a background command. This call was not run in the foreground instead. Run it without'
            + ' run_in_background, or start it in the background with the host pwsh tool, which is the native shell for'
            + ' this platform and stays available whenever win_bash cannot serve a call.',
          )
        }
        const temp = shellTempDir()
        let jobId: string
        try {
          jobId = startBackgroundJob({
            subprocess: ctx.subprocess,
            jobs: registry,
            owner: agent.id,
            script: command,
            argv: shellArgv(runtime),
            cwd,
            env: shellEnvironment(runtime, temp),
            temp,
            label: args.command,
            stdoutBytes: BACKGROUND_STDOUT_BYTES,
            stderrBytes: BACKGROUND_STDERR_BYTES,
            ...(options.createJob === undefined ? {} : { createJob: options.createJob }),
          })
        } catch (error) {
          await removeShellTempDir(temp)
          throw error
        }
        return { stdout: '', stderr: '', exitCode: 0, jobId }
      }

      const result = await shells.run(agent, runtime, cwd, command, {
        stdoutBytes: config.maxStdoutBytes,
        stderrBytes: config.maxStderrBytes,
        timeoutMs,
        signal: exec.signal,
      })
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
        stdoutLostHead: result.stdoutLostHead,
        stderrLostHead: result.stderrLostHead,
        frameOverflow: result.frameOverflow,
        ...(result.stdoutSpillPath === undefined ? {} : { stdoutSpillPath: result.stdoutSpillPath }),
        ...(result.stderrSpillPath === undefined ? {} : { stderrSpillPath: result.stderrSpillPath }),
      }
    },
    presentCall: (args) => args.run_in_background === true
      ? {
          card: 'generic' as const,
          title: args.command,
          kind: 'execute' as const,
          rawInput: args.command,
          content: [{ type: 'text' as const, text: 'background command (win_bash)' }],
        }
      : {
          card: 'terminal' as const,
          title: args.command,
          description: 'persistent bash (win_bash)',
        },
  })
}
