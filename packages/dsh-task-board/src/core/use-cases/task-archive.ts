import { DEFAULT_SUBTASK_DEPTH, ancestorChain, descendantTasks, normalizeSubtaskDepth } from '../subtask.ts'
import type { TaskRecord } from '../tasks.ts'
import { ARCHIVABLE_STATUSES } from '../tasks.ts'

export interface ArchiveTaskResult {
  tasks: readonly TaskRecord[]
  archived: boolean
}

function groupIds(tasks: readonly TaskRecord[], id: string, maxSubtaskDepth: number, withAncestors: boolean): Set<string> {
  const target = tasks.find(task => task.id === id)
  const ids = new Set<string>([id])
  for (const task of descendantTasks(tasks, id, normalizeSubtaskDepth(maxSubtaskDepth))) ids.add(task.id)
  if (withAncestors && target !== undefined) {
    for (const ancestor of ancestorChain(tasks, target)) ids.add(ancestor.id)
  }
  return ids
}

export function applyArchiveTask(
  tasks: readonly TaskRecord[],
  id: string,
  now: number,
  maxSubtaskDepth: number = DEFAULT_SUBTASK_DEPTH,
): ArchiveTaskResult {
  const target = tasks.find(task => task.id === id)
  if (target === undefined || target.archivedAt !== undefined) return { tasks, archived: false }
  const ids = groupIds(tasks, id, maxSubtaskDepth, false)
  const declining = tasks.some(task => ids.has(task.id) && !(ARCHIVABLE_STATUSES as readonly string[]).includes(task.status))
  if (declining) return { tasks, archived: false }
  let applied = false
  const next = tasks.map(task => {
    if (!ids.has(task.id) || task.archivedAt !== undefined) return task
    applied = true
    const schedule = task.schedule === undefined
      ? undefined
      : { ...task.schedule, enabled: false, nextRunAt: undefined }
    return {
      ...task,
      ...(schedule === undefined ? {} : { schedule }),
      archivedAt: now,
      updatedAt: now,
    }
  })
  return { tasks: next, archived: applied }
}

export function applyRestoreTask(
  tasks: readonly TaskRecord[],
  id: string,
  now: number,
  maxSubtaskDepth: number = DEFAULT_SUBTASK_DEPTH,
): ArchiveTaskResult {
  const target = tasks.find(task => task.id === id)
  if (target === undefined || target.archivedAt === undefined) return { tasks, archived: false }
  const ids = groupIds(tasks, id, maxSubtaskDepth, true)
  let applied = false
  const next = tasks.map(task => {
    if (!ids.has(task.id) || task.archivedAt === undefined) return task
    applied = true
    const { archivedAt: _archived, ...rest } = task
    return { ...rest, updatedAt: now }
  })
  return { tasks: next, archived: applied }
}
