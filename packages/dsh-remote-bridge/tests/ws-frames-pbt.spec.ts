import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import {
  CLOSE_PROTOCOL_ERROR,
  OPCODE_CLOSE,
  OPCODE_PING,
  OPCODE_PONG,
  OPCODE_TEXT,
  encodeCloseFrame,
  parseClientFrame,
} from '../src/core/ws-frames.ts'
import { WebSocketCarrier } from '../src/host/websocket.ts'
import { isLoopbackHost, loopbackDenialOf } from '../src/core/loopback.ts'
import type { IncomingMessage } from 'node:http'

function buildMaskedClientFrame(opcode: number, payload: Buffer, mask: Uint8Array, fin = true): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(6)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 0x80 | len
    header.set(mask, 2)
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(8)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    header.set(mask, 4)
  } else {
    header = Buffer.allocUnsafe(14)
    header[0] = (fin ? 0x80 : 0) | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    header.set(mask, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i & 3]!
  return Buffer.concat([header, masked])
}

describe('remote-bridge WebSocket and loopback properties (RFC 6455 & fix family #1/#2)', () => {
  it('operator receives identical decoded messages regardless of arbitrary TCP chunk boundaries', () => {
    // Given arbitrary UTF-8 payloads, 4-byte masks, and random chunk split sizes
    const gen = arb.record({
      messages: arb.array(arb.string('abcdef0123456789 \n{}[]":,中文测试', 0, 180), 1, 5),
      mask: arb.bytes(4, 4),
      cuts: arb.array(arb.integer(1, 37), 1, 16),
    })

    // When encoding masked text frames and feeding them across arbitrary byte slices
    const report = forAll(gen, ({ messages, mask, cuts }) => {
      const wire = Buffer.concat(messages.map((m) => buildMaskedClientFrame(OPCODE_TEXT, Buffer.from(m, 'utf8'), mask)))
      const socket = new PassThrough()
      const carrier = new WebSocketCarrier(socket)
      const received: string[] = []
      carrier.onMessage((text) => { received.push(text) })

      let offset = 0
      let cutIdx = 0
      while (offset < wire.length) {
        const step = cuts[cutIdx % cuts.length]!
        cutIdx += 1
        carrier.feed(wire.subarray(offset, Math.min(wire.length, offset + step)))
        offset += step
      }
      expect(received).toEqual(messages)
    }, { seed: 2001, runs: 250 })

    // Then chunk-split invariance holds for every sequence
    expect(report.passed).toBe(250)
  })

  it('operator sees every oversized or fragmented RFC 6455 control frame rejected with 1002', () => {
    // Given arbitrary control opcodes (CLOSE/PING/PONG) with length > 125 or fin = false
    const gen = arb.record({
      opcode: arb.constantFrom(OPCODE_CLOSE, OPCODE_PING, OPCODE_PONG),
      oversized: arb.boolean(),
      extraLen: arb.integer(1, 300),
      mask: arb.bytes(4, 4),
    })

    // When parsing the violating control frame
    const report = forAll(gen, ({ opcode, oversized, extraLen, mask }) => {
      const fin = oversized
      const len = oversized ? 125 + extraLen : extraLen % 64
      const wire = buildMaskedClientFrame(opcode, Buffer.alloc(len, 0x42), mask, fin)
      const outcome = parseClientFrame(wire, 1024 * 1024)
      expect(outcome.status).toBe('fault')
      if (outcome.status === 'fault') {
        expect(outcome.closeCode).toBe(CLOSE_PROTOCOL_ERROR)
      }
    }, { seed: 2002, runs: 250 })

    // Then no oversized or fragmented control frame is ever accepted
    expect(report.passed).toBe(250)
  })

  it('operator sees encodeCloseFrame preserve valid UTF-8 and obey the 125-byte RFC control limit', () => {
    // Given arbitrary multi-byte UTF-8 close reasons longer than 123 bytes
    const gen = arb.record({
      code: arb.constantFrom(1000, 1002, 1003, 1009, 4000),
      reason: arb.string('aé中Ж界!', 0, 120),
    })
    const decoder = new TextDecoder('utf-8', { fatal: true })

    // When encoding the close frame
    const report = forAll(gen, ({ code, reason }) => {
      const frame = encodeCloseFrame(code, reason)
      const payloadLen = frame[1]! & 0x7f
      expect(payloadLen).toBeLessThanOrEqual(125)
      expect(frame.length).toBe(2 + payloadLen)
      const decoded = decoder.decode(frame.subarray(4))
      expect(reason.startsWith(decoded)).toBe(true)
    }, { seed: 2003, runs: 250 })

    // Then every encoded close reason is valid UTF-8 prefix within 123 bytes
    expect(report.passed).toBe(250)
  })

  it('operator sees pair-token loopback gate refuse proxy headers and malformed IPv6 Host values', () => {
    // Given forwarding headers and malformed bracketed loopback hosts
    const gen = arb.record({
      header: arb.constantFrom('x-forwarded-for', 'cf-connecting-ip', 'forwarded', 'x-real-ip', 'true-client-ip'),
      suffix: arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 1, 8),
    })

    // When probing loopbackDenialOf and isLoopbackHost
    const report = forAll(gen, ({ header, suffix }) => {
      const req = {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:3000', [header]: '203.0.113.10' },
      } as unknown as IncomingMessage
      expect(loopbackDenialOf(req)).toBe('the request arrived through a forwarding proxy')
      expect(isLoopbackHost(`[::1]${suffix}`)).toBe(false)
      expect(isLoopbackHost(`127.0.0.1:80:${suffix}`)).toBe(false)
    }, { seed: 2004, runs: 200 })

    // Then both proxy forwarding and host suffix smuggling are denied
    expect(report.passed).toBe(200)
  })
})
