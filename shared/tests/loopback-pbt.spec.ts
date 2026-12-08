import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { isLoopbackAddress, isLoopbackHostname, isLoopbackRequest, isProxiedRequest } from '../host/loopback.ts'
import { arb, forAll } from '../testing/pbt.ts'

const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'forwarded', 'x-real-ip', 'true-client-ip'] as const
const UNSAFE_HOST_CHARS = ['@', '/', '\\', '?', '#', ' ', '\t'] as const

function makeReq(
  remoteAddress: string | undefined,
  host: string | undefined,
  extra: Record<string, string | undefined> = {},
): IncomingMessage {
  return { socket: { remoteAddress }, headers: { host, ...extra } } as unknown as IncomingMessage
}

describe('loopback fence properties (fix family #1)', () => {
  it('operator sees any loopback request become rejected when any forwarding header is attached', () => {
    // Given an arbitrary valid loopback socket, host port, and forwarding header with arbitrary value
    const loopbackIp = arb.map(
      arb.record({ b: arb.integer(0, 255), c: arb.integer(0, 255), d: arb.integer(0, 255), mapped: arb.boolean() }),
      ({ b, c, d, mapped }) => (mapped ? `::ffff:127.${b}.${c}.${d}` : `127.${b}.${c}.${d}`),
    )
    const gen = arb.record({
      ip: arb.oneOf(arb.constantFrom('::1', '127.0.0.1'), loopbackIp),
      hostBase: arb.constantFrom('127.0.0.1', 'localhost', '[::1]'),
      port: arb.integer(1, 65535),
      header: arb.constantFrom(...PROXY_HEADERS),
      value: arb.string('0123456789abcdef.:,; =for', 0, 32),
    })

    // When checking both direct and proxied forms across 400 deterministic samples
    const report = forAll(gen, ({ ip, hostBase, port, header, value }) => {
      const host = `${hostBase}:${port}`
      const direct = makeReq(ip, host)
      const proxied = makeReq(ip, host, { [header]: value })
      expect(isLoopbackAddress(ip)).toBe(true)
      expect(isLoopbackRequest(direct)).toBe(true)
      expect(isProxiedRequest(proxied)).toBe(true)
      expect(isLoopbackRequest(proxied)).toBe(false)
    }, { seed: 1001, runs: 400 })

    // Then fail-closed monotonicity holds for every generated forwarding header
    expect(report.passed).toBe(400)
  })

  it('operator sees any non-127 IPv4 address rejected as non-loopback', () => {
    // Given arbitrary IPv4 addresses whose first octet is not 127
    const firstOctet = arb.oneOf(arb.integer(0, 126), arb.integer(128, 255))
    const gen = arb.record({
      a: firstOctet,
      b: arb.integer(0, 255),
      c: arb.integer(0, 255),
      d: arb.integer(0, 255),
      mapped: arb.boolean(),
    })

    // When evaluating isLoopbackAddress, isLoopbackHostname, and isLoopbackRequest
    const report = forAll(gen, ({ a, b, c, d, mapped }) => {
      const v4 = `${a}.${b}.${c}.${d}`
      const addr = mapped ? `::ffff:${v4}` : v4
      expect(isLoopbackAddress(addr)).toBe(false)
      expect(isLoopbackHostname(v4)).toBe(false)
      expect(isLoopbackRequest(makeReq(addr, '127.0.0.1:3000'))).toBe(false)
    }, { seed: 1002, runs: 400 })

    // Then no non-loopback IPv4 address ever passes the fence
    expect(report.passed).toBe(400)
  })

  it('operator sees Host headers with authority confusion characters rejected', () => {
    // Given a loopback Host polluted with @, /, \, ?, #, or whitespace
    const gen = arb.record({
      prefix: arb.string('abc123.-', 0, 12),
      bad: arb.constantFrom(...UNSAFE_HOST_CHARS),
      suffix: arb.string('abc123.-', 0, 12),
      before: arb.boolean(),
    })

    // When passing the polluted Host on a loopback socket
    const report = forAll(gen, ({ prefix, bad, suffix, before }) => {
      const host = before ? `${prefix}${bad}localhost:3000` : `localhost:3000${bad}${suffix}`
      expect(isLoopbackRequest(makeReq('127.0.0.1', host))).toBe(false)
    }, { seed: 1003, runs: 300 })

    // Then authority-confusion Host values are universally refused
    expect(report.passed).toBe(300)
  })
})
