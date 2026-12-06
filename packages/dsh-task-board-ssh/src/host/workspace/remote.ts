/**
 * All strategy commands go through dshSsh so runs share configured credentials and
 * pools; transport failures use the workspace error type so they never read as missing.
 */
import type { DshSshExecResult } from '../../core/contract.ts'
import { shellQuote } from '../../core/shell.ts'
import type { SshWorkspaceRun } from '../../core/workspace.ts'
import { SshWorkspaceError, boundedLine } from './errors.ts'

/**
 * Cancellation is not a workspace failure.
 */
function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function transportFailure(what: string, error: unknown): SshWorkspaceError {
  const detail = boundedLine(error instanceof Error ? error.message : String(error)) ?? 'unknown failure'
  return new SshWorkspaceError(`${what}: ${detail}`, { cause: error })
}

function describeExecResult(result: DshSshExecResult): string {
  if (result.error !== undefined && result.error !== '') return boundedLine(result.error) ?? 'the connection failed'
  if (result.timedOut) return 'the command timed out'
  const stderr = boundedLine(result.stderr)
  if (stderr !== undefined) return stderr
  return result.exitCode === null ? 'the command exited without a code' : `the command exited with ${result.exitCode}`
}

/**
 * Workspace commands allow five minutes for large clones and pushes.
 */
export const WORKSPACE_COMMAND_TIMEOUT_MS = 300_000

/**
 * Embedded clone-URL credentials are redacted before errors are surfaced.
 */
export function redactGitUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username === '' && parsed.password === '') return url
    parsed.username = '***'
    parsed.password = ''
    return parsed.toString()
  } catch {
    return url.replace(/\/\/[^/\s@]+@/g, '//***@')
  }
}

export async function execRemote(
  run: SshWorkspaceRun,
  command: string,
  timeoutMs = WORKSPACE_COMMAND_TIMEOUT_MS,
): Promise<DshSshExecResult> {
  try {
    return await run.ssh.exec(run.host, command, {
      timeoutMs,
      ...(run.signal === undefined ? {} : { signal: run.signal }),
    })
  } catch (error) {
    if (isAbort(error)) throw error
    throw transportFailure(`running a command on ${run.host} failed`, error)
  }
}

export async function execRemoteChecked(
  run: SshWorkspaceRun,
  command: string,
  what: string,
): Promise<DshSshExecResult> {
  const result = await execRemote(run, command)
  if (result.success) return result
  throw new SshWorkspaceError(`${what} failed on ${run.host}: ${describeExecResult(result)}`)
}

/**
 * A probe's non-zero exit is an answer, not a workspace failure.
 */
export async function probeRemote(run: SshWorkspaceRun, command: string): Promise<boolean> {
  const result = await execRemote(run, command)
  if (result.error !== undefined && result.error !== '') {
    throw new SshWorkspaceError(`cannot reach ${run.host}: ${boundedLine(result.error) ?? 'the connection failed'}`)
  }
  return result.success
}

export async function uploadToHost(run: SshWorkspaceRun, localPath: string, remotePath: string): Promise<void> {
  try {
    await run.ssh.upload(run.host, localPath, remotePath)
  } catch (error) {
    if (isAbort(error)) throw error
    throw transportFailure(`sending ${localPath} to ${remotePath} on ${run.host} failed`, error)
  }
}

export async function downloadFromHost(run: SshWorkspaceRun, remotePath: string, localPath: string): Promise<void> {
  try {
    await run.ssh.download(run.host, remotePath, localPath)
  } catch (error) {
    if (isAbort(error)) throw error
    throw transportFailure(`bringing ${remotePath} back from ${run.host} failed`, error)
  }
}

/**
 * Temporary-bundle cleanup is best effort so a broken connection cannot fail a finished run.
 */
export async function removeRemoteFile(run: SshWorkspaceRun, path: string): Promise<void> {
  try {
    await execRemote(run, removeFileCommand(path))
  } catch {
  }
}

/**
 * File removal is the sole command composed outside `core/shell.ts`, which owns directory removal.
 */
export function removeFileCommand(path: string): string {
  return `rm -f ${shellQuote(path)}`
}
