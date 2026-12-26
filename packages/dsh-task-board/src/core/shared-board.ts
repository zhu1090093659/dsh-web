import { createTask, isTaskStatus, hasOpenExecution, normalizeTaskStatus, type TaskRecord, type TaskStatus } from './tasks.ts'

export const SHARED_BOARD_FILE_VERSION = 1
export const SHARED_BOARD_DIR_NAME = '.dsh'
export const SHARED_BOARD_FILE_NAME = 'boards.json'

export const SHARED_TASK_FIELDS = [
  'id', 'title', 'description', 'prompt', 'status', 'order', 'parentId',
  'mode', 'model', 'reasoningEffort', 'tags', 'movedAt', 'createdAt', 'updatedAt',
] as const

export const LOCAL_ONLY_TASK_FIELDS = [
  'parallel', 'workspaceId', 'cwd', 'chat', 'sessionId', 'trackedSessionId', 'tracked',
  'executions', 'attachments', 'permission', 'permissionConfirmedAt', 'integrations',
  'schedule', 'lastReply', 'needsYou', 'error', 'handover', 'freeze', 'hidden',
  'archivedAt', 'reuseSession', 'teamRun',
] as const

export interface SharedTaskEntry {
  id: string
  title: string
  description: string
  prompt: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  order?: number
  parentId?: string
  mode?: string
  model?: string
  reasoningEffort?: string
  tags?: string[]
  movedAt?: number
}

export function projectSharedTask(task: TaskRecord): SharedTaskEntry {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    prompt: task.prompt,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.order === undefined ? {} : { order: task.order }),
    ...(task.parentId === undefined ? {} : { parentId: task.parentId }),
    ...(task.mode === undefined ? {} : { mode: task.mode }),
    ...(task.model === undefined ? {} : { model: task.model }),
    ...(task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort }),
    ...(task.tags === undefined || task.tags.length === 0 ? {} : { tags: task.tags.map(tag => tag.name) }),
    ...(task.movedAt === undefined ? {} : { movedAt: task.movedAt }),
  }
}

export function byIdOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort(byIdOrder)) {
      if (source[key] !== undefined) out[key] = sortKeysDeep(source[key])
    }
    return out
  }
  return value
}

export function renderSharedBoardFile(tasks: readonly TaskRecord[]): string {
  const list = [...tasks]
    .sort((a, b) => byIdOrder(a.id, b.id))
    .map(projectSharedTask)
  return `${JSON.stringify(sortKeysDeep({ version: SHARED_BOARD_FILE_VERSION, tasks: list }), null, 2)}\n`
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isSharedTaskEntry(value: unknown): value is SharedTaskEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!isNonBlankString(row.id) || row.id.length > 256) return false
  if (!isNonBlankString(row.title)) return false
  if (typeof row.description !== 'string' || typeof row.prompt !== 'string') return false
  if (!isTaskStatus(row.status)) return false
  if (!isFiniteNumber(row.createdAt) || !isFiniteNumber(row.updatedAt)) return false
  if (row.order !== undefined && (!Number.isInteger(row.order) || (row.order as number) < 0)) return false
  if (row.movedAt !== undefined && !isFiniteNumber(row.movedAt)) return false
  for (const key of ['parentId', 'mode', 'model', 'reasoningEffort'] as const) {
    if (row[key] !== undefined && typeof row[key] !== 'string') return false
  }
  if (row.tags !== undefined && (!Array.isArray(row.tags) || !row.tags.every(tag => isNonBlankString(tag)))) return false
  return true
}

export function hasConflictMarkers(text: string): boolean {
  return /^<{7} /m.test(text) || /^>{7} /m.test(text)
}

export function parseSharedBoardFile(text: string): { ok: true; tasks: SharedTaskEntry[] } | { ok: false } {
  if (hasConflictMarkers(text)) return { ok: false }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false }
  const envelope = raw as { version?: unknown; tasks?: unknown }
  if (envelope.version !== SHARED_BOARD_FILE_VERSION || !Array.isArray(envelope.tasks)) return { ok: false }
  const normalized = envelope.tasks.map((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    const row = value as Record<string, unknown>
    const status = normalizeTaskStatus(row.status)
    return status === undefined ? value : { ...row, status }
  })
  if (!normalized.every(isSharedTaskEntry)) return { ok: false }
  const seen = new Set<string>()
  const tasks: SharedTaskEntry[] = []
  for (const entry of normalized as SharedTaskEntry[]) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    tasks.push({ ...entry, tags: entry.tags === undefined ? undefined : [...new Set(entry.tags.map(tag => tag.trim()))] })
  }
  return { ok: true, tasks }
}

