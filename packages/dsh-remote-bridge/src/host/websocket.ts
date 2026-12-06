
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { BridgeTransport, ConnectionAuth } from '../core/connection.ts'
import { MAX_FRAME_BYTES, outboundPayloadOf } from '../core/envelope.ts'
import type { BridgeHub } from '../core/hub.ts'
import {
  CLOSE_PROTOCOL_ERROR,
  CLOSE_TOO_LARGE,
  CLOSE_UNSUPPORTED_DATA,
  OPCODE_BINARY,
  OPCODE_CLOSE,
  OPCODE_CONTINUATION,
  OPCODE_PING,
  OPCODE_PONG,
  OPCODE_TEXT,
  encodeBinaryFrame,
  encodeCloseFrame,
  encodeServerFrame,
  encodeTextFrame,
  parseClientFrame,
  webSocketAccept,
} from '../core/ws-frames.ts'

const CLOSE_NORMAL = 1000

export const PENDING_MESSAGE_LIMIT = 32

export function isWebSocketUpgrade(req: IncomingMessage): boolean {
  const upgrade = req.headers.upgrade
  return typeof upgrade === 'string' && upgrade.toLowerCase() === 'websocket'
}

export function readSecWebSocketKey(req: IncomingMessage): string | undefined {
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string') return undefined
  const trimmed = key.trim()
  return trimmed === '' ? undefined : trimmed
}

export function bearerTokenOf(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  const value = match?.[1]?.trim()
  return value === undefined || value === '' ? undefined : value
}

export function queryTokenOf(requestUrl: string | undefined): string | undefined {
  if (requestUrl === undefined || requestUrl === '') return undefined
  let value: string | null
  try {
    value = new URL(requestUrl, 'http://127.0.0.1').searchParams.get('token')
  } catch {
    return undefined
  }
  return value === null || value === '' ? undefined : value
}

export function presentedTokenOf(req: IncomingMessage): string | undefined {
  return bearerTokenOf(req) ?? queryTokenOf(req.url)
}

// Flush a refusal before closing; destroying in the same tick can surface an uncaught socket error.
export function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.on('error', () => {})
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
}


interface DelayableSocket extends Duplex {
  setNoDelay?: (noDelay: boolean) => void
}

// Disable Nagle because each frame is already a complete application message.








function stopNagleDelay(socket: Duplex): void {
  const delayable: DelayableSocket = socket
  if (typeof delayable.setNoDelay === 'function') delayable.setNoDelay(true)
}




export interface UpgradeHandoff {

  readonly socket: Duplex

  readonly secWebSocketKey: string

  readonly head: Buffer
  readonly hub: BridgeHub

  readonly auth?: ConnectionAuth
}













export function serveUpgrade(handoff: UpgradeHandoff): WebSocketCarrier {
  const { socket, secWebSocketKey, head, hub, auth } = handoff
  stopNagleDelay(socket)
  const carrier = new WebSocketCarrier(socket)
  carrier.handshake(secWebSocketKey)
  const connection = hub.attach(carrier, auth)
  carrier.onMessage(text => { void connection.handleText(text) })
  carrier.onClose(() => { hub.detach(connection) })
  if (head.length > 0) carrier.feed(head)
  return carrier
}










export class WebSocketCarrier implements BridgeTransport {
  readonly #socket: Duplex
  #buffer: Buffer = Buffer.alloc(0)
  #fragments: Buffer[] = []
  #fragmentOpcode = 0
  #fragmentBytes = 0
  #opened = false
  #closed = false
  #onMessage: ((text: string) => void) | undefined
  #onClose: (() => void) | undefined

  #deflate = false

  readonly #pending: string[] = []

