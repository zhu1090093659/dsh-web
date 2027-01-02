
import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { dirname, join } from 'node:path'
import { WS_PATH } from '../core/protocol.ts'
import { EDGE_ORIGIN_HEADER, EDGE_STANDALONE_HEADER, EDGE_TOKEN_HEADER, edgeMarkerHeaders } from './edge-origin.ts'
import { dshHome } from './dsh-home.ts'
import type { RelayBridgeStart } from './relay-connector.ts'

export const BRIDGE_AUTH_HEADER = 'authorization'
export const BRIDGE_HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-visitor',
  'cf-ray',
  'cf-ipcity',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-real-ip',
  EDGE_TOKEN_HEADER,
  EDGE_ORIGIN_HEADER,
  EDGE_STANDALONE_HEADER,
  'x-whale-route',
])

const HTTP_BODY = 1
const WS_BINARY = 2
const WS_TEXT = 3

export const BRIDGE_RETRY_BASE_MS = 1_000
export const BRIDGE_RETRY_MAX_MS = 30_000
export const BRIDGE_PING_MS = 15_000
const BRIDGE_UPGRADE_TIMEOUT_MS = 12_000

export const BRIDGE_NOT_FOUND_BODY = '{"error":"not-found"}'

export function isBridgeInboundPath(url: string): boolean {
  const query = url.indexOf('?')
  return (query === -1 ? url : url.slice(0, query)) === WS_PATH
}

export type BridgeHeaderPairs = ReadonlyArray<readonly [string, string]>

function headerPairs(raw: unknown): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  if (!Array.isArray(raw)) return pairs
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry as [unknown, unknown]
    if (typeof name !== 'string' || typeof value !== 'string') continue
    pairs.push([name, value])
  }
  return pairs
}

export function relayBridgeDialUrl(endpoint: string, id: string): string {
  const url = new URL(endpoint)
  url.searchParams.set('id', id)
  return url.href
}

export function bridgeUpstreamHost(frameHost: unknown, hostname: string): string {
  if (typeof frameHost === 'string' && frameHost !== '') return frameHost
  return hostname
}

const UPSTREAM_ENCODING_HEADER = 'accept-encoding'
const UPSTREAM_ENCODING = 'identity'

export function bridgeUpstreamHeaders(frameHeaders: unknown, host: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of headerPairs(frameHeaders)) {
    const lowered = name.toLowerCase()
    if (BRIDGE_HOP_BY_HOP.has(lowered) || lowered === UPSTREAM_ENCODING_HEADER) continue
    headers[name] = value
  }
  headers.host = host
  headers[UPSTREAM_ENCODING_HEADER] = UPSTREAM_ENCODING
  return headers
}

export function bridgeUpgradeHeaders(endpoint: string, secret: string): Record<string, string> {
  return {
    host: new URL(endpoint).host,
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-key': randomBytes(16).toString('base64'),
    'sec-websocket-version': '13',
    [BRIDGE_AUTH_HEADER]: 'Bearer ' + secret,
  }
}

function encodeChunk(kind: number, id: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(5 + payload.byteLength)
  bytes[0] = kind
  new DataView(bytes.buffer).setUint32(1, id >>> 0)
  bytes.set(payload, 5)
  return bytes
}

function decodeChunk(data: Uint8Array): { kind: number; id: number; payload: Uint8Array } | undefined {
  if (data.byteLength < 5) return undefined
  return {
    kind: data[0],
    id: new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1),
    payload: data.subarray(5),
  }
}

export function encodeBridgeFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const length = payload.byteLength
  const head = length < 126 ? 6 : length < 65_536 ? 8 : 14
  const bytes = new Uint8Array(head + length)
  bytes[0] = 0x80 | opcode
  if (length < 126) {
    bytes[1] = 0x80 | length
  } else if (length < 65_536) {
    bytes[1] = 0x80 | 126
    bytes[2] = (length >>> 8) & 0xff
    bytes[3] = length & 0xff
  } else {
    bytes[1] = 0x80 | 127
    new DataView(bytes.buffer).setUint32(2, 0)
    new DataView(bytes.buffer).setUint32(6, length)
  }
  const mask = randomBytes(4)
  bytes.set(mask, head - 4)
  for (let index = 0; index < length; index += 1) bytes[head + index] = payload[index] ^ mask[index % 4]
  return bytes
}

