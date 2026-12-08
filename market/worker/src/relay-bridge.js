/**
 * Durable Object meeting point behind the stateless Worker. Each object holds
 * one approved connector socket and multiplexes HTTP request/response bodies and
 * WebSocket streams by stream id. Additive: quick-tunnel instances keep working.
 *
 * Frames on the socket:
 *   JSON text controls { t, id, ... }
 *   binary [kind:u8][streamId:u32be][payload]; kinds 1 HTTP, 2 WS binary,
 *   3 WS text. pause/resume close/reopen a stream's window; close frees it.
 *
 * A slow phone must not make the object buffer the whole stream: bodies pause at
 * BRIDGE_STREAM_HIGH, resume at LOW, drop overflow past PAUSED_CAP for unknown
 * connectors, and a stalled stream is harvested. Reconnects replace the socket;
 * streams on the old socket fail while the new socket's streams continue.
 */

import { relayFailure } from './relay-failure.js'
import {
  BRIDGE_CLOSE_REPLACED,
  BRIDGE_CLOSE_STALLED,
  BRIDGE_MAX_PER_ID,
  BRIDGE_MAX_PER_IP,
  BRIDGE_STREAM_HIGH,
  BRIDGE_STREAM_LOW,
  BRIDGE_STREAM_PAUSED_CAP,
  BRIDGE_STREAM_STALL_MS,
  HEAD_TIMEOUT_MS,
  REGISTER_WINDOW_MS,
  WS_OPEN_TIMEOUT_MS,
} from './relay-limits.js'
import {
  ID_RE,
  RELAY_BRIDGE_ATTACH_HEADER,
  RELAY_BRIDGE_MARKER,
  RELAY_BRIDGE_NO_CONNECTOR,
  RELAY_TRANSPORT_HEADER,
  SECRET_RE,
  sha256Hex,
  timingSafeEqualStr,
} from './relay.js'

/** The path the Worker rewrites an accepted connector upgrade to. The object
 * also requires RELAY_BRIDGE_ATTACH_HEADER, because a downstream phone could type
 * this path on its own relay hostname and must not be mistaken for a connector. */
export const BRIDGE_ATTACH_PATH = '/__relay_bridge/connector'
// Limits live in relay-limits.js and stay re-exported here for the connector and flow spec.
export {
  BRIDGE_CLOSE_REPLACED,
  BRIDGE_CLOSE_STALLED,
  BRIDGE_MAX_PER_ID,
  BRIDGE_MAX_PER_IP,
  BRIDGE_STREAM_HIGH,
  BRIDGE_STREAM_LOW,
  BRIDGE_STREAM_PAUSED_CAP,
  BRIDGE_STREAM_STALL_MS,
}

const HTTP_BODY = 1
const WS_BINARY = 2
const WS_TEXT = 3

/** Response headers a streaming Response may not carry, or that the connector's
 * own transport already spoke. */
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'content-length',
])

const NO_STORE = {
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
}

// Queue window that makes the controller's byte count the per-stream in-flight count.
const STREAM_QUEUING = new ByteLengthQueuingStrategy({ highWaterMark: BRIDGE_STREAM_HIGH })

// Bytes queued for the phone but not read; null when the stream is closed or errored.
function queuedBytes(controller) {
  if (controller === null || controller.desiredSize === null) return null
  const queued = BRIDGE_STREAM_HIGH - controller.desiredSize
  return queued > 0 ? queued : 0
}

/** One timer that never keeps the runtime alive on its own, like sleep. */
function startTimer(fn, ms) {
  const timer = setTimeout(fn, ms)
  if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') timer.unref()
  return timer
}

function encodeChunk(kind, id, payload) {
  const bytes = new Uint8Array(5 + payload.byteLength)
  bytes[0] = kind
  new DataView(bytes.buffer).setUint32(1, id >>> 0)
  bytes.set(payload, 5)
  return bytes
}

// Binary messages arrive as ArrayBuffer, view or Blob; the Blob case is why readers are async.
async function readIncoming(data) {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof Blob !== 'undefined' && data instanceof Blob) return new Uint8Array(await data.arrayBuffer())
  return null
}

