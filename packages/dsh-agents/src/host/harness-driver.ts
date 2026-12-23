import type { HarnessOptionSet, HarnessPermissionMode, HarnessPermissionOption, HarnessPermissionView, HarnessProtocolKind, HarnessRuntimePatch, HarnessToolStatus, HarnessToolView } from '../protocol.ts'
import type { HarnessAdapter } from './harness-adapter.ts'
import type { HarnessProfile } from '../protocol.ts'

export interface HarnessStdioExit {
  code: number | null
  signal?: string | null
  error?: string
}

/** Transport-neutral standard input/output of one CLI harness process. */
export interface HarnessStdio {
  write(data: string): void
  onData(listener: (chunk: Buffer) => void): () => void
  onStderr(listener: (chunk: Buffer) => void): () => void
  onExit(listener: (info: HarnessStdioExit) => void): () => void
  close(): Promise<void>
  readonly exited: boolean
  readonly exitCode: number | null
  readonly exitSignal?: string | null
}

export interface HarnessTurnOutcome {
  ok: boolean
  text: string
  error?: string
  aborted?: boolean
  sessionId?: string
}

/** Progress callbacks a driver reports while it speaks its protocol. */
export interface HarnessDriverEvents {
  onSessionId(sessionId: string): void
  onDelta(kind: 'assistant' | 'thought', text: string): void
  onAssistantMessage(text: string): void
  onThoughtMessage(text: string): void
  onToolUpdate(tool: HarnessToolView): void
  onStatus(text: string): void
  onPermission(request: HarnessPermissionView): void
  onPermissionCancelled?(requestId: string): void
}

export interface HarnessDriverContext {
  readonly profile: HarnessProfile
  readonly adapter: HarnessAdapter
  readonly cwd: string
  readonly stdio: HarnessStdio
  readonly events: HarnessDriverEvents
  readonly permissions: HarnessPermissionMode
  readonly now: () => number
}

export interface HarnessRuntimeSnapshot {
  model?: string
  reasoningEffort?: string
  sessionMode?: string
  options: HarnessOptionSet
}

