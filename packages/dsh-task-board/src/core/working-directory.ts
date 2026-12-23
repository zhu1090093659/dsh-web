export interface WorkingDirectoryHostRef {
  readonly id: string
  readonly cwd: string
}

export function parseWorkingDirectoryHost(value: unknown): WorkingDirectoryHostRef | null {
  if (typeof value !== 'object' || value === null) return null
  const id = (value as { id?: unknown }).id
  const cwd = (value as { cwd?: unknown }).cwd
  if (typeof id !== 'string' || id === '' || typeof cwd !== 'string' || cwd === '') return null
  return { id, cwd }
}

export function resolveLocalWorkingDirectory(workingDirectory: unknown, fallbackCwd: string | undefined): string | undefined {
  return typeof workingDirectory === 'string' && workingDirectory !== '' ? workingDirectory : fallbackCwd
}

export function resolveExecutionWorkingDirectory(
  workingDirectory: unknown,
  workingDirectoryHost: unknown,
  fallbackCwd: string | undefined,
): string | undefined {
  const host = parseWorkingDirectoryHost(workingDirectoryHost)
  return host !== null ? host.cwd : resolveLocalWorkingDirectory(workingDirectory, fallbackCwd)
}

interface SessionDirectoryRowLike {
  cwd?: unknown
  projectionValues?: unknown
}

interface SessionDirectorySnapshotLike {
  byId?: Readonly<Record<string, SessionDirectoryRowLike | undefined>> | undefined
  projectionsBySession?: Readonly<Record<string, { values?: unknown } | undefined>> | undefined
}

export interface SessionDirectoryFacts {
  /** Session's local directory: `workingDirectory` projection, else header/summary `cwd`. */
  readonly localDirectory: string | undefined
  /** Directory tool calls run in: selected host's `cwd` when `workingDirectoryHost` is set, else `localDirectory`. */
  readonly executionDirectory: string | undefined
  readonly host: WorkingDirectoryHostRef | null
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

export function sessionDirectoryFactsFromList(snapshot: SessionDirectorySnapshotLike, sessionId: string): SessionDirectoryFacts {
  const row = snapshot.byId !== undefined && Object.hasOwn(snapshot.byId, sessionId) ? snapshot.byId[sessionId] : undefined
  const entry = snapshot.projectionsBySession !== undefined && Object.hasOwn(snapshot.projectionsBySession, sessionId)
    ? snapshot.projectionsBySession[sessionId]
    : undefined
  const fullValues = entry?.values
  const summaryValues = row?.projectionValues
  const workingDirectory = fieldOf(fullValues, 'workingDirectory') ?? fieldOf(summaryValues, 'workingDirectory')
  const workingDirectoryHost = fieldOf(fullValues, 'workingDirectoryHost')
  const rowCwd = row?.cwd
  const headerCwd = typeof rowCwd === 'string' && rowCwd !== '' ? rowCwd : undefined
  return {
    localDirectory: resolveLocalWorkingDirectory(workingDirectory, headerCwd),
    executionDirectory: resolveExecutionWorkingDirectory(workingDirectory, workingDirectoryHost, headerCwd),
    host: parseWorkingDirectoryHost(workingDirectoryHost),
  }
}
