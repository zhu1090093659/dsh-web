// Device-level push preferences and policy, mirroring Whale's local notification rules before any provider send.

import type { PushEvent } from './push.ts'

export type PushTier = 'all' | 'decisions'

export interface PushQuietHours {
  readonly enabled: boolean
  readonly startMinute: number
  readonly endMinute: number
}

export interface PushPreferences {
  readonly tier: PushTier
  readonly mutedSessions: readonly string[]
  readonly quietHours: PushQuietHours
  readonly timeZone?: string
}

export const PUSH_PREFS_MAX_MUTED_SESSIONS = 512
export const PUSH_PREFS_MAX_SESSION_ID_CHARS = 200
export const PUSH_QUESTION_CATEGORY_PREFIX = 'dev.dsh.Whale.category.question.'

const DEFAULT_QUIET_START = 22 * 60
const DEFAULT_QUIET_END = 7 * 60

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function defaultPushPreferences(): PushPreferences {
  return { tier: 'all', mutedSessions: [], quietHours: { enabled: false, startMinute: DEFAULT_QUIET_START, endMinute: DEFAULT_QUIET_END } }
}

export function hasPushPrefsKeys(value: Record<string, unknown>): boolean {
  return value.tier !== undefined || value.mutedSessions !== undefined || value.quietHours !== undefined || value.timeZone !== undefined
}

function validMinute(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 24 * 60
}

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.length > 100) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date(0))
    return true
  } catch {
    return false
  }
}

export type PushPrefsParse = { readonly ok: true; readonly preferences: PushPreferences } | { readonly ok: false; readonly msg: string }

/** Validate an optional patch over the device's current preferences; never mutates base. */
export function parsePushPreferencesPatch(raw: unknown, base: PushPreferences): PushPrefsParse {
  if (!isRecord(raw)) return { ok: false, msg: 'push.prefs requires a preferences object' }
  let tier = base.tier
  if (raw.tier !== undefined) {
    if (raw.tier !== 'all' && raw.tier !== 'decisions') return { ok: false, msg: 'push.prefs tier must be "all" or "decisions"' }
    tier = raw.tier
  }
  let mutedSessions = [...base.mutedSessions]
  if (raw.mutedSessions !== undefined) {
    if (!Array.isArray(raw.mutedSessions) || raw.mutedSessions.length > PUSH_PREFS_MAX_MUTED_SESSIONS) {
      return { ok: false, msg: `push.prefs mutedSessions must be an array of at most ${PUSH_PREFS_MAX_MUTED_SESSIONS} session ids` }
    }
    const cleaned = new Set<string>()
    for (const entry of raw.mutedSessions) {
      if (typeof entry !== 'string') return { ok: false, msg: 'push.prefs mutedSessions entries must be strings' }
      const trimmed = entry.trim()
      if (trimmed === '' || trimmed.length > PUSH_PREFS_MAX_SESSION_ID_CHARS || hasControlCharacters(trimmed)) {
        return { ok: false, msg: 'push.prefs mutedSessions entries must be non-empty session ids without control characters' }
      }
      cleaned.add(trimmed)
    }
    mutedSessions = [...cleaned].sort()
  }
  let quietHours = { ...base.quietHours }
  if (raw.quietHours !== undefined) {
    if (!isRecord(raw.quietHours)) return { ok: false, msg: 'push.prefs quietHours must be an object' }
    const q = raw.quietHours
    const rawEnabled = q.enabled ?? q.isEnabled
    if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
      return { ok: false, msg: 'push.prefs quietHours.enabled must be a boolean' }
    }
    if (q.startMinute !== undefined && !validMinute(q.startMinute)) {
      return { ok: false, msg: 'push.prefs quietHours.startMinute must be an integer from 0 to 1439' }
    }
    if (q.endMinute !== undefined && !validMinute(q.endMinute)) {
      return { ok: false, msg: 'push.prefs quietHours.endMinute must be an integer from 0 to 1439' }
    }
    quietHours = {
      enabled: rawEnabled === undefined ? quietHours.enabled : rawEnabled,
      startMinute: q.startMinute === undefined ? quietHours.startMinute : q.startMinute,
      endMinute: q.endMinute === undefined ? quietHours.endMinute : q.endMinute,
    }
  }
  let timeZone = base.timeZone
  if (raw.timeZone !== undefined) {
    if (raw.timeZone === null || raw.timeZone === '') {
      timeZone = undefined
    } else if (validTimeZone(raw.timeZone)) {
      timeZone = raw.timeZone
    } else {
      return { ok: false, msg: 'push.prefs timeZone must be a valid IANA time zone or UTC' }
    }
  }
  return { ok: true, preferences: { tier, mutedSessions, quietHours, ...(timeZone === undefined ? {} : { timeZone }) } }
}

/** Tolerant roster reader: a malformed prefs block is dropped without unpairing the device. */
export function storedPushPreferencesOf(value: unknown): PushPreferences | undefined {
  if (value === undefined) return undefined
  const parsed = parsePushPreferencesPatch(value, defaultPushPreferences())
  return parsed.ok ? parsed.preferences : undefined
}

const minuteFormatters = new Map<string, Intl.DateTimeFormat>()

function minuteOfDay(at: number, timeZone: string | undefined): number {
  const date = new Date(at)
  try {
    const key = timeZone ?? ''
    let formatter = minuteFormatters.get(key)
    if (formatter === undefined) {
      formatter = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone === undefined ? {} : { timeZone }) })
      minuteFormatters.set(key, formatter)
    }
    let hour = -1
    let minute = -1
    for (const part of formatter.formatToParts(date)) {
      if (part.type === 'hour') hour = Number.parseInt(part.value, 10)
      if (part.type === 'minute') minute = Number.parseInt(part.value, 10)
    }
    if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) return hour * 60 + minute
  } catch {
    // Fall through to local clock below.
  }
  return date.getHours() * 60 + date.getMinutes()
}

export function quietHoursActive(quietHours: PushQuietHours, at: number, timeZone?: string): boolean {
  if (!quietHours.enabled || quietHours.startMinute === quietHours.endMinute) return false
  const minute = minuteOfDay(at, timeZone)
  if (quietHours.startMinute < quietHours.endMinute) return minute >= quietHours.startMinute && minute < quietHours.endMinute
  return minute >= quietHours.startMinute || minute < quietHours.endMinute
}

export type PushSuppressionReason = 'mutedSession' | 'quietHours' | 'decisionsOnly'

/** Matches Whale's local policy: muted sessions silence everything; quiet hours and tier gate only non-decision events. */
export function shouldDeliverPushTo(event: PushEvent, sessionId: string, prefs: PushPreferences, at: number, defaultTimeZone?: string): PushSuppressionReason | undefined {
  if (prefs.mutedSessions.includes(sessionId)) return 'mutedSession'
  if (event === 'question' || event === 'approval') return undefined
  if (quietHoursActive(prefs.quietHours, at, prefs.timeZone ?? defaultTimeZone)) return 'quietHours'
  if (prefs.tier === 'decisions') return 'decisionsOnly'
  return undefined
}

/** FNV-1a 64-bit lowercase unpadded hex, byte-identical to iOS NotificationCategories.digest(_:). */
export function fnv1a64Hex(text: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(text, 'utf8')) {
    hash ^= BigInt(byte)
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16)
}

export function questionPushCategory(questionKey: string): string {
  return PUSH_QUESTION_CATEGORY_PREFIX + fnv1a64Hex(questionKey)
}