import type { ExecutionOutcome, ExecutionRecord, TaskRecord } from './tasks.ts'

export const SUBTASK_DEPTH_MIN = 1
export const SUBTASK_DEPTH_MAX = 3
export const DEFAULT_SUBTASK_DEPTH = 1

export function normalizeSubtaskDepth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SUBTASK_DEPTH
  const depth = Math.trunc(value)
  if (depth < SUBTASK_DEPTH_MIN) return SUBTASK_DEPTH_MIN
  if (depth > SUBTASK_DEPTH_MAX) return SUBTASK_DEPTH_MAX
  return depth
}

export function isExecutionOutcome(value: unknown): value is ExecutionOutcome {
  return value === 'succeeded' || value === 'failed' || value === 'cancelled'
}

export interface LineageIndex {
  readonly byId: ReadonlyMap<string, TaskRecord>
  readonly childrenByParent: ReadonlyMap<string, readonly TaskRecord[]>
}

export function buildLineageIndex(tasks: readonly TaskRecord[]): LineageIndex {
  const byId = new Map<string, TaskRecord>()
  const childrenByParent = new Map<string, TaskRecord[]>()
  for (const task of tasks) {
    byId.set(task.id, task)
    if (task.parentId === undefined) continue
    const siblings = childrenByParent.get(task.parentId)
    if (siblings === undefined) childrenByParent.set(task.parentId, [task])
    else siblings.push(task)
  }
  return { byId, childrenByParent }
}

function indexOf(tasks: readonly TaskRecord[]): Map<string, TaskRecord> {
  return new Map(tasks.map(task => [task.id, task]))
}

export function ancestorChain(tasks: readonly TaskRecord[], task: TaskRecord, lineage?: LineageIndex): TaskRecord[] {
  const index = lineage?.byId ?? indexOf(tasks)
  const chain: TaskRecord[] = []
  const seen = new Set<string>([task.id])
  let current = task.parentId === undefined ? undefined : index.get(task.parentId)
  while (current !== undefined && chain.length < tasks.length) {
    if (seen.has(current.id)) break
    seen.add(current.id)
    chain.push(current)
    current = current.parentId === undefined ? undefined : index.get(current.parentId)
  }
  return chain
}

export function taskDepth(tasks: readonly TaskRecord[], id: string, lineage?: LineageIndex): number {
  const task = (lineage?.byId ?? indexOf(tasks)).get(id)
  return task === undefined ? 0 : ancestorChain(tasks, task, lineage).length
}

export function directSubtasks(tasks: readonly TaskRecord[], id: string, lineage?: LineageIndex): TaskRecord[] {
  if (lineage !== undefined) return [...(lineage.childrenByParent.get(id) ?? [])]
  return tasks.filter(task => task.parentId === id)
}

export function descendantTasks(tasks: readonly TaskRecord[], id: string, maxSubtaskDepth: number, lineage?: LineageIndex): TaskRecord[] {
  const visited = new Set<string>([id])
  const found: TaskRecord[] = []
  let frontier = [id]
  for (let depth = 1; depth <= maxSubtaskDepth && frontier.length > 0; depth += 1) {
    const next: string[] = []
    for (const parentId of frontier) {
      const children = lineage === undefined
        ? tasks.filter(task => task.parentId === parentId)
        : lineage.childrenByParent.get(parentId) ?? []
      for (const task of children) {
        if (visited.has(task.id)) continue
        visited.add(task.id)
        found.push(task)
        next.push(task.id)
      }
    }
    frontier = next
  }
  return found
}

export function subtreeHeight(tasks: readonly TaskRecord[], id: string, visited: ReadonlySet<string> = new Set<string>(), lineage?: LineageIndex): number {
  if (visited.has(id)) return 0
  const seen = new Set([...visited, id])
  const children = directSubtasks(tasks, id, lineage)
  if (children.length === 0) return 0
  let height = 0
  for (const child of children) height = Math.max(height, 1 + subtreeHeight(tasks, child.id, seen, lineage))
  return Math.min(height, SUBTASK_DEPTH_MAX)
}

export type ParentLinkRejection =
  | 'unknown-task'
  | 'unknown-parent'
  | 'archived-parent'
  | 'self-parent'
  | 'cycle'
  | 'depth-exceeded'

export interface ParentLinkCheck {
  ok: boolean
  reason?: ParentLinkRejection
}

export function checkParentLink(
  tasks: readonly TaskRecord[],
  childId: string,
  parentId: string | null,
  maxSubtaskDepth: number,
  lineage?: LineageIndex,
): ParentLinkCheck {
  const child = lineage === undefined ? tasks.find(task => task.id === childId) : lineage.byId.get(childId)
  if (child === undefined) return { ok: false, reason: 'unknown-task' }
  if (parentId === null || parentId === '') return { ok: true }
  if (parentId === childId) return { ok: false, reason: 'self-parent' }
  const parent = lineage === undefined ? tasks.find(task => task.id === parentId) : lineage.byId.get(parentId)
  if (parent === undefined) return { ok: false, reason: 'unknown-parent' }
  if (parent.archivedAt !== undefined) return { ok: false, reason: 'archived-parent' }
  if (descendantTasks(tasks, childId, Math.max(SUBTASK_DEPTH_MAX, maxSubtaskDepth, tasks.length), lineage).some(task => task.id === parentId)) return { ok: false, reason: 'cycle' }
  const depth = taskDepth(tasks, parentId, lineage) + 1 + subtreeHeight(tasks, childId, new Set<string>(), lineage)
  if (depth > maxSubtaskDepth) return { ok: false, reason: 'depth-exceeded' }
  return { ok: true }
}

