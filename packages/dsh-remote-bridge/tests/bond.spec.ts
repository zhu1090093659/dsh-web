import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createBond } from '../src/host/bond.ts'
import { startDirectQUIC } from '../src/host/direct-quic.ts'
import { configuredEdges, type Lane } from '../src/host/bond-paths.ts'

describe('hot transport lanes', () => {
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
