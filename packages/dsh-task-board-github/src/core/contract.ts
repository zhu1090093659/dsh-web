/**
 * Restate the board contract without importing board internals; both halves resolve it through one service name.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ExecutionOutcome, TaskRecord, TaskStatus } from './task-record.ts'

export const TASK_BOARD_SERVICE_NAME = 'taskBoard'

export const TASK_BOARD_API_VERSION = 1

export const TASK_BOARD_DETAIL_SECTION = 'task-board.detail.section'
export const TASK_BOARD_SETTINGS_SECTION = 'task-board.settings.section'
export const TASK_BOARD_CARD_DECORATION = 'task-board.card.decoration'

/** The board stores this payload without interpreting it. */
export type TaskBoardExtensionPayload = Record<string, unknown>

export interface TaskBoardExtensionActionRequest {
  extensionId: string
  action: string
  taskId?: string
  payload?: TaskBoardExtensionPayload
}

export type TaskBoardExtensionDispatch = (request: TaskBoardExtensionActionRequest) => Promise<boolean>

export interface TaskBoardTaskDraft {
  title: string
  description: string
  prompt: string
  status?: TaskStatus
  parentId?: string
    /** Absent leaves workspace inheritance to the board. */
  workspaceId?: string
}

export interface TaskBoardCreateOptions {
  payload?: TaskBoardExtensionPayload
    /** Create the card in the ledger without showing it on the board. */
  hidden?: boolean
}

export interface TaskBoardLinkedTask {
  task: TaskRecord
  payload: TaskBoardExtensionPayload
}

export interface TaskBoardTasksFace {
  list(): readonly TaskRecord[]
  get(taskId: string): TaskRecord | undefined
    /** Create through the board gate; throws when refused. */
  create(draft: TaskBoardTaskDraft, options?: TaskBoardCreateOptions): TaskRecord
    /** Patch through the board content gate; throws when frozen. */
  patchContent(taskId: string, patch: { title?: string; description?: string; prompt?: string }): void
    /** Move through the board status gates; throws when refused. */
  setStatus(taskId: string, status: TaskStatus, initiator?: string): void
  linked(): readonly TaskBoardLinkedTask[]
}

export interface TaskBoardSessionsFace {
  /** Queues a follow-up into the task's current or latest session without reasserting launch pins. */
  followUp(taskId: string, text: string): Promise<void>
}

export interface TaskBoardIntegrationFace {
  read(taskId: string): TaskBoardExtensionPayload | undefined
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

/** Every callback is isolated by the board. */
export interface TaskBoardEventFace {
  onStatusChanged(callback: (event: TaskBoardStatusChangedEvent) => void): () => void
  onExecutionSettled(callback: (event: TaskBoardExecutionSettledEvent) => void): () => void
  onTaskDeleted(callback: (event: TaskBoardTaskDeletedEvent) => void): () => void
}

export interface TaskBoardExtensionHost {
  tasks: TaskBoardTasksFace
  /** Optional for API v1; providers probe before using session delivery. */
  sessions?: TaskBoardSessionsFace
  integration: TaskBoardIntegrationFace
  events: TaskBoardEventFace
  publish(summary: TaskBoardExtensionPayload): void
  registerTool(definition: ToolDefinition): () => void
}

export interface TaskBoardExtension {
    /** Also the key of this extension's integration payload. */
  readonly id: string
  readonly apiVersion: number
    /** Absent means enabled; read at use time. */
  enabled?(): boolean
  start?(host: TaskBoardExtensionHost): void
    /** Release provider work without clearing stored data. */
  stop?(): void
  handleAction?(request: TaskBoardExtensionActionRequest): unknown | Promise<unknown>
  describeTask?(task: TaskRecord): Record<string, unknown> | undefined
}

export interface TaskBoardClientMirror {
  enabled: boolean
  tasks: readonly TaskRecord[]
  extensions: Readonly<Record<string, unknown>>
}

export type TaskBoardVisibilityPredicate = (task: TaskRecord) => boolean

export interface TaskBoardSourceGroup {
  id: string
  label: string
}

export type TaskBoardGroupingSelector = (task: TaskRecord) => TaskBoardSourceGroup | undefined

export interface TaskBoardClientFace {
  dispatch(request: TaskBoardExtensionActionRequest): Promise<boolean>
  registerVisibility(predicate: TaskBoardVisibilityPredicate): () => void
    /** Optional because older boards may not serve source groups. */
  registerGrouping?(selector: TaskBoardGroupingSelector): () => void
  subscribe(callback: (mirror: TaskBoardClientMirror) => void): () => void
  snapshot(): TaskBoardClientMirror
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

export interface TaskBoardHostFace {
  registerExtension(extension: TaskBoardExtension): () => void
  isExtensionEnabled(extensionId: string): boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
        /** The host and browser halves publish different faces under the same service name. */
    taskBoard: TaskBoardHostFace
  }
}

export interface TaskBoardClientContextSeat {
  get(name: string): unknown
}

export function resolveTaskBoardClientFace(ctx: TaskBoardClientContextSeat): TaskBoardClientFace | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardClientFace | undefined
    return face !== undefined && typeof (face as { dispatch?: unknown }).dispatch === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

export function resolveTaskBoardHostFace(ctx: TaskBoardClientContextSeat): TaskBoardHostFace | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardHostFace | undefined
    return face !== undefined && typeof (face as { registerExtension?: unknown }).registerExtension === 'function'
      ? face
      : undefined
  } catch {
    return undefined
  }
}
