import { freezeOf, hasOpenExecution, isTaskPermission, normalizeTags, normalizeTargetId, type TaskRecord, type TaskPermission, type TaskTag } from '../tasks.ts'
import { normalizeAttachments, type TaskAttachment } from '../attachment.ts'
import type { FreezeSnapshot } from '../freeze-snapshot.ts'
import type { TaskHandoverInput } from '../handover.ts'

export type TaskUpdatePatch = Partial<Pick<TaskRecord, 'title' | 'description' | 'prompt' | 'permission' | 'reuseSession'>> & {
  workspaceId?: string | null
  mode?: string | null
  model?: string | null
  reasoningEffort?: string | null
  freeze?: FreezeSnapshot & { redacted?: boolean } | null
  handover?: TaskHandoverInput | null
  tags?: TaskTag[] | null
  attachments?: TaskAttachment[] | null
}

export const TASK_CONTENT_FIELDS = ['title', 'description', 'prompt'] as const
export const TASK_FROZEN_FIELDS = [...TASK_CONTENT_FIELDS, 'attachments'] as const

export function hasContentPatch(patch: TaskUpdatePatch): boolean {
  return (TASK_FROZEN_FIELDS as readonly string[]).some(field => field in patch)
}

export function canEditTaskContent(task: TaskRecord): boolean {
  return task.archivedAt === undefined && !hasOpenExecution(task)
}

export function canEditTaskAttachments(task: TaskRecord): boolean {
  return task.archivedAt === undefined && task.executions.length === 0
}

function normalizePermission(
  current: TaskPermission | undefined,
  value: TaskPermission | undefined,
): TaskPermission | undefined {
  if (value === undefined) return undefined
  return isTaskPermission(value) ? value : current
}

export function applyUpdateTask(
  tasks: readonly TaskRecord[],
  id: string,
  patch: TaskUpdatePatch,
  now: number,
): readonly TaskRecord[] {
  return tasks.map(task => {
    if (task.id !== id) return task
    const {
      freeze: freezePatch,
      handover: handoverPatch,
      tags: tagsPatch,
      attachments: attachmentsPatch,
      workspaceId: _workspaceId,
      mode: _mode,
      model: _model,
      reasoningEffort: _reasoningEffort,
      ...rest
    } = patch
    const workspaceId = 'workspaceId' in patch ? normalizeTargetId(patch.workspaceId) : undefined
    const mode = 'mode' in patch ? normalizeTargetId(patch.mode) : undefined
    const permission = 'permission' in patch ? normalizePermission(task.permission, patch.permission) : undefined
    const model = 'model' in patch ? normalizeTargetId(patch.model) : undefined
    const reasoningEffort = 'reasoningEffort' in patch ? normalizeTargetId(patch.reasoningEffort) : undefined
    const next: TaskRecord = { ...task, ...rest, updatedAt: now }
    for (const field of TASK_CONTENT_FIELDS) {
      if (!(field in patch)) continue
      const value = patch[field]
      next[field] = value === undefined ? task[field] : value.trim()
    }
    // null (or a vanished key value) clears the snapshot; a present object
    // replaces it with a fresh frozenAt stamp.
    next.freeze = freezePatch == null ? undefined : freezeOf(freezePatch, now)
    next.handover = handoverPatch == null ? undefined : { ...handoverPatch, bundledAt: now }
    if ('tags' in patch) next.tags = tagsPatch == null ? undefined : normalizeTags(tagsPatch)
    if ('attachments' in patch) next.attachments = attachmentsPatch == null ? undefined : normalizeAttachments(attachmentsPatch)
    // The permission confirmation binds the exact permission value: a change
    // of the pinned permission or of the handover bundle re-arms the gate
    // (blocking confirm-then-swap escalation). handover was destructured out
    // of rest above, so the stamp survives only when explicitly kept.
    if (('permission' in patch && patch.permission !== undefined && patch.permission !== task.permission) || 'handover' in patch) {
      next.permissionConfirmedAt = undefined
    }
    // Session reuse is a boolean opt-in; false (or an explicit null from a
    // caller that needs to clear it) returns the task to one session per run.
    if ('reuseSession' in patch) next.reuseSession = patch.reuseSession === true ? true : undefined
    if (workspaceId !== undefined || 'workspaceId' in patch) next.workspaceId = workspaceId
    if (mode !== undefined || 'mode' in patch) next.mode = mode
    if (permission !== undefined || 'permission' in patch) next.permission = permission
    if (model !== undefined || 'model' in patch) next.model = model
    if (reasoningEffort !== undefined || 'reasoningEffort' in patch) next.reasoningEffort = reasoningEffort
    return next
  })
}
