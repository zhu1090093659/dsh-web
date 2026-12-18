
export interface CronSchedule {
  minutes: ReadonlySet<number>
  hours: ReadonlySet<number>
  days: ReadonlySet<number>
  months: ReadonlySet<number>
  weekdays: ReadonlySet<number>
  dayStarred: boolean
  weekdayStarred: boolean
}

const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
]

export const HOST_TIME_ZONE_FALLBACK = 'UTC'

const IANA_ZONE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/

export interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const FORMATTERS = new Map<string, Intl.DateTimeFormat>()

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = FORMATTERS.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    FORMATTERS.set(timeZone, formatter)
  }
  return formatter
}

export function partsInZone(timeZone: string, epochMs: number): ZonedParts {
  const fields: Record<string, string> = {}
  for (const part of zoneFormatter(timeZone).formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') fields[part.type] = part.value
  }
  return {
    year: Number(fields.year),
    month: Number(fields.month),
    day: Number(fields.day),
    hour: Number(fields.hour),
    minute: Number(fields.minute),
  }
}

function offsetAt(timeZone: string, epochMs: number): number {
  const parts = partsInZone(timeZone, epochMs)
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - epochMs
}

export function zonedEpoch(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number | undefined {
  const naive = Date.UTC(year, month - 1, day, hour, minute)
  const offsets = new Set([
    offsetAt(timeZone, naive - 86_400_000),
    offsetAt(timeZone, naive),
    offsetAt(timeZone, naive + 86_400_000),
  ])
  let earliest: number | undefined
  for (const offset of offsets) {
    const candidate = naive - offset
    const parts = partsInZone(timeZone, candidate)
    if (parts.year !== year || parts.month !== month || parts.day !== day) continue
    if (parts.hour !== hour || parts.minute !== minute) continue
    if (earliest === undefined || candidate < earliest) earliest = candidate
  }
  return earliest
}

export function resolveHostTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone !== '' ? zone : HOST_TIME_ZONE_FALLBACK
  } catch {
    return HOST_TIME_ZONE_FALLBACK
  }
}

export function isValidTimeZone(value: string): boolean {
  if (value.trim() !== value || value === '') return false
  if (value !== 'UTC' && !IANA_ZONE.test(value)) return false
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone !== undefined
  } catch {
    return false
  }
}

export function parseCron(expr: string): CronSchedule | null {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return null
  const sets: Set<number>[] = []
  for (let index = 0; index < 5; index++) {
    const [min, max] = FIELD_RANGES[index]
    const set = new Set<number>()
    if (!parseField(fields[index], min, max, set)) return null
    sets.push(set)
  }
  const weekdays = new Set<number>()
  for (const day of sets[4]) weekdays.add(day === 7 ? 0 : day)
  return {
    minutes: sets[0],
    hours: sets[1],
    days: sets[2],
    months: sets[3],
    weekdays,
    dayStarred: fields[2].startsWith('*'),
    weekdayStarred: fields[4].startsWith('*'),
  }
}

export function isValidCron(expr: string): boolean {
  return parseCron(expr) !== null
}

export function nextRunAtMs(expr: string, fromMs: number, timeZone?: string): number | undefined {
  const schedule = parseCron(expr)
  if (schedule === null) return undefined
  if (!hasPossibleCalendarDay(schedule)) return undefined
  const zone = timeZone ?? resolveHostTimeZone()
  const start = partsInZone(zone, fromMs)
  const limitMs = fromMs + 5 * 366 * 24 * 60 * 60 * 1000

  const sortedMinutes = [...schedule.minutes].sort((a, b) => a - b)
  const sortedHours = [...schedule.hours].sort((a, b) => a - b)
  const sortedMonths = [...schedule.months].sort((a, b) => a - b)

  let year = start.year
  let month = start.month
  let day = start.day
  let hour = start.hour
  let minute = start.minute + 1

  while (Date.UTC(year, month - 1, 1) <= limitMs + 86_400_000) {
    for (const candidateMonth of sortedMonths) {
      if (candidateMonth < month) continue
      const daysInMonth = new Date(Date.UTC(year, candidateMonth, 0)).getUTCDate()
      const dayStart = candidateMonth === month ? day : 1
      for (let candidateDay = dayStart; candidateDay <= daysInMonth; candidateDay += 1) {
        if (!dayCandidate(schedule, year, candidateMonth, candidateDay)) continue
        const hourStart = candidateMonth === month && candidateDay === day ? hour : 0
        for (const candidateHour of sortedHours) {
          if (candidateHour < hourStart) continue
          const minuteStart = candidateMonth === month && candidateDay === day && candidateHour === hour ? minute : 0
          for (const candidateMinute of sortedMinutes) {
            if (candidateMinute < minuteStart) continue
            const time = zonedEpoch(zone, year, candidateMonth, candidateDay, candidateHour, candidateMinute)
            if (time === undefined) continue
            if (time <= fromMs) continue
            if (time > limitMs) return undefined
            return time
          }
        }
      }
    }
    year += 1
    month = 1
    day = 1
    hour = 0
    minute = 0
  }
  return undefined
}

function dayCandidate(schedule: CronSchedule, year: number, month: number, day: number): boolean {
  const dayMatches = schedule.days.has(day)
  const weekdayMatches = schedule.weekdays.has(new Date(Date.UTC(year, month - 1, day)).getUTCDay())
  if (!schedule.dayStarred && !schedule.weekdayStarred) return dayMatches || weekdayMatches
  return dayMatches && weekdayMatches
}

function hasPossibleCalendarDay(schedule: CronSchedule): boolean {
  if (schedule.dayStarred || !schedule.weekdayStarred) return true
  const maximumDay = new Map<number, number>([
    [1, 31], [2, 29], [3, 31], [4, 30], [5, 31], [6, 30],
    [7, 31], [8, 31], [9, 30], [10, 31], [11, 30], [12, 31],
  ])
  for (const month of schedule.months) {
    const maximum = maximumDay.get(month) ?? 0
    if ([...schedule.days].some(day => day <= maximum)) return true
  }
  return false
}

function parseField(field: string, min: number, max: number, out: Set<number>): boolean {
  if (field === '*') {
    for (let value = min; value <= max; value++) out.add(value)
    return true
  }
  for (const part of field.split(',')) {
    if (part === '') return false
    const slashParts = part.split('/')
    if (slashParts.length > 2) return false
    const [range, stepRaw] = slashParts
    let low: number
    let high: number
    if (range === '*') {
      low = min
      high = max
    } else if (range.includes('-')) {
      const dashParts = range.split('-')
      if (dashParts.length !== 2) return false
      const [a, b] = dashParts
      if (a === '' || b === '' || !isDigits(a) || !isDigits(b)) return false
      low = Number(a)
      high = Number(b)
    } else if (isDigits(range)) {
      low = Number(range)
      // Standard cron: a bare value carrying a step runs from that value to the
// field maximum (minutes 5/15 are 5,20,35,50), while a bare value alone is
// exactly itself.
      high = stepRaw === undefined ? low : max
    } else {
      return false
    }
    if (low < min || high > max || low > high) return false
    const step = stepRaw === undefined ? 1 : isDigits(stepRaw) ? Number(stepRaw) : NaN
    if (!Number.isInteger(step) || step < 1) return false
    for (let value = low; value <= high; value += step) out.add(value)
  }
  return true
}

function isDigits(value: string): boolean {
  return /^\d+$/.test(value)
}
