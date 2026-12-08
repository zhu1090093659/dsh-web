import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { validateHostPayload } from '../src/store.ts'

const META_CHARS = ['`', '$', ';', '|', '&', '<', '>', '(', ')', "'", '"', '\\', ' ', '\n', '\r', '\t'] as const

describe('ssh host payload validation properties (CVE-2023-51385 class)', () => {
  it('operator sees host or user values containing shell metacharacters rejected', () => {
    // Given arbitrary host or user strings containing injected shell metacharacters
    const gen = arb.record({
      before: arb.string('abcdefghijklmnopqrstuvwxyz0123456789.-', 1, 10),
      meta: arb.constantFrom(...META_CHARS),
      after: arb.string('abcdefghijklmnopqrstuvwxyz0123456789.-', 1, 10),
      inHost: arb.boolean(),
    })

    // When validating the host payload
    const report = forAll(gen, ({ before, meta, after, inHost }) => {
      const tainted = `${before}${meta}${after}`
      const err = validateHostPayload({
        host: inHost ? tainted : 'prod.example.com',
        user: inHost ? 'deploy' : tainted,
        proxyCommand: 'nc %h %p',
      })
      expect(typeof err).toBe('string')
    }, { seed: 4001, runs: 300 })

    // Then every metacharacter payload is rejected before it can reach ProxyCommand expansion
    expect(report.passed).toBe(300)
  })

  it('operator sees standard hostnames, IPv4, IPv6 literals, and usernames accepted', () => {
    // Given well-formed DNS labels and POSIX/domain usernames
    const label = arb.string('abcdefghijklmnopqrstuvwxyz0123456789', 1, 8)
    const gen = arb.record({
      host: arb.oneOf(
        arb.map(arb.record({ a: label, b: label }), ({ a, b }) => `${a}.${b}.example`),
        arb.constantFrom('10.0.0.1', '2001:db8::1', 'fe80::1%eth0'),
      ),
      user: arb.oneOf(
        arb.string('abcdefghijklmnopqrstuvwxyz0123456789._-', 1, 12),
        arb.constantFrom('alice@corp.example', 'root'),
      ),
      port: arb.integer(1, 65535),
    })

    // When validating clean payloads
    const report = forAll(gen, ({ host, user, port }) => {
      expect(validateHostPayload({ host, user, port })).toBeUndefined()
    }, { seed: 4002, runs: 250 })

    // Then all clean payloads pass validation
    expect(report.passed).toBe(250)
  })
})
