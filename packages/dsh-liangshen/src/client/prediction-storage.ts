import {
  PREDICTION_FEEDBACK_ITEM_MAX_CHARS,
  PREDICTION_FEEDBACK_MAX_ITEMS_PER_KIND,
  PREDICTION_MAX_CANDIDATES,
  PREDICTION_MAX_SESSION_ID_CHARS,
  PREDICTION_MODEL_MAX_LENGTH,
  normalizeCandidates,
  type PredictionFeedbackInput,
} from '../core/prediction.ts'

export const PREDICTION_STORAGE_KEY = 'dsh.liangshen.prediction.v1'
export const PREDICTION_STORAGE_VERSION = 1
export const PREDICTION_STORAGE_MAX_SESSIONS = 64
export const PREDICTION_STORAGE_MAX_CHARS = 512 * 1024
const MAX_SIGNATURE_CHARS = 1_024
export const PREDICTION_FEEDBACK_STORAGE_KEY = 'dsh.liangshen.prediction-feedback.v1'
export const PREDICTION_FEEDBACK_STORAGE_VERSION = 1
export const PREDICTION_FEEDBACK_MAX_ENTRIES = 24
export const PREDICTION_FEEDBACK_STORAGE_MAX_CHARS = 32 * 1024
export const PREDICTION_FEEDBACK_WORKSPACE_MAX_CHARS = 1_024

export type PredictionFeedbackAction = 'adopted' | 'dismissed'

export interface PersistedPredictionFeedback {
  readonly workspace: string
  readonly sessionId: string
  readonly candidate: string
  readonly action: PredictionFeedbackAction
  readonly updatedAt: number
}

export interface PredictionFeedbackStoreOptions {
  readonly storage?: StorageLike | null
  readonly now?: () => number
  readonly maxEntries?: number
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface PersistedPredictionRecord {
  readonly sessionId: string
  readonly turn: number
  readonly seq: number
  readonly signature: string
  readonly effectiveRoute: string
  readonly candidates: readonly string[]
  readonly visible: boolean
  readonly dismissed: boolean
  readonly consumed: boolean
  readonly updatedAt: number
}

export type NewPersistedPredictionRecord = Omit<PersistedPredictionRecord, 'updatedAt'>

export interface PredictionStorageOptions {
  readonly storage?: StorageLike | null
  readonly now?: () => number
  readonly maxSessions?: number
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function isSessionKey(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= PREDICTION_MAX_SESSION_ID_CHARS
    && !hasControlChars(value)
}

function isSafeIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function defaultLocalStorage(): StorageLike | undefined {
  try {
    const storage = globalThis.localStorage
    if (storage !== undefined && storage !== null
      && typeof storage.getItem === 'function' && typeof storage.setItem === 'function' && typeof storage.removeItem === 'function') {
      return storage
    }
  } catch {
  }
  return undefined
}

/** Strictly validates one entry and returns a fresh detached object with only the contracted fields. */
export function parsePersistedPredictionRecord(value: unknown, expectedSessionId?: string): PersistedPredictionRecord | undefined {
  if (!isPlainRecord(value)) return undefined
  if (!isSessionKey(value.sessionId)) return undefined
  if (expectedSessionId !== undefined && value.sessionId !== expectedSessionId) return undefined
  if (!isSafeIndex(value.turn) || !isSafeIndex(value.seq)) return undefined
  if (typeof value.signature !== 'string' || value.signature.length === 0 || value.signature.length > MAX_SIGNATURE_CHARS || hasControlChars(value.signature)) return undefined
  if (typeof value.effectiveRoute !== 'string' || value.effectiveRoute.length > PREDICTION_MODEL_MAX_LENGTH || hasControlChars(value.effectiveRoute)) return undefined
  if (!Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > PREDICTION_MAX_CANDIDATES) return undefined
  const rawCandidates: unknown[] = value.candidates
  const cleaned = normalizeCandidates(rawCandidates, PREDICTION_MAX_CANDIDATES)
  if (cleaned.length !== rawCandidates.length || !cleaned.every((item, index) => item === rawCandidates[index])) return undefined
  if (typeof value.visible !== 'boolean' || typeof value.dismissed !== 'boolean' || typeof value.consumed !== 'boolean') return undefined
  const comboValid = (value.visible && !value.dismissed && !value.consumed)
    || (!value.visible && value.dismissed && !value.consumed)
    || (!value.visible && !value.dismissed && value.consumed)
  if (!comboValid) return undefined
  if (!isSafeIndex(value.updatedAt)) return undefined
  return {
    sessionId: value.sessionId,
    turn: value.turn,
    seq: value.seq,
    signature: value.signature,
    effectiveRoute: value.effectiveRoute,
    candidates: [...cleaned],
    visible: value.visible,
    dismissed: value.dismissed,
    consumed: value.consumed,
    updatedAt: value.updatedAt,
  }
}

/** Parses a bounded, versioned envelope and keeps at most maxSessions newest valid records ordered oldest-first. */
export function parsePredictionStorageEnvelope(raw: string | null, maxSessions = PREDICTION_STORAGE_MAX_SESSIONS): Map<string, PersistedPredictionRecord> {
  const cap = Number.isSafeInteger(maxSessions) && maxSessions >= 1 ? Math.min(maxSessions, PREDICTION_STORAGE_MAX_SESSIONS) : PREDICTION_STORAGE_MAX_SESSIONS
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PREDICTION_STORAGE_MAX_CHARS) return new Map()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Map()
  }
  if (!isPlainRecord(parsed) || parsed.version !== PREDICTION_STORAGE_VERSION || !isPlainRecord(parsed.entries)) return new Map()
  const keys = Object.keys(parsed.entries).slice(0, cap * 8)
  const valid: PersistedPredictionRecord[] = []
  for (const key of keys) {
    const record = parsePersistedPredictionRecord(parsed.entries[key], key)
    if (record !== undefined) valid.push(record)
  }
  valid.sort((a, b) => a.updatedAt - b.updatedAt)
  const newest = valid.length > cap ? valid.slice(valid.length - cap) : valid
  return new Map(newest.map(record => [record.sessionId, record] as const))
}

