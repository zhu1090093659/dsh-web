/**
 * Background work needs its own managed process because disposing the session shell's range kills every child started with `&`.
 * The optional job registry is consumed structurally; its pull sources bound output, so this module never buffers streams itself.
 */

import { randomUUID } from 'node:crypto'
import type { SubprocessHandle, SubprocessOutcome, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { HANDSHAKE_COMMAND, HANDSHAKE_POLL_MS, HANDSHAKE_TIMEOUT_MS, parseHandshakeOutput } from './handshake.ts'
import { buildFrame, markerFor, parseFrame } from './protocol.ts'
import { DEFAULT_SPILL_BYTES, GRACE_MS, SHELL_STDERR_CAPTURE_BYTES, removeShellTempDir } from './shell.ts'
import { createStrictJob, type ManagedJob, type ManagedJobFactory } from './win32-job.ts'

/** Namespace registry ids so win_bash jobs cannot collide with host bash jobs. */
export const BACKGROUND_JOB_KIND = 'win-bash'

export interface JobSourceReadLike {
  readonly text: string
  readonly nextOffset: number
  readonly lossy: boolean
  readonly spillPath?: string
}

export interface JobOutputSourceLike {
  readonly channel?: 'stdout' | 'stderr'
  read(fromByte: number): JobSourceReadLike
}

export interface JobOutcomeLike {
  readonly status: 'completed' | 'killed' | 'failed'
  readonly detail?: string
}

export interface JobHandleLike {
  readonly id: string
  append(text: string, options?: { readonly channel?: 'stdout' | 'stderr' | 'log', readonly gapBefore?: true }): void
}

export interface JobHooksLike {
  cancel(reason?: string): void
  readonly done: Promise<JobOutcomeLike>
}

export interface JobSpecLike {
  kind: string
  label: string
  owner?: string
  output?: readonly JobOutputSourceLike[]
  run(job: JobHandleLike): JobHooksLike
}

export interface JobRegistryLike {
  start(spec: JobSpecLike): string
}

/** argv and env come from the pinned foreground shell contract; background execution never resolves bash through PATH. */
export interface BackgroundCommand {
  readonly subprocess: SubprocessRuntime
  readonly jobs: JobRegistryLike
  readonly owner?: string
  readonly script: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  /** Reclaimed after process exit, cancellation, or a starter that never spawned. */
  readonly temp?: string
  readonly label: string
  readonly stdoutBytes: number
  readonly stderrBytes: number
  /** Builds the nested Job that blocks MSYS breakaway; injectable for tests. */
  readonly createJob?: ManagedJobFactory
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A nonzero command exit is completed; killed is reserved for processes this tool terminated. */
export function processOutcome(
  outcome: { exitCode: number | null, signal: NodeJS.Signals | null } | undefined,
  failedBeforeStart: string | undefined,
  terminated: boolean,
): JobOutcomeLike {
  if (failedBeforeStart !== undefined) return { status: 'failed', detail: failedBeforeStart }
  if (terminated) {
    return {
      status: 'killed',
      detail: outcome?.signal != null ? 'signal: ' + outcome.signal : 'terminated before exit',
    }
  }
  return { status: 'completed', detail: 'exit code: ' + (outcome?.exitCode ?? 0).toString() }
}

/** Spawn inside the starter so registry admission failure leaves no process to clean up. */
export function startBackgroundJob(command: BackgroundCommand): string {
  let process: SubprocessHandle | undefined
  let job: ManagedJob | undefined
  let failedBeforeStart: string | undefined
  let terminated = false
  let stdoutReady = false
  let stdoutBase = 0

  const releaseJob = (): void => {
    const owned = job
    job = undefined
    try {
      owned?.close()
    } catch {
    }
  }

  const source = (channel: 'stdout' | 'stderr'): JobOutputSourceLike => ({
    channel,
    read: (fromByte) => {
      const reader = process?.collected[channel]
      // The registry may read a source before the starter publishes the process handle.
      if (reader === undefined) return { text: '', nextOffset: fromByte, lossy: false }
      if (channel === 'stdout') {
        // The handshake frame precedes the command output and must never reach the job log.
        if (!stdoutReady) return { text: '', nextOffset: fromByte, lossy: false }
        const read = reader.readFrom(stdoutBase + fromByte)
        return { ...read, nextOffset: read.nextOffset - stdoutBase }
      }
      return reader.readFrom(fromByte)
    },
  })

  return command.jobs.start({
    kind: BACKGROUND_JOB_KIND,
    label: command.label,
    ...(command.owner === undefined ? {} : { owner: command.owner }),
    output: [source('stdout'), source('stderr')],
    run: () => {
      const createJob = command.createJob ?? createStrictJob
      try {
        job = createJob()
        process = command.subprocess.spawn({
          argv: [...command.argv],
          cwd: command.cwd,
          // The script waits for the containment handshake, so stdin stays open until the Job owns bash.
          stdio: {
            stdin: 'pipe',
            stdout: { maxBytes: command.stdoutBytes, spill: { maxBytes: DEFAULT_SPILL_BYTES } },
            stderr: { maxBytes: command.stderrBytes, spill: { maxBytes: DEFAULT_SPILL_BYTES } },
          },
          graceMs: GRACE_MS,
          env: command.env,
        })
      } catch (error) {
        failedBeforeStart = messageOf(error)
        releaseJob()
      }
      const spawned = process
      const owned = job
      let directSettled = false
      const direct: Promise<DirectResult> = spawned === undefined
        ? Promise.resolve({})
        : spawned.done.then(
            (outcome): DirectResult => ({ outcome }),
            (error: unknown): DirectResult => ({ error }),
          )
      const tracked = direct.then((result) => {
        directSettled = true
        return result
      })
      const startup = spawned === undefined || owned === undefined
        ? Promise.resolve()
        : backgroundStartup(spawned, owned, command, {
            cancelled: () => terminated,
            exited: () => directSettled,
          }).then(
            (base) => {
              stdoutBase = base
              stdoutReady = true
            },
            (error: unknown) => {
              if (!terminated && failedBeforeStart === undefined) failedBeforeStart = messageOf(error)
              try {
                spawned.terminate()
              } catch {
              }
              releaseJob()
            },
          )
      // Reclaim on every ending; a failure is left for the next orphan sweep.
      const done: Promise<JobOutcomeLike> = Promise.all([tracked, startup]).then(async ([result]) => {
        if (result.error !== undefined && !terminated && failedBeforeStart === undefined) {
          failedBeforeStart = messageOf(result.error)
        }
        // The direct shell is gone; closing the Job terminates descendants that would keep the range busy.
        releaseJob()
        if (spawned !== undefined) {
          try {
            await spawned.waitForExit()
          } catch {
          }
        }
        if (command.temp !== undefined) await removeShellTempDir(command.temp)
        return processOutcome(result.outcome, failedBeforeStart, terminated)
      })
      return {
        cancel: () => {
          if (terminated) return
          terminated = true
          try {
            process?.terminate()
          } catch {
          }
          releaseJob()
        },
        done,
      }
    },
  })
}

interface DirectResult {
  readonly outcome?: SubprocessOutcome
  readonly error?: unknown
}

interface BackgroundStartupState {
  readonly cancelled: () => boolean
  readonly exited: () => boolean
}

/** The handshake must succeed and the nested Job must own bash before the model's script is written. */
async function backgroundStartup(
  process: SubprocessHandle,
  job: ManagedJob,
  command: BackgroundCommand,
  state: BackgroundStartupState,
): Promise<number> {
  const stdin = process.stdin
  if (stdin === undefined) throw new Error('the background bash process has no writable stdin')
  const stdout = process.collected.stdout
  if (stdout === undefined) throw new Error('the background bash process has no stdout reader')
  const marker = markerFor(randomUUID())
  stdin.write(buildFrame(HANDSHAKE_COMMAND, marker))
  const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS
  for (;;) {
    if (state.cancelled()) throw new Error('the background job was cancelled before the shell finished starting')
    if (state.exited()) throw new Error('the background bash process exited before its startup handshake completed')
    const read = stdout.readFrom(0)
    const outcome = parseFrame(read.text, marker, true)
    if (outcome !== undefined) {
      const facts = parseHandshakeOutput(outcome.stdout)
      if (outcome.exitCode !== 0 || facts === undefined) {
        throw new Error(
          'the background bash process did not report a version and Windows PID (exit ' + outcome.exitCode.toString() + ')',
        )
      }
      job.assign(facts.winpid)
      // Only after containment may the requested script enter stdin.
      stdin.end(command.script)
      return read.nextOffset
    }
    if (Date.now() > deadline) throw new Error('the background bash process did not answer its startup handshake in time')
    await new Promise<void>(resolve => { setTimeout(resolve, HANDSHAKE_POLL_MS) })
  }
}

export const BACKGROUND_STDOUT_BYTES = 4 * 1024 * 1024

export const BACKGROUND_STDERR_BYTES = SHELL_STDERR_CAPTURE_BYTES
