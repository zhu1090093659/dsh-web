import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { planScreenshot, SCREENSHOT_MAX_OUTPUT_PIXELS, SCREENSHOT_MAX_SCALE } from '../src/core/screenshot.ts'
import { pushBounded } from '../src/core/tabs.ts'

describe('browser-view screenshot budget and bounded ring properties', () => {
  it('operator requesting a screenshot never receives a plan exceeding side, pixel or viewport bounds', () => {
    // Given arbitrary viewport dimensions, clips, scales and formats including invalid non-finite edges
    const arbReq = {
      generate(rng: Prng) {
        const badVp = rng.bool(0.2)
        const vw = badVp ? rng.pick([0, -100, Number.NaN, Infinity, -Infinity]) : rng.int(1, 4096)
        const vh = badVp ? rng.pick([0, -50, Number.NaN, Infinity]) : rng.int(1, 4096)
        const useClip = rng.bool(0.6)
        const clip = useClip
          ? {
              x: rng.int(-20, 2000),
              y: rng.int(-20, 2000),
              width: rng.int(-5, 3000),
              height: rng.int(-5, 3000),
            }
          : undefined
        const scale = rng.bool(0.7) ? rng.int(-1, SCREENSHOT_MAX_SCALE + 2) : undefined
        const format = rng.pick(['png', 'jpeg'] as const)
        return { viewport: { width: vw, height: vh }, request: { format, clip, scale } }
      },
    }
    // When planScreenshot evaluates the request
    const report = forAll(arbReq, ({ viewport, request }) => {
      let plan: ReturnType<typeof planScreenshot> | undefined
      let threw = false
      try {
        plan = planScreenshot(viewport, request, 80)
      } catch {
        threw = true
      }
      // Then any non-finite/non-positive viewport throws, and every accepted plan obeys all caps
      if (!Number.isFinite(viewport.width) || viewport.width < 1 || !Number.isFinite(viewport.height) || viewport.height < 1) {
        expect(threw).toBe(true)
        return
      }
      if (threw || plan === undefined) return
      expect(plan.params.captureBeyondViewport).toBe(false)
      expect(plan.scale).toBeGreaterThanOrEqual(1)
      expect(plan.scale).toBeLessThanOrEqual(SCREENSHOT_MAX_SCALE)
      const srcW = request.clip === undefined ? viewport.width : request.clip.width
      const srcH = request.clip === undefined ? viewport.height : request.clip.height
      expect(plan.width).toBe(srcW * plan.scale)
      expect(plan.height).toBe(srcH * plan.scale)
      expect(plan.width).toBeLessThanOrEqual(8192)
      expect(plan.height).toBeLessThanOrEqual(8192)
      expect(plan.width * plan.height).toBeLessThanOrEqual(SCREENSHOT_MAX_OUTPUT_PIXELS)
      if (request.clip !== undefined) {
        expect(request.clip.x + request.clip.width).toBeLessThanOrEqual(viewport.width)
        expect(request.clip.y + request.clip.height).toBeLessThanOrEqual(viewport.height)
      }
    }, { seed: 0xb70501, runs: 500 })
    expect(report.passed).toBe(500)
  })

  it('user pushing entries into pushBounded always retains at most floor(limit) newest items even for NaN or negative limits', () => {
    // Given random push sequences and valid or pathological ring limits
    const arbSeq = {
      generate(rng: Prng) {
        const limit = rng.bool(0.25) ? rng.pick([0, -1, -50, Number.NaN, Infinity, -Infinity]) : rng.int(1, 20)
        const count = rng.int(0, 45)
        const items = Array.from({ length: count }, (_, i) => i)
        return { limit, items }
      },
    }
    // When every item is appended via pushBounded
    const report = forAll(arbSeq, ({ limit, items }) => {
      const ring: number[] = []
      for (const item of items) pushBounded(ring, item, limit)
      const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
      // Then length never exceeds cap and contents equal the exact suffix of pushed items
      expect(ring.length).toBeLessThanOrEqual(cap)
      expect(ring).toEqual(cap === 0 ? [] : items.slice(-cap))
    }, { seed: 0xb70502, runs: 300 })
    expect(report.passed).toBe(300)
  })
})
