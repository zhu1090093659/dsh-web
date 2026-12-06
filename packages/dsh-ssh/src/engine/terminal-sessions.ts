/**
 * The Host owns PTY sessions across view detach and reattach. Reap detached
 * sessions after an idle window and retain exited ones briefly so a returning
 * view can replay the final screen.
 */
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { WebSocket } from 'ws'
import type { KeyboardInteractiveHandler } from './connection-pool.ts'
import type { ShellSession } from './pty.ts'
import type { TerminalServerFrame } from '../protocol.ts'

/** Pause the shell above this attached-socket buffer size. */
const BACKPRESSURE_HIGH_WATER = 1024 * 1024

/** Resume only after every attached socket drains below this size. */
const BACKPRESSURE_LOW_WATER = 512 * 1024


const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024


const DEFAULT_IDLE_MS = 10 * 60 * 1000


const DEFAULT_EXIT_GRACE_MS = 60 * 1000


function clampDimension(value: unknown, min: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.trunc(value))
}


interface HostedTerminal {
  id: string
  alias: string
  shell?: ShellSession
  sockets: Set<WebSocket>
  decoder: StringDecoder
  /** Bounded scrollback replayed to an attaching socket. */
  buffer: string[]
  bufferChunkBytes: number[]
  bufferHead: number
  bufferBytes: number
  paused: boolean
  /** Reused drain callback avoids allocating one for every backed-up frame. */
  onDrain?: () => void
  exited: boolean
  exit?: { code: number | null; error?: string }
  /** Pending challenge retained for whichever socket is attached. */
  pendingAuthFinish?: (responses: string[]) => void
  reapTimer?: ReturnType<typeof setTimeout>
}


export interface TerminalSessionDeps {

  openShell(alias: string, size: { cols: number; rows: number }, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<ShellSession>

  now?: () => number

  maxBufferBytes?: number

  idleMs?: number

  exitGraceMs?: number
}





export class TerminalSessionRegistry {
  private readonly sessions = new Map<string, HostedTerminal>()
  private readonly deps: TerminalSessionDeps
  private readonly maxBufferBytes: number
  private readonly idleMs: number
  private readonly exitGraceMs: number

  constructor(deps: TerminalSessionDeps) {
    this.deps = deps
    this.maxBufferBytes = deps.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS
    this.exitGraceMs = deps.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS
  }


  async open(ws: WebSocket, alias: string, size: { cols: number; rows: number }): Promise<void> {
    const session: HostedTerminal = {
      id: randomBytes(9).toString('hex'),
      alias,
      sockets: new Set(),
      decoder: new StringDecoder('utf8'),
      buffer: [],
      bufferChunkBytes: [],
      bufferHead: 0,
      bufferBytes: 0,
      paused: false,
      exited: false,
    }
    session.onDrain = () => {
      if (session.paused) this.applyBackpressure(session)
    }
    this.sessions.set(session.id, session)
    this.bind(ws, session)
    try {
      const shell = await this.deps.openShell(alias, size, this.keyboardInteractive(session))
      if (!this.sessions.has(session.id)) {
        // The session may end or the Host may tear down while the shell is still connecting.
        shell.close()
        return
      }
      session.shell = shell
      shell.onData = data => {
        const text = session.decoder.write(data)
        if (text !== '') this.pushOutput(session, text)
      }
      shell.onExit = (code, error) => { this.finish(session, code, error) }
      this.send(session, { type: 'ready', alias, sessionId: session.id })
    } catch (error) {
      this.send(session, { type: 'exit', code: null, error: error instanceof Error ? error.message : String(error) })
      this.end(session)
    }
  }

