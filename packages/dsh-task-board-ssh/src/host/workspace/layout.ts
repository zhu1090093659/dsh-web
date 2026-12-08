/**
 * Every path and ref derives from stateDir and runId, so a later process can collect
 * the same worktree; one bare cache is shared per source and host.
 */
import { createHash } from 'node:crypto'
import { isRunId } from '../../core/launcher.ts'
import type { SshWorkspaceRun } from '../../core/workspace.ts'
import { SshWorkspaceError } from './errors.ts'

export const RUN_BRANCH_PREFIX = 'dsh-task/'

const BASE_REF_PREFIX = 'refs/dsh-base/'

const CACHE_KEY_LENGTH = 16

const REF_UNSAFE_RUN_ID = /\.\.|\.lock$|^\.|\.$/

export interface GitWorkspaceLayout {
  stateDir: string
  runId: string
  reposDir: string
  cacheDir: string
  workspacesDir: string
  worktreeDir: string
  bundlesDir: string
  branch: string
  branchRef: string
  baseRef: string
}

/**
 * A digest avoids exposing credentials in clone URLs and keeps cache directory names
 * safe for paths and workspace ids.
 */
export function cacheKey(identity: string): string {
  return createHash('sha256').update(identity).digest('hex').slice(0, CACHE_KEY_LENGTH)
}

/**
 * Git additionally rejects `..`, edge dots and `.lock` in ref components.
 */
export function assertRefSafeRunId(runId: string): string {
  if (!isRunId(runId)) throw new SshWorkspaceError(`invalid run id: ${runId}`)
  if (REF_UNSAFE_RUN_ID.test(runId)) {
    throw new SshWorkspaceError(`the run id cannot name a git branch: ${runId}`)
  }
  return runId
}

export function assertRemoteDirectory(path: string, what: string): string {
  if (!path.startsWith('/')) throw new SshWorkspaceError(`${what} must be an absolute remote path: ${path}`)
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed === '') throw new SshWorkspaceError(`${what} cannot be the filesystem root`)
  return trimmed
}

export function gitWorkspaceLayout(run: SshWorkspaceRun, sourceIdentity: string): GitWorkspaceLayout {
  const stateDir = assertRemoteDirectory(run.stateDir, 'the remote state directory')
  const runId = assertRefSafeRunId(run.runId)
  const branch = `${RUN_BRANCH_PREFIX}${runId}`
  const reposDir = `${stateDir}/repos`
  const workspacesDir = `${stateDir}/workspaces`
  return {
    stateDir,
    runId,
    reposDir,
    cacheDir: `${reposDir}/${cacheKey(sourceIdentity)}`,
    workspacesDir,
    worktreeDir: `${workspacesDir}/${runId}`,
    bundlesDir: `${stateDir}/bundles`,
    branch,
    branchRef: `refs/heads/${branch}`,
    baseRef: `${BASE_REF_PREFIX}${runId}`,
  }
}
