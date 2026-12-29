import type { FreezeSnapshot } from './freeze-snapshot.ts'
import type { TaskHandover, TaskHandoverInput } from './handover.ts'
import { normalizeTaskIntegrations, type TaskBoardExtensionPayload } from './extension.ts'
import { normalizeAttachments, type TaskAttachment } from './attachment.ts'

export type TaskStatus = 'todo' | 'running' | 'done' | 'failed'

export type ExecutionOutcome = 'succeeded' | 'failed' | 'cancelled'

export interface ExecutionSummary {
  text: string
  seq?: number
}

export const EXECUTION_SUMMARY_LIMIT = 4000

export interface ExecutionRework {
  instructions: string
}

export function normalizeExecutionRework(value: unknown): ExecutionRework | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const instructions = (value as { instructions?: unknown }).instructions
  if (typeof instructions !== 'string') return undefined
  const trimmed = instructions.trim()
  return trimmed === '' ? undefined : { instructions: trimmed }
}

export interface ExecutionRecord {
  id: string
  sessionId: string | undefined
  startedAt: number
  endedAt: number | undefined
  result: ExecutionOutcome | undefined
  error: string | undefined
  errorCode?: string
  retryHint?: string
  /** Client-asserted audit provenance; external records name the outside agent instead. */
  initiatedBy?: string
  external?: boolean
  rework?: ExecutionRework
  frozenAt?: number
  frozenBy?: string
  promptSnapshot?: string
  titleSnapshot?: string
  runGroupId?: string
  /** Historical run-group parents keep their own outcome while members settle. */
  ownResult?: ExecutionOutcome
  ownError?: string
  /** Absent summary means unreadable or no prose; settlement never fails for it. */
  summary?: ExecutionSummary
}

export const EXECUTION_HISTORY_LIMIT = 20

export function retainRecentExecutions(executions: readonly ExecutionRecord[]): ExecutionRecord[] {
  if (executions.length <= EXECUTION_HISTORY_LIMIT) return [...executions]
  const open = executions.filter(execution => execution.endedAt === undefined)
  const settled = executions.filter(execution => execution.endedAt !== undefined)
  const keepSettled = Math.max(EXECUTION_HISTORY_LIMIT - open.length, 0)
  return [...settled.slice(Math.max(settled.length - keepSettled, 0)), ...open]
}

export type ScheduleMode = 'cron' | 'once'

export type ScheduleStopReason =
  | 'fired'
  | 'limit'
  | 'no-target'
  | 'missed'
  | 'busy'
  | 'permission'
  | 'launch-failed'

export const SCHEDULE_STOP_REASONS: readonly ScheduleStopReason[] = [
  'fired', 'limit', 'no-target', 'missed', 'busy', 'permission', 'launch-failed',
]

export interface ScheduleRule {
  enabled: boolean
  /** Legacy rules without a mode normalize to cron. */
  mode: ScheduleMode
  cron?: string
  at?: number
  /** Absent zone follows the Host zone; migration stamps it so TZ changes cannot move existing rules. */
  timeZone?: string
  nextRunAt: number | undefined
  lastTriggeredAt: number | undefined
  /** Counts only executions the scheduler opened; skips and manual runs consume nothing. */
  runCount: number
  /** Absent cap means unlimited; one-shots carry an implicit budget of one. */
  maxRuns?: number
  endedAt?: number
  endedReason?: ScheduleStopReason
  skippedAt?: number
  skippedReason?: ScheduleStopReason
}

export function scheduleRunBudget(rule: ScheduleRule): number | undefined {
  if (rule.mode === 'once') return 1
  return rule.maxRuns
}

export function scheduleExhausted(rule: ScheduleRule): boolean {
  const budget = scheduleRunBudget(rule)
  return budget !== undefined && rule.runCount >= budget
}

export interface TaskFreeze extends FreezeSnapshot {
  frozenAt: number
  redacted?: boolean
  frozenBy?: string
}

