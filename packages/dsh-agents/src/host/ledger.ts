import { closeSync, chmodSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AgentsError } from '../core/errors.ts'
import { agentsHomeDirectory } from './home.ts'
import {
  BRIEF_MAX_LENGTH,
  DESCRIPTION_MAX_LENGTH,
  DSH_AGENTS_SCHEMA_VERSION,
  HARNESS_ID_MAX_LENGTH,
  ID_MAX_LENGTH,
  isHarnessId,
  NAME_MAX_LENGTH,
  PIN_MAX_LENGTH,
  SQUAD_GOAL_MAX_LENGTH,
  isAgentsPermission,
  type MemberDefinition,
  type RunRecord,
  type TeamDefinition,
} from '../protocol.ts'

export const AGENTS_LEDGER_FILE = 'ledger.json'

export const AGENTS_LEDGER_LOCK_FILE = 'ledger.json.lock'

export const RUN_HISTORY_LIMIT = 200

export const HARNESS_RUN_HISTORY_FILE = 'harness-run-history.json'

const HARNESS_RUN_HISTORY_SCHEMA_VERSION = 1

const STALE_HARNESS_RUN_FAILURE = 'the host restarted while this harness run was in flight'

export interface AgentsLedgerDocument {
  schemaVersion: typeof DSH_AGENTS_SCHEMA_VERSION
  revision: number
  teams: TeamDefinition[]
  runs: RunRecord[]
}

export interface AgentsLedgerData {
  teams: TeamDefinition[]
  runs: RunRecord[]
}

export interface AgentsLedgerOptions {
  dir?: string
  now?: () => number
  pid?: number
}

function emptyDocument(): AgentsLedgerDocument {
  return { schemaVersion: DSH_AGENTS_SCHEMA_VERSION, revision: 0, teams: [], runs: [] }
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function optionalText(value: unknown, max: number): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= max)
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists under another user; only ESRCH proves it is gone.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Accept only rows exactly as written; malformed data makes the document corrupt. */
function readMemberRow(value: unknown, teamId: string): MemberDefinition | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!isText(row.id, ID_MAX_LENGTH) || row.teamId !== teamId) return undefined
  if (!isText(row.name, NAME_MAX_LENGTH)) return undefined
  if (!optionalText(row.preset, PIN_MAX_LENGTH) || !optionalText(row.model, PIN_MAX_LENGTH)) return undefined
  if (!optionalText(row.reasoningEffort, PIN_MAX_LENGTH) || !optionalText(row.brief, BRIEF_MAX_LENGTH)) return undefined
  if (!optionalText(row.harness, HARNESS_ID_MAX_LENGTH) || !optionalText(row.petId, 80)) return undefined
  if (row.permission !== undefined && !isAgentsPermission(row.permission)) return undefined
  if (!isTimestamp(row.createdAt) || !isTimestamp(row.updatedAt)) return undefined
  if (row.harness !== undefined) {
    if (!isHarnessId(row.harness)) return undefined
    if (row.preset !== undefined || row.permission !== undefined) return undefined
  }
  return {
    id: row.id,
    teamId,
    name: row.name,
    ...(row.preset === undefined ? {} : { preset: row.preset as string }),
    ...(row.harness === undefined ? {} : { harness: row.harness }),
    ...(row.permission === undefined ? {} : { permission: row.permission }),
    ...(row.model === undefined ? {} : { model: row.model as string }),
    ...(row.reasoningEffort === undefined ? {} : { reasoningEffort: row.reasoningEffort as string }),
    ...(row.brief === undefined ? {} : { brief: row.brief as string }),
    ...(row.petId === undefined ? {} : { petId: row.petId as string }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function readTeamRow(value: unknown): TeamDefinition | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!isText(row.id, ID_MAX_LENGTH) || !isText(row.name, NAME_MAX_LENGTH)) return undefined
  if (!optionalText(row.description, DESCRIPTION_MAX_LENGTH) || !optionalText(row.workspaceId, PIN_MAX_LENGTH)) return undefined
  if (!optionalText(row.leadPreset, PIN_MAX_LENGTH) || !optionalText(row.leadPetId, 80)) return undefined
  if (!optionalText(row.leadHarness, HARNESS_ID_MAX_LENGTH)) return undefined
  if (row.leadHarness !== undefined && (!isHarnessId(row.leadHarness) || row.leadPreset !== undefined)) return undefined
  if (row.order !== undefined && (typeof row.order !== 'number' || !Number.isInteger(row.order))) return undefined
  if (!isTimestamp(row.createdAt) || !isTimestamp(row.updatedAt)) return undefined
  if (!Array.isArray(row.members)) return undefined
  const members: MemberDefinition[] = []
  for (const candidate of row.members) {
    const member = readMemberRow(candidate, row.id)
    if (member === undefined) return undefined
    if (members.some(existing => existing.id === member.id)) return undefined
    members.push(member)
  }
  return {
    id: row.id,
    name: row.name,
    ...(row.description === undefined ? {} : { description: row.description as string }),
    ...(row.workspaceId === undefined ? {} : { workspaceId: row.workspaceId as string }),
    ...(row.leadPreset === undefined ? {} : { leadPreset: row.leadPreset as string }),
    ...(row.leadHarness === undefined ? {} : { leadHarness: row.leadHarness }),
    ...(row.leadPetId === undefined ? {} : { leadPetId: row.leadPetId as string }),
    ...(row.order === undefined ? {} : { order: row.order }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    members,
  }
}

export function readRunRow(value: unknown): RunRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!isText(row.id, ID_MAX_LENGTH) || !isText(row.teamId, ID_MAX_LENGTH)) return undefined
  if (!isTimestamp(row.createdAt)) return undefined
  if (row.status !== 'running' && row.status !== 'settled' && row.status !== 'failed') return undefined
  if (row.failure !== undefined && typeof row.failure !== 'string') return undefined
  if (row.kind !== undefined && row.kind !== 'member' && row.kind !== 'squad') return undefined
  const kind = row.kind ?? 'member'
  if (kind === 'member' && !isText(row.memberId, ID_MAX_LENGTH)) return undefined
  if (kind === 'squad' && row.memberId !== undefined) return undefined
  if (row.goal !== undefined && (typeof row.goal !== 'string' || row.goal.length > SQUAD_GOAL_MAX_LENGTH)) return undefined
  const hasSession = isText(row.sessionId, ID_MAX_LENGTH)
  if (row.sessionId !== undefined && !hasSession) return undefined
  const hasHarness = row.harness !== undefined
  if (hasHarness && !(typeof row.harness === 'string' && isHarnessId(row.harness))) return undefined
  if (!hasSession && !hasHarness) return undefined
  if (hasHarness && hasSession) return undefined
  return {
    id: row.id,
    teamId: row.teamId,
    ...(kind === 'squad' ? {} : { memberId: row.memberId as string }),
    ...(hasSession ? { sessionId: row.sessionId as string } : {}),
    ...(hasHarness ? { harness: row.harness as string } : {}),
    createdAt: row.createdAt,
    status: row.status,
    ...(row.failure === undefined ? {} : { failure: row.failure }),
    ...(kind === 'squad' ? { kind: 'squad' as const } : {}),
    ...(row.goal === undefined ? {} : { goal: row.goal }),
  }
}