/** Browser-local candidate persistence: versioned, schema-checked, bounded to 64 sessions, and safe on storage errors. */
export class PredictionStorageStore {
  private readonly storage: StorageLike | undefined
  private readonly now: () => number
  private readonly maxSessions: number
  private readonly records: Map<string, PersistedPredictionRecord>

  constructor(options: PredictionStorageOptions = {}) {
    this.storage = options.storage !== undefined ? (options.storage ?? undefined) : defaultLocalStorage()
    this.now = options.now ?? (() => Date.now())
    this.maxSessions = typeof options.maxSessions === 'number' && Number.isSafeInteger(options.maxSessions) && options.maxSessions >= 1
      ? Math.min(options.maxSessions, PREDICTION_STORAGE_MAX_SESSIONS)
      : PREDICTION_STORAGE_MAX_SESSIONS
    let initialRaw: string | null = null
    try {
      initialRaw = this.storage?.getItem(PREDICTION_STORAGE_KEY) ?? null
    } catch {
      initialRaw = null
    }
    this.records = parsePredictionStorageEnvelope(initialRaw, this.maxSessions)
  }

  private stampNow(): number {
    try {
      const value = this.now()
      return isSafeIndex(value) ? value : 0
    } catch {
      return 0
    }
  }

  read(sessionId: string): PersistedPredictionRecord | undefined {
    if (!isSessionKey(sessionId)) return undefined
    const record = this.records.get(sessionId)
    return record === undefined ? undefined : { ...record, candidates: [...record.candidates] }
  }

  save(input: NewPersistedPredictionRecord): void {
    const candidate = parsePersistedPredictionRecord({ ...input, candidates: [...input.candidates], updatedAt: this.stampNow() })
    if (candidate === undefined) return
    this.records.delete(candidate.sessionId)
    this.records.set(candidate.sessionId, candidate)
    this.evictAndPersist()
  }

