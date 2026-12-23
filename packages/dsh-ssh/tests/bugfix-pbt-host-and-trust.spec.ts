import { isAbsolute, posix } from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { resolveDshHome } from '../src/dsh-home.ts'
import { expandProxyTokens } from '../src/engine/proxy-command.ts'
import { isSecretEnvelope, KeyringSecretVault, type SecretEnvelope, type SecretKeyStore } from '../src/secret-vault.ts'
import { normalizeAgentPath, normalizeProxyCommand, parseForwardAgentValue, validateHostPayload } from '../src/store.ts'

const SAFE_TEXT = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._/-'
const SECRET_CODEPOINTS = [0x24, 0x41, 0x7a, 0x0000, 0x000a, 0x00a2, 0x0416, 0x2500, 0x4e2d, 0x1f600, 0x10ffff]

function secretAlphabetText(rng: Prng, min: number, max: number): string {
  const len = rng.int(min, max)
  let out = 'SEC:'
  for (let i = 0; i < len; i += 1) out += String.fromCodePoint(rng.pick(SECRET_CODEPOINTS))
  return out
}

describe('ssh host payload and credential boundary properties', () => {
  it('operator submitting an out-of-range port or a control character in host or user is refused', () => {
    // Given arbitrary invalid ports and host/user strings carrying control characters
    const gen = {
      generate(rng: Prng) {
        const port = rng.pick([
          rng.int(-500, 0),
          rng.int(65536, 70000),
          22.5,
          Number.NaN,
          Number.POSITIVE_INFINITY,
        ])
        const code = rng.bool(0.8) ? rng.int(0, 0x20) : 0x7f
        return { port, control: String.fromCharCode(code), inHost: rng.bool() }
      },
    }
    // When validating each tainted payload
    const report = forAll(gen, ({ port, control, inHost }) => {
      const tainted = `a${control}b`
      const portError = validateHostPayload({ host: 'prod.example.com', user: 'deploy', port })
      const charError = validateHostPayload({
        host: inHost ? tainted : 'prod.example.com',
        user: inHost ? 'deploy' : tainted,
      })
      // Then both forms are refused with a diagnostic instead of reaching the connection pool
      expect(typeof portError).toBe('string')
      expect(typeof charError).toBe('string')
    }, { seed: 0x5b101, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator combining both proxy transports is refused while a single transport is accepted', () => {
    // Given arbitrary non-empty ProxyCommand scripts and ProxyJump alias lists
    const aliasArb = arb.string('abcdefghijklmnopqrstuvwxyz0123456789._-', 1, 12)
    const gen = arb.record({
      command: arb.map(arb.string(SAFE_TEXT + ' ', 1, 20), text => `nc ${text}`),
      jump: arb.array(aliasArb, 1, 3),
      port: arb.integer(1, 65535),
    })
    // When validating payloads that declare both transports and each transport alone
    const report = forAll(gen, ({ command, jump, port }) => {
      const base = { host: 'prod.example.com', user: 'deploy', port }
      const both = validateHostPayload({ ...base, proxyCommand: command, proxyJump: jump })
      const commandOnly = validateHostPayload({ ...base, proxyCommand: command })
      const jumpOnly = validateHostPayload({ ...base, proxyJump: jump })
      // Then only the combined form is refused
      expect(typeof both).toBe('string')
      expect(commandOnly).toBeUndefined()
      expect(jumpOnly).toBeUndefined()
    }, { seed: 0x5b102, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator normalizing ProxyCommand, agent path and forwarding values observes trimmed idempotent rules', () => {
    // Given arbitrary padded configuration values
    const gen = {
      generate(rng: Prng) {
        const pad = (text: string) => ' '.repeat(rng.int(0, 2)) + text + ' '.repeat(rng.int(0, 2))
        return {
          proxy: pad(arb.string(SAFE_TEXT + ' %.NONE', 0, 16).generate(rng, 100)),
          agent: pad(arb.string('abcdefghijklmnopqrstuvwxyz0123456789._/-', 0, 16).generate(rng, 100)),
          forward: pad(rng.pick(['yes', 'YES', 'true', 'On', 'no', 'off', 'maybe', ''])),
        }
      },
    }
    // When normalizing each value twice
    const report = forAll(gen, ({ proxy, agent, forward }) => {
      const trimmedProxy = proxy.trim()
      const expectedProxy = trimmedProxy === '' || trimmedProxy.toLowerCase() === 'none' ? undefined : trimmedProxy
      expect(normalizeProxyCommand(proxy)).toBe(expectedProxy)
      expect(normalizeProxyCommand(normalizeProxyCommand(proxy))).toBe(expectedProxy)

      const trimmedAgent = agent.trim()
      const expectedAgent = trimmedAgent === '' ? undefined : trimmedAgent
      expect(normalizeAgentPath(agent)).toBe(expectedAgent)
      expect(normalizeAgentPath(normalizeAgentPath(agent))).toBe(expectedAgent)

      const expectedForward = ['yes', 'true', 'on'].includes(forward.trim().toLowerCase())
      expect(parseForwardAgentValue(forward)).toBe(expectedForward)
      // Then every normalization is idempotent and only explicit opt-ins enable forwarding
    }, { seed: 0x5b103, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator expanding a ProxyCommand substitutes every supported token once without re-expanding values', () => {
    // Given arbitrary commands composed from literals, supported tokens and percent escapes
    const LITERALS = ['nc ', ' ', '-W ', 'cat', '|', ';', ':', '/dev/tcp/', 'x'] as const
    const TOKENS = ['%h', '%p', '%r', '%n', '%%'] as const
    const gen = {
      generate(rng: Prng) {
        const host = `host${rng.int(0, 99)}.example`
        const port = rng.int(1, 65535)
        const user = `user${rng.int(0, 99)}`
        const alias = `alias${rng.int(0, 99)}`
        let command = ''
        let expected = ''
        const pieces = rng.int(0, 10)
        for (let i = 0; i < pieces; i += 1) {
          if (rng.bool(0.5)) {
            const literal = rng.pick(LITERALS)
            command += literal
            expected += literal
          } else {
            const token = rng.pick(TOKENS)
            command += token
            if (token === '%h') expected += host
            else if (token === '%p') expected += String(port)
            else if (token === '%r') expected += user
            else if (token === '%n') expected += alias
            else expected += '%'
          }
        }
        return { command, expected, target: { host, port, user, alias } }
      },
    }
    // When expanding the ProxyCommand against the target
    const report = forAll(gen, ({ command, expected, target }) => {
      // Then only the supported single-pass tokens are replaced
      expect(expandProxyTokens(command, target)).toBe(expected)
    }, { seed: 0x5b104, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator expanding unknown tokens or a token-bearing host keeps them verbatim instead of recursing', () => {
    // Given arbitrary unknown token letters and a target whose host itself contains %h
    const gen = {
      generate(rng: Prng) {
        const letter = rng.pick(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'i', 'j', 'k', 'l', 'm', 'o', 'q', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'A', 'Q'])
        const rest = arb.string('abcdefghijklmnopqrstuvwxyz0123456789./-', 0, 14).generate(rng, 100)
        const host = `h%h${rng.int(0, 9)}`
        const port = rng.int(1, 65535)
        return { letter, rest, host, port }
      },
    }
    // When expanding a command that carries an unknown token and a host token
    const report = forAll(gen, ({ letter, rest, host, port }) => {
      const target = { host, port, user: 'u', alias: 'a' }
      expect(expandProxyTokens(`%${letter}${rest}`, target)).toBe(`%${letter}${rest}`)
      expect(expandProxyTokens('%%', target)).toBe('%')
      expect(expandProxyTokens('%h|%p', target)).toBe(`${host}|${String(port)}`)
      // Then substitution is single-pass and unknown tokens survive untouched
    }, { seed: 0x5b105, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('operator resolving DSH_HOME gets an absolute path that honors explicit overrides and trims blanks', () => {
    // Given arbitrary DSH_HOME values on a POSIX home
    const HOME = '/home/tester'
    const values = ['', '  ', '/opt/dsh', '/opt/dsh ', ' ~/x ', '~/work/dsh', 'rel/dir', '  rel  ', '~']
    const gen = {
      generate(rng: Prng) {
        const value = rng.bool(0.5)
          ? rng.pick(values)
          : arb.string('/abcXYZ0123 .-_~', 0, 14).generate(rng, 100)
        return { present: rng.bool(0.85), value }
      },
    }
    // When resolving DSH_HOME with and without the environment override
    const report = forAll(gen, ({ present, value }) => {
      const env: NodeJS.ProcessEnv = present ? { DSH_HOME: value } : {}
      const trimmed = value.trim()
      let expected: string
      if (!present || trimmed === '') {
        expected = posix.join(HOME, '.dsh')
      } else {
        const expanded = trimmed === '~'
          ? HOME
          : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
            ? posix.join(HOME, trimmed.slice(2))
            : trimmed
        expected = expanded.startsWith('/') ? expanded : posix.join(process.cwd(), expanded)
      }
      const resolved = resolveDshHome(env, HOME)
      // Then the location stays absolute and blank overrides fall back to the home default
      expect(resolved).toBe(expected)
      expect(isAbsolute(resolved) || posix.isAbsolute(resolved)).toBe(true)
    }, { seed: 0x5b106, runs: 300 })
    expect(report.passed).toBe(300)
  })
})

describe('ssh credential envelope properties', () => {
  const KEY = new Uint8Array(32)
  for (let i = 0; i < KEY.length; i += 1) KEY[i] = i + 1
  const KEY_BASE64 = Buffer.from(KEY).toString('base64')

  function vaultWithFixedKey(): KeyringSecretVault {
    const store: SecretKeyStore = {
      read: () => KEY_BASE64,
      write: () => { throw new Error('master key write must not happen when a key exists') },
    }
    return new KeyringSecretVault(store)
  }

  it('operator encrypting arbitrary Unicode secrets round-trips them and rejects context swaps or tampering', () => {
    // Given arbitrary Unicode secrets (including NUL and supplementary planes) and contexts
    const gen = {
      generate(rng: Prng) {
        const text = secretAlphabetText(rng, 1, 18)
        const context = `host:${arb.string('abcdefghijklmnopqrstuvwxyz0123456789:_-', 1, 14).generate(rng, 100)}`
        return { text, context }
      },
    }
    const vault = vaultWithFixedKey()
    // When encrypting, decrypting and tampering with the envelope
    const report = forAll(gen, ({ text, context }) => {
      const envelope = vault.encrypt(text, context)
      expect(isSecretEnvelope(envelope)).toBe(true)
      expect(envelope.algorithm).toBe('aes-256-gcm')
      expect(JSON.stringify(envelope)).not.toContain('SEC:')
      expect(vault.decrypt(envelope, context)).toBe(text)
      expect(() => vault.decrypt(envelope, `${context}-other`)).toThrow(Error)
      const flipped = envelope.tag[0] === 'A' ? 'B' : 'A'
      const tampered: SecretEnvelope = { ...envelope, tag: flipped + envelope.tag.slice(1) }
      expect(() => vault.decrypt(tampered, context)).toThrow(Error)
      // Then context-bound AES-GCM keeps the plaintext hidden and refuses tampered envelopes
    }, { seed: 0x5b107, runs: 120 })
    expect(report.passed).toBe(120)
  })

  it('operator checking arbitrary values sees only versioned aes-256-gcm string envelopes accepted', () => {
    // Given arbitrary objects with envelope-like keys and mixed value types
    const valueArb = arb.oneOf(
      arb.constantFrom<unknown>(1, 2, '1', true, null, undefined),
      arb.string('abcxyz0123', 0, 8),
    )
    const gen = {
      generate(rng: Prng) {
        const record: Record<string, unknown> = {}
        const fields = ['version', 'algorithm', 'iv', 'tag', 'ciphertext'] as const
        for (const field of fields) {
          if (rng.bool(0.85)) record[field] = field === 'algorithm' ? rng.pick(['aes-256-gcm', 'aes-256-cbc', '']) : valueArb.generate(rng, 50)
        }
        if (rng.bool(0.7)) record.version = 1
        if (rng.bool(0.7)) record.algorithm = 'aes-256-gcm'
        return record
      },
    }
    // When checking whether each value is a secret envelope
    const report = forAll(gen, (record) => {
      const expected = record.version === 1
        && record.algorithm === 'aes-256-gcm'
        && typeof record.iv === 'string'
        && typeof record.tag === 'string'
        && typeof record.ciphertext === 'string'
      // Then the guard accepts exactly that shape
      expect(isSecretEnvelope(record)).toBe(expected)
    }, { seed: 0x5b108, runs: 250 })
    expect(report.passed).toBe(250)
  })
})