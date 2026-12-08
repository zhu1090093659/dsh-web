import { posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, forAll } from '../../../shared/testing/pbt.ts'
import { shellQuote } from '../src/core/shell.ts'
import { parseSshTarget } from '../src/core/target.ts'

const SAFE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/-:@~'
const SHELL_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789 \t\r\n\'"\\$`!;|&<>(){}[]?*#~/'

describe('cross-platform path, shell quoting and git target properties', () => {
  it('operator supplying a git url or base ref starting with a dash is always refused', () => {
    // Given arbitrary git source urls and base refs prefixed with a leading dash (option injection)
    const tokenArb = arb.string(SAFE_CHARS, 1, 28)
    const dashPrefix = arb.constantFrom('-', '--', ' -', '\t--upload-pack=')
    const pairArb = {
      generate(rng: Parameters<typeof tokenArb.generate>[0], size: number) {
        return { prefix: dashPrefix.generate(rng, size), rest: tokenArb.generate(rng, size) }
      },
    }
    // When parseSshTarget validates either url or base carrying that leading dash
    const report = forAll(pairArb, ({ prefix, rest }) => {
      const badUrl = parseSshTarget({
        mode: 'direct',
        host: 'devbox',
        agent: { kind: 'dsh' },
        workspace: { kind: 'git', source: { kind: 'url', url: `${prefix}${rest}` } },
      })
      const badBase = parseSshTarget({
        mode: 'direct',
        host: 'devbox',
        agent: { kind: 'dsh' },
        workspace: { kind: 'git', source: { kind: 'url', url: 'https://example.com/repo.git', base: `${prefix}${rest}` } },
      })
      // Then both forms are rejected without throwing
      expect(badUrl.ok).toBe(false)
      expect(badBase.ok).toBe(false)
    }, { seed: 0x15a001, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator quoting arbitrary non-NUL strings gets single-quoted POSIX words with exact unescape roundtrip', () => {
    // Given arbitrary strings combining quotes, backslashes, substitutions and CRLF newlines
    const textArb = arb.string(SHELL_CHARS, 0, 48)
    // When shellQuote encodes each string and a POSIX single-quote decoder reverses it
    const report = forAll(textArb, (raw) => {
      const quoted = shellQuote(raw)
      expect(quoted.startsWith("'")).toBe(true)
      expect(quoted.endsWith("'")).toBe(true)
      const unescaped = quoted.slice(1, -1).split("'\\''").join("'")
      // Then the decoded value equals the original string verbatim
      expect(unescaped).toBe(raw)
    }, { seed: 0x15a002, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator quoting any string carrying a NUL byte receives a RangeError', () => {
    // Given arbitrary strings with an embedded NUL byte
    const segArb = arb.string(SAFE_CHARS, 0, 20)
    const nulArb = {
      generate(rng: Parameters<typeof segArb.generate>[0], size: number) {
        return `${segArb.generate(rng, size)}\u0000${segArb.generate(rng, size)}`
      },
    }
    // When shellQuote is called
    const report = forAll(nulArb, (raw) => {
      // Then it throws RangeError
      expect(() => shellQuote(raw)).toThrow(RangeError)
    }, { seed: 0x15a003, runs: 150 })
    expect(report.passed).toBe(150)
  })

  it('user normalizing CRLF text and taking posix basename observes idempotence across random paths', () => {
    // Given arbitrary multi-segment POSIX paths and mixed line endings
    const segArb = arb.string('abcdefghijklmnopqrstuvwxyz0123456789._-', 1, 12)
    const inputArb = {
      generate(rng: Parameters<typeof segArb.generate>[0], size: number) {
        const count = rng.int(1, 6)
        const parts: string[] = []
        for (let i = 0; i < count; i += 1) parts.push(segArb.generate(rng, size))
        const sep = rng.pick(['\n', '\r\n', '\r'])
        return { path: `/${parts.join('/')}`, text: parts.join(sep), last: parts[parts.length - 1]! }
      },
    }
    const normalizeLf = (s: string): string => s.replace(/\r\n?/g, '\n')
    // When normalizing line endings and taking posix.basename repeatedly
    const report = forAll(inputArb, ({ path, text, last }) => {
      const base = posix.basename(path)
      const norm = normalizeLf(text)
      // Then both operations are idempotent and preserve expected invariants
      expect(base).toBe(last)
      expect(posix.basename(base)).toBe(base)
      expect(normalizeLf(norm)).toBe(norm)
      expect(norm.includes('\r')).toBe(false)
    }, { seed: 0x15a004, runs: 250 })
    expect(report.passed).toBe(250)
  })
})