function sharedShape(entry: SharedTaskEntry): string {
  return JSON.stringify(sortKeysDeep(projectSharedTask(entry as unknown as TaskRecord)))
}

function entrySharedFields(entry: SharedTaskEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {
    title: entry.title.trim(),
    description: entry.description.trim(),
    prompt: entry.prompt.trim(),
    status: entry.status,
    createdAt: entry.createdAt,
  }
  const optional: Array<[string, unknown]> = [
    ['order', entry.order],
    ['parentId', entry.parentId],
    ['mode', entry.mode],
    ['model', entry.model],
    ['reasoningEffort', entry.reasoningEffort],
    ['movedAt', entry.movedAt],
  ]
  for (const [key, value] of optional) {
    if (value !== undefined) out[key] = value
  }
  if (entry.tags !== undefined && entry.tags.length > 0) {
    out.tags = [...new Set(entry.tags)].map(name => ({ name }))
  }
  return out
}

function sharedProjectionKey(record: {
  id: string; title: string; description: string; prompt: string; status: TaskStatus;
  createdAt: number; order?: number; parentId?: string; mode?: string; model?: string;
  reasoningEffort?: string; tags?: ReadonlyArray<{ name: string }>; movedAt?: number
}): string {
  return sharedShape(projectSharedTask(record as TaskRecord))
}

export function mergeSharedTasks(
  localTasks: readonly TaskRecord[],
  sharedEntries: readonly SharedTaskEntry[],
  now: number,
): { tasks: TaskRecord[]; changed: boolean; presentIds: string[] } {
  const localById = new Map(localTasks.map(task => [task.id, task]))
  const merged = new Map<string, TaskRecord>()
  const presentIds: string[] = []
  let changed = false
  const seen = new Set<string>()
  for (const entry of sharedEntries) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    presentIds.push(entry.id)
    const local = localById.get(entry.id)
    if (local === undefined) {
      const created = createTask({
        title: entry.title,
        description: entry.description,
        prompt: entry.prompt,
        status: entry.status,
        ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }),
        ...(entry.mode === undefined ? {} : { mode: entry.mode }),
        ...(entry.model === undefined ? {} : { model: entry.model }),
        ...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort }),
        ...(entry.tags === undefined ? {} : { tags: entry.tags.map(name => ({ name })) }),
      }, now, entry.id)
      const next: TaskRecord = {
        ...created,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        ...(entry.order === undefined ? {} : { order: entry.order }),
        ...(entry.movedAt === undefined ? {} : { movedAt: entry.movedAt }),
      }
      merged.set(entry.id, next)
      changed = true
      continue
    }
    const fields = entrySharedFields(entry)
    if (hasOpenExecution(local) && fields.status !== local.status) {
      fields.status = local.status
    }
    const next = { ...local } as Record<string, unknown>
    for (const key of Object.keys(fields)) next[key] = fields[key]
    for (const key of ['order', 'parentId', 'mode', 'model', 'reasoningEffort', 'movedAt', 'tags'] as const) {
      if (!(key in fields)) delete next[key]
    }
    const candidate = next as unknown as TaskRecord
    if (sharedProjectionKey(candidate) === sharedProjectionKey(local)) {
      merged.set(entry.id, local)
    } else {
      merged.set(entry.id, { ...candidate, updatedAt: now })
      changed = true
    }
  }
  const out: TaskRecord[] = []
  const emitted = new Set<string>()
  for (const task of localTasks) {
    if (emitted.has(task.id)) continue
    emitted.add(task.id)
    const replacement = merged.get(task.id) ?? task
    out.push(replacement)
    if (replacement !== task) changed = true
  }
  for (const id of presentIds) {
    if (emitted.has(id)) continue
    const item = merged.get(id)
    if (item !== undefined) out.push(item)
  }
  return { tasks: out, changed, presentIds }
}