export interface BridgeFrame {
  opcode: number
  payload: Buffer
}

export function createBridgeFrameParser(onFrame: (frame: BridgeFrame) => void): (incoming: Buffer) => void {
  const empty = Buffer.alloc(0)
  let buffer: Buffer = empty
  let used = 0
  let continuation: Buffer[] = []
  let continuationOpcode = 0x1
  return (incoming: Buffer): void => {
    // TLS often delivers a large image in hundreds of slices. Grow geometrically,
    // instead of copying the entire unfinished frame for every slice.
    if (used === 0) buffer = incoming
    else {
      if (used + incoming.length > buffer.length) {
        const grown = Buffer.allocUnsafe(Math.max(used * 2, used + incoming.length))
        buffer.copy(grown, 0, 0, used)
        buffer = grown
      }
      incoming.copy(buffer, used)
    }
    used += incoming.length
    for (;;) {
      if (used < 2) return
      const fin = (buffer[0] & 0x80) !== 0
      const opcode = buffer[0] & 0x0f
      const masked = (buffer[1] & 0x80) !== 0
      let length = buffer[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (used < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (used < 10) return
        length = Number(buffer.readBigUInt64BE(2))
        offset = 10
      }
      const maskAt = offset
      if (masked) offset += 4
      if (used < offset + length) return
      const payload = Buffer.from(buffer.subarray(offset, offset + length))
      if (masked) {
        const mask = buffer.subarray(maskAt, maskAt + 4)
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
      }
      used -= offset + length
      buffer = used === 0 ? empty : buffer.subarray(offset + length)
      if (opcode === 0x0) {
        continuation.push(payload)
        if (!fin) continue
        const message = Buffer.concat(continuation)
        continuation = []
        onFrame({ opcode: continuationOpcode, payload: message })
        continue
      }
      if ((opcode === 0x1 || opcode === 0x2) && !fin) {
        continuation = [payload]
        continuationOpcode = opcode
        continue
      }
      onFrame({ opcode, payload })
    }
  }
}

export type RelayBridgeState =
  | { state: 'idle' }
  | { state: 'dialing' }
  | { state: 'connected'; instance: string }
  | { state: 'failed'; error: string }

export interface RelayBridgeStateRecord {
  state: RelayBridgeState['state']
  instance: string
  hostname: string
  endpoint: string
  upstream: string
  at: string
  error?: string
}

export function relayBridgeStateFile(home: string = dshHome()): string {
  return join(home, 'remote-web-ui-relay-bridge.json')
}

export function writeRelayBridgeState(file: string, record: RelayBridgeStateRecord): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const staged = file + '.tmp'
    writeFileSync(staged, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    renameSync(staged, file)
  } catch {
  }
}

export interface RelayBridgeConnectorOptions {
  endpoint: string
  id: string
  secret: string
  hostname: string
  upstream: string
  baseDelayMs?: number
  maxDelayMs?: number
  timerFn?: (fn: () => void, ms: number) => { unref?: () => void }
  onState?: (state: RelayBridgeState) => void
  standalone?: boolean
  upgradeTimeoutMs?: number
  openTlsSocket?: (target: URL, timeoutMs: number) => Promise<import('node:net').Socket>
  allowInbound?: () => boolean
}

interface BridgePeer {
  socket: import('node:net').Socket
  closed: boolean
  close: (code: number, reason: string) => void
  text: (body: string) => void
  binary: (body: Buffer) => void
  pause: () => void
  resume: () => void
}

class PreconnectedAgent extends http.Agent {
  readonly #socket: import('node:net').Socket
  constructor(socket: import('node:net').Socket) {
    super({ keepAlive: false, maxSockets: 1 })
    this.#socket = socket
  }
  override createConnection(): import('node:net').Socket {
    return this.#socket
  }
}

