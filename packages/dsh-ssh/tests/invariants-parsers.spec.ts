/**
 * Invariant register proofs for the SSH store validators and pure parsers.
 */
import { describe, expect, it } from 'vitest'
import { isReadyTimeout, parseJumpSpec, readyTimeoutMessage } from '../src/engine/connection-pool.ts'
import { expandProxyTokens, type ProxyTarget } from '../src/engine/proxy-command.ts'
import { normalizeSessionMetaPaths, parseGitHead } from '../src/remote-projects/session-meta.ts'
import { normalizeProxyCommand, validateAlias, validateHostPayload } from '../src/store.ts'

function referenceExpand(command: string, target: ProxyTarget): string {
  let out = ''
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (char === '%' && index + 1 < command.length) {
      const next = command[index + 1]!
      if (next === 'h') { out += target.host; index += 1; continue }
      if (next === 'p') { out += String(target.port); index += 1; continue }
      if (next === 'r') { out += target.user; index += 1; continue }
      if (next === 'n') { out += target.alias; index += 1; continue }
      if (next === '%') { out += '%'; index += 1; continue }
    }
    out += char
  }
  return out
}

function acceptedAlias(value: string): boolean {
  if (value.length === 0) return false
  const head = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const tail = head + '._-'
  if (!head.includes(value[0]!)) return false
  for (const char of value.slice(1)) if (!tail.includes(char)) return false
  return true
}

describe('ssh host validation invariants', () => {
  it('operator choosing an alias over every short punctuation string gets exactly the leading-alphanumeric grammar accepted', () => {
    // Given the exhaustive domain of aliases up to length three over alias and path punctuation
    const alphabet = ['a', 'Z', '0', '.', '-', '_', ' ', '/', '\\', '@', ':', '!', '\n', '\t']
    const candidates: string[] = ['']
    for (const one of alphabet) candidates.push(one)
    for (const one of alphabet) for (const two of alphabet) candidates.push(one + two)
    for (const one of alphabet) for (const two of alphabet) for (const three of alphabet) candidates.push(one + two + three)

    // When every candidate is validated
    const verdicts = candidates.map(candidate => validateAlias(candidate))

    // Then acceptance matches the grammar and every accepted alias is a safe path segment
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!
      expect(verdicts[index] === undefined).toBe(acceptedAlias(candidate))
      if (verdicts[index] === undefined) {
        expect(candidate).not.toBe('.')
        expect(candidate).not.toBe('..')
        expect(candidate.includes('\u0000')).toBe(false)
        expect(/[\\/\s]/.test(candidate)).toBe(false)
      }
    }
    expect(candidates).toHaveLength(1 + 14 + 196 + 2744)
  })

  it('operator setting a port gets exactly the integer range 1..65535 accepted', () => {
    // Given out-of-range, fractional and non-number port values beside boundary values
    const values: unknown[] = [undefined, 0, 1, 22, 65535, 65536, -1, 1.5, 2.0000001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '22', null, true]
    const expected = values.map(value => value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535))

    // When each value is validated as a host payload port
    const verdicts = values.map(value => validateHostPayload({ host: 'h.example', user: 'deploy', port: value }) === undefined)

    // Then only integers in 1..65535 are accepted
    expect(verdicts).toEqual(expected)
  })

  it('operator importing a private key gets only PEM or OpenSSH headers under 48 KiB accepted', () => {
    // Given valid headers, invalid headers and keys straddling the size boundary
    const goodHeaders = [
      '-----BEGIN PRIVATE KEY-----',
      '-----BEGIN RSA PRIVATE KEY-----',
      '-----BEGIN EC PRIVATE KEY-----',
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      '-----BEGIN ENCRYPTED PRIVATE KEY-----',
    ]
    const badHeaders = ['-----BEGIN PUBLIC KEY-----', 'not a key', '', '   ', '-----BEGIN PRIVATE KEY----']
    const prefix = '-----BEGIN PRIVATE KEY-----\n'
    const atLimit = prefix + 'A'.repeat(49152 - prefix.length)
    const overLimit = prefix + 'A'.repeat(49153 - prefix.length)
    const keys = [
      ...goodHeaders.map(header => header + '\nAAAA\n'),
      ...badHeaders,
      atLimit,
      overLimit,
    ]

    // When each key is validated as key auth
    const verdicts = keys.map(privateKey => validateHostPayload({ host: 'h.example', user: 'deploy', auth: { kind: 'key', privateKey } }) === undefined)

    // Then only the five real headers and the exact 48 KiB payload pass
    expect(verdicts).toEqual([
      ...goodHeaders.map(() => true),
      ...badHeaders.map(() => false),
      true,
      false,
    ])
    expect(atLimit.length).toBe(49152)
    expect(overLimit.length).toBe(49153)
  })

  it('operator combining proxy transports gets ProxyCommand and ProxyJump refused while none or blank clears ProxyCommand', () => {
    // Given every combination of transport fields
    const jump = ['jump.example']
    const cases: Array<{ payload: Record<string, unknown>; ok: boolean }> = [
      { payload: { proxyCommand: 'nc %h %p' }, ok: true },
      { payload: { proxyJump: jump }, ok: true },
      { payload: { proxyCommand: 'nc %h %p', proxyJump: jump }, ok: false },
      { payload: { proxyCommand: 'none', proxyJump: jump }, ok: true },
      { payload: { proxyCommand: ' NONE ', proxyJump: jump }, ok: true },
      { payload: { proxyCommand: '', proxyJump: jump }, ok: true },
      { payload: { proxyCommand: '   ' }, ok: true },
      { payload: { proxyJump: ['', 'x'] }, ok: false },
      { payload: { proxyJump: 'x' }, ok: false },
      { payload: { proxyCommand: 42 }, ok: false },
    ]

    // When each payload is validated
    const verdicts = cases.map(item => validateHostPayload({ host: 'h.example', user: 'deploy', ...item.payload }) !== undefined)

    // Then transport exclusivity holds for every combination
    expect(verdicts).toEqual(cases.map(item => !item.ok))
  })

  it('operator normalizing a ProxyCommand treats blank and none as an explicit clear and is idempotent', () => {
    // Given blank, mixed-case none and real commands
    const inputs: Array<{ raw: string | undefined; expected: string | undefined }> = [
      { raw: undefined, expected: undefined },
      { raw: '', expected: undefined },
      { raw: '   ', expected: undefined },
      { raw: 'none', expected: undefined },
      { raw: 'NONE', expected: undefined },
      { raw: ' NoNe ', expected: undefined },
      { raw: '\tnone\n', expected: undefined },
      { raw: 'nc %h %p', expected: 'nc %h %p' },
      { raw: '  nc %h %p  ', expected: 'nc %h %p' },
      { raw: 'none-ish', expected: 'none-ish' },
      { raw: 'non e', expected: 'non e' },
    ]

    // When each input is normalized twice
    for (const { raw, expected } of inputs) {
      const once = normalizeProxyCommand(raw)
      // Then blank and none clear, other commands are trimmed, and a second pass changes nothing
      expect(once).toBe(expected)
      expect(normalizeProxyCommand(once)).toBe(once)
    }
  })
})

