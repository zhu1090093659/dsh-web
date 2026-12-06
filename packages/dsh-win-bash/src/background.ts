/**
 * Background work needs its own managed process because disposing the session shell's range kills every child started with `&`.
 * The optional job registry is consumed structurally; its pull sources bound output, so this module never buffers streams itself.
 */

import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { DEFAULT_SPILL_BYTES, GRACE_MS, SHELL_STDERR_CAPTURE_BYTES, removeShellTempDir } from './shell.ts'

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
  let failedBeforeStart: string | undefined
  let terminated = false

  const source = (channel: 'stdout' | 'stderr'): JobOutputSourceLike => ({
    channel,
    read: (fromByte) => {
      const reader = process?.collected[channel]
      // The registry may read a source before the starter publishes the process handle.
      if (reader === undefined) return { text: '', nextOffset: fromByte, lossy: false }
      return reader.readFrom(fromByte)
    },
  })

  return command.jobs.start({
    kind: BACKGROUND_JOB_KIND,
    label: command.label,
    ...(command.owner === undefined ? {} : { owner: command.owner }),
    output: [source('stdout'), source('stderr')],
    run: () => {
      try {
        process = command.subprocess.spawn({
          argv: [...command.argv],
          cwd: command.cwd,
          // Write one command to stdin and close it; process exit is the job boundary, so no frame protocol is needed.
          stdio: {
            stdin: { data: command.script },
            stdout: { maxBytes: command.stdoutBytes, spill: { maxBytes: DEFAULT_SPILL_BYTES } },
            stderr: { maxBytes: command.stderrBytes, spill: { maxBytes: DEFAULT_SPILL_BYTES } },
          },
          graceMs: GRACE_MS,
          env: command.env,
        })
      } catch (error) {
        failedBeforeStart = messageOf(error)
      }
      const spawned = process
      const settled: Promise<JobOutcomeLike> = spawned === undefined
        ? Promise.resolve(processOutcome(undefined, failedBeforeStart, false))
        : spawned.done.then(
            async (outcome) => {
              // Wait for the managed range so descendants cannot outlive a settled job; contain observer failures.
              try {
                await spawned.waitForExit()
              } catch {
              }
              return processOutcome(outcome, undefined, terminated)
            },
            (error: unknown) => {
              failedBeforeStart = messageOf(error)
              return processOutcome(undefined, failedBeforeStart, false)
            },
          )
      // Reclaim on every ending; a failure is left for the next orphan sweep.
      const done: Promise<JobOutcomeLike> = settled.then(async (outcome) => {
        if (command.temp !== undefined) await removeShellTempDir(command.temp)
        return outcome
      })
      return {
        cancel: () => {
          if (terminated) return
          terminated = true
          process?.terminate()
        },
        done,
      }
    },
  })
}

export const BACKGROUND_STDOUT_BYTES = 4 * 1024 * 1024

export const BACKGROUND_STDERR_BYTES = SHELL_STDERR_CAPTURE_BYTES
