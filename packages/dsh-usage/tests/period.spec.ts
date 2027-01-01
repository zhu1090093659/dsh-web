import { afterEach, describe, expect, it, vi } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import {
  cacheHitRate,
  calendarDateKeys,
  clampDateKeyRange,
  collectModelBreakdown,
  isValidWindowRange,
  mergeDayViews,
  MAX_WINDOW_DAYS,
  parseAutoRefreshSec,
  parseBreakdownSort,
  parseQuotaLayoutMode,
  parseQuotaShareMode,
  parseStoredPeriodSelection,
  planPace,
  planWindowDurationMs,
  planWindowElapsedPercent,
  resetCountdown,
  resolvePeriodRange,
  serializePeriodSelection,
  shiftDateKey,
  sortProvidersForBreakdown,
  USAGE_AUTO_REFRESH_KEY,
  USAGE_BREAKDOWN_SORT_KEY,
  USAGE_PERIOD_STORAGE_KEY,
  USAGE_QUOTA_LAYOUT_KEY,
  USAGE_QUOTA_MODE_KEY,
  type BreakdownSort,
  type PeriodSelection,
} from '../src/core/period.ts'
import { SUMMARY_MODEL_CAP, totalTokens } from '../src/core/ledger.ts'
import { emptyTotals, type PlanWindowView, type UsageDayView, type UsageOverviewView, type UsageProviderSummary, type UsageTokenTotals, type UsageWindowView } from '../src/core/types.ts'
import { apply as applyClient, type UsageSectionFace } from '../src/client/index.ts'

const TODAY = '2026-08-29'
const NOW_MS = Date.parse('2026-08-29T12:00:00.000Z')
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

function totalsOf(partial: Partial<UsageTokenTotals> = {}): UsageTokenTotals {
  return { ...emptyTotals(), ...partial }
}

function providerOf(provider: string, totals: Partial<UsageTokenTotals>, models: Array<{ model: string; totals: Partial<UsageTokenTotals> }> = []): UsageProviderSummary {
  return {
    provider,
    totals: totalsOf(totals),
    models: models.map((row) => ({ model: row.model, totals: totalsOf(row.totals) })),
  }
}

