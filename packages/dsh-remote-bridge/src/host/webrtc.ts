import { RTCPeerConnection, type RTCDataChannel, type RTCIceServer } from 'werift'
import type { Hooks, Lane } from './bond-paths.ts'
import { DEFAULT_PUBLIC_STUN } from './public-stun.ts'

// DataChannel is an auxiliary W1 carrier. DTLS is not the trust anchor: only the paired
// AEAD channel exchanges SDP, and RouteBond accepts the lane after an authenticated probe.
export const WEBRTC_LABEL = 'whale-webrtc-v1'
export const WEBRTC_CHUNK_BYTES = 60_000
export const WEBRTC_MAX_MESSAGE_BYTES = 10 * 1024 * 1024
export const WEBRTC_MAX_SDP_BYTES = 128 * 1024
export const WEBRTC_SEND_BUFFER_LIMIT = 4 * 1024 * 1024
const WEBRTC_GATHER_TIMEOUT_MS = 5_000
const WEBRTC_OFFER_ID = /^[A-Za-z0-9_-]{16,64}$/

export interface WebRtcHostOptions {
  readonly iceServers: readonly RTCIceServer[]
  readonly gatherTimeoutMs?: number
}

const DEFAULT_STUN: RTCIceServer[] = DEFAULT_PUBLIC_STUN.map(({ host, port }) => ({ urls: `stun:${host}:${port}` }))

function validIceUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 512 || /\s/.test(value)) return false
  try { return ['stun:', 'stuns:', 'turn:', 'turns:'].includes(new URL(value).protocol) } catch { return false }
}

function parseIceServers(raw: string): RTCIceServer[] | undefined {
  try {
    const rows: unknown = JSON.parse(raw)
    if (!Array.isArray(rows) || rows.length > 12) return undefined
    const servers: RTCIceServer[] = []
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined
      const { urls, username, credential } = row as Record<string, unknown>
      const list = typeof urls === 'string' ? [urls] : Array.isArray(urls) ? urls : undefined
      if (!list || list.length === 0 || list.length > 8 || !list.every(validIceUrl)) return undefined
      const turn = list.some(url => url.startsWith('turn:') || url.startsWith('turns:'))
      if ((username !== undefined && (typeof username !== 'string' || username.length > 512)) ||
          (credential !== undefined && (typeof credential !== 'string' || credential.length > 512))) return undefined
      if (turn && (typeof username !== 'string' || username === '' || typeof credential !== 'string' || credential === '')) return undefined
      servers.push({ urls: Array.isArray(urls) ? urls as string[] : urls as string,
        ...(typeof username === 'string' ? { username } : {}), ...(typeof credential === 'string' ? { credential } : {}) })
    }
    return servers
  } catch { return undefined }
}

// DSH_REMOTE_WEBRTC=off disables the path. Invalid configuration fails closed rather than
// silently omitting a requested TURN allocation. Empty JSON ICE list keeps host candidates only.
export function webRtcOptions(
  raw = process.env.DSH_REMOTE_WEBRTC,
  iceRaw = process.env.DSH_REMOTE_WEBRTC_ICE_SERVERS,
): WebRtcHostOptions | undefined {
  if (raw === 'off' || raw === '0' || raw === 'false') return undefined
  if (raw !== undefined && raw !== '' && raw !== 'on' && raw !== 'all' && raw !== '1') return undefined
  if (iceRaw === undefined || iceRaw.trim() === '') return { iceServers: DEFAULT_STUN }
  const iceServers = parseIceServers(iceRaw)
  return iceServers === undefined ? undefined : { iceServers, gatherTimeoutMs: WEBRTC_GATHER_TIMEOUT_MS }
}

function bufferOf(data: unknown): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return undefined
}

// One ordered-message fragmentation: 0x01 carries a non-final chunk, 0x00 carries
// the final chunk (or the whole short message). SCTP ordering makes an id superfluous.
export class WebRtcFrames {
  #pending: Buffer | undefined
  #pendingBytes = 0
  #broken = false

