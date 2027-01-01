import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { AgentsError } from '../core/errors.ts'
import {
  FORMATION_DEFAULT_TIMEOUT_MS,
  gateSquadObjectives,
  objectiveDirReason,
  type SquadObjective,
} from '../core/formation.ts'

export const OBJECTIVE_OUTPUT_TAIL_MAX = 8_000
const KILL_SETTLE_GRACE_MS = 2_000

export interface ObjectiveCommandResult {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly output: string
}

export type ObjectiveCommandRunner = (input: {
  readonly command: string
  readonly cwd: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}) => Promise<ObjectiveCommandResult>

export interface ObjectiveRun {
  readonly command: string
  readonly dir?: string
  readonly cwd: string
  readonly ok: boolean
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly durationMs: number
  readonly tail: string
}

function appendTail(current: string, chunk: string): string {
  const next = current + chunk
  return next.length <= OBJECTIVE_OUTPUT_TAIL_MAX ? next : next.slice(next.length - OBJECTIVE_OUTPUT_TAIL_MAX)
}

export function createShellObjectiveRunner(): ObjectiveCommandRunner {
  return ({ command, cwd, timeoutMs, signal }) => new Promise<ObjectiveCommandResult>((resolvePromise) => {
    const isPosix = process.platform !== 'win32'
    let child
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        detached: isPosix,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolvePromise({ exitCode: null, timedOut: false, output: error instanceof Error ? error.message : String(error) })
      return
    }
    let output = ''
    let timedOut = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
    }
    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimers()
      signal?.removeEventListener('abort', onAbort)
      resolvePromise({ exitCode, timedOut, output })
    }
    const killTree = (): void => {
      if (settled || graceTimer !== undefined) return
      clearTimeout(timer)
      const killShell = (): void => {
        try { child.kill('SIGKILL') } catch { /* Already exited. */ }
      }
      graceTimer = setTimeout(() => { killShell(); finish(null) }, KILL_SETTLE_GRACE_MS)
      graceTimer.unref?.()
      if (child.pid !== undefined && isPosix) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* Process group already gone. */ }
      } else if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        // taskkill needs the shell PID alive to discover its descendants.
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            stdio: 'ignore', windowsHide: true, timeout: KILL_SETTLE_GRACE_MS,
          })
          killer.once('error', killShell)
          killer.once('exit', (code) => { if (code !== 0) killShell() })
          return
        } catch { /* Fall back to the shell handle. */ }
      }
      killShell()
    }
    const onAbort = (): void => {
      killTree()
    }

    child.stdout?.on('data', (chunk: Buffer | string) => { output = appendTail(output, String(chunk)) })
    child.stderr?.on('data', (chunk: Buffer | string) => { output = appendTail(output, String(chunk)) })
    child.on('error', (error) => {
      output = appendTail(output, (output === '' ? '' : '\n') + (error instanceof Error ? error.message : String(error)))
      finish(null)
    })
    child.on('close', (code) => { finish(graceTimer === undefined ? code : null) })

    timer = setTimeout(() => {
      timedOut = true
      killTree()
      if (isPosix) finish(null)
    }, timeoutMs)
    timer.unref?.()

    if (signal !== undefined) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function insideRoot(rootReal: string, candidate: string): boolean {
  return candidate === rootReal || candidate.startsWith(rootReal + sep)
}

export async function runObjectivesForDebrief(
  objectives: readonly SquadObjective[],
  options: {
    readonly workspaceRoot: string
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly runner?: ObjectiveCommandRunner
    readonly now?: () => number
  },
): Promise<ObjectiveRun[]> {
  if (Array.isArray(objectives)) {
    for (const raw of objectives) {
      if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && 'dir' in raw) {
        const dirReason = objectiveDirReason((raw as { dir?: unknown }).dir)
        if (dirReason !== undefined) throw new AgentsError('objective-outside-workspace', dirReason)
      }
    }
  }
  const gated = gateSquadObjectives(objectives)
  if ('reason' in gated) throw new AgentsError('invalid-request', gated.reason)

  const rootReal = await realpath(options.workspaceRoot).catch(() => {
    throw new AgentsError('workspace-unknown', 'workspace root does not exist: ' + options.workspaceRoot)
  })

  const prepared: Array<{ objective: SquadObjective; cwd: string; missingDir: boolean }> = []
  for (const objective of gated.value) {
    const candidate = resolve(rootReal, objective.dir ?? '.')
    if (!insideRoot(rootReal, candidate)) {
      throw new AgentsError('objective-outside-workspace', 'objective directory escapes workspace root: ' + String(objective.dir ?? '.'))
    }
    const resolvedReal = await realpath(candidate).catch(() => undefined)
    if (resolvedReal !== undefined && !insideRoot(rootReal, resolvedReal)) {
      throw new AgentsError('objective-outside-workspace', 'objective directory escapes workspace root through a symlink: ' + String(objective.dir ?? '.'))
    }
    prepared.push({ objective, cwd: candidate, missingDir: resolvedReal === undefined })
  }

  const runner = options.runner ?? createShellObjectiveRunner()
  const timeoutMs = options.timeoutMs ?? FORMATION_DEFAULT_TIMEOUT_MS
  const now = options.now ?? (() => Date.now())
  const runs: ObjectiveRun[] = []
  for (const item of prepared) {
    const startedAt = now()
    if (item.missingDir) {
      runs.push({
        command: item.objective.command,
        ...(item.objective.dir === undefined ? {} : { dir: item.objective.dir }),
        cwd: item.cwd,
        ok: false,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        tail: 'objective directory does not exist: ' + String(item.objective.dir ?? '.'),
      })
      continue
    }
    const result = await runner({
      command: item.objective.command,
      cwd: item.cwd,
      timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const ok = !result.timedOut && result.exitCode === 0
    runs.push({
      command: item.objective.command,
      ...(item.objective.dir === undefined ? {} : { dir: item.objective.dir }),
      cwd: item.cwd,
      ok,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: Math.max(0, now() - startedAt),
      tail: result.output.length <= OBJECTIVE_OUTPUT_TAIL_MAX ? result.output : result.output.slice(-OBJECTIVE_OUTPUT_TAIL_MAX),
    })
  }
  return runs
}
