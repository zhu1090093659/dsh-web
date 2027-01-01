import { randomBytes } from 'node:crypto'
import { createSocket, type Socket, type RemoteInfo } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import { isIPv4, isIPv6 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { crc32 } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import type { Hooks, Lane } from './bond-paths.ts'
import { isUnadvertisableInterface, privateIPv4 } from './lan.ts'
import { DEFAULT_PUBLIC_STUN } from './public-stun.ts'

type Kind = 'lan' | 'v6' | 'wan'
interface Peer { ip: string; port: number }
export interface AutoOptions { readonly mode: 'lan' | 'all'; readonly loopbackStunPort?: number }

export function autoOptions(raw: string | undefined): AutoOptions | undefined {
  if (raw === undefined || raw === '' || raw === 'all') return { mode: 'all' }
  return raw === 'lan' ? { mode: 'lan' } : undefined
}

export function publicV4(ip: string): boolean {
  if (!isIPv4(ip) || privateIPv4(ip)) return false
  const [a = 0, b = 0, c = 0] = ip.split('.').map(Number)
  return a > 0 && a < 224 && a !== 127 && !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113)
}

function globalV6(ip: string): boolean {
  return !ip.includes('%') && !ip.includes('.') && isIPv6(ip) && /^[23][0-9a-f]{3}:/i.test(ip) && !/^(2001:(?:0*:|0*db8:)|2002:|3fff:)/i.test(ip)
}

function numberOf(ip: string): number { return ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0) }
function physical() {
  return Object.entries(networkInterfaces()).flatMap(([name, rows]) => isUnadvertisableInterface(name) ? [] : rows ?? [])
}
function localNetworks() {
  return physical().filter(row =>
    !row.internal && row.family === 'IPv4' && privateIPv4(row.address) && isIPv4(row.netmask)).slice(0, 8)
}

function canonical(ip: string): string { return isIPv6(ip) ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip }

const cookie = 0x2112a442
export function mappedV4(data: Buffer, tx: Buffer): Peer | undefined {
  if (data.length < 20 || data.length > 1200 || data.readUInt16BE() !== 0x101 || data.readUInt16BE(2) !== data.length - 20 ||
    data.readUInt32BE(4) !== cookie || !tx.equals(data.subarray(8, 20))) return undefined
  let result: Peer | undefined
  for (let i = 20; i < data.length;) {
    if (i + 4 > data.length) return undefined
    const type = data.readUInt16BE(i), length = data.readUInt16BE(i + 2)
    const end = i + 4 + ((length + 3) & ~3)
    if (end > data.length) return undefined
    if (type === 0x8028 && (length !== 4 || end !== data.length ||
      data.readUInt32BE(i + 4) !== ((crc32(data.subarray(0, i)) ^ 0x5354554e) >>> 0))) return undefined
    if (type === 0x20) {
      if (result || length !== 8 || data.readUInt16BE(i + 4) !== 1) return undefined
      const ip = Buffer.alloc(4)
      ip.writeUInt32BE((data.readUInt32BE(i + 8) ^ cookie) >>> 0)
      result = { ip: ip.join('.'), port: data.readUInt16BE(i + 6) ^ 0x2112 }
    }
    i = end
  }
  return result
}

// Anonymous Binding requests go to the built-in public pool with a retry and a bounded
// window. The host uses the most frequently reported mapping, with a 200 ms settle window
// after the first response so one fast but different reflector cannot win by itself.
export function preferredSTUNMapping(samples: readonly { ip: string; port: number }[]): { ip: string; port: number } | undefined {
  const counts = new Map<string, { peer: { ip: string; port: number }; count: number; first: number }>()
  samples.forEach((peer, index) => {
    const key = peer.ip + ':' + peer.port, row = counts.get(key)
    if (row) row.count++
    else counts.set(key, { peer, count: 1, first: index })
  })
  return [...counts.values()].sort((a, b) => b.count - a.count || a.first - b.first)[0]?.peer
}