  reset(): void { this.#pending = undefined; this.#pendingBytes = 0; this.#broken = false }
  get broken(): boolean { return this.#broken }

  accept(frame: unknown): string | undefined {
    if (this.#broken) return undefined
    const body = bufferOf(frame)
    if (body === undefined || body.length < 1 || body.length > WEBRTC_CHUNK_BYTES + 1) { this.reset(); this.#broken = true; return undefined }
    const header = body[0]
    if (header !== 0 && header !== 1) { this.reset(); this.#broken = true; return undefined }
    const chunk = body.subarray(1)
    if (header === 1) {
      if (this.#pendingBytes + chunk.length > WEBRTC_MAX_MESSAGE_BYTES) { this.reset(); this.#broken = true; return undefined }
      this.#pending = this.#pending === undefined ? Buffer.from(chunk) : Buffer.concat([this.#pending, chunk])
      this.#pendingBytes += chunk.length
      return undefined
    }
    const total = this.#pendingBytes + chunk.length
    const whole = this.#pending === undefined ? chunk : Buffer.concat([this.#pending, chunk])
    this.reset()
    if (total === 0 || total > WEBRTC_MAX_MESSAGE_BYTES) return undefined
    return whole.toString('utf8')
  }
}

export function encodeWebRtcFrames(text: string): Buffer[] {
  const body = Buffer.from(text, 'utf8')
  if (body.length < 1 || body.length > WEBRTC_MAX_MESSAGE_BYTES) return []
  const chunks: Buffer[] = []
  const count = Math.ceil(body.length / WEBRTC_CHUNK_BYTES)
  for (let i = 0; i < count; i++) {
    const part = body.subarray(i * WEBRTC_CHUNK_BYTES, Math.min(body.length, (i + 1) * WEBRTC_CHUNK_BYTES))
    chunks.push(Buffer.concat([Buffer.from([i === count - 1 ? 0 : 1]), part]))
  }
  return chunks
}

export function isWebRtcOffer(payload: Record<string, unknown>): payload is { op: 'offer'; id: string; sdp: string } {
  return payload.op === 'offer' && typeof payload.id === 'string' && WEBRTC_OFFER_ID.test(payload.id) &&
    typeof payload.sdp === 'string' && payload.sdp.length <= WEBRTC_MAX_SDP_BYTES &&
    payload.sdp.startsWith('v=0\r\n') && /\r\nm=application /i.test(payload.sdp)
}

const delay = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms).unref() })

export class WebRtcHost {
  #pc: RTCPeerConnection | undefined
  #channel: RTCDataChannel | undefined
  #lane: Lane | undefined
  #frames = new WebRtcFrames()
  #disconnectTimer: ReturnType<typeof setTimeout> | undefined
  #stopped = false
  #queue: Promise<unknown> = Promise.resolve()
  readonly #options: WebRtcHostOptions
  readonly #hooks: Hooks

  constructor(options: WebRtcHostOptions, hooks: Hooks) {
    this.#options = options; this.#hooks = hooks
  }

  exchange(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const run = this.#queue.then(() => this.#exchange(payload), () => this.#exchange(payload))
    this.#queue = run.then(() => undefined, () => undefined)
    return run
  }

  async #exchange(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.#stopped || !isWebRtcOffer(payload)) return {}
    // Do not replace an established auxiliary path with a duplicate offer.
    if (this.#lane !== undefined) return {}
    const previous = this.#pc
    if (previous) this.#drop(previous)
    const pc = new RTCPeerConnection({
      iceServers: [...this.#options.iceServers],
      iceUseDefaultStunServer: false,
      iceTransportPolicy: 'all',
      // Apply the offer/answer immediately and collect candidates into localDescription.
      // The bounded wait below then sends whatever is ready instead of blocking on one STUN.
      iceGatheringCompletion: 'standard',
      maxMessageSize: WEBRTC_CHUNK_BYTES + 1,
    })
    this.#pc = pc
    pc.connectionStateChange.subscribe((state) => {
      if (this.#pc !== pc) return
      if (state === 'connected') {
        if (this.#disconnectTimer) clearTimeout(this.#disconnectTimer)
        this.#disconnectTimer = undefined
      } else if (state === 'disconnected') {
        // ICE can recover on the same association; give it a bounded grace instead of tearing
        // down the last alternate path on a transient Wi-Fi/cellular handoff.
        if (!this.#disconnectTimer) this.#disconnectTimer = setTimeout(() => this.#drop(pc), 5000)
        this.#disconnectTimer.unref()
      } else if (state === 'failed' || state === 'closed') this.#drop(pc)
    })
    pc.onDataChannel.subscribe(channel => this.#accept(pc, channel))
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp })
      await pc.setLocalDescription(await pc.createAnswer())
      // Non-trickle ICE: wait for all candidates when they arrive quickly, but do not let
      // one unreachable STUN server block the answer. The deadline returns the candidates
      // gathered so far; candidates found later are not trickled in this protocol revision.
      const deadline = Date.now() + (this.#options.gatherTimeoutMs ?? WEBRTC_GATHER_TIMEOUT_MS)
      while (pc.iceGatheringState !== 'complete' && Date.now() < deadline) {
        if (this.#pc !== pc) return {}
        await delay(25)
      }
      if (this.#pc !== pc || this.#stopped || pc.connectionState === 'failed' || pc.connectionState === 'closed') return {}
      const sdp = pc.localDescription?.sdp
      return typeof sdp === 'string' && sdp.startsWith('v=0\r\n') && sdp.length <= WEBRTC_MAX_SDP_BYTES
        ? { id: payload.id, sdp } : {}
    } catch { this.#drop(pc); return {} }
  }

  #accept(pc: RTCPeerConnection, channel: RTCDataChannel): void {
    if (this.#stopped || this.#pc !== pc || this.#channel !== undefined) { channel.close(); return }
    if (channel.label !== WEBRTC_LABEL || channel.ordered !== true || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
      channel.close(); this.#drop(pc); return
    }
    channel.binaryType = 'nodebuffer'
    this.#channel = channel
    channel.onMessage.subscribe((message) => this.#receive(pc, channel, message))
    channel.stateChange.subscribe((state) => {
      if (state === 'open') this.#open(pc, channel)
      else if (state === 'closing' || state === 'closed') this.#drop(pc)
    })
    if (channel.readyState === 'open') this.#open(pc, channel)
  }

  #open(pc: RTCPeerConnection, channel: RTCDataChannel): void {
    if (this.#stopped || this.#pc !== pc || this.#channel !== channel || this.#lane !== undefined) return
    this.#frames.reset()
    const lane: Lane = { kind: 'webrtc', datagramLimit: WEBRTC_MAX_MESSAGE_BYTES, send: packet => this.#send(channel, packet), stop: () => this.#drop(pc) }
    this.#lane = lane
    this.#hooks.up(lane)
  }

  #send(channel: RTCDataChannel, packet: string): boolean {
    if (this.#stopped || channel !== this.#channel || channel.readyState !== 'open') return false
    const frames = encodeWebRtcFrames(packet)
    if (frames.length === 0) return false
    const bytes = frames.reduce((total, frame) => total + frame.length, 0)
    if (channel.bufferedAmount + bytes > WEBRTC_SEND_BUFFER_LIMIT) return false
    try { for (const frame of frames) channel.send(frame); return true }
    catch { if (this.#pc) this.#drop(this.#pc); return false }
  }

  #receive(pc: RTCPeerConnection, channel: RTCDataChannel, message: string | Buffer): void {
    if (this.#stopped || this.#pc !== pc || this.#channel !== channel || this.#lane === undefined) return
    // Text messages do not carry the binary boundary header and are never accepted from the peer.
    const packet = typeof message === 'string' ? undefined : this.#frames.accept(message)
    if (typeof message === 'string' || this.#frames.broken) { this.#drop(pc); return }
    if (packet !== undefined) this.#hooks.receive(this.#lane, packet)
  }

  #drop(pc: RTCPeerConnection): void {
    if (this.#pc !== pc) return
    const lane = this.#lane
    if (this.#disconnectTimer) clearTimeout(this.#disconnectTimer)
    this.#disconnectTimer = undefined
    this.#pc = undefined; this.#channel = undefined; this.#lane = undefined
    this.#frames.reset()
    if (lane) this.#hooks.down(lane)
    try { pc.close() } catch { /* already closed */ }
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    if (this.#pc) this.#drop(this.#pc)
  }
}
