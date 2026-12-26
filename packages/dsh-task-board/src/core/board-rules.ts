import { hasOpenExecution, type ExecutionOutcome, type TaskRecord, type TaskStatus } from './tasks.ts'

export const BOARD_REVIEW_HOLD_MS = 4_000
export const BOARD_LAST_REPLY_MAX_LENGTH = 1_500
export const BOARD_CONTEXT_MARKER = '\n\n---\n[Board context]'
export const BOARD_PARALLEL_MAX = 20
export const DEFAULT_BOARD_PARALLEL = 0
export const BOARD_SIBLINGS_MAX = 15

export function normalizeParallel(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return DEFAULT_BOARD_PARALLEL
  return Math.min(value, BOARD_PARALLEL_MAX)
}

export function clipLastReply(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= BOARD_LAST_REPLY_MAX_LENGTH ? trimmed : trimmed.slice(0, BOARD_LAST_REPLY_MAX_LENGTH)
}

export function normalizeLastReply(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const clipped = clipLastReply(value)
  return clipped === '' ? undefined : clipped
}

export function isPendingInputBlocked(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0
}

export function chatStopHoldStatus(outcome: ExecutionOutcome): TaskStatus {
  return outcome === 'failed' ? 'failed' : 'running'
}

export function chatStopReviewStatus(outcome: ExecutionOutcome): TaskStatus {
  return outcome === 'failed' ? 'failed' : 'done'
}

export function splitBoardContext(text: string): { body: string; context?: string } {
  const markerIndex = text.indexOf(BOARD_CONTEXT_MARKER)
  let bodyEnd = -1
  let tailStart = -1
  if (markerIndex >= 0) {
    bodyEnd = markerIndex
    tailStart = markerIndex + BOARD_CONTEXT_MARKER.length
  } else {
    const lineMatch = /^[ \t]*\[Board context\][^\n]*$/m.exec(text)
    if (lineMatch !== null && lineMatch.index !== undefined) {
      bodyEnd = lineMatch.index
      tailStart = lineMatch.index + lineMatch[0].length
    }
  }
  if (bodyEnd < 0) return { body: text }
  const body = text.slice(0, bodyEnd).trimEnd()
  const context = text.slice(tailStart).trim()
  return context === '' ? { body } : { body, context }
}

function quoteTitle(title: string): string {
  const clipped = title.replace(/\s+/g, ' ').trim().slice(0, 80)
  return `"${clipped}"`
}

const CONTEXT_COLUMN_ORDER: readonly TaskStatus[] = ['todo', 'running', 'failed']

export function buildBoardContextBlock(
  task: TaskRecord,
  options: { siblings?: readonly Pick<TaskRecord, 'id' | 'title' | 'status'>[] } = {},
): string {
  const lines = [
    'Added by the DSH task board; the task itself is everything above the [Board context] marker.',
    `This session belongs to card ${task.id} ${quoteTitle(task.title)} on the Host task board; at start its column is ${task.status}.`,
    'The Host moves this card automatically: while this session works it stays in running, a pending user prompt marks needsYou, and once a stop holds for 4 seconds the Host moves this card to done with your last reply.',
    'A person may still move this card back to todo or another column, but do not mark this card done yourself. Use task_board_get to read current card state.',
  ]
  if (task.workspaceId !== undefined && task.workspaceId !== '') {
    lines.push(`It runs in workspace ${task.workspaceId}.`)
  }
  const others = (options.siblings ?? []).filter(item => item.id !== task.id && item.status !== 'done')
  if (others.length === 0) {
    lines.push('No other open cards on this board.')
  } else {
    lines.push('Other open cards on this board:')
    for (const column of CONTEXT_COLUMN_ORDER) {
      const group = others.filter(item => item.status === column)
      if (group.length === 0) continue
      const shown = group.slice(0, BOARD_SIBLINGS_MAX).map(item => `${item.id} ${quoteTitle(item.title)}`)
      if (group.length > shown.length) shown.push(`... ${String(group.length - shown.length)} more`)
      lines.push(`- ${column}: ${shown.join('; ')}`)
    }
  }
  return `${BOARD_CONTEXT_MARKER}\n${lines.join('\n')}`
}

export function appendFollowUpBoardContext(text: string, task: Pick<TaskRecord, 'id' | 'title'>): string {
  return `${text}${BOARD_CONTEXT_MARKER} Card ${task.id} ${quoteTitle(task.title)} is back in running (in progress). Read current state with task_board_get; the user moves cards to done.`
}

function byPosition(a: { task: TaskRecord; index: number }, b: { task: TaskRecord; index: number }): number {
  const ao = a.task.order ?? Number.MAX_SAFE_INTEGER
  const bo = b.task.order ?? Number.MAX_SAFE_INTEGER
  return ao - bo || a.index - b.index
}

function positionedColumn(tasks: readonly TaskRecord[], status: TaskStatus, excludeId?: string): TaskRecord[] {
  return tasks
    .map((task, index) => ({ task, index }))
    .filter(entry => entry.task.status === status && entry.task.archivedAt === undefined && entry.task.id !== excludeId)
    .sort(byPosition)
    .map(entry => entry.task)
}

export function placeTaskInColumn(
  tasks: readonly TaskRecord[],
  taskId: string,
  status: TaskStatus,
  now: number,
  index?: number,
): TaskRecord[] {
  const target = tasks.find(task => task.id === taskId)
  if (target === undefined) return [...tasks]
  const from = target.status
  const others = positionedColumn(tasks, status, taskId)
  const at = index === undefined
    ? (from === status ? Math.min(target.order ?? others.length, others.length) : others.length)
    : Math.min(Math.max(0, Math.trunc(index)), others.length)
  others.splice(at, 0, target)
  const updates = new Map<string, TaskRecord>()
  others.forEach((item, position) => {
    updates.set(item.id, item.id === taskId
      ? { ...item, status, order: position, updatedAt: now, movedAt: now, needsYou: undefined, error: undefined }
      : { ...item, order: position })
  })
  if (from !== status) {
    positionedColumn(tasks, from, taskId).forEach((item, position) => {
      const current = updates.get(item.id) ?? item
      updates.set(item.id, { ...current, order: position })
    })
  }
  return tasks.map(task => updates.get(task.id) ?? task)
}

export function planParallelTopUp(
  tasks: readonly TaskRecord[],
  parallel: number,
  excludedIds?: ReadonlySet<string>,
): string[] {
  const limit = normalizeParallel(parallel)
  if (limit === 0) return []
  const busy = tasks.filter(task => task.archivedAt === undefined && task.status === 'running').length
  const free = limit - busy
  if (free <= 0) return []
  const candidates = tasks
    .map((task, index) => ({ task, index }))
    .filter(entry => entry.task.archivedAt === undefined
      && entry.task.status === 'todo'
      && !hasOpenExecution(entry.task)
      && entry.task.error === undefined
      && excludedIds?.has(entry.task.id) !== true)
    .sort(byPosition)
  return candidates.slice(0, free).map(entry => entry.task.id)
}
