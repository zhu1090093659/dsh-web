import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import { AgentsError, isAgentsError } from '../core/errors.ts'
import {
  HARNESS_PROMPT_MAX_LENGTH,
  type HarnessLiveSessionView,
  type HarnessRuntimePatch,
  HarnessProfile,
  HarnessSessionStatus,
  HarnessTranscriptEntry,
  NativeMirrorStatusView,
} from '../protocol.ts'
import type { HarnessHostFace } from './harness-service.ts'
import type { HarnessSessionSnapshot } from './harness-session.ts'
import { resolveHarnessCwd } from './harness-runner.ts'

export const NATIVE_MIRROR_REGISTRY_FILE = 'native-mirrors.json'
export const NATIVE_MIRROR_SYNC_DEBOUNCE_MS = 40
export const NATIVE_MIRROR_SWEEP_MS = 1_500
export const NATIVE_MIRROR_MAX_QUEUED = 32
export const NATIVE_MIRROR_MAX_REOPEN_FAILURES = 3
const TURN_ERROR_MESSAGE_MAX = 2_000

export interface NativeMirrorData {
  flush(): Promise<void>
  close(): Promise<void>
}

export interface NativeMirrorSession {
  readonly id: string
  readonly seq: number
  readonly header?: { readonly cwd?: string }
  snapshotEvents?(): readonly unknown[]
  append(type: string, data: unknown, opts?: unknown): unknown
}

export interface NativeMirrorSessionDataService {
  create(header: Record<string, unknown>, options?: { seed?: readonly unknown[] }): Promise<NativeMirrorData>
  open(id: string, options: { mode: 'write' }): Promise<NativeMirrorData>
}

export interface NativeMirrorSessionStore {
  get?(id: string): NativeMirrorSession | undefined
  prepare(data: NativeMirrorData, options: { mode: 'create' | 'restore' }): NativeMirrorSession
  enter(session: NativeMirrorSession): () => void
  announce(session: NativeMirrorSession): void
}

interface QueuedPrompt {
  readonly text: string
  readonly requestId?: string
}

interface DisplayPrompt {
  readonly text: string
  readonly requestId?: string
}

interface LiveStreamAttempt {
  readonly entrySeq: number
  readonly kind: 'thought' | 'assistant'
  readonly attemptId: string
  readonly turn: number
  readonly step: number
  chunkCount: number
  streamedText: string
}

interface MirrorRecord {
  readonly localId: string
  harnessSessionId: string
  profile: HarnessProfile
  title: string
  cwd: string
  firstPromptPrefix?: string
  briefSent: boolean
  readonly displayQueue: DisplayPrompt[]
  readonly queue: QueuedPrompt[]
  cursorSeq: number
  activeHarnessTurn: number
  mirrorTurn: number
  turnOpen: boolean
  mirrorStep: number
  stepOpen: boolean
  liveStream?: LiveStreamAttempt
  streamRevision: number
  lastEmittedRunning: boolean
  cancelRequested: boolean
  reopenFailures: number
  queuePaused: boolean
  readonly errorNotices: string[]
  readonly droppedRequestIds: Set<string>
  turnError?: string
  lastView?: HarnessLiveSessionView
  reopening?: Promise<unknown>
  data: NativeMirrorData
  session: NativeMirrorSession
  detach: () => void
  syncing: boolean
  dirty: boolean
  draining: boolean
  timer?: ReturnType<typeof setTimeout>
  closed: boolean
}

interface PersistedMirror {
  localId: string
  profile: HarnessProfile
  title: string
  cwd: string
  harnessSessionId: string
  firstPromptPrefix?: string
  briefSent: boolean
  cursorSeq: number
  activeHarnessTurn: number
  mirrorTurn: number
  mirrorStep: number
  turnOpen: boolean
  stepOpen: boolean
}

interface RegistryFile {
  version: 1
  mirrors: PersistedMirror[]
}

export interface NativeAgentMirrorOptions {
  harness: HarnessHostFace
  getService(name: string): unknown
  emit(event: string, ...args: unknown[]): void
  dir?: string
  now?: () => number
  syncDebounceMs?: number
  sweepMs?: number
  warn?(message: string, error?: unknown): void
}

interface TextContentBlock {
  type: 'text' | 'reasoning'
  text: string
}

interface ToolContentBlock {
  type: 'tool-call'
  id: string
  name: string
  arguments: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function appendedSeq(result: unknown, fallback: number): number {
  if (isRecord(result) && typeof result.seq === 'number' && Number.isSafeInteger(result.seq)) return result.seq
  return fallback
}

function atomicWriteJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = filePath + '.' + String(process.pid) + '.' + randomUUID() + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, filePath)
}

function isTerminalTool(entry: HarnessTranscriptEntry): boolean {
  const status = entry.tool?.status
  return status === 'completed' || status === 'failed'
}

function toolNameOf(entry: HarnessTranscriptEntry): string {
  const kind = entry.tool?.kind
  const slug = kind !== undefined && kind !== '' ? kind.replace(/[^a-zA-Z0-9_]/g, '_') : 'tool'
  return 'harness_' + slug
}

function toolArgumentsOf(entry: HarnessTranscriptEntry): string {
  return JSON.stringify({ title: entry.tool?.title ?? entry.text })
}

function toolResultTextOf(entry: HarnessTranscriptEntry): string {
  const tool = entry.tool
  if (tool?.content !== undefined && tool.content !== '') return tool.content
  if (tool?.summary !== undefined && tool.summary !== '') return tool.summary
  return tool?.title ?? entry.text
}

function callIdOf(entry: HarnessTranscriptEntry): string {
  return 'harness-call-' + String(entry.seq)
}

function boundedErrorMessage(text: string | undefined): string {
  const trimmed = text === undefined ? '' : text.trim()
  const base = trimmed === '' ? 'the harness turn failed' : trimmed
  return base.length > TURN_ERROR_MESSAGE_MAX ? base.slice(0, TURN_ERROR_MESSAGE_MAX) : base
}

