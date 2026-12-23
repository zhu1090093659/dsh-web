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

export function resolveWorkingDirectory(projected: unknown, fallback: string | undefined): string | undefined {
  return typeof projected === 'string' && projected !== '' ? projected : fallback
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined
}

export interface SessionWorkingPaths {
  /** Local session directory: `workingDirectory` projection, then `cwd` (`header.cwd`/page cwd), then `projectPath`. */
  readonly localDirectory: string
  /** Tool-call execution directory: `host.cwd` when `workingDirectoryHost` is selected, else `localDirectory`. */
  readonly executionDirectory: string
  readonly host: WorkingDirectoryHostRef | null
}

export function resolveSessionWorkingPaths(source: {
  workingDirectory?: unknown
  workingDirectoryHost?: unknown
  cwd?: string
  projectPath?: string
}): SessionWorkingPaths {
  const fallback = nonEmpty(source.cwd) ?? nonEmpty(source.projectPath)
  const localDirectory = resolveWorkingDirectory(source.workingDirectory, fallback) ?? ''
  const host = parseWorkingDirectoryHost(source.workingDirectoryHost)
  return {
    localDirectory,
    executionDirectory: host !== null ? host.cwd : localDirectory,
    host,
  }
}

export function localWorkingDirectoryOf(source: {
  workingDirectory?: unknown
  cwd?: string
  projectPath?: string
}): string {
  return resolveSessionWorkingPaths(source).localDirectory
}

export function localSessionWorkingDirectory(
  summary: { cwd?: unknown; projectionValues?: unknown } | undefined,
  fullValues?: unknown,
): string | undefined {
  if (summary === undefined) return undefined
  const full = fullValues !== null && typeof fullValues === 'object'
    ? (fullValues as Record<string, unknown>).workingDirectory
    : undefined
  const summaryProjected = summary.projectionValues !== null && typeof summary.projectionValues === 'object'
    ? (summary.projectionValues as Record<string, unknown>).workingDirectory
    : undefined
  const cwd = typeof summary.cwd === 'string' && summary.cwd !== '' ? summary.cwd : undefined
  return resolveWorkingDirectory(full ?? summaryProjected, cwd)
}