function observe(socket: Socket, fixture?: number): Promise<Peer | undefined> {
  const fixed = fixture !== undefined
  return new Promise(resolve => {
    interface Observer { readonly peer: Peer; readonly tx: Buffer; readonly request: Buffer; answered: boolean }
    const observers = new Map<string, Observer>(), samples: Peer[] = []
    let done = false, lookupsRemaining = fixed ? 0 : DEFAULT_PUBLIC_STUN.length, settle: NodeJS.Timeout | undefined
    const timeout = setTimeout(() => finish(), 1800)
    const retry = setTimeout(sendAll, 450)
    function finish(explicit?: Peer): void {
      if (done) return
      done = true; clearTimeout(timeout); clearTimeout(retry); if (settle) clearTimeout(settle)
      socket.off('message', read); socket.off('close', closed); resolve(explicit ?? preferredSTUNMapping(samples))
    }
    function closed(): void { finish() }
    function send(target: Observer): void {
      if (done) return
      try { socket.send(target.request, target.peer.port, target.peer.ip, err => { if (err && fixed) finish() }) } catch { if (fixed) finish() }
    }
    function sendAll(): void {
      if (done) return
      for (const target of observers.values()) if (!target.answered) send(target)
    }
    function add(ip: string, port: number): void {
      if (done) return
      if (!fixed && !publicV4(ip)) return
      const key = ip + ':' + port
      if (observers.has(key)) return
      const tx = randomBytes(12), request = Buffer.alloc(20)
      request.writeUInt16BE(1); request.writeUInt32BE(cookie, 4); tx.copy(request, 8)
      const target: Observer = { peer: { ip, port }, tx, request, answered: false }
      observers.set(key, target); send(target)
    }
    function read(data: Buffer, from: RemoteInfo): void {
      if (done) return
      const target = observers.get(from.address + ':' + from.port)
      if (!target || target.answered) return
      const peer = mappedV4(data, target.tx)
      if (!peer || peer.port < 1024 || (!fixed && !publicV4(peer.ip)) || (fixed && peer.ip !== '127.0.0.1')) return
      target.answered = true; samples.push(peer)
      if (fixed) { finish(peer); return }
      if (lookupsRemaining === 0 && [...observers.values()].every(item => item.answered)) { finish(); return }
      if (!settle) settle = setTimeout(() => finish(), 200)
    }
    socket.on('message', read); socket.once('close', closed)
    if (fixed) { add('127.0.0.1', fixture); return }
    for (const target of DEFAULT_PUBLIC_STUN) {
      void lookup(target.host, { family: 4 }).then(address => {
        lookupsRemaining--; add(address.address, target.port); if (done) return
        if (lookupsRemaining === 0 && [...observers.values()].every(item => item.answered)) finish()
      }, () => { lookupsRemaining-- })
    }
  })
}