  clear(sessionId: string): void {
    if (!isSessionKey(sessionId) || !this.records.delete(sessionId)) return
    this.evictAndPersist()
  }

  private evictAndPersist(): void {
    while (this.records.size > this.maxSessions) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
    }
    let serialized = this.serialize()
    while (serialized.length > PREDICTION_STORAGE_MAX_CHARS && this.records.size > 0) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
      serialized = this.serialize()
    }
    if (this.storage === undefined || serialized.length > PREDICTION_STORAGE_MAX_CHARS) return
    try {
      if (this.records.size === 0) this.storage.removeItem(PREDICTION_STORAGE_KEY)
      else this.storage.setItem(PREDICTION_STORAGE_KEY, serialized)
    } catch {
    }
  }

  private serialize(): string {
    return JSON.stringify({ version: PREDICTION_STORAGE_VERSION, entries: Object.fromEntries(this.records) })
  }
}

export function isValidPredictionWorkspace(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim() !== ''
    && value.length <= PREDICTION_FEEDBACK_WORKSPACE_MAX_CHARS
    && !hasControlChars(value)
}

function feedbackKey(workspace: string, candidate: string): string {
  return workspace + '\u0000' + candidate
}

export function parsePersistedPredictionFeedback(value: unknown): PersistedPredictionFeedback | undefined {
  if (!isPlainRecord(value)) return undefined
  if (!isValidPredictionWorkspace(value.workspace) || !isSessionKey(value.sessionId)) return undefined
  if (typeof value.candidate !== 'string' || value.candidate.trim() === ''
    || value.candidate.length > PREDICTION_FEEDBACK_ITEM_MAX_CHARS || hasControlChars(value.candidate)) return undefined
  if (value.action !== 'adopted' && value.action !== 'dismissed') return undefined
  if (!isSafeIndex(value.updatedAt)) return undefined
  return {
    workspace: value.workspace,
    sessionId: value.sessionId,
    candidate: value.candidate,
    action: value.action,
    updatedAt: value.updatedAt,
  }
}

export function parsePredictionFeedbackEnvelope(raw: string | null, maxEntries = PREDICTION_FEEDBACK_MAX_ENTRIES): PersistedPredictionFeedback[] {
  const cap = Number.isSafeInteger(maxEntries) && maxEntries >= 1 ? Math.min(maxEntries, PREDICTION_FEEDBACK_MAX_ENTRIES) : PREDICTION_FEEDBACK_MAX_ENTRIES
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PREDICTION_FEEDBACK_STORAGE_MAX_CHARS) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!isPlainRecord(parsed) || parsed.version !== PREDICTION_FEEDBACK_STORAGE_VERSION || !Array.isArray(parsed.entries)) return []
  if (Object.keys(parsed).some(key => key !== 'version' && key !== 'entries')) return []
  const map = new Map<string, PersistedPredictionFeedback>()
  for (const entry of parsed.entries.slice(0, cap * 8)) {
    const valid = parsePersistedPredictionFeedback(entry)
    if (valid === undefined) continue
    const key = feedbackKey(valid.workspace, valid.candidate)
    map.delete(key)
    map.set(key, valid)
  }
  const ordered = [...map.values()].sort((a, b) => a.updatedAt - b.updatedAt)
  return ordered.length > cap ? ordered.slice(ordered.length - cap) : ordered
}

/** Browser-local candidate feedback: independent versioned key, max 24 latest-action entries, workspace-isolated, error-safe. */
export class PredictionFeedbackStore {
  private readonly storage: StorageLike | undefined
  private readonly now: () => number
  private readonly maxEntries: number
  private readonly records = new Map<string, PersistedPredictionFeedback>()

