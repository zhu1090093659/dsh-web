import { createHmac, randomBytes } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { autoOptions, publicV4, mappedV4, Pieces } from '../src/host/auto-direct.ts'
import { describe, expect, it, vi } from 'vitest'
import { createBond } from '../src/host/bond.ts'
import { BondTiming } from '../src/host/bond-timing.ts'
import { startDirectQUIC } from '../src/host/direct-quic.ts'
import { configuredEdges, type Lane } from '../src/host/bond-paths.ts'

describe('hot transport lanes', () => {
  it('user keeps a verified UDP path through a late probe and isolated jitter', () => {
    // Given a receipt cannot open an unverified path
    const timing = new BondTiming(true)
    expect(timing.receipt(1, 2)).toBe(false)
    timing.sentProbe(1, 100)
    timing.sentProbe(2, 500)
    // When a valid first reply is overtaken by another probe, then a small business frame is acknowledged
    expect(timing.pong(1, 600)).toBe(true)
    expect(timing.pong(1, 620)).toBe(false)
    expect(timing.repairAfter).toBe(1500)
    expect(timing.receipt(650, 750)).toBe(true)
    // Then the fresh receipt renews liveness, smooths RTT and supersedes old probe replies
    expect(timing.pong(2, 760)).toBe(false)
    expect(timing.last).toBe(750)
    expect(timing.rtt).toBe(450)
    expect(timing.probeDue(8749)).toBe(false)
    expect(timing.probeDue(8750)).toBe(true)
  })

  it('user only demotes UDP after three unanswered probes have had time to arrive', () => {
    // Given a healthy UDP lane and an independent reliable lane
    const udp = new BondTiming(true), reliable = new BondTiming(false)
    udp.sentProbe(1, 80); reliable.sentProbe(9, 80)
    expect(udp.pong(1, 100)).toBe(true)
    expect(reliable.pong(9, 100)).toBe(true)
    // When a burst delays replies beyond the first two probe intervals
    for (const at of [8100, 9100, 10100]) {
      expect(udp.probeDue(at)).toBe(true)
      udp.sentProbe(at, at)
    }
    // Then the last timeout demotes only UDP, and only a fresh response restores it
    expect(udp.suspect(11099)).toBe(false)
    expect(udp.suspect(11100)).toBe(true)
    expect(reliable.suspect(11100)).toBe(false)
    expect(udp.pong(8100, 11101)).toBe(false)
    expect(udp.pong(10100, 11102)).toBe(true)
    expect(udp.suspect(11103)).toBe(false)
    expect(udp.repairAfter).toBeGreaterThan(250)
    expect(udp.repairAfter).toBeLessThanOrEqual(1500)
  })

  it('operator can disable discovery or restrict it to local networks without opening a public socket', async () => {
    // Given no manual listeners or regions
    const primary: Lane = { kind: 'primary', send: () => true, stop() {} }
    const local = createBond([], primary, () => {}, () => {}, false, undefined, autoOptions('lan'))
    const standby = createBond([], primary, () => {}, () => {}, true, undefined, autoOptions('all'))
    try {
      // When auto mode is omitted, disabled, misspelled or restricted
      expect(autoOptions(undefined)).toEqual({ mode: 'all' })
      expect(autoOptions('off')).toBeUndefined()
      expect(autoOptions('unexpected')).toBeUndefined()
      expect(standby.offer.auto).toBeUndefined()
      expect(standby.exchange).toBeUndefined()
      expect(local.offer.auto).toBe('lan')
      const tag = createHmac('sha256', Buffer.from(local.offer.key, 'base64url')).update('C.p.1.').digest('base64url')
      local.receive(`W1.p.1.${tag}.`)
      // Then even a syntactically valid public peer address cannot activate a wide-area exchange
      expect(await local.exchange?.({ kind: 'wan', ip: '8.8.8.8', port: 9000 })).toEqual({})
      expect(await local.exchange?.({ kind: 'v6', ip: '2606:4700:4700::1111', port: 9000 })).toEqual({})
      expect(local.detached()).toBe(false)
    } finally { local.stop(); standby.stop() }
  })

  it('user ignores reserved endpoints, invalid STUN transactions, attributes and fingerprints', () => {
    // Given a public IPv4 binding with the transaction of our anonymous request
    const tx = randomBytes(12)
    const response = Buffer.from('0101000c2112a442' + tx.toString('hex') + '0020000800010000291aac4a', 'hex')
    expect(mappedV4(response, tx)).toEqual({ ip: '8.8.8.8', port: 0x2112 })
    expect(publicV4('8.8.8.8')).toBe(true)
    // When the peer or observer supplies an unusable endpoint, stale transaction or malformed TLV
    for (const ip of ['localhost', '127.0.0.1', '0.0.0.0', '10.1.2.3', '172.16.1.1', '192.168.1.1', '100.64.1.1',
      '169.254.169.254', '192.0.2.123', '198.19.0.5', '203.0.113.8', '224.1.1.1', '8.8.8.08', '::ffff:8.8.8.8']) {
      expect(publicV4(ip)).toBe(false)
    }
    expect(mappedV4(response, randomBytes(12))).toBeUndefined()
    expect(mappedV4(response.subarray(0, 31), tx)).toBeUndefined()
    const fp = Buffer.concat([response, Buffer.from('8028000400000000', 'hex')])
    fp.writeUInt16BE(20, 2)
    const duplicate = Buffer.concat([response, response.subarray(20)])
    duplicate.writeUInt16BE(24, 2)
    // Then neither an incorrect fingerprint nor ambiguous observations establish a mapping
    expect(mappedV4(fp, tx)).toBeUndefined()
    expect(mappedV4(duplicate, tx)).toBeUndefined()
  })

  it('user stays on the paired writer if a STUN response comes from the wrong observer', async () => {
    // Given two distinct local senders and a correctly formed Binding response
    const expected = createSocket('udp4'), other = createSocket('udp4')
    await Promise.all([expected, other].map(socket => new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve))))
    let attempts = 0
    expected.on('message', (packet, from) => {
      attempts++
      const data = Buffer.from('0101000c' + packet.subarray(4, 20).toString('hex') + '00200008000100005e12a443', 'hex')
      other.send(data, from.port, from.address)
    })
    const primary: Lane = { kind: 'primary', send: () => true, stop() {} }
    const bond = createBond([], primary, () => {}, () => {}, false, undefined, { mode: 'all', loopbackStunPort: expected.address().port })
    const request = { kind: 'wan', ip: '127.0.0.1', port: other.address().port }
    try {
      // When there is no authenticated primary, discovery does nothing. Then the writer activates once.
      expect(await bond.exchange?.(request)).toEqual({})
      expect(attempts).toBe(0)
      const tag = createHmac('sha256', Buffer.from(bond.offer.key, 'base64url')).update('C.p.1.').digest('base64url')
      bond.receive(`W1.p.1.${tag}.`)
      expect(await bond.exchange?.(request)).toEqual({})
      // Then one retry is allowed but an immediate new exchange cannot restart the same probe
      expect(await bond.exchange?.(request)).toEqual({})
      expect(attempts).toBe(2)
      expect(bond.send('{sealed}')).toBe(true)
      expect(bond.detached()).toBe(false)
    } finally { bond.stop(); expected.close(); other.close() }
  })

  it('user reassembles out-of-order sealed packets within a bounded window', () => {
    // Given eight active IDs with missing fragments
    const pieces = new Pieces(), block = 'a'.repeat(1024)
    for (let n = 1; n <= 8; n++) expect(pieces.accept(`${n}.0.2.${block}`, 0)).toBeUndefined()
    // When duplicate, excess, truncated or conflicting fragments arrive
    for (const text of ['1.0.2.' + block, '1.1.3.other', '9.0.2.' + block, '9.1.2.end', '1.0.65.' + block,
      '1.0.2.short', '1.0.1.' + block + 'x', '1.0.1.', '+1.0.1.a', '1.2.2.a']) expect(pieces.accept(text, 1)).toBeUndefined()
    // Then only matching complete envelopes return, and expired parts cannot be retained
    expect(pieces.accept('2.1.2.end.body', 2000)).toBe(block + 'end.body')
    expect(pieces.accept('1.1.2.end.body', 2001)).toBeUndefined()
    expect(pieces.accept('1.0.2.' + block, 2002)).toBe(block + 'end.body')
  })

  it('operator cannot enable a direct QUIC endpoint with a relative executable or credentials in an origin', () => {
    // Given no configured listener, and an attempted override with unsafe URL fields
    const warnings: string[] = []
    const log = (line: string) => { warnings.push(line) }
    // When no listener can be safely launched
    expect(startDirectQUIC({}, log)).toBeUndefined()
    expect(startDirectQUIC({ DSH_REMOTE_QUIC_BIN: './edge' }, log)).toBeUndefined()
    const unsafe = startDirectQUIC({ DSH_REMOTE_QUIC_BIN: process.execPath, DSH_REMOTE_QUIC_CERT: process.execPath,
      DSH_REMOTE_QUIC_KEY: process.execPath, DSH_REMOTE_QUIC_ADDR: '127.0.0.1:7443',
      DSH_REMOTE_QUIC_ORIGIN: 'https://credential@desktop.example.org' }, log)
    // Then no process or slot exists and no setting values appear in diagnostics
    expect(unsafe).toBeUndefined()
    expect(warnings).toHaveLength(2)
    expect(warnings.join('')).not.toContain('credential')
  })

  it('user closes a dedicated QUIC slot exactly once without sharing its packet key', () => {
    // Given no regional backend, just a local listener with a dedicated mobile slot
    const primary: Lane = { kind: 'primary', stop() {}, send: () => true }
    const slot = randomBytes(32).toString('base64url')
    let stopped = 0
    const offer = { origin: 'https://direct.example.org', slot }
    const direct = { started: Promise.resolve(true), ready: () => true, stop() {},
      register: () => ({ offer, stop: () => { stopped++ } }) }
    // When a confirmed session opens then closes the binding twice
    const bond = createBond([], primary, () => {}, () => {}, false, direct)
    expect(bond.offer.direct).toEqual(offer)
    expect(bond.offer.key).not.toBe(slot)
    expect(bond.offer.edges).toEqual([])
    bond.stop(); bond.stop()
    // Then just the per-session registration was revoked
    expect(stopped).toBe(1)
  })

  it('user keeps the primary session when a direct packet cannot be acknowledged in time', async () => {
    // Given a primary writer and a direct lane whose next business packet is lost
    const primarySends: string[] = []
    const directSends: string[] = []
    let failed = false
    const primary: Lane = { kind: 'primary', stop() {}, send: packet => { primarySends.push(packet); return true } }
    const directLane: Lane = { kind: 'udp', stop() {}, send: packet => { directSends.push(packet); return true } }
    const slot = randomBytes(32).toString('base64url')
    let receiveDirect: ((packet: string) => void) | undefined
    const direct = { started: Promise.resolve(true), ready: () => true, stop() {},
      register: (hooks: { up: (lane: Lane) => void; receive: (lane: Lane, packet: string) => void }) => {
        hooks.up(directLane); receiveDirect = packet => hooks.receive(directLane, packet)
        return { offer: { origin: 'https://direct.example.org', slot }, stop() {} }
      } }
    const bond = createBond([], primary, () => {}, () => { failed = true }, false, direct, undefined, 500)
    const key = Buffer.from(bond.offer.key, 'base64url')
    const clientMac = (kind: string, n: number, data = '') => createHmac('sha256', key).update(`C.${kind}.${n}.${data}`).digest('base64url')
    const frame = (direction: (kind: string, n: number, data?: string) => string, kind: string, n: number, data = '') => `W1.${kind}.${n}.${direction(kind, n, data)}.${data}`
    try {
      // When the direct path is authenticated and carries a business packet that gets no receipt
      bond.receive(frame(clientMac, 'p', 1))
      const ping = directSends.map(packet => /^W1\.p\.(\d+)\./.exec(packet)?.[1]).find(value => value !== undefined)
      if (ping === undefined) throw new Error('the direct lane did not emit an initial probe')
      expect(Number(ping)).toBeGreaterThan(0)
      receiveDirect?.(frame(clientMac, 'r', Number(ping)))
      const sentAt = performance.now()
      expect(bond.send('{sealed}')).toBe(true)
      expect(directSends.some(packet => packet.startsWith('W1.d.'))).toBe(true)
      // Then the same sealed packet is retried over primary and gets a fresh acknowledgement window
      await vi.waitFor(() => {
        expect(primarySends.some(packet => packet.startsWith('W1.d.'))).toBe(true)
      }, { timeout: 2_000, interval: 20 })
      const retried = primarySends.find(packet => packet.startsWith('W1.d.')) ?? ''
      expect(retried).toMatch(/^W1\.d\./)
      const retriedAt = performance.now()
      const sequence = Number(/^W1\.d\.(\d+)\./.exec(retried)?.[1])
      expect(sequence).toBeGreaterThan(0)
      await vi.waitFor(() => {
        expect(performance.now()).toBeGreaterThan(sentAt + 550)
      }, { timeout: 2_000, interval: 20 })
      expect(failed).toBe(false)
      bond.receive(frame(clientMac, 'a', sequence))
      await vi.waitFor(() => {
        expect(performance.now()).toBeGreaterThan(retriedAt + 550)
      }, { timeout: 2_000, interval: 20 })
      expect(failed).toBe(false)
    } finally { bond.stop() }
  })

  it('operator keeps a live session when its own primary receipt is delayed', async () => {
    // Given a live primary lane and one sealed business packet
    const sends: string[] = []
    let failed = false
    const primary: Lane = { kind: 'primary', stop() {}, send: packet => { sends.push(packet); return true } }
    const bond = createBond([], primary, () => {}, () => { failed = true }, false, undefined, undefined, 100)
    const key = Buffer.from(bond.offer.key, 'base64url')
    const clientMac = (kind: string, n: number, data = '') => createHmac('sha256', key).update(`C.${kind}.${n}.${data}`).digest('base64url')
    const frame = (kind: string, n: number, data = '') => `W1.${kind}.${n}.${clientMac(kind, n, data)}.${data}`
    try {
      // When the peer is active but the receipt waits behind a large ordered frame
      bond.receive(frame('p', 1))
      expect(bond.send('{sealed}')).toBe(true)
      await vi.waitFor(() => { expect(sends.some(packet => packet.startsWith('W1.d.'))).toBe(true) }, { timeout: 1_000, interval: 20 })
      const first = sends.find(packet => packet.startsWith('W1.d.')) ?? ''
      const sequence = Number(/^W1\.d\.(\d+)\./.exec(first)?.[1])
      await vi.waitFor(() => { expect(sends.filter(packet => packet.startsWith('W1.d.')).length).toBeGreaterThanOrEqual(2) },
        { timeout: 2_500, interval: 20 })
      // Then the same sealed packet is retried instead of failing the whole bond
      expect(failed).toBe(false)
      expect(new Set(sends.filter(packet => packet.startsWith('W1.d.'))).size).toBe(1)
      bond.receive(frame('a', sequence))
      expect(failed).toBe(false)
    } finally { bond.stop() }
  })

  it('operator permits only distinct HTTPS regions and publicly routable matchers', () => {
    // Given a credential specific to one region, never a phone secret
    const edge = { origin: 'https://region.example.org', match: '203.0.113.2:3478', secret: randomBytes(32).toString('base64url') }
    // When an override attempts a local target, credentials in the URL, or extra replicas
    const parse = (overrides: Record<string, unknown>) => configuredEdges(JSON.stringify([{ ...edge, ...overrides }]))
    // Then only the public configuration is usable; no fixture flag can be set via the environment
    expect(parse({ loopbackFixture: true })).toEqual([edge])
    for (const match of ['127.0.0.1:3478', '10.0.0.2:3478', '100.100.0.1:2000', '169.254.169.254:1080', '8.8.8.8:53']) {
      expect(parse({ match })).toEqual([])
    }
    expect(parse({ origin: 'https://user@example.org' })).toEqual([])
    expect(parse({ origin: 'http://region.example.org' })).toEqual([])
    expect(parse({ secret: 'short' })).toEqual([])
    expect(configuredEdges(JSON.stringify([edge, edge]))).toEqual([])
  })

  it('user receives out-of-order frames once without accepting forged or cross-session acknowledgements', () => {
    // Given an authenticated writer with a dedicated packet key
    const sent: string[] = [], delivered: string[] = []
    const primary: Lane = { kind: 'primary', stop() {}, send: packet => { sent.push(packet); return true } }
    const bond = createBond([], primary, data => delivered.push(data), () => { throw new Error('unexpected failure') })
    const key = Buffer.from(bond.offer.key, 'base64url')
    const incoming = (n: number, data: string, k = key) => {
      const tag = createHmac('sha256', k).update(`C.d.${n}.${data}`).digest('base64url')
      return `W1.d.${n}.${tag}.${data}`
    }
    try {
      // When another session forges the first packet, then a data packet precedes its predecessor
      bond.receive(incoming(1, '{other}', randomBytes(32)))
      bond.receive(incoming(2, '{two}'))
      expect(delivered).toEqual([])
      bond.receive(incoming(1, '{one}'))
      bond.receive(incoming(1, '{one}'))
      bond.receive(incoming(2, '{two}'))
      // Then receipt repair is repeatable but AEAD delivery is ordered and unique
      expect(delivered).toEqual(['{one}', '{two}'])
      expect(sent.filter(packet => packet.startsWith('W1.a.'))).toHaveLength(4)
      expect(bond.send('{sealed}')).toBe(true)
      expect(sent.at(-1)).toMatch(/^W1\.d\.1\./)
      expect(bond.detached()).toBe(false)
    } finally { bond.stop() }
  })
})
