import { isValidCron, isValidTimeZone, nextRunAtMs, resolveHostTimeZone } from '../schedule.ts'
import { DEFAULT_SUBTASK_DEPTH, normalizeSubtaskDepth, taskDepth } from '../subtask.ts'
import { resolveCardTargets, type CardDefaults } from '../card-defaults.ts'
import { createTask, isTaskPermission, withSchedule, type NewTaskInput, type TaskRecord } from '../tasks.ts'

export interface CreateTaskResult {
  task: TaskRecord | undefined
  tasks: readonly TaskRecord[]
  error?: string
}

export function applyCreateTask(
  tasks: readonly TaskRecord[],
  input: NewTaskInput,
  now: number,
  id: string,
  maxSubtaskDepth: number = DEFAULT_SUBTASK_DEPTH,
  hostTimeZone: string = resolveHostTimeZone(),
  cardDefaults?: CardDefaults,
): CreateTaskResult {
  if (input.title.trim() === '') return { task: undefined, tasks, error: 'title is required' }
  const limit = normalizeSubtaskDepth(maxSubtaskDepth)
  let parent: TaskRecord | undefined
  if (input.parentId !== undefined) {
    parent = tasks.find(task => task.id === input.parentId)
    if (parent === undefined) return { task: undefined, tasks, error: 'parent task not found' }
    if (parent.archivedAt !== undefined) return { task: undefined, tasks, error: 'parent task is archived' }
    if (taskDepth(tasks, parent.id) + 1 > limit) {
      return { task: undefined, tasks, error: `subtask depth limit (${limit}) exceeded` }
    }
  }
  const seed = resolveCardTargets(
    input.applyCardDefaults === true ? cardDefaults : undefined,
    parent === undefined ? undefined : { kind: 'parent', task: parent },
    { mode: input.mode, permission: input.permission, model: input.model, reasoningEffort: input.reasoningEffort },
  )
  const effective: NewTaskInput = {
    ...input,
    workspaceId: input.workspaceId ?? parent?.workspaceId,
    mode: seed.mode,
    permission: isTaskPermission(seed.permission) ? seed.permission : undefined,
    model: seed.model,
    reasoningEffort: seed.reasoningEffort,
  }
  let task = createTask(effective, now, id)
  // Arm the requested schedule (new-task dialog). The Host wire gate already
  // rejects a malformed enabled plan; this arm re-checks it so a direct caller
  // (a test or an embedder) cannot persist an unusable rule either.
  const requested = input.schedule
  if (requested?.enabled === true) {
    const requestedZone = requested.timeZone
    if (requestedZone !== undefined && !isValidTimeZone(requestedZone)) {
      return { task: undefined, tasks, error: 'invalid schedule time zone' }
    }
    if (requested.mode === 'once') {
      const at = requested.at
      if (at === undefined || !Number.isInteger(at) || at <= now) {
        return { task: undefined, tasks, error: 'invalid schedule instant' }
      }
      task = withSchedule(task, {
        enabled: true,
        mode: 'once',
        at,
        timeZone: requestedZone,
        nextRunAt: at,
        runCount: 0,
      }, now)
    } else {
      const cron = (requested.cron ?? '').trim()
      if (cron !== '' && isValidCron(cron)) {
        const maxRuns = requested.maxRuns
        if (maxRuns !== undefined && (!Number.isInteger(maxRuns) || maxRuns < 1)) {
          return { task: undefined, tasks, error: 'invalid schedule run cap' }
        }
        const zone = requestedZone ?? hostTimeZone
        const nextRunAt = nextRunAtMs(cron, now, zone)
        if (nextRunAt !== undefined) {
          task = withSchedule(task, { enabled: true, mode: 'cron', cron, maxRuns, timeZone: requestedZone, nextRunAt, runCount: 0 }, now)
        }
      }
    }
  }
  return { task, tasks: [...tasks, task] }
}
