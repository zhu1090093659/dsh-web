// Bidirectional terminal bridging over DSH terminalController Remote endpoints and gateway stream uplink.
// Never spawns shells here: the host owns every process. Detaching or losing the socket cancels only the
// attachment stream (the process survives and unread input is dropped, never replayed); only close kills.
// Input payloads (keystrokes, paste, terminal protocol replies) and screen contents are never logged.

import { failureText, errorCodeOf } from './gateway-errors.ts'
import {
  CODE_INTERNAL,
  CODE_INVALID_ARGS,
  CODE_SESSION_NOT_FOLLOWABLE,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_CREATE,
  METHOD_TERMINAL_DETACH,
  METHOD_TERMINAL_HAND_BACK,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_RENAME,
  METHOD_TERMINAL_SHELLS,
  TOPIC_TERMINAL_FRAME,
} from './protocol.ts'
import { wireArgs, type BridgeGateway, type GatewayPeer } from './wire.ts'

export const TERMINAL_UPLINK_MAX_BYTES = 256 * 1024
export const TERMINAL_UPLINK_FRAME_OVERHEAD_BYTES = 64
export const TERMINAL_DEFAULT_MAX_INPUT_BYTES = 64 * 1024
export const TERMINAL_DEFAULT_MAX_COLS = 500
export const TERMINAL_DEFAULT_MAX_ROWS = 200
export const TERMINAL_MAX_ATTACHMENTS = 16
export const TERMINAL_MAX_TRACKED_CLIENT_SEQUENCES = 4096
export const TERMINAL_INPUT_COMMAND_BURST = 120
export const TERMINAL_INPUT_COMMAND_RATE_PER_SEC = 60
export const TERMINAL_INPUT_BYTE_BURST = 256 * 1024
export const TERMINAL_INPUT_BYTE_RATE_PER_SEC = 128 * 1024
export const TERMINAL_ID_MAX_CHARS = 128
export const TERMINAL_TITLE_MAX_CHARS = 120
export const TERMINAL_MAX_DIMENSION = 10_000

export const CODE_TERMINAL_UNAVAILABLE = 'terminal-unavailable'
export const CODE_TERMINAL_NOT_ATTACHED = 'terminal-not-attached'
export const CODE_TERMINAL_INPUT_OVERFLOW = 'terminal-input-overflow'
export const CODE_TERMINAL_ATTACHMENT_LIMIT = 'terminal-attachment-limit'
export const CODE_RATE_LIMITED = 'rate-limited'

export type TerminalInputItem =
  | { readonly type: 'write'; readonly sequence: number; readonly data: string; readonly typed?: boolean }
  | { readonly type: 'resize'; readonly sequence: number; readonly cols: number; readonly rows: number }

interface InputLimits {
  readonly maxInputBytes: number
  readonly maxCols: number
  readonly maxRows: number
}

const DEFAULT_LIMITS: InputLimits = {
  maxInputBytes: TERMINAL_DEFAULT_MAX_INPUT_BYTES,
  maxCols: TERMINAL_DEFAULT_MAX_COLS,
  maxRows: TERMINAL_DEFAULT_MAX_ROWS,
}

export type TerminalOutcome = { readonly ok: true; readonly r: unknown } | { readonly ok: false; readonly code: string; readonly msg: string }
type Failure = { readonly ok: false; readonly code: string; readonly msg: string }

export interface TerminalServiceOptions {
  readonly gateway: BridgeGateway
  readonly ownerPeer: GatewayPeer
  readonly now: () => number
  readonly log: (message: string) => void
  readonly unfollowable: (sessionId: string) => Promise<string | undefined>
  readonly emit: (topic: string, payload: unknown) => boolean
  readonly hasEndpoint?: (endpoint: string) => boolean
}

const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'method-unavailable', 'gateway/method-unavailable',
  'invocation-unavailable', 'gateway/invocation-unavailable',
  'definition-unavailable', 'gateway/definition-unavailable',
])

function refusal(code: string, msg: string): Failure {
  return { ok: false, code, msg }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown, maxChars = TERMINAL_ID_MAX_CHARS): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= maxChars ? value : undefined
}

function intIn(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined
}

/** Bounded pull-based FIFO feeding invocation.uplink(). Unread items are dropped on close/return, never replayed. */
export class TerminalUplinkQueue implements AsyncIterable<TerminalInputItem> {
  readonly #maxBytes: number
  readonly #items: Array<{ readonly item: TerminalInputItem; readonly bytes: number }> = []
  #bytes = 0
  #ended = false
  #closed = false
  #waiter: ((result: IteratorResult<TerminalInputItem>) => void) | undefined

