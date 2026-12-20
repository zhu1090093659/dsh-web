/**
 * Mirrors remote DSH session logs into local live Sessions so the official
 * native conversation, session panel, and subagent navigation render them
 * without bespoke conversation UI.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dshHome } from '../dsh-home.ts'
import type { RemoteProjectsManager } from './manager.ts'
import type { MirrorTargetSummary } from '../protocol.ts'
import { validateSessionId } from './remote-scripts.ts'

const MIRROR_POLL_MS = 2_000
const MAX_MIRROR_SESSIONS = 64
const MAX_MIRROR_DEPTH = 4

export interface MirrorHeader {
  version: number
  id: string
  createdAt: number
  cwd?: string
  parentSession?: string
  isSeeded: boolean
  origin?: 'subagent' | 'side' | 'rewind'
  delegationDepth: number
  agentPreset?: string
}

interface MirrorEvent {
  type: string
  seq: number
  time: number
  data: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
  ignorable?: true
}

interface MirrorDataFace {
  flush(): Promise<void>
  close(): Promise<void>
}

interface MirrorSessionFace {
  readonly id: string
  readonly seq: number
  readonly header: Record<string, unknown>
  append(type: string, data: unknown, opts?: unknown): unknown
}

interface MirrorSessionDataService {
  create(header: MirrorHeader, options: { seed?: readonly unknown[]; inheritedEventCount?: number }): Promise<MirrorDataFace>
  open(id: string, options: { mode: 'write' }): Promise<MirrorDataFace>
}

interface MirrorSessionStore {
  prepare(data: MirrorDataFace, options: { mode: 'create' | 'restore' }): MirrorSessionFace
  enter(session: MirrorSessionFace): () => void
  announce(session: MirrorSessionFace): void
}

interface MirrorContext {
  get?(name: string): unknown
  emit?(name: string, ...args: unknown[]): void
  logger?: { warn?(message: string): void }
}

interface MirrorRegistryRecord {
  localId: string
  alias: string
  remoteId: string
  cwd: string
  parentLocalId?: string
  remoteEventCount: number
  fileVersion?: string
  skippedSeqs: number[]
  depth: number
  segments?: MirrorSegment[]
}

interface MirrorSegment {
  /** First remote event seq using this local-seq offset. */
  start: number
  /** Local seq = remote seq + offset - skippedBefore(remote seq). */
  offset: number
}

interface MirrorTurnOptions {
  provider?: string
  model?: string
  reasoningEffort?: string
  permissionMode?: string
  agentPreset?: string
}

interface MirrorEntry extends MirrorRegistryRecord {
  header: MirrorHeader
  session: MirrorSessionFace
  data: MirrorDataFace
  detach: () => void
  segments: MirrorSegment[]
  turnOptions: MirrorTurnOptions
  pendingPrompt?: { requestId: string; text: string }
  activeRunId?: string
  fresh?: boolean
  running: boolean
  syncing: boolean
  error?: string
}

export interface MirrorOpenResult {
  sessionId: string
  mirrorSessionIds: string[]
  title?: string
}

export interface MirrorPromptRequest {
  requestId?: unknown
  mode?: unknown
  content?: unknown
  prompt?: unknown
}

interface MirrorRegistryFile {
  version: 1
  sessions: Record<string, MirrorRegistryRecord>
}

const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mirrorRegistryPath(): string {
  return join(dshHome(), 'dsh-ssh-mirrors.json')
}

function atomicWriteJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, filePath)
}

function logicalHeader(raw: unknown): MirrorHeader {
  if (!isRecord(raw)) throw new Error('remote session header is not an object')
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (id === '') throw new Error('remote session header has no id')
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  const version = typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 4
  const delegationDepth = typeof raw.delegationDepth === 'number' && Number.isInteger(raw.delegationDepth) && raw.delegationDepth >= 0
    ? raw.delegationDepth
    : 0
  const origin = raw.origin === 'subagent' || raw.origin === 'side' || raw.origin === 'rewind' ? raw.origin : undefined
  const cwd = typeof raw.cwd === 'string' && raw.cwd !== '' && raw.cwd.startsWith('/') ? raw.cwd : undefined
  const parentSession = typeof raw.parentSession === 'string' && raw.parentSession !== '' ? raw.parentSession : undefined
  const agentPreset = typeof raw.agentPreset === 'string' && raw.agentPreset !== '' ? raw.agentPreset : undefined
  return {
    version,
    id,
    createdAt,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(parentSession !== undefined ? { parentSession } : {}),
    isSeeded: raw.isSeeded === true,
    ...(origin !== undefined ? { origin } : {}),
    delegationDepth,
    ...(agentPreset !== undefined ? { agentPreset } : {}),
  }
}

