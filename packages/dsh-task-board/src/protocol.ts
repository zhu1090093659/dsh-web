import type { TaskUpdatePatch } from './core/use-cases/task-update.ts'
import type { SetSchedulePatch } from './core/use-cases/task-schedule.ts'
import { SCHEDULE_STOP_REASONS, TAG_NAME_MAX_LENGTH, isTaskPermission, isTaskTagList, normalizeTaskStatus, type NewTaskInput, type ScheduleStopReason, type TaskPermission, type TaskRecord, type TaskStatus } from './core/tasks.ts'
import { parseLedger } from './core/store.ts'
import { isValidTimeZone } from './core/schedule.ts'
import { sanitizeFreezeSnapshot, type FreezeSnapshot } from './core/freeze-snapshot.ts'
import { sanitizeHandover, type TaskHandoverInput } from './core/handover.ts'
import { TASK_BOARD_MESSAGE_MAX_LENGTH, isTaskBoardExtensionPayload, normalizeTaskIntegrations, type TaskBoardExtensionPayload } from './core/extension.ts'
import type { ModelCatalogView } from './core/model-catalog.ts'
import { isTaskAttachmentList } from './core/attachment.ts'
import { normalizeStagedIds } from './core/attachment-staging.ts'
import { BOARD_PARALLEL_MAX } from './core/board-rules.ts'

type FreezePayload = FreezeSnapshot & { redacted?: boolean; frozenBy?: string }

export const TASK_BOARD_SCHEMA_VERSION = 7 as const
export const TASK_BOARD_LEGACY_SCHEMA_VERSION = 6 as const
export const TASK_BOARD_PRE_RUN_BUDGET_SCHEMA_VERSION = 5 as const
export const TASK_BOARD_PRE_ACCEPTANCE_SCHEMA_VERSION = 4 as const
export const TASK_BOARD_OLDER_SCHEMA_VERSION = 3 as const
export const TASK_BOARD_OLDEST_SCHEMA_VERSION = 2 as const
export const TASK_BOARD_ZONE_STAMP_SCHEMA_VERSION = 4 as const
export const TASK_BOARD_MIGRATABLE_SCHEMA_VERSIONS: readonly number[] = [
  TASK_BOARD_LEGACY_SCHEMA_VERSION,
  TASK_BOARD_PRE_RUN_BUDGET_SCHEMA_VERSION,
  TASK_BOARD_PRE_ACCEPTANCE_SCHEMA_VERSION,
  TASK_BOARD_OLDER_SCHEMA_VERSION,
  TASK_BOARD_OLDEST_SCHEMA_VERSION,
]
export const TASK_BOARD_API_PREFIX = '/api/task-board'

export const EXTERNAL_INITIATOR_MAX_LENGTH = 200

export const EXTERNAL_SUMMARY_MAX_LENGTH = 1_000

export type PowerPhase = 'disabled' | 'idle' | 'acquiring' | 'active' | 'error' | 'unsupported'

export interface TaskBoardPowerSnapshot {
  platform: string
  phase: PowerPhase
  enabled: boolean
  runningSessions: number
  armedSchedules: number
  sessionStateKnown: boolean
  lastError?: string
}

export interface TaskBoardSchedulerSnapshot {
  timeZone: string
  ledgerId?: string
  lastTickAt?: number
  error?: string
}

export interface TaskBoardSnapshot {
  schemaVersion: typeof TASK_BOARD_SCHEMA_VERSION
  revision: number
  tasks: TaskRecord[]
  scheduler: TaskBoardSchedulerSnapshot
  power: TaskBoardPowerSnapshot
  /** Session-default permission the confirmation gate compares against. */
  sessionDefaultPermission?: TaskPermission
  maxSubtaskDepth?: number
  cardDefaults?: { mode?: string; permission?: TaskPermission; model?: string; reasoningEffort?: string }
  /** Local-only auto-run concurrency; absent or 0 means manual starts only. */
  parallel?: number
  /** Extension summaries are forwarded verbatim and remain opaque. */
  extensions?: Record<string, unknown>
  /** Extension revision lets browsers refetch state when summaries change without a ledger revision. */
  extensionsRevision?: number
  attachmentLimits?: {
    maxAttachments: number
    maxBytes: number
    maxTotalBytes: number
    /** Maximum number of IMAGES one card may carry (the official per-message budget). */
    maxImages: number
    maxImageBytes: number
    maxMessageImageBytes: number
  }
}

