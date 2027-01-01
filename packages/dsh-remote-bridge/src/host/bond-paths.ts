import { createSocket } from 'node:dgram'
import { isIPv4, Socket } from 'node:net'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { WS_PATH } from '../core/protocol.ts'
import { privateIPv4 } from './lan.ts'

export interface Edge { origin: string; secret: string; match?: string; loopbackFixture?: boolean }
interface Endpoint { host: string; port: number }
export interface Lane {
  kind: 'primary' | 'region' | 'udp' | 'tcp' | 'quic' | 'webrtc'
  datagramLimit?: number
  confirmed?: () => void
  send: (packet: string) => boolean
  stop: () => void
}
export interface Hooks {
  up: (lane: Lane) => void
  down: (lane: Lane) => void
  receive: (lane: Lane, packet: string) => void
}

function endpoint(raw: string, local = false): Endpoint | undefined {
  const [host, text, extra] = raw.split(':')
  const port = Number(text)
  if (local) return host === '127.0.0.1' && Number.isInteger(port) && port >= 1024 && port <= 65535 ? { host, port } : undefined
  if (!host || !isIPv4(host) || extra !== undefined || String(port) !== text || !Number.isInteger(port) || port < 1024 || port > 65535 ||
    privateIPv4(host) || /^(?:0|127|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host) || parseInt(host, 10) >= 224) return undefined
  return { host, port }
}

export function configuredEdges(raw: string | undefined): Edge[] {
  if (!raw || typeof WebSocket === 'undefined') return []
  try {
    const rows: unknown = JSON.parse(raw)
    if (!Array.isArray(rows) || rows.length > 3) return []
    const result: Edge[] = []
    for (const row of rows) {
      const { origin, secret, match } = row as Edge
      const url = new URL(origin)
      if (url.protocol !== 'https:' || url.origin !== origin || typeof secret !== 'string' ||
        Buffer.from(secret, 'base64url').length !== 32 || Buffer.from(secret, 'base64url').toString('base64url') !== secret ||
        result.some(item => item.origin === origin) || (match !== undefined && !endpoint(match))) return []
      result.push({ origin, secret, ...(match === undefined ? {} : { match }) })
    }
    return result
  } catch { return [] }
}

function handle(ticket: string): string { return createHash('sha256').update(ticket).digest('base64url') }

function observed(reply: string, ticket: string, kind: 'udp' | 'tcp', at: Endpoint): Endpoint | undefined {
  if (reply.length > 64 || !/^WA1\.[\w-]{22}\./.test(reply)) return undefined
  const value = reply.slice(27)
  const mac = createHmac('sha256', ticket).update(kind + '.' + value).digest().subarray(0, 16)
  return timingSafeEqual(Buffer.from(reply.slice(4, 26), 'base64url'), mac) ? endpoint(value, at.host === '127.0.0.1') : undefined
}

// Reuse the observation socket for the whole UDP session. No packet can pick a new destination.
function punchUDP(at: Endpoint, ticket: string, hooks: Hooks): () => void {
  const socket = createSocket('udp4')
  let peer: Endpoint | undefined
  let stopped = false, tries = 0, cookie = ''
  const send = (dest: Endpoint, packet: string): boolean => {
    if (stopped || packet.length > 1200) return false
    socket.send(packet, dest.port, dest.host, error => { if (error) stop() })
    return true
  }
  const lane: Lane = { kind: 'udp', send: p => peer !== undefined && send(peer, p), stop }
  const tick = (): void => {
    if (++tries > 24) { stop(); return }
    send(at, 'WM1.' + handle(ticket) + cookie)
  }
  const timer = setInterval(tick, 180)
  function stop(): void {
    if (stopped) return
    stopped = true; clearInterval(timer); hooks.down(lane); socket.close()
  }
  socket.on('error', stop)
  socket.on('message', (bytes, from) => {
    if (stopped || bytes.length > 1200) return
    const packet = bytes.toString()
    if (peer !== undefined) {
      if (from.address === peer.host && from.port === peer.port) hooks.receive(lane, packet)
    } else if (from.address === at.host && from.port === at.port) {
      if (/^WC1\.[\w-]{22}$/.test(packet) && !cookie) { cookie = packet.slice(3); tick() }
      else if (cookie && packet.startsWith('WA1.')) {
        peer = observed(packet, ticket, 'udp', at)
        if (peer) { clearInterval(timer); hooks.up(lane) }
      }
    }
  })
  socket.bind(0, '0.0.0.0', () => { if (!stopped) tick() })
  return stop
}