function decodeChunk(bytes) {
  if (bytes.byteLength < 5) return null
  return { kind: bytes[0], id: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1), payload: bytes.subarray(5) }
}

const UTF8_ENCODER = new TextEncoder()

function truncateCloseReason(reason, maxBytes = 123) {
  const bytes = UTF8_ENCODER.encode(reason)
  if (bytes.byteLength <= maxBytes) return reason
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return new TextDecoder().decode(bytes.subarray(0, end))
}

function closeSocketSafely(socket, rawCode, rawReason) {
  const validCode = Number.isInteger(rawCode) && (rawCode === 1000 || (rawCode >= 3000 && rawCode <= 4999)) ? rawCode : 1000
  const reason = truncateCloseReason(rawReason)
  try {
    socket.close(validCode, reason)
  } catch {
    try {
      socket.close()
    } catch {
      // The phone side already went away.
    }
  }
}

/** One serial queue per socket: frames of one stream must not be reordered by an
 * async reader, so they are chained rather than fired concurrently. */
class SerialQueue {
  constructor() {
    this.tail = Promise.resolve()
  }

  push(task) {
    this.tail = this.tail.then(task).catch((error) => {
      console.warn(JSON.stringify({ relay: 'frame-error', message: String(error) }))
    })
  }
}

// Timeout that does not keep the runtime alive (Worker setTimeout returns a number, Node a handle).
function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') timer.unref()
  })
}

function deferred() {
  let settle
  const promise = new Promise((resolve) => { settle = resolve })
  return { promise, resolve: (value) => settle(value) }
}

/** The no-connector answer: the proxy path turns this into a same-request
 * fallback to quick without ever showing it to a phone. */
function noConnector() {
  return new Response(RELAY_BRIDGE_NO_CONNECTOR, {
    status: 409,
    headers: { ...NO_STORE, [RELAY_BRIDGE_MARKER]: RELAY_BRIDGE_NO_CONNECTOR },
  })
}

function bearerOf(header) {
  const value = typeof header === 'string' ? header.trim() : ''
  if (!value.toLowerCase().startsWith('bearer ')) return ''
  return value.slice(7).trim()
}

