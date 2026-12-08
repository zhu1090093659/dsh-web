
import { deflateRawSync } from 'node:zlib'

export const MAX_FRAME_BYTES = 10 * 1024 * 1024

export const FRAME_DEFLATE_MIN_BYTES = 1024

export const UNIDENTIFIED_FRAME_ID = 0

export interface ReqFrame {
  readonly t: 'req'
  readonly id: number
  readonly m: string
  readonly p: Readonly<Record<string, unknown>>
}

export interface PingFrame {
  readonly t: 'ping'
  readonly ts: number
}

export interface PongFrame {
  readonly t: 'pong'
  readonly ts: number
}

export type ClientFrame = ReqFrame | PingFrame | PongFrame

export interface ResFrame {
  readonly t: 'res'
  readonly id: number
  readonly ok: boolean
  readonly r?: unknown
  readonly e?: { readonly code: string; readonly msg: string }
}

export interface EvFrame {
  readonly t: 'ev'
  readonly seq: number
  readonly m: string
  readonly p: unknown
}

export type ServerFrame = ResFrame | EvFrame | PingFrame | PongFrame

export interface FrameFailure {
  readonly ok: false
  readonly id: number
  readonly code: string
  readonly msg: string
}

export type DecodeOutcome = { readonly ok: true; readonly frame: ClientFrame } | FrameFailure

export const FRAME_TOO_LARGE = 'frame-too-large'
export const MALFORMED_FRAME = 'malformed'
export const DIRECTION_VIOLATION = 'direction-violation'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFrameId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function decodeClientFrame(text: string): DecodeOutcome {
  if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: FRAME_TOO_LARGE, msg: `frame exceeds ${MAX_FRAME_BYTES} bytes` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'frame is not JSON' }
  }
  if (!isRecord(parsed)) {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'frame is not a JSON object' }
  }
  const kind = parsed.t
  if (kind === 'ping' || kind === 'pong') {
    if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) {
      return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: `${kind} requires a numeric ts` }
    }
    return { ok: true, frame: { t: kind, ts: parsed.ts } }
  }
  if (kind === 'res' || kind === 'ev') {
    return {
      ok: false,
      id: isFrameId(parsed.id) ? parsed.id : UNIDENTIFIED_FRAME_ID,
      code: DIRECTION_VIOLATION,
      msg: `a client must not send a ${kind} frame`,
    }
  }
  if (kind !== 'req') {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'frame has no known t discriminator' }
  }
  if (!isFrameId(parsed.id)) {
    return { ok: false, id: UNIDENTIFIED_FRAME_ID, code: MALFORMED_FRAME, msg: 'req requires a non-negative integer id' }
  }
  if (typeof parsed.m !== 'string' || parsed.m === '') {
    return { ok: false, id: parsed.id, code: MALFORMED_FRAME, msg: 'req requires a method name' }
  }
  if (parsed.p !== undefined && !isRecord(parsed.p)) {
    return { ok: false, id: parsed.id, code: MALFORMED_FRAME, msg: 'req payload must be a JSON object' }
  }
  return { ok: true, frame: { t: 'req', id: parsed.id, m: parsed.m, p: parsed.p ?? {} } }
}


export function encodeFrame(frame: ServerFrame): string {
  return JSON.stringify(frame)
}





export type OutboundPayload =
  | { readonly binary: false; readonly text: string }
  | { readonly binary: true; readonly deflated: Buffer }


















export function outboundPayloadOf(
  text: string,
  compress: boolean,
  deflate: (source: Buffer) => Buffer = deflateRawSync,
): OutboundPayload {
  if (!compress) return { binary: false, text }
  const source = Buffer.from(text, 'utf8')
  if (source.length < FRAME_DEFLATE_MIN_BYTES) return { binary: false, text }
  const deflated = deflate(source)
  if (deflated.length >= source.length) return { binary: false, text }
  return { binary: true, deflated }
}


export function responseFrame(id: number, result: unknown): ResFrame {
  return { t: 'res', id, ok: true, r: result }
}


export function errorFrame(id: number, code: string, msg: string): ResFrame {
  return { t: 'res', id, ok: false, e: { code, msg } }
}






export class EventSequence {
  #next = 1


  take(): number {
    const value = this.#next
    this.#next += 1
    return value
  }


  peek(): number {
    return this.#next
  }
}
