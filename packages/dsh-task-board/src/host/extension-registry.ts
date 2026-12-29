import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { HostTaskLedger } from '../host-ledger.ts'
import type { TaskBoardAction, TaskBoardSnapshot } from '../protocol.ts'
import { canEditTaskContent } from '../core/use-cases/task-update.ts'
import {
  TASK_BOARD_API_VERSION,
  TASK_BOARD_MESSAGE_MAX_LENGTH,
  isTaskBoardExtensionPayload,
  taskBoardPayloadBytes,
  type TaskBoardCreateOptions,
  type TaskBoardEventFace,
  type TaskBoardExecutionSettledEvent,
  type TaskBoardExtension,
  type TaskBoardExtensionActionRequest,
  type TaskBoardExtensionHost,
  type TaskBoardExtensionPayload,
  type TaskBoardIntegrationFace,
  type TaskBoardLaunchContext,
  type TaskBoardLaunchDecision,
  type TaskBoardLaunchFace,
  type TaskBoardLaunchHandler,
  type TaskBoardLinkedTask,
  type TaskBoardSessionsFace,
  type TaskBoardStatusChangedEvent,
  type TaskBoardTaskDraft,
  type TaskBoardTaskDeletedEvent,
  type TaskBoardTasksFace,
} from '../core/extension.ts'
import { normalizeTaskStatus, type TaskRecord, type TaskStatus } from '../core/tasks.ts'

export class TaskBoardExtensionError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`task-board extension [${code}]: ${message}`)
    this.name = 'TaskBoardExtensionError'
    this.code = code
  }
}

export interface TaskBoardExtensionLogger {
  warn(message: string, ...rest: unknown[]): void
  error(message: string, ...rest: unknown[]): void
}

export interface TaskBoardExtensionToolRegistry {
  register(definition: ToolDefinition): () => void
}

export type TaskBoardActionApplier = (action: Exclude<TaskBoardAction, { kind: 'extension-action' }>, initiator?: string) => TaskBoardSnapshot

export type TaskBoardFollowUpDelivery = (sessionId: string, text: string) => Promise<void>

export type TaskBoardReworkApplier = (taskId: string, instructions: string, initiator?: string) => void

export interface TaskBoardExtensionRegistryOptions {
  ledger: HostTaskLedger
  apply?: TaskBoardActionApplier
  followUp?: TaskBoardFollowUpDelivery
  rework?: TaskBoardReworkApplier
  toolRegistry?: () => TaskBoardExtensionToolRegistry | undefined
  onPublished?: () => void
  now?: () => number
  uuid?: () => string
  logger?: TaskBoardExtensionLogger
}

type RegistryEventCallback = (event: unknown) => void

interface RegistryEntry {
  readonly extension: TaskBoardExtension
  active: boolean
  readonly subscriptions: Record<keyof TaskBoardEventFace, Set<RegistryEventCallback>>
  tools: Array<{ definition: ToolDefinition; dispose?: () => void }>
  readonly launchHandlers: Set<TaskBoardLaunchHandler>
  published?: TaskBoardExtensionPayload
}

const DEFAULT_LOGGER: TaskBoardExtensionLogger = {
  warn(message: string, ...rest: unknown[]): void {
    try { console.warn(message, ...rest) } catch { /* best-effort */ }
  },
  error(message: string, ...rest: unknown[]): void {
    try { console.error(message, ...rest) } catch { /* best-effort */ }
  },
}

function isInactiveContext(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'INACTIVE_EFFECT' || code === 'NOT_LIVE' || code === 'DISPOSED'
}

function emptySubscriptions(): Record<keyof TaskBoardEventFace, Set<RegistryEventCallback>> {
  return {
    onStatusChanged: new Set(),
    onExecutionSettled: new Set(),
    onTaskDeleted: new Set(),
  }
}

function mergePayload(
  current: TaskBoardExtensionPayload | undefined,
  patch: TaskBoardExtensionPayload,
): TaskBoardExtensionPayload {
  const next: TaskBoardExtensionPayload = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next
}

