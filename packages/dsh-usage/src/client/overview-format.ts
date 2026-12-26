import { calendarDateKeys, planWindowElapsedPercent, resetCountdown, shiftDateKey } from '../core/period.ts'
import { t } from './locales.ts'
import { addTotals, emptyTotals, type PlanWindowView, type UsageOverviewView, type UsageWindowView } from '../core/types.ts'

export function safeStorageGet(key: string): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(key)
  } catch {
    return null
  }
}

export function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(key, value)
  } catch {
  }
}

export function clampPct(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
}

export function pctNumber(value: number): string {
  const rounded1 = Math.round(clampPct(value) * 10) / 10
  if (rounded1 > 0 && rounded1 < 100 && (rounded1 < 10 || rounded1 > 90) && !Number.isInteger(rounded1)) return rounded1.toFixed(1)
  return String(Math.round(clampPct(value)))
}

export function formatPct(value: number): string {
  return pctNumber(value) + '%'
}

const COUNT_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

function trimCompact(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(value >= 10 ? 1 : 2).replace(/\.?0+$/, '')
}

export function formatTokensCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1000) return String(value)
  if (value < 1_000_000) return trimCompact(value / 1000) + 'k'
  if (value < 1_000_000_000) return trimCompact(value / 1_000_000) + 'M'
  return trimCompact(value / 1_000_000_000) + 'B'
}

export function formatCount(value: number): string {
  return COUNT_FORMAT.format(Math.max(0, Math.round(Number.isFinite(value) ? value : 0)))
}

export function formatBalanceAmount(currency: string, amount: string): string {
  const code = currency.toUpperCase()
  if (code === 'CNY') return '¥' + amount
  if (code === 'USD') return '$' + amount
  return code + ' ' + amount
}

const NAMED_WINDOW_KEYS = new Set(['5h', 'week', 'month', 'monthMembership', 'monthCode'])

export function planWindowLabel(window: PlanWindowView): string {
  if (NAMED_WINDOW_KEYS.has(window.key)) return t('usage.plan.windows.' + window.key)
  const hours = /^(\d+)_hour$/.exec(window.key)
  if (hours !== null) return t('usage.plan.windows.hour', { n: Number(hours[1]) })
  const days = /^(\d+)_day$/.exec(window.key)
  if (days !== null) return t('usage.plan.windows.day', { n: Number(days[1]) })
  const name = window.name?.trim()
  return name !== undefined && name !== '' ? name : t('usage.plan.windows.generic')
}

export function paceDeltaText(points: number): string {
  if (points > 0) return '+' + points + '%'
  if (points < 0) return '\u2212' + Math.abs(points) + '%'
  return '±0%'
}

export function paceTitle(window: PlanWindowView, nowMs: number, over: boolean, under: boolean): string {
  const used = pctNumber(window.percent ?? 0)
  const elapsed = pctNumber(planWindowElapsedPercent(window, nowMs) ?? 0)
  const key = over ? 'usage.quota.paceOver' : under ? 'usage.quota.paceUnder' : 'usage.quota.paceOn'
  return t(key, { used, elapsed })
}

export function resetCountdownText(window: PlanWindowView, nowMs: number): string | undefined {
  const countdown = resetCountdown(window, nowMs)
  if (countdown === undefined) return undefined
  if (countdown.unit === 'due') return t('usage.quota.resetsDue')
  if (countdown.unit === 'days') return t('usage.quota.resetsInDays', { n: countdown.value })
  if (countdown.unit === 'hours') return t('usage.quota.resetsInHours', { n: countdown.value })
  return t('usage.quota.resetsInMinutes', { n: countdown.value })
}

export function resetExactTitle(window: PlanWindowView): string | undefined {
  if (window.resetsAt === undefined) return undefined
  const ms = Date.parse(window.resetsAt)
  if (!Number.isFinite(ms)) return undefined
  return t('usage.plan.reset', { date: new Date(ms).toLocaleString() })
}

export function quickRange(kind: 'yesterday' | 'month' | 'lastMonth', todayKey: string): { from: string; to: string } {
  if (kind === 'yesterday') {
    const day = shiftDateKey(todayKey, -1)
    return { from: day, to: day }
  }
  if (kind === 'month') return { from: todayKey.slice(0, 7) + '-01', to: todayKey }
  const end = shiftDateKey(todayKey.slice(0, 7) + '-01', -1)
  return { from: end.slice(0, 7) + '-01', to: end }
}

export function shiftMonthKey(monthKey: string, delta: number): string {
  const year = Number(monthKey.slice(0, 4))
  const month = Number(monthKey.slice(5, 7))
  const at = new Date(year, month - 1 + delta, 1, 12)
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}`
}

export function monthCalendarCells(monthKey: string): { leading: number; days: string[] } {
  const year = Number(monthKey.slice(0, 4))
  const month = Number(monthKey.slice(5, 7))
  const leading = (new Date(year, month - 1, 1, 12).getDay() + 6) % 7
  const count = new Date(year, month, 0, 12).getDate()
  const days = Array.from({ length: count }, (_, index) => `${monthKey}-${String(index + 1).padStart(2, '0')}`)
  return { leading, days }
}

export function weekdayNarrowLabels(): string[] {
  const lang = typeof document !== 'undefined' && document.documentElement.lang !== '' ? document.documentElement.lang : 'zh'
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat(lang, { weekday: 'narrow', timeZone: 'UTC' })
  } catch {
    format = new Intl.DateTimeFormat('zh', { weekday: 'narrow', timeZone: 'UTC' })
  }
  return Array.from({ length: 7 }, (_, index) => format.format(new Date(Date.UTC(2026, 0, 5 + index))))
}

export function fallbackWindowForRange(snapshot: UsageOverviewView, from: string, to: string): UsageWindowView {
  const dates = calendarDateKeys(from, to)
  const byDate = new Map(snapshot.usage.days.map((day) => [day.date, day.totals] as const))
  byDate.set(snapshot.usage.today.date, snapshot.usage.today.totals)
  const daily = dates.map((date) => ({ date, totals: addTotals(emptyTotals(), byDate.get(date) ?? emptyTotals()) }))
  const totals = emptyTotals()
  for (const row of daily) addTotals(totals, row.totals)
  let providers = snapshot.usage.window !== undefined && snapshot.usage.window.from === from && snapshot.usage.window.to === to
    ? snapshot.usage.window.providers
    : undefined
  if (providers === undefined && from === snapshot.usage.today.date && to === snapshot.usage.today.date) {
    providers = snapshot.usage.today.providers
  }
  if (providers === undefined && snapshot.usage.range !== undefined && snapshot.usage.range.from === from && snapshot.usage.range.to === to) {
    providers = snapshot.usage.range.providers
  }
  if (providers === undefined && snapshot.usage.all !== undefined && snapshot.usage.all.from === from && snapshot.usage.all.to === to) {
    providers = snapshot.usage.all.providers
  }
  if (providers === undefined) providers = []
  return { from, to, totals, providers, daily }
}
