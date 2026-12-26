/** Retains the v1 browser ledger only as a read-only import and rollback source. */
import { isValidCron, isValidTimeZone } from './schedule.ts'
import { SCHEDULE_STOP_REASONS, isTaskPermission, isTaskStatus, normalizeExecutionRework, normalizeTags, normalizeTargetId, normalizeTaskStatus, type ScheduleRule, type ScheduleStopReason, type TaskFreeze, type TaskRecord, type TaskPermission, type TaskStatus } from './tasks.ts'
import { isExecutionOutcome } from './subtask.ts'
import { normalizeExecutionSummary } from './execution-summary.ts'
import type { TaskHandover } from './handover.ts'
import { sanitizeFreezeSnapshot } from './freeze-snapshot.ts'
import { sanitizeHandover } from './handover.ts'
import { normalizeTaskIntegrations } from './extension.ts'
import { normalizeAttachments } from './attachment.ts'
import { normalizeLastReply } from './board-rules.ts'

export interface TaskStore {
  load(): TaskRecord[]
  save(tasks: readonly TaskRecord[]): void
  clear(): void
  /** Reloads on another tab's storage event so stale in-memory state cannot overwrite or keep firing tasks. */
  subscribeExternal?(listener: () => void): () => void
}

export const DEFAULT_STORAGE_KEY = 'dsh.taskBoard.v1'

export interface StorageChangeEvent {
  key: string | null
}

export interface StorageEvents {
  addEventListener(type: 'storage', listener: (event: StorageChangeEvent) => void): void
  removeEventListener(type: 'storage', listener: (event: StorageChangeEvent) => void): void
}

function isTaskRecordShape(value: unknown): value is Omit<TaskRecord, 'status'> & { status: unknown } {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return false
  if (typeof record.title !== 'string') return false
  if (typeof record.description !== 'string') return false
  if (typeof record.prompt !== 'string') return false
  if (typeof record.createdAt !== 'number') return false
  if (typeof record.updatedAt !== 'number') return false
  if (record.parentId !== undefined && typeof record.parentId !== 'string') return false
  if (record.workspaceId !== undefined && typeof record.workspaceId !== 'string') return false
  if (record.mode !== undefined && typeof record.mode !== 'string') return false
  if (record.reasoningEffort !== undefined && typeof record.reasoningEffort !== 'string') return false
  if (record.permission !== undefined && typeof record.permission !== 'string') return false
  if (record.integrations !== undefined && (typeof record.integrations !== 'object' || record.integrations === null || Array.isArray(record.integrations))) return false
  if (record.hidden !== undefined && typeof record.hidden !== 'boolean') return false
  if (record.attachments !== undefined && !Array.isArray(record.attachments)) return false
  if (record.reuseSession !== undefined && typeof record.reuseSession !== 'boolean') return false
  if (!Array.isArray(record.executions)) return false
  for (const execution of record.executions) {
    if (typeof execution !== 'object' || execution === null) return false
    const entry = execution as Record<string, unknown>
    if (typeof entry.id !== 'string') return false
    if (entry.sessionId !== undefined && typeof entry.sessionId !== 'string') return false
    if (typeof entry.startedAt !== 'number') return false
    if (entry.endedAt !== undefined && typeof entry.endedAt !== 'number') return false
    if (entry.result !== undefined && entry.result !== 'succeeded' && entry.result !== 'failed' && entry.result !== 'cancelled') return false
    if (entry.error !== undefined && typeof entry.error !== 'string') return false
    if (entry.initiatedBy !== undefined && typeof entry.initiatedBy !== 'string') return false
    if (entry.frozenBy !== undefined && typeof entry.frozenBy !== 'string') return false
    if (entry.frozenAt !== undefined && typeof entry.frozenAt !== 'number') return false
    if (entry.promptSnapshot !== undefined && typeof entry.promptSnapshot !== 'string') return false
    if (entry.titleSnapshot !== undefined && typeof entry.titleSnapshot !== 'string') return false
    // An external-outcome marker is optional in BOTH directions: a ledger
    // written before the field existed carries none, and a non-boolean value
    // is dropped by the repair below rather than trusted as provenance.
    if (entry.external !== undefined && typeof entry.external !== 'boolean') return false
  }
  return true
}

function withoutRetiredFields<T extends object>(value: T): T {
  const kept = { ...value } as Record<string, unknown>
  delete kept.goalRun
  delete kept.skipVerification
  delete kept.verification
  return kept as T
}

export function isTaskRecord(value: unknown): value is TaskRecord {
  return isTaskRecordShape(value) && isTaskStatus(value.status)
}

function normalizeStatus(status: unknown): TaskStatus {
  return normalizeTaskStatus(status) ?? 'todo'
}

