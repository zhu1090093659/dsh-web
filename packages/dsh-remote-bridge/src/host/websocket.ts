
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { DesktopQUIC } from './direct-quic.ts'
import { createBond } from './bond.ts'
import { WebRtcHost, webRtcOptions } from './webrtc.ts'
import { autoOptions, type AutoOptions } from './auto-direct.ts'
import { configuredEdges, type Edge } from './bond-paths.ts'
import type { BridgeTransport, ConnectionAuth } from '../core/connection.ts'
import { AeadSession, CLOSE_AEAD_POLICY, MAX_FRAME_BYTES, outboundPayloadOf } from '../core/envelope.ts'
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

export function hasQueryToken(requestUrl: string | undefined): boolean {
  if (requestUrl === undefined || requestUrl === '') return false
  try {
    return new URL(requestUrl, 'http://127.0.0.1').searchParams.has('token')
  } catch {
    return true
  }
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




export interface WebSocketAeadOptions {
  readonly required: boolean
  readonly resolveSecret: (rid: string) => string | undefined
}

export const AEAD_HANDSHAKE_TIMEOUT_MS = 10_000

export interface UpgradeHandoff {
  readonly socket: Duplex
  readonly secWebSocketKey: string
  readonly head: Buffer
  readonly hub: BridgeHub
  readonly auth?: ConnectionAuth
  readonly aead?: WebSocketAeadOptions
  readonly resolveAeadAuth?: () => ConnectionAuth | undefined
  readonly aeadHandshakeTimeoutMs?: number
  readonly edges?: Edge[]
  readonly quic?: DesktopQUIC
  readonly auto?: AutoOptions | false
  readonly standalone?: boolean
}













export function serveUpgrade(handoff: UpgradeHandoff): WebSocketCarrier {
  const { socket, secWebSocketKey, head, hub } = handoff
  stopNagleDelay(socket)
  const carrier = new WebSocketCarrier(socket, {
    ...(handoff.aead === undefined ? {} : { aead: handoff.aead }),
    edges: handoff.edges ?? configuredEdges(process.env.DSH_REMOTE_EDGES),
    auto: handoff.auto ?? autoOptions(process.env.DSH_REMOTE_AUTO_DIRECT),
    standalone: handoff.standalone === true,
    ...(handoff.quic ? { quic: handoff.quic } : {}),
  })
  let connection: ReturnType<BridgeHub['attach']> | undefined
  let attached = false
  let listening = false
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  const clearHandshakeTimer = (): void => {
    if (handshakeTimer !== undefined) clearTimeout(handshakeTimer)
    handshakeTimer = undefined
  }
  const listen = (): void => {
    if (listening) return
    listening = true
    carrier.onMessage(text => { void connection?.handleText(text) })
  }
  const attach = (auth?: ConnectionAuth): void => {
    if (attached || carrier.closed) return
    attached = true
    clearHandshakeTimer()
    connection = hub.attach(carrier, auth)
    listen()
  }
  carrier.onClose(() => {
    clearHandshakeTimer()
    if (connection !== undefined) hub.detach(connection)
  })
  carrier.handshake(secWebSocketKey)
  if (handoff.resolveAeadAuth !== undefined && handoff.aead !== undefined) {
    if (handoff.aead.required) {
      carrier.onAeadReady(() => { attach(handoff.resolveAeadAuth?.()) })
      handshakeTimer = setTimeout(() => {
        if (connection === undefined) carrier.close(CLOSE_AEAD_POLICY, 'AEAD handshake timed out')
      }, handoff.aeadHandshakeTimeoutMs ?? AEAD_HANDSHAKE_TIMEOUT_MS)
      handshakeTimer.unref()
    } else {
      // aead.hi never reaches onMessage; the first plaintext frame binds upgrade auth immediately, while an
      // AEAD peer attaches on ci confirmation with its key-confirmed rid identity (bootstrap falls back to upgrade auth).
      carrier.onMessage((text) => {
        if (!attached) attach(handoff.auth)
        void connection?.handleText(text)
      })
      listening = true
      carrier.onAeadReady(() => { attach(handoff.resolveAeadAuth?.() ?? handoff.auth) })
    }
  } else {
    attach(handoff.auth)
  }
  if (head.length > 0) carrier.feed(head)
  return carrier
}










export class WebSocketCarrier implements BridgeTransport {
  readonly #socket: Duplex
  readonly standalone: boolean
  #chunks: Buffer[] = []
  #queuedBytes = 0
  #fragments: Buffer[] = []
  #fragmentOpcode = 0
  #fragmentBytes = 0
  #opened = false
  #closed = false
  #onMessage: ((text: string) => void) | undefined
  #onClose: (() => void) | undefined
  #onAeadReady: (() => void) | undefined

  #deflate = false

  readonly #pending: string[] = []

  readonly #aead: AeadSession | undefined

  #bond: ReturnType<typeof createBond> | undefined
  #webrtc: WebRtcHost | undefined
  readonly openBond?: (standby: boolean, direct: boolean, auto: boolean, webrtc: boolean) => Record<string, unknown> | undefined
  readonly hasRegions: boolean
  readonly hasWebrtc: boolean
  readonly quicReady: () => boolean
  readonly hasAuto: boolean

  exchangeDirect(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#bond?.exchange?.(payload) ?? Promise.resolve({})
  }

  async exchangeWebRtc(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.#webrtc || this.#closed || this.#aead?.ready !== true || !this.#bond) return {}
    try { return await this.#webrtc.exchange(payload) } catch { return {} }
  }

  constructor(socket: Duplex, options: {
    readonly aead?: WebSocketAeadOptions; readonly edges?: Edge[]; readonly quic?: DesktopQUIC
    readonly auto?: AutoOptions | false | undefined; readonly webrtc?: ReturnType<typeof webRtcOptions>
    readonly standalone?: boolean
  } = {}) {
    this.#socket = socket
    this.standalone = options.standalone === true
    const edges = this.standalone ? [] : (options.edges ?? [])
    this.hasRegions = edges.length > 0
    this.quicReady = () => options.quic?.ready() === true
    this.hasAuto = !!options.auto
    const webrtc = options.webrtc === undefined ? webRtcOptions() : options.webrtc
    this.hasWebrtc = webrtc !== undefined
    if (this.hasRegions || options.quic || this.hasAuto || this.hasWebrtc) this.openBond = (standby, direct, auto, allowWebrtc) => {
      if (this.#closed || !this.#aead?.ready || this.#bond) return undefined
      const listener = direct && this.quicReady() ? options.quic : undefined
      const discovery = auto && !standby && options.auto ? options.auto : undefined
      const webrtcLane = webrtc !== undefined && allowWebrtc ? webrtc : undefined
      if (!this.hasRegions && !listener && !discovery && !webrtcLane) return undefined
      const bond = createBond(edges, { kind: 'primary', stop: () => {}, send: packet => {
        if (this.#closed || !socket.writable) return false
        socket.write(encodeTextFrame(packet)); return true
      } }, text => this.#aead?.handleText(text), () => this.close(1011, 'all paths failed'), standby, listener, discovery)
      this.#bond = bond
      if (webrtcLane) this.#webrtc = new WebRtcHost(webrtcLane, {
        up: lane => bond.attach(lane), down: lane => bond.remove(lane), receive: (lane, packet) => bond.laneReceive(lane, packet),
      })
      return { ...bond.offer, ...(webrtcLane ? { webrtc: true } : {}) }
    }
    // Subscribe before the handshake so post-upgrade frames cannot remain unread in the socket buffer.




    socket.on('data', (chunk: Buffer) => { this.feed(chunk) })
    socket.on('error', () => { this.#shut() })
    socket.on('close', () => { this.#shut() })
    socket.on('end', () => { this.#shut() })
    if (options.aead !== undefined) {
      this.#aead = new AeadSession({
        role: 'responder',
        requireAead: options.aead.required,
        resolveSecret: options.aead.resolveSecret,
        sendText: text => { this.#writeRawText(text) },
        sendPlaintext: text => { this.#writePlaintext(text) },
        onPlaintext: text => { this.#receivePlaintext(text) },
        onClose: (code, reason) => { this.close(code, reason) },
        onReady: () => {
          const handler = this.#onAeadReady
          this.#onAeadReady = undefined
          handler?.()
        },
      })
    }
  }

  get aeadReady(): boolean {
    return this.#aead?.ready ?? false
  }

  get rejectedAeadFrames(): number {
    return this.#aead?.rejectedFrames ?? 0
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

  onAeadReady(handler: () => void): void {
    if (this.#aead?.ready === true) {
      handler()
      return
    }
    this.#onAeadReady = handler
  }


  #peekByte(index: number): number {
    let remaining = index
    for (const part of this.#chunks) {
      if (remaining < part.length) return part[remaining]!
      remaining -= part.length
    }
    return 0
  }

  #expectedFrameBytes(): number {
    if (this.#queuedBytes < 2) return Number.POSITIVE_INFINITY
    const first = this.#peekByte(0)
    const second = this.#peekByte(1)
    const opcode = first & 0x0f
    // Trigger immediate fault parsing on RFC 6455 header violations before buffering the body.
    if ((first & 0x70) !== 0 || (second & 0x80) === 0) return 2
    if ((opcode & 0x08) !== 0 && ((first & 0x80) === 0 || (second & 0x7f) > 125)) return 2
    const len7 = second & 0x7f
    if (len7 < 126) return 6 + len7
    if (len7 === 126) {
      if (this.#queuedBytes < 4) return Number.POSITIVE_INFINITY
      const len16 = (this.#peekByte(2) << 8) | this.#peekByte(3)
      if (len16 > MAX_FRAME_BYTES) return 4
      return 8 + len16
    }
    if (this.#queuedBytes < 10) return Number.POSITIVE_INFINITY
    const hi = ((this.#peekByte(2) * 0x1000000) + ((this.#peekByte(3) << 16) | (this.#peekByte(4) << 8) | this.#peekByte(5)))
    const lo = ((this.#peekByte(6) * 0x1000000) + ((this.#peekByte(7) << 16) | (this.#peekByte(8) << 8) | this.#peekByte(9)))
    const len64 = hi * 0x100000000 + lo
    if (len64 > MAX_FRAME_BYTES) return 10
    return 14 + len64
  }

  feed(chunk: Buffer): void {
    if (this.#closed || chunk.length === 0) return
    this.#chunks.push(chunk)
    this.#queuedBytes += chunk.length
    for (;;) {
      const needed = this.#expectedFrameBytes()
      if (this.#queuedBytes < needed) return
      const merged = this.#chunks.length === 1 ? this.#chunks[0]! : Buffer.concat(this.#chunks, this.#queuedBytes)
      const outcome = parseClientFrame(merged, MAX_FRAME_BYTES)
      if (outcome.status === 'incomplete') {
        this.#chunks = [merged]
        return
      }
      if (outcome.status === 'fault') {
        this.#chunks = []
        this.#queuedBytes = 0
        this.close(outcome.closeCode, outcome.reason)
        return
      }
      const restLen = merged.length - outcome.frame.consumed
      if (restLen === 0) {
        this.#chunks = []
        this.#queuedBytes = 0
      } else {
        const tail = merged.subarray(outcome.frame.consumed)
        // Release oversized backing buffers once only a small trailing tail remains.
        this.#chunks = [merged.byteLength > 65_536 && restLen * 4 < merged.byteLength ? Buffer.from(tail) : tail]
        this.#queuedBytes = restLen
      }
      if (!this.#accept(outcome.frame.fin, outcome.frame.opcode, outcome.frame.payload)) return
    }
  }







  frameDeflate(declared: boolean): void {
    this.#deflate = declared
  }


  send(text: string): void {
    if (this.#closed) return
    if (this.#aead !== undefined) {
      this.#aead.send(text)
      return
    }
    this.#writePlaintext(text)
  }

  #writePlaintext(text: string): void {
    if (this.#closed) return
    const payload = outboundPayloadOf(text, this.#deflate)
    this.#socket.write(payload.binary ? encodeBinaryFrame(payload.deflated) : encodeTextFrame(payload.text))
  }

  #writeRawText(text: string): void {
    if (this.#closed) return
    if (this.#bond?.send(text)) return
    this.#socket.write(encodeTextFrame(text))
  }


  close(code: number, reason: string): void {
    if (this.#closed) return
    this.#closed = true
    if (this.#socket.writable) {
      this.#socket.write(encodeCloseFrame(code, reason))
      this.#socket.end()
    }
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
    if (this.#bond && text.startsWith('W1.')) { this.#bond.receive(text); return !this.#closed }
    if (this.#aead !== undefined) {
      this.#aead.handleText(text)
      return !this.#closed
    }
    return this.#receivePlaintext(text)
  }

  #receivePlaintext(text: string): boolean {
    if (this.#closed) return false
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
    if (this.#closed || this.#bond?.detached()) return
    this.#closed = true
    this.#notifyClose()
  }

  #notifyClose(): void {
    this.#webrtc?.stop(); this.#webrtc = undefined
    this.#bond?.stop()
    const handler = this.#onClose
    this.#onClose = undefined
    handler?.()
  }
}
