import { DEFAULT_SUBTASK_DEPTH, checkParentLink, normalizeSubtaskDepth, type ParentLinkRejection } from '../subtask.ts'
import type { TaskRecord } from '../tasks.ts'

export interface SetParentResult {
  tasks: readonly TaskRecord[]
  applied: boolean
  error?: string
}

const REJECTION_TEXT: Record<ParentLinkRejection, string> = {
  'unknown-task': 'task not found',
  'unknown-parent': 'parent task not found',
  'archived-parent': 'parent task is archived',
  'self-parent': 'a task cannot be its own parent',
  'cycle': 'a task cannot be attached under its own subtask',
  'depth-exceeded': 'subtask depth limit exceeded',
}

export function applySetParent(
  tasks: readonly TaskRecord[],
  id: string,
  parentId: string | null,
  now: number,
  maxSubtaskDepth: number = DEFAULT_SUBTASK_DEPTH,
): SetParentResult {
  const task = tasks.find(candidate => candidate.id === id)
  if (task === undefined) return { tasks, applied: false, error: REJECTION_TEXT['unknown-task'] }
  if (task.archivedAt !== undefined) return { tasks, applied: false, error: 'archived task is read-only' }
  if (task.executions.some(execution => execution.endedAt === undefined)) {
    return { tasks, applied: false, error: 'running task cannot be re-parented' }
  }
  const check = checkParentLink(tasks, id, parentId, normalizeSubtaskDepth(maxSubtaskDepth))
  if (!check.ok) return { tasks, applied: false, error: REJECTION_TEXT[check.reason ?? 'unknown-task'] }
  const nextParentId = parentId === null || parentId === '' ? undefined : parentId
  if (nextParentId === task.parentId) return { tasks: [...tasks], applied: true }
  return {
    tasks: tasks.map(candidate => candidate.id === id ? { ...candidate, parentId: nextParentId, updatedAt: now } : candidate),
    applied: true,
  }
}
