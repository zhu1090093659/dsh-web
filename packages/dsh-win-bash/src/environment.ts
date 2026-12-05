/**
 * Remote execution environment forwarding for `win_bash` (DSH 0.2.3-alpha.4+).
 *
 * When a call carries `exec.environment`, `win_bash` forwards the command to
 * the host's optional `environments` registry (`ctx.environments`) as a
 * self-contained daemon function invoking `/usr/bin/env bash -c <command>`.
 * Unlike the local Windows MSYS2 persistent shell (which runs only under
 * `danger-full-access` due to `NtCreateDirectoryObject 0xC0000022`), remote
 * POSIX environments enforce the resolved session sandbox policy (`read-only`,
 * `workspace-write`, or `danger-full-access`) through `remoteSandboxPolicy`.
 * Each remote call runs an ephemeral `bash -c` invocation (matching upstream
 * `@deepseek-ai/dsh-tool-bash/environment`).
 *
 * SHAPE, NOT IMPORT: consumes `ctx.environments` structurally (the same leaf
 * discipline as `./background.ts`), requiring no runtime dependency on
 * `@deepseek-ai/dsh-environment` or `zod`.
 * @module @linxin666/dsh-win-bash/environment
 */

import type { Context } from '@deepseek-ai/cordis'
import { remoteSandboxPolicy, type SandboxExecutionPolicy, type SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { EnvironmentUnavailableError, ToolArgsError, type ToolEnvironmentTarget } from '@deepseek-ai/dsh-tools'
import { BACKGROUND_JOB_KIND, type JobHandleLike, type JobHooksLike, type JobOutcomeLike, type JobRegistryLike } from './background.ts'
import { TIMEOUT_EXIT_CODE } from './shell.ts'

/** Environment error code emitted when cancellation confirmed every remote process stopped. */
const ENVIRONMENT_RUN_STOPPED = 'ENVIRONMENT_RUN_STOPPED'
/** Environment error code emitted when the connection dropped before the daemon answered. */
const ENVIRONMENT_OUTCOME_UNKNOWN = 'ENVIRONMENT_OUTCOME_UNKNOWN'
/** Exit code used when a remote process ended by signal without a numeric exit code. */
const SIGNAL_EXIT_CODE = 128

const SANDBOX_MODES: ReadonlySet<string> = new Set(['read-only', 'workspace-write', 'danger-full-access'])

/** Request object structured-cloned to the remote daemon function. */
export interface RemoteBashRequest {
  readonly command: string
  readonly cwd: string | undefined
  readonly workdir: string | undefined
  readonly maxStdoutBytes: number
  readonly maxStderrBytes: number
}

/** Captured stream tail from the remote daemon. */
export interface RemoteStreamCapture {
  readonly text: string
  readonly truncated: boolean
}

/** Optional sandbox report returned by the remote daemon. */
export interface RemoteSandboxReport {
  readonly mode: SandboxMode
  readonly enforcement?: 'full' | 'none'
  readonly denied: boolean
}

/** Discriminated outcome returned by {@link remoteEnvironmentBash}. */
export type RemoteBashOutcome =
  | {
      readonly kind: 'exited'
      readonly cwd: string
      readonly exitCode: number | null
      readonly signal: string | null
      readonly stdout: RemoteStreamCapture
      readonly stderr: RemoteStreamCapture
      readonly sandbox?: RemoteSandboxReport
    }
  | { readonly kind: 'workdir'; readonly cwd: string }
  | { readonly kind: 'platform'; readonly platform: string }

/** Minimal daemon-side `env` surface provided by `@deepseek-ai/dsh-environment`. */
export interface RemoteEnvironmentContextLike {
  readonly platform: string
  readonly cwd: string
  readonly limits: { readonly maxMessageBytes: number }
  readonly path: { resolve(base: string, target: string): string }
  readonly fs: { stat(path: string): Promise<{ isDirectory(): boolean }> }
  exec(
    argv: readonly string[],
    options: { readonly cwd: string },
  ): Promise<{
    readonly exitCode: number | null
    readonly signal: string | null
    readonly stdout: string
    readonly stderr: string
    readonly stdoutTruncated: boolean
    readonly stderrTruncated: boolean
    readonly sandbox?: RemoteSandboxReport
  }>
}

/** Structural result parser compatible with `EnvironmentRegistry.define`'s `safeParse` contract. */
export interface ResultValidatorLike<T> {
  safeParse(value: unknown): { readonly success: true; readonly data: T } | { readonly success: false; readonly error: { readonly message: string } }
}

/** Runner returned by `EnvironmentRegistry.define`. */
export type EnvironmentRunnerLike<A, T> = (
  handle: unknown,
  args: A,
  options: { readonly signal: AbortSignal; readonly awaitStop?: boolean; readonly sandbox?: unknown },
) => Promise<T>

/** Structural face of the optional `environments` host service (`EnvironmentRegistry`). */
export interface EnvironmentRegistryLike {
  handle(value: string): unknown
  capabilities(handle: unknown, options: { readonly signal: AbortSignal }): Promise<{ readonly cwd: string }>
  define<A, T>(
    fn: (request: A, env: RemoteEnvironmentContextLike) => Promise<T>,
    options: { readonly result: ResultValidatorLike<T> },
  ): EnvironmentRunnerLike<A, T>
}

/** Foreground return payload matching `win_bash`'s canonical output schema. */
export interface RemoteForegroundResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
  readonly stdoutLostHead: boolean
  readonly stderrLostHead: boolean
  readonly frameOverflow: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseStream(value: unknown, label: string): RemoteStreamCapture | string {
  if (!isRecord(value)) return `${label} must be an object`
  if (typeof value.text !== 'string') return `${label}.text must be a string`
  if (typeof value.truncated !== 'boolean') return `${label}.truncated must be a boolean`
  return { text: value.text, truncated: value.truncated }
}

function parseSandbox(value: unknown): RemoteSandboxReport | undefined | string {
  if (value === undefined) return undefined
  if (!isRecord(value)) return 'sandbox must be an object'
  if (typeof value.mode !== 'string' || !SANDBOX_MODES.has(value.mode)) return 'sandbox.mode is invalid'
  if (typeof value.denied !== 'boolean') return 'sandbox.denied must be a boolean'
  if (value.enforcement !== undefined && value.enforcement !== 'full' && value.enforcement !== 'none') {
    return 'sandbox.enforcement is invalid'
  }
  return {
    mode: value.mode as SandboxMode,
    denied: value.denied,
    ...(value.enforcement === undefined ? {} : { enforcement: value.enforcement }),
  }
}

/** Validate a raw structured-cloned reply returned from a remote environment daemon. */
export const remoteBashOutcomeValidator: ResultValidatorLike<RemoteBashOutcome> = {
  safeParse(value: unknown) {
    if (!isRecord(value) || typeof value.kind !== 'string') {
      return { success: false, error: { message: 'outcome must be a tagged object' } }
    }
    if (value.kind === 'workdir') {
      if (typeof value.cwd !== 'string') return { success: false, error: { message: 'workdir.cwd must be a string' } }
      return { success: true, data: { kind: 'workdir', cwd: value.cwd } }
    }
    if (value.kind === 'platform') {
      if (typeof value.platform !== 'string') return { success: false, error: { message: 'platform.platform must be a string' } }
      return { success: true, data: { kind: 'platform', platform: value.platform } }
    }
    if (value.kind === 'exited') {
      if (typeof value.cwd !== 'string') return { success: false, error: { message: 'exited.cwd must be a string' } }
      if (value.exitCode !== null && (typeof value.exitCode !== 'number' || !Number.isInteger(value.exitCode))) {
        return { success: false, error: { message: 'exited.exitCode must be an integer or null' } }
      }
      if (value.signal !== null && typeof value.signal !== 'string') {
        return { success: false, error: { message: 'exited.signal must be a string or null' } }
      }
      const stdout = parseStream(value.stdout, 'stdout')
      if (typeof stdout === 'string') return { success: false, error: { message: stdout } }
      const stderr = parseStream(value.stderr, 'stderr')
      if (typeof stderr === 'string') return { success: false, error: { message: stderr } }
      const sandbox = parseSandbox(value.sandbox)
      if (typeof sandbox === 'string') return { success: false, error: { message: sandbox } }
      return {
        success: true,
        data: {
          kind: 'exited',
          cwd: value.cwd,
          exitCode: value.exitCode,
          signal: value.signal,
          stdout,
          stderr,
          ...(sandbox === undefined ? {} : { sandbox }),
        },
      }
    }
    return { success: false, error: { message: `unknown outcome kind: ${value.kind}` } }
  },
}

/**
 * Daemon-side command function sent via `fn.toString()`.
 * Must remain strictly self-contained: no module-scope closures or helper imports.
 */
export async function remoteEnvironmentBash(
  request: RemoteBashRequest,
  env: RemoteEnvironmentContextLike,
): Promise<RemoteBashOutcome> {
  if (env.platform === 'win32') return { kind: 'platform', platform: env.platform }
  const base = request.cwd === undefined ? env.cwd : request.cwd
  const cwd = request.workdir === undefined || request.workdir === ''
    ? base
    : env.path.resolve(base, request.workdir)
  let directory = false
  try {
    directory = (await env.fs.stat(cwd)).isDirectory()
  } catch {
    // Missing or unreadable directory is reported cleanly below.
  }
  if (!directory) return { kind: 'workdir', cwd }
  const maxPerStream = Math.max(0, Math.floor((env.limits.maxMessageBytes - 4096 - 2 * cwd.length) / 4))
  const stdoutBudget = Math.max(0, Math.min(request.maxStdoutBytes, maxPerStream))
  const stderrBudget = Math.max(0, Math.min(request.maxStderrBytes, maxPerStream))
  const tail = (text: string, discarded: boolean, budget: number): RemoteStreamCapture => {
    const bytes = Buffer.from(text, 'utf8')
    if (bytes.length <= budget) return { text, truncated: discarded }
    let start = bytes.length - budget
    while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start += 1
    return { text: bytes.subarray(start).toString('utf8'), truncated: true }
  }
  const result = await env.exec(['/usr/bin/env', 'bash', '-c', request.command], { cwd })
  const out: {
    kind: 'exited'
    cwd: string
    exitCode: number | null
    signal: string | null
    stdout: RemoteStreamCapture
    stderr: RemoteStreamCapture
    sandbox?: RemoteSandboxReport
  } = {
    kind: 'exited',
    cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: tail(result.stdout, result.stdoutTruncated, stdoutBudget),
    stderr: tail(result.stderr, result.stderrTruncated, stderrBudget),
  }
  if (result.sandbox !== undefined) out.sandbox = result.sandbox
  return out
}

function readEnvironmentRegistry(ctx: Context): EnvironmentRegistryLike | undefined {
  let candidate: unknown
  try {
    candidate = (ctx as unknown as { get(key: string): unknown }).get('environments')
  } catch {
    return undefined
  }
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const reg = candidate as Partial<EnvironmentRegistryLike>
  if (typeof reg.handle !== 'function' || typeof reg.capabilities !== 'function' || typeof reg.define !== 'function') {
    return undefined
  }
  return reg as EnvironmentRegistryLike
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function refusalError(outcome: Exclude<RemoteBashOutcome, { kind: 'exited' }>, environmentId: string): Error {
  if (outcome.kind === 'workdir') {
    return new ToolArgsError([`workdir "${outcome.cwd}" is not a directory in environment "${environmentId}"`])
  }
  const err = new Error(
    `REMOTE_SHELL_UNSUPPORTED: win_bash forwards remote calls only to POSIX environments; environment "${environmentId}" runs on ${outcome.platform}.`,
  )
  ;(err as { code?: string }).code = 'REMOTE_SHELL_UNSUPPORTED'
  return err
}

function formatExitedStderr(stderr: string, exitCode: number | null, signal: string | null): string {
  if (exitCode !== null || signal === null) return stderr
  const note = `[terminated by signal ${signal}]`
  return stderr === '' ? note : `${stderr}\n${note}`
}

/** Remote runner bound to one plugin context's optional `environments` registry. */
export interface RemoteWinBashRunner {
  runForeground(input: {
    readonly target: ToolEnvironmentTarget
    readonly signal: AbortSignal
    readonly command: string
    readonly workdir: string | undefined
    readonly timeoutMs: number
    readonly maxStdoutBytes: number
    readonly maxStderrBytes: number
    readonly policy: SandboxExecutionPolicy
  }): Promise<RemoteForegroundResult>

  startBackground(input: {
    readonly jobs: JobRegistryLike
    readonly owner: string | undefined
    readonly target: ToolEnvironmentTarget
    readonly command: string
    readonly workdir: string | undefined
    readonly maxStdoutBytes: number
    readonly maxStderrBytes: number
    readonly policy: SandboxExecutionPolicy
  }): string
}

/**
 * Create the optional `ctx.environments` forwarding runner for `win_bash`.
 * Tracks registry load/unload through `ctx.inject(['environments'], ...)` when
 * available, and falls back to lazy `ctx.get('environments')` lookup keyed per
 * registry instance so synchronous host stubs work without waiting a microtask.
 */
export function createRemoteWinBashRunner(ctx: Context): RemoteWinBashRunner {
  const runners = new WeakMap<EnvironmentRegistryLike, EnvironmentRunnerLike<RemoteBashRequest, RemoteBashOutcome>>()
  let activeRegistry: EnvironmentRegistryLike | undefined

  const defineFor = (registry: EnvironmentRegistryLike): {
    registry: EnvironmentRegistryLike
    run: EnvironmentRunnerLike<RemoteBashRequest, RemoteBashOutcome>
  } => {
    let run = runners.get(registry)
    if (run === undefined) {
      run = registry.define(remoteEnvironmentBash, { result: remoteBashOutcomeValidator })
      runners.set(registry, run)
    }
    return { registry, run }
  }

  const injectFn = (ctx as unknown as { inject?: (deps: readonly string[], cb: (scope: Context) => void) => unknown }).inject
  if (typeof injectFn === 'function') {
    injectFn.call(ctx, ['environments'], (scoped) => {
      const reg = readEnvironmentRegistry(scoped)
      if (reg === undefined) return
      defineFor(reg)
      activeRegistry = reg
      scoped.effect(() => () => {
        if (activeRegistry === reg) activeRegistry = undefined
      }, 'dsh-win-bash: remote environment runner')
    })
  }

  const resolve = (target: ToolEnvironmentTarget) => {
    const registry = activeRegistry ?? readEnvironmentRegistry(ctx)
    if (registry === undefined) throw new EnvironmentUnavailableError(target.id)
    return defineFor(registry)
  }

  const invoke = async (
    target: ToolEnvironmentTarget,
    signal: AbortSignal,
    request: RemoteBashRequest,
    policy: SandboxExecutionPolicy,
    awaitStop: boolean,
  ): Promise<RemoteBashOutcome> => {
    const { registry, run } = resolve(target)
    const handle = registry.handle(target.id)
    const sandbox = await remoteSandboxPolicy(
      policy,
      target.cwd,
      async () => (await registry.capabilities(handle, { signal })).cwd,
    )
    return run(handle, request, {
      signal,
      awaitStop,
      ...(sandbox === undefined ? {} : { sandbox }),
    })
  }

  return {
    async runForeground(input): Promise<RemoteForegroundResult> {
      const timeout = new AbortController()
      const timer = setTimeout(() => {
        timeout.abort(new Error(`timed out after ${input.timeoutMs}ms`))
      }, input.timeoutMs)
      let outcome: RemoteBashOutcome
      try {
        outcome = await invoke(
          input.target,
          AbortSignal.any([input.signal, timeout.signal]),
          {
            command: input.command,
            cwd: input.target.cwd,
            workdir: input.workdir,
            maxStdoutBytes: input.maxStdoutBytes,
            maxStderrBytes: input.maxStderrBytes,
          },
          input.policy,
          false,
        )
      } catch (error) {
        if (input.signal.aborted || !timeout.signal.aborted) throw error
        return {
          stdout: '',
          stderr: `[timed out after ${input.timeoutMs}ms in remote environment "${input.target.id}"]`,
          exitCode: TIMEOUT_EXIT_CODE,
          stdoutTruncated: true,
          stderrTruncated: false,
          stdoutLostHead: true,
          stderrLostHead: false,
          frameOverflow: false,
        }
      } finally {
        clearTimeout(timer)
      }
      if (outcome.kind !== 'exited') throw refusalError(outcome, input.target.id)
      const exitCode = outcome.exitCode ?? SIGNAL_EXIT_CODE
      return {
        stdout: outcome.stdout.text,
        stderr: formatExitedStderr(outcome.stderr.text, outcome.exitCode, outcome.signal),
        exitCode,
        stdoutTruncated: outcome.stdout.truncated,
        stderrTruncated: outcome.stderr.truncated,
        stdoutLostHead: outcome.stdout.truncated,
        stderrLostHead: outcome.stderr.truncated,
        frameOverflow: false,
      }
    },

    startBackground(input): string {
      return input.jobs.start({
        kind: BACKGROUND_JOB_KIND,
        label: input.command,
        ...(input.owner === undefined ? {} : { owner: input.owner }),
        run: (job: JobHandleLike): JobHooksLike => {
          // Resolve synchronously inside start() so an absent registry leaves no orphan job behind.
          const { registry, run } = resolve(input.target)
          const controller = new AbortController()
          const done: Promise<JobOutcomeLike> = (async () => {
            let outcome: RemoteBashOutcome
            try {
              const handle = registry.handle(input.target.id)
              const sandbox = await remoteSandboxPolicy(
                input.policy,
                input.target.cwd,
                async () => (await registry.capabilities(handle, { signal: controller.signal })).cwd,
              )
              outcome = await run(
                handle,
                {
                  command: input.command,
                  cwd: input.target.cwd,
                  workdir: input.workdir,
                  maxStdoutBytes: input.maxStdoutBytes,
                  maxStderrBytes: input.maxStderrBytes,
                },
                {
                  signal: controller.signal,
                  awaitStop: true,
                  ...(sandbox === undefined ? {} : { sandbox }),
                },
              )
            } catch (error) {
              const code = errorCodeOf(error)
              if (code === ENVIRONMENT_RUN_STOPPED || (controller.signal.aborted && error === controller.signal.reason)) {
                return { status: 'killed', detail: `stopped in environment "${input.target.id}"` }
              }
              const message = errorMessageOf(error)
              if (code === ENVIRONMENT_OUTCOME_UNKNOWN) {
                const when = controller.signal.aborted
                  ? 'before it confirmed that the command stopped'
                  : 'before the command finished'
                return {
                  status: 'failed',
                  detail: `the connection to environment "${input.target.id}" ended ${when}, so whether the command still runs there is unknown: ${message}`,
                }
              }
              return { status: 'failed', detail: message }
            }
            if (outcome.kind !== 'exited') {
              return { status: 'failed', detail: refusalError(outcome, input.target.id).message }
            }
            if (outcome.stdout.text !== '' || outcome.stdout.truncated) {
              job.append(outcome.stdout.text, {
                channel: 'stdout',
                ...(outcome.stdout.truncated ? { gapBefore: true as const } : {}),
              })
            }
            if (outcome.stderr.text !== '' || outcome.stderr.truncated) {
              job.append(outcome.stderr.text, {
                channel: 'stderr',
                ...(outcome.stderr.truncated ? { gapBefore: true as const } : {}),
              })
            }
            if (outcome.exitCode === null) {
              return {
                status: 'killed',
                detail: outcome.signal === null
                  ? `stopped in environment "${input.target.id}"`
                  : `terminated by signal ${outcome.signal}`,
              }
            }
            return outcome.exitCode === 0
              ? { status: 'completed' }
              : { status: 'completed', detail: `exit code ${outcome.exitCode}` }
          })()
          return {
            cancel: () => {
              if (!controller.signal.aborted) {
                controller.abort(new Error('the background job was stopped'))
              }
            },
            done,
          }
        },
      })
    },
  }
}
