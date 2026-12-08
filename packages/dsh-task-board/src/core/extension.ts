import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { TaskBoardAction, TaskBoardModelCatalog, TaskBoardSnapshot } from '../protocol.ts'
import type { ExecutionOutcome, TaskRecord, TaskStatus } from './tasks.ts'

export const TASK_BOARD_SERVICE_NAME = 'taskBoard'

export const TASK_BOARD_API_VERSION = 1

export const TASK_BOARD_DETAIL_SECTION = 'task-board.detail.section'
export const TASK_BOARD_SETTINGS_SECTION = 'task-board.settings.section'
export const TASK_BOARD_CARD_DECORATION = 'task-board.card.decoration'
export const TASK_BOARD_COMPOSE_SECTION = 'task-board.compose.section'

export const TASK_BOARD_EXTENSION_SEATS: readonly string[] = [
  TASK_BOARD_DETAIL_SECTION,
  TASK_BOARD_SETTINGS_SECTION,
  TASK_BOARD_CARD_DECORATION,
  TASK_BOARD_COMPOSE_SECTION,
]

export const TASK_BOARD_PAYLOAD_LIMIT_BYTES = 64 * 1024

export const TASK_BOARD_MESSAGE_MAX_LENGTH = 4_000

const PAYLOAD_DEPTH_LIMIT = 64

export type TaskBoardExtensionPayload = Record<string, unknown>

function isJsonValue(value: unknown, depth: number): boolean {
  if (depth > PAYLOAD_DEPTH_LIMIT) return false
  if (value === null) return true
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true
    case 'number':
      return Number.isFinite(value)
    case 'undefined':
      return true
    case 'object':
      break
    default:
      return false
  }
  if (Array.isArray(value)) return value.every(item => isJsonValue(item, depth + 1))
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Object.values(value as Record<string, unknown>).every(item => isJsonValue(item, depth + 1))
}

export function isTaskBoardExtensionPayload(value: unknown): value is TaskBoardExtensionPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (!isJsonValue(value, 0)) return false
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length <= TASK_BOARD_PAYLOAD_LIMIT_BYTES
  } catch {
    return false
  }
}

export function taskBoardPayloadBytes(value: unknown): number | undefined {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length
  } catch {
    return undefined
  }
}

export function normalizeTaskIntegrations(value: unknown): Record<string, TaskBoardExtensionPayload> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return undefined
  const result: Record<string, TaskBoardExtensionPayload> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === '') continue
    if (!isTaskBoardExtensionPayload(entry)) continue
    result[key] = entry
  }
  return Object.keys(result).length === 0 ? undefined : result
}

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
  workspaceId?: string
  mode?: string
  model?: string
  reasoningEffort?: string
}

export interface TaskBoardCreateOptions {
  /** Opaque payload stored under the creating extension's id. */
  payload?: TaskBoardExtensionPayload
  hidden?: boolean
}

export interface TaskBoardLinkedTask {
  task: TaskRecord
  payload: TaskBoardExtensionPayload
}

export interface TaskBoardTasksFace {
  list(): readonly TaskRecord[]
  get(taskId: string): TaskRecord | undefined
  create(draft: TaskBoardTaskDraft, options?: TaskBoardCreateOptions): TaskRecord
  patchContent(taskId: string, patch: { title?: string; description?: string; prompt?: string }): void
  setStatus(taskId: string, status: TaskStatus, initiator?: string): void
  linked(): readonly TaskBoardLinkedTask[]
  /** Re-runs an executed card in its original session through every current run gate without rewriting frozen content. Optional for API v1 compatibility. */
  rework?(taskId: string, instructions: string, initiator?: string): void
}

export interface TaskBoardSessionsFace {
  /** Queues a follow-up without reasserting the run's frozen permission, model, or preset. */
  followUp(taskId: string, text: string): Promise<void>
}

export type TaskBoardLaunchTrigger = 'manual' | 'rerun' | 'schedule' | 'tool'

export interface TaskBoardLaunchContext {
  trigger: TaskBoardLaunchTrigger
}

export type TaskBoardLaunchDecision =
  /** Injects a nonblank preamble through the board's existing prompt-prefix path. */
  | { kind: 'local'; promptPreamble?: string }
  /** External runs create no session or execution; the provider records the final outcome. */
  | { kind: 'external' }
  /** Refuses the launch explicitly; scheduled occurrences are skipped instead of thrown. */
  | { kind: 'refuse'; code: string; reason: string }

export type TaskBoardLaunchHandler = (
  task: TaskRecord,
  context: TaskBoardLaunchContext,
) => TaskBoardLaunchDecision | undefined

export interface TaskBoardLaunchFace {
  intercept(handler: TaskBoardLaunchHandler): () => void
}

export interface TaskBoardIntegrationFace {
  read(taskId: string): TaskBoardExtensionPayload | undefined
  /** Shallow-merges provider payload; undefined clears a key and invalid payloads are refused. */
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

export interface TaskBoardEventFace {
  onStatusChanged(callback: (event: TaskBoardStatusChangedEvent) => void): () => void
  onExecutionSettled(callback: (event: TaskBoardExecutionSettledEvent) => void): () => void
  onTaskDeleted(callback: (event: TaskBoardTaskDeletedEvent) => void): () => void
}

export interface TaskBoardExtensionHost {
  tasks: TaskBoardTasksFace
  /** Optional for API v1; providers probe before using session delivery. */
  sessions?: TaskBoardSessionsFace
  /** Optional for API v1; providers probe before using launch interception. */
  launch?: TaskBoardLaunchFace
  integration: TaskBoardIntegrationFace
  events: TaskBoardEventFace
  publish(summary: TaskBoardExtensionPayload): void
  registerTool(definition: ToolDefinition): () => void
}

export interface TaskBoardExtension {
  readonly id: string
  readonly apiVersion: number
  enabled?(): boolean
  start?(host: TaskBoardExtensionHost): void
  stop?(): void
  handleAction?(request: TaskBoardExtensionActionRequest): unknown | Promise<unknown>
  describeTask?(task: TaskRecord): Record<string, unknown> | undefined
  /** Returns the provider run handle after task_board_run; optional for API v1. */
  describeRun?(taskId: string): Record<string, unknown> | undefined
}

export interface TaskBoardClientMirror {
  enabled: boolean
  tasks: readonly TaskRecord[]
  /** Published extension summaries, keyed by extension id (opaque to the board). */
  extensions: Readonly<Record<string, unknown>>
  hydrated?: boolean
  workspaces?: readonly { workspaceId: string; title: string }[]
  lastError?: string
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

export interface TaskBoardComposeDraftOptions {
  summary?: string
  error?: string
}

export interface TaskBoardComposeSectionProps {
  /** Replaces or withdraws one provider draft; invalid drafts are dropped with a warning without blocking creation. */
  contribute(extensionId: string, payload: TaskBoardExtensionPayload | undefined, options?: TaskBoardComposeDraftOptions): void
  initialIntegrations?: Readonly<Record<string, unknown>>
  submitAttempt?: number
}

export interface TaskBoardHostFace {
  registerExtension(extension: TaskBoardExtension): () => void
  isExtensionEnabled(extensionId: string): boolean
  snapshot(): TaskBoardSnapshot
  apply(requestId: string, action: TaskBoardAction, initiator?: string, trigger?: TaskBoardLaunchTrigger): TaskBoardSnapshot | Promise<TaskBoardSnapshot>
  subscribe(listener: () => void): () => void
  modelCatalogOptions(): Promise<TaskBoardModelCatalog>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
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