function parseDocument(text: string): AgentsLedgerDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger is not valid JSON: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger is not a JSON object')
  }
  const document = parsed as Record<string, unknown>
  if (document.schemaVersion !== DSH_AGENTS_SCHEMA_VERSION) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger declares schema version ' + String(document.schemaVersion) + ', this build reads ' + String(DSH_AGENTS_SCHEMA_VERSION))
  }
  if (typeof document.revision !== 'number' || !Number.isInteger(document.revision) || document.revision < 0) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger carries no usable revision')
  }
  if (!Array.isArray(document.teams) || !Array.isArray(document.runs)) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger has no teams/runs arrays')
  }
  const teams: TeamDefinition[] = []
  for (const candidate of document.teams) {
    const team = readTeamRow(candidate)
    if (team === undefined) throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger holds a malformed team record')
    if (teams.some(existing => existing.id === team.id)) throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger holds a duplicate team id')
    teams.push(team)
  }
  const runs: RunRecord[] = []
  for (const candidate of document.runs) {
    const run = readRunRow(candidate)
    if (run === undefined) throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger holds a malformed run record')
    runs.push(run)
  }
  return { schemaVersion: DSH_AGENTS_SCHEMA_VERSION, revision: document.revision, teams, runs }
}

function mergeHarnessRuns(primary: readonly RunRecord[], secondary: readonly RunRecord[]): RunRecord[] {
  const seen = new Set<string>()
  const merged: RunRecord[] = []
  for (const run of [...primary, ...secondary]) {
    if (seen.has(run.id)) continue
    seen.add(run.id)
    const reconciled = run.status === 'running'
      ? { ...run, status: 'failed' as const, failure: STALE_HARNESS_RUN_FAILURE }
      : run
    merged.push(reconciled)
  }
  return merged.sort((a, b) => b.createdAt - a.createdAt).slice(0, RUN_HISTORY_LIMIT)
}

