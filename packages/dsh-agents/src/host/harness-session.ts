import { randomUUID } from 'node:crypto'
import { AgentsError, isAgentsError } from '../core/errors.ts'
import type {
  HarnessEntryKind,
  HarnessLiveQuery,
  HarnessLiveSessionView,
  HarnessPermissionMode,
  HarnessPermissionView,
  HarnessProfile,
  HarnessRuntimePatch,
  HarnessProtocolKind,
  HarnessSessionStatus,
  HarnessToolView,
  HarnessTranscriptEntry,
} from '../protocol.ts'
import type { HarnessAdapter } from './harness-adapter.ts'
import {
  pickAutoPermissionOption,
  isPermissionChoice,
  type HarnessDriver,
  type HarnessDriverContext,
  type HarnessDriverEvents,
  type HarnessRuntimeSnapshot,
  type HarnessStdio,
  type HarnessStdioExit,
  type HarnessTurnOutcome,
} from './harness-driver.ts'
import type { HarnessSessionTransport, HarnessSessionTransportOpen } from './harness-session-transport.ts'

export const HARNESS_SESSION_IDLE_TTL_MS = 30 * 60_000
export const HARNESS_SESSION_CLOSED_TTL_MS = 10 * 60_000
export const HARNESS_SESSION_MAX = 16
export const HARNESS_TRANSCRIPT_MAX_ENTRIES = 300
export const HARNESS_ENTRY_MAX_CHARS = 32_000
export const HARNESS_CANCEL_GRACE_MS = 5_000
const LIVE_JSON_CACHE_MAX_QUERIES = 16
const LIVE_JSON_CACHE_MAX_CHARS = 32 * 1024 * 1024

export interface HarnessSessionManagerOptions {
  transport: HarnessSessionTransport
  driverFactory: (ctx: HarnessDriverContext) => HarnessDriver
  now?: () => number
  idleTtlMs?: number
  closedTtlMs?: number
  maxSessions?: number
  cancelGraceMs?: number
  warn?: (message: string, error?: unknown) => void
}

export interface StartHarnessSessionOptions {
  baseCwd?: string
  parentSessionId?: string
  callId?: string
  runId?: string
  activationName?: string
}

export interface HarnessSessionHandle {
  readonly id: string
}

export interface HarnessSessionSnapshot {
  readonly view: HarnessLiveSessionView
  readonly openSeqs: readonly number[]
  readonly entryTurns: ReadonlyMap<number, number>
  readonly turnCounter: number
}

export interface HarnessSessionTurnOptions {
  signal?: AbortSignal
}

interface InternalSession {
  id: string
  profile: HarnessProfile
  model?: string
  reasoningEffort?: string
  sessionMode?: string
  configQueue?: Promise<unknown>
  configuring?: number
  adapter: string
  protocol?: HarnessProtocolKind
  cwd: string
  stdio: HarnessStdio
  driver: HarnessDriver
  status: HarnessSessionStatus
  permissions: HarnessPermissionMode
  createdAt: number
  updatedAt: number
  parentSessionId?: string
  callId?: string
  runId?: string
  activationName?: string
  nativeSessionId?: string
  transcript: HarnessTranscriptEntry[]
  entryTurns: Map<number, number>
  nextSeq: number
  turnCounter: number
  activeTurn?: { id: number; startedAt: number; settleForced?: (outcome: HarnessTurnOutcome) => void; abort?: () => void }
  openAssistantId?: number
  openThoughtId?: number
  pendingPermissions: Map<string, HarnessPermissionView>
  lastError?: string
  exited: boolean
  exitInfo?: HarnessStdioExit
  closing: boolean
  idleTimer?: NodeJS.Timeout
  closedTimer?: NodeJS.Timeout
  viewVersion: number
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function exitDetail(info: HarnessStdioExit): string {
  if (info.error !== undefined) return info.error
  if (info.signal !== undefined && info.signal !== null) return 'signal ' + info.signal
  return 'exit code ' + String(info.code)
}

function clip(text: string): string {
  return text.length <= HARNESS_ENTRY_MAX_CHARS ? text : text.slice(0, HARNESS_ENTRY_MAX_CHARS) + '…'
}

/** Owns every live CLI harness session: protocol lifecycle, transcript, permissions and retention. */
export class HarnessSessionManager {
  private readonly transport: HarnessSessionTransport
  private readonly driverFactory: (ctx: HarnessDriverContext) => HarnessDriver
  private readonly now: () => number
  private readonly idleTtlMs: number
  private readonly closedTtlMs: number
  private readonly maxSessions: number
  private readonly cancelGraceMs: number
  private readonly warn: (message: string, error?: unknown) => void
  private readonly sessions = new Map<string, InternalSession>()
  private readonly changeListeners = new Set<(sessionId: string) => void>()
  private starting = 0
  private disposed = false
  private readonly liveJsonCache = new Map<string, { signature: string; json: string; chars: number }>()
  private liveJsonCacheChars = 0