describe('period date range and storage helpers', () => {
  it('user shifting calendar keys across leap days and month boundaries stays on exact local dates', () => {
    // Given fixed calendar anchors around leap day and year rollover
    const anchors = ['2024-02-28', '2025-12-31', '2026-03-08']
    // When shifting by whole days and building closed-interval lists
    const shifted = anchors.map((key) => shiftDateKey(key, 1))
    const listed = calendarDateKeys('2026-08-27', '2026-08-31', 3)
    // Then noon-anchored arithmetic crosses boundaries without skipping or repeating days and respects the cap
    expect(shifted).toEqual(['2024-02-29', '2026-01-01', '2026-03-09'])
    expect(calendarDateKeys('2026-08-27', '2026-08-29')).toEqual(['2026-08-27', '2026-08-28', '2026-08-29'])
    expect(listed).toEqual(['2026-08-27', '2026-08-28', '2026-08-29'])
    expect(calendarDateKeys('2026-08-29', '2026-08-27')).toEqual([])
    expect(calendarDateKeys('2026-02-30', '2026-03-02')).toEqual([])
  })

  it('user validating and clamping a window range never exceeds today or the maximum span', () => {
    // Given valid, reversed, impossible and future-dated ranges
    const clampedFuture = clampDateKeyRange('2026-08-01', '2026-09-10', TODAY)
    const clampedSpan = clampDateKeyRange('2026-07-01', TODAY, TODAY, 7)
    const clampedFutureStart = clampDateKeyRange('2026-09-01', '2026-09-10', TODAY)
    const invalid = clampDateKeyRange('2026-02-30', '2026-03-02', TODAY)
    // When checking validity and clamping bounds
    // Then only real non-reversed dates pass and clamped ranges stay inside [today - maxDays + 1, today]
    expect(isValidWindowRange('2026-08-01', TODAY)).toBe(true)
    expect(isValidWindowRange('2026-08-30', TODAY)).toBe(false)
    expect(isValidWindowRange('2026-02-30', '2026-03-01')).toBe(false)
    expect(clampedFuture).toEqual({ from: '2026-08-01', to: TODAY })
    expect(clampedSpan).toEqual({ from: '2026-08-23', to: TODAY })
    expect(clampedFutureStart).toEqual({ from: TODAY, to: TODAY })
    expect(invalid).toEqual({ from: TODAY, to: TODAY })
  })

  it('user resolving period presets and custom ranges receives deterministic calendar windows', () => {
    // Given fixed today, available first day, and preset or custom selections
    const longAgo = '2020-01-01'
    // When resolving each preset and custom range
    // Then each selection maps to the documented window clamped to MAX_WINDOW_DAYS
    expect(resolvePeriodRange({ kind: 'preset', preset: 'today' }, TODAY)).toEqual({ from: TODAY, to: TODAY })
    expect(resolvePeriodRange({ kind: 'preset', preset: '7d' }, TODAY)).toEqual({ from: '2026-08-23', to: TODAY })
    expect(resolvePeriodRange({ kind: 'preset', preset: '30d' }, TODAY)).toEqual({ from: '2026-07-31', to: TODAY })
    expect(resolvePeriodRange({ kind: 'preset', preset: 'all' }, TODAY, '2026-08-01')).toEqual({ from: '2026-08-01', to: TODAY })
    expect(resolvePeriodRange({ kind: 'preset', preset: 'all' }, TODAY, '2026-12-31')).toEqual({ from: TODAY, to: TODAY })
    expect(resolvePeriodRange({ kind: 'preset', preset: 'all' }, TODAY, longAgo)).toEqual({ from: shiftDateKey(TODAY, -(MAX_WINDOW_DAYS - 1)), to: TODAY })
    expect(resolvePeriodRange({ kind: 'preset', preset: 'all' }, TODAY)).toEqual({ from: TODAY, to: TODAY })
    expect(resolvePeriodRange({ kind: 'range', from: '2026-08-01', to: '2026-09-30' }, TODAY)).toEqual({ from: '2026-08-01', to: TODAY })
  })

  it('user persisted period selection round-trips and malformed storage falls back to today without throwing', () => {
    // Given valid selections and hostile localStorage payloads
    const rangeSelection: PeriodSelection = { kind: 'range', from: '2026-08-20', to: '2026-08-25' }
    const broken: Array<string | null> = [null, '', '{', 'null', '[]', '42', '"today"', '{"kind":"preset","preset":"90d"}', '{"kind":"range","from":"2026-08-29","to":"2026-08-28"}', '{"kind":"range","from":"2026-02-30","to":"2026-03-01"}']
    // When serializing and parsing stored payloads
    // Then valid selections round-trip and every broken payload falls back to the today preset
    expect(parseStoredPeriodSelection(serializePeriodSelection({ kind: 'preset', preset: '30d' }))).toEqual({ kind: 'preset', preset: '30d' })
    expect(parseStoredPeriodSelection(serializePeriodSelection(rangeSelection))).toEqual(rangeSelection)
    for (const raw of broken) {
      expect(parseStoredPeriodSelection(raw)).toEqual({ kind: 'preset', preset: 'today' })
    }
    expect(USAGE_PERIOD_STORAGE_KEY).toBe('dsh-usage.period')
    expect(USAGE_QUOTA_MODE_KEY).toBe('dsh-usage.quota.mode')
    expect(USAGE_QUOTA_LAYOUT_KEY).toBe('dsh-usage.quota.layout')
    expect(USAGE_BREAKDOWN_SORT_KEY).toBe('dsh-usage.breakdown.sort')
    expect(USAGE_AUTO_REFRESH_KEY).toBe('dsh-usage.overview.autoRefresh')
  })

  it('user stored display preferences parse only documented enum values', () => {
    // Given valid and out-of-band stored strings
    // When parsing each preference
    // Then only listed values are accepted and defaults are used otherwise
    expect(parseQuotaShareMode('remaining')).toBe('remaining')
    expect(parseQuotaShareMode('used')).toBe('used')
    expect(parseQuotaShareMode(null)).toBe('used')
    expect(parseQuotaLayoutMode('table')).toBe('table')
    expect(parseQuotaLayoutMode('grid')).toBe('cards')
    expect(parseBreakdownSort('calls')).toBe('calls')
    expect(parseBreakdownSort('cost')).toBe('cost')
    expect(parseBreakdownSort('name')).toBe('tokens')
    expect(parseAutoRefreshSec('0')).toBe(0)
    expect(parseAutoRefreshSec('30')).toBe(30)
    expect(parseAutoRefreshSec('60')).toBe(60)
    expect(parseAutoRefreshSec('300')).toBe(300)
    expect(parseAutoRefreshSec('')).toBe(60)
    expect(parseAutoRefreshSec('45')).toBe(60)
    expect(parseAutoRefreshSec(' 30 ')).toBe(60)
    expect(parseAutoRefreshSec(null)).toBe(60)
  })
})

