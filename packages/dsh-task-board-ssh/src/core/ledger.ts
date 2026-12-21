/**
 * Card payloads never contain log bytes; logs remain remote files read by byte offset.
 */
import { TASK_BOARD_MESSAGE_MAX_LENGTH, TASK_BOARD_PAYLOAD_LIMIT_BYTES } from './contract.ts'
import {
  parseSshRunRecord,
  parseSshTarget,
  type SshRunRecord,
  type SshTarget,
  type SshValidationIssue,
  type SshValidationResult,
} from './target.ts'

export const SSH_INTEGRATION_KEY = 'ssh'

/**
 * Unknown schema versions are refused.
 */
export const SSH_LEDGER_VERSION = 1

/**
 * JSON-byte budget; the board requires payloads strictly below its ceiling.
 */
export const SSH_LEDGER_LIMIT_BYTES = TASK_BOARD_PAYLOAD_LIMIT_BYTES

export const SSH_HISTORY_LIMIT = 50

export const SSH_SUMMARY_MAX_LENGTH = 512

export const SSH_ERROR_MAX_LENGTH = 512

export const SSH_BRANCH_MAX_LENGTH = 200

export const SSH_SESSION_ID_MAX_LENGTH = 200

export const SSH_PENDING_TEXT_MAX_LENGTH = TASK_BOARD_MESSAGE_MAX_LENGTH

export type SshPendingKind = 'follow-up' | 'rework'

/**
 * One instruction queued while a run is in flight; it is work still owed, not run history.
 */
export interface SshPendingInstruction {
  kind: SshPendingKind
  text: string
  /**
   * Queue instant in milliseconds.
   */
  queuedAt: number
  resumeSessionId?: string
}

export interface SshLedgerPayload {
  version: typeof SSH_LEDGER_VERSION
  /**
   * Last-write instant in milliseconds.
   */
  updatedAt: number
  target?: SshTarget
  activeRun?: SshRunRecord
  history: SshRunRecord[]
  pending?: SshPendingInstruction
}

export interface SshLedgerTrimOptions {
  maxBytes?: number
  maxHistory?: number
}

/**
 * Trim without splitting a surrogate pair.
 */
function boundText(text: string, max: number): string {
  if (text.length <= max) return text
  let limit = 0
  if (!Number.isNaN(max)) {
    const end = Math.trunc(max)
    if (end < 0) {
      let total = 0
      let index = 0
      while (index < text.length) {
        const code = text.charCodeAt(index)
        const paired = code >= 0xd800 && code <= 0xdbff && index + 1 < text.length
          && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff
        index += paired ? 2 : 1
        total += 1
      }
      limit = Math.max(0, total + end)
    } else {
      limit = end
    }
  }
  let out = ''
  let count = 0
  for (const ch of text) {
    if (count >= limit) break
    out += ch
    count += 1
  }
  return out
}

/**
 * Empty optional text becomes undefined so the run record remains parseable.
 */
function boundOptionalText(text: string | undefined, max: number): string | undefined {
  if (text === undefined || text.length === 0) return undefined
  return boundText(text, max)
}

function boundRun(record: SshRunRecord): SshRunRecord {
  const sessionId = boundOptionalText(record.sessionId, SSH_SESSION_ID_MAX_LENGTH)
  const branch = boundOptionalText(record.branch, SSH_BRANCH_MAX_LENGTH)
  const summary = boundOptionalText(record.summary, SSH_SUMMARY_MAX_LENGTH)
  const error = boundOptionalText(record.error, SSH_ERROR_MAX_LENGTH)
  const next: SshRunRecord = {
    runId: boundText(record.runId, 128),
    phase: record.phase,
    startedAt: record.startedAt,
  }
  if (record.finishedAt !== undefined) next.finishedAt = record.finishedAt
  if (record.exitCode !== undefined) next.exitCode = record.exitCode
  if (sessionId !== undefined) next.sessionId = sessionId
  if (record.bytes !== undefined) next.bytes = record.bytes
  if (branch !== undefined) next.branch = branch
  if (summary !== undefined) next.summary = summary
  if (error !== undefined) next.error = error
  if (record.followUps !== undefined) next.followUps = record.followUps
  if (record.executionId !== undefined) next.executionId = boundText(record.executionId, 128)
  if (record.lastActivityAt !== undefined) next.lastActivityAt = record.lastActivityAt
  if (record.errorCode !== undefined) next.errorCode = boundText(record.errorCode, 64)
  return next
}