export function cascadeTargets(tasks: readonly TaskRecord[], rootId: string): TaskRecord[] {
  const root = tasks.find(task => task.id === rootId)
  return root === undefined ? [] : [root]
}

export function subtreeTasks(tasks: readonly TaskRecord[], id: string, maxSubtaskDepth: number): TaskRecord[] {
  const root = tasks.find(task => task.id === id)
  return root === undefined ? [] : [root, ...descendantTasks(tasks, id, maxSubtaskDepth)]
}

export function isOutstanding(task: TaskRecord): boolean {
  return task.status !== 'done'
}

export function outstandingDescendants(
  tasks: readonly TaskRecord[],
  rootId: string,
  maxSubtaskDepth: number,
): TaskRecord[] {
  return descendantTasks(tasks, rootId, maxSubtaskDepth)
    .filter(task => task.archivedAt === undefined && isOutstanding(task))
}

export function hasOutstandingDescendants(
  tasks: readonly TaskRecord[],
  rootId: string,
  maxSubtaskDepth: number,
): boolean {
  return outstandingDescendants(tasks, rootId, maxSubtaskDepth).length > 0
}

export const LIANGSHEN_PRESET_ID = 'liangshen'

export const DEFAULT_PARENT_DISPATCH_PRESET = LIANGSHEN_PRESET_ID

export function resolveParentDispatchPreset(preset: string | undefined): string {
  const trimmed = preset?.trim() ?? ''
  return trimmed === '' ? DEFAULT_PARENT_DISPATCH_PRESET : trimmed
}

export const LEGACY_AGENT_TEAMS_TOOL = 'spawn_teammate'

export const LEGACY_AGENT_TEAMS_REASON = 'this deployment runs the legacy Agent Teams runtime, which cannot dispatch a card that has unfinished subtasks under the ' + LIANGSHEN_PRESET_ID + ' preset; disable that runtime and restart the Host, or finish the subtasks before running'

export function isLegacyAgentTeamsReason(reason: string): boolean {
  return reason === LEGACY_AGENT_TEAMS_REASON
}

export function joinsCascadeRun(task: TaskRecord, rootId: string): boolean {
  return task.id === rootId || isOutstanding(task)
}

export interface OpenCascadeChild {
  taskId: string
  execution: ExecutionRecord
}

export function openGroupExecution(task: TaskRecord, runGroupId: string): ExecutionRecord | undefined {
  return task.executions.find(execution => execution.runGroupId === runGroupId && execution.endedAt === undefined)
}

export function pendingCascadeChildren(
  tasks: readonly TaskRecord[],
  parentTaskId: string,
  runGroupId: string,
): OpenCascadeChild[] {
  const pending: OpenCascadeChild[] = []
  for (const task of tasks) {
    if (task.parentId !== parentTaskId) continue
    const execution = openGroupExecution(task, runGroupId)
    if (execution !== undefined) pending.push({ taskId: task.id, execution })
  }
  return pending
}

export function combineCascadeOutcome(
  entries: readonly { result: ExecutionOutcome; error?: string }[],
): { result: ExecutionOutcome; error: string | undefined } {
  let result: ExecutionOutcome = 'succeeded'
  let error: string | undefined
  for (const entry of entries) {
    if (entry.result === 'failed') {
      if (result !== 'failed') error = undefined
      result = 'failed'
      if (error === undefined && entry.error !== undefined && entry.error !== '') error = entry.error
      continue
    }
    if (entry.result === 'cancelled') {
      if (result === 'succeeded') result = 'cancelled'
      if (error === undefined && entry.error !== undefined && entry.error !== '') error = entry.error
    }
  }
  return error === undefined ? { result, error: undefined } : { result, error }
}

export function effectiveTaskPermission(task: TaskRecord): TaskRecord['permission'] {
  return task.handover?.permission ?? task.permission
}

export function resolveExecutionTargets(
  task: TaskRecord,
  tasks: readonly TaskRecord[],
  maxSubtaskDepth: number = SUBTASK_DEPTH_MAX,
): TaskRecord {
  if (task.parentId === undefined) return task
  const chain = [task, ...ancestorChain(tasks, task).slice(0, maxSubtaskDepth)]
  const first = (key: 'workspaceId' | 'mode' | 'model' | 'reasoningEffort', candidates: readonly TaskRecord[]): string | undefined => {
    for (const candidate of candidates) {
      const value = candidate[key]
      if (value !== undefined) return value
    }
    return undefined
  }
  const boundary = chain.findIndex(candidate => candidate.model !== undefined)
  const effortChain = boundary === -1 ? chain : chain.slice(0, boundary + 1)
  const own = effectiveTaskPermission(task)
  const owner = own === undefined
    ? chain.slice(1).find(candidate => effectiveTaskPermission(candidate) !== undefined)
    : undefined
  return {
    ...task,
    workspaceId: first('workspaceId', chain),
    mode: first('mode', chain),
    model: first('model', chain),
    reasoningEffort: first('reasoningEffort', effortChain),
    permission: own ?? (owner === undefined ? undefined : effectiveTaskPermission(owner)),
    permissionConfirmedAt: own === undefined ? owner?.permissionConfirmedAt : task.permissionConfirmedAt,
  }
}