function parseMirrorEvents(eventLines: readonly string[]): MirrorEvent[] {
  const events: MirrorEvent[] = []
  for (const line of eventLines) {
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { continue }
    if (!isRecord(parsed)) continue
    const type = typeof parsed.type === 'string' ? parsed.type : ''
    const seq = typeof parsed.seq === 'number' && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : -1
    if (type === '' || seq < 0) continue
    events.push({
      type,
      seq,
      time: typeof parsed.time === 'number' && Number.isFinite(parsed.time) ? parsed.time : Date.now(),
      data: parsed.data,
      ...(parsed.surfaceOp !== undefined ? { surfaceOp: parsed.surfaceOp } : {}),
      ...(parsed.sourceEventSeqs !== undefined ? { sourceEventSeqs: parsed.sourceEventSeqs } : {}),
      ...(parsed.ignorable === true ? { ignorable: true } : {}),
    })
  }
  events.sort((left, right) => left.seq - right.seq)
  return events
}

function catalogChildIds(events: readonly MirrorEvent[]): string[] {
  const ids: string[] = []
  for (const event of events) {
    if (event.type !== 'subagent/catalog' || !isRecord(event.data)) continue
    const childId = typeof event.data.childId === 'string' ? event.data.childId.trim() : ''
    if (childId !== '' && !ids.includes(childId)) ids.push(childId)
  }
  return ids
}

function titleOf(events: readonly MirrorEvent[]): string | undefined {
  let title: string | undefined
  for (const event of events) {
    if (event.type !== 'session/title' || !isRecord(event.data)) continue
    const text = typeof event.data.title === 'string' ? event.data.title.trim() : ''
    if (text !== '') title = text
  }
  return title
}

function messageTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') { parts.push(part); continue }
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n')
}

function extractTurnOptions(events: readonly MirrorEvent[], header: MirrorHeader): MirrorTurnOptions {
  const options: MirrorTurnOptions = {}
  if (header.agentPreset !== undefined) options.agentPreset = header.agentPreset
  for (const event of events) {
    const data = isRecord(event.data) ? event.data : undefined
    if (data === undefined) continue
    if (event.type === 'model/selection') {
      if (typeof data.provider === 'string' && data.provider !== '') options.provider = data.provider
      if (typeof data.model === 'string' && data.model !== '') options.model = data.model
      if (typeof data.reasoningEffort === 'string' && data.reasoningEffort !== '') options.reasoningEffort = data.reasoningEffort
    } else if (event.type === 'request/header') {
      const headerData = isRecord(data.header) ? data.header : undefined
      const config = headerData !== undefined && isRecord(headerData.config) ? headerData.config : undefined
      if (config !== undefined) {
        if (typeof config.provider === 'string' && config.provider !== '') options.provider = config.provider
        if (typeof config.model === 'string' && config.model !== '') options.model = config.model
        if (typeof config.reasoningEffort === 'string' && config.reasoningEffort !== '') options.reasoningEffort = config.reasoningEffort
      }
    } else if (event.type === 'permission/preset') {
      if (typeof data.preset === 'string' && data.preset !== '') options.permissionMode = data.preset
    } else if (event.type === 'sandbox/mode') {
      if (typeof data.mode === 'string' && data.mode !== '' && options.permissionMode === undefined) options.permissionMode = data.mode
    } else if (event.type === 'agent-preset/selected') {
      if (typeof data.agentPreset === 'string' && data.agentPreset !== '') options.agentPreset = data.agentPreset
    }
  }
  return options
}

function skippedBefore(skipped: readonly number[], seq: number): number {
  let count = 0
  for (const skippedSeq of skipped) {
    if (skippedSeq >= seq) break
    count += 1
  }
  return count
}

