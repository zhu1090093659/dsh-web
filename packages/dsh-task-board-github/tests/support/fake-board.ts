/**
 * Mirror the board contract gates so provider tests stay inside this package.
 */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  TaskBoardEventFace,
  TaskBoardExecutionSettledEvent,
  TaskBoardExtension,
  TaskBoardExtensionHost,
  TaskBoardExtensionPayload,
  TaskBoardHostFace,
  TaskBoardLinkedTask,
  TaskBoardStatusChangedEvent,
  TaskBoardTaskDeletedEvent,
} from '../../src/core/contract.ts'
import type { HostTimerFace } from '../../src/core/timers.ts'
import type { ExecutionRecord, TaskRecord, TaskStatus } from '../../src/core/task-record.ts'

const PAYLOAD_LIMIT_BYTES = 64 * 1024

function isJsonValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return true
    case 'number':
      return Number.isFinite(value)
    case 'object':
      break
    default:
      return false
  }
  if (Array.isArray(value)) return value.every(isJsonValue)
  return Object.values(value as Record<string, unknown>).every(isJsonValue)
}

export function isAcceptablePayload(value: unknown): value is TaskBoardExtensionPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (!isJsonValue(value)) return false
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= PAYLOAD_LIMIT_BYTES
  } catch {
    return false
  }
}

interface Admitted {
  readonly extension: TaskBoardExtension
  active: boolean
  readonly subscriptions: Record<keyof TaskBoardEventFace, Set<(event: never) => void>>
  readonly tools: string[]
}

export class FakeBoard {
  readonly records = new Map<string, TaskRecord>()
  boardEnabled = true
  readonly published: Record<string, TaskBoardExtensionPayload> = {}
  readonly statusChanges: TaskBoardStatusChangedEvent[] = []
  readonly settlements: TaskBoardExecutionSettledEvent[] = []
  readonly deletions: TaskBoardTaskDeletedEvent[] = []
  failNextIntegrationWrite = false
  integrationWrites = 0
  readonly toolNames: string[] = []
  readonly toolRegistrations: string[] = []

