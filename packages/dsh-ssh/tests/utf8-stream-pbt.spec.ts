import { StringDecoder } from 'node:string_decoder'
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'

// Mix 1-byte ASCII, 2-byte Latin/Cyrillic, 3-byte CJK/box-drawing and 4-byte supplementary scalar values.
const CODEPOINTS = [
  0x24, 0x41, 0x7a, 0x0a, 0x1b,
  0x00a2, 0x00e9, 0x0416, 0x044f,
  0x0939, 0x20ac, 0x2500, 0x4e2d, 0x6587, 0xd799,
  0x10348, 0x10437, 0x1d11e, 0x20000,
]

function randomUnicodeAndSplits(rng: Prng): { text: string; bytes: Buffer; cuts: number[] } {
  const len = rng.int(0, 40)
  let text = ''
  for (let i = 0; i < len; i += 1) {
    text += String.fromCodePoint(rng.pick(CODEPOINTS))
  }
  const bytes = Buffer.from(text, 'utf8')
  const cuts: number[] = []
  let offset = 0
  while (offset < bytes.length) {
    const step = rng.int(1, Math.max(1, Math.min(5, bytes.length - offset)))
    offset += step
    cuts.push(offset)
  }
  return { text, bytes, cuts }
}

describe('SSH PTY UTF-8 streaming decoder properties', () => {
  it('user streaming valid multi-byte UTF-8 across arbitrary byte splits recovers exact text without replacement chars', () => {
    // Given arbitrary 1/2/3/4-byte Unicode text split at random byte boundaries
    const arbInput = { generate: (rng: Prng) => randomUnicodeAndSplits(rng) }
    // When decoded incrementally using StringDecoder("utf8") as in TerminalSessionRegistry
    const report = forAll(arbInput, ({ text, bytes, cuts }) => {
      const decoder = new StringDecoder('utf8')
      let out = ''
      let prev = 0
      for (const cut of cuts) {
        out += decoder.write(bytes.subarray(prev, cut))
        prev = cut
      }
      out += decoder.end()
      // Then incremental decoding is homomorphic with one-shot decoding and emits no U+FFFD
      expect(out).toBe(text)
      expect(out.includes('\ufffd')).toBe(false)
    }, { seed: 0x06f801, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('operator feeding single-byte chunks matches coarse chunking byte-for-byte for every valid sequence', () => {
    // Given arbitrary multi-byte Unicode buffers
    const arbInput = { generate: (rng: Prng) => randomUnicodeAndSplits(rng) }
    // When decoded 1 byte at a time versus all at once
    const report = forAll(arbInput, ({ bytes }) => {
      const oneByOne = new StringDecoder('utf8')
      let streamed = ''
      for (let i = 0; i < bytes.length; i += 1) {
        streamed += oneByOne.write(bytes.subarray(i, i + 1))
      }
      streamed += oneByOne.end()
      // Then both produce identical strings
      expect(streamed).toBe(bytes.toString('utf8'))
    }, { seed: 0x06f802, runs: 250 })
    expect(report.passed).toBe(250)
  })
})
