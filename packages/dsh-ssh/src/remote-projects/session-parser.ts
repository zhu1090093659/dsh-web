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

export function parseSessionJsonl(text: string, options: ParseSessionOptions = {}): ParsedSessionLog {
  const maxToolChars = options.maxToolChars ?? DEFAULT_MAX_TOOL_CHARS
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS

  let sessionId: string | undefined
  let cwd: string | undefined
  let title: string | undefined
  let model: string | undefined
  let provider: string | undefined
  let reasoningEffort: string | undefined
  let permissionMode: RemotePermissionPreset | undefined
  let agentPreset: string | undefined
  let openTurn = false
  let latestEventSeq: number | null = null
  let turns = 0
  let steps = 0
  let uncachedInputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let lastContextTokens: number | undefined
  let currentTurnStartTime: number | undefined
  let currentTurnNo: number | undefined
  let currentTurnOutputTokens = 0
  let lastDurationMs: number | undefined
  let lastOutputTokens: number | undefined
  let contextWindow: number | undefined
  let llmMs = 0
  let toolMs = 0
  let decodeMs = 0
  let decodeTokens = 0

  const items: RemoteSessionItem[] = []
  const toolIndex = new Map<string, RemoteSessionToolCall>()
  const toolOwner = new Map<string, RemoteSessionItem>()
  const turnMap = new Map<number, RemoteSessionTurn>()
  const stepStartTimes = new Map<string, number>()
  const toolStartTimes = new Map<string, number>()
  const retryItems = new Map<string, RemoteSessionItem>()
  const commandItems = new Map<string, RemoteSessionItem>()
  const pendingRetriesByTurn = new Map<number, RemoteSessionItem[]>()
  const untaggedRetries: RemoteSessionItem[] = []
  let hasCompaction = false
  let todos: RemoteSessionTodo[] | undefined
  const ensureTurn = (turnNo: number): RemoteSessionTurn => {
    let entry = turnMap.get(turnNo)
    if (entry === undefined) {
      entry = { turn: turnNo }
      turnMap.set(turnNo, entry)
    }
    return entry
  }
  const bumpItemSeq = (owner: RemoteSessionItem | undefined, eventSeq: number | undefined): void => {
    if (owner === undefined || eventSeq === undefined) return
    const prev = owner.updatedSeq ?? owner.seq
    if (eventSeq > prev) owner.updatedSeq = eventSeq
  }

  const lines = text.split('\n')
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
      sessionId = readString(entry.id) ?? sessionId
      cwd = readString(entry.cwd) ?? cwd
      continue
    }

    const seq = readNumber(entry.seq)
    if (seq !== undefined) {
      latestEventSeq = latestEventSeq === null ? seq : Math.max(latestEventSeq, seq)
    }
    const time = readNumber(entry.time) ?? 0
    const data = (typeof entry.data === 'object' && entry.data !== null
      ? entry.data
      : {}) as Record<string, unknown>

    if (type === 'session/title') {
      const t = readString(data.title)?.trim()
      if (t !== undefined && t !== '') title = t
      continue
    }

    if (type === 'working-directory/change' || type === 'workspace-root/change') {
      const nextCwd = readString(data.cwd) ?? readString(data.path)
      if (nextCwd !== undefined && nextCwd !== '') cwd = nextCwd
      continue
    }

    if (type === 'model/selection') {
      model = readString(data.model) ?? model
      provider = readString(data.provider) ?? provider
      reasoningEffort = readString(data.reasoningEffort) ?? reasoningEffort
      continue
    }

    if (type === 'request/context') {
      contextWindow = readNumber(data.contextWindow) ?? contextWindow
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
        model = readString(config.model) ?? model
        provider = readString(config.provider) ?? provider
        reasoningEffort = readString(config.reasoningEffort) ?? reasoningEffort
      }
      continue
    }

    if (type === 'permission/preset' || type === 'sandbox/mode') {
      const preset = readString(data.preset) ?? readString(data.mode) ?? readString(data.value)
      if (preset === 'workspace-write' || preset === 'danger-full-access' || preset === 'read-only') {
        permissionMode = preset
      }
      continue
    }

    if (type === 'agent-preset/selected') {
      const direct = readString(data.agentPreset)
      const carried = readString(data.dshSshPreset)
      const preset = direct !== undefined && direct !== '' ? direct : carried
      if (preset !== undefined && preset !== '') agentPreset = preset
      continue
    }

    if (type === 'turn/start') {
      openTurn = true
      turns += 1
      currentTurnStartTime = time > 0 ? time : undefined
      currentTurnOutputTokens = 0
      const turnNo = readNumber(data.turn) ?? turns
      currentTurnNo = turnNo
      const entry = ensureTurn(turnNo)
      if (time > 0) entry.startedAt = time
      continue
    }

    if (type === 'step/start') {
      steps += 1
      const turnNo = readNumber(data.turn)
      const stepNo = readNumber(data.step)
      if (turnNo !== undefined && stepNo !== undefined && time > 0) {
        stepStartTimes.set(`${turnNo}:${stepNo}`, time)
      }
      continue
    }

    if (type === 'turn/end') {
      openTurn = false
      if (currentTurnStartTime !== undefined && time >= currentTurnStartTime) {
        lastDurationMs = Math.max(1, time - currentTurnStartTime)
        if (currentTurnOutputTokens > 0) lastOutputTokens = currentTurnOutputTokens
      }
      const turnNo = readNumber(data.turn) ?? turns
      if (currentTurnNo === turnNo) currentTurnNo = undefined
      const entry = ensureTurn(turnNo)
      if (time > 0) entry.endedAt = time
      const ended = readTurnEnd(data)
      if (ended.reason !== undefined) entry.reason = ended.reason
      if (ended.error !== undefined) entry.error = ended.error
      const cancelScheduledRetry = (item: RemoteSessionItem): void => {
        if (item.retry?.state !== 'scheduled') return
        item.retry = { ...item.retry, state: 'cancelled' }
        bumpItemSeq(item, seq)
      }
      const turnRetries = pendingRetriesByTurn.get(turnNo)
      if (turnRetries !== undefined) {
        pendingRetriesByTurn.delete(turnNo)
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
        if (!hasCompaction) {
          hasCompaction = true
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
          ...(currentTurnNo !== undefined ? { turn: currentTurnNo } : {}),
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
          ...(currentTurnNo !== undefined ? { turn: currentTurnNo } : {}),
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
        ...(currentTurnNo !== undefined ? { turn: currentTurnNo } : {}),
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
        if (call.callId !== '') toolIndex.set(call.callId, call)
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
        uncachedInputTokens += uIn
        outputTokens += uOut
        cacheReadTokens += uCacheRead
        cacheWriteTokens += uCacheWrite
        currentTurnOutputTokens += uOut
        const ctxCandidate = rawTotalIn ?? (uIn + uCacheRead + uCacheWrite)
        if (ctxCandidate > 0) lastContextTokens = ctxCandidate
      }
      const msgModel = readString(msg.model) ?? model
      const msgProvider = readString(msg.provider) ?? provider
      if (turn !== undefined && step !== undefined) {
        const stepStart = stepStartTimes.get(`${turn}:${step}`)
        if (stepStart !== undefined && time >= stepStart) {
          const elapsed = Math.max(0, time - stepStart)
          llmMs += elapsed
          decodeMs += elapsed
          decodeTokens += usage?.outputTokens ?? 0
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
        if (call.callId !== '') toolOwner.set(call.callId, assistantItem)
      }
      continue
    }

    if (type === 'tool/call') {
      const callId = readString(data.callId) ?? ''
      const name = readString(data.name) ?? 'tool'
      const args = stringifyArguments(data.arguments)
      const argBound = args !== undefined ? truncateText(args, maxToolChars) : undefined
      if (callId !== '' && toolIndex.has(callId)) {
        const existing = toolIndex.get(callId)!
        let changed = false
        if (time > 0 && existing.time !== time) { existing.time = time; changed = true }
        const step = readNumber(data.step)
        if (existing.step === undefined && step !== undefined) { existing.step = step; changed = true }
        if (!toolStartTimes.has(callId) && time > 0) toolStartTimes.set(callId, time)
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
        toolIndex.set(call.callId, call)
        if (time > 0) toolStartTimes.set(call.callId, time)
      }
      const prev = items[items.length - 1]
      const turn = readNumber(data.turn)
      if (prev !== undefined && prev.kind === 'assistant' && (turn === undefined || prev.turn === turn)) {
        if (prev.toolCalls === undefined) prev.toolCalls = [call]
        else prev.toolCalls.push(call)
        if (call.callId !== '') toolOwner.set(call.callId, prev)
        bumpItemSeq(prev, seq)
      } else {
        const toolItem: RemoteSessionItem = {
          seq: seq ?? items.length,
          time,
          kind: 'assistant',
          ...((turn ?? currentTurnNo) !== undefined ? { turn: turn ?? currentTurnNo } : {}),
          text: '',
          toolCalls: [call],
        }
        items.push(toolItem)
        if (call.callId !== '') toolOwner.set(call.callId, toolItem)
      }
      continue
    }

    if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      const rootId = readString(data.rootCallId) ?? ''
      const parentId = readString(data.parentCallId) ?? rootId
      const subId = readString(data.subCallId) ?? ''
      const root = rootId !== '' ? toolIndex.get(rootId) : undefined
      if (root === undefined) continue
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
        const target = toolIndex.get(callId)!
        target.done = true
        target.output = bounded.text
        target.outputTruncated = bounded.truncated
        target.outputTotalBytes = bounded.totalBytes
        if (extracted.images.length > 0) target.images = extracted.images
        if (isError) target.isError = true
        if (errText !== undefined) target.error = errText
        const startTime = toolStartTimes.get(callId)
        if (startTime !== undefined && time >= startTime) toolMs += Math.max(0, time - startTime)
        bumpItemSeq(toolOwner.get(callId), seq)
      }
      continue
    }

    if (type === 'todo/write') {
      todos = readTodos(data.todos) ?? []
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
      if (retryId !== '') retryItems.set(retryId, item)
      if (turn !== undefined) {
        const pending = pendingRetriesByTurn.get(turn)
        if (pending === undefined) pendingRetriesByTurn.set(turn, [item])
        else pending.push(item)
      } else {
        untaggedRetries.push(item)
      }
      continue
    }

    if (type === 'llm/retry-started') {
      const retryId = readString(data.retryId) ?? ''
      const item = retryId !== '' ? retryItems.get(retryId) : undefined
      if (item?.retry !== undefined) {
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
      if (commandId !== '') commandItems.set(commandId, item)
      continue
    }

    if (type === 'command/done') {
      const commandId = readString(data.commandId) ?? ''
      const item = commandId !== '' ? commandItems.get(commandId) : undefined
      if (item?.command !== undefined) {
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
        hasCompaction = true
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

  const effectiveTurns = turns > 0 ? turns : items.filter(i => i.kind === 'user').length
  const effectiveSteps = steps > 0 ? steps : items.filter(i => i.kind === 'assistant').length
  const stats: RemoteSessionStats | undefined = (
    effectiveTurns > 0 || effectiveSteps > 0 || uncachedInputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0
  )
    ? {
        turns: effectiveTurns,
        steps: effectiveSteps,
        uncachedInputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        ...(lastContextTokens !== undefined ? { contextTokens: lastContextTokens } : {}),
        ...(lastDurationMs !== undefined ? { lastDurationMs } : {}),
        ...(lastOutputTokens !== undefined ? { lastOutputTokens } : {}),
        ...(llmMs > 0 ? { llmMs } : {}),
        ...(toolMs > 0 ? { toolMs } : {}),
        ...(decodeMs > 0 ? { decodeMs } : {}),
        ...(decodeTokens > 0 ? { decodeTokens } : {}),
      }
    : undefined

  return {
    sessionId,
    cwd,
    title,
    model,
    provider,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(agentPreset !== undefined ? { agentPreset } : {}),
    ...(stats !== undefined ? { stats } : {}),
    turns: [...turnMap.values()].sort((a, b) => a.turn - b.turn),
    ...(todos !== undefined ? { todos } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    running: openTurn,
    items,
    latestEventSeq,
  }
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