describe('proxy command token invariants', () => {
  it('operator expanding every short token string gets one single pass with unknown tokens left verbatim', () => {
    // Given a target whose fields themselves contain percent tokens
    const target: ProxyTarget = { host: 'H%p', port: 2222, user: 'U%h', alias: 'A%n' }
    const alphabet = ['%', 'h', 'p', 'r', 'n', 'x', 'a']
    const commands: string[] = ['']
    for (const one of alphabet) commands.push(one)
    for (const one of alphabet) for (const two of alphabet) commands.push(one + two)
    for (const one of alphabet) for (const two of alphabet) for (const three of alphabet) commands.push(one + two + three)

    // When every command is expanded
    for (const command of commands) {
      const expanded = expandProxyTokens(command, target)
      // Then the result equals a one-pass reference expansion and never re-expands inserted text
      expect(expanded).toBe(referenceExpand(command, target))
      if (!command.includes('%')) expect(expanded).toBe(command)
    }

    // And the single-pass property is explicit at the boundaries
    expect(expandProxyTokens('%h', target)).toBe('H%p')
    expect(expandProxyTokens('%p', target)).toBe('2222')
    expect(expandProxyTokens('%r', target)).toBe('U%h')
    expect(expandProxyTokens('%n', target)).toBe('A%n')
    expect(expandProxyTokens('%%', target)).toBe('%')
    expect(expandProxyTokens('%x', target)).toBe('%x')
    expect(expandProxyTokens('%', target)).toBe('%')
    expect(commands).toHaveLength(1 + 7 + 49 + 343)
  })
})

describe('proxy jump spec invariants', () => {
  it('operator writing every short jump spec over host, user and port pieces gets only valid components accepted', () => {
    // Given a finite domain of hosts (including raw IPv6), users and port suffixes
    const hosts = ['h', 'h.example', '10.0.0.1', '::1', '[::1]', '']
    const users = ['', 'u', 'u@v']
    const ports = ['', ':22', ':1', ':65535', ':0', ':65536', ':x', ':', ':-1', ':022']

    // When every combination is parsed
    const verdicts: Array<{ spec: string; parsed: ReturnType<typeof parseJumpSpec> }> = []
    for (const host of hosts) {
      for (const user of users) {
        for (const port of ports) {
          const spec = (user === '' ? '' : user + '@') + host + port
          verdicts.push({ spec, parsed: parseJumpSpec(spec) })
        }
      }
    }

    // Then every accepted value has a non-empty host and a port inside 1..65535, and canonical specs round-trip
    let acceptedCount = 0
    for (const { spec, parsed } of verdicts) {
      if (parsed === undefined) continue
      acceptedCount += 1
      expect(spec.trim().length).toBeGreaterThan(0)
      expect(parsed.host.length).toBeGreaterThan(0)
      if (parsed.port !== undefined) {
        expect(Number.isInteger(parsed.port)).toBe(true)
        expect(parsed.port).toBeGreaterThanOrEqual(1)
        expect(parsed.port).toBeLessThanOrEqual(65535)
      }
      if (parsed.user !== undefined) expect(parsed.user.length).toBeGreaterThan(0)
      const canonical = (parsed.user === undefined ? '' : parsed.user + '@')
        + (parsed.host.includes(':') ? '[' + parsed.host + ']' : parsed.host)
        + (parsed.port === undefined ? '' : ':' + parsed.port)
      expect(parseJumpSpec(canonical)).toEqual(parsed)
    }
    expect(acceptedCount).toBeGreaterThan(0)

    // And malformed specs are refused rather than guessed
    for (const spec of ['', '   ', 'h:', 'h:0', 'h:65536', 'h:x', '[::1', '[::1]x', '[::1]:', '::1', 'a b', 'h :22']) {
      expect(parseJumpSpec(spec)).toBeUndefined()
    }
    expect(parseJumpSpec('u@[::1]:22')).toEqual({ host: '::1', port: 22, user: 'u' })
    expect(parseJumpSpec('h:022')).toEqual({ host: 'h', port: 22 })
  })
})