  constructor(maxBytes = TERMINAL_UPLINK_MAX_BYTES) {
    this.#maxBytes = maxBytes
  }

  get sizeBytes(): number {
    return this.#bytes
  }

  get closed(): boolean {
    return this.#closed || this.#ended
  }

  push(item: TerminalInputItem): { readonly ok: true } | { readonly ok: false; readonly code: typeof CODE_TERMINAL_INPUT_OVERFLOW | typeof CODE_TERMINAL_NOT_ATTACHED } {
    if (this.#closed || this.#ended) return { ok: false, code: CODE_TERMINAL_NOT_ATTACHED }
    const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8')
    if (this.#bytes + bytes > this.#maxBytes) return { ok: false, code: CODE_TERMINAL_INPUT_OVERFLOW }
    const waiter = this.#waiter
    if (waiter !== undefined) {
      this.#waiter = undefined
      waiter({ done: false, value: item })
    } else {
      this.#items.push({ item, bytes })
      this.#bytes += bytes
    }
    return { ok: true }
  }

  next(): Promise<IteratorResult<TerminalInputItem>> {
    const head = this.#items.shift()
    if (head !== undefined) {
      this.#bytes -= head.bytes
      return Promise.resolve({ done: false, value: head.item })
    }
    if (this.#closed || this.#ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise<IteratorResult<TerminalInputItem>>((resolve) => { this.#waiter = resolve })
  }

  /** Client half-close: drain already queued items, then finish cleanly. */
  end(): void {
    if (this.#ended) return
    this.#ended = true
    if (this.#items.length === 0) this.#wakeDone()
  }

  /** Immediate close (detach, disconnect, replacement): drop every unread item and finish pending reads. */
  close(): void {
    this.#items.length = 0
    this.#bytes = 0
    this.#ended = true
    this.#wakeDone()
  }

  [Symbol.asyncIterator](): AsyncIterator<TerminalInputItem> {
    return {
      next: () => this.next(),
      return: () => {
        this.close()
        return Promise.resolve({ done: true, value: undefined })
      },
    }
  }

  #wakeDone(): void {
    const waiter = this.#waiter
    if (waiter === undefined) return
    this.#waiter = undefined
    waiter({ done: true, value: undefined })
  }
}

class TokenBucket {
  #tokens: number
  #lastAt: number | undefined

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
  ) {
    this.#tokens = capacity
  }

  refill(now: number): number {
    if (this.#lastAt === undefined) {
      this.#lastAt = now
      return this.#tokens
    }
    const elapsedMs = Math.max(0, now - this.#lastAt)
    this.#tokens = Math.min(this.capacity, this.#tokens + (elapsedMs / 1000) * this.refillPerSecond)
    this.#lastAt = now
    return this.#tokens
  }

  commit(cost: number): void {
    this.#tokens -= cost
  }
}

interface Attachment {
  readonly id: string
  readonly agentId: string
  readonly sessionId: string
  readonly controller: AbortController
  readonly uplink: TerminalUplinkQueue
  limits: InputLimits
  hostSequence: number
  lastClientSequence: number
  readonly clientSequences: Map<number, number>
  stopped: boolean
  iterator: AsyncIterator<unknown> | undefined
}

const FRAME_TYPES: ReadonlySet<string> = new Set(['snapshot', 'output', 'state', 'ack'])

export class TerminalService {
  readonly #o: TerminalServiceOptions
  readonly #attachments = new Map<string, Attachment>()
  readonly #pendingCreates = new Map<string, Promise<TerminalOutcome>>()
  readonly #commandBucket = new TokenBucket(TERMINAL_INPUT_COMMAND_BURST, TERMINAL_INPUT_COMMAND_RATE_PER_SEC)
  readonly #byteBucket = new TokenBucket(TERMINAL_INPUT_BYTE_BURST, TERMINAL_INPUT_BYTE_RATE_PER_SEC)
  #disposed = false

  constructor(options: TerminalServiceOptions) {
    this.#o = options
  }

  get activeAttachments(): number {
    return this.#attachments.size
  }

  async handle(method: string, payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    switch (method) {
      case METHOD_TERMINAL_LIST: return await this.#list(payload)
      case METHOD_TERMINAL_SHELLS: return await this.#shells(payload)
      case METHOD_TERMINAL_CREATE: return await this.#create(payload)
      case METHOD_TERMINAL_ATTACH: return await this.#attach(payload)
      case METHOD_TERMINAL_INPUT: return this.#input(payload)
      case METHOD_TERMINAL_DETACH: return this.#detach(payload)
      case METHOD_TERMINAL_CLOSE: return await this.#close(payload)
      case METHOD_TERMINAL_RENAME: return await this.#rename(payload)
      case METHOD_TERMINAL_HAND_BACK: return await this.#handBack(payload)
      default: return refusal(CODE_INTERNAL, `unsupported terminal method ${method}`)
    }
  }

  /** Socket teardown: abort every attachment stream (host detaches follower, keeps shell alive) and drop unread input. */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const attachment of this.#attachments.values()) this.#stopAttachment(attachment)
    this.#attachments.clear()
    this.#pendingCreates.clear()
  }

  #mounted(endpoint: string): boolean {
    if (this.#o.hasEndpoint === undefined) return true
    try {
      return this.#o.hasEndpoint(endpoint) !== false
    } catch {
      return true
    }
  }

  #unavailable(code: string): boolean {
    return UNAVAILABLE_CODES.has(code)
  }

  async #invokeOnce(namespace: string, method: string, request: Readonly<Record<string, unknown>>): Promise<{ readonly ok: true; readonly value: unknown } | Failure> {
    try {
      const value = await this.#o.gateway.invoke({
        namespace,
        method,
        args: wireArgs(namespace, method, request),
        peer: this.#o.ownerPeer,
      })
      return { ok: true, value }
    } catch (error) {
      const code = errorCodeOf(error, CODE_INTERNAL)
      // Only log the stable error code: never log payloads, input text or screen contents.
      this.#o.log(`terminal/${method} failed: ${code}`)
      if (this.#unavailable(code)) return refusal(CODE_TERMINAL_UNAVAILABLE, `this host serves no terminal/${method} endpoint`)
      return refusal(code, failureText(error))
    }
  }

