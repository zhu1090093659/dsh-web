import { isValidTimeZone, partsInZone, resolveHostTimeZone, zonedEpoch } from '../core/schedule.ts'
import { scheduleRunBudget, type ScheduleRule, type ScheduleStopReason } from '../core/tasks.ts'
import { t, type TaskBoardKey } from './locales.ts'

export interface ZoneChoice {
  id: string
  label: string
}

let inventoryCache: readonly string[] | undefined

function zoneInventory(): readonly string[] {
  if (inventoryCache !== undefined) return inventoryCache
  let inventory: readonly string[] = []
  try {
    inventory = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []
  } catch {
    inventory = []
  }
  inventoryCache = inventory.length > 0 ? inventory : ['UTC']
  return inventoryCache
}

export function zoneChoices(hostTimeZone: string | undefined, storedTimeZone?: string): ZoneChoice[] {
  const host = hostTimeZone !== undefined && isValidTimeZone(hostTimeZone) ? hostTimeZone : undefined
  const choices: ZoneChoice[] = []
  const seen = new Set<string>()
  choices.push({
    id: '',
    label: host === undefined
      ? t('detail.schedule.timeZoneHostUnknown')
      : t('detail.schedule.timeZoneHost', { timeZone: host }),
  })
  if (host !== undefined) seen.add(host)
  for (const zone of zoneInventory()) {
    if (seen.has(zone) || !isValidTimeZone(zone)) continue
    seen.add(zone)
    choices.push({ id: zone, label: zone })
  }
  if (storedTimeZone !== undefined && !seen.has(storedTimeZone) && isValidTimeZone(storedTimeZone)) {
    choices.push({ id: storedTimeZone, label: storedTimeZone })
  }
  return choices
}

function durationParts(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const parts: string[] = []
  if (days > 0) parts.push(t('detail.schedule.duration.days', { count: String(days) }))
  if (hours > 0) parts.push(t('detail.schedule.duration.hours', { count: String(hours) }))
  if (minutes > 0) parts.push(t('detail.schedule.duration.minutes', { count: String(minutes) }))
  if (parts.length < 2 && (seconds > 0 || parts.length === 0)) {
    parts.push(t('detail.schedule.duration.seconds', { count: String(seconds) }))
  }
  return parts.slice(0, 2).join(' ')
}

export function relativeTimeLabel(targetMs: number, now: number): string {
  const delta = targetMs - now
  if (delta < 0) return t('detail.schedule.nextRunOverdue', { duration: durationParts(-delta) })
  return `${durationParts(delta)}`
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

export function zonedInputValue(epochMs: number, timeZone?: string): string {
  const parts = partsInZone(usableZone(timeZone), epochMs)
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`
}

export function parseZonedInput(value: string, timeZone?: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value.trim())
  if (match === null) return undefined
  const [year, month, day, hour, minute] = match.slice(1).map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined
  return zonedEpoch(usableZone(timeZone), year, month, day, hour, minute)
}

export function defaultZonedInputValue(now: number, timeZone?: string): string {
  const nextHour = Math.ceil(now / 3_600_000) * 3_600_000
  return zonedInputValue(nextHour, timeZone)
}

function usableZone(timeZone: string | undefined): string {
  return timeZone !== undefined && isValidTimeZone(timeZone) ? timeZone : resolveHostTimeZone()
}

export function runCapOption(maxRuns: number | undefined): string {
  if (maxRuns === undefined) return 'unlimited'
  if (maxRuns === 1) return '1'
  if (maxRuns === 2) return '2'
  return 'custom'
}

export function stopReasonKey(reason: ScheduleStopReason): TaskBoardKey {
  return `detail.schedule.stop.${reason}` as TaskBoardKey
}

export function budgetLabel(rule: ScheduleRule): string {
  const budget = scheduleRunBudget(rule)
  const done = String(rule.runCount)
  if (budget === undefined) return t('detail.schedule.runsUnlimited', { done })
  const remaining = Math.max(budget - rule.runCount, 0)
  return `${t('detail.schedule.runs', { done, total: String(budget) })} · ${t('detail.schedule.remaining', { count: String(remaining) })}`
}

export function endedLabel(rule: ScheduleRule): string | undefined {
  if (rule.endedReason === undefined) return undefined
  return t('detail.schedule.ended', { reason: t(stopReasonKey(rule.endedReason)) })
}

export function skippedLabel(rule: ScheduleRule): string | undefined {
  if (rule.skippedReason === undefined) return undefined
  return t('detail.schedule.skipped', { reason: t(stopReasonKey(rule.skippedReason)) })
}

export function nextRunLabel(
  targetMs: number,
  timeZone: string | undefined,
  formatAbsolute: (ms: number, timeZone?: string) => string,
  now: number,
): string {
  const absolute = formatAbsolute(targetMs, timeZone)
  return `${absolute} (${relativeTimeLabel(targetMs, now)})`
}
