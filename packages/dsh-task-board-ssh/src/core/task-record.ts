/**
 * Structural restatement of the board record; the board extension contract remains authoritative.
 */

export type TaskStatus = 'backlog' | 'todo' | 'running' | 'review' | 'done' | 'failed'

export type ExecutionOutcome = 'succeeded' | 'failed' | 'cancelled'

export interface ExecutionRecord {
  id: string
  sessionId?: string
  /**
   * Start instant in milliseconds.
   */
  startedAt: number
  /**
   * Settlement instant in milliseconds.
   */
  settledAt?: number
  result?: ExecutionOutcome
  summary?: { text: string; seq?: number }
  error?: string
  errorCode?: string
  /**
   * Execution initiator; this provider uses `ssh:<runId>`.
   */
  initiatedBy?: string
}

export interface TaskRecord {
  id: string
  title: string
  description: string
  prompt: string
  status: TaskStatus
  /**
   * Creation instant in milliseconds.
   */
  createdAt: number
  /**
   * Last-write instant in milliseconds.
   */
  updatedAt: number
  parentId?: string
  workspaceId?: string
  model?: string
  hidden?: boolean
  /**
   * Archive instant in milliseconds; absent while live.
   */
  archivedAt?: number
  executions: ExecutionRecord[]
  tags?: ReadonlyArray<{ name: string }>
  /**
   * Opaque provider payloads keyed by extension id.
   */
  integrations?: Record<string, unknown>
}