function readPayload(value: unknown): TaskBoardExtensionPayload | undefined {
  return isTaskBoardExtensionPayload(value) ? value : undefined
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extensionText(value: string, what: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') throw new TaskBoardExtensionError('invalid-text', `a ${what} must be a non-blank string`)
  if (text.length > TASK_BOARD_MESSAGE_MAX_LENGTH) {
    throw new TaskBoardExtensionError('invalid-text', `a ${what} is limited to ${TASK_BOARD_MESSAGE_MAX_LENGTH} characters`)
  }
  return text
}

function launchDecision(
  answer: unknown,
  warn: (message: string) => void,
): TaskBoardLaunchDecision | undefined {
  if (answer === undefined) return undefined
  if (typeof answer !== 'object' || answer === null) {
    warn('returned a non-object decision')
    return undefined
  }
  const kind = (answer as { kind?: unknown }).kind
  if (kind === 'external') return { kind: 'external' }
  if (kind === 'refuse') {
    const { code, reason } = answer as { code?: unknown; reason?: unknown }
    if (typeof code !== 'string' || !/^[a-z][a-z0-9-]*$/.test(code) || typeof reason !== 'string' || reason.trim() === '') {
      warn('returned a malformed refusal')
      return undefined
    }
    return { kind: 'refuse', code, reason: reason.trim() }
  }
  if (kind !== 'local') {
    warn('returned an unknown decision kind')
    return undefined
  }
  const preamble = (answer as { promptPreamble?: unknown }).promptPreamble
  if (preamble === undefined) return { kind: 'local' }
  if (typeof preamble !== 'string') {
    warn('returned a non-string promptPreamble')
    return undefined
  }
  const trimmed = preamble.trim()
  return trimmed === '' ? { kind: 'local' } : { kind: 'local', promptPreamble: trimmed }
}

function followUpTarget(task: TaskRecord): { sessionId: string } | { refusal: string; message: string } {
  if (task.executions.length === 0) {
    return { refusal: 'not-executed', message: `task ${task.id} has never executed, so it has no session to deliver to` }
  }
  const open = [...task.executions].reverse().find(record => record.endedAt === undefined)
  if (open !== undefined) {
    return open.sessionId === undefined
      ? { refusal: 'session-unreachable', message: `the current execution of task ${task.id} has not attached a session yet` }
      : { sessionId: open.sessionId }
  }
  const settled = [...task.executions].reverse().find(record => record.sessionId !== undefined)
  return settled?.sessionId === undefined
    ? { refusal: 'session-unreachable', message: `task ${task.id} records no execution session to deliver to` }
    : { sessionId: settled.sessionId }
}

export class TaskBoardExtensionRegistry {
  private readonly entries = new Map<string, RegistryEntry>()
  private readonly ledger: HostTaskLedger
  private readonly applyAction: TaskBoardActionApplier | undefined
  private readonly followUpDelivery: TaskBoardFollowUpDelivery | undefined
  private readonly reworkApply: TaskBoardReworkApplier | undefined
  private readonly now: () => number
  private readonly uuid: () => string
  private readonly logger: TaskBoardExtensionLogger
  private toolResolver: (() => TaskBoardExtensionToolRegistry | undefined) | undefined
  private readonly onPublished: (() => void) | undefined
  private publishedVersionCounter = 0
  private boardEnabled = true
  private disposed = false

  constructor(options: TaskBoardExtensionRegistryOptions) {
    this.ledger = options.ledger
    this.applyAction = options.apply
    this.followUpDelivery = options.followUp
    this.reworkApply = options.rework
    this.now = options.now ?? Date.now
    this.uuid = options.uuid ?? (() => crypto.randomUUID())
    this.logger = options.logger ?? DEFAULT_LOGGER
    this.toolResolver = options.toolRegistry
    this.onPublished = options.onPublished
  }

  get publishedRevision(): number {
    return this.publishedVersionCounter
  }

  setToolRegistry(resolver: (() => TaskBoardExtensionToolRegistry | undefined) | undefined): void {
    this.toolResolver = resolver
    for (const entry of this.entries.values()) {
      this.disposeTools(entry)
      this.syncTools(entry)
    }
  }

  setEnabled(enabled: boolean): void {
    this.boardEnabled = enabled
    for (const entry of this.entries.values()) this.reconcile(entry)
  }

  isActive(extensionId: string): boolean {
    return this.entries.get(extensionId)?.active === true
  }

  /** Registration is idempotent and visibly refuses a contract-version mismatch. */
  registerExtension(extension: TaskBoardExtension): () => void {
    if (this.disposed) throw new TaskBoardExtensionError('registry-disposed', 'the board is shutting down')
    const existing = this.entries.get(extension.id)
    if (existing !== undefined) {
      if (existing.extension !== extension) {
        this.logger.warn(`[dsh-task-board] extension "${extension.id}" is already registered; the second registration is ignored`)
      }
      return () => { this.unregister(extension.id) }
    }
    if (extension.apiVersion !== TASK_BOARD_API_VERSION) {
      const message = `extension "${extension.id}" declares apiVersion ${String(extension.apiVersion)} but this board serves ${TASK_BOARD_API_VERSION}`
      this.logger.error('[dsh-task-board] ' + message)
      throw new TaskBoardExtensionError('api-version-mismatch', message)
    }
    const entry: RegistryEntry = { extension, active: false, subscriptions: emptySubscriptions(), tools: [], launchHandlers: new Set() }
    this.entries.set(extension.id, entry)
    this.reconcile(entry)
    return () => { this.unregister(extension.id) }
  }

  unregister(extensionId: string): void {
    const entry = this.entries.get(extensionId)
    if (entry === undefined) return
    this.stopEntry(entry)
    this.entries.delete(extensionId)
  }

  async handleAction(request: TaskBoardExtensionActionRequest): Promise<unknown> {
    const entry = this.entries.get(request.extensionId)
    if (entry === undefined) {
      throw new TaskBoardExtensionError('unknown-extension', `no extension "${request.extensionId}" is registered`)
    }
    if (!entry.active) {
      throw new TaskBoardExtensionError('extension-disabled', `extension "${request.extensionId}" is not enabled`)
    }
    const handler = entry.extension.handleAction
    if (typeof handler !== 'function') {
      throw new TaskBoardExtensionError('unsupported-action', `extension "${request.extensionId}" handles no actions`)
    }
    return await handler.call(entry.extension, request)
  }

  interceptLaunch(task: TaskRecord, context: TaskBoardLaunchContext): TaskBoardLaunchDecision | undefined {
    if (this.disposed) return undefined
    for (const entry of this.entries.values()) {
      if (!entry.active) continue
      for (const handler of [...entry.launchHandlers]) {
        let answer: unknown
        try {
          answer = handler(task, context)
        } catch (error) {
          this.logger.error(`[dsh-task-board] extension "${entry.extension.id}" launch handler failed; the launch proceeds unhandled`, error)
          continue
        }
        const decision = launchDecision(answer, (message) => {
          this.logger.warn(`[dsh-task-board] extension "${entry.extension.id}" launch handler ${message}; the launch proceeds unhandled`)
        })
        if (decision !== undefined) return decision
      }
    }
    return undefined
  }

  describeTask(task: TaskRecord): Record<string, Record<string, unknown>> | undefined {
    return this.describe(entry => entry.extension.describeTask?.(task))
  }

  describeRun(taskId: string): Record<string, Record<string, unknown>> | undefined {
    return this.describe(entry => entry.extension.describeRun?.(taskId))
  }

  private describe(read: (entry: { extension: TaskBoardExtension }) => Record<string, unknown> | undefined): Record<string, Record<string, unknown>> | undefined {
    if (this.disposed) return undefined
    const result: Record<string, Record<string, unknown>> = {}
    for (const entry of this.entries.values()) {
      if (!entry.active) continue
      try {
        const view = read(entry)
        if (typeof view === 'object' && view !== null && !Array.isArray(view)) result[entry.extension.id] = view
      } catch (error) {
        this.logger.error(`[dsh-task-board] extension "${entry.extension.id}" description failed`, error)
      }
    }
    return Object.keys(result).length === 0 ? undefined : result
  }

  published(): Record<string, TaskBoardExtensionPayload> {
    const result: Record<string, TaskBoardExtensionPayload> = {}
    for (const [id, entry] of this.entries) {
      if (entry.active && entry.published !== undefined) result[id] = entry.published
    }
    return result
  }

  emitStatusChanged(event: TaskBoardStatusChangedEvent): void {
    this.emit('onStatusChanged', event)
  }

  emitExecutionSettled(event: TaskBoardExecutionSettledEvent): void {
    this.emit('onExecutionSettled', event)
  }

  emitTaskDeleted(event: TaskBoardTaskDeletedEvent): void {
    this.emit('onTaskDeleted', event)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) this.stopEntry(entry)
    this.entries.clear()
  }


  private emit(kind: keyof TaskBoardEventFace, payload: unknown): void {
    if (this.disposed) return
    for (const entry of this.entries.values()) {
      if (!entry.active) continue
      for (const callback of [...entry.subscriptions[kind]]) {
        try {
          callback(payload)
        } catch (error) {
          this.logger.error(`[dsh-task-board] extension "${entry.extension.id}" ${kind} callback failed`, error)
        }
      }
    }
  }

  private reconcile(entry: RegistryEntry): void {
    if (this.disposed) return
    const wanted = this.boardEnabled && (entry.extension.enabled?.() ?? true)
    if (wanted === entry.active) {
      if (wanted) this.syncTools(entry)
      return
    }
    if (wanted) this.startEntry(entry)
    else this.stopEntry(entry)
  }

  private startEntry(entry: RegistryEntry): void {
    entry.active = true
    try {
      entry.extension.start?.(this.capabilities(entry))
    } catch (error) {
      this.logger.error(`[dsh-task-board] extension "${entry.extension.id}" start() failed`, error)
    }
    this.syncTools(entry)
  }

  private stopEntry(entry: RegistryEntry): void {
    const hadPublished = entry.published !== undefined
    if (entry.active) {
      entry.active = false
      for (const kind of Object.keys(entry.subscriptions) as Array<keyof TaskBoardEventFace>) {
        entry.subscriptions[kind].clear()
      }
      try {
        entry.extension.stop?.()
      } catch (error) {
        this.logger.error(`[dsh-task-board] extension "${entry.extension.id}" stop() failed`, error)
      }
    }
    entry.published = undefined
    this.disposeTools(entry)
    entry.tools.length = 0
    entry.launchHandlers.clear()
    if (hadPublished) {
      this.publishedVersionCounter += 1
      if (!this.disposed) this.onPublished?.()
    }
  }

  private syncTools(entry: RegistryEntry): void {
    if (!entry.active) return
    const registry = this.toolResolver?.()
    for (const tool of entry.tools) {
      if (registry === undefined) {
        tool.dispose = undefined
        continue
      }
      if (tool.dispose !== undefined) continue
      try {
        tool.dispose = registry.register(tool.definition)
      } catch (error) {
        tool.dispose = undefined
        if (isInactiveContext(error)) return
        this.logger.error(`[dsh-task-board] extension "${entry.extension.id}" tool "${tool.definition.name}" registration failed`, error)
      }
    }
  }

  private disposeTools(entry: RegistryEntry): void {
    for (const tool of entry.tools) {
      const dispose = tool.dispose
      tool.dispose = undefined
      if (dispose === undefined) continue
      try { dispose() } catch (error) { this.logger.error('[dsh-task-board] tool disposer failed', error) }
    }
  }

  private assertActive(entry: RegistryEntry, what: string): void {
    if (this.disposed) throw new TaskBoardExtensionError('registry-disposed', 'the board is shutting down')
    if (!entry.active) throw new TaskBoardExtensionError('extension-disabled', `extension "${entry.extension.id}" cannot ${what} while disabled`)
  }

  private capabilities(entry: RegistryEntry): TaskBoardExtensionHost {
    const id = entry.extension.id
    const assertActive = (what: string): void => { this.assertActive(entry, what) }
    const subscribe = (kind: keyof TaskBoardEventFace, callback: RegistryEventCallback): (() => void) => {
      assertActive('subscribe')
      entry.subscriptions[kind].add(callback)
      return () => { entry.subscriptions[kind].delete(callback) }
    }
    const tasks: TaskBoardTasksFace = {
      list: () => this.ledger.allTasks(),
      get: taskId => this.ledger.getTask(taskId),
      create: (draft, options) => this.createTask(entry, draft, options),
      patchContent: (taskId, patch) => this.patchContent(entry, taskId, patch),
      setStatus: (taskId, status, initiator) => this.setStatus(entry, taskId, status, initiator),
      linked: () => this.linkedTasks(entry),
      rework: (taskId, instructions, initiator) => { this.rework(entry, taskId, instructions, initiator) },
    }
    const sessions: TaskBoardSessionsFace = {
      followUp: async (taskId, text) => { await this.followUp(entry, taskId, text) },
    }
    const integration: TaskBoardIntegrationFace = {
      read: (taskId) => {
        assertActive('read')
        return readPayload(this.ledger.getTask(taskId)?.integrations?.[id])
      },
      write: (taskId, payload) => { this.writeIntegration(entry, taskId, payload) },
    }
    const events: TaskBoardEventFace = {
      onStatusChanged: (callback) => subscribe('onStatusChanged', callback as RegistryEventCallback),
      onExecutionSettled: (callback) => subscribe('onExecutionSettled', callback as RegistryEventCallback),
      onTaskDeleted: (callback) => subscribe('onTaskDeleted', callback as RegistryEventCallback),
    }
    const launch: TaskBoardLaunchFace = {
      intercept: (handler) => {
        assertActive('intercept a launch')
        return this.addLaunchHandler(entry, handler)
      },
    }
    return {
      tasks,
      sessions,
      launch,
      integration,
      events,
      publish: (summary) => { this.publish(entry, summary) },
      registerTool: (definition) => { assertActive('register a tool'); return this.registerTool(entry, definition) },
    }
  }

  private createTask(entry: RegistryEntry, draft: TaskBoardTaskDraft, options?: TaskBoardCreateOptions): TaskRecord {
    this.assertActive(entry, 'create a task')
    if (this.applyAction === undefined) throw new TaskBoardExtensionError('unavailable', 'this deployment serves no action applier')
    const status = draft.status === undefined ? undefined : normalizeTaskStatus(draft.status)
    if (draft.status !== undefined && status === undefined) throw new TaskBoardExtensionError('invalid-status', 'unknown task status')
    const payload = options?.payload
    if (payload !== undefined && !isTaskBoardExtensionPayload(payload)) {
      throw new TaskBoardExtensionError('invalid-payload', 'create payload must be a pure JSON object within the size limit')
    }
    const recordId = this.uuid()
    const snapshot = this.applyAction({
      kind: 'create',
      id: recordId,
      input: {
        title: draft.title,
        description: draft.description,
        prompt: draft.prompt,
        ...(status === undefined ? {} : { status }),
        ...(draft.parentId === undefined ? {} : { parentId: draft.parentId }),
        ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
        ...(draft.mode === undefined ? {} : { mode: draft.mode }),
        ...(draft.model === undefined ? {} : { model: draft.model }),
        ...(draft.reasoningEffort === undefined ? {} : { reasoningEffort: draft.reasoningEffort }),
        ...(payload === undefined ? {} : { integrations: { [entry.extension.id]: payload } }),
        ...(options?.hidden === true ? { hidden: true } : {}),
      },
    })
    const task = snapshot.tasks.find(item => item.id === recordId)
    if (task === undefined) throw new TaskBoardExtensionError('create-refused', 'the board refused the task')
    return task
  }

  private patchContent(entry: RegistryEntry, taskId: string, patch: { title?: string; description?: string; prompt?: string }): void {
    this.assertActive(entry, 'patch content')
    if (this.applyAction === undefined) throw new TaskBoardExtensionError('unavailable', 'this deployment serves no action applier')
    const task = this.requireTask(taskId)
    // The board's own content authority: an executed (or archived) card keeps
    // the title/description/prompt that were actually planned and run.
    if (!canEditTaskContent(task)) throw new TaskBoardExtensionError('content-frozen', `task ${taskId} has started executing; its content is read-only`)
    const keys = (['title', 'description', 'prompt'] as const).filter(field => patch[field] !== undefined)
    if (keys.length === 0) return
    this.applyAction({ kind: 'update', taskId, patch: { ...patch } })
  }

  private setStatus(entry: RegistryEntry, taskId: string, status: TaskStatus, initiator?: string): void {
    this.assertActive(entry, 'set a status')
    if (this.applyAction === undefined) throw new TaskBoardExtensionError('unavailable', 'this deployment serves no action applier')
    const target = normalizeTaskStatus(status)
    if (target === undefined) throw new TaskBoardExtensionError('invalid-status', 'unknown task status')
    this.applyAction({ kind: 'move', taskId, status: target }, initiator)
  }

  private async followUp(entry: RegistryEntry, taskId: string, text: string): Promise<void> {
    this.assertActive(entry, 'deliver a follow-up message')
    const task = this.requireTask(taskId)
    const message = extensionText(text, 'follow-up message')
    if (task.archivedAt !== undefined) {
      throw new TaskBoardExtensionError('task-archived', `task ${taskId} is archived; an archived card's execution is closed`)
    }
    const target = followUpTarget(task)
    if ('refusal' in target) throw new TaskBoardExtensionError(target.refusal, target.message)
    if (this.followUpDelivery === undefined) {
      throw new TaskBoardExtensionError('unavailable', 'this deployment serves no session delivery')
    }
    try {
      await this.followUpDelivery(target.sessionId, message)
    } catch (error) {
      throw new TaskBoardExtensionError(
        'session-unreachable',
        `session ${target.sessionId} of task ${taskId} did not accept the message: ${failureText(error)}`,
      )
    }
  }

  private rework(entry: RegistryEntry, taskId: string, instructions: string, initiator?: string): void {
    this.assertActive(entry, 'rework a task')
    if (this.reworkApply === undefined) throw new TaskBoardExtensionError('unavailable', 'this deployment serves no rework applier')
    const task = this.requireTask(taskId)
    const text = extensionText(instructions, 'rework instructions')
    if (task.archivedAt !== undefined) {
      throw new TaskBoardExtensionError('task-archived', `task ${taskId} is archived; an archived card is read-only`)
    }
    if (task.executions.some(record => record.endedAt === undefined)) {
      throw new TaskBoardExtensionError('running', `task ${taskId} is still running; a card is reworked once its run settles`)
    }
    if (task.executions.length === 0) {
      throw new TaskBoardExtensionError('not-executed', `task ${taskId} has never executed, so there is no run to rework`)
    }
    if (!task.executions.some(record => record.sessionId !== undefined)) {
      throw new TaskBoardExtensionError('session-unreachable', `task ${taskId} records no execution session to continue`)
    }
    this.reworkApply(taskId, text, initiator)
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.ledger.getTask(taskId)
    if (task === undefined) throw new TaskBoardExtensionError('task-not-found', `no task with id ${taskId}`)
    return task
  }

  private linkedTasks(entry: RegistryEntry): readonly TaskBoardLinkedTask[] {
    const id = entry.extension.id
    const result: TaskBoardLinkedTask[] = []
    for (const task of this.ledger.allTasks()) {
      // Ledger load and every integration write validate payloads, so the hot linked-card
      // read only needs a shape guard instead of re-serializing every payload.
      const payload = task.integrations?.[id]
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue
      result.push({ task, payload })
    }
    return result
  }

  private writeIntegration(entry: RegistryEntry, taskId: string, payload: TaskBoardExtensionPayload): void {
    this.assertActive(entry, 'write integration data')
    if (!isTaskBoardExtensionPayload(payload)) {
      throw new TaskBoardExtensionError('invalid-payload', 'integration payload must be a pure JSON object within the size limit')
    }
    const task = this.requireTask(taskId)
    const id = entry.extension.id
    const next = mergePayload(readPayload(task.integrations?.[id]), payload)
    if (!isTaskBoardExtensionPayload(next)) {
      throw new TaskBoardExtensionError('invalid-payload', `merged integration payload for ${id} exceeds ${taskBoardPayloadBytes(next) ?? '?'} bytes`)
    }
    this.ledger.saveTaskRecord({
      ...task,
      updatedAt: this.now(),
      integrations: { ...task.integrations, [id]: next },
    })
  }

  private publish(entry: RegistryEntry, summary: TaskBoardExtensionPayload): void {
    this.assertActive(entry, 'publish a summary')
    if (!isTaskBoardExtensionPayload(summary)) {
      throw new TaskBoardExtensionError('invalid-payload', 'published summary must be a pure JSON object within the size limit')
    }
    entry.published = summary
    this.publishedVersionCounter += 1
    this.onPublished?.()
  }

  private addLaunchHandler(entry: RegistryEntry, handler: TaskBoardLaunchHandler): () => void {
    if (typeof handler !== 'function') {
      throw new TaskBoardExtensionError('invalid-handler', 'a launch handler must be a function')
    }
    entry.launchHandlers.add(handler)
    return () => { entry.launchHandlers.delete(handler) }
  }

  private registerTool(entry: RegistryEntry, definition: ToolDefinition): () => void {
    const tool: { definition: ToolDefinition; dispose?: () => void } = { definition }
    entry.tools.push(tool)
    this.syncTools(entry)
    return () => {
      const index = entry.tools.indexOf(tool)
      if (index === -1) return
      entry.tools.splice(index, 1)
      const dispose = tool.dispose
      tool.dispose = undefined
      if (dispose !== undefined) {
        try { dispose() } catch (error) { this.logger.error('[dsh-task-board] tool disposer failed', error) }
      }
    }
  }
}
