import { isLedgerDateKey, localDateKey, SUMMARY_MODEL_CAP, totalTokens } from './ledger.ts'
import { addTotals, emptyTotals, type PlanWindowView, type UsageDayView, type UsageProviderSummary, type UsageTokenTotals } from './types.ts'

export const MAX_WINDOW_DAYS = 370
export const USAGE_PERIOD_STORAGE_KEY = 'dsh-usage.period'
export const USAGE_QUOTA_MODE_KEY = 'dsh-usage.quota.mode'
export const USAGE_QUOTA_LAYOUT_KEY = 'dsh-usage.quota.layout'
export const USAGE_BREAKDOWN_SORT_KEY = 'dsh-usage.breakdown.sort'
export const USAGE_AUTO_REFRESH_KEY = 'dsh-usage.overview.autoRefresh'

export type PeriodPreset = 'today' | '7d' | '30d' | 'all'
export type PeriodSelection = { kind: 'preset'; preset: PeriodPreset } | { kind: 'range'; from: string; to: string }
export type QuotaShareMode = 'used' | 'remaining'
export type QuotaLayoutMode = 'cards' | 'table'
export type BreakdownSort = 'tokens' | 'calls' | 'cost'

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const MAX_DURATION_MS = 400 * DAY_MS
const PRESETS: readonly PeriodPreset[] = ['today', '7d', '30d', 'all']
const DEFAULT_PERIOD: PeriodSelection = { kind: 'preset', preset: 'today' }

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const at = new Date(`${dateKey}T12:00:00`)
  at.setDate(at.getDate() + deltaDays)
  return localDateKey(at.getTime())
}

export function isValidWindowRange(from: string, to: string): boolean {
  return isLedgerDateKey(from) && isLedgerDateKey(to) && from <= to
}

function positiveSpan(maxDays: number): number {
  return Number.isFinite(maxDays) && maxDays >= 1 ? Math.floor(maxDays) : 1
}

export function clampDateKeyRange(
  from: string,
  to: string,
  todayKey: string,
  maxDays = MAX_WINDOW_DAYS,
): { from: string; to: string } {
  if (!isLedgerDateKey(from) || !isLedgerDateKey(to) || !isLedgerDateKey(todayKey)) {
    return { from: todayKey, to: todayKey }
  }
  const span = positiveSpan(maxDays)
  const end = to > todayKey ? todayKey : to
  let start = from > end ? end : from
  const earliest = shiftDateKey(end, -(span - 1))
  if (start < earliest) start = earliest
  return { from: start, to: end }
}

export function calendarDateKeys(from: string, to: string, maxDays = MAX_WINDOW_DAYS): string[] {
  if (!isLedgerDateKey(from) || !isLedgerDateKey(to) || from > to) return []
  const limit = Number.isFinite(maxDays) && maxDays >= 0 ? Math.floor(maxDays) : MAX_WINDOW_DAYS
  const keys: string[] = []
  for (let current = from; current <= to && keys.length < limit; current = shiftDateKey(current, 1)) {
    keys.push(current)
  }
  return keys
}

export function resolvePeriodRange(
  selection: PeriodSelection,
  todayKey: string,
  firstAvailableDay?: string,
): { from: string; to: string } {
  if (selection.kind === 'range') return clampDateKeyRange(selection.from, selection.to, todayKey)
  if (selection.preset === 'today') return clampDateKeyRange(todayKey, todayKey, todayKey)
  if (selection.preset === '7d') return clampDateKeyRange(shiftDateKey(todayKey, -6), todayKey, todayKey)
  if (selection.preset === '30d') return clampDateKeyRange(shiftDateKey(todayKey, -29), todayKey, todayKey)
  const start = firstAvailableDay !== undefined && isLedgerDateKey(firstAvailableDay) && firstAvailableDay <= todayKey
    ? firstAvailableDay
    : todayKey
  return clampDateKeyRange(start, todayKey, todayKey)
}

export function serializePeriodSelection(selection: PeriodSelection): string {
  return selection.kind === 'preset'
    ? JSON.stringify({ kind: 'preset', preset: selection.preset })
    : JSON.stringify({ kind: 'range', from: selection.from, to: selection.to })
}