export class RelayBridgeConnector {
  private socket: import('node:net').Socket | undefined
  private upgrade: http.ClientRequest | undefined
  private heartbeat: NodeJS.Timeout | undefined
  private timer: { unref?: () => void } | undefined
  private stateValue: RelayBridgeState = { state: 'idle' }
  private attempts = 0
  private disposed = false
  private dialEpoch = 0
  private readonly requests = new Map<number, http.ClientRequest>()
  private readonly responses = new Map<number, http.IncomingMessage>()
  private readonly peers = new Map<number, BridgePeer>()

  private readonly options: RelayBridgeConnectorOptions

  constructor(options: RelayBridgeConnectorOptions) {
    this.options = options
  }

  get state(): RelayBridgeState {
    return this.stateValue
  }

  get connected(): boolean {
    return this.socket !== undefined
  }

  start(): void {
    if (this.disposed) return
    this.clearTimer()
    this.teardown()
    this.setState({ state: 'dialing' })
    this.dial()
  }

  stop(): void {
    this.disposed = true
    this.clearTimer()
    this.teardown()
    this.setState({ state: 'idle' })
  }

  private dial(): void {
    if (this.disposed) return
    const { endpoint, id, secret } = this.options
    const epoch = ++this.dialEpoch
    const url = relayBridgeDialUrl(endpoint, id)
    const target = new URL(url)
    if (this.options.standalone === true && target.protocol !== 'wss:') {
      this.fail('standalone connector requires a wss endpoint')
      return
    }
    const headers = bridgeUpgradeHeaders(endpoint, secret)
    const timeoutMs = this.options.upgradeTimeoutMs ?? BRIDGE_UPGRADE_TIMEOUT_MS
    if (this.options.openTlsSocket !== undefined) {
      void this.dialOverTlsSocket(target, headers, timeoutMs, epoch)
      return
    }
    const transport = target.protocol === 'wss:' ? https : http
    const request = transport.request({
      host: target.hostname,
      port: target.port === '' ? (target.protocol === 'wss:' ? 443 : 80) : Number(target.port),
      path: target.pathname + target.search,
      method: 'GET',
      headers,
    })
    this.watchUpgradeRequest(request, timeoutMs)
  }

  private watchUpgradeRequest(request: http.ClientRequest, timeoutMs: number): void {
    this.upgrade = request
    const deadline = setTimeout(() => {
      if (this.upgrade !== request) return
      request.destroy(new Error('relay upgrade timed out'))
    }, timeoutMs)
    deadline.unref?.()
    request.once('close', () => { clearTimeout(deadline) })
    const finish = (): boolean => {
      clearTimeout(deadline)
      if (this.upgrade !== request) return false
      this.upgrade = undefined
      return true
    }
    request.on('upgrade', (response: http.IncomingMessage, socket: import('node:net').Socket, head: Buffer) => {
      if (!finish()) { socket.destroy(); return }
      if (response.statusCode !== 101) {
        socket.destroy()
        this.fail('upgrade answered ' + String(response.statusCode))
        return
      }
      this.attach(socket, head)
    })
    request.on('response', (response: http.IncomingMessage) => {
      response.resume()
      if (finish()) this.fail('refused with ' + String(response.statusCode))
    })
    request.on('error', (error: Error) => { if (finish()) this.fail(error.message) })
    request.end()
  }

