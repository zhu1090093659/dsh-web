import { describe, expect, it } from 'vitest'
import { isValidCron, isValidTimeZone, nextRunAtMs, parseCron, resolveHostTimeZone } from '../src/core/schedule.ts'

function at(year: number, month: number, day: number, hour: number, minute: number, second = 0): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime()
}

describe('isValidCron', () => {
  it('accepts well-formed expressions', () => {
    expect(isValidCron('* * * * *')).toBe(true)
    expect(isValidCron('*/5 * * * *')).toBe(true)
    expect(isValidCron('0 9 * * 1')).toBe(true)
    expect(isValidCron('1,15,30 * * * *')).toBe(true)
    expect(isValidCron('0 0 1 1 *')).toBe(true)
    expect(isValidCron('0 8-18/2 * * *')).toBe(true)
    expect(isValidCron('  0  9  *  *  *  ')).toBe(true) // padded whitespace
  })

  it('rejects malformed expressions', () => {
    expect(isValidCron('')).toBe(false)
    expect(isValidCron('   ')).toBe(false)
    expect(isValidCron('* * * *')).toBe(false) // four fields
    expect(isValidCron('* * * * * *')).toBe(false) // six fields
    expect(isValidCron('60 * * * *')).toBe(false) // minutes out of range
    expect(isValidCron('* 24 * * *')).toBe(false) // hours out of range
    expect(isValidCron('* * 0 * *')).toBe(false) // days out of range
    expect(isValidCron('* * * 13 *')).toBe(false) // months out of range
    expect(isValidCron('* * * * 8')).toBe(false) // weekdays out of range
    expect(isValidCron('a b c d e')).toBe(false)
    expect(isValidCron('* * * * */0')).toBe(false) // zero step
    expect(isValidCron('5-1 * * * *')).toBe(false) // inverted range
  })
})

describe('parseCron', () => {
  it('parses wildcard fields into full sets', () => {
    const schedule = parseCron('* * * * *')!
    expect(schedule.minutes.size).toBe(60)
    expect(schedule.hours.size).toBe(24)
    expect(schedule.days.size).toBe(31)
    expect(schedule.months.size).toBe(12)
    expect(schedule.weekdays.size).toBe(7)
  })

  it('parses steps, ranges, and lists', () => {
    const stepped = parseCron('*/15 * * * *')!
    expect([...stepped.minutes]).toEqual([0, 15, 30, 45])
    const ranged = parseCron('* 1-5 * * *')!
    expect([...ranged.hours]).toEqual([1, 2, 3, 4, 5])
    const listed = parseCron('1,15,30 * * * *')!
    expect([...listed.minutes]).toEqual([1, 15, 30])
    const mixed = parseCron('1,30-45/5 * * * *')!
    expect([...mixed.minutes]).toEqual([1, 30, 35, 40, 45])
  })

  it('expands a bare value carrying a step to the field maximum', () => {
    expect([...parseCron('5/15 * * * *')!.minutes]).toEqual([5, 20, 35, 50])
    expect([...parseCron('* 2/6 * * *')!.hours]).toEqual([2, 8, 14, 20])
    expect([...parseCron('5 * * * *')!.minutes]).toEqual([5])
    expect([...parseCron('*/15 * * * *')!.minutes]).toEqual([0, 15, 30, 45])
    expect([...parseCron('1-30/5 * * * *')!.minutes]).toEqual([1, 6, 11, 16, 21, 26])
  })

  it('normalizes weekday 7 to 0 (Sunday)', () => {
    expect([...(parseCron('* * * * 7')!.weekdays)]).toEqual([0])
    expect([...(parseCron('* * * * 0')!.weekdays)]).toEqual([0])
    const both = parseCron('* * * * 0,7')!
    expect([...both.weekdays]).toEqual([0])
  })

  it('returns null for invalid input', () => {
    expect(parseCron('')).toBeNull()
    expect(parseCron('* * * *')).toBeNull()
    expect(parseCron('61 * * * *')).toBeNull()
  })
})