export function parseStoredPeriodSelection(raw: string | null): PeriodSelection {
  if (raw === null) return { ...DEFAULT_PERIOD }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...DEFAULT_PERIOD }
  }
  if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_PERIOD }
  const record = parsed as Record<string, unknown>
  if (record.kind === 'preset' && typeof record.preset === 'string' && (PRESETS as readonly string[]).includes(record.preset)) {
    return { kind: 'preset', preset: record.preset as PeriodPreset }
  }
  if (record.kind === 'range' && typeof record.from === 'string' && typeof record.to === 'string'
    && isValidWindowRange(record.from, record.to)) {
    return { kind: 'range', from: record.from, to: record.to }
  }
  return { ...DEFAULT_PERIOD }
}

export function parseQuotaShareMode(raw: string | null): QuotaShareMode {
  return raw === 'remaining' ? 'remaining' : 'used'
}

export function parseQuotaLayoutMode(raw: string | null): QuotaLayoutMode {
  return raw === 'table' ? 'table' : 'cards'
}

export function parseBreakdownSort(raw: string | null): BreakdownSort {
  return raw === 'calls' || raw === 'cost' ? raw : 'tokens'
}

export function parseAutoRefreshSec(raw: string | null): number {
  if (raw === '0' || raw === '30' || raw === '60' || raw === '300') return Number(raw)
  return 60
}

