// Accept only masked client frames and bounded fragmented messages; reject every RFC 6455 violation with its close code.

import { createHash } from 'node:crypto'

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const OPCODE_CONTINUATION = 0x0
export const OPCODE_TEXT = 0x1
export const OPCODE_BINARY = 0x2
export const OPCODE_CLOSE = 0x8
export const OPCODE_PING = 0x9
export const OPCODE_PONG = 0xa

export const CLOSE_PROTOCOL_ERROR = 1002
export const CLOSE_UNSUPPORTED_DATA = 1003
export const CLOSE_TOO_LARGE = 1009
export const CLOSE_LIVENESS_TIMEOUT = 4000

export function webSocketAccept(secWebSocketKey: string): string {
  return createHash('sha1').update(`${secWebSocketKey}${WS_GUID}`).digest('base64')
}


export interface DecodedFrame {
  readonly fin: boolean
  readonly opcode: number
  readonly payload: Buffer

  readonly consumed: number
}

export type FrameParseOutcome =
  | { readonly status: 'incomplete' }
  | { readonly status: 'frame'; readonly frame: DecodedFrame }
  | { readonly status: 'fault'; readonly closeCode: number; readonly reason: string }






export function parseClientFrame(buffer: Buffer, maxBytes: number): FrameParseOutcome {
  if (buffer.length < 2) return { status: 'incomplete' }
  const first = buffer[0] ?? 0
  const second = buffer[1] ?? 0
  const fin = (first & 0x80) !== 0
  // No extension is negotiated, so reserved bits must be clear.
  if ((first & 0x70) !== 0) return fault(CLOSE_PROTOCOL_ERROR, 'reserved bits set')
  const opcode = first & 0x0f
  const isControl = (opcode & 0x08) !== 0
  if (isControl && !fin) return fault(CLOSE_PROTOCOL_ERROR, 'control frames must not be fragmented')
  const masked = (second & 0x80) !== 0
  if (!masked) return fault(CLOSE_PROTOCOL_ERROR, 'client frames must be masked')
  let length = second & 0x7f
  if (isControl && length > 125) return fault(CLOSE_PROTOCOL_ERROR, 'control frame payload exceeds 125 bytes')
  let offset = 2
  if (length === 126) {
    if (buffer.length < offset + 2) return { status: 'incomplete' }
    length = buffer.readUInt16BE(offset)
    offset += 2
  } else if (length === 127) {
    if (buffer.length < offset + 8) return { status: 'incomplete' }
    const wide = buffer.readBigUInt64BE(offset)
    if (wide > BigInt(Number.MAX_SAFE_INTEGER)) return fault(CLOSE_TOO_LARGE, 'frame length out of range')
    length = Number(wide)
    offset += 8
  }
  if (length > maxBytes) return fault(CLOSE_TOO_LARGE, `frame payload exceeds ${maxBytes} bytes`)
  if (buffer.length < offset + 4 + length) return { status: 'incomplete' }
  const m0 = buffer[offset] ?? 0
  const m1 = buffer[offset + 1] ?? 0
  const m2 = buffer[offset + 2] ?? 0
  const m3 = buffer[offset + 3] ?? 0
  offset += 4
  const payload = Buffer.allocUnsafe(length)
  let index = 0
  const alignedEnd = length - 3
  for (; index < alignedEnd; index += 4) {
    const src = offset + index
    payload[index] = buffer[src]! ^ m0
    payload[index + 1] = buffer[src + 1]! ^ m1
    payload[index + 2] = buffer[src + 2]! ^ m2
    payload[index + 3] = buffer[src + 3]! ^ m3
  }
  if (index < length) payload[index] = buffer[offset + index]! ^ m0
  if (index + 1 < length) payload[index + 1] = buffer[offset + index + 1]! ^ m1
  if (index + 2 < length) payload[index + 2] = buffer[offset + index + 2]! ^ m2
  return { status: 'frame', frame: { fin, opcode, payload, consumed: offset + length } }
}

function fault(closeCode: number, reason: string): FrameParseOutcome {
  return { status: 'fault', closeCode, reason }
}







export function encodeServerFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const length = payload.length
  const header = length < 126
    ? Buffer.from([(fin ? 0x80 : 0) | opcode, length])
    : length <= 0xffff
      ? Buffer.from([(fin ? 0x80 : 0) | opcode, 126, length >> 8, length & 0xff])
      : (() => {
        const wide = Buffer.alloc(10)
        wide[0] = (fin ? 0x80 : 0) | opcode
        wide[1] = 127
        wide.writeBigUInt64BE(BigInt(length), 2)
        return wide
      })()
  return Buffer.concat([header, payload])
}


export function encodeTextFrame(text: string): Buffer {
  return encodeServerFrame(OPCODE_TEXT, Buffer.from(text, 'utf8'))
}


export function encodeBinaryFrame(payload: Buffer): Buffer {
  return encodeServerFrame(OPCODE_BINARY, payload)
}


function truncateUtf8Bytes(raw: Buffer, maxBytes: number): Buffer {
  if (raw.length <= maxBytes) return raw
  let end = maxBytes
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end -= 1
  return raw.subarray(0, end)
}

export function encodeCloseFrame(code: number, reason: string): Buffer {
  const text = truncateUtf8Bytes(Buffer.from(reason, 'utf8'), 123)
  const payload = Buffer.alloc(2 + text.length)
  payload.writeUInt16BE(code, 0)
  text.copy(payload, 2)
  return encodeServerFrame(OPCODE_CLOSE, payload)
}