export interface TaskBoardModelCatalog {
  catalog: ModelCatalogView
}

export interface TaskBoardEventPayload {
  revision: number
  extensionsRevision?: number
  scheduler: TaskBoardSchedulerSnapshot
  power: TaskBoardPowerSnapshot
}

export interface TaskBoardParseRequest {
  text: string
  model?: string
}

export interface TaskBoardParseDraft {
  title: string
  description: string
  prompt: string
}

export function parseTaskParseRequest(value: unknown): TaskBoardParseRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { text?: unknown; model?: unknown }
  if (typeof record.text !== 'string' || record.text.trim() === '') return undefined
  if (record.model !== undefined && typeof record.model !== 'string') return undefined
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  return { text: record.text, ...(model === '' ? {} : { model }) }
}

export function isTaskParseDraft(value: unknown): value is TaskBoardParseDraft {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { title?: unknown; description?: unknown; prompt?: unknown }
  return typeof record.title === 'string' && typeof record.description === 'string' && typeof record.prompt === 'string'
}

export type TaskBoardCreateInput = NewTaskInput & { attach?: string[] }
export type TaskBoardUpdatePatch = TaskUpdatePatch & { attach?: string[] }

export type TaskBoardAction =
  | { kind: 'import'; sourceId: string; tasks: TaskRecord[] }
  | { kind: 'create'; id: string; input: TaskBoardCreateInput }
  | { kind: 'update'; taskId: string; patch: TaskBoardUpdatePatch }
  | { kind: 'set-parallel'; parallel: number }
  | { kind: 'delete'; taskId: string }
  | { kind: 'move'; taskId: string; status: TaskStatus }
  | { kind: 'archive'; taskId: string }
  | { kind: 'restore'; taskId: string }
  | { kind: 'settle'; taskId: string }
  /** External outcomes write real execution records but cannot claim running or Host-cancelled states. */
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
  | { kind: 'set-schedule'; taskId: string; patch: SetSchedulePatch }
  | { kind: 'run'; taskId: string }
  | { kind: 'rerun'; taskId: string }
  /** Rework uses the card's session, applies current run gates, and never rewrites frozen content. */
  | { kind: 'rework'; taskId: string; instructions: string }
  | { kind: 'confirm-permission'; taskId: string }
  | { kind: 'set-parent'; taskId: string; parentId: string | null }
  | { kind: 'rename-tag'; from: string; to: string }
  | { kind: 'delete-tag'; name: string }
  | { kind: 'extension-action'; extensionId: string; action: string; taskId?: string; payload?: TaskBoardExtensionPayload }

export interface TaskBoardActionEnvelope {
  requestId: string
  action: TaskBoardAction
  /** Initiator is bounded audit provenance, not a trust boundary. */
  initiator?: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

const FORBIDDEN_IMPORT_FIELDS = new Set(['args', 'command', 'executable', 'powershell', 'shell'])

function hasForbiddenImportField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenImportField)
  const row = record(value)
  if (row === undefined) return false
  return Object.entries(row).some(([key, nested]) => FORBIDDEN_IMPORT_FIELDS.has(key.toLowerCase()) || hasForbiddenImportField(nested))
}

function optionalFiniteNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value))
}

function validStopReason(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && SCHEDULE_STOP_REASONS.includes(value as ScheduleStopReason))
}