function optionalInstant(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function optionalRunCap(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

function optionalStopReason(value: unknown): ScheduleStopReason | undefined {
  return typeof value === 'string' && SCHEDULE_STOP_REASONS.includes(value as ScheduleStopReason)
    ? value as ScheduleStopReason
    : undefined
}

function normalizeSchedule(schedule: unknown): ScheduleRule | undefined {
  if (typeof schedule !== 'object' || schedule === null) return undefined
  const rule = schedule as Record<string, unknown>
  const timeZone = typeof rule.timeZone === 'string' && isValidTimeZone(rule.timeZone) ? rule.timeZone : undefined
  const runCountValue = rule.runCount
  const runCount = typeof runCountValue === 'number' && Number.isInteger(runCountValue) && runCountValue >= 0
    ? runCountValue
    : 0
  const endedAt = optionalInstant(rule.endedAt)
  const endedReason = optionalStopReason(rule.endedReason)
  const skippedAt = optionalInstant(rule.skippedAt)
  const skippedReason = optionalStopReason(rule.skippedReason)
  const common = {
    enabled: rule.enabled === true,
    ...(timeZone === undefined ? {} : { timeZone }),
    nextRunAt: optionalInstant(rule.nextRunAt),
    lastTriggeredAt: optionalInstant(rule.lastTriggeredAt),
    runCount,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(endedReason === undefined ? {} : { endedReason }),
    ...(skippedAt === undefined ? {} : { skippedAt }),
    ...(skippedReason === undefined ? {} : { skippedReason }),
  }
  if (rule.mode === 'once') {
    const at = optionalInstant(rule.at)
    // A one-shot with no instant can never fire; drop it rather than keep a
    // rule the scheduler would have to interpret.
    if (at === undefined) return undefined
    return { ...common, mode: 'once', at }
  }
  // Reject (drop) a schedule whose cron is not a well-formed 5-field
  // expression: a malformed rule would otherwise linger as a never-firing
  // schedule instead of being dropped for later repair.
  if (typeof rule.cron !== 'string') return undefined
  if (rule.cron.trim() === '' || !isValidCron(rule.cron)) return undefined
  const maxRuns = optionalRunCap(rule.maxRuns)
  return {
    ...common,
    mode: 'cron',
    cron: rule.cron,
    ...(maxRuns === undefined ? {} : { maxRuns }),
  }
}

function normalizeFreeze(value: unknown): TaskFreeze | undefined {
  const result = sanitizeFreezeSnapshot(value, ['frozenAt', 'redacted', 'frozenBy'])
  if (!result.ok) return undefined
  const frozenAt = result.extras.frozenAt
  if (typeof frozenAt !== 'number' || !Number.isFinite(frozenAt)) return undefined
  if (result.extras.redacted !== undefined && result.extras.redacted !== true) return undefined
  const frozenBy = result.extras.frozenBy
  if (frozenBy !== undefined && (typeof frozenBy !== 'string' || frozenBy === '')) return undefined
  return {
    goal: result.snapshot.goal,
    progress: result.snapshot.progress,
    next: result.snapshot.next,
    frozenAt,
    ...(result.redacted || result.extras.redacted === true ? { redacted: true } : {}),
    ...(frozenBy === undefined ? {} : { frozenBy }),
  }
}

function normalizeHandover(value: unknown): TaskHandover | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { bundledAt, ...rest } = value as Record<string, unknown> & { bundledAt: unknown }
  const bundle = sanitizeHandover(rest)
  if (bundle === undefined) return undefined
  if (typeof bundledAt !== 'number' || !Number.isFinite(bundledAt)) return undefined
  return { ...bundle, bundledAt }
}

export function parseLedgerRows(parsed: readonly unknown[]): TaskRecord[] {
  const tasks: TaskRecord[] = []
  for (const row of parsed) {
    if (!isTaskRecordShape(row)) {
      console.warn('[dsh-task-board] dropping invalid task row from persisted ledger', row)
      continue
    }
    const task: TaskRecord = withoutRetiredFields({ ...row, status: normalizeStatus(row.status) })
    task.schedule = normalizeSchedule(row.schedule)
    task.parentId = normalizeTargetId(row.parentId)
    // Cascade bookkeeping on execution records is repaired field by field too,
    // so a hand-edited ledger degrades a run group instead of the whole task.
    task.executions = task.executions.map(execution => ({
      ...withoutRetiredFields(execution),
      runGroupId: normalizeTargetId(execution.runGroupId),
      ownResult: isExecutionOutcome(execution.ownResult) ? execution.ownResult : undefined,
      ownError: typeof execution.ownError === 'string' ? execution.ownError : undefined,
      summary: normalizeExecutionSummary(execution.summary),
      // A malformed rework block is dropped on the same terms: the run itself
      // is what the history is for, and only its instructions are unrecoverable.
      rework: normalizeExecutionRework(execution.rework),
      external: execution.external === true ? true : undefined,
      errorCode: typeof execution.errorCode === 'string' && execution.errorCode !== '' ? execution.errorCode : undefined,
      retryHint: typeof execution.retryHint === 'string' && execution.retryHint !== '' ? execution.retryHint : undefined,
    }))
    task.workspaceId = normalizeTargetId(row.workspaceId)
    task.mode = normalizeTargetId(row.mode)
    task.reasoningEffort = normalizeTargetId(row.reasoningEffort)
    task.archivedAt = typeof row.archivedAt === 'number' && Number.isFinite(row.archivedAt) ? row.archivedAt : undefined
    task.permission = isTaskPermission(row.permission) ? row.permission as TaskPermission : undefined
    task.reuseSession = row.reuseSession === true ? true : undefined
    task.freeze = normalizeFreeze(row.freeze)
    task.handover = normalizeHandover(row.handover)
    task.tags = normalizeTags(row.tags)
    task.permissionConfirmedAt = typeof row.permissionConfirmedAt === 'number' && Number.isFinite(row.permissionConfirmedAt) ? row.permissionConfirmedAt : undefined
    task.integrations = normalizeTaskIntegrations(row.integrations)
    task.attachments = normalizeAttachments(row.attachments)
    task.hidden = row.hidden === true ? true : undefined
    task.lastReply = normalizeLastReply(row.lastReply)
    task.needsYou = row.needsYou === true ? true : undefined
    task.movedAt = typeof row.movedAt === 'number' && Number.isFinite(row.movedAt) && row.movedAt >= 0 ? row.movedAt : undefined
    task.order = typeof row.order === 'number' && Number.isInteger(row.order) && row.order >= 0 ? row.order : undefined
    task.error = typeof row.error === 'string' && row.error.trim() !== '' ? row.error.trim().slice(0, 2000) : undefined
    task.trackedSessionId = typeof row.trackedSessionId === 'string' ? normalizeTargetId(row.trackedSessionId) : undefined
    task.tracked = row.tracked === true ? true : undefined
    tasks.push(task)
  }
  return tasks
}

export function parseLedger(raw: string | null): TaskRecord[] {
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    console.error('[dsh-task-board] persisted task ledger is not valid JSON; starting empty', error)
    return []
  }
  if (!Array.isArray(parsed)) {
    console.error('[dsh-task-board] persisted task ledger is not an array; starting empty')
    return []
  }
  return parseLedgerRows(parsed)
}

