/** Budget advances only when the scheduler opens an execution; skipped occurrences do not consume runs. */
import { isValidCron, isValidTimeZone, nextRunAtMs } from '../schedule.ts'
import { withSchedule, type ScheduleMode, type ScheduleRule, type ScheduleStopReason, type TaskRecord } from '../tasks.ts'

export interface SetSchedulePatch {
  enabled?: boolean
  mode?: ScheduleMode
  cron?: string
  at?: number
  timeZone?: string | null
  maxRuns?: number | null
}

export interface SetScheduleResult {
  tasks: readonly TaskRecord[]
  applied: boolean
}

export function applySetSchedule(
  tasks: readonly TaskRecord[],
  id: string,
  patch: SetSchedulePatch,
  now: number,
  hostTimeZone: string,
): SetScheduleResult {
  const task = tasks.find(candidate => candidate.id === id)
  if (task === undefined || task.archivedAt !== undefined) return { tasks, applied: false }
  const current = task.schedule
  const mode: ScheduleMode = patch.mode ?? current?.mode ?? 'cron'
  const timeZone = patch.timeZone === undefined ? current?.timeZone : patch.timeZone ?? undefined
  if (timeZone !== undefined && !isValidTimeZone(timeZone)) return { tasks, applied: false }
  const enabled = patch.enabled ?? current?.enabled ?? false
  const restart = (enabled && current?.enabled !== true) || (current?.mode ?? 'cron') !== mode
  const runCount = restart ? 0 : current?.runCount ?? 0
  const effectiveZone = timeZone ?? hostTimeZone
  const cleared = restart
    ? { endedAt: undefined, endedReason: undefined, skippedAt: undefined, skippedReason: undefined }
    : { endedAt: current?.endedAt, endedReason: current?.endedReason, skippedAt: current?.skippedAt, skippedReason: current?.skippedReason }

  if (mode === 'once') {
    const at = patch.at ?? current?.at
    if (at === undefined || !Number.isInteger(at)) return { tasks, applied: false }
    // A one-shot is armed for a FUTURE instant: re-arming one at or before
    // "now" would fire on the next tick, which is not what the user chose. A
    // disabled rule may keep a stored past instant as the record of its plan.
    if (enabled && at <= now) return { tasks, applied: false }
    return {
      tasks: tasks.map(candidate => candidate.id !== id ? candidate : withSchedule(candidate, {
        enabled,
        mode: 'once',
        at,
        cron: undefined,
        maxRuns: undefined,
        timeZone: timeZone ?? undefined,
        nextRunAt: enabled ? at : undefined,
        runCount,
        ...cleared,
      }, now)),
      applied: true,
    }
  }

  const cron = (patch.cron ?? current?.cron ?? '').trim()
  if (cron === '' || !isValidCron(cron)) return { tasks, applied: false }
  const maxRuns = ('maxRuns' in patch ? patch.maxRuns : current?.maxRuns) ?? undefined
  if (maxRuns !== undefined && (!Number.isInteger(maxRuns) || maxRuns < 1)) return { tasks, applied: false }
  const spent = maxRuns !== undefined && runCount >= maxRuns
  const armed = enabled && !spent
  const nextRunAt = armed ? nextRunAtMs(cron, now, effectiveZone) : undefined
  if (armed && nextRunAt === undefined) return { tasks, applied: false }
  const exhausted = enabled && spent
  return {
    tasks: tasks.map(candidate => candidate.id !== id ? candidate : withSchedule(candidate, {
      enabled: armed,
      mode: 'cron',
      cron,
      at: undefined,
      maxRuns,
      timeZone: timeZone ?? undefined,
      nextRunAt,
      runCount,
      ...(exhausted ? { endedAt: now, endedReason: 'limit' as const } : cleared),
    }, now)),
    applied: true,
  }
}

export function applyScheduleNextRun(
  tasks: readonly TaskRecord[],
  id: string,
  nextRunAt: number | undefined,
  lastTriggeredAt: number | undefined,
  now: number,
): readonly TaskRecord[] {
  return tasks.map(task =>
    task.id === id && task.archivedAt === undefined && task.schedule !== undefined
      ? withSchedule(task, { nextRunAt, lastTriggeredAt }, now)
      : task)
}

export interface ScheduleProgress {
  consumed: number
  nextRunAt?: number
  lastTriggeredAt?: number
  endedReason?: ScheduleStopReason
  skippedReason?: ScheduleStopReason
}

export function applyScheduleRefund(
  tasks: readonly TaskRecord[],
  id: string,
  now: number,
  hostTimeZone: string,
): readonly TaskRecord[] {
  return tasks.map(task => {
    if (task.id !== id || task.archivedAt !== undefined || task.schedule === undefined) return task
    const rule = task.schedule
    const runCount = Math.max(rule.runCount - 1, 0)
    if (rule.mode === 'once') {
      return withSchedule(task, {
        enabled: false,
        runCount,
        nextRunAt: undefined,
        endedAt: now,
        endedReason: 'launch-failed',
        skippedAt: undefined,
        skippedReason: undefined,
      }, now)
    }
    const refunded = withSchedule(task, {
      runCount,
      skippedAt: now,
      skippedReason: 'launch-failed',
    }, now)
    if (rule.nextRunAt !== undefined || rule.endedReason !== 'limit') return refunded
    const cron = rule.cron ?? ''
    const next = cron === '' ? undefined : nextRunAtMs(cron, now, rule.timeZone ?? hostTimeZone)
    return withSchedule(refunded, next === undefined
      ? { enabled: false, endedAt: now, endedReason: 'no-target' }
      : { enabled: true, nextRunAt: next, endedAt: undefined, endedReason: undefined }, now)
  })
}

export function applyScheduleProgress(
  tasks: readonly TaskRecord[],
  id: string,
  progress: ScheduleProgress,
  now: number,
): readonly TaskRecord[] {
  return tasks.map(task => {
    if (task.id !== id || task.archivedAt !== undefined || task.schedule === undefined) return task
    const patch: Partial<ScheduleRule> = {
      runCount: task.schedule.runCount + progress.consumed,
      nextRunAt: progress.nextRunAt,
      ...(progress.lastTriggeredAt === undefined ? {} : { lastTriggeredAt: progress.lastTriggeredAt }),
      ...(progress.endedReason === undefined ? {} : { enabled: false, endedAt: now, endedReason: progress.endedReason }),
      ...(progress.skippedReason === undefined ? {} : { skippedAt: now, skippedReason: progress.skippedReason }),
    }
    return withSchedule(task, patch, now)
  })
}