export class NativeAgentMirror {
  private readonly harness: HarnessHostFace
  private readonly getService: (name: string) => unknown
  private readonly emit: (event: string, ...args: unknown[]) => void
  private readonly registryPath: string
  private readonly now: () => number
  private readonly debounceMs: number
  private readonly warnFn: (message: string, error?: unknown) => void
  private readonly records = new Map<string, MirrorRecord>()
  private readonly unsubscribeHarness: (() => void) | undefined
  private sweepTimer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(options: NativeAgentMirrorOptions) {
    this.harness = options.harness
    this.getService = options.getService
    this.emit = options.emit
    this.registryPath = join(options.dir ?? '', NATIVE_MIRROR_REGISTRY_FILE)
    this.now = options.now ?? (() => Date.now())
    this.debounceMs = options.syncDebounceMs ?? NATIVE_MIRROR_SYNC_DEBOUNCE_MS
    this.warnFn = options.warn ?? (() => undefined)
    this.unsubscribeHarness = this.harness.onSessionChange?.((sessionId) => { this.onHarnessChange(sessionId) })
    const sweepMs = options.sweepMs ?? NATIVE_MIRROR_SWEEP_MS
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => { this.syncNow() }, sweepMs)
      this.sweepTimer.unref?.()
    }
  }

  ids(): string[] {
    return [...this.records.keys()]
  }

  isMirror(localSessionId: string): boolean {
    return this.records.has(localSessionId)
  }

  async restore(): Promise<void> {
    const persisted = this.readRegistry()
    if (persisted.length === 0) return
    for (const row of persisted) {
      if (this.disposed || this.records.has(row.localId)) continue
      try {
        const data = await this.sessionData().open(row.localId, { mode: 'write' })
        const sessions = this.sessionStore()
        const session = sessions.prepare(data, { mode: 'restore' })
        await data.flush()
        const detach = sessions.enter(session)
        try {
          sessions.announce(session)
        } catch (error) {
          detach()
          await data.close().catch(() => undefined)
          throw error
        }
        const record: MirrorRecord = {
          localId: row.localId,
          harnessSessionId: row.harnessSessionId,
          profile: row.profile,
          title: row.title,
          cwd: row.cwd,
          ...(row.firstPromptPrefix === undefined ? {} : { firstPromptPrefix: row.firstPromptPrefix }),
          briefSent: row.briefSent,
          displayQueue: [],
          queue: [],
          cursorSeq: row.cursorSeq,
          activeHarnessTurn: row.activeHarnessTurn,
          mirrorTurn: row.mirrorTurn,
          turnOpen: row.turnOpen,
          mirrorStep: row.mirrorStep,
          stepOpen: row.stepOpen,
          streamRevision: 0,
          lastEmittedRunning: false,
          cancelRequested: false,
          reopenFailures: 0,
          queuePaused: false,
          errorNotices: [],
          droppedRequestIds: new Set(),
          data,
          session,
          detach,
          syncing: false,
          dirty: false,
          draining: false,
          closed: false,
        }
        // sessionData.open(mode: 'write') already wrote interruptedTurnClosers to disk; never append duplicates here.
        record.stepOpen = false
        record.turnOpen = false
        record.activeHarnessTurn = -1
        this.records.set(record.localId, record)
        this.syncRecord(record)
        this.persistRegistry()
      } catch (error) {
        this.warnFn('dsh-agents failed to restore native mirror session ' + row.localId, error)
      }
    }
  }

  async open(input: { profile: HarnessProfile; title: string; baseCwd: string; firstPromptPrefix?: string }): Promise<{ sessionId: string }> {
    if (this.disposed) throw new AgentsError('harness-start-failed', 'the native mirror is shutting down')
    const openSession = this.harness.openSession
    if (openSession === undefined || this.harness.message === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no streaming harness session host')
    }
    const cwd = input.profile.transport === 'ssh' && input.profile.cwd?.startsWith('/') === true
      ? input.profile.cwd
      : resolveHarnessCwd(input.profile.cwd, input.baseCwd)
    // Resolve host services before spawning a CLI so missing services fail without leaking a process.
    const dataService = this.sessionData()
    const sessions = this.sessionStore()
    const handle = await openSession.call(this.harness, input.profile, { baseCwd: cwd })
    const localId = 'session-' + randomUUID()
    const header: Record<string, unknown> = {
      version: 4,
      id: localId,
      createdAt: this.now(),
      cwd,
      isSeeded: false,
      delegationDepth: 0,
    }
    let data: NativeMirrorData | undefined
    let session: NativeMirrorSession | undefined
    let detach: (() => void) | undefined
    try {
      data = await dataService.create(header)
      session = sessions.prepare(data, { mode: 'restore' })
      await data.flush()
      detach = sessions.enter(session)
      sessions.announce(session)
      session.append('session/title', { title: input.title, messageSeqs: [], source: { kind: 'user' } })
      await data.flush().catch(() => undefined)
      if (data === undefined || session === undefined || detach === undefined) throw new AgentsError('session-create-failed', 'the mirror session data was not created')
    } catch (error) {
      if (detach !== undefined) { try { detach() } catch { /* already detached */ } }
      if (data !== undefined) { try { await data.close() } catch { /* already closed */ } }
      try { await this.harness.closeSession?.(handle.id) } catch { /* CLI already exited */ }
      throw error
    }
    const record: MirrorRecord = {
      localId,
      harnessSessionId: handle.id,
      profile: input.profile,
      title: input.title,
      cwd,
      ...(input.firstPromptPrefix === undefined || input.firstPromptPrefix === '' ? {} : { firstPromptPrefix: input.firstPromptPrefix }),
      briefSent: false,
      displayQueue: [],
      queue: [],
      cursorSeq: 0,
      activeHarnessTurn: -1,
      mirrorTurn: 0,
      turnOpen: false,
      mirrorStep: 0,
      stepOpen: false,
      streamRevision: 0,
      lastEmittedRunning: false,
      cancelRequested: false,
      reopenFailures: 0,
      queuePaused: false,
      errorNotices: [],
      droppedRequestIds: new Set(),
      data,
      session,
      detach,
      syncing: false,
      dirty: false,
      draining: false,
      closed: false,
    }
    this.records.set(localId, record)
    this.persistRegistry()
    this.syncRecord(record)
    return { sessionId: localId }
  }

  async openOnExistingSession(input: { sessionId: string; profile: HarnessProfile; title?: string; firstPromptPrefix?: string }): Promise<{ sessionId: string }> {
    if (this.disposed) throw new AgentsError('harness-start-failed', 'the native mirror is shutting down')
    const existing = this.records.get(input.sessionId)
    if (existing !== undefined && !existing.closed) {
      return await this.rebind({
        localSessionId: input.sessionId,
        profile: input.profile,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.firstPromptPrefix === undefined ? {} : { firstPromptPrefix: input.firstPromptPrefix }),
      })
    }
    const openSession = this.harness.openSession
    if (openSession === undefined || this.harness.message === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no streaming harness session host')
    }
    const sessions = this.sessionStore()
    const live = sessions.get?.(input.sessionId)
    if (live === undefined) throw new AgentsError('session-create-failed', 'no live local session is available for ' + input.sessionId)
    const cwd = resolveHarnessCwd(input.profile.cwd, live.header?.cwd ?? process.cwd())
    const handle = await openSession.call(this.harness, input.profile, { baseCwd: cwd })
    let mirrorTurn = 0
    for (const event of live.snapshotEvents?.() ?? []) {
      if (isRecord(event) && event.type === 'turn/start' && isRecord(event.data) && typeof event.data.turn === 'number') mirrorTurn = Math.max(mirrorTurn, event.data.turn)
    }
    const data: NativeMirrorData = { flush: async () => undefined, close: async () => undefined }
    const record: MirrorRecord = {
      localId: input.sessionId, harnessSessionId: handle.id, profile: input.profile, title: input.profile.name, cwd,
      ...(input.firstPromptPrefix === undefined || input.firstPromptPrefix === '' ? {} : { firstPromptPrefix: input.firstPromptPrefix }),
      briefSent: false, displayQueue: [], queue: [], cursorSeq: 0, activeHarnessTurn: -1, mirrorTurn,
      turnOpen: false, mirrorStep: 0, stepOpen: false, streamRevision: 0, lastEmittedRunning: false,
      cancelRequested: false, reopenFailures: 0, queuePaused: false, errorNotices: [], droppedRequestIds: new Set(),
      data, session: live, detach: () => undefined, syncing: false, dirty: false, draining: false, closed: false,
    }
    this.records.set(record.localId, record)
    this.persistRegistry()
    this.syncRecord(record)
    return { sessionId: input.sessionId }
  }

  async prompt(input: { localSessionId: string; text: string; requestId?: string }): Promise<{ accepted: true }> {
    const record = this.requireRecord(input.localSessionId)
    if (record.queue.length >= NATIVE_MIRROR_MAX_QUEUED) {
      throw new AgentsError('harness-session-busy', 'too many messages are already queued for this harness session')
    }
    record.reopenFailures = 0
    record.queuePaused = false
    const item: QueuedPrompt = { text: input.text, ...(input.requestId === undefined ? {} : { requestId: input.requestId }) }
    record.queue.push(item)
    try {
      await this.drainQueue(record, record.queue.length === 1)
    } catch (error) {
      const index = record.queue.indexOf(item)
      if (index >= 0) record.queue.splice(index, 1)
      throw error
    }
    return { accepted: true }
  }

  async cancel(localSessionId: string): Promise<{ accepted: true; droppedRequestIds: string[] }> {
    const record = this.requireRecord(localSessionId)
    const dropped = new Set<string>()
    for (const item of record.queue) if (item.requestId !== undefined) dropped.add(item.requestId)
    record.queue.splice(0, record.queue.length)
    record.cancelRequested = true
    const cancelSession = this.harness.cancelSession
    let cancelFailed = false
    try {
      if (cancelSession !== undefined && this.harnessSessionAlive(record.harnessSessionId)) {
        await cancelSession.call(this.harness, record.harnessSessionId)
      }
    } catch (error) {
      cancelFailed = true
      this.warnFn('dsh-agents native mirror cancel failed', error)
    } finally {
      this.syncRecord(record)
      if (cancelFailed || !record.turnOpen) record.cancelRequested = false
      this.persistRegistry()
    }
    return { accepted: true, droppedRequestIds: [...dropped] }
  }

  /** Roll back a failed launch mirror so it disappears from the sidebar and native-mirrors.json. */
  async discard(localSessionId: string): Promise<void> {
    const record = this.records.get(localSessionId)
    if (record === undefined) return
    record.closed = true
    this.stopRecordTimers(record)
    this.abandonLiveStream(record)
    this.records.delete(record.localId)
    this.persistRegistry()
    try { await this.harness.closeSession?.(record.harnessSessionId) } catch (error) { this.warnFn('dsh-agents native mirror discard CLI close failed', error) }
    try {
      const registry = this.getService('workspaceRegistry') as { archiveSession?: (id: string) => Promise<void> } | undefined
      if (typeof registry?.archiveSession === 'function') await registry.archiveSession(record.localId)
    } catch (error) { this.warnFn('dsh-agents native mirror discard archive failed', error) }
    try { record.detach() } catch (error) { this.warnFn('dsh-agents native mirror discard detach failed', error) }
    try { await record.data.close() } catch (error) { this.warnFn('dsh-agents native mirror discard data close failed', error) }
  }

  /** Remove mirrors for permanently deleted local sessions; safe when two deletion events race. */
  async removeDeletedSessions(localSessionIds: Iterable<string>): Promise<void> {
    const ids = new Set(localSessionIds)
    if (ids.size === 0) return
    const removed: MirrorRecord[] = []
    for (const id of ids) {
      const record = this.records.get(id)
      if (record === undefined || record.closed) continue
      record.closed = true
      this.records.delete(id)
      removed.push(record)
    }
    if (removed.length === 0) return
    this.persistRegistry()
    for (const record of removed) {
      await this.teardownDeletedRecord(record)
    }
  }

  async permission(input: { localSessionId: string; requestId: string; optionId: string }): Promise<{ ok: true }> {
    const record = this.requireRecord(input.localSessionId)
    if (this.harness.respondPermission === undefined || !this.harnessSessionAlive(record.harnessSessionId)) {
      throw new AgentsError('harness-session-closed', 'the harness session is no longer live')
    }
    const respond = this.harness.respondPermission.bind(this.harness)
    const view = await respond(record.harnessSessionId, input.requestId, input.optionId)
    record.lastView = view
    this.syncRecord(record)
    return { ok: true }
  }

  status(localSessionId: string): NativeMirrorStatusView {
    const record = this.requireRecord(localSessionId)
    const view = record.lastView
    const runtime = this.harness.sessionRuntime?.(record.harnessSessionId)
    const status: HarnessSessionStatus = view?.status ?? 'idle'
    const model = runtime?.model ?? view?.model ?? record.profile.model
    const reasoningEffort = runtime?.reasoningEffort ?? view?.reasoningEffort ?? record.profile.reasoningEffort
    const sessionMode = runtime?.sessionMode ?? view?.sessionMode ?? record.profile.sessionMode
    const options = runtime?.options ?? view?.options
    return {
      localSessionId,
      title: record.title,
      profileName: record.profile.name,
      profileId: record.profile.id,
      status,
      running: record.lastEmittedRunning,
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(sessionMode === undefined ? {} : { sessionMode }),
      ...(options === undefined ? {} : { options }),
      ...(view?.permission === undefined ? {} : { permission: view.permission }),
      ...(view?.lastError === undefined ? {} : { lastError: view.lastError }),
      ...(record.droppedRequestIds.size === 0 ? {} : { droppedRequestIds: [...record.droppedRequestIds] }),
    }
  }

  async refreshStatus(localSessionId: string, refresh = false): Promise<NativeMirrorStatusView> {
    const record = this.requireRecord(localSessionId)
    if (refresh && !this.harnessSessionAlive(record.harnessSessionId)) {
      await this.ensureLiveSession(record).catch(() => undefined)
    }
    if (refresh && this.harness.refreshSessionRuntime !== undefined) {
      await this.harness.refreshSessionRuntime(record.harnessSessionId).catch(() => undefined)
    }
    return this.status(localSessionId)
  }

  async configure(input: { localSessionId: string } & HarnessRuntimePatch): Promise<NativeMirrorStatusView> {
    const record = this.requireRecord(input.localSessionId)
    if (this.harness.configureSession === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'this host cannot configure live harness sessions')
    }
    if (record.lastEmittedRunning || record.draining || record.queue.length > 0 || record.turnOpen) {
      throw new AgentsError('harness-session-busy', 'wait for the current harness turn to finish or stop it before changing model settings')
    }
    const patch: HarnessRuntimePatch = {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      ...(input.sessionMode === undefined ? {} : { sessionMode: input.sessionMode }),
    }
    if (!this.harnessSessionAlive(record.harnessSessionId)) await this.ensureLiveSession(record)
    const view = await this.harness.configureSession(record.harnessSessionId, patch)
    record.lastView = view
    record.profile = {
      ...record.profile,
      ...(view.model !== undefined ? { model: view.model } : {}),
      ...(view.reasoningEffort !== undefined ? { reasoningEffort: view.reasoningEffort } : {}),
      ...(view.sessionMode !== undefined ? { sessionMode: view.sessionMode } : {}),
    }
    this.persistRegistry()
    return await this.refreshStatus(record.localId, false)
  }

  /** Switch a live mirror to another profile or apply live pins without leaving local session history. */
  async rebind(input: { localSessionId: string; profile: HarnessProfile; title?: string; firstPromptPrefix?: string }): Promise<{ sessionId: string }> {
    const record = this.requireRecord(input.localSessionId)
    const openSession = this.harness.openSession
    if (openSession === undefined || this.harness.message === undefined) {
      throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no streaming harness session host')
    }
    const busy = record.lastEmittedRunning || record.draining || record.queue.length > 0 || record.turnOpen || record.activeHarnessTurn >= 0
    const restart = mirrorLaunchKey(record.profile) !== mirrorLaunchKey(input.profile)
    if (busy) {
      throw new AgentsError('harness-session-busy', 'wait for the current harness turn to finish or stop it before switching profiles')
    }
    if (!restart) {
      const patch: HarnessRuntimePatch = {
        ...(input.profile.model !== undefined && input.profile.model !== record.profile.model ? { model: input.profile.model } : {}),
        ...(input.profile.reasoningEffort !== undefined && input.profile.reasoningEffort !== record.profile.reasoningEffort ? { reasoningEffort: input.profile.reasoningEffort } : {}),
        ...(input.profile.sessionMode !== undefined && input.profile.sessionMode !== record.profile.sessionMode ? { sessionMode: input.profile.sessionMode } : {}),
      }
      const configuredModel = record.profile.model
      const configuredEffort = record.profile.reasoningEffort
      const configuredMode = record.profile.sessionMode
      if (Object.keys(patch).length > 0) await this.configure({ localSessionId: record.localId, ...patch })
      record.profile = {
        ...input.profile,
        ...(record.profile.model !== undefined ? { model: record.profile.model } : configuredModel === undefined ? {} : { model: configuredModel }),
        ...(record.profile.reasoningEffort !== undefined ? { reasoningEffort: record.profile.reasoningEffort } : configuredEffort === undefined ? {} : { reasoningEffort: configuredEffort }),
        ...(record.profile.sessionMode !== undefined ? { sessionMode: record.profile.sessionMode } : configuredMode === undefined ? {} : { sessionMode: configuredMode }),
      }
      const nextPrefix = input.firstPromptPrefix
      if ((record.firstPromptPrefix ?? '') !== (nextPrefix ?? '')) record.briefSent = false
      if (nextPrefix === undefined || nextPrefix === '') delete record.firstPromptPrefix
      else record.firstPromptPrefix = nextPrefix
      if (input.title !== undefined && input.title !== '') record.title = input.title
      this.persistRegistry()
      return { sessionId: record.localId }
    }

    const cwd = resolveHarnessCwd(input.profile.cwd, record.cwd)
    const handle = await openSession.call(this.harness, input.profile, { baseCwd: cwd })
    try {
      await this.harness.closeSession?.(record.harnessSessionId).catch(() => undefined)
      record.harnessSessionId = handle.id
      record.profile = input.profile
      record.cwd = cwd
      record.cursorSeq = 0
      record.activeHarnessTurn = -1
      record.briefSent = false
      record.queue.length = 0
      record.displayQueue.length = 0
      record.errorNotices.length = 0
      record.droppedRequestIds.clear()
      record.cancelRequested = false
      record.queuePaused = false
      record.reopenFailures = 0
      record.lastEmittedRunning = false
      if (input.firstPromptPrefix === undefined || input.firstPromptPrefix === '') delete record.firstPromptPrefix
      else record.firstPromptPrefix = input.firstPromptPrefix
      if (input.title !== undefined && input.title !== '') record.title = input.title
      const snap = this.snapshotOf(handle.id)
      if (snap !== undefined) record.lastView = snap.view
      this.persistRegistry()
      this.syncRecord(record)
    } catch (error) {
      try { await this.harness.closeSession?.(handle.id) } catch { /* best effort */ }
      throw error
    }
    return { sessionId: record.localId }
  }

  syncNow(): void {
    if (this.disposed) return
    for (const record of [...this.records.values()]) {
      if (record.closed) continue
      this.syncRecord(record)
    }
    for (const record of [...this.records.values()]) {
      if (record.closed || record.queue.length === 0 || record.queuePaused) continue
      void this.drainQueue(record, false).catch(() => undefined)
    }
  }

  async flush(localSessionId?: string): Promise<void> {
    if (this.disposed) return
    const targets = localSessionId === undefined
      ? [...this.records.values()]
      : [this.requireRecord(localSessionId)]
    for (const record of targets) {
      if (record.closed) continue
      this.syncRecord(record)
      await this.drainQueue(record, false)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeHarness?.()
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer)
    for (const record of this.records.values()) {
      record.closed = true
      this.stopRecordTimers(record)
      this.abandonLiveStream(record)
      try { record.detach() } catch { /* session already detached */ }
      try { void record.data.close().catch(() => undefined) } catch { /* data already closed */ }
    }
    this.records.clear()
  }

  private stopRecordTimers(record: MirrorRecord): void {
    if (record.timer !== undefined) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
  }

  private abandonLiveStream(record: MirrorRecord): void {
    try {
      if (record.liveStream !== undefined) {
        this.emitStreamFrame(record, { type: 'end', attemptId: record.liveStream.attemptId, revision: this.nextRevision(record), index: record.liveStream.chunkCount, outcome: { kind: 'abandoned' } })
        record.liveStream = undefined
      }
    } catch {
      record.liveStream = undefined
    }
  }

  private async teardownDeletedRecord(record: MirrorRecord): Promise<void> {
    this.stopRecordTimers(record)
    record.queue.length = 0
    record.displayQueue.length = 0
    record.errorNotices.length = 0
    this.abandonLiveStream(record)
    try { await this.harness.closeSession?.(record.harnessSessionId) } catch (error) { this.warnFn('dsh-agents native mirror deletion CLI close failed', error) }
    try { record.detach() } catch (error) { this.warnFn('dsh-agents native mirror deletion detach failed', error) }
    try { await record.data.close() } catch (error) { this.warnFn('dsh-agents native mirror deletion data close failed', error) }
  }

  private requireRecord(localSessionId: string): MirrorRecord {
    const record = this.records.get(localSessionId)
    if (record === undefined || record.closed) throw new AgentsError('harness-session-not-found', 'no native harness mirror session has the id "' + localSessionId + '"')
    return record
  }

  private sessionData(): NativeMirrorSessionDataService {
    const value = this.getService('sessionData')
    if (value === undefined) throw new AgentsError('harness-adapter-unavailable', 'this host serves no sessionData service for native harness sessions')
    return value as NativeMirrorSessionDataService
  }

  private sessionStore(): NativeMirrorSessionStore {
    const value = this.getService('sessions')
    if (value === undefined) throw new AgentsError('harness-adapter-unavailable', 'this host serves no sessions store for native harness sessions')
    return value as NativeMirrorSessionStore
  }

  private snapshotOf(harnessSessionId: string): HarnessSessionSnapshot | undefined {
    if (this.harness.sessionSnapshot !== undefined) return this.harness.sessionSnapshot(harnessSessionId)
    const view = this.harness.live?.({ id: harnessSessionId })[0]
    if (view === undefined) return undefined
    return { view, openSeqs: [], entryTurns: new Map(), turnCounter: view.activeTurn?.id ?? 0 }
  }

  private harnessSessionAlive(harnessSessionId: string): boolean {
    const snap = this.snapshotOf(harnessSessionId)
    if (snap === undefined) return false
    return snap.view.status !== 'closed' && snap.view.status !== 'failed'
  }

  private async ensureLiveSession(record: MirrorRecord): Promise<void> {
    const running = record.reopening
    if (running !== undefined) {
      await running
      return
    }
    const task: Promise<unknown> = this.ensureHarnessSession(record).finally(() => {
      if (record.reopening === task) record.reopening = undefined
    })
    record.reopening = task
    await task
  }

  private async ensureHarnessSession(record: MirrorRecord): Promise<HarnessLiveSessionView> {
    let snap = this.snapshotOf(record.harnessSessionId)
    if (snap !== undefined && snap.view.status !== 'closed' && snap.view.status !== 'failed' && (snap.view.canFollowUp || snap.view.activeTurn !== undefined || snap.view.status === 'waiting-permission')) {
      return snap.view
    }
    this.closeLocalTurn(record, { kind: 'interrupted' })
    const openSession = this.harness.openSession
    if (openSession === undefined) throw new AgentsError('harness-adapter-unavailable', 'this host cannot open harness sessions')
    const handle = await openSession.call(this.harness, record.profile, { baseCwd: record.cwd })
    if (record.closed || this.disposed) {
      await this.harness.closeSession?.(handle.id).catch(() => undefined)
      throw new AgentsError('harness-session-closed', 'the native mirror session is closed')
    }
    record.harnessSessionId = handle.id
    record.cursorSeq = 0
    record.activeHarnessTurn = -1
    record.briefSent = false
    record.displayQueue.length = 0
    record.cancelRequested = false
    this.persistRegistry()
    snap = this.snapshotOf(handle.id)
    if (snap !== undefined) {
      record.lastView = snap.view
      return snap.view
    }
    return this.harness.live?.({ id: handle.id })[0] as HarnessLiveSessionView
  }

  private async drainQueue(record: MirrorRecord, throwOnError: boolean): Promise<void> {
    if (record.draining || record.closed || this.disposed || record.queuePaused) return
    record.draining = true
    try {
      let reopenAttempts = 0
      while (record.queue.length > 0 && !record.closed && !this.disposed && !record.queuePaused) {
        let view: HarnessLiveSessionView
        try {
          view = await this.ensureHarnessSession(record)
          if (record.closed || this.disposed) break
          if (view.canFollowUp || view.activeTurn !== undefined || view.status === 'running') record.reopenFailures = 0
        } catch (error) {
          record.reopenFailures += 1
          if (throwOnError) throw error
          this.warnFn('dsh-agents native mirror harness session reopen failed', error)
          if (record.reopenFailures >= NATIVE_MIRROR_MAX_REOPEN_FAILURES) {
            record.queuePaused = true
            for (const pending of record.queue) {
              if (pending.requestId !== undefined) this.markDroppedRequest(record, pending.requestId)
            }
            this.pushErrorNotice(record, 'the harness session could not be reopened after ' + String(record.reopenFailures) + ' attempts; queued delivery is paused until you send a new prompt')
            break
          }
          continue
        }
        if (view.activeTurn !== undefined || view.status === 'running' || view.status === 'waiting-permission') break
        if (!view.canFollowUp) {
          if (reopenAttempts >= 2) {
            const failure = new AgentsError('harness-session-closed', 'the harness session did not become ready for a follow-up')
            if (throwOnError) throw failure
            this.warnFn(failure.message)
            return
          }
          reopenAttempts += 1
          continue
        }
        reopenAttempts = 0
        const item = record.queue[0]!
        const driverText = !record.briefSent && record.firstPromptPrefix !== undefined
          ? record.firstPromptPrefix + '\n\n' + item.text
          : item.text
        if (driverText.length > HARNESS_PROMPT_MAX_LENGTH) {
          record.queue.shift()
          const failure = new AgentsError('invalid-request', 'the composed harness prompt is ' + String(driverText.length) + ' characters and the cap is ' + String(HARNESS_PROMPT_MAX_LENGTH) + '; the oversized queued message was dropped')
          this.warnFn('dsh-agents native mirror oversized queued prompt dropped', failure)
          if (throwOnError) throw failure
          if (item.requestId !== undefined) this.markDroppedRequest(record, item.requestId)
          this.pushErrorNotice(record, failure.message)
          continue
        }
        record.queue.shift()
        const message = this.harness.message
        if (message === undefined) throw new AgentsError('harness-adapter-unavailable', 'this host serves no harness messaging')
        record.displayQueue.push({ text: item.text, ...(item.requestId === undefined ? {} : { requestId: item.requestId }) })
        try {
          message.call(this.harness, record.harnessSessionId, driverText)
        } catch (error) {
          record.displayQueue.pop()
          record.queue.unshift(item)
          if (isAgentsError(error) && (error.code === 'harness-session-busy' || error.code === 'harness-session-closed')) {
            if (error.code === 'harness-session-closed' && reopenAttempts < 2) {
              reopenAttempts += 1
              record.briefSent = false
              continue
            }
            break
          }
          throw error
        }
        record.briefSent = true
        this.syncRecord(record)
      }
    } catch (error) {
      this.warnFn('dsh-agents native mirror prompt delivery failed', error)
      throw error
    } finally {
      record.draining = false
    }
  }

  private onHarnessChange(sessionId: string): void {
    if (this.disposed) return
    for (const record of this.records.values()) {
      if (record.closed || record.harnessSessionId !== sessionId) continue
      this.scheduleSync(record)
    }
  }

  private scheduleSync(record: MirrorRecord): void {
    if (record.timer !== undefined || this.disposed) return
    record.timer = setTimeout(() => {
      record.timer = undefined
      if (record.closed || this.disposed) return
      this.syncRecord(record)
      if (record.queue.length > 0) void this.drainQueue(record, false).catch(() => undefined)
    }, this.debounceMs)
    record.timer.unref?.()
  }

  private nextRevision(record: MirrorRecord): number {
    record.streamRevision += 1
    return record.streamRevision
  }

  private emitStreamFrame(record: MirrorRecord, frame: Record<string, unknown>): void {
    try {
      this.emit('agent/assistant-stream', { agent: { session: record.session }, frame })
    } catch (error) {
      this.warnFn('dsh-agents native mirror stream emit failed', error)
    }
  }

  private emitStatus(record: MirrorRecord, running: boolean): void {
    if (record.lastEmittedRunning === running) return
    record.lastEmittedRunning = running
    try {
      this.emit('api-session/status', record.localId, running)
    } catch (error) {
      this.warnFn('dsh-agents native mirror status emit failed', error)
    }
  }

  private emitError(localSessionId: string, message: string): void {
    try {
      this.emit('api-session/error', localSessionId, message)
    } catch (error) {
      this.warnFn('dsh-agents native mirror error emit failed', error)
    }
  }

  private markDroppedRequest(record: MirrorRecord, requestId: string): void {
    record.droppedRequestIds.add(requestId)
    while (record.droppedRequestIds.size > 256) {
      const oldest = record.droppedRequestIds.values().next().value
      if (oldest === undefined) break
      record.droppedRequestIds.delete(oldest)
    }
  }

  private pushErrorNotice(record: MirrorRecord, message: string): void {
    const bounded = boundedErrorMessage(message)
    record.errorNotices.push(bounded)
    while (record.errorNotices.length > 8) record.errorNotices.shift()
    this.emitError(record.localId, bounded)
    this.flushErrorNotices(record)
  }

  /** Surface background delivery failures as native error turns that official chat renders. */
  private flushErrorNotices(record: MirrorRecord): void {
    while (!record.turnOpen && !record.closed && record.errorNotices.length > 0) {
      const message = record.errorNotices.shift()!
      record.mirrorTurn += 1
      record.session.append('turn/start', { turn: record.mirrorTurn })
      record.session.append('turn/end', { turn: record.mirrorTurn, reason: { kind: 'error', error: { message, code: 'UNKNOWN' } } })
    }
    void record.data.flush().catch(() => undefined)
  }

  private entryTurn(entry: HarnessTranscriptEntry, snap: HarnessSessionSnapshot): number {
    return snap.entryTurns.get(entry.seq) ?? Math.max(1, snap.turnCounter)
  }

  private isEntryReady(entry: HarnessTranscriptEntry, openSet: ReadonlySet<number>, activeTurnRunning: boolean): boolean {
    if (entry.kind === 'status' || entry.kind === 'user' || entry.kind === 'error') return true
    if (!activeTurnRunning) return true
    if (entry.kind === 'tool') return isTerminalTool(entry)
    return !openSet.has(entry.seq)
  }

  private turnEndReason(record: MirrorRecord, statusFailed = false): Record<string, unknown> {
    if (record.cancelRequested) return { kind: 'aborted', reason: { kind: 'user' } }
    if (record.turnError !== undefined || statusFailed) {
      return { kind: 'error', error: { message: boundedErrorMessage(record.turnError ?? record.lastView?.lastError), code: 'UNKNOWN' } }
    }
    return { kind: 'completed' }
  }

  private appendTurnEnd(record: MirrorRecord, reason: Record<string, unknown>): void {
    if (record.turnOpen) {
      record.session.append('turn/end', { turn: record.mirrorTurn, reason })
      record.turnOpen = false
      if (reason.kind === 'error' && isRecord(reason.error) && typeof reason.error.message === 'string') {
        this.emitError(record.localId, reason.error.message)
      }
    }
    record.turnError = undefined
    record.cancelRequested = false
  }

  private ensureTurn(record: MirrorRecord, harnessTurn: number): void {
    if (record.turnOpen && record.activeHarnessTurn === harnessTurn) return
    if (record.turnOpen) {
      this.endOpenStep(record)
      this.appendTurnEnd(record, this.turnEndReason(record))
    }
    record.mirrorTurn += 1
    record.activeHarnessTurn = harnessTurn
    record.mirrorStep = 0
    record.session.append('turn/start', { turn: record.mirrorTurn })
    record.turnOpen = true
  }

  private ensureStepOpen(record: MirrorRecord): void {
    if (record.stepOpen) return
    record.mirrorStep += 1
    record.session.append('step/start', { turn: record.mirrorTurn, step: record.mirrorStep })
    record.stepOpen = true
  }

  private endOpenStep(record: MirrorRecord): void {
    if (record.liveStream !== undefined) this.settleLiveStream(record, '')
    if (record.stepOpen) {
      record.session.append('step/end', { turn: record.mirrorTurn, step: record.mirrorStep })
      record.stepOpen = false
    }
  }

  private closeLocalTurn(record: MirrorRecord, reason: Record<string, unknown>): void {
    this.endOpenStep(record)
    this.appendTurnEnd(record, reason)
    record.activeHarnessTurn = -1
    record.cancelRequested = false
    this.emitStatus(record, false)
  }

  private buildStreamRecords(blocks: readonly TextContentBlock[], time: number): unknown[] {
    const records: unknown[] = []
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index]!
      records.push({
        type: 'chunk',
        time,
        chunk: block.type === 'reasoning'
          ? { type: 'reasoning-delta', index, text: block.text }
          : { type: 'text-delta', index, text: block.text },
      })
    }
    return records
  }

  private commitAssistantBlocks(record: MirrorRecord, blocks: readonly TextContentBlock[], time: number, live: LiveStreamAttempt | undefined): void {
    const filtered = blocks.filter(block => block.text !== '')
    const turn = live?.turn ?? record.mirrorTurn
    const step = live?.step ?? (record.stepOpen ? record.mirrorStep : record.mirrorStep + 1)
    if (!record.stepOpen && live === undefined) {
      record.mirrorStep = step
      record.session.append('step/start', { turn, step })
      record.stepOpen = true
    }
    if (filtered.length === 0) {
      if (live !== undefined) {
        this.emitStreamFrame(record, { type: 'end', attemptId: live.attemptId, revision: this.nextRevision(record), index: live.chunkCount, outcome: { kind: 'abandoned' } })
      }
      record.liveStream = undefined
      this.endOpenStep(record)
      return
    }
    const content: readonly TextContentBlock[] = filtered
    const appended = record.session.append('assistant/message', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: record.profile.adapter, model: record.profile.model ?? record.profile.id },
      },
      stream: this.buildStreamRecords(content, time),
    }, { surfaceOp: 'append' })
    const seq = appendedSeq(appended, record.session.seq - 1)
    if (live !== undefined) {
      this.emitStreamFrame(record, {
        type: 'end',
        attemptId: live.attemptId,
        revision: this.nextRevision(record),
        index: live.chunkCount,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq },
      })
    }
    record.liveStream = undefined
    record.session.append('step/end', { turn, step })
    record.stepOpen = false
  }

  private settleLiveStream(record: MirrorRecord, fullText: string): void {
    const live = record.liveStream
    if (live === undefined) return
    const text = fullText !== '' ? fullText : live.streamedText
    record.liveStream = undefined
    this.commitAssistantBlocks(
      record,
      [{ type: live.kind === 'thought' ? 'reasoning' : 'text', text }],
      this.now(),
      live,
    )
  }

  private streamOpenEntry(record: MirrorRecord, entry: HarnessTranscriptEntry): void {
    const kind = entry.kind === 'thought' ? 'thought' : 'assistant'
    let live = record.liveStream
    if (live === undefined || live.entrySeq !== entry.seq) {
      this.ensureStepOpen(record)
      const attemptId = randomUUID()
      live = {
        entrySeq: entry.seq,
        kind,
        attemptId,
        turn: record.mirrorTurn,
        step: record.mirrorStep,
        chunkCount: 0,
        streamedText: '',
      }
      record.liveStream = live
      this.emitStreamFrame(record, {
        type: 'start',
        attemptId,
        revision: this.nextRevision(record),
        turn: record.mirrorTurn,
        step: record.mirrorStep,
      })
    }
    if (entry.text.startsWith(live.streamedText)) {
      const suffix = entry.text.slice(live.streamedText.length)
      if (suffix !== '') {
        const time = this.now()
        this.emitStreamFrame(record, {
          type: 'chunk',
          attemptId: live.attemptId,
          revision: this.nextRevision(record),
          index: live.chunkCount,
          time,
          chunk: kind === 'thought'
            ? { type: 'reasoning-delta', index: 0, text: suffix }
            : { type: 'text-delta', index: 0, text: suffix },
        })
        live.chunkCount += 1
        live.streamedText = entry.text
      }
    }
  }

  private commitTools(record: MirrorRecord, tools: readonly HarnessTranscriptEntry[]): void {
    if (record.stepOpen) this.endOpenStep(record)
    record.mirrorStep += 1
    const turn = record.mirrorTurn
    const step = record.mirrorStep
    record.session.append('step/start', { turn, step })
    record.stepOpen = true
    const content: ToolContentBlock[] = tools.map(entry => ({
      type: 'tool-call',
      id: callIdOf(entry),
      name: toolNameOf(entry),
      arguments: toolArgumentsOf(entry),
    }))
    record.session.append('assistant/message', {
      turn,
      step,
      message: {
        id: randomUUID(),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: record.profile.adapter, model: record.profile.model ?? record.profile.id },
      },
      stream: [],
    }, { surfaceOp: 'append' })
    for (let index = 0; index < tools.length; index += 1) {
      const entry = tools[index]!
      const block = content[index]!
      record.session.append('tool/call', { turn, step, callId: block.id, name: block.name, arguments: block.arguments })
      record.session.append('tool/result', {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'tool',
          source: { kind: 'tool', callId: block.id },
          toolCallId: block.id,
          content: [{ type: 'text', text: toolResultTextOf(entry) }],
          isError: entry.tool?.status === 'failed',
        },
      }, { surfaceOp: 'append' })
    }
    record.session.append('step/end', { turn, step })
    record.stepOpen = false
  }

  private syncRecord(record: MirrorRecord): void {
    if (record.closed || this.disposed) return
    if (record.syncing) {
      record.dirty = true
      return
    }
    record.syncing = true
    try {
      do {
        record.dirty = false
        const snap = this.snapshotOf(record.harnessSessionId)
        if (snap !== undefined) {
          const view = snap.view
          record.lastView = view
          const openSet = new Set(snap.openSeqs)
          const activeTurnRunning = view.activeTurn !== undefined || view.status === 'running' || view.status === 'waiting-permission'
          const entries = [...view.transcript].filter(entry => entry.seq > record.cursorSeq).sort((a, b) => a.seq - b.seq)
          for (let index = 0; index < entries.length;) {
            const entry = entries[index]!
            if (entry.kind === 'status') {
              record.cursorSeq = entry.seq
              index += 1
              continue
            }
            if (!this.isEntryReady(entry, openSet, activeTurnRunning)) {
              if (entry.kind === 'thought' || entry.kind === 'assistant') {
                this.ensureTurn(record, this.entryTurn(entry, snap))
                this.streamOpenEntry(record, entry)
              }
              break
            }
            this.ensureTurn(record, this.entryTurn(entry, snap))
            if (entry.kind === 'user') {
              this.endOpenStep(record)
              this.ensureStepOpen(record)
              const display = record.displayQueue.shift()
              const source: Record<string, unknown> = { kind: 'user', ...(display?.requestId === undefined ? {} : { rpcId: display.requestId }) }
              record.session.append('user/message', {
                id: randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: display?.text ?? entry.text }],
                source,
              }, { surfaceOp: 'append' })
              record.cursorSeq = entry.seq
              index += 1
              continue
            }
            if (entry.kind === 'error') {
              // Harness error entries become turn/end error reason + api-session/error, never model assistant text.
              record.turnError = boundedErrorMessage(entry.text)
              record.cursorSeq = entry.seq
              index += 1
              continue
            }
            if (entry.kind === 'thought' || entry.kind === 'assistant') {
              const run: HarnessTranscriptEntry[] = [entry]
              index += 1
              while (index < entries.length) {
                const next = entries[index]!
                if ((next.kind !== 'thought' && next.kind !== 'assistant') || !this.isEntryReady(next, openSet, activeTurnRunning)) break
                run.push(next)
                index += 1
              }
              const blocks: TextContentBlock[] = run.map(item => ({ type: item.kind === 'thought' ? 'reasoning' : 'text', text: item.text }))
              const live = record.liveStream
              this.commitAssistantBlocks(record, blocks, entry.createdAt, live)
              record.cursorSeq = run[run.length - 1]!.seq
              continue
            }
            const tools: HarnessTranscriptEntry[] = []
            while (index < entries.length) {
              const next = entries[index]!
              if (next.kind !== 'tool' || !this.isEntryReady(next, openSet, activeTurnRunning)) break
              tools.push(next)
              index += 1
            }
            this.commitTools(record, tools)
            record.cursorSeq = tools[tools.length - 1]!.seq
          }
          const remaining = view.transcript.some(entry => entry.seq > record.cursorSeq)
          if (!activeTurnRunning && !remaining) {
            this.closeLocalTurn(record, this.turnEndReason(record, view.status === 'failed'))
            this.flushErrorNotices(record)
          } else {
            this.emitStatus(record, activeTurnRunning || record.queue.length > 0)
          }
        }
        void record.data.flush().catch(() => undefined)
        this.persistRegistry()
      } while (record.dirty)
    } catch (error) {
      // Sync also runs from bare timers; throwing out here would crash the host process.
      this.warnFn('dsh-agents native mirror sync failed', error)
    } finally {
      record.syncing = false
    }
  }

  private readRegistry(): PersistedMirror[] {
    try {
      const parsed = JSON.parse(readFileSync(this.registryPath, 'utf8')) as unknown
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.mirrors)) return []
      return parsed.mirrors.filter((item): item is PersistedMirror => isRecord(item) && typeof item.localId === 'string' && isRecord(item.profile))
    } catch {
      return []
    }
  }

  private persistRegistry(): void {
    if (this.registryPath === NATIVE_MIRROR_REGISTRY_FILE) return
    const mirrors: PersistedMirror[] = [...this.records.values()].map(record => ({
      localId: record.localId,
      profile: record.profile,
      title: record.title,
      cwd: record.cwd,
      harnessSessionId: record.harnessSessionId,
      ...(record.firstPromptPrefix === undefined ? {} : { firstPromptPrefix: record.firstPromptPrefix }),
      briefSent: record.briefSent,
      cursorSeq: record.cursorSeq,
      activeHarnessTurn: record.activeHarnessTurn,
      mirrorTurn: record.mirrorTurn,
      mirrorStep: record.mirrorStep,
      turnOpen: record.turnOpen,
      stepOpen: record.stepOpen,
    }))
    try {
      atomicWriteJson(this.registryPath, { version: 1, mirrors } satisfies RegistryFile)
    } catch (error) {
      this.warnFn('dsh-agents native mirror registry write failed', error)
    }
  }
}

