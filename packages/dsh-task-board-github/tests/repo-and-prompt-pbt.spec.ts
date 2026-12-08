import { describe, expect, it } from 'vitest'
import { arb, forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { fingerprint, neutralizeDelimiters } from '../src/core/prompt.ts'
import { parseRepositoryInput } from '../src/core/setup.ts'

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
})