export class LocalStorageTaskStore implements TaskStore {
  constructor(
    private readonly key: string = DEFAULT_STORAGE_KEY,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined = globalThis.localStorage,
    private readonly events: StorageEvents | undefined = typeof (globalThis as { addEventListener?: unknown }).addEventListener === 'function'
      ? (globalThis as unknown as StorageEvents)
      : undefined,
  ) {}

  load(): TaskRecord[] {
    if (this.storage === undefined) return []
    try {
      return parseLedger(this.storage.getItem(this.key))
    } catch (error) {
      console.error('[dsh-task-board] task ledger read failed; starting empty', error)
      return []
    }
  }

  save(tasks: readonly TaskRecord[]): void {
    if (this.storage === undefined) return
    try {
      this.storage.setItem(this.key, JSON.stringify(tasks))
    } catch (error) {
      console.error('[dsh-task-board] task ledger write failed (persistence skipped)', error)
    }
  }

  clear(): void {
    if (this.storage === undefined) return
    try {
      this.storage.removeItem(this.key)
    } catch (error) {
      console.error('[dsh-task-board] task ledger clear failed', error)
    }
  }

  subscribeExternal(listener: () => void): () => void {
    if (this.events === undefined) return () => {}
    const onStorage = (event: StorageChangeEvent): void => {
      if (event.key !== null && event.key !== this.key) return
      listener()
    }
    this.events.addEventListener('storage', onStorage)
    return () => { this.events?.removeEventListener('storage', onStorage) }
  }
}

export class InMemoryTaskStore implements TaskStore {
  private ledger: TaskRecord[] = []

  load(): TaskRecord[] {
    return this.ledger.map(task => ({ ...task, executions: [...task.executions] }))
  }

  save(tasks: readonly TaskRecord[]): void {
    this.ledger = tasks.map(task => ({ ...task, executions: [...task.executions] }))
  }

  clear(): void {
    this.ledger = []
  }
}