export interface TaskTag {
  name: string
  promptPrefix?: string
}

export const TASK_TAG_LIMIT = 8
export const TAG_NAME_MAX_LENGTH = 32
export const TAG_PROMPT_MAX_LENGTH = 200

export function isTaskTag(value: unknown): value is TaskTag {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const tag = value as Record<string, unknown>
  if (Object.keys(tag).some(key => key !== 'name' && key !== 'promptPrefix')) return false
  if (typeof tag.name !== 'string') return false
  const name = tag.name.trim()
  if (name === '' || name.length > TAG_NAME_MAX_LENGTH) return false
  if (tag.promptPrefix !== undefined && typeof tag.promptPrefix !== 'string') return false
  return tag.promptPrefix === undefined || (tag.promptPrefix as string).trim().length <= TAG_PROMPT_MAX_LENGTH
}

export function isTaskTagList(value: unknown): value is TaskTag[] {
  return Array.isArray(value) && value.length > 0 && value.length <= TASK_TAG_LIMIT && value.every(isTaskTag)
}

export function normalizeTags(value: unknown): TaskTag[] | undefined {
  if (!Array.isArray(value)) return undefined
  const tags: TaskTag[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    if (typeof row.name !== 'string') continue
    const name = row.name.trim()
    if (name === '' || name.length > TAG_NAME_MAX_LENGTH || seen.has(name)) continue
    const raw = typeof row.promptPrefix === 'string' ? row.promptPrefix.trim() : ''
    const promptPrefix = raw === '' ? undefined : raw.slice(0, TAG_PROMPT_MAX_LENGTH)
    seen.add(name)
    tags.push(promptPrefix === undefined ? { name } : { name, promptPrefix })
    if (tags.length >= TASK_TAG_LIMIT) break
  }
  return tags.length === 0 ? undefined : tags
}

export function tagTone(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  return hash % 6
}

export function collectKnownTags(tasks: readonly TaskRecord[]): TaskTag[] {
  const known: TaskTag[] = []
  const seen = new Set<string>()
  for (const task of tasks) {
    for (const tag of task.tags ?? []) {
      if (seen.has(tag.name)) continue
      seen.add(tag.name)
      known.push(tag)
    }
  }
  return known
}

export interface TaskRecord {
  id: string
  title: string
  description: string
  prompt: string
  parentId?: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  executions: ExecutionRecord[]
  schedule?: ScheduleRule
  workspaceId?: string
  mode?: string
  permission?: TaskPermission
  model?: string
  reasoningEffort?: string
  reuseSession?: boolean
  /** Historical team opt-in is retained only to load and fold old run groups. */
  teamRun?: boolean
  /** Freeze snapshots are sanitized on write and re-normalized on load. */
  freeze?: TaskFreeze
  /** Handover bundles are sanitized on write and override legacy pins at execution. */
  handover?: TaskHandover
  tags?: TaskTag[]
  permissionConfirmedAt?: number
  archivedAt?: number
  /** Provider integrations remain opaque and keyed by extension id. */
  integrations?: Record<string, TaskBoardExtensionPayload>
  hidden?: boolean
  /** Attachment metadata is Host-verified and additive for old cards. */
  attachments?: TaskAttachment[]
  lastReply?: string
  needsYou?: boolean
  movedAt?: number
  order?: number
  error?: string
  trackedSessionId?: string
  tracked?: boolean
}

export const ARCHIVABLE_STATUSES: readonly TaskStatus[] = ['todo', 'done', 'failed']


export const TASK_PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access'] as const

export type TaskPermission = typeof TASK_PERMISSIONS[number]

export function isTaskPermission(value: unknown): value is TaskPermission {
  return typeof value === 'string' && (TASK_PERMISSIONS as readonly string[]).includes(value)
}

