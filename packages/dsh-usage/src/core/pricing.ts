

import type { UsageTokenTotals } from './types.ts'
import { CHINESE_PUBLIC_HOLIDAYS, HOLIDAY_TABLE_LAST_YEAR } from './holidays.ts'


interface PeakWindow {

  from: number

  to: number
}


const PEAK_WINDOWS: readonly PeakWindow[] = [
  { from: 9 * 60, to: 12 * 60 },
  { from: 14 * 60, to: 18 * 60 },
]

// Beijing is UTC+8 year-round; a fixed shift is exact.
const BEIJING_UTC_OFFSET_MS = 8 * 3_600_000


interface ModelPrice {

  cacheHit: { offPeak: number; peak: number }

  inputMiss: { offPeak: number; peak: number }

  output: { offPeak: number; peak: number }
}


const FLASH_PRICE: ModelPrice = {
  cacheHit: { offPeak: 0.02, peak: 0.04 },
  inputMiss: { offPeak: 1.0, peak: 2.0 },
  output: { offPeak: 4.0, peak: 8.0 },
}


const PRO_PRICE: ModelPrice = {
  cacheHit: { offPeak: 0.15, peak: 0.3 },
  inputMiss: { offPeak: 4.5, peak: 9.0 },
  output: { offPeak: 13.5, peak: 27.0 },
}


const V4_PRO_FOLDED_INTO_FLASH_AT_MS = Date.UTC(2026, 8, 14, 4, 0)

function withinWindow(minuteOfDay: number): PeakWindow | undefined {
  return PEAK_WINDOWS.find((window) => minuteOfDay >= window.from && minuteOfDay < window.to)
}

// Beijing public-holiday dates from the State Council calendar; peak billing prices them off-peak.
export interface PublicHolidayCalendar {

  isPublicHoliday(date: string): boolean
}


export const CN_PUBLIC_HOLIDAYS: PublicHolidayCalendar = {
  isPublicHoliday: (date) => {
    const year = date.slice(0, 4)
    if (Number(year) > HOLIDAY_TABLE_LAST_YEAR) return false
    return CHINESE_PUBLIC_HOLIDAYS[year]?.includes(date) ?? false
  },
}


function beijingDate(ms: number): string {
  const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS)
  const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0')
  const day = `${shifted.getUTCDate()}`.padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${month}-${day}`
}


function isPeakDay(ms: number, calendar: PublicHolidayCalendar): boolean {
  const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS)
  const weekday = shifted.getUTCDay()
  if (weekday < 1 || weekday > 5) return false
  return !calendar.isPublicHoliday(beijingDate(ms))
}


export function deepseekPeriodAt(ms: number, calendar: PublicHolidayCalendar = CN_PUBLIC_HOLIDAYS): { peak: boolean; boundaryMs: number } {
  const shifted = new Date(ms + BEIJING_UTC_OFFSET_MS)
  const minuteOfDay = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  const current = isPeakDay(ms, calendar) ? withinWindow(minuteOfDay) : undefined
  if (current !== undefined) {
    return { peak: true, boundaryMs: ms + (current.to - minuteOfDay) * 60_000 - shifted.getUTCSeconds() * 1000 - shifted.getUTCMilliseconds() }
  }

  for (let dayOffset = 0; dayOffset < 8; dayOffset += 1) {
    const dayStartMs = ms + dayOffset * 86_400_000
    if (!isPeakDay(dayStartMs, calendar)) continue
    const day = new Date(dayStartMs + BEIJING_UTC_OFFSET_MS)
    const realDayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) - BEIJING_UTC_OFFSET_MS
    for (const window of PEAK_WINDOWS) {
      if (dayOffset === 0 && window.from <= minuteOfDay) continue
      return { peak: false, boundaryMs: realDayStart + window.from * 60_000 }
    }
  }

  return { peak: false, boundaryMs: ms + 86_400_000 }
}


function priceFor(model: string, atMs: number): ModelPrice {
  const proPriced = model.includes('v4-pro') && atMs < V4_PRO_FOLDED_INTO_FLASH_AT_MS
  return proPriced ? PRO_PRICE : FLASH_PRICE
}


export function deepseekModelSpend(model: string, totals: Readonly<UsageTokenTotals>, atMs: number, calendar: PublicHolidayCalendar = CN_PUBLIC_HOLIDAYS): number {
  const price = priceFor(model, atMs)
  const period = deepseekPeriodAt(atMs, calendar)
  const column = period.peak ? 'peak' : 'offPeak'
  const spend = (totals.cacheReadTokens * price.cacheHit[column]
    + (totals.inputTokens + totals.cacheWriteTokens) * price.inputMiss[column]
    + totals.outputTokens * price.output[column]) / 1_000_000
  return Math.round(spend * 1e6) / 1e6
}