describe('nextRunAtMs', () => {
  it('fires every minute, strictly after the from instant', () => {
    expect(nextRunAtMs('* * * * *', at(2026, 1, 1, 10, 0, 30))).toBe(at(2026, 1, 1, 10, 1, 0))
    expect(nextRunAtMs('* * * * *', at(2026, 1, 1, 10, 0, 0))).toBe(at(2026, 1, 1, 10, 1, 0))
  })

  it('honours step expressions', () => {
    expect(nextRunAtMs('*/5 * * * *', at(2026, 1, 1, 10, 0, 30))).toBe(at(2026, 1, 1, 10, 5, 0))
    expect(nextRunAtMs('*/5 * * * *', at(2026, 1, 1, 10, 3, 0))).toBe(at(2026, 1, 1, 10, 5, 0))
  })

  it('crosses day boundaries for a fixed time', () => {
    expect(nextRunAtMs('0 9 * * *', at(2026, 1, 1, 8, 59))).toBe(at(2026, 1, 1, 9, 0))
    expect(nextRunAtMs('0 9 * * *', at(2026, 1, 1, 9, 1))).toBe(at(2026, 1, 2, 9, 0))
  })

  it('crosses month boundaries', () => {
    expect(nextRunAtMs('0 0 1 * *', at(2026, 1, 15, 0, 0))).toBe(at(2026, 2, 1, 0, 0))
    expect(nextRunAtMs('0 0 1 12 *', at(2026, 6, 1, 0, 0))).toBe(at(2026, 12, 1, 0, 0))
  })

  it('matches weekdays (0 and 7 both Sunday)', () => {
    expect(nextRunAtMs('0 9 * * 1', at(2026, 1, 1, 0, 0))).toBe(at(2026, 1, 5, 9, 0))
    expect(nextRunAtMs('0 9 * * 0', at(2026, 1, 1, 0, 0))).toBe(at(2026, 1, 4, 9, 0))
    expect(nextRunAtMs('0 9 * * 7', at(2026, 1, 1, 0, 0))).toBe(at(2026, 1, 4, 9, 0))
  })

  it('combines restricted day and weekday fields with OR semantics', () => {
    expect(nextRunAtMs('0 9 15 * 1', at(2026, 1, 5, 0, 0))).toBe(at(2026, 1, 5, 9, 0))
    expect(nextRunAtMs('0 9 15 * *', at(2026, 1, 16, 0, 0))).toBe(at(2026, 2, 15, 9, 0))
  })

  it('treats an explicit day range as restricted, not the * wildcard', () => {
    expect(nextRunAtMs('0 9 1-31 * 1', at(2026, 1, 1, 0, 0))).toBe(at(2026, 1, 1, 9, 0))
  })

  it('does not collapse a numeric day into the * wildcard', () => {
    expect(nextRunAtMs('0 9 31 * *', at(2026, 1, 1, 0, 0))).toBe(at(2026, 1, 31, 9, 0))
  })

  it('returns undefined for impossible dates (Feb 30)', () => {
    expect(nextRunAtMs('0 0 30 2 *', at(2026, 1, 1, 0, 0))).toBeUndefined()
  })

  it('finds a leap-day occurrence beyond the old one-year scan horizon', () => {
    expect(nextRunAtMs('0 0 29 2 *', at(2025, 3, 1, 0, 0))).toBe(at(2028, 2, 29, 0, 0))
  })

  it('returns undefined for invalid expressions', () => {
    expect(nextRunAtMs('not a cron', at(2026, 1, 1, 0, 0))).toBeUndefined()
  })

  it('matches an independent day-granular reference across sparse and dense schedules', () => {
    const crons = [
      '* * * * *',
      '*/5 * * * *',
      '0 9 * * *',
      '0 9 * * 1',
      '0 9 15 * 1',
      '0 9 1-31 * 1',
      '0 0 1 * *',
      '30 2 * * *',
      '0 0 29 2 *',
      '0 0 31 12 *',
      '15 8-18/3 * * *',
      '0 9 * 2 1',
      '0 0 1 */2 *',
      '0 0 30 2 *',
    ]
    const froms = [
      at(2026, 1, 1, 0, 0),
      at(2026, 1, 1, 10, 30),
      at(2026, 6, 15, 12, 0),
      at(2025, 3, 1, 0, 0),
      at(2026, 12, 31, 23, 59),
      at(2027, 2, 28, 23, 59),
    ]
    for (const expr of crons) {
      for (const fromMs of froms) {
        expect(nextRunAtMs(expr, fromMs), `${expr} from ${new Date(fromMs).toISOString()}`).toBe(referenceNextRunAtMs(expr, fromMs))
      }
    }
  })
})

// This reference uses independent control flow so the schedule assertions do not mirror production.
function referenceNextRunAtMs(expr: string, fromMs: number): number | undefined {
  const schedule = parseCron(expr)
  if (schedule === null) return undefined
  if (schedule.dayStarred && schedule.weekdayStarred) {
    const maximumDay = new Map<number, number>([
      [1, 31], [2, 29], [3, 31], [4, 30], [5, 31], [6, 30],
      [7, 31], [8, 31], [9, 30], [10, 31], [11, 30], [12, 31],
    ])
    const possible = [...schedule.months].some(month => [...schedule.days].some(day => day <= (maximumDay.get(month) ?? 0)))
    if (!possible) return undefined
  }
  const from = new Date(fromMs)
  const limitMs = fromMs + 5 * 366 * 24 * 60 * 60 * 1000
  const hours = [...schedule.hours].sort((a, b) => a - b)
  const minutes = [...schedule.minutes].sort((a, b) => a - b)
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 0, 0, 0, 0)
  for (let offset = 0; ; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, 0, 0, 0, 0)
    if (day.getTime() > limitMs) return undefined
    if (!schedule.months.has(day.getMonth() + 1)) continue
    const dayMatches = schedule.days.has(day.getDate())
    const weekdayMatches = schedule.weekdays.has(day.getDay())
    const matchesDay = !schedule.dayStarred && !schedule.weekdayStarred
      ? dayMatches || weekdayMatches
      : dayMatches && weekdayMatches
    if (!matchesDay) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0)
        if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue
        const time = candidate.getTime()
        if (time <= fromMs) continue
        if (time > limitMs) return undefined
        return time
      }
    }
  }
}