  private async dialOverTlsSocket(target: URL, headers: Record<string, string>, timeoutMs: number, epoch: number): Promise<void> {
    const opener = this.options.openTlsSocket
    if (opener === undefined) return
    let socket: import('node:net').Socket
    try {
      socket = await opener(target, timeoutMs)
    } catch (error) {
      if (this.disposed || epoch !== this.dialEpoch) return
      this.fail(error instanceof Error ? error.message : 'tls-connect-failed')
      return
    }
    if (this.disposed || epoch !== this.dialEpoch) { socket.destroy(); return }
    const request = http.request({
      host: target.hostname,
      port: target.port === '' ? 443 : Number(target.port),
      path: target.pathname + target.search,
      method: 'GET',
      headers,
      agent: new PreconnectedAgent(socket),
    })
    this.watchUpgradeRequest(request, timeoutMs)
  }
  private attach(socket: import('node:net').Socket, head: Buffer): void {
    this.socket = socket
    socket.setNoDelay(true)
    socket.setKeepAlive(true, BRIDGE_PING_MS)
    let missed = 0
    let closed = 'socket closed'
    const parse = createBridgeFrameParser(frame => {
      if (this.socket !== socket || socket.destroyed) return
      if (frame.opcode === 0x8 && frame.payload.length >= 2) {
        closed = 'relay closed (code ' + String(frame.payload.readUInt16BE(0)) + ')'
      }
      this.onBridgeFrame(frame)
    })
    socket.on('data', (incoming: Buffer) => {
      if (this.socket !== socket) return
      missed = 0
      parse(incoming)
    })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== undefined) closed = `socket error (${error.code})`
    })
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.teardown()
      this.fail(closed)
    })
    // The upstream relay link exists even with no phone attached. WebSocket control
    // frames do not enter the phone protocol or create a second application heartbeat.
    this.heartbeat = setInterval(() => {
      if (this.socket !== socket || socket.destroyed) return
      if (missed >= 2) {
        closed = 'relay heartbeat timeout'
        socket.destroy()
        return
      }
      this.attempts = 0
      missed += 1
      this.write(0x9, Buffer.alloc(0))
    }, BRIDGE_PING_MS)
    this.heartbeat.unref?.()
    this.setState({ state: 'connected', instance: this.options.id })
    if (head.length > 0) parse(head)
  }

  private sendText(text: string): void {
    this.write(0x1, Buffer.from(text))
  }

  private sendChunk(bytes: Uint8Array): void {
    this.write(0x2, Buffer.from(bytes))
  }

  private write(opcode: number, body: Buffer): void {
    const socket = this.socket
    if (socket === undefined || socket.destroyed) return
    socket.write(encodeBridgeFrame(opcode, body))
  }

  private onBridgeFrame(frame: BridgeFrame): void {
    if (frame.opcode === 0x8) {
      this.socket?.destroy()
      return
    }
    if (frame.opcode === 0x9) {
      this.socket?.write(encodeBridgeFrame(0xa, frame.payload))
      return
    }
    if (frame.opcode === 0x1) {
      this.onControl(frame.payload.toString('utf8'))
      return
    }
    if (frame.opcode !== 0x2) return
    const chunk = decodeChunk(frame.payload)
    if (chunk === undefined) return
    if (chunk.kind === HTTP_BODY) {
      this.requests.get(chunk.id)?.write(Buffer.from(chunk.payload))
      return
    }
    const peer = this.peers.get(chunk.id)
    if (peer === undefined) return
    if (chunk.kind === WS_TEXT) peer.text(Buffer.from(chunk.payload).toString('utf8'))
    if (chunk.kind === WS_BINARY) peer.binary(Buffer.from(chunk.payload))
  }

  private onControl(raw: string): void {
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }
    const id = typeof frame.id === 'number' ? frame.id : -1
    switch (frame.t) {
      case 'req':
        this.startHttp(id, frame)
        return
      case 'end':
        this.requests.get(id)?.end()
        return
      case 'ws-open':
        void this.openSocket(id, frame)
        return
      case 'ws-close':
        this.peers.get(id)?.close(typeof frame.code === 'number' ? frame.code : 1000, String(frame.reason ?? ''))
        this.peers.delete(id)
        return
      case 'pause':
        this.pauseStream(id)
        return
      case 'resume':
        this.resumeStream(id)
        return
      case 'cancel':
      case 'close': {
        const peer = this.peers.get(id)
        if (peer !== undefined) {
          this.peers.delete(id)
          peer.close(1000, String(frame.reason ?? 'closed'))
          return
        }
        const response = this.responses.get(id)
        if (response !== undefined) {
          this.responses.delete(id)
          response.destroy()
        }
        const request = this.requests.get(id)
        if (request !== undefined) {
          this.requests.delete(id)
          request.destroy()
        }
        return
      }
      default:
        // Ignore unknown frames so an older bridge remains compatible with a newer peer.
        return
    }
  }

  private pauseStream(id: number): void {
    this.responses.get(id)?.pause()
    this.peers.get(id)?.pause()
  }

  private resumeStream(id: number): void {
    this.responses.get(id)?.resume()
    this.peers.get(id)?.resume()
  }

  private inboundAllowed(): boolean {
    try { return this.options.allowInbound?.() !== false } catch { return false }
  }

  private refuseForbidden(id: number): void {
    const body = Buffer.from('{"error":"forbidden"}')
    this.sendText(JSON.stringify({
      t: 'res',
      id,
      status: 403,
      statusText: 'Forbidden',
      headers: [
        ['content-type', 'application/json'],
        ['content-length', String(body.byteLength)],
        ['connection', 'close'],
      ],
    }))
    this.sendChunk(encodeChunk(HTTP_BODY, id, body))
    this.sendText(JSON.stringify({ t: 'fin', id }))
  }

  private refuseNotFound(id: number): void {
    const body = Buffer.from(BRIDGE_NOT_FOUND_BODY)
    this.sendText(JSON.stringify({
      t: 'res',
      id,
      status: 404,
      statusText: 'Not Found',
      headers: [
        ['content-type', 'application/json'],
        ['content-length', String(body.byteLength)],
        ['connection', 'close'],
      ],
    }))
    this.sendChunk(encodeChunk(HTTP_BODY, id, body))
    this.sendText(JSON.stringify({ t: 'fin', id }))
  }

  private startHttp(id: number, frame: Record<string, unknown>): void {
    const path = typeof frame.url === 'string' && frame.url !== '' ? frame.url : '/'
    if (!isBridgeInboundPath(path)) {
      this.refuseNotFound(id)
      return
    }
    if (!this.inboundAllowed()) {
      this.refuseForbidden(id)
      return
    }
    const upstream = new URL(this.options.upstream)
    const method = typeof frame.method === 'string' ? frame.method : 'GET'
    const host = bridgeUpstreamHost(frame.host, this.options.hostname)
    const request = http.request({
      host: upstream.hostname,
      port: upstream.port === '' ? 80 : Number(upstream.port),
      path,
      method,
      headers: {
        ...bridgeUpstreamHeaders(frame.headers, host),
        ...edgeMarkerHeaders('relay-bridge', this.options.standalone === true),
      },
    }, (response: http.IncomingMessage) => {
      if (this.requests.get(id) !== request) { response.destroy(); return }
      this.requests.delete(id)
      this.responses.set(id, response)
      this.sendText(JSON.stringify({
        t: 'res',
        id,
        status: response.statusCode,
        statusText: response.statusMessage ?? '',
        headers: rawHeaderPairs(response.rawHeaders),
      }))
      response.on('data', (chunk: Buffer) => {
        if (this.responses.get(id) === response) this.sendChunk(encodeChunk(HTTP_BODY, id, chunk))
      })
      response.on('close', () => { if (this.responses.get(id) === response) this.responses.delete(id) })
      response.on('end', () => {
        if (this.responses.get(id) !== response) return
        this.responses.delete(id)
        this.sendText(JSON.stringify({ t: 'fin', id }))
      })
      response.on('error', (error: Error) => {
        if (this.responses.get(id) !== response) return
        this.responses.delete(id)
        this.sendText(JSON.stringify({ t: 'fail', id, message: error.message }))
      })
    })
    request.on('error', (error: Error) => {
      if (this.requests.get(id) !== request) return
      this.requests.delete(id)
      this.sendText(JSON.stringify({ t: 'fail', id, message: error.message }))
    })
    this.requests.set(id, request)
  }

  private async openSocket(id: number, frame: Record<string, unknown>): Promise<void> {
    const path = typeof frame.url === 'string' && frame.url !== '' ? frame.url : '/'
    if (!isBridgeInboundPath(path)) {
      this.sendText(JSON.stringify({ t: 'ws-fail', id, message: '404 ' + BRIDGE_NOT_FOUND_BODY }))
      return
    }
    if (!this.inboundAllowed()) {
      this.sendText(JSON.stringify({ t: 'ws-fail', id, message: '403 {"error":"forbidden"}' }))
      return
    }
    const upstream = new URL(this.options.upstream)
    const host = bridgeUpstreamHost(frame.host, this.options.hostname)
    const headers: Record<string, string> = {
      ...bridgeUpstreamHeaders(frame.headers, host),
      ...edgeMarkerHeaders('relay-bridge', this.options.standalone === true),
    }
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
    headers['sec-websocket-key'] = randomBytes(16).toString('base64')
    headers['sec-websocket-version'] = '13'
    if (this.options.standalone === true) { delete headers.authorization; delete headers.cookie }
    const owner = this.socket
    try {
      const dialed = await new Promise<{ socket: import('node:net').Socket; head: Buffer }>((resolve, reject) => {
        const request = http.request({
          host: upstream.hostname,
          port: upstream.port === '' ? 80 : Number(upstream.port),
          path,
          method: 'GET',
          headers,
        })
        request.on('upgrade', (response: http.IncomingMessage, socket: import('node:net').Socket, head: Buffer) => {
          resolve({ socket, head })
        })
        request.on('response', (response: http.IncomingMessage) => {
          response.resume()
          reject(new Error('upstream answered ' + String(response.statusCode) + ' instead of 101'))
        })
        request.on('error', (error: Error) => { reject(error) })
        request.setTimeout(BRIDGE_UPGRADE_TIMEOUT_MS, () => { request.destroy(new Error('upstream upgrade timed out')) })
        request.end()
      })
      if (this.socket !== owner || this.disposed) { dialed.socket.destroy(); return }
      dialed.socket.setTimeout(0)
      this.sendText(JSON.stringify({ t: 'ws-accept', id }))
      const peer: BridgePeer = {
        socket: dialed.socket,
        closed: false,
        close: (code: number, reason: string) => {
          if (peer.closed) return
          peer.closed = true
          const text = Buffer.from(reason)
          const payload = Buffer.alloc(2 + text.length)
          payload.writeUInt16BE(code, 0)
          text.copy(payload, 2)
          try {
            dialed.socket.write(encodeBridgeFrame(0x8, payload))
          } catch {
          }
          dialed.socket.destroy()
        },
        text: (body: string) => {
          if (!peer.closed) dialed.socket.write(encodeBridgeFrame(0x1, Buffer.from(body)))
        },
        binary: (body: Buffer) => {
          if (!peer.closed) dialed.socket.write(encodeBridgeFrame(0x2, body))
        },
        pause: () => { dialed.socket.pause() },
        resume: () => { dialed.socket.resume() },
      }
      const parse = createBridgeFrameParser((incoming) => {
        if (this.peers.get(id) !== peer || peer.closed) return
        if (incoming.opcode === 0x1) {
          this.sendChunk(encodeChunk(WS_TEXT, id, incoming.payload))
          return
        }
        if (incoming.opcode === 0x2) {
          this.sendChunk(encodeChunk(WS_BINARY, id, incoming.payload))
          return
        }
        if (incoming.opcode === 0x8) {
          const code = incoming.payload.length >= 2 ? incoming.payload.readUInt16BE(0) : 1005
          const reason = incoming.payload.length > 2 ? incoming.payload.subarray(2).toString('utf8') : ''
          this.peers.delete(id)
          peer.closed = true
          dialed.socket.destroy()
          this.sendText(JSON.stringify({ t: 'ws-close', id, code, reason }))
          return
        }
        if (incoming.opcode === 0x9) dialed.socket.write(encodeBridgeFrame(0xa, incoming.payload))
      })
      dialed.socket.on('data', parse)
      dialed.socket.on('error', () => undefined)
      dialed.socket.on('close', () => {
        if (this.peers.get(id) !== peer || peer.closed) return
        this.peers.delete(id)
        peer.closed = true
        this.sendText(JSON.stringify({ t: 'ws-close', id, code: 1006, reason: 'upstream-closed' }))
      })
      this.peers.set(id, peer)
      if (dialed.head.length > 0) parse(dialed.head)
    } catch (error) {
      if (this.socket !== owner || this.disposed) return
      this.sendText(JSON.stringify({ t: 'ws-fail', id, message: error instanceof Error ? error.message : String(error) }))
    }
  }

  private fail(error: string): void {
    if (this.disposed) return
    this.setState({ state: 'failed', error })
    this.scheduleRetry()
  }

  private scheduleRetry(): void {
    if (this.disposed) return
    const base = this.options.baseDelayMs ?? BRIDGE_RETRY_BASE_MS
    const max = this.options.maxDelayMs ?? BRIDGE_RETRY_MAX_MS
    const delay = Math.min(base * 2 ** this.attempts, max)
    this.attempts += 1
    const timerFn = this.options.timerFn ?? ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return timer
    })
    const attempt = timerFn(() => {
      if (this.timer !== attempt || this.disposed) return
      this.timer = undefined
      this.dial()
    }, delay)
    this.timer = attempt
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer as unknown as NodeJS.Timeout)
    this.timer = undefined
  }

  private teardown(): void {
    const pending = this.upgrade
    this.upgrade = undefined
    pending?.destroy()
    this.dialEpoch += 1
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    const socket = this.socket
    this.socket = undefined
    socket?.destroy()
    for (const [id, response] of this.responses) {
      this.responses.delete(id)
      response.destroy()
    }
    for (const [id, request] of this.requests) {
      this.requests.delete(id)
      request.destroy()
    }
    for (const [id, peer] of this.peers) {
      this.peers.delete(id)
      peer.close(1000, 'connector-closed')
    }
  }

  private setState(state: RelayBridgeState): void {
    this.stateValue = state
    try {
      this.options.onState?.(state)
    } catch {
      // Observer failures must not break the socket lifecycle.
    }
  }
}