// Reassemble at most eight bounded sealed envelopes. Only the bond verifies and delivers the result.
export class Pieces {
  readonly #sets = new Map<number, { at: number; parts: string[]; received: number }>()
  accept(frame: string, now = performance.now()): string | undefined {
    const match = /^([1-9][0-9]{0,14})[.](0|[1-9][0-9]?)[.]([1-9][0-9]?)[.]/.exec(frame)
    if (!match) return undefined
    const number = Number(match[1]), index = Number(match[2]), count = Number(match[3])
    const body = frame.slice(match[0].length)
    if (count > 64 || index >= count || !body || body.length > 1024 || (index < count - 1 && body.length !== 1024)) return undefined
    if (count === 1) return body
    for (const [id, set] of this.#sets) if (now - set.at > 2000) this.#sets.delete(id)
    let set = this.#sets.get(number)
    if (!set) {
      if (this.#sets.size >= 8) return undefined
      set = { at: now, parts: Array<string>(count), received: 0 }; this.#sets.set(number, set)
    }
    if (set.parts.length !== count || set.parts[index] !== undefined) return undefined
    set.parts[index] = body
    if (++set.received !== count) return undefined
    this.#sets.delete(number)
    return set.parts.join('')
  }
}

export function automatic(options: AutoOptions, hooks: Hooks, checkProbe: (packet: string) => boolean) {
  const fixture = options.loopbackStunPort
  const paths = new Map<Kind, () => void>()
  const attempted = new Map<Kind, number>()
  let stopped = false
  async function exchange(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { kind: requested, ip, port } = request
    if (stopped || (requested !== 'lan' && requested !== 'wan' && requested !== 'v6')) return {}
    const kind: Kind = requested
    const previous = attempted.get(kind)
    if (previous !== undefined && performance.now() - previous < 5000) return {}
    let peer: Peer | undefined
    if (kind !== 'lan') {
      if (options.mode !== 'all' || typeof ip !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) return {}
      if (fixture ? kind !== 'wan' || ip !== '127.0.0.1' : !(kind === 'v6' ? globalV6(ip) : publicV4(ip))) return {}
      peer = { ip: canonical(ip), port }
    }
    attempted.set(kind, performance.now())
    const local = kind === 'lan' && !fixture ? localNetworks() : []
    const v6 = kind === 'v6' ? physical().find(r => !r.internal && globalV6(r.address))?.address : undefined
    if ((kind === 'lan' && local.length === 0) || (kind === 'v6' && !v6)) return {}
    paths.get(kind)?.()
    const socket = createSocket(v6 ? 'udp6' : 'udp4')
    const slot = randomBytes(16).toString('base64url')
    const prefix = `D1.${slot}.`
    const pieces = new Pieces()
    let closed = false, serial = 0
    const lane: Lane = { kind: 'udp', datagramLimit: 65536, stop: close, confirmed: () => clearTimeout(expire),
      send(packet) {
        if (closed || !peer || packet.length > 65536) return false
        try {
          if (socket.getSendQueueSize() > 256 * 1024) return false
          const count = Math.ceil(packet.length / 1024), id = ++serial
          for (let i = 0; i < count; i++) {
            const body = prefix + `${id}.${i}.${count}.` + packet.slice(i * 1024, i * 1024 + 1024)
            socket.send(body, peer.port, peer.ip, err => { if (err) close() })
          }
          return true
        } catch { close(); return false }
      },
    }
    // Discard unreachable endpoints even when the signaling peer supplied a plausible public address.
    const expire = setTimeout(close, 8000)
    expire.unref()
    function close(): void {
      if (closed) return
      closed = true; clearTimeout(expire); paths.delete(kind); hooks.down(lane)
      try { socket.close() } catch { /* bind failed */ }
    }
    paths.set(kind, close)
    socket.on('error', close)
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject)
        socket.once('close', () => reject(new Error('path closed')))
        socket.bind(0, v6 ?? (fixture ? '127.0.0.1' : '0.0.0.0'), resolve)
      })
      const bound = socket.address().port
      const mapped = kind === 'wan' ? await observe(socket, fixture) : undefined
      if (closed || stopped || (kind === 'wan' && !mapped)) { close(); return {} }
      socket.on('message', (data, sender) => {
        if (closed || data.length > 1200 || sender.port < 1024) return
        if (peer && (sender.port !== peer.port || sender.address !== peer.ip)) return
        const raw = data.toString('latin1')
        if (!raw.startsWith(prefix)) return
        const packet = pieces.accept(raw.slice(prefix.length))
        if (!packet) return
        if (!peer) {
          // Never dial a private address supplied by the phone. Admit only an authenticated, on-link first probe.
          if (!privateIPv4(sender.address) || !local.some(r => ((numberOf(r.address) ^ numberOf(sender.address)) & numberOf(r.netmask)) === 0) || !checkProbe(packet)) return
          peer = { ip: sender.address, port: sender.port }; hooks.up(lane)
        }
        hooks.receive(lane, packet)
      })
      if (peer) hooks.up(lane)
      if (mapped) return { ...mapped, slot }
      if (v6) return { ip: v6, port: bound, slot }
      return { addresses: local.map(r => r.address), port: bound, slot }
    } catch { close(); return {} }
  }
  return { exchange, stop() { stopped = true; for (const close of paths.values()) close() } }
}