  constructor(socket: Duplex) {
    this.#socket = socket
    // Subscribe before the handshake so post-upgrade frames cannot remain unread in the socket buffer.




    socket.on('data', (chunk: Buffer) => { this.feed(chunk) })
    socket.on('error', () => { this.#shut() })
    socket.on('close', () => { this.#shut() })
    socket.on('end', () => { this.#shut() })
  }


  handshake(secWebSocketKey: string): void {
    if (this.#opened || this.#closed) return
    this.#opened = true
    this.#socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'upgrade: websocket',
      'connection: Upgrade',
      `sec-websocket-accept: ${webSocketAccept(secWebSocketKey)}`,
      '',
      '',
    ].join('\r\n'))
  }


  onMessage(handler: (text: string) => void): void {
    this.#onMessage = handler
    for (const text of this.#pending.splice(0)) handler(text)
  }


  onClose(handler: () => void): void {
    this.#onClose = handler
  }


  feed(chunk: Buffer): void {
    if (this.#closed) return
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const outcome = parseClientFrame(this.#buffer, MAX_FRAME_BYTES)
      if (outcome.status === 'incomplete') return
      if (outcome.status === 'fault') {
        this.close(outcome.closeCode, outcome.reason)
        return
      }
      this.#buffer = this.#buffer.subarray(outcome.frame.consumed)
      if (!this.#accept(outcome.frame.fin, outcome.frame.opcode, outcome.frame.payload)) return
    }
  }







  frameDeflate(declared: boolean): void {
    this.#deflate = declared
  }


  send(text: string): void {
    if (this.#closed) return
    const payload = outboundPayloadOf(text, this.#deflate)
    this.#socket.write(payload.binary ? encodeBinaryFrame(payload.deflated) : encodeTextFrame(payload.text))
  }


  close(code: number, reason: string): void {
    if (this.#closed) return
    this.#closed = true
    this.#socket.write(encodeCloseFrame(code, reason))
    this.#socket.end()
    this.#notifyClose()
  }


  get closed(): boolean {
    return this.#closed
  }

  #accept(fin: boolean, opcode: number, payload: Buffer): boolean {
    switch (opcode) {
      case OPCODE_TEXT:
      case OPCODE_BINARY: {
        if (this.#fragmentOpcode !== 0) {
          this.close(CLOSE_PROTOCOL_ERROR, 'a new message started before the previous one finished')
          return false
        }
        if (fin) return this.#deliver(opcode, payload)
        this.#fragmentOpcode = opcode
        this.#fragments = [payload]
        this.#fragmentBytes = payload.length
        return true
      }
      case OPCODE_CONTINUATION: {
        if (this.#fragmentOpcode === 0) {
          this.close(CLOSE_PROTOCOL_ERROR, 'continuation frame without a started message')
          return false
        }
        this.#fragmentBytes += payload.length
        if (this.#fragmentBytes > MAX_FRAME_BYTES) {
          this.close(CLOSE_TOO_LARGE, `a message may not exceed ${MAX_FRAME_BYTES} bytes`)
          return false
        }
        this.#fragments.push(payload)
        if (!fin) return true
        const message = Buffer.concat(this.#fragments, this.#fragmentBytes)
        const opcodeOfMessage = this.#fragmentOpcode
        this.#fragments = []
        this.#fragmentBytes = 0
        this.#fragmentOpcode = 0
        return this.#deliver(opcodeOfMessage, message)
      }
      case OPCODE_PING:
        this.#socket.write(encodeServerFrame(OPCODE_PONG, payload))
        return true
      case OPCODE_PONG:
        return true
      case OPCODE_CLOSE:
        this.close(CLOSE_NORMAL, '')
        return false
      default:
        this.close(CLOSE_PROTOCOL_ERROR, `unsupported opcode ${opcode}`)
        return false
    }
  }

  #deliver(opcode: number, payload: Buffer): boolean {
    if (opcode !== OPCODE_TEXT) {
      this.close(CLOSE_UNSUPPORTED_DATA, 'this endpoint carries text frames only')
      return false
    }
    const text = payload.toString('utf8')
    if (this.#onMessage === undefined) {
      // Bound pre-handler buffering so an unwired carrier closes instead of growing without limit.





      if (this.#pending.length >= PENDING_MESSAGE_LIMIT) {
        this.close(CLOSE_TOO_LARGE, 'this connection has no message handler')
        return false
      }
      this.#pending.push(text)
      return true
    }
    this.#onMessage(text)
    return true
  }


  #shut(): void {
    if (this.#closed) return
    this.#closed = true
    this.#notifyClose()
  }

  #notifyClose(): void {
    const handler = this.#onClose
    this.#onClose = undefined
    handler?.()
  }
}