/** One persistent protocol session with a CLI harness. */
export interface HarnessDriver {
  readonly kind: HarnessProtocolKind
  readonly sessionId: string | undefined
  start(): Promise<void>
  prompt(text: string, signal?: AbortSignal): Promise<HarnessTurnOutcome>
  cancel(): Promise<void>
  respondPermission(requestId: string, decision: { optionId: string }): void
  /** Apply live model / reasoning effort / session mode while the session is idle. */
  configure?(patch: HarnessRuntimePatch): Promise<HarnessRuntimeSnapshot>
  runtimeState?(): HarnessRuntimeSnapshot
  /** Fetch or refresh protocol model options on demand without starting a turn. */
  loadOptions?(): Promise<HarnessRuntimeSnapshot>
  close(): Promise<void>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const TEXT_MAX = 2_000
const STDERR_TAIL_MAX = 1_024

export function clip(text: string, max = TEXT_MAX): string {
  return text.length <= max ? text : text.slice(0, max) + '…'
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function stringifyClipped(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value === '' ? undefined : clip(value)
  try {
    const text = JSON.stringify(value)
    return text === undefined ? undefined : clip(text)
  } catch {
    return clip(String(value))
  }
}

export function describeExit(info: HarnessStdioExit, stderr: string): string {
  const detail = info.error !== undefined && info.error !== ''
    ? info.error
    : info.signal !== undefined && info.signal !== null
      ? 'signal ' + info.signal
      : 'exit code ' + String(info.code)
  const tail = stderr.trim()
  const clipped = tail.length > STDERR_TAIL_MAX ? tail.slice(-STDERR_TAIL_MAX) : tail
  return 'the harness process exited: ' + detail + (clipped === '' ? '' : '; stderr: ' + clipped)
}

export function unsupportedRequestError(): Error {
  const error = new Error('dsh-agents does not support this server request') as Error & { code?: number }
  error.code = -32601
  return error
}

export function harnessToolStatus(value: unknown): HarnessToolStatus {
  if (typeof value !== 'string') return 'unknown'
  if (value === 'pending') return 'pending'
  if (value === 'in_progress' || value === 'inProgress' || value === 'running' || value === 'started') return 'in_progress'
  if (value === 'completed' || value === 'ok' || value === 'done' || value === 'success') return 'completed'
  if (value === 'failed' || value === 'error' || value === 'cancelled' || value === 'canceled' || value === 'interrupted' || value === 'declined') return 'failed'
  return 'unknown'
}

export function pickAutoPermissionOption(options: readonly HarnessPermissionOption[]): HarnessPermissionOption | undefined {
  const once = options.filter(option => option.kind === 'allow_once')
  const always = options.filter(option => option.kind === 'allow_always')
  if (once.length > 1 || always.length > 1) return undefined
  return once[0] ?? always[0]
}

/** A chooser offers several options of one allow kind; auto-answering cannot know which choice the user intended. */
export function isPermissionChoice(options: readonly HarnessPermissionOption[]): boolean {
  return options.filter(option => option.kind === 'allow_once').length > 1
    || options.filter(option => option.kind === 'allow_always').length > 1
}

/** Splits a byte stream into newline-delimited JSON lines with a hard line-size bound. */
export class NdjsonLineReader {
  private readonly chunks: Buffer[] = []
  private pendingBytes = 0
  private dropping = false
  private readonly onLine: (line: string) => void
  private readonly onOversize: (bytes: number) => void
  private readonly maxBytes: number

  constructor(onLine: (line: string) => void, onOversize: (bytes: number) => void, maxBytes = 4 * 1024 * 1024) {
    this.onLine = onLine
    this.onOversize = onOversize
    this.maxBytes = maxBytes
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    let start = 0
    for (;;) {
      const newline = chunk.indexOf(0x0a, start)
      if (newline < 0) {
        if (this.dropping) return
        const tailLength = chunk.length - start
        if (this.pendingBytes + tailLength > this.maxBytes) {
          this.dropping = true
          this.chunks.length = 0
          this.pendingBytes = 0
          this.onOversize(this.maxBytes)
          return
        }
        if (tailLength > 0) {
          this.chunks.push(start === 0 ? Buffer.from(chunk) : Buffer.from(chunk.subarray(start)))
          this.pendingBytes += tailLength
        }
        return
      }
      if (this.dropping) {
        this.dropping = false
        start = newline + 1
        continue
      }
      const tailLength = newline - start
      const lineLength = this.pendingBytes + tailLength
      if (lineLength > this.maxBytes) {
        this.chunks.length = 0
        this.pendingBytes = 0
        this.onOversize(lineLength)
      } else {
        let text: string
        if (this.chunks.length === 0) text = chunk.toString('utf8', start, newline)
        else {
          if (tailLength > 0) this.chunks.push(chunk.subarray(start, newline))
          text = Buffer.concat(this.chunks, lineLength).toString('utf8')
        }
        this.chunks.length = 0
        this.pendingBytes = 0
        if (text.endsWith('\r')) text = text.slice(0, -1)
        if (text.trim() !== '') this.onLine(text)
      }
      start = newline + 1
    }
  }

  flush(): void {
    if (this.dropping) {
      this.dropping = false
      this.chunks.length = 0
      this.pendingBytes = 0
      return
    }
    if (this.pendingBytes === 0) return
    const lineBuffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.pendingBytes)
    this.chunks.length = 0
    this.pendingBytes = 0
    let text = lineBuffer.toString('utf8')
    if (text.endsWith('\r')) text = text.slice(0, -1)
    if (text.trim() !== '') this.onLine(text)
  }
}

export interface JsonRpcHandlers {
  onNotification(method: string, params: unknown): void
  onRequest(method: string, params: unknown, id: string | number): unknown | Promise<unknown>
  onProtocolError?(message: string): void
}

function errorCodeOf(error: unknown): number {
  if (isRecord(error) && typeof error.code === 'number') return error.code
  return -32603
}

function rpcIdOf(value: unknown): string | number | undefined {
  if (typeof value === 'string' || typeof value === 'number') return value
  return undefined
}

/** Minimal JSON-RPC 2.0 peer over NDJSON stdio; both ACP and Codex app-server speak it. */
export class JsonRpcPeer {
  private nextId = 1
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; cleanup: () => void }>()
  private readonly reader: NdjsonLineReader
  private readonly offData: () => void
  private closed: Error | undefined
  private readonly stdio: HarnessStdio
  private readonly handlers: JsonRpcHandlers