// No persistent storage: the long-lived credential means nothing survives eviction.
export class RelayBridge {
  constructor(state) {
    this.state = state
    this.connector = null
    // Per-object monotonic stream ids; each entry remembers its owning socket.
    this.http = new Map()
    this.sockets = new Map()
    this.verdicts = new Map()
    this.queues = new Map()
    // Replaced sockets: late close events must not touch a newer socket's streams.
    this.replaced = new WeakSet()
    this.nextId = 1
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === BRIDGE_ATTACH_PATH) return await this.attach(request)
    const upgrade = (request.headers.get('upgrade') ?? '').toLowerCase()
    if (upgrade === 'websocket') return await this.bridgeWebSocket(request)
    return await this.bridgeHttp(request)
  }

  // Newest connector wins; the previous socket is closed as replaced.
  async attach(request) {
    if (request.headers.get(RELAY_BRIDGE_ATTACH_HEADER) !== '1') {
      return new Response('not a connector attach', { status: 403, headers: NO_STORE })
    }
    if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
      return new Response('upgrade required', { status: 426, headers: NO_STORE })
    }
    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    server.accept()
    const previous = this.connector
    this.connector = server
    server.addEventListener('message', (event) => {
      const data = event.data
      const queue = this.queueOf(server)
      queue.push(async () => {
        await this.onConnectorMessage(server, data)
      })
    })
    server.addEventListener('close', () => {
      // A socket this object already replaced is history: its late close must
      // not take down a stream the newer socket is carrying.
      if (this.replaced.has(server) || this.connector !== server) return
      this.connector = null
      this.failOwnedBy(server, 'connector-closed')
    })
    if (previous !== null && previous !== server) {
      // Marked first, then failed, then closed. The marker is what makes a late
      // close event harmless, and the failure is what tells each of the old
      // socket's streams it may be asked again on the new one.
      this.replaced.add(previous)
      this.failOwnedBy(previous, 'connector-replaced')
      try {
        previous.close(1000, 'replaced')
      } catch {
        // A socket the runtime already dropped is the expected case on reconnect.
      }
    }
    console.log(JSON.stringify({
      relay: 'bridge-attach',
      instance: this.state.id.toString(),
      replaced: previous !== null && previous !== server,
    }))
    return new Response(null, { status: 101, webSocket: client })
  }

  queueOf(socket) {
    const existing = this.queues.get(socket)
    if (existing !== undefined) return existing
    const queue = new SerialQueue()
    this.queues.set(socket, queue)
    return queue
  }

  async bridgeHttp(request) {
    const connector = this.connector
    if (connector === null) return noConnector()
    const url = new URL(request.url)
    const id = this.nextId++
    const head = deferred()
    const entry = {
      head: head.resolve,
      controller: null,
      chunks: 0,
      bytes: 0,
      connector,
      // Flow state: window closed, drain count, dropped bytes and armed harvest.
      paused: false,
      progress: 0,
      dropped: 0,
      timer: null,
    }
    this.http.set(id, entry)

    connector.send(JSON.stringify({
      t: 'req',
      id,
      method: request.method,
      url: url.pathname + url.search,
      // The public origin the phone dialed, taken from the request URL rather
      // than from a header: this is the one value the connector must not lose,
      // and the host's local control plane is gated on it staying public.
      host: url.host,
      headers: [...request.headers],
    }))
    if (request.body === null) {
      connector.send(JSON.stringify({ t: 'end', id }))
    } else {
      void this.pumpRequestBody(request.body, connector, id)
    }

    const timedOut = Symbol('timeout')
    const settled = await Promise.race([head.promise, sleep(HEAD_TIMEOUT_MS).then(() => timedOut)])
    // A head that never arrives made no progress for the whole window, which is
    // the same failure a paused body is harvested with.
    const result = settled === timedOut
      ? { ok: false, code: 'stream-stalled', message: 'connector timed out on the response head' }
      : settled
    if (!result.ok) {
      this.http.delete(id)
      // A frozen code answers the module's canonical message; the detail this
      // object saw stays in the log, where a phone body cannot lose it.
      const frozen = relayFailure(result.code)
      if (frozen !== undefined) {
        console.warn(JSON.stringify({ relay: 'stream-failed', id, code: result.code, detail: result.message }))
        return frozen
      }
      const status = settled === timedOut ? 504 : 502
      return new Response('relay bridge: ' + result.message, { status, headers: NO_STORE })
    }
    // 204, 205 and 304 may not carry a body at all, so no stream, no controller.
    if (result.status === 204 || result.status === 205 || result.status === 304) {
      this.http.delete(id)
      this.clearStallWatch(entry)
      try {
        const headers = new Headers(result.headers)
        headers.set(RELAY_TRANSPORT_HEADER, 'bridge')
        return new Response(null, { status: result.status, statusText: result.statusText, headers })
      } catch {
        this.sendControl(connector, { t: 'close', id, reason: 'invalid-response' })
        return new Response('relay bridge: invalid upstream response', { status: 502, headers: NO_STORE })
      }
    }
    const stream = new ReadableStream({
      start: (controller) => {
        entry.controller = controller
      },
      // Only the phone reading this body drains it, so a pull is the one drain
      // signal a stream has: it is what reopens a window closed at HIGH.
      pull: () => { this.onStreamDrain(id, entry) },
      cancel: () => {
        this.http.delete(id)
        this.clearStallWatch(entry)
        this.sendControl(connector, { t: 'close', id, reason: 'client-cancelled' })
      },
    }, STREAM_QUEUING)
    try {
      const headers = new Headers(result.headers)
      headers.set(RELAY_TRANSPORT_HEADER, 'bridge')
      return new Response(stream, { status: result.status, statusText: result.statusText, headers })
    } catch {
      this.http.delete(id)
      this.clearStallWatch(entry)
      this.sendControl(connector, { t: 'close', id, reason: 'invalid-response' })
      return new Response('relay bridge: invalid upstream response', { status: 502, headers: NO_STORE })
    }
  }

  async pumpRequestBody(body, connector, id) {
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined) connector.send(encodeChunk(HTTP_BODY, id, value))
      }
      connector.send(JSON.stringify({ t: 'end', id }))
    } catch (error) {
      try {
        connector.send(JSON.stringify({ t: 'close', id, reason: 'upload: ' + String(error) }))
      } catch {
      }
    }
  }

  /** One control frame to the connector that owns a stream. A socket already
   * gone is the replaced-connector case, not an error at this end. */
  sendControl(connector, frame) {
    try {
      connector.send(JSON.stringify(frame))
    } catch {
    }
  }

  // Phone drained a chunk: reopen the window once the queue is back to LOW.
  onStreamDrain(id, entry) {
    if (entry.paused !== true) return
    entry.progress += 1
    const queued = queuedBytes(entry.controller)
    if (queued !== null && queued <= BRIDGE_STREAM_LOW) this.resumeStream(id, entry)
  }

  // Enqueue a connector chunk; pause at HIGH and drop past the paused cap.
  pushPayload(id, entry, payload) {
    const controller = entry.controller
    if (controller === null) return
    if (entry.paused) {
      const queued = queuedBytes(controller)
      if (queued !== null && queued + payload.byteLength > BRIDGE_STREAM_PAUSED_CAP) {
        if (entry.dropped === 0) {
          console.warn(JSON.stringify({ relay: 'stream-drop', id, cap: BRIDGE_STREAM_PAUSED_CAP }))
        }
        entry.dropped += payload.byteLength
        return
      }
    }
    try {
      controller.enqueue(payload)
    } catch {
      // The phone cancelled this body between the frame and this call.
      return
    }
    const queued = queuedBytes(controller)
    if (!entry.paused && queued !== null && queued >= BRIDGE_STREAM_HIGH) this.pauseStream(id, entry)
  }

  // Close the stream's window to stop connector chunks and upstream reads.
  pauseStream(id, entry) {
    if (entry.paused) return
    entry.paused = true
    this.sendControl(entry.connector, { t: 'pause', id })
    this.armStallWatch(id, entry)
    console.log(JSON.stringify({ relay: 'stream-pause', id, chunks: entry.chunks, dropped: entry.dropped }))
  }

  resumeStream(id, entry) {
    if (!entry.paused) return
    entry.paused = false
    this.clearStallWatch(entry)
    this.sendControl(entry.connector, { t: 'resume', id })
    console.log(JSON.stringify({ relay: 'stream-resume', id }))
  }

  /** Arm the harvest of one paused stream. Drain progress re-arms it by making
   * the armed counter stale, so no wall clock is read at all. */
  armStallWatch(id, entry) {
    this.clearStallWatch(entry)
    const armed = entry.progress
    entry.timer = startTimer(() => {
      entry.timer = null
      if (entry.paused !== true || this.http.get(id) !== entry) return
      if (entry.progress !== armed) {
        this.armStallWatch(id, entry)
        return
      }
      this.harvestStream(id, entry)
    }, BRIDGE_STREAM_STALL_MS)
  }

  clearStallWatch(entry) {
    if (entry.timer === null) return
    clearTimeout(entry.timer)
    entry.timer = null
  }

  // Harvest a stream with no drain progress and release its upstream. Once the
  // body has started no status is left, so abort the body and send the close frame
  // a phone cancel uses. BRIDGE_CLOSE_STALLED is reserved for a phone socket,
  // which this half cannot measure yet.
  harvestStream(id, entry) {
    this.http.delete(id)
    this.clearStallWatch(entry)
    this.sendControl(entry.connector, { t: 'close', id, reason: 'stream-stalled' })
    if (entry.controller !== null) {
      try {
        entry.controller.error(new Error('stream-stalled'))
      } catch {
      }
    }
    console.log(JSON.stringify({
      relay: 'stream-stalled',
      id,
      chunks: entry.chunks,
      bytes: entry.bytes,
      dropped: entry.dropped,
    }))
  }

  async bridgeWebSocket(request) {
    const connector = this.connector
    if (connector === null) return noConnector()
    const url = new URL(request.url)
    const id = this.nextId++
    const verdict = deferred()
    this.verdicts.set(id, { resolve: verdict.resolve, connector })
    connector.send(JSON.stringify({
      t: 'ws-open',
      id,
      url: url.pathname + url.search,
      host: url.host,
      headers: [...request.headers],
    }))
    const accepted = await Promise.race([verdict.promise, sleep(WS_OPEN_TIMEOUT_MS).then(() => false)])
    this.verdicts.delete(id)
    if (accepted !== true) {
      return new Response('relay bridge: connector refused the upgrade', { status: 502, headers: NO_STORE })
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    server.accept()
    const entry = { socket: server, connector }
    this.sockets.set(id, entry)
    const queue = new SerialQueue()
    server.addEventListener('message', (event) => {
      const data = event.data
      queue.push(async () => {
        const bytes = await readIncoming(data)
        if (bytes === null) return
        if (typeof bytes === 'string') {
          connector.send(encodeChunk(WS_TEXT, id, new TextEncoder().encode(bytes)))
          return
        }
        connector.send(encodeChunk(WS_BINARY, id, bytes))
      })
    })
    server.addEventListener('close', () => {
      this.sockets.delete(id)
      try {
        connector.send(JSON.stringify({ t: 'close', id, reason: 'downstream-closed' }))
      } catch {
        // The connector is gone; the object is about to fail everything anyway.
      }
    })
    return new Response(null, { status: 101, webSocket: client })
  }

  async onConnectorMessage(connector, data) {
    const raw = await readIncoming(data)
    if (raw === null) return
    if (typeof raw === 'string') {
      this.onControl(connector, raw)
      return
    }
    const decoded = decodeChunk(raw)
    if (decoded === null) return
    const { kind, id, payload } = decoded
    if (kind === HTTP_BODY) {
      const entry = this.http.get(id)
      if (entry === undefined || entry.connector !== connector) return
      entry.chunks += 1
      entry.bytes += payload.byteLength
      this.pushPayload(id, entry, payload)
      return
    }
    const peer = this.sockets.get(id)
    if (peer === undefined || peer.connector !== connector) return
    if (kind === WS_TEXT) peer.socket.send(new TextDecoder().decode(payload))
    else peer.socket.send(payload)
  }

  onControl(connector, raw) {
    let frame
    try {
      frame = JSON.parse(raw)
    } catch {
      console.warn(JSON.stringify({ relay: 'unparsable-control', bytes: raw.length }))
      return
    }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
      console.warn(JSON.stringify({ relay: 'unparsable-control', bytes: raw.length }))
      return
    }
    const id = typeof frame.id === 'number' ? frame.id : -1
    switch (frame.t) {
      case 'res': {
        const entry = this.http.get(id)
        if (entry === undefined || entry.connector !== connector) return
        const status = Number.isInteger(frame.status) && frame.status >= 200 && frame.status <= 599 ? frame.status : 502
        entry.head({
          ok: true,
          status,
          statusText: typeof frame.statusText === 'string' ? frame.statusText : '',
          headers: responseHeaders(frame.headers),
        })
        return
      }
      case 'fin': {
        const entry = this.http.get(id)
        if (entry === undefined || entry.connector !== connector) return
        this.http.delete(id)
        this.clearStallWatch(entry)
        console.log(JSON.stringify({ relay: 'bridge-done', id, chunks: entry.chunks, bytes: entry.bytes, dropped: entry.dropped }))
        if (entry.controller !== null) {
          try {
            entry.controller.close()
          } catch {
            // Already closed by a cancel from the other side.
          }
        }
        return
      }
      case 'fail': {
        const entry = this.http.get(id)
        if (entry !== undefined) {
          if (entry.connector !== connector) return
          this.http.delete(id)
          this.clearStallWatch(entry)
          // The connector could not reach its upstream, so what the phone reads
          // is that the instance is offline -- and that it may retry, because
          // the same request works once the host is back.
          entry.head({ ok: false, code: 'instance-offline', message: String(frame.message ?? 'unknown') })
          if (entry.controller !== null) {
            try {
              entry.controller.error(new Error(String(frame.message ?? 'connector-failed')))
            } catch {
              // Already closed or errored.
            }
          }
          return
        }
        const verdict = this.verdicts.get(id)
        if (verdict !== undefined && verdict.connector === connector) verdict.resolve(false)
        return
      }
      case 'ws-accept': {
        const verdict = this.verdicts.get(id)
        if (verdict !== undefined && verdict.connector === connector) verdict.resolve(true)
        return
      }
      case 'ws-fail': {
        const verdict = this.verdicts.get(id)
        if (verdict === undefined || verdict.connector !== connector) return
        console.warn(JSON.stringify({ relay: 'bridge-ws-refused', id, message: String(frame.message ?? 'unknown') }))
        verdict.resolve(false)
        return
      }
      case 'ws-close': {
        const peer = this.sockets.get(id)
        if (peer === undefined || peer.connector !== connector) return
        this.sockets.delete(id)
        closeSocketSafely(peer.socket, typeof frame.code === 'number' ? frame.code : 1000, String(frame.reason ?? ''))
        return
      }
      case 'close': {
        const peer = this.sockets.get(id)
        if (peer !== undefined) {
          if (peer.connector !== connector) return
          this.sockets.delete(id)
          closeSocketSafely(peer.socket, 1000, String(frame.reason ?? 'connector-cancelled'))
          return
        }
        const entry = this.http.get(id)
        if (entry === undefined || entry.connector !== connector) return
        this.http.delete(id)
        this.clearStallWatch(entry)
        const reason = String(frame.reason ?? 'connector-cancelled')
        entry.head({ ok: false, code: 'instance-offline', message: reason })
        if (entry.controller !== null) {
          try {
            entry.controller.error(new Error(reason))
          } catch {
            // Already closed or errored.
          }
        }
        return
      }
      default:
        console.warn(JSON.stringify({ relay: 'unknown-control', t: String(frame.t) }))
    }
  }

  /** A connector that goes away leaves no half-open stream behind: everything it
   * owned fails at once, and nothing another socket owns is touched. */
  failOwnedBy(connector, reason) {
    let failed = 0
    for (const [id, entry] of this.http) {
      if (entry.connector !== connector) continue
      this.http.delete(id)
      this.clearStallWatch(entry)
      // The reason travels as the code too: a frozen one answers with its own
      // status and the retry hint, anything older keeps the plain answer.
      entry.head({ ok: false, code: reason, message: reason })
      if (entry.controller !== null) {
        try {
          entry.controller.error(new Error(reason))
        } catch {
        }
      }
      failed += 1
    }
    for (const [id, peer] of this.sockets) {
      if (peer.connector !== connector) continue
      this.sockets.delete(id)
      // A replaced connector's phone sockets are told to reconnect at once; one
      // that merely went away is an internal error, not a server instruction.
      try {
        peer.socket.close(reason === 'connector-replaced' ? BRIDGE_CLOSE_REPLACED : 1011, reason)
      } catch {
      }
      failed += 1
    }
    for (const [id, verdict] of this.verdicts) {
      if (verdict.connector !== connector) continue
      this.verdicts.delete(id)
      verdict.resolve(false)
      failed += 1
    }
    this.queues.delete(connector)
    if (failed > 0) console.log(JSON.stringify({ relay: 'bridge-failed', reason, streams: failed }))
  }
}