function segmentOffsetAt(segments: readonly MirrorSegment[], seq: number): number {
  let offset = 0
  for (const segment of segments) {
    if (segment.start > seq) break
    offset = segment.offset
  }
  return offset
}

function runningAfter(events: readonly MirrorEvent[], initial: boolean): boolean {
  let running = initial
  for (const event of events) {
    if (event.type === 'turn/start') running = true
    else if (event.type === 'turn/end') running = false
  }
  return running
}

function inheritedSeedCut(events: readonly MirrorEvent[]): number | undefined {
  for (const event of events) {
    if (event.type !== 'session/end-seed' || !isRecord(event.data)) continue
    if (event.data.inherited === true) return event.seq
  }
  return undefined
}

function normalizeSegments(raw: unknown): MirrorSegment[] {
  if (!Array.isArray(raw)) return [{ start: 0, offset: 0 }]
  const segments: MirrorSegment[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const start = typeof entry.start === 'number' && Number.isInteger(entry.start) && entry.start >= 0 ? entry.start : -1
    const offset = typeof entry.offset === 'number' && Number.isInteger(entry.offset) ? entry.offset : undefined
    if (start < 0 || offset === undefined) continue
    segments.push({ start, offset })
  }
  segments.sort((left, right) => left.start - right.start)
  if (segments.length === 0 || segments[0]!.start !== 0) segments.unshift({ start: 0, offset: 0 })
  return segments
}

function promptTextOf(request: MirrorPromptRequest): string {
  const content = request.content
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') continue
      if (!isRecord(part) || part.type !== 'text') {
        throw new Error('native mirror prompts only support text content')
      }
    }
    const text = messageTextOf(content)
    if (text.trim() === '') throw new Error('prompt cannot be empty')
    return text
  }
  if (typeof request.prompt === 'string' && request.prompt.trim() !== '') return request.prompt
  throw new Error('prompt cannot be empty')
}

export class RemoteSessionMirror {
  private readonly manager: RemoteProjectsManager
  private readonly ctx: MirrorContext | undefined
  private readonly registryPath: string
  private readonly pollMs: number
  private readonly registry = new Map<string, MirrorRegistryRecord>()
  private readonly entries = new Map<string, MirrorEntry>()
  private readonly byRemote = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private syncingAll = false

  constructor(options: { manager: RemoteProjectsManager; ctx?: MirrorContext; pollMs?: number; registryPath?: string }) {
    this.manager = options.manager
    this.ctx = options.ctx
    this.pollMs = options.pollMs ?? MIRROR_POLL_MS
    this.registryPath = options.registryPath ?? mirrorRegistryPath()
    this.loadRegistry()
    if (this.pollMs > 0) this.schedulePoll()
  }

  sessionIds(): string[] {
    return [...this.registry.keys()]
  }

  targets(): MirrorTargetSummary[] {
    return [...this.registry.values()].map(record => ({
      localId: record.localId,
      alias: record.alias,
      remoteId: record.remoteId,
    }))
  }

  localIdForRemote(alias: string, remoteId: string): string | undefined {
    return this.byRemote.get(`${alias}\0${remoteId}`) ?? this.findRegistryByRemote(alias, remoteId)?.localId
  }

  async syncLocalMirror(localId: string): Promise<number | undefined> {
    const entry = this.entries.get(localId)
    if (entry === undefined) return undefined
    await this.syncEntry(entry)
    return entry.session.seq
  }

