import { randomBytes } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { FRAME_DEFLATE_MIN_BYTES, MAX_FRAME_BYTES } from './envelope.ts'
import { CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE } from './protocol.ts'

export { CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE }

export const FRAME_PACKET_CHUNK_CHARS = 64 * 1024
export const FRAME_PACKET_MAX_CHUNKS = 256
export const FRAME_PACKET_MAX_PENDING = 8
export const FRAME_PACKET_MAX_RETAINED_CHARS = MAX_FRAME_BYTES + 1024
export const FRAME_PACKET_PREFIX = '{"t":"pkt","v":1,'
export const PACKET_ID_RE = /^[A-Za-z0-9_-]{8,32}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

export function isFramePacketText(text: string): boolean {
  return text.startsWith(FRAME_PACKET_PREFIX)
}

function safeBoundary(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const before = text.charCodeAt(end - 1)
  const after = text.charCodeAt(end)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? end - 1 : end
}

export function encodeFramePackets(text: string, input: boolean | { readonly compress?: boolean; readonly id?: string } = {}): string[] {
  const options = typeof input === 'boolean' ? { compress: input } : input
  const compress = options.compress !== false
  const rawBytes = Buffer.byteLength(text, 'utf8')
  if (rawBytes > MAX_FRAME_BYTES) throw new Error('frame exceeds the protocol byte budget')
  let body = text
  let encoding: 'raw' | 'deflate' = 'raw'
  if (compress && rawBytes >= FRAME_DEFLATE_MIN_BYTES) {
    const encoded = deflateRawSync(Buffer.from(text, 'utf8'), { level: 6 }).toString('base64url')
    if (encoded.length + 160 < rawBytes) {
      body = encoded
      encoding = 'deflate'
    }
  }
  if (encoding === 'raw' && text.length <= FRAME_PACKET_CHUNK_CHARS) return [text]
  const parts: string[] = []
  let start = 0
  while (start < body.length) {
    const end = safeBoundary(body, Math.min(body.length, start + FRAME_PACKET_CHUNK_CHARS))
    if (end <= start) throw new Error('frame packet boundary made no progress')
    parts.push(body.slice(start, end))
    start = end
  }
  if (parts.length === 0 || parts.length > FRAME_PACKET_MAX_CHUNKS) throw new Error('frame needs too many packets')
  const id = options.id ?? randomBytes(8).toString('base64url')
  if (!PACKET_ID_RE.test(id)) throw new Error('frame packet id is invalid')
  return parts.map((part, i) => JSON.stringify({ t: 'pkt', v: 1, e: encoding, id, i, n: parts.length, d: part }))
}

export type FramePacketResult =
  | { readonly kind: 'frame'; readonly text: string }
  | { readonly kind: 'pending' }
  | { readonly kind: 'invalid' }

interface Pending {
  readonly encoding: 'raw' | 'deflate'
  readonly total: number
  readonly parts: string[]
  chars: number
}

export class FramePacketAssembler {
  readonly #pending = new Map<string, Pending>()
  #retained = 0
  #lastError = ''

  get pendingCount(): number {
    return this.#pending.size
  }

  get lastError(): string {
    return this.#lastError
  }

  reset(): void {
    this.#pending.clear()
    this.#retained = 0
    this.#lastError = ''
  }

