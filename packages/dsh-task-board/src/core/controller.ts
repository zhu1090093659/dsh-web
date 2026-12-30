import { normalizeParallel } from './board-rules.ts'
import type { TaskStore } from './store.ts'
import { hasOpenExecution, normalizeTaskStatus, withStatus, type NewTaskInput, type TaskRecord, type TaskStatus } from './tasks.ts'
import type { TaskAttachment, TaskAttachmentKind } from './attachment.ts'
import { applyArchiveTask, applyRestoreTask } from './use-cases/task-archive.ts'
import { applyCreateTask } from './use-cases/task-create.ts'
import { applyDeleteTask } from './use-cases/task-delete.ts'
import { applyScheduleNextRun as applyScheduleRollForward, applySetSchedule, type SetSchedulePatch } from './use-cases/task-schedule.ts'
import { resolveHostTimeZone } from './schedule.ts'
import { applySetParent } from './use-cases/task-parent.ts'
import { applyDeleteTag, applyRenameTag } from './use-cases/task-tag.ts'
import { applyUpdateTask, type TaskUpdatePatch } from './use-cases/task-update.ts'
import { DEFAULT_SUBTASK_DEPTH } from './subtask.ts'
import type {
  TaskBoardAction,
  TaskBoardEventPayload,
  TaskBoardParseDraft,
  TaskBoardParseRequest,
  TaskBoardSnapshot,
} from '../protocol.ts'
import type {
  TaskBoardExtensionActionRequest,
  TaskBoardGroupingSelector,
  TaskBoardVisibilityPredicate,
} from './extension.ts'

export interface TaskBoardTransport {
  bootstrap(legacy: readonly TaskRecord[]): Promise<TaskBoardSnapshot>
  state(): Promise<TaskBoardSnapshot>
  /** Initiator is client-asserted audit provenance recorded by the Host. */
  action(action: TaskBoardAction, initiator?: string): Promise<TaskBoardSnapshot>
  subscribe(listener: (event?: TaskBoardEventPayload) => void): () => void
  parseDraft?(request: TaskBoardParseRequest, signal?: AbortSignal): Promise<TaskBoardParseDraft>
  uploadAttachment?(file: File, kind: TaskAttachmentKind): Promise<TaskAttachment>
  uploadStagedAttachment?(file: File, kind: TaskAttachmentKind): Promise<{ stagedId?: string; attachment: TaskAttachment }>
  gatherSessions?(): Promise<{ added: number; taskIds: string[] }>
}

export interface SessionsControllerFace {
  current(): string | undefined
  open(id: string): void
  subscribe(fn: () => void): () => void
}

function currentOf(sessions: SessionsControllerFace | undefined): string | undefined {
  return sessions?.current()
}

export const TASK_BOARD_PANEL_ID = 'task-board'

export interface PanelNavigationFace {
  select(panelId: string | null): void
}

export interface ControllerDeps {
  store: TaskStore
  sessions: SessionsControllerFace
  now?: () => number
  uuid?: () => string
  transport?: TaskBoardTransport
  panel?: PanelNavigationFace
}

export type WorkspaceCreator = (path: string) => Promise<{ workspaceId: string }>

export interface ExecutionWorkspaceOption {
  workspaceId: string
  title: string
}

export interface ExecutionPresetOption {
  id: string
  name?: string
  nameKey?: string
  description?: string
  broken?: string
  isDefault: boolean
}

export interface ExecutionModelOption {
  id: string
  name?: string
  label?: string
  provider?: string
  reasoning?: {
    supported: boolean
    efforts?: readonly string[]
  }
}

export interface ExecutionOptionsSnapshot {
  workspaces: readonly ExecutionWorkspaceOption[]
  presets: readonly ExecutionPresetOption[]
  models?: readonly ExecutionModelOption[]
}