  constructor(options: PredictionFeedbackStoreOptions = {}) {
    this.storage = options.storage !== undefined ? (options.storage ?? undefined) : defaultLocalStorage()
    this.now = options.now ?? (() => Date.now())
    this.maxEntries = typeof options.maxEntries === 'number' && Number.isSafeInteger(options.maxEntries) && options.maxEntries >= 1
      ? Math.min(options.maxEntries, PREDICTION_FEEDBACK_MAX_ENTRIES)
      : PREDICTION_FEEDBACK_MAX_ENTRIES
    let initialRaw: string | null = null
    try {
      initialRaw = this.storage?.getItem(PREDICTION_FEEDBACK_STORAGE_KEY) ?? null
    } catch {
      initialRaw = null
    }
    for (const entry of parsePredictionFeedbackEnvelope(initialRaw, this.maxEntries)) {
      this.records.set(feedbackKey(entry.workspace, entry.candidate), entry)
    }
  }

  private stampNow(): number {
    try {
      const value = this.now()
      return isSafeIndex(value) ? value : 0
    } catch {
      return 0
    }
  }

  record(workspace: string, sessionId: string, candidate: string, action: PredictionFeedbackAction): void {
    const entry = parsePersistedPredictionFeedback({ workspace, sessionId, candidate, action, updatedAt: this.stampNow() })
    if (entry === undefined) return
    const key = feedbackKey(entry.workspace, entry.candidate)
    this.records.delete(key)
    this.records.set(key, entry)
    this.evictAndPersist()
  }

  recordAdopted(workspace: string, sessionId: string, candidate: string): void {
    this.record(workspace, sessionId, candidate, 'adopted')
  }

  recordDismissed(workspace: string, sessionId: string, candidates: readonly string[]): void {
    for (const candidate of candidates.slice(0, PREDICTION_MAX_CANDIDATES)) {
      this.record(workspace, sessionId, candidate, 'dismissed')
    }
  }

  list(): PersistedPredictionFeedback[] {
    return [...this.records.values()].map(entry => ({ ...entry }))
  }

  select(workspace: string | undefined, perKind = PREDICTION_FEEDBACK_MAX_ITEMS_PER_KIND): PredictionFeedbackInput {
    const cap = Number.isSafeInteger(perKind) && perKind >= 1
      ? Math.min(perKind, PREDICTION_FEEDBACK_MAX_ITEMS_PER_KIND)
      : PREDICTION_FEEDBACK_MAX_ITEMS_PER_KIND
    const adopted: string[] = []
    const dismissed: string[] = []
    if (!isValidPredictionWorkspace(workspace)) return { adopted, dismissed }
    const ordered = [...this.records.values()].reverse()
    for (const entry of ordered) {
      if (entry.workspace !== workspace) continue
      if (entry.action === 'adopted' && adopted.length < cap) adopted.push(entry.candidate)
      else if (entry.action === 'dismissed' && dismissed.length < cap) dismissed.push(entry.candidate)
      if (adopted.length >= cap && dismissed.length >= cap) break
    }
    return { adopted, dismissed }
  }

  private evictAndPersist(): void {
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
    }
    let serialized = JSON.stringify({
      version: PREDICTION_FEEDBACK_STORAGE_VERSION,
      entries: [...this.records.values()],
    })
    while (serialized.length > PREDICTION_FEEDBACK_STORAGE_MAX_CHARS && this.records.size > 0) {
      const oldest = this.records.keys().next().value
      if (oldest === undefined) break
      this.records.delete(oldest)
      serialized = JSON.stringify({
        version: PREDICTION_FEEDBACK_STORAGE_VERSION,
        entries: [...this.records.values()],
      })
    }
    if (this.storage === undefined || serialized.length > PREDICTION_FEEDBACK_STORAGE_MAX_CHARS) return
    try {
      if (this.records.size === 0) this.storage.removeItem(PREDICTION_FEEDBACK_STORAGE_KEY)
      else this.storage.setItem(PREDICTION_FEEDBACK_STORAGE_KEY, serialized)
    } catch {
    }
  }
}