  /** Create an empty local mirror shell for a new remote session; the first prompt creates the remote session with the same id. */
  async createMirror(input: {
    alias: string
    cwd: string
    agentPreset?: string
    provider?: string
    model?: string
    reasoningEffort?: string
    permissionMode?: string
  }): Promise<MirrorOpenResult> {
    if (this.disposed) throw new Error('remote session mirror is disposed')
    const cleanAlias = input.alias.trim()
    if (cleanAlias === '') throw new Error('alias is required')
    const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
    if (cwd === '' || !cwd.startsWith('/') || /[\0\r\n]/.test(cwd)) throw new Error('remote cwd must be an absolute path')
    const localId = `session-${randomUUID()}`
    const header: MirrorHeader = {
      version: 4,
      id: localId,
      createdAt: Date.now(),
      cwd,
      isSeeded: false,
      delegationDepth: 0,
      ...(input.agentPreset !== undefined && input.agentPreset !== '' ? { agentPreset: input.agentPreset } : {}),
    }
    const entry = await this.createEntry({ alias: cleanAlias, remoteId: localId, localId, header, events: [], raw: {}, depth: 0 })
    entry.turnOptions = {
      ...entry.turnOptions,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
      ...(input.agentPreset !== undefined && input.agentPreset !== '' ? { agentPreset: input.agentPreset } : {}),
    }
    entry.fresh = true
    this.byRemote.set(`${cleanAlias}\0${localId}`, localId)
    this.upsertRegistry(entry)
    this.writeRegistry()
    return { sessionId: localId, mirrorSessionIds: this.sessionIds() }
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    for (const entry of this.entries.values()) {
      try { entry.detach() } catch { /* session already detached */ }
      try { void entry.data.close().catch(() => {}) } catch { /* ignore close race */ }
    }
    this.entries.clear()
  }

  async openMirror(alias: string, sessionId: string): Promise<MirrorOpenResult> {
    if (this.disposed) throw new Error('remote session mirror is disposed')
    const cleanAlias = alias.trim()
    if (cleanAlias === '') throw new Error('alias is required')
    const cleanSessionId = validateSessionId(sessionId)
    const key = `${cleanAlias}\0${cleanSessionId}`
    let localId = this.byRemote.get(key) ?? this.findRegistryByRemote(cleanAlias, cleanSessionId)?.localId
    let entry = localId !== undefined ? this.entries.get(localId) : undefined
    if (entry !== undefined) {
      await this.syncEntry(entry)
      return { sessionId: entry.localId, mirrorSessionIds: this.sessionIds() }
    }
    const raw = await this.manager.readSessionRawMirror(cleanAlias, cleanSessionId)
    const parsed = this.parseRaw(raw)
    if (localId === undefined) localId = this.pickLocalId(cleanAlias, parsed.header.id)
    entry = await this.createEntry({ alias: cleanAlias, remoteId: parsed.header.id, localId, header: parsed.header, events: parsed.events, raw })
    this.byRemote.set(`${cleanAlias}\0${parsed.header.id}`, localId)
    this.upsertRegistry(entry)
    await this.mirrorChildren(entry, parsed.events, 1)
    this.writeRegistry()
    return { sessionId: entry.localId, mirrorSessionIds: this.sessionIds(), ...(titleOf(parsed.events) !== undefined ? { title: titleOf(parsed.events) } : {}) }
  }

