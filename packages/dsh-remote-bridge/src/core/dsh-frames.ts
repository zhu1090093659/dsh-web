
export interface UserMessageAttachment {
  readonly attachmentId: string
  readonly mediaType: string
  readonly name?: string
}

export interface UserMessageFileAttachment {
  readonly attachmentId: string
  readonly name?: string
  readonly bytes?: number
}

export interface MessageUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

// Preserve unknown source kinds as system messages instead of inventing a taxonomy the bridge cannot maintain.
export interface MessageActor {
  readonly kind: 'human' | 'agent' | 'system'
  readonly sourceKind: string
  readonly sessionId?: string
  readonly label?: string
}

export type SessionDelta =
  | { readonly kind: 'text'; readonly text: string; readonly blockIndex: number }
  | { readonly kind: 'reasoning'; readonly text: string; readonly blockIndex: number }
  | { readonly kind: 'tool-call'; readonly callId: string; readonly name: string; readonly argumentsDelta: string }
  | { readonly kind: 'tool-result'; readonly callId: string; readonly output: string; readonly isError: boolean; readonly meta?: Record<string, unknown> }
  | { readonly kind: 'turn-end'; readonly reason: string }
  | { readonly kind: 'user-message'; readonly text: string; readonly messageId?: string; readonly optimisticId?: string; readonly attachments?: readonly UserMessageAttachment[]; readonly files?: readonly UserMessageFileAttachment[]; readonly actor?: MessageActor }
  | { readonly kind: 'subagent'; readonly childId: string; readonly label?: string; readonly mode?: string; readonly callId?: string }
  | { readonly kind: 'usage'; readonly usage: MessageUsage; readonly turn?: number; readonly step?: number }

export const TOOL_CALL_MEMORY = 512
export const USER_MESSAGE_MEMORY = 512

// Omit harness bookkeeping from trimmed baselines; unknown entries remain countable by the client.
export const RENDERED_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'subagent/catalog',
])

export interface SnapshotEntry {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
  readonly actor?: MessageActor
}

export interface SnapshotTurn {
  readonly seq: number
  readonly time: number
  readonly endSeq: number
  readonly endTime: number
  readonly reason: string
  readonly entries: readonly SnapshotEntry[]
}

export interface FollowBaseline {
  readonly cursor: number
  readonly records: readonly unknown[]
  readonly hasMore: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

export class ToolCallIndex {
  readonly #names = new Map<string, string>()

  has(callId: string): boolean {
    return this.#names.has(callId)
  }

  nameOf(callId: string): string | undefined {
    return this.#names.get(callId)
  }

  remember(callId: string, name: string): void {
    if (name !== '') this.#names.set(callId, name)
    else if (!this.#names.has(callId)) this.#names.set(callId, '')
    while (this.#names.size > TOOL_CALL_MEMORY) {
      const oldest = this.#names.keys().next()
      if (oldest.done === true) break
      this.#names.delete(oldest.value)
    }
  }
}

export class MessageIndex {
  readonly #ids = new Set<string>()

  has(id: string): boolean {
    return this.#ids.has(id)
  }

  remember(id: string): void {
    this.#ids.add(id)
    while (this.#ids.size > USER_MESSAGE_MEMORY) {
      const oldest = this.#ids.values().next()
      if (oldest.done === true) break
      this.#ids.delete(oldest.value)
    }
  }
}

export function spawnedChildIdsOf(data: unknown): string[] {
  const message = isRecord(data) ? data.message : undefined
  const ids: string[] = []
  for (const id of spawnIdsIn(textOfBlocks(isRecord(message) ? message.content : undefined))) {
    if (!ids.includes(id)) ids.push(id)
  }
  return ids
}

const SPAWN_HANDLE_IDS = /"subagentId"\s*:\s*"([^"]+)"/g
const SPAWN_NOTICE_IDS = /started subagent\s+([0-9A-Za-z][0-9A-Za-z_.-]{3,})/g

