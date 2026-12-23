/**
 * Pure DSH session log parser, decompressor, projector, paginator, and
 * headless NDJSON stream event decoder.
 */

import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import type {
  RemoteSessionContextInfo,
  RemoteSessionContextChange,
  RemoteSessionImage,
  RemoteSessionItem,
  RemoteSessionPage,
  RemoteSessionRetryInfo,
  RemoteSessionStats,
  RemoteSessionTodo,
  RemoteSessionTokenUsage,
  RemoteSessionToolCall,
  RemoteSessionTransportMeta,
  RemoteSessionTurn,
  RemoteTurnLiveEvent,
} from '../protocol.ts'

export const DEFAULT_SESSION_PAGE_LIMIT = 40
export const MAX_SESSION_PAGE_LIMIT = 200
export const DEFAULT_MAX_TOOL_CHARS = 4_096
export const DEFAULT_MAX_TEXT_CHARS = 64_000

export interface ParseSessionOptions {
  maxToolChars?: number
  maxTextChars?: number
}

export type RemotePermissionPreset = 'workspace-write' | 'danger-full-access' | 'read-only'

export interface ParsedSessionLog {
  sessionId?: string
  cwd?: string
  workingDirectory?: string | null
  workingDirectoryHost?: { id: string; cwd: string } | null
  title?: string
  model?: string
  provider?: string
  reasoningEffort?: string
  permissionMode?: RemotePermissionPreset
  agentPreset?: string
  stats?: RemoteSessionStats
  turns: RemoteSessionTurn[]
  todos?: RemoteSessionTodo[]
  contextWindow?: number
  running: boolean
  items: RemoteSessionItem[]
  latestEventSeq: number | null
}

export interface SliceSessionOptions {
  alias: string
  sessionId: string
  fileVersion?: string
  limit?: number
  beforeSeq?: number
  afterSeq?: number
  transport: RemoteSessionTransportMeta
}

export interface DecodedHeadlessLine {
  sessionId?: string
  accepted?: boolean
  event?: RemoteTurnLiveEvent
  final?: { ok: boolean; text?: string; error?: string }
}

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const
const GZIP_MAGIC = [0x1f, 0x8b] as const

