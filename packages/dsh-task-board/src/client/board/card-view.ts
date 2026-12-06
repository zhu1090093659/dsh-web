import { hasOpenExecution, type ExecutionOutcome, type ExecutionRecord, type TaskRecord, type TaskStatus } from '../../core/tasks.ts'
import type { TaskBoardKey } from '../locales.ts'

export interface TitleParts {
  kind?: string
  text: string
}

const KIND_PREFIX = /^\[([^[\]\n]{1,24})\]\s*[:\uFF1A]?\s*/

export function splitTitleKind(summary: string): TitleParts {
  const match = KIND_PREFIX.exec(summary)
  if (match === null) return { text: summary }
  const kind = (match[1] ?? '').trim()
  const text = summary.slice(match[0].length).trim()
  if (kind === '' || text === '') return { text: summary }
  return { kind, text }
}

export type CardTone = 'running' | ExecutionOutcome

export interface CardOutcome {
  tone?: CardTone
  latest?: ExecutionRecord
  declared: boolean
}

export function cardOutcome(task: TaskRecord, archived: boolean): CardOutcome {
  const latest = task.executions[task.executions.length - 1]
  if (latest === undefined) return { declared: false }
  if (hasOpenExecution(task)) return archived ? { latest, declared: false } : { tone: 'running', latest, declared: false }
  const result = latest.result
  if (archived || result === undefined) return { latest, declared: false }
  const declared = (task.status === 'done' && result !== 'succeeded') || (task.status === 'failed' && result === 'succeeded')
  return { tone: result, latest, declared }
}

export const RESULT_KEY: Record<ExecutionOutcome, TaskBoardKey> = {
  succeeded: 'card.result.succeeded',
  failed: 'card.result.failed',
  cancelled: 'card.result.cancelled',
}

export interface CardTimeline {
  key: TaskBoardKey
  at: number
}

export function cardTimeline(task: TaskRecord, archived: boolean): CardTimeline {
  if (archived && task.archivedAt !== undefined) return { key: 'card.time.archived', at: task.archivedAt }
  const open = task.executions.find(execution => execution.endedAt === undefined)
  if (open !== undefined) return { key: 'card.time.started', at: open.startedAt }
  if (task.status === 'done' || task.status === 'failed') {
    const latest = task.executions[task.executions.length - 1]
    if (latest?.endedAt !== undefined) return { key: 'card.time.settled', at: latest.endedAt }
    return { key: 'card.time.updated', at: task.updatedAt }
  }
  if (task.status === 'backlog' || task.status === 'todo') return { key: 'card.time.created', at: task.createdAt }
  return { key: 'card.time.updated', at: task.updatedAt }
}

export type RecencyGroup = 'today' | 'week' | 'earlier'

export const RECENCY_GROUPS: readonly RecencyGroup[] = ['today', 'week', 'earlier']

export const RECENCY_KEY: Record<RecencyGroup, TaskBoardKey> = {
  today: 'board.group.today',
  week: 'board.group.week',
  earlier: 'board.group.earlier',
}

const DAY_FORMATS = new Map<string, Intl.DateTimeFormat>()

function dayKey(ms: number, timeZone: string | undefined): string {
  const key = timeZone ?? ''
  let format = DAY_FORMATS.get(key)
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', ...(timeZone === undefined ? {} : { timeZone }) })
    } catch {
      format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' })
    }
    DAY_FORMATS.set(key, format)
  }
  return format.format(new Date(ms))
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

export function recencyGroup(at: number, now: number, timeZone?: string): RecencyGroup {
  if (dayKey(at, timeZone) === dayKey(now, timeZone)) return 'today'
  if (now - at < WEEK_MS) return 'week'
  return 'earlier'
}

export interface RecencyBucket<T> {
  group: RecencyGroup
  items: T[]
}

export function groupByRecency<T>(items: readonly T[], at: (item: T) => number, now: number, timeZone?: string): RecencyBucket<T>[] {
  const sorted = [...items].sort((left, right) => at(right) - at(left))
  const buckets = new Map<RecencyGroup, T[]>()
  for (const item of sorted) {
    const group = recencyGroup(at(item), now, timeZone)
    const list = buckets.get(group) ?? []
    list.push(item)
    buckets.set(group, list)
  }
  return RECENCY_GROUPS.filter(group => buckets.has(group)).map(group => ({ group, items: buckets.get(group)! }))
}

export const DEFAULT_COMPACT_COLUMNS: readonly TaskStatus[] = ['done']

export const COMPACT_COLUMNS_KEY = 'dsh.taskBoard.compactColumns.v1'

const STATUSES: readonly TaskStatus[] = ['backlog', 'todo', 'running', 'done', 'failed']

export function readCompactColumns(storage: Pick<Storage, 'getItem'> | undefined): TaskStatus[] {
  try {
    const raw = storage?.getItem(COMPACT_COLUMNS_KEY)
    if (raw === null || raw === undefined) return [...DEFAULT_COMPACT_COLUMNS]
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return [...DEFAULT_COMPACT_COLUMNS]
    return STATUSES.filter(status => parsed.includes(status))
  } catch {
    return [...DEFAULT_COMPACT_COLUMNS]
  }
}

export function writeCompactColumns(storage: Pick<Storage, 'setItem'> | undefined, columns: readonly TaskStatus[]): void {
  try {
    storage?.setItem(COMPACT_COLUMNS_KEY, JSON.stringify(STATUSES.filter(status => columns.includes(status))))
  } catch {
  }
}