export interface NewTaskInput {
  title: string
  description: string
  prompt: string
  parentId?: string
  workspaceId?: string
  mode?: string
  permission?: TaskPermission
  model?: string
  reasoningEffort?: string
  applyCardDefaults?: boolean
  reuseSession?: boolean
  schedule?: {
    enabled: boolean
    mode?: ScheduleMode
    cron?: string
    at?: number
    timeZone?: string
    maxRuns?: number
  }
  freeze?: FreezeSnapshot & { redacted?: boolean; frozenBy?: string }
  handover?: TaskHandoverInput
  tags?: TaskTag[]
  integrations?: Record<string, TaskBoardExtensionPayload>
  status?: TaskStatus
  hidden?: boolean
  attachments?: TaskAttachment[]
}

export const COLUMNS: readonly { status: TaskStatus; label: string }[] = [
  { status: 'todo', label: '待办' },
  { status: 'running', label: '进行中' },
  { status: 'done', label: '已完成' },
  { status: 'failed', label: '已失败' },
]

export const MANUAL_STATUSES: readonly TaskStatus[] = ['todo', 'running', 'done', 'failed']

export const ALL_STATUSES: readonly TaskStatus[] = [
  'todo', 'running', 'done', 'failed',
]

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (ALL_STATUSES as readonly string[]).includes(value)
}

export function normalizeTaskStatus(value: unknown): TaskStatus | undefined {
  if (value === 'backlog') return 'todo'
  if (value === 'review') return 'done'
  return isTaskStatus(value) ? value : undefined
}

export function canMoveManually(from: TaskStatus, to: TaskStatus): boolean {
  return from !== to && (MANUAL_STATUSES as readonly TaskStatus[]).includes(to)
}

export function canMoveTask(task: TaskRecord, to: TaskStatus): boolean {
  return task.archivedAt === undefined && !hasOpenExecution(task) && canMoveManually(task.status, to)
}

export function hasOpenExecution(task: TaskRecord): boolean {
  return task.executions.some(execution => execution.endedAt === undefined)
}

export function normalizeTargetId(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === '' ? undefined : trimmed
}

export function freezeOf(
  input: FreezeSnapshot & { redacted?: boolean; frozenBy?: string },
  now: number,
): TaskFreeze {
  return {
    goal: input.goal,
    progress: input.progress,
    next: input.next,
    frozenAt: now,
    ...(input.redacted === true ? { redacted: true } : {}),
    ...(input.frozenBy === undefined || input.frozenBy === '' ? {} : { frozenBy: input.frozenBy }),
  }
}

