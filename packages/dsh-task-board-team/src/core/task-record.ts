export type TaskStatus = 'backlog' | 'todo' | 'running' | 'done' | 'failed'

export type ExecutionOutcome = 'succeeded' | 'failed' | 'cancelled'

export interface ExecutionRecord {
  id: string
  sessionId?: string | undefined
  startedAt: number
  endedAt?: number | undefined
  result?: ExecutionOutcome | undefined
  error?: string | undefined
  rework?: { instructions?: string } | undefined
}

export interface TaskRecord {
  id: string
  title: string
  description: string
  prompt: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  parentId?: string
  workspaceId?: string
  /** Agent preset for the execution. */
  mode?: string
  hidden?: boolean
  archivedAt?: number
  executions: ExecutionRecord[]
  tags?: ReadonlyArray<{ name: string }>
  /** Opaque provider payloads keyed by extension id. */
  integrations?: Record<string, unknown>
}

export function isOpenTask(task: TaskRecord): boolean {
  return task.archivedAt === undefined && task.status !== 'done' && task.status !== 'failed'
}

export function hasOpenExecution(task: TaskRecord): boolean {
  return task.executions.some(execution => execution.result === undefined)
}