describe('usage quota pace countdown and breakdown helpers', () => {
  it('user cache hit rate only reports a ratio when cache reads and prompt tokens are positive', () => {
    // Given token buckets with and without cache reads
    // When computing cache hit rates
    // Then prompt combines uncached input plus cache reads and writes without dividing by zero
    expect(cacheHitRate({ inputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 100 })).toBeCloseTo(1 / 3)
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 50 })).toBe(0.5)
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 0 })).toBe(1)
    expect(cacheHitRate({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 50 })).toBeUndefined()
    expect(cacheHitRate({ inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeUndefined()
  })

  it('user plan window durations resolve known windows and reject unknown or oversized durations', () => {
    // Given fixed PlanWindowView keys and reset timestamps
    const march: PlanWindowView = { key: 'month', resetsAt: '2026-03-15T12:00:00' }
    const feb: PlanWindowView = { key: 'monthCode', resetsAt: '2024-02-10T12:00:00' }
    // When reading window durations in milliseconds
    // Then fixed, calendar-month and N_hour/N_day windows resolve and w-* or oversized keys stay undefined
    expect(planWindowDurationMs({ key: '5h' })).toBe(5 * HOUR_MS)
    expect(planWindowDurationMs({ key: 'week' })).toBe(7 * DAY_MS)
    expect(planWindowDurationMs(march)).toBe(31 * DAY_MS)
    expect(planWindowDurationMs(feb)).toBe(29 * DAY_MS)
    expect(planWindowDurationMs({ key: 'month' })).toBeUndefined()
    expect(planWindowDurationMs({ key: 'month', resetsAt: 'not-a-date' })).toBeUndefined()
    expect(planWindowDurationMs({ key: '3_hour' })).toBe(3 * HOUR_MS)
    expect(planWindowDurationMs({ key: '14_day' })).toBe(14 * DAY_MS)
    expect(planWindowDurationMs({ key: '400_day' })).toBe(400 * DAY_MS)
    expect(planWindowDurationMs({ key: '401_day' })).toBeUndefined()
    expect(planWindowDurationMs({ key: '0_hour' })).toBeUndefined()
    expect(planWindowDurationMs({ key: 'w-123' })).toBeUndefined()
    expect(planWindowDurationMs({ key: 'window' })).toBeUndefined()
  })

  it('user plan elapsed percent only reports progress strictly inside a known window', () => {
    // Given a five-hour window from 12:00Z to 17:00Z
    const window: PlanWindowView = { key: '5h', resetsAt: '2026-08-29T17:00:00.000Z' }
    // When sampling elapsed percent at and around the window boundaries
    // Then only instants strictly inside the window yield a 0..100 percentage
    expect(planWindowElapsedPercent(window, Date.parse('2026-08-29T14:30:00.000Z'))).toBe(50)
    expect(planWindowElapsedPercent(window, Date.parse('2026-08-29T12:00:00.000Z'))).toBeUndefined()
    expect(planWindowElapsedPercent(window, Date.parse('2026-08-29T17:00:00.000Z'))).toBeUndefined()
    expect(planWindowElapsedPercent(window, Date.parse('2026-08-29T18:00:00.000Z'))).toBeUndefined()
    expect(planWindowElapsedPercent({ key: 'window', resetsAt: window.resetsAt }, NOW_MS)).toBeUndefined()
  })

  it('user plan pace compares used quota with elapsed time as used minus elapsed', () => {
    // Given a five-hour window half elapsed at 14:30Z with varied used percents
    const end = '2026-08-29T17:00:00.000Z'
    const at = Date.parse('2026-08-29T14:30:00.000Z')
    // When computing pace points
    // Then positive points mean ahead of even usage and negative points mean behind, independent of display mode
    expect(planPace({ key: '5h', percent: 60, resetsAt: end }, at)).toEqual({ deltaPoints: 10, points: 10, over: true, under: false })
    const under = planPace({ key: '5h', percent: 40.2, resetsAt: end }, at)
    expect(under?.deltaPoints).toBeCloseTo(-9.8)
    expect(under?.points).toBe(-10)
    expect(under).toMatchObject({ over: false, under: true })
    expect(planPace({ key: '5h', percent: 50, resetsAt: end }, at)).toEqual({ deltaPoints: 0, points: 0, over: false, under: false })
    expect(planPace({ key: '5h', percent: 150, resetsAt: end }, at)).toEqual({ deltaPoints: 50, points: 50, over: true, under: false })
    expect(planPace({ key: '5h', percent: Number.NaN, resetsAt: end }, at)).toBeUndefined()
    expect(planPace({ key: '5h', resetsAt: end }, at)).toBeUndefined()
    expect(planPace({ key: '5h', percent: 50, resetsAt: end }, NOW_MS + 10 * DAY_MS)).toBeUndefined()
  })

  it('user reset countdown picks whole days hours minutes or due without zero-minute counts', () => {
    // Given fixed reset timestamps relative to NOW_MS
    const iso = (offsetMs: number) => new Date(NOW_MS + offsetMs).toISOString()
    // When computing reset countdowns
    // Then each interval maps to the documented unit and rounding rule
    expect(resetCountdown({ key: '5h' }, NOW_MS)).toBeUndefined()
    expect(resetCountdown({ key: '5h', resetsAt: 'invalid' }, NOW_MS)).toBeUndefined()
    expect(resetCountdown({ key: '5h', resetsAt: iso(-1) }, NOW_MS)).toEqual({ unit: 'due', value: 0 })
    expect(resetCountdown({ key: '5h', resetsAt: iso(2.5 * DAY_MS) }, NOW_MS)).toEqual({ unit: 'days', value: 2 })
    expect(resetCountdown({ key: '5h', resetsAt: iso(DAY_MS) }, NOW_MS)).toEqual({ unit: 'days', value: 1 })
    expect(resetCountdown({ key: '5h', resetsAt: iso(3.2 * HOUR_MS) }, NOW_MS)).toEqual({ unit: 'hours', value: 3 })
    expect(resetCountdown({ key: '5h', resetsAt: iso(30_000) }, NOW_MS)).toEqual({ unit: 'minutes', value: 1 })
    expect(resetCountdown({ key: '5h', resetsAt: iso(HOUR_MS - 20_000) }, NOW_MS)).toEqual({ unit: 'hours', value: 1 })
  })

  it('user breakdown sorting and model merging never mutate inputs and aggregate across providers', () => {
    // Given two providers sharing one model with known token, call and cost totals
    const p1 = providerOf('b-provider', { inputTokens: 100, calls: 5, cost: 2 }, [{ model: 'm-shared', totals: { inputTokens: 80, calls: 3 } }, { model: 'm-p1', totals: { inputTokens: 20, calls: 2 } }])
    const p2 = providerOf('a-provider', { inputTokens: 150, outputTokens: 50, cacheReadTokens: 100, reasoningTokens: 40, calls: 2, cost: 1 }, [{ model: 'm-shared', totals: { inputTokens: 150, cacheReadTokens: 100, outputTokens: 50, reasoningTokens: 40, calls: 2, cost: 1 } }])
    const providers = [p1, p2]
    const before = JSON.parse(JSON.stringify(providers)) as unknown
    // When sorting providers and merging models under each sort key
    const byTokens = sortProvidersForBreakdown(providers, 'tokens')
    const byCalls = sortProvidersForBreakdown(providers, 'calls')
    const byCost = sortProvidersForBreakdown(providers, 'cost')
    const mergedByTokens = collectModelBreakdown(providers, 'tokens')
    const mergedByCost = collectModelBreakdown(providers, 'cost')
    // Then providers and models sort descending by the chosen metric and source objects remain untouched
    expect(byTokens.map((p) => p.provider)).toEqual(['a-provider', 'b-provider'])
    expect(byCalls.map((p) => p.provider)).toEqual(['b-provider', 'a-provider'])
    expect(byCost.map((p) => p.provider)).toEqual(['b-provider', 'a-provider'])
    expect(totalTokens(p2.totals)).toBe(300)
    expect(mergedByTokens.map((row) => row.model)).toEqual(['m-shared', 'm-p1'])
    expect(mergedByTokens[0]?.providerIds).toEqual(['a-provider', 'b-provider'])
    expect(mergedByTokens[0]?.totals.inputTokens).toBe(230)
    expect(mergedByTokens[0]?.totals.reasoningTokens).toBe(40)
    expect(mergedByCost.map((row) => row.model)).toEqual(['m-shared', 'm-p1'])
    expect(providers).toEqual(before)
  })

  it('user stable sorting keeps original relative order when metric values tie', () => {
    // Given providers and models with identical metric values
    const providers = [providerOf('first', { calls: 4 }), providerOf('second', { calls: 4 }), providerOf('third', { calls: 1 })]
    const sorts: BreakdownSort[] = ['tokens', 'calls', 'cost']
    // When sorting providers with tied metrics
    const sorted = sorts.map((sort) => sortProvidersForBreakdown(providers, sort).map((p) => p.provider))
    // Then tied entries keep their input order without mutating the source array
    expect(sorted[0]).toEqual(['first', 'second', 'third'])
    expect(sorted[1]).toEqual(['first', 'second', 'third'])
    expect(sorted[2]).toEqual(['first', 'second', 'third'])
    expect(providers.map((p) => p.provider)).toEqual(['first', 'second', 'third'])
  })

  it('user clamped windows satisfy ordering and maximum-day invariants for arbitrary valid date inputs', () => {
    // Given deterministic random offsets around a fixed today key
    const arb = {
      generate(rng: Prng) {
        const a = rng.int(-600, 40)
        const b = rng.int(-600, 40)
        return { from: shiftDateKey(TODAY, Math.min(a, b)), to: shiftDateKey(TODAY, Math.max(a, b)), maxDays: rng.int(1, 450), today: shiftDateKey(TODAY, rng.int(-5, 5)) }
      },
    }
    // When clamping arbitrary ranges
    const report = forAll(arb, ({ from, to, maxDays, today }) => {
      const out = clampDateKeyRange(from, to, today, maxDays)
      // Then output is valid, never past today and spans at most maxDays calendar days
      expect(isValidWindowRange(out.from, out.to)).toBe(true)
      expect(out.to <= today).toBe(true)
      const days = calendarDateKeys(out.from, out.to, 1000)
      expect(days.length).toBeGreaterThanOrEqual(1)
      expect(days.length).toBeLessThanOrEqual(maxDays)
    }, { seed: 0x0b1d01, runs: 400 })
    expect(report.passed).toBe(400)
  })

  it('user stored period parser never throws or returns invalid selections for arbitrary strings', () => {
    // Given an arbitrary generator mixing punctuation, digits and JSON fragments
    const alphabet = "{}[]\"',:0123456789todayrpgknd-_ .\\"
    const arb = {
      generate(rng: Prng) {
        let text = ''
        const length = rng.int(0, 40)
        for (let i = 0; i < length; i += 1) text += alphabet[rng.int(0, alphabet.length - 1)]
        return rng.bool(0.2) ? JSON.stringify(text) : text
      },
    }
    // When parsing arbitrary strings
    const report = forAll(arb, (raw) => {
      const parsed = parseStoredPeriodSelection(raw)
      // Then the result is always a structurally valid selection
      if (parsed.kind === 'preset') expect(['today', '7d', '30d', 'all']).toContain(parsed.preset)
      else expect(isValidWindowRange(parsed.from, parsed.to)).toBe(true)
    }, { seed: 0x0b1d02, runs: 500 })
    expect(report.passed).toBe(500)
  })
})