export function createTask(input: NewTaskInput, now: number, id: string): TaskRecord {
  const tags = normalizeTags(input.tags)
  const integrations = normalizeTaskIntegrations(input.integrations)
  const attachments = normalizeAttachments(input.attachments)
  return {
    id,
    title: input.title.trim(),
    description: input.description.trim(),
    prompt: input.prompt.trim(),
    parentId: normalizeTargetId(input.parentId),
    status: input.status ?? 'todo',
    createdAt: now,
    updatedAt: now,
    executions: [],
    workspaceId: normalizeTargetId(input.workspaceId),
    mode: normalizeTargetId(input.mode),
    permission: isTaskPermission(input.permission) ? input.permission : undefined,
    model: normalizeTargetId(input.model),
    reasoningEffort: normalizeTargetId(input.reasoningEffort),
    reuseSession: input.reuseSession === true ? true : undefined,
    ...(input.freeze === undefined ? {} : { freeze: freezeOf(input.freeze, now) }),
    ...(input.handover === undefined ? {} : { handover: { ...input.handover, bundledAt: now } }),
    ...(tags === undefined ? {} : { tags }),
    ...(integrations === undefined ? {} : { integrations }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(input.hidden === true ? { hidden: true } : {}),
  }
}

export function withStatus(task: TaskRecord, status: TaskStatus, now: number): TaskRecord {
  return { ...task, status, updatedAt: now }
}

const SCHEDULE_PATCH_KEYS = [
  'enabled', 'mode', 'cron', 'at', 'timeZone', 'nextRunAt', 'lastTriggeredAt',
  'runCount', 'maxRuns', 'endedAt', 'endedReason', 'skippedAt', 'skippedReason',
] as const satisfies ReadonlyArray<keyof ScheduleRule>

export function withSchedule(
  task: TaskRecord,
  patch: Partial<ScheduleRule>,
  now: number,
): TaskRecord {
  const schedule: ScheduleRule = task.schedule === undefined
    ? { enabled: false, mode: 'cron', nextRunAt: undefined, lastTriggeredAt: undefined, runCount: 0 }
    : { ...task.schedule }
  const fields = schedule as unknown as Record<string, unknown>
  const next = patch as unknown as Record<string, unknown>
  for (const key of SCHEDULE_PATCH_KEYS) {
    if (!(key in patch)) continue
    if (next[key] === undefined) delete fields[key]
    else fields[key] = next[key]
  }
  if (schedule.enabled !== true) schedule.enabled = false
  if (schedule.mode !== 'once') schedule.mode = 'cron'
  if (!Number.isFinite(schedule.runCount) || schedule.runCount < 0) schedule.runCount = 0
  return { ...task, updatedAt: now, schedule }
}

export function startExecution(
  task: TaskRecord,
  now: number,
  executionId: string,
  initiatedBy?: string,
  runGroupId?: string,
  rework?: ExecutionRework,
): { task: TaskRecord; execution: ExecutionRecord } {
  const execution: ExecutionRecord = {
    id: executionId,
    sessionId: undefined,
    startedAt: now,
    endedAt: undefined,
    result: undefined,
    error: undefined,
    ...(rework === undefined ? {} : { rework }),
    ...(runGroupId === undefined || runGroupId === '' ? {} : { runGroupId }),
    ...(initiatedBy === undefined || initiatedBy === '' ? {} : { initiatedBy }),
    ...(task.freeze === undefined ? {} : {
      frozenAt: task.freeze.frozenAt,
      ...(task.freeze.frozenBy === undefined ? {} : { frozenBy: task.freeze.frozenBy }),
    }),
    // Freeze the content this run was opened with; the card may be edited
    // between runs, but history answers from these snapshots, not the card.
    promptSnapshot: task.prompt,
    titleSnapshot: task.title,
  }
  return {
    task: {
      ...task,
      status: 'running',
      updatedAt: now,
      executions: retainRecentExecutions([...task.executions, execution]),
    },
    execution,
  }
}

export function settledStatus(task: TaskRecord, outcome: ExecutionOutcome): TaskStatus {
  if (outcome === 'succeeded') return task.schedule?.enabled === true ? 'todo' : 'done'
  if (outcome === 'failed') return 'failed'
  return task.status === 'running' ? 'todo' : task.status
}

export function settleExecution(
  task: TaskRecord,
  executionId: string,
  outcome: ExecutionOutcome,
  now: number,
  error: string | undefined,
  summary?: ExecutionSummary,
  columnOverride?: TaskStatus,
  errorCode?: string,
): TaskRecord {
  const index = task.executions.findIndex(execution => execution.id === executionId)
  if (index === -1) return task
  const execution = task.executions[index]
  if (execution.endedAt !== undefined) return task
  // A settle without one keeps whatever an earlier settle already recorded: a
  // cascade parent's final fold has no session of its own to read.
  const settled: ExecutionRecord = {
    ...execution,
    endedAt: now,
    result: outcome,
    error,
    ...(summary === undefined ? {} : { summary }),
    ...(outcome === 'failed' && errorCode !== undefined ? { errorCode } : {}),
  }
  const executions = [...task.executions]
  executions[index] = settled
  return { ...task, status: columnOverride ?? settledStatus(task, outcome), updatedAt: now, executions }
}

export function executionLabel(execution: ExecutionRecord): string {
  if (execution.result === 'succeeded') return 'succeeded'
  if (execution.result === 'failed') return 'failed'
  if (execution.result === 'cancelled') return 'cancelled'
  return 'running'
}
