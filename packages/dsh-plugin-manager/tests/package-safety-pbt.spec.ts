import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { unsafeSpecReason } from '../src/host/gateway.ts'
import { isValidNpmPackageName } from '../src/host/routes.ts'

const HEAD = 'abcdefghijklmnopqrstuvwxyz0123456789~'
const TAIL = 'abcdefghijklmnopqrstuvwxyz0123456789._-~'
const BAD_CHARS = ['\\', '?', '#', '%', ' ', '\t', '\n', '\r', '\0', '&', '|', '<', '>', ';']
const SHELL_META = ['&', '|', '<', '>', '"', "'", '`', '%', '!', '\n', '\r', '\0']

function genSegment(rng: Prng, maxExtra = 16): string {
  const first = HEAD[rng.int(0, HEAD.length - 1)]!
  const len = rng.int(0, maxExtra)
  let out = first
  for (let i = 0; i < len; i += 1) {
    const ch = TAIL[rng.int(0, TAIL.length - 1)]!
    if (ch === '.' && out.endsWith('.')) continue
    out += ch
  }
  return out
}

describe('plugin-manager package name and CLI spec safety properties', () => {
  it('operator passing valid unscoped and scoped npm package names always passes registry validation', () => {
    // Given arbitrary valid npm package names within the 214-character limit
    const validArb = {
      generate(rng: Prng) {
        if (rng.bool(0.5)) return genSegment(rng, 24)
        return `@${genSegment(rng, 16)}/${genSegment(rng, 24)}`
      },
    }
    // When validated with isValidNpmPackageName and unsafeSpecReason
    const report = forAll(validArb, (name) => {
      const valid = isValidNpmPackageName(name)
      const unsafe = unsafeSpecReason(name)
      // Then every generated name is accepted and contains no traversal or option-injection prefix
      expect(valid).toBe(true)
      expect(unsafe).toBe(undefined)
      expect(name.length).toBeLessThanOrEqual(214)
    }, { seed: 0x5afe01, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator passing traversal, overlong, bad-prefix or delimiter-injected package names gets rejected', () => {
    // Given adversarial package name shapes targeting npm registry URL paths
    const badArb = {
      generate(rng: Prng) {
        const seg = genSegment(rng, 12)
        const mode = rng.int(0, 6)
        if (mode === 0) return ''
        if (mode === 1) return `${rng.pick(['.', '_', '-'])}${seg}`
        if (mode === 2) return `${seg}/../${genSegment(rng, 8)}`
        if (mode === 3) return `@${seg}/${genSegment(rng, 6)}/${genSegment(rng, 6)}`
        if (mode === 4) return `${seg}${rng.pick(BAD_CHARS)}${genSegment(rng, 6)}`
        if (mode === 5) return `${seg}..${genSegment(rng, 6)}`
        return 'a'.repeat(rng.int(215, 260))
      },
    }
    // When validated with isValidNpmPackageName
    const report = forAll(badArb, (candidate) => {
      // Then every adversarial input is rejected
      expect(isValidNpmPackageName(candidate)).toBe(false)
    }, { seed: 0x5afe02, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator passing dash-prefixed options or shell metacharacters in specs is always refused', () => {
    // Given arbitrary CLI option flags (with optional leading whitespace) and shell metacharacter payloads
    const unsafeArb = {
      generate(rng: Prng) {
        const base = genSegment(rng, 12)
        if (rng.bool(0.5)) {
          const pad = ' '.repeat(rng.int(0, 3))
          const dashes = rng.bool(0.5) ? '-' : '--'
          return `${pad}${dashes}${base}`
        }
        return `${base}${rng.pick(SHELL_META)}${genSegment(rng, 8)}`
      },
    }
    // When checked with unsafeSpecReason
    const report = forAll(unsafeArb, (spec) => {
      const reason = unsafeSpecReason(spec)
      // Then a non-empty refusal message is returned every time
      expect(typeof reason).toBe('string')
      expect((reason ?? '').length).toBeGreaterThan(0)
    }, { seed: 0x5afe03, runs: 300 })
    expect(report.passed).toBe(300)
  })
})
