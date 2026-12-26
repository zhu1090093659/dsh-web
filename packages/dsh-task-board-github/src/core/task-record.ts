/** Read-only structural restatement of board records; the board package remains the contract owner. */

export type TaskStatus = 'backlog' | 'todo' | 'running' | 'review' | 'done' | 'failed'

export type ExecutionOutcome = 'succeeded' | 'failed' | 'cancelled'

export interface ExecutionRecord {
  id: string
  sessionId?: string
  startedAt: number
  settledAt?: number
  result?: ExecutionOutcome
}

export interface TaskRecord {
  id: string
  title: string
  description: string
  prompt: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  movedAt?: number
  parentId?: string
    /** A provider pins this through the task draft it creates. */
  workspaceId?: string
    /** The provider uses the pinned route for issue analysis. */
  model?: string
  hidden?: boolean
  archivedAt?: number
  executions: ExecutionRecord[]
    /** Native tags stay separate from provider labels, which have no tag limit or promptPrefix channel. */
  tags?: ReadonlyArray<{ name: string }>
  integrations?: Record<string, unknown>
}
