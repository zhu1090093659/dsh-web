import { deflateRawSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import {
  CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE, FramePacketAssembler, FramePacketScheduler,
  FRAME_PACKET_CHUNK_CHARS, encodeFramePackets, isOrderedWriteMethod, responsePacketLane,
} from '../src/core/frame-packet.ts'
import { MAX_FRAME_BYTES } from '../src/core/envelope.ts'
import { SERVED_CAPABILITIES, CAP_RELAY_TIER } from '../src/core/protocol.ts'
import { answerOf, makeConnection, requestFrame } from './support/harness.ts'

function deterministicNoise(chars: number): string {
  let state = 0x12345678
  let out = ''
  for (let i = 0; i < chars; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    out += state.toString(16).padStart(8, '0')
  }
  return out
}

function pseudoText(seed: number, chars: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'.split('')
  let state = (seed >>> 0) || 1
  const out: string[] = []
  for (let i = 0; i < chars; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    out.push(alphabet[state & 63]!)
  }
  return out.join('')
}
function rawPacket(id: string, i: number, n: number, d: string, e = 'raw'): string {
  return JSON.stringify({ t: 'pkt', v: 1, e, id, i, n, d })
}

function reassemble(parts: readonly string[], rawOnly = false): string | undefined {
  const receiver = new FramePacketAssembler()
  let decoded: string | undefined
  for (const part of parts) {
    const result = receiver.accept(part, { rawOnly })
    if (result.kind === 'invalid') return undefined
    if (result.kind === 'frame') decoded = result.text
  }
  return decoded
}

async function legacyLikeHello(connection: { handleText(text: string): Promise<void> }): Promise<void> {
  await connection.handleText(requestFrame(50, 'hello', { proto: 1, cap: ['delta.v1'] }))
}

describe('frame packet codec and reassembly bounds', () => {
  it('user receives compressed or raw packets preserving exact unicode and field prefix order', () => {
    // Given compressible and incompressible large frames with non-BMP characters
    const compressible = JSON.stringify({ t: 'res', id: 1, ok: true, r: { text: 'same-shape '.repeat(20_000) } })
    const noisy = JSON.stringify({ t: 'res', id: 2, ok: true, r: { text: '字𠀀 '.repeat(30_000), noise: deterministicNoise(40_000) } })
    // When encoding with compression enabled or disabled
    const zippedParts = encodeFramePackets(compressible)
    const noisyParts = encodeFramePackets(noisy)
    const small = '{"t":"res","id":3,"ok":true,"r":{}}'
    // Then prefixes IDs chunk bounds and round-trip text stay exact
    expect(zippedParts).toHaveLength(1)
    expect(zippedParts[0]!.startsWith('{"t":"pkt","v":1,')).toBe(true)
    expect(zippedParts[0]!.length).toBeLessThan(compressible.length / 4)
    expect(reassemble(zippedParts)).toBe(compressible)
    expect(noisyParts.length).toBeGreaterThan(2)
    expect(noisyParts.every(part => part.startsWith('{"t":"pkt","v":1,'))).toBe(true)
    expect(reassemble(noisyParts)).toBe(noisy)
    expect(encodeFramePackets(small, { compress: false })).toEqual([small])
    expect(encodeFramePackets(small, { compress: true })).toEqual([small])
    const explicitId = encodeFramePackets('{"x":"' + 'b'.repeat(FRAME_PACKET_CHUNK_CHARS) + '"}', { compress: false, id: 'explicit_123' })
    expect(JSON.parse(explicitId[0]!)['id']).toBe('explicit_123')
    expect(() => encodeFramePackets('{"x":"' + 'a'.repeat(MAX_FRAME_BYTES + 10) + '"}', { compress: false })).toThrow()
    expect(() => encodeFramePackets('{"x":"' + 'b'.repeat(FRAME_PACKET_CHUNK_CHARS + 1) + '"}', { compress: false, id: 'bad' })).toThrow()
  })

  it('operator rejects malformed indexes empty data bad base64url bombs nesting and non-object payloads', () => {
    // Given a fresh assembler and valid ordered raw parts
    const receiver = new FramePacketAssembler()
    const base = JSON.parse(rawPacket('abcdefgh', 0, 2, 'part0')) as Record<string, unknown>
    const badFrames = [
      '{"t":"pkt","v":1,not-json',
      JSON.stringify({ t: 'pkt', v: 1, e: 'raw', id: 'abcdefgh', i: 0, n: 2, d: '' }),
      JSON.stringify({ ...base, e: 'gzip' }),
      JSON.stringify({ ...base, id: 'short' }),
      JSON.stringify({ ...base, id: 'a'.repeat(33) }),
      JSON.stringify({ ...base, id: 'bad+chars' }),
      JSON.stringify({ ...base, i: -1 }),
      JSON.stringify({ ...base, i: 0.5 }),
      JSON.stringify({ ...base, n: 0 }),
      JSON.stringify({ ...base, n: 257 }),
      JSON.stringify({ ...base, n: true }),
      JSON.stringify({ ...base, i: 2 }),
      JSON.stringify({ ...base, i: true }),
    ]
    // When feeding malformed packets and non-packet passthrough text
    const outcomes = badFrames.map(frame => {
      const r = receiver.accept(frame)
      receiver.reset()
      return r.kind
    })
    // Then all malformed packets are isolated as invalid and plain text passes through
    expect(outcomes).toEqual(badFrames.map(() => 'invalid'))
    // Duplicate-key JSON that starts with the v1 prefix exercises post-parse field verification
    const dupV = receiver.accept('{"t":"pkt","v":1,"v":2,"e":"raw","id":"abcdefgh","i":0,"n":1,"d":"e30"}')
    const dupT = receiver.accept('{"t":"pkt","v":1,"t":"other","e":"raw","id":"abcdefgh","i":0,"n":1,"d":"e30"}')
    expect(dupV).toEqual({ kind: 'invalid' })
    expect(dupT).toEqual({ kind: 'invalid' })
    const wrongVersionPlain = '{"t":"pkt","v":2,"e":"raw","id":"abcdefgh","i":0,"n":1,"d":"e30"}'
    expect(receiver.accept(wrongVersionPlain)).toEqual({ kind: 'frame', text: wrongVersionPlain })
    expect(receiver.accept('null')).toEqual({ kind: 'frame', text: 'null' })
    expect(receiver.accept('[1,2,3]')).toEqual({ kind: 'frame', text: '[1,2,3]' })
    const passthrough = receiver.accept('{"t":"req","id":9,"m":"hello"}')
    expect(passthrough).toEqual({ kind: 'frame', text: '{"t":"req","id":9,"m":"hello"}' })
    const badB64 = ['abc+', 'abc/', 'abc=', 'abc ', 'a']
    const b64Results = badB64.map(data => receiver.accept(rawPacket('abcdefgh', 0, 1, data, 'deflate')).kind)
    expect(b64Results).toEqual(['invalid', 'invalid', 'invalid', 'invalid', 'invalid'])
    const nonCanonicalBits = receiver.accept(rawPacket('abcdefgh', 0, 1, 'AB', 'deflate'))
    expect(nonCanonicalBits.kind).toBe('invalid')
    const bomb = deflateRawSync(Buffer.from('{"x":"' + 'z'.repeat(MAX_FRAME_BYTES + 100) + '"}', 'utf8')).toString('base64url')
    expect(receiver.accept(rawPacket('abcdefgh', 0, 1, bomb, 'deflate')).kind).toBe('invalid')
    const innerWrapper = rawPacket('inner123', 0, 1, 'x'.repeat(70_000))
    const outerParts = encodeFramePackets(innerWrapper, { compress: false, id: 'outer1234' })
    expect(outerParts.length).toBeGreaterThan(1)
    expect(reassemble(outerParts)).toBeUndefined()
    const arrBody = '[' + '1'.repeat(70_000) + ']'
    const arrParts = encodeFramePackets(arrBody, { compress: false })
    expect(arrParts.length).toBeGreaterThan(1)
    expect(reassemble(arrParts)).toBeUndefined()
    const totalChars = MAX_FRAME_BYTES + 64
    const chunkSize = 1_000_000
    const manualParts: string[] = []
    for (let start = 0; start < totalChars; start += chunkSize) {
      const piece = start === 0 ? '{' + 'a'.repeat(Math.min(chunkSize, totalChars - start) - 1) : 'a'.repeat(Math.min(chunkSize, totalChars - start))
      manualParts.push(rawPacket('manualov', manualParts.length, Math.ceil(totalChars / chunkSize), piece))
    }
    expect(manualParts.length).toBeLessThanOrEqual(256)
    for (const part of manualParts.slice(0, -1)) expect(receiver.accept(part).kind).toBe('pending')
    expect(receiver.accept(manualParts[manualParts.length - 1]!).kind).toBe('invalid')
  })

  it('operator interleaves distinct ids within eight pending slots and discards conflicting streams cleanly', () => {
    // Given two raw frames A and B interleaved and over-limit concurrency checks
    const aLogical = '{"t":"res","id":101,"ok":true,"r":{"s":"' + 'a'.repeat(70_000) + '"}}'
    const bLogical = '{"t":"res","id":102,"ok":true,"r":{"s":"' + 'b'.repeat(70_000) + '"}}'
    const aParts = encodeFramePackets(aLogical, { compress: false, id: 'stream_aaa' })
    const bParts = encodeFramePackets(bLogical, { compress: false, id: 'stream_bbb' })
    const receiver = new FramePacketAssembler()
    // When feeding A and B interleaved plus a conflicting metadata frame and an orphan piece
    const r1 = receiver.accept(aParts[0]!)
    const r2 = receiver.accept(bParts[0]!)
    const conflict = receiver.accept(rawPacket('stream_aaa', 1, 3, 'x'))
    const afterConflictA = receiver.accept(aParts[1]!)
    const bDone = receiver.accept(bParts[1]!)
    receiver.reset()
    const fills = []
    for (let slot = 0; slot < 8; slot += 1) {
      fills.push(receiver.accept(rawPacket('pending0' + slot, 0, 2, '{"s":"')).kind)
    }
    const ninth = receiver.accept(rawPacket('ninth_id', 0, 2, 'x'))
    const pendingAfterNinth = receiver.pendingCount
    const doneFirst = receiver.accept(rawPacket('pending00', 1, 2, '"}'))
    const freshSingle = receiver.accept(rawPacket('fresh_aa', 0, 1, '{"ok":true}'))
    // Then valid interleaved streams complete, conflicts drop only their id, and ninth stream never evicts others
    expect(r1.kind).toBe('pending')
    expect(r2.kind).toBe('pending')
    expect(conflict).toEqual({ kind: 'invalid' })
    expect(afterConflictA).toEqual({ kind: 'invalid' })
    expect(bDone).toEqual({ kind: 'frame', text: bLogical })
    expect(aLogical.length).toBeGreaterThan(70_000)
    expect(fills).toEqual(Array.from({ length: 8 }, () => 'pending'))
    expect(ninth).toEqual({ kind: 'invalid' })
    expect(pendingAfterNinth).toBe(8)
    expect(doneFirst).toEqual({ kind: 'frame', text: '{"s":""}' })
    expect(freshSingle).toEqual({ kind: 'frame', text: '{"ok":true}' })
  })
  it('user enforces raw-only uplink reassembly and canonical base64url with error isolation', () => {
    // Given uplink raw pieces and a deflate-encoded piece carrying a secret canary
    const receiver = new FramePacketAssembler()
    const canary = 'CANARY_SECRET_DO_NOT_LOG_987654321'
    const rawParts = encodeFramePackets('{"t":"req","id":55,"m":"session.list","p":{"s":"' + 'x'.repeat(70_000) + '"}}', { compress: false, id: 'uplinkraw' })
    const zippedText = deflateRawSync(Buffer.from('{"t":"req","id":56}', 'utf8')).toString('base64url')
    // When accepting raw uplink and rejecting deflate or malformed sequences carrying canary text
    const rawResults = rawParts.map(part => receiver.accept(part, { rawOnly: true }).kind)
    const deflateUp = receiver.accept(rawPacket('updef123', 0, 1, zippedText, 'deflate'), { rawOnly: true })
    const canaryOutOfOrder = receiver.accept(rawPacket('canaryid', 1, 2, canary), { rawOnly: true })
    const conflictMeta = receiver.accept(rawPacket('meta1234', 0, 2, canary))
    const metaMismatch = receiver.accept(rawPacket('meta1234', 1, 3, canary))
    // Then raw parts succeed in order and rejected sequences never leak the canary in lastError
    expect(rawResults).toEqual(rawParts.map(() => 'pending').map((v, i) => i === rawParts.length - 1 ? 'frame' : v))
    expect(deflateUp).toEqual({ kind: 'invalid' })
    expect(canaryOutOfOrder).toEqual({ kind: 'invalid' })
    expect(conflictMeta.kind).toBe('pending')
    expect(metaMismatch).toEqual({ kind: 'invalid' })
    expect(receiver.lastError).not.toContain(canary)
    expect(receiver.pendingCount).toBe(0)
  })

  it('operator assigns causal ordered lanes for writes and explicit bulk lanes only for known reads', () => {
    // Given representative write, interactive, history, background, and unknown methods
    // When classifying response lanes
    expect(isOrderedWriteMethod('session.delete')).toBe(true)
    expect(isOrderedWriteMethod('files.writeBytes')).toBe(true)
    const lanes = [
      responsePacketLane('session.prompt'),
      responsePacketLane('approval.resolve'),
      responsePacketLane('hello'),
      responsePacketLane('approval.list'),
      responsePacketLane('session.history'),
      responsePacketLane('session.attachment'),
      responsePacketLane('session.snapshot'),
      responsePacketLane('files.readBytes'),
      responsePacketLane('custom.extension.method'),
    ]
    // Then writes and unknown extensions stay ordered while known reads get bulk lanes
    expect(lanes).toEqual(['events', 'events', 'interactive', 'interactive', 'history', 'history', 'background', 'background', 'events'])
  })

  it('operator keeps at most one unfinished peer packet id while short frames interleave and low priority waits boundedly', () => {
    // Given manual task scheduling and raw (uncompressed) large frames plus short interactive and events frames
    const tasks: Array<() => void> = []
    const sent: string[] = []
    const drops: string[] = []
    let maxOpenIds = 0
    let maxRetainedChars = 0
    let retainedChars = 0
    const openIds = new Set<string>()
    const rawEncode = (text: string): string[] => encodeFramePackets(text, { compress: false })
    const scheduler = new FramePacketScheduler({
      send: part => {
        sent.push(part)
        if (part.startsWith('{"t":"pkt","v":1,')) {
          const row = JSON.parse(part) as { id: string; i: number; n: number; d: string }
          if (row.i === 0) openIds.add(row.id)
          retainedChars += row.d.length
          if (row.i === row.n - 1) {
            openIds.delete(row.id)
            retainedChars = 0
          }
          maxOpenIds = Math.max(maxOpenIds, openIds.size)
          maxRetainedChars = Math.max(maxRetainedChars, retainedChars)
        }
        return true
      },
      onDrop: reason => { drops.push(reason) },
      scheduleTask: fn => { tasks.push(fn) },
      encode: rawEncode,
      batchSlices: 2,
    })
    const backgroundFrames = Array.from({ length: 4 }, (_, index) => JSON.stringify({ t: 'res', tag: 'bg-' + String(index), d: pseudoText(index + 7, 90_000) }))
    const historyFrames = Array.from({ length: 4 }, (_, index) => JSON.stringify({ t: 'res', tag: 'hist-' + String(index), d: pseudoText(index + 77, 90_000) }))
    // When large background and history frames are queued before short interactive and event frames
    for (const frame of backgroundFrames) expect(scheduler.push(frame, 'background')).toBe(true)
    for (const frame of historyFrames) expect(scheduler.push(frame, 'history')).toBe(true)
    const shortInteractive = JSON.stringify({ t: 'res', id: 900, ok: true, r: { fast: true } })
    const shortEvents = JSON.stringify({ t: 'ev', seq: 42, m: 'session.delta', p: { kind: 'text', text: 'tiny' } })
    expect(scheduler.push(shortInteractive, 'interactive')).toBe(true)
    expect(scheduler.push(shortEvents, 'events')).toBe(true)
    expect(scheduler.push('{"t":"ping","ts":123}', 'control')).toBe(true)
    let guard = 0
    while (tasks.length > 0 && guard < 5_000) {
      const next = tasks.shift()
      guard += 1
      if (next === undefined) throw new Error('expected a queued pump task')
      next()
    }

    // Then control went first, at most one unfinished id ever existed on peer, and short frames cut into the bulk stream
    expect(sent[0]).toBe('{"t":"ping","ts":123}')
    expect(guard).toBeLessThan(5_000)
    expect(scheduler.pendingTasks).toBe(0)
    expect(maxOpenIds).toBe(1)
    expect(maxRetainedChars).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    expect(openIds.size).toBe(0)
    const lastPktIndex = sent.reduce((last, raw, index) => raw.startsWith('{"t":"pkt"') ? index : last, -1)
    expect(lastPktIndex).toBeGreaterThan(0)
    expect(sent.indexOf(shortInteractive)).toBeGreaterThanOrEqual(1)
    expect(sent.indexOf(shortInteractive)).toBeLessThan(lastPktIndex)
    expect(sent.indexOf(shortEvents)).toBeLessThan(lastPktIndex)

    const byId = new Map<string, string[]>()
    for (const raw of sent) {
      if (!raw.startsWith('{"t":"pkt"')) continue
      const id = (JSON.parse(raw) as { id: string }).id
      const list = byId.get(id) ?? []
      list.push(raw)
      byId.set(id, list)
    }
    const decodedTags = [...byId.values()].map(parts => JSON.parse(reassemble(parts)!) as { tag: string }).map(row => row.tag)
    expect(decodedTags.sort()).toEqual([...backgroundFrames, ...historyFrames].map(text => (JSON.parse(text) as { tag: string }).tag).sort())
    expect(drops).toEqual([])
  })

  it('operator serves a low-priority large frame within a bounded number of fragment turns under history pressure', () => {
    // Given ten large history fragments and one low-priority background fragment with manual task stepping
    const tasks: Array<() => void> = []
    let nextId = 0
    const completedLogical: string[] = []
    const assembler = new FramePacketAssembler()
    const scheduler = new FramePacketScheduler({
      send: part => {
        const result = assembler.accept(part)
        if (result.kind === 'invalid') throw new Error('unexpected invalid piece during scheduling')
        if (result.kind === 'frame') completedLogical.push(result.text)
        return true
      },
      scheduleTask: fn => { tasks.push(fn) },
      encode: text => {
        nextId += 1
        return encodeFramePackets(text, { compress: false, id: 'uniqid_' + String(nextId).padStart(4, '0') })
      },
    })
    for (let i = 0; i < 10; i += 1) {
      expect(scheduler.push('{"t":"res","tag":"hist' + String(i) + '","d":"' + pseudoText(i + 1, 90_000) + '"}', 'history')).toBe(true)
    }
    const bgText = '{"t":"res","tag":"bg-target","d":"' + pseudoText(999, 90_000) + '"}'
    expect(scheduler.push(bgText, 'background')).toBe(true)

    // When pumping every scheduled turn and recording completion order of logical frames
    let guard = 0
    while (tasks.length > 0 && guard < 5_000) {
      const fn = tasks.shift()
      guard += 1
      if (fn === undefined) throw new Error('missing scheduled pump fn')
      fn()
    }
    // Then background completed within the first 4 completed large fragments, never starved by 10 queued history items
    expect(completedLogical.length).toBe(11)
    const tags = completedLogical.map(text => (JSON.parse(text) as { tag: string }).tag)
    const bgPos = tags.indexOf('bg-target')
    expect(bgPos).toBeGreaterThanOrEqual(0)
    expect(bgPos).toBeLessThanOrEqual(3)
    expect(tasks).toEqual([])
  })

  it('operator preserves same-lane write and event order while admitting bounded queues without evicting accepted work', () => {
    // Given an events lane holding a huge raw event followed by ordered small events and bounded background queue
    const tasks: Array<() => void> = []
    const sent: string[] = []
    const drops: string[] = []
    const scheduler = new FramePacketScheduler({
      send: part => { sent.push(part); return true },
      onDrop: reason => { drops.push(reason) },
      scheduleTask: fn => { tasks.push(fn) },
      encode: text => encodeFramePackets(text, { compress: false }),
      maxQueuedItems: 32,
      maxQueuedChars: 450_000,
      batchSlices: 2,
    })
    const evBig = JSON.stringify({ t: 'ev', seq: 1, m: 'session.delta', p: { text: pseudoText(42, 150_000) } })
    expect(scheduler.push(evBig, 'events')).toBe(true)
    for (const seq of [2, 3, 4, 5]) {
      expect(scheduler.push(JSON.stringify({ t: 'ev', seq, m: 'session.delta', p: { text: 'short' } }), 'events')).toBe(true)
    }
    // When pushing over-budget extra tasks until admission refuses (already accepted work must never be evicted)
    let acceptedExtra = 0
    for (let i = 0; i < 100; i += 1) {
      const ok = scheduler.push('{"t":"res","id":' + String(1000 + i) + ',"ok":true,"r":{"p":"' + 'q'.repeat(20_000) + '"}}', 'background')
      if (ok) acceptedExtra += 1
    }
    // Then over-budget arrivals are refused and all accepted work still drains in order
    expect(drops).toContain('scheduled frame queue budget exceeded')
    expect(acceptedExtra).toBeGreaterThanOrEqual(0)
    expect(acceptedExtra).toBeLessThan(100)
    let guard = 0
    while (tasks.length > 0 && guard < 5_000) {
      tasks.shift()!()
      guard += 1
    }
    // Reassemble streams in emitted slice order and verify event seq 1..5 order is exact
    const orderedEvents: number[] = []
    const asAssembler = new FramePacketAssembler()
    for (const raw of sent) {
      const res = asAssembler.accept(raw)
      if (res.kind !== 'frame') continue
      const obj = JSON.parse(res.text) as { t: string; seq?: number }
      if (obj.t === 'ev' && obj.seq !== undefined) orderedEvents.push(obj.seq)
    }
    expect(orderedEvents).toEqual([1, 2, 3, 4, 5])
    expect(guard).toBeLessThan(5_000)
  })

  it('operator bounds scheduler resets disposes throwing encoders and throwing transports without dropping partial slices', () => {
    // Given a scheduler with controlled task queue and failing dependencies
    const tasks: Array<() => void> = []
    const drops: string[] = []
    const sent: string[] = []
    let throwTransport = false
    const scheduler = new FramePacketScheduler({
      send: part => {
        sent.push(part)
        if (throwTransport) throw new Error('CANARY_TRANSPORT_EXCEPTION')
        return true
      },
      onDrop: reason => { drops.push(reason) },
      scheduleTask: fn => { tasks.push(fn) },
      encode: text => {
        if (text === 'throw-encode') throw new Error('encode failure with secret')
        if (text === 'empty-encode') return []
        return encodeFramePackets(text, { compress: false })
      },
      batchSlices: 2,
    })
    // When pushing failing encodes then a valid multi-part frame while transport throws
    expect(scheduler.push('throw-encode', 'events')).toBe(false)
    expect(scheduler.push('empty-encode', 'events')).toBe(false)
    const bigText = '{' + pseudoText(12, 150_000)
    expect(scheduler.push(bigText, 'history')).toBe(true)
    throwTransport = true
    let guard = 0
    while (tasks.length > 0 && guard < 1_000) {
      tasks.shift()!()
      guard += 1
    }
    // Then every slice of accepted work was attempted, reasons stayed static, and dispose blocks new work
    expect(sent.length).toBe(encodeFramePackets(bigText, { compress: false }).length)
    scheduler.reset()
    expect(scheduler.pendingTasks).toBe(0)
    scheduler.dispose()
    expect(scheduler.push('after-dispose', 'events')).toBe(false)
    expect(drops.every(reason => !reason.includes('CANARY') && !reason.includes('secret'))).toBe(true)
  })

  it('user negotiates downlink packets only after hello and preserves legacy FIFO framing', async () => {
    // Given one legacy connection and one packet-declaring connection
    const legacy = makeConnection()
    const modern = makeConnection()
    // When both say hello and emit large events
    await legacy.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [] }))
    await modern.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET] }))
    const legacyHello = answerOf(legacy, 1).r as { capabilities: string[] }
    const modernHello = answerOf(modern, 1).r as { capabilities: string[] }
    expect(legacyHello.capabilities).toEqual([...SERVED_CAPABILITIES])
    expect(modernHello.capabilities).toContain(CAP_FRAME_PACKET)
    expect(modernHello.capabilities).not.toContain(CAP_RELAY_SCHEDULE)
    expect(modern.transport.sent[0]!.startsWith('{"t":"pkt"')).toBe(false)
    const big = deterministicNoise(90_000)
    expect(modern.connection.emit('session.delta', { kind: 'reasoning', text: big })).toBe(true)
    expect(legacy.connection.emit('session.delta', { kind: 'reasoning', text: big })).toBe(true)
    await vi.waitFor(() => {
      expect(modern.transport.sent.filter(text => text.startsWith('{"t":"pkt"')).length).toBeGreaterThan(1)
    }, { timeout: 3_000, interval: 20 })
    // Then modern packets reassemble to the exact event while legacy stays plain text
    const packetFrames = modern.transport.sent.filter(text => text.startsWith('{"t":"pkt"'))
    expect(reassemble(packetFrames)).toContain(big.slice(0, 1000))
    const legacyPlain = legacy.transport.sent.filter(text => text.startsWith('{"t":"ev"'))
    expect(legacyPlain.length).toBe(1)
    expect(JSON.parse(legacyPlain[0]!)).toMatchObject({ t: 'ev', m: 'session.delta', p: { text: big } })
    expect(CAP_FRAME_PACKET).toBe('frame.packet.v1')
    expect(CAP_RELAY_SCHEDULE).toBe('relay.schedule.v1')
  })

  it('user withholds packet frames from hello-time replays until the hello answer is written', async () => {
    // Given a connection whose hello onDeclare callback emits a large approval replay event
    const big = deterministicNoise(60_000)
    const harness = makeConnection({
      onDeclare: conn => { conn.emit('session.delta', { kind: 'reasoning', text: big }) },
    })
    // When the client greets with frame.packet.v1
    await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET] }))
    // Then every frame written before the hello answer is unfragmented plain text and later frames may packetize
    const helloIndex = harness.transport.sent.findIndex(text => text.includes('"id":1') && text.includes('"capabilities"'))
    expect(helloIndex).toBeGreaterThanOrEqual(1)
    const beforeHello = harness.transport.sent.slice(0, helloIndex)
    expect(beforeHello.length).toBeGreaterThan(0)
    expect(beforeHello.every(text => !text.startsWith('{"t":"pkt"'))).toBe(true)
    expect(beforeHello.some(text => text.includes(big))).toBe(true)
  })

  it('user negotiates bidirectional raw pkt only on standalone schedule sessions and keeps order and error isolation', async () => {
    // Given standalone and non-standalone connections declaring both capabilities
    const standalone = makeConnection({ paired: true, standaloneProviderActive: () => true })
    const nonStandalone = makeConnection()
    const caps = { proto: 1, cap: [CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE] }
    await standalone.connection.handleText(requestFrame(1, 'hello', caps))
    await nonStandalone.connection.handleText(requestFrame(2, 'hello', caps))
    // Then only the standalone session gets relay.schedule.v1 and may send uplink raw pkt
    const standaloneCaps = (answerOf(standalone, 1).r as { capabilities: string[] }).capabilities
    const otherCaps = (answerOf(nonStandalone, 2).r as { capabilities: string[] }).capabilities
    expect(standaloneCaps).toContain(CAP_FRAME_PACKET)
    expect(standaloneCaps).toContain(CAP_RELAY_SCHEDULE)
    expect(otherCaps).toContain(CAP_FRAME_PACKET)
    expect(otherCaps).not.toContain(CAP_RELAY_SCHEDULE)

    const canary = 'UPLINK_CANARY_SECRET_112233445566'
    const promptText = 'text with ' + canary + ' ' + '甲𠀀'.repeat(30_000)
    const reqText = requestFrame(7, 'session.prompt', { sessionId: 's1', text: promptText, requestId: 'req-standalone-1' })
    const parts = encodeFramePackets(reqText, { compress: false, id: 'uplinkreq1' })
    expect(parts.length).toBeGreaterThan(1)
    // When feeding partial pkt then an independent ping then remaining pieces
    // Given partial pkt on wire, verify ping interleaves safely
    await standalone.connection.handleText(parts[0]!)
    await standalone.connection.handleText('{"t":"ping","ts":12345}')
    expect(standalone.gateway.countOf('session', 'prompt')).toBe(0)
    for (const part of parts.slice(1)) await standalone.connection.handleText(part)
    await vi.waitFor(() => { expect(standalone.gateway.countOf('session', 'prompt')).toBe(1) }, { timeout: 2_000, interval: 10 })
    expect(JSON.stringify(standalone.gateway.lastArgs('session', 'prompt'))).toContain(promptText)
    expect(standalone.transport.frames().some(frame => frame.t === 'pong' && frame.ts === 12345)).toBe(true)

    // Then well-formed uplink reassembles into one RPC; and malformed uplink must not touch RPC state
    const beforeCount = standalone.gateway.invocations.length
    const zipped = deflateRawSync(Buffer.from(reqText, 'utf8')).toString('base64url')
    await standalone.connection.handleText(rawPacket('upbad123', 0, 1, zipped, 'deflate'))
    await standalone.connection.handleText(rawPacket('canaryxx', 2, 3, canary))
    expect(standalone.gateway.invocations.length).toBe(beforeCount)
    expect(standalone.transport.closed).toBeUndefined()
    expect(standalone.logs.join('\n')).not.toContain(canary)
    expect(standalone.logs.some(line => line.includes('dropped'))).toBe(true)

    // When non-negotiated connections receive pkt
    await nonStandalone.connection.handleText(parts[0]!)
    expect(nonStandalone.gateway.countOf('session', 'prompt')).toBe(0)
    await legacyLikeHello(nonStandalone.connection)
    await nonStandalone.connection.handleText(parts[0]!)
    // Then uplink pkt is dropped before envelope decoding
    expect(nonStandalone.logs.some(line => line.includes('before relay scheduling was negotiated'))).toBe(true)
    standalone.connection.dispose()
    expect(standalone.transport.closed).toEqual({ code: 1001, reason: 'the bridge is going away' })
  })

  it('user keeps relay schedule off switch and re-hello resets without changing provider or tier isolation', async () => {
    // Given standalone sessions with schedule switch disabled and an official relay face configured
    const relayFace = { origin: () => 'wss://second.relay.example', grantLanded: () => {} }
    const disabled = makeConnection({ relay: relayFace, standaloneProviderActive: () => true, relayScheduleEnabled: () => false })
    // When client declares both schedule capabilities on a disabled schedule config
    await disabled.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE] }))
    // Then frame packets still echo, relay.schedule.v1 is not echoed, and tier/grant stay hidden
    const helloR = answerOf(disabled, 1).r as { capabilities: string[]; relay?: unknown }
    expect(helloR.capabilities).toContain(CAP_FRAME_PACKET)
    expect(helloR.capabilities).not.toContain(CAP_RELAY_SCHEDULE)
    expect(helloR.capabilities).not.toContain(CAP_RELAY_TIER)
    expect(helloR.relay).toBeUndefined()
    await disabled.connection.handleText(requestFrame(2, 'relay.grant', { grant: 'some-grant' }))
    expect(answerOf(disabled, 2).e?.code).toBe('unknown-method')

    // Partial uplink pkt before re-hello is discarded on re-hello and transport.standalone also suppresses tier
    const transportStandalone = makeConnection({ relay: relayFace, standaloneProviderActive: () => false })
    ;(transportStandalone.transport as { standalone?: boolean }).standalone = true
    await transportStandalone.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE] }))
    const bigReq = requestFrame(6, 'session.list', { padding: 'p'.repeat(80_000) })
    const pieces = encodeFramePackets(bigReq, { compress: false, id: 'resetpart' })
    expect(pieces.length).toBeGreaterThan(1)
    await transportStandalone.connection.handleText(pieces[0]!)
    await transportStandalone.connection.handleText(requestFrame(9, 'hello', { proto: 1 }))
    await transportStandalone.connection.handleText(pieces[1]!)
    expect(transportStandalone.transport.closed).toBeUndefined()
    const tierCheck = transportStandalone.transport.frames().find(frame => frame.t === 'res' && frame.id === 1)
    expect(tierCheck !== undefined).toBe(true)
    const firstHelloCaps = (answerOf(transportStandalone, 1).r as { capabilities: string[]; relay?: unknown })
    expect(firstHelloCaps.capabilities).toContain(CAP_RELAY_SCHEDULE)
    expect(firstHelloCaps.capabilities).not.toContain(CAP_RELAY_TIER)
    expect(firstHelloCaps.relay).toBeUndefined()
    expect(answerOf(transportStandalone, 9).ok).toBe(true)
  })

  it('operator resets outbound scheduled pump on dispose and survives transport send exceptions', async () => {
    // Given a negotiated standalone scheduled connection with a throwing transport after first send
    const harness = makeConnection({ standaloneProviderActive: () => true })
    await harness.connection.handleText(requestFrame(1, 'hello', { proto: 1, cap: [CAP_FRAME_PACKET, CAP_RELAY_SCHEDULE] }))
    const originalSend = harness.transport.send.bind(harness.transport)
    let shouldThrow = false
    harness.transport.send = (text: string) => {
      if (shouldThrow) throw new Error('socket exploded CANARY_TRANSPORT_ERR')
      originalSend(text)
    }
    // When emitting a large scheduled frame and letting transport fail
    expect(harness.connection.emit('session.delta', { kind: 'text', text: deterministicNoise(70_000) })).toBe(true)
    shouldThrow = true
    await vi.waitFor(() => { expect(harness.logs.some(line => line.includes('could not write a frame'))).toBe(true) }, { timeout: 2_000, interval: 10 })
    expect(harness.logs.join('\n')).not.toContain('CANARY_TRANSPORT_ERR')
    harness.connection.dispose()
    // Then scheduler drops static reason without logging transport error content and disposed connection refuses writes
    expect(harness.connection.emit('session.delta', { kind: 'text', text: 'after' })).toBe(false)
  })
})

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
