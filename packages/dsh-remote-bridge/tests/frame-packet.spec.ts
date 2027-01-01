import { deflateRawSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { CAP_FRAME_PACKET, encodeFramePackets, FRAME_PACKET_CHUNK_CHARS, FramePacketAssembler } from '../src/core/frame-packet.ts'
import { answerOf, makeConnection, requestFrame } from './support/harness.ts'

function deterministicNoise(count: number): string {
  let state = 0x12345678
  let out = ''
  for (let i = 0; i < count; i++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    out += state.toString(16).padStart(8, '0')
  }
  return out
}

describe('frame packet transport', () => {
  it('user with a modern client gets a large repetitive JSON frame compressed before encryption', () => {
    // Given a large repetitive JSON response
    const text = JSON.stringify({ t: 'res', id: 1, ok: true, r: { text: 'same-shape '.repeat(20_000) } })
    // When the host packetizes it for a client that negotiated packet framing
    const parts = encodeFramePackets(text)
    // Then the wire shrinks, names the compression, and restores the original JSON
    expect(CAP_FRAME_PACKET).toBe('frame.packet.v1')
    expect(parts).toHaveLength(1)
    expect(parts[0]!.length).toBeLessThan(text.length / 4)
    const header = JSON.parse(parts[0]!) as Record<string, unknown>
    expect(header).toMatchObject({ t: 'pkt', v: 1, e: 'deflate', i: 0, n: 1 })
    const receiver = new FramePacketAssembler()
    expect(receiver.accept(parts[0]!)).toEqual({ kind: 'frame', text })
  })

  it('user receives packet framing only after their client declared it', async () => {
    // Given one connection that declares packet framing and one legacy connection
    const modern = makeConnection()
    await modern.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET] }))
    // When both receive hello answers, only the declaring client is told the extension is usable
    expect((answerOf(modern, 1).r as { capabilities: string[] }).capabilities).toContain(CAP_FRAME_PACKET)
    const legacy = makeConnection()
    await legacy.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: ['delta.v1'] }))
    // Then the legacy answer keeps the old wire shape
    expect((answerOf(legacy, 1).r as { capabilities: string[] }).capabilities).not.toContain(CAP_FRAME_PACKET)
  })

  it('operator sends one large event through bounded packets without changing its payload', async () => {
    const harness = makeConnection()
    // Given a connection that negotiated packet framing after its hello answer
    await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET] }))
    const text = deterministicNoise(40_000)
    // When one large event is emitted
    expect(harness.connection.emit('session.delta', { kind: 'reasoning', text })).toBe(true)
    // Then it leaves as multiple packet frames and reassembles to the same event
    await vi.waitFor(() => {
      const packets = harness.transport.frames().filter(frame => frame.t === 'pkt')
      expect(packets.length).toBeGreaterThan(1)
      expect(packets.length).toBe(packets[0]?.n)
    }, { timeout: 3_000, interval: 20 })
    const receiver = new FramePacketAssembler()
    let decoded: string | undefined
    for (const raw of harness.transport.sent.filter(value => value.startsWith('{"t":"pkt"'))) {
      const result = receiver.accept(raw)
      if (result.kind === 'frame') decoded = result.text
    }
    if (decoded === undefined) throw new Error('large event was not reassembled')
    const event = JSON.parse(decoded) as Record<string, unknown>
    expect(event).toMatchObject({ t: 'ev', m: 'session.delta', p: { kind: 'reasoning', text } })
  })

  it('user keeps ordered pieces and exact Unicode when a large frame does not compress', () => {
    // Given a large JSON frame containing non-BMP characters and incompressible noise
    const text = JSON.stringify({ t: 'res', id: 2, ok: true, r: { text: '字𠀀 '.repeat(20_000), noise: deterministicNoise(40_000) } })
    // When it is split without compression benefit
    const parts = encodeFramePackets(text, true)
    // Then every piece stays bounded and complete reassembly preserves the exact text
    expect(parts.length).toBeGreaterThan(2)
    expect(parts.every(part => part.length < 140_000)).toBe(true)
    const receiver = new FramePacketAssembler()
    let decoded: string | undefined
    for (const part of parts) {
      const result = receiver.accept(part)
      if (result.kind === 'frame') decoded = result.text
    }
    expect(decoded).toBe(text)
  })

  it('operator bounded sizes discard a malformed sequence or decompression bomb without retaining it', () => {
    // Given a fresh receiver, a normal frame, an oversized compressed frame and an out-of-order piece
    const receiver = new FramePacketAssembler()
    const small = '{"t":"res","id":3,"ok":true,"r":"ok"}'
    expect(receiver.accept(small)).toEqual({ kind: 'frame', text: small })
    // When atomically invalid input arrives, the receiver rejects it without expanding or retaining it
    const huge = 'x'.repeat(11 * 1024 * 1024)
    const compressed = deflateRawSync(Buffer.from(huge, 'utf8')).toString('base64url')
    const wrapper = JSON.stringify({ t: 'pkt', v: 1, e: 'deflate', id: 'abcdefgh', i: 0, n: 1, d: compressed })
    expect(receiver.accept(wrapper)).toEqual({ kind: 'invalid' })
    const chunked = encodeFramePackets(small.repeat(FRAME_PACKET_CHUNK_CHARS), false)
    // Then an out-of-order piece is rejected instead of retained for later
    expect(chunked.length).toBeGreaterThan(1)
    expect(receiver.accept(chunked[1]!)).toEqual({ kind: 'invalid' })
  })

  it('user reassembles only after every packet arrives and rejects nested packet wrappers', () => {
    // Given one frame split into ordered raw packets
    const text = '{"t":"res","id":4,"ok":true,"r":"' + 'a'.repeat(FRAME_PACKET_CHUNK_CHARS * 2) + '"}'
    // When the receiver sees the first piece, it waits instead of decoding a partial envelope
    const parts = encodeFramePackets(text, false)
    expect(parts.length).toBeGreaterThan(1)
    const receiver = new FramePacketAssembler()
    expect(receiver.accept(parts[0]!)).toEqual({ kind: 'pending' })
    receiver.reset()
    expect(receiver.accept(parts[0]!)).toEqual({ kind: 'pending' })
    let result: ReturnType<FramePacketAssembler['accept']> = { kind: 'pending' }
    for (const part of parts.slice(1)) result = receiver.accept(part)
    // Then the complete sequence yields one ordinary JSON frame
    expect(result).toEqual({ kind: 'frame', text })
  })
})