  private readonly admitted: Admitted[] = []
  private readonly now: () => number
  private sequence = 0

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => 1_000)
  }

  seed(record: Partial<TaskRecord> & { id: string }): TaskRecord {
    const task: TaskRecord = {
      title: 'Seeded',
      description: '',
      prompt: 'p',
      status: 'todo',
      createdAt: this.now(),
      updatedAt: this.now(),
      executions: [],
      ...record,
    }
    this.records.set(task.id, task)
    return task
  }

  admit(extension: TaskBoardExtension): () => void {
    const entry: Admitted = {
      extension,
      active: false,
      subscriptions: { onStatusChanged: new Set(), onExecutionSettled: new Set(), onTaskDeleted: new Set() },
      tools: [],
    }
    this.admitted.push(entry)
    this.reconcile()
    return () => {
      this.stop(entry)
      this.admitted.splice(this.admitted.indexOf(entry), 1)
    }
  }

  reconcile(): void {
    for (const entry of this.admitted) {
      const wanted = this.boardEnabled && (entry.extension.enabled?.() ?? true)
      if (wanted === entry.active) continue
      if (wanted) this.start(entry)
      else this.stop(entry)
    }
  }

  isActive(extensionId: string): boolean {
    return this.admitted.some(entry => entry.extension.id === extensionId && entry.active)
  }

  hostFace(): TaskBoardHostFace {
    return {
      registerExtension: extension => this.admit(extension),
      isExtensionEnabled: extensionId => this.isActive(extensionId),
    }
  }

  emitStatusChanged(event: TaskBoardStatusChangedEvent): void {
    this.statusChanges.push(event)
    this.emit('onStatusChanged', event)
  }

  emitExecutionSettled(event: TaskBoardExecutionSettledEvent): void {
    this.settlements.push(event)
    this.emit('onExecutionSettled', event)
  }

  emitTaskDeleted(event: TaskBoardTaskDeletedEvent): void {
    this.deletions.push(event)
    this.emit('onTaskDeleted', event)
  }

  dispose(): void {
    for (const entry of [...this.admitted]) this.stop(entry)
    this.admitted.length = 0
  }


  private start(entry: Admitted): void {
    entry.active = true
    entry.extension.start?.(this.capabilities(entry))
  }

  private stop(entry: Admitted): void {
    if (entry.active) {
      entry.active = false
      for (const kind of Object.keys(entry.subscriptions) as Array<keyof TaskBoardEventFace>) {
        entry.subscriptions[kind].clear()
      }
      try {
        entry.extension.stop?.()
      } catch {
        // A provider that throws on stop degrades only itself.
      }
    }
    for (const name of entry.tools.splice(0)) {
      const index = this.toolNames.indexOf(name)
      if (index !== -1) this.toolNames.splice(index, 1)
    }
    delete this.published[entry.extension.id]
  }

  private emit(kind: keyof TaskBoardEventFace, payload: unknown): void {
    for (const entry of this.admitted) {
      if (!entry.active) continue
      for (const callback of [...entry.subscriptions[kind]]) {
        try {
          ;(callback as (event: unknown) => void)(payload)
        } catch {
          // Every callback runs isolated, exactly as the board documents.
        }
      }
    }
  }

  readonly followUps: Array<{ taskId: string, text: string }> = []
  followUpError: Error | undefined
  supportsFollowUp = true

  private capabilities(entry: Admitted): TaskBoardExtensionHost {
    const id = entry.extension.id
    const subscribe = (kind: keyof TaskBoardEventFace, callback: (event: never) => void): (() => void) => {
      if (!entry.active) throw new Error(`extension "${id}" cannot subscribe while disabled`)
      entry.subscriptions[kind].add(callback)
      return () => { entry.subscriptions[kind].delete(callback) }
    }
    const face: TaskBoardExtensionHost = {
      tasks: {
        list: () => [...this.records.values()],
        get: taskId => this.records.get(taskId),
        create: (draft, options) => this.createTask(id, draft, options),
        patchContent: (taskId, patch) => { this.patchContent(taskId, patch) },
        setStatus: (taskId, status, initiator) => { this.setStatus(taskId, status, initiator) },
        linked: () => this.linked(id),
      },
      integration: {
        read: taskId => {
          if (!entry.active) throw new Error(`extension "${id}" cannot read while disabled`)
          const value = this.records.get(taskId)?.integrations?.[id]
          return isAcceptablePayload(value) ? value : undefined
        },
        write: (taskId, payload) => { this.writeIntegration(id, taskId, payload) },
      },
      events: {
        onStatusChanged: callback => subscribe('onStatusChanged', callback as (event: never) => void),
        onExecutionSettled: callback => subscribe('onExecutionSettled', callback as (event: never) => void),
        onTaskDeleted: callback => subscribe('onTaskDeleted', callback as (event: never) => void),
      },
      publish: summary => {
        if (!entry.active) throw new Error(`extension "${id}" cannot publish while disabled`)
        if (!isAcceptablePayload(summary)) throw new Error('published summary must be a pure JSON object within the size limit')
        this.published[id] = summary
      },
      registerTool: definition => this.registerTool(entry, definition),
    }
    if (this.supportsFollowUp) {
      face.sessions = {
        followUp: async (taskId, text) => {
          if (this.followUpError !== undefined) throw this.followUpError
          this.followUps.push({ taskId, text })
        },
      }
    }
    return face
  }

  private createTask(
    extensionId: string,
    draft: { title: string; description: string; prompt: string; status?: TaskStatus; parentId?: string; workspaceId?: string },
    options?: { payload?: TaskBoardExtensionPayload; hidden?: boolean },
  ): TaskRecord {
    const task: TaskRecord = {
      id: `task-${String(++this.sequence)}`,
      title: draft.title,
      description: draft.description,
      prompt: draft.prompt,
      status: draft.status ?? 'todo',
      createdAt: this.now(),
      updatedAt: this.now(),
      executions: [],
      ...(draft.parentId === undefined ? {} : { parentId: draft.parentId }),
      ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
      ...(options?.hidden === true ? { hidden: true } : {}),
      ...(options?.payload === undefined ? {} : { integrations: { [extensionId]: options.payload } }),
    }
    this.records.set(task.id, task)
    return task
  }

  private patchContent(taskId: string, patch: { title?: string; description?: string; prompt?: string }): void {
    const task = this.records.get(taskId)
    if (task === undefined) throw new Error(`no task with id ${taskId}`)
    if (task.executions.length > 0 || task.archivedAt !== undefined) {
      throw new Error(`task ${taskId} has started executing; its content is read-only`)
    }
    this.records.set(taskId, { ...task, ...patch })
  }

  private setStatus(taskId: string, status: TaskStatus, initiator?: string): void {
    const task = this.records.get(taskId)
    if (task === undefined) throw new Error(`no task with id ${taskId}`)
    const previous = task.status
    this.records.set(taskId, { ...task, status, updatedAt: this.now() })
    this.emitStatusChanged({ taskId, status, previous, ...(initiator === undefined ? {} : { initiator }) })
  }

  private linked(extensionId: string): readonly TaskBoardLinkedTask[] {
    const result: TaskBoardLinkedTask[] = []
    for (const task of this.records.values()) {
      const payload = task.integrations?.[extensionId]
      if (!isAcceptablePayload(payload)) continue
      result.push({ task, payload })
    }
    return result
  }

  private writeIntegration(extensionId: string, taskId: string, payload: TaskBoardExtensionPayload): void {
    this.integrationWrites += 1
    if (this.failNextIntegrationWrite) {
      this.failNextIntegrationWrite = false
      throw new Error('injected integration write failure')
    }
    if (!isAcceptablePayload(payload)) throw new Error('integration payload must be a pure JSON object within the size limit')
    const task = this.records.get(taskId)
    if (task === undefined) throw new Error(`no task with id ${taskId}`)
    const current = this.records.get(taskId)?.integrations?.[extensionId]
    const next: TaskBoardExtensionPayload = isAcceptablePayload(current) ? { ...current } : {}
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) delete next[key]
      else next[key] = value
    }
    if (!isAcceptablePayload(next)) throw new Error('merged integration payload exceeds the size limit')
    this.records.set(taskId, { ...task, integrations: { ...task.integrations, [extensionId]: next } })
  }

  private registerTool(entry: Admitted, definition: ToolDefinition): () => void {
    if (!entry.active) throw new Error(`extension "${entry.extension.id}" cannot register a tool while disabled`)
    entry.tools.push(definition.name)
    this.toolNames.push(definition.name)
    this.toolRegistrations.push(definition.name)
    return () => {
      const entryIndex = entry.tools.indexOf(definition.name)
      if (entryIndex !== -1) entry.tools.splice(entryIndex, 1)
      const liveIndex = this.toolNames.indexOf(definition.name)
      if (liveIndex !== -1) this.toolNames.splice(liveIndex, 1)
    }
  }
}

export function plainTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    title: 'Task',
    description: '',
    prompt: 'p',
    status: 'todo',
    createdAt: 1_000,
    updatedAt: 1_000,
    executions: [],
    ...overrides,
  }
}

export function withExecution(task: TaskRecord, execution: ExecutionRecord): TaskRecord {
  return { ...task, executions: [...task.executions, execution] }
}

export interface RecordingTimers {
  timers: HostTimerFace
  armed: Array<{ kind: 'interval' | 'timeout'; delay: number }>
  cancelledCount(): number
}

export function recordingTimers(): RecordingTimers {
  const armed: Array<{ kind: 'interval' | 'timeout'; delay: number }> = []
  let cancelled = 0
  return {
    armed,
    cancelledCount: () => cancelled,
    timers: {
      timeout: (_callback: () => void, delay: number) => {
        armed.push({ kind: 'timeout', delay })
        return () => { cancelled += 1 }
      },
      interval: (_callback: () => void, delay: number) => {
        armed.push({ kind: 'interval', delay })
        return () => { cancelled += 1 }
      },
    },
  }
}