  constructor(options: HarnessSessionManagerOptions) {
    this.transport = options.transport
    this.driverFactory = options.driverFactory
    this.now = options.now ?? (() => Date.now())
    this.idleTtlMs = options.idleTtlMs ?? HARNESS_SESSION_IDLE_TTL_MS
    this.closedTtlMs = options.closedTtlMs ?? HARNESS_SESSION_CLOSED_TTL_MS
    this.maxSessions = options.maxSessions ?? HARNESS_SESSION_MAX
    this.cancelGraceMs = options.cancelGraceMs ?? HARNESS_CANCEL_GRACE_MS
    this.warn = options.warn ?? (() => undefined)
  }

  async start(profile: HarnessProfile, adapter: HarnessAdapter, options: StartHarnessSessionOptions = {}): Promise<HarnessSessionHandle> {
    if (this.disposed) throw new AgentsError('harness-start-failed', 'the harness host is shutting down')
    if (!profile.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + profile.name + '" is disabled')
    const protocol = adapter.protocol
    if (protocol === undefined) throw new AgentsError('harness-adapter-unavailable', 'the adapter "' + adapter.id + '" declares no persistent streaming protocol')
    this.reserveSlot()
    let reserved = true
    const release = (): void => {
      if (!reserved) return
      reserved = false
      this.starting -= 1
    }
    try {
      return await this.startReserved(profile, adapter, protocol, options, release)
    } finally {
      release()
    }
  }