export interface RelayBridgeRunner {
  start(start: RelayBridgeStart): void
  stop(): void
  readonly state: RelayBridgeState
}

export function createRelayBridgeRunner(options: {
  onState?: (state: RelayBridgeState) => void
  stateFile?: string | null
  now?: () => string
  standalone?: boolean
  upgradeTimeoutMs?: number
  openTlsSocket?: (target: URL, timeoutMs: number) => Promise<import('node:net').Socket>
} = {}): RelayBridgeRunner {
  const stateFile = options.stateFile === undefined ? relayBridgeStateFile() : options.stateFile
  const now = options.now ?? (() => new Date().toISOString())
  let connector: RelayBridgeConnector | undefined
  let lease: { instance: string; hostname: string; endpoint: string; upstream: string } | undefined
  const observe = (state: RelayBridgeState): void => {
    const target = lease
    if (stateFile !== null) {
      writeRelayBridgeState(stateFile, {
        state: state.state,
        instance: target?.instance ?? 'none',
        hostname: target?.hostname ?? 'none',
        endpoint: target?.endpoint ?? 'none',
        upstream: target?.upstream ?? 'none',
        at: now(),
        ...(state.state === 'failed' ? { error: state.error } : {}),
      })
    }
    options.onState?.(state)
  }
  return {
    start(start: RelayBridgeStart): void {
      const grant = start.claim.bridge
      if (grant === undefined) return
      connector?.stop()
      lease = {
        instance: start.identity.id,
        hostname: start.claim.hostname,
        endpoint: grant.endpoint,
        upstream: 'http://127.0.0.1:' + String(start.port),
      }
      connector = new RelayBridgeConnector({
        endpoint: lease.endpoint,
        id: start.identity.id,
        secret: start.identity.secret,
        hostname: lease.hostname,
        upstream: lease.upstream,
        ...(options.standalone === undefined ? {} : { standalone: options.standalone }),
        ...(options.upgradeTimeoutMs === undefined ? {} : { upgradeTimeoutMs: options.upgradeTimeoutMs }),
        ...(options.openTlsSocket === undefined ? {} : { openTlsSocket: options.openTlsSocket }),
        onState: observe,
      })
      connector.start()
    },
    stop(): void {
      connector?.stop()
      connector = undefined
    },
    get state(): RelayBridgeState {
      return connector?.state ?? { state: 'idle' }
    },
  }
}

function rawHeaderPairs(raw: string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (let index = 0; index + 1 < raw.length; index += 2) pairs.push([raw[index], raw[index + 1]])
  return pairs
}
