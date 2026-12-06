import type { TaskRecord } from '../tasks.ts'

export interface DeleteTaskResult {
  tasks: readonly TaskRecord[]
  selectionCleared: boolean
  blocked: boolean
}

export function applyDeleteTask(
  tasks: readonly TaskRecord[],
  selectedTaskId: string | undefined,
  id: string,
): DeleteTaskResult {
  if (tasks.some(task => task.parentId === id)) {
    return { tasks, selectionCleared: false, blocked: true }
  }
  const next = tasks.filter(task => task.id !== id)
  return {
    tasks: next,
    selectionCleared: selectedTaskId === id,
    blocked: false,
  }
}