  constructor(stdio: HarnessStdio, handlers: JsonRpcHandlers) {
    this.stdio = stdio
    this.handlers = handlers
    this.reader = new NdjsonLineReader(
      line => { this.handleLine(line) },
      bytes => { this.handlers.onProtocolError?.('an oversized protocol line (' + String(bytes) + ' bytes) was dropped') },
    )
    this.offData = stdio.onData(chunk => { this.reader.push(chunk) })
    stdio.onExit(info => { this.rejectAll(new Error(info.error ?? 'the harness process exited before answering')) })
  }

  private handleLine(line: string): void {
    if (this.closed !== undefined) return
    let message: unknown
    try { message = JSON.parse(line) } catch {
      this.handlers.onProtocolError?.('a non-JSON protocol line was ignored')
      return
    }
    if (!isRecord(message)) { this.handlers.onProtocolError?.('a protocol line was not a JSON object'); return }
    const method = typeof message.method === 'string' ? message.method : undefined
    const hasId = 'id' in message && message.id !== undefined && message.id !== null
    if (method !== undefined) {
      if (hasId) {
        const id = rpcIdOf(message.id)
        if (id === undefined) { this.handlers.onProtocolError?.('a protocol request carried an unusable id'); return }
        Promise.resolve()
          .then(() => this.handlers.onRequest(method, message.params, id))
          .then(result => { this.respond(id, result) }, error => { this.respondError(id, errorCodeOf(error), errorMessage(error)) })
        return
      }
      try { this.handlers.onNotification(method, message.params) } catch (error) { this.handlers.onProtocolError?.('a notification handler failed: ' + errorMessage(error)) }
      return
    }
    const id = rpcIdOf(message.id)
    if (id === undefined) return
    const entry = this.pending.get(String(id))
    if (entry === undefined) return
    if (isRecord(message.error)) {
      const detail = typeof message.error.message === 'string' && message.error.message !== '' ? message.error.message : 'the harness answered with an error'
      const failure = new Error(detail) as Error & { code?: number }
      if (typeof message.error.code === 'number') failure.code = message.error.code
      entry.reject(failure)
    } else entry.resolve(message.result)
  }

  request(method: string, params?: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    if (this.closed !== undefined) return Promise.reject(this.closed)
    if (options.signal?.aborted === true) return Promise.reject(new Error('the request was cancelled'))
    const id = this.nextId++
    const key = String(id)
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = (): void => { finish(new Error('the request was cancelled')) }
      const finish = (error?: Error, value?: unknown): void => {
        const entry = this.pending.get(key)
        if (entry === undefined) return
        this.pending.delete(key)
        entry.cleanup()
        if (error !== undefined) reject(error)
        else resolve(value)
      }
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(key, { resolve: value => finish(undefined, value), reject: error => finish(error), cleanup })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => { finish(new Error('the harness did not answer within ' + String(options.timeoutMs) + ' ms')) }, options.timeoutMs)
        timer.unref?.()
      }
      try {
        this.stdio.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n')
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed !== undefined) return
    try { this.stdio.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }) + '\n') } catch { /* The exit handler reports the process loss. */ }
  }

  respond(id: string | number, result: unknown): void {
    if (this.closed !== undefined) return
    try { this.stdio.write(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? {} }) + '\n') } catch { /* ignore */ }
  }

  respondError(id: string | number, code: number, message: string): void {
    if (this.closed !== undefined) return
    try { this.stdio.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n') } catch { /* ignore */ }
  }

  rejectAll(error: Error): void {
    for (const entry of [...this.pending.values()]) entry.reject(error)
  }

  /** Stop reading and reject every pending request; used when the driver closes the session. */
  close(error?: Error): void {
    if (this.closed !== undefined) return
    this.closed = error ?? new Error('the protocol connection was closed')
    this.offData()
    this.rejectAll(this.closed)
  }
}
