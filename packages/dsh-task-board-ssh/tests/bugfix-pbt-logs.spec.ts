import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { SshLogBuffer, visibleLogWindow } from '../src/client/ssh/log-buffer.ts'
import { byteLength, SshLogWindows, sliceFromByte, takeWithinBudget } from '../src/host/logs.ts'

const CODEPOINTS = [0x24, 0x41, 0x7a, 0x0a, 0x20, 0x00a2, 0x0416, 0x2500, 0x4e2d, 0x1f600, 0x10ffff]

function unicodeText(rng: Prng, min: number, max: number): string {
  const len = rng.int(min, max)
  let out = ''
  for (let i = 0; i < len; i += 1) out += String.fromCodePoint(rng.pick(CODEPOINTS))
  return out
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function boundariesOf(text: string): number[] {
  const boundaries = [0]
  for (const character of text) boundaries.push(boundaries[boundaries.length - 1]! + byteLength(character))
  return boundaries
}

function expectedLinesOf(text: string): string[] {
  if (text.length === 0) return []
  return text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
}

describe('task-board ssh log byte budgeting properties', () => {
  it('operator cutting arbitrary Unicode log text to a byte budget never splits a character and always keeps a prefix', () => {
    // Given arbitrary Unicode text and a byte budget between zero and just past its length
    const gen = {
      generate(rng: Prng) {
        const text = unicodeText(rng, 0, 40)
        const total = byteLength(text)
        return { text, total, budget: rng.int(0, Math.min(total + 6, 180)) }
      },
    }
    // When cutting the text with takeWithinBudget
    const report = forAll(gen, ({ text, total, budget }) => {
      const taken = takeWithinBudget(text, budget)
      // Then the cut is a whole-character prefix whose bytes fit and which is maximal for the budget
      expect(taken.bytes).toBeLessThanOrEqual(budget)
      expect(byteLength(taken.text)).toBe(taken.bytes)
      expect(text.startsWith(taken.text)).toBe(true)
      expect(hasLoneSurrogate(taken.text)).toBe(false)
      if (total <= budget) {
        expect(taken.text).toBe(text)
        expect(taken.bytes).toBe(total)
      } else {
        const remainder = text.slice(taken.text.length)
        expect(remainder.length).toBeGreaterThan(0)
        const next = String.fromCodePoint(remainder.codePointAt(0)!)
        expect(taken.bytes + byteLength(next)).toBeGreaterThan(budget)
      }
    }, { seed: 0x5c201, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator slicing arbitrary log text from a byte offset drops at most the offset and never cuts a character', () => {
    // Given arbitrary Unicode text and a byte offset from zero to past the end
    const gen = {
      generate(rng: Prng) {
        const text = unicodeText(rng, 0, 40)
        const total = byteLength(text)
        return { text, total, from: rng.int(0, total + 6) }
      },
    }
    // When slicing from the byte offset
    const report = forAll(gen, ({ text, total, from }) => {
      const result = sliceFromByte(text, from)
      const dropped = text.slice(0, text.length - result.length)
      const droppedBytes = byteLength(dropped)
      // Then the suffix drops no more bytes than requested, and the next character would exceed the offset
      expect(text.endsWith(result)).toBe(true)
      expect(droppedBytes).toBeLessThanOrEqual(from)
      expect(hasLoneSurrogate(result)).toBe(false)
      if (from <= 0) expect(result).toBe(text)
      if (from >= total) expect(result).toBe('')
      if (result.length > 0) {
        const first = String.fromCodePoint(result.codePointAt(0)!)
        expect(droppedBytes + byteLength(first)).toBeGreaterThan(from)
      }
    }, { seed: 0x5c202, runs: 350 })
    expect(report.passed).toBe(350)
  })

  it('operator polling arbitrary log chunks with duplicates sees every byte delivered once across windows and truncation', () => {
    // Given arbitrary Unicode text, a small per-card byte budget and a chunk plan
    const gen = {
      generate(rng: Prng) {
        const text = unicodeText(rng, 0, 90)
        const chunks = Array.from({ length: rng.int(1, 8) }, () => rng.int(1, 6))
        return { text, chunks, budget: rng.pick([256, 512, 1024]) }
      },
    }
    // When polling and publishing until the cursor reaches the end, with one duplicate push
    const report = forAll(gen, ({ text, chunks, budget }) => {
      const chars = Array.from(text)
      const boundaries = boundariesOf(text)
      const total = boundaries[boundaries.length - 1]!
      const boundaryIndex = new Map(boundaries.map((offset, index) => [offset, index]))
      const windows = new SshLogWindows(budget, 4096)
      windows.adopt('task-1', 'run-1', 0)
      const delivered: string[] = []
      let step = 0
      let duplicated = false
      while (true) {
        const cursor = windows.cursor('task-1', 'run-1') ?? 0
        if (cursor >= total) break
        const index = boundaryIndex.get(cursor)
        if (typeof index !== 'number') throw new Error(`cursor ${cursor} is not a character boundary`)
        const size = chunks[step % chunks.length]!
        step += 1
        const endIndex = Math.min(chars.length, index + size)
        const chunkText = chars.slice(index, endIndex).join('')
        windows.push('task-1', 'run-1', cursor, chunkText, total)
        if (!duplicated) {
          windows.push('task-1', 'run-1', cursor, chunkText, total)
          duplicated = true
        }
        const delivery = windows.take()
        for (const taskId of delivery.delivered) {
          const window = delivery.logs[taskId]!
          expect(byteLength(window.text)).toBe(window.endOffset - window.baseOffset)
          expect(hasLoneSurrogate(window.text)).toBe(false)
          delivered.push(window.text)
        }
        windows.markDelivered(delivery.delivered)
        if (step > 1000) throw new Error('log window model did not converge')
      }
      // Then the concatenated windows equal the input and replaying from zero delivers nothing new
      expect(delivered.join('')).toBe(text)
      expect(windows.pending()).toBe(0)
      windows.push('task-1', 'run-1', 0, text, total)
      expect(windows.take().delivered).toHaveLength(0)
    }, { seed: 0x5c203, runs: 200 })
    expect(report.passed).toBe(200)
  })
})

describe('task-board ssh client log buffer properties', () => {
  it('user appending arbitrary chunk frames sees exact lines, ignores duplicate frames and clears on a new run', () => {
    // Given arbitrary Unicode log text and a chunk plan over character boundaries
    const gen = {
      generate(rng: Prng) {
        const text = unicodeText(rng, 0, 60)
        const chunks = Array.from({ length: rng.int(1, 6) }, () => rng.int(1, 5))
        return { text, chunks }
      },
    }
    // When appending each chunk frame twice in order
    const report = forAll(gen, ({ text, chunks }) => {
      const chars = Array.from(text)
      const boundaries = boundariesOf(text)
      const buffer = new SshLogBuffer()
      let charIndex = 0
      let step = 0
      while (charIndex < chars.length) {
        const size = chunks[step % chunks.length]!
        step += 1
        const next = Math.min(chars.length, charIndex + size)
        const frame = {
          runId: 'run-1',
          baseOffset: boundaries[charIndex]!,
          endOffset: boundaries[next]!,
          text: chars.slice(charIndex, next).join(''),
        }
        expect(buffer.append(frame)).toBe(true)
        expect(buffer.append(frame)).toBe(false)
        charIndex = next
      }
      const snapshot = buffer.snapshot()
      // Then lines match the input byte for byte, offsets reach the end and a reset clears the buffer
      expect(buffer.toLines()).toEqual(expectedLinesOf(text))
      expect(snapshot.count).toBe(expectedLinesOf(text).length)
      expect(snapshot.end).toBe(boundaries[chars.length])
      expect(snapshot.start).toBe(0)
      expect(snapshot.truncated).toBe(false)
      buffer.reset('run-2')
      expect(buffer.count).toBe(0)
      expect(buffer.snapshot().end).toBe(0)
    }, { seed: 0x5c204, runs: 250 })
    expect(report.passed).toBe(250)
  })

  it('user receiving overlapping frames sees each byte kept once without losing earlier lines', () => {
    // Given arbitrary non-empty Unicode text and overlapping character windows
    const gen = {
      generate(rng: Prng) {
        const text = unicodeText(rng, 1, 50)
        const steps = Array.from({ length: rng.int(1, 5) }, () => rng.int(1, 4))
        const overlaps = Array.from({ length: rng.int(1, 5) }, () => rng.int(0, 2))
        return { text, steps, overlaps }
      },
    }
    // When appending windows whose starts overlap the already delivered prefix
    const report = forAll(gen, ({ text, steps, overlaps }) => {
      const chars = Array.from(text)
      const boundaries = boundariesOf(text)
      const buffer = new SshLogBuffer()
      let deliveredChars = 0
      let step = 0
      while (deliveredChars < chars.length) {
        const overlap = overlaps[step % overlaps.length]!
        const advance = steps[step % steps.length]!
        step += 1
        const start = Math.max(0, deliveredChars - overlap)
        const end = Math.min(chars.length, deliveredChars + advance)
        const frame = {
          runId: 'run-1',
          baseOffset: boundaries[start]!,
          endOffset: boundaries[end]!,
          text: chars.slice(start, end).join(''),
        }
        expect(buffer.append(frame)).toBe(true)
        deliveredChars = end
        if (step > 500) throw new Error('overlap model did not converge')
      }
      // Then overlapping bytes are trimmed and the full text is shown exactly once
      expect(buffer.toLines()).toEqual(expectedLinesOf(text))
      expect(buffer.snapshot().end).toBe(boundaries[chars.length])
      expect(buffer.snapshot().truncated).toBe(false)
    }, { seed: 0x5c205, runs: 200 })
    expect(report.passed).toBe(200)
  })

  it('user scrolling an arbitrary log sees a bounded mounted window that still reaches the last row', () => {
    // Given arbitrary log lengths, scroll positions and viewport dimensions
    const gen = {
      generate(rng: Prng) {
        const total = rng.int(0, 50_000)
        return {
          total,
          scrollTop: rng.int(-500, total * 30 + 500),
          height: rng.int(-10, 1200),
          rowHeight: rng.pick([-5, 0, 7, 18, 24]),
          overscan: rng.int(-2, 10),
        }
      },
    }
    // When computing the mounted row window
    const report = forAll(gen, ({ total, scrollTop, height, rowHeight, overscan }) => {
      const window = visibleLogWindow(total, { scrollTop, height, rowHeight, overscan })
      const effectiveRow = rowHeight > 0 ? rowHeight : 1
      const effectiveOverscan = overscan > 0 ? overscan : 0
      const totalHeight = total * effectiveRow
      const maxScroll = Math.max(0, totalHeight - Math.max(0, height))
      const clampedScroll = Math.min(Math.max(0, scrollTop), maxScroll)
      const first = Math.floor(clampedScroll / effectiveRow)
      const visible = Math.max(1, Math.ceil(Math.max(0, height) / effectiveRow))
      // Then the window stays bounded, aligns to row math and exposes the final row at maximum scroll
      expect(window.total).toBe(total)
      expect(window.totalHeight).toBe(totalHeight)
      expect(window.start).toBeGreaterThanOrEqual(0)
      expect(window.end).toBeGreaterThanOrEqual(window.start)
      expect(window.end).toBeLessThanOrEqual(total)
      expect(window.offsetY).toBe(window.start * effectiveRow)
      expect(window.end - window.start).toBeLessThanOrEqual(visible + 2 * effectiveOverscan)
      if (total === 0) {
        expect(window.start).toBe(0)
        expect(window.end).toBe(0)
      } else {
        expect(window.start).toBeLessThanOrEqual(Math.min(total - 1, first))
        expect(window.end).toBeGreaterThanOrEqual(Math.min(total, first + 1))
        if (clampedScroll === maxScroll) expect(window.end).toBe(total)
      }
    }, { seed: 0x5c206, runs: 400 })
    expect(report.passed).toBe(400)
  })
})