  /** Attach and replay scrollback; return false for an expired or reaped session. */
  attach(ws: WebSocket, sessionId: string, size: { cols: number; rows: number }): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    this.bind(ws, session)
    this.clearReap(session)
    for (let index = session.bufferHead; index < session.buffer.length; index += 1) {
      this.sendPayload(session, ws, JSON.stringify({ type: 'output', data: session.buffer[index]! }))
    }
    this.sendPayload(session, ws, JSON.stringify({ type: 'ready', alias: session.alias, sessionId: session.id }))
    if (session.exited) {
      this.sendPayload(session, ws, JSON.stringify({ type: 'exit', code: session.exit?.code ?? null, error: session.exit?.error }))
      // Re-arm the exit grace window while an attached socket holds the record open.
      this.scheduleReap(session, this.exitGraceMs)
    } else {
      session.shell?.resize(clampDimension(size.cols, 2, 80), clampDimension(size.rows, 1, 24))
      this.applyBackpressure(session)
    }
    return true
  }


  dispose(): void {
    for (const session of [...this.sessions.values()]) this.end(session)
    this.sessions.clear()
  }


  size(): number {
    return this.sessions.size
  }


  private bind(ws: WebSocket, session: HostedTerminal): void {
    session.sockets.add(ws)
    ws.on('message', (data) => {
      let frame: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown; responses?: unknown }
      try {
        frame = JSON.parse(String(data)) as typeof frame
      } catch {
        return
      }
      if (typeof frame !== 'object' || frame === null) return
      if (frame.type === 'input') {
        if (typeof frame.data === 'string') session.shell?.send(frame.data)
      } else if (frame.type === 'resize') {
        session.shell?.resize(clampDimension(frame.cols, 2, 80), clampDimension(frame.rows, 1, 24))
      } else if (frame.type === 'auth_response') {
        const finish = session.pendingAuthFinish
        session.pendingAuthFinish = undefined
        const responses = Array.isArray(frame.responses)
          ? frame.responses.filter((item): item is string => typeof item === 'string')
          : []
        try { finish?.(responses) } catch { /* the connect already failed */ }
      } else if (frame.type === 'close') {
        this.end(session)
      } else if (frame.type === 'detach') {
        this.detach(ws)
      }
    })
    ws.on('close', () => { this.detach(ws) })
    ws.on('error', () => { this.detach(ws) })
  }

  /** Remove one socket while keeping the Host shell alive. */
  private detach(ws: WebSocket): void {
    for (const session of this.sessions.values()) {
      if (!session.sockets.delete(ws)) continue
      if (session.sockets.size === 0) {
        // With no viewers, allow reattach before reaping a live shell or dropping an exited screen.
        this.scheduleReap(session, session.exited ? this.exitGraceMs : this.idleMs)
      }
      if (session.paused) this.applyBackpressure(session)
      return
    }
  }


  private end(session: HostedTerminal): void {
    this.clearReap(session)
    this.sessions.delete(session.id)
    if (session.pendingAuthFinish !== undefined) {
      const finish = session.pendingAuthFinish
      session.pendingAuthFinish = undefined
      try { finish([]) } catch { /* the connect already failed */ }
    }
    for (const ws of [...session.sockets]) {
      session.sockets.delete(ws)
      try { ws.close(1000) } catch { /* already closed */ }
    }
    try { session.shell?.close() } catch { /* channel gone */ }
  }

  /** Mark the session exited and retain it briefly for reattach. */
  private finish(session: HostedTerminal, code: number | null, error?: string): void {
    if (session.exited) return
    const tail = session.decoder.end()
    if (tail !== '') this.pushOutput(session, tail)
    session.exited = true
    session.exit = { code, error }
    this.send(session, { type: 'exit', code, error })
    // Close dead transports after sending exit, but retain the record so reattach can replay its screen.
    for (const ws of [...session.sockets]) {
      session.sockets.delete(ws)
      try { ws.close(1000) } catch { /* already closed */ }
    }
    this.scheduleReap(session, this.exitGraceMs)
  }

  /** Keep at most maxBytes from the tail without splitting UTF-8 characters. */
  private trimTailToUtf8Bytes(data: string, maxBytes: number): { text: string; bytes: number } {
    if (maxBytes <= 0) return { text: '', bytes: 0 }
    const buf = Buffer.from(data, 'utf8')
    if (buf.byteLength <= maxBytes) return { text: data, bytes: buf.byteLength }
    let start = buf.byteLength - maxBytes
    while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start += 1
    const tail = buf.subarray(start)
    return { text: tail.toString('utf8'), bytes: tail.byteLength }
  }

  /** Append to the constant-time replay ring while enforcing the byte cap. */
  private pushOutput(session: HostedTerminal, data: string): void {
    const chunkBytes = Buffer.byteLength(data, 'utf8')
    if (chunkBytes > this.maxBufferBytes) {
      const trimmed = this.trimTailToUtf8Bytes(data, this.maxBufferBytes)
      session.buffer = trimmed.text === '' ? [] : [trimmed.text]
      session.bufferChunkBytes = trimmed.text === '' ? [] : [trimmed.bytes]
      session.bufferHead = 0
      session.bufferBytes = trimmed.bytes
    } else {
      session.buffer.push(data)
      session.bufferChunkBytes.push(chunkBytes)
      session.bufferBytes += chunkBytes
      while (session.bufferBytes > this.maxBufferBytes && session.buffer.length - session.bufferHead > 1) {
        session.bufferBytes -= session.bufferChunkBytes[session.bufferHead]!
        session.bufferHead += 1
      }
      if (session.bufferHead >= 64 && session.bufferHead * 2 >= session.buffer.length) {
        session.buffer = session.buffer.slice(session.bufferHead)
        session.bufferChunkBytes = session.bufferChunkBytes.slice(session.bufferHead)
        session.bufferHead = 0
      }
    }
    this.send(session, { type: 'output', data })
  }


  private send(session: HostedTerminal, frame: TerminalServerFrame): void {
    const payload = JSON.stringify(frame)
    for (const ws of session.sockets) this.sendPayload(session, ws, payload)
    this.applyBackpressure(session)
  }

  private sendPayload(session: HostedTerminal, ws: WebSocket, payload: string): void {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      // Attach a drain callback only near backpressure so uncontested frames allocate nothing.
      if ((session.paused || ws.bufferedAmount + payload.length > BACKPRESSURE_LOW_WATER) && session.onDrain !== undefined) {
        ws.send(payload, session.onDrain)
      } else {
        ws.send(payload)
      }
    } catch { /* socket raced away */ }
  }


  private applyBackpressure(session: HostedTerminal): void {
    const shell = session.shell
    if (shell === undefined || session.exited) return
    let high = false
    let low = true
    for (const ws of session.sockets) {
      if (ws.bufferedAmount > BACKPRESSURE_HIGH_WATER) high = true
      if (ws.bufferedAmount > BACKPRESSURE_LOW_WATER) low = false
    }
    if (high && !session.paused) {
      session.paused = true
      shell.pause()
    } else if (low && session.paused) {
      session.paused = false
      shell.resume()
    }
  }

  /** Route a keyboard-interactive challenge through an attached socket. */
  private keyboardInteractive(session: HostedTerminal): KeyboardInteractiveHandler {
    return (name, instructions, _lang, prompts, finish) => {
      session.pendingAuthFinish = finish
      this.send(session, {
        type: 'auth_prompt',
        name,
        instructions,
        prompts: prompts.map(p => ({ prompt: p.prompt, echo: p.echo })),
      })
    }
  }

  private scheduleReap(session: HostedTerminal, delayMs: number): void {
    this.clearReap(session)
    const timer = setTimeout(() => {
      session.reapTimer = undefined
      if (session.sockets.size > 0) return
      this.end(session)
    }, delayMs)
    // Never hold the host process open for an idle terminal.
    ;(timer as { unref?: () => void }).unref?.()
    session.reapTimer = timer
  }

  private clearReap(session: HostedTerminal): void {
    if (session.reapTimer !== undefined) {
      clearTimeout(session.reapTimer)
      session.reapTimer = undefined
    }
  }
}