describe('nextRunAtMs in an explicit time zone', () => {
  it('operator scheduling in an explicit zone gets that zone wall clock', () => {
    // Given a fixed instant and two different rule zones
    const from = Date.UTC(2026, 0, 1, 0, 0)

    // When the next run is computed for each zone
    const shanghai = nextRunAtMs('0 9 * * *', from, 'Asia/Shanghai')
    const utc = nextRunAtMs('0 9 * * *', from, 'UTC')

    // Then each resolves 09:00 in its own zone, an 8-hour apart instant
    expect(shanghai).toBe(Date.UTC(2026, 0, 1, 1, 0))
    expect(utc).toBe(Date.UTC(2026, 0, 1, 9, 0))
  })

  it('operator scheduling a spring-forward gap time skips that missing day', () => {
    // Given a 02:30 daily rule in New York on the day the clock jumps to 03:00
    const from = Date.UTC(2026, 2, 7, 20, 0)

    // When the next run is computed
    const next = nextRunAtMs('30 2 * * *', from, 'America/New_York')

    // Then the nonexistent 03-08 02:30 is skipped entirely
    expect(next).toBe(Date.UTC(2026, 2, 9, 6, 30))
  })

  it('operator scheduling an ambiguous fall-back time fires once at the earlier instant', () => {
    // Given a 01:30 daily rule in New York where the clock repeats 01:30
    const from = Date.UTC(2026, 10, 1, 0, 0)

    // When the next run is computed
    const next = nextRunAtMs('30 1 * * *', from, 'America/New_York')

    // Then the earlier (EDT) occurrence wins, so the rule fires once that day
    expect(next).toBe(Date.UTC(2026, 10, 1, 5, 30))
  })

  it('operator omitting the zone falls back to the process zone', () => {
    // Given a fixed instant
    const from = Date.UTC(2026, 0, 1, 0, 0)

    // When the next run is computed with and without an explicit zone
    const implicit = nextRunAtMs('0 9 * * *', from)
    const explicit = nextRunAtMs('0 9 * * *', from, resolveHostTimeZone())

    // Then the two agree
    expect(implicit).toBe(explicit)
  })
})

// Vixie decides the day-field branch from field text, so a stepped star still restricts dates.
describe('Vixie starred day-field semantics', () => {
  it('operator combining a stepped day star with a weekday gets both constraints', () => {
    // Given "Mondays that fall on an even-stepped day of month"
    const from = Date.UTC(2026, 8, 29, 0, 0)

    // When the next run is computed
    const next = nextRunAtMs('0 0 */2 * 1', from, 'UTC')

    // Then the next such Monday is selected, not the next stepped day
    expect(next).toBe(Date.UTC(2026, 9, 5, 0, 0))
  })

  it('operator writing both day fields out gets OR semantics', () => {
    // Given a restricted day-of-month and a restricted weekday
    const from = Date.UTC(2026, 0, 5, 0, 0)

    // When the next run is computed
    const next = nextRunAtMs('0 9 15 * 1', from, 'UTC')

    // Then the Monday matches on the weekday field alone
    expect(next).toBe(Date.UTC(2026, 0, 5, 9, 0))
  })

  it('operator parsing an expression can see which day field is starred', () => {
    // Given fully wildcard, fully written-out and stepped-star expressions
    const allStar = parseCron('* * * * *')!
    const written = parseCron('* * 1-31 * 1')!
    const stepped = parseCron('* * */2 * 1')!

    // When the starred flags are read
    // Then only a field starting with '*' counts as starred
    expect(allStar.dayStarred).toBe(true)
    expect(allStar.weekdayStarred).toBe(true)
    expect(written.dayStarred).toBe(false)
    expect(written.weekdayStarred).toBe(false)
    expect(stepped.dayStarred).toBe(true)
  })
})

describe('isValidTimeZone', () => {
  it('operator using UTC or a resolvable IANA name passes zone validation', () => {
    // Given well-known zone names
    // When each is validated
    // Then every resolvable name is accepted
    expect(isValidTimeZone('UTC')).toBe(true)
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true)
    expect(isValidTimeZone('America/New_York')).toBe(true)
  })

  it('operator naming an unusable or untrimmed zone is rejected', () => {
    // Given blank, unknown, mis-cased and padded names
    // When each is validated
    // Then none is accepted, so a bad zone cannot arm a rule
    expect(isValidTimeZone('')).toBe(false)
    expect(isValidTimeZone('Not/AZone')).toBe(false)
    expect(isValidTimeZone('utc')).toBe(false)
    expect(isValidTimeZone(' Asia/Shanghai')).toBe(false)
  })
})