  accept(text: string, options: { readonly rawOnly?: boolean } = {}): FramePacketResult {
    if (!isFramePacketText(text)) return { kind: 'frame', text }
    const invalid = (reason: string): FramePacketResult => {
      this.#lastError = reason
      return { kind: 'invalid' }
    }
    let value: unknown
    try { value = JSON.parse(text) } catch { return invalid('packet is not JSON') }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid('packet is not an object')
    const row = value as Record<string, unknown>
    const encoding = row.e
    const id = row.id
    const index = row.i
    const total = row.n
    const data = row.d
    if (row.t !== 'pkt' || row.v !== 1 || (encoding !== 'raw' && encoding !== 'deflate')
      || typeof id !== 'string' || !PACKET_ID_RE.test(id) || typeof data !== 'string' || data === ''
      || !Number.isSafeInteger(index) || !Number.isSafeInteger(total)
      || (index as number) < 0 || (total as number) < 1 || (total as number) > FRAME_PACKET_MAX_CHUNKS
      || (index as number) >= (total as number)) {
      return invalid('packet fields are invalid')
    }
    if (options.rawOnly === true && encoding !== 'raw') return invalid('uplink packets must use raw encoding')
    const i = index as number
    const n = total as number
    let entry = this.#pending.get(id)
    if (entry === undefined) {
      if (this.#pending.size >= FRAME_PACKET_MAX_PENDING) return invalid('too many concurrent packet frames')
      entry = { encoding, total: n, parts: [], chars: 0 }
      this.#pending.set(id, entry)
    } else if (entry.encoding !== encoding || entry.total !== n) {
      this.discard(id)
      return invalid('packet metadata conflicts with its pending frame')
    }
    if (i !== entry.parts.length) {
      this.discard(id)
      return invalid('packet index is out of order')
    }
    if (this.#retained + data.length > FRAME_PACKET_MAX_RETAINED_CHARS) {
      this.discard(id)
      return invalid('packet retention budget exceeded')
    }
    entry.parts.push(data)
    entry.chars += data.length
    this.#retained += data.length
    if (entry.parts.length !== entry.total) return { kind: 'pending' }
    this.#pending.delete(id)
    this.#retained -= entry.chars
    let decoded: string
    try {
      if (entry.encoding === 'raw') {
        decoded = entry.parts.join('')
      } else {
        const joined = entry.parts.join('')
        if (!BASE64URL_RE.test(joined) || joined.length % 4 === 1) return invalid('packet compression is not base64url')
        const bytes = Buffer.from(joined, 'base64url')
        if (bytes.toString('base64url') !== joined) return invalid('packet compression is not canonical base64url')
        decoded = inflateRawSync(bytes, { maxOutputLength: MAX_FRAME_BYTES }).toString('utf8')
      }
    } catch { return invalid('packet decompression failed or exceeded the budget') }
    if (Buffer.byteLength(decoded, 'utf8') > MAX_FRAME_BYTES || !decoded.startsWith('{') || decoded.startsWith(FRAME_PACKET_PREFIX)) {
      return invalid('packet expands past the limit or nests packets')
    }
    return { kind: 'frame', text: decoded }
  }

  private discard(id: string): void {
    const entry = this.#pending.get(id)
    if (entry === undefined) return
    this.#retained -= entry.chars
    this.#pending.delete(id)
  }
}

export type PacketLane = 'control' | 'interactive' | 'events' | 'history' | 'background'

type ScheduledLane = Exclude<PacketLane, 'control'>
const SCHEDULED_LANES: readonly ScheduledLane[] = ['interactive', 'events', 'history', 'background']

const ORDERED_WRITE_METHODS: ReadonlySet<string> = new Set([
  'session.prompt', 'session.interrupt', 'approval.resolve', 'question.answer',
  'session.delete', 'files.writeBytes',
  'session.rename', 'session.pin', 'session.unpin', 'session.archive', 'session.unarchive',
  'session.setPermission', 'session.setModel', 'session.setEffort', 'session.create',
  'session.fork', 'session.command', 'session.queue.update', 'session.queue.resume',
  'jobs.kill', 'devices.revoke', 'pair.begin', 'pair.finish', 'relay.grant',
  'push.register', 'ui.event', 'schedule.create', 'schedule.edit', 'schedule.run',
  'schedule.deleteInactive', 'squads.runMember', 'squads.runSquad', 'terminal.create',
  'terminal.input', 'terminal.close', 'terminal.rename', 'terminal.handBack',
  'terminal.attach', 'terminal.detach', 'session.fileStage',
])

const INTERACTIVE_READ_METHODS: ReadonlySet<string> = new Set([
  'hello', 'approval.list', 'question.list', 'devices.list', 'session.permissions',
  'session.models', 'presets.list', 'workspace.list', 'session.titles', 'usage.session',
  'usage.balance', 'host.readiness', 'jobs.list', 'session.queue', 'squads.list',
  'plugins.list', 'diagnostics.link', 'schedule.deliveryLimits',
])

const HISTORY_READ_METHODS: ReadonlySet<string> = new Set([
  'session.history', 'session.history.deep', 'session.attachment', 'session.attachment.path',
])

const BACKGROUND_READ_METHODS: ReadonlySet<string> = new Set([
  'session.snapshot', 'session.list', 'files.list', 'files.read', 'files.stat',
  'files.readBytes', 'files.search', 'search.global', 'session.fileReferences',
  'squads.state', 'squads.runs', 'usage.stats', 'session.commands', 'terminal.list',
  'terminal.shells', 'schedule.list', 'schedule.catalog',
])

export function isOrderedWriteMethod(method: string): boolean {
  return ORDERED_WRITE_METHODS.has(method)
}

export function responsePacketLane(method: string): PacketLane {
  if (ORDERED_WRITE_METHODS.has(method)) return 'events'
  if (INTERACTIVE_READ_METHODS.has(method)) return 'interactive'
  if (HISTORY_READ_METHODS.has(method)) return 'history'
  if (BACKGROUND_READ_METHODS.has(method)) return 'background'
  return 'events'
}

interface ScheduledTask {
  readonly parts: string[]
  cursor: number
  readonly orderedWrite: boolean
}

export const FRAME_PACKET_SCHEDULER_BATCH_SLICES = 4
export const FRAME_PACKET_SCHEDULER_SHORT_INTERLEAVE = 8
export const FRAME_PACKET_MAX_QUEUED_ITEMS = 160
export const FRAME_PACKET_MAX_QUEUED_CHARS = 16 * 1024 * 1024

export interface FramePacketSchedulerOptions {
  readonly send: (part: string) => boolean
  readonly onDrop?: (reason: string) => void
  readonly scheduleTask?: (fn: () => void) => void
  readonly encode?: (text: string) => string[]
  readonly batchSlices?: number
  readonly maxQueuedItems?: number
  readonly maxQueuedChars?: number
}

// Only one multi-piece task may fragment at a time, so the peer never holds more than one
// unfinished packet id or more than one logical frame's retained characters. Short single-part
// frames from other lanes may interleave between batches without opening any new packet id.
export class FramePacketScheduler {
  readonly #options: FramePacketSchedulerOptions
  readonly #queues: Record<ScheduledLane, ScheduledTask[]> = {
    interactive: [], events: [], history: [], background: [],
  }
  #activeBulk: ScheduledTask | undefined
  #activeLane: ScheduledLane | undefined
  #shortCursor = 0
  #queuedOrderedWrites = 0
  #scheduled = false
  #disposed = false
  #generation = 0
  #laneCursor = 0
  #queuedItems = 0
  #queuedChars = 0