  private async startReserved(
    profile: HarnessProfile,
    adapter: HarnessAdapter,
    protocol: NonNullable<HarnessAdapter['protocol']>,
    options: StartHarnessSessionOptions,
    release: () => void,
  ): Promise<HarnessSessionHandle> {
    let opened: HarnessSessionTransportOpen
    try {
      opened = await this.transport.open(profile, adapter, { baseCwd: options.baseCwd ?? process.cwd() })
    } catch (error) {
      if (isAgentsError(error)) throw error
      throw new AgentsError('harness-start-failed', 'the harness session could not start: ' + describe(error))
    }
    const id = randomUUID()
    const now = this.now()
    const permissions = profile.permissions ?? 'auto'
    const session: InternalSession = {
      id,
      profile,
      ...(profile.model === undefined ? {} : { model: profile.model }),
      ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: profile.reasoningEffort }),
      ...(profile.sessionMode === undefined ? {} : { sessionMode: profile.sessionMode }),
      adapter: adapter.id,
      ...(protocol.kind === undefined ? {} : { protocol: protocol.kind }),
      cwd: opened.cwd,
      stdio: opened.stdio,
      driver: undefined as unknown as HarnessDriver,
      status: 'starting',
      permissions,
      createdAt: now,
      updatedAt: now,
      ...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
      ...(options.callId === undefined ? {} : { callId: options.callId }),
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(options.activationName === undefined ? {} : { activationName: options.activationName }),
      transcript: [],
      entryTurns: new Map(),
      nextSeq: 1,
      turnCounter: 0,
      pendingPermissions: new Map(),
      viewVersion: 0,
      exited: false,
      closing: false,
    }
    opened.stdio.onExit((info) => { this.onStdioExit(session, info) })
    const events: HarnessDriverEvents = {
      onSessionId: (nativeId) => { session.nativeSessionId = nativeId; this.touched(session) },
      onDelta: (kind, text) => { this.appendDelta(session, kind, text) },
      onAssistantMessage: (text) => { this.appendMessage(session, 'assistant', text) },
      onThoughtMessage: (text) => { this.appendMessage(session, 'thought', text) },
      onToolUpdate: (tool) => { this.upsertTool(session, tool) },
      onStatus: (text) => { this.pushEntry(session, 'status', text) },
      onPermission: (request) => { this.onPermission(session, request) },
      onPermissionCancelled: (requestId) => { this.cancelPermission(session, requestId) },
    }
    let driver: HarnessDriver
    try {
      driver = this.driverFactory({ profile, adapter, cwd: opened.cwd, stdio: opened.stdio, events, permissions, now: this.now })
    } catch (error) {
      await opened.stdio.close().catch(() => undefined)
      throw new AgentsError('harness-start-failed', 'the harness driver could not be created: ' + describe(error))
    }
    session.driver = driver
    this.sessions.set(id, session)
    release()
    try {
      await driver.start()
    } catch (error) {
      const message = 'the harness session could not start: ' + describe(error)
      await this.failSession(session, message)
      if (isAgentsError(error)) throw error
      throw new AgentsError('harness-start-failed', message)
    }
    if (session.closing) {
      throw new AgentsError('harness-session-closed', 'the harness session closed while it was starting')
    }
    if (session.exited) {
      const message = session.lastError ?? 'the harness process exited during startup'
      await this.failSession(session, message)
      throw new AgentsError('harness-start-failed', message)
    }
    if (driver.sessionId !== undefined && session.nativeSessionId === undefined) session.nativeSessionId = driver.sessionId
    const startedRuntime = driver.runtimeState?.()
    if (startedRuntime?.model !== undefined) session.model = startedRuntime.model
    if (startedRuntime?.reasoningEffort !== undefined) session.reasoningEffort = startedRuntime.reasoningEffort
    if (startedRuntime?.sessionMode !== undefined) session.sessionMode = startedRuntime.sessionMode
    if (session.status === 'starting') session.status = 'idle'
    this.touched(session)
    this.armIdle(session)
    return { id }
  }

  async turn(id: string, text: string, options: HarnessSessionTurnOptions = {}): Promise<HarnessTurnOutcome> {
    const session = this.require(id)
    this.requireOpen(session)
    if ((session.configuring ?? 0) > 0) {
      throw new AgentsError('harness-session-busy', 'cannot start a harness turn while a model or reasoning effort change is being applied')
    }
    if (session.activeTurn !== undefined || session.status === 'waiting-permission') {
      throw new AgentsError('harness-session-busy', 'the harness session "' + id + '" already has a running turn')
    }
    if (session.status !== 'idle') throw new AgentsError('harness-session-busy', 'the harness session "' + id + '" is not ready for another turn')
    this.clearIdle(session)
    this.closeOpen(session)
    session.pendingPermissions.clear()
    session.lastError = undefined
    session.status = 'running'
    const turnId = ++session.turnCounter
    let forcedResolve: ((outcome: HarnessTurnOutcome) => void) | undefined
    const forcedPromise = new Promise<HarnessTurnOutcome>((resolve) => { forcedResolve = resolve })
    let forced = false
    const turnState: NonNullable<InternalSession['activeTurn']> = { id: turnId, startedAt: this.now(), ...(forcedResolve === undefined ? {} : { settleForced: forcedResolve }) }
    session.activeTurn = turnState
    this.pushEntry(session, 'user', text)
    this.touched(session)
    const controller = new AbortController()
    turnState.abort = () => { controller.abort() }
    let timedOut = false
    let timeoutTimer: NodeJS.Timeout | undefined
    let graceTimer: NodeJS.Timeout | undefined
    const armGrace = (): void => {
      if (graceTimer !== undefined) return
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        if (session.activeTurn?.id !== turnId) return
        forced = true
        turnState.settleForced?.({ ok: false, text: '', aborted: true, error: 'the CLI did not stop in time; the session was closed' })
      }, this.cancelGraceMs)
      graceTimer.unref?.()
    }
    const onAbort = (): void => { controller.abort() }
    controller.signal.addEventListener('abort', armGrace, { once: true })
    if (options.signal !== undefined) {
      if (options.signal.aborted) controller.abort()
      else options.signal.addEventListener('abort', onAbort, { once: true })
    }
    if (session.profile.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, session.profile.timeoutMs)
      timeoutTimer.unref?.()
    }
    let outcome: HarnessTurnOutcome
    let thrown: unknown
    let failed = false
    try {
      outcome = await Promise.race([session.driver.prompt(text, controller.signal), forcedPromise])
    } catch (error) {
      thrown = error
      failed = true
      outcome = { ok: false, text: '', error: describe(error) }
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    if (timedOut) {
      outcome = { ok: false, text: outcome.text, error: 'the harness run timed out after ' + String(session.profile.timeoutMs) + ' ms' + (forced ? ' and the CLI did not stop' : '') }
    }
    if (forced) failed = true
    this.closeOpen(session)
    if (session.activeTurn?.id === turnId) session.activeTurn = undefined
    session.pendingPermissions.clear()
    if (session.closing || (session.status as string) === 'closed') {
      this.touched(session)
      return outcome
    }
    if (failed || session.exited) {
      const message = outcome.error ?? (session.exitInfo === undefined ? 'the harness session failed' : 'the harness process exited (' + exitDetail(session.exitInfo) + ')')
      if (!outcome.ok && message !== '') this.pushEntry(session, 'error', message)
      await this.failSession(session, message, thrown)
      return outcome
    }
    session.status = 'idle'
    if (!outcome.ok) {
      if (outcome.aborted) this.pushEntry(session, 'status', 'the turn was cancelled')
      else this.pushEntry(session, 'error', outcome.error ?? 'the harness turn failed')
    }
    this.touched(session)
    this.armIdle(session)
    return outcome
  }

  /** Starts a follow-up turn without waiting for it, returning the running snapshot immediately. */
  send(id: string, text: string, options: HarnessSessionTurnOptions = {}): HarnessLiveSessionView {
    const session = this.require(id)
    this.requireOpen(session)
    if ((session.configuring ?? 0) > 0 || session.activeTurn !== undefined || session.status === 'waiting-permission' || session.status !== 'idle') {
      throw new AgentsError('harness-session-busy', (session.configuring ?? 0) > 0 ? 'cannot send a harness message while a model or reasoning effort change is being applied' : 'the harness session "' + id + '" already has a running turn')
    }
    void this.turn(id, text, options).catch((error: unknown) => { this.warn('a harness follow-up turn failed', error) })
    return this.view(session)
  }

  async cancel(id: string): Promise<HarnessLiveSessionView> {
    const session = this.require(id)
    this.requireOpen(session)
    if (session.activeTurn !== undefined) {
      session.pendingPermissions.clear()
      if (session.status === 'waiting-permission') session.status = 'running'
      session.activeTurn.abort?.()
      try { await session.driver.cancel() } catch (error) { this.warn('a harness turn cancel failed', error) }
    }
    this.touched(session)
    return this.view(session)
  }

  async respondPermission(id: string, requestId: string, optionId: string): Promise<HarnessLiveSessionView> {
    const session = this.require(id)
    this.requireOpen(session)
    const pending = session.pendingPermissions.get(requestId)
    if (pending === undefined) {
      throw new AgentsError('harness-permission-unknown', 'the harness session "' + id + '" has no pending permission request "' + requestId + '"')
    }
    if (!pending.options.some(option => option.optionId === optionId)) {
      throw new AgentsError('harness-permission-unknown', 'the permission option "' + optionId + '" was not offered for request "' + requestId + '"')
    }
    session.pendingPermissions.delete(requestId)
    if (session.pendingPermissions.size === 0) {
      if (session.activeTurn !== undefined) {
        session.status = 'running'
        this.clearIdle(session)
      }
    } else if (session.status === 'waiting-permission') {
      this.armIdle(session)
    }
    session.driver.respondPermission(requestId, { optionId })
    this.touched(session)
    return this.view(session)
  }

  async close(id: string): Promise<void> {
    const session = this.require(id)
    await this.shutdown(session, 'closed')
  }

  tagActivation(query: { id?: string; callId?: string; parentSessionId?: string }, activationName: string): void {
    for (const session of this.sessions.values()) {
      const matchesId = query.id !== undefined && session.id === query.id
      const matchesCall = query.callId !== undefined && session.callId !== undefined && session.callId === query.callId
        && (query.parentSessionId === undefined || session.parentSessionId === query.parentSessionId)
      if (!matchesId && !matchesCall) continue
      session.activationName = activationName
      this.touched(session)
    }
  }

  live(query: HarnessLiveQuery = {}): HarnessLiveSessionView[] {
    return this.matchingSessions(query).map(session => this.view(session)).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  liveJson(query: HarnessLiveQuery = {}): string {
    const sessions = this.matchingSessions(query)
    const signature = sessions.map(session => session.id + ':' + String(session.viewVersion)).join('|')
    const key = JSON.stringify([query.id ?? null, query.callId ?? null, query.parentSessionId ?? null, query.runId ?? null, query.profileId ?? null])
    const cached = this.liveJsonCache.get(key)
    if (cached?.signature === signature) return cached.json
    const json = JSON.stringify({ sessions: sessions.map(session => this.view(session)).sort((a, b) => b.updatedAt - a.updatedAt) })
    this.cacheLiveJson(key, signature, json)
    return json
  }

  private matchingSessions(query: HarnessLiveQuery): InternalSession[] {
    const sessions: InternalSession[] = []
    for (const session of this.sessions.values()) {
      if (query.id !== undefined && session.id !== query.id) continue
      if (query.callId !== undefined && session.callId !== query.callId) continue
      if (query.parentSessionId !== undefined && session.parentSessionId !== query.parentSessionId) continue
      if (query.runId !== undefined && session.runId !== query.runId) continue
      if (query.profileId !== undefined && session.profile.id !== query.profileId) continue
      sessions.push(session)
    }
    return sessions
  }

  private cacheLiveJson(key: string, signature: string, json: string): void {
    const previous = this.liveJsonCache.get(key)
    if (previous !== undefined) {
      this.liveJsonCache.delete(key)
      this.liveJsonCacheChars -= previous.chars
    }
    if (json.length > LIVE_JSON_CACHE_MAX_CHARS) return
    this.liveJsonCache.set(key, { signature, json, chars: json.length })
    this.liveJsonCacheChars += json.length
    while (this.liveJsonCache.size > LIVE_JSON_CACHE_MAX_QUERIES || this.liveJsonCacheChars > LIVE_JSON_CACHE_MAX_CHARS) {
      const oldestKey = this.liveJsonCache.keys().next().value as string | undefined
      if (oldestKey === undefined) break
      const oldest = this.liveJsonCache.get(oldestKey)!
      this.liveJsonCache.delete(oldestKey)
      this.liveJsonCacheChars -= oldest.chars
    }
  }

  get(id: string): HarnessLiveSessionView | undefined {
    const session = this.sessions.get(id)
    return session === undefined ? undefined : this.view(session)
  }

  sessionSnapshot(id: string): HarnessSessionSnapshot | undefined {
    const session = this.sessions.get(id)
    if (session === undefined) return undefined
    const openSeqs: number[] = []
    if (session.openThoughtId !== undefined) openSeqs.push(session.openThoughtId)
    if (session.openAssistantId !== undefined && session.openAssistantId !== session.openThoughtId) openSeqs.push(session.openAssistantId)
    openSeqs.sort((left, right) => left - right)
    return { view: this.view(session), openSeqs, entryTurns: session.entryTurns, turnCounter: session.turnCounter }
  }

  onSessionChange(listener: (sessionId: string) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  private emitChange(sessionId: string): void {
    for (const listener of [...this.changeListeners]) {
      try { listener(sessionId) } catch (error) { this.warn('a harness session change listener failed', error) }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const session of this.sessions.values()) {
      this.clearTimers(session)
      session.closing = true
      if (session.status !== 'failed') session.status = 'closed'
      session.activeTurn?.settleForced?.({ ok: false, text: '', aborted: true, error: 'the harness host is shutting down' })
      session.activeTurn = undefined
      session.pendingPermissions.clear()
      try { void session.driver.close().catch(() => undefined) } catch { /* ignore */ }
      try { void session.stdio.close().catch(() => undefined) } catch { /* ignore */ }
    }
    this.sessions.clear()
    this.changeListeners.clear()
    this.liveJsonCache.clear()
    this.liveJsonCacheChars = 0
  }

  private require(id: string): InternalSession {
    const session = this.sessions.get(id)
    if (session === undefined) throw new AgentsError('harness-session-not-found', 'no live harness session has the id "' + id + '"')
    return session
  }

  private requireOpen(session: InternalSession): void {
    if (session.closing || session.exited || session.status === 'closed' || session.status === 'failed') {
      throw new AgentsError('harness-session-closed', 'the harness session "' + session.id + '" is closed')
    }
  }

  /** Admits one starting session synchronously so concurrent starts cannot exceed the live cap. */
  private reserveSlot(): void {
    if (this.sessions.size > this.maxSessions * 3) {
      const stale = [...this.sessions.values()]
        .filter(session => session.status === 'closed' || session.status === 'failed')
        .sort((a, b) => a.updatedAt - b.updatedAt)
      for (const session of stale.slice(0, this.sessions.size - this.maxSessions * 3)) {
        this.clearTimers(session)
        this.sessions.delete(session.id)
        this.emitChange(session.id)
      }
    }
    const live = [...this.sessions.values()].filter(session => session.status !== 'closed' && session.status !== 'failed' && !session.closing)
    if (live.length + this.starting >= this.maxSessions) {
      const idle = live.filter(session => session.status === 'idle' && session.activeTurn === undefined)
        .sort((a, b) => a.updatedAt - b.updatedAt)[0]
      if (idle === undefined) {
        throw new AgentsError('harness-session-limit', 'the harness host already runs ' + String(live.length) + ' live sessions and none is idle')
      }
      this.sessions.delete(idle.id)
      void this.shutdown(idle, 'closed').catch((error: unknown) => { this.warn('a harness idle session eviction failed', error) })
      this.emitChange(idle.id)
    }
    this.starting += 1
  }

  private onStdioExit(session: InternalSession, info: HarnessStdioExit): void {
    if (session.exited) return
    session.exited = true
    session.exitInfo = info
    this.touched(session)
    void session.stdio.close().catch(() => undefined)
    if (session.closing) return
    if (session.activeTurn === undefined) {
      if (session.status === 'closed' || session.status === 'failed') return
      const message = 'the harness process exited unexpectedly (' + exitDetail(info) + ')'
      session.status = 'failed'
      session.lastError = message
      session.pendingPermissions.clear()
      this.pushEntry(session, 'error', message)
      this.armClosed(session)
    }
  }

  private async failSession(session: InternalSession, message: string, cause?: unknown): Promise<void> {
    if (session.closing && session.status === 'failed') return
    session.closing = true
    session.status = 'failed'
    session.lastError = message
    session.pendingPermissions.clear()
    session.activeTurn?.settleForced?.({ ok: false, text: '', aborted: true, error: message })
    session.activeTurn = undefined
    this.clearIdle(session)
    this.closeOpen(session)
    try { await session.driver.close() } catch (error) { this.warn('a harness driver close failed after a failure', error) }
    try { await session.stdio.close() } catch (error) { this.warn('a harness stdio close failed after a failure', error) }
    this.armClosed(session)
    this.touched(session)
    if (cause !== undefined) this.warn('a harness session failed', cause)
  }

  private async shutdown(session: InternalSession, status: 'closed' | 'failed'): Promise<void> {
    if (session.closing) return
    session.closing = true
    if (session.status !== 'failed') session.status = status
    session.pendingPermissions.clear()
    session.activeTurn?.settleForced?.({ ok: false, text: '', aborted: true, error: 'the harness session was closed' })
    session.activeTurn = undefined
    this.clearIdle(session)
    this.closeOpen(session)
    try { await session.driver.close() } catch (error) { this.warn('a harness driver close failed', error) }
    try { await session.stdio.close() } catch (error) { this.warn('a harness stdio close failed', error) }
    this.armClosed(session)
    this.touched(session)
  }

  private armIdle(session: InternalSession): void {
    this.clearIdle(session)
    if (this.idleTtlMs <= 0 || this.disposed) return
    session.idleTimer = setTimeout(() => {
      if (session.activeTurn !== undefined) return
      if (session.status !== 'idle' && session.status !== 'waiting-permission') return
      void this.shutdown(session, 'closed')
    }, this.idleTtlMs)
    session.idleTimer.unref?.()
  }

  private clearIdle(session: InternalSession): void {
    if (session.idleTimer !== undefined) { clearTimeout(session.idleTimer); session.idleTimer = undefined }
  }

  private armClosed(session: InternalSession): void {
    this.clearTimers(session)
    if (this.closedTtlMs <= 0 || this.disposed) return
    session.closedTimer = setTimeout(() => {
      this.sessions.delete(session.id)
      void session.stdio.close().catch(() => undefined)
      this.emitChange(session.id)
    }, this.closedTtlMs)
    session.closedTimer.unref?.()
  }

  private clearTimers(session: InternalSession): void {
    this.clearIdle(session)
    if (session.closedTimer !== undefined) { clearTimeout(session.closedTimer); session.closedTimer = undefined }
  }

  configure(id: string, patch: HarnessRuntimePatch): Promise<HarnessLiveSessionView> {
    const session = this.require(id)
    this.requireOpen(session)
    session.configuring = (session.configuring ?? 0) + 1
    const run = (session.configQueue ?? Promise.resolve()).then(async () => {
      if (session.status !== 'idle' || session.activeTurn !== undefined) {
        throw new AgentsError('harness-session-busy', 'cannot change harness model or reasoning effort while a turn is running')
      }
      if (session.driver.configure === undefined) {
        throw new AgentsError('invalid-request', 'this harness session protocol does not support live model or reasoning effort switching')
      }
      this.clearIdle(session)
      try {
        const snapshot = await session.driver.configure(patch)
        if (snapshot.model !== undefined) session.model = snapshot.model
        if (snapshot.reasoningEffort !== undefined) session.reasoningEffort = snapshot.reasoningEffort
        if (snapshot.sessionMode !== undefined) session.sessionMode = snapshot.sessionMode
        session.lastError = undefined
      } catch (error) {
        if (isAgentsError(error)) throw error
        throw new AgentsError('invalid-request', describe(error))
      } finally {
        if (session.status === 'idle') this.armIdle(session)
        this.touched(session)
      }
      return this.view(session, true)
    })
    session.configQueue = run.then(() => undefined, () => undefined)
    return run.finally(() => { session.configuring = Math.max(0, (session.configuring ?? 1) - 1) })
  }

  runtimeSnapshot(id: string): HarnessRuntimeSnapshot | undefined {
    const session = this.sessions.get(id)
    if (session === undefined) return undefined
    const runtime = session.driver.runtimeState?.()
    const model = runtime?.model ?? session.model
    const reasoningEffort = runtime?.reasoningEffort ?? session.reasoningEffort
    const sessionMode = runtime?.sessionMode ?? session.sessionMode
    return {
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(sessionMode === undefined ? {} : { sessionMode }),
      options: runtime?.options ?? { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] },
    }
  }

  async refreshRuntimeOptions(id: string): Promise<HarnessRuntimeSnapshot | undefined> {
    const session = this.sessions.get(id)
    if (session === undefined) return undefined
    if (session.driver.loadOptions !== undefined) {
      const snapshot = await session.driver.loadOptions()
      if (snapshot.model !== undefined) session.model = snapshot.model
      if (snapshot.reasoningEffort !== undefined) session.reasoningEffort = snapshot.reasoningEffort
      this.touched(session)
    }
    return this.runtimeSnapshot(id)
  }

  private touched(session: InternalSession): void {
    session.updatedAt = this.now()
    session.viewVersion += 1
    this.emitChange(session.id)
  }

  private closeOpen(session: InternalSession): void {
    session.openAssistantId = undefined
    session.openThoughtId = undefined
  }

  private pushEntry(session: InternalSession, kind: HarnessEntryKind, text: string, tool?: HarnessToolView): HarnessTranscriptEntry {
    const entry: HarnessTranscriptEntry = {
      seq: session.nextSeq++,
      kind,
      text: clip(text),
      ...(tool === undefined ? {} : { tool: { ...tool } }),
      createdAt: this.now(),
    }
    session.transcript.push(entry)
    session.entryTurns.set(entry.seq, session.turnCounter)
    while (session.transcript.length > HARNESS_TRANSCRIPT_MAX_ENTRIES) {
      const removed = session.transcript.shift()
      if (removed !== undefined) session.entryTurns.delete(removed.seq)
    }
    this.touched(session)
    return entry
  }

  private appendDelta(session: InternalSession, kind: 'assistant' | 'thought', text: string): void {
    if (text === '' || session.closing) return
    const openKey = kind === 'assistant' ? 'openAssistantId' : 'openThoughtId'
    const openId = session[openKey]
    const entry = openId === undefined ? undefined : session.transcript.find(candidate => candidate.seq === openId && candidate.kind === kind)
    if (entry !== undefined && entry.text.length + text.length <= HARNESS_ENTRY_MAX_CHARS) {
      entry.text += text
      this.touched(session)
      return
    }
    if (entry !== undefined) {
      session[openKey] = undefined
      if (text === '' && entry.text.length >= HARNESS_ENTRY_MAX_CHARS) return
    }
    const created = this.pushEntry(session, kind, text)
    session[openKey] = created.seq
  }

  private appendMessage(session: InternalSession, kind: 'assistant' | 'thought', text: string): void {
    if (text === '' || session.closing) return
    const openKey = kind === 'assistant' ? 'openAssistantId' : 'openThoughtId'
    const openId = session[openKey]
    const entry = openId === undefined ? undefined : session.transcript.find(candidate => candidate.seq === openId && candidate.kind === kind)
    if (entry !== undefined) {
      entry.text = clip(text)
      session[openKey] = undefined
      this.touched(session)
      return
    }
    session.openAssistantId = undefined
    session.openThoughtId = undefined
    this.pushEntry(session, kind, text)
  }

  private upsertTool(session: InternalSession, tool: HarnessToolView): void {
    if (session.closing) return
    session.openAssistantId = undefined
    session.openThoughtId = undefined
    const existing = [...session.transcript].reverse().find(entry => entry.kind === 'tool' && entry.tool?.id === tool.id)
    if (existing !== undefined) {
      existing.tool = { ...tool }
      existing.text = clip(tool.title)
      this.touched(session)
      return
    }
    this.pushEntry(session, 'tool', tool.title, tool)
  }

  private onPermission(session: InternalSession, request: HarnessPermissionView): void {
    if (session.closing || session.exited || session.status === 'closed' || session.status === 'failed') return
    if (session.activeTurn === undefined) {
      const reject = request.options.find(option => option.kind === 'reject_once' || option.kind === 'reject_always') ?? request.options[0]
      if (reject !== undefined) session.driver.respondPermission(request.requestId, { optionId: reject.optionId })
      return
    }
    if (session.permissions === 'auto') {
      const picked = pickAutoPermissionOption(request.options)
      if (picked !== undefined) {
        session.driver.respondPermission(request.requestId, { optionId: picked.optionId })
        return
      }
      if (!isPermissionChoice(request.options)) {
        const reject = request.options.find(option => option.kind === 'reject_once' || option.kind === 'reject_always')
        if (reject !== undefined) {
          session.driver.respondPermission(request.requestId, { optionId: reject.optionId })
          return
        }
      }
    }
    session.pendingPermissions.set(request.requestId, {
      requestId: request.requestId,
      title: request.title,
      ...(request.summary === undefined ? {} : { summary: request.summary }),
      options: request.options.map(option => ({ ...option })),
    })
    session.status = 'waiting-permission'
    this.armIdle(session)
    this.touched(session)
  }

  private cancelPermission(session: InternalSession, requestId: string): void {
    if (!session.pendingPermissions.delete(requestId)) return
    if (session.pendingPermissions.size === 0 && session.status === 'waiting-permission' && session.activeTurn !== undefined) {
      session.status = 'running'
      this.clearIdle(session)
    }
    this.touched(session)
  }

  private view(session: InternalSession, includeOptions = false): HarnessLiveSessionView {
    const permission = session.pendingPermissions.values().next().value as HarnessPermissionView | undefined
    const runtime = includeOptions ? session.driver.runtimeState?.() : undefined
    const model = runtime?.model ?? session.model
    const reasoningEffort = runtime?.reasoningEffort ?? session.reasoningEffort
    const sessionMode = runtime?.sessionMode ?? session.sessionMode
    return {
      id: session.id,
      profileId: session.profile.id,
      profileName: session.profile.name,
      adapter: session.adapter,
      transport: session.profile.transport,
      cwd: session.cwd,
      status: session.status,
      permissions: session.permissions,
      ...(session.protocol === undefined ? {} : { protocol: session.protocol }),
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      ...(sessionMode === undefined ? {} : { sessionMode }),
      ...(includeOptions && runtime !== undefined ? { options: runtime.options } : {}),
      ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
      ...(session.callId === undefined ? {} : { callId: session.callId }),
      ...(session.runId === undefined ? {} : { runId: session.runId }),
      ...(session.activationName === undefined ? {} : { activationName: session.activationName }),
      ...(session.nativeSessionId === undefined ? {} : { nativeSessionId: session.nativeSessionId }),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      transcript: session.transcript.map(entry => ({
        ...entry,
        ...(entry.tool === undefined ? {} : { tool: { ...entry.tool } }),
      })),
      nextSeq: session.nextSeq,
      ...(session.activeTurn === undefined ? {} : { activeTurn: { id: session.activeTurn.id, startedAt: session.activeTurn.startedAt } }),
      ...(permission === undefined ? {} : { permission: { ...permission, options: permission.options.map(option => ({ ...option })) } }),
      canFollowUp: session.status === 'idle' && !session.exited && !session.closing,
      ...(session.lastError === undefined ? {} : { lastError: session.lastError }),
    }
  }
}