function validImportedSchedule(value: unknown): boolean {
  const schedule = record(value)
  if (schedule === undefined || typeof schedule.enabled !== 'boolean') return false
  if (schedule.mode !== undefined && schedule.mode !== 'cron' && schedule.mode !== 'once') return false
  if (schedule.mode === 'once') {
    if (typeof schedule.at !== 'number' || !Number.isFinite(schedule.at)) return false
  } else if (typeof schedule.cron !== 'string') {
    return false
  }
  if (schedule.cron !== undefined && typeof schedule.cron !== 'string') return false
  if (schedule.at !== undefined && (typeof schedule.at !== 'number' || !Number.isFinite(schedule.at))) return false
  if (schedule.maxRuns !== undefined
    && (typeof schedule.maxRuns !== 'number' || !Number.isInteger(schedule.maxRuns) || schedule.maxRuns < 1)) return false
  if (schedule.runCount !== undefined
    && (typeof schedule.runCount !== 'number' || !Number.isInteger(schedule.runCount) || schedule.runCount < 0)) return false
  if (!optionalFiniteNumber(schedule.nextRunAt) || !optionalFiniteNumber(schedule.lastTriggeredAt)) return false
  if (!optionalFiniteNumber(schedule.endedAt) || !optionalFiniteNumber(schedule.skippedAt)) return false
  if (!validStopReason(schedule.endedReason) || !validStopReason(schedule.skippedReason)) return false
  if (schedule.timeZone !== undefined
    && (typeof schedule.timeZone !== 'string' || !isValidTimeZone(schedule.timeZone))) return false
  return true
}

function validImportedKnownFields(value: Record<string, unknown>): boolean {
  if (value.tags !== undefined && !isTaskTagList(value.tags)) return false
  if (value.model !== undefined && typeof value.model !== 'string') return false
  if (value.integrations !== undefined && normalizeTaskIntegrations(value.integrations) === undefined) return false
  if (value.attachments !== undefined) return false
  if (value.schedule !== undefined && !validImportedSchedule(value.schedule)) return false
  if (value.executions !== undefined) {
    if (!Array.isArray(value.executions)) return false
    for (const item of value.executions) {
      const execution = record(item)
      if (execution === undefined || typeof execution.id !== 'string' || !optionalString(execution.sessionId)) return false
      if (typeof execution.startedAt !== 'number' || !Number.isFinite(execution.startedAt)) return false
      if (!optionalFiniteNumber(execution.endedAt) || !optionalString(execution.error)) return false
      if (execution.result !== undefined && !['succeeded', 'failed', 'cancelled'].includes(String(execution.result))) return false
      if (execution.initiatedBy !== undefined && typeof execution.initiatedBy !== 'string') return false
      if (execution.external !== undefined && typeof execution.external !== 'boolean') return false
      if (execution.frozenBy !== undefined && typeof execution.frozenBy !== 'string') return false
      if (execution.frozenAt !== undefined && typeof execution.frozenAt !== 'number') return false
      if (execution.promptSnapshot !== undefined && typeof execution.promptSnapshot !== 'string') return false
      if (execution.titleSnapshot !== undefined && typeof execution.titleSnapshot !== 'string') return false
    }
  }
  return true
}

function importedTask(value: unknown): TaskRecord | undefined {
  const input = record(value)
  if (input === undefined || hasForbiddenImportField(input) || !validImportedKnownFields(input)) return undefined
  const task = parseLedger(JSON.stringify([value]))[0]
  if (task === undefined) return undefined
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    prompt: task.prompt,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    executions: task.executions.map(execution => ({
      id: execution.id,
      sessionId: execution.sessionId,
      startedAt: execution.startedAt,
      endedAt: execution.endedAt,
      result: execution.result,
      error: execution.error,
      ...(execution.errorCode === undefined ? {} : { errorCode: execution.errorCode }),
      ...(execution.initiatedBy === undefined ? {} : { initiatedBy: execution.initiatedBy }),
      ...(execution.external === true ? { external: true } : {}),
      ...(execution.frozenAt === undefined ? {} : { frozenAt: execution.frozenAt }),
      ...(execution.frozenBy === undefined ? {} : { frozenBy: execution.frozenBy }),
      ...(execution.promptSnapshot === undefined ? {} : { promptSnapshot: execution.promptSnapshot }),
      ...(execution.titleSnapshot === undefined ? {} : { titleSnapshot: execution.titleSnapshot }),
    })),
    ...(task.schedule === undefined ? {} : { schedule: { ...task.schedule } }),
    // The lineage link rides the import; the Host repairs a link whose parent
    // is missing from the merged ledger instead of trusting the export.
    ...(task.parentId === undefined ? {} : { parentId: task.parentId }),
    ...(task.workspaceId === undefined ? {} : { workspaceId: task.workspaceId }),
    ...(task.mode === undefined ? {} : { mode: task.mode }),
    ...(typeof task.model !== 'string' || task.model.trim() === '' ? {} : { model: task.model }),
    ...(task.permission === undefined ? {} : { permission: task.permission }),
    ...(task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort }),
    ...(task.reuseSession === undefined ? {} : { reuseSession: task.reuseSession }),
    ...(task.archivedAt === undefined ? {} : { archivedAt: task.archivedAt }),
    ...(task.freeze === undefined ? {} : { freeze: task.freeze }),
    ...(task.handover === undefined ? {} : { handover: task.handover }),
    ...(task.tags === undefined ? {} : { tags: task.tags }),
    ...(task.integrations === undefined ? {} : { integrations: task.integrations }),
  }
}

