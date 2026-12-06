/**
 * The queue is derived from queued runs in card payloads, so it survives restarts.
 * Order is request instant, then run id as a stable tie-break.
 */

export interface SshQueueEntry {
  taskId: string
  runId: string
  /**
   * Request instant in milliseconds.
   */
  startedAt: number
}

export interface SshAdmission {
  start: SshQueueEntry[]
  waiting: SshQueueEntry[]
}

export const DEFAULT_PER_HOST_CAP = 2

export const PER_HOST_CAP_MIN = 1

export const PER_HOST_CAP_MAX = 16

export function normalizePerHostCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_PER_HOST_CAP
  return Math.min(PER_HOST_CAP_MAX, Math.max(PER_HOST_CAP_MIN, Math.trunc(value)))
}

export function orderQueue(entries: readonly SshQueueEntry[]): SshQueueEntry[] {
  return [...entries].sort((left, right) => {
    if (left.startedAt !== right.startedAt) return left.startedAt - right.startedAt
    return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0
  })
}

export function admitRuns(entries: readonly SshQueueEntry[], running: number, cap: number): SshAdmission {
  const ordered = orderQueue(entries)
  const free = Math.max(0, normalizePerHostCap(cap) - Math.max(0, Math.trunc(running)))
  return { start: ordered.slice(0, free), waiting: ordered.slice(free) }
}
