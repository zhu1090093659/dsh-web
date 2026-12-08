/**
 * Every command uses shell-quoted words, disables terminal prompts, and places `--`
 * before repository values. A leading dash remains a git option even when quoted, so
 * the parser and command layer both guard the command-executing repository slot.
 */
import { shellEnsureDir, shellJoin, shellQuote } from '../../core/shell.ts'
import type { SshGitSource } from '../../core/target.ts'
import type { GitWorkspaceLayout } from './layout.ts'

const GIT_PREFIX = ['env', 'GIT_TERMINAL_PROMPT=0', 'git'] as const

const REMOTE_REF_NAMESPACE = 'refs/dsh-remote/'

const REMOTE_HEAD_REF = 'refs/dsh-remote-head'

/**
 * Ends git option parsing so every following word is a value.
 */
const END_OF_OPTIONS = '--'

function gitCommand(...words: readonly string[]): string {
  return shellJoin([...GIT_PREFIX, ...words])
}

export function remoteStartRef(source: Extract<SshGitSource, { kind: 'url' }>): string {
  return source.base === undefined ? REMOTE_HEAD_REF : `${REMOTE_REF_NAMESPACE}${source.base}`
}

export function directoryProbeCommand(path: string): string {
  return shellJoin(['test', '-d', path])
}

export function preparedProbeCommand(layout: GitWorkspaceLayout): string {
  const worktree = shellJoin(['test', '-d', layout.worktreeDir])
  return `${worktree} && ${branchProbeCommand(layout)}`
}

export function branchProbeCommand(layout: GitWorkspaceLayout): string {
  return gitCommand('-C', layout.cacheDir, 'show-ref', '--verify', '--quiet', layout.branchRef)
}

/**
 * Replaying `git init --bare` is a no-op, while `worktree prune` lets a manually
 * deleted worktree be reattached instead of reported as already registered.
 */
export function prepareCacheCommand(layout: GitWorkspaceLayout): string {
  return [
    shellEnsureDir(layout.reposDir),
    gitCommand('init', '--bare', '--quiet', layout.cacheDir),
    gitCommand('-C', layout.cacheDir, 'worktree', 'prune'),
  ].join(' && ')
}

export function fetchUrlCommand(layout: GitWorkspaceLayout, url: string): string {
  return gitCommand(
    '-C',
    layout.cacheDir,
    'fetch',
    '--no-tags',
    END_OF_OPTIONS,
    url,
    `+refs/heads/*:${REMOTE_REF_NAMESPACE}*`,
    `+HEAD:${REMOTE_HEAD_REF}`,
  )
}

/**
 * `git bundle unbundle` always unpacks the snapshot packfile; `git fetch` can skip it
 * when an unchanged HEAD ref already exists in the bare cache.
 */
export function fetchBundleCommand(layout: GitWorkspaceLayout, bundlePath: string): string {
  return gitCommand(
    '-C',
    layout.cacheDir,
    'bundle',
    'unbundle',
    bundlePath,
  )
}

export function pinBaseCommand(layout: GitWorkspaceLayout, commit: string): string {
  return gitCommand('-C', layout.cacheDir, 'update-ref', layout.baseRef, commit)
}

export function addWorktreeCommand(layout: GitWorkspaceLayout, startRef: string): string {
  const add = gitCommand(
    '-C',
    layout.cacheDir,
    'worktree',
    'add',
    '-q',
    '-b',
    layout.branch,
    layout.worktreeDir,
    startRef,
  )
  return `${shellEnsureDir(layout.workspacesDir)} && ${add}`
}

export function attachWorktreeCommand(layout: GitWorkspaceLayout): string {
  const add = gitCommand('-C', layout.cacheDir, 'worktree', 'add', '-q', layout.worktreeDir, layout.branch)
  return `${shellEnsureDir(layout.workspacesDir)} && ${add}`
}

export function countRunCommitsCommand(layout: GitWorkspaceLayout): string {
  return gitCommand('-C', layout.cacheDir, 'rev-list', '--count', `${layout.baseRef}..${layout.branchRef}`)
}

export function pushBranchCommand(layout: GitWorkspaceLayout, url: string): string {
  return gitCommand('-C', layout.cacheDir, 'push', END_OF_OPTIONS, url, `${layout.branchRef}:${layout.branchRef}`)
}

/**
 * Excluding the base commit keeps the download to commits produced by the run.
 */
export function bundleResultCommand(layout: GitWorkspaceLayout, bundlePath: string): string {
  return gitCommand(
    '-C',
    layout.cacheDir,
    'bundle',
    'create',
    '--quiet',
    bundlePath,
    layout.branchRef,
    '--not',
    layout.baseRef,
  )
}

export function removeWorktreeCommand(layout: GitWorkspaceLayout): string {
  return [
    `${gitCommand('-C', layout.cacheDir, 'worktree', 'remove', '--force', layout.worktreeDir)} 2>/dev/null || true`,
    `rm -rf ${shellQuote(layout.worktreeDir)}`,
    `${gitCommand('-C', layout.cacheDir, 'worktree', 'prune')} 2>/dev/null || true`,
    `${gitCommand('-C', layout.cacheDir, 'branch', '-D', layout.branch)} 2>/dev/null || true`,
    `${gitCommand('-C', layout.cacheDir, 'update-ref', '-d', layout.baseRef)} 2>/dev/null || true`,
  ].join('; ')
}
