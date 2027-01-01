import { randomBytes } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { FRAME_DEFLATE_MIN_BYTES, MAX_FRAME_BYTES } from './envelope.ts'
import { CAP_FRAME_PACKET } from './protocol.ts'
export { CAP_FRAME_PACKET } from './protocol.ts'

// Newer hosts may split one JSON frame into bounded, independently encrypted W1 packets.
// Compression runs before AEAD (encrypted bytes cannot be compressed); reassembly runs after
// decryption and before the ordinary envelope decoder. No method payload changes shape.
export const FRAME_PACKET_CHUNK_CHARS = 64 * 1024
export const FRAME_PACKET_MAX_CHUNKS = 256
const MAX_RETAINED_CHARS = MAX_FRAME_BYTES + 1024
const PREFIX = '{"t":"pkt","v":1,'

function safeBoundary(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end
  const before = text.charCodeAt(end - 1), after = text.charCodeAt(end)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? end - 1 : end
}

export function encodeFramePackets(text: string, compress = true): string[] {
  const rawBytes = Buffer.byteLength(text, 'utf8')
  let body = text
  let encoding: 'raw' | 'deflate' = 'raw'
  if (compress && rawBytes >= FRAME_DEFLATE_MIN_BYTES) {
    const zipped = deflateRawSync(Buffer.from(text, 'utf8'), { level: 6 })
    const encoded = zipped.toString('base64url')
    // Wrapper keys and per-chunk JSON escaping are not free; only advertise deflate when it
    // also reduces the text that will actually be split into frames.
    if (encoded.length + 160 < rawBytes) { body = encoded; encoding = 'deflate' }
  }
  if (encoding === 'raw' && text.length <= FRAME_PACKET_CHUNK_CHARS) return [text]
  const parts: string[] = []
  let start = 0
  while (start < body.length) {
    const end = safeBoundary(body, Math.min(body.length, start + FRAME_PACKET_CHUNK_CHARS))
    if (end <= start) throw new Error('frame packet boundary made no progress')
    parts.push(body.slice(start, end)); start = end
  }
  if (parts.length > FRAME_PACKET_MAX_CHUNKS) throw new Error('frame needs too many packets')
  const id = randomBytes(8).toString('base64url')
  return parts.map((part, i) => JSON.stringify({ t: 'pkt', v: 1, e: encoding, id, i, n: parts.length, d: part }))
}

export type FramePacketResult =
  | { readonly kind: 'frame'; readonly text: string }
  | { readonly kind: 'pending' }
  | { readonly kind: 'invalid' }

interface Pending { readonly encoding: 'raw' | 'deflate'; readonly total: number; readonly parts: string[]; chars: number }

export class FramePacketAssembler {
  readonly #pending = new Map<string, Pending>()
  #retained = 0

  reset(): void { this.#pending.clear(); this.#retained = 0 }

  accept(text: string): FramePacketResult {
    if (!text.startsWith(PREFIX)) return { kind: 'frame', text }
    let value: unknown
    try { value = JSON.parse(text) } catch { return { kind: 'invalid' } }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { kind: 'invalid' }
    const v = value as Record<string, unknown>
    const { e, id, i, n, d } = v
    if (v.t !== 'pkt' || v.v !== 1 || (e !== 'raw' && e !== 'deflate') ||
        typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,32}$/.test(id) || typeof d !== 'string' ||
        !Number.isSafeInteger(i) || !Number.isSafeInteger(n) || (i as number) < 0 || (n as number) < 1 ||
        (n as number) > FRAME_PACKET_MAX_CHUNKS || (i as number) >= (n as number)) return { kind: 'invalid' }
    let entry = this.#pending.get(id)
    if (entry === undefined) {
      if (this.#pending.size >= 8) return { kind: 'invalid' }
      entry = { encoding: e, total: n as number, parts: [], chars: 0 }
      this.#pending.set(id, entry)
    } else if (entry.encoding !== e || entry.total !== n) {
      this.discard(id); return { kind: 'invalid' }
    }
    if ((i as number) !== entry.parts.length || this.#retained + d.length > MAX_RETAINED_CHARS) {
      this.discard(id); return { kind: 'invalid' }
    }
    entry.parts.push(d); entry.chars += d.length; this.#retained += d.length
    if (entry.parts.length !== entry.total) return { kind: 'pending' }
    this.#pending.delete(id); this.#retained -= entry.chars
    let decoded: string
    try {
      if (entry.encoding === 'raw') decoded = entry.parts.join('')
      else {
        const inflated = inflateRawSync(Buffer.from(entry.parts.join(''), 'base64url'), { maxOutputLength: MAX_FRAME_BYTES })
        decoded = inflated.toString('utf8')
      }
    } catch { return { kind: 'invalid' } }
    if (Buffer.byteLength(decoded, 'utf8') > MAX_FRAME_BYTES || !decoded.startsWith('{')) return { kind: 'invalid' }
    if (decoded.startsWith(PREFIX)) return { kind: 'invalid' }
    return { kind: 'frame', text: decoded }
  }

  private discard(id: string): void {
    const entry = this.#pending.get(id)
    if (entry === undefined) return
    this.#retained -= entry.chars; this.#pending.delete(id)
  }
}
