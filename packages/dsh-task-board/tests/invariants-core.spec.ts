import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { canonicalAttachmentName, isTaskAttachment, repairAttachment } from '../src/core/attachment.ts'
import { isValidCron, parseCron } from '../src/core/schedule.ts'

const NAME_ALPHABET = 'ab z09/\\\n\t\u0000._-'
const SHA = '0'.repeat(64)

function randomText(rng: Prng, alphabet: string, min: number, max: number): string {
  const length = rng.int(min, max)
  let out = ''
  for (let i = 0; i < length; i += 1) out += alphabet[rng.int(0, alphabet.length - 1)]!
  return out
}

describe('task-board core invariant properties', () => {
  it('operator submitting malformed cron fields gets rejection instead of a silently dropped tail', () => {
    // Given arbitrary tails appended after a second slash or dash separator
    const malformedArb = {
      generate(rng: Prng) {
        const tail = randomText(rng, '0123456789abc/-', 1, 6)
        const kind = rng.int(0, 3)
        if (kind === 0) return `*/5/${tail} 0 * * *`
        if (kind === 1) return `1-5-${tail} 0 * * *`
        if (kind === 2) return `1-5/2/${tail} 0 * * *`
        return `0 0 * * * ${tail}/x`
      },
    }
    // When each expression is parsed and validated
    const report = forAll(malformedArb, (expr) => {
      // Then the extra separator segment is refused
      expect(parseCron(expr)).toBeNull()
      expect(isValidCron(expr)).toBe(false)
    }, { seed: 0x1b001, runs: 250 })
    expect(report.passed).toBe(250)
    // And valid step/range expressions still parse
    for (const expr of ['*/5 * * * *', '0 8-18/2 * * *', '1,15,30 * * * *']) {
      expect(isValidCron(expr)).toBe(true)
    }
    expect([...(parseCron('*/5 * * * *')?.minutes ?? [])]).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55])
  })

  it('operator normalizing arbitrary attachment names gets an idempotent value accepted by the gate', () => {
    // Given arbitrary names containing separators, spaces, control characters and long tails
    const nameArb = {
      generate(rng: Prng) {
        const prefix = rng.bool(0.3) ? 'dir/' : rng.bool(0.3) ? 'dir\\' : ''
        return prefix + randomText(rng, NAME_ALPHABET, 0, 320)
      },
    }
    const names: string[] = []
    const report = forAll(nameArb, (raw) => { names.push(raw) }, { seed: 0x1b002, runs: 250 })
    expect(report.passed).toBe(250)
    // When each name is canonicalized twice and placed on a file attachment record
    for (const raw of names) {
      const canonical = canonicalAttachmentName(raw)
      // Then the value is a fixed point and passes the Host gate
      expect(canonicalAttachmentName(canonical)).toBe(canonical)
      expect(canonical.trim()).toBe(canonical)
      expect(canonical.length).toBeLessThanOrEqual(255)
      expect(isTaskAttachment({
        kind: 'file',
        attachmentId: 'id1',
        name: canonical,
        bytes: 1,
        mediaType: 'text/plain',
        sha256: SHA,
      })).toBe(true)
    }
    expect(canonicalAttachmentName('a'.repeat(254) + ' b')).toBe('a'.repeat(254))
  })

  it('operator repairing arbitrary attachment records gets undefined or a record the gate accepts', () => {
    // Given arbitrary attachment candidate records, including overlong media types
    const candidateArb = {
      generate(rng: Prng) {
        const kind = rng.pick(['image', 'file'])
        const name = rng.bool(0.25) ? 'x'.repeat(254) + ' y' : randomText(rng, NAME_ALPHABET, 0, 300)
        const mediaType = rng.bool(0.2)
          ? 'text/' + 'a'.repeat(260)
          : rng.pick(['text/plain', 'image/png', 'application/json', 'TEXT/PLAIN', 'bad'])
        const base: Record<string, unknown> = {
          kind,
          attachmentId: rng.pick(['id1', 'bad/id', '']),
          name,
          bytes: rng.int(-1, 100),
          mediaType,
          sha256: rng.bool(0.8) ? SHA : 'zz',
        }
        if (kind === 'image') {
          base.width = rng.int(0, 10)
          base.height = rng.int(0, 10)
        }
        return base
      },
    }
    const cases: Array<Record<string, unknown>> = []
    const report = forAll(candidateArb, (value) => { cases.push(value) }, { seed: 0x1b003, runs: 300 })
    expect(report.passed).toBe(300)
    // When each record is repaired
    for (const candidate of cases) {
      const repaired = repairAttachment(candidate)
      // Then the result is either refused or accepted by the gate
      if (repaired !== undefined) {
        expect(isTaskAttachment(repaired)).toBe(true)
        expect(repaired.name).toBe(canonicalAttachmentName(repaired.name))
      }
    }
    expect(repairAttachment({
      kind: 'file',
      attachmentId: 'id1',
      name: 'a.txt',
      bytes: 1,
      mediaType: 'text/' + 'a'.repeat(260),
      sha256: SHA,
    })).toBeUndefined()
  })
})
