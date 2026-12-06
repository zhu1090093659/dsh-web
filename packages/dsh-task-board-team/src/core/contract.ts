/**
 * Same-shape copy of the board contract; this package cannot import board internals.
 * Probe optional follow-up and rework members before use.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ExecutionOutcome, TaskRecord, TaskStatus } from './task-record.ts'

export const TASK_BOARD_SERVICE_NAME = 'taskBoard'

export const TASK_BOARD_API_VERSION = 1

export const TASK_BOARD_DETAIL_SECTION = 'task-board.detail.section'
export const TASK_BOARD_SETTINGS_SECTION = 'task-board.settings.section'
export const TASK_BOARD_CARD_DECORATION = 'task-board.card.decoration'

export const TASK_BOARD_MESSAGE_MAX_LENGTH = 4_000

/** Opaque payload stored by the board without interpretation. */
export type TaskBoardExtensionPayload = Record<string, unknown>

export interface TaskBoardExtensionActionRequest {
  extensionId: string
  action: string
  taskId?: string
  payload?: TaskBoardExtensionPayload
}

/** Dispatch one action through the board's same-origin channel. */
export type TaskBoardExtensionDispatch = (request: TaskBoardExtensionActionRequest) => Promise<boolean>

export interface TaskBoardTaskDraft {
  title: string
  description: string
  prompt: string
  status?: TaskStatus
  parentId?: string
  workspaceId?: string
  /** The board may drop this optional member; verify it on the created card before starting execution. */
  mode?: string
  model?: string
  reasoningEffort?: string
}

export interface TaskBoardCreateOptions {
  payload?: TaskBoardExtensionPayload
  /** Keep the task in the ledger without showing it on the board. */
  hidden?: boolean
}

export interface TaskBoardLinkedTask {
  task: TaskRecord
  payload: TaskBoardExtensionPayload
}

export interface TaskBoardTasksFace {
  /** Tasks in most-recent-mutation order. */
  list(): readonly TaskRecord[]
  get(taskId: string): TaskRecord | undefined
  /** Create through the board gate; throws when the board refuses. */
  create(draft: TaskBoardTaskDraft, options?: TaskBoardCreateOptions): TaskRecord
  /** Patch through the content gate; throws when the task is frozen. */
  patchContent(taskId: string, patch: { title?: string; description?: string; prompt?: string }): void
  /** Move through the status gates; throws when the board refuses. */
  setStatus(taskId: string, status: TaskStatus, initiator?: string): void
  linked(): readonly TaskBoardLinkedTask[]
  /** Optional: probe before use because older boards do not serve rework. */
  rework?(taskId: string, instructions: string, initiator?: string): void
}

export interface TaskBoardSessionsFace {
  /** Queue text into the task's current or latest session. */
  followUp(taskId: string, text: string): Promise<void>
}

export interface TaskBoardIntegrationFace {
  read(taskId: string): TaskBoardExtensionPayload | undefined
  /** Shallow-merge this extension's payload into the task. */
  write(taskId: string, payload: TaskBoardExtensionPayload): void
}

export interface TaskBoardStatusChangedEvent {
  taskId: string
  status: TaskStatus
  previous: TaskStatus
  initiator?: string
}

export interface TaskBoardExecutionSettledEvent {
  taskId: string
  executionId: string
  outcome: ExecutionOutcome
  error?: string
}

export interface TaskBoardTaskDeletedEvent {
  taskId: string
}

/** Every callback runs in isolation. */
export interface TaskBoardEventFace {
  onStatusChanged(callback: (event: TaskBoardStatusChangedEvent) => void): () => void
  onExecutionSettled(callback: (event: TaskBoardExecutionSettledEvent) => void): () => void
  onTaskDeleted(callback: (event: TaskBoardTaskDeletedEvent) => void): () => void
}

export interface TaskBoardExtensionHost {
  tasks: TaskBoardTasksFace
  sessions?: TaskBoardSessionsFace
  integration: TaskBoardIntegrationFace
  events: TaskBoardEventFace
  /** Publish a read-only summary into the board snapshot. */
  publish(summary: TaskBoardExtensionPayload): void
  registerTool(definition: ToolDefinition): () => void
}

export interface TaskBoardExtension {
  /** Stable id and the key of this extension's integration payload. */
  readonly id: string
  readonly apiVersion: number
  /** Read at use time; absent means enabled. */
  enabled?(): boolean
  start?(host: TaskBoardExtensionHost): void
  /** Release provider work without clearing stored data. */
  stop?(): void
  handleAction?(request: TaskBoardExtensionActionRequest): unknown | Promise<unknown>
}

export interface TaskBoardCapabilities {
  followUp: boolean
  rework: boolean
  /** Whether the host exposes the board action seat. */
  run: boolean
}

/**
 * The action applier is outside the provider contract; a board without it can create mirror cards but cannot start them.
 */
export interface TaskBoardActionSeat {
  apply(requestId: string, action: Record<string, unknown>, initiator?: string): unknown
}

export function probeTaskBoardCapabilities(host: TaskBoardExtensionHost, run: boolean): TaskBoardCapabilities {
  return {
    followUp: typeof host.sessions?.followUp === 'function',
    rework: typeof host.tasks.rework === 'function',
    run,
  }
}

export interface TaskBoardHostFace {
  registerExtension(extension: TaskBoardExtension): () => void
  isExtensionEnabled(extensionId: string): boolean
  apply?(requestId: string, action: Record<string, unknown>, initiator?: string): unknown
}

export interface ContextSeat {
  get(name: string): unknown
}

export function resolveTaskBoardHostFace(ctx: ContextSeat): TaskBoardHostFace | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardHostFace | undefined
    return face !== undefined && typeof (face as { registerExtension?: unknown }).registerExtension === 'function'
      ? face
      : undefined
  } catch {
    return undefined
  }
}

export function resolveTaskBoardActionSeat(ctx: ContextSeat): TaskBoardActionSeat | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardActionSeat | undefined
    return face !== undefined && typeof (face as { apply?: unknown }).apply === 'function' ? face : undefined
  } catch {
    return undefined
  }
}
export interface TaskBoardDetailSectionProps {
  task: TaskRecord
  dispatch: TaskBoardExtensionDispatch
}

export interface TaskBoardSettingsSectionProps {
  dispatch: TaskBoardExtensionDispatch
}

export interface TaskBoardCardDecorationProps {
  task: TaskRecord
}

export interface TaskBoardClientMirror {
  /** Whether the board master switch currently runs extension faces. */
  enabled: boolean
  tasks: readonly TaskRecord[]
  extensions: Readonly<Record<string, unknown>>
}

export type TaskBoardVisibilityPredicate = (task: TaskRecord) => boolean

export interface TaskBoardClientFace {
  dispatch(request: TaskBoardExtensionActionRequest): Promise<boolean>
  registerVisibility(predicate: TaskBoardVisibilityPredicate): () => void
  subscribe(callback: (mirror: TaskBoardClientMirror) => void): () => void
  snapshot(): TaskBoardClientMirror
}

export function resolveTaskBoardClientFace(ctx: ContextSeat): TaskBoardClientFace | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardClientFace | undefined
    return face !== undefined && typeof (face as { dispatch?: unknown }).dispatch === 'function' ? face : undefined
  } catch {
    return undefined
  }
}