function freezePayload(value: unknown): FreezePayload | undefined {
  const result = sanitizeFreezeSnapshot(value, ['redacted', 'frozenBy'])
  if (!result.ok) return undefined
  const frozenBy = result.extras.frozenBy
  if (frozenBy !== undefined && (typeof frozenBy !== 'string' || frozenBy === '')) return undefined
  return {
    ...result.snapshot,
    ...(result.redacted || result.extras.redacted === true ? { redacted: true } : {}),
    ...(frozenBy === undefined ? {} : { frozenBy }),
  }
}

function handoverPayload(value: unknown): TaskHandoverInput | undefined {
  return sanitizeHandover(value)
}

function createInput(value: unknown): value is TaskBoardCreateInput {
  const input = record(value)
  if (input === undefined || !exactKeys(input, ['title', 'description', 'prompt', 'parentId', 'workspaceId', 'mode', 'permission', 'schedule', 'freeze', 'handover', 'model', 'reasoningEffort', 'applyCardDefaults', 'reuseSession', 'tags', 'integrations', 'attachments', 'attach'])) return false
  if (input.attach !== undefined && normalizeStagedIds(input.attach) === undefined) return false
  if (input.parentId !== undefined && (typeof input.parentId !== 'string' || input.parentId.trim() === '')) return false
  if (typeof input.title !== 'string' || typeof input.description !== 'string' || typeof input.prompt !== 'string') return false
  if (!optionalString(input.workspaceId) || !optionalString(input.mode) || !optionalString(input.model) || !optionalString(input.reasoningEffort)) return false
  if (input.applyCardDefaults !== undefined && typeof input.applyCardDefaults !== 'boolean') return false
  if (input.reuseSession !== undefined && typeof input.reuseSession !== 'boolean') return false
  if (input.permission !== undefined && !isTaskPermission(input.permission)) return false
  if (input.tags !== undefined && !isTaskTagList(input.tags)) return false
  if (input.integrations !== undefined && normalizeTaskIntegrations(input.integrations) === undefined) return false
  // Attachments are host-verified against the official storage before the
  // ledger sees them; the wire gate only keeps a malformed, duplicated or
  // oversized list off the action.
  if (input.attachments !== undefined && !isTaskAttachmentList(input.attachments)) return false
  if (input.freeze !== undefined && freezePayload(input.freeze) === undefined) return false
  if (input.handover !== undefined && handoverPayload(input.handover) === undefined) return false
  if (input.schedule !== undefined) {
    const schedule = record(input.schedule)
    if (schedule === undefined || !exactKeys(schedule, ['enabled', 'mode', 'cron', 'at', 'timeZone', 'maxRuns'])) return false
    if (typeof schedule.enabled !== 'boolean') return false
    if (schedule.mode !== undefined && schedule.mode !== 'cron' && schedule.mode !== 'once') return false
    if (schedule.cron !== undefined && typeof schedule.cron !== 'string') return false
    if (schedule.at !== undefined && (typeof schedule.at !== 'number' || !Number.isInteger(schedule.at))) return false
    if (schedule.maxRuns !== undefined
      && (typeof schedule.maxRuns !== 'number' || !Number.isInteger(schedule.maxRuns) || schedule.maxRuns < 1)) return false
    if (schedule.timeZone !== undefined
      && (typeof schedule.timeZone !== 'string' || !isValidTimeZone(schedule.timeZone))) return false
  }
  return true
}

