import { describe, expect, it } from 'vitest'
import { createPrng } from '../../../../shared/testing/pbt.ts'
import { coalesceLatest } from '../../src/core/coalesce.ts'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('coalesceLatest: deliver only the newest snapshot under pressure', () => {
  it('operator collapses snapshots pushed during an in-flight delivery into the single newest pending one', async () => {
    // Given a coalescer whose first delivery is blocked on a controlled gate
    const delivered: number[] = []
    const firstGate = deferred()
    const coalescer = coalesceLatest<number>((item) => {
      delivered.push(item)
      return item === 1 ? firstGate.promise : undefined
    })
    coalescer.push(1)
    await new Promise<void>(resolve => { queueMicrotask(resolve) })
    // When snapshots 2, 3 and 4 arrive before the first delivery settles
    coalescer.push(2)
    coalescer.push(3)
    coalescer.push(4)
    // Then only one delivery is in flight and one newest snapshot is pending
    expect(delivered).toEqual([1])
    expect(coalescer.pending).toBe(true)
    expect(coalescer.hasQueued).toBe(true)
    firstGate.resolve()
    await coalescer.flush()
    expect(delivered).toEqual([1, 4])
    expect(coalescer.pending).toBe(false)
  })

  it('operator merges synchronous pushes in one tick into one delivery of the last snapshot', async () => {
    // Given an idle coalescer with default microtask scheduling
    const delivered: string[] = []
    const coalescer = coalesceLatest<string>((item) => { delivered.push(item) })
    // When three snapshots are pushed in the same synchronous turn
    coalescer.push('snap-1')
    coalescer.push('snap-2')
    coalescer.push('snap-3')
    await coalescer.flush()
    // Then only the last snapshot is delivered
    expect(delivered).toEqual(['snap-3'])
  })

  it('operator stops future deliveries on dispose and settles flush callers', async () => {
    // Given an in-flight delivery and one queued snapshot
    const delivered: number[] = []
    const gate = deferred()
    const coalescer = coalesceLatest<number>((item) => {
      delivered.push(item)
      return gate.promise
    })
    coalescer.push(10)
    await new Promise<void>(resolve => { queueMicrotask(resolve) })
    coalescer.push(11)
    const flushed = coalescer.flush()
    // When disposed and then the in-flight gate opens
    coalescer.dispose()
    coalescer.push(12)
    gate.resolve()
    await flushed
    // Then the queued snapshot is never delivered
    expect(delivered).toEqual([10])
  })

  it('operator survives a throwing delivery and still delivers the newest pending snapshot', async () => {
    // Given a deliver callback that throws once
    const delivered: number[] = []
    const coalescer = coalesceLatest<number>((item) => {
      if (item === 1) throw new Error('boom')
      delivered.push(item)
    })
    // When a throwing snapshot and a newer snapshot arrive together
    coalescer.push(1)
    coalescer.push(2)
    await coalescer.flush()
    // Then coalescing already skipped 1 and 2 landed cleanly
    expect(delivered).toEqual([2])
  })

  it('operator never overlaps deliveries or delivers stale snapshots across random async bursts', async () => {
    // Given a fixed-seed PRNG generating 80 random push/pause scripts
    const rng = createPrng(0x51c0a1e5)
    for (let run = 0; run < 80; run += 1) {
      const delivered: number[] = []
      const pushed: number[] = []
      let inFlight = 0
      let maxInFlight = 0
      const coalescer = coalesceLatest<number>(async (item) => {
        inFlight += 1
        if (inFlight > maxInFlight) maxInFlight = inFlight
        delivered.push(item)
        await new Promise<void>(resolve => { setImmediate(resolve) })
        inFlight -= 1
      })
      // When random pushes interleave with asynchronous drain turns
      const steps = rng.int(8, 40)
      for (let step = 1; step <= steps; step += 1) {
        if (rng.bool(0.72)) {
          pushed.push(step)
          coalescer.push(step)
        } else {
          await new Promise<void>(resolve => { setImmediate(resolve) })
        }
      }
      await coalescer.flush()
      coalescer.dispose()
      // Then deliveries never overlap, form an ordered subsequence of pushes, and end at the latest pushed snapshot
      expect(maxInFlight).toBeLessThanOrEqual(1)
      expect(delivered.at(-1)).toBe(pushed.at(-1))
      for (let i = 1; i < delivered.length; i += 1) expect(delivered[i]).toBeGreaterThan(delivered[i - 1] ?? 0)
      for (const item of delivered) expect(pushed).toContain(item)
    }
  })
})
