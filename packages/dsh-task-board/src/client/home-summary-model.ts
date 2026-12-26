import type { TaskBoardVisibilityPredicate } from '../core/extension.ts'
import type { TaskRecord } from '../core/tasks.ts'

export type HomeScope = 'all' | 'current'

export const HOME_SUMMARY_LIMIT = 5

export const HOME_COUNT_STATUSES = ['running', 'todo', 'failed', 'done'] as const satisfies readonly TaskRecord['status'][]

export function isHomeSummaryToggleOn(value: unknown): boolean {
  return value !== null && typeof value === 'object'
    && (value as { homeSummaryEnabled?: unknown }).homeSummaryEnabled === true
}

export interface HomeCounts {
  running: number
  todo: number
  failed: number
  done: number
}

export interface HomeSummarySelection {
  scope: HomeScope
  canUseCurrent: boolean
  counts: HomeCounts
  items: TaskRecord[]
  totalActive: number
  remainingCount: number
}

export interface HomeSummaryInput {
  tasks: readonly TaskRecord[]
  visibility?: readonly TaskBoardVisibilityPredicate[]
  scope: HomeScope
  currentWorkspaceId?: string | undefined
  boardWorkspaceIds?: readonly string[]
  limit?: number
}

export function isHomeBaseTask(task: TaskRecord, visibility: readonly TaskBoardVisibilityPredicate[] = []): boolean {
  // Matches the board default hideSubtasks view so home counts match default board columns.
  if (task.archivedAt !== undefined || task.hidden === true || task.parentId !== undefined) return false
  return visibility.every(predicate => predicate(task))
}

export function selectHomeBaseTasks(
  tasks: readonly TaskRecord[],
  visibility: readonly TaskBoardVisibilityPredicate[] = [],
): TaskRecord[] {
  return tasks.filter(task => isHomeBaseTask(task, visibility))
}

export function canUseCurrentWorkspace(
  currentWorkspaceId: string | undefined,
  boardWorkspaceIds?: readonly string[],
): boolean {
  if (currentWorkspaceId === undefined || currentWorkspaceId === '') return false
  return boardWorkspaceIds === undefined || boardWorkspaceIds.includes(currentWorkspaceId)
}

export function filterHomeTasksByScope(
  baseTasks: readonly TaskRecord[],
  scope: HomeScope,
  currentWorkspaceId: string | undefined,
): TaskRecord[] {
  if (scope !== 'current') return [...baseTasks]
  if (currentWorkspaceId === undefined) return []
  return baseTasks.filter(task => task.workspaceId === currentWorkspaceId)
}

export function countHomeTasks(scopedBaseTasks: readonly TaskRecord[]): HomeCounts {
  const counts: HomeCounts = { running: 0, todo: 0, failed: 0, done: 0 }
  for (const task of scopedBaseTasks) {
    if (task.status === 'running' || task.status === 'todo' || task.status === 'failed' || task.status === 'done') {
      counts[task.status] += 1
    }
  }
  return counts
}

function activeGroup(task: TaskRecord): number {
  if (task.needsYou === true) return 0
  if (task.status === 'running') return 1
  if (task.status === 'todo') return 2
  return 3
}

function compareActiveTasks(left: TaskRecord, right: TaskRecord): number {
  const groupDiff = activeGroup(left) - activeGroup(right)
  if (groupDiff !== 0) return groupDiff
  if (left.needsYou !== true && left.status === 'todo' && right.status === 'todo') {
    const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER
    const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER
    if (leftOrder !== rightOrder) return leftOrder < rightOrder ? -1 : 1
  }
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export function selectHomeActiveTasks(
  scopedBaseTasks: readonly TaskRecord[],
  limit: number = HOME_SUMMARY_LIMIT,
): { items: TaskRecord[]; totalActive: number; remainingCount: number } {
  const active = scopedBaseTasks.filter(
    task => task.status === 'running' || task.status === 'todo' || task.status === 'failed',
  )
  active.sort(compareActiveTasks)
  return {
    items: active.slice(0, Math.max(0, limit)),
    totalActive: active.length,
    remainingCount: Math.max(0, active.length - Math.max(0, limit)),
  }
}

export function selectHomeSummary(input: HomeSummaryInput): HomeSummarySelection {
  const canUseCurrent = canUseCurrentWorkspace(input.currentWorkspaceId, input.boardWorkspaceIds)
  const scope: HomeScope = input.scope === 'current' && canUseCurrent ? 'current' : 'all'
  const base = selectHomeBaseTasks(input.tasks, input.visibility ?? [])
  const scoped = filterHomeTasksByScope(base, scope, input.currentWorkspaceId)
  return {
    scope,
    canUseCurrent,
    counts: countHomeTasks(scoped),
    ...selectHomeActiveTasks(scoped, input.limit ?? HOME_SUMMARY_LIMIT),
  }
}