function readHarnessRunHistoryFile(file: string): RunRecord[] {
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion?: unknown; runs?: unknown } | null
    if (parsed === null || typeof parsed !== 'object' || parsed.schemaVersion !== HARNESS_RUN_HISTORY_SCHEMA_VERSION || !Array.isArray(parsed.runs)) return []
    const runs: RunRecord[] = []
    for (const candidate of parsed.runs) {
      const run = readRunRow(candidate)
      if (run === undefined || run.harness === undefined || run.sessionId !== undefined) return []
      runs.push(run)
    }
    return runs.slice(0, RUN_HISTORY_LIMIT)
  } catch {
    // Display history never disables squads; the next harness run write replaces it atomically.
    return []
  }
}

function commitHarnessRunHistory(file: string, runs: readonly RunRecord[], ownerPid: number): RunRecord[] {
  const bounded = runs.slice(0, RUN_HISTORY_LIMIT).map(run => structuredClone(run))
  commitLedgerFile(file, { schemaVersion: HARNESS_RUN_HISTORY_SCHEMA_VERSION, runs: bounded }, ownerPid)
  return bounded
}

export class AgentsLedger {
  readonly file: string
  readonly harnessRunsFile: string
  readonly lockFile: string
  readonly ownerPid: number

  private readonly now: () => number
  private readonly lockToken: string
  private lockFd: number | undefined
  private document: AgentsLedgerDocument
  private harnessRuns: RunRecord[]

  private constructor(directory: string, ownerPid: number, now: () => number, lockToken: string, lockFd: number, document: AgentsLedgerDocument, harnessRuns: RunRecord[]) {
    this.file = join(directory, AGENTS_LEDGER_FILE)
    this.harnessRunsFile = join(directory, HARNESS_RUN_HISTORY_FILE)
    this.lockFile = join(directory, AGENTS_LEDGER_LOCK_FILE)
    this.ownerPid = ownerPid
    this.now = now
    this.lockToken = lockToken
    this.lockFd = lockFd
    this.document = document
    this.harnessRuns = harnessRuns
  }

  /** Take the owner lock first; refuse a live owner or corrupt document. */
  static open(options: AgentsLedgerOptions = {}): AgentsLedger {
    const directory = options.dir ?? agentsHomeDirectory()
    const now = options.now ?? Date.now
    const ownerPid = options.pid ?? process.pid
    mkdirSync(directory, { recursive: true })
    const lockFile = join(directory, AGENTS_LEDGER_LOCK_FILE)
    const lockToken = ownerPid + '-' + now() + '-' + Math.random().toString(16).slice(2)
    const lockFd = acquireOwnerLock(lockFile, ownerPid, lockToken, now)
    try {
      const ledger = new AgentsLedger(directory, ownerPid, now, lockToken, lockFd, readDocument(join(directory, AGENTS_LEDGER_FILE)), [])
      // Materialize the document before the first write so permissions and revision exist.
      if (!existsSync(ledger.file)) ledger.commit()
      ledger.loadHarnessRuns(ownerPid)
      return ledger
    } catch (error) {
      closeLock(lockFd)
      try { unlinkSync(lockFile) } catch { /* Preserve the load error if lock cleanup also fails. */ }
      throw error
    }
  }

  get revision(): number {
    return this.document.revision
  }

  snapshot(): AgentsLedgerData {
    return { teams: structuredClone(this.document.teams), runs: structuredClone(this.document.runs) }
  }

  snapshotHarnessRuns(): RunRecord[] {
    return structuredClone(this.harnessRuns)
  }

  mutateHarnessRuns<T>(change: (runs: RunRecord[]) => T): T {
    if (this.lockFd === undefined) throw new AgentsError('ledger-owned', 'the dsh-agents ledger lock is no longer held by this instance')
    const draft = structuredClone(this.harnessRuns)
    const result = change(draft)
    this.harnessRuns = commitHarnessRunHistory(this.harnessRunsFile, draft, this.ownerPid)
    return result
  }