  constructor(options: FramePacketSchedulerOptions) {
    this.#options = options
  }

  get pendingTasks(): number {
    let count = 0
    for (const lane of SCHEDULED_LANES) count += this.#queues[lane].length
    if (this.#activeBulk !== undefined) count += 1
    return count
  }

  get queuedOrderedWrites(): number {
    return this.#queuedOrderedWrites
  }

  push(text: string, lane: PacketLane, orderedWrite = false): boolean {
    if (this.#disposed) return false
    if (lane === 'control') return this.#safeSend(text, 'control transport write failed')
    let parts: string[]
    try { parts = (this.#options.encode ?? encodeFramePackets)(text) } catch {
      this.#options.onDrop?.('could not encode scheduled frame')
      return false
    }
    if (!Array.isArray(parts) || parts.length === 0) {
      this.#options.onDrop?.('could not encode scheduled frame')
      return false
    }
    let chars = 0
    for (const part of parts) chars += part.length
    const maxItems = boundedLimit(this.#options.maxQueuedItems, FRAME_PACKET_MAX_QUEUED_ITEMS)
    const maxChars = boundedLimit(this.#options.maxQueuedChars, FRAME_PACKET_MAX_QUEUED_CHARS)
    if (this.#queuedItems + parts.length > maxItems || this.#queuedChars + chars > maxChars) {
      this.#options.onDrop?.('scheduled frame queue budget exceeded')
      return false
    }
    this.#queues[lane].push({ parts, cursor: 0, orderedWrite })
    this.#queuedItems += parts.length
    this.#queuedChars += chars
    if (orderedWrite) this.#queuedOrderedWrites += 1
    this.#kick()
    return true
  }

  reset(): void {
    this.#generation += 1
    for (const lane of SCHEDULED_LANES) this.#queues[lane].length = 0
    this.#activeBulk = undefined
    this.#activeLane = undefined
    this.#shortCursor = 0
    this.#queuedItems = 0
    this.#queuedChars = 0
    this.#queuedOrderedWrites = 0
    this.#scheduled = false
  }

  dispose(): void {
    this.reset()
    this.#disposed = true
  }

  #safeSend(part: string, failureReason: string): boolean {
    try {
      if (this.#options.send(part)) return true
    } catch {
      // Report a static reason; transport errors must never leak frame content into logs.
    }
    this.#options.onDrop?.(failureReason)
    return false
  }

  #kick(): void {
    if (this.#scheduled || this.#disposed) return
    if (this.#activeBulk === undefined && this.pendingTasks === 0) return
    this.#scheduled = true
    const generation = this.#generation
    const schedule = this.#options.scheduleTask ?? ((fn: () => void) => { setImmediate(fn) })
    schedule(() => {
      if (generation !== this.#generation || this.#disposed) return
      this.#scheduled = false
      this.#pumpStep()
    })
  }

  #isPlainShortHead(lane: ScheduledLane): boolean {
    const head = this.#queues[lane][0]
    return head !== undefined && head.parts.length === 1 && !isFramePacketText(head.parts[0]!)
  }

  #emitShortHead(lane: ScheduledLane): boolean {
    if (!this.#isPlainShortHead(lane)) return false
    const task = this.#queues[lane].shift()!
    const part = task.parts[0]!
    this.#queuedItems -= 1
    this.#queuedChars -= part.length
    if (task.orderedWrite) this.#queuedOrderedWrites -= 1
    this.#safeSend(part, 'scheduled transport write failed')
    return true
  }

  // Only unfragmented non-pkt short frames may interleave, so peer pkt retention never exceeds the single active bulk frame.
  // Independent short cursor rotates one head per lane visit so continuous interactive traffic cannot starve background.
  #interleaveShortHeads(exclude: ScheduledLane | undefined): number {
    let sent = 0
    let visited = 0
    const budget = FRAME_PACKET_SCHEDULER_SHORT_INTERLEAVE
    const maxVisits = budget * SCHEDULED_LANES.length
    while (sent < budget && visited < maxVisits) {
      const laneIndex = this.#shortCursor
      this.#shortCursor = (this.#shortCursor + 1) % SCHEDULED_LANES.length
      visited += 1
      const lane = SCHEDULED_LANES[laneIndex]!
      if (lane === exclude) continue
      if (this.#emitShortHead(lane)) sent += 1
    }
    return sent
  }

  #selectNextFragment(): void {
    for (let offset = 0; offset < SCHEDULED_LANES.length; offset += 1) {
      const laneIndex = (this.#laneCursor + offset) % SCHEDULED_LANES.length
      const lane = SCHEDULED_LANES[laneIndex]!
      if (this.#isPlainShortHead(lane)) continue
      const head = this.#queues[lane][0]
      if (head === undefined) continue
      this.#queues[lane].shift()
      this.#activeBulk = head
      this.#activeLane = lane
      this.#laneCursor = (laneIndex + 1) % SCHEDULED_LANES.length
      return
    }
  }

  #pumpStep(): void {
    this.#interleaveShortHeads(this.#activeLane)
    if (this.#activeBulk === undefined) this.#selectNextFragment()
    const bulk = this.#activeBulk
    if (bulk !== undefined) {
      const limit = boundedLimit(this.#options.batchSlices, FRAME_PACKET_SCHEDULER_BATCH_SLICES)
      let emitted = 0
      while (emitted < limit && bulk.cursor < bulk.parts.length) {
        const part = bulk.parts[bulk.cursor]!
        bulk.cursor += 1
        this.#queuedItems -= 1
        this.#queuedChars -= part.length
        emitted += 1
        this.#safeSend(part, 'scheduled transport write failed')
      }
      if (bulk.cursor >= bulk.parts.length) {
        if (bulk.orderedWrite) this.#queuedOrderedWrites -= 1
        this.#activeBulk = undefined
        this.#activeLane = undefined
      } else {
        this.#interleaveShortHeads(this.#activeLane)
      }
    }
    this.#kick()
  }
}

function boundedLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}
