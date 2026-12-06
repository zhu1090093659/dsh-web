import type { ExecutionRecord, TaskRecord } from './tasks.ts'

export interface ReuseOptions {
  /** Rework forces reuse of the settled session without waiving evidence checks. */
  force?: boolean
  /** An absent archive set is unknown evidence, not an empty set; archived sessions cannot run turns. */
  archivedSessionIds?: ReadonlySet<string>
}

export function newestSettledSessionId(task: TaskRecord): string | undefined {
  for (let index = task.executions.length - 1; index >= 0; index -= 1) {
    const candidate: ExecutionRecord | undefined = task.executions[index]
    if (candidate !== undefined && candidate.sessionId !== undefined && candidate.endedAt !== undefined) return candidate.sessionId
  }
  return undefined
}

export function reusableSessionId(
  task: TaskRecord,
  idleSessionIds: ReadonlySet<string> | undefined,
  options: ReuseOptions = {},
): string | undefined {
  if (options.force !== true && task.reuseSession !== true) return undefined
  if (idleSessionIds === undefined) return undefined
  const newest = newestSettledSessionId(task)
  if (newest === undefined) return undefined
  if (options.archivedSessionIds?.has(newest) === true) return undefined
  return idleSessionIds.has(newest) ? newest : undefined
}