function responseHeaders(raw) {
  const headers = new Headers()
  if (!Array.isArray(raw)) return headers
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry
    if (typeof name !== 'string' || typeof value !== 'string') continue
    if (DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue
    headers.append(name, value)
  }
  return headers
}

/**
 * The secret hash one id authenticates against: the lease row first (a claimed
 * instance), then the registry row (an instance that only runs the quick
 * connector). The bridge must be able to idle for both.
 * @returns the stored hash, or undefined when the id is unknown.
 */
async function bridgeSecretHashOf(env, id) {
  const lease = await env.DB.prepare('SELECT secret_hash FROM relay_leases WHERE id = ?1').bind(id).first()
  if (lease && typeof lease.secret_hash === 'string') return lease.secret_hash
  const registration = await env.DB.prepare('SELECT secret_hash FROM relay_registrations WHERE id = ?1').bind(id).first()
  if (registration && typeof registration.secret_hash === 'string') return registration.secret_hash
  return undefined
}

async function spendBridgeWindows(env, ip, id) {
  const windowStart = Math.floor(Date.now() / REGISTER_WINDOW_MS) * REGISTER_WINDOW_MS
  const buckets = ['ip:' + ip, 'id:' + id]
  const spend = (bucket) => env.DB.prepare(
    'INSERT INTO relay_rate_limit (bucket, window_start, count) VALUES (?1, ?2, 1) ON CONFLICT(bucket, window_start) DO UPDATE SET count = count + 1'
  ).bind(bucket, windowStart)
  const read = (bucket) => env.DB.prepare('SELECT count FROM relay_rate_limit WHERE bucket = ?1 AND window_start = ?2').bind(bucket, windowStart)
  await env.DB.batch([spend(buckets[0]), spend(buckets[1])])
  const counts = await env.DB.batch([read(buckets[0]), read(buckets[1])])
  return buckets.map((_, index) => {
    const rows = counts[index] && counts[index].results
    return Number(rows && rows[0] && rows[0].count) || 0
  })
}

