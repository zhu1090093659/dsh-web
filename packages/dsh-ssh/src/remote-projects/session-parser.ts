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
  RemoteSessionStats,
  RemoteSessionTokenUsage,
  RemoteSessionToolCall,
  RemoteSessionTransportMeta,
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
  stats?: RemoteSessionStats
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
  const uIn = readNumber(rec.uncachedInputTokens) ?? 0
  const uCr = readNumber(rec.cacheReadTokens ?? rec.cachedInputTokens) ?? 0
  const uCw = readNumber(rec.cacheWriteTokens) ?? 0
  const derivedIn = uIn + uCr + uCw
  const inputTokens = rawTotalIn ?? (derivedIn > 0 ? derivedIn : undefined)
  const outputTokens = readNumber(rec.outputTokens ?? rec.completion_tokens)
  const reasoningTokens = readNumber(rec.reasoningTokens)
  if (inputTokens === undefined && outputTokens === undefined && reasoningTokens === undefined) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
}

function readContextInfo(source: Record<string, unknown>, kind: string): RemoteSessionContextInfo {
  const changes: RemoteSessionContextChange[] = []
  if (Array.isArray(source.changes)) {
    for (const entry of source.changes) {
      if (typeof entry !== 'object' || entry === null) continue
      const record = entry as Record<string, unknown>
      const path = readString(record.path)
      if (path === undefined || path === '') continue
      const action = readString(record.action)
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
  const name = readString(source.name)
  const form = readString(source.form)
  const summary = readString(source.summary)
  return {
    kind,
    ...(form !== undefined ? { form } : {}),
    ...(source.baseline === true ? { baseline: true } : {}),
    ...(changes.length > 0 ? { changes } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(summary !== undefined ? { summary } : {}),
  }
}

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
  let currentTurnOutputTokens = 0
  let lastDurationMs: number | undefined
  let lastOutputTokens: number | undefined

  const items: RemoteSessionItem[] = []
  const toolIndex = new Map<string, RemoteSessionToolCall>()
  const toolOwner = new Map<string, RemoteSessionItem>()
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

    if (type === 'permission/preset' || type === 'sandbox/mode') {
      const preset = readString(data.preset) ?? readString(data.mode) ?? readString(data.value)
      if (preset === 'workspace-write' || preset === 'danger-full-access' || preset === 'read-only') {
        permissionMode = preset
      }
      continue
    }

    if (type === 'turn/start') {
      openTurn = true
      turns += 1
      currentTurnStartTime = time > 0 ? time : undefined
      currentTurnOutputTokens = 0
      continue
    }

    if (type === 'step/start') {
      steps += 1
      continue
    }

    if (type === 'turn/end') {
      openTurn = false
      if (currentTurnStartTime !== undefined && time >= currentTurnStartTime) {
        lastDurationMs = Math.max(1, time - currentTurnStartTime)
        if (currentTurnOutputTokens > 0) lastOutputTokens = currentTurnOutputTokens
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
        if (!items.some(item => item.kind === 'compaction')) {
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
      if (context !== undefined) {
        items.push({
          seq: seq ?? items.length,
          time,
          kind: 'context',
          text: bounded.text,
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
          ...(argBound !== undefined ? { arguments: argBound.text } : {}),
        }
        if (call.callId !== '') toolIndex.set(call.callId, call)
        return call
      })

      const turn = readNumber(data.turn)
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

      if (boundedText.text === '' && boundedReasoning === undefined && boundedTools.length === 0 && extracted.images.length === 0) {
        continue
      }

      const assistantItem: RemoteSessionItem = {
        seq: seq ?? items.length,
        time,
        kind: 'assistant',
        ...(turn !== undefined ? { turn } : {}),
        text: boundedText.text,
        ...(extracted.images.length > 0 ? { images: extracted.images } : {}),
        ...(boundedReasoning !== undefined ? { reasoning: boundedReasoning } : {}),
        ...(boundedTools.length > 0 ? { toolCalls: boundedTools } : {}),
        ...(msgModel !== undefined ? { model: msgModel } : {}),
        ...(msgProvider !== undefined ? { provider: msgProvider } : {}),
        ...(usage !== undefined ? { usage } : {}),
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
        if (existing.arguments === undefined && argBound !== undefined) {
          existing.arguments = argBound.text
          bumpItemSeq(toolOwner.get(callId), seq)
        }
        continue
      }
      const call: RemoteSessionToolCall = {
        callId: callId !== '' ? callId : `call-${seq ?? items.length}`,
        name,
        ...(argBound !== undefined ? { arguments: argBound.text } : {}),
      }
      if (call.callId !== '') toolIndex.set(call.callId, call)
      const prev = items[items.length - 1]
      const turn = readNumber(data.turn)
      if (prev !== undefined && prev.kind === 'assistant' && (turn === undefined || prev.turn === turn)) {
        prev.toolCalls = [...(prev.toolCalls ?? []), call]
        if (call.callId !== '') toolOwner.set(call.callId, prev)
        bumpItemSeq(prev, seq)
      } else {
        const toolItem: RemoteSessionItem = {
          seq: seq ?? items.length,
          time,
          kind: 'assistant',
          ...(turn !== undefined ? { turn } : {}),
          text: '',
          toolCalls: [call],
        }
        items.push(toolItem)
        if (call.callId !== '') toolOwner.set(call.callId, toolItem)
      }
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
        target.output = bounded.text
        target.outputTruncated = bounded.truncated
        target.outputTotalBytes = bounded.totalBytes
        if (extracted.images.length > 0) target.images = extracted.images
        if (isError) target.isError = true
        if (errText !== undefined) target.error = errText
        bumpItemSeq(toolOwner.get(callId), seq)
      }
      continue
    }

    if (type === 'compaction/summary') {
      const extracted = extractTextParts(data.summary)
      const bounded = truncateText(extracted.text, maxTextChars)
      if (bounded.text !== '') {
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
    ...(stats !== undefined ? { stats } : {}),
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

  if (options.afterSeq !== undefined) {
    const afterSeq = options.afterSeq
    const delta = all.filter(item => (item.updatedSeq ?? item.seq) > afterSeq)
    const clipped = delta.length > limit ? delta.slice(delta.length - limit) : delta
    let latestSeq = parsed.latestEventSeq !== null ? Math.max(parsed.latestEventSeq, afterSeq) : afterSeq
    for (const item of clipped) {
      latestSeq = Math.max(latestSeq, item.updatedSeq ?? item.seq)
    }
    return {
      alias: options.alias,
      sessionId: options.sessionId,
      cwd: parsed.cwd,
      title: parsed.title,
      fileVersion: options.fileVersion,
      unchanged: false,
      items: clipped,
      earliestSeq: clipped.length > 0 ? clipped[0]!.seq : null,
      latestSeq,
      hasMoreBefore: false,
      totalItems,
      running: parsed.running,
      model: parsed.model,
      provider: parsed.provider,
      ...(parsed.reasoningEffort !== undefined ? { reasoningEffort: parsed.reasoningEffort } : {}),
      ...(parsed.permissionMode !== undefined ? { permissionMode: parsed.permissionMode } : {}),
      ...(parsed.stats !== undefined ? { stats: parsed.stats } : {}),
      transport: options.transport,
    }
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

  return {
    alias: options.alias,
    sessionId: options.sessionId,
    cwd: parsed.cwd,
    title: parsed.title,
    fileVersion: options.fileVersion,
    unchanged: false,
    items: windowItems,
    earliestSeq: windowItems.length > 0 ? windowItems[0]!.seq : null,
    latestSeq,
    hasMoreBefore: start > 0,
    totalItems,
    running: parsed.running,
    model: parsed.model,
    provider: parsed.provider,
    ...(parsed.reasoningEffort !== undefined ? { reasoningEffort: parsed.reasoningEffort } : {}),
    ...(parsed.permissionMode !== undefined ? { permissionMode: parsed.permissionMode } : {}),
    ...(parsed.stats !== undefined ? { stats: parsed.stats } : {}),
    transport: options.transport,
  }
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
