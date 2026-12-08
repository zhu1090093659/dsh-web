/**
 * One socket multiplexes browser-level and flat page sessions; page messages
 * carry the sessionId returned by Target.attachToTarget({ flatten: true }).
 */

import { WebSocket } from 'ws'

export class CdpError extends Error {
  /** CDP error code, or -1 for a client-side timeout or closed socket. */
  readonly code: number
  readonly method: string

  constructor(method: string, code: number, message: string) {
    super(`${method}: ${message}`)
    this.name = 'CdpError'
    this.method = method
    this.code = code
  }
}

export interface CdpTransport {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>
  on(method: string, handler: CdpEventListener): () => void
  readonly closed: boolean
  close(): void
}

export type CdpEventListener = (params: Record<string, unknown>, sessionId: string | undefined) => void

export const CDP_HANDSHAKE_TIMEOUT_MS = 30_000

export const CDP_COMMAND_TIMEOUT_MS = 30_000

/**
 * Handshake and command deadlines are independent so a slow browser can answer
 * navigation without extending socket setup.
 */
export interface CdpConnectOptions {
  handshakeTimeoutMs?: number
  commandTimeoutMs?: number
}

interface PendingCall {
  method: string
  resolve: (value: unknown) => void
  reject: (error: CdpError) => void
  timer: ReturnType<typeof setTimeout>
}

export class CdpClient implements CdpTransport {
  private readonly socket: WebSocket
  private readonly commandTimeoutMs: number
  private readonly pending = new Map<number, PendingCall>()
  private readonly listeners = new Map<string, Set<CdpEventListener>>()
  private nextId = 1
  private closedReason: string | undefined

  private constructor(socket: WebSocket, commandTimeoutMs: number) {
    this.socket = socket
    this.commandTimeoutMs = commandTimeoutMs
    socket.on('message', (data: WebSocket.RawData) => { this.handleMessage(data) })
    socket.on('close', () => { this.failAll('the DevTools socket closed') })
    socket.on('error', (error: Error) => { this.failAll(`the DevTools socket failed: ${error.message}`) })
  }

  static async connect(url: string, options: CdpConnectOptions = {}): Promise<CdpClient> {
    const commandTimeoutMs = options.commandTimeoutMs ?? CDP_COMMAND_TIMEOUT_MS
    const socket = new WebSocket(url, { handshakeTimeout: options.handshakeTimeoutMs ?? CDP_HANDSHAKE_TIMEOUT_MS })
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => {
        socket.off('open', onOpen)
        socket.off('error', onError)
      }
      const onOpen = (): void => { cleanup(); resolve() }
      const onError = (error: Error): void => { cleanup(); reject(new CdpError('connect', -1, error.message)) }
      socket.once('open', onOpen)
      socket.once('error', onError)
    })
    return new CdpClient(socket, commandTimeoutMs)
  }

  get closed(): boolean {
    return this.closedReason !== undefined
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closedReason !== undefined) {
      return Promise.reject(new CdpError(method, -1, this.closedReason))
    }
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    // Browser-level commands omit sessionId; CDP rejects an explicit null.
    if (sessionId !== undefined) payload.sessionId = sessionId
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CdpError(method, -1, `timed out after ${this.commandTimeoutMs} ms`))
      }, this.commandTimeoutMs)
      this.pending.set(id, {
        method,
        timer,
        resolve: value => { resolve(value as T) },
        reject,
      })
      this.socket.send(JSON.stringify(payload), (error: Error | null | undefined) => {
        // ws reports a clean write as null; only an Error is a failed command.
        if (error === null || error === undefined) return
        // A broken write makes the socket dead before close arrives, so fail pending commands immediately.
        const reason = `the DevTools socket write failed: ${error.message}`
        this.failAll(reason)
        try {
          this.socket.close()
        } catch {
          // Ignore close errors when tearing down a broken socket.
        }
      })
    })
  }

  on(method: string, handler: CdpEventListener): () => void {
    let set = this.listeners.get(method)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(handler)
    return () => {
      const current = this.listeners.get(method)
      if (current === undefined) return
      current.delete(handler)
      if (current.size === 0) this.listeners.delete(method)
    }
  }

  close(): void {
    if (this.closedReason !== undefined) return
    this.closedReason = 'the DevTools client was closed'
    this.failAll(this.closedReason)
    try {
      this.socket.close()
    } catch {
      // A failed handshake already rejected pending calls; close has nothing left to report.
    }
  }

  private handleMessage(data: WebSocket.RawData): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(data.toString()) as Record<string, unknown>
    } catch {
      return
    }
    const id = message.id
    if (typeof id === 'number') {
      const call = this.pending.get(id)
      if (call === undefined) return
      this.pending.delete(id)
      clearTimeout(call.timer)
      const error = message.error
      if (error !== undefined && error !== null) {
        const shaped = error as { code?: unknown; message?: unknown }
        call.reject(new CdpError(
          call.method,
          typeof shaped.code === 'number' ? shaped.code : -1,
          typeof shaped.message === 'string' ? shaped.message : 'unknown protocol error',
        ))
        return
      }
      call.resolve(message.result ?? {})
      return
    }
    const method = message.method
    if (typeof method !== 'string') return
    const set = this.listeners.get(method)
    if (set === undefined) return
    const params = (message.params ?? {}) as Record<string, unknown>
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined
    for (const handler of [...set]) {
      try {
        handler(params, sessionId)
      } catch {
      }
    }
  }

  private failAll(reason: string): void {
    this.closedReason ??= reason
    for (const [id, call] of [...this.pending]) {
      this.pending.delete(id)
      clearTimeout(call.timer)
      call.reject(new CdpError(call.method, -1, reason))
    }
  }
}
