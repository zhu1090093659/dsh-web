/**
 * The board and dsh-ssh contracts are restated structurally because this package
 * cannot import their internals; augmenting Cordis would collide with the published
 * declarations. Optional members are probed so older deployments degrade.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ExecutionOutcome, TaskRecord, TaskStatus } from './task-record.ts'

export const TASK_BOARD_SERVICE_NAME = 'taskBoard'

export const TASK_BOARD_API_VERSION = 1

export const TASK_BOARD_DETAIL_SECTION = 'task-board.detail.section'
export const TASK_BOARD_SETTINGS_SECTION = 'task-board.settings.section'
export const TASK_BOARD_CARD_DECORATION = 'task-board.card.decoration'
/**
 * Create-dialog seat; its draft is stored on the card the board creates.
 */
export const TASK_BOARD_COMPOSE_SECTION = 'task-board.compose.section'

/**
 * Maximum extension payload size in JSON bytes.
 */
export const TASK_BOARD_PAYLOAD_LIMIT_BYTES = 64 * 1024

/**
 * Maximum provider message length in characters.
 */
export const TASK_BOARD_MESSAGE_MAX_LENGTH = 4_000

/**
 * Opaque payload stored by the board without interpretation.
 */
export type TaskBoardExtensionPayload = Record<string, unknown>

/**
 * Action envelope sent through the board's same-origin channel.
 */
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
  /**
   * Omission uses the board default column.
   */
  status?: TaskStatus
  parentId?: string
  /**
   * Omission leaves workspace selection to the board.
   */
  workspaceId?: string
  mode?: string
  /**
   * Pinned model in `provider/model` form.
   */
  model?: string
  reasoningEffort?: string
}

export interface TaskBoardCreateOptions {
  payload?: TaskBoardExtensionPayload
  /**
   * Hidden cards remain in the ledger but are never rendered.
   */
  hidden?: boolean
}

export interface TaskBoardLinkedTask {
  task: TaskRecord
  payload: TaskBoardExtensionPayload
}

/**
 * Board-gated task operations; refusals throw.
 */
export interface TaskBoardTasksFace {
  list(): readonly TaskRecord[]
  get(taskId: string): TaskRecord | undefined
  create(draft: TaskBoardTaskDraft, options?: TaskBoardCreateOptions): TaskRecord
  patchContent(taskId: string, patch: { title?: string; description?: string; prompt?: string }): void
  setStatus(taskId: string, status: TaskStatus, initiator?: string): void
  linked(): readonly TaskBoardLinkedTask[]
  rework?(taskId: string, instructions: string, initiator?: string): void
}

export interface TaskBoardSessionsFace {
  /**
   * Queues a follow-up into the latest execution's session.
   */
  followUp(taskId: string, text: string): Promise<void>
}