export function decompressSessionBytes(raw: Buffer): string {
  if (raw.length >= 4
    && raw[0] === ZSTD_MAGIC[0]
    && raw[1] === ZSTD_MAGIC[1]
    && raw[2] === ZSTD_MAGIC[2]
    && raw[3] === ZSTD_MAGIC[3]) {
    return zstdDecompressSync(raw).toString('utf8')
  }
  if (raw.length >= 2 && raw[0] === GZIP_MAGIC[0] && raw[1] === GZIP_MAGIC[1]) {
    return gunzipSync(raw).toString('utf8')
  }
  return raw.toString('utf8')
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean; totalBytes: number } {
  const totalBytes = Buffer.byteLength(text, 'utf8')
  if (text.length <= maxChars) return { text, truncated: false, totalBytes }
  return {
    text: text.slice(0, maxChars),
    truncated: true,
    totalBytes,
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringifyArguments(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const ATTACHMENT_ID_RE = /^sha256:[a-f0-9]{64}$/
const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const DATA_IMAGE_URI_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,[A-Za-z0-9+/=\s]+$/i
const RASTER_PATH_RE = /\.(?:png|jpe?g|webp|gif)$/i

function normalizeImageMime(raw?: string): string | undefined {
  if (raw === undefined) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'image/jpg') return 'image/jpeg'
  return ALLOWED_IMAGE_MIME.has(lower) ? lower : undefined
}

function sanitizeHttpImageUrl(raw?: string): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

function extractImagePart(
  rec: Record<string, unknown>,
  eventSeq: number | undefined,
  partIndex: number,
): RemoteSessionImage | undefined {
  // 1. DSH v4 durable attachment reference
  const att = typeof rec.attachment === 'object' && rec.attachment !== null
    ? rec.attachment as Record<string, unknown>
    : undefined
  const attId = readString(att?.attachmentId) ?? readString(rec.attachmentId)
  if (attId !== undefined && ATTACHMENT_ID_RE.test(attId)) {
    const mediaType = normalizeImageMime(readString(att?.mediaType) ?? readString(att?.mimeType) ?? readString(rec.mediaType))
    const width = readNumber(att?.width ?? rec.width)
    const height = readNumber(att?.height ?? rec.height)
    const bytes = readNumber(att?.bytes ?? rec.bytes)
    const name = readString(att?.name ?? rec.name)
    return {
      source: 'attachment',
      attachmentId: attId,
      ...(mediaType !== undefined ? { mediaType } : {}),
      ...(width !== undefined && width > 0 ? { width } : {}),
      ...(height !== undefined && height > 0 ? { height } : {}),
      ...(bytes !== undefined && bytes > 0 ? { bytes } : {}),
      ...(name !== undefined && name !== '' ? { name } : {}),
    }
  }

  // 2. Inline base64 / data URI (Anthropic source, pi-ai data, OpenAI image_url data URI)
  const srcObj = typeof rec.source === 'object' && rec.source !== null
    ? rec.source as Record<string, unknown>
    : undefined
  const imgUrlObj = typeof rec.image_url === 'object' && rec.image_url !== null
    ? rec.image_url as Record<string, unknown>
    : undefined
  const urlCandidate = readString(imgUrlObj?.url)
    ?? (typeof rec.image_url === 'string' ? rec.image_url : undefined)
    ?? readString(rec.url)
  const dataCandidate = readString(rec.data)
    ?? readString(srcObj?.data)
    ?? (urlCandidate !== undefined && DATA_IMAGE_URI_RE.test(urlCandidate) ? urlCandidate : undefined)
  if (dataCandidate !== undefined && dataCandidate.length > 0 && eventSeq !== undefined) {
    const dataUriMatch = DATA_IMAGE_URI_RE.exec(dataCandidate)
    const mediaType = normalizeImageMime(
      dataUriMatch?.[1]
      ?? readString(rec.mediaType)
      ?? readString(rec.mimeType)
      ?? readString(srcObj?.media_type)
      ?? readString(srcObj?.mediaType),
    )
    const name = readString(rec.name)
    return {
      source: 'inline',
      seq: eventSeq,
      partIndex,
      ...(mediaType !== undefined ? { mediaType } : {}),
      ...(name !== undefined && name !== '' ? { name } : {}),
    }
  }

  // 3. External HTTP(S) image URL
  const httpUrl = sanitizeHttpImageUrl(urlCandidate)
  if (httpUrl !== undefined) {
    const name = readString(rec.name)
    return {
      source: 'url',
      url: httpUrl,
      ...(name !== undefined && name !== '' ? { name } : {}),
    }
  }

  // 4. Remote filesystem path pointing to a raster image
  const imgPath = readString(rec.path)
  if (imgPath !== undefined && imgPath !== '' && RASTER_PATH_RE.test(imgPath)) {
    const name = readString(rec.name)
    return {
      source: 'path',
      path: imgPath,
      ...(name !== undefined && name !== '' ? { name } : {}),
    }
  }

  return undefined
}

function extractTextParts(content: unknown, eventSeq?: number): {
  text: string
  reasoning: string
  toolCalls: RemoteSessionToolCall[]
  images: RemoteSessionImage[]
} {
  if (typeof content === 'string') {
    return { text: content, reasoning: '', toolCalls: [], images: [] }
  }
  if (!Array.isArray(content)) {
    return { text: '', reasoning: '', toolCalls: [], images: [] }
  }
  const textParts: string[] = []
  const reasoningParts: string[] = []
  const toolCalls: RemoteSessionToolCall[] = []
  const images: RemoteSessionImage[] = []

  for (let partIndex = 0; partIndex < content.length; partIndex += 1) {
    const part = content[partIndex]
    if (typeof part === 'string') {
      textParts.push(part)
      continue
    }
    if (typeof part !== 'object' || part === null) continue
    const rec = part as Record<string, unknown>
    const kind = readString(rec.type)
    if (kind === 'text' || kind === 'output_text' || kind === 'input_text') {
      const t = readString(rec.text)
      if (t !== undefined && t !== '') textParts.push(t)
    } else if (kind === 'reasoning' || kind === 'thinking') {
      const r = readString(rec.text) ?? readString(rec.thinking)
      if (r !== undefined && r !== '') reasoningParts.push(r)
    } else if (kind === 'tool-call' || kind === 'tool_call' || kind === 'tool_use') {
      const callId = readString(rec.id) ?? readString(rec.callId) ?? ''
      const name = readString(rec.name) ?? 'tool'
      const args = stringifyArguments(rec.arguments ?? rec.input)
      toolCalls.push({
        callId: callId !== '' ? callId : `call-${toolCalls.length}`,
        name,
        ...(args !== undefined ? { arguments: args } : {}),
      })
    } else if (kind === 'image' || kind === 'image_url') {
      const img = extractImagePart(rec, eventSeq, partIndex)
      if (img !== undefined) {
        images.push(img)
      } else {
        textParts.push('[image]')
      }
    } else if (kind === 'file' || kind === 'attachment') {
      const fname = readString(rec.name) ?? readString(rec.path) ?? 'attachment'
      textParts.push(`[file: ${fname}]`)
    }
  }
  return {
    text: textParts.join('\n'),
    reasoning: reasoningParts.join('\n'),
    toolCalls,
    images,
  }
}

function extractUsage(raw: unknown): RemoteSessionTokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  const rawTotalIn = readNumber(rec.inputTokens ?? rec.prompt_tokens)
  const uIn = readNumber(rec.uncachedInputTokens)
  const uCr = readNumber(rec.cacheReadTokens ?? rec.cachedInputTokens)
  const uCw = readNumber(rec.cacheWriteTokens)
  const derivedIn = (uIn ?? 0) + (uCr ?? 0) + (uCw ?? 0)
  const inputTokens = rawTotalIn ?? (derivedIn > 0 ? derivedIn : undefined)
  const uncachedInputTokens = uIn ?? (rawTotalIn !== undefined
    ? Math.max(0, rawTotalIn - (uCr ?? 0) - (uCw ?? 0))
    : undefined)
  const outputTokens = readNumber(rec.outputTokens ?? rec.completion_tokens)
  const reasoningTokens = readNumber(rec.reasoningTokens)
  if (
    inputTokens === undefined && outputTokens === undefined && reasoningTokens === undefined
    && uncachedInputTokens === undefined && uCr === undefined && uCw === undefined
  ) {
    return undefined
  }
  const totalTokens = inputTokens !== undefined || outputTokens !== undefined
    ? (inputTokens ?? 0) + (outputTokens ?? 0)
    : undefined
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(uCr !== undefined ? { cacheReadTokens: uCr } : {}),
    ...(uCw !== undefined ? { cacheWriteTokens: uCw } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

function readErrorInfo(raw: unknown): { message: string; code?: string } | undefined {
  if (typeof raw === 'string' && raw !== '') return { message: raw }
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  const message = readString(rec.message) ?? readString(rec.reason) ?? readString(rec.code)
  if (message === undefined || message === '') return undefined
  const code = readString(rec.code)
  return { message, ...(code !== undefined && code !== '' ? { code } : {}) }
}

function readTurnEnd(data: Record<string, unknown>): {
  reason?: string
  error?: { message: string; code?: string }
} {
  const reasonObj = typeof data.reason === 'object' && data.reason !== null
    ? data.reason as Record<string, unknown>
    : undefined
  const reason = readString(data.reason) ?? readString(reasonObj?.kind)
  const error = readErrorInfo(reasonObj?.error)
  return {
    ...(reason !== undefined ? { reason } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

function readTodos(raw: unknown): RemoteSessionTodo[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const todos: RemoteSessionTodo[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const content = readString(rec.content)
    const status = readString(rec.status)
    if (content === undefined || content === '') continue
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') continue
    todos.push({ content, status })
  }
  return todos
}

function findNestedCall(call: RemoteSessionToolCall, callId: string): RemoteSessionToolCall | undefined {
  if (call.callId === callId) return call
  for (const child of call.subCalls ?? []) {
    const found = findNestedCall(child, callId)
    if (found !== undefined) return found
  }
  return undefined
}

function readContextInfo(source: Record<string, unknown>, kind: string): RemoteSessionContextInfo {
  const changes: RemoteSessionContextChange[] = []
  if (Array.isArray(source.changes)) {
    for (const entry of source.changes) {
      if (typeof entry !== 'object' || entry === null) continue
      const record = entry as Record<string, unknown>
      const path = readString(record.path)
      if (path === undefined || path === '') continue
      const action = nonEmptyString(record.action)
      changes.push({ path, ...(action !== undefined ? { action } : {}) })
    }
  }
  const labels: string[] = []
  if (Array.isArray(source.references)) {
    for (const entry of source.references) {
      if (typeof entry !== 'object' || entry === null) continue
      const label = readString((entry as Record<string, unknown>).label)
      if (label !== undefined && label !== '' && !labels.includes(label)) labels.push(label)
    }
  }
  const name = nonEmptyString(source.name)
  const form = nonEmptyString(source.form)
  const summary = nonEmptyString(source.summary)
  const senderSessionId = nonEmptyString(source.senderSessionId) ?? nonEmptyString(source.senderId)
  const senderName = nonEmptyString(source.senderName) ?? nonEmptyString(source.label)
  const stopReason = nonEmptyString(source.stopReason)
  const provider = nonEmptyString(source.provider)
  return {
    kind,
    ...(form !== undefined ? { form } : {}),
    ...(source.baseline === true ? { baseline: true } : {}),
    ...(changes.length > 0 ? { changes } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(senderSessionId !== undefined ? { senderSessionId } : {}),
    ...(senderName !== undefined ? { senderName } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(provider !== undefined ? { provider } : {}),
  }
}

const TRIGGER_SOURCE_KINDS = new Set([
  'agent-message',
  'team-message',
  'subagent-settled',
  'goal',
  'schedule',
  'webhook',
  'tool-jobs',
  'cordis-host-runner',
])

interface ParserScalars {
  sessionId: string | undefined
  cwd: string | undefined
  workingDirectory: string | null
  workingDirectoryHost: { id: string; cwd: string } | null
  title: string | undefined
  model: string | undefined
  provider: string | undefined
  reasoningEffort: string | undefined
  permissionMode: RemotePermissionPreset | undefined
  agentPreset: string | undefined
  openTurn: boolean
  latestEventSeq: number | null
  turns: number
  steps: number
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  lastContextTokens: number | undefined
  currentTurnStartTime: number | undefined
  currentTurnNo: number | undefined
  currentTurnOutputTokens: number
  lastDurationMs: number | undefined
  lastOutputTokens: number | undefined
  contextWindow: number | undefined
  llmMs: number
  toolMs: number
  decodeMs: number
  decodeTokens: number
  hasCompaction: boolean
  todos: RemoteSessionTodo[] | undefined
}

interface ToolCallUndo {
  target: RemoteSessionToolCall
  fields: Record<string, unknown>
  subCalls: RemoteSessionToolCall[] | undefined
  children: ToolCallUndo[] | undefined
}

interface ItemUndo {
  target: RemoteSessionItem
  fields: Record<string, unknown>
  toolCalls: RemoteSessionToolCall[] | undefined
  toolCallUndo: ToolCallUndo[] | undefined
}

interface SpeculativeUndo {
  scalars: ParserScalars
  itemsLen: number
  untaggedRetries: RemoteSessionItem[]
  mapUndo: Array<() => void>
  itemUndo: ItemUndo[]
  savedItems: Set<RemoteSessionItem>
}

interface ParserState {
  maxToolChars: number
  maxTextChars: number
  trackSnapshots: boolean
  scalars: ParserScalars
  items: RemoteSessionItem[]
  toolIndex: Map<string, RemoteSessionToolCall>
  toolOwner: Map<string, RemoteSessionItem>
  turnMap: Map<number, RemoteSessionTurn>
  stepStartTimes: Map<string, number>
  toolStartTimes: Map<string, number>
  retryItems: Map<string, RemoteSessionItem>
  commandItems: Map<string, RemoteSessionItem>
  pendingRetriesByTurn: Map<number, RemoteSessionItem[]>
  untaggedRetries: RemoteSessionItem[]
  publishedItems: RemoteSessionItem[]
  itemPositions: Map<RemoteSessionItem, number>
  indexedCount: number
  dirtyIndices: Set<number>
  undo: SpeculativeUndo | null
}

const createParserState = (options: ParseSessionOptions, trackSnapshots: boolean): ParserState => ({
  maxToolChars: options.maxToolChars ?? DEFAULT_MAX_TOOL_CHARS,
  maxTextChars: options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS,
  trackSnapshots,
  scalars: {
    sessionId: undefined,
    cwd: undefined,
    workingDirectory: null,
    workingDirectoryHost: null,
    title: undefined,
    model: undefined,
    provider: undefined,
    reasoningEffort: undefined,
    permissionMode: undefined,
    agentPreset: undefined,
    openTurn: false,
    latestEventSeq: null,
    turns: 0,
    steps: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    lastContextTokens: undefined,
    currentTurnStartTime: undefined,
    currentTurnNo: undefined,
    currentTurnOutputTokens: 0,
    lastDurationMs: undefined,
    lastOutputTokens: undefined,
    contextWindow: undefined,
    llmMs: 0,
    toolMs: 0,
    decodeMs: 0,
    decodeTokens: 0,
    hasCompaction: false,
    todos: undefined,
  },
  items: [],
  toolIndex: new Map(),
  toolOwner: new Map(),
  turnMap: new Map(),
  stepStartTimes: new Map(),
  toolStartTimes: new Map(),
  retryItems: new Map(),
  commandItems: new Map(),
  pendingRetriesByTurn: new Map(),
  untaggedRetries: [],
  publishedItems: [],
  itemPositions: new Map(),
  indexedCount: 0,
  dirtyIndices: new Set(),
  undo: null,
})

const mapSet = <K, V>(s: ParserState, map: Map<K, V>, key: K, value: V): void => {
  const u = s.undo
  if (u !== null) {
    if (map.has(key)) {
      const prev = map.get(key) as V
      u.mapUndo.push(() => { map.set(key, prev) })
    } else {
      u.mapUndo.push(() => { map.delete(key) })
    }
  }
  map.set(key, value)
}

const mapDelete = <K, V>(s: ParserState, map: Map<K, V>, key: K): void => {
  const u = s.undo
  if (u !== null && map.has(key)) {
    const prev = map.get(key) as V
    u.mapUndo.push(() => { map.set(key, prev) })
  }
  map.delete(key)
}

const cloneToolCallSnapshot = (tc: RemoteSessionToolCall): RemoteSessionToolCall => ({
  ...tc,
  ...(tc.subCalls !== undefined ? { subCalls: tc.subCalls.map(cloneToolCallSnapshot) } : {}),
})

const cloneItemSnapshot = (item: RemoteSessionItem): RemoteSessionItem => ({
  ...item,
  ...(item.toolCalls !== undefined ? { toolCalls: item.toolCalls.map(cloneToolCallSnapshot) } : {}),
})

const saveToolCallUndo = (tc: RemoteSessionToolCall): ToolCallUndo => {
  const { subCalls, ...fields } = tc
  return {
    target: tc,
    fields,
    subCalls,
    children: subCalls?.map(saveToolCallUndo),
  }
}

const restoreToolCallUndo = (u: ToolCallUndo): void => {
  const t = u.target
  for (const k of Object.keys(t)) {
    if (k !== 'subCalls' && !Object.prototype.hasOwnProperty.call(u.fields, k)) {
      delete (t as unknown as Record<string, unknown>)[k]
    }
  }
  Object.assign(t, u.fields)
  if (u.subCalls === undefined) {
    delete t.subCalls
  } else {
    u.subCalls.length = u.children?.length ?? 0
    const children = u.children ?? []
    for (let i = 0; i < children.length; i += 1) {
      const c = children[i]!
      u.subCalls[i] = c.target
      restoreToolCallUndo(c)
    }
    t.subCalls = u.subCalls
  }
}

const saveItemUndo = (item: RemoteSessionItem): ItemUndo => {
  const { toolCalls, ...fields } = item
  return {
    target: item,
    fields,
    toolCalls,
    toolCallUndo: toolCalls?.map(saveToolCallUndo),
  }
}

const restoreItemUndo = (u: ItemUndo): void => {
  const item = u.target
  for (const k of Object.keys(item)) {
    if (k !== 'toolCalls' && !Object.prototype.hasOwnProperty.call(u.fields, k)) {
      delete (item as unknown as Record<string, unknown>)[k]
    }
  }
  Object.assign(item, u.fields)
  if (u.toolCalls === undefined) {
    delete item.toolCalls
  } else {
    item.toolCalls = u.toolCalls
    const toolCallUndo = u.toolCallUndo ?? []
    u.toolCalls.length = toolCallUndo.length
    for (let i = 0; i < toolCallUndo.length; i += 1) {
      const c = toolCallUndo[i]!
      u.toolCalls[i] = c.target
      restoreToolCallUndo(c)
    }
  }
}

const markDirty = (s: ParserState, item: RemoteSessionItem | undefined): void => {
  if (!s.trackSnapshots || item === undefined) return
  const u = s.undo
  if (u !== null && !u.savedItems.has(item)) {
    u.savedItems.add(item)
    u.itemUndo.push(saveItemUndo(item))
  }
  while (s.indexedCount < s.items.length) {
    s.itemPositions.set(s.items[s.indexedCount]!, s.indexedCount)
    s.indexedCount += 1
  }
  const idx = s.itemPositions.get(item)
  if (idx !== undefined) s.dirtyIndices.add(idx)
}

const rollbackSpeculative = (s: ParserState, u: SpeculativeUndo): void => {
  Object.assign(s.scalars, u.scalars)
  s.items.length = u.itemsLen
  s.untaggedRetries.length = 0
  for (let i = 0; i < u.untaggedRetries.length; i += 1) {
    s.untaggedRetries.push(u.untaggedRetries[i]!)
  }
  for (let i = u.mapUndo.length - 1; i >= 0; i -= 1) u.mapUndo[i]!()
  for (let i = 0; i < u.itemUndo.length; i += 1) restoreItemUndo(u.itemUndo[i]!)
}

function feedSessionChunk(s: ParserState, chunk: string): void {
  const sc = s.scalars
  const maxToolChars = s.maxToolChars
  const maxTextChars = s.maxTextChars
  const {
    items,
    toolIndex,
    toolOwner,
    turnMap,
    stepStartTimes,
    toolStartTimes,
    retryItems,
    commandItems,
    pendingRetriesByTurn,
    untaggedRetries,
  } = s
  const ensureTurn = (turnNo: number): RemoteSessionTurn => {
    const prev = turnMap.get(turnNo)
    const entry: RemoteSessionTurn = prev === undefined ? { turn: turnNo } : { ...prev }
    mapSet(s, turnMap, turnNo, entry)
    return entry
  }
  const bumpItemSeq = (owner: RemoteSessionItem | undefined, eventSeq: number | undefined): void => {
    if (owner === undefined || eventSeq === undefined) return
    markDirty(s, owner)
    const prev = owner.updatedSeq ?? owner.seq
    if (eventSeq > prev) owner.updatedSeq = eventSeq
  }

  const lines = chunk.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]?.trim()
    if (rawLine === undefined || rawLine === '') continue
    let entry: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawLine)
      if (typeof parsed !== 'object' || parsed === null) continue
      entry = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const type = readString(entry.type)
    if (type === undefined) continue

    if (type === 'session') {
      sc.sessionId = readString(entry.id) ?? sc.sessionId
      sc.cwd = readString(entry.cwd) ?? sc.cwd
      sc.workingDirectory = readString(entry.cwd) ?? null
      continue
    }

    const seq = readNumber(entry.seq)
    if (seq !== undefined) {
      sc.latestEventSeq = sc.latestEventSeq === null ? seq : Math.max(sc.latestEventSeq, seq)
    }
    const time = readNumber(entry.time) ?? 0
    const data = (typeof entry.data === 'object' && entry.data !== null
      ? entry.data
      : {}) as Record<string, unknown>

    if (type === 'session/title') {
      const t = readString(data.title)?.trim()
      if (t !== undefined && t !== '') sc.title = t
      continue
    }

    if (type === 'workspace-root/change') {
      const nextCwd = readString(data.cwd) ?? readString(data.path)
      if (nextCwd !== undefined && nextCwd !== '') {
        sc.cwd = nextCwd
        sc.workingDirectory = nextCwd
      }
      const host = typeof data.host === 'object' && data.host !== null
        ? data.host as Record<string, unknown>
        : undefined
      const hostId = host === undefined ? undefined : readString(host.id)
      const hostCwd = host === undefined ? undefined : readString(host.cwd)
      sc.workingDirectoryHost = hostId !== undefined && hostId !== '' && hostCwd !== undefined && hostCwd !== ''
        ? { id: hostId, cwd: hostCwd }
        : null
      continue
    }

    if (type === 'working-directory/change') {
      const nextCwd = readString(data.cwd) ?? readString(data.path)
      if (nextCwd !== undefined && nextCwd !== '') sc.cwd = nextCwd
      continue
    }

    if (type === 'model/selection') {
      sc.model = readString(data.model) ?? sc.model
      sc.provider = readString(data.provider) ?? sc.provider
      sc.reasoningEffort = readString(data.reasoningEffort) ?? sc.reasoningEffort
      continue
    }

    if (type === 'request/context') {
      sc.contextWindow = readNumber(data.contextWindow) ?? sc.contextWindow
      continue
    }

    if (type === 'request/header') {
      const header = typeof data.header === 'object' && data.header !== null
        ? data.header as Record<string, unknown>
        : undefined
      const config = typeof header?.config === 'object' && header.config !== null
        ? header.config as Record<string, unknown>
        : undefined
      if (config !== undefined) {
        sc.model = readString(config.model) ?? sc.model
        sc.provider = readString(config.provider) ?? sc.provider
        sc.reasoningEffort = readString(config.reasoningEffort) ?? sc.reasoningEffort
      }
      continue
    }

    if (type === 'permission/preset' || type === 'sandbox/mode') {
      const preset = readString(data.preset) ?? readString(data.mode) ?? readString(data.value)
      if (preset === 'workspace-write' || preset === 'danger-full-access' || preset === 'read-only') {
        sc.permissionMode = preset
      }
      continue
    }

    if (type === 'agent-preset/selected') {
      const direct = readString(data.agentPreset)
      const carried = readString(data.dshSshPreset)
      const preset = direct !== undefined && direct !== '' ? direct : carried
      if (preset !== undefined && preset !== '') sc.agentPreset = preset
      continue
    }

    if (type === 'turn/start') {
      sc.openTurn = true
      sc.turns += 1
      sc.currentTurnStartTime = time > 0 ? time : undefined
      sc.currentTurnOutputTokens = 0
      const turnNo = readNumber(data.turn) ?? sc.turns
      sc.currentTurnNo = turnNo
      const entry = ensureTurn(turnNo)
      if (time > 0) entry.startedAt = time
      continue
    }

    if (type === 'step/start') {
      sc.steps += 1
      const turnNo = readNumber(data.turn)
      const stepNo = readNumber(data.step)
      if (turnNo !== undefined && stepNo !== undefined && time > 0) {
        mapSet(s, stepStartTimes, `${turnNo}:${stepNo}`, time)
      }
      continue
    }

    if (type === 'turn/end') {
      sc.openTurn = false
      if (sc.currentTurnStartTime !== undefined && time >= sc.currentTurnStartTime) {
        sc.lastDurationMs = Math.max(1, time - sc.currentTurnStartTime)
        if (sc.currentTurnOutputTokens > 0) sc.lastOutputTokens = sc.currentTurnOutputTokens
      }
      const turnNo = readNumber(data.turn) ?? sc.turns
      if (sc.currentTurnNo === turnNo) sc.currentTurnNo = undefined
      const entry = ensureTurn(turnNo)
      if (time > 0) entry.endedAt = time
      const ended = readTurnEnd(data)
      if (ended.reason !== undefined) entry.reason = ended.reason
      if (ended.error !== undefined) entry.error = ended.error
      const cancelScheduledRetry = (item: RemoteSessionItem): void => {
        markDirty(s, item)
        if (item.retry?.state !== 'scheduled') return
        item.retry = { ...item.retry, state: 'cancelled' }
        bumpItemSeq(item, seq)
      }
      const turnRetries = pendingRetriesByTurn.get(turnNo)
      if (turnRetries !== undefined) {
        mapDelete(s, pendingRetriesByTurn, turnNo)
        for (const item of turnRetries) cancelScheduledRetry(item)
      }
      if (untaggedRetries.length > 0) {
        for (const item of untaggedRetries.splice(0)) cancelScheduledRetry(item)
      }
      if (ended.reason === 'error') {
        items.push({
          seq: seq ?? items.length,
          time,
          kind: 'turn-error',
          turn: turnNo,
          text: '',
          ...(ended.error !== undefined ? { error: ended.error } : {}),
        })
      } else if (ended.reason === 'max-tokens') {
        items.push({
          seq: seq ?? items.length,
          time,
          kind: 'turn-max-tokens',
          turn: turnNo,
          text: '',
        })
      }
      continue
    }

    if (type === 'user/message') {
      const source = (typeof data.source === 'object' && data.source !== null
        ? data.source
        : {}) as Record<string, unknown>
      const sourceKind = readString(source.kind)
      const extracted = extractTextParts(data.content ?? (data.message as Record<string, unknown> | undefined)?.content, seq)
      const bounded = truncateText(extracted.text, maxTextChars)
      if (bounded.text === '' && extracted.images.length === 0) continue
      if (sourceKind === 'compact-checkpoint') {
        if (!sc.hasCompaction) {
          sc.hasCompaction = true
          items.push({
            seq: seq ?? items.length,
            time,
            kind: 'compaction',
            text: bounded.text,
            ...(bounded.truncated ? { truncated: true, totalBytes: bounded.totalBytes } : {}),
          })
        }
        continue
      }
      const context = sourceKind === undefined || sourceKind === 'user'
        ? undefined
        : readContextInfo(source, sourceKind)
      if (sourceKind !== undefined && TRIGGER_SOURCE_KINDS.has(sourceKind)) {
        items.push({
          seq: seq ?? items.length,
          time,
          kind: 'trigger',
          text: bounded.text,
          sourceKind,
          ...(sc.currentTurnNo !== undefined ? { turn: sc.currentTurnNo } : {}),
          ...(context !== undefined ? { context } : {}),
          ...(extracted.images.length > 0 ? { images: extracted.images } : {}),
          ...(bounded.truncated ? { truncated: true, totalBytes: bounded.totalBytes } : {}),
        })
        continue
      }
      if (context !== undefined) {
        items.push({
          seq: seq ?? items.length,
          time,
          kind: 'context',
          text: bounded.text,
          sourceKind,
          ...(sc.currentTurnNo !== undefined ? { turn: sc.currentTurnNo } : {}),
          context,
          ...(extracted.images.length > 0 ? { images: extracted.images } : {}),
          ...(bounded.truncated ? { truncated: true, totalBytes: bounded.totalBytes } : {}),
        })
        continue
      }
      items.push({
        seq: seq ?? items.length,
        time,
        kind: 'user',
        text: bounded.text,
        ...(sc.currentTurnNo !== undefined ? { turn: sc.currentTurnNo } : {}),
        ...(sourceKind !== undefined ? { sourceKind } : {}),
        ...(extracted.images.length > 0 ? { images: extracted.images } : {}),
        ...(bounded.truncated ? { truncated: true, totalBytes: bounded.totalBytes } : {}),
      })
      continue
    }

    if (type === 'assistant/message') {
      const msg = (typeof data.message === 'object' && data.message !== null
        ? data.message
        : data) as Record<string, unknown>
      const extracted = extractTextParts(msg.content, seq)
      const reasoning = extracted.reasoning !== ''
        ? extracted.reasoning
        : (readString(msg.reasoning) ?? readString(msg.reasoning_content) ?? '')
      const boundedText = truncateText(extracted.text, maxTextChars)
      const boundedReasoning = reasoning !== '' ? truncateText(reasoning, maxTextChars).text : undefined
      const boundedTools: RemoteSessionToolCall[] = extracted.toolCalls.map(tc => {
        const argBound = tc.arguments !== undefined ? truncateText(tc.arguments, maxToolChars) : undefined
        const call: RemoteSessionToolCall = {
          callId: tc.callId,
          name: tc.name,
          time,
          ...(readNumber(data.step) !== undefined ? { step: readNumber(data.step) } : {}),
          done: false,
          ...(argBound !== undefined ? { arguments: argBound.text } : {}),
        }
        if (call.callId !== '') mapSet(s, toolIndex, call.callId, call)
        return call
      })

      const turn = readNumber(data.turn)
      const step = readNumber(data.step)
      const usage = extractUsage(data.usage)
      const rawUsage = typeof data.usage === 'object' && data.usage !== null
        ? data.usage as Record<string, unknown>
        : undefined
      if (rawUsage !== undefined) {
        const uCacheRead = readNumber(rawUsage.cacheReadTokens) ?? readNumber(rawUsage.cachedInputTokens) ?? 0
        const uCacheWrite = readNumber(rawUsage.cacheWriteTokens) ?? 0
        const rawTotalIn = readNumber(rawUsage.inputTokens) ?? readNumber(rawUsage.prompt_tokens)
        const uIn = readNumber(rawUsage.uncachedInputTokens)
          ?? (rawTotalIn !== undefined ? Math.max(0, rawTotalIn - uCacheRead - uCacheWrite) : 0)
        const uOut = readNumber(rawUsage.outputTokens) ?? readNumber(rawUsage.completion_tokens) ?? 0
        sc.uncachedInputTokens += uIn
        sc.outputTokens += uOut
        sc.cacheReadTokens += uCacheRead
        sc.cacheWriteTokens += uCacheWrite
        sc.currentTurnOutputTokens += uOut
        const ctxCandidate = rawTotalIn ?? (uIn + uCacheRead + uCacheWrite)
        if (ctxCandidate > 0) sc.lastContextTokens = ctxCandidate
      }
      const msgModel = readString(msg.model) ?? sc.model
      const msgProvider = readString(msg.provider) ?? sc.provider
      if (turn !== undefined && step !== undefined) {
        const stepStart = stepStartTimes.get(`${turn}:${step}`)
        if (stepStart !== undefined && time >= stepStart) {
          const elapsed = Math.max(0, time - stepStart)
          sc.llmMs += elapsed
          sc.decodeMs += elapsed
          sc.decodeTokens += usage?.outputTokens ?? 0
        }
      }

      if (boundedText.text === '' && boundedReasoning === undefined && boundedTools.length === 0 && extracted.images.length === 0) {
        continue
      }

      const assistantItem: RemoteSessionItem = {
        seq: seq ?? items.length,
        time,
        kind: 'assistant',
        ...(turn !== undefined ? { turn } : {}),
        ...(step !== undefined ? { step } : {}),
        text: boundedText.text,
        ...(extracted.images.length > 0 ? { images: extracted.images } : {}),
        ...(boundedReasoning !== undefined ? { reasoning: boundedReasoning } : {}),
        ...(boundedTools.length > 0 ? { toolCalls: boundedTools } : {}),
        ...(msgModel !== undefined ? { model: msgModel } : {}),
        ...(msgProvider !== undefined ? { provider: msgProvider } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(data.interrupted === true ? { interrupted: true } : {}),
        ...(boundedText.truncated ? { truncated: true, totalBytes: boundedText.totalBytes } : {}),
      }
      items.push(assistantItem)
      for (const call of boundedTools) {
        if (call.callId !== '') mapSet(s, toolOwner, call.callId, assistantItem)
      }
      continue
    }

    if (type === 'tool/call') {
      const callId = readString(data.callId) ?? ''
      const name = readString(data.name) ?? 'tool'
      const args = stringifyArguments(data.arguments)
      const argBound = args !== undefined ? truncateText(args, maxToolChars) : undefined
      if (callId !== '' && toolIndex.has(callId)) {
        markDirty(s, toolOwner.get(callId))
        const existing = toolIndex.get(callId)!
        let changed = false
        if (time > 0 && existing.time !== time) { existing.time = time; changed = true }
        const step = readNumber(data.step)
        if (existing.step === undefined && step !== undefined) { existing.step = step; changed = true }
        if (!toolStartTimes.has(callId) && time > 0) mapSet(s, toolStartTimes, callId, time)
        if (existing.arguments === undefined && argBound !== undefined) {
          existing.arguments = argBound.text
          changed = true
        }
        if (changed) bumpItemSeq(toolOwner.get(callId), seq)
        continue
      }
      const call: RemoteSessionToolCall = {
        callId: callId !== '' ? callId : `call-${seq ?? items.length}`,
        name,
        ...(time > 0 ? { time } : {}),
        ...(readNumber(data.step) !== undefined ? { step: readNumber(data.step) } : {}),
        done: false,
        ...(argBound !== undefined ? { arguments: argBound.text } : {}),
      }
      if (call.callId !== '') {
        mapSet(s, toolIndex, call.callId, call)
        if (time > 0) mapSet(s, toolStartTimes, call.callId, time)
      }
      const prev = items[items.length - 1]
      const turn = readNumber(data.turn)
      if (prev !== undefined && prev.kind === 'assistant' && (turn === undefined || prev.turn === turn)) {
        markDirty(s, prev)
        if (prev.toolCalls === undefined) prev.toolCalls = [call]
        else prev.toolCalls.push(call)
        if (call.callId !== '') mapSet(s, toolOwner, call.callId, prev)
        bumpItemSeq(prev, seq)
      } else {
        const toolItem: RemoteSessionItem = {
          seq: seq ?? items.length,
          time,
          kind: 'assistant',
          ...((turn ?? sc.currentTurnNo) !== undefined ? { turn: turn ?? sc.currentTurnNo } : {}),
          text: '',
          toolCalls: [call],
        }
        items.push(toolItem)
        if (call.callId !== '') mapSet(s, toolOwner, call.callId, toolItem)
      }
      continue
    }

    if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      const rootId = readString(data.rootCallId) ?? ''
      const parentId = readString(data.parentCallId) ?? rootId
      const subId = readString(data.subCallId) ?? ''
      const root = rootId !== '' ? toolIndex.get(rootId) : undefined
      if (root === undefined) continue
      markDirty(s, toolOwner.get(rootId))
      const parent = parentId === rootId || parentId === ''
        ? root
        : findNestedCall(root, parentId)
      if (parent === undefined) continue
      const subIdFinal = subId !== '' ? subId : `sub-${seq ?? items.length}`
      const name = readString(data.name) ?? 'tool'
      const args = stringifyArguments(data.arguments)
      const argBound = args !== undefined ? truncateText(args, maxToolChars) : undefined
      parent.subCalls = parent.subCalls ?? []
      let sub = parent.subCalls.find(call => call.callId === subIdFinal)
      if (sub === undefined) {
        sub = {
          callId: subIdFinal,
          name,
          ...(time > 0 ? { time } : {}),
          done: false,
          ...(argBound !== undefined ? { arguments: argBound.text } : {}),
        }
        parent.subCalls.push(sub)
      }
      if (type === 'tool/ptc-dispatch') {
        const extracted = extractTextParts(data.content, seq)
        const errText = readString(data.error) ?? (typeof data.error === 'object' && data.error !== null
          ? readString((data.error as Record<string, unknown>).message)
          : undefined)
        const raw = extracted.text !== '' ? extracted.text : (errText ?? '')
        const bounded = truncateText(raw, maxToolChars)
        sub.output = bounded.text
        sub.outputTruncated = bounded.truncated
        sub.outputTotalBytes = bounded.totalBytes
        if (extracted.images.length > 0) sub.images = extracted.images
        if (data.isError === true || errText !== undefined) sub.isError = true
        if (errText !== undefined) sub.error = errText
        sub.done = true
      }
      bumpItemSeq(toolOwner.get(rootId), seq)
      continue
    }

    if (type === 'tool/result') {
      const msg = (typeof data.message === 'object' && data.message !== null
        ? data.message
        : {}) as Record<string, unknown>
      const src = (typeof msg.source === 'object' && msg.source !== null
        ? msg.source
        : {}) as Record<string, unknown>
      const callId = readString(msg.toolCallId) ?? readString(src.callId) ?? readString(data.callId) ?? ''
      const extracted = extractTextParts(msg.content, seq)
      const errText = readString(data.error) ?? (typeof data.error === 'object' && data.error !== null
        ? readString((data.error as Record<string, unknown>).message)
        : undefined)
      const outputRaw = extracted.text !== '' ? extracted.text : (errText ?? '')
      const bounded = truncateText(outputRaw, maxToolChars)
      const isError = Boolean(msg.isError) || errText !== undefined

      if (callId !== '' && toolIndex.has(callId)) {
        markDirty(s, toolOwner.get(callId))
        const target = toolIndex.get(callId)!
        target.done = true
        target.output = bounded.text
        target.outputTruncated = bounded.truncated
        target.outputTotalBytes = bounded.totalBytes
        if (extracted.images.length > 0) target.images = extracted.images
        if (isError) target.isError = true
        if (errText !== undefined) target.error = errText
        const startTime = toolStartTimes.get(callId)
        if (startTime !== undefined && time >= startTime) sc.toolMs += Math.max(0, time - startTime)
        bumpItemSeq(toolOwner.get(callId), seq)
      }
      continue
    }

    if (type === 'todo/write') {
      sc.todos = readTodos(data.todos) ?? []
      continue
    }

    if (type === 'llm/retry') {
      const retryId = readString(data.retryId) ?? ''
      const failure = (typeof data.failure === 'object' && data.failure !== null
        ? data.failure as Record<string, unknown>
        : {}) as Record<string, unknown>
      const retry: RemoteSessionRetryInfo = {
        retryId,
        retry: readNumber(data.retry) ?? 1,
        ...(readNumber(data.maxRetries) !== undefined ? { maxRetries: readNumber(data.maxRetries) } : {}),
        delayMs: readNumber(data.delayMs) ?? 0,
        message: readString(failure.message) ?? readString(failure.reason) ?? 'request failed',
        ...(readString(failure.code) !== undefined ? { code: readString(failure.code) } : {}),
        state: 'scheduled',
        ...(readString(data.provider) !== undefined ? { provider: readString(data.provider) } : {}),
      }
      const turn = readNumber(data.turn)
      const item: RemoteSessionItem = {
        seq: seq ?? items.length,
        time,
        kind: 'retry',
        ...(turn !== undefined ? { turn } : {}),
        ...(readNumber(data.step) !== undefined ? { step: readNumber(data.step) } : {}),
        text: '',
        retry,
      }
      items.push(item)
      if (retryId !== '') mapSet(s, retryItems, retryId, item)
      if (turn !== undefined) {
        const pending = pendingRetriesByTurn.get(turn)
        if (pending === undefined) mapSet(s, pendingRetriesByTurn, turn, [item])
        else {
          if (s.undo !== null) {
            const prevLen = pending.length
            s.undo.mapUndo.push(() => { pending.length = prevLen })
          }
          pending.push(item)
        }
      } else {
        untaggedRetries.push(item)
      }
      continue
    }

    if (type === 'llm/retry-started') {
      const retryId = readString(data.retryId) ?? ''
      const item = retryId !== '' ? retryItems.get(retryId) : undefined
      if (item?.retry !== undefined) {
        markDirty(s, item)
        item.retry = { ...item.retry, state: 'started' }
        bumpItemSeq(item, seq)
      }
      continue
    }

    if (type === 'command/run') {
      const commandId = readString(data.commandId) ?? ''
      const name = readString(data.name) ?? 'command'
      const args = readString(data.args)
      const turn = readNumber(data.turn)
      const item: RemoteSessionItem = {
        seq: seq ?? items.length,
        time,
        kind: 'command',
        ...(turn !== undefined ? { turn } : {}),
        text: '',
        command: { commandId, name, ...(args !== undefined ? { args } : {}), status: 'running' },
      }
      items.push(item)
      if (commandId !== '') mapSet(s, commandItems, commandId, item)
      continue
    }

    if (type === 'command/done') {
      const commandId = readString(data.commandId) ?? ''
      const item = commandId !== '' ? commandItems.get(commandId) : undefined
      if (item?.command !== undefined) {
        markDirty(s, item)
        const output = readString(data.text)
        item.command = {
          ...item.command,
          status: readString(data.kind) === 'error' ? 'error' : 'success',
          ...(output !== undefined ? { output } : {}),
        }
        bumpItemSeq(item, seq)
      }
      continue
    }

    if (type === 'compaction/summary') {
      const extracted = extractTextParts(data.summary)
      const bounded = truncateText(extracted.text, maxTextChars)
      if (bounded.text !== '') {
        sc.hasCompaction = true
        items.push({
          seq: seq ?? items.length,
          time,
          kind: 'compaction',
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true, totalBytes: bounded.totalBytes } : {}),
        })
      }
    }
  }
}

const buildSessionResult = (s: ParserState, speculative: boolean): ParsedSessionLog => {
  const sc = s.scalars
  const items = s.items
  const effectiveTurns = sc.turns > 0 ? sc.turns : items.filter(i => i.kind === 'user').length
  const effectiveSteps = sc.steps > 0 ? sc.steps : items.filter(i => i.kind === 'assistant').length
  const stats: RemoteSessionStats | undefined = (
    effectiveTurns > 0 || effectiveSteps > 0 || sc.uncachedInputTokens > 0 || sc.outputTokens > 0 || sc.cacheReadTokens > 0
  )
    ? {
        turns: effectiveTurns,
        steps: effectiveSteps,
        uncachedInputTokens: sc.uncachedInputTokens,
        outputTokens: sc.outputTokens,
        cacheReadTokens: sc.cacheReadTokens,
        cacheWriteTokens: sc.cacheWriteTokens,
        ...(sc.lastContextTokens !== undefined ? { contextTokens: sc.lastContextTokens } : {}),
        ...(sc.lastDurationMs !== undefined ? { lastDurationMs: sc.lastDurationMs } : {}),
        ...(sc.lastOutputTokens !== undefined ? { lastOutputTokens: sc.lastOutputTokens } : {}),
        ...(sc.llmMs > 0 ? { llmMs: sc.llmMs } : {}),
        ...(sc.toolMs > 0 ? { toolMs: sc.toolMs } : {}),
        ...(sc.decodeMs > 0 ? { decodeMs: sc.decodeMs } : {}),
        ...(sc.decodeTokens > 0 ? { decodeTokens: sc.decodeTokens } : {}),
      }
    : undefined

  let outItems = items
  if (s.trackSnapshots) {
    if (speculative) {
      outItems = s.publishedItems.slice(0, items.length)
      for (const idx of s.dirtyIndices) {
        if (idx < outItems.length) outItems[idx] = cloneItemSnapshot(items[idx]!)
      }
      for (let i = outItems.length; i < items.length; i += 1) {
        outItems.push(cloneItemSnapshot(items[i]!))
      }
    } else {
      const published = s.publishedItems
      for (const idx of s.dirtyIndices) {
        if (idx < published.length) published[idx] = cloneItemSnapshot(items[idx]!)
      }
      s.dirtyIndices.clear()
      for (let i = published.length; i < items.length; i += 1) {
        published.push(cloneItemSnapshot(items[i]!))
      }
      published.length = items.length
      outItems = published.slice()
    }
  }

  return {
    sessionId: sc.sessionId,
    cwd: sc.cwd,
    workingDirectory: sc.workingDirectory,
    workingDirectoryHost: sc.workingDirectoryHost,
    title: sc.title,
    model: sc.model,
    provider: sc.provider,
    ...(sc.reasoningEffort !== undefined ? { reasoningEffort: sc.reasoningEffort } : {}),
    ...(sc.permissionMode !== undefined ? { permissionMode: sc.permissionMode } : {}),
    ...(sc.agentPreset !== undefined ? { agentPreset: sc.agentPreset } : {}),
    ...(stats !== undefined ? { stats } : {}),
    turns: [...s.turnMap.values()].sort((a, b) => a.turn - b.turn),
    ...(sc.todos !== undefined ? { todos: sc.todos } : {}),
    ...(sc.contextWindow !== undefined ? { contextWindow: sc.contextWindow } : {}),
    running: sc.openTurn,
    items: outItems,
    latestEventSeq: sc.latestEventSeq,
  }
}

export function parseSessionJsonl(text: string, options: ParseSessionOptions = {}): ParsedSessionLog {
  const state = createParserState(options, false)
  feedSessionChunk(state, text)
  return buildSessionResult(state, false)
}

export interface SessionJsonlProjector {
  parse(text: string): ParsedSessionLog
  reset(): void
}

export function createSessionJsonlProjector(options: ParseSessionOptions = {}): SessionJsonlProjector {
  let state = createParserState(options, true)
  let lastText: string | null = null
  let committedEnd = 0

  const reset = (): void => {
    state = createParserState(options, true)
    lastText = null
    committedEnd = 0
  }

  const parse = (text: string): ParsedSessionLog => {
    // String.prototype.startsWith walks chars in CSA (~12ms on 16MB); slice + === uses native String::Equals memcmp.
    const canAppend = lastText !== null && text.length > lastText.length && text.slice(0, lastText.length) === lastText
    if (!canAppend) reset()

    const nextCommittedEnd = text.lastIndexOf('\n') + 1
    if (nextCommittedEnd > committedEnd) {
      feedSessionChunk(state, text.slice(committedEnd, nextCommittedEnd))
      committedEnd = nextCommittedEnd
    }
    lastText = text

    const tail = text.slice(committedEnd)
    if (tail.trim() === '') return buildSessionResult(state, false)

    const u: SpeculativeUndo = {
      scalars: { ...state.scalars },
      itemsLen: state.items.length,
      untaggedRetries: state.untaggedRetries.slice(),
      mapUndo: [],
      itemUndo: [],
      savedItems: new Set(),
    }
    state.undo = u
    let result: ParsedSessionLog
    try {
      feedSessionChunk(state, tail)
      result = buildSessionResult(state, true)
    } finally {
      rollbackSpeculative(state, u)
      state.undo = null
    }
    return result
  }

  return { parse, reset }
}

export function clampPageLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SESSION_PAGE_LIMIT
  return Math.max(1, Math.min(MAX_SESSION_PAGE_LIMIT, Math.trunc(limit)))
}

export function sliceSessionPage(parsed: ParsedSessionLog, options: SliceSessionOptions): RemoteSessionPage {
  const limit = clampPageLimit(options.limit)
  const all = parsed.items
  const totalItems = all.length

  const buildPage = (
    items: RemoteSessionItem[],
    earliestSeq: number | null,
    latestSeq: number | null,
    hasMoreBefore: boolean,
  ): RemoteSessionPage => ({
    alias: options.alias,
    sessionId: options.sessionId,
    cwd: parsed.cwd,
    workingDirectory: parsed.workingDirectory ?? null,
    workingDirectoryHost: parsed.workingDirectoryHost ?? null,
    title: parsed.title,
    fileVersion: options.fileVersion,
    unchanged: false,
    items,
    earliestSeq,
    latestSeq,
    hasMoreBefore,
    totalItems,
    running: parsed.running,
    model: parsed.model,
    provider: parsed.provider,
    ...(parsed.reasoningEffort !== undefined ? { reasoningEffort: parsed.reasoningEffort } : {}),
    ...(parsed.permissionMode !== undefined ? { permissionMode: parsed.permissionMode } : {}),
    ...(parsed.agentPreset !== undefined ? { agentPreset: parsed.agentPreset } : {}),
    ...(parsed.stats !== undefined ? { stats: parsed.stats } : {}),
    turns: parsed.turns,
    ...(parsed.todos !== undefined ? { todos: parsed.todos } : {}),
    ...(parsed.contextWindow !== undefined ? { contextWindow: parsed.contextWindow } : {}),
    transport: options.transport,
  })

  if (options.afterSeq !== undefined) {
    const afterSeq = options.afterSeq
    const delta = all.filter(item => (item.updatedSeq ?? item.seq) > afterSeq)
    const clipped = delta.length > limit ? delta.slice(delta.length - limit) : delta
    let latestSeq = parsed.latestEventSeq !== null ? Math.max(parsed.latestEventSeq, afterSeq) : afterSeq
    for (const item of clipped) {
      latestSeq = Math.max(latestSeq, item.updatedSeq ?? item.seq)
    }
    return buildPage(clipped, clipped.length > 0 ? clipped[0]!.seq : null, latestSeq, false)
  }

  let endExclusive = totalItems
  if (options.beforeSeq !== undefined) {
    const beforeSeq = options.beforeSeq
    endExclusive = 0
    while (endExclusive < totalItems && all[endExclusive]!.seq < beforeSeq) {
      endExclusive += 1
    }
  }
  const start = Math.max(0, endExclusive - limit)
  const windowItems = all.slice(start, endExclusive)
  let windowLatestSeq: number | null = null
  for (const item of windowItems) {
    const eff = item.updatedSeq ?? item.seq
    windowLatestSeq = windowLatestSeq === null ? eff : Math.max(windowLatestSeq, eff)
  }
  const latestSeq = options.beforeSeq !== undefined
    ? windowLatestSeq
    : (parsed.latestEventSeq !== null
        ? (windowLatestSeq !== null ? Math.max(parsed.latestEventSeq, windowLatestSeq) : parsed.latestEventSeq)
        : windowLatestSeq)

  return buildPage(windowItems, windowItems.length > 0 ? windowItems[0]!.seq : null, latestSeq, start > 0)
}

export function parseHeadlessEventLine(rawLine: string): DecodedHeadlessLine | undefined {
  const trimmed = rawLine.trim()
  if (trimmed === '') return undefined
  let obj: Record<string, unknown>
  try {
    const parsed = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    obj = parsed as Record<string, unknown>
  } catch {
    return undefined
  }

  const type = readString(obj.type)
  const sessionId = readString(obj.sessionId) ?? readString(obj.session_id)

  if (type === 'prompt_accepted') {
    return sessionId !== undefined ? { sessionId, accepted: true } : undefined
  }

  if (type === 'session' || type === 'start' || type === 'started') {
    return sessionId !== undefined
      ? { sessionId, event: { kind: 'session', sessionId } }
      : undefined
  }

  if (type === 'delta' || type === 'text_delta' || type === 'assistant_delta' || type === 'text') {
    const text = readString(obj.text) ?? readString(obj.delta) ?? ''
    const reasoning = readString(obj.reasoning) ?? readString(obj.thinking)
    if (text === '' && (reasoning === undefined || reasoning === '')) return sessionId ? { sessionId } : undefined
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      event: {
        kind: 'delta',
        text,
        ...(reasoning !== undefined ? { reasoning } : {}),
      },
    }
  }

  if (type === 'reasoning' || type === 'reasoning_delta' || type === 'thinking') {
    const reasoning = readString(obj.text) ?? readString(obj.delta) ?? readString(obj.reasoning) ?? ''
    if (reasoning === '') return undefined
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      event: { kind: 'delta', text: '', reasoning },
    }
  }

  if (type === 'assistant' || type === 'assistant_message') {
    const extracted = extractTextParts(obj.content ?? (obj.message as Record<string, unknown> | undefined)?.content)
    const text = extracted.text !== '' ? extracted.text : (readString(obj.text) ?? '')
    const reasoning = extracted.reasoning !== '' ? extracted.reasoning : readString(obj.reasoning)
    if (text === '' && (reasoning === undefined || reasoning === '')) return undefined
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      event: {
        kind: 'delta',
        text,
        ...(reasoning !== undefined ? { reasoning } : {}),
      },
    }
  }

  if (type === 'tool_call' || type === 'tool_start' || type === 'tool/call') {
    const toolObj = typeof obj.tool === 'object' && obj.tool !== null
      ? obj.tool as Record<string, unknown>
      : undefined
    const name = readString(obj.name) ?? readString(obj.tool) ?? readString(toolObj?.name) ?? 'tool'
    const callId = readString(obj.callId) ?? readString(obj.id)
    const args = stringifyArguments(obj.arguments !== undefined ? obj.arguments : obj.input)
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      event: {
        kind: 'tool_start',
        ...(callId !== undefined ? { callId } : {}),
        name,
        ...(args !== undefined ? { arguments: args } : {}),
      },
    }
  }

  if (type === 'tool_result' || type === 'tool_end' || type === 'tool/result') {
    const toolObj = typeof obj.tool === 'object' && obj.tool !== null
      ? obj.tool as Record<string, unknown>
      : undefined
    const name = readString(obj.name) ?? readString(obj.tool) ?? readString(toolObj?.name) ?? ''
    const callId = readString(obj.callId) ?? readString(obj.id)
    const errText = readString(obj.error) ?? (typeof obj.error === 'object' && obj.error !== null
      ? readString((obj.error as Record<string, unknown>).message)
      : undefined)
    const rawOutput = readString(obj.result)
      ?? readString(obj.output)
      ?? extractTextParts(obj.content).text
    const output = rawOutput !== '' ? rawOutput : (errText ?? '')
    const isError = readString(obj.status) === 'error' || Boolean(obj.isError) || obj.error !== undefined
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      event: {
        kind: 'tool_end',
        ...(callId !== undefined ? { callId } : {}),
        name,
        ...(output !== '' ? { output: output.slice(0, DEFAULT_MAX_TOOL_CHARS) } : {}),
        ...(isError ? { isError: true } : {}),
      },
    }
  }

  if (type === 'final') {
    const text = readString(obj.text) ?? ''
    if (obj.reason === null) {
      return {
        ...(sessionId !== undefined ? { sessionId } : {}),
        final: { ok: false, text, error: 'remote turn did not complete' },
      }
    }
    if (typeof obj.reason === 'string') {
      if (obj.reason === 'completed') {
        return {
          ...(sessionId !== undefined ? { sessionId } : {}),
          final: { ok: true, text },
        }
      }
      return {
        ...(sessionId !== undefined ? { sessionId } : {}),
        final: { ok: false, text, error: obj.reason },
      }
    }
    if (typeof obj.reason === 'object' && obj.reason !== undefined) {
      const reason = obj.reason as Record<string, unknown>
      const kind = readString(reason.kind)
      if (kind === 'completed') {
        return {
          ...(sessionId !== undefined ? { sessionId } : {}),
          final: { ok: true, text },
        }
      }
      const errObj = typeof reason.error === 'object' && reason.error !== null
        ? reason.error as Record<string, unknown>
        : undefined
      const error = readString(errObj?.message)
        ?? readString(reason.error)
        ?? readString(reason.message)
        ?? kind
        ?? 'remote turn did not complete'
      return {
        ...(sessionId !== undefined ? { sessionId } : {}),
        final: { ok: false, text, error },
      }
    }
    const errText = readString(obj.error)
    if (errText !== undefined) {
      return {
        ...(sessionId !== undefined ? { sessionId } : {}),
        final: { ok: false, text, error: errText },
      }
    }
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      final: { ok: true, text },
    }
  }

  if (type === 'error') {
    const error = readString(obj.message) ?? readString(obj.error) ?? 'remote headless run failed'
    return {
      ...(sessionId !== undefined ? { sessionId } : {}),
      final: { ok: false, error },
    }
  }

  return sessionId !== undefined ? { sessionId } : undefined
}
