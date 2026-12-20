import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { AgentsError } from '../core/errors.ts'
import {
  HARNESS_ADAPTER_MAX_LENGTH,
  HARNESS_ARG_MAX_LENGTH,
  HARNESS_ARGS_MAX,
  HARNESS_COMMAND_MAX_LENGTH,
  HARNESS_CWD_MAX_LENGTH,
  HARNESS_ENV_MAX,
  HARNESS_ENV_VALUE_MAX_LENGTH,
  HARNESS_MODEL_MAX_LENGTH,
  HARNESS_NAME_MAX_LENGTH,
  HARNESS_PERMISSION_MODES,
  HARNESS_TIMEOUT_MAX_MS,
  HARNESS_TIMEOUT_MIN_MS,
  HARNESS_TRANSPORTS,
  PIN_MAX_LENGTH,
  isAgyMagpieWrapperCommand,
  isCodexCliProfileName,
  isHarnessId,
  isValidHarnessSettings,
  type HarnessProfile,
  type HarnessTransport,
} from '../protocol.ts'
import { agentsHomeDirectory } from './home.ts'
import { acquireOwnerLock, closeLock, commitLedgerFile } from './ledger.ts'

export const HARNESS_LEDGER_FILE = 'harnesses.json'

export const HARNESS_LEDGER_LOCK_FILE = 'harnesses.json.lock'

export const HARNESS_LEDGER_SCHEMA_VERSION = 1 as const

export interface HarnessLedgerDocument {
  schemaVersion: typeof HARNESS_LEDGER_SCHEMA_VERSION
  revision: number
  harnesses: HarnessProfile[]
}

export interface HarnessLedgerOptions {
  dir?: string
  now?: () => number
  pid?: number
}

function emptyDocument(): HarnessLedgerDocument {
  return { schemaVersion: HARNESS_LEDGER_SCHEMA_VERSION, revision: 0, harnesses: [] }
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function optionalText(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined
  return typeof value === 'string' && value.length <= max ? value : undefined
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function readArgs(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > HARNESS_ARGS_MAX) return undefined
  const args: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length > HARNESS_ARG_MAX_LENGTH || item.includes('\u0000')) return undefined
    args.push(item)
  }
  return args
}

function readEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > HARNESS_ENV_MAX) return undefined
  const env: Record<string, string> = {}
  for (const [key, entry] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return undefined
    if (typeof entry !== 'string' || entry.length > HARNESS_ENV_VALUE_MAX_LENGTH || entry.includes('\u0000')) return undefined
    env[key] = entry
  }
  return env
}

function readHarnessRow(value: unknown): HarnessProfile | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!isHarnessId(row.id) || !isText(row.name, HARNESS_NAME_MAX_LENGTH)) return undefined
  if (!isText(row.adapter, HARNESS_ADAPTER_MAX_LENGTH) || typeof row.enabled !== 'boolean') return undefined
  const description = optionalText(row.description, 2_000)
  const command = optionalText(row.command, HARNESS_COMMAND_MAX_LENGTH)
  const model = optionalText(row.model, HARNESS_MODEL_MAX_LENGTH)
  const cwd = optionalText(row.cwd, HARNESS_CWD_MAX_LENGTH)
  const sshHost = optionalText(row.sshHost, PIN_MAX_LENGTH)
  if (row.description !== undefined && description === undefined) return undefined
  if (row.command !== undefined && command === undefined) return undefined
  if (row.model !== undefined && model === undefined) return undefined
  if (row.cwd !== undefined && cwd === undefined) return undefined
  if (row.sshHost !== undefined && sshHost === undefined) return undefined
  if (description?.includes('\u0000') || command?.includes('\u0000') || model?.includes('\u0000') || cwd?.includes('\u0000') || sshHost?.includes('\u0000')) return undefined
  if (typeof row.transport !== 'string' || !(HARNESS_TRANSPORTS as readonly string[]).includes(row.transport)) return undefined
  const transport = row.transport as HarnessTransport
  if (transport === 'ssh' && sshHost === undefined) return undefined
  const args = readArgs(row.args)
  if (row.args !== undefined && args === undefined) return undefined
  const env = readEnv(row.env)
  if (row.env !== undefined && env === undefined) return undefined
  if (row.timeoutMs !== undefined) {
    if (typeof row.timeoutMs !== 'number' || !Number.isInteger(row.timeoutMs) || row.timeoutMs < HARNESS_TIMEOUT_MIN_MS || row.timeoutMs > HARNESS_TIMEOUT_MAX_MS) return undefined
  }
  if (row.permissions !== undefined && (typeof row.permissions !== 'string' || !(HARNESS_PERMISSION_MODES as readonly string[]).includes(row.permissions))) return undefined
  const extraTextFields = [
    ['reasoningEffort', PIN_MAX_LENGTH],
    ['cliProfile', PIN_MAX_LENGTH],
    ['settingsPath', HARNESS_COMMAND_MAX_LENGTH],
    ['appDataDir', HARNESS_COMMAND_MAX_LENGTH],
    ['agent', PIN_MAX_LENGTH],
    ['sessionMode', PIN_MAX_LENGTH],
    ['authMethod', PIN_MAX_LENGTH],
  ] as const
  const extra: Partial<HarnessProfile> = {}
  for (const [key, max] of extraTextFields) {
    const raw = row[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string' || raw.length > max || raw.includes('\u0000')) return undefined
    if (key === 'cliProfile' && !isCodexCliProfileName(raw)) return undefined
    ;(extra as Record<string, string>)[key] = raw
  }
  if (row.settings !== undefined) {
    if (!isValidHarnessSettings(row.settings)) return undefined
    if (Object.keys(row.settings).length > 0) extra.settings = row.settings
  }
  if (row.adapter === 'antigravity' && isAgyMagpieWrapperCommand(command) && ((extra.settingsPath !== undefined && extra.settingsPath !== '') || extra.settings !== undefined)) return undefined
  if (!isTimestamp(row.createdAt) || !isTimestamp(row.updatedAt)) return undefined
  return {
    id: row.id,
    name: row.name,
    adapter: row.adapter,
    ...(description === undefined ? {} : { description }),
    enabled: row.enabled,
    ...(command === undefined ? {} : { command }),
    ...(model === undefined ? {} : { model }),
    ...(args === undefined ? {} : { args }),
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
    transport,
    ...(sshHost === undefined ? {} : { sshHost }),
    ...(row.timeoutMs === undefined ? {} : { timeoutMs: row.timeoutMs as number }),
    ...(row.permissions === undefined ? {} : { permissions: row.permissions as HarnessProfile['permissions'] }),
    ...extra,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function parseDocument(text: string): HarnessLedgerDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger is not valid JSON: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger is not a JSON object')
  }
  const document = parsed as Record<string, unknown>
  if (document.schemaVersion !== HARNESS_LEDGER_SCHEMA_VERSION) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger declares schema version ' + String(document.schemaVersion) + ', this build reads ' + String(HARNESS_LEDGER_SCHEMA_VERSION))
  }
  if (typeof document.revision !== 'number' || !Number.isInteger(document.revision) || document.revision < 0) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger carries no usable revision')
  }
  if (!Array.isArray(document.harnesses)) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger has no harnesses array')
  }
  const harnesses: HarnessProfile[] = []
  for (const candidate of document.harnesses) {
    const harness = readHarnessRow(candidate)
    if (harness === undefined) throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger holds a malformed harness record')
    if (harnesses.some(existing => existing.id === harness.id)) throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger holds a duplicate harness id')
    harnesses.push(harness)
  }
  return { schemaVersion: HARNESS_LEDGER_SCHEMA_VERSION, revision: document.revision, harnesses }
}