export interface TaskBoardIntegrationFace {
  read(taskId: string): TaskBoardExtensionPayload | undefined
  /**
   * Shallow-merges this extension's payload into the task.
   */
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

/**
 * Every event callback is isolated by the board.
 */
export interface TaskBoardEventFace {
  onStatusChanged(callback: (event: TaskBoardStatusChangedEvent) => void): () => void
  onExecutionSettled(callback: (event: TaskBoardExecutionSettledEvent) => void): () => void
  onTaskDeleted(callback: (event: TaskBoardTaskDeletedEvent) => void): () => void
}

/**
 * Launch handlers run once before the board creates a session.
 */
export type TaskBoardLaunchTrigger = 'manual' | 'rerun' | 'schedule' | 'tool'

export interface TaskBoardLaunchContext {
  trigger: TaskBoardLaunchTrigger
}

/**
 * `local` keeps the board session and prepends `promptPreamble`; `external` creates
 * no session, moves the card to running, and leaves settlement to the provider.
 */
export type TaskBoardLaunchDecision =
  | { kind: 'local'; promptPreamble?: string }
  | { kind: 'external' }
  | { kind: 'refuse'; code: string; reason: string }

/**
 * Launch interception is synchronous; thrown errors are isolated as no decision.
 */
export type TaskBoardLaunchHandler = (
  task: TaskRecord,
  context: TaskBoardLaunchContext,
) => TaskBoardLaunchDecision | undefined

export interface TaskBoardLaunchFace {
  intercept(handler: TaskBoardLaunchHandler): () => void
}

export interface TaskBoardExtensionHost {
  tasks: TaskBoardTasksFace
  sessions?: TaskBoardSessionsFace
  integration: TaskBoardIntegrationFace
  events: TaskBoardEventFace
  launch?: TaskBoardLaunchFace
  publish(summary: TaskBoardExtensionPayload): void
  registerTool(definition: ToolDefinition): () => void
}

export interface TaskBoardExtension {
  /**
   * Stable id and key for this extension's integration payload.
   */
  readonly id: string
  readonly apiVersion: number
  /**
   * Absent means enabled; read at use time.
   */
  enabled?(): boolean
  start?(host: TaskBoardExtensionHost): void
  /**
   * Stopping never clears stored integration data.
   */
  stop?(): void
  handleAction?(request: TaskBoardExtensionActionRequest): unknown | Promise<unknown>
  /**
   * Summary merged into `task_board_get` and `task_board_list`.
   */
  describeTask?(task: TaskRecord): Record<string, unknown> | undefined
  /**
   * Run handle merged into `task_board_run`.
   */
  describeRun?(taskId: string): Record<string, unknown> | undefined
}

export interface TaskBoardClientMirror {
  enabled: boolean
  tasks: readonly TaskRecord[]
  extensions: Readonly<Record<string, unknown>>
  /**
   * True only after an authoritative Host snapshot arrives.
   */
  hydrated?: boolean
  workspaces?: readonly { workspaceId: string; title: string }[]
  lastError?: string
}

export type TaskBoardVisibilityPredicate = (task: TaskRecord) => boolean

export interface TaskBoardSourceGroup {
  /**
   * Stable provider-namespaced identity for ordering and fold persistence.
   */
  id: string
  label: string
}

export interface TaskBoardClientFace {
  dispatch(request: TaskBoardExtensionActionRequest): Promise<boolean>
  registerVisibility(predicate: TaskBoardVisibilityPredicate): () => void
  registerGrouping?(selector: (task: TaskRecord) => TaskBoardSourceGroup | undefined): () => void
  subscribe(callback: (mirror: TaskBoardClientMirror) => void): () => void
  snapshot(): TaskBoardClientMirror
}

/**
 * Host service resolved by name; the board ledger never crosses this boundary.
 */
export interface TaskBoardHostFace {
  registerExtension(extension: TaskBoardExtension): () => void
  /**
   * Whether the board currently enables one extension.
   */
  isExtensionEnabled(extensionId: string): boolean
  snapshot(): unknown
}

export const DSH_SSH_SERVICE = 'dshSsh'

export const DSH_SSH_API_VERSION = 1

export type DshSshAuthKind = 'key' | 'password' | 'agent'

/**
 * Secret-free host projection: ProxyCommand, passwords, passphrases and
 * private-key paths are deliberately excluded from every consumer.
 */
export interface DshSshHost {
  alias: string
  host: string
  port: number
  user: string
  auth: DshSshAuthKind
  keyReady: boolean
  proxyJump: string[]
  description?: string
  environment?: string
  tags: string[]
  location?: string
  forwardAgent: boolean
  /**
   * Creation instant in milliseconds.
   */
  createdAt: number
  /**
   * Last-change instant in milliseconds.
   */
  updatedAt: number
}

export interface DshSshExecOptions {
  /**
   * Omission uses the dsh-ssh engine default.
   */
  timeoutMs?: number
  /**
   * Aborting closes the remote channel and settles the command as cancelled.
   */
  signal?: AbortSignal
}

export interface DshSshExecResult {
  success: boolean
  /**
   * Null when the channel died before an exit code.
   */
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderr: string
  durationMs: number
  /**
   * Present only when the command never reached the host.
   */
  error?: string
}

export interface DshSshUploadResult {
  bytes: number
  files: number
}

export interface DshSshDownloadResult {
  bytes: number
}

export interface DshSshChannel {
  write(data: string | Buffer): boolean
  end(): void
  close(): void
  readonly closed: boolean
  onData(listener: (chunk: Buffer) => void): void | (() => void)
  onStderr(listener: (chunk: Buffer) => void): void | (() => void)
  onError(listener: (error: Error) => void): void | (() => void)
  onClose(listener: (code: number | null) => void): void | (() => void)
}

export interface DshSshChannelOptions {
  signal?: AbortSignal
}

/**
 * Optional members are probed so older deployments degrade. This package consumes
 * `exec` for replayable logs; `openChannel` is restated for parity with `service.ts`.
 */
export interface DshSshService {
  readonly apiVersion: typeof DSH_SSH_API_VERSION
  readonly hosts: {
    /**
     * Secret-free hosts in dsh-ssh store order.
     */
    list(): DshSshHost[]
    find(alias: string): DshSshHost | undefined
  }
  exec(alias: string, command: string, options?: DshSshExecOptions): Promise<DshSshExecResult>
  openChannel?(alias: string, command: string, options?: DshSshChannelOptions): Promise<DshSshChannel>
  /**
   * Uploads one local file; directories are outside this contract.
   */
  upload(alias: string, localPath: string, remotePath: string): Promise<DshSshUploadResult>
  download(alias: string, remotePath: string, localPath: string): Promise<DshSshDownloadResult>
}

export interface ServiceLookupSeat {
  get(name: string): unknown
}

/**
 * Resolve the client face structurally so a missing board returns undefined.
 */
export function resolveTaskBoardClientFace(ctx: ServiceLookupSeat): TaskBoardClientFace | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardClientFace | undefined
    return face !== undefined && typeof (face as { dispatch?: unknown }).dispatch === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the host face by required members; an older board returns undefined.
 */
export function resolveTaskBoardHostFace(ctx: ServiceLookupSeat): TaskBoardHostFace | undefined {
  try {
    const face = ctx.get(TASK_BOARD_SERVICE_NAME) as TaskBoardHostFace | undefined
    if (face === undefined) return undefined
    return typeof (face as { registerExtension?: unknown }).registerExtension === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

/**
 * Refuse a dsh-ssh version this package was not built against.
 */
export function resolveDshSshService(ctx: ServiceLookupSeat): DshSshService | undefined {
  try {
    const face = ctx.get(DSH_SSH_SERVICE) as DshSshService | undefined
    if (face === undefined) return undefined
    const version = (face as { apiVersion?: unknown }).apiVersion
    if (version !== undefined && version !== DSH_SSH_API_VERSION) return undefined
    return face
  } catch {
    return undefined
  }
}