  /** Keep sessionless harness runs outside ledger.json so pre-harness builds still parse ledger.json runs. */
  private loadHarnessRuns(ownerPid: number): void {
    const stored = readHarnessRunHistoryFile(this.harnessRunsFile)
    const legacy = this.document.runs.filter(run => run.harness !== undefined)
    if (legacy.length > 0) {
      this.mutate((document) => {
        document.runs = document.runs.filter(run => run.harness === undefined)
      })
    }
    const merged = mergeHarnessRuns(legacy, stored)
    this.harnessRuns = merged.length > 0 ? commitHarnessRunHistory(this.harnessRunsFile, merged, ownerPid) : merged
  }

  mutate<T>(change: (document: AgentsLedgerDocument) => T): T {
    if (this.lockFd === undefined) throw new AgentsError('ledger-owned', 'the dsh-agents ledger lock is no longer held by this instance')
    const draft = structuredClone(this.document)
    const result = change(draft)
    draft.revision = this.document.revision + 1
    this.commitDocument(draft)
    this.document = draft
    return result
  }

  dispose(): void {
    if (this.lockFd === undefined) return
    closeLock(this.lockFd)
    this.lockFd = undefined
    try {
      const owner = JSON.parse(readFileSync(this.lockFile, 'utf8')) as { token?: unknown }
      if (owner.token === this.lockToken) unlinkSync(this.lockFile)
    } catch {
      // Never delete a lock that vanished or belongs to another owner.
    }
  }

  private commit(): void {
    this.commitDocument(this.document)
  }

  /** Fsync a pid-tagged temporary file, then rename it over the document. */
  private commitDocument(document: AgentsLedgerDocument): void {
    commitLedgerFile(this.file, document, this.ownerPid)
  }
}

/** Fsync a pid-tagged temporary file, then rename it over the document. */
export function commitLedgerFile(file: string, document: unknown, ownerPid: number): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = file + '.tmp-' + ownerPid
  let fd: number | undefined
  try {
    fd = openSync(temporary, 'w', 0o600)
    writeFileSync(fd, JSON.stringify(document, null, 2), { encoding: 'utf8' })
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    try { chmodSync(temporary, 0o600) } catch { /* Windows ACLs, not mode bits, govern access. */ }
    renameSync(temporary, file)
    try {
      const directoryFd = openSync(dirname(file), 'r')
      try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
    } catch {
      // Windows cannot fsync a directory handle; rename remains atomic.
    }
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(temporary) } catch { /* Cleanup is best-effort; preserve the write failure. */ }
    throw new AgentsError('ledger-write-failed', 'the dsh-agents ledger could not be written: ' + (error instanceof Error ? error.message : String(error)))
  }
}

function readDocument(file: string): AgentsLedgerDocument {
  if (!existsSync(file)) return emptyDocument()
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger could not be read: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (text.trim() === '') throw new AgentsError('ledger-corrupt', 'the dsh-agents ledger is empty')
  return parseDocument(text)
}

export function closeLock(fd: number): void {
  try { closeSync(fd) } catch { }
}

/** Reclaim only a dead owner lock; refuse a live owner. */
export function acquireOwnerLock(lockFile: string, pid: number, token: string, now: () => number): number {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600)
      writeFileSync(fd, JSON.stringify({ pid, token, startedAt: now() }), { encoding: 'utf8' })
      fsyncSync(fd)
      try { chmodSync(lockFile, 0o600) } catch { /* Windows ACLs govern access. */ }
      return fd
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') {
        throw new AgentsError('ledger-write-failed', 'the dsh-agents ledger lock could not be created: ' + (error instanceof Error ? error.message : String(error)))
      }
      let ownerPid: number | undefined
      try {
        const owner = JSON.parse(readFileSync(lockFile, 'utf8')) as { pid?: unknown }
        if (typeof owner.pid === 'number') ownerPid = owner.pid
      } catch {
        // An unreadable lock cannot admit anyone, whether it is a crash remnant or a foreign file.
        throw new AgentsError('ledger-owned', 'the dsh-agents ledger lock is unreadable: ' + lockFile)
      }
      if (ownerPid !== undefined && processIsAlive(ownerPid)) {
        throw new AgentsError('ledger-owned', 'the dsh-agents ledger is already owned by process ' + ownerPid)
      }
      try { unlinkSync(lockFile) } catch (unlinkError) {
        if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new AgentsError('ledger-write-failed', 'the stale dsh-agents ledger lock could not be removed: ' + (unlinkError instanceof Error ? unlinkError.message : String(unlinkError)))
        }
      }
    }
  }
  throw new AgentsError('ledger-owned', 'the dsh-agents ledger lock could not be acquired: ' + lockFile)
}
