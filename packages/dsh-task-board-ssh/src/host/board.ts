/**
 * Provider writes use the board's own `apply` gates. The optional action seat is read
 * structurally so an older board still mounts without run control.
 */
import { TASK_BOARD_SERVICE_NAME, type ServiceLookupSeat } from '../core/contract.ts'
import type { TaskRecord } from '../core/task-record.ts'

export type BoardAction =
  | { kind: 'run'; taskId: string }
  | { kind: 'rerun'; taskId: string }
  | {
    kind: 'record-external-outcome'
    taskId: string
    result: 'succeeded' | 'failed'
    initiatedBy: string
    summary?: string
    executionId?: string
    startedAt?: number
    errorCode?: string
    retryHint?: string
  }

/**
 * The returned board snapshot stays `unknown` because callers only need acceptance.
 */
export interface BoardActionSeat {
  apply(requestId: string, action: BoardAction, initiator?: string): unknown
}

export const SSH_INITIATOR_PREFIX = 'ssh:'

export function readBoardActionSeat(face: unknown): BoardActionSeat | undefined {
  if (typeof face !== 'object' || face === null) return undefined
  const apply = (face as { apply?: unknown }).apply
  if (typeof apply !== 'function') return undefined
  return {
    apply: (requestId: string, action: BoardAction, initiator?: string): unknown =>
      (apply as (this: unknown, a: string, b: BoardAction, c?: string) => unknown).call(face, requestId, action, initiator),
  }
}

export function resolveBoardActionSeat(ctx: ServiceLookupSeat): BoardActionSeat | undefined {
  try {
    return readBoardActionSeat(ctx.get(TASK_BOARD_SERVICE_NAME))
  } catch {
    return undefined
  }
}

function executionInitiator(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const initiatedBy = (record as { initiatedBy?: unknown }).initiatedBy
  return typeof initiatedBy === 'string' ? initiatedBy : undefined
}

/**
 * The provider marker is the only idempotency key for board outcome writes.
 */
export function alreadyRecorded(task: TaskRecord, runId: string): boolean {
  const executions: unknown = (task as { executions?: unknown }).executions
  if (!Array.isArray(executions)) return false
  const marker = SSH_INITIATOR_PREFIX + runId
  return executions.some(record => {
    const initiator = executionInitiator(record)
    return initiator === marker
  })
}