  async promptMirror(localSessionId: string, request: MirrorPromptRequest): Promise<{ accepted: true }> {
    const entry = this.entries.get(localSessionId)
    if (entry === undefined) throw new Error('mirror session is not open')
    const text = promptTextOf(request)
    const requestId = typeof request.requestId === 'string' && request.requestId !== '' ? request.requestId : randomUUID()
    const mode = request.mode === 'steer' ? 'steer' : 'queue'
    const cwd = entry.cwd
    if (cwd === undefined || cwd === '') throw new Error('mirror session has no remote working directory')
    if (entry.header.origin === 'subagent') {
      entry.pendingPrompt = { requestId, text }
      try {
        await this.manager.promptRemoteSubagent({
          alias: entry.alias,
          requestId,
          childSessionId: entry.remoteId,
          delivery: mode,
          prompt: text,
        })
      } catch (error) {
        entry.pendingPrompt = undefined
        throw error
      }
      if (!entry.running) { entry.running = true; this.emitStatus(entry, true) }
      void this.syncEntry(entry).catch(() => {})
      return { accepted: true }
    }
    entry.pendingPrompt = { requestId, text }
    const fresh = entry.fresh === true
    let accepted = false
    let settled = false
    let resolveOutcome: () => void = () => {}
    let rejectOutcome: (error: Error) => void = () => {}
    const outcome = new Promise<void>((resolve, reject) => { resolveOutcome = resolve; rejectOutcome = reject })
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (error !== undefined) rejectOutcome(error)
      else resolveOutcome()
    }
    const timer = setTimeout(() => { finish(new Error('remote prompt was not accepted in time')) }, 30_000)
    timer.unref?.()
    const send = (frame: Record<string, unknown>): void => {
      if (frame.type === 'turn_started') {
        accepted = true
        if (fresh) entry.fresh = false
        if (typeof frame.runId === 'string') entry.activeRunId = frame.runId
        if (!entry.running) { entry.running = true; this.emitStatus(entry, true) }
        finish()
        void this.syncEntry(entry).catch(() => {})
        return
      }
      if (frame.type === 'error') {
        const message = typeof frame.error === 'string' && frame.error !== '' ? frame.error : 'remote prompt failed'
        if (!accepted) {
          entry.pendingPrompt = undefined
          finish(new Error(message))
        }
        return
      }
      if (frame.type === 'turn_done') {
        if (!accepted) {
          const message = typeof frame.error === 'string' && frame.error !== '' ? frame.error : 'remote prompt rejected'
          entry.pendingPrompt = undefined
          finish(new Error(message))
        } else {
          if (typeof frame.runId === 'string' && entry.activeRunId === frame.runId) entry.activeRunId = undefined
          if (entry.running) { entry.running = false; this.emitStatus(entry, false) }
          void this.syncEntry(entry).catch(() => {})
        }
      }
    }
    const run = this.manager.runRemoteTurn({
      requestId,
      alias: entry.alias,
      cwd,
      sessionId: entry.remoteId,
      prompt: text,
      mode,
      ...(fresh ? { freshSession: true } : {}),
      ...(entry.turnOptions.provider !== undefined ? { provider: entry.turnOptions.provider } : {}),
      ...(entry.turnOptions.model !== undefined ? { model: entry.turnOptions.model } : {}),
      ...(entry.turnOptions.reasoningEffort !== undefined ? { reasoningEffort: entry.turnOptions.reasoningEffort } : {}),
      ...(entry.turnOptions.permissionMode !== undefined ? { permissionMode: entry.turnOptions.permissionMode } : {}),
      ...(entry.turnOptions.agentPreset !== undefined ? { agentPreset: entry.turnOptions.agentPreset } : {}),
    }, send as never)
    void run.catch((error: unknown) => {
      if (!accepted) {
        entry.pendingPrompt = undefined
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    try {
      await outcome
    } finally {
      clearTimeout(timer)
    }
    return { accepted: true }
  }

  async cancelMirror(localSessionId: string): Promise<{ accepted: true }> {
    const entry = this.entries.get(localSessionId)
    if (entry === undefined) throw new Error('mirror session is not open')
    if (entry.header.origin === 'subagent' && entry.activeRunId === undefined) {
      await this.manager.interruptRemoteSubagent(entry.alias, entry.remoteId)
      return { accepted: true }
    }
    if (entry.activeRunId !== undefined) {
      if (this.manager.cancelTurn(entry.activeRunId)) {
        entry.activeRunId = undefined
        return { accepted: true }
      }
      entry.activeRunId = undefined
    }
    await this.manager.cancelRemoteSession(entry.alias, entry.remoteId)
    return { accepted: true }
  }

  /** Poll every mirrored session once; exposed for tests and direct refresh. */
  async syncNow(): Promise<void> {
    if (this.syncingAll) return
    this.syncingAll = true
    try {
      for (const entry of [...this.entries.values()]) {
        if (this.disposed) break
        try { await this.syncEntry(entry) } catch (error) {
          entry.error = error instanceof Error ? error.message : String(error)
        }
      }
    } finally {
      this.syncingAll = false
    }
  }

  private parseRaw(raw: { headerLine?: string; eventLines?: string[] }): { header: MirrorHeader; events: MirrorEvent[] } {
    if (raw.headerLine === undefined) throw new Error('remote session raw read returned no header')
    let parsedHeader: unknown
    try { parsedHeader = JSON.parse(raw.headerLine) } catch { throw new Error('remote session raw header is malformed') }
    return { header: logicalHeader(parsedHeader), events: parseMirrorEvents(raw.eventLines ?? []) }
  }

  private pickLocalId(alias: string, remoteId: string): string {
    const existing = this.findRegistryByRemote(alias, remoteId)
    if (existing !== undefined) return existing.localId
    if (this.registry.has(remoteId)) {
      const record = this.registry.get(remoteId)!
      if (record.alias === alias && record.remoteId === remoteId) return remoteId
      throw new Error(`local session id collision for mirrored session ${remoteId}`)
    }
    return remoteId
  }

  private findRegistryByRemote(alias: string, remoteId: string): MirrorRegistryRecord | undefined {
    for (const record of this.registry.values()) {
      if (record.alias === alias && record.remoteId === remoteId) return record
    }
    return undefined
  }

  private loadRegistry(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.registryPath, 'utf8')) as MirrorRegistryFile
      if (parsed.version !== 1 || !isRecord(parsed.sessions)) return
      for (const [localId, record] of Object.entries(parsed.sessions)) {
        if (!isRecord(record)) continue
        const alias = typeof record.alias === 'string' ? record.alias.trim() : ''
        const remoteId = typeof record.remoteId === 'string' ? record.remoteId.trim() : ''
        if (alias === '' || remoteId === '') continue
        const skippedSeqs = Array.isArray(record.skippedSeqs)
          ? record.skippedSeqs.filter((seq): seq is number => typeof seq === 'number' && Number.isInteger(seq) && seq >= 0).sort((a, b) => a - b)
          : []
        const recordValue: MirrorRegistryRecord = {
          localId,
          alias,
          remoteId,
          cwd: typeof record.cwd === 'string' ? record.cwd : '',
          ...(typeof record.parentLocalId === 'string' ? { parentLocalId: record.parentLocalId } : {}),
          remoteEventCount: typeof record.remoteEventCount === 'number' && Number.isInteger(record.remoteEventCount) && record.remoteEventCount >= 0 ? record.remoteEventCount : 0,
          ...(typeof record.fileVersion === 'string' ? { fileVersion: record.fileVersion } : {}),
          skippedSeqs,
          depth: typeof record.depth === 'number' && Number.isInteger(record.depth) && record.depth >= 0 ? record.depth : 0,
          segments: normalizeSegments(record.segments),
        }
        this.registry.set(localId, recordValue)
      }
    } catch { /* no registry yet or unreadable: start clean */ }
  }

  private writeRegistry(): void {
    try {
      const sessions: Record<string, MirrorRegistryRecord> = {}
      for (const [localId, record] of this.registry) sessions[localId] = record
      const file: MirrorRegistryFile = { version: 1, sessions }
      atomicWriteJson(this.registryPath, file)
    } catch (error) {
      this.ctx?.logger?.warn?.(`dsh-ssh mirror registry write failed: ${String(error)}`)
    }
  }

  private upsertRegistry(entry: MirrorEntry): void {
    const record: MirrorRegistryRecord = {
      localId: entry.localId,
      alias: entry.alias,
      remoteId: entry.remoteId,
      cwd: entry.cwd,
      ...(entry.parentLocalId !== undefined ? { parentLocalId: entry.parentLocalId } : {}),
      remoteEventCount: entry.remoteEventCount,
      ...(entry.fileVersion !== undefined ? { fileVersion: entry.fileVersion } : {}),
      skippedSeqs: [...entry.skippedSeqs],
      depth: entry.depth,
      segments: entry.segments.map(segment => ({ ...segment })),
    }
    this.registry.set(entry.localId, record)
  }

  private async createEntry(params: {
    alias: string
    remoteId: string
    localId: string
    header: MirrorHeader
    events: MirrorEvent[]
    raw: { fileVersion?: string }
    parentLocalId?: string
    depth?: number
  }): Promise<MirrorEntry> {
    const sessionData = this.service<MirrorSessionDataService>('sessionData')
    const sessions = this.service<MirrorSessionStore>('sessions')
    const existingRecord = this.registry.get(params.localId)
    let data: MirrorDataFace | undefined
    let session: MirrorSessionFace | undefined
    let record = existingRecord
    if (existingRecord !== undefined) {
      try {
        data = await sessionData.open(params.localId, { mode: 'write' })
        session = sessions.prepare(data, { mode: 'restore' })
        if (session.id !== params.localId) throw new Error('persisted mirror session id mismatch')
        await data.flush()
      } catch (error) {
        await data?.close().catch(() => {})
        throw error
      }
      record = existingRecord
    } else {
      try {
        const inheritedCut = params.header.isSeeded ? inheritedSeedCut(params.events) : undefined
        data = await sessionData.create(params.header, {
          seed: params.events,
          ...(inheritedCut !== undefined ? { inheritedEventCount: inheritedCut } : {}),
        })
        session = sessions.prepare(data, { mode: 'restore' })
        await data.flush()
      } catch (error) {
        await data?.close().catch(() => {})
        throw error
      }
      record = {
        localId: params.localId,
        alias: params.alias,
        remoteId: params.remoteId,
        cwd: params.header.cwd ?? '',
        ...(params.parentLocalId !== undefined ? { parentLocalId: params.parentLocalId } : {}),
        remoteEventCount: params.events.length,
        ...(params.raw.fileVersion !== undefined ? { fileVersion: params.raw.fileVersion } : {}),
        skippedSeqs: [],
        depth: params.depth ?? 0,
      }
    }
    const detach = sessions.enter(session)
    try { sessions.announce(session) } catch (error) { detach(); await data.close().catch(() => {}); throw error }
    const skippedSeqs = [...(record.skippedSeqs ?? [])]
    const tailOffset = session.seq - record.remoteEventCount + skippedSeqs.length
    const baseSegments = normalizeSegments(record.segments)
    let segments: MirrorSegment[]
    if (record.remoteEventCount === 0) {
      segments = tailOffset === 0 ? [{ start: 0, offset: 0 }] : [{ start: 0, offset: tailOffset }]
    } else if (segmentOffsetAt(baseSegments, record.remoteEventCount) === tailOffset
      && baseSegments.some(segment => segment.start === record.remoteEventCount)) {
      segments = baseSegments
    } else if (segmentOffsetAt(baseSegments, record.remoteEventCount) === tailOffset) {
      segments = baseSegments
    } else {
      segments = [...baseSegments.filter(segment => segment.start < record.remoteEventCount), { start: record.remoteEventCount, offset: tailOffset }]
    }
    const entry: MirrorEntry = {
      ...record,
      cwd: record.cwd !== '' ? record.cwd : (params.header.cwd ?? ''),
      header: params.header,
      data,
      session,
      detach,
      segments,
      turnOptions: extractTurnOptions(params.events, params.header),
      running: runningAfter(params.events, false),
      syncing: false,
    }
    this.entries.set(entry.localId, entry)
    this.byRemote.set(`${params.alias}\0${params.remoteId}`, entry.localId)
    if (existingRecord !== undefined && params.events.length > record.remoteEventCount) {
      this.applyEvents(entry, params.events.filter(event => event.seq >= record.remoteEventCount))
    }
    this.upsertRegistry(entry)
    if (entry.running) this.emitStatus(entry, true)
    return entry
  }

  private emitStatus(entry: MirrorEntry, running: boolean): void {
    try {
      this.ctx?.emit?.('api-session/status', entry.localId, running)
    } catch { /* status forwarding is best effort */ }
  }

  private service<T>(name: string): T {
    const value = this.ctx?.get?.(name)
    if (value === undefined) throw new Error(`dsh-ssh mirror requires host service '${name}'`)
    return value as T
  }

  private mapRemoteSeq(entry: MirrorEntry, remoteSeq: number): number {
    if (entry.skippedSeqs.includes(remoteSeq)) throw new Error(`remote event seq ${remoteSeq} was skipped and has no local event`)
    return remoteSeq + segmentOffsetAt(entry.segments, remoteSeq) - skippedBefore(entry.skippedSeqs, remoteSeq)
  }

  private appendRemoteEvent(entry: MirrorEntry, event: MirrorEvent): void {
    let data = event.data
    if (event.type === 'user/message' && isRecord(data)) {
      const source = isRecord(data.source) ? data.source : undefined
      if (source !== undefined && source.kind === 'user' && entry.pendingPrompt !== undefined) {
        const pending = entry.pendingPrompt
        const messageText = messageTextOf(data.content).trim()
        const matchesText = pending.text.trim() === messageText
        const matchesRpc = source.rpcId === pending.requestId
        if (matchesRpc) {
          entry.pendingPrompt = undefined
        } else if (matchesText || typeof source.rpcId !== 'string') {
          const nextSource = { ...source, rpcId: pending.requestId }
          data = { ...data, source: nextSource }
          entry.pendingPrompt = undefined
        }
      }
    }
    let opts: Record<string, unknown> | undefined
    if (SURFACE_EVENT_TYPES.has(event.type)) {
      let surfaceOp = event.surfaceOp
      if (isRecord(surfaceOp) && surfaceOp.op === 'replace') {
        if (typeof surfaceOp.startSeq !== 'number' || typeof surfaceOp.endSeq !== 'number') {
          throw new Error('remote replace surfaceOp is malformed')
        }
        surfaceOp = {
          op: 'replace',
          startSeq: this.mapRemoteSeq(entry, surfaceOp.startSeq),
          endSeq: this.mapRemoteSeq(entry, surfaceOp.endSeq),
        }
      }
      const sourceEventSeqs = Array.isArray(event.sourceEventSeqs)
        ? event.sourceEventSeqs.map(seq => typeof seq === 'number' ? this.mapRemoteSeq(entry, seq) : seq)
        : undefined
      opts = {
        ...(surfaceOp !== undefined ? { surfaceOp } : {}),
        ...(sourceEventSeqs !== undefined ? { sourceEventSeqs } : {}),
      }
    }
    entry.session.append(event.type, data, opts)
  }

  private applyEvents(entry: MirrorEntry, events: readonly MirrorEvent[]): void {
    for (const event of events) {
      if (event.seq < entry.remoteEventCount) continue
      if (event.seq > entry.remoteEventCount) {
        throw new Error(`remote session ${entry.remoteId} event gap at seq ${entry.remoteEventCount} (saw ${event.seq})`)
      }
      if (event.ignorable === true) {
        entry.skippedSeqs.push(event.seq)
        entry.remoteEventCount = event.seq + 1
        continue
      }
      this.appendRemoteEvent(entry, event)
      entry.remoteEventCount = event.seq + 1
    }
      const options = extractTurnOptions(events, entry.header)
      entry.turnOptions = { ...entry.turnOptions, ...options }
      const nextRunning = runningAfter(events, entry.running)
      if (nextRunning !== entry.running) {
        entry.running = nextRunning
        this.emitStatus(entry, nextRunning)
      }
      this.upsertRegistry(entry)
  }

  private async syncEntry(entry: MirrorEntry): Promise<void> {
    if (entry.syncing || this.disposed) return
    entry.syncing = true
    try {
      const raw = await this.manager.readSessionRawMirror(entry.alias, entry.remoteId, {
        previousFileVersion: entry.fileVersion,
        afterSeq: entry.remoteEventCount - 1,
      })
      if (raw.unchanged) return
      if (raw.fileVersion !== undefined) entry.fileVersion = raw.fileVersion
      const events = parseMirrorEvents(raw.eventLines ?? [])
      if (events.length === 0) { this.upsertRegistry(entry); return }
      this.applyEvents(entry, events)
      entry.error = undefined
      await this.mirrorChildren(entry, events, entry.depth + 1)
      this.writeRegistry()
    } finally {
      entry.syncing = false
    }
  }

  private async mirrorChildren(entry: MirrorEntry, events: readonly MirrorEvent[], depth: number): Promise<void> {
    if (depth > MAX_MIRROR_DEPTH || this.registry.size >= MAX_MIRROR_SESSIONS) return
    for (const childId of catalogChildIds(events)) {
      if (this.registry.size >= MAX_MIRROR_SESSIONS) return
      if (this.byRemote.has(`${entry.alias}\0${childId}`) || this.entries.has(childId)) continue
      try {
        const raw = await this.manager.readSessionRawMirror(entry.alias, childId)
        const parsed = this.parseRaw(raw)
        const localId = this.pickLocalId(entry.alias, parsed.header.id)
        if (this.entries.has(localId)) continue
        const childEntry = await this.createEntry({
          alias: entry.alias,
          remoteId: parsed.header.id,
          localId,
          header: parsed.header,
          events: parsed.events,
          raw,
          parentLocalId: entry.localId,
          depth,
        })
        this.upsertRegistry(childEntry)
        await this.mirrorChildren(childEntry, parsed.events, depth + 1)
      } catch (error) {
        this.ctx?.logger?.warn?.(`dsh-ssh mirror child ${childId} failed: ${String(error)}`)
      }
    }
  }

  private schedulePoll(): void {
    if (this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.syncNow().finally(() => { if (!this.disposed) this.schedulePoll() })
    }, this.pollMs)
    this.timer.unref?.()
  }
}
