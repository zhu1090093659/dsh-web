/**
 * Mirrors remote DSH session logs into local live Sessions so the official
 * native conversation, session panel, and subagent navigation render them
 * without bespoke conversation UI.
 */

import { createHash, randomUUID } from 'node:crypto'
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
  sourceEventSeqs?: number[]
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
  readonly log: ReadonlyArray<{ readonly type: string; readonly seq: number }>
  append(inputs: ReadonlyArray<readonly [string, unknown] | readonly [string, unknown, unknown]>): Array<{ seq: number }>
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
  localSeqByRemote: Map<number, number>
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
  const createdAt = typeof raw.createdAt === 'number' && Number.isSafeInteger(raw.createdAt) && raw.createdAt >= 0 ? raw.createdAt : Date.now()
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

function assertSourceSeq(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
    throw new TypeError('sourceEventSeqs must contain non-negative safe integers')
  }
}

/** Local mirror of official decodeSeqRanges so src stays free of session package value imports. */
export function decodeMirrorSeqRanges(value: unknown, maxEntries = Number.MAX_SAFE_INTEGER): number[] {
  if (!Array.isArray(value)) throw new TypeError('sourceEventSeqs must be an array')
  const decoded: number[] = []
  let hasRange = false
  for (const entry of value) {
    if (typeof entry === 'number') {
      assertSourceSeq(entry)
      if (decoded.length >= maxEntries) throw new TypeError('sourceEventSeqs exceeds its event sequence')
      decoded.push(entry)
      continue
    }
    if (!Array.isArray(entry) || entry.length !== 2) throw new TypeError('sourceEventSeqs range entries must be [start, end] pairs')
    const start: unknown = entry[0]
    const end: unknown = entry[1]
    assertSourceSeq(start)
    assertSourceSeq(end)
    if (end < start) throw new TypeError('sourceEventSeqs ranges require start <= end')
    if (end - start + 1 > maxEntries - decoded.length) throw new TypeError('sourceEventSeqs range exceeds its event sequence')
    for (let seq = start; seq <= end; seq += 1) decoded.push(seq)
    hasRange = true
  }
  if (hasRange) {
    for (let index = 1; index < decoded.length; index += 1) {
      if (!(decoded[index]! > decoded[index - 1]!)) throw new TypeError('sourceEventSeqs ranges must be strictly increasing')
    }
  }
  return decoded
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
    let sourceEventSeqs: number[] | undefined
    if (parsed.sourceEventSeqs !== undefined) {
      try {
        sourceEventSeqs = decodeMirrorSeqRanges(parsed.sourceEventSeqs, seq)
      } catch (error) {
        throw new Error(`invalid sourceEventSeqs on remote event at seq ${seq}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      }
    }
    events.push({
      type,
      seq,
      time: typeof parsed.time === 'number' && Number.isFinite(parsed.time) ? parsed.time : Date.now(),
      data: parsed.data,
      ...(parsed.surfaceOp !== undefined ? { surfaceOp: parsed.surfaceOp } : {}),
      ...(sourceEventSeqs !== undefined ? { sourceEventSeqs } : {}),
      ...(parsed.ignorable === true ? { ignorable: true } : {}),
    })
  }
  events.sort((left, right) => left.seq - right.seq)
  return events.filter((event, index) => index === 0 || event.seq !== events[index - 1]!.seq)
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
  let low = 0
  let high = skipped.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (skipped[mid]! < seq) low = mid + 1
    else high = mid
  }
  return low
}

function runningAfter(events: readonly MirrorEvent[], initial: boolean): boolean {
  let running = initial
  for (const event of events) {
    if (event.type === 'turn/start') running = true
    else if (event.type === 'turn/end') running = false
  }
  return running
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

function reconstructLocalSeqMap(
  localLog: ReadonlyArray<{ readonly type: string; readonly seq: number }>,
  skipped: ReadonlySet<number>,
  remoteEventCount: number,
  remoteEvents: readonly MirrorEvent[],
): Map<number, number> {
  const remoteBySeq = new Map(remoteEvents.map(event => [event.seq, event]))
  const expected: number[] = []
  for (let seq = 0; seq < remoteEventCount; seq += 1) if (!skipped.has(seq)) expected.push(seq)
  const map = new Map<number, number>()
  let localIdx = 0
  let remoteIdx = 0
  while (localIdx < localLog.length && remoteIdx < expected.length) {
    const localEvent = localLog[localIdx]!
    const remoteSeq = expected[remoteIdx]!
    const remoteEvent = remoteBySeq.get(remoteSeq)
    if (localEvent.type === 'session/end-seed' && remoteEvent?.type !== 'session/end-seed') {
      localIdx += 1
      continue
    }
    if (remoteEvent === undefined || localEvent.type === remoteEvent.type) {
      map.set(remoteSeq, localEvent.seq)
      localIdx += 1
      remoteIdx += 1
      continue
    }
    localIdx += 1
  }
  return map
}

function extendSegments(
  base: readonly MirrorSegment[],
  localSeqByRemote: ReadonlyMap<number, number>,
  skippedSeqs: readonly number[],
  startRemote: number,
): MirrorSegment[] {
  const result = base.filter(segment => segment.start < startRemote).map(segment => ({ ...segment }))
  const remoteSeqs = [...localSeqByRemote.keys()].filter(seq => seq >= startRemote).sort((a, b) => a - b)
  let lastOffset: number | undefined = result.length > 0 ? result[result.length - 1]!.offset : undefined
  for (const remoteSeq of remoteSeqs) {
    const localSeq = localSeqByRemote.get(remoteSeq)!
    const offset = localSeq - remoteSeq + skippedBefore(skippedSeqs, remoteSeq)
    if (result.length === 0) result.push({ start: 0, offset })
    else if (offset !== lastOffset) result.push({ start: remoteSeq, offset })
    lastOffset = offset
  }
  if (result.length === 0 || result[0]!.start !== 0) result.unshift({ start: 0, offset: lastOffset ?? 0 })
  return result
}

function isEventSeqValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function mapSurfaceOptions(localSeqByRemote: ReadonlyMap<number, number>, event: MirrorEvent): Record<string, unknown> | undefined {
  if (!SURFACE_EVENT_TYPES.has(event.type)) {
    if (event.surfaceOp !== undefined || event.sourceEventSeqs !== undefined) {
      throw new Error(`remote ${event.type} at seq ${event.seq} is not surface-eligible`)
    }
    return undefined
  }
  const surfaceOp = event.surfaceOp
  let mappedOp: unknown
  if (surfaceOp === 'append') {
    mappedOp = 'append'
  } else if (isRecord(surfaceOp) && surfaceOp.op === 'replace') {
    const startSeq = surfaceOp.startSeq
    const endSeq = surfaceOp.endSeq
    if (!isEventSeqValue(startSeq) || !isEventSeqValue(endSeq) || startSeq >= event.seq || endSeq >= event.seq) {
      throw new Error(`remote replace surfaceOp is malformed at seq ${event.seq}`)
    }
    const localStart = localSeqByRemote.get(startSeq)
    const localEnd = localSeqByRemote.get(endSeq)
    if (localStart === undefined || localEnd === undefined) {
      throw new Error(`remote replace surfaceOp references unmirrored seq ${startSeq}..${endSeq}`)
    }
    mappedOp = { op: 'replace', startSeq: localStart, endSeq: localEnd }
  } else {
    throw new Error(`remote ${event.type} at seq ${event.seq} has invalid surfaceOp`)
  }
  let mappedSources: number[] | undefined
  if (event.sourceEventSeqs !== undefined) {
    if (event.type === 'assistant/message') throw new Error(`assistant/message cannot carry sourceEventSeqs (seq ${event.seq})`)
    if (event.sourceEventSeqs.length === 0) throw new Error(`sourceEventSeqs must not be empty (seq ${event.seq})`)
    const seenRemote = new Set<number>()
    const seenLocal = new Set<number>()
    const mapped: number[] = []
    for (const source of event.sourceEventSeqs) {
      if (!isEventSeqValue(source) || source >= event.seq) throw new Error(`sourceEventSeqs must reference earlier events at seq ${event.seq}`)
      if (seenRemote.has(source)) throw new Error(`sourceEventSeqs must not contain duplicates at seq ${event.seq}`)
      seenRemote.add(source)
      const localSource = localSeqByRemote.get(source)
      if (localSource === undefined || seenLocal.has(localSource)) continue
      seenLocal.add(localSource)
      mapped.push(localSource)
    }
    if (mapped.length > 0) mappedSources = mapped
  }
  return { surfaceOp: mappedOp, ...(mappedSources !== undefined ? { sourceEventSeqs: mappedSources } : {}) }
}

function mapPromptData(data: unknown, pending: { requestId: string; text: string } | undefined): { data: unknown; nextPending: { requestId: string; text: string } | undefined } {
  if (isRecord(data) && pending !== undefined) {
    const source = isRecord(data.source) ? data.source : undefined
    if (source !== undefined && source.kind === 'user') {
      if (source.rpcId === pending.requestId) return { data, nextPending: undefined }
      if (pending.text.trim() === messageTextOf(data.content).trim() || typeof source.rpcId !== 'string') {
        return { data: { ...data, source: { ...source, rpcId: pending.requestId } }, nextPending: undefined }
      }
    }
  }
  return { data, nextPending: pending }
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
  private readonly opening = new Map<string, Promise<MirrorOpenResult>>()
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

  errorFor(localId: string): string | undefined {
    return this.entries.get(localId)?.error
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
    const inflight = this.opening.get(key)
    if (inflight !== undefined) return inflight
    const opening = this.openMirrorInner(cleanAlias, cleanSessionId, key)
    this.opening.set(key, opening)
    try {
      return await opening
    } finally {
      if (this.opening.get(key) === opening) this.opening.delete(key)
    }
  }

  private async openMirrorInner(cleanAlias: string, cleanSessionId: string, key: string): Promise<MirrorOpenResult> {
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
    this.byRemote.set(key, entry.localId)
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
    for (let attempt = 0; ; attempt += 1) {
      const material = attempt === 0 ? alias : `${alias}\0${attempt}`
      const hash = createHash('sha256').update(material).digest('hex').slice(0, 8)
      const candidate = `${remoteId}-${hash}`
      if (this.registry.has(candidate) || this.entries.has(candidate)) continue
      const sessions = this.ctx?.get?.('sessions') as { get?(id: string): unknown } | undefined
      if (typeof sessions?.get === 'function' && sessions.get(candidate) !== undefined) continue
      return candidate
    }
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
    let detach: (() => void) | undefined
    try {
      if (existingRecord !== undefined) {
        data = await sessionData.open(params.localId, { mode: 'write' })
        session = sessions.prepare(data, { mode: 'restore' })
        if (session.id !== params.localId) throw new Error('persisted mirror session id mismatch')
        await data.flush()
      } else {
        const localHeader: MirrorHeader = {
          ...params.header,
          id: params.localId,
          isSeeded: false,
          ...(params.parentLocalId !== undefined ? { parentSession: params.parentLocalId } : {}),
        }
        data = await sessionData.create(localHeader, { seed: [] })
        session = sessions.prepare(data, { mode: 'create' })
        if (session.id !== params.localId) throw new Error('created mirror session id mismatch')
      }
      detach = sessions.enter(session)
      try { sessions.announce(session) } catch (error) { detach(); detach = undefined; throw error }
    } catch (error) {
      if (detach !== undefined) { try { detach() } catch { /* best effort */ } }
      await data?.close().catch(() => {})
      throw error
    }
    const record: MirrorRegistryRecord = existingRecord ?? {
      localId: params.localId,
      alias: params.alias,
      remoteId: params.remoteId,
      cwd: params.header.cwd ?? '',
      ...(params.parentLocalId !== undefined ? { parentLocalId: params.parentLocalId } : {}),
      remoteEventCount: 0,
      skippedSeqs: [],
      depth: params.depth ?? 0,
    }
    const skippedSeqs = [...new Set(record.skippedSeqs.filter(seq => seq >= 0 && seq < record.remoteEventCount))].sort((a, b) => a - b)
    const skippedSet = new Set(skippedSeqs)
    const entry: MirrorEntry = {
      ...record,
      cwd: record.cwd !== '' ? record.cwd : (params.header.cwd ?? ''),
      header: session.header as unknown as MirrorHeader,
      data: data!,
      session: session!,
      detach: detach!,
      remoteEventCount: record.remoteEventCount,
      skippedSeqs,
      localSeqByRemote: existingRecord !== undefined
        ? reconstructLocalSeqMap(session.log, skippedSet, record.remoteEventCount, params.events)
        : new Map<number, number>(),
      segments: normalizeSegments(record.segments),
      turnOptions: extractTurnOptions(params.events.filter(event => event.seq < record.remoteEventCount), params.header),
      running: runningAfter(params.events.filter(event => event.seq < record.remoteEventCount), false),
      syncing: false,
    }
    try {
      this.applyEvents(entry, params.events)
      if (params.raw.fileVersion !== undefined) entry.fileVersion = params.raw.fileVersion
    } catch (error) {
      if (existingRecord !== undefined) this.registry.set(existingRecord.localId, existingRecord)
      else this.registry.delete(entry.localId)
      try { entry.detach() } catch { /* best effort */ }
      await entry.data.close().catch(() => {})
      throw error
    }
    this.entries.set(entry.localId, entry)
    this.byRemote.set(`${params.alias}\0${params.remoteId}`, entry.localId)
    this.upsertRegistry(entry)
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

  private applyEvents(entry: MirrorEntry, events: readonly MirrorEvent[]): void {
    const baseLocalSeq = entry.session.seq
    const startRemote = entry.remoteEventCount
    let remoteEventCount = entry.remoteEventCount
    const skippedSeqs = [...entry.skippedSeqs]
    const localSeqByRemote = new Map(entry.localSeqByRemote)
    let pendingPrompt = entry.pendingPrompt
    const tuples: Array<readonly [string, unknown] | readonly [string, unknown, unknown]> = []
    const tupleRemoteSeqs: number[] = []
    for (const event of events) {
      if (event.seq < remoteEventCount) continue
      if (event.seq > remoteEventCount) {
        throw new Error(`remote session ${entry.remoteId} event gap at seq ${remoteEventCount} (saw ${event.seq})`)
      }
      if (event.ignorable === true) {
        skippedSeqs.push(event.seq)
        remoteEventCount = event.seq + 1
        continue
      }
      const mappedData = event.type === 'user/message' ? mapPromptData(event.data, pendingPrompt) : { data: event.data, nextPending: pendingPrompt }
      pendingPrompt = mappedData.nextPending
      const opts = mapSurfaceOptions(localSeqByRemote, event)
      if (opts !== undefined) tuples.push([event.type, mappedData.data, opts])
      else tuples.push([event.type, mappedData.data])
      tupleRemoteSeqs.push(event.seq)
      localSeqByRemote.set(event.seq, baseLocalSeq + tuples.length - 1)
      remoteEventCount = event.seq + 1
    }
    if (tuples.length > 0) {
      const committed = entry.session.append(tuples)
      for (let index = 0; index < tupleRemoteSeqs.length; index += 1) {
        localSeqByRemote.set(tupleRemoteSeqs[index]!, committed[index]?.seq ?? baseLocalSeq + index)
      }
    }
    entry.remoteEventCount = remoteEventCount
    entry.skippedSeqs = skippedSeqs
    entry.localSeqByRemote = localSeqByRemote
    entry.pendingPrompt = pendingPrompt
    entry.segments = extendSegments(entry.segments, localSeqByRemote, skippedSeqs, startRemote)
    entry.turnOptions = { ...entry.turnOptions, ...extractTurnOptions(events, entry.header) }
    const nextRunning = runningAfter(events, entry.running)
    const runningChanged = nextRunning !== entry.running
    entry.running = nextRunning
    this.upsertRegistry(entry)
    if (runningChanged) this.emitStatus(entry, nextRunning)
  }

  private async syncEntry(entry: MirrorEntry): Promise<void> {
    if (entry.syncing || this.disposed) return
    entry.syncing = true
    let events: MirrorEvent[] = []
    try {
      const raw = await this.manager.readSessionRawMirror(entry.alias, entry.remoteId, {
        previousFileVersion: entry.fileVersion,
        afterSeq: entry.remoteEventCount - 1,
      })
      if (raw.unchanged) {
        entry.error = undefined
        return
      }
      events = parseMirrorEvents(raw.eventLines ?? [])
      this.applyEvents(entry, events)
      if (raw.fileVersion !== undefined) entry.fileVersion = raw.fileVersion
      entry.error = undefined
      this.upsertRegistry(entry)
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      entry.syncing = false
    }
    await this.mirrorChildren(entry, events, entry.depth + 1)
    this.writeRegistry()
  }

  private async mirrorChildren(entry: MirrorEntry, events: readonly MirrorEvent[], depth: number): Promise<void> {
    if (depth > MAX_MIRROR_DEPTH || this.registry.size >= MAX_MIRROR_SESSIONS) return
    for (const childId of catalogChildIds(events)) {
      if (this.registry.size >= MAX_MIRROR_SESSIONS) return
      if (this.localIdForRemote(entry.alias, childId) !== undefined) continue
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
