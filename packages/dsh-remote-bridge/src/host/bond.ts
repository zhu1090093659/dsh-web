import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { region, type Edge, type Hooks, type Lane } from './bond-paths.ts'
import { automatic, type AutoOptions } from './auto-direct.ts'
import { BondTiming } from './bond-timing.ts'
import type { DesktopQUIC } from './direct-quic.ts'

interface Status { seenProbe: boolean; born: number; timing: BondTiming; avoid: number }
interface Pending { packet: string; at: number; first: number; lane: Lane; repaired: boolean }
const budget = 24 * 1024 * 1024
const windowSize = 256

// One AEAD session, one writer. Only the already sealed packet can move, never a re-issued RPC.
export function createBond(edges: Edge[], primary: Lane, deliver: (text: string) => void, fail: () => void,
  standby = false, quic?: DesktopQUIC, auto?: AutoOptions, waitingTimeoutMs = 12_000) {
  const key = randomBytes(32)
  const lanes = new Map<Lane, Status>()
  const waiting = new Map<number, Pending>()
  const buffered = new Map<number, string>()
  let used = 0, next = 1, outgoing = 0, pingId = 0, active = false, stopped = false
  let graceUntil = 0
  const mac = (direction: string, type: string, n: number, data: string): string =>
    createHmac('sha256', key).update(`${direction}.${type}.${n}.${data}`).digest('base64url')
  const encode = (t: string, n: number, data = ''): string => `W1.${t}.${n}.${mac('H', t, n, data)}.${data}`
  function ping(lane: Lane, state: Status, now: number): void {
    state.timing.sentProbe(++pingId, now); lane.send(encode('p', pingId))
  }
  function best(packet: string, except?: Lane): Lane | undefined {
    const now = performance.now()
    let selected: Lane | undefined, score = Infinity
    if (standby && except !== primary && lanes.has(primary) && (lanes.get(primary)?.avoid ?? 0) <= now) return primary
    for (const [lane, s] of lanes) {
      if (except === lane || (lane.kind === 'udp' && packet.length > (lane.datagramLimit ?? 1200)) ||
        (lane.kind === 'tcp' && packet.length > 65536) ||
        (lane.kind === 'webrtc' && packet.length > (lane.datagramLimit ?? 10485760))) continue
      if (lane !== primary && (s.timing.last === 0 || now - s.timing.last > 25000)) continue
      const latency = (s.timing.rtt || 500) + (lane.kind === 'region' ? 10 : lane === primary ? 5 : 0)
        + (s.avoid > now || s.timing.suspect(now) ? 10000 : 0)
      if (latency < score) { selected = lane; score = latency }
    }
    return selected
  }
  const receive = (lane: Lane, raw: string): void => {
    const status = lanes.get(lane)
    if (!status || stopped || raw.length > 10485760) return
    const match = /^W1\.([prad])\.([1-9]\d{0,14})\.([\w-]{43})\./.exec(raw)
    if (!match) return
    const [, t = '', value, proof = ''] = match, n = Number(value), data = raw.slice(match[0].length)
    if ((t === 'd') !== !!data || !timingSafeEqual(Buffer.from(proof), Buffer.from(mac('C', t, n, data)))) return
    if (!active) {
      if (lane !== primary) return
      active = true
      for (const [path, s] of lanes) ping(path, s, performance.now())
    }
    if (t === 'p') {
      lane.send(encode('r', n))
      // One SYN-equivalent probe may have hit a closed NAT filter before its peer sent anything.
      if (!status.seenProbe && status.timing.last === 0 && lane !== primary) {
        status.seenProbe = true; ping(lane, status, performance.now())
      }
      return
    }
    if (t === 'r') {
      if (status.timing.pong(n, performance.now())) lane.confirmed?.()
      return
    }
    if (t === 'a') {
      const entry = waiting.get(n)
      if (entry) {
        used -= entry.packet.length; waiting.delete(n)
        if (!entry.repaired && entry.lane === lane && status.timing.receipt(entry.at, performance.now())) lane.confirmed?.()
      }
      return
    }
    if (n >= next + windowSize || !data.startsWith('{')) return
    if (n >= next && !buffered.has(n)) {
      used += data.length
      if (used > budget) { fail(); return }
      buffered.set(n, data)
    }
    lane.send(encode('a', n))
    while (buffered.has(next)) {
      const text = buffered.get(next) as string
      buffered.delete(next++); used -= text.length; deliver(text)
    }
  }
  const hooks: Hooks = { receive, up: lane => {
    if (stopped) { lane.stop(); return }
    const state = { seenProbe: false, born: performance.now(), timing: new BondTiming(lane.kind === 'udp'), avoid: 0 }
    lanes.set(lane, state)
    if (active) ping(lane, state, performance.now())
  }, down: lane => { lanes.delete(lane) } }
  hooks.up(primary)
  const regions = edges.map(edge => region(standby ? { origin: edge.origin, secret: edge.secret } : edge, hooks))
  const direct = quic?.register(hooks)
  const paths = auto && !standby ? automatic(auto, hooks, packet => {
    const probe = /^W1[.]p[.]([1-9][0-9]{0,14})[.]([A-Za-z0-9_-]{43})[.]$/.exec(packet)
    return !!probe && timingSafeEqual(Buffer.from(probe[2]!), Buffer.from(mac('C', 'p', Number(probe[1]), '')))
  }) : undefined
  const tick = setInterval(() => {
    if (!active || stopped) return
    const now = performance.now()
    for (const [lane, s] of lanes) {
      if (lane.kind === 'webrtc' && now - (s.timing.last || s.born) > 45000) { lane.stop(); continue }
      if ((lane.kind === 'udp' || lane.kind === 'tcp') && now - (s.timing.last || s.born) > 30000) { lane.stop(); continue }
      if (s.timing.probeDue(now)) ping(lane, s, now)
    }
    if (!best('') && now >= graceUntil) { fail(); return }
    let localRepairs = 4
    for (const entry of waiting.values()) {
      if (now - entry.first > waitingTimeoutMs) {
        // A delayed receipt is congestion, not session death: a large ordered frame can hold
        // this acknowledgement behind it. Move only the sealed W1 packet to primary when
        // possible; otherwise keep retrying it instead of tearing down the live session.
        const fallback = lanes.get(primary)
        if (entry.lane !== primary && fallback !== undefined && primary.send(entry.packet)) {
          const previous = lanes.get(entry.lane)
          if (previous !== undefined) previous.avoid = now + 10_000
          entry.lane = primary; entry.at = now; entry.first = now; entry.repaired = true
          continue
        }
        entry.first = now
      }
      const s = lanes.get(entry.lane)
      if (s && now - entry.at < s.timing.repairAfter) continue
      if (s && !entry.repaired && entry.lane.kind === 'udp' && entry.packet.length <= 1024 && localRepairs > 0 &&
        s.avoid <= now && !s.timing.suspect(now) && entry.lane.send(entry.packet)) {
        entry.at = now; entry.repaired = true; localRepairs--; continue
      }
      const other = best(entry.packet, entry.lane) ?? (now - entry.at >= 1200 ? best(entry.packet) : undefined)
      if (!other) continue
      if (s && other !== entry.lane) s.avoid = now + 10000
      if (other.send(entry.packet)) { if (other !== entry.lane) entry.first = now; entry.lane = other; entry.at = now; entry.repaired = true }
    }
  }, 100)
  tick.unref()
  return {
    offer: { key: key.toString('base64url'), edges: regions.map(r => r.offer),
      ...(direct ? { direct: direct.offer } : {}), ...(paths && auto ? { auto: auto.mode } : {}) },
    exchange: paths ? async (request: Record<string, unknown>) => {
      if (!active || stopped) return {}
      try { return await paths.exchange(request) } catch { return {} }
    } : undefined,
    receive: (packet: string) => receive(primary, packet),
    attach: (lane: Lane) => hooks.up(lane),
    remove: (lane: Lane) => hooks.down(lane),
    laneReceive: (lane: Lane, packet: string) => receive(lane, packet),
    detached: () => {
      lanes.delete(primary)
      if (!active || stopped) return false
      // A live alternate lane (including an authenticated WebRTC data channel) carries the session.
      // Pending automatic discovery keeps the old bounded grace only when a lane exists or the
      // legacy automatic/region sources were configured; an unconfirmed WebRTC probe alone does not.
      if (!regions.length && !direct && (!paths || !best('')) && lanes.size === 0) return false
      if (!graceUntil) graceUntil = performance.now() + 3000
      return true
    },
    send(text: string): boolean {
      if (!active || stopped) return false
      const n = ++outgoing, packet = encode('d', n, text)
      used += packet.length
      if (waiting.size >= windowSize || used > budget) { fail(); return true }
      let lane = best(packet)
      if (lane && !lane.send(packet)) { lane = best(packet, lane); if (lane && !lane.send(packet)) lane = undefined }
      const now = performance.now()
      if (!lane && now >= graceUntil) { fail(); return true }
      waiting.set(n, { packet, first: now, at: now, lane: lane ?? primary, repaired: false })
      return true
    },
    stop(): void {
      if (stopped) return
      stopped = true; clearInterval(tick); key.fill(0)
      direct?.stop()
      paths?.stop()
      for (const r of regions) r.stop()
      lanes.clear(); buffered.clear(); waiting.clear()
    },
  }
}