function stripRunText(record: SshRunRecord): SshRunRecord {
  const stripped: SshRunRecord = {
    runId: record.runId,
    phase: record.phase,
    startedAt: record.startedAt,
  }
  if (record.finishedAt !== undefined) stripped.finishedAt = record.finishedAt
  if (record.exitCode !== undefined) stripped.exitCode = record.exitCode
  if (record.sessionId !== undefined) stripped.sessionId = record.sessionId
  if (record.bytes !== undefined) stripped.bytes = record.bytes
  if (record.followUps !== undefined) stripped.followUps = record.followUps
  if (record.executionId !== undefined) stripped.executionId = record.executionId
  if (record.lastActivityAt !== undefined) stripped.lastActivityAt = record.lastActivityAt
  return stripped
}

function boundPending(pending: SshPendingInstruction): SshPendingInstruction {
  const bounded: SshPendingInstruction = {
    kind: pending.kind,
    text: boundText(pending.text, SSH_PENDING_TEXT_MAX_LENGTH),
    queuedAt: pending.queuedAt,
  }
  if (pending.resumeSessionId !== undefined) bounded.resumeSessionId = boundText(pending.resumeSessionId, SSH_SESSION_ID_MAX_LENGTH)
  return bounded
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

export function sshLedgerPayloadBytes(payload: SshLedgerPayload): number {
  return jsonBytes(payload)
}

/**
 * Trim loss is ordered: bound text, drop oldest history, strip active-run text, drop
 * the active run and target, then finally the pending instruction. When `maxBytes`
 * is at least the minimal envelope size, the result is strictly below `maxBytes`.
 */
export function trimSshLedgerPayload(payload: SshLedgerPayload, options: SshLedgerTrimOptions = {}): SshLedgerPayload {
  const maxBytes = options.maxBytes ?? SSH_LEDGER_LIMIT_BYTES
  const maxHistory = Math.max(0, options.maxHistory ?? SSH_HISTORY_LIMIT)
  const initialHistory = payload.history.map(boundRun)
  const cappedHistory = initialHistory.length > maxHistory ? initialHistory.slice(initialHistory.length - maxHistory) : initialHistory
  const initialActiveRun = payload.activeRun === undefined ? undefined : boundRun(payload.activeRun)
  const initialTarget = payload.target
  let history: SshRunRecord[] = [...cappedHistory]
  let activeRun = initialActiveRun
  let target = initialTarget
  let pending = payload.pending === undefined ? undefined : boundPending(payload.pending)

  const encoder = new TextEncoder()
  const measure = (value: unknown): number => encoder.encode(JSON.stringify(value)).length

  const build = (records: SshRunRecord[]): SshLedgerPayload => {
    const next: SshLedgerPayload = { version: SSH_LEDGER_VERSION, updatedAt: payload.updatedAt, history: records }
    if (target !== undefined) next.target = target
    if (activeRun !== undefined) next.activeRun = activeRun
    if (pending !== undefined) next.pending = pending
    return next
  }

  const shrink = (budget: number): { value: SshLedgerPayload; bytes: number } => {
    const source = history
    let from = 0
    let candidate = build(source)
    let bytes = measure(candidate)
    while (bytes >= budget) {
      if (from < source.length) {
        // Removing the first array element drops its bytes plus one comma separator when others remain.
        bytes -= measure(source[from]) + (source.length - from > 1 ? 1 : 0)
        from += 1
        continue
      }
      if (activeRun !== undefined && (activeRun.branch !== undefined || activeRun.summary !== undefined || activeRun.error !== undefined)) {
        activeRun = stripRunText(activeRun)
      } else if (activeRun !== undefined) {
        activeRun = undefined
      } else if (target !== undefined) {
        target = undefined
      } else {
        break
      }
      candidate = build(source.slice(from))
      bytes = measure(candidate)
    }
    const value = build(source.slice(from))
    return { value, bytes: measure(value) }
  }

  const first = shrink(maxBytes)
  if (first.bytes < maxBytes || pending === undefined) return first.value
  pending = undefined
  history = [...cappedHistory]
  activeRun = initialActiveRun
  target = initialTarget
  return shrink(maxBytes).value
}

/**
 * Unknown pending-instruction members make the instruction unusable rather than guessed.
 */
function parsePendingInstruction(value: unknown): SshPendingInstruction | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const known = new Set(['kind', 'text', 'queuedAt', 'resumeSessionId'])
  if (Object.keys(record).some(key => !known.has(key))) return undefined
  const kind = record.kind === 'follow-up' || record.kind === 'rework' ? record.kind : undefined
  const text = typeof record.text === 'string' && record.text.trim() !== '' && record.text.length <= SSH_PENDING_TEXT_MAX_LENGTH
    ? record.text
    : undefined
  const queuedAt = typeof record.queuedAt === 'number' && Number.isFinite(record.queuedAt) ? record.queuedAt : undefined
  if (kind === undefined || text === undefined || queuedAt === undefined) return undefined
  const pending: SshPendingInstruction = { kind, text, queuedAt }
  if (record.resumeSessionId !== undefined) {
    const sessionId = typeof record.resumeSessionId === 'string' && record.resumeSessionId !== ''
      && record.resumeSessionId.length <= SSH_SESSION_ID_MAX_LENGTH
      ? record.resumeSessionId
      : undefined
    if (sessionId === undefined) return undefined
    pending.resumeSessionId = sessionId
  }
  return pending
}