function spawnIdsIn(text: string): string[] {
  const ids: string[] = []
  for (const pattern of [SPAWN_HANDLE_IDS, SPAWN_NOTICE_IDS]) {
    for (const match of text.matchAll(pattern)) {
      const id = match[1]
      if (id !== undefined && id !== '' && !ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

export function spawnCallEvidence(records: readonly unknown[]): Map<string, string> {
  const evidence = new Map<string, string>()
  for (const record of records) {
    const event = isRecord(record) ? record.event : undefined
    if (!isRecord(event) || event.type !== 'tool/result') continue
    const callId = toolResultCallIdOf(event.data)
    if (callId === undefined) continue
    for (const childId of spawnedChildIdsOf(event.data)) evidence.set(childId, callId)
  }
  return evidence
}

function toolResultCallIdOf(data: unknown): string | undefined {
  const message = isRecord(data) ? data.message : undefined
  const callId = stringField(message, 'toolCallId')
  return callId === undefined || callId === '' ? undefined : callId
}

export class SpawnCallIndex {
  readonly #named: Map<string, string>
  #turn: number | undefined
  #step: number | undefined
  #calls: string[] = []
  readonly #correlated = new Set<string>()

  constructor(evidence: ReadonlyMap<string, string> = new Map()) {
    this.#named = new Map(evidence)
  }

  observe(type: string, data: unknown): void {
    if (type === 'turn/start') {
      this.#turn = numberOf(isRecord(data) ? data.turn : undefined)
      this.#step = undefined
      this.#calls = []
      this.#correlated.clear()
      return
    }
    if (type === 'step/start') {
      this.#turn = numberOf(isRecord(data) ? data.turn : undefined) ?? this.#turn
      this.#step = numberOf(isRecord(data) ? data.step : undefined)
      this.#calls = []
      this.#correlated.clear()
      return
    }
    if (type === 'tool/result') {
      const callId = toolResultCallIdOf(data)
      if (callId === undefined) return
      for (const childId of spawnedChildIdsOf(data)) this.#named.set(childId, callId)
      return
    }
    if (type !== 'tool/call') return
    const callId = stringField(data, 'callId')
    if (callId === undefined || callId === '') return
    this.#turn = numberOf(isRecord(data) ? data.turn : undefined) ?? this.#turn
    this.#step = numberOf(isRecord(data) ? data.step : undefined) ?? this.#step
    this.#calls.push(callId)
  }

  spawnCallId(childId: string): string | undefined {
    const named = this.#named.get(childId)
    if (named !== undefined) {
      this.#correlated.add(named)
      return named
    }
    if (this.#turn === undefined || this.#step === undefined) return undefined
    if (this.#calls.length !== 1) return undefined
    const callId = this.#calls[0]
    if (callId === undefined || this.#correlated.has(callId)) return undefined
    this.#correlated.add(callId)
    return callId
  }
}

export function readFollowBaseline(frame: unknown): FollowBaseline | undefined {
  if (!isRecord(frame) || frame.type !== 'snapshot') return undefined
  const cursor = frame.cursor
  const records = frame.records
  if (typeof cursor !== 'number' || !Array.isArray(records)) return undefined
  return { cursor, records, hasMore: frame.hasMore === true }
}

// A program can run tools whose arguments are computed at runtime. Only project the concrete
// checklist and file actions, never the program, raw subtool output, or arbitrary tool metadata.
const fileActions = new Set(['read', 'read_image', 'write', 'edit', 'apply_patch'])
const maxWorkBytes = 256 * 1024

function workMeta(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const meta: Record<string, unknown> = {}
  if (typeof value.path === 'string' && value.path.length <= 4096) meta.path = value.path
  if (value.operation === 'create' || value.operation === 'update') meta.operation = value.operation
  if (Array.isArray(value.diffs) && value.diffs.length > 0 && value.diffs.length <= 1024) {
    const diffs = []
    let bytes = 0
    for (const diff of value.diffs) {
      if (!isRecord(diff) || typeof diff.path !== 'string' || typeof diff.newText !== 'string'
        || (diff.oldText !== null && typeof diff.oldText !== 'string')) break
      const entry = { path: diff.path, oldText: diff.oldText, newText: diff.newText }
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
      if (bytes > maxWorkBytes) break
      diffs.push(entry)
    }
    if (diffs.length === value.diffs.length) meta.diffs = diffs
  }
  return Object.keys(meta).length === 0 ? undefined : meta
}

function workEvent(type: unknown, data: unknown): Pick<SnapshotEntry, 'type' | 'data'> | undefined {
  if (type !== 'tool/ptc-dispatch-start' && type !== 'tool/ptc-dispatch') return undefined
  if (!isRecord(data) || typeof data.subCallId !== 'string' || !data.subCallId || typeof data.name !== 'string') return undefined
  const { name, subCallId: callId } = data
  if (name !== 'todo_write' && !fileActions.has(name)) return undefined
  const args = isRecord(data.arguments) ? data.arguments : {}
  if (type === 'tool/ptc-dispatch-start') {
    const fields: Record<string, unknown> = {}
    if (name === 'todo_write') {
      if (!Array.isArray(args.todos) || args.todos.length > 1024) return undefined
      const todos = []
      for (const step of args.todos) {
        if (!isRecord(step) || typeof step.content !== 'string' || typeof step.status !== 'string') return undefined
        todos.push({ content: step.content, status: step.status })
      }
      fields.todos = todos
    } else if (typeof args.file_path === 'string') fields.file_path = args.file_path
    const serialized = JSON.stringify(fields)
    if (Buffer.byteLength(serialized) > maxWorkBytes) return undefined
    return { type: 'tool/call', data: { callId, name, arguments: serialized } }
  }
  const message = { role: 'tool', toolCallId: callId, content: [], isError: data.isError !== false }
  const meta = message.isError ? undefined : workMeta(data.meta)
  if (meta?.operation === 'create' && name === 'write' && typeof meta.path === 'string' && typeof args.content === 'string'
    && Buffer.byteLength(JSON.stringify(args.content)) <= maxWorkBytes) {
    meta.diffs = [{ path: meta.path, oldText: null, newText: args.content }]
  }
  return { type: 'tool/result', data: { message, ...(meta === undefined ? {} : { meta }) } }
}

export interface FollowMemory {
  readonly includeWork?: boolean
  readonly subagentThread?: boolean
  readonly spawnCalls?: SpawnCallIndex
}

export function deltaOfFollowFrame(
  frame: unknown,
  toolCalls: ToolCallIndex,
  messages: MessageIndex,
  memory: FollowMemory = {},
): SessionDelta | undefined {
  if (!isRecord(frame)) return undefined
  if (frame.type === 'assistant-stream') return deltaOfAssistantStream(frame.frame, toolCalls)
  if (frame.type !== 'event') return undefined
  const event = frame.event
  if (!isRecord(event)) return undefined
  const work = memory.includeWork === true ? workEvent(event.type, event.data) : undefined
  const { type, data } = work ?? event
  memory.spawnCalls?.observe(typeof type === 'string' ? type : '', data)
  if (type === 'tool/result') return toolResultDelta(data, memory.includeWork === true)
  if (type === 'turn/end') return turnEndDelta(data)
  if (type === 'tool/call') return assembledToolCallDelta(data, toolCalls)
  if (type === 'user/message') return userMessageDelta(data, messages)
  if (type === 'assistant/message') return usageDelta(data)
  if (type === 'subagent/catalog') return memory.subagentThread === true ? subagentDelta(data, memory.spawnCalls) : undefined
  return undefined
}

function subagentDelta(data: unknown, spawnCalls: SpawnCallIndex | undefined): SessionDelta | undefined {
  const childId = stringField(data, 'childId')
  if (childId === undefined || childId === '') return undefined
  const label = textField(data, 'label')
  const mode = textField(data, 'mode')
  const callId = spawnCalls?.spawnCallId(childId)
  return {
    kind: 'subagent',
    childId,
    ...(label === undefined ? {} : { label }),
    ...(mode === undefined ? {} : { mode }),
    ...(callId === undefined ? {} : { callId }),
  }
}

function actorOf(data: unknown): MessageActor | undefined {
  return actorOfSource(isRecord(data) ? data.source : undefined)
}

export function actorOfSource(source: unknown): MessageActor | undefined {
  const sourceKind = stringField(source, 'kind')
  if (sourceKind === undefined || sourceKind === '') return undefined
  const sessionId = stringField(source, 'senderSessionId')
  const label = textField(source, 'label')
  const named = {
    sourceKind,
    ...(label === undefined ? {} : { label }),
    ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
  }
  if (sourceKind === 'user' || sourceKind === 'user-approval') return { kind: 'human', ...named }
  if (sourceKind === 'agent-message' || sourceKind === 'subagent-settled') return { kind: 'agent', ...named }
  return { kind: 'system', ...named }
}

function textField(value: unknown, key: string): string | undefined {
  const field = stringField(value, key)
  return field === undefined || field === '' ? undefined : field
}

function deltaOfAssistantStream(frame: unknown, toolCalls: ToolCallIndex): SessionDelta | undefined {
  if (!isRecord(frame) || frame.type !== 'chunk') return undefined
  const chunk = frame.chunk
  if (!isRecord(chunk)) return undefined
  const index = typeof chunk.index === 'number' ? chunk.index : 0
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
    return { kind: 'text', text: chunk.text, blockIndex: index }
  }
  if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
    return { kind: 'reasoning', text: chunk.text, blockIndex: index }
  }
  if (chunk.type === 'tool-call-delta' && typeof chunk.id === 'string' && chunk.id !== '') {
    const callId = chunk.id
    const announced = typeof chunk.name === 'string' && chunk.name !== '' ? chunk.name : undefined
    const name = announced ?? toolCalls.nameOf(callId) ?? ''
    toolCalls.remember(callId, name)
    return { kind: 'tool-call', callId, name, argumentsDelta: typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : '' }
  }
  return undefined
}

function toolResultDelta(data: unknown, includeWork: boolean): SessionDelta | undefined {
  const message = isRecord(data) ? data.message : undefined
  if (!isRecord(message)) return undefined
  const callId = message.toolCallId
  if (typeof callId !== 'string' || callId === '') return undefined
  const meta = includeWork && isRecord(data) ? workMeta(data.meta) : undefined
  return { kind: 'tool-result', callId, output: textOfBlocks(message.content), isError: message.isError === true,
    ...(meta === undefined ? {} : { meta }) }
}

function turnEndDelta(data: unknown): SessionDelta | undefined {
  const reason = isRecord(data) ? data.reason : undefined
  const kind = isRecord(reason) ? reason.kind : undefined
  return { kind: 'turn-end', reason: typeof kind === 'string' ? kind : 'unknown' }
}

function assembledToolCallDelta(data: unknown, toolCalls: ToolCallIndex): SessionDelta | undefined {
  const callId = stringField(data, 'callId')
  if (callId === undefined || callId === '') return undefined
  if (toolCalls.has(callId)) return undefined
  const name = stringField(data, 'name') ?? ''
  toolCalls.remember(callId, name)
  return { kind: 'tool-call', callId, name, argumentsDelta: stringField(data, 'arguments') ?? '' }
}

function textOfBlocks(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function userMessageDelta(data: unknown, messages: MessageIndex): SessionDelta | undefined {
  if (!isRecord(data)) return undefined
  const messageId = stringField(data, 'id')
  if (messageId !== undefined) {
    if (messages.has(messageId)) return undefined
    messages.remember(messageId)
  }
  const attachments = imageAttachmentsOf(data.content)
  const files = fileAttachmentsOf(data.content)
  const actor = actorOf(data)
  const optimisticId = textField(data.source, 'rpcId')
  return {
    kind: 'user-message',
    text: textOfBlocks(data.content),
    ...(messageId === undefined ? {} : { messageId }),
    ...(optimisticId === undefined ? {} : { optimisticId }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(files.length === 0 ? {} : { files }),
    ...(actor === undefined ? {} : { actor }),
  }
}

function imageAttachmentsOf(content: unknown): UserMessageAttachment[] {
  if (!Array.isArray(content)) return []
  const attachments: UserMessageAttachment[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'image') continue
    const ref = block.attachment
    if (!isRecord(ref)) continue
    const attachmentId = stringField(ref, 'attachmentId')
    const mediaType = stringField(ref, 'mediaType')
    if (attachmentId === undefined || mediaType === undefined) continue
    const name = stringField(ref, 'name')
    attachments.push({ attachmentId, mediaType, ...(name === undefined || name === '' ? {} : { name }) })
  }
  return attachments
}

function fileAttachmentsOf(content: unknown): UserMessageFileAttachment[] {
  if (!Array.isArray(content)) return []
  const files: UserMessageFileAttachment[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'file') continue
    const ref = block.attachment
    if (!isRecord(ref)) continue
    const attachmentId = stringField(ref, 'attachmentId')
    if (attachmentId === undefined || attachmentId === '') continue
    const name = stringField(ref, 'name')
    const bytes = typeof ref.bytes === 'number' && Number.isFinite(ref.bytes) ? ref.bytes : undefined
    files.push({ attachmentId, ...(name === undefined || name === '' ? {} : { name }), ...(bytes === undefined ? {} : { bytes }) })
  }
  return files
}

function usageDelta(data: unknown): SessionDelta | undefined {
  if (!isRecord(data)) return undefined
  const usage = usageOf(data.usage)
  if (usage === undefined) return undefined
  const turn = numberOf(data.turn)
  const step = numberOf(data.step)
  return { kind: 'usage', usage, ...(turn === undefined ? {} : { turn }), ...(step === undefined ? {} : { step }) }
}

function usageOf(value: unknown): MessageUsage | undefined {
  if (!isRecord(value)) return undefined
  const inputTokens = numberOf(value.inputTokens)
  const outputTokens = numberOf(value.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const totalTokens = numberOf(value.totalTokens)
  const cacheReadTokens = numberOf(value.cacheReadTokens)
  const cacheWriteTokens = numberOf(value.cacheWriteTokens)
  const reasoningTokens = numberOf(value.reasoningTokens)
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function turnsOfRecords(records: readonly unknown[], includeWork = false): SnapshotTurn[] {
  const turns: SnapshotTurn[] = []
  const spawns = new SpawnCallIndex(spawnCallEvidence(records))
  // Log pages are normally contiguous; sorting stably by seq and dropping duplicate seqs keeps
  // entries monotonic inside each turn and prevents duplicate rows in since/reset merges.
  const ordered: Array<{ readonly record: unknown; readonly index: number; readonly seq: number | undefined }> = records.map((record, index) => ({
    record,
    index,
    seq: snapshotEntryOf(record)?.seq,
  }))
  ordered.sort((left, right) => {
    if (left.seq === undefined && right.seq === undefined) return left.index - right.index
    if (left.seq === undefined) return 1
    if (right.seq === undefined) return -1
    return left.seq - right.seq || left.index - right.index
  })
  const seenSeq = new Set<number>()
  let current: { seq: number; time: number; endSeq: number; endTime: number; reason: string; entries: SnapshotEntry[] } | undefined
  for (const item of ordered) {
    const raw = snapshotEntryOf(item.record)
    if (raw === undefined) continue
    const work = includeWork ? workEvent(raw.type, raw.data) : undefined
    const projected = work === undefined ? raw : { ...raw, ...work }
    if (seenSeq.has(projected.seq)) continue
    seenSeq.add(projected.seq)
    spawns.observe(projected.type, projected.data)
    const entry = projected.type === 'subagent/catalog' ? catalogEntryWithCall(projected, spawns) : projected
    if (entry.type === 'turn/start' && current !== undefined && current.endSeq === 0) {
      turns.push(current)
      current = undefined
    }
    if (current === undefined) {
      // A window cut mid-turn carries no turn/start at its head: anchor seq to its first real entry rather than 0.
      current = { seq: entry.seq, time: entry.time, endSeq: 0, endTime: 0, reason: '', entries: [] }
    }
    current.entries.push(entry)
    if (entry.type === 'turn/end') {
      current.endSeq = entry.seq
      current.endTime = entry.time
      current.reason = isRecord(entry.data) && isRecord(entry.data.reason) && typeof entry.data.reason.kind === 'string'
        ? entry.data.reason.kind
        : 'unknown'
      turns.push(current)
      current = undefined
    }
  }
  if (current !== undefined && current.entries.length > 0) turns.push(current)
  return turns
}

function catalogEntryWithCall(entry: SnapshotEntry, spawns: SpawnCallIndex): SnapshotEntry {
  if (!isRecord(entry.data)) return entry
  const childId = stringField(entry.data, 'childId')
  if (childId === undefined || childId === '') return entry
  const callId = spawns.spawnCallId(childId)
  if (callId === undefined) return entry
  return { ...entry, data: { ...entry.data, callId } }
}

export function trimUnrenderedEntries(turns: readonly SnapshotTurn[]): SnapshotTurn[] {
  return turns.map(turn => {
    const entries = turn.entries.filter(entry => RENDERED_ENTRY_TYPES.has(entry.type))
    return entries.length === turn.entries.length ? turn : { ...turn, entries }
  })
}

export interface SnapshotPage {
  readonly turns: SnapshotTurn[]
  readonly nextBefore?: number
  readonly hasMore: boolean
}

export function pageTurns(
  turns: readonly SnapshotTurn[],
  before: number | undefined,
  maxBytes: number,
  measure: (turns: readonly SnapshotTurn[], nextBefore: number | undefined, hasMore: boolean) => number,
): SnapshotPage {
  const flat: { readonly turn: SnapshotTurn; readonly entry: SnapshotEntry }[] = []
  const seenSeq = new Set<number>()
  for (const turn of turns) {
    for (const entry of turn.entries) {
      if (before !== undefined && entry.seq >= before) continue
      if (seenSeq.has(entry.seq)) continue
      seenSeq.add(entry.seq)
      flat.push({ turn, entry })
    }
  }
  if (flat.length === 0) return { turns: [], hasMore: false }

  const shells = new Map<SnapshotTurn, number>()
  for (const item of flat) {
    if (!shells.has(item.turn)) shells.set(item.turn, Buffer.byteLength(JSON.stringify({ ...item.turn, entries: [] }), 'utf8'))
  }
  let start = flat.length
  let estimate = 0
  const counted = new Set<SnapshotTurn>()
  for (let index = flat.length - 1; index >= 0; index -= 1) {
    const item = flat[index]
    if (item === undefined) break
    let cost = Buffer.byteLength(JSON.stringify(item.entry), 'utf8') + 1
    if (!counted.has(item.turn)) {
      counted.add(item.turn)
      cost += shells.get(item.turn) ?? 0
    }
    if (start < flat.length && estimate + cost > maxBytes) break
    estimate += cost
    start = index
  }
  for (;;) {
    const oldest = flat[start]?.entry.seq
    if (oldest === undefined) return { turns: [], hasMore: false }
    const page = groupEntries(flat.slice(start))
    const hasMore = start > 0
    if (flat.length - start === 1 || measure(page, hasMore ? oldest : undefined, hasMore) <= maxBytes) {
      return hasMore ? { turns: page, nextBefore: oldest, hasMore } : { turns: page, hasMore }
    }
    start += 1
  }
}

export function oldestEntrySeq(turns: readonly SnapshotTurn[]): number | undefined {
  for (const turn of turns) {
    const first = turn.entries[0]
    if (first !== undefined) return first.seq
  }
  return undefined
}

export function turnsAbove(turns: readonly SnapshotTurn[], watermark: number): SnapshotTurn[] {
  const kept: { readonly turn: SnapshotTurn; readonly entry: SnapshotEntry }[] = []
  const seenSeq = new Set<number>()
  for (const turn of turns) {
    for (const entry of turn.entries) {
      if (entry.seq <= watermark || seenSeq.has(entry.seq)) continue
      seenSeq.add(entry.seq)
      kept.push({ turn, entry })
    }
  }
  return groupEntries(kept)
}

function groupEntries(items: readonly { readonly turn: SnapshotTurn; readonly entry: SnapshotEntry }[]): SnapshotTurn[] {
  const page: SnapshotTurn[] = []
  let current: SnapshotTurn | undefined
  let entries: SnapshotEntry[] = []
  for (const item of items) {
    if (current !== item.turn) {
      if (current !== undefined) page.push({ ...current, entries })
      current = item.turn
      entries = []
    }
    entries.push(item.entry)
  }
  if (current !== undefined) page.push({ ...current, entries })
  return page
}

function snapshotEntryOf(record: unknown): SnapshotEntry | undefined {
  const event = isRecord(record) ? record.event : undefined
  if (!isRecord(event)) return undefined
  if (typeof event.type !== 'string' || typeof event.seq !== 'number') return undefined
  const actor = event.type === 'user/message' ? actorOf(event.data) : undefined
  return {
    seq: event.seq,
    time: typeof event.time === 'number' ? event.time : 0,
    type: event.type,
    data: event.data,
    ...(actor === undefined ? {} : { actor }),
  }
}