type ClientFace = UsageSectionFace & {
  loadWindow: (range: { from: string; to: string }, signal?: AbortSignal) => Promise<UsageWindowView>
  refreshAsync: () => Promise<void>
}

function clientOverview(partial: Partial<UsageOverviewView['usage']> = {}, providers: UsageOverviewView['providers'] = []): UsageOverviewView {
  return {
    updatedAt: NOW_MS,
    providers,
    current: { source: 'default' },
    usage: {
      today: { date: TODAY, totals: emptyTotals(), providers: [] },
      days: [],
      ...partial,
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function mountClientFace(): { face: ClientFace; dispose: () => void } {
  const disposers: Array<() => void> = []
  let captured: ClientFace | undefined
  const form = {
    getSnapshot: () => ({ status: 'ready', value: {}, base: undefined, user: undefined, revision: 1, writable: false }),
    subscribe: () => () => {},
    set: async () => false,
    unset: async () => false,
    mutate: async () => false,
  }
  const clientCtx = {
    effect: (fn: () => unknown) => {
      const result = fn()
      if (typeof result === 'function') disposers.push(result as () => void)
      return result
    },
    get: (name: string) => {
      if (name === 'webUiSettings') return { bind: () => form }
      if (name === 'webUiExtensions') {
        return {
          sectionId: 'web-ui-plugins',
          label: () => 'Plugins',
          registerPage: (page: { inject(): unknown }) => {
            captured = page.inject() as ClientFace
            return () => {}
          },
          open: () => true,
        }
      }
      return undefined
    },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => key,
      subscribe: () => () => {},
    },
    slots: {
      inject: (_key: string, callback: () => () => void) => {
        const dispose = callback()
        let stopped = false
        const onceDispose = (): void => {
          if (stopped) return
          stopped = true
          dispose()
        }
        disposers.push(onceDispose)
        return onceDispose
      },
      register: () => () => {},
      entries: () => [],
    },
  }
  const footPlaceholder = document.createElement('div')
  footPlaceholder.setAttribute('data-dsh-usage-foot-card', '')
  document.body.append(footPlaceholder)
  applyClient(clientCtx as never)
  if (captured === undefined) throw new Error('client face was not registered')
  const face = captured
  return {
    face,
    dispose: () => {
      while (disposers.length > 0) disposers.pop()!()
      footPlaceholder.remove()
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.querySelectorAll('[data-dsh-usage-foot-card]').forEach((node) => node.remove())
})

describe('mergeDayViews aggregation', () => {
  it('user merging day views sums providers and models without mutating inputs and caps models deterministically', () => {
    // Given two day views sharing a provider and model with extra model keys beyond the cap
    const sharedModels = Array.from({ length: SUMMARY_MODEL_CAP + 2 }, (_, i) => ({ model: 'm-' + i, totals: totalsOf({ inputTokens: i + 1, calls: 1 }) }))
    const d1: UsageDayView = { date: '2026-08-27', totals: totalsOf({ inputTokens: 10, calls: 1 }), providers: [{ provider: 'p1', totals: totalsOf({ inputTokens: 10, calls: 1 }), models: sharedModels }] }
    const d2: UsageDayView = { date: '2026-08-28', totals: totalsOf({ inputTokens: 30, calls: 3 }), providers: [
      { provider: 'p2', totals: totalsOf({ inputTokens: 20, calls: 2 }), models: [{ model: 'm-0', totals: totalsOf({ inputTokens: 20, calls: 2 }) }] },
      { provider: 'p1', totals: totalsOf({ inputTokens: 10, calls: 1 }), models: [{ model: 'm-0', totals: totalsOf({ inputTokens: 10, calls: 1 }) }] },
    ] }
    const before = JSON.stringify([d1, d2])
    // When merging the two day views
    const merged = mergeDayViews([d1, d2])
    // Then totals sum all fields, providers sort by token volume and m-0 sums across days without mutating fixtures
    expect(merged.totals).toEqual(totalsOf({ inputTokens: 40, calls: 4 }))
    expect(merged.providers.map((p) => p.provider)).toEqual(['p1', 'p2'])
    expect(merged.providers[0]?.totals.inputTokens).toBe(20)
    expect(merged.providers[0]?.models).toHaveLength(SUMMARY_MODEL_CAP)
    expect(merged.providers[0]?.models.find((m) => m.model === 'm-0')?.totals.inputTokens).toBe(11)
    expect(merged.providers[1]?.models[0]?.model).toBe('m-0')
    expect(merged.providers[1]?.models[0]?.totals.inputTokens).toBe(20)
    expect(JSON.stringify([d1, d2])).toBe(before)
  })
})

describe('client overview window loading and async refresh', () => {
  it('user loadWindow returns server usage.window directly without extra day or Kimi status requests', async () => {
    // Given an upgraded host answering overview?from&to with a populated usage.window
    const window: UsageWindowView = { from: '2026-08-27', to: '2026-08-29', totals: totalsOf({ inputTokens: 42, calls: 2 }), providers: [], daily: [{ date: '2026-08-27', totals: totalsOf({ inputTokens: 42, calls: 2 }) }] }
    const snapshot = clientOverview({ window }, [{ provider: 'kimi-code', displayName: 'Kimi', credential: 'oauth', supported: true }])
    const urls: string[] = []
    let requestSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      if (url === 'api/dsh-usage/overview') return jsonResponse(clientOverview())
      requestSignal = init?.signal ?? undefined
      return jsonResponse(snapshot)
    }))
    const mounted = mountClientFace()
    const controller = new AbortController()
    try {
      await vi.waitFor(() => { expect(mounted.face.store.getSnapshot().status).toBe('ready') })
      urls.length = 0
      // When loadWindow is called with an AbortSignal
      const result = await mounted.face.loadWindow({ from: '2026-08-27', to: '2026-08-29' }, controller.signal)
      controller.abort()
      // Then it returns the server window directly and links caller cancellation to the request signal
      expect(result).toEqual(window)
      expect(urls).toEqual(['api/dsh-usage/overview?from=2026-08-27&to=2026-08-29'])
      expect(requestSignal?.aborted).toBe(true)
    } finally {
      mounted.dispose()
    }
  })

  it('user loadWindow on a legacy host merges exact per-day providers with zero-filled missing days and caches past days', async () => {
    // Given a legacy overview without usage.window whose today totals are provided live and past days via /day
    const todayTotals = totalsOf({ inputTokens: 50, outputTokens: 10, calls: 5, cost: 0.25 })
    const firstDayTotals = totalsOf({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, reasoningTokens: 5, calls: 2, cost: 0.5 })
    const todayProvider = providerOf('today-p', todayTotals, [{ model: 'm-today', totals: todayTotals }])
    const firstProvider = providerOf('p-27', firstDayTotals, [{ model: 'm-a', totals: firstDayTotals }])
    const snapshot = clientOverview({ today: { date: TODAY, totals: todayTotals, providers: [todayProvider] } })
    const dayMap: Record<string, UsageDayView> = {
      '2026-08-27': { date: '2026-08-27', totals: firstDayTotals, providers: [firstProvider] },
      '2026-08-28': { date: '2026-08-28', totals: emptyTotals(), providers: [] },
    }
    const dayUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('api/dsh-usage/day')) {
        dayUrls.push(url)
        const date = new URL(url, 'http://127.0.0.1').searchParams.get('date') ?? ''
        return jsonResponse({ ok: true, day: dayMap[date] ?? { date, totals: emptyTotals(), providers: [] } })
      }
      return jsonResponse(snapshot)
    }))
    const mounted = mountClientFace()
    try {
      // When loading a gap range and today separately and then repeating the gap range
      const gap = await mounted.face.loadWindow({ from: '2026-08-27', to: TODAY })
      const todayOnly = await mounted.face.loadWindow({ from: TODAY, to: TODAY })
      const again = await mounted.face.loadWindow({ from: '2026-08-27', to: TODAY })
      // Then daily and providers match exact per-day sums, zero-fill blank days, never fetch today via /day, and reuse cached past days
      expect(gap.daily.map((row) => row.date)).toEqual(['2026-08-27', '2026-08-28', TODAY])
      expect(gap.daily[1]?.totals).toEqual(emptyTotals())
      expect(gap.totals).toEqual(totalsOf({ inputTokens: 150, outputTokens: 30, cacheReadTokens: 30, reasoningTokens: 5, calls: 7, cost: 0.75 }))
      expect(gap.providers.map((row) => row.provider)).toEqual(['p-27', 'today-p'])
      expect(gap.providers[0]?.models[0]?.model).toBe('m-a')
      expect(again).toEqual(gap)
      expect(todayOnly.providers).toEqual([todayProvider])
      expect(dayUrls.filter((u) => u.includes('date=' + TODAY))).toEqual([])
      expect(new Set(dayUrls).size).toBe(dayUrls.length)
      expect(dayUrls.length).toBe(2)
      expect(dayUrls.some((u) => u.includes('date=2026-08-27'))).toBe(true)
      expect(dayUrls.some((u) => u.includes('date=2026-08-28'))).toBe(true)
    } finally {
      mounted.dispose()
    }
  })

  it('user loadWindow on a legacy host with empty past days produces empty providers and three-day calendar', async () => {
    // Given a legacy overview whose past days have no recorded usage
    const snapshot = clientOverview()
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('api/dsh-usage/day')) {
        const date = new URL(url, 'http://127.0.0.1').searchParams.get('date') ?? ''
        return jsonResponse({ ok: true, day: { date, totals: emptyTotals(), providers: [] } })
      }
      return jsonResponse(snapshot)
    }))
    const mounted = mountClientFace()
    try {
      // When requesting a three-day custom window
      const window = await mounted.face.loadWindow({ from: '2026-08-01', to: '2026-08-03' })
      // Then providers are empty, totals are zero and daily spans three calendar days
      expect(window.providers).toEqual([])
      expect(window.totals).toEqual(emptyTotals())
      expect(window.daily).toHaveLength(3)
    } finally {
      mounted.dispose()
    }
  })

  it('user concurrent loadWindow calls with different ranges never cross-contaminate results', async () => {
    // Given a legacy host answering overview without window and /day with fixed per-day totals
    const dayTotals = totalsOf({ inputTokens: 11, calls: 1 })
    const snapshot = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 77, calls: 3 }), providers: [] } })
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.startsWith('api/dsh-usage/day')) {
        const date = new URL(url, 'http://127.0.0.1').searchParams.get('date') ?? ''
        const t = date === '2026-08-28' ? dayTotals : emptyTotals()
        return jsonResponse({ ok: true, day: { date, totals: t, providers: [] } })
      }
      return jsonResponse(snapshot)
    }))
    const mounted = mountClientFace()
    try {
      // When two distinct windows are requested at the same time
      const [a, b] = await Promise.all([
        mounted.face.loadWindow({ from: '2026-08-27', to: '2026-08-28' }),
        mounted.face.loadWindow({ from: TODAY, to: TODAY }),
      ])
      // Then each resolves its own exact totals from its requested range without sharing responses
      expect([a.from, a.to]).toEqual(['2026-08-27', '2026-08-28'])
      expect(a.totals.inputTokens).toBe(11)
      expect([b.from, b.to]).toEqual([TODAY, TODAY])
      expect(b.totals.inputTokens).toBe(77)
    } finally {
      mounted.dispose()
    }
  })

  it('user refreshAsync shares an in-flight request and updates the store snapshot on success', async () => {
    // Given a refresh POST held behind a deferred gate
    const refreshed = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 321, calls: 3 }), providers: [] } })
    let release!: (response: Response) => void
    const gate = new Promise<Response>((resolve) => { release = resolve })
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === 'api/dsh-usage/overview') return jsonResponse(clientOverview())
      urls.push(url)
      return gate
    }))
    const mounted = mountClientFace()
    try {
      await vi.waitFor(() => { expect(mounted.face.store.getSnapshot().status).toBe('ready') })
      urls.length = 0
      // When refreshAsync is called twice before the request settles
      const first = mounted.face.refreshAsync()
      const second = mounted.face.refreshAsync()
      release(jsonResponse(refreshed))
      await Promise.all([first, second])
      // Then only one refresh POST ran and both callers observe the updated store snapshot
      expect(urls).toEqual(['api/dsh-usage/refresh'])
      expect(mounted.face.store.getSnapshot().status).toBe('ready')
      expect(mounted.face.store.getSnapshot().snapshot?.usage.today.totals.inputTokens).toBe(321)
    } finally {
      mounted.dispose()
    }
  })

  it('user refreshAsync swallows failures, keeps the previous snapshot and clears single-flight state', async () => {
    // Given an existing ready snapshot and a refresh endpoint failing once then succeeding
    const initial = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 10, calls: 1 }), providers: [] } })
    const next = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 20, calls: 2 }), providers: [] } })
    let mode: 'fail' | 'ok' = 'fail'
    vi.stubGlobal('fetch', vi.fn(async () => mode === 'fail' ? jsonResponse({ error: 'boom' }, 503) : jsonResponse(next)))
    const mounted = mountClientFace()
    mounted.face.store.actions.setSnapshot(initial)
    try {
      // When a failing refreshAsync resolves and a second refreshAsync runs afterwards
      await expect(mounted.face.refreshAsync()).resolves.toBeUndefined()
      const afterFailure = mounted.face.store.getSnapshot()
      mode = 'ok'
      await mounted.face.refreshAsync()
      const afterRetry = mounted.face.store.getSnapshot()
      // Then failure sets error without dropping the snapshot and the retry starts cleanly and succeeds
      expect(afterFailure.status).toBe('error')
      expect(afterFailure.error).toContain('503')
      expect(afterFailure.snapshot).toEqual(initial)
      expect(afterRetry.status).toBe('ready')
      expect(afterRetry.snapshot).toEqual(next)
      expect(afterRetry.error).toBeNull()
    } finally {
      mounted.dispose()
    }
  })

  it('user refreshAsync and legacy refresh cannot be overwritten by an older in-flight poll', async () => {
    // Given a slow overview poll started before a fast refresh and a fire-and-forget legacy refresh afterwards
    const stale = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 1, calls: 1 }), providers: [] } })
    const fresh = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 777, calls: 7 }), providers: [] } })
    const afterVoidRefresh = clientOverview({ today: { date: TODAY, totals: totalsOf({ inputTokens: 888, calls: 8 }), providers: [] } })
    let releasePoll!: () => void
    const pollGate = new Promise<void>((resolve) => { releasePoll = resolve })
    let staleBodyRead = false
    let refreshCount = 0
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST' || url.endsWith('/refresh')) {
        refreshCount += 1
        return jsonResponse(refreshCount === 1 ? fresh : afterVoidRefresh)
      }
      await pollGate
      staleBodyRead = true
      return jsonResponse(stale)
    }))
    const mounted = mountClientFace()
    try {
      // When an older poll resolves after refreshAsync and legacy refresh runs once
      mounted.face.poll()
      await mounted.face.refreshAsync()
      releasePoll()
      await vi.waitFor(() => { expect(staleBodyRead).toBe(true) })
      await Promise.resolve()
      await Promise.resolve()
      const afterStalePoll = mounted.face.store.getSnapshot()
      mounted.face.refresh()
      await vi.waitFor(() => { expect(mounted.face.store.getSnapshot().snapshot?.usage.today.totals.inputTokens).toBe(888) })
      // Then stale poll data never overwrites the refreshed snapshot and refresh() still updates the store
      expect(afterStalePoll.snapshot?.usage.today.totals.inputTokens).toBe(777)
      expect(mounted.face.store.getSnapshot().status).toBe('ready')
      expect(refreshCount).toBe(2)
    } finally {
      mounted.dispose()
    }
  })
})