// The Worker's bridge door. It authenticates before the object exists: unknown
// id and wrong secret answer alike, the upgrade shares the registry buckets, and
// only an approved connection reaches the object.

export async function handleRelayBridgeUpgrade(request, env) {
  const upgrade = (request.headers.get('upgrade') ?? '').toLowerCase()
  if (upgrade !== 'websocket') return new Response('upgrade required', { status: 426, headers: NO_STORE })
  if (env.RELAY_BRIDGE === undefined) return new Response('bridge unavailable', { status: 503, headers: NO_STORE })
  const url = new URL(request.url)
  const id = url.searchParams.get('id') ?? ''
  const presented = bearerOf(request.headers.get('authorization'))
  if (!ID_RE.test(id) || !SECRET_RE.test(presented)) return new Response('credential refused', { status: 403, headers: NO_STORE })

  let stored
  try {
    stored = await bridgeSecretHashOf(env, id)
  } catch {
    return new Response('relay storage unavailable', { status: 503, headers: NO_STORE })
  }
  // An unknown id and a wrong secret answer alike: this door is not an oracle
  // for other instances' hostnames, and the compare does not leak its answer.
  if (stored === undefined || !timingSafeEqualStr(await sha256Hex(presented), stored)) {
    return new Response('credential refused', { status: 403, headers: NO_STORE })
  }

  const ip = request.headers.get('cf-connecting-ip') || 'unknown'
  let spent
  try {
    spent = await spendBridgeWindows(env, ip, id)
  } catch {
    return new Response('relay storage unavailable', { status: 503, headers: NO_STORE })
  }
  if (spent[0] > BRIDGE_MAX_PER_IP || spent[1] > BRIDGE_MAX_PER_ID) {
    return new Response('rate limited', { status: 429, headers: NO_STORE })
  }

  const headers = new Headers(request.headers)
  headers.set(RELAY_BRIDGE_ATTACH_HEADER, '1')
  // The credential has done its work at the door and does not travel on.
  headers.delete('authorization')
  headers.delete('cookie')
  const attach = new Request(new URL(BRIDGE_ATTACH_PATH, url.origin).href, { method: 'GET', headers })
  return await env.RELAY_BRIDGE.get(env.RELAY_BRIDGE.idFromName(id)).fetch(attach)
}