  async #scope(sessionId: string): Promise<Failure | undefined> {
    const reason = await this.#o.unfollowable(sessionId)
    return reason === undefined ? undefined : refusal(CODE_SESSION_NOT_FOLLOWABLE, reason)
  }

  #addresses(payload: Readonly<Record<string, unknown>>): { readonly agentId: string; readonly sessionId: string } | undefined {
    const agentId = nonEmptyString(payload.agentId) ?? nonEmptyString(payload.sessionId)
    if (agentId === undefined) return undefined
    const sessionId = nonEmptyString(payload.sessionId) ?? agentId
    return { agentId, sessionId }
  }

  async #list(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const sessionId = nonEmptyString(payload.sessionId) ?? nonEmptyString(payload.agentId)
    if (sessionId === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.list requires sessionId')
    if (!this.#mounted('terminal/list')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/list endpoint')
    // terminal/list reads retained terminals without activating an Agent, so offline/pseudo session ids answer cleanly.
    const scope = await this.#scope(sessionId)
    if (scope !== undefined) return scope
    const call = await this.#invokeOnce('terminal', 'list', { sessionId })
    return call.ok ? { ok: true, r: call.value } : call
  }

  async #shells(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const addresses = this.#addresses(payload)
    if (addresses === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.shells requires agentId or sessionId')
    if (!this.#mounted('terminal/shells')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/shells endpoint')
    const scope = await this.#scope(addresses.agentId)
    if (scope !== undefined) return scope
    const call = await this.#invokeOnce('terminal', 'shells', { agentId: addresses.agentId })
    return call.ok ? { ok: true, r: call.value } : call
  }

  async #create(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const addresses = this.#addresses(payload)
    if (addresses === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.create requires agentId or sessionId')
    const req = isRecord(payload.request) ? payload.request : payload
    const id = nonEmptyString(req.id, TERMINAL_ID_MAX_CHARS)
    const cols = intIn(req.cols, 2, TERMINAL_MAX_DIMENSION)
    const rows = intIn(req.rows, 1, TERMINAL_MAX_DIMENSION)
    if (id === undefined || !/^[\w-]+$/u.test(id) || cols === undefined || rows === undefined) {
      return refusal(CODE_INVALID_ARGS, 'terminal.create requires a [A-Za-z0-9_-]{1,128} id, integer cols >= 2 and rows >= 1')
    }
    let shellPath: string | undefined
    if (req.shellPath !== undefined) {
      shellPath = nonEmptyString(req.shellPath, 4096)
      if (shellPath === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.create shellPath must be a non-empty path')
    }
    if (!this.#mounted('terminal/create')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/create endpoint')
    const key = `${addresses.agentId}\u0000${id}`
    const pending = this.#pendingCreates.get(key)
    if (pending !== undefined) return await pending
    const run = async (): Promise<TerminalOutcome> => {
      const scope = await this.#scope(addresses.agentId)
      if (scope !== undefined) return scope
      if (this.#disposed) return refusal(CODE_TERMINAL_NOT_ATTACHED, 'connection closed before create completed')
      // Host create is idempotent for an open caller-generated id; invoke once and never blind-retry.
      const call = await this.#invokeOnce('terminal', 'create', {
        agentId: addresses.agentId,
        request: { id, cols, rows, ...(shellPath === undefined ? {} : { shellPath }) },
      })
      return call.ok ? { ok: true, r: call.value } : call
    }
    const promise = run().finally(() => {
      if (this.#pendingCreates.get(key) === promise) this.#pendingCreates.delete(key)
    })
    this.#pendingCreates.set(key, promise)
    return await promise
  }

  async #environmentLimits(agentId: string): Promise<InputLimits> {
    if (!this.#mounted('terminal/environment')) return DEFAULT_LIMITS
    try {
      const value = await this.#o.gateway.invoke({
        namespace: 'terminal',
        method: 'environment',
        args: wireArgs('terminal', 'environment', { agentId }),
        peer: this.#o.ownerPeer,
      })
      if (!isRecord(value)) return DEFAULT_LIMITS
      return {
        maxInputBytes: intIn(value.maxInputBytes, 1, Number.MAX_SAFE_INTEGER) ?? DEFAULT_LIMITS.maxInputBytes,
        maxCols: intIn(value.maxCols, 2, TERMINAL_MAX_DIMENSION) ?? DEFAULT_LIMITS.maxCols,
        maxRows: intIn(value.maxRows, 1, TERMINAL_MAX_DIMENSION) ?? DEFAULT_LIMITS.maxRows,
      }
    } catch {
      return DEFAULT_LIMITS
    }
  }

  async #attach(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const addresses = this.#addresses(payload)
    const id = nonEmptyString(payload.id, TERMINAL_ID_MAX_CHARS)
    if (addresses === undefined || id === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.attach requires id and agentId or sessionId')
    if (!this.#mounted('terminal/attach')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/attach endpoint')
    const scope = await this.#scope(addresses.agentId)
    if (scope !== undefined) return scope
    const limits = await this.#environmentLimits(addresses.agentId)
    if (this.#disposed) return refusal(CODE_TERMINAL_NOT_ATTACHED, 'connection closed before attach completed')

    const existing = this.#attachments.get(id)
    if (existing !== undefined) {
      this.#attachments.delete(id)
      existing.stopped = true
      this.#stopAttachment(existing)
    }
    if (this.#attachments.size >= TERMINAL_MAX_ATTACHMENTS) {
      return refusal(CODE_TERMINAL_ATTACHMENT_LIMIT, `at most ${TERMINAL_MAX_ATTACHMENTS} terminals may be attached on one connection`)
    }

    const attachment: Attachment = {
      id,
      agentId: addresses.agentId,
      sessionId: addresses.sessionId,
      controller: new AbortController(),
      uplink: new TerminalUplinkQueue(TERMINAL_UPLINK_MAX_BYTES),
      limits,
      hostSequence: 0,
      lastClientSequence: 0,
      clientSequences: new Map(),
      stopped: false,
      iterator: undefined,
    }
    this.#attachments.set(id, attachment)

    let stream: AsyncIterable<unknown>
    try {
      stream = await this.#o.gateway.stream({
        namespace: 'terminal',
        method: 'attach',
        args: wireArgs('terminal', 'attach', { agentId: addresses.agentId, id }),
        peer: this.#o.ownerPeer,
        signal: attachment.controller.signal,
        uplink: attachment.uplink,
        uplinkWindow: {
          maxBytes: TERMINAL_UPLINK_MAX_BYTES,
          frameOverheadBytes: TERMINAL_UPLINK_FRAME_OVERHEAD_BYTES,
        },
      })
    } catch (error) {
      if (this.#attachments.get(id) === attachment) this.#attachments.delete(id)
      attachment.stopped = true
      attachment.uplink.close()
      const code = errorCodeOf(error, CODE_INTERNAL)
      this.#o.log(`terminal/attach failed: ${code}`)
      if (this.#unavailable(code)) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/attach endpoint')
      return refusal(code, failureText(error))
    }

    if (attachment.stopped || this.#disposed || attachment.controller.signal.aborted || this.#attachments.get(id) !== attachment) {
      await this.#closeIterable(stream)
      return refusal(CODE_TERMINAL_NOT_ATTACHED, `terminal ${id} attachment was cancelled before opening`)
    }

    attachment.iterator = stream[Symbol.asyncIterator]()
    void this.#pump(attachment)
    return { ok: true, r: { ok: true, attached: true, id, sessionId: attachment.sessionId } }
  }

  async #pump(attachment: Attachment): Promise<void> {
    const iterator = attachment.iterator
    if (iterator === undefined) return
    let failure: unknown
    let failed = false
    try {
      while (!attachment.stopped && !attachment.controller.signal.aborted && !this.#disposed) {
        const step = await iterator.next()
        // Never emit after abort, replacement or disposal (host may still deliver one in-flight frame).
        if (attachment.stopped || attachment.controller.signal.aborted || this.#disposed) break
        if (step.done === true) break
        const frame = step.value
        if (!isRecord(frame) || typeof frame.type !== 'string' || !FRAME_TYPES.has(frame.type)) continue
        const payload = this.#projectFrame(attachment, frame)
        this.#o.emit(TOPIC_TERMINAL_FRAME, payload)
      }
    } catch (error) {
      if (!attachment.stopped && !attachment.controller.signal.aborted && !this.#disposed) {
        failed = true
        failure = error
      }
    } finally {
      attachment.uplink.close()
      if (!attachment.controller.signal.aborted) attachment.controller.abort()
      void this.#closeIterator(iterator)
      if (this.#attachments.get(attachment.id) === attachment) this.#attachments.delete(attachment.id)
      if (!attachment.stopped) {
        attachment.stopped = true
        const code = failed ? errorCodeOf(failure, CODE_INTERNAL) : undefined
        if (code !== undefined) this.#o.log(`terminal/attach stream ended with error for ${attachment.id}: ${code}`)
        this.#o.emit(TOPIC_TERMINAL_FRAME, {
          id: attachment.id,
          sessionId: attachment.sessionId,
          type: 'end',
          reason: failed && code !== undefined && !isCancelledCode(code) ? 'error' : 'ended',
          ...(failed && code !== undefined && !isCancelledCode(code) ? { code, msg: failureText(failure) } : {}),
        })
      }
    }
  }

  #projectFrame(attachment: Attachment, frame: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {
      id: attachment.id,
      sessionId: attachment.sessionId,
      type: frame.type,
    }
    if (typeof frame.sequence === 'number' && Number.isSafeInteger(frame.sequence)) out.sequence = frame.sequence
    if (typeof frame.screen === 'string') out.screen = frame.screen
    if (typeof frame.data === 'string') out.data = frame.data
    if (isRecord(frame.info)) out.info = frame.info
    if (typeof frame.writable === 'boolean') out.writable = frame.writable
    if (isRecord(frame.inputWindow)) out.inputWindow = frame.inputWindow
    if (frame.refusal === 'read-only' || frame.refusal === 'not-running') out.refusal = frame.refusal
    if (frame.type === 'ack' && typeof out.sequence === 'number') {
      const clientSequence = attachment.clientSequences.get(out.sequence)
      attachment.clientSequences.delete(out.sequence)
      if (clientSequence !== undefined) out.clientSequence = clientSequence
    }
    return out
  }

  /** Synchronous validation and bounded enqueue: arrival order on one WebSocket is preserved without await races. */
  #input(payload: Readonly<Record<string, unknown>>): TerminalOutcome {
    const id = nonEmptyString(payload.id, TERMINAL_ID_MAX_CHARS)
    if (id === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.input requires id')
    const attachment = this.#attachments.get(id)
    if (attachment === undefined || attachment.stopped) {
      return refusal(CODE_TERMINAL_NOT_ATTACHED, `terminal ${id} is not attached on this connection`)
    }

    if (payload.type !== undefined && payload.type !== 'write' && payload.type !== 'resize') {
      return refusal(CODE_INVALID_ARGS, 'terminal.input type must be write or resize')
    }
    const kind: 'write' | 'resize' = payload.type === 'write'
      ? 'write'
      : payload.type === 'resize'
        ? 'resize'
        : (typeof payload.data === 'string' ? 'write' : 'resize')

    let data: string | undefined
    let typed: boolean | undefined
    let cols: number | undefined
    let rows: number | undefined
    let dataBytes = 0
    if (kind === 'write') {
      if (typeof payload.data !== 'string') return refusal(CODE_INVALID_ARGS, 'terminal.input write requires a string data field')
      data = payload.data
      dataBytes = Buffer.byteLength(data, 'utf8')
      if (dataBytes > attachment.limits.maxInputBytes) {
        return refusal(CODE_INVALID_ARGS, `terminal.input write exceeds the ${attachment.limits.maxInputBytes} byte input limit`)
      }
      if (payload.typed !== undefined && typeof payload.typed !== 'boolean') {
        return refusal(CODE_INVALID_ARGS, 'terminal.input typed must be a boolean when present')
      }
      typed = payload.typed as boolean | undefined
    } else {
      cols = intIn(payload.cols, 2, attachment.limits.maxCols)
      rows = intIn(payload.rows, 1, attachment.limits.maxRows)
      if (cols === undefined || rows === undefined) {
        return refusal(CODE_INVALID_ARGS, `terminal.input resize requires integer cols within 2..${attachment.limits.maxCols} and rows within 1..${attachment.limits.maxRows}`)
      }
      dataBytes = 16
    }

    let clientSequence: number | undefined
    if (payload.sequence !== undefined) {
      clientSequence = intIn(payload.sequence, 1, Number.MAX_SAFE_INTEGER)
      if (clientSequence === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.input sequence must be a positive safe integer')
      // Idempotent client retry: a sequence already delivered on this attachment is never written twice.
      if (clientSequence <= attachment.lastClientSequence) {
        return { ok: true, r: { ok: true, duplicate: true, sequence: clientSequence } }
      }
    }

    const now = this.#o.now()
    const commandTokens = this.#commandBucket.refill(now)
    const byteTokens = this.#byteBucket.refill(now)
    if (commandTokens < 1 || byteTokens < dataBytes) {
      return refusal(CODE_RATE_LIMITED, 'terminal.input exceeded the per-connection input rate limit')
    }

    const previousHostSequence = attachment.hostSequence
    const previousClientSequence = attachment.lastClientSequence
    const hostSequence = attachment.hostSequence + 1
    const item: TerminalInputItem = kind === 'write'
      ? { type: 'write', sequence: hostSequence, data: data as string, ...(typed === undefined ? {} : { typed }) }
      : { type: 'resize', sequence: hostSequence, cols: cols as number, rows: rows as number }

    const pushed = attachment.uplink.push(item)
    if (!pushed.ok) {
      // Roll back numbering so host sequence stays consecutive (1..N) after a refused push.
      attachment.hostSequence = previousHostSequence
      attachment.lastClientSequence = previousClientSequence
      return refusal(pushed.code, pushed.code === CODE_TERMINAL_INPUT_OVERFLOW
        ? 'terminal input buffer is full; retry after host acknowledgements drain it'
        : `terminal ${id} attachment is closed`)
    }

    this.#commandBucket.commit(1)
    this.#byteBucket.commit(dataBytes)
    attachment.hostSequence = hostSequence
    if (clientSequence !== undefined) {
      attachment.lastClientSequence = clientSequence
      attachment.clientSequences.set(hostSequence, clientSequence)
      while (attachment.clientSequences.size > TERMINAL_MAX_TRACKED_CLIENT_SEQUENCES) {
        const oldest = attachment.clientSequences.keys().next()
        if (oldest.done === true) break
        attachment.clientSequences.delete(oldest.value)
      }
    }
    return {
      ok: true,
      r: { ok: true, sequence: hostSequence, ...(clientSequence === undefined ? {} : { clientSequence }) },
    }
  }

  #findScopedAttachment(payload: Readonly<Record<string, unknown>>, id: string): Attachment | undefined {
    const attachment = this.#attachments.get(id)
    if (attachment === undefined) return undefined
    const sessionId = nonEmptyString(payload.sessionId)
    const agentId = nonEmptyString(payload.agentId)
    if (sessionId !== undefined && sessionId !== attachment.sessionId && sessionId !== attachment.agentId) return undefined
    if (agentId !== undefined && agentId !== attachment.agentId && agentId !== attachment.sessionId) return undefined
    return attachment
  }

  #detach(payload: Readonly<Record<string, unknown>>): TerminalOutcome {
    const id = nonEmptyString(payload.id, TERMINAL_ID_MAX_CHARS)
    if (id === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.detach requires id')
    const attachment = this.#findScopedAttachment(payload, id)
    if (attachment === undefined) return { ok: true, r: { ok: true, detached: false } }
    if (this.#attachments.get(id) === attachment) this.#attachments.delete(id)
    this.#stopAttachment(attachment)
    return { ok: true, r: { ok: true, detached: true } }
  }

  async #close(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const addresses = this.#addresses(payload)
    const id = nonEmptyString(payload.id, TERMINAL_ID_MAX_CHARS)
    if (addresses === undefined || id === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.close requires id and agentId or sessionId')
    if (!this.#mounted('terminal/close')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/close endpoint')
    const scope = await this.#scope(addresses.agentId)
    if (scope !== undefined) return scope
    // Only close kills the process range; host close is idempotent and repeated closes succeed.
    const call = await this.#invokeOnce('terminal', 'close', { agentId: addresses.agentId, id })
    if (!call.ok) return call
    const local = this.#findScopedAttachment({ agentId: addresses.agentId }, id)
    if (local !== undefined) {
      if (this.#attachments.get(id) === local) this.#attachments.delete(id)
      this.#stopAttachment(local)
    }
    return { ok: true, r: { ok: true, closed: true, id } }
  }

  async #rename(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const addresses = this.#addresses(payload)
    const id = nonEmptyString(payload.id, TERMINAL_ID_MAX_CHARS)
    const title = typeof payload.title === 'string' && payload.title.trim() !== '' && payload.title.length <= TERMINAL_TITLE_MAX_CHARS ? payload.title : undefined
    if (addresses === undefined || id === undefined || title === undefined) {
      return refusal(CODE_INVALID_ARGS, `terminal.rename requires id, agentId/sessionId and a non-blank title of at most ${TERMINAL_TITLE_MAX_CHARS} characters`)
    }
    if (!this.#mounted('terminal/rename')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/rename endpoint')
    const scope = await this.#scope(addresses.agentId)
    if (scope !== undefined) return scope
    const call = await this.#invokeOnce('terminal', 'rename', { agentId: addresses.agentId, id, title })
    return call.ok ? { ok: true, r: { ok: true } } : call
  }

  async #handBack(payload: Readonly<Record<string, unknown>>): Promise<TerminalOutcome> {
    const addresses = this.#addresses(payload)
    const id = nonEmptyString(payload.id, TERMINAL_ID_MAX_CHARS)
    if (payload.confirmed !== undefined && typeof payload.confirmed !== 'boolean') {
      return refusal(CODE_INVALID_ARGS, 'terminal.handBack confirmed must be a boolean when present')
    }
    if (addresses === undefined || id === undefined) return refusal(CODE_INVALID_ARGS, 'terminal.handBack requires id and agentId or sessionId')
    if (!this.#mounted('terminal/handBack')) return refusal(CODE_TERMINAL_UNAVAILABLE, 'this host serves no terminal/handBack endpoint')
    const scope = await this.#scope(addresses.agentId)
    if (scope !== undefined) return scope
    const call = await this.#invokeOnce('terminal', 'handBack', { agentId: addresses.agentId, id, confirmed: payload.confirmed === true })
    return call.ok ? { ok: true, r: call.value } : call
  }

  #stopAttachment(attachment: Attachment): void {
    attachment.stopped = true
    if (!attachment.controller.signal.aborted) attachment.controller.abort()
    attachment.uplink.close()
    void this.#closeIterator(attachment.iterator)
  }

  async #closeIterator(iterator: AsyncIterator<unknown> | undefined): Promise<void> {
    if (iterator === undefined || iterator.return === undefined) return
    try {
      await iterator.return()
    } catch {
      // Stream already aborted or closed: cleanup is best-effort.
    }
  }

  async #closeIterable(stream: AsyncIterable<unknown>): Promise<void> {
    const iterator = stream[Symbol.asyncIterator]()
    await this.#closeIterator(iterator)
  }
}

function isCancelledCode(code: string): boolean {
  return code === 'gateway/cancelled' || code === 'cancelled' || code === 'ABORT_ERR'
}