function updatePatch(value: unknown): boolean {
  const patch = record(value)
  if (patch === undefined || !exactKeys(patch, ['title', 'description', 'prompt', 'workspaceId', 'mode', 'permission', 'freeze', 'handover', 'model', 'reasoningEffort', 'reuseSession', 'tags', 'attachments', 'attach'])) return false
  if (patch.attach !== undefined && normalizeStagedIds(patch.attach) === undefined) return false
  if (patch.reuseSession !== undefined && patch.reuseSession !== null && typeof patch.reuseSession !== 'boolean') return false
  for (const key of ['title', 'description', 'prompt'] as const) {
    if (!optionalString(patch[key])) return false
  }
  for (const key of ['workspaceId', 'mode', 'model', 'reasoningEffort'] as const) {
    if (patch[key] !== null && !optionalString(patch[key])) return false
  }
  if (patch.permission !== undefined && !isTaskPermission(patch.permission)) return false
  if (patch.tags !== undefined && patch.tags !== null && !isTaskTagList(patch.tags)) return false
  if (patch.attachments !== undefined && patch.attachments !== null && !isTaskAttachmentList(patch.attachments)) return false
  if (patch.freeze !== undefined && patch.freeze !== null && freezePayload(patch.freeze) === undefined) return false
  return patch.handover === undefined || patch.handover === null || handoverPayload(patch.handover) !== undefined
}

function isTagName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.trim().length <= TAG_NAME_MAX_LENGTH
}

function schedulePatch(value: unknown): boolean {
  const patch = record(value)
  return patch !== undefined
    && exactKeys(patch, ['enabled', 'mode', 'cron', 'at', 'timeZone', 'maxRuns'])
    && (patch.enabled === undefined || typeof patch.enabled === 'boolean')
    && (patch.mode === undefined || patch.mode === 'cron' || patch.mode === 'once')
    && (patch.cron === undefined || typeof patch.cron === 'string')
    // A one-shot's planned instant is a whole millisecond: a fractional or
    // non-numeric value would make the armed target ambiguous.
    && (patch.at === undefined || (typeof patch.at === 'number' && Number.isInteger(patch.at)))
    && (patch.timeZone === undefined || patch.timeZone === null
      || (typeof patch.timeZone === 'string' && isValidTimeZone(patch.timeZone)))
    && (patch.maxRuns === undefined || patch.maxRuns === null
      || (typeof patch.maxRuns === 'number' && Number.isInteger(patch.maxRuns) && patch.maxRuns >= 1))
}

export function parseActionEnvelope(value: unknown): TaskBoardActionEnvelope | undefined {
  const parsed = parseEnvelopeAction(value)
  if (parsed === undefined) return undefined
  const initiator = initiatorOf(value)
  return initiator === undefined ? parsed : { ...parsed, initiator }
}

function initiatorOf(value: unknown): string | undefined {
  const envelope = record(value)
  const id = envelope?.initiator
  return typeof id === 'string' && id.trim() !== '' && id.length <= 256 ? id : undefined
}