/**
 * One malformed history entry or pending instruction is dropped without rejecting the payload.
 */
export function parseSshLedgerPayload(value: unknown): SshValidationResult<SshLedgerPayload> {
  const errors: SshValidationIssue[] = []
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, errors: [{ path: '', message: 'must be an object' }] }
  }
  const record = value as Record<string, unknown>
  if (record.version !== SSH_LEDGER_VERSION) {
    return { ok: false, errors: [{ path: 'version', message: `must be ${SSH_LEDGER_VERSION}` }] }
  }
  if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) {
    errors.push({ path: 'updatedAt', message: 'must be a finite millisecond timestamp' })
  }
  let target: SshTarget | undefined
  if (record.target !== undefined) {
    const parsed = parseSshTarget(record.target)
    if (parsed.ok) target = parsed.value
    else errors.push(...parsed.errors.map(issue => ({ path: issue.path === '' ? 'target' : `target.${issue.path}`, message: issue.message })))
  }
  let activeRun: SshRunRecord | undefined
  if (record.activeRun !== undefined) {
    const parsed = parseSshRunRecord(record.activeRun)
    if (parsed.ok) activeRun = parsed.value
    else errors.push(...parsed.errors.map(issue => ({ path: issue.path === '' ? 'activeRun' : `activeRun.${issue.path}`, message: issue.message })))
  }
  const history: SshRunRecord[] = []
  if (record.history !== undefined) {
    if (!Array.isArray(record.history)) {
      errors.push({ path: 'history', message: 'must be an array' })
    } else {
      for (const entry of record.history) {
        const parsed = parseSshRunRecord(entry)
        if (parsed.ok) history.push(parsed.value)
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  const payload: SshLedgerPayload = { version: SSH_LEDGER_VERSION, updatedAt: record.updatedAt as number, history }
  if (target !== undefined) payload.target = target
  if (activeRun !== undefined) payload.activeRun = activeRun
  const pending = parsePendingInstruction(record.pending)
  if (pending !== undefined) payload.pending = pending
  return { ok: true, value: payload }
}

/**
 * Create-dialog payloads carry only the parsed target and are read back before
 * reporting, so the board never stores a draft this build cannot decode.
 */
export function composeDraftPayload(target: SshTarget, updatedAt: number): SshLedgerPayload | undefined {
  const draft: SshLedgerPayload = { version: SSH_LEDGER_VERSION, updatedAt, history: [], target }
  return parseSshLedgerPayload(draft).ok ? draft : undefined
}