export type HostMirror = Pick<TaskBoardSnapshot, 'revision' | 'extensionsRevision' | 'scheduler' | 'power' | 'sessionDefaultPermission' | 'maxSubtaskDepth' | 'cardDefaults' | 'extensions' | 'attachmentLimits' | 'parallel'>

export interface ComposeTaskDraft {
  readonly title?: string
  readonly description?: string
  readonly prompt?: string
  readonly workspaceId?: string
}

export interface ControllerSnapshot {
  tasks: readonly TaskRecord[]
  boardOpen: boolean
  archiveView: boolean
  selectedTaskId: string | undefined
  executionOptions: ExecutionOptionsSnapshot
  pendingTaskIds: readonly string[]
  canCreateWorkspace?: boolean
  canParseTask?: boolean
  transportError?: string
  host?: HostMirror
  visibility?: readonly TaskBoardVisibilityPredicate[]
  grouping?: readonly TaskBoardGroupingSelector[]
  extensions?: Readonly<Record<string, unknown>>
}

export function selectedTaskOf(snapshot: ControllerSnapshot): TaskRecord | undefined {
  if (snapshot.selectedTaskId === undefined) return undefined
  return snapshot.tasks.find(task => task.id === snapshot.selectedTaskId)
}

function randomUuid(): string {
  const randomUUID = globalThis.crypto?.randomUUID
  if (randomUUID !== undefined) {
    return randomUUID.call(globalThis.crypto!)
  }
  const bytes = globalThis.crypto?.getRandomValues(new Uint8Array(16))
  if (bytes === undefined) {
    return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class BoardController {
  private tasks: TaskRecord[] = []
  private boardOpen = false
  private archiveView = false
  private selectedTaskId: string | undefined
  private pendingComposeDraft: ComposeTaskDraft | undefined
  private executionOptions: ExecutionOptionsSnapshot = { workspaces: [], presets: [], models: [] }
  private workspaceCreator: WorkspaceCreator | undefined
  private listeners = new Set<() => void>()
  private disposers: Array<() => void> = []
  private readonly now: () => number
  private readonly uuid: () => string
  private readonly pendingTaskIds = new Set<string>()
  private readonly taskQueues = new Map<string, Promise<void>>()
  private transportError: string | undefined
  private hostState: HostMirror | undefined
  private visibility: readonly TaskBoardVisibilityPredicate[] = []
  private grouping: readonly TaskBoardGroupingSelector[] = []
  private remoteSubscribed = false
  private remoteInitialization: Promise<boolean> | undefined

  constructor(private readonly deps: ControllerDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.uuid = deps.uuid ?? randomUuid
  }


  start(): void {
    this.tasks = this.deps.store.load()
    if (this.deps.transport !== undefined) void this.initializeRemote()
    const unsubscribeExternal = this.deps.transport === undefined ? this.deps.store.subscribeExternal?.(() => {
      this.tasks = this.deps.store.load()
      this.notify()
    }) : undefined
    if (unsubscribeExternal !== undefined) this.disposers.push(unsubscribeExternal)
    this.disposers.push(this.deps.sessions.subscribe(() => {
      this.onSessionsChanged()
    }))
    this.notify()
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.listeners.clear()
  }


  getSnapshot(): ControllerSnapshot {
    return {
      tasks: this.tasks,
      boardOpen: this.boardOpen,
      archiveView: this.archiveView,
      selectedTaskId: this.selectedTaskId,
      executionOptions: this.executionOptions,
      pendingTaskIds: [...this.pendingTaskIds],
      ...(this.workspaceCreator === undefined ? {} : { canCreateWorkspace: true }),
      ...(typeof this.deps.transport?.parseDraft === 'function' ? { canParseTask: true } : {}),
      ...(this.transportError === undefined ? {} : { transportError: this.transportError }),
      ...(this.hostState === undefined ? {} : { host: this.hostState }),
      visibility: this.visibility,
      grouping: this.grouping,
      ...(this.hostState?.extensions === undefined ? {} : { extensions: this.hostState.extensions }),
    }
  }

  registerVisibility(predicate: TaskBoardVisibilityPredicate): () => void {
    this.visibility = [...this.visibility, predicate]
    this.notify()
    return () => {
      const next = this.visibility.filter(candidate => candidate !== predicate)
      if (next.length === this.visibility.length) return
      this.visibility = next
      this.notify()
    }
  }

  registerGrouping(selector: TaskBoardGroupingSelector): () => void {
    this.grouping = [...this.grouping, selector]
    this.notify()
    return () => {
      const next = this.grouping.filter(candidate => candidate !== selector)
      if (next.length === this.grouping.length) return
      this.grouping = next
      this.notify()
    }
  }

  async dispatchExtension(request: TaskBoardExtensionActionRequest): Promise<boolean> {
    if (this.deps.transport === undefined) return false
    const action: TaskBoardAction = {
      kind: 'extension-action',
      extensionId: request.extensionId,
      action: request.action,
      ...(request.taskId === undefined ? {} : { taskId: request.taskId }),
      ...(request.payload === undefined ? {} : { payload: request.payload }),
    }
    return await this.commitRemote(action, request.taskId)
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  isHostBacked(): boolean {
    return this.deps.transport !== undefined
  }

  async retryHostSync(): Promise<boolean> {
    return await this.initializeRemote()
  }

  /** The settings write can publish an SSE frame from before the new document is visible, so its owner explicitly re-reads state. */
  refreshHostState(): void {
    void this.refreshRemote()
  }


  openBoard(): void {
    if (this.boardOpen) return
    this.boardOpen = true
    this.notify()
    this.selectPanel(TASK_BOARD_PANEL_ID)
  }

  openNewTaskWithDraft(draft: ComposeTaskDraft): void {
    this.pendingComposeDraft = draft
    if (!this.boardOpen) {
      this.openBoard()
      return
    }
    this.notify()
  }

  consumeComposeDraft(): ComposeTaskDraft | undefined {
    const draft = this.pendingComposeDraft
    this.pendingComposeDraft = undefined
    return draft
  }

  closeBoard(): void {
    this.boardOpen = false
    this.notify()
    this.selectPanel(null)
  }

  toggleBoard(): void {
    if (this.boardOpen) this.closeBoard()
    else this.openBoard()
  }

  syncPanelSelection(panelId: string | null): void {
    const open = panelId === TASK_BOARD_PANEL_ID
    if (open === this.boardOpen) return
    this.boardOpen = open
    this.notify()
  }

  private selectPanel(panelId: string | null): void {
    try {
      this.deps.panel?.select(panelId)
    } catch {
      // The layout service throws by contract before its root entry mounts;
      // the state flip above already stands, and the next selection retries.
    }
  }

  toggleArchiveView(): void {
    this.archiveView = !this.archiveView
    if (!this.archiveView && this.selectedTaskId !== undefined) {
      const selected = this.tasks.find(task => task.id === this.selectedTaskId)
      if (selected?.archivedAt !== undefined) this.selectedTaskId = undefined
    }
    this.notify()
  }

  openTask(id: string): void {
    if (this.tasks.some(task => task.id === id)) {
      this.selectedTaskId = id
      this.notify()
    }
  }

  closeTask(): void {
    if (this.selectedTaskId === undefined) return
    this.selectedTaskId = undefined
    this.notify()
  }


  createTask(input: NewTaskInput): TaskRecord | undefined {
    const id = this.uuid()
    const { task, tasks } = applyCreateTask(this.tasks, input, this.now(), id, this.mirrorDepth(), undefined, this.hostState?.cardDefaults)
    if (task === undefined) return undefined
    this.tasks = [...tasks]
    this.persistAndNotify()
    return task
  }

  async createTaskConfirmed(input: NewTaskInput & { attach?: string[] }): Promise<TaskRecord | undefined> {
    const { attach: _attach, ...cleanInput } = input
    if (this.deps.transport === undefined) return this.createTask(cleanInput)
    const id = this.uuid()
    const preview = applyCreateTask(this.tasks, cleanInput, this.now(), id, this.mirrorDepth(), undefined, this.hostState?.cardDefaults).task
    if (preview === undefined) return undefined
    return await this.commitRemote({ kind: 'create', id, input }, id)
      ? this.tasks.find(task => task.id === id)
      : undefined
  }

  /** Host confirmation decides the result; the legacy path applies synchronously. */
  async updateTask(id: string, patch: TaskUpdatePatch & { attach?: string[] }): Promise<boolean> {
    if (this.deps.transport !== undefined) {
      return await this.commitRemote({ kind: 'update', taskId: id, patch }, id)
    }
    const { attach: _attach, ...cleanPatch } = patch
    this.tasks = [...applyUpdateTask(this.tasks, id, cleanPatch, this.now())]
    this.persistAndNotify()
    return true
  }

  setExecutionOptions(patch: Partial<ExecutionOptionsSnapshot>): void {
    this.executionOptions = { ...this.executionOptions, ...patch }
    this.notify()
  }

  setWorkspaceCreator(creator: WorkspaceCreator | undefined): void {
    this.workspaceCreator = creator
    this.notify()
  }

  async createWorkspace(path: string): Promise<{ workspaceId: string }> {
    if (this.workspaceCreator === undefined) throw new Error('workspace creation is unavailable')
    return await this.workspaceCreator(path)
  }

  canParseTask(): boolean {
    return typeof this.deps.transport?.parseDraft === 'function'
  }

  async parseTaskDraft(request: TaskBoardParseRequest, signal?: AbortSignal): Promise<TaskBoardParseDraft> {
    const transport = this.deps.transport
    const parse = transport?.parseDraft
    if (transport === undefined || parse === undefined) throw new Error('task parsing is unavailable')
    return await parse.call(transport, request, signal)
  }

  async uploadAttachment(file: File, kind: TaskAttachmentKind): Promise<TaskAttachment | undefined> {
    const transport = this.deps.transport
    const upload = transport?.uploadAttachment
    if (transport === undefined || upload === undefined) return undefined
    return await upload.call(transport, file, kind)
  }

  async uploadStagedAttachment(file: File, kind: TaskAttachmentKind): Promise<{ stagedId?: string; attachment: TaskAttachment } | undefined> {
    const transport = this.deps.transport
    if (transport === undefined) return undefined
    if (typeof transport.uploadStagedAttachment === 'function') {
      return await transport.uploadStagedAttachment(file, kind)
    }
    const attachment = await this.uploadAttachment(file, kind)
    return attachment === undefined ? undefined : { attachment }
  }

  async setParallel(parallel: number): Promise<boolean> {
    const normalized = normalizeParallel(parallel)
    if (this.deps.transport !== undefined) {
      return await this.commitRemote({ kind: 'set-parallel', parallel: normalized })
    }
    return false
  }

  async gatherSessions(): Promise<boolean> {
    const transport = this.deps.transport
    if (transport === undefined || typeof transport.gatherSessions !== 'function') return false
    try {
      await transport.gatherSessions()
      return await this.refreshRemote()
    } catch (error) {
      await this.refreshRemote(messageOf(error))
      return false
    }
  }

  moveTask(id: string, status: TaskStatus): void {
    if (this.deps.transport !== undefined) {
      void this.commitRemote({ kind: 'move', taskId: id, status }, id)
      return
    }
    this.tasks = this.tasks.map(task => task.id === id ? withStatus(task, status, this.now()) : task)
    this.persistAndNotify()
  }

  deleteTask(id: string): void {
    if (this.deps.transport !== undefined) {
      void this.commitRemote({ kind: 'delete', taskId: id }, id)
      return
    }
    const { tasks, selectionCleared } = applyDeleteTask(this.tasks, this.selectedTaskId, id)
    this.tasks = [...tasks]
    if (selectionCleared) this.selectedTaskId = undefined
    this.persistAndNotify()
  }

  archiveTask(id: string): boolean {
    const { tasks, archived } = applyArchiveTask(this.tasks, id, this.now(), this.mirrorDepth())
    if (!archived) return false
    if (this.deps.transport !== undefined) {
      void this.commitRemote({ kind: 'archive', taskId: id }, id)
      return true
    }
    this.tasks = [...tasks]
    this.persistAndNotify()
    return true
  }

  async setParent(id: string, parentId: string | null): Promise<boolean> {
    if (this.deps.transport === undefined) {
      const result = applySetParent(this.tasks, id, parentId, this.now(), this.mirrorDepth())
      if (!result.applied) return false
      this.tasks = [...result.tasks]
      this.persistAndNotify()
      return true
    }
    return await this.commitRemote({ kind: 'set-parent', taskId: id, parentId }, id)
  }

  restoreTask(id: string): boolean {
    const { tasks, archived } = applyRestoreTask(this.tasks, id, this.now(), this.mirrorDepth())
    if (!archived) return false
    if (this.deps.transport !== undefined) {
      void this.commitRemote({ kind: 'restore', taskId: id }, id).then(restored => {
        if (restored && this.selectedTaskId === id) this.closeTask()
      })
      return true
    }
    this.tasks = [...tasks]
    if (this.selectedTaskId === id) this.selectedTaskId = undefined
    this.persistAndNotify()
    return true
  }

  async renameTag(from: string, to: string): Promise<boolean> {
    if (this.deps.transport !== undefined) {
      return await this.commitRemote({ kind: 'rename-tag', from, to })
    }
    const result = applyRenameTag(this.tasks, from, to, this.now())
    if (result.error !== undefined) return false
    if (result.changed) {
      this.tasks = [...result.tasks]
      this.persistAndNotify()
    }
    return true
  }

  async deleteTag(name: string): Promise<boolean> {
    if (this.deps.transport !== undefined) {
      return await this.commitRemote({ kind: 'delete-tag', name })
    }
    const result = applyDeleteTag(this.tasks, name, this.now())
    if (result.error !== undefined) return false
    if (result.changed) {
      this.tasks = [...result.tasks]
      this.persistAndNotify()
    }
    return true
  }


  setSchedule(id: string, patch: SetSchedulePatch): boolean {
    // The Host zone is the fallback a rule with no stored zone follows: the
    // mirrored snapshot carries it, and a controller without a Host mirror
    // (pure client tests) falls back to the process zone.
    const hostTimeZone = this.hostState?.scheduler.timeZone ?? resolveHostTimeZone()
    const { tasks, applied } = applySetSchedule(this.tasks, id, patch, this.now(), hostTimeZone)
    if (!applied) return false
    if (this.deps.transport !== undefined) {
      void this.commitRemote({ kind: 'set-schedule', taskId: id, patch }, id)
      return true
    }
    this.tasks = [...tasks]
    this.persistAndNotify()
    return true
  }

  /** Legacy schedule-roll seam retained for migration tests; production uses the Host ledger. */
  applyScheduleNextRun(id: string, nextRunAt: number | undefined, lastTriggeredAt: number | undefined): void {
    const next = applyScheduleRollForward(this.tasks, id, nextRunAt, lastTriggeredAt, this.now())
    this.tasks = [...next]
    this.persistAndNotify()
  }

  /** Legacy v1 reload retained for isolated migration tests. */
  reloadFromStore(): void {
    this.tasks = this.deps.store.load()
  }

  openSession(sessionId: string): void {
    this.closeBoard()
    this.deps.sessions.open(sessionId)
  }


  async runTask(id: string): Promise<boolean> {
    const task = this.tasks.find(candidate => candidate.id === id)
    // Only an open execution blocks a second launch; the 'running' column is a
    // board statement and a card parked there by hand still runs on request.
    if (task === undefined || task.archivedAt !== undefined || hasOpenExecution(task)) return false
    if (this.deps.transport === undefined) return false
    return await this.commitRemote({ kind: 'run', taskId: id }, id, currentOf(this.deps.sessions))
  }

  async confirmPermission(id: string): Promise<boolean> {
    const task = this.tasks.find(candidate => candidate.id === id)
    if (task === undefined) return false
    if (this.deps.transport === undefined) {
      this.tasks = this.tasks.map(candidate => candidate.id === id
        ? { ...candidate, permissionConfirmedAt: this.now(), updatedAt: this.now() }
        : candidate)
      this.persistAndNotify()
      return true
    }
    return await this.commitRemote({ kind: 'confirm-permission', taskId: id }, id)
  }

  async rerunTask(id: string): Promise<void> {
    const task = this.tasks.find(candidate => candidate.id === id)
    if (task === undefined || task.archivedAt !== undefined) return
    if (this.deps.transport === undefined) return
    await this.commitRemote({ kind: 'rerun', taskId: id }, id, currentOf(this.deps.sessions))
  }


  private onSessionsChanged(): void {
    // Intentionally empty: never close the board implicitly.
  }

  private persistAndNotify(): void {
    if (this.deps.transport === undefined) this.deps.store.save(this.tasks)
    this.notify()
  }

  private async commitRemote(action: TaskBoardAction, taskId?: string, initiator?: string): Promise<boolean> {
    const transport = this.deps.transport
    if (transport === undefined) return true
    if (taskId === undefined) return await this.performRemote(action, initiator)
    const previous = this.taskQueues.get(taskId) ?? Promise.resolve()
    const operation = previous.catch(() => {}).then(async () => await this.performRemote(action, initiator))
    const tail = operation.then(() => {}, () => {})
    this.taskQueues.set(taskId, tail)
    this.pendingTaskIds.add(taskId)
    this.notify()
    try {
      return await operation
    } finally {
      if (this.taskQueues.get(taskId) === tail) {
        this.taskQueues.delete(taskId)
        this.pendingTaskIds.delete(taskId)
        this.notify()
      }
    }
  }

  private async performRemote(action: TaskBoardAction, initiator?: string): Promise<boolean> {
    const transport = this.deps.transport
    if (transport === undefined) return true
    this.transportError = undefined
    this.notify()
    try {
      const accepted = this.acceptRemote(await transport.action(action, initiator))
      return accepted || await this.refreshRemote()
    } catch (error) {
      await this.refreshRemote(messageOf(error))
      return false
    }
  }

  private async initializeRemote(): Promise<boolean> {
    if (this.remoteInitialization !== undefined) return await this.remoteInitialization
    const initialization = this.doInitializeRemote()
    this.remoteInitialization = initialization
    try {
      return await initialization
    } finally {
      if (this.remoteInitialization === initialization) this.remoteInitialization = undefined
    }
  }

  private async doInitializeRemote(): Promise<boolean> {
    const transport = this.deps.transport
    if (transport === undefined) return true
    try {
      this.acceptRemote(await transport.bootstrap(this.tasks))
      if (!this.remoteSubscribed) {
        this.remoteSubscribed = true
        this.disposers.push(transport.subscribe((event) => { this.onRemoteEvent(event) }))
      }
      return true
    } catch (error) {
      this.transportError = messageOf(error)
      this.notify()
      return false
    }
  }

  /** Matching revisions update volatile fields in place and skip a full snapshot read. */
  private onRemoteEvent(event: TaskBoardEventPayload | undefined): void {
    const sameExtensions = event?.extensionsRevision === this.hostState?.extensionsRevision
    if (event !== undefined && this.hostState !== undefined && event.revision === this.hostState.revision && sameExtensions
      && typeof event.scheduler === 'object' && event.scheduler !== null
      && typeof event.power === 'object' && event.power !== null) {
      this.hostState = { ...this.hostState, revision: event.revision, scheduler: event.scheduler, power: event.power }
      this.notify()
      return
    }
    void this.refreshRemote()
  }

  /** Mirrors Host depth with the deployment default before the first snapshot. */
  private mirrorDepth(): number {
    return this.hostState?.maxSubtaskDepth ?? DEFAULT_SUBTASK_DEPTH
  }

  /** Takes published deployment constants from each full snapshot and carries over only keys the snapshot omits. */
  private mirrorOf(snapshot: TaskBoardSnapshot): HostMirror {
    const sessionDefaultPermission = snapshot.sessionDefaultPermission ?? this.hostState?.sessionDefaultPermission
    const maxSubtaskDepth = snapshot.maxSubtaskDepth ?? this.hostState?.maxSubtaskDepth
    // The new-card defaults are NOT carried over: the Host publishes a target
    // nothing configures by omitting it (protocol.ts states that explicitly), so
    // an absent key means "this deployment configures none". Carrying the last
    // value over would keep a CLEARED default alive in the create dialog, which
    // is the mirror image of the staleness this key is re-read for.
    const cardDefaults = snapshot.cardDefaults
    const extensions = snapshot.extensions
    const extensionsRevision = snapshot.extensionsRevision
    // The attachment limits are carried over: a deployment that lowers them
    // must keep the browser's refusal in step until the next snapshot.
    const attachmentLimits = snapshot.attachmentLimits ?? this.hostState?.attachmentLimits
    return {
      revision: snapshot.revision,
      scheduler: snapshot.scheduler,
      power: snapshot.power,
      ...(extensionsRevision === undefined ? {} : { extensionsRevision }),
      ...(sessionDefaultPermission === undefined ? {} : { sessionDefaultPermission }),
      ...(maxSubtaskDepth === undefined ? {} : { maxSubtaskDepth }),
      ...(cardDefaults === undefined ? {} : { cardDefaults }),
      ...(extensions === undefined ? {} : { extensions }),
      ...(attachmentLimits === undefined ? {} : { attachmentLimits }),
      ...(snapshot.parallel === undefined ? {} : { parallel: snapshot.parallel }),
    }
  }

  private async refreshRemote(preserveError?: string): Promise<boolean> {
    const transport = this.deps.transport
    if (transport === undefined) return true
    try {
      this.acceptRemote(await transport.state())
      if (preserveError !== undefined) {
        this.transportError = preserveError
        this.notify()
      }
      return true
    } catch (error) {
      this.transportError = preserveError ?? messageOf(error)
      this.notify()
      return false
    }
  }

  private acceptRemote(snapshot: TaskBoardSnapshot): boolean {
    const currentLedgerId = this.hostState?.scheduler.ledgerId
    const nextLedgerId = snapshot.scheduler.ledgerId
    const sameGeneration = currentLedgerId === nextLedgerId
    if (sameGeneration && this.hostState !== undefined && snapshot.revision < this.hostState.revision) return false
    this.tasks = snapshot.tasks.map(task => ({ ...task, status: normalizeTaskStatus(task.status) ?? 'todo' }))
    this.hostState = this.mirrorOf(snapshot)
    this.transportError = undefined
    if (this.selectedTaskId !== undefined && !this.tasks.some(task => task.id === this.selectedTaskId)) {
      this.selectedTaskId = undefined
    }
    if (!this.archiveView && this.selectedTaskId !== undefined
      && this.tasks.find(task => task.id === this.selectedTaskId)?.archivedAt !== undefined) {
      this.selectedTaskId = undefined
    }
    this.notify()
    return true
  }

  private notify(): void {
    for (const fn of [...this.listeners]) fn()
  }
}