export function cacheHitRate(totals: Pick<UsageTokenTotals, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number | undefined {
  const prompt = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  return totals.cacheReadTokens > 0 && prompt > 0 ? totals.cacheReadTokens / prompt : undefined
}

function boundedDuration(ms: number): number | undefined {
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_DURATION_MS ? ms : undefined
}

function parseResetMs(window: PlanWindowView): number {
  if (typeof window.resetsAt !== 'string' || window.resetsAt.trim() === '') return Number.NaN
  return Date.parse(window.resetsAt)
}

export function planWindowDurationMs(window: PlanWindowView): number | undefined {
  if (window.key === '5h') return boundedDuration(5 * HOUR_MS)
  if (window.key === 'week') return boundedDuration(7 * DAY_MS)
  if (window.key === 'month' || window.key === 'monthMembership' || window.key === 'monthCode') {
    const endMs = parseResetMs(window)
    if (!Number.isFinite(endMs)) return undefined
    const end = new Date(endMs)
    return boundedDuration(new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate() * DAY_MS)
  }
  const hours = /^(\d+)_hour$/.exec(window.key)
  if (hours !== null) return boundedDuration(Number(hours[1]) * HOUR_MS)
  const days = /^(\d+)_day$/.exec(window.key)
  if (days !== null) return boundedDuration(Number(days[1]) * DAY_MS)
  return undefined
}

export function planWindowElapsedPercent(window: PlanWindowView, nowMs: number): number | undefined {
  const duration = planWindowDurationMs(window)
  const endMs = parseResetMs(window)
  if (duration === undefined || !Number.isFinite(endMs) || !Number.isFinite(nowMs)) return undefined
  if (nowMs <= endMs - duration || nowMs >= endMs) return undefined
  return ((nowMs - (endMs - duration)) / duration) * 100
}

export function planPace(
  window: PlanWindowView,
  nowMs: number,
): { deltaPoints: number; points: number; over: boolean; under: boolean } | undefined {
  if (typeof window.percent !== 'number' || !Number.isFinite(window.percent)) return undefined
  const elapsed = planWindowElapsedPercent(window, nowMs)
  if (elapsed === undefined) return undefined
  const used = Math.min(100, Math.max(0, window.percent))
  const delta = used - elapsed
  const points = Math.round(delta)
  return { deltaPoints: delta, points, over: points > 0, under: points < 0 }
}

export function resetCountdown(
  window: PlanWindowView,
  nowMs: number,
): { unit: 'days' | 'hours' | 'minutes' | 'due'; value: number } | undefined {
  const endMs = parseResetMs(window)
  if (!Number.isFinite(endMs) || !Number.isFinite(nowMs)) return undefined
  const diffMs = endMs - nowMs
  if (diffMs <= 0) return { unit: 'due', value: 0 }
  if (diffMs >= DAY_MS) return { unit: 'days', value: Math.max(1, Math.floor(diffMs / DAY_MS)) }
  if (diffMs >= HOUR_MS) return { unit: 'hours', value: Math.max(1, Math.floor(diffMs / HOUR_MS)) }
  const minutes = Math.ceil(diffMs / MINUTE_MS)
  return minutes >= 60 ? { unit: 'hours', value: 1 } : { unit: 'minutes', value: Math.max(1, minutes) }
}

function breakdownMetric(totals: UsageTokenTotals, sort: BreakdownSort): number {
  if (sort === 'calls') return totals.calls
  if (sort === 'cost') return totals.cost
  return totalTokens(totals)
}

export function mergeDayViews(days: readonly UsageDayView[]): { totals: UsageTokenTotals; providers: UsageProviderSummary[] } {
  const totals = emptyTotals()
  const merged = new Map<string, { totals: UsageTokenTotals; models: Map<string, UsageTokenTotals> }>()
  for (const day of days) {
    addTotals(totals, day.totals)
    for (const row of day.providers) {
      let bucket = merged.get(row.provider)
      if (bucket === undefined) {
        bucket = { totals: emptyTotals(), models: new Map() }
        merged.set(row.provider, bucket)
      }
      addTotals(bucket.totals, row.totals)
      for (const modelRow of row.models) {
        const modelTotals = bucket.models.get(modelRow.model) ?? emptyTotals()
        addTotals(modelTotals, modelRow.totals)
        bucket.models.set(modelRow.model, modelTotals)
      }
    }
  }
  const providers: UsageProviderSummary[] = [...merged.entries()].map(([provider, bucket]) => ({
    provider,
    totals: bucket.totals,
    models: [...bucket.models.entries()]
      .map(([model, modelTotals]) => ({ model, totals: modelTotals }))
      .sort((a, b) => totalTokens(b.totals) - totalTokens(a.totals))
      .slice(0, SUMMARY_MODEL_CAP),
  }))
  providers.sort((a, b) => totalTokens(b.totals) - totalTokens(a.totals) || a.provider.localeCompare(b.provider))
  return { totals, providers }
}
export function sortProvidersForBreakdown(
  providers: readonly UsageProviderSummary[],
  sort: BreakdownSort,
): UsageProviderSummary[] {
  return providers
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => breakdownMetric(b.provider.totals, sort) - breakdownMetric(a.provider.totals, sort) || a.index - b.index)
    .map((entry) => entry.provider)
}

export function collectModelBreakdown(
  providers: readonly UsageProviderSummary[],
  sort: BreakdownSort,
): Array<{ model: string; providerIds: string[]; totals: UsageTokenTotals }> {
  const merged = new Map<string, {
    totals: UsageTokenTotals
    sources: Map<string, { tokens: number; order: number }>
    order: number
  }>()
  let order = 0
  for (const provider of providers) {
    for (const row of provider.models) {
      let entry = merged.get(row.model)
      if (entry === undefined) {
        entry = { totals: emptyTotals(), sources: new Map(), order: order++ }
        merged.set(row.model, entry)
      }
      addTotals(entry.totals, row.totals)
      const source = entry.sources.get(provider.provider)
      if (source === undefined) entry.sources.set(provider.provider, { tokens: totalTokens(row.totals), order: entry.sources.size })
      else source.tokens += totalTokens(row.totals)
    }
  }
  return [...merged]
    .map(([model, entry]) => ({
      model,
      providerIds: [...entry.sources]
        .sort((a, b) => b[1].tokens - a[1].tokens || a[1].order - b[1].order)
        .map(([providerId]) => providerId),
      totals: entry.totals,
      order: entry.order,
    }))
    .sort((a, b) => breakdownMetric(b.totals, sort) - breakdownMetric(a.totals, sort) || a.order - b.order)
    .map(({ model, providerIds, totals }) => ({ model, providerIds, totals }))
}