/** Subscribe to permanent session deletion signals; ordinary cold release (api-session/added) keeps the mirror. */
export function bindNativeMirrorDeletionEvents(
  ctx: Context,
  mirror: NativeAgentMirror,
  onError?: (error: unknown) => void,
): () => void {
  const handleError = (error: unknown): void => { onError?.(error) }
  const offWorkspaceDeleted = ctx.on('workspace/session-deleted', ({ sessionIds }) => {
    return mirror.removeDeletedSessions(sessionIds).catch(handleError)
  })
  const offApiSessionRemoved = ctx.on('api-session/removed', (sessionId) => {
    return mirror.removeDeletedSessions([sessionId]).catch(handleError)
  })
  return () => {
    offWorkspaceDeleted()
    offApiSessionRemoved()
  }
}

/** Fields that require a new CLI process when changed on a live mirror. */
export function mirrorLaunchKey(profile: HarnessProfile): string {
  return JSON.stringify([
    profile.id, profile.adapter, profile.command ?? '', profile.args ?? [], profile.env ?? {},
    profile.cwd ?? '', profile.transport, profile.sshHost ?? '', profile.cliProfile ?? '',
    profile.settingsPath ?? '', profile.settings ?? null, profile.appDataDir ?? '', profile.agent ?? '',
    profile.authMethod ?? '', profile.permissions ?? 'auto',
  ])
}
