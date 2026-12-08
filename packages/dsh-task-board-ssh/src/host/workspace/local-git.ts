/**
 * Local git always uses `execFile` argument vectors. `stash create` and `fetch` add
 * objects and refs without changing the working tree, index, stash list or FETCH_HEAD.
 */
import { execFile } from 'node:child_process'
import { SshWorkspaceError, boundedLine } from './errors.ts'

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024

const COMMIT_RE = /^[0-9a-f]{40,64}$/

export interface LocalWorkspaceSnapshot {
  head: string
  /**
   * Dirty snapshots use the stash commit; clean repositories use `head`.
   */
  base: string
  dirty: boolean
}

function describeGitFailure(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr
  if (typeof stderr === 'string') {
    const line = boundedLine(stderr)
    if (line !== undefined) return line
  }
  const message = error instanceof Error ? error.message : String(error)
  return boundedLine(message) ?? 'unknown failure'
}

export async function runLocalGit(repository: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const argv = ['--no-pager', '-C', repository, ...args]
  return await new Promise<string>((resolve, reject) => {
    execFile('git', argv, { encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES, signal }, (error, stdout) => {
      if (error === null) {
        resolve(stdout)
        return
      }
      if (error.name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR') {
        reject(error)
        return
      }
      reject(new SshWorkspaceError(`git ${args.join(' ')} failed: ${describeGitFailure(error)}`, { cause: error }))
    })
  })
}

export async function assertLocalWorkTree(repository: string, signal?: AbortSignal): Promise<void> {
  const inside = (await runLocalGit(repository, ['rev-parse', '--is-inside-work-tree'], signal)).trim()
  if (inside !== 'true') throw new SshWorkspaceError(`the local workspace is not a git work tree: ${repository}`)
}

/**
 * Ignored files are excluded so directories such as `node_modules` do not distort the count.
 */
export async function countUntrackedFiles(repository: string, signal?: AbortSignal): Promise<number> {
  const listing = await runLocalGit(repository, ['ls-files', '--others', '--exclude-standard', '-z'], signal)
  return listing.split('\u0000').filter(entry => entry !== '').length
}

function assertCommit(commit: string): string {
  if (!COMMIT_RE.test(commit)) {
    throw new SshWorkspaceError(`git reported an object name that is not a commit: ${commit}`)
  }
  return commit
}

/**
 * The bundle carries HEAD plus a snapshot of tracked uncommitted changes.
 */
export async function createWorkspaceBundle(input: {
  repository: string
  bundlePath: string
  signal?: AbortSignal
}): Promise<LocalWorkspaceSnapshot> {
  const { repository, bundlePath, signal } = input
  await assertLocalWorkTree(repository, signal)
  const head = assertCommit((await runLocalGit(repository, ['rev-parse', '--verify', 'HEAD'], signal)).trim())
  const snapshot = (await runLocalGit(repository, ['stash', 'create'], signal)).trim()
  const dirty = snapshot !== ''
  const base = dirty ? assertCommit(snapshot) : head
  const revisions = dirty ? [base, 'HEAD'] : ['HEAD']
  await runLocalGit(repository, ['bundle', 'create', '--quiet', bundlePath, ...revisions], signal)
  return { head, base, dirty }
}

export async function fetchRunBranch(input: {
  repository: string
  bundlePath: string
  branchRef: string
  signal?: AbortSignal
}): Promise<void> {
  await runLocalGit(
    input.repository,
    ['fetch', '--no-write-fetch-head', '--no-tags', input.bundlePath, `+${input.branchRef}:${input.branchRef}`],
    input.signal,
  )
}