describe('connect timeout message invariants', () => {
  it('operator seeing a ready timeout gets the stalled phase named and only client-timeout levels classified as timeouts', () => {
    // Given timeout budgets below, at and above the positive threshold and both handshake states
    const budgets: Array<number | undefined> = [undefined, -5, 0, 1, 30000]

    // When each message is built and each error level is classified
    for (const handshakeComplete of [true, false]) {
      for (const timeoutMs of budgets) {
        const message = readyTimeoutMessage(timeoutMs, handshakeComplete)
        expect(message.includes('raise the dsh-ssh connectTimeoutMs setting')).toBe(true)
        expect(message.includes('after ' + String(timeoutMs) + ' ms') === (timeoutMs !== undefined && timeoutMs > 0)).toBe(true)
        if (handshakeComplete) {
          expect(message.includes('SSH authentication timed out')).toBe(true)
        } else {
          expect(message.includes('SSH connection timed out')).toBe(true)
          expect(message.includes('before key exchange completed')).toBe(true)
        }
      }
    }

    // Then only ssh2's stable client-timeout level is classified as a ready timeout
    const timeoutError = Object.assign(new Error('Timed out'), { level: 'client-timeout' })
    const otherError = Object.assign(new Error('Timed out'), { level: 'client-socket' })
    expect(isReadyTimeout(timeoutError)).toBe(true)
    expect(isReadyTimeout(otherError)).toBe(false)
    expect(isReadyTimeout(new Error('Timed out'))).toBe(false)
  })
})

describe('session metadata parser invariants', () => {
  it('operator reading a git HEAD gets seven-character commit prefixes only for 40 or 64 hex digits', () => {
    // Given hex strings for every length from 0 to 70
    const lengths = Array.from({ length: 71 }, (_, index) => index)

    // When each hex string and branch ref form is parsed
    const hexVerdicts = lengths.map(length => parseGitHead('a'.repeat(length)))
    const upper = parseGitHead('A'.repeat(40))
    const refs: Array<[string, string | null]> = [
      ['ref: refs/heads/main', 'main'],
      ['ref: refs/heads/a/b', 'a/b'],
      ['ref: refs/heads/', null],
      ['ref: refs/tags/v1', 'v1'],
      ['ref: refs/remotes/origin/x', 'x'],
      ['ref: noslash', 'noslash'],
      ['ref:', null],
      ['ref:    ', null],
      ['', null],
      ['   ', null],
      ['HEAD', null],
      ['a'.repeat(39) + 'g', null],
    ]

    // Then only 40 and 64 hex digit commits produce a seven-character prefix
    lengths.forEach((length, index) => {
      expect(hexVerdicts[index]).toBe(length === 40 || length === 64 ? 'aaaaaaa' : null)
    })
    expect(upper).toBe('AAAAAAA')
    for (const [input, expected] of refs) expect(parseGitHead(input)).toBe(expected)
  })

  it('operator requesting session meta paths gets duplicates and non-strings dropped before the 100-path cap', () => {
    // Given mixed values with duplicates and values just under and over the cap
    const mixed = normalizeSessionMetaPaths([1, 'a', 'a', 'b', null, 'c', {}, 'a', ['x']])
    const atCap = normalizeSessionMetaPaths(Array.from({ length: 100 }, (_, index) => 'p' + index))
    const withDuplicate = normalizeSessionMetaPaths([...Array.from({ length: 100 }, (_, index) => 'p' + index), 'p0'])
    const overCap = [...Array.from({ length: 100 }, (_, index) => 'p' + index), 'p100']

    // When each result is inspected
    // Then mixed values are dropped, deduplicated and caps are enforced
    expect(mixed).toEqual(['a', 'b', 'c'])
    expect(atCap).toHaveLength(100)
    expect(withDuplicate).toHaveLength(100)
    expect(() => normalizeSessionMetaPaths(overCap)).toThrow(/too many paths/)
  })
})