// A failed simultaneous open never falls back to a passive listener or a different source port.
function punchTCP(at: Endpoint, ticket: string, hooks: Hooks): () => void {
  let socket = new Socket(), stopped = false, buffer = ''
  let peer: Endpoint | undefined
  const lane: Lane = { kind: 'tcp', stop, send: p => {
    if (stopped || socket.destroyed || socket.writableLength > 262144 || p.length > 65536) return false
    socket.write(p + '\n'); return true
  } }
  function stop(): void {
    if (stopped) return
    stopped = true; hooks.down(lane); socket.destroy()
  }
  socket.on('error', stop).setTimeout(5000, stop)
  socket.on('data', data => {
    buffer += data.toString()
    if (buffer.length > 64) { stop(); return }
    if (!buffer.endsWith('\n')) return
    peer = observed(buffer.slice(0, -1), ticket, 'tcp', at)
  })
  socket.once('close', () => {
    const remote = peer
    if (stopped || !remote || !localPort) { stop(); return }
    buffer = ''
    socket = new Socket()
    socket.on('error', stop).once('close', stop).setTimeout(3500, stop)
    socket.setNoDelay(true).on('data', data => {
      buffer += data.toString()
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        if (end > 65536) { stop(); return }
        hooks.receive(lane, buffer.slice(0, end)); buffer = buffer.slice(end + 1)
      }
      if (buffer.length > 65536) stop()
    })
    socket.connect({ ...remote, localPort, family: 4 }, () => { socket.setTimeout(0); hooks.up(lane) })
  })
  let localPort: number | undefined
  socket.connect(at, () => { localPort = socket.localPort; socket.write('WM1.' + handle(ticket) + '\n') })
  return stop
}

export function region(edge: Edge, hooks: Hooks) {
  const token = (): string => randomBytes(32).toString('base64url')
  const slot = token(), phone = token(), host = token()
  let stopped = false, attempted = false, backoff = 1000
  const punches: Array<() => void> = []
  let retry: NodeJS.Timeout | undefined, current: WebSocket | undefined
  function connect(): void {
    if (stopped) return
    const ws = new WebSocket('wss:' + edge.origin.slice(6) + WS_PATH, 'whale.edge.v1')
    current = ws
    const lane: Lane = { kind: 'region', stop: () => ws.close(), send: p => {
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1048576) return false
      ws.send(p); return true
    } }
    const timeout = setTimeout(() => ws.close(), 8000)
    ws.onopen = () => {
      if (stopped || ws.protocol !== 'whale.edge.v1') { ws.close(); return }
      ws.send(JSON.stringify({ secret: edge.secret, slot, host, phone }))
    }
    let ready = false
    ws.onmessage = event => {
      if (stopped || typeof event.data !== 'string') return
      if (ready) { hooks.receive(lane, event.data); return }
      if (event.data !== 'ready') { ws.close(); return }
      clearTimeout(timeout); ready = true; backoff = 1000; hooks.up(lane)
      const at = edge.match && endpoint(edge.match, edge.loopbackFixture)
      if (at && !attempted) {
        attempted = true; punches.push(punchUDP(at, host, hooks), punchTCP(at, host, hooks))
      }
    }
    ws.onerror = () => ws.close()
    ws.onclose = () => {
      clearTimeout(timeout); hooks.down(lane)
      if (!stopped) { retry = setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000) }
    }
  }
  connect()
  return { offer: { slot, phone, origin: edge.origin, match: edge.match }, stop: () => {
    stopped = true; clearTimeout(retry); current?.close(); for (const close of punches) close()
  } }
}
