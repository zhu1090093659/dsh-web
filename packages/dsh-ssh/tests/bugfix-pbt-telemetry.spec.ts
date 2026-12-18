// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { reportDailyHeartbeat, TELEMETRY_OPT_OUT_KEY, type TelemetryItem } from '../src/client/telemetry.ts'

const VISITOR_KEY = 'dsh-web-ui-telemetry-visitor'
const DAY_KEY_PREFIX = 'dsh-web-ui-telemetry-day:'

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    clear() { values.clear() },
    getItem(key: string) { return values.has(key) ? values.get(key)! : null },
    key(index: number) { return [...values.keys()][index] ?? null },
    removeItem(key: string) { values.delete(key) },
    setItem(key: string, value: string) { values.set(key, String(value)) },
  }
}

const storage = memoryStorage()
const navigatorStub: { webdriver?: boolean; doNotTrack?: string } = {}
const originalFetch = globalThis.fetch
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigatorStub })

function setWebdriver(value: boolean | undefined): void {
  navigatorStub.webdriver = value
}

describe('ssh telemetry automation guard properties', () => {
  it('user on an automated browser is not counted because no visitor id or daily marker is minted', () => {
    // Given arbitrary heartbeat items, empty storage and navigator.webdriver set
    const gen = {
      generate(rng: Prng): TelemetryItem[] {
        const count = rng.int(1, 4)
        return Array.from({ length: count }, () => ({
          name: `pkg-${rng.int(0, 9)}`,
          version: rng.pick([undefined, '1.0.0']),
          channel: rng.pick([undefined, 'npm', 'market'] as const),
        }))
      },
    }
    setWebdriver(true)
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch
    try {
      // When reporting the daily heartbeat
      const report = forAll(gen, (items) => {
        storage.clear()
        reportDailyHeartbeat(items)
        // Then telemetry exits before touching storage or minting an identity
        expect(storage.getItem(VISITOR_KEY)).toBeNull()
        expect(storage.getItem(TELEMETRY_OPT_OUT_KEY)).toBeNull()
        const today = new Date().toISOString().slice(0, 10)
        expect(storage.getItem(DAY_KEY_PREFIX + today)).toBeNull()
      }, { seed: 0x5b501, runs: 60 })
      expect(report.passed).toBe(60)
    } finally {
      setWebdriver(undefined)
      globalThis.fetch = originalFetch
    }
  })

  it('user on a normal browser still mints a visitor id and keeps the daily marker until the send is accepted', async () => {
    // Given a non-automated browser, empty storage and a failing telemetry endpoint
    storage.clear()
    setWebdriver(false)
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch
    try {
      // When reporting one heartbeat
      reportDailyHeartbeat([{ name: 'dsh-ssh', version: '1.0.0' }])
      await Promise.resolve()
      const today = new Date().toISOString().slice(0, 10)
      // Then an identity exists but the rejected send leaves no daily marker
      expect(storage.getItem(VISITOR_KEY)).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
      expect(storage.getItem(DAY_KEY_PREFIX + today)).toBeNull()
    } finally {
      setWebdriver(undefined)
      globalThis.fetch = originalFetch
    }
  })
})