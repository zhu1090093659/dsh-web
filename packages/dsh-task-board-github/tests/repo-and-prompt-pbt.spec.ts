import { describe, expect, it } from 'vitest'
import { arb, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { fingerprint, neutralizeDelimiters } from '../src/core/prompt.ts'
import { parseRepositoryInput } from '../src/core/setup.ts'
import { isAllowedRedirect, sanitizeRedirectHeaders } from '../src/host/proxy.ts'

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const SEG_REST = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'
const DELIMITERS = ['ISSUE 原文 开始', 'ISSUE 原文 结束', '来源声明 开始', '来源声明 结束']

function genIdent(rng: Prng): string {
  const first = ALNUM[rng.int(0, ALNUM.length - 1)]!
  const len = rng.int(0, 14)
  let rest = ''
  for (let i = 0; i < len; i += 1) rest += SEG_REST[rng.int(0, SEG_REST.length - 1)]!
  const candidate = first + rest
  return candidate.replace(/\.git$/i, '') || first
}

describe('GitHub repository parser and prompt delimiter properties', () => {
  it('operator entering the same repository in six remote formats gets one canonical owner and repository pair', () => {
    // Given arbitrary valid owner and repository segments
    const pairArb = { generate: (rng: Prng) => ({ owner: genIdent(rng), repo: genIdent(rng) }) }
    // When formatted as bare pair, .git suffix, https URL, protocol-relative URL with query/hash, scp SSH and host-prefixed path
    const report = forAll(pairArb, ({ owner, repo }) => {
      const variants = [
        `${owner}/${repo}`,
        `  ${owner}/${repo}.git  `,
        `https://github.com/${owner}/${repo}`,
        `https://github.com/${owner}/${repo}/issues/42?tab=readme#top`,
        `//github.com/${owner}/${repo}?ref=dev#section`,
        `git@github.com:${owner}/${repo}.git`,
        `github.com/${owner}/${repo}`,
      ]
      // Then every format parses to the exact same canonical record
      for (const variant of variants) {
        expect(parseRepositoryInput(variant)).toEqual({ owner, repository: repo })
      }
    }, { seed: 0x917001, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('operator neutralizing untrusted issue text never leaves any raw provenance delimiter and is idempotent', () => {
    // Given arbitrary mixtures of plain text and all four provenance delimiters
    const chunkArb = arb.string('abc 123\n-[]/·ISSUE原文开始结束来源声明', 0, 12)
    const textArb = {
      generate(rng: Prng, size: number) {
        const parts = rng.int(1, 10)
        let out = ''
        for (let i = 0; i < parts; i += 1) {
          out += rng.bool(0.5) ? rng.pick(DELIMITERS) : chunkArb.generate(rng, size)
        }
        return out
      },
    }
    // When neutralizeDelimiters is applied once and twice
    const report = forAll(textArb, (raw) => {
      const once = neutralizeDelimiters(raw)
      const twice = neutralizeDelimiters(once)
      // Then no raw delimiter survives and the transform is idempotent
      for (const delim of DELIMITERS) expect(once.includes(delim)).toBe(false)
      expect(twice).toBe(once)
      expect(fingerprint(once)).toMatch(/^f1:[0-9a-f]{8}$/)
    }, { seed: 0x917002, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator following redirects blocks scheme downgrade or non-http protocols and strips credentials across origins', () => {
    // Given arbitrary source and destination URLs and mixed-case sensitive and benign request headers
    const schemes = ['https:', 'http:', 'file:', 'ftp:', 'javascript:', 'data:']
    const hosts = ['api.github.com', 'uploads.github.com', 'evil.example', '127.0.0.1']
    const ports = ['', ':443', ':80', ':8443']
    const authNames = ['Authorization', 'authorization', 'AUTHORIZATION']
    const cookieNames = ['Cookie', 'cookie', 'COOKIE']
    const proxyAuthNames = ['Proxy-Authorization', 'proxy-authorization']
    const redirectArb = {
      generate(rng: Prng) {
        const fromProto = rng.bool(0.7) ? 'https:' : 'http:'
        const toProto = rng.pick(schemes)
        const fromHost = rng.pick(hosts)
        const toHost = rng.pick(hosts)
        const fromPort = rng.pick(ports)
        const toPort = rng.pick(ports)
        const from = new URL(`${fromProto}//${fromHost}${fromPort}/repos/o/r`)
        const to = toProto === 'http:' || toProto === 'https:' || toProto === 'ftp:'
          ? new URL(`${toProto}//${toHost}${toPort}/next`)
          : toProto === 'file:'
            ? new URL('file:///etc/passwd')
            : toProto === 'javascript:'
              ? new URL('javascript:alert(1)')
              : new URL('data:text/plain,hi')
        const headers: Record<string, string> = {
          [rng.pick(authNames)]: 'Bearer secret-token',
          [rng.pick(cookieNames)]: 'sid=secret',
          [rng.pick(proxyAuthNames)]: 'Basic c2VjcmV0',
          Accept: 'application/vnd.github+json',
          'User-Agent': 'dsh-task-board-github',
        }
        return { from, to, headers }
      },
    }
    // When isAllowedRedirect and sanitizeRedirectHeaders evaluate every generated hop
    const report = forAll(redirectArb, ({ from, to, headers }) => {
      const allowed = isAllowedRedirect(from, to)
      const cleaned = sanitizeRedirectHeaders(from, to, headers)
      // Then non-http(s) and https->http are denied, cross-origin strips all credential headers, same-origin keeps them
      const expectAllowed = (to.protocol === 'http:' || to.protocol === 'https:')
        && !(from.protocol === 'https:' && to.protocol === 'http:')
      expect(allowed).toBe(expectAllowed)
      const lowerKeys = Object.keys(cleaned).map(k => k.toLowerCase())
      if (from.origin === to.origin) {
        expect(cleaned).toEqual(headers)
      } else {
        expect(lowerKeys.includes('authorization')).toBe(false)
        expect(lowerKeys.includes('cookie')).toBe(false)
        expect(lowerKeys.includes('proxy-authorization')).toBe(false)
        expect(cleaned.Accept).toBe('application/vnd.github+json')
        expect(cleaned['User-Agent']).toBe('dsh-task-board-github')
      }
    }, { seed: 0x917003, runs: 400 })
    expect(report.passed).toBe(400)
  })
})