function parseEnvelopeAction(value: unknown): TaskBoardActionEnvelope | undefined {
  const envelope = record(value)
  if (envelope === undefined || !exactKeys(envelope, ['requestId', 'action', 'initiator'])) return undefined
  if (typeof envelope.requestId !== 'string' || envelope.requestId.trim() === '' || envelope.requestId.length > 256) return undefined
  if (envelope.initiator !== undefined && initiatorOf(value) === undefined) return undefined
  const action = record(envelope.action)
  if (action === undefined || typeof action.kind !== 'string') return undefined
  const taskId = typeof action.taskId === 'string' && action.taskId !== '' ? action.taskId : undefined
  switch (action.kind) {
    case 'import':
      if (!exactKeys(action, ['kind', 'sourceId', 'tasks'])) return undefined
      if (typeof action.sourceId !== 'string' || action.sourceId === '' || !Array.isArray(action.tasks)) return undefined
      {
        const tasks = action.tasks.map(importedTask)
        return tasks.every((task): task is TaskRecord => task !== undefined)
          ? { requestId: envelope.requestId, action: { kind: 'import', sourceId: action.sourceId, tasks } }
          : undefined
      }
    case 'create': {
      if (!exactKeys(action, ['kind', 'id', 'input'])) return undefined
      if (typeof action.id !== 'string' || action.id === '' || !createInput(action.input)) return undefined
      const input = action.input as TaskBoardCreateInput
      const freeze = input.freeze === undefined ? undefined : freezePayload(input.freeze)
      const handover = input.handover === undefined ? undefined : handoverPayload(input.handover)
      const sanitized = freeze === undefined && handover === undefined ? input : { ...input, ...(freeze === undefined ? {} : { freeze }), ...(handover === undefined ? {} : { handover }) }
      return { requestId: envelope.requestId, action: { kind: 'create', id: action.id as string, input: sanitized } }
    }
    case 'update': {
      if (!exactKeys(action, ['kind', 'taskId', 'patch'])) return undefined
      if (taskId === undefined || !updatePatch(action.patch)) return undefined
      const patch = action.patch as TaskBoardUpdatePatch
      const freeze = patch.freeze === undefined || patch.freeze === null ? patch.freeze : freezePayload(patch.freeze)
      const handover = patch.handover === undefined || patch.handover === null ? patch.handover : handoverPayload(patch.handover)
      const sanitized = ('freeze' in patch && freeze !== patch.freeze) || ('handover' in patch && handover !== patch.handover)
        ? { ...patch, ...(freeze === patch.freeze ? {} : { freeze }), ...(handover === patch.handover ? {} : { handover }) }
        : patch
      return { requestId: envelope.requestId, action: { kind: 'update', taskId, patch: sanitized } }
    }
    case 'set-parent': {
      if (!exactKeys(action, ['kind', 'taskId', 'parentId'])) return undefined
      if (taskId === undefined) return undefined
      const parentId = action.parentId
      if (parentId !== null && (typeof parentId !== 'string' || parentId.trim() === '')) return undefined
      return { requestId: envelope.requestId, action: { kind: 'set-parent', taskId, parentId } }
    }
    case 'rename-tag': {
      if (!exactKeys(action, ['kind', 'from', 'to'])) return undefined
      if (!isTagName(action.from) || !isTagName(action.to)) return undefined
      return { requestId: envelope.requestId, action: { kind: 'rename-tag', from: action.from, to: action.to } }
    }
    case 'delete-tag': {
      if (!exactKeys(action, ['kind', 'name'])) return undefined
      if (!isTagName(action.name)) return undefined
      return { requestId: envelope.requestId, action: { kind: 'delete-tag', name: action.name } }
    }
    case 'set-schedule':
      if (!exactKeys(action, ['kind', 'taskId', 'patch'])) return undefined
      return taskId !== undefined && schedulePatch(action.patch)
        ? { requestId: envelope.requestId, action: action as unknown as Extract<TaskBoardAction, { kind: 'set-schedule' }> }
        : undefined
    case 'set-parallel':
      if (!exactKeys(action, ['kind', 'parallel'])) return undefined
      return typeof action.parallel === 'number' && Number.isInteger(action.parallel) && action.parallel >= 0 && action.parallel <= BOARD_PARALLEL_MAX
        ? { requestId: envelope.requestId, action: { kind: 'set-parallel', parallel: action.parallel } }
        : undefined
    case 'move': {
      if (!exactKeys(action, ['kind', 'taskId', 'status'])) return undefined
      const status = normalizeTaskStatus(action.status)
      return taskId !== undefined && status !== undefined
        ? { requestId: envelope.requestId, action: { kind: 'move', taskId, status } }
        : undefined
    }
    case 'extension-action': {
      if (!exactKeys(action, ['kind', 'extensionId', 'action', 'taskId', 'payload'])) return undefined
      if (typeof action.extensionId !== 'string' || action.extensionId.trim() === '' || action.extensionId.length > 128) return undefined
      if (typeof action.action !== 'string' || action.action.trim() === '' || action.action.length > 128) return undefined
      if (action.taskId !== undefined && (typeof action.taskId !== 'string' || action.taskId === '')) return undefined
      if (action.payload !== undefined && !isTaskBoardExtensionPayload(action.payload)) return undefined
      return {
        requestId: envelope.requestId,
        action: {
          kind: 'extension-action',
          extensionId: action.extensionId,
          action: action.action,
          ...(action.taskId === undefined ? {} : { taskId: action.taskId }),
          ...(action.payload === undefined ? {} : { payload: action.payload }),
        },
      }
    }
    case 'record-external-outcome': {
      if (!exactKeys(action, ['kind', 'taskId', 'result', 'initiatedBy', 'summary', 'executionId', 'startedAt', 'errorCode', 'retryHint'])) return undefined
      if (taskId === undefined) return undefined
      if (action.result !== 'succeeded' && action.result !== 'failed') return undefined
      if (typeof action.initiatedBy !== 'string') return undefined
      const initiatedBy = action.initiatedBy.trim()
      // The caller must be identifiable: an unattributed external outcome is
      // the same 'state without history' the record exists to avoid.
      if (initiatedBy === '' || initiatedBy.length > EXTERNAL_INITIATOR_MAX_LENGTH) return undefined
      if (action.summary !== undefined && typeof action.summary !== 'string') return undefined
      const summary = typeof action.summary === 'string' ? action.summary.trim().slice(0, EXTERNAL_SUMMARY_MAX_LENGTH) : ''
      if (action.executionId !== undefined && (typeof action.executionId !== 'string' || action.executionId === '' || action.executionId.length > 128)) return undefined
      if (action.startedAt !== undefined && (typeof action.startedAt !== 'number' || !Number.isFinite(action.startedAt) || action.startedAt < 0)) return undefined
      for (const key of ['errorCode', 'retryHint'] as const) {
        if (action[key] !== undefined && typeof action[key] !== 'string') return undefined
      }
      const errorCode = typeof action.errorCode === 'string' ? action.errorCode.trim().slice(0, 64) : ''
      const retryHint = typeof action.retryHint === 'string' ? action.retryHint.trim().slice(0, EXTERNAL_SUMMARY_MAX_LENGTH) : ''
      return {
        requestId: envelope.requestId,
        action: {
          kind: 'record-external-outcome',
          taskId,
          result: action.result,
          initiatedBy,
          ...(summary === '' ? {} : { summary }),
          ...(action.executionId === undefined ? {} : { executionId: action.executionId as string }),
          ...(action.startedAt === undefined ? {} : { startedAt: action.startedAt as number }),
          ...(errorCode === '' ? {} : { errorCode }),
          ...(retryHint === '' ? {} : { retryHint }),
        },
      }
    }
    case 'rework': {
      if (!exactKeys(action, ['kind', 'taskId', 'instructions'])) return undefined
      if (taskId === undefined || typeof action.instructions !== 'string') return undefined
      const instructions = action.instructions.trim()
      if (instructions === '' || instructions.length > TASK_BOARD_MESSAGE_MAX_LENGTH) return undefined
      return { requestId: envelope.requestId, action: { kind: 'rework', taskId, instructions } }
    }
    case 'confirm-permission':
    case 'delete':
    case 'archive':
    case 'restore':
    case 'settle':
    case 'run':
    case 'rerun':
      if (!exactKeys(action, ['kind', 'taskId'])) return undefined
      return taskId === undefined ? undefined : { requestId: envelope.requestId, action: action as TaskBoardAction }
    default:
      return undefined
  }
}