function readDocument(file: string): HarnessLedgerDocument {
  if (!existsSync(file)) return emptyDocument()
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger could not be read: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (text.trim() === '') throw new AgentsError('ledger-corrupt', 'the dsh-agents harness ledger is empty')
  return parseDocument(text)
}

/** One JSON file beside the squad ledger; the same owner lock serializes both processes. */
export class HarnessLedger {
  readonly file: string
  readonly lockFile: string
  readonly ownerPid: number

  private readonly now: () => number
  private readonly lockToken: string
  private lockFd: number | undefined
  private document: HarnessLedgerDocument

  private constructor(directory: string, ownerPid: number, now: () => number, lockToken: string, lockFd: number, document: HarnessLedgerDocument) {
    this.file = join(directory, HARNESS_LEDGER_FILE)
    this.lockFile = join(directory, HARNESS_LEDGER_LOCK_FILE)
    this.ownerPid = ownerPid
    this.now = now
    this.lockToken = lockToken
    this.lockFd = lockFd
    this.document = document
  }

  static open(options: HarnessLedgerOptions = {}): HarnessLedger {
    const directory = options.dir ?? agentsHomeDirectory()
    const now = options.now ?? Date.now
    const ownerPid = options.pid ?? process.pid
    mkdirSync(directory, { recursive: true })
    const lockFile = join(directory, HARNESS_LEDGER_LOCK_FILE)
    const lockToken = ownerPid + '-' + now() + '-' + Math.random().toString(16).slice(2)
    const lockFd = acquireOwnerLock(lockFile, ownerPid, lockToken, now)
    try {
      const ledger = new HarnessLedger(directory, ownerPid, now, lockToken, lockFd, readDocument(join(directory, HARNESS_LEDGER_FILE)))
      if (!existsSync(ledger.file)) ledger.commit()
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

  snapshot(): HarnessProfile[] {
    return structuredClone(this.document.harnesses)
  }

  mutate<T>(change: (harnesses: HarnessProfile[]) => T): T {
    if (this.lockFd === undefined) throw new AgentsError('ledger-owned', 'the harness ledger lock is no longer held by this instance')
    const harnesses = structuredClone(this.document.harnesses)
    const result = change(harnesses)
    const next: HarnessLedgerDocument = {
      schemaVersion: HARNESS_LEDGER_SCHEMA_VERSION,
      revision: this.document.revision + 1,
      harnesses,
    }
    commitLedgerFile(this.file, next, this.ownerPid)
    this.document = next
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
    commitLedgerFile(this.file, this.document, this.ownerPid)
  }